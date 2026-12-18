import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { stripVTControlCharacters } from 'node:util';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBoard } from '../src/native-board.mjs';
import { TaskBoardInkApp } from '../src/task-board-ink.mjs';

const tick = (ms = 55) => new Promise(resolve => setTimeout(resolve, ms));
const frame = app => stripVTControlCharacters(app.lastFrame() ?? '');
async function press(app, ...inputs) { for (const input of inputs) { app.stdin.write(input); await tick(); } }
async function shows(app, pattern) {
  for (let i = 0; i < 50 && !pattern.test(frame(app)); i++) await tick();
  assert.match(frame(app), pattern);
}
const { enter, esc, up, down, home, end, halfUp, halfDown } = { enter: '\r', esc: '\x1b', up: '\x1b[5~', down: '\x1b[6~', home: '\x1b[H', end: '\x1b[F', halfUp: '\x15', halfDown: '\x04' };
const row = (key, fields = {}) => ({ id: key, key, scope: 'owner', kind: 'fact', status: 'active', content: `${key} content`, pinned: false, tags: [], ...fields });
async function mount(t, read, options = {}) {
  const app = render(React.createElement(TaskBoardInkApp, { width: 100, height: 22, interval: 60000, ...options,
    read: async () => ({ companies: [], agents: [], tasks: [], inbox: [], projects: [], routines: [], memoryAvailable: true, memories: read() }) }));
  t.after(() => app.unmount());
  for (let i = 0; i < 50 && !frame(app).includes('● LIVE'); i++) await tick();
  assert.match(frame(app), /RELAY \/ TASKS/);
  return app;
}

test('Memory is the sixth tab; filters, live search and confirmed actions work', async t => {
  let memories = [row('OWNER-ACTIVE'), row('DOMAIN-PROPOSED', { scope: 'domain:infra', status: 'proposed', tags: ['unique-tag'] }),
    row('TASK-ACTIVE', { scope: 'task:one', pinned: true }), row('AGENT-ACTIVE', { scope: 'agent:one' })];
  const calls = [];
  const app = await mount(t, () => memories, {
    searchMemories: async args => { calls.push(['search', args]); return { items: memories.filter(item => item.tags.includes('unique-tag')) }; },
    approveMemory: async ({ id }) => { calls.push(['approve', id]); memories = memories.map(item => item.id === id ? { ...item, status: 'active' } : item); },
    pinMemory: async ({ id, pinned }) => { calls.push(['pin', id, pinned]); memories = memories.map(item => item.id === id ? { ...item, pinned } : item); },
    deleteMemory: async ({ id }) => { calls.push(['delete', id]); memories = memories.filter(item => item.id !== id); },
  });
  for (const label of ['AGENTS', 'INBOX', 'GRANTS', 'SCHEDULE', 'MEMORY']) {
    await press(app, '\t'); assert.ok(frame(app).includes(`RELAY / ${label}`), frame(app));
  }
  assert.doesNotMatch(frame(app), /DOMAIN-PROPOSED/);
  await press(app, '\t'); assert.match(frame(app), /RELAY \/ SECRETS/);
  await press(app, '\t'); assert.match(frame(app), /RELAY \/ TASKS/);
  await press(app, '\x1b[Z', '\x1b[Z'); assert.match(frame(app), /RELAY \/ MEMORY/);
  await press(app, '3'); assert.match(frame(app), /\[Pinned\]/); assert.match(frame(app), /TASK-ACTIVE/); assert.doesNotMatch(frame(app), /OWNER-ACTIVE/);
  await press(app, '\x1b[C', 'f'); assert.match(frame(app), /\[All\]/); assert.match(frame(app), /OWNER-ACTIVE/); assert.doesNotMatch(frame(app), /TASK-ACTIVE/);
  await press(app, 'f'); assert.match(frame(app), /AGENT-ACTIVE/);
  await press(app, 'f', '2', '/', 'uniq'); await tick(200);
  assert.deepEqual(calls.at(-1), ['search', { query: 'uniq', status: 'proposed', scope: 'domain:*', limit: 100 }]);
  await press(app, enter, enter); assert.match(frame(app), /Memory detail/); assert.match(frame(app), /unique-tag/);
  await press(app, 'a'); assert.deepEqual(calls.at(-1), ['approve', 'DOMAIN-PROPOSED']); assert.match(frame(app), /Memory approved/);
  await press(app, 'p'); assert.deepEqual(calls.at(-1), ['pin', 'DOMAIN-PROPOSED', true]); assert.match(frame(app), /Memory pinned/);
  await press(app, 'x', esc); assert.match(frame(app), /Memory detail/); assert.equal(calls.some(([type]) => type === 'delete'), false);
  await press(app, 'x', enter); assert.ok(calls.some(([type, id]) => type === 'delete' && id === 'DOMAIN-PROPOSED'));
  assert.match(frame(app), /Memory deleted/);
});

test('Narrow Memory view pages within tall rows, keeps selection on refresh and falls back to local search', async t => {
  let memories = [row('TALL', { content: Array.from({ length: 28 }, (_, i) => `Line ${i}`).join('\n') }),
    ...Array.from({ length: 12 }, (_, i) => row(`ROW-${i}`, { scope: 'domain:infra', kind: 'decision' }))];
  const app = await mount(t, () => memories, { width: 34, height: 17 });
  await press(app, '\x1b[Z', '\x1b[Z');
  assert.match(frame(app), /RELAY \/ MEMORY/); assert.match(frame(app), /TALL/);
  await press(app, down, halfDown); assert.doesNotMatch(frame(app), /TALL/); assert.match(frame(app), /Line (1[0-9]|[6-9])/);
  await press(app, halfUp, up); assert.match(frame(app), /TALL/);
  await press(app, 'j', end, enter); assert.match(frame(app), /ROW-11/);
  await press(app, esc, home, 'j', '\x1b[B', enter); assert.match(frame(app), /ROW-1/);
  await press(app, esc);
  memories = [...memories].reverse();
  await press(app, 'r', enter); assert.match(frame(app), /ROW-1 ·/); // Selection follows the ID, not its old index.
  await press(app, esc, 'G', enter); assert.match(frame(app), /TALL/);
  await press(app, end); assert.match(frame(app), /Line 27/);
  await press(app, home); assert.match(frame(app), /TALL/);
  await press(app, esc, 'g', enter); assert.match(frame(app), /ROW-11/);
  await press(app, esc, '/', 'decision', enter); assert.match(frame(app), /ROW-11/); assert.doesNotMatch(frame(app), /TALL/);
  assert.ok(frame(app).split('\n').every(line => [...line].length <= 34), frame(app));
});

test('Board fetches Memory only on its tab, and list and search failures stay there', async t => {
  const reads = [];
  let memoryFails = true;
  const board = nativeBoard(async (_method, path) => {
    if (path === '/v1/info') return { userId: 'owner', instanceId: 'instance', features: { operationalMemory: true } };
    if (path.startsWith('/v1/memories')) {
      reads.push(path);
      if (memoryFails) throw new Error('Memory endpoint unavailable');
      if (path.startsWith('/v1/memories/search')) throw new Error('Memory search unavailable');
      return { items: [row('MEMORY-RECOVERED')], nextCursor: null, total: 1 };
    }
    return { items: path.startsWith('/v1/tasks?') ? [{ id: 'one', title: 'Task still visible', status: 'todo' }] : [] };
  });
  const app = render(React.createElement(TaskBoardInkApp, { width: 100, height: 22, interval: 60000, ...board }));
  t.after(() => app.unmount());
  for (let i = 0; i < 50 && !frame(app).includes('Task still visible'); i++) await tick();
  assert.match(frame(app), /Task still visible/);
  assert.deepEqual(reads, []);
  await press(app, '\x1b[Z', '\x1b[Z');
  assert.match(frame(app), /RELAY \/ MEMORY/);
  assert.match(frame(app), /Memory could not load: Memory endpoint unavailable/);
  assert.doesNotMatch(frame(app), /OFFLINE|No matching memories/);
  await press(app, '\t', '\t');
  assert.match(frame(app), /Task still visible/);
  assert.doesNotMatch(frame(app), /Memory endpoint unavailable|OFFLINE/);
  assert.deepEqual(reads, ['/v1/memories?status=active&limit=100']);
  memoryFails = false;
  await press(app, '\x1b[Z', '\x1b[Z');
  assert.match(frame(app), /MEMORY-RECOVERED/);
  assert.deepEqual(reads, Array(2).fill('/v1/memories?status=active&limit=100'));
  await press(app, '/', 'needle', enter);
  await shows(app, /Memory could not load: Memory search unavailable/);
  await press(app, '\t', '\t');
  assert.match(frame(app), /Task still visible/);
  assert.doesNotMatch(frame(app), /Memory search unavailable|OFFLINE/);
});

test('Live Memory filters before paging, searches wildcard scopes with FTS and loads the next page on m', async t => {
  const backend = await startBackend({ database: ':memory:', memorySweepIntervalMs: 0 });
  const { token } = backend.store.bootstrap();
  for (let i = 0; i < 100; i++) backend.memoryStore.put({ key: `owner-${i}`, scope: 'owner', kind: 'fact', pinned: true, content: 'Owner note' });
  backend.memoryStore.put({ key: 'billing-note', scope: 'domain:billing', status: 'proposed', kind: 'fact', tags: ['reconciliation'], content: 'Invoice reconciliation' });
  const api = nativeBackendClient({ url: backend.origin, token }), requests = [];
  const board = nativeBoard((method, path, ...args) => {
    if (path.startsWith('/v1/memories')) requests.push(new URL(path, backend.origin));
    return api(method, path, ...args);
  });
  const app = render(React.createElement(TaskBoardInkApp, { width: 100, height: 22, interval: 60000, initialView: 'memory', ...board }));
  t.after(async () => { app.unmount(); await backend.close(); });

  await shows(app, /owner-\d+/);
  await press(app, '2');
  await shows(app, /billing-note · domain:billing/);
  assert.equal(requests.at(-1).searchParams.get('status'), 'proposed');

  await press(app, '4');
  await shows(app, /Showing 100 of 101 · m more/);
  assert.doesNotMatch(frame(app), /billing-note/);
  await press(app, 'f', 'f', 'f');
  await shows(app, /billing-note · domain:billing/);
  assert.equal(requests.at(-1).searchParams.get('scope'), 'domain:*');
  await press(app, '/', 'reconcil', enter);
  await shows(app, /billing-note · domain:billing/);
  assert.equal(requests.at(-1).pathname, '/v1/memories/search');
  assert.equal(requests.at(-1).searchParams.get('scope'), 'domain:*');
  assert.equal(requests.at(-1).searchParams.get('q'), 'reconcil');
  await press(app, esc, 'f', 'f');
  await shows(app, /Showing 100 of 101 · m more/);
  const before = requests.length;
  await press(app, 'G');
  assert.equal(requests.length, before, 'G only moves within the loaded rows');
  assert.doesNotMatch(frame(app), /billing-note/);
  await press(app, 'm');
  for (let i = 0; i < 50 && /m more/.test(frame(app)); i++) await tick();
  assert.equal(requests.length, before + 1);
  assert.ok(requests.at(-1).searchParams.get('cursor'));
  assert.doesNotMatch(frame(app), /m more/);
  await press(app, 'j');
  await shows(app, /billing-note · domain:billing/);
});

test('Memory loads on the first refresh when selected as the initial view', async t => {
  const refreshes = [];
  const app = render(React.createElement(TaskBoardInkApp, { width: 100, height: 22, interval: 60000, initialView: 'memory',
    read: async (_signal, options) => {
      refreshes.push(options);
      return { companies: [], agents: [], tasks: [], inbox: [], projects: [], routines: [], memoryAvailable: true, memories: [row('MEMORY-FIRST')] };
    } }));
  t.after(() => app.unmount());
  for (let i = 0; i < 50 && !frame(app).includes('MEMORY-FIRST'); i++) await tick();
  assert.match(frame(app), /RELAY \/ MEMORY/);
  assert.match(frame(app), /MEMORY-FIRST/);
  assert.deepEqual(refreshes, [{ includeMemory: true }]);
});
