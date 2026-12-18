import { randomUUID } from 'node:crypto';
import { requireFact, key, count, record, digest, fingerprint } from './collaboration-contract.js';
import { classifyEvaluatorIndependence, rejectReviewerIfSoleCriticalProducer } from './reviewer-independence.js';
import { createWorkflowRun, applyWorkflowEvent } from './workflow-run.js';

const modes = ['division', 'independent', 'adversarial', 'competition'];
const validVerdicts = ['pass', 'reject'];
const unknown = value => ['unknown', 'none', 'auto', 'default', 'unspecified'].includes(value.toLowerCase());
const isIndependent = (a, b) => classifyEvaluatorIndependence({
  reviewerParticipantId: a.agentId, producerParticipantId: b.agentId,
  reviewerRunnerId: a.endpointId, producerRunnerId: b.endpointId,
  reviewerModelFamily: a.modelFamily, producerModelFamily: b.modelFamily,
}).independence === 'independent';

function reviewersFor(project, state, req) {
  const seats = req.reviewers ?? [];
  requireFact(Array.isArray(seats) && seats.length <= 64, 'collaboration_reviewers_invalid');
  const members = new Set([project.poAgent, ...project.members]);
  const identities = new Set();
  const reviewers = seats.map(input => {
    requireFact(record(input) && members.has(key(input.agentId)) && !identities.has(input.agentId)
      && state.producerId !== input.agentId, 'collaboration_reviewer_invalid');
    identities.add(input.agentId);
    const endpointId = key(input.endpointId), modelFamily = key(input.modelFamily).toLowerCase();
    requireFact(!unknown(endpointId) && !unknown(modelFamily) && (req.mode === 'division' || modelFamily !== 'unverified'), 'collaboration_identity_unknown');
    requireFact(input.required === undefined || typeof input.required === 'boolean', 'collaboration_required_invalid');
    return { agentId: input.agentId, endpointId, modelFamily, required: input.required !== false };
  });
  return reviewers;
}

// With one seat per participant, a maximum independent set reduces to
// endpoint/family bipartite matching. An early answer must not preclude a
// larger valid set. Sorting makes the result independent of submission order.
function selectIndependent(entries) {
  const graph = new Map(), match = new Map();
  for (const entry of [...entries].sort((a, b) => a.agentId.localeCompare(b.agentId))) {
    if (!graph.has(entry.endpointId)) graph.set(entry.endpointId, []);
    graph.get(entry.endpointId).push(entry);
  }
  function assign(endpoint, visited) {
    for (const entry of graph.get(endpoint)) {
      if (visited.has(entry.modelFamily)) continue;
      visited.add(entry.modelFamily);
      const prior = match.get(entry.modelFamily);
      if (!prior || assign(prior.endpointId, visited)) {
        match.set(entry.modelFamily, entry);
        return true;
      }
    }
    return false;
  }
  for (const endpoint of graph.keys()) assign(endpoint, new Set());
  return new Set([...match.values()].map(entry => entry.agentId));
}

function eligible(state, entry) {
  return entry && !entry.disqualified && entry.isolated && entry.inputDigest === state.inputDigest;
}

function quorum(state) {
  const round = state.review;
  for (const seat of round.reviewers) {
    if (seat.required) requireFact(eligible(state, round.ballots[seat.agentId]), 'collaboration_required_reviewer_missing');
  }
  const valid = Object.values(round.ballots).filter(b => eligible(state, b));
  const selected = selectIndependent(valid);
  requireFact(selected.size >= round.minIndependent, 'collaboration_quorum_missing');
  return { valid, selected };
}

function evidenceRules(req) {
  const entries = req.requiredEvidence ?? [];
  requireFact(Array.isArray(entries) && entries.length <= 64, 'collaboration_evidence_invalid');
  const rules = {};
  for (const rule of entries) {
    const kind = key(typeof rule === 'string' ? rule : rule?.kind);
    requireFact(!rules[kind], 'collaboration_duplicate_evidence');
    rules[kind] = { kind, ...(record(rule) ? { subjectDigest: digest(rule.subjectDigest) } : {}) };
  }
  return rules;
}

function registerIssues(state, source, input = []) {
  requireFact(Array.isArray(input) && input.length <= 32, 'collaboration_issues_invalid');
  const items = input.map(raw => {
    requireFact(record(raw) && typeof raw.critical === 'boolean', 'collaboration_issue_invalid');
    const issue = { id: key(raw.id), digest: digest(raw.digest), critical: raw.critical };
    requireFact(!state.issues[issue.id], 'collaboration_issue_conflict');
    state.issues[issue.id] = { ...issue, sourceId: source.agentId, round: state.review.number };
    return issue;
  });
  return items;
}

function seal(state, req) {
  const round = state.review;
  const seat = round.reviewers.find(seat => seat.agentId === req.agentId);
  requireFact(!round.revealed && seat && !round.ballots[seat.agentId], 'collaboration_seat_closed');
  requireFact(req.endpointId === seat.endpointId && key(req.modelFamily).toLowerCase() === seat.modelFamily,
    'collaboration_identity_mismatch');
  requireFact(req.inputDigest === state.inputDigest && (state.mode === 'competition' || req.candidateDigest === state.candidateDigest),
    'collaboration_input_mismatch');
  requireFact(validVerdicts.includes(req.verdict), 'collaboration_verdict_invalid');
  const item = {
    ...seat, inputDigest: req.inputDigest, candidateDigest: digest(req.candidateDigest),
    verdict: req.verdict, evidenceDigest: digest(req.evidenceDigest), readDigest: digest(req.readDigest),
    isolated: req.isolated === true, issues: registerIssues(state, seat, req.issues),
  };
  if (state.mode === 'competition') {
    const comparison = req.comparison;
    requireFact(record(comparison), 'collaboration_comparison_required');
    item.comparison = {
      suiteDigest: digest(comparison.suiteDigest),
      quality: count(comparison.quality, 1000000), costMicros: comparison.costMicros === null ? null : count(comparison.costMicros), durationMs: count(comparison.durationMs),
    };
    const previous = Object.values(round.ballots)[0];
    requireFact(!previous || item.comparison.suiteDigest === previous.comparison.suiteDigest, 'collaboration_suite_mismatch');
    if (round.suiteDigest) requireFact(round.suiteDigest === item.comparison.suiteDigest, 'collaboration_suite_mismatch');
  }
  round.ballots[seat.agentId] = item;
  return { submittedCount: Object.keys(round.ballots).length };
}

function reveal(state) {
  const round = state.review;
  requireFact(!round.revealed, 'collaboration_already_revealed');
  const { valid, selected } = quorum(state);
  if (state.mode === 'competition') {
    const candidates = valid.filter(entry => entry.verdict === 'pass' && !entry.issues.some(i => i.critical));
    const comparableCosts = candidates.every(item => Number.isSafeInteger(item.comparison.costMicros));
    candidates.sort((a, b) => b.comparison.quality - a.comparison.quality
      || (comparableCosts ? a.comparison.costMicros - b.comparison.costMicros : 0)
      || a.comparison.durationMs - b.comparison.durationMs
      || a.candidateDigest.localeCompare(b.candidateDigest));
    if (candidates[0]) {
      round.winner = candidates[0].agentId;
      state.candidateDigest = candidates[0].candidateDigest;
    }
  }
  round.revealed = true;
  return { independentCount: selected.size };
}

function challenge(state, req) {
  const round = state.review;
  requireFact(round.revealed && state.mode === 'adversarial', 'collaboration_not_revealed');
  const source = round.ballots[key(req.agentId)], target = round.ballots[key(req.targetAgentId)];
  requireFact(eligible(state, source) && eligible(state, target) && isIndependent(source, target), 'collaboration_challenger_invalid');
  const id = fingerprint([source.agentId, target.agentId]);
  requireFact(!round.challenges[id], 'collaboration_challenge_exists');
  round.challenges[id] = {
    agentId: source.agentId, targetAgentId: target.agentId, evidenceDigest: digest(req.evidenceDigest),
    issues: registerIssues(state, source, req.issues),
  };
  return { challengeId: id };
}

function resolve(state, req, now) {
  const issue = state.issues[key(req.issueId)];
  const reviewer = state.review.ballots[key(req.reviewerId)];
  requireFact(state.review.revealed && issue && !issue.resolution && eligible(state, reviewer), 'collaboration_issue_unavailable');
  const source = [state.review, ...state.history].find(round => round.number === issue.round)?.ballots[issue.sourceId];
  requireFact(source && isIndependent(reviewer, source), 'collaboration_challenger_invalid');
  requireFact(['fixed', 'refuted'].includes(req.decision), 'collaboration_resolution_invalid');
  if (req.decision === 'fixed') requireFact(issue.round < state.review.number && source.candidateDigest !== state.candidateDigest,
    'collaboration_revised_candidate_required');
  issue.resolution = { at: now, decision: req.decision, evidenceDigest: digest(req.evidenceDigest),
    reviewerId: reviewer.agentId, candidateDigest: state.candidateDigest };
  return { issueId: issue.id };
}

function reviewStatus(state) {
  const round = state.review;
  requireFact(round.revealed, 'collaboration_not_revealed');
  const { valid, selected } = quorum(state);
  if (state.mode === 'adversarial') {
    for (const entry of valid) {
      const challenged = Object.values(round.challenges).some(c => c.targetAgentId === entry.agentId
        && eligible(state, round.ballots[c.agentId]));
      requireFact(challenged, 'collaboration_challenge_required');
    }
  }
  if (state.mode === 'competition') {
    requireFact(round.winner && eligible(state, round.ballots[round.winner]), 'collaboration_no_winner');
  } else {
    requireFact(valid.every(v => v.verdict === 'pass' || v.issues.length && v.issues.every(i => state.issues[i.id]?.resolution)),
      'collaboration_review_rejected');
  }
  for (const issue of Object.values(state.issues)) {
    if (issue.critical) requireFact(issue.resolution, 'collaboration_issue_pending');
  }
  for (const rule of Object.values(round.requiredEvidence)) {
    const result = round.evidence[rule.kind];
    requireFact(result && result.candidateDigest === state.candidateDigest, 'collaboration_evidence_missing');
  }
  return selected;
}

// Only aggregate review milestones are projected into WorkflowRun. Individual
// submissions, their ordering, tools and identities stay off the public run.
function startWorkflow(projectId, round, mode, now) {
  return createWorkflowRun({
    id: round.runId, workflowId: 'project_collaboration_v1', projectId,
    title: '项目协作与验收', source: 'collaboration_v1', scope: { projectId, mode, round: round.number },
    phases: [{ id: 'quality', title: '独立复验' }],
    nodes: [
      { id: 'collect', phaseId: 'quality', title: '封存与汇总' },
      { id: 'accept', phaseId: 'quality', title: '核对必需结果', dependsOn: ['collect'] },
    ], now,
  });
}

export function reviewAuthority(guard, { workflowRuns, finalDeliverables, reviewConditions, recheckFile }) {
  const { project, board } = guard;
  const belongs = entry => entry?.projectId === project.id;
  const subject = id => finalDeliverables.get(id);
  const related = collection => [...collection.values()].filter(belongs);
  const currentSource = state => state.review.sourceRunId ? workflowRuns.get(state.review.sourceRunId) : null;
  function snapshot(state) {
    return fingerprint({
      target: guard.scopeDigest, inputDigest: state.inputDigest, candidateDigest: state.candidateDigest,
      project: [project.manifestRevision, project.canonicalArtifacts, project.planRevisionRequired],
      tasks: board.getAllTasks().map(t => [t.id, t.status, t.result, t.reviewResult, t.lastRunLease?.runId]),
      deliverable: state.deliverableId ? subject(state.deliverableId)?.submissionFingerprint : null,
      conditions: related(reviewConditions), source: currentSource(state),
      ballots: state.review.ballots, challenges: state.review.challenges, issues: state.issues,
      evidence: state.review.evidence, rules: state.review.requiredEvidence, round: state.review.number,
    });
  }

  function validateCandidate(state) {
    if (!state.deliverableId) return;
    const candidate = subject(state.deliverableId);
    requireFact(belongs(candidate), 'collaboration_deliverable_missing');
    if (candidate.kind === 'file') {
      const result = recheckFile(candidate);
      requireFact(result.ok && result.serviceComputedHash === 'sha256:' + state.candidateDigest
        && candidate.serviceComputedHash === result.serviceComputedHash, 'collaboration_artifact_changed');
    }
  }

  function configure(state, req, now) {
    requireFact(modes.includes(req.mode), 'collaboration_mode_unsupported');
    requireFact(!related(workflowRuns).some(run => run.source !== 'collaboration_v1'
      && !['completed', 'failed', 'cancelled'].includes(run.status)), 'collaboration_active_workflow');
    const reviewers = reviewersFor(project, state, req);
    const min = req.mode === 'division' ? (reviewers.length ? 1 : 0) : 2;
    const minIndependent = count(req.minIndependent ?? min, reviewers.length, min);
    const sourceRunId = req.workflowRunId ? key(req.workflowRunId) : null;
    if (sourceRunId) {
      const source = workflowRuns.get(sourceRunId);
      requireFact(belongs(source) && source.source !== 'collaboration_v1' && source.status === 'completed',
        'collaboration_workflow_required');
    }
    const deliverableId = req.deliverableId ? key(req.deliverableId) : null;
    state.deliverableId = deliverableId;
    validateCandidate(state);
    const requiredEvidence = evidenceRules(req);
    if (state.review) {
      const removedRequired = state.review.reviewers.some(s => s.required && !reviewers.some(r =>
        r.required && r.agentId === s.agentId && r.endpointId === s.endpointId && r.modelFamily === s.modelFamily));
      const removedEvidence = Object.keys(state.review.requiredEvidence).some(k => !requiredEvidence[k]);
      if (state.mode !== req.mode || minIndependent < state.review.minIndependent || removedRequired || removedEvidence) {
        digest(req.changeDigest);
      }
      state.history.push({ ...state.review, mode: state.mode, acceptance: state.acceptance });
    }
    state.history ??= [];
    state.issues ??= {};
    state.acceptance = null;
    state.mode = req.mode;
    const round = state.review = {
      number: state.history.length + 1, runId: 'review-' + randomUUID(), sourceRunId, reviewers, minIndependent,
      requiredEvidence, evidence: {}, evidenceHistory: [], ballots: {}, challenges: {}, revealed: reviewers.length === 0,
      ...(req.changeDigest ? { changeDigest: digest(req.changeDigest) } : {}),
      ...(req.suiteDigest ? { suiteDigest: digest(req.suiteDigest) } : {}),
      createdAt: now,
    };
    return { reviewWorkflowId: round.runId };
  }

  function accepted(state) {
    if (!state.acceptance || state.stoppedAt || state.acceptance.snapshotDigest !== snapshot(state)) return false;
    try { validateCandidate(state); }
    catch { return false; }
    return true;
  }

  function accept(state, req, now) {
    requireFact(!state.acceptance, 'collaboration_already_accepted');
    requireFact(req.scopeDigest === guard.scopeDigest && req.candidateDigest === state.candidateDigest,
      'collaboration_acceptance_mismatch');
    requireFact(!project.planRevisionRequired && !related(reviewConditions).some(c => c.blocking && c.status !== 'resolved'),
      'collaboration_blocking_condition');
    requireFact(!Object.values(state.effects).some(e => ['pending', 'unknown'].includes(e.status)), 'collaboration_effect_unknown');
    requireFact(!Object.values(state.budget.reservations).some(r => ['pending', 'unknown'].includes(r.status)), 'budget_unsettled');
    const tasks = board.getAllTasks();
    requireFact(tasks.every(t => t.status === 'done'), 'collaboration_task_incomplete');
    requireFact(tasks.length || Object.keys(state.review.requiredEvidence).length || state.review.reviewers.length
      || state.deliverableId || currentSource(state), 'collaboration_empty_acceptance');
    if (state.review.sourceRunId) requireFact(currentSource(state)?.status === 'completed', 'collaboration_workflow_required');
    for (const voter of Object.values(state.review.ballots)) {
      if (!eligible(state, voter)) continue;
      const producerCheck = rejectReviewerIfSoleCriticalProducer({
        reviewerId: voter.agentId, subjectArtifacts: Object.values(project.canonicalArtifacts || {}),
      });
      requireFact(!producerCheck.rejected, 'collaboration_evidence_producer');
    }
    validateCandidate(state);
    const selected = reviewStatus(state);
    state.acceptance = {
      id: randomUUID(), at: now, revision: state.revision + 1, scopeDigest: guard.scopeDigest,
      candidateDigest: state.candidateDigest, snapshotDigest: snapshot(state), independent: [...selected].sort(),
    };
    return { acceptance: state.acceptance };
  }

  function review(state, req, now) {
    const round = state.review;
    const withdrawal = ['withdrawEvidence', 'disqualify'].includes(req.action);
    requireFact(!state.acceptance || withdrawal, 'collaboration_already_accepted');
    switch (req.action) {
      case 'seal': return seal(state, req);
      case 'reveal': return reveal(state);
      case 'challenge': return challenge(state, req);
      case 'resolve': return resolve(state, req, now);
      case 'accept': return accept(state, req, now);
      case 'evidence': {
        const rule = round.requiredEvidence[key(req.kind)];
        requireFact(rule && (!rule.subjectDigest || req.subjectDigest === rule.subjectDigest), 'collaboration_evidence_subject_mismatch');
        requireFact(!round.evidence[req.kind] && (!req.candidateDigest || req.candidateDigest === state.candidateDigest),
          'collaboration_evidence_conflict');
        const evidence = { ...rule, evidenceDigest: digest(req.evidenceDigest), candidateDigest: state.candidateDigest, at: now };
        round.evidence[req.kind] = evidence;
        return { kind: rule.kind };
      }
      case 'withdrawEvidence': {
        const prior = round.evidence[key(req.kind)];
        requireFact(prior && prior.evidenceDigest === req.evidenceDigest, 'collaboration_evidence_missing');
        round.evidenceHistory.push({ ...prior, withdrawnAt: now });
        delete round.evidence[req.kind];
        invalidate(state, now);
        return { kind: req.kind };
      }
      case 'disqualify': {
        const seat = round.ballots[key(req.agentId)];
        requireFact(seat && !seat.disqualified, 'collaboration_seat_closed');
        seat.disqualified = digest(req.evidenceDigest);
        invalidate(state, now);
        return { disqualified: true };
      }
      default: requireFact(false, 'collaboration_action_invalid');
    }
  }

  function invalidate(state, now) {
    if (!state.acceptance) return;
    state.review.invalidated ??= [];
    state.review.invalidated.push({ ...state.acceptance, invalidatedAt: now });
    state.acceptance = null;
    state.review.runId = 'review-' + randomUUID();
  }

  function view(state) {
    const round = state.review;
    if (!round) return { accepted: false };
    const entries = Object.values(round.ballots);
    const summary = {
      reviewWorkflowId: round.runId, submittedCount: entries.length, round: round.number,
      requiredEvidence: Object.values(round.requiredEvidence), evidence: Object.values(round.evidence),
      minIndependent: round.minIndependent, reviewers: round.reviewers, revealed: round.revealed,
      accepted: accepted(state), acceptance: state.acceptance ?? null,
    };
    if (!round.revealed) return summary;
    const valid = entries.filter(v => eligible(state, v));
    const selected = selectIndependent(valid);
    const ballots = entries.map(entry => ({
      ...entry, eligible: selected.has(entry.agentId),
      exclusion: selected.has(entry.agentId) ? null : !eligible(state, entry) ? 'invalid' : 'shared_source',
    })).sort((a, b) => a.agentId.localeCompare(b.agentId));
    return { ...summary, ballots, independentCount: selected.size, issues: Object.values(state.issues),
      challenges: Object.values(round.challenges), winner: round.winner ?? null };
  }

  function commitWorkflow(state, previousRunId, now) {
    const round = state.review;
    if (!round) return;
    if (previousRunId && previousRunId !== round.runId) {
      const old = workflowRuns.get(previousRunId);
      if (old) workflowRuns.set(previousRunId,
        { ...applyWorkflowEvent(old, { type: 'cancelled', reason: 'superseded' }, { now }), supersededBy: round.runId });
    }
    let run = workflowRuns.get(round.runId) ?? startWorkflow(project.id, round, state.mode, now);
    if (state.stoppedAt) run = applyWorkflowEvent(run, { type: 'cancelled', reason: 'stopped' }, { now });
    else {
      if (round.revealed && run.nodes[0].status !== 'completed') {
        run = applyWorkflowEvent(run, { type: 'node_completed', nodeId: 'collect' }, { now });
      }
      if (state.acceptance && run.status !== 'completed') {
        run = applyWorkflowEvent(run, { type: 'gate_completed', nodeId: 'accept', decision: { status: 'passed' } }, { now });
      }
    }
    workflowRuns.set(run.id, run);
  }

  return { configure, accepted, review, view, commitWorkflow, invalidate };
}
