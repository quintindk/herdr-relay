import { digest, now } from './protocol.mjs';
import { installLocalSchedule, tickLocalSchedules } from './node-schedules.mjs';
import { reconcileObservationConflict } from './native-observation-recovery.mjs';
import { abandonedWork, hasActiveNoticeForBinding, hasBackendExecution, reservesBinding } from './node-journal.mjs';
import { deferSnapshot, saveIncompleteSnapshot, snapshotBackedOff, snapshotIncomplete } from './native-snapshot-recovery.mjs';
import { checkWaitingExecution, peerOutcomes } from './node-execution.mjs';
import { childTerminal, peerExecutions, scheduledWaitAvailable } from './collaboration.mjs';

export const DEFAULT_OCCURRENCE_CONFLICT_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_OCCURRENCE_OBSERVATION_TIMEOUT_MS = 60_000;
const terminalExecutions = new Set(['completed', 'cancelled', 'failed', 'rejected']);

export function reconcileScheduleDefinitions(journal, clock = Date.now()) {
  for (const row of journal.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'schedule-pending:%'").all()) {
    const schedule = JSON.parse(row.value);
    journal.transaction(() => {
      installLocalSchedule(journal, { ...schedule.definition, id: schedule.id, revision: schedule.revision }, clock);
      if (schedule.cancelled) {
        const local = JSON.parse(journal.db.prepare('SELECT data FROM schedules WHERE id=?').get(schedule.id).data);
        journal.db.prepare('UPDATE schedules SET data=? WHERE id=?').run(JSON.stringify({ ...local, state: 'cancelled' }), schedule.id);
        for (const occurrenceRow of journal.db.prepare("SELECT id,data FROM occurrences WHERE schedule_id=? AND state='pending'").all(schedule.id)) {
          const work = journal.work(occurrenceRow.id);
          if (work?.invocation || (work && reservesBinding(work))) continue;
          journal.db.prepare('UPDATE occurrences SET state=?,data=? WHERE id=?').run('cancelled',
            JSON.stringify({ ...JSON.parse(occurrenceRow.data), state: 'cancelled' }), occurrenceRow.id);
        }
      }
      journal.queue({ key: `schedule-ack:${schedule.id}:${schedule.revision}`, action: 'schedule.acknowledge',
        payload: { id: schedule.id, expectedRevision: schedule.revision } });
      journal.db.prepare('DELETE FROM settings WHERE key=?').run(row.key);
    });
  }
  for (const row of journal.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'schedule-transfer:%'").all()) {
    const schedule = JSON.parse(row.value);
    journal.transaction(() => {
      // Fence future ticks first. Already admitted occurrence evidence survives.
      const local = journal.db.prepare('SELECT data FROM schedules WHERE id=?').get(schedule.id);
      if (local) {
        const value = { ...JSON.parse(local.data), state: 'transferring' };
        journal.db.prepare('UPDATE schedules SET data=? WHERE id=?').run(JSON.stringify(value), schedule.id);
      }
      const outstanding = journal.db.prepare("SELECT 1 FROM occurrences WHERE schedule_id=? AND state IN ('pending','admitted','uncertain','waiting_question','waiting_continuation') LIMIT 1").get(schedule.id);
      if (!outstanding) {
        journal.queue({ key: `transfer-fenced:${schedule.id}:${schedule.revision}`, action: 'schedule.transfer_fenced',
          payload: { id: schedule.id, expectedRevision: schedule.revision } });
        journal.db.prepare('DELETE FROM settings WHERE key=?').run(row.key);
      }
    });
  }
}

async function reconcileRefusedFailures(journal, api) {
  for (const row of journal.db.prepare("SELECT data FROM outbox WHERE state='conflict'").all()) {
    const item = JSON.parse(row.data);
    if (item.error !== 'occurrence_ineligible' || item.command?.action !== 'schedule.fail') continue;
    const id = item.command.payload?.id;
    const work = id ? journal.work(id) : null;
    if (!work || abandonedWork(work) || !hasBackendExecution(work.execution)) continue;
    let execution = work.execution;
    if (api) {
      try { execution = await api('GET', `/v1/executions/${encodeURIComponent(id)}`); }
      catch { continue; }
    }
    if (execution?.id !== id || execution.runId !== work.execution.runId) continue;
    const cancel = execution.state === 'accepted' && execution.cancellationRequested;
    if (!cancel && !terminalExecutions.has(execution.state)) continue;
    journal.transaction(() => {
      const current = journal.receipt(item.command.key);
      const currentWork = journal.work(id);
      if (current?.state !== 'conflict' || current.error !== 'occurrence_ineligible' || !currentWork || abandonedWork(currentWork) ||
        currentWork.execution.runId !== execution.runId || currentWork.execution.revision > execution.revision) return;
      journal.db.prepare('UPDATE outbox SET state=?,data=? WHERE key=?').run('superseded', JSON.stringify({ ...current,
        state: 'superseded', outcome: 'refused', applied: false, effectsUncertain: false,
        reconciliation: cancel ? 'cancelled_before_failure_publication' : 'already_terminal_before_failure_publication',
      }), item.command.key);
      const occRow = journal.db.prepare('SELECT data FROM occurrences WHERE id=?').get(id);
      if (occRow) {
        const occ = JSON.parse(occRow.data);
        const state = cancel || execution.state === 'cancelled' ? 'cancelled' : execution.state === 'completed' ? 'completed' : 'failed';
        journal.db.prepare('UPDATE occurrences SET state=?,data=? WHERE id=?').run(state, JSON.stringify({ ...occ, state }), id);
      }
      journal.save({ ...currentWork, execution, state: 'settled', ...(cancel ? { error: 'cancelled' } : {}) });
      if (cancel) journal.queue({ key: `settle:${digest([execution.id, execution.runId])}`, action: 'execution.settle', payload: {
        id: execution.id, expectedRevision: execution.revision, outcome: 'cancelled',
        evidence: `Scheduled occurrence cancelled before failure publication, run ${execution.runId}`,
      } });
    });
  }
}

// Local schedules can run offline. Materialised executions use the optional
// backend client to admit, continue and reconcile their work.
export async function tickAutomation(journal, resolveBinding, clock = Date.now(), api, {
  conflictTimeoutMs = DEFAULT_OCCURRENCE_CONFLICT_TIMEOUT_MS,
  observationTimeoutMs = DEFAULT_OCCURRENCE_OBSERVATION_TIMEOUT_MS,
} = {}) {
  reconcileScheduleDefinitions(journal, clock);
  tickLocalSchedules(journal, clock);
  await reconcileRefusedFailures(journal, api);
  for (const row of journal.db.prepare("SELECT data FROM occurrences WHERE state IN ('pending','admitted','uncertain','waiting_question','waiting_continuation') ORDER BY id").all()) {
    let snapshotScope;
    try {
    let occurrence = JSON.parse(row.data);
    let work = journal.work(occurrence.id);
    snapshotScope = work?.bindingId;
    if (abandonedWork(work)) continue;
    if (occurrence.definition.intent === 'reminder') {
      journal.transaction(() => {
        const notification = { id: occurrence.id, scheduleId: occurrence.scheduleId, intendedAt: occurrence.intendedAt,
          message: occurrence.definition.instructions, state: 'pending', kind: 'human_reminder' };
        journal.db.prepare('INSERT OR IGNORE INTO local_notifications VALUES (?,?)').run(notification.id, JSON.stringify(notification));
        journal.queue({ key: `reminder:${occurrence.id}`, action: 'schedule.remind', payload: { id: occurrence.id,
          scheduleId: occurrence.scheduleId, definitionRevision: occurrence.definition.revision,
          intendedAt: occurrence.intendedAt, message: occurrence.definition.instructions } });
        journal.db.prepare('UPDATE occurrences SET state=?,data=? WHERE id=?').run('completed', JSON.stringify({ ...occurrence, state: 'completed', notificationId: notification.id }), occurrence.id);
      });
      continue;
    }
    const saveOccurrence = (state, extra = {}) => journal.transaction(() => {
      const current = journal.db.prepare('SELECT data FROM occurrences WHERE id=?').get(occurrence.id);
      if (current && JSON.parse(current.data).state === 'administratively_abandoned') { occurrence = JSON.parse(current.data); return; }
      occurrence = { ...occurrence, ...extra, state };
      journal.db.prepare('UPDATE occurrences SET state=?,data=? WHERE id=?').run(state, JSON.stringify(occurrence), occurrence.id);
    });
    const recoveredAdmission = () => {
      if (occurrence.admission?.reason !== snapshotIncomplete) return {};
      const { reason, ...admission } = occurrence.admission;
      return { admission: { ...admission, state: 'admitted' } };
    };
    if (!work) {
      if (occurrence.definition.expiresAt && clock >= Date.parse(occurrence.definition.expiresAt)) {
        saveOccurrence('expired', { reason: 'Admission deadline elapsed before native intent' }); continue;
      }
      const local = journal.db.prepare('SELECT data FROM schedules WHERE id=?').get(occurrence.scheduleId);
      if (!local || JSON.parse(local.data).state === 'paused') continue;
      if (['cancelled', 'transferring', 'transferred', 'expired'].includes(JSON.parse(local.data).state)) {
        saveOccurrence('cancelled', { reason: 'Installed schedule no longer admits pending work' }); continue;
      }
    }
    const settleCancellation = observation => journal.transaction(() => {
      if (work.execution.state !== 'cancelled') journal.queue({
        key: `schedule-cancel:${digest([work.id, work.execution.revision])}`, action: 'execution.settle', payload: {
          id: work.id, expectedRevision: work.execution.revision, outcome: 'cancelled',
          evidence: observation ? `Exact native terminal ${observation.messageId}, run ${work.execution.runId}` :
            'No native prompt intent exists for scheduled continuation',
        },
      });
      journal.save({ ...work, observation, state: 'settled' });
      saveOccurrence('cancelled', { observation, cancellationPublicationPending: work.execution.state !== 'cancelled' });
    });
    const settleFailedOccurrence = (reason, { observation, failure, evidence }) => journal.transaction(() => {
      journal.queue({ key: `occurrence-failed:${occurrence.id}:${work.execution.runId}`, action: 'schedule.fail', payload: {
        id: occurrence.id, scheduleId: occurrence.scheduleId, definitionRevision: occurrence.definition.revision,
        intendedAt: occurrence.intendedAt, reason, ...(failure ? { failure } : {}), evidence,
      } });
      saveOccurrence('failed', { observation, reason });
      journal.archive({ ...work, observation });
      journal.save({ ...work, observation, state: 'settled', error: reason,
        ...(!hasBackendExecution(work.execution) && { execution: { ...work.execution, state: 'failed' } }) });
    });
    const settleTimedOutOccurrence = async (kind, code, observation, message) => {
      const { id, runId } = work.execution;
      let fresh;
      if (api && hasBackendExecution(work.execution)) {
        try { fresh = await api('GET', `/v1/executions/${encodeURIComponent(id)}`); }
        catch { /* Use the last projected execution if the backend is unavailable. */ }
      }
      journal.transaction(() => {
        work = journal.work(work.id);
        if (!work || abandonedWork(work) || work.execution.runId !== runId) return;
        if (fresh?.id === id && fresh.runId === runId && fresh.revision >= (work.execution.revision ?? 0)) {
          work = { ...work, execution: fresh };
        }
        const { execution } = work;
        const terminal = terminalExecutions.has(execution.state);
        const cancel = !terminal && execution.cancellationRequested && hasBackendExecution(execution);
        if (terminal || cancel) {
          if (cancel) journal.queue({ key: `settle:${digest([execution.id, execution.runId])}`, action: 'execution.settle', payload: {
            id: execution.id, expectedRevision: execution.revision, outcome: 'cancelled',
            evidence: `Scheduled occurrence ${kind} (${code}) timed out after cancellation request, run ${execution.runId}`,
          } });
          const state = cancel || execution.state === 'cancelled' ? 'cancelled' : execution.state === 'completed' ? 'completed' : 'failed';
          saveOccurrence(state, { observation, ...(cancel ? { cancellationPublicationPending: true } : {}) });
          journal.archive({ ...work, observation });
          journal.save({ ...work, observation, state: 'settled' });
          return;
        }
        settleFailedOccurrence(code, { observation, failure: { stage: 'native', code, message },
          evidence: `Scheduled occurrence ${kind} (${code}) timed out, run ${execution.runId}` });
      });
    };
    const observationTimedOut = (snapshot, observation) => {
      const startedAt = Date.parse(work.invocation?.createdAt ?? '');
      return observation.state === 'uncertain' && snapshot?.idle && !snapshot.inbox?.length &&
        Number.isFinite(startedAt) && clock - startedAt >= observationTimeoutMs;
    };
    const settleObservationTimeout = observation => settleTimedOutOccurrence('observation', 'native_observation_timeout', observation,
      'Scheduled occurrence was not observed before timeout while idle.');
    const saveConflict = extra => journal.save({ ...work, ...extra, state: 'conflict',
      conflictAt: work.conflictAt ?? new Date(clock).toISOString() });
    if (work?.state === 'conflict') {
      const anchorMs = Date.parse(work.conflictAt ?? work.invocation?.createdAt ?? occurrence.intendedAt ?? '');
      if (Number.isFinite(anchorMs) && clock - anchorMs >= conflictTimeoutMs) {
        const rawCode = work.observation?.reason ?? work.error ?? 'occurrence_conflict_timeout';
        const code = /^[a-z][a-z0-9_]{0,95}$/.test(rawCode) ? rawCode : 'occurrence_conflict_timeout';
        await settleTimedOutOccurrence('conflict', code, work.observation, 'Scheduled occurrence conflicted and timed out without settling.');
        continue;
      }
    }
    // An owner can withdraw a scheduled execution without claiming its native
    // turn ended. Keep the last observation and do not publish a second outcome.
    if (work?.execution.state === 'cancelled') {
      settleCancellation(work.observation ?? null); continue;
    }
    if (work?.execution.cancellationRequested && !work.invocation) {
      settleCancellation(work.observation?.state === 'finished' ? work.observation : null); continue;
    }
    if (occurrence.state === 'waiting_continuation' && work?.execution.state === 'failed') {
      journal.archive(work);
      journal.save({ ...work, state: 'settled' });
      saveOccurrence('failed', { reason: work.execution.failure?.reason, evidence: work.execution.failure?.evidence });
      continue;
    }
    if (occurrence.state === 'waiting_continuation' && ['waiting_children', 'waiting_time'].includes(work?.execution.state) && !work.execution.cancellationRequested) {
      if (api) await checkWaitingExecution(journal, api, work.execution, clock);
      continue;
    }
    const snapshotKey = `occurrence:${occurrence.id}`;
    const backedOff = () => snapshotBackedOff(journal, snapshotKey, clock, snapshotScope);
    // Snapshot backoff suppresses native reads, never the conflict deadline.
    const skipBinding = (work?.state === 'conflict' || !work?.execution.cancellationRequested) && backedOff();
    const binding = skipBinding ? null : work ? await resolveBinding(work.execution.targetAgentId, work) :
      occurrence.definition.targetFolder ? await resolveBinding.folder?.(occurrence.definition.targetFolder) :
        await resolveBinding(occurrence.definition.targetAgentId);
    if (binding) snapshotScope = binding.id;
    const exactConversation = binding?.identity?.sessionId ?? binding?.conversationId ?? null;
    let recoveredObservation;
    if (work?.state === 'conflict') {
      if (binding && !backedOff()) {
        try {
          if (work.error === snapshotIncomplete && work.invocation && work.bindingId === binding.id &&
            work.nativeConversationId === exactConversation) {
            const snapshot = await binding.native.snapshot({ sinceMessageId: work.invocation.messageId,
              priorMessageIds: work.invocation.priorMessageIds });
            const observation = binding.observe(snapshot, work.invocation);
            work = journal.work(work.id);
            if (abandonedWork(work)) continue;
            if (['observed', 'finished'].includes(observation.state)) {
              recoveredObservation = observation;
              work = journal.save({ ...work, state: 'observing', observation, error: null });
            }
          } else {
            work = await reconcileObservationConflict(journal, binding, work);
          }
        } catch (error) {
          if (error.code !== snapshotIncomplete) throw error;
          deferSnapshot(journal, snapshotKey, clock, snapshotScope);
        }
      }
      if (abandonedWork(work) || work.state === 'conflict') continue;
    }
    if (skipBinding) continue;
    if (!binding) {
      if (!work) saveOccurrence('pending', { admission: { state: 'deferred', reason: 'target_unavailable_or_ambiguous' } });
      continue;
    }
    if (!work?.execution.cancellationRequested && backedOff()) continue;
    if (!work && occurrence.definition.targetConversationId && occurrence.definition.targetConversationId !== exactConversation) {
      saveOccurrence('pending', { admission: { state: 'blocked', reason: 'target_conversation_replaced' } }); continue;
    }
    if (work?.bindingId && work.bindingId !== binding.id) {
      saveConflict({ error: 'binding_replaced' }); continue;
    }
    if (work?.nativeConversationId && work.nativeConversationId !== exactConversation) {
      saveConflict({ error: 'native_conversation_replaced' }); continue;
    }
    const capacityAvailable = () => !hasActiveNoticeForBinding(journal, binding.id) &&
      !journal.openWorkForBinding(binding.id).some(other => other.id !== work?.id && reservesBinding(other));
    if (work?.execution.cancellationRequested) {
      // A backend cancellation request is not native settlement. Reuse durable
      // terminal evidence or observe the exact invocation before releasing work.
      let observation = work.observation?.state === 'finished' ? work.observation : null;
      if (!observation && work.invocation) {
        if (binding.interrupt && !work.interruption && work.state !== 'conflict') {
          work = journal.save({ ...work, interruption: { state: 'uncertain', at: now() } });
          try { await binding.interrupt(); }
          catch (error) { work = journal.save({ ...work, interruption: { ...work.interruption, error: error.code ?? 'interrupt_uncertain' } }); }
        }
        const snapshot = await binding.native.snapshot({ sinceMessageId: work.invocation.messageId,
          priorMessageIds: work.invocation.priorMessageIds });
        observation = binding.observe(snapshot, work.invocation);
        work = journal.work(work.id);
        if (abandonedWork(work)) continue;
        if (observationTimedOut(snapshot, observation)) { await settleObservationTimeout(observation); continue; }
        work = observation.state === 'conflict' ? saveConflict({ observation }) : journal.save({ ...work, observation });
        if (observation.state !== 'finished') continue;
      }
      settleCancellation(observation);
      continue;
    }
    if (['waiting_question', 'waiting_continuation'].includes(occurrence.state)) {
      if (!api || work.execution.cancellationRequested) continue;
      let execution = work.execution;
      let receipt = work.continuationCommandKey && journal.receipt(work.continuationCommandKey);
      if (!receipt) {
        if (execution.state !== 'continuation_ready' || !capacityAvailable()) continue;
        const command = { key: `schedule-continue:${execution.id}:${execution.continuationId}`, action: 'execution.continue',
          payload: { id: execution.id, expectedRevision: execution.revision, runId: `run_${digest([execution.id, execution.continuationId])}` } };
        journal.queue(command);
        work = journal.save({ ...work, continuationCommandKey: command.key });
        try { await journal.flush(api); } catch { continue; }
        receipt = journal.receipt(command.key);
      }
      if (receipt?.state === 'pending') {
        try { await journal.flush(api); } catch { continue; }
        receipt = journal.receipt(work.continuationCommandKey);
      }
      if (receipt?.state !== 'recorded') continue;
      execution = receipt.receipt;
      const answer = execution.answerQuestionId === execution.continuationId ?
        (await api('GET', `/v1/questions/${encodeURIComponent(execution.answerQuestionId)}`)).answer : null;
      const children = execution.childContinuationId === execution.continuationId && execution.childExecutionIds?.length ?
        await Promise.all(execution.childExecutionIds.map(id => api('GET', `/v1/executions/${encodeURIComponent(id)}`))) : [];
      journal.archive(work);
      work = journal.save({ ...work, execution, answer, children, invocation: null, observation: null, interruption: null,
        staged: null, state: 'pending', continuationCommandKey: null, conflictAt: null });
      recoveredObservation = undefined;
      saveOccurrence('pending');
    }
    if (binding.headlessSetupId && (!work || work.admissionCommandKey && !work.invocation)) {
      if (!api) { saveOccurrence(occurrence.state, { admission: { state: 'waiting_backend', reason: 'Fresh backend headless admission is required' } }); continue; }
      if (!work) {
        if (!capacityAvailable()) continue;
        let info;
        try { info = await api('GET', '/v1/info'); }
        catch { saveOccurrence('pending', { admission: { state: 'waiting_backend', reason: 'Backend unavailable before headless admission' } }); continue; }
        if (!info.features?.scheduledHeadlessAdmission) {
          saveOccurrence('pending', { admission: { state: 'blocked', reason: 'Backend upgrade required for headless cron admission' } }); continue;
        }
        if (info.features.headlessContractRevisions) {
          const { setup } = await api('GET', `/v1/headless_setups/${binding.headlessSetupId}/authority`);
          if (setup.connectionRebind) {
            if (setup.state !== 'ready') {
              saveOccurrence('pending', { admission: { state: 'deferred', reason: 'connection_readiness_pending' } }); continue;
            }
            if (Date.parse(occurrence.intendedAt) <= Date.parse(setup.connectionRebind.readyAt)) {
              saveOccurrence('skipped', { admission: { state: 'skipped', reason: 'connection_rebind_no_backfill' } }); continue;
            }
          }
          if (setup.contract && setup.appliedContractRevision !== setup.contract.revision) {
            saveOccurrence('pending', { admission: { state: 'deferred', reason: 'contract_activation_pending' } }); continue;
          }
        }
        const command = { key: `schedule-admit:${occurrence.id}`, action: 'schedule.admit', payload: {
          id: occurrence.id, scheduleId: occurrence.scheduleId, definitionRevision: occurrence.definition.revision, intendedAt: occurrence.intendedAt,
          targetAgentId: occurrence.definition.targetAgentId, bindingId: binding.id, conversationId: exactConversation, runId: `run_${digest(occurrence.id)}`,
        } };
        journal.transaction(() => {
          journal.assertReceiver(binding);
          journal.queue(command);
          work = journal.save({ id: occurrence.id, bindingId: binding.id, nativeConversationId: exactConversation,
            state: 'admitting', admissionCommandKey: command.key, execution: { id: occurrence.id, targetAgentId: occurrence.definition.targetAgentId,
              targetNodeId: journal.nodeId, localOccurrence: true, state: 'requested', runId: command.payload.runId } });
          saveOccurrence('admitted', { bindingId: binding.id, admission: { state: 'pending' } });
        });
      }
      try { await journal.flush(api); } catch {}
      const receipt = journal.receipt(work.admissionCommandKey);
      if (receipt?.state === 'conflict') {
        // This is a definitive transaction refusal before any prompt intent.
        // Preserve the refusal, but do not turn it into a maintenance blocker.
        journal.transaction(() => {
          journal.db.prepare('UPDATE outbox SET state=?,data=? WHERE key=?').run('superseded', JSON.stringify({ ...receipt,
            state: 'superseded', outcome: 'refused', applied: false }), work.admissionCommandKey);
          journal.save({ ...work, state: 'settled', error: receipt.error, execution: { ...work.execution, state: 'failed' } });
          saveOccurrence('failed', { admission: { state: 'refused', reason: receipt.error } });
          journal.queue({ key: `occurrence-admission-failed:${occurrence.id}`, action: 'schedule.fail', payload: {
            id: occurrence.id, scheduleId: occurrence.scheduleId, definitionRevision: occurrence.definition.revision,
            intendedAt: occurrence.intendedAt, reason: 'headless_admission_refused', evidence: 'Backend refused headless admission before native prompt intent.',
            failure: { stage: 'admission', code: 'headless_admission_refused', message: 'Headless run was not admitted. Inspect the retained admission refusal.' },
          } });
        });
        continue;
      }
      if (receipt?.state !== 'recorded') {
        saveOccurrence('admitted', { admission: { state: 'waiting_backend', reason: 'Headless admission awaits its original receipt' } }); continue;
      }
      work = journal.save({ ...work, execution: receipt.receipt, state: 'pending', invocation: null, admissionCommandKey: null, admittedKey: receipt.command.key });
      saveOccurrence('admitted', { admission: { state: 'recorded' } });
    }
    if (work && !work.invocation) {
      // Continuation has a fresh run identity but retains its pinned binding.
      if (work.bindingId !== binding.id) continue;
      if (!api) continue;
      const fresh = await api('GET', `/v1/executions/${encodeURIComponent(work.id)}`);
      if (fresh.runId !== work.execution.runId || fresh.bindingId !== binding.id || fresh.targetNodeId !== journal.nodeId ||
        fresh.targetAgentId !== work.execution.targetAgentId) {
        saveConflict({ error: 'execution_identity_changed' }); continue;
      }
      work = journal.save({ ...work, execution: fresh });
      if (fresh.state !== 'accepted' || fresh.cancellationRequested) continue;
      if (binding.headlessSetupId) {
        try { await api('POST', '/v1/headless/read', { operation: 'permissions', executionId: work.id, runId: fresh.runId }); }
        catch (error) {
          if (!error.status || error.status >= 500 || [401, 408, 429].includes(error.status)) {
            saveOccurrence('admitted', { admission: { state: 'waiting_backend', reason: 'Fresh headless authority is unavailable before prompt intent' } }); continue;
          }
          journal.transaction(() => {
            const failure = { stage: 'admission', code: 'headless_authority_refused', message: 'Current grant or execution authority refused this run before native prompt intent.' };
            journal.save({ ...work, state: 'settled', error: failure.code });
            saveOccurrence('failed', { failure });
            journal.queue({ key: `occurrence-authority-failed:${work.id}`, action: 'schedule.fail', payload: {
              id: work.id, scheduleId: occurrence.scheduleId, definitionRevision: occurrence.definition.revision,
              intendedAt: occurrence.intendedAt, reason: failure.code, failure, evidence: 'Fresh headless authority refused before any native prompt intent.' } });
          });
          continue;
        }
      }
      if (!capacityAvailable()) continue;
      const snapshot = await binding.native.snapshot();
      if (!snapshot.idle || snapshot.inbox?.length) continue;
      const invocation = { runId: work.execution.runId, messageId: `msg_${digest([occurrence.id, work.execution.runId])}`, priorMessageIds: snapshot.messages.map(message => message.id),
        ...(snapshot.passiveShellIds?.length ? { priorShellIds: snapshot.passiveShellIds } : {}),
        ...(binding.prepareInvocation?.(snapshot) ?? {}), createdAt: now(), prompt:
          `Relay ${fresh.continuationId ? 'scheduled continuation' : 'local occurrence'} ${occurrence.id}, run ${fresh.runId}.\n` +
          `${occurrence.definition.instructions}\n${work.answer ? `Answer: ${work.answer.body}\n` : ''}` + peerOutcomes(work.children) +
          (fresh.timeContinuationId && fresh.timeContinuationId === fresh.continuationId ? `Delayed continuation: ${fresh.delayReason}\n` : '') +
          (binding.workerInstructions?.({ ...fresh, allowDelegation: fresh.allowDelegation || fresh.headlessScheduled }) ?? '') };
      work = journal.save({ ...work, invocation, state: 'intent' }); saveOccurrence('admitted', recoveredAdmission());
      if (abandonedWork(journal.work(work.id))) continue;
      try { await binding.native.send(invocation); }
      catch (error) { journal.save({ ...journal.work(work.id), state: 'uncertain', error: error.code ?? 'native_delivery_uncertain' }); saveOccurrence('uncertain'); continue; }
    }
    if (!work) {
      if (journal.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state IN ('pending','conflict')").get().n >= journal.maxPending) continue;
      if (!capacityAvailable()) continue;
      const snapshot = await binding.native.snapshot();
      if (!snapshot.idle || snapshot.inbox?.length) continue;
      const execution = { id: occurrence.id, runId: `run_${digest(occurrence.id)}`, targetAgentId: occurrence.definition.targetFolder ? binding.agentId : occurrence.definition.targetAgentId,
        targetNodeId: journal.nodeId, state: 'accepted', instructions: occurrence.definition.instructions, localOccurrence: true,
        cancellationRequested: false };
      const invocation = { runId: execution.runId, messageId: `msg_${digest(occurrence.id)}`, priorMessageIds: snapshot.messages.map(message => message.id),
        ...(snapshot.passiveShellIds?.length ? { priorShellIds: snapshot.passiveShellIds } : {}),
        ...(binding.prepareInvocation?.(snapshot) ?? {}),
        prompt: `Relay local occurrence ${occurrence.id}.\n${execution.instructions}\n${binding.workerInstructions?.(execution) ?? ''}`, createdAt: now() };
      journal.transaction(() => {
        journal.assertReceiver(binding);
        work = journal.save({ id: occurrence.id, bindingId: binding.id, nativeConversationId: exactConversation, execution, invocation, state: 'intent' });
        saveOccurrence('admitted', { bindingId: binding.id, ...recoveredAdmission() });
      });
      if (abandonedWork(journal.work(work.id))) continue;
      try { await binding.native.send(invocation); }
      catch (error) {
        journal.save({ ...journal.work(work.id), state: 'uncertain', error: error.code ?? 'native_delivery_uncertain' });
        saveOccurrence('uncertain'); continue;
      }
      work = journal.save({ ...journal.work(work.id), state: 'observing' });
    }
    const snapshot = recoveredObservation ? null : await binding.native.snapshot({ sinceMessageId: work.invocation.messageId,
      priorMessageIds: work.invocation.priorMessageIds });
    const observation = recoveredObservation ?? binding.observe(snapshot, work.invocation);
    work = journal.work(work.id);
    if (abandonedWork(work)) continue;
    if (observation.state === 'conflict') { saveConflict({ observation }); continue; }
    if (observationTimedOut(snapshot, observation)) { await settleObservationTimeout(observation); continue; }
    if (observation.state !== 'finished') continue;
    journal.save({ ...work, observation, state: 'native_finished' });
    // Only synthetic executions can change state before a backend event is
    // consumed. A queued result or failure does not release an accepted run.
    const backendExecution = hasBackendExecution(work.execution);
    const fail = reason => settleFailedOccurrence(reason, { observation, failure: observation.failure,
      evidence: `Native terminal ${observation.messageId}, run ${work.execution.runId}, outcome ${observation.outcome}` });
    if (observation.outcome !== 'succeeded') { fail(`native_${observation.outcome}`); continue; }
    let childIds = work.staged?.kind === 'children' ? work.staged.payload.childExecutionIds : null;
    if (api && work.execution.headlessScheduled && work.staged?.kind === 'result') {
      const peers = await peerExecutions(api, work.id);
      if (peers.some(child => !childTerminal(child))) childIds = peers.map(child => child.id);
    }
    if (childIds || work.staged?.kind === 'delay') {
      if (!scheduledWaitAvailable(work.execution)) { fail('scheduled_wait_limit'); continue; }
      journal.transaction(() => {
        const { id, revision, runId } = work.execution;
        journal.queue({ key: `schedule-wait:${digest([id, runId, work.staged, childIds])}`,
          action: childIds ? 'execution.wait_children' : 'execution.delay', payload: {
            id, expectedRevision: revision, ...(childIds ? { childExecutionIds: childIds } : work.staged.payload),
          } });
        journal.save({ ...work, observation, state: 'settled_waiting' });
        saveOccurrence('waiting_continuation');
      });
      continue;
    }
    if (work.staged?.kind === 'question') {
      journal.transaction(() => {
        journal.queue({ key: `schedule-question:${digest([occurrence.id, work.execution.runId, work.staged.key])}`, action: 'schedule.ask', payload: {
          id: `question_${digest([occurrence.id, work.execution.runId, work.staged.key])}`, occurrenceId: occurrence.id,
          scheduleId: occurrence.scheduleId, definitionRevision: occurrence.definition.revision, intendedAt: occurrence.intendedAt,
          bindingId: binding.id, runId: work.execution.runId, targetAgentId: work.execution.targetAgentId,
          prompt: work.staged.payload.prompt, humanRequired: work.staged.payload.humanRequired ?? true,
        } });
        journal.save({ ...work, observation, state: 'settled_waiting',
          ...(!backendExecution && { execution: { ...work.execution, state: 'waiting' } }) });
        saveOccurrence('waiting_question');
      });
      continue;
    }
    if (work.staged?.kind !== 'result') { fail('missing_worker_submission'); continue; }
    journal.transaction(() => {
      journal.queue({ key: `occurrence-publish:${occurrence.id}`, action: 'schedule.publish', payload: {
        id: occurrence.id, scheduleId: occurrence.scheduleId, definitionRevision: occurrence.definition.revision,
        intendedAt: occurrence.intendedAt, ...work.staged.payload,
        evidence: `Native terminal ${observation.messageId}, run ${work.execution.runId}`,
      } });
      saveOccurrence('completed', { observation, result: work.staged.payload });
      journal.archive({ ...work, observation });
      // Locally admitted occurrences have no backend execution to settle and
      // must be able to run again offline. Materialised work keeps its backend
      // state until the result publication is projected.
      journal.save({ ...journal.work(work.id), observation, state: 'settled',
        ...(!backendExecution && { execution: { ...work.execution, state: 'completed' } }) });
    });
    } catch (error) {
      if (error.code === snapshotIncomplete) {
        const { id } = JSON.parse(row.data);
        journal.transaction(() => {
          const occurrence = JSON.parse(journal.db.prepare('SELECT data FROM occurrences WHERE id=?').get(id).data);
          const work = journal.work(id);
          if (occurrence.state === 'administratively_abandoned' || abandonedWork(work)) return;
          deferSnapshot(journal, `occurrence:${id}`, clock, snapshotScope);
          if (work?.invocation) saveIncompleteSnapshot(journal, work, clock);
          else {
            journal.db.prepare('UPDATE occurrences SET data=? WHERE id=?').run(JSON.stringify({ ...occurrence,
              admission: { ...occurrence.admission, state: 'blocked', reason: snapshotIncomplete } }), id);
          }
        });
        continue;
      }
      if (!['native_identity_mismatch', 'receiver_replaced'].includes(error.code)) throw error;
      const occurrence = JSON.parse(journal.db.prepare('SELECT data FROM occurrences WHERE id=?').get(JSON.parse(row.data).id).data);
      journal.db.prepare('UPDATE occurrences SET data=? WHERE id=?').run(JSON.stringify({ ...occurrence,
        recovery: { state: 'blocked', reason: error.code ?? 'native_or_backend_unavailable' } }), occurrence.id);
    }
  }
}
