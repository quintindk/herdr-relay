import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { call } from '../src/client.mjs';
import { BackendStore } from '../src/backend-store.mjs';
import { listEnrolments } from '../src/native-enrol.mjs';
import { NativeReceivers, onReceiverSettingsChange, receiverHotLoad, receiverRefresh, receiverWorkerIndex } from '../src/native-receivers.mjs';
import { deferSnapshot, snapshotBackedOff, snapshotBackoffSize } from '../src/native-snapshot-recovery.mjs';
import { tickAutomation } from '../src/node-automation.mjs';
import { submitNodeResult, tickNode } from '../src/node-execution.mjs';
import { nodeHeartbeat } from '../src/node-heartbeat.mjs';
import { NodeJournal, reservesBinding } from '../src/node-journal.mjs';
import { tickAgentNotices } from '../src/node-notices.mjs';
import { installLocalSchedule, tickLocalSchedules } from '../src/node-schedules.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { digest, RelayError } from '../src/protocol.mjs';
import { workerConnection } from '../packages/opencode-relay/worker-context.mjs';
import { headlessCronFixture } from './fixtures/headless-cron.mjs';

const identity = { nodeId: 'node', instanceId: 'instance' };
function journalFor(t, path = ':memory:') {
  const journal = new NodeJournal(path, identity); t.after(() => journal.close()); return journal;
}
function configFor(t) {
  const directory = mkdtempSync('/tmp/opencode/relay-perf-');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configFile = join(directory, 'node.json');
  writeFileSync(configFile, JSON.stringify({ identityVersion: 2, nodeId: identity.nodeId, stateDirectory: directory }), { mode: 0o600 });
  return { directory, configFile };
}
const incomplete = () => new RelayError('native_snapshot_incomplete', 'Snapshot was truncated', 409);

test('node startup never prints malformed private configuration bytes', t => {
  const { configFile } = configFor(t);
  const secret = 'SECRET_PRIVATE_CONFIG_CANARY_999';
  writeFileSync(configFile, `${secret} is not JSON`);
  const cli = fileURLToPath(new URL('../src/node-cli.mjs', import.meta.url));
  for (const [path, code, message] of [[configFile, 'invalid_config', 'Invalid private configuration JSON'],
    [`${configFile}.${secret}`, 'ENOENT', 'Node failed to start']]) {
    const { status, stdout, stderr, error } = spawnSync(process.execPath, [cli, '--config', path],
      { encoding: 'utf8', timeout: 5_000, env: { NODE_NO_WARNINGS: '1' } });
    assert.ifError(error);
    assert.equal(status, 1);
    assert.doesNotMatch(stdout + stderr, /SECRET_PRI/);
    assert.deepEqual(JSON.parse(stderr), { code, message });
  }
});

test('node startup does not print a backend refusal message, and the remote marker stays out of error JSON', async t => {
  const { directory, configFile } = configFor(t);
  const secret = 'REMOTE_BACKEND_CANARY_888';
  const paths = [];
  const backend = createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'unauthorised', message: secret }));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => new Promise(resolve => { backend.close(resolve); backend.closeAllConnections(); }));
  const connection = { url: `http://127.0.0.1:${backend.address().port}`, token: 'fixture' };
  await assert.rejects(nativeBackendClient(connection)('GET', '/v1/info'), error => {
    assert.ok(error instanceof RelayError);
    assert.equal(error.remote, true);
    assert.equal(error.message, secret, 'The transport still exposes the message to callers that explicitly use it');
    assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: 'unauthorised', status: 401 });
    return true;
  });
  writeFileSync(configFile, JSON.stringify({ nodeId: identity.nodeId, stateDirectory: directory, backend: connection, bindings: [] }));
  const cli = fileURLToPath(new URL('../src/node-cli.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli, '--config', configFile], { timeout: 5_000, env: { NODE_NO_WARNINGS: '1' } });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  assert.deepEqual(await once(child, 'close'), [1, null]);
  assert.deepEqual(paths, ['/v1/info', '/v1/info']);
  assert.doesNotMatch(stdout + stderr, /REMOTE_BACKEND_CANARY_888/);
  assert.deepEqual(JSON.parse(stderr), { code: 'unauthorised', message: 'Backend refused node startup' });
});

for (const scope of ['binding_bad', undefined]) test(`513 incomplete snapshots keep exact retry timing without suppressing healthy work (${scope ?? 'unscoped'})`, t => {
  const journal = journalFor(t);
  const keys = Array.from({ length: 513 }, (_, i) => `snapshot:${i}`);
  for (let cycle = 0; cycle < 4; cycle++) {
    const start = 1_000 + cycle * 60_000;
    for (const key of keys) deferSnapshot(journal, key, start, scope);
    assert.equal(snapshotBackoffSize(journal), scope ? 512 : 513);
    for (const clock of [start, start + 1_000, start + 59_999]) {
      assert.ok(keys.every(key => snapshotBackedOff(journal, key, clock, scope)));
      assert.equal(snapshotBackedOff(journal, 'execution:healthy', clock, 'binding_healthy'), false);
      assert.equal(snapshotBackedOff(journal, 'healthy-never-failed', clock), false);
    }
  }
  assert.ok(keys.every(key => !snapshotBackedOff(journal, key, 241_000, scope)));
  assert.equal(snapshotBackoffSize(journal), 0);

  for (const key of keys.slice(0, -1)) deferSnapshot(journal, key, 250_000, scope);
  deferSnapshot(journal, keys.at(-1), 310_000, scope);
  assert.equal(snapshotBackoffSize(journal), 1, 'A new delay sweeps expired entries before checking capacity');
  assert.equal(snapshotBackedOff(journal, keys[0], 310_001, scope), false);
});

test('a legacy settled local-only row in node.sqlite does not block a due offline occurrence on its binding', async t => {
  const { directory } = configFor(t);
  const journal = journalFor(t, join(directory, 'node.sqlite'));
  const clock = Date.parse('2026-12-01T00:00:00Z');
  const bindingId = 'shared-binding', id = 'legacy-occurrence';
  const legacy = { id, bindingId, state: 'settled', execution: { id, localOccurrence: true, state: 'accepted',
    targetAgentId: 'agent', targetNodeId: journal.nodeId } };
  journal.db.prepare('INSERT INTO work (id,state,data) VALUES (?,?,?)').run(id, legacy.state, JSON.stringify(legacy));
  assert.deepEqual(journal.openWorkForBinding(bindingId), []);
  assert.equal(reservesBinding(legacy), false);
  for (const backendExecution of [{ headlessScheduled: true }, { revision: 1 }]) {
    assert.equal(reservesBinding({ ...legacy, execution: { ...legacy.execution, ...backendExecution } }), true);
  }
  installLocalSchedule(journal, { id: 'next-schedule', revision: 1, enabled: true, nodeId: journal.nodeId,
    at: new Date(clock).toISOString(), targetAgentId: 'agent', instructions: 'Check offline' }, clock - 1);
  const sent = [];
  const binding = { id: bindingId, native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }),
    send: async invocation => sent.push(invocation) }, observe: () => ({ state: 'observed' }) };
  await tickAutomation(journal, async () => binding, clock);
  const next = journal.works().find(work => work.id !== id);
  assert.equal(next?.state, 'observing');
  assert.deepEqual(sent, [next.invocation]);
  assert.deepEqual(journal.work(id), legacy);
  const worker = { socketPath: join(directory, 'node.sock'), agentId: 'agent', bindingId, sessionId: 'fixture-session', token: 'fixture' };
  const service = await startNodeService({ journal, socketPath: worker.socketPath, workers: [worker] });
  t.after(() => service.close());
  const current = await call(worker, 'POST', '/work/current', { sessionId: worker.sessionId });
  assert.equal(current.execution.id, next.id, 'The legacy projection must not make the new run look ambiguous');
});

test('open-work helpers select indexed obligations, native reservations exclude review, and enrolment counts schedules once per target', async t => {
  const { directory, configFile } = configFor(t);
  const journal = journalFor(t, join(directory, 'node.sqlite'));
  const receivers = new NativeReceivers(journal);
  for (const id of ['agent', 'other']) receivers.enrol({ directory, id, name: id, transport: 'socket' });
  const save = (id, state, backendState, agent = 'agent', binding = 'binding') => journal.save({
    id, state, bindingId: binding, nativeConversationId: 'session', execution: { id, targetAgentId: agent, state: backendState },
  });
  save('active', 'observing', 'accepted');
  save('abandoned', 'administratively_abandoned', 'accepted');
  save('review', 'native_finished', 'in_review');
  save('settled', 'settled', 'completed');
  save('unresolved', 'terminal_unresolved', 'failed');
  save('another', 'observing', 'accepted', 'other', 'another-binding');
  const ids = list => list.map(item => item.id);
  const prepare = journal.db.prepare.bind(journal.db), queries = [];
  t.mock.method(journal.db, 'prepare', sql => { queries.push(sql); return prepare(sql); });
  for (const [helper, key, expected, index] of [
    ['openWorkForAgent', 'agent', ['active', 'review'], 'open_work_by_agent'],
    ['openWorkForBinding', 'binding', ['active', 'review'], 'open_work_by_binding'],
    ['openWorkForConversation', 'session', ['active', 'another', 'review'], 'open_work_by_conversation'],
  ]) {
    assert.deepEqual(ids(journal[helper](key)), expected);
    assert.ok(prepare(`EXPLAIN QUERY PLAN ${queries.at(-1)}`).get(key).detail.includes(`SEARCH work USING INDEX ${index}`));
  }
  assert.deepEqual(ids(journal.unsettledWorkForBinding('binding')), ['active', 'review']);
  assert.equal(journal.terminalUnresolvedWorkForBinding('binding'), true);
  assert.deepEqual(ids(journal.worksForBinding('binding')), ['abandoned', 'active', 'review', 'settled', 'unresolved']);
  const attachment = { agentId: 'agent', identity: { sessionId: 'session', directory, createdAt: 1 }, url: 'http://127.0.0.1',
    authFile: 'auth', expectedGeneration: 0, key: 'attach' };
  assert.throws(() => receivers.prepare(attachment), { code: 'native_session_reserved', status: 409 });
  save('active', 'settled', 'completed');
  save('another', 'settled', 'cancelled', 'other', 'another-binding');
  assert.equal(receivers.prepare(attachment).state, 'pending');
  for (const [id, targetAgentId] of [['one', 'agent'], ['two', 'agent'], ['three', 'other']]) {
    prepare('INSERT INTO schedules VALUES (?,?)').run(id, JSON.stringify({ id, definition: { targetAgentId } }));
  }
  const results = await listEnrolments({ configFile, api: async (_method, path) => path === '/v1/info' ? { instanceId: identity.instanceId }
    : { items: [{ id: 'agent' }, { id: 'other' }] } });
  assert.deepEqual(results.map(e => [e.id, e.installedSchedules, ids(e.obligations)]), [['agent', 2, ['review']], ['other', 1, []]]);
  assert.equal(prepare('PRAGMA user_version').get().user_version, 1);
});

test('production outbox and notice state queries use the state indexes', t => {
  const { db } = journalFor(t);
  for (const [table, sql, parameters = []] of [
    ['outbox', "SELECT data FROM outbox WHERE state='pending' ORDER BY rowid"],
    ['outbox', "SELECT data FROM outbox WHERE state='conflict'"],
    ['outbox', "SELECT COUNT(*) AS n FROM outbox WHERE state IN ('pending','conflict')"],
    ['notices', "SELECT data FROM notices WHERE state IN ('pending','observing','uncertain') ORDER BY rowid"],
    ['notices', "SELECT data FROM notices WHERE state IN ('observing','uncertain','conflict')"],
    ['notices', "SELECT data FROM notices WHERE state IN ('observing','uncertain')"],
    ['notices', "SELECT data FROM notices WHERE state IN ('observing','uncertain') AND id<>?", ['notice']],
  ]) {
    const details = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters).map(row => row.detail).join('\n');
    assert.match(details, new RegExp(`SEARCH ${table} USING (?:COVERING )?INDEX ${table}_state \\(state=\\?\\)`));
    assert.doesNotMatch(details, /\bSCAN\b/);
    if (table === 'outbox') assert.doesNotMatch(details, /TEMP B-TREE/);
  }
});

test('unchanged refresh is one PRAGMA and the next refresh sees an external attachInteractive write', async t => {
  const { directory, configFile } = configFor(t);
  const journal = journalFor(t, join(directory, 'node.sqlite'));
  const receivers = new NativeReceivers(journal);
  receivers.enrol({ directory, id: 'agent', name: 'Agent', transport: 'socket' });
  let result;
  const refresh = onReceiverSettingsChange(journal, () => { result = receivers.resolveAll(); });
  await refresh();
  assert.equal(result.active.get('agent'), null);
  const prepare = journal.db.prepare.bind(journal.db), queries = [];
  t.mock.method(journal.db, 'prepare', sql => { queries.push(sql); return prepare(sql); });
  await refresh();
  assert.deepEqual(queries, ['PRAGMA data_version']);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { attachInteractive } from ${JSON.stringify(new URL('../src/native-enrol.mjs', import.meta.url).href)};
    const [configFile, directory] = process.argv.slice(1);
    const session = { id: 'session', projectID: 'project', location: { directory }, time: { created: 1 } };
    await attachInteractive({ configFile, directory, agentId: 'agent', sessionId: session.id, key: 'external', expectedGeneration: 0,
      api: async (method, _path, command) => method === 'GET' ? { instanceId: 'instance' } :
        { id: 'agent', bindingRevision: 1, bindingId: command.payload.bindingId } }, {
      discover: async () => ({ url: 'http://127.0.0.1:12345', auth: { type: 'basic', username: 'opencode', password: 'fixture' } }),
      makeClient: () => ({ server: { info: async () => ({ version: '2.5.0' }) }, session: { get: async () => session } }),
    });
  `, configFile, directory]);
  queries.length = 0;
  await refresh();
  assert.equal(result.active.get('agent').identity.sessionId, 'session');
  assert.equal(queries.filter(sql => sql.includes('FROM settings')).length, 5);
  assert.ok(queries.every(sql => !sql.includes('WHERE key=?')));
  const oldVersion = journal.settingsVersion();
  journal.consume({ cursor: 'deleted', items: [{ id: 'event', type: 'agent.delete', entityId: 'agent', revision: 2,
    data: { id: 'agent', nodeId: 'node', revision: 2, deletedAt: 'now' } }] });
  assert.notEqual(journal.settingsVersion(), oldVersion);
  await refresh();
  assert.equal(result.active.has('agent'), false);
});

test('receiver refresh retries a failure and does not consume a settings write during native loading', async t => {
  const journal = journalFor(t), receivers = new NativeReceivers(journal);
  let attempts = 0, duringLoad;
  const refresh = onReceiverSettingsChange(journal, async () => {
    attempts++;
    if (attempts === 1) throw Error('Native load failed');
    duringLoad = receivers.resolveAll();
    if (attempts === 2) {
      await Promise.resolve();
      receivers.enrol({ id: 'late', name: 'Late', transport: 'socket', directory: '/workspace' });
    }
  });
  await assert.rejects(refresh, /Native load failed/);
  await refresh();
  assert.equal(duringLoad.active.has('late'), false);
  await refresh();
  assert.equal(duringLoad.active.has('late'), true);
  await refresh();
  assert.equal(attempts, 3);
});

test('headless hot-load publishes its worker context immediately without slowing warm receiver refresh', async t => {
  const { directory } = configFor(t), index = join(directory, 'worker-index.json');
  const journal = journalFor(t, join(directory, 'node.sqlite')), receivers = new NativeReceivers(journal);
  const bindings = new Map(), historicalBindings = new Map(), contextFiles = new Map(), nativeEndpoints = new Map();
  const binding = { id: 'binding', agentId: 'headless', identity: { sessionId: 'headless-session' }, headlessSetupId: 'setup' };
  const contextFile = join(directory, 'worker-headless.json');
  const worker = { agentId: binding.agentId, sessionId: binding.identity.sessionId };
  const loadBinding = async entry => {
    writeFileSync(contextFile, JSON.stringify(worker), { mode: 0o600 });
    contextFiles.set(entry.id, contextFile);
    historicalBindings.set(entry.id, entry);
    bindings.set(entry.agentId, entry);
    return entry;
  };
  const publishWorkerIndex = receiverWorkerIndex({ path: index, nodeId: journal.nodeId, bindings, historicalBindings, contextFiles });
  const refresh = receiverRefresh({ receivers, bindings, historicalBindings, nativeEndpoints, loadBinding, publishWorkerIndex,
    reportError: error => assert.fail(error) });
  const hotLoad = receiverHotLoad({ receivers, loadBinding, publishWorkerIndex });
  const readIndex = () => JSON.parse(readFileSync(index, 'utf8'));
  const readWorker = () => workerConnection({ workerDirectory: directory }, binding.identity.sessionId);
  await refresh();
  assert.deepEqual(readIndex().sessions, {});
  assert.throws(readWorker, { code: 'relay_not_attached' });

  const prepare = journal.db.prepare.bind(journal.db), queries = [];
  t.mock.method(journal.db, 'prepare', sql => { queries.push(sql); return prepare(sql); });
  const assertWarm = async () => {
    queries.length = 0;
    await refresh();
    assert.deepEqual(queries, ['PRAGMA data_version']);
  };
  receivers.put('headless-op:setup', { binding, phase: 'binding' });
  await refresh(); // Consume the durable headless binding write.
  await assertWarm();

  const epoch = journal.localSettingsEpoch;
  await hotLoad(binding);
  assert.equal(journal.localSettingsEpoch, epoch + 1);
  // Read before any subsequent refresh, as the native readiness tools do.
  assert.deepEqual(readIndex(), { nodeId: journal.nodeId, sessions: { 'headless-session': contextFile } });
  assert.deepEqual(readWorker(), worker);

  receivers.put('headless-op:setup', { binding, phase: 'probe' });
  await refresh(); // Consume the hot-load invalidation.
  receivers.put('headless-op:setup', { binding, phase: 'checking' });
  await refresh();
  await assertWarm();
});

test('receiver refresh retries interactive, headless and skipped configured bindings after five seconds', async t => {
  const { directory } = configFor(t), index = join(directory, 'worker-index.json');
  const journal = journalFor(t, join(directory, 'node.sqlite')), receivers = new NativeReceivers(journal);
  const bindings = new Map(), historicalBindings = new Map(), contextFiles = new Map(), nativeEndpoints = new Map();
  const definition = agentId => ({ id: `binding-${agentId}`, agentId, identity: { sessionId: `session-${agentId}` } });
  const interactive = { ...definition('interactive'), receiverGeneration: 1 };
  const headless = { ...definition('headless'), headlessSetupId: 'setup' };
  const configured = definition('configured');
  receivers.enrol({ directory, id: interactive.agentId, name: 'Interactive', transport: 'socket' });
  receivers.put(`native-binding:${interactive.id}`, interactive);
  receivers.put(`receiver:${interactive.agentId}`, { bindingId: interactive.id, state: 'active', generation: 1 });
  const epoch = journal.localSettingsEpoch;
  receivers.put('headless-op:setup', { binding: headless });
  assert.equal(journal.localSettingsEpoch, epoch + 1);
  const publishWorkerIndex = receiverWorkerIndex({ path: index, nodeId: journal.nodeId, bindings, historicalBindings, contextFiles });
  const attempts = [], diagnostics = [];
  let clock = 0, reachable = false, configuredReady = false;
  const refresh = receiverRefresh({ receivers, bindings, historicalBindings, nativeEndpoints, publishWorkerIndex, clock: () => clock,
    extraBindings: () => [...receivers.list('headless-op').map(op => op.binding), configured],
    reportError: error => diagnostics.push(error.code),
    onExtraBindingError: (_error, entry) => diagnostics.push(['headless_binding_blocked', entry.agentId]),
    loadBinding: async entry => {
      attempts.push(entry.agentId);
      if (entry.agentId === 'configured' && !configuredReady) return; // An owned launch may be uncertain without throwing.
      if (!reachable) throw new RelayError('native_unavailable', 'Fixture endpoint unavailable', 503);
      historicalBindings.set(entry.id, entry);
      contextFiles.set(entry.id, join(directory, `${entry.id}.json`));
      if (!entry.receiverGeneration) bindings.set(entry.agentId, entry);
      return entry;
    } });
  const sessions = () => Object.keys(JSON.parse(readFileSync(index, 'utf8')).sessions).sort();
  await refresh();
  assert.equal(bindings.size, 0); assert.deepEqual(sessions(), []);
  assert.deepEqual(diagnostics, ['native_unavailable', ['headless_binding_blocked', 'headless']]);
  reachable = true; clock = 4_999;
  await refresh();
  assert.deepEqual(attempts, ['interactive', 'headless', 'configured']);
  clock = 5_000;
  await refresh();
  assert.equal(bindings.size, 2); assert.deepEqual(sessions(), ['session-headless', 'session-interactive']);
  clock = 10_000; configuredReady = true;
  await refresh();
  assert.equal(bindings.size, 3); assert.deepEqual(sessions(), ['session-configured', 'session-headless', 'session-interactive']);
  assert.deepEqual(attempts, ['interactive', 'headless', 'configured', 'interactive', 'headless', 'configured', 'configured']);
  const prepare = journal.db.prepare.bind(journal.db), queries = [];
  t.mock.method(journal.db, 'prepare', sql => { queries.push(sql); return prepare(sql); });
  clock = 15_000;
  await refresh();
  assert.deepEqual(queries, ['PRAGMA data_version']);
});

test('retiring a loaded receiver removes its active binding, endpoint and worker index entry', async t => {
  const { directory } = configFor(t), index = join(directory, 'worker-index.json');
  const journal = journalFor(t, join(directory, 'node.sqlite')), receivers = new NativeReceivers(journal);
  const bindings = new Map(), historicalBindings = new Map(), contextFiles = new Map(), nativeEndpoints = new Map();
  const entries = ['retiring', 'healthy'].map(agentId => ({ id: `binding-${agentId}`, agentId, receiverGeneration: 1,
    identity: { sessionId: `ses_${agentId}` } }));
  for (const entry of entries) {
    receivers.enrol({ directory, id: entry.agentId, name: entry.agentId, transport: 'socket' });
    receivers.put(`native-binding:${entry.id}`, entry);
    receivers.put(`receiver:${entry.agentId}`, { bindingId: entry.id, state: 'active', generation: 1 });
  }
  const publishWorkerIndex = receiverWorkerIndex({ path: index, nodeId: journal.nodeId, bindings, historicalBindings, contextFiles });
  const loadBinding = async entry => {
    historicalBindings.set(entry.id, entry);
    contextFiles.set(entry.id, join(directory, `${entry.id}.json`));
    nativeEndpoints.set(entry.identity.sessionId, entry.agentId);
    return entry;
  };
  const refresh = receiverRefresh({ receivers, bindings, historicalBindings, nativeEndpoints, loadBinding, publishWorkerIndex,
    reportError: error => assert.fail(error) });
  const sessions = () => Object.keys(JSON.parse(readFileSync(index, 'utf8')).sessions).sort();
  await refresh();
  assert.equal(bindings.size, 2);
  assert.deepEqual(sessions(), ['ses_healthy', 'ses_retiring']);

  receivers.put('retired-binding:binding-retiring', { state: 'retired' });
  await receiverHotLoad({ receivers, loadBinding, publishWorkerIndex })(entries[1]);
  assert.deepEqual(sessions(), ['ses_healthy'], 'Hot-load index publication must not leak a retired session before refresh');
  await refresh();
  assert.deepEqual([...bindings.keys()], ['healthy']);
  assert.deepEqual([...nativeEndpoints], [['ses_healthy', 'healthy']]);
  assert.deepEqual(sessions(), ['ses_healthy']);
  assert.equal(historicalBindings.has('binding-retiring'), true, 'Retirement does not erase historical binding evidence');
  await refresh();
  assert.equal(bindings.has('retiring'), false, 'An unchanged retired designation cannot restore a binding');
});

test('retiring an old endpoint frees it while the same agent keeps its replacement endpoint', async t => {
  const { directory } = configFor(t), index = join(directory, 'worker-index.json');
  const journal = journalFor(t, join(directory, 'node.sqlite')), receivers = new NativeReceivers(journal);
  const bindings = new Map(), historicalBindings = new Map(), contextFiles = new Map(), nativeEndpoints = new Map();
  const original = { id: 'binding-a1', agentId: 'agent-a', receiverGeneration: 1, nativeEndpoint: 'ep-old', identity: { sessionId: 'ses_old' } };
  const replacement = { id: 'binding-a2', agentId: 'agent-a', receiverGeneration: 2, nativeEndpoint: 'ep-new', identity: { sessionId: 'ses_new' } };
  receivers.enrol({ directory, id: 'agent-a', name: 'Agent A', transport: 'socket' });
  receivers.put(`native-binding:${original.id}`, original);
  const designate = entry => {
    receivers.put(`native-binding:${entry.id}`, entry);
    receivers.put(`receiver:${entry.agentId}`, { bindingId: entry.id, state: 'active', generation: entry.receiverGeneration });
  };
  designate(replacement);
  const publishWorkerIndex = receiverWorkerIndex({ path: index, nodeId: journal.nodeId, bindings, historicalBindings, contextFiles });
  const loadBinding = async entry => {
    const existingAgent = nativeEndpoints.get(entry.nativeEndpoint);
    assert.ok(!existingAgent || existingAgent === entry.agentId, 'conversation_alias');
    nativeEndpoints.set(entry.nativeEndpoint, entry.agentId);
    historicalBindings.set(entry.id, entry);
    contextFiles.set(entry.id, join(directory, `${entry.id}.json`));
    return entry;
  };
  const refresh = receiverRefresh({ receivers, bindings, historicalBindings, nativeEndpoints, loadBinding, publishWorkerIndex,
    reportError: error => assert.fail(error) });
  const sessions = () => JSON.parse(readFileSync(index, 'utf8')).sessions;
  await refresh();
  assert.equal(historicalBindings.size, 2);
  assert.equal(bindings.get('agent-a')?.id, replacement.id);
  assert.deepEqual([...nativeEndpoints], [['ep-old', 'agent-a'], ['ep-new', 'agent-a']]);

  receivers.put(`retired-binding:${original.id}`, { state: 'retired' });
  await refresh();
  assert.equal(nativeEndpoints.has('ep-old'), false);
  assert.equal(nativeEndpoints.get('ep-new'), 'agent-a');
  assert.deepEqual(sessions(), { ses_new: contextFiles.get(replacement.id) });

  receivers.enrol({ directory, id: 'agent-b', name: 'Agent B', transport: 'socket' });
  const reusable = { ...original, id: 'binding-b1', agentId: 'agent-b' };
  designate(reusable);
  await refresh();
  assert.equal(bindings.get('agent-b')?.id, reusable.id);
  receivers.put('retired-binding:unrelated', { state: 'retired' });
  await refresh();
  assert.equal(nativeEndpoints.get('ep-old'), 'agent-b', 'A retained replacement protects the reused endpoint from later prunes');
  assert.equal(nativeEndpoints.get('ep-new'), 'agent-a');
  assert.deepEqual(sessions(), { ses_new: contextFiles.get(replacement.id), ses_old: contextFiles.get(reusable.id) });
});

test('failed replacement is fenced before loading and a separate attachment reaches the worker index', async t => {
  const { directory } = configFor(t), path = join(directory, 'node.sqlite'), index = join(directory, 'worker-index.json');
  const journal = journalFor(t, path), receivers = new NativeReceivers(journal);
  for (const id of ['agent', 'healthy']) receivers.enrol({ directory, id, name: id, transport: 'socket' });
  const attach = (registry, agentId, sessionId, expectedGeneration) => {
    const operation = registry.prepare({ agentId, identity: { sessionId, directory, createdAt: 1 },
      url: 'http://127.0.0.1:12345', authFile: 'fixture', expectedGeneration, key: sessionId });
    registry.confirm(operation, { id: agentId, bindingId: operation.binding.id, bindingRevision: expectedGeneration + 1 });
    return operation.binding;
  };
  const original = attach(receivers, 'agent', 'original', 0);
  const bindings = new Map(), historicalBindings = new Map(), contextFiles = new Map(), nativeEndpoints = new Map();
  const publishWorkerIndex = receiverWorkerIndex({ path: index, nodeId: journal.nodeId, bindings, historicalBindings, contextFiles });
  const readIndex = () => JSON.parse(readFileSync(index, 'utf8')).sessions;
  const errors = [], probes = [];
  let clock = 0, reachable = false;
  const refresh = receiverRefresh({ receivers, bindings, historicalBindings, nativeEndpoints, publishWorkerIndex,
    clock: () => clock, reportError: error => errors.push(error.code), loadBinding: async entry => {
      const { sessionId } = entry.identity;
      probes.push(sessionId);
      if (sessionId === 'replacement') {
        assert.equal(bindings.has('agent'), false, 'Old receiver must be removed before replacement native I/O');
        if (!reachable) throw new RelayError('native_unavailable', 'Fixture endpoint unavailable', 503);
      }
      historicalBindings.set(entry.id, entry);
      contextFiles.set(entry.id, join(directory, `context-${sessionId}.json`));
      return entry;
    } });
  await refresh();
  assert.equal(bindings.get('agent')?.id, original.id);

  // A separate writer commits both attachment designations before the next daemon refresh.
  const writer = new NodeJournal(path, identity);
  let replacement, healthy;
  try {
    const external = new NativeReceivers(writer);
    replacement = attach(external, 'agent', 'replacement', 1);
    healthy = attach(external, 'healthy', 'healthy-session', 0);
  } finally { writer.close(); }
  await refresh();
  assert.deepEqual(errors, ['native_unavailable']);
  assert.equal(bindings.has('agent'), false);
  assert.equal(bindings.get('healthy')?.id, healthy.id);
  assert.deepEqual(readIndex(), { original: contextFiles.get(original.id), 'healthy-session': contextFiles.get(healthy.id) });
  assert.ok(historicalBindings.has(original.id), 'Already-pinned work retains the original context');

  clock = 4_999;
  await refresh();
  assert.equal(probes.filter(id => id === 'replacement').length, 1);
  clock = 5_000;
  reachable = true;
  await refresh();
  assert.equal(bindings.get('agent')?.id, replacement.id);
  assert.equal(readIndex().replacement, contextFiles.get(replacement.id));
  assert.equal(probes.filter(id => id === 'healthy-session').length, 1);
});

test('snapshot overflow isolates admitted and pending occurrences, backs off and never sends a replay', async t => {
  const journal = journalFor(t), clock = Date.parse('2026-12-01T00:00:00Z');
  for (const id of ['bad', 'pending', 'healthy']) installLocalSchedule(journal, { id, revision: 1, enabled: true, nodeId: journal.nodeId,
    at: new Date(clock).toISOString(), targetAgentId: id, instructions: 'Check' }, clock - 1);
  const occurrences = tickLocalSchedules(journal, clock), bad = occurrences.find(item => item.scheduleId === 'bad');
  const invocation = { messageId: 'original' }, observation = { state: 'observed', messageId: 'original' };
  journal.save({ id: bad.id, state: 'observing', bindingId: 'bad', invocation, observation,
    execution: { id: bad.id, targetAgentId: 'bad', state: 'accepted', localOccurrence: true } });
  const probes = { bad: 0, pending: 0, healthy: 0 }, sends = [];
  const resolve = async id => ({ id, native: { snapshot: async () => {
    probes[id]++;
    if (id !== 'healthy') throw incomplete();
    return { idle: true, messages: [], inbox: [] };
  }, send: async () => sends.push(id) }, observe: () => ({ state: 'observed' }) });
  await tickAutomation(journal, resolve, clock);
  await tickAutomation(journal, resolve, clock + 1_000);
  const work = journal.work(bad.id);
  assert.deepEqual(work.invocation, invocation);
  assert.deepEqual(work.previousSnapshotObservation, observation);
  assert.deepEqual(work.observation, { state: 'conflict', reason: 'native_snapshot_incomplete' });
  assert.equal(work.state, 'conflict');
  assert.deepEqual([probes.bad, probes.pending], [1, 1]);
  assert.deepEqual(sends, ['healthy']);
  const pending = JSON.parse(journal.db.prepare("SELECT data FROM occurrences WHERE schedule_id='pending'").get().data);
  assert.equal(pending.state, 'pending');
  assert.deepEqual(pending.admission, { state: 'blocked', reason: 'native_snapshot_incomplete' });
  await tickAutomation(journal, resolve, clock + 60_000);
  assert.equal(probes.pending, 2);
});

test('admitted scheduled work without a prompt retries after snapshot backoff or cancels during it', async t => {
  const journal = journalFor(t), started = Date.parse('2026-12-01T00:00:00Z');
  for (const id of ['retry', 'cancel']) installLocalSchedule(journal, { id, revision: 1, enabled: true, nodeId: journal.nodeId,
    at: new Date(started).toISOString(), targetAgentId: id, instructions: 'Check' }, started - 1);
  const occurrences = new Map(tickLocalSchedules(journal, started).map(item => [item.scheduleId, item]));
  const getOccurrence = id => JSON.parse(journal.db.prepare('SELECT data FROM occurrences WHERE id=?').get(id).data);
  for (const item of occurrences.values()) {
    const bindingId = item.scheduleId;
    const admission = { state: 'recorded', receiptKey: `admission-${bindingId}` };
    journal.db.prepare('UPDATE occurrences SET state=?,data=? WHERE id=?').run('admitted', JSON.stringify({ ...item, state: 'admitted', bindingId, admission }), item.id);
    journal.save({ id: item.id, state: 'pending', bindingId, invocation: null,
      execution: { id: item.id, revision: 1, bindingId, runId: `run-${bindingId}`, targetNodeId: journal.nodeId,
        targetAgentId: item.scheduleId, state: 'accepted', localOccurrence: true } });
  }
  let clock = started;
  const probes = { retry: 0, cancel: 0 }, sends = [];
  const resolve = async id => ({ id, native: { snapshot: async () => {
    probes[id]++;
    if (clock < started + 60_000 || id === 'cancel') throw incomplete();
    return { idle: true, messages: [], inbox: [] };
  }, send: async () => sends.push(id) }, observe: () => ({ state: 'observed' }) });
  const api = async (_method, path) => journal.work(path.split('/').at(-1)).execution;
  await tickAutomation(journal, resolve, clock, api);
  for (const { id, scheduleId } of occurrences.values()) {
    assert.equal(journal.work(id).state, 'pending');
    assert.equal(journal.work(id).invocation, null);
    assert.deepEqual(getOccurrence(id).admission, { state: 'blocked', reason: 'native_snapshot_incomplete', receiptKey: `admission-${scheduleId}` });
  }
  const cancelledId = occurrences.get('cancel').id, work = journal.work(cancelledId);
  journal.save({ ...work, execution: { ...work.execution, cancellationRequested: true, revision: 2 } });
  clock += 1_000;
  await tickAutomation(journal, id => id === 'cancel' ? assert.fail('No native binding is necessary to settle uninvoked cancellation') : resolve(id), clock, api);
  assert.equal(getOccurrence(cancelledId).state, 'cancelled');
  assert.equal(journal.work(cancelledId).state, 'settled');
  assert.deepEqual(probes, { retry: 1, cancel: 1 });
  assert.deepEqual(sends, []);
  const receipt = JSON.parse(journal.db.prepare('SELECT data FROM outbox').get().data);
  assert.equal(receipt.command.payload.outcome, 'cancelled');
  clock = started + 61_000;
  await tickAutomation(journal, resolve, clock, api);
  assert.deepEqual(probes, { retry: 3, cancel: 1 });
  assert.deepEqual(sends, ['retry']);
  assert.ok(journal.work(occurrences.get('retry').id).invocation);
  assert.deepEqual(getOccurrence(occurrences.get('retry').id).admission, { state: 'admitted', receiptKey: 'admission-retry' });
});

function executionSnapshotFixture(t, overflowProbe) {
  const backend = new BackendStore(':memory:'); t.after(() => backend.close());
  const owner = backend.authenticate(backend.bootstrap().token);
  const command = (actor, key, action, payload) => backend.command(actor, { key, action, payload });
  command(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
  const node = backend.authenticate(backend.enrolCredential(owner, 'node', 'node-credential').token);
  for (const id of ['agent', 'other']) command(node, `agent-${id}`, 'agent.register', { id, nodeId: node.id, mode: 'headless', name: id });
  const journal = new NodeJournal(':memory:', { nodeId: node.id, instanceId: backend.instance }); t.after(() => journal.close());
  let clock = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const admissions = [], sends = [], commands = [], acceptedCounts = [], finished = new Set();
  const accepted = bindingId => backend.all('execution').filter(e => e.bindingId === bindingId && e.state === 'accepted').map(e => e.id);
  const api = async (method, path, body) => {
    if (method === 'POST') {
      const result = backend.command(node, body);
      commands.push(body);
      if (body.action === 'execution.admit') {
        admissions.push(result.id);
        acceptedCounts.push(accepted(result.bindingId).length);
      }
      return result;
    }
    const url = new URL(path, 'http://fixture');
    if (url.pathname === '/v1/events') return backend.events({ cursor: url.searchParams.get('cursor') ?? undefined });
    if (url.pathname === '/v1/snapshot') return backend.snapshot();
    const [, , collection, id] = url.pathname.split('/');
    return backend.get({ executions: 'execution', tasks: 'task' }[collection], id);
  };
  let sharedProbes = 0;
  const binding = id => ({ id, native: {
    // Report idle even when Relay owns the binding. Exclusivity must come from
    // the journal guard, not the native runtime's availability hint.
    snapshot: async () => {
      if (id === 'shared-binding' && ++sharedProbes === overflowProbe) throw incomplete();
      return { idle: true, inbox: [], messages: [] };
    },
    send: async invocation => sends.push(backend.all('execution').find(e => e.runId === invocation.runId)?.id),
  }, observe: (_snapshot, invocation) => finished.has(invocation.runId) ? { state: 'finished', outcome: 'succeeded', messageId: 'terminal' } : { state: 'observed' } });
  const shared = binding('shared-binding'), other = binding('other-binding');
  const resolve = async agentId => agentId === 'agent' ? shared : other;
  return { journal, backend, node, api, admissions, sends, commands, acceptedCounts, accepted, resolve,
    probes: () => sharedProbes, advance: ms => { clock += ms; },
    work: id => journal.work(id), execution: id => backend.get('execution', id), tick: (resolver = resolve) => tickNode(journal, api, resolver),
    request(id, agentId = 'agent') {
      const task = command(owner, `task-${id}`, 'task.create', { id: `task-${id}`, title: id });
      return command(owner, `request-${id}`, 'execution.request', { id, taskId: task.id, taskRevision: task.revision,
        targetAgentId: agentId, instructions: 'Check the fixture', reviewPolicy: 'none' });
    },
    cancel(id) { return command(owner, `cancel-${id}`, 'execution.cancel', { id, expectedRevision: backend.get('execution', id).revision, reason: 'Fixture cancellation' }); },
    finish(id) { finished.add(journal.work(id).invocation.runId); },
  };
}

test('snapshot overflow before admission yields to a same-binding sibling and waits after backoff until it settles', async t => {
  const f = executionSnapshotFixture(t, 1);
  f.request('work1');
  await f.tick();
  assert.equal(f.probes(), 1);
  assert.equal(f.work('work1').state, 'pending');
  assert.equal(f.work('work1').bindingId, undefined);
  assert.equal(f.execution('work1').state, 'requested');
  assert.deepEqual(f.accepted('shared-binding'), []);
  assert.deepEqual(f.admissions, []);

  f.request('work2'); f.advance(1_000);
  await f.tick();
  assert.deepEqual(f.admissions, ['work2']);
  assert.deepEqual(f.sends, ['work2']);
  assert.deepEqual(f.accepted('shared-binding'), ['work2']);
  assert.equal(f.probes(), 4, 'The backed-off work did not probe on the next tick');

  f.advance(60_000);
  await f.tick();
  assert.equal(f.probes(), 6, 'The expired work probed but did not attempt admission');
  assert.equal(f.work('work1').state, 'pending');
  assert.equal(f.execution('work1').state, 'requested');
  assert.deepEqual(f.admissions, ['work2']);
  assert.deepEqual(f.sends, ['work2']);

  f.finish('work2');
  await f.tick();
  submitNodeResult(f.journal, 'work2', { candidate: 'fixture-result', summary: 'Done' });
  await f.tick();
  assert.equal(f.execution('work2').state, 'completed');
  assert.deepEqual(f.accepted('shared-binding'), ['work1']);
  assert.deepEqual(f.admissions, ['work2', 'work1']);
  assert.deepEqual(f.acceptedCounts, [1, 1]);
  assert.deepEqual(f.sends, ['work2', 'work1']);
});

test('tickNode admits on a healthy binding while 513 failures defer only the overloaded binding', async t => {
  const f = executionSnapshotFixture(t);
  for (let i = 0; i < 513; i++) deferSnapshot(f.journal, `execution:bad-${i}`, Date.now(), 'shared-binding');
  f.request('fresh-on-bad');
  f.request('fresh-on-healthy', 'other');
  await f.tick();
  assert.equal(f.probes(), 0, 'Saturated scope is checked after resolving an unpinned request, before any snapshot');
  assert.equal(f.execution('fresh-on-bad').state, 'requested');
  assert.deepEqual(f.admissions, ['fresh-on-healthy']);
  assert.deepEqual(f.sends, ['fresh-on-healthy']);
  assert.deepEqual(f.accepted('other-binding'), ['fresh-on-healthy']);
});

test('tickAutomation probes and admits only the healthy binding while another binding is saturated', async t => {
  const journal = journalFor(t), clock = Date.parse('2026-12-01T00:00:00Z');
  for (let i = 0; i < 513; i++) deferSnapshot(journal, `occurrence:bad-${i}`, clock, 'binding_bad');
  for (const id of ['binding_bad', 'binding_healthy']) installLocalSchedule(journal, { id, revision: 1, enabled: true, nodeId: journal.nodeId,
    at: new Date(clock).toISOString(), targetAgentId: id, instructions: 'Check offline' }, clock - 1);
  const sends = [];
  await tickAutomation(journal, async id => ({ id, native: {
    snapshot: async () => {
      assert.equal(id, 'binding_healthy', 'Saturated binding must not probe a fresh occurrence');
      return { idle: true, inbox: [], messages: [] };
    }, send: async () => sends.push(id),
  }, observe: () => ({ state: 'observed' }) }), clock);
  assert.deepEqual(sends, ['binding_healthy']);
  assert.deepEqual(journal.works().map(work => work.bindingId), ['binding_healthy']);
});

test('snapshot overflow after admission reserves only its own binding until uninvoked cancellation is projected', async t => {
  const f = executionSnapshotFixture(t, 2);
  f.request('work1');
  await f.tick();
  assert.equal(f.probes(), 2);
  assert.equal(f.work('work1').state, 'admitted');
  assert.equal(f.work('work1').invocation, null);
  assert.deepEqual(f.accepted('shared-binding'), ['work1']);
  assert.deepEqual(f.admissions, ['work1']);
  assert.deepEqual(f.sends, []);

  f.request('work2'); f.request('work3', 'other'); f.advance(1_000);
  await f.tick();
  assert.equal(f.probes(), 3, 'Only the sibling probed the shared binding during backoff');
  assert.equal(f.execution('work2').state, 'requested');
  assert.deepEqual(f.accepted('shared-binding'), ['work1']);
  assert.deepEqual(f.accepted('other-binding'), ['work3']);
  assert.deepEqual(f.admissions, ['work1', 'work3']);
  assert.deepEqual(f.sends, ['work3']);

  f.cancel('work1'); f.advance(1_000);
  await f.tick((agent, pinned) => {
    assert.notEqual(pinned?.id, 'work1', 'Uninvoked cancellation must not need its native receiver');
    return f.resolve(agent);
  });
  const settlement = f.commands.find(c => c.action === 'execution.settle' && c.payload.id === 'work1');
  assert.equal(settlement.payload.outcome, 'cancelled');
  assert.equal(f.journal.receipt(settlement.key).state, 'recorded');
  assert.equal(f.execution('work1').state, 'cancelled');
  assert.equal(f.execution('work2').state, 'requested', 'A receipt is not yet the journal event projection');
  assert.deepEqual(f.sends, ['work3']);

  await f.tick();
  assert.equal(f.work('work1').execution.state, 'cancelled');
  assert.equal(f.work('work1').state, 'settled');
  assert.equal(f.work('work1').invocation, null);
  assert.deepEqual(f.journal.openWorkForBinding('shared-binding').map(item => item.id), ['work2']);
  assert.deepEqual(f.accepted('shared-binding'), ['work2']);
  assert.deepEqual(f.admissions, ['work1', 'work3', 'work2']);
  assert.deepEqual(f.acceptedCounts, [1, 1, 1]);
  assert.deepEqual(f.sends, ['work3', 'work2']);
});

for (const sibling of ['scheduled', 'ordinary']) test(`backed-off scheduled admission retains the binding against a ${sibling} sibling until cancellation is projected`, async t => {
  const f = executionSnapshotFixture(t, 1);
  const binding = { ...await f.resolve('agent'), headlessSetupId: 'fixture-setup', conversationId: 'fixture-conversation' };
  const admitted = [];
  let cancellationOnline = false;
  const api = async (method, path, body) => {
    if (path === '/v1/info') return { features: { scheduledHeadlessAdmission: true } };
    if (path === '/v1/headless/read') return {};
    if (body?.action === 'schedule.admit') {
      // Simulate headless authority only: retain real backend rows, cancellation,
      // journal publication and event projection for the ownership invariant.
      const { id, bindingId, targetAgentId, conversationId, runId } = body.payload;
      const execution = f.backend.transaction(() => {
        const row = f.backend.save('execution', { id, revision: 1, state: 'accepted', localOccurrence: true, headlessScheduled: true,
          targetNodeId: f.node.id, targetAgentId, targetConversationId: conversationId, bindingId, runId });
        f.backend.event('execution.schedule_admitted', row, f.node, body.key);
        return row;
      });
      admitted.push(id);
      assert.deepEqual(f.accepted(binding.id), [id]);
      return execution;
    }
    if (body?.action === 'execution.settle' && !cancellationOnline) throw new Error('Settlement transport unavailable');
    return f.api(method, path, body);
  };
  const install = id => {
    const clock = Date.now();
    installLocalSchedule(f.journal, { id, revision: 1, enabled: true, nodeId: f.node.id, at: new Date(clock).toISOString(),
      targetAgentId: 'agent', instructions: 'Check the fixture' }, clock - 1);
    return tickLocalSchedules(f.journal, clock).find(item => item.scheduleId === id).id;
  };
  const tick = (resolver = async () => binding) => tickAutomation(f.journal, resolver, Date.now(), api);
  const first = install('first');
  await tick();
  assert.deepEqual(admitted, [first]);
  assert.equal(f.probes(), 1);
  assert.equal(f.work(first).state, 'pending');
  assert.equal(f.work(first).execution.state, 'accepted');
  assert.equal(f.work(first).invocation, null);
  f.advance(1000);
  const second = sibling === 'scheduled' ? install('second') : f.request('ordinary-sibling').id;
  const tickSibling = sibling === 'scheduled' ? tick : () => tickNode(f.journal, api, f.resolve);
  const assertBlocked = () => {
    assert.deepEqual(f.accepted(binding.id), [first]);
    assert.deepEqual(admitted, [first]);
    assert.deepEqual(f.admissions, []);
    assert.deepEqual(f.sends, []);
    if (sibling === 'scheduled') assert.equal(f.work(second), null);
    else assert.equal(f.execution(second).state, 'requested');
  };
  await tickSibling();
  assertBlocked();

  f.cancel(first);
  await f.journal.poll(api);
  f.advance(1000);
  const probesBeforeCancel = f.probes();
  await tick(async (_agent, work) => {
    assert.notEqual(work?.id, first, 'No native receiver may be consulted to settle an uninvoked run');
    return binding;
  });
  assert.equal(f.probes(), probesBeforeCancel);
  assert.equal(f.work(first).state, 'settled');
  const settlement = f.journal.db.prepare("SELECT key FROM outbox WHERE key LIKE 'schedule-cancel:%'").get().key;
  await assert.rejects(f.journal.flush(api), /Settlement transport unavailable/);
  assert.equal(f.journal.receipt(settlement).state, 'pending');
  await tickSibling();
  assertBlocked();

  cancellationOnline = true;
  await f.journal.flush(api);
  assert.equal(f.journal.receipt(settlement).state, 'recorded');
  assert.equal(f.work(first).execution.state, 'accepted', 'A receipt is not yet the journal event projection');
  await tick();
  assert.deepEqual(admitted, [first]);
  assert.deepEqual(f.sends, []);
  await f.journal.poll(api);
  assert.equal(f.work(first).execution.state, 'cancelled');
  await tickSibling();
  assert.deepEqual(f.sends, [second]);
  assert.deepEqual(f.accepted(binding.id), [second]);
});

for (const [action, outcome, terminal] of [['schedule.fail', 'failed', 'failed'], ['schedule.publish', 'succeeded', 'completed']]) {
  test(`headless cron retains the binding until ${action} is committed and projected`, async t => {
    const f = headlessCronFixture(t);
    const { store, journal, binding, start, api, sent, tick } = f;
    await tick(start);
    await journal.flush(api);
    await tick(start + 60_000);
    assert.equal(sent.length, 1);
    const [first] = sent, work = journal.work(first);
    assert.equal(work.execution.headlessScheduled, true);
    if (outcome === 'succeeded') journal.save({ ...work, staged: { kind: 'result', payload: { candidate: 'fixture', summary: 'Complete' } } });
    binding.observe = () => ({ state: 'finished', outcome, messageId: 'fixture-terminal' });
    await tick(start + 60_001);
    binding.observe = () => ({ state: 'observed' });

    const queued = journal.db.prepare("SELECT key FROM outbox WHERE json_extract(data, '$.command.action')=?").get(action).key;
    assert.equal(journal.receipt(queued).state, 'pending');
    assert.equal(journal.work(first).state, 'settled');
    assert.equal(store.get('execution', first).state, 'accepted');
    const reservations = () => journal.openWorkForBinding(binding.id).filter(reservesBinding).map(row => row.id);
    assert.deepEqual(reservations(), [first]);

    const nextClock = start + 120_000, next = `occurrence_${digest(['job', new Date(nextClock).toISOString()])}`;
    await tick(nextClock);
    assert.equal(journal.receipt(queued).state, 'pending', 'Waiting sibling must not attempt admission or flush the publication');
    assert.equal(store.get('execution', next, false), null);
    assert.equal(journal.work(next), null);
    assert.deepEqual(sent, [first]);
    assert.deepEqual(reservations(), [first]);

    await journal.flush(api);
    assert.equal(store.get('execution', first).state, terminal);
    assert.equal(journal.receipt(queued).state, 'recorded');
    assert.equal(journal.work(first).execution.state, 'accepted');
    await tick(nextClock);
    assert.deepEqual(reservations(), [first], 'A recorded receipt does not release ownership before event projection');
    assert.deepEqual(sent, [first]);

    await journal.poll(api);
    assert.equal(journal.work(first).execution.state, terminal);
    assert.deepEqual(reservations(), []);
    await tick(nextClock);
    assert.deepEqual(sent, [first, next]);
    assert.ok(journal.work(next).invocation);
    assert.equal(journal.work(next).error, undefined, 'Native delivery did not fail');
    assert.deepEqual(reservations(), [next]);
    assert.deepEqual(store.all('execution').filter(row => row.bindingId === binding.id && row.state === 'accepted').map(row => row.id), [next]);
  });
}

test('execution and notice snapshot conflicts do not stop healthy siblings', async t => {
  const journal = journalFor(t), bad = 'a-bad', good = 'b-good';
  let healthy = 0;
  const snapshot = async id => {
    if (id === bad) throw incomplete();
    healthy++; return { idle: true, messages: [], inbox: [] };
  };
  const resolve = async id => ({ id, native: { snapshot: () => snapshot(id), send: () => assert.fail('Replay') },
    observe: () => ({ state: 'observed' }) });
  for (const id of [bad, good]) {
    const invocation = { messageId: `message-${id}` };
    journal.save({ id, bindingId: id, invocation, state: 'observing', execution: { id, targetAgentId: id, state: 'accepted' } });
    journal.db.prepare('INSERT INTO notices VALUES (?,?,?)').run(id, 'observing', JSON.stringify({ id, agentId: id, bindingId: id, state: 'observing', invocation }));
  }
  const api = async (_method, path) => {
    if (path === '/v1/snapshot') throw Object.assign(new Error('Missing endpoint'), { status: 404 });
    return { cursor: 'tail', items: [] };
  };
  await tickNode(journal, api, resolve);
  assert.equal(journal.work(bad).state, 'conflict');
  assert.equal(journal.work(good).observation.state, 'observed');
  await tickAgentNotices(journal, api, resolve);
  const notice = id => JSON.parse(journal.db.prepare('SELECT data FROM notices WHERE id=?').get(id).data);
  assert.equal(notice(bad).state, 'conflict');
  assert.equal(notice(bad).recovery.reason, 'native_snapshot_incomplete');
  assert.equal(notice(good).observation.state, 'observed');
  assert.equal(healthy, 2);
});

test('30-agent heartbeat uses cached revisions, six concurrent checks and a single stale-revision retry', async t => {
  const journal = journalFor(t), receivers = new NativeReceivers(journal);
  const entries = Array.from({ length: 30 }, (_, i) => [`agent-${i}`, { id: `binding-${i}` }]);
  const bindings = new Map(entries), agents = new Map(entries.map(([id]) => [id, { id, nodeId: 'node', revision: 1 }]));
  const calls = [], errors = [];
  let active = 0, maxActive = 0;
  const api = async (method, path, command) => {
    calls.push({ method, path, command });
    if (method === 'GET') return agents.get(path.split('/').at(-1));
    if (command.action === 'node.heartbeat') return {};
    const { id, expectedRevision } = command.payload;
    const agent = agents.get(id);
    if (agent.deletedAt) {
      if (id === 'agent-3') throw new RelayError('agent_deleted', 'Deleted', 410);
      return agent;
    }
    if (agent.revision !== expectedRevision) throw new RelayError('stale_revision', 'Stale', 409);
    return agent;
  };
  const heartbeat = nodeHeartbeat({ journal, api, receivers, bindings, reportError: (...args) => errors.push(args), availability: async () => {
    maxActive = Math.max(maxActive, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--; return 'available';
  } });
  for (const agent of agents.values()) heartbeat.remember(agent);
  await heartbeat.cycle(1, {}, id => id);
  assert.equal(calls.length, 31);
  assert.equal(maxActive, 6);
  assert.equal(calls[0].command.action, 'node.heartbeat');
  calls.length = 0;
  agents.get('agent-0').revision = 2;
  agents.get('agent-1').deletedAt = 'now';
  agents.get('agent-2').revision = 3;
  agents.get('agent-3').deletedAt = 'now';
  journal.consume({ cursor: 'fresh', items: [{ id: 'event', type: 'agent.rename', entityId: 'agent-2', revision: 3, data: agents.get('agent-2') }] });
  await heartbeat.cycle(2, {}, id => id);
  assert.deepEqual(calls.filter(call => call.method === 'GET').map(call => call.path).sort(), ['/v1/agents/agent-0', '/v1/agents/agent-3']);
  assert.deepEqual(calls.filter(call => call.command?.payload.id === 'agent-0').map(call => call.command.payload.expectedRevision), [1, 2]);
  assert.equal(calls.find(call => call.command?.payload.id === 'agent-2').command.payload.expectedRevision, 3);
  assert.equal(bindings.has('agent-1'), false);
  assert.equal(receivers.isDeleted('agent-1'), true);
  assert.equal(bindings.has('agent-3'), false);
  assert.equal(receivers.isDeleted('agent-3'), true);
  assert.deepEqual(errors, []);
});

test('heartbeat prunes cached revisions for deleted and locally removed bindings, including an empty cycle', async t => {
  const journal = journalFor(t), receivers = new NativeReceivers(journal);
  const ids = ['active-a', 'active-b', 'active-c', 'deleted', 'removed'];
  const bindings = new Map(ids.map(id => [id, { id: `binding-${id}` }]));
  const agents = new Map(ids.map(id => [id, { id, nodeId: journal.nodeId, revision: 1 }]));
  const advertisedAgents = new Map();
  const api = async (method, path, body) => {
    if (method === 'GET') return agents.get(path.split('/').at(-1));
    if (body.action === 'node.heartbeat') return {};
    const { id } = body.payload;
    const agent = agents.get(id);
    if (agent.deletedAt) throw new RelayError('agent_deleted', 'Deleted', 410);
    return agent;
  };
  const heartbeat = nodeHeartbeat({ journal, api, receivers, bindings, advertisedAgents,
    availability: async () => 'available', reportError: (_, error) => assert.fail(error) });
  await heartbeat.cycle(1, {}, id => id);
  assert.deepEqual([...advertisedAgents.keys()].sort(), ids);
  agents.set('deleted', { ...agents.get('deleted'), deletedAt: 'now', revision: 2 });
  bindings.delete('removed');
  await heartbeat.cycle(2, {}, id => id);
  assert.deepEqual([...advertisedAgents.keys()].sort(), ids.slice(0, 3));
  assert.deepEqual([...bindings.keys()], ids.slice(0, 3));
  assert.equal(receivers.isDeleted('deleted'), true);
  receivers.markDeleted({ ...agents.get('active-c'), deletedAt: 'now', revision: 2 });
  await heartbeat.cycle(3, {}, id => id);
  assert.deepEqual([...advertisedAgents.keys()].sort(), ids.slice(0, 2));
  bindings.clear();
  await heartbeat.cycle(4, {}, id => id);
  assert.equal(advertisedAgents.size, 0);
});

test('real node daemon still heartbeats when an earlier tick phase fails', { timeout: 10_000 }, async t => {
  const { directory, configFile } = configFor(t);
  const backend = await startBackend({ database: ':memory:' });
  let child, exited;
  t.after(async () => {
    if (child) { child.kill(); await exited; }
    await backend.close();
  });
  const { store, origin } = backend;
  const owner = store.authenticate(store.bootstrap().token);
  store.command(owner, { key: 'node', action: 'node.enrol', payload: { id: 'node', name: 'Node' } });
  const { token } = store.enrolCredential(owner, 'node', 'credential');
  const journal = new NodeJournal(join(directory, 'node.sqlite'), { nodeId: 'node', instanceId: store.instance });
  journal.db.prepare('INSERT INTO schedules VALUES (?,?)').run('bad', 'invalid-json');
  journal.close();
  writeFileSync(configFile, JSON.stringify({ identityVersion: 2, nodeId: 'node', stateDirectory: directory, bindings: [], backend: { url: origin, token } }));
  const heartbeat = Promise.withResolvers(), tickError = Promise.withResolvers(), sanitisedError = Promise.withResolvers();
  const marker = 'sensitive-secret-marker-xyz';
  t.mock.method(store, 'events', () => { throw new RelayError(marker, 'Fixture error', 403); });
  const realHeartbeat = store.heartbeat.bind(store);
  t.mock.method(store, 'heartbeat', (...args) => {
    const result = realHeartbeat(...args); heartbeat.resolve(result); return result;
  });
  child = spawn(process.execPath, [fileURLToPath(new URL('../src/node-cli.mjs', import.meta.url)), '--config', configFile], { stdio: ['ignore', 'ignore', 'pipe'] });
  exited = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => {
    stderr += text;
    if (stderr.includes('{"code":"node_tick_failed"}')) tickError.resolve();
    if (stderr.includes('{"code":"unknown_error"}')) sanitisedError.resolve();
  });
  const [node] = await Promise.race([Promise.all([heartbeat.promise, tickError.promise, sanitisedError.promise]), exited.then(code => {
    throw Error(`Daemon exited: ${code}, ${stderr}`);
  })]);
  assert.ok(node.lastSeenAt);
  assert.ok(!stderr.includes(marker), stderr);
});
