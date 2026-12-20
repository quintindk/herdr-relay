import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startBackend } from '../src/backend-service.mjs';
import { loadMatrixConfig, redactMatrixConfig } from '../src/matrix-config.mjs';
import { MatrixMediaStore, detectMediaMime, extractMediaCaption, matrixMediaId, matrixMsgtypeForMime, mediaKindFor,
  parseImageDimensions, sanitizeMediaFilename } from '../src/matrix-media.mjs';
import { buildMediaMessageContent } from '../src/matrix-protocol.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { isNodeStreamAction } from '../src/node-stream.mjs';
import { normaliseBackendRoute, safeErrorCode, safeRoute } from '../src/telemetry-policy.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0yQAAAAASUVORK5CYII=', 'base64');
const gif = Buffer.from('47494638396111001300000000', 'hex');
const jpeg = Buffer.from('ffd8ffe000044a46ffffc2000b080013001101011100ffd9', 'hex');
const webp = Buffer.from('524946461600000057454250565038580a00000000000000100000120000', 'hex');
const webpL = Buffer.from('5249464612000000574542505650384c050000002f1080040000', 'hex');
const webpLossy = Buffer.from('524946461600000057454250565038200a0000000000009d012a11001300', 'hex');
const mp4 = Buffer.from('00000018667479706d7034320000000069736f6d6d703432', 'hex');
const pdf = Buffer.from('%PDF-1.7');
const plain = Buffer.from('just some text');
const html = Buffer.from('<html><script>void 0</script></html>');
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="void 0"/>');
const spoofedMedia = [[plain, 'image/jpeg', 'text.jpg'], [plain, 'video/mp4', 'text.mp4'], [html, 'image/jpeg', 'html.jpg'],
  [html, 'video/mp4', 'html.mp4'], [svg, 'image/svg+xml', 'image.svg'], [svg, 'video/mp4', 'image.mp4'],
  [Buffer.from('const example = 1;'), 'application/javascript', 'example.jpg'],
  [Buffer.from('<!doctype html><body>test'), 'text/html', 'page.svg']];
const serverName = 'matrix.test';
const mxid = username => `@${username}:${serverName}`;
const ownerMxid = mxid('quintin');
const owner = { type: 'user', id: 'owner' };
const config = { enabled: true, serverName, ownerMxid, asToken: 'test-appservice-token', hsToken: 'test-homeserver-token', appservicePort: 0,
  homeserverUrl: 'http://127.0.0.1:1' };
const room = username => `!${username}:${serverName}`;
const thread = '$thread';
const relation = { rel_type: 'm.thread', event_id: thread, is_falling_back: true, 'm.in_reply_to': { event_id: thread } };
const lisaBindingHeaders = { 'X-Relay-Binding-Id': 'binding-lisa', 'X-Relay-Session-Id': 'ses_lisa', 'X-Relay-Binding-Revision': '1' };

const temp = t => {
  const directory = mkdtempSync('/tmp/opencode/matrix-media-');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

async function until(work, deadline = 3000) {
  const end = performance.now() + deadline;
  do {
    const result = work();
    if (result) return result;
    await delay(10);
  } while (performance.now() < end);
  assert.fail('Timed out waiting for fixture event');
}

test('only recognised magic bytes classify media; declarations and extensions cannot spoof bytes', () => {
  for (const [buffer, mime] of [[png, 'image/png'], [jpeg, 'image/jpeg'], [gif, 'image/gif'], [webp, 'image/webp'],
    [mp4, 'video/mp4'], [Buffer.from('00000010667479707174202000000000', 'hex'), 'video/quicktime'],
    [Buffer.from('00000010667479704d34562000000000', 'hex'), 'video/x-m4v'], [Buffer.from('1a45dfa3874282847765626d', 'hex'), 'video/webm'],
    [Buffer.from('1a45dfa38b4282886d6174726f736b61', 'hex'), 'video/x-matroska'],
    [Buffer.from('RIFF0000WAVE'), 'audio/wav'], [Buffer.from('OggS'), 'audio/ogg'], [Buffer.from('ID3'), 'audio/mpeg'],
    [Buffer.from([0xff, 0xfb]), 'audio/mpeg'], [pdf, 'application/pdf']]) {
    assert.equal(detectMediaMime(buffer, 'text/html', 'wrong.zip'), mime);
  }
  for (const [buffer, declaredMime, filename] of [...spoofedMedia,
    [Buffer.from('0000001066747970626f677573000000', 'hex'), 'video/mp4', 'invalid-brand.mp4'],
    [Buffer.from('000000186674797069736f6d00000000', 'hex'), 'video/mp4', 'truncated.mp4'],
    [Buffer.from('1a45dfa387428284786d6c20', 'hex'), 'video/webm', 'invalid.webm'],
    [Buffer.from('1a45dfa3', 'hex'), 'video/webm', 'truncated.webm']]) {
    const mime = detectMediaMime(buffer, declaredMime, filename);
    assert.equal(mime, 'application/octet-stream');
    assert.equal(mediaKindFor(mime), 'file');
    assert.equal(matrixMsgtypeForMime(mime), 'm.file');
  }
  assert.equal(detectMediaMime(plain), 'application/octet-stream');
  assert.equal(sanitizeMediaFilename('C:\\private\\a\u202e\u0000?.png', 'image/png'), 'a.png');
  assert.equal(sanitizeMediaFilename('..', 'image/png'), 'image.png');
  assert.equal(sanitizeMediaFilename(undefined, 'video/mp4'), 'video.mp4');
  assert.equal(sanitizeMediaFilename(undefined), 'attachment.bin');
  assert.equal(sanitizeMediaFilename('photo', 'image/jpeg'), 'photo.jpg');
  const longName = sanitizeMediaFilename(`${'😀'.repeat(100)}.webp`, 'image/webp');
  assert.ok(longName.length <= 120 && longName.endsWith('.webp'));
  assert.doesNotMatch(longName, /\p{Cs}/u);
});

test('PNG, GIF, JPEG and all WebP header variants yield dimensions and tolerate truncation', () => {
  for (const [buffer, mime, width, height, min] of [[png, 'image/png', 1, 1, 24], [gif, 'image/gif', 17, 19, 10],
    [jpeg, 'image/jpeg', 17, 19, 21], [webp, 'image/webp', 17, 19, 30], [webpL, 'image/webp', 17, 19, 25],
    [webpLossy, 'image/webp', 17, 19, 30]]) {
    assert.deepEqual(parseImageDimensions(buffer, mime), { width, height });
    for (let length = 0; length < min; length++) assert.equal(parseImageDimensions(buffer.subarray(0, length), mime), null);
  }
  const corrupt = Buffer.concat([Buffer.from('ffd8', 'hex'), Buffer.alloc(2 * 1024 * 1024, 0xff)]);
  assert.equal(parseImageDimensions(corrupt, 'image/jpeg'), null);
  assert.equal(parseImageDimensions(Buffer.from('ffd8ffe00000ffc0', 'hex'), 'image/jpeg'), null);
  assert.equal(parseImageDimensions(plain, 'application/octet-stream'), null);
  for (const [offset, value] of [[8, 12], [8, 14], [16, 0], [20, 0], [16, 0x80000000], [20, 0x80000000]]) {
    const corruptedPng = Buffer.from(png);
    corruptedPng.writeUInt32BE(value, offset);
    assert.equal(parseImageDimensions(corruptedPng, 'image/png'), null);
  }
  const maxPng = Buffer.from(png);
  maxPng.writeUInt32BE(0x7fffffff, 16);
  maxPng.writeUInt32BE(0x7fffffff, 20);
  assert.deepEqual(parseImageDimensions(maxPng, 'image/png'), { width: 0x7fffffff, height: 0x7fffffff });
});

test('MSC2530 captions and mentions are distinct from filenames; outgoing media keeps the Matrix thread', () => {
  assert.deepEqual(extractMediaCaption({ body: 'photo.png', formatted_body: '@lisa' }),
    { filename: 'photo.png', caption: '', formattedBody: undefined });
  assert.equal(extractMediaCaption({ filename: ' photo.png ', body: 'photo.png' }).caption, '');
  assert.deepEqual(extractMediaCaption({ filename: 'photo.png', body: ' caption ', formatted_body: '<b>caption</b>' }),
    { filename: 'photo.png', caption: 'caption', formattedBody: '<b>caption</b>' });
  assert.equal(extractMediaCaption({ body: ' ' }).filename, 'attachment');
  for (const msgtype of ['m.image', 'm.video', 'm.file']) {
    const input = { msgtype, mxcUrl: 'mxc://matrix.test/media', filename: 'a.png', mimetype: 'image/png', size: 0 };
    assert.deepEqual(buildMediaMessageContent(input), { msgtype, body: 'a.png', filename: 'a.png', url: input.mxcUrl,
      info: { size: 0, mimetype: 'image/png' } });
    assert.deepEqual(buildMediaMessageContent({ ...input, caption: 'Caption', width: 10, height: 20, durationMs: 234.8, threadRoot: thread }),
      { msgtype, body: 'Caption', filename: 'a.png', url: input.mxcUrl, info: { size: 0, mimetype: 'image/png', w: 10, h: 20, duration: 235 },
        'm.relates_to': relation });
  }
  assert.throws(() => buildMediaMessageContent({ msgtype: 'm.text', mxcUrl: 'mxc://matrix.test/media' }), { code: 'invalid_request' });
  assert.throws(() => buildMediaMessageContent({ msgtype: 'm.file', mxcUrl: 'https://matrix.test/media' }), { code: 'invalid_request' });
});

test('media config defaults, limits, redaction and SSE metadata validation', () => {
  const loaded = loadMatrixConfig(config);
  assert.deepEqual(loaded.media, { enabled: true, maxInboundBytes: 25 * 1024 * 1024, maxOutboundBytes: 25 * 1024 * 1024, stagingTtlMs: 900_000 });
  assert.deepEqual(redactMatrixConfig(loaded).media, loaded.media);
  assert.equal(JSON.stringify(redactMatrixConfig(loaded)).includes(config.asToken), false);
  assert.equal(loadMatrixConfig({ ...config, media: { enabled: false } }).media.enabled, false);
  for (const media of [null, { enabled: 'true' }, { maxInboundBytes: 1023 }, { maxOutboundBytes: 100 * 1024 * 1024 + 1 }, { stagingTtlMs: 9999 }]) {
    assert.throws(() => loadMatrixConfig({ ...config, media }), { code: 'invalid_matrix_config' });
  }
  const chat = { type: 'agent.chat', agentId: 'lisa', roomId: room('lisa'), sender: ownerMxid, body: '[Attached image: a.png]' };
  const attachment = { id: 'some-id', name: 'a.png', mime: 'image/png', size: 0, kind: 'image', width: 1, height: 1 };
  assert.equal(isNodeStreamAction(chat), true);
  assert.equal(isNodeStreamAction({ ...chat, attachments: [attachment] }), true);
  for (const attachments of [[], new Array(1), Array(9).fill(attachment), [{ ...attachment, kind: 'audio' }],
    [{ ...attachment, size: -1 }], [{ ...attachment, width: 0 }], [{ ...attachment, durationMs: 1.5 }], [{ ...attachment, name: 'a'.repeat(257) }]]) {
    assert.equal(isNodeStreamAction({ ...chat, attachments }), false);
  }
  assert.equal(isNodeStreamAction({ ...chat, body: '', attachments: [attachment] }), false);
  assert.equal(normaliseBackendRoute('GET', '/v1/matrix/media/opaque?agentId=private'), '/v1/matrix/media/:id');
  assert.equal(safeRoute('/v1/matrix/media/:id'), '/v1/matrix/media/:id');
  assert.equal(normaliseBackendRoute('POST', '/v1/matrix/media/send'), '/v1/matrix/media/send');
  assert.equal(normaliseBackendRoute('POST', '/v1/matrix/media/send?phase=commit'), '/v1/matrix/media/send');
  assert.equal(safeErrorCode('media_too_large'), 'media_too_large');
});

test('staging isolates targets, evicts oldest entries, expires, rejects unsafe files and cleans up', t => {
  const directory = join(temp(t), 'staging');
  let now = 100;
  const store = new MatrixMediaStore({ directory, maxTotalBytes: 6, ttlMs: 1000, now: () => now });
  t.after(() => store.close());
  const target = { nodeId: 'one', agentId: 'lisa' };
  const stage = (value, scope = target) => store.stage({ ...scope, buffer: Buffer.from(value), filename: 'private/x', mime: 'text/plain', kind: 'file' });
  const first = stage('abc');
  assert.match(first.id, matrixMediaId);
  assert.equal(first.name, 'x.txt');
  assert.equal(first.expiresAt, 1100);
  assert.equal(lstatSync(directory).mode & 0o777, 0o700);
  assert.equal(readdirSync(directory).length, 1);
  const file = join(directory, readdirSync(directory)[0]);
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.equal(store.read({ ...target, id: first.id }).buffer.toString(), 'abc');
  assert.throws(() => store.read({ ...target, nodeId: 'two', id: first.id }), { code: 'forbidden', status: 403 });
  assert.throws(() => store.read({ ...target, agentId: 'bart', id: first.id }), { code: 'forbidden', status: 403 });
  assert.throws(() => stage('oversized'), { code: 'media_staging_full', status: 507 });
  assert.equal(existsSync(file), true);
  chmodSync(file, 0o644);
  assert.equal(store.read({ ...target, id: first.id }), null);
  unlinkSync(file);
  const outside = join(directory, 'outside');
  writeFileSync(outside, 'abc', { mode: 0o600 });
  symlinkSync(outside, file);
  assert.equal(store.read({ ...target, id: first.id }), null);
  now += 1;
  const second = stage('second');
  assert.equal(existsSync(file), false);
  assert.equal(store.read({ ...target, id: first.id }), null);
  now = second.expiresAt;
  assert.equal(store.read({ ...target, id: second.id }), null);
  assert.deepEqual(readdirSync(directory), ['outside']);
  stage('last');
  store.close();
  assert.deepEqual(readdirSync(directory), ['outside']);
});

test('disk-backed batch stages one blob and retains it until its final reference is evicted or expires', t => {
  const directory = join(temp(t), 'staging');
  let now = 100;
  const store = new MatrixMediaStore({ directory, maxTotalBytes: 150, ttlMs: 1000, now: () => now });
  t.after(() => store.close());
  const targets = [{ nodeId: 'one', agentId: 'lisa' }, { nodeId: 'two', agentId: 'bart' }, { nodeId: 'one', agentId: 'smithers' }];
  const buffer = Buffer.alloc(100, 4), media = { buffer, filename: 'example.bin', mime: 'application/octet-stream', kind: 'file' };
  const refs = store.stageBatch({ targets, ...media });
  assert.equal(new Set(refs.map(ref => ref.id)).size, 3);
  const [blob] = readdirSync(directory);
  assert.deepEqual(readdirSync(directory), [blob]);
  for (const ref of refs) assert.deepEqual(store.read(ref).buffer, buffer);
  assert.throws(() => store.read({ id: refs[0].id, ...targets[2] }), { code: 'forbidden', status: 403 });
  assert.throws(() => store.stageBatch({ targets, ...media, buffer: Buffer.alloc(151) }), { code: 'media_staging_full', status: 507 });
  assert.deepEqual(readdirSync(directory), [blob]);
  const zeroByteTargets = Array.from({ length: 4094 }, (_, i) => ({ nodeId: 'one', agentId: `empty-${i}` }));
  now++;
  store.stageBatch({ targets: zeroByteTargets, ...media, buffer: Buffer.alloc(0) });
  assert.equal(store.read(refs[0]), null);
  assert.deepEqual(store.read(refs[1]).buffer, buffer);
  assert.deepEqual(store.read(refs[2]).buffer, buffer);
  assert.ok(existsSync(join(directory, blob)));
  now = refs[0].expiresAt;
  assert.equal(store.read(refs[2]), null);
  assert.equal(existsSync(join(directory, blob)), false);
  assert.equal(readdirSync(directory).length, 1);
  store.close();
  assert.deepEqual(readdirSync(directory), []);
});

async function fixture(t, media = {}, { mediaStagingMaxTotalBytes, onDisk = false } = {}) {
  const sent = [], downloads = [], uploads = [], remote = new Map(), actions = [];
  const control = {};
  const hs = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, `Bearer ${config.asToken}`);
      const url = new URL(req.url, 'http://fixture');
      const usr = url.searchParams.get('user_id');
      const path = url.pathname;
      const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      if (path === '/_matrix/media/v3/upload') {
        uploads.push({ usr, filename: url.searchParams.get('filename'), contentType: req.headers['content-type'], buffer });
        if (control.upload) await control.upload();
        return json({ content_uri: `mxc://${serverName}/uploaded${uploads.length}` });
      }
      if (path.startsWith('/_matrix/client/v1/media/download/')) {
        const key = path.split('/').at(-1);
        downloads.push({ key, usr });
        if (key === 'blocked') {
          res.once('close', () => { control.aborted = true; });
          return;
        }
        const item = remote.get(key);
        if (!item) return json({ errcode: 'M_NOT_FOUND' }, 404);
        return res.writeHead(200, { 'Content-Type': item.mime ?? 'application/octet-stream' }).end(item.buffer);
      }
      const route = path.replace('/_matrix/client/v3', '');
      const body = buffer.length ? JSON.parse(buffer.toString()) : null;
      if (route === '/register') return json({ user_id: mxid(body.username) });
      if (route === '/createRoom') return json({ room_id: room(usr.slice(1).split(':')[0]) });
      if (route.startsWith('/join/')) return json({ room_id: decodeURIComponent(route.slice(6)) });
      if (route.endsWith('/joined_members')) {
        const joined = control.joinedMembers ? control.joinedMembers(decodeURIComponent(route.split('/')[2]), usr) : [ownerMxid, usr];
        return joined === null ? json({ errcode: 'M_FORBIDDEN' }, 403) : json({ joined: Object.fromEntries(joined.map(user => [user, {}])) });
      }
      if (route.endsWith('/messages')) return json({ chunk: [{ type: 'm.room.message', event_id: '$previous', sender: ownerMxid,
        content: { msgtype: 'm.text', body: 'previous' } }] });
      if (route.includes('/send/m.room.message/')) {
        const eventId = `$sent${sent.length + 1}`;
        sent.push({ content: body, roomId: decodeURIComponent(route.split('/')[2]), usr, eventId });
        return json({ event_id: eventId });
      }
      return json({});
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => hs.listen(0, '127.0.0.1', resolve));
  let backend;
  t.after(async () => {
    await backend?.close();
    await new Promise(resolve => { hs.close(resolve); hs.closeAllConnections(); });
  });
  const matrixConfig = { ...config, homeserverUrl: `http://127.0.0.1:${hs.address().port}`,
    media: { maxInboundBytes: 1024, maxOutboundBytes: 1024, stagingTtlMs: 10_000, ...media } };
  let database = ':memory:';
  if (onDisk) {
    const directory = mkdtempSync('/tmp/opencode/relay-media-config-');
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    writeFileSync(join(directory, 'matrix.json'), JSON.stringify(matrixConfig), { mode: 0o600 });
    database = join(directory, 'backend.sqlite');
  }
  backend = await startBackend({ database, ageOutIntervalMs: 0, mediaStagingMaxTotalBytes, matrixConfig: onDisk ? undefined : matrixConfig });
  const { store, matrixGateway: gateway, streamHub } = backend;
  const ownerToken = store.issueCredential(owner).token;
  const joinNode = (id, roots) => bootstrapNode(store, owner, { key: `join-${id}`, id, name: id, mode: 'roots', roots });
  const one = joinNode('one', ['/trusted/one']), two = joinNode('two', ['/trusted/two']);
  const enrol = (id, nodeId, remote = true, directory = `/trusted/${nodeId}/${id}`) => store.command(owner, { key: `enrol-${id}`, action: 'agent.enrol',
    payload: { id, nodeId, name: id, directory, remote } });
  enrol('lisa', 'one'); enrol('bart', 'one'); enrol('smithers', 'two'); enrol('local', 'one', false);
  enrol('homer', 'two', true, '/untrusted/homer');
  store.command(owner, { key: 'attach-lisa', action: 'agent.attach', payload: { id: 'lisa', expectedBindingRevision: 0,
    conversationId: 'ses_lisa', bindingId: 'binding-lisa', directory: '/trusted/one/lisa' } });
  const connected = new Set(['one', 'two']);
  streamHub.isNodeConnected = nodeId => connected.has(nodeId);
  streamHub.sendToNode = (nodeId, action) => { assert.equal(isNodeStreamAction(action), true); actions.push({ nodeId, ...action }); return { delivered: true }; };
  await gateway.ready;
  await until(() => ['lisa', 'bart', 'smithers', 'homer'].every(id => sent.some(entry => entry.roomId === room(id))));
  let seq = 0;
  const event = (roomId, type, content, extra) => ({ type, event_id: `$owner${++seq}`, sender: ownerMxid, room_id: roomId, content, ...extra });
  const txn = async (...events) => {
    const response = await fetch(`${gateway.url}/transactions/fixture${++seq}`, {
      method: 'PUT', headers: { Authorization: `Bearer ${config.hsToken}` }, body: JSON.stringify({ events }),
    });
    assert.equal(response.status, 200);
  };
  const invite = (roomId, id) => event(roomId, 'm.room.member', { membership: 'invite' }, { state_key: mxid(id) });
  const message = (roomId, body) => event(roomId, 'm.room.message', { msgtype: 'm.text', body });
  const mediaMessage = (roomId, key, content = {}) => event(roomId, 'm.room.message', {
    msgtype: 'm.image', body: 'picture.png', url: `mxc://${serverName}/${key}`, ...content,
  });
  const auth = token => ({ Authorization: `Bearer ${token}` });
  const get = ({ id, agentId = 'lisa', token = one.nodeToken, query } = {}) => fetch(
    `${backend.origin}/v1/matrix/media/${id}?${query ?? new URLSearchParams({ agentId })}`, { headers: auth(token) });
  const post = (buffer, query, token = ownerToken, headers = {}) => {
    let raw = typeof query === 'string' ? query : new URLSearchParams(query).toString();
    const nodeHeaders = token === one.nodeToken || token === two.nodeToken ? { ...lisaBindingHeaders } : {};
    if (nodeHeaders['X-Relay-Binding-Id'] && !headers['X-Relay-Agent-Id']) {
      // Move only the agent ID. Leave malformed query escapes intact for the parser tests.
      raw = raw.split('&').filter(pair => {
        const match = /^agentId=([a-z]+)$/.exec(pair);
        if (!match) return true;
        nodeHeaders['X-Relay-Agent-Id'] = match[1]; return false;
      }).join('&');
    }
    return fetch(`${backend.origin}/v1/matrix/media/send?${raw}`, { method: 'POST', body: buffer,
      headers: { ...auth(token), 'Content-Type': 'application/octet-stream', ...nodeHeaders, ...headers } });
  };
  const commit = (body, token = one.nodeToken, headers) => fetch(`${backend.origin}/v1/matrix/media/send?phase=commit`, {
    method: 'POST', headers: { ...auth(token), 'Content-Type': 'application/json', 'X-Relay-Agent-Id': 'lisa', ...lisaBindingHeaders, ...headers },
    body: JSON.stringify(body),
  });
  return { backend, store, gateway, one, two, ownerToken, actions, sent, remote, downloads, uploads, control, txn, invite, message, mediaMessage, get, post, commit, connected };
}

test('inbound Matrix DM media dispatches scoped metadata and GET serves private binary bytes', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t);
  assert.equal((await (await fetch(`${f.backend.origin}/v1/info`, { headers: { Authorization: `Bearer ${f.ownerToken}` } })).json()).features.matrixMedia, true);
  f.remote.set('image', { buffer: png }); f.remote.set('video', { buffer: mp4 }); f.remote.set('file', { buffer: pdf });
  await f.txn(f.mediaMessage(room('lisa'), 'image', { filename: '../p.png', body: 'Caption', 'm.relates_to': relation }),
    f.mediaMessage(room('lisa'), 'video', { msgtype: 'm.video', body: 'clip.mp4', info: { w: 20, h: 30, duration: 42 } }),
    f.mediaMessage(room('lisa'), 'file', { msgtype: 'm.file', body: 'report.pdf' }));
  await until(() => f.actions.length === 3);
  const [image, video, file] = f.actions;
  const { id } = image.attachments[0];
  assert.deepEqual(image.attachments, [{ id, name: 'p.png', mime: 'image/png', size: png.length, kind: 'image', width: 1, height: 1 }]);
  assert.equal(image.body, 'Caption');
  assert.equal(image.threadRootId, thread);
  assert.equal(video.body, '[Attached video: clip.mp4]');
  assert.deepEqual(video.attachments[0], { id: video.attachments[0].id, mime: 'video/mp4', name: 'clip.mp4', size: mp4.length,
    kind: 'video', width: 20, height: 30, durationMs: 42 });
  assert.equal(file.body, '[Attached file: report.pdf]');
  const response = await f.get({ id });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('content-length'), String(png.length));
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  for (const options of [{ agentId: 'bart' }, { token: f.two.nodeToken }, { token: f.two.nodeToken, agentId: 'smithers' }, { token: f.ownerToken }]) {
    assert.equal((await f.get({ id, ...options })).status, 403);
  }
  assert.equal((await f.get({ id, query: 'agentId=lisa&agentId=bart' })).status, 400);
  assert.equal((await f.get({ id, query: 'agentId=lisa&extra=x' })).status, 400);
  assert.equal((await f.get({ id, query: '' })).status, 400);
  now += 10_001;
  assert.equal((await f.get({ id })).status, 404);
});

test('shared-room routing uses caption mentions, stages separate references and never downloads for an unknown target', async t => {
  const f = await fixture(t), group = room('group');
  f.remote.set('image', { buffer: png });
  f.remote.set('video', { buffer: mp4 });
  f.remote.set('file', { buffer: pdf });
  await f.txn(f.invite(group, 'lisa'), f.invite(group, 'smithers'),
    f.mediaMessage(group, 'image', { filename: 'image.png', body: 'Look @smithers',
      formatted_body: '<a href="https://matrix.to/#/%40lisa%3Amatrix.test">Lisa</a>' }),
    f.mediaMessage(group, 'video', { msgtype: 'm.video', body: 'clip.mp4', formatted_body: '<a href="https://matrix.to/#/@lisa:matrix.test">Lisa</a>' }),
    f.mediaMessage(group, 'file', { msgtype: 'm.file', filename: 'file.pdf', body: 'For @lisa' }),
    f.mediaMessage(group, 'unknown', { filename: 'file.png', body: 'For @nobody' }),
    f.message(group, 'After media'));
  await until(() => f.actions.length === 5);
  assert.deepEqual(f.downloads.map(item => item.key), ['image', 'video', 'file']);
  const [lisa, smithers, defaultAgent, explicit] = f.actions;
  assert.deepEqual([lisa.agentId, smithers.agentId, defaultAgent.agentId, explicit.agentId], ['lisa', 'smithers', 'smithers', 'lisa']);
  assert.equal(defaultAgent.body, '[Attached video: clip.mp4]');
  assert.equal(explicit.body, 'For @lisa');
  assert.equal(lisa.context[0].body, 'previous');
  assert.notEqual(lisa.attachments[0].id, smithers.attachments[0].id);
  assert.equal((await f.get({ id: lisa.attachments[0].id, token: f.two.nodeToken, agentId: 'smithers' })).status, 403);
  assert.equal((await f.get({ id: smithers.attachments[0].id, token: f.two.nodeToken, agentId: 'smithers' })).status, 200);
});

test('a 100-byte shared-room attachment fits a 150-byte staging quota for three targets without self-eviction', async t => {
  const f = await fixture(t, {}, { mediaStagingMaxTotalBytes: 150 }), group = room('group');
  const buffer = Buffer.alloc(100, 11);
  f.remote.set('shared', { buffer });
  f.remote.set('oversize', { buffer: Buffer.alloc(151) });
  const message = { msgtype: 'm.file', filename: 'shared.bin', body: 'For @lisa @bart @smithers' };
  await f.txn(...['lisa', 'bart', 'smithers'].map(id => f.invite(group, id)), f.mediaMessage(group, 'shared', message));
  await until(() => f.actions.length === 3);
  const ids = f.actions.map(chat => chat.attachments[0].id);
  assert.equal(new Set(ids).size, 3);
  await f.txn(f.mediaMessage(group, 'oversize', message));
  await until(() => f.sent.some(item => item.roomId === group && item.content.body === 'Could not deliver the Matrix attachment.'));
  assert.equal(f.actions.length, 3);
  for (const chat of f.actions) {
    const token = chat.nodeId === 'one' ? f.one.nodeToken : f.two.nodeToken;
    const response = await f.get({ id: chat.attachments[0].id, agentId: chat.agentId, token });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), buffer);
  }
  const lisa = f.actions.find(chat => chat.agentId === 'lisa');
  assert.equal((await f.get({ id: lisa.attachments[0].id, agentId: 'bart' })).status, 403);
  assert.equal((await f.get({ id: lisa.attachments[0].id, agentId: 'smithers', token: f.two.nodeToken })).status, 403);
});

test('inbound Matrix events and outbound uploads classify spoofed media as binary files', async t => {
  const f = await fixture(t), dm = room('lisa');
  for (const [i, [buffer, mime, filename]] of spoofedMedia.entries()) {
    f.remote.set(`spoof${i}`, { buffer, mime });
    await f.txn(f.mediaMessage(dm, `spoof${i}`, { msgtype: mime.startsWith('video/') ? 'm.video' : 'm.image', body: filename,
      info: { mimetype: mime } }));
    const outbound = await f.post(buffer, { agentId: 'lisa', filename, mimetype: mime }, f.ownerToken, { 'Content-Type': mime });
    assert.equal(outbound.status, 200);
    const result = await outbound.json();
    assert.equal(result.msgtype, 'm.file');
    assert.equal(result.mimetype, 'application/octet-stream');
  }
  await until(() => f.actions.length === spoofedMedia.length);
  for (const chat of f.actions) {
    const [attachment] = chat.attachments;
    assert.equal(attachment.mime, 'application/octet-stream');
    assert.equal(attachment.kind, 'file');
    assert.equal(chat.body, `[Attached file: ${attachment.name}]`);
    const staged = await f.get({ id: attachment.id });
    assert.equal(staged.headers.get('content-type'), 'application/octet-stream');
    assert.equal(staged.headers.get('x-content-type-options'), 'nosniff');
    await staged.arrayBuffer();
  }
  assert.ok(f.uploads.every(upload => upload.contentType === 'application/octet-stream'));
  assert.equal(f.sent.filter(item => item.content.msgtype === 'm.file').length, spoofedMedia.length);
});

test('inbound and outbound dimensions trust image headers and bound declared video sizes', async t => {
  const f = await fixture(t), dm = room('lisa');
  const malformedPng = png.subarray(0, 20);
  const image2x3 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAC0lEQVR4nGNgwAIAABUAAapll8QAAAAASUVORK5CYII=', 'base64');
  const cases = [
    [malformedPng, 'image', 0x80000000, 0x80000000, undefined, undefined],
    [malformedPng, 'image', 640, 480, undefined, undefined],
    [image2x3, 'image', 9999999999, 9999999999, 2, 3],
    [mp4, 'video', 0x80000000, 1080, undefined, 1080],
    [mp4, 'video', 0, 1.5, undefined, undefined],
    [mp4, 'video', 1920, 1080, 1920, 1080],
  ];
  for (const [i, [buffer, kind, w, h, width, height]] of cases.entries()) {
    const key = `dimensions-${i}`;
    f.remote.set(key, { buffer });
    await f.txn(f.mediaMessage(dm, key, { msgtype: `m.${kind}`, info: { w, h } }));
    const chat = await until(() => f.actions[i]);
    assert.equal(chat.type, 'agent.chat');
    assert.equal(chat.attachments[0].kind, kind);
    assert.equal(chat.attachments[0].width, width);
    assert.equal(chat.attachments[0].height, height);

    const response = await f.post(buffer, { agentId: 'lisa', width: w, height: h });
    assert.equal(response.status, 200);
    await response.json();
    const { info, msgtype } = f.sent.at(-1).content;
    assert.equal(msgtype, `m.${kind}`);
    assert.equal(info.w, width);
    assert.equal(info.h, height);
  }
});

test('on-disk matrix.json enables the same HTTP header allowance as in-memory configuration', async t => {
  const f = await fixture(t, {}, { onDisk: true });
  const caption = '漢'.repeat(4000);
  const response = await f.post(png, { agentId: 'lisa' }, f.ownerToken, { 'X-Relay-Caption': encodeURIComponent(caption) });
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(f.sent.at(-1).content.body, caption);
});

test('Matrix rejects unroutable, encrypted and oversized media and /stop aborts in-flight download', async t => {
  const f = await fixture(t), dm = room('lisa');
  f.remote.set('big', { buffer: Buffer.alloc(1025) });
  await f.txn(f.mediaMessage(room('unbound'), 'never'), f.mediaMessage(room('inbox'), 'never'),
    f.mediaMessage(dm, 'never', { url: undefined, file: { url: `mxc://${serverName}/encrypted` }, 'm.relates_to': relation }),
    f.mediaMessage(dm, 'never', { info: { size: 1025 } }), f.mediaMessage(dm, 'big'), f.mediaMessage(dm, 'blocked'));
  await until(() => f.downloads.some(item => item.key === 'blocked'));
  const encrypted = f.sent.find(item => item.content.body.startsWith('Encrypted Matrix media'));
  assert.deepEqual(encrypted.content['m.relates_to'], relation);
  assert.equal(f.sent.filter(item => item.content.body.includes('1024-byte limit')).length, 2);
  assert.ok(f.sent.some(item => item.content.body.startsWith('Media attachments in #inbox')));
  await f.txn(f.message(dm, '/stop'));
  await until(() => f.control.aborted && f.sent.some(item => item.content.body === '[stopped queued messages]'));
  assert.deepEqual(f.downloads.map(item => item.key), ['big', 'blocked']);
  assert.deepEqual(f.actions.map(item => item.type), ['agent.stop']);
  f.connected.delete('one');
  await f.txn(f.mediaMessage(dm, 'offline'));
  await until(() => f.sent.some(item => item.content.body.includes('currently offline')));
  assert.equal(f.downloads.some(item => item.key === 'offline'), false);
});

test('outbound binary API sends m.image, m.video and m.file to authorised rooms only', async t => {
  const f = await fixture(t), group = room('group');
  await f.txn(f.invite(group, 'lisa'), f.invite(group, 'smithers'), f.message(group, '@lisa ready'));
  await until(() => f.actions.some(item => item.roomId === group));
  const image = await f.post(png, {}, f.ownerToken, { 'X-Relay-Agent-Id': 'lisa', 'X-Relay-Thread-Root-Id': thread,
    'X-Relay-Filename': encodeURIComponent('/private/bild😀'), 'X-Relay-Caption': `base64:${Buffer.from('By die see').toString('base64')}` });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('cache-control'), 'no-store');
  const result = await image.json();
  assert.deepEqual(result, { eventId: result.eventId, roomId: room('lisa'), msgtype: 'm.image', mimetype: 'image/png', size: png.length,
    filename: 'bild😀.png', width: 1, height: 1 });
  const video = await f.post(mp4, { agentId: 'lisa', roomId: group, filename: 'test.mp4', durationMs: '999' }, f.ownerToken);
  assert.equal(video.status, 200);
  assert.equal((await video.json()).msgtype, 'm.video');
  const file = await f.post(pdf, { agentId: 'smithers', roomId: group }, f.one.operatorToken);
  assert.equal(file.status, 200);
  assert.equal((await file.json()).msgtype, 'm.file');
  assert.deepEqual(f.uploads.map(upload => upload.buffer), [png, mp4, pdf]);
  assert.deepEqual(f.uploads.map(upload => upload.contentType), ['image/png', 'video/mp4', 'application/pdf']);
  const [sentImage, sentVideo, sentFile] = f.sent.filter(item => item.content.url?.startsWith('mxc://'));
  assert.deepEqual(sentImage.content['m.relates_to'], relation);
  assert.equal(sentImage.content.filename, 'bild😀.png');
  assert.equal(sentImage.content.body, 'By die see');
  assert.equal(sentVideo.content.info.duration, 999);
  assert.equal(sentFile.roomId, group);
  for (const target of [room('smithers'), room('foreign'), room('inbox')]) {
    const refused = await f.post(png, { agentId: 'lisa', roomId: target });
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).code, 'matrix_room_forbidden');
  }
  assert.equal((await f.post(pdf, { agentId: 'local' })).status, 403);
  assert.equal((await f.post(pdf, { agentId: 'smithers', phase: 'upload' }, f.one.nodeToken)).status, 403);
  assert.equal((await f.post(pdf, { agentId: 'homer' }, f.one.operatorToken)).status, 403);
  assert.equal((await f.post(Buffer.alloc(1025), { agentId: 'lisa' })).status, 413);
  assert.equal((await f.post(png, { agentId: 'lisa', durationMs: '0' })).status, 400);
  assert.equal((await f.post(png, { agentId: 'lisa' }, f.one.nodeToken, { 'X-Relay-Agent-Id': 'lisa' })).status, 400);
  assert.equal((await f.post(Buffer.alloc(0), { agentId: 'lisa' })).status, 400);
  const chunked = await new Promise((resolve, reject) => {
    const req = request(`${f.backend.origin}/v1/matrix/media/send?phase=upload`, { method: 'POST', headers: {
      Authorization: `Bearer ${f.one.nodeToken}`, 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked',
      'X-Relay-Agent-Id': 'lisa', ...lisaBindingHeaders,
    } }, async response => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      resolve({ status: response.statusCode, code: JSON.parse(Buffer.concat(chunks)).code });
      req.destroy();
    });
    req.once('error', reject);
    req.setTimeout(3000, () => req.destroy(Error('Oversize response did not arrive before upload completed')));
    req.write(Buffer.alloc(800));
    req.write(Buffer.alloc(250));
  });
  assert.deepEqual(chunked, { status: 413, code: 'media_too_large' });
  assert.equal(f.uploads.length, 3);
});

test('phased node media tickets are scoped, single-use, time limited and recheck DM membership', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t);
  const singleShot = await f.post(png, { agentId: 'lisa' }, f.one.nodeToken);
  assert.equal(singleShot.status, 409);
  assert.equal((await singleShot.json()).code, 'matrix_media_phase_required');
  assert.equal(f.uploads.length, 0);
  const begin = async () => {
    const response = await f.post(png, { agentId: 'lisa', filename: 'photo.png', phase: 'upload' }, f.one.nodeToken);
    assert.equal(response.status, 200);
    return response.json();
  };
  const initialSends = f.sent.length;
  const upload = await begin();
  assert.deepEqual(upload, { ticketId: upload.ticketId, roomId: room('lisa'), msgtype: 'm.image', mimetype: 'image/png',
    size: png.length, filename: 'photo.png' });
  assert.equal(f.sent.length, initialSends);
  assert.equal((await f.commit({ ticketId: upload.ticketId }, f.two.nodeToken)).status, 403);
  const body = { ticketId: upload.ticketId, caption: 'Café 📷', threadRootId: thread };
  const competing = await Promise.all([f.commit(body), f.commit(body)]);
  assert.deepEqual(competing.map(res => res.status).sort(), [200, 404]);
  assert.equal(f.sent.length - initialSends, 1);
  assert.equal(f.sent.at(-1).content.body, body.caption);
  assert.deepEqual(f.sent.at(-1).content['m.relates_to'], relation);

  const membershipTicket = await begin();
  f.control.joinedMembers = (_roomId, usr) => [ownerMxid, usr, mxid('third-party')];
  const refused = await f.commit({ ticketId: membershipTicket.ticketId });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).code, 'matrix_room_forbidden');
  f.control.joinedMembers = undefined;
  assert.equal((await f.commit({ ticketId: membershipTicket.ticketId })).status, 404);

  const expired = await begin();
  now += 120_001;
  const stale = await f.commit({ ticketId: expired.ticketId });
  assert.equal(stale.status, 404);
  assert.equal((await stale.json()).code, 'matrix_media_ticket_invalid');

  const replaced = await begin();
  f.store.command(owner, { key: 'replace-lisa', action: 'agent.attach', payload: { id: 'lisa', directory: '/trusted/one/lisa',
    expectedBindingRevision: 1, bindingId: 'new-binding-lisa', conversationId: 'ses_new_lisa' } });
  assert.equal((await f.commit({ ticketId: replaced.ticketId })).status, 409);
  assert.equal((await f.commit({ ticketId: replaced.ticketId }, f.one.nodeToken, {
    'X-Relay-Binding-Id': 'new-binding-lisa', 'X-Relay-Session-Id': 'ses_new_lisa', 'X-Relay-Binding-Revision': '2',
  })).status, 404);
  assert.equal(f.sent.length - initialSends, 1);
});

test('outbound Matrix media fails closed on live membership before upload and again before send', async t => {
  const f = await fixture(t), dm = room('lisa'), group = room('group'), lisaMxid = mxid('lisa'), extra = mxid('outsider');
  await f.txn(f.invite(group, 'lisa'), f.invite(group, 'smithers'), f.message(group, '@lisa ready'));
  await until(() => f.actions.some(item => item.roomId === group));
  const confirmations = [], joined = new Map([[dm, [ownerMxid, lisaMxid, extra]], [group, [ownerMxid, mxid('smithers')]]]);
  f.control.joinedMembers = (roomId, usr) => { confirmations.push({ roomId, usr }); return joined.get(roomId); };
  async function refused(roomId = dm) {
    const response = await f.post(png, { agentId: 'lisa', roomId });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'matrix_room_forbidden');
  }
  await refused();
  assert.deepEqual(confirmations.splice(0), [{ roomId: dm, usr: lisaMxid }]);
  assert.equal(f.uploads.length, 0);

  // The backend still tracks this shared membership, but the live homeserver does not.
  await refused(group);
  assert.deepEqual(confirmations.splice(0), [{ roomId: group, usr: lisaMxid }]);
  joined.set(group, [lisaMxid, mxid('smithers')]);
  await refused(group);
  assert.equal(f.uploads.length, 0);
  joined.set(group, null);
  await refused(group);
  assert.equal(f.uploads.length, 0);
  confirmations.length = 0;

  joined.set(dm, [ownerMxid, lisaMxid]);
  f.control.upload = () => joined.set(dm, [ownerMxid, lisaMxid, extra]);
  const previousSends = f.sent.length;
  await refused();
  assert.equal(f.uploads.length, 1);
  assert.deepEqual(confirmations, [{ roomId: dm, usr: lisaMxid }, { roomId: dm, usr: lisaMxid }]);
  assert.equal(f.sent.length, previousSends);
});

test('outbound header and query metadata reject invalid percent escapes and UTF-8 and preserve Unicode', async t => {
  const f = await fixture(t);
  for (const broken of ['%ZZ', '%2', '%FF', '%C0%AF']) {
    for (const field of ['filename', 'caption']) {
      const query = await f.post(png, `agentId=lisa&${field}=${broken}`);
      assert.equal(query.status, 400);
      assert.equal((await query.json()).code, 'invalid_query');
      const header = await f.post(png, { agentId: 'lisa' }, f.ownerToken, { [`X-Relay-${field}`]: broken });
      assert.equal(header.status, 400);
      assert.equal((await header.json()).code, 'invalid_request');
    }
  }
  for (const brokenKey of ['%FF', '%ZZ']) {
    const response = await f.post(png, `agentId=lisa&${brokenKey}=x`);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'invalid_query');
  }
  assert.equal(f.uploads.length, 0);
  const caption = 'Café — résumé 📷 + plus', filename = 'Café — résumé 📷 + plus.png';
  const query = await f.post(png, { agentId: 'lisa', filename, caption });
  const header = await f.post(png, { agentId: 'lisa' }, f.ownerToken, { 'X-Relay-Filename': encodeURIComponent(filename),
    'X-Relay-Caption': encodeURIComponent(caption) });
  assert.equal(query.status, 200);
  assert.equal(header.status, 200);
  for (const response of [query, header]) assert.deepEqual(Buffer.from((await response.json()).filename), Buffer.from(filename));
  for (const upload of f.uploads) assert.deepEqual(Buffer.from(upload.filename), Buffer.from(filename));
  const messages = f.sent.filter(item => item.content.url?.startsWith('mxc://'));
  assert.equal(messages.length, 2);
  for (const { content } of messages) {
    assert.deepEqual(Buffer.from(content.filename), Buffer.from(filename));
    assert.deepEqual(Buffer.from(content.body), Buffer.from(caption));
  }
});

test('outbound media rejects raw non-ASCII and control bytes in headers but accepts encoded Unicode', async t => {
  const f = await fixture(t);
  const latin1Utf8 = Buffer.from('Café', 'utf8').toString('latin1');
  const fields = { 'Filename': 'file', 'Caption': 'caption', 'Agent-Id': 'lisa', 'Room-Id': '!lisa',
    'Thread-Root-Id': '$thread', 'Duration-Ms': '123' };
  for (const [field, prefix] of Object.entries(fields)) {
    for (const value of [`${prefix}${latin1Utf8}`, `${prefix}\tsuffix`]) {
      const query = field === 'Agent-Id' ? '' : '?agentId=lisa';
      // node:http writes these header strings as Latin-1 bytes, without fetch normalisation.
      const response = await new Promise((resolve, reject) => {
        const req = request(`${f.backend.origin}/v1/matrix/media/send${query}`, { method: 'POST', headers: {
          Authorization: `Bearer ${f.one.nodeToken}`, 'Content-Type': 'image/png', 'Content-Length': png.length, [`X-Relay-${field}`]: value,
        } }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.once('error', reject);
          res.once('end', () => resolve({ status: res.statusCode, payload: Buffer.concat(chunks).toString('utf8') }));
        });
        req.once('error', reject);
        req.end(png);
      });
      assert.equal(response.status, 400, field);
      assert.equal(JSON.parse(response.payload).code, 'invalid_request', field);
    }
  }
  assert.equal(f.uploads.length, 0);

  const filename = 'Café.png', caption = 'Café';
  const encodeBase64 = text => `base64:${Buffer.from(text, 'utf8').toString('base64')}`;
  for (const encode of [encodeURIComponent, encodeBase64]) {
    const response = await f.post(png, { agentId: 'lisa' }, f.ownerToken,
      { 'X-Relay-Filename': encode(filename), 'X-Relay-Caption': encode(caption) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).filename, filename);
    const sent = f.sent.at(-1).content;
    assert.equal(sent.filename, filename);
    assert.equal(sent.body, caption);
  }
});

test('disabled and unconfigured Matrix gateways do not advertise media capability', async t => {
  const disabled = await fixture(t, { enabled: false });
  const token = disabled.one.nodeToken;
  const response = await fetch(`${disabled.backend.origin}/v1/info`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await response.json()).features.matrixMedia, false);
  const denied = await disabled.post(png, { agentId: 'lisa' });
  assert.equal(denied.status, 503);
  assert.equal((await denied.json()).code, 'matrix_media_disabled');
  const noMatrix = await startBackend({ database: ':memory:', ageOutIntervalMs: 0 });
  t.after(() => noMatrix.close());
  const { nodeToken } = bootstrapNode(noMatrix.store, owner, { key: 'join', id: 'one', name: 'One', mode: 'localUser' });
  noMatrix.store.command(owner, { key: 'enrol', action: 'agent.enrol', payload: { id: 'lisa', nodeId: 'one', name: 'Lisa', directory: '/test/lisa', remote: true } });
  const read = await fetch(`${noMatrix.origin}/v1/matrix/media/media_00000000-0000-0000-0000-000000000000?agentId=lisa`,
    { headers: { Authorization: `Bearer ${nodeToken}` } });
  assert.equal(read.status, 503);
  assert.equal((await read.json()).code, 'matrix_not_configured');
});
