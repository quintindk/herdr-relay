import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { headlessNoticeTools, headlessSessionPermissions } from '../../../src/headless-permissions.mjs';
import plugin from '../server.mjs';

const name = 'relay_matrix_send_media', sessionID = 'ses_media';

test('Matrix media tool exposes a bounded schema and forwards its exact payload and cancellation', { timeout: 5000 }, async t => {
  const directory = mkdtempSync('/tmp/opencode/relay-matrix-tools-'), socketPath = join(directory, 'node.sock');
  const workerContextFile = join(directory, 'worker.json'), requests = [], tools = new Map();
  let hold;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    if (hold) return hold(res);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ eventId: '$sent' }));
  }).listen(socketPath);
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    rmSync(directory, { force: true, recursive: true });
  });
  await once(server, 'listening');
  writeFileSync(workerContextFile, JSON.stringify({ socketPath, sessionId: sessionID, token: 'fixture', bindingId: 'binding' }), { mode: 0o600 });
  const hook = async () => ({ dispose() {} });
  t.after(await plugin.setup({ options: { workerContextFile }, location: { directory }, session: { hook },
    tool: { hook, transform: async fn => { fn({ add: tool => tools.set(tool.name, tool) }); return { dispose() {} }; } }, rpc: { register: hook } }));

  const tool = tools.get(name);
  assert.equal(tool.description, 'Send an image, video, or file from your workspace or /tmp/opencode to your Matrix chat.');
  assert.equal(tool.input.type, 'object');
  assert.equal(tool.input.additionalProperties, false);
  assert.deepEqual(tool.input.required, ['path']);
  const fields = tool.input.properties;
  assert.deepEqual(Object.keys(fields).sort(), ['caption', 'durationMs', 'filename', 'path', 'roomId', 'threadRootId']);
  for (const [field, length] of [['path', 4096], ['caption', 4000], ['filename', 256], ['roomId', 256], ['threadRootId', 256]]) {
    assert.equal(fields[field].type, 'string');
    assert.equal(fields[field].maxLength, length);
    assert.match('x\0y', new RegExp(fields[field].not.pattern));
    assert.doesNotMatch('Café 📷', new RegExp(fields[field].not.pattern));
  }
  assert.equal(fields.path.minLength, 1);
  assert.match('!room:matrix.test', new RegExp(fields.roomId.pattern));
  assert.doesNotMatch('#alias:matrix.test', new RegExp(fields.roomId.pattern));
  assert.match('$thread', new RegExp(fields.threadRootId.pattern));
  assert.doesNotMatch('not-a-thread', new RegExp(fields.threadRootId.pattern));
  assert.deepEqual(fields.durationMs, { type: 'integer', minimum: 1, maximum: 86_400_000 });

  const body = { path: '/tmp/opencode/cap.mp4', filename: 'Café.mp4', caption: 'Café 📷', roomId: '!room:matrix.test', threadRootId: '$thread', durationMs: 4000 };
  assert.deepEqual(JSON.parse((await tool.execute(body, { sessionID })).content), { eventId: '$sent' });
  assert.deepEqual(requests[0], { method: 'POST', path: '/agent/matrix-send-media', body });
  assert.deepEqual(JSON.parse((await tool.execute(body, { sessionID, messageID: 'msg_matrix_step' })).content), { eventId: '$sent' });
  assert.deepEqual(requests[1], { method: 'POST', path: '/agent/matrix-send-media', body: { ...body, assistantMessageId: 'msg_matrix_step' } });

  const received = Promise.withResolvers(), disconnected = Promise.withResolvers(), controller = new AbortController();
  hold = response => { response.once('close', disconnected.resolve); received.resolve(); };
  const aborted = assert.rejects(tool.execute(body, { sessionID, signal: controller.signal }), { code: 'ABORT_ERR' });
  await received.promise;
  controller.abort();
  await Promise.all([aborted, disconnected.promise]);
});

test('Matrix media permission is available to active headless runs but not idle notices', () => {
  const active = { directory: '/work', contract: 'SKILL.md', permissions: { mcp: false, shell: false } };
  assert.ok(headlessSessionPermissions(active).some(rule => rule.action === name && rule.resource === '*' && rule.effect === 'allow'));
  assert.ok(!headlessNoticeTools.includes(name));
  assert.ok(headlessSessionPermissions({ ...active, noticeOnly: true }).every(rule => rule.action !== name));
});
