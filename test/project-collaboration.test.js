import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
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
  return { id, snapshot, run, ok, setup, get hub() { return h; }, reopen() { h.closePersistence(); h = open(); } };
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
  assert.equal((await http('/projects/' + created.project.id + '/retry-plan', {})).status, 409);
}, { timeout: 15000 });
