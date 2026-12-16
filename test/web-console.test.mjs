import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, createServer } from 'node:http';
import { join } from 'node:path';
import { startBackend } from '../src/backend-service.mjs';
import { startWebConsole } from '../src/web-server.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { backendProtocol } from '../src/backend-store.mjs';
import { releaseVersion } from '../src/release-info.mjs';
import { encodeEntitySegment } from '../src/web/entity-path.js';
import { webUiFixture } from './web-ui-fixture.mjs';

function http(origin, path, { method = 'GET', body, headers = {}, setHost = true } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(origin, { path, method, setHost, headers: { ...headers, ...(body !== undefined && { 'Content-Type': 'application/json' }) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const bytes = Buffer.concat(chunks), text = bytes.toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, bytes, text, data: text && res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(Error('Test HTTP request timed out')));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function fixture(t, webOptions, { maintenance = false, ingressKeys = [], diskBlobs = false, diskDatabase = false, webAllowedHosts } = {}) {
  const root = mkdtempSync('/tmp/opencode/relay-web-'), maintenanceFile = join(root, 'maintenance.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const blobDirectory = diskBlobs ? join(root, 'blobs') : undefined;
  const database = diskDatabase ? join(root, 'backend.sqlite') : ':memory:';
  const backend = await startBackend({ database, blobDirectory, webPort: webOptions ? null : 0, maintenanceFile, ingressKeys, webAllowedHosts });
  t.after(() => backend.close());
  const { store, streamHub } = backend;
  const web = webOptions ? await startWebConsole({ store, streamHub, maintenanceFile, ...webOptions }) : backend.webConsole;
  if (webOptions) t.after(() => web.close());
  const { token } = store.bootstrap(), owner = store.authenticate(token);
  const bundle = bootstrapNode(store, owner, { key: 'node', id: 'node', name: 'Node', mode: 'localUser' });
  const node = store.authenticate(bundle.nodeToken);
  let seq = 0;
  const command = (action, payload, actor = owner) => store.command(actor, { key: `fixture-${++seq}`, action, payload });
  const enrol = (id, name = id) => {
    command('agent.enrol', { id, nodeId: 'node', name, directory: `/${id}` });
    return command('agent.attach', { id, expectedBindingRevision: 0, directory: `/${id}`, bindingId: `binding-${id}`, conversationId: `ses_${id}` });
  };
  const startMaintenance = () => writeFileSync(maintenanceFile, '{}');
  if (maintenance) startMaintenance();
  return { backend, web, store, node, owner, token, bundle, command, enrol, startMaintenance, blobDirectory, database,
    get: (path, headers) => http(web.origin, path, { headers }), post: (path, body, headers) => http(web.origin, path, { method: 'POST', body, headers }) };
}
const ok = response => { assert.equal(response.status, 200, response.text); return response.data; };
function refused(response, status, code) { assert.equal(response.status, status, response.text); assert.equal(response.data.code, code); }

test('dedicated loopback listener does not change native API routes or Origin rejection', async t => {
  const ingressKey = 'console-test-ingress-only-on-native-api';
  const f = await fixture(t, undefined, { ingressKeys: [ingressKey] });
  assert.equal(f.web.origin, f.backend.webOrigin);
  assert.equal(new URL(f.web.origin).hostname, '127.0.0.1');
  assert.notEqual(new URL(f.backend.origin).port, String(f.web.port));
  const auth = { Authorization: `Bearer ${f.token}`, 'X-API-Key': ingressKey };
  refused(await http(f.backend.origin, '/v1/info', { headers: { ...auth, Origin: f.backend.origin } }), 403, 'origin_not_allowed');
  refused(await http(f.backend.origin, '/api/board', { headers: auth }), 404, 'not_found');
  refused(await http(f.backend.origin, '/agent', { headers: auth }), 404, 'not_found');
  refused(await f.get('/v1/info'), 404, 'not_found');
  assert.match((await f.get('/')).text, /Relay Web Console/);
  assert.match((await f.get('/agent')).text, /Relay Agent Console/);
  const board = await f.get('/api/board');
  assert.equal(ok(board).protocol, backendProtocol);
  assert.equal(board.data.version, releaseVersion);
  assert.equal(board.data.maintenance, false);
  assert.equal(board.data.authenticatedUser, undefined);
  const error = await f.post('/api/tasks', { description: 'Missing title' });
  refused(error, 400, 'invalid_request');
  for (const secret of [f.token, f.bundle.nodeToken, f.bundle.operatorToken, ingressKey]) {
    assert.ok(!board.text.includes(secret));
    assert.ok(!error.text.includes(secret));
  }
  const disabled = await startBackend({ database: ':memory:' });
  t.after(() => disabled.close());
  assert.equal(disabled.webOrigin, null);
  assert.equal(disabled.webConsole, undefined);
});

test('occupied web port rolls back the native API listener', async t => {
  const bound = createServer(), reservation = createServer();
  await Promise.all([bound, reservation].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
  t.after(() => new Promise(resolve => bound.close(resolve)));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  await assert.rejects(startBackend({ database: ':memory:', port, webPort: bound.address().port }), { code: 'EADDRINUSE' });
  const restarted = await startBackend({ database: ':memory:', port });
  await restarted.close();
});

test('loopback hosts work without configuration and rebinding hosts are denied for every method', async t => {
  const f = await fixture(t);
  for (const host of [`127.0.0.1:${f.web.port}`, `localhost:${f.web.port}`, `[::1]:${f.web.port}`]) {
    ok(await f.get('/api/board', { Host: host, Origin: `http://${host}` }));
    ok(await f.post('/api/tasks', { title: 'Loopback' }, { Host: host, Origin: `http://${host}` }));
  }
  const untrusted = { Host: `evil.com:${f.web.port}`, 'CF-Access-Authenticated-User-Email': 'quintin@example.com' };
  refused(await f.get('/api/board', untrusted), 403, 'host_not_allowed');
  refused(await f.post('/api/tasks', { title: 'DNS rebinding' }, untrusted), 403, 'host_not_allowed');
  refused(await f.get('/api/events', untrusted), 403, 'host_not_allowed');
  assert.equal((await http(f.web.origin, '/agent', { method: 'HEAD', headers: untrusted })).status, 403);
  refused(await f.get('/api/board', { Origin: 'https://evil.com' }), 403, 'cross_origin_forbidden');
  const loopbackHost = `127.0.0.1:${f.web.port}`;
  for (const headers of [
    { Host: untrusted.Host, 'X-Forwarded-Host': loopbackHost },
    { Host: loopbackHost, 'X-Forwarded-Host': 'evil.com' },
  ]) {
    refused(await f.get('/api/board', headers), 403, 'host_not_allowed');
    refused(await f.post('/api/tasks', { title: 'Forwarded host bypass' }, headers), 403, 'host_not_allowed');
  }
  refused(await http(f.web.origin, '/api/board', { setHost: false, headers: { 'X-Forwarded-Host': loopbackHost } }), 403, 'host_not_allowed');
  assert.equal(ok(await f.get('/api/tasks')).counts.total, 3);
});

test('allowlisted Cloudflare hosts and origins work, but other hosts or cross-site requests do not', async t => {
  const publicHost = 'relay-ui.example.com', tunnel = { Host: publicHost, Origin: `https://${publicHost}`, 'Sec-Fetch-Site': 'same-origin',
    'CF-Access-Authenticated-User-Email': '  quintin@example.com  ' };
  const f = await fixture(t, undefined, { webAllowedHosts: [publicHost] });
  assert.equal(ok(await f.get('/api/board', tunnel)).authenticatedUser, 'quintin@example.com');
  assert.equal(ok(await f.post('/api/tasks', { title: 'Tunnel request' }, tunnel)).task.title, 'Tunnel request');
  const rewritten = { ...tunnel, Host: `localhost:${f.web.port}`, 'X-Forwarded-Host': ` ${publicHost} , internal.example.com` };
  assert.equal(ok(await f.get('/api/board', rewritten)).authenticatedUser, 'quintin@example.com');
  ok(await f.post('/api/tasks', { title: 'Forwarded request' }, rewritten));
  ok(await f.post('/api/tasks', { title: 'Local browser' }, { Origin: f.web.origin, 'Sec-Fetch-Site': 'same-origin' }));
  ok(await f.post('/api/tasks', { title: 'Local script' }));
  for (const origin of ['https://evil.example.com', 'null', 'not a URL']) {
    refused(await f.get('/api/board', { ...tunnel, Origin: origin }), 403, 'cross_origin_forbidden');
    refused(await f.post('/api/tasks', { title: 'Refuse' }, { ...tunnel, Origin: origin }), 403, 'cross_origin_forbidden');
  }
  const other = { ...tunnel, Host: 'other.example.com', Origin: 'https://other.example.com' };
  refused(await f.get('/api/board', other), 403, 'host_not_allowed');
  refused(await f.post('/api/tasks', { title: 'Refuse' }, other), 403, 'host_not_allowed');
  for (const site of ['cross-site', 'same-site']) {
    refused(await f.post('/api/tasks', { title: 'Refuse' }, { ...tunnel, 'Sec-Fetch-Site': site }), 403, 'cross_site_forbidden');
  }
  assert.equal(ok(await f.get('/api/tasks')).counts.total, 4);
});

test('native IDs and primary references take precedence over imported aliases', async t => {
  const f = await fixture(t), agent = f.enrol('collision-worker');
  const { task } = ok(await f.post('/api/tasks', { title: 'Canonical task' }));
  const a = f.command('task.create', { id: 'import-a', title: 'Imported A' });
  const b = f.command('task.create', { id: 'import-b', title: 'Imported B' });
  f.store.save('task', { ...a, identifier: task.reference, source: { provider: 'paperclip', scope: 'one', metadata: { identifier: 'legacy-ambiguous' } } });
  f.store.save('task', { ...b, identifier: task.id, source: { provider: 'paperclip', scope: 'two', metadata: { identifier: 'legacy-ambiguous' } } });
  for (const value of [task.id, task.reference]) {
    const path = `/api/tasks/${value}`;
    assert.equal(ok(await f.get(path)).task.id, task.id);
    assert.equal(ok(await f.post(`${path}/comments`, { body: `Comment via ${value}` })).taskId, task.id);
    assert.equal(ok(await f.post(`${path}/status`, { status: 'todo' })).task.id, task.id);
    assert.equal(ok(await f.post(`${path}/assign`, { agentId: agent.id })).execution.taskId, task.id);
    assert.equal(ok(await f.post(`${path}/handback`, {})).task.id, task.id);
  }
  refused(await f.get('/api/tasks/legacy-ambiguous'), 409, 'ambiguous_task');
  refused(await f.post('/api/tasks/legacy-ambiguous/comments', { body: 'No comment' }), 409, 'ambiguous_task');
  assert.equal(f.store.all('comment').length, 2);
});

test('task creation takes an exact parentId and refuses ambiguous parent shorthand without creating a task', async t => {
  const f = await fixture(t);
  const first = f.command('task.create', { id: 'simple', title: 'First task' });
  const second = f.command('task.create', { id: 'REL-1', title: 'Second task' });
  assert.deepEqual([first.reference, second.reference], ['REL-1', 'REL-2']);
  const create = body => f.post('/api/tasks', { title: 'Child task', ...body });
  const ambiguous = await create({ parent: 'REL-1' });
  refused(ambiguous, 409, 'ambiguous_task_reference');
  assert.equal(ambiguous.data.message, 'Parent value matches multiple tasks; specify an exact parentId');
  refused(await create({ parent: 'REL-1', parentId: 'simple' }), 400, 'invalid_request');
  refused(await create({ parent: 'REL-1', parentId: '' }), 400, 'invalid_request');
  refused(await create({ parentId: 'REL-2' }), 404, 'not_found');
  refused(await create({ parentId: 1 }), 400, 'invalid_request');
  assert.equal(f.store.all('task').length, 2);
  const { task } = ok(await create({ parentId: 'simple' }));
  assert.equal(f.store.get('task', task.id).parentId, first.id);
  assert.deepEqual(ok(await f.get(`/api/tasks/${first.id}`)).subtasks.map(t => t.id), [task.id]);
  assert.deepEqual(ok(await f.get(`/api/tasks/${second.id}`)).subtasks, []);
  assert.equal(ok(await create({ parent: 'REL-2' })).task.parentId, second.id);
  assert.equal(ok(await create({ parentId: 'REL-1' })).task.parentId, second.id);
});

test('opaque entity paths address dot IDs and a literal prefix for reads, comments and dispatch', async t => {
  const f = await fixture(t), agent = f.enrol('opaque-worker');
  for (const [id, segment] of [['.', '~b64:Lg'], ['..', '~b64:Li4'], ['~b64:literal', '~b64:fmI2NDpsaXRlcmFs']]) {
    f.command('task.create', { id, title: `Task ${id}` });
    const path = `/api/tasks/${segment}`;
    assert.equal(ok(await f.get(path)).task.id, id);
    assert.equal(ok(await f.post(`${path}/comments`, { body: `Comment for ${id}` })).taskId, id);
    assert.equal(ok(await f.post(`${path}/assign`, { agentId: agent.id })).execution.taskId, id);
    assert.equal(ok(await f.post(`${path}/handback`, {})).task.id, id);
  }
  for (const segment of ['~b64:', '~b64:%21', '~b64:Lg%3D', '~b64:L', '~b64:_w', '~b64:Lh']) {
    refused(await f.get(`/api/tasks/${segment}`), 400, 'invalid_request');
    refused(await f.post(`/api/tasks/${segment}/comments`, { body: 'Must not be saved' }), 400, 'invalid_request');
  }
  assert.equal(f.store.all('comment').length, 3);
});

test('task assignment accepts bounded collaboration and rejects invalid budgets and peers', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const f = await fixture(t), coordinator = f.enrol('coordinator'), peer = f.enrol('peer');
  const { task } = ok(await f.post('/api/tasks', { title: 'Bounded handover' }));
  const path = `/api/tasks/${task.id}/assign`;
  const body = { agentId: coordinator.id, instructions: 'Ask the peer to verify the handover.', expectedRevision: task.revision };
  const collaboration = { peerAgentIds: [peer.id], maxRounds: 3, timeoutSeconds: 90 };
  refused(await f.post(path, { ...body, collaboration: { ...collaboration, maxRounds: 17 } }), 400, 'invalid_collaboration');
  refused(await f.post(path, { ...body, collaboration: { ...collaboration, peerAgentIds: [coordinator.id] } }), 400, 'invalid_collaboration');
  refused(await f.post(path, { ...body, agentId: 'human', collaboration }), 400, 'invalid_handover');
  assert.equal(f.store.all('execution').length, 0);
  const { execution } = ok(await f.post(path, { ...body, collaboration }));
  assert.equal(execution.taskId, task.id);
  assert.equal(execution.targetAgentId, coordinator.id);
  assert.equal(execution.allowDelegation, true);
  assert.deepEqual(execution.collaboration, { ...collaboration, deadline: new Date(Date.parse(execution.createdAt) + 90_000).toISOString() });
});

test('completed task details retain the candidate, outcome, question answer and review decision', async t => {
  const f = await webUiFixture();
  t.after(() => f.backend.close());
  const path = `/api/tasks/${f.reviewTask.id}`;
  assert.equal(ok(await http(f.webOrigin, path)).result.outcome, 'in_review');
  f.completeReview();
  const detail = ok(await http(f.webOrigin, path));
  assert.equal(detail.task.status, 'done');
  assert.equal(detail.review, null);
  assert.equal(detail.result.candidate, 'fixture-candidate');
  assert.equal(detail.result.outcome, 'completed');
  assert.equal(detail.result.summary, 'Morning brief is ready to review.');
  assert.deepEqual(detail.activity, ['Answered: Include the fleet summary? — Include the fleet summary.', 'Review accept: The fleet summary is complete.']);
});

test('interactive repair previews are fenced and exact requests appear in Pending without changing the original preparation', async t => {
  const f = await webUiFixture();
  t.after(() => f.backend.close());
  const { preparation, permissionScope } = f.blockPreparation();
  const post = (path, body) => http(f.webOrigin, path, { method: 'POST', body });
  const path = `/api/grants/${preparation.id}/repair-preview`;
  const preview = ok(await post(path, { scope: { ...permissionScope, maxAgents: 8 } }));
  assert.equal(preview.eligible, true);
  assert.equal(preview.preparationId, preparation.id);
  assert.equal(preview.checkpoint.phase, 'directory');
  assert.equal(preview.before.maxAgents, 3);
  assert.equal(preview.scope.maxAgents, 8);
  const id = 'repair-web-test', requestPath = `/api/grants/${id}/repair-request`;
  const body = { key: 'repair-web-test-key', reason: 'Restore capacity for the saved preparation.', preview };
  refused(await post(requestPath, { ...body, preview: { ...preview, scope: { ...preview.scope, maxAgents: 7 } } }), 409, 'stale_repair_preview');
  assert.equal(ok(await post(requestPath, body)).grantRequestId, id);
  assert.equal(ok(await post(requestPath, body)).state, 'recorded');
  const grants = ok(await http(f.webOrigin, '/api/grants'));
  const pending = grants.pending.filter(item => item.kind === 'interactive_repair');
  assert.deepEqual(pending.map(item => item.entityId), [id]);
  assert.equal(pending[0].repairPreview.previewHash, preview.previewHash);
  assert.equal(f.store.get('grant_request', id).reason, body.reason);
  assert.equal(f.store.get('provision_request', preparation.id).state, 'blocked');
});

test('client keys replay task creation with assignment, comments and messages without duplicates', async t => {
  const f = await fixture(t), agent = f.enrol('retry-worker');
  const create = { key: 'browser-retry', title: 'Retry me', assignAgentId: agent.id };
  const first = ok(await f.post('/api/tasks', create));
  assert.deepEqual(ok(await f.post('/api/tasks', create)), first);
  refused(await f.post('/api/tasks', { ...create, title: 'Changed' }), 409, 'idempotency_conflict');
  const comment = { key: 'browser-retry', body: 'Same comment' };
  const firstComment = ok(await f.post(`/api/tasks/${first.task.reference}/comments`, comment));
  assert.deepEqual(ok(await f.post(`/api/tasks/${first.task.id}/comments`, comment)), firstComment);
  const path = `/api/agents/${agent.id}/messages`, message = { key: 'browser-retry', body: 'Same message' };
  assert.deepEqual(ok(await f.post(path, message)), ok(await f.post(path, message)));
  for (const kind of ['task', 'execution', 'comment', 'message']) assert.equal(f.store.all(kind).length, 1);
});

test('task idempotency binds the whole atomic create-and-assign request across backend restart', async t => {
  const f = await fixture(t, undefined, { diskDatabase: true }), agent = f.enrol('atomic-worker');
  const unassigned = { key: 'k1', title: 'Unassigned' };
  const first = ok(await f.post('/api/tasks', unassigned));
  assert.equal(first.execution, null);
  refused(await f.post('/api/tasks', { ...unassigned, assignAgentId: agent.id }), 409, 'idempotency_conflict');
  assert.deepEqual(f.store.all('execution'), []);
  assert.deepEqual(ok(await f.post('/api/tasks', unassigned)), first);

  const assigned = { key: 'k2', title: 'Assigned', assignAgentId: agent.id };
  const second = ok(await f.post('/api/tasks', assigned));
  assert.equal(second.execution.targetAgentId, agent.id);
  assert.deepEqual(ok(await f.post('/api/tasks', assigned)), second);
  refused(await f.post('/api/tasks', { key: 'k2', title: assigned.title }), 409, 'idempotency_conflict');
  refused(await f.post('/api/tasks', { ...assigned, instructions: 'Different instructions' }), 409, 'idempotency_conflict');
  f.store.command(f.owner, { key: 'web-task:legacy', action: 'task.create', payload: { id: 'legacy-task', title: 'Existing native receipt' } });

  await f.backend.close();
  const restarted = await startBackend({ database: f.database, webPort: 0 });
  try {
    const post = body => http(restarted.webOrigin, '/api/tasks', { method: 'POST', body });
    assert.deepEqual(ok(await post({ ...unassigned, description: '', parentId: null, status: 'todo' })), first);
    assert.deepEqual(ok(await post(assigned)), second);
    refused(await post({ ...unassigned, assignAgentId: agent.id }), 409, 'idempotency_conflict');
    refused(await post({ key: 'legacy', title: 'Different task', assignAgentId: agent.id }), 409, 'operation_conflict');
    assert.equal(restarted.store.all('task').length, 3);
    assert.deepEqual(restarted.store.all('execution').map(execution => execution.id), [second.execution.id]);
  } finally { await restarted.close(); }
});

test('sliding window limits POSTs without limiting reads', async t => {
  const f = await fixture(t, { rateLimitMax: 2, rateLimitWindowMs: 60000 });
  ok(await f.post('/api/tasks', { title: 'First' }));
  ok(await f.post('/api/tasks', { title: 'Second' }));
  const over = await f.post('/api/tasks', { title: 'Third' });
  refused(over, 429, 'rate_limited');
  assert.equal(over.headers['retry-after'], '60');
  assert.equal(ok(await f.get('/api/tasks')).counts.total, 2);
});

test('tasks resolve by reference or ID and support filtering, comments, blockers, assignment and handback', async t => {
  const f = await fixture(t), agent = f.enrol('worker', 'Worker One');
  const { task } = ok(await f.post('/api/tasks', { title: 'Fix the signal', description: 'Check expected bounds' }));
  const path = `/api/tasks/${task.reference}`;
  assert.match(task.reference, /^REL-\d+$/);
  assert.equal(ok(await f.get(path)).task.id, task.id);
  assert.equal(ok(await f.get(`/api/tasks/${task.id}`)).task.reference, task.reference);
  refused(await f.post('/api/tasks', { title: 'Invalid target', assignAgentId: 'missing' }), 404, 'not_found');
  assert.equal(ok(await f.get('/api/tasks')).counts.total, 1, 'failed assignment must roll back task creation');
  const child = ok(await f.post('/api/tasks', { title: 'Check subtask', parent: task.reference, assignAgentId: agent.id, instructions: 'Capture logs.' }));
  assert.equal(child.task.parentId, task.id);
  assert.equal(child.execution.targetAgentId, agent.id);
  assert.deepEqual(ok(await f.get(path)).subtasks.map(item => item.id), [child.task.id]);
  assert.deepEqual(ok(await f.get('/api/tasks?q=SIGNAL&assignee=human&limit=1')).items.map(item => item.id), [task.id]);
  assert.deepEqual(ok(await f.get('/api/tasks?assignee=worker')).items.map(item => item.id), [child.task.id]);
  assert.equal(ok(await f.post(`${path}/comments`, { body: 'First update' })).body, 'First update');
  const blocker = { owner: 'Operations', action: 'Provide the logs' };
  const changed = ok(await f.post(`${path}/status`, { status: 'blocked', comment: 'Waiting', blocked: blocker })).task;
  assert.deepEqual(changed.blocked, blocker);
  assert.deepEqual(ok(await f.get(`${path}`)).comments.map(item => [item.body, item.sender.type]), [['First update', 'human'], ['Waiting', 'human']]);
  assert.equal(ok(await f.get('/api/tasks?status=blocked')).items[0].id, task.id);
  refused(await f.post(`${path}/status`, { status: 'todo', expectedRevision: 1 }), 409, 'stale_revision');
  ok(await f.post(`${path}/status`, { status: 'todo' }));
  const assignment = ok(await f.post(`${path}/assign`, { agentId: agent.id, reviewPolicy: 'human' })).execution;
  assert.equal(assignment.reviewPolicy, 'human');
  assert.equal(ok(await f.get(path)).task.assignee, agent.id);
  const result = ok(await f.post(`${path}/handback`, { reason: 'Owner taking over' }));
  assert.equal(result.execution.state, 'cancelled');
  assert.equal(result.task.status, 'todo');
  assert.equal(ok(await f.post(`/api/tasks/${child.task.id}/assign`, { agentId: 'human' })).task.status, 'todo');
  ok(await f.post(`/api/tasks/${child.task.id}/status`, { status: 'done' }));
  assert.equal(ok(await f.get('/api/tasks')).items.length, 1);
  assert.equal(ok(await f.get('/api/tasks?includeDone=true')).items.length, 2);
});

test('comments with identical timestamps retain insertion order across pages and in task detail', async t => {
  const f = await fixture(t);
  const { task } = ok(await f.post('/api/tasks', { title: 'Order of comments' }));
  const ids = [];
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T00:00:00Z') });
  try {
    for (let pair = 0; pair < 20; pair++) {
      for (const id of [`z-${pair}`, `a-${pair}`]) {
        const comment = f.command('comment.create', { id, taskId: task.id, body: id });
        assert.equal(comment.createdAt, '2026-12-15T00:00:00.000Z');
        ids.push(comment.id);
      }
    }
  } finally { t.mock.timers.reset(); }
  const first = f.store.query('comment', { taskId: task.id, limit: 19 });
  const second = f.store.query('comment', { taskId: task.id, limit: 19, cursor: first.nextCursor });
  const third = f.store.query('comment', { taskId: task.id, limit: 19, cursor: second.nextCursor });
  assert.deepEqual([...first.items, ...second.items, ...third.items].map(comment => comment.id), ids);
  assert.deepEqual(ok(await f.get(`/api/tasks/${task.reference}`)).comments.map(comment => comment.id), ids);
});

test('attachments are exact downloads, safely previewed, still available in maintenance, and inaccessible after detachment', async t => {
  const f = await fixture(t);
  const { task } = ok(await f.post('/api/tasks', { title: 'Evidence' }));
  const text = Buffer.from('<script>dangerous()</script>\nRésumé\n'), sha256 = createHash('sha256').update(text).digest('hex');
  const put = await fetch(`${f.backend.origin}/v1/blobs/${sha256}`, { method: 'PUT', headers: { Authorization: `Bearer ${f.token}` }, body: text });
  assert.equal(put.status, 200, await put.text());
  const attachment = f.command('task.attach', { taskId: task.id, name: 'evidence.html', mimeType: 'text/html', sha256, size: text.length });
  const path = `/api/tasks/${task.reference}/attachments/${attachment.id}/content`;
  const download = await f.get(path);
  assert.equal(download.status, 200);
  assert.deepEqual(download.bytes, text);
  assert.equal(download.headers['content-type'], 'application/octet-stream');
  assert.equal(download.headers['content-disposition'], 'attachment; filename="evidence.html"');
  assert.equal(download.headers['x-content-sha256'], sha256);
  assert.equal(download.headers['x-content-type-options'], 'nosniff');
  assert.equal(download.headers['cache-control'], 'no-store');
  f.startMaintenance();
  refused(await f.post('/api/tasks', { title: 'Forbidden in maintenance' }), 503, 'maintenance');
  assert.equal(ok(await f.get('/api/board')).maintenance, true);
  const preview = await f.get(`${path}?inline=1`);
  assert.deepEqual(preview.bytes, text);
  assert.equal(preview.headers['content-type'], 'text/plain; charset=utf-8');
  assert.match(preview.headers['content-disposition'], /^inline/);
  f.command('task.detach', { id: attachment.id, taskId: task.id, expectedRevision: attachment.revision });
  refused(await f.get(path), 410, 'attachment_detached');
  assert.equal(ok(await f.get(`/api/tasks/${task.id}`)).attachments[0].state, 'detached');
});

test('Matrix API returns native receipts, scopes replay to the exact agent and validates requests', async t => {
  const f = await fixture(t, { matrixGateway: true });
  const id = 'agent/opaque%#id', path = `/api/agents/${encodeURIComponent(id)}`;
  f.enrol(id, 'Remote worker');
  f.enrol('retired');
  f.command('agent.register', { id: 'headless', nodeId: 'node', name: 'Headless', directory: '/headless', mode: 'headless' }, f.node);
  const remote = (body, headers) => f.post(`${path}/remote`, body, headers);
  assert.equal(ok(await f.get('/api/board')).matrixGateway, true);
  assert.equal(ok(await f.get('/api/agents')).matrixGateway, true);
  const initial = ok(await f.get(path));
  assert.equal(initial.matrixGateway, true);
  assert.equal(initial.agent.remote, false);
  assert.equal(initial.agent.matrixUsername, null);
  for (const [body, code] of [[{}, 'invalid_request'], [{ enabled: 'true' }, 'invalid_request'],
    [{ enabled: true, unexpected: 1 }, 'invalid_request'], [{ enabled: false, username: 'slug' }, 'invalid_request'],
    [{ enabled: true, username: 42 }, 'invalid_matrix_username'], [{ enabled: true, username: null }, 'invalid_matrix_username'],
    [{ enabled: true, key: 'contains space' }, 'invalid_key']]) refused(await remote(body), 400, code);
  assert.equal((await remote({ enabled: true }, { Origin: 'https://not-allowed.example' })).status, 403);
  const enable = { enabled: true, username: 'remote-worker-alias', key: 'remote-op' };
  const on = ok(await remote(enable));
  assert.equal(on.id, id); assert.equal(on.remote, true); assert.equal(on.matrixUsername, enable.username);
  assert.deepEqual(ok(await remote(enable)), on);
  refused(await remote({ enabled: false, key: enable.key }), 409, 'operation_conflict');
  assert.equal(ok(await f.get(path)).agent.matrixUsername, enable.username);
  assert.equal(ok(await f.post('/api/agents/retired/remote', { enabled: true, key: enable.key })).remote, true, 'The same key is independent on another agent');
  const off = ok(await remote({ enabled: false, key: 'disable-op' }));
  assert.equal(off.remote, false); assert.equal(off.revision, on.revision + 1);
  assert.deepEqual(ok(await remote(enable)), on, 'Replay cannot undo a later toggle');
  assert.equal(ok(await f.get(path)).agent.remote, false);
  refused(await f.post('/api/agents/headless/remote', { enabled: true }), 400, 'invalid_agent_mode');
  ok(await f.post('/api/agents/retired/delete', { reason: 'Retired fixture' }));
  refused(await f.post('/api/agents/retired/remote', { enabled: false }), 410, 'agent_deleted');
});

test('Matrix API preserves opaque dot-segment agent IDs end to end', async t => {
  const f = await fixture(t, { matrixGateway: true });
  for (const [id, name] of [['.', 'Single Dot'], ['..', 'Double Dot']]) {
    f.command('agent.enrol', { id, name, nodeId: 'node', directory: `/work/${name.replace(' ', '-').toLowerCase()}` });
    const path = `/api/agents/${encodeEntitySegment(id)}/remote`;
    for (const enabled of [true, false]) {
      const receipt = ok(await f.post(path, { enabled }));
      assert.equal(receipt.id, id); assert.equal(receipt.remote, enabled);
      assert.equal(f.store.get('agent', id).remote, enabled);
    }
  }
});

test('agent actions, combined message history and inbox decisions use native operations', async t => {
  const f = await fixture(t);
  f.enrol('worker', 'Worker One');
  f.enrol('retired', 'Worker Two');
  const listed = ok(await f.get('/api/agents?nodeId=node&mode=interactive'));
  assert.equal(listed.items.length, 2);
  assert.equal(listed.items.find(agent => agent.id === 'worker').displayName, 'Worker One');
  assert.equal(ok(await f.post('/api/agents/worker/rename', { name: 'Worker Renamed' })).agent.name, 'Worker Renamed');
  assert.equal(ok(await f.get('/api/agents/retired')).deletePreview.eligible, true);
  assert.ok(ok(await f.post('/api/agents/retired/delete', { reason: 'Retired fixture' })).agent.deletedAt);
  assert.equal(ok(await f.get('/api/agents')).items.length, 1);
  f.enrol('peer');
  const from = f.command('owner_message.send', { id: 'from-worker', senderAgentId: 'worker', sourceConversationId: 'ses_worker',
    sourceBindingRevision: 1, body: 'Agent report' }, f.node);
  const to = ok(await f.post('/api/agents/worker/messages', { subject: 'Follow-up', body: 'Owner report', kind: 'status', replyPolicy: 'once' }));
  assert.equal(to.sender.type, 'owner');
  f.command('message.send', { id: 'peer-message', senderAgentId: 'peer', sourceConversationId: 'ses_peer', sourceBindingRevision: 1,
    recipientAgentId: 'worker', body: 'Peer note' }, f.node);
  const inbox = ok(await f.get('/api/inbox')).items;
  assert.equal(ok(await f.post(`/api/inbox/${encodeURIComponent(inbox[0].id)}/read`, {})).messageId, from.id);
  const feed = ok(await f.get('/api/messages?agentId=worker&order=asc')).items;
  assert.deepEqual(new Set(feed.map(item => item.direction)), new Set(['from_agent', 'to_agent', 'peer']));
  assert.equal(feed.find(item => item.id === from.id).state, 'read');
  assert.equal(feed.find(item => item.id === to.id).recipientAgentId, 'worker');
  assert.equal(ok(await f.get('/api/messages?agentId=peer')).items.length, 1);
  assert.equal(ok(await f.get('/api/messages')).items.length, 3);
  const { task, execution } = ok(await f.post('/api/tasks', { title: 'Answer me', assignAgentId: 'worker' }));
  const admitted = f.command('execution.admit', { id: execution.id, expectedRevision: execution.revision, bindingId: 'binding-worker', runId: 'run' }, f.node);
  f.command('comment.create', { id: 'worker-comment', taskId: task.id, body: 'Agent comment' }, f.node);
  f.command('question.ask', { id: 'question', executionId: admitted.id, expectedRevision: admitted.revision, prompt: 'Which one?' }, f.node);
  const waiting = ok(await f.get(`/api/tasks/${task.id}`));
  assert.equal(waiting.questions[0].status, 'open');
  assert.equal(waiting.comments[0].sender.agentId, 'worker');
  assert.equal(waiting.actions[0].kind, 'question');
  ok(await f.post(`/api/inbox/${encodeURIComponent(waiting.actions[0].id)}/decide`, { body: 'The first one' }));
  assert.equal(f.store.get('question', 'question').answer.body, 'The first one');
});

test('disk-backed attachments reject same-length corruption for downloads and previews', async t => {
  const f = await fixture(t, undefined, { diskBlobs: true });
  const { task } = ok(await f.post('/api/tasks', { title: 'Blob integrity' }));
  const contents = Buffer.from('original text'), corrupted = Buffer.from('CORRUPT! text');
  assert.equal(contents.length, corrupted.length);
  const sha256 = createHash('sha256').update(contents).digest('hex');
  const put = await fetch(`${f.backend.origin}/v1/blobs/${sha256}`, { method: 'PUT', headers: { Authorization: `Bearer ${f.token}` }, body: contents });
  assert.equal(put.status, 200, await put.text());
  const attachment = f.command('task.attach', { taskId: task.id, name: 'proof.txt', mimeType: 'text/plain', sha256, size: contents.length });
  const path = `/api/tasks/${task.reference}/attachments/${attachment.id}/content`;
  assert.deepEqual((await f.get(path)).bytes, contents);
  writeFileSync(join(f.blobDirectory, sha256.slice(0, 2), sha256), corrupted);
  for (const suffix of ['', '?inline=1']) {
    const response = await f.get(`${path}${suffix}`);
    refused(response, 500, 'blob_integrity_mismatch');
    assert.equal(response.headers['x-content-sha256'], undefined);
    assert.doesNotMatch(response.text, /CORRUPT!/);
  }
});

test('schedule controls and grant decisions run in process without issuing credentials', async t => {
  const f = await fixture(t), agent = f.enrol('worker');
  const definition = { nodeId: 'node', intent: 'job', targetAgentId: agent.id, instructions: 'Run the check', cron: '0 9 * * *',
    timezone: 'Africa/Johannesburg', enabled: true, reviewPolicy: 'none' };
  ok(await f.post('/api/schedules', { id: 'reminder', definition }));
  assert.equal(ok(await f.get('/api/schedules')).items[0].id, 'reminder');
  const before = f.store.get('schedule', 'reminder');
  for (const body of [{}, { operation: 'pauze' }, { action: 'delete' }]) {
    refused(await f.post('/api/schedules/reminder/control', body), 400, 'invalid_request');
    assert.deepEqual(f.store.get('schedule', 'reminder'), before);
  }
  assert.equal(ok(await f.post('/api/schedules/reminder/control', { operation: 'pause' })).schedule.definition.enabled, false);
  assert.equal(ok(await f.post('/api/schedules/reminder/control', { operation: 'resume' })).schedule.definition.enabled, true);
  const policy = { inbox: true, requester: false };
  assert.deepEqual(ok(await f.post('/api/schedules/reminder/notifications', { policy })).schedule.definition.runResultNotifications, policy);
  assert.equal(ok(await f.post('/api/schedules/reminder/control', { operation: 'delete', reason: 'No longer needed' })).schedule.cancelled, true);
  const credentialsBefore = f.store.db.prepare('SELECT count(*) AS n FROM credentials').get().n;
  ok(await f.post('/api/grants', { id: 'web-grant', nodeId: 'node', requesterAgentId: agent.id, scope: { roots: ['/worker'] } }));
  const { active } = ok(await f.get('/api/grants'));
  assert.equal(active[0].entityId, 'web-grant');
  ok(await f.post(`/api/grants/${encodeURIComponent(active[0].id)}/decide`, { decision: 'revoke', reason: 'Testing complete' }));
  assert.equal(f.store.get('provision_grant', 'web-grant').state, 'revoked');
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM credentials').get().n, credentialsBefore);
});

test('raw traversal cannot dispatch to events or another console route', async t => {
  const f = await fixture(t);
  for (const path of ['/assets/../api/events', '/assets/%2e%2e/api/events', '/assets/.%2E/api/events', '/unused/../api/board', '/unused/%2E./agent', '/unused/../',
    '/agent/tasks/..', '/agent/tasks/%2e%2e', '/api/tasks/.', '/api/tasks/%2e']) {
    refused(await f.get(path), 404, 'not_found');
  }
  ok(await f.get('/api/board?path=/../'));
});

test('SSE provides compact store-backed events, tunnel-safe headers and idle keepalives', async t => {
  const f = await fixture(t, { keepaliveMs: 20 });
  const reply = await fetch(`${f.web.origin}/api/events`, { signal: AbortSignal.timeout(3000) });
  assert.equal(reply.status, 200);
  for (const [name, value] of Object.entries({ 'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' })) assert.equal(reply.headers.get(name), value);
  const reader = reply.body.getReader();
  try {
    const task = f.command('task.create', { id: 'live', title: 'Live event must not include this text' });
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes(': keepalive\n\n') || !text.includes('event: change\n')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      text += decoder.decode(value, { stream: true });
    }
    const change = JSON.parse(text.match(/event: change\ndata: ([^\n]+)/)[1]);
    assert.deepEqual(Object.keys(change), ['type', 'entityId', 'revision', 'at']);
    assert.equal(change.type, 'task.create');
    assert.equal(change.entityId, task.id);
    assert.equal(change.revision, task.revision);
    assert.ok(!text.includes(task.title));
    await f.web.close();
    assert.equal((await reader.read()).done, true);
  } finally { await reader.cancel().catch(() => {}); }
});

test('presence transitions stream without durable events and freshness expires without further heartbeats', async t => {
  const f = await fixture(t, { keepaliveMs: 20 });
  t.mock.timers.enable({ apis: ['Date'] });
  const agent = f.enrol('presence-agent');
  const heartbeat = () => f.command('node.heartbeat', { id: f.node.id }, f.node);
  const advertise = availability => f.command('agent.advertise', { id: agent.id, availability,
    expectedRevision: f.store.get('agent', agent.id).revision, bindingRevision: agent.bindingRevision, conversationId: agent.conversationId }, f.node);
  heartbeat(); advertise('available');
  const highWater = f.store.highWaterSeq();
  const availability = async () => ok(await f.get(`/api/agents/${agent.id}`)).agent.availabilityLabel;
  assert.equal(await availability(), 'Available (reported)');
  const reply = await fetch(`${f.web.origin}/api/events`, { signal: AbortSignal.timeout(3000) });
  const reader = reply.body.getReader(), decoder = new TextDecoder();
  let buffer = '';
  const nextFrame = async () => {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      buffer += decoder.decode(value, { stream: true });
    }
    const n = buffer.indexOf('\n\n'), frame = buffer.slice(0, n);
    buffer = buffer.slice(n + 2);
    return frame;
  };
  const nextPresence = async () => {
    for (;;) {
      const frame = await nextFrame();
      if (frame.startsWith(':')) continue;
      assert.match(frame, /^event: presence\ndata: /);
      return JSON.parse(frame.split('data: ')[1]);
    }
  };
  try {
    advertise('busy');
    assert.deepEqual(await nextPresence(), { kind: 'agent', entityId: agent.id, at: new Date().toISOString() });
    assert.equal(await availability(), 'Busy (reported)');
    // Unchanged fresh observations do not trigger a refresh.
    heartbeat(); advertise('busy');
    let frame;
    do { frame = await nextFrame(); assert.ok(frame.startsWith(':')); } while (frame !== ': keepalive');
    t.mock.timers.tick(15_000);
    assert.equal(await availability(), 'Unknown or stale');
    heartbeat(); advertise('busy');
    assert.equal((await nextPresence()).kind, 'node');
    assert.equal((await nextPresence()).entityId, agent.id);
    assert.equal(await availability(), 'Busy (reported)');
    assert.equal(f.store.highWaterSeq(), highWater);
  } finally { await reader.cancel().catch(() => {}); }
});
