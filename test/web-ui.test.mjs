import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import { webUiFixture } from './web-ui-fixture.mjs';
import { digest } from '../src/protocol.mjs';
import { canToggleMatrix, matrixStatus } from '../src/web/ui-format.js';

const agentCsp = "default-src 'none'; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const spaCsp = "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const encodedBody = values => new URLSearchParams(values).toString();
function rawRequest(origin, path, { method = 'GET', body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(origin, { path, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, html: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function open(t, options) {
  const f = await webUiFixture(options);
  t.after(() => f.backend.close());
  const headers = { Host: f.host, Origin: `https://${f.host}`, 'Sec-Fetch-Site': 'same-origin',
    'CF-Access-Authenticated-User-Email': ' operator@example.com ' };
  return { ...f, get: route => rawRequest(f.webOrigin, route, { headers }), post: (route, values, extra) => {
    const body = encodedBody(values);
    return rawRequest(f.webOrigin, route, { method: 'POST', body, headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body), ...extra } });
  } };
}
function agentPage(response, status = 200) {
  assert.equal(response.status, status, response.html.slice(0, 1000));
  assert.equal(response.headers['content-security-policy'], agentCsp);
  assert.match(response.headers['content-type'], /^text\/html/);
  const { html } = response;
  assert.match(html, /<main>/);
  assert.match(html, /href="\/api\/[^\"]+">View JSON</);
  assert.match(html, />Refresh view</);
  assert.doesNotMatch(html, /http:\/\/127\.0\.0\.1|\/api\/events/);
  for (const match of html.matchAll(/\s(?:href|action|src)="([^"]+)"/g)) assert.match(match[1], /^\/(?!\/)/);
  const state = html.match(/<script type="application\/json" id="relay-state">(.*?)<\/script>/s);
  assert.ok(state, 'JSON companion is missing');
  assert.doesNotMatch(state[1], /</);
  assert.doesNotMatch(state[1], /[\u2028\u2029]/);
  return { html, state: JSON.parse(state[1]), json: state[1] };
}
async function follow(f, response, action) {
  assert.equal(response.status, 303, response.html.slice(0, 1200));
  assert.equal(response.headers['content-security-policy'], agentCsp);
  const target = response.headers.location;
  assert.match(target, /^\/agent(?:\/|\?)/);
  const url = new URL(target, 'https://relay-ui.example.com');
  assert.equal(url.searchParams.get('status'), action);
  assert.match(url.searchParams.get('revision'), /^\d+$/);
  const output = agentPage(await f.get(target));
  assert.match(output.html, new RegExp(`role="status" class="banner banner-ok" data-action="${action}"`));
  return { ...output, url };
}
const key = (html, path) => {
  const form = [...html.matchAll(/<form method="POST" action="([^"]+)"[^>]*>(.*?)<\/form>/gs)].find(match => match[1] === path);
  const value = form?.[2].match(/name="key" value="([^"]+)"/);
  assert.ok(value, `Missing idempotency key on ${path}`);
  return value[1];
};

test('SPA and packaged static files have strict CSP, correct media types and an exact allowlist', async t => {
  const f = await open(t), home = await f.get('/');
  assert.equal(home.status, 200);
  assert.equal(home.headers['content-security-policy'], spaCsp);
  assert.match(home.html, /Herdr Relay Web Console/);
  assert.match(home.html, /href="\/agent"/);
  for (const match of home.html.matchAll(/(?:href|src)="([^"]+)"/g)) assert.match(match[1], /^\/(?!\/)/);
  for (const [name, type] of [['app.js', 'text/javascript'], ['agent.js', 'text/javascript'], ['ui-format.js', 'text/javascript'], ['entity-path.js', 'text/javascript'], ['styles.css', 'text/css'], ['agent.css', 'text/css']]) {
    const asset = await f.get(`/assets/${name}`);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['content-type'], `${type}; charset=utf-8`);
    assert.equal(asset.headers['x-content-type-options'], 'nosniff');
    assert.doesNotMatch(asset.html, /http:\/\/127\.0\.0\.1|\binnerHTML\b/);
  }
  for (const path of ['/assets/../', '/assets/../assets/app.js', '/assets/%2e%2e/agent', '/assets/%2e%2e/assets/app.js', '/assets/%2Fapp.js', '/assets/missing.js', '/assets/index.html']) {
    assert.equal((await f.get(path)).status, 404, path);
  }
});

test('Matrix UI shows the gateway flag, status and controls only where applicable', async t => {
  const f = await open(t), detail = '/agent/agents/milhouse', path = `${detail}/remote`;
  const off = agentPage(await f.get(detail));
  assert.equal(off.state.matrixGateway, false);
  assert.doesNotMatch(off.html, /Enable Matrix|Disable Matrix|Matrix: off/);
  assert.equal(canToggleMatrix(off.state.agent, false), false);
  assert.equal(matrixStatus(off.state.agent, false), null);
  f.cmd('agent.remote', { id: 'milhouse', enabled: true });
  const on = agentPage(await f.get(detail));
  assert.match(on.html, /Matrix: @milhouse.*Disable Matrix/);
  assert.doesNotMatch(on.html, /Enable Matrix/);
  assert.equal(canToggleMatrix(on.state.agent, false), true);
  assert.equal(matrixStatus(on.state.agent, false), '@milhouse');
  const disabled = await follow(f, await f.post(path, { key: key(on.html, path), enabled: 'false' }), 'remote');
  assert.equal(disabled.state.agent.remote, false);
  assert.doesNotMatch(disabled.html, /Enable Matrix|Disable Matrix|Matrix: off/);
});

test('SSR Matrix forms submit exact desired state, retain idempotency and return a receipt', async t => {
  const f = await open(t, { matrixGateway: true }), detail = '/agent/agents/milhouse', path = `${detail}/remote`;
  const directory = agentPage(await f.get('/agent/agents'));
  assert.equal(directory.state.matrixGateway, true);
  assert.match(directory.html, /Matrix: off.*Enable Matrix/);
  const initial = agentPage(await f.get(detail));
  assert.match(initial.html, /name="enabled" value="true"/);
  const enable = { key: key(initial.html, path), enabled: 'true' };
  assert.match(agentPage(await f.post(path, { ...enable, enabled: '1' }), 400).html, /requires a boolean enabled value/);
  const on = await follow(f, await f.post(path, enable), 'remote');
  assert.equal(on.url.pathname, detail);
  assert.equal(on.state.agent.remote, true);
  assert.match(on.html, /Matrix enabled\..*Matrix: @milhouse.*name="enabled" value="false".*Disable Matrix/);
  const off = await follow(f, await f.post(path, { key: key(on.html, path), enabled: 'false' }), 'remote');
  assert.equal(off.state.agent.remote, false);
  assert.equal(matrixStatus(off.state.agent, true), 'off');
  const replay = await follow(f, await f.post(path, enable), 'remote');
  assert.equal(replay.url.searchParams.get('revision'), on.url.searchParams.get('revision'));
  assert.equal(replay.state.agent.remote, false);
  const headless = agentPage(await f.get('/agent/agents/triage-bot'));
  assert.match(headless.html, /Matrix: off/);
  assert.doesNotMatch(headless.html, /Enable Matrix|Disable Matrix/);
  assert.equal(canToggleMatrix(headless.state.agent, true), false);
});

test('SSR command home, task filters, directory and workbench expose structured state safely', async t => {
  const f = await open(t, { dangerous: true });
  const home = agentPage(await f.get('/agent'));
  assert.equal(home.state.counts['Enrolled agents'], 4);
  assert.equal(home.state.counts['In review'], 1);
  assert.match(home.html, /operator@example\.com/);
  assert.ok(!home.html.includes(f.token));
  const defaultList = agentPage(await f.get('/agent/tasks'));
  assert.equal([...defaultList.html.matchAll(/>New task<\/a>/g)].length, 1);
  assert.ok(!defaultList.state.items.some(item => item.status === 'done'));
  assert.doesNotMatch(defaultList.html, /Finish installer wiring/);
  for (const [query, expected] of [['q=serve+relay', [f.parent.id]], ['status=backlog', [f.backlog.id]], ['assignee=ralph', ['fixture-question-task']],
    ['status=done', ['fixture-done']], ['q=loopback&assignee=human&includeDone=1', [f.child.id]]]) {
    const list = agentPage(await f.get(`/agent/tasks?${query}`));
    assert.deepEqual(list.state.items.map(task => task.id), expected);
    assert.match(list.html, /<table><thead>/);
  }
  assert.equal(agentPage(await f.get('/agent/tasks?includeDone=true')).state.items.length, defaultList.state.items.length + 1);
  const quote = encodeURIComponent(`"><script>alert(2)</script>`);
  assert.match(agentPage(await f.get(`/agent/tasks?q=${quote}`)).html, /value="&quot;&gt;&lt;script&gt;alert\(2\)&lt;\/script&gt;"/);
  assert.match(agentPage(await f.get('/agent/tasks?status=not-a-status'), 400).html, /role="alert"/);
  for (const identity of [f.parent.id, f.parent.reference]) {
    const view = agentPage(await f.get(`/agent/tasks/${identity}`));
    assert.equal(view.state.task.description, f.parent.description);
    assert.equal(view.state.task.title, f.parent.title);
    assert.equal(view.state.comments[0].body, f.xss);
    assert.ok(view.state.subtasks.some(task => task.id === f.child.id));
    assert.match(view.html, /End of body\./);
    const markdownRows = view.html.match(/<textarea id="task-markdown-copy" class="copy-textarea" readonly rows="(\d+)"/);
    assert.ok(Number(markdownRows?.[1]) > 30);
    assert.match(view.html, /Copy task REL-\d+ \+ comments to clipboard/);
    assert.match(view.html, /Owner · .*SAST/);
    assert.match(view.html, /download="verification\.txt">Download verification\.txt \(REL-\d+\)/);
    assert.match(view.html, /content\?inline=1">Preview verification\.txt/);
    assert.match(view.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(view.json, /\\u003cscript>alert\(1\)\\u003c\\\/script>/);
    assert.match(view.json, /\\u2028line separator\\u2029paragraph separator/);
    assert.doesNotMatch(view.html, /<script>alert\(1\)|<img src=x>/);
  }
  const agents = agentPage(await f.get('/agent/agents?nodeId=remote&mode=headless'));
  assert.deepEqual(agents.state.items.map(agent => agent.id), ['triage-bot']);
  assert.match(agents.html, /homelab-01 \(remote\)/);
  assert.match(agents.html, /Messages \(triage-bot\)/);
  assert.match(agentPage(await f.get('/agent/agents?nodeId=local')).html, /workstation-za \(local\)/);
  assert.match(agentPage(await f.get('/agent/tasks/nonexistent'), 404).html, /Unknown task/);
});

test('generated task links and comment forms use native IDs even when an ID is another task’s reference', async t => {
  const f = await open(t, { taskIdentityCollision: true });
  const { html } = agentPage(await f.get('/agent/tasks'));
  for (const [id, reference, title] of [['simple', 'REL-1', 'First task'], ['REL-1', 'REL-2', 'Second task']]) {
    const href = [...html.matchAll(/<a href="([^"]+)">Open task ([^<]+)<\/a>/g)].find(([, , label]) => label === `${reference} — ${title}`)?.[1];
    assert.equal(href, `/agent/tasks/${id}`);
    const page = agentPage(await f.get(href));
    assert.deepEqual([page.state.task.id, page.state.task.reference], [id, reference]);
    assert.ok(page.html.includes(`<h1>${reference} · ${title}</h1>`));
    assert.ok(page.html.includes(`href="/api/tasks/${id}">View JSON`));
    if (id !== 'simple') continue;
    const [, action] = page.html.match(/<form method="POST" action="([^"]+\/comments)"/);
    assert.equal(action, '/agent/tasks/simple/comments');
    const body = 'This comment must stay on the first task.';
    const result = await follow(f, await f.post(action, { key: key(page.html, action), body }), 'comments');
    assert.equal(result.url.pathname, href);
    assert.equal(result.state.task.id, id);
    assert.deepEqual(f.store.all('comment').filter(comment => comment.body === body).map(comment => comment.taskId), [id]);
  }
});

test('SSR parent picker submits the exact native ID even when parent reference and ID collide', async t => {
  const f = await open(t, { taskIdentityCollision: true });
  const cancelled = f.cmd('task.create', { id: 'no-longer-a-parent', title: 'Cancelled parent', status: 'cancelled' });
  const path = '/agent/tasks/new', { html } = agentPage(await f.get(path));
  const [, picker] = html.match(/<label for="parentId">Parent task<\/label><select id="parentId" name="parentId">(.*?)<\/select>/);
  assert.match(picker, /<option value="" selected>\(None\)<\/option>/);
  assert.match(picker, /<option value="simple">REL-1 \(simple\) — First task<\/option>/);
  assert.match(picker, /<option value="REL-1">REL-2 \(REL-1\) — Second task<\/option>/);
  assert.ok(!picker.includes(cancelled.id));
  assert.ok(picker.includes('value="fixture-done"'));
  const { state: { task } } = await follow(f, await f.post(path, { key: key(html, path), title: 'SSR child of first task', parentId: 'simple' }), 'create');
  assert.equal(f.store.get('task', task.id).parentId, 'simple');
  const first = agentPage(await f.get('/agent/tasks/simple')), second = agentPage(await f.get('/agent/tasks/REL-1'));
  assert.deepEqual(first.state.subtasks.map(task => task.title), [task.title]);
  assert.deepEqual(second.state.subtasks, []);
});

test('SSR task links and form redirects preserve opaque dot IDs and a literal prefix', async t => {
  const f = await open(t);
  const tasks = [['.', '~b64:Lg', 'Dot task'], ['..', '~b64:Li4', 'Double-dot task'], ['~b64:literal', '~b64:fmI2NDpsaXRlcmFs', 'Prefixed task']];
  const records = tasks.map(([id, , title]) => f.cmd('task.create', { id, title }));
  const { html } = agentPage(await f.get('/agent/tasks'));
  for (const [index, [id, segment, title]] of tasks.entries()) {
    const { reference } = records[index];
    const href = [...html.matchAll(/<a href="([^"]+)">Open task ([^<]+)<\/a>/g)].find(([, , label]) => label === `${reference} — ${title}`)?.[1];
    assert.equal(href, `/agent/tasks/${segment}`);
    const page = agentPage(await f.get(href));
    assert.equal(page.state.task.id, id);
    assert.ok(page.html.includes(`href="/api/tasks/${segment}">View JSON`));
    if (id.startsWith('~b64:')) continue;
    const [, action] = page.html.match(/<form method="POST" action="([^"]+\/comments)"/);
    assert.equal(action, `${href}/comments`);
    const body = `SSR comment to ${id}`;
    const result = await follow(f, await f.post(action, { key: key(page.html, action), body }), 'comments');
    assert.equal(result.url.pathname, href);
    assert.equal(result.state.task.id, id);
    assert.deepEqual(f.store.all('comment').filter(comment => comment.body === body).map(comment => comment.taskId), [id]);
  }
  assert.equal((await f.get('/agent/tasks/..')).status, 404);
  assert.equal(agentPage(await f.get('/agent/tasks/~b64:%21'), 400).state.code, 'invalid_request');
  assert.equal(agentPage(await f.post('/agent/tasks/~b64:%21/comments', { key: 'opaque-test', body: 'Invalid target' }), 400).state.code, 'invalid_request');
});

test('SSR forms create, comment, change status, assign and hand back with receipts and bounded input', async t => {
  const f = await open(t), path = '/agent/tasks/new';
  const create = agentPage(await f.get(path));
  const createKey = key(create.html, path);
  assert.notEqual(key(agentPage(await f.get(path)).html, path), createKey);
  const fields = { key: createKey, title: 'SSR PRG creation', description: f.xss, parentId: f.parent.id, status: 'backlog' };
  const invalid = agentPage(await f.post(path, { ...fields, parentId: 'unknown-parent' }), 404);
  assert.match(invalid.html, /role="alert"/);
  assert.match(invalid.html, /Unknown task/);
  assert.match(invalid.html, /&lt;script&gt;alert\(1\)/);
  assert.equal(key(invalid.html, path), createKey);
  const oversized = agentPage(await f.post(path, { ...fields, description: 'x'.repeat(128 * 1024) }), 413);
  assert.match(oversized.html, /Form exceeds 128 KiB/);
  assert.equal(agentPage(await f.post(path, fields, { 'Content-Type': 'application/json' }), 415).state.agents.length, 3);
  const first = await f.post(path, fields), second = await f.post(path, fields);
  assert.equal(first.headers.location, second.headers.location);
  const result = await follow(f, first, 'create'), { task } = result.state;
  assert.equal(task.title, fields.title);
  assert.equal(task.description, fields.description);
  assert.equal(task.parentId, f.parent.id);
  assert.equal(task.status, 'backlog');
  assert.equal(result.url.searchParams.get('entityId'), task.id);
  assert.equal(result.url.searchParams.get('revision'), String(task.revision));
  assert.equal(f.store.all('task').filter(task => task.title === fields.title).length, 1);
  assert.doesNotMatch(agentPage(await f.get(`${result.url.pathname}?status=create&revision=999&entityId=fake`)).html, /banner-ok/);
  const base = `/agent/tasks/${task.id}`, byRef = `/agent/tasks/${task.reference}`;
  assert.equal(result.url.pathname, base);
  const commentPath = `${base}/comments`, fieldsComment = { key: key(result.html, commentPath), body: f.xss };
  const firstComment = await f.post(commentPath, fieldsComment);
  assert.equal((await follow(f, firstComment, 'comments')).state.comments[0].body, f.xss);
  const replayComment = await f.post(`${byRef}/comments`, fieldsComment);
  assert.equal(new URL(replayComment.headers.location, f.webOrigin).pathname, base);
  assert.equal(new URL(replayComment.headers.location, f.webOrigin).searchParams.get('entityId'), new URL(firstComment.headers.location, f.webOrigin).searchParams.get('entityId'));
  assert.equal(f.store.all('comment').filter(comment => comment.taskId === task.id).length, 1);
  const blocked = await follow(f, await f.post(`${byRef}/status`, { status: 'blocked', comment: 'Need review', waitingOn: 'board', requiredAction: 'Confirm scope',
    expectedRevision: task.revision }), 'status');
  assert.deepEqual(blocked.state.task.blocked, { owner: 'board', action: 'Confirm scope' });
  assert.ok(blocked.state.comments.some(comment => comment.body === 'Need review'));
  const stale = agentPage(await f.post(`${base}/status`, { status: 'todo', expectedRevision: task.revision, comment: 'Preserve my edit' }), 409);
  assert.match(stale.html, /role="alert"/);
  assert.match(stale.html, /Preserve my edit/);
  const assigned = await follow(f, await f.post(`${base}/assign`, { agentId: f.milhouse.id, instructions: 'Check scope.', expectedRevision: blocked.state.task.revision }), 'assign');
  assert.equal(assigned.state.task.assigneeAgentId, f.milhouse.id);
  const returned = await follow(f, await f.post(`${base}/assign`, { agentId: 'human', expectedRevision: assigned.state.task.revision }), 'assign');
  assert.equal(returned.state.task.assigneeAgentId, null);
  assert.equal(returned.state.task.status, 'todo');
});

test('SSR agent and global feeds combine owner, direct and peer messages with actionable inbox', async t => {
  const f = await open(t, { dangerous: true }), endpoint = '/agent/agents/milhouse/messages';
  const messages = agentPage(await f.get(endpoint));
  assert.deepEqual(new Set(messages.state.items.map(item => item.direction)), new Set(['from_agent', 'to_agent', 'peer']));
  const oldest = agentPage(await f.get(`${endpoint}?order=asc`));
  assert.deepEqual(oldest.state.items.map(item => item.id).reverse(), messages.state.items.map(item => item.id));
  assert.equal(agentPage(await f.get('/agent/messages?agentId=ralph')).state.items.length, 1);
  const globalFeed = agentPage(await f.get('/agent/messages'));
  assert.equal(globalFeed.state.items.length, 3);
  assert.match(globalFeed.html, /<th scope="col">From<\/th><th scope="col">To<\/th>/);
  assert.match(globalFeed.html, /<td>Ralph \(ralph\)<\/td><td>Milhouse \(milhouse\)<\/td>/);
  assert.match(messages.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(messages.json, /\\u003cscript>alert\(1\)\\u003c\\\/script>/);
  const field = { key: key(messages.html, endpoint), body: f.xss, kind: 'status', replyPolicy: 'once', subject: 'Follow-up' };
  const sent = await f.post(endpoint, field);
  assert.equal((await f.post(endpoint, field)).headers.location, sent.headers.location);
  const sentPage = await follow(f, sent, 'message');
  assert.equal(sentPage.state.items.filter(item => item.body === f.xss && item.direction === 'to_agent').length, 1);
  const headless = agentPage(await f.get('/agent/agents/triage-bot/messages'));
  assert.match(headless.html, /Direct owner messaging requires an enrolled interactive agent/);
  assert.doesNotMatch(headless.html, /Send message to /);
  const slot = new Date().toISOString(), scheduleId = 'ui-reminder', message = 'Check the deployment notes.';
  f.cmd('schedule.install', { id: scheduleId, definition: { nodeId: f.node.id, intent: 'reminder', instructions: message, at: slot, enabled: true } });
  const reminder = f.cmd('schedule.remind', { id: `occurrence_${digest([scheduleId, slot])}`, scheduleId, definitionRevision: 1, intendedAt: slot, message }, f.node);
  f.cmd('schedule.publish', { id: `occurrence_${digest([f.schedule.id, slot])}`, scheduleId: f.schedule.id, definitionRevision: f.schedule.revision, intendedAt: slot,
    candidate: 'fixture-run-candidate', summary: 'Scheduled report complete.', evidence: 'Fixture terminal receipt' }, f.node);
  const inbox = agentPage(await f.get('/agent/inbox'));
  const [question, review, unread] = ['question', 'review', 'owner_message'].map(kind => inbox.state.items.find(item => item.kind === kind));
  assert.ok(question && review && unread);
  const action = (item, op) => `/agent/inbox/${encodeURIComponent(item.id)}/${op}`;
  const failedReview = agentPage(await f.post(action(review, 'decide'), { decision: 'maybe', reason: 'Keep this reason', expectedRevision: review.revision }), 400);
  assert.match(failedReview.html, /role="alert"/);
  assert.match(failedReview.html, /Keep this reason/);
  await follow(f, await f.post(action(question, 'decide'), { body: 'Preserve custom titles', expectedRevision: question.revision }), 'decide');
  assert.equal(f.store.get('question', question.entityId).answer.body, 'Preserve custom titles');
  await follow(f, await f.post(action(review, 'decide'), { decision: 'accept', reason: 'Exact candidate reviewed', expectedRevision: review.revision }), 'decide');
  assert.equal(f.store.get('execution', review.entityId).state, 'completed');
  const read = await follow(f, await f.post(action(unread, 'read'), { returnTo: `${endpoint}?order=asc`, expectedRevision: unread.revision }), 'read');
  assert.equal(read.url.pathname, endpoint);
  assert.equal(read.url.searchParams.get('order'), 'asc');
  assert.equal(read.state.items.find(item => item.id === unread.entityId).state, 'read');
  const notices = inbox.state.items.filter(item => ['reminder', 'run_result'].includes(item.kind));
  assert.equal(notices.length, 2);
  assert.ok(notices.some(item => item.entityId === reminder.id && item.summary === message));
  assert.ok(notices.some(item => item.kind === 'run_result' && item.summary === 'Scheduled report complete.'));
  for (const notice of notices) {
    const seen = await follow(f, await f.post(action(notice, 'read'), { returnTo: '//external.example', expectedRevision: notice.revision }), 'read');
    assert.equal(seen.url.pathname, '/agent/inbox');
    assert.equal(f.store.get('notification', notice.entityId).state, 'acknowledged');
  }
  assert.equal(agentPage(await f.get('/agent/inbox')).state.items.length, 0);
});
