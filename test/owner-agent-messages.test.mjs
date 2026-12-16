import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startBackend } from '../src/backend-service.mjs';
import { nativeBackendClient } from '../src/backend-client.mjs';
import { bootstrapNode } from '../src/node-bootstrap.mjs';
import { NodeJournal } from '../src/node-journal.mjs';
import { tickAgentNotices } from '../src/node-notices.mjs';
import { startNodeService } from '../src/node-service.mjs';
import { call } from '../src/client.mjs';

async function fixture(t) {
  const backend = await startBackend({ database: ':memory:' });
  t.after(() => backend.close());
  const { store } = backend, { token } = store.bootstrap(), owner = store.authenticate(token);
  const bundle = bootstrapNode(store, owner, { key: 'node', id: 'node', name: 'Node', mode: 'localUser' });
  const client = credential => nativeBackendClient({ url: backend.origin, token: credential });
  const ownerApi = client(token), nodeApi = client(bundle.nodeToken), operatorApi = client(bundle.operatorToken);
  let sequence = 0;
  const command = (action, payload) => ownerApi('POST', '/v1/commands', { key: `owner-${++sequence}`, action, payload });
  const enrol = async id => {
    await command('agent.enrol', { id, nodeId: 'node', name: id, directory: `/${id}` });
    return command('agent.attach', { id, expectedBindingRevision: 0, directory: `/${id}`, bindingId: `binding-${id}`, conversationId: `ses_${id}` });
  };
  const agent = await enrol('receiver');
  await enrol('retired');
  const send = (id, fields = {}, api = ownerApi) => api('POST', '/v1/commands', {
    key: `send-${id}`, action: 'message.send', payload: { id, recipientAgentId: agent.id, body: 'Owner update', ...fields },
  });
  return { store, owner, ownerApi, nodeApi, operatorApi, command, agent, send, origin: backend.origin };
}

test('root owner messages are attributable and visible only to the owner and receiving node', async t => {
  const f = await fixture(t);
  const other = bootstrapNode(f.store, f.owner, { key: 'other', id: 'other', name: 'Other', mode: 'localUser' });
  const outsider = nativeBackendClient({ url: f.origin, token: other.nodeToken });
  const before = (await outsider('GET', '/v1/snapshot')).cursor;
  const receipt = await f.send('note');
  const reply = await f.nodeApi('POST', '/v1/commands', { key: 'owner-reply', action: 'owner_message.send',
    payload: { id: 'reply', senderAgentId: f.agent.id, sourceConversationId: 'ses_receiver', sourceBindingRevision: 1, body: 'Private agent reply' } });
  await f.command('owner_message.read', { id: reply.id, expectedRevision: reply.revision });
  await f.command('task.create', { id: 'following-task', title: 'Public change after the message' });
  assert.deepEqual(receipt.sender, { type: 'owner', userId: f.owner.id, name: 'Owner', agentId: null, nodeId: null });
  assert.equal(receipt.state, 'queued');
  assert.equal(receipt.authority, 'context_only');
  assert.deepEqual(await f.send('note'), receipt);
  for (const api of [f.ownerApi, f.nodeApi]) {
    assert.deepEqual((await api('GET', '/v1/messages?agentId=receiver&direction=inbox')).items, [receipt]);
    assert.deepEqual(await api('GET', '/v1/messages/note'), receipt);
    assert.deepEqual((await api('GET', '/v1/messages?agentId=receiver&direction=sent')).items, []);
    assert.deepEqual((await api('GET', '/v1/snapshot')).collections.message, [receipt]);
    const events = (await api('GET', `/v1/events?cursor=${before}`)).items;
    assert.equal(events[0].entityId, receipt.id);
    assert.deepEqual(events.filter(event => event.entityId === reply.id).map(event => [event.type, event.data.body]),
      [['owner_message.send', reply.body], ['owner_message.read', reply.body]]);
  }
  await assert.rejects(outsider('GET', '/v1/messages/note'), { code: 'forbidden' });
  const outsiderSnapshot = await outsider('GET', '/v1/snapshot');
  assert.deepEqual(outsiderSnapshot.collections.message, []);
  assert.ok(!Object.hasOwn(outsiderSnapshot.collections, 'owner_message'));
  let after = before;
  for (const type of ['message.send', 'owner_message.send', 'owner_message.read']) {
    const hidden = await outsider('GET', `/v1/events?cursor=${after}&limit=1`);
    assert.deepEqual(hidden.items, [], type);
    assert.equal(hidden.hasMore, true);
    assert.notEqual(hidden.cursor, after);
    after = hidden.cursor;
  }
  assert.equal((await outsider('GET', `/v1/events?cursor=${after}&limit=1`)).items[0].entityId, 'following-task');

  const interval = 'from=2000-01-01&to=2100-01-01&limit=1';
  const activity = async api => {
    const seen = new Set(), pages = [];
    let cursor = null;
    do {
      const page = await api('GET', `/v1/activity?${interval}${cursor ? `&cursor=${cursor}` : ''}`);
      pages.push(page);
      cursor = page.nextCursor;
      assert.ok(!cursor || !seen.has(cursor));
      seen.add(cursor);
    } while (cursor);
    return pages;
  };
  const ownerActivity = (await activity(f.ownerApi)).flatMap(page => page.items);
  assert.ok(ownerActivity.some(item => item.entityId === receipt.id));
  assert.deepEqual(ownerActivity.filter(item => item.entityId === reply.id).map(item => item.type), ['owner_message.send', 'owner_message.read']);
  const outsiderActivity = await activity(outsider);
  assert.equal(outsiderActivity.filter(page => page.items.length === 0 && page.nextCursor).length, 3);
  assert.ok(outsiderActivity.every(page => page.items.every(item => !/^(?:owner_)?message\./.test(item.type))));
  assert.ok(outsiderActivity.some(page => page.items.some(item => item.entityId === 'following-task')));
  const operatorNote = await f.send('operator', { replyPolicy: 'open' }, f.operatorApi);
  assert.equal(operatorNote.sender.userId, f.owner.id); assert.equal(operatorNote.replyPolicy, 'open');
  assert.equal(f.store.all('task').length, 1);
  assert.equal(f.store.all('execution').length, 0);
});

test('direct owner messages deliver to a legacy headless record with no advertised binding ID or revision', async t => {
  const f = await fixture(t);
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: f.store.instance });
  t.after(() => journal.close());
  f.store.save('agent', { id: 'headless', revision: 1, nodeId: 'node', name: 'Headless', ownerId: f.owner.id, mode: 'headless',
    headlessSetupId: 'setup', conversationId: 'ses_headless' });
  f.store.save('headless_setup', { id: 'setup', revision: 1, agentId: 'headless', nodeId: 'node', sessionId: 'ses_headless', state: 'ready', bindingId: 'binding-headless' });
  const message = await f.send('message-headless', { recipientAgentId: 'headless', replyPolicy: 'once' });
  assert.equal(message.state, 'queued');
  journal.reconcileSnapshot(f.store.snapshot());
  const sends = [];
  await tickAgentNotices(journal, f.nodeApi, async () => ({ id: 'binding-headless', agentId: 'headless', headlessSetupId: 'setup',
    identity: { sessionId: 'ses_headless' }, native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }),
      send: async invocation => { sends.push(invocation); } }, observe: () => ({ state: 'finished', outcome: 'succeeded' }) }));
  const delivered = f.store.get('message', message.id);
  assert.equal(delivered.state, 'delivered');
  assert.equal(delivered.delivery.bindingRevision, 1);
  assert.match(sends[0].prompt, /Reply if needed with relay_owner_message/);
});

test('an individual notice failure is recorded without stalling another receiver in the same tick', async t => {
  const f = await fixture(t), journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: f.store.instance });
  t.after(() => journal.close());
  journal.db.prepare('INSERT INTO settings VALUES (?,?)').run('receiver:receiver', JSON.stringify({ state: 'active', bindingId: 'binding-receiver', generation: 1 }));
  await f.send('first-notice', { recipientAgentId: 'retired' });
  await f.send('second-notice');
  journal.reconcileSnapshot(f.store.snapshot());
  const resolveBinding = async agentId => {
    if (agentId === 'retired') throw new Error('Binding resolver failed');
    return { id: 'binding-receiver', agentId, receiverGeneration: 1, identity: { sessionId: 'ses_receiver' },
      native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }), send: async () => {} },
      observe: () => ({ state: 'finished', outcome: 'succeeded' }) };
  };
  await assert.rejects(tickAgentNotices(journal, f.nodeApi, resolveBinding), /Binding resolver failed/);
  assert.equal(f.store.get('message', 'second-notice').state, 'delivered');
  assert.equal(f.store.get('message', 'first-notice').state, 'queued');
  const failed = JSON.parse(journal.db.prepare('SELECT data FROM notices WHERE id=?').get('message:first-notice').data);
  assert.deepEqual(failed.recovery, { state: 'blocked', reason: 'native_or_backend_unavailable' });
});

test('owner message validation rejects invalid envelopes and deleted agents and caps the recipient queue', async t => {
  const f = await fixture(t);
  for (const [index, fields] of [{ body: '' }, { body: 'x'.repeat(16001) }, { subject: 'x'.repeat(257) }, { kind: 'task' },
    { replyPolicy: 'always' }, { senderAgentId: 'receiver' }].entries()) await assert.rejects(f.send(`invalid-${index}`, fields), { code: 'invalid_request' });
  const retired = f.store.get('agent', 'retired');
  await f.command('agent.delete', { id: retired.id, expectedRevision: retired.revision, reason: 'Retired fixture' });
  await assert.rejects(f.send('deleted', { recipientAgentId: retired.id }), { code: 'agent_deleted' });
  for (let index = 0; index < 100; index++) await f.send(`queued-${index}`, index === 0 ? { body: 'x'.repeat(16000) } : {});
  await assert.rejects(f.send('overflow'), { code: 'message_queue_full' });
  assert.equal(f.store.all('message').length, 100);
});

test('node journal admits, renders and settles an owner message without a peer identity', async t => {
  const f = await fixture(t), sends = [], updates = [];
  const journal = new NodeJournal(':memory:', { nodeId: 'node', instanceId: f.store.instance });
  const root = mkdtempSync('/tmp/opencode/relay-owner-note-'), socketPath = join(root, 'node.sock'), token = 'receiver-fixture';
  const service = await startNodeService({ journal, socketPath, api: f.nodeApi, getBackendFeatures: async () => ({ ownerInboxMessages: true }),
    workers: [{ token, agentId: 'receiver', sessionId: 'ses_receiver', bindingId: 'binding-receiver', bindingRevision: 1 }] });
  t.after(async () => { await service.close(); journal.close(); rmSync(root, { recursive: true, force: true }); });
  journal.db.prepare('INSERT INTO settings VALUES (?,?)').run('receiver:receiver', JSON.stringify({ state: 'active', bindingId: 'binding-receiver', generation: 1 }));
  const message = await f.send('owner-note', { kind: 'status', subject: 'Deploy check', replyPolicy: 'once' });
  journal.reconcileSnapshot(f.store.snapshot());
  const resolveBinding = async () => ({ id: 'binding-receiver', agentId: 'receiver', receiverGeneration: 1, identity: { sessionId: 'ses_receiver' },
    native: { snapshot: async () => ({ idle: true, inbox: [], messages: [] }), send: async invocation => {
      sends.push(invocation.prompt);
      const postUpdate = update => call({ socketPath, token }, 'POST', '/agent/owner-message', update);
      const reply = { key: 'reply', body: 'Acknowledged' };
      updates.push(await postUpdate(reply));
      updates.push(await postUpdate(reply));
      updates.push(await postUpdate({ key: 'another', body: 'Follow-up update' }));
    } },
    observe: () => ({ state: 'finished', outcome: 'succeeded' }) });
  await tickAgentNotices(journal, f.nodeApi, resolveBinding);
  journal.reconcileSnapshot(f.store.snapshot());
  await tickAgentNotices(journal, f.nodeApi, resolveBinding);
  assert.deepEqual(sends, ['Relay owner status owner-note from Owner:\nSubject: Deploy check\nOwner update\nReply if needed with relay_owner_message.\n']);
  const [receipt, retry, followUp] = updates;
  assert.equal(updates.length, 3);
  assert.equal(receipt.state, 'recorded');
  assert.deepEqual(retry, receipt);
  assert.equal(followUp.state, 'recorded');
  assert.notEqual(followUp.receipt.id, receipt.receipt.id);
  assert.deepEqual(f.store.all('owner_message').map(item => item.body).sort(), ['Acknowledged', 'Follow-up update']);
  assert.equal(f.store.get('message', message.id).state, 'delivered');
});
