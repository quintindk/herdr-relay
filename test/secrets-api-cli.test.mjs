import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runRelayCli } from '../packages/opencode-relay/cli-bridge.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { writePrivateJson } from '../src/private-files.mjs';
import { SecretsAudit } from '../src/secrets-audit.mjs';
import { handleSecretsRequest } from '../src/secrets-api.mjs';
import { createSecretsProvider } from '../src/secrets-provider.mjs';
import { shutdownTelemetry } from '../src/telemetry.mjs';
import { fakeBws, fixtureValue, readFixtureToken, seed, writeFixtureToken } from './fixtures/fake-bws.mjs';

const base = '/v1/secrets', cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const forbidden = { code: 'forbidden', status: 403 };
const denied = { code: 'secret_access_denied', status: 403 };

async function fixture(t, { enabled = true, rows = [], web = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'relay-secret-api-'));
  const fake = fakeBws(root, { rows, now: () => 59000 });
  const database = join(root, 'backend.sqlite');
  const backend = await startBackend({ database, ...(web && { webPort: 0 }), ...(enabled ? {
    secretsProvider: createSecretsProvider(fake.config, fake.options), secretsAudit: new SecretsAudit({ stateDir: root }),
  } : {}) });
  t.after(async () => { try { await backend.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  const credential = backend.store.bootstrap();
  const owner = backend.store.authenticate(credential.token);
  const apiFor = token => nativeBackendClient({ url: backend.origin, token });
  const api = apiFor(credential.token);
  const context = join(root, 'owner.json');
  writePrivateJson(context, { url: backend.origin, token: credential.token });
  let sequence = 0;
  const command = (action, payload, client = api) => client('POST', '/v1/commands', { key: `test-${++sequence}`, action, payload });
  const node = (id, policy) => bootstrapNode(backend.store, owner, { key: `join-${id}`, id, name: id, mode: 'localUser', ...policy });
  const enrol = (id, nodeId) => command('agent.enrol', { id, nodeId, directory: root, name: id });
  const setPolicy = (agent, secretsPolicy) => api('PUT', `${base}/policy/${agent.id}`, { expectedRevision: agent.revision, secretsPolicy });
  const raw = async (method, path, body, token = credential.token) => {
    const response = await fetch(`${backend.origin}${path}`, { method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const responseBody = await response.json();
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, body: responseBody };
  };
  return { root, fake, database, backend, api, apiFor, node, enrol, setPolicy, command, context, raw };
}

const secretRow = (id, key, projectId = 'proj-personal') => ({ id, key, projectId,
  note: fixtureValue, value: JSON.stringify({ PASSWORD: fixtureValue, URL: 'https://login.example.org/auth', TOTP: seed }) });

function checkNoValues(value, forbidden = [fixtureValue, readFixtureToken, writeFixtureToken, seed]) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
  for (const secret of forbidden) assert.ok(!bytes.includes(secret), 'Found material in metadata output');
}

test('disabled broker advertises no feature and no-store applies to disabled and unauthorised routes', async t => {
  const f = await fixture(t, { enabled: false });
  const info = await f.api('GET', '/v1/info');
  assert.equal(info.features.secretsBroker, false);
  assert.equal(info.protocol, 'relay/0.2');
  assert.equal(info.compatibility.backendSchema, 2);
  assert.equal(info.compatibility.nodeSchema, 1);
  assert.equal(existsSync(join(f.root, 'secrets-audit.sqlite')), false);
  const { status, body } = await f.raw('GET', base);
  assert.equal(status, 503);
  assert.equal(body.code, 'secrets_unavailable');
  assert.equal((await f.raw('GET', `${base}/audit`, undefined, 'wrong-token')).status, 401);
  assert.equal((await f.raw('GET', `${base}/unknown`)).status, 404);
});

test('backend loads the sidecar and calls only the configured fake executable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-secret-startup-'));
  const executable = join(root, 'fake-bws');
  const { config } = fakeBws(root);
  writeFileSync(executable, `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (process.env.BWS_ACCESS_TOKEN !== ${JSON.stringify(readFixtureToken)} || !['project list', 'secret list'].includes(args)) process.exit(1);
process.stdout.write('[]');
`, { mode: 0o700 });
  writePrivateJson(join(root, 'secrets.json'), { ...config, bwsBinary: './fake-bws' });
  let backend;
  t.after(async () => { try { await backend?.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  backend = await startBackend({ database: join(root, 'backend.sqlite') });
  const token = backend.store.bootstrap().token;
  const api = nativeBackendClient({ url: backend.origin, token });
  assert.equal((await api('GET', '/v1/info')).features.secretsBroker, true);
  assert.deepEqual(await api('GET', base), { items: [] });
  assert.ok(existsSync(join(root, 'secrets-audit.sqlite')));
});

test('node API enforces enrolled agents, modes, deny wins, project boundaries and raw-seed denial', async t => {
  const f = await fixture(t, { rows: [secretRow('s1', 'login'), secretRow('s2', 'billing'), secretRow('s3', 'denied'), secretRow('s4', 'outside', 'proj-work')] });
  assert.equal((await f.api('GET', '/v1/info')).features.secretsBroker, true);
  const alpha = f.node('alpha'), beta = f.node('beta');
  const alphaApi = f.apiFor(alpha.nodeToken), betaApi = f.apiFor(beta.nodeToken);
  const agent = await f.enrol('worker', 'alpha');
  await f.enrol('default-deny', 'alpha');
  await f.enrol('deleted', 'alpha');
  const deleted = await f.api('GET', '/v1/agents/deleted');
  await f.command('agent.delete', { id: deleted.id, expectedRevision: deleted.revision, reason: 'Synthetic test cleanup' });
  await f.setPolicy(agent, { inject: ['login', 'denied', 'outside'], read: ['billing', 'denied'], deny: ['denied'] });
  const metadata = await f.raw('GET', `${base}?agentId=worker`, undefined, alpha.nodeToken);
  assert.equal(metadata.status, 200);
  assert.deepEqual(metadata.body.items.map(({ key, modes }) => [key, modes]), [['login', ['inject']], ['billing', ['read']]]);
  checkNoValues(metadata.body);
  assert.deepEqual((await alphaApi('GET', `${base}?agentId=default-deny`)).items, []);
  await assert.rejects(alphaApi('GET', `${base}?agentId=deleted`), forbidden);
  await assert.rejects(alphaApi('GET', base), { code: 'invalid_request', status: 400 });
  await assert.rejects(alphaApi('GET', `${base}?agentId=worker&refresh=1`), forbidden);
  await assert.rejects(betaApi('GET', `${base}?agentId=worker`), forbidden);
  const resolve = (client, body = {}) => client('POST', `${base}/resolve`, { key: 'login', agentId: 'worker', mode: 'inject_exec', ...body });
  const allowed = await f.raw('POST', `${base}/resolve`, { key: 'login', agentId: 'worker', mode: 'inject_exec' }, alpha.nodeToken);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.fields.PASSWORD, fixtureValue);
  assert.match(allowed.body.fields.TOTP_CODE, /^\d{6}$/);
  assert.equal(allowed.body.fields.TOTP, undefined);
  assert.equal((await resolve(alphaApi, { key: 'billing', mode: 'read', fields: ['PASSWORD'], reason: 'verification' })).fields.PASSWORD, fixtureValue);
  const beforeInvalidReason = f.fake.calls.length;
  for (const reason of [undefined, 'unauthorised_actor', fixtureValue]) {
    const invalid = await f.raw('POST', `${base}/resolve`, { key: 'billing', agentId: 'worker', mode: 'read', reason }, alpha.nodeToken);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'invalid_request');
    checkNoValues(invalid.body);
  }
  assert.equal(f.fake.calls.length, beforeInvalidReason);
  await assert.rejects(resolve(alphaApi, { key: 'billing' }), denied);
  await assert.rejects(resolve(alphaApi, { mode: 'read', reason: 'policy_check' }), denied);
  await assert.rejects(resolve(alphaApi, { key: 'denied' }), denied);
  await assert.rejects(resolve(alphaApi, { key: 'outside' }), denied);
  await assert.rejects(resolve(alphaApi, { agentId: 'default-deny' }), denied);
  await assert.rejects(resolve(alphaApi, { fields: ['TOTP'], includeRawTotp: true }), denied);
  await assert.rejects(resolve(betaApi), forbidden);
  const fill = origin => ({ key: 'login', agentId: 'worker', mode: 'inject_fill', origin, fields: ['PASSWORD'] });
  for (const origin of ['https://sub.login.example.org', 'https://sub.login.example.org:8443']) {
    assert.equal((await alphaApi('POST', `${base}/resolve`, fill(origin))).fields.PASSWORD, fixtureValue);
  }
  const db = new DatabaseSync(join(f.root, 'secrets-audit.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT origin FROM secret_audit WHERE mode='inject_fill' ORDER BY seq").all().map(row => row.origin),
      ['https://sub.login.example.org', 'https://sub.login.example.org:8443']);
  } finally { db.close(); }
  for (const origin of ['sub.login.example.org', 'http://sub.login.example.org', 'https://sub.login.example.org:443',
    'https://sub.login.example.org/', 'https://sub.login.example.org/login', 'https://sub.login.example.org?query',
    'https://sub.login.example.org#fragment', 'https://user:password@sub.login.example.org', 'https://sub.login.example.org?']) {
    const invalid = await f.raw('POST', `${base}/resolve`, fill(origin), alpha.nodeToken);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'invalid_request');
    checkNoValues(invalid.body);
  }
  const wrongOrigin = await f.raw('POST', `${base}/resolve`, fill('https://login.example.org.evil.test'), alpha.nodeToken);
  assert.equal(wrongOrigin.status, 403);
  assert.equal(wrongOrigin.body.code, 'origin_mismatch');
  checkNoValues(wrongOrigin.body);
  const audit = (await f.api('GET', `${base}/audit?agentId=worker&key=login`)).items;
  assert.ok(audit.some(entry => entry.decision === 'allowed' && entry.mode === 'inject_exec' && entry.reason === 'cli_exec' && entry.fields.includes('PASSWORD')));
  assert.ok(audit.some(entry => entry.decision === 'denied' && entry.mode === 'read'));
  assert.ok(audit.some(entry => entry.decision === 'denied' && entry.mode === 'inject_fill' && entry.reason === 'browser_login'));
  assert.ok((await f.api('GET', `${base}/audit?key=billing&mode=read`)).items.some(entry => entry.reason === 'verification'));
  checkNoValues(audit);
  await assert.rejects(alphaApi('POST', base, { key: 'new', fields: { PASSWORD: fixtureValue } }), forbidden);
  await assert.rejects(alphaApi('DELETE', `${base}/login`), forbidden);
  await assert.rejects(alphaApi('GET', `${base}/audit`), forbidden);
  await assert.rejects(alphaApi('DELETE', `${base}/%`), forbidden);
  const recentlyDenied = (await f.api('GET', `${base}/audit?decision=denied&limit=4`)).items;
  assert.deepEqual(recentlyDenied.map(({ mode, key, reason, nodeId, fields }) => [mode, key, reason, nodeId, fields]), [
    ['delete', '(denied)', 'unauthorised_actor', 'alpha', []], ['list', '(denied)', 'unauthorised_actor', 'alpha', []],
    ['delete', 'login', 'unauthorised_actor', 'alpha', []], ['put', '(denied)', 'unauthorised_actor', 'alpha', []],
  ]);
  await assert.rejects(handleSecretsRequest({ store: f.backend.store, secretsBroker: f.backend.secretsBroker,
    secretsAudit: f.backend.secretsAudit, actor: f.backend.store.authenticate(alpha.nodeToken), url: new URL(`${f.backend.origin}${base}`),
    method: 'POST', readJson: () => assert.fail('Refused put must not read the body'),
  }), forbidden);
  assert.ok(!f.fake.calls.some(call => ['create', 'edit', 'delete'].includes(call.args[1])));
});

test('registered and archived agents cannot substitute for standing enrolment or a ready headless setup', async t => {
  const f = await fixture(t, { rows: [secretRow('s1', 'login')] });
  const node = f.node('local'), nodeApi = f.apiFor(node.nodeToken);
  const cmd = (action, payload) => f.command(action, payload, nodeApi);
  const setPolicy = async agent => ({ ...agent, ...await f.setPolicy(agent, { inject: ['login'] }) });
  const list = (agent, run) => nodeApi('GET', `${base}?${new URLSearchParams({ agentId: agent.id, ...run })}`);
  const resolve = (agent, run) => nodeApi('POST', `${base}/resolve`, { key: 'login', mode: 'inject_exec', agentId: agent.id, ...run });
  const checkAllowed = async (agent, run) => {
    assert.deepEqual((await list(agent, run)).items.map(item => item.key), ['login']);
    assert.equal((await resolve(agent, run)).fields.PASSWORD, fixtureValue);
  };
  const checkDenied = async agent => {
    await assert.rejects(list(agent), forbidden);
    await assert.rejects(resolve(agent), forbidden);
  };
  const registered = await cmd('agent.register', { id: 'registered', nodeId: 'local', name: 'Registered', mode: 'interactive' });
  await checkDenied(await setPolicy(registered));
  const archived = await setPolicy(await f.enrol('archived', 'local'));
  await f.command('agent.lifecycle', { id: archived.id, expectedRevision: archived.revision, archive: true });
  await checkDenied(archived);
  const interactive = await setPolicy(await f.enrol('interactive', 'local'));
  await checkAllowed(interactive);
  await f.command('agent.attach', { id: interactive.id, expectedBindingRevision: 0, conversationId: 'ses_interactive',
    directory: f.root, bindingId: 'binding_interactive' });
  await f.command('headless.grant', { id: 'grant', requesterAgentId: interactive.id, nodeId: 'local', name: 'Worker', directory: f.root,
    model: { providerID: 'fixture', id: 'fixture', integrationID: 'fixture', connectionId: 'fixture' }, permissions: { mcp: false, shell: true },
    contract: '.opencode/skills/worker/SKILL.md', schedule: { id: 'schedule', cron: '0 7-18 * * 1-5', timezone: 'Africa/Johannesburg', reviewPolicy: 'none' } });
  const setup = await cmd('headless.request', { grantId: 'grant', requesterAgentId: interactive.id, sourceConversationId: 'ses_interactive', sourceBindingRevision: 1 });
  const worker = await setPolicy(await cmd('headless.register', { id: setup.id }));
  await checkDenied(worker);
  // Use the fixture's readiness state without starting OpenCode.
  const stored = f.backend.store.get('headless_setup', setup.id);
  f.backend.store.save('headless_setup', { ...stored, state: 'ready', agentId: registered.id });
  await checkDenied(worker);
  f.backend.store.save('headless_setup', { ...stored, state: 'ready', nodeId: 'wrong-node' });
  await checkDenied(worker);
  f.backend.store.save('headless_setup', { ...stored, state: 'ready' });
  await checkDenied(worker);
  const active = { executionId: 'active-headless', runId: 'active-run' };
  f.backend.store.save('agent', { ...worker, conversationId: stored.sessionId, bindingId: stored.bindingId });
  f.backend.store.save('execution', { id: active.executionId, targetAgentId: worker.id, targetNodeId: 'local', state: 'accepted', revision: 1,
    runId: active.runId, bindingId: stored.bindingId, targetConversationId: stored.sessionId });
  await checkAllowed(worker, active);
});

test('malformed entries stay visible only to owners and can be repaired or deleted', async t => {
  const f = await fixture(t, { rows: [
    { id: 'bad1', key: 'repair', projectId: 'proj-personal', value: `{"SITE_TOTP":"${seed}"`, note: fixtureValue },
    { id: 'bad2', key: 'remove', projectId: 'proj-personal', value: JSON.stringify([{ SITE_TOTP: seed }]) },
    { id: 'good', key: 'healthy', projectId: 'proj-work', value: JSON.stringify({ PASSWORD: fixtureValue }) },
  ] });
  const node = f.node('local'), operator = f.apiFor(node.operatorToken), nodeApi = f.apiFor(node.nodeToken);
  const agent = await f.enrol('worker', 'local');
  await f.setPolicy(agent, { projects: ['personal', 'work'], inject: ['*'] });
  const all = (await operator('GET', base)).items;
  assert.deepEqual(all.map(({ key, projectName, fields, hasNote, invalidFormat }) => [key, projectName, fields, hasNote, invalidFormat]), [
    ['repair', 'personal', [], true, true], ['remove', 'personal', [], false, true], ['healthy', 'work', ['PASSWORD'], false, false],
  ]);
  checkNoValues(all);
  const visible = (await nodeApi('GET', `${base}?agentId=${agent.id}`)).items;
  assert.deepEqual(visible.map(item => item.key), ['healthy']);
  const resolved = await nodeApi('POST', `${base}/resolve`, { key: 'healthy', project: 'work', mode: 'inject_exec', agentId: agent.id });
  assert.deepEqual(resolved.fields, { PASSWORD: fixtureValue });
  for (const [key, message] of [['repair', 'Malformed JSON secret cannot be parsed safely'],
    ['remove', 'Structured JSON secret must be a flat object of scalar values']]) {
    const result = await f.raw('POST', `${base}/resolve`, { key, mode: 'inject_exec' });
    const nodeResult = await f.raw('POST', `${base}/resolve`, { key, mode: 'inject_exec', agentId: agent.id }, node.nodeToken);
    for (const response of [result, nodeResult]) {
      assert.deepEqual(response, { status: 400, body: { code: 'invalid_secret_format', message } });
      checkNoValues(response.body);
    }
  }
  const put = flags => cli(['native', 'secret', 'put', 'repair', '--context', f.context, '--stdin', ...flags],
    { input: JSON.stringify({ PASSWORD: fixtureValue }) });
  const merge = await put([]);
  assert.equal(merge.code, 1);
  assert.deepEqual(JSON.parse(merge.stderr), { code: 'invalid_secret_format', status: 400,
    message: 'Existing secret has an invalid format. Use --replace to overwrite it' });
  checkNoValues(merge.stderr);
  const replacement = await put(['--replace']);
  assert.equal(replacement.code, 0, replacement.stderr);
  assert.equal(JSON.parse(replacement.stdout).action, 'updated');
  checkNoValues(replacement.stdout);
  const removed = await f.raw('DELETE', `${base}/remove?project=personal`);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.deleted, true);
  checkNoValues(removed.body);
  const after = (await nodeApi('GET', `${base}?agentId=${agent.id}`)).items;
  assert.deepEqual(after.map(({ key, invalidFormat }) => [key, invalidFormat]), [['repair', false], ['healthy', false]]);
  checkNoValues(after);
});

test('owner and joined operator can write and delete without leaking material to durable state', async t => {
  const f = await fixture(t);
  const operator = f.apiFor(f.node('joined').operatorToken);
  const counts = () => ['changes', 'receipts'].map(table => f.backend.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  const before = counts();
  const first = await f.raw('POST', base, { key: 'account', note: fixtureValue, fields: { PASSWORD: fixtureValue } });
  assert.equal(first.status, 200);
  assert.equal(first.body.action, 'created');
  checkNoValues(first.body);
  const updated = await operator('POST', base, { key: 'account', fields: { TOTP: seed } });
  assert.deepEqual(updated.fields, ['PASSWORD', 'TOTP']);
  const resolved = await operator('POST', `${base}/resolve`, { key: 'account', mode: 'inject_exec' });
  assert.equal(resolved.fields.PASSWORD, fixtureValue);
  assert.equal(resolved.fields.TOTP, undefined);
  assert.equal((await operator('POST', `${base}/resolve`, { key: 'account', mode: 'inject_exec', fields: ['TOTP'], includeRawTotp: true })).fields.TOTP, seed);
  assert.deepEqual((await f.api('POST', base, { key: 'account', fields: { OTHER: fixtureValue }, merge: false })).fields, ['OTHER']);
  const deleted = await operator('DELETE', `${base}/account?project=personal`);
  assert.equal(deleted.deleted, true);
  await assert.rejects(f.api('POST', `${base}/resolve`, { key: 'account', mode: 'inject_exec' }), { code: 'secret_not_found', status: 404 });
  const audit = await operator('GET', `${base}/audit?limit=1&decision=allowed`);
  assert.equal(audit.items[0].mode, 'delete');
  assert.equal(audit.items[0].reason, 'owner_cli');
  assert.equal(audit.items[0].nodeId, 'joined');
  assert.ok(audit.nextCursor);
  const page = await operator('GET', `${base}/audit?mode=put&cursor=${audit.nextCursor}`);
  assert.equal(page.items.length, 3);
  assert.ok(page.items.every(item => item.reason === 'owner_cli'));
  checkNoValues(page);
  const json = JSON.stringify({ PASSWORD: fixtureValue });
  f.fake.fail((args, { token }) => args[1] === 'create' ? Object.assign(new Error(`CLI failed ${args.join(' ')} ${token}`), {
    cmd: args.join(' '), args, stderr: `HTTP 403 ${json} ${token}`, stdout: readFixtureToken,
  }) : null);
  const failed = await f.raw('POST', base, { key: 'error', fields: { PASSWORD: fixtureValue } });
  assert.equal(failed.status, 403);
  assert.equal(failed.body.code, 'secrets_backend_forbidden');
  checkNoValues(failed.body);
  assert.deepEqual(counts(), before);
  assert.equal(f.backend.store.db.prepare('PRAGMA user_version').get().user_version, 2);
  for (const filename of readdirSync(f.root).filter(name => name.includes('.sqlite'))) checkNoValues(readFileSync(join(f.root, filename)));
});

test('real backend telemetry exports route templates and counts, never secret material', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-secret-telemetry-'));
  const path = join(root, 'relay.ndjson');
  const prior = process.env.RELAY_TELEMETRY_FILE;
  process.env.RELAY_TELEMETRY_FILE = path;
  try {
    const f = await fixture(t);
    const key = 'synthetic-key-do-not-export';
    f.node('alpha');
    await f.setPolicy(await f.enrol(key, 'alpha'), { inject: [key] });
    await f.api('POST', base, { key, fields: { PASSWORD: fixtureValue }, note: readFixtureToken });
    await f.api('POST', `${base}/resolve`, { key, mode: 'inject_exec', reason: 'api_request' });
    assert.equal((await f.raw('DELETE', `${base}/${key}`)).status, 200);
    f.fake.fail(Object.assign(new Error(fixtureValue), { stderr: `HTTP 403 ${readFixtureToken}` }));
    assert.equal((await f.raw('GET', `${base}?refresh=1&project=${key}`)).status, 403);
    await shutdownTelemetry();
    const output = readFileSync(path, 'utf8');
    checkNoValues(output, [fixtureValue, readFixtureToken, writeFixtureToken, key, 'PASSWORD']);
    assert.ok(output.includes('/v1/secrets/:id'));
    assert.ok(output.includes('/v1/secrets/policy/:id'));
    assert.ok(output.includes('/v1/secrets/resolve'));
    assert.ok(output.includes('secrets_backend_forbidden'));
  } finally {
    await shutdownTelemetry();
    if (prior === undefined) delete process.env.RELAY_TELEMETRY_FILE;
    else process.env.RELAY_TELEMETRY_FILE = prior;
    rmSync(root, { recursive: true, force: true });
  }
});

function cli(args, { input, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('a legacy joined CLI bridge cannot change policy; terminal and Web Console administration are audited', async t => {
  const f = await fixture(t, { web: true });
  const joined = f.node('alpha'), agent = await f.enrol('worker', 'alpha');
  const policyPath = `${base}/policy/${agent.id}`;
  const payload = { expectedRevision: agent.revision, secretsPolicy: { inject: ['demo'] } };
  const legacy = await f.raw('POST', '/v1/commands', { key: 'legacy-bridge', action: 'agent.lifecycle',
    payload: { id: agent.id, ...payload } }, joined.operatorToken);
  assert.deepEqual(legacy, { status: 403, body: { code: 'forbidden', message: 'Use dedicated secret policy administration route instead of agent.lifecycle' } });
  assert.equal((await f.api('GET', `/v1/agents/${agent.id}`)).secretsPolicy ?? null, null);
  assert.equal((await f.raw('PUT', policyPath, payload, joined.nodeToken)).status, 403);
  assert.equal((await f.raw('PUT', policyPath, { ...payload, expectedRevision: agent.revision + 1 })).body.code, 'stale_revision');

  const operatorContext = join(f.root, 'operator.json');
  writePrivateJson(operatorContext, { url: f.backend.origin, token: joined.operatorToken });
  const apply = async (context, ...flags) => {
    const result = await cli(['native', 'secret', 'policy', agent.id, '--context', context, ...flags]);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual((await apply(f.context, '--inject', 'demo,demo')).secretsPolicy, payload.secretsPolicy);
  const updated = await apply(operatorContext, '--read', 'demo');
  assert.deepEqual(updated.secretsPolicy, { inject: ['demo'], read: ['demo'] });
  const response = await fetch(`${f.backend.webOrigin}/api/agents/${agent.id}/secrets-policy`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision: updated.revision, secretsPolicy: null }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).secretsPolicy, null);
  const { items } = await f.api('GET', `${base}/audit?agentId=${agent.id}&mode=policy`);
  assert.deepEqual(items.map(row => [row.actorType, row.nodeId, row.decision, row.fields]), [
    ['user', 'alpha', 'allowed', []], ['user', 'alpha', 'allowed', []], ['user', 'alpha', 'allowed', []],
    ['user', null, 'denied', []], ['node', 'alpha', 'denied', []],
  ]);
  const changes = f.backend.store.db.prepare('SELECT data FROM changes ORDER BY rowid').all().map(row => JSON.parse(row.data));
  assert.deepEqual(changes.filter(event => event.type === 'agent.lifecycle').map(event => event.revision),
    [agent.revision + 1, agent.revision + 2, agent.revision + 3]);

  f.node('restricted', { mode: 'roots', roots: ['/restricted-workspaces'] });
  const outside = await f.enrol('outside', 'restricted');
  const escaped = await f.raw('PUT', `${base}/policy/${outside.id}`, { ...payload, expectedRevision: outside.revision }, joined.operatorToken);
  assert.equal(escaped.status, 403);
  assert.equal(escaped.body.code, 'operator_scope_mismatch');
  assert.equal((await f.api('GET', `/v1/agents/${outside.id}`)).secretsPolicy ?? null, null);
});

test('policy audit insert failure rolls back the native policy change without publishing events', async t => {
  const f = await fixture(t);
  f.node('local');
  const agent = await f.enrol('worker', 'local');
  const { store, secretsAudit } = f.backend;
  const auditNotifications = [], lifecycleEvents = [];
  t.after(secretsAudit.addEventListener(() => auditNotifications.push({ inTransaction: store.inTransaction,
    revision: store.get('agent', agent.id).revision })));
  t.after(store.addEventListener(event => { if (event.type === 'agent.lifecycle') lifecycleEvents.push(event); }));
  const previous = await f.setPolicy(agent, { inject: ['original'] });
  assert.deepEqual(auditNotifications, [{ inTransaction: false, revision: previous.revision }]);
  assert.equal(lifecycleEvents.length, 1);

  const auditDb = new DatabaseSync(join(f.root, 'secrets-audit.sqlite'));
  try {
    const auditRows = () => auditDb.prepare('SELECT * FROM secret_audit ORDER BY seq').all();
    const changes = () => store.db.prepare('SELECT data FROM changes ORDER BY rowid').all();
    const before = { audit: auditRows(), changes: changes() };
    auditDb.exec(`CREATE TRIGGER reject_policy_audit BEFORE INSERT ON secret_audit
      WHEN NEW.mode = 'policy' AND NEW.decision = 'allowed'
      BEGIN SELECT RAISE(ABORT, 'Synthetic audit insert failure'); END;`);

    const failed = await f.raw('PUT', `${base}/policy/${agent.id}`, {
      expectedRevision: previous.revision, secretsPolicy: { read: ['new'] },
    });
    assert.equal(failed.status, 500);
    const current = await f.api('GET', `/v1/agents/${agent.id}`);
    assert.deepEqual(current.secretsPolicy, previous.secretsPolicy);
    assert.equal(current.revision, previous.revision);
    assert.deepEqual(changes(), before.changes);
    assert.deepEqual(auditRows(), before.audit);
    assert.equal(lifecycleEvents.length, 1);
    assert.equal(auditNotifications.length, 1);
  } finally { auditDb.close(); }
});

test('terminal secret exec refuses child process diagnostics before resolving values', async t => {
  const f = await fixture(t, { rows: [secretRow('login-id', 'login')] });
  for (const NODE_DEBUG of ['child_process', '*']) {
    const result = await cli(['native', 'secret', 'exec', '--context', f.context, '--key', 'login', '--', process.execPath, '-e',
      'process.stderr.write(process.env.PASSWORD)'], { env: { NODE_DEBUG } });
    checkNoValues(result.stderr);
    assert.equal(result.code, 1);
    // Wildcard diagnostics also include Node's unrelated module loader chatter.
    assert.match(result.stderr, /^\{"code":"child_process_debug_forbidden","message":"Disable child_process diagnostics before handling secrets","status":503\}$/m);
    assert.equal(result.stdout, '');
  }
  assert.deepEqual(f.fake.calls, []);
  assert.deepEqual((await f.api('GET', `${base}/audit?mode=inject_exec`)).items, []);
});

test('terminal CLI handles redacted status, safe put inputs, policy, audit, scrubbed exec and confirmed delete', async t => {
  const f = await fixture(t);
  writePrivateJson(join(f.root, 'secrets.json'), f.fake.config);
  const status = await cli(['secrets', 'status', '--state-dir', f.root]);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).enabled, true);
  checkNoValues(status.stdout);
  const run = (args, options) => cli(['native', 'secret', args[0], '--context', f.context, ...args.slice(1)], options);
  const json = async (args, options) => {
    const result = await run(args, options);
    assert.equal(result.code, 0, result.stderr);
    checkNoValues(result.stdout);
    return JSON.parse(result.stdout);
  };
  const alpha = f.node('alpha');
  const agent = await f.enrol('worker', 'alpha');
  assert.equal((await json(['policy', agent.id, '--projects', 'personal', '--inject', '*_login,account', '--deny', 'blocked'])).secretsPolicy.inject[1], 'account');
  assert.deepEqual((await json(['policy', agent.id, '--read', 'account'])).secretsPolicy.inject, ['*_login', 'account']);
  assert.equal((await json(['policy', agent.id, '--clear'])).secretsPolicy, null);
  const terminalEnvelope = join(f.root, 'terminal-policy.json');
  writePrivateJson(terminalEnvelope, { key: 'terminal-policy', action: 'agent.lifecycle', payload: { id: agent.id, secretsPolicy: { read: ['account'] } } });
  const terminal = await cli(['native', 'command', '--context', f.context, '--file', terminalEnvelope]);
  assert.equal(terminal.code, 1);
  assert.equal(JSON.parse(terminal.stderr).code, 'forbidden');
  await json(['policy', agent.id, '--clear']);
  assert.equal((await json(['put', 'account', '--stdin'], { input: JSON.stringify({ PASSWORD: fixtureValue, TOTP: seed }) })).action, 'created');
  assert.deepEqual((await json(['put', 'account', '--stdin', '--field', 'LOGIN', '--merge'], { input: 'private login\n' })).fields, ['LOGIN', 'PASSWORD', 'TOTP']);
  const file = join(f.root, 'fields.json');
  writeFileSync(file, JSON.stringify({ URL: 'https://example.test/secret?private=1' }), { mode: 0o600 });
  const replaced = await json(['put', 'account', '--from-env', 'PASSWORD=SECRET_INPUT', '--file', file, '--replace', '--note', 'test note'],
    { env: { SECRET_INPUT: fixtureValue } });
  assert.deepEqual(replaced.fields, ['PASSWORD', 'URL']);
  assert.deepEqual((await json(['list', '--project', 'personal', '--refresh'])).items.map(item => item.key), ['account']);
  assert.equal((await json(['audit', '--mode', 'put', '--limit', '1'])).items[0].mode, 'put');
  const child = await run(['exec', '--key', 'account', '--fields', 'PASSWORD', '--no-totp', '--', process.execPath, '-e',
    `const p = process.env.PASSWORD; console.log(p, encodeURIComponent(p), Buffer.from(p).toString('base64')); console.error(p); process.exitCode = 17`]);
  assert.equal(child.code, 17);
  assert.equal(child.stdout, '[REDACTED:PASSWORD] [REDACTED:PASSWORD] [REDACTED:PASSWORD]\n');
  assert.equal(child.stderr, '[REDACTED:PASSWORD]\n');
  const execAudit = await json(['audit', '--mode', 'inject_exec', '--limit', '1']);
  assert.equal(execAudit.items[0].reason, 'owner_cli');
  for (const flags of [['--field', `PASSWORD=${fixtureValue}`], [`--field=PASSWORD=${fixtureValue}`]]) {
    const plaintext = await run(['put', 'account', ...flags]);
    assert.equal(plaintext.code, 1);
    assert.equal(JSON.parse(plaintext.stderr).code, 'invalid_request');
    assert.equal(JSON.parse(plaintext.stderr).status, 400);
    for (const alternative of ['--prompt', '--stdin', '--from-env', '--file']) assert.ok(plaintext.stderr.includes(alternative));
    checkNoValues(plaintext.stderr);
  }
  const no = await run(['delete', 'account']);
  assert.equal(no.code, 1);
  assert.match(no.stderr, /--yes/);
  assert.ok(f.fake.secrets.size);
  assert.equal((await json(['delete', 'account', '--yes'])).deleted, true);
  assert.deepEqual((await f.apiFor(alpha.nodeToken)('GET', `${base}?agentId=${agent.id}`)).items, []);
  const noTTY = await run(['put', 'account', '--prompt', '--field', 'PASSWORD'], { input: fixtureValue });
  assert.equal(noTTY.code, 1);
  checkNoValues(noTTY.stderr);
});

test('agent CLI bridge rejects both owner secrets entry points before running a child', async () => {
  for (const args of [['native', 'secret', 'list'], ['secrets', 'status']]) {
    await assert.rejects(runRelayCli({ args }, { run: () => assert.fail('Unexpected CLI execution') }), { code: 'secret_cli_forbidden', status: 403 });
  }
});
