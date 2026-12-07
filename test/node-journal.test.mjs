import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeJournal } from '../src/node-journal.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { BackendStore } from '../src/backend-store.mjs';
import { digest } from '../src/protocol.mjs';

for (const lagging of [false, true]) test(`${lagging ? 'Lagging' : 'Fresh'} node jumps to the backend high-water snapshot`, async t => {
  const backend = await startBackend({ database: ':memory:' });
  const { store } = backend;
  const api = nativeBackendClient({ url: backend.origin, token: store.bootstrap().token });
  const owner = { type: 'user', id: store.owner };
  const command = (action, payload, key = action) => store.command(owner, { key, action, payload });
  const nodeId = 'desktop', journal = new NodeJournal(':memory:', { nodeId, instanceId: store.instance });
  t.after(async () => { journal.close(); await backend.close(); });
  command('node.enrol', { id: nodeId, name: 'Desktop' });
  const agent = command('agent.enrol', { id: 'agent', nodeId, directory: '/workspace', name: 'Agent' });
  const initial = store.snapshot().cursor;
  if (lagging) journal.consume({ items: [], cursor: initial });
  for (let i = 0; i < 600; i++) command('task.create', { id: `task-${i}`, title: `Task ${i}` }, `task-${i}`);
  const deleted = command('agent.delete', { id: agent.id, expectedRevision: agent.revision, reason: 'No longer needed' });

  const paths = [];
  await journal.poll(async (method, path) => { paths.push(path); return api(method, path); });
  assert.equal(journal.cursor(), store.snapshot().cursor);
  assert.deepEqual(JSON.parse(journal.db.prepare('SELECT value FROM settings WHERE key=?').get('agent-deleted:agent').value), deleted);
  assert.equal(journal.cached('task').length, 600);
  assert.equal(paths.at(-1), '/v1/snapshot');
  assert.equal(paths.length, lagging ? 6 : 1);
  if (lagging) {
    assert.equal(paths[0], `/v1/events?cursor=${encodeURIComponent(initial)}`);
    assert.ok(paths.slice(0, -1).every(path => path.startsWith('/v1/events?cursor=')));
  }
});

for (const lagging of [false, true]) test(`Event-only backends still paginate when snapshot is unavailable (${lagging ? 'lagging' : 'fresh'})`, async t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  t.after(() => journal.close());
  if (lagging) journal.consume({ items: [], cursor: 'initial' });
  const paths = [];
  let pages = 0;
  await journal.poll(async (method, path) => {
    assert.equal(method, 'GET');
    paths.push(path);
    if (path === '/v1/snapshot') throw Object.assign(new Error('Missing endpoint'), lagging ? { code: 'not_found' } : { status: 404 });
    pages++;
    return { items: [], cursor: `page-${pages}`, hasMore: pages < 4 };
  }, { snapshotAfterPages: 2 });
  const events = [lagging ? '/v1/events?cursor=initial' : '/v1/events', '/v1/events?cursor=page-1', '/v1/events?cursor=page-2', '/v1/events?cursor=page-3'];
  events.splice(lagging ? 2 : 0, 0, '/v1/snapshot');
  assert.deepEqual(paths, events);
  assert.equal(journal.cursor(), 'page-4');
});

test('Snapshot polling does not mask a server failure or change the cursor', async t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  t.after(() => journal.close());
  await assert.rejects(journal.poll(async (method, path) => {
    assert.equal(path, '/v1/snapshot');
    throw Object.assign(new Error('Unavailable'), { status: 503 });
  }), { status: 503 });
  assert.equal(journal.cursor(), undefined);
});

test('local event effects and checkpoint survive restart and repeated events do not duplicate work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-node-'));
  const path = join(dir, 'node.sqlite');
  const identity = { nodeId: 'server', instanceId: 'backend' };
  const event = { id: 'event', type: 'execution.request', entityId: 'execution', revision: 1,
    data: { id: 'execution', targetNodeId: 'server', revision: 1 } };
  let journal = new NodeJournal(path, identity);
  try {
    journal.consume({ items: [event], cursor: 'cursor-1' });
    journal.close(); journal = new NodeJournal(path, identity);
    journal.consume({ items: [event], cursor: 'cursor-1' });
    assert.equal(journal.works().length, 1);
    assert.equal(journal.cursor(), 'cursor-1');
    assert.throws(() => journal.consume({ items: [{ ...event, revision: 2 }], cursor: 'cursor-bad' }), { code: 'invalid_events' });
    assert.throws(() => journal.consume({ items: [{ ...event, revision: 2, data: { ...event.data, revision: 2 } }], cursor: 'cursor-bad' }), { code: 'event_conflict' });
    assert.equal(journal.cursor(), 'cursor-1');
  } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('lost committed publication retries exact native command without creating another task', async () => {
  const backend = await startBackend({ database: ':memory:' });
  const journal = new NodeJournal(':memory:', { nodeId: 'desktop', instanceId: backend.store.instance });
  try {
    const api = nativeBackendClient({ url: backend.origin, token: backend.store.bootstrap().token });
    const command = { key: 'capture', action: 'task.create', payload: { id: 'task', title: 'Once' } };
    journal.queue(command);
    await assert.rejects(journal.flush(async (...args) => { await api(...args); throw new Error('lost response'); }), /lost response/);
    await journal.flush(api);
    assert.equal(backend.store.all('task').length, 1);
    assert.equal(backend.store.events().items.filter(e => e.type === 'task.create').length, 1);
    await journal.poll(api);
    assert.ok(journal.cursor());
    assert.throws(() => journal.queue({ ...command, payload: { ...command.payload, title: 'Changed' } }), { code: 'operation_conflict' });
  } finally { journal.close(); await backend.close(); }
});

test('bounded publication queue preserves existing evidence and refuses new operations at capacity', () => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend', maxPending: 1 });
  try {
    const first = { key: 'one', action: 'task.create', payload: { id: 'one', title: 'One' } };
    journal.queue(first);
    journal.queue(first);
    assert.throws(() => journal.queue({ ...first, key: 'two' }), { code: 'outbox_full' });
    assert.equal(journal.receipt('one').state, 'pending');
    assert.equal(journal.receipt('two'), null);
  } finally { journal.close(); }
});

test('continuation history retains original exact invocation and refuses rewriting it', () => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  const work = { id: 'execution', state: 'settled_waiting', execution: { runId: 'run-1' }, invocation: { messageId: 'message', prompt: 'Original' } };
  try {
    journal.archive(work); journal.archive(work);
    assert.equal(journal.db.prepare('SELECT COUNT(*) AS n FROM execution_history').get().n, 1);
    assert.throws(() => journal.archive({ ...work, invocation: { ...work.invocation, prompt: 'Changed' } }), { code: 'history_conflict' });
  } finally { journal.close(); }
});

test('tick and agent status projections use indexes and retain work still needing reconciliation', t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  t.after(() => journal.close());
  const work = (id, state, backendState, targetAgentId = 'a') => ({ id, state,
    execution: { id, state: backendState, targetAgentId }, invocation: { prompt: `Evidence for ${id}` } });
  const records = [
    work('done', 'settled', 'completed'),
    work('finished', 'native_finished', 'completed'),
    work('waiting-terminal', 'settled_waiting', 'cancelled'),
    work('unresolved', 'terminal_unresolved', 'cancelled'),
    work('withdrawn', 'administratively_abandoned', 'accepted'),
    work('needs-reconciliation', 'observing', 'cancelled'),
    work('awaiting-result', 'native_finished', 'accepted'),
    work('continuation', 'settled_waiting', 'continuation_ready'),
    work('review', 'native_finished', 'in_review'),
    work('other', 'observing', 'accepted', 'b'),
  ];
  for (const row of records) journal.save(row);

  const prepare = journal.db.prepare.bind(journal.db), plans = [];
  journal.db.prepare = sql => {
    if (sql.startsWith('SELECT data FROM work WHERE')) {
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`);
      plans.push((sql.includes('=?') ? plan.all('a') : plan.all()).map(row => row.detail).join('\n'));
    }
    return prepare(sql);
  };
  assert.deepEqual(journal.workForTick().map(row => row.id), ['awaiting-result', 'continuation', 'needs-reconciliation', 'other', 'review']);
  assert.deepEqual(journal.openWorkForAgent('a').map(row => row.id), ['awaiting-result', 'continuation', 'review']);
  assert.deepEqual(journal.openWorkForAgent('b').map(row => row.id), ['other']);
  assert.match(plans[0], /USING INDEX work_for_tick/);
  assert.match(plans[1], /USING INDEX open_work_by_agent/);
  assert.equal(journal.works().length, records.length);
  assert.deepEqual(journal.work('done'), records[0]);
});

test('snapshot recovery merges backend state without erasing an uncertain native invocation', () => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  try {
    const execution = { id: 'execution', targetNodeId: 'node', revision: 1, state: 'accepted', runId: 'run' };
    journal.save({ id: execution.id, execution, state: 'uncertain', invocation: { messageId: 'message', prompt: 'Do work' } });
    journal.reconcileSnapshot({ instanceId: 'backend', protocol: 'relay/0.2', cursor: 'checkpoint',
      collections: { execution: [{ ...execution, revision: 2, cancellationRequested: true }] } });
    assert.equal(journal.work('execution').state, 'uncertain');
    assert.equal(journal.work('execution').invocation.messageId, 'message');
    assert.equal(journal.work('execution').execution.cancellationRequested, true);
    assert.equal(journal.cursor(), 'checkpoint');
  } finally { journal.close(); }
});

test('catch-up snapshots preserve question delivery identity and settle local-only scheduled work', t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  t.after(() => journal.close());
  const question = { id: 'question', revision: 1, status: 'open', addressedTo: { type: 'agent', id: 'agent' }, prompt: 'Inspect the work' };
  journal.consume({ items: [{ id: 'original-question', type: 'question.ask', entityId: question.id, revision: 1, data: question }], cursor: 'page-1' });
  for (const [id, state] of [['failed', 'failed'], ['publish', 'completed']]) {
    journal.save({ id, state: 'pending', execution: { id, localOccurrence: true, state: 'accepted' } });
  }
  const occurrence = [{ id: 'failed', nodeId: 'node', revision: 1, state: 'failed', reason: 'Native failure', evidence: 'Terminal output' },
    { id: 'publish', nodeId: 'node', revision: 1, state: 'completed', candidate: 'result', summary: 'Done' }];
  journal.reconcileSnapshot({ instanceId: 'backend', protocol: 'relay/0.2', cursor: 'head', collections: { question: [question], occurrence } });
  assert.deepEqual(journal.db.prepare('SELECT id FROM notices').all().map(row => row.id), ['original-question']);
  assert.equal(journal.work('publish').state, 'settled');
  assert.deepEqual(journal.work('publish').execution.result, { candidate: 'result', summary: 'Done' });
  assert.equal(journal.work('failed').state, 'settled');
  assert.deepEqual(journal.work('failed').execution.failure, { reason: 'Native failure', evidence: 'Terminal output' });
});

test('schedule transfer snapshots clear stale source projections and merge same-revision acknowledgement', t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'source', instanceId: 'backend' });
  t.after(() => journal.close());
  const snapshot = (cursor, schedule) => journal.reconcileSnapshot({ instanceId: 'backend', protocol: 'relay/0.2', cursor,
    collections: { schedule: [schedule] } });
  const schedule = { id: 'schedule', revision: 1, appliedRevision: 0, definition: { nodeId: 'source' } };
  snapshot('install', schedule);
  snapshot('ack', { ...schedule, appliedRevision: 1 });
  journal.db.prepare('INSERT INTO schedules VALUES (?,?)').run(schedule.id, JSON.stringify({ definition: { revision: 1 }, state: 'installed' }));
  const transfer = { sourceNodeId: 'source', targetNodeId: 'target' };
  snapshot('request', { ...schedule, revision: 2, transfer: { ...transfer, state: 'requested' } });
  snapshot('fenced', { ...schedule, revision: 3, transfer: { ...transfer, state: 'fenced' } });
  const localState = () => JSON.parse(journal.db.prepare('SELECT data FROM schedules WHERE id=?').get(schedule.id).data).state;
  assert.equal(localState(), 'transferring');
  assert.equal(journal.db.prepare("SELECT count(*) AS total FROM settings WHERE key LIKE 'schedule-%'").get().total, 0);
  snapshot('activated', { ...schedule, revision: 4, definition: { nodeId: 'target' }, transfer: { ...transfer, state: 'completed' } });
  assert.equal(localState(), 'transferred');
  assert.equal(journal.cursor(), 'activated');
});

for (const lagging of [false, true]) test(`${lagging ? 'Lagging' : 'Fresh'} snapshot settles materialised schedule publications with full evidence`, async t => {
  const store = new BackendStore(':memory:');
  const owner = store.authenticate(store.bootstrap().token), nodeId = 'node';
  const journal = new NodeJournal(':memory:', { nodeId, instanceId: store.instance });
  t.after(() => { journal.close(); store.close(); });
  const command = (actor, key, action, payload) => store.command(actor, { key, action, payload });
  command(owner, 'node', 'node.enrol', { id: nodeId, name: 'Node' });
  const node = store.authenticate(store.enrolCredential(owner, nodeId, 'credential').token);
  command(node, 'agent', 'agent.register', { id: 'agent', nodeId, name: 'Agent', mode: 'headless' });
  const acceptance = store.snapshot().cursor;
  if (lagging) journal.consume({ items: [], cursor: acceptance });
  const expected = [], evidence = { bindingId: 'binding', invocation: { messageId: 'invoked' }, observation: { state: 'observed' } };
  for (const [index, outcome] of ['completed', 'failed', 'in_review'].entries()) {
    const scheduleId = `schedule-${outcome}`, intendedAt = '2026-12-01T00:00:00Z';
    const schedule = command(owner, scheduleId, 'schedule.install', { id: scheduleId, definition: { nodeId, targetAgentId: 'agent',
      at: intendedAt, enabled: true, instructions: 'Test', reviewPolicy: outcome === 'in_review' ? 'human' : 'none' } });
    const id = `occurrence_${digest([scheduleId, intendedAt])}`;
    const execution = store.save('execution', { id, state: 'accepted', targetNodeId: nodeId, localOccurrence: true, revision: 1 });
    if (lagging) journal.save({ id, state: index === 0 ? 'observing' : 'pending', execution, ...evidence });
    const failed = outcome === 'failed';
    const occurrence = command(node, `publish-${outcome}`, failed ? 'schedule.fail' : 'schedule.publish', { id, scheduleId, intendedAt,
      definitionRevision: schedule.revision, evidence: 'Observed output', ...(failed ? { reason: 'Native failure',
        failure: { stage: 'native', code: 'failed', message: 'Native diagnostic' } } : { candidate: 'candidate', summary: 'Done' }) });
    assert.equal(occurrence.executionId, id);
    expected.push(store.get('execution', id));
  }
  const paths = [];
  await journal.poll(async (_method, path) => {
    paths.push(path);
    if (path === '/v1/snapshot') return store.snapshot();
    return store.events({ cursor: new URL(path, 'http://fixture').searchParams.get('cursor'), limit: 1 });
  }, { snapshotAfterPages: 1 });
  assert.deepEqual(paths, [...(lagging ? [`/v1/events?cursor=${encodeURIComponent(acceptance)}`] : []), '/v1/snapshot']);
  for (const execution of expected) {
    const work = journal.work(execution.id);
    assert.equal(work.state, 'settled');
    assert.deepEqual(work.execution, execution);
    if (lagging) for (const key of Object.keys(evidence)) assert.deepEqual(work[key], evidence[key]);
  }
  assert.deepEqual(journal.workForTick(), []);
});

test('an execution.settle failure without an occurrence preserves uncertain scheduled work like event replay', t => {
  const store = new BackendStore(':memory:');
  const owner = store.authenticate(store.bootstrap().token), nodeId = 'node';
  const identity = { nodeId, instanceId: store.instance };
  const journal = new NodeJournal(':memory:', identity), replay = new NodeJournal(':memory:', identity);
  t.after(() => { journal.close(); replay.close(); store.close(); });
  store.command(owner, { key: 'node', action: 'node.enrol', payload: { id: nodeId, name: 'Node' } });
  const node = store.authenticate(store.enrolCredential(owner, nodeId, 'credential').token);
  const execution = store.save('execution', { id: 'scheduled', revision: 1, state: 'accepted', targetNodeId: nodeId, localOccurrence: true });
  const before = store.snapshot().cursor;
  const work = { id: execution.id, state: 'uncertain', execution, invocation: { messageId: 'original-input' }, observation: { state: 'uncertain' } };
  journal.save(work);
  replay.save(work);
  const failed = store.command(node, { key: 'settlement', action: 'execution.settle', payload: { id: execution.id,
    expectedRevision: execution.revision, outcome: 'failed', evidence: 'No terminal native input proved' } });
  const snapshot = store.snapshot(), events = store.events({ cursor: before });
  assert.deepEqual(snapshot.collections.occurrence, []);
  assert.deepEqual(events.items.map(event => event.type), ['execution.settle']);
  journal.reconcileSnapshot(snapshot);
  replay.consume(events);
  for (const projected of [journal, replay]) {
    const { updatedAt, ...actual } = projected.work(execution.id);
    assert.deepEqual(actual, { ...work, execution: failed });
    assert.deepEqual(projected.workForTick().map(candidate => candidate.id), [execution.id]);
  }
});

test('an upgraded journal settles a published occurrence despite an existing execution snapshot inbox entry', t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  t.after(() => journal.close());
  const execution = { id: 'scheduled', revision: 2, targetNodeId: 'node', localOccurrence: true, state: 'completed',
    result: { candidate: 'candidate', summary: 'Done', evidence: 'Published output', digest: 'result-digest', sequence: 42 } };
  const event = { id: `snapshot:execution:${execution.id}:${execution.revision}`, type: 'execution.snapshot',
    entityId: execution.id, revision: execution.revision, data: execution };
  const work = { id: execution.id, state: 'pending', execution, invocation: { messageId: 'original-input' }, observation: { state: 'finished' } };
  journal.consume({ items: [], cursor: 'head' });
  journal.db.prepare('INSERT INTO inbox VALUES (?,?)').run(event.id, JSON.stringify(event));
  journal.save(work);
  const occurrence = { id: execution.id, executionId: execution.id, nodeId: 'node', state: 'completed', revision: 1 };
  const snapshot = { instanceId: 'backend', protocol: 'relay/0.2', cursor: 'head', collections: { execution: [execution], occurrence: [occurrence] } };
  journal.reconcileSnapshot(snapshot);
  assert.deepEqual(journal.work(execution.id), { ...work, state: 'settled' });
  assert.deepEqual(journal.workForTick(), []);
  assert.equal(journal.db.prepare('SELECT data FROM inbox WHERE id=?').get(event.id).data, JSON.stringify(event));
  const writes = () => journal.db.prepare('SELECT total_changes() AS count').get().count;
  const before = writes();
  journal.reconcileSnapshot(snapshot);
  assert.equal(writes(), before);
});

test('a cancelled materialised schedule snapshot does not claim local settlement', t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  t.after(() => journal.close());
  const execution = { id: 'existing', targetNodeId: 'node', state: 'cancelled', localOccurrence: true, revision: 2 };
  journal.save({ id: execution.id, state: 'settled', execution: { ...execution, revision: 1, state: 'accepted' } });
  journal.reconcileSnapshot({ instanceId: 'backend', protocol: 'relay/0.2', cursor: 'head',
    collections: { execution: [execution, { ...execution, id: 'fresh' }] } });
  assert.equal(journal.work('existing').state, 'settled');
  assert.equal(journal.work('fresh').state, 'pending');
  assert.equal(journal.work('fresh').execution.state, 'cancelled');
});

for (const legacy of [false, true]) test(`Catch-up restores permission outcome notices for ${legacy ? 'legacy' : 'explicit'} repair history`, t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'source', instanceId: 'backend' });
  t.after(() => journal.close());
  journal.consume({ items: [], cursor: 'before-blocked' });
  const provision = { id: 'preparation', revision: 8, nodeId: 'destination', requesterNodeId: 'source', requesterAgentId: 'requester',
    approvalRequestId: 'req3', state: 'requested', repairHistory: [
      { state: 'blocked', repairRequestId: 'req2', ...(!legacy ? { approvalRequestId: 'req1' } : {}) },
      { state: 'blocked', repairRequestId: 'req3', ...(!legacy ? { approvalRequestId: 'req2' } : {}) },
    ] };
  const grants = [{ id: 'req1', revision: 2, kind: 'interactive', state: 'approved', provisionRequestId: provision.id },
    { id: 'req2', revision: 2, kind: 'interactive_repair', state: 'approved', provisionRequestId: provision.id }];
  const snapshot = { instanceId: 'backend', protocol: 'relay/0.2', cursor: 'head', collections: { provision_request: [provision],
    grant_request: legacy ? grants : [] } };
  journal.reconcileSnapshot(snapshot);
  const notices = () => journal.db.prepare('SELECT data FROM notices ORDER BY id').all().map(row => JSON.parse(row.data));
  assert.deepEqual(notices(), ['req1', 'req2'].map(id => ({ id: `permission:${id}:blocked`, kind: 'permission', permissionRequestId: id,
    agentId: 'requester', state: 'pending' })));
  journal.reconcileSnapshot(snapshot);
  assert.equal(notices().length, 2);
});

test('Catch-up updates an answered question cache entry without enqueueing another notice', t => {
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: 'backend' });
  t.after(() => journal.close());
  const open = { id: 'question', revision: 1, status: 'open', addressedTo: { type: 'agent', id: 'agent' }, prompt: 'Inspect the work' };
  journal.consume({ items: [{ id: 'original', type: 'question.ask', entityId: open.id, revision: 1, data: open }], cursor: 'before-answer' });
  assert.equal(journal.cached('question')[0].entity.status, 'open');
  const answered = { ...open, revision: 2, status: 'answered' };
  journal.reconcileSnapshot({ instanceId: 'backend', protocol: 'relay/0.2', cursor: 'head', collections: { question: [answered] } });
  assert.deepEqual(journal.cached('question')[0].entity, answered);
  assert.deepEqual(journal.db.prepare('SELECT id FROM notices').all().map(row => row.id), ['original']);
});
