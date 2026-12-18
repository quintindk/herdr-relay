import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { secretFieldPattern, secretKeyPattern, secretProjectName } from './secrets-policy.mjs';
import { requireValue } from './protocol.mjs';

export const SECRET_REASON_CODES = Object.freeze(['browser_login', 'cli_exec', 'api_request', 'form_fill', 'verification',
  'owner_cli', 'policy_check', 'unauthorised_actor', 'other']);
export const DENIED_SECRET_AUDIT_KEY = '(denied)';
const validKey = key => typeof key === 'string' && (key === '*' || key === DENIED_SECRET_AUDIT_KEY || secretKeyPattern.test(key));
export const secretAuditModes = ['list', 'inject_exec', 'inject_fill', 'read', 'put', 'delete', 'policy'];
const decisions = ['allowed', 'denied', 'error'];
const validId = text => typeof text === 'string' && text.length > 0 && text.length <= 256 && !/[\x00-\x1f\x7f]/.test(text);
export function secretOrigin(value) {
  if (typeof value !== 'string' || value.length > 256) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' &&
      !url.search && !url.hash && url.origin === value;
  } catch { return false; }
}
const invalid = (ok, message) => requireValue(ok, 'invalid_request', message);

export class SecretsAudit {
  #db;
  #listeners = new Set();
  constructor({ stateDir, database = stateDir ? join(stateDir, 'secrets-audit.sqlite') : ':memory:', onChange } = {}) {
    if (database !== ':memory:') {
      const fd = openSync(database, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        invalid(fstatSync(fd).isFile(), 'Regular secrets audit database required');
        fchmodSync(fd, 0o600);
      } finally { closeSync(fd); }
    }
    this.#db = new DatabaseSync(database);
    try {
      const version = this.#db.prepare('PRAGMA user_version').get().user_version;
      requireValue(version === 0 || version === 1, 'unsupported_schema', 'Unsupported secrets audit schema');
      this.#db.exec(`PRAGMA journal_mode = WAL;
        BEGIN;
        CREATE TABLE IF NOT EXISTS secret_audit (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, at TEXT NOT NULL,
          actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, agent_id TEXT, node_id TEXT,
          secret_key TEXT NOT NULL, project_name TEXT, fields_json TEXT NOT NULL,
          mode TEXT NOT NULL, origin TEXT, reason TEXT, decision TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS secret_audit_at ON secret_audit(at, seq);
        CREATE INDEX IF NOT EXISTS secret_audit_agent ON secret_audit(agent_id, seq);
        CREATE INDEX IF NOT EXISTS secret_audit_key ON secret_audit(secret_key, seq);
        PRAGMA user_version = 1;
        COMMIT;`);
    } catch (error) { this.#db.close(); throw error; }
    if (onChange) this.addEventListener(onChange);
  }

  addEventListener(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  record({ actorType, actorId, agentId = null, nodeId = null, key, project = null, fields = [], mode, origin = null, reason = null, decision },
    { deferNotify = notify => notify() } = {}) {
    // Bind only named metadata. Never bind a complete caller payload or fields map.
    invalid(['user', 'node'].includes(actorType) && validId(actorId) && (agentId === null || validId(agentId)) &&
      (nodeId === null || validId(nodeId)) && validKey(key) &&
      (project === null || secretProjectName(project)) && Array.isArray(fields) && fields.length <= 128 &&
      fields.every(name => typeof name === 'string' && secretFieldPattern.test(name)) && secretAuditModes.includes(mode) &&
      (origin === null || secretOrigin(origin)) && (reason === null || SECRET_REASON_CODES.includes(reason)) &&
      decisions.includes(decision) && !(mode === 'read' && decision === 'allowed' && !reason), 'Invalid secrets audit metadata');
    const id = randomUUID(), at = new Date().toISOString();
    this.#db.prepare(`INSERT INTO secret_audit (id, at, actor_type, actor_id, agent_id, node_id, secret_key, project_name,
      fields_json, mode, origin, reason, decision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, at, actorType, actorId, agentId, nodeId, key, project, JSON.stringify([...new Set(fields)]), mode, origin, reason, decision);
    this.prune();
    deferNotify(() => {
      for (const listener of this.#listeners) {
        try { listener({ type: 'secrets.audit.changed', at }); } catch { /* Notification must not change the audit result. */ }
      }
    });
    return { id, at };
  }

  list({ agentId, key, mode, decision, limit = 50, cursor } = {}) {
    invalid(Number.isSafeInteger(limit) && limit >= 1 && limit <= 200 && (cursor === undefined ||
      typeof cursor === 'string' && /^[1-9]\d*$/.test(cursor) && Number.isSafeInteger(Number(cursor))), 'Invalid audit limit or cursor');
    invalid((agentId === undefined || validId(agentId)) && (key === undefined || validKey(key)) &&
      (mode === undefined || secretAuditModes.includes(mode)) && (decision === undefined || decisions.includes(decision)), 'Invalid audit filter');
    const filters = Object.entries({ agent_id: agentId, secret_key: key, mode, decision }).filter(([, value]) => value !== undefined);
    const where = filters.map(([column]) => `${column} = ?`);
    const args = filters.map(([, value]) => value);
    if (cursor !== undefined) { where.push('seq < ?'); args.push(Number(cursor)); }
    const rows = this.#db.prepare(`SELECT seq, id, at, actor_type AS actorType, actor_id AS actorId, agent_id AS agentId, node_id AS nodeId,
      secret_key AS key, project_name AS project, fields_json, mode, origin, reason, decision FROM secret_audit
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`).all(...args, limit + 1);
    const nextCursor = rows.length > limit ? String(rows[limit - 1].seq) : null;
    return { items: rows.slice(0, limit).map(({ fields_json, ...row }) => ({ ...row, fields: JSON.parse(fields_json) })), nextCursor };
  }

  prune(maxRows = 10000) {
    invalid(Number.isSafeInteger(maxRows) && maxRows >= 0, 'Invalid audit retention limit');
    return this.#db.prepare('DELETE FROM secret_audit WHERE seq <= (SELECT seq FROM secret_audit ORDER BY seq DESC LIMIT 1 OFFSET ?)').run(maxRows).changes;
  }

  close() { this.#listeners.clear(); this.#db.close(); }
}
