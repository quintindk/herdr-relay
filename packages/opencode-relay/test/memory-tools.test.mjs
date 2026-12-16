import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import plugin from '../server.mjs';
import { headlessSessionPermissions } from '../../../src/headless-permissions.mjs';
import { MemoryStore } from '../../../src/memory-store.mjs';

const memoryTools = ['relay_memory_put', 'relay_memory_search', 'relay_memory_list', 'relay_memory_delete'];
const model = { providerID: 'fixture', id: 'model' };
const sessionID = 'ses_memory';
const habit = [
  'Operational memory: when Quintin establishes a durable preference, correction, architectural decision or cross-machine fact, store a concise atomic entry (<= 500 chars) with relay_memory_put (use a stable key to update facts in place).',
  'Check shared context with relay_memory_search or relay_memory_list before assuming or re-asking.',
  'Never store raw transcripts, long docs (link the file path instead) or secrets/tokens (store secret pointers only).',
].join('\n');
const text = value => ({ type: 'text', text: value });
const contextEvent = (overrides = {}) => ({ sessionID, model, tools: {}, messages: [], system: [], ...overrides });

async function fixture(t, { binding = { bindingId: 'binding' }, handle = () => ({}) } = {}) {
  const root = mkdtempSync('/tmp/opencode/relay-memory-tools-'), socketPath = join(root, 'node.sock');
  const workerContextFile = join(root, 'worker.json'), requests = [];
  const node = createServer(async (req, res) => {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const request = { method: req.method, path: req.url, body: JSON.parse(Buffer.concat(data)) };
    requests.push(request);
    const result = handle(request, root);
    if (result === null) return req.socket.destroy();
    res.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result.json ?? result));
  }).listen(socketPath);
  t.after(async () => { await new Promise(resolve => node.close(resolve)); rmSync(root, { force: true, recursive: true }); });
  await once(node, 'listening');
  writeFileSync(workerContextFile, JSON.stringify({ socketPath, sessionId: sessionID, token: 'fixture', ...binding }), { mode: 0o600 });
  const tools = new Map(), hooks = new Map(), permissions = [];
  const hook = async (name, fn) => { hooks.set(name, fn); return { dispose() {} }; };
  const location = { directory: root };
  t.after(await plugin.setup({ options: { workerContextFile }, location,
    session: { hook, get: async ({ sessionID: id }) => ({ id, location, model }), update: async input => permissions.push(input.permissions) },
    tool: { hook, transform: async fn => { fn({ add: tool => tools.set(tool.name, tool) }); return { dispose() {} }; } },
    provider: { get: async () => ({ data: { integrationID: 'provider' } }) }, model: { list: async () => ({ data: [model] }) },
    integration: { connection: { active: async () => ({ type: 'env' }) } }, rpc: { register: async () => ({ dispose() {} }) },
  }));
  return { tools, requests, permissions, brief: hooks.get('context') };
}

test('memory tools register constrained schemas and forward exact payloads to the agent connector', async t => {
  const f = await fixture(t, { handle: request => ({ received: request.body }) });
  assert.deepEqual([...f.tools.keys()].filter(name => name.startsWith('relay_memory_')), memoryTools);
  for (const name of memoryTools) {
    assert.deepEqual(f.tools.get(name).options, { codemode: false });
    assert.equal(f.tools.get(name).input.additionalProperties, false);
  }
  const [put, search, list, del] = memoryTools.map(name => f.tools.get(name).input);
  const kinds = ['fact', 'preference', 'decision', 'person', 'thread'], readStatuses = ['active', 'proposed', 'all'];
  assert.deepEqual(put.required, ['scope', 'kind', 'content']);
  assert.deepEqual(put.properties.content, { type: 'string', maxLength: 500 });
  assert.deepEqual(put.properties.tags, { type: 'array', maxItems: 16, items: { type: 'string' } });
  assert.deepEqual(put.properties.kind.enum, kinds);
  assert.deepEqual(put.properties.status.enum, ['active', 'proposed']);
  assert.deepEqual(search.required, ['query']);
  assert.deepEqual(search.properties.kinds, { type: 'array', items: { enum: kinds } });
  assert.deepEqual(list.required, []);
  assert.deepEqual(list.properties.kind.enum, kinds);
  for (const schema of [search, list]) {
    assert.deepEqual(schema.properties.status.enum, readStatuses);
    assert.deepEqual(schema.properties.limit, { type: 'integer', minimum: 1, maximum: 100 });
  }
  assert.deepEqual(del.oneOf.map(branch => branch.required), [['id'], ['scope', 'key']]);

  const invoke = (name, body) => f.tools.get(`relay_memory_${name}`).execute(body, { sessionID });
  for (const body of [{}, { id: '' }, { id: ' ' }, { id: 1 }, { id: 'old', scope: 'owner' }, { id: 'old', key: 'name' },
    { id: 'old', scope: 'owner', key: 'name' }, { scope: 'owner' }, { key: 'name' }, { scope: ' ', key: 'name' }, { scope: 'owner', key: '' }]) {
    await assert.rejects(invoke('delete', body), { code: 'invalid_request', message: 'Choose memory ID or scope and key' });
  }
  assert.deepEqual(f.requests, [], 'invalid deletes must not reach the node');

  for (const [operation, body] of [
    ['put', { scope: 'owner', key: 'clock', kind: 'preference', content: 'Use a 24-hour clock.', tags: ['time'], pinned: true,
      expiresAt: '2027-01-01T00:00:00Z', status: 'active' }],
    ['search', { query: 'clock', scopes: ['owner'], kinds: ['preference'], tags: ['time'], status: 'all', limit: 3 }],
    ['list', { scope: 'owner', scopes: ['owner'], pinnedOnly: true, kind: 'preference', status: 'active', limit: 10, cursor: 'next' }],
    ['delete', { id: 'entry' }], ['delete', { scope: 'owner', key: 'clock' }],
  ]) {
    assert.deepEqual(JSON.parse((await invoke(operation, body)).content), { received: body });
    assert.deepEqual(f.requests.at(-1), { method: 'POST', path: `/agent/memory-${operation}`, body });
  }
});

test('enrolled interactive chat receives the habit and only bounded pinned context', async t => {
  const store = new MemoryStore({ database: ':memory:' });
  t.after(() => store.close());
  const agentId = 'mason', readableScopes = ['owner', 'agent:mason', 'domain:network'];
  for (let n = 0; n < 21; n++) store.put({ scope: 'owner', key: `owner-${n}`, kind: 'fact', content: 'Shared fact', pinned: true });
  store.put({ scope: 'agent:mason', kind: 'preference', content: 'My pinned preference', pinned: true });
  store.put({ scope: 'agent:other', kind: 'fact', content: 'Hidden fact', pinned: true });
  store.put({ scope: 'owner', kind: 'fact', content: 'Proposed fact', status: 'proposed', pinned: true });
  store.put({ scope: 'domain:network', key: 'cidr', kind: 'fact', content: 'Address ranges', tags: ['network'] });
  let boot = { memoryInject: 'pinned', ...store.bootContext({ agentId, readableScopes }) };
  const f = await fixture(t, { handle: ({ path }) => path === '/agent/memory-boot-context' ? boot : {} });
  const first = contextEvent();
  await f.brief(first);
  assert.deepEqual(first.system, [text(habit), text(boot.block)]);
  assert.ok(first.system[1].text.length <= 2000);
  const lines = first.system[1].text.split('\n');
  assert.equal(lines.length, 21);
  assert.equal(lines.at(-1), 'Available memory keys/tags: cidr, network');

  for (let n = 0; n < 21; n++) store.delete({ scope: 'owner', key: `owner-${n}` });
  store.put({ scope: 'owner', kind: 'fact', content: 'Shared fact', pinned: true });
  boot = { effectiveMemoryInject: 'pinned', ...store.bootContext({ agentId, readableScopes }) };
  const second = contextEvent();
  await f.brief(second);
  assert.deepEqual(second.system, [text(habit), text('- Shared fact\n- My pinned preference\nAvailable memory keys/tags: cidr, network')]);

  for (const block of ['x'.repeat(2001), '\n  ', undefined]) {
    boot = { memoryInject: 'pinned', block };
    const event = contextEvent();
    await f.brief(event);
    assert.deepEqual(event.system, [text(habit)]);
  }
  boot = { memoryInject: 'pinned', block: 'x'.repeat(2000) };
  const boundary = contextEvent();
  await f.brief(boundary);
  assert.deepEqual(boundary.system, [text(habit), text(boot.block)]);
});

test('unattached chats make no memory request or system changes', async t => {
  const f = await fixture(t, { binding: {} });
  for (const id of ['unattached', sessionID]) {
    const event = contextEvent({ sessionID: id });
    await f.brief(event);
    assert.deepEqual(event.system, []);
  }
  assert.deepEqual(f.requests, []);
});

const stale = { status: 409, json: { code: 'stale_binding' } };
const unavailable = [null, { status: 404, json: { code: 'not_found' } }, { status: 503, json: { code: 'backend_unavailable' } }];

test('a confirmed interactive chat keeps the habit through boot failures, except on stale bindings', async t => {
  let provision = { topic: null }, failure;
  const f = await fixture(t, { handle: ({ path }) => path === '/agent/memory-boot-context' ? failure : provision });
  for (failure of [...unavailable, stale]) {
    const event = contextEvent({ system: [text('Existing prompt')] });
    await f.brief(event);
    assert.deepEqual(event.system, failure === stale ? [text('Existing prompt')] : [text('Existing prompt'), text(habit)]);
    assert.deepEqual(f.requests.at(-1), { method: 'POST', path: '/agent/memory-boot-context', body: {} });
  }
  provision = stale;
  failure = { memoryInject: 'pinned', block: '- Must not appear' };
  f.requests.length = 0;
  const replaced = contextEvent();
  await f.brief(replaced);
  assert.deepEqual(replaced.system, []);
  assert.deepEqual(f.requests, [{ method: 'POST', path: '/agent/interactive-context', body: {} }]);
});

test('active headless runs and idle notices retain memory tools and respect injection settings', async t => {
  let noticeOnly = false, readiness = false, bootFailure;
  const block = '- A pinned fact';
  const f = await fixture(t, { binding: { headlessSetupId: 'setup' }, handle: ({ path, body }, directory) => {
    switch (path) {
      case '/work/current':
        return noticeOnly ? { status: 409, json: { code: 'work_ambiguous' } } : { execution: { id: 'execution', runId: 'run' } };
      case '/work/headless-access':
      case '/agent/headless-access':
        return body.noticeOnly || path.startsWith('/work/') ?
          { id: 'setup', sessionId: sessionID, model, directory, contract: 'SKILL.md', noticeOnly, readiness, permissions: { mcp: false, shell: false } } :
          { contractInstructions: 'Run the job.' };
      case '/agent/memory-boot-context': return bootFailure !== undefined ? bootFailure : { effectiveMemoryInject: noticeOnly ? 'pinned' : 'off', block };
      default: return { received: body };
    }
  } });
  const toolSet = () => Object.fromEntries([...memoryTools, 'relay_work_submit', 'shell'].map(name => [name, f.tools.get(name) ?? {}]));
  const rule = name => ({ action: name, resource: '*', effect: 'allow' });
  for (const name of memoryTools) {
    const permissions = headlessSessionPermissions({ directory: '/work', contract: 'SKILL.md', permissions: { mcp: false, shell: false } });
    assert.ok(permissions.some(item => item.action === name && item.effect === 'allow'));
  }
  const run = contextEvent({ tools: toolSet() });
  await f.brief(run);
  assert.deepEqual(Object.keys(run.tools), [...memoryTools, 'relay_work_submit']);
  assert.deepEqual(run.system, [text('Current job instructions:\nRun the job.'), text(habit)]);
  for (const name of memoryTools) assert.ok(f.permissions.at(-1).some(item => item.action === name && item.effect === 'allow'));

  readiness = true;
  f.requests.length = 0;
  const probe = contextEvent({ tools: toolSet() });
  await f.brief(probe);
  assert.deepEqual(probe.system, [text('Current job instructions:\nRun the job.')]);
  assert.ok(!f.requests.some(({ path }) => path === '/agent/memory-boot-context'));

  readiness = false;
  noticeOnly = true;
  const notice = contextEvent({ tools: toolSet() });
  await f.brief(notice);
  assert.deepEqual(Object.keys(notice.tools), memoryTools);
  assert.deepEqual(notice.system, [text(habit), text(block)]);
  for (const name of memoryTools) assert.deepEqual(f.permissions.at(-1).find(item => item.action === name), rule(name));
  assert.deepEqual(JSON.parse((await notice.tools.relay_memory_list.execute({ scope: 'owner' }, { sessionID })).content), { received: { scope: 'owner' } });

  for (const idle of [false, true]) {
    noticeOnly = idle;
    const baseSystem = idle ? [] : [text('Current job instructions:\nRun the job.')];
    for (bootFailure of [...unavailable, stale]) {
      const event = contextEvent({ tools: toolSet() });
      await f.brief(event);
      assert.deepEqual(event.system, bootFailure === stale ? baseSystem : [...baseSystem, text(habit)]);
    }
  }
});
