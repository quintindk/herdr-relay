import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendStore } from '../src/backend-store.mjs';
import { checkHeadlessAccess } from '../packages/opencode-relay/headless-access.mjs';
import { digest } from '../src/protocol.mjs';
import { headlessProbeId } from '../src/headless-setup-contract.mjs';
import { tickHeadlessSetups } from '../src/node-headless-setup.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { NativeReceivers } from '../src/native-receivers.mjs';
import { headlessSessionPermissions, withHeadlessWorkerTools } from '../src/headless-permissions.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

function fixture(t) {
  const store = new BackendStore(':memory:'); t.after(() => store.close());
  const owner = store.authenticate(store.bootstrap().token);
  const command = (actor, key, action, payload) => store.command(actor, { key, action, payload });
  command(owner, 'node', 'node.enrol', { id: 'surface', name: 'Surface' });
  const node = store.authenticate(store.enrolCredential(owner, 'surface', 'node-token').token);
  command(owner, 'mason', 'agent.enrol', { id: 'mason', nodeId: 'surface', name: 'Mason', directory: '/work/twd' });
  command(owner, 'attach', 'agent.attach', { id: 'mason', expectedBindingRevision: 0, conversationId: 'ses_mason', directory: '/work/twd', bindingId: 'binding_mason' });
  const grant = { id: 'approved-grant', requesterAgentId: 'mason', nodeId: 'surface', name: 'approved-worker', directory: '/work/twd',
    model: { providerID: 'provider', id: 'model', integrationID: 'model-auth', connectionId: 'credential-ref' },
    permissions: { mcp: true, shell: false },
    contract: '.opencode/skills/approved-job/SKILL.md', schedule: { id: 'approved-job', cron: '0 7-18 * * 1-5', timezone: 'Africa/Johannesburg', reviewPolicy: 'none' } };
  const request = { grantId: grant.id, requesterAgentId: 'mason', sourceConversationId: 'ses_mason', sourceBindingRevision: 1 };
  return { store, owner, node, command, grant, request };
}

test('headless setup requires an explicit grant and exact coordinator, reuses stable workspace/name and cannot replace Mason', t => {
  const f = fixture(t), { command: c, owner, node, grant, request } = f;
  assert.throws(() => c(node, 'self-grant', 'headless.grant', grant), { code: 'forbidden' });
  c(owner, 'grant', 'headless.grant', grant);
  assert.throws(() => c(node, 'spoof', 'headless.request', { ...request, sourceConversationId: 'other' }), { code: 'headless_requester_scope' });
  const setup = c(node, 'request', 'headless.request', request);
  assert.notEqual(setup.agentId, 'mason'); assert.equal(setup.state, 'requested');
  assert.equal(c(node, 'another-key', 'headless.request', request).id, setup.id);
  assert.equal(f.store.all('headless_setup').length, 1); assert.equal(f.store.all('schedule').length, 0);
  assert.throws(() => c(node, 'activate-without-probe', 'headless.activate', { id: setup.id, receipt: {
    nativeTerminalId: 'idle', permissionsToolCallId: 'tool', permissions: grant.permissions, accessDigest: 'ref' } }));
});

test('new grants require boolean MCP and shell permissions and reject connector-specific fields', t => {
  const f = fixture(t);
  for (const [index, permissions] of [{}, { mcp: '*' }, { mcp: true, allowedServers: ['one'] }, { mcp: true, shell: 'yes' }].entries()) {
    assert.throws(() => f.command(f.owner, `bad-${index}`, 'headless.grant', { ...f.grant, permissions }), { code: 'invalid_headless_permissions' });
  }
  assert.throws(() => f.command(f.owner, 'connector-fields', 'headless.grant', { ...f.grant, connector: { server: 'one' } }), { code: 'invalid_headless_setup' });
  const grant = f.command(f.owner, 'denied-policy', 'headless.grant', { ...f.grant, permissions: { mcp: false } });
  assert.deepEqual(grant.permissions, { mcp: false, shell: false });
  const allowed = f.command(f.owner, 'shell-policy', 'headless.grant', { ...f.grant, id: 'shell-grant', permissions: { mcp: true, shell: true } });
  assert.deepEqual(allowed.permissions, { mcp: true, shell: true });
  assert.equal(f.store.all('headless_setup').length, 0); assert.equal(f.store.all('schedule').length, 0);
});

test('grants require the provider/model only and accept legacy connection metadata without rewriting it', t => {
  const f = fixture(t), model = { providerID: 'provider', id: 'model' };
  const grant = f.command(f.owner, 'provider-model', 'headless.grant', { ...f.grant, model });
  assert.deepEqual(grant.model, model);
  const legacy = f.command(f.owner, 'legacy-model', 'headless.grant', { ...f.grant, id: 'legacy-grant' });
  assert.deepEqual(legacy.model, f.grant.model);
  for (const [index, invalid] of [{ id: 'model' }, { providerID: 'provider' }, { ...model, connectionId: '' },
    { ...model, account: 'unapproved-field' }].entries()) {
    assert.throws(() => f.command(f.owner, `bad-model-${index}`, 'headless.grant', { ...f.grant, id: `invalid-${index}`, model: invalid }),
      { code: 'invalid_headless_setup' });
  }
});

test('only successful probe evidence activates one schedule, and revocation pauses it without borrowing owner context', t => {
  const f = fixture(t), { command: c, owner, node, grant, request, store } = f;
  grant.schedule.runResultNotifications = { inbox: true, requester: false };
  c(owner, 'grant', 'headless.grant', grant); const setup = c(node, 'request', 'headless.request', request);
  const agent = c(node, 'register', 'headless.register', { id: setup.id });
  c(node, 'advertise', 'agent.advertise', { id: agent.id, expectedRevision: agent.revision, availability: 'available', conversationId: setup.sessionId, bindingRevision: 1 });
  const probe = c(node, 'probe', 'headless.probe', { id: setup.id });
  assert.equal(probe.reviewPolicy, 'none'); assert.equal(store.all('schedule').length, 0);
  // Store-fixture terminal evidence only. Real process acceptance is a separate smoke.
  store.save('execution', { ...probe, state: 'completed', result: { candidate: 'headless-readiness' } });
  const ready = c(node, 'activate', 'headless.activate', { id: setup.id, receipt: { nativeTerminalId: 'idle', permissionsToolCallId: 'tool',
    permissions: grant.permissions, accessDigest: 'refs' } });
  assert.equal(ready.state, 'ready'); const schedule = store.get('schedule', grant.schedule.id);
  assert.equal(schedule.definition.targetAgentId, setup.agentId); assert.equal(schedule.definition.enabled, true);
  assert.equal(schedule.definition.targetConversationId, undefined);
  assert.deepEqual(schedule.definition.runResultNotifications, grant.schedule.runResultNotifications);
  assert.equal(store.all('notification').length, 0, 'Readiness is not a cron result');
  c(owner, 'revoke', 'headless.revoke', { id: grant.id, expectedRevision: 1 });
  assert.equal(store.get('schedule', grant.schedule.id).definition.enabled, false);
  assert.throws(() => c(node, 'retry-after-revocation', 'headless.request', request), { code: 'headless_grant_inactive' });
});

test('headless request can select run result reporting without changing its grant, worker permissions or existing setup', t => {
  const f = fixture(t), { command: c, owner, node, grant, request, store } = f;
  c(owner, 'grant', 'headless.grant', grant);
  const policy = { inbox: true, requester: true };
  const setup = c(node, 'setup', 'headless.request', { ...request, runResultNotifications: policy });
  assert.deepEqual(setup.runResultNotifications, policy);
  assert.deepEqual(store.get('headless_grant', grant.id).permissions, grant.permissions);
  assert.equal(store.get('headless_grant', grant.id).revision, 1);
  assert.throws(() => c(node, 'bad-existing', 'headless.request', { ...request, runResultNotifications: { inbox: false, requester: true } }), { code: 'headless_setup_conflict' });
  assert.throws(() => c(node, 'bad-shape', 'headless.request', { ...request, runResultNotifications: { inbox: true, onStart: true } }), { code: 'invalid_run_result_notifications' });
  assert.equal(c(node, 'inspect-same', 'headless.request', request).id, setup.id);
});

test('connection checks pin only the model, expose no secrets and do not couple MCP permission to a particular server', async () => {
  const refs = { model: { providerID: 'provider', id: 'model', integrationID: 'auth', connectionId: 'selected' }, permissions: { mcp: true } };
  let active = 'selected', status = 'connected';
  const ctx = { session: { hook() {}, update() {} }, provider: { get: async () => ({ data: { integrationID: 'auth', settings: { apiKey: 'NEVER-EXPOSE' } } }) },
    integration: { connection: { active: async () => ({ type: 'credential', id: active }), resolve: () => assert.fail('Do not resolve credentials') } },
    credential: { list: () => assert.fail('Credential list includes secrets') }, model: { list: async () => ({ data: [{ providerID: 'provider', id: 'model' }] }) },
    mcp: { list: async () => ({ data: [{ name: 'arbitrary', status: { status } }] }) }, tool: { hook() {}, list: async () => [{ id: 'arbitrary_read', options: { namespace: 'arbitrary' } }] } };
  const result = await checkHeadlessAccess(ctx, refs); assert.equal(result.allowed, true); assert.doesNotMatch(JSON.stringify(result), /NEVER-EXPOSE/);
  active = 'other'; assert.deepEqual(await checkHeadlessAccess(ctx, refs), result, 'The same provider automatically uses its active sign-in');
  active = 'selected'; status = 'needs_auth'; const unavailable = await checkHeadlessAccess(ctx, refs);
  assert.equal(unavailable.allowed, true); assert.deepEqual(unavailable.mcpToolIds, []);
});

test('explicit retry preserves worker identity, retains the failed attempt and refuses unsettled readiness work', t => {
  const f = fixture(t), { command: c, owner, node, grant, request, store } = f;
  c(owner, 'grant', 'headless.grant', grant); const first = c(node, 'request', 'headless.request', request);
  c(node, 'block', 'headless.block', { id: first.id, reason: 'connector_unavailable' });
  const second = c(node, 'retry', 'headless.request', { ...request, retry: true });
  assert.equal(second.agentId, first.agentId); assert.equal(second.sessionId, first.sessionId); assert.equal(second.attempt, 2);
  assert.notEqual(headlessProbeId(first), headlessProbeId(second));
  store.save('execution', { id: headlessProbeId(second), revision: 1, state: 'accepted', originNodeId: 'surface' });
  c(node, 'block-again', 'headless.block', { id: first.id, reason: 'readiness_timeout' });
  assert.throws(() => c(node, 'retry-unsettled', 'headless.request', { ...request, retry: true }), { code: 'headless_probe_unsettled' });
  assert.equal(store.all('agent').length, 1); assert.equal(store.all('schedule').length, 0);
});

test('re-probe and scheduled admission both use the existing schedule requester on their own node', t => {
  const { command: c, owner, node, grant, store } = fixture(t);
  for (const id of ['setup-requester', 'schedule-requester']) {
    c(owner, `node-${id}`, 'node.enrol', { id: `node-${id}`, name: id });
    c(owner, `enrol-${id}`, 'agent.enrol', { id, nodeId: `node-${id}`, directory: '/work/twd', name: id });
    c(owner, `attach-${id}`, 'agent.attach', { id, directory: '/work/twd', expectedBindingRevision: 0,
      conversationId: `ses_${id}`, bindingId: `binding-${id}` });
  }
  const requesterNode = store.authenticate(store.enrolCredential(owner, 'node-setup-requester', 'requester-token').token);
  c(owner, 'grant', 'headless.grant', grant);
  const setup = c(requesterNode, 'setup', 'headless.request', { grantId: grant.id, requesterAgentId: 'setup-requester',
    sourceConversationId: 'ses_setup-requester', sourceBindingRevision: 1 });
  assert.equal(setup.requesterAgentId, 'setup-requester');
  const agent = c(node, 'register', 'headless.register', { id: setup.id });
  c(node, 'advertise', 'agent.advertise', { id: agent.id, expectedRevision: agent.revision, availability: 'available',
    conversationId: setup.sessionId, bindingRevision: 1 });
  function completeProbe(attempt) {
    const probe = c(node, `probe-${attempt}`, 'headless.probe', { id: setup.id });
    store.save('execution', { ...probe, state: 'completed', revision: probe.revision + 1, result: { candidate: 'headless-readiness' } });
    c(node, `activate-${attempt}`, 'headless.activate', { id: setup.id, receipt: { nativeTerminalId: 'idle', permissionsToolCallId: 'tool',
      permissions: grant.permissions, accessDigest: 'refs' } });
    return probe;
  }
  assert.equal(completeProbe(1).originAgentId, 'setup-requester');
  const initial = store.get('schedule', setup.scheduleId);
  assert.equal(initial.requesterAgentId, 'setup-requester');
  // Model a retained schedule whose recorded requester differs from the setup requester.
  const schedule = store.save('schedule', { ...initial, requesterAgentId: 'schedule-requester' });
  const blocked = c(node, 'block-access', 'headless.block', { id: setup.id, reason: 'model_unavailable' });
  const retry = c(node, 'retry-access', 'headless.retry_access', { id: setup.id, expectedRevision: blocked.revision });
  assert.equal(retry.attempt, 2);
  const probe = completeProbe(2);
  assert.equal(probe.originAgentId, 'schedule-requester');
  assert.equal(probe.originNodeId, 'node-schedule-requester');
  c(node, 'ack', 'schedule.acknowledge', { id: schedule.id, expectedRevision: schedule.revision });
  const intendedAt = '2026-10-27T08:00:00.000Z', id = `occurrence_${digest([schedule.id, intendedAt])}`;
  const execution = c(node, 'admit-scheduled', 'schedule.admit', { id, scheduleId: schedule.id, definitionRevision: schedule.revision,
    intendedAt, targetAgentId: agent.id, bindingId: setup.bindingId, conversationId: setup.sessionId, runId: `run_${digest(id)}` });
  assert.equal(execution.originAgentId, 'schedule-requester');
  assert.equal(execution.originNodeId, 'node-schedule-requester');
});

test('a model success claim without actual native permission inspection never activates the schedule', async t => {
  const f = fixture(t), root = mkdtempSync('/tmp/opencode/setup-proof-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const contractDirectory = join(root, '.opencode/skills/approved-job'); mkdirSync(contractDirectory, { recursive: true });
  writeFileSync(join(contractDirectory, 'SKILL.md'), 'Read fixture only');
  const grant = { ...f.grant, directory: root }, setup = { id: 'setup-proof', nodeId: 'surface', agentId: 'headless', directory: root, grantId: grant.id, state: 'requested', attempt: 1 };
  const journal = new NodeJournal(':memory:', { nodeId: 'surface', instanceId: 'backend' }); t.after(() => journal.close());
  const records = new NativeReceivers(journal);
  records.put(`headless-setup:${setup.id}`, setup);
  records.put(`headless-op:${setup.id}`, { phase: 'checking', deadline: Date.now() + 10000, contractDigest: digest('Read fixture only') });
  journal.save({ id: headlessProbeId(setup), state: 'native_finished', execution: { id: headlessProbeId(setup), state: 'completed' },
    invocation: { messageId: 'user' }, observation: { state: 'finished', outcome: 'succeeded', messageId: 'idle' } });
  const mutations = [];
  const api = async (method, path, body) => {
    if (method === 'POST') { mutations.push(body); return { id: setup.id, state: 'blocked' }; }
    return path.endsWith('/authority') ? { setup, grant } : { id: headlessProbeId(setup), state: 'completed' };
  };
  const client = { rpc: () => ({ check: async () => ({ allowed: true, accessDigest: 'refs', blocker: 'none' }) }) };
  const binding = { native: { snapshot: async () => ({ idle: true, inbox: [], messages: [
    { id: 'user', type: 'user' }, { id: 'assistant', type: 'assistant', content: [{ type: 'text', text: 'All access is verified.' },
      { type: 'tool', name: 'relay_work_submit', state: { status: 'completed' } }] }, { id: 'idle', type: 'idle', outcome: 'succeeded' },
  ] }) } };
  await tickHeadlessSetups(journal, api, { identityVersion: 2 }, () => assert.fail('No binding creation'), async () => binding, { native: async () => ({ client }) });
  assert.deepEqual(mutations.map(m => m.action), ['headless.block']);
  assert.equal(mutations[0].payload.reason, 'permissions_readiness_not_proven');
});

test('shell-enabled setup keeps probe permissions until activation and resumes a failed native update', async t => {
  const root = mkdtempSync('/tmp/opencode/setup-permissions-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const contract = '.opencode/skills/fixture/SKILL.md';
  mkdirSync(join(root, '.opencode/skills/fixture'), { recursive: true });
  writeFileSync(join(root, contract), 'Read fixture only');
  const grant = { directory: root, contract, permissions: { mcp: false, shell: true }, model: { providerID: 'fixture', id: 'model' } };
  const setup = { id: 'setup', nodeId: 'surface', agentId: 'worker', bindingId: 'binding', sessionId: 'session', directory: root,
    name: 'Worker', state: 'requested', attempt: 1 };
  const database = join(root, 'node.sqlite');
  const openJournal = () => new NodeJournal(database, { nodeId: setup.nodeId, instanceId: 'backend' });
  let journal = openJournal(), records = new NativeReceivers(journal);
  t.after(() => journal.close());
  const setupKey = `headless-setup:${setup.id}`, opKey = `headless-op:${setup.id}`;
  records.put(setupKey, setup);
  const probePermissions = headlessSessionPermissions({ ...grant, readiness: true });
  const activePermissions = headlessSessionPermissions(grant);
  const mutations = [];
  let session, failActiveUpdate = true;
  const assertProbePermissions = permissions => {
    assert.deepEqual(permissions, probePermissions);
    assert.ok(!permissions.some(r => ['shell', 'relay_shell_call', 'write', 'edit'].includes(r.action) && r.effect === 'allow'));
  };
  const client = {
    rpc: () => ({ check: async () => ({ allowed: true, accessDigest: 'refs' }) }),
    session: {
      get: async () => { throw Object.assign(Error('Missing session'), { status: 404 }); },
      create: async ({ id, location, metadata, permissions }) => {
        assertProbePermissions(permissions);
        return session = { id, location, metadata, permissions, projectID: 'project', time: { created: 1 } };
      },
      update: async ({ sessionID, permissions }) => {
        assert.equal(sessionID, session.id);
        if (records.get(setupKey).state !== 'ready') assertProbePermissions(permissions);
        else {
          assert.deepEqual(permissions, activePermissions);
          if (failActiveUpdate) { failActiveUpdate = false; throw Error('Fixture lost native connection'); }
        }
        session.permissions = permissions;
      },
    },
  };
  const api = async (method, path, body) => {
    if (method === 'POST') {
      mutations.push(body.action);
      if (body.action === 'headless.probe') assertProbePermissions(session.permissions);
      if (body.action === 'headless.activate') {
        assertProbePermissions(session.permissions);
        assert.equal(records.get(opKey).phase, 'activating');
        return records.put(setupKey, { ...setup, state: 'ready' });
      }
      return setup;
    }
    if (path.endsWith('/authority')) return { setup: records.get(setupKey), grant };
    if (path.startsWith('/v1/agents/')) return { availability: 'available', conversationId: setup.sessionId };
    assert.equal(path, `/v1/executions/${headlessProbeId(setup)}`);
    return { id: headlessProbeId(setup), state: 'completed' };
  };
  const binding = { native: { snapshot: async () => ({ idle: true, messages: [
    { id: 'user', type: 'user' }, { id: 'assistant', type: 'assistant', content: [
      { type: 'tool', id: 'proof', name: 'relay_headless_permissions', state: { status: 'completed', content: [{ type: 'text', text: 'Inspected fixture grant' }],
        metadata: { headlessPermissions: grant.permissions, headlessSetupId: setup.id } } },
      { type: 'tool', name: 'relay_work_submit', state: { status: 'completed' } },
    ] }, { id: 'idle', type: 'idle' },
  ] }) } };
  const tick = () => tickHeadlessSetups(journal, api, { identityVersion: 2, stateDirectory: root }, async entry => {
    assertProbePermissions(withHeadlessWorkerTools(entry.sessionPermissions));
  }, async () => binding, { native: async () => ({ client, url: 'http://fixture', password: 'fixture' }) });

  await tick(); await tick(); await tick();
  assert.equal(records.get(opKey).phase, 'checking');
  assertProbePermissions(records.get(opKey).binding.sessionPermissions);
  const probeId = headlessProbeId(setup);
  journal.save({ id: probeId, state: 'native_finished', execution: { id: probeId, state: 'completed' },
    invocation: { messageId: 'user' }, observation: { state: 'finished', outcome: 'succeeded', messageId: 'idle' } });
  await tick(); // The backend records readiness, but the live permission update fails.
  assert.equal(records.get(setupKey).state, 'ready');
  assert.equal(records.get(opKey).phase, 'activating');
  assertProbePermissions(records.get(opKey).binding.sessionPermissions);
  journal.close(); journal = openJournal(); records = new NativeReceivers(journal);
  await tick(); await tick();
  assert.deepEqual(mutations, ['headless.register', 'headless.probe', 'headless.activate']);
  assert.equal(records.get(opKey).phase, 'ready');
  const saved = records.get(opKey).binding.sessionPermissions;
  assert.deepEqual(saved, activePermissions);
  assert.deepEqual(session.permissions, saved);
  assert.deepEqual(withHeadlessWorkerTools(saved), saved);
  for (const action of ['read', 'glob', 'grep', 'skill', 'external_directory', 'shell', 'write', 'edit']) {
    assert.ok(saved.some(r => r.action === action && r.resource === '*' && r.effect === 'allow'), action);
  }
  for (const action of ['read', 'write', 'edit']) {
    for (const resource of ['*.env', '*.env.*']) assert.equal(saved.findLast(r => r.action === action && r.resource === resource)?.effect, 'deny');
  }
});
