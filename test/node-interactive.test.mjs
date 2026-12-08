import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, renameSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { BackendStore } from '../src/backend-store.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { NativeReceivers } from '../src/native-receivers.mjs';
import { tickInteractive } from '../src/node-interactive.mjs';
import { interactiveAuthority } from '../src/interactive-contract.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { call } from '../src/client.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { issueGrantApprovalSession } from '../src/grants.mjs';
import { createServer } from 'node:net';
import { tickAgentNotices } from '../src/node-notices.mjs';
import { interactiveRepairPreview } from '../src/interactive-repair.mjs';
import { digest } from '../src/protocol.mjs';

function fixture(t, { managed = false } = {}) {
  const root = mkdtempSync('/tmp/opencode/native-interactive-');
  const store = new BackendStore(':memory:');
  const owner = store.authenticate(store.bootstrap().token);
  const command = (actor, key, action, payload) => store.command(actor, { key, action, payload });
  const actors = {}, operators = {};
  for (const id of ['source', 'destination']) {
    const bundle = bootstrapNode(store, owner, { key: id, id, name: id, mode: 'roots', roots: [root], maxAgents: 25 });
    actors[id] = store.authenticate(bundle.nodeToken); operators[id] = store.authenticate(bundle.operatorToken);
  }
  command(owner, 'source-agent', 'agent.enrol', { id: 'initiator', nodeId: 'source', name: 'Initiator', directory: root });
  command(owner, 'source-attach', 'agent.attach', { id: 'initiator', expectedBindingRevision: 0, conversationId: 'ses_source', directory: root, bindingId: 'source-binding' });
  const grant = { id: 'grant', requesterAgentId: 'initiator', nodeId: 'destination', mode: 'roots', roots: [root],
    allowNewEnrolments: true, allowCreateDirectories: true, allowReplacement: true, allowDispatch: true, reviewPolicy: 'human', maxAgents: 10 };
  if (!managed) command(owner, 'grant', 'interactive.grant', grant);
  const request = command(actors.source, 'request', 'interactive.request', { id: 'preparation', ...(!managed ? { grantId: 'grant' } : {}), nodeId: 'destination',
    requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1,
    directory: join(root, 'discussion'), name: 'Discussion', createDirectory: true, topic: 'Discuss only the supplied topic.',
    ...(managed ? { permissionScope: { allowDispatch: true }, model: { id: 'inherited', providerID: 'fixture' } } : {}) });
  const journal = new NodeJournal(':memory:', { nodeId: 'destination', instanceId: store.instance });
  const receivers = new NativeReceivers(journal);
  if (!managed) receivers.put(`interactive-request:${request.id}`, request);
  const config = { nodeId: 'destination', stateDirectory: root, interactive: { mode: 'roots', roots: [root], herdrSocketPath: join(root, 'herdr.sock'),
    allowNewEnrolments: true, allowCreateDirectories: true, allowReplacement: true, model: { id: 'configured', providerID: 'fixture' } } };
  const f = { root, store, owner, actors, operators, command, grant, request, journal, receivers, config, workspaceCreates: 0, starts: 0, nativeCreates: 0,
    view: { protocol: 22, workspaces: [], tabs: [], panes: [], agents: [] }, sessions: new Map() };
  f.approve = decision => {
    const ui = store.authenticate(issueGrantApprovalSession(store, operators.source, { terminalId: 'human' }).token);
    return command(ui, 'approve-managed', 'grant.request_decide', { id: request.id, expectedRevision: request.revision,
      requestHash: request.requestHash, decision });
  };
  f.apiFor = actor => async (method, path, body) => {
    if (method === 'POST') return store.command(actor, body);
    const url = new URL(path, 'http://test'), [, plural, id, suffix] = url.pathname.slice(1).split('/');
    if (plural === 'info') return { features: { interactiveRecovery: true, interactiveCapacity: true } };
    if (suffix === 'authority') return interactiveAuthority(store, actor, id, { driverProtocol: Number(url.searchParams.get('driverProtocol') ?? 0) });
    const kind = plural.slice(0, -1);
    return id ? store.get(kind, id, true, true) : store.query(kind, Object.fromEntries([...url.searchParams].map(([k, v]) => [k, k === 'limit' ? Number(v) : v])));
  };
  f.api = f.apiFor(actors.destination);
  f.rpc = async (method, input) => {
    if (method === 'session.snapshot') return { snapshot: structuredClone(f.view) };
    if (method === 'workspace.rename') {
      if (f.failRename) throw Error('Naming unavailable');
      const workspace = f.view.workspaces.find(workspace => workspace.workspace_id === input.workspace_id);
      assert.ok(workspace); workspace.label = input.label;
      return { type: 'workspace_renamed', workspace };
    }
    if (method === 'workspace.create') {
      f.workspaceCreates++;
      const id = `w-test-${f.workspaceCreates}`;
      const workspace = { workspace_id: id, active_tab_id: `${id}:t1`, label: input.label };
      const tab = { workspace_id: id, tab_id: `${id}:t1` };
      const pane = { pane_id: `${id}:p1`, terminal_id: `terminal-${f.workspaceCreates}`, workspace_id: workspace.workspace_id, tab_id: tab.tab_id, cwd: input.cwd };
      f.view.workspaces.push(workspace); f.view.tabs.push(tab); f.view.panes.push(pane);
      if (f.revokeDuringWorkspace) command(owner, 'revoke', 'interactive.revoke', { id: 'grant', expectedRevision: 1 });
      if (f.loseWorkspaceReply) { f.loseWorkspaceReply = false; throw Object.assign(Error('lost workspace reply'), { code: 'herdr_uncertain' }); }
      return { type: 'workspace_created', workspace, tab, root_pane: pane };
    }
    if (method === 'agent.start') {
      f.starts++;
      assert.equal(input.args[0], '--session'); assert.ok(f.sessions.has(input.args[1]));
      const pane = f.view.panes.find(p => p.pane_id === input.pane_id);
      const agent = { ...pane, agent: 'opencode', name: input.name, interactive_ready: true, launch_pending: false,
        agent_session: { agent: 'opencode', kind: 'id', value: input.args[1] } };
      f.view.agents.push(agent); pane.agent = 'opencode';
      if (f.loseStartReply) { f.loseStartReply = false; throw Object.assign(Error('lost start reply'), { code: 'herdr_uncertain' }); }
      return { type: 'agent_started', agent };
    }
    throw Error(`Unexpected Herdr mutation: ${method}`);
  };
  f.native = async () => ({ url: 'http://127.0.0.1:1234', password: 'disposable', client: { session: {
    get: async ({ sessionID }) => {
      if (!f.sessions.has(sessionID)) throw Object.assign(Error('missing'), { status: 404 });
      return f.sessions.get(sessionID);
    }, create: async input => { f.nativeCreates++; const s = { ...input, projectID: 'global', time: { created: 1 } }; f.sessions.set(s.id, s); return s; },
  } } });
  f.resolve = async agentId => { const binding = receivers.resolve(agentId); return binding && { ...binding, native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }) } }; };
  f.tick = async () => {
    for (const r of store.all('provision_request')) receivers.put(`interactive-request:${r.id}`, r);
    await tickInteractive(journal, f.api, config, f.resolve, { rpc: f.rpc, native: f.native });
    return store.get('provision_request', request.id, false) ?? store.get('grant_request', request.id);
  };
  f.ready = async () => { for (let i = 0; i < 20; i++) { const r = await f.tick(); if (['ready', 'blocked'].includes(r.state)) return r; } throw Error(JSON.stringify(receivers.get(`interactive-op:${request.id}`))); };
  t.after(() => { journal.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('addressed interactive preparation opens an empty native chat, enrols/attaches and publishes exact placement without assigning work', async t => {
  const f = fixture(t), ready = await f.ready();
  assert.equal(ready.state, 'ready'); assert.equal(f.workspaceCreates, 1); assert.equal(f.starts, 1); assert.equal(f.nativeCreates, 1);
  assert.equal(ready.receipt.conversationId, f.request.desiredSessionId);
  assert.equal(f.view.workspaces[0].label, f.request.name);
  assert.equal(f.store.all('task').length, 0); assert.equal(f.store.all('execution').length, 0);
  assert.equal(f.sessions.get(f.request.desiredSessionId).metadata.relayDiscussionTopic, f.request.topic);
  assert.deepEqual(f.sessions.get(f.request.desiredSessionId).model, { id: 'configured', providerID: 'fixture' });
  assert.equal(f.receivers.get(`interactive-context:${ready.receipt.bindingId}`).authority, 'discussion_context_only');
  await f.tick(); assert.equal(f.starts, 1);
  assert.equal(JSON.stringify(ready).includes('disposable'), false);
});

test('interactive preparation records a deleted-agent attachment refusal without retrying publication', async t => {
  const f = fixture(t), api = f.api;
  let attempts = 0, deleted;
  f.api = async (method, path, body) => {
    if (body?.action === 'interactive.attach') {
      attempts++;
      // Inject a backend tombstone at publication without bypassing any of the driver checks.
      const agent = f.store.get('agent', body.payload.attachment.id);
      deleted = f.store.save('agent', { ...agent, revision: agent.revision + 1, deletedAt: '2026-12-07T00:00:00Z' });
    }
    return api(method, path, body);
  };
  const result = await f.ready();
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'agent_deleted');
  assert.deepEqual(f.receivers.get(`agent-deleted:${deleted.id}`), deleted);
  assert.equal(f.receivers.get(`attachment:interactive-${digest(result.id)}`).state, 'refused');
  assert.notEqual(f.receivers.receiver(deleted.id).state, 'pending');
  assert.equal(f.journal.receipt(`interactive:${result.id}:attach`).state, 'refused');
  await f.journal.flush(f.api);
  assert.equal(attempts, 1);
});

test('a prior deleted attachment cannot refuse or block the exact live attachment behind it', async t => {
  const f = fixture(t), liveKey = `interactive:${f.request.id}:attach`;
  const queue = f.journal.queue.bind(f.journal), api = f.api, sent = [];
  const deletedRequestId = 'unrelated', deletedAgentId = 'unrelated-agent';
  const deletedKey = `interactive:${deletedRequestId}:attach`, localDeletedKey = `interactive-${digest(deletedRequestId)}`;
  let deleted;
  f.api = async (method, path, body) => {
    if (body?.action === 'interactive.attach') sent.push(body.key);
    return api(method, path, body);
  };
  t.mock.method(f.journal, 'queue', (command, ...args) => {
    if (command.key === liveKey && !deleted) {
      const directory = join(f.root, 'unrelated'), name = 'Unrelated', sessionId = 'unrelated-session';
      const request = f.store.save('provision_request', { ...f.request, id: deletedRequestId, agentId: deletedAgentId, name, directory,
        desiredSessionId: sessionId, admissionRequired: false, state: 'attaching' });
      const agent = f.command(f.owner, 'unrelated-enrol', 'agent.enrol', { id: deletedAgentId, nodeId: 'destination', name, directory });
      f.receivers.enrol({ id: agent.id, name, directory, transport: 'tools' });
      const operation = f.receivers.prepare({ agentId: agent.id, identity: { sessionId, projectId: 'global', directory, createdAt: 1 },
        url: 'http://127.0.0.1:1234', authFile: join(f.root, 'unused-auth.json'), expectedGeneration: 0, key: localDeletedKey });
      deleted = f.store.save('agent', { ...agent, revision: agent.revision + 1, deletedAt: '2026-12-07T00:00:00Z' });
      f.receivers.put(`interactive-request:${request.id}`, request);
      queue({ key: deletedKey, action: 'interactive.attach', payload: { id: request.id, attachment: operation.command.payload } });
    }
    return queue(command, ...args);
  });

  for (let i = 0; i < 20 && !deleted; i++) await f.tick();
  assert.ok(deleted);
  assert.deepEqual(sent, [deletedKey]);
  assert.equal(f.journal.receipt(deletedKey).state, 'refused');
  assert.equal(f.journal.receipt(liveKey).state, 'pending');
  assert.equal(f.receivers.get(`attachment:interactive-${digest(f.request.id)}`).state, 'pending');
  assert.equal(f.store.get('provision_request', f.request.id).state, 'attaching');
  const ready = await f.ready();
  assert.equal(ready.state, 'ready');
  assert.equal(f.receivers.get(`attachment:${localDeletedKey}`).state, 'refused');
  assert.deepEqual(f.receivers.get(`agent-deleted:${deleted.id}`), deleted);
  assert.equal(f.receivers.get(`attachment:interactive-${digest(f.request.id)}`).state, 'recorded');
  assert.equal(f.receivers.receiver(f.request.agentId).state, 'active');
  assert.deepEqual(sent, [deletedKey, liveKey]);
});

test('trusted-root request auto-approves through Herdr, enrolment, attachment and dispatch without Grants UI', async t => {
  const f = fixture(t, { managed: true });
  delete f.config.interactive;
  f.config.herdr = { socketPath: join(f.root, 'herdr.sock') };
  const ready = await f.ready();
  assert.equal(ready.state, 'ready'); assert.equal(f.workspaceCreates, 1); assert.equal(f.nativeCreates, 1); assert.equal(f.starts, 1);
  assert.equal(f.store.get('agent', ready.agentId).bindingId, ready.receipt.bindingId);
  assert.deepEqual(ready.receipt.model, { id: 'inherited', providerID: 'fixture' });
  assert.equal(f.store.all('grant_request').length, 0);
  const payload = { id: ready.id, requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1,
    taskId: 'bounded', executionId: 'bounded', title: 'Trusted-root handover', instructions: 'Run the check.' };
  const execution = f.command(f.actors.source, 'managed-dispatch', 'interactive.dispatch', payload);
  assert.equal(execution.targetAgentId, ready.agentId); assert.equal(execution.reviewPolicy, 'none');
  await f.tick(); assert.deepEqual(f.command(f.actors.source, 'managed-dispatch', 'interactive.dispatch', payload), execution);
  assert.equal(f.store.all('execution').length, 1); assert.equal(f.starts, 1);
});

test('managed permission waits without filesystem effects when no driver is known or its observation is offline', async t => {
  const f = fixture(t, { managed: true }); delete f.config.interactive;
  assert.equal((await f.tick()).state, 'waiting_driver');
  assert.equal(existsSync(f.request.directory), false); assert.equal(f.starts, 0);
  f.config.herdr = { socketPath: join(f.root, 'herdr.sock') };
  const rpc = f.rpc; f.rpc = async () => { throw Error('Driver offline'); };
  assert.equal((await f.tick()).state, 'waiting_driver'); assert.equal(existsSync(f.request.directory), false);
  f.rpc = rpc;
  assert.equal((await f.ready()).state, 'ready');
});

test('verified enrolled TUI driver registration supplies managed provisioning without a legacy policy', async t => {
  const f = fixture(t, { managed: true }); delete f.config.interactive;
  const socket = join(f.root, 'verified.sock');
  let session = 'wrong-session';
  const server = createServer(connection => connection.on('data', data => {
    const request = JSON.parse(String(data));
    connection.end(`${JSON.stringify({ id: request.id, result: { snapshot: { protocol: 22,
      agents: [{ agent: 'opencode', agent_session: { kind: 'id', value: session } }], panes: [], tabs: [], workspaces: [] } } })}\n`);
  }));
  await new Promise(resolve => server.listen(socket, resolve));
  const worker = { agentId: 'local-driver', sessionId: 'ses_driver', bindingId: 'driver-binding', bindingRevision: 1, token: 'driver-token' };
  f.receivers.put('receiver:local-driver', { state: 'active', bindingId: worker.bindingId, generation: 1 });
  const nodeSocket = join(f.root, 'driver-node.sock');
  const service = await startNodeService({ journal: f.journal, socketPath: nodeSocket, workers: [worker], api: f.api });
  t.after(async () => { await service.close(); await new Promise(resolve => server.close(resolve)); });
  const connection = { socketPath: nodeSocket, token: worker.token };
  await assert.rejects(call(connection, 'POST', '/agent/interactive-driver', { herdrSocketPath: socket }), { code: 'native_placement_mismatch' });
  assert.equal(f.receivers.list('interactive-driver').length, 0);
  session = worker.sessionId;
  assert.equal((await call(connection, 'POST', '/agent/interactive-driver', { herdrSocketPath: socket })).state, 'registered');
  const { verifiedAt, ...driver } = f.receivers.get(`interactive-driver:${worker.agentId}`);
  assert.ok(Number.isFinite(Date.parse(verifiedAt)));
  assert.deepEqual(driver, { agentId: worker.agentId, bindingId: worker.bindingId, bindingRevision: worker.bindingRevision,
    conversationId: worker.sessionId, herdrSocketPath: socket });
  assert.equal((await f.ready()).state, 'ready');
  assert.equal(f.receivers.get(`interactive-op:${f.request.id}`).driverSocket, socket);
});

test('ambiguous discovered drivers wait until explicitly selected, then remain pinned for recovery', async t => {
  const f = fixture(t, { managed: true }); delete f.config.interactive;
  for (const id of ['one', 'two']) {
    const socket = join(f.root, `${id}.sock`), server = createServer(connection => connection.end());
    await new Promise(resolve => server.listen(socket, resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    f.receivers.put(`interactive-driver:${id}`, { agentId: id, herdrSocketPath: socket });
  }
  assert.equal((await f.tick()).state, 'waiting_driver'); assert.equal(existsSync(f.request.directory), false);
  f.config.herdr = { socketPath: join(f.root, 'two.sock') };
  await f.tick();
  assert.equal(f.receivers.get(`interactive-op:${f.request.id}`).driverSocket, f.config.herdr.socketPath);
  f.config.herdr.socketPath = join(f.root, 'one.sock');
  assert.equal((await f.ready()).state, 'ready');
  assert.equal(f.receivers.get(`interactive-op:${f.request.id}`).driverSocket, join(f.root, 'two.sock'));
});

test('blocked managed preparation inspects its pinned driver without static configuration', async t => {
  const f = fixture(t, { managed: true }); delete f.config.interactive;
  const socket = join(f.root, 'pinned.sock');
  const calls = [];
  const server = createServer(connection => connection.on('data', data => {
    const { id, method } = JSON.parse(String(data));
    calls.push(method);
    connection.end(`${JSON.stringify({ id, result: { snapshot: f.view } })}\n`);
  }));
  await new Promise(resolve => server.listen(socket, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  f.config.herdr = { socketPath: socket };
  for (let i = 0; i < 12 && !f.starts; i++) await f.tick();
  assert.equal(f.starts, 1);
  const key = `interactive-op:${f.request.id}`, op = f.receivers.get(key);
  assert.equal(op.driverSocket, socket);
  assert.equal(op.phase, 'opening');
  delete f.config.herdr;
  delete f.view.agents[0].interactive_ready;
  f.view.agents[0].agent_status = 'idle';
  const current = f.store.get('provision_request', f.request.id);
  f.command(f.actors.destination, 'block-opening', 'interactive.progress', { id: current.id, expectedRevision: current.revision,
    state: 'blocked', reason: 'Fixture interrupted launch observation' });
  const blocked = f.store.get('provision_request', f.request.id);
  f.receivers.put(`interactive-request:${blocked.id}`, blocked);
  // Do not inject RPC: only the saved operation points to the actual socket.
  await tickInteractive(f.journal, f.api, f.config, f.resolve, { native: f.native });
  assert.deepEqual(calls, ['session.snapshot']);
  const { checkpoint } = f.store.get('provision_request', blocked.id);
  assert.equal(checkpoint.safe, true);
  assert.deepEqual(checkpoint.unresolved, []);
  assert.deepEqual(checkpoint.placement, op.placement);
  assert.equal(checkpoint.phase, 'opening');
});

test('provisioned workspace naming failure does not undo or duplicate the active attachment', async t => {
  const f = fixture(t); f.failRename = true;
  assert.equal((await f.ready()).state, 'ready');
  assert.equal(f.receivers.get(`interactive-op:${f.request.id}`).workspaceNameState, 'unconfirmed');
  assert.equal(f.receivers.receiver(f.request.agentId).state, 'active');
  await f.tick(); assert.equal(f.starts, 1); assert.equal(f.nativeCreates, 1);
});

for (const loss of ['loseWorkspaceReply', 'loseStartReply']) test(`${loss} reconciles exact observations without repeating Herdr effects`, async t => {
  const f = fixture(t); f[loss] = true;
  assert.equal((await f.ready()).state, 'ready');
  assert.equal(f.workspaceCreates, 1); assert.equal(f.starts, 1); assert.equal(f.nativeCreates, 1);
});

test('revocation during workspace creation prevents native launch and leaves partial resources for inspection', async t => {
  const f = fixture(t); f.revokeDuringWorkspace = true;
  const result = await f.ready();
  assert.equal(result.state, 'blocked'); assert.equal(f.workspaceCreates, 1); assert.equal(f.starts, 0);
  assert.equal(f.view.workspaces.length, 1);
});

test('lost committed attachment reconciles locally after grant revocation without publishing false readiness', async t => {
  const f = fixture(t), api = f.api;
  let lost = false;
  f.api = async (method, path, body) => {
    const result = await api(method, path, body);
    if (body?.action === 'interactive.attach' && !lost) {
      lost = true;
      f.command(f.owner, 'revoke-after-attach', 'interactive.revoke', { id: 'grant', expectedRevision: 1 });
      throw Error('Lost committed attachment reply');
    }
    return result;
  };
  for (let i = 0; i < 12 && !lost; i++) await f.tick();
  assert.ok(lost); assert.equal(f.receivers.receiver(f.request.agentId).state, 'pending');
  await f.journal.flush(f.api); await f.tick();
  assert.equal(f.receivers.receiver(f.request.agentId).state, 'active');
  assert.equal(f.store.get('provision_request', f.request.id).state, 'blocked');
  assert.equal(f.store.all('execution').length, 0);
});

test('a lost workspace request with no observation is never replayed, including after later cancellation', async t => {
  const f = fixture(t);
  const rpc = f.rpc;
  f.rpc = async (method, input) => { if (method === 'workspace.create') { f.workspaceCreates++; throw Object.assign(Error('lost'), { code: 'herdr_uncertain' }); } return rpc(method, input); };
  for (let i = 0; i < 9; i++) await f.tick();
  let request = f.store.get('provision_request', f.request.id);
  assert.equal(request.state, 'uncertain'); assert.equal(f.workspaceCreates, 1); assert.equal(f.starts, 0);
  f.command(f.owner, 'cancel', 'interactive.cancel', { id: request.id, expectedRevision: request.revision, reason: 'Stop fixture' });
  await f.tick(); assert.equal(f.workspaceCreates, 1);
});

test('readiness is separate from one bounded authorised dispatch and retains human review policy', async t => {
  const f = fixture(t); await f.ready();
  const payload = { id: f.request.id, requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1,
    taskId: 'bounded-task', executionId: 'bounded-execution', title: 'Bounded check', instructions: 'Do only this check.' };
  const execution = f.command(f.actors.source, 'dispatch', 'interactive.dispatch', payload);
  assert.equal(execution.reviewPolicy, 'human'); assert.equal(execution.targetAgentId, f.request.agentId);
  assert.equal(execution.originAgentId, 'initiator'); assert.equal(execution.allowDelegation, undefined);
  assert.deepEqual(f.command(f.actors.source, 'dispatch', 'interactive.dispatch', payload), execution);
  assert.throws(() => f.command(f.actors.source, 'dispatch-again', 'interactive.dispatch', payload), { code: 'provisioning_not_ready' });
  assert.equal(f.store.all('task').length, 1); assert.equal(f.store.all('execution').length, 1);
});

test('prepared dispatch reuses an existing inspected task without recreating or changing its content', async t => {
  const f = fixture(t); await f.ready();
  const task = f.command(f.owner, 'existing-task', 'task.create', { id: 'existing', title: 'Human task', description: 'Preserve the actual source and handover', priority: 'high' });
  const payload = { id: f.request.id, requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1,
    taskId: task.id, taskRevision: task.revision, executionId: 'existing-execution', instructions: 'Read the original task and handover.' };
  const execution = f.command(f.actors.source, 'existing-dispatch', 'interactive.dispatch', payload);
  assert.equal(execution.taskId, task.id); assert.equal(execution.targetAgentId, f.request.agentId);
  assert.deepEqual(f.store.get('task', task.id), task); assert.equal(f.store.all('task').length, 1);
  assert.deepEqual(f.command(f.actors.source, 'existing-dispatch', 'interactive.dispatch', payload), execution);
  assert.equal(f.store.all('execution').length, 1);
});

test('legacy dispatch may reuse only an unchanged revision-one task, and an inspected missing task is never recreated', async t => {
  const f = fixture(t); await f.ready();
  const task = f.command(f.owner, 'existing-task', 'task.create', { id: 'existing', title: 'Human task' });
  const payload = { id: f.request.id, requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1,
    taskId: task.id, executionId: 'existing-execution', title: 'Human task', instructions: 'Bounded handover' };
  f.command(f.owner, 'edit-existing', 'task.update', { id: task.id, expectedRevision: 1, changes: { description: 'New requirements' } });
  assert.throws(() => f.command(f.actors.source, 'stale-legacy', 'interactive.dispatch', payload), { code: 'stale_revision' });
  assert.throws(() => f.command(f.actors.source, 'missing-inspected', 'interactive.dispatch', { ...payload, taskId: 'missing', taskRevision: 1 }), { code: 'task_not_found' });
  assert.equal(f.store.all('execution').length, 0); assert.equal(f.store.all('task').length, 1);
  const execution = f.command(f.actors.source, 'fresh-revision', 'interactive.dispatch', { ...payload, taskRevision: 2 });
  assert.equal(execution.taskRevision, 2);
});

for (const manualAssignment of [false, true]) test(`original refused dispatch reconciles without duplicate task/execution (manual assignment: ${manualAssignment})`, async t => {
  const f = fixture(t); await f.ready();
  f.command(f.owner, 'existing-task', 'task.create', { id: 'existing', title: 'Human task' });
  const sourceJournal = new NodeJournal(':memory:', { nodeId: 'source', instanceId: f.store.instance });
  const worker = { agentId: 'initiator', sessionId: 'ses_source', bindingId: 'source-binding', bindingRevision: 1, token: 'worker' };
  sourceJournal.db.prepare('INSERT INTO settings VALUES (?,?)').run('receiver:initiator', JSON.stringify({ state: 'active', bindingId: worker.bindingId, generation: 1 }));
  const sourceApi = f.apiFor(f.actors.source); let fixed = false, calls = 0;
  const api = async (method, path, body) => {
    if (body?.action === 'interactive.dispatch') {
      calls++;
      if (!fixed) throw Object.assign(Error('Unique task identity required'), { code: 'identity_conflict', status: 409 });
    }
    return sourceApi(method, path, body);
  };
  const socketPath = join(f.root, 'source-reconciliation.sock');
  const service = await startNodeService({ journal: sourceJournal, socketPath, workers: [worker], api,
    getBackendFeatures: async () => ({ interactiveExistingTaskDispatch: fixed }) });
  t.after(async () => { await service.close(); sourceJournal.close(); });
  const connection = { socketPath, token: worker.token }, body = { key: 'original', payload: { id: f.request.id, taskId: 'existing',
    executionId: 'original-execution', title: 'Human task', instructions: 'Original unchanged handover' } };
  const refused = await call(connection, 'POST', '/agent/interactive-dispatch', body);
  assert.equal(refused.state, 'refused'); assert.equal(refused.effectsUncertain, false); assert.equal(refused.applied, false);
  assert.equal(f.store.all('execution').length, 0); assert.equal(f.store.all('task').length, 1);
  const original = sourceJournal.receipt('interactive-source:initiator:original').command;
  await assert.rejects(call(connection, 'POST', '/agent/interactive-dispatch', { ...body,
    payload: { ...body.payload, instructions: 'Changed handover must not replace the original' } }), { code: 'operation_conflict' });
  assert.deepEqual(sourceJournal.receipt('interactive-source:initiator:original').command, original);
  if (manualAssignment) f.command(f.owner, 'manual-assignment', 'execution.request', { id: 'manual-execution', taskId: 'existing',
    taskRevision: 1, targetAgentId: f.request.agentId, instructions: 'Human TUI handover', reviewPolicy: 'none' });
  fixed = true;
  const result = await call(connection, 'POST', '/agent/interactive-dispatch', body);
  assert.equal(result.state, manualAssignment ? 'refused' : 'recorded');
  assert.deepEqual(sourceJournal.receipt('interactive-source:initiator:original').command, original);
  assert.equal(f.store.all('execution').length, 1); assert.equal(f.store.all('task').length, 1);
  if (manualAssignment) assert.equal(f.store.get('execution', 'original-execution', false), null);
  else { assert.equal(result.receipt.id, 'original-execution'); assert.equal(result.applied, true); assert.equal(result.error, undefined);
    assert.equal(result.dispatchReconciliation.refusals[0].error, 'identity_conflict'); }
  await call(connection, 'POST', '/agent/interactive-dispatch', body); assert.equal(calls, 2, 'No automatic repeated retry or duplicate dispatch');
  assert.equal(sourceJournal.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state='conflict'").get().n, 0);
});

test('existing-task dispatch refuses terminal/busy tasks without consuming preparation or editing tasks', async t => {
  const f = fixture(t); await f.ready();
  const finished = f.command(f.owner, 'finished', 'task.create', { id: 'finished', title: 'Finished', status: 'done' });
  const payload = { id: f.request.id, requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1,
    taskId: finished.id, taskRevision: finished.revision, executionId: 'must-not-exist', instructions: 'No task recreation' };
  assert.throws(() => f.command(f.actors.source, 'terminal', 'interactive.dispatch', payload), { code: 'task_terminal' });
  const task = f.command(f.owner, 'busy-task', 'task.create', { id: 'busy', title: 'Busy' });
  f.command(f.owner, 'existing-execution', 'execution.request', { id: 'manual', taskId: task.id, taskRevision: task.revision,
    targetAgentId: f.request.agentId, instructions: 'Already assigned' });
  assert.throws(() => f.command(f.actors.source, 'busy-dispatch', 'interactive.dispatch', { ...payload, taskId: task.id }), { code: 'task_busy' });
  assert.equal(f.store.get('provision_request', f.request.id).dispatchedExecutionId, undefined);
  assert.deepEqual(f.store.get('task', task.id), task); assert.equal(f.store.all('execution').length, 1);
});

test('ensure reuses an existing interactive receiver, while explicit replacement creates a new binding without closing the old pane', async t => {
  const f = fixture(t), original = await f.ready();
  const ensure = f.command(f.actors.source, 'ensure', 'interactive.request', { id: 'ensure', grantId: 'grant', nodeId: 'destination',
    requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1, agentId: original.agentId });
  for (let i = 0; i < 12 && f.store.get('provision_request', ensure.id).state !== 'ready'; i++) await f.tick();
  const reused = f.store.get('provision_request', ensure.id);
  assert.equal(reused.state, 'ready'); assert.equal(reused.receipt.reused, true);
  assert.equal(reused.receipt.bindingId, original.receipt.bindingId);
  assert.equal(f.workspaceCreates, 1); assert.equal(f.starts, 1);
  f.command(f.actors.source, 'replace', 'interactive.request', { id: 'replace', grantId: 'grant', nodeId: 'destination',
    requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1, agentId: original.agentId, instance: 'replace' });
  for (let i = 0; i < 14 && f.store.get('provision_request', 'replace').state !== 'ready'; i++) await f.tick();
  const replacement = f.store.get('provision_request', 'replace');
  assert.equal(replacement.state, 'ready'); assert.equal(replacement.receipt.generation, 2);
  assert.notEqual(replacement.receipt.conversationId, original.receipt.conversationId);
  assert.equal(f.view.agents.length, 2); assert.equal(f.store.all('agent').filter(a => a.nodeId === 'destination').length, 1);
  assert.equal(f.receivers.resolve(original.agentId, { bindingId: original.receipt.bindingId }).identity.sessionId, original.receipt.conversationId);
});

for (const sameSession of [true, false]) test(`ensure with initial work ${sameSession ? 'reuses a refreshed binding to the same session' : 'blocks after attachment to a different session'}`, async t => {
  const f = fixture(t), original = await f.ready();
  const initialTask = { taskId: 'ensured-task', executionId: 'ensured-execution', instructions: 'Run the check.' };
  const ensure = f.command(f.actors.source, 'ensure-task', 'interactive.request', { id: 'ensure-task', grantId: 'grant', nodeId: 'destination',
    requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1, agentId: original.agentId, initialTask });
  assert.equal(ensure.expectedBindingRevision, 1);
  assert.equal(ensure.previousConversationId, original.receipt.conversationId);
  const opKey = `interactive-op:${ensure.id}`;
  for (let i = 0; i < 10 && f.receivers.get(opKey)?.phase !== 'attaching'; i++) await f.tick();
  assert.equal(f.receivers.get(opKey).phase, 'attaching');

  const prior = f.receivers.resolve(original.agentId);
  const refresh = f.receivers.prepare({ agentId: original.agentId, identity: { ...prior.identity,
    sessionId: sameSession ? prior.identity.sessionId : 'ses_other', projectId: 'refreshed-project' }, url: prior.url, authFile: prior.authFile,
    expectedGeneration: ensure.expectedBindingRevision, key: 'confirmed-reattachment' });
  const refreshed = f.command(f.owner, 'confirm-reattachment', 'agent.attach', refresh.command.payload);
  f.receivers.confirm(refresh, refreshed);
  assert.equal(refreshed.bindingRevision, 2);
  assert.notEqual(refreshed.bindingId, original.receipt.bindingId);

  for (let i = 0; i < 10 && !['ready', 'blocked'].includes(f.store.get('provision_request', ensure.id).state); i++) await f.tick();
  const result = f.store.get('provision_request', ensure.id);
  assert.equal(f.journal.receipt(`interactive:${ensure.id}:attach`), null);
  assert.equal(f.receivers.get(`attachment:interactive-${digest(ensure.id)}`), null);
  assert.deepEqual([f.workspaceCreates, f.starts, f.nativeCreates], [1, 1, 1]);
  assert.equal(f.receivers.receiver(original.agentId).bindingId, refreshed.bindingId);
  if (!sameSession) {
    assert.equal(result.state, 'blocked');
    assert.equal(result.reason, 'stale_binding');
    assert.equal(result.dispatchedExecutionId, undefined);
    assert.equal(f.store.all('task').length, 0);
    assert.equal(f.store.all('execution').length, 0);
    return;
  }
  assert.equal(result.state, 'ready');
  assert.equal(result.receipt.conversationId, original.receipt.conversationId);
  assert.equal(result.receipt.bindingId, refreshed.bindingId);
  assert.equal(result.receipt.generation, 2);
  assert.equal(result.receipt.reused, true);
  assert.equal(f.receivers.get(`interactive-context:${refreshed.bindingId}`).requestId, ensure.id);
  assert.equal(result.dispatchedExecutionId, initialTask.executionId);
  assert.equal(f.store.get('execution', initialTask.executionId).targetAgentId, original.agentId);
  await f.tick();
  assert.equal(f.store.all('execution').length, 1);
});

for (const sameSession of [false, true]) test(`ensure with a stale local receiver ${sameSession ? 'waits for the newer same-session binding' : 'blocks a backend-only replacement without touching the old context'}`, async t => {
  const f = fixture(t), original = await f.ready();
  const contextKey = `interactive-context:${original.receipt.bindingId}`, context = { topic: 'Original topic' };
  f.receivers.put(contextKey, context);
  const priorReceiver = f.receivers.receiver(original.agentId);
  assert.equal(priorReceiver.generation, 1);
  const initialTask = { taskId: 'ensured-task', executionId: 'ensured-execution', instructions: 'Run the check.' };
  const ensure = f.command(f.actors.source, 'ensure-task', 'interactive.request', { id: 'ensure-task', grantId: 'grant', nodeId: 'destination',
    requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1, agentId: original.agentId,
    topic: 'New topic', initialTask });
  const opKey = `interactive-op:${ensure.id}`;
  for (let i = 0; i < 10 && f.receivers.get(opKey)?.phase !== 'attaching'; i++) await f.tick();
  assert.equal(f.receivers.get(opKey).phase, 'attaching');

  const backend = f.command(f.owner, 'attach-backend-only', 'agent.attach', { id: original.agentId, expectedBindingRevision: 1,
    bindingId: 'backend-binding', conversationId: sameSession ? original.receipt.conversationId : 'ses_other', directory: original.receipt.directory });
  assert.equal(backend.bindingRevision, 2);
  await f.tick();
  const result = f.store.get('provision_request', ensure.id);
  assert.equal(result.state, sameSession ? 'attaching' : 'blocked');
  assert.equal(result.reason, sameSession ? undefined : 'stale_binding');
  assert.equal(f.receivers.get(opKey).phase, result.state);
  assert.deepEqual(f.receivers.get(contextKey), context);
  assert.deepEqual(f.receivers.receiver(original.agentId), priorReceiver);
  assert.equal(f.journal.receipt(`interactive:${ensure.id}:attach`), null);
  assert.equal(f.receivers.get(`attachment:interactive-${digest(ensure.id)}`), null);
  assert.equal(result.dispatchedExecutionId, undefined);
  assert.equal(f.store.all('task').length, 0);
  assert.equal(f.store.all('execution').length, 0);
  if (!sameSession) return;

  // The local attachment record catches up to the already-confirmed backend binding.
  const priorBinding = f.receivers.resolve(original.agentId);
  f.receivers.put(`native-binding:${backend.bindingId}`, { ...priorBinding, id: backend.bindingId, receiverGeneration: backend.bindingRevision });
  f.receivers.put(`receiver:${original.agentId}`, { state: 'active', bindingId: backend.bindingId, generation: backend.bindingRevision });
  await f.tick();
  assert.equal(f.receivers.get(opKey).phase, 'verifying');
  await f.tick();
  const ready = f.store.get('provision_request', ensure.id);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.receipt.bindingId, backend.bindingId);
  assert.equal(ready.receipt.generation, 2);
  assert.equal(ready.dispatchedExecutionId, initialTask.executionId);
  assert.deepEqual(f.receivers.get(contextKey), context);
  assert.equal(f.journal.receipt(`interactive:${ensure.id}:attach`), null);
  assert.equal(f.store.all('execution').length, 1);
});

for (const timing of ['pending during opening', 'different session pending during opening', 'confirmed before verifying', 'confirmed during verification snapshot']) {
  test(`ensure with initial work handles a refresh ${timing}`, async t => {
    const f = fixture(t), original = await f.ready();
    const sameSession = !timing.startsWith('different session'), duringOpening = timing.endsWith('opening');
    const initialTask = { taskId: 'ensured-task', executionId: 'ensured-execution', instructions: 'Run the check.' };
    const ensure = f.command(f.actors.source, 'ensure-task', 'interactive.request', { id: 'ensure-task', grantId: 'grant', nodeId: 'destination',
      requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1, agentId: original.agentId,
      topic: 'Follow-up topic', initialTask });
    const op = () => f.receivers.get(`interactive-op:${ensure.id}`);
    const request = () => f.store.get('provision_request', ensure.id);
    const phase = duringOpening ? 'opening' : 'verifying';
    for (let i = 0; i < 10 && op()?.phase !== phase; i++) await f.tick();
    assert.equal(op().phase, phase);
    const prior = f.receivers.resolve(original.agentId);
    if (!duringOpening) {
      assert.equal(op().bindingId, prior.id);
      assert.equal(op().generation, 1);
    }
    const oldContext = f.receivers.get(`interactive-context:${prior.id}`);
    const prepareRefresh = () => {
      const refresh = f.receivers.prepare({ agentId: original.agentId, identity: { ...prior.identity,
        sessionId: sameSession ? prior.identity.sessionId : 'ses_other', projectId: 'refreshed-project' }, url: prior.url, authFile: prior.authFile,
        expectedGeneration: ensure.expectedBindingRevision, key: 'confirmed-reattachment' });
      assert.equal(refresh.state, 'pending');
      assert.equal(f.receivers.receiver(original.agentId).generation, 2);
      return refresh;
    };
    const confirmRefresh = refresh => {
      const confirmed = f.command(f.owner, 'confirm-reattachment', 'agent.attach', refresh.command.payload);
      f.receivers.confirm(refresh, confirmed);
      f.sessions.get(prior.identity.sessionId).projectID = refresh.binding.identity.projectId;
      assert.equal(confirmed.bindingRevision, 2);
      return confirmed;
    };
    let refreshed;
    if (duringOpening) {
      const pending = prepareRefresh();
      const before = request();
      await f.tick();
      assert.deepEqual(f.receivers.get(`interactive-context:${prior.id}`), oldContext);
      assert.equal(f.receivers.get(`interactive-context:${pending.binding.id}`), null);
      assert.equal(f.store.all('task').length, 0);
      assert.equal(f.store.all('execution').length, 0);
      assert.equal(f.journal.receipt(`interactive:${ensure.id}:attach`), null);
      if (!sameSession) {
        assert.equal(request().state, 'blocked');
        assert.equal(request().reason, 'stale_binding');
        return;
      }
      assert.deepEqual(request(), before);
      assert.equal(op().phase, 'opening');
      refreshed = confirmRefresh(pending);
    } else if (timing === 'confirmed before verifying') {
      refreshed = confirmRefresh(prepareRefresh());
    } else {
      const resolve = f.resolve;
      f.resolve = async agentId => {
        const binding = await resolve(agentId), snapshot = binding.native.snapshot;
        binding.native.snapshot = async () => {
          assert.equal(binding.id, prior.id);
          refreshed = confirmRefresh(prepareRefresh());
          f.resolve = resolve;
          return snapshot();
        };
        return binding;
      };
      await f.tick();
      assert.ok(refreshed);
      assert.equal(op().phase, 'verifying');
      assert.equal(op().bindingId, prior.id);
      assert.equal(request().dispatchedExecutionId, undefined);
      assert.equal(f.store.all('execution').length, 0);
    }

    for (let i = 0; i < 10 && !['ready', 'blocked'].includes(request().state); i++) await f.tick();
    const result = request();
    assert.equal(result.state, 'ready');
    assert.equal(result.receipt.conversationId, original.receipt.conversationId);
    assert.equal(result.receipt.bindingId, refreshed.bindingId);
    assert.equal(result.receipt.generation, 2);
    assert.equal(f.receivers.get(`interactive-context:${refreshed.bindingId}`).topic, ensure.topic);
    assert.deepEqual(f.receivers.get(`interactive-context:${prior.id}`), oldContext);
    assert.equal(f.journal.receipt(`interactive:${ensure.id}:attach`), null);
    assert.equal(result.dispatchedExecutionId, initialTask.executionId);
    assert.equal(f.store.get('execution', initialTask.executionId).targetAgentId, original.agentId);
    await f.tick();
    assert.equal(f.store.all('execution').length, 1);
  });
}

for (const timing of ['pending at ready GET', 'confirmed at ready GET', 'different session at ready GET', 'confirmed during ready POST', 'backend-only during ready POST']) {
  test(`ready publication handles binding refresh ${timing}`, async t => {
    const f = fixture(t), original = await f.ready();
    const initialTask = { taskId: 'ensured-task', executionId: 'ensured-execution', instructions: 'Run the check.' };
    const ensure = f.command(f.actors.source, 'ensure-task', 'interactive.request', { id: 'ensure-task', grantId: 'grant', nodeId: 'destination',
      requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1, agentId: original.agentId, initialTask });
    const op = () => f.receivers.get(`interactive-op:${ensure.id}`), request = () => f.store.get('provision_request', ensure.id);
    for (let i = 0; i < 10 && op()?.phase !== 'verifying'; i++) await f.tick();
    assert.equal(op().phase, 'verifying');
    assert.equal(op().generation, 1);
    const oldBinding = f.receivers.resolve(original.agentId), oldKey = `interactive:${ensure.id}:progress-ready-${request().revision}`;
    const differentSession = timing.startsWith('different session'), backendOnly = timing.startsWith('backend-only');
    const duringGet = timing.endsWith('GET'), pendingOnly = timing.startsWith('pending');
    let refresh, refreshed, renamed = false, injected = false;
    const prepareRefresh = () => f.receivers.prepare({ agentId: original.agentId, identity: { ...oldBinding.identity,
      sessionId: differentSession ? 'ses_other' : oldBinding.identity.sessionId, projectId: 'refreshed-project' }, url: oldBinding.url,
      authFile: oldBinding.authFile, expectedGeneration: 1, key: 'confirmed-reattachment' });
    const confirmRefresh = () => {
      const payload = backendOnly ? { id: original.agentId, expectedBindingRevision: 1, bindingId: 'backend-binding',
        conversationId: original.receipt.conversationId, directory: original.receipt.directory } : refresh.command.payload;
      refreshed = f.command(f.owner, 'confirm-reattachment', 'agent.attach', payload);
      if (!backendOnly) f.receivers.confirm(refresh, refreshed);
      assert.equal(refreshed.bindingRevision, 2);
    };
    const api = f.api, rpc = f.rpc, readyPosts = [];
    f.rpc = async (method, input) => {
      const result = await rpc(method, input);
      if (method === 'workspace.rename') renamed = true;
      return result;
    };
    f.api = async (method, path, body) => {
      const readyGet = method === 'GET' && path === `/v1/provision_requests/${ensure.id}` && renamed;
      const readyPost = body?.action === 'interactive.progress' && body.payload.state === 'ready' && body.payload.id === ensure.id;
      if (readyPost) readyPosts.push(body);
      if (!injected && (duringGet ? readyGet : readyPost)) {
        injected = true;
        if (!backendOnly) refresh = prepareRefresh();
        if (!pendingOnly) confirmRefresh();
      }
      return api(method, path, body);
    };
    await f.tick();
    assert.ok(injected);
    assert.equal(request().state, 'attaching');
    assert.equal(op().phase, 'verifying');
    assert.equal(request().dispatchedExecutionId, undefined);
    assert.equal(f.store.all('task').length, 0);
    assert.equal(f.store.all('execution').length, 0);
    if (duringGet) {
      assert.deepEqual(readyPosts, []);
      assert.equal(f.journal.receipt(oldKey), null, 'No obsolete ready command was queued');
    } else {
      assert.deepEqual(readyPosts.map(post => post.key), [oldKey]);
      const item = f.journal.receipt(oldKey);
      assert.equal(item.state, 'superseded');
      assert.equal(item.error, 'stale_binding');
      assert.equal(item.applied, false);
      assert.equal(item.effectsUncertain, false);
    }
    if (differentSession) {
      await f.tick();
      assert.equal(request().state, 'blocked');
      assert.equal(request().reason, 'stale_binding');
      assert.equal(f.store.all('execution').length, 0);
      assert.deepEqual(readyPosts, []);
      return;
    }
    if (pendingOnly || backendOnly) {
      await f.tick();
      assert.equal(op().phase, 'verifying');
      assert.equal(op().blocker, undefined);
      assert.equal(readyPosts.length, pendingOnly ? 0 : 1);
      assert.equal(f.store.all('execution').length, 0);
      if (pendingOnly) confirmRefresh();
      else {
        f.receivers.put(`native-binding:${refreshed.bindingId}`, { ...oldBinding, id: refreshed.bindingId,
          receiverGeneration: refreshed.bindingRevision, identity: { ...oldBinding.identity, projectId: 'refreshed-project' } });
        f.receivers.put(`receiver:${original.agentId}`, { state: 'active', bindingId: refreshed.bindingId, generation: refreshed.bindingRevision });
      }
    }
    for (let i = 0; i < 10 && !['ready', 'blocked'].includes(request().state); i++) await f.tick();
    const result = request();
    assert.equal(result.state, 'ready');
    assert.equal(result.receipt.bindingId, refreshed.bindingId);
    assert.equal(result.receipt.generation, 2);
    assert.equal(result.dispatchedExecutionId, initialTask.executionId);
    assert.equal(f.store.get('execution', initialTask.executionId).targetAgentId, original.agentId);
    assert.deepEqual(readyPosts.map(post => post.key), duringGet ? [`${oldKey}-g2`] : [oldKey, `${oldKey}-g2`]);
    assert.equal(f.journal.receipt(`${oldKey}-g2`).state, 'recorded');
    await f.tick();
    assert.equal(f.store.all('execution').length, 1);
  });
}

test('a changed receiver after readiness refuses dispatch without creating a task', async t => {
  const f = fixture(t), ready = await f.ready();
  f.command(f.owner, 'replace-outside', 'agent.attach', { id: ready.agentId, expectedBindingRevision: 1,
    conversationId: 'ses_elsewhere', directory: f.request.directory, bindingId: 'elsewhere' });
  assert.throws(() => f.command(f.actors.source, 'stale-work', 'interactive.dispatch', { id: f.request.id, requesterAgentId: 'initiator',
    sourceConversationId: 'ses_source', sourceBindingRevision: 1, taskId: 'task', executionId: 'execution', title: 'Check', instructions: 'Check' }), { code: 'stale_binding' });
  assert.equal(f.store.all('task').length, 0);
});

test('new sessions pin the inherited requester model, and existing sessions retain their human-selected model', async t => {
  const f = fixture(t);
  delete f.config.interactive.model;
  const request = f.store.get('provision_request', f.request.id);
  // Fixture seed represents the source connector's verified native-model capture.
  f.store.save('provision_request', { ...request, model: { id: 'gpt-6.1-sol', providerID: 'github-copilot', variant: 'high' } });
  const ready = await f.ready();
  assert.deepEqual(ready.receipt.model, { id: 'gpt-6.1-sol', providerID: 'github-copilot', variant: 'high' });
  const session = f.sessions.get(ready.receipt.conversationId);
  session.model = { id: 'human-choice', providerID: 'fixture' };
  f.command(f.actors.source, 'keep-human-model', 'interactive.request', { id: 'keep-human-model', grantId: 'grant', nodeId: 'destination',
    requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1, agentId: ready.agentId });
  for (let i = 0; i < 12 && f.store.get('provision_request', 'keep-human-model').state !== 'ready'; i++) await f.tick();
  assert.deepEqual(f.store.get('provision_request', 'keep-human-model').receipt.model, { id: 'human-choice', providerID: 'fixture' });
  assert.equal(f.nativeCreates, 1);
});

test('source and destination authority cannot be widened or granted by a node credential', async t => {
  const f = fixture(t);
  assert.throws(() => f.command(f.actors.source, 'self-grant', 'interactive.grant', { ...f.grant, id: 'self' }), { code: 'forbidden' });
  assert.throws(() => f.command(f.actors.destination, 'foreign-source', 'interactive.request', { ...f.request, id: 'foreign' }), { code: 'invalid_request' });
  assert.throws(() => f.command(f.actors.source, 'outside', 'interactive.request', { id: 'outside', grantId: 'grant', nodeId: 'destination',
    requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1, directory: '/outside', name: 'Outside' }), { code: 'provisioning_directory_forbidden' });
  assert.throws(() => f.command(f.actors.destination, 'raw-enrol', 'agent.enrol', { id: 'raw', nodeId: 'destination', name: 'Raw', directory: f.root }), { code: 'forbidden' });
});

test('node-local scoped tools forward through the backend even when the source and destination share a physical host', async t => {
  const f = fixture(t);
  const sourceJournal = new NodeJournal(':memory:', { nodeId: 'source', instanceId: f.store.instance });
  sourceJournal.db.prepare('INSERT INTO settings VALUES (?,?)').run('receiver:initiator', JSON.stringify({ state: 'active', bindingId: 'source-binding', generation: 1 }));
  const socketPath = join(f.root, 'source.sock');
  const worker = { agentId: 'initiator', sessionId: 'ses_source', bindingId: 'source-binding', bindingRevision: 1, token: 'worker' };
  const service = await startNodeService({ journal: sourceJournal, socketPath, workers: [worker], api: f.apiFor(f.actors.source) });
  t.after(async () => { await service.close(); sourceJournal.close(); });
  const connection = { socketPath, token: 'worker' };
  assert.equal((await call(connection, 'POST', '/agent/interactive-grants', {})).items.length, 1);
  assert.equal((await call(connection, 'POST', '/agent/interactive-status', { id: f.request.id })).state, 'requested');
  await assert.rejects(call(connection, 'POST', '/agent/interactive-prepare', { key: 'spoof', payload: { id: 'spoof', requesterAgentId: 'foreign' } }), { code: 'invalid_request' });
  sourceJournal.save({ id: 'job', bindingId: worker.bindingId, nativeConversationId: worker.sessionId, state: 'observing', execution: { state: 'accepted', targetAgentId: worker.agentId } });
  const preparation = await call(connection, 'POST', '/agent/interactive-prepare', { key: 'during-work', payload: {
    id: 'during-work', grantId: 'grant', nodeId: 'destination', directory: join(f.root, 'during-work'), name: 'During work' } });
  assert.equal(preparation.state, 'recorded');
  assert.equal(preparation.receipt.state, 'requested');
  assert.equal(f.store.all('execution').length, 0, 'Preparation does not dispatch another execution');
});

test('a linked repair resumes a legacy blocked directory without a duplicate agent, session, workspace or captured task', async t => {
  const f = fixture(t);
  f.store.save('provision_grant', { ...f.store.get('provision_grant', 'grant'), maxAgents: 1 });
  f.store.save('provision_request', { ...f.store.get('provision_request', f.request.id), admissionRequired: false, admission: undefined });
  for (let i = 0; i < 12; i++) {
    const directory = join(f.root, `existing-${i}`);
    f.command(f.owner, `existing-${i}`, 'agent.enrol', { id: `existing-${i}`, nodeId: 'destination', name: `Existing ${i}`, directory });
    f.receivers.enrol({ id: `existing-${i}`, directory, name: `Existing ${i}`, transport: 'tools' });
  }
  assert.equal((await f.ready()).state, 'blocked'); assert.ok(existsSync(f.request.directory));
  await f.tick();
  const preview = interactiveRepairPreview(f.store, f.owner, { id: f.request.id });
  assert.equal(preview.eligible, true); assert.equal(preview.checkpoint.phase, 'directory');
  const before = readFileSync(join(f.request.directory, '.relay-workspace-owner'), 'utf8');
  const ui = f.store.authenticate(issueGrantApprovalSession(f.store, f.operators.source, { terminalId: 'human-repair' }).token);
  const permission = f.command(ui, 'repair-original', 'grant.repair_request', { id: 'repair-original', preparationId: f.request.id,
    expectedRevision: preview.expectedRevision, scope: preview.scope, previewHash: preview.previewHash });
  f.command(ui, 'approve-repair', 'grant.request_decide', { id: permission.id, expectedRevision: 1, requestHash: permission.requestHash, decision: 'approve_once' });
  const ready = await f.ready();
  assert.equal(ready.state, 'ready'); assert.equal(ready.agentId, f.request.agentId); assert.equal(ready.desiredSessionId, f.request.desiredSessionId);
  assert.equal(readFileSync(join(f.request.directory, '.relay-workspace-owner'), 'utf8'), before);
  assert.equal(f.workspaceCreates, 1); assert.equal(f.nativeCreates, 1); assert.equal(f.starts, 1);
  const task = f.command(f.owner, 'captured-task', 'task.create', { id: 'captured', title: 'Captured compatibility task' });
  const payload = { id: f.request.id, requesterAgentId: 'initiator', sourceConversationId: 'ses_source', sourceBindingRevision: 1,
    taskId: task.id, taskRevision: task.revision, executionId: 'captured-execution', instructions: 'Only the captured compatibility test.' };
  const execution = f.command(f.actors.source, 'captured-dispatch', 'interactive.dispatch', payload);
  assert.equal(execution.targetAgentId, f.request.agentId); assert.equal(f.store.all('task').length, 1);
  assert.deepEqual(f.store.get('task', task.id), task); assert.equal(ready.repairHistory[0].reason, 'agent_limit');
  await f.tick(); assert.equal(f.workspaceCreates, 1); assert.equal(f.starts, 1);
});

test('capacity admission precedes directory creation and a lost reservation response is not an extra slot', async t => {
  const f = fixture(t), api = f.api;
  let lost = false;
  f.api = async (method, path, body) => {
    const result = await api(method, path, body);
    if (body?.action === 'interactive.reserve' && !lost) { lost = true; throw Error('Lost reservation receipt'); }
    return result;
  };
  await f.tick(); assert.ok(lost); assert.equal(existsSync(f.request.directory), false);
  assert.equal(f.store.get('provision_request', f.request.id).admission.state, 'reserved');
  await f.journal.flush(f.api);
  assert.equal((await f.ready()).state, 'ready'); assert.equal(f.nativeCreates, 1); assert.equal(f.starts, 1);
});

test('a changed directory after repair approval is refused before any native effect', async t => {
  const f = fixture(t); f.revokeDuringWorkspace = true;
  assert.equal((await f.ready()).state, 'blocked'); await f.tick();
  const preview = interactiveRepairPreview(f.store, f.owner, { id: f.request.id });
  assert.equal(preview.eligible, true);
  const ui = f.store.authenticate(issueGrantApprovalSession(f.store, f.operators.source, { terminalId: 'human' }).token);
  const permission = f.command(ui, 'repair', 'grant.repair_request', { id: 'repair', preparationId: f.request.id, expectedRevision: preview.expectedRevision, scope: preview.scope, previewHash: preview.previewHash });
  f.command(ui, 'approve', 'grant.request_decide', { id: permission.id, expectedRevision: 1, requestHash: permission.requestHash, decision: 'approve_once' });
  // Keeping the original inode allocated makes replacement deterministic even
  // on filesystems that immediately recycle a deleted directory's inode.
  const original = `${f.request.directory}-original`;
  renameSync(f.request.directory, original); mkdirSync(f.request.directory);
  assert.notEqual(lstatSync(f.request.directory).ino, lstatSync(original).ino);
  assert.equal((await f.ready()).reason, 'repair_checkpoint_changed'); assert.equal(f.starts, 0); assert.equal(f.nativeCreates, 1);
});

for (const observed of [false, true]) test(`lost native session creation reconciles observations without a resend (observed: ${observed})`, async t => {
  const f = fixture(t), native = f.native;
  f.native = async () => {
    const connection = await native(), create = connection.client.session.create;
    connection.client.session.create = async input => {
      if (observed) await create(input); else f.nativeCreates++;
      throw Object.assign(Error('Lost native create response'), { status: 503 });
    };
    return connection;
  };
  for (let i = 0; i < 14; i++) await f.tick();
  assert.equal(f.nativeCreates, 1);
  assert.equal(f.store.get('provision_request', f.request.id).state, observed ? 'ready' : 'uncertain');
  assert.equal(f.starts, observed ? 1 : 0);
});

test('an upgraded driver resumes a first-hop node-upgrade wait without replacing the preparation', async t => {
  const f = fixture(t), request = f.store.get('provision_request', f.request.id);
  f.command(f.actors.destination, 'old-driver-report', 'interactive.progress', { id: request.id, expectedRevision: request.revision,
    state: 'blocked', reason: 'interactive_node_upgrade_required' });
  f.receivers.put(`interactive-op:${request.id}`, { id: request.id, directory: request.directory, phase: 'blocked', blocker: 'interactive_node_upgrade_required' });
  assert.equal(existsSync(request.directory), false);
  const ready = await f.ready(); assert.equal(ready.state, 'ready'); assert.equal(ready.agentId, request.agentId);
  assert.equal(f.nativeCreates, 1); assert.equal(f.workspaceCreates, 1); assert.equal(f.starts, 1);
});
