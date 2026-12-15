import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { OpenCode } from '@opencode/client';
import { NativeOpenCodeV2 } from '../packages/opencode-relay/native.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { initMatrixConfig, loadMatrixConfig } from '../src/matrix-config.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { NodeStreamClient } from '../src/node-stream-client.mjs';

const serverName = 'matrix.quintindk.co.za';
const mxid = name => `@${name}:${serverName}`;
const ownerMxid = mxid('quintin');
const owner = { type: 'user', id: 'owner' }, node = { type: 'node', id: 'node' };
const contentKey = 'dev.heddle.agent.v1';
const frame = item => item.content[contentKey];
const relation = item => item.content['m.relates_to'];
const isEdit = item => relation(item)?.rel_type === 'm.replace';
const thread = eventId => ({ 'm.relates_to': { rel_type: 'm.thread', event_id: eventId } });

async function until(read, label) {
  const deadline = performance.now() + 5000;
  for (;;) {
    const value = read();
    if (value) return value;
    assert.ok(performance.now() < deadline, `Timed out waiting for ${label}`);
    await delay(10);
  }
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
}

async function listen(cleanups, handler) {
  const errors = [];
  const server = createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(error => {
      errors.push(error);
      if (!res.headersSent) json(res, {}, 500);
      else res.destroy();
    });
  });
  server.listen(0, '127.0.0.1');
  cleanups.push(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, [], 'mock HTTP handlers ran without errors');
  });
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function readRaw(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function readJson(req) {
  return JSON.parse(await readRaw(req));
}

async function mockContinuwuity(cleanups, getConfig) {
  const users = new Set(), rooms = [], messages = [], profiles = [], joins = [], leaves = [], invites = [], historyReads = [];
  const recent = [], media = new Map(), uploaded = [], typing = [];
  const origin = await listen(cleanups, async (req, res) => {
    const url = new URL(req.url, 'http://mock-matrix');
    const user = url.searchParams.get('user_id');
    assert.ok(req.headers.authorization === `Bearer ${getConfig().asToken}`, 'uses the appservice credential');
    assert.notEqual(user, ownerMxid, 'the appservice never impersonates the owner');
    const [, ...segments] = url.pathname.split('/').filter(Boolean);
    const decoded = segments.map(decodeURIComponent);
    if (req.method === 'POST' && decoded[0] === 'media' && decoded[1] === 'v3' && decoded[2] === 'upload') {
      assert.ok(users.has(user), 'uploads use a registered virtual user');
      const buffer = await readRaw(req);
      const mxcUrl = `mxc://${serverName}/upload-${uploaded.length + 1}`;
      const contentType = req.headers['content-type'] || 'application/octet-stream';
      uploaded.push({ mxcUrl, user, filename: url.searchParams.get('filename'), contentType, buffer });
      media.set(mxcUrl, { buffer, contentType });
      return json(res, { content_uri: mxcUrl });
    }
    if (req.method === 'GET' && decoded[0] === 'client' && decoded[1] === 'v1' && decoded[2] === 'media' && decoded[3] === 'download') {
      assert.ok(users.has(user), 'downloads use a registered virtual user');
      const mxcUrl = `mxc://${decoded[4]}/${decoded[5]}`;
      const item = media.get(mxcUrl);
      if (!item) return json(res, { errcode: 'M_NOT_FOUND' }, 404);
      res.writeHead(200, { 'Content-Type': item.contentType ?? 'audio/ogg' }).end(item.buffer);
      return;
    }
    const [client, version, endpoint, ...args] = decoded;
    assert.deepEqual([client, version], ['client', 'v3']);
    if (req.method === 'POST' && endpoint === 'register') {
      const body = await readJson(req);
      assert.equal(body.type, 'm.login.application_service');
      const id = mxid(body.username);
      assert.ok(!users.has(id), 'each Matrix identity is registered once');
      users.add(id);
      return json(res, { user_id: id });
    }
    assert.ok(users.has(user), 'requests use a registered virtual user');
    if (req.method === 'PUT' && endpoint === 'profile' && args[1] === 'displayname') {
      assert.equal(args[0], user);
      profiles.push({ user, ...await readJson(req) });
      return json(res, {});
    }
    if (req.method === 'POST' && endpoint === 'createRoom') {
      const body = await readJson(req);
      const roomId = `!created-${rooms.length + 1}:${serverName}`;
      rooms.push({ roomId, user, body, joined: new Set([user, ...(body.invite ?? [])]) });
      return json(res, { room_id: roomId });
    }
    if (req.method === 'POST' && endpoint === 'join') {
      joins.push({ user, roomId: args[0] });
      rooms.find(room => room.roomId === args[0])?.joined.add(user);
      return json(res, { room_id: args[0] });
    }
    const [roomId, action, type] = args;
    if (req.method === 'POST' && endpoint === 'rooms' && action === 'invite') {
      invites.push({ roomId, user, body: await readJson(req) });
      return json(res, {});
    }
    if (req.method === 'POST' && endpoint === 'rooms' && action === 'leave') {
      assert.deepEqual(await readJson(req), {});
      leaves.push({ roomId, user });
      rooms.find(room => room.roomId === roomId)?.joined.delete(user);
      return json(res, {});
    }
    if (req.method === 'GET' && endpoint === 'rooms' && action === 'joined_members') {
      const room = rooms.find(item => item.roomId === roomId);
      const members = [...(room?.joined ?? [user])];
      return json(res, { joined: Object.fromEntries(members.map(member => [member, {}])) });
    }
    if (req.method === 'GET' && endpoint === 'rooms' && action === 'messages') {
      historyReads.push({ roomId, user, query: Object.fromEntries(url.searchParams) });
      return json(res, { chunk: recent });
    }
    if (req.method === 'PUT' && endpoint === 'rooms' && action === 'typing') {
      typing.push({ roomId, user, target: type, ...await readJson(req) });
      return json(res, {});
    }
    if (req.method === 'PUT' && endpoint === 'rooms' && action === 'send' && type === 'm.room.message') {
      const content = await readJson(req);
      const eventId = `$relay-${messages.length + 1}`;
      messages.push({ roomId, user, eventId, content });
      return json(res, { event_id: eventId });
    }
    assert.fail(`Unexpected Matrix request: ${req.method} ${endpoint}/${args.join('/')}`);
  });
  return { origin, users, rooms, messages, profiles, joins, leaves, invites, historyReads, recent, media, uploaded, typing,
    dm: name => rooms.find(room => room.user === mxid(name))?.roomId };
}

async function mockOpenCode(cleanups, sessions) {
  const streams = new Set(), prompts = [], replies = [], busy = new Set(), heldProbes = [];
  let activeChecks = 0, holdProbes = false, rejectPermission = false;
  const origin = await listen(cleanups, async (req, res) => {
    const { pathname } = new URL(req.url, 'http://mock-opencode');
    if (pathname === '/api/info' && req.method === 'GET') return json(res, { version: '2.1.0' });
    if (pathname === '/api/event' && req.method === 'GET') {
      streams.add(res);
      res.once('close', () => streams.delete(res));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': ready\n\n');
      return;
    }
    if (pathname === '/api/session/active' && req.method === 'GET') {
      activeChecks++;
      if (holdProbes) {
        const probe = { aborted: false };
        res.once('close', () => { probe.aborted = !res.writableEnded; });
        heldProbes.push(probe);
        // Only aborting the node's HTTP probe can close this response.
        res.writeHead(200, { 'Content-Type': 'application/json' }).flushHeaders();
        return;
      }
      return json(res, { data: Object.fromEntries([...busy].map(id => [id, true])) });
    }
    const [, sessionID, action, requestID, operation] = /^\/api\/session\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+)\/([^/]+))?$/.exec(pathname) ?? [];
    const directory = sessions.get(sessionID);
    assert.ok(directory, `Unexpected OpenCode session: ${sessionID}`);
    if (action === 'prompt' && req.method === 'POST') {
      const body = await readJson(req);
      prompts.push({ sessionID, ...body });
      return json(res, { data: { id: body.id } });
    }
    if (action === 'permission' && operation === 'reply' && req.method === 'POST') {
      replies.push({ sessionID, requestID, ...await readJson(req) });
      if (rejectPermission) return json(res, { message: 'Fixture permission reply failed' }, 500);
      return res.writeHead(204).end();
    }
    assert.equal(req.method, 'GET');
    assert.equal(action, undefined);
    return json(res, { data: { id: sessionID, projectID: 'fixture', location: { directory }, time: { created: 1 } } });
  });
  return { origin, streams, prompts, replies, busy, heldProbes, activeChecks: () => activeChecks,
    rejectPermission: value => { rejectPermission = value; },
    holdProbes: value => { holdProbes = value; },
    emit(sessionID, type, data) {
      assert.equal(streams.size, 1, 'one real SDK SSE subscription serves the endpoint');
      const event = { type, location: { directory: sessions.get(sessionID) }, data: { sessionID, ...data } };
      for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`);
    },
  };
}

async function fixture(t, { matrixOverrides } = {}) {
  const root = mkdtempSync('/tmp/opencode/matrix-gateway-e2e-');
  const cleanups = [() => rmSync(root, { recursive: true, force: true })];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Matrix fixture cleanup failed');
  });
  let config;
  const matrix = await mockContinuwuity(cleanups, () => config);
  initMatrixConfig({ stateDir: root, homeserverUrl: matrix.origin, serverName, ownerMxid, appservicePort: 0 });
  if (matrixOverrides) {
    const configPath = join(root, 'matrix.json');
    const merged = { ...JSON.parse(readFileSync(configPath, 'utf8')), ...matrixOverrides };
    writeFileSync(configPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  }
  config = loadMatrixConfig(join(root, 'matrix.json'));
  const storeFile = join(root, 'relay.sqlite'), stateFile = join(root, 'matrix-state.json');
  const backend = await startBackend({ database: storeFile, ageOutIntervalMs: 0 });
  cleanups.push(() => backend.close());
  const { store, streamHub, matrixGateway } = backend;
  await matrixGateway.ready;
  const joined = bootstrapNode(store, owner, { key: 'join', id: node.id, name: 'Fixture node', mode: 'roots', roots: [root] });
  const connection = { url: backend.origin, token: joined.nodeToken };
  const api = nativeBackendClient(connection);
  const journal = new NodeJournal(join(root, 'node.sqlite'), { nodeId: node.id, instanceId: store.instance });
  cleanups.push(() => journal.close());
  const sessions = new Map(), bindings = new Map(), historicalBindings = new Map();
  const openCode = await mockOpenCode(cleanups, sessions);
  const client = new NodeStreamClient({ nodeId: node.id, backend: connection, api, bindings, historicalBindings,
    isAgentRemote: id => journal.entity('agent', id)?.remote === true, getAgentRevision: id => journal.entity('agent', id)?.revision,
    busyCheckMs: 15, busyTimeoutMs: 30_000 });
  cleanups.push(() => client.close());
  const sdk = OpenCode.make({ baseUrl: openCode.origin });
  let index = 0;
  const command = (action, payload, actor = owner) => store.command(actor, { key: `fixture-${++index}`, action, payload });
  const enrol = (id, remote) => {
    const directory = join(root, id);
    mkdirSync(directory);
    return command('agent.enrol', { id, name: id, directory, nodeId: node.id, remote });
  };
  const refresh = async () => {
    await journal.poll(api);
    // Supply the receiver bindings normally maintained by node-cli. The real
    // node stream transport, availability, FIFO and OpenCode SDK are unmodified.
    for (const id of ['smithers', 'lisa', 'skinner']) {
      const agent = journal.entity('agent', id);
      if (!agent?.conversationId || bindings.get(id)?.id === agent.bindingId) continue;
      const identity = { sessionId: agent.conversationId, directory: agent.directory, projectId: 'fixture', createdAt: 1 };
      sessions.set(identity.sessionId, identity.directory);
      const binding = { id: agent.bindingId, agentId: id, identity, native: new NativeOpenCodeV2(sdk, identity), streamEndpointKey: openCode.origin };
      bindings.set(id, binding);
      historicalBindings.set(binding.id, binding);
    }
    client.syncBindings();
  };
  const bind = (id, sessionId = `ses_${id}`) => {
    const agent = store.get('agent', id);
    return command('agent.attach', { id, directory: agent.directory, conversationId: sessionId,
      bindingId: `bind-${sessionId}`, expectedBindingRevision: agent.bindingRevision });
  };
  const event = (roomId, type, content, fields = {}) => ({ room_id: roomId, type, content, sender: ownerMxid, event_id: `$owner-${++index}`, ...fields });
  const message = (roomId, body, extra) => event(roomId, 'm.room.message', { msgtype: 'm.text', body, ...extra });
  const txn = async (...events) => {
    const response = await fetch(`${matrixGateway.url}/_matrix/app/v1/transactions/test-${++index}`, {
      method: 'PUT', headers: { Authorization: `Bearer ${config.hsToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }), signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {});
  };
  const output = (roomId, body) => until(() => matrix.messages.find(item => item.roomId === roomId && item.content.body === body), body);
  const prompt = i => until(() => openCode.prompts[i], `OpenCode prompt ${i + 1}`);
  const framesFor = reply => matrix.messages.filter(item => frame(item)?.turn_id === frame(reply).turn_id);
  const startTurn = input => {
    const { sessionID } = input, assistantMessageID = `msg_fixture_${++index}`;
    openCode.emit(sessionID, 'session.inbox.delivered', { inboxID: input.id });
    openCode.emit(sessionID, 'session.step.started', { assistantMessageID, model: { id: 'fixture-model' } });
    return (type, data) => openCode.emit(sessionID, type, { assistantMessageID, ...data });
  };
  const turn = async (input, body, roomId) => {
    const emit = startTurn(input);
    emit('session.text.delta', { ordinal: 0, delta: body });
    emit('session.step.ended', { finish: 'stop', cost: 0.001, tokens: { input: 5, output: 3 } });
    return output(roomId, body);
  };
  // Schema 2 stores events in changes and command receipts in receipts.
  const rows = () => ({ events: store.db.prepare('SELECT count(*) AS count FROM changes').get().count,
    commands: store.db.prepare('SELECT count(*) AS count FROM receipts').get().count });
  const routing = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  return { matrix, openCode, store, streamHub, api, stateFile, command, enrol, refresh, bind, event, message, txn,
    output, prompt, framesFor, startTurn, turn, rows, routing };
}

test('Matrix gateway: real Backend and NodeStreamClient with loopback Matrix and OpenCode', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const { matrix, openCode, store, command, enrol, bind, refresh, txn, event, message, output, prompt, turn } = f;
  let dm;

  await t.test('1. Opt-in enrolment and explicit enable provision private unencrypted DMs', async () => {
    enrol('smithers', true);
    const lisa = enrol('lisa', false);
    enrol('skinner', true);
    for (const id of ['smithers', 'lisa', 'skinner']) bind(id);
    await until(() => matrix.messages.some(item => item.user === mxid('smithers') && item.content.body.startsWith('Hey Quintin')), 'Smithers greeting');
    assert.ok(!matrix.users.has(mxid('lisa')), 'local-only enrolment has no Matrix identity');
    command('agent.remote', { id: lisa.id, expectedRevision: store.get('agent', lisa.id).revision, enabled: true });
    for (const id of ['smithers', 'lisa', 'skinner']) {
      const greeting = await until(() => matrix.messages.find(item => item.user === mxid(id) && item.content.body.startsWith('Hey Quintin')), `${id} greeting`);
      const room = matrix.rooms.find(item => item.roomId === greeting.roomId);
      assert.ok(matrix.users.has(mxid(id)));
      assert.equal(room.user, mxid(id));
      assert.equal(room.body.visibility, 'private');
      assert.equal(room.body.is_direct, true);
      assert.deepEqual(room.body.invite, [ownerMxid]);
      assert.ok(!room.body.initial_state?.some(state => state.type === 'm.room.encryption'));
      assert.equal(greeting.content.msgtype, 'm.text');
    }
    dm = matrix.dm('smithers');
    assert.equal(statSync(f.stateFile).mode & 0o777, 0o600);
    assert.equal(f.routing().agents.smithers.dmRoomId, dm);
    await refresh();
    await until(() => openCode.streams.size === 1 && f.streamHub.isNodeConnected(node.id), 'OpenCode and backend SSE');
  });

  await t.test('2. DM FIFO streams text and tools flat without commentary, usage, turn stops or SQLite writes', async () => {
    const before = f.rows();
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2);
    openCode.busy.add('ses_smithers');
    const checks = openCode.activeChecks();
    await txn(message(dm, 'First private wake'), message(dm, 'Second private wake'));
    await until(() => openCode.activeChecks() >= checks + 2, 'busy FIFO head checked repeatedly');
    assert.deepEqual(openCode.prompts, []);
    openCode.busy.clear();
    const first = await prompt(0), second = await prompt(1);
    assert.deepEqual(openCode.prompts.map(({ sessionID, text, delivery, metadata }) => [sessionID, text, delivery, metadata.matrixRoomId]),
      [['ses_smithers', 'First private wake', 'queue', dm], ['ses_smithers', 'Second private wake', 'queue', dm]]);

    const emit = f.startTurn(first);
    emit('session.reasoning.started', { ordinal: 0 });
    emit('session.reasoning.delta', { ordinal: 0, delta: 'Private reasoning' });
    emit('session.reasoning.ended', { ordinal: 0 });
    emit('session.text.delta', { ordinal: 0, delta: '**Streaming private text**' });
    const delta = await output(dm, '**Streaming private text**');
    assert.equal(delta.content.msgtype, 'm.text');
    assert.equal(delta.content.format, 'org.matrix.custom.html');
    assert.equal(delta.content.formatted_body, '<p><strong>Streaming private text</strong></p>');
    assert.equal(relation(delta), undefined);
    assert.equal(delta.user, mxid('smithers'));
    emit('session.text.delta', { ordinal: 0, delta: '\n```ts\n<&' });
    const deltaEdit = await output(dm, '* **Streaming private text**\n```ts\n<&');
    assert.equal(relation(deltaEdit).event_id, delta.eventId);
    assert.equal(deltaEdit.content.msgtype, 'm.text');
    assert.equal(deltaEdit.content.format, 'org.matrix.custom.html');
    assert.equal(deltaEdit.content.formatted_body, '<p><strong>Streaming private text</strong></p><pre><code class="language-ts">&lt;&amp;</code></pre>');
    const diff = '--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-old\n+new';
    const toolId = 'tool_edit';
    emit('session.reasoning.ended', { ordinal: 1, text: 'More private reasoning' });
    emit('session.tool.input.started', { id: toolId, name: 'edit' });
    emit('session.tool.called', { id: toolId, input: { filePath: 'example.txt' } });
    emit('session.tool.success', { id: toolId, content: [{ type: 'text', text: diff }] });
    emit('session.step.ended', { finish: 'stop', cost: 0.0012346, tokens: { input: 37, output: 12 } });
    // The second reply uses the same outbound queue, so the first step has finished by then.
    const reply = await turn(second, 'Second private reply', dm);
    assert.equal(matrix.messages.some(item => item.roomId === dm && frame(item)?.kind === 'commentary'), false);
    const items = f.framesFor(delta);
    const originals = items.filter(item => !isEdit(item));
    assert.deepEqual(originals.map(item => [frame(item).seq, frame(item).kind]),
      [[1, 'message.delta'], [2, 'tool.call']]);
    assert.deepEqual(frame(originals[0]).agent, { name: 'smithers', model: 'fixture-model', version: '0.1.0' });
    assert.ok(!('agent' in frame(originals[1])));
    assert.ok(originals.every(item => item.roomId === dm && relation(item) === undefined && frame(item).session_id === 'ses_smithers'));
    const edits = items.filter(isEdit);
    assert.deepEqual(edits.map(item => frame(item).kind), ['message.delta', 'tool.result']);
    const toolEdit = edits[1];
    assert.equal(relation(toolEdit).event_id, originals[1].eventId);
    assert.equal(frame(toolEdit).tool.mime, 'text/x-diff');
    assert.equal(frame(toolEdit).tool.body, diff);
    for (const card of [originals[1].content, toolEdit.content, toolEdit.content['m.new_content']]) {
      assert.equal(card.msgtype, 'm.notice');
      assert.doesNotMatch(card.body, /[\r\n]|<details>/);
      assert.ok(!('format' in card) && !('formatted_body' in card));
    }
    for (const item of edits) {
      const original = originals.find(candidate => candidate.eventId === relation(item).event_id);
      assert.equal(frame(item).seq, frame(original).seq);
      const { msgtype, body, format, formatted_body } = item.content;
      assert.deepEqual(item.content['m.new_content'], { msgtype, body: body.slice(2), [contentKey]: frame(item),
        ...(format ? { format, formatted_body } : {}) });
    }
    assert.equal(relation(reply), undefined);
    assert.deepEqual(f.routing().agents.smithers.threadRoots, {});
    assert.deepEqual(f.rows(), before, 'no new events or commands for either streamed turn');
    const routing = JSON.stringify(f.routing());
    for (const body of ['First private wake', 'Streaming private text', 'Second private reply', 'example.txt']) assert.ok(!routing.includes(body));
  });

  await t.test('an explicitly threaded DM prompt receives its reply in that thread', async () => {
    const next = openCode.prompts.length;
    const root = await output(dm, 'Second private reply');
    await txn(message(dm, 'Threaded private wake', thread(root.eventId)));
    const reply = await turn(await prompt(next), 'Threaded private reply', dm);
    assert.equal(relation(reply).rel_type, 'm.thread');
    assert.equal(relation(reply).event_id, root.eventId);
    assert.deepEqual(f.routing().agents.smithers.threadRoots, {});
  });

  await t.test('oversized OpenCode tool output still edits the running card to ok', async () => {
    const nextPrompt = openCode.prompts.length;
    await txn(message(dm, 'Large tool output'));
    const emit = f.startTurn(await prompt(nextPrompt));
    const id = 'tool_large_diff';
    emit('session.tool.input.started', { id, name: 'edit' });
    emit('session.tool.called', { id, input: { filePath: 'large.txt' } });
    const card = await until(() => matrix.messages.find(item => frame(item)?.kind === 'tool.call' && frame(item).tool.args?.filePath === 'large.txt'), 'running large tool');
    assert.equal(frame(card).tool.status, 'running');
    emit('session.tool.success', { id, content: [{ type: 'text', text: '--- a/large.txt\n+++ b/large.txt\n@@ -1 +1 @@\n' + '+'.repeat(300 * 1024) }] });
    emit('session.step.ended', { finish: 'stop' });
    const edit = await until(() => matrix.messages.find(item => frame(item)?.kind === 'tool.result' && relation(item).event_id === card.eventId), 'oversized tool result');
    assert.equal(frame(edit).tool.status, 'ok');
    assert.equal(frame(edit).tool.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(edit.content)) <= 56_000);
  });

  await t.test('3. Owner approval reaction reaches OpenCode and edits the same card', async () => {
    const before = f.rows();
    openCode.emit('ses_smithers', 'permission.asked', { id: 'perm_fixture', action: 'shell', message: 'Approve fixture command?' });
    const card = await until(() => matrix.messages.find(item => frame(item)?.kind === 'approval.request'), 'approval card');
    assert.equal(card.roomId, dm);
    assert.equal(relation(card), undefined);
    assert.deepEqual(frame(card).approval.reactions, { '✅': 'approve', '❌': 'deny', '♾️': 'always' });
    const react = () => event(dm, 'm.reaction', { 'm.relates_to': { rel_type: 'm.annotation', event_id: card.eventId, key: '✅' } });
    openCode.rejectPermission(true);
    await txn(react(), message(dm, '/stop'));
    await until(() => matrix.messages.find(item => item.content.body.includes('[stopped queued messages]')), 'failed reply handled');
    assert.equal(openCode.replies.length, 1);
    assert.equal(matrix.messages.some(item => frame(item)?.kind === 'approval.resolved'), false);
    openCode.rejectPermission(false);
    await txn(react());
    await until(() => openCode.replies.length === 2, 'OpenCode permission retry');
    assert.deepEqual(openCode.replies, Array.from({ length: 2 }, () => ({ sessionID: 'ses_smithers', requestID: 'perm_fixture', decision: 'once' })));
    const edit = await until(() => matrix.messages.find(item => frame(item)?.kind === 'approval.resolved'), 'resolved edit');
    assert.deepEqual(relation(edit), { rel_type: 'm.replace', event_id: card.eventId });
    assert.equal(edit.roomId, dm);
    assert.equal(frame(edit).seq, frame(card).seq);
    assert.deepEqual(frame(edit).approval, { id: 'perm_fixture', kind: 'shell', choice: 'approve', by: ownerMxid });
    assert.deepEqual(edit.content['m.new_content'][contentKey], frame(edit));
    assert.deepEqual(f.rows(), before, 'permission events and reactions stay ephemeral');
  });

  await t.test('4. Inbox owner messages, direct and forwarded questions, mute and unmute', async () => {
    const inbox = matrix.rooms.find(room => room.body.room_alias_name === 'inbox');
    assert.equal(inbox.user, mxid('inbox'));
    assert.deepEqual(inbox.body.invite, [ownerMxid]);
    const roomId = inbox.roomId;
    const agent = store.get('agent', 'smithers');
    const notify = (id, body) => {
      command('owner_message.send', { id, body, subject: 'Fixture alert', senderAgentId: agent.id,
        sourceConversationId: agent.conversationId, sourceBindingRevision: agent.bindingRevision }, node);
      return output(roomId, `Fixture alert · smithers\n\n${body}`);
    };
    const alert = await notify('normal-alert', '# Heading\n\n**bold**\n\n- first\n- second');
    assert.equal(alert.content.msgtype, 'm.text');
    assert.equal(alert.content.format, 'org.matrix.custom.html');
    assert.equal(alert.content.formatted_body, '<p>Fixture alert · smithers</p><h1>Heading</h1><p><strong>bold</strong></p><ul><li>first</li><li>second</li></ul>');
    const ask = (id, text, originAgentId) => {
      const task = command('task.create', { id: `task-${id}`, title: 'Fixture task' });
      const run = command('execution.request', { id: `execution-${id}`, taskId: task.id, taskRevision: task.revision,
        targetAgentId: agent.id, instructions: 'Ask a fixture question', ...(originAgentId ? { originAgentId } : {}) });
      const admitted = command('execution.admit', { id: run.id, expectedRevision: run.revision, bindingId: agent.bindingId, runId: `run-${id}` }, node);
      return command('question.ask', { id, executionId: admitted.id, expectedRevision: admitted.revision, prompt: text }, node);
    };
    const answer = async (q, body) => {
      const card = await output(roomId, q.prompt);
      assert.equal(card.content.format, 'org.matrix.custom.html');
      assert.match(card.content.formatted_body, /<strong>/);
      await txn(message(roomId, body, thread(card.eventId)));
      const item = await until(() => matrix.messages.find(item => item.roomId === roomId && item.content.body === '✓ Answered' &&
        relation(item)?.event_id === card.eventId), `question ${q.id} acknowledged`);
      assert.equal(relation(item).rel_type, 'm.thread');
      const answered = store.get('question', q.id);
      assert.equal(answered.status, 'answered');
      assert.deepEqual([answered.answer.body, answered.answer.author], [body, owner]);
      assert.equal(store.get('execution', q.executionId).state, 'continuation_ready');
    };
    const direct = ask('owner-question', 'Which **region**?');
    assert.deepEqual(direct.addressedTo, owner);
    await answer(direct, 'South Africa North');
    const peer = ask('peer-question', 'Who owns the **follow-up**?', 'lisa');
    assert.deepEqual(peer.addressedTo, { type: 'agent', id: 'lisa' });
    await txn(message(roomId, '/mute'));
    assert.equal((await output(roomId, '[inbox muted]')).content.msgtype, 'm.notice');
    assert.ok(!matrix.messages.some(item => item.content.body === peer.prompt), 'unforwarded peer questions do not reach the owner');
    const forwarded = command('question.forward', { id: peer.id, expectedRevision: peer.revision, agentId: 'lisa', reason: 'Needs owner' }, node);
    assert.deepEqual(forwarded.addressedTo, owner);
    await answer(forwarded, 'Quintin');
    assert.equal((await notify('muted-alert', 'Muted')).content.msgtype, 'm.notice');
    await txn(message(roomId, '/unmute'));
    assert.equal((await output(roomId, '[inbox unmuted]')).content.msgtype, 'm.text');
    assert.equal((await notify('restored-alert', 'Restored')).content.msgtype, 'm.text');
  });

  await t.test('5. Shared room auto-joins three agents, caps hops and cancels queued wakes', async () => {
    const before = f.rows();
    const roomId = `!shared:${serverName}`, groupRoot = '$group-root';
    const ids = ['smithers', 'lisa', 'skinner'];
    const start = openCode.prompts.length;
    matrix.recent.push(event(roomId, 'm.room.message', { msgtype: 'm.text', body: 'Newest context' }, { sender: mxid('skinner') }),
      message(roomId, 'Oldest context'));
    await txn(...ids.map(id => event(roomId, 'm.room.member', { membership: 'invite' }, { state_key: mxid(id) })),
      message(roomId, 'Default wake', thread(groupRoot)));
    const plain = await prompt(start);
    assert.equal(plain.sessionID, 'ses_smithers');
    assert.deepEqual(matrix.joins, ids.map(id => ({ user: mxid(id), roomId })));
    const plainReply = await turn(plain, 'Smithers default reply', roomId);
    assert.equal(relation(plainReply).event_id, groupRoot);

    await txn(message(roomId, `Over to ${mxid('lisa')}`, thread(groupRoot)));
    let current = await prompt(start + 1);
    assert.equal(current.sessionID, 'ses_lisa', 'the plain wake did not prompt either other agent');
    assert.equal(current.text, `Recent room context:\n${ownerMxid}: Oldest context\n${mxid('skinner')}: Newest context\n\nMessage from ${ownerMxid}:\nOver to ${mxid('lisa')}`);
    assert.deepEqual(matrix.historyReads.at(-1), { roomId, user: mxid('lisa'), query: { dir: 'b', limit: '20', user_id: mxid('lisa') } });
    const hops = ['skinner', 'smithers', 'lisa', 'skinner'];
    for (const [index, target] of hops.entries()) {
      const reply = await turn(current, `Hop ${index + 1}: @${target}`, roomId);
      assert.equal(relation(reply).event_id, groupRoot);
      current = await prompt(start + 2 + index);
      assert.equal(current.sessionID, `ses_${target}`);
      assert.match(current.text, new RegExp(`Hop ${index + 1}: @${target}$`));
    }
    await turn(current, 'Attempt a fifth hop to @lisa', roomId);
    const cap = await output(roomId, '[turn cap reached — @mention an agent to continue]');
    assert.equal(relation(cap).event_id, groupRoot);
    assert.equal(cap.content.msgtype, 'm.notice');
    assert.deepEqual(matrix.messages.filter(item => item.roomId === roomId && frame(item)).map(item => [frame(item).seq, frame(item).kind]),
      Array.from({ length: 6 }, () => [1, 'message.delta']));

    // Hold both real availability HTTP probes open. /stop must abort them
    // before either queued hop can be submitted to OpenCode.
    await txn(message(roomId, '@lisa start a new chain', thread(groupRoot)));
    const fresh = await prompt(start + 6);
    assert.match(fresh.text, /@lisa start a new chain$/, 'the capped fifth hop was not submitted');
    openCode.holdProbes(true);
    await turn(fresh, 'Queued hand-off to @smithers and @skinner', roomId);
    await until(() => openCode.heldProbes.length === 2, 'both queued hop probes are in flight');
    await txn(message(roomId, '/stop', thread(groupRoot)));
    await output(roomId, '[stopped]');
    await until(() => openCode.heldProbes.every(probe => probe.aborted), 'stop aborts both probes without a homeserver or native reply');
    assert.equal(openCode.prompts.length, start + 7);
    openCode.holdProbes(false);
    await txn(message(roomId, '@smithers and @skinner continue after stop', thread(groupRoot)));
    await prompt(start + 8);
    const afterStop = openCode.prompts.slice(start + 7);
    assert.deepEqual(afterStop.map(input => input.sessionID).sort(), ['ses_skinner', 'ses_smithers']);
    assert.ok(afterStop.every(input => input.text.endsWith('@smithers and @skinner continue after stop')));
    for (const input of afterStop) {
      const reply = await turn(input, `Fresh reply from ${input.sessionID}`, roomId);
      assert.equal(relation(reply).event_id, groupRoot);
    }
    assert.deepEqual(f.rows(), before, 'group turns, context, hops and stop remain ephemeral');
  });

  await t.test('6. Session rebind streams the new OpenCode session flat in the same DM', async () => {
    bind('smithers', 'ses_rebound');
    await refresh();
    const before = f.rows();
    const next = openCode.prompts.length;
    await txn(message(dm, 'Wake after rebinding'));
    const input = await prompt(next);
    assert.equal(input.sessionID, 'ses_rebound');
    assert.equal(input.metadata.matrixRoomId, dm);
    openCode.emit('ses_rebound', 'session.renamed', { title: 'Rebound OpenCode chat' });
    const reply = await turn(input, 'Rebound session reply', dm);
    assert.equal(frame(reply).session_id, 'ses_rebound');
    assert.equal(relation(reply), undefined);
    assert.ok(!matrix.messages.some(item => item.roomId === dm && item.content.body === 'Rebound OpenCode chat'));
    assert.deepEqual(f.routing().agents.smithers.threadRoots, {});
    assert.equal(f.routing().agents.smithers.dmRoomId, dm);
    assert.deepEqual(f.rows(), before, 'the rebound turn also stays ephemeral');
  });

  await t.test('7. Rename updates the Matrix display name without replacing the DM', async () => {
    command('agent.rename', { id: 'smithers', expectedNameRevision: 0, name: 'Waylon Smithers' });
    await until(() => f.routing().agents.smithers.displayName === 'Waylon Smithers', 'renamed Matrix identity saved');
    assert.deepEqual(matrix.profiles.filter(item => item.user === mxid('smithers')).map(item => item.displayname), ['smithers', 'Waylon Smithers']);
    assert.deepEqual(matrix.rooms.filter(room => room.user === mxid('smithers')).map(room => room.roomId), [dm]);
    assert.equal(f.routing().agents.smithers.mxid, mxid('smithers'));
    assert.equal(f.routing().agents.smithers.dmRoomId, dm);
  });

  await t.test('8. Leaving the DM disables V2 streaming and re-enabling re-invites into the same DM', async () => {
    const id = 'smithers', sessionId = 'ses_rebound', sharedRoom = `!shared:${serverName}`;
    const nextPrompt = openCode.prompts.length;
    const changeEvents = [];
    const unsubscribe = store.addEventListener(({ type, data }) => { if (type === 'agent.remote') changeEvents.push(data); });
    const postV2 = () => f.api('POST', `/v1/nodes/${node.id}/stream`, { agentId: id, sessionId,
      events: [{ type: 'session.text.ended', data: { sessionID: sessionId, assistantMessageID: 'msg_disabled', ordinal: 0, text: 'Do not stream' } }] });
    const probeCount = openCode.heldProbes.length;
    openCode.holdProbes(true);
    try {
      await txn(message(dm, 'Queued when the owner leaves'));
      const probe = await until(() => openCode.heldProbes[probeCount], 'DM availability probe');
      await txn(event(dm, 'm.room.member', { membership: 'leave' }, { state_key: ownerMxid }));
      await until(() => changeEvents.some(agent => agent.id === id && agent.remote === false), 'agent.remote committed');
      assert.equal(store.get('agent', id).remote, false);
      // No journal refresh yet: only agent.stop over the live node stream can cancel this probe.
      await until(() => probe.aborted, 'agent.stop delivered to the node');
      assert.equal(openCode.prompts.length, nextPrompt);
      await assert.rejects(postV2(), { status: 403, code: 'remote_disabled' });
      await until(() => matrix.leaves.length, 'agent leaves the shared room');
      assert.deepEqual(matrix.leaves, [{ roomId: sharedRoom, user: mxid(id) }]);
      assert.deepEqual(f.routing().rooms[sharedRoom].agents, ['lisa', 'skinner']);
      assert.equal(f.routing().agents[id].dmRoomId, dm);
    } finally {
      openCode.holdProbes(false);
      unsubscribe();
    }

    command('agent.remote', { id, enabled: true });
    await until(() => matrix.invites.length, 'owner re-invited');
    assert.deepEqual(matrix.invites, [{ roomId: dm, user: mxid(id), body: { user_id: ownerMxid } }]);
    assert.deepEqual(matrix.rooms.filter(room => room.user === mxid(id)).map(room => room.roomId), [dm]);
    await refresh();
    await txn(message(dm, 'Wake after re-invite'));
    await turn(await prompt(nextPrompt), 'Same DM after re-invite', dm);

    await txn(message(dm, '/disconnect'));
    const notice = await output(dm, '[disconnected from Matrix]');
    assert.equal(notice.content.msgtype, 'm.notice');
    assert.equal(notice.user, mxid(id));
    assert.equal(store.get('agent', id).remote, false);
    await assert.rejects(postV2(), { status: 403, code: 'remote_disabled' });
    assert.equal(openCode.prompts.length, nextPrompt + 1, '/disconnect is not forwarded as a prompt');
  });
});

test('Matrix gateway voice notes E2E: real Backend, NodeStreamClient, loopback OpenCode, mock Continuwuity and vox/style', { timeout: 60_000 }, async t => {
  const voiceCleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of voiceCleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Voice mock cleanup failed');
  });
  const sttCalls = [], ttsCalls = [], styleCalls = [];
  const ttsPayload = Buffer.from('OggS-e2e-lisa-voice-reply');
  const voxOrigin = await listen(voiceCleanups, async (req, res) => {
    const raw = await readRaw(req);
    if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
      sttCalls.push({ headers: req.headers, body: raw });
      return json(res, { text: 'Check the build and report back', language: 'en', duration_s: 2.1 });
    }
    if (req.method === 'POST' && req.url === '/v1/audio/speech') {
      const body = JSON.parse(raw.toString('utf8'));
      ttsCalls.push({ headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'audio/ogg', 'X-Vox-Audio-Duration-S': '3.4' }).end(ttsPayload);
      return;
    }
    assert.fail(`Unexpected vox request: ${req.method} ${req.url}`);
  });
  const styleOrigin = await listen(voiceCleanups, async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    const body = await readJson(req);
    styleCalls.push({ headers: req.headers, body });
    return json(res, {
      choices: [{ message: { content: 'Good news, the build compiled cleanly and every single integration test passed.' } }],
    });
  });

  const f = await fixture(t, {
    matrixOverrides: {
      vox: {
        enabled: true,
        baseUrl: voxOrigin,
        style: { baseUrl: `${styleOrigin}/v1` },
      },
    },
  });
  const { matrix, openCode, store, enrol, bind, refresh, txn, event, message, output, prompt, startTurn, turn } = f;

  enrol('lisa', true);
  bind('lisa');
  const greeting = await until(() => matrix.messages.find(item => item.user === mxid('lisa') && item.content.body.startsWith('Hey Quintin')), 'Lisa greeting');
  const dm = greeting.roomId;
  await refresh();
  await until(() => openCode.streams.size === 1 && f.streamHub.isNodeConnected(node.id), 'OpenCode and backend SSE');

  const before = f.rows();
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2);

  // Real DM voice note round-trip: m.audio -> authenticated download -> STT -> OpenCode V2 multi-step -> m.text + styled m.audio.
  const inboundMxc = `mxc://${serverName}/voice-in-1`;
  const inboundBytes = Buffer.from('OggS-owner-voice-note');
  matrix.media.set(inboundMxc, { buffer: inboundBytes, contentType: 'audio/ogg; codecs=opus' });

  await txn(event(dm, 'm.room.message', {
    msgtype: 'm.audio',
    body: 'Voice message',
    url: inboundMxc,
    info: { mimetype: 'audio/ogg', size: inboundBytes.length },
  }));

  const voicePrompt = await prompt(0);
  assert.equal(voicePrompt.sessionID, 'ses_lisa');
  assert.equal(voicePrompt.text, 'Check the build and report back');
  assert.equal(voicePrompt.metadata.matrixRoomId, dm);

  const transcriptNotice = await output(dm, '🎙️ Check the build and report back');
  assert.equal(transcriptNotice.content.msgtype, 'm.notice');
  assert.equal(sttCalls.length, 1);

  const emitStep1 = startTurn(voicePrompt);
  emitStep1('session.text.delta', { ordinal: 0, delta: 'Step 1: build compiled cleanly.' });
  emitStep1('session.step.ended', { finish: 'tool-calls', cost: 0.001, tokens: { input: 10, output: 6 } });
  await output(dm, 'Step 1: build compiled cleanly.');

  const step2MessageID = 'msg_fixture_step2';
  openCode.emit('ses_lisa', 'session.step.started', { assistantMessageID: step2MessageID, model: { id: 'fixture-model' } });
  openCode.emit('ses_lisa', 'session.text.delta', { assistantMessageID: step2MessageID, ordinal: 0, delta: 'Step 2: all 42 tests passed.' });
  openCode.emit('ses_lisa', 'session.step.ended', { assistantMessageID: step2MessageID, finish: 'stop', cost: 0.001, tokens: { input: 12, output: 8 } });
  await output(dm, 'Step 2: all 42 tests passed.');

  const voiceReply = await until(() => matrix.messages.find(item => item.roomId === dm && item.content.msgtype === 'm.audio'), 'outbound MSC3245 m.audio reply');
  assert.equal(styleCalls.length, 1);
  assert.match(styleCalls[0].body.messages[0].content, /Lisa Simpson/);
  assert.equal(styleCalls[0].body.messages[1].content, 'Step 1: build compiled cleanly.\n\nStep 2: all 42 tests passed.');
  assert.equal(ttsCalls.length, 1);
  assert.deepEqual(ttsCalls[0].body, {
    input: 'Good news, the build compiled cleanly and every single integration test passed.',
    voice: 'lisa',
    response_format: 'ogg',
  });
  assert.equal('model' in ttsCalls[0].body, false);
  assert.equal('emotion' in ttsCalls[0].body, false);
  assert.equal(matrix.uploaded.length, 1);
  assert.deepEqual(matrix.uploaded[0].buffer, ttsPayload);
  assert.deepEqual(voiceReply.content, {
    msgtype: 'm.audio',
    body: 'Voice message',
    url: matrix.uploaded[0].mxcUrl,
    info: { mimetype: 'audio/ogg', size: ttsPayload.length, duration: 3400 },
    'org.matrix.msc1767.audio': { duration: 3400 },
    'org.matrix.msc3245.voice': {},
  });

  // Plain text prompt triggers zero additional voice calls.
  await txn(message(dm, 'Text-only follow-up'));
  const textPrompt = await prompt(1);
  assert.equal(textPrompt.text, 'Text-only follow-up');
  await turn(textPrompt, 'Text-only reply', dm);
  await delay(40);
  assert.equal(sttCalls.length, 1);
  assert.equal(styleCalls.length, 1);
  assert.equal(ttsCalls.length, 1);
  assert.equal(matrix.uploaded.length, 1);
  assert.equal(matrix.messages.filter(item => item.content.msgtype === 'm.audio').length, 1);

  // Zero SQLite writes/schema changes and zero transcript leakage into matrix-state.json.
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.deepEqual(f.rows(), before, 'voice note and text turns stay ephemeral with zero SQLite writes');
  const routing = JSON.stringify(f.routing());
  for (const leak of ['Check the build and report back', 'Step 1: build compiled cleanly.', 'all 42 tests passed']) {
    assert.equal(routing.includes(leak), false);
  }
});
