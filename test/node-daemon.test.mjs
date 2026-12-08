import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { NativeReceivers } from '../src/native-receivers.mjs';
import { RelayError } from '../src/protocol.mjs';

test('real node daemon starts, stops, restarts offline from pinned identity and preserves its journal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-daemon-'));
  const state = join(root, 'node'); mkdirSync(state);
  let backend = await startBackend({ database: join(root, 'backend.sqlite') });
  const owner = backend.store.authenticate(backend.store.bootstrap().token);
  backend.store.command(owner, { key: 'node', action: 'node.enrol', payload: { id: 'node', name: 'Node' } });
  const token = backend.store.enrolCredential(owner, 'node', 'credential').token;
  const configPath = join(root, 'node.json');
  writeFileSync(configPath, JSON.stringify({ nodeId: 'node', stateDirectory: state, backend: { url: backend.origin, token }, bindings: [] }), { mode: 0o600 });
  let child;
  const launch = async () => {
    child = spawn(process.execPath, [resolve('src/node-cli.mjs'), '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', chunk => { log += chunk; }); child.stderr.on('data', chunk => { log += chunk; });
    for (let i = 0; i < 100 && !log.includes('"state":"running"'); i++) {
      if (child.exitCode !== null) throw new Error(log);
      await delay(25);
    }
    assert.match(log, /"state":"running"/);
  };
  const stop = async () => {
    if (!child || child.exitCode !== null) return;
    const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
  };
  try {
    await launch();
    assert.ok(existsSync(join(state, 'node.sqlite')));
    await stop();
    assert.equal(existsSync(join(state, 'node.sock')), false);
    await backend.close(); backend = null;
    await launch();
    await stop();
  } finally { await stop(); await backend?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('real node startup excludes a refused attachment before native authentication or receiver loading', async t => {
  const root = mkdtempSync('/tmp/opencode/relay-refused-binding-daemon-'), state = join(root, 'node'); mkdirSync(state);
  const backend = await startBackend({ database: ':memory:' });
  const owner = backend.store.authenticate(backend.store.bootstrap().token);
  const command = (key, action, payload) => backend.store.command(owner, { key, action, payload });
  command('node', 'node.enrol', { id: 'node', name: 'Node' });
  const token = backend.store.enrolCredential(owner, 'node', 'credential').token;
  command('occupant', 'agent.enrol', { id: 'occupant', nodeId: 'node', name: 'Occupant', directory: root });
  command('occupied', 'agent.attach', { id: 'occupant', expectedBindingRevision: 0, bindingId: 'occupied-binding',
    conversationId: 'occupied-session', directory: root });
  command('agent', 'agent.enrol', { id: 'agent', nodeId: 'node', name: 'Agent', directory: root });
  const journal = new NodeJournal(join(state, 'node.sqlite'), { nodeId: 'node', instanceId: backend.store.instance });
  const receivers = new NativeReceivers(journal);
  receivers.enrol({ id: 'agent', name: 'Agent', directory: root, transport: 'tools' });
  const operation = receivers.prepare({ key: 'refused', agentId: 'agent', expectedGeneration: 0,
    identity: { sessionId: 'occupied-session', projectId: 'project', directory: root, createdAt: 1 },
    url: 'http://127.0.0.1:1', authFile: join(root, 'must-not-be-read.json') });
  assert.throws(() => command(operation.command.key, operation.command.action, operation.command.payload), { code: 'conversation_alias' });
  receivers.reject(operation, { code: 'conversation_alias' }, backend.store.get('agent', 'agent'));
  const before = receivers.get('attachment:refused'), configPath = join(root, 'node.json');
  writeFileSync(configPath, JSON.stringify({ identityVersion: 2, nodeId: 'node', stateDirectory: state,
    backend: { url: backend.origin, token }, bindings: [] }), { mode: 0o600 });
  const child = spawn(process.execPath, [resolve('src/node-cli.mjs'), '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', chunk => { log += chunk; }); child.stderr.on('data', chunk => { log += chunk; });
  t.after(async () => {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
    journal.close(); await backend.close(); rmSync(root, { recursive: true, force: true });
  });
  for (let i = 0; i < 100 && !log.includes('"state":"running"'); i++) {
    if (child.exitCode !== null) throw Error(log);
    await delay(25);
  }
  assert.match(log, /"state":"running"/); assert.doesNotMatch(log, /conversation_alias|ENOENT|node_failed/);
  assert.ok(existsSync(join(state, 'worker-index.json')));
  assert.deepEqual(receivers.get('attachment:refused'), before);
  assert.deepEqual(receivers.get(`native-binding:${operation.binding.id}`), operation.binding);
  assert.equal(receivers.get(`retired-binding:${operation.binding.id}`), null);
});

test('the daemon advertises OpenCode presence without requesting transcripts on repeated heartbeats', { timeout: 20000 }, async t => {
  const root = mkdtempSync('/tmp/opencode/relay-presence-daemon-'), state = join(root, 'node');
  mkdirSync(state, { mode: 0o700 });
  const backend = await startBackend({ database: ':memory:' });
  const sessionId = 'ses_presence', info = { id: sessionId, projectID: 'global', location: { directory: root }, time: { created: 1 } };
  const requests = [];
  let active = {}, child, diagnostics = '';
  const runtime = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    requests.push(path);
    const reply = path === '/api/info' ? { version: '2.1.0', pid: process.pid, urls: [], paths: { tmp: root } }
      : path === `/api/session/${sessionId}` ? { data: info }
        : path === '/api/session/active' ? { data: active } : null;
    res.writeHead(reply ? 200 : 500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(reply));
  });
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit'); child.kill('SIGTERM'); await done;
    }
    await new Promise(resolve => runtime.close(resolve)); await backend.close();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise(resolve => runtime.listen(0, '127.0.0.1', resolve));

  const owner = backend.store.authenticate(backend.store.bootstrap().token);
  backend.store.command(owner, { key: 'node', action: 'node.enrol', payload: { id: 'node', name: 'Node' } });
  const token = backend.store.enrolCredential(owner, 'node', 'credential').token;
  const configPath = join(root, 'node.json'), authFile = join(root, 'fixture-auth.json');
  writeFileSync(authFile, JSON.stringify({ password: 'fixture-only' }), { mode: 0o600 });
  writeFileSync(configPath, JSON.stringify({ nodeId: 'node', stateDirectory: state, backend: { url: backend.origin, token }, bindings: [{
    id: 'binding', agentId: 'agent', mode: 'interactive', harness: 'opencode-v2', reserved: true, authFile,
    url: `http://127.0.0.1:${runtime.address().port}`,
    identity: { sessionId, projectId: info.projectID, directory: root, createdAt: info.time.created },
  }] }), { mode: 0o600 });

  child = spawn(process.execPath, [resolve('src/node-cli.mjs'), '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => { diagnostics += chunk; });
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  const waitFor = async availability => {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline && child.exitCode === null) {
      if (backend.store.get('agent', 'agent', false)?.availability === availability) return;
      await delay(30);
    }
    assert.fail(`Agent did not advertise ${availability}: ${diagnostics}`);
  };
  await waitFor('available');
  active = { [sessionId]: { type: 'running' } };
  await waitFor('busy');
  assert.equal(requests.filter(path => path === '/api/session/active').length, 2);
  assert.ok(requests.every(path => ['/api/info', `/api/session/${sessionId}`, '/api/session/active'].includes(path)), requests.join('\n'));
});

test('daemon recovers interactive, headless and configured bindings when OpenCode starts after Relay', { timeout: 20_000 }, async t => {
  const root = mkdtempSync('/tmp/opencode/relay-binding-retry-'), state = join(root, 'node');
  mkdirSync(state, { mode: 0o700 });
  const backend = await startBackend({ database: ':memory:' });
  const owner = backend.store.authenticate(backend.store.bootstrap().token);
  const command = (key, action, payload) => backend.store.command(owner, { key, action, payload });
  command('node', 'node.enrol', { id: 'node', name: 'Node' });
  const token = backend.store.enrolCredential(owner, 'node', 'credential').token;
  const authFile = join(root, 'fixture-auth.json'), configPath = join(root, 'node.json');
  writeFileSync(authFile, JSON.stringify({ password: 'fixture-only' }), { mode: 0o600 });
  const agents = ['configured', 'headless', 'interactive'];
  const sessions = new Map(agents.map(id => [`ses_${id}`, { id: `ses_${id}`, projectID: 'global', location: { directory: root },
    time: { created: 1 }, model: { providerID: 'fixture', id: 'fixture' } }]));
  const runtime = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const session = sessions.get(path.split('/').at(-1));
    const reply = path === '/api/info' ? { version: '2.1.0', pid: process.pid, urls: [], paths: { tmp: root } }
      : path === '/api/session/active' ? { data: {} }
        : path === '/api/rpc/herdr.relay.headless.access/check' ? { output: { allowed: true, blocker: 'none', accessDigest: 'fixture' } }
          : session ? { data: session } : null;
    res.writeHead(reply ? 200 : 500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(reply));
  });
  const listen = port => new Promise(resolve => runtime.listen(port, '127.0.0.1', resolve));
  let child, diagnostics = '';
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit'); child.kill('SIGTERM'); await done;
    }
    if (runtime.listening) await new Promise(resolve => runtime.close(resolve));
    await backend.close(); rmSync(root, { recursive: true, force: true });
  });
  await listen(0);
  const port = runtime.address().port, url = `http://127.0.0.1:${port}`;
  await new Promise(resolve => runtime.close(resolve));

  const definition = (agentId, mode) => ({ id: `binding-${agentId}`, agentId, mode, harness: 'opencode-v2', reserved: true, authFile, url,
    identity: { sessionId: `ses_${agentId}`, projectId: 'global', directory: root, createdAt: 1 } });
  command('interactive', 'agent.enrol', { id: 'interactive', nodeId: 'node', name: 'Interactive', directory: root });
  const node = backend.store.authenticate(token);
  backend.store.command(node, { key: 'headless', action: 'agent.register', payload: { id: 'headless', nodeId: 'node', name: 'Headless', mode: 'headless', directory: root } });
  backend.store.save('headless_grant', { id: 'grant', state: 'active', revision: 1, permissions: { mcp: false }, model: sessions.get('ses_headless').model });
  backend.store.save('headless_setup', { id: 'setup', grantId: 'grant', grantRevision: 1, state: 'ready', revision: 1 });
  const journal = new NodeJournal(join(state, 'node.sqlite'), { nodeId: 'node', instanceId: backend.store.instance });
  try {
    const receivers = new NativeReceivers(journal);
    receivers.enrol({ id: 'interactive', name: 'Interactive', directory: root, transport: 'tools' });
    const { identity } = definition('interactive', 'interactive');
    const operation = receivers.prepare({ key: 'attach', agentId: 'interactive', identity, url, authFile, expectedGeneration: 0 });
    receivers.confirm(operation, command(operation.command.key, operation.command.action, operation.command.payload));
    receivers.put('headless-op:setup', { phase: 'ready', binding: { ...definition('headless', 'headless'), headlessSetupId: 'setup' } });
  } finally { journal.close(); }
  writeFileSync(configPath, JSON.stringify({ identityVersion: 2, nodeId: 'node', stateDirectory: state,
    backend: { url: backend.origin, token }, bindings: [definition('configured', 'interactive')] }), { mode: 0o600 });
  child = spawn(process.execPath, [resolve('src/node-cli.mjs'), '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { diagnostics += chunk; });
  const waitFor = async (label, predicate) => {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      if (predicate()) return;
      await delay(30);
    }
    assert.fail(`${label}: ${diagnostics}`);
  };
  const index = () => Object.keys(JSON.parse(readFileSync(join(state, 'worker-index.json'), 'utf8')).sessions).sort();
  await waitFor('Healthy startup without OpenCode', () => diagnostics.includes('"state":"running"'));
  assert.match(diagnostics, /"bindings":0/);
  assert.match(diagnostics, /"code":"headless_binding_blocked","agentId":"headless"/);
  assert.deepEqual(index(), []);
  assert.equal(backend.store.get('agent', 'configured', false), null);

  await listen(port);
  await waitFor('All recovered bindings advertised available', () => agents.every(id => {
    const agent = backend.store.get('agent', id, false);
    return agent?.availability === 'available' && agent.conversationId === `ses_${id}`;
  }));
  assert.deepEqual(index(), agents.map(id => `ses_${id}`));
  assert.equal(child.exitCode, null);
});

async function configuredBindingDaemon(t, { backendOffline = false, nativeVersion = '2.1.0', nativeOffline = false, wrongDirectory = false,
  nativeStatuses = [], registrationStatuses = [], waitMs = 12_000 }) {
  const root = mkdtempSync('/tmp/opencode/relay-configured-daemon-'), state = join(root, 'node');
  mkdirSync(state, { mode: 0o700 });
  const database = join(root, 'backend.sqlite');
  let backend = await startBackend({ database });
  const backendPort = Number(new URL(backend.origin).port), origin = backend.origin;
  const owner = backend.store.authenticate(backend.store.bootstrap().token);
  backend.store.command(owner, { key: 'node', action: 'node.enrol', payload: { id: 'node', name: 'Node' } });
  const token = backend.store.enrolCredential(owner, 'node', 'credential').token;
  const api = nativeBackendClient({ url: origin, token });
  writeFileSync(join(state, 'backend-instance.json'), JSON.stringify({ ...await api('GET', '/v1/info'), url: origin }), { mode: 0o600 });
  if (wrongDirectory) backend.store.command(owner, { key: 'agent', action: 'agent.enrol',
    payload: { id: 'agent', nodeId: 'node', name: 'Agent', directory: state } });
  let registrationCalls = 0;
  if (registrationStatuses.length) {
    const command = backend.store.command.bind(backend.store);
    backend.store.command = (actor, input) => {
      if (input.action === 'agent.register') {
        const status = registrationStatuses[registrationCalls++];
        if (status) throw new RelayError('backend_unavailable', 'Temporary registration response from fixture', status);
      }
      return command(actor, input);
    };
  }
  const sessionId = 'ses_configured', session = { id: sessionId, projectID: 'global', location: { directory: root }, time: { created: 1 } };
  let infoCalls = 0, child, diagnostics = '';
  const runtime = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/api/info') {
      const status = nativeStatuses[infoCalls++];
      if (status) {
        res.writeHead(status, { 'Content-Type': 'application/json' }); res.end('{}'); return;
      }
    }
    const reply = path === '/api/info' ? { version: nativeVersion, pid: process.pid, urls: [], paths: { tmp: root } }
      : path === '/api/session/active' ? { data: {} } : path === `/api/session/${sessionId}` ? { data: session } : null;
    res.writeHead(reply ? 200 : 500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(reply));
  });
  const listen = async port => { const ready = once(runtime, 'listening'); runtime.listen(port, '127.0.0.1'); await ready; };
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit'); child.kill('SIGTERM'); await done;
    }
    if (runtime.listening) await new Promise(resolve => runtime.close(resolve));
    await backend?.close(); rmSync(root, { recursive: true, force: true });
  });
  await listen(0);
  const port = runtime.address().port;
  if (nativeOffline) await new Promise(resolve => runtime.close(resolve));
  if (backendOffline) { await backend.close(); backend = null; }
  const authFile = join(root, 'auth.json'), configPath = join(root, 'node.json');
  writeFileSync(authFile, JSON.stringify({ password: 'fixture-only' }), { mode: 0o600 });
  writeFileSync(configPath, JSON.stringify({ identityVersion: 2, nodeId: 'node', stateDirectory: state, backend: { url: origin, token }, bindings: [{
    id: 'configured-binding', agentId: 'agent', mode: 'interactive', harness: 'opencode-v2', reserved: true, authFile,
    url: `http://127.0.0.1:${port}`, identity: { sessionId, projectId: session.projectID, directory: root, createdAt: session.time.created },
  }] }), { mode: 0o600 });
  child = spawn(process.execPath, [resolve('src/node-cli.mjs'), '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { diagnostics += chunk; });
  const waitFor = async (label, predicate) => {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      if (predicate()) return;
      await delay(30);
    }
    assert.fail(`${label}: ${diagnostics}`);
  };
  await waitFor('Daemon startup', () => diagnostics.includes('"state":"running"'));
  const db = new DatabaseSync(join(state, 'node.sqlite'), { readOnly: true });
  t.after(() => db.close());
  return { sessionId, waitFor, child, diagnostics: () => diagnostics, infoCalls: () => infoCalls, registrationCalls: () => registrationCalls,
    startNative: () => listen(port), startBackend: async () => { backend = await startBackend({ database, port: backendPort }); },
    agent: () => backend.store.get('agent', 'agent', false),
    index: () => Object.keys(JSON.parse(readFileSync(join(state, 'worker-index.json'), 'utf8')).sessions),
    health: () => JSON.parse(db.prepare("SELECT value FROM settings WHERE key='runtime-health:agent'").get()?.value ?? 'null') };
}

test('static binding loads with the pinned backend offline and registers when the backend returns', { timeout: 20_000 }, async t => {
  const f = await configuredBindingDaemon(t, { backendOffline: true });
  assert.match(f.diagnostics(), /"bindings":1/);
  assert.deepEqual(f.index(), [f.sessionId]);
  await f.startBackend();
  await f.waitFor('Configured binding registration and advertisement', () => f.agent()?.availability === 'available');
  assert.equal(f.agent().conversationId, f.sessionId);
  assert.equal(f.infoCalls(), 1, 'Registering a loaded binding should not reload OpenCode');
  assert.equal(f.child.exitCode, null);
});

test('deferred configured binding records an incompatible OpenCode version as terminal', { timeout: 20_000 }, async t => {
  const f = await configuredBindingDaemon(t, { nativeOffline: true, nativeVersion: '1.9.0' });
  assert.match(f.diagnostics(), /"bindings":0/);
  assert.equal(f.health(), null);
  await f.startNative();
  await f.waitFor('Terminal configured binding diagnostic', () => f.diagnostics().includes('"code":"unsupported_native_version","agentId":"agent","terminal":true'));
  const { at, ...status } = f.health();
  assert.deepEqual(status, { state: 'blocked', reason: 'unsupported_native_version', terminal: true });
  assert.ok(Number.isFinite(Date.parse(at)));
  await delay(5_500);
  assert.equal(f.infoCalls(), 1, 'Terminal bindings are not retried');
  assert.deepEqual(f.index(), []);
  assert.equal(f.agent(), null);
  assert.equal(f.child.exitCode, null);
});

test('HTTP 408 and 429 defer native loading and backend registration without blocking the binding permanently', { timeout: 35_000 }, async t => {
  const f = await configuredBindingDaemon(t, { nativeStatuses: [408, 429], registrationStatuses: [408, 429], waitMs: 30_000 });
  assert.match(f.diagnostics(), /"bindings":0/);
  const recovery = '"state":"bindings_recovered","bindings":1';
  await f.waitFor('Configured binding registered and advertised after transient HTTP responses', () =>
    f.agent()?.availability === 'available' && f.diagnostics().includes(recovery));
  assert.equal(f.infoCalls(), 3, 'Start-up and deferred native requests must both retry');
  assert.equal(f.registrationCalls(), 3, 'Registration retries without reloading OpenCode');
  assert.deepEqual(f.index(), [f.sessionId]);
  assert.equal(f.health(), null);
  assert.doesNotMatch(f.diagnostics(), /"terminal":true/);
  assert.equal(f.diagnostics().split(recovery).length - 1, 1);
});

test('registration-only recovery logs once when the configured binding was already loaded at startup', { timeout: 20_000 }, async t => {
  const f = await configuredBindingDaemon(t, { registrationStatuses: [429] });
  assert.match(f.diagnostics(), /"bindings":1/);
  assert.deepEqual(f.index(), [f.sessionId]);
  const recovery = '"state":"bindings_recovered","bindings":1';
  await f.waitFor('Configured binding registered after startup rate limiting', () =>
    f.agent()?.availability === 'available' && f.diagnostics().includes(recovery));
  assert.equal(f.infoCalls(), 1);
  assert.equal(f.registrationCalls(), 2);
  assert.equal(f.health(), null);
  assert.equal(f.diagnostics().split(recovery).length - 1, 1);
});

test('a static binding loaded offline is fenced when backend verification finds a different directory', { timeout: 20_000 }, async t => {
  const f = await configuredBindingDaemon(t, { backendOffline: true, wrongDirectory: true });
  assert.match(f.diagnostics(), /"bindings":1/);
  assert.deepEqual(f.index(), [f.sessionId]);
  await f.startBackend();
  const diagnostic = '"code":"agent_directory_changed","agentId":"agent","terminal":true';
  await f.waitFor('Registration mismatch fences the local binding', () => f.health()?.terminal && f.index().length === 0 && f.diagnostics().includes(diagnostic));
  assert.equal(f.health().reason, 'agent_directory_changed');
  assert.notEqual(f.agent().availability, 'available');
});
