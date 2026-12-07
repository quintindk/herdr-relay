import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startBackend } from '../src/backend-service.mjs';
import { BackendStore } from '../src/backend-store.mjs';
import { digest } from '../src/protocol.mjs';
import { runResultDeliveryView } from '../src/run-result-notifications.mjs';

test('backend startup never prints malformed private configuration bytes', t => {
  const dir = mkdtempSync('/tmp/opencode/relay-perf-backend-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'backend.json');
  const secret = 'SECRET_PRIVATE_CONFIG_CANARY_999';
  writeFileSync(config, `${secret} is not JSON`, { mode: 0o600 });
  const cli = fileURLToPath(new URL('../src/backend-cli.mjs', import.meta.url));
  for (const [path, code, message] of [[config, 'invalid_config', 'Invalid private configuration JSON'],
    [`${config}.${secret}`, 'ENOENT', 'Backend failed to start']]) {
    const { status, stdout, stderr, error } = spawnSync(process.execPath, [cli, 'serve', '--state-dir', dir, '--config', path],
      { encoding: 'utf8', timeout: 5_000, env: { NODE_NO_WARNINGS: '1' } });
    assert.ifError(error);
    assert.equal(status, 1);
    assert.doesNotMatch(stdout + stderr, /SECRET_PRI/);
    assert.deepEqual(JSON.parse(stderr), { code, message });
  }
});

function traceQueries(t, db) {
  const sql = [], prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', text => { sql.push(text); return prepare(text); });
  return { sql, prepare };
}

test('schedule revisions index writes and current legacy definitions without scanning event history', t => {
  const store = new BackendStore(':memory:'); t.after(() => store.close());
  const owner = { type: 'user', id: 'owner' }, node = { type: 'node', id: 'node' };
  const command = (actor, key, action, payload) => store.command(actor, { key, action, payload });
  const at = '2026-12-01T00:00:00Z';
  const definition = { nodeId: 'node', targetAgentId: 'agent', at, enabled: true, instructions: 'Original instructions' };
  command(owner, 'node', 'node.enrol', { id: 'node', name: 'Node' });
  command(owner, 'other-node', 'node.enrol', { id: 'other-node', name: 'Other' });
  command(node, 'agent', 'agent.register', { id: 'agent', nodeId: 'node', mode: 'headless', name: 'Agent' });
  const install = (id, def = definition, expectedRevision) => command(owner, `install-${id}-${expectedRevision}`, 'schedule.install',
    { id, definition: def, ...(expectedRevision ? { expectedRevision } : {}) });
  install('job');
  install('reminder', { ...definition, targetAgentId: undefined, instructions: 'Reminder', intent: 'reminder' });
  // An unacknowledged legacy revision is still identical to its installation.
  store.db.prepare("DELETE FROM schedule_revisions WHERE schedule_id='job'").run();
  const { sql, prepare } = traceQueries(t, store.db);
  const assertNoHistory = (action, payload) => {
    sql.length = 0;
    const result = command(node, action, action, payload);
    assert.ok(!sql.some(s => s.includes("json_extract(data,'$.entityId')")), sql.join('\n'));
    return result;
  };
  const occurrence = (scheduleId, day) => {
    const intendedAt = `2026-12-0${day}T00:00:00Z`;
    return { id: `occurrence_${digest([scheduleId, intendedAt])}`, scheduleId, intendedAt, definitionRevision: 1 };
  };
  assert.deepEqual(assertNoHistory('schedule.publish', { ...occurrence('job', 1), candidate: 'result', summary: 'summary', evidence: 'evidence' }).definition, definition);
  assert.equal(assertNoHistory('schedule.fail', { ...occurrence('job', 2), reason: 'failure', evidence: 'evidence' }).state, 'failed');
  const { id: occurrenceId, ...base } = occurrence('job', 3);
  assert.equal(assertNoHistory('schedule.ask', { ...base, id: 'question', occurrenceId, bindingId: 'binding', runId: 'run', prompt: 'Clarify?' }).status, 'open');
  assert.equal(assertNoHistory('schedule.remind', { ...occurrence('reminder', 1), message: 'Reminder' }).kind, 'human_reminder');
  assert.ok(prepare('EXPLAIN QUERY PLAN SELECT data FROM schedule_revisions WHERE schedule_id=? AND revision=?')
    .get('job', 1).detail.includes('SEARCH schedule_revisions USING INDEX'));
  assert.equal(prepare('PRAGMA user_version').get().user_version, 2);
  const snapshot = store.scheduleRevision('job', 1);
  snapshot.definition.instructions = 'not persisted';
  assert.deepEqual(store.scheduleRevision('job', 1).definition, definition);
  assert.equal(store.scheduleRevision('job', '1'), null);
  assert.ok(prepare('SELECT 1 FROM schedule_revisions WHERE schedule_id=? AND revision=?').get('job', 1));

  const older = install('legacy');
  const newer = install('legacy', { ...definition, instructions: 'Updated' }, older.revision);
  prepare('DELETE FROM schedule_revisions WHERE schedule_id=? AND revision=?').run(older.id, older.revision);
  assert.throws(() => store.transaction(() => {
    assert.deepEqual(store.scheduleRevision(older.id, older.revision), older);
    throw Error('rollback');
  }), /rollback/);
  assert.equal(prepare('SELECT 1 FROM schedule_revisions WHERE schedule_id=? AND revision=?').get(older.id, older.revision), undefined);
  sql.length = 0;
  assert.deepEqual(store.transaction(() => store.scheduleRevision(older.id, older.revision)), older);
  assert.equal(sql.filter(s => s.includes("json_extract(data,'$.entityId')")).length, 1);
  assert.ok(prepare('SELECT 1 FROM schedule_revisions WHERE schedule_id=? AND revision=?').get(older.id, older.revision));
  const cancelled = command(owner, 'cancel', 'schedule.cancel', { id: newer.id, expectedRevision: newer.revision, reason: 'Finished' });
  const transfer = command(owner, 'transfer', 'schedule.transfer_request', { id: 'reminder', expectedRevision: 1, targetNodeId: 'other-node' });
  const fenced = command(node, 'fence', 'schedule.transfer_fenced', { id: transfer.id, expectedRevision: transfer.revision });
  for (const excluded of [cancelled, transfer, fenced]) assert.equal(store.scheduleRevision(excluded.id, excluded.revision), null);
  const active = command(owner, 'activate', 'schedule.transfer_activate', { id: fenced.id, expectedRevision: fenced.revision });
  assert.deepEqual(store.scheduleRevision(active.id, active.revision), active);
});

test('an acknowledged legacy revision backfills the exact installation event, not the current projection', t => {
  const store = new BackendStore(':memory:'); t.after(() => store.close());
  const owner = { type: 'user', id: 'owner' }, node = { type: 'node', id: 'node' };
  const command = (actor, action, payload) => store.command(actor, { key: action, action, payload });
  const scheduleId = 'legacy', intendedAt = '2026-12-01T00:00:00Z';
  command(owner, 'node.enrol', { id: node.id, name: 'Node' });
  command(node, 'agent.register', { id: 'agent', nodeId: node.id, mode: 'headless', name: 'Agent' });
  const installed = command(owner, 'schedule.install', { id: scheduleId,
    definition: { nodeId: node.id, targetAgentId: 'agent', instructions: 'Check', enabled: true, at: intendedAt } });
  store.db.prepare('DELETE FROM schedule_revisions WHERE schedule_id=?').run(scheduleId);
  const acknowledged = command(node, 'schedule.acknowledge', { id: scheduleId, expectedRevision: 1 });
  assert.equal(acknowledged.appliedRevision, 1);
  assert.ok(acknowledged.appliedAt);
  const { sql, prepare } = traceQueries(t, store.db);
  const historyReads = () => sql.filter(s => s.includes('SELECT data FROM changes')).length;
  const indexRead = () => prepare('SELECT data FROM schedule_revisions WHERE schedule_id=? AND revision=?').get(scheduleId, 1);
  assert.deepEqual(store.scheduleRevision(scheduleId, 1), installed);
  assert.equal(historyReads(), 1);
  assert.equal(indexRead(), undefined, 'Standalone reads do not backfill');
  sql.length = 0;
  const occurrence = command(node, 'schedule.publish', { id: `occurrence_${digest([scheduleId, intendedAt])}`, scheduleId,
    definitionRevision: 1, intendedAt, candidate: 'result', summary: 'summary', evidence: 'evidence' });
  assert.equal(occurrence.state, 'completed');
  assert.equal(historyReads(), 1, 'The standalone read must not cache away the transactional backfill');
  assert.equal(indexRead().data, JSON.stringify(installed));
  store.scheduleRevisionCache.clear();
  sql.length = 0;
  const historical = store.scheduleRevision(scheduleId, 1);
  assert.deepEqual(historical, installed);
  assert.equal(historical.appliedRevision, 0);
  assert.equal(historical.appliedAt, undefined);
  assert.deepEqual(sql, ['SELECT data FROM schedule_revisions WHERE schedule_id=? AND revision=?']);
});

test('occurrence and notification 100-item pages batch requester delivery and keep exact JSON', async t => {
  const backend = await startBackend({ database: ':memory:' }); t.after(() => backend.close());
  const { store, origin } = backend, { token } = store.bootstrap();
  const occurrences = [], notifications = [];
  for (let i = 0; i < 100; i++) {
    const id = `occurrence-${String(i).padStart(3, '0')}`;
    occurrences.push(store.save('occurrence', { id, revision: 1, state: 'completed' }));
    notifications.push(store.save('notification', { id: `notification-${id}`, revision: 1,
      ...(i % 2 ? { kind: 'run_result', occurrenceId: id } : { kind: 'reminder' }) }));
    if (i % 3) store.save('run_result_delivery', { id: `run-result:${id}`, revision: 1, state: 'delivered' });
  }
  const expected = items => JSON.stringify(items.map(item => runResultDeliveryView(store, item)));
  const { sql } = traceQueries(t, store.db);
  for (const [path, items] of [['occurrences', occurrences], ['notifications', notifications]]) {
    const json = expected(items);
    sql.length = 0;
    const response = await fetch(`${origin}/v1/${path}?limit=100`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.equal(JSON.stringify((await response.json()).items), json);
    assert.equal(sql.filter(s => s.includes("kind='run_result_delivery'")).length, 1);
    assert.ok(sql.length <= 3, sql.join('\n'));
  }
});
