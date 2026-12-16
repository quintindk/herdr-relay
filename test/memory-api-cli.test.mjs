import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { call } from '../src/client.mjs';
import { headlessProbeId } from '../src/headless-setup-contract.mjs';
import { effectiveMemoryInject } from '../src/memory-store.mjs';
import { NativeReceivers } from '../src/native-receivers.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { tickAgentNotices } from '../src/node-notices.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { writePrivateJson } from '../src/private-files.mjs';

const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const base = '/v1/memories';
const input = { scope: 'owner', kind: 'fact', content: 'Shared test memory' };
const forbidden = { code: 'forbidden', status: 403 };
const missing = { code: 'not_found', status: 404 };
const stale = { code: 'stale_binding', status: 409 };

async function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'relay-mem-api-'));
  const closed = [];
  let backend;
  t.after(async () => {
    try { for (const close of closed.reverse()) await close(); }
    finally {
      try { await backend?.close(); }
      finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
  backend = await startBackend({ database: ':memory:', memorySweepIntervalMs: 0, ...options });
  const credential = backend.store.bootstrap();
  const owner = backend.store.authenticate(credential.token);
  const apiFor = token => nativeBackendClient({ url: backend.origin, token });
  const api = apiFor(credential.token);
  const context = join(root, 'operator.json');
  writePrivateJson(context, { url: backend.origin, token: credential.token });
  let sequence = 0;
  const command = (action, payload, client = api) => client('POST', '/v1/commands', { key: `memory-test-${++sequence}`, action, payload });
  const node = id => bootstrapNode(backend.store, owner, { key: `join-${id}`, id, name: id, mode: 'localUser' });
  const enrol = (id, nodeId, pinned = false) => command('agent.enrol', { id, nodeId, pinned, directory: root, name: id });
  const task = (id, options) => command('task.create', { id, title: id, ...options });
  const put = (options = {}, client = api) => client('POST', base, { ...input, ...options });
  return { root, backend, api, apiFor, context, command, node, enrol, task, put, closed };
}

async function attachWorker(f, receivers, agentId, sessionId, expectedGeneration) {
  receivers.enrol({ id: agentId, name: agentId, directory: f.root, transport: 'cli' });
  const operation = receivers.prepare({ agentId, key: sessionId, expectedGeneration,
    identity: { sessionId, directory: f.root, projectId: 'project', createdAt: 1 },
    url: 'http://127.0.0.1:4096', authFile: join(f.root, 'auth.json') });
  const receipt = await f.command(operation.command.action, operation.command.payload);
  receivers.confirm(operation, receipt);
  return { agentId, sessionId, bindingId: operation.binding.id, bindingRevision: operation.binding.receiverGeneration, token: `synthetic-worker-${sessionId}` };
}

test('owner and node operator manage memory without changing protocol or command receipts', async t => {
  const f = await fixture(t);
  const info = await f.api('GET', '/v1/info');
  assert.equal(info.protocol, 'relay/0.2');
  assert.equal(info.features.operationalMemory, true);
  assert.equal(info.compatibility.backendSchema, 2);
  assert.equal(info.compatibility.nodeSchema, 1);
  assert.equal(f.backend.store.db.prepare('PRAGMA user_version').get().user_version, 2);
  const operator = f.apiFor(f.node('first').operatorToken);
  const durable = () => ['changes', 'receipts'].map(table => f.backend.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  const before = durable();
  const first = await f.put({ key: 'person:carol', status: 'proposed', kind: 'person', tags: ['network'] }, operator);
  assert.equal(first.upserted, 'created');
  const id = first.memory.id;
  assert.equal((await f.api('GET', base)).total, 0);
  assert.equal((await f.api('GET', `${base}?status=proposed&kind=person`)).items[0].id, id);
  const patched = await operator('PATCH', `${base}/${id}`, { pinned: true, status: 'active', content: 'Carol owns network changes' });
  assert.equal(patched.pinned, true);
  assert.equal((await f.api('GET', `${base}?pinnedOnly=true&scope=owner`)).items[0].id, id);
  assert.deepEqual((await operator('GET', `${base}/search?q=carol&scopes=owner&kinds=person&tags=network`)).items, [patched]);
  await assert.rejects(f.api('PATCH', `${base}/${id}`, { content: `sk-proj-${'x'.repeat(32)}` }), { code: 'memory_secret_rejected', status: 400 });
  await assert.rejects(f.api('PATCH', `${base}/${id}`, { content: 'x'.repeat(501) }), { code: 'memory_content_too_long', status: 400 });
  assert.deepEqual(await operator('DELETE', `${base}?scope=owner&key=PERSON%3ACAROL`), { deleted: true, id, scope: 'owner', key: 'person:carol' });
  await assert.rejects(f.api('DELETE', `${base}/${id}`), missing);
  assert.deepEqual(durable(), before);
});

test('list and FTS expand wildcard scopes within the agent policy before limiting', async t => {
  const f = await fixture(t), node = f.node('local'), nodeApi = f.apiFor(node.nodeToken);
  const agent = await f.enrol('worker', 'local');
  await f.command('agent.lifecycle', { id: agent.id, expectedRevision: agent.revision,
    memoryDomains: { allow: ['billing', 'denied'], deny: ['denied'] } });
  const proposed = { status: 'proposed', content: 'Shared invoice numbers' };
  const { memory: billing } = await f.put({ ...proposed, scope: 'domain:billing' });
  const { memory: denied } = await f.put({ ...proposed, scope: 'domain:denied', pinned: true });
  const { memory: outside } = await f.put({ ...proposed, scope: 'domain:outside', pinned: true });
  await f.put({ ...proposed, pinned: true });
  await f.put({ scope: 'domain:billing', status: 'active', pinned: true });
  const list = `${base}?scope=domain:*&status=proposed`, search = `${base}/search?q=invoice&scope=domain:*&status=proposed`;
  const { items, nextCursor, total } = await f.api('GET', `${list}&limit=1`);
  assert.equal(items.length, 1);
  assert.equal(total, 3);
  assert.ok(nextCursor);
  assert.deepEqual(new Set((await f.api('GET', search)).items.map(item => item.id)), new Set([billing.id, denied.id, outside.id]));
  assert.deepEqual(await nodeApi('GET', `${list}&limit=1&agentId=worker`), { items: [billing], nextCursor: null, total: 1 });
  assert.deepEqual(await nodeApi('GET', `${search}&limit=1&agentId=worker`), { items: [billing] });
  assert.deepEqual(await f.api('GET', `${search}&scopes=owner`), { items: [] });
  await assert.rejects(nodeApi('GET', `${base}/search?q=invoice&scope=domain:denied&agentId=worker`), forbidden);
  assert.deepEqual(await f.api('GET', `${base}?scope=task:*`), { items: [], nextCursor: null, total: 0 });
  assert.deepEqual(await f.api('GET', `${base}/search?q=invoice&scope=task:*`), { items: [] });
});

test('node and exact local workers enforce agent, domain and task scopes and invalidate cached boot context', async t => {
  const f = await fixture(t);
  const alpha = f.node('alpha'), beta = f.node('beta');
  const agent = await f.enrol('worker', 'alpha', true);
  await f.enrol('peer', 'alpha');
  await f.enrol('outsider', 'beta');
  await f.command('agent.lifecycle', { id: agent.id, expectedRevision: agent.revision, memoryDomains: { allow: ['network', 'denied'], deny: ['denied'] } });
  const rootTask = await f.task('parent');
  const task = await f.task('assigned', { parentId: rootTask.id });
  await f.task('child', { parentId: task.id });
  await f.task('sibling', { parentId: rootTask.id });
  await f.task('unrelated');
  await f.command('execution.request', { id: 'memory-execution', taskId: task.id, taskRevision: task.revision,
    originAgentId: 'peer', targetAgentId: agent.id, instructions: 'Keep notes for this task.' });
  const nodeApi = f.apiFor(alpha.nodeToken), alienApi = f.apiFor(beta.nodeToken);
  const journal = new NodeJournal(':memory:', { nodeId: 'alpha', instanceId: f.backend.store.instance });
  f.closed.push(() => journal.close());
  assert.equal(journal.db.prepare('PRAGMA user_version').get().user_version, 1);
  const socketPath = join(f.root, 'node.sock');
  const context = await attachWorker(f, new NativeReceivers(journal), agent.id, 'ses_original', 0);
  const { token } = context;
  let bootReads = 0;
  const service = await startNodeService({ journal, socketPath, workers: [context], api: async (method, path, body) => {
    if (path.startsWith(`${base}/boot-context`)) bootReads++;
    return nodeApi(method, path, body);
  } });
  f.closed.push(() => service.close());
  const worker = (action, body = {}, credential = token) => call({ socketPath, token: credential }, 'POST', `/agent/memory-${action}`, body);
  await assert.rejects(worker('list', {}, 'incorrect'), { code: 'unauthorised', status: 401 });
  await assert.rejects(nodeApi('GET', base), { code: 'invalid_request', status: 400 });
  await assert.rejects(alienApi('GET', `${base}?agentId=worker`), forbidden);
  await assert.rejects(alienApi('GET', `${base}/boot-context?agentId=worker`), forbidden);
  await assert.rejects(nodeApi('POST', base, { ...input, agentId: 'outsider' }), forbidden);

  const permitted = ['owner', 'agent:worker', 'domain:network', 'task:assigned', 'task:parent', 'task:child'];
  const denied = ['agent:peer', 'domain:denied', 'domain:outside-allowlist', 'task:sibling', 'task:unrelated', 'task:nonexistent'];
  for (const scope of denied) {
    await assert.rejects(worker('put', { ...input, scope, agentId: 'peer' }), forbidden);
    await assert.rejects(worker('list', { scope }), forbidden);
    await assert.rejects(worker('search', { q: 'shared', scopes: [scope] }), forbidden);
    await assert.rejects(worker('delete', { scope, key: 'notes' }), forbidden);
    await f.put({ scope, key: 'notes', content: 'Shared memory filtered from agents' });
  }
  for (const scope of permitted) {
    const result = await worker('put', { ...input, scope, key: 'notes', sourceAgentId: 'peer' });
    assert.equal(result.memory.sourceAgentId, agent.id);
  }
  assert.deepEqual((await worker('list')).items.map(m => m.scope).sort(), permitted.toSorted());
  assert.deepEqual((await worker('search', { query: 'shared memory' })).items.map(m => m.scope).sort(), permitted.toSorted());
  assert.deepEqual((await worker('search', { q: 'shared', scopes: [] })).items, []);
  assert.deepEqual((await worker('list', { scope: 'owner', scopes: ['agent:worker'] })).items, []);
  assert.equal((await nodeApi('GET', `${base}?scope=task:assigned&agentId=peer`)).total, 1, 'Origin agent participates too');
  assert.equal((await f.api('GET', base)).total, permitted.length + denied.length);
  const privateMemory = f.backend.memoryStore.getByScopeKey('agent:peer', 'notes');
  await assert.rejects(worker('delete', { id: privateMemory.id }), forbidden);
  await assert.rejects(nodeApi('PATCH', `${base}/${privateMemory.id}`, { pinned: true }), forbidden);

  const firstBoot = await worker('boot-context');
  assert.equal(firstBoot.effectiveMemoryInject, 'pinned');
  assert.deepEqual(firstBoot.entries, []);
  assert.equal(bootReads, 1);
  assert.deepEqual(await worker('boot-context'), firstBoot);
  assert.equal(bootReads, 1);
  const pinned = await worker('put', { ...input, scope: 'agent:worker', pinned: true });
  assert.equal((await worker('boot-context')).entries[0].id, pinned.memory.id);
  assert.equal(bootReads, 2);
  assert.equal((await worker('delete', { id: pinned.memory.id })).id, pinned.memory.id);
  assert.deepEqual((await worker('boot-context')).entries, []);
  assert.equal(bootReads, 3);
  await worker('delete', { scope: 'owner', key: 'notes' });
  assert.equal((await worker('list', { scope: 'owner' })).total, 0);
  assert.equal(f.backend.memoryStore.get(privateMemory.id).id, privateMemory.id);

  await f.command('task.update', { id: task.id, expectedRevision: task.revision, changes: { status: 'cancelled' } });
  assert.equal(f.backend.memoryStore.getByScopeKey('task:assigned', 'notes'), null);
  await assert.rejects(worker('put', { ...input, scope: 'task:assigned' }), forbidden);
});

test('all memory routes reject replaced interactive credentials, including a warm boot cache', async t => {
  const f = await fixture(t), node = f.node('local');
  const agent = await f.enrol('worker', 'local', true);
  const journal = new NodeJournal(join(f.root, 'node.sqlite'), { nodeId: 'local', instanceId: f.backend.store.instance });
  f.closed.push(() => journal.close());
  const socketPath = join(f.root, 'node.sock'), receivers = new NativeReceivers(journal);
  const original = await attachWorker(f, receivers, agent.id, 'ses_old', 0);
  const workers = [original], nodeApi = f.apiFor(node.nodeToken);
  let upstreamCalls = 0;
  const service = await startNodeService({ journal, socketPath, workers, api: (...args) => { upstreamCalls++; return nodeApi(...args); } });
  f.closed.push(() => service.close());
  const worker = ({ token }, action, body = {}) => call({ socketPath, token }, 'POST', `/agent/memory-${action}`, body);
  const { memory } = await f.put({ ...input, key: 'pinned', pinned: true });
  const interactiveContext = ({ token }) => call({ socketPath, token }, 'POST', '/agent/interactive-context', {});
  assert.deepEqual(await interactiveContext(original), { topic: null });
  assert.equal((await worker(original, 'boot-context')).entries[0].id, memory.id);
  assert.equal((await worker(original, 'boot-context')).entries[0].id, memory.id);
  assert.equal(upstreamCalls, 1);

  const current = await attachWorker(f, receivers, agent.id, 'ses_current', 1);
  workers.push(current); // Keep the historical credential registered for admitted work.
  await assert.rejects(interactiveContext(original), stale);
  assert.deepEqual(await interactiveContext(current), { topic: null });
  const actions = [
    ['boot-context', {}], ['put', { ...input, key: 'new' }], ['search', { q: 'shared' }], ['list', {}], ['delete', { id: memory.id }],
  ];
  for (const [action, body] of actions) await assert.rejects(worker(original, action, body), stale);
  assert.equal(upstreamCalls, 1);
  assert.equal(f.backend.memoryStore.get(memory.id).id, memory.id);
  for (const [action, body] of actions) await worker(current, action, body);
  assert.equal(upstreamCalls, 6);
});

test('headless task creators retain scratchpad access without an execution on the new task', t => headlessCreatorAccess(t));
test('v1.2.0 scratchpads require unambiguous creation by the target worker', t => headlessCreatorAccess(t, { legacy: true }));

async function headlessCreatorAccess(t, { legacy = false } = {}) {
  const f = await fixture(t), node = f.node('local'), nodeApi = f.apiFor(node.nodeToken);
  const cmd = (action, payload) => f.command(action, payload, nodeApi);
  const coordinator = await f.enrol('coordinator', 'local');
  const peer = await f.enrol('peer', 'local');
  await f.command('agent.attach', { id: coordinator.id, expectedBindingRevision: 0, conversationId: 'ses_coordinator',
    directory: f.root, bindingId: 'binding_coordinator' });
  await f.command('headless.grant', { id: 'grant', requesterAgentId: coordinator.id, nodeId: 'local', name: 'Capture', directory: f.root,
    model: { providerID: 'fixture', id: 'fixture', integrationID: 'fixture', connectionId: 'fixture' }, permissions: { mcp: false },
    contract: '.opencode/skills/capture/SKILL.md', schedule: { id: 'schedule', cron: '0 7-18 * * 1-5', timezone: 'Africa/Johannesburg', reviewPolicy: 'none' },
    capabilities: { sourceNamespaces: ['external:capture'], taskActions: ['task.create'] } });
  const setup = await cmd('headless.request', { grantId: 'grant', requesterAgentId: coordinator.id, sourceConversationId: 'ses_coordinator', sourceBindingRevision: 1 });
  const agent = await cmd('headless.register', { id: setup.id });
  await cmd('agent.advertise', { id: agent.id, expectedRevision: agent.revision, availability: 'available', conversationId: setup.sessionId, bindingRevision: 1 });
  // Use the fixture's ready state rather than invoking a real OpenCode runtime.
  f.backend.store.save('headless_setup', { ...setup, state: 'ready' });
  const control = await f.task('control');
  const execution = await f.command('execution.request', { id: 'capture-run', taskId: control.id, taskRevision: control.revision,
    originAgentId: coordinator.id, targetAgentId: agent.id, instructions: 'Capture a record.' });
  const run = await cmd('execution.admit', { id: execution.id, expectedRevision: execution.revision, bindingId: setup.bindingId, runId: 'run' });
  const capture = (externalId, key = 'capture') => cmd('headless.task', { executionId: run.id, runId: run.runId, operation: 'task.create',
    source: { namespace: 'external:capture', externalId }, key, payload: { title: 'Captured task' } });
  const result = await capture('one');
  assert.equal(result.result.createdByAgentId, agent.id);
  assert.equal(f.backend.store.get('task', result.taskId).createdByAgentId, agent.id);
  assert.equal(f.backend.store.all('execution').some(e => e.taskId === result.taskId), false);
  await assert.rejects(f.command('task.create', { title: 'Forged creator', createdByAgentId: peer.id }), { code: 'invalid_request', status: 400 });
  if (legacy) {
    const store = f.backend.store;
    const stripCreator = id => {
      const { createdByAgentId, ...task } = store.get('task', id);
      store.save('task', task);
      assert.equal(Object.hasOwn(store.get('task', id), 'createdByAgentId'), false);
    };
    const events = id => store.db.prepare("SELECT data FROM changes WHERE json_extract(data, '$.entityId') = ?").all(id).map(row => JSON.parse(row.data));
    const listTask = (id, agentId = agent.id) => nodeApi('GET', `${base}?${new URLSearchParams({ agentId, scope: `task:${id}` })}`);
    stripCreator(result.taskId);
    assert.ok(events(result.taskId).some(event => event.type === 'task.create' && event.causation === `headless-task:${run.id}:capture`));
    assert.equal((await listTask(result.taskId)).total, 0);
    assert.equal(run.originAgentId, coordinator.id);
    await assert.rejects(listTask(result.taskId, coordinator.id), forbidden);

    const original = await f.task('owned', { externalReference: { namespace: 'external:capture', externalId: 'reused' } });
    const reused = await capture('reused');
    assert.equal(reused.taskId, original.id);
    assert.ok(events(original.id).some(event => event.type === 'task.reference_reused'));
    assert.ok(store.db.prepare("SELECT data FROM receipts WHERE key LIKE 'headless-operation:%'").all().some(({ data }) => {
      const receipt = JSON.parse(data);
      return receipt.operation === 'task.create' && receipt.state === 'applied' && receipt.taskId === original.id && receipt.executionId === run.id;
    }));
    stripCreator(original.id);
    await assert.rejects(listTask(original.id), forbidden);

    const explicit = await capture('explicit');
    store.save('task', { ...store.get('task', explicit.taskId), createdByAgentId: peer.id });
    await assert.rejects(listTask(explicit.taskId), forbidden);
    assert.equal((await listTask(explicit.taskId, peer.id)).total, 0);

    const duplicate = await capture('duplicate');
    stripCreator(duplicate.taskId);
    store.event('task.create', store.get('task', duplicate.taskId), { type: 'node', id: 'local' }, `headless-task:${run.id}:duplicate`);
    await assert.rejects(listTask(duplicate.taskId), forbidden);

    const ambiguous = await capture('ambiguous', 'prefix:key');
    stripCreator(ambiguous.taskId);
    const otherControl = await f.task('other-control');
    await f.command('execution.request', { id: `${run.id}:prefix`, taskId: otherControl.id, taskRevision: otherControl.revision,
      targetAgentId: peer.id, instructions: 'Check the colliding prefix.' });
    await assert.rejects(listTask(ambiguous.taskId), forbidden);
    await assert.rejects(listTask(ambiguous.taskId, peer.id), forbidden);
  }

  const journal = new NodeJournal(':memory:', { nodeId: 'local', instanceId: f.backend.store.instance });
  f.closed.push(() => journal.close());
  const socketPath = join(f.root, 'node.sock');
  const worker = { agentId: agent.id, mode: 'headless', headlessSetupId: setup.id, sessionId: setup.sessionId, token: 'synthetic-headless-worker' };
  const binding = { id: setup.bindingId, agentId: agent.id, mode: 'headless', headlessSetupId: setup.id, identity: { sessionId: setup.sessionId } };
  const mismatch = { ...worker, sessionId: 'ses_wrong', token: 'synthetic-wrong-session' };
  const receivers = new NativeReceivers(journal);
  const service = await startNodeService({ journal, socketPath, workers: [worker, mismatch], api: nodeApi,
    resolveActiveBinding: id => id === binding.agentId ? binding : null });
  f.closed.push(() => service.close());
  const callWorker = (action, body = {}, token = worker.token) => call({ socketPath, token }, 'POST', `/agent/memory-${action}`, body);
  const scope = `task:${result.taskId}`;
  const { memory } = await callWorker('put', { ...input, scope });
  assert.deepEqual((await callWorker('list', { scope })).items, [memory]);
  await assert.rejects(nodeApi('GET', `${base}?${new URLSearchParams({ agentId: peer.id, scope })}`), forbidden);
  await assert.rejects(f.put({ scope, agentId: peer.id }, nodeApi), forbidden);

  await callWorker('boot-context');
  await assert.rejects(callWorker('boot-context', {}, mismatch.token), stale);
  receivers.put(`retired-binding:${binding.id}`, { state: 'retired' });
  await assert.rejects(callWorker('boot-context'), stale);
  receivers.markDeleted({ id: agent.id, nodeId: 'local', deletedAt: new Date().toISOString() });
  await assert.rejects(callWorker('list', { scope }), { code: 'agent_deleted', status: 410 });
}

test('headless readiness cannot change memory, unlike scheduled runs and idle notices', async t => {
  const f = await fixture(t), node = f.node('local'), nodeApi = f.apiFor(node.nodeToken);
  const agent = await f.command('agent.register', { id: 'headless', nodeId: 'local', name: 'Worker', mode: 'headless', directory: f.root }, nodeApi);
  const worker = { agentId: agent.id, headlessSetupId: 'setup', sessionId: 'ses_headless', token: 'synthetic-headless-worker', socketPath: join(f.root, 'node.sock') };
  const binding = { id: 'binding', agentId: agent.id, headlessSetupId: worker.headlessSetupId, identity: { sessionId: worker.sessionId } };
  f.backend.store.save('agent', { ...agent, headlessSetupId: worker.headlessSetupId, conversationId: worker.sessionId, bindingId: binding.id });
  const journal = new NodeJournal(':memory:', { nodeId: 'local', instanceId: f.backend.store.instance });
  f.closed.push(() => journal.close());
  const writes = [];
  const api = (method, path, body) => {
    if (path.startsWith(base) && method !== 'GET') writes.push(method);
    return nodeApi(method, path, body);
  };
  const service = await startNodeService({ journal, socketPath: worker.socketPath, workers: [worker], api,
    resolveActiveBinding: id => id === binding.agentId ? binding : null });
  f.closed.push(() => service.close());
  const memory = (action, body = {}) => call(worker, 'POST', `/agent/memory-${action}`, body);
  const { memory: original } = await f.put({ key: 'keep', pinned: true });
  const start = (id, fields = {}) => journal.save({ id, state: 'observing', bindingId: binding.id, nativeConversationId: worker.sessionId,
    invocation: { messageId: `prompt-${id}` }, execution: { id, targetAgentId: agent.id, state: 'accepted', ...fields } });
  const settle = work => journal.save({ ...work, state: 'settled', execution: { ...work.execution, state: 'completed' } });

  const probe = start(headlessProbeId({ id: worker.headlessSetupId }));
  const probeForbidden = { status: 403, code: 'headless_probe_forbidden' };
  await assert.rejects(memory('put', { ...input, key: original.key, content: 'Do not overwrite' }), probeForbidden);
  await assert.rejects(memory('delete', { id: original.id }), probeForbidden);
  assert.deepEqual(writes, [], 'no readiness write may reach the backend');
  assert.deepEqual((await memory('list')).items, [original]);
  assert.deepEqual((await memory('search', { query: 'shared' })).items, [original]);
  assert.deepEqual((await memory('boot-context')).entries, [original]);
  settle(probe);

  const scheduled = start('occurrence_fixture', { headlessScheduled: true });
  const changeMemory = async content => {
    const stored = await memory('put', { ...input, key: 'temporary', content });
    assert.equal(stored.memory.content, content);
    assert.deepEqual(await memory('delete', { scope: stored.memory.scope, key: stored.memory.key }),
      { deleted: true, id: stored.memory.id, scope: stored.memory.scope, key: stored.memory.key });
  };
  await changeMemory('Scheduled run note');
  settle(scheduled);

  const notice = await f.command('message.send', { id: 'memory-notice', recipientAgentId: agent.id, body: 'Check the notes.' });
  journal.reconcileSnapshot(f.backend.store.snapshot());
  await tickAgentNotices(journal, api, async () => ({ ...binding, observe: () => ({ state: 'finished', outcome: 'succeeded' }),
    native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }), send: async () => {
      assert.deepEqual(journal.openWorkForAgent(agent.id), []);
      await changeMemory('Idle notice note');
    } },
  }));
  assert.equal(f.backend.store.get('message', notice.id).state, 'delivered');
  assert.deepEqual(writes, ['POST', 'DELETE', 'POST', 'DELETE']);
  assert.deepEqual((await f.api('GET', base)).items, [original]);
});

test('agent.lifecycle applies memory overrides, validates them and restores defaults when cleared', async t => {
  const f = await fixture(t), node = f.node('alpha');
  const pinned = await f.enrol('pinned', 'alpha', true);
  const unpinned = await f.enrol('unpinned', 'alpha');
  const headless = { id: 'headless', mode: 'headless', pinned: true, headlessSetupId: 'setup' };
  assert.equal(effectiveMemoryInject(pinned), 'pinned');
  assert.equal(effectiveMemoryInject(unpinned), 'off');
  assert.equal(effectiveMemoryInject(headless), 'off');
  assert.equal(effectiveMemoryInject({ ...headless, mode: 'interactive' }), 'off');
  assert.equal(effectiveMemoryInject({ ...headless, memoryInject: 'pinned' }), 'pinned');

  const payload = { id: pinned.id, expectedRevision: pinned.revision };
  for (const patch of [{ memoryInject: 'default' }, { memoryDomains: { allow: ['UpperCase'] } }, { memoryDomains: { deny: ['space here'] } },
    { memoryDomains: { deny: Array(33).fill('valid') } }, { memoryDomains: { allow: 'network' } }, { memoryDomains: { extra: [] } }]) {
    await assert.rejects(f.command('agent.lifecycle', { ...payload, ...patch }), { code: 'invalid_request', status: 400 });
  }
  const operator = f.apiFor(node.operatorToken);
  const updated = await f.command('agent.lifecycle', { ...payload, memoryInject: 'off', memoryDomains: { allow: ['network', 'network'], deny: ['storage'] } }, operator);
  assert.deepEqual(updated.memoryDomains, { allow: ['network'], deny: ['storage'] });
  assert.equal((await operator('GET', `${base}/boot-context?agentId=pinned`)).effectiveMemoryInject, 'off');
  await f.put({ scope: 'domain:storage', key: 'blocked-metadata' });
  await f.put({ scope: 'domain:network', key: 'allowed-metadata' });
  const index = (await operator('GET', `${base}/boot-context?agentId=pinned`)).indexLine;
  assert.match(index, /allowed-metadata/);
  assert.doesNotMatch(index, /blocked-metadata/);

  const reset = await f.command('agent.lifecycle', { id: pinned.id, expectedRevision: updated.revision, memoryInject: null, memoryDomains: null });
  assert.equal(reset.memoryInject, null);
  assert.equal(reset.memoryDomains, null);
  const context = await operator('GET', `${base}/boot-context?agentId=pinned`);
  assert.equal(context.effectiveMemoryInject, 'pinned');
  assert.match(context.indexLine, /blocked-metadata/);
});

test('task events prune closed scratchpads immediately without a sweep', async t => {
  const f = await fixture(t, { memorySweepIntervalMs: 0 });
  for (const status of ['done', 'cancelled']) {
    const task = await f.task(`closed-${status}`);
    const { memory } = await f.put({ scope: `task:${task.id}` });
    assert.equal(f.backend.memoryStore.get(memory.id).id, memory.id);
    await f.command('task.update', { id: task.id, expectedRevision: task.revision, changes: { status } });
    assert.equal(f.backend.memoryStore.get(memory.id), null);
  }
});

test('sweep removes expired memories and residual closed-task rows, but not during maintenance', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-memory-sweep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const maintenanceFile = join(root, 'maintenance');
  const f = await fixture(t, { maintenanceFile, memorySweepIntervalMs: 20 });
  await f.task('already-closed', { status: 'done' });
  await f.task('open');
  writeFileSync(maintenanceFile, 'maintenance');
  const { memoryStore } = f.backend;
  const expired = memoryStore.put({ ...input, expiresAt: '2000-01-01T00:00:00Z' }).memory;
  const staleTask = memoryStore.put({ ...input, scope: 'task:already-closed' }).memory;
  const openTask = memoryStore.put({ ...input, scope: 'task:open' }).memory;
  await delay(55);
  assert.ok(memoryStore.get(expired.id));
  assert.ok(memoryStore.get(staleTask.id));
  await assert.rejects(f.put(), { status: 503, code: 'maintenance' });
  unlinkSync(maintenanceFile);
  const deadline = performance.now() + 2000;
  while (performance.now() < deadline && (memoryStore.get(expired.id) || memoryStore.get(staleTask.id))) await delay(15);
  assert.equal(memoryStore.get(expired.id), null);
  assert.equal(memoryStore.get(staleTask.id), null);
  assert.ok(memoryStore.get(openTask.id));
});

test('web SSE signals memory changes without exposing memory content or persisting events', async t => {
  const f = await fixture(t, { webPort: 0 });
  const response = await fetch(`${f.backend.webOrigin}/api/events`, { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  try {
    const { memory } = await f.put({ key: 'private-key-label', scope: 'agent:private', content: 'Do not broadcast memory text' });
    const decoder = new TextDecoder();
    let received = '';
    while (!received.includes('memory.changed')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      received += decoder.decode(value, { stream: true });
    }
    const event = JSON.parse(received.match(/event: change\ndata: ([^\n]+)/)[1]);
    assert.equal(event.type, 'memory.changed');
    assert.equal(event.entityId, memory.id);
    assert.doesNotMatch(received, /Do not broadcast|private-key-label|agent:private/);
    assert.equal(f.backend.store.db.prepare("SELECT count(*) AS n FROM changes WHERE json_extract(data, '$.type') LIKE 'memory.%'").get().n, 0);
  } finally { await reader.cancel(); }
});

test('native memory CLI put, list, search, approve, pin, unpin and delete against the live backend', async t => {
  const f = await fixture(t);
  const run = async (...args) => {
    const { stdout } = await exec(process.execPath, [cliPath, 'native', 'memory', ...args, '--context', f.context], { timeout: 5000 });
    return JSON.parse(stdout);
  };
  const args = ['put', '--scope', 'owner', '--kind', 'decision', '--content', 'Deploy staged templates', '--tag', 'deploy', '--tag', 'staging'];
  const { memory, upserted } = await run(...args, '--key', 'staging-plan', '--status', 'proposed', '--expires-at', '2099-01-01T10:00:00Z');
  assert.equal(upserted, 'created');
  assert.deepEqual(memory.tags, ['deploy', 'staging']);
  assert.equal(memory.expiresAt, '2099-01-01T10:00:00.000Z');
  assert.equal((await run('list', '--scope', 'owner', '--status', 'proposed', '--kind', 'decision', '--limit', '1')).items[0].id, memory.id);
  assert.equal((await run('search', 'staged templates', '--scope', 'owner', '--scope', 'domain:work', '--kind', 'decision', '--kind', 'fact',
    '--tag', 'deploy', '--tag', 'staging', '--status', 'all')).items[0].id, memory.id);
  assert.equal((await run('approve', memory.id)).status, 'active');
  assert.equal((await run('pin', memory.id)).pinned, true);
  assert.equal((await run('list', '--pinned')).total, 1);
  assert.equal((await run('pin', memory.id, '--unpin')).pinned, false);
  assert.equal((await run('list', '--pinned')).total, 0);
  assert.equal((await run('delete', '--scope', 'owner', '--key', 'staging-plan')).id, memory.id);
  const unkeyed = await run(...args, '--pinned');
  assert.equal((await run('delete', unkeyed.memory.id)).id, unkeyed.memory.id);
  assert.equal((await run('list', '--status', 'all')).total, 0);
});
