import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { MatrixAgentBridge } from '../src/matrix-bridge.mjs';
import { APPROVAL_REACTIONS, CONTENT_KEY, DEFAULT_MAX_CONTENT_BYTES, SCHEMA_VERSION, buildEditContent, buildMessageContent, mimeFor,
  previewOf, truncate } from '../src/matrix-protocol.mjs';
import { MatrixV2Adapter, V2_EVENT_TYPES } from '../src/matrix-v2-adapter.mjs';
import { V2_STREAM_EVENT_TYPES } from '../src/node-stream-client.mjs';

const dm = '!dm:example.org';
const group = '!group:example.org';
const owner = '@owner:example.org';
const sessionID = 'ses_test';
const messageID = 'msg_test';
let nextChat = 0;
const activate = (bridge, roomId, threadRoot = null) => bridge.activateRoute(sessionID, { roomId, threadRoot, chatId: `chat-${++nextChat}` });

function harness(t, opts = {}, hooks = {}) {
  const frames = [], roots = [], completed = [];
  let next = 0, turn = 0;
  function record(eventId, roomId, content, op) {
    const wire = JSON.parse(JSON.stringify(content));
    frames.push({ eventId, roomId, content: wire, op, event: wire[CONTENT_KEY] });
  }
  const bridge = new MatrixAgentBridge({
    agentId: 'agent-1', agentName: 'opencode', defaultRoomId: dm,
    newTurnId: () => `turn-${++turn}`, editIntervalMs: 120_000, bufferChars: Infinity,
    onTurnComplete: notice => { completed.push(notice); },
    transport: {
      async openThread(roomId, title) {
        const root = `$root-${++next}`;
        roots.push({ roomId, title, root });
        await hooks.openThread?.();
        return root;
      },
      async send(roomId, threadRoot, body, event) {
        await hooks.send?.(event);
        const eventId = `$event-${++next}`;
        record(eventId, roomId, buildMessageContent(threadRoot, body, event), 'send');
        return eventId;
      },
      async edit(roomId, eventId, body, event) {
        await hooks.edit?.(event);
        record(eventId, roomId, buildEditContent(eventId, body, event), 'edit');
      },
    },
    ...opts,
  });
  const adapter = new MatrixV2Adapter({ bridge, directory: '/workspace' });
  t.after(() => { adapter.dispose(); bridge.dispose(); });
  const emit = (type, data, created) => adapter.onEvent({ type, data: { sessionID, assistantMessageID: messageID, ...data }, created });
  return { bridge, adapter, frames, roots, completed, emit };
}

test('protocol helpers use the heddle content key, exact Matrix relations and content-first MIME rules', () => {
  assert.equal(CONTENT_KEY, 'dev.heddle.agent.v1');
  assert.equal(SCHEMA_VERSION, 1);
  assert.deepEqual(V2_EVENT_TYPES, V2_STREAM_EVENT_TYPES);
  assert.ok(Object.isFrozen(APPROVAL_REACTIONS));
  const event = { v: 1, session_id: 's', turn_id: 't', seq: 1, kind: 'message.delta', text: 'text' };
  assert.deepEqual(buildMessageContent('$root', 'text', event), { msgtype: 'm.text', body: 'text',
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root', is_falling_back: true, 'm.in_reply_to': { event_id: '$root' } },
    'dev.heddle.agent.v1': event });
  assert.deepEqual(buildMessageContent(null, 'text', event), { msgtype: 'm.text', body: 'text', [CONTENT_KEY]: event });
  assert.deepEqual(buildEditContent('$target', 'text', event), { msgtype: 'm.text', body: '* text',
    'm.new_content': { msgtype: 'm.text', body: 'text', [CONTENT_KEY]: event },
    'm.relates_to': { rel_type: 'm.replace', event_id: '$target' }, [CONTENT_KEY]: event });
  for (const [name, body, mime] of [
    ['edit', 'changed\n--- a', 'text/x-diff'], ['patch', '+++ b', 'text/x-diff'], ['multiedit', '@@ x', 'text/x-diff'],
    ['edit', '  {"diff":42}', 'application/json'], ['webfetch', '  [1,2]', 'application/json'],
    ['webfetch', '[broken', 'text/markdown'], ['webfetch', 'words', 'text/markdown'],
    ['read', '--- a', 'text/plain'], ['bash', '"a JSON scalar"', 'text/plain'], ['patch', 'edited', 'text/plain'],
  ]) assert.equal(mimeFor(name, body), mime);
  assert.deepEqual(truncate('abc', 3), { body: 'abc', truncated: false });
  assert.deepEqual(truncate('abcd', 3), { body: 'abc', truncated: true });
  assert.equal(truncate('x'.repeat(64_001)).body.length, 64_000);
  const keys = ['command', 'filePath', 'path', 'pattern', 'url', 'query'];
  for (let i = 0; i < keys.length; i++) assert.equal(previewOf(Object.fromEntries(keys.slice(i).reverse().map(k => [k, k]))), keys[i]);
  assert.equal(previewOf({ command: '', query: 'x' }), 'x');
  assert.equal(previewOf({}), undefined);
  assert.equal(previewOf(null), undefined);
  assert.equal(previewOf({ a: 'z'.repeat(200) }), `{"a":"${'z'.repeat(114)}…`);
  const emojiBoundary = { a: `${'z'.repeat(113)}🚀 tail` };
  assert.equal(JSON.stringify(emojiBoundary).indexOf('🚀'), 119);
  assert.equal(previewOf(emojiBoundary), `{"a":"${'z'.repeat(113)}…`);
  assert.ok(previewOf(emojiBoundary).isWellFormed());
});

const wireBytes = content => Buffer.byteLength(JSON.stringify(content), 'utf8');

test('only text, commentary and notices get Matrix HTML, mirrored exactly on edits', () => {
  const body = 'Text\n```ts\n<&';
  const formatted_body = '<p>Text</p><pre><code class="language-ts">&lt;&amp;</code></pre>';
  for (const kind of ['message.delta', 'commentary', 'notice', 'approval.request', 'approval.resolved', 'usage', 'message.stop']) {
    const event = { v: 1, session_id: 's', turn_id: 't', seq: 1, kind, text: body };
    const rich = ['message.delta', 'commentary', 'notice'].includes(kind);
    const expected = { msgtype: kind === 'message.delta' ? 'm.text' : 'm.notice', body,
      ...(rich ? { format: 'org.matrix.custom.html', formatted_body } : {}), [CONTENT_KEY]: event };
    assert.deepEqual(buildMessageContent(null, body, event), expected);
    const edit = buildEditContent('$target', body, event);
    assert.deepEqual(edit, { ...expected, body: `* ${body}`, 'm.new_content': expected,
      'm.relates_to': { rel_type: 'm.replace', event_id: '$target' } });
    assert.strictEqual(edit[CONTENT_KEY], edit['m.new_content'][CONTENT_KEY]);
  }
});

test('Matrix sends and edits drop oversized HTML before trimming Markdown or envelope text', () => {
  for (const [build, amount] of [[buildMessageContent, 4000], [buildEditContent, 2100]]) {
    for (const [payload, clipsText] of [['&🚀'.repeat(amount), false], ['🚀'.repeat(7200), true]]) {
      const text = `**${payload}**`;
      const event = { v: 1, session_id: 's', turn_id: 't', seq: 1, kind: 'message.delta', text };
      const rich = build('$target', text, event, 500_000);
      assert.ok(rich.formatted_body && wireBytes(rich) > 56_000);
      const content = build('$target', text, event);
      const replacement = content['m.new_content'] ?? content;
      assert.ok(wireBytes(content) <= 56_000);
      for (const item of [content, replacement]) {
        assert.ok(!('format' in item) && !('formatted_body' in item));
        assert.ok(item.body.isWellFormed());
        assert.strictEqual(item[CONTENT_KEY], content[CONTENT_KEY]);
      }
      assert.equal(replacement.body, content[CONTENT_KEY].text);
      if (!clipsText) assert.strictEqual(content[CONTENT_KEY], event);
      else assert.ok(replacement.body.endsWith('…') && text.startsWith(replacement.body.slice(0, -1)));
    }
  }
});

test('tool fallbacks stay single-line notices even for multiline inputs and results', async t => {
  const { bridge, frames } = harness(t);
  const visible = `echo ${'x'.repeat(114)}`;
  const command = `\t echo  \r\n  ${'x'.repeat(114)}🚀\n`.padEnd(4000, 'y');
  const part = { id: 'bash', type: 'tool', tool: 'bash', sessionID, messageID };
  await bridge.onPart({ ...part, state: { status: 'running', input: { command } } });
  await bridge.onPart({ ...part, state: { status: 'completed', input: { command }, output: 'hello\nworld' } });
  assert.deepEqual(frames.map(({ event }) => event.kind), ['tool.call', 'tool.result']);
  for (const { content, event } of frames) {
    assert.equal(event.tool.preview, command);
    assert.equal(event.tool.args.command, command);
    const suffix = event.kind === 'tool.result' ? ' ✓' : '';
    assert.equal((content['m.new_content'] ?? content).body, `🔧 bash: "${visible}…"${suffix}`);
    for (const item of [content, content['m.new_content'] ?? content]) {
      assert.equal(item.msgtype, 'm.notice');
      assert.doesNotMatch(item.body, /[\r\n]|<details>/);
      assert.ok(item.body.length <= 160 && item.body.isWellFormed());
      assert.ok(!('format' in item) && !('formatted_body' in item));
    }
  }
});

test('Matrix sends and edits budget escaped and multi-byte tool results by UTF-8 bytes, not character count', () => {
  const diff = '--- a/file\n+++ b/file\n@@\n'.padEnd(64_000, 'x');
  const escaped = JSON.stringify({ quoted: '"\n\\'.repeat(10_000) });
  const emoji = '🚀'.repeat(23_000);
  assert.equal(DEFAULT_MAX_CONTENT_BYTES, 56_000);
  for (const [payload, mime] of [[diff, 'text/x-diff'], [escaped, 'application/json'], [emoji, 'text/plain']]) {
    const event = Object.freeze({ v: 1, session_id: 's', turn_id: 't', seq: 2, kind: 'tool.result',
      tool: Object.freeze({ name: 'tool', index: 0, args: { path: 'file' }, status: 'ok', mime, body: payload, truncated: false }) });
    for (const content of [buildMessageContent('$root', 'Tool output', event), buildEditContent('$target', 'Tool output', event)]) {
      const { tool } = content[CONTENT_KEY];
      assert.ok(wireBytes(content) <= 56_000);
      assert.ok(tool.body.length > 0 && tool.body.length < payload.length && payload.startsWith(tool.body));
      assert.ok(tool.body.isWellFormed());
      assert.equal(tool.truncated, true);
      assert.equal(tool.mime, mime);
      assert.deepEqual(tool.args, { path: 'file' });
      if (content['m.new_content']) assert.strictEqual(content['m.new_content'][CONTENT_KEY], content[CONTENT_KEY]);
      assert.equal(event.tool.body, payload);
      assert.equal(event.tool.truncated, false);
    }
  }
});

test('size budgeting applies tool body, args and visible text reductions in order and honours a custom budget', () => {
  const base = { v: 1, session_id: 's', turn_id: 't', seq: 1 };
  const output = Object.freeze({ ...base, kind: 'tool.result', tool: Object.freeze({ name: 'tool', index: 0, status: 'ok',
    body: 'A tool result', args: Object.freeze({ large: '\n🚀"'.repeat(20_000) }), truncated: false }) });
  for (const content of [buildMessageContent(null, 'Finished', output, 1024), buildEditContent('$target', 'Finished', output, 1024)]) {
    assert.ok(wireBytes(content) <= 1024);
    assert.equal(content[CONTENT_KEY].tool.body, '');
    assert.equal(content[CONTENT_KEY].tool.truncated, true);
    assert.deepEqual(content[CONTENT_KEY].tool.args, { truncated: true });
    assert.ok(content.body.endsWith('Finished'));
  }
  assert.equal(output.tool.body, 'A tool result');

  const streamed = ['', '🚀'.repeat(18_001), '🚀'.repeat(25_001)];
  for (const [i, text] of streamed.entries()) {
    const event = { ...base, kind: 'message.delta', text: `Start ${text}` };
    const content = i === 0 ? buildMessageContent('$root', event.text, event) : buildEditContent('$same-target', event.text, event);
    assert.ok(wireBytes(content) <= 56_000);
    assert.equal(content[CONTENT_KEY].seq, 1);
    if (i === 0) assert.strictEqual(content[CONTENT_KEY], event);
    else {
      assert.strictEqual(content['m.new_content'][CONTENT_KEY], content[CONTENT_KEY]);
      assert.equal(content['m.relates_to'].event_id, '$same-target');
      const clipped = content[CONTENT_KEY].text;
      assert.ok(clipped.isWellFormed() && clipped.endsWith('…'));
      assert.ok(event.text.startsWith(clipped.slice(0, -1)));
      assert.equal(content['m.new_content'].body, clipped);
      assert.equal(content.body, `* ${clipped}`);
    }
  }
  assert.throws(() => buildEditContent('$target', 'text', base, 20), RangeError);
});

test('oversized tool commands, file paths and titles are clipped through bridge sends and edits', async t => {
  const { bridge, frames } = harness(t);
  const toolParts = [
    { id: 'command', tool: 'bash', input: { command: 'x'.repeat(64_000) } },
    { id: 'path', tool: 'read', input: { filePath: '/'.padEnd(64_000, 'x') } },
    { id: 'title', tool: 'read', input: {}, title: '🚀'.repeat(64_000) },
  ];
  for (const { id, tool, input, title } of toolParts) {
    const part = { id, type: 'tool', tool, sessionID, messageID };
    await bridge.onPart({ ...part, state: { status: 'running', input, title } });
    await bridge.onPart({ ...part, state: { status: 'completed', input, title, output: 'ok' } });
    const preview = title ?? previewOf(input);
    for (const frame of frames.slice(-2)) {
      assert.ok(wireBytes(frame.content) <= 56_000);
      const bounded = frame.event.tool.preview;
      assert.ok(bounded.length > 1 && bounded.endsWith('…') && bounded.isWellFormed());
      assert.ok(preview.startsWith(bounded.slice(0, -1)));
      assert.match(frame.content.body, /…"(?: ✓)?$/);
      assert.ok(frame.content.body.length <= 160 && frame.content.body.isWellFormed());
      if (frame.op === 'edit') assert.deepEqual(frame.content['m.new_content'][CONTENT_KEY], frame.event);
    }
    assert.equal(frames.at(-2).eventId, frames.at(-1).eventId);
  }
  assert.equal(frames.length, 6);
});

test('oversized permission titles and cwd fit through the bridge and still resolve in place', async t => {
  const replies = [];
  const { bridge, frames } = harness(t, { respond: async (permission, decision) => {
    replies.push({ permission, decision });
  } });
  const permission = { id: 'long-approval', type: 'bash', sessionID, messageID, title: 'x'.repeat(64_000),
    metadata: { cwd: '/🚀'.repeat(64_000) } };
  await bridge.onPermission(permission);
  const [ask] = frames;
  assert.equal(ask.event.kind, 'approval.request');
  assert.deepEqual(ask.event.approval.reactions, APPROVAL_REACTIONS);
  for (const [key, whole] of [['command', permission.title], ['cwd', permission.metadata.cwd]]) {
    const clipped = ask.event.approval[key];
    assert.ok(clipped.length > 1 && clipped.endsWith('…') && clipped.isWellFormed());
    assert.ok(whole.startsWith(clipped.slice(0, -1)));
  }
  assert.equal(await bridge.handleReaction(ask.eventId, '✅', owner), true);
  const resolved = frames.at(-1);
  assert.equal(resolved.event.kind, 'approval.resolved');
  assert.equal(resolved.eventId, ask.eventId);
  assert.deepEqual(resolved.content['m.new_content'][CONTENT_KEY], resolved.event);
  assert.ok(frames.every(frame => wireBytes(frame.content) <= 56_000 && frame.content.body.isWellFormed()));
  assert.deepEqual(replies, [{ permission, decision: 'once' }]);
});

test('structured notices are clipped in both wire envelopes without mutating the event', () => {
  const notice = Object.freeze({ kind: 'status', text: '🚀'.repeat(64_000) });
  const event = Object.freeze({ v: 1, session_id: 's', turn_id: 't', seq: 1, kind: 'notice', notice });
  for (const content of [buildMessageContent(null, 'Status', event), buildEditContent('$target', 'Status', event)]) {
    assert.ok(wireBytes(content) <= 56_000);
    const clipped = content[CONTENT_KEY].notice.text;
    assert.ok(clipped.endsWith('…') && clipped.isWellFormed() && notice.text.startsWith(clipped.slice(0, -1)));
    if (content['m.new_content']) assert.strictEqual(content['m.new_content'][CONTENT_KEY], content[CONTENT_KEY]);
  }
  assert.equal(event.notice.text, '🚀'.repeat(64_000));
});

test('default bridge suppresses reasoning without consuming sequence numbers', async t => {
  const { bridge, emit, frames, completed } = harness(t);
  await emit('session.step.started', { model: { id: 'model-1' } });
  await emit('session.reasoning.started', { ordinal: 0 });
  await emit('session.reasoning.delta', { ordinal: 0, delta: 'Private reasoning' });
  await emit('session.reasoning.ended', { ordinal: 0 });
  assert.deepEqual(frames, []);

  await emit('session.text.delta', { ordinal: 0, delta: 'Visible reply' });
  await bridge.flushAll();
  await emit('session.reasoning.ended', { ordinal: 1, text: 'More private reasoning' });
  for (const id of ['first', 'second']) {
    await emit('session.tool.input.started', { id, name: 'read' });
    await emit('session.tool.called', { id, input: { path: id } });
  }
  await emit('session.step.ended', { finish: 'stop' });

  assert.deepEqual(frames.map(({ event }) => [event.seq, event.kind]), [
    [1, 'message.delta'], [2, 'tool.call'], [3, 'tool.call'],
  ]);
  assert.deepEqual(frames[0].event.agent, { name: 'opencode', model: 'model-1', version: '0.1.0' });
  assert.ok(frames.slice(1).every(({ event }) => !('agent' in event)));
  assert.deepEqual(completed.map(({ finalText, final }) => [finalText, final]), [['Visible reply', true]]);
});

test('V2 multi-step turn resolves edits without seq gaps, including a tool result received mid-send', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { bridge, emit, frames, roots, completed } = harness(t, { commentary: true }, { send: async event => {
    if (event.kind === 'tool.call' && event.tool.name === 'edit') {
      entered.resolve();
      await release.promise;
    }
  } });
  await emit('session.step.started', { model: { id: 'model-1' } });
  await emit('session.reasoning.started', { ordinal: 1 });
  await emit('session.reasoning.delta', { ordinal: 1, delta: 'Checking.' });
  await emit('session.reasoning.delta', { ordinal: 2, delta: 'Stale.' });
  await emit('session.reasoning.ended', { ordinal: 1, text: '' });
  await emit('session.reasoning.ended', { ordinal: 2, text: 'Checked.' });
  await emit('session.text.started', { ordinal: 0 });
  await emit('session.text.delta', { ordinal: 0, delta: 'Starting' });
  await bridge.flushAll();
  await emit('session.text.ended', { ordinal: 0, text: 'Starting now.' });
  await emit('session.text.ended', { ordinal: 2, text: 'Last.' });
  await emit('session.text.ended', { ordinal: 1, text: 'Middle.' });
  await bridge.flushAll();
  await emit('session.tool.input.started', { id: 'edit', name: 'edit' }, 10);
  const call = emit('session.tool.called', { id: 'edit', input: { filePath: 'test.txt' } }, 20);
  await entered.promise;
  const result = emit('session.tool.success', { id: 'edit', content: [{ type: 'text', text: '--- a/test.txt\n+++ b/test.txt\n@@ -1 +1 @@' }] }, 45);
  release.resolve();
  await Promise.all([call, result]);

  for (const [id, name, output] of [
    ['json', 'webfetch', '{"ok":true}'], ['md', 'webfetch', '# Result'], ['long', 'read', 'x'.repeat(64_001)],
    ['question', 'question', 'not a card'], ['ask', 'ask', 'also not a card'],
  ]) {
    await emit('session.tool.input.started', { name, id }, 100);
    await emit('session.tool.called', { id, input: { path: id } }, 101);
    await emit('session.tool.success', { id, content: [{ type: 'text', text: output }] }, 109);
  }
  await emit('session.tool.input.started', { id: 'bad', name: 'bash' }, 200);
  await emit('session.tool.failed', { id: 'bad', error: { message: 'Failed' },
    content: [{ type: 'file', name: 'error.txt', uri: 'file://local', mime: 'text/plain' }] }, 201);
  await emit('session.step.ended', { finish: 'tool-calls', cost: 0.0031456, tokens: { input: 4, output: 2 } });
  bridge.setAgentName('renamed');
  // A new step may reuse the same assistant message ID. Old text and tool state must be gone.
  await emit('session.step.started', { model: { id: 'model-2' } });
  await emit('session.text.delta', { ordinal: 0, delta: 'Done.' });
  await emit('session.step.ended', { finish: 'stop', cost: 0.00000051, tokens: { input: 2, output: 1 } });
  await emit('session.step.ended', { finish: 'stop', cost: 0 });
  await emit('session.text.delta', { ordinal: 0, delta: 'late duplicate' });
  await emit('session.idle');

  assert.deepEqual(roots, []);
  const sent = frames.filter(f => f.op === 'send');
  assert.ok(sent.every(f => f.roomId === dm && !('m.relates_to' in f.content)));
  assert.deepEqual(sent.filter(f => f.event.seq === 1).map(f => f.event.agent), [
    { name: 'opencode', model: 'model-1', version: '0.1.0' }, { name: 'renamed', model: 'model-2', version: '0.1.0' },
  ]);
  assert.ok(sent.filter(f => f.event.seq > 1).every(f => !('agent' in f.event)));
  const resolved = [...new Map(frames.map(f => [f.eventId, f.event])).values()];
  for (const turnId of ['turn-1', 'turn-2']) {
    const events = resolved.filter(e => e.turn_id === turnId);
    assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
  }
  assert.deepEqual(resolved.filter(e => e.kind === 'commentary').map(e => e.text), ['Checking.', 'Checked.']);
  assert.deepEqual(resolved.filter(e => e.kind === 'message.delta').map(e => e.text), ['Starting now.\n\nMiddle.\n\nLast.', 'Done.']);
  assert.deepEqual(frames.filter(f => ['usage', 'message.stop'].includes(f.event.kind)), []);
  const calls = sent.filter(f => f.event.kind === 'tool.call');
  assert.equal(calls.length, 5);
  const results = frames.filter(f => f.event.kind === 'tool.result');
  assert.deepEqual(results.map(f => f.event.tool.mime), ['text/x-diff', 'application/json', 'text/markdown', 'text/plain', 'text/plain']);
  assert.equal(results[0].event.tool.duration_ms, 25);
  assert.ok(results[3].event.tool.body.length > 0 && results[3].event.tool.body.length < 64_000);
  assert.ok(wireBytes(results[3].content) <= 56_000);
  assert.equal(results[3].event.tool.truncated, true);
  assert.equal(results[4].event.tool.status, 'error');
  assert.equal(results[4].event.tool.body, 'Failed\n[file: error.txt (text/plain)]');
  assert.deepEqual(results.map(f => [f.eventId, f.event.seq]), calls.map(f => [f.eventId, f.event.seq]));
  assert.ok(calls.every(f => f.event.tool.status === 'running'));
  for (const edit of frames.filter(f => f.op === 'edit')) {
    assert.deepEqual(edit.content['m.new_content'][CONTENT_KEY], edit.event);
    assert.deepEqual(edit.content['m.relates_to'], { rel_type: 'm.replace', event_id: edit.eventId });
  }
  assert.deepEqual(completed.map(n => [n.final, n.finalText]), [[false, 'Starting now.\n\nMiddle.\n\nLast.'], [true, 'Done.']]);
});

test('approval reactions preserve identity, normalise variation selectors, retry and resolve TUI answers', async t => {
  const replies = [];
  const { bridge, emit, frames } = harness(t, { respond: async (permission, decision) => {
    replies.push([permission.id, permission.sessionID, decision]);
    if (permission.id === 'retry' && replies.filter(r => r[0] === 'retry').length === 1) throw new Error('offline');
  } });
  const ask = async id => {
    await emit('permission.asked', { id, action: 'shell', resources: ['pwd', 9],
      metadata: { cwd: '/workspace' }, source: { messageID } });
    const request = frames.at(-1);
    assert.equal(request.event.kind, 'approval.request');
    assert.equal(request.roomId, dm);
    assert.ok(!('m.relates_to' in request.content));
    assert.deepEqual(request.event.approval, { id, kind: 'shell', command: 'pwd', cwd: '/workspace',
      reactions: { '✅': 'approve', '❌': 'deny', '♾️': 'always' } });
    assert.ok(bridge.hasPendingApproval(request.eventId));
    return request;
  };
  const verifyResolved = (request, choice, by) => {
    const resolution = frames.at(-1);
    assert.equal(resolution.event.kind, 'approval.resolved');
    assert.deepEqual(resolution.event.approval, { id: request.event.approval.id, kind: 'shell', choice, ...(by && { by }) });
    assert.equal(resolution.eventId, request.eventId);
    assert.equal(resolution.event.seq, request.event.seq);
    assert.deepEqual(resolution.content['m.new_content'][CONTENT_KEY], resolution.event);
    assert.equal(bridge.hasPendingApproval(request.eventId), false);
  };
  for (const [id, key, decision, choice] of [
    ['yes', '✅', 'once', 'approve'], ['yes-vs', '✅\uFE0F', 'once', 'approve'], ['no', '❌', 'reject', 'deny'],
    ['all-vs', '♾️', 'always', 'approve'], ['all', '♾', 'always', 'approve'],
  ]) {
    const request = await ask(id);
    assert.equal(await bridge.handleReaction(request.eventId, '👍', owner), false);
    assert.equal(await bridge.handleReaction(request.eventId, 'toString', owner), false);
    assert.equal(frames.at(-1), request);
    assert.equal(await bridge.handleReaction(request.eventId, key, owner), true);
    assert.deepEqual(replies.at(-1), [id, sessionID, decision]);
    verifyResolved(request, choice, owner);
    assert.equal(await bridge.handleReaction(request.eventId, key, owner), false);
  }
  const retry = await ask('retry');
  assert.equal(await bridge.handleReaction(retry.eventId, '✅', owner), false);
  assert.equal(bridge.hasPendingApproval(retry.eventId), true);
  assert.equal(await bridge.handleReaction(retry.eventId, '✅', owner), true);
  verifyResolved(retry, 'approve', owner);
  const elsewhere = await ask('tui');
  // Pending approvals must survive turn cleanup but still edit their original card.
  await emit('session.step.ended', { finish: 'stop' });
  await emit('permission.replied', { requestID: 'tui' });
  verifyResolved(elsewhere, 'approve');
  assert.match(frames.at(-1).content.body, /answered elsewhere$/);
  assert.equal(replies.some(([id]) => id === 'tui'), false);
});

test('a TUI reply and duplicate request arriving while an approval is sent do not leave a pending card', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { bridge, emit, frames } = harness(t, {}, { send: async event => {
    if (event.kind === 'approval.request') { entered.resolve(); await release.promise; }
  } });
  const ask = emit('permission.asked', { id: 'race' });
  await entered.promise;
  await emit('permission.asked', { id: 'race' });
  await emit('permission.replied', { requestID: 'race' });
  release.resolve();
  await ask;
  assert.deepEqual(frames.map(f => f.event.kind), ['approval.request', 'approval.resolved']);
  assert.equal(bridge.hasPendingApproval(frames[0].eventId), false);
});

test('clearing a session removes its pending approvals and ignores reactions without responding', async t => {
  const replies = [];
  const { bridge, emit, frames } = harness(t, { respond: async permission => { replies.push(permission.id); } });
  await emit('permission.asked', { id: 'old' });
  await emit('permission.asked', { id: 'other', sessionID: 'other-session' });
  const [old, other] = frames;
  assert.equal(bridge.hasPendingApproval(old.eventId), true);
  bridge.clearSession(sessionID);
  assert.equal(bridge.hasPendingApproval(old.eventId), false);
  assert.equal(await bridge.handleReaction(old.eventId, '✅', owner), false);
  assert.deepEqual(replies, []);
  assert.equal(bridge.hasPendingApproval(other.eventId), true);
});

test('clearing a session fences late approval sends and releases in-flight permission IDs', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const replies = [];
  const { bridge, emit, frames } = harness(t, { respond: async permission => { replies.push(permission.id); } }, {
    send: async event => {
      if (event.kind === 'approval.request' && event.approval.command === 'old') { entered.resolve(); await release.promise; }
    },
  });
  const ask = emit('permission.asked', { id: 'same', message: 'old' });
  await entered.promise;
  bridge.clearSession(sessionID);
  await emit('permission.asked', { id: 'same', message: 'new' });
  const current = frames[0];
  assert.ok(current, 'the in-flight ID should not block a new request after rebind');
  release.resolve();
  await ask;
  const old = frames[1];
  assert.equal(bridge.hasPendingApproval(old.eventId), false);
  assert.equal(await bridge.handleReaction(old.eventId, '✅', owner), false);
  assert.deepEqual(replies, []);
  assert.equal(bridge.hasPendingApproval(current.eventId), true);
});

test('a failed in-flight respond cannot restore an approval for a cleared session', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let attempts = 0;
  const { bridge, emit, frames } = harness(t, { respond: async () => {
    attempts++;
    entered.resolve();
    await release.promise;
    throw new Error('node is no longer connected');
  } });
  await emit('permission.asked', { id: 'responding' });
  const { eventId } = frames[0];
  const reaction = bridge.handleReaction(eventId, '✅', owner);
  await entered.promise;
  bridge.clearSession(sessionID);
  release.resolve();
  assert.equal(await reaction, false);
  assert.equal(bridge.hasPendingApproval(eventId), false);
  assert.equal(await bridge.handleReaction(eventId, '✅', owner), false);
  assert.equal(attempts, 1);
  assert.equal(frames.length, 1);
});

test('default DM routing honours explicit threads without opening or storing a session thread', async t => {
  const storeCalls = [];
  const { bridge, emit, frames, roots, completed } = harness(t, { threadStore: {
    getThreadRoot: () => { storeCalls.push('get'); return '$stored'; },
    setThreadRoot: () => { storeCalls.push('set'); },
  } });
  await emit('session.text.ended', { ordinal: 0, text: 'Flat reply' });
  await emit('session.step.ended', { finish: 'stop' });
  assert.equal(frames[0].roomId, dm);
  assert.ok(!('m.relates_to' in frames[0].content));
  assert.equal(completed.at(-1).threadRoot, null);

  const threadRoot = '$human-thread';
  activate(bridge, dm, threadRoot);
  await emit('session.step.started', { assistantMessageID: 'threaded' });
  await emit('session.text.ended', { assistantMessageID: 'threaded', ordinal: 0, text: 'Threaded reply' });
  await emit('session.step.ended', { assistantMessageID: 'threaded', finish: 'tool-calls' });
  await emit('session.step.started', { assistantMessageID: 'empty' });
  await emit('session.step.ended', { assistantMessageID: 'empty', finish: 'stop' });
  assert.equal(frames.length, 2);
  assert.equal(frames[1].roomId, dm);
  assert.equal(frames[1].content['m.relates_to'].rel_type, 'm.thread');
  assert.equal(frames[1].content['m.relates_to'].event_id, threadRoot);
  assert.equal(completed.at(-1).threadRoot, threadRoot);
  assert.equal(completed.at(-1).final, true);
  assert.deepEqual(roots, []);
  assert.deepEqual(storeCalls, []);
});

test('opt-in DM thread persistence survives restart, coalesces concurrent opens and separates rebound sessions', async t => {
  const state = new Map();
  const threadStore = {
    getThreadRoot: (...key) => state.get(JSON.stringify(key)) ?? null,
    setThreadRoot: (agentId, roomId, sessionId, root) => state.set(JSON.stringify([agentId, roomId, sessionId]), root),
  };
  const opened = Promise.withResolvers(), release = Promise.withResolvers();
  const first = harness(t, { threadStore, threadPerSession: true, commentary: true },
    { openThread: () => { opened.resolve(); return release.promise; } });
  await first.emit('session.created', { title: 'Original' });
  await first.emit('session.renamed', { title: 'Renamed' });
  await first.adapter.onEvent({ type: 'session.renamed', location: { directory: '/other' }, data: { sessionID, title: 'Wrong directory' } });
  const one = first.emit('session.reasoning.ended', { ordinal: 0, text: 'one' });
  await opened.promise;
  const two = first.emit('session.reasoning.ended', { ordinal: 0, text: 'two', assistantMessageID: 'other' });
  release.resolve();
  await Promise.all([one, two]);
  assert.equal(first.roots.length, 1);
  assert.equal(first.roots[0].title, 'Renamed');
  const canonical = first.roots[0].root;
  assert.equal(state.get(JSON.stringify(['agent-1', dm, sessionID])), canonical);
  first.bridge.dispose();
  const restarted = harness(t, { threadStore, threadPerSession: true });
  activate(restarted.bridge, dm, '$different-thread');
  await restarted.emit('session.text.ended', { ordinal: 0, text: 'still in the same pane' });
  await restarted.bridge.flushAll();
  assert.equal(restarted.frames[0].content['m.relates_to'].event_id, canonical);
  assert.equal(restarted.roots.length, 0);
  restarted.adapter.clearSession(sessionID);
  await restarted.emit('session.text.ended', { sessionID: 'ses_rebound', ordinal: 0, text: 'new pane' });
  await restarted.bridge.flushAll();
  assert.equal(restarted.roots.length, 1);
  assert.ok(state.has(JSON.stringify(['agent-1', dm, 'ses_rebound'])));
});

test('group routes lock at step start, continue across non-final stops, and revert to the DM on final or idle', async t => {
  const { bridge, emit, frames, completed, roots } = harness(t);
  activate(bridge, group);
  await emit('session.step.started');
  await emit('session.text.ended', { ordinal: 0, text: 'Thinking' });
  await emit('session.step.ended', { finish: 'tool-calls' });
  await emit('session.step.started', { assistantMessageID: 'second' });
  await emit('session.text.ended', { assistantMessageID: 'second', ordinal: 0, text: '@peer reply' });
  await emit('session.step.ended', { assistantMessageID: 'second', finish: 'stop' });
  assert.equal(roots.length, 0);
  assert.ok(frames.every(f => f.roomId === group && !('m.relates_to' in f.content)));
  assert.deepEqual(completed.at(-1), { agentId: 'agent-1', roomId: group, threadRoot: null,
    sessionId: sessionID, messageId: 'second', finalText: '@peer reply', executionTexts: ['Thinking', '@peer reply'], final: true });
  await emit('session.text.ended', { assistantMessageID: 'desktop', ordinal: 0, text: 'Desktop' });
  await emit('session.step.ended', { assistantMessageID: 'desktop', finish: 'stop' });
  assert.equal(frames.at(-1).roomId, dm);

  activate(bridge, group, '$reply-thread');
  await emit('session.step.started', { assistantMessageID: 'threaded' });
  activate(bridge, '!next:example.org');
  await emit('session.text.delta', { assistantMessageID: 'threaded', ordinal: 0, delta: 'Reply in thread' });
  await emit('session.step.failed', { assistantMessageID: 'threaded', finish: 'tool-calls' });
  assert.equal(frames.at(-1).roomId, group);
  assert.equal(frames.at(-1).content['m.relates_to'].event_id, '$reply-thread');
  assert.equal(completed.at(-1).final, true);
  assert.equal(completed.at(-1).threadRoot, '$reply-thread');
  await emit('session.text.delta', { assistantMessageID: 'dropped', ordinal: 0, delta: 'No step end' });
  await emit('session.idle');
  assert.equal(frames.at(-1).roomId, '!next:example.org');
  await emit('session.text.ended', { assistantMessageID: 'after-idle', ordinal: 0, text: 'Back at desk' });
  await emit('session.execution.succeeded');
  assert.equal(frames.at(-1).roomId, dm);
});

test('an unseen assistant message after a missing terminal event routes to the DM, not the shared room', async t => {
  const { bridge, emit, frames } = harness(t);
  bridge.activateRoute(sessionID, { roomId: group, chatId: 'shared-wake', promptMessageID: 'prompt-1' });
  await emit('session.step.started', { assistantMessageID: 'msg-1', userMessageID: 'prompt-1' });
  await emit('session.text.ended', { assistantMessageID: 'msg-1', ordinal: 0, text: 'Shared response' });
  await bridge.flushAll();
  assert.equal(frames.find(frame => frame.event.text === 'Shared response')?.roomId, group);

  await emit('session.text.ended', { assistantMessageID: 'msg-2', ordinal: 0, text: 'Desktop response' });
  await bridge.flushAll();
  assert.deepEqual(frames.filter(frame => frame.event.text === 'Desktop response').map(frame => frame.roomId), [dm]);
});

test('queued routes are FIFO across executions and cannot move a follow-up step into the next room', async t => {
  const { bridge, emit, frames, completed, roots } = harness(t);
  activate(bridge, group);
  await emit('session.step.started');
  await emit('session.text.ended', { ordinal: 0, text: 'Room A step one' });
  await emit('session.step.ended', { finish: 'tool-calls' });
  activate(bridge, '!room-b:example.org', '$b-thread');
  activate(bridge, '!room-c:example.org');

  async function step(assistantMessageID, text, finish = 'stop') {
    await emit('session.step.started', { assistantMessageID });
    await emit('session.text.ended', { assistantMessageID, ordinal: 0, text });
    await emit('session.step.ended', { assistantMessageID, finish });
  }
  await step('two', 'Room A final text');
  assert.deepEqual(frames.map(f => [f.roomId, f.event.kind, f.event.seq]), [
    [group, 'message.delta', 1], [group, 'message.delta', 1],
  ]);
  assert.deepEqual(completed.map(({ roomId, finalText, final }) => [roomId, finalText, final]), [
    [group, 'Room A step one', false], [group, 'Room A final text', true],
  ]);
  await emit('session.execution.succeeded');
  await step('three', 'Room B execution');
  await step('four', 'Room C execution');
  await step('five', 'Desktop execution');
  assert.equal(roots.length, 0);
  assert.deepEqual(completed.slice(2).map(({ roomId, threadRoot }) => [roomId, threadRoot]), [
    ['!room-b:example.org', '$b-thread'], ['!room-c:example.org', null], [dm, null],
  ]);
});

test('a second execution claims its queued route while the first final text is still in flight', async t => {
  const sending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const roomB = '!room-b:example.org';
  const { bridge, frames, completed } = harness(t, {}, { send: async event => {
    if (event.turn_id === 'turn-1' && event.kind === 'message.delta') {
      sending.resolve();
      await release.promise;
    }
  } });
  const text = (messageID, text) => bridge.onPart({ id: 'text', type: 'text', sessionID, messageID, text });

  activate(bridge, group);
  bridge.onStepStarted(sessionID, 'a');
  await text('a', 'Room A text');
  const first = bridge.onMessageComplete(sessionID, 'a', { cost: 0.001 });
  await sending.promise;
  try {
    activate(bridge, roomB, '$thread-b');
    bridge.onStepStarted(sessionID, 'b');
    await text('b', 'Room B text');
    await bridge.onMessageComplete(sessionID, 'b');
    assert.deepEqual(frames.filter(f => f.event.turn_id === 'turn-2').map(f => [f.roomId, f.event.kind]), [
      [roomB, 'message.delta'],
    ]);
    assert.deepEqual(completed.map(n => [n.roomId, n.threadRoot, n.finalText]), [[roomB, '$thread-b', 'Room B text']]);
  } finally {
    release.resolve();
    await first;
  }
  assert.deepEqual(frames.filter(f => f.event.turn_id === 'turn-1').map(f => [f.roomId, f.event.kind]), [
    [group, 'message.delta'],
  ]);
  assert.deepEqual(completed.map(n => [n.roomId, n.threadRoot, n.finalText, n.final]), [
    [roomB, '$thread-b', 'Room B text', true], [group, null, 'Room A text', true],
  ]);
});

test('empty final group step sends no frames and reports the preceding text, thread and route metadata', async t => {
  const { bridge, emit, frames, completed, roots } = harness(t);
  const threadRoot = '$group-root', routeMetadata = { generation: 1 };
  bridge.activateRoute(sessionID, { roomId: group, threadRoot, chatId: 'empty-final-step', metadata: routeMetadata });
  await emit('session.text.ended', { ordinal: 0, text: '@peer check this' });
  await emit('session.step.ended', { finish: 'tool-calls', cost: 0.001 });
  await emit('session.step.started', { assistantMessageID: 'empty' });
  await emit('session.step.ended', { assistantMessageID: 'empty', finish: 'stop', cost: 0.01 });
  assert.deepEqual(frames.map(f => [f.roomId, f.event.kind, f.event.seq]), [[group, 'message.delta', 1]]);
  assert.equal(roots.length, 0);
  assert.equal(frames[0].content['m.relates_to'].event_id, threadRoot);
  assert.deepEqual(completed.at(-1), { agentId: 'agent-1', roomId: group, threadRoot,
    sessionId: sessionID, messageId: 'empty', finalText: '@peer check this', executionTexts: ['@peer check this'], final: true, routeMetadata });

  await emit('session.step.started', { assistantMessageID: 'unrelated' });
  await emit('session.step.ended', { assistantMessageID: 'unrelated', finish: 'stop' });
  assert.equal(completed.length, 2, 'an entirely silent execution must not inherit the earlier group emission');
  assert.equal(roots.length, 0);
});

test('executionTexts accumulates non-empty multi-step text, survives an empty final step, bounds length and resets between executions', async t => {
  const { bridge, emit, completed } = harness(t);
  const routeMetadata = { voiceReply: true };
  bridge.activateRoute(sessionID, { roomId: dm, threadRoot: '$voice-thread', chatId: 'voice-1', metadata: routeMetadata });
  await emit('session.step.started', { assistantMessageID: 'step-1' });
  await emit('session.text.ended', { assistantMessageID: 'step-1', ordinal: 0, text: 'Step one result.' });
  await emit('session.step.ended', { assistantMessageID: 'step-1', finish: 'tool-calls' });
  await emit('session.step.started', { assistantMessageID: 'step-2' });
  await emit('session.text.ended', { assistantMessageID: 'step-2', ordinal: 0, text: '   ' });
  await emit('session.step.ended', { assistantMessageID: 'step-2', finish: 'tool-calls' });
  await emit('session.step.started', { assistantMessageID: 'step-3' });
  await emit('session.text.ended', { assistantMessageID: 'step-3', ordinal: 0, text: 'Step three summary.' });
  await emit('session.step.ended', { assistantMessageID: 'step-3', finish: 'tool-calls' });
  await emit('session.step.started', { assistantMessageID: 'step-4' });
  await emit('session.step.ended', { assistantMessageID: 'step-4', finish: 'stop' });

  assert.deepEqual(completed.map(item => [item.final, item.finalText, item.executionTexts]), [
    [false, 'Step one result.', ['Step one result.']],
    [false, '   ', ['Step one result.']],
    [false, 'Step three summary.', ['Step one result.', 'Step three summary.']],
    [true, 'Step three summary.', ['Step one result.', 'Step three summary.']],
  ]);
  assert.deepEqual(completed.at(-1).routeMetadata, routeMetadata);

  // Next execution starts with a fresh executionTexts list and caps at 32 entries.
  for (let i = 1; i <= 35; i++) {
    const id = `bound-${i}`;
    await emit('session.step.started', { assistantMessageID: id });
    await emit('session.text.ended', { assistantMessageID: id, ordinal: 0, text: `Part ${i}` });
    await emit('session.step.ended', { assistantMessageID: id, finish: i === 35 ? 'stop' : 'tool-calls' });
  }
  const bounded = completed.at(-1);
  assert.equal(bounded.final, true);
  assert.equal(bounded.finalText, 'Part 35');
  assert.equal(bounded.executionTexts.length, 32);
  assert.equal(bounded.executionTexts[0], 'Part 4');
  assert.equal(bounded.executionTexts.at(-1), 'Part 35');
});

test('executionTexts bounds aggregate character size at 32768 while preserving full finalText and streamed frames', async t => {
  const { emit, frames, completed } = harness(t);
  // 4 steps of 12,000 chars each: oldest entries are evicted so total <= 32,768 chars.
  for (let i = 1; i <= 4; i++) {
    const id = `chunk-${i}`;
    const body = String(i).repeat(12_000);
    await emit('session.step.started', { assistantMessageID: id });
    await emit('session.text.ended', { assistantMessageID: id, ordinal: 0, text: body });
    await emit('session.step.ended', { assistantMessageID: id, finish: i === 4 ? 'stop' : 'tool-calls' });
  }
  const multi = completed.at(-1);
  assert.equal(multi.finalText, '4'.repeat(12_000));
  assert.deepEqual(multi.executionTexts, ['3'.repeat(12_000), '4'.repeat(12_000)]);
  assert.ok(multi.executionTexts.reduce((sum, item) => sum + item.length, 0) <= 32_768);
  assert.deepEqual(frames.map(frame => frame.event.text), ['1', '2', '3', '4'].map(digit => digit.repeat(12_000)));

  // A single 40,000-char step with a surrogate pair at the 32,768 boundary clips executionTexts cleanly
  // without altering finalText.
  const huge = `${'a'.repeat(32_767)}🚀${'b'.repeat(7_231)}`;
  await emit('session.step.started', { assistantMessageID: 'huge-step' });
  await emit('session.text.ended', { assistantMessageID: 'huge-step', ordinal: 0, text: huge });
  await emit('session.step.ended', { assistantMessageID: 'huge-step', finish: 'stop' });
  const single = completed.at(-1);
  assert.equal(single.finalText, huge);
  assert.equal(single.executionTexts.length, 1);
  assert.equal(single.executionTexts[0], 'a'.repeat(32_767));
  assert.equal(single.executionTexts[0].isWellFormed(), true);
});

test('all execution terminal envelopes flush text and release the active route without dropping queued wakes', async t => {
  for (const terminal of ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']) {
    await t.test(terminal, async t => {
      const { bridge, emit, frames } = harness(t);
      activate(bridge, group);
      await emit('session.text.delta', { ordinal: 0, delta: 'Incomplete' });
      activate(bridge, '!next:example.org');
      await emit(terminal);
      assert.equal(frames[0].roomId, group);
      assert.equal(frames[0].event.text, 'Incomplete');
      await emit('session.text.ended', { assistantMessageID: 'fresh', ordinal: 0, text: 'New execution' });
      await bridge.flushAll();
      assert.equal(frames.at(-1).roomId, '!next:example.org');
    });
  }
});

test('a late idle does not discard a route staged for a newer inbound wake', async t => {
  const { bridge, emit, frames } = harness(t);
  activate(bridge, group);
  await emit('session.step.started');
  await emit('session.text.ended', { ordinal: 0, text: 'First wake' });
  await emit('session.step.ended', { finish: 'stop' });
  activate(bridge, '!second:example.org');
  await emit('session.idle');
  await emit('session.text.ended', { assistantMessageID: 'second', ordinal: 0, text: 'Second wake' });
  await emit('session.step.ended', { assistantMessageID: 'second', finish: 'stop' });
  assert.equal(frames.at(-1).roomId, '!second:example.org');
});

test('a pre-step terminal event discards only the delivered prompt route', async t => {
  for (const terminal of ['session.execution.interrupted', 'session.idle']) {
    await t.test(terminal, async t => {
      const { emit, frames } = harness(t);
      const interrupted = 'msg_interrupted', queued = 'msg_queued', nextRoom = '!next:example.org';
      await emit('relay.route.activated', { chatId: 'first', roomId: group, promptMessageID: interrupted });
      await emit('session.inbox.delivered', { inboxID: interrupted });
      await emit('relay.route.activated', { chatId: 'second', roomId: nextRoom, promptMessageID: queued });
      await emit(terminal);

      async function step(assistantMessageID, text, roomId, userMessageID) {
        const offset = frames.length;
        await emit('session.step.started', { assistantMessageID, ...(userMessageID ? { userMessageID } : {}) });
        await emit('session.text.ended', { assistantMessageID, ordinal: 0, text });
        await emit('session.step.ended', { assistantMessageID, finish: 'stop' });
        assert.deepEqual(frames.slice(offset).map(frame => [frame.roomId, frame.event.kind]),
          [[roomId, 'message.delta']]);
      }

      await step('desktop', 'Private desktop turn', dm);
      await step('late', 'Late step for the interrupted prompt', dm, interrupted);
      await emit('session.inbox.delivered', { inboxID: queued });
      await step('second', 'Second Matrix turn', nextRoom);
    });
  }
});

test('native route activation is scoped to the exact session and an un-emitted claimed route can be cancelled', async t => {
  const { emit, frames } = harness(t);
  const chatId = 'matrix-chat', promptMessageID = 'msg_matrix';
  await emit('relay.route.activated', { chatId, promptMessageID, roomId: group, threadRoot: '$root' });
  await emit('session.step.started', { sessionID: 'ses_other', userMessageID: promptMessageID });
  await emit('session.text.ended', { sessionID: 'ses_other', ordinal: 0, text: 'Other session' });
  await emit('session.step.ended', { sessionID: 'ses_other', finish: 'stop' });
  assert.equal(frames.find(frame => frame.event.text === 'Other session').roomId, dm);

  await emit('session.step.started', { userMessageID: promptMessageID });
  await emit('session.text.delta', { ordinal: 0, delta: 'Cancel before the timer flushes' });
  await emit('relay.route.cancelled', { chatId });
  await emit('session.step.started', { assistantMessageID: 'desktop' });
  await emit('session.text.ended', { assistantMessageID: 'desktop', ordinal: 0, text: 'Private after cancellation' });
  await emit('session.step.ended', { assistantMessageID: 'desktop', finish: 'stop' });
  assert.equal(frames.find(frame => frame.event.text === 'Private after cancellation').roomId, dm);
  assert.ok(frames.every(frame => frame.roomId !== group));
});

test('an overflowing cost is omitted instead of emitting an invalid Matrix integer', async t => {
  const { emit, frames } = harness(t, { emitUsage: true });
  await emit('session.text.ended', { ordinal: 0, text: 'Done' });
  await emit('session.step.ended', { finish: 'stop', cost: Number.MAX_VALUE, tokens: { output: 1 } });
  assert.deepEqual(frames.map(f => [f.event.seq, f.event.kind]), [[1, 'message.delta'], [2, 'usage']]);
  assert.deepEqual(frames[1].event.usage, { output_tokens: 1 });
});

test('flush and completion wait for an in-flight text frame, and disposal drops queued work', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { bridge, emit, frames } = harness(t, {}, { send: async event => {
    if (event.text === 'First') { entered.resolve(); await release.promise; }
  } });
  await emit('session.text.delta', { ordinal: 0, delta: 'First' });
  const flush = bridge.flushAll();
  await entered.promise;
  await emit('session.text.delta', { ordinal: 0, delta: ' and last' });
  const stop = emit('session.step.ended', { finish: 'stop' });
  release.resolve();
  await Promise.all([flush, stop]);
  assert.deepEqual(frames.map(f => [f.op, f.event.seq, f.event.text]), [
    ['send', 1, 'First'], ['edit', 1, 'First and last'],
  ]);
  await emit('session.text.delta', { assistantMessageID: 'discard', ordinal: 0, delta: 'never sent' });
  bridge.dispose();
  await bridge.flushAll();
  assert.equal(frames.length, 2);
});

test('buffer threshold accelerates streaming, flush clears timers and failed sends do not consume seq', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let failed = false;
  const { bridge, emit, frames } = harness(t, { editIntervalMs: 100, bufferChars: 6 }, { send: event => {
    if (event.kind === 'message.delta' && !failed) { failed = true; throw new Error('temporary failure'); }
  } });
  await emit('session.text.delta', { ordinal: 0, delta: 'a' });
  t.mock.timers.tick(50);
  await setImmediate();
  assert.equal(failed, false);
  await emit('session.text.delta', { ordinal: 0, delta: 'bcdef' });
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(failed, true);
  await bridge.flushAll();
  assert.equal(frames[0].event.seq, 1);
  assert.equal(frames[0].event.text, 'abcdef');
  await emit('session.text.delta', { ordinal: 0, delta: 'g' });
  await bridge.flushAll();
  t.mock.timers.tick(100);
  await setImmediate();
  assert.deepEqual(frames.map(f => [f.op, f.event.text]), [['send', 'abcdef'], ['edit', 'abcdefg']]);
});

test('adapter purges step data on completion errors, ignores other locations and stops after disposal', async () => {
  const parts = [], info = [];
  const bridge = {
    async onPart(part) { parts.push(part); },
    async onMessageComplete(_session, _message, metadata) { info.push(metadata); throw new Error('transport error'); },
  };
  const adapter = new MatrixV2Adapter({ bridge, directory: '/workspace' });
  const emit = (type, data) => adapter.onEvent({ type, data: { sessionID, assistantMessageID: messageID, ...data } });
  await emit('session.step.started', { model: { id: 'stale-model' } });
  await emit('session.text.delta', { ordinal: 0, delta: 'stale text' });
  await assert.rejects(emit('session.step.failed'), /transport error/);
  await emit('session.text.delta', { ordinal: 0, delta: 'new' });
  assert.equal(parts.at(-1).text, 'new');
  await assert.rejects(emit('session.step.ended'), /transport error/);
  assert.deepEqual(info.map(item => item.modelID), ['stale-model', undefined]);
  await emit('session.text.delta', { ordinal: 0, delta: 'discarded' });
  adapter.clearSession(sessionID);
  await emit('session.text.delta', { ordinal: 0, delta: 'cleared' });
  await adapter.onEvent({ type: 'session.text.delta', location: { directory: '/foreign' },
    data: { sessionID, assistantMessageID: messageID, ordinal: 0, delta: 'ignored' } });
  adapter.dispose();
  await emit('session.text.delta', { ordinal: 0, delta: 'also ignored' });
  assert.deepEqual(parts.map(part => part.text), ['stale text', 'new', 'discarded', 'cleared']);
});

test('all 14 envelope frames match the upstream heddle conformance fixtures byte for byte', async t => {
  // SHA-256 of test/fixtures/00-*.json through 13-*.json from heddle's OpenCode
  // plugin at ba8b4e6d. Pin the recordings without requiring a sibling checkout in CI.
  const hashes = [
    'e330185829bbfb16abbefddd4227fbd45689c44110ff33850f1e84e1e5f9c50f',
    '6eccef2bb110ebfa59a740a80d08be5918eaedee9d6de2105004861d1eeef49c',
    '1828a9526723cf636db95d8821f96969ed6db729f8e2214ca52c443d4765600e',
    '00ca032ef94093ce8ba41209851f64476ad716ff4c1bf078796e081575a9c721',
    'acfcaab7139995b478c2fab3b05dd7388c3f3a76de27a95b45cbde0802402a4f',
    '4893ca2d2c1abdfa27749319a90ab2046ebeedeaacee54af5d48ef1a8ea618e8',
    'e92d2ce6203edc500b68a34062f4b201a67a2a8528108a56ac6c9067387ba6e6',
    '5844209764420582a27380c6eec98d0be263c2c2ab91466800af46cafcdd1b50',
    '5c5c0549f0b9d39dbeabf7fe0978f4ef6b4ca70486678ceb69164eceb2ddb440',
    'd34eae9cbe9d6abf09a8618a415a17696dac54a043751d9a9aa63123e8379312',
    '668a1c4bb59077c54a1d5cdf2472ed7d3790ec923e2b39646de38f5e976dc8ea',
    '6b8f8a770d2b38ddcc8e70b1726eb19a7ed7a0590618e452246b3ecfe15916a0',
    'd3d7f726079cf39f928c9af52667c7c1df9872b1cf2b014510ca3dd6de1627ea',
    '3035910a80950663b45951a1dbd31d43c928cb3b0ffcf4ac30ca3a233c4e662e',
  ];
  const { bridge, frames } = harness(t, { newTurnId: () => '01FIXTURETURN001', respond: async () => {},
    commentary: true, emitUsage: true, emitTurnStop: true, threadPerSession: true });
  const scope = { sessionID: 'ses_fixture', messageID: 'msg_fixture' };
  const part = fields => bridge.onPart({ ...scope, ...fields });
  for (const text of ['The emitter', 'The emitter is live', 'The emitter is live and lossless.']) {
    await part({ id: 'text', type: 'text', text });
    await bridge.flushAll();
  }
  await part({ id: 'reason', type: 'reasoning', text: 'Checking that seq stays contiguous.' });
  const tool = (name, state) => part({ id: name, type: 'tool', tool: name, state });
  const filePath = 'crates/heddle-agent/src/store.rs';
  const edit = { input: { filePath }, title: filePath };
  await tool('edit', { ...edit, status: 'running' });
  await tool('edit', { ...edit, status: 'completed', time: { start: 1_000_000, end: 1_001_240 }, output:
    `--- a/${filePath}\n+++ b/${filePath}\n@@ -283,7 +283,7 @@\n-        if ev.seq <= turn.high_seq {\n+        if ev.seq <= turn.high_seq && !completes_tool {\n` });
  const shell = { input: { command: 'cargo test --workspace' } };
  await tool('bash', { ...shell, status: 'running' });
  await tool('bash', { ...shell, status: 'error', error: 'test result: FAILED. 1 failed; 391 passed',
    time: { start: 2_000_000, end: 2_004_210 } });
  await tool('webfetch', { input: { url: 'https://example.org/versions' }, status: 'completed',
    output: '{"versions":["v1.11","v1.12"],"unstable":{"org.matrix.simplified_msc3575":true}}',
    time: { start: 3_000_000, end: 3_000_310 } });
  await bridge.onPermission({ ...scope, id: 'perm_fixture', type: 'bash', title: 'rm -rf ./target',
    metadata: { command: 'rm -rf ./target', cwd: '/home/you/heddle' } });
  await bridge.handleReaction(frames.at(-1).eventId, '✅', '@you:matrix.example.org');
  await bridge.onMessageComplete(scope.sessionID, scope.messageID, { modelID: 'claude-opus-5', cost: 0.0412,
    tokens: { input: 18422, output: 970 } });
  assert.equal(frames.length, hashes.length);
  for (const [i, { event }] of frames.entries()) {
    const json = `${JSON.stringify(event, null, '\t')}\n`;
    assert.equal(createHash('sha256').update(json).digest('hex'), hashes[i], `Fixture ${i} drifted:\n${json}`);
  }
  const resolved = [...new Map(frames.map(f => [f.eventId, f.event.seq])).values()];
  assert.deepEqual(resolved, [1, 2, 3, 4, 5, 6, 7, 8]);
});
