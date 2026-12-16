import { digest, requireValue } from './protocol.mjs';
import { isHeadlessWorker } from './agent-lifecycle.mjs';

const fields = (p, allowed, required = allowed) => requireValue(p && typeof p === 'object' && !Array.isArray(p) &&
  Object.keys(p).every(k => allowed.includes(k)) && required.every(k => Object.hasOwn(p, k)), 'invalid_request', 'Missing or unsupported message fields');
const text = (value, max) => requireValue(typeof value === 'string' && value.trim() && value.length <= max,
  'invalid_request', 'Bounded non-empty message text required');
const bindingRevision = agent => agent.bindingRevision ?? (isHeadlessWorker(agent) ? 1 : undefined);
const canReceive = agent => !agent.deletedAt && (isHeadlessWorker(agent) ? Boolean(agent.conversationId) :
  Boolean(agent.standingGrant && agent.mode === 'interactive' && agent.bindingId));

// Agent messages carry information, never execution, delegation or human authority.
export function applyMessage(store, actor, action, p, { created, changed }) {
  if (action === 'message.send') {
    if (actor.type === 'user') {
      store.ownerOnly(actor);
      fields(p, ['id', 'recipientAgentId', 'kind', 'subject', 'body', 'replyPolicy', 'replyToMessageId'],
        ['id', 'recipientAgentId', 'body']);
      requireValue(typeof p.recipientAgentId === 'string' && p.recipientAgentId.length > 0 && p.recipientAgentId.length <= 256,
        'invalid_recipient', 'An exact receiving agent ID is required');
      const recipient = store.get('agent', p.recipientAgentId);
      requireValue(recipient.ownerId === store.owner && canReceive(recipient),
        'invalid_recipient', 'Direct owner messages require a bound receiving chat');
      const { kind = 'message', replyPolicy = 'none' } = p;
      requireValue(['message', 'status'].includes(kind), 'invalid_request', 'Use message or status');
      text(p.body, 16000);
      if (p.subject !== undefined) text(p.subject, 256);
      requireValue(['none', 'once', 'open'].includes(replyPolicy), 'invalid_request', 'Reply policy must be none, once or open');
      requireValue(p.replyToMessageId === undefined, 'message_reply_not_authorised', 'Start a direct owner message instead of replying through a peer thread', 403);
      requireValue(store.all('message').filter(m => m.recipient.agentId === recipient.id && ['queued', 'delivering', 'uncertain'].includes(m.state)).length < 100,
        'message_queue_full', 'Recipient already has 100 outstanding messages', 409);
      return created('message', { id: p.id, kind, subject: p.subject ?? '', body: p.body,
        sender: { type: 'owner', userId: actor.id, name: 'Owner', agentId: null, nodeId: null },
        recipient: { agentId: recipient.id, nodeId: recipient.nodeId, name: recipient.name }, state: 'queued', authority: 'context_only',
        replyPolicy });
    }
    fields(p, ['id', 'senderAgentId', 'sourceConversationId', 'sourceBindingRevision', 'recipientAgentId', 'kind', 'subject', 'body', 'replyPolicy', 'replyToMessageId'],
      ['id', 'senderAgentId', 'sourceConversationId', 'recipientAgentId', 'body']);
    const sender = store.get('agent', p.senderAgentId), recipient = store.get('agent', p.recipientAgentId);
    store.nodeOnly(actor, sender.nodeId);
    if (isHeadlessWorker(sender)) {
      requireValue(sender.ownerId === store.owner && sender.conversationId === p.sourceConversationId,
        'stale_binding', 'Only the exact headless conversation may send a message', 409);
    } else {
      requireValue(sender.standingGrant && sender.mode === 'interactive' && sender.conversationId === p.sourceConversationId &&
        sender.bindingRevision === p.sourceBindingRevision && sender.bindingId, 'stale_binding', 'Only the designated sending chat may send a message', 409);
    }
    requireValue(recipient.id !== sender.id && recipient.ownerId === sender.ownerId && canReceive(recipient),
      'invalid_recipient', 'A different receiving agent with the same owner is required');
    requireValue(['message', 'status'].includes(p.kind ?? 'message'), 'invalid_request', 'Use message or status');
    text(p.body, 8000);
    if (p.subject !== undefined) text(p.subject, 256);
    requireValue(['none', 'once', 'open'].includes(p.replyPolicy ?? 'none'), 'invalid_request', 'Reply policy must be none, once or open');
    let parent, threadId;
    if (p.replyToMessageId !== undefined) {
      text(p.replyToMessageId, 256); parent = store.get('message', p.replyToMessageId);
      requireValue((parent.replyPolicy === 'open' || parent.replyPolicy === 'once' && !parent.replyMessageId && (p.replyPolicy ?? 'none') === 'none') &&
        parent.recipient.agentId === sender.id && parent.sender.agentId === recipient.id &&
        ['delivering', 'delivered'].includes(parent.state), 'message_reply_not_authorised', 'This message does not accept a reply from this agent', 403);
      if (parent.replyPolicy === 'open') {
        threadId = parent.threadId ?? parent.id;
        const { count } = store.db.prepare("SELECT COUNT(*) AS count FROM entities WHERE kind='message' AND json_extract(data, '$.threadId')=?").get(threadId);
        requireValue(count < 100, 'message_thread_full', 'This thread already has 100 replies', 409);
      }
    }
    requireValue(store.all('message').filter(m => m.recipient.agentId === recipient.id && ['queued', 'delivering', 'uncertain'].includes(m.state)).length < 100,
      'message_queue_full', 'Recipient already has 100 outstanding messages', 409);
    const message = created('message', { id: p.id, kind: p.kind ?? 'message', subject: p.subject ?? '', body: p.body,
      sender: { agentId: sender.id, nodeId: sender.nodeId, name: sender.name, conversationId: sender.conversationId, bindingRevision: bindingRevision(sender) },
      recipient: { agentId: recipient.id, nodeId: recipient.nodeId, name: recipient.name }, state: 'queued', authority: 'context_only',
      replyPolicy: p.replyPolicy ?? 'none', ...(parent ? { replyToMessageId: parent.id } : {}), ...(threadId ? { threadId } : {}) });
    if (parent) { const updated = changed('message', parent, { replyMessageId: message.id }); store.event('message.replied', updated, actor, message.id); }
    return message;
  }
  const message = store.get('message', p.id);
  store.nodeOnly(actor, message.recipient.nodeId);
  if (action === 'message.admit') {
    fields(p, ['id', 'expectedRevision', 'bindingId', 'conversationId', 'bindingRevision', 'nativeMessageId'],
      ['id', 'expectedRevision', 'bindingId', 'conversationId', 'nativeMessageId']);
    store.revision(message, p.expectedRevision);
    const recipient = store.get('agent', message.recipient.agentId);
    const headless = isHeadlessWorker(recipient);
    const expectedBindingId = recipient.bindingId ?? (recipient.headlessSetupId ? store.get('headless_setup', recipient.headlessSetupId, false)?.bindingId : undefined);
    const revision = headless ? p.bindingRevision ?? bindingRevision(recipient) : p.bindingRevision;
    requireValue(message.state === 'queued' && canReceive(recipient) && recipient.nodeId === actor.id && recipient.conversationId === p.conversationId &&
      (headless && !expectedBindingId || expectedBindingId === p.bindingId) && revision === bindingRevision(recipient),
    'stale_binding', 'Message admission requires the current receiving chat', 409);
    text(p.bindingId, 256);
    text(p.nativeMessageId, 256);
    return changed('message', message, { state: 'delivering', delivery: { bindingId: p.bindingId, conversationId: p.conversationId,
      bindingRevision: revision, nativeMessageId: p.nativeMessageId } });
  }
  requireValue(action === 'message.progress', 'unsupported_operation', 'Unknown message operation');
  fields(p, ['id', 'expectedRevision', 'nativeMessageId', 'state', 'evidence'], ['id', 'expectedRevision', 'nativeMessageId', 'state', 'evidence']);
  text(p.nativeMessageId, 256);
  store.revision(message, p.expectedRevision);
  requireValue((['delivering', 'uncertain'].includes(message.state) && message.delivery?.nativeMessageId === p.nativeMessageId ||
    message.state === 'queued' && p.state === 'blocked') && ['uncertain', 'blocked', 'delivered'].includes(p.state),
    'message_delivery_ineligible', 'Exact admitted message delivery required; only blocking is allowed before admission', 409);
  text(p.evidence, 2000);
  return changed('message', message, { state: p.state, delivery: { ...message.delivery, nativeMessageId: p.nativeMessageId, evidence: p.evidence } });
}

export function messageParticipant(store, actor, message) {
  if (actor.type === 'user') store.ownerOnly(actor);
  else requireValue(actor.type === 'node' && messageVisibleTo(actor, message),
    'forbidden', 'Only message participants may inspect it', 403);
  return message;
}

export const messageVisibleTo = (actor, message) => actor?.type !== 'node' ||
  [message?.sender?.nodeId, message?.recipient?.nodeId].includes(actor.id);

export function queryMessages(store, actor, { agentId, direction = 'inbox', limit = 100, cursor } = {}) {
  requireValue(typeof agentId === 'string' && agentId && ['inbox', 'sent'].includes(direction) &&
    Number.isSafeInteger(limit) && limit > 0 && limit <= 500, 'invalid_query', 'Exact agent, inbox/sent direction and bounded limit required');
  store.agent(actor, agentId);
  const scope = digest({ agentId, direction, limit });
  let after = '';
  if (cursor) {
    let value;
    try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch {}
    requireValue(value?.instance === store.instance && value.scope === scope && typeof value.after === 'string', 'invalid_cursor', 'Message cursor scope changed');
    after = value.after;
  }
  const side = direction === 'inbox' ? 'recipient' : 'sender';
  const rows = store.db.prepare(`SELECT data FROM entities WHERE kind='message' AND id>? AND json_extract(data,?)=? ORDER BY id LIMIT ?`)
    .all(after, `$.${side}.agentId`, agentId, limit + 1).map(row => JSON.parse(row.data));
  const items = rows.slice(0, limit), nextCursor = rows.length > limit ? Buffer.from(JSON.stringify({ instance: store.instance, scope, after: items.at(-1).id })).toString('base64url') : null;
  return { items, nextCursor, complete: !nextCursor, scope: { agentId, direction }, authority: 'context_only' };
}
