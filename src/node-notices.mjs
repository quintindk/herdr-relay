import { digest, now } from './protocol.mjs';
import { deliverAgentMessage } from './node-messages.mjs';
import { reservesBinding } from './node-journal.mjs';
import { deferSnapshot, snapshotBackedOff, snapshotIncomplete } from './native-snapshot-recovery.mjs';

// Addressed questions are normal bounded agent turns, never human authority.
// Notifications release only on correlated native completion. No resend on loss.
export async function tickAgentNotices(journal, api, resolveBinding) {
  for (const row of journal.db.prepare("SELECT data FROM notices WHERE state IN ('pending','observing','uncertain') ORDER BY rowid").all()) {
    try {
    let notice = JSON.parse(row.data);
    if (snapshotBackedOff(journal, `notice:${notice.id}`, Date.now())) continue;
    if (notice.kind === 'message') { await deliverAgentMessage(journal, api, resolveBinding, notice); continue; }
    if (notice.kind === 'run_result') continue;
    const binding = await resolveBinding(notice.agentId, notice.bindingId ? notice : undefined);
    if (!binding) continue;
    const exactConversation = binding.identity?.sessionId ?? binding.conversationId ?? null;
    const save = patch => {
      notice = { ...notice, ...patch };
      journal.db.prepare('UPDATE notices SET state=?,data=? WHERE id=?').run(notice.state, JSON.stringify(notice), notice.id);
    };
    if (notice.nativeConversationId && notice.nativeConversationId !== exactConversation) {
      save({ state: 'conflict', error: 'native_conversation_replaced' }); continue;
    }
    if (!notice.invocation) {
      let question, permission;
      if (notice.kind === 'permission' || notice.kind === 'question' || !notice.kind) {
        try {
          if (notice.kind === 'permission') permission = await api('GET', `/v1/grant_requests/${encodeURIComponent(notice.permissionRequestId)}`);
          else question = await api('GET', `/v1/questions/${encodeURIComponent(notice.questionId)}`);
        }
        catch { continue; }
        if (permission ? permission.requesterAgentId !== notice.agentId || !['approved', 'rejected', 'cancelled'].includes(permission.state)
          : question.status !== 'open' || question.addressedTo.type !== 'agent' || question.addressedTo.id !== notice.agentId) {
          save({ state: 'obsolete' }); continue;
        }
      }
      if (journal.openWorkForBinding(binding.id).some(reservesBinding)) continue;
      const another = journal.db.prepare("SELECT data FROM notices WHERE state IN ('observing','uncertain','conflict') AND id<>?").all(notice.id)
        .some(item => JSON.parse(item.data).bindingId === binding.id);
      if (another) continue;
      const snapshot = await binding.native.snapshot();
      if (!snapshot.idle || snapshot.inbox?.length) continue;
      const body = notice.kind === 'execution_outcome'
        ? `Relay execution ${notice.executionId} (task ${notice.taskId}, agent ${notice.targetAgentId}) ${notice.outcome}.${notice.candidate ? ` Candidate: ${notice.candidate}.` : ''}\n${notice.summary || 'No summary provided.'}\n`
        : notice.kind === 'execution_question'
          ? `Relay worker ${notice.targetAgentId} on execution ${notice.executionId} (task ${notice.taskId}) asked a question requiring human input:\n${notice.prompt}\n`
          : notice.kind === 'run_result'
            ? `Relay run result for ${notice.scheduleId} (${notice.outcome}):\n${JSON.stringify(notice.report)}\n`
            : permission
              ? `Relay Grants outcome for request ${permission.id}: ${permission.state}. Check relay_interactive_status and continue if ready.\n`
              : `Relay question ${question.id} (rev ${question.revision}, task ${question.taskId}):\n${question.prompt}\nUse relay_questions, relay_agent_answer, or relay_agent_forward.\n`;
      const invocation = { messageId: `msg_${digest(['notice', notice.id])}`, priorMessageIds: snapshot.messages.map(message => message.id),
        ...(notice.kind === 'run_result' ? { runResultNotice: notice.occurrenceId } : {}),
        ...(binding.prepareInvocation?.(snapshot) ?? {}), createdAt: now(), noticeKind: notice.kind ?? 'question',
        prompt: body + (binding.agentInstructions?.() ?? '') };
      journal.transaction(() => {
        journal.assertReceiver(binding);
        save({ state: 'observing', bindingId: binding.id, nativeConversationId: exactConversation, invocation });
      });
      try { await binding.native.send(invocation); }
      catch (error) { save({ state: 'uncertain', error: error.code ?? 'native_delivery_uncertain' }); continue; }
    }
    if (notice.bindingId !== binding.id) continue;
    const observation = binding.observe(await binding.native.snapshot(), notice.invocation);
    save({ observation, state: observation.state === 'finished' ? 'settled' : observation.state === 'conflict' ? 'conflict' : notice.state });
    } catch (error) {
      if (!['native_identity_mismatch', 'receiver_replaced', snapshotIncomplete].includes(error.code)) throw error;
      const id = JSON.parse(row.data).id;
      const notice = JSON.parse(journal.db.prepare('SELECT data FROM notices WHERE id=?').get(id).data);
      const state = error.code === snapshotIncomplete && notice.invocation ? 'conflict' : notice.state;
      if (error.code === snapshotIncomplete && !notice.invocation) deferSnapshot(journal, `notice:${id}`, Date.now());
      journal.db.prepare('UPDATE notices SET state=?,data=? WHERE id=?').run(state, JSON.stringify({ ...notice, state,
        recovery: { state: 'blocked', reason: error.code ?? 'native_or_backend_unavailable' } }), id);
    }
  }
}
