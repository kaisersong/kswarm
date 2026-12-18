import { requireFact, record, digest, count, key } from './collaboration-contract.js';

const dimensions = ['calls', 'inputTokens', 'outputTokens', 'costMicros', 'tools', 'recoveries'];
function amounts(value, limits = null) {
  requireFact(record(value) && Object.keys(value).every(k =>
    dimensions.includes(k) && (!limits || Object.hasOwn(limits, k))), 'budget_dimension_invalid');
  return Object.fromEntries(Object.keys(limits ?? value).map(k =>
    [k, count(Object.hasOwn(value, k) ? value[k] : 0, 10 ** 12)]));
}

export function createBudget(input, now) {
  requireFact(record(input), 'budget_required');
  const limits = amounts(input.limits);
  requireFact(limits.calls > 0, 'budget_calls_required');
  const final = amounts(input.final ?? {}, limits);
  let tariff;
  if (Object.hasOwn(limits, 'costMicros')) {
    requireFact(record(input.tariff) && limits.inputTokens > 0 && limits.outputTokens > 0, 'budget_tariff_required');
    tariff = {
      version: digest(input.tariff.version),
      inputPerMillion: count(input.tariff.inputPerMillion, 10 ** 12),
      outputPerMillion: count(input.tariff.outputPerMillion, 10 ** 12),
    };
  }
  for (const k of Object.keys(limits)) requireFact(final[k] <= limits[k], 'budget_final_exceeds_limit');
  return {
    limits, final, ...(tariff ? { tariff } : {}), concurrency: count(input.concurrency, 1024, 1),
    deadlineAt: count(input.deadlineAt, Number.MAX_SAFE_INTEGER, now + 1),
    maxRecoveries: count(input.maxRecoveries ?? 2, 20), recoveries: 0,
    reservations: {}, overrun: false,
  };
}

export function budgetView(budget) {
  const { reservations, ...summary } = budget;
  const zero = () => Object.fromEntries(Object.keys(budget.limits).map(k => [k, 0]));
  const spent = zero(), pending = zero(), frozen = zero();
  const held = { ...budget.final };
  const excess = zero();
  let occupied = 0;
  for (const r of Object.values(reservations)) {
    if (r.status === 'absent') continue;
    const target = r.status === 'spent' ? spent : r.status === 'unknown' ? frozen : pending;
    if (r.status !== 'spent' && !r.isolatedAt) occupied++;
    for (const k of Object.keys(budget.limits)) {
      const amount = r.status === 'spent' ? r.actual[k] : r.amount[k];
      target[k] += amount;
      if (r.status === 'spent') excess[k] += Math.max(0, amount - r.amount[k]);
      if (r.purpose === 'final') held[k] = Math.max(0, held[k] - amount);
    }
  }
  const available = zero();
  for (const [k, limit] of Object.entries(budget.limits)) {
    available[k] = limit - spent[k] - pending[k] - frozen[k] - held[k];
  }
  return { ...summary, spent, pending, frozen, held, available, occupied, excess };
}

export function reserve(budget, request, now) {
  const id = key(request.reservationId);
  requireFact(!budget.overrun && now < budget.deadlineAt, 'budget_closed');
  requireFact(!budget.reservations[id], 'budget_reservation_exists');
  requireFact(['work', 'final'].includes(request.purpose), 'budget_purpose_required');
  const amount = amounts(request.amount, budget.limits);
  requireFact(Object.values(amount).some(n => n > 0), 'budget_empty');
  if (amount.calls && Object.hasOwn(budget.limits, 'costMicros')) {
    const price = budget.tariff;
    requireFact(price && request.tariffVersion === price.version, 'budget_tariff_changed');
    requireFact(amount.inputTokens > 0 && amount.outputTokens > 0, 'budget_token_bound_required');
    // Round up per call so splitting a batch cannot understate the reservation.
    const total = BigInt(amount.inputTokens) * BigInt(price.inputPerMillion)
      + BigInt(amount.outputTokens) * BigInt(price.outputPerMillion);
    const upper = (total + 999999n) / 1000000n + BigInt(amount.calls - 1);
    requireFact(BigInt(amount.costMicros) >= upper, 'budget_quote_insufficient');
  }
  const { available, held, occupied } = budgetView(budget);
  requireFact(occupied < budget.concurrency, 'budget_capacity');
  for (const [k, n] of Object.entries(amount)) {
    requireFact(n <= available[k] + (request.purpose === 'final' ? held[k] : 0), 'budget_insufficient');
  }
  const reservation = { id, amount, purpose: request.purpose, status: 'pending', reservedAt: now };
  budget.reservations[id] = reservation;
  return reservation;
}

export function settle(budget, request, now) {
  const item = budget.reservations[key(request.reservationId)];
  requireFact(item, 'budget_reservation_missing');
  requireFact(['pending', 'unknown'].includes(item.status), 'budget_already_settled');
  const { status } = request;
  requireFact(['spent', 'absent', 'unknown'].includes(status), 'budget_settlement_invalid');
  if (status === 'spent') {
    requireFact(record(request.actual) && Object.keys(item.amount).every(k =>
      !item.amount[k] || Object.hasOwn(request.actual, k)), 'budget_actual_required');
    item.actual = amounts(request.actual, budget.limits);
    if (Object.keys(item.amount).some(k => item.actual[k] > item.amount[k])) budget.overrun = true;
  }
  item.evidenceDigest = digest(request.evidenceDigest);
  item.status = status;
  item.updatedAt = now;
  return item;
}

export function expandBudget(budget, request, now) {
  const next = createBudget(request.budget, now);
  requireFact(JSON.stringify(next.tariff) === JSON.stringify(budget.tariff), 'budget_tariff_changed');
  requireFact(!budget.overrun && next.deadlineAt >= budget.deadlineAt
    && next.concurrency >= budget.concurrency && next.maxRecoveries >= budget.maxRecoveries
    && Object.keys(next.limits).length === Object.keys(budget.limits).length
    && Object.keys(budget.limits).every(k => next.limits[k] >= budget.limits[k] && next.final[k] >= budget.final[k]),
  'budget_extension_invalid');
  const expanded = { ...next, reservations: budget.reservations, recoveries: budget.recoveries };
  requireFact(Object.values(budgetView(expanded).available).every(n => n >= 0), 'budget_insufficient');
  return expanded;
}
