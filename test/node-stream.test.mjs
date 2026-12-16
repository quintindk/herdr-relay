import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OpenCode } from '@opencode/client';
import { NativeOpenCodeV2 } from '../packages/opencode-relay/native.mjs';
import { humanInput } from '../packages/opencode-relay/native-input.mjs';
import { registerCliBridge } from '../packages/opencode-relay/cli-bridge.mjs';
import { registerHeadlessGrantTools } from '../packages/opencode-relay/headless-grant-tools.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { buildBackendStreamRequest, nativeBackendClient } from '../src/backend-client.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { NodeStreamHub, NODE_STREAM_BODY_LIMIT } from '../src/node-stream.mjs';
import { NodeStreamClient } from '../src/node-stream-client.mjs';
import { normaliseBackendRoute } from '../src/telemetry-policy.mjs';

const owner = { type: 'user', id: 'owner' };
const nodePath = '/v1/nodes/node/stream';
const stop = { type: 'agent.stop', agentId: 'alpha' };
const chat = (body, overrides) => ({ type: 'agent.chat', agentId: 'alpha', body, roomId: '!room:test', sender: '@human:test', ...overrides });
const event = (type, sessionID = 'session-alpha', directory = '/fixture/alpha', data = {}) =>
  ({ type, data: { sessionID, ...data }, ...(directory && { location: { directory } }) });

async function until(predicate, message, timeout = 3000) {
  const end = performance.now() + timeout;
  while (!predicate() && performance.now() < end) await delay(5);
  assert.ok(predicate(), message);
}

async function fixture(t, { createWorkspaces = false, matrixConfig } = {}) {
  const root = mkdtempSync(join(process.env.RELAY_TEST_SCRATCH ?? '/tmp/opencode', 'relay-node-stream-'));
  const workspace = createWorkspaces ? join(root, 'workspaces') : '/fixture';
  const agentDirectory = id => join(workspace, id);
  const maintenanceFile = join(root, 'maintenance.json');
  const backend = await startBackend({ database: join(root, 'relay.sqlite'), ingressKeys: ['fixture-ingress'], maintenanceFile, ageOutIntervalMs: 0, matrixConfig });
  const { store, streamHub } = backend;
  const ownerToken = store.bootstrap().token;
  const node = bootstrapNode(store, owner, { key: 'join', id: 'node', name: 'Node', mode: 'roots', roots: [workspace] });
  const other = bootstrapNode(store, owner, { key: 'join-other', id: 'other', name: 'Other', mode: 'roots', roots: [workspace] });
  const command = (key, action, payload) => store.command(owner, { key, action, payload });
  const enrol = (id, remote, nodeId = 'node') => {
    const directory = agentDirectory(id);
    if (createWorkspaces) mkdirSync(directory, { recursive: true });
    return command(`enrol-${id}`, 'agent.enrol', { id, nodeId, name: id, remote, directory });
  };
  enrol('alpha', true); enrol('beta', true); enrol('local', false); enrol('elsewhere', true, 'other');
  const connection = { url: backend.origin, token: node.nodeToken, ingressKey: 'fixture-ingress',
    cloudflareAccess: { clientId: 'fixture-id', clientSecret: 'fixture-secret' } };
  const api = nativeBackendClient(connection);
  const journal = new NodeJournal(join(root, 'node.sqlite'), { nodeId: 'node', instanceId: store.instance });
  await journal.poll(api);
  const clients = [], cleanups = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await backend.close();
    for (const cleanup of cleanups) await cleanup();
    journal.close();
    rmSync(root, { recursive: true, force: true });
  });
  const setRemote = async (id, enabled) => {
    const updated = command(`remote-${id}-${enabled}`, 'agent.remote', { id, enabled, expectedRevision: store.get('agent', id).revision });
    await journal.poll(api);
    return updated;
  };
  const bindings = new Map(), historicalBindings = new Map();
  const startClient = options => {
    const client = new NodeStreamClient({ nodeId: 'node', backend: connection, api, bindings, historicalBindings,
      isAgentRemote: id => journal.entity('agent', id)?.remote === true, getAgentRevision: id => journal.entity('agent', id)?.revision,
      retryMinMs: 15, retryMaxMs: 60, busyCheckMs: 10, ...options });
    clients.push(client);
    client.syncBindings();
    return client;
  };
  const openStream = (signal = AbortSignal.timeout(3000)) => fetch(...buildBackendStreamRequest(connection, 'node', signal));
  const request = (method, path, token, payload, extraHeaders = {}) => fetch(`${backend.origin}${path}`, { method,
    headers: { Authorization: `Bearer ${token}`, 'X-API-Key': connection.ingressKey, ...extraHeaders },
    body: payload === undefined ? undefined : typeof payload === 'string' ? payload : JSON.stringify(payload), signal: AbortSignal.timeout(3000) });
  return { backend, streamHub, store, node, other, journal, bindings, historicalBindings, api, maintenanceFile, openStream,
    request, setRemote, startClient, command, connection, cleanups, ownerToken, root, agentDirectory };
}

function stored(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  return tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]);
}

async function nativeFixture(f) {
  const streams = new Set(), prompts = [], replies = [], attempts = [], permissionInputs = [];
  let busy = false, subscriptions = 0;
  const server = createServer(async (req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ version: '2.1.0' }));
      return;
    }
    if (req.url === '/api/event') {
      subscriptions++;
      streams.add(res);
      res.once('close', () => streams.delete(res));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ready\n\n');
      return;
    }
    const active = req.url === '/api/session/active';
    const [, , , sessionID, sub, requestID] = req.url.split('/');
    if (sub === 'permission') {
      replies.push({ sessionID, requestID, ...JSON.parse(await readText(req)) });
      res.writeHead(204).end();
      return;
    }
    if (sub === 'prompt') prompts.push({ sessionID, ...JSON.parse(await readText(req)) });
    if (active) attempts.push(busy);
    const data = sub === 'prompt' ? {} : active ? busy ? { 'session-alpha': true, 'session-rebound': true } : {} :
      { id: sessionID, projectID: 'fixture', location: { directory: f.agentDirectory(sessionID.endsWith('rebound') ? 'alpha' : sessionID.slice(8)) }, time: { created: 1 } };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  f.cleanups.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const bind = (agentId, sessionId = `session-${agentId}`, bindId = sessionId) => {
    const client = OpenCode.make({ baseUrl });
    const originalReply = client.permission.reply;
    client.permission.reply = (input, options) => { permissionInputs.push(input); return originalReply(input, options); };
    const identity = { sessionId, directory: f.agentDirectory(agentId), projectId: 'fixture', createdAt: 1 };
    const binding = { agentId, identity, native: new NativeOpenCodeV2(client, identity), streamEndpointKey: baseUrl };
    f.bindings.set(agentId, binding);
    f.historicalBindings.set(bindId, binding);
    return binding;
  };
  return { bind, baseUrl, emit: item => { for (const res of streams) res.write(`data: ${JSON.stringify(item)}\n\n`); },
    disconnect: () => { for (const res of streams) res.end(); }, streams, subscriptions: () => subscriptions,
    setBusy: value => { busy = value; }, prompts, replies, attempts, permissionInputs };
}

async function readText(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

test('stream routes authorise the exact node, validate batches and preserve maintenance reads', async t => {
  const { request, node, other, store, command, maintenanceFile, openStream, api, ownerToken, connection } = await fixture(t);
  assert.equal((await api('GET', '/v1/info')).features.nodeEventStream, true);
  const [target, options] = buildBackendStreamRequest(connection, 'node', AbortSignal.timeout(3000));
  assert.equal(target.pathname, nodePath);
  assert.equal(options.redirect, 'error');
  const headers = new Headers(options.headers);
  assert.ok(headers.get('authorization') === `Bearer ${node.nodeToken}`, 'sends the node credential');
  assert.ok(headers.get('x-api-key') === connection.ingressKey && headers.get('cf-access-client-id') === connection.cloudflareAccess.clientId &&
    headers.get('cf-access-client-secret') === connection.cloudflareAccess.clientSecret, 'sends the configured ingress headers');
  assert.equal(headers.get('accept'), 'text/event-stream');
  const batch = { agentId: 'alpha', sessionId: 'session-alpha', events: [{ type: 'session.text.delta' }] };
  async function expect(method, path, token, payload, status, code) {
    const res = await request(method, path, token, payload);
    assert.equal(res.status, status);
    assert.equal((await res.json()).code, code);
  }
  for (const method of ['GET', 'POST']) {
    const body = method === 'POST' ? batch : undefined;
    for (const token of [ownerToken, node.operatorToken, other.nodeToken]) await expect(method, nodePath, token, body, 403, 'forbidden');
    await expect(method, `${nodePath}?ignored=1`, node.nodeToken, body, 400, 'invalid_query');
  }
  for (const agentId of ['missing', 'elsewhere']) await expect('POST', nodePath, node.nodeToken, { ...batch, agentId }, 403, 'forbidden');
  const agent = store.get('agent', 'alpha');
  command('delete-alpha', 'agent.delete', { id: agent.id, expectedRevision: agent.revision, reason: 'Fixture' });
  await expect('POST', nodePath, node.nodeToken, batch, 403, 'forbidden');
  for (const payload of [null, [], {}, { ...batch, agentId: 12 }, { ...batch, sessionId: '' }, { ...batch, events: [] },
    ...[0, -1, 1.2, '1', null, Number.MAX_SAFE_INTEGER + 1].map(streamEpoch => ({ ...batch, streamEpoch })),
    { ...batch, events: [null] }, { ...batch, events: [{ type: 42 }] }, { ...batch, events: Array(201).fill(batch.events[0]) }]) {
    await expect('POST', nodePath, node.nodeToken, payload, 400, 'invalid_stream_batch');
  }
  await expect('POST', nodePath, node.nodeToken, '{', 400, 'invalid_json');
  await expect('POST', nodePath, node.nodeToken, 'x'.repeat(NODE_STREAM_BODY_LIMIT + 1), 413, 'request_too_large');
  writeFileSync(maintenanceFile, '{}');
  await expect('GET', nodePath, other.nodeToken, undefined, 403, 'forbidden');
  await expect('POST', nodePath, other.nodeToken, batch, 403, 'forbidden');
  await expect('POST', nodePath, node.nodeToken, batch, 503, 'maintenance');
  const response = await openStream();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  await response.body.cancel();
  assert.equal(normaliseBackendRoute('GET', '/v1/nodes/not-safe-for-a-span/stream'), '/v1/nodes/:id/stream');
});

test('backend opt-out refuses an in-flight batch from a stale node and the client drops its buffered events', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  native.bind('alpha');
  const postStarted = Promise.withResolvers(), finishBody = Promise.withResolvers(), refusal = Promise.withResolvers();
  const requests = channel('http.server.request.start');
  const observePost = ({ request, socket }) => {
    if (socket.localPort === Number(new URL(f.backend.origin).port) && request.method === 'POST' && request.url === nodePath) postStarted.resolve();
  };
  requests.subscribe(observePost);
  t.after(() => { requests.unsubscribe(observePost); finishBody.resolve(); });
  let posts = 0;
  const pacedApi = nativeBackendClient({ ...f.connection, fetch: (target, options) => {
    if (++posts !== 1) return fetch(target, options);
    const payload = Buffer.from(options.body);
    const body = new ReadableStream({
      start(controller) { controller.enqueue(payload.subarray(0, 12)); },
      async pull(controller) {
        await finishBody.promise;
        if (options.signal.aborted) return;
        controller.enqueue(payload.subarray(12));
        controller.close();
      },
    });
    return fetch(target, { ...options, body, duplex: 'half' });
  } });
  const batches = [];
  f.streamHub.onOutbound(batch => batches.push(batch));
  const client = f.startClient({ api: async (...args) => {
    try { return await pacedApi(...args); }
    catch (error) { refusal.resolve({ status: error.status, code: error.code }); throw error; }
  } });
  await until(() => native.streams.size === 1, 'initial opt-in opens the OpenCode stream');
  native.emit(event('session.step.started'));
  await postStarted.promise;
  const stale = f.journal.entity('agent', 'alpha');
  f.command('remote-revoke-stale', 'agent.remote', { id: 'alpha', enabled: false, expectedRevision: stale.revision });
  native.emit(event('session.step.ended'));
  finishBody.resolve();
  assert.deepEqual(await refusal.promise, { status: 403, code: 'remote_disabled' });
  assert.deepEqual(f.journal.entity('agent', 'alpha'), stale);
  await until(() => native.streams.size === 0, 'explicit backend refusal suppresses the stale subscription');
  assert.deepEqual(batches, []);
  client.syncBindings();
  assert.equal(posts, 1);

  await f.setRemote('alpha', true);
  client.syncBindings();
  await until(() => native.streams.size === 1 && batches.length === 1, 'the fresh journal revision can re-enable streaming');
  assert.deepEqual(batches[0].events, [{ type: 'relay.stream.reset', data: { sessionID: 'session-alpha' } }]);
  native.emit(event('session.idle'));
  await until(() => batches.length === 2, 'new events can arrive after re-enable');
  assert.deepEqual(batches[1].events, [event('session.idle')]);
  assert.deepEqual(batches.map(batch => batch.streamEpoch), [2, 2]);
  assert.equal(posts, 3);
});

test('hub validates actions and batches and isolates synchronous and asynchronous subscribers', async () => {
  const hub = new NodeStreamHub();
  const seen = [];
  hub.onOutbound(batch => { batch.events[0].type = 'changed'; throw new Error('broken subscriber'); });
  hub.onOutbound(async () => { throw new Error('asynchronous subscriber'); });
  const unsubscribe = hub.onOutbound(batch => seen.push(batch));
  const batch = { agentId: 'agent', sessionId: 'session-alpha', events: [event('session.idle')] };
  assert.deepEqual(hub.ingestOutbound('node', batch), { accepted: 1 });
  assert.deepEqual(seen, [{ nodeId: 'node', ...batch }]);
  assert.equal(unsubscribe(), true);
  hub.ingestOutbound('node', batch);
  assert.equal(seen.length, 1);
  assert.throws(() => hub.sendToNode('node', { ...stop, type: 'unknown' }), { code: 'invalid_stream_action' });
  assert.throws(() => hub.sendToNode('node', { type: 'permission.reply', agentId: 'alpha', decision: 'maybe' }), { code: 'invalid_stream_action' });
  assert.deepEqual(hub.sendToNode('node', stop), { delivered: false, reason: 'node_offline' });
  hub.close();
  hub.close();
});

test('real SDK SSE forwards only opted-in, bound sessions over one connection and never writes to either SQLite database', async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  for (const id of ['alpha', 'beta', 'local']) native.bind(id);
  const batches = [];
  f.streamHub.onOutbound(batch => batches.push(batch));
  const client = f.startClient();
  await until(() => native.streams.size === 1 && f.streamHub.isNodeConnected('node'), 'both SSE connections open');
  const before = [stored(f.store.db), stored(f.journal.db)];
  assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(f.journal.db.prepare('PRAGMA user_version').get().user_version, 1);

  native.emit(event('session.text.delta', 'session-local', '/fixture/local'));
  native.emit(event('session.text.delta', 'session-no-binding'));
  native.emit(event('session.text.delta', 'session-alpha', '/other-directory'));
  native.emit(event('session.ignored'));
  const expected = [event('session.text.delta'), event('session.tool.called'), event('session.tool.success'),
    event('permission.asked'), event('session.step.ended'), event('session.text.delta', 'session-beta', null)];
  for (const item of expected) native.emit(item);
  await until(() => batches.flatMap(batch => batch.events).length >= expected.length, 'allowed event batches arrive');
  assert.deepEqual(batches.filter(batch => batch.agentId === 'alpha').flatMap(batch => batch.events), expected.slice(0, -1));
  assert.deepEqual(batches.filter(batch => batch.agentId === 'beta').flatMap(batch => batch.events), expected.slice(-1));
  assert.deepEqual(new Set(batches.map(batch => `${batch.nodeId}:${batch.agentId}:${batch.sessionId}`)),
    new Set(['node:alpha:session-alpha', 'node:beta:session-beta']));
  assert.equal(native.subscriptions(), 1);
  assert.deepEqual(f.streamHub.sendToNode('node', chat('zero storage')), { delivered: true });
  f.streamHub.sendToNode('node', { type: 'permission.reply', agentId: 'alpha', sessionId: 'session-alpha', requestId: 'fixture', decision: 'once' });
  await until(() => native.prompts.length === 1 && native.replies.length === 1, 'chat and approval dispatched');
  f.streamHub.sendToNode('node', stop);
  assert.deepEqual([stored(f.store.db), stored(f.journal.db)], before);

  await f.setRemote('alpha', false);
  client.syncBindings();
  assert.equal(native.subscriptions(), 1);
  native.emit(event('session.idle'));
  native.emit(event('session.idle', 'session-beta', '/fixture/beta'));
  await until(() => batches.flatMap(batch => batch.events).length >= expected.length + 1, 'still forwards beta');
  assert.deepEqual(batches.at(-1).events, [event('session.idle', 'session-beta', '/fixture/beta')]);
  assert.equal(batches.flatMap(batch => batch.events).length, expected.length + 1);
  await f.setRemote('beta', false);
  client.syncBindings();
  await until(() => native.streams.size === 0, 'endpoint discarded after final opt-out');
  await f.setRemote('local', true);
  client.syncBindings();
  await until(() => native.subscriptions() === 2, 'new opt-in starts a fresh subscription');
  native.disconnect();
  await until(() => native.subscriptions() === 3 && native.streams.size === 1, 'reconnects after upstream SSE ends');
});

test('permission acknowledgements match the node, surface missing bindings and reject on disconnect', async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  const action = { id: 'reply', agentId: 'alpha', sessionId: 'session-alpha', requestId: 'fixture', decision: 'once' };
  await assert.rejects(f.streamHub.sendPermissionReply('node', action), /Node offline/);
  const client = f.startClient();
  await until(() => f.streamHub.isNodeConnected('node'), 'node stream opens');
  await assert.rejects(f.streamHub.sendPermissionReply('node', action), /binding unavailable/);
  native.bind('alpha');
  client.syncBindings();
  const ok = f.streamHub.sendPermissionReply('node', action);
  f.streamHub.ackPermissionReply('other', { id: action.id, ok: false, error: 'Wrong node' });
  await ok;
  assert.equal(native.replies.length, 1);
  const replacement = await f.openStream(AbortSignal.timeout(3000));
  const pending = f.streamHub.sendPermissionReply('node', { ...action, id: 'disconnect' });
  const rejected = assert.rejects(pending, /Node offline/);
  await replacement.body.cancel();
  await rejected;
});

test('oversized tool completion and OpenCode reconnect reset reach the backend', async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  native.bind('alpha');
  const events = [];
  f.streamHub.onOutbound(batch => events.push(...batch.events));
  f.startClient();
  await until(() => native.streams.size === 1, 'OpenCode subscription ready');
  const id = 'large-diff';
  native.emit(event('session.tool.success', 'session-alpha', '/fixture/alpha', { id, assistantMessageID: 'msg-1',
    content: [{ type: 'text', text: '🙂'.repeat(75 * 1024) }], input: { big: 'x'.repeat(300 * 1024) } }));
  await until(() => events.length === 1, 'oversized event delivered');
  const [result] = events;
  assert.equal(result.type, 'session.tool.success');
  assert.equal(result.data.id, id);
  assert.equal(result.data.metadata.truncated, true);
  assert.deepEqual(result.data.input, { truncated: true });
  assert.ok(Buffer.byteLength(result.data.content[0].text) <= 64 * 1024);
  assert.ok(result.data.content[0].text.isWellFormed());
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 192 * 1024);
  for (const stream of native.streams) stream.end();
  await until(() => native.subscriptions() === 2 && events.length === 2, 'OpenCode reconnect sends reset');
  assert.deepEqual(events[1], { type: 'relay.stream.reset', data: { sessionID: 'session-alpha' } });
});

test('reconnected OpenCode frames keep the bumped stream epoch after the reset POST is dropped', async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  native.bind('alpha');
  const received = [], dropped = [];
  f.streamHub.onOutbound(batch => received.push(batch));
  const client = f.startClient({ api: async (method, path, body, options) => {
    if (body.events.some(item => item.type === 'relay.stream.reset')) {
      dropped.push(body);
      throw Error('Fixture dropped reset POST');
    }
    return f.api(method, path, body, options);
  } });
  await until(() => native.streams.size === 1, 'initial OpenCode subscription');
  native.emit(event('session.step.ended', 'session-alpha', '/fixture/alpha', { assistantMessageID: 'msg-1', finish: 'tool-calls' }));
  await until(() => received.length === 1, 'first step delivered');
  assert.equal(received[0].streamEpoch, 1);
  for (const stream of native.streams) stream.end();
  await until(() => native.subscriptions() === 2 && dropped.length === 1, 'reset POST dropped after reconnect');
  assert.deepEqual(dropped[0], { agentId: 'alpha', sessionId: 'session-alpha', streamEpoch: 2,
    events: [{ type: 'relay.stream.reset', data: { sessionID: 'session-alpha' } }] });
  const desktop = event('session.text.ended', 'session-alpha', '/fixture/alpha', { assistantMessageID: 'msg-2', ordinal: 0, text: 'Desktop' });
  native.emit(desktop);
  await until(() => received.length === 2, 'desktop frame delivered without reset');
  assert.deepEqual(received[1], { nodeId: 'node', agentId: 'alpha', sessionId: 'session-alpha', streamEpoch: 2, events: [desktop] });

  const binding = f.bindings.get('alpha');
  f.bindings.delete('alpha');
  client.syncBindings();
  await until(() => native.streams.size === 0, 'temporarily unbound endpoint is closed');
  f.bindings.set('alpha', binding);
  client.syncBindings();
  await until(() => native.subscriptions() === 3 && dropped.length === 2, 'same endpoint subscribed again');
  assert.equal(dropped[1].streamEpoch, 3);
});

test('outbound buffering drops oldest deltas and splits ready batches by count and UTF-8 byte size', async t => {
  const f = await fixture(t);
  const emitted = Promise.withResolvers(), releasePost = Promise.withResolvers();
  const endpoint = { event: { async * subscribe({ signal }) {
    yield event('session.step.started');
    for (let i = 0; i < 300; i++) yield event('session.text.delta', 'session-alpha', '/fixture/alpha', {
      index: i, ...(i >= 298 ? { delta: '€'.repeat(47_000) } : {}),
    });
    emitted.resolve();
    await delay(120_000, undefined, { signal, ref: false });
  } } };
  f.bindings.set('alpha', { identity: { sessionId: 'session-alpha', directory: '/fixture/alpha' }, native: { client: endpoint } });
  const batches = [];
  f.streamHub.onOutbound(batch => batches.push(batch));
  f.startClient({ api: async (method, path, body, { signal }) => {
    if (body.events[0].type === 'session.step.started') await releasePost.promise;
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= NODE_STREAM_BODY_LIMIT);
    return f.api(method, path, body, { signal });
  } });
  await emitted.promise;
  assert.deepEqual(batches, []);
  releasePost.resolve();
  await until(() => batches.flatMap(batch => batch.events).length === 257, 'urgent event and bounded overflow tail arrive');
  assert.deepEqual(batches.map(batch => batch.events.length), [1, 200, 55, 1]);
  assert.deepEqual(batches.slice(1).flatMap(batch => batch.events.map(item => item.data.index)), Array.from({ length: 256 }, (_, i) => 44 + i));
});

test('inbound Matrix chat waits for availability, preserves FIFO and stops selected pending room messages', async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  native.bind('alpha');
  native.setBusy(true);
  f.startClient();
  await until(() => f.streamHub.isNodeConnected('node'), 'node SSE ready');
  const send = item => assert.deepEqual(f.streamHub.sendToNode('node', item), { delivered: true });
  send(chat('first', { ownerOriginated: true, context: ['earlier', { sender: '@agent:test', body: 'previous reply' }], threadRootId: '$thread' }));
  send(chat('second', { sender: '@agent:test', peerHop: true })); send(chat('third'));
  await until(() => native.attempts.length >= 2, 'worker polls until available');
  assert.deepEqual(native.prompts, []);
  native.setBusy(false);
  await until(() => native.prompts.length === 3, 'FIFO drained');
  assert.deepEqual(native.prompts.map(prompt => prompt.text), ['Recent room context:\nearlier\n@agent:test: previous reply\n\nMessage from @human:test:\nfirst', 'second', 'third']);
  assert.deepEqual(native.prompts[0].metadata, { herdrRelayMatrixChat: true, matrixRoomId: '!room:test', matrixSender: '@human:test', matrixOwnerOriginated: true, matrixThreadRootId: '$thread' });
  assert.deepEqual(native.prompts[1].metadata, { herdrRelayMatrixChat: true, matrixRoomId: '!room:test', matrixSender: '@agent:test', matrixOwnerOriginated: false, source: 'relay_matrix_peer' });
  assert.equal(native.prompts[0].delivery, 'queue');
  assert.equal('synthetic' in native.prompts[0], false);

  native.setBusy(true);
  const priorAttempts = native.attempts.length;
  send(chat('drop busy head')); send(chat('keep this', { roomId: '!other:test' })); send(chat('drop pending'));
  await until(() => native.attempts.length > priorAttempts, 'busy head is waiting');
  send({ ...stop, roomId: '!room:test' });
  await until(() => native.attempts.length > priorAttempts + 1, 'other room proceeds to admission');
  native.setBusy(false);
  await until(() => native.prompts.length === 4, 'only the other room stays queued');
  send(chat('barrier'));
  await until(() => native.prompts.length >= 5, 'post-stop message delivered');
  assert.deepEqual(native.prompts.slice(3).map(prompt => prompt.text), ['keep this', 'barrier']);
});

test('only positively marked Matrix owners and local humans can administer grants', async t => {
  const f = await fixture(t), native = await nativeFixture(f);
  const { identity: { sessionId: sessionID, directory } } = native.bind('alpha');
  f.startClient();
  await until(() => f.streamHub.isNodeConnected('node'), 'node SSE ready');
  const actions = [chat('Legacy unmarked Matrix turn'), chat('Matrix peer hop', { peerHop: true, sender: '@peer:test' }),
    chat('Matrix owner turn', { ownerOriginated: true }), chat('Peer cannot also be owner', { peerHop: true, ownerOriginated: true })];
  for (const action of actions) assert.deepEqual(f.streamHub.sendToNode('node', action), { delivered: true });
  await until(() => native.prompts.length === actions.length, 'all Matrix prompts submitted to OpenCode');

  const worker = { agentId: 'alpha', sessionId: sessionID, bindingId: 'binding', bindingRevision: 1 };
  const tools = new Map(), calls = [], transcript = [{ id: 'human', type: 'user' }, { id: 'assistant', type: 'assistant' }];
  const location = { directory };
  const ctx = { options: { workerDirectory: f.root }, location, session: {
    get: async () => ({ location }), context: async () => transcript,
  }, permission: { assert: async () => {} } };
  const editor = { add: tool => tools.set(tool.name, tool) };
  registerCliBridge(editor, ctx, { connection: () => worker, workerContextPath: () => join(f.root, 'worker.json'),
    runCli: async input => { calls.push(input.args.join(' ')); return { exitCode: 0 }; } });
  registerHeadlessGrantTools(editor, ctx, { connection: () => worker,
    request: async (_worker, _method, path) => { calls.push(path); return { state: 'recorded' }; } });
  const invoke = (name, input) => tools.get(name).execute(input, { sessionID, messageID: 'assistant' });
  for (const [prompt, allowed] of [...native.prompts.map((prompt, index) => [prompt, index === 2]), [{ text: 'Local OpenCode TUI request' }, true]]) {
    transcript[0] = { id: 'human', type: 'user', text: prompt.text, metadata: prompt.metadata, time: { created: 1 } };
    assert.equal(humanInput(transcript[0]), allowed, prompt.text);
    if (prompt.metadata) assert.equal(prompt.metadata.matrixOwnerOriginated, allowed);
    calls.length = 0;
    for (const operation of ['grant', 'revoke']) {
      const cli = invoke('relay_cli', { args: ['headless', operation] });
      const direct = invoke(`relay_headless_${operation}`, { key: operation, payload: { id: 'grant', expectedRevision: 1 } });
      if (allowed) await Promise.all([cli, direct]);
      else await Promise.all([cli, direct].map(result => assert.rejects(result, { code: 'human_source_required', status: 403 })));
    }
    assert.deepEqual(calls.sort(), allowed ? ['/agent/headless-grant', '/agent/headless-revoke', 'headless grant', 'headless revoke'] : []);
  }
});

test('chat resolves the live binding by agent ID and permission replies target exact active or historical sessions', async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  native.bind('alpha');
  const client = f.startClient();
  await until(() => f.streamHub.isNodeConnected('node'), 'node SSE ready');
  f.streamHub.sendToNode('node', chat('before'));
  await until(() => native.prompts.length === 1, 'first chat delivered');
  native.bind('alpha', 'session-rebound');
  client.syncBindings();
  f.streamHub.sendToNode('node', chat('after', { sessionId: 'session-alpha' }));
  await until(() => native.prompts.length === 2, 'second chat delivered');
  assert.deepEqual(native.prompts.map(prompt => prompt.sessionID), ['session-alpha', 'session-rebound']);
  const permissions = ['once', 'always', 'reject'].map((decision, i) => ({
    sessionID: i ? 'session-rebound' : 'session-alpha', requestID: `request-${i}`, decision,
  }));
  for (const { sessionID: sessionId, requestID: requestId, decision } of permissions) {
    f.streamHub.sendToNode('node', { type: 'permission.reply', agentId: 'alpha', sessionId, requestId, decision });
  }
  f.streamHub.sendToNode('node', { type: 'permission.reply', agentId: 'alpha', sessionId: 'unknown', requestId: 'request-unknown', decision: 'once' });
  await until(() => native.replies.length === 3, 'SDK replies delivered');
  assert.deepEqual(native.permissionInputs, permissions);
  assert.deepEqual(native.replies.sort((a, b) => a.requestID.localeCompare(b.requestID)), permissions);
});

test('a busy old receiver and chat arriving in the rebind gap all deliver to the replacement in FIFO order', async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  native.bind('alpha');
  native.setBusy(true);
  let gapChecks = 0;
  const client = f.startClient({ getBinding: id => {
    const binding = f.bindings.get(id);
    if (!binding) gapChecks++;
    return binding;
  } });
  await until(() => f.streamHub.isNodeConnected('node'), 'node SSE ready');
  const send = item => assert.deepEqual(f.streamHub.sendToNode('node', item), { delivered: true });
  send(chat('busy head'));
  send(chat('queued before gap'));
  await until(() => native.attempts.includes(true), 'old receiver was probed and busy');
  f.bindings.delete('alpha');
  client.syncBindings();
  send(chat('arrived in gap'));
  send({ type: 'permission.reply', agentId: 'alpha', sessionId: 'session-alpha', requestId: 'gap-barrier', decision: 'once' });
  await until(() => gapChecks >= 2 && native.replies.length === 1, 'worker waited through the gap and processed the following action');
  assert.deepEqual(native.prompts, []);
  native.bind('alpha', 'session-rebound');
  native.setBusy(false);
  client.syncBindings();
  await until(() => native.prompts.length === 3, 'all waiting messages reached the replacement');
  assert.deepEqual(native.prompts.map(({ sessionID, text }) => [sessionID, text]),
    ['busy head', 'queued before gap', 'arrived in gap'].map(text => ['session-rebound', text]));
});

test('stop and remote opt-out both clear pending chat while the binding is missing', async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  native.bind('alpha');
  let gapChecks = 0;
  const client = f.startClient({ getBinding: id => {
    const binding = f.bindings.get(id);
    if (!binding) gapChecks++;
    return binding;
  } });
  await until(() => f.streamHub.isNodeConnected('node'), 'node SSE ready');
  const send = item => f.streamHub.sendToNode('node', item);
  f.bindings.delete('alpha');
  client.syncBindings();
  send(chat('cancel head'));
  send(chat('cancel queued'));
  await until(() => gapChecks >= 2, 'first chat is waiting for a binding');
  send(stop);
  send(chat('after stop'));
  send({ type: 'permission.reply', agentId: 'alpha', sessionId: 'session-alpha', requestId: 'stop-barrier', decision: 'once' });
  await until(() => native.replies.length === 1, 'stop and subsequent chat read while still in the gap');
  native.bind('alpha', 'session-rebound');
  client.syncBindings();
  await until(() => native.prompts.length === 1, 'only the chat after stop is delivered');
  assert.equal(native.prompts[0].text, 'after stop');

  f.bindings.delete('alpha');
  client.syncBindings();
  const before = gapChecks;
  send(chat('cancel on opt-out'));
  send(chat('cancel next on opt-out'));
  send({ type: 'permission.reply', agentId: 'alpha', sessionId: 'session-rebound', requestId: 'opt-out-barrier', decision: 'once' });
  await until(() => gapChecks > before && native.replies.length === 2, 'chat is waiting during the second gap');
  await f.setRemote('alpha', false);
  client.syncBindings();
  await f.setRemote('alpha', true);
  native.bind('alpha');
  client.syncBindings();
  send(chat('after re-enable'));
  await until(() => native.prompts.at(-1)?.text === 'after re-enable', 'new chat can be delivered after opt-in');
  assert.deepEqual(native.prompts.map(prompt => prompt.text), ['after stop', 'after re-enable']);
});

test('inbound SSE handles split CRLF, UTF-8 and multiline data while bounding each agent queue', async t => {
  const f = await fixture(t);
  const received = [];
  let busy = true, probes = 0, sse;
  f.bindings.set('alpha', { identity: { sessionId: 'session-alpha', directory: '/fixture/alpha' }, native: {
    availability() { probes++; return busy ? 'busy' : 'available'; },
    client: { message: { create: input => received.push(input) } },
  } });
  f.startClient({ request: (_url, { signal }) => {
    signal.addEventListener('abort', () => sse.error(signal.reason), { once: true });
    return new Response(new ReadableStream({ start(controller) { sse = controller; } }), { headers: { 'content-type': 'text/event-stream; charset=UTF-8' } });
  } });
  const send = text => { for (const chunk of Buffer.from(text)) sse.enqueue(Uint8Array.of(chunk)); };
  send(': comment\r\n\r\nevent: agent.chat\r\ndata: {\r\ndata: "type":"agent.chat","agentId":"alpha","roomId":"!room:test","sender":"@human:test","body":"é"}\r\n\r\n');
  send(`event: agent.stop\ndata: ${JSON.stringify(chat('invalid envelope'))}\n\n`);
  for (let i = 1; i <= 35; i++) send(`event: agent.chat\ndata: ${JSON.stringify(chat(`${i}`))}\n\n`);
  await until(() => probes >= 2, 'queue held while the native session is busy');
  assert.deepEqual(received, []);
  busy = false;
  await until(() => received.length >= 32, 'bounded queue drained');
  send(`event: agent.chat\ndata: ${JSON.stringify(chat('barrier'))}\n\n`);
  await until(() => received.at(-1)?.text === 'barrier', 'later chat accepted after the queue clears');
  assert.deepEqual(received.map(input => input.text), ['é', ...Array.from({ length: 31 }, (_, i) => `${i + 1}`), 'barrier']);
});

test('a replacement GET closes the earlier SSE and the node reconnects after disconnect', async t => {
  const { openStream, streamHub, startClient } = await fixture(t);
  assert.deepEqual(streamHub.sendToNode('node', stop), { delivered: false, reason: 'node_offline' });
  const first = await openStream();
  const reader = first.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), ': connected\n\n');
  const second = await openStream();
  assert.deepEqual(await reader.read(), { value: undefined, done: true });
  await second.body.cancel();
  await until(() => !streamHub.isNodeConnected('node'), 'disconnect removes active response');

  let attempts = 0;
  const client = startClient({ request: (...args) => { attempts++; return fetch(...args); } });
  await until(() => attempts === 1 && streamHub.isNodeConnected('node'), 'connects from offline');
  const displaced = await openStream();
  await until(() => attempts >= 2 && streamHub.isNodeConnected('node'), 'reconnects after SSE replacement');
  assert.equal(await readText(displaced.body), ': connected\n\n');
  assert.deepEqual(streamHub.sendToNode('node', stop), { delivered: true });
  await client.close();
  await until(() => !streamHub.isNodeConnected('node'), 'closing node aborts the active GET');
});

test('stream shutdown clears backend connections and aborts busy probes, batches and reconnect waits', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const native = await nativeFixture(f);
  const binding = native.bind('alpha');
  let probes = 0;
  binding.native.availability = () => { probes++; return new Promise(() => {}); };
  const client = f.startClient({ retryMinMs: 1000, retryMaxMs: 15_000 });
  await until(() => native.streams.size === 1 && f.streamHub.isNodeConnected('node'), 'both SSE streams connected');
  f.streamHub.sendToNode('node', chat('do not dispatch'));
  await until(() => probes === 1, 'busy probe started');
  native.emit(event('session.text.delta'));
  const started = performance.now();
  await f.backend.close();
  assert.equal(f.streamHub.isNodeConnected('node'), false);
  await client.close();
  await until(() => native.streams.size === 0, 'node closed SDK stream');
  assert.ok(performance.now() - started < 900, 'shutdown does not wait for HTTP or reconnect deadlines');
  assert.equal(native.prompts.length, 0);
});

for (const enabled of [false, true]) test(`real node daemon is ${enabled ? 'stream-enabled' : 'inert'} with Matrix ${enabled ? 'on' : 'off'}`, { timeout: 15_000 }, async t => {
  const homeserver = createServer((_req, res) => { res.writeHead(503); res.end(); });
  homeserver.listen(0, '127.0.0.1');
  await once(homeserver, 'listening');
  t.after(() => new Promise(resolve => homeserver.close(resolve)));
  const matrixConfig = enabled ? { enabled, homeserverUrl: `http://127.0.0.1:${homeserver.address().port}`,
    serverName: 'matrix.test', ownerMxid: '@owner:matrix.test', appservicePort: 0, asToken: 'fixture-as', hsToken: 'fixture-hs' } : false;
  const f = await fixture(t, { createWorkspaces: true, matrixConfig });
  const native = await nativeFixture(f);
  const config = join(f.root, 'config.json'), authFile = join(f.root, 'opencode-auth.json');
  writeFileSync(authFile, JSON.stringify({ password: 'fixture-password' }), { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ nodeId: 'node', stateDirectory: join(f.root, 'daemon'), backend: f.connection, bindings: [
    { id: 'fixture-binding', agentId: 'local', harness: 'opencode-v2', url: native.baseUrl, authFile, reserved: true,
      identity: { sessionId: 'session-local', projectId: 'fixture', directory: f.agentDirectory('local'), createdAt: 1 } },
  ] }), { mode: 0o600 });
  const env = { ...process.env, XDG_CONFIG_HOME: f.root };
  delete env.HERDR_SOCKET_PATH;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/node-cli.mjs', import.meta.url)), '--config', config],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let running = false;
  child.stdout.on('data', chunk => { if (String(chunk).includes('"state":"running"')) running = true; });
  let diagnosticCode;
  const streamRequests = [];
  const requests = channel('http.server.request.start');
  const backendPort = Number(new URL(f.backend.origin).port);
  const observe = ({ request, socket }) => {
    if (socket.localPort === backendPort && request.url === nodePath) streamRequests.push(request.method);
  };
  requests.subscribe(observe);
  t.after(() => requests.unsubscribe(observe));
  child.stderr.on('data', chunk => { diagnosticCode = /"code":"([a-z_]+)"/.exec(String(chunk))?.[1] ?? diagnosticCode; });
  try {
    await until(() => child.exitCode !== null || running && (!enabled || f.streamHub.isNodeConnected('node')), 'daemon started', 5000);
    assert.equal(child.exitCode, null, `daemon startup failed: ${diagnosticCode ?? 'no diagnostic code'}`);
    assert.equal(native.subscriptions(), 0);
    await f.setRemote('local', true);
    if (!enabled) {
      await delay(1200); // Allow journal polls before checking for any GET or POST.
      assert.deepEqual(streamRequests, []);
      assert.equal(native.subscriptions(), 0);
      assert.equal(f.streamHub.isNodeConnected('node'), false);
      return;
    }
    await until(() => native.streams.size === 1, 'poll enables the OpenCode subscription', 5000);
    const events = [];
    f.streamHub.onOutbound(batch => events.push(...batch.events));
    native.emit(event('session.idle', 'session-local', f.agentDirectory('local')));
    await until(() => events.length === 1, 'daemon posts an actual event');
    f.streamHub.sendToNode('node', chat('daemon delivery', { agentId: 'local' }));
    await until(() => native.prompts.length === 1, 'daemon injects actual chat');
    assert.equal(native.prompts[0].sessionID, 'session-local');
    await f.setRemote('local', false);
    await until(() => native.streams.size === 0, 'poll removes disabled binding', 5000);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const [code] = await exited;
      assert.equal(code, 0);
    }
  }
  await until(() => !f.streamHub.isNodeConnected('node'), 'daemon shutdown aborts backend SSE');
});
