import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { BackendStore } from '../src/backend-store.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { NativeReceivers } from '../src/native-receivers.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { tickInteractive } from '../src/node-interactive.mjs';
import { nodeEnrolmentUsage } from '../src/interactive-capacity.mjs';
import { interactiveAuthority } from '../src/interactive-contract.mjs';
import { archiveStaleAgents } from '../src/agent-lifecycle.mjs';
import { SIMPSONS_POOL, loadNamePoolConfig, parseNamePoolConfig, pickSimpsonsName, reservedAgentCharacters } from '../src/simpsons-names.mjs';
import { call } from '../src/client.mjs';

test('Simpsons name pool has 36 unique characters including hibbert, excludes pinned names, avoids active names, and handles exhaustion', () => {
  assert.equal(SIMPSONS_POOL.length, 36);
  for (const reserved of ['homer', 'carl', 'willie', 'lenny', 'barney', 'otto', 'skinner', 'smithers', 'frink', 'bart']) {
    assert.equal(SIMPSONS_POOL.includes(reserved), false, `${reserved} is pinned`);
  }
  assert.equal(SIMPSONS_POOL.includes('hibbert'), true);
  assert.equal(new Set(SIMPSONS_POOL).size, SIMPSONS_POOL.length);
  const first = pickSimpsonsName('herdr-relay', [], { random: () => 0 });
  assert.equal(first, 'herdr-relay-marge');
  const second = pickSimpsonsName('herdr-relay', ['herdr-relay-marge'], { random: () => 0 });
  assert.equal(second, 'herdr-relay-moe');
  const allTaken = SIMPSONS_POOL.map(c => `repo-${c}`);
  const overflow = pickSimpsonsName('repo', allTaken, { random: () => 0 });
  assert.equal(overflow, 'repo-marge-2');
});

test('name pool configuration validates fields and normalises unique pool entries', () => {
  assert.deepEqual(loadNamePoolConfig(null), { configured: false, configPath: null, pool: null, exclude: [], warning: null });
  assert.deepEqual(parseNamePoolConfig({}), { pool: null, exclude: [] });
  assert.deepEqual(parseNamePoolConfig({ pool: [' Bart ', 'marge-2'], exclude: [' MOE', 'moe'] }),
    { pool: ['bart', 'marge-2'], exclude: ['moe', 'moe'] });
  const max = Array.from({ length: 256 }, (_, i) => `slug-${i}`);
  assert.deepEqual(parseNamePoolConfig({ pool: max, exclude: max }), { pool: max, exclude: max });
  const invalid = [null, [], new Date(), { extra: [] }, { pool: [] }, { pool: null }, { exclude: 'moe' },
    { pool: ['moe', ' Moe '] }, { pool: [1] }, { pool: [...max, 'one-more'] }, { exclude: [...max, 'one-more'] },
    ...['', '-moe', 'repo_moe', 'm oe', 'a'.repeat(33)].map(slug => ({ exclude: [slug] }))];
  for (const raw of invalid) assert.throws(() => parseNamePoolConfig(raw), { code: 'invalid_name_pool_config' });
});

test('custom names and exclusions apply to initial and numbered names, with a fallback for an empty pool', () => {
  const options = { pool: ['marge', 'bart'], exclude: [' MarGE '], random: () => 0 };
  assert.equal(pickSimpsonsName('Repo', [], options), 'repo-bart');
  assert.equal(pickSimpsonsName('Repo', ['REPO-BART'], options), 'repo-bart-2');
  assert.match(pickSimpsonsName('Repo', [], { pool: [] }), /^repo-\d+$/);
  assert.match(pickSimpsonsName(null, [], { pool: ['bart'], exclude: ['BART'] }), /^worker-\d+$/);
});

test('custom pool entries are case-insensitive, non-empty and deduplicated', () => {
  assert.equal(pickSimpsonsName('repo', [], { pool: ['Marge', 'Moe'], exclude: ['marge'] }), 'repo-moe');
  assert.equal(pickSimpsonsName('repo', [], { pool: [' ', null, ' MARGE ', 'marge', 'Moe'], random: () => 0.5 }), 'repo-moe');
});

test('only pinned and standing agents reserve exact character slugs', () => {
  assert.deepEqual(reservedAgentCharacters([
    { name: ' MARGE ', pinned: true, ephemeral: true, matrixUsername: 'MOE' },
    { name: 'LISA', ephemeral: false }, { name: 'BART' },
    { name: 'repo-marge', ephemeral: true, matrixUsername: 'maggie' },
    { name: 'herb', ephemeral: true }, { name: 'flanders', pinned: true, deletedAt: '2026-12-18' },
    { name: 'Kent Brockman', pinned: true },
  ]), new Set(['marge', 'moe', 'lisa', 'bart']));
});

async function namePoolBackend(t) {
  const root = realpathSync(mkdtempSync('/tmp/opencode/name-pool-'));
  let backend;
  t.after(async () => { await backend?.close(); rmSync(root, { recursive: true, force: true }); });
  backend = await startBackend({ database: join(root, 'backend.sqlite') });
  const token = backend.store.bootstrap().token;
  const owner = nativeBackendClient({ url: backend.origin, token });
  const bundle = await owner('POST', '/v1/node-bootstrap', { key: 'name-pool-node', id: 'local', name: 'local', mode: 'roots', roots: [root] });
  const node = owner.withToken(bundle.nodeToken);
  const enrol = (id, name, extra = {}) => owner('POST', '/v1/commands', { key: `enrol-${id}`, action: 'agent.enrol', payload: {
    id, nodeId: 'local', name, directory: join(root, id), ...extra,
  } });
  const configPath = join(root, 'name-pool.json');
  return { root, owner, node, backend, enrol, configPath, configure: config => writeFileSync(configPath, JSON.stringify(config)) };
}

test('GET /v1/name-pool reads live config and reservations, without leaking the config path', async t => {
  const { root, owner, node, enrol, configPath, configure } = await namePoolBackend(t);
  const path = '/v1/name-pool';
  const getPool = () => node('GET', path);
  await assert.rejects(owner.withToken('invalid')('GET', path), { status: 401 });
  await assert.rejects(node('GET', `${path}?limit=1`), { code: 'invalid_query', status: 400 });
  await assert.rejects(owner('POST', path, {}), { status: 404 });
  assert.deepEqual(await owner('GET', path), { pool: SIMPSONS_POOL, configured: false, warning: null, excludedCount: 0 });

  await enrol('marge', 'Marge', { ephemeral: true });
  await enrol('ephemeral', 'repo-marge', { ephemeral: true, remote: true, matrixUsername: 'troy' });
  configure({ pool: ['bart', 'marge', 'moe', 'troy'] });
  assert.deepEqual(await getPool(), { pool: ['bart', 'marge', 'moe', 'troy'], configured: true, warning: null, excludedCount: 0 });
  configure({ pool: ['bart', 'marge', 'moe', 'troy'], exclude: ['bart'] });
  assert.deepEqual(await getPool(), { pool: ['marge', 'moe', 'troy'], configured: true, warning: null, excludedCount: 1 });
  await owner('POST', '/v1/commands', { key: 'promote-marge', action: 'agent.lifecycle', payload: { id: 'marge', pinned: true } });
  assert.deepEqual((await getPool()).pool, ['moe', 'troy']);
  await enrol('standing', 'Standing Agent', { remote: true, matrixUsername: 'moe' });
  assert.deepEqual(await getPool(), { pool: ['troy'], configured: true, warning: null, excludedCount: 3 });

  const invalid = { pool: SIMPSONS_POOL.filter(name => !['marge', 'moe'].includes(name)), configured: true,
    warning: 'invalid_name_pool_config', excludedCount: 2 };
  for (const content of ['', '{', '{"pool":[]}', '{}'.padEnd(64 * 1024 + 1, ' ')]) {
    writeFileSync(configPath, content);
    assert.deepEqual(await getPool(), invalid);
  }
  const otherFile = join(root, 'other.json');
  writeFileSync(otherFile, '{"pool":["genuine-slug"]}');
  rmSync(configPath);
  symlinkSync(otherFile, configPath);
  assert.deepEqual(await getPool(), invalid);
  rmSync(configPath);
  configure({ exclude: ['flanders'] });
  assert.deepEqual(await getPool(), { pool: invalid.pool.filter(name => name !== 'flanders'), configured: true, warning: null, excludedCount: 3 });
});

test('interactive spawn honours live pool edits and reservations with both current and older backends', async t => {
  const { root, owner, node, backend, enrol, configure } = await namePoolBackend(t);
  await enrol('requester', 'Smithers');
  await owner('POST', '/v1/commands', { key: 'attach', action: 'agent.attach', payload: {
    id: 'requester', expectedBindingRevision: 0, conversationId: 'ses_requester', directory: join(root, 'requester'), bindingId: 'bind-requester',
  } });
  const journal = new NodeJournal(':memory:', { nodeId: 'local', instanceId: backend.store.instance });
  const receivers = new NativeReceivers(journal);
  receivers.put('receiver:requester', { state: 'active', bindingId: 'bind-requester', generation: 1 });
  const socketPath = join(root, 'node.sock');
  const worker = { agentId: 'requester', sessionId: 'ses_requester', bindingId: 'bind-requester', bindingRevision: 1, token: 'tok' };
  let legacy = false, service;
  const legacyPagePaths = [];
  const legacyCursor = 'page+2/=';
  t.after(async () => { await service?.close(); journal.close(); });
  service = await startNodeService({ journal, socketPath, workers: [worker],
    api: async (method, path, body) => {
      if (legacy && path === '/v1/name-pool') return node(method, '/v1/unknown-route', body);
      if (legacy && path.startsWith('/v1/agents?')) {
        legacyPagePaths.push(path);
        assert.ok(legacyPagePaths.length <= 2, 'a repeated cursor stops traversal');
        const secondPage = new URLSearchParams(path.split('?')[1]).get('cursor') === legacyCursor;
        const { items } = await node(method, '/v1/agents?limit=500');
        return { items: items.filter(agent => (agent.id !== 'requester') === secondPage), nextCursor: legacyCursor };
      }
      return node(method, path, body);
    },
    getNativeModel: async () => ({ providerID: 'fixture', id: 'model-1' }) });
  const spawn = repo => call({ socketPath, token: worker.token }, 'POST', '/agent/interactive-spawn', { directory: join(root, repo), ephemeral: true });
  const name = async repo => {
    const result = await spawn(repo);
    assert.equal(result.state, 'recorded');
    return result.receipt.name;
  };
  t.mock.method(Math, 'random', () => 0);

  configure({ pool: ['moe', 'marge'], exclude: ['moe'] });
  assert.equal(await name('first'), 'first-marge');
  await enrol('marge', 'Marge', { pinned: true });
  assert.match(await name('second'), /^second-\d+$/);
  configure({ pool: ['marge', 'frink'] });
  assert.equal(await name('third'), 'third-frink');
  await enrol('standing', 'Standing Agent', { remote: true, matrixUsername: 'moe' });
  configure({ pool: [] });
  assert.equal(await name('invalid-config'), 'invalid-config-flanders');

  await t.test('a 404 still uses pinned names, Matrix usernames and active names from page two', async () => {
    await enrol('active', 'legacy-flanders', { ephemeral: true });
    configure({ pool: ['frink'] });
    legacy = true;
    assert.equal(await name('legacy'), 'legacy-milhouse');
    assert.deepEqual(legacyPagePaths, ['/v1/agents?limit=500', '/v1/agents?limit=500&cursor=page%2B2%2F%3D']);
  });
});

test('single-call interactive-spawn auto-generates IDs, Simpsons name, git worktree, Herdr rename, and auto-dispatches on ready', async t => {
  const root = realpathSync(mkdtempSync('/tmp/opencode/spawn-ergonomics-'));
  const repo = join(root, 'my-repo');
  execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
  writeFileSync(join(repo, 'README.md'), '# test\n');
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'pipe' });

  const store = new BackendStore(':memory:');
  const owner = store.authenticate(store.bootstrap().token);
  const bundle = bootstrapNode(store, owner, { key: 'node', id: 'local', name: 'local', mode: 'roots', roots: [root], maxAgents: 10 });
  const nodeActor = store.authenticate(bundle.nodeToken);
  const operator = store.authenticate(bundle.operatorToken);
  store.command(operator, { key: 'enrol-init', action: 'agent.enrol', payload: { id: 'smithers', nodeId: 'local', name: 'Smithers', directory: root } });
  store.command(operator, { key: 'attach-init', action: 'agent.attach', payload: { id: 'smithers', expectedBindingRevision: 0, conversationId: 'ses_smithers', directory: root, bindingId: 'bind-smithers' } });

  const journal = new NodeJournal(':memory:', { nodeId: 'local', instanceId: store.instance });
  const receivers = new NativeReceivers(journal);
  receivers.put('receiver:smithers', { state: 'active', bindingId: 'bind-smithers', generation: 1 });
  const socketPath = join(root, 'node.sock');
  const worker = { agentId: 'smithers', sessionId: 'ses_smithers', bindingId: 'bind-smithers', bindingRevision: 1, token: 'tok' };

  const api = async (method, path, body) => {
    if (method === 'POST' && path === '/v1/commands') return store.command(nodeActor, body);
    if (method === 'GET' && path === '/v1/info') return { features: { interactiveRecovery: true, interactiveCapacity: true } };
    if (method === 'GET' && path.startsWith('/v1/agents?')) return store.query('agent', { limit: 500 });
    if (method === 'GET' && path.startsWith('/v1/agents/')) return store.get('agent', decodeURIComponent(path.slice('/v1/agents/'.length)));
    if (method === 'GET' && path.startsWith('/v1/provision_requests/')) {
      const rest = path.slice('/v1/provision_requests/'.length);
      const id = decodeURIComponent(rest.split('/')[0].split('?')[0]);
      if (rest.includes('/authority')) return interactiveAuthority(store, nodeActor, id, { driverProtocol: 1 });
      return store.get('provision_request', id);
    }
    if (method === 'GET' && path.startsWith('/v1/events')) return store.events({ cursor: undefined });
    throw Error(`Unhandled API ${method} ${path}`);
  };

  let modelReads = 0;
  const service = await startNodeService({ journal, socketPath, workers: [worker], api, getBackendFeatures: async () => ({ grantsManagement: true }),
    getNativeModel: async () => { modelReads++; return { providerID: 'fixture', id: 'model-1' }; } });
  t.after(async () => { await service.close(); journal.close(); store.close(); rmSync(root, { recursive: true, force: true }); });

  const spawn = body => call({ socketPath, token: 'tok' }, 'POST', '/agent/interactive-spawn', body);
  const initial = { key: 'spawn-retry', directory: repo, ephemeral: true, worktree: true, instructions: 'Audit the README and report back.' };
  const spawned = await spawn(initial);
  assert.deepEqual(await spawn(initial), spawned, 'retry reuses the saved name, preparation, task, execution and model');
  assert.equal(modelReads, 1);
  await assert.rejects(spawn({ ...initial, instructions: 'Changed instructions' }), { code: 'operation_conflict' });
  assert.equal(spawned.state, 'recorded');
  const req = spawned.receipt;
  assert.equal(req.state, 'requested');
  assert.equal(req.ephemeral, true);
  assert.equal(req.worktree, true);
  assert.match(req.name, /^my-repo-[a-z]+$/);
  assert.equal(req.directory, join(repo, '.worktrees', req.name));
  assert.ok(req.initialTask.taskId && req.initialTask.executionId);

  const herdrRenamed = [];
  const view = { protocol: 22, workspaces: [], tabs: [], panes: [], agents: [] };
  const sessions = new Map();
  const rpc = async (method, params) => {
    if (method === 'session.snapshot') return { snapshot: structuredClone(view) };
    if (method === 'workspace.create') {
      const workspace = { workspace_id: 'w1', active_tab_id: 't1', label: params.label };
      const tab = { workspace_id: 'w1', tab_id: 't1' };
      const pane = { pane_id: 'p1', terminal_id: 'term1', workspace_id: 'w1', tab_id: 't1', cwd: params.cwd };
      view.workspaces.push(workspace); view.tabs.push(tab); view.panes.push(pane);
      return { type: 'workspace_created', workspace, tab, root_pane: pane };
    }
    if (method === 'agent.start') {
      const pane = view.panes.find(p => p.pane_id === params.pane_id);
      const agent = { ...pane, agent: 'opencode', name: params.name, interactive_ready: true, launch_pending: false,
        agent_session: { agent: 'opencode', kind: 'id', value: params.args[1] } };
      view.agents.push(agent); pane.agent = 'opencode';
      return { type: 'agent_started', agent };
    }
    if (method === 'workspace.rename') {
      const workspace = view.workspaces.find(w => w.workspace_id === params.workspace_id);
      workspace.label = params.label; herdrRenamed.push(params.label);
      return { type: 'workspace_renamed', workspace };
    }
    throw Error(`Unexpected RPC ${method}`);
  };
  const native = async () => ({
    url: 'http://127.0.0.1:1', password: 'test',
    client: {
      agent: { get: async () => ({ data: { model: { providerID: 'fixture', id: 'model-1' } } }) },
      session: {
        get: async ({ sessionID }) => {
          if (!sessions.has(sessionID)) throw Object.assign(Error('missing'), { status: 404 });
          return sessions.get(sessionID);
        },
        create: async input => { const s = { ...input, projectID: 'proj1', time: { created: Date.now() } }; sessions.set(s.id, s); return s; },
      },
    },
  });
  const resolveBinding = async agentId => {
    const binding = receivers.resolve(agentId);
    return binding && { ...binding, native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }) } };
  };

  const tick = async () => {
    for (const r of store.all('provision_request')) receivers.put(`interactive-request:${r.id}`, r);
    await tickInteractive(journal, api, { stateDirectory: root, herdr: { socketPath: join(root, 'herdr.sock') } }, resolveBinding, { rpc, native });
  };
  for (let i = 0; i < 12 && store.get('provision_request', req.id).state !== 'ready'; i++) await tick();
  const ready = store.get('provision_request', req.id);
  assert.equal(ready.state, 'ready', `Expected ready, op=${JSON.stringify(receivers.get(`interactive-op:${req.id}`))}`);
  assert.ok(existsSync(join(req.directory, '.git')), 'git worktree created');
  assert.deepEqual(herdrRenamed, [req.name]);
  assert.equal(store.get('agent', ready.agentId).ephemeral, true);
  assert.equal(ready.dispatchedExecutionId, req.initialTask.executionId);
  assert.equal(store.get('execution', req.initialTask.executionId).targetAgentId, ready.agentId);

  const agent = view.agents[0];
  agent.agent_status = 'idle';
  const ensured = (await call({ socketPath, token: 'tok' }, 'POST', '/agent/interactive-spawn', {
    agentId: ready.agentId, instance: 'ensure', instructions: 'Check the follow-up.',
  })).receipt;
  const phase = () => receivers.get(`interactive-op:${ensured.id}`)?.phase;
  for (let i = 0; i < 8 && phase() !== 'opening'; i++) await tick();
  assert.equal(phase(), 'opening');
  agent.interactive_ready = false;
  await tick(); assert.equal(phase(), 'opening');
  delete agent.interactive_ready;
  agent.launch_pending = true;
  await tick(); assert.equal(phase(), 'opening');
  agent.launch_pending = false;
  await tick(); assert.equal(phase(), 'attaching');
  await tick(); assert.equal(phase(), 'verifying');
  await tick(); assert.equal(phase(), 'ready');
  const reused = store.get('provision_request', ensured.id);
  assert.equal(reused.state, 'ready');
  assert.equal(reused.receipt.reused, true);
  assert.equal(reused.receipt.paneId, ready.receipt.paneId);
  assert.equal(reused.receipt.bindingId, ready.receipt.bindingId);
  assert.equal(reused.dispatchedExecutionId, ensured.initialTask.executionId);
  assert.equal(store.get('execution', ensured.initialTask.executionId).targetAgentId, ready.agentId);
  assert.equal(view.agents.length, 1);
});

test('agent lifecycle supports pinned, ephemeral, non-destructive auto-age-out, visibility, capacity, and reactivation', t => {
  const store = new BackendStore(':memory:');
  t.after(() => store.close());
  const owner = store.authenticate(store.bootstrap().token);
  bootstrapNode(store, owner, { key: 'n', id: 'local', name: 'local', mode: 'roots', roots: ['/work'], maxAgents: 10 });
  const enrol = (id, name, extra = {}) => store.command(owner, { key: `enrol-${id}`, action: 'agent.enrol', payload: {
    id, nodeId: 'local', name, directory: `/work/${id}`, ...extra,
  } });
  enrol('ephemeral-old', 'repo-homer', { ephemeral: true });
  enrol('normal-old', 'repo-normal');
  enrol('pinned-old', 'smithers', { pinned: true });
  enrol('scheduled-old', 'cron-agent');
  enrol('fresh-ephemeral', 'repo-bart', { ephemeral: true });

  // Attach a paused schedule to scheduled-old so it must never age out.
  store.command(owner, { key: 'sched', action: 'schedule.install', payload: { id: 's1', definition: {
    nodeId: 'local', targetAgentId: 'scheduled-old', cron: '0 9 * * *', enabled: false, instructions: 'Keep alive',
  } } });

  const nowMs = Date.parse('2026-12-20T00:00:00Z');
  const setActivity = (id, iso) => {
    const a = store.get('agent', id);
    store.save('agent', { ...a, lastActivityAt: iso, updatedAt: iso, createdAt: iso });
  };
  setActivity('ephemeral-old', '2026-12-14T00:00:00Z'); // 6 days idle (> 5d)
  setActivity('normal-old', '2026-12-05T00:00:00Z'); // 15 days idle (> 14d)
  setActivity('pinned-old', '2026-11-01T00:00:00Z'); // 49 days idle, pinned
  setActivity('scheduled-old', '2026-11-01T00:00:00Z'); // 49 days idle, has paused schedule
  setActivity('fresh-ephemeral', '2026-12-18T00:00:00Z'); // 2 days idle (< 5d)

  assert.equal(nodeEnrolmentUsage(store, 'local').enrolled, 5);
  const archived = archiveStaleAgents(store, owner, { ephemeralAgeOutDays: 5, idleAgeOutDays: 14, nowMs });
  assert.deepEqual(archived.map(a => a.id).sort(), ['ephemeral-old', 'normal-old']);

  // Archiving frees capacity and hides archived agents from default query.
  assert.equal(nodeEnrolmentUsage(store, 'local').enrolled, 3);
  assert.deepEqual(store.query('agent').items.map(a => a.id).sort(), ['fresh-ephemeral', 'pinned-old', 'scheduled-old']);
  assert.equal(store.query('agent', { includeArchived: true }).items.length, 5);

  // Reactivate and promote ephemeral-old to pinned.
  const promoted = store.command(owner, { key: 'promote', action: 'agent.lifecycle', payload: { id: 'ephemeral-old', reactivate: true, pinned: true } });
  assert.equal(promoted.archivedAt, null);
  assert.equal(promoted.pinned, true);
  assert.equal(promoted.ephemeral, false);
  assert.equal(nodeEnrolmentUsage(store, 'local').enrolled, 4);
  assert.equal(store.query('agent').items.length, 4);
});

test('joined node operator on Node A can rename, pin/archive, and spawn/dispatch agents on Node B without operator_scope_mismatch', t => {
  const store = new BackendStore(':memory:');
  t.after(() => store.close());
  const owner = store.authenticate(store.bootstrap().token);
  const nodeA = bootstrapNode(store, owner, { key: 'a', id: 'sector7g', name: 'sector7g', mode: 'roots', roots: ['/play-a'], maxAgents: 10 });
  const nodeB = bootstrapNode(store, owner, { key: 'b', id: 'powerplant', name: 'powerplant', mode: 'roots', roots: ['/play-b'], maxAgents: 10 });
  const opA = store.authenticate(nodeA.operatorToken);
  const actorA = store.authenticate(nodeA.nodeToken);
  const actorB = store.authenticate(nodeB.nodeToken);

  // Enrol coordinator on Node A and target agent on Node B using Node A's operator.
  store.command(opA, { key: 'enrol-a', action: 'agent.enrol', payload: { id: 'smithers', nodeId: 'sector7g', name: 'smithers', directory: '/play-a/home', pinned: true } });
  store.command(opA, { key: 'attach-a', action: 'agent.attach', payload: { id: 'smithers', expectedBindingRevision: 0, conversationId: 'ses_a', directory: '/play-a/home', bindingId: 'bind-a' } });
  store.command(opA, { key: 'enrol-b', action: 'agent.enrol', payload: { id: 'homer', nodeId: 'powerplant', name: 'homer-old', directory: '/play-b/maint' } });
  store.command(opA, { key: 'attach-b', action: 'agent.attach', payload: { id: 'homer', expectedBindingRevision: 0, conversationId: 'ses_b', directory: '/play-b/maint', bindingId: 'bind-b' } });

  // Node A's operator renames, pins, archives, and reactivates Node B's agent.
  const renamed = store.command(opA, { key: 'rename-b', action: 'agent.rename', payload: { id: 'homer', expectedNameRevision: 0, name: 'homer' } });
  assert.equal(renamed.name, 'homer');
  const pinned = store.command(opA, { key: 'pin-b', action: 'agent.lifecycle', payload: { id: 'homer', pinned: true } });
  assert.equal(pinned.pinned, true);
  const archived = store.command(opA, { key: 'arch-b', action: 'agent.lifecycle', payload: { id: 'homer', archive: true } });
  assert.ok(archived.archivedAt);
  const reactivated = store.command(opA, { key: 'react-b', action: 'agent.lifecycle', payload: { id: 'homer', reactivate: true } });
  assert.equal(reactivated.archivedAt, null);

  // Node A's operator can create tasks & dispatch executions to Node B's agent.
  const task = store.command(opA, { key: 'task-b', action: 'task.create', payload: { id: 'task-cross', title: 'Check powerplant' } });
  const exec = store.command(opA, { key: 'exec-b', action: 'execution.request', payload: {
    id: 'exec-cross', taskId: task.id, taskRevision: task.revision, targetAgentId: 'homer', originAgentId: 'smithers', instructions: 'Run maintenance check',
  } });
  assert.equal(exec.targetNodeId, 'powerplant');

  // Coordinator on Node A can spawn an interactive agent on Node B within Node B's trusted roots.
  const spawn = store.command(actorA, { key: 'spawn-b', action: 'interactive.request', payload: {
    id: 'prep-cross', nodeId: 'powerplant', requesterAgentId: 'smithers', sourceConversationId: 'ses_a', sourceBindingRevision: 1,
    directory: '/play-b/new-worker', name: 'maint-bart', createDirectory: true, ephemeral: true,
  } });
  assert.equal(spawn.state, 'requested');

  // External non-trusted roots on Node B are still refused.
  assert.throws(() => store.command(opA, { key: 'bad-enrol', action: 'agent.enrol', payload: {
    id: 'outside-b', nodeId: 'powerplant', name: 'Outside', directory: '/etc/evil',
  } }), { code: 'operator_scope_mismatch' });
  // Node daemon credential still cannot impersonate owner operator.
  assert.throws(() => store.command(actorB, { key: 'node-rename', action: 'agent.rename', payload: {
    id: 'homer', expectedNameRevision: 1, name: 'No',
  } }), { code: 'forbidden' });
});
