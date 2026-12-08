import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BackendStore } from '../src/backend-store.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { call } from '../src/client.mjs';
import { waitHeadlessSetup } from '../src/headless-setup-wait.mjs';
import { digest } from '../src/protocol.mjs';

function fixture(t, backend) {
  const store = backend?.store ?? new BackendStore(':memory:');
  if (!backend) t.after(() => store.close());
  const owner = store.authenticate(store.bootstrap().token), nodes = {}, operators = {}, apis = {};
  const command = (actor, key, action, payload) => store.command(actor, { key, action, payload });
  const enrol = (id, nodeId = id) => {
    command(owner, `agent-${id}`, 'agent.enrol', { id: `agent-${id}`, nodeId, name: id, directory: `/work/${nodeId}/job` });
    command(owner, `attach-${id}`, 'agent.attach', { id: `agent-${id}`, expectedBindingRevision: 0, conversationId: `ses_${id}`, directory: `/work/${nodeId}/job`, bindingId: `binding-${id}` });
  };
  for (const id of ['evo', 'surface']) {
    const bundle = bootstrapNode(store, owner, { key: id, id, name: id, mode: 'roots', roots: [`/work/${id}`] });
    nodes[id] = store.authenticate(bundle.nodeToken); operators[id] = store.authenticate(bundle.operatorToken);
    if (backend) apis[id] = nativeBackendClient({ url: backend.origin, token: bundle.nodeToken });
    enrol(id);
  }
  const grant = id => ({ id: `grant-${id}`, name: 'sweep', model: { providerID: 'provider', id: 'model', integrationID: 'auth', connectionId: 'existing-connection' },
    permissions: { mcp: true, shell: true }, contract: '.opencode/skills/job/SKILL.md',
    schedule: { id: `schedule-${id}`, cron: '0 7-18 * * 1-5', timezone: 'Africa/Johannesburg', reviewPolicy: 'none' } });
  const envelope = (id, payload = grant(id)) => ({ agentId: `agent-${id}`, conversationId: `ses_${id}`, bindingRevision: 1, payload });
  return { store, owner, nodes, operators, apis, command, grant, envelope, enrol };
}

test('coordinators on independent nodes create their own grants without a backend-owner credential', t => {
  const f = fixture(t);
  for (const id of ['evo', 'surface']) {
    const input = f.envelope(id);
    const result = f.command(f.nodes[id], `self-${id}`, 'agent.headless_grant', input);
    assert.equal(result.state, 'active'); assert.equal(result.requesterAgentId, `agent-${id}`); assert.equal(result.nodeId, id);
    assert.equal(result.directory, `/work/${id}/job`); assert.equal(result.userId, 'owner'); assert.equal(result.issuedBy.type, 'agent');
    assert.equal(result.issuedBy.agentId, `agent-${id}`); assert.deepEqual(result.permissions, { mcp: true, shell: true });
    assert.deepEqual(f.command(f.nodes[id], `self-${id}`, 'agent.headless_grant', input), result);
  }
  assert.equal(f.store.all('headless_grant').length, 2);
  for (const kind of ['headless_setup', 'schedule', 'execution', 'task']) assert.equal(f.store.all(kind).length, 0);
  assert.equal(f.store.all('agent').length, 2, 'Creating a grant does not create its worker');
});

test('agent grant creation rejects different nodes, requesters, workspaces and stale bindings', t => {
  const f = fixture(t), base = f.envelope('evo');
  for (const [index, change] of [{ requesterAgentId: 'agent-surface' }, { nodeId: 'surface' }, { directory: '/work/surface/job' }].entries()) {
    assert.throws(() => f.command(f.nodes.evo, `override-${index}`, 'agent.headless_grant', { ...base, payload: { ...base.payload, ...change } }), { code: 'headless_requester_scope' });
  }
  assert.throws(() => f.command(f.nodes.surface, 'wrong-node', 'agent.headless_grant', base), { code: 'forbidden' });
  assert.throws(() => f.command(f.nodes.evo, 'stale', 'agent.headless_grant', { ...base, bindingRevision: 2 }), { code: 'headless_requester_scope' });
  assert.throws(() => f.command(f.nodes.evo, 'wrong-chat', 'agent.headless_grant', { ...base, conversationId: 'ses_elsewhere' }), { code: 'headless_requester_scope' });
  assert.equal(f.store.all('headless_grant').length, 0);
});

test('headless agents and unattributed node commands cannot issue grants', t => {
  const f = fixture(t);
  f.command(f.nodes.evo, 'worker', 'agent.register', { id: 'worker', nodeId: 'evo', name: 'Worker', mode: 'headless', directory: '/work/evo/job' });
  assert.throws(() => f.command(f.nodes.evo, 'worker-self', 'agent.headless_grant', { agentId: 'worker', conversationId: 'ses_worker', bindingRevision: 1, payload: f.grant('evo') }), { code: 'headless_requester_scope' });
  assert.throws(() => f.command(f.nodes.evo, 'raw-node', 'headless.grant', { ...f.grant('evo'), requesterAgentId: 'agent-evo', nodeId: 'evo', directory: '/work/evo/job' }), { code: 'forbidden' });
});

test('node operators can manage grants across joined nodes within trusted roots, but not outside roots', t => {
  const f = fixture(t);
  const input = { ...f.grant('evo'), requesterAgentId: 'agent-evo', nodeId: 'evo', directory: '/work/evo/job' };
  const grant = f.command(f.operators.evo, 'local-grant', 'headless.grant', input);
  assert.equal(grant.issuedBy.type, 'node_operator'); assert.equal(grant.issuedBy.nodeId, 'evo');
  assert.throws(() => f.command(f.operators.evo, 'outside-roots', 'headless.grant', { ...input, id: 'outside', directory: '/other' }), { code: 'operator_scope_mismatch' });
  const revoked = f.command(f.operators.surface, 'cross-revoke', 'headless.revoke', { id: grant.id, expectedRevision: 1 });
  assert.equal(revoked.state, 'revoked');
});

test('another owner coordinator can revoke a grant and pause its schedule from the same or another node', t => {
  const f = fixture(t);
  f.enrol('peer', 'evo');
  const grant = f.command(f.owner, 'root-grant', 'headless.grant', { ...f.grant('evo'), requesterAgentId: 'agent-evo', nodeId: 'evo', directory: '/work/evo/job' });
  const foreign = f.command(f.nodes.surface, 'foreign', 'agent.headless_grant', f.envelope('surface'));
  for (const { id, nodeId, directory, schedule } of [grant, foreign]) {
    const agentId = `worker-${nodeId}`;
    f.command(f.nodes[nodeId], agentId, 'agent.register', { id: agentId, nodeId, name: 'Job', mode: 'headless', directory });
    f.command(f.owner, schedule.id, 'schedule.install', { id: schedule.id, definition: { nodeId, targetAgentId: agentId, instructions: 'Job', cron: schedule.cron, enabled: true } });
    f.store.save('headless_setup', { id: `setup-${nodeId}`, revision: 1, grantId: id, nodeId, agentId, scheduleId: schedule.id });
  }
  const revoke = (id, coordinator = 'peer') => f.envelope(coordinator, { id, expectedRevision: 1 });
  assert.throws(() => f.command(f.nodes.evo, 'worker-revoke', 'agent.headless_revoke', { ...revoke(foreign.id), agentId: 'worker-evo' }), { code: 'headless_requester_scope' });
  assert.throws(() => f.command(f.nodes.evo, 'stale-revoke', 'agent.headless_revoke', { ...revoke(foreign.id), bindingRevision: 2 }), { code: 'headless_requester_scope' });
  assert.throws(() => f.command(f.nodes.surface, 'wrong-node-revoke', 'agent.headless_revoke', revoke(foreign.id)), { code: 'forbidden' });
  assert.equal(f.command(f.nodes.evo, 'local-revoke', 'agent.headless_revoke', revoke(grant.id)).state, 'revoked');
  assert.equal(f.store.get('schedule', grant.schedule.id).definition.enabled, false);
  assert.equal(f.store.get('schedule', foreign.schedule.id).definition.enabled, true);
  assert.equal(f.command(f.nodes.evo, 'foreign-revoke', 'agent.headless_revoke', revoke(foreign.id)).state, 'revoked');
  assert.equal(f.store.get('schedule', foreign.schedule.id).definition.enabled, false);
});

test('node routes discover and manage owner setups across coordinators without reading another node’s local state', async t => {
  const root = mkdtempSync('/tmp/opencode/headless-owner-');
  const backend = await startBackend({ database: join(root, 'backend.sqlite') });
  t.after(async () => { await backend.close(); rmSync(root, { recursive: true, force: true }); });
  const f = fixture(t, backend);
  f.enrol('peer', 'evo');
  f.enrol('remote-peer', 'surface');
  const grants = {};
  for (const id of ['evo', 'surface']) grants[id] = f.command(f.nodes[id], `grant-${id}`, 'agent.headless_grant', f.envelope(id));
  const accessChecks = [];
  async function receiver(agent, nodeId) {
    const worker = { agentId: `agent-${agent}`, sessionId: `ses_${agent}`, bindingId: `binding-${agent}`, bindingRevision: 1,
      socketPath: join(root, `${agent}.sock`), token: `test-${agent}` };
    const journal = new NodeJournal(':memory:', { nodeId, instanceId: f.store.instance });
    journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`receiver:${worker.agentId}`, JSON.stringify({ state: 'active', bindingId: worker.bindingId, generation: 1 }));
    const service = await startNodeService({ journal, api: f.apis[nodeId], socketPath: worker.socketPath, workers: [worker],
      getBackendFeatures: async () => ({ headlessSetup: true, nodeHeadlessGrants: true, headlessContractRevisions: true, runResultNotifications: true }),
      getHeadlessAccess: async (_worker, setup) => { assert.equal(setup.nodeId, nodeId); accessChecks.push(agent); } });
    t.after(async () => { await service.close(); journal.close(); });
    return { post: (path, body) => call(worker, 'POST', `/agent/${path}`, body), journal, worker };
  }
  const local = await receiver('peer', 'evo'), remote = await receiver('remote-peer', 'surface');
  for (const { post } of [local, remote]) {
    const { items, complete } = await post('headless-grants', {});
    assert.equal(complete, true);
    assert.deepEqual(items.map(grant => grant.id).sort(), [grants.evo.id, grants.surface.id]);
  }
  const originalRemote = await receiver('surface', 'surface');
  const setupResponse = await originalRemote.post('headless-setup', { key: 'cross-node', grantId: grants.evo.id });
  const setup = setupResponse.receipt;
  assert.equal(setup.state, 'requested'); assert.equal(setup.nodeId, 'evo'); assert.equal(setup.requesterAgentId, 'agent-surface');
  f.command(f.nodes.evo, 'block', 'headless.block', { id: setup.id, reason: 'model_unavailable' });
  const retry = (await local.post('headless-setup', { key: 'same-node-retry', grantId: grants.evo.id, retry: true })).receipt;
  assert.equal(retry.id, setup.id); assert.equal(retry.state, 'requested'); assert.equal(retry.attempt, 2);
  assert.equal((await local.post('headless-status', { id: setup.id })).blocker, null);
  remote.journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`headless-op:${setup.id}`, 'not local JSON');
  remote.journal.db.prepare('INSERT INTO schedules VALUES (?,?)').run(setup.scheduleId, 'not local JSON');
  const status = await remote.post('headless-status', { id: setup.id });
  assert.equal(status.state, 'requested'); assert.equal(status.blocker, null); assert.equal(status.nextFiring, null);
  assert.deepEqual(accessChecks, ['peer']);
  await assert.rejects(remote.post('headless-contract-preview', { setupId: setup.id, files: [] }), { code: 'headless_requester_scope' });
  await assert.rejects(f.apis.surface('POST', '/v1/commands', { key: 'remote-register', action: 'headless.register', payload: { id: setup.id } }), { code: 'forbidden' });
  const agent = f.command(f.nodes.evo, 'register', 'headless.register', { id: setup.id });
  f.command(f.nodes.evo, 'advertise', 'agent.advertise', { id: agent.id, expectedRevision: agent.revision,
    availability: 'available', conversationId: setup.sessionId, bindingRevision: 1 });
  const probe = f.command(f.nodes.evo, 'probe', 'headless.probe', { id: setup.id });
  assert.equal(probe.originAgentId, 'agent-surface'); assert.equal(probe.originNodeId, 'surface');
  f.store.save('execution', { ...probe, state: 'completed', revision: probe.revision + 1, result: { candidate: 'headless-readiness' } });
  f.command(f.nodes.evo, 'activate', 'headless.activate', { id: setup.id, receipt: { nativeTerminalId: 'idle', permissionsToolCallId: 'permissions',
    permissions: grants.evo.permissions, accessDigest: 'access' } });
  assert.equal((await remote.post('headless-status', { id: setup.id })).state, 'awaiting_schedule_ack');
  f.command(f.nodes.evo, 'ack', 'schedule.acknowledge', { id: setup.scheduleId, expectedRevision: 1 });
  const ready = await waitHeadlessSetup(remote.worker, setupResponse, { timeoutMs: 0 });
  assert.equal(ready.state, 'ready'); assert.equal(ready.local, false); assert.equal(ready.nextFiring, null);
  const schedule = f.store.get('schedule', setup.scheduleId);
  assert.equal(grants.evo.requesterAgentId, 'agent-evo'); assert.equal(schedule.requesterAgentId, 'agent-surface');
  const intendedAt = '2026-10-27T08:00:00.000Z', id = `occurrence_${digest([schedule.id, intendedAt])}`;
  const occurrence = { id, scheduleId: schedule.id, definitionRevision: schedule.revision, intendedAt };
  const execution = f.command(f.nodes.evo, 'admit-scheduled', 'schedule.admit', { ...occurrence, targetAgentId: agent.id,
    bindingId: setup.bindingId, conversationId: setup.sessionId, runId: `run_${digest(id)}` });
  assert.equal(execution.originAgentId, 'agent-surface'); assert.equal(execution.originNodeId, 'surface');
  const published = f.command(f.nodes.evo, 'publish-scheduled', 'schedule.publish', { ...occurrence,
    candidate: 'cross-node-result', summary: 'Job complete', evidence: 'Fixture terminal' });
  assert.equal(published.state, 'completed');
  const delivery = f.store.get('run_result_delivery', `run-result:${id}`);
  assert.equal(delivery.requesterAgentId, 'agent-surface');
  assert.equal(delivery.recipient.agentId, 'agent-surface'); assert.equal(delivery.recipient.nodeId, 'surface');

  const issuer = await receiver('evo', 'evo');
  let reporting = schedule;
  for (const [coordinator, inbox] of [[originalRemote, false], [issuer, true]]) {
    const runResultNotifications = { inbox, requester: true };
    const update = await coordinator.post('schedule-result-notifications', { key: 'update-reporting', payload: {
      id: schedule.id, expectedRevision: reporting.revision, runResultNotifications,
    } });
    assert.equal(update.state, 'recorded');
    reporting = update.receipt;
    assert.equal(reporting.requesterAgentId, 'agent-surface');
    assert.deepEqual(reporting.definition.runResultNotifications, runResultNotifications);
  }
  const transfer = f.command(f.owner, 'transfer', 'schedule.transfer_request', { id: setup.scheduleId, expectedRevision: reporting.revision,
    targetNodeId: 'surface', targetAgentId: 'agent-surface' });
  const fenced = f.command(f.nodes.evo, 'fence', 'schedule.transfer_fenced', { id: transfer.id, expectedRevision: transfer.revision });
  const moved = f.command(f.owner, 'move', 'schedule.transfer_activate', { id: fenced.id, expectedRevision: fenced.revision });
  f.command(f.nodes.surface, 'ack-new', 'schedule.acknowledge', { id: moved.id, expectedRevision: moved.revision });
  const transferred = await remote.post('headless-status', { id: setup.id });
  assert.equal(transferred.state, 'blocked'); assert.equal(transferred.blocker, 'headless_scope_mismatch');
  assert.equal(transferred.scheduleEnabled, false); assert.equal(transferred.nextFiring, null);
  assert.deepEqual(await waitHeadlessSetup(remote.worker, setupResponse, { timeoutMs: 0 }), transferred);
  f.command(f.owner, 'pause-moved', 'schedule.pause', { id: moved.id, expectedRevision: moved.revision });
  assert.equal((await remote.post('headless-revoke', { key: 'cross-node', payload: { id: grants.evo.id, expectedRevision: 1 } })).receipt.state, 'revoked');
  assert.equal((await remote.post('headless-status', { id: setup.id })).blocker, 'headless_grant_inactive');
});
