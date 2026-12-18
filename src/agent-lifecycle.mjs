import { normaliseIsoTimestamp, now, requireValue } from './protocol.mjs';
import { canonicalDirectory, withinRoots } from './interactive-contract.mjs';
import { nodeGrantPolicy } from './grants.mjs';
import { memoryDomainPattern } from './memory-store.mjs';

export { effectiveMemoryInject } from './memory-store.mjs';

const terminal = new Set(['completed', 'cancelled', 'failed', 'rejected']);
const references = (value, id) => value && typeof value === 'object' && Object.entries(value).some(([key, item]) =>
  ['agentId', 'targetAgentId', 'originAgentId', 'requesterAgentId', 'reviewerAgentId', 'requestingAgentId'].includes(key) && item === id ||
  key === 'peerAgentIds' && Array.isArray(item) && item.includes(id) || references(item, id));

export const isHeadlessWorker = agent => agent?.mode === 'headless' || Boolean(agent?.headlessSetupId);
const headlessScheduledExecution = (agent, execution) => isHeadlessWorker(agent) && execution.targetAgentId === agent.id &&
  Boolean(execution.headlessScheduled || execution.localOccurrence);
const headlessWorkerSetups = (store, agent) => store.all('headless_setup').filter(item => item.agentId === agent.id || item.id === agent.headlessSetupId);
const pendingContractUpdate = request => request.kind === 'headless_contract' && request.state === 'awaiting_approval';
const activeTransfer = schedule => Boolean(schedule.transfer && schedule.transfer.state !== 'completed');
const automaticGrantFor = (grant, agentId) => grant.autoTrustedRoot === true && grant.requesterAgentId === agentId;

// Rechecked inside the deletion transaction. Presence is only one of the guards.
export function agentDeletionPreview(store, agent, clock = Date.now()) {
  const headless = isHeadlessWorker(agent);
  const workerSetupIds = new Set(headless ? headlessWorkerSetups(store, agent).map(item => item.id) : []);
  const blockers = [];
  const add = (kind, items) => { if (items.length) blockers.push({ kind, ids: items.map(item => item.id) }); };
  if (agent.deletedAt) blockers.push({ kind: 'already_deleted', ids: [agent.id] });
  if (!headless && ['available', 'busy'].includes(agent.availability) && Number.isFinite(Date.parse(agent.lastSeenAt)) && clock - Date.parse(agent.lastSeenAt) < 15000)
    blockers.push({ kind: 'agent_online', ids: [agent.id] });
  add('outstanding_work', store.all('execution').filter(item => !headlessScheduledExecution(agent, item) && references(item, agent.id) && !terminal.has(item.state)));
  add('open_questions', store.all('question').filter(item => item.status === 'open' &&
    (references(item, agent.id) || item.addressedTo?.type === 'agent' && item.addressedTo.id === agent.id)));
  const schedules = store.all('schedule').filter(item => !(headless && item.definition.targetAgentId === agent.id && !activeTransfer(item)) &&
    (references(item, agent.id) || item.definition.targetFolder && item.definition.nodeId === agent.nodeId && item.definition.targetFolder === agent.directory));
  add('schedules', schedules.filter(item => !item.cancelled));
  add('pending_schedule_cancellations', schedules.filter(item => item.cancelled && (item.appliedRevision !== item.revision ||
    headless && item.definition.targetAgentId === agent.id && activeTransfer(item))));
  for (const kind of ['provision_grant', 'headless_grant', 'review_grant']) add(kind, store.all(kind).filter(item =>
    !(kind === 'provision_grant' && automaticGrantFor(item, agent.id)) && item.state === 'active' &&
    (!item.expiresAt || Date.parse(item.expiresAt) > clock) && references(item, agent.id)));
  add('pending_preparations', store.all('provision_request').filter(item => references(item, agent.id) &&
    (item.admission?.state === 'reserved' || !['ready', 'blocked', 'cancelled'].includes(item.state))));
  add('pending_permissions', store.all('grant_request').filter(item => item.state === 'awaiting_approval' &&
    !(pendingContractUpdate(item) && workerSetupIds.has(item.operation?.setupId)) && references(item, agent.id)));
  add('pending_messages', store.all('message').filter(item => ['queued', 'delivering', 'uncertain'].includes(item.state) && references(item, agent.id)));
  add('worker_setup', store.all('headless_setup').filter(item => !workerSetupIds.has(item.id) && references(item, agent.id) &&
    store.get('headless_grant', item.grantId, false)?.state === 'active'));
  return { agentId: agent.id, name: agent.name, nodeId: agent.nodeId, directory: agent.directory,
    expectedRevision: agent.revision, eligible: blockers.length === 0, blockers };
}

export function revokeAutomaticGrants(store, actor, agentId) {
  for (const grant of store.all('provision_grant').filter(item => item.state === 'active' && automaticGrantFor(item, agentId))) {
    const revoked = store.changed('provision_grant', grant, { state: 'revoked' });
    store.event('interactive.revoke', revoked, actor, agentId);
  }
}

export function teardownHeadlessWorker(store, actor, agent, reason, { changed }) {
  if (!isHeadlessWorker(agent)) return;
  const setups = headlessWorkerSetups(store, agent);
  const setupIds = new Set(setups.map(setup => setup.id));
  for (const setup of setups) {
    const grant = store.get('headless_grant', setup.grantId, false);
    if (grant?.state === 'active') {
      const revoked = changed('headless_grant', grant, { state: 'revoked' });
      store.event('headless.revoke', revoked, actor, agent.id);
    }
    if (setup.state !== 'blocked' || setup.blocker !== 'agent_deleted') {
      const blocked = changed('headless_setup', setup, { state: 'blocked', blocker: 'agent_deleted' });
      store.event('headless.block', blocked, actor, agent.id);
    }
  }
  for (const request of store.all('grant_request').filter(r => pendingContractUpdate(r) && setupIds.has(r.operation?.setupId))) {
    const cancelled = changed('grant_request', request, { state: 'cancelled', reason });
    store.event('grant.request_cancelled', cancelled, actor, agent.id);
  }
  for (const schedule of store.all('schedule').filter(s => s.definition.targetAgentId === agent.id && !s.cancelled)) {
    requireValue(!activeTransfer(schedule), 'schedule_transfer_pending', 'Resolve pending transfer before deleting worker');
    const cancelled = changed('schedule', schedule, { cancelled: true, cancellationReason: reason, definition: { ...schedule.definition, enabled: false } });
    store.event('schedule.cancel', cancelled, actor, agent.id);
  }
  for (const execution of store.all('execution').filter(item => headlessScheduledExecution(agent, item) && !terminal.has(item.state))) {
    const cancelledExecution = changed('execution', execution, {
      state: 'cancelled',
      cancellationRequested: true,
      cancellationReason: reason,
      settlement: {
        outcome: 'cancelled',
        evidence: 'Headless worker deleted by owner; scheduled occurrence withdrawn.',
        at: now(),
      },
    });
    store.event('execution.settle', cancelledExecution, actor, agent.id);
    if (execution.taskId) {
      const task = store.get('task', execution.taskId, false);
      if (task && !['done', 'cancelled'].includes(task.status)) {
        const cancelledTask = changed('task', task, { status: 'cancelled' });
        store.event('task.execution_disposition', cancelledTask, actor, agent.id);
      }
    }
  }
}

export function requireDeletableAgent(store, agent) {
  const preview = agentDeletionPreview(store, agent);
  requireValue(preview.eligible, 'agent_in_use', `Cannot delete agent: ${preview.blockers.map(item => `${item.kind} (${item.ids.join(', ')})`).join('; ')}`, 409);
  return preview;
}

const DAY_MS = 86_400_000;
export const DEFAULT_AGE_OUT_DELETE_DAYS = 7;
export const DEFAULT_AGE_OUT_PRESENCE_FRESH_MS = 60_000;

const revocableGrants = new Map([
  ['provision_grant', { agentField: 'requesterAgentId', event: 'interactive.revoke' }],
  ['review_grant', { agentField: 'reviewerAgentId', event: 'review.revoke' }],
]);

export function deleteStaleAgents(store, actor, { deleteAfterDays = DEFAULT_AGE_OUT_DELETE_DAYS,
  presenceFreshMs = DEFAULT_AGE_OUT_PRESENCE_FRESH_MS, nowMs = Date.now() } = {}) {
  requireValue(Number.isFinite(deleteAfterDays) && deleteAfterDays > 0, 'invalid_request', 'Positive age-out days required');
  requireValue(Number.isFinite(presenceFreshMs) && presenceFreshMs > 0, 'invalid_request', 'Positive age-out presence window required');
  requireValue(Number.isFinite(nowMs) && Number.isFinite(new Date(nowMs).getTime()), 'invalid_request', 'Valid age-out clock required');
  const fresh = seen => Number.isFinite(seen) && nowMs - seen >= 0 && nowMs - seen <= presenceFreshMs;
  return store.transaction(() => {
    const deleted = [], stamp = new Date(nowMs).toISOString();
    for (const raw of store.all('agent')) {
      const agent = store.withPresence('agent', raw);
      if (agent.deletedAt || agent.pinned || agent.mode !== 'interactive' || agent.headlessSetupId) continue;
      if (agent.inHerdr !== false || agent.availability !== 'offline') continue;
      const lastActive = typeof agent.lastActivityAt === 'string' ? Date.parse(normaliseIsoTimestamp(agent.lastActivityAt)) : NaN;
      if (!Number.isFinite(lastActive) || nowMs - lastActive < deleteAfterDays * DAY_MS) continue;
      const node = store.get('node', agent.nodeId, false);
      const nodeSeen = Date.parse(node?.lastSeenAt ?? ''), agentSeen = Date.parse(agent.lastSeenAt ?? '');
      if (!fresh(nodeSeen) || !fresh(agentSeen)) continue;
      if (actor?.scope?.kind === 'node_operator') {
        try {
          const policy = nodeGrantPolicy(store, agent.nodeId);
          if (policy.mode !== 'localUser' && !(canonicalDirectory(agent.directory) && withinRoots(agent.directory, policy.roots))) continue;
        } catch { continue; }
      }

      const preview = agentDeletionPreview(store, agent, nowMs);
      if (!preview.blockers.every(({ kind, ids }) => {
        const rule = revocableGrants.get(kind);
        return rule && ids.every(id => store.get(kind, id, false)?.[rule.agentField] === agent.id);
      })) continue;

      const key = `age-out:${agent.id}:${stamp}`;
      for (const [kind, { agentField, event }] of revocableGrants) {
        for (const grant of store.all(kind).filter(g => g.state === 'active' && g[agentField] === agent.id)) {
          const revoked = store.changed(kind, grant, { state: 'revoked' });
          store.event(event, revoked, actor, key);
        }
      }
      const tombstone = store.changed('agent', raw, { deletedAt: stamp,
        deletion: { userId: actor.id, reason: `Aged out after ${deleteAfterDays} days inactive outside Herdr`, nativeProcessTerminationClaimed: false },
        availability: 'offline', capabilities: [...new Set([...(raw.capabilities ?? []), 'observation_only'])] });
      store.pendingAgentPresence?.set(agent.id, null);
      store.event('agent.delete', tombstone, actor, key);
      deleted.push(tombstone);
    }
    return deleted;
  });
}

export function rejectLifecycleSecretsPolicy(payload) {
  requireValue(!Object.hasOwn(payload, 'secretsPolicy'), 'forbidden', 'Use dedicated secret policy administration route instead of agent.lifecycle', 403);
}

export function applyAgentLifecycle(store, actor, p, { changed }) {
  if (p) rejectLifecycleSecretsPolicy(p);
  store.ownerOnly(actor);
  requireValue(p && typeof p === 'object' && !Array.isArray(p) &&
    Object.keys(p).every(k => ['id', 'expectedRevision', 'pinned', 'ephemeral', 'archive', 'reactivate', 'memoryInject', 'memoryDomains'].includes(k)) &&
    typeof p.id === 'string' && p.id, 'invalid_request', 'Valid agent lifecycle payload required');
  const agent = store.get('agent', p.id);
  if (p.expectedRevision !== undefined) store.revision(agent, p.expectedRevision);
  requireValue(!(p.archive && p.reactivate), 'invalid_request', 'Cannot archive and reactivate simultaneously');
  const patch = {};
  if (p.memoryInject !== undefined) {
    requireValue([null, 'pinned', 'off'].includes(p.memoryInject), 'invalid_request', 'memoryInject must be pinned, off, or null');
    patch.memoryInject = p.memoryInject;
  }
  if (p.memoryDomains !== undefined) {
    const domains = p.memoryDomains;
    requireValue(domains === null || typeof domains === 'object' && !Array.isArray(domains) &&
      Object.entries(domains).every(([key, names]) => ['allow', 'deny'].includes(key) && Array.isArray(names) &&
        names.length <= 32 && names.every(name => typeof name === 'string' && memoryDomainPattern.test(name))),
    'invalid_request', 'memoryDomains must be null or contain allow/deny lists of up to 32 domain names each');
    patch.memoryDomains = domains === null ? null : Object.fromEntries(Object.entries(domains).map(([key, names]) => [key, [...new Set(names)]]));
  }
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
