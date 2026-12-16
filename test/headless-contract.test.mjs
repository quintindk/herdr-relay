import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { BackendStore } from '../src/backend-store.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { headlessAuthority, headlessProbeId, headlessRunAuthority } from '../src/headless-setup-contract.mjs';
import { digest } from '../src/protocol.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { call } from '../src/client.mjs';
import { inspectContract, tickHeadlessContractUpdates } from '../src/node-headless-contract.mjs';
import { buildGrantsView } from '../src/grants-view.mjs';
import { nativeBoard } from '../src/native-board.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { agentDeletionPreview } from '../src/agent-lifecycle.mjs';
import { inspectDatabase } from '../src/upgrade-safety.mjs';
import { readHeadlessSetupStatus } from '../src/headless-setup-status.mjs';
import { tickAutomation } from '../src/node-automation.mjs';
import relayPlugin from '../packages/opencode-relay/server.mjs';
import { headlessSessionPermissions } from '../src/headless-permissions.mjs';

async function fixture(t, { joined = true } = {}) {
  const root = mkdtempSync('/tmp/opencode/contract-revisions-'), database = join(root, 'backend.sqlite'), store = new BackendStore(database);
  const owner = store.authenticate(store.bootstrap().token), command = (key, action, payload, actor = owner) => store.command(actor, { key, action, payload });
  const bundle = joined ? bootstrapNode(store, owner, { key: 'node', id: 'node', name: 'Worker node', mode: 'roots', roots: [root] }) : null;
  if (!joined) command('worker-node', 'node.enrol', { id: 'node', name: 'Worker node' });
  const node = store.authenticate(bundle?.nodeToken ?? store.enrolCredential(owner, 'node', 'legacy-node').token);
  const operator = bundle && store.authenticate(bundle.operatorToken);
  command('coordinator', 'agent.enrol', { id: 'mason', nodeId: 'node', directory: root, name: 'Mason' });
  command('attach', 'agent.attach', { id: 'mason', expectedBindingRevision: 0, conversationId: 'coordinator-session', directory: root, bindingId: 'coordinator-binding' });
  command('peer', 'agent.enrol', { id: 'peer', nodeId: 'node', directory: root, name: 'Peer' });
  command('attach-peer', 'agent.attach', { id: 'peer', expectedBindingRevision: 0, conversationId: 'peer-session', directory: root, bindingId: 'peer-binding' });
  const contract = '.opencode/skills/sweep/SKILL.md', protocol = '.opencode/skills/sweep/protocol.md';
  mkdirSync(join(root, '.opencode/skills/sweep'), { recursive: true }); writeFileSync(join(root, contract), 'Approved instructions');
  const grant = command('grant', 'headless.grant', { id: 'grant', requesterAgentId: 'mason', nodeId: 'node', name: 'sweep', directory: root,
    model: { providerID: 'provider', id: 'model', integrationID: 'auth', connectionId: 'connection' }, permissions: { mcp: true, shell: false }, contract,
    schedule: { id: 'sweep', cron: '0 7-18 * * 1-5', timezone: 'Africa/Johannesburg', reviewPolicy: 'none' } });
  let setup = command('setup', 'headless.request', { grantId: grant.id, requesterAgentId: 'mason', sourceConversationId: 'coordinator-session', sourceBindingRevision: 1 }, node);
  const agent = command('register', 'headless.register', { id: setup.id }, node);
  command('advertise', 'agent.advertise', { id: agent.id, expectedRevision: agent.revision, availability: 'available', conversationId: setup.sessionId, bindingRevision: 1 }, node);
  const probe = command('probe', 'headless.probe', { id: setup.id }, node);
  const completed = store.save('execution', { ...probe, revision: probe.revision + 1, state: 'completed', result: { candidate: 'headless-readiness' } });
  store.event('execution.completed', completed, node, 'fixture-native-completion');
  setup = command('activate', 'headless.activate', { id: setup.id, receipt: { nativeTerminalId: 'idle', permissionsToolCallId: 'permission', permissions: grant.permissions, accessDigest: 'access' } }, node);
  command('ack', 'schedule.acknowledge', { id: 'sweep', expectedRevision: 1 }, node);
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: store.instance });
  const socketPath = join(root, 'node.sock');
  const worker = { agentId: 'mason', sessionId: 'coordinator-session', bindingId: 'coordinator-binding', bindingRevision: 1, socketPath, token: 'coordinator' };
  const peer = { agentId: 'peer', sessionId: 'peer-session', bindingId: 'peer-binding', bindingRevision: 1, socketPath, token: 'peer' };
  const headless = { agentId: agent.id, sessionId: setup.sessionId, bindingId: setup.bindingId, bindingRevision: 1, socketPath, token: 'headless', headlessSetupId: setup.id };
  for (const receiver of [worker, peer, headless]) journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`receiver:${receiver.agentId}`,
    JSON.stringify({ state: 'active', bindingId: receiver.bindingId, generation: 1 }));
  journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`headless-op:${setup.id}`, JSON.stringify({ phase: 'ready', contractDigest: digest('Approved instructions') }));
  const api = async (method, path, body) => {
    if (method === 'POST') return store.command(node, body);
    if (path.startsWith('/v1/events')) return store.events({ cursor: new URL(path, 'http://local').searchParams.get('cursor') ?? undefined });
    if (path === '/v1/snapshot') return store.snapshot();
    if (path.endsWith('/authority')) return headlessAuthority(store, node, path.split('/')[3]);
    const [, , collection, id] = path.split('/'); return store.get(collection.slice(0, -1), id);
  };
  await journal.poll(api);
  const service = await startNodeService({ journal, api, socketPath, workers: [worker, peer, headless], getBackendFeatures: async () => ({ headlessContractRevisions: true, headlessSetup: true, nodeHeadlessGrants: true }) });
  const f = { root, database, store, owner, node, operator, command, grant, setup, journal, api, worker, peer, headless, contract, protocol, idle: true };
  f.candidates = [{ path: contract, content: 'Separate bounded email, Teams and calendar queries. Follow protocol.md.' }, { path: protocol, content: 'Candidates first. Check original messages and later replies. Use available tools only. Report gaps.' }];
  f.preview = (files = f.candidates) => call(worker, 'POST', '/agent/headless-contract-preview', { setupId: setup.id, files });
  f.request = async (key = 'v1', files = f.candidates) => {
    const preview = await f.preview(files);
    const body = { setupId: setup.id, files, key, previewHash: preview.previewHash };
    return { preview, body, request: (await call(worker, 'POST', '/agent/headless-contract-request', body)).receipt };
  };
  f.approve = request => command(`approve-${request.id}`, 'grant.request_decide', { id: request.id, expectedRevision: request.revision, requestHash: request.requestHash, decision: 'approve_once' });
  f.tick = async () => { await journal.poll(api); await tickHeadlessContractUpdates(journal, api, async () => ({ id: setup.bindingId, native: { snapshot: async () => ({ messages: [], idle: f.idle, inbox: [] }) } })); };
  t.after(async () => { await service.close(); journal.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('joined operators can request headless setup and contract updates across nodes', async t => {
  const f = await fixture(t);
  const bundle = bootstrapNode(f.store, f.owner, { key: 'remote', id: 'remote', name: 'Remote', mode: 'roots', roots: [join(f.root, 'elsewhere')] });
  const remote = f.store.authenticate(bundle.operatorToken);
  const remoteGrant = f.command('remote-grant', 'headless.grant', { id: 'remote-grant', requesterAgentId: f.grant.requesterAgentId,
    nodeId: f.setup.nodeId, name: 'Second job', directory: f.root, model: f.grant.model, permissions: f.grant.permissions,
    contract: f.contract, schedule: { ...f.grant.schedule, id: 'remote-schedule' } }, remote);
  const remoteSetup = f.command('remote-setup', 'headless.request', { grantId: remoteGrant.id }, remote);
  assert.equal(remoteSetup.state, 'requested'); assert.equal(remoteSetup.nodeId, f.setup.nodeId);
  const { setupId, expectedRevision, grantRevision, baseRevision, baseline, fromDigest, files, previewHash } = await f.preview();
  const input = { id: 'operator-contract', setupId, expectedRevision, grantRevision, baseRevision, baseline, fromDigest, files, previewHash };
  assert.equal(f.command('remote-contract', 'headless.contract_request', input, remote).state, 'awaiting_approval');
  assert.equal(f.command('local-contract', 'headless.contract_request', { ...input, id: 'local-contract' }, f.operator).state, 'awaiting_approval');
  assert.equal(f.command('root-contract', 'headless.contract_request', { ...input, id: 'owner-contract' }).state, 'awaiting_approval');
});

test('a remote enrolled plugin previews and requests a recorded baseline without the destination journal', async t => {
  const f = await fixture(t);
  const remoteBundle = bootstrapNode(f.store, f.owner, { key: 'remote', id: 'remote', name: 'Remote', mode: 'roots', roots: ['/source-node'] });
  const node = f.store.authenticate(remoteBundle.nodeToken);
  f.command('source', 'agent.enrol', { id: 'source', nodeId: node.id, directory: '/source-node', name: 'Remote coordinator' });
  f.command('source-attach', 'agent.attach', { id: 'source', expectedBindingRevision: 0, conversationId: 'ses_remote', directory: '/source-node', bindingId: 'remote-binding' });
  const journal = new NodeJournal(':memory:', { nodeId: node.id, instanceId: f.store.instance });
  const worker = { agentId: 'source', sessionId: 'ses_remote', bindingId: 'remote-binding', bindingRevision: 1,
    socketPath: join(f.root, 'remote.sock'), token: 'fixture' };
  journal.db.prepare('INSERT INTO settings VALUES (?,?)').run('receiver:source', JSON.stringify({ state: 'active', bindingId: worker.bindingId, generation: 1 }));
  const api = (method, path, body) => method === 'POST' ? f.store.command(node, body) : path.endsWith('/authority') ?
    headlessAuthority(f.store, node, f.setup.id) : f.api(method, path, body);
  const service = await startNodeService({ journal, api, socketPath: worker.socketPath, workers: [worker], getBackendFeatures: () => ({ headlessContractRevisions: true }) });
  t.after(async () => { await service.close(); journal.close(); });
  const workerContextFile = join(f.root, 'remote-worker.json'); writeFileSync(workerContextFile, JSON.stringify(worker), { mode: 0o600 });
  const tools = new Map(), close = await relayPlugin.setup({ options: { workerContextFile },
    tool: { transform: async fn => { fn({ add: tool => tools.set(tool.name, tool) }); return { dispose() {} }; } },
    rpc: { register: async () => ({ dispose() {} }) } });
  t.after(close);
  const invoke = async input => JSON.parse((await tools.get('relay_headless_contract').execute({ setupId: f.setup.id, files: f.candidates, ...input }, { sessionID: worker.sessionId })).content);
  const preview = await invoke({ operation: 'preview' });
  assert.equal(preview.baseline, 'recorded'); assert.equal(preview.baseRevision, 0); assert.equal(preview.fromDigest, null);
  assert.ok(preview.files.every(file => file.before === null));
  const { receipt } = await invoke({ operation: 'request', previewHash: preview.previewHash });
  assert.equal(receipt.state, 'awaiting_approval'); assert.equal(receipt.requesterNodeId, 'remote'); assert.equal(receipt.nodeId, f.setup.nodeId);
  f.approve(receipt); await f.tick();
  const updated = f.store.get('headless_setup', f.setup.id);
  assert.equal(updated.appliedContractRevision, 1);
  assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), f.candidates[0].content);

  const nextFiles = f.candidates.map(file => ({ ...file, content: `${file.content}\nRevised` }));
  const next = await invoke({ operation: 'preview', files: nextFiles });
  assert.equal(next.baseRevision, 1); assert.equal(next.fromDigest, updated.contract.digest);
  const { receipt: late } = await invoke({ operation: 'request', files: nextFiles, previewHash: next.previewHash });
  writeFileSync(join(f.root, f.contract), 'Destination edit after the remote preview');
  f.approve(late); await f.tick();
  assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, 1);
  assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), 'Destination edit after the remote preview');
  assert.equal((await call(f.worker, 'POST', '/agent/headless-status', { id: f.setup.id })).contractActivation.blocker, 'stale_contract_preview');
});

test('local edits are a valid formal preview baseline before and after the first recorded revision', async t => {
  const f = await fixture(t);
  for (const baseRevision of [0, 1]) {
    const local = `Local edit ${baseRevision}`;
    writeFileSync(join(f.root, f.contract), local);
    const { request, preview } = await f.request(`local-${baseRevision}`);
    assert.equal(preview.baseRevision, baseRevision); assert.equal(preview.baseline, 'live');
    assert.equal(preview.files.find(file => file.path === f.contract).before, local);
    f.approve(request); await f.tick();
    assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, baseRevision + 1);
    assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), f.candidates[0].content);
  }
});

test('scheduled runs read local skill edits without reauthorisation', async t => {
  const f = await fixture(t);
  const access = () => call(f.headless, 'POST', '/agent/headless-access', {});
  assert.match((await access()).contractInstructions, /Approved instructions/);
  writeFileSync(join(f.root, f.contract), 'Locally edited instructions');
  const intendedAt = '2026-10-27T08:00:00.000Z', id = `occurrence_${digest(['sweep', intendedAt])}`;
  const execution = f.command('admit-local-edit', 'schedule.admit', { id, scheduleId: 'sweep', definitionRevision: 1,
    intendedAt, targetAgentId: f.setup.agentId, bindingId: f.setup.bindingId, conversationId: f.setup.sessionId, runId: `run_${digest(id)}` }, f.node);
  assert.equal(execution.state, 'accepted');
  assert.equal(headlessRunAuthority(f.store, f.node, { executionId: id, runId: execution.runId }).grant.id, f.grant.id);
  assert.match((await access()).contractInstructions, /Locally edited instructions/);
  assert.equal(f.store.all('grant_request').length, 0);
});

test('operator setup and contract requests fail closed without a destination policy', async t => {
  const f = await fixture(t), directory = join(f.root, 'legacy');
  f.command('legacy-node', 'node.enrol', { id: 'legacy', name: 'Legacy' });
  f.command('legacy-coordinator', 'agent.enrol', { id: 'legacy-coordinator', nodeId: 'legacy', name: 'Legacy coordinator', directory });
  const grant = f.command('legacy-grant', 'headless.grant', { id: 'legacy-grant', requesterAgentId: 'legacy-coordinator', nodeId: 'legacy',
    name: 'Legacy job', directory, model: f.grant.model, permissions: f.grant.permissions, contract: f.contract,
    schedule: { ...f.grant.schedule, id: 'legacy-schedule' } });
  assert.throws(() => f.command('legacy-operator-setup', 'headless.request', { grantId: grant.id }, f.operator), { code: 'node_policy_unavailable' });
  const setup = f.command('legacy-owner-setup', 'headless.request', { grantId: grant.id });
  // Exercise the policy check with an in-flight local actor but no persisted destination policy.
  const localWithoutPolicy = { ...f.operator, scope: { ...f.operator.scope, nodeId: 'legacy' } };
  assert.throws(() => f.command('legacy-operator-contract', 'headless.contract_request', { setupId: setup.id }, localWithoutPolicy),
    { code: 'node_policy_unavailable' });
});

test('another local coordinator can preview and request updates; the headless worker cannot administer them or grants', async t => {
  const f = await fixture(t), body = { setupId: f.setup.id, files: f.candidates };
  const preview = await call(f.peer, 'POST', '/agent/headless-contract-preview', body);
  assert.equal(preview.previewHash, (await f.preview()).previewHash);
  const update = { ...body, key: 'peer-update', previewHash: preview.previewHash };
  const { receipt } = await call(f.peer, 'POST', '/agent/headless-contract-request', update);
  assert.equal(receipt.state, 'awaiting_approval'); assert.equal(receipt.requesterAgentId, f.peer.agentId);
  for (const [path, input] of [
    ['headless-grant', { key: 'grant', payload: f.grant }],
    ['headless-revoke', { key: 'revoke', payload: { id: f.grant.id, expectedRevision: f.grant.revision } }],
    ['headless-setup', { key: 'setup', grantId: f.grant.id }],
    ['headless-contract-preview', body], ['headless-contract-request', update],
  ]) await assert.rejects(call(f.headless, 'POST', `/agent/${path}`, input), { code: 'headless_requester_scope' });
  const workerSource = { requesterAgentId: f.headless.agentId, sourceConversationId: f.headless.sessionId, sourceBindingRevision: 1 };
  assert.throws(() => f.command('worker-setup', 'headless.request', { grantId: f.grant.id, ...workerSource }, f.node), { code: 'headless_requester_scope' });
  const { scopeDigest: _scopeDigest, ...operation } = receipt.operation;
  assert.throws(() => f.command('worker-contract', 'headless.contract_request', { ...operation, id: 'worker-contract',
    previewHash: preview.previewHash, ...workerSource }, f.node), { code: 'headless_requester_scope' });
});

function admitScheduled(f, agent, intendedAt) {
  const schedule = f.store.get('schedule', f.setup.scheduleId);
  const id = `occurrence_${digest([schedule.id, intendedAt])}`;
  return f.command(`admit-${id}`, 'schedule.admit', { id, scheduleId: schedule.id, definitionRevision: schedule.revision,
    intendedAt, targetAgentId: agent.id, bindingId: f.setup.bindingId, conversationId: f.setup.sessionId, runId: `run_${digest(id)}` }, f.node);
}

test('active headless parents use relay_review_child to accept and reject direct candidates', async t => {
  const f = await fixture(t), agent = f.store.get('agent', f.setup.agentId);
  const parent = admitScheduled(f, agent, '2026-10-27T08:00:00.000Z');
  f.journal.save({ id: parent.id, execution: parent, bindingId: parent.bindingId, nativeConversationId: f.headless.sessionId, state: 'observing' });
  const activePermissions = headlessSessionPermissions(f.grant);
  assert.ok(activePermissions.some(rule => rule.action === 'relay_review_child' && rule.effect === 'allow'));
  assert.ok(!headlessSessionPermissions({ noticeOnly: true }).some(rule => rule.action === 'relay_review_child'));
  const workerContextFile = join(f.root, 'active-worker.json'); writeFileSync(workerContextFile, JSON.stringify(f.headless), { mode: 0o600 });
  const tools = new Map(), close = await relayPlugin.setup({ options: { workerContextFile },
    tool: { transform: async fn => { fn({ add: tool => tools.set(tool.name, tool) }); return { dispose() {} }; } },
    rpc: { register: async () => ({ dispose() {} }) } });
  t.after(close);
  for (const [decision, state] of [['accept', 'completed'], ['reject', 'rejected']]) {
    let child = f.command(`delegate-${decision}`, 'execution.delegate', { id: `child-${decision}`, taskId: `task-${decision}`, parentExecutionId: parent.id,
      expectedRevision: parent.revision, targetAgentId: f.peer.agentId, title: 'Validate report', instructions: 'Review it', reviewPolicy: 'agent' }, f.node);
    child = f.command(`start-${decision}`, 'execution.admit', { id: child.id, expectedRevision: child.revision, bindingId: f.peer.bindingId, runId: `run-${decision}` }, f.node);
    child = f.command(`submit-${decision}`, 'execution.submit', { id: child.id, expectedRevision: child.revision, candidate: `candidate-${decision}`,
      summary: 'Validation complete', evidence: 'Fixture review' }, f.node);
    const response = await tools.get('relay_review_child').execute({ payload: { id: child.id, expectedRevision: child.revision, candidate: child.result.candidate,
      decision, reason: 'Reviewed the candidate' } }, { sessionID: f.headless.sessionId });
    assert.equal(JSON.parse(response.content).receipt.state, state);
    assert.equal(f.store.get('execution', child.id).review.reviewerRunId, parent.runId);
  }
});

for (const role of ['root owner', 'cross-node operator']) test(`${role} can delete an online worker with stuck scheduled work in one command`, async t => {
  const f = await fixture(t), { request } = await f.request();
  const agent = f.store.get('agent', f.setup.agentId);
  assert.equal(agent.availability, 'available'); assert.ok(Date.now() - Date.parse(agent.lastSeenAt) < 15000);
  assert.equal(f.store.agentPresence.has(agent.id), true);
  assert.equal(f.store.get('schedule', f.setup.scheduleId).definition.enabled, true);
  assert.equal(f.store.get('headless_setup', f.setup.id).state, 'ready');
  const prior = f.command('prior-schedule', 'schedule.install', { id: 'prior-schedule', definition: { nodeId: agent.nodeId,
    targetAgentId: agent.id, instructions: 'Earlier job', cron: '0 7 * * *', enabled: false } });
  const priorCancellation = f.command('prior-cancel', 'schedule.cancel', { id: prior.id, expectedRevision: prior.revision, reason: 'Earlier retirement' });
  assert.notEqual(priorCancellation.appliedRevision, priorCancellation.revision);
  const occurrences = ['2026-10-27T08:00:00.000Z', '2026-10-27T09:00:00.000Z'].map(at => admitScheduled(f, agent, at));
  assert.ok(occurrences.every(execution => execution.state === 'accepted' && execution.localOccurrence && execution.headlessScheduled));
  const [stuck] = occurrences;
  const observation = { state: 'conflict', reason: 'concurrent_native_input' };
  f.journal.save({ id: stuck.id, execution: stuck, state: 'conflict', bindingId: stuck.bindingId,
    invocation: { runId: stuck.runId, messageId: 'stuck-turn', createdAt: stuck.intendedAt }, observation });
  const localOccurrence = { id: stuck.id, scheduleId: stuck.scheduleId, definition: f.store.get('schedule', stuck.scheduleId).definition,
    intendedAt: stuck.intendedAt, state: 'admitted' };
  f.journal.db.prepare('INSERT INTO occurrences VALUES (?, ?, ?, ?)').run(stuck.id, stuck.scheduleId, localOccurrence.state, JSON.stringify(localOccurrence));
  assert.deepEqual(inspectDatabase(f.database, 'backend').blockers.map(item => item.id).sort(), occurrences.map(item => item.id).sort());
  const preview = agentDeletionPreview(f.store, agent);
  assert.equal(preview.eligible, true); assert.deepEqual(preview.blockers, []);
  const remote = bootstrapNode(f.store, f.owner, { key: 'remote', id: 'remote', name: 'Remote', mode: 'roots', roots: [join(f.root, 'unrelated')] });
  const actor = role === 'root owner' ? f.owner : f.store.authenticate(remote.operatorToken);
  const reason = 'Retire this worker';
  const deleted = f.command('delete-worker', 'agent.delete', { id: agent.id, expectedRevision: agent.revision, reason }, actor);
  assert.ok(deleted.deletedAt); assert.equal(deleted.availability, 'offline'); assert.equal(f.store.agentPresence.has(agent.id), false);
  assert.equal(f.store.get('headless_grant', f.grant.id).state, 'revoked');
  const setup = f.store.get('headless_setup', f.setup.id);
  assert.equal(setup.state, 'blocked'); assert.equal(setup.blocker, 'agent_deleted');
  const status = await readHeadlessSetupStatus(f.api, setup.id);
  assert.equal(status.state, 'blocked'); assert.equal(status.blocker, 'agent_deleted');
  const schedule = f.store.get('schedule', f.setup.scheduleId);
  assert.equal(schedule.cancelled, true); assert.equal(schedule.definition.enabled, false); assert.equal(schedule.cancellationReason, reason);
  assert.deepEqual(f.store.get('schedule', prior.id), priorCancellation);
  const cancelled = f.store.get('grant_request', request.id);
  assert.equal(cancelled.state, 'cancelled'); assert.equal(cancelled.reason, reason);
  for (const { id } of occurrences) {
    const execution = f.store.get('execution', id);
    assert.equal(execution.state, 'cancelled');
    assert.equal(execution.cancellationRequested, true);
    assert.equal(execution.cancellationReason, reason);
    assert.equal(execution.settlement.outcome, 'cancelled');
    assert.equal(execution.settlement.evidence, 'Headless worker deleted by owner; scheduled occurrence withdrawn.');
    assert.ok(Number.isFinite(Date.parse(execution.settlement.at)));
  }
  const audit = f.store.events().items.filter(event => event.entityId !== prior.id &&
    ['headless.revoke', 'headless.block', 'schedule.cancel', 'grant.request_cancelled', 'execution.settle', 'agent.delete'].includes(event.type));
  assert.deepEqual(audit.map(event => event.type), ['headless.revoke', 'headless.block', 'grant.request_cancelled', 'schedule.cancel',
    'execution.settle', 'execution.settle', 'agent.delete']);
  assert.deepEqual(audit.filter(event => event.type === 'execution.settle').map(event => event.entityId).sort(), occurrences.map(item => item.id).sort());
  assert.deepEqual(inspectDatabase(f.database, 'backend').blockers, []);
  await f.journal.poll(f.api);
  await tickAutomation(f.journal, () => assert.fail('Withdrawn work must not resolve a native binding'));
  assert.equal(f.journal.work(stuck.id).state, 'settled');
  assert.deepEqual(f.journal.work(stuck.id).observation, observation);
  assert.equal(f.journal.db.prepare('SELECT state FROM occurrences WHERE id=?').get(stuck.id).state, 'cancelled');
  assert.equal(f.journal.db.prepare("SELECT count(*) AS count FROM outbox WHERE json_extract(data, '$.command.action') IN ('schedule.fail','execution.settle')").get().count, 0);
});

test('a localUser operator cannot delete a headless worker on a node without a destination policy', async t => {
  const f = await fixture(t, { joined: false });
  const surface = bootstrapNode(f.store, f.owner, { key: 'surface', id: 'surface', name: 'Surface', mode: 'localUser' });
  const operator = f.store.authenticate(surface.operatorToken);
  const records = [['agent', f.setup.agentId], ['headless_grant', f.grant.id], ['headless_setup', f.setup.id], ['schedule', f.setup.scheduleId]];
  const before = records.map(([kind, id]) => f.store.get(kind, id));
  assert.throws(() => f.command('delete-no-policy', 'agent.delete', { id: before[0].id, expectedRevision: before[0].revision,
    reason: 'Retire worker' }, operator), { code: 'node_policy_unavailable' });
  assert.deepEqual(records.map(([kind, id]) => f.store.get(kind, id)), before);
});

test('worker deletion still refuses active work without changing the grant or schedule', async t => {
  const f = await fixture(t), agent = f.store.get('agent', f.setup.agentId);
  const scheduled = admitScheduled(f, agent, '2026-10-27T08:00:00.000Z');
  f.command('task', 'task.create', { id: 'task', title: 'Work to retain' });
  f.command('execution', 'execution.request', { id: 'run', taskId: 'task', taskRevision: 1, targetAgentId: agent.id, instructions: 'Do not discard' });
  assert.deepEqual(agentDeletionPreview(f.store, agent).blockers, [{ kind: 'outstanding_work', ids: ['run'] }]);
  assert.throws(() => f.command('delete-worker', 'agent.delete', { id: agent.id, expectedRevision: agent.revision, reason: 'Try to retire' }), { code: 'agent_in_use' });
  assert.equal(f.store.get('headless_grant', f.grant.id).state, 'active');
  assert.equal(f.store.get('schedule', f.setup.scheduleId).definition.enabled, true);
  assert.equal(f.store.get('execution', scheduled.id).state, 'accepted');
});

for (const mode of ['conflict', 'observation']) test(`scheduled ${mode} timeout reads a fresh backend cancellation and releases the next cron tick`, async t => {
  const f = await fixture(t);
  const start = Date.parse('2026-10-26T05:00:00.000Z'); // Monday 07:00 SAST.
  const sends = [], apiCalls = [];
  const api = async (method, path, body) => {
    apiCalls.push({ method, path, body });
    if (path === '/v1/info') return { features: { scheduledHeadlessAdmission: true, headlessContractRevisions: true } };
    if (path === '/v1/headless/read') return headlessRunAuthority(f.store, f.node, { executionId: body.executionId, runId: body.runId });
    return f.api(method, path, body);
  };
  const binding = { id: f.setup.bindingId, agentId: f.setup.agentId, identity: { sessionId: f.setup.sessionId }, headlessSetupId: f.setup.id,
    native: { snapshot: async () => ({ messages: [], idle: true, inbox: [] }), send: async invocation => sends.push(invocation) },
    observe: () => sends.length !== 1 ? { state: 'observed' } : mode === 'conflict' ?
      { state: 'conflict', reason: 'concurrent_native_input' } : { state: 'uncertain', reason: 'message_not_observed' } };
  const resolve = async () => binding;
  const tick = (elapsed, resolver = resolve) => tickAutomation(f.journal, resolver, start + elapsed, api, { conflictTimeoutMs: 10_000, observationTimeoutMs: 10_000 });
  await tick(-1);
  await tick(0);
  const id = `occurrence_${digest([f.setup.scheduleId, new Date(start).toISOString()])}`;
  const original = f.journal.work(id);
  assert.equal(original.state, mode === 'conflict' ? 'conflict' : 'intent');
  assert.equal(original.execution.state, 'accepted');
  f.journal.save({ ...original, invocation: { ...original.invocation, createdAt: new Date(start).toISOString() } });
  const cancellation = f.command('cancel-stuck', 'execution.cancel', { id, expectedRevision: original.execution.revision, reason: 'Withdraw stale run' });
  assert.equal(cancellation.state, 'accepted');
  assert.equal(cancellation.cancellationRequested, true);
  assert.equal(f.journal.work(id).execution.cancellationRequested, false, 'The cancellation has not been polled');
  await tick(10_000, mode === 'conflict' ? () => assert.fail('Do not resolve an expired conflict') : resolve);
  const key = `settle:${digest([id, original.execution.runId])}`;
  const code = mode === 'conflict' ? 'concurrent_native_input' : 'native_observation_timeout';
  assert.deepEqual(f.journal.receipt(key).command.payload, { id, expectedRevision: cancellation.revision, outcome: 'cancelled',
    evidence: `Scheduled occurrence ${mode} (${code}) timed out after cancellation request, run ${original.execution.runId}` });
  assert.equal(f.journal.work(id).state, 'settled');
  assert.equal(f.journal.db.prepare('SELECT state FROM occurrences WHERE id=?').get(id).state, 'cancelled');
  assert.equal(f.journal.db.prepare("SELECT count(*) AS count FROM outbox WHERE json_extract(data, '$.command.action') = 'schedule.fail'").get().count, 0);
  await f.journal.flush(api);
  await f.journal.poll(api);
  assert.equal(f.journal.receipt(key).state, 'recorded');
  assert.equal(f.store.get('execution', id).state, 'cancelled');
  assert.equal(f.journal.work(id).execution.state, 'cancelled');
  await tick(3_600_000);
  const admissions = apiCalls.filter(({ body }) => body?.action === 'schedule.admit');
  assert.equal(admissions.length, 2);
  assert.equal(f.store.get('execution', admissions[1].body.payload.id).state, 'accepted');
  assert.equal(sends.length, 2);
  assert.notEqual(sends[0].messageId, sends[1].messageId);
});

test('an open scheduled question blocks worker deletion, then deletion cancels the answered occurrence and materialised task', async t => {
  const f = await fixture(t), agent = f.store.get('agent', f.setup.agentId);
  const execution = admitScheduled(f, agent, '2026-10-27T08:00:00.000Z');
  const question = f.command('ask-scheduled', 'schedule.ask', { id: 'question', occurrenceId: execution.id, scheduleId: execution.scheduleId,
    definitionRevision: execution.definitionRevision, intendedAt: execution.intendedAt, bindingId: execution.bindingId, runId: execution.runId,
    prompt: 'Continue this occurrence?' }, f.node);
  const waiting = f.store.get('execution', execution.id);
  assert.equal(waiting.state, 'waiting');
  assert.equal(f.store.get('task', waiting.taskId).status, 'in_progress');
  const remove = key => f.command(key, 'agent.delete', { id: agent.id, expectedRevision: agent.revision, reason: 'Retire this worker' });
  assert.deepEqual(agentDeletionPreview(f.store, agent).blockers, [{ kind: 'open_questions', ids: [question.id] }]);
  assert.throws(() => remove('delete-with-question'), { code: 'agent_in_use' });
  f.command('answer-scheduled', 'question.answer', { id: question.id, expectedRevision: question.revision, body: 'No, retire the worker.' });
  assert.equal(agentDeletionPreview(f.store, agent).eligible, true);
  assert.ok(remove('delete-answered').deletedAt);
  assert.equal(f.store.get('execution', execution.id).state, 'cancelled');
  assert.equal(f.store.get('task', waiting.taskId).status, 'cancelled');
  assert.ok(f.store.events().items.some(event => event.type === 'task.execution_disposition' && event.entityId === waiting.taskId));
  assert.deepEqual(inspectDatabase(f.database, 'backend').blockers, []);
});

test('exact instruction approval resumes at idle, pins cron revision and preserves all worker/grant/schedule identities', async t => {
  const f = await fixture(t), beforeGrant = f.store.get('headless_grant', 'grant'), beforeSchedule = f.store.get('schedule', 'sweep');
  const { request, body } = await f.request();
  assert.equal(request.kind, 'headless_contract'); assert.equal(request.state, 'awaiting_approval');
  assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), 'Approved instructions');
  const view = buildGrantsView({ requests: [request] });
  assert.equal(view.pending[0].kind, 'headless_contract'); assert.ok(view.pending[0].actions.some(s => s.includes('Candidates first')));
  assert.throws(() => f.command('self-approve', 'grant.request_decide', { id: request.id, expectedRevision: 1, requestHash: request.requestHash, decision: 'approve_once' }, f.node), { code: 'forbidden' });
  f.approve(request);
  f.idle = false; await f.tick();
  assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), 'Approved instructions');
  const intendedAt = '2026-10-27T08:00:00.000Z', id = `occurrence_${digest(['sweep', intendedAt])}`;
  const admission = { id, scheduleId: 'sweep', definitionRevision: 1, intendedAt, targetAgentId: f.setup.agentId,
    bindingId: f.setup.bindingId, conversationId: f.setup.sessionId, runId: `run_${digest(id)}` };
  assert.throws(() => f.command('pending-admit', 'schedule.admit', admission, f.node), { code: 'contract_activation_pending' });
  f.idle = true; await f.tick();
  const updated = f.store.get('headless_setup', f.setup.id);
  assert.equal(updated.appliedContractRevision, 1); assert.equal(updated.contractActivation.state, 'applied');
  assert.deepEqual(f.store.get('headless_grant', 'grant'), beforeGrant); assert.deepEqual(f.store.get('schedule', 'sweep'), beforeSchedule);
  for (const field of ['id', 'agentId', 'sessionId', 'bindingId', 'grantId', 'grantRevision', 'scheduleId']) assert.equal(updated[field], f.setup[field]);
  const inspected = inspectContract(f.journal, updated, beforeGrant);
  assert.equal(inspected.contractRevision, 1); assert.equal(inspected.contractDigest, updated.contract.digest);
  assert.match(inspected.contractInstructions, /Candidates first/);
  await call(f.worker, 'POST', '/agent/headless-contract-request', body);
  assert.equal(f.store.all('grant_request').length, 1, 'Original retry cannot create a new update or reset activation');
  const execution = f.command('new-admit', 'schedule.admit', admission, f.node);
  assert.equal(execution.contractRevision, 1); assert.equal(execution.contractDigest, updated.contract.digest);
});

test('stale preview, symlinks, capability fields and changed live content cannot be approved or overwritten', async t => {
  const f = await fixture(t);
  const preview = await f.preview();
  await assert.rejects(call(f.worker, 'POST', '/agent/headless-contract-request', { setupId: f.setup.id, files: f.candidates, key: 'bad', previewHash: 'wrong' }), { code: 'stale_contract_preview' });
  await assert.rejects(f.preview([{ path: '../outside.md', content: 'Bad' }]), { code: 'invalid_contract_update' });
  const link = join(f.root, '.opencode/skills/sweep/link.md'); symlinkSync(join(f.root, f.contract), link);
  await assert.rejects(f.preview([...f.candidates, { path: '.opencode/skills/sweep/link.md', content: 'Redirected' }]), { code: 'job_contract_missing' });
  const { request } = await f.request();
  assert.throws(() => f.command('expanded', 'grant.request_decide', { id: request.id, expectedRevision: 1, requestHash: request.requestHash, decision: 'allow_scope', scope: { permissions: { shell: true } } }), { code: 'invalid_grant_decision' });
  f.approve(request);
  writeFileSync(join(f.root, f.contract), 'Unapproved human edit'); await f.tick();
  assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), 'Unapproved human edit');
  assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, 0);
  assert.equal((await call(f.worker, 'POST', '/agent/headless-status', { id: f.setup.id })).contractActivation.blocker, 'stale_contract_preview');
  assert.match(inspectContract(f.journal, f.setup, f.grant).contractInstructions, /Unapproved human edit/);
  assert.equal(preview.previewHash, request.requestHash);
});

test('crash-partial activation converges to approved bytes, and explicit rollback is another exact revision', async t => {
  const f = await fixture(t), { request } = await f.request(); f.approve(request);
  const opKey = `headless-op:${f.setup.id}`, op = JSON.parse(f.journal.db.prepare('SELECT value FROM settings WHERE key=?').get(opKey).value);
  f.journal.db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({ ...op, contractActivation: { state: 'applying', requestId: request.id } }), opKey);
  writeFileSync(join(f.root, f.contract), f.candidates[0].content);
  await f.tick(); assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, 1);
  const rollbackFiles = [{ path: f.contract, content: 'Approved instructions' }, f.candidates[1]];
  const rollback = await f.request('rollback', rollbackFiles); f.approve(rollback.request); await f.tick();
  assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), 'Approved instructions');
  assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, 2);
  assert.equal(f.store.all('headless_grant').length, 1); assert.equal(f.store.all('headless_setup').length, 1);
  assert.equal(f.store.all('grant_decision').length, 2);
});

test('revocation and unsettled work fence activation without running a model or changing a contract', async t => {
  const f = await fixture(t), { request } = await f.request(); f.approve(request);
  f.journal.save({ id: 'busy', state: 'uncertain', execution: { id: 'busy', state: 'accepted', targetAgentId: f.setup.agentId } });
  await f.tick(); assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), 'Approved instructions');
  f.journal.save({ ...f.journal.work('busy'), state: 'native_finished', execution: { ...f.journal.work('busy').execution, state: 'failed' } });
  f.command('revoke', 'headless.revoke', { id: 'grant', expectedRevision: f.grant.revision });
  await f.tick(); assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), 'Approved instructions');
  assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, 0);
});

test('lost activation acknowledgement reconciles the original key without rewriting content or duplicating a revision', async t => {
  const f = await fixture(t), { request } = await f.request(); f.approve(request);
  let lost = false;
  await f.journal.poll(f.api);
  const api = async (method, path, body) => {
    const result = await f.api(method, path, body);
    if (body?.action === 'headless.contract_applied' && !lost) { lost = true; throw Error('Lost committed acknowledgement'); }
    return result;
  };
  const resolve = async () => ({ id: f.setup.bindingId, native: { snapshot: async () => ({ messages: [], idle: true, inbox: [] }) } });
  await tickHeadlessContractUpdates(f.journal, api, resolve);
  const key = `contract-applied:${f.setup.id}:1`, original = f.journal.receipt(key).command;
  assert.equal(f.journal.receipt(key).state, 'pending'); assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, 1);
  await tickHeadlessContractUpdates(f.journal, f.api, resolve);
  assert.equal(f.journal.receipt(key).state, 'recorded'); assert.deepEqual(f.journal.receipt(key).command, original);
  assert.equal(f.store.get('headless_setup', f.setup.id).contract.revision, 1); assert.equal(f.store.all('grant_request').length, 1);
});

test('approval cannot reuse a stale setup/grant preview or introduce capability changes', async t => {
  const f = await fixture(t), { request } = await f.request();
  assert.throws(() => f.command('expanded-request', 'headless.contract_request', { ...request.operation, id: 'expanded', previewHash: request.requestHash,
    requesterAgentId: 'mason', sourceConversationId: 'coordinator-session', sourceBindingRevision: 1, permissions: { shell: true } }, f.node), { code: 'invalid_contract_update' });
  f.command('revoke', 'headless.revoke', { id: 'grant', expectedRevision: 1 });
  assert.throws(() => f.approve(request), { code: 'headless_grant_inactive' });
  assert.equal(f.store.get('grant_request', request.id).state, 'awaiting_approval');
  assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), 'Approved instructions');
});

test('work requested before approval drains under its old revision instead of deadlocking instruction activation', async t => {
  const f = await fixture(t);
  f.command('pending-task', 'task.create', { id: 'pending-task', title: 'Previously requested work' });
  const requested = f.command('pending-run', 'execution.request', { id: 'pending-run', taskId: 'pending-task', taskRevision: 1,
    targetAgentId: f.setup.agentId, instructions: 'Existing bounded work' });
  const { request } = await f.request(); f.approve(request); await f.tick();
  assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, 0);
  const admitted = f.command('admit-existing', 'execution.admit', { id: requested.id, expectedRevision: requested.revision,
    bindingId: f.setup.bindingId, runId: 'existing-run' }, f.node);
  assert.equal(admitted.contractRevision, 0); assert.equal(admitted.contractDigest, request.operation.fromDigest);
  assert.equal(readFileSync(join(f.root, f.contract), 'utf8'), 'Approved instructions');
  f.command('settle-existing', 'execution.settle', { id: admitted.id, expectedRevision: admitted.revision, outcome: 'failed', evidence: 'Isolated fixture terminal only' }, f.node);
  await f.tick(); assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, 1);
});

for (const mode of ['legacy_refusal', 'uncertain', 'revision_conflict', 'tampered_hash', 'unrelated']) test(`contract activation classifies historical publications without deleting evidence: ${mode}`, async t => {
  const f = await fixture(t), { request } = await f.request(); f.approve(request);
  f.journal.save({ id: 'old-sweep', state: 'settled', execution: { id: 'old-sweep', state: 'completed', targetAgentId: f.setup.agentId } });
  const command = { key: 'old-publication', action: 'headless.task', payload: { executionId: mode === 'unrelated' ? 'other-agent-run' : 'old-sweep',
    id: 'not-an-execution', operation: 'comment.create', payload: { reason: 'Unsupported legacy field' } } };
  const item = { ...f.journal.queue(command), state: 'conflict', error: mode === 'revision_conflict' ? 'stale_revision' : 'invalid_headless_request',
    ...(mode === 'uncertain' ? { outcome: 'uncertain', effectsUncertain: true } : {}) };
  f.journal.db.prepare('UPDATE outbox SET state=?,data=? WHERE key=?').run(item.state, JSON.stringify(item), command.key);
  if (mode === 'tampered_hash') f.journal.db.prepare('UPDATE outbox SET hash=? WHERE key=?').run('changed', command.key);
  const before = f.journal.db.prepare('SELECT * FROM outbox WHERE key=?').get(command.key);
  await f.tick();
  const allowed = ['legacy_refusal', 'unrelated'].includes(mode);
  assert.equal(f.store.get('headless_setup', f.setup.id).appliedContractRevision, allowed ? 1 : 0);
  assert.deepEqual(f.journal.db.prepare('SELECT * FROM outbox WHERE key=?').get(command.key), before);
  if (!allowed) {
    const status = await call(f.worker, 'POST', '/agent/headless-status', { id: f.setup.id });
    assert.equal(status.contractActivation.wait.reason, 'unresolved_publication');
    assert.deepEqual(status.contractActivation.wait.publicationKeys, ['old-publication']);
  }
});

test('activation reports the exact work, binding and native-input waits and clears them after success', async t => {
  const f = await fixture(t), { request } = await f.request(); f.approve(request);
  f.journal.save({ id: 'old-run', state: 'terminal_unresolved', execution: { id: 'old-run', state: 'completed', targetAgentId: f.setup.agentId } });
  await f.tick();
  const status = () => call(f.worker, 'POST', '/agent/headless-status', { id: f.setup.id });
  assert.deepEqual((await status()).contractActivation.wait.executionIds, ['old-run']);
  f.journal.save({ ...f.journal.work('old-run'), state: 'settled' });
  await tickHeadlessContractUpdates(f.journal, f.api, async () => null);
  assert.equal((await status()).contractActivation.wait.reason, 'worker_binding_unavailable');
  await tickHeadlessContractUpdates(f.journal, f.api, async () => ({ id: f.setup.bindingId, native: { snapshot: async () => ({ idle: true, inbox: [{}] }) } }));
  assert.equal((await status()).contractActivation.wait.reason, 'native_input_pending');
  f.idle = false; await f.tick();
  assert.equal((await status()).contractActivation.wait.reason, 'native_session_busy');
  f.idle = true; await f.tick();
  assert.equal((await status()).contractActivation.wait, null);
});

test('Schedule exposes approved/unapplied contract state rather than a false active next-run preview', async t => {
  const f = await fixture(t), { request } = await f.request(); f.approve(request);
  const board = nativeBoard(async (method, path) => {
    assert.equal(method, 'GET');
    if (path === '/v1/info') return { userId: 'owner', instanceId: f.store.instance };
    const [, , collection, id] = path.split('?')[0].split('/'), kind = collection.slice(0, -1);
    return id ? f.store.get(kind, id) : { items: f.store.all(kind) };
  });
  const state = (await board.read()).routines[0];
  assert.equal(state.state, 'awaiting_contract_activation'); assert.equal(state.nextRunAt, null);
  assert.match(state.delivery.reason, /revision 1, applied 0/);
  assert.equal((await board.detailRoutine({ scheduleId: 'sweep' })).state, state.state);
  await f.tick();
  assert.equal((await board.read()).routines[0].state, 'active');
});
