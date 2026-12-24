import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { BackendStore } from '../src/backend-store.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { headlessAuthority, headlessProbeId, headlessRunAuthority, headlessAccessBlockers } from '../src/headless-setup-contract.mjs';
import { assertHeadlessAccess, tickHeadlessSetups } from '../src/node-headless-setup.mjs';
import { checkHeadlessAccess } from '../packages/opencode-relay/headless-access.mjs';
import { tickAutomation, reconcileScheduleDefinitions } from '../src/node-automation.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { call } from '../src/client.mjs';
import { digest } from '../src/protocol.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { DEFAULT_CHILD_WAIT_TIMEOUT_SECONDS, MAX_SCHEDULED_AUTOMATIC_WAITS } from '../src/collaboration.mjs';
import { nativeModelResolver } from '../src/node-worker-instructions.mjs';

async function fixture(t) {
  const root = mkdtempSync('/tmp/opencode/headless-connection-'), store = new BackendStore(':memory:');
  const owner = store.authenticate(store.bootstrap().token);
  const command = (key, action, payload, actor = owner) => store.command(actor, { key, action, payload });
  command('node', 'node.enrol', { id: 'surface', name: 'Surface' });
  const node = store.authenticate(store.enrolCredential(owner, 'surface', 'node').token);
  command('coordinator', 'agent.enrol', { id: 'mason', nodeId: 'surface', name: 'Mason', directory: root });
  command('attach', 'agent.attach', { id: 'mason', expectedBindingRevision: 0, conversationId: 'coordinator-session', directory: root, bindingId: 'coordinator-binding' });
  const contract = '.opencode/skills/sweep/SKILL.md';
  mkdirSync(join(root, '.opencode/skills/sweep'), { recursive: true }); writeFileSync(join(root, contract), 'Approved sweep instructions');
  const grant = command('grant', 'headless.grant', { id: 'surface-inbox-sweep', requesterAgentId: 'mason', nodeId: 'surface', name: 'sweep', directory: root,
    model: { providerID: 'github-copilot', id: 'gpt-6.1-sol', integrationID: 'github-copilot', connectionId: 'old-sign-in' },
    permissions: { mcp: true, shell: false }, contract,
    schedule: { id: 'sweep', cron: '0 7-18 * * 1-5', timezone: 'Africa/Johannesburg', reviewPolicy: 'none', runResultNotifications: { inbox: true, requester: true } } });
  let setup = command('setup', 'headless.request', { grantId: grant.id, requesterAgentId: 'mason', sourceConversationId: 'coordinator-session', sourceBindingRevision: 1 }, node);
  const agent = command('register', 'headless.register', { id: setup.id }, node);
  assert.equal(agent.bindingId, setup.bindingId);
  command('advertise', 'agent.advertise', { id: agent.id, expectedRevision: agent.revision, availability: 'available', conversationId: setup.sessionId, bindingRevision: 1 }, node);
  const firstProbe = command('probe', 'headless.probe', { id: setup.id }, node);
  const completed = store.save('execution', { ...firstProbe, revision: firstProbe.revision + 1, state: 'completed', result: { candidate: 'headless-readiness' } });
  store.event('execution.completed', completed, node, 'fixture-completion');
  setup = command('activate', 'headless.activate', { id: setup.id, receipt: { nativeTerminalId: 'old-idle', permissionsToolCallId: 'old-permissions', permissions: grant.permissions, accessDigest: 'old-access' } }, node);
  command('ack', 'schedule.acknowledge', { id: 'sweep', expectedRevision: 1 }, node);
  const journal = new NodeJournal(':memory:', { nodeId: 'surface', instanceId: store.instance });
  journal.db.prepare('INSERT INTO settings VALUES (?,?)').run('receiver:mason', JSON.stringify({ state: 'active', bindingId: 'coordinator-binding', generation: 1 }));
  const identity = { sessionId: setup.sessionId, projectId: 'project', directory: root, createdAt: 1234 };
  const binding = { id: setup.bindingId, agentId: setup.agentId, identity, url: 'http://127.0.0.1:1234', headlessSetupId: setup.id,
    sessionPermissions: [{ action: '*', resource: '*', effect: 'deny' }] };
  journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`headless-op:${setup.id}`, JSON.stringify({ binding, attempt: 1, phase: 'ready', contractDigest: digest('Approved sweep instructions') }));
  const api = async (method, path, body) => {
    if (path === '/v1/headless/read') return headlessRunAuthority(store, node, body);
    if (method === 'POST') return store.command(node, body);
    if (path === '/v1/info') return { features: { activeProviderConnections: true, headlessSetup: true, scheduledHeadlessAdmission: true, headlessContractRevisions: true } };
    if (path.startsWith('/v1/events')) return store.events({ cursor: new URL(path, 'http://fixture').searchParams.get('cursor') ?? undefined });
    if (path === '/v1/snapshot') return store.snapshot();
    if (path.startsWith('/v1/executions?')) return { items: store.all('execution') };
    if (path.endsWith('/authority')) return headlessAuthority(store, node, path.split('/')[3]);
    const [, , collection, id] = path.split('/'); return store.get(collection.slice(0, -1), decodeURIComponent(id));
  };
  await journal.poll(api); reconcileScheduleDefinitions(journal); await journal.flush(api);
  journal.save({ id: firstProbe.id, state: 'settled', execution: completed });
  const f = { root, store, owner, node, command, grant, setup, journal, api, binding, contract, active: 'current-sign-in',
    integrationID: grant.model.integrationID, idle: true, access: true, modelAvailable: true, sends: 0 };
  const accessContext = { session: { hook() {}, update() {} }, tool: { hook() {}, list: async () => [] },
    provider: { get: async () => ({ data: { integrationID: f.integrationID } }) },
    integration: { connection: { active: async () => f.access ? { type: 'credential', id: f.active } : null } },
    model: { list: async () => ({ data: f.modelAvailable ? [{ providerID: grant.model.providerID, id: grant.model.id }] : [] }) },
    mcp: { list: async () => ({ data: [] }) } };
  const client = { session: {
    get: async () => ({ id: identity.sessionId, projectID: identity.projectId, location: { directory: root }, time: { created: identity.createdAt }, model: { providerID: grant.model.providerID, id: grant.model.id } }),
    active: async () => f.idle ? {} : { [identity.sessionId]: {} }, inbox: { list: async () => [] },
    create: () => assert.fail('Never create another worker session'), update: async ({ sessionID, permissions, ...other }) => {
      assert.equal(sessionID, identity.sessionId); assert.ok(Array.isArray(permissions)); assert.deepEqual(other, {});
    },
  }, message: { list: async () => ({ data: [], cursor: { next: null } }) }, rpc: () => ({
    inspect: async () => ({ models: f.modelAvailable ? [{ ...grant.model, connectionId: f.active }] : [], servers: [] }),
    check: refs => checkHeadlessAccess(accessContext, refs),
  }) };
  f.native = async () => ({ client, url: binding.url });
  const worker = { agentId: 'mason', sessionId: 'coordinator-session', bindingId: 'coordinator-binding', bindingRevision: 1, socketPath: join(root, 'node.sock'), token: 'worker' };
  const headlessWorker = { agentId: setup.agentId, sessionId: setup.sessionId, headlessSetupId: setup.id, socketPath: worker.socketPath, token: 'headless-worker' };
  const identifiedHeadlessWorker = { ...headlessWorker, bindingId: binding.id, token: 'headless-with-binding' };
  const modelBinding = { ...binding, native: { verify: () => client.session.get() } };
  const activeBindings = new Map([[binding.agentId, { ...modelBinding, identity: { ...identity, sessionId: 'other-session' } }]]);
  const historicalBindings = new Map([[binding.id, modelBinding]]);
  const service = await startNodeService({ journal, api, socketPath: worker.socketPath, workers: [worker, headlessWorker, identifiedHeadlessWorker],
    getNativeModel: nativeModelResolver(activeBindings, historicalBindings), getBackendFeatures: async () => (await api('GET', '/v1/info')).features,
    getHeadlessAccess: () => assertHeadlessAccess(api, client, setup.id, root) });
  Object.assign(f, { client, worker, headlessWorker, identifiedHeadlessWorker,
    tick: async () => { await journal.poll(api); await tickHeadlessSetups(journal, api, { identityVersion: 2 }, async entry => {
      assert.deepEqual({ ...entry, sessionPermissions: binding.sessionPermissions }, binding);
      assert.ok(Array.isArray(entry.sessionPermissions)); return binding;
    }, async () => ({ ...binding, native: { snapshot: async () => f.probeSnapshot } }), { native: f.native }); },
  });
  f.completeProbe = () => {
    const current = store.get('headless_setup', setup.id), probe = store.get('execution', headlessProbeId(current));
    const completed = store.save('execution', { ...probe, revision: probe.revision + 1, state: 'completed', result: { candidate: 'headless-readiness' } });
    store.event('execution.completed', completed, node, 'fixture-new-completion');
    journal.save({ id: probe.id, bindingId: binding.id, state: 'native_finished', execution: completed,
      invocation: { messageId: 'probe-user' }, observation: { state: 'finished', outcome: 'succeeded', messageId: 'probe-idle' } });
    f.probeSnapshot = { idle: true, inbox: [], messages: [{ id: 'probe-user', type: 'user' }, { id: 'assistant', type: 'assistant', content: [
      { type: 'tool', id: 'permission-proof', name: 'relay_headless_permissions', state: { status: 'completed', content: [{ type: 'text', text: 'Granted permission inspection only' }], metadata: { headlessPermissions: grant.permissions, headlessSetupId: setup.id } } },
      { type: 'tool', name: 'relay_work_submit', state: { status: 'completed' } },
    ] }, { id: 'probe-idle', type: 'idle' }] };
  };
  t.after(async () => { await service.close(); journal.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('active provider authentication changes need no rebind, idle boundary, clean outbox or live coordinator', async t => {
  const f = await fixture(t);
  const before = { grant: f.store.get('headless_grant', f.grant.id), setup: f.store.get('headless_setup', f.setup.id), schedule: f.store.get('schedule', 'sweep') };
  f.journal.db.prepare("DELETE FROM settings WHERE key='receiver:mason'").run();
  f.idle = false;
  f.store.save('execution', { id: 'existing-business', revision: 1, state: 'accepted', targetAgentId: f.setup.agentId });
  f.journal.save({ id: 'existing-business', state: 'uncertain', execution: f.store.get('execution', 'existing-business'), invocation: { messageId: 'original-prompt' } });
  f.journal.queue({ key: 'uncertain-business-effect', action: 'headless.task', payload: { executionId: 'existing-business' } });
  const work = f.journal.db.prepare('SELECT * FROM work WHERE id=?').get('existing-business');
  const publication = f.journal.db.prepare('SELECT * FROM outbox WHERE key=?').get('uncertain-business-effect');
  for (const [integrationID, active] of [['github-copilot', 'second-sign-in'], ['replacement-auth-client', 'third-sign-in']]) {
    f.integrationID = integrationID; f.active = active;
    assert.equal((await assertHeadlessAccess(f.api, f.client, f.setup.id, f.root)).check.allowed, true);
  }
  assert.deepEqual(f.store.get('headless_grant', f.grant.id), before.grant);
  assert.deepEqual(f.store.get('headless_setup', f.setup.id), before.setup);
  assert.deepEqual(f.store.get('schedule', 'sweep'), before.schedule);
  assert.deepEqual(f.journal.db.prepare('SELECT * FROM work WHERE id=?').get('existing-business'), work);
  assert.deepEqual(f.journal.db.prepare('SELECT * FROM outbox WHERE key=?').get('uncertain-business-effect'), publication);
});

test('a taskless headless cron delegates up to 16 direct children, waits, delays and publishes once', async t => {
  const f = await fixture(t), local = JSON.parse(f.journal.db.prepare("SELECT data FROM schedules WHERE id='sweep'").get().data);
  const clock = Date.parse(local.nextAt), id = `occurrence_${digest(['sweep', local.nextAt])}`;
  const occurrence = () => f.journal.db.prepare('SELECT state FROM occurrences WHERE id=?').get(id).state;
  const prompts = [];
  let terminal = false, nodeClock = clock;
  const binding = { ...f.binding, native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }),
    send: async invocation => { prompts.push(invocation); } }, observe: () => terminal ?
    { state: 'finished', outcome: 'succeeded', messageId: `terminal-${prompts.length}` } : { state: 'running' } };
  const tick = async () => { await f.journal.flush(f.api); await f.journal.poll(f.api); await tickAutomation(f.journal, async () => binding, nodeClock, f.api); };
  const work = () => f.store.get('execution', id);
  const tool = (action, key, payload) => call(f.headlessWorker, 'POST', `/work/${action}`, { executionId: id, runId: work().runId, key, payload });
  await tick();
  assert.equal(work().taskId, null);
  assert.equal(work().allowDelegation, true);
  const children = [];
  const delegation = n => ({ id: `child-${n}`, taskId: `child-task-${n}`, title: 'Peer task', instructions: 'Return a result.', targetAgentId: 'mason' });
  for (let n = 0; n < 16; n++) children.push((await tool('delegate', `round-${n}`, delegation(n))).receipt);
  await assert.rejects(tool('delegate', 'over-budget', delegation(16)), { code: 'collaboration_round_limit' });
  assert.equal(f.store.get('task', 'child-task-16', false), null);
  const first = children[0];
  assert.equal(first.parentExecutionId, id);
  assert.equal(first.allowDelegation, false);
  assert.equal(f.store.get('task', first.taskId).parentId, null);
  const accepted = f.command('admit-peer', 'execution.admit', { id: first.id, expectedRevision: first.revision, runId: 'peer-run', bindingId: 'coordinator-binding' }, f.node);
  assert.throws(() => f.command('grandchild', 'execution.delegate', { ...delegation(99), parentExecutionId: accepted.id,
    expectedRevision: accepted.revision, targetAgentId: f.setup.agentId }, f.node), { code: 'delegation_not_authorised' });
  assert.equal((await tool('wait-children', 'wait', { childExecutionIds: children.map(child => child.id) })).state, 'staged');
  await tick();
  assert.equal(work().state, 'accepted', 'must first observe successful native settlement');
  terminal = true;
  await tick(); await tick();
  assert.equal(occurrence(), 'waiting_continuation');
  assert.equal(work().state, 'waiting_children');
  assert.equal(prompts.length, 1);
  f.command('peer-result', 'execution.submit', { id: first.id, expectedRevision: accepted.revision, candidate: 'peer-candidate', summary: 'Peer checks passed', evidence: 'peer-terminal' }, f.node);
  for (const child of children.slice(1)) f.command(`cancel-${child.id}`, 'execution.cancel', { id: child.id, expectedRevision: child.revision, reason: 'One peer result is sufficient' });
  terminal = false;
  await tick(); await tick();
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[1].runId, prompts[0].runId);
  assert.match(prompts[1].prompt, /Peer outcomes:.*Peer checks passed/);
  const checkChildrenReceipts = () => f.journal.db.prepare("SELECT data FROM outbox WHERE json_extract(data, '$.command.action') = 'execution.check_children' ORDER BY rowid")
    .all().map(row => JSON.parse(row.data));
  const [firstCheck] = checkChildrenReceipts();
  assert.deepEqual(await f.api('POST', '/v1/commands', firstCheck.command), firstCheck.receipt);
  const waitAgain = { childExecutionIds: children.map(child => child.id) };
  assert.equal((await tool('wait-children', 'wait-again', waitAgain)).state, 'staged');
  assert.equal((await tool('wait-children', 'wait-again', waitAgain)).state, 'staged', 'the same staged wait is idempotent');
  terminal = true;
  await tick(); await tick();
  terminal = false;
  await tick();
  assert.equal(prompts.length, 3);
  assert.notEqual(prompts[2].runId, prompts[1].runId);
  assert.match(prompts[2].prompt, /Peer outcomes:.*Peer checks passed/);
  const [, secondCheck] = checkChildrenReceipts();
  assert.notEqual(firstCheck.receipt.continuationId, secondCheck.receipt.continuationId);
  assert.deepEqual(await f.api('POST', '/v1/commands', secondCheck.command), secondCheck.receipt);
  const until = Math.max(Date.now(), nodeClock) + 60_000;
  assert.equal((await tool('delay', 'delay', { until: new Date(until).toISOString(), reason: 'Wait for the report window' })).state, 'staged');
  terminal = true;
  await tick(); await tick();
  assert.equal(work().state, 'waiting_time');
  assert.equal(prompts.length, 3);
  nodeClock = until + 500;
  let backendClock = until - 1000;
  t.mock.method(Date, 'now', () => backendClock);
  terminal = false;
  await tick();
  const deferredDelay = JSON.parse(f.journal.db.prepare("SELECT data FROM outbox WHERE json_extract(data, '$.command.action') = 'execution.check_time'").get().data);
  assert.equal(deferredDelay.state, 'superseded');
  assert.equal(deferredDelay.error, 'continuation_not_due');
  assert.equal(work().state, 'waiting_time');
  backendClock = until + 1000;
  nodeClock = backendClock + 1500;
  await tick(); await tick();
  assert.equal(f.journal.receipt(deferredDelay.command.key).state, 'recorded');
  Date.now.mock.restore();
  assert.equal(prompts.length, 4);
  assert.notEqual(prompts[3].runId, prompts[2].runId);
  assert.match(prompts[3].prompt, /Delayed continuation: Wait for the report window/);
  assert.doesNotMatch(prompts[3].prompt, /Peer outcomes:/);
  assert.equal(work().automaticWaitCount, 3);
  const atLimit = f.store.save('execution', { ...work(), automaticWaitCount: MAX_SCHEDULED_AUTOMATIC_WAITS });
  f.journal.save({ ...f.journal.work(id), execution: atLimit });
  const delay = { until: new Date(Date.now() + 60_000).toISOString(), reason: 'Too many continuations' };
  await assert.rejects(tool('delay', 'over-wait-budget', delay), { code: 'scheduled_wait_limit' });
  assert.throws(() => f.command('over-wait-budget', 'execution.delay', { id, expectedRevision: atLimit.revision, ...delay }, f.node), { code: 'scheduled_wait_limit' });
  await tool('submit', 'result', { candidate: 'report', summary: 'Report complete' });
  terminal = true;
  await tick(); await tick(); await tick();
  assert.equal(work().state, 'completed');
  assert.equal(f.store.get('occurrence', id).candidate, 'report');
  assert.equal(f.store.all('occurrence').length, 1);
  assert.equal(prompts.length, 4);
});

test('a scheduled wait for an offline peer retries after clock skew and releases the next cron occurrence', async t => {
  const f = await fixture(t);
  const local = () => JSON.parse(f.journal.db.prepare("SELECT data FROM schedules WHERE id='sweep'").get().data);
  const id = `occurrence_${digest(['sweep', local().nextAt])}`;
  const started = Date.parse(local().nextAt);
  const skew = 1500;
  let backendClock = started - skew, online = true, terminal = false;
  t.mock.method(Date, 'now', () => backendClock);
  const sends = [], checks = [];
  const api = async (method, path, body) => {
    if (body?.action !== 'execution.check_children') return f.api(method, path, body);
    const check = { command: body, backendClock };
    checks.push(check);
    try { return await f.api(method, path, body); }
    catch (error) { check.error = { status: error.status, code: error.code }; throw error; }
  };
  const binding = { ...f.binding, native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }),
    send: async invocation => { sends.push(invocation.runId); } }, observe: () => terminal ?
    { state: 'finished', outcome: 'succeeded', messageId: 'terminal' } : { state: 'running' } };
  const tick = async () => { await f.journal.flush(api); await f.journal.poll(api); await tickAutomation(f.journal, async () => online ? binding : null, backendClock + skew, api); };
  await tick();
  const runId = f.store.get('execution', id).runId;
  const tool = (action, payload) => call(f.headlessWorker, 'POST', `/work/${action}`, { executionId: id, runId, key: action, payload });
  const child = (await tool('delegate', { taskId: 'offline-task', id: 'offline-peer', title: 'Peer task', instructions: 'Return a result.', targetAgentId: 'mason' })).receipt;
  await tool('wait-children', { childExecutionIds: [child.id] });
  terminal = true;
  await tick(); await tick();
  const wait = f.store.get('execution', id);
  const deadline = Date.parse(wait.childWaitDeadline);
  assert.equal(deadline - backendClock, DEFAULT_CHILD_WAIT_TIMEOUT_SECONDS * 1000);
  backendClock = deadline - 1000;
  online = false;
  await tick();
  assert.equal(checks.length, 1);
  const [{ command }] = checks;
  assert.deepEqual(checks[0].error, { status: 409, code: 'children_pending' });
  const deferred = f.journal.receipt(command.key);
  assert.equal(deferred.state, 'superseded');
  assert.equal(deferred.outcome, 'not_ready');
  assert.equal(deferred.effectsUncertain, false);
  assert.equal(f.journal.db.prepare("SELECT count(*) AS n FROM outbox WHERE state NOT IN ('recorded','superseded')").get().n, 0);
  assert.equal(f.store.get('execution', child.id).state, 'requested');
  assert.equal(f.store.get('execution', id).state, 'waiting_children');
  backendClock = deadline + 1;
  await tick(); await tick();
  assert.equal(checks.length, 2);
  assert.deepEqual(checks[1].command, command, 'retry the exact command and revision key');
  assert.equal(f.journal.receipt(command.key).state, 'recorded');
  assert.equal(f.store.get('execution', id).state, 'failed');
  assert.equal(f.store.get('execution', child.id).state, 'cancelled');
  const occurrence = f.store.get('occurrence', id);
  assert.equal(occurrence.reason, 'scheduled_child_wait_timeout');
  assert.match(occurrence.evidence, /offline-peer \(requested\)/);
  assert.equal(f.journal.db.prepare('SELECT state FROM occurrences WHERE id=?').get(id).state, 'failed');
  const nextAt = local().nextAt;
  backendClock = Date.parse(nextAt) - skew;
  online = true;
  terminal = false;
  await tick();
  assert.equal(f.store.get('execution', `occurrence_${digest(['sweep', nextAt])}`).state, 'accepted');
  assert.equal(sends.length, 2);
});

test('a ready headless worker can spawn only inside destination trusted roots and below its enrolment ceiling', async t => {
  const f = await fixture(t);
  bootstrapNode(f.store, f.owner, { key: 'spawn-node', id: 'destination', name: 'Destination', mode: 'roots', roots: [f.root], maxAgents: 1 });
  const node = f.store.authenticate(f.store.enrolCredential(f.owner, 'destination', 'destination-worker').token);
  const spawn = (id, directory, worker = f.headlessWorker) => call(worker, 'POST', '/agent/interactive-spawn', { id, key: id, nodeId: 'destination', directory });
  const prepared = (await spawn('trusted-spawn', join(f.root, 'trusted'))).receipt;
  assert.equal(prepared.requesterAgentId, f.setup.agentId);
  const modern = (await spawn('bound-spawn', join(f.root, 'bound'), f.identifiedHeadlessWorker)).receipt;
  for (const receipt of [prepared, modern]) assert.deepEqual(receipt.model, { providerID: f.grant.model.providerID, id: f.grant.model.id });
  assert.equal(f.store.get('provision_grant', prepared.grantId).autoTrustedRoot, true);
  const reserved = f.command('reserve', 'interactive.reserve', { id: prepared.id, expectedRevision: prepared.revision, localCeiling: 1 }, node);
  assert.equal(reserved.admission.state, 'reserved');
  await assert.rejects(spawn('outside', '/outside-trusted-root'), { code: 'provisioning_directory_forbidden' });
  await assert.rejects(spawn('over-capacity', join(f.root, 'overflow')), { code: 'provisioning_capacity' });
});

test('human-authorised collaborations may target a headless coordinator or peer and still enforce owner, peer and round limits', async t => {
  const f = await fixture(t);
  for (const [targetAgentId, peer] of [[f.setup.agentId, 'mason'], ['mason', f.setup.agentId]]) {
    const task = f.command(`collab-task-${peer}`, 'task.create', { id: `collab-task-${peer}`, title: 'Collaborate' });
    const p = { id: `collab-${peer}`, taskId: task.id, taskRevision: task.revision, targetAgentId, instructions: 'Collaborate', allowDelegation: true };
    assert.throws(() => f.command(`collab-self-${peer}`, 'execution.request', { ...p, collaboration: { peerAgentIds: [targetAgentId] } }), { code: 'invalid_collaboration' });
    assert.throws(() => f.command(`collab-over-${peer}`, 'execution.request', { ...p, collaboration: { peerAgentIds: [peer], maxRounds: 17 } }), { code: 'invalid_collaboration' });
    const request = f.command(`collab-valid-${peer}`, 'execution.request', { ...p, collaboration: { peerAgentIds: [peer], maxRounds: 1, timeoutSeconds: 60 } });
    assert.deepEqual(request.collaboration.peerAgentIds, [peer]);
    assert.equal(request.collaboration.maxRounds, 1);
  }
});

test('an unchanged cron admits its next run after changing the active connection with the coordinator offline', async t => {
  const f = await fixture(t), beforeGrant = f.store.get('headless_grant', f.grant.id), beforeSetup = f.store.get('headless_setup', f.setup.id);
  f.journal.db.prepare("DELETE FROM settings WHERE key='receiver:mason'").run();
  f.active = 'replacement-sign-in'; f.integrationID = 'replacement-auth-client';
  const local = JSON.parse(f.journal.db.prepare("SELECT data FROM schedules WHERE id='sweep'").get().data);
  const snapshot = { idle: true, inbox: [], messages: [] };
  const binding = { ...f.binding, native: { snapshot: async () => snapshot, send: async () => {
    await assertHeadlessAccess(f.api, f.client, f.setup.id, f.root); f.sends++;
  } }, observe: () => ({ state: 'running' }) };
  await tickAutomation(f.journal, async () => binding, Date.parse(local.nextAt), f.api);
  const id = `occurrence_${digest(['sweep', local.nextAt])}`;
  assert.equal(f.store.get('execution', id).state, 'accepted'); assert.equal(f.sends, 1);
  assert.equal(f.journal.work(id).invocation.messageId.startsWith('msg_'), true);
  assert.deepEqual(f.store.get('headless_grant', f.grant.id), beforeGrant);
  assert.deepEqual(f.store.get('headless_setup', f.setup.id), beforeSetup);
  assert.equal(f.store.get('schedule', 'sweep').revision, 1);
});

test('the node automatically recovers legacy auth-only blocks without its coordinator or changing paused schedules', async t => {
  for (const reason of headlessAccessBlockers) await t.test(reason, async t => {
    const f = await fixture(t);
    f.journal.db.prepare("DELETE FROM settings WHERE key='receiver:mason'").run();
    f.command('pause', 'schedule.pause', { id: 'sweep', expectedRevision: 1 });
    const schedule = f.store.get('schedule', 'sweep'), grant = f.store.get('headless_grant', f.grant.id);
    f.command('auth-block', 'headless.block', { id: f.setup.id, reason }, f.node);
    await f.tick();
    const requested = f.store.get('headless_setup', f.setup.id);
    assert.equal(requested.state, 'requested'); assert.equal(requested.attempt, 2);
    assert.deepEqual(f.store.get('headless_grant', f.grant.id), grant);
    await f.tick(); await f.tick(); f.completeProbe(); await f.tick();
    const ready = f.store.get('headless_setup', f.setup.id);
    assert.equal(ready.state, 'ready'); assert.equal(ready.agentId, f.setup.agentId); assert.equal(ready.sessionId, f.setup.sessionId);
    assert.equal(ready.connectionRebind, undefined);
    assert.deepEqual(f.store.get('schedule', 'sweep'), schedule);
    assert.equal(f.store.all('headless_setup').length, 1); assert.equal(f.store.all('headless_grant').length, 1);
  });
});

test('automatic access recovery leaves revoked grants, cancelled schedules, unsettled readiness and other failures alone', async t => {
  for (const condition of ['unavailable', 'revoked', 'cancelled', 'unsettled', 'other-failure']) await t.test(condition, async t => {
    const f = await fixture(t), reason = condition === 'other-failure' ? 'readiness_execution_failed' : 'model_connection_changed';
    f.command('auth-block', 'headless.block', { id: f.setup.id, reason }, f.node);
    if (condition === 'unavailable') f.access = false;
    if (condition === 'revoked') f.command('revoke', 'headless.revoke', { id: f.grant.id, expectedRevision: 1 });
    if (condition === 'cancelled') f.command('cancel', 'schedule.cancel', { id: 'sweep', expectedRevision: 1, reason: 'Human cancelled' });
    if (condition === 'unsettled') {
      const probe = f.store.get('execution', headlessProbeId(f.setup));
      f.store.save('execution', { ...probe, state: 'accepted' });
    }
    const before = f.store.get('headless_setup', f.setup.id), publications = f.journal.db.prepare('SELECT count(*) n FROM outbox').get().n;
    await f.tick(); await f.tick();
    assert.deepEqual(f.store.get('headless_setup', f.setup.id), before);
    assert.equal(f.journal.db.prepare('SELECT count(*) n FROM outbox').get().n, publications);
  });
});

test('backend access recovery is owning-node-only, revisioned and cannot retry other failures or active probes', async t => {
  const f = await fixture(t);
  let blocked = f.command('auth-block', 'headless.block', { id: f.setup.id, reason: 'model_connection_changed' }, f.node);
  const payload = { id: blocked.id, expectedRevision: blocked.revision };
  assert.throws(() => f.command('owner-retry', 'headless.retry_access', payload), { code: 'forbidden' });
  assert.throws(() => f.command('stale-retry', 'headless.retry_access', { ...payload, expectedRevision: 1 }, f.node), { code: 'stale_revision' });
  const probe = f.store.get('execution', headlessProbeId(f.setup));
  f.store.save('execution', { ...probe, state: 'accepted' });
  assert.throws(() => f.command('active-retry', 'headless.retry_access', payload, f.node), { code: 'headless_probe_unsettled' });
  f.store.save('execution', probe);
  blocked = f.command('other-block', 'headless.block', { id: f.setup.id, reason: 'readiness_execution_failed' }, f.node);
  assert.throws(() => f.command('other-retry', 'headless.retry_access', { ...payload, expectedRevision: blocked.revision }, f.node), { code: 'headless_access_retry_ineligible' });
});

test('pre-upgrade connection-recovery records still fence old ticks without retaining a rebind operation', async t => {
  const f = await fixture(t);
  const historical = f.store.save('headless_setup', { ...f.setup, revision: f.setup.revision + 1, state: 'requested', attempt: 2,
    connectionRebind: { state: 'checking' } });
  f.store.event('headless.connection_rebind', historical, f.node, 'historical-recovery');
  await f.journal.poll(f.api);
  const local = JSON.parse(f.journal.db.prepare('SELECT data FROM schedules WHERE id=?').get('sweep').data);
  const intendedAt = new Date(Date.now() - 30000).toISOString(), id = `occurrence_${digest(['sweep', intendedAt])}`;
  const occurrence = { id, scheduleId: 'sweep', intendedAt, definition: local.definition, state: 'pending' };
  f.journal.db.prepare('INSERT INTO occurrences VALUES (?,?,?,?)').run(id, 'sweep', 'pending', JSON.stringify(occurrence));
  const binding = { ...f.binding, native: { send: () => assert.fail('Never replay an old tick'), snapshot: async () => ({ idle: true, inbox: [], messages: [] }) } };
  await tickAutomation(f.journal, async () => binding, Date.now(), f.api);
  assert.equal(JSON.parse(f.journal.db.prepare('SELECT data FROM occurrences WHERE id=?').get(id).data).admission.reason, 'connection_readiness_pending');
  await f.tick(); await f.tick(); f.completeProbe(); await f.tick();
  await tickAutomation(f.journal, async () => binding, Date.now(), f.api);
  assert.equal(JSON.parse(f.journal.db.prepare('SELECT data FROM occurrences WHERE id=?').get(id).data).state, 'skipped');
  assert.equal(f.journal.work(id), null);
  const admission = { id, scheduleId: 'sweep', definitionRevision: 1, intendedAt, targetAgentId: f.setup.agentId,
    bindingId: f.setup.bindingId, conversationId: f.setup.sessionId, runId: `run_${digest(id)}` };
  assert.throws(() => f.command('old-admission', 'schedule.admit', admission, f.node), { code: 'headless_occurrence_stale' });
  const nextAt = JSON.parse(f.journal.db.prepare('SELECT data FROM schedules WHERE id=?').get('sweep').data).nextAt;
  const nextId = `occurrence_${digest(['sweep', nextAt])}`;
  const next = f.command('new-admission', 'schedule.admit', { ...admission, id: nextId, intendedAt: nextAt, runId: `run_${digest(nextId)}` }, f.node);
  assert.equal(next.state, 'accepted'); assert.equal(next.grantRevision, 1);
});

test('removed rebind endpoints and backend commands cannot enqueue or mutate work', async t => {
  const f = await fixture(t), before = f.store.get('headless_setup', f.setup.id);
  const count = f.journal.db.prepare('SELECT count(*) n FROM outbox').get().n;
  for (const path of ['/agent/headless-connection-preview', '/agent/headless-connection-rebind']) {
    await assert.rejects(call(f.worker, 'POST', path, { setupId: f.setup.id }), { code: 'not_found' });
  }
  for (const action of ['headless.connection_rebind', 'agent.headless_connection_rebind']) {
    assert.throws(() => f.command(`removed-${action}`, action, { setupId: f.setup.id }, f.node));
  }
  assert.deepEqual(f.store.get('headless_setup', f.setup.id), before);
  assert.equal(f.journal.db.prepare('SELECT count(*) n FROM outbox').get().n, count);
});

test('removed connection-preview and connection-rebind CLI commands have no compatibility alias', () => {
  for (const command of ['connection-preview', 'connection-rebind']) {
    const result = spawnSync(process.execPath, ['src/cli.mjs', 'headless', command, '--file', '/never-read-removed-command.json'],
      { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).code, 'invalid_request');
    assert.doesNotMatch(result.stderr, /ENOENT|owner|credential/i, 'Removed commands fail before reading files or selecting credentials');
  }
});

test('a lost automatic recovery reply reconciles without another setup attempt or a grant rewrite', async t => {
  const f = await fixture(t);
  f.command('auth-block', 'headless.block', { id: f.setup.id, reason: 'model_connection_changed' }, f.node);
  const original = f.journal.flush.bind(f.journal); let lost = false;
  f.journal.flush = async api => original(async (method, path, body) => {
    const result = await api(method, path, body);
    if (body?.action === 'headless.retry_access' && !lost) { lost = true; throw Error('Lost committed reply'); }
    return result;
  });
  await f.tick();
  assert.equal(lost, true);
  assert.equal(f.store.get('headless_setup', f.setup.id).attempt, 2);
  await f.tick();
  assert.equal(f.store.get('headless_setup', f.setup.id).attempt, 2);
  assert.equal(f.store.get('headless_grant', f.grant.id).revision, 1);
});
