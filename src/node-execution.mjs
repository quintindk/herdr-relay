import { digest, now, requireValue } from './protocol.mjs';
import { reconcileObservationConflict } from './native-observation-recovery.mjs';
import { reconcileInteractiveWork, installInteractionPublicationGuard } from './native-interaction.mjs';
import { abandonedWork, hasActiveNoticeForBinding, reservesBinding } from './node-journal.mjs';
import { childTerminal, childWaitExpired, peerExecutions } from './collaboration.mjs';
import { withSpan } from './telemetry.mjs';
import { deferSnapshot, saveIncompleteSnapshot, snapshotBackedOff, snapshotIncomplete } from './native-snapshot-recovery.mjs';

const noPromptIntent = 'No native prompt intent exists for this execution';

export const peerOutcomes = children => children?.length ? `Peer outcomes: ${JSON.stringify(children.map(child => ({
  id: child.id, revision: child.revision, reviewPolicy: child.reviewPolicy, reviewGrantId: child.reviewGrantId,
  state: child.state, result: child.result, settlement: child.settlement, cancellationReason: child.cancellationReason,
})))}\n` : '';

export async function checkWaitingExecution(journal, api, execution, clock = Date.now()) {
  if (execution.state === 'waiting_time') {
    if (clock < Date.parse(execution.nextCheckAt)) return;
    journal.queue({ key: `time-ready:${digest([execution.id, execution.revision])}`, action: 'execution.check_time',
      payload: { id: execution.id, expectedRevision: execution.revision } });
  } else {
    const expired = childWaitExpired(execution, clock);
    const children = expired ? [] : await Promise.all(execution.childExecutionIds.map(id => api('GET', `/v1/executions/${encodeURIComponent(id)}`)));
    if (expired || children.every(child => childTerminal(child) && (child.state !== 'completed' || child.result))) {
      journal.queue({ key: `children-ready:${digest([execution.id, execution.revision])}`, action: 'execution.check_children',
        payload: { id: execution.id, expectedRevision: execution.revision } });
    } else {
      const ready = children.filter(child => child.state === 'in_review' && child.reviewPolicy === 'agent');
      const fingerprint = ready.length ? digest(ready.map(child => [child.id, child.revision, child.result.digest])) : null;
      if (!fingerprint || fingerprint === execution.reviewWakeFingerprint) return;
      journal.queue({ key: `children-review:${digest([execution.id, fingerprint])}`, action: 'execution.review_children',
        payload: { id: execution.id, expectedRevision: execution.revision } });
    }
  }
  await journal.flush(api);
}

async function settleUnstartedCancellation(journal, api, work, connected) {
  if (!connected) return;
  const execution = work.execution;
  journal.queue({ key: `cancel-unstarted:${digest([execution.id, execution.revision])}`, action: 'execution.settle',
    payload: { id: execution.id, expectedRevision: execution.revision, outcome: 'cancelled',
      evidence: work.invocation ? 'Previous native turn settled before cancellation; no continuation admitted' : noPromptIntent } });
  await journal.flush(api);
}

// A bounded node tick. Native bindings are injected by the local runtime host.
// Persist admission and prompt intent before crossing either external boundary.
export async function tickNode(journal, api, resolveBinding) {
  installInteractionPublicationGuard(journal, resolveBinding, api);
  let connected = true;
  try { await journal.flush(api); await journal.poll(api); }
  catch (error) {
    if (error.status && error.status < 500) throw error;
    connected = false;
  }
  const works = journal.workForTick();
  return withSpan('node.execution_work_loop', { work_count: works.length }, async () => {
    for (const work of works) await withSpan('node.work_tick', { 'execution.id': work.id },
      () => tickExecution(work, journal, api, resolveBinding, connected));
  });
}

async function tickExecution(work, journal, api, resolveBinding, connected) {
  let snapshotScope = work.bindingId;
  try {
    let execution = work.execution;
    if (abandonedWork(work)) return;
    if (execution.localOccurrence) return;
    const deadline = execution.collaboration?.deadline ?? execution.collaborationDeadline;
    const finishedResult = work.staged?.kind === 'result' && work.observation?.state === 'finished' && work.observation.outcome === 'succeeded';
    if (deadline && Date.now() >= Date.parse(deadline) && connected && !execution.cancellationRequested &&
      !['completed', 'cancelled', 'failed', 'rejected', 'in_review'].includes(execution.state) && !finishedResult && !execution.result) {
      const key = `collaboration-timeout:${digest([execution.id, execution.revision])}`;
      journal.queue({ key, action: 'execution.collaboration_timeout', payload: { id: execution.id, expectedRevision: execution.revision } });
      await journal.flush(api);
      const receipt = journal.receipt(key);
      if (receipt?.state === 'recorded') execution = receipt.receipt;
      work = journal.save({ ...work, execution });
    }
    if (execution.monitor && Date.now() >= Date.parse(execution.monitor.endsAt) && !execution.cancellationRequested &&
      !['completed', 'cancelled', 'failed', 'rejected'].includes(execution.state)) {
      if (!work.monitorExpiryCommand) {
        const command = { key: `monitor-end:${execution.id}`, action: 'execution.monitor_end', payload: { id: execution.id, expectedRevision: execution.revision } };
        journal.queue(command);
        work = journal.save({ ...work, monitorExpiryCommand: command.key, monitorExpiredLocally: true });
      }
      if (connected) {
        await journal.flush(api);
        const receipt = journal.receipt(work.monitorExpiryCommand);
        if (receipt?.state === 'recorded') execution = receipt.receipt;
      } else execution = { ...execution, cancellationRequested: true, cancellationReason: 'Local standing-monitor window expired' };
      work = journal.save({ ...work, execution });
    }
    if (execution.monitor && Date.now() < Date.parse(execution.monitor.startsAt)) return;
    if (['waiting_time', 'waiting_children'].includes(execution.state) && connected && work.state === 'settled_waiting' && !execution.cancellationRequested) {
      await checkWaitingExecution(journal, api, execution);
      return;
    }
    const recoveringAdmission = work.state === 'admitting' && work.attempt && journal.receipt(`admit:${work.attempt}`);
    if (recoveringAdmission?.state === 'conflict' && recoveringAdmission.error === 'stale_binding' && !work.invocation && connected) {
      const fresh = await api('GET', `/v1/executions/${encodeURIComponent(execution.id)}`);
      // A definitive backend rejection, followed by an unchanged unadmitted
      // request, proves no native turn exists. Resolve a new receiver next tick.
      // Lost replies and accepted attempts never take this path.
      if (fresh.state === 'requested' && fresh.targetNodeId === journal.nodeId && !fresh.bindingId) journal.transaction(() => {
        const key = `admit:${work.attempt}`;
        if (journal.receipt(key)?.state !== 'conflict') return;
        const superseded = { ...recoveringAdmission, state: 'superseded' };
        journal.db.prepare('UPDATE outbox SET state=?,data=? WHERE key=?').run('superseded', JSON.stringify(superseded), key);
        journal.save({ ...work, execution: fresh, state: 'pending', bindingId: null, nativeConversationId: null, attempt: null, recovery: null });
      });
      return;
    }
    if (recoveringAdmission?.state === 'recorded') {
      execution = execution.revision > recoveringAdmission.receipt.revision ? execution : recoveringAdmission.receipt;
      const answer = execution.answerQuestionId ? (await api('GET', `/v1/questions/${encodeURIComponent(execution.answerQuestionId)}`)).answer : null;
      const children = execution.childContinuationId ? await Promise.all(execution.childExecutionIds.map(id => api('GET', `/v1/executions/${encodeURIComponent(id)}`))) : [];
      work = journal.save({ ...work, execution, answer, children, state: 'admitted', invocation: null, observation: null, interruption: null, staged: null,
        ...(work.interaction ? { interaction: null } : {}) });
    }
    if (['completed', 'cancelled', 'failed', 'rejected', 'in_review'].includes(execution.state) || work.state === 'settled') {
      if (work.state === 'admitted' && !work.invocation && execution.state === 'cancelled' && execution.settlement?.evidence === noPromptIntent)
        journal.save({ ...work, state: 'settled' });
      else if (['completed', 'cancelled', 'failed', 'rejected'].includes(execution.state) &&
        !['settled', 'native_finished', 'settled_waiting', 'terminal_unresolved'].includes(work.state))
        journal.save({ ...work, state: 'terminal_unresolved', terminalProjection: { state: execution.state, revision: execution.revision,
          previousLocalState: work.state, nativeSettlementClaimed: false, promptReplayAllowed: false, at: now() } });
      return;
    }
    // An admitted but uninvoked run can settle without probing its native chat.
    // Keep the reservation until the backend settlement is projected by poll.
    if (work.state === 'admitted' && !work.invocation && execution.cancellationRequested) {
      await settleUnstartedCancellation(journal, api, work, connected);
      return;
    }
    if ((work.state === 'conflict' && work.error === snapshotIncomplete) ||
      (!execution.cancellationRequested && snapshotBackedOff(journal, `execution:${work.id}`, Date.now(), snapshotScope))) return;
    const binding = await resolveBinding(execution.targetAgentId, work.bindingId ? work : undefined);
    if (!binding) return;
    snapshotScope = binding.id;
    if (!execution.cancellationRequested && snapshotBackedOff(journal, `execution:${work.id}`, Date.now(), snapshotScope)) return;
    work = await reconcileInteractiveWork(journal, binding, work);
    if (!work.interaction) work = await reconcileObservationConflict(journal, binding, work);
    const exactConversation = binding.identity?.sessionId ?? binding.conversationId ?? null;
    if (work.nativeConversationId && work.nativeConversationId !== exactConversation) {
      journal.save({ ...work, state: 'conflict', error: 'native_conversation_replaced' }); return;
    }
    if (execution.targetConversationId && execution.targetConversationId !== binding.identity?.sessionId &&
      execution.targetConversationId !== binding.conversationId) {
      journal.save({ ...work, state: 'conflict', error: 'target_conversation_replaced' }); return;
    }
    if (execution.cancellationRequested && (!work.invocation || work.state === 'settled_waiting')) {
      await settleUnstartedCancellation(journal, api, work, connected);
      return;
    }
    const attempt = digest([execution.id, execution.continuationId ?? 'initial',
      ...(binding.receiverGeneration && execution.state === 'requested' ? [binding.id] : [])]);
    const admissionKey = `admit:${attempt}`;
    if (['requested', 'continuation_ready'].includes(execution.state)) {
      if (!connected) return;
      if (journal.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state IN ('pending','conflict')").get().n >= journal.maxPending) return;
      if (work.invocation && work.attempt !== attempt && work.state !== 'settled_waiting') {
        if (work.state === 'conflict') return;
        const observation = binding.observe(await binding.native.snapshot({ sinceMessageId: work.invocation.messageId,
          priorMessageIds: work.invocation.priorMessageIds }), work.invocation);
        journal.save({ ...work, observation, state: observation.state === 'finished' && observation.outcome === 'succeeded' ? 'settled_waiting' :
          observation.state === 'conflict' || observation.state === 'finished' ? 'conflict' : work.state });
        return;
      }
      if (execution.cancellationRequested) return;
      if (work.bindingId && work.bindingId !== binding.id) {
        journal.save({ ...work, state: 'conflict', error: 'binding_replaced' });
        return;
      }
      const snapshot = await binding.native.snapshot();
      if (hasActiveNoticeForBinding(journal, binding.id)) return;
      // A backend-accepted run holds the exclusive reservation even
      // without a prompt. /work/current and reconcileInteractiveWork require
      // one owner. Keep siblings gated until that run settles or is cancelled.
      if (!snapshot.idle || snapshot.inbox?.length || journal.openWorkForBinding(binding.id).some(other =>
        other.id !== work.id && reservesBinding(other))) return;
      const runId = `run_${attempt}`;
      journal.archive(work);
      work = journal.transaction(() => {
        if (!work.bindingId) journal.assertReceiver(binding);
        return journal.save({ ...work, state: 'admitting', bindingId: binding.id, nativeConversationId: exactConversation, attempt });
      });
      journal.queue({ key: admissionKey, action: execution.state === 'requested' ? 'execution.admit' : 'execution.continue',
        payload: { id: execution.id, expectedRevision: execution.revision, runId,
          ...(execution.state === 'requested' ? { bindingId: binding.id } : {}) } });
      await journal.flush(api);
      const receipt = journal.receipt(admissionKey);
      if (receipt?.state !== 'recorded') return;
      execution = receipt.receipt;
      const answer = execution.answerQuestionId ? (await api('GET', `/v1/questions/${encodeURIComponent(execution.answerQuestionId)}`)).answer : null;
      const children = execution.childContinuationId ? await Promise.all(execution.childExecutionIds.map(id => api('GET', `/v1/executions/${encodeURIComponent(id)}`))) : [];
      work = journal.save({ ...work, execution, answer, children, state: 'admitted', invocation: null, observation: null, interruption: null, staged: null,
        ...(work.interaction ? { interaction: null } : {}) });
    }
    if (!['accepted', 'waiting', 'waiting_children', 'waiting_time', 'monitor_review', 'monitor_blocked'].includes(execution.state) || work.state === 'conflict') return;
    if (work.bindingId !== binding.id) return;
    if (!work.invocation) {
      if (!connected || execution.cancellationRequested || execution.state !== 'accepted') return;
      const fresh = await api('GET', `/v1/executions/${encodeURIComponent(execution.id)}`);
      requireValue(fresh.targetNodeId === journal.nodeId && fresh.targetAgentId === execution.targetAgentId &&
        fresh.runId === execution.runId && fresh.bindingId === binding.id, 'execution_identity_changed', 'Backend admission identity changed');
      work = journal.save({ ...work, execution: fresh });
      execution = fresh;
      if (execution.cancellationRequested || execution.state !== 'accepted') return;
      const task = await api('GET', `/v1/tasks/${encodeURIComponent(execution.taskId)}`);
      if (['done', 'cancelled'].includes(task.status)) return;
      const snapshot = await binding.native.snapshot();
      if (!snapshot.idle || snapshot.inbox?.length) return;
      const invocation = { runId: execution.runId, messageId: `msg_${digest([execution.id, execution.runId])}`, priorMessageIds: snapshot.messages.map(message => message.id),
        ...(snapshot.passiveShellIds?.length ? { priorShellIds: snapshot.passiveShellIds } : {}),
        ...(binding.prepareInvocation?.(snapshot) ?? {}),
        ...(binding.interactive && !binding.headlessSetupId && !execution.monitor ? { interactive: true,
          interactiveModelSelection: true, interactiveAgentSelection: true,
          ...(snapshot.agent ? { initialAgent: snapshot.agent } : {}),
          ...(snapshot.model ? { initialModel: snapshot.model } : {}) } : {}),
        prompt: `Relay execution ${execution.id}, run ${execution.runId}.\n${execution.instructions}\n` +
          (work.answer ? `Clarification answer: ${work.answer.body}\n` : '') +
          peerOutcomes(work.children) +
          (execution.monitor ? `Standing monitor through ${execution.monitor.endsAt}. Submit one check result; Relay schedules the next interval.\n` : '') +
          (binding.workerInstructions?.(execution) ?? ''), createdAt: now() };
      work = journal.save({ ...work, state: 'intent', invocation });
      if (abandonedWork(journal.work(work.id))) return;
      try { await binding.native.send(invocation); }
      catch (error) { journal.save({ ...work, state: 'uncertain', error: error.code ?? 'native_delivery_uncertain' }); return; }
      work = journal.save({ ...journal.work(work.id), state: 'observing' });
    }
    if (execution.cancellationRequested && work.invocation && binding.interrupt && !work.interruption && work.state !== 'conflict') {
      // Only explicit owned bindings expose interruption. Persist before request,
      // and never equate an interrupt response with native terminal settlement.
      work = journal.save({ ...work, interruption: { state: 'uncertain', at: now() } });
      try { await binding.interrupt(); }
      catch (error) { journal.save({ ...journal.work(work.id), interruption: { ...work.interruption, error: error.code ?? 'interrupt_uncertain' } }); }
    }
    work = await reconcileInteractiveWork(journal, binding, work);
    const observation = work.interaction ? work.observation : ['native_finished', 'settled_waiting'].includes(work.state) && work.observation?.state === 'finished' ?
      work.observation : binding.observe(await binding.native.snapshot({ sinceMessageId: work.invocation.messageId,
        priorMessageIds: work.invocation.priorMessageIds }), work.invocation);
    if (observation.state !== 'finished') {
      journal.save({ ...journal.work(work.id), observation, state: observation.state === 'conflict' ? 'conflict' : work.state });
      return;
    }
    // Native completion alone is not a submitted result. Persist its evidence and
    // await scoped worker submission/question protocol before backend completion.
    work = journal.save({ ...journal.work(work.id), observation, state: ['waiting', 'waiting_children', 'waiting_time', 'monitor_review', 'monitor_blocked'].includes(execution.state) ? 'settled_waiting' : 'native_finished' });
    if (execution.cancellationRequested || observation.outcome !== 'succeeded') {
      if (work.monitorExpiredLocally && !connected) return;
      journal.queue({ key: `settle:${digest([execution.id, execution.runId])}`, action: 'execution.settle', payload: {
        id: execution.id, expectedRevision: execution.revision, outcome: execution.cancellationRequested ? 'cancelled' : 'failed',
        evidence: `Exact native terminal ${observation.messageId}, outcome ${observation.outcome}`,
      } }, { inputRevision: execution.cancellationRequested ? undefined : work.interaction?.revision });
      return;
    }
    if (execution.state === 'accepted' && execution.collaboration && (!work.staged || work.staged.kind === 'result') && connected) {
      const peers = await peerExecutions(api, execution.id, execution.runId);
      if (peers.length && (!work.staged || peers.some(peer => !childTerminal(peer)))) {
        // A collaborative handover already authorises waiting for its peers.
        // The model need not orchestrate an extra wait call after every handoff.
        const key = `collaboration-wait:${digest([execution.id, execution.runId, peers.map(peer => peer.id)])}`;
        journal.queue({ key, action: 'execution.wait_children', payload: { id: execution.id, expectedRevision: execution.revision,
          childExecutionIds: peers.map(peer => peer.id) } }, { inputRevision: work.interaction?.revision });
        journal.save({ ...work, state: 'settled_waiting', staged: null,
          ...(work.staged ? { provisionalOutcomes: [...(work.provisionalOutcomes ?? []), { ...work.staged, reason: 'peer_results_pending', at: now() }] } : {}) });
        return;
      }
    }
    if (execution.parentExecutionId && execution.state === 'accepted' && !work.staged) {
      journal.queue({ key: `missing-peer-result:${digest([execution.id, execution.runId])}`, action: 'execution.settle', payload: {
        id: execution.id, expectedRevision: execution.revision, outcome: 'failed',
        evidence: `Native peer turn ${observation.messageId} finished successfully without a result or clarification submission`,
      } }, { inputRevision: work.interaction?.revision });
      return;
    }
    if (work.staged && observation.outcome === 'succeeded' && execution.state === 'accepted') {
      if (work.staged.kind === 'result') submitNodeResult(journal, execution.id, work.staged.payload);
      else if (work.staged.kind === 'monitor_result') {
        journal.queue({ key: `monitor-result:${digest([execution.id, execution.runId])}`, action: 'execution.monitor_result', payload: {
          id: execution.id, expectedRevision: execution.revision, ...work.staged.payload,
          evidence: `Native terminal ${observation.messageId}, run ${execution.runId}`,
        } });
        journal.save({ ...work, state: 'settled_waiting' });
      }
      else if (work.staged.kind === 'children') {
        journal.queue({ key: `children-wait:${digest([execution.id, execution.runId, work.staged])}`, action: 'execution.wait_children',
          payload: { id: execution.id, expectedRevision: execution.revision, childExecutionIds: work.staged.payload.childExecutionIds } }, { inputRevision: work.interaction?.revision });
        journal.save({ ...work, state: 'settled_waiting' });
      } else if (work.staged.kind === 'delay') {
        journal.queue({ key: `delay:${digest([execution.id, execution.runId, work.staged])}`, action: 'execution.delay',
          payload: { id: execution.id, expectedRevision: execution.revision, until: work.staged.payload.until, reason: work.staged.payload.reason } }, { inputRevision: work.interaction?.revision });
        journal.save({ ...work, state: 'settled_waiting' });
      } else {
        journal.queue({ key: `question:${digest([execution.id, execution.runId, work.staged])}`, action: 'question.ask', payload: {
          id: `question_${digest([execution.id, execution.runId, work.staged.key])}`, executionId: execution.id,
          expectedRevision: execution.revision, prompt: work.staged.payload.prompt, blocking: true,
          humanRequired: work.staged.payload.humanRequired ?? false,
        } }, { inputRevision: work.interaction?.revision });
        journal.save({ ...work, state: 'settled_waiting' });
      }
    }
  } catch (error) {
    if (error.code === snapshotIncomplete) {
      const current = journal.work(work.id);
      if (abandonedWork(current)) return;
      if (work.invocation) saveIncompleteSnapshot(journal, work);
      else {
        // Backoff only defers the native probe. A pending request has no
        // reservation; an admitted, accepted run holds exclusive ownership
        // of its binding until settlement, even before its first prompt.
        deferSnapshot(journal, `execution:${work.id}`, Date.now(), snapshotScope);
      }
      return;
    }
    if (!['native_identity_mismatch', 'native_project_identity_changed', 'receiver_replaced'].includes(error.code)) throw error;
    // A missing historical chat blocks that attempt, not every other agent on
    // the node. Keep its invocation and uncertainty evidence intact.
    journal.save({ ...journal.work(work.id), recovery: { state: 'blocked', reason: error.code ?? 'native_or_backend_unavailable', at: now() } });
  }
}

export function submitNodeResult(journal, executionId, result) {
  const work = journal.work(executionId);
  requireValue(work?.state === 'native_finished' && work.observation?.outcome === 'succeeded',
    'native_unsettled', 'Successful exact native settlement required before result publication');
  const e = work.execution;
  journal.queue({ key: `submit:${digest([e.id, e.runId, result, ...(work.interaction ? [work.interaction.revision] : [])])}`, action: 'execution.submit', payload: {
    id: e.id, expectedRevision: e.revision, candidate: result.candidate, summary: result.summary,
    evidence: `Native terminal ${work.observation.messageId}, run ${e.runId}`,
  } }, { inputRevision: work.interaction?.revision });
}
