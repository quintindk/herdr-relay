import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, on } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { BackendStore } from '../src/backend-store.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { MatrixClient } from '../src/matrix-client.mjs';
import { initMatrixConfig, loadMatrixConfig, renderRegistrationYaml } from '../src/matrix-config.mjs';
import { startMatrixGateway } from '../src/matrix-gateway.mjs';
import { CONTENT_KEY } from '../src/matrix-protocol.mjs';
import { MatrixState } from '../src/matrix-state.mjs';
import { NodeStreamHub } from '../src/node-stream.mjs';
import { NodeStreamClient } from '../src/node-stream-client.mjs';

const serverName = 'matrix.test';
const mxid = name => `@${name}:${serverName}`;
const ownerMxid = mxid('quintin');
const owner = { type: 'user', id: 'owner' }, node = { type: 'node', id: 'node' };
const configInput = homeserverUrl => ({ enabled: true, homeserverUrl, serverName, ownerMxid, appservicePort: 0,
  asToken: 'fixture-as-token', hsToken: 'fixture-hs-token' });

function temp(t) {
  const dir = mkdtempSync(join(existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir(), 'matrix-gateway-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(read, label = 'expected Matrix side effect', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = read();
    if (result) return result;
    assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
    await delay(5);
  }
}

const bootAddress = '192.0.2.34';
function simulateAppserviceBind(t, fail) {
  const listen = Server.prototype.listen;
  let attempts = 0;
  t.mock.method(Server.prototype, 'listen', function (port, host, ...args) {
    if (host !== bootAddress) return listen.call(this, port, host, ...args);
    const code = fail(++attempts);
    if (!code) return listen.call(this, port, '127.0.0.1', ...args);
    process.nextTick(() => this.emit('error', Object.assign(new Error('Fixture bind failed'), { code })));
    return this;
  });
  return () => attempts;
}

test('backend serves before a missing appservice address appears, then starts normal Matrix reconciliation', async t => {
  const config = configInput(null), hs = await homeserver(t, config);
  const attempts = simulateAppserviceBind(t, attempt => attempt === 1 && 'EADDRNOTAVAIL');
  const backend = await startBackend({ database: ':memory:', matrixConfig: { ...config, homeserverUrl: hs.url, appserviceBind: bootAddress } });
  t.after(() => backend.close());
  assert.equal(backend.matrixGateway.url, null);
  assert.equal(attempts(), 1);
  const token = backend.store.bootstrap().token;
  const info = await fetch(`${backend.origin}/v1/info`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(info.status, 200);
  assert.equal((await info.json()).protocol, 'relay/0.2');
  assert.equal(hs.rooms.length, 0, 'Matrix reconciliation must wait for the listener');
  await backend.matrixGateway.ready;
  assert.equal(attempts(), 2);
  assert.ok(hs.rooms.length > 0);
  const response = await fetch(`${backend.matrixGateway.url}/_matrix/app/v1/transactions/recovered`, {
    method: 'PUT', headers: { Authorization: `Bearer ${config.hsToken}` }, body: JSON.stringify({ events: [] }),
  });
  assert.equal(response.status, 200);
});

test('backend close cancels a pending appservice bind retry and settles readiness', async t => {
  const attempts = simulateAppserviceBind(t, () => 'EADDRNOTAVAIL');
  const backend = await startBackend({ database: ':memory:', matrixConfig: { ...configInput('http://127.0.0.1:1'), appserviceBind: bootAddress } });
  assert.equal(backend.matrixGateway.url, null);
  await backend.close();
  await backend.matrixGateway.ready;
  await delay(1100);
  assert.equal(attempts(), 1);
});

for (const code of ['EADDRINUSE', 'EACCES']) test(`Matrix startup fails immediately on ${code}`, async t => {
  const attempts = simulateAppserviceBind(t, () => code);
  await assert.rejects(startBackend({ database: ':memory:', matrixConfig: { ...configInput('http://127.0.0.1:1'), appserviceBind: bootAddress } }), { code });
  assert.equal(attempts(), 1);
});

async function homeserver(t, config) {
  const calls = [], sent = [], rooms = [], users = new Set(), media = new Map(), uploaded = [], appliedTyping = new Map();
  const control = { recent: null, before: null, afterCreate: null, beforeSendResponse: null, invite: null, leave: null,
    inviteOnly: new Map(), upload: null, download: null, joinedMembers: null };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://matrix.test');
      const user = url.searchParams.get('user_id');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/_matrix/media/v3/upload' && req.method === 'POST') {
        calls.push({ route: url.pathname, user, body: raw, query: url.searchParams, method: req.method });
        if (req.headers.authorization !== `Bearer ${config.asToken}` || user === ownerMxid) return reply(403, { errcode: 'M_FORBIDDEN' });
        if (control.before) await control.before({ route: url.pathname, user, body: raw });
        if (control.upload) {
          const result = await control.upload({ user, filename: url.searchParams.get('filename'), contentType: req.headers['content-type'], buffer: raw });
          return reply(...result);
        }
        const mxcUrl = `mxc://${serverName}/up${uploaded.length + 1}`;
        const entry = { mxcUrl, user, filename: url.searchParams.get('filename'), contentType: req.headers['content-type'], buffer: raw };
        uploaded.push(entry);
        media.set(mxcUrl, { buffer: raw, contentType: entry.contentType || 'application/octet-stream' });
        return reply(200, { content_uri: mxcUrl });
      }
      const downloadMatch = /^\/_matrix\/client\/v1\/media\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (downloadMatch && req.method === 'GET') {
        const mxcUrl = `mxc://${decodeURIComponent(downloadMatch[1])}/${decodeURIComponent(downloadMatch[2])}`;
        calls.push({ route: url.pathname, user, body: null, query: url.searchParams, method: req.method });
        if (req.headers.authorization !== `Bearer ${config.asToken}` || user === ownerMxid) return reply(403, { errcode: 'M_FORBIDDEN' });
        if (control.before) await control.before({ route: url.pathname, user, body: null });
        if (control.download) {
          const custom = await control.download({ mxcUrl, user, res });
          if (custom === 'handled') return;
        }
        const item = media.get(mxcUrl);
        if (!item) return reply(404, { errcode: 'M_NOT_FOUND' });
        const headers = { 'Content-Type': item.contentType ?? 'audio/ogg' };
        if (item.contentLength !== undefined) headers['Content-Length'] = String(item.contentLength);
        res.writeHead(item.status ?? 200, headers).end(item.buffer);
        return;
      }
      const route = url.pathname.replace('/_matrix/client/v3', '');
      const body = raw.length ? JSON.parse(raw) : null;
      calls.push({ route, user, body, query: url.searchParams, method: req.method });
      if (req.headers.authorization !== `Bearer ${config.asToken}` || user === ownerMxid) return reply(403, { errcode: 'M_FORBIDDEN' });
      if (control.before) await control.before({ route, user, body });
      if (route === '/register') {
        if (users.has(body.username)) return reply(400, { errcode: 'M_USER_IN_USE' });
        users.add(body.username);
        return reply(200, { user_id: mxid(body.username) });
      }
      if (route === '/createRoom') {
        if (body.room_alias_name && rooms.some(room => room.body.room_alias_name === body.room_alias_name)) {
          return reply(400, { errcode: 'M_ROOM_IN_USE' });
        }
        const roomId = `!room${rooms.length + 1}:${serverName}`;
        const created = { id: roomId, user, body, joined: new Set([user, ...(body.invite ?? [])]) };
        rooms.push(created);
        if (control.afterCreate?.(created) === 'drop') return res.destroy();
        return reply(200, { room_id: roomId });
      }
      if (route.startsWith('/directory/room/')) {
        const alias = decodeURIComponent(route.slice('/directory/room/'.length));
        const existing = rooms.find(room => `#${room.body.room_alias_name}:${serverName}` === alias);
        return existing ? reply(200, { room_id: existing.id }) : reply(404, { errcode: 'M_NOT_FOUND' });
      }
      const match = /^\/rooms\/([^/]+)\/(send\/m.room.message\/[^/]+|messages|invite|leave|joined_members)$/.exec(route);
      if (match) {
        const roomId = decodeURIComponent(match[1]);
        if (match[2] === 'messages') return reply(200, { chunk: control.recent ?? [] });
        if (match[2] === 'joined_members') {
          if (control.joinedMembers) {
            const result = await control.joinedMembers({ roomId, user });
            return reply(...result);
          }
          const room = rooms.find(item => item.id === roomId);
          const members = room ? [...room.joined] : [user];
          return reply(200, { joined: Object.fromEntries(members.map(member => [member, {}])) });
        }
        if (match[2] === 'invite' || match[2] === 'leave') {
          const result = control[match[2]]?.({ roomId, user, body }) ?? [200, {}];
          if (match[2] === 'leave' && result[0] === 200) {
            control.inviteOnly.get(roomId)?.delete(user);
            rooms.find(item => item.id === roomId)?.joined.delete(user);
          }
          if (typeof result[1] === 'string') return res.writeHead(result[0], { 'Content-Type': 'text/plain' }).end(result[1]);
          return reply(...result);
        }
        const eventId = `$event${sent.length + 1}`;
        const event = { roomId, sender: user, eventId, content: body };
        sent.push(event);
        if (control.beforeSendResponse) await control.beforeSendResponse(event);
        return reply(200, { event_id: eventId });
      }
      if (route.startsWith('/join/')) {
        const roomId = decodeURIComponent(route.slice('/join/'.length)), membership = control.inviteOnly.get(roomId);
        if (membership && !['invited', 'joined'].includes(membership.get(user))) {
          return reply(403, { errcode: 'M_FORBIDDEN', error: 'An invitation is required' });
        }
        membership?.set(user, 'joined');
        rooms.find(item => item.id === roomId)?.joined.add(user);
        return reply(200, { room_id: roomId });
      }
      const typing = /^\/rooms\/([^/]+)\/typing\//.exec(route);
      if (typing) {
        appliedTyping.set(`${user}:${decodeURIComponent(typing[1])}`, body.typing);
        return reply(200, {});
      }
      if (route.startsWith('/profile/')) return reply(200, {});
      return reply(404, { errcode: 'M_NOT_FOUND' });
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const addMember = (roomId, member) => rooms.find(item => item.id === roomId)?.joined.add(member);
  const removeMember = (roomId, member) => rooms.find(item => item.id === roomId)?.joined.delete(member);
  return { url: `http://127.0.0.1:${server.address().port}`, calls, control, sent, rooms, users, media, uploaded, appliedTyping, addMember, removeMember };
}

async function fixture(t, initialAgents = [], setup = () => {}, matrixOptions) {
  const dir = temp(t), stateFile = join(dir, 'matrix-state.json');
  const config = configInput(null), hs = await homeserver(t, config);
  config.homeserverUrl = hs.url;
  const configPath = join(dir, 'matrix.json');
  if (matrixOptions) writeFileSync(configPath, JSON.stringify({ ...config, ...matrixOptions }), { mode: 0o600 });
  setup(hs.control);
  const store = new BackendStore(':memory:');
  const streamHub = new NodeStreamHub();
  const actions = [], attempts = [], nativeQueues = new Map(), transport = { connected: true, delivered: true, permissionError: null };
  streamHub.isNodeConnected = () => transport.connected;
  streamHub.sendToNode = (id, action) => {
    assert.equal(id, node.id);
    attempts.push(action);
    if (!transport.connected || !transport.delivered) return { delivered: false };
    actions.push(action);
    if (action.type === 'permission.reply') {
      streamHub.ackPermissionReply(id, { id: action.id, ok: !transport.permissionError, error: transport.permissionError });
    }
    if (action.type === 'agent.chat') {
      const { id: chatId, agentId, roomId, threadRootId } = action;
      const promptMessageID = `msg_${chatId}`;
      const queue = nativeQueues.get(agentId) ?? [];
      queue.push({ chatId, roomId, threadRoot: threadRootId ?? null, promptMessageID });
      nativeQueues.set(agentId, queue);
    } else if (action.type === 'agent.stop') {
      const queue = nativeQueues.get(action.agentId) ?? [];
      nativeQueues.set(action.agentId, action.roomId ? queue.filter(prompt => prompt.roomId !== action.roomId) : []);
    }
    return { delivered: true };
  };
  let key = 0, gateway;
  const command = (action, payload, actor = owner) => store.command(actor, { key: `fixture-${++key}`, action, payload });
  command('node.enrol', { id: node.id, name: 'Fixture node' });
  const enrol = (id, remote = true) => command('agent.enrol', { id, nodeId: node.id, name: id, directory: `/trusted/${id}`, remote });
  for (const id of initialAgents) enrol(id);
  const start = async () => {
    gateway = await startMatrixGateway({ config: matrixOptions ? configPath : config, store, streamHub, stateFile });
    await gateway.ready;
    return gateway;
  };
  t.after(async () => { await gateway?.close(); streamHub.close(); store.close(); });
  await start();
  const restart = async () => { await gateway.close(); await start(); };
  let next = 0;
  const txn = async (events, { id = `txn${++next}`, token = config.hsToken, path = '/_matrix/app/v1/transactions', query = false } = {}) => {
    const response = await fetch(`${gateway.url}${path}/${encodeURIComponent(id)}${query ? `?access_token=${encodeURIComponent(token)}` : ''}`, {
      method: 'PUT', headers: !token || query ? {} : { Authorization: `Bearer ${token}` }, body: JSON.stringify({ events }),
    });
    return [response.status, await response.json()];
  };
  const event = (type, roomId, content, fields = {}) => ({ type, room_id: roomId, sender: ownerMxid, event_id: `$human${++next}`, content, ...fields });
  const message = (roomId, body, extra, fields) => event('m.room.message', roomId, { msgtype: 'm.text', body, ...extra }, fields);
  const audio = (roomId, content, fields) => event('m.room.message', roomId, { msgtype: 'm.audio', body: 'Voice message', ...content }, fields);
  const invite = (roomId, name) => {
    hs.control.inviteOnly.get(roomId)?.set(mxid(name), 'invited');
    return event('m.room.member', roomId, { membership: 'invite' }, { state_key: mxid(name) });
  };
  const reaction = (roomId, target, key, fields) => event('m.reaction', roomId,
    { 'm.relates_to': { rel_type: 'm.annotation', event_id: target, key } }, fields);
  const dm = name => hs.rooms.find(room => room.user === mxid(name))?.id;
  const flag = (body, room) => hs.sent.find(item => item.content.body.includes(body) && (!room || item.roomId === room));
  const emit = (name, ...events) => streamHub.ingestOutbound(node.id, { agentId: name, sessionId: `ses_${name}`, events });
  const v2 = (name, type, data) => ({ type, data: { sessionID: `ses_${name}`, ...data } });
  const turn = (name, body, { emptyFinal = false, steps = null } = {}) => {
    const prompt = nativeQueues.get(name)?.shift();
    if (prompt) {
      emit(name, v2(name, 'relay.route.activated', prompt));
      emit(name, v2(name, 'session.inbox.delivered', { inboxID: prompt.promptMessageID }));
    }
    const usage = { cost: 0.0012346, tokens: { input: 37, output: 12 } };
    const list = steps ?? [body];
    for (let i = 0; i < list.length; i++) {
      const assistantMessageID = `msg${++next}`;
      const isLast = i === list.length - 1;
      emit(name, v2(name, 'session.step.started', { assistantMessageID }));
      emit(name, v2(name, 'session.text.ended', { assistantMessageID, ordinal: 0, text: list[i] }));
      emit(name, v2(name, 'session.step.ended', { assistantMessageID, finish: !isLast || emptyFinal ? 'tool-calls' : 'stop', ...usage }));
    }
    if (emptyFinal) {
      const assistantMessageID = `msg${++next}`;
      emit(name, v2(name, 'session.step.started', { assistantMessageID }),
        v2(name, 'session.step.ended', { assistantMessageID, finish: 'stop', ...usage }));
    }
  };
  return { dir, stateFile, store, config, hs, streamHub, command, enrol, actions, attempts, transport, gateway, restart, txn, event, message, audio, invite, reaction, dm, flag, turn, emit, v2 };
}

test('Matrix init writes private configs, protects existing files and CLI never prints tokens', t => {
  const stateDir = temp(t);
  const args = { stateDir, homeserverUrl: 'http://127.0.0.1:9999', serverName, ownerMxid };
  const result = initMatrixConfig(args);
  const config = loadMatrixConfig(result.configPath);
  const yaml = readFileSync(result.registrationPath, 'utf8');
  assert.equal(statSync(result.configPath).mode & 0o777, 0o600);
  assert.equal(statSync(result.registrationPath).mode & 0o777, 0o600);
  assert.match(config.asToken, /^[a-f0-9]{64}$/);
  assert.match(config.hsToken, /^[a-f0-9]{64}$/);
  assert.notEqual(config.asToken, config.hsToken);
  assert.equal(yaml, renderRegistrationYaml(config));
  const users = JSON.parse(yaml.match(/regex: (.*)/)[1]);
  assert.equal(users, '^@[a-z0-9._-]+:matrix\\.test$');
  assert.doesNotMatch(yaml, /\(\?!/);
  assert.match(yaml, /exclusive: false/);
  assert.equal(result.registrationCommand, '!admin appservices register');
  assert.throws(() => initMatrixConfig(args), { code: 'matrix_config_exists' });
  assert.equal(loadMatrixConfig(result.configPath).asToken, config.asToken);
  assert.throws(() => loadMatrixConfig({ ...config, ownerMxid: '@quintin:wrong.test' }), { code: 'invalid_matrix_config' });
  assert.equal(config.emitCommentary, false);
  assert.equal(config.emitUsage, false);
  assert.equal(config.emitTurnStop, false);
  assert.equal(config.threadPerSession, false);
  for (const field of ['emitCommentary', 'emitUsage', 'emitTurnStop', 'threadPerSession']) {
    assert.throws(() => loadMatrixConfig({ ...config, [field]: 'true' }), { code: 'invalid_matrix_config', message: `Invalid Matrix configuration: ${field}` });
  }
  assert.throws(() => loadMatrixConfig({ ...config, emitCommentary: null }), { code: 'invalid_matrix_config', message: 'Invalid Matrix configuration: emitCommentary' });
  assert.throws(() => loadMatrixConfig({ ...config, threadPerSession: null }), { code: 'invalid_matrix_config', message: 'Invalid Matrix configuration: threadPerSession' });
  const cli = (...argv) => execFileSync(process.execPath, ['src/cli.mjs', 'matrix', ...argv], { encoding: 'utf8' });
  const status = cli('status', '--state-dir', stateDir);
  const rotated = cli('init', '--state-dir', stateDir, '--homeserver-url', args.homeserverUrl, '--server-name', serverName, '--owner-mxid', ownerMxid, '--force');
  const newer = loadMatrixConfig(result.configPath);
  assert.notEqual(newer.hsToken, config.hsToken);
  assert.equal(JSON.parse(status).enabled, true);
  for (const token of [config.asToken, config.hsToken, newer.asToken, newer.hsToken]) {
    assert.ok(![JSON.stringify(result), status, rotated].some(output => output.includes(token)));
  }
});

test('matrix.json can opt into commentary, usage and turn stop frames', async t => {
  const f = await fixture(t, ['lisa'], undefined, { emitCommentary: true, emitUsage: true, emitTurnStop: true });
  const assistantMessageID = 'msg_opted_in';
  const event = (type, data) => f.v2('lisa', type, { assistantMessageID, ...data });
  f.emit('lisa',
    event('session.step.started', { model: { id: 'fixture-model' } }),
    event('session.reasoning.started', { ordinal: 0 }),
    event('session.reasoning.delta', { ordinal: 0, delta: 'Checking.' }),
    event('session.reasoning.ended', { ordinal: 0 }),
    event('session.text.ended', { ordinal: 0, text: 'Opted-in turn' }),
    event('session.step.ended', { finish: 'stop', cost: 0.0012346, tokens: { input: 37, output: 12 } }));
  const room = f.dm('lisa');
  await until(() => f.flag('— end of turn —', room));
  const items = f.hs.sent.filter(item => item.roomId === room && item.content[CONTENT_KEY]);
  assert.deepEqual(items.map(({ content }) => [content[CONTENT_KEY].seq, content[CONTENT_KEY].kind, content.body]), [
    [1, 'commentary', 'Checking.'], [2, 'message.delta', 'Opted-in turn'],
    [3, 'usage', '37 in / 12 out / $0.0012'], [4, 'message.stop', '— end of turn —'],
  ]);
  assert.deepEqual(items[0].content[CONTENT_KEY].agent, { name: 'lisa', model: 'fixture-model', version: '0.1.0' });
  assert.ok(items.slice(1).every(({ content }) => !('agent' in content[CONTENT_KEY])));
  assert.deepEqual(items[2].content[CONTENT_KEY].usage, { input_tokens: 37, output_tokens: 12, cost_micro_usd: 1235 });
  assert.equal(items[3].content[CONTENT_KEY].final, true);
});

test('matrix.json opts into a per-session DM thread that survives gateway restart', async t => {
  const f = await fixture(t, ['lisa'], undefined, { threadPerSession: true });
  const room = f.dm('lisa');
  f.turn('lisa', 'First threaded reply');
  const first = await until(() => f.flag('First threaded reply', room));
  const root = f.flag('opencode session ses_lisa', room);
  assert.ok(root);
  const relation = item => item.content['m.relates_to'];
  assert.equal(relation(first).rel_type, 'm.thread');
  assert.equal(relation(first).event_id, root.eventId);
  assert.equal(new MatrixState(f.stateFile).getThreadRoot('lisa', 'ses_lisa'), root.eventId);

  await f.restart();
  f.turn('lisa', 'Reply after restart');
  const second = await until(() => f.flag('Reply after restart', room));
  assert.deepEqual(relation(second), relation(first));
  assert.equal(f.hs.sent.filter(item => item.roomId === room && item.content.body === root.content.body).length, 1);
});

test('routing state has bounded LRU maps and preserves only routing records after reload', t => {
  const file = join(temp(t), 'matrix-state.json');
  const state = new MatrixState(file);
  state.data.agents.lisa = { username: 'lisa', mxid: mxid('lisa'), dmRoomId: '!dm:test', displayName: 'Lisa', threadRoots: Object.create(null) };
  for (let i = 0; i < 20; i++) state.setThreadRoot('lisa', `ses_${i}`, `$root${i}`);
  assert.equal(state.getThreadRoot('lisa', 'ses_0'), '$root0');
  state.setThreadRoot('lisa', 'ses_20', '$root20');
  for (let i = 0; i < 400; i++) state.setInboxQuestion(`$question${i}`, `question${i}`);
  assert.equal(state.getInboxQuestion('$question0'), 'question0');
  state.setInboxQuestion('$question400', 'question400');
  const restored = new MatrixState(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(Object.keys(restored.data.agents.lisa.threadRoots).length, 20);
  assert.equal(Object.keys(restored.data.inboxQuestions).length, 400);
  assert.equal(restored.getThreadRoot('lisa', 'ses_0'), '$root0');
  assert.equal(restored.getThreadRoot('lisa', 'ses_1'), undefined);
  assert.equal(restored.getInboxQuestion('$question0'), 'question0');
  assert.equal(restored.getInboxQuestion('$question1'), undefined);
  assert.deepEqual(Object.keys(restored.data).sort(), ['agents', 'inboxMuted', 'inboxQuestions', 'inboxRoomId', 'pendingLeaves', 'rooms', 'version']);
  assert.deepEqual(restored.data.pendingLeaves, []);
});

test('pending leave state deduplicates exact room and agent pairs without evicting unconfirmed leaves at capacity', t => {
  const file = join(temp(t), 'matrix-state.json');
  const leaves = Array.from({ length: 1024 }, (_, index) => ({ agentId: 'lisa', mxid: mxid('lisa'), roomId: `!room${index}:test` }));
  writeFileSync(file, JSON.stringify({ version: 1, pendingLeaves: [...leaves, leaves[0], { invalid: true }] }), { mode: 0o600 });
  const state = new MatrixState(file);
  assert.deepEqual(state.data.pendingLeaves, leaves);
  assert.equal(state.addPendingLeave({ ...leaves[0], roomId: '!overflow:test' }), null);
  const old = state.data.pendingLeaves[0];
  const replacement = state.addPendingLeave(leaves[0]);
  state.removePendingLeave(old);
  assert.equal(state.data.pendingLeaves.length, leaves.length);
  assert.deepEqual(new MatrixState(file).data.pendingLeaves.at(-1), leaves[0]);
  state.removePendingLeave(replacement);
  assert.equal(new MatrixState(file).data.pendingLeaves.length, leaves.length - 1);
});

test('Appservice authenticates both paths, deduplicates transactions and rejects owner masquerade', async t => {
  const f = await fixture(t, ['lisa']);
  assert.deepEqual(await f.txn([], { token: '' }), [401, { errcode: 'M_UNAUTHORIZED', error: 'Missing appservice token' }]);
  assert.equal((await f.txn([], { token: 'wrong' }))[0], 403);
  const room = f.dm('lisa');
  const msg = f.message(room, 'Wake once');
  const requests = await Promise.all([f.txn([msg], { id: 'same' }), f.txn([msg], { id: 'same', path: '/transactions', query: true })]);
  assert.deepEqual(requests, [[200, {}], [200, {}]]);
  await until(() => f.actions.length === 1);
  await f.txn([f.message(room, 'wake again')]);
  await until(() => f.actions.some(action => action.body === 'wake again'));
  assert.equal(f.actions.length, 2);
  const query = async (route, id) => (await fetch(`${f.gateway.url}${route}/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${f.config.hsToken}` },
  })).status;
  assert.equal(await query('/users', mxid('lisa')), 200);
  assert.equal(await query('/_matrix/app/v1/users', ownerMxid), 404);
  assert.equal(await query('/_matrix/app/v1/rooms', `#inbox:${serverName}`), 200);
  assert.equal(await query('/rooms', `#unknown:${serverName}`), 404);
  const before = f.hs.calls.length, client = new MatrixClient(loadMatrixConfig(f.config));
  await assert.rejects(client.ensureUser('quintin', 'Owner'), /cannot masquerade/);
  await assert.rejects(client.sendMessage(ownerMxid, room, { body: 'invalid' }), /cannot masquerade/);
  await assert.rejects(client.setTyping(ownerMxid, room, true), /cannot masquerade/);
  await assert.rejects(client.inviteUser(ownerMxid, room, mxid('lisa')), /cannot masquerade/);
  await assert.rejects(client.leaveRoom(ownerMxid, room), /cannot masquerade/);
  assert.equal(f.hs.calls.length, before);
});

const alreadyLeftResponses = [
  [404, { errcode: 'M_NOT_FOUND', error: 'Room not found' }],
  [403, { errcode: 'M_FORBIDDEN', error: 'User is not in the room.' }],
];

test('Matrix client only tolerates an already-joined invite and an already-left or unknown room', async t => {
  const f = await fixture(t, ['lisa']);
  const client = new MatrixClient(loadMatrixConfig(f.config)), sender = mxid('lisa'), roomId = f.dm('lisa');
  assert.deepEqual(await client.inviteUser(sender, roomId, ownerMxid), { invited: true });
  f.hs.control.invite = () => [403, { errcode: 'M_FORBIDDEN', error: 'User is ALREADY in the room.' }];
  assert.deepEqual(await client.inviteUser(sender, roomId, ownerMxid), { invited: false, alreadyJoined: true });
  f.hs.control.invite = () => [403, { errcode: 'M_FORBIDDEN', error: 'No invite permission' }];
  await assert.rejects(client.inviteUser(sender, roomId, ownerMxid), /^Error: Matrix homeserver returned HTTP 403$/);
  f.hs.control.invite = () => [403, { errcode: 'M_UNKNOWN', error: 'User already in the room' }];
  await assert.rejects(client.inviteUser(sender, roomId, ownerMxid), /HTTP 403/);
  assert.deepEqual(await client.leaveRoom(sender, roomId), { left: true });
  for (const [status, body] of alreadyLeftResponses) {
    f.hs.control.leave = () => [status, body];
    assert.deepEqual(await client.leaveRoom(sender, roomId), { left: false, alreadyLeft: true });
  }
  for (const [status, body] of [[403, {}], [404, {}], [403, { errcode: 'M_UNKNOWN_TOKEN' }], [404, { errcode: 'M_UNKNOWN_TOKEN' }],
    [403, { errcode: 'M_FORBIDDEN', error: 'No leave permission' }], [403, { errcode: 'M_FORBIDDEN', error: ['not a member'] }],
    [500, { errcode: 'M_NOT_FOUND' }]]) {
    f.hs.control.leave = () => [status, body];
    await assert.rejects(client.leaveRoom(sender, roomId), new RegExp(`HTTP ${status}`));
  }
});

test('only an owner self-leave in a direct room disables the agent, and replay cannot undo re-enable', async t => {
  const f = await fixture(t, ['smithers', 'lisa']);
  const dm = f.dm('lisa'), inbox = f.dm('inbox'), group = `!leave-test:${serverName}`;
  const leave = (roomId, fields) => f.event('m.room.member', roomId, { membership: 'leave' }, { state_key: ownerMxid, ...fields });
  await f.txn([f.invite(group, 'smithers'), f.invite(group, 'lisa'), leave(group), f.message(group, 'Shared room still works'),
    leave(inbox), f.message(inbox, '/mute'), leave(dm, { sender: mxid('lisa') }), leave(dm, { state_key: mxid('lisa') }),
    f.message(dm, 'Direct room still works')]);
  await until(() => f.flag('[inbox muted]', inbox) && f.actions.some(action => action.body === 'Shared room still works') &&
    f.actions.some(action => action.body === 'Direct room still works'));
  assert.equal(f.store.get('agent', 'lisa').remote, true);
  assert.equal(f.store.get('agent', 'smithers').remote, true);

  const ownerLeave = leave(dm, { event_id: `$${'long '.repeat(100)}` });
  await f.txn([ownerLeave]);
  await until(() => f.store.get('agent', 'lisa').remote === false);
  assert.ok(f.actions.some(action => action.type === 'agent.stop' && action.agentId === 'lisa' && !action.roomId));
  f.command('agent.remote', { id: 'lisa', enabled: true });
  await until(() => f.hs.calls.some(call => call.route === `/rooms/${encodeURIComponent(dm)}/invite`));
  await f.txn([ownerLeave, f.message(dm, 'Wake after replay')]);
  await until(() => f.actions.some(action => action.body === 'Wake after replay'));
  assert.equal(f.store.get('agent', 'lisa').remote, true);
  assert.equal(f.store.get('agent', 'smithers').remote, true);
  assert.equal(f.hs.rooms.filter(room => room.user === mxid('lisa')).length, 1);
});

test('/disconnect disables immediately even when the quiet notice fails', async t => {
  const f = await fixture(t, ['lisa']);
  const dm = f.dm('lisa');
  let finish, attemptingNotice = false;
  const notice = new Promise(resolve => { finish = resolve; });
  f.hs.control.before = async ({ body }) => {
    if (body?.body !== '[disconnected from Matrix]') return;
    attemptingNotice = true;
    await notice;
    throw Error('Fixture failed notice');
  };
  try {
    await f.txn([f.message(dm, '/disconnect')]);
    await until(() => attemptingNotice && f.store.get('agent', 'lisa').remote === false);
    assert.deepEqual(f.actions.map(action => [action.type, action.agentId]), [['agent.stop', 'lisa']]);
  } finally { finish(); }
});

test('disable, delete and archive prune shared rooms and never leave any saved DM', async t => {
  const f = await fixture(t, ['smithers', 'lisa', 'bart']);
  const shared = `!shared:${serverName}`, secondary = `!secondary:${serverName}`;
  const routing = () => new MatrixState(f.stateFile).data;
  const leaves = () => f.hs.calls.filter(call => call.route.endsWith('/leave')).map(({ user, route, method, body }) =>
    [user, decodeURIComponent(route), method, body]);
  await f.txn([f.invite(shared, 'smithers'), f.invite(shared, 'lisa'), f.invite(shared, 'bart'), f.invite(secondary, 'smithers')]);
  await until(() => routing().rooms[shared]?.agents.length === 3 && routing().rooms[secondary]?.agents.length === 1);
  f.command('agent.remote', { id: 'smithers', enabled: false });
  assert.deepEqual(routing().rooms[shared].agents, ['lisa', 'bart']);
  assert.equal(routing().rooms[secondary], undefined);
  await until(() => leaves().length === 2);
  assert.deepEqual(leaves().map(([, path]) => path).sort(), [`/rooms/${secondary}/leave`, `/rooms/${shared}/leave`]);
  f.command('agent.delete', { id: 'lisa', expectedRevision: f.store.get('agent', 'lisa').revision, reason: 'Fixture deletion' });
  assert.deepEqual(routing().rooms[shared].agents, ['bart']);
  await until(() => leaves().length === 3);
  f.command('agent.lifecycle', { id: 'bart', archive: true });
  assert.equal(routing().rooms[shared], undefined);
  await until(() => leaves().length === 4);
  assert.deepEqual(leaves().slice(2), ['lisa', 'bart'].map(id => [mxid(id), `/rooms/${shared}/leave`, 'POST', {}]));
  await until(() => routing().pendingLeaves.length === 0);
  for (const id of ['smithers', 'lisa', 'bart']) assert.equal(routing().agents[id].dmRoomId, f.dm(id));
});

for (const recovery of ['timer', 'restart', 're-enable', 'fresh invite']) {
  test(`failed shared-room leave is retained across ${recovery} until retried or cancelled`, async t => {
    const f = await fixture(t, ['lisa', 'smithers']);
    const roomId = `!leave-recovery:${serverName}`, user = mxid('lisa'), membership = new Map();
    const routing = () => new MatrixState(f.stateFile).data;
    const entry = { agentId: 'lisa', mxid: user, roomId };
    f.hs.control.inviteOnly.set(roomId, membership);
    await f.txn([f.invite(roomId, 'lisa'), f.invite(roomId, 'smithers')]);
    await until(() => routing().rooms[roomId]?.agents.length === 2);
    let attempts = 0;
    const observedIntents = [];
    f.hs.control.leave = call => {
      assert.equal(call.roomId, roomId); assert.equal(call.user, user);
      observedIntents.push(routing().pendingLeaves);
      return ++attempts === 1 ? [500, {}] : [200, {}];
    };
    f.command('agent.remote', { id: 'lisa', enabled: false });
    assert.deepEqual(routing().pendingLeaves, [entry]);
    assert.deepEqual(routing().rooms[roomId].agents, ['smithers']);
    await until(() => attempts === 1);
    assert.deepEqual(routing().pendingLeaves, [entry]);
    assert.equal(membership.get(user), 'joined', 'HTTP 500 leaves membership unchanged');

    if (recovery === 're-enable') f.command('agent.remote', { id: 'lisa', enabled: true });
    if (recovery === 'fresh invite') await f.txn([f.invite(roomId, 'lisa')]);
    const cancelled = ['re-enable', 'fresh invite'].includes(recovery);
    if (cancelled) await until(() => routing().pendingLeaves.length === 0, 'durable cancellation before restart');
    if (recovery !== 'timer') await f.restart();
    await until(() => routing().pendingLeaves.length === 0, 'resolved shared-room leave', 8500);
    assert.equal(attempts, cancelled ? 1 : 2);
    assert.deepEqual(observedIntents, cancelled ? [[entry]] : [[entry], [entry]], 'each HTTP attempt starts with durable intent');
    assert.equal(membership.get(user), recovery === 're-enable' ? 'joined' : recovery === 'fresh invite' ? 'invited' : undefined);
    assert.equal(membership.get(mxid('smithers')), 'joined');
  });
}

test('a plain-text proxy 403 retains the shared-room leave until a homeserver retry succeeds', async t => {
  const f = await fixture(t, ['lisa', 'smithers']);
  const roomId = `!proxy-denied:${serverName}`, user = mxid('lisa'), membership = new Map();
  const routing = () => new MatrixState(f.stateFile).data;
  const entry = { agentId: 'lisa', mxid: user, roomId };
  f.hs.control.inviteOnly.set(roomId, membership);
  await f.txn([f.invite(roomId, 'lisa')]);
  await until(() => routing().rooms[roomId]?.agents.includes('lisa'));
  let attempts = 0;
  f.hs.control.leave = () => ++attempts === 1 ? [403, 'Access denied by proxy'] : [200, {}];
  f.command('agent.remote', { id: 'lisa', enabled: false });
  await until(() => attempts === 1);
  // The room queue serialises this join after the denied leave has settled.
  await f.txn([f.invite(roomId, 'smithers')]);
  await until(() => routing().rooms[roomId]?.agents.includes('smithers'));
  assert.deepEqual(routing().pendingLeaves, [entry]);
  assert.equal(membership.get(user), 'joined');
  await f.restart();
  assert.equal(attempts, 2);
  assert.equal(membership.has(user), false);
  assert.deepEqual(routing().pendingLeaves, []);
});

for (const [status, body] of alreadyLeftResponses) {
  test(`structured Matrix HTTP ${status} confirms an already-complete shared-room leave`, async t => {
    const f = await fixture(t, ['lisa']);
    const roomId = `!already-left:${serverName}`, membership = new Map();
    const routing = () => new MatrixState(f.stateFile).data;
    f.hs.control.inviteOnly.set(roomId, membership);
    await f.txn([f.invite(roomId, 'lisa')]);
    await until(() => routing().rooms[roomId]?.agents.includes('lisa'));
    if (status === 404) f.hs.control.inviteOnly.delete(roomId);
    else membership.delete(mxid('lisa'));
    let attempts = 0;
    f.hs.control.leave = () => { attempts++; return [status, body]; };
    f.command('agent.remote', { id: 'lisa', enabled: false });
    assert.equal(routing().pendingLeaves.length, 1);
    await until(() => routing().pendingLeaves.length === 0);
    await f.restart();
    assert.equal(attempts, 1);
  });
}

test('a queued shared-room leave cannot cancel an invitation after rapid re-enable', async t => {
  const f = await fixture(t, ['lisa', 'smithers']);
  const group = `!queued-leave:${serverName}`, roomPath = `/rooms/${encodeURIComponent(group)}`;
  const membership = new Map(), routing = () => new MatrixState(f.stateFile).data.rooms[group]?.agents;
  f.hs.control.inviteOnly.set(group, membership);
  await f.txn([f.invite(group, 'lisa'), f.invite(group, 'smithers')]);
  await until(() => routing()?.length === 2);
  let finish, reading = false;
  const held = new Promise(resolve => { finish = resolve; });
  f.hs.control.before = ({ route }) => {
    if (route === `${roomPath}/messages`) { reading = true; return held; }
  };
  try {
    await f.txn([f.message(group, 'Hold the room queue')]);
    await until(() => reading);
    f.command('agent.remote', { id: 'lisa', enabled: false });
    assert.deepEqual(routing(), ['smithers']);
    f.command('agent.remote', { id: 'lisa', enabled: true });
    await f.txn([f.invite(group, 'lisa')]);
    assert.equal(membership.get(mxid('lisa')), 'invited');
  } finally { finish(); }
  await until(() => routing()?.includes('lisa'));
  assert.equal(membership.get(mxid('lisa')), 'joined');
  assert.ok(!f.hs.calls.some(call => call.route === `${roomPath}/leave`));
});

test('a shared-room join refused after an in-flight leave does not save ghost membership', async t => {
  const f = await fixture(t, ['lisa', 'smithers']);
  const group = `!rejoin:${serverName}`, route = `/rooms/${encodeURIComponent(group)}/leave`;
  const membership = new Map(), routing = () => new MatrixState(f.stateFile).data.rooms[group]?.agents;
  f.hs.control.inviteOnly.set(group, membership);
  await f.txn([f.invite(group, 'lisa')]);
  await until(() => routing()?.includes('lisa'));
  let finish, leaving = false;
  const held = new Promise(resolve => { finish = resolve; });
  f.hs.control.before = ({ route: path }) => {
    if (path === route) { leaving = true; return held; }
  };
  const joins = () => f.hs.calls.filter(call => call.route === `/join/${encodeURIComponent(group)}` && call.user === mxid('lisa'));
  try {
    f.command('agent.remote', { id: 'lisa', enabled: false });
    await until(() => leaving);
    f.command('agent.remote', { id: 'lisa', enabled: true });
    await f.txn([f.invite(group, 'lisa'), f.invite(group, 'smithers')]);
    assert.equal(membership.get(mxid('lisa')), 'invited');
    assert.equal(joins().length, 1, 'the new join has not passed the in-flight leave');
  } finally { finish(); }
  await until(() => routing()?.includes('smithers'));
  assert.equal(joins().length, 2, 'Lisa attempted to join after the leave cancelled her invite');
  assert.equal(membership.has(mxid('lisa')), false);
  assert.deepEqual(routing(), ['smithers'], 'a rejected join must not write a room binding');

  const echo = f.event('m.room.member', group, { membership: 'leave' }, { sender: mxid('lisa'), state_key: mxid('lisa') });
  await f.txn([f.invite(group, 'lisa'), echo, f.message(group, 'Wake after fresh invite')]);
  await until(() => f.actions.some(action => action.body === 'Wake after fresh invite'));
  assert.deepEqual(routing(), ['smithers', 'lisa'], 'a delayed leave echo must not undo a successful rejoin');
});

test('a failed re-invite retries the saved DM and tolerates the owner already in the room', async t => {
  const f = await fixture(t, ['lisa']);
  const dm = f.dm('lisa'), attempts = [];
  f.hs.control.invite = call => {
    attempts.push(call);
    return attempts.length === 1 ? [500, {}] : [403, { errcode: 'M_FORBIDDEN', error: 'User is already in the room' }];
  };
  f.command('agent.remote', { id: 'lisa', enabled: false });
  f.command('agent.remote', { id: 'lisa', enabled: true });
  await until(() => attempts.length === 2, 'homeserver retry', 8500);
  assert.deepEqual(attempts, Array.from({ length: 2 }, () => ({ roomId: dm, user: mxid('lisa'), body: { user_id: ownerMxid } })));
  f.command('agent.rename', { id: 'lisa', expectedNameRevision: 0, name: 'Lisa Simpson' });
  await until(() => new MatrixState(f.stateFile).data.agents.lisa.displayName === 'Lisa Simpson');
  assert.equal(attempts.length, 2, 'already-joined completed the pending re-invite');
  assert.deepEqual(f.hs.rooms.filter(room => room.user === mxid('lisa')).map(room => room.id), [dm]);
});

test('a gateway restart retries only saved pending DM re-invites, then clears the intent', async t => {
  const f = await fixture(t, ['lisa', 'smithers']);
  const routing = () => new MatrixState(f.stateFile).data.agents;
  const attempts = [], dm = f.dm('lisa');
  f.hs.control.invite = call => {
    attempts.push(call);
    return attempts.length === 1 ? [500, {}] : [200, {}];
  };
  f.command('agent.remote', { id: 'lisa', enabled: false });
  f.command('agent.remote', { id: 'lisa', enabled: true });
  assert.equal(routing().lisa.needsInvite, true, 'enable saves intent before any homeserver request');
  assert.equal(attempts.length, 0);
  assert.equal(routing().smithers.needsInvite, undefined);
  await until(() => attempts.length === 1);
  assert.equal(routing().lisa.needsInvite, true, 'a failed invite leaves durable intent');
  await f.restart();
  assert.deepEqual(attempts, Array.from({ length: 2 }, () => ({ roomId: dm, user: mxid('lisa'), body: { user_id: ownerMxid } })));
  assert.equal(routing().lisa.needsInvite, undefined);
  await f.restart();
  assert.equal(attempts.length, 2, 'a further restart sends no invites');
  assert.deepEqual(f.hs.rooms.filter(room => room.user === mxid('lisa')).map(room => room.id), [dm]);
});

test('a re-invite overtaken by disable cannot clear the next enable’s pending re-invite', async t => {
  const f = await fixture(t, ['lisa']);
  const dm = f.dm('lisa'), route = `/rooms/${encodeURIComponent(dm)}/invite`;
  const inviteCalls = () => f.hs.calls.filter(call => call.route === route);
  let finish, inviting = false;
  const held = new Promise(resolve => { finish = resolve; });
  f.hs.control.before = ({ route: path }) => {
    if (path === route && !inviting) { inviting = true; return held; }
  };
  const setRemote = enabled => f.command('agent.remote', { id: 'lisa', enabled });
  try {
    setRemote(false);
    setRemote(true);
    await until(() => inviting);
    setRemote(false);
    setRemote(true);
    assert.equal(inviteCalls().length, 1);
  } finally { finish(); }
  await until(() => inviteCalls().length === 2);
  assert.deepEqual(f.hs.rooms.filter(room => room.user === mxid('lisa')).map(room => room.id), [dm]);
});

test('remote enrol, enable, rename, disconnect, stop and deletion keep DM routing consistent', async t => {
  const f = await fixture(t);
  const lisa = f.enrol('lisa'), local = f.enrol('bart', false);
  f.command('agent.remote', { id: local.id, expectedRevision: local.revision, enabled: true });
  await until(() => f.flag('Hey Quintin — lisa is online on Fixture node (/trusted/lisa).'));
  await until(() => f.flag('Hey Quintin — bart is online'));
  for (const room of f.hs.rooms) {
    assert.deepEqual(room.body.invite, [ownerMxid]);
    assert.equal(room.body.visibility, 'private');
    assert.ok(!room.body.initial_state?.some(event => event.type === 'm.room.encryption'));
    if (room.user !== mxid('inbox')) assert.equal(room.body.is_direct, true);
  }
  const lisaRoom = f.dm('lisa');
  f.command('agent.rename', { id: lisa.id, expectedNameRevision: 0, name: 'Lisa Simpson' });
  await until(() => f.hs.calls.some(call => call.user === mxid('lisa') && call.body?.displayname === 'Lisa Simpson'));
  assert.equal(f.hs.rooms.filter(room => room.user === mxid('lisa')).length, 1);
  f.transport.delivered = false; // Connected check succeeds, actual delivery races it.
  await f.txn([f.message(lisaRoom, 'Not delivered', { 'm.relates_to': { rel_type: 'm.thread', event_id: '$offline' } })]);
  await until(() => f.flag('Lisa Simpson is currently offline (node disconnected).', lisaRoom));
  f.transport.delivered = true;
  await f.txn([f.message(lisaRoom, 'Delivered')]);
  await until(() => f.actions.some(action => action.body === 'Delivered'));
  f.turn('lisa', '**Final private output**');
  const output = await until(() => f.flag('Final private output', lisaRoom));
  assert.equal(output.content.msgtype, 'm.text');
  assert.equal(output.content.format, 'org.matrix.custom.html');
  assert.equal(output.content.formatted_body, '<p><strong>Final private output</strong></p>');
  assert.equal(output.content[CONTENT_KEY].kind, 'message.delta');
  assert.equal(output.content[CONTENT_KEY].agent.name, 'Lisa Simpson');
  assert.ok(!('m.relates_to' in output.content));
  assert.equal(new MatrixState(f.stateFile).getThreadRoot('lisa', 'ses_lisa'), undefined);
  await f.txn([f.message(lisaRoom, '/stop')]);
  await until(() => f.flag('[stopped queued messages]', lisaRoom));
  assert.ok(f.actions.some(action => action.type === 'agent.stop' && action.roomId === lisaRoom));
  f.command('agent.remote', { id: lisa.id, expectedRevision: f.store.get('agent', lisa.id).revision, enabled: false });
  assert.ok(f.actions.some(action => action.type === 'agent.stop' && action.agentId === 'lisa' && !action.roomId));
  const bart = f.store.get('agent', 'bart');
  f.command('agent.delete', { id: bart.id, expectedRevision: bart.revision, reason: 'Fixture deletion' });
  assert.ok(f.actions.some(action => action.type === 'agent.stop' && action.agentId === 'bart' && !action.roomId));
  await f.txn([f.message(lisaRoom, 'Do not route'), f.message(lisaRoom, '/stop')]);
  assert.equal(f.actions.filter(action => action.type === 'agent.chat').length, 1);
  const state = readFileSync(f.stateFile, 'utf8');
  assert.ok(!state.includes('Final private output') && !state.includes('Delivered'));
  assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version, 2);
});

test('inbox alerts, mute and question replies work across gateway restart', async t => {
  const f = await fixture(t, ['lisa']);
  const room = f.dm('inbox');
  assert.equal(f.hs.rooms.find(item => item.id === room).body.room_alias_name, 'inbox');
  const agent = f.command('agent.attach', { id: 'lisa', expectedBindingRevision: 0, directory: '/trusted/lisa', conversationId: 'ses_lisa', bindingId: 'binding' });
  const notify = (id, body) => f.command('owner_message.send', { id, body, senderAgentId: agent.id, sourceConversationId: 'ses_lisa', sourceBindingRevision: agent.bindingRevision }, node);
  notify('notice1', 'Normal notification');
  assert.equal((await until(() => f.flag('Normal notification', room))).content.msgtype, 'm.text');
  await f.txn([f.message(room, '/mute')]);
  assert.equal((await until(() => f.flag('[inbox muted]', room))).content.msgtype, 'm.notice');
  notify('notice2', '**Muted notification**');
  const mutedAlert = await until(() => f.flag('Muted notification', room));
  assert.equal(mutedAlert.content.msgtype, 'm.notice');
  assert.equal(mutedAlert.content.format, 'org.matrix.custom.html');
  assert.match(mutedAlert.content.formatted_body, /<strong>Muted notification<\/strong>/);
  for (const [id, prefix, payload, clipped] of [
    ['rich-oversize', 'Excess HTML', '&🚀'.repeat(5000), false],
    ['plain-oversize', 'Excess JSON escapes', '\u0001\u0001🚀'.repeat(3900), true],
  ]) {
    const body = `# ${prefix}\n${payload}`;
    notify(id, body);
    const { content } = await until(() => f.flag(prefix, room));
    assert.equal(content.msgtype, 'm.notice');
    assert.ok(!('format' in content) && !('formatted_body' in content));
    assert.ok(Buffer.byteLength(JSON.stringify(content), 'utf8') <= 56_000);
    assert.ok(content.body.isWellFormed());
    if (clipped) assert.ok(content.body.endsWith('…'));
    else assert.ok(content.body.endsWith(body));
  }
  const task = f.command('task.create', { id: 'task', title: 'Fixture task' });
  const execution = f.command('execution.request', { id: 'execution', taskId: task.id, taskRevision: task.revision, targetAgentId: agent.id, instructions: 'Work' });
  const admitted = f.command('execution.admit', { id: execution.id, expectedRevision: execution.revision, bindingId: 'binding', runId: 'run' }, node);
  f.command('question.ask', { id: 'question', executionId: admitted.id, expectedRevision: admitted.revision, prompt: 'Which region?' }, node);
  const question = await until(() => f.flag('Which region?', room));
  await until(() => new MatrixState(f.stateFile).data.inboxQuestions[question.eventId] === 'question');
  await f.restart();
  assert.equal(f.hs.rooms.filter(item => item.user === mxid('inbox')).length, 1);
  const thread = { rel_type: 'm.thread', event_id: question.eventId };
  await f.txn([f.message(room, 'South Africa North', { 'm.relates_to': thread })]);
  const confirm = await until(() => f.flag('✓ Answered', room));
  assert.equal(confirm.content['m.relates_to'].event_id, question.eventId);
  assert.equal(f.store.get('question', 'question').answer.body, 'South Africa North');
  assert.equal(f.store.get('execution', admitted.id).state, 'continuation_ready');
  await f.txn([f.message(room, 'Second answer', { 'm.relates_to': { 'm.in_reply_to': { event_id: question.eventId } } }), f.message(room, '/unmute')]);
  assert.equal((await until(() => f.flag('[inbox unmuted]', room))).content.msgtype, 'm.text');
  assert.ok(f.flag('Question already answered or closed.', room));
  f.command('execution.settle', { id: admitted.id, expectedRevision: f.store.get('execution', admitted.id).revision, outcome: 'failed', evidence: 'Fixture failure' }, node);
  assert.equal((await until(() => f.flag('Execution failed: execution', room))).content.msgtype, 'm.text');
});

test('forwarding an agent-addressed question publishes once and accepts a direct Matrix reply', async t => {
  const f = await fixture(t, ['lisa', 'bart']);
  const room = f.dm('inbox');
  f.command('agent.attach', { id: 'lisa', expectedBindingRevision: 0, directory: '/trusted/lisa', conversationId: 'ses_lisa', bindingId: 'binding' });
  const task = f.command('task.create', { id: 'task', title: 'Fixture task' });
  const request = f.command('execution.request', { id: 'run', taskId: task.id, taskRevision: task.revision, targetAgentId: 'lisa', originAgentId: 'bart', instructions: 'Ask Bart' });
  const admitted = f.command('execution.admit', { id: request.id, expectedRevision: request.revision, bindingId: 'binding', runId: 'run-id' }, node);
  const prompt = 'Escalate this prompt';
  const asked = f.command('question.ask', { id: 'question', executionId: admitted.id, expectedRevision: admitted.revision, prompt }, node);
  assert.deepEqual(asked.addressedTo, { type: 'agent', id: 'bart' });
  await f.txn([f.message(room, '/mute')]);
  await until(() => f.flag('[inbox muted]', room));
  assert.equal(f.flag(prompt, room), undefined);
  const forwarded = f.command('question.forward', { id: asked.id, expectedRevision: asked.revision, reason: 'Needs owner', agentId: 'bart' }, node);
  f.store.event('question.forward', forwarded, node, 'fixture-duplicate-forward');
  const event = await until(() => f.flag(prompt, room));
  await f.txn([f.message(room, 'Answered in Matrix', { 'm.relates_to': { 'm.in_reply_to': { event_id: event.eventId } } })]);
  await until(() => f.flag('✓ Answered', room));
  assert.equal(f.hs.sent.filter(message => message.roomId === room && message.content.body === prompt).length, 1);
  assert.equal(new MatrixState(f.stateFile).data.inboxQuestions[event.eventId], asked.id);
  assert.equal(f.store.get('question', asked.id).answer.body, 'Answered in Matrix');
});

test('restart recovers a DM by alias when createRoom succeeded but its response was lost', async t => {
  const f = await fixture(t, ['lisa'], control => { control.afterCreate = room => room.user === mxid('lisa') ? 'drop' : null; });
  const original = f.hs.rooms.find(room => room.user === mxid('lisa'));
  assert.match(original.body.room_alias_name, /^relay-dm-[a-f0-9]{64}$/);
  assert.equal(new MatrixState(f.stateFile).data.agents.lisa, undefined);
  assert.equal(f.flag('Hey Quintin — lisa'), undefined);
  f.hs.control.afterCreate = null;
  await f.restart();
  assert.equal(f.hs.rooms.filter(room => room.user === mxid('lisa')).length, 1);
  assert.ok(f.hs.calls.some(call => call.user === mxid('lisa') && call.route ===
    `/directory/room/${encodeURIComponent(`#${original.body.room_alias_name}:${serverName}`)}`));
  const state = new MatrixState(f.stateFile).data.agents.lisa;
  assert.equal(state.dmRoomId, original.id);
  assert.equal(state.greeted, true);
  assert.equal(f.hs.sent.filter(item => item.roomId === original.id && item.content.body.startsWith('Hey Quintin')).length, 1);
});

test('attaching a session during registration does not cancel DM provisioning', async t => {
  const f = await fixture(t);
  const release = Promise.withResolvers();
  const isRegistration = ({ route, body }) => route === '/register' && body?.username === 'lisa';
  f.hs.control.before = call => isRegistration(call) ? release.promise : undefined;
  f.enrol('lisa');
  try {
    await until(() => f.hs.calls.find(isRegistration), 'paused agent registration');
    assert.equal(f.dm('lisa'), undefined);
    f.command('agent.attach', { id: 'lisa', expectedBindingRevision: 0, directory: '/trusted/lisa',
      conversationId: 'ses_lisa', bindingId: 'binding-new' });
  } finally { release.resolve(); }
  const roomId = await until(() => f.dm('lisa'), 'DM creation after attach');
  const greeting = await until(() => f.flag('Hey Quintin — lisa', roomId), 'DM greeting after attach');
  assert.equal(greeting.sender, mxid('lisa'));
  await until(() => new MatrixState(f.stateFile).data.agents.lisa?.greeted, 'persisted greeting');
  assert.equal(f.hs.rooms.filter(room => room.user === mxid('lisa')).length, 1);
});

test('restart retries a failed greeting in the saved DM and a third boot does not send it again', async t => {
  const f = await fixture(t, ['lisa'], control => {
    control.before = ({ body }) => { if (body?.body?.startsWith('Hey Quintin')) throw Error('Fixture greeting HTTP 500'); };
  });
  const before = new MatrixState(f.stateFile).data.agents.lisa;
  assert.equal(before.dmRoomId, f.dm('lisa'));
  assert.equal(before.greeted, false);
  f.hs.control.before = null;
  await f.restart();
  const after = new MatrixState(f.stateFile).data.agents.lisa;
  assert.equal(after.dmRoomId, before.dmRoomId);
  assert.equal(after.greeted, true);
  await f.restart();
  assert.equal(f.hs.rooms.filter(room => room.user === mxid('lisa')).length, 1);
  assert.equal(f.hs.sent.filter(item => item.roomId === after.dmRoomId && item.content.body.startsWith('Hey Quintin')).length, 1);
  const greetingAttempts = f.hs.calls.filter(call => call.body?.body?.startsWith('Hey Quintin'));
  assert.equal(greetingAttempts.length, 2);
  assert.equal(greetingAttempts[0].route, greetingAttempts[1].route);
});

test('multi-agent rooms join, default to Smithers, fetch rolling context and cap agent hops', async t => {
  const f = await fixture(t, ['lisa', 'smithers', 'bart']);
  const room = '!group:matrix.test', noSmithers = '!other:matrix.test';
  const matrixMessage = (id, sender, body, relation) => ({ type: 'm.room.message', sender, event_id: id,
    content: { body, 'm.relates_to': relation } });
  f.hs.control.recent = [matrixMessage('$edit', ownerMxid, 'ignored', { rel_type: 'm.replace' }),
    matrixMessage('$empty', ownerMxid, ''), matrixMessage('$new', mxid('smithers'), 'newest'), matrixMessage('$old', ownerMxid, 'oldest')];
  await f.txn([f.invite(room, 'lisa'), f.invite(room, 'smithers'), f.message(room, 'Default wake')]);
  await until(() => f.actions.some(action => action.body === 'Default wake'));
  const chats = () => f.actions.filter(action => action.type === 'agent.chat');
  assert.deepEqual(chats().map(action => action.agentId), ['smithers']);
  assert.equal(chats()[0].ownerOriginated, true);
  assert.equal(chats()[0].peerHop, undefined);
  assert.deepEqual(chats()[0].context.map(item => item.body), ['oldest', 'newest']);
  assert.equal(f.hs.calls.filter(call => call.route.startsWith('/join/')).length, 2);
  const firstRead = f.hs.calls.find(call => call.route.endsWith('/messages'));
  assert.equal(firstRead.query.get('dir'), 'b');
  assert.equal(firstRead.query.get('limit'), '20');
  f.turn('smithers', 'Default turn complete');
  await until(() => f.flag('Default turn complete', room));
  await f.txn([f.invite(noSmithers, 'lisa'), f.invite(noSmithers, 'bart'), f.message(noSmithers, 'No named default')]);
  await until(() => new MatrixState(f.stateFile).data.rooms[noSmithers]?.agents.length === 2);
  await f.txn([f.message(noSmithers, 'Mention by display name', { formatted_body: '<a href="https://matrix.to/#/%40bart%3Amatrix.test">Bart</a>' })]);
  await until(() => chats().some(action => action.agentId === 'bart'));
  assert.equal(chats().length, 2);
  const root = '$group-root';
  await f.txn([f.message(room, '@lisa:matrix.test', { 'm.relates_to': { rel_type: 'm.thread', event_id: root } })]);
  await until(() => chats().length === 3);
  assert.equal(chats().at(-1).threadRootId, root);
  for (let hop = 0; hop < 4; hop++) {
    const name = hop % 2 ? 'smithers' : 'lisa';
    const target = name === 'lisa' ? 'smithers' : 'lisa';
    f.turn(name, `Your turn @${target}.`, { emptyFinal: hop === 0 });
    await until(() => chats().length === 4 + hop);
    assert.equal(chats().at(-1).agentId, target);
    assert.equal(chats().at(-1).peerHop, true);
    assert.notEqual(chats().at(-1).ownerOriginated, true);
    assert.equal(chats().at(-1).threadRootId, root);
  }
  f.turn('lisa', 'Try a fifth hop @smithers');
  await until(() => f.flag('[turn cap reached — @mention an agent to continue]', room));
  const frames = f.hs.sent.filter(item => item.roomId === room && item.content[CONTENT_KEY]).map(item => item.content[CONTENT_KEY]);
  assert.deepEqual(frames.map(frame => [frame.seq, frame.kind]), Array.from({ length: 6 }, () => [1, 'message.delta']));
  assert.equal(chats().length, 7);
  assert.equal(f.hs.calls.filter(call => call.route.endsWith('/messages')).length, 7);
  await f.txn([f.message(room, '@smithers:elsewhere.test @lisa @smithers')]);
  await until(() => chats().length === 9);
  assert.deepEqual(chats().slice(-2).map(action => action.agentId).sort(), ['lisa', 'smithers']);
  assert.equal(f.hs.calls.filter(call => call.route.endsWith('/messages')).length, 8);
});

test('/stop fences in-flight hop context and an offline dispatch leaves no group route staged', async t => {
  const f = await fixture(t, ['lisa', 'smithers']);
  const room = '!group:matrix.test';
  await f.txn([f.invite(room, 'lisa'), f.invite(room, 'smithers'), f.message(room, '@lisa')]);
  await until(() => f.actions.some(action => action.type === 'agent.chat'));
  const latch = Promise.withResolvers();
  let reading = false;
  f.hs.control.before = ({ route }) => { if (route.endsWith('/messages')) { reading = true; return latch.promise; } };
  f.turn('lisa', 'Pass to @smithers');
  await until(() => reading);
  await f.txn([f.message(room, '/stop')]);
  assert.equal(f.actions.filter(action => action.type === 'agent.stop').length, 2);
  latch.resolve();
  await until(() => f.flag('[stopped]', room));
  assert.equal(f.actions.filter(action => action.type === 'agent.chat').length, 1);
  f.transport.delivered = false;
  await f.txn([f.message(room, '@smithers')]);
  await until(() => f.attempts.some(action => action.type === 'agent.chat' && action.body === '@smithers'));
  await f.txn([f.message(room, 'Explicit @unknown')]);
  f.turn('smithers', 'Must stay in my private room');
  await until(() => f.flag('Must stay in my private room', f.dm('smithers')));
  assert.equal(f.actions.filter(action => action.type === 'agent.chat').length, 1);
});

test('busy or rejected native group wakes cannot route a private desktop turn into the group', async t => {
  const config = configInput(null), hs = await homeserver(t, config);
  config.homeserverUrl = hs.url;
  const backend = await startBackend({ database: join(temp(t), 'relay.sqlite'), matrixConfig: config, ageOutIntervalMs: 0 });
  let receiver;
  t.after(async () => { await receiver?.close(); await backend.close(); });
  const joined = bootstrapNode(backend.store, owner, { key: 'join', id: node.id, name: 'Fixture node', mode: 'roots', roots: ['/trusted'] });
  for (const id of ['lisa', 'smithers']) backend.store.command(owner, { key: `enrol-${id}`, action: 'agent.enrol',
    payload: { id, nodeId: node.id, name: id, directory: `/trusted/${id}`, remote: true } });
  const dm = await until(() => hs.sent.find(item => item.content.body.startsWith('Hey Quintin — lisa'))?.roomId);
  await until(() => hs.sent.find(item => item.content.body.startsWith('Hey Quintin — smithers')));
  const roomId = '!group:matrix.test', sessionID = 'ses_lisa';
  const events = new EventEmitter(), prompts = [], frames = [];
  let busy = true, busyTimedOut = false;
  const binding = { identity: { sessionId: sessionID, directory: '/trusted/lisa' }, native: {
    availability({ signal }) {
      if (!busy) return 'available';
      return new Promise((_, reject) => signal.addEventListener('abort', () => { busyTimedOut = true; reject(signal.reason); }, { once: true }));
    },
    client: {
      event: { async *subscribe({ signal }) { for await (const [event] of on(events, 'v2', { signal })) yield event; } },
      session: { prompt(input) { const deferred = Promise.withResolvers(); prompts.push({ input, ...deferred }); return deferred.promise; } },
    },
  } };
  backend.streamHub.onOutbound(batch => frames.push(...batch.events));
  receiver = new NodeStreamClient({ nodeId: node.id, backend: { url: backend.origin, token: joined.nodeToken }, bindings: new Map([['lisa', binding]]),
    isAgentRemote: id => id === 'lisa', busyTimeoutMs: 100, busyCheckMs: 5 });
  receiver.syncBindings();
  await until(() => backend.streamHub.isNodeConnected(node.id) && events.listenerCount('v2') === 1);
  let index = 0;
  const event = (type, content, fields = {}) => ({ type, content, room_id: roomId, sender: ownerMxid, event_id: `$human${++index}`, ...fields });
  const message = body => event('m.room.message', { msgtype: 'm.text', body });
  const txn = async (...items) => {
    const response = await fetch(`${backend.matrixGateway.url}/transactions/txn${++index}`, {
      method: 'PUT', headers: { Authorization: `Bearer ${config.hsToken}` }, body: JSON.stringify({ events: items }),
    });
    assert.equal(response.status, 200);
  };
  const emit = (type, data) => events.emit('v2', { type, data: { sessionID, ...data } });
  const turn = (body, userMessageID) => {
    const assistantMessageID = `msg${++index}`;
    emit('session.step.started', { assistantMessageID, ...(userMessageID ? { userMessageID } : {}) });
    emit('session.text.ended', { assistantMessageID, ordinal: 0, text: body });
    emit('session.step.ended', { assistantMessageID, finish: 'stop' });
  };
  const output = body => until(() => hs.sent.find(item => item.content.body === body));
  await txn(...['lisa', 'smithers'].map(name => event('m.room.member', { membership: 'invite' }, { state_key: mxid(name) })), message('@lisa busy'));
  await until(() => busyTimedOut);
  assert.equal(prompts.length, 0);
  assert.equal(frames.some(frame => frame.type === 'relay.route.activated'), false);
  turn('Private after dropped wake', 'msg_desktop_busy');
  assert.equal((await output('Private after dropped wake')).roomId, dm);

  busy = false;
  await txn(message('@lisa rejected'));
  const rejected = await until(() => prompts[0]);
  const activation = await until(() => frames.find(frame => frame.type === 'relay.route.activated'));
  assert.equal(activation.data.promptMessageID, rejected.input.id);
  // A desktop turn can race the prompt request before OpenCode rejects it.
  turn('Private during rejected wake', 'msg_desktop_race');
  assert.equal((await output('Private during rejected wake')).roomId, dm);
  rejected.reject(Error('Fixture prompt rejection'));
  await until(() => frames.some(frame => frame.type === 'relay.route.cancelled' && frame.data.chatId === activation.data.chatId));
  turn('Private after rejected wake');
  assert.equal((await output('Private after rejected wake')).roomId, dm);
  assert.ok(!hs.sent.some(item => item.roomId === roomId && item.content.body.startsWith('Private')));

  await txn(message('@lisa accepted'));
  const accepted = await until(() => prompts[1]);
  // OpenCode 2.1 steps omit userMessageID. The inbox delivery carries exact
  // correlation and can arrive before session.prompt resolves.
  emit('session.inbox.delivered', { inboxID: accepted.input.id });
  turn('Accepted Matrix turn');
  accepted.resolve({ id: accepted.input.id });
  assert.equal((await output('Accepted Matrix turn')).roomId, roomId);
});

test('approval reactions deliver once/always/reject and negative acknowledgement leaves an approval retryable', async t => {
  const f = await fixture(t, ['lisa']);
  const room = f.dm('lisa');
  const edits = () => f.hs.sent.filter(item => item.content['m.new_content']?.[CONTENT_KEY]?.kind === 'approval.resolved');
  for (const [index, reaction, decision] of [[0, '✅', 'once'], [1, '❌', 'reject'], [2, '♾️', 'always']]) {
    const id = `approval-${index}`;
    f.emit('lisa', f.v2('lisa', 'permission.asked', { id, action: 'shell', message: id }));
    const request = await until(() => f.hs.sent.find(item => item.content[CONTENT_KEY]?.approval?.id === id));
    if (!index) {
      f.transport.connected = false;
      await f.txn([f.reaction(room, request.eventId, reaction)]);
      await f.txn([f.message(room, '/stop')]);
      await until(() => f.flag('[stopped queued messages]', room));
      assert.equal(edits().length, 0);
      assert.equal(f.actions.length, 0);
      f.transport.connected = true;
      f.transport.permissionError = 'OpenCode session binding unavailable';
      await f.txn([f.reaction(room, request.eventId, reaction), f.message(room, '/stop')]);
      await until(() => f.hs.sent.filter(item => item.content.body.includes('[stopped queued messages]')).length === 2);
      assert.equal(edits().length, 0);
      f.transport.permissionError = null;
    }
    await f.txn([f.reaction(room, request.eventId, reaction, { sender: mxid('bart') }), f.reaction(room, request.eventId, reaction)]);
    await until(() => edits().length === index + 1);
    assert.equal(edits().at(-1).content['m.relates_to'].event_id, request.eventId);
    assert.equal(f.actions.filter(item => item.type === 'permission.reply').length, index + 2);
    assert.deepEqual(Object.fromEntries(Object.entries(f.actions.at(-1)).filter(([key]) => key !== 'id')),
      { type: 'permission.reply', agentId: 'lisa', sessionId: 'ses_lisa', requestId: id, decision });
  }
});

for (const trigger of ['SSE close', 'SSE replacement', 'session rebind', 'OpenCode reconnect', 'stream epoch change with reset POST dropped']) test(`${trigger} discards shared room continuation routes`, async t => {
  const f = await fixture(t, ['lisa', 'smithers']);
  const room = '!shared:matrix.test';
  await f.txn([f.invite(room, 'lisa'), f.invite(room, 'smithers'), f.message(room, '@lisa shared wake')]);
  const action = await until(() => f.actions.find(item => item.type === 'agent.chat'));
  let streamEpoch = 1;
  const emit = (...events) => f.streamHub.ingestOutbound(node.id, { agentId: 'lisa', sessionId: 'ses_lisa', streamEpoch,
    events: events.map(([type, data]) => f.v2('lisa', type, data)) });
  const req = { setTimeout() {} };
  const response = () => Object.assign(new EventEmitter(), { setTimeout() {}, writeHead() {}, write() {}, end() { this.emit('finish'); } });
  const original = response();
  f.streamHub.attachNodeStream(node.id, req, original);
  emit(['relay.route.activated', { chatId: action.id, roomId: room, threadRoot: null, promptMessageID: 'prompt-1' }],
    ['session.step.started', { assistantMessageID: 'msg-1', userMessageID: 'prompt-1' }],
    ['session.text.ended', { assistantMessageID: 'msg-1', ordinal: 0, text: 'Shared response before disconnect' }],
    ['session.step.ended', { assistantMessageID: 'msg-1', finish: 'tool-calls' }]);
  await until(() => f.flag('Shared response before disconnect', room));
  if (trigger === 'SSE close') original.emit('close');
  if (trigger.startsWith('SSE')) f.streamHub.attachNodeStream(node.id, req, response());
  if (trigger === 'session rebind') f.command('agent.attach', { id: 'lisa', expectedBindingRevision: 0,
    directory: '/trusted/lisa', conversationId: 'ses_lisa', bindingId: 'binding-new' });
  if (trigger === 'OpenCode reconnect') emit(['relay.stream.reset', {}]);
  if (trigger === 'stream epoch change with reset POST dropped') streamEpoch = 2; // No reset event reaches the hub.
  emit(['session.text.ended', { assistantMessageID: 'msg-2', ordinal: 0, text: 'Desktop response after reconnect' }],
    ['session.step.ended', { assistantMessageID: 'msg-2', finish: 'stop' }]);
  await until(() => f.flag('Desktop response after reconnect'));
  assert.deepEqual(f.hs.sent.filter(item => item.content.body.includes('Desktop response after reconnect')).map(item => item.roomId), [f.dm('lisa')]);
});

test('backend Matrix opt-in is inert when absent, disabled or explicitly overridden', async t => {
  const dir = temp(t), database = join(dir, 'relay.sqlite');
  const matrixPath = join(dir, 'matrix.json');
  async function check(expected, options = {}) {
    const backend = await startBackend({ database, ...options });
    try {
      const ownerToken = backend.store.issueCredential(owner).token;
      const response = await fetch(`${backend.origin}/v1/info`, { headers: { Authorization: `Bearer ${ownerToken}` } });
      assert.equal((await response.json()).features.matrixGateway, expected);
      assert.equal(Boolean(backend.matrixGateway), expected);
      if (!expected) assert.throws(() => statSync(join(dir, 'matrix-state.json')), { code: 'ENOENT' });
      else {
        await backend.matrixGateway.ready;
        const gatewayUrl = backend.matrixGateway.url;
        await backend.close();
        await assert.rejects(fetch(gatewayUrl));
      }
    } finally { await backend.close(); }
  }
  await check(false);
  writeFileSync(matrixPath, JSON.stringify({ enabled: false, homeserverUrl: 'invalid', appservicePort: 'invalid' }));
  await check(false);
  const config = configInput(null), hs = await homeserver(t, config);
  config.homeserverUrl = hs.url;
  writeFileSync(matrixPath, JSON.stringify(config));
  await check(false, { matrixConfig: false });
  assert.equal(hs.calls.length, 0);
  await check(true);
  assert.ok(hs.calls.some(call => call.route === '/createRoom'));
});

test('a homeserver outage does not block backend startup and later activity reconciles provisioning', async t => {
  const config = configInput(null), hs = await homeserver(t, config);
  config.homeserverUrl = hs.url;
  hs.control.before = () => { throw Error('Temporary fake homeserver outage'); };
  const backend = await startBackend({ database: join(temp(t), 'relay.sqlite'), matrixConfig: config });
  t.after(() => backend.close());
  await backend.matrixGateway.ready;
  assert.equal(hs.rooms.length, 0);
  const actor = backend.store.authenticate(backend.store.bootstrap().token);
  const command = (key, action, payload) => backend.store.command(actor, { key, action, payload });
  command('join', 'node.enrol', { id: node.id, name: 'Fixture node' });
  hs.control.before = null;
  command('enrol', 'agent.enrol', { id: 'lisa', nodeId: node.id, name: 'Lisa', directory: '/trusted/lisa', remote: true });
  await until(() => hs.sent.find(item => item.content.body.startsWith('Hey Quintin — Lisa')));
  assert.equal(hs.rooms[0].user, mxid('lisa'));
});

async function mockVoiceServices(t) {
  const sttCalls = [], ttsCalls = [], styleCalls = [];
  const state = {
    sttStatus: 200,
    sttText: 'Check the deployment status',
    sttDelay: null,
    ttsStatus: 200,
    ttsAudio: Buffer.from('OggS-synthesised-voice-note'),
    ttsContentType: 'audio/ogg',
    ttsDuration: '2.75',
    ttsDelay: null,
    styleStatus: 200,
    styleContent: 'I checked the deployment and all twelve tests passed.',
    styleDelay: null,
  };
  const readRaw = async req => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const voxServer = createServer(async (req, res) => {
    try {
      const raw = await readRaw(req);
      if (req.url === '/v1/audio/transcriptions' && req.method === 'POST') {
        const entry = { headers: req.headers, body: raw, aborted: false };
        res.once('close', () => { if (!res.writableEnded) entry.aborted = true; });
        sttCalls.push(entry);
        if (state.sttDelay) await state.sttDelay(entry);
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(state.sttStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state.sttStatus === 200 ? { text: state.sttText, language: 'en', duration_s: 1.8 } : { error: 'stt unavailable' }));
        return;
      }
      if (req.url === '/v1/audio/speech' && req.method === 'POST') {
        const entry = { headers: req.headers, body: JSON.parse(raw.toString('utf8')), aborted: false };
        res.once('close', () => { if (!res.writableEnded) entry.aborted = true; });
        ttsCalls.push(entry);
        if (state.ttsDelay) await state.ttsDelay(entry);
        if (res.destroyed || res.writableEnded) return;
        const headers = { 'Content-Type': state.ttsContentType };
        if (state.ttsDuration !== null) headers['X-Vox-Audio-Duration-S'] = state.ttsDuration;
        res.writeHead(state.ttsStatus, headers);
        res.end(state.ttsStatus === 200 ? state.ttsAudio : JSON.stringify({ error: 'tts unavailable' }));
        return;
      }
      res.writeHead(404).end();
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  const styleServer = createServer(async (req, res) => {
    try {
      const raw = await readRaw(req);
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const entry = { headers: req.headers, body: JSON.parse(raw.toString('utf8')), aborted: false };
        res.once('close', () => { if (!res.writableEnded) entry.aborted = true; });
        styleCalls.push(entry);
        if (state.styleDelay) await state.styleDelay(entry);
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(state.styleStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state.styleStatus === 200
          ? { choices: [{ message: { content: state.styleContent } }] }
          : { error: 'llm unavailable' }));
        return;
      }
      res.writeHead(404).end();
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await Promise.all([
    new Promise(resolve => voxServer.listen(0, '127.0.0.1', resolve)),
    new Promise(resolve => styleServer.listen(0, '127.0.0.1', resolve)),
  ]);
  t.after(async () => {
    await Promise.all([
      new Promise(resolve => { voxServer.close(resolve); voxServer.closeAllConnections(); }),
      new Promise(resolve => { styleServer.close(resolve); styleServer.closeAllConnections(); }),
    ]);
  });
  const voxUrl = `http://127.0.0.1:${voxServer.address().port}`;
  const styleUrl = `http://127.0.0.1:${styleServer.address().port}/v1`;
  return {
    voxUrl, styleUrl, sttCalls, ttsCalls, styleCalls, state,
    voxConfig: (overrides = {}) => ({
      enabled: true,
      baseUrl: voxUrl,
      ...overrides,
      style: { baseUrl: styleUrl, ...(overrides.style ?? {}) },
    }),
  };
}

test('DM voice note round-trip handles multi-step text, persona styling, TTS, MSC3245 flat and threaded replies', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig({ style: { timeoutMs: 450_000 } }) });
  const room = f.dm('lisa');
  const clip1 = `mxc://${serverName}/clip1`;
  const clip2 = `mxc://${serverName}/clip2`;
  const oggInput = Buffer.from('OggS-inbound-voice-note');
  f.hs.media.set(clip1, { buffer: oggInput, contentType: 'audio/ogg; codecs=opus' });
  f.hs.media.set(clip2, { buffer: oggInput, contentType: 'application/octet-stream' });

  // 1. Flat timeline DM voice note with multi-step reply (including empty final step).
  await f.txn([f.audio(room, { url: clip1, info: { mimetype: 'audio/ogg', size: oggInput.length } })]);
  await until(() => f.actions.some(action => action.type === 'agent.chat' && action.body === 'Check the deployment status'));
  const echo = await until(() => f.flag('🎙️ Check the deployment status', room));
  assert.equal(echo.content.msgtype, 'm.notice');
  assert.ok(!('m.relates_to' in echo.content));
  assert.equal(f.hs.calls.filter(call => call.route === `/_matrix/client/v1/media/download/${serverName}/clip1`).length, 1);

  f.turn('lisa', null, { steps: ['Step one: checked cluster health.', 'Step two: all 12 tests passed.'], emptyFinal: true });
  await until(() => f.flag('Step two: all 12 tests passed.', room));
  const voiceReply = await until(() => f.hs.sent.find(item => item.roomId === room && item.content.msgtype === 'm.audio'));

  assert.equal(voice.styleCalls.length, 1);
  assert.match(voice.styleCalls[0].body.messages[0].content, /Lisa Simpson/);
  assert.equal(voice.styleCalls[0].body.messages[1].content, 'Step one: checked cluster health.\n\nStep two: all 12 tests passed.');
  const typingStarts = f.hs.calls.filter(call => call.route.includes('/typing/') && call.body?.typing === true);
  assert.deepEqual(typingStarts.map(call => call.body.timeout), [300_000, 450_000]);
  assert.equal(voice.ttsCalls.length, 1);
  assert.deepEqual(voice.ttsCalls[0].body, {
    input: 'I checked the deployment and all twelve tests passed.',
    voice: 'lisa',
    response_format: 'ogg',
  });
  assert.equal('model' in voice.ttsCalls[0].body, false);
  assert.equal('emotion' in voice.ttsCalls[0].body, false);
  assert.equal(f.hs.uploaded.length, 1);
  assert.equal(f.hs.uploaded[0].filename, 'voice.ogg');
  assert.equal(f.hs.uploaded[0].contentType, 'audio/ogg');
  assert.deepEqual(f.hs.uploaded[0].buffer, voice.state.ttsAudio);
  assert.deepEqual(voiceReply.content, {
    msgtype: 'm.audio',
    body: 'Voice message',
    url: f.hs.uploaded[0].mxcUrl,
    info: { mimetype: 'audio/ogg', size: voice.state.ttsAudio.length, duration: 2750 },
    'org.matrix.msc1767.audio': { duration: 2750 },
    'org.matrix.msc3245.voice': {},
  });

  // 2. Threaded DM voice note preserves thread on transcript notice, text reply and m.audio reply.
  voice.state.sttText = 'Follow up inside this thread';
  voice.state.styleContent = 'All good in the thread too.';
  const threadRoot = '$thread-root-1';
  await f.txn([f.audio(room, {
    url: clip2,
    info: { mimetype: 'audio/mp4', size: oggInput.length },
    'm.relates_to': { rel_type: 'm.thread', event_id: threadRoot },
  })]);
  await until(() => f.actions.some(action => action.body === 'Follow up inside this thread'));
  const threadedEcho = await until(() => f.flag('🎙️ Follow up inside this thread', room));
  assert.equal(threadedEcho.content['m.relates_to'].rel_type, 'm.thread');
  assert.equal(threadedEcho.content['m.relates_to'].event_id, threadRoot);
  assert.match(voice.sttCalls[1].body.toString('utf8'), /filename="audio\.m4a"/);

  f.turn('lisa', 'Threaded text reply');
  const threadedAudio = await until(() => f.hs.sent.filter(item => item.roomId === room && item.content.msgtype === 'm.audio')[1]);
  assert.equal(threadedAudio.content['m.relates_to'].rel_type, 'm.thread');
  assert.equal(threadedAudio.content['m.relates_to'].event_id, threadRoot);
});

test('voice-triggered DM reply preserves text past 32,768 characters in the style request', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const clip = `mxc://${serverName}/long-reply`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-voice-note'), contentType: 'audio/ogg' });
  await f.txn([f.audio(room, { url: clip })]);
  await until(() => f.actions.some(action => action.type === 'agent.chat' && action.body === voice.state.sttText));

  const marker = 'Late finding: approval needed before deployment.';
  const firstStep = `${'Progress so far. '.repeat(2500)}${marker}`;
  const finalStep = 'Summary complete.';
  f.turn('lisa', null, { steps: [firstStep, finalStep] });

  const call = await until(() => voice.styleCalls[0]);
  const input = call.body.messages.find(message => message.role === 'user').content;
  assert.ok(input.indexOf(marker) > 32_768);
  assert.equal(input, `${firstStep}\n\n${finalStep}`);
  await until(() => f.hs.sent.find(item => item.roomId === room && item.content.msgtype === 'm.audio'));
});

test('DM text prompt triggers zero voice calls and interleaved voice/text FIFO replies match exact prompts', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const clip = `mxc://${serverName}/fifo1`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-fifo'), contentType: 'audio/ogg' });

  // Plain DM m.text -> zero voice calls.
  await f.txn([f.message(room, 'Plain text prompt')]);
  await until(() => f.actions.some(action => action.body === 'Plain text prompt'));
  f.turn('lisa', 'Plain text reply');
  await until(() => f.flag('Plain text reply', room));
  await delay(30);
  assert.equal(voice.sttCalls.length, 0);
  assert.equal(voice.styleCalls.length, 0);
  assert.equal(voice.ttsCalls.length, 0);
  assert.equal(f.hs.uploaded.length, 0);
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 0);

  // Interleaved FIFO: voice note followed immediately by text message.
  voice.state.sttText = 'Voice prompt first';
  voice.state.styleContent = 'Spoken answer for the voice prompt.';
  await f.txn([f.audio(room, { url: clip }), f.message(room, 'Text prompt second')]);
  await until(() => f.actions.filter(action => action.type === 'agent.chat').length === 3);
  assert.deepEqual(f.actions.slice(-2).map(action => action.body), ['Voice prompt first', 'Text prompt second']);

  f.turn('lisa', 'Reply to voice prompt');
  f.turn('lisa', 'Reply to text prompt');
  await until(() => f.flag('Reply to text prompt', room));
  await until(() => f.hs.sent.filter(item => item.roomId === room && item.content.msgtype === 'm.audio').length === 1);
  await delay(30);
  assert.equal(voice.styleCalls.length, 1);
  assert.equal(voice.styleCalls[0].body.messages[1].content, 'Reply to voice prompt');
  assert.equal(voice.ttsCalls.length, 1);
  assert.equal(f.hs.uploaded.length, 1);
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 1);
});

function inboxAgentBinding(f, id) {
  return f.command('agent.attach', { id, expectedBindingRevision: 0, directory: `/trusted/${id}`,
    conversationId: `ses_${id}`, bindingId: `binding-${id}` });
}

function inboxAlert(f, agent, id, body) {
  return f.command('owner_message.send', { id, body, senderAgentId: agent.id, sourceConversationId: agent.conversationId,
    sourceBindingRevision: agent.bindingRevision }, node);
}

function inboxExecution(f, agent, id, originAgentId) {
  const task = f.command('task.create', { id: `task-${id}`, title: 'Fixture task' });
  const execution = f.command('execution.request', { id, taskId: task.id, taskRevision: task.revision, targetAgentId: agent.id,
    ...(originAgentId ? { originAgentId } : {}), instructions: 'Work' });
  return f.command('execution.admit', { id, expectedRevision: execution.revision, bindingId: agent.bindingId, runId: `run-${id}` }, node);
}

function inboxQuestion(f, agent, id, prompt, originAgentId) {
  const run = inboxExecution(f, agent, `exec-${id}`, originAgentId);
  return f.command('question.ask', { id, executionId: run.id, expectedRevision: run.revision, prompt }, node);
}

function registerVoiceClip(f) {
  const url = `mxc://${serverName}/owner-voice`;
  f.hs.media.set(url, { buffer: Buffer.from('OggS-owner-voice'), contentType: 'audio/ogg' });
  return url;
}

const directReply = eventId => ({ 'm.in_reply_to': { event_id: eventId } });
const roomVoiceNotes = (f, room) => f.hs.sent.filter(item => item.roomId === room && item.content.msgtype === 'm.audio');

test('Inbox alerts use the mapped voice, the default British voice for an unmapped agent, and custom personas', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig({ style: { personas: { milhouse: 'Calm infrastructure engineer.' } } }) });
  const room = f.dm('inbox');
  f.enrol('gmail-sweep', false);
  f.enrol('milhouse', false);
  for (const [index, [name, slug, persona]] of [
    ['lisa', 'lisa', /Lisa Simpson/],
    ['gmail-sweep', 'default', /British English/],
    ['milhouse', 'milhouse', /Calm infrastructure engineer/],
  ].entries()) {
    const agent = inboxAgentBinding(f, name);
    const body = `**Alert from ${name}**`;
    inboxAlert(f, agent, `alert-${name}`, body);
    const audio = await until(() => roomVoiceNotes(f, room)[index]);
    const alert = f.flag(body, room);
    assert.equal(alert.content.msgtype, 'm.text');
    assert.match(alert.content.formatted_body, /<strong>/);
    assert.ok(f.hs.sent.indexOf(alert) < f.hs.sent.indexOf(audio));
    assert.equal(audio.sender, mxid('inbox'));
    assert.deepEqual(audio.content['org.matrix.msc3245.voice'], {});
    assert.equal(voice.ttsCalls[index].body.voice, slug);
    const [system, user] = voice.styleCalls[index].body.messages;
    assert.match(system.content, persona);
    assert.ok(system.content.includes(`from ${name}`));
    assert.equal(user.content, `Agent update · ${name}\n\n${body}`);
  }
});

for (const forward of [false, true]) test(`Inbox ${forward ? 'forwarded' : 'owner-addressed'} question links text and audio and accepts a voice answer`, async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa', 'bart'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('inbox'), prompt = 'Which region?';
  const asked = inboxQuestion(f, inboxAgentBinding(f, 'lisa'), 'region', prompt, forward ? 'bart' : undefined);
  if (forward) {
    assert.equal(asked.addressedTo.id, 'bart');
    f.command('question.forward', { id: asked.id, expectedRevision: asked.revision, reason: 'Needs owner', agentId: 'bart' }, node);
  }
  const audio = await until(() => roomVoiceNotes(f, room)[0]);
  const written = f.flag(prompt, room);
  await until(() => new MatrixState(f.stateFile).getInboxQuestion(audio.eventId) === asked.id);
  assert.equal(new MatrixState(f.stateFile).getInboxQuestion(written.eventId), asked.id);
  assert.deepEqual(audio.content['org.matrix.msc3245.voice'], {});
  assert.equal(voice.ttsCalls[0].body.voice, 'lisa');
  assert.equal(voice.styleCalls[0].body.messages[1].content, prompt);

  if (forward) {
    await f.txn([f.message(room, '/mute')]);
    await until(() => f.flag('[inbox muted]', room));
  }
  const url = registerVoiceClip(f);
  voice.state.sttText = forward ? '🚀'.repeat(2100) : 'South Africa North';
  const root = forward ? written.eventId : audio.eventId;
  const relation = forward ? { rel_type: 'm.thread', event_id: root } :
    { rel_type: 'm.thread', event_id: '$unmapped', ...directReply(root) };
  await f.txn([f.audio(room, { url, 'm.relates_to': relation })]);
  const confirmed = await until(() => f.flag('✓ Answered', room));
  const echo = f.flag('🎙️', room);
  const answer = f.store.get('question', asked.id).answer.body;
  assert.equal(echo.content.body, `🎙️ ${answer}`);
  assert.equal(echo.content.msgtype, 'm.notice');
  assert.equal(echo.content['m.relates_to'].event_id, root);
  assert.equal(confirmed.content['m.relates_to'].event_id, root);
  assert.equal(confirmed.content.msgtype, forward ? 'm.notice' : 'm.text');
  assert.equal(f.store.get('execution', asked.executionId).state, 'continuation_ready');
  if (forward) {
    assert.ok(answer.endsWith('… [truncated]'));
    assert.ok(answer.length <= 4000 && answer.isWellFormed());
    assert.ok(Buffer.byteLength(JSON.stringify(echo.content)) <= 56_000);
  } else assert.equal(answer, voice.state.sttText);

  await f.txn([f.audio(room, { url, 'm.relates_to': directReply(written.eventId) })]);
  const closed = await until(() => f.flag('Question already answered or closed.', room));
  assert.equal(closed.content['m.relates_to'].event_id, written.eventId);
  assert.equal(closed.content.msgtype, forward ? 'm.notice' : 'm.text');
  assert.equal(voice.sttCalls.length, 1);
});

test('Inbox posts text and voice for execution failures, including settle and scheduled failures', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('inbox');
  const agent = inboxAgentBinding(f, 'lisa');
  const run = inboxExecution(f, agent, 'failed-settlement');
  f.command('execution.settle', { id: run.id, expectedRevision: run.revision, outcome: 'failed', evidence: 'Fixture failure' }, node);
  for (const [index, id] of ['failed-settlement', 'failed-event', 'failed-scheduled'].entries()) {
    if (index) f.store.event(index === 1 ? 'execution.failed' : 'execution.scheduled_failure',
      { id, state: 'failed', targetAgentId: agent.id }, node, id);
    const audio = await until(() => roomVoiceNotes(f, room)[index]);
    assert.equal(f.flag(`Execution failed: ${id}`, room).content.msgtype, 'm.text');
    assert.deepEqual(audio.content['org.matrix.msc3245.voice'], {});
    assert.equal(voice.ttsCalls[index].body.voice, 'lisa');
  }
});

for (const kind of ['text', 'voice']) test(`Inbox accepts a ${kind} reply before the question voice send responds`, async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('inbox'), sendResponse = Promise.withResolvers();
  f.hs.control.beforeSendResponse = event => event.roomId === room && event.content.msgtype === 'm.audio' ? sendResponse.promise : undefined;
  const asked = inboxQuestion(f, inboxAgentBinding(f, 'lisa'), 'answer-early', 'Is the send response delayed?');
  let audio;
  try {
    audio = await until(() => roomVoiceNotes(f, room)[0]);
    assert.equal(new MatrixState(f.stateFile).getInboxQuestion(audio.eventId), undefined);
    const reply = { 'm.relates_to': directReply(audio.eventId) };
    await f.txn([
      kind === 'voice' ? f.audio(room, { url: registerVoiceClip(f), ...reply }) : f.message(room, 'Yes, hold it', reply),
      f.message(f.dm('lisa'), 'Early reply transaction reached the gateway'),
    ]);
    await until(() => f.actions.some(action => action.body === 'Early reply transaction reached the gateway'));
    assert.equal(f.store.get('question', asked.id).status, 'open');
    assert.equal(voice.sttCalls.length, 0);
  } finally { sendResponse.resolve(); }
  const confirmed = await until(() => f.flag('✓ Answered', room));
  assert.equal(confirmed.content['m.relates_to'].event_id, audio.eventId);
  assert.equal(f.store.get('question', asked.id).answer.body, kind === 'voice' ? voice.state.sttText : 'Yes, hold it');
});

test('Inbox retains typing across overlapping synthesis and awaits the final reset on close', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('inbox'), agent = inboxAgentBinding(f, 'lisa');
  const first = Promise.withResolvers(), second = Promise.withResolvers(), reset = Promise.withResolvers();
  const typingCalls = () => f.hs.calls.filter(call => call.route.includes('/typing/') && call.user === mxid('inbox'));
  voice.state.ttsDelay = entry => (entry === voice.ttsCalls[0] ? first : second).promise;
  f.hs.control.before = call => call.route.includes('/typing/') && call.body?.typing === false ? reset.promise : undefined;
  let close, closed = false;
  try {
    inboxAlert(f, agent, 'first-typing', 'First Inbox synthesis');
    await until(() => voice.ttsCalls[0]);
    inboxAlert(f, agent, 'second-typing', 'Second Inbox synthesis');
    const active = await until(() => voice.ttsCalls[1]);
    first.resolve();
    await until(() => roomVoiceNotes(f, room)[0]);
    // Let the first send finish before checking that the other job still owns typing.
    await f.txn([f.message(room, '/unmute')]);
    await until(() => f.flag('[inbox unmuted]', room));
    assert.deepEqual(typingCalls().map(call => call.body.typing), [true, true]);

    close = f.gateway.close().then(() => { closed = true; });
    await until(() => active.aborted);
    await until(() => typingCalls().at(-1)?.body.typing === false);
    assert.equal(closed, false, 'closing must wait for the reset response');
    reset.resolve();
    await close;
    assert.deepEqual(typingCalls().map(call => call.body.typing), [true, true, false]);
    assert.equal(roomVoiceNotes(f, room).length, 1);
  } finally {
    first.resolve();
    second.resolve();
    reset.resolve();
    await close;
  }
});

test('a stalled Inbox typing reset cannot hold shutdown open', { timeout: 5000 }, async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const synthesis = Promise.withResolvers(), reset = Promise.withResolvers(), resetReceived = Promise.withResolvers();
  voice.state.ttsDelay = () => synthesis.promise;
  f.hs.control.before = call => {
    if (!call.route.includes('/typing/') || call.body.typing !== false) return;
    resetReceived.resolve();
    return reset.promise;
  };
  try {
    inboxAlert(f, inboxAgentBinding(f, 'lisa'), 'stalled-reset', 'Stall the typing reset');
    await until(() => voice.ttsCalls[0]);
    const close = f.gateway.close();
    await Promise.race([resetReceived.promise, close.then(() => assert.fail('shutdown skipped the typing reset'))]);
    await close;
  } finally {
    synthesis.resolve();
    reset.resolve();
  }
});

test('Inbox close resets applied typing after an already-issued start is applied', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('inbox'), sender = mxid('inbox');
  const key = `${sender}:${room}`;
  let close, startDelay;
  f.hs.control.before = call => {
    if (call.user !== sender || !call.route.includes('/typing/') || call.body.typing !== true) return;
    close = f.gateway.close();
    startDelay = delay(75);
    return startDelay;
  };
  inboxAlert(f, inboxAgentBinding(f, 'lisa'), 'delayed-typing', 'Close before typing applies');
  await until(() => close, 'close triggered by the typing request');
  await close;
  // The fake homeserver applies the start even if the caller cancelled its HTTP request.
  await startDelay;
  assert.equal(f.hs.appliedTyping.get(key), false);
  assert.equal(voice.styleCalls.length, 0);
  assert.equal(roomVoiceNotes(f, room).length, 0);
});

test('Inbox mute pre-empts outbound synthesis but lets in-flight owner replies finish, then unmute restores voice', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('inbox'), agent = inboxAgentBinding(f, 'lisa');
  inboxQuestion(f, agent, 'mute-question', 'Continue the deployment?');
  await until(() => roomVoiceNotes(f, room)[0]);
  const root = f.flag('Continue the deployment?', room).eventId;
  const url = registerVoiceClip(f);
  const tts = Promise.withResolvers(), stt = Promise.withResolvers();
  voice.state.ttsDelay = () => tts.promise;
  voice.state.sttDelay = () => stt.promise;
  try {
    inboxAlert(f, agent, 'abort-alert', 'Abort this alert voice');
    const synthesising = await until(() => voice.ttsCalls[1]);
    await f.txn([f.audio(room, { url, 'm.relates_to': directReply(root) })]);
    const transcribing = await until(() => voice.sttCalls[0]);
    await f.txn([f.message(room, '/mute')]);
    await until(() => synthesising.aborted);
    assert.equal(transcribing.aborted, false);
    assert.equal(f.flag('[inbox muted]', room), undefined, 'mute command is still queued behind the reply');
    stt.resolve();
    await until(() => f.flag('[inbox muted]', room));
    assert.equal(f.store.get('question', 'mute-question').answer.body, voice.state.sttText);
    assert.equal(roomVoiceNotes(f, room).length, 1);
    inboxAlert(f, agent, 'muted-alert', 'Muted alert');
    assert.equal((await until(() => f.flag('Muted alert', room))).content.msgtype, 'm.notice');
    await f.txn([f.message(room, '/unmute')]);
    await until(() => f.flag('[inbox unmuted]', room));
    assert.equal(voice.styleCalls.length, 2);
  } finally {
    tts.resolve();
    stt.resolve();
    voice.state.ttsDelay = null;
    voice.state.sttDelay = null;
  }
  inboxAlert(f, agent, 'restored-alert', 'Restored alert');
  await until(() => roomVoiceNotes(f, room)[1]);
});

test('Inbox voice opt-out leaves agent DM voice working', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig({ inboxVoice: false }) });
  const inbox = f.dm('inbox'), dm = f.dm('lisa'), url = registerVoiceClip(f);
  const asked = inboxQuestion(f, inboxAgentBinding(f, 'lisa'), 'no-audio', 'Still text?');
  const written = await until(() => f.flag('Still text?', inbox));
  await f.txn([f.audio(inbox, { url, 'm.relates_to': directReply(written.eventId) }), f.message(inbox, '/unmute')]);
  await until(() => f.flag('[inbox unmuted]', inbox));
  assert.equal(f.store.get('question', asked.id).status, 'open');
  assert.equal(voice.sttCalls.length, 0);
  assert.equal(voice.styleCalls.length, 0);
  await f.txn([f.audio(dm, { url })]);
  await until(() => f.actions.some(action => action.body === voice.state.sttText));
  f.turn('lisa', 'Agent DM voice still works');
  await until(() => roomVoiceNotes(f, dm)[0]);
  assert.equal(roomVoiceNotes(f, inbox).length, 0);
});

test('Inbox third-party invite cancels both voice directions and non-1:1 membership blocks new audio', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('inbox'), url = registerVoiceClip(f), agent = inboxAgentBinding(f, 'lisa');
  const asked = inboxQuestion(f, agent, 'membership', 'Private question?');
  const written = await until(() => f.flag('Private question?', room));
  await until(() => roomVoiceNotes(f, room)[0]);
  const tts = Promise.withResolvers(), stt = Promise.withResolvers();
  voice.state.ttsDelay = () => tts.promise;
  voice.state.sttDelay = () => stt.promise;
  const audio = () => f.audio(room, { url, 'm.relates_to': directReply(written.eventId) });
  try {
    inboxAlert(f, agent, 'alert-before-invite', 'Private alert');
    const synthesising = await until(() => voice.ttsCalls[1]);
    await f.txn([audio()]);
    const transcribing = await until(() => voice.sttCalls[0]);
    await f.txn([f.invite(room, 'third-party')]);
    await until(() => synthesising.aborted && transcribing.aborted);
  } finally {
    tts.resolve();
    stt.resolve();
    voice.state.ttsDelay = null;
    voice.state.sttDelay = null;
  }
  assert.equal(f.store.get('question', asked.id).status, 'open');
  f.hs.addMember(room, mxid('third-party'));
  inboxAlert(f, agent, 'blocked-alert', 'Text only after third party joined');
  const memberChecks = () => f.hs.calls.filter(call => call.user === mxid('inbox') && call.route.endsWith('/joined_members')).length;
  const previousChecks = memberChecks();
  const thread = { 'm.relates_to': directReply(written.eventId) };
  await f.txn([audio(), f.message(room, 'Text still answers', thread), audio(), f.message(room, '/unmute')]);
  await until(() => f.flag('[inbox unmuted]', room) && f.flag('Text only after third party joined', room));
  await until(() => memberChecks() >= previousChecks + 3);
  assert.equal(f.store.get('question', asked.id).answer.body, 'Text still answers');
  assert.equal(f.flag('Question already answered or closed.', room), undefined);
  assert.equal(f.flag('🎙️', room), undefined);
  assert.equal(voice.sttCalls.length, 1);
  assert.equal(voice.styleCalls.length, 2);
  assert.equal(roomVoiceNotes(f, room).length, 1);
});

test('third-party invites fence audio queued earlier in the same Matrix transaction', async t => {
  await t.test('Inbox question reply', async t => {
    const voice = await mockVoiceServices(t);
    const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
    const room = f.dm('inbox'), url = registerVoiceClip(f);
    const asked = inboxQuestion(f, inboxAgentBinding(f, 'lisa'), 'queued-invite', 'Keep this question open?');
    const written = await until(() => f.flag('Keep this question open?', room));

    await f.txn([f.audio(room, { url, 'm.relates_to': directReply(written.eventId) }), f.invite(room, 'third-party')]);
    await f.txn([f.message(room, '/unmute')]);
    await until(() => f.flag('[inbox unmuted]', room));

    assert.equal(voice.sttCalls.length, 0);
    assert.equal(f.flag('🎙️', room), undefined);
    assert.equal(f.store.get('question', asked.id).status, 'open');
  });

  await t.test('agent DM prompt', async t => {
    const voice = await mockVoiceServices(t);
    const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
    const room = f.dm('lisa'), url = registerVoiceClip(f);

    await f.txn([f.audio(room, { url }), f.invite(room, 'third-party')]);
    // The rejection notice proves the queue drained without dispatching a sentinel prompt or pre-empting queued audio.
    await f.txn([f.audio(room, { file: { url } })]);
    await until(() => f.flag('Encrypted voice notes are not supported', room));

    assert.equal(voice.sttCalls.length, 0);
    assert.equal(f.flag('🎙️', room), undefined);
    assert.equal(f.attempts.filter(action => action.type === 'agent.chat').length, 0);
  });
});

test('shared rooms ignore all audio and Inbox ignores flat audio unrelated to a question', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa', 'smithers'], undefined, { vox: voice.voxConfig() });
  const shared = `!shared-voice:${serverName}`;
  const inbox = f.dm('inbox');
  const clip = `mxc://${serverName}/ignored`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-ignored'), contentType: 'audio/ogg' });

  await f.txn([
    f.invite(shared, 'lisa'),
    f.invite(shared, 'smithers'),
    f.audio(shared, { url: clip }),
    f.message(shared, 'Shared text sentinel'),
    f.audio(inbox, { url: clip }),
    f.message(inbox, '/mute'),
  ]);
  await until(() => f.actions.some(action => action.body === 'Shared text sentinel') && f.flag('[inbox muted]', inbox));
  assert.equal(f.hs.calls.filter(call => call.route.startsWith('/_matrix/client/v1/media/download/')).length, 0);
  assert.equal(voice.sttCalls.length, 0);
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 0);
});

test('inbound voice guards handle offline nodes, encrypted media, oversized clips, STT failures and empty transcripts', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig({ maxInputBytes: 64 }) });
  const room = f.dm('lisa');
  const smallClip = `mxc://${serverName}/small`;
  const bigClip = `mxc://${serverName}/big`;
  f.hs.media.set(smallClip, { buffer: Buffer.from('OggS-small'), contentType: 'audio/ogg' });
  f.hs.media.set(bigClip, { buffer: Buffer.alloc(128, 0x41), contentType: 'audio/ogg' });

  // Offline node short-circuits before media download or STT.
  f.transport.connected = false;
  await f.txn([f.audio(room, { url: smallClip, 'm.relates_to': { rel_type: 'm.thread', event_id: '$off-thread' } })]);
  const offline = await until(() => f.flag('lisa is currently offline (node disconnected).', room));
  assert.equal(offline.content['m.relates_to'].event_id, '$off-thread');
  assert.equal(f.hs.calls.filter(call => call.route.startsWith('/_matrix/client/v1/media/download/')).length, 0);
  assert.equal(voice.sttCalls.length, 0);
  f.transport.connected = true;

  // Encrypted media (content.file without content.url).
  await f.txn([f.audio(room, { file: { url: smallClip, key: { k: 'secret' } } })]);
  const encryptedNotice = await until(() => f.flag('Encrypted voice notes are not supported — please send text.', room));
  assert.equal(encryptedNotice.content.msgtype, 'm.notice');

  // Header size > maxInputBytes short-circuits before download.
  await f.txn([f.audio(room, { url: smallClip, info: { size: 65, mimetype: 'audio/ogg' } })]);
  const headerTooBig = await until(() => f.flag('Voice note is too large to transcribe — please send text.', room));
  assert.equal(headerTooBig.content.msgtype, 'm.notice');
  assert.equal(f.hs.calls.filter(call => call.route.startsWith('/_matrix/client/v1/media/download/')).length, 0);

  // Actual downloaded size > maxInputBytes (no info.size header) triggers media_too_large.
  await f.txn([f.audio(room, { url: bigClip })]);
  await until(() => f.hs.sent.filter(item => item.content.body === 'Voice note is too large to transcribe — please send text.').length === 2);
  assert.equal(voice.sttCalls.length, 0);

  // Missing URL without encrypted file.
  await f.txn([f.audio(room, {})]);
  await until(() => f.hs.sent.filter(item => item.content.body === 'Could not transcribe that voice note — please send it as text.').length === 1);
  assert.equal(voice.sttCalls.length, 0);

  // STT HTTP 503 failure.
  voice.state.sttStatus = 503;
  await f.txn([f.audio(room, { url: smallClip })]);
  await until(() => f.hs.sent.filter(item => item.content.body === 'Could not transcribe that voice note — please send it as text.').length === 2);
  assert.equal(voice.sttCalls.length, 1);

  // Empty/whitespace STT transcript.
  voice.state.sttStatus = 200;
  voice.state.sttText = '   \n\t  ';
  await f.txn([f.audio(room, { url: smallClip })]);
  await until(() => f.hs.sent.filter(item => item.content.body === 'Could not transcribe that voice note — please send it as text.').length === 3);
  assert.equal(voice.sttCalls.length, 2);

  // m.replace edit of an m.audio event is ignored completely (verified with a normal m.text sentinel, not /stop).
  await f.txn([
    f.audio(room, { url: smallClip, 'm.relates_to': { rel_type: 'm.replace', event_id: '$orig' } }),
    f.message(room, 'Text sentinel after audio edit'),
  ]);
  await until(() => f.actions.some(action => action.type === 'agent.chat' && action.body === 'Text sentinel after audio edit'));
  assert.equal(voice.sttCalls.length, 2);
  assert.deepEqual(f.actions.filter(action => action.type === 'agent.chat').map(action => action.body), ['Text sentinel after audio edit']);
});

test('/stop aborts in-flight STT without error notice, and transcribed slash commands dispatch as normal prompts', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const clip = `mxc://${serverName}/cmdclip`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-cmd'), contentType: 'audio/ogg' });

  // /stop while STT is in flight aborts transcription, sends no error notice and does not dispatch.
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  voice.state.sttDelay = async () => { entered.resolve(); await release.promise; };
  try {
    await f.txn([f.audio(room, { url: clip })]);
    await entered.promise;
    await f.txn([f.message(room, '/stop')]);
    await until(() => f.flag('[stopped queued messages]', room));
    await until(() => voice.sttCalls[0].aborted);
  } finally {
    release.resolve();
    voice.state.sttDelay = null;
  }
  await delay(30);
  assert.equal(f.actions.filter(action => action.type === 'agent.chat').length, 0);
  assert.equal(f.hs.sent.some(item => item.content.body.includes('Could not transcribe')), false);

  // Transcribed /disconnect and /stop are dispatched as ordinary prompts, never disabling or stopping.
  const stopsBefore = f.actions.filter(action => action.type === 'agent.stop').length;
  voice.state.sttText = '/disconnect';
  await f.txn([f.audio(room, { url: clip })]);
  await until(() => f.actions.some(action => action.type === 'agent.chat' && action.body === '/disconnect'));
  assert.equal(f.store.get('agent', 'lisa').remote, true);
  assert.equal(f.flag('[disconnected from Matrix]', room), undefined);

  voice.state.sttText = '/stop';
  await f.txn([f.audio(room, { url: clip })]);
  await until(() => f.actions.some(action => action.type === 'agent.chat' && action.body === '/stop'));
  assert.equal(f.actions.filter(action => action.type === 'agent.stop').length, stopsBefore);
});

test('style LLM outage falls back to deterministic speech cleaning, while TTS and upload outages degrade silently', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const clip = `mxc://${serverName}/fallback`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-fb'), contentType: 'audio/ogg' });

  // 1. Style LLM returns 500 -> deterministic sanitised text still synthesises and posts m.audio.
  voice.state.styleStatus = 500;
  voice.state.sttText = 'Summarise release';
  await f.txn([f.audio(room, { url: clip })]);
  await until(() => f.actions.some(action => action.body === 'Summarise release'));
  f.turn('lisa', '# Release\n\n**All checks passed** *sighs* 🚀');
  const fallbackAudio = await until(() => f.hs.sent.find(item => item.roomId === room && item.content.msgtype === 'm.audio'));
  assert.equal(voice.ttsCalls.length, 1);
  assert.equal(voice.ttsCalls[0].body.input, 'Release All checks passed');
  assert.equal(fallbackAudio.content.url, f.hs.uploaded[0].mxcUrl);

  // 2. TTS outage (503) degrades silently with full m.text intact.
  voice.state.styleStatus = 200;
  voice.state.ttsStatus = 503;
  voice.state.sttText = 'Check TTS outage';
  await f.txn([f.audio(room, { url: clip })]);
  await until(() => f.actions.some(action => action.body === 'Check TTS outage'));
  f.turn('lisa', 'Text reply during TTS outage');
  await until(() => f.flag('Text reply during TTS outage', room));
  await until(() => voice.ttsCalls.length === 2);
  await delay(30);
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 1);
  assert.equal(f.hs.sent.some(item => item.content.body.includes('Could not transcribe')), false);

  // 3. Matrix media upload outage (500) degrades silently with full m.text intact.
  voice.state.ttsStatus = 200;
  f.hs.control.upload = () => [500, { errcode: 'M_UNKNOWN' }];
  voice.state.sttText = 'Check upload outage';
  await f.txn([f.audio(room, { url: clip })]);
  await until(() => f.actions.some(action => action.body === 'Check upload outage'));
  f.turn('lisa', 'Text reply during upload outage');
  await until(() => f.flag('Text reply during upload outage', room));
  await until(() => f.hs.calls.filter(call => call.route === '/_matrix/media/v3/upload').length === 2);
  await delay(30);
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 1);
  assert.equal(f.hs.sent.some(item => item.content.body.includes('Could not')), false);
});

test('disabling an agent or /disconnect cancels in-flight outbound voice synthesis so no late m.audio is posted', async t => {
  for (const mode of ['disable', 'disconnect']) {
    await t.test(mode, async t => {
      const voice = await mockVoiceServices(t);
      const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
      const room = f.dm('lisa');
      const clip = `mxc://${serverName}/cancel-${mode}`;
      f.hs.media.set(clip, { buffer: Buffer.from('OggS-cancel'), contentType: 'audio/ogg' });

      const ttsStarted = Promise.withResolvers();
      const releaseTts = Promise.withResolvers();
      voice.state.ttsDelay = async () => { ttsStarted.resolve(); await releaseTts.promise; };
      try {
        await f.txn([f.audio(room, { url: clip })]);
        await until(() => f.actions.some(action => action.type === 'agent.chat'));
        f.turn('lisa', 'Written reply delivered before cancellation');
        await until(() => f.flag('Written reply delivered before cancellation', room));
        await ttsStarted.promise;
        if (mode === 'disable') {
          f.command('agent.remote', { id: 'lisa', enabled: false });
        } else {
          await f.txn([f.message(room, '/disconnect')]);
          await until(() => f.store.get('agent', 'lisa').remote === false);
        }
        await until(() => voice.ttsCalls[0].aborted);
      } finally {
        releaseTts.resolve();
        voice.state.ttsDelay = null;
      }
      await delay(30);
      assert.equal(f.hs.uploaded.length, 0);
      assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 0);
    });
  }
});

test('Cloudflare Access credentials from cloudflareAccessFile are sent end-to-end to both vox and vox.style', async t => {
  const voice = await mockVoiceServices(t);
  const cfDir = temp(t);
  const cfFile = join(cfDir, 'cf-access.env');
  writeFileSync(cfFile, 'CF_ACCESS_CLIENT_ID=e2e-client-id.access\nCF_ACCESS_CLIENT_SECRET=e2e-client-secret\n', { mode: 0o600 });
  const f = await fixture(t, ['smithers'], undefined, {
    vox: voice.voxConfig({ cloudflareAccessFile: cfFile, echoTranscript: false }),
  });
  const room = f.dm('smithers');
  const clip = `mxc://${serverName}/cfclip`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-cf'), contentType: 'audio/ogg' });

  await f.txn([f.audio(room, { url: clip })]);
  await until(() => f.actions.some(action => action.type === 'agent.chat'));
  f.turn('smithers', 'All contingencies prepared.');
  await until(() => f.hs.sent.find(item => item.roomId === room && item.content.msgtype === 'm.audio'));

  assert.equal(f.hs.sent.some(item => item.content.body.startsWith('🎙️')), false, 'echoTranscript: false suppresses transcript notice');
  assert.equal(voice.sttCalls.length, 1);
  assert.equal(voice.styleCalls.length, 1);
  assert.equal(voice.ttsCalls.length, 1);
  for (const call of [voice.sttCalls[0], voice.styleCalls[0], voice.ttsCalls[0]]) {
    assert.equal(call.headers['cf-access-client-id'], 'e2e-client-id.access');
    assert.equal(call.headers['cf-access-client-secret'], 'e2e-client-secret');
  }
});

test('/stop invalidates voiceReply on an already-submitted OpenCode prompt while preserving streamed m.text', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const clip = `mxc://${serverName}/stop-active-turn`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-active'), contentType: 'audio/ogg' });

  await f.txn([f.audio(room, { url: clip })]);
  const chat = await until(() => f.actions.find(action => action.type === 'agent.chat'));
  const promptMessageID = `msg_${chat.id}`;
  f.emit('lisa',
    f.v2('lisa', 'relay.route.activated', { chatId: chat.id, roomId: room, threadRoot: null, promptMessageID }),
    f.v2('lisa', 'session.inbox.delivered', { inboxID: promptMessageID }),
    f.v2('lisa', 'session.step.started', { assistantMessageID: 'msg-active' }));

  // Owner sends /stop while OpenCode is already executing the voice prompt.
  await f.txn([f.message(room, '/stop')]);
  await until(() => f.flag('[stopped queued messages]', room));

  // OpenCode finishes its already-started turn: m.text still lands, but voice reply is suppressed.
  f.emit('lisa',
    f.v2('lisa', 'session.text.ended', { assistantMessageID: 'msg-active', ordinal: 0, text: 'Streamed text still lands.' }),
    f.v2('lisa', 'session.step.ended', { assistantMessageID: 'msg-active', finish: 'stop' }));
  await until(() => f.flag('Streamed text still lands.', room));
  await delay(40);
  assert.equal(voice.styleCalls.length, 0);
  assert.equal(voice.ttsCalls.length, 0);
  assert.equal(f.hs.uploaded.length, 0);
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 0);

  // A subsequent fresh voice note after /stop still produces a voice reply normally.
  voice.state.sttText = 'Fresh prompt after stop';
  await f.txn([f.audio(room, { url: clip })]);
  await until(() => f.actions.some(action => action.type === 'agent.chat' && action.body === 'Fresh prompt after stop'));
  f.turn('lisa', 'Fresh reply after stop');
  await until(() => f.hs.sent.filter(item => item.roomId === room && item.content.msgtype === 'm.audio').length === 1);
});

test('/disconnect in a DM pre-empts in-flight STT immediately before disabling and dispatches zero prompts', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const clip = `mxc://${serverName}/disconnect-preempt`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-preempt'), contentType: 'audio/ogg' });

  const sttEntered = Promise.withResolvers();
  const sttGate = Promise.withResolvers();
  voice.state.sttDelay = async () => { sttEntered.resolve(); await sttGate.promise; };
  try {
    await f.txn([f.audio(room, { url: clip })]);
    await sttEntered.promise;
    await f.txn([f.message(room, '/disconnect')]);
    // STT abort MUST fire before the mock gate is released.
    await until(() => voice.sttCalls[0].aborted, 'in-flight STT aborted by /disconnect before gate release');
    await until(() => f.store.get('agent', 'lisa').remote === false, 'agent disabled by /disconnect');
  } finally {
    sttGate.resolve();
    voice.state.sttDelay = null;
  }
  assert.equal(f.actions.filter(action => action.type === 'agent.chat').length, 0);
  assert.equal(f.hs.sent.some(item => item.content.body.includes('Could not transcribe')), false);
});

test('long transcripts budget echo notices within 56000 UTF-8 bytes and dispatch the exact echoed prefix', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const clip = `mxc://${serverName}/long-transcript`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-long'), contentType: 'audio/ogg' });

  // 1. 24,000-character CJK transcript (hits 10,000-char prompt cap while keeping notice well under 56,000 UTF-8 bytes).
  voice.state.sttText = '漢'.repeat(24_000);
  const threadRoot = '$long-thread';
  await f.txn([f.audio(room, { url: clip, 'm.relates_to': { rel_type: 'm.thread', event_id: threadRoot } })]);
  const cjkChat = await until(() => f.actions.find(action => action.type === 'agent.chat'));
  const cjkNotice = await until(() => f.hs.sent.find(item => item.roomId === room && item.content.msgtype === 'm.notice' && item.content.body.startsWith('🎙️ ')));
  assert.ok(Buffer.byteLength(JSON.stringify(cjkNotice.content), 'utf8') <= 56_000);
  assert.ok(cjkNotice.content.body.endsWith('… [truncated]'));
  const cjkPrefix = cjkNotice.content.body.slice('🎙️ '.length, -'… [truncated]'.length);
  assert.equal(cjkChat.body, cjkPrefix);
  assert.equal(cjkChat.body.length, 10_000);
  assert.equal(cjkChat.body.isWellFormed(), true);

  // 2. 10,000 JSON-escaped control chars (~60,000 UTF-8 bytes serialized): hits 56,000-byte PDU budget before 10,000 chars.
  voice.state.sttText = '\u0001'.repeat(10_000);
  await f.txn([f.audio(room, { url: clip })]);
  const byteChat = await until(() => f.actions.filter(action => action.type === 'agent.chat')[1]);
  const byteNotice = await until(() => f.hs.sent.filter(item => item.roomId === room && item.content.msgtype === 'm.notice' && item.content.body.startsWith('🎙️ '))[1]);
  assert.ok(Buffer.byteLength(JSON.stringify(byteNotice.content), 'utf8') <= 56_000);
  assert.ok(byteNotice.content.body.endsWith('… [truncated]'));
  const bytePrefix = byteNotice.content.body.slice('🎙️ '.length, -'… [truncated]'.length);
  assert.equal(byteChat.body, bytePrefix);
  assert.ok(byteChat.body.length > 0 && byteChat.body.length < 10_000);
});

test('strict 1:1 DM membership blocks inbound voice and suppresses outbound voice when a third user joins', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const guest = mxid('guest');
  const clip = `mxc://${serverName}/strict-dm`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-strict'), contentType: 'audio/ogg' });

  // 1a. Provisioned DM with a 3rd joined user ignores inbound m.audio completely.
  f.hs.addMember(room, guest);
  await f.txn([f.audio(room, { url: clip }), f.message(room, 'Text sentinel in 3-member DM')]);
  await until(() => f.actions.some(action => action.type === 'agent.chat' && action.body === 'Text sentinel in 3-member DM'));
  assert.equal(f.hs.calls.filter(call => call.route.startsWith('/_matrix/client/v1/media/download/')).length, 0);
  assert.equal(voice.sttCalls.length, 0);
  assert.equal(f.hs.sent.some(item => item.content.body.startsWith('🎙️')), false);
  assert.equal(f.hs.sent.some(item => item.content.body.includes('Could not transcribe')), false);
  assert.equal(f.actions.filter(action => action.type === 'agent.chat').length, 1);

  // 1b. Agent-only DM (owner not joined) also fails strict 1:1 membership check.
  f.hs.removeMember(room, guest);
  f.hs.removeMember(room, ownerMxid);
  await f.txn([f.audio(room, { url: clip }), f.message(room, 'Text sentinel in agent-only DM')]);
  await until(() => f.actions.some(action => action.type === 'agent.chat' && action.body === 'Text sentinel in agent-only DM'));
  assert.equal(f.hs.calls.filter(call => call.route.startsWith('/_matrix/client/v1/media/download/')).length, 0);
  assert.equal(voice.sttCalls.length, 0);
  assert.equal(f.hs.sent.some(item => item.content.body.startsWith('🎙️')), false);
  assert.equal(f.actions.filter(action => action.type === 'agent.chat').length, 2);

  // Restore strict 1:1 membership.
  f.hs.addMember(room, ownerMxid);

  // 2. Third user joining mid-turn (via m.room.member join + homeserver membership) cancels outbound voice while m.text lands.
  voice.state.sttText = 'Voice prompt before third user joins';
  await f.txn([f.audio(room, { url: clip })]);
  const chat = await until(() => f.actions.find(action => action.type === 'agent.chat' && action.body === 'Voice prompt before third user joins'));
  const promptMessageID = `msg_${chat.id}`;
  f.emit('lisa',
    f.v2('lisa', 'relay.route.activated', { chatId: chat.id, roomId: room, threadRoot: null, promptMessageID }),
    f.v2('lisa', 'session.inbox.delivered', { inboxID: promptMessageID }),
    f.v2('lisa', 'session.step.started', { assistantMessageID: 'msg-mid-join' }));

  f.hs.addMember(room, guest);
  await f.txn([f.event('m.room.member', room, { membership: 'join' }, { sender: guest, state_key: guest })]);

  f.emit('lisa',
    f.v2('lisa', 'session.text.ended', { assistantMessageID: 'msg-mid-join', ordinal: 0, text: 'Text still arrives after guest join' }),
    f.v2('lisa', 'session.step.ended', { assistantMessageID: 'msg-mid-join', finish: 'stop' }));
  await until(() => f.flag('Text still arrives after guest join', room));
  await delay(40);
  assert.equal(voice.styleCalls.length, 0);
  assert.equal(voice.ttsCalls.length, 0);
  assert.equal(f.hs.uploaded.length, 0);
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 0);

  // 3. Even if a 3rd member joins silently between synthesise and uploadMedia (no member event yet), pre-upload check blocks upload/send.
  f.hs.removeMember(room, guest);
  voice.state.sttText = 'Voice prompt before silent third member';
  const ttsEntered = Promise.withResolvers();
  const ttsRelease = Promise.withResolvers();
  voice.state.ttsDelay = async () => { ttsEntered.resolve(); await ttsRelease.promise; };
  try {
    await f.txn([f.audio(room, { url: clip })]);
    const chat3 = await until(() => f.actions.find(action => action.type === 'agent.chat' && action.body === 'Voice prompt before silent third member'));
    const typingOffBefore = f.hs.calls.filter(call => call.route.includes('/typing/') && call.body?.typing === false).length;
    const prompt3 = `msg_${chat3.id}`;
    f.emit('lisa',
      f.v2('lisa', 'relay.route.activated', { chatId: chat3.id, roomId: room, threadRoot: null, promptMessageID: prompt3 }),
      f.v2('lisa', 'session.inbox.delivered', { inboxID: prompt3 }),
      f.v2('lisa', 'session.step.started', { assistantMessageID: 'msg-silent-join' }),
      f.v2('lisa', 'session.text.ended', { assistantMessageID: 'msg-silent-join', ordinal: 0, text: 'Text arrives before silent third member' }),
      f.v2('lisa', 'session.step.ended', { assistantMessageID: 'msg-silent-join', finish: 'stop' }));
    await until(() => f.flag('Text arrives before silent third member', room));
    await ttsEntered.promise;
    f.hs.addMember(room, guest);
    ttsRelease.resolve();
    await until(() => f.hs.calls.filter(call => call.route.includes('/typing/') && call.body?.typing === false).length > typingOffBefore,
      'voice reply task cleaned up after pre-upload membership rejection');
  } finally {
    ttsRelease.resolve();
    voice.state.ttsDelay = null;
  }
  assert.equal(voice.ttsCalls.length, 1);
  assert.equal(f.hs.uploaded.length, 0);
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 0);
});

test('silent third member added during in-flight STT blocks transcript echo and prompt dispatch', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const guest = mxid('guest');
  const clip = `mxc://${serverName}/silent-stt`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-silent-stt'), contentType: 'audio/ogg' });

  const sttEntered = Promise.withResolvers();
  const sttRelease = Promise.withResolvers();
  voice.state.sttDelay = async () => { sttEntered.resolve(); await sttRelease.promise; };
  try {
    await f.txn([f.audio(room, { url: clip })]);
    await sttEntered.promise;
    // Third member joins on the homeserver without delivering an appservice m.room.member event.
    f.hs.addMember(room, guest);
    sttRelease.resolve();
    await f.txn([f.message(room, 'Post-STT sentinel')]);
    await until(() => f.actions.some(action => action.type === 'agent.chat' && action.body === 'Post-STT sentinel'));
  } finally {
    sttRelease.resolve();
    voice.state.sttDelay = null;
  }
  assert.equal(voice.sttCalls.length, 1);
  assert.equal(f.hs.sent.some(item => item.content.body.startsWith('🎙️')), false);
  assert.deepEqual(f.actions.filter(action => action.type === 'agent.chat').map(action => action.body), ['Post-STT sentinel']);
});

test('silent third member added during in-flight uploadMedia blocks outbound m.audio while keeping m.text', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const guest = mxid('guest');
  const clip = `mxc://${serverName}/silent-upload`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-silent-up'), contentType: 'audio/ogg' });

  const uploadEntered = Promise.withResolvers();
  const uploadRelease = Promise.withResolvers();
  f.hs.control.upload = async () => {
    uploadEntered.resolve();
    await uploadRelease.promise;
    return [200, { content_uri: `mxc://${serverName}/silent-uploaded-1` }];
  };
  try {
    await f.txn([f.audio(room, { url: clip })]);
    await until(() => f.actions.some(action => action.type === 'agent.chat'));
    const typingOffBefore = f.hs.calls.filter(call => call.route.includes('/typing/') && call.body?.typing === false).length;
    f.turn('lisa', 'Text reply delivered before upload finishes');
    await until(() => f.flag('Text reply delivered before upload finishes', room));
    await uploadEntered.promise;
    // Third member joins on the homeserver while uploadMedia is in flight (no appservice event).
    f.hs.addMember(room, guest);
    uploadRelease.resolve();
    await until(() => f.hs.calls.filter(call => call.route.includes('/typing/') && call.body?.typing === false).length > typingOffBefore,
      'outbound voice reply exited after pre-send membership re-check');
  } finally {
    uploadRelease.resolve();
    f.hs.control.upload = null;
  }
  assert.equal(f.hs.calls.filter(call => call.route === '/_matrix/media/v3/upload').length, 1);
  assert.ok(f.flag('Text reply delivered before upload finishes', room));
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 0);
});

test('gateway.close() aborts in-flight downloadMedia cleanly without calling STT or dispatching', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const clip = `mxc://${serverName}/held-download`;

  const downloadEntered = Promise.withResolvers();
  const downloadGate = Promise.withResolvers();
  let downloadAborted = false;
  f.hs.control.download = async ({ res }) => {
    res.once('close', () => { if (!res.writableEnded) downloadAborted = true; });
    downloadEntered.resolve();
    res.writeHead(200, { 'Content-Type': 'audio/ogg' });
    res.flushHeaders();
    await downloadGate.promise;
    if (!res.destroyed && !res.writableEnded) res.end(Buffer.from('OggS-late'));
    return 'handled';
  };
  try {
    await f.txn([f.audio(room, { url: clip })]);
    await downloadEntered.promise;
    await f.gateway.close();
    await until(() => downloadAborted, 'in-flight media download aborted on gateway close');
  } finally {
    downloadGate.resolve();
    f.hs.control.download = null;
  }
  assert.equal(downloadAborted, true);
  assert.equal(voice.sttCalls.length, 0);
  assert.equal(f.actions.filter(action => action.type === 'agent.chat').length, 0);
});

test('node disconnect between synthesise and uploadMedia prevents media upload and m.audio send', async t => {
  const voice = await mockVoiceServices(t);
  const f = await fixture(t, ['lisa'], undefined, { vox: voice.voxConfig() });
  const room = f.dm('lisa');
  const clip = `mxc://${serverName}/node-disconnect`;
  f.hs.media.set(clip, { buffer: Buffer.from('OggS-disc'), contentType: 'audio/ogg' });

  const req = { setTimeout() {} };
  const sse = Object.assign(new EventEmitter(), { setTimeout() {}, writeHead() {}, write() {}, end() { this.emit('finish'); } });
  f.streamHub.attachNodeStream(node.id, req, sse);

  const ttsEntered = Promise.withResolvers();
  const ttsRelease = Promise.withResolvers();
  voice.state.ttsDelay = async () => { ttsEntered.resolve(); await ttsRelease.promise; };
  try {
    await f.txn([f.audio(room, { url: clip })]);
    await until(() => f.actions.some(action => action.type === 'agent.chat'));
    const typingOffBefore = f.hs.calls.filter(call => call.route.includes('/typing/') && call.body?.typing === false).length;
    f.turn('lisa', 'Written reply before node disconnect');
    await until(() => f.flag('Written reply before node disconnect', room));
    await ttsEntered.promise;
    // Disconnect node SSE while TTS finishes so synthesise resolves right after disconnect.
    sse.emit('close');
    ttsRelease.resolve();
    await until(() => f.hs.calls.filter(call => call.route.includes('/typing/') && call.body?.typing === false).length > typingOffBefore,
      'outbound voice reply exited cleanly after node disconnect');
  } finally {
    ttsRelease.resolve();
    voice.state.ttsDelay = null;
  }
  assert.equal(voice.ttsCalls.length, 1);
  assert.equal(voice.ttsCalls[0].aborted, false);
  assert.equal(f.hs.calls.filter(call => call.route === '/_matrix/media/v3/upload').length, 0);
  assert.equal(f.hs.uploaded.length, 0);
  assert.equal(f.hs.sent.filter(item => item.content.msgtype === 'm.audio').length, 0);
});
