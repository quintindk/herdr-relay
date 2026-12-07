import { onlineRequester } from './run-result-notifications.mjs';
import { randomUUID } from 'node:crypto';
import { digest } from './protocol.mjs';
import { NodeRunResultDeliveries } from './node-run-result-deliveries.mjs';
import { reservesBinding } from './node-journal.mjs';

// Persist taken run results durably in notices so offline, busy, or restarting
// requesters receive them once idle instead of silently dropping them.
export class NodeRunResultMessages {
  constructor({ limit = 100, sendTimeoutMs = 2000, observationTimeoutMs, clock, monotonicClock = () => performance.now() } = {}) {
    this.pending = new Map(); this.limit = limit; this.consumerId = randomUUID(); this.sendTimeoutMs = sendTimeoutMs;
    this.monotonicClock = monotonicClock;
    this.deliveries = new NodeRunResultDeliveries({ consumerId: this.consumerId, observationTimeoutMs, clock, limit });
  }
  async tick(journal, api, resolveBinding) {
    await this.deliveries.observe(journal, api, resolveBinding);
    try {
      const { items, epoch } = await api('POST', '/v1/run-result-messages/take', { consumerId: this.consumerId });
      if (Array.isArray(items) && typeof epoch === 'string') {
        this.epoch = epoch;
        for (const item of items) {
          const record = this.deliveries.receive(journal, item);
          if (!record) continue;
          const noticeId = `run-result:${item.id}`;
          const notice = { id: noticeId, kind: 'run_result', deliveryId: item.id, scheduleId: item.scheduleId,
            occurrenceId: item.occurrenceId, outcome: item.outcome, agentId: item.recipient.agentId,
            recipient: item.recipient, report: { scheduleId: item.scheduleId, occurrenceId: item.occurrenceId,
              outcome: item.outcome, intendedAt: item.intendedAt, completedAt: item.completedAt,
              report: item.summary, failure: item.failure ?? null }, state: 'pending' };
          journal.db.prepare('INSERT OR IGNORE INTO notices VALUES (?,?,?)').run(noticeId, 'pending', JSON.stringify(notice));
          this.pending.set(item.id, { report: item, record });
        }
      }
    } catch {}
    // Hydrate any durable pending run_result notices (e.g. after node restart).
    for (const row of journal.db.prepare("SELECT data FROM notices WHERE state='pending' ORDER BY rowid").all()) {
      const notice = JSON.parse(row.data);
      if (notice.kind !== 'run_result') continue;
      if (this.pending.has(notice.deliveryId)) continue;
      const saved = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`run-result-delivery:${digest(notice.deliveryId)}`);
      if (!saved) continue;
      const record = JSON.parse(saved.value);
      this.pending.set(notice.deliveryId, { report: { id: notice.deliveryId, ...notice.report, summary: notice.report.report, recipient: notice.recipient }, record });
    }
    for (const [id, { report, record }] of this.pending) {
      const waiting = async reason => {
        this.deliveries.mark(journal, record, 'waiting', reason);
        await this.deliveries.publish(journal, api, record);
      };
      try {
        const recipient = report.recipient;
        if (recipient.nodeId !== journal.nodeId) continue;
        const binding = await resolveBinding(recipient.agentId);
        if (!binding) { await waiting('receiver_unavailable'); continue; }
        if (journal.openWorkForBinding(binding.id).some(reservesBinding)) { await waiting('active_execution'); continue; }
        if (journal.db.prepare("SELECT data FROM notices WHERE state IN ('observing','uncertain','conflict')").all()
          .some(row => JSON.parse(row.data).bindingId === binding.id)) { await waiting('active_notice'); continue; }
        const snapshot = await binding.native.snapshot();
        if (!snapshot.idle || snapshot.inbox?.length) { await waiting('native_busy'); continue; }
        journal.assertReceiver(binding);
        const invocation = record.invocation ?? { messageId: `msg_${digest(id)}`, runResultNotice: report.occurrenceId, priorMessageIds: snapshot.messages.map(message => message.id),
          ...(binding.prepareInvocation?.(snapshot) ?? {}), createdAt: new Date().toISOString(), prompt:
            `Relay run result for ${report.scheduleId} (${report.outcome}):\n` +
            JSON.stringify({ scheduleId: report.scheduleId, occurrenceId: report.occurrenceId, outcome: report.outcome,
              intendedAt: report.intendedAt, completedAt: report.completedAt, report: report.summary, failure: report.failure ?? null }) + '\n' + (binding.agentInstructions?.() ?? '') };
        record.invocation = invocation;
        this.deliveries.mark(journal, record, 'sending', 'native_send_intent_recorded');
        if (!await this.deliveries.publish(journal, api, record)) continue;
        journal.assertReceiver(binding);
        this.pending.delete(id);
        journal.db.prepare('UPDATE notices SET state=? WHERE id=?').run('settled', `run-result:${id}`);
        record.sendAttempted = true;
        record.observeUntil = this.deliveries.clock() + this.deliveries.observationTimeoutMs;
        this.deliveries.save(journal, record);
        const controller = new AbortController(); let timer;
        try {
          const receipt = await Promise.race([binding.native.send(invocation, { signal: controller.signal }), new Promise((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(Error('Notification send timed out')); }, this.sendTimeoutMs);
          })]);
          this.deliveries.mark(journal, record, receipt?.id === invocation.messageId ? 'accepted' : 'uncertain',
            receipt?.id === invocation.messageId ? 'native_queue_accepted' : 'native_receipt_unverified');
        } catch {
          this.deliveries.mark(journal, record, 'uncertain', controller.signal.aborted ? 'native_send_timeout' : 'native_send_reply_lost');
        } finally { clearTimeout(timer); }
        await this.deliveries.publish(journal, api, record);
      } catch {
        // Non-fatal: keep queued in notices and retry on next tick.
      }
    }
  }
}
