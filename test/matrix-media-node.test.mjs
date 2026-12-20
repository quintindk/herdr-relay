import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, on, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { call } from '../src/client.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { extractSavedMediaPaths, NodeMatrixMediaStaging, readContainedMediaFile, resolveGeneratedMedia, resolveGeneratedMediaFile } from '../src/node-matrix-media.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { NodeStreamClient } from '../src/node-stream-client.mjs';
import { ROUTE_CANCELLED } from '../src/node-stream.mjs';
import { RelayError } from '../src/protocol.mjs';
import { openCodeMediaFetcher } from '../packages/opencode-relay/native.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0yQAAAAASUVORK5CYII=', 'base64');
const mp4 = Buffer.from('00000018667479706d7034320000000069736f6d6d703432', 'hex');
const webp = Buffer.from('524946461600000057454250565038580a00000000000000100000120000', 'hex');
const serverName = 'matrix.test';
const mxid = id => `@${id}:${serverName}`;
const room = id => `!${id}:${serverName}`;
const agentId = 'lisa', sessionId = 'ses_lisa', nodeId = 'node';
const asToken = 'fixture-appservice', hsToken = 'fixture-homeserver', ingressKey = 'fixture-ingress';
const ownerMxid = mxid('owner'), threadRoot = '$thread', group = room('group');
const relation = { rel_type: 'm.thread', event_id: threadRoot, is_falling_back: true, 'm.in_reply_to': { event_id: threadRoot } };
const path = '/agent/matrix-send-media';
const permissions = file => statSync(file).mode & 0o777;
const forbidden = { status: 403, code: 'forbidden' };

async function until(predicate, description = 'fixture condition') {
  const end = performance.now() + 4000;
  do {
    const result = predicate();
    if (result) return result;
    await delay(5);
  } while (performance.now() < end);
  assert.fail(`Timed out: ${description}`);
}

async function fixture(t, { inlineLimitBytes, legacy = false } = {}) {
  // Keep the workspace outside the allowed scratch tree to exercise prefix collisions.
  const root = mkdtempSync(join(tmpdir(), 'relay-media-node-'));
  const scratch = mkdtempSync('/tmp/opencode/relay-media-node-');
  const directory = join(root, 'app'), staging = join(scratch, 'staging'), socketPath = join(scratch, 'node.sock');
  mkdirSync(directory);
  const control = {}, sent = [], uploads = [], remote = new Map(), binary = [], prompts = [], outbound = [], subscriptions = [];
  const hs = createServer(async (req, res) => {
    const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    try {
      assert.equal(req.headers.authorization, `Bearer ${asToken}`);
      const url = new URL(req.url, 'http://fixture');
      const usr = url.searchParams.get('user_id');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (url.pathname === '/_matrix/media/v3/upload') {
        uploads.push({ bytes, name: url.searchParams.get('filename'), mime: req.headers['content-type'] });
        if (control.upload) await control.upload();
        if (control.failUpload) return json({ errcode: 'M_UNKNOWN' }, 502);
        return json({ content_uri: `mxc://${serverName}/uploaded${uploads.length}` });
      }
      if (url.pathname.startsWith('/_matrix/client/v1/media/download/')) {
        const content = remote.get(url.pathname.split('/').at(-1));
        return content ? res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(content) : json({}, 404);
      }
      const route = url.pathname.replace('/_matrix/client/v3', '');
      const body = bytes.length ? JSON.parse(bytes.toString()) : null;
      if (route === '/register') return json({ user_id: mxid(body.username) });
      if (route === '/createRoom') return json({ room_id: room(usr.slice(1).split(':')[0]) });
      if (route.startsWith('/join/')) return json({ room_id: decodeURIComponent(route.slice(6)) });
      if (route.endsWith('/joined_members')) {
        const id = decodeURIComponent(route.split('/')[2]);
        return json({ joined: Object.fromEntries((id === control.unjoined ? [ownerMxid] : [ownerMxid, usr]).map(user => [user, {}])) });
      }
      if (route.endsWith('/messages')) return json({ chunk: [] });
      if (route.includes('/send/m.room.message/')) {
        sent.push({ content: body, roomId: decodeURIComponent(route.split('/')[2]) });
        return json({ event_id: `$sent${sent.length}` });
      }
      return json({});
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  }).listen(0, '127.0.0.1');
  let node, backend, streamClient, journal;
  t.after(async () => {
    await streamClient?.close();
    await node?.close();
    await backend?.close();
    journal?.close();
    await new Promise(resolve => { hs.close(resolve); hs.closeAllConnections(); });
    rmSync(scratch, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  await once(hs, 'listening');
  backend = await startBackend({ database: ':memory:', ingressKeys: [ingressKey], ageOutIntervalMs: 0,
    matrixConfig: { enabled: true, serverName, asToken, hsToken, ownerMxid, appservicePort: 0,
      homeserverUrl: `http://127.0.0.1:${hs.address().port}`, media: { maxInboundBytes: 1024, maxOutboundBytes: 1024, stagingTtlMs: 10_000 } } });
  const { store, matrixGateway: gateway, streamHub } = backend, owner = { type: 'user', id: 'owner' };
  const { nodeToken } = bootstrapNode(store, owner, { key: 'join', id: nodeId, name: 'Node', mode: 'roots', roots: [root] });
  for (const id of [agentId, 'bart', 'headless']) store.command(owner, { key: `enrol-${id}`, action: 'agent.enrol',
    payload: { id, nodeId, name: id, directory, remote: true } });
  const attach = (bindingId, conversationId) => store.command(owner, { key: `attach-${bindingId}`, action: 'agent.attach',
    payload: { id: agentId, expectedBindingRevision: store.get('agent', agentId).bindingRevision, directory, bindingId, conversationId } });
  attach('bound', sessionId);
  store.save('agent', { ...store.get('agent', 'headless'), mode: 'headless', headlessSetupId: 'setup', bindingId: 'headless-binding', conversationId: 'ses_headless' });
  store.save('headless_setup', { id: 'setup', agentId: 'headless', nodeId, state: 'ready', bindingId: 'headless-binding', sessionId: 'ses_headless',
    grantId: 'grant', grantRevision: 1, revision: 1 });
  store.save('headless_grant', { id: 'grant', state: 'active', revision: 1, permissions: { mcp: false, shell: false } });
  const connection = { url: backend.origin, token: nodeToken, ingressKey, cloudflareAccess: { clientId: 'fixture-id', clientSecret: 'fixture-secret' },
    fetch: async (target, options) => {
      if (target.pathname.startsWith('/v1/matrix/media/')) {
        assert.equal(options.headers.Authorization, `Bearer ${nodeToken}`);
        assert.equal(options.headers['CF-Access-Client-Id'], 'fixture-id');
        assert.equal(options.headers['CF-Access-Client-Secret'], 'fixture-secret');
        assert.ok(Object.entries(options.headers).filter(([key]) => key.startsWith('X-Relay-')).every(([, value]) => /^[\x20-\x7e]*$/.test(value)));
        binary.push({ target, options });
        if (control.binary) {
          const result = await control.binary(target, options);
          if (result) return result;
        }
      }
      return fetch(target, options);
    } };
  const api = nativeBackendClient(connection);
  const worker = { agentId, sessionId, socketPath, token: 'fixture-worker', bindingId: 'bound', bindingRevision: 1 };
  const headless = { agentId: 'headless', sessionId: 'ses_headless', socketPath, token: 'fixture-headless', headlessSetupId: 'setup', mode: 'headless' };
  journal = new NodeJournal(join(root, 'node.sqlite'), { nodeId, instanceId: store.instance });
  const setReceiver = (bindingId, generation = worker.bindingRevision) => journal.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)')
    .run(`receiver:${agentId}`, JSON.stringify({ state: 'active', bindingId, generation }));
  setReceiver(worker.bindingId);
  const client = {
    event: { async *subscribe({ signal, types }) {
      assert.ok(types.includes('experimental.job.updated'));
      assert.ok(types.includes('session.synthetic'));
      const stream = new EventEmitter(); subscriptions.push(stream);
      for await (const [event] of on(stream, 'event', { signal })) yield event;
    } },
    experimental: {
      media: { get: async ({ hash }) => { assert.equal(hash, 'a'.repeat(64)); return { data: new Uint8Array(png) }; } },
      blob: { content: async ({ blobID }) => { assert.equal(blobID, 'blob_1'); return new Response(mp4); } },
    },
    [legacy ? 'message' : 'session']: { [legacy ? 'create' : 'prompt']: async input => {
      prompts.push(input);
      return control.prompt ? control.prompt(input) : { id: input.id };
    } },
  };
  const bindings = new Map([[agentId, { id: worker.bindingId, agentId, directory, receiverGeneration: worker.bindingRevision, identity: { sessionId, directory },
    native: { client, availability: async () => 'available' } }], [headless.agentId, { id: 'headless-binding', agentId: headless.agentId,
    headlessSetupId: headless.headlessSetupId, directory, identity: { sessionId: headless.sessionId, directory } }]]);
  const saveWork = (id, state = 'observing') => {
    const execution = { id, state: state === 'settled' ? 'completed' : 'accepted', runId: `run_${id}`, targetAgentId: headless.agentId,
      targetNodeId: nodeId, targetConversationId: headless.sessionId, bindingId: 'headless-binding', revision: 1 };
    store.save('execution', execution);
    return journal.save({ id, state, bindingId: 'headless-binding', nativeConversationId: headless.sessionId, execution, invocation: { messageId: id } });
  };
  streamHub.onOutbound(batch => outbound.push(...batch.events));
  let backendConnections = 0;
  streamClient = new NodeStreamClient({ nodeId, backend: connection, bindings, journal, isAgentRemote: id => store.get('agent', id, false)?.remote === true,
    request: (...args) => { backendConnections++; return fetch(...args); },
    retryMinMs: 10, retryMaxMs: 50, mediaStaging: { directory: staging }, inlineLimitBytes });
  streamClient.syncBindings();
  node = await startNodeService({ journal, socketPath, workers: [worker, headless], api, backend: connection, resolveActiveBinding: id => bindings.get(id),
    getActiveMatrixRoute: (...args) => streamClient.getActiveMatrixRoute(...args) });
  await gateway.ready;
  await until(() => streamHub.isNodeConnected(nodeId) && subscriptions.length === 1 &&
    [agentId, 'bart', 'headless'].every(id => sent.some(item => item.roomId === room(id))), 'streams and DM greetings');
  let sequence = 0;
  const txn = (...events) => fetch(`${gateway.url}/transactions/node${++sequence}`, { method: 'PUT', headers: { Authorization: `Bearer ${hsToken}` },
    body: JSON.stringify({ events: events.map(event => ({ event_id: `$input${++sequence}`, sender: ownerMxid, ...event })) }) }).then(response => assert.equal(response.status, 200));
  const joinGroup = (target = group) => txn(...[agentId, 'bart'].map(id => ({ type: 'm.room.member', room_id: target, state_key: mxid(id), content: { membership: 'invite' } })));
  const input = (content, roomId = room(agentId)) => txn({ type: 'm.room.message', room_id: roomId, content });
  const active = (assistantMessageId = 'msg_reply') => streamClient.getActiveMatrixRoute(agentId, sessionId, assistantMessageId);
  return { root, directory, scratch, staging, worker, headless, connection, control, journal, setReceiver, saveWork, store, attach, binary,
    backendConnections: () => backendConnections,
    sent, uploads, remote, prompts, outbound, subscriptions, streamHub, joinGroup, input, active,
    emit: (type, data) => subscriptions.at(-1).emit('event', { type, data: { sessionID: sessionId, ...data } }),
    invoke: (body, workerConnection = worker, options) => call(workerConnection, 'POST', path, body, options) };
}

const attachment = (key, msgtype, name, body = name) => ({ msgtype, filename: name, body, url: `mxc://${serverName}/${key}` });
const confirmTurn = (f, prompt, assistantMessageID = 'msg_reply', { delivered = true } = {}) => {
  if (delivered) f.emit('session.inbox.delivered', { inboxID: prompt.id });
  // OpenCode 2.5.1 step events carry the assistant ID but not the prompt ID.
  f.emit('session.step.started', { assistantMessageID, ...(!delivered ? { userMessageID: prompt.id } : {}) });
};
const startMatrixTurn = async (f, assistantMessageID) => {
  const count = f.prompts.length;
  await f.joinGroup();
  await f.input({ msgtype: 'm.text', body: 'Hello @lisa', 'm.relates_to': relation }, group);
  await until(() => f.prompts.length > count, 'queued Matrix prompt');
  confirmTurn(f, f.prompts[count], assistantMessageID);
  const route = await until(() => f.active(assistantMessageID), 'active Matrix room and thread');
  assert.equal(route.roomId, group);
  assert.equal(route.threadRoot, threadRoot);
};

test('Matrix PNG and MP4 traverse the backend and node into OpenCode native attachments with private local paths', async t => {
  const f = await fixture(t);
  f.remote.set('image', png); f.remote.set('video', mp4);
  await f.input(attachment('image', 'm.image', 'Café 📷.png', 'Check this photo'));
  await f.input(attachment('video', 'm.video', 'clip.mp4', 'And this clip'));
  await until(() => f.prompts.length === 2, 'native prompt payloads');
  for (const [index, bytes, name, mime, caption] of [[0, png, 'Café 📷.png', 'image/png', 'Check this photo'], [1, mp4, 'clip.mp4', 'video/mp4', 'And this clip']]) {
    const { text, files } = f.prompts[index], [{ uri }] = files;
    const localPath = fileURLToPath(uri);
    assert.deepEqual(files, [{ uri, source: { type: 'uri', uri }, name }]);
    assert.equal(text, `${caption}\n\nMatrix attachments:\n- ${name} (${mime}, ${bytes.length} bytes): ${localPath}`);
    assert.deepEqual(readFileSync(localPath), bytes);
    assert.equal(permissions(localPath), 0o600);
    assert.equal(permissions(dirname(localPath)), 0o700);
    assert.equal(permissions(f.staging), 0o700);
  }
  assert.equal(f.binary.filter(({ options }) => options.method === 'GET').length, 2);
});

test('large inbound attachments stay on disk and backend download errors preserve the caption', async t => {
  const f = await fixture(t, { inlineLimitBytes: 100 });
  const bytes = Buffer.concat([mp4, Buffer.alloc(150 - mp4.length)]);
  f.remote.set('large', bytes);
  await f.input(attachment('large', 'm.video', 'large.mp4', 'Large clip'));
  await until(() => f.prompts.length === 1);
  const first = f.prompts[0];
  assert.equal(first.files, undefined);
  const localPath = /150 bytes\): (.+) \(saved locally; exceeds 20 MiB inline attachment limit\)/.exec(first.text)[1];
  assert.deepEqual(readFileSync(localPath), bytes);
  assert.equal(permissions(localPath), 0o600);

  f.control.binary = () => new Response(null, { status: 404 });
  await f.input(attachment('large', 'm.video', 'expired.mp4', 'Useful caption'));
  await until(() => f.prompts.length === 2);
  assert.equal(f.prompts[1].text, 'Useful caption\n\nMatrix attachments:\n[Attachment expired.mp4 could not be downloaded]');
  assert.equal(f.prompts[1].files, undefined);
});

test('legacy prompts remain file-free and stop aborts inbound downloads before native dispatch', async t => {
  const f = await fixture(t, { legacy: true });
  f.remote.set('image', png);
  await f.input(attachment('image', 'm.image', 'image.png'));
  await until(() => f.prompts.length === 1);
  assert.equal(f.prompts[0].files, undefined);
  assert.match(f.prompts[0].text, /Matrix attachments:[\s\S]+image\.png/);
  let downloadSignal;
  f.control.binary = (_target, { signal }) => {
    downloadSignal = signal;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  await f.input(attachment('image', 'm.image', 'cancel.png'));
  await until(() => downloadSignal);
  f.streamHub.sendToNode(nodeId, { type: 'agent.stop', agentId, roomId: room(agentId) });
  await until(() => downloadSignal.aborted);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.active(), null);
});

test('local staging sweeps by timer, refuses symlinks, and removes its files on close', async t => {
  const scratch = mkdtempSync('/tmp/opencode/relay-staging-');
  const directory = join(scratch, 'staging');
  const fake = { url: 'http://127.0.0.1:1', token: 'fixture', fetch: async () => new Response(png) };
  t.after(() => rmSync(scratch, { force: true, recursive: true }));
  const download = (store, id) => store.downloadStagedAttachment({ id, size: png.length, name: 'good.png', mime: 'image/png' }, { agentId, backend: fake });
  const sweep = new NodeMatrixMediaStaging({ directory, ttlMs: 40 });
  t.after(() => sweep.close());
  const timer = await download(sweep, 'timer');
  utimesSync(timer.localPath, 0, 0);
  await until(() => !existsSync(dirname(timer.localPath)), 'TTL removed stale file and empty agent directory');
  const retained = await download(sweep, 'retained');
  sweep.close();
  assert.equal(existsSync(retained.localPath), false);
  assert.deepEqual(readdirSync(directory), []);
  const symlink = join(scratch, 'link');
  symlinkSync(directory, symlink);
  for (const path of [symlink, join(symlink, 'nested')]) {
    const unsafe = new NodeMatrixMediaStaging({ directory: path });
    try { await assert.rejects(download(unsafe, 'unsafe')); } finally { unsafe.close(); }
  }
  const agentDir = dirname(retained.localPath);
  symlinkSync(scratch, agentDir);
  const unsafeAgent = new NodeMatrixMediaStaging({ directory });
  try { await assert.rejects(download(unsafeAgent, 'unsafe-agent')); } finally { unsafeAgent.close(); }
  assert.deepEqual(readdirSync(scratch).sort(), ['link', 'staging']);
});

test('startup sweep deletes stale files left by a process that exited without closing its staging store', t => {
  const directory = mkdtempSync('/tmp/opencode/relay-staging-crash-');
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const moduleUrl = new URL('../src/node-matrix-media.mjs', import.meta.url).href;
  const localPath = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { NodeMatrixMediaStaging } from ${JSON.stringify(moduleUrl)};
    const stage = new NodeMatrixMediaStaging({ directory: process.argv[1] });
    const { localPath } = await stage.downloadStagedAttachment({ id: 'old', size: 1, name: 'old.png', mime: 'image/png' },
      { agentId: 'lisa', backend: { url: 'http://127.0.0.1:1', token: 'fixture', fetch: async () => new Response(new Uint8Array([0])) } });
    console.log(localPath);
  `, directory], { encoding: 'utf8' }).trim();
  assert.ok(existsSync(localPath));
  utimesSync(localPath, 0, 0);
  const recovered = new NodeMatrixMediaStaging({ directory, ttlMs: 40 });
  t.after(() => recovered.close());
  assert.equal(recovered.storedBytes, 0);
  assert.deepEqual(readdirSync(directory), []);
});

test('staging quota counts files from startup, reserves concurrent downloads, and evicts the oldest finished files', async t => {
  const directory = mkdtempSync('/tmp/opencode/relay-staging-quota-');
  const backend = { url: 'http://127.0.0.1:1', token: 'fixture' };
  const att = (id, size) => ({ id, size, name: `${id}.png`, mime: 'image/png' });
  const stage = new NodeMatrixMediaStaging({ directory, maxTotalBytes: 120 });
  t.after(() => { stage.close(); rmSync(directory, { recursive: true, force: true }); });
  const download = (store, id, size, request = async () => new Response(Buffer.alloc(size)), maxBytes) =>
    store.downloadStagedAttachment(att(id, size), { agentId, backend, request, maxBytes });
  const previous = await download(stage, 'previous', 60);
  const store = new NodeMatrixMediaStaging({ directory, maxTotalBytes: 120 });
  t.after(() => store.close());
  assert.equal(store.storedBytes, 60);

  const wait = Promise.withResolvers();
  const first = download(store, 'first', 80, () => wait.promise);
  assert.equal(existsSync(previous.localPath), false);
  assert.equal(store.storedBytes, 0);
  assert.equal(store.reservedBytes, 80);
  const full = { status: 507, code: 'media_staging_full' };
  await assert.rejects(download(store, 'refused', 50, () => assert.fail('Over-quota download started')), full);
  await assert.rejects(download(store, 'unknown', undefined, () => assert.fail('Unreserved download started'), 41), full);
  const second = await download(store, 'second', 40);
  assert.equal(statSync(second.localPath).size + store.reservedBytes, 120);
  assert.equal(store.storedBytes, 40);
  wait.resolve(new Response(Buffer.alloc(80)));
  const received = await first;
  assert.equal(store.storedBytes, 120);
  assert.equal(store.reservedBytes, 0);
  utimesSync(received.localPath, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
  const newest = await download(store, 'newest', 70);
  assert.equal(existsSync(received.localPath), false);
  assert.equal(statSync(second.localPath).size + statSync(newest.localPath).size, 110);
  assert.equal(store.storedBytes, 110);
  await assert.rejects(download(store, 'understated-size', 10, async () => new Response(Buffer.alloc(11))), { status: 413, code: 'media_too_large' });
  assert.equal(store.reservedBytes, 0);
  assert.equal(store.storedBytes, 110);
  await assert.rejects(download(store, 'too-large-for-store', 121), full);
  assert.ok(existsSync(second.localPath));
});

test('node worker sends Unicode captions and image dimensions to the active thread or default DM', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.directory, 'photo.png'), png);
  const scratchFile = join(f.scratch, 'scratch.png');
  writeFileSync(scratchFile, png);
  const caption = 'Café 📷', filename = 'Été 📷.png';
  const first = await f.invoke({ path: 'photo.png', caption, filename });
  assert.deepEqual({ ...first, eventId: undefined }, { eventId: undefined, roomId: room(agentId), msgtype: 'm.image', mimetype: 'image/png',
    width: 1, height: 1, size: png.length, filename });
  assert.equal(f.binary[0].target.search, '?phase=upload');
  assert.equal(f.binary[0].options.headers['X-Relay-Filename'], encodeURIComponent(filename));
  assert.equal(f.binary.at(-1).target.search, '?phase=commit');
  assert.equal(JSON.parse(f.binary.at(-1).options.body).caption, caption);
  assert.equal(f.binary.at(-1).options.headers['X-Relay-Binding-Id'], f.worker.bindingId);
  assert.equal(f.binary.at(-1).options.headers['X-Relay-Session-Id'], f.worker.sessionId);
  assert.equal(f.binary.at(-1).options.headers['X-Relay-Binding-Revision'], String(f.worker.bindingRevision));
  assert.deepEqual(f.uploads[0], { bytes: png, name: filename, mime: 'image/png' });
  assert.equal(f.sent.at(-1).content.body, caption);
  assert.deepEqual(f.sent.at(-1).content.info, { mimetype: 'image/png', size: png.length, w: 1, h: 1 });
  assert.equal(f.sent.at(-1).content['m.relates_to'], undefined);

  await startMatrixTurn(f);
  assert.equal((await f.invoke({ path: scratchFile, caption, assistantMessageId: 'msg_reply' })).roomId, group);
  assert.deepEqual(f.sent.at(-1).content['m.relates_to'], relation);
  assert.equal((await f.invoke({ path: scratchFile, roomId: room(agentId) })).roomId, room(agentId));
  assert.equal(f.sent.at(-1).content['m.relates_to'], undefined);
  assert.equal((await f.invoke({ path: scratchFile, threadRootId: '$override', assistantMessageId: 'msg_reply' })).roomId, group);
  assert.equal(f.sent.at(-1).content['m.relates_to'].event_id, '$override');
  f.emit('session.execution.succeeded');
  await until(() => !f.active());
  const longCaption = '漢'.repeat(4000);
  assert.equal((await f.invoke({ path: scratchFile, caption: longCaption })).roomId, room(agentId));
  assert.equal(f.sent.at(-1).content.body, longCaption);
});

test('explicit media defaults to the DM until its assistant step is confirmed, and again after an uncorrelated step', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.directory, 'photo.png'), png);
  await f.joinGroup();
  await f.input({ msgtype: 'm.text', body: 'Hello @lisa', 'm.relates_to': relation }, group);
  const [prompt] = await until(() => f.prompts.length && f.prompts);
  f.emit('session.inbox.delivered', { inboxID: prompt.id });
  await until(() => f.outbound.some(item => item.type === 'session.inbox.delivered' && item.data.inboxID === prompt.id));
  const path = 'photo.png';
  assert.equal(f.active(), null);
  assert.equal((await f.invoke({ path })).roomId, room(agentId));

  f.emit('session.step.started', { assistantMessageID: 'msg_shared' });
  await until(() => f.active('msg_shared')?.roomId === group);
  assert.equal((await f.invoke({ path })).roomId, room(agentId));
  assert.equal(f.sent.at(-1).content['m.relates_to'], undefined);
  assert.equal((await f.invoke({ path, assistantMessageId: 'msg_shared' })).roomId, group);
  assert.deepEqual(f.sent.at(-1).content['m.relates_to'], relation);
  assert.equal((await f.invoke({ path, assistantMessageId: 'msg_not_shared' })).roomId, room(agentId));

  f.emit('session.step.started', { assistantMessageID: 'msg_uncorrelated' });
  await until(() => f.outbound.some(item => item.type === 'session.step.started' && item.data.assistantMessageID === 'msg_uncorrelated'));
  assert.equal(f.active(), null);
  assert.equal((await f.invoke({ path })).roomId, room(agentId));
  assert.equal((await f.invoke({ path, assistantMessageId: 'msg_uncorrelated' })).roomId, room(agentId));
});

test('worker media fences unsafe paths, foreign or unjoined rooms, stale bindings and headless turns', async t => {
  const f = await fixture(t);
  const image = join(f.directory, 'photo.png');
  const other = join(f.root, 'app-evil');
  mkdirSync(other);
  writeFileSync(image, png);
  const outside = join(other, 'photo.png');
  writeFileSync(outside, png);
  symlinkSync(image, join(f.directory, 'linked.png'));
  symlinkSync(other, join(f.directory, 'linked-dir'));
  execFileSync('mkfifo', [join(f.directory, 'fifo')]);
  for (const input of ['linked.png', 'linked-dir/photo.png', 'fifo', '.', '../app-evil/photo.png', outside]) {
    await assert.rejects(f.invoke({ path: input }), forbidden);
  }
  for (const body of [{ path: '' }, { path: 'bad\0path' }, { path: 8 }, { path: image, extra: true }, { path: image, roomId: 'invalid' },
    { path: image, threadRootId: 'invalid' }, { path: image, durationMs: 86_400_001 }, { path: image, caption: 'a'.repeat(4001) }]) {
    await assert.rejects(f.invoke(body), { status: 400, code: 'invalid_request' });
  }
  writeFileSync(join(f.directory, 'empty'), '');
  await assert.rejects(f.invoke({ path: 'empty' }), { status: 400, code: 'invalid_request' });
  assert.throws(() => readContainedMediaFile(image, { workspaceDir: f.directory, maxBytes: png.length - 1 }), { status: 413, code: 'media_too_large' });
  assert.equal(f.binary.length, 0);
  await assert.rejects(f.invoke({ path: image, roomId: room('foreign') }), { status: 403, code: 'matrix_room_forbidden' });
  await startMatrixTurn(f);
  f.control.unjoined = group;
  await assert.rejects(f.invoke({ path: image, assistantMessageId: 'msg_reply' }), { status: 403, code: 'matrix_room_forbidden' });
  assert.equal(f.uploads.length, 0);

  const ready = f.saveWork('probe_setup_1');
  await assert.rejects(f.invoke({ path: image }, f.headless), { status: 403, code: 'headless_probe_forbidden' });
  f.saveWork(ready.id, 'settled');
  await assert.rejects(f.invoke({ path: image }, f.headless), { status: 403, code: 'headless_notice_forbidden' });
  f.saveWork('active-headless');
  f.journal.db.prepare('INSERT INTO notices VALUES (?, ?, ?)').run('notice', 'observing', JSON.stringify({ bindingId: 'headless-binding' }));
  await assert.rejects(f.invoke({ path: image }, f.headless), { status: 403, code: 'headless_notice_forbidden' });
  f.journal.db.prepare('DELETE FROM notices WHERE id=?').run('notice');
  assert.equal((await f.invoke({ path: image }, f.headless)).roomId, room('headless'));
  const headers = f.binary.at(-1).options.headers;
  assert.equal(headers['X-Relay-Binding-Id'], 'headless-binding');
  assert.equal(headers['X-Relay-Session-Id'], f.headless.sessionId);
  assert.equal(headers['X-Relay-Execution-Id'], 'active-headless');
  assert.equal(headers['X-Relay-Run-Id'], 'run_active-headless');
  assert.equal(headers['X-Relay-Binding-Revision'], undefined);

  f.setReceiver('replaced', 2);
  await assert.rejects(f.invoke({ path: image }), { status: 409, code: 'stale_binding' });
});

test('backend headless authorisation rejects stale runs, grant revisions and missing or mismatched execution bindings', async t => {
  const f = await fixture(t);
  const file = join(f.directory, 'photo.png'); writeFileSync(file, png);
  const { execution } = f.saveWork('stale-local');
  const grant = f.store.get('headless_grant', 'grant');
  const before = f.sent.length;
  for (const [liveExecution, liveGrant] of [[{ ...execution, cancellationRequested: true }, grant],
    [execution, { ...grant, state: 'revoked' }], [execution, { ...grant, expiresAt: '2000-01-01T00:00:00Z' }],
    [{ ...execution, bindingId: undefined }, grant], [{ ...execution, bindingId: 'old-binding' }, grant],
    [execution, { ...grant, revision: grant.revision + 1 }]]) {
    f.store.save('execution', liveExecution);
    f.store.save('headless_grant', liveGrant);
    assert.equal(f.journal.work(execution.id).execution.state, 'accepted');
    assert.equal(f.journal.work(execution.id).execution.cancellationRequested, undefined);
    await assert.rejects(f.invoke({ path: file }, f.headless), forbidden);
    assert.equal(f.uploads.length, 0);
    assert.equal(f.sent.length, before);
  }
  f.store.save('execution', execution);
  f.store.save('headless_grant', grant);
  f.control.upload = () => f.store.save('headless_grant', { ...grant, state: 'revoked' });
  await assert.rejects(f.invoke({ path: file }, f.headless), forbidden);
  assert.equal(f.uploads.length, 1);
  assert.equal(f.sent.length, before);
});

test('local receiver replacement during upload never commits or sends a Matrix message', async t => {
  const f = await fixture(t);
  const file = join(f.directory, 'photo.png'); writeFileSync(file, png);
  const sentBefore = f.sent.length;
  f.control.upload = () => f.setReceiver('replaced-locally', 2);
  await assert.rejects(f.invoke({ path: file }), { status: 409, code: 'stale_binding' });
  assert.equal(f.store.get('agent', agentId).bindingId, f.worker.bindingId);
  assert.equal(f.uploads.length, 1);
  assert.equal(f.sent.length - sentBefore, 0);
  assert.deepEqual(f.binary.map(item => item.target.search), ['?phase=upload']);
});

test('auto-forward checks the local retirement record again before committing', async t => {
  const f = await fixture(t);
  await startMatrixTurn(f);
  const sentBefore = mediaMessages(f).length;
  let retired = false, rechecked = false;
  const original = f.journal.assertReceiver.bind(f.journal);
  t.mock.method(f.journal, 'assertReceiver', binding => {
    if (retired) rechecked = true;
    return original(binding);
  });
  f.control.upload = () => {
    f.journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`retired-binding:${f.worker.bindingId}`, '{}');
    retired = true;
  };
  emitGeneration(f, 'retired-during-upload');
  await until(() => rechecked, 'post-upload local receiver check');
  assert.equal(f.store.get('agent', agentId).bindingId, f.worker.bindingId);
  assert.equal(f.uploads.length, 1);
  assert.equal(mediaMessages(f).length, sentBefore);
  assert.deepEqual(f.binary.map(item => item.target.search), ['?phase=upload']);
});

test('backend replacement during Matrix upload fences the message even if the node still sees the old binding', async t => {
  const f = await fixture(t);
  const file = join(f.directory, 'photo.png'); writeFileSync(file, png);
  const sentBefore = f.sent.length;
  f.control.upload = () => f.attach('new-binding', 'ses_replaced');
  await assert.rejects(f.invoke({ path: file }), { status: 409, code: 'stale_binding' });
  assert.equal(f.uploads.length, 1);
  assert.equal(f.sent.length, sentBefore);
  assert.equal(f.store.get('agent', agentId).bindingId, 'new-binding');
  assert.equal(f.worker.bindingId, 'bound');
});

test('node worker success is not cached and cancellation aborts the binary backend request', async t => {
  const f = await fixture(t);
  const file = join(f.directory, 'photo.png');
  writeFileSync(file, png);
  const response = await new Promise((resolve, reject) => {
    const req = request({ socketPath: f.worker.socketPath, path, method: 'POST', headers: { Authorization: `Bearer ${f.worker.token}` } }, resolve);
    req.on('error', reject);
    req.end(JSON.stringify({ path: file }));
  });
  response.resume(); await once(response, 'end');
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const received = Promise.withResolvers(), aborted = Promise.withResolvers(), controller = new AbortController();
  f.control.binary = (_target, { signal }) => {
    received.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason); }, { once: true }));
  };
  const cancelled = assert.rejects(f.invoke({ path: file }, f.worker, { signal: controller.signal }), { code: 'ABORT_ERR' });
  await received.promise;
  controller.abort();
  await Promise.all([cancelled, aborted.promise]);
});

const generatedImage = { type: 'file', uri: `data:image/png;base64,${png.toString('base64')}`, mime: 'image/png', name: 'inline.png' };
const generatedVideo = { output: { blobs: [{ id: 'blob_1', mime: 'video/mp4', durationMs: 4000 }] } };
const emitGeneration = (f, id, result = { content: [generatedImage] }, assistantMessageID = 'msg_reply', name = 'generate_image') => {
  f.emit('session.tool.input.started', { id, name, assistantMessageID });
  f.emit('session.tool.called', { id, assistantMessageID });
  f.emit('session.tool.success', { id, assistantMessageID, ...result });
};
const mediaMessages = f => f.sent.filter(item => ['m.image', 'm.video'].includes(item.content.msgtype));
const observedSuccess = (f, id) => until(() => f.outbound.some(item => item.type === 'session.tool.success' && item.data.id === id));
const completeJob = (f, id, kind, path, status = 'completed') => f.emit('experimental.job.updated', {
  info: { id, sessionID: sessionId, status, kind, path, model: 'fixture', time: { started: 0, completed: 1 } },
});
const syntheticJob = (f, jobID, kind, path, result, state = 'completed') => f.emit('session.synthetic', {
  description: `${kind === 'image' ? 'Image' : 'Video'} generation`,
  text: `<background-result>\n${result}\n</background-result>`,
  metadata: { source: `generate_${kind}`, jobID, state, path },
});
const finishJob = (f, id, kind, path, saved = path) => {
  completeJob(f, id, kind, path);
  syntheticJob(f, id, kind, path, kind === 'image' ? `Image request finished. Saved image: ${saved} (provider/model).` :
    `Video request finished. Saved video: ${saved}.`);
};
const processedNativeEvents = async (f, delta) => {
  f.emit('session.text.delta', { assistantMessageID: 'msg_reply', delta });
  await until(() => f.outbound.some(event => event.data?.delta === delta));
};

const endMatrixTurn = async f => {
  f.emit('session.step.ended', { assistantMessageID: 'msg_reply', finish: 'stop' });
  f.emit('session.execution.succeeded');
  f.emit('session.idle');
  await until(() => f.outbound.some(event => event.type === 'session.idle'));
  assert.equal(f.active(), null);
};

const assertJobMedia = (f, outputs) => {
  assert.deepEqual(new Map(f.uploads.map(upload => [upload.name, upload.bytes])), new Map(outputs));
  assert.equal(f.uploads.length, outputs.length);
  assert.equal(mediaMessages(f).length, outputs.length);
  assert.equal(f.binary.filter(item => item.target.search === '?phase=commit').length, outputs.length);
  for (const item of mediaMessages(f)) {
    assert.equal(item.roomId, group);
    assert.deepEqual(item.content['m.relates_to'], relation);
    assert.equal(item.content.msgtype, (item.content.filename ?? item.content.body).endsWith('.mp4') ? 'm.video' : 'm.image');
  }
  assert.equal(f.outbound.some(event => ['session.synthetic', 'experimental.job.updated'].includes(event.type)), false);
};

const replaceBackendStream = async (t, f) => {
  const attempt = f.backendConnections(), replacement = new AbortController();
  t.after(() => replacement.abort());
  const response = await fetch(`${f.connection.url}/v1/nodes/${nodeId}/stream`, { signal: replacement.signal,
    headers: { Authorization: `Bearer ${f.connection.token}`, 'X-API-Key': ingressKey } });
  assert.equal(response.status, 200);
  await until(() => f.backendConnections() > attempt && f.streamHub.isNodeConnected(nodeId), 'backend stream reconnection');
};

test('implicit worker sends cannot commit after OpenCode disconnect, backend disconnect, or backend reset', async t => {
  for (const [label, clear] of [
    ['OpenCode disconnect', async (_, f) => f.subscriptions[0].emit('error', Error('Fixture stream disconnected'))],
    ['backend disconnect', replaceBackendStream],
    ['backend reset', async (_, f) => f.streamHub.sendToNode(nodeId, { type: 'relay.stream.reset', agentId, sessionId })],
  ]) await t.test(label, async t => {
    const f = await fixture(t);
    writeFileSync(join(f.directory, 'photo.png'), png);
    await startMatrixTurn(f);
    const { signal, isStillActive } = f.active();
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(release.resolve);
    f.control.upload = () => { started.resolve(); return release.promise; };
    const sent = f.sent.length;
    const refused = assert.rejects(f.invoke({ path: 'photo.png', assistantMessageId: 'msg_reply' }), { status: 409, code: 'route_cleared' });
    await started.promise;
    await clear(t, f);
    await until(() => signal.aborted, 'implicit route signal aborted');
    assert.equal(isStillActive(), false);
    assert.equal(f.binary[0].options.signal.aborted, true);
    release.resolve();
    await refused;
    assert.deepEqual(f.binary.map(item => item.target.search), ['?phase=upload']);
    assert.equal(f.sent.length, sent);
  });
});

test('OpenCode 2.5.1 image and video jobs complete once on the originating Matrix thread after turn end', async t => {
  const f = await fixture(t);
  const outputs = [['image', 'job_img_1', 'out.png', png], ['video', 'job_video_1', 'out.mp4', mp4]];
  await startMatrixTurn(f);
  for (const [kind, id, name, bytes] of outputs) {
    const path = join(f.directory, name);
    writeFileSync(path, bytes);
    emitGeneration(f, `call-${id}`, { metadata: { jobID: id, path }, content: [{ type: 'text', text: 'Started background job' }] },
      'msg_reply', `generate_${kind}`);
    await observedSuccess(f, `call-${id}`);
  }
  f.emit('session.step.ended', { assistantMessageID: 'msg_reply', finish: 'stop' });
  f.emit('session.execution.succeeded');
  f.emit('session.idle');
  await until(() => f.outbound.some(event => event.type === 'session.idle'));
  assert.equal(f.active(), null);
  assert.equal(f.binary.length, 0);

  for (const [kind, id, name] of outputs) {
    finishJob(f, id, kind, join(f.directory, name));
    finishJob(f, id, kind, join(f.directory, name));
  }
  await until(() => mediaMessages(f).length === outputs.length);
  for (const item of mediaMessages(f)) {
    assert.equal(item.roomId, group);
    assert.deepEqual(item.content['m.relates_to'], relation);
  }
  assert.deepEqual(new Map(f.uploads.map(upload => [upload.name, upload.bytes])), new Map(outputs.map(([, , name, bytes]) => [name, bytes])));
  assert.equal(f.binary.length, 4);
  assert.equal(f.outbound.some(event => event.type === 'experimental.job.updated'), false);
});

test('early job completion is consumed only by its exact confirmed Matrix acknowledgement', async t => {
  const f = await fixture(t), path = join(f.directory, 'out.png');
  writeFileSync(path, png);
  emitGeneration(f, 'local-call', { metadata: { jobID: 'local', path } });
  finishJob(f, 'local', 'image', path);
  f.emit('session.idle');
  await until(() => f.outbound.some(event => event.type === 'session.idle'));
  assert.equal(f.binary.length, 0);

  await startMatrixTurn(f);
  finishJob(f, 'early', 'image', '', path);
  emitGeneration(f, 'shared-call', { metadata: { jobID: 'early', path } });
  await until(() => mediaMessages(f).length === 1);
  assert.deepEqual(f.uploads.map(upload => upload.bytes), [png]);
  assert.deepEqual(mediaMessages(f)[0].content['m.relates_to'], relation);
  assert.equal(f.binary.length, 2);

  const clip = join(f.directory, 'early-clip');
  writeFileSync(`${clip}.mp4`, mp4);
  syntheticJob(f, 'early-video', 'video', `${clip}-missing`, `Video request finished. Saved video: ${clip}.mp4.`);
  completeJob(f, 'early-video', 'video', `${clip}-missing`);
  emitGeneration(f, 'early-video-call', { metadata: { jobID: 'early-video', path: `${clip}-missing` } }, 'msg_reply', 'generate_video');
  await until(() => mediaMessages(f).length === 2);
  assertJobMedia(f, [['out.png', png], ['early-clip.mp4', mp4]]);
});

test('a job update cannot publish a stale image sibling before the exact synthetic result', async t => {
  const f = await fixture(t);
  const hero = join(f.directory, 'hero');
  writeFileSync(`${hero}.png`, png);
  utimesSync(`${hero}.png`, 1, 1);
  writeFileSync(`${hero}.webp`, webp);
  await startMatrixTurn(f);
  emitGeneration(f, 'hero-call', { metadata: { jobID: 'job_hero_webp', path: hero } });
  await endMatrixTurn(f);

  completeJob(f, 'job_hero_webp', 'image', hero);
  await processedNativeEvents(f, 'image job update processed');
  assert.equal(f.binary.length, 0);
  assert.equal(mediaMessages(f).length, 0);

  syntheticJob(f, 'job_hero_webp', 'image', `${hero}.png`, 'No exact saved path was reported');
  await processedNativeEvents(f, 'incomplete notice processed');
  assert.equal(f.binary.length, 0);
  syntheticJob(f, 'job_hero_webp', 'image', hero, `Image request finished. Saved image: ${hero}.webp (prov/img).`);
  await until(() => mediaMessages(f).length === 1);
  assertJobMedia(f, [['hero.webp', webp]]);
  assert.equal(mediaMessages(f)[0].content.body, 'hero.webp');
});

test('a readable video in the job update cannot close a multi-video job before the synthetic result', async t => {
  const f = await fixture(t), clip = join(f.directory, 'clip.mp4'), other = join(f.directory, 'clip-1.mp4');
  // Distinct ISO media bytes so the assertions detect path substitution as well as missing clips.
  const second = Buffer.concat([mp4, Buffer.from('0000000866726565', 'hex')]);
  writeFileSync(clip, mp4);
  writeFileSync(other, second);
  await startMatrixTurn(f);
  emitGeneration(f, 'clips-call', { metadata: { jobID: 'job_two_clips', path: clip } }, 'msg_reply', 'generate_video');
  await endMatrixTurn(f);

  completeJob(f, 'job_two_clips', 'video', clip);
  await processedNativeEvents(f, 'video job update processed');
  assert.equal(f.binary.length, 0);
  assert.equal(mediaMessages(f).length, 0);

  const result = `Video request finished. Saved 2 videos: ${clip}, ${other}.`;
  syntheticJob(f, 'job_two_clips', 'video', clip, result);
  await until(() => mediaMessages(f).length === 2);
  syntheticJob(f, 'job_two_clips', 'video', clip, result);
  await processedNativeEvents(f, 'duplicate notice processed');
  assertJobMedia(f, [['clip.mp4', mp4], ['clip-1.mp4', second]]);
});

test('a single video notice preserves a period and space within the exact filename', async t => {
  const f = await fixture(t), stale = join(f.directory, 'demo.mp4'), saved = join(f.directory, 'demo.mp4. Final.mp4');
  const bytes = Buffer.concat([mp4, Buffer.from('0000000866726565', 'hex')]);
  writeFileSync(stale, mp4);
  utimesSync(stale, 1, 1);
  writeFileSync(saved, bytes);
  await startMatrixTurn(f);
  emitGeneration(f, 'demo-call', { metadata: { jobID: 'job_demo', path: stale } }, 'msg_reply', 'generate_video');
  await endMatrixTurn(f);
  finishJob(f, 'job_demo', 'video', stale, saved);
  await until(() => mediaMessages(f).length === 1);
  assertJobMedia(f, [['demo.mp4. Final.mp4', bytes]]);
  assert.equal(mediaMessages(f)[0].content.body, 'demo.mp4. Final.mp4');
});

test('an ambiguous multi-video notice publishes no files, even when a split component exists', async t => {
  const f = await fixture(t), first = join(f.directory, 'a, b.mp4'), second = join(f.directory, 'c.mp4');
  writeFileSync(first, mp4);
  writeFileSync(second, mp4);
  await startMatrixTurn(f);
  emitGeneration(f, 'ambiguous-call', { metadata: { jobID: 'job_ambiguous', path: first } }, 'msg_reply', 'generate_video');
  await endMatrixTurn(f);
  completeJob(f, 'job_ambiguous', 'video', first);
  syntheticJob(f, 'job_ambiguous', 'video', first, `Saved 2 videos: ${first}, ${second}.`);
  await processedNativeEvents(f, 'ambiguous notice processed');
  assertJobMedia(f, []);
  assert.equal(f.binary.length, 0);
});

test('generation notices require complete lines and between two and eight declared video paths', () => {
  const image = 'Image request finished. Saved image: /workspace/out.png (provider/model).';
  assert.deepEqual(extractSavedMediaPaths('generate_image', `<background-result id="job">\r\n ${image} \r\n</background-result>`), ['/workspace/out.png']);
  assert.deepEqual(extractSavedMediaPaths('generate_image', `Extra text ${image}`), []);
  assert.deepEqual(extractSavedMediaPaths('generate_image', `${image} Extra text`), []);
  const paths = Array.from({ length: 9 }, (_, i) => `/workspace/clip${i}.mp4`);
  const notice = n => `Video request finished. Saved ${n} videos: ${paths.slice(0, n).join(', ')}.`;
  assert.deepEqual(extractSavedMediaPaths('generate_video', notice(1)), []);
  assert.deepEqual(extractSavedMediaPaths('generate_video', notice(8)), paths.slice(0, 8));
  assert.deepEqual(extractSavedMediaPaths('generate_video', notice(9)), []);
});

test('Code Mode binds only completed generator calls and posts them after the originating turn', async t => {
  const f = await fixture(t);
  const outputs = [['cm-hero.png', png], ['cm-clip.mp4', mp4]];
  for (const [name, bytes] of [...outputs, ['unrelated.png', png], ['failed.png', png]]) writeFileSync(join(f.directory, name), bytes);
  const hero = join(f.directory, 'cm-hero'), video = join(f.directory, 'cm-clip.mp4');
  const unrelated = join(f.directory, 'unrelated.png'), failed = join(f.directory, 'failed');
  await startMatrixTurn(f);
  emitGeneration(f, 'outer-execute', { metadata: { toolCalls: [
    { tool: 'shell', status: 'completed', metadata: { jobID: 'job_shell_unrelated', path: unrelated } },
    { tool: 'generate_image', status: 'error', metadata: { jobID: 'job_img_failed', path: failed } },
    { tool: 'generate_image', status: 'interrupted', metadata: { jobID: 'job_interrupted', path: failed } },
    { tool: 'generate_image', status: 'running', metadata: { jobID: 'job_running', path: failed } },
    { tool: 'generate_image', status: 'completed', metadata: { jobID: 'job_cm_img', path: hero } },
    { tool: 'generate_video', status: 'completed', metadata: { jobID: 'job_cm_vid', path: video } },
  ] } }, 'msg_reply', 'execute');
  await observedSuccess(f, 'outer-execute');
  await endMatrixTurn(f);
  assert.equal(f.binary.length, 0);
  finishJob(f, 'job_shell_unrelated', 'image', unrelated);
  finishJob(f, 'job_img_failed', 'image', failed, `${failed}.png`);
  finishJob(f, 'job_interrupted', 'image', failed, `${failed}.png`);
  finishJob(f, 'job_running', 'image', failed, `${failed}.png`);
  finishJob(f, 'job_cm_img', 'image', hero, `${hero}.png`);
  finishJob(f, 'job_cm_vid', 'video', video);
  await until(() => mediaMessages(f).length === 2);
  assertJobMedia(f, outputs);
});

test('Code Mode scans only 64 calls and forwards at most eight jobs without dropping completed jobs at the upload limit', async t => {
  const f = await fixture(t);
  await startMatrixTurn(f);
  const output = index => `bounded-${index}.png`;
  const entries = Array.from({ length: 10 }, (_, index) => {
    const path = join(f.directory, output(index));
    writeFileSync(path, png);
    return { tool: 'generate_image', status: 'completed', metadata: { jobID: `bound-${index}`, path } };
  });
  const unrelated = { tool: 'read', status: 'completed' };
  emitGeneration(f, 'scan-bound', { metadata: { toolCalls: [...Array(64).fill(unrelated), entries[9]] } }, 'msg_reply', 'execute');
  emitGeneration(f, 'bind-bound', { metadata: { toolCalls: entries.slice(0, 9) } }, 'msg_reply', 'execute');
  await endMatrixTurn(f);
  const release = Promise.withResolvers();
  t.after(release.resolve);
  f.control.upload = () => release.promise;
  for (const { metadata: { jobID, path } } of entries) finishJob(f, jobID, 'image', path);
  await until(() => f.uploads.length === 4, 'four concurrent uploads');
  release.resolve();
  await until(() => mediaMessages(f).length === 8);
  assertJobMedia(f, Array.from({ length: 8 }, (_, index) => [output(index), png]));
});

test('generated-file reads require the exact path and preserve containment, file type and size checks', t => {
  const workspaceDir = mkdtempSync('/tmp/opencode/relay-generated-file-');
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const read = (path, kind = 'image', extra = {}) => resolveGeneratedMediaFile(path, kind, { workspaceDir, extraRoots: [], ...extra });
  writeFileSync(join(workspaceDir, 'ok.png'), png);
  assert.deepEqual(read('ok.png'), { buffer: png, filename: 'ok.png' });
  assert.throws(() => read('ok'), forbidden);
  assert.throws(() => read('../ok'), forbidden);
  assert.throws(() => read('ok.png', 'image', { maxBytes: png.length - 1 }), { code: 'media_too_large' });
  symlinkSync(join(workspaceDir, 'missing.png'), join(workspaceDir, 'linked'));
  writeFileSync(join(workspaceDir, 'linked.png'), png);
  assert.throws(() => read('linked'), forbidden);
  writeFileSync(join(workspaceDir, 'spoof.png'), mp4);
  assert.throws(() => read('spoof.png'), { code: 'invalid_request' });
});

test('cancelled Matrix jobs cannot upload on later completion', async t => {
  for (const label of ['/stop', 'stop all rooms', 'route cancelled', 'stream reset', 'job error', 'job cancelled']) await t.test(label, async t => {
    const f = await fixture(t), path = join(f.directory, 'out.png');
    writeFileSync(path, png);
    const prompt = Promise.withResolvers();
    if (label === 'route cancelled') f.control.prompt = () => prompt.promise;
    await startMatrixTurn(f);
    emitGeneration(f, 'call-cancel', { metadata: { jobID: 'job-cancel', path } });
    await observedSuccess(f, 'call-cancel');
    if (label === 'route cancelled') {
      prompt.resolve({ id: 'mismatched-prompt' });
      await until(() => f.outbound.some(event => event.type === ROUTE_CANCELLED));
    } else if (label.startsWith('job ')) {
      completeJob(f, 'job-cancel', 'image', path, label.slice(4));
    } else {
      if (label === '/stop') await f.input({ msgtype: 'm.text', body: '/stop' }, group);
      else f.streamHub.sendToNode(nodeId, { type: label === 'stop all rooms' ? 'agent.stop' : 'relay.stream.reset', agentId });
      await until(() => !f.active());
    }
    finishJob(f, 'job-cancel', 'image', path);
    f.emit('session.idle');
    await until(() => f.outbound.some(event => event.type === 'session.idle'));
    assert.equal(f.binary.length, 0);
    assert.equal(mediaMessages(f).length, 0);
  });
});

test('job errors and cancellations discard early synthetic results before acknowledgement', async t => {
  const f = await fixture(t), path = join(f.directory, 'early.png');
  writeFileSync(path, png);
  await startMatrixTurn(f);
  for (const status of ['error', 'cancelled']) {
    const id = `early-${status}`;
    finishJob(f, id, 'image', path);
    completeJob(f, id, 'image', path, status);
    emitGeneration(f, `call-${id}`, { metadata: { jobID: id, path } });
    finishJob(f, id, 'image', path);
  }
  await endMatrixTurn(f);
  assert.equal(f.binary.length, 0);
  assert.equal(mediaMessages(f).length, 0);
});

test('a shared-room tool-call turn keeps its thread when OpenCode reuses the assistant ID for the next step', async t => {
  const f = await fixture(t), assistantMessageID = 'asst-multi';
  writeFileSync(join(f.directory, 'photo.png'), png);
  await startMatrixTurn(f, assistantMessageID);
  emitGeneration(f, 'read-first', { content: [{ type: 'text', text: 'Read complete' }] }, assistantMessageID, 'read');
  await observedSuccess(f, 'read-first');
  assert.equal(f.uploads.length, 0);

  f.emit('session.step.ended', { assistantMessageID, finish: 'tool-calls' });
  f.emit('session.step.started', { assistantMessageID });
  emitGeneration(f, 'generated-next', undefined, assistantMessageID);
  await until(() => mediaMessages(f).length === 1, 'generated media from continuation');
  assert.equal(mediaMessages(f)[0].roomId, group);
  assert.deepEqual(mediaMessages(f)[0].content['m.relates_to'], relation);
  const manual = { path: 'photo.png', assistantMessageId: assistantMessageID };
  assert.equal((await f.invoke(manual)).roomId, group);
  assert.deepEqual(mediaMessages(f).at(-1).content['m.relates_to'], relation);

  // A continuation consumes the flag. A subsequent step needs a new tool-call finish.
  f.emit('session.step.started', { assistantMessageID });
  emitGeneration(f, 'unarmed-continuation', undefined, assistantMessageID);
  await observedSuccess(f, 'unarmed-continuation');
  assert.equal(f.active(), null);
  assert.equal(f.uploads.length, 2);
  assert.equal((await f.invoke(manual)).roomId, room(agentId));
  assert.equal(mediaMessages(f).at(-1).content['m.relates_to'], undefined);
});

test('an unrelated step cannot inherit a shared-room tool-call continuation', async t => {
  const assistantMessageID = 'asst-multi';
  for (const [label, finish, next, intervening] of [
    ['different assistant ID', 'tool-calls', 'asst-other'],
    ['stop finish', 'stop', assistantMessageID],
    ['intervening local delivery', 'tool-calls', assistantMessageID, 'session.inbox.delivered'],
    ['new execution', 'tool-calls', assistantMessageID, 'session.execution.started'],
  ]) await t.test(label, async t => {
    const f = await fixture(t);
    writeFileSync(join(f.directory, 'photo.png'), png);
    await startMatrixTurn(f, assistantMessageID);
    f.emit('session.step.ended', { assistantMessageID, finish });
    if (intervening) f.emit(intervening, intervening === 'session.inbox.delivered' ? { inboxID: 'msg_local' } : {});
    f.emit('session.step.started', { assistantMessageID: next });
    emitGeneration(f, 'not-a-continuation', undefined, next);
    await observedSuccess(f, 'not-a-continuation');
    assert.equal(f.active(), null);
    assert.equal(f.uploads.length, 0);
    assert.equal((await f.invoke({ path: 'photo.png', assistantMessageId: next })).roomId, room(agentId));
    assert.equal(mediaMessages(f).at(-1).content['m.relates_to'], undefined);
  });
});

test('a previously confirmed assistant ID cannot take another assistant ID’s tool-call continuation', async t => {
  const f = await fixture(t), first = 'asst-a', second = 'asst-b';
  writeFileSync(join(f.directory, 'photo.png'), png);
  await startMatrixTurn(f, first);
  confirmTurn(f, f.prompts[0], second, { delivered: false });
  await until(() => f.active(second)?.roomId === group, 'second assistant ID confirmed for the same prompt');
  assert.equal(f.active(first)?.roomId, group);
  assert.equal(f.active(first)?.threadRoot, threadRoot);

  f.emit('session.step.ended', { assistantMessageID: second, finish: 'tool-calls' });
  f.emit('session.step.started', { assistantMessageID: first });
  emitGeneration(f, 'wrong-confirmed-continuation', undefined, first);
  await observedSuccess(f, 'wrong-confirmed-continuation');
  assert.equal(f.active(), null);
  assert.equal(f.binary.filter(item => item.options.method === 'POST').length, 0);
  assert.equal(f.uploads.length, 0);
  assert.deepEqual(mediaMessages(f), []);
  assert.equal((await f.invoke({ path: 'photo.png', assistantMessageId: first })).roomId, room(agentId));
  assert.equal(mediaMessages(f).at(-1).content['m.relates_to'], undefined);
});

test('queued Matrix prompts do not capture local generations and confirmed assistant messages route to their own room', async t => {
  const f = await fixture(t), otherRoom = room('room-b');
  await f.joinGroup(); await f.joinGroup(otherRoom);
  await f.input({ msgtype: 'm.text', body: 'Room A @lisa', 'm.relates_to': relation }, group);
  await f.input({ msgtype: 'm.text', body: 'Room B @lisa' }, otherRoom);
  await until(() => f.prompts.length === 2, 'both Matrix prompts queued');
  f.emit('session.step.started', { assistantMessageID: 'msg_local_assistant' });
  emitGeneration(f, 'local-overlap', undefined, 'msg_local_assistant');
  await observedSuccess(f, 'local-overlap');
  assert.equal(f.active(), null);
  assert.equal(f.uploads.length, 0);
  f.emit('session.execution.succeeded');

  const [a, b] = f.prompts;
  assert.match(a.text, /Room A/); assert.match(b.text, /Room B/);
  confirmTurn(f, a, 'msg_room_a');
  await until(() => f.active('msg_room_a')?.roomId === group);
  emitGeneration(f, 'room-a', undefined, 'msg_room_a');
  await until(() => mediaMessages(f).length === 1);
  f.emit('session.step.started', { assistantMessageID: 'msg_no_delivery' });
  emitGeneration(f, 'unrelated-step', undefined, 'msg_no_delivery');
  await observedSuccess(f, 'unrelated-step');
  assert.equal(f.uploads.length, 1, 'a previous step already consumed the delivery hint');

  f.emit('session.execution.succeeded');
  confirmTurn(f, b, 'msg_room_b', { delivered: false });
  await until(() => f.active('msg_room_b')?.roomId === otherRoom);
  emitGeneration(f, 'late-room-a', undefined, 'msg_room_a');
  emitGeneration(f, 'room-b', undefined, 'msg_room_b');
  await until(() => mediaMessages(f).length === 2);
  assert.deepEqual(mediaMessages(f).map(item => item.roomId), [group, otherRoom]);
  assert.equal(f.uploads.length, 2);

  f.emit('session.step.started', { userMessageID: 'msg_next_local', assistantMessageID: 'msg_next_local_assistant' });
  emitGeneration(f, 'local-after-matrix', undefined, 'msg_next_local_assistant');
  await observedSuccess(f, 'local-after-matrix');
  assert.equal(f.active(), null);
  assert.equal(f.uploads.length, 2);
});

test('mixed inbox deliveries clear the active room and never auto-forward a step without an explicit prompt ID', async t => {
  const f = await fixture(t), otherRoom = room('room-b');
  await f.joinGroup(); await f.joinGroup(otherRoom);
  await f.input({ msgtype: 'm.text', body: 'Room A @lisa' }, group);
  await f.input({ msgtype: 'm.text', body: 'Room B @lisa' }, otherRoom);
  await until(() => f.prompts.length === 2, 'both Matrix prompts queued');
  const [a, b] = f.prompts;
  f.emit('session.inbox.delivered', { inboxID: a.id });
  await until(() => f.outbound.some(item => item.type === 'session.inbox.delivered' && item.data.inboxID === a.id));
  assert.equal(f.active(), null);
  f.emit('session.inbox.delivered', { inboxID: b.id });
  f.emit('session.step.started', { assistantMessageID: 'msg_mixed' });
  emitGeneration(f, 'mixed-generation', undefined, 'msg_mixed');
  await observedSuccess(f, 'mixed-generation');
  assert.equal(f.active(), null);
  assert.equal(f.uploads.length, 0);
  assert.equal(f.binary.filter(item => item.options.method === 'POST').length, 0);
  assert.deepEqual(mediaMessages(f), []);
});

test('a local inbox delivery before the first Matrix prompt still makes the next step ambiguous', async t => {
  const f = await fixture(t);
  f.emit('session.inbox.delivered', { inboxID: 'msg_local' });
  await until(() => f.outbound.some(item => item.type === 'session.inbox.delivered' && item.data.inboxID === 'msg_local'));
  await f.joinGroup();
  await f.input({ msgtype: 'm.text', body: 'Queued @lisa' }, group);
  await until(() => f.prompts.length === 1);
  confirmTurn(f, f.prompts[0], 'msg_mixed_local');
  emitGeneration(f, 'local-delivered-before-queue', undefined, 'msg_mixed_local');
  await observedSuccess(f, 'local-delivered-before-queue');
  assert.equal(f.active(), null);
  assert.equal(f.binary.filter(item => item.options.method === 'POST').length, 0);
});

test('generated image and video outputs are forwarded once, only on Matrix turns, without blocking text', async t => {
  const f = await fixture(t);
  const data = generatedImage;
  const stored = { ...data, name: 'stored.png', uri: `media:${'a'.repeat(64)}` };
  const file = join(f.directory, 'file.png'); writeFileSync(file, png);
  const local = { ...data, name: undefined, uri: pathToFileURL(file).href };
  const tool = (id, name, result) => emitGeneration(f, id, result, 'msg_reply', name);
  await startMatrixTurn(f);
  tool('images', 'generate_image', { content: [data, stored, local] });
  await until(() => f.sent.filter(item => item.content.msgtype === 'm.image').length === 3, 'all supported image URI types');
  tool('images', 'generate_image', { content: [data, stored, local] });
  f.emit('session.tool.called', { id: 'video', assistantMessageID: 'msg_reply', name: 'generate_video' });
  f.emit('session.tool.success', { id: 'video', assistantMessageID: 'msg_reply', ...generatedVideo });
  tool('screenshot', 'playwright_screenshot', { content: [data] });
  await until(() => f.sent.some(item => item.content.msgtype === 'm.video'));
  const media = f.sent.filter(item => ['m.image', 'm.video'].includes(item.content.msgtype));
  assert.equal(media.length, 4);
  for (const item of media) {
    assert.equal(item.roomId, group);
    assert.deepEqual(item.content['m.relates_to'], relation);
  }
  assert.deepEqual(f.uploads.map(upload => upload.bytes), [png, png, png, mp4]);
  assert.equal(media.at(-1).content.info.duration, 4000);
  assert.equal(f.binary.at(-1).options.headers['X-Relay-Binding-Id'], f.worker.bindingId);
  assert.equal(f.binary.at(-1).options.headers['X-Relay-Session-Id'], f.worker.sessionId);
  assert.equal(f.binary.at(-1).options.headers['X-Relay-Binding-Revision'], String(f.worker.bindingRevision));
  assert.equal(JSON.stringify(f.outbound).includes('data:image/png;base64,'), false);

  f.control.failUpload = true;
  tool('failed', 'generate_image', { content: [data] });
  await until(() => f.uploads.length === 5);
  f.emit('session.text.delta', { assistantMessageID: 'msg_reply', delta: 'Still streaming after a failed image.' });
  await until(() => f.outbound.some(item => item.type === 'session.text.delta' && item.data.delta === 'Still streaming after a failed image.'));
  f.emit('session.idle');
  await until(() => !f.active());
  tool('local-only', 'generate_image', { content: [data] });
  await until(() => f.outbound.some(item => item.type === 'session.tool.success' && item.data.id === 'local-only'));
  assert.equal(f.binary.filter(item => item.target.search === '?phase=upload').length, 5);
  assert.equal(f.binary.filter(item => item.target.search === '?phase=commit').length, 4);
});

test('OpenCode and backend stream loss and resets clear routes and pending prompts, and cancel generated transfers', async t => {
  const f = await fixture(t);
  const file = join(f.directory, 'photo.png'); writeFileSync(file, png);
  const uploadBegun = Promise.withResolvers(), aborted = Promise.withResolvers();
  await startMatrixTurn(f);
  const firstPrompt = f.prompts[0];
  f.control.binary = (_target, { signal }) => {
    uploadBegun.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason); }, { once: true }));
  };
  emitGeneration(f, 'in-flight');
  await uploadBegun.promise;
  f.subscriptions[0].emit('error', new RelayError('fixture', 'Reconnect fixture'));
  await aborted.promise;
  await until(() => f.subscriptions.length === 2, 'native event reconnection');
  f.control.binary = undefined;
  confirmTurn(f, firstPrompt);
  emitGeneration(f, 'stale-video', generatedVideo, 'msg_reply', 'generate_video');
  await observedSuccess(f, 'stale-video');
  assert.equal(f.active(), null);
  assert.equal(f.uploads.length, 0);
  assert.equal((await f.invoke({ path: file })).roomId, room(agentId));

  await startMatrixTurn(f, 'msg_fresh');
  assert.equal((await f.invoke({ path: file, assistantMessageId: 'msg_fresh' })).roomId, group);
  const fresh = f.prompts.at(-1);
  await replaceBackendStream(t, f);
  confirmTurn(f, fresh, 'msg_fresh');
  emitGeneration(f, 'stale-backend-video', generatedVideo, 'msg_fresh', 'generate_video');
  await observedSuccess(f, 'stale-backend-video');
  assert.equal(f.active('msg_fresh'), null);
  assert.equal(f.uploads.length, 2);
  assert.equal((await f.invoke({ path: file })).roomId, room(agentId));

  const count = f.prompts.length;
  await f.input({ msgtype: 'm.text', body: 'Pending @lisa' }, group);
  await until(() => f.prompts.length > count);
  f.emit('relay.stream.reset', {});
  confirmTurn(f, f.prompts.at(-1));
  emitGeneration(f, 'after-reset-video', generatedVideo, 'msg_reply', 'generate_video');
  await observedSuccess(f, 'after-reset-video');
  assert.equal(f.active(), null);
  assert.equal(f.uploads.length, 3);
  assert.equal(mediaMessages(f).some(item => item.content.msgtype === 'm.video'), false);
  await startMatrixTurn(f, 'msg_new');
  emitGeneration(f, 'new-video', generatedVideo, 'msg_new', 'generate_video');
  await until(() => mediaMessages(f).some(item => item.roomId === group && item.content.msgtype === 'm.video'));
});

test('generated data and experimental responses are bounded before copying or decoding', async () => {
  const uri = `data:image/png;base64,${png.toString('base64')}`;
  const signal = AbortSignal.timeout(1000);
  await assert.rejects(resolveGeneratedMedia({ uri, mime: 'image/png' }, { maxBytes: png.length - 1, signal }), { status: 413 });
  for (const bytes of [new Uint8Array(png), Uint8Array.from(png).buffer, { bytes: png }, { data: new Response(png) }]) {
    const client = { experimental: { media: { get: async () => bytes } } };
    const item = { uri: `media:${'a'.repeat(64)}`, mime: 'image/png' };
    assert.deepEqual((await resolveGeneratedMedia(item, { client, signal })).buffer, png);
  }
});

test('chunked media and blob HTTP downloads cancel when the byte cap is crossed, before the server can send the full response', async t => {
  const requests = [], maxBytes = 100, chunks = 40;
  const server = createServer((req, res) => {
    const record = { url: req.url, auth: req.headers.authorization, sent: 0, closed: Promise.withResolvers() };
    requests.push(record);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    const send = () => {
      res.write(Buffer.alloc(64));
      if (++record.sent === chunks) { clearInterval(timer); res.end(); }
    };
    const timer = setInterval(send, 15);
    res.once('close', () => { clearInterval(timer); record.closed.resolve(); });
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');
  const fetchMedia = openCodeMediaFetcher(`http://127.0.0.1:${server.address().port}`, 'Basic fixture');
  const client = { experimental: { media: { get: () => assert.fail('SDK buffered the response') },
    blob: { content: () => assert.fail('SDK buffered the response') } } };
  const hash = 'f'.repeat(64);
  for (const [item, path] of [[{ uri: `media:${hash}`, mime: 'image/png' }, `/api/experimental/media/${hash}`],
    [{ blobID: 'blob_with space', mime: 'video/mp4' }, '/api/experimental/blob/blob_with%20space/content']]) {
    const signal = AbortSignal.timeout(2000);
    await assert.rejects(resolveGeneratedMedia(item, { client, fetchMedia, signal, maxBytes }), { status: 413, code: 'media_too_large' });
    const record = requests.at(-1);
    assert.equal(record.url, path);
    assert.equal(record.auth, 'Basic fixture');
    await record.closed.promise;
    assert.ok(record.sent >= 2 && record.sent < chunks, `HTTP stream cancelled after ${record.sent}/${chunks} chunks`);
  }
  let cancelled = false;
  const body = new ReadableStream({ pull: controller => controller.enqueue(new Uint8Array(64)), cancel: () => { cancelled = true; } });
  await assert.rejects(resolveGeneratedMedia({ blobID: 'blob_1', mime: 'video/mp4' }, { maxBytes,
    client: { experimental: { blob: { content: async () => body } } } }), { status: 413 });
  assert.equal(cancelled, true);
});
