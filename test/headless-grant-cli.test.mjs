import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { createNodeBundle, joinNode } from '../src/native-onboarding.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { call } from '../src/client.mjs';
import { digest } from '../src/protocol.mjs';

const execute = promisify(execFile);
async function fixture(t, mode = 'localUser') {
  const root = mkdtempSync('/tmp/opencode/local-grant-cli-'), state = join(root, 'node'); mkdirSync(state);
  const backend = await startBackend({ database: ':memory:' }), cleanups = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); await backend.close(); rmSync(root, { recursive: true, force: true }); });
  const owner = nativeBackendClient({ url: backend.origin, token: backend.store.bootstrap().token });
  const bundleFile = join(root, 'bundle.json'), configFile = join(state, 'node.json');
  await createNodeBundle({ api: owner, output: bundleFile, key: 'node', name: 'Surface fixture', url: backend.origin, mode, ...(mode === 'roots' ? { roots: [root] } : {}) });
  const joined = await joinNode({ bundleFile, configFile });
  await owner('POST', '/v1/commands', { key: 'coordinator', action: 'agent.enrol', payload: { id: 'coordinator', nodeId: joined.nodeId, name: 'Coordinator', directory: root } });
  await owner('POST', '/v1/commands', { key: 'attach', action: 'agent.attach', payload: { id: 'coordinator', expectedBindingRevision: 0, conversationId: 'ses_coordinator', directory: root, bindingId: 'binding' } });
  const payload = { id: 'grant', requesterAgentId: 'coordinator', nodeId: joined.nodeId, name: 'sweep', directory: root,
    model: { providerID: 'provider', id: 'model', integrationID: 'auth', connectionId: 'existing' }, permissions: { mcp: true, shell: true },
    contract: '.opencode/skills/job/SKILL.md', schedule: { id: 'schedule', cron: '0 7-18 * * 1-5', timezone: 'Africa/Johannesburg', reviewPolicy: 'none' } };
  const file = join(root, 'grant.json'); writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
  const cli = async (args, sessionId, config = configFile) => {
    const env = { ...process.env };
    delete env.OPENCODE_SESSION_ID;
    if (sessionId) env.OPENCODE_SESSION_ID = sessionId;
    return JSON.parse((await execute(process.execPath, ['src/cli.mjs', 'headless', ...args, '--config', config], { env, timeout: 15000 })).stdout);
  };
  return { root, state, backend, owner, joined, configFile, payload, file, cli, cleanups };
}

test('CLI defaults to the existing local node operator without --context or any owner file', async t => {
  const f = await fixture(t);
  const args = ['grant', '--file', f.file, '--key', 'local-once'];
  const grant = await f.cli(args);
  assert.equal(grant.state, 'active'); assert.equal(grant.issuedBy.type, 'node_operator'); assert.equal(grant.issuedBy.nodeId, f.joined.nodeId);
  assert.deepEqual(await f.cli(args), grant);
  assert.equal(existsSync(join(f.root, 'owner.json')), false); assert.equal(existsSync(join(f.state, 'owner.json')), false);
  const revoke = join(f.root, 'revoke.json'); writeFileSync(revoke, JSON.stringify({ id: 'grant', expectedRevision: 1 }));
  assert.equal((await f.cli(['revoke', '--file', revoke, '--key', 'revoke-once'])).state, 'revoked');
  assert.equal((await f.owner('GET', '/v1/headless_setups')).items.length, 0);
  assert.equal((await f.owner('GET', '/v1/schedules')).items.length, 0);
});

test('standalone operator lists, requests, retries and inspects setups, then previews and requests local instructions', async t => {
  const f = await fixture(t, 'roots'), store = f.backend.store;
  const node = nativeBackendClient(JSON.parse(readFileSync(f.configFile)).backend);
  const command = (api, key, action, payload) => api('POST', '/v1/commands', { key, action, payload });
  const grant = await f.cli(['grant', '--file', f.file, '--key', 'grant']);
  assert.deepEqual(await f.cli(['grants']), { items: [grant], complete: true });
  const operatorFile = join(f.state, 'operator.json');
  assert.deepEqual(await f.cli(['grants', '--context', operatorFile], 'unrelated-session'), { items: [grant], complete: true });
  await assert.rejects(f.cli(['connections']), error => error.stderr.includes('human_coordinator_required'));

  const setupArgs = ['setup', '--grant-id', grant.id];
  const waitForAttempt = async attempt => {
    for (let i = 0; i < 250; i++) {
      const setup = store.all('headless_setup').find(s => s.grantId === grant.id);
      if (setup?.state === 'requested' && setup.attempt === attempt) return setup;
      await delay(20);
    }
    assert.fail(`Setup attempt ${attempt} did not arrive`);
  };
  const [blocked] = await Promise.all([f.cli([...setupArgs, '--key', 'first']), (async () => {
    const setup = await waitForAttempt(1);
    await command(node, 'block', 'headless.block', { id: setup.id, reason: 'fixture_worker_unavailable' });
  })()]);
  assert.equal(blocked.state, 'blocked'); assert.equal(blocked.blocker, 'fixture_worker_unavailable');
  assert.deepEqual(await f.cli(['status', '--id', blocked.id]), blocked);
  const [ready] = await Promise.all([f.cli([...setupArgs, '--key', 'retry', '--retry']), (async () => {
    const setup = await waitForAttempt(2);
    assert.equal(setup.id, blocked.id); assert.equal(setup.requesterAgentId, 'coordinator');
    const agent = await command(node, 'register', 'headless.register', { id: setup.id });
    await command(node, 'advertise', 'agent.advertise', { id: agent.id, expectedRevision: agent.revision,
      availability: 'available', conversationId: setup.sessionId, bindingRevision: 1 });
    const probe = await command(node, 'probe', 'headless.probe', { id: setup.id });
    store.save('execution', { ...probe, state: 'completed', revision: probe.revision + 1, result: { candidate: 'headless-readiness' } });
    await command(node, 'activate', 'headless.activate', { id: setup.id, receipt: { nativeTerminalId: 'idle', permissionsToolCallId: 'permissions',
      permissions: grant.permissions, accessDigest: 'access' } });
    await command(node, 'ack', 'schedule.acknowledge', { id: setup.scheduleId, expectedRevision: 1 });
  })()]);
  assert.equal(ready.state, 'ready'); assert.equal(ready.scheduleEnabled, true); assert.equal(ready.nextFiring, null);
  assert.deepEqual(await f.cli(['status', '--id', ready.id, '--context', operatorFile]), ready);

  const contract = join(grant.directory, grant.contract);
  mkdirSync(dirname(contract), { recursive: true }); writeFileSync(contract, 'Approved workload');
  const journal = new NodeJournal(join(f.state, 'node.sqlite'), { nodeId: f.joined.nodeId, instanceId: store.instance });
  journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`headless-op:${ready.id}`, JSON.stringify({ contractDigest: digest('Approved workload') }));
  journal.close();
  const input = { setupId: ready.id, files: [{ path: grant.contract, content: 'Candidate workload' }] }, candidateFile = join(f.root, 'candidate.json');
  writeFileSync(candidateFile, JSON.stringify(input), { mode: 0o600 });
  const preview = await f.cli(['contract-preview', '--file', candidateFile]);
  assert.equal(preview.files[0].before, 'Approved workload');
  const requestArgs = ['contract-request', '--file', candidateFile, '--context', operatorFile];
  writeFileSync(candidateFile, JSON.stringify({ ...input, key: 'update', previewHash: 'wrong' }));
  await assert.rejects(f.cli(requestArgs), error => error.stderr.includes('stale_contract_preview'));
  writeFileSync(candidateFile, JSON.stringify({ ...input, key: 'update', previewHash: preview.previewHash }));
  const request = await f.cli(requestArgs);
  assert.equal(request.kind, 'headless_contract'); assert.equal(request.state, 'awaiting_approval'); assert.equal(request.requesterAgentId, 'coordinator');
  assert.deepEqual(await f.cli(requestArgs), request);
  assert.equal(readFileSync(contract, 'utf8'), 'Approved workload');

  const outsideGrant = await command(f.owner, 'outside-grant', 'headless.grant', { ...f.payload, id: 'outside', name: 'Outside', directory: dirname(f.root),
    schedule: { ...f.payload.schedule, id: 'outside-schedule' } });
  await assert.rejects(f.cli(['setup', '--grant-id', outsideGrant.id, '--key', 'outside']), error => error.stderr.includes('operator_scope_mismatch'));
  const outside = await command(f.owner, 'outside', 'headless.request', { grantId: outsideGrant.id });
  assert.equal(outside.requesterAgentId, 'coordinator');
  const operator = nativeBackendClient(JSON.parse(readFileSync(operatorFile)));
  await assert.rejects(command(operator, 'outside-contract', 'headless.contract_request', { setupId: outside.id }), { code: 'operator_scope_mismatch', status: 403 });

  const noJournal = join(f.root, 'no-journal'), localConfig = join(f.root, 'local-preflight.json');
  writeFileSync(localConfig, JSON.stringify({ nodeId: f.joined.nodeId, stateDirectory: noJournal }), { mode: 0o600 });
  writeFileSync(candidateFile, JSON.stringify({ ...input, setupId: outside.id }));
  await assert.rejects(f.cli(['contract-preview', '--file', candidateFile, '--context', operatorFile], undefined, localConfig),
    error => error.stderr.includes('operator_scope_mismatch'));
  assert.equal(existsSync(noJournal), false);

  const remoteBundle = join(f.root, 'remote-bundle.json'), remoteState = join(f.root, 'remote');
  mkdirSync(remoteState);
  await createNodeBundle({ api: f.owner, output: remoteBundle, key: 'remote', name: 'Remote', url: f.backend.origin, mode: 'roots', roots: [f.root] });
  const remoteConfig = join(remoteState, 'node.json');
  const remote = await joinNode({ bundleFile: remoteBundle, configFile: remoteConfig });
  writeFileSync(candidateFile, JSON.stringify(input));
  const remotePreview = await f.cli(['contract-preview', '--file', candidateFile], undefined, remoteConfig);
  assert.equal(remotePreview.baseline, 'recorded'); assert.equal(remotePreview.baseRevision, 0);
  assert.equal(remotePreview.files[0].before, null); assert.notEqual(remotePreview.previewHash, preview.previewHash);
  writeFileSync(candidateFile, JSON.stringify({ ...input, key: 'remote-update', previewHash: remotePreview.previewHash }));
  const remoteRequest = await f.cli(['contract-request', '--file', candidateFile], undefined, remoteConfig);
  assert.equal(remoteRequest.state, 'awaiting_approval'); assert.equal(remoteRequest.nodeId, grant.nodeId);
  assert.equal(remoteRequest.decision, undefined);
  assert.equal(remoteRequest.operation.baseline, 'recorded'); assert.notEqual(remote.nodeId, grant.nodeId);
});

test('standalone contract preview rejects a node daemon credential before opening its journal', async t => {
  const f = await fixture(t), { backend: credentials } = JSON.parse(readFileSync(f.configFile));
  const node = nativeBackendClient(credentials);
  const identity = await node('GET', '/v1/identity');
  assert.equal(identity.type, 'node');
  assert.equal(identity.scope, null);
  const grant = await f.cli(['grant', '--file', f.file, '--key', 'grant']);
  const setup = await f.owner('POST', '/v1/commands', { key: 'setup', action: 'headless.request', payload: { grantId: grant.id } });
  assert.equal((await node('GET', `/v1/headless_setups/${setup.id}/authority`)).setup.id, setup.id);

  const contextFile = join(f.state, 'daemon-context.json'), candidateFile = join(f.state, 'candidate.json');
  writeFileSync(contextFile, JSON.stringify(credentials), { mode: 0o600 });
  writeFileSync(candidateFile, JSON.stringify({ setupId: setup.id, files: [{ path: grant.contract, content: 'Candidate' }] }), { mode: 0o600 });
  const journal = join(f.state, 'node.sqlite');
  assert.equal(existsSync(journal), false);
  await assert.rejects(f.cli(['contract-preview', '--file', candidateFile, '--context', contextFile]), error => {
    assert.deepEqual(JSON.parse(error.stderr), { code: 'forbidden', message: 'Human owner or node operator credential required', status: 403 });
    return true;
  });
  assert.equal(existsSync(journal), false);
});

test('enrolled CLI uses the exact agent connector, preserving idempotency and rejecting spoofed scope/headless workers', async t => {
  const f = await fixture(t), config = JSON.parse(readFileSync(f.configFile));
  const journal = new NodeJournal(join(f.state, 'test-node.sqlite'), { nodeId: f.joined.nodeId, instanceId: f.backend.store.instance });
  journal.db.prepare('INSERT INTO settings VALUES (?,?)').run('receiver:coordinator', JSON.stringify({ state: 'active', bindingId: 'binding', generation: 1 }));
  const worker = { agentId: 'coordinator', sessionId: 'ses_coordinator', bindingId: 'binding', bindingRevision: 1, token: 'fixture-worker', socketPath: join(f.state, 'test.sock') };
  const contextFile = join(f.state, 'worker.json'); writeFileSync(contextFile, JSON.stringify(worker));
  writeFileSync(join(f.state, 'worker-index.json'), JSON.stringify({ sessions: { ses_coordinator: contextFile } }));
  let grantsSupported = true;
  const service = await startNodeService({ journal, socketPath: worker.socketPath, workers: [worker], api: nativeBackendClient(config.backend),
    getBackendFeatures: async () => ({ nodeHeadlessGrants: grantsSupported }) });
  f.cleanups.push(async () => { await service.close(); journal.close(); });
  const args = ['grant', '--file', f.file, '--key', 'agent-once'];
  const receipt = await f.cli(args, 'ses_coordinator');
  assert.equal(receipt.state, 'recorded'); assert.equal(receipt.receipt.issuedBy.type, 'agent');
  assert.equal(receipt.receipt.issuedBy.agentId, 'coordinator');
  assert.equal((await f.cli(args, 'ses_coordinator')).receipt.revision, 1);
  assert.equal(f.backend.store.all('headless_grant').length, 1);
  await assert.rejects(call(worker, 'POST', '/agent/headless-grant', { key: 'forged', payload: { ...f.payload, id: 'forged', requesterAgentId: 'another-agent' } }), { code: 'headless_requester_scope' });
  grantsSupported = false;
  await assert.rejects(call(worker, 'POST', '/agent/headless-grant', { key: 'old-backend', payload: { ...f.payload, id: 'old-backend' } }), { code: 'backend_upgrade_required' });
  worker.headlessSetupId = 'setup';
  await assert.rejects(call(worker, 'POST', '/agent/headless-grant', { key: 'worker-escalation', payload: { ...f.payload, id: 'escalation' } }), { code: 'headless_requester_scope' });
  assert.equal(f.backend.store.all('headless_grant').length, 1);
});
