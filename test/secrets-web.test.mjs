import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { startBackend } from '../src/backend-service.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { createSecretsProvider } from '../src/secrets-provider.mjs';
import { parseSecretsPolicyInputs, secretsPolicyInputs } from '../src/web/ui-format.js';
import { fakeBws, fixtureValue, readFixtureToken, seed } from './fixtures/fake-bws.mjs';

const marker = '<img src=x onerror=alert(1)>';
const spaCsp = "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const agentCsp = "default-src 'none'; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
function clean(value) {
  const text = JSON.stringify(value);
  for (const forbidden of [fixtureValue, readFixtureToken, seed]) assert.equal(text.includes(forbidden), false, 'A secret leaked to the console');
}

async function fixture(t, enabled = true) {
  const root = mkdtempSync('/tmp/opencode/relay-web-secrets-'), maintenanceFile = join(root, 'maintenance.json');
  let now = Date.now();
  const fake = fakeBws(root, { now: () => now, rows: [
    { id: 'login-id', key: 'login', projectId: 'proj-personal', note: fixtureValue, value: JSON.stringify({ PASSWORD: fixtureValue,
      LOGIN_TOTP: seed, URL: `https://example.test/sign-in?private=${fixtureValue}` }) },
    { id: 'bad-id', key: marker, projectId: 'proj-work', value: JSON.stringify([fixtureValue]) },
  ] });
  const backend = await startBackend({ database: ':memory:', webPort: 0, maintenanceFile,
    secretsProvider: enabled ? createSecretsProvider(fake.config, fake.options) : undefined });
  t.after(async () => { await backend.close(); rmSync(root, { recursive: true, force: true }); });
  const { store, webOrigin: origin, secretsAudit } = backend, owner = store.authenticate(store.bootstrap().token);
  const node = store.authenticate(bootstrapNode(store, owner, { key: 'node-test', id: 'node', name: 'Node', mode: 'localUser' }).nodeToken);
  const agent = store.command(owner, { key: 'agent-test', action: 'agent.enrol', payload: { id: 'agent', nodeId: 'node', name: 'Audit Agent', directory: '/agent' } });
  const record = (changes = {}) => secretsAudit.record({ actorType: 'node', actorId: 'node', agentId: agent.id, nodeId: 'node', key: 'login',
    project: 'personal', fields: ['PASSWORD'], mode: 'inject_fill', origin: 'https://example.test', reason: 'browser_login', decision: 'allowed',
    value: fixtureValue, ...changes });
  const read = async (path, status = 200, options) => {
    const response = await fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(5000), ...options });
    const text = await response.text();
    clean([text, [...response.headers]]);
    assert.equal(response.status, status, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { headers: response.headers, text, data: response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : null };
  };
  const presence = () => store.command(node, { key: 'heartbeat-test', action: 'node.heartbeat', payload: { id: 'node' } });
  return { origin, agent, fake, record, read, presence, expireMetadata: () => { now += fake.config.metadataTtlMs + 1; },
    maintenance: () => writeFileSync(maintenanceFile, '{}') };
}

test('only metadata reaches the JSON and SSR console; the audit event is a bare SSE change', async t => {
  const f = await fixture(t), abort = new AbortController();
  t.after(() => abort.abort());
  const stream = await fetch(`${f.origin}/api/events`, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) });
  assert.equal(stream.status, 200);
  clean([...stream.headers]);
  const reader = stream.body.getReader(), decoder = new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value), /: connected/);
  const { id, at } = f.record();
  let event = '';
  while (!event.includes('\n\n')) {
    const next = await reader.read();
    assert.equal(next.done, false);
    event += decoder.decode(next.value, { stream: true });
  }
  clean(event);
  assert.match(event, /^event: change\ndata: /);
  assert.deepEqual(JSON.parse(event.split('\n')[1].slice(6)), { type: 'secret.audit', entityId: 'secrets-audit', at });
  abort.abort();

  assert.equal((await f.read('/api/board')).data.features.secretsBroker, true);
  assert.deepEqual((await f.read('/api/secrets')).data, { items: [
    { id: 'login-id', key: 'login', projectId: 'proj-personal', projectName: 'personal', fields: ['LOGIN_TOTP', 'PASSWORD', 'URL'],
      allowedOrigins: ['example.test'], totpFields: ['LOGIN_TOTP'], hasNote: true, invalidFormat: false },
    { id: 'bad-id', key: marker, projectId: 'proj-work', projectName: 'work', fields: [], allowedOrigins: [], totpFields: [], hasNote: false, invalidFormat: true },
  ] });
  for (const project of ['personal', 'proj-personal']) assert.equal((await f.read(`/api/secrets?project=${project}`)).data.items.length, 1);
  const { data: audit } = await f.read('/api/secrets/audit');
  assert.deepEqual(audit, { items: [{ id, at, actorType: 'node', actorId: 'node', agentId: 'agent', nodeId: 'node', key: 'login', project: 'personal',
    fields: ['PASSWORD'], mode: 'inject_fill', origin: 'https://example.test', reason: 'browser_login', decision: 'allowed' }], nextCursor: null });
  const html = await f.read('/agent/secrets?decision=allowed');
  assert.equal(html.headers.get('content-security-policy'), agentCsp);
  assert.match(html.text, /Secret values are never served to the Web Console\./);
  for (const label of ['Configured secrets', 'Audit log', 'Invalid format', 'Audit Agent', 'Timestamp (SAST)', 'https://example.test', 'PASSWORD']) assert.ok(html.text.includes(label));
  assert.ok(html.text.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.equal(html.text.includes(marker), false);
  assert.ok(f.fake.calls.length > 0);
  assert.ok(f.fake.calls.every(({ args }) => args[1] === 'list'), 'Console must not resolve or mutate a secret');
  assert.equal((await f.read('/api/secrets/resolve', 404)).data.code, 'not_found');
  assert.equal((await f.read('/', 200)).headers.get('content-security-policy'), spaCsp);
  assert.match((await f.read('/')).text, /<kbd>1–7<\/kbd> views/);
  assert.doesNotMatch((await f.read('/assets/app.js')).text, /\binnerHTML\b/);
});

test('audit query filters and cursor pagination are strict', async t => {
  const f = await fixture(t);
  const older = f.record(), denied = f.record({ decision: 'denied', key: 'other', mode: 'read' });
  f.record({ agentId: null, decision: 'error' });
  const newer = f.record();
  const path = '/api/secrets/audit?agentId=agent&key=login&mode=inject_fill&decision=allowed&limit=1';
  const first = (await f.read(path)).data;
  assert.deepEqual(first.items.map(item => item.id), [newer.id]);
  assert.match(first.nextCursor, /^\d+$/);
  const second = (await f.read(`${path}&cursor=${first.nextCursor}`)).data;
  assert.deepEqual(second.items.map(item => item.id), [older.id]);
  assert.equal(second.nextCursor, null);
  assert.deepEqual((await f.read('/api/secrets/audit?decision=denied')).data.items.map(item => item.id), [denied.id]);
  const filtered = await f.read('/agent/secrets?mode=read&agentId=agent&key=other&decision=denied');
  assert.match(filtered.text, new RegExp(denied.id));
  assert.doesNotMatch(filtered.text, new RegExp(newer.id));
  for (const query of ['mode=inject', 'decision=approve', 'limit=', 'limit=0', 'limit=201', 'limit=1.5', 'limit=1e2', 'cursor=0', 'cursor=abc',
    'agentId=', 'key=x%20y', 'mode=read&mode=read', 'values=1']) await f.read(`/api/secrets/audit?${query}`, 400);
  for (const query of ['project=', 'project=work&project=personal', 'refresh=1']) await f.read(`/api/secrets?${query}`, 400);
  const invalid = await f.read(`/agent/secrets?mode=${encodeURIComponent(fixtureValue)}`, 400);
  assert.match(invalid.text, /Invalid secrets filters/);
});

test('agent policy API fences revisions and applies host, origin and maintenance guards', async t => {
  const f = await fixture(t), agent = '/api/agents/agent', path = `${agent}/secrets-policy`;
  const post = (body, status = 200, headers = {}) => f.read(path, status, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const initial = (await f.read(agent)).data.agent;
  assert.equal(initial.secretsPolicy, null);
  const policy = { projects: ['personal'], inject: ['login*'], read: ['login'], deny: ['login-admin'] };
  const payload = { expectedRevision: initial.revision, secretsPolicy: policy, key: 'policy-test' };
  assert.equal((await post(payload, 403, { Origin: 'https://untrusted.test' })).data.code, 'cross_origin_forbidden');
  assert.equal((await post(payload, 403, { 'Sec-Fetch-Site': 'cross-site' })).data.code, 'cross_site_forbidden');
  await new Promise((resolve, reject) => {
    request(f.origin + path, { method: 'POST', headers: { Host: 'untrusted.test' } }, res => {
      res.resume();
      try { assert.equal(res.statusCode, 403); resolve(); } catch (error) { reject(error); }
    }).on('error', reject).end();
  });
  const { data: updated } = await post(payload);
  assert.deepEqual((await f.read(agent)).data.agent.secretsPolicy, policy);
  assert.deepEqual((await post(payload)).data, updated);
  assert.equal((await post({ ...payload, secretsPolicy: null }, 409)).data.code, 'operation_conflict');
  assert.equal((await post({ ...payload, secretsPolicy: null, key: 'stale-test' }, 409)).data.code, 'stale_revision');
  await post({ secretsPolicy: null }, 400);
  await post({ expectedRevision: updated.revision, secretsPolicy: { read: [marker] } }, 400);
  assert.equal((await post({ expectedRevision: updated.revision, secretsPolicy: null })).data.secretsPolicy, null);
  assert.equal((await f.read(agent)).data.agent.secretsPolicy, null);
  f.maintenance();
  assert.equal((await post(payload, 503)).data.code, 'maintenance');
  await f.read('/api/secrets');
});

test('SSR policy forms update and clear, but never render rejected submitted text', async t => {
  const f = await fixture(t), detail = '/agent/agents/agent', path = `${detail}/secrets-policy`;
  const post = (values, status = 303) => f.read(path, status, { method: 'POST', headers: { Origin: f.origin }, body: new URLSearchParams(values) });
  const initial = await f.read(detail);
  assert.match(initial.text, /Secrets policy.*Deny all/s);
  const filtered = await f.read('/agent/secrets?agentId=agent');
  assert.match(filtered.text, /<form method="POST" action="\/agent\/agents\/agent\/secrets-policy">/);
  const payload = { expectedRevision: f.agent.revision, operation: 'save', key: 'ssr-test', projects: 'personal\r\nwork', inject: 'login*', deny: 'login-admin' };
  const saved = await post(payload);
  const savedDetail = await f.read(saved.headers.get('location'));
  assert.match(savedDetail.text, /Secrets policy saved\./);
  assert.match(savedDetail.text, /personal, work/);
  const updated = (await f.read('/api/agents/agent')).data.agent;
  assert.deepEqual(updated.secretsPolicy, { projects: ['personal', 'work'], inject: ['login*'], deny: ['login-admin'] });
  const rejected = await post({ ...payload, expectedRevision: fixtureValue, inject: marker }, 400);
  assert.match(rejected.text, /role="alert"/);
  assert.equal(rejected.text.includes('&lt;img'), false);
  assert.match((await post({ ...payload, key: marker, expectedRevision: updated.revision }, 400)).text, /role="alert"/);
  assert.match((await post({ ...payload, key: 'new-key' }, 409)).text, /The agent changed/);
  const cleared = await post({ key: 'clear-test', operation: 'clear', expectedRevision: updated.revision });
  assert.match((await f.read(cleared.headers.get('location'))).text, /Secret access denied\./);
  assert.equal((await f.read('/api/agents/agent')).data.agent.secretsPolicy, null);
});

const commaPolicy = { projects: [' North, West ', 'herdr-relay-personal'], inject: ['login*', 'billing'] };

test('the SPA policy formatter and parser preserve commas and surrounding spaces in project names', () => {
  const fields = secretsPolicyInputs(commaPolicy);
  assert.deepEqual(fields[0], { name: 'projects', label: 'Projects (one per line)', textarea: true, value: ' North, West \nherdr-relay-personal' });
  assert.equal(fields[1].value, 'login*, billing');
  assert.deepEqual(parseSecretsPolicyInputs(Object.fromEntries(fields.map(({ name, value }) => [name, value]))), commaPolicy);
  const { projects } = parseSecretsPolicyInputs({ projects: '\r\n North, West \r\n \t \r\nherdr-relay-personal\r' });
  assert.deepEqual(projects, commaPolicy.projects);
  assert.equal(projects.includes('North, West'), false);
});

test('saving the unchanged SSR Secrets policy form preserves commas and surrounding spaces in project names', async t => {
  const f = await fixture(t), agent = '/api/agents/agent';
  await f.read(`${agent}/secrets-policy`, 200, { method: 'POST', body: JSON.stringify({ expectedRevision: f.agent.revision, secretsPolicy: commaPolicy }) });
  const { text } = await f.read('/agent/secrets?agentId=agent');
  const form = text.match(/<form method="POST" action="(\/agent\/agents\/agent\/secrets-policy)">(.*?)<\/form>/s);
  assert.ok(form);
  const [, action, inputs] = form;
  assert.match(inputs, /<label for="projects">Projects \(one per line\)<\/label>/);
  const fields = Object.fromEntries([...inputs.matchAll(/<input\b[^>]* name="([^"]+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value]));
  // Browsers discard the textarea's opening newline and submit CRLF for line breaks.
  fields.projects = inputs.match(/<textarea\b[^>]* name="projects"[^>]*>\n([^<]*)<\/textarea>/)[1].replace(/\n/g, '\r\n');
  assert.equal(fields.projects, ' North, West \r\nherdr-relay-personal');
  await f.read(action, 303, { method: 'POST', headers: { Origin: f.origin }, body: new URLSearchParams(fields) });
  const { secretsPolicy } = (await f.read(agent)).data.agent;
  assert.deepEqual(secretsPolicy, commaPolicy);
  assert.equal(secretsPolicy.projects.includes('North, West'), false);
});

test('live SPA refreshes Configured secrets on audit changes, not presence, and deselects removed keys', { timeout: 15_000 }, async t => {
  // Match the existing live-browser harness: Playwright is supplied by the tester.
  const require = createRequire(import.meta.url), module = process.env.RELAY_PLAYWRIGHT_MODULE;
  let chromium;
  try { ({ chromium } = require(module || 'playwright')); }
  catch (error) { if (module || error.code !== 'MODULE_NOT_FOUND') throw error; return t.skip('Playwright not installed'); }
  const f = await fixture(t), browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.presenceEvents = 0;
    window.EventSource = class extends EventSource {
      constructor(url) { super(url); this.addEventListener('presence', () => window.presenceEvents++); }
    };
  });
  let requests = 0;
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/secrets') requests++; });
  await page.goto(f.origin);
  await page.getByText('● LIVE', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Secrets', exact: true }).click();
  await page.getByRole('button', { name: 'Configured secrets', exact: true }).click();
  const old = page.locator('#rows [data-id="login-id"]'), replacement = page.locator('#rows [data-id="new-id"]');
  await old.click();
  await page.locator('#inspector h1').getByText('login', { exact: true }).waitFor();
  f.fake.secrets.delete('login-id');
  f.fake.secrets.set('new-id', { id: 'new-id', key: 'new-login', projectId: 'proj-personal', value: fixtureValue });
  f.expireMetadata();
  await page.evaluate(() => {
    window.rowPaints = 0;
    new MutationObserver(() => window.rowPaints++).observe(document.querySelector('#rows'), { childList: true });
  });
  const before = requests;
  f.presence();
  await page.waitForFunction(() => window.presenceEvents > 0 && window.rowPaints > 0);
  assert.equal(requests, before, 'Presence must not refetch configured metadata');
  assert.equal(await old.count(), 1);
  assert.equal(await replacement.count(), 0);
  f.record({ mode: 'delete' });
  f.record({ key: 'new-login', mode: 'put' });
  await replacement.waitFor();
  await page.locator('#inspector').getByText('Select a record to inspect it.').waitFor();
  assert.equal(await old.count(), 0);
  assert.equal(await page.locator('#rows [aria-current="true"]').count(), 0);
  assert.equal(requests, before + 1);
  clean(await page.content());
});

test('unconfigured console stays quiet and provider failures cannot expose their error messages', async t => {
  const off = await fixture(t, false);
  assert.equal((await off.read('/api/board')).data.features.secretsBroker, false);
  const console = await off.read('/agent/secrets');
  assert.match(console.text, /Configure secrets\.json on the backend/);
  for (const path of ['/api/secrets', '/api/secrets/audit']) assert.equal((await off.read(path, 503)).data.code, 'secrets_unavailable');
  const on = await fixture(t);
  on.fake.fail(new Error(fixtureValue));
  assert.equal((await on.read('/api/secrets', 503)).data.code, 'secrets_unavailable');
  assert.match((await on.read('/agent/secrets')).text, /Secret metadata is temporarily unavailable\./);
});
