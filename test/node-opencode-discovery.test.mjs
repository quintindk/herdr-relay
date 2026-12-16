import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startBackend } from '../src/backend-service.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { NativeReceivers } from '../src/native-receivers.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { NodeStreamClient } from '../src/node-stream-client.mjs';
import { createLocalOpenCodeBindings, discoverLocalOpenCode } from '../src/node-opencode-discovery.mjs';
import { nativeConnection } from '../src/native-enrol.mjs';
import { writePrivateJson } from '../src/private-files.mjs';
import { digest } from '../src/protocol.mjs';
import { processGroupMembers } from '../src/process-identity.mjs';

const version = '2.1.0';

function fixture(t, journalOptions = { nodeId: 'node', instanceId: 'fixture' }) {
  const root = mkdtempSync('/tmp/opencode/relay-discovery-');
  const journal = new NodeJournal(join(root, 'node.sqlite'), journalOptions);
  const receivers = new NativeReceivers(journal);
  const entry = { id: 'binding', agentId: 'agent', identity: { sessionId: 'ses_fixture', projectId: 'project', directory: root, createdAt: 1 },
    harness: 'opencode-v2', reserved: true, mode: 'interactive', receiverGeneration: 1,
    authFile: join(root, 'auth.json'), serviceRegistration: join(root, 'service.json') };
  const session = { id: entry.identity.sessionId, projectID: 'project', location: { directory: root }, time: { created: 1 } };
  const cleanup = [];
  t.after(async () => {
    try { for (const fn of cleanup) await fn(); }
    finally { journal.close(); rmSync(root, { recursive: true, force: true }); }
  });
  return { root, journal, receivers, entry, session, cleanup };
}

async function serve(t, password, sessions) {
  sessions = [sessions].flat();
  const streams = new Set(), prompts = [];
  let probes = 0, healthy = true, redirect;
  const server = createServer(async (req, res) => {
    const json = (body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`) return json({}, 401);
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/info') {
      probes++;
      if (redirect) return res.writeHead(302, { Location: redirect }).end();
      return json({ version, pid: process.pid }, healthy ? 200 : 503);
    }
    if (url.pathname === '/api/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': connected\n\n');
      streams.add(res); res.on('close', () => streams.delete(res)); return;
    }
    if (url.pathname === '/api/session/active') return json({ data: {} });
    if (url.pathname === '/api/session') return json({ data: sessions, cursor: {} });
    const [, , , sessionId, action] = url.pathname.split('/');
    const session = sessions.find(item => item.id === sessionId);
    if (session && !action) return json({ data: session });
    if (session && action === 'prompt') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (rejectPrompt) return json({}, 401);
      prompts.push(input.id);
      if (loseReply) return res.destroy();
      return json({ data: { id: input.id } });
    }
    return json({}, 404);
  });
  let rejectPrompt = false, loseReply = false;
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  t.after(stop);
  return { url, password, streams, prompts, stop, probes: () => probes, setHealthy: value => { healthy = value; }, setRedirect: url => { redirect = url; },
    reject: () => { rejectPrompt = true; }, loseReply: () => { loseReply = true; },
    register: file => writePrivateJson(file, { id: 'fixture', version, pid: process.pid, url, password }),
    emit: event => { for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`); } };
}

async function until(predicate, message) {
  for (let i = 0; i < 250; i++) {
    const result = predicate();
    if (result) return result;
    await delay(20);
  }
  assert.fail(message);
}

async function startDaemon(f, config) {
  const path = join(f.root, 'node.json');
  writePrivateJson(path, config);
  const daemon = spawn(process.execPath, ['src/node-cli.mjs', '--config', path], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  daemon.stdout.on('data', chunk => { output += chunk; });
  daemon.stderr.resume();
  const exited = once(daemon, 'exit');
  const stop = async () => { daemon.kill('SIGTERM'); await exited; };
  f.cleanup.unshift(stop);
  await until(() => output.includes('"state":"running"') || daemon.exitCode !== null, 'daemon must start');
  assert.match(output, /"bindings":1/);
  return stop;
}

test('daemon startup rediscovers the attached session on a new port/password without changing the receiver or worker index', async t => {
  const backend = await startBackend({ database: ':memory:', ageOutIntervalMs: 0 });
  t.after(() => backend.close());
  const owner = backend.store.authenticate(backend.store.bootstrap().token);
  const bundle = bootstrapNode(backend.store, owner, { key: 'join', id: 'node', name: 'Node', mode: 'localUser' });
  const f = fixture(t, { nodeId: 'node', instanceId: backend.store.instance });
  const command = (key, action, payload) => backend.store.command(owner, { key, action, payload });
  const agentId = f.entry.agentId, directory = f.root;
  f.receivers.enrol({ id: agentId, name: 'Agent', directory, transport: 'tools' });
  command('enrol', 'agent.enrol', { id: agentId, name: 'Agent', nodeId: 'node', directory });
  const old = await serve(t, 'old', f.session), current = await serve(t, 'current', f.session);
  current.register(f.entry.serviceRegistration);
  writePrivateJson(f.entry.authFile, { password: old.password });
  const attach = f.receivers.prepare({ ...f.entry, url: old.url, key: 'attach', expectedGeneration: 0 });
  f.receivers.confirm(attach, backend.store.command(owner, attach.command));
  const before = f.receivers.receiver(agentId);
  await old.stop();
  await startDaemon(f, { nodeId: 'node', stateDirectory: f.root, identityVersion: 2, bindings: [],
    backend: { url: backend.origin, token: bundle.nodeToken } });
  assert.deepEqual(f.receivers.receiver(agentId), before);
  const updated = f.receivers.resolve(agentId);
  assert.equal(updated.url, current.url);
  assert.notEqual(updated.authFile, f.entry.authFile);
  assert.equal(statSync(updated.authFile).mode & 0o777, 0o600);
  assert.ok(JSON.parse(readFileSync(updated.authFile)).password === current.password);
  assert.ok(JSON.parse(readFileSync(f.entry.authFile)).password === old.password);
  const index = JSON.parse(readFileSync(join(f.root, 'worker-index.json')));
  assert.ok(existsSync(index.sessions[f.session.id]));
  assert.equal(JSON.parse(readFileSync(index.sessions[f.session.id])).bindingId, before.bindingId);
});

test('a dead owned serve process restarts with unsettled work and observes the original prompt without replay', { skip: process.platform !== 'linux' }, async t => {
  const backend = await startBackend({ database: ':memory:', ageOutIntervalMs: 0 });
  const owner = backend.store.authenticate(backend.store.bootstrap().token);
  const bundle = bootstrapNode(backend.store, owner, { key: 'join', id: 'node', name: 'Node', mode: 'localUser' });
  const f = fixture(t, { nodeId: 'node', instanceId: backend.store.instance });
  t.after(() => backend.close());
  const executable = join(f.root, 'serve-fixture');
  const promptLog = join(f.root, 'prompt-log');
  writeFileSync(executable, `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const stored = join(process.env.HOME, 'session.json');
const promptLog = ${JSON.stringify(promptLog)};
const resumed = existsSync(stored);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const server = createServer(async (req, res) => {
  const send = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  const url = new URL(req.url, 'http://localhost');
  const [, , group, id, action] = url.pathname.split('/');
  if (group === 'info') return send({ version: '2.1.0', pid: process.pid });
  if (id === 'active') return send({ data: {} });
  if (action === 'inbox') return send({ data: [] });
  if (action === 'message') {
    const messages = existsSync(promptLog) ? readFileSync(promptLog, 'utf8').trim().split('\\n').map(line => JSON.parse(line)) : [];
    if (resumed && messages.length) messages.push({ type: 'idle', id: 'msg_terminal', outcome: 'succeeded' });
    if (url.searchParams.get('order') === 'desc') messages.reverse();
    return send({ data: messages, cursor: {} });
  }
  if (req.method === 'POST') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (action === 'prompt') {
      appendFileSync(promptLog, JSON.stringify({ type: 'user', id: input.id, text: input.text }) + '\\n');
      return send({ id: input.id });
    }
    const session = { id: input.id, projectID: 'fixture', location: input.location, time: { created: 1 } };
    writeFileSync(stored, JSON.stringify(session));
    return send({ data: session });
  }
  if (id && existsSync(stored)) return send({ data: read(stored) });
  send({ _tag: 'SessionNotFoundError' }, 404);
});
server.listen(0, '127.0.0.1', () => {
  console.log('http://127.0.0.1:' + server.address().port);
  console.log('server password fixture');
});
`, { mode: 0o700 });
  const descriptorPath = join(f.root, 'managed', digest(f.entry.id), 'runtime', 'runtime.json');
  const descriptor = () => existsSync(descriptorPath) && JSON.parse(readFileSync(descriptorPath));
  const killRuntime = ({ pid, start, request }) => {
    if (request.executable === executable && processGroupMembers(pid).some(member => member.pid === pid && member.start === start)) process.kill(-pid, 'SIGKILL');
  };
  f.cleanup.push(() => { const runtime = descriptor(); if (runtime?.pid) killRuntime(runtime); });
  await startDaemon(f, { nodeId: 'node', stateDirectory: f.root, identityVersion: 2,
    backend: { url: backend.origin, token: bundle.nodeToken }, bindings: [{ id: f.entry.id, agentId: f.entry.agentId,
      harness: 'opencode-v2-owned', mode: 'headless', directory: f.root, executable, config: {}, reserved: true, resume: true }] });
  backend.store.command(owner, { key: 'task', action: 'task.create', payload: { id: 'task', title: 'Inspect the fixture' } });
  backend.store.command(owner, { key: 'work', action: 'execution.request', payload: { id: 'work', taskId: 'task', taskRevision: 1,
    targetAgentId: f.entry.agentId, instructions: 'Inspect the fixture.' } });
  await until(() => existsSync(promptLog), 'the first process must receive the prompt');
  const work = f.journal.work('work');
  assert.ok(work.invocation);
  assert.notEqual(work.observation?.state, 'finished');
  const before = descriptor();
  killRuntime(before);
  const finished = await until(() => {
    const observed = f.journal.work('work');
    return observed?.observation?.state === 'finished' && observed;
  }, 'a restarted process must supply terminal evidence');
  assert.equal(descriptor().generation, before.generation + 1);
  assert.deepEqual(finished.invocation, work.invocation);
  assert.equal(finished.observation.messageId, 'msg_terminal');
  assert.equal(readFileSync(promptLog, 'utf8').trim().split('\n').length, 1);
  assert.equal(f.receivers.get(`runtime-health:${f.entry.agentId}`).invocationReplayed, false);
});

test('live availability and SSE recover together, coalescing discovery and moving the stream route', async t => {
  const f = fixture(t);
  const old = await serve(t, 'old', f.session), current = await serve(t, 'new', f.session);
  const entry = { ...f.entry, url: old.url, headlessSetupId: 'setup' };
  f.receivers.put('headless-op:setup', { binding: entry, phase: 'ready' });
  writePrivateJson(entry.authFile, { password: old.password });
  current.register(entry.serviceRegistration);
  const binding = await createLocalOpenCodeBindings(f.receivers)(entry), before = binding.streamEndpointKey;
  const batches = [], bindings = new Map([[entry.agentId, binding]]);
  const stream = new NodeStreamClient({ nodeId: 'node', backend: { url: 'http://127.0.0.1:12345', token: 'fixture' },
    api: async (_method, _path, body) => batches.push(body), request: async () => new Response(null, { status: 503 }),
    bindings, isAgentRemote: () => true, retryMinMs: 10, retryMaxMs: 20 });
  t.after(() => stream.close());
  stream.syncBindings();
  await until(() => old.streams.size === 1, 'subscribe to the old endpoint');
  await old.stop();
  await until(() => current.streams.size === 1, 'SSE must discover and subscribe to the new endpoint on its own');
  const event = { type: 'session.idle', data: { sessionID: f.session.id } };
  current.emit(event);
  assert.deepEqual(await Promise.all([binding.native.availability(), binding.native.availability()]), ['available', 'available']);
  await until(() => batches.flatMap(batch => batch.events).some(item => item.type === event.type), 'events from new endpoint arrive');
  const forwarded = batches.flatMap(batch => batch.events).map(item => item.type);
  assert.equal(forwarded.at(-1), 'session.idle');
  assert.ok(forwarded.slice(0, -1).length && forwarded.slice(0, -1).every(type => type === 'relay.stream.reset'));
  assert.notEqual(binding.streamEndpointKey, before);
  const saved = f.receivers.get('headless-op:setup');
  assert.deepEqual(saved, { binding: { ...entry, url: current.url, authFile: saved.binding.authFile }, phase: 'ready' });
  assert.notEqual(saved.binding.authFile, entry.authFile);
});

test('401 on prompt is recovered once, but a lost response never replays an accepted prompt', async t => {
  const f = fixture(t);
  const original = await serve(t, 'original', f.session);
  const replacement = await serve(t, 'replacement', f.session);
  const afterLoss = await serve(t, 'after-loss', f.session);
  const entry = { ...f.entry, url: original.url };
  writePrivateJson(entry.authFile, { password: original.password });
  const load = createLocalOpenCodeBindings(f.receivers);
  const binding = await load(entry);
  original.reject(); replacement.register(entry.serviceRegistration);
  await binding.native.send({ messageId: 'msg_accepted', prompt: 'Check the fixture' });
  assert.deepEqual(original.prompts, []);
  assert.deepEqual(replacement.prompts, ['msg_accepted']);
  assert.ok(f.receivers.get(`binding-endpoint:${entry.id}`)?.url === replacement.url);
  const reopened = await load(entry);
  assert.equal(await reopened.native.availability(), 'available');
  replacement.loseReply(); afterLoss.register(entry.serviceRegistration);
  await assert.rejects(binding.native.send({ messageId: 'msg_uncertain', prompt: 'Observe, do not replay' }), /fetch failed/);
  assert.deepEqual(replacement.prompts, ['msg_accepted', 'msg_uncertain']);
  assert.deepEqual(afterLoss.prompts, []);
  assert.equal(await binding.native.availability(), 'available');
});

test('multiple registrations prefer the exact session, skip non-loopback, and throttle failed refreshes', async t => {
  const f = fixture(t);
  const wrong = await serve(t, 'wrong', { ...f.session, id: 'ses_other' });
  const right = await serve(t, 'right', f.session);
  const wrongFile = join(f.root, 'wrong.json'), remoteFile = join(f.root, 'remote.json');
  const endpoint = server => ({ url: server.url, auth: { type: 'basic', username: 'opencode', password: server.password } });
  const registry = new Map([[wrongFile, endpoint(wrong)], [f.entry.serviceRegistration, endpoint(right)],
    [remoteFile, endpoint({ url: 'http://192.0.2.1', password: 'fixture' })]]);
  let lookups = 0, clock = 0;
  const dependencies = { discover: async ({ file }) => { lookups++; return registry.get(file); }, now: () => clock };
  assert.equal((await discoverLocalOpenCode(f.entry, [wrongFile, remoteFile], dependencies)).url, right.url);
  const entry = { ...f.entry, url: right.url };
  writePrivateJson(entry.authFile, { password: right.password });
  const binding = await createLocalOpenCodeBindings(f.receivers, [], dependencies)(entry);
  await right.stop(); registry.clear(); lookups = 0;
  const first = await Promise.allSettled(Array.from({ length: 10 }, () => binding.native.availability()));
  assert.ok(first.every(result => result.status === 'rejected'));
  assert.equal(lookups, 2);
  await assert.rejects(binding.native.availability());
  assert.equal(lookups, 2);
  clock += 2001;
  await assert.rejects(binding.native.availability());
  assert.equal(lookups, 4);
});

test('production discovery uses a single local registration snapshot and never follows redirects', async t => {
  const f = fixture(t);
  const origin = await serve(t, 'original', f.session), redirectTarget = await serve(t, 'redirect-target', f.session);
  const file = f.entry.serviceRegistration, dependencies = { registrationPath: file };
  origin.register(file);
  assert.equal((await discoverLocalOpenCode(f.entry, [], dependencies)).url, origin.url);
  assert.equal(origin.probes(), 1, 'no hidden SDK probe may precede the Relay probe');
  writePrivateJson(file, { url: origin.url.replace('127.0.0.1', '0.0.0.0'), pid: process.pid, version, password: origin.password });
  await assert.rejects(nativeConnection({ serviceRegistration: file }), { code: 'invalid_binding' });
  assert.equal(await discoverLocalOpenCode(f.entry, [], dependencies), undefined);
  assert.equal(origin.probes(), 1, 'non-loopback registration must not reach the server');
  origin.register(file);
  // A same-origin redirect would normally retain Authorization. Confirm no
  // redirect is followed at all, even if the redirected request stays local.
  origin.setRedirect(`${origin.url}/api/info?redirected`);
  await assert.rejects(nativeConnection({ serviceRegistration: file }));
  assert.equal(origin.probes(), 2);
  origin.setRedirect(`${redirectTarget.url}/api/info`);
  assert.equal(await discoverLocalOpenCode(f.entry, [], dependencies), undefined);
  assert.equal(origin.probes(), 3);
  assert.equal(redirectTarget.probes(), 0);
});

test('refresh creates its own private auth file without changing a shared legacy credential', async t => {
  const f = fixture(t);
  const old = await serve(t, 'legacy', f.session), fresh = await serve(t, 'fresh', f.session);
  const otherSession = { ...f.session, id: 'ses_other' };
  const unrelated = await serve(t, 'legacy', otherSession);
  const original = { ...f.entry, url: old.url };
  const other = { ...f.entry, id: 'other', agentId: 'other', url: unrelated.url, identity: { ...f.entry.identity, sessionId: otherSession.id } };
  for (const entry of [original, other]) f.receivers.put(`native-binding:${entry.id}`, entry);
  writePrivateJson(original.authFile, { password: old.password });
  const legacyBytes = readFileSync(original.authFile);
  await old.stop(); fresh.register(original.serviceRegistration);
  const load = createLocalOpenCodeBindings(f.receivers, [], { registrationPath: original.serviceRegistration });
  const binding = await load(original);
  assert.equal(await binding.native.availability(), 'available');
  const saved = f.receivers.get(`native-binding:${original.id}`);
  assert.equal(saved.url, fresh.url);
  assert.notEqual(saved.authFile, original.authFile);
  assert.equal(statSync(saved.authFile).mode & 0o777, 0o600);
  assert.ok(JSON.parse(readFileSync(saved.authFile)).password === fresh.password);
  assert.ok(readFileSync(original.authFile).equals(legacyBytes));
  assert.deepEqual(f.receivers.get(`native-binding:${other.id}`), other);
  assert.equal(await (await load(other)).native.availability(), 'available');
});

test('all bindings share one registration probe and cooldown but verify their own sessions', async t => {
  const f = fixture(t), sessions = Array.from({ length: 8 }, (_, i) => ({ ...f.session, id: `ses_${i}` }));
  const old = await serve(t, 'old', sessions), fresh = await serve(t, 'fresh', sessions.slice(0, -1));
  const entries = sessions.map(session => ({ ...f.entry, id: session.id, agentId: session.id, url: old.url,
    identity: { ...f.entry.identity, sessionId: session.id } }));
  writePrivateJson(f.entry.authFile, { password: old.password });
  for (const entry of entries) f.receivers.put(`native-binding:${entry.id}`, entry);
  let clock = 0;
  const load = createLocalOpenCodeBindings(f.receivers, [], { now: () => clock, registrationPath: f.entry.serviceRegistration });
  const bindings = await Promise.all(entries.map(load));
  const tryAll = () => Promise.allSettled(bindings.map(binding => binding.native.availability()));
  await old.stop(); fresh.register(f.entry.serviceRegistration);
  fresh.setHealthy(false);
  assert.ok((await tryAll()).every(result => result.status === 'rejected'));
  assert.equal(fresh.probes(), 1);
  assert.ok((await tryAll()).every(result => result.status === 'rejected'));
  assert.equal(fresh.probes(), 1);
  fresh.setHealthy(true); clock += 2001;
  const results = await tryAll();
  assert.equal(fresh.probes(), 2);
  assert.ok(results.slice(0, -1).every(result => result.status === 'fulfilled' && result.value === 'available'));
  assert.equal(results.at(-1).status, 'rejected');
  const saved = entry => f.receivers.get(`native-binding:${entry.id}`);
  assert.ok(entries.slice(0, -1).every(entry => saved(entry).url === fresh.url && saved(entry).authFile !== entry.authFile));
  assert.deepEqual(saved(entries.at(-1)), entries.at(-1), 'no session match, no endpoint swap');
});
