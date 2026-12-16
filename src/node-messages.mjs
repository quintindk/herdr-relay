import { digest, requireValue } from './protocol.mjs';
import { DEFAULT_NOTICE_OBSERVATION_TIMEOUT_MS, hasActiveNoticeForBinding, noticeObservationTimedOut, reservesBinding } from './node-journal.mjs';

const OBSERVATION_TIMEOUT_EVIDENCE = 'Native delivery was not observed before timeout while the receiving chat was idle.';

// Informational peer delivery uses the same durable native intent discipline as
// questions, but never creates a task, execution or a human instruction.
export async function deliverAgentMessage(journal, api, resolveBinding, initial, { observationTimeoutMs = DEFAULT_NOTICE_OBSERVATION_TIMEOUT_MS, clock = Date.now } = {}) {
  let notice = initial;
  const save = patch => {
    notice = { ...notice, ...patch };
    journal.db.prepare('UPDATE notices SET state=?,data=? WHERE id=?').run(notice.state, JSON.stringify(notice), notice.id);
    return notice;
  };
  const reconcileTerminal = current => {
    if (!['delivered', 'blocked'].includes(current?.state)) return false;
    const pendingProgress = notice.pendingProgress;
    const expired = current.state === 'blocked' &&
      current.delivery?.evidence === OBSERVATION_TIMEOUT_EVIDENCE &&
      pendingProgress?.terminalState === 'expired' && pendingProgress.evidence === OBSERVATION_TIMEOUT_EVIDENCE;
    const state = current.state === 'delivered' ? 'settled' : expired ? 'expired' : 'conflict';
    const error = state === 'settled' ? null
      : expired ? 'native_observation_timeout'
      : pendingProgress && pendingProgress.evidence === current.delivery?.evidence ? pendingProgress.error ?? notice.error ?? null
      : notice.error ?? null;
    save({ state, error, pendingProgress: null });
    return true;
  };
  let message = await api('GET', `/v1/messages/${encodeURIComponent(notice.messageId)}`);
  if (reconcileTerminal(message)) return;
  const progress = async (state, evidence, { terminalState = null, error = null } = {}) => {
    message = await api('GET', `/v1/messages/${encodeURIComponent(notice.messageId)}`);
    if (reconcileTerminal(message)) return false;
    if (message.state === state) return true;
    const command = { key: `message-progress:${digest([message.id, message.revision, state])}`, action: 'message.progress',
      payload: { id: message.id, expectedRevision: message.revision,
        nativeMessageId: notice.invocation?.messageId ?? message.delivery.nativeMessageId, state, evidence } };
    journal.transaction(() => {
      journal.queue(command);
      if (terminalState) save({ pendingProgress: { key: command.key, state, evidence, terminalState, error } });
    });
    await journal.flush(api);
    requireValue(journal.receipt(command.key)?.state === 'recorded', 'message_publication_pending', 'Delivery receipt is not confirmed');
    return true;
  };
  // A backend admission without the original local intent cannot prove whether a
  // prompt was sent before data loss. Never regenerate and resend it from a snapshot.
  if (message.state !== 'queued' && !notice.invocation) {
    if (await progress('blocked', 'Original local native delivery intent is missing. Cannot prove delivery or safely resend.',
      { terminalState: 'conflict', error: 'message_delivery_intent_missing' })) {
      save({ state: 'conflict', error: 'message_delivery_intent_missing', pendingProgress: null });
    }
    return;
  }
  const binding = await resolveBinding(notice.agentId, notice.bindingId ? notice : undefined);
  if (!binding) { save({ recovery: { state: 'waiting', reason: 'recipient_unavailable' } }); return; }
  const conversation = binding.identity?.sessionId ?? binding.conversationId ?? null;
  if (notice.bindingId && notice.bindingId !== binding.id || notice.nativeConversationId && notice.nativeConversationId !== conversation) {
    if (!message.delivery || await progress('blocked', 'Exact receiving conversation was replaced after message admission',
      { terminalState: 'conflict', error: 'native_conversation_replaced' })) {
      save({ state: 'conflict', error: 'native_conversation_replaced', pendingProgress: null });
    }
    return;
  }
  if (!notice.invocation) {
    if (journal.openWorkForBinding(binding.id).some(reservesBinding)) return;
    if (hasActiveNoticeForBinding(journal, binding.id, notice.id)) return;
    const snapshot = await binding.native.snapshot();
    if (!snapshot.idle || snapshot.inbox?.length) { save({ recovery: { state: 'waiting', reason: 'recipient_busy' } }); return; }
    requireValue(conversation && binding.id && (binding.receiverGeneration || binding.headlessSetupId || binding.mode === 'headless'),
      'standing_enrolment_required', 'Message delivery requires an exact bound chat');
    const ownerMessage = message.sender?.type === 'owner';
    const header = ownerMessage ? `Relay owner ${message.kind} ${message.id} from ${message.sender.name || 'Owner'}`
      : `Relay peer ${message.kind} ${message.id} from ${message.sender.name} (${message.sender.agentId})`;
    const invocation = { messageId: `msg_${digest(['agent-message', message.id])}`, priorMessageIds: snapshot.messages.map(m => m.id),
      ...(snapshot.passiveShellIds?.length ? { priorShellIds: snapshot.passiveShellIds } : {}),
      ...(binding.prepareInvocation?.(snapshot) ?? {}), createdAt: new Date(clock()).toISOString(), noticeKind: 'message',
      prompt: `${header}:\n` +
        `${message.subject ? `Subject: ${message.subject}\n` : ''}${message.body}\n` +
        ((message.replyPolicy === 'open' || message.replyPolicy === 'once' && !message.replyMessageId)
          ? ownerMessage ? 'Reply if needed with relay_owner_message.\n' : `Reply ${message.replyPolicy === 'once' ? 'once ' : ''}if needed with replyToMessageId=${JSON.stringify(message.id)}.\n`
          : '') +
        (binding.agentInstructions?.() ?? '') };
    const command = { key: `message-admit:${digest([message.id, binding.id])}`, action: 'message.admit', payload: {
      id: message.id, expectedRevision: message.revision, bindingId: binding.id, conversationId: conversation,
      bindingRevision: binding.receiverGeneration ?? 1, nativeMessageId: invocation.messageId,
    } };
    journal.transaction(() => {
      journal.assertReceiver(binding);
      journal.queue(command);
      save({ bindingId: binding.id, nativeConversationId: conversation, invocation, admissionKey: command.key, state: 'observing', recovery: null });
    });
  }
  try { await journal.flush(api); }
  catch (error) {
    if (journal.receipt(notice.admissionKey)?.state !== 'conflict') throw error;
  }
  const committedPending = notice.pendingProgress && journal.receipt(notice.pendingProgress.key);
  if (committedPending?.state === 'recorded' && reconcileTerminal(committedPending.receipt)) return;
  const admission = journal.receipt(notice.admissionKey);
  if (admission?.state === 'conflict') {
    if (await progress('blocked', `Native message admission was refused: ${admission.error}`,
      { terminalState: 'conflict', error: 'message_admission_refused' })) {
      save({ state: 'conflict', error: 'message_admission_refused', pendingProgress: null });
    }
    return;
  }
  if (admission?.state !== 'recorded') return;
  if (!notice.sendAttempted) {
    try { journal.assertReceiver(binding); }
    catch (error) {
      if (error.code !== 'receiver_replaced') throw error;
      if (await progress('blocked', 'Receiving chat changed after admission and before native send. No native prompt attempted.',
        { terminalState: 'conflict', error: 'receiver_replaced' })) {
        save({ state: 'conflict', error: 'receiver_replaced', pendingProgress: null });
      }
      return;
    }
    save({ sendAttempted: true }); // Persist before the external side effect.
    try { await binding.native.send(notice.invocation); }
    catch {
      if (await progress('uncertain', 'Native send reply was lost. Observe the original message ID only; never resend.')) {
        save({ state: 'uncertain', error: 'native_delivery_uncertain' });
      }
      return;
    }
  }
  const snapshot = await binding.native.snapshot();
  const observation = binding.observe(snapshot, notice.invocation);
  save({ observation });
  if (observation.state === 'finished') {
    if (await progress('delivered', `Correlated native turn finished: ${observation.outcome}.`)) {
      save({ state: 'settled', error: null, pendingProgress: null });
    }
  } else if (observation.state === 'conflict') {
    if (await progress('blocked', 'Native conversation or message identity conflicts with the original delivery intent',
      { terminalState: 'conflict', error: 'native_delivery_conflict' })) {
      save({ state: 'conflict', error: 'native_delivery_conflict', pendingProgress: null });
    }
  } else if (noticeObservationTimedOut(notice, snapshot, observation, { nowMs: clock(), observationTimeoutMs })) {
    if (await progress('blocked', OBSERVATION_TIMEOUT_EVIDENCE, { terminalState: 'expired', error: 'native_observation_timeout' })) {
      save({ state: 'expired', error: 'native_observation_timeout', pendingProgress: null });
    }
  } else if (observation.state === 'observed') {
    save({ state: 'observing', error: null });
  } else if (observation.state === 'uncertain') {
    if (await progress('uncertain', 'Native delivery is unconfirmed. Retaining the original intent without resend.')) {
      save({ state: 'uncertain' });
    }
  }
}
