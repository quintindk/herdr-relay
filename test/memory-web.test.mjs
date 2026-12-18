import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startBackend } from '../src/backend-service.mjs';
import { createBoardTransport } from '../src/web-api.mjs';
import { loadMemoryRange, memorySelection } from '../src/web/memory-view.js';

async function fixture(t) {
  const root = mkdtempSync('/tmp/opencode/relay-memory-web-'), maintenanceFile = join(root, 'maintenance.json');
  const backend = await startBackend({ database: ':memory:', webPort: 0, maintenanceFile });
  t.after(async () => { await backend.close(); rmSync(root, { recursive: true, force: true }); });
  const get = (path, opts) => fetch(backend.webOrigin + path, opts);
  const post = (path, body, headers = {}) => get(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const form = (path, fields, headers = {}) => get(path, { method: 'POST', body: new URLSearchParams(fields), headers, redirect: 'manual' });
  return { ...backend, get, post, form, maintenance: () => writeFileSync(maintenanceFile, '{}') };
}
const json = async (result, status = 200) => {
  const response = await result, data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  return data;
};
const input = { scope: 'domain:infra', kind: 'decision', content: 'Keep nebula backups', tags: ['recovery'], status: 'proposed', key: 'backup' };

async function memoryResponse(reply) {
  const data = await reply.json();
  if (!reply.ok) throw Object.assign(Error(data.message), { status: reply.status });
  return data;
}
const memoryReader = (fixture, query = {}) => (cursor, limit, signal) => {
  const params = new URLSearchParams({ ...query, limit });
  if (cursor) params.set('cursor', cursor);
  return fixture.get(`/api/memories?${params}`, { signal }).then(memoryResponse);
};
const memoryVerifier = (fixture, query = {}) => (id, signal) =>
  fixture.get(`/api/memories/${id}?${new URLSearchParams(query)}`, { signal }).then(memoryResponse);

async function loadPages(read, count) {
  let page = await loadMemoryRange(read);
  for (let i = 1; i < count; i++) {
    assert.ok(page.nextCursor);
    page = await loadMemoryRange(read, { items: page.items, cursor: page.nextCursor });
  }
  return page;
}

async function changes(fixture) {
  const stream = await fixture.get('/api/events', { signal: AbortSignal.timeout(5000) });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader(), decoder = new TextDecoder();
  let buffer = '';
  return {
    async next() {
      for (;;) {
        while (!buffer.includes('\n\n')) {
          const { value, done } = await reader.read(); assert.equal(done, false);
          buffer += decoder.decode(value, { stream: true });
        }
        const stop = buffer.indexOf('\n\n'), frame = buffer.slice(0, stop);
        buffer = buffer.slice(stop + 2);
        if (frame.startsWith('event: change\ndata: ')) return JSON.parse(frame.split('\ndata: ')[1]);
      }
    },
    close: () => reader.cancel(),
  };
}

test('Web Memory API supports ranked search, filters, cursors and guarded writes', async t => {
  const f = await fixture(t);
  const created = (await json(f.post('/api/memories', input))).memory;
  const other = (await json(f.post('/api/memories', { ...input, scope: 'owner', kind: 'fact', status: 'active', pinned: true }))).memory;
  assert.deepEqual((await json(f.get('/api/board'))).counts.memories, { total: 2, proposed: 1 });
  assert.equal((await json(f.get('/api/board'))).features.operationalMemory, true);
  const first = await json(f.get('/api/memories?limit=1'));
  assert.deepEqual(first.items.map(item => item.id), [other.id]);
  assert.deepEqual((await json(f.get(`/api/memories?limit=1&cursor=${first.nextCursor}`))).items.map(item => item.id), [created.id]);
  for (const query of ['q=nebul&scope=domain:*&kind=decision&status=proposed', 'q=recovery&scope=domain:infra']) {
    assert.deepEqual((await json(f.get(`/api/memories?${query}`))).items.map(item => item.id), [created.id]);
  }
  assert.deepEqual((await json(f.get('/api/memories?q=nebul&pinnedOnly=1'))).items.map(item => item.id), [other.id]);
  const path = `/api/memories/${created.id}`;
  assert.deepEqual(await json(f.get(`${path}?scope=domain:*&kind=decision&status=proposed&pinnedOnly=0`)), { memory: created, matches: true });
  for (const filter of ['scope=owner', 'kind=fact', 'status=active', 'pinnedOnly=1']) {
    assert.deepEqual(await json(f.get(`${path}?${filter}`)), { memory: created, matches: false });
  }
  for (const filter of ['kind=unknown', 'status=unknown', 'pinnedOnly=yes', 'scope=unknown', 'q=backup']) await json(f.get(`${path}?${filter}`), 400);
  assert.equal((await json(f.post(`${path}/update`, { status: 'active', pinned: true, content: 'New backup location', tags: ['north'] }))).pinned, true);
  assert.deepEqual((await json(f.get('/api/memories?q=north&status=active'))).items.map(item => item.id), [created.id]);
  const fakeSecret = `ghp_${'a'.repeat(25)}`;
  assert.equal((await json(f.post('/api/memories', { ...input, content: fakeSecret }), 400)).code, 'memory_secret_rejected');
  assert.equal((await json(f.post(`${path}/update`, { tags: [fakeSecret] }), 400)).code, 'memory_secret_rejected');
  assert.equal((await json(f.post(`${path}/delete`, {}, { Origin: 'https://other.invalid' }), 403)).code, 'cross_origin_forbidden');
  assert.equal((await json(f.post(`${path}/delete`, {}, { 'Sec-Fetch-Site': 'cross-site' }), 403)).code, 'cross_site_forbidden');
  assert.equal((await json(f.post(`${path}/delete`, {}))).deleted, true);
  assert.equal((await json(f.get(path), 404)).code, 'not_found');
  f.maintenance();
  for (const url of ['/api/memories', `${path}/update`, `${path}/delete`]) {
    assert.equal((await json(f.post(url, input), 503)).code, 'maintenance');
  }
  assert.equal((await json(f.get('/api/memories'))).total, 1);
  assert.equal((await json(f.get(`/api/memories/${other.id}`))).matches, true);
});

test('Native and Web memory writes both emit compact SSE events', async t => {
  const f = await fixture(t);
  const { token } = f.store.bootstrap();
  const events = await changes(f);
  try {
    const native = await json(fetch(`${f.origin}/v1/memories`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input) }));
    const change = await events.next();
    assert.deepEqual(Object.keys(change), ['type', 'entityId', 'at']);
    assert.equal(change.type, 'memory.changed'); assert.equal(change.entityId, native.memory.id);
    await json(f.post(`/api/memories/${native.memory.id}/update`, { pinned: true }));
    assert.equal((await events.next()).entityId, native.memory.id);
  } finally { await events.close(); }
});

test('Memory refresh after SSE keeps all loaded pages and the exact selected ID, or clears it after removal', async t => {
  const f = await fixture(t);
  for (let i = 1; i <= 53; i++) f.memoryStore.put({ ...input, key: `entry-${i}` });
  const read = memoryReader(f);
  const first = await loadMemoryRange(read);
  assert.equal(first.items.length, 50);
  const loaded = await loadMemoryRange(read, { items: first.items, cursor: first.nextCursor });
  assert.equal(loaded.items.length, 53);
  const selected = loaded.items.at(-1).id;
  const events = await changes(f);
  try {
    const incoming = (await json(f.post('/api/memories', { ...input, key: 'entry-54', pinned: true }))).memory;
    assert.equal((await events.next()).type, 'memory.changed');
    const refreshed = await loadMemoryRange(read, { items: loaded.items });
    assert.equal(refreshed.items.length, 54);
    assert.equal(refreshed.items[0].id, incoming.id);
    assert.deepEqual(refreshed.items.slice(1).map(item => item.id), loaded.items.map(item => item.id));
    assert.equal(memorySelection(refreshed.items, selected), selected);

    await json(f.post(`/api/memories/${selected}/delete`, {}));
    assert.equal((await events.next()).entityId, selected);
    const afterDelete = await loadMemoryRange(read, { items: refreshed.items });
    assert.equal(afterDelete.items.length, 53);
    assert.equal(memorySelection(afterDelete.items, selected), null);
  } finally { await events.close(); }
});

test('Memory refresh follows the selection from position 100 to 101 after a pinned insertion', async t => {
  const f = await fixture(t);
  for (let i = 1; i <= 100; i++) f.memoryStore.put({ ...input, key: `entry-${i}` });
  const read = memoryReader(f), verify = memoryVerifier(f);
  const loaded = await loadPages(read, 2);
  assert.equal(loaded.items.length, 100);
  const selectedId = loaded.items.at(-1).id;
  const events = await changes(f);
  try {
    const incoming = (await json(f.post('/api/memories', { ...input, key: 'entry-101', pinned: true }))).memory;
    assert.equal((await events.next()).entityId, incoming.id);
    const calls = [];
    const result = await loadMemoryRange(read, { items: loaded.items, selectedId, verifySelected: (id, signal) => {
      calls.push(id);
      return verify(id, signal);
    } });
    assert.deepEqual(calls, [selectedId]);
    assert.deepEqual(result.items.map(item => item.id), [incoming.id, ...loaded.items.map(item => item.id)]);
    assert.equal(memorySelection(result.items, selectedId, result.selectedItem), selectedId);
    assert.equal(result.selectedItem, null); // The record is in the list, so no inspector fallback is needed.
  } finally { await events.close(); }
});

test('Memory refresh uses fresh inspector data when the selection is beyond the 500-row cap', async t => {
  const f = await fixture(t);
  const selected = f.memoryStore.put(input).memory;
  for (let i = 1; i < 500; i++) f.memoryStore.put({ ...input, key: `entry-${i}`, pinned: true });
  const read = memoryReader(f), loaded = await loadPages(read, 10);
  assert.equal(loaded.items.length, 500);
  assert.equal(loaded.items.at(-1).id, selected.id);
  f.memoryStore.put({ ...input, key: 'entry-501', pinned: true });
  const fresh = f.memoryStore.update(selected.id, { content: 'Fresh inspector content' });
  const result = await loadMemoryRange(read, { items: loaded.items, selectedId: selected.id, verifySelected: memoryVerifier(f) });
  assert.equal(result.items.length, 500);
  assert.equal(result.nextCursor, null);
  assert.ok(!result.items.some(item => item.id === selected.id));
  assert.deepEqual(result.selectedItem, fresh);
  assert.equal(memorySelection(result.items, selected.id, result.selectedItem), selected.id);
});

test('Memory refresh does not fetch extra pages for a deleted or filter-excluded selection', async t => {
  const f = await fixture(t);
  for (let i = 1; i <= 103; i++) f.memoryStore.put({ ...input, key: `entry-${i}` });
  const filters = { status: 'proposed', scope: 'domain:*', kind: 'decision' };
  const read = memoryReader(f, filters), verify = memoryVerifier(f, filters);
  const loaded = await loadPages(read, 2);
  const [deleted, excluded] = loaded.items.slice(-2);
  await json(f.post(`/api/memories/${deleted.id}/delete`, {}));
  await json(f.post(`/api/memories/${excluded.id}/update`, { status: 'active' }));
  for (const selectedId of [deleted.id, excluded.id]) {
    let pages = 0, lookups = 0;
    const result = await loadMemoryRange((...args) => { pages++; return read(...args); }, {
      items: loaded.items, selectedId, verifySelected: (...args) => { lookups++; return verify(...args); },
    });
    assert.equal(pages, 2);
    assert.equal(lookups, 1);
    assert.equal(result.items.length, 100);
    assert.ok(result.nextCursor);
    assert.equal(result.selectedItem, null);
    assert.equal(result.error, null);
    assert.equal(memorySelection(result.items, selectedId, result.selectedItem), null);
  }
});

test('A failed Memory search discards old rows, cursor and selection until another valid query succeeds', async t => {
  const f = await fixture(t);
  const { memory } = f.memoryStore.put(input);
  const valid = memoryReader(f, { q: 'nebula' });
  const loaded = await loadMemoryRange(valid);
  const selected = memorySelection(loaded.items, memory.id);
  assert.equal(selected, memory.id);
  const q = Array.from({ length: 129 }, (_, i) => `term${i}`).join(' ');
  const failure = await loadMemoryRange(memoryReader(f, { q }), { items: loaded.items });
  assert.deepEqual(failure, { items: [], nextCursor: null, selectedItem: null, error: 'Memory query has too many terms' });
  const cleared = memorySelection(failure.items, selected);
  assert.equal(cleared, null);
  const recovered = await loadMemoryRange(valid, { items: failure.items });
  assert.equal(recovered.error, null);
  assert.equal(recovered.items[0].id, memory.id);
  assert.equal(memorySelection(recovered.items, cleared), null);
});

test('Memory SPA is served under strict CSP and SSR supports create, filters, approve, pin and confirmed delete', async t => {
  const f = await fixture(t);
  const spa = await f.get('/'), assets = await (await f.get('/assets/app.js')).text();
  assert.match(spa.headers.get('content-security-policy'), /script-src 'self'/);
  assert.doesNotMatch(spa.headers.get('content-security-policy'), /unsafe-inline/);
  assert.match(await spa.text(), /<kbd>1–7<\/kbd> views/);
  assert.match(assets, /'Schedule', 'Memory'/); assert.match(assets, /\/api\/memories/); assert.doesNotMatch(assets, /innerHTML/);
  const content = '<img src=x onerror=alert(1)> nebula';
  let reply = await f.form('/agent/memory', { scope: 'owner', kind: 'fact', content, status: 'proposed' });
  assert.equal(reply.status, 303);
  const receipt = await f.get(reply.headers.get('location'));
  assert.equal(receipt.status, 200);
  assert.match(await receipt.text(), /Memory saved/);
  reply = await f.get('/agent/memory?q=nebula&scope=owner&kind=fact&status=proposed');
  assert.match(reply.headers.get('content-security-policy'), /default-src 'none'/);
  const html = await reply.text();
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/); assert.doesNotMatch(html, /<img src=x/);
  const [, id] = html.match(/\/agent\/memory\/(mem_[^/]+)\/approve/);
  assert.match(html, new RegExp(`/agent/memory/${id}/pin`));
  assert.match(html, new RegExp(`/agent/memory/${id}/delete`));
  const path = `/agent/memory/${id}`;
  assert.equal((await f.form(`${path}/approve`, {})).status, 303);
  assert.equal((await f.form(`${path}/pin`, { pinned: '1' })).status, 303);
  assert.equal((await f.form(`${path}/delete`, {})).status, 400);
  assert.equal((await f.form(`${path}/delete`, { confirm: '1' }, { Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await f.form(`${path}/delete`, { confirm: '1' })).status, 303);
});

test('SSR Memory error pages never reflect raw submitted fields in headers or body', async t => {
  const f = await fixture(t);
  const fakeSecret = `ghp_${'r'.repeat(25)}`;
  const { memory } = f.memoryStore.put(input);
  for (const [path, message] of [
    ['/agent/memory', /Memory contains a possible secret/],
    [`/agent/memory/${memory.id}/delete`, /Confirm memory deletion/],
    [`/agent/memory/${memory.id}/pin`, /Pin requires a boolean value/],
  ]) {
    const reply = await f.form(path, { ...input, content: fakeSecret, expectedRevision: fakeSecret });
    assert.equal(reply.status, 400);
    for (const [name, value] of reply.headers) assert.equal(`${name} ${value}`.includes(fakeSecret), false);
    const html = await reply.text();
    assert.equal(html.includes(fakeSecret), false);
    assert.match(html, message);
    assert.match(html, /role="alert" class="banner banner-err"><dl><dt>status<\/dt><dd>400<\/dd>/);
    assert.doesNotMatch(html, /expectedRevision|data-revision/);
  }
});

test('Native board transport pages memory separately and remains compatible without memory', async t => {
  const f = await fixture(t);
  const { board } = createBoardTransport(f.store, { memoryStore: f.memoryStore });
  const last = (await board.putMemory(input)).memory;
  for (let i = 0; i < 101; i++) f.memoryStore.put({ ...input, key: `entry-${i}` });
  const firstPage = await board.listMemories({ status: 'all', limit: 100 });
  assert.equal(firstPage.total, 102);
  assert.equal(firstPage.items.length, 100);
  assert.ok(firstPage.nextCursor);
  assert.equal((await board.listMemories({ status: 'all', limit: 100, cursor: firstPage.nextCursor })).items.length, 2);
  const snapshot = await board.read();
  assert.equal(snapshot.memoryAvailable, true);
  assert.equal(snapshot.memories, undefined);
  assert.equal((await board.searchMemories({ query: 'backu', status: 'proposed', scope: 'domain:*', limit: 1 })).items.length, 1);
  assert.equal((await board.approveMemory({ id: last.id })).status, 'active');
  assert.equal((await board.pinMemory({ id: last.id, pinned: true })).pinned, true);
  assert.equal((await board.deleteMemory({ id: last.id })).deleted, true);
  const old = await createBoardTransport(f.store).board.read();
  assert.equal(old.memoryAvailable, false);
});
