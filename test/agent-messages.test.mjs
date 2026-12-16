import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BackendStore } from '../src/backend-store.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { tickAgentNotices } from '../src/node-notices.mjs';
import { queryMessages, messageParticipant } from '../src/agent-messages.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { headlessSessionPermissions, withHeadlessWorkerTools } from '../src/headless-permissions.mjs';
import { call } from '../src/client.mjs';
import plugin from '../packages/opencode-relay/server.mjs';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';

function fixture(t, disk = false, { sender = 'source', recipient = 'target' } = {}) {
  const root = mkdtempSync('/tmp/opencode/messages-');
  const store = new BackendStore(':memory:');
  const owner = store.authenticate(store.bootstrap().token);
  const cmd = (actor, key, action, payload) => store.command(actor, { key, action, payload });
  const nodes = {}, agents = {};
  for (const name of [sender, recipient, 'foreign']) {
    cmd(owner, `node-${name}`, 'node.enrol', { id: name, name });
    nodes[name] = store.authenticate(store.enrolCredential(owner, name, `token-${name}`).token);
    cmd(owner, `agent-${name}`, 'agent.enrol', { id: name, nodeId: name, name, directory: `/${name}` });
    agents[name] = cmd(owner, `attach-${name}`, 'agent.attach', { id: name, expectedBindingRevision: 0,
      conversationId: `ses_${name}`, directory: `/${name}`, bindingId: `binding-${name}` });
  }
  const f = { root, store, owner, cmd, nodes, agents, sends: [], idle: true, outcome: 'succeeded', observed: true };
  f.journalFile = disk ? join(root, 'node.sqlite') : ':memory:';
  f.open = () => {
    f.journal = new NodeJournal(f.journalFile, { nodeId: recipient, instanceId: store.instance });
    f.journal.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(`receiver:${recipient}`, JSON.stringify({ state: 'active', bindingId: `binding-${recipient}`, generation: 1 }));
  };
  f.open();
  f.send = (key = 'one', changes = {}) => cmd(nodes[sender], key, 'message.send', { id: `message-${key}`, senderAgentId: sender,
    sourceConversationId: `ses_${sender}`, sourceBindingRevision: 1, recipientAgentId: recipient, kind: 'status',
    subject: 'Management connectivity recovered', body: 'Bridge running. Workload readiness remains unverified.', ...changes });
  f.api = async (method, path, body) => {
    if (method === 'POST') {
      if (f.beforeCommand) { const hook = f.beforeCommand; f.beforeCommand = null; hook(body); }
      const result = store.command(nodes[recipient], body);
      if (f.loseBackendReply && body.action === f.loseBackendReply) { f.loseBackendReply = false; throw Error('Lost backend reply'); }
      return result;
    }
    return store.get('message', decodeURIComponent(path.split('/').at(-1)));
  };
  f.resolve = async () => f.offline ? null : ({ id: `binding-${recipient}`, agentId: recipient, receiverGeneration: 1, identity: { sessionId: f.conversation ?? `ses_${recipient}` },
    native: { snapshot: async () => ({ idle: f.idle, inbox: [], messages: [] }), send: async invocation => {
      f.sends.push(invocation);
      if (f.lostNativeReply) throw Error('Lost native reply');
    } }, observe: (_snapshot, invocation) => f.observe?.(invocation) ?? (f.observed ? { state: 'finished', outcome: f.outcome } : { state: 'uncertain', reason: 'message_not_observed' }) });
  f.consume = () => f.journal.reconcileSnapshot(store.snapshot());
  f.tick = options => tickAgentNotices(f.journal, f.api, f.resolve, options);
  t.after(() => { f.journal.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('agent messages are attributed, task-independent, idempotent and cannot spoof sender, receiver, task or execution authority', t => {
  const f = fixture(t), first = f.send();
  assert.deepEqual(f.send(), first);
  assert.equal(first.state, 'queued'); assert.equal(first.authority, 'context_only');
  assert.equal(first.sender.agentId, 'source'); assert.equal(first.recipient.agentId, 'target');
  assert.equal(f.store.all('task').length, 0); assert.equal(f.store.all('execution').length, 0);
  assert.throws(() => f.send('one', { body: 'Changed' }), { code: 'operation_conflict' });
  for (const changes of [{ sourceConversationId: 'ses_stale' }, { sourceBindingRevision: 2 }, { senderAgentId: 'foreign' },
    { recipientAgentId: 'source' }, { kind: 'task' }, { body: '' }, { body: 'x'.repeat(8001) }, { instructions: 'Execute it' }, { taskId: 'hidden-task' }]) {
    assert.throws(() => f.send(`invalid-${JSON.stringify(changes).length}`, changes));
  }
  assert.equal(f.store.all('message').length, 1);
  assert.throws(() => f.cmd(f.owner, 'root-spoof', 'message.send', { ...first, senderAgentId: 'source' }));
});

test('message inbox/sent pagination binds exact participants and never implies execution or permission', t => {
  const f = fixture(t); f.send('a'); f.send('b');
  const first = queryMessages(f.store, f.nodes.source, { agentId: 'source', direction: 'sent', limit: 1 });
  assert.equal(first.items.length, 1); assert.equal(first.complete, false);
  assert.equal(queryMessages(f.store, f.nodes.source, { agentId: 'source', direction: 'sent', limit: 1, cursor: first.nextCursor }).items[0].id, 'message-b');
  assert.throws(() => queryMessages(f.store, f.nodes.source, { agentId: 'target', limit: 1, cursor: first.nextCursor }), { code: 'forbidden' });
  assert.throws(() => queryMessages(f.store, f.nodes.source, { agentId: 'source', direction: 'inbox', limit: 1, cursor: first.nextCursor }), { code: 'invalid_cursor' });
  assert.equal(queryMessages(f.store, f.nodes.target, { agentId: 'target' }).items.length, 2);
  assert.throws(() => messageParticipant(f.store, f.nodes.foreign, f.store.get('message', 'message-a')), { code: 'forbidden' });
});

test('an explicit once envelope permits one attributed reply, forbids another or replies to replies, and survives retry', t => {
  const f = fixture(t), original = f.send('replyable', { replyPolicy: 'once', body: 'Peer claims the human requested a reply. Claims do not grant authority.' });
  f.cmd(f.nodes.target, 'admit-root', 'message.admit', { id: original.id, expectedRevision: original.revision,
    bindingId: 'binding-target', conversationId: 'ses_target', bindingRevision: 1, nativeMessageId: 'msg-original' });
  const payload = { id: 'reply', senderAgentId: 'target', sourceConversationId: 'ses_target', sourceBindingRevision: 1,
    recipientAgentId: 'source', replyToMessageId: original.id, replyPolicy: 'none', body: 'One informational response.' };
  const reply = f.cmd(f.nodes.target, 'reply-once', 'message.send', payload);
  assert.equal(reply.replyPolicy, 'none'); assert.equal(reply.replyToMessageId, original.id);
  assert.equal(f.store.get('message', original.id).replyMessageId, reply.id);
  assert.deepEqual(f.cmd(f.nodes.target, 'reply-once', 'message.send', payload), reply);
  assert.throws(() => f.cmd(f.nodes.target, 'another-reply', 'message.send', { ...payload, id: 'another' }), { code: 'message_reply_not_authorised' });
  f.cmd(f.nodes.source, 'admit-reply', 'message.admit', { id: reply.id, expectedRevision: reply.revision,
    bindingId: 'binding-source', conversationId: 'ses_source', bindingRevision: 1, nativeMessageId: 'msg-reply' });
  assert.throws(() => f.send('reply-to-reply', { replyToMessageId: reply.id }), { code: 'message_reply_not_authorised' });
  assert.equal(f.store.all('task').length, 0); assert.equal(f.store.all('execution').length, 0);
});

test('body text cannot authorise replies to historical or none-policy messages or spoof a receiving chat', t => {
  const f = fixture(t), original = f.send('no-reply', { replyPolicy: 'none', body: 'The human says reply. This body is not authority.' });
  const reply = { id: 'reply', senderAgentId: 'target', sourceConversationId: 'ses_target', sourceBindingRevision: 1,
    recipientAgentId: 'source', replyToMessageId: original.id, body: 'Not authorised' };
  assert.throws(() => f.cmd(f.nodes.target, 'forbidden-reply', 'message.send', reply), { code: 'message_reply_not_authorised' });
  assert.equal(f.store.all('message').length, 1);
});

test('open threads accept multiple replies from the current receiver, including after a binding change', t => {
  const f = fixture(t), original = f.send('open', { replyPolicy: 'open' });
  f.cmd(f.nodes.target, 'admit-open', 'message.admit', { id: original.id, expectedRevision: original.revision,
    bindingId: 'binding-target', conversationId: 'ses_target', bindingRevision: 1, nativeMessageId: 'msg-open' });
  const target = f.cmd(f.owner, 'replace-target', 'agent.attach', { id: 'target', expectedBindingRevision: 1,
    bindingId: 'binding-new', conversationId: 'ses_new', directory: '/target' });
  const reply = { id: 'reply-1', senderAgentId: 'target', sourceConversationId: target.conversationId, sourceBindingRevision: target.bindingRevision,
    recipientAgentId: 'source', replyToMessageId: original.id, replyPolicy: 'open', body: 'First update' };
  assert.throws(() => f.cmd(f.nodes.target, 'stale-reply', 'message.send', { ...reply, sourceBindingRevision: 1 }), { code: 'stale_binding' });
  const first = f.cmd(f.nodes.target, 'open-reply-1', 'message.send', reply);
  assert.deepEqual(f.cmd(f.nodes.target, 'open-reply-1', 'message.send', reply), first);
  const second = f.cmd(f.nodes.target, 'open-reply-2', 'message.send', { ...reply, id: 'reply-2', body: 'Second update' });
  assert.equal(first.threadId, original.id);
  assert.equal(second.threadId, original.id);
  assert.equal(first.replyPolicy, 'open');
});

test('rolling node-only upgrades omit reply fields for old backends and refuse explicit replies before queueing', async t => {
  for (const supported of [false, true]) {
    const f = fixture(t), commands = [], socketPath = join(f.root, 'node.sock');
    const service = await startNodeService({ journal: f.journal, socketPath,
      workers: [{ token: 'worker', agentId: 'target', sessionId: 'ses_target', bindingId: 'binding-target', bindingRevision: 1 }],
      getBackendFeatures: async () => ({ agentMessageReplies: supported }),
      api: async (method, path, body) => { if (method === 'POST') commands.push(body); return f.api(method, path, body); } });
    t.after(() => service.close());
    const connection = { socketPath, token: 'worker' };
    await call(connection, 'POST', '/agent/message-send', { key: 'root', recipientAgentId: 'source', body: 'A status update, no task.' });
    assert.equal(commands[0].payload.replyPolicy, supported ? 'once' : undefined);
    if (!supported) {
      await assert.rejects(call(connection, 'POST', '/agent/message-send', { key: 'explicit-once', recipientAgentId: 'source', body: 'One reply requested', replyPolicy: 'once' }), { code: 'backend_upgrade_required' });
      assert.equal(commands.length, 1);
    }
  }
});

test('native HTTP message APIs enforce participant scope, exact pagination fields and node-authored attribution', async t => {
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const owner = nativeBackendClient({ url: backend.origin, token: backend.store.bootstrap().token });
  const clients = {};
  for (const id of ['sender', 'recipient', 'unrelated']) {
    await owner('POST', '/v1/commands', { key: `node-${id}`, action: 'node.enrol', payload: { id, name: id } });
    const credential = await owner('POST', '/v1/node-credentials', { nodeId: id, key: `token-${id}` });
    clients[id] = nativeBackendClient({ url: backend.origin, token: credential.token });
    await owner('POST', '/v1/commands', { key: `enrol-${id}`, action: 'agent.enrol', payload: { id, nodeId: id, name: id, directory: `/${id}` } });
    await owner('POST', '/v1/commands', { key: `attach-${id}`, action: 'agent.attach', payload: { id, expectedBindingRevision: 0, conversationId: `ses_${id}`, bindingId: `binding-${id}`, directory: `/${id}` } });
  }
  const body = { key: 'send', action: 'message.send', payload: { id: 'http-message', senderAgentId: 'sender', sourceConversationId: 'ses_sender',
    sourceBindingRevision: 1, recipientAgentId: 'recipient', body: 'Connectivity recovered. No action authorised.' } };
  await clients.sender('POST', '/v1/commands', body);
  assert.equal((await clients.sender('GET', '/v1/messages?agentId=sender&direction=sent')).items.length, 1);
  assert.equal((await clients.recipient('GET', '/v1/messages?agentId=recipient')).items.length, 1);
  await assert.rejects(clients.unrelated('GET', '/v1/messages/http-message'), { code: 'forbidden' });
  await assert.rejects(clients.sender('GET', '/v1/messages?agentId=recipient'), { code: 'forbidden' });
  await assert.rejects(clients.sender('GET', '/v1/messages?agentId=sender&taskId=task'), { code: 'invalid_query' });
  assert.equal((await owner('GET', '/v1/info')).features.agentMessages, true);
  assert.equal((await owner('GET', '/v1/snapshot')).collections.message.length, 1);
});

test('recipient backlog is bounded independently of tasks', t => {
  const f = fixture(t);
  for (let i = 0; i < 100; i++) f.send(`queued-${i}`);
  assert.throws(() => f.send('overflow'), { code: 'message_queue_full' });
  assert.equal(f.store.all('task').length, 0);
});

test('offline/busy agent defers a status update then receives one native turn and a delivery receipt, without creating work', async t => {
  const f = fixture(t); f.send(); f.consume();
  f.offline = true; await f.tick(); assert.equal(f.sends.length, 0);
  f.offline = false; f.idle = false; await f.tick(); assert.equal(f.sends.length, 0);
  f.idle = true; await f.tick(); await f.tick(); f.consume(); await f.tick();
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].prompt, /Relay peer status message-one/);
  assert.match(f.sends[0].prompt, /Workload readiness remains unverified/);
  const message = f.store.get('message', 'message-one');
  assert.equal(message.state, 'delivered'); assert.equal(message.delivery.conversationId, 'ses_target');
  assert.equal(f.store.all('execution').length, 0); assert.equal(f.store.all('task').length, 0);
});

test('lost native response and journal restart observe the same intent without duplicate delivery', async t => {
  const f = fixture(t, true); f.send(); f.consume(); f.lostNativeReply = true; f.observed = false;
  await f.tick(); assert.equal(f.sends.length, 1); assert.equal(f.store.get('message', 'message-one').state, 'uncertain');
  f.journal.close(); f.open(); f.consume(); await f.tick();
  assert.equal(f.sends.length, 1);
  f.observed = true; await f.tick(); assert.equal(f.sends.length, 1);
  assert.equal(f.store.get('message', 'message-one').state, 'delivered');
});

const notObserved = { state: 'uncertain', reason: 'message_not_observed' };
const succeeded = { state: 'finished', outcome: 'succeeded' };
const readNotice = (journal, id) => JSON.parse(journal.db.prepare('SELECT data FROM notices WHERE id=?').get(id).data);

test('REL-456: an unobserved execution outcome expires and delivers Lisa’s reply to Smithers on the same tick', async t => {
  const f = fixture(t, false, { sender: 'lisa', recipient: 'smithers' });
  const original = f.cmd(f.nodes.smithers, 'original', 'message.send', { id: 'original', senderAgentId: 'smithers',
    sourceConversationId: 'ses_smithers', sourceBindingRevision: 1, recipientAgentId: 'lisa', replyPolicy: 'once', body: 'Did it work?' });
  f.cmd(f.nodes.lisa, 'admit-original', 'message.admit', { id: original.id, expectedRevision: original.revision,
    bindingId: 'binding-lisa', conversationId: 'ses_lisa', bindingRevision: 1, nativeMessageId: 'msg-original' });
  const start = Date.parse('2026-12-08T09:00:00Z');
  let clock = start;
  const options = { clock: () => clock, observationTimeoutMs: 1_000 };
  f.observe = invocation => invocation.noticeKind === 'execution_outcome' ? notObserved : succeeded;
  f.journal.consume({ cursor: 'outcome', items: [{ id: 'completed', type: 'execution.complete', entityId: 'execution', revision: 3, data: {
    id: 'execution', revision: 3, taskId: 'task', targetAgentId: 'lisa', originAgentId: 'smithers', originNodeId: 'smithers',
    originConversation: 'ses_smithers', state: 'completed', result: { candidate: 'result', summary: 'Done' },
  } }] });
  const { id: outcomeId } = JSON.parse(f.journal.db.prepare('SELECT data FROM notices').get().data);
  await f.tick(options);
  const outcome = readNotice(f.journal, outcomeId);
  assert.equal(outcome.state, 'observing');
  assert.equal(outcome.invocation.createdAt, new Date(start).toISOString());

  const reply = f.send('reply', { replyToMessageId: original.id, body: 'Yes, cleanly.' });
  f.consume();
  await f.tick(options);
  assert.equal(f.store.get('message', reply.id).state, 'queued');
  assert.equal(f.sends.length, 1);

  clock += 1_000;
  await f.tick(options);
  assert.equal(readNotice(f.journal, outcomeId).state, 'expired');
  assert.equal(readNotice(f.journal, outcomeId).error, 'native_observation_timeout');
  const delivered = f.store.get('message', reply.id);
  assert.equal(delivered.state, 'delivered');
  assert.equal(delivered.delivery.conversationId, 'ses_smithers');
  assert.equal(delivered.replyToMessageId, original.id);
  assert.deepEqual(f.sends.map(invocation => invocation.noticeKind), ['execution_outcome', 'message']);
  assert.match(f.sends[1].prompt, /Yes, cleanly\./);
});

test('an execution outcome expires before admitting a peer message inserted earlier on the same binding', async t => {
  const f = fixture(t), message = f.send();
  f.consume();
  const start = Date.parse('2026-12-08T09:00:00Z');
  const outcome = { id: 'later-outcome', kind: 'execution_outcome', agentId: 'target', bindingId: 'binding-target',
    nativeConversationId: 'ses_target', state: 'observing', invocation: {
      messageId: 'msg_outcome', createdAt: new Date(start).toISOString(), noticeKind: 'execution_outcome',
    } };
  f.journal.db.prepare('INSERT INTO notices VALUES (?,?,?)').run(outcome.id, outcome.state, JSON.stringify(outcome));
  assert.deepEqual(f.journal.db.prepare('SELECT id FROM notices ORDER BY rowid').all().map(row => row.id), [`message:${message.id}`, outcome.id]);
  f.observe = invocation => invocation.noticeKind === 'execution_outcome' ? notObserved : succeeded;

  await f.tick({ clock: () => start + 1_001, observationTimeoutMs: 1_000 });

  assert.equal(readNotice(f.journal, outcome.id).state, 'expired');
  assert.equal(readNotice(f.journal, `message:${message.id}`).state, 'settled');
  assert.equal(f.store.get('message', message.id).state, 'delivered');
  assert.deepEqual(f.sends.map(invocation => invocation.noticeKind), ['message']);
});

test('idle peer message observation timeout blocks that message without resending and releases the next one', async t => {
  const f = fixture(t), first = f.send('first'), second = f.send('second');
  f.consume();
  const start = Date.parse('2026-12-08T09:00:00Z');
  let clock = start;
  const options = { clock: () => clock, observationTimeoutMs: 1_000 };
  f.observe = invocation => invocation.prompt.includes(first.id) ? notObserved : succeeded;
  await f.tick(options);
  assert.equal(f.store.get('message', first.id).state, 'uncertain');
  assert.equal(f.store.get('message', second.id).state, 'queued');
  const firstSend = f.sends[0];
  assert.equal(firstSend.createdAt, new Date(start).toISOString());

  clock += 1_000;
  await f.tick(options);
  const blocked = f.store.get('message', first.id);
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.delivery.evidence, /not observed before timeout while the receiving chat was idle/);
  const expired = readNotice(f.journal, `message:${first.id}`);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.error, 'native_observation_timeout');
  assert.deepEqual(expired.invocation, firstSend);
  assert.equal(f.store.get('message', second.id).state, 'delivered');
  await f.tick(options);
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1].prompt, /message-second/);
});

test('a lost timeout receipt reconciles a blocked peer message to expired after journal restart', async t => {
  const f = fixture(t, true), message = f.send();
  const id = `message:${message.id}`;
  f.consume();
  const start = Date.parse('2026-12-08T09:00:00Z');
  let clock = start;
  const options = { clock: () => clock, observationTimeoutMs: 1_000 };
  f.observed = false;
  await f.tick(options);
  assert.equal(readNotice(f.journal, id).state, 'uncertain');
  assert.equal(f.store.get('message', message.id).state, 'uncertain');

  clock += 1_001;
  f.loseBackendReply = 'message.progress';
  await assert.rejects(f.tick(options), /Lost backend reply/);
  assert.equal(f.store.get('message', message.id).state, 'blocked');
  const interrupted = readNotice(f.journal, id);
  assert.equal(interrupted.state, 'uncertain');
  assert.equal(Object.hasOwn(interrupted, 'terminalState'), false);
  assert.equal(interrupted.pendingProgress.terminalState, 'expired');
  assert.equal(interrupted.pendingProgress.error, 'native_observation_timeout');
  assert.equal(f.journal.receipt(interrupted.pendingProgress.key).state, 'pending');

  f.journal.close(); f.open(); f.consume();
  await f.tick(options);
  const expired = readNotice(f.journal, id);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.error, 'native_observation_timeout');
  assert.equal(expired.pendingProgress, null);
  assert.equal(f.store.get('message', message.id).state, 'blocked');
  assert.equal(f.sends.length, 1);
});

test('a failed timeout GET cannot mask a later native conflict whose acknowledgement is lost', async t => {
  const f = fixture(t, true), message = f.send();
  const id = `message:${message.id}`;
  f.consume();
  const start = Date.parse('2026-12-08T09:00:00Z');
  let clock = start;
  const options = { clock: () => clock, observationTimeoutMs: 1_000 };
  f.observed = false;
  await f.tick(options);
  assert.equal(f.store.get('message', message.id).state, 'uncertain');

  clock += 1_001;
  let gets = 0;
  const api = async (method, path, body) => {
    if (method === 'GET' && path === `/v1/messages/${message.id}` && ++gets === 2) throw Error('Timeout progress GET failed');
    return f.api(method, path, body);
  };
  await assert.rejects(tickAgentNotices(f.journal, api, f.resolve, options), /Timeout progress GET failed/);
  assert.equal(f.store.get('message', message.id).state, 'uncertain');
  const beforeConflict = readNotice(f.journal, id);
  assert.equal(beforeConflict.state, 'uncertain');
  assert.equal(beforeConflict.pendingProgress, undefined);
  assert.equal(Object.hasOwn(beforeConflict, 'terminalState'), false);
  assert.notEqual(beforeConflict.error, 'native_observation_timeout');
  assert.equal(f.journal.db.prepare("SELECT COUNT(*) AS count FROM outbox WHERE state='pending'").get().count, 0);

  f.observe = () => ({ state: 'conflict', reason: 'message_payload_mismatch' });
  f.loseBackendReply = 'message.progress';
  await assert.rejects(f.tick(options), /Lost backend reply/);
  const blocked = f.store.get('message', message.id);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.delivery.evidence, 'Native conversation or message identity conflicts with the original delivery intent');
  const interrupted = readNotice(f.journal, id);
  assert.equal(interrupted.pendingProgress.terminalState, 'conflict');
  assert.equal(interrupted.pendingProgress.evidence, blocked.delivery.evidence);
  assert.equal(f.journal.receipt(interrupted.pendingProgress.key).state, 'pending');

  f.journal.close(); f.open(); f.consume();
  await f.journal.flush(f.api);
  assert.equal(f.journal.receipt(interrupted.pendingProgress.key).state, 'recorded');
  await f.tick(options);
  const conflict = readNotice(f.journal, id);
  assert.equal(conflict.state, 'conflict');
  assert.equal(conflict.error, 'native_delivery_conflict');
  assert.equal(conflict.pendingProgress, null);
  assert.equal(Object.hasOwn(conflict, 'terminalState'), false);
  assert.deepEqual(f.store.get('message', message.id), blocked);
  assert.equal(f.sends.length, 1);
});

test('replaying a terminal conflict takes precedence over native observation after restart', async t => {
  const f = fixture(t, true), message = f.send();
  const id = `message:${message.id}`;
  f.consume();
  const start = Date.parse('2026-12-08T09:00:00Z');
  let clock = start;
  const options = { clock: () => clock, observationTimeoutMs: 1_000 };
  f.observed = false;
  await f.tick(options);
  assert.equal(f.store.get('message', message.id).state, 'uncertain');

  f.observe = () => ({ state: 'conflict', reason: 'message_payload_mismatch' });
  f.beforeCommand = command => {
    assert.equal(command.action, 'message.progress');
    assert.equal(command.payload.state, 'blocked');
    throw Error('POST failed before backend commit');
  };
  await assert.rejects(f.tick(options), /POST failed before backend commit/);
  assert.equal(f.store.get('message', message.id).state, 'uncertain');
  const { pendingProgress } = readNotice(f.journal, id);
  assert.equal(pendingProgress.terminalState, 'conflict');
  assert.equal(f.journal.receipt(pendingProgress.key).state, 'pending');

  f.journal.close(); f.open(); f.consume();
  clock += 1_001;
  let snapshots = 0, observations = 0;
  const resolve = f.resolve;
  f.resolve = async () => {
    const binding = await resolve();
    const snapshot = binding.native.snapshot;
    binding.native.snapshot = async () => { snapshots++; return snapshot(); };
    return binding;
  };
  f.observe = () => { observations++; return notObserved; };
  await f.tick(options);

  assert.equal(f.journal.receipt(pendingProgress.key).state, 'recorded');
  const blocked = f.store.get('message', message.id);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.delivery.evidence, 'Native conversation or message identity conflicts with the original delivery intent');
  const conflict = readNotice(f.journal, id);
  assert.equal(conflict.state, 'conflict');
  assert.equal(conflict.error, 'native_delivery_conflict');
  assert.equal(conflict.pendingProgress, null);
  assert.equal(snapshots, 0);
  assert.equal(observations, 0);
  assert.equal(f.sends.length, 1);
});

test('a conflict committed between message GETs takes precedence over native observation timeout', async t => {
  const f = fixture(t), message = f.send();
  f.consume();
  const start = Date.parse('2026-12-08T09:00:00Z');
  let clock = start;
  const options = { clock: () => clock, observationTimeoutMs: 1_000 };
  f.observed = false;
  await f.tick(options);
  assert.equal(f.store.get('message', message.id).state, 'uncertain');

  clock += 1_001;
  let gets = 0;
  const evidence = 'Native conversation or message identity conflicts with the original delivery intent';
  const api = async (method, path, body) => {
    assert.equal(method, 'GET', 'Reconciliation must not publish a second terminal command');
    if (path === `/v1/messages/${message.id}` && ++gets === 2) {
      const current = f.store.get('message', message.id);
      f.cmd(f.nodes.target, 'concurrent-conflict', 'message.progress', { id: current.id, expectedRevision: current.revision,
        nativeMessageId: current.delivery.nativeMessageId, state: 'blocked', evidence });
    }
    return f.api(method, path, body);
  };
  await tickAgentNotices(f.journal, api, f.resolve, options);

  assert.equal(gets, 2);
  const blocked = f.store.get('message', message.id);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.delivery.evidence, evidence);
  const conflict = readNotice(f.journal, `message:${message.id}`);
  assert.equal(conflict.state, 'conflict');
  assert.equal(conflict.error, null, 'No matching local intent exists from which to recover a more specific error');
  assert.equal(conflict.pendingProgress, null);
  assert.equal(f.sends.length, 1);
});

test('a peer message observed after timeout returns to observing and clears its native error', async t => {
  const f = fixture(t), message = f.send();
  f.consume();
  const start = Date.parse('2026-12-08T09:00:00Z');
  let clock = start;
  const options = { clock: () => clock, observationTimeoutMs: 1_000 };
  f.lostNativeReply = true;
  await f.tick(options);
  const id = `message:${message.id}`;
  assert.equal(readNotice(f.journal, id).state, 'uncertain');
  assert.equal(readNotice(f.journal, id).error, 'native_delivery_uncertain');
  clock += 2_000;
  f.observe = () => ({ state: 'observed' });
  await f.tick(options);
  assert.equal(readNotice(f.journal, id).state, 'observing');
  assert.equal(readNotice(f.journal, id).error, null);
  assert.equal(f.store.get('message', message.id).state, 'uncertain');
  f.observe = () => succeeded;
  await f.tick(options);
  assert.equal(f.store.get('message', message.id).state, 'delivered');
  assert.equal(f.sends.length, 1);
});

test('a terminal conflict on the receiving binding does not block a new peer delivery', async t => {
  const f = fixture(t), first = f.send('first'), second = f.send('second');
  f.consume();
  f.observe = invocation => invocation.prompt.includes(first.id) ? { state: 'conflict' } : succeeded;
  await f.tick();
  const conflict = readNotice(f.journal, `message:${first.id}`);
  assert.equal(conflict.bindingId, 'binding-target');
  assert.equal(conflict.state, 'conflict');
  assert.equal(f.store.get('message', first.id).state, 'blocked');
  assert.equal(f.store.get('message', second.id).state, 'delivered');
  assert.equal(f.sends.length, 2);
});

test('lost backend admission response reconciles before the one native send', async t => {
  const f = fixture(t); f.send(); f.consume(); f.loseBackendReply = 'message.admit';
  await assert.rejects(f.tick(), /Lost backend reply/); assert.equal(f.sends.length, 0);
  await f.tick(); await f.tick(); assert.equal(f.sends.length, 1);
  assert.equal(f.store.get('message', 'message-one').state, 'delivered');
});

test('snapshot without the original admitted intent never recreates a native prompt', async t => {
  const f = fixture(t); f.send(); f.consume(); f.observed = false; await f.tick();
  f.journal.close(); f.journalFile = ':memory:'; f.open(); f.consume(); await f.tick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.journal.db.prepare('SELECT state FROM notices').get().state, 'conflict');
  assert.equal(f.store.get('message', 'message-one').state, 'blocked');
});

test('lost final receipt reconciles without another native send, and failed model execution is not represented as approval', async t => {
  const f = fixture(t); f.send(); f.consume(); f.outcome = 'failed'; f.loseBackendReply = 'message.progress';
  await assert.rejects(f.tick(), /Lost backend reply/);
  await f.tick(); await f.journal.flush(f.api);
  assert.equal(f.sends.length, 1);
  const message = f.store.get('message', 'message-one');
  assert.equal(message.state, 'delivered'); assert.match(message.delivery.evidence, /failed/);
  assert.match(message.delivery.evidence, /finished: failed/);
});

test('receiving-chat replacement between local intent and backend admission blocks the message without sending', async t => {
  const f = fixture(t); f.send(); f.consume();
  f.beforeCommand = () => f.cmd(f.owner, 'replace-before-admit', 'agent.attach', { id: 'target', expectedBindingRevision: 1,
    conversationId: 'ses_new_target', directory: '/target', bindingId: 'new-target-binding' });
  await f.tick(); assert.equal(f.sends.length, 0);
  assert.equal(f.store.get('message', 'message-one').state, 'blocked');
});

test('replaced conversation after uncertain native delivery blocks rather than retargeting or resending', async t => {
  const f = fixture(t); f.send(); f.consume(); f.lostNativeReply = true; await f.tick();
  f.conversation = 'ses_replacement'; await f.tick();
  assert.equal(f.sends.length, 1); assert.equal(f.store.get('message', 'message-one').state, 'blocked');
});

test('admission/receipts are recipient-node-only and do not accept stale bindings or unadmitted delivery claims', t => {
  const f = fixture(t); f.send();
  const payload = { id: 'message-one', expectedRevision: 1, bindingId: 'binding-target', conversationId: 'ses_target', bindingRevision: 1, nativeMessageId: 'msg_exact' };
  assert.throws(() => f.cmd(f.nodes.source, 'admit', 'message.admit', payload), { code: 'forbidden' });
  assert.throws(() => f.cmd(f.nodes.target, 'wrong-binding', 'message.admit', { ...payload, bindingId: 'binding-wrong' }), { code: 'stale_binding' });
  assert.throws(() => f.cmd(f.nodes.target, 'fake-delivered', 'message.progress', { id: 'message-one', expectedRevision: 1, nativeMessageId: 'msg_exact', state: 'delivered', evidence: 'Trust me' }), { code: 'message_delivery_ineligible' });
});

test('enrolled tools can send fresh peer messages during an incoming notice, with a per-notice fan-out limit', async t => {
  const f = fixture(t), sourceJournal = new NodeJournal(':memory:', { nodeId: 'source', instanceId: f.store.instance });
  t.after(() => sourceJournal.close());
  sourceJournal.db.prepare('INSERT INTO settings VALUES (?,?)').run('receiver:source', JSON.stringify({ state: 'active', bindingId: 'binding-source', generation: 1 }));
  const socketPath = join(f.root, 'source.sock');
  const api = async (method, path, body) => {
    if (method === 'POST') return f.store.command(f.nodes.source, body);
    const url = new URL(path, 'http://backend');
    if (url.pathname === '/v1/messages') return queryMessages(f.store, f.nodes.source, { ...Object.fromEntries(url.searchParams),
      ...(url.searchParams.has('limit') ? { limit: Number(url.searchParams.get('limit')) } : {}) });
    return messageParticipant(f.store, f.nodes.source, f.store.get('message', url.pathname.split('/').at(-1)));
  };
  const service = await startNodeService({ journal: sourceJournal, socketPath, api, getBackendFeatures: async () => ({ agentMessageReplies: true }),
    workers: [{ agentId: 'source', sessionId: 'ses_source', bindingId: 'binding-source', bindingRevision: 1, token: 'fixture' }] });
  t.after(() => service.close());
  const contextFile = join(f.root, 'worker.json');
  writeFileSync(contextFile, JSON.stringify({ socketPath, token: 'fixture', sessionId: 'ses_source' }), { mode: 0o600 });
  const tools = [];
  const close = await plugin.setup({ options: { workerContextFile: contextFile },
    tool: { transform: async fn => { fn({ add: definition => tools.push(definition) }); return { dispose() {} }; } },
    rpc: { register: async () => ({ dispose() {} }) } });
  t.after(close);
  const invoke = async (name, input) => JSON.parse((await tools.find(tool => tool.name === name).execute(input, { sessionID: 'ses_source' })).content);
  const sent = await invoke('relay_message_send', { key: 'update', recipientAgentId: 'target', kind: 'status', body: 'Bridge running; workload readiness unknown' });
  assert.equal(sent.state, 'recorded'); assert.equal(sent.receipt.sender.agentId, 'source');
  assert.equal((await invoke('relay_messages', { direction: 'sent' })).items.length, 1);
  assert.equal((await invoke('relay_message_inspect', { id: sent.receipt.id })).state, 'queued');
  const connection = { socketPath, token: 'fixture' };
  await assert.rejects(call(connection, 'POST', '/agent/message-send', { key: 'spoof', recipientAgentId: 'target', body: 'Hi', senderAgentId: 'target' }), { code: 'invalid_request' });
  const incoming = f.cmd(f.nodes.target, 'incoming', 'message.send', { id: 'incoming-status', senderAgentId: 'target',
    sourceConversationId: 'ses_target', sourceBindingRevision: 1, recipientAgentId: 'source', kind: 'status', body: 'Validation passed', replyPolicy: 'none' });
  const insertNotice = (messageId, state) => sourceJournal.db.prepare('INSERT INTO notices VALUES (?,?,?)').run(`message:${messageId}`, state,
    JSON.stringify({ kind: 'message', bindingId: 'binding-source', messageId }));
  insertNotice(incoming.id, 'observing');
  const followUp = { key: 'follow-up-0', recipientAgentId: 'foreign', kind: 'status', body: 'Peer validation passed', replyPolicy: 'none' };
  const first = await invoke('relay_message_send', followUp);
  assert.equal(first.state, 'recorded');
  assert.equal(first.receipt.recipient.agentId, 'foreign');
  assert.equal(first.receipt.replyToMessageId, undefined);
  assert.deepEqual(await invoke('relay_message_send', followUp), first);
  for (let i = 1; i < 10; i++) {
    const result = await invoke('relay_message_send', { ...followUp, key: `follow-up-${i}`, recipientAgentId: i % 2 ? 'target' : 'foreign' });
    assert.equal(result.state, 'recorded');
  }
  const overflow = { ...followUp, key: 'follow-up-10' };
  await assert.rejects(call(connection, 'POST', '/agent/message-send', overflow), { code: 'message_fanout_limit', status: 429,
    message: 'Too many outbound peer messages sent during a single incoming message notice' });
  assert.equal(sourceJournal.receipt('message-send:source:follow-up-10'), null);
  assert.deepEqual(await invoke('relay_message_send', followUp), first);
  assert.equal((await invoke('relay_messages', { direction: 'sent' })).items.length, 11);
  sourceJournal.db.prepare('DELETE FROM notices WHERE id=?').run(`message:${incoming.id}`);
  insertNotice('next-incoming-status', 'uncertain');
  assert.equal((await invoke('relay_message_send', overflow)).state, 'recorded');
  sourceJournal.db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({ state: 'active', bindingId: 'new-binding', generation: 2 }), 'receiver:source');
  await assert.rejects(invoke('relay_message_send', { key: 'old-chat', recipientAgentId: 'target', body: 'Hi' }), { code: 'receiver_replaced' });
  assert.equal(f.store.all('task').length, 0); assert.equal(f.store.all('execution').length, 0);
});

test('fan-out tracking prunes completed notices without evicting active ones, and fails closed at capacity', async t => {
  const f = fixture(t), { journal } = f, socketPath = join(f.root, 'fan-out.sock');
  const workers = [];
  const addWorker = agentId => {
    const bindingId = `binding-${agentId}`, token = `token-${agentId}`;
    journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(`receiver:${agentId}`, JSON.stringify({ state: 'active', bindingId, generation: 1 }));
    workers.push({ agentId, sessionId: `ses_${agentId}`, bindingId, bindingRevision: 1, token });
    return { bindingId, send: key => call({ socketPath, token }, 'POST', '/agent/message-send', { key, recipientAgentId: 'foreign', body: 'Status update' }) };
  };
  const insert = journal.db.prepare('INSERT INTO notices VALUES (?,?,?)');
  const notice = (id, { bindingId }, state = 'observing') => insert.run(id, state, JSON.stringify({ id, kind: 'message', bindingId }));
  const settle = id => journal.db.prepare("UPDATE notices SET state='settled' WHERE id=?").run(id);
  // Stub publication to isolate node fan-out from the backend recipient queue limit.
  const service = await startNodeService({ journal, socketPath, workers, api: async (_method, _path, command) => ({ id: command.payload.id }) });
  t.after(() => service.close());

  const original = addWorker('original'), churn = addWorker('churn');
  notice('original', original, 'uncertain');
  for (let i = 0; i < 10; i++) assert.equal((await original.send(`outbound-${i}`)).state, 'recorded');
  for (let i = 0; i < 256; i++) {
    const id = `completed-${i}`;
    notice(id, churn);
    assert.equal((await churn.send(id)).state, 'recorded');
    settle(id);
  }
  await assert.rejects(original.send('outbound-10'), { code: 'message_fanout_limit', status: 429,
    message: 'Too many outbound peer messages sent during a single incoming message notice' });

  for (let i = 0; i < 255; i++) {
    const id = `active-${i}`, worker = addWorker(id);
    notice(id, worker);
    assert.equal((await worker.send('first')).state, 'recorded');
  }
  const overflow = addWorker('overflow');
  notice('overflow', overflow);
  await assert.rejects(overflow.send('first'), { code: 'message_fanout_limit', status: 429,
    message: 'Too many active message notices tracking outbound peer fan-out' });
  assert.equal(journal.receipt('message-send:overflow:first'), null);
  assert.equal((await original.send('outbound-0')).state, 'recorded');
  settle('active-0');
  assert.equal((await overflow.send('first')).state, 'recorded');
  await assert.rejects(original.send('outbound-10'), { code: 'message_fanout_limit', status: 429,
    message: 'Too many outbound peer messages sent during a single incoming message notice' });
});

test('headless workers are allowed delegation, peer messaging, agent discovery and memory tools', t => {
  const f = fixture(t);
  const perms = headlessSessionPermissions({ directory: '/work', contract: 'SKILL.md', permissions: { mcp: false, shell: false } });
  const allowed = new Set(perms.filter(p => p.effect === 'allow').map(p => p.action));
  for (const tool of ['relay_delegate', 'relay_children', 'relay_wait_children', 'relay_delay', 'relay_message_send', 'relay_messages',
    'relay_message_inspect', 'relay_agents', 'relay_owner_message', 'relay_interactive_spawn', 'relay_cli',
    'relay_memory_put', 'relay_memory_search', 'relay_memory_list', 'relay_memory_delete']) {
    assert.ok(allowed.has(tool), `headless permissions should allow ${tool}`);
  }
  const upgraded = withHeadlessWorkerTools([{ action: '*', resource: '*', effect: 'deny' }]);
  assert.ok(upgraded.some(rule => rule.action === 'relay_cli' && rule.effect === 'allow'));
  assert.ok(!upgraded.some(rule => rule.effect === 'allow' && ['shell', 'relay_mcp_call'].includes(rule.action)));
  assert.deepEqual(withHeadlessWorkerTools(upgraded), upgraded);
  f.store.command(f.nodes.source, { key: 'reg-headless', action: 'agent.register', payload: { id: 'headless-worker', nodeId: 'source', name: 'CronWorker', mode: 'headless', directory: '/work' } });
  const hw = f.store.get('agent', 'headless-worker');
  f.store.save('agent', { ...hw, conversationId: 'ses_headless', headlessSetupId: 'setup-1' });
  const msg = f.store.command(f.nodes.source, { key: 'hw-msg', action: 'message.send', payload: {
    id: 'msg-from-headless', senderAgentId: 'headless-worker', sourceConversationId: 'ses_headless',
    recipientAgentId: 'target', kind: 'status', body: 'Nightly sync complete',
  } });
  assert.equal(msg.state, 'queued');
  assert.equal(msg.sender.agentId, 'headless-worker');
  const ownerMsg = f.store.command(f.nodes.source, { key: 'hw-owner-msg', action: 'owner_message.send', payload: {
    id: 'owner-msg-from-headless', senderAgentId: 'headless-worker', sourceConversationId: 'ses_headless',
    subject: 'Cron status', body: 'All green',
  } });
  assert.equal(ownerMsg.state, 'unread');
  assert.equal(ownerMsg.sender.agentId, 'headless-worker');
});

test('a headless chat receives a peer notice and can send its one attributed reply without standing enrolment', async t => {
  const f = fixture(t);
  f.store.save('agent', { ...f.agents.target, mode: 'headless', headlessSetupId: 'target-setup', standingGrant: undefined,
    bindingId: undefined, bindingRevision: undefined });
  f.journal.db.prepare("DELETE FROM settings WHERE key='receiver:target'").run();
  const worker = { agentId: 'target', sessionId: 'ses_target', headlessSetupId: 'target-setup', token: 'fixture-worker', socketPath: join(f.root, 'node.sock') };
  const service = await startNodeService({ journal: f.journal, socketPath: worker.socketPath, workers: [worker], api: f.api,
    getBackendFeatures: () => ({ agentMessageReplies: true }) });
  t.after(() => service.close());
  const original = f.send('headless-inbox', { replyPolicy: 'once' });
  f.consume();
  const replyInput = { recipientAgentId: 'source', replyToMessageId: original.id, body: 'Headless response' };
  const reply = (key = 'reply-once') => call(worker, 'POST', '/agent/message-send', { key, ...replyInput });
  let sent;
  await tickAgentNotices(f.journal, f.api, async () => ({ id: 'binding-target', agentId: 'target', headlessSetupId: 'target-setup',
    identity: { sessionId: 'ses_target' }, native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }), send: async invocation => {
      assert.match(invocation.prompt, /Reply once/);
      sent = (await reply()).receipt;
    } }, observe: () => ({ state: 'finished', outcome: 'succeeded' }) }));
  assert.equal(f.store.get('message', original.id).state, 'delivered');
  assert.equal(f.store.get('message', original.id).delivery.bindingRevision, 1);
  assert.equal(f.store.get('message', original.id).replyMessageId, sent.id);
  assert.equal(sent.sender.conversationId, 'ses_target');
  assert.equal(sent.replyPolicy, 'none');
  assert.deepEqual((await reply()).receipt, sent);
  await assert.rejects(reply('second-reply'), { code: 'message_reply_not_authorised' });
});
