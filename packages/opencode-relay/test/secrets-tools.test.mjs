import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { headlessNoticeTools, headlessSessionPermissions } from '../../../src/headless-permissions.mjs';
import plugin from '../server.mjs';

const names = ['relay_secret_list', 'relay_secret_exec', 'relay_secret_browser_fill', 'relay_secret_get'];
const sessionID = 'ses_secrets';

test('secret tools register bounded schemas and forward exact payloads and cancellation to the worker socket', { timeout: 5000 }, async t => {
  const directory = mkdtempSync('/tmp/opencode/relay-secret-tools-'), socketPath = join(directory, 'node.sock');
  const workerContextFile = join(directory, 'worker.json'), requests = [], tools = new Map();
  let holdResponse;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    if (holdResponse) { holdResponse(res); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
  }).listen(socketPath);
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); rmSync(directory, { force: true, recursive: true }); });
  await once(server, 'listening');
  writeFileSync(workerContextFile, JSON.stringify({ socketPath, sessionId: sessionID, token: 'fixture', bindingId: 'binding' }), { mode: 0o600 });
  const hook = async () => ({ dispose() {} });
  t.after(await plugin.setup({ options: { workerContextFile }, location: { directory }, session: { hook },
    tool: { hook, transform: async fn => { fn({ add: tool => tools.set(tool.name, tool) }); return { dispose() {} }; } },
    rpc: { register: hook },
  }));
  assert.deepEqual([...tools.keys()].filter(name => name.startsWith('relay_secret_')), names);
  for (const name of names) {
    assert.deepEqual(tools.get(name).options, { codemode: false });
    assert.equal(tools.get(name).input.additionalProperties, false);
  }
  const [list, exec, fill, get] = names.map(name => tools.get(name).input);
  assert.deepEqual(list.required, []);
  assert.equal(list.properties.project.maxLength, 128);
  assert.deepEqual(exec.required, ['secrets', 'command']);
  assert.deepEqual(exec.properties.timeoutMs, { type: 'integer', minimum: 1000, maximum: 120000 });
  assert.equal(exec.properties.secrets.minItems, 1);
  assert.equal(exec.properties.secrets.maxItems, 8);
  assert.equal(exec.properties.secrets.items.additionalProperties, false);
  assert.equal(exec.properties.command.maxItems, 64);
  assert.equal(new RegExp(exec.properties.command.items.pattern).test('a\0b'), false);
  assert.deepEqual(fill.required, ['key', 'field', 'selector']);
  assert.equal(fill.properties.selector.maxLength, 512);
  assert.deepEqual(get.required, ['key', 'reason']);
  assert.equal(get.properties.fields.maxItems, 64);
  assert.equal(get.properties.includeRawTotp, undefined);
  assert.equal(get.properties.reason.enum.includes('unauthorised_actor'), false);

  const target = { key: 'example', project: 'fixture' };
  const expected = [
    ['/agent/secret-list', { project: 'fixture' }],
    ['/agent/secret-exec', { secrets: [{ ...target, fields: ['API_KEY'], totp: false }], command: ['node', 'example.mjs'], workdir: './scripts', timeoutMs: 2000, reason: 'cli_exec' }],
    ['/agent/secret-browser-fill', { ...target, field: 'TOTP_CODE', selector: '#totp', cdpUrl: 'http://127.0.0.1:9222', tabUrlContains: '/login', clear: false, submit: true, totp: true, reason: 'browser_login' }],
    ['/agent/secret-get', { ...target, fields: ['TOTP_CODE'], reason: 'verification' }],
  ];
  for (const [index, [path, body]] of expected.entries()) {
    const result = await tools.get(names[index]).execute(body, { sessionID });
    assert.deepEqual(JSON.parse(result.content), { ok: true });
    assert.deepEqual(requests.at(-1), { method: 'POST', path, body });
  }
  for (const [index, [path, body]] of expected.entries()) {
    const controller = new AbortController();
    const disconnected = Promise.withResolvers();
    const received = new Promise(resolve => {
      holdResponse = res => { res.once('close', disconnected.resolve); resolve(); };
    });
    const cancelled = assert.rejects(tools.get(names[index]).execute(body, { sessionID, signal: controller.signal }), { code: 'ABORT_ERR' });
    await received;
    assert.equal(requests.at(-1).path, path);
    controller.abort();
    await Promise.all([cancelled, disconnected.promise]);
  }
});

test('active headless secret tools reflect the current policy and shell permission', () => {
  const getSecretTools = (secretsPolicy, shell, overrides) => headlessSessionPermissions({ directory: '/work', contract: 'SKILL.md',
    permissions: { mcp: true, shell }, ...overrides }, names.map(id => ({ id })), { secretsPolicy })
    .filter(rule => rule.effect === 'allow' && rule.action.startsWith('relay_secret_')).map(rule => rule.action).sort();
  const read = { read: ['fixture'] }, inject = { inject: ['fixture'] };
  assert.deepEqual(getSecretTools(null, true), []);
  assert.deepEqual(getSecretTools(read, true), ['relay_secret_get', 'relay_secret_list']);
  assert.deepEqual(getSecretTools(inject, false), ['relay_secret_browser_fill', 'relay_secret_list']);
  assert.deepEqual(getSecretTools(inject, true), ['relay_secret_browser_fill', 'relay_secret_exec', 'relay_secret_list']);
  assert.deepEqual(getSecretTools({ ...inject, ...read }, true), [...names].sort());
  assert.deepEqual(getSecretTools({ ...inject, ...read }, true, { noticeOnly: true }), []);
  assert.deepEqual(getSecretTools({ ...inject, ...read }, true, { readiness: true }), []);
  assert.deepEqual(getSecretTools(undefined, false, { secretsPolicy: read }), ['relay_secret_get', 'relay_secret_list']);
  assert.ok(headlessNoticeTools.every(name => !name.startsWith('relay_secret_')));
});
