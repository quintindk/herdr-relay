import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MemoryStore } from '../src/memory-store.mjs';

const input = { scope: 'owner', kind: 'fact', content: 'Relay runs on Powerplant' };
function fixture(t) {
  const store = new MemoryStore({ database: ':memory:' });
  t.after(() => store.close());
  return store;
}

function checkFts(store) {
  store.db.exec("INSERT INTO memories_fts(memories_fts) VALUES ('integrity-check')");
  // rank=1 also compares every term in the index with the external content.
  store.db.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES ('integrity-check', 1)");
}

test('creates a private WAL sidecar and keeps memory across reopening without migrating another database', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'relay-memory-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let id;
  const first = new MemoryStore({ stateDir });
  try {
    assert.equal(statSync(join(stateDir, 'memory.sqlite')).mode & 0o777, 0o600);
    assert.equal(first.db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(first.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(first.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    const { sql } = first.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memories_fts'").get();
    assert.match(sql, /content='memories'/);
    assert.match(sql, /content_rowid='rowid'/);
    id = first.put(input).memory.id;
    for (const suffix of ['-wal', '-shm']) assert.equal(statSync(join(stateDir, `memory.sqlite${suffix}`)).mode & 0o777, 0o600);
  } finally { first.close(); }
  const reopened = new MemoryStore({ stateDir });
  try { assert.equal(reopened.search({ query: 'powerplant' })[0].id, id); } finally { reopened.close(); }

  const dbPath = join(stateDir, 'other.sqlite');
  const other = new DatabaseSync(dbPath);
  try {
    for (const version of [1, 2]) {
      other.exec(`CREATE TABLE IF NOT EXISTS unrelated (id TEXT); PRAGMA user_version = ${version};`);
      assert.throws(() => new MemoryStore(dbPath), { code: 'invalid_request' });
      assert.equal(other.prepare('PRAGMA user_version').get().user_version, version);
      assert.equal(other.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name LIKE 'memories%'").get().count, 0);
    }
  } finally { other.close(); }
});

test('keyed upsert preserves identity, updates every field and leaves unkeyed inserts distinct', t => {
  const store = fixture(t);
  const first = store.put({ ...input, key: ' Agent:Relay ', tags: [' Cloud ', 'cloud', 'AZURE'] });
  assert.equal(first.upserted, 'created');
  assert.deepEqual(first.memory.tags, ['cloud', 'azure']);
  const expiresAt = '2030-01-01T10:00:00+02:00';
  const { memory, upserted } = store.put({ ...input, key: 'agent:relay', kind: 'decision', status: 'proposed',
    content: 'Changed', tags: ['Hosting'], pinned: true, sourceAgentId: 'mason', expiresAt });
  assert.equal(upserted, 'updated');
  assert.equal(memory.id, first.memory.id);
  assert.equal(memory.createdAt, first.memory.createdAt);
  assert.ok(memory.updatedAt >= first.memory.updatedAt);
  assert.deepEqual(memory, { ...first.memory, updatedAt: memory.updatedAt, key: 'agent:relay', kind: 'decision', status: 'proposed',
    content: 'Changed', tags: ['hosting'], pinned: true, sourceAgentId: 'mason', expiresAt: '2030-01-01T08:00:00.000Z' });
  assert.deepEqual(store.getByScopeKey('owner', 'AGENT:RELAY'), memory);
  assert.notEqual(store.put({ ...input, scope: 'agent:mason', key: 'agent:relay' }).memory.id, memory.id);
  assert.notEqual(store.put(input).memory.id, store.put(input).memory.id);
  assert.equal(store.list({ status: 'all', nowIso: '2029-01-01T00:00:00Z' }).total, 4);
});

test('rejects invalid data and validates edits, normalising text without discarding ordinary line breaks', t => {
  const store = fixture(t);
  assert.equal(store.put({ ...input, content: '  first\r\n\tsec\u0000ond\u0085 ' }).memory.content, 'first\n\tsecond');
  const { memory } = store.put({ ...input, content: 'x'.repeat(500) });
  assert.throws(() => store.put({ ...input, content: 'x'.repeat(501) }), { code: 'memory_content_too_long', status: 400 });
  assert.throws(() => store.update(memory.id, { content: 'x'.repeat(501) }), { code: 'memory_content_too_long', status: 400 });
  for (const patch of [
    { scope: 'owner:other' }, { scope: 'agent:' }, { scope: 'agent:no space' }, { scope: 'task:bad\u007fid' },
    { scope: 'domain:Upper' }, { scope: `domain:${'x'.repeat(65)}` }, { kind: 'note' }, { status: 'all' },
    { key: '_start' }, { key: 'a/b' }, { key: 'x'.repeat(129) }, { content: ' \n\t' }, { tags: ['not a slug'] },
    { tags: [''] }, { tags: 'cloud' }, { tags: Array(17).fill('tag') }, { tags: ['x'.repeat(65)] },
    { expiresAt: 'next week' }, { expiresAt: '2030-02-31T12:00:00Z' }, { expiresAt: 123 }, { pinned: 'false' },
  ]) assert.throws(() => store.put({ ...input, ...patch }), { status: 400 }, JSON.stringify(patch));
  for (const patch of [{ scope: 'agent:other' }, { tags: ['@invalid'] }, {}, { pinned: 1 }, { expiresAt: '2026-12-16' }]) {
    assert.throws(() => store.update(memory.id, patch), { code: 'invalid_request' });
  }
  assert.throws(() => store.update('mem_missing', { pinned: true }), { code: 'not_found', status: 404 });
  assert.deepEqual(store.get(memory.id), memory);
});

test('FTS5 ranks by relevance before pinning and safely parses punctuation and operator-like words', t => {
  const store = fixture(t);
  const high = store.put({ ...input, content: 'orchid orchid orchid orchid' }).memory;
  const low = store.put({ ...input, pinned: true, content: 'orchid rest of this text contains several unrelated words' }).memory;
  assert.deepEqual(store.search({ query: 'orchid' }).map(m => m.id), [high.id, low.id]);
  const subject = store.put({ ...input, kind: 'person', key: 'person:carol-wright', tags: ['engineer'],
    content: 'Carol Wright works in ~/Work/twd under an unbalanced quote. OR AND NOT.' }).memory;
  for (const query of ['person:carol-wright', '~/Work/twd', '"unbalanced', 'carol-wright', 'OR AND NOT', 'engineer', 'Carol@Wright']) {
    assert.deepEqual(store.search({ query }).map(m => m.id), [subject.id], query);
  }
  for (const query of ['~//-:*"', '']) assert.equal(store.search({ query }).length, 3);
  assert.doesNotThrow(() => store.search({ query: 'foo-bar' }));
});

test('scope, kind, status and all-of tag filters compose; FTS triggers track upsert, edit and delete', t => {
  const store = fixture(t);
  const wanted = store.put({ ...input, key: 'person:carol-wright', tags: ['cloud', 'prod'], status: 'proposed', kind: 'person' }).memory;
  store.put({ ...input, key: 'not-a-person', tags: ['cloud', 'prod'], status: 'proposed' });
  store.put({ ...input, scope: 'agent:mason', tags: ['cloud', 'prod'], status: 'proposed', kind: 'person' });
  store.put({ ...input, tags: ['cloud'], status: 'proposed', kind: 'person' });
  checkFts(store);
  const filters = { scopes: ['owner'], kinds: ['person'], tags: ['cloud', 'prod'] };
  assert.deepEqual(store.search(filters), []);
  assert.deepEqual(store.search({ ...filters, status: 'proposed', query: 'powerplant' }), [wanted]);
  assert.deepEqual(store.search({ ...filters, status: 'all', query: 'powerplant' }), [wanted]);
  assert.deepEqual(store.search({ scopes: [], status: 'all' }), []);
  const { memory } = store.put({ ...input, key: wanted.key, kind: 'person', content: 'Replaced bronze', tags: ['changed'] });
  checkFts(store);
  assert.deepEqual(store.search({ query: 'powerplant', scopes: ['owner'], kinds: ['person'] }), []);
  assert.deepEqual(store.search({ query: 'changed bronze' }), [memory]);
  const updated = store.update(memory.id, { content: 'An updated silver entry', tags: ['Refined', ' Another ', 'refined'], status: 'proposed', pinned: true });
  assert.equal(store.db.prepare('SELECT tags_text FROM memories WHERE id = ?').get(memory.id).tags_text, 'refined another');
  checkFts(store);
  assert.deepEqual(store.search({ query: 'changed bronze', status: 'all' }), []);
  assert.deepEqual(store.search({ query: 'silver refined', status: 'proposed' }), [updated]);
  assert.deepEqual(store.delete({ scope: 'owner', key: wanted.key.toUpperCase() }), {
    deleted: true, id: wanted.id, scope: 'owner', key: wanted.key,
  });
  assert.deepEqual(store.search({ query: 'silver', status: 'all' }), []);
  checkFts(store);
  assert.throws(() => store.delete({ id: wanted.id }), { code: 'not_found', status: 404 });
});

test('secret guard rejects obvious token shapes on insert and update without echoing them', t => {
  const store = fixture(t);
  const { id } = store.put({ ...input, content: 'bw:item/matrix-admin' }).memory;
  const memory = store.update(id, { content: 'Secret in Bitwarden: "Matrix Admin" (bw:item/matrix-admin)' });
  const reject = (patch, secret) => {
    for (const mutate of [() => store.put({ ...input, ...patch }), () => store.update(id, patch)]) {
      assert.throws(mutate, error => error.code === 'memory_secret_rejected' && error.status === 400 &&
        error.message === 'Memory contains a possible secret. Store a reference instead' && !error.message.includes(secret));
    }
  };
  for (const secret of ['-----BEGIN OPENSSH PRIVATE KEY-----', `ghp_${'a'.repeat(25)}`, `github_pat_${'a'.repeat(25)}`, `sk-proj-${'a'.repeat(25)}`,
    `AKIA${'A'.repeat(16)}`, `syt_${'a'.repeat(25)}`, `sk_live_${'a'.repeat(16)}`, `sk_test_${'b'.repeat(16)}`, `rk_live_${'c'.repeat(16)}`,
    'https://user:pw@host', 'Bearer abcdef1234']) {
    reject({ content: secret }, secret);
  }
  const secret = `sk_test_${'Z'.repeat(16)}`;
  for (const patch of [{ scope: `agent:${secret}` }, { key: secret }, { tags: [secret] }, { sourceAgentId: secret }]) reject(patch, secret);
  assert.throws(() => store.put({ ...input, key: `GHP_${'A'.repeat(25)}` }), { code: 'memory_secret_rejected' });
  assert.deepEqual(store.get(id), memory);
  assert.equal(store.list().total, 1);

  // Simulate older entries that predate the broader guard. A partial update
  // cannot write such an entry back with its secret-bearing metadata intact.
  for (const [column, value] of [['scope', `agent:${secret}`], ['key', secret], ['source_agent_id', secret]]) {
    const old = store.put(input).memory;
    store.db.prepare(`UPDATE memories SET ${column} = ? WHERE id = ?`).run(value, old.id);
    assert.throws(() => store.update(old.id, { pinned: true }), error => error.code === 'memory_secret_rejected' && !error.message.includes(secret));
  }
});

test('URI guard rejects passwords with or without a username and preserves safe URLs and pointers', t => {
  const store = fixture(t);
  const safe = ['https://example.com:8443/path?email=user@example.com', 'https://api.example.com/v1',
    'mailto:user@example.com', 'bw:item/redis-prod'];
  const { memory: original } = store.put({ ...input, content: safe[0], pinned: true });
  for (const uri of safe) {
    assert.equal(store.put({ ...input, content: uri }).memory.content, uri);
    assert.equal(store.update(original.id, { content: uri }).content, uri);
  }
  for (const [uri, password] of [['redis://:s3cr3t@127.0.0.1:6379', 's3cr3t'],
    ['amqps://:tok123@broker.local/vhost', 'tok123'], ['postgres://user:pass@db:5432/app', 'pass']]) {
    for (const mutate of [() => store.put({ ...input, content: uri }), () => store.update(original.id, { content: uri })]) {
      assert.throws(mutate, error => error.code === 'memory_secret_rejected' && error.status === 400 &&
        !error.message.includes(uri) && !error.message.includes(password));
    }
    assert.deepEqual(store.search({ query: password }), []);
  }
  assert.equal(store.get(original.id).content, safe.at(-1));
  assert.equal(store.list().total, safe.length + 1);
});

test('Bearer guard rejects short credentials and explicit headers, but allows descriptors and placeholders', t => {
  const store = fixture(t);
  const safe = [
    'Use Bearer auth with Bitwarden pointer bw:item/matrix',
    'Matrix uses Bearer authentication.',
    'Bearer token stored in Bitwarden: Matrix Admin',
    'Example: Bearer <token>',
    'Example: Authorization: Bearer <token>.',
  ];
  let memory;
  for (const content of safe) {
    const { memory: item } = store.put({ ...input, content });
    assert.equal(item.content, content);
    memory = store.update(item.id, { content: `${content} See the runbook.` });
    assert.equal(memory.content, `${content} See the runbook.`);
  }
  for (const [content, token] of [
    ['Bearer abc1234', 'abc1234'], ['Bearer x', 'x'], ['Authorization: Bearer abc1234', 'abc1234'],
    ['Check Bearer auth. Authorization:\tBearer token', 'token'], ['Bearer auth. Actual header: Bearer auth.abc', 'auth.abc'],
  ]) {
    for (const mutate of [() => store.put({ ...input, content }), () => store.update(memory.id, { content })]) {
      assert.throws(mutate, error => error.code === 'memory_secret_rejected' && error.status === 400 && !error.message.includes(token));
    }
  }
  assert.deepEqual(store.get(memory.id), memory);
  assert.equal(store.list().total, safe.length);
});

test('list paginates at stable ties and excludes expiry at the boundary, even in FTS', t => {
  const store = fixture(t), stamp = '2030-01-01T00:00:00.000Z';
  const records = Array.from({ length: 5 }, (_, i) => store.put({ ...input, pinned: i < 2 }).memory);
  store.db.prepare('UPDATE memories SET updated_at = ?').run(stamp);
  const expired = store.put({ ...input, expiresAt: stamp }).memory;
  const later = store.put({ ...input, expiresAt: '2030-01-01T00:00:01.000Z' }).memory;
  store.db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run('2029-12-31T23:59:59.000Z', later.id);
  const expected = [...records.slice(0, 2).sort((a, b) => a.id.localeCompare(b.id)),
    ...records.slice(2).sort((a, b) => a.id.localeCompare(b.id)), later];
  const found = [];
  let cursor;
  do {
    const page = store.list({ limit: 2, cursor, nowIso: stamp });
    assert.equal(page.total, expected.length);
    found.push(...page.items); cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(found.map(m => m.id), expected.map(m => m.id));
  assert.throws(() => store.list({ cursor: 'bad' }), { code: 'invalid_request' });
  assert.equal(store.search({ query: 'powerplant', nowIso: stamp }).length, 6);
  assert.deepEqual(store.pruneExpired(stamp), { deletedCount: 1 });
  checkFts(store);
  assert.equal(store.get(expired.id), null);
  assert.equal(store.get(later.id).id, later.id);
});

test('prunes exact task scopes, keeping other scopes and the FTS index intact', t => {
  const store = fixture(t);
  for (const scope of ['task:a', 'task:b', 'task:b', 'task:ba', 'owner']) store.put({ ...input, scope });
  assert.deepEqual(store.pruneTask('a'), { deletedCount: 1 });
  checkFts(store);
  assert.deepEqual(store.pruneClosedTasks(['a', 'b', 'b', 'a-missing']), { deletedCount: 2 });
  checkFts(store);
  assert.deepEqual(store.pruneClosedTasks([]), { deletedCount: 0 });
  assert.deepEqual(store.search({ query: 'powerplant' }).map(m => m.scope).sort(), ['owner', 'task:ba']);
});

test('boot context honours entry and character caps and only indexes readable active non-pinned memories', t => {
  const store = fixture(t);
  for (let i = 0; i < 24; i++) store.put({ ...input, scope: i % 2 ? 'agent:self' : 'owner', content: `Entry ${i}`, pinned: true });
  for (const scope of ['agent:other', 'domain:private', 'task:other']) store.put({ ...input, scope, key: 'index.hidden', pinned: true });
  store.put({ ...input, key: 'unlisted', status: 'proposed' });
  store.put({ ...input, key: 'notes', scope: 'domain:work', tags: ['on-call'] });
  store.put({ ...input, key: 'hidden', scope: 'domain:private' });
  store.put({ ...input, key: 'expired', expiresAt: '2000-01-01T00:00:00Z' });
  const options = { agentId: 'self', readableScopes: ['owner', 'agent:self', 'domain:work'] };
  const context = store.bootContext({ ...options, maxEntries: 999, maxChars: 9999 });
  assert.equal(context.entries.length, 20);
  assert.ok(context.entries.some(m => m.scope === 'agent:self'));
  assert.ok(context.entries.every(m => ['owner', 'agent:self'].includes(m.scope)));
  assert.equal(context.entries[0].scope, 'owner');
  assert.equal(context.indexLine, 'Available memory keys/tags: notes, on-call');
  assert.equal(context.truncated, true);
  assert.equal(context.totalChars, context.block.length);
  for (let i = 0; i < 20; i++) {
    store.put({ ...input, key: `boot-${i}`, content: 'x'.repeat(500), pinned: true });
    store.put({ ...input, key: `z${i}${'y'.repeat(100)}` });
  }
  const bounded = store.bootContext({ ...options, maxEntries: 999, maxChars: 9999 });
  assert.ok(bounded.entries.length < 20);
  assert.ok(bounded.block.length <= 2000);
  assert.ok(bounded.indexLine && bounded.block.endsWith(bounded.indexLine));
  assert.equal(bounded.totalChars, bounded.block.length);
  assert.equal(bounded.truncated, true);
  assert.deepEqual(store.bootContext({ ...options, maxEntries: 1, maxChars: 0 }), { entries: [], indexLine: '', block: '', totalChars: 0, truncated: true });
});
