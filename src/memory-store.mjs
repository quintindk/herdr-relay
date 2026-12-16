import { randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RelayError, requireValue } from './protocol.mjs';

const kinds = ['fact', 'preference', 'decision', 'person', 'thread'];
const statuses = ['active', 'proposed'];
export const memoryDomainPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const keyPattern = /^[a-z0-9][a-z0-9:._-]{0,127}$/i;
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\s\p{Cc}]/u.test(id);
const scopeParts = scope => typeof scope === 'string' && /^(agent|domain|task):(.+)$/su.exec(scope);
export const isMemoryScope = scope => {
  if (scope === 'owner') return true;
  const match = scopeParts(scope);
  return Boolean(match && (match[1] === 'domain' ? memoryDomainPattern.test(match[2]) && validId(match[2]) : validId(match[2])));
};
export const isClosedMemoryTask = task => ['done', 'cancelled'].includes(task?.status);

export function effectiveMemoryInject(agent) {
  return ['pinned', 'off'].includes(agent?.memoryInject) ? agent.memoryInject :
    agent?.pinned === true && agent.mode === 'interactive' && !agent.headlessSetupId ? 'pinned' : 'off';
}

export function domainAllowed(agent, domainName) {
  const { allow, deny } = agent?.memoryDomains ?? {};
  return !deny?.includes(domainName) && (!allow?.length || allow.includes(domainName));
}

// Snapshot participation once per request, and only if a task scope is checked.
export function agentScopeAccess(store, agent) {
  let tasks, participating;
  return scope => {
    if (!agent?.id || !isMemoryScope(scope)) return false;
    if (scope === 'owner') return true;
    const [, type, id] = scopeParts(scope);
    if (type === 'agent') return id === agent.id;
    if (type === 'domain') return domainAllowed(agent, id);
    if (!tasks) {
      tasks = new Map(store.all('task').map(task => [task.id, task]));
      const executions = store.all('execution');
      const relatedExecutions = executions.filter(execution =>
        [execution.originAgentId, execution.targetAgentId, execution.assigneeAgentId].includes(agent.id));
      const direct = new Set(relatedExecutions.map(execution => execution.taskId).filter(Boolean));
      const legacyTaskIds = new Set([...tasks.values()].filter(task => task.createdByAgentId === undefined).map(task => task.id));
      for (const taskId of store.headlessCreatedTaskIds(legacyTaskIds, relatedExecutions.filter(execution => execution.targetAgentId === agent.id), executions)) direct.add(taskId);
      for (const task of tasks.values()) if (task.assigneeAgentId === agent.id || task.createdByAgentId === agent.id) direct.add(task.id);
      participating = new Set(direct);
      for (const task of tasks.values()) {
        if (direct.has(task.parentId)) participating.add(task.id);
        if (task.parentId && direct.has(task.id)) participating.add(task.parentId);
      }
    }
    const task = tasks.get(id);
    return Boolean(task && !isClosedMemoryTask(task) && participating.has(id));
  };
}

export const canAgentAccessScope = (store, agent, scope) => agentScopeAccess(store, agent)(scope);

const secretPatterns = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAuthorization:\s*Bearer\s+(?!<[\w-]+>(?=$|[\s.,;:!?)}\]]))\S+/i,
  /\bsyt_[A-Za-z0-9_-]{20,}\b/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s@/?#]*:[^\s@/?#]+@[^\s]+/i,
];

const bearerDescriptors = new Set([
  'auth', 'authentication', 'authorisation', 'authorization', 'token', 'tokens', 'header', 'headers',
  'scheme', 'schemes', 'credential', 'credentials', 'flow', 'format', 'mode', 'type', 'prefix',
]);

function containsSecret(value) {
  if (secretPatterns.some(pattern => pattern.test(value))) return true;
  // Outside an explicit header, these words describe the scheme, not a credential.
  for (const [, token] of value.matchAll(/\bBearer\s+([A-Za-z0-9._~+/-]+=*)/gi)) {
    if (!bearerDescriptors.has(token.replace(/\.+$/, '').toLowerCase())) return true;
  }
  return false;
}

export function assertNoSecrets(content, key, tags, scope, sourceAgentId) {
  requireValue(![content, key, scope, sourceAgentId, ...(Array.isArray(tags) ? tags : [tags])].some(value =>
    typeof value === 'string' && containsSecret(value)),
    'memory_secret_rejected', 'Memory contains a possible secret. Store a reference instead', 400);
}

const invalid = (condition, message) => requireValue(condition, 'invalid_request', message, 400);
const checkScope = scope => { invalid(isMemoryScope(scope), 'Invalid memory scope'); return scope; };
const checkKind = kind => { invalid(kinds.includes(kind), 'Invalid memory kind'); return kind; };
const checkStatus = (status, all = false) => {
  invalid(statuses.includes(status) || all && status === 'all', 'Invalid memory status'); return status;
};
const checkPinned = pinned => { invalid(typeof pinned === 'boolean', 'pinned must be boolean'); return pinned; };
function checkKey(key) {
  invalid(typeof key === 'string' && keyPattern.test(key.trim()), 'Invalid memory key');
  return key.trim().toLowerCase();
}
function checkTags(tags) {
  invalid(Array.isArray(tags) && tags.length <= 16, 'Memory tags must be an array of up to 16 slugs');
  return [...new Set(Array.from(tags, tag => {
    invalid(typeof tag === 'string' && memoryDomainPattern.test(tag.trim().toLowerCase()), 'Invalid memory tag');
    return tag.trim().toLowerCase();
  }))];
}
function checkContent(content) {
  invalid(typeof content === 'string', 'Memory content must be text');
  const cleaned = content.replace(/\r\n?/g, '\n').replace(/\p{Cc}/gu, char => char === '\n' || char === '\t' ? char : '').trim();
  invalid(cleaned.length > 0, 'Memory content is required');
  requireValue(cleaned.length <= 500, 'memory_content_too_long', 'Memory content must be at most 500 characters', 400);
  return cleaned;
}
function timestamp(value) {
  const match = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  const ms = match?.[0] === value ? Date.parse(value) : NaN;
  const day = match && Date.parse(`${match[1]}T00:00:00Z`);
  invalid(Number.isFinite(ms) && Number.isFinite(day) && new Date(day).toISOString().startsWith(match[1]), 'Valid ISO-8601 timestamp required');
  const canonical = new Date(ms).toISOString();
  invalid(canonical.length === 24, 'Timestamp outside supported range');
  return canonical;
}
const timeOrNow = value => value === undefined ? new Date().toISOString() : timestamp(value);
function cap(limit, min, max) {
  invalid(Number.isSafeInteger(limit), 'Limit must be an integer');
  return Math.max(min, Math.min(max, limit));
}
function checkArray(values, check) {
  invalid(Array.isArray(values), 'Array filter required');
  return [...new Set(Array.from(values, check))];
}
const missing = () => new RelayError('not_found', 'Memory not found', 404);

const schema = `
  CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    key TEXT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    content TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    tags_text TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    source_agent_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT
  );
  CREATE UNIQUE INDEX memories_scope_key_idx ON memories(scope, key) WHERE key IS NOT NULL;
  CREATE INDEX memories_scope_status_pinned_idx ON memories(scope, status, pinned, updated_at DESC);
  CREATE INDEX memories_expires_idx ON memories(expires_at) WHERE expires_at IS NOT NULL;
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    key, content, tags_text, content='memories', content_rowid='rowid', tokenize='unicode61'
  );
  CREATE TRIGGER memories_insert AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, key, content, tags_text) VALUES (
      new.rowid, new.key, new.content, new.tags_text
    );
  END;
  CREATE TRIGGER memories_delete AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, key, content, tags_text) VALUES (
      'delete', old.rowid, old.key, old.content, old.tags_text
    );
  END;
  CREATE TRIGGER memories_update AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, key, content, tags_text) VALUES (
      'delete', old.rowid, old.key, old.content, old.tags_text
    );
    INSERT INTO memories_fts(rowid, key, content, tags_text) VALUES (
      new.rowid, new.key, new.content, new.tags_text
    );
  END;
  PRAGMA user_version = 1;
`;

const toMemory = row => row ? {
  id: row.id, scope: row.scope, key: row.key, kind: row.kind, status: row.status, content: row.content,
  tags: JSON.parse(row.tags), pinned: Boolean(row.pinned), sourceAgentId: row.source_agent_id,
  createdAt: row.created_at, updatedAt: row.updated_at, expiresAt: row.expires_at,
} : null;
const order = 'm.pinned DESC, m.updated_at DESC, m.id ASC';

function conditions({ scopes, scope, status = 'active', kinds, tags, nowIso, pinnedOnly = false }) {
  const filters = ['(m.expires_at IS NULL OR m.expires_at > ?)'], args = [timeOrNow(nowIso)];
  if (checkStatus(status, true) !== 'all') { filters.push('m.status = ?'); args.push(status); }
  if (scope !== undefined) { filters.push('m.scope = ?'); args.push(checkScope(scope)); }
  if (scopes !== undefined) {
    const exactScopes = checkArray(scopes, checkScope);
    if (exactScopes.length) {
      filters.push('m.scope IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(exactScopes));
    } else filters.push('0');
  }
  if (kinds !== undefined) {
    filters.push('m.kind IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(checkArray(kinds, checkKind)));
  }
  for (const tag of tags === undefined ? [] : checkTags(tags)) {
    filters.push('EXISTS (SELECT 1 FROM json_each(m.tags) WHERE value = ?)'); args.push(tag);
  }
  if (checkPinned(pinnedOnly)) filters.push('m.pinned = 1');
  return { where: filters.join(' AND '), args };
}

function matchExpression(query = '') {
  invalid(typeof query === 'string' && query.length <= 4096, 'Memory query must be text up to 4,096 characters');
  // Match unicode61's default token categories. No input can become an FTS operator.
  const terms = [...new Set(query.match(/[\p{L}\p{N}\p{Co}]+/gu) ?? [])];
  invalid(terms.length <= 128, 'Memory query has too many terms');
  return terms.map(term => `"${term}"*`).join(' AND ');
}

function decodeCursor(cursor) {
  if (cursor === undefined) return null;
  let value;
  if (typeof cursor === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(cursor)) {
    try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { /* Invalid cursor. */ }
  }
  invalid(Array.isArray(value) && value.length === 3 && [0, 1].includes(value[0]) &&
    typeof value[2] === 'string' && /^mem_[0-9a-f-]{36}$/.test(value[2]), 'Invalid memory cursor');
  return [value[0], timestamp(value[1]), value[2]];
}

export class MemoryStore {
  #listeners = new Set();

  constructor(options = {}) {
    const { stateDir, database = stateDir ? join(stateDir, 'memory.sqlite') : ':memory:' } =
      typeof options === 'string' ? { database: options } : options;
    if (database !== ':memory:') {
      const fd = openSync(database, 'a', 0o600);
      try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
    }
    this.db = new DatabaseSync(database);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
      const { user_version: version } = this.db.prepare('PRAGMA user_version').get();
      const tables = new Map(this.db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table'").all().map(row => [row.name, row.sql]));
      // A bad override must never migrate Relay's backend or node database.
      if (version === 0 && tables.size === 0) this.db.exec(schema);
      else invalid(version === 1 && tables.has('memories') && tables.get('memories_fts')?.includes("content='memories'"), 'Not a supported memory database');
      this.db.exec('COMMIT; PRAGMA journal_mode = WAL;');
    } catch (error) { this.db.close(); throw error; }
  }

  addEventListener(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #notify(type, entityId = null) {
    for (const listener of this.#listeners) {
      try { listener({ type, entityId, at: timeOrNow() }); } catch { /* A listener cannot undo a write. */ }
    }
  }

  put({ scope, key = null, kind, status = 'active', content, tags = [], pinned = false, sourceAgentId = null, expiresAt = null }) {
    assertNoSecrets(content, key, tags, scope, sourceAgentId);
    scope = checkScope(scope);
    content = checkContent(content);
    const normalTags = checkTags(tags);
    key = key === null ? null : checkKey(key);
    assertNoSecrets(content, key, normalTags, scope, sourceAgentId);
    kind = checkKind(kind);
    status = checkStatus(status);
    checkPinned(pinned);
    invalid(sourceAgentId === null || validId(sourceAgentId), 'Invalid source agent ID');
    expiresAt = expiresAt === null ? null : timestamp(expiresAt);
    const id = `mem_${randomUUID()}`, stamp = timeOrNow();
    const row = this.db.prepare(`INSERT INTO memories (id, scope, key, kind, status, content, tags, tags_text, pinned, source_agent_id, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, key) WHERE key IS NOT NULL DO UPDATE SET kind=excluded.kind, status=excluded.status,
        content=excluded.content, tags=excluded.tags, tags_text=excluded.tags_text, pinned=excluded.pinned,
        source_agent_id=excluded.source_agent_id, updated_at=excluded.updated_at, expires_at=excluded.expires_at
      RETURNING *`).get(id, scope, key, kind, status, content, JSON.stringify(normalTags), normalTags.join(' '), Number(pinned), sourceAgentId, stamp, stamp, expiresAt);
    const upserted = row.id === id ? 'created' : 'updated';
    this.#notify(`memory.${upserted}`, row.id);
    return { memory: toMemory(row), upserted };
  }

  get(id) {
    invalid(validId(id), 'Exact memory ID required');
    return toMemory(this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id));
  }

  matches(id, filters) {
    invalid(validId(id), 'Exact memory ID required');
    const { where, args } = conditions(filters);
    return Boolean(this.db.prepare(`SELECT 1 FROM memories m WHERE m.id = ? AND ${where}`).get(id, ...args));
  }

  getByScopeKey(scope, key) {
    return toMemory(this.db.prepare('SELECT * FROM memories WHERE scope = ? AND key = ?').get(checkScope(scope), checkKey(key)));
  }

  update(id, patch) {
    const columns = { status: 'status', pinned: 'pinned', content: 'content', tags: 'tags', kind: 'kind', expiresAt: 'expires_at' };
    invalid(patch && typeof patch === 'object' && !Array.isArray(patch), 'Invalid memory patch');
    assertNoSecrets(patch.content, patch.key, patch.tags, patch.scope, patch.sourceAgentId);
    const fields = Object.keys(patch);
    invalid(fields.length > 0 && fields.every(key => Object.hasOwn(columns, key)), 'Invalid memory patch');
    const existing = this.get(id);
    if (!existing) throw missing();
    const tags = Object.hasOwn(patch, 'tags') ? checkTags(patch.tags) : existing.tags;
    const content = Object.hasOwn(patch, 'content') ? checkContent(patch.content) : existing.content;
    assertNoSecrets(content, existing.key, tags, existing.scope, existing.sourceAgentId);
    const normalisers = { status: checkStatus, pinned: value => Number(checkPinned(value)),
      kind: checkKind, expiresAt: value => value === null ? null : timestamp(value) };
    const values = fields.map(field => field === 'tags' ? JSON.stringify(tags) : field === 'content' ? content : normalisers[field](patch[field]));
    const assignments = fields.map(field => `${columns[field]} = ?`);
    if (fields.includes('tags')) { assignments.push('tags_text = ?'); values.push(tags.join(' ')); }
    const row = this.db.prepare(`UPDATE memories SET ${assignments.join(', ')}, updated_at = ? WHERE id = ? RETURNING *`)
      .get(...values, timeOrNow(), id);
    if (!row) throw missing();
    this.#notify('memory.updated', id);
    return toMemory(row);
  }

  delete({ id, scope, key }) {
    invalid(id === undefined || scope === undefined && key === undefined, 'Choose memory ID or scope and key');
    if (id !== undefined) invalid(validId(id), 'Exact memory ID required');
    const row = id === undefined ? this.db.prepare('DELETE FROM memories WHERE scope = ? AND key = ? RETURNING id, scope, key').get(checkScope(scope), checkKey(key)) :
      this.db.prepare('DELETE FROM memories WHERE id = ? RETURNING id, scope, key').get(id);
    if (!row) throw missing();
    this.#notify('memory.deleted', row.id);
    return { deleted: true, ...row };
  }

  scopes() {
    return this.db.prepare('SELECT DISTINCT scope FROM memories').all().map(row => row.scope);
  }

  search({ query, scope, scopes, kinds, tags, status, pinnedOnly, limit = 20, nowIso } = {}) {
    const match = matchExpression(query);
    const { where, args } = conditions({ scope, scopes, kinds, tags, status, pinnedOnly, nowIso });
    const max = cap(limit, 1, 100);
    const rows = match ? this.db.prepare(`SELECT m.* FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
      WHERE memories_fts MATCH ? AND ${where} ORDER BY bm25(memories_fts) ASC, ${order} LIMIT ?`).all(match, ...args, max) :
      this.db.prepare(`SELECT m.* FROM memories m WHERE ${where} ORDER BY ${order} LIMIT ?`).all(...args, max);
    return rows.map(toMemory);
  }

  list({ scope, scopes, pinnedOnly = false, status, kind, limit = 50, cursor, nowIso } = {}) {
    const { where, args } = conditions({ scopes, scope, pinnedOnly, status, kinds: kind === undefined ? undefined : [kind], nowIso });
    const max = cap(limit, 1, 100), after = decodeCursor(cursor);
    const tail = after ? ' AND (m.pinned < ? OR (m.pinned = ? AND (m.updated_at < ? OR (m.updated_at = ? AND m.id > ?))))' : '';
    const pageArgs = after ? [after[0], after[0], after[1], after[1], after[2]] : [];
    const { total } = this.db.prepare(`SELECT count(*) AS total FROM memories m WHERE ${where}`).get(...args);
    const rows = this.db.prepare(`SELECT m.* FROM memories m WHERE ${where}${tail} ORDER BY ${order} LIMIT ?`).all(...args, ...pageArgs, max + 1);
    const hasMore = rows.length > max;
    if (hasMore) rows.pop();
    const last = rows.at(-1);
    const nextCursor = hasMore ? Buffer.from(JSON.stringify([last.pinned, last.updated_at, last.id])).toString('base64url') : null;
    return { items: rows.map(toMemory), nextCursor, total };
  }

  bootContext({ agentId, readableScopes = ['owner', `agent:${agentId}`], maxEntries = 20, maxChars = 2000, nowIso } = {}) {
    invalid(validId(agentId), 'Exact agent ID required');
    const max = cap(maxEntries, 0, 20), budget = cap(maxChars, 0, 2000), at = timeOrNow(nowIso);
    const scopes = ['owner', `agent:${agentId}`];
    const { where, args } = conditions({ scopes, pinnedOnly: true, nowIso: at });
    const rows = this.db.prepare(`SELECT m.* FROM memories m WHERE ${where}
      ORDER BY (m.scope = 'owner') DESC, ${order} LIMIT ?`).all(...args, max + 1);
    const readable = conditions({ scopes: readableScopes, nowIso: at });
    const index = this.db.prepare(`WITH available AS (SELECT m.key, m.tags FROM memories m WHERE ${readable.where} AND m.pinned = 0)
      SELECT key AS term FROM available WHERE key IS NOT NULL UNION SELECT value FROM available, json_each(available.tags)
      ORDER BY term LIMIT 2001`).iterate(...readable.args);
    const prefix = 'Available memory keys/tags: ', indexBudget = Math.min(400, budget);
    let indexLine = '', truncated = rows.length > max;
    for (const { term } of index) {
      const candidate = indexLine ? `${indexLine}, ${term}` : prefix + term;
      if (candidate.length > indexBudget) {
        truncated = true;
        if (indexLine && indexLine.length + 2 <= indexBudget) indexLine += ' …';
        break;
      }
      indexLine = candidate;
    }
    const entries = [], lines = [];
    let totalChars = indexLine.length;
    for (const row of rows.slice(0, max)) {
      const line = `- ${row.key ? `${row.key}: ` : ''}${row.content}`;
      const next = totalChars + (totalChars ? 1 : 0) + line.length;
      if (next > budget) { truncated = true; break; }
      entries.push(toMemory(row)); lines.push(line); totalChars = next;
    }
    if (indexLine) lines.push(indexLine);
    return { entries, indexLine, block: lines.join('\n'), totalChars, truncated };
  }

  #prune(where, arg) {
    const { changes: deletedCount } = this.db.prepare(`DELETE FROM memories WHERE ${where}`).run(arg);
    if (deletedCount) this.#notify('memory.pruned');
    return { deletedCount };
  }

  pruneExpired(nowIso) { return this.#prune('expires_at IS NOT NULL AND expires_at <= ?', timeOrNow(nowIso)); }
  pruneTask(taskId) {
    invalid(validId(taskId), 'Exact task ID required');
    return this.#prune('scope = ?', `task:${taskId}`);
  }
  pruneClosedTasks(closedTaskIds) {
    const ids = closedTaskIds instanceof Set ? Array.from(closedTaskIds) : closedTaskIds;
    return this.#prune('scope IN (SELECT value FROM json_each(?))', JSON.stringify(checkArray(ids, id => {
      invalid(validId(id), 'Exact task ID required'); return `task:${id}`;
    })));
  }

  close() { this.#listeners.clear(); this.db.close(); }
}
