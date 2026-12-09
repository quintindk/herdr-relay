import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonical, digest, requireValue } from './protocol.mjs';
import { collaborationReceiptMatches } from './collaboration.mjs';

const entityFor = command => `${command.action}:${command.payload.kind ? `${command.payload.kind}:` : ''}${command.payload.id}`;

// Human keyboard decisions only. Persist the exact authorised command before
// sending it. A lost reply must never create a new decision or operation key.
export class NativeDecisionJournal {
  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`CREATE TABLE IF NOT EXISTS decisions (
      key TEXT PRIMARY KEY, entity TEXT NOT NULL, instance TEXT NOT NULL, command TEXT NOT NULL,
      state TEXT NOT NULL, receipt TEXT, error TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS outstanding_decision ON decisions(entity) WHERE state IN ('pending','conflict');
      CREATE INDEX IF NOT EXISTS decision_receipt_lookup ON decisions(entity,instance,state);`);
  }
  pending() { return this.db.prepare("SELECT * FROM decisions WHERE state IN ('pending','conflict') ORDER BY rowid").all()
    .map(row => ({ ...row, command: JSON.parse(row.command) })); }
  inspect(key) {
    const row = this.db.prepare('SELECT * FROM decisions WHERE key=?').get(key);
    return row ? { ...row, command: JSON.parse(row.command) } : null;
  }
  recorded(command, instanceId) {
    const rows = this.db.prepare("SELECT * FROM decisions WHERE entity=? AND instance=? AND state='recorded' ORDER BY rowid DESC")
      .all(entityFor(command), instanceId);
    for (const row of rows) {
      const saved = JSON.parse(row.command);
      if (saved.action === command.action && canonical(saved.payload) === canonical(command.payload)) return { ...row, command: saved };
    }
    return null;
  }
  async submit(api, command, instanceId) {
    requireValue(instanceId, 'invalid_backend_response', 'Preview backend instance identity required');
    const previous = this.db.prepare('SELECT * FROM decisions WHERE key=?').get(command.key);
    if (previous) {
      requireValue(previous.command === canonical(command) && previous.instance === instanceId,
        'decision_conflict', 'Stored decision payload or backend identity changed');
      if (previous.state === 'recorded') return JSON.parse(previous.receipt);
      requireValue(previous.state === 'pending', 'decision_conflict', 'Decision requires inspection. It will not be reapplied automatically');
    } else {
      const entity = entityFor(command);
      requireValue(!this.db.prepare("SELECT key FROM decisions WHERE entity=? AND state IN ('pending','conflict')").get(entity),
        'decision_pending', `A confirmed decision for this item is already pending. Reconcile it from ${command.action.startsWith('grant.') ? 'Grants' : 'Inbox'}`);
      this.db.prepare('INSERT INTO decisions(key,entity,instance,command,state) VALUES (?,?,?,?,?)')
        .run(command.key, entity, instanceId, canonical(command), 'pending');
    }
    try {
      const info = await api('GET', '/v1/info');
      requireValue(info.instanceId === instanceId, 'backend_identity_changed', 'Backend identity changed. The confirmed decision remains pending for inspection');
      const receipt = await api('POST', '/v1/commands', command);
      const p = command.payload;
       const valid = receipt?.id === p.id && (command.action === 'agent.rename' ?
          receipt.name === p.name && receipt.nameRevision === p.expectedNameRevision + 1 : command.action === 'grant.request_decide' ?
        receipt.state === (p.decision === 'reject' ? 'rejected' : 'approved') && receipt.decision?.decision === p.decision && receipt.decision?.requestHash === p.requestHash :
        command.action === 'grant.repair_request' ? receipt.kind === 'interactive_repair' && receipt.state === 'awaiting_approval' &&
          receipt.operation?.preparationId === p.preparationId && receipt.requestHash === p.previewHash :
        command.action === 'grant.revoke' ? receipt.state === 'revoked' && receipt.grantKind === p.kind :
        command.action === 'grant.create' ? receipt.state === 'active' && receipt.grantKind === 'interactive' && receipt.scopeHash === digest(p.scope) :
        command.action === 'execution.request' ? receipt.taskId === p.taskId && receipt.taskRevision === p.taskRevision &&
          (receipt.reviewPolicy ?? 'none') === (p.reviewPolicy ?? 'none') &&
          receipt.targetAgentId === p.targetAgentId && receipt.instructions === p.instructions && receipt.state === 'requested' &&
          (receipt.allowDelegation ?? false) === (p.allowDelegation ?? false) && collaborationReceiptMatches(receipt.collaboration, p.collaboration, receipt.createdAt) :
        command.action === 'execution.handback' ? receipt.revision === p.expectedRevision + 1 && receipt.state === 'cancelled' &&
          receipt.cancellationReason === p.reason && receipt.administrativeDisposition?.kind === 'owner_handback' &&
          receipt.administrativeDisposition.assignmentWithdrawn === true && receipt.administrativeDisposition.nativeSettlementClaimed === false &&
          receipt.administrativeDisposition.successfulCompletionClaimed === false && receipt.administrativeDisposition.nativeProcessTerminationClaimed === false :
        command.action === 'agent.delete' ? receipt.revision === p.expectedRevision + 1 && !!receipt.deletedAt &&
          receipt.deletion?.reason === p.reason && receipt.deletion.nativeProcessTerminationClaimed === false :
        command.action === 'schedule.install' ? receipt.revision === 1 && p.expectedRevision === 0 && receipt.appliedRevision === 0 &&
          canonical(receipt.definition) === canonical(p.definition) :
        command.action === 'schedule.cancel' ? receipt.revision === p.expectedRevision + 1 && receipt.cancelled === true &&
          receipt.definition?.enabled === false && receipt.cancellationReason === p.reason :
        ['schedule.pause', 'schedule.resume'].includes(command.action) ? receipt.revision === p.expectedRevision + 1 && !receipt.cancelled &&
          receipt.definition?.enabled === (command.action === 'schedule.resume') :
        command.action === 'schedule.result_notifications' ? receipt.revision === p.expectedRevision + 1 &&
          canonical(receipt.definition?.runResultNotifications) === canonical(p.runResultNotifications) :
        command.action === 'question.answer'
        ? receipt.status === 'answered' && receipt.answer?.body === p.body && receipt.answer.author?.type === 'user'
        : command.action === 'owner_message.read' ? receipt.state === 'read' && receipt.revision === p.expectedRevision + 1
          : command.action === 'notification.acknowledge' ? receipt.state === 'acknowledged' && receipt.revision === p.expectedRevision + 1
          : command.action === 'execution.monitor_review' ? receipt.state === (p.decision === 'accept' ? 'waiting_time' : 'monitor_blocked')
            : receipt.state === (p.decision === 'accept' ? 'completed' : 'rejected') && receipt.review?.candidate === p.candidate && receipt.review.decision === p.decision);
      requireValue(valid, 'invalid_decision_receipt', 'Decision receipt is incomplete or does not match the confirmed item. Reconcile the original operation', 502);
      this.db.prepare("UPDATE decisions SET state='recorded',receipt=?,error=NULL WHERE key=?").run(JSON.stringify(receipt), command.key);
      return receipt;
    } catch (error) {
      const conflict = error.code !== 'backend_identity_changed' && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);
      this.db.prepare('UPDATE decisions SET state=?,error=? WHERE key=?').run(conflict ? 'conflict' : 'pending', error.code ?? 'publication_uncertain', command.key);
      throw error;
    }
  }
  async retry(api, key) {
    const row = this.db.prepare('SELECT * FROM decisions WHERE key=?').get(key);
    requireValue(row, 'decision_missing', 'Stored decision not found');
    return this.submit(api, JSON.parse(row.command), row.instance);
  }
  dismiss(key) {
    requireValue(this.db.prepare('SELECT state FROM decisions WHERE key=?').get(key)?.state === 'conflict',
      'decision_uncertain', 'Only a definitively refused decision can be dismissed. Uncertain publication must be reconciled');
    this.db.prepare("UPDATE decisions SET state='dismissed' WHERE key=?").run(key);
  }
  close() { this.db.close(); }
}
