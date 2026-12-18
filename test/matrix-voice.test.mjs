import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { MatrixClient } from '../src/matrix-client.mjs';
import { initMatrixConfig, loadMatrixConfig } from '../src/matrix-config.mjs';
import { buildVoiceNoteContent } from '../src/matrix-protocol.mjs';
import { DEFAULT_VOICE_STYLE_PROMPT, VOICE_PERSONAS, buildStyleSystemPrompt, resolveVoicePersona } from '../src/matrix-voice-personas.mjs';
import { MatrixVoice, audioFilenameFor, sanitiseSpokenText } from '../src/matrix-voice.mjs';

const serverName = 'matrix.test';
const ownerMxid = `@quintin:${serverName}`;
const agentMxid = `@smithers:${serverName}`;

function baseMatrixConfig(overrides = {}) {
  return {
    enabled: true,
    homeserverUrl: 'http://127.0.0.1:8008',
    serverName,
    ownerMxid,
    asToken: 'fixture-as-token-secret',
    hsToken: 'fixture-hs-token-secret',
    ...overrides,
  };
}

function tempDir(t) {
  const dir = mkdtempSync(join(existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir(), 'matrix-voice-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startServer(t, handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }).end('{}');
      else res.destroy();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function parseMultipart(contentType, buffer) {
  const match = /boundary=([^\s;]+)/i.exec(contentType ?? '');
  assert.ok(match, 'missing multipart boundary');
  const boundary = match[1];
  const delimiter = Buffer.from(`--${boundary}`);
  const parts = [];
  let offset = buffer.indexOf(delimiter);
  assert.ok(offset !== -1, 'missing opening boundary');
  while (offset !== -1) {
    offset += delimiter.length;
    if (buffer.subarray(offset, offset + 2).equals(Buffer.from('--'))) break;
    assert.ok(buffer.subarray(offset, offset + 2).equals(Buffer.from('\r\n')));
    offset += 2;
    const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), offset);
    assert.ok(headerEnd !== -1, 'missing part headers');
    const rawHeaders = buffer.subarray(offset, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const next = buffer.indexOf(Buffer.from(`\r\n--${boundary}`), bodyStart);
    assert.ok(next !== -1, 'missing closing boundary');
    const body = buffer.subarray(bodyStart, next);
    const headers = Object.fromEntries(rawHeaders.split('\r\n').map(line => {
      const idx = line.indexOf(':');
      return [line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim()];
    }));
    const disp = headers['content-disposition'] ?? '';
    const name = /name="([^"]+)"/.exec(disp)?.[1];
    const filename = /filename="([^"]+)"/.exec(disp)?.[1];
    parts.push({ name, filename, contentType: headers['content-type'], body });
    offset = next + 2;
  }
  return parts;
}

test('matrix-config parses optional vox config, defaults, Cloudflare Access inheritance and CLI status redaction', t => {
  const dir = tempDir(t);
  const initResult = initMatrixConfig({ stateDir: dir, homeserverUrl: 'http://127.0.0.1:8008', serverName, ownerMxid });
  const plain = loadMatrixConfig(initResult.configPath);
  assert.equal('vox' in plain, false, 'initMatrixConfig output omits vox');

  const disabled = loadMatrixConfig(baseMatrixConfig({ vox: { enabled: false } }));
  assert.deepEqual(disabled.vox, { enabled: false });

  const defaults = loadMatrixConfig(baseMatrixConfig({ vox: { enabled: true } }));
  assert.deepEqual(defaults.vox, {
    enabled: true,
    baseUrl: 'http://127.0.0.1:8795',
    sttModel: 'bark-3.0-pro',
    sttLanguage: 'en',
    sttKeywords: [],
    ttsFormat: 'ogg',
    maxInputBytes: 25 * 1024 * 1024,
    maxTtsChars: 4000,
    maxConcurrency: 2,
    connectTimeoutMs: 15_000,
    timeoutMs: 300_000,
    echoTranscript: true,
    inboxVoice: true,
    cloudflareAccess: null,
    style: {
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'qwen4-35b-a3b-uncensored',
      apiKey: null,
      timeoutMs: 300_000,
      reasoningEffort: 'medium',
      maxTokens: null,
      cloudflareAccess: null,
      defaultPrompt: null,
      personas: {},
    },
  });
  assert.deepEqual(loadMatrixConfig(defaults), defaults, 'loadMatrixConfig is idempotent');

  const cfFile = join(dir, 'cf-access.env');
  const styleCfFile = join(dir, 'style-cf.env');
  writeFileSync(cfFile, 'export CF_ACCESS_CLIENT_ID="vox-client-id-secret.access"\nCF_ACCESS_CLIENT_SECRET=\'vox-client-secret-value\'\n', { mode: 0o600 });
  writeFileSync(styleCfFile, 'CF_ACCESS_CLIENT_ID=style-client-id.access\nCF_ACCESS_CLIENT_SECRET=style-client-secret\n', { mode: 0o600 });

  const inherited = loadMatrixConfig(baseMatrixConfig({
    vox: {
      enabled: true,
      baseUrl: 'https://voice.quintindk.co.za/',
      sttModel: null,
      sttLanguage: null,
      sttKeywords: ['Herdr', 'Continuwuity'],
      ttsFormat: 'mp3',
      maxInputBytes: 1024,
      maxTtsChars: 600,
      maxConcurrency: 4,
      connectTimeoutMs: 2500,
      timeoutMs: 45_000,
      echoTranscript: false,
      inboxVoice: false,
      cloudflareAccessFile: cfFile,
      style: {
        baseUrl: 'https://lms.quintindk.co.za/v1/',
        model: 'custom-model',
        apiKey: 'style-api-key-secret',
        timeoutMs: 20_000,
        defaultPrompt: 'Short British voice notes.',
        personas: { milhouse: 'Calm infrastructure specialist.' },
      },
    },
  }));
  assert.equal(inherited.vox.baseUrl, 'https://voice.quintindk.co.za');
  assert.equal(inherited.vox.sttModel, null);
  assert.equal(inherited.vox.sttLanguage, null);
  assert.equal(inherited.vox.inboxVoice, false);
  assert.deepEqual(inherited.vox.sttKeywords, ['Herdr', 'Continuwuity']);
  assert.deepEqual(inherited.vox.cloudflareAccess, { clientId: 'vox-client-id-secret.access', clientSecret: 'vox-client-secret-value' });
  assert.deepEqual(inherited.vox.style.cloudflareAccess, inherited.vox.cloudflareAccess, 'style inherits vox CF Access');
  assert.equal(inherited.vox.style.baseUrl, 'https://lms.quintindk.co.za/v1');
  assert.equal(inherited.vox.style.apiKey, 'style-api-key-secret');
  assert.deepEqual(inherited.vox.style.personas, { milhouse: 'Calm infrastructure specialist.' });
  assert.deepEqual(loadMatrixConfig(inherited), inherited, 'loaded CF file config re-loads idempotently');

  const disabledStyleAccess = loadMatrixConfig(baseMatrixConfig({
    vox: {
      enabled: true,
      baseUrl: 'https://voice.quintindk.co.za',
      cloudflareAccess: { clientId: 'id-1', clientSecret: 'sec-1' },
      style: { baseUrl: 'http://192.168.1.20:1234/v1', cloudflareAccess: null },
    },
  }));
  assert.equal(disabledStyleAccess.vox.style.cloudflareAccess, null);

  const overriddenStyleAccess = loadMatrixConfig(baseMatrixConfig({
    vox: {
      enabled: true,
      baseUrl: 'http://[::1]:8795',
      cloudflareAccess: { clientId: 'id-1', clientSecret: 'sec-1' },
      style: { baseUrl: 'http://localhost:1234', cloudflareAccessFile: styleCfFile },
    },
  }));
  assert.deepEqual(overriddenStyleAccess.vox.style.cloudflareAccess, {
    clientId: 'style-client-id.access',
    clientSecret: 'style-client-secret',
  });

  // Invalid configurations
  const partialCfFile = join(dir, 'partial-cf.env');
  writeFileSync(partialCfFile, 'CF_ACCESS_CLIENT_ID=partial-leaked-id.access\n', { mode: 0o600 });
  assert.throws(() => loadMatrixConfig(baseMatrixConfig({ vox: { enabled: true, cloudflareAccessFile: partialCfFile } })), error => {
    assert.equal(error.code, 'invalid_matrix_config');
    assert.equal(error.message.includes('partial-leaked-id.access'), false);
    return true;
  });

  for (const badVox of [
    null,
    'yes',
    { enabled: 'true' },
    { enabled: true, baseUrl: 'ftp://127.0.0.1:8795' },
    { enabled: true, sttModel: '   ' },
    { enabled: true, sttLanguage: '' },
    { enabled: true, sttKeywords: Array.from({ length: 65 }, (_, i) => `kw${i}`) },
    { enabled: true, sttKeywords: ['ok', ''] },
    { enabled: true, ttsFormat: 'aac' },
    { enabled: true, maxInputBytes: 0 },
    { enabled: true, maxInputBytes: 100 * 1024 * 1024 + 1 },
    { enabled: true, maxTtsChars: 99 },
    { enabled: true, maxTtsChars: 16_001 },
    { enabled: true, maxConcurrency: 0 },
    { enabled: true, maxConcurrency: 5 },
    { enabled: true, connectTimeoutMs: 499 },
    { enabled: true, connectTimeoutMs: 120_001 },
    { enabled: true, timeoutMs: 1_800_001 },
    { enabled: true, echoTranscript: 'yes' },
    { enabled: true, cloudflareAccess: { clientId: 'a', clientSecret: 'b' }, cloudflareAccessFile: cfFile },
    { enabled: true, cloudflareAccessFile: join(dir, 'does-not-exist.env') },
    { enabled: true, baseUrl: 'http://voice.example.com', cloudflareAccess: { clientId: 'a', clientSecret: 'b' } },
    { enabled: true, baseUrl: 'https://voice.example.com', cloudflareAccess: { clientId: 'a', clientSecret: 'b' },
      style: { baseUrl: 'http://192.168.1.50:1234/v1' } },
    { enabled: true, style: { model: null } },
    { enabled: true, style: { apiKey: 'bad token with space' } },
    { enabled: true, style: { baseUrl: 'http://192.168.1.50:1234/v1', apiKey: 'secret-key' } },
    { enabled: true, style: { timeoutMs: 500 } },
    { enabled: true, style: { timeoutMs: 1_800_001 } },
    { enabled: true, style: { cloudflareAccess: { clientId: 'a', clientSecret: 'b' }, cloudflareAccessFile: styleCfFile } },
    { enabled: true, style: { personas: { 'Bad Slug': 'Prompt' } } },
    { enabled: true, style: { personas: { constructor: 'Prompt' } } },
    { enabled: true, style: { personas: { lisa: '   ' } } },
  ]) {
    assert.throws(() => loadMatrixConfig(baseMatrixConfig({ vox: badVox })), { code: 'invalid_matrix_config' });
  }
  for (const inboxVoice of ['yes', 1, null]) {
    assert.throws(() => loadMatrixConfig(baseMatrixConfig({ vox: { enabled: true, inboxVoice } })),
      { code: 'invalid_matrix_config', message: /vox\.inboxVoice/ });
  }

  // CLI `matrix status` prints non-secret summary and redacts all secrets.
  const configPath = join(dir, 'matrix-vox.json');
  writeFileSync(configPath, JSON.stringify(baseMatrixConfig({
    vox: {
      enabled: true,
      baseUrl: 'https://voice.quintindk.co.za',
      cloudflareAccessFile: cfFile,
      style: {
        baseUrl: 'https://lms.quintindk.co.za/v1',
        apiKey: 'style-api-key-secret',
      },
    },
  })), { mode: 0o600 });
  const rawStatus = execFileSync(process.execPath, ['src/cli.mjs', 'matrix', 'status', '--matrix-config', configPath], { encoding: 'utf8' });
  const parsed = JSON.parse(rawStatus);
  assert.deepEqual(parsed.vox, {
    enabled: true,
    baseUrl: 'https://voice.quintindk.co.za',
    sttModel: 'bark-3.0-pro',
    sttLanguage: 'en',
    ttsFormat: 'ogg',
    echoTranscript: true,
    inboxVoice: true,
    cloudflareAccess: true,
    style: {
      baseUrl: 'https://lms.quintindk.co.za/v1',
      model: 'qwen4-35b-a3b-uncensored',
      reasoningEffort: 'medium',
      cloudflareAccess: true,
    },
  });
  for (const secret of [
    'fixture-as-token-secret', 'fixture-hs-token-secret', 'style-api-key-secret',
    'vox-client-id-secret.access', 'vox-client-secret-value', cfFile,
  ]) {
    assert.equal(rawStatus.includes(secret), false, `matrix status must not expose ${secret}`);
  }
});

test('matrix-config accepts larger Vox limits and validates style reasoning options', () => {
  const parseVox = (vox = {}) => loadMatrixConfig(baseMatrixConfig({ vox: { enabled: true, ...vox } })).vox;
  const limits = { maxTtsChars: 16_000, connectTimeoutMs: 120_000, timeoutMs: 1_800_000 };
  const parsed = parseVox({ ...limits, style: { timeoutMs: 1_800_000, maxTokens: 1_000_000 } });
  for (const [field, value] of Object.entries(limits)) assert.equal(parsed[field], value);
  assert.equal(parsed.style.timeoutMs, 1_800_000);
  assert.equal(parsed.style.maxTokens, 1_000_000);

  for (const reasoningEffort of ['none', 'low', 'medium', 'high', null]) {
    assert.equal(parseVox({ style: { reasoningEffort } }).style.reasoningEffort, reasoningEffort);
  }
  for (const maxTokens of [1, 4096, null]) {
    assert.equal(parseVox({ style: { maxTokens } }).style.maxTokens, maxTokens);
  }
  for (const [field, values] of Object.entries({
    reasoningEffort: ['auto', 'Medium', '', true, 1, {}],
    maxTokens: [0, -1, 1_000_001, 1.5, '4096', false, [], Number.MAX_SAFE_INTEGER + 1],
  })) {
    for (const value of values) {
      assert.throws(() => parseVox({ style: { [field]: value } }), {
        code: 'invalid_matrix_config',
        message: `Invalid Matrix configuration: vox.style.${field}`,
      });
    }
  }
});

test('MatrixClient downloadMedia and uploadMedia enforce auth, mxc parsing, fallback and size limits', async t => {
  const requests = [];
  const mode = { v1Status: 200, v1Body: Buffer.from('ogg-audio-bytes'), v1Errcode: null, chunked: false, contentLength: null, uploadUri: 'mxc://matrix.test/uploaded123' };
  const hs = await startServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://matrix.test');
    const body = await readBody(req);
    requests.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization, contentType: req.headers['content-type'], body });
    if (req.headers.authorization !== 'Bearer fixture-as-token-secret') {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ errcode: 'M_FORBIDDEN' }));
      return;
    }
    if (url.pathname.startsWith('/_matrix/client/v1/media/download/')) {
      if (mode.v1Status === 302) {
        res.writeHead(302, { Location: 'https://evil.example/steal' }).end();
        return;
      }
      if (mode.v1Status !== 200) {
        res.writeHead(mode.v1Status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ errcode: mode.v1Errcode ?? 'M_NOT_FOUND' }));
        return;
      }
      if (mode.chunked) {
        res.writeHead(200, { 'Content-Type': 'audio/ogg; codecs=opus', 'Transfer-Encoding': 'chunked' });
        res.write(Buffer.alloc(60, 0x61));
        res.write(Buffer.alloc(60, 0x62));
        res.end();
        return;
      }
      const headers = { 'Content-Type': 'audio/ogg' };
      if (mode.contentLength !== null) headers['Content-Length'] = String(mode.contentLength);
      res.writeHead(200, headers).end(mode.v1Body);
      return;
    }
    if (url.pathname.startsWith('/_matrix/media/v3/download/')) {
      res.writeHead(200, { 'Content-Type': 'audio/mp4' }).end(Buffer.from('legacy-m4a'));
      return;
    }
    if (url.pathname === '/_matrix/media/v3/upload') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ content_uri: mode.uploadUri }));
      return;
    }
    res.writeHead(404).end();
  });

  const client = new MatrixClient(loadMatrixConfig(baseMatrixConfig({ homeserverUrl: hs.url })));

  // Owner masquerade guard
  await assert.rejects(client.downloadMedia(ownerMxid, 'mxc://matrix.test/abc'), /cannot masquerade/);
  await assert.rejects(client.uploadMedia(ownerMxid, Buffer.from('x')), /cannot masquerade/);
  assert.equal(requests.length, 0);

  // Invalid mxc URLs
  for (const bad of [
    '', 'https://matrix.test/abc', 'mxc://matrix.test', 'mxc://matrix.test/', 'mxc://matrix.test/a/b',
    'mxc://matrix.test/.', 'mxc://matrix.test/..', 'mxc://matrix.test/%2e%2e', 'mxc://../abc',
    'mxc://matrix.test/clip.ogg', 'mxc://matrix.test/bad%id',
    'mxc://matrix.test/abc?x=1', 'mxc://matrix.test/abc#frag', 'mxc://matrix.test/a b', 'mxc://matrix.test:99999/abc',
  ]) {
    await assert.rejects(client.downloadMedia(agentMxid, bad), /Invalid Matrix media URL/);
  }
  assert.equal(requests.length, 0);

  // Authenticated v1 download
  const downloaded = await client.downloadMedia(agentMxid, 'mxc://matrix.test/clip_1');
  assert.deepEqual(downloaded, { buffer: Buffer.from('ogg-audio-bytes'), contentType: 'audio/ogg', size: 15 });
  assert.equal(requests.at(-1).path, '/_matrix/client/v1/media/download/matrix.test/clip_1');
  assert.equal(requests.at(-1).query, `?user_id=${encodeURIComponent(agentMxid)}`);

  // M_UNRECOGNIZED 404 fallback to v3
  mode.v1Status = 404;
  mode.v1Errcode = 'M_UNRECOGNIZED';
  const beforeFallback = requests.length;
  const fallback = await client.downloadMedia(agentMxid, 'mxc://matrix.test/legacy_1');
  assert.deepEqual(fallback, { buffer: Buffer.from('legacy-m4a'), contentType: 'audio/mp4', size: 10 });
  assert.deepEqual(requests.slice(beforeFallback).map(r => r.path), [
    '/_matrix/client/v1/media/download/matrix.test/legacy_1',
    '/_matrix/media/v3/download/matrix.test/legacy_1',
  ]);

  // M_NOT_FOUND 404 does NOT fall back
  mode.v1Status = 404;
  mode.v1Errcode = 'M_NOT_FOUND';
  const beforeNotFound = requests.length;
  await assert.rejects(client.downloadMedia(agentMxid, 'mxc://matrix.test/missing'), /HTTP 404/);
  assert.equal(requests.length - beforeNotFound, 1);

  // Redirect rejected
  mode.v1Status = 302;
  await assert.rejects(client.downloadMedia(agentMxid, 'mxc://matrix.test/redir'), /request failed/);

  // Content-Length > maxBytes rejected
  mode.v1Status = 200;
  mode.contentLength = 500;
  mode.v1Body = Buffer.alloc(500, 0x78);
  await assert.rejects(client.downloadMedia(agentMxid, 'mxc://matrix.test/big', { maxBytes: 100 }), { code: 'media_too_large' });

  // Chunked stream > maxBytes rejected
  mode.contentLength = null;
  mode.chunked = true;
  await assert.rejects(client.downloadMedia(agentMxid, 'mxc://matrix.test/chunked', { maxBytes: 100 }), { code: 'media_too_large' });

  // Upload media success & invalid URI rejection
  const audio = Buffer.from('OggS-fake-opus-payload');
  const uploaded = await client.uploadMedia(agentMxid, audio, { contentType: 'audio/ogg', filename: 'reply.ogg' });
  assert.deepEqual(uploaded, { contentUri: 'mxc://matrix.test/uploaded123' });
  assert.equal(requests.at(-1).path, '/_matrix/media/v3/upload');
  assert.equal(requests.at(-1).query, `?filename=reply.ogg&user_id=${encodeURIComponent(agentMxid)}`);
  assert.equal(requests.at(-1).contentType, 'audio/ogg');
  assert.deepEqual(requests.at(-1).body, audio);

  for (const badUri of ['https://not-mxc.example/file', 'mxc://matrix.test/clip.ogg', 'mxc://matrix.test/bad%id']) {
    mode.uploadUri = badUri;
    await assert.rejects(client.uploadMedia(agentMxid, audio), /valid media URI/);
  }
});

test('MatrixClient getJoinedMembers enforces auth, validates joined payload and supports abort signal', async t => {
  const calls = [];
  const mode = { status: 200, payload: { joined: { [ownerMxid]: {}, [agentMxid]: {} } }, hold: null };
  const hs = await startServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://matrix.test');
    calls.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization });
    if (mode.hold) {
      const held = mode.hold;
      await held();
      if (res.destroyed || res.writableEnded) return;
    }
    res.writeHead(mode.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(mode.payload));
  });
  const client = new MatrixClient(loadMatrixConfig(baseMatrixConfig({ homeserverUrl: hs.url })));

  await assert.rejects(client.getJoinedMembers(ownerMxid, '!dm:matrix.test'), /cannot masquerade/);
  await assert.rejects(client.getJoinedMembers('', '!dm:matrix.test'), /must be a user ID/);
  assert.equal(calls.length, 0);

  const members = await client.getJoinedMembers(agentMxid, '!dm:matrix.test');
  assert.deepEqual(members.sort(), [ownerMxid, agentMxid].sort());
  assert.equal(calls.at(-1).path, '/_matrix/client/v3/rooms/!dm%3Amatrix.test/joined_members');
  assert.equal(calls.at(-1).query, `?user_id=${encodeURIComponent(agentMxid)}`);

  for (const bad of [{}, { joined: null }, { joined: [] }, { joined: 'invalid' }]) {
    mode.payload = bad;
    await assert.rejects(client.getJoinedMembers(agentMxid, '!dm:matrix.test'), /invalid room membership/);
  }

  const abort = new AbortController();
  abort.abort();
  await assert.rejects(client.getJoinedMembers(agentMxid, '!dm:matrix.test', { signal: abort.signal }), /request failed/);
});

test('buildVoiceNoteContent produces MSC3245 voice message events with optional duration and thread relation', () => {
  assert.deepEqual(buildVoiceNoteContent({ mxcUrl: 'mxc://matrix.test/v1', size: 4096, durationMs: 3456.7 }), {
    msgtype: 'm.audio',
    body: 'Voice message',
    url: 'mxc://matrix.test/v1',
    info: { mimetype: 'audio/ogg', size: 4096, duration: 3457 },
    'org.matrix.msc1767.audio': { duration: 3457 },
    'org.matrix.msc3245.voice': {},
  });

  for (const invalidDuration of [undefined, null, 0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(buildVoiceNoteContent({ mxcUrl: 'mxc://matrix.test/v2', size: 512, durationMs: invalidDuration, mimetype: 'audio/mpeg' }), {
      msgtype: 'm.audio',
      body: 'Voice message',
      url: 'mxc://matrix.test/v2',
      info: { mimetype: 'audio/mpeg', size: 512 },
      'org.matrix.msc1767.audio': {},
      'org.matrix.msc3245.voice': {},
    });
  }

  const threaded = buildVoiceNoteContent({ mxcUrl: 'mxc://matrix.test/v3', size: 1024, durationMs: 1200, threadRoot: '$root1' });
  assert.deepEqual(threaded['m.relates_to'], {
    rel_type: 'm.thread',
    event_id: '$root1',
    is_falling_back: true,
    'm.in_reply_to': { event_id: '$root1' },
  });
});

test('voice personas cover all eleven characters, honour overrides and enforce ZONOS3-safe prompts', () => {
  assert.equal(Object.keys(VOICE_PERSONAS).length, 11);
  for (const name of ['lisa', 'skinner', 'barney', 'smithers', 'otto', 'lenny', 'homer', 'frink', 'carl', 'bob', 'bart']) {
    assert.equal(typeof VOICE_PERSONAS[name], 'string');
    assert.ok(VOICE_PERSONAS[name].length > 40, `${name} persona is descriptive`);
    assert.doesNotMatch(VOICE_PERSONAS[name], /\*[^*]+\*|<[^>]+>/, `${name} persona has no stage tags`);
  }
  assert.match(VOICE_PERSONAS.lisa, /moral conviction|environmentalism|systemic fairness/i);
  assert.match(VOICE_PERSONAS.skinner, /Vietnam-era|Mother-adjacent|Needless to say/);
  assert.match(VOICE_PERSONAS.barney, /Duff beer/);
  assert.match(VOICE_PERSONAS.barney, /slurred, rambling/);
  assert.match(VOICE_PERSONAS.barney, /lucid/);
  assert.match(VOICE_PERSONAS.smithers, /nervous perfectionism|contingencies/);
  assert.match(VOICE_PERSONAS.otto, /gnarly.*bogus|heavy-metal gear|ready to shred/);
  assert.match(VOICE_PERSONAS.lenny, /cooling towers|blue-collar|misplaced optimism/);
  assert.match(VOICE_PERSONAS.homer, /D'oh!.*Woo-hoo!/);
  assert.match(VOICE_PERSONAS.frink, /glavin.*hoyvin-mayvin.*mm-hai/);
  assert.match(VOICE_PERSONAS.carl, /grounded, dry, pragmatic|voice of reason/);
  assert.match(VOICE_PERSONAS.bob, /Sideshow Bob.*Shakespearean stage|Latinate phrasing/);
  assert.match(VOICE_PERSONAS.bart, /Eat my shorts.*Ay, caramba!/);
  assert.match(VOICE_PERSONAS.bart, /ten-year-old/);

  assert.equal(resolveVoicePersona('LISA'), VOICE_PERSONAS.lisa);
  assert.equal(resolveVoicePersona('BOB'), VOICE_PERSONAS.bob);
  assert.equal(resolveVoicePersona('BART'), VOICE_PERSONAS.bart);
  assert.equal(resolveVoicePersona('unknown-agent'), DEFAULT_VOICE_STYLE_PROMPT);
  assert.equal(resolveVoicePersona('toString'), DEFAULT_VOICE_STYLE_PROMPT);
  assert.equal(resolveVoicePersona('unknown-agent', { defaultPrompt: 'Custom default.' }), 'Custom default.');
  assert.equal(resolveVoicePersona('lisa', { defaultPrompt: 'Custom default.' }), VOICE_PERSONAS.lisa);
  assert.equal(resolveVoicePersona('lisa', { personas: { lisa: 'Override Lisa.' } }), 'Override Lisa.');
  assert.equal(resolveVoicePersona('milhouse', { personas: { milhouse: 'Infra persona.' } }), 'Infra persona.');

  const options = { persona: VOICE_PERSONAS.smithers, agentName: 'Smithers' };
  const prompt = buildStyleSystemPrompt(options);
  for (const maxTtsChars of [750, 1000, 4000, 16_000]) {
    assert.equal(buildStyleSystemPrompt({ ...options, maxTtsChars }), prompt);
  }
  assert.match(prompt, /Smithers/);
  assert.doesNotMatch(prompt, /\b\d+\b/);
  assert.match(prompt, /full written reply is already visible in the chat/i);
  assert.match(prompt, /spoken summary in character.*two to five sentences.*headline outcome, key takeaways.*questions or decisions/i);
  assert.match(prompt, /do not recite.*or count characters/i);
  assert.match(prompt, /stay faithful.*never invent facts or claims/i);
  assert.match(prompt, /pure spoken prose/i);
  assert.match(prompt, /stage directions/i);
});

test('audioFilenameFor preserves extensions, maps MIME types and blocks header injection', () => {
  assert.equal(audioFilenameFor('audio/ogg; codecs=opus', undefined, 'Voice message'), 'audio.ogg');
  assert.equal(audioFilenameFor('audio/mp4', undefined, 'Voice message'), 'audio.m4a');
  assert.equal(audioFilenameFor('audio/mpeg', undefined, undefined), 'audio.mp3');
  assert.equal(audioFilenameFor('audio/wav', undefined, undefined), 'audio.wav');
  assert.equal(audioFilenameFor('audio/webm', undefined, undefined), 'audio.webm');
  assert.equal(audioFilenameFor('audio/flac', undefined, undefined), 'audio.flac');
  assert.equal(audioFilenameFor('application/octet-stream', 'note.m4a', 'Voice message'), 'note.m4a');
  assert.equal(audioFilenameFor('application/octet-stream', undefined, 'recording.wav'), 'recording.wav');
  assert.equal(audioFilenameFor('application/octet-stream', '../../evil"\r\nX: 1.ogg', undefined), 'evil-X-1.ogg');
  assert.equal(audioFilenameFor(undefined, undefined, undefined), 'audio.ogg');
});

test('sanitiseSpokenText strips thinking blocks, ZONOS3-unsafe cues, Markdown, emoji, PUA and clips cleanly', () => {
  assert.equal(
    sanitiseSpokenText('<think>internal chain of thought\nmultiple lines</think>All checks passed.'),
    'All checks passed.',
  );
  assert.equal(
    sanitiseSpokenText('Quick update. <think>unclosed trailing thought that hit max_tokens'),
    'Quick update.',
  );
  assert.equal(sanitiseSpokenText('<think>only thinking never closed'), '');

  const messy = [
    '# Deployment Summary',
    '',
    '**All 14 tests passed** on `matrix-voice.mjs`! 🚀 ✅ 🇿🇦',
    '*URRP!* *sighs* [burp] (sighs) (clears throat) <laugh/> <sigh>Done!</sigh>',
    'See [the release notes](https://example.com/releases/1) or https://voice.quintindk.co.za/v1/health.',
    '```js',
    'const secret = 42;',
    '```',
    '| Service | Status |',
    '| --- | --- |',
    '| vox | ok |',
    '- Checked _latency_ (which took about three minutes) for STT (API v1).',
    'Hidden PUA:\uE000\uE123\uF8FF done.',
  ].join('\n');

  const clean = sanitiseSpokenText(messy, 1000);
  assert.doesNotMatch(clean, /<[^>]*>|[*_~`[\]|#]|https?:\/\/|[\uE000-\uF8FF]|[\p{Extended_Pictographic}]/u);
  assert.doesNotMatch(clean, /URRP|sighs|burp|clears throat|const secret/i);
  assert.match(clean, /Deployment Summary/);
  assert.match(clean, /All 14 tests passed/);
  assert.match(clean, /the release notes/);
  assert.match(clean, /which took about three minutes/);
  assert.match(clean, /\(API v1\)/);
  assert.match(clean, /Hidden PUA: done\./);

  // Single-asterisk stage directions are stripped while normal Markdown italics and non-action parens are preserved
  assert.equal(
    sanitiseSpokenText('*URRP!* *BURP!* *GASP* *AHEM* *sigh* *sighs* *deep sigh* *clears throat* (sigh) (clears throat) The build *finally* passed on *all three* nodes!'),
    'The build finally passed on all three nodes!',
  );
  assert.equal(
    sanitiseSpokenText('*laughs* *chuckles* The *API* is *really* fast now.'),
    'The API is really fast now.',
  );
  assert.equal(
    sanitiseSpokenText('Please *do not pause* the deployment.'),
    'Please do not pause the deployment.',
  );
  assert.equal(
    sanitiseSpokenText('We can retry (do not pause).'),
    'We can retry (do not pause).',
  );
  assert.equal(
    sanitiseSpokenText('*DO NOT DEPLOY!* The tests failed.'),
    'DO NOT DEPLOY! The tests failed.',
  );
  assert.equal(
    sanitiseSpokenText('```\n```\nThe deployment failed.'),
    'The deployment failed.',
  );
  assert.equal(
    sanitiseSpokenText('```\n```\nThe deployment failed.\n```sh\necho hi\n```\nTry again.'),
    'The deployment failed. Try again.',
  );
  assert.equal(
    sanitiseSpokenText('Done:\n```ts\nconst x = 1;'),
    'Done:',
  );

  // Sentence boundary clipping
  const twoSentences = 'First sentence finished cleanly. Second sentence keeps going way past the limit.';
  assert.equal(sanitiseSpokenText(twoSentences, 45), 'First sentence finished cleanly.');

  // Word boundary clipping when no sentence boundary fits
  const longSentence = 'The deployment completed successfully across every single region without any errors at all';
  const wordClipped = sanitiseSpokenText(longSentence, 45);
  assert.ok(wordClipped.length <= 45);
  assert.equal(wordClipped, 'The deployment completed successfully across');

  // Hard clip on unbroken token and astral-plane surrogate-pair boundary
  assert.equal(sanitiseSpokenText('abcdefghijklmno', 10), 'abcdefghij');
  assert.equal(sanitiseSpokenText('a'.repeat(4200)), 'a'.repeat(4000));
  assert.equal(sanitiseSpokenText('a'.repeat(4200), 0), 'a'.repeat(4000));
  const astral = sanitiseSpokenText(`${'a'.repeat(9)}\u{20000}tail`, 10);
  assert.equal(astral, 'a'.repeat(9));
  assert.equal(astral.isWellFormed(), true);
});

test('MatrixVoice transcribe sends RFC 7578 multipart, normalises /v1, handles CF Access and non-retryable codes', async t => {
  const seen = [];
  const next = { status: 200, contentType: 'application/json', body: JSON.stringify({ text: '  Hello Quintin  ', language: 'en', duration_s: 2.4 }) };
  const voxServer = await startServer(t, async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (next.status === 302) {
      res.writeHead(302, { Location: 'https://cloudflareaccess.com/login' }).end();
      return;
    }
    res.writeHead(next.status, { 'Content-Type': next.contentType }).end(next.body);
  });

  const voice = new MatrixVoice({
    baseUrl: `${voxServer.url}/v1/`,
    sttModel: 'bark-3.0-pro',
    sttLanguage: 'en',
    sttKeywords: ['Herdr', 'Continuwuity'],
    cloudflareAccess: { clientId: 'cf-id-secret', clientSecret: 'cf-secret-token' },
  });

  const sample = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0xff]);
  const result = await voice.transcribe({ buffer: sample, contentType: 'audio/ogg; codecs=opus', filename: 'voice.ogg' });
  assert.deepEqual(result, { text: 'Hello Quintin', language: 'en', durationSec: 2.4 });

  const call = seen.at(-1);
  assert.equal(call.method, 'POST');
  assert.equal(call.url, '/v1/audio/transcriptions');
  assert.equal(call.headers['cf-access-client-id'], 'cf-id-secret');
  assert.equal(call.headers['cf-access-client-secret'], 'cf-secret-token');
  const parts = parseMultipart(call.headers['content-type'], call.body);
  const byName = Object.fromEntries(parts.map(p => [p.name, p]));
  assert.equal(byName.file.filename, 'voice.ogg');
  assert.equal(byName.file.contentType, 'audio/ogg');
  assert.deepEqual(byName.file.body, sample);
  assert.equal(byName.model.body.toString('utf8'), 'bark-3.0-pro');
  assert.equal(byName.language.body.toString('utf8'), 'en');
  assert.deepEqual(JSON.parse(byName.keywords.body.toString('utf8')), ['Herdr', 'Continuwuity']);
  assert.equal(byName.response_format.body.toString('utf8'), 'json');

  // Omit model, language and keywords when null/empty
  const autoVoice = new MatrixVoice({ baseUrl: voxServer.url, sttModel: null, sttLanguage: null, sttKeywords: [] });
  await autoVoice.transcribe({ buffer: sample, contentType: 'audio/mp4' });
  const autoParts = parseMultipart(seen.at(-1).headers['content-type'], seen.at(-1).body);
  assert.deepEqual(autoParts.map(p => p.name), ['file', 'response_format']);
  assert.equal(autoParts[0].filename, 'audio.m4a');

  // Non-retryable 400 / 404 / 503 vs retryable 500, and no credential/body leaks
  for (const [status, retryable] of [[400, false], [404, false], [503, false], [500, true]]) {
    next.status = status;
    next.contentType = 'application/json';
    next.body = JSON.stringify({ detail: 'secret-diagnostic-body cf-secret-token' });
    await assert.rejects(voice.transcribe({ buffer: sample }), error => {
      assert.equal(error.status, status);
      assert.equal(error.retryable, retryable);
      assert.equal(error.message.includes('cf-secret-token'), false);
      assert.equal(error.message.includes('secret-diagnostic-body'), false);
      return true;
    });
  }

  // Redirect and HTML responses fail cleanly
  next.status = 302;
  await assert.rejects(voice.transcribe({ buffer: sample }), { code: 'voice_redirect', retryable: false });

  next.status = 200;
  next.contentType = 'text/html; charset=utf-8';
  next.body = '<html><body>Cloudflare Access Login</body></html>';
  await assert.rejects(voice.transcribe({ buffer: sample }), { code: 'voice_invalid_response', retryable: false });
});

test('MatrixVoice summariseForSpeech rewrites with persona, strips thinking tags and falls back on errors', async t => {
  const seen = [];
  const next = { status: 200, contentType: 'application/json', body: null, delayMs: 0 };
  const llmServer = await startServer(t, async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString('utf8'));
    seen.push({ url: req.url, headers: req.headers, body });
    if (next.delayMs) await delay(next.delayMs);
    if (next.status === 302) { res.writeHead(302, { Location: 'https://login.example' }).end(); return; }
    res.writeHead(next.status, { 'Content-Type': next.contentType }).end(next.body);
  });

  const voice = new MatrixVoice({
    maxTtsChars: 200,
    cloudflareAccess: { clientId: 'inherited-id', clientSecret: 'inherited-sec' },
    style: {
      baseUrl: llmServer.url,
      model: 'qwen4-35b-a3b-uncensored',
      apiKey: 'llm-bearer-key',
      timeoutMs: 250,
    },
  });

  // Success path with <think> and stage directions stripped
  next.body = JSON.stringify({
    choices: [{ message: { content: '<think>plan response</think>*URRP!* Hey Quintin, the tests all passed, well, hang on, yeah every single one of them! <think>trailing' } }],
  });
  const rewritten = await voice.summariseForSpeech({
    text: 'x'.repeat(260_000),
    agentUsername: 'barney',
    agentName: 'Barney',
  });
  assert.deepEqual(rewritten, {
    text: 'Hey Quintin, the tests all passed, well, hang on, yeah every single one of them!',
    fallback: false,
  });
  const call = seen.at(-1);
  assert.equal(call.url, '/v1/chat/completions');
  assert.equal(call.headers.authorization, 'Bearer llm-bearer-key');
  assert.equal(call.headers['cf-access-client-id'], 'inherited-id');
  assert.equal(call.headers['cf-access-client-secret'], 'inherited-sec');
  assert.equal(call.body.model, 'qwen4-35b-a3b-uncensored');
  assert.equal(call.body.temperature, 0.7);
  assert.equal('max_tokens' in call.body, false);
  assert.equal(call.body.reasoning_effort, 'medium');
  assert.equal(call.body.messages[0].role, 'system');
  assert.match(call.body.messages[0].content, /Barney Gumble/);
  assert.equal(call.body.messages[1].content.length, 256_000, 'raw input bounded to 256,000 chars');

  // Empty thinking-only LLM response falls back
  next.body = JSON.stringify({ choices: [{ message: { content: '<think>ran out of tokens' } }] });
  const emptyFallback = await voice.summariseForSpeech({ text: '**Fallback** text 🚀', agentUsername: 'smithers' });
  assert.deepEqual(emptyFallback, { text: 'Fallback text', fallback: true });

  // HTTP 500, HTML, redirect, and timeout all fall back cleanly
  for (const scenario of [
    { status: 500, contentType: 'application/json', body: '{}', delayMs: 0 },
    { status: 200, contentType: 'text/html', body: '<html>login</html>', delayMs: 0 },
    { status: 302, contentType: 'text/plain', body: '', delayMs: 0 },
    { status: 200, contentType: 'application/json', body: '{}', delayMs: 400 },
  ]) {
    Object.assign(next, scenario);
    const result = await voice.summariseForSpeech({ text: 'Check [docs](https://example.com) *sigh*', agentUsername: 'lisa' });
    assert.deepEqual(result, { text: 'Check docs', fallback: true });
  }

  // style.baseUrl ending in /v1 never emits /v1/v1/chat/completions
  const v1StyleVoice = new MatrixVoice({ style: { baseUrl: `${llmServer.url}/v1`, timeoutMs: 250 } });
  next.status = 200;
  next.contentType = 'application/json';
  next.delayMs = 0;
  next.body = JSON.stringify({ choices: [{ message: { content: 'Normalised path works.' } }] });
  assert.deepEqual(await v1StyleVoice.summariseForSpeech({ text: 'raw', agentUsername: 'otto' }), {
    text: 'Normalised path works.',
    fallback: false,
  });
  assert.equal(seen.at(-1).url, '/v1/chat/completions');

  // Cancellation propagates voice_aborted instead of returning fallback text
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    voice.summariseForSpeech({ text: 'Do not fall back when cancelled', agentUsername: 'lisa', signal: preAborted.signal }),
    { code: 'voice_aborted', retryable: false },
  );

  next.delayMs = 200;
  const inFlightAbort = new AbortController();
  const pending = voice.summariseForSpeech({ text: 'Abort in flight', agentUsername: 'smithers', signal: inFlightAbort.signal });
  await delay(20);
  inFlightAbort.abort();
  await assert.rejects(pending, { code: 'voice_aborted', retryable: false });

  const shutdown = new AbortController();
  const shutdownVoice = new MatrixVoice({ style: { baseUrl: llmServer.url, timeoutMs: 250 } }, { signal: shutdown.signal });
  shutdown.abort();
  await assert.rejects(
    shutdownVoice.summariseForSpeech({ text: 'Gateway closing', agentUsername: 'lenny' }),
    { code: 'voice_aborted', retryable: false },
  );

  // Insecure non-loopback HTTP credentials propagate voice_insecure_credentials (never silently fall back)
  const insecureApiKeyVoice = new MatrixVoice({
    style: { baseUrl: 'http://192.168.1.50:1234/v1', apiKey: 'secret-key' },
  });
  await assert.rejects(
    insecureApiKeyVoice.summariseForSpeech({ text: 'Do not leak key', agentUsername: 'lisa' }),
    { code: 'voice_insecure_credentials', retryable: false },
  );

  const insecureCfStyleVoice = new MatrixVoice({
    style: { baseUrl: 'http://192.168.1.50:1234/v1', cloudflareAccess: { clientId: 'id', clientSecret: 'sec' } },
  });
  await assert.rejects(
    insecureCfStyleVoice.summariseForSpeech({ text: 'Do not leak cf token', agentUsername: 'lisa' }),
    { code: 'voice_insecure_credentials', retryable: false },
  );
});

test('MatrixVoice accepts a style response with a reasoning trace larger than 2 MiB', async t => {
  const response = JSON.stringify({ choices: [{ message: {
    reasoning_content: 'x'.repeat(2 * 1024 * 1024),
    content: 'Spoken summary.',
  } }] });
  const llmServer = await startServer(t, async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(response);
  });
  const voice = new MatrixVoice({ style: { baseUrl: llmServer.url } });
  assert.deepEqual(await voice.summariseForSpeech({ text: 'Written update.' }), {
    text: 'Spoken summary.', fallback: false,
  });
});

test('MatrixVoice sends configured style reasoning effort and token cap, omitting either when null', async t => {
  const requests = [];
  const llmServer = await startServer(t, async (req, res) => {
    requests.push(JSON.parse((await readBody(req)).toString('utf8')));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: 'Spoken summary.' } }],
    }));
  });
  for (const [reasoningEffort, maxTokens] of [['low', 4096], ['high', null], ['none', null], [null, 2048], [null, null]]) {
    const { vox } = loadMatrixConfig(baseMatrixConfig({
      vox: { enabled: true, style: { baseUrl: llmServer.url, reasoningEffort, maxTokens } },
    }));
    const result = await new MatrixVoice(vox).summariseForSpeech({ text: 'Written update.' });
    assert.deepEqual(result, { text: 'Spoken summary.', fallback: false });
    const body = requests.at(-1);
    assert.equal(Object.hasOwn(body, 'reasoning_effort'), reasoningEffort !== null);
    assert.equal(body.reasoning_effort, reasoningEffort ?? undefined);
    assert.equal(Object.hasOwn(body, 'max_tokens'), maxTokens !== null);
    assert.equal(body.max_tokens, maxTokens ?? undefined);
  }
});

test('MatrixVoice synthesise omits model/emotion, parses duration, caps concurrency and separates connect vs read timeouts', async t => {
  let inFlight = 0;
  let peakInFlight = 0;
  const bodies = [];
  const control = { delayMs: 0, contentType: 'audio/ogg', durationHeader: '3.25', status: 200, payload: Buffer.from('OggS-audio') };
  const ttsServer = await startServer(t, async (req, res) => {
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    try {
      const parsed = JSON.parse((await readBody(req)).toString('utf8'));
      bodies.push({ url: req.url, body: parsed });
      if (control.delayMs) await delay(control.delayMs);
      if (control.status === 302) { res.writeHead(302, { Location: 'https://login.example' }).end(); return; }
      const headers = { 'Content-Type': control.contentType };
      if (control.durationHeader !== null) headers['X-Vox-Audio-Duration-S'] = control.durationHeader;
      res.writeHead(control.status, headers).end(control.payload);
    } finally {
      inFlight--;
    }
  });

  const voice = new MatrixVoice({
    baseUrl: ttsServer.url,
    ttsFormat: 'ogg',
    maxConcurrency: 2,
    connectTimeoutMs: 60,
    timeoutMs: 400,
  });

  // Basic TTS call: strictly no `model` and no `emotion`
  const audio = await voice.synthesise({ text: 'All systems nominal.', voice: 'smithers' });
  assert.deepEqual(audio, { buffer: Buffer.from('OggS-audio'), contentType: 'audio/ogg', durationMs: 3250 });
  assert.equal(bodies[0].url, '/v1/audio/speech');
  assert.deepEqual(bodies[0].body, { input: 'All systems nominal.', voice: 'smithers', response_format: 'ogg' });
  assert.equal('model' in bodies[0].body, false);
  assert.equal('emotion' in bodies[0].body, false);

  // Default voice & missing duration header
  control.durationHeader = null;
  const fallbackVoice = await voice.synthesise({ text: 'Fallback speaker.' });
  assert.equal(fallbackVoice.durationMs, null);
  assert.equal(bodies.at(-1).body.voice, 'default');

  // HTML / JSON / empty / redirect responses rejected
  control.contentType = 'text/html';
  control.payload = Buffer.from('<html>Access denied</html>');
  await assert.rejects(voice.synthesise({ text: 'Test' }), { code: 'voice_invalid_response', retryable: false });

  control.contentType = 'application/json';
  control.payload = Buffer.from('{"error":"oops"}');
  await assert.rejects(voice.synthesise({ text: 'Test' }), { code: 'voice_invalid_response', retryable: false });

  control.contentType = 'audio/ogg';
  control.payload = Buffer.alloc(0);
  await assert.rejects(voice.synthesise({ text: 'Test' }), { code: 'voice_invalid_response', retryable: false });

  control.status = 302;
  await assert.rejects(voice.synthesise({ text: 'Test' }), { code: 'voice_redirect', retryable: false });

  // Concurrency cap (maxConcurrency = 2) + aborting a queued waiter releases cleanly
  control.status = 200;
  control.contentType = 'audio/ogg';
  control.payload = Buffer.from('OggS-ok');
  control.durationHeader = '1.5';
  control.delayMs = 80;
  peakInFlight = 0;

  const queuedAbort = new AbortController();
  const p1 = voice.synthesise({ text: 'one', voice: 'lisa' });
  const p2 = voice.synthesise({ text: 'two', voice: 'otto' });
  const p3 = voice.synthesise({ text: 'three-aborted', voice: 'lenny', signal: queuedAbort.signal });
  const p4 = voice.synthesise({ text: 'four', voice: 'barney' });
  queuedAbort.abort();
  await assert.rejects(p3, { code: 'voice_aborted' });
  const [r1, r2, r4] = await Promise.all([p1, p2, p4]);
  assert.equal(peakInFlight, 2, 'concurrency semaphore capped simultaneous TTS calls at 2');
  assert.equal(r1.durationMs, 1500);
  assert.equal(r2.durationMs, 1500);
  assert.equal(r4.durationMs, 1500);

  // Cold-start headers slower than connectTimeoutMs (60 ms) still succeed within timeoutMs (400 ms)!
  control.delayMs = 150;
  const coldStart = await voice.synthesise({ text: 'Cold worker load.' });
  assert.equal(coldStart.durationMs, 1500);

  // Read slower than timeoutMs (400 ms) fails with voice_timeout
  control.delayMs = 600;
  await assert.rejects(voice.synthesise({ text: 'Too slow.' }), { code: 'voice_timeout', retryable: true });

  // Unconnected TCP socket fails at connectTimeoutMs (NOT timeoutMs)
  const stuckConnectVoice = new MatrixVoice({
    baseUrl: 'http://127.0.0.1:8795',
    connectTimeoutMs: 50,
    timeoutMs: 5000,
  }, {
    requestImpl: () => {
      const req = new EventEmitter();
      const socket = new EventEmitter();
      socket.connecting = true;
      req.end = () => queueMicrotask(() => req.emit('socket', socket));
      req.destroy = () => {};
      return req;
    },
  });
  const started = performance.now();
  await assert.rejects(stuckConnectVoice.synthesise({ text: 'Never connects' }), { code: 'voice_connect_timeout', retryable: true });
  assert.ok(performance.now() - started < 1000, 'connect timeout fired promptly before read timeout');

  // readTimer starts after TCP connect so connectTimeoutMs and timeoutMs are independent budgets
  const delayedConnectVoice = new MatrixVoice({
    baseUrl: 'http://127.0.0.1:8795',
    connectTimeoutMs: 150,
    timeoutMs: 120,
  }, {
    requestImpl: (_opts, onResponse) => {
      const req = new EventEmitter();
      const socket = new EventEmitter();
      socket.connecting = true;
      req.end = () => {
        queueMicrotask(() => req.emit('socket', socket));
        setTimeout(() => {
          socket.connecting = false;
          socket.emit('connect');
          // Response arrives 70 ms after connect (140 ms total > 120 ms timeoutMs, but < 120 ms after connect).
          setTimeout(() => {
            const res = new EventEmitter();
            res.statusCode = 200;
            res.headers = { 'content-type': 'audio/ogg', 'x-vox-audio-duration-s': '1.0' };
            res.complete = true;
            res.destroy = () => {};
            onResponse(res);
            res.emit('data', Buffer.from('OggS-connected'));
            res.emit('end');
          }, 70);
        }, 70);
      };
      req.destroy = () => {};
      return req;
    },
  });
  const independentBudget = await delayedConnectVoice.synthesise({ text: 'Independent budgets.' });
  assert.deepEqual(independentBudget, { buffer: Buffer.from('OggS-connected'), contentType: 'audio/ogg', durationMs: 1000 });

  // application/octet-stream validates magic bytes for each supported TTS format
  control.delayMs = 0;
  control.status = 200;
  control.contentType = 'application/octet-stream';
  control.durationHeader = '0.8';

  for (const [ttsFormat, expectedMime, validPayload] of [
    ['mp3', 'audio/mpeg', Buffer.concat([Buffer.from('ID3'), Buffer.from([0x03, 0x00, 0x00])])],
    ['mp3', 'audio/mpeg', Buffer.from([0xff, 0xfb, 0x90, 0x00])],
    ['ogg', 'audio/ogg', Buffer.from('OggS-valid-opus')],
    ['wav', 'audio/wav', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.from('fmt ')])],
    ['flac', 'audio/flac', Buffer.from('fLaC-valid-stream')],
  ]) {
    control.payload = validPayload;
    const fmtVoice = new MatrixVoice({ baseUrl: ttsServer.url, ttsFormat });
    assert.deepEqual(await fmtVoice.synthesise({ text: 'Valid magic' }), {
      buffer: validPayload,
      contentType: expectedMime,
      durationMs: 800,
    });
  }

  for (const badPayload of [Buffer.from('<html>login</html>'), Buffer.from('mp3-bytes')]) {
    control.payload = badPayload;
    const badOctetVoice = new MatrixVoice({ baseUrl: ttsServer.url, ttsFormat: 'mp3' });
    await assert.rejects(badOctetVoice.synthesise({ text: 'Bad magic' }), { code: 'voice_invalid_response', retryable: false });
  }

  // synthesise sanitises PUA and enforces maxTtsChars at the boundary
  control.contentType = 'audio/ogg';
  control.payload = Buffer.from('OggS-clean');
  const boundedVoice = new MatrixVoice({ baseUrl: ttsServer.url, maxTtsChars: 24 });
  await boundedVoice.synthesise({ text: 'Hello \uE000\uF8FF *sigh* world, this sentence is much too long for twenty four chars.', voice: 'lisa' });
  const sentInput = bodies.at(-1).body.input;
  assert.ok(sentInput.length <= 24, `expected <= 24 chars, got ${sentInput.length}`);
  assert.doesNotMatch(sentInput, /[\uE000-\uF8FF*]/);
  assert.equal(sentInput, 'Hello world, this');
  await assert.rejects(boundedVoice.synthesise({ text: '\uE000\uF8FF *sigh*' }), { code: 'voice_invalid_input', retryable: false });

  // Aborting an in-flight TTS call releases its semaphore slot and queue overflow rejects cleanly
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const gatedServer = await startServer(t, async (req, res) => {
    await readBody(req);
    await gate;
    res.writeHead(200, { 'Content-Type': 'audio/ogg' }).end(Buffer.from('OggS-done'));
  });
  const singleSlot = new MatrixVoice({ baseUrl: gatedServer.url, maxConcurrency: 1, timeoutMs: 2000 });
  const inFlightAbort = new AbortController();
  const first = singleSlot.synthesise({ text: 'abort me', signal: inFlightAbort.signal });
  await delay(20);
  inFlightAbort.abort();
  await assert.rejects(first, { code: 'voice_aborted' });

  const blocker = singleSlot.synthesise({ text: 'blocker' });
  const waiters = Array.from({ length: 32 }, (_, i) => singleSlot.synthesise({ text: `waiter-${i}` }));
  await assert.rejects(singleSlot.synthesise({ text: 'overflow' }), { code: 'voice_queue_full', retryable: true });
  releaseGate();
  await Promise.all([blocker, ...waiters]);

  // Truncated TTS stream rejects instead of returning partial audio
  const truncServer = await startServer(t, async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'Content-Type': 'audio/ogg', 'Transfer-Encoding': 'chunked' });
    res.write(Buffer.from('partial'));
    res.destroy();
  });
  const truncVoice = new MatrixVoice({ baseUrl: truncServer.url, timeoutMs: 2000 });
  await assert.rejects(truncVoice.synthesise({ text: 'truncated' }), { code: 'voice_transport_error' });

  // Direct MatrixVoice rejects Cloudflare Access on non-loopback plain HTTP
  const insecureVoice = new MatrixVoice({
    baseUrl: 'http://192.168.1.50:8795',
    cloudflareAccess: { clientId: 'id', clientSecret: 'sec' },
  });
  await assert.rejects(insecureVoice.synthesise({ text: 'blocked' }), { code: 'voice_insecure_credentials' });
});
