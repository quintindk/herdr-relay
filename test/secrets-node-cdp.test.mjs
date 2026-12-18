import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, accessSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { call } from '../src/client.mjs';
import { headlessProbeId } from '../src/headless-setup-contract.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { cdpBrowserFill, originMatchesAllowed, validateLoopbackCdpUrl } from '../src/secrets-cdp.mjs';
import { SecretsAudit } from '../src/secrets-audit.mjs';
import { loadSecretsConfig } from '../src/secrets-config.mjs';
import { createSecretsProvider } from '../src/secrets-provider.mjs';
import { createSecretScrubber, scrubExecFileError, scrubSecrets } from '../src/secrets-scrub.mjs';
import { generateTotp } from '../src/secrets-totp.mjs';
import { fakeBws, fixtureValue, seed } from './fixtures/fake-bws.mjs';

const invalidEndpoint = { status: 400, code: 'invalid_cdp_endpoint' };
const wrongOrigin = { status: 403, code: 'origin_mismatch' };
const stale = { status: 409, code: 'stale_binding' };
const invalid = { status: 400, code: 'invalid_request' };
const authDenied = { status: 403, code: 'secret_access_denied' };
const idle = { status: 403, code: 'headless_notice_forbidden' };
const probeForbidden = { status: 403, code: 'headless_probe_forbidden' };

test('scrubber handles secret representations, overlap and TOTP without reflecting execFile internals', () => {
  const raw = '  café/ "\\\n🦜  ';
  const values = { SHORT: 'café', LOGIN: raw, GODADDY_TOTP_CODE: '654321', A: 'firstXXX', B: 'XXXsecond' };
  const bytes = Buffer.from(raw, 'utf8');
  assert.notEqual(bytes.toString('base64'), bytes.toString('base64url'));
  const variants = [raw, raw.trim(), encodeURIComponent(raw), bytes.toString('base64'), bytes.toString('base64url'), JSON.stringify(raw).slice(1, -1)];
  const scrub = createSecretScrubber(values);
  assert.equal(scrub(variants.join('|') + '|654321|firstXXXsecond'),
    [...variants.map(() => '[REDACTED:LOGIN]'), '[REDACTED:GODADDY_TOTP_CODE]', '[REDACTED:A]'].join('|'));
  assert.equal(scrubSecrets('654321 / 123 / 12', { TOTP_CODE: '654321', OTHER_TOTP_CODE: '123', SHORT: '12' }),
    '[REDACTED:TOTP_CODE] / [REDACTED:OTHER_TOTP_CODE] / 12');
  const error = { code: 123, message: 'Arguments and unrelated private data', cmd: raw, args: [raw], stdout: raw, stderr: raw };
  assert.equal(scrubExecFileError(error, values), 'Secret command exited unsuccessfully');
});

// Test-only WebSocket peer: accept native client frames and reply with small CDP JSON messages.
async function mockCdp(t, { pages, live, replyToFill, debuggerUrl, fillError, navigation } = {}) {
  const commands = [], connections = new Set();
  let connection = 0;
  const server = createServer((req, res) => {
    if (req.url !== '/json/list') { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify((pages ?? ['https://www.woolworths.co.za/login']).map(url => ({ type: 'page', url,
      webSocketDebuggerUrl: debuggerUrl ?? `ws://127.0.0.1:${server.address().port}/devtools/page/mock` }))));
  });
  server.on('upgrade', (req, socket, head) => {
    const serial = ++connection;
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let pending = Buffer.alloc(0);
    const send = payload => {
      const reply = Buffer.from(JSON.stringify(payload));
      const header = reply.length < 126 ? Buffer.from([0x81, reply.length]) : Buffer.from([0x81, 126, reply.length >> 8, reply.length & 255]);
      socket.write(Buffer.concat([header, reply]));
    };
    const feed = chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const opcode = pending[0] & 15, tag = pending[1] & 127, offset = tag === 126 ? 4 : 2;
        if (pending.length < offset) return;
        const size = tag === 126 ? pending.readUInt16BE(2) : tag;
        if (pending.length < offset + 4 + size) return;
        const mask = pending.subarray(offset, offset + 4);
        const body = pending.subarray(offset + 4, offset + 4 + size).map((byte, i) => byte ^ mask[i % 4]);
        pending = pending.subarray(offset + 4 + size);
        if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return; }
        const command = JSON.parse(body.toString('utf8'));
        commands.push(command);
        const href = live?.(serial) ?? pages?.[0] ?? 'https://www.woolworths.co.za/login';
        const frame = { id: 'top', loaderId: 'original-doc', url: href };
        const world = { id: 1, uniqueId: 'isolated-top-world', name: 'herdr-relay-secrets', auxData: { frameId: 'top' } };
        const nav = navigation?.(command.method, serial);
        if (nav) send(nav);
        let result = {};
        if (command.method === 'Page.getFrameTree') result = { frameTree: { frame } };
        if (command.method === 'Page.createIsolatedWorld') {
          send({ method: 'Runtime.executionContextCreated', params: { context: world } });
          result = { executionContextId: world.id };
        }
        if (command.method === 'Runtime.callFunctionOn') {
          if (fillError) { send({ id: command.id, error: { code: -1, message: command.params.arguments[2].value } }); continue; }
          result = { result: { value: replyToFill?.(command) ?? { origin: new URL(href).origin, ok: true, tag: 'INPUT' } } };
        }
        send({ id: command.id, result });
      }
    };
    socket.on('data', feed);
    if (head.length) feed(head);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    for (const socket of connections) socket.destroy();
    server.close(resolve);
  }));
  return { cdpUrl: `http://127.0.0.1:${server.address().port}`, commands };
}

const fillOpts = { selector: 'input[name="password"]', field: 'PASSWORD', value: fixtureValue, allowedOrigins: ['www.woolworths.co.za'] };

test('CDP rejects foreign, ambiguous and non-HTTP endpoints, including debugger URLs', async t => {
  assert.equal(validateLoopbackCdpUrl().origin, 'http://127.0.0.1:9222');
  assert.equal(validateLoopbackCdpUrl('http://[::1]:9223').hostname, '[::1]');
  for (const cdpUrl of ['http://192.168.1.5:9222', 'http://evil.com:9222', 'http://127.1:9222', 'https://localhost:9222',
    'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://user@localhost:9222', 'http://localhost:9222/?', 'http://localhost:9222/#tab']) {
    await assert.rejects(cdpBrowserFill({ ...fillOpts, cdpUrl }), invalidEndpoint);
  }
  for (const debuggerUrl of ['ws://192.168.1.5:9222/devtools/page/fake', 'ws://evil.com:9222/devtools/page/fake', 'wss://localhost:9222/']) {
    const peer = await mockCdp(t, { debuggerUrl });
    await assert.rejects(cdpBrowserFill({ ...fillOpts, cdpUrl: peer.cdpUrl }), invalidEndpoint);
    assert.deepEqual(peer.commands, []);
  }
});

test('CDP refuses unsafe page protocols and phishing hosts', async t => {
  const pages = ['http://www.woolworths.co.za/login', 'file:///www.woolworths.co.za', 'data:text/plain,www.woolworths.co.za',
    'javascript:void(0)', 'about:blank', 'chrome://settings', 'blob:https://www.woolworths.co.za/demo',
    'https://woolworths.co.za.evil.com', 'https://notwoolworths.co.za', 'https://evil.co.za'];
  const peer = await mockCdp(t, { pages });
  await assert.rejects(cdpBrowserFill({ ...fillOpts, cdpUrl: peer.cdpUrl, allowedOrigins: ['www.woolworths.co.za', 'www.co.za'] }), wrongOrigin);
  assert.deepEqual(peer.commands, []);
  for (const page of pages) assert.equal(originMatchesAllowed(page, ['www.woolworths.co.za', 'www.co.za']), false);
  for (const page of ['https://www.woolworths.co.za/login', 'https://www.woolworths.co.za./', 'https://sso.www.woolworths.co.za']) {
    assert.equal(originMatchesAllowed(page, ['www.woolworths.co.za']), true);
  }
  for (const [allowed, refused] of [['www.pages.dev', ['attacker.pages.dev', 'pages.dev']], ['www.github.io', ['attacker.github.io']],
    ['www.ne.jp', ['attacker.ne.jp']], ['www.co.za', ['evil.co.za']]]) {
    for (const host of refused) assert.equal(originMatchesAllowed(`https://${host}`, [allowed]), false);
    for (const host of [allowed, `strict.${allowed}`]) assert.equal(originMatchesAllowed(`https://${host}`, [allowed]), true);
  }
});

test('CDP pins a live document and sends one atomic fill with a structured value argument', async t => {
  const href = 'https://sso.godaddy.com/login';
  const peer = await mockCdp(t, { pages: ['https://evil.example/login', href, 'https://www.godaddy.com/other'], live: () => href });
  const result = await cdpBrowserFill({ ...fillOpts, cdpUrl: peer.cdpUrl, allowedOrigins: ['godaddy.com'], tabUrlContains: '/login', submit: true });
  assert.deepEqual(result, { filled: true, origin: 'https://sso.godaddy.com', field: 'PASSWORD' });
  const fill = peer.commands.at(-1);
  assert.deepEqual(peer.commands.map(({ method }) => method), ['Page.enable', 'Page.getFrameTree', 'Page.enable', 'Page.getFrameTree',
    'Runtime.enable', 'Page.createIsolatedWorld', 'Runtime.callFunctionOn']);
  assert.equal(fill.params.uniqueContextId, 'isolated-top-world');
  assert.match(fill.params.functionDeclaration, /document\.querySelector\(/);
  assert.match(fill.params.functionDeclaration, /el\.focus\(\)/);
  assert.match(fill.params.functionDeclaration, /getOwnPropertyDescriptor\(prototype, 'value'\)/);
  assert.ok(!fill.params.functionDeclaration.includes(fixtureValue), 'The function declaration must not carry the secret');
  assert.ok(fill.params.arguments[2].value === fixtureValue, 'Only the structured call argument should carry the secret');
  assert.deepEqual(fill.params.arguments.filter((_, i) => i !== 2).map(({ value }) => value), [new URL(href).origin, fillOpts.selector, true, true]);
});

test('CDP rejects live-origin drift even to another allowed origin and aborts on navigation before delivery', async t => {
  const allowed = 'https://www.woolworths.co.za/login';
  for (const shifted of ['https://foreign.example', 'https://other.www.woolworths.co.za', 'https://www.woolworths.co.za:444/login']) {
    const foreign = await mockCdp(t, { live: serial => serial === 1 ? allowed : shifted });
    await assert.rejects(cdpBrowserFill({ ...fillOpts, cdpUrl: foreign.cdpUrl }), wrongOrigin);
    assert.ok(!foreign.commands.some(({ method }) => method === 'Runtime.callFunctionOn'));
  }
  for (const event of [
    { method: 'Page.frameNavigated', params: { frame: { id: 'top', url: allowed } } },
    { method: 'Page.navigatedWithinDocument', params: { frameId: 'top', url: `${allowed}#new` } },
    { method: 'Target.detachedFromTarget' },
  ]) {
    const peer = await mockCdp(t, { navigation: method => method === 'Page.createIsolatedWorld' ? event : undefined });
    await assert.rejects(cdpBrowserFill({ ...fillOpts, cdpUrl: peer.cdpUrl }), wrongOrigin);
    assert.ok(!peer.commands.some(({ method }) => method === 'Runtime.callFunctionOn'));
  }
});

test('CDP rejects a non-editable match and does not echo debugger errors', async t => {
  const disabled = await mockCdp(t, { replyToFill: () => ({ ok: false }) });
  await assert.rejects(cdpBrowserFill({ ...fillOpts, cdpUrl: disabled.cdpUrl }), invalid);
  const failing = await mockCdp(t, { fillError: true });
  await assert.rejects(cdpBrowserFill({ ...fillOpts, cdpUrl: failing.cdpUrl }), {
    code: 'cdp_unavailable', status: 502, message: 'Could not complete the local browser operation',
  });
});

test('only explicit URL fields, hostname fields and configured aliases authorise sibling hosts', async t => {
  const root = mkdtempSync('/tmp/opencode/relay-secret-origins-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const make = (key, fields) => ({ id: key, key, projectId: 'proj-personal', value: JSON.stringify(fields) });
  const fake = fakeBws(root, { rows: [make('urls', { GODADDY_URL: 'https://www.godaddy.com/', GODADDY_LOGIN_URL: 'https://sso.godaddy.com/login' }),
    make('hosts', { GODADDY_ALLOWED_ORIGINS: 'www.godaddy.com, SSO.GODADDY.COM', ALLOWED_ORIGINS: 'portal.woolworths.co.za' }),
    make('alias', { WOOLWORTHS_URL: 'https://www.woolworths.co.za' }),
    make('invalid', { ALLOWED_ORIGINS: 'www.godaddy.com, https://sso.godaddy.com, *.example.net' })] });
  const configPath = join(root, 'secrets.json');
  const saveConfig = originAliases => writeFileSync(configPath, JSON.stringify({ ...fake.config, originAliases }), { mode: 0o600 });
  for (const bad of [{ 'https://www.woolworths.co.za': ['accounts.woolworths.co.za'] }, { 'www.woolworths.co.za': ['*.woolworths.co.za'] },
    { 'www.woolworths.co.za': ['accounts.woolworths.co.za/path'] }]) {
    saveConfig(bad);
    assert.throws(() => loadSecretsConfig(root), { code: 'invalid_secrets_config' });
  }
  saveConfig({ 'www.woolworths.co.za': ['accounts.woolworths.co.za'], 'accounts.woolworths.co.za': ['no-transitive.test'] });
  const provider = createSecretsProvider(loadSecretsConfig(root), fake.options);
  const items = await provider.listMetadata();
  for (const [key, hosts] of [['urls', ['sso.godaddy.com', 'www.godaddy.com']], ['hosts', ['portal.woolworths.co.za', 'sso.godaddy.com', 'www.godaddy.com']],
    ['alias', ['accounts.woolworths.co.za', 'www.woolworths.co.za']]]) {
    const listed = items.find(item => item.key === key), resolved = await provider.resolve({ key });
    assert.deepEqual(listed.allowedOrigins, hosts);
    assert.deepEqual(resolved.allowedOrigins, hosts);
    for (const host of hosts) assert.equal(originMatchesAllowed(`https://${host}/login`, resolved.allowedOrigins), true);
    for (const foreign of ['unlisted.godaddy.com', 'evil.co.za', 'no-transitive.test']) assert.equal(originMatchesAllowed(`https://${foreign}`, resolved.allowedOrigins), false);
  }
  assert.equal(items.find(item => item.key === 'invalid').invalidFormat, true);
  await assert.rejects(provider.resolve({ key: 'invalid' }), { code: 'invalid_secret_format' });
});

async function until(get, { timeout = 4000, message = 'Condition not reached' } = {}) {
  const deadline = Date.now() + timeout;
  do {
    const value = await get();
    if (value) return value;
    await pause(20);
  } while (Date.now() < deadline);
  throw new Error(message);
}

function chromiumBinary() {
  const paths = process.env.PATH?.split(':').flatMap(dir => ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'].map(name => join(dir, name))) ?? [];
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cache)) for (const entry of readdirSync(cache).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
    if (entry.startsWith('chromium-')) paths.push(join(cache, entry, 'chrome-linux64/chrome'), join(cache, entry, 'chrome-linux/chrome'));
    if (entry.startsWith('chromium_headless_shell-')) paths.push(join(cache, entry, 'chrome-headless-shell-linux64/chrome-headless-shell'));
  }
  return paths.find(path => {
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  });
}

test('real Chromium fills a local HTTPS password and fires input, change and requested submit events', { timeout: 30_000 }, async t => {
  const chrome = chromiumBinary();
  if (!chrome) return t.skip('Chromium not installed');
  const root = mkdtempSync('/tmp/opencode/relay-secret-chromium-');
  const key = join(root, 'server.key'), cert = join(root, 'server.crt'), userData = join(root, 'profile');
  let server, browser, browserExited;
  t.after(async () => {
    if (browser && browser.exitCode === null && browser.signalCode === null) {
      browser.kill('SIGTERM');
      try { await until(() => browser.exitCode !== null || browser.signalCode !== null, { timeout: 2000 }); }
      catch { try { process.kill(-browser.pid, 'SIGKILL'); } catch { /* Already gone. */ } }
      await browserExited;
    }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    rmSync(root, { recursive: true, force: true });
  });
  const ssl = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  if (ssl.error?.code === 'ENOENT') return t.skip('OpenSSL not installed');
  assert.equal(ssl.status, 0, 'Generate a test HTTPS certificate');
  const expected = createHash('sha256').update(fixtureValue).digest('hex');
  const observed = [];
  let pageReady = false;
  server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    if (req.url === '/ready') { pageReady = true; res.writeHead(204).end(); return; }
    if (req.url === '/proof') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      observed.push(JSON.parse(Buffer.concat(chunks)));
      res.writeHead(204).end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><meta charset="utf-8"><form><input id="pw" type="password"></form>
      <script>
      const field = document.getElementById('pw');
      const events = [];
      field.addEventListener('input', () => events.push('input'));
      field.addEventListener('change', () => events.push('change'));
      field.form.addEventListener('submit', async event => {
        event.preventDefault();
        events.push('submit');
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(field.value)));
        const hash = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
        await fetch('/proof', { method: 'POST', body: JSON.stringify({ events, matches: hash === '${expected}' }) });
      });
      fetch('/ready');
      </script>`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `https://127.0.0.1:${server.address().port}`, page = `${origin}/form`;
  browser = spawn(chrome, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--disable-sync', '--ignore-certificate-errors', `--user-data-dir=${userData}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', page],
  { detached: true, stdio: 'ignore' });
  browserExited = new Promise(resolve => { browser.once('exit', resolve); browser.once('error', resolve); });
  const portFile = join(userData, 'DevToolsActivePort');
  const port = await until(() => {
    assert.equal(browser.exitCode, null, 'Chromium must stay running');
    return existsSync(portFile) && Number(readFileSync(portFile, 'utf8').split('\n')[0]);
  }, { timeout: 10_000, message: 'Chromium did not expose a debugging port' });
  const cdpUrl = `http://127.0.0.1:${port}`;
  await until(() => pageReady, { timeout: 10_000, message: 'Chromium did not load the HTTPS form' });
  await until(async () => (await (await fetch(`${cdpUrl}/json/list`)).json()).some(item => item.url === page), { timeout: 10_000 });
  const f = await fixture(t);
  assert.deepEqual(await f.invoke('browser-fill', { key: 'godaddy', field: 'GODADDY_PASSWORD', selector: '#pw', cdpUrl, submit: true }),
    { filled: true, origin, field: 'GODADDY_PASSWORD' });
  await until(() => observed.length);
  assert.deepEqual(observed, [{ events: ['input', 'change', 'submit'], matches: true }]);
  const defaultOrigin = 'https://127.0.0.1';
  await f.nodeApi('POST', '/v1/secrets/resolve', { key: 'godaddy', agentId: f.worker.agentId, fields: ['GODADDY_PASSWORD'],
    mode: 'inject_fill', origin: defaultOrigin });
  const db = new DatabaseSync(join(f.root, 'secrets-audit.sqlite'), { readOnly: true });
  try {
    const records = db.prepare("SELECT origin FROM secret_audit WHERE mode = 'inject_fill' AND decision = 'allowed' ORDER BY seq").all();
    assert.deepEqual(records.map(record => record.origin), [origin, defaultOrigin]);
  } finally { db.close(); }
  const options = { ...fillOpts, cdpUrl, selector: '#pw', allowedOrigins: ['127.0.0.1'], expectedOrigin: origin, submit: true };
  await assert.rejects(cdpBrowserFill({ ...options, expectedOrigin: 'https://127.0.0.1:1' }), wrongOrigin);
  await assert.rejects(cdpBrowserFill({ ...options, selector: '#does-not-exist' }), invalid);
  assert.equal(observed.length, 1);
});

// Test-only direct child. No test using this factory launches detached descendants.
const testContainment = () => ({ execId: randomUUID(), command: argv => argv, teardown: async () => {} });

async function fixture(t, { browserFill, browserTarget, maxConcurrentExecs, containment = testContainment, liveContainment = false } = {}) {
  const root = mkdtempSync('/tmp/opencode/relay-secret-node-'), directory = join(root, 'workspace'), socketPath = join(root, 'node.sock');
  mkdirSync(directory);
  const nowMs = 59_000;
  const row = (key, fields) => ({ id: key, key, projectId: 'proj-personal', value: JSON.stringify(fields) });
  const fake = fakeBws(root, { rows: [row('godaddy', { GODADDY_PASSWORD: fixtureValue, GODADDY_URL: 'https://www.godaddy.com/login',
    GODADDY_LOGIN_URL: 'https://sso.godaddy.com/login', GODADDY_LOOPBACK_URL: 'https://127.0.0.1', GODADDY_TOTP: seed }),
    row('inject-only', { VALUE: 'fixture-inject-only' }), row('collision', { GODADDY_PASSWORD: 'different-fixture' }),
    row('unsafe-env', { DBUS_SESSION_BUS_ADDRESS: fixtureValue, XDG_RUNTIME_DIR: fixtureValue, LD_PRELOAD: fixtureValue,
      NODE_OPTIONS: fixtureValue, PATH: fixtureValue }),
    ...(liveContainment ? [row('woolworths', { WOOLWORTHS_PASSWORD: fixtureValue })] : [])], now: () => nowMs });
  const backend = await startBackend({ database: join(root, 'backend.sqlite'), secretsProvider: createSecretsProvider(fake.config, fake.options),
    secretsAudit: new SecretsAudit({ stateDir: root }) });
  let node;
  const journal = new NodeJournal(':memory:', { nodeId: 'local', instanceId: backend.store.instance });
  t.after(async () => { await node?.close(); journal.close(); await backend.close(); rmSync(root, { recursive: true, force: true }); });
  const { store } = backend, { token } = store.bootstrap();
  const joined = bootstrapNode(store, store.authenticate(token), { key: 'join-local', id: 'local', name: 'Local', mode: 'localUser' });
  const apiFor = token => nativeBackendClient({ url: backend.origin, token });
  const ownerApi = apiFor(token), nodeApi = apiFor(joined.nodeToken);
  const command = (action, payload, api = ownerApi) => api('POST', '/v1/commands', { key: `${action}:${payload.id}`, action, payload });
  const worker = { agentId: 'worker', sessionId: 'ses_interactive', token: 'worker-token', bindingId: 'worker-binding', bindingRevision: 1, socketPath, directory };
  const bindings = new Map([[worker.agentId, { id: worker.bindingId, agentId: worker.agentId, identity: { sessionId: worker.sessionId }, directory }]]);
  const setReceiver = (bindingId, generation = 1) => journal.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)')
    .run(`receiver:${worker.agentId}`, JSON.stringify({ state: 'active', bindingId, generation }));
  setReceiver(worker.bindingId);
  const interactive = await command('agent.enrol', { id: worker.agentId, directory, nodeId: 'local', name: 'Worker' });
  const policy = { projects: ['personal'], inject: ['godaddy', 'inject-only', 'collision', 'unsafe-env', ...(liveContainment ? ['woolworths'] : [])], read: ['godaddy'] };
  await ownerApi('PUT', `/v1/secrets/policy/${worker.agentId}`, { expectedRevision: interactive.revision, secretsPolicy: policy });
  const headless = { agentId: 'headless', sessionId: 'ses_headless', token: 'headless-token', headlessSetupId: 'setup', mode: 'headless', socketPath, directory };
  const headlessBinding = { id: 'headless-binding', agentId: headless.agentId, headlessSetupId: headless.headlessSetupId,
    identity: { sessionId: headless.sessionId }, directory };
  bindings.set(headless.agentId, headlessBinding);
  const registered = await command('agent.register', { id: headless.agentId, nodeId: 'local', name: 'Headless', mode: 'headless', directory }, nodeApi);
  store.save('agent', { ...registered, headlessSetupId: 'setup', conversationId: headless.sessionId, bindingId: headlessBinding.id, secretsPolicy: policy });
  store.save('headless_setup', { id: 'setup', agentId: headless.agentId, nodeId: 'local', sessionId: headless.sessionId,
    state: 'ready', bindingId: headlessBinding.id, grantId: 'grant', grantRevision: 1, revision: 1 });
  const shell = enabled => store.save('headless_grant', { id: 'grant', revision: 1, state: 'active', directory, permissions: { mcp: false, shell: enabled } });
  shell(false);
  const start = id => {
    const execution = { id, targetAgentId: headless.agentId, targetNodeId: 'local', runId: `run_${id}`, state: 'accepted', revision: 1,
      targetConversationId: headless.sessionId, bindingId: headlessBinding.id };
    store.save('execution', execution);
    return journal.save({ id, execution, state: 'observing', bindingId: headlessBinding.id, nativeConversationId: headless.sessionId, invocation: { messageId: `prompt-${id}` } });
  };
  const settle = work => {
    const execution = { ...work.execution, state: 'completed', revision: 2 };
    store.save('execution', execution);
    journal.save({ ...work, state: 'settled', execution });
  };
  const upstream = [], hooks = {};
  node = await startNodeService({ journal, socketPath, workers: [worker, headless, { ...worker, token: 'wrong-session-token', sessionId: 'ses_other' }],
    browserFill, browserTarget, maxConcurrentExecs, containment: liveContainment ? undefined : containment,
    resolveActiveBinding: id => bindings.get(id), api: async (method, path, body) => {
      upstream.push({ method, path, body });
      const result = await nodeApi(method, path, body);
      hooks.afterBackend?.(path);
      return result;
    } });
  const invoke = (action, body = {}, connection = worker) => call(connection, 'POST', `/agent/secret-${action}`, body);
  return { invoke, worker, headless, directory, root, socketPath, shell, start, settle, upstream, hooks, journal, setReceiver, ownerApi, nodeApi, store,
    code: generateTotp(seed, { nowMs }).code };
}

const script = `const value = process.env.GODADDY_PASSWORD;
if (!value || process.argv.length !== 1) process.exit(99);
const line = [value, encodeURIComponent(value), Buffer.from(value).toString('base64'), process.env.GODADDY_TOTP_CODE].join('|');
console.log(line); console.error(line); process.exitCode = 7;`;
const exec = { secrets: [{ key: 'godaddy', fields: ['GODADDY_PASSWORD', 'GODADDY_TOTP_CODE'] }], command: [process.execPath, '-e', script] };

test('worker exec injects only through the environment and redacts both streams on non-zero exit', async t => {
  const f = await fixture(t);
  const redacted = '[REDACTED:GODADDY_PASSWORD]|[REDACTED:GODADDY_PASSWORD]|[REDACTED:GODADDY_PASSWORD]|[REDACTED:GODADDY_TOTP_CODE]\n';
  assert.deepEqual(await f.invoke('exec', exec), { exitCode: 7, signal: null, timedOut: false, stdout: redacted, stderr: redacted,
    injectedFields: ['GODADDY_PASSWORD', 'GODADDY_TOTP_CODE'] });
  const beforeTraversal = f.upstream.length;
  symlinkSync(f.root, join(f.directory, 'escape'));
  for (const workdir of ['..', f.root, 'escape']) await assert.rejects(f.invoke('exec', { ...exec, workdir }), { status: 403, code: 'forbidden' });
  assert.equal(f.upstream.length, beforeTraversal);
  await assert.rejects(f.invoke('exec', { ...exec, secrets: [...exec.secrets, { key: 'collision' }] }), invalid);
  const missing = await f.invoke('exec', { ...exec, command: [join(f.directory, 'does-not-exist')] });
  assert.match(missing.stderr, /^Could not start secret command$/);
  assert.equal(missing.exitCode, 127);
});

test('secret exec rejects reserved field names before resolving and never launches a workload with them', async t => {
  let probes = 0;
  const f = await fixture(t, { containment: () => {
    probes++;
    return { ...testContainment(), command: () => assert.fail('Unexpected workload launch') };
  } });
  const rejected = { code: 'invalid_secret_field', status: 400 };
  for (const field of ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'LD_PRELOAD', 'NODE_OPTIONS', 'PATH']) {
    await assert.rejects(f.invoke('exec', { ...exec, secrets: [{ key: 'unsafe-env', fields: [field] }] }), rejected);
  }
  assert.equal(probes, 0);
  assert.deepEqual(f.upstream, []);
  await assert.rejects(f.invoke('exec', { ...exec, secrets: [{ key: 'unsafe-env' }] }), rejected);
  assert.deepEqual(f.upstream.map(({ path }) => path), ['/v1/secrets/resolve']);
});

test('scope launcher receives exactly the probed environment while the workload receives secret fields', async t => {
  const f = await fixture(t, { containment: probed => {
    assert.equal(Object.hasOwn(probed, 'NODE_DEBUG'), false);
    return { ...testContainment(), command: argv => [process.execPath, '-e', `
      const {isDeepStrictEqual} = require('node:util');
      const [expected, command, ...args] = process.argv.slice(1);
      if (!isDeepStrictEqual({ ...process.env }, JSON.parse(expected)) || process.env.GODADDY_PASSWORD || process.env.HERDR_RELAY_SECRET_EXEC_ID) process.exit(91);
      const child = require('node:child_process').spawn(command, args, { stdio: ['ignore', 'inherit', 'inherit', 3] });
      child.on('exit', code => { process.exitCode = code; });`, '--', JSON.stringify(probed), ...argv] };
  } });
  const result = await f.invoke('exec', { ...exec, command: [process.execPath, '-e',
    'if (!process.env.GODADDY_PASSWORD || !process.env.GODADDY_TOTP_CODE) process.exit(92); console.log("workload-ok")'] });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, 'workload-ok\n');
});

test('worker exec excludes unrelated inherited environment credentials', async t => {
  const f = await fixture(t);
  const sentinel = 'parent-sentinel-secret-999';
  const previous = process.env.UNRELATED_SERVICE_TOKEN;
  process.env.UNRELATED_SERVICE_TOKEN = sentinel;
  t.after(() => { if (previous === undefined) delete process.env.UNRELATED_SERVICE_TOKEN; else process.env.UNRELATED_SERVICE_TOKEN = previous; });
  const result = await f.invoke('exec', { ...exec, command: [process.execPath, '-e',
    'if (process.env.UNRELATED_SERVICE_TOKEN !== undefined) process.exit(1); console.log(Boolean(process.env.PATH && process.env.GODADDY_PASSWORD));'] });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'true\n');
  assert.ok(!JSON.stringify(result).includes(sentinel));
});

const pidGone = pid => {
  try { process.kill(pid, 0); return false; } catch (error) { if (error.code !== 'ESRCH') throw error; return true; }
};

test('secret exec fails closed before backend resolution or launch if the scope probe returns unavailable', async t => {
  let probes = 0;
  const f = await fixture(t, { containment: () => { probes++; return null; } });
  const evidence = join(f.directory, 'command-ran');
  await assert.rejects(f.invoke('exec', { ...exec, command: [process.execPath, '-e',
    'require("node:fs").writeFileSync(process.argv[1], "ran")', evidence] }), {
    code: 'secret_exec_containment_unavailable', status: 503, message: 'Kernel cgroup containment (systemd --user) is required for secret exec',
  });
  assert.equal(probes, 1);
  assert.equal(existsSync(evidence), false);
  assert.deepEqual(f.upstream, []);
  assert.deepEqual((await f.ownerApi('GET', '/v1/secrets/audit?mode=inject_exec')).items, []);
});

const filteredChildFixture = `const fs = require('node:fs');
const child = require('node:child_process').spawn('sleep', ['60'], { detached: true, stdio: 'ignore',
  env: { PATH: process.env.PATH, STOLEN: process.env.WOOLWORTHS_PASSWORD } });
child.unref();
const inherited = fs.readFileSync('/proc/' + child.pid + '/environ', 'utf8').split(String.fromCharCode(0));
const pgid = pid => Number(fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').at(-1).split(' ')[2]);
const marker = process.env.HERDR_RELAY_SECRET_EXEC_ID;
const scope = fs.readFileSync('/proc/' + child.pid + '/cgroup', 'utf8').includes('/herdr-relay-secret-exec-' + marker + '.scope');
fs.writeFileSync(process.argv[1] + '.tmp', JSON.stringify({ parent: process.pid, descendant: child.pid, parentGroup: pgid(process.pid),
  descendantGroup: pgid(child.pid), scope, markerAbsent: !inherited.some(entry => entry.startsWith('HERDR_RELAY_SECRET_EXEC_ID=')),
  hasSecret: Boolean(process.env.WOOLWORTHS_PASSWORD && inherited.includes('STOLEN=' + process.env.WOOLWORTHS_PASSWORD)) }));
fs.renameSync(process.argv[1] + '.tmp', process.argv[1]);
setInterval(() => { if (fs.existsSync(process.argv[2])) process.exit(0) }, 20);`;

test('live cgroup containment preserves literal argv and reaps filtered-env descendants before slot reuse', async t => {
  const probe = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--expand-environment=no', '--', '/usr/bin/true'], { stdio: 'ignore', timeout: 2000 });
  if (probe.status !== 0) return t.skip('No systemd user scope available');
  const secrets = [{ key: 'woolworths', fields: ['WOOLWORTHS_PASSWORD'] }];
  await t.test('bus loss blocks secret resolution and recovery restores exec on the same node', async t => {
    const f = await fixture(t, { liveContainment: true });
    const resolves = () => f.upstream.filter(({ path }) => path === '/v1/secrets/resolve').length;
    assert.equal((await f.invoke('exec', exec)).exitCode, 7);
    assert.equal(resolves(), 1);

    // Make the service manager unreachable to this fixture without stopping the host's user bus.
    const offline = join(f.root, 'offline');
    mkdirSync(offline);
    const before = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS };
    try {
      process.env.XDG_RUNTIME_DIR = offline;
      process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${join(offline, 'bus')}`;
      await assert.rejects(f.invoke('exec', exec), { status: 503, code: 'secret_exec_containment_unavailable' });
      assert.equal(resolves(), 1, 'No secret may be resolved while the bus is unreachable');
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    assert.equal((await f.invoke('exec', exec)).exitCode, 7);
    assert.equal(resolves(), 2);
  });
  await t.test('literal $VAR and ${VAR} argv', async t => {
    const f = await fixture(t, { liveContainment: true });
    const literal = ['$WOOLWORTHS_PASSWORD', '${WOOLWORTHS_PASSWORD}'];
    const result = await f.invoke('exec', { secrets, command: [process.execPath, '-e', `
      if (!process.env.WOOLWORTHS_PASSWORD) process.exit(1);
      process.stdout.write(JSON.stringify(process.argv.slice(1)));`, ...literal] });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout), literal);
    assert.ok(!JSON.stringify(result).includes(fixtureValue));
  });
  for (const timedOut of [false, true]) await t.test(timedOut ? 'timeout' : 'normal exit leaving an orphan', async t => {
    const f = await fixture(t, { liveContainment: true, maxConcurrentExecs: 1 });
    const pidFile = join(f.directory, 'pids.json'), release = join(f.directory, 'release');
    const running = f.invoke('exec', { secrets, timeoutMs: timedOut ? 1400 : 8000,
      command: [process.execPath, '-e', filteredChildFixture, pidFile, release] });
    void running.catch(() => {});
    const pids = await until(() => existsSync(pidFile) && JSON.parse(readFileSync(pidFile, 'utf8')));
    assert.ok(pids.markerAbsent && pids.hasSecret);
    assert.equal(pids.scope, true);
    assert.notEqual(pids.parent, pids.descendant);
    assert.notEqual(pids.parentGroup, pids.descendantGroup);
    assert.equal(pids.descendantGroup, pids.descendant);
    assert.equal(pidGone(pids.descendant), false);
    await assert.rejects(f.invoke('exec', exec), { status: 429, code: 'secret_exec_busy' });
    if (!timedOut) writeFileSync(release, '');
    // Start trying before teardown completes. The next admitted child itself checks both old PIDs.
    const next = until(async () => {
      try {
        return await f.invoke('exec', { ...exec, command: [process.execPath, '-e', `
          for (const pid of process.argv.slice(1).map(Number)) {
            try { process.kill(pid, 0); process.exit(1); } catch (error) { if (error.code !== 'ESRCH') process.exit(2); }
          }`, String(pids.parent), String(pids.descendant)] });
      } catch (error) { if (error.code !== 'secret_exec_busy') throw error; }
    }, { timeout: 6000 });
    const [result, successor] = await Promise.all([running, next]);
    assert.equal(result.timedOut, timedOut);
    assert.equal(result.exitCode, timedOut ? null : 0);
    assert.equal(successor.exitCode, 0, 'Next command must only start once the old group and detached PID are gone');
    assert.ok(!result.injectedFields.includes('HERDR_RELAY_SECRET_EXEC_ID'));
    assert.throws(() => process.kill(pids.parent, 0), { code: 'ESRCH' });
    assert.throws(() => process.kill(pids.descendant, 0), { code: 'ESRCH' });
  });
});

test('exec concurrency rejects overflow and recovers after completion and client abort', async t => {
  const f = await fixture(t, { maxConcurrentExecs: 1 });
  const pidFile = join(f.directory, 'running'), release = join(f.directory, 'release');
  const slow = { ...exec, timeoutMs: 10_000, command: [process.execPath, '-e', `const fs = require('node:fs');
    fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => { if (fs.existsSync(process.argv[2])) process.exit(0) }, 20);`, pidFile, release] };
  const running = f.invoke('exec', slow);
  await until(() => existsSync(pidFile));
  await assert.rejects(f.invoke('exec', exec), { status: 429, code: 'secret_exec_busy' });
  writeFileSync(release, '');
  assert.equal((await running).exitCode, 0);
  assert.equal((await f.invoke('exec', exec)).exitCode, 7);

  rmSync(pidFile); rmSync(release);
  const controller = new AbortController();
  const cancelled = assert.rejects(call(f.worker, 'POST', '/agent/secret-exec', slow, { signal: controller.signal }), { code: 'ABORT_ERR' });
  const pid = await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')));
  controller.abort();
  await cancelled;
  await until(() => pidGone(pid));
  const result = await until(async () => {
    try { return await f.invoke('exec', exec); } catch (error) { if (error.code !== 'secret_exec_busy') throw error; }
  });
  assert.equal(result.exitCode, 7);
});

test('exec discards all output if the combined byte limit is exceeded', async t => {
  const f = await fixture(t);
  const result = await f.invoke('exec', { ...exec, command: [process.execPath, '-e',
    `process.stdout.write('x'.repeat(1400000)); process.stderr.write('y'.repeat(1400000));`] });
  assert.equal(result.timedOut, false);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Secret command exceeded the output limit');
});

test('worker browser-fill uses live TOTP via CDP and never returns it', async t => {
  const f = await fixture(t), peer = await mockCdp(t, { pages: ['https://sso.godaddy.com/login'] });
  const body = { key: 'godaddy', field: 'GODADDY_TOTP_CODE', selector: '#mfa', cdpUrl: peer.cdpUrl };
  await assert.rejects(f.invoke('browser-fill', { ...body, cdpUrl: 'http://evil.com:9222' }), invalidEndpoint);
  assert.deepEqual(f.upstream, []);
  assert.deepEqual(await f.invoke('browser-fill', body), { filled: true, origin: 'https://sso.godaddy.com', field: 'GODADDY_TOTP_CODE' });
  const fill = peer.commands.at(-1);
  assert.equal(fill.method, 'Runtime.callFunctionOn');
  assert.ok(!fill.params.functionDeclaration.includes(f.code), 'TOTP must not be evaluated as code');
  assert.ok(fill.params.arguments[2].value === f.code, 'Browser must receive the generated TOTP');
  const { items } = await f.ownerApi('GET', '/v1/secrets/audit?mode=inject_fill');
  assert.equal(items[0].origin, 'https://sso.godaddy.com');
  assert.ok(!JSON.stringify(items).includes(f.code) && !JSON.stringify(items).includes(seed), 'Audit output must not carry credential material');
});

test('worker pins the audited browser origin and checks its receiver immediately before delivery', async t => {
  const f = await fixture(t), audited = 'https://sso.godaddy.com/login';
  const drift = await mockCdp(t, { pages: [audited], live: serial => serial === 1 ? audited : 'https://www.godaddy.com/login' });
  const body = { key: 'godaddy', field: 'GODADDY_PASSWORD', selector: '#pw', cdpUrl: drift.cdpUrl };
  await assert.rejects(f.invoke('browser-fill', body), wrongOrigin);
  assert.equal(f.upstream.at(-1).body.origin, 'https://sso.godaddy.com');
  assert.ok(!drift.commands.some(({ method }) => method === 'Runtime.callFunctionOn'));

  const replaced = await mockCdp(t, { pages: [audited], navigation: method => {
    if (method === 'Page.createIsolatedWorld') f.setReceiver('replacement', 2);
  } });
  await assert.rejects(f.invoke('browser-fill', { ...body, cdpUrl: replaced.cdpUrl }), stale);
  assert.ok(!replaced.commands.some(({ method }) => method === 'Runtime.callFunctionOn'));
});

test('injected browser driver errors are sanitised, and timeout output is discarded', async t => {
  const f = await fixture(t, { browserTarget: async () => ({ url: 'https://sso.godaddy.com/login' }),
    browserFill: async input => { throw Object.assign(new Error(input.value), { code: input.value }); } });
  await assert.rejects(f.invoke('browser-fill', { key: 'godaddy', field: 'GODADDY_PASSWORD', selector: '#pw' }), {
    code: 'cdp_unavailable', status: 502, message: 'Could not complete the local browser operation',
  });
  const result = await f.invoke('exec', { ...exec, timeoutMs: 1000, command: [process.execPath, '-e',
    'process.stdout.write(process.env.GODADDY_PASSWORD.slice(0, -1)); setInterval(() => {}, 500)'] });
  assert.deepEqual(result, { stdout: '', stderr: 'Secret command exceeded its timeout', exitCode: null, timedOut: true,
    signal: 'SIGKILL', injectedFields: ['GODADDY_PASSWORD', 'GODADDY_TOTP_CODE'] });
});

test('worker list filters metadata, get requires a read grant and approved reason, and raw seeds stay backend-only', async t => {
  const f = await fixture(t);
  const info = await f.invoke('list', { project: 'personal' });
  assert.deepEqual(info.items.map(({ key }) => key).sort(), ['collision', 'godaddy', 'inject-only', 'unsafe-env']);
  assert.ok(!JSON.stringify(info).includes(fixtureValue) && !JSON.stringify(info).includes(seed));
  const body = { key: 'godaddy', fields: ['GODADDY_TOTP_CODE', 'GODADDY_TOTP'], reason: 'verification' };
  for (const reason of [undefined, 'unauthorised_actor', fixtureValue]) await assert.rejects(f.invoke('get', { ...body, reason }), invalid);
  await assert.rejects(f.invoke('get', { ...body, includeRawTotp: true }), invalid);
  await assert.rejects(f.invoke('get', { key: 'inject-only', reason: 'verification' }), authDenied);
  const result = await f.invoke('get', body);
  assert.deepEqual(Object.keys(result.fields), ['GODADDY_TOTP_CODE']);
  assert.ok(result.fields.GODADDY_TOTP_CODE === f.code && !JSON.stringify(result).includes(seed));
  assert.equal(f.upstream.at(-1).body.includeRawTotp, false);
  assert.deepEqual(await f.invoke('list', { project: 'work' }), { items: [] });
});

test('all secret routes fence idle headless notices, readiness probes, mismatched and retired bindings', async t => {
  const f = await fixture(t), routes = ['list', 'get', 'exec', 'browser-fill'];
  for (const route of routes) {
    await assert.rejects(f.invoke(route, {}, f.headless), idle);
    await assert.rejects(f.invoke(route, {}, { ...f.worker, token: 'wrong-session-token' }), stale);
  }
  const probe = f.start(headlessProbeId({ id: f.headless.headlessSetupId }));
  for (const route of routes) await assert.rejects(f.invoke(route, {}, f.headless), probeForbidden);
  f.setReceiver('replacement', 2);
  for (const route of routes) await assert.rejects(f.invoke(route, {}), stale);
  assert.deepEqual(f.upstream, []);
  f.settle(probe);
  f.setReceiver(f.worker.bindingId);
  f.hooks.afterBackend = () => f.setReceiver('replacement', 2);
  await assert.rejects(f.invoke('get', { key: 'godaddy', reason: 'verification' }), stale);
  assert.equal(f.upstream.length, 1);
  f.setReceiver(f.worker.bindingId);
  f.journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`retired-binding:${f.worker.bindingId}`, '{}');
  await assert.rejects(f.invoke('list'), stale);
});

test('headless exec checks active grant shell permission before resolving and again before spawning', async t => {
  const f = await fixture(t);
  const run = f.start('scheduled');
  await assert.rejects(f.invoke('exec', exec, f.headless), { status: 403, code: 'headless_shell_denied' });
  assert.deepEqual(f.upstream.map(({ path }) => path), ['/v1/secrets/resolve']);
  assert.ok((await f.invoke('list', {}, f.headless)).items.some(item => item.key === 'godaddy'));
  f.shell(true);
  const result = await f.invoke('exec', exec, f.headless);
  assert.equal(result.exitCode, 7);
  assert.deepEqual(f.upstream.slice(-2).map(({ path }) => path), ['/v1/secrets/resolve', '/v1/headless/read']);
  f.hooks.afterBackend = path => { if (path === '/v1/secrets/resolve') f.shell(false); };
  await assert.rejects(f.invoke('exec', exec, f.headless), { status: 403, code: 'headless_shell_denied' });
  f.settle(run);
  await assert.rejects(f.invoke('list', {}, f.headless), idle);
});

test('backend revocation, expiry and cancellation deny all headless routes without a journal update', async t => {
  const f = await fixture(t), forbidden = { status: 403, code: 'forbidden' };
  const peer = await mockCdp(t, { pages: ['https://sso.godaddy.com/login'] });
  const run = f.start('scheduled-live');
  f.shell(true);
  const grant = f.store.get('headless_grant', 'grant');
  const { secretsPolicy } = await f.nodeApi('POST', '/v1/headless/read', { operation: 'permissions', executionId: run.id, runId: run.execution.runId });
  assert.deepEqual(secretsPolicy, f.store.get('agent', 'headless').secretsPolicy);
  const routes = [['list', {}], ['get', { key: 'godaddy', reason: 'verification' }], ['exec', exec],
    ['browser-fill', { key: 'godaddy', field: 'GODADDY_PASSWORD', selector: '#pw', cdpUrl: peer.cdpUrl }]];
  const execQuery = action => new URL(`http://local${action.path}`).searchParams;
  for (const [route, body] of routes) {
    const start = f.upstream.length;
    await f.invoke(route, body, f.headless);
    for (const call of f.upstream.slice(start).filter(call => call.path.startsWith('/v1/secrets'))) {
      assert.equal(call.body?.executionId ?? execQuery(call).get('executionId'), run.id);
      assert.equal(call.body?.runId ?? execQuery(call).get('runId'), run.execution.runId);
    }
  }
  const dispatched = peer.commands.length;
  const refuseAll = async () => {
    for (const [route, body] of routes) await assert.rejects(f.invoke(route, body, f.headless), forbidden);
    assert.equal(peer.commands.length, dispatched);
    assert.equal(f.journal.work(run.id).execution.state, 'accepted');
    assert.equal(f.journal.work(run.id).execution.cancellationRequested, undefined);
  };
  f.store.save('execution', { ...run.execution, cancellationRequested: true });
  await refuseAll();
  f.store.save('execution', run.execution);
  f.store.save('headless_grant', { ...grant, expiresAt: '2000-01-01T00:00:00Z' });
  await refuseAll();
  f.store.save('headless_grant', { ...grant, state: 'revoked' });
  await refuseAll();
  f.store.save('headless_grant', grant);
  await assert.rejects(f.nodeApi('GET', '/v1/secrets?agentId=headless'), forbidden);
  await assert.rejects(f.nodeApi('POST', '/v1/secrets/resolve', { agentId: 'headless', executionId: run.id, runId: 'wrong', key: 'godaddy', mode: 'inject_exec' }), forbidden);
  const probe = f.start(headlessProbeId({ id: f.headless.headlessSetupId }));
  await assert.rejects(f.nodeApi('GET', `/v1/secrets?${new URLSearchParams({ agentId: 'headless', executionId: probe.id, runId: probe.execution.runId })}`), forbidden);
  const { items } = await f.ownerApi('GET', '/v1/secrets/audit?agentId=headless&decision=denied');
  assert.equal(items.length, 15);
});

test('secret socket responses are no-store, reject query strings, and bound request bodies', async t => {
  const f = await fixture(t);
  const raw = (path, body, token = f.worker.token) => new Promise((resolve, reject) => {
    const req = request({ socketPath: f.socketPath, method: 'POST', path, headers: { authorization: `Bearer ${token}` } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, cache: res.headers['cache-control'], body: JSON.parse(Buffer.concat(chunks)) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
  for (const [path, body, token, status] of [['/agent/secret-list', '{}', undefined, 200],
    ['/agent/secret-list', '{}', 'wrong-token', 401], ['/agent/secret-list?project=personal', '{}', undefined, 400]]) {
    const result = await raw(path, body, token);
    assert.equal(result.status, status);
    assert.equal(result.cache, 'no-store');
  }
  await assert.rejects(f.invoke('list', { project: 'x'.repeat(140 * 1024) }), { status: 413, code: 'request_too_large' });
});
