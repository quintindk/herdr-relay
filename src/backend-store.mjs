import { instrumentDatabase } from './telemetry-sqlite.mjs';
import { withSpanSync } from './telemetry.mjs';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync } from 'node:fs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonical, digest, normaliseIsoTimestamp, now, requireValue, validKey } from './protocol.mjs';
import { previewCron } from './cron-schedule.mjs';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { applyInteractive, canonicalDirectory } from './interactive-contract.mjs';
import { applyHeadlessSetup, headlessAuthority, headlessRequester } from './headless-setup-contract.mjs';
import { authoriseOperator } from './node-bootstrap.mjs';
import { applyMessage, messageVisibleTo } from './agent-messages.mjs';
import { headlessTaskCommand, headlessTaskProbe } from './headless-tasks.mjs';
import { applyGrantAction, nodeGrantPolicy } from './grants.mjs';
import { nodeEnrolmentUsage } from './interactive-capacity.mjs';
import { runResultNotifications, runResultReport, scheduleRequester, OnlineRunResultMessages,
  createRunResultDelivery, expireRunResultDeliveries, recordRunResultDelivery } from './run-result-notifications.mjs';
import { backendSchema, taskIdentitySchema, assertTaskIdentityIntegrity, claimTaskReference, indexTaskAliases, authoriseTaskReference, namespaceGrantId, referencePrefix } from './task-identity.mjs';
import { agentName } from './agent-name.mjs';
import { collaborationRequest, childTerminal, scheduledWaitAvailable, childWaitExpired, DEFAULT_CHILD_WAIT_TIMEOUT_SECONDS } from './collaboration.mjs';
import { applyAgentLifecycle, deleteStaleAgents, isHeadlessWorker, rejectLifecycleSecretsPolicy, requireDeletableAgent, revokeAutomaticGrants, teardownHeadlessWorker } from './agent-lifecycle.mjs';
import { normaliseSecretsPolicy } from './secrets-policy.mjs';
import { applyOwnerMessage } from './owner-messages.mjs';
import { applyTaskAttachment, authoriseBlobUpload, FilesystemBlobStore, MemoryBlobStore } from './task-attachments.mjs';
import { assertNotCompacting } from './compact-lock.mjs';
import { slugifyAgentUsername, validateMatrixUsername } from './matrix-identity.mjs';
import { presenceFresh } from './presence.mjs';

export const backendProtocol = 'relay/0.2';
export const taskStatuses = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled'];
const terminal = value => ['done', 'cancelled'].includes(value.status);
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\x00-\x1f]/.test(value);
const same = (a, b) => canonical(a) === canonical(b);
const forbidden = message => requireValue(false, 'forbidden', message, 403);
const visibleEvents = (rows, actor) => rows.map(row => JSON.parse(row.data)).filter(event => {
  if (event.type.startsWith('message.')) return messageVisibleTo(actor, event.data);
  if (event.type.startsWith('owner_message.')) return !actor || actor.type === 'user' ||
    actor.type === 'node' && event.data?.sender?.nodeId === actor.id;
  return true;
});
const fields = (input, allowed, required = []) => {
  requireValue(input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).every(key => allowed.includes(key)) && required.every(key => Object.hasOwn(input, key)),
  'invalid_request', 'Missing or unsupported fields');
};
const string = (value, name, max = 16000) => requireValue(typeof value === 'string' && value.trim() && value.length <= max,
  'invalid_request', `${name} must be a non-empty string of at most ${max} characters`);

// Native shared store. Commands other than presence updates record actor-bound
// receipts and events in the same transaction. Never share this file over NFS.
export class BackendStore {
  #eventListeners = new Set();
  #presenceListeners = new Set();

  constructor(path, { userId = 'owner', blobDirectory, onEvent } = {}) {
    if (onEvent) this.addEventListener(onEvent);
    this.runResultMessages = new OnlineRunResultMessages();
    this.nodePresence = new Map();
    this.agentPresence = new Map();
    this.scheduleRevisionCache = new Map();
    this.pendingNodePresence = null;
    this.pendingAgentPresence = null;
    requireValue(validId(userId), 'invalid_user', 'Explicit user identity required');
    this.stateDirectory = path === ':memory:' ? null : dirname(resolve(path));
    if (this.stateDirectory) assertNotCompacting(this.stateDirectory);
    this.db = instrumentDatabase(new DatabaseSync(path), { name: 'backend' });
    this.db.exec('PRAGMA busy_timeout=5000');
    if (path !== ':memory:') chmodSync(path, 0o600);
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    if (version !== 0 && version !== backendSchema) {
      this.db.close();
      requireValue(false, 'unsupported_schema', 'Native backend requires schema 2. Older development schemas are unsupported and are not migrated');
    }
    if (version === backendSchema) {
      try { assertTaskIdentityIntegrity(this.db); } catch (error) { this.db.close(); throw error; }
    }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entities (kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS receipts (actor TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(actor,key));
      CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS schedule_revisions (schedule_id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(schedule_id, revision));
      CREATE INDEX IF NOT EXISTS changes_at ON changes(at,seq);
      ${taskIdentitySchema}
      PRAGMA user_version=${backendSchema};`);
    this.db.prepare('INSERT OR IGNORE INTO settings VALUES (?,?)').run('owner', userId);
    this.owner = this.db.prepare('SELECT value FROM settings WHERE key=?').get('owner').value;
    requireValue(this.owner === userId, 'backend_identity_mismatch', 'Backend belongs to another user');
    this.db.prepare('INSERT OR IGNORE INTO settings VALUES (?,?)').run('instance', randomUUID());
    this.instance = this.db.prepare('SELECT value FROM settings WHERE key=?').get('instance').value;
    try {
      const directory = blobDirectory === undefined && path !== ':memory:' ? join(dirname(resolve(path)), 'blobs') : blobDirectory;
      this.blobs = directory === undefined ? new MemoryBlobStore() : new FilesystemBlobStore(directory);
      expireRunResultDeliveries(this);
    } catch (error) { this.close(); throw error; }
  }
  close() { try { this.blobs?.close?.(); } finally { this.db.close(); } }
  addEventListener(listener) {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }
  addPresenceListener(listener) {
    this.#presenceListeners.add(listener);
    return () => this.#presenceListeners.delete(listener);
  }
  #notifyPresence(kind, entityId, at) {
    if (!this.#presenceListeners.size) return;
    const notify = () => {
      for (const listener of this.#presenceListeners) {
        try { listener({ kind, entityId, at }); } catch { /* A listener cannot fail a heartbeat. */ }
      }
    };
    if (this.inTransaction) this.afterCommit.push(notify);
    else notify();
  }
  transaction(fn) {
    if (this.inTransaction) return fn();
    return withSpanSync('store.transaction', {}, () => {
      if (this.stateDirectory) assertNotCompacting(this.stateDirectory);
      this.db.exec('BEGIN IMMEDIATE');
      this.inTransaction = true;
      this.pendingNodePresence = new Map();
      this.pendingAgentPresence = new Map();
      const effects = []; this.afterCommit = effects;
      let result;
      try {
        result = fn(); this.db.exec('COMMIT');
        for (const [id, seen] of this.pendingNodePresence) this.nodePresence.set(id, seen);
        for (const [id, seen] of this.pendingAgentPresence) {
          if (seen === null) this.agentPresence.delete(id);
          else this.agentPresence.set(id, seen);
        }
      }
      catch (error) { this.db.exec('ROLLBACK'); throw error; }
      finally {
        this.inTransaction = false; this.afterCommit = null;
        this.pendingNodePresence = null; this.pendingAgentPresence = null;
      }
      for (const effect of effects) try { effect(); } catch { /* Best-effort effects cannot undo a committed result. */ }
      return result;
    });
  }
  notifyRunResult(occurrence, actor) {
    if (!['completed', 'failed'].includes(occurrence.state)) return;
    const policy = runResultNotifications(occurrence.definition.runResultNotifications);
    if (!policy.inbox && !policy.requester) return;
    const schedule = this.get('schedule', occurrence.scheduleId);
    const execution = this.get('execution', occurrence.id, false);
    const requesterId = execution?.originAgentId ?? scheduleRequester(this, schedule)?.id;
    const report = runResultReport(occurrence, requesterId);
    if (policy.inbox && !this.get('notification', report.id, false)) {
      const notification = this.save('notification', { ...report, userId: this.owner, state: 'pending', revision: 1,
        createdAt: now(), updatedAt: now() });
      this.event('notification.run_result', notification, actor, occurrence.id);
    }
    if (policy.requester) {
      createRunResultDelivery(this, report);
      this.afterCommit.push(() => this.runResultMessages.offer(this, report));
    }
  }
  withPresence(kind, entity) {
    if (!entity) return entity;
    if (kind === 'node') {
      const seen = this.pendingNodePresence?.get(entity.id) ?? this.nodePresence.get(entity.id);
      return seen ? { ...entity, lastSeenAt: seen } : entity;
    }
    if (kind === 'agent') {
      const seen = this.pendingAgentPresence?.has(entity.id) ? this.pendingAgentPresence.get(entity.id) : this.agentPresence.get(entity.id);
      return seen && !entity.deletedAt ? { ...entity, lastSeenAt: seen } : entity;
    }
    return entity;
  }
  get(kind, id, required = true, includeDeleted = false) {
    const row = this.db.prepare('SELECT data FROM entities WHERE kind=? AND id=?').get(kind, id);
    const entity = row ? JSON.parse(row.data) : null;
    if (kind === 'agent' && entity?.deletedAt && !includeDeleted) {
      requireValue(!required, 'agent_deleted', 'Agent was deleted. Its identity and history cannot be reused', 410);
      return null;
    }
    requireValue(row || !required, 'not_found', `Unknown ${kind}`, 404);
    return this.withPresence(kind, entity);
  }
  durableEntities(kind) { return this.db.prepare('SELECT data FROM entities WHERE kind=? ORDER BY id').all(kind).map(row => JSON.parse(row.data)); }
  all(kind, includeDeleted = false) { return this.durableEntities(kind)
    .filter(item => includeDeleted || kind !== 'agent' || !item.deletedAt).map(item => this.withPresence(kind, item)); }
  highWaterSeq() {
    return Math.max(Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM changes').get().seq),
      Number(this.db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM sqlite_sequence WHERE name='changes'").get()?.seq ?? 0));
  }
  snapshot(actor) {
    return withSpanSync('store.snapshot', {}, () => {
      return this.transaction(() => ({ instanceId: this.instance, protocol: backendProtocol,
        collections: Object.fromEntries(['task', 'task_attachment', 'comment', 'execution', 'question', 'agent', 'node', 'schedule', 'occurrence', 'notification', 'artifact']
          .concat(['provision_grant', 'provision_request', 'headless_grant', 'headless_setup', 'task_reference_grant', 'review_grant', 'grant_request', 'grant_decision', 'message'])
          .map(kind => [kind, this.durableEntities(kind).filter(entity => kind !== 'message' || messageVisibleTo(actor, entity))])),
        // Snapshot event IDs are revision-based. Keep their records byte-stable.
        presence: { nodes: Object.fromEntries([...this.nodePresence, ...this.pendingNodePresence]),
          agents: Object.fromEntries([...new Map([...this.agentPresence, ...this.pendingAgentPresence])].filter(([, seen]) => seen !== null)) },
        cursor: Buffer.from(JSON.stringify({ instance: this.instance,
          after: this.highWaterSeq() })).toString('base64url'), fetchedAt: now() }));
    });
  }
  scheduleRevision(id, revision) {
    const numericRevision = typeof revision === 'bigint' ? Number(revision) : revision;
    const typed = typeof id === 'string' && typeof numericRevision === 'number';
    const key = typed ? JSON.stringify([id, numericRevision]) : null;
    if (typed && this.scheduleRevisionCache.has(key)) return structuredClone(this.scheduleRevisionCache.get(key));
    const indexed = this.db.prepare('SELECT data FROM schedule_revisions WHERE schedule_id=? AND revision=?').get(id, revision);
    // The old JSON-expression comparisons had no column affinity. Do not let
    // SQLite's coercion of a string such as "1" authorise a new request.
    if (!typed) return null;
    let installation = indexed ? JSON.parse(indexed.data) : null;
    if (!indexed) {
      const current = this.get('schedule', id, false);
      // An acknowledgement changes the entity without changing its revision.
      // Never substitute that projection for the exact installation event.
      if (current?.revision === numericRevision && current.appliedRevision === 0 && !current.appliedAt &&
        !current.cancelled && (!current.transfer || current.transfer.state === 'completed')) installation = current;
      else {
        const row = this.db.prepare(`SELECT data FROM changes WHERE json_extract(data,'$.entityId')=? AND
          json_extract(data,'$.revision')=? AND json_extract(data,'$.type') IN ('schedule.install','schedule.transfer_activate','schedule.pause','schedule.resume') ORDER BY seq LIMIT 1`)
          .get(id, revision);
        installation = row ? JSON.parse(row.data).data : null;
      }
      if (installation && this.inTransaction) this.indexScheduleRevision(installation);
    }
    // A standalone legacy read must not cache away a later transactional backfill.
    if (installation && (indexed || this.inTransaction)) {
      const snapshot = structuredClone(installation);
      const cache = () => {
        this.scheduleRevisionCache.set(key, snapshot);
        if (this.scheduleRevisionCache.size > 512) this.scheduleRevisionCache.delete(this.scheduleRevisionCache.keys().next().value);
      };
      if (this.inTransaction) this.afterCommit.push(cache);
      else cache();
    }
    return installation;
  }
  indexScheduleRevision(entity) {
    this.db.prepare('INSERT OR IGNORE INTO schedule_revisions VALUES (?,?,?)').run(entity.id, entity.revision, JSON.stringify(entity));
  }
  save(kind, value) {
    if (kind === 'task') return this.transaction(() => {
      const previous = this.get('task', value.id, false);
      if (previous) requireValue(previous.reference === value.reference, 'task_reference_immutable', 'Primary task reference cannot change', 409);
      else value = { ...value, reference: claimTaskReference(this.db, value.id, value.reference) };
      this.writeEntity(kind, value); indexTaskAliases(this.db, value);
      return value;
    });
    return this.writeEntity(kind, value);
  }
  writeEntity(kind, value) {
    this.db.prepare('INSERT INTO entities VALUES (?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET revision=excluded.revision,data=excluded.data')
      .run(kind, value.id, value.revision, JSON.stringify(value));
    return value;
  }
  changed(kind, entity, patch) {
    return this.save(kind, { ...entity, ...patch, revision: entity.revision + 1, updatedAt: now() });
  }
  event(type, entity, actor, requestKey) {
    const event = { id: randomUUID(), type, entityId: entity.id, revision: entity.revision, at: now(),
      actor: { type: actor.type, id: actor.id }, causation: requestKey, data: entity };
    const data = JSON.stringify(event);
    this.db.prepare('INSERT INTO changes(id,at,data) VALUES (?,?,?)').run(event.id, event.at, data);
    if (['schedule.install', 'schedule.transfer_activate', 'schedule.pause', 'schedule.resume'].includes(type)) this.indexScheduleRevision(entity);
    if (!this.#eventListeners.size) return;
    const notify = () => {
      for (const listener of [...this.#eventListeners]) {
        try { Promise.resolve(listener(JSON.parse(data))).catch(() => {}); }
        catch { /* A listener cannot undo a committed event or prevent other listeners. */ }
      }
    };
    if (this.afterCommit) this.afterCommit.push(notify);
    else notify();
  }
  #matrixUsername(id, name, requested) {
    const username = requested === undefined ? slugifyAgentUsername(name) : validateMatrixUsername(requested);
    requireValue(!this.durableEntities('agent').some(agent => agent.id !== id && !agent.deletedAt && agent.remote === true && agent.matrixUsername === username),
      'matrix_username_taken', 'Another remote agent already uses this Matrix username', 409);
    return username;
  }
  issueCredential(actor) {
    const token = randomBytes(32).toString('hex');
    const credential = { id: randomUUID(), type: actor.type, actorId: actor.id, revoked: false, createdAt: now(), ...(actor.scope ? { scope: actor.scope } : {}) };
    this.db.prepare('INSERT INTO credentials VALUES (?,?,?)').run(credential.id, digest(token), JSON.stringify(credential));
    return { token, credential };
  }
  bootstrap() {
    return this.transaction(() => {
      requireValue(!this.db.prepare('SELECT 1 FROM credentials LIMIT 1').get(), 'already_bootstrapped', 'Backend already has credentials');
      return this.issueCredential({ type: 'user', id: this.owner });
    });
  }
  enrolCredential(actor, nodeId, key) {
    this.rootOwnerOnly(actor); const node = this.get('node', nodeId);
    return this.transaction(() => {
      requireValue(validId(key), 'invalid_key', 'Credential issuance key required');
      const receiptKey = `credential:${key}`;
      const previous = this.db.prepare('SELECT hash,data FROM receipts WHERE actor=? AND key=?').get(`credential-owner:${actor.id}`, receiptKey);
      if (previous) {
        requireValue(previous.hash === digest(nodeId), 'operation_conflict', 'Credential issuance key changed');
        const receipt = JSON.parse(previous.data);
        const current = this.db.prepare('SELECT data FROM credentials WHERE id=?').get(receipt.credential.id);
        requireValue(current && !JSON.parse(current.data).revoked, 'credential_superseded', 'Credential issuance was revoked or superseded', 409);
        return receipt;
      }
      const result = this.issueCredential({ type: 'node', id: nodeId });
      this.db.prepare('INSERT INTO receipts VALUES (?,?,?,?)').run(`credential-owner:${actor.id}`, receiptKey, digest(nodeId), JSON.stringify(result));
      this.event('node.credential_issued', node, actor, key);
      return result;
    });
  }
  rotateCredential(actor, nodeId, key) {
    this.rootOwnerOnly(actor);
    return this.transaction(() => {
      const result = this.enrolCredential(actor, nodeId, key);
      for (const row of this.db.prepare('SELECT id,data FROM credentials WHERE id<>?').all(result.credential.id)) {
        const credential = JSON.parse(row.data);
        if (credential.type === 'node' && credential.actorId === nodeId && !credential.revoked) {
          this.db.prepare('UPDATE credentials SET data=? WHERE id=?').run(JSON.stringify({ ...credential, revoked: true }), row.id);
        }
      }
      return result;
    });
  }
  authenticate(token) {
    const hash = digest(token);
    const row = this.db.prepare('SELECT hash,data FROM credentials WHERE hash=?').get(hash);
    requireValue(row && timingSafeEqual(Buffer.from(hash), Buffer.from(row.hash)), 'unauthorised', 'Valid node or user credential required', 401);
    const actor = JSON.parse(row.data);
    requireValue(!actor.revoked, 'unauthorised', 'Credential revoked', 401);
    if (actor.scope?.kind === 'grant_approval') {
      const parent = this.db.prepare('SELECT data FROM credentials WHERE id=?').get(actor.scope.parentCredentialId);
      requireValue(Date.parse(actor.scope.expiresAt) > Date.now() && parent && !JSON.parse(parent.data).revoked,
        'unauthorised', 'Human Grants session expired or its operator was revoked', 401);
    }
    return { ...actor, credentialId: actor.id, id: actor.actorId ?? actor.id };
  }
  ownerOnly(actor) { if (actor.type !== 'user' || actor.id !== this.owner) forbidden('Human owner credential required'); }
  rootOwnerOnly(actor) { this.ownerOnly(actor); if (actor.scope) forbidden('Backend-root owner credential required'); }
  nodeOnly(actor, nodeId) { if (actor.type !== 'node' || actor.id !== nodeId) forbidden('Owning node credential required'); }
  agent(actor, agentId) {
    const agent = this.get('agent', agentId);
    if (actor.type !== 'user') this.nodeOnly(actor, agent.nodeId);
    return agent;
  }
  revision(entity, expected) { requireValue(Number.isSafeInteger(expected) && expected === entity.revision, 'stale_revision', 'Inspect the current revision', 409); }
  commandReceipt(actor, key, executionId) {
    return this.transaction(() => {
      const execution = this.get('execution', executionId); this.nodeOnly(actor, execution.targetNodeId);
      const row = this.db.prepare('SELECT hash,data FROM receipts WHERE actor=? AND key=?').get(`node:${actor.id}`, key);
      return row ? { state: 'recorded', hash: row.hash, receipt: JSON.parse(row.data), execution } : { state: 'absent', execution };
    });
  }
  *headlessCreatedTaskIds(legacyTaskIds, targetExecutions, allExecutions = this.all('execution')) {
    if (!legacyTaskIds.size || !targetExecutions.length) return;
    const targetIds = new Set(targetExecutions.map(execution => execution.id));
    const creations = new Map();
    // Applied receipts also cover reference reuse. Only creation events establish provenance.
    for (const { data } of this.db.prepare("SELECT data FROM changes WHERE json_extract(data, '$.type') = 'task.create'").iterate()) {
      const event = JSON.parse(data);
      if (legacyTaskIds.has(event.entityId)) creations.set(event.entityId, creations.has(event.entityId) ? null : event);
    }
    const executionsById = new Map(allExecutions.map(execution => [execution.id, execution]));
    const prefix = 'headless-task:';
    for (const [taskId, event] of creations) {
      if (event?.actor?.type !== 'node' || typeof event.actor.id !== 'string' || typeof event.causation !== 'string' || !event.causation.startsWith(prefix)) continue;
      const suffix = event.causation.slice(prefix.length), matches = [];
      // Check every possible execution/key separator. Execution IDs can contain colons.
      for (let end = suffix.indexOf(':'); end !== -1; end = suffix.indexOf(':', end + 1)) {
        const execution = executionsById.get(suffix.slice(0, end));
        if (execution?.targetNodeId === event.actor.id) matches.push(execution);
      }
      if (matches.length === 1 && targetIds.has(matches[0].id)) yield taskId;
    }
  }
  attachmentReceiptState(actor, key) {
    authoriseBlobUpload(this, actor);
    requireValue(validKey(key), 'invalid_key', 'Bounded idempotency key required');
    const row = this.db.prepare('SELECT 1 FROM receipts WHERE actor=? AND key=?').get(`${actor.type}:${actor.id}`, key);
    return { state: row ? 'recorded' : 'absent' };
  }
  mutate(actor, key, action, payload, fn, { emitEvent = true, conflictCode = 'operation_conflict' } = {}) {
    const checkKey = ['task.attach', 'task.detach'].includes(action) ? validKey : validId;
    requireValue(checkKey(key), 'invalid_key', 'Bounded idempotency key required');
    return this.transaction(() => {
      const identity = `${actor.type}:${actor.id}`;
      const hash = digest({ action, payload });
      const previous = this.db.prepare('SELECT hash,data FROM receipts WHERE actor=? AND key=?').get(identity, key);
      if (previous) {
        requireValue(previous.hash === hash, conflictCode, 'Idempotency key payload changed', 409);
        const receipt = JSON.parse(previous.data);
        // Enrich historical task receipts without changing their hashes, fields or audit history.
        const claim = action === 'task.create' && !receipt.reference && this.db.prepare('SELECT reference FROM task_reference_claims WHERE task_id=?').get(receipt.id);
        return claim ? { ...receipt, reference: claim.reference } : receipt;
      }
      const reusedSource = action === 'task.create' && payload.externalReference && this.get('reference', this.referenceIdentity(payload.externalReference), false);
      const value = fn();
      // Nodes on relay/0.2 project task.* events as task records. Attachment
      // events must never overwrite a task projection with attachment metadata.
      // Age-out emits its own per-agent tombstones; the summary is not an agent.
      const eventType = value?.permissionRequest && action === 'interactive.request' ? 'grant.requested' :
        value?.permissionRequest && action === 'interactive.cancel' ? 'grant.request_cancelled' :
        action === 'schedule.result_notifications' || action === 'agent.schedule_result_notifications' ? 'schedule.install' :
        action.startsWith('agent.schedule_') ? `schedule.${action.slice('agent.schedule_'.length)}` :
        action === 'agent.age_out' ? 'agent_lifecycle.age_out' :
        ['task.attach', 'task.detach'].includes(action) ? `task_attachment.${action.slice('task.'.length)}` :
        reusedSource ? 'task.reference_reused' : action;
      if (emitEvent) this.event(eventType, value, actor, key);
      this.db.prepare('INSERT INTO receipts VALUES (?,?,?,?)').run(identity, key, hash, JSON.stringify(value));
      return value;
    });
  }

  command(actor, { key, action, payload }) {
    return withSpanSync('backend.command', { 'relay.command_action': action }, () => this.#executeCommand(actor, { key, action, payload }));
  }

  setAgentSecretsPolicy(actor, { id, expectedRevision, secretsPolicy }) {
    return this.transaction(() => {
      this.ownerOnly(actor);
      requireValue(!actor.scope || actor.scope.kind === 'node_operator', 'forbidden', 'Owner or node operator credential required', 403);
      requireValue(validId(id) && Number.isSafeInteger(expectedRevision) && expectedRevision >= 0 && secretsPolicy !== undefined,
        'invalid_request', 'An agent ID, expected revision and secrets policy are required');
      authoriseOperator(this, actor, 'agent.lifecycle', { id }, { requireDestinationPolicy: true });
      const agent = this.get('agent', id);
      this.revision(agent, expectedRevision);
      const updated = this.changed('agent', agent, { secretsPolicy: normaliseSecretsPolicy(secretsPolicy) });
      this.event('agent.lifecycle', updated, actor);
      return updated;
    });
  }

  #executeCommand(actor, { key, action, payload }) {
    if (action === 'grant.decide') action = 'grant.request_decide';
    const presence = ['node.heartbeat', 'agent.advertise'].includes(action);
    if (!presence && !this.inTransaction) return this.transaction(() => this.#executeCommand(actor, { key, action, payload }));
    string(action, 'action', 100);
    requireValue(payload && typeof payload === 'object' && !Array.isArray(payload), 'invalid_request', 'Payload required');
    // Reject even if a historical receipt exists or operator authorisation fails first.
    if (action === 'agent.lifecycle') rejectLifecycleSecretsPolicy(payload);
    authoriseOperator(this, actor, action, payload);
    if (presence) {
      requireValue(validId(key), 'invalid_key', 'Bounded idempotency key required');
      return action === 'node.heartbeat' ? this.heartbeat(actor, payload) : this.advertise(actor, payload);
    }
    if (action === 'headless.task') return headlessTaskCommand(this, actor, key, payload);
    if (action === 'headless.capability_probe') return this.mutate(actor, key, action, payload, () => headlessTaskProbe(this, actor, payload));
    return this.mutate(actor, key, action, payload, () => this.apply(actor, action, structuredClone(payload)));
  }
  heartbeat(actor, p) {
    fields(p, ['id', 'machine'], ['id']); this.nodeOnly(actor, p.id);
    if (p.machine !== undefined) {
      fields(p.machine, ['hostname', 'platform'], ['hostname']);
      string(p.machine.hostname, 'machine.hostname', 253);
      if (p.machine.platform !== undefined) string(p.machine.platform, 'machine.platform', 64);
    }
    const node = this.get('node', p.id), seen = now();
    const machineChanged = p.machine !== undefined && !same(p.machine, node.machine ?? null);
    const result = machineChanged
      ? this.transaction(() => this.changed('node', node, { lastSeenAt: seen, machine: structuredClone(p.machine) }))
      : { ...node, lastSeenAt: seen };
    (this.pendingNodePresence ?? this.nodePresence).set(node.id, seen);
    if (machineChanged || !presenceFresh(node.lastSeenAt, Date.parse(seen))) this.#notifyPresence('node', node.id, seen);
    return result;
  }
  advertise(actor, p) {
    fields(p, ['id', 'expectedRevision', 'availability', 'bindingRevision', 'conversationId', 'lastActivityAt', 'inHerdr'],
      ['id', 'expectedRevision', 'availability']);
    const historical = this.get('agent', p.id, true, true);
    if (historical.deletedAt) {
      // Old nodes may still advertise a stale configured binding. Acknowledge
      // without reviving it or preventing their other agents from refreshing.
      this.nodeOnly(actor, historical.nodeId); return historical;
    }
    const agent = this.agent(actor, p.id); this.revision(agent, p.expectedRevision);
    const normalisedLastActivityAt = p.lastActivityAt === undefined ? undefined : normaliseIsoTimestamp(p.lastActivityAt);
    requireValue(['available', 'busy', 'offline', 'unknown'].includes(p.availability) &&
      (p.bindingRevision === undefined || Number.isSafeInteger(p.bindingRevision) && p.bindingRevision > 0) &&
      (p.conversationId === undefined || typeof p.conversationId === 'string' && p.conversationId.length <= 512) &&
      (p.lastActivityAt === undefined || typeof p.lastActivityAt === 'string' && normalisedLastActivityAt !== null) &&
      (p.inHerdr === undefined || p.inHerdr === null || typeof p.inHerdr === 'boolean'),
    'invalid_advertisement', 'Invalid agent availability, identity or activity');
    requireValue(!agent.conversationId || p.conversationId === undefined || p.conversationId === agent.conversationId,
      'conversation_adoption_required', 'Explicit human adoption required to replace an advertised conversation');
    requireValue(!agent.standingGrant || p.conversationId === agent.conversationId && p.bindingRevision === agent.bindingRevision,
      'stale_binding', 'Advertisement cannot replace the designated receiver');
    const nextBindingRevision = p.bindingRevision ?? null, nextConversationId = p.conversationId ?? null, seen = now();
    const durableChanged = agent.availability !== p.availability || (agent.bindingRevision ?? null) !== nextBindingRevision ||
      (agent.conversationId ?? null) !== nextConversationId ||
      (normalisedLastActivityAt !== undefined && (agent.lastActivityAt ?? null) !== normalisedLastActivityAt) ||
      (p.inHerdr !== undefined && (agent.inHerdr ?? null) !== p.inHerdr);
    const result = durableChanged ? this.transaction(() => this.changed('agent', agent, { availability: p.availability,
      bindingRevision: nextBindingRevision, conversationId: nextConversationId, lastSeenAt: seen,
      ...(normalisedLastActivityAt !== undefined ? { lastActivityAt: normalisedLastActivityAt } : {}),
      ...(p.inHerdr !== undefined ? { inHerdr: p.inHerdr } : {}),
    })) : { ...agent, lastSeenAt: seen };
    (this.pendingAgentPresence ?? this.agentPresence).set(agent.id, seen);
    if (durableChanged || !presenceFresh(agent.lastSeenAt, Date.parse(seen))) this.#notifyPresence('agent', agent.id, seen);
    return result;
  }
  apply(actor, action, p, authority = {}) {
    if (!this.inTransaction) return this.transaction(() => this.apply(actor, action, p, authority));
    const created = (kind, input) => {
      requireValue(validId(input.id) && !this.get(kind, input.id, false, true), 'identity_conflict', `Unique ${kind} identity required`, 409);
      return this.save(kind, { ...input, revision: 1, createdAt: now(), updatedAt: now() });
    };
    const changed = (kind, entity, patch) => this.changed(kind, entity, patch);
    if (action === 'task.reference_namespace.grant' || action === 'task.reference_namespace.revoke') {
      if (authority.grantDecision) this.ownerOnly(actor); else this.rootOwnerOnly(actor);
      fields(p, ['principal', 'prefix', ...(action.endsWith('.grant') ? ['maxNumber', 'expectedRevision'] : ['expectedRevision'])], ['principal', 'prefix']);
      fields(p.principal, ['type', 'id'], ['type', 'id']);
      requireValue(['node', 'node_operator'].includes(p.principal.type) && validId(p.principal.id) && referencePrefix.test(p.prefix), 'invalid_reference_grant', 'Explicit node principal and canonical prefix required');
      this.get('node', p.principal.id);
      const id = namespaceGrantId(p.principal, p.prefix), previous = this.get('task_reference_grant', id, false);
      if (action.endsWith('.revoke')) {
        requireValue(previous, 'not_found', 'Namespace grant not found', 404); this.revision(previous, p.expectedRevision);
        return changed('task_reference_grant', previous, { state: 'revoked' });
      }
      requireValue(Number.isSafeInteger(p.maxNumber) && p.maxNumber > 0, 'invalid_reference_grant', 'Explicit positive safe-integer maximum required');
      if (previous) {
        this.revision(previous, p.expectedRevision);
        return changed('task_reference_grant', previous, { state: 'active', maxNumber: p.maxNumber });
      }
      requireValue(p.expectedRevision === undefined || p.expectedRevision === 0, 'stale_revision', 'New namespace grants start at revision zero', 409);
      return created('task_reference_grant', { id, principal: p.principal, prefix: p.prefix, maxNumber: p.maxNumber, state: 'active' });
    }
    if (action.startsWith('interactive.')) return applyInteractive(this, actor, action, p, { created, changed, grantResume: authority.grantResume });
    if (action.startsWith('grant.')) return applyGrantAction(this, actor, action, p, { created, changed });
    if (action.startsWith('headless.') || ['agent.headless_grant', 'agent.headless_revoke'].includes(action)) return applyHeadlessSetup(this, actor, action, p, { created, changed });
    if (action.startsWith('message.')) return applyMessage(this, actor, action, p, { created, changed });
    if (action.startsWith('owner_message.')) return applyOwnerMessage(this, actor, action, p, { created, changed });
    if (['task.attach', 'task.detach'].includes(action)) return applyTaskAttachment(this, actor, action, p, { created, changed });
    if (action === 'run_result.delivery') return recordRunResultDelivery(this, actor, p);
    const taskDisposition = (taskId, status, causation) => {
      if (!taskId) return;
      const task = this.get('task', taskId);
      if (terminal(task)) return task;
      const updated = changed('task', task, { status, ...(task.blocked && status !== 'blocked' ? { blocked: null } : {}) });
      this.event('task.execution_disposition', updated, actor, causation);
      return updated;
    };
    const cancelCollaborationChildren = (parent, reason) => {
      if (!parent.collaboration && !parent.headlessScheduled) return;
      for (const child of this.all('execution').filter(e => e.parentExecutionId === parent.id && !childTerminal(e) && !e.result && !e.cancellationRequested)) {
        const cancelled = changed('execution', child, { cancellationRequested: true, cancellationReason: reason,
          ...(child.state === 'requested' ? { state: 'cancelled' } : {}) });
        this.event('execution.cancel', cancelled, actor, parent.id);
      }
    };

    if (action === 'node.enrol') {
      this.ownerOnly(actor);
      fields(p, ['id', 'name'], ['id', 'name']); string(p.name, 'name', 256);
      const node = created('node', { ...p, lastSeenAt: null });
      return node;
    }
    if (action === 'credential.revoke') {
      this.ownerOnly(actor); fields(p, ['id'], ['id']);
      const row = this.db.prepare('SELECT data FROM credentials WHERE id=?').get(p.id);
      requireValue(row, 'not_found', 'Credential not found', 404);
      const credential = { ...JSON.parse(row.data), revoked: true };
      this.db.prepare('UPDATE credentials SET data=? WHERE id=?').run(JSON.stringify(credential), p.id);
      return { id: p.id, revision: 1, revoked: true };
    }
    if (action === 'agent.enrol') {
      if (!authority.interactiveRequest) this.ownerOnly(actor);
      fields(p, ['id', 'nodeId', 'name', 'directory', 'ephemeral', 'pinned', 'remote', 'matrixUsername'], ['id', 'nodeId', 'name', 'directory']);
      this.get('node', p.nodeId);
      string(p.name, 'name', 256);
      requireValue((p.ephemeral === undefined || typeof p.ephemeral === 'boolean') &&
        (p.pinned === undefined || typeof p.pinned === 'boolean'), 'invalid_request', 'ephemeral and pinned must be boolean');
      requireValue(p.remote === undefined || typeof p.remote === 'boolean', 'invalid_request', 'remote must be boolean');
      requireValue(p.remote === true || p.matrixUsername === undefined, 'invalid_request', 'matrixUsername requires remote access');
      requireValue(typeof p.directory === 'string' && isAbsolute(p.directory) && normalize(p.directory) === p.directory && p.directory.length <= 4096,
        'invalid_directory', 'Canonical absolute enrolled directory required');
      requireValue(!this.all('agent').some(a => a.nodeId === p.nodeId && a.directory === p.directory && a.name === p.name && a.standingGrant && !a.archivedAt),
        'enrolment_exists', 'This workspace and agent name already have an enrolment', 409);
      const usage = nodeEnrolmentUsage(this, p.nodeId);
      if (!authority.interactiveRequest && usage.reserved) requireValue(usage.used < Math.min(nodeGrantPolicy(this, p.nodeId).maxAgents, usage.reservationCeiling),
        'agent_limit', 'Outstanding preparations have reserved the remaining node enrolment capacity', 409);
      const pinned = Boolean(p.pinned);
      const ephemeral = pinned ? false : Boolean(p.ephemeral);
      return created('agent', { ...p, mode: 'interactive', capabilities: [], ownerId: this.owner, bindingRevision: 0,
        pinned, ephemeral, remote: p.remote === true, matrixUsername: p.remote ? this.#matrixUsername(p.id, p.name, p.matrixUsername) : null,
        archivedAt: null, lastActivityAt: now(),
        standingGrant: { autoAttach: true, scheduleManagement: true, userId: this.owner, at: now(),
          ...(authority.interactiveRequest ? { provisioningRequestId: authority.interactiveRequest.id } : {}) } });
    }
    if (action === 'agent.remote') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'enabled', 'username'], ['id', 'enabled']);
      requireValue(validId(p.id) && typeof p.enabled === 'boolean' && (p.enabled || p.username === undefined),
        'invalid_request', 'An exact agent ID and boolean enabled flag are required. Username is only valid when enabling');
      const agent = this.get('agent', p.id);
      if (p.expectedRevision !== undefined) {
        requireValue(Number.isSafeInteger(p.expectedRevision) && p.expectedRevision > 0 && p.expectedRevision === agent.revision,
          'stale_revision', 'Inspect the current revision', 409);
      }
      const requested = p.username === undefined ? agent.matrixUsername ?? undefined : p.username;
      const matrixUsername = p.enabled ? this.#matrixUsername(agent.id, agent.name, requested) : agent.matrixUsername ?? null;
      return changed('agent', agent, { remote: p.enabled, matrixUsername });
    }
    if (action === 'agent.lifecycle') return applyAgentLifecycle(this, actor, p, { changed });
    if (action === 'agent.age_out') {
      this.ownerOnly(actor);
      fields(p, ['deleteAfterDays', 'nowMs']);
      const deleted = deleteStaleAgents(this, actor, p);
      return { id: 'agent_age_out', revision: 1, deletedCount: deleted.length, deletedIds: deleted.map(a => a.id) };
    }
    if (action === 'agent.rename') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedNameRevision', 'name'], ['id', 'expectedNameRevision', 'name']);
      const agent = this.get('agent', p.id), name = agentName(p.name);
      requireValue(Number.isSafeInteger(p.expectedNameRevision) && p.expectedNameRevision >= 0 &&
        p.expectedNameRevision === (agent.nameRevision ?? 0), 'stale_agent_name', 'Agent name changed. Reopen the rename preview before confirming', 409);
      requireValue(name !== agent.name, 'agent_name_unchanged', 'The agent already has this name');
      requireValue(!agent.standingGrant || !this.all('agent').some(a => a.id !== agent.id && a.standingGrant &&
        a.nodeId === agent.nodeId && a.directory === agent.directory && a.name === name),
      'enrolment_exists', 'This workspace already has an enrolled agent with that name', 409);
      return changed('agent', agent, { name, nameRevision: p.expectedNameRevision + 1 });
    }
    if (action === 'agent.delete') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'reason'], ['id', 'expectedRevision', 'reason']);
      requireValue(validId(p.id), 'invalid_request', 'Exact bounded agent identity required');
      const agent = this.get('agent', p.id); this.revision(agent, p.expectedRevision);
      string(p.reason, 'reason', 2000); requireDeletableAgent(this, agent);
      revokeAutomaticGrants(this, actor, agent.id);
      teardownHeadlessWorker(this, actor, agent, p.reason, { changed });
      // Retain identity/history and make older code refuse new execution as well.
      const deleted = changed('agent', agent, { deletedAt: now(), deletion: { userId: actor.id, reason: p.reason,
        nativeProcessTerminationClaimed: false }, availability: 'offline', capabilities: [...new Set([...agent.capabilities, 'observation_only'])] });
      this.pendingAgentPresence.set(agent.id, null);
      return deleted;
    }
    if (action === 'agent.attach' || action === 'agent.relocate') {
      if (!authority.interactiveRequest) this.ownerOnly(actor);
      const relocation = action === 'agent.relocate';
      const required = ['id', 'expectedBindingRevision', 'conversationId', 'directory', 'bindingId',
        ...(relocation ? ['previousDirectory', 'previousBindingId', 'previewHash'] : [])];
      fields(p, required, required);
      const agent = this.get('agent', p.id);
      requireValue(agent.standingGrant && agent.directory === (relocation ? p.previousDirectory : p.directory), 'enrolment_scope_mismatch', 'Standing workspace enrolment required');
      requireValue(Number.isSafeInteger(p.expectedBindingRevision) && p.expectedBindingRevision === agent.bindingRevision,
        'stale_binding', 'Receiving chat changed. Inspect before attaching', 409);
      string(p.conversationId, 'conversationId', 512);
      requireValue(validId(p.bindingId), 'invalid_binding', 'Exact binding identity required');
      if (relocation) {
        requireValue(agent.mode === 'interactive' && !agent.headlessSetupId && agent.bindingId === p.previousBindingId && p.bindingId !== agent.bindingId &&
          agent.conversationId === p.conversationId && canonicalDirectory(p.directory) && p.directory !== agent.directory && /^[a-f0-9]{64}$/.test(p.previewHash),
        'invalid_relocation', 'Relocation requires the same designated root chat and an exact new workspace preview');
        requireValue(!this.all('agent').some(a => a.id !== agent.id && a.nodeId === agent.nodeId && a.directory === p.directory && a.name === agent.name && a.standingGrant),
          'enrolment_exists', 'The destination already has an enrolment with this name', 409);
        requireValue(!this.all('execution').some(e => (e.targetAgentId === agent.id || e.originAgentId === agent.id) && !['completed', 'cancelled', 'failed', 'rejected'].includes(e.state)),
          'agent_busy', 'Settle existing work before relocating its workspace. No execution is moved or replayed', 409);
      }
      requireValue(!this.all('agent').some(a => a.id !== agent.id && a.nodeId === agent.nodeId && a.conversationId === p.conversationId),
        'conversation_alias', 'Conversation already receives work for another agent');
      return changed('agent', agent, { bindingId: p.bindingId, bindingRevision: agent.bindingRevision + 1,
        ...(relocation ? { directory: p.directory, relocation: { previousDirectory: agent.directory, previousBindingId: agent.bindingId,
          previewHash: p.previewHash, userId: actor.id, at: now() } } : {}),
        conversationId: p.conversationId, availability: 'unknown',
        attachment: { userId: this.owner, previousConversationId: agent.conversationId ?? null, at: now(),
          ...(authority.interactiveRequest ? { provisioningRequestId: authority.interactiveRequest.id } : {}) } });
    }
    if (action === 'agent.register') {
      fields(p, ['id', 'nodeId', 'name', 'capabilities', 'mode', 'directory'], ['id', 'nodeId', 'name', 'mode']);
      if (p.directory !== undefined) requireValue(typeof p.directory === 'string' && isAbsolute(p.directory) &&
        normalize(p.directory) === p.directory && p.directory.length <= 4096, 'invalid_directory', 'Canonical absolute enrolled directory required');
      this.nodeOnly(actor, p.nodeId); this.get('node', p.nodeId);
      string(p.name, 'name', 256);
      requireValue(['interactive', 'headless'].includes(p.mode) && (!p.capabilities || Array.isArray(p.capabilities) &&
        p.capabilities.length <= 64 && p.capabilities.every(validId)), 'invalid_request', 'Invalid agent mode/capabilities');
      return created('agent', { ...p, capabilities: p.capabilities ?? [], ownerId: this.owner });
    }
    if (action === 'agent.adopt') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'conversationId', 'bindingRevision'], ['id', 'expectedRevision', 'conversationId', 'bindingRevision']);
      const agent = this.get('agent', p.id); this.revision(agent, p.expectedRevision);
      requireValue(!agent.standingGrant, 'attachment_required', 'Standing agents use revisioned attachment, not adoption');
      string(p.conversationId, 'conversationId', 512);
      requireValue(Number.isSafeInteger(p.bindingRevision) && p.bindingRevision > (agent.bindingRevision ?? 0), 'stale_binding', 'Newer binding revision required');
      requireValue(!this.all('execution').some(e => (e.targetAgentId === agent.id || e.originAgentId === agent.id) && !['completed', 'cancelled', 'failed', 'rejected'].includes(e.state)) &&
        !this.all('question').some(q => q.status === 'open' && q.addressedTo.type === 'agent' && q.addressedTo.id === agent.id),
        'agent_busy', 'Resolve original executions and reviews before adopting a replacement conversation');
      return changed('agent', agent, { conversationId: p.conversationId, bindingRevision: p.bindingRevision,
        capabilities: agent.capabilities.filter(capability => capability !== 'observation_only'),
        adoption: { userId: actor.id, previousConversationId: agent.conversationId ?? null, at: now() } });
    }
    if (action === 'agent.enrol_folder') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'directory'], ['id', 'expectedRevision', 'directory']);
      const agent = this.get('agent', p.id); this.revision(agent, p.expectedRevision);
      requireValue(!agent.capabilities.includes('observation_only') && typeof p.directory === 'string' &&
        isAbsolute(p.directory) && normalize(p.directory) === p.directory && p.directory.length <= 4096,
      'invalid_directory', 'Explicit enrolled agent and canonical absolute directory required');
      requireValue(!agent.directory || agent.directory === p.directory, 'directory_migration_required', 'Enrolled directory cannot be changed in place');
      return changed('agent', agent, { directory: p.directory });
    }
    if (['agent.schedule_install', 'agent.schedule_pause', 'agent.schedule_resume', 'agent.schedule_cancel', 'agent.schedule_result_notifications'].includes(action)) {
      fields(p, ['agentId', 'conversationId', 'bindingRevision', 'payload'], ['agentId', 'conversationId', 'bindingRevision', 'payload']);
      const agent = this.agent(actor, p.agentId);
      this.nodeOnly(actor, agent.nodeId);
      requireValue(agent.standingGrant?.scheduleManagement && p.conversationId === agent.conversationId && p.bindingRevision === agent.bindingRevision,
        'stale_binding', 'Only the designated receiver may manage its agent schedules', 409);
      const operation = action.slice('agent.schedule_'.length);
      requireValue(p.payload && typeof p.payload === 'object' && !Array.isArray(p.payload), 'invalid_request', 'Exact schedule payload required');
      string(p.payload.id, 'schedule id', 256);
      if (operation === 'result_notifications') {
        const schedule = this.get('schedule', p.payload.id);
        const target = schedule.definition.targetAgentId ? this.get('agent', schedule.definition.targetAgentId, false) : null;
        const headlessTarget = isHeadlessWorker(target);
        requireValue(agent.mode === 'interactive' && !agent.headlessSetupId && (headlessTarget ? agent.ownerId === this.owner :
          schedule.definition.nodeId === agent.nodeId && scheduleRequester(this, schedule)?.id === agent.id),
        'forbidden', headlessTarget ? 'Enrolled owner coordinator required' : 'Only this schedule\'s enrolled requester may change run result notifications', 403);
        return this.apply(actor, 'schedule.result_notifications', p.payload, { scheduleAgent: agent });
      }
      const definition = operation === 'install' ? p.payload?.definition : this.get('schedule', p.payload?.id).definition;
      requireValue(definition?.nodeId === agent.nodeId && definition.targetAgentId === agent.id && !definition.targetFolder &&
        !definition.targetConversationId && definition.intent !== 'reminder', 'forbidden', 'Only this agent\'s persistent schedules are authorised', 403);
      return this.apply(actor, `schedule.${operation}`, p.payload, { scheduleAgent: agent });
    }
    if (action === 'schedule.install') {
      if (!authority.scheduleAgent && !authority.headlessSetup) this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'definition'], ['id', 'definition']);
      fields(p.definition, ['nodeId', 'targetAgentId', 'targetFolder', 'targetConversationId', 'instructions', 'cron', 'timezone', 'at', 'enabled', 'reviewPolicy', 'expiresAt', 'intent', 'runResultNotifications'],
        ['nodeId', 'instructions', 'enabled']);
      this.get('node', p.definition.nodeId);
      const reminder = p.definition.intent === 'reminder';
      const folder = p.definition.targetFolder;
      if (folder !== undefined) requireValue(!reminder && !p.definition.targetAgentId && !p.definition.targetConversationId &&
        typeof folder === 'string' && isAbsolute(folder) && normalize(folder) === folder && folder.length <= 4096,
      'invalid_schedule', 'Folder target requires an explicit absolute directory and no agent/exact target');
      const target = reminder || folder ? null : this.get('agent', p.definition.targetAgentId);
      const hasRequester = Boolean(scheduleRequester(this, { definition: p.definition }));
      const notifications = p.definition.runResultNotifications === undefined
        ? (reminder ? { inbox: false, requester: false } : { inbox: true, requester: hasRequester })
        : runResultNotifications(p.definition.runResultNotifications);
      requireValue(!reminder || !notifications.inbox && !notifications.requester, 'invalid_run_result_notifications', 'Reminder schedules have no run results');
      requireValue(!notifications.requester || hasRequester,
        'invalid_run_result_notifications', 'Requester notifications require a recorded interactive requester');
      if (p.definition.targetConversationId !== undefined) {
        string(p.definition.targetConversationId, 'targetConversationId', 512);
        requireValue(!reminder && target.conversationId === p.definition.targetConversationId,
          'target_conversation_mismatch', 'Exact schedule target must match the advertised conversation');
      }
      requireValue(reminder || folder || !target.capabilities.includes('observation_only'), 'target_not_enrolled', 'Schedule requires an enrolled execution target');
      requireValue(!folder || this.all('agent').some(agent => agent.nodeId === p.definition.nodeId && agent.directory === folder &&
        !agent.capabilities.includes('observation_only')), 'target_not_enrolled', 'Folder requires an explicitly enrolled local agent');
      requireValue((reminder || folder || target.nodeId === p.definition.nodeId) && typeof p.definition.enabled === 'boolean' &&
        ['job', 'reminder'].includes(p.definition.intent ?? 'job') &&
        Boolean(p.definition.cron) !== Boolean(p.definition.at) && ['none', 'human'].includes(p.definition.reviewPolicy ?? 'none'),
      'invalid_schedule', 'Invalid schedule scope');
      string(p.definition.instructions, 'instructions');
      if (p.definition.cron) previewCron(p.definition.cron, p.definition.timezone ?? 'Africa/Johannesburg');
      else requireValue(typeof p.definition.at === 'string' && Number.isFinite(Date.parse(p.definition.at)), 'invalid_schedule', 'Valid one-shot instant required');
      if (p.definition.expiresAt !== undefined) requireValue(Number.isFinite(Date.parse(p.definition.expiresAt)), 'invalid_schedule', 'Valid expiry required');
      requireValue(!reminder || !p.definition.targetAgentId && (p.definition.reviewPolicy ?? 'none') === 'none',
        'invalid_schedule', 'Human reminders have no execution target or candidate review');
      const previous = this.get('schedule', p.id, false);
      if (previous) {
        requireValue(!previous.cancelled, 'schedule_cancelled', 'Cancelled schedule cannot be reactivated');
        this.revision(previous, p.expectedRevision);
        requireValue(!previous.transfer || previous.transfer.state === 'completed', 'schedule_transfer_pending', 'Resolve transfer before editing definition');
        requireValue(previous.definition.nodeId === p.definition.nodeId && previous.definition.targetAgentId === p.definition.targetAgentId &&
          previous.definition.targetFolder === p.definition.targetFolder &&
          previous.definition.targetConversationId === p.definition.targetConversationId,
          'schedule_transfer_required', 'Schedule owner and target cannot change in place');
        requireValue((previous.definition.intent ?? 'job') === (p.definition.intent ?? 'job'), 'schedule_mode_locked', 'Schedule intent cannot change in place');
        return changed('schedule', previous, { definition: p.definition, appliedRevision: previous.appliedRevision ?? 0 });
      }
      return created('schedule', { id: p.id, definition: p.definition, appliedRevision: 0,
        requesterAgentId: authority.headlessSetup?.requesterAgentId ?? authority.scheduleAgent?.id ?? scheduleRequester(this, { definition: p.definition })?.id ?? null });
    }
    if (action === 'schedule.result_notifications') {
      if (!authority.scheduleAgent) this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'runResultNotifications'], ['id', 'expectedRevision', 'runResultNotifications']);
      const schedule = this.get('schedule', p.id); this.revision(schedule, p.expectedRevision);
      requireValue(!schedule.cancelled && schedule.definition.intent !== 'reminder' && (!schedule.transfer || schedule.transfer.state === 'completed'),
        'schedule_unavailable', 'Run result settings require an existing non-reminder schedule without a pending transfer');
      const policy = runResultNotifications(p.runResultNotifications);
      requireValue(!policy.requester || scheduleRequester(this, schedule), 'invalid_run_result_notifications', 'No recorded interactive requester for this schedule');
      return changed('schedule', schedule, { requesterAgentId: scheduleRequester(this, schedule)?.id ?? null,
        definition: { ...schedule.definition, runResultNotifications: policy } });
    }
    if (action === 'schedule.cancel') {
      if (!authority.scheduleAgent) this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'reason'], ['id', 'expectedRevision', 'reason']);
      const schedule = this.get('schedule', p.id); this.revision(schedule, p.expectedRevision);
      string(p.reason, 'reason', 2000);
      requireValue(!schedule.transfer || schedule.transfer.state === 'completed', 'schedule_transfer_pending', 'Resolve pending transfer before cancellation');
      return changed('schedule', schedule, { cancelled: true, cancellationReason: p.reason,
        definition: { ...schedule.definition, enabled: false } });
    }
    if (['schedule.pause', 'schedule.resume'].includes(action)) {
      if (!authority.scheduleAgent) this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const schedule = this.get('schedule', p.id); this.revision(schedule, p.expectedRevision);
      requireValue(!schedule.cancelled && (!schedule.transfer || schedule.transfer.state === 'completed'),
        'schedule_unavailable', 'Cancelled/transferring schedule cannot change activation');
      return changed('schedule', schedule, { definition: { ...schedule.definition, enabled: action === 'schedule.resume' } });
    }
    if (action === 'schedule.transfer_request') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'targetNodeId', 'targetAgentId'], ['id', 'expectedRevision', 'targetNodeId']);
      const schedule = this.get('schedule', p.id); this.revision(schedule, p.expectedRevision);
      requireValue(!schedule.transfer || schedule.transfer.state === 'completed', 'schedule_transfer_pending', 'Another transfer is pending');
      requireValue(!schedule.cancelled, 'schedule_cancelled', 'Cancelled schedule cannot transfer');
      this.get('node', p.targetNodeId);
      requireValue(p.targetNodeId !== schedule.definition.nodeId, 'invalid_transfer', 'Choose another node');
      if (schedule.definition.intent !== 'reminder') {
        requireValue(!schedule.definition.targetFolder, 'folder_schedule_transfer_forbidden', 'Folder schedules require separate destination authorisation');
        const target = this.get('agent', p.targetAgentId);
        requireValue(target.nodeId === p.targetNodeId && !target.capabilities.includes('observation_only'), 'invalid_transfer', 'Enrolled destination required');
        requireValue(!schedule.definition.targetConversationId, 'exact_schedule_transfer_forbidden',
          'Exact-conversation schedules cannot transfer. Create a separately authorised schedule for the destination');
      }
      return changed('schedule', schedule, { transfer: { state: 'requested', sourceNodeId: schedule.definition.nodeId,
        sourceRevision: schedule.revision, targetNodeId: p.targetNodeId, targetAgentId: p.targetAgentId ?? null } });
    }
    if (action === 'schedule.transfer_fenced') {
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const schedule = this.get('schedule', p.id); this.revision(schedule, p.expectedRevision);
      this.nodeOnly(actor, schedule.transfer?.sourceNodeId);
      requireValue(schedule.transfer?.state === 'requested', 'invalid_transfer', 'Pending source transfer required');
      return changed('schedule', schedule, { transfer: { ...schedule.transfer, state: 'fenced', fencedAt: now() } });
    }
    if (action === 'schedule.transfer_activate') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const schedule = this.get('schedule', p.id); this.revision(schedule, p.expectedRevision);
      requireValue(schedule.transfer?.state === 'fenced', 'source_not_fenced', 'Old node must acknowledge no active occurrences before transfer');
      return changed('schedule', schedule, { definition: { ...schedule.definition, nodeId: schedule.transfer.targetNodeId,
        ...(schedule.definition.intent === 'reminder' ? {} : { targetAgentId: schedule.transfer.targetAgentId }) },
      appliedRevision: 0, transfer: { ...schedule.transfer, state: 'completed', activatedAt: now() } });
    }
    if (action === 'schedule.remind') {
      fields(p, ['id', 'scheduleId', 'definitionRevision', 'intendedAt', 'message'], ['id', 'scheduleId', 'definitionRevision', 'intendedAt', 'message']);
      const installation = this.scheduleRevision(p.scheduleId, p.definitionRevision);
      requireValue(installation, 'invalid_reminder', 'Installed reminder revision not found');
      this.nodeOnly(actor, installation?.definition.nodeId);
      requireValue(installation.definition.intent === 'reminder' && p.id === `occurrence_${digest([p.scheduleId, p.intendedAt])}` &&
        installation.definition.instructions === p.message, 'invalid_reminder', 'Reminder must match installed definition');
      return created('notification', { ...p, userId: this.owner, nodeId: actor.id, kind: 'human_reminder', state: 'pending' });
    }
    if (action === 'notification.acknowledge') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const notification = this.get('notification', p.id); this.revision(notification, p.expectedRevision);
      return changed('notification', notification, { state: 'acknowledged', acknowledgedAt: now() });
    }
    if (action === 'schedule.acknowledge') {
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const schedule = this.get('schedule', p.id); this.nodeOnly(actor, schedule.definition.nodeId); this.revision(schedule, p.expectedRevision);
      return this.save('schedule', { ...schedule, appliedRevision: schedule.revision, appliedAt: now() });
    }
    if (action === 'schedule.admit') {
      fields(p, ['id', 'scheduleId', 'definitionRevision', 'intendedAt', 'targetAgentId', 'bindingId', 'conversationId', 'runId'],
        ['id', 'scheduleId', 'definitionRevision', 'intendedAt', 'targetAgentId', 'bindingId', 'conversationId', 'runId']);
      const schedule = this.get('schedule', p.scheduleId);
      this.nodeOnly(actor, schedule.definition.nodeId); this.revision(schedule, p.definitionRevision);
      requireValue(schedule.definition.enabled && !schedule.cancelled && schedule.appliedRevision === schedule.revision &&
        (!schedule.transfer || schedule.transfer.state === 'completed') &&
        (!schedule.definition.expiresAt || Date.parse(schedule.definition.expiresAt) > Date.now()),
      'schedule_inactive', 'Only the current acknowledged active schedule can admit a headless run', 409);
      requireValue(Number.isFinite(Date.parse(p.intendedAt)) && p.id === `occurrence_${digest([p.scheduleId, p.intendedAt])}` &&
        p.runId === `run_${digest(p.id)}` && validId(p.bindingId) && validId(p.conversationId),
      'invalid_occurrence', 'Exact deterministic scheduled occurrence and run required');
      const agent = this.get('agent', p.targetAgentId);
      requireValue(typeof agent.headlessSetupId === 'string', 'headless_scope_mismatch', 'Scheduled headless admission requires a registered headless setup', 403);
      const { setup, grant } = headlessAuthority(this, actor, agent.headlessSetupId);
      requireValue(agent.nodeId === actor.id && agent.headlessSetupId && schedule.definition.targetAgentId === agent.id &&
        grant.schedule.id === schedule.id && setup.state === 'ready' && setup.agentId === agent.id &&
        setup.bindingId === p.bindingId && setup.sessionId === p.conversationId && agent.conversationId === p.conversationId,
      'headless_scope_mismatch', 'Schedule, grant, worker, binding and native session must match', 403);
      requireValue(!this.get('occurrence', p.id, false), 'occurrence_terminal', 'An already published occurrence cannot be restarted', 409);
      requireValue(!setup.connectionRebind?.readyAt || Date.parse(p.intendedAt) > Date.parse(setup.connectionRebind.readyAt),
        'headless_occurrence_stale', 'Connection recovery admits only new cron ticks after readiness, never earlier business work', 409);
      const previous = this.get('execution', p.id, false);
      if (previous) {
        requireValue(previous.headlessScheduled && previous.scheduleId === p.scheduleId && previous.definitionRevision === p.definitionRevision &&
          previous.runId === p.runId && previous.bindingId === p.bindingId && previous.targetAgentId === p.targetAgentId &&
          previous.targetConversationId === p.conversationId && previous.state === 'accepted' && !previous.cancellationRequested,
        'occurrence_identity_changed', 'Existing scheduled execution cannot change or restart', 409);
        return previous;
      }
      requireValue(!setup.contract || setup.contract.revision === setup.appliedContractRevision,
        'contract_activation_pending', 'Approved instructions must be acknowledged by the node before new admission', 409);
      const { originAgentId, originNodeId } = headlessRequester(this, setup, grant, schedule);
      const execution = created('execution', { id: p.id, taskId: null, scheduleId: schedule.id, definitionRevision: schedule.revision,
        intendedAt: p.intendedAt, targetAgentId: agent.id, targetNodeId: actor.id, targetConversationId: p.conversationId,
        bindingId: p.bindingId, runId: p.runId, instructions: schedule.definition.instructions, reviewPolicy: schedule.definition.reviewPolicy ?? 'none',
        responsibleUserId: this.owner, originAgentId, originNodeId, state: 'accepted',
        localOccurrence: true, headlessScheduled: true, allowDelegation: true, childWaitTimeoutSeconds: DEFAULT_CHILD_WAIT_TIMEOUT_SECONDS,
        grantRevision: grant.revision, contractRevision: setup.appliedContractRevision ?? 0,
        ...(setup.contract ? { contractDigest: setup.contract.digest } : {}), cancellationRequested: false });
      this.event('execution.schedule_admitted', execution, actor, p.id);
      return execution;
    }
    if (['schedule.publish', 'schedule.fail'].includes(action)) {
      const failed = action === 'schedule.fail';
      const required = ['id', 'scheduleId', 'definitionRevision', 'intendedAt', 'evidence',
        ...(failed ? ['reason'] : ['candidate', 'summary'])];
      fields(p, [...required, ...(failed ? ['failure'] : [])], required);
      if (p.failure !== undefined) {
        fields(p.failure, ['stage', 'code', 'message']);
        requireValue(['context', 'native', 'admission'].includes(p.failure.stage) && typeof p.failure.code === 'string' &&
          /^[a-z][a-z0-9_]{0,95}$/.test(p.failure.code), 'invalid_failure', 'Safe structured failure required');
        string(p.failure.message, 'failure.message', 512);
      }
      const schedule = this.get('schedule', p.scheduleId);
      requireValue(p.definitionRevision <= schedule.revision && p.definitionRevision > 0 && Number.isFinite(Date.parse(p.intendedAt)),
        'invalid_occurrence', 'Recorded schedule revision and instant required');
      const installation = this.scheduleRevision(schedule.id, p.definitionRevision);
      this.nodeOnly(actor, installation?.definition.nodeId);
      requireValue(installation?.definition.nodeId === actor.id, 'invalid_occurrence', 'Installed definition evidence required');
      requireValue(p.id === `occurrence_${digest([p.scheduleId, p.intendedAt])}`, 'invalid_occurrence', 'Occurrence identity does not match schedule/instant');
      if (failed) string(p.reason, 'reason', 2000);
      else { string(p.summary, 'summary'); string(p.candidate, 'candidate', 512); }
      string(p.evidence, 'evidence', 4000);
      const occurrence = created('occurrence', { ...p, nodeId: actor.id, definition: installation.definition,
        state: failed ? 'failed' : installation.definition.reviewPolicy === 'human' ? 'in_review' : 'completed' });
      const execution = this.get('execution', p.id, false);
      if (execution) {
        const expiredChildWait = failed && p.reason === 'scheduled_child_wait_timeout' && execution.state === 'waiting_children' && childWaitExpired(execution);
        requireValue(execution.localOccurrence && execution.targetNodeId === actor.id && (execution.state === 'accepted' || expiredChildWait) && !execution.cancellationRequested,
          'occurrence_ineligible', 'Materialised scheduled work is no longer active');
        if (failed) cancelCollaborationChildren(execution, p.reason);
        else if (execution.headlessScheduled) requireValue(this.all('execution').every(child => child.parentExecutionId !== execution.id || childTerminal(child)),
          'execution_blocked', 'Active peer work prevents submission');
        const settled = changed('execution', execution, { state: occurrence.state,
          ...(failed ? { failure: { reason: p.reason, evidence: p.evidence, ...(p.failure ? { diagnostic: p.failure } : {}) } } : {
            result: { candidate: p.candidate, summary: p.summary, evidence: p.evidence, digest: digest({ candidate: p.candidate, summary: p.summary }),
              sequence: this.highWaterSeq() + 1 } }) });
        this.event(failed ? 'execution.scheduled_failure' : 'execution.scheduled_result', settled, actor, occurrence.id);
        taskDisposition(execution.taskId, failed ? 'blocked' : occurrence.state === 'in_review' ? 'in_review' : 'done', occurrence.id);
        occurrence.executionId = execution.id;
        this.save('occurrence', occurrence);
      }
      this.notifyRunResult(occurrence, actor);
      return occurrence;
    }
    if (action === 'artifact.attach') {
      fields(p, ['id', 'executionId', 'expectedRevision', 'runId', 'resultDigest', 'candidate', 'url', 'sha256', 'kind'],
        ['id', 'executionId', 'expectedRevision', 'runId', 'resultDigest', 'candidate', 'url', 'sha256', 'kind']);
      const e = this.get('execution', p.executionId); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      requireValue(e.result?.candidate === p.candidate && e.result.digest === p.resultDigest && e.runId === p.runId &&
        ['in_review', 'completed'].includes(e.state), 'stale_candidate', 'Artifact must bind exact published run and result');
      let url;
      try { url = new URL(p.url); } catch {}
      requireValue(typeof p.url === 'string' && p.url.length <= 4096 && url && url.protocol === 'https:' && url.hostname &&
        !url.username && !url.password && typeof p.sha256 === 'string' && /^[0-9a-f]{64}$/.test(p.sha256) &&
        ['git_commit', 'file', 'report'].includes(p.kind), 'invalid_artifact', 'HTTPS artifact and explicit content digest required');
      return created('artifact', { ...p, taskId: e.taskId, authorNodeId: actor.id, resultDigest: e.result.digest });
    }
    if (action === 'schedule.ask') {
      fields(p, ['id', 'occurrenceId', 'scheduleId', 'definitionRevision', 'intendedAt', 'bindingId', 'runId', 'prompt', 'humanRequired', 'targetAgentId'],
        ['id', 'occurrenceId', 'scheduleId', 'definitionRevision', 'intendedAt', 'bindingId', 'runId', 'prompt']);
      const installation = this.scheduleRevision(p.scheduleId, p.definitionRevision);
      requireValue(installation && installation.definition.intent !== 'reminder' &&
        p.occurrenceId === `occurrence_${digest([p.scheduleId, p.intendedAt])}` && validId(p.bindingId) && validId(p.runId),
        'invalid_occurrence', 'Exact installed execution occurrence required');
      this.nodeOnly(actor, installation.definition.nodeId);
      const selectedAgentId = installation.definition.targetFolder ? p.targetAgentId : installation.definition.targetAgentId;
      const selectedAgent = this.get('agent', selectedAgentId);
      requireValue(selectedAgent.nodeId === actor.id && !selectedAgent.capabilities.includes('observation_only') &&
        (!installation.definition.targetFolder || selectedAgent.directory === installation.definition.targetFolder),
      'target_not_enrolled', 'Scheduled occurrence must use an enrolled target inside its authorised scope');
      let execution = this.get('execution', p.occurrenceId, false);
      if (!execution) {
        const task = created('task', { id: `task_${p.occurrenceId}`, title: `Scheduled: ${p.scheduleId}`, description: installation.definition.instructions,
          status: 'in_progress', priority: 'medium', labels: [], dependencies: [], parentId: null, responsibleUserId: this.owner });
        this.event('task.create', task, actor, p.occurrenceId);
        execution = created('execution', { id: p.occurrenceId, taskId: task.id, targetNodeId: actor.id,
          targetAgentId: selectedAgentId, instructions: installation.definition.instructions,
          bindingId: p.bindingId, runId: p.runId, state: 'accepted', localOccurrence: true,
          reviewPolicy: installation.definition.reviewPolicy ?? 'none', responsibleUserId: this.owner, cancellationRequested: false });
        this.event('execution.schedule_materialised', execution, actor, p.occurrenceId);
      }
      if (!execution.taskId) {
        const task = created('task', { id: `task_${p.occurrenceId}`, title: `Scheduled: ${p.scheduleId}`, description: installation.definition.instructions,
          status: 'in_progress', priority: 'medium', labels: [], dependencies: [], parentId: null, responsibleUserId: this.owner });
        this.event('task.create', task, actor, p.occurrenceId);
        execution = changed('execution', execution, { taskId: task.id });
      }
      requireValue(execution.runId === p.runId && execution.bindingId === p.bindingId && execution.targetAgentId === selectedAgentId,
        'occurrence_identity_changed', 'Scheduled run identity changed');
      const question = this.apply(actor, 'question.ask', { id: p.id, executionId: execution.id, expectedRevision: execution.revision,
        prompt: p.prompt, blocking: true, humanRequired: p.humanRequired ?? true });
      this.event('question.ask', question, actor, p.id);
      return question;
    }
    if (action === 'task.create') {
      // Node-originated capture needs an explicit scoped grant, not operator powers.
      if (!authority.interactiveRequest && !authority.headlessSetup && !authority.headlessTask) this.ownerOnly(actor);
      fields(p, ['id', 'reference', 'title', 'description', 'status', 'priority', 'parentId', 'dependencies', 'labels', 'externalReference'], ['title']);
      if (p.reference !== undefined) authoriseTaskReference(this, actor, p.reference);
      if (p.externalReference) {
        const identity = this.referenceIdentity(p.externalReference);
        const previous = this.get('reference', identity, false);
        if (previous) {
          requireValue(same(previous.reference, p.externalReference), 'reference_conflict', 'External reference metadata changed');
          const existing = this.get('task', previous.taskId);
          requireValue(p.reference === undefined || p.reference === existing.reference, 'task_reference_conflict', 'Source task already has a different primary reference', 409);
          requireValue(p.id === undefined || !this.get('task', p.id, false) || p.id === existing.id, 'identity_conflict', 'Supplied native ID identifies another task', 409);
          return existing;
        }
      }
      string(p.title, 'title', 512);
      const createdByAgentId = authority.headlessTaskAgentId ?? authority.interactiveRequest?.requesterAgentId;
      const task = { ...p, id: p.id ?? `task_${randomUUID()}`, description: p.description ?? '', status: p.status ?? 'todo', priority: p.priority ?? 'medium',
        parentId: p.parentId ?? null, dependencies: p.dependencies ?? [], labels: p.labels ?? [], responsibleUserId: this.owner,
        ...(createdByAgentId ? { createdByAgentId } : {}) };
      this.validateTask(task);
      const receipt = created('task', task);
      if (p.externalReference) {
        this.save('reference', { id: this.referenceIdentity(p.externalReference), taskId: receipt.id,
          revision: 1, reference: p.externalReference });
        receipt.references = [p.externalReference];
        this.save('task', receipt);
      }
      return receipt;
    }
    if (action === 'task.update') {
      fields(p, ['id', 'expectedRevision', 'changes', 'comment'], ['id', 'expectedRevision', 'changes']);
      fields(p.changes, ['title', 'description', 'status', 'priority', 'parentId', 'dependencies', 'labels', 'blocked']);
      const task = this.get('task', p.id); this.revision(task, p.expectedRevision);
      const execution = actor.type !== 'user' && !authority.headlessTask && this.all('execution').find(e => e.taskId === task.id && e.targetNodeId === actor.id &&
        e.state === 'accepted' && !e.cancellationRequested);
      if (actor.type !== 'user' && !authority.headlessTask) {
        requireValue(execution, 'forbidden', 'Node needs an accepted execution for task mutation', 403);
      }
      const next = { ...task, ...p.changes };
      if (p.changes.blocked !== undefined) {
        requireValue(next.status === 'blocked', 'invalid_request', 'Blocker details require blocked status');
        fields(p.changes.blocked, ['owner', 'action'], []);
        if (p.changes.blocked.owner !== undefined) string(p.changes.blocked.owner, 'blocked.owner', 256);
        if (p.changes.blocked.action !== undefined) string(p.changes.blocked.action, 'blocked.action', 2000);
      }
      this.validateTask(next);
      if (next.status === 'done') {
        requireValue(next.dependencies.every(id => this.get('task', id).status === 'done') &&
          !this.all('task').some(child => child.parentId === task.id && !terminal(child)) &&
          !this.all('question').some(q => q.taskId === task.id && q.status === 'open' && q.blocking),
        'task_blocked', 'Dependencies, children or questions remain open', 409);
        requireValue(!this.all('execution').some(e => e.taskId === task.id && !['completed', 'cancelled', 'rejected', 'failed'].includes(e.state)),
          'execution_unsettled', 'Execution must settle before task completion', 409);
        const latest = this.all('execution').filter(e => e.taskId === task.id && e.result)
          .sort((a, b) => (b.result.sequence ?? 0) - (a.result.sequence ?? 0))[0];
        requireValue(!latest || latest.state === 'completed' && (latest.reviewPolicy === 'none' || latest.review?.decision === 'accept'),
          'acceptance_required', 'Latest submitted result must complete its recorded review policy', 409);
      }
      const updated = changed('task', task, { ...p.changes, ...(task.blocked && next.status !== 'blocked' ? { blocked: null } : {}) });
      if (updated.status === 'cancelled' && task.status !== 'cancelled') {
        for (const execution of this.all('execution').filter(e => e.taskId === task.id &&
          !['completed', 'cancelled', 'failed', 'rejected'].includes(e.state))) {
          const cancelled = changed('execution', execution, { cancellationRequested: true,
            cancellationReason: 'Task cancelled by its responsible owner', ...(execution.state === 'requested' ? { state: 'cancelled' } : {}) });
          this.event('execution.cancel', cancelled, actor, task.id);
        }
      }
      if (p.comment !== undefined) {
        string(p.comment, 'comment', 16000);
        const comment = created('comment', { id: `comment_${randomUUID()}`, taskId: task.id, body: p.comment,
          author: { type: actor.type, id: actor.id, ...(execution ? { agentId: execution.targetAgentId } : {}) } });
        this.event('comment.create', comment, actor, task.id);
      }
      return updated;
    }
    if (action === 'comment.create') {
      fields(p, ['id', 'taskId', 'body'], ['id', 'taskId', 'body']); this.get('task', p.taskId); string(p.body, 'body');
      const execution = actor.type !== 'user' && !authority.headlessTask && this.all('execution').find(e => e.taskId === p.taskId && e.targetNodeId === actor.id &&
        e.state === 'accepted' && !e.cancellationRequested);
      if (actor.type !== 'user' && !authority.headlessTask) requireValue(execution, 'forbidden', 'Comments require current in-scope execution', 403);
      const agentId = authority.headlessTaskAgentId ?? (execution ? execution.targetAgentId : null);
      return created('comment', { ...p, author: { type: actor.type, id: actor.id, ...(agentId ? { agentId } : {}) } });
    }
    if (action === 'reference.attach') {
      if (!authority.headlessTask) this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'reference'], ['id', 'expectedRevision', 'reference']);
      const task = this.get('task', p.id); this.revision(task, p.expectedRevision);
      const id = this.referenceIdentity(p.reference);
      const previous = this.get('reference', id, false);
      requireValue(!previous || previous.taskId === task.id && same(previous.reference, p.reference),
        'reference_conflict', 'External identity already attached or metadata changed');
      if (previous) return task;
      this.save('reference', { id, revision: 1, taskId: task.id, reference: p.reference });
      return changed('task', task, { references: [...(task.references ?? []), p.reference] });
    }
    if (action === 'execution.request') {
      fields(p, ['id', 'taskId', 'taskRevision', 'originAgentId', 'originConversation', 'targetAgentId', 'instructions', 'reviewPolicy', 'allowDelegation', 'collaboration', 'monitor'],
        ['id', 'taskId', 'taskRevision', 'targetAgentId', 'instructions']);
      const task = this.get('task', p.taskId); this.revision(task, p.taskRevision);
      requireValue(!terminal(task), 'task_terminal', 'Cannot execute terminal task', 409);
      requireValue(task.status !== 'in_review' && !this.all('question').some(q => q.taskId === task.id && q.status === 'open' && q.blocking),
        'task_waiting', 'Resolve pending review/questions before a fresh execution');
      if (!authority.interactiveRequest && !authority.headlessSetup) this.ownerOnly(actor);
      if (p.originAgentId) this.get('agent', p.originAgentId);
      if (p.originConversation !== undefined) string(p.originConversation, 'originConversation', 512);
      const target = this.get('agent', p.targetAgentId);
      if (target.headlessSetupId) {
        const setup = this.get('headless_setup', target.headlessSetupId);
        requireValue(!setup.connectionRebind || setup.state === 'ready' || authority.headlessSetup?.id === setup.id,
          'headless_not_ready', 'Finish connection readiness before requesting new business work');
        requireValue(!setup.contract || setup.contract.revision === setup.appliedContractRevision,
          'contract_activation_pending', 'Finish instruction activation before requesting new headless work');
      }
      requireValue(!target.capabilities.includes('observation_only'), 'target_not_enrolled', 'Observed conversation has no execution binding');
      requireValue(p.allowDelegation === undefined || typeof p.allowDelegation === 'boolean', 'invalid_request', 'Delegation grant must be boolean');
      requireValue(actor.type === 'user' || !p.allowDelegation, 'forbidden', 'Only human may grant fresh delegation scope', 403);
      let collaboration;
      if (p.collaboration !== undefined) {
        requireValue(p.allowDelegation === true && !p.monitor, 'invalid_collaboration', 'Collaboration requires human-authorised delegation and cannot be a monitor');
        const budget = collaborationRequest(p.collaboration);
        for (const id of budget.peerAgentIds) {
          const peer = this.get('agent', id);
          requireValue(id !== target.id && peer.ownerId === target.ownerId && !peer.capabilities.includes('observation_only'),
            'invalid_collaboration', 'Collaboration peers must be independent enrolled agents with the same owner');
        }
        collaboration = { ...budget, deadline: new Date(Date.now() + budget.timeoutSeconds * 1000).toISOString() };
      }
      string(p.instructions, 'instructions');
      requireValue(['none', 'human'].includes(p.reviewPolicy ?? 'none'), 'unsupported_policy', 'Use none or human review');
      if (p.monitor) {
        fields(p.monitor, ['startsAt', 'endsAt', 'intervalSec'], ['startsAt', 'endsAt', 'intervalSec']);
        requireValue(Number.isFinite(Date.parse(p.monitor.startsAt)) && Date.parse(p.monitor.endsAt) > Date.parse(p.monitor.startsAt) &&
          Number.isSafeInteger(p.monitor.intervalSec) && p.monitor.intervalSec > 0, 'invalid_monitor', 'Explicit bounded monitoring window required');
      }
      requireValue(!this.all('execution').some(e => e.taskId === task.id && !['completed', 'cancelled', 'rejected', 'failed'].includes(e.state)),
        'task_busy', 'Task already has an outstanding execution', 409);
      return created('execution', { ...p, ...(collaboration ? { collaboration } : {}), targetNodeId: target.nodeId, reviewPolicy: p.reviewPolicy ?? 'none',
        targetConversationId: target.standingGrant ? null : target.conversationId ?? null, targetBindingRevision: target.standingGrant ? null : target.bindingRevision ?? null,
        responsibleUserId: this.owner, state: 'requested', originNodeId: p.originAgentId ? this.get('agent', p.originAgentId).nodeId : null,
        cancellationRequested: false });
    }
    if (action === 'review.grant') {
      this.ownerOnly(actor);
      fields(p, ['id', 'parentExecutionId', 'reviewerAgentId'], ['id', 'parentExecutionId', 'reviewerAgentId']);
      const parent = this.get('execution', p.parentExecutionId);
      requireValue(parent.targetAgentId === p.reviewerAgentId && parent.reviewPolicy === 'human' && !parent.parentExecutionId &&
        !parent.cancellationRequested && !['completed', 'cancelled', 'failed', 'rejected'].includes(parent.state),
        'invalid_review_grant', 'Human-reviewed root must belong to the named reviewer');
      return created('review_grant', { ...p, state: 'active', ownerId: this.owner });
    }
    if (action === 'review.revoke') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const grant = this.get('review_grant', p.id); this.revision(grant, p.expectedRevision);
      return changed('review_grant', grant, { state: 'revoked' });
    }
    if (action === 'execution.delegate') {
      fields(p, ['id', 'parentExecutionId', 'expectedRevision', 'taskId', 'title', 'instructions', 'targetAgentId', 'reviewPolicy', 'reviewGrantId'],
        ['id', 'parentExecutionId', 'expectedRevision', 'taskId', 'title', 'instructions', 'targetAgentId']);
      const parent = this.get('execution', p.parentExecutionId); this.nodeOnly(actor, parent.targetNodeId); this.revision(parent, p.expectedRevision);
      requireValue(parent.state === 'accepted' && (parent.allowDelegation || parent.headlessScheduled) && !parent.parentExecutionId &&
        !parent.cancellationRequested && (parent.taskId == null || !terminal(this.get('task', parent.taskId))),
        'delegation_not_authorised', 'Current parent execution needs an explicit delegation grant', 403);
      string(p.title, 'title', 512); string(p.instructions, 'instructions');
      const target = this.get('agent', p.targetAgentId);
      requireValue(!target.capabilities.includes('observation_only'), 'target_not_enrolled', 'Observed conversation has no execution binding');
      if (parent.collaboration) {
        requireValue(Date.now() < Date.parse(parent.collaboration.deadline), 'collaboration_deadline', 'Collaboration deadline reached', 409);
        requireValue(parent.collaboration.peerAgentIds.includes(target.id), 'collaboration_peer_not_allowed', 'Use a peer selected in the original handover', 403);
      }
      const maxRounds = parent.collaboration?.maxRounds ?? 16;
      requireValue(this.all('execution').filter(e => e.parentExecutionId === parent.id).length < maxRounds,
        'collaboration_round_limit', 'The authorised peer-round budget is exhausted', 409);
      requireValue(target.id !== parent.targetAgentId && target.ownerId === this.get('agent', parent.targetAgentId).ownerId &&
        ['none', 'human', 'agent'].includes(p.reviewPolicy ?? 'none'),
        'invalid_delegation', 'Independent target and supported review policy required');
      const task = { id: p.taskId, title: p.title, description: p.instructions, status: 'todo', priority: 'medium',
        parentId: parent.taskId ?? null, dependencies: [], labels: [], responsibleUserId: this.owner, createdByAgentId: parent.targetAgentId };
      this.validateTask(task);
      const child = created('task', task);
      this.event('task.create', child, actor, p.id);
      return created('execution', { id: p.id, taskId: child.id, taskRevision: child.revision, originAgentId: parent.targetAgentId,
        originNodeId: actor.id, parentExecutionId: parent.id, parentRunId: parent.runId, targetAgentId: target.id, targetNodeId: target.nodeId,
        targetConversationId: target.standingGrant ? null : target.conversationId ?? null, targetBindingRevision: target.standingGrant ? null : target.bindingRevision ?? null,
        instructions: p.instructions, reviewPolicy: p.reviewPolicy ?? 'none',
        ...(parent.collaboration ? { collaborationDeadline: parent.collaboration.deadline } : {}),
        allowDelegation: false,
        responsibleUserId: this.owner, state: 'requested', cancellationRequested: false });
    }
    if (action === 'execution.wait_children') {
      fields(p, ['id', 'expectedRevision', 'childExecutionIds'], ['id', 'expectedRevision', 'childExecutionIds']);
      const parent = this.get('execution', p.id); this.nodeOnly(actor, parent.targetNodeId); this.revision(parent, p.expectedRevision);
      requireValue(parent.state === 'accepted' && !parent.cancellationRequested && Array.isArray(p.childExecutionIds) &&
        p.childExecutionIds.length > 0 && p.childExecutionIds.length <= 64 && new Set(p.childExecutionIds).size === p.childExecutionIds.length,
        'invalid_child_wait', 'Current parent and bounded child set required');
      for (const id of p.childExecutionIds) requireValue(this.get('execution', id).parentExecutionId === parent.id,
        'invalid_child_wait', 'Wait references unrelated execution');
      requireValue(scheduledWaitAvailable(parent), 'scheduled_wait_limit', 'Scheduled continuation budget is exhausted', 409);
      return changed('execution', parent, { state: 'waiting_children', childExecutionIds: [...p.childExecutionIds].sort(),
        ...(parent.headlessScheduled ? { automaticWaitCount: (parent.automaticWaitCount ?? 0) + 1,
          childWaitDeadline: new Date(Date.now() + (parent.childWaitTimeoutSeconds ?? DEFAULT_CHILD_WAIT_TIMEOUT_SECONDS) * 1000).toISOString() } : {}) });
    }
    if (action === 'execution.delay') {
      fields(p, ['id', 'expectedRevision', 'until', 'reason'], ['id', 'expectedRevision', 'until', 'reason']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      // The node validates a scheduled delay at staging; native settlement or a
      // disconnected outbox may arrive after that instant. It is then due already.
      requireValue(e.state === 'accepted' && !e.cancellationRequested && Number.isFinite(Date.parse(p.until)) &&
        (e.headlessScheduled || Date.parse(p.until) > Date.now()),
        'invalid_delay', 'Future continuation time and current execution required');
      string(p.reason, 'reason', 2000);
      requireValue(scheduledWaitAvailable(e), 'scheduled_wait_limit', 'Scheduled continuation budget is exhausted', 409);
      return changed('execution', e, { state: 'waiting_time', nextCheckAt: new Date(p.until).toISOString(), delayReason: p.reason,
        ...(e.headlessScheduled ? { automaticWaitCount: (e.automaticWaitCount ?? 0) + 1 } : {}) });
    }
    if (action === 'execution.monitor_result') {
      fields(p, ['id', 'expectedRevision', 'candidate', 'summary', 'evidence'], ['id', 'expectedRevision', 'candidate', 'summary', 'evidence']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      requireValue(e.monitor && e.state === 'accepted' && !e.cancellationRequested && Date.now() < Date.parse(e.monitor.endsAt),
        'monitor_expired', 'Current in-window standing monitor required');
      string(p.candidate, 'candidate', 512); string(p.summary, 'summary'); string(p.evidence, 'evidence', 4000);
      const result = { id: `monitor_result_${digest([e.id, e.runId])}`, revision: 1, executionId: e.id, taskId: e.taskId,
        candidate: p.candidate, summary: p.summary, evidence: p.evidence, runId: e.runId, at: now(),
        reviewPolicy: e.reviewPolicy, state: e.reviewPolicy === 'human' ? 'in_review' : 'completed' };
      this.save('monitor_result', result);
      this.event('monitor.result', result, actor, e.id);
      return changed('execution', e, { state: e.reviewPolicy === 'human' ? 'monitor_review' : 'waiting_time',
        monitorResultId: result.id, nextCheckAt: new Date(Math.min(Date.now() + e.monitor.intervalSec * 1000, Date.parse(e.monitor.endsAt))).toISOString() });
    }
    if (action === 'execution.monitor_review') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'candidate', 'decision', 'reason'], ['id', 'expectedRevision', 'candidate', 'decision', 'reason']);
      const e = this.get('execution', p.id); this.revision(e, p.expectedRevision);
      requireValue(e.state === 'monitor_review' && !e.cancellationRequested && !terminal(this.get('task', e.taskId)), 'review_ineligible', 'Pending monitor review required');
      const result = this.get('monitor_result', e.monitorResultId);
      requireValue(result.candidate === p.candidate && ['accept', 'reject'].includes(p.decision), 'stale_candidate', 'Exact monitor candidate required');
      string(p.reason, 'reason', 4000);
      const reviewed = changed('monitor_result', result, { state: p.decision === 'accept' ? 'completed' : 'rejected',
        review: { decision: p.decision, reason: p.reason, userId: actor.id, at: now() } });
      this.event('monitor.review', reviewed, actor, e.id);
      return changed('execution', e, { state: p.decision === 'accept' ? 'waiting_time' : 'monitor_blocked' });
    }
    if (action === 'execution.check_time') {
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      requireValue(e.state === 'waiting_time' && !e.cancellationRequested && Date.now() >= Date.parse(e.nextCheckAt),
        'continuation_not_due', 'Delayed continuation is not due');
      const continuationId = digest([e.id, e.nextCheckAt, e.revision]);
      return changed('execution', e, { state: 'continuation_ready', timeContinuationId: continuationId, continuationId });
    }
    if (action === 'execution.review_children') {
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const parent = this.get('execution', p.id); this.nodeOnly(actor, parent.targetNodeId); this.revision(parent, p.expectedRevision);
      requireValue(parent.state === 'waiting_children' && !parent.cancellationRequested, 'invalid_child_wait', 'Waiting parent required');
      const children = parent.childExecutionIds.map(id => this.get('execution', id));
      const ready = children.filter(child => child.state === 'in_review' && child.reviewPolicy === 'agent');
      requireValue(ready.length > 0, 'review_not_ready', 'No opted-in candidates ready');
      const fingerprint = digest(ready.map(child => [child.id, child.revision, child.result.digest]));
      requireValue(parent.reviewWakeFingerprint !== fingerprint, 'review_already_notified', 'These candidates were already offered for review');
      const continuationId = digest([parent.id, parent.revision, fingerprint]);
      return changed('execution', parent, { state: 'continuation_ready', reviewWakeFingerprint: fingerprint,
        childContinuationId: continuationId, continuationId });
    }
    if (action === 'execution.check_children') {
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const parent = this.get('execution', p.id); this.nodeOnly(actor, parent.targetNodeId); this.revision(parent, p.expectedRevision);
      requireValue(parent.state === 'waiting_children' && !parent.cancellationRequested, 'invalid_child_wait', 'Waiting parent required');
      const children = parent.childExecutionIds.map(id => this.get('execution', id));
      const pending = children.filter(child => !childTerminal(child) || child.state === 'completed' && !child.result);
      if (pending.length) {
        requireValue(childWaitExpired(parent), 'children_pending', 'Required peer executions must return a result or a terminal failure', 409);
        const { id, scheduleId, definitionRevision, intendedAt } = parent;
        const reason = 'scheduled_child_wait_timeout';
        const occurrence = this.apply(actor, 'schedule.fail', { id, scheduleId, definitionRevision, intendedAt, reason,
          evidence: `Child wait expired at ${parent.childWaitDeadline ?? now()}. Outstanding: ${pending.map(child => `${child.id} (${child.state})`).join(', ')}`.slice(0, 4000),
          failure: { stage: 'admission', code: reason, message: 'Scheduled child wait expired before all peer executions returned.' } });
        this.event('schedule.fail', occurrence, actor, id);
        return this.get('execution', id);
      }
      const continuationId = digest([parent.id, parent.revision, children.map(child => [child.id, child.revision, child.state, child.result?.digest ?? null])]);
      return changed('execution', parent, { state: 'continuation_ready', childContinuationId: continuationId, continuationId,
        childOutcome: children.every(child => child.state === 'completed') ? 'completed' : 'partial_failure' });
    }
    if (action === 'execution.collaboration_timeout') {
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      const root = e.collaboration ? e : e.parentExecutionId ? this.get('execution', e.parentExecutionId) : null;
      requireValue(root?.collaboration && Date.now() >= Date.parse(root.collaboration.deadline) && !childTerminal(e) && !e.result,
        'collaboration_not_expired', 'Only an expired collaborative execution without a submitted result may time out', 409);
      const reason = 'Collaboration deadline reached';
      cancelCollaborationChildren(e, reason);
      return changed('execution', e, { cancellationRequested: true, cancellationReason: reason,
        ...(e.state === 'requested' ? { state: 'cancelled' } : {}) });
    }
    if (action === 'execution.admit') {
      fields(p, ['id', 'expectedRevision', 'bindingId', 'runId'], ['id', 'expectedRevision', 'bindingId', 'runId']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      const target = this.get('agent', e.targetAgentId);
      let contractPin = {};
      if (target.headlessSetupId) {
        const { setup } = headlessAuthority(this, actor, target.headlessSetupId);
        // Requests already committed before approval must drain at the old
        // revision. New requests and cron admissions are fenced separately.
        const appliedDigest = setup.contract && setup.contract.revision === setup.appliedContractRevision ? setup.contract.digest : setup.contractActivation?.previousDigest;
        contractPin = { contractRevision: setup.appliedContractRevision ?? 0, ...(appliedDigest ? { contractDigest: appliedDigest } : {}) };
      }
      requireValue(!target.standingGrant || p.bindingId === target.bindingId,
        'stale_binding', 'Admission must use the designated receiver', 409);
      requireValue(!e.targetConversationId || target.conversationId === e.targetConversationId, 'target_conversation_replaced', 'Advertised execution target changed');
      requireValue(e.state === 'requested' && !e.cancellationRequested && !terminal(this.get('task', e.taskId)), 'execution_ineligible', 'Execution no longer eligible', 409);
      if (e.monitor) requireValue(Date.now() >= Date.parse(e.monitor.startsAt) && Date.now() < Date.parse(e.monitor.endsAt),
        'monitor_expired', 'Standing monitor is outside its admission window');
      this.revision(this.get('task', e.taskId), e.taskRevision);
      requireValue(this.get('task', e.taskId).dependencies.every(id => this.get('task', id).status === 'done'),
        'dependencies_pending', 'Dependencies are not complete', 409);
      requireValue(validId(p.bindingId) && validId(p.runId), 'invalid_request', 'Exact binding and run required');
      taskDisposition(e.taskId, 'in_progress', e.id);
      return changed('execution', e, { state: 'accepted', bindingId: p.bindingId, runId: p.runId, ...contractPin,
        ...(target.standingGrant ? { targetConversationId: target.conversationId, targetBindingRevision: target.bindingRevision } : {}) });
    }
    if (action === 'execution.monitor_end') {
      fields(p, ['id', 'expectedRevision'], ['id', 'expectedRevision']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId);
      // Ending the immutable installed window is monotonic. A concurrent progress
      // receipt must not defeat its expiry cancellation request.
      requireValue(Number.isSafeInteger(p.expectedRevision) && p.expectedRevision <= e.revision, 'stale_revision', 'Valid observed monitor revision required');
      requireValue(e.monitor && Date.now() >= Date.parse(e.monitor.endsAt), 'monitor_not_expired', 'Monitor window has not ended');
      requireValue(!['completed', 'cancelled', 'failed', 'rejected'].includes(e.state), 'execution_terminal', 'Monitor already ended');
      return changed('execution', e, { cancellationRequested: true, cancellationReason: 'Standing monitoring window ended',
        ...(e.state === 'requested' ? { state: 'cancelled' } : {}) });
    }
    if (action === 'execution.cancel') {
      fields(p, ['id', 'expectedRevision', 'reason'], ['id', 'expectedRevision', 'reason']);
      const e = this.get('execution', p.id); this.revision(e, p.expectedRevision); string(p.reason, 'reason', 2000);
      if (actor.type !== 'user' && actor.id !== e.originNodeId) forbidden('Only requester or human may request cancellation');
      requireValue(!['completed', 'rejected', 'failed', 'cancelled'].includes(e.state), 'execution_terminal', 'Execution has already ended');
      cancelCollaborationChildren(e, p.reason);
      return changed('execution', e, { cancellationRequested: true, cancellationReason: p.reason,
        ...(e.state === 'requested' ? { state: 'cancelled' } : {}) });
    }
    if (action === 'execution.handback') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'reason', 'taskRevision'], ['id', 'expectedRevision', 'reason']);
      const e = this.get('execution', p.id); this.revision(e, p.expectedRevision); string(p.reason, 'reason', 2000);
      if (p.taskRevision !== undefined) {
        const task = this.get('task', e.taskId); this.revision(task, p.taskRevision);
        requireValue(!terminal(task), 'task_terminal', 'A task already closed by the human is not returned to Todo');
      }
      requireValue(!['completed', 'cancelled', 'failed', 'rejected', 'in_review', 'monitor_review'].includes(e.state) && !e.result,
        'execution_terminal', 'Review or terminal outcomes are not discarded by administrative handback');
      requireValue(!this.all('execution').some(child => child.parentExecutionId === e.id && !['completed', 'cancelled', 'failed', 'rejected'].includes(child.state)),
        'child_work_pending', 'Inspect and withdraw outstanding child assignments separately');
      for (const q of this.all('question').filter(q => q.executionId === e.id && q.status === 'open')) {
        const closed = changed('question', q, { status: 'superseded', closedByUserId: actor.id, closeReason: p.reason });
        this.event('question.close', closed, actor, e.id);
      }
      taskDisposition(e.taskId, 'todo', e.id);
      return changed('execution', e, { state: 'cancelled', cancellationRequested: true, cancellationReason: p.reason,
        administrativeDisposition: { kind: 'owner_handback', reason: p.reason, userId: actor.id, at: now(),
          previousState: e.state, assignmentWithdrawn: true, promptReplayAllowed: false,
          nativeSettlementClaimed: false, successfulCompletionClaimed: false, nativeProcessTerminationClaimed: false } });
    }
    if (action === 'execution.progress') {
      fields(p, ['id', 'expectedRevision', 'summary'], ['id', 'expectedRevision', 'summary']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      requireValue(e.state === 'accepted', 'execution_inactive', 'Accepted execution required'); string(p.summary, 'summary', 4000);
      return changed('execution', e, { progress: p.summary });
    }
    if (action === 'execution.settle') {
      fields(p, ['id', 'expectedRevision', 'outcome', 'evidence'], ['id', 'expectedRevision', 'outcome', 'evidence']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      requireValue(['accepted', 'waiting', 'waiting_children', 'waiting_time', 'monitor_review', 'monitor_blocked', 'continuation_ready'].includes(e.state) && ['failed', 'cancelled'].includes(p.outcome),
        'invalid_settlement', 'Only outstanding work can settle as failed or cancelled');
      requireValue(p.outcome !== 'cancelled' || e.cancellationRequested, 'cancellation_not_requested', 'Cancellation request required');
      string(p.evidence, 'evidence', 4000);
      cancelCollaborationChildren(e, p.evidence);
      if (e.parentExecutionId) taskDisposition(e.taskId, p.outcome === 'failed' ? 'blocked' : 'cancelled', e.id);
      return changed('execution', e, { state: p.outcome, settlement: { outcome: p.outcome, evidence: p.evidence, at: now() } });
    }
    if (action === 'question.ask') {
      fields(p, ['id', 'executionId', 'expectedRevision', 'prompt', 'blocking', 'humanRequired'], ['id', 'executionId', 'expectedRevision', 'prompt']);
      const e = this.get('execution', p.executionId); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      requireValue(e.state === 'accepted' && !e.cancellationRequested, 'execution_inactive', 'Current execution required');
      string(p.prompt, 'prompt', 4000);
      requireValue((p.blocking === undefined || typeof p.blocking === 'boolean') &&
        (p.humanRequired === undefined || typeof p.humanRequired === 'boolean'), 'invalid_request', 'Question flags must be boolean');
      const q = created('question', { id: p.id, executionId: e.id, taskId: e.taskId, requestingAgentId: e.targetAgentId,
        requestingRunId: e.runId, originAgentId: e.originAgentId ?? null, originNodeId: e.originNodeId ?? null,
        originConversation: e.originConversation ?? null, prompt: p.prompt, blocking: p.blocking ?? true, status: 'open',
        addressedTo: !p.humanRequired && e.originAgentId ? { type: 'agent', id: e.originAgentId } : { type: 'user', id: this.owner },
        allowedResponders: [...(!p.humanRequired && e.originAgentId ? [{ type: 'agent', id: e.originAgentId }] : []), { type: 'user', id: this.owner }], routing: [] });
      if (q.blocking) {
        requireValue(!e.waitingQuestionId, 'already_waiting', 'Execution already waiting on a blocking question');
        const waiting = changed('execution', e, { waitingQuestionId: q.id, state: 'waiting' });
        this.event('execution.waiting', waiting, actor, p.id);
      }
      return q;
    }
    if (action === 'question.close') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'status', 'reason'], ['id', 'expectedRevision', 'status', 'reason']);
      const question = this.get('question', p.id); this.revision(question, p.expectedRevision);
      requireValue(question.status === 'open' && ['cancelled', 'superseded'].includes(p.status), 'question_closed', 'Open question and terminal closure required');
      string(p.reason, 'reason', 2000);
      // Closure is not an answer and does not make a worker eligible to resume.
      return changed('question', question, { status: p.status, closedByUserId: actor.id, closeReason: p.reason });
    }
    if (['question.forward', 'question.answer'].includes(action)) {
      fields(p, action === 'question.forward' ? ['id', 'expectedRevision', 'reason', 'agentId'] : ['id', 'expectedRevision', 'body', 'agentId', 'source'],
        ['id', 'expectedRevision', action === 'question.forward' ? 'reason' : 'body']);
      const q = this.get('question', p.id); this.revision(q, p.expectedRevision);
      requireValue(q.status === 'open', 'question_closed', 'Question is no longer open', 409);
      const responder = actor.type === 'user' ? { type: 'user', id: actor.id } : { type: 'agent', id: p.agentId };
      if (actor.type === 'node') this.agent(actor, p.agentId);
      requireValue(q.allowedResponders.some(value => same(value, responder)), 'forbidden', 'Actor may not resolve this question', 403);
      if (action === 'question.forward') {
        string(p.reason, 'reason', 2000);
        requireValue(q.addressedTo.type !== 'user', 'already_escalated', 'Already addressed to human');
        return changed('question', q, { addressedTo: { type: 'user', id: this.owner },
          routing: [...q.routing, { from: q.addressedTo, to: { type: 'user', id: this.owner }, reason: p.reason, at: now(), actor: responder }] });
      }
      string(p.body, 'body', 4000);
      if (p.source !== undefined) {
        fields(p.source, ['conversationId', 'messageId', 'digest'], ['conversationId', 'messageId', 'digest']);
        for (const [key, value] of Object.entries(p.source)) string(value, `source.${key}`, 512);
      }
      // Human answers require the owner's credential until a trusted TUI proof
      // connector exists. A node cannot claim source.type=user to self-elevate.
      const answered = changed('question', q, { status: 'answered', answer: { body: p.body, author: responder, at: now(),
        ...(p.source ? { source: p.source } : {}) } });
      const e = this.get('execution', q.executionId);
      if (q.blocking && e.state === 'waiting' && e.waitingQuestionId === q.id && e.cancellationRequested) {
        this.event('question.answered_after_cancel', answered, actor, q.id);
      }
      if (q.blocking && e.state === 'waiting' && e.waitingQuestionId === q.id && !e.cancellationRequested && !terminal(this.get('task', e.taskId))) {
        const ready = changed('execution', e, { state: 'continuation_ready', answerQuestionId: q.id, continuationId: q.id });
        this.event('execution.continuation_ready', ready, actor, q.id);
      }
      return answered;
    }
    if (action === 'execution.continue') {
      fields(p, ['id', 'expectedRevision', 'runId'], ['id', 'expectedRevision', 'runId']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      const task = e.taskId == null ? null : this.get('task', e.taskId);
      requireValue(e.state === 'continuation_ready' && !e.cancellationRequested && (task ? !terminal(task) : e.headlessScheduled) && validId(p.runId),
        'continuation_ineligible', 'Continuation is no longer eligible', 409);
      requireValue(p.runId !== e.runId, 'run_identity_reused', 'Continuation requires a new run identity');
      if (e.monitor) requireValue(Date.now() >= Date.parse(e.monitor.startsAt) && Date.now() < Date.parse(e.monitor.endsAt),
        'monitor_expired', 'Standing monitor is outside its continuation window');
      requireValue((task?.dependencies ?? []).every(id => this.get('task', id).status === 'done'),
        'dependencies_pending', 'Dependencies must remain complete before continuation');
      return changed('execution', e, { state: 'accepted', runId: p.runId, waitingQuestionId: null });
    }
    if (action === 'execution.submit') {
      fields(p, ['id', 'expectedRevision', 'candidate', 'summary', 'evidence'], ['id', 'expectedRevision', 'candidate', 'summary', 'evidence']);
      const e = this.get('execution', p.id); this.nodeOnly(actor, e.targetNodeId); this.revision(e, p.expectedRevision);
      requireValue(e.state === 'accepted' && !e.cancellationRequested && !terminal(this.get('task', e.taskId)), 'execution_inactive', 'Current execution required');
      string(p.summary, 'summary'); string(p.candidate, 'candidate', 512); string(p.evidence, 'evidence', 4000);
      const peers = this.all('execution').filter(child => child.parentExecutionId === e.id);
      const failedPeerTasks = new Set(peers.filter(child => childTerminal(child) && child.state !== 'completed').map(child => child.taskId));
      requireValue(!this.all('question').some(q => q.executionId === e.id && q.blocking && q.status === 'open') &&
        peers.every(childTerminal), 'execution_blocked', 'Open questions or active peer work prevents submission');
      requireValue(this.get('task', e.taskId).dependencies.every(id => this.get('task', id).status === 'done') &&
        !this.all('task').some(child => child.parentId === e.taskId && !terminal(child) &&
          (!failedPeerTasks.has(child.id) || this.all('execution').some(run => run.taskId === child.id && !childTerminal(run)))),
        'execution_blocked', 'Task dependencies or open child tasks prevent completion');
      taskDisposition(e.taskId, e.reviewPolicy !== 'none' ? 'in_review' : 'done', e.id);
      return changed('execution', e, { state: e.reviewPolicy !== 'none' ? 'in_review' : 'completed',
        result: { candidate: p.candidate, summary: p.summary, evidence: p.evidence,
          ...(failedPeerTasks.size ? { peerFailures: peers.filter(child => child.state !== 'completed').map(child => ({ id: child.id,
            taskId: child.taskId, state: child.state, settlement: child.settlement })) } : {}),
          sequence: this.highWaterSeq() + 1,
          digest: digest({ candidate: p.candidate, summary: p.summary }) } });
    }
    if (action === 'occurrence.review') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'candidate', 'decision', 'reason', 'source'], ['id', 'expectedRevision', 'candidate', 'decision', 'reason']);
      const occurrence = this.get('occurrence', p.id); this.revision(occurrence, p.expectedRevision);
      requireValue(occurrence.state === 'in_review' && occurrence.candidate === p.candidate && ['accept', 'reject'].includes(p.decision),
        'stale_candidate', 'Exact pending occurrence candidate required');
      string(p.reason, 'reason', 4000);
      if (p.source !== undefined) {
        fields(p.source, ['conversationId', 'messageId', 'digest'], ['conversationId', 'messageId', 'digest']);
        for (const [key, value] of Object.entries(p.source)) string(value, `source.${key}`, 512);
      }
      if (occurrence.executionId) {
        const execution = this.get('execution', occurrence.executionId);
        requireValue(execution.state === 'in_review' && execution.result.candidate === p.candidate && !execution.cancellationRequested,
          'stale_candidate', 'Materialised occurrence review state changed');
        const reviewed = this.apply(actor, 'execution.review', { ...p, id: execution.id, expectedRevision: execution.revision });
        this.event('execution.review', reviewed, actor, occurrence.id);
        return this.get('occurrence', occurrence.id);
      }
      const reviewed = changed('occurrence', occurrence, { state: p.decision === 'accept' ? 'completed' : 'rejected',
        review: { decision: p.decision, userId: actor.id, reason: p.reason, at: now(), candidate: p.candidate,
          ...(p.source ? { source: p.source } : {}) } });
      this.notifyRunResult(reviewed, actor); return reviewed;
    }
    if (action === 'execution.review') {
      this.ownerOnly(actor);
      fields(p, ['id', 'expectedRevision', 'candidate', 'decision', 'reason', 'source'], ['id', 'expectedRevision', 'candidate', 'decision', 'reason']);
      const e = this.get('execution', p.id); this.revision(e, p.expectedRevision);
      requireValue(e.state === 'in_review' && e.result.candidate === p.candidate && ['accept', 'reject'].includes(p.decision), 'stale_candidate', 'Exact pending candidate required');
      requireValue(!e.cancellationRequested && (!e.taskId || !terminal(this.get('task', e.taskId))), 'review_ineligible', 'Cancelled/terminal work cannot be reviewed');
      string(p.reason, 'reason', 4000);
      if (p.source !== undefined) {
        fields(p.source, ['conversationId', 'messageId', 'digest'], ['conversationId', 'messageId', 'digest']);
        for (const [key, value] of Object.entries(p.source)) string(value, `source.${key}`, 512);
      }
      taskDisposition(e.taskId, p.decision === 'accept' ? 'done' : 'todo', e.id);
      const occurrence = this.get('occurrence', e.id, false);
      if (occurrence?.executionId === e.id && occurrence.state === 'in_review') {
        const reviewed = changed('occurrence', occurrence, { state: p.decision === 'accept' ? 'completed' : 'rejected',
          review: { decision: p.decision, candidate: p.candidate, reason: p.reason, userId: actor.id, at: now(),
            ...(p.source ? { source: p.source } : {}) } });
        this.event('occurrence.review', reviewed, actor, e.id);
        this.notifyRunResult(reviewed, actor);
      }
      return changed('execution', e, { state: p.decision === 'accept' ? 'completed' : 'rejected',
        review: { decision: p.decision, candidate: p.candidate, resultDigest: e.result.digest, reason: p.reason, userId: actor.id, at: now(),
          ...(p.source ? { source: p.source } : {}) } });
    }
    if (action === 'execution.agent_review') {
      fields(p, ['id', 'expectedRevision', 'candidate', 'decision', 'reason', 'reviewerExecutionId', 'reviewerRunId'],
        ['id', 'expectedRevision', 'candidate', 'decision', 'reason', 'reviewerExecutionId', 'reviewerRunId']);
      const child = this.get('execution', p.id); this.revision(child, p.expectedRevision);
      const parent = this.get('execution', p.reviewerExecutionId); this.nodeOnly(actor, parent.targetNodeId);
      requireValue(child.reviewPolicy === 'agent' && child.state === 'in_review' && !child.cancellationRequested &&
        child.parentExecutionId === parent.id && parent.targetAgentId !== child.targetAgentId &&
        parent.state === 'accepted' && parent.runId === p.reviewerRunId && !parent.cancellationRequested &&
        child.result.candidate === p.candidate && ['accept', 'reject'].includes(p.decision),
        'review_not_authorised', 'Current parent coordinator and exact candidate required', 403);
      requireValue(!terminal(this.get('task', child.taskId)) && (!parent.taskId || !terminal(this.get('task', parent.taskId))),
        'review_ineligible', 'Task disposition changed');
      string(p.reason, 'reason', 4000);
      taskDisposition(child.taskId, p.decision === 'accept' ? 'done' : 'todo', child.id);
      return changed('execution', child, { state: p.decision === 'accept' ? 'completed' : 'rejected', review: {
        decision: p.decision, candidate: p.candidate, resultDigest: child.result.digest, reason: p.reason,
        reviewerAgentId: parent.targetAgentId, reviewerRunId: parent.runId, at: now(),
      } });
    }
    requireValue(false, 'unsupported_operation', 'Unknown native backend command');
  }

  validateTask(task) {
    string(task.title, 'title', 512);
    requireValue(typeof task.description === 'string' && task.description.length <= 65536 && taskStatuses.includes(task.status) &&
      (task.createdByAgentId === undefined || validId(task.createdByAgentId)) &&
      ['critical', 'high', 'medium', 'low'].includes(task.priority) && Array.isArray(task.labels) && task.labels.length <= 64 && task.labels.every(validId),
    'invalid_request', 'Invalid task fields');
    requireValue(Array.isArray(task.dependencies) && task.dependencies.length <= 100 && new Set(task.dependencies).size === task.dependencies.length &&
      task.dependencies.every(validId) && (task.parentId === null || validId(task.parentId)), 'invalid_request', 'Invalid relationships');
    const traverse = (id, links, seen = new Set()) => {
      requireValue(id !== task.id && seen.size < 100, 'invalid_graph', 'Cyclic or oversized task graph');
      if (seen.has(id)) return;
      seen.add(id);
      const current = this.get('task', id);
      for (const next of links(current)) traverse(next, links, seen);
    };
    if (task.parentId) traverse(task.parentId, t => t.parentId ? [t.parentId] : []);
    for (const id of task.dependencies) traverse(id, t => t.dependencies);
  }

  referenceIdentity(reference) {
    fields(reference, ['namespace', 'externalId', 'url'], ['namespace', 'externalId']);
    string(reference.namespace, 'namespace', 256); string(reference.externalId, 'externalId', 1024);
    if (reference.url !== undefined) {
      let url;
      try { url = new URL(reference.url); } catch {}
      requireValue(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password,
        'invalid_reference', 'Reference URL must be HTTP(S) without credentials');
    }
    return `reference_${digest([reference.namespace, reference.externalId])}`;
  }

  activity({ from, to, taskId, cursor, limit = 100, actor }) {
    return withSpanSync('store.activity', {}, () => this.#readActivity({ from, to, taskId, cursor, limit, actor }));
  }

  #readActivity({ from, to, taskId, cursor, limit, actor }) {
    requireValue(typeof from === 'string' && typeof to === 'string' && Number.isFinite(Date.parse(from)) &&
      Date.parse(from) < Date.parse(to) && Number.isInteger(limit) && limit > 0 && limit <= 500,
    'invalid_query', 'Explicit from/to interval and bounded limit required');
    const scope = digest({ from, to, taskId: taskId ?? null, limit });
    let after = 0;
    if (cursor) {
      let value;
      try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch {}
      requireValue(value?.scope === scope && value.instance === this.instance && Number.isSafeInteger(value.after),
        'invalid_cursor', 'Activity cursor scope changed');
      after = value.after;
    }
    const rows = this.db.prepare(`SELECT seq,data FROM changes WHERE seq>? AND at>=? AND at<?
      ${taskId ? "AND (json_extract(data,'$.entityId')=? OR json_extract(data,'$.data.taskId')=?)" : ''} ORDER BY seq LIMIT ?`)
      .all(after, new Date(from).toISOString(), new Date(to).toISOString(), ...(taskId ? [taskId, taskId] : []), limit + 1);
    const items = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? Buffer.from(JSON.stringify({ instance: this.instance, scope, after: items.at(-1).seq })).toString('base64url') : null;
    return { items: visibleEvents(items, actor), nextCursor, complete: !nextCursor, fetchedAt: now(), interval: '[from,to)' };
  }

  events({ cursor, limit = 100, actor } = {}) {
    return withSpanSync('store.events', {}, () => {
      requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 500, 'invalid_request', 'Limit must be 1..500');
      let after = 0;
      if (cursor) {
        let value;
        try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch {}
        requireValue(value?.instance === this.instance && Number.isSafeInteger(value.after) && value.after >= 0,
          'invalid_cursor', 'Cursor belongs to another backend or is malformed');
        after = value.after;
        requireValue(after <= this.highWaterSeq(), 'invalid_cursor', 'Event cursor is ahead of this backend');
      }
      const rows = this.db.prepare('SELECT seq,data FROM changes WHERE seq>? ORDER BY seq LIMIT ?').all(after, limit + 1);
      const page = rows.slice(0, limit);
      // Advance over the original page even if every event is private.
      return { items: visibleEvents(page, actor), cursor: Buffer.from(JSON.stringify({ instance: this.instance,
        after: page.at(-1)?.seq ?? after })).toString('base64url'), hasMore: rows.length > limit,
      fetchedAt: now(), retention: 'all_events_since_backend_creation' };
    });
  }

  query(kind, { cursor, limit = 100, taskId, status, includeArchived = false } = {}) {
    return withSpanSync('store.query', { attributes: { kind } }, () => this.#query(kind, { cursor, limit, taskId, status, includeArchived }));
  }

  #query(kind, { cursor, limit, taskId, status, includeArchived = false }) {
    requireValue(['task', 'task_attachment', 'comment', 'execution', 'question', 'agent', 'node', 'schedule', 'occurrence', 'notification', 'owner_message', 'monitor_result', 'artifact', 'provision_grant', 'provision_request', 'headless_grant', 'headless_setup', 'task_reference_grant', 'review_grant', 'grant_request', 'grant_decision'].includes(kind), 'invalid_query', 'Unknown collection');
    const filterTask = kind === 'task_attachment' ? taskId !== undefined : Boolean(taskId);
    const filterStatus = kind === 'task_attachment' ? status !== undefined : Boolean(status);
    requireValue(Number.isSafeInteger(limit) && limit > 0 && limit <= 500 &&
      (!filterTask || validId(taskId)) && (!filterStatus || typeof status === 'string' && status.length <= 100), 'invalid_query', 'Invalid collection scope');
    const scope = digest({ kind, limit, taskId: taskId ?? null, status: status ?? null, ...(kind === 'agent' && includeArchived ? { includeArchived: true } : {}) });
    let after = '';
    if (cursor) {
      let value;
      try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch {}
      requireValue(value?.instance === this.instance && value.scope === scope && typeof value.after === 'string',
        'invalid_cursor', 'Collection cursor scope changed');
      after = value.after;
    }
    // Comment IDs are random; SQLite rowid records insertion order when their
    // millisecond timestamps tie. Keep the existing ID-shaped cursor as anchor.
    const commentOrder = "json_extract(data,'$.createdAt'), rowid";
    const continuation = kind === 'comment' ? (after ? `AND (${commentOrder}) >
      (SELECT ${commentOrder} FROM entities WHERE kind='comment' AND id=?)` : '') : 'AND id>?';
    const items = this.db.prepare(`SELECT data FROM entities WHERE kind=? ${continuation}
      ${kind === 'agent' ? `AND json_extract(data,'$.deletedAt') IS NULL${includeArchived ? '' : " AND json_extract(data,'$.archivedAt') IS NULL"}` : ''}
      ${filterTask ? "AND json_extract(data,'$.taskId')=?" : ''}
      ${filterStatus ? "AND COALESCE(json_extract(data,'$.status'),json_extract(data,'$.state'))=?" : ''}
      ${kind === 'task_attachment' && !filterStatus ? "AND json_extract(data,'$.state')='active'" : ''}
      ORDER BY ${kind === 'comment' ? commentOrder : 'id'} LIMIT ?`)
      .all(kind, ...(kind !== 'comment' || after ? [after] : []), ...(filterTask ? [taskId] : []), ...(filterStatus ? [status] : []), limit + 1)
      .map(row => this.withPresence(kind, JSON.parse(row.data)));
    const hasMore = items.length > limit;
    const page = items.slice(0, limit);
    return { items: page, nextCursor: hasMore ? Buffer.from(JSON.stringify({ instance: this.instance, scope, after: page.at(-1).id })).toString('base64url') : null,
      complete: !hasMore, fetchedAt: now(), scope: { kind, taskId: taskId ?? null, status: status ?? null, limit },
      warnings: ['Traversal is not a transactional snapshot.'] };
  }
}
