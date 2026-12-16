import assert from 'node:assert/strict';
import test from 'node:test';
import { NodeJournal } from '../src/node-journal.mjs';
import { tickAutomation } from '../src/node-automation.mjs';
import { BackendStore } from '../src/backend-store.mjs';
import { digest } from '../src/protocol.mjs';
import { observeV2 } from '../packages/opencode-relay/native.mjs';
import { snapshotIncomplete } from '../src/native-snapshot-recovery.mjs';

test('installed automation records native results offline and later publishes the original occurrence once', async () => {
  const backend = new BackendStore(':memory:');
  const owner = backend.authenticate(backend.bootstrap().token);
  const command = (actor, key, action, payload) => backend.command(actor, { key, action, payload });
  command(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
  const node = backend.authenticate(backend.enrolCredential(owner, 'node', 'credential').token);
  command(node, 'agent', 'agent.register', { id: 'agent', nodeId: 'node', name: 'Agent', mode: 'headless' });
  const start = Date.parse('2026-10-20T06:00:00Z');
  command(owner, 'schedule', 'schedule.install', { id: 'job', definition: { nodeId: 'node', targetAgentId: 'agent', enabled: true,
    instructions: 'Sweep inbox', cron: '* * * * *', timezone: 'Africa/Johannesburg', reviewPolicy: 'none' } });
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: backend.instance });
  let sends = 0;
  const binding = { id: 'binding', native: { snapshot: async () => ({ idle: true, messages: [], inbox: [] }), send: async () => { sends++; } },
    observe: () => ({ state: 'observed' }) };
  try {
    journal.consume(backend.events());
    await tickAutomation(journal, async () => binding, start);
    await tickAutomation(journal, async () => binding, start + 60000);
    const work = journal.works()[0];
    assert.ok(work);
    journal.save({ ...work, staged: { kind: 'result', payload: { candidate: 'sha256:one', summary: 'No new actions' } } });
    binding.observe = () => ({ state: 'finished', outcome: 'succeeded', messageId: 'terminal' });
    await tickAutomation(journal, async () => binding, start + 60000);
    await tickAutomation(journal, async () => binding, start + 60000);
    assert.equal(sends, 1);
    assert.equal(journal.work(work.id).execution.state, 'completed');
    binding.observe = () => ({ state: 'observed' });
    await tickAutomation(journal, async () => binding, start + 120000);
    assert.equal(sends, 2, 'Locally completed work must not block the next offline occurrence while publication awaits connectivity');
    await journal.flush(async (_method, _path, body) => backend.command(node, body));
    assert.equal(backend.all('occurrence').length, 1);
    assert.equal(backend.get('schedule', 'job').appliedRevision, 1);
    assert.equal(backend.all('occurrence')[0].summary, 'No new actions');
  } finally { journal.close(); backend.close(); }
});

for (const outcome of ['succeeded', 'failed', 'interrupted']) {
  test(`scheduled terminal ${outcome} without a submission publishes one explicit failure and releases capacity`, async () => {
    const backend = new BackendStore(':memory:');
    const owner = backend.authenticate(backend.bootstrap().token);
    const command = (actor, key, action, payload) => backend.command(actor, { key, action, payload });
    command(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
    const node = backend.authenticate(backend.enrolCredential(owner, 'node', 'credential').token);
    command(node, 'agent', 'agent.register', { id: 'agent', nodeId: 'node', name: 'Agent', mode: 'headless' });
    command(owner, 'schedule', 'schedule.install', { id: 'job', definition: { nodeId: 'node', targetAgentId: 'agent',
      enabled: true, instructions: 'Return a result', cron: '* * * * *', timezone: 'Africa/Johannesburg' } });
    const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: backend.instance });
    let sends = 0, terminal = false;
    const binding = { id: 'binding', native: { snapshot: async () => ({ idle: true, messages: [], inbox: [] }), send: async () => { sends++; } },
      observe: () => terminal ? { state: 'finished', outcome, messageId: 'terminal' } : { state: 'observed' } };
    const start = Date.parse('2026-10-20T06:00:00Z');
    try {
      journal.consume(backend.events());
      await tickAutomation(journal, async () => binding, start);
      await tickAutomation(journal, async () => binding, start + 60000);
      terminal = true;
      await tickAutomation(journal, async () => binding, start + 60001);
      await tickAutomation(journal, async () => binding, start + 60002);
      assert.equal(sends, 1);
      const work = journal.works()[0];
      assert.equal(work.state, 'settled');
      assert.equal(work.execution.state, 'failed');
      assert.equal(work.error, outcome === 'succeeded' ? 'missing_worker_submission' : `native_${outcome}`);
      assert.equal(JSON.parse(journal.db.prepare('SELECT data FROM occurrences').get().data).state, 'failed');
      const failure = journal.db.prepare("SELECT data FROM outbox WHERE json_extract(data,'$.command.action')='schedule.fail'").all();
      assert.equal(failure.length, 1);
      const payload = JSON.parse(failure[0].data).command.payload;
      assert.throws(() => command(owner, 'forbidden-failure', 'schedule.fail', payload), { code: 'forbidden' });
      assert.throws(() => command(node, 'forged-failure', 'schedule.fail', { ...payload, id: 'forged' }), { code: 'invalid_occurrence' });
      await journal.flush(async (_method, _path, body) => backend.command(node, body));
      journal.consume(backend.events());
      assert.equal(journal.work(work.id).execution.state, 'failed');
      assert.equal(journal.work(work.id).execution.result, undefined);
      assert.equal(backend.all('occurrence').length, 1);
      assert.equal(backend.all('occurrence')[0].reason, work.error);
      assert.equal(backend.all('occurrence')[0].candidate, undefined);
      terminal = false;
      await tickAutomation(journal, async () => binding, start + 120000);
      assert.equal(sends, 2);
    } finally { journal.close(); backend.close(); }
  });
}

test('failure of materialised scheduled continuation blocks its task without inventing a result', () => {
  const backend = new BackendStore(':memory:');
  try {
    const owner = backend.authenticate(backend.bootstrap().token);
    const cmd = (actor, key, action, payload) => backend.command(actor, { key, action, payload });
    cmd(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
    const node = backend.authenticate(backend.enrolCredential(owner, 'node', 'credential').token);
    cmd(node, 'agent', 'agent.register', { id: 'agent', nodeId: 'node', name: 'Agent', mode: 'headless' });
    const intendedAt = new Date().toISOString();
    cmd(owner, 'schedule', 'schedule.install', { id: 'job', definition: { nodeId: 'node', targetAgentId: 'agent',
      enabled: true, instructions: 'Check', at: intendedAt } });
    const id = `occurrence_${digest(['job', intendedAt])}`;
    const question = cmd(node, 'ask', 'schedule.ask', { id: 'question', occurrenceId: id, scheduleId: 'job',
      definitionRevision: 1, intendedAt, bindingId: 'binding', runId: 'original', prompt: 'Which region?', humanRequired: true });
    cmd(owner, 'answer', 'question.answer', { id: question.id, expectedRevision: question.revision, body: 'South Africa North' });
    let execution = backend.get('execution', id);
    cmd(node, 'continue', 'execution.continue', { id, expectedRevision: execution.revision, runId: 'continuation' });
    const payload = { id, scheduleId: 'job', definitionRevision: 1, intendedAt,
      reason: 'missing_worker_submission', evidence: 'Native terminal receipt, continuation run' };
    const receipt = cmd(node, 'failed', 'schedule.fail', payload);
    assert.equal(receipt.state, 'failed');
    assert.deepEqual(cmd(node, 'failed', 'schedule.fail', payload), receipt);
    assert.throws(() => cmd(node, 'failed', 'schedule.fail', { ...payload, reason: 'changed' }), { code: 'operation_conflict' });
    execution = backend.get('execution', id);
    assert.equal(execution.state, 'failed');
    assert.equal(execution.result, undefined);
    assert.equal(execution.failure.reason, 'missing_worker_submission');
    assert.equal(backend.get('task', execution.taskId).status, 'blocked');
    assert.equal(backend.get('question', question.id).status, 'answered');
  } finally { backend.close(); }
});

async function scheduledObservationFixture(t, options = {}) {
  const backend = new BackendStore(':memory:'); t.after(() => backend.close());
  const owner = backend.authenticate(backend.bootstrap().token);
  const command = (actor, key, action, payload) => backend.command(actor, { key, action, payload });
  command(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
  const node = backend.authenticate(backend.enrolCredential(owner, 'node', 'credential').token);
  command(node, 'agent', 'agent.register', { id: 'agent', nodeId: 'node', name: 'Headless worker', mode: 'headless' });
  command(owner, 'schedule', 'schedule.install', { id: 'job', definition: { nodeId: 'node', targetAgentId: 'agent',
    enabled: true, instructions: 'Check', cron: '* * * * *', timezone: 'Africa/Johannesburg' } });
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: backend.instance }); t.after(() => journal.close());
  const sends = [], probes = [];
  const native = { failSnapshot: false, snapshot: { messages: [], idle: true, inbox: [] } };
  const binding = { id: 'binding', identity: { sessionId: 'session' }, observe: observeV2, native: {
    snapshot: async input => {
      if (input) {
        probes.push(input);
        const { messageId, priorMessageIds } = sends.at(-1);
        assert.deepEqual(input, { sinceMessageId: messageId, priorMessageIds });
        if (native.failSnapshot) throw Object.assign(new Error(snapshotIncomplete), { code: snapshotIncomplete });
      }
      return native.snapshot;
    },
    send: async invocation => { sends.push(invocation); },
  } };
  const startedAt = Math.floor(Date.now() / 60_000) * 60_000;
  const api = async (method, path, body) => {
    if (method === 'POST') return backend.command(node, body);
    if (path.startsWith('/v1/events')) return backend.events({ cursor: new URL(path, 'http://local').searchParams.get('cursor') ?? undefined });
    if (path === '/v1/snapshot') return backend.snapshot();
    return backend.get('execution', decodeURIComponent(path.split('/').at(-1)));
  };
  const tick = (elapsed, resolve = async () => binding, backendApi) => tickAutomation(journal, resolve, startedAt + elapsed, backendApi, options);
  journal.consume(backend.events());
  await tick(-60_000);
  await tick(0);
  const work = journal.works()[0], { id } = work;
  // Model an occurrence admitted by the backend before its native prompt. Keep
  // the real backend failure/publication and node projection path under test.
  const execution = backend.save('execution', { ...work.execution, revision: 1, headlessScheduled: true, bindingId: binding.id });
  const invocation = { ...work.invocation, createdAt: new Date(startedAt).toISOString() };
  journal.save({ ...work, execution, invocation });
  const owned = { id: invocation.messageId, type: 'user', text: invocation.prompt };
  const publications = action => journal.db.prepare("SELECT data FROM outbox WHERE json_extract(data, '$.command.action')=?").all(action)
    .map(row => JSON.parse(row.data).command.payload);
  const flush = async () => {
    await journal.flush(api);
    await journal.poll(api);
  };
  const assertFailed = async (code, nextElapsed) => {
    const [failure, ...duplicates] = publications('schedule.fail');
    assert.deepEqual(duplicates, []);
    assert.equal(failure.id, id);
    assert.equal(failure.reason, code);
    assert.equal(failure.failure.code, code);
    assert.equal(failure.failure.stage, 'native');
    assert.equal(journal.db.prepare('SELECT state FROM occurrences WHERE id=?').get(id).state, 'failed');
    assert.equal(journal.work(id).state, 'settled');
    assert.equal(journal.work(id).error, code);
    assert.equal(journal.work(id).execution.state, 'accepted', 'Release backend-backed capacity only after projecting settlement');
    assert.deepEqual(JSON.parse(journal.db.prepare('SELECT data FROM execution_history').get().data).invocation, invocation);
    assert.equal(sends.length, 1, 'Never replay an unsettled invocation');
    await flush();
    assert.equal(journal.work(id).execution.state, 'failed');
    assert.equal(backend.get('execution', id).failure.reason, code);
    native.failSnapshot = false;
    native.snapshot = { messages: [], idle: true, inbox: [] };
    await tick(nextElapsed);
    assert.equal(sends.length, 2);
    assert.notEqual(sends[1].messageId, owned.id);
  };
  return { native, probes, sends, journal, id, owned, startedAt, tick, publications, assertFailed, flush, backend, api,
    cancel: () => command(owner, 'cancel', 'execution.cancel', { id, expectedRevision: backend.get('execution', id).revision, reason: 'Withdraw scheduled run' }),
    settleCancellation: () => command(node, 'settle-elsewhere', 'execution.settle', { id, expectedRevision: backend.get('execution', id).revision,
      outcome: 'cancelled', evidence: 'Cancellation already settled' }) };
}

test('scheduled foreign native input stays conflicted during grace, then times out without replay', async t => {
  const f = await scheduledObservationFixture(t, { conflictTimeoutMs: 10_000 });
  f.native.snapshot.messages = [f.owned, { id: 'foreign', type: 'user', text: 'Foreign input' }];
  await f.tick(1);
  assert.equal(f.journal.work(f.id).observation.reason, 'concurrent_native_input');
  assert.equal(f.journal.work(f.id).conflictAt, new Date(f.startedAt + 1).toISOString());
  await f.tick(10_000);
  assert.equal(f.journal.work(f.id).state, 'conflict');
  assert.deepEqual(f.publications('schedule.fail'), []);
  await f.tick(10_001);
  await f.assertFailed('concurrent_native_input', 60_000);
});

for (const alreadyTerminal of [false, true]) test(`a scheduled failure refused after cancellation is superseded (${alreadyTerminal ? 'already terminal' : 'cancellation pending'})`, async t => {
  const f = await scheduledObservationFixture(t, { conflictTimeoutMs: 10_000 });
  const getOccurrenceState = () => f.journal.db.prepare('SELECT state FROM occurrences WHERE id=?').get(f.id).state;
  f.native.snapshot.messages = [f.owned, { id: 'foreign', type: 'user', text: 'Foreign input' }];
  await f.tick(1);
  assert.equal(f.journal.work(f.id).observation.reason, 'concurrent_native_input');
  const { runId } = f.journal.work(f.id).execution;
  const key = `occurrence-failed:${f.id}:${runId}`;
  await f.tick(10_001, undefined, f.api);
  assert.equal(getOccurrenceState(), 'failed');
  assert.equal(f.journal.receipt(key).state, 'pending');

  assert.equal(f.cancel().cancellationRequested, true);
  await assert.rejects(f.journal.flush(f.api), { code: 'occurrence_ineligible' });
  assert.equal(f.journal.receipt(key).state, 'conflict');
  if (alreadyTerminal) assert.equal(f.settleCancellation().state, 'cancelled');
  await f.journal.poll(f.api);
  await f.tick(10_002, () => assert.fail('Settlement must not consult the native binding'), f.api);
  await f.flush();

  const refusal = f.journal.receipt(key);
  assert.equal(refusal.state, 'superseded');
  assert.equal(refusal.reconciliation, alreadyTerminal ? 'already_terminal_before_failure_publication' : 'cancelled_before_failure_publication');
  assert.equal(refusal.applied, false);
  assert.equal(f.journal.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state='conflict'").get().n, 0);
  const settlement = f.journal.receipt(`settle:${digest([f.id, runId])}`);
  assert.equal(settlement?.state, alreadyTerminal ? undefined : 'recorded');
  assert.equal(f.backend.get('execution', f.id).state, 'cancelled');
  assert.equal(getOccurrenceState(), 'cancelled');
  assert.equal(f.journal.work(f.id).state, 'settled');
  assert.equal(f.sends.length, 1);

  f.native.snapshot.messages = [];
  await f.tick(60_000);
  assert.equal(f.sends.length, 2);
  assert.notEqual(f.sends[1].messageId, f.owned.id);
});

test('an expired conflict settles even when native resolution would throw an identity mismatch', async t => {
  const f = await scheduledObservationFixture(t, { conflictTimeoutMs: 10_000 });
  f.native.snapshot.messages = [f.owned, { id: 'foreign', type: 'user', text: 'Foreign input' }];
  await f.tick(1);
  let resolutions = 0;
  await f.tick(10_001, async () => {
    resolutions++;
    throw Object.assign(new Error('Session replaced'), { code: 'native_identity_mismatch' });
  });
  assert.equal(resolutions, 0);
  await f.assertFailed('concurrent_native_input', 60_000);
});

test('a newly visible terminal cannot publish a staged result after the conflict deadline', async t => {
  const f = await scheduledObservationFixture(t, { conflictTimeoutMs: 60_000 });
  f.native.failSnapshot = true;
  await f.tick(1);
  f.journal.save({ ...f.journal.work(f.id), staged: { kind: 'result', payload: { candidate: 'sha256:late', summary: 'Late result' } } });
  f.native.failSnapshot = false;
  f.native.snapshot.messages = [f.owned, { id: 'late-terminal', type: 'idle', outcome: 'succeeded' }];
  const probes = f.probes.length;
  await f.tick(60_001);
  assert.equal(f.probes.length, probes);
  assert.deepEqual(f.publications('schedule.publish'), []);
  await f.assertFailed(snapshotIncomplete, 120_000);
});

test('a bounded snapshot recovers a scheduled overflow conflict and publishes its staged result', async t => {
  const f = await scheduledObservationFixture(t);
  f.native.failSnapshot = true;
  await f.tick(1);
  const conflicted = f.journal.work(f.id);
  assert.equal(conflicted.state, 'conflict');
  assert.equal(conflicted.error, snapshotIncomplete);
  assert.equal(conflicted.conflictAt, new Date(f.startedAt + 1).toISOString());
  const result = { candidate: 'sha256:finished', summary: 'Already submitted' };
  f.journal.save({ ...conflicted, staged: { kind: 'result', payload: result } });
  f.native.failSnapshot = false;
  f.native.snapshot.messages = [f.owned, { id: 'terminal', type: 'idle', outcome: 'succeeded' }];
  await f.tick(60_001);
  assert.equal(f.journal.work(f.id).state, 'settled');
  assert.equal(f.journal.work(f.id).error, null);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.publications('schedule.fail'), []);
  assert.deepEqual(f.publications('schedule.publish').map(({ candidate, summary }) => ({ candidate, summary })), [result]);
  await f.flush();
  assert.equal(f.backend.get('execution', f.id).state, 'completed');
});

test('scheduled snapshot overflow times out even while the next retry is backed off', async t => {
  const f = await scheduledObservationFixture(t, { conflictTimeoutMs: 65_000 });
  f.native.failSnapshot = true;
  await f.tick(1);
  await f.tick(60_001);
  const attempts = f.probes.length;
  assert.equal(attempts, 3, 'Re-observe once after the first backoff');
  await f.tick(65_000);
  assert.equal(f.journal.work(f.id).state, 'conflict');
  await f.tick(65_001);
  assert.equal(f.probes.length, attempts);
  await f.assertFailed(snapshotIncomplete, 120_000);
});

test('an unobserved scheduled prompt times out only once native input is idle and the inbox is empty', async t => {
  const f = await scheduledObservationFixture(t, { observationTimeoutMs: 10_000 });
  await f.tick(9_999);
  f.native.snapshot.idle = false;
  await f.tick(10_000);
  f.native.snapshot.idle = true;
  f.native.snapshot.inbox = [{ id: f.owned.id }];
  await f.tick(10_001);
  assert.deepEqual(f.publications('schedule.fail'), []);
  f.native.snapshot.inbox = [];
  await f.tick(10_002);
  assert.equal(f.journal.work(f.id).observation.reason, 'message_not_observed');
  await f.assertFailed('native_observation_timeout', 60_000);
});

test('schedule.ask hashes its command key so long occurrence, run, and caller keys never exceed 256 characters', async t => {
  const f = await scheduledObservationFixture(t);
  const longCallerKey = 'gmail-sweep:reconcile-receipt-verifier:' + 'a'.repeat(150);
  const work = f.journal.work(f.id);
  assert.ok(`schedule-question:${f.id}:${work.execution.runId}:${longCallerKey}`.length > 256);
  f.journal.save({ ...work,
    staged: { kind: 'question', key: longCallerKey, payload: { prompt: 'Confirm receipt reconciliation?', humanRequired: true } } });
  f.native.snapshot.messages = [f.owned, { id: 'terminal', type: 'idle', outcome: 'succeeded' }];
  await f.tick(1);
  const row = f.journal.db.prepare("SELECT key, data FROM outbox WHERE json_extract(data, '$.command.action') = 'schedule.ask'").get();
  assert.ok(row, 'schedule.ask queued');
  assert.match(row.key, /^schedule-question:[a-f0-9]{64}$/);
  assert.ok(row.key.length <= 256);
  await f.flush();
  const question = f.backend.all('question').find(q => q.prompt === 'Confirm receipt reconciliation?');
  assert.ok(question, 'schedule.ask committed cleanly on backend');
});
