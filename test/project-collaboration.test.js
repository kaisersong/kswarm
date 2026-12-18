import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createHub } from '../src/core/hub.js';

const ctx = { requestSource: 'user', transport: 'desktop_ipc', actorId: 'desktop-main' };
const project = { schemaVersion: 1, requestId: 'demo', members: ['dev', 'qa', 'design'], poAgent: 'po', name: 'Fixture', goal: 'Test' };
const inputDigest = '1'.repeat(64), candidateDigest = '2'.repeat(64), evidenceDigest = '3'.repeat(64);
const budget = () => ({ limits: { calls: 20 }, final: { calls: 4 }, concurrency: 3, deadlineAt: Date.now() + 120000 });
const settings = () => ({ mode: 'division', inputDigest, candidateDigest, producerId: 'dev', budget: budget() });
const body = (c, action, fields = {}) => ({
  requestId: randomUUID(), action, schemaVersion: 1, expectedRevision: c.revision, scopeDigest: c.scopeDigest, ...fields,
});
function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kswarm-collaboration-'));
  const dataDir = { backend: 'sqlite', filePath: join(root, 'state.sqlite'), legacyJsonPath: join(root, 'state.json') };
  const open = () => createHub({ silent: true, dataDir, ...options });
  let h = open();
  t.after(() => { h.closePersistence(); rmSync(root, { recursive: true, force: true }); });
  const id = h.createCollaborationProject(project, ctx).project.id;
  const snapshot = () => h.getCollaboration(id).collaboration;
  const run = (action, fields) => h.updateCollaboration(id, body(snapshot(), action, fields), ctx);
  const ok = (action, fields) => {
    const result = run(action, fields);
    assert.ok(result.ok, JSON.stringify(result));
    return result;
  };
  const setup = (members, fields = {}) => {
    const { taskIds } = h.handleHumanAddTasks(id, members.map((assignedAgent, i) =>
      ({ assignedAgent, id: 'task-' + i, title: 'Read note ' + i })), ctx);
    ok('configure', { ...settings(), ...fields });
    ok('activate');
    return taskIds;
  };
  return { root, id, snapshot, run, ok, setup, get hub() { return h; }, reopen() { h.closePersistence(); h = open(); } };
}
const claimBody = (taskId, agentId) => ({
  taskId, agentId, inputDigest, endpointId: agentId + '-endpoint', bindingVersion: 1, amount: { calls: 1 }, reservationId: randomUUID(),
});
const claimRef = ({ taskId, runId, epoch, endpointId, bindingVersion }) => ({ taskId, runId, epoch, endpointId, bindingVersion });

test('R05/R07/R08 atomic claim, cycle rejection, stop, unresolved effect and stale takeover across real SQLite restarts', t => {
  const s = fixture(t);
  const [a, b] = s.setup(['dev', 'qa']);
  const old = s.snapshot();
  const first = s.ok('claim', claimBody(a, 'dev')).receipt.claim;
  const second = s.ok('claim', claimBody(b, 'qa')).receipt.claim;
  assert.equal(s.hub.updateCollaboration(s.id, body(old, 'claim', claimBody(a, 'dev')), ctx).error, 'collaboration_revision_conflict');
  assert.equal(s.run('claim', claimBody(a, 'dev')).error, 'task_not_claimable');
  assert.equal(s.hub.handleResetTaskForRecovery(s.id, a).ok, false);
  assert.equal(s.hub.handleReassignTask(s.id, a, { newAgent: 'qa' }).ok, false);
  const deadlineAt = Date.now() + 5000;
  s.ok('waitFor', { ...claimRef(first), targetTaskId: b, waitId: 'w1', deadlineAt });
  assert.equal(s.run('waitFor', { ...claimRef(second), targetTaskId: a, waitId: 'w2', deadlineAt }).error, 'collaboration_wait_cycle');
  s.ok('endWait', { waitId: 'w1', evidenceDigest });
  const effect = { ...claimRef(first), effectKey: 'message-1', payloadDigest: evidenceDigest };
  const request = body(s.snapshot(), 'beginEffect', effect);
  assert.ok(s.hub.updateCollaboration(s.id, request, ctx).ok);
  s.reopen();
  assert.equal(s.hub.updateCollaboration(s.id, request, ctx).duplicate, true);
  assert.equal(s.run('beginEffect', effect).error, 'collaboration_effect_already_registered');
  s.ok('resolveEffect', { effectKey: 'message-1', status: 'unknown', evidenceDigest });
  const release = { ...claimRef(first), proof: 'isolated', evidenceDigest };
  assert.equal(s.run('release', release).error, 'collaboration_effect_unknown');
  s.ok('resolveEffect', { effectKey: 'message-1', status: 'absent', evidenceDigest });
  assert.equal(s.run('release', { ...release, proof: 'unresponsive' }).error, 'collaboration_release_proof_required');
  s.ok('release', release);
  const retry = s.ok('claim', claimBody(a, 'dev')).receipt.claim;
  assert.equal(retry.epoch, 2);
  assert.equal(s.run('submit', { ...claimRef(first), evidenceDigest, candidateDigest }).error, 'collaboration_stale_claim');
  s.ok('beginEffect', { ...effect, ...claimRef(retry) });
  s.ok('stop');
  s.reopen();
  assert.equal(s.snapshot().stopped, true);
  assert.equal(s.snapshot().claims.some(c => c.active), false);
  assert.equal(s.run('beginEffect', { ...effect, effectKey: 'another' }).error, 'collaboration_stopped');
  assert.equal(s.run('resolveEffect', { effectKey: 'message-1', status: 'absent', evidenceDigest }).error, 'collaboration_effect_token_mismatch');
  s.ok('resolveEffect', { effectKey: 'message-1', status: 'occurred', evidenceDigest, token: s.snapshot().effects[0].token });
  assert.equal(s.hub.getBoard(s.id).getTask(a).activeRunId, retry.runId);
  assert.equal(s.hub.deleteProject(s.id).ok, false);
});

test('authorized claim completes only the same board task, not a copy', t => {
  const s = fixture(t);
  const [id] = s.setup(['dev']);
  assert.equal(s.run('claim', claimBody(id, 'qa')).error, 'collaboration_candidate_unavailable');
  const ref = claimRef(s.ok('claim', claimBody(id, 'dev')).receipt.claim);
  s.ok('submit', { ...ref, candidateDigest, evidenceDigest });
  assert.equal(s.hub.getBoard(s.id).getTask(id).status, 'submitted');
  assert.equal(s.run('confirmTask', { ...ref, reviewerId: 'dev', candidateDigest, evidenceDigest }).ok, false);
  s.ok('confirmTask', { ...ref, reviewerId: 'qa', candidateDigest, evidenceDigest });
  s.reopen();
  assert.equal(s.hub.getBoard(s.id).getTask(id).status, 'done');
  assert.equal(s.hub.getBoard(s.id).getAllTasks().length, 1);
});

test('A04 project root reservations, in-flight freeze, real restart and duplicate settlement', t => {
  const s = fixture(t);
  s.ok('configure', settings());
  const reserve = (reservationId, calls, purpose = 'work') => ({ reservationId, purpose, amount: { calls } });
  s.ok('reserve', reserve('first', 8));
  assert.equal(s.run('reserve', reserve('first', 8)).error, 'budget_reservation_exists');
  s.ok('reserve', reserve('second', 6));
  assert.equal(s.snapshot().budget.available.calls, 2);
  const request = body(s.snapshot(), 'settle', { reservationId: 'first', status: 'spent', actual: { calls: 5 }, evidenceDigest });
  assert.ok(s.hub.updateCollaboration(s.id, request, ctx).ok);
  s.ok('settle', { reservationId: 'second', status: 'unknown', evidenceDigest });
  s.reopen();
  assert.equal(s.hub.updateCollaboration(s.id, request, ctx).duplicate, true);
  assert.equal(s.hub.updateCollaboration(s.id, { ...request, status: 'absent' }, ctx).error, 'collaboration_request_conflict');
  assert.equal(s.snapshot().budget.available.calls, 5);
  assert.equal(s.snapshot().budget.frozen.calls, 6);
  assert.equal(s.run('reserve', reserve('over', 6)).error, 'budget_insufficient');
  s.ok('reserve', reserve('finish', 4, 'final'));
  assert.equal(s.snapshot().budget.held.calls, 0);
  s.ok('settle', { reservationId: 'second', status: 'spent', actual: { calls: 7 }, evidenceDigest });
  assert.equal(s.snapshot().budget.overrun, true);
  assert.equal(s.run('reserve', reserve('again', 1)).error, 'budget_closed');
});

test('collaboration endpoint requires host token and rejects forged source, duplicate IDs and unversioned mutations', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kswarm-guard-http-'));
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; probe.close(); await once(probe, 'close');
  const token = randomUUID();
  const child = spawn(process.execPath, ['src/server/index.js'], {
    env: { ...process.env, HOME: root, USERPROFILE: root, KSWARM_DATA_ROOT: root, KSWARM_PORT: String(port),
      BROKER_URL: 'http://127.0.0.1:1', KSWARM_DESKTOP_MUTATION_TOKEN: token }, stdio: 'ignore',
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) { child.kill('SIGTERM'); await once(child, 'exit'); }
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  async function http(path, body, auth = true) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method: body ? 'POST' : 'GET', headers: auth ? { 'x-kswarm-mutation-token': token } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, ...await res.json() };
  }
  const until = Date.now() + 10000;
  for (;;) {
    const health = await http('/health').catch(() => null);
    if (health) { assert.ok(health.features.includes('project_collaboration_v1')); break; }
    if (child.exitCode !== null || Date.now() > until) throw Error('server_start_failed');
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  const create = '/projects/collaboration';
  assert.equal((await http(create, project, false)).status, 401);
  assert.equal((await http(create, { ...project, requestSource: 'user' })).ok, false);
  const created = await http(create, project);
  assert.ok(created.ok, JSON.stringify(created));
  assert.equal(created.project.status, 'created');
  assert.equal((await http(create, project)).duplicate, true);
  assert.equal((await http(create, { ...project, name: 'other' })).error, 'collaboration_request_conflict');
  const path = '/projects/' + created.project.id + '/collaboration';
  assert.equal((await http(path, undefined, false)).status, 401);
  const initial = (await http(path)).collaboration;
  const configure = body(initial, 'configure', settings());
  assert.equal((await http(path, { ...configure, requestSource: 'user' })).ok, false);
  assert.equal((await http(path, { ...configure, expectedRevision: undefined })).error, 'collaboration_revision_conflict');
  const one = await http(path, configure);
  assert.ok(one.ok, JSON.stringify(one));
  assert.equal((await http(path, configure)).duplicate, true);
  assert.equal((await http('/projects')).projects[0].collaborationV1, undefined);
  assert.equal((await http('/projects/' + created.project.id, undefined, false)).status, 401);
  assert.equal((await http('/projects', undefined, false)).projects.length, 0);
  const requests = ['one','two'].map(reservationId => body(one.collaboration, 'reserve',
    { purpose: 'work', reservationId, amount: { calls: 1 } }));
  const responses = await Promise.all(requests.map(request => http(path, request)));
  assert.equal(responses.filter(result => result.ok).length, 1);
  assert.equal(responses.find(result => !result.ok).error, 'collaboration_revision_conflict');
  assert.equal((await http('/projects/' + created.project.id + '/retry-plan', {})).status, 409);
}, { timeout: 15000 });

const qa = { agentId: 'qa', endpointId: 'qa-mac', modelFamily: 'alpha', required: true };
const second = { agentId: 'design', endpointId: 'dev-linux', modelFamily: 'beta', required: true };
const third = { agentId: 'po', endpointId: 'dev-linux', modelFamily: 'alpha', required: false };
const answer = (seat, extras = {}) => ({
  ...seat, inputDigest, candidateDigest, verdict: 'pass', evidenceDigest, readDigest: 'b'.repeat(64),
  isolated: true, issues: [], ...extras,
});

test('Q01/Q02 no pre-reveal ballot leak, missing seats and same family fail closed, independent of response order', t => {
  const s = fixture(t);
  s.ok('configure', { ...settings(), mode: 'independent', reviewers: [third, qa, second], minIndependent: 2 });
  assert.equal(s.run('seal', answer({ ...qa, endpointId: 'fake' })).error, 'collaboration_identity_mismatch');
  const privateDigest = 'c'.repeat(64);
  const first = s.ok('seal', answer(third, { evidenceDigest: privateDigest }));
  s.ok('seal', answer(qa));
  assert.equal(s.run('seal', answer(qa)).error, 'collaboration_seat_closed');
  assert.equal(s.run('reveal').error, 'collaboration_required_reviewer_missing');
  s.reopen();
  const snapshot = s.snapshot();
  assert.equal(snapshot.submittedCount, 2);
  assert.equal(snapshot.ballots, undefined);
  for (const data of [first, snapshot, s.hub.listProjects(), s.hub.getProject(s.id),
    s.hub.getProjectActivity(s.id), s.hub.getEventLog().getEvents(), s.hub.listProjectWorkflowRuns(s.id)]) {
    assert.equal(JSON.stringify(data).includes(privateDigest), false);
  }
  s.ok('seal', answer(second));
  const shown = s.ok('reveal').collaboration;
  assert.equal(shown.independentCount, 2);
  assert.deepEqual(shown.ballots.filter(b => b.eligible).map(b => b.agentId), ['design', 'qa']);
  s.ok('accept', { candidateDigest });
  s.reopen();
  assert.equal(s.snapshot().accepted, true);
  assert.equal(s.hub.getWorkflowRun(s.snapshot().reviewWorkflowId).status, 'completed');
  const family = { ...second, modelFamily: 'ALPHA' };
  s.ok('configure', { mode: 'independent', inputDigest, candidateDigest, producerId: 'dev',
    reviewers: [qa, family], changeDigest: evidenceDigest });
  s.ok('seal', answer(qa));
  s.ok('seal', answer(family));
  assert.equal(s.run('reveal').error, 'collaboration_quorum_missing');
});

test('Q03 disqualifying a seat cannot erase critical counterexamples or skip cross-examination', t => {
  const s = fixture(t);
  const issue = { id: 'broken', digest: 'b'.repeat(64), critical: true };
  s.ok('configure', { ...settings(), mode: 'adversarial', reviewers: [qa, second, third] });
  s.ok('seal', answer(third, { issues: [issue], verdict: 'reject' }));
  s.ok('seal', answer(second));
  s.ok('seal', answer(qa));
  s.ok('disqualify', { agentId: 'po', evidenceDigest });
  const status = s.ok('reveal').collaboration;
  assert.equal(status.issues[0].id, issue.id);
  assert.equal(s.run('accept', { candidateDigest }).error, 'collaboration_challenge_required');
  assert.equal(s.run('challenge', { agentId: 'po', targetAgentId: 'qa', evidenceDigest }).ok, false);
  s.ok('challenge', { agentId: 'design', targetAgentId: 'qa', evidenceDigest });
  s.ok('challenge', { agentId: 'qa', targetAgentId: 'design', evidenceDigest });
  assert.equal(s.run('accept', { candidateDigest }).error, 'collaboration_issue_pending');
  assert.equal(s.run('resolve', { issueId: 'broken', reviewerId: 'qa', decision: 'refuted', evidenceDigest }).ok, false);
  // Neither eligible challenger is independent of the disqualified source.
  // Restart with an independent source and verify the issue survives.
  const fresh = { ...second, endpointId: 'different', modelFamily: 'gamma' };
  s.ok('configure', { mode: 'adversarial', inputDigest, candidateDigest, producerId: 'dev',
    reviewers: [qa, fresh], changeDigest: evidenceDigest });
  s.ok('seal', answer(qa));
  s.ok('seal', answer(fresh));
  s.ok('reveal');
  s.ok('challenge', { agentId: 'design', targetAgentId: 'qa', evidenceDigest });
  s.ok('challenge', { agentId: 'qa', targetAgentId: 'design', evidenceDigest });
  assert.equal(s.run('accept', { candidateDigest }).error, 'collaboration_issue_pending');
  s.ok('resolve', { issueId: 'broken', reviewerId: 'design', decision: 'refuted', evidenceDigest });
  assert.equal(s.ok('accept', { candidateDigest }).collaboration.accepted, true);
});

test('Q04/Q05/Q06 single-seat division acceptance binds digest, actual effect permit and atomic scope checks', t => {
  const s = fixture(t);
  s.ok('configure', { ...settings(), reviewers: [qa], minIndependent: 1 });
  s.ok('seal', answer(qa));
  s.ok('reveal');
  const effect = { effectKey: 'local-commit', payloadDigest: 'f'.repeat(64), candidateDigest };
  assert.equal(s.run('beginEffect', effect).error, 'collaboration_acceptance_required');
  const permit = s.ok('accept', { candidateDigest }).receipt.acceptance;
  const request = body(s.snapshot(), 'beginEffect', { ...effect, acceptanceId: permit.id });
  const started = s.hub.updateCollaboration(s.id, request, ctx);
  assert.ok(started.ok);
  s.reopen();
  assert.equal(s.hub.updateCollaboration(s.id, request, ctx).duplicate, true);
  s.ok('resolveEffect', { effectKey: effect.effectKey, token: started.receipt.effect.token, status: 'occurred', evidenceDigest });
  assert.equal(s.run('beginEffect', { ...effect, acceptanceId: permit.id }).error, 'collaboration_effect_already_registered');
  const stale = body(s.snapshot(), 'beginEffect', { ...effect, effectKey: 'new', acceptanceId: permit.id });
  assert.ok(s.hub.handleHumanAddTasks(s.id, [{ id: 'extra', title: 'Check new material', assignedAgent: 'qa' }], ctx).ok);
  assert.equal(s.hub.updateCollaboration(s.id, stale, ctx).error, 'collaboration_revision_conflict');
  assert.equal(s.snapshot().accepted, false);
  assert.equal(s.snapshot().stale, true);
  assert.equal(s.run('beginEffect', { ...effect, effectKey: 'new', acceptanceId: permit.id }).error, 'collaboration_scope_changed');
});

test('Q06 withdrawal after stop only invalidates the matching proof and cannot restart work', t => {
  const s = fixture(t);
  s.ok('configure', { ...settings(), requiredEvidence: ['outcomes'] });
  s.ok('evidence', { kind: 'outcomes', evidenceDigest });
  s.ok('accept', { candidateDigest });
  s.ok('stop');
  s.reopen();
  assert.equal(s.run('withdrawEvidence', { kind: 'outcomes', evidenceDigest: inputDigest }).error, 'collaboration_evidence_missing');
  s.ok('withdrawEvidence', { kind: 'outcomes', evidenceDigest });
  s.reopen();
  assert.equal(s.snapshot().accepted, false);
  assert.equal(s.snapshot().evidence.length, 0);
  assert.equal(s.run('accept', { candidateDigest }).error, 'collaboration_stopped');
});

test('Q07 required business facts cannot be substituted or silently withdrawn', t => {
  const s = fixture(t);
  const subjectDigest = 'd'.repeat(64);
  s.ok('configure', { ...settings(), requiredEvidence: ['sent', { kind: 'received', subjectDigest }, 'independent'] });
  s.ok('evidence', { kind: 'sent', evidenceDigest });
  assert.equal(s.run('evidence', { kind: 'received', subjectDigest: inputDigest, evidenceDigest }).error, 'collaboration_evidence_subject_mismatch');
  s.ok('evidence', { kind: 'received', subjectDigest, evidenceDigest });
  assert.equal(s.run('accept', { candidateDigest }).error, 'collaboration_evidence_missing');
  s.ok('evidence', { kind: 'independent', evidenceDigest });
  const permit = s.ok('accept', { candidateDigest }).receipt.acceptance;
  s.ok('withdrawEvidence', { kind: 'independent', evidenceDigest });
  assert.equal(s.snapshot().accepted, false);
  assert.equal(s.run('beginEffect', { acceptanceId: permit.id, candidateDigest, effectKey: 'mail', payloadDigest: inputDigest }).ok, false);
  assert.equal(s.run('accept', { candidateDigest }).error, 'collaboration_evidence_missing');
});

test('A04 locked quote, missing price and delayed overrun across restart', t => {
  const s = fixture(t);
  const metered = { ...budget(), limits: { calls: 20, inputTokens: 5000, outputTokens: 2000, costMicros: 6000 } };
  const terms = { version: inputDigest, inputPerMillion: 1000000, outputPerMillion: 2000000 };
  assert.equal(s.run('configure', { ...settings(), budget: metered }).error, 'budget_tariff_required');
  s.ok('configure', { ...settings(), budget: { ...metered, tariff: terms } });
  const amount = { calls: 1, inputTokens: 2000, outputTokens: 500, costMicros: 3000 };
  const reserve = { reservationId: 'r1', purpose: 'work', tariffVersion: inputDigest, amount };
  assert.equal(s.run('reserve', { ...reserve, tariffVersion: evidenceDigest }).error, 'budget_tariff_changed');
  assert.equal(s.run('reserve', { ...reserve, amount: { calls: 1 } }).error, 'budget_token_bound_required');
  assert.equal(s.run('reserve', { ...reserve, amount: { ...amount, costMicros: 2999 } }).error, 'budget_quote_insufficient');
  assert.equal(s.run('reserve', { ...reserve, amount: { ...amount, costMicros: 6001 } }).error, 'budget_insufficient');
  s.ok('reserve', reserve);
  s.ok('settle', { reservationId: 'r1', status: 'unknown', evidenceDigest });
  s.reopen();
  assert.equal(s.snapshot().budget.frozen.costMicros, 3000);
  const late = body(s.snapshot(), 'settle', {
    reservationId: 'r1', status: 'spent', actual: { ...amount, costMicros: 3150 }, evidenceDigest,
  });
  assert.ok(s.hub.updateCollaboration(s.id, late, ctx).ok);
  s.reopen();
  assert.ok(s.hub.updateCollaboration(s.id, late, ctx).duplicate);
  assert.equal(s.snapshot().budget.excess.costMicros, 150);
  assert.equal(s.snapshot().budget.spent.costMicros, 3150);
  assert.equal(s.snapshot().budget.frozen.costMicros, 0);
  assert.equal(s.run('reserve', { ...reserve, reservationId: 'r2' }).error, 'budget_closed');
});

test('competition does not rank missing cost as a free candidate', t => {
  const s = fixture(t);
  s.ok('configure', { ...settings(), mode: 'competition', reviewers: [qa, second], suiteDigest: inputDigest });
  const comparison = { suiteDigest: inputDigest, costMicros: null, quality: 9, durationMs: 1000 };
  s.ok('seal', answer(qa, { comparison, candidateDigest: 'f'.repeat(64) }));
  s.ok('seal', answer(second, { comparison: { ...comparison, costMicros: 3000, durationMs: 500 } }));
  assert.equal(s.ok('reveal').collaboration.winner, second.agentId);
});

test('competition rejects incomparable test suites and ranks only passing candidates', t => {
  const s = fixture(t);
  s.ok('configure', { ...settings(), mode: 'competition', reviewers: [qa, second], suiteDigest: inputDigest });
  const comparison = { suiteDigest: inputDigest, costMicros: 3000, quality: 9, durationMs: 1000 };
  const winner = 'f'.repeat(64);
  s.ok('seal', answer(qa, { comparison, candidateDigest: winner }));
  assert.equal(s.run('seal', answer(second, { comparison: { ...comparison, suiteDigest: winner } })).error, 'collaboration_suite_mismatch');
  s.ok('seal', answer(second, { comparison: { ...comparison, quality: 10 }, verdict: 'reject' }));
  const revealed = s.ok('reveal').collaboration;
  assert.equal(revealed.winner, 'qa');
  assert.equal(revealed.candidateDigest, winner);
  assert.equal(s.run('accept', { candidateDigest }).error, 'collaboration_acceptance_mismatch');
  s.ok('accept', { candidateDigest: winner });
});

test('D02 offline desktop profile requires a fresh identity-bound read-only probe and grants no write permit', t => {
  const s = fixture(t, { getAgentProfiles: () => [
    { id: 'dev', runtimeSource: 'desktop-agent-runtime', status: 'offline', runtimeHealth: { state: 'offline' } },
  ] });
  const [taskId] = s.setup(['dev']);
  const req = claimBody(taskId, 'dev');
  const probe = { agentId: 'dev', endpointId: req.endpointId, bindingVersion: req.bindingVersion, digest: evidenceDigest, observedAt: Date.now() };
  assert.equal(s.run('claim', req).error, 'collaboration_candidate_unavailable');
  assert.equal(s.run('claim', { ...req, readOnlyProbe: { ...probe, endpointId: 'wrong' } }).ok, false);
  assert.equal(s.run('claim', { ...req, readOnlyProbe: { ...probe, observedAt: probe.observedAt - 120001 } }).ok, false);
  const { claim } = s.ok('claim', { ...req, readOnlyProbe: probe }).receipt;
  assert.deepEqual(claim.readOnlyProbe, probe);
  assert.equal(claim.leaseExpiresAt, Math.min(s.snapshot().budget.deadlineAt, probe.observedAt + 120000));
  assert.equal(s.run('beginEffect', { ...claimRef(claim), effectKey: 'write', payloadDigest: candidateDigest }).error, 'collaboration_readonly_claim');
  assert.equal(s.hub.getDispatchPlan(s.id).dispatchedTasks.length, 0);
  s.ok('submit', { ...claimRef(claim), candidateDigest, evidenceDigest });
  s.ok('settle', { reservationId: claim.reservationId, status: 'spent', actual: { calls: 1 }, evidenceDigest });
  assert.equal(s.hub.getBoard(s.id).getTask(taskId).status, 'submitted');
  s.ok('confirmTask', { ...claimRef(claim), candidateDigest, evidenceDigest, reviewerId: 'user.local' });
  assert.equal(s.hub.getBoard(s.id).getTask(taskId).status, 'done');
});

test('R05 prefer authorized substitute only after capacity check and positive handoff receipt', t => {
  const s = fixture(t, { getAgentProfiles: () => ['dev','qa'].map(id => ({
    id, roles: ['worker'], runtimeHealth: { state: 'healthy', taskCapabilities: ['analysis'] },
  })) });
  const { taskIds: [first, second] } = s.hub.handleHumanAddTasks(s.id, ['one', 'two'].map(id =>
    ({ id, title: 'Read text', assignedAgent: 'dev' })), ctx);
  s.ok('configure', { ...settings(), alternatives: { [second]: ['qa'] } });
  s.ok('activate');
  s.ok('claim', claimBody(first, 'dev'));
  const request = claimBody(second, 'qa');
  assert.equal(s.run('claim', request).error, 'collaboration_handoff_required');
  assert.ok(s.ok('claim', { ...request, acceptanceDigest: evidenceDigest }).receipt.claim.runId);
  assert.equal(s.hub.getBoard(s.id).getTask(second).assignedAgent, 'qa');
});

test('Q04 live artifact replacement before acceptance, publication or real approval invalidates the frozen candidate', t => {
  const s = fixture(t), file = join(s.root, 'artifacts', 'report.md');
  mkdirSync(join(s.root, 'artifacts'));
  const original = '# Report\n\nInitial file.';
  writeFileSync(file, original);
  const candidateDigest = createHash('sha256').update(original).digest('hex');
  const registered = s.hub.registerFinalDeliverable(s.id, {
    idempotencyKey: 'submit', kind: 'file', artifactRef: { path: file }, workFolder: s.root, expectedFormat: 'markdown',
  }, ctx);
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const deliverableId = registered.finalDeliverable.deliverableId;
  s.ok('configure', { ...settings(), candidateDigest, reviewers: [qa], deliverableId });
  s.ok('seal', answer(qa, { candidateDigest }));
  s.ok('reveal');
  const approve = () => s.hub.approveFinalDeliverable(s.id, deliverableId, { idempotencyKey: 'approval' }, ctx);
  assert.equal(approve().error, 'collaboration_acceptance_required');
  writeFileSync(file, '# Different bytes');
  assert.equal(s.run('accept', { candidateDigest }).error, 'collaboration_artifact_changed');
  writeFileSync(file, original);
  const permit = s.ok('accept', { candidateDigest }).receipt.acceptance;
  writeFileSync(file, '# Changed a second time');
  assert.equal(s.snapshot().accepted, false);
  assert.equal(s.run('beginEffect', { effectKey: 'publish', candidateDigest, payloadDigest: evidenceDigest, acceptanceId: permit.id }).ok, false);
  assert.equal(approve().error, 'collaboration_acceptance_required');
  assert.notEqual(s.hub.getProject(s.id).status, 'delivered');
});
