import { inferTaskRequirements } from './task-requirements.js';
import { randomUUID } from 'node:crypto';
import { CollaborationError, requireFact, key, count, record, digest, fingerprint } from './collaboration-contract.js';
import { createBudget, reserve, settle, budgetView, expandBudget } from './project-budget.js';

const terminal = project => ['closed', 'delivered'].includes(project.status);
const unresolved = state => Object.values(state.effects).filter(e => ['unknown', 'pending'].includes(e.status));
const members = project => new Set([project.poAgent, ...project.members]);
const auditActions = new Set(['stop', 'settle', 'resolveEffect', 'release', 'endWait', 'withdrawEvidence']);
const trusted = context => context?.requestSource === 'user' && context.transport === 'desktop_ipc';

function safe(fn) {
  try { return fn(); }
  catch (error) {
    if (!(error instanceof CollaborationError)) throw error;
    return { ok: false, error: error.message };
  }
}

function target(project, board) {
  return fingerprint({
    id: project.id, goal: project.goal, requirements: project.requirements, plan: project.plan,
    poAgent: project.poAgent, members: project.members, revision: project.projectRevision,
    planRevision: project.planRevision, workspaceRevision: project.workspaceMapping?.mappingRevision,
    tasks: board.getAllTasks().map(t => [t.id, t.title, t.brief, t.dependencies, t.requiredOutputs]),
  });
}

function current(guard, state, claim, now) {
  const { project, board, scopeDigest } = guard;
  const task = board.getTask(claim.taskId);
  return !state.stoppedAt && !terminal(project) && !state.budget.overrun && state.scopeDigest === scopeDigest
    && claim.status === 'active' && state.budget.reservations[claim.reservationId]?.status === 'pending'
    && now < Math.min(claim.leaseExpiresAt, state.budget.deadlineAt)
    && task?.activeRunId === claim.runId && members(project).has(claim.agentId)
    && task.assignedAgent === claim.agentId;
}

function sameClaim(state, req) {
  const claim = state.claims[key(req.taskId)];
  requireFact(claim && claim.runId === req.runId && claim.epoch === req.epoch
    && claim.bindingVersion === req.bindingVersion && claim.endpointId === req.endpointId, 'collaboration_stale_claim');
  return claim;
}

function claimTask(guard, state, req, now) {
  const { project, board } = guard;
  requireFact(project.status === 'active', 'project_not_active');
  requireFact(!project.requiredProtocol, 'workspace_claim_required');
  const task = board.getTask(key(req.taskId));
  requireFact(task && task.id === req.taskId && task.status === 'pending' && !task.activeRunId, 'task_not_claimable');
  requireFact(members(project).has(key(req.agentId)), 'project_membership_required');
  requireFact(req.inputDigest === state.inputDigest, 'collaboration_input_mismatch');
  const old = state.claims[task.id];
  requireFact(!old || old.status === 'released', 'collaboration_release_required');
  requireFact(!unresolved(state).some(e => !e.taskId || e.taskId === task.id), 'collaboration_effect_unknown');
  const routes = state.alternatives[task.id] ?? [];
  let readOnlyProbe = null;
  if (Object.hasOwn(req, 'readOnlyProbe')) {
    const probe = req.readOnlyProbe;
    const requirements = inferTaskRequirements(task);
    requireFact(record(probe) && probe.agentId === req.agentId && req.agentId === task.assignedAgent
      && probe.endpointId === req.endpointId && probe.bindingVersion === req.bindingVersion
      && !requirements.requiredCapabilities.length && !requirements.requiredOutputs.some(o => o.enforcement !== 'soft')
      && !task.evidenceContract, 'collaboration_readonly_scope_invalid');
    readOnlyProbe = { digest: digest(probe.digest), observedAt: count(probe.observedAt, now, now - 119999),
      agentId: req.agentId, endpointId: req.endpointId, bindingVersion: req.bindingVersion };
  }
  const planned = guard.plan(task.id, routes, readOnlyProbe);
  const candidate = planned.dispatchedTasks.find(t => t.id === task.id);
  requireFact(candidate && candidate.assignedAgent === req.agentId, 'collaboration_candidate_unavailable');
  if (task.assignedAgent !== req.agentId) {
    requireFact(routes.includes(req.agentId), 'collaboration_named_agent_required');
    requireFact(req.acceptanceDigest, 'collaboration_handoff_required');
    digest(req.acceptanceDigest);
  }
  if (old) {
    requireFact(state.budget.recoveries < state.budget.maxRecoveries, 'collaboration_recovery_exhausted');
    state.budget.recoveries++;
  }
  const leaseTimeoutMs = count(req.leaseMs ?? 600000, 3600000, 1000);
  const claim = {
    taskId: task.id, runId: randomUUID(), endpointId: key(req.endpointId), agentId: req.agentId,
    bindingVersion: count(req.bindingVersion, Number.MAX_SAFE_INTEGER, 1), epoch: (old?.epoch ?? 0) + 1,
    leaseExpiresAt: Math.min(now + leaseTimeoutMs, state.budget.deadlineAt, readOnlyProbe ? readOnlyProbe.observedAt + 120000 : Infinity),
    ...(readOnlyProbe ? { readOnlyProbe, readOnly: true } : {}),
    inputDigest: state.inputDigest, reservationId: key(req.reservationId), status: 'active',
    ...(req.acceptanceDigest ? { acceptanceDigest: digest(req.acceptanceDigest) } : {}),
  };
  reserve(state.budget, { ...req, purpose: 'work' }, now);
  if (old) state.previousClaims.push(old);
  state.claims[task.id] = claim;
  // The existing board owns the sole task transition. No auto-worker or
  // network call is allowed before this synchronous transaction commits.
  const step = board.transition(task.id, 'dispatched', {
    assignedAgent: req.agentId, runId: claim.runId, leaseTimeoutMs, leaseExpiresAt: claim.leaseExpiresAt,
  });
  requireFact(step.ok, step.error);
  return { claim };
}

function releaseTask(guard, state, req, now) {
  const claim = sameClaim(state, req);
  requireFact(claim.status === 'active', 'collaboration_claim_closed');
  requireFact(['exited', 'isolated'].includes(req.proof), 'collaboration_release_proof_required');
  requireFact(!unresolved(state).some(e => !e.taskId || e.taskId === claim.taskId), 'collaboration_effect_unknown');
  requireFact(!Object.values(state.effects).some(e => e.status === 'occurred' && e.taskId === claim.taskId),
    'collaboration_result_reconciliation_required');
  const task = guard.board.getTask(claim.taskId);
  requireFact(task?.activeRunId === claim.runId, 'collaboration_stale_claim');
  claim.status = 'released';
  claim.releasedAt = now;
  claim.proof = req.proof;
  claim.releaseDigest = digest(req.evidenceDigest);
  const reservation = state.budget.reservations[claim.reservationId];
  if (reservation.status === 'pending') reservation.status = 'unknown';
  reservation.isolatedAt = now;
  const result = guard.board.resetStaleRun(claim.taskId, 'verified_host_release');
  requireFact(result.ok, result.error);
  return { claim };
}

function waitFor(guard, state, req, now) {
  const claim = sameClaim(state, req);
  requireFact(current(guard, state, claim, now), 'collaboration_claim_expired');
  const other = state.claims[key(req.targetTaskId)];
  requireFact(other && current(guard, state, other, now), 'collaboration_target_inactive');
  const waits = Object.values(state.waits).filter(w => !w.endedAt && w.deadlineAt > now);
  requireFact(!state.waits[key(req.waitId)], 'collaboration_wait_exists');
  const todo = [other.runId], visited = new Set();
  while (todo.length) {
    const next = todo.pop();
    requireFact(next !== claim.runId, 'collaboration_wait_cycle');
    if (visited.has(next)) continue;
    visited.add(next);
    for (const w of waits) if (w.from === next) todo.push(w.to);
  }
  const deadlineAt = count(req.deadlineAt, Math.min(claim.leaseExpiresAt, other.leaseExpiresAt), now + 1);
  state.waits[req.waitId] = { from: claim.runId, to: other.runId, deadlineAt };
  return { waitId: req.waitId, deadlineAt };
}

function beginEffect(guard, state, req, now) {
  const effectKey = key(req.effectKey);
  const old = state.effects[effectKey];
  requireFact(!old || old.payloadDigest === req.payloadDigest, 'collaboration_effect_conflict');
  requireFact(!old || old.status === 'absent', 'collaboration_effect_already_registered');
  const effect = {
    effectKey, payloadDigest: digest(req.payloadDigest), status: 'pending',
    attempt: (old?.attempt ?? 0) + 1, token: randomUUID(), at: now,
  };
  if (req.taskId) {
    const claim = sameClaim(state, req);
    requireFact(current(guard, state, claim, now), 'collaboration_claim_expired');
    requireFact(!claim.readOnly, 'collaboration_readonly_claim');
    requireFact(!unresolved(state).some(e => !e.taskId || e.taskId === claim.taskId), 'collaboration_effect_unknown');
    requireFact(!old || old.taskId === claim.taskId && old.runId !== claim.runId, 'collaboration_new_claim_required');
    effect.taskId = claim.taskId;
    effect.runId = claim.runId;
  } else {
    requireFact(guard.accepted(state) && req.acceptanceId === state.acceptance.id
      && req.candidateDigest === state.acceptance.candidateDigest, 'collaboration_acceptance_required');
    requireFact(!old || !old.taskId && old.acceptanceId !== req.acceptanceId, 'collaboration_new_acceptance_required');
    requireFact(!unresolved(state).length, 'collaboration_effect_unknown');
    effect.acceptanceId = req.acceptanceId;
  }
  if (old) state.previousEffects.push(old);
  state.effects[effectKey] = effect;
  return { effect };
}

function apply(guard, state, req, now) {
  const { action } = req;
  requireFact(action === 'configure' || state.mode, 'collaboration_not_configured');
  if (!auditActions.has(action)) {
    requireFact(!terminal(guard.project), 'project_terminal');
    if (action !== 'configure') {
      requireFact(!state.stoppedAt, 'collaboration_stopped');
      requireFact(state.scopeDigest === guard.scopeDigest, 'collaboration_scope_changed');
      if (action !== 'expandBudget') requireFact(now < state.budget.deadlineAt && !state.budget.overrun, 'budget_closed');
    }
  }
  switch (action) {
    case 'configure': {
      requireFact(req.scopeDigest === guard.scopeDigest, 'collaboration_scope_changed');
      requireFact(!guard.project.requiredProtocol, 'workspace_claim_required');
      requireFact(!unresolved(state).length, 'collaboration_effect_unknown');
      requireFact(!guard.board.getAllTasks().some(t => t.activeRunId), 'collaboration_active_run');
      requireFact(members(guard.project).has(key(req.producerId)), 'project_membership_required');
      if (!state.budget) state.budget = createBudget(req.budget, now);
      else {
        requireFact(!req.budget, 'budget_cannot_reset');
        requireFact(!state.stoppedAt || req.resume === true, 'collaboration_resume_required');
        requireFact(now < state.budget.deadlineAt && !state.budget.overrun, 'budget_closed');
      }
      state.stoppedAt = null;
      state.inputDigest = digest(req.inputDigest);
      state.candidateDigest = digest(req.candidateDigest);
      state.producerId = req.producerId;
      state.scopeDigest = guard.scopeDigest;
      state.alternatives = {};
      if (req.alternatives) {
        requireFact(record(req.alternatives), 'collaboration_invalid_candidates');
        for (const [id, ids] of Object.entries(req.alternatives)) {
          const task = guard.board.getTask(key(id));
          requireFact(task?.id === id && Array.isArray(ids) && ids.length <= 64
            && ids.every(agent => members(guard.project).has(key(agent))), 'collaboration_invalid_candidates');
          state.alternatives[id] = [...new Set(ids)];
        }
      }
      return guard.configure(state, req, now);
    }
    case 'stop':
      state.stoppedAt ??= now;
      for (const r of Object.values(state.budget.reservations)) if (r.status === 'pending') r.status = 'unknown';
      for (const e of unresolved(state)) e.status = 'unknown';
      return { stoppedAt: state.stoppedAt };
    case 'reserve': return { reservation: reserve(state.budget, req, now) };
    case 'settle': return { reservation: settle(state.budget, req, now) };
    case 'expandBudget':
      state.budget = expandBudget(state.budget, req, now);
      return { evidenceDigest: digest(req.evidenceDigest) };
    case 'activate': {
      requireFact(guard.project.status === 'planning' && guard.board.getAllTasks().length, 'collaboration_tasks_required');
      requireFact(req.scopeDigest === guard.scopeDigest, 'collaboration_scope_changed');
      guard.project.status = 'active';
      return { activatedAt: now };
    }
    case 'claim': return claimTask(guard, state, req, now);
    case 'submit': {
      const claim = sameClaim(state, req);
      requireFact(current(guard, state, claim, now), 'collaboration_claim_expired');
      requireFact(!unresolved(state).some(e => !e.taskId || e.taskId === claim.taskId), 'collaboration_effect_unknown');
      const task = guard.board.getTask(claim.taskId);
      const result = { evidenceDigest: digest(req.evidenceDigest), candidateDigest: digest(req.candidateDigest) };
      if (claim.readOnly) requireFact(result.candidateDigest === state.candidateDigest, 'collaboration_input_mismatch');
      guard.submit(task, claim, result);
      claim.status = 'submitted';
      claim.receivedAt = now;
      claim.candidateDigest = result.candidateDigest;
      return { claim };
    }
    case 'confirmTask': {
      const claim = sameClaim(state, req);
      requireFact(claim.status === 'submitted' && claim.candidateDigest === req.candidateDigest, 'collaboration_candidate_required');
      // Only an authenticated desktop owner can attest the review of a
      // read-only transfer. Writable work still requires a distinct member.
      const owner = req.reviewerId === 'user.local' && claim.readOnly && !!claim.readOnlyProbe;
      requireFact((req.reviewerId === 'user.local' ? owner : members(guard.project).has(key(req.reviewerId))) && claim.agentId !== req.reviewerId, 'collaboration_reviewer_invalid');
      claim.confirmation = { reviewerId: req.reviewerId, evidenceDigest: digest(req.evidenceDigest), at: now };
      const result = guard.confirm(claim.taskId);
      requireFact(result.ok, result.error);
      claim.status = 'confirmed';
      return { claim };
    }
    case 'release': return releaseTask(guard, state, req, now);
    case 'waitFor': return waitFor(guard, state, req, now);
    case 'endWait': {
      const wait = state.waits[key(req.waitId)];
      requireFact(wait && !wait.endedAt, 'collaboration_wait_closed');
      wait.endedAt = now;
      wait.evidenceDigest = digest(req.evidenceDigest);
      return { waitId: req.waitId, endedAt: now };
    }
    case 'beginEffect': return beginEffect(guard, state, req, now);
    case 'resolveEffect': {
      const effect = state.effects[key(req.effectKey)];
      requireFact(effect && ['unknown', 'pending'].includes(effect.status), 'collaboration_effect_closed');
      requireFact((!req.token && effect.attempt === 1) || req.token === effect.token, 'collaboration_effect_token_mismatch');
      requireFact(['absent', 'occurred', 'unknown'].includes(req.status), 'collaboration_effect_status_invalid');
      effect.status = req.status;
      effect.evidenceDigest = digest(req.evidenceDigest);
      effect.updatedAt = now;
      return { effect };
    }
    default: return guard.review(state, req, now);
  }
}

export function collaborationProjectId(body) {
  return 'proj-collab-' + fingerprint(typeof body?.requestId === 'string' ? body.requestId : '').slice(0, 32);
}

function blank() {
  return {
    schemaVersion: 1, revision: 0, mode: null, requests: {}, claims: {}, previousClaims: [],
    effects: {}, previousEffects: [], waits: {}, alternatives: {}, stoppedAt: null,
  };
}

// A private field of the authoritative project entity. It is joined only for
// persistence, never by public GET /projects, broadcasts or workflow prompts.
export function createProjectCollaboration({ projects, boards, create, plan, submit, confirm, reviews }) {
  const records = new Map();

  function guardFor(id) {
    const project = projects.get(id), board = boards.get(id);
    requireFact(project && board, 'project_not_found');
    const guard = { project, board, submit, confirm: taskId => confirm(id, taskId, project.poAgent), scopeDigest: target(project, board), plan: (task, ids, probe) => plan(id, task, ids, probe) };
    return Object.assign(guard, reviews(guard));
  }

  function view(guard, state, now) {
    return structuredClone({
      schemaVersion: 1, revision: state.revision, scopeDigest: guard.scopeDigest, mode: state.mode,
      stopped: Boolean(state.stoppedAt), stale: !!state.mode && state.scopeDigest !== guard.scopeDigest,
      inputDigest: state.inputDigest, candidateDigest: state.candidateDigest, producerId: state.producerId,
      budget: state.budget ? budgetView(state.budget) : null,
      claims: Object.values(state.claims).map(c => ({ ...c, active: current(guard, state, c, now) })),
      effects: Object.values(state.effects),
      ...guard.view(state),
    });
  }

  function provision(body, context) {
    return safe(() => {
      requireFact(trusted(context), 'request_source_denied');
      requireFact(record(body) && body.schemaVersion === 1
        && Object.keys(body).every(k => ['schemaVersion', 'requestId', 'poAgent', 'members', 'name', 'goal'].includes(k)),
      'collaboration_schema_invalid');
      key(body.requestId);
      const id = collaborationProjectId(body);
      const { poAgent, members, name, goal } = body;
      key(poAgent);
      requireFact(Array.isArray(members) && members.length <= 64 && new Set(members.map(key)).size === members.length,
        'collaboration_invalid_members');
      requireFact(typeof name === 'string' && name.trim() && name.length <= 128 &&
        typeof goal === 'string' && goal.trim() && goal.length <= 4000, 'collaboration_invalid_project');
      const creationDigest = fingerprint(body);
      const existing = projects.get(id);
      if (existing) requireFact(records.get(id)?.creationDigest === creationDigest, 'collaboration_request_conflict');
      else {
        create({ id, name, goal, poAgent, members, requestedStartPolicy: 'plan_only', autoAssignPo: false });
        records.set(id, { ...blank(), creationDigest });
      }
      const p = projects.get(id);
      return { ok: true, duplicate: !!existing, project: {
        id, name: p.name, goal: p.goal, poAgent: p.poAgent, members: [...p.members], status: p.status,
      } };
    });
  }

  function update(id, req, context) {
    return safe(() => {
      requireFact(trusted(context), 'request_source_denied');
      requireFact(record(req) && req.schemaVersion === 1 && !Object.hasOwn(req, 'requestSource')
        && !Object.hasOwn(req, 'actorId') && typeof req.action === 'string', 'collaboration_schema_invalid');
      const guard = guardFor(id), now = Date.now();
      const original = records.get(id) ?? blank();
      requireFact(Number.isSafeInteger(req.expectedRevision) && req.expectedRevision >= 0, 'collaboration_revision_conflict');
      const prior = original.requests[key(req.requestId)];
      // A caller recovering a lost response may have re-read the revision.
      // The idempotency key still identifies the same immutable operation.
      const hash = fingerprint({ ...req, expectedRevision: undefined });
      if (prior) {
        requireFact(prior.hash === hash, 'collaboration_request_conflict');
        return { ok: true, duplicate: true, collaboration: view(guard, original, now), receipt: structuredClone(prior.receipt) };
      }
      requireFact(original.revision === req.expectedRevision, 'collaboration_revision_conflict');
      const state = structuredClone(original);
      const details = apply(guard, state, req, now);
      const receipt = { action: req.action, requestId: req.requestId, revision: ++state.revision, at: now, ...structuredClone(details) };
      state.requests[req.requestId] = { hash, receipt };
      guard.commitWorkflow(state, original.review?.runId, now);
      records.set(id, state);
      return { ok: true, receipt: structuredClone(receipt), collaboration: view(guardFor(id), state, now) };
    });
  }

  return {
    provision, update,
    get(id) {
      return safe(() => ({ ok: true, collaboration: view(guardFor(id), records.get(id) ?? blank(), Date.now()) }));
    },
    restore(project) {
      if (!Object.hasOwn(project, 'collaborationV1')) return project;
      const { collaborationV1, requiredProtocol, ...fields } = project;
      if (requiredProtocol !== 'collaboration_v1' || !record(collaborationV1) || collaborationV1.schemaVersion !== 1) throw new Error('collaboration_schema_unsupported');
      records.set(fields.id, collaborationV1);
      return fields;
    },
    serialize(project) {
      const record = records.get(project.id);
      return record ? { ...project, requiredProtocol: 'collaboration_v1', collaborationV1: record } : project;
    },
    has: id => records.has(id),
    readOnlyLeaseEnded(id, taskId) {
      const state = records.get(id), claim = state?.claims[taskId];
      return !!claim?.readOnly && (state.stoppedAt || claim.leaseExpiresAt <= Date.now());
    },
    changed(id) {
      const state = records.get(id);
      if (!state?.mode || !projects.has(id)) return;
      const guard = guardFor(id);
      const previousRunId = state.review.runId;
      if (state.acceptance && !guard.accepted(state)) guard.invalidate(state, Date.now());
      if (state.scopeDigest !== guard.scopeDigest || previousRunId !== state.review.runId) {
        state.revision++;
        guard.commitWorkflow(state, previousRunId, Date.now());
      }
    },
    allowsApproval(id, deliverableId, verifiedHash) {
      const state = records.get(id);
      if (!state) return true;
      return state.deliverableId === deliverableId && guardFor(id).accepted(state) && !unresolved(state).length
        && !state.budget.overrun && Date.now() < state.budget.deadlineAt
        && (!verifiedHash || verifiedHash === 'sha256:' + state.acceptance.candidateDigest);
    },
  };
}
