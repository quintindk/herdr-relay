import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { NativeOpenCodeV2 } from '../packages/opencode-relay/native.mjs';
import { deleteStaleAgents, DEFAULT_AGE_OUT_DELETE_DAYS, DEFAULT_AGE_OUT_PRESENCE_FRESH_MS } from '../src/agent-lifecycle.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { BackendStore } from '../src/backend-store.mjs';
import { interactiveCapacity } from '../src/interactive-capacity.mjs';
import { nativeBoard } from '../src/native-board.mjs';
import { NativeReceivers } from '../src/native-receivers.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { bindingPresence, createHerdrSnapshotCache, DEFAULT_OFFLINE_AFTER_MS, publishHerdrInventory, readOpenHerdrSessions,
  resolveLiveHerdrSockets, resolveHerdrSocket } from '../src/node-discovery.mjs';
import { nodeHeartbeat } from '../src/node-heartbeat.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { inspectDatabase } from '../src/upgrade-safety.mjs';

const owner = { type: 'user', id: 'owner' }, node = { type: 'node', id: 'node' };
const nowMs = Date.parse('2026-12-08T09:00:00Z'), day = 86_400_000;
const iso = ms => new Date(ms).toISOString();
const lastActivityAt = iso(nowMs - 7 * day);
const temp = t => {
  const root = mkdtempSync('/tmp/opencode/relay-presence-aging-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const writes = store => store.db.prepare('SELECT total_changes() AS n').get().n;
const openCodeEntry = value => ({ agent: 'opencode', agent_session: { agent: 'opencode', kind: 'id', value } });
const snapshot = agents => ({ protocol: 22, agents, panes: [], tabs: [], workspaces: [] });
const replySnapshot = agents => (socket, { id, method }) => {
  assert.equal(method, 'session.snapshot');
  socket.end(`${JSON.stringify({ id, result: { snapshot: snapshot(agents) } })}\n`);
};
async function listenHerdr(t, path, reply) {
  const server = createServer(socket => socket.once('data', data => reply(socket, JSON.parse(data))));
  server.listen(path);
  await once(server, 'listening');
  const close = () => server.listening && new Promise(resolve => server.close(resolve));
  t.after(close);
  return { path, close };
}

function fixture(t, store) {
  if (!store) {
    store = new BackendStore(':memory:');
    t.after(() => store.close());
  }
  let key = 0;
  const command = (actor, action, payload) => store.command(actor, { key: `command:${++key}`, action, payload });
  command(owner, 'node.enrol', { id: node.id, name: 'Remote node' });
  const enrol = (id, options = {}) => command(owner, 'agent.enrol', {
    id, nodeId: node.id, name: id, directory: `/workspace/${id}`, ...options,
  });
  const attach = agent => command(owner, 'agent.attach', { id: agent.id, directory: agent.directory, bindingId: `binding-${agent.id}`,
    conversationId: `ses_${agent.id}`, expectedBindingRevision: agent.bindingRevision });
  const advertise = (id, patch = {}) => {
    const agent = store.get('agent', id);
    return command({ type: 'node', id: agent.nodeId }, 'agent.advertise', { id, expectedRevision: agent.revision, availability: 'offline',
      ...(agent.conversationId ? { conversationId: agent.conversationId, bindingRevision: agent.bindingRevision } : {}), ...patch });
  };
  const stale = (id, options, presence = {}) => {
    const agent = attach(enrol(id, options));
    heartbeat(agent.nodeId);
    return advertise(id, { inHerdr: false, lastActivityAt, ...presence });
  };
  const heartbeat = (id = node.id) => command({ type: 'node', id }, 'node.heartbeat', { id });
  return { store, command, enrol, attach, advertise, stale, heartbeat };
}

test('native presence verifies once, reads active once and normalises session timestamps', async () => {
  const identity = { sessionId: 'ses_chat', projectId: 'project', directory: '/workspace', createdAt: nowMs - 8 * day };
  const calls = [];
  const time = { created: identity.createdAt };
  let active = { ses_elsewhere: {} };
  const native = new NativeOpenCodeV2({ session: {
    get: async options => {
      calls.push(['get', options]);
      return { id: identity.sessionId, projectID: identity.projectId, location: { directory: identity.directory }, time };
    },
    active: async () => { calls.push(['active']); return active; },
  } }, identity);
  for (const [updated, idle, expectedUpdated, expectedIdle, availability] of [
    [nowMs, { epochMilliseconds: nowMs - 1000 }, iso(nowMs), iso(nowMs - 1000), 'available'],
    ['2026-12-08T11:00:00+02:00', nowMs, iso(nowMs), iso(nowMs), 'busy'],
    [{ epochMilliseconds: nowMs }, '2026-12-08T09:00:00Z', iso(nowMs), iso(nowMs), 'available'],
    ['2026-12-08T07:00:00.123456789-02:00', '2024-02-29T00:00:00.1Z', iso(nowMs + 123), '2024-02-29T00:00:00.100Z', 'available'],
    ['0', '1999', null, null, 'available'],
    ['2026-02-30T00:00:00Z', 0, null, null, 'available'],
    [-1, { epochMilliseconds: 0 }, null, null, 'available'],
    ['1970-01-01T00:00:00Z', '1970-01-01T01:00:00+01:00', null, null, 'available'],
    [NaN, Number.MAX_VALUE, null, null, 'available'],
    [{ epochMilliseconds: '1234' }, 'not-a-date', null, null, 'available'],
    [undefined, null, null, null, 'available'],
  ]) {
    Object.assign(time, { updated, idle });
    active = availability === 'busy' ? { [identity.sessionId]: null } : { ses_elsewhere: {} };
    assert.deepEqual(await native.presence(), { availability, updatedAt: expectedUpdated, idleAt: expectedIdle });
    assert.deepEqual(calls.splice(0), [['get', { sessionID: identity.sessionId }], ['active']]);
  }
});

test('Herdr socket resolution honours priority and only an authoritative snapshot establishes absence', async t => {
  const root = temp(t), home = join(root, 'home'), xdg = join(root, 'xdg');
  const plainFile = join(root, 'ordinary-file'), missing = join(root, 'nonexistent.sock');
  writeFileSync(plainFile, 'not a socket');
  for (const dir of [join(xdg, 'herdr'), join(home, '.config', 'herdr')]) mkdirSync(dir, { recursive: true });
  const open = async (path, reply) => (await listenHerdr(t, path, reply)).path;
  const reply = replySnapshot(['ses_chat', 'ses_chat', 'ses_other'].map(openCodeEntry).concat({ agent: 'codex' }));
  const first = await open(join(root, 'first.sock'), reply);
  const second = await open(join(root, 'second.sock'), reply);
  const driver = await open(join(root, 'driver.sock'), socket => socket.end('malformed\n'));
  const envSocket = await open(join(root, 'env.sock'), reply);
  const defaultXdg = await open(join(xdg, 'herdr', 'herdr.sock'), reply);
  const defaultHome = await open(join(home, '.config', 'herdr', 'herdr.sock'), reply);
  const receivers = { list(prefix) {
    assert.equal(prefix, 'interactive-driver');
    return [plainFile, 'relative.sock', driver, driver].map(herdrSocketPath => ({ herdrSocketPath }));
  } };
  const env = { HERDR_SOCKET_PATH: envSocket, XDG_CONFIG_HOME: xdg };
  const config = { herdr: { socketPath: first }, interactive: { herdrSocketPath: second } };
  assert.equal(resolveHerdrSocket(config, receivers, { env, home }), first);
  config.herdr.socketPath = plainFile;
  assert.equal(resolveHerdrSocket(config, receivers, { env, home }), second);
  config.interactive.herdrSocketPath = missing;
  assert.equal(resolveHerdrSocket(config, receivers, { env, home }), driver);
  assert.equal(resolveHerdrSocket(config, null, { env, home }), envSocket);
  assert.equal(resolveHerdrSocket(config, null, { env: { XDG_CONFIG_HOME: xdg }, home }), defaultXdg);
  assert.equal(resolveHerdrSocket(config, null, { env: {}, home }), defaultHome);
  assert.equal(resolveHerdrSocket(config, null, { env: {}, home: root }), null);
  assert.deepEqual(await readOpenHerdrSessions(first), new Set(['ses_chat', 'ses_other']));
  assert.deepEqual(await readOpenHerdrSessions(first, async () => snapshot([])), new Set());
  assert.equal(await readOpenHerdrSessions(null, () => assert.fail('No socket to read')), null);
  for (const path of [missing, driver]) assert.equal(await readOpenHerdrSessions(path), null);
  assert.equal(await readOpenHerdrSessions(first, async () => { throw Error('Timed out'); }), null);
});

test('any unidentifiable OpenCode entry or malformed Herdr record makes absence unknown', async () => {
  const entry = openCodeEntry('ses_chat');
  const binding = { interactive: true, identity: { sessionId: 'ses_chat' },
    native: { presence: async () => ({ availability: 'available', updatedAt: lastActivityAt }) } };
  for (const [inventory, expected, inHerdr, availability] of [
    [snapshot([]), new Set(), false, 'offline'],
    [snapshot([entry, { agent: 'codex' }]), new Set(['ses_chat']), true, 'available'],
    [snapshot([{ ...entry, agent_session: { kind: 'id', value: 'ses_chat' } }]), new Set(['ses_chat']), true, 'available'],
    ...[{}, { agents: [] }, { ...snapshot([]), protocol: 999 }, { ...snapshot([]), panes: undefined },
      ...[null, [null], [[]], [{}], [{ agent: ' ' }], [entry, openCodeEntry(123)], [openCodeEntry('  ')],
        [openCodeEntry(' ses_1 ')], [openCodeEntry('ses_ 1')], [{ agent: 'opencode' }],
        ...[' opencode ', 'OpenCode', 'opencode\n'].map(agent => [{ agent, agent_session: { kind: 'id', value: 'ses_current' } }]),
        ...[' codex ', 'OpenCode', 123, null].map(agent => [{ agent: 'codex', agent_session: { agent } }]),
        [{ agent: 'opencode', agent_session: { kind: 'path', value: '/other' } }],
        [{ ...entry, agent_session: { ...entry.agent_session, agent: 'codex' } }], [{ ...entry, agent: 'codex' }],
      ].map(snapshot),
    ].map(inventory => [inventory, null, null, 'available']),
  ]) {
    const openHerdrSessions = await readOpenHerdrSessions('/herdr.sock', async () => inventory);
    assert.deepEqual(openHerdrSessions, expected);
    assert.deepEqual(await bindingPresence(binding, { openHerdrSessions, nowMs }), { availability, inHerdr, lastActivityAt });
  }
});

test('all live Herdr sockets are discovered, but every explicit socket must be live', async t => {
  const root = temp(t), missing = join(root, 'missing.sock'), xdg = join(root, 'xdg');
  mkdirSync(join(xdg, 'herdr'), { recursive: true });
  const open = async path => (await listenHerdr(t, path, replySnapshot([]))).path;
  const driver = await open(join(root, 'driver.sock')), op = await open(join(root, 'op.sock'));
  const defaultXdg = await open(join(xdg, 'herdr', 'herdr.sock'));
  const alias = join(root, 'alias.sock');
  symlinkSync(driver, alias);
  const receivers = { list: prefix => prefix === 'interactive-driver' ? [{ herdrSocketPath: driver }, { herdrSocketPath: missing }] : [{ driverSocket: op }] };
  const resolve = (config, env = {}) => resolveLiveHerdrSockets(config, receivers, { env, home: root });
  assert.deepEqual(resolve({ herdr: { socketPath: alias } }, { XDG_CONFIG_HOME: xdg }), [driver, op, defaultXdg]);
  assert.deepEqual(resolve({}, { HERDR_SOCKET_PATH: op }), [op, driver]);
  assert.equal(resolve({ herdr: { socketPath: missing } }), null);
  assert.equal(resolve({ interactive: { herdrSocketPath: missing } }), null);
  assert.equal(resolve({}, { HERDR_SOCKET_PATH: missing }), null);
  assert.equal(resolveLiveHerdrSockets({}, null, { env: {}, home: root }), null);
});

test('explicit empty or false Herdr socket values leave presence unknown despite a healthy driver', async t => {
  const home = temp(t);
  const { path } = await listenHerdr(t, join(home, 'driver.sock'), replySnapshot([]));
  const receivers = { list: prefix => prefix === 'interactive-driver' ? [{ herdrSocketPath: path }] : [] };
  const binding = { interactive: true, identity: { sessionId: 'ses_idle' },
    native: { presence: async () => ({ availability: 'available', updatedAt: lastActivityAt }) } };
  assert.deepEqual(resolveLiveHerdrSockets({}, receivers, { env: {}, home }), [path]);
  for (const [config, env] of [[{ herdr: { socketPath: '' } }, {}], [{ herdr: { socketPath: false } }, {}], [{}, { HERDR_SOCKET_PATH: '' }]]) {
    const sockets = resolveLiveHerdrSockets(config, receivers, { env, home });
    assert.equal(sockets, null);
    const openHerdrSessions = await createHerdrSnapshotCache().getAllOpenSessions(sockets);
    assert.deepEqual(await bindingPresence(binding, { openHerdrSessions, nowMs }), { availability: 'available', lastActivityAt, inHerdr: null });
  }
});

test('heartbeat uses the node-wide union and shares each canonical snapshot with observation publishing', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const root = temp(t), f = fixture(t);
  let readsA = 0, readsB = 0, unionReads = 0, replyB = 'valid';
  const first = await listenHerdr(t, join(root, 'one.sock'), (socket, request) => {
    readsA++;
    replySnapshot([openCodeEntry('ses_1')])(socket, request);
  });
  const second = await listenHerdr(t, join(root, 'two.sock'), (socket, request) => {
    readsB++;
    if (replyB === 'disconnect') return socket.end();
    if (replyB === 'malformed') return socket.end(`${JSON.stringify({ id: request.id, result: { snapshot: { ...snapshot([]), protocol: 999 } } })}\n`);
    replySnapshot([openCodeEntry('ses_2')])(socket, request);
  });
  const alias = join(root, 'alias.sock');
  symlinkSync(first.path, alias);
  const config = { herdr: { socketPath: alias }, interactive: { herdrSocketPath: second.path } };
  const firstReceiver = f.attach(f.enrol('1'));
  const replacement = f.command(owner, 'agent.attach', { id: '1', directory: firstReceiver.directory, bindingId: 'binding_2',
    conversationId: 'ses_2', expectedBindingRevision: firstReceiver.bindingRevision });
  const missing = f.attach(f.enrol('missing'));
  const receivers = { isDeleted: () => false, list: prefix => prefix === 'interactive-driver' ? [{ agentId: '1', herdrSocketPath: first.path,
    bindingId: firstReceiver.bindingId, bindingRevision: 1, conversationId: firstReceiver.conversationId }] : [] };
  const resolve = config => resolveLiveHerdrSockets(config, receivers, { env: {}, home: root });
  assert.deepEqual(resolve({ interactive: config.interactive }), [second.path, first.path]);
  assert.equal(replacement.bindingRevision, 2);
  const bindings = new Map([replacement, missing].map(agent => [agent.id, { id: agent.bindingId, interactive: true,
    identity: { sessionId: agent.conversationId }, receiverGeneration: agent.bindingRevision,
    native: { presence: async () => ({ availability: 'available', updatedAt: lastActivityAt }) },
  }]));
  const api = async (method, path, body) => method === 'GET' ? f.store.get('agent', path.split('/').at(-1)) : f.store.command(node, body);
  const errors = [];
  let union;
  const heartbeat = nodeHeartbeat({ journal: { nodeId: node.id, cached: () => [] }, api, receivers, bindings,
    availability: bindingPresence, reportError: (phase, error) => errors.push({ phase, error }),
    herdrSessions: async (_agentId, _binding, cache) => {
      unionReads++;
      union = await cache.getAllOpenSessions(resolve(config));
      return union;
    },
  });
  const cycle = async () => {
    const cache = createHerdrSnapshotCache();
    await heartbeat.cycle(Date.now(), { features: { agentPresenceAging: true } }, (_, binding) => binding.identity.sessionId, cache);
    t.mock.timers.tick(5000);
    return cache;
  };
  const presence = id => {
    const { inHerdr, availability } = f.store.get('agent', id);
    return [inHerdr, availability];
  };
  const publish = async cache => {
    const published = await publishHerdrInventory(api, { ...config.herdr, nodeId: node.id }, await cache.getSnapshot(config.herdr.socketPath));
    assert.deepEqual(published.map(agent => agent.conversationId), ['ses_1']);
  };
  await publish(await cycle());
  assert.deepEqual(union, new Set(['ses_1', 'ses_2']));
  assert.deepEqual(presence('1'), [true, 'available']);
  assert.deepEqual(presence('missing'), [false, 'offline']);
  assert.deepEqual([readsA, readsB, unionReads], [1, 1, 1], 'Publishing reuses A through its alias');

  for (const failure of ['disconnect', 'malformed']) {
    replyB = failure;
    await publish(await cycle());
    assert.equal(union, null);
    assert.deepEqual(presence('1'), [null, 'available']);
    assert.deepEqual(presence('missing'), [null, 'available']);
  }
  assert.deepEqual([readsA, readsB, unionReads], [3, 3, 3]);
  await second.close();
  const final = await cycle();
  assert.equal(union, null);
  assert.deepEqual(presence('missing'), [null, 'available']);
  assert.deepEqual([readsA, readsB, unionReads], [3, 3, 4], 'A missing explicit socket precludes a partial union');
  await publish(final);
  assert.deepEqual([readsA, readsB], [4, 3], 'Observation publication can still read its live configured socket');
  assert.deepEqual(errors, []);
});

test('a failed Herdr snapshot is cached for the rest of its heartbeat cycle', async () => {
  let reads = 0;
  const cache = createHerdrSnapshotCache(async () => { reads++; throw Error('Herdr unavailable'); });
  assert.equal(await cache.getAllOpenSessions(null), null);
  assert.equal(await cache.getAllOpenSessions([]), null);
  assert.deepEqual(await Promise.all([cache.getAllOpenSessions(['/herdr.sock']), cache.getSnapshot('/herdr.sock')]), [null, null]);
  assert.equal(await cache.getOpenSessions('/herdr.sock'), null);
  assert.equal(reads, 1);
});

test('binding presence goes offline only for an old, idle, verified interactive session outside Herdr', async () => {
  assert.equal(DEFAULT_OFFLINE_AFTER_MS, day);
  const inside = new Set(['ses_chat']), outside = new Set(['ses_unrelated']);
  for (const [sessions, age, raw, metadata, expected, inHerdr] of [
    [inside, day + 1, 'available', {}, 'available', true],
    [outside, day, 'available', {}, 'available', false],
    [outside, day + 1, 'available', {}, 'offline', false],
    [outside, day + 1, 'busy', {}, 'busy', false],
    [outside, day + 1, 'available', { headlessSetupId: 'headless' }, 'available', null],
    [outside, day + 1, 'available', { interactive: false }, 'available', null],
    [null, day + 1, 'available', {}, 'available', null],
  ]) {
    const updatedAt = iso(nowMs - age);
    const binding = { interactive: true, identity: { sessionId: 'ses_chat' }, ...metadata,
      native: { presence: async () => ({ availability: raw, updatedAt }) } };
    assert.deepEqual(await bindingPresence(binding, { openHerdrSessions: sessions, nowMs }),
      { availability: expected, lastActivityAt: updatedAt, inHerdr });
  }
  const legacy = { interactive: true, conversationId: 'ses_chat' };
  assert.deepEqual(await bindingPresence({ ...legacy, native: { availability: async () => 'available' } }, { openHerdrSessions: outside, nowMs }),
    { availability: 'available', lastActivityAt: null, inHerdr: false });
  assert.deepEqual(await bindingPresence({ ...legacy, native: { snapshot: async () => ({ idle: false }) } }, { openHerdrSessions: inside, nowMs }),
    { availability: 'busy', lastActivityAt: null, inHerdr: true });
  assert.deepEqual(await bindingPresence({ ...legacy, native: { presence: async () => { throw Error('Unavailable'); } } }),
    { availability: 'unknown', lastActivityAt: null, inHerdr: null });
});

test('heartbeat shares one Herdr snapshot, gates new fields and refreshes unchanged presence without SQLite writes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const f = fixture(t);
  const agents = [f.attach(f.enrol('new')), f.attach(f.enrol('older'))];
  const bindings = new Map(agents.map(({ id, conversationId, bindingRevision }) => [id, { interactive: true,
    identity: { sessionId: conversationId }, receiverGeneration: bindingRevision,
    native: { presence: async () => ({ availability: 'available', updatedAt: lastActivityAt }) },
  }]));
  const sessions = new Set([agents[1].conversationId]);
  let reads = 0;
  const payloads = [], errors = [];
  const api = async (method, path, command) => {
    if (method === 'GET') return f.store.get('agent', path.split('/').at(-1));
    if (command.action === 'agent.advertise') payloads.push(command.payload);
    return f.store.command(node, command);
  };
  const heartbeat = nodeHeartbeat({ journal: { nodeId: node.id, cached: () => [] }, api, receivers: { isDeleted: () => false },
    bindings, availability: (binding, ctx) => {
      assert.equal(ctx.openHerdrSessions, sessions);
      return bindingPresence(binding, ctx);
    }, herdrSessions: async () => { reads++; return sessions; }, reportError: (phase, error) => errors.push({ phase, error }),
  });
  const cycle = async features => {
    await heartbeat.cycle(Date.now(), { features }, (_, binding) => binding.identity.sessionId);
    t.mock.timers.tick(5000);
    return Object.fromEntries(payloads.splice(0).map(p => [p.id, p]));
  };
  const old = await cycle({ agentPresenceAging: false });
  assert.equal(reads, 1);
  assert.equal(old.new.availability, 'offline');
  assert.equal(old.older.availability, 'available');
  for (const payload of Object.values(old)) {
    assert.equal(Object.hasOwn(payload, 'inHerdr'), false);
    assert.equal(Object.hasOwn(payload, 'lastActivityAt'), false);
  }
  const next = await cycle({ agentPresenceAging: true });
  assert.equal(reads, 2);
  assert.equal(next.new.lastActivityAt, lastActivityAt);
  assert.equal(next.new.inHerdr, false);
  assert.equal(next.older.inHerdr, true);
  const durable = f.store.get('agent', 'new');
  const before = writes(f.store), transactions = t.mock.method(f.store, 'transaction');
  await cycle({ agentPresenceAging: true });
  await cycle({ agentPresenceAging: true });
  await cycle({});
  assert.equal(reads, 5);
  assert.deepEqual(errors, []);
  assert.equal(writes(f.store), before);
  assert.equal(transactions.mock.callCount(), 0);
  assert.deepEqual(f.store.get('agent', 'new'), { ...durable, lastSeenAt: iso(nowMs + 20_000) });
  for (const patch of [{ inHerdr: 'false' }, { lastActivityAt: nowMs },
    { lastActivityAt: 'invalid' }, { lastActivityAt: `${' '.repeat(64)}${lastActivityAt}` }]) {
    assert.throws(() => f.advertise('new', patch), { code: 'invalid_advertisement' });
  }
  assert.equal(writes(f.store), before);
});

test('heartbeat refreshes backend capabilities without restart and clears stale Herdr presence without repeated writes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const f = fixture(t);
  const agent = f.attach(f.enrol('chat'));
  const info = { instanceId: f.store.instance, protocol: 'relay/0.2', features: { agentPresenceAging: false } };
  let nextInfo = info, reads = 0, sessions = new Set();
  const payloads = [];
  const api = async (method, path, command) => {
    if (method === 'GET') return f.store.get('agent', path.split('/').at(-1));
    if (command.action === 'agent.advertise') payloads.push(command.payload);
    return f.store.command(node, command);
  };
  const binding = { interactive: true, identity: { sessionId: agent.conversationId }, receiverGeneration: agent.bindingRevision,
    native: { presence: async () => ({ availability: 'available', updatedAt: lastActivityAt }) } };
  const heartbeat = nodeHeartbeat({ journal: { nodeId: node.id, cached: () => [] }, api, receivers: { isDeleted: () => false },
    bindings: new Map([[agent.id, binding]]), availability: bindingPresence, herdrSessions: async () => sessions,
    getInfo: async () => { reads++; return nextInfo; }, infoRefreshIntervalMs: 15_000, reportError: (_phase, error) => { throw error; },
  });
  const cycle = async () => {
    await heartbeat.cycle(Date.now(), info, () => agent.conversationId);
    t.mock.timers.tick(5000);
    return payloads.pop();
  };
  const legacy = await cycle();
  assert.equal(Object.hasOwn(legacy, 'lastActivityAt'), false);
  assert.equal(Object.hasOwn(legacy, 'inHerdr'), false);
  const supported = { ...info, features: { agentPresenceAging: true } };
  nextInfo = { ...supported, instanceId: 'different-instance' };
  assert.equal(Object.hasOwn(await cycle(), 'inHerdr'), false);
  nextInfo = { ...supported, protocol: 'relay/other' };
  assert.equal(Object.hasOwn(await cycle(), 'inHerdr'), false);
  nextInfo = supported;
  const next = await cycle();
  assert.equal(reads, 4);
  assert.equal(next.lastActivityAt, lastActivityAt);
  assert.equal(next.inHerdr, false);
  sessions = null;
  assert.equal((await cycle()).inHerdr, null);
  assert.equal(f.store.get('agent', agent.id).inHerdr, null);
  assert.equal(f.store.get('agent', agent.id).availability, 'available');
  const before = writes(f.store), rev = f.store.get('agent', agent.id).revision;
  assert.equal((await cycle()).inHerdr, null);
  assert.equal(writes(f.store), before);
  assert.equal(f.store.get('agent', agent.id).revision, rev);
  assert.equal(reads, 4);
  nextInfo = info;
  assert.equal(Object.hasOwn(await cycle(), 'inHerdr'), false, 'Periodic refresh detects feature removal as well');
  assert.equal(reads, 5);
});

test('Board presents reported offline, available and busy states but not stale or unknown ones', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const agent = (id, availability, age = 0) => ({ id, name: id, nodeId: node.id, availability, lastSeenAt: iso(nowMs - age) });
  const agents = [agent('offline', 'offline'), agent('available', 'available'), agent('busy', 'busy'),
    agent('unknown', 'unknown'), agent('stale', 'offline', 15_000), { ...agent('stale-node', 'offline'), nodeId: 'stale-node' }];
  const board = nativeBoard(async (_method, path) => {
    const resource = path.split('?')[0];
    if (resource === '/v1/info') return { userId: owner.id, instanceId: 'instance' };
    if (resource === '/v1/nodes') return { items: [
      { id: node.id, name: 'Remote node', lastSeenAt: iso(nowMs) },
      { id: 'stale-node', name: 'Stale node', lastSeenAt: iso(nowMs - 15_000) },
    ] };
    return { items: resource === '/v1/agents' ? agents : [] };
  });
  assert.deepEqual((await board.read()).agents.map(a => [a.id, a.availability, a.availabilityLabel]), [
    ['offline', 'offline', 'Offline'], ['available', 'present', 'Available (reported)'], ['busy', 'present', 'Busy (reported)'],
    ['unknown', 'unknown', 'Unknown or stale'], ['stale', 'unknown', 'Unknown or stale'], ['stale-node', 'unknown', 'Unknown or stale'],
  ]);
});

test('backend advertisements require strict positive-epoch ISO timestamps, not numbers or lenient dates', t => {
  const f = fixture(t);
  f.attach(f.enrol('chat'));
  for (const lastActivityAt of ['0', '1999', '2026-02-30T00:00:00Z', 0, -1, NaN, { epochMilliseconds: nowMs },
    '1970-01-01T00:00:00Z', '1969-12-31T23:59:59Z', '1970-01-01T01:00:00+01:00',
    '2026-12-08T24:00:00Z', '2026-12-08T09:00:60Z', '2026-12-08T09:00:00+24:00',
    '2026-12-08T09:00:00-02:60', '2026-12-08T09:00:00Z\n', '2026-12-08T09:00:00']) {
    assert.throws(() => f.advertise('chat', { lastActivityAt }), { code: 'invalid_advertisement' });
  }
  assert.equal(f.advertise('chat', { lastActivityAt: '2026-12-08T11:00:00.123456789+02:00' }).lastActivityAt,
    '2026-12-08T09:00:00.123Z');
});

test('equivalent activity timestamps persist in UTC without a second revision or SQLite write', t => {
  const f = fixture(t);
  f.attach(f.enrol('chat'));
  const canonical = '2026-12-08T09:00:00.000Z';
  const agent = f.advertise('chat', { lastActivityAt: '2026-12-08T11:00:00+02:00' });
  assert.equal(f.store.durableEntities('agent')[0].lastActivityAt, canonical);
  const before = writes(f.store);
  assert.equal(f.advertise('chat', { lastActivityAt: canonical }).revision, agent.revision);
  assert.equal(writes(f.store), before);
});

test('agent.age_out revokes only owned grants, frees the name and capacity, and fences the old ID across nodes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  assert.equal(DEFAULT_AGE_OUT_DELETE_DAYS, 7);
  const root = temp(t), database = join(root, 'backend.sqlite');
  const store = new BackendStore(database);
  t.after(() => store.close());
  const f = fixture(t, store), original = f.stale('old');
  const request = { id: 'preparation', nodeId: node.id, agentId: 'new' };
  const capacity = () => interactiveCapacity(store, request, { maxAgents: 1 }, 1).available;
  assert.equal(capacity(), 0);
  const enrolment = { name: original.name, directory: original.directory };
  assert.throws(() => f.enrol('new', enrolment), { code: 'enrolment_exists' });
  store.save('provision_grant', { id: 'provision', revision: 1, state: 'active', requesterAgentId: original.id });
  store.save('review_grant', { id: 'review', revision: 1, state: 'active', reviewerAgentId: original.id });
  store.save('review_grant', { id: 'unrelated', revision: 1, state: 'active', reviewerAgentId: 'other' });
  const paths = ['events', 'snapshot'].map(name => join(root, `${name}.sqlite`));
  const journals = paths.map(path => new NodeJournal(path, { nodeId: node.id, instanceId: store.instance }));
  const binding = { id: original.bindingId, agentId: original.id, receiverGeneration: original.bindingRevision };
  for (const journal of journals) {
    t.after(() => journal.close());
    const receivers = new NativeReceivers(journal);
    receivers.enrol({ id: 'old', transport: 'tools', ...enrolment });
    receivers.put(`native-binding:${binding.id}`, binding);
    receivers.put('receiver:old', { state: 'active', bindingId: binding.id, generation: binding.receiverGeneration });
    journal.reconcileSnapshot(store.snapshot());
    assert.equal(receivers.isDeleted('old'), false);
  }
  for (const payload of [{ deleteAfterDays: 0 }, { nowMs: 'invalid' }, { ephemeralAgeOutDays: 5 }, { idleAgeOutDays: 14 }]) {
    assert.throws(() => f.command(owner, 'agent.age_out', payload), { code: 'invalid_request' });
  }
  const result = f.command(owner, 'agent.age_out', { nowMs });
  assert.deepEqual(result, { id: 'agent_age_out', revision: 1, deletedCount: 1, deletedIds: ['old'] });
  assert.deepEqual(deleteStaleAgents(store, owner, { nowMs }), []);
  assert.equal(store.agentPresence.has('old'), false);
  const tombstone = store.get('agent', 'old', true, true);
  assert.equal(tombstone.deletedAt, iso(nowMs));
  assert.equal(tombstone.availability, 'offline');
  assert.deepEqual(tombstone.capabilities, ['observation_only']);
  assert.deepEqual(tombstone.deletion, { userId: owner.id, reason: 'Aged out after 7 days inactive outside Herdr', nativeProcessTerminationClaimed: false });
  for (const [kind, id] of [['provision_grant', 'provision'], ['review_grant', 'review']]) {
    const grant = store.get(kind, id);
    assert.equal(grant.state, 'revoked');
    assert.equal(grant.revision, 2);
  }
  assert.equal(store.get('review_grant', 'unrelated').state, 'active');
  const events = store.events({ cursor: journals[0].cursor() });
  assert.deepEqual(events.items.filter(e => e.causation === `age-out:old:${iso(nowMs)}`).map(e => [e.type, e.entityId]),
    [['interactive.revoke', 'provision'], ['review.revoke', 'review'], ['agent.delete', 'old']]);
  assert.equal(capacity(), 1);
  assert.equal(f.enrol('new', enrolment).id, 'new');
  assert.equal(capacity(), 0);
  journals[0].consume(events);
  journals[1].reconcileSnapshot(store.snapshot());
  for (const journal of journals) {
    const receivers = new NativeReceivers(journal);
    assert.equal(receivers.isDeleted('old'), true);
    assert.deepEqual(receivers.loadableBindings(), []);
    assert.throws(() => journal.assertReceiver(binding), { code: 'agent_deleted' });
    assert.equal(receivers.enrol({ id: 'new', transport: 'tools', ...enrolment }).id, 'new');
    assert.equal(journal.cached('agent').some(({ entity }) => entity.id === 'agent_age_out'), false);
  }
  for (const [path, role] of [[database, 'backend'], ...paths.map(path => [path, 'node'])]) {
    const identity = inspectDatabase(path, role);
    assert.deepEqual(identity.blockers, []);
    assert.deepEqual(identity.agentDeletionRecords, ['old']);
  }
});

test('agent.age_out accepts a positive override without weakening presence requirements', t => {
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const f = fixture(t);
  const recent = { lastActivityAt: iso(nowMs - 2 * day) };
  f.stale('recent', {}, recent);
  f.stale('in-herdr', {}, { ...recent, inHerdr: true });
  assert.equal(f.command(owner, 'agent.age_out', { nowMs }).deletedCount, 0);
  assert.deepEqual(f.command(owner, 'agent.age_out', { nowMs, deleteAfterDays: 2 }).deletedIds, ['recent']);
});

test('scoped age-out uses the destination policy and never falls back to the operator’s roots', t => {
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const f = fixture(t);
  const joinNode = (id, policy) => bootstrapNode(f.store, owner, { id, key: id, name: id, ...policy });
  const origin = joinNode('origin', { mode: 'roots', roots: ['/origin'] });
  joinNode('destination', { mode: 'roots', roots: ['/trusted'] });
  joinNode('local', { mode: 'localUser' });
  joinNode('ambiguous', { mode: 'roots', roots: ['/origin'] });
  f.store.issueCredential({ ...owner, scope: { kind: 'node_operator', nodeId: 'ambiguous', mode: 'roots', roots: ['/different'] } });
  f.stale('trusted', { nodeId: 'destination', directory: '/trusted/work' });
  f.stale('outside', { nodeId: 'destination', directory: '/origin/work' });
  f.stale('unjoined', { nodeId: node.id, directory: '/origin/work' });
  f.stale('ambiguous', { nodeId: 'ambiguous', directory: '/origin/work' });
  f.stale('local-user', { nodeId: 'local', directory: '/any/work' });
  const scoped = f.store.authenticate(origin.operatorToken);
  assert.deepEqual(f.command(scoped, 'agent.age_out', { nowMs }).deletedIds, ['local-user', 'trusted']);
  for (const id of ['outside', 'unjoined', 'ambiguous']) assert.equal(f.store.get('agent', id).deletedAt, undefined);
  assert.deepEqual(f.command(owner, 'agent.age_out', { nowMs }).deletedIds, ['ambiguous', 'outside', 'unjoined']);
});

test('automatic deletion protects uncertain presence, headless workers, pinned agents and every live dependency', t => {
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const { store, stale, command, advertise } = fixture(t);
  stale('pinned', { pinned: true });
  stale('in-herdr', {}, { inHerdr: true });
  stale('herdr-unknown', {}, { inHerdr: undefined });
  stale('not-yet', {}, { lastActivityAt: iso(nowMs - 7 * day + 1) });
  stale('busy', {}, { availability: 'busy' });
  stale('unknown-activity');
  stale('headless-setup');
  store.changed('agent', store.get('agent', 'unknown-activity'), { lastActivityAt: null });
  store.changed('agent', store.get('agent', 'headless-setup'), { headlessSetupId: 'setup' });
  command(node, 'agent.register', { id: 'headless', name: 'Headless', nodeId: node.id, mode: 'headless' });
  advertise('headless', { inHerdr: false, lastActivityAt });

  for (const [id, kind, record] of [
    ['work', 'execution', { targetAgentId: 'work', state: 'in_review' }],
    ['question', 'question', { status: 'open', addressedTo: { type: 'agent', id: 'question' } }],
    ['schedule', 'schedule', { definition: { targetAgentId: 'schedule', enabled: false } }],
    ['schedule-cancellation', 'schedule', { definition: { targetAgentId: 'schedule-cancellation' }, cancelled: true, appliedRevision: 0 }],
    ['message', 'message', { state: 'uncertain', recipient: { agentId: 'message' } }],
    ['headless-grant', 'headless_grant', { state: 'active', requesterAgentId: 'headless-grant' }],
    ['preparation', 'provision_request', { state: 'blocked', agentId: 'preparation', admission: { state: 'reserved' } }],
    ['permission', 'grant_request', { state: 'awaiting_approval', operation: { requesterAgentId: 'permission' } }],
    ['worker-setup', 'headless_setup', { agentId: 'worker-setup', grantId: 'headless-grant' }],
    ['foreign-provision', 'provision_grant', { state: 'active', requesterAgentId: 'other', targetAgentId: 'foreign-provision' }],
    ['foreign-review', 'review_grant', { state: 'active', reviewerAgentId: 'other', originAgentId: 'foreign-review' }],
  ]) {
    stale(id);
    store.save(kind, { ...record, id, revision: 1 });
  }
  // A revocable owned grant does not override any other blocker.
  store.save('provision_grant', { id: 'work-grant', revision: 1, state: 'active', requesterAgentId: 'work' });
  stale('eligible');
  assert.deepEqual(deleteStaleAgents(store, owner, { nowMs }).map(a => a.id), ['eligible']);
  assert.equal(store.get('provision_grant', 'work-grant').state, 'active');
  assert.equal(store.all('agent', true).filter(a => a.deletedAt).length, 1);
});

test('age-out requires both a fresh node heartbeat and a fresh agent advertisement after inactivity', t => {
  const initial = nowMs - 5 * day;
  t.mock.timers.enable({ apis: ['Date'], now: initial });
  const f = fixture(t);
  assert.equal(DEFAULT_AGE_OUT_PRESENCE_FRESH_MS, 60_000);
  const original = f.stale('old');
  assert.equal(original.lastSeenAt, iso(initial));
  assert.equal(original.lastActivityAt, iso(initial - 2 * day));
  t.mock.timers.tick(5 * day + 1);
  const sweep = options => deleteStaleAgents(f.store, owner, options);
  assert.throws(() => sweep({ presenceFreshMs: 0 }), { code: 'invalid_request' });
  assert.deepEqual(sweep(), [], 'Five days of silence are not a fresh offline confirmation');
  const refreshAgent = () => f.advertise('old', { inHerdr: false, lastActivityAt });
  refreshAgent();
  assert.deepEqual(sweep(), [], 'An agent advertisement alone is not a live node heartbeat');
  t.mock.timers.tick(DEFAULT_AGE_OUT_PRESENCE_FRESH_MS + 1);
  f.heartbeat();
  assert.deepEqual(sweep(), [], 'A heartbeat alone cannot refresh old agent evidence');
  refreshAgent();
  assert.deepEqual(sweep({ nowMs: Date.now() - 1 }), [], 'Future presence relative to the sweep does not qualify');
  assert.deepEqual(sweep().map(a => a.id), ['old']);
});

test('a new interactive preparation can reuse an aged-out agent name and preserves the old ready receipt', t => {
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const f = fixture(t);
  const joined = bootstrapNode(f.store, owner, { id: 'spawn', key: 'spawn', name: 'Spawn', mode: 'roots', roots: ['/workspace'], maxAgents: 2 });
  const actor = f.store.authenticate(joined.nodeToken);
  const requester = f.attach(f.enrol('requester', { nodeId: actor.id }));
  const directory = '/workspace/spawn';
  const request = id => f.command(actor, 'interactive.request', { id, requesterAgentId: requester.id, nodeId: actor.id,
    sourceConversationId: requester.conversationId, sourceBindingRevision: requester.bindingRevision, directory, name: 'Reusable',
  });
  const complete = preparation => {
    f.command(actor, 'interactive.reserve', { id: preparation.id, expectedRevision: preparation.revision });
    const agent = f.command(actor, 'interactive.enrol', { id: preparation.id });
    const attached = f.command(actor, 'interactive.attach', { id: preparation.id, attachment: { id: agent.id, directory,
      conversationId: preparation.desiredSessionId, expectedBindingRevision: agent.bindingRevision, bindingId: `binding-${preparation.id}`,
    } });
    return f.command(actor, 'interactive.progress', { id: preparation.id, state: 'ready',
      expectedRevision: f.store.get('provision_request', preparation.id).revision, receipt: {
        agentId: attached.id, conversationId: attached.conversationId, bindingId: attached.bindingId, generation: attached.bindingRevision,
        directory, workspaceId: 'workspace', tabId: 'tab', paneId: 'pane', terminalId: 'terminal', reused: false, readyAt: iso(nowMs),
      },
    });
  };
  const historical = complete(request('first'));
  assert.throws(() => request('blocked'), { code: 'provisioning_busy' });
  f.heartbeat(actor.id);
  f.advertise(historical.agentId, { inHerdr: false, lastActivityAt });
  assert.deepEqual(f.command(owner, 'agent.age_out', { nowMs }).deletedIds, [historical.agentId]);
  const replacement = complete(request('replacement'));
  assert.equal(replacement.state, 'ready');
  assert.notEqual(replacement.agentId, historical.agentId);
  assert.equal(f.store.get('agent', replacement.agentId).name, 'Reusable');
  assert.equal(f.store.get('agent', replacement.agentId).directory, directory);
  assert.deepEqual(f.store.get('provision_request', historical.id), historical);
});

test('backend periodically archives stale agents, honours maintenance and stops the timer on close', async t => {
  const root = temp(t), maintenanceFile = join(root, 'maintenance.json');
  writeFileSync(maintenanceFile, '{}');
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: nowMs });
  const backend = await startBackend({ database: ':memory:', maintenanceFile, ageOutIntervalMs: 50 });
  t.after(() => backend.close());
  const f = fixture(t, backend.store);
  const api = nativeBackendClient({ url: backend.origin, token: backend.store.bootstrap().token });
  assert.equal((await api('GET', '/v1/info')).features.agentPresenceAging, true);
  f.stale('timer');
  f.store.changed('agent', f.store.get('agent', 'timer'), { ephemeral: true });
  const transact = f.store.transaction.bind(f.store);
  let failNext = true;
  const transactions = t.mock.method(f.store, 'transaction', (...args) => {
    if (failNext) { failNext = false; throw Error('private sweep error'); }
    return transact(...args);
  });
  const stderr = t.mock.method(console, 'error', () => {});
  t.mock.timers.tick(100);
  assert.equal(transactions.mock.callCount(), 0);
  assert.equal(f.store.get('agent', 'timer').archivedAt, null);
  unlinkSync(maintenanceFile);
  t.mock.timers.tick(50);
  assert.equal(f.store.get('agent', 'timer').archivedAt, null);
  assert.deepEqual(stderr.mock.calls.map(call => call.arguments), [['{"code":"agent_age_out_failed"}']]);
  t.mock.timers.tick(50);
  const archived = f.store.get('agent', 'timer');
  assert.match(archived.archivedAt, /^2026-12-08T09:00:00\./);
  assert.equal(archived.deletedAt, undefined);
  const calls = transactions.mock.callCount();
  assert.ok(calls > 0);
  await backend.close();
  t.mock.timers.tick(1000);
  assert.equal(transactions.mock.callCount(), calls);
});
