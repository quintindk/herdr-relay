import { now, requireValue } from './protocol.mjs';

const terminal = new Set(['completed', 'cancelled', 'failed', 'rejected']);
const references = (value, id) => value && typeof value === 'object' && Object.entries(value).some(([key, item]) =>
  ['agentId', 'targetAgentId', 'originAgentId', 'requesterAgentId', 'reviewerAgentId', 'requestingAgentId'].includes(key) && item === id ||
  key === 'peerAgentIds' && Array.isArray(item) && item.includes(id) || references(item, id));

// Rechecked inside the deletion transaction. Presence is only one of the guards.
export function agentDeletionPreview(store, agent, clock = Date.now()) {
  const blockers = [];
  const add = (kind, items) => { if (items.length) blockers.push({ kind, ids: items.map(item => item.id) }); };
  if (agent.deletedAt) blockers.push({ kind: 'already_deleted', ids: [agent.id] });
  if (['available', 'busy'].includes(agent.availability) && Number.isFinite(Date.parse(agent.lastSeenAt)) && clock - Date.parse(agent.lastSeenAt) < 15000)
    blockers.push({ kind: 'agent_online', ids: [agent.id] });
  add('outstanding_work', store.all('execution').filter(item => references(item, agent.id) && !terminal.has(item.state)));
  add('open_questions', store.all('question').filter(item => item.status === 'open' &&
    (references(item, agent.id) || item.addressedTo?.type === 'agent' && item.addressedTo.id === agent.id)));
  const schedules = store.all('schedule').filter(item => references(item, agent.id) ||
    item.definition.targetFolder && item.definition.nodeId === agent.nodeId && item.definition.targetFolder === agent.directory);
  add('schedules', schedules.filter(item => !item.cancelled));
  add('pending_schedule_cancellations', schedules.filter(item => item.cancelled && item.appliedRevision !== item.revision));
  for (const kind of ['provision_grant', 'headless_grant', 'review_grant']) add(kind, store.all(kind).filter(item =>
    item.state === 'active' && (!item.expiresAt || Date.parse(item.expiresAt) > clock) && references(item, agent.id)));
  add('pending_preparations', store.all('provision_request').filter(item => references(item, agent.id) &&
    (item.admission?.state === 'reserved' || !['ready', 'blocked', 'cancelled'].includes(item.state))));
  add('pending_permissions', store.all('grant_request').filter(item => item.state === 'awaiting_approval' && references(item, agent.id)));
  add('pending_messages', store.all('message').filter(item => ['queued', 'delivering', 'uncertain'].includes(item.state) && references(item, agent.id)));
  add('worker_setup', store.all('headless_setup').filter(item => references(item, agent.id) &&
    store.get('headless_grant', item.grantId, false)?.state === 'active'));
  return { agentId: agent.id, name: agent.name, nodeId: agent.nodeId, directory: agent.directory,
    expectedRevision: agent.revision, eligible: blockers.length === 0, blockers };
}

export function requireDeletableAgent(store, agent) {
  const preview = agentDeletionPreview(store, agent);
  requireValue(preview.eligible, 'agent_in_use', `Cannot delete agent: ${preview.blockers.map(item => `${item.kind} (${item.ids.join(', ')})`).join('; ')}`, 409);
  return preview;
}

const DAY_MS = 86_400_000;

export function applyAgentLifecycle(store, actor, p, { changed }) {
  store.ownerOnly(actor);
  requireValue(p && typeof p === 'object' && !Array.isArray(p) &&
    Object.keys(p).every(k => ['id', 'expectedRevision', 'pinned', 'ephemeral', 'archive', 'reactivate'].includes(k)) &&
    typeof p.id === 'string' && p.id, 'invalid_request', 'Valid agent lifecycle payload required');
  const agent = store.get('agent', p.id);
  if (p.expectedRevision !== undefined) store.revision(agent, p.expectedRevision);
  requireValue(!(p.archive && p.reactivate), 'invalid_request', 'Cannot archive and reactivate simultaneously');
  const patch = {};
  if (p.pinned !== undefined) {
    requireValue(typeof p.pinned === 'boolean', 'invalid_request', 'pinned must be boolean');
    patch.pinned = p.pinned;
    if (p.pinned) patch.ephemeral = false;
  }
  if (p.ephemeral !== undefined) {
    requireValue(typeof p.ephemeral === 'boolean', 'invalid_request', 'ephemeral must be boolean');
    requireValue(!(p.ephemeral && (patch.pinned ?? agent.pinned)), 'invalid_request', 'Pinned agent cannot be marked ephemeral');
    patch.ephemeral = p.ephemeral;
  }
  if (p.archive === true) {
    requireValue(!agent.archivedAt, 'already_archived', 'Agent is already archived', 409);
    patch.archivedAt = now();
    patch.availability = 'offline';
  }
  if (p.reactivate === true) {
    patch.archivedAt = null;
    patch.lastActivityAt = now();
  }
  requireValue(Object.keys(patch).length > 0, 'invalid_request', 'No lifecycle changes requested');
  return changed('agent', agent, patch);
}

export function archiveStaleAgents(store, actor, { ephemeralAgeOutDays = 5, idleAgeOutDays = 14, nowMs = Date.now() } = {}) {
  requireValue(Number.isFinite(ephemeralAgeOutDays) && ephemeralAgeOutDays > 0 &&
    Number.isFinite(idleAgeOutDays) && idleAgeOutDays > 0, 'invalid_request', 'Positive age-out days required');
  return store.transaction(() => {
    const schedules = store.all('schedule').filter(s => !s.cancelled);
    const activeExecutions = store.all('execution').filter(e => !terminal.has(e.state));
    const archived = [];
    const stamp = new Date(nowMs).toISOString();
    for (const raw of store.all('agent')) {
      const agent = store.withPresence('agent', raw);
      if (agent.deletedAt || agent.archivedAt) continue;
      if (agent.pinned) continue;
      if (schedules.some(s => s.definition.targetAgentId === agent.id ||
        (s.definition.targetFolder && s.definition.nodeId === agent.nodeId && s.definition.targetFolder === agent.directory))) continue;
      if (activeExecutions.some(e => e.targetAgentId === agent.id || e.originAgentId === agent.id)) continue;
      const lastActive = Date.parse(agent.lastActivityAt ?? agent.lastSeenAt ?? agent.updatedAt ?? agent.createdAt);
      if (!Number.isFinite(lastActive)) continue;
      const threshold = (agent.ephemeral ? ephemeralAgeOutDays : idleAgeOutDays) * DAY_MS;
      if (nowMs - lastActive < threshold) continue;
      const updated = store.changed('agent', raw, { archivedAt: stamp, availability: 'offline' });
      store.pendingAgentPresence?.set(agent.id, null);
      store.event('agent.archive', updated, actor, `age-out:${agent.id}:${stamp}`);
      archived.push(updated);
    }
    return archived;
  });
}
