import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BackendStore } from '../src/backend-store.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { NativeReceivers } from '../src/native-receivers.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { tickInteractive } from '../src/node-interactive.mjs';
import { nodeEnrolmentUsage } from '../src/interactive-capacity.mjs';
import { interactiveAuthority } from '../src/interactive-contract.mjs';
import { archiveStaleAgents } from '../src/agent-lifecycle.mjs';
import { SIMPSONS_POOL, pickSimpsonsName } from '../src/simpsons-names.mjs';
import { call } from '../src/client.mjs';

test('Simpsons name pool has 38 unique characters including frink and hibbert, excludes pinned names, avoids active names, and handles exhaustion', () => {
  assert.equal(SIMPSONS_POOL.length, 38);
  for (const reserved of ['homer', 'carl', 'willie', 'lenny', 'barney', 'otto', 'skinner', 'smithers']) {
    assert.equal(SIMPSONS_POOL.includes(reserved), false, `${reserved} is pinned`);
  }
  assert.equal(SIMPSONS_POOL.includes('frink'), true);
  assert.equal(SIMPSONS_POOL.includes('hibbert'), true);
  assert.equal(new Set(SIMPSONS_POOL).size, SIMPSONS_POOL.length);
  const first = pickSimpsonsName('herdr-relay', [], { random: () => 0 });
  assert.equal(first, 'herdr-relay-bart');
  const second = pickSimpsonsName('herdr-relay', ['herdr-relay-bart'], { random: () => 0 });
  assert.equal(second, 'herdr-relay-marge');
  const allTaken = SIMPSONS_POOL.map(c => `repo-${c}`);
  const overflow = pickSimpsonsName('repo', allTaken, { random: () => 0 });
  assert.equal(overflow, 'repo-bart-2');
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
