import { canonicalDirectory, withinRoots } from './interactive-contract.mjs';
import { digest, requireValue } from './protocol.mjs';
import { nodeEnrolmentUsage } from './interactive-capacity.mjs';
import { nodeGrantPolicy } from './grants.mjs';

// A human credential is separate from both the backend-root credential and the
// node daemon credential. Under the single-owner fleet model, any joined node's
// owner operator may administer agents, schedules, tasks and grants across all
// joined nodes of that owner, while still respecting each target node's trusted
// roots and maxAgents ceiling.
export const nodeOperatorActions = Object.freeze(['agent.enrol', 'agent.attach', 'agent.relocate', 'agent.rename', 'agent.remote', 'agent.delete', 'agent.lifecycle', 'agent.age_out', 'task.create', 'task.update', 'task.attach', 'task.detach', 'comment.create', 'reference.attach',
  'execution.request', 'execution.cancel', 'execution.handback', 'execution.review', 'execution.monitor_review', 'question.answer', 'question.forward', 'question.close',
  'grant.request_decide', 'grant.create', 'grant.revoke', 'grant.repair_request', 'message.send', 'matrix.media.send', 'occurrence.review', 'notification.acknowledge', 'owner_message.read', 'schedule.install', 'schedule.cancel', 'schedule.pause', 'schedule.resume', 'schedule.result_notifications', 'review.grant', 'review.revoke', 'headless.grant', 'headless.revoke', 'headless.request', 'headless.contract_request']);

function targetPolicy(store, nodeId, fallback) {
  try { return nodeGrantPolicy(store, nodeId); }
  catch { return fallback; }
}

export function authoriseOperator(store, actor, action, payload, { requireDestinationPolicy = false } = {}) {
  if (!actor.scope) return;
  const scope = actor.scope;
  if (scope.kind === 'grant_approval') {
    requireValue(actor.type === 'user' && actor.id === store.owner && ['grant.request_decide', 'grant.create', 'grant.revoke', 'grant.repair_request'].includes(action),
      'forbidden', 'Human Grants sessions cannot perform unrelated administration', 403);
    return;
  }
  requireValue(actor.type === 'user' && actor.id === store.owner && scope.kind === 'node_operator' && nodeOperatorActions.includes(action),
    'forbidden', 'This node operator credential cannot perform backend administration', 403);
  if (['headless.grant', 'headless.revoke', 'headless.request', 'headless.contract_request'].includes(action)) {
    const target = action === 'headless.grant' ? payload : action === 'headless.contract_request' ? store.get('headless_setup', payload.setupId) :
      store.get('headless_grant', action === 'headless.request' ? payload.grantId : payload.id);
    const policy = action === 'headless.request' || action === 'headless.contract_request' ? nodeGrantPolicy(store, target.nodeId) :
      targetPolicy(store, target.nodeId, scope);
    requireValue(canonicalDirectory(target.directory) && (policy.mode === 'localUser' || withinRoots(target.directory, policy.roots)),
      'operator_scope_mismatch', 'Headless workspace must stay within the destination node trusted roots', 403);
  }
  if (['schedule.install', 'schedule.cancel', 'schedule.pause', 'schedule.resume', 'schedule.result_notifications'].includes(action)) {
    const schedule = action === 'schedule.install' ? { definition: payload.definition } : store.get('schedule', payload.id);
    requireValue(schedule.definition && typeof schedule.definition === 'object', 'invalid_schedule', 'Schedule definition required');
    const policy = targetPolicy(store, schedule.definition.nodeId, scope);
    const directory = schedule.definition.targetFolder ?? (schedule.definition.targetAgentId ? store.get('agent', schedule.definition.targetAgentId, true, true).directory : null);
    requireValue(schedule.definition.intent === 'reminder' || policy.mode === 'localUser' || canonicalDirectory(directory) && withinRoots(directory, policy.roots),
      'operator_scope_mismatch', 'Schedule is outside the destination node trusted roots', 403);
  }
  if (['agent.rename', 'agent.remote', 'agent.delete', 'agent.lifecycle', 'matrix.media.send'].includes(action)) {
    if (action === 'agent.remote') requireValue(typeof payload.id === 'string' && payload.id.length <= 256 && payload.id.length > 0,
      'invalid_request', 'Exact bounded agent ID required');
    const agent = store.get('agent', payload.id, true, true);
    const policy = action === 'agent.delete' || requireDestinationPolicy ? nodeGrantPolicy(store, agent.nodeId) : targetPolicy(store, agent.nodeId, scope);
    requireValue(policy.mode === 'localUser' || canonicalDirectory(agent.directory) && withinRoots(agent.directory, policy.roots),
      'operator_scope_mismatch', 'Agent is outside the destination node trusted roots', 403);
  }
  if (['agent.enrol', 'agent.attach', 'agent.relocate'].includes(action)) {
    const nodeId = action === 'agent.enrol' ? payload.nodeId : store.get('agent', payload.id, true, true).nodeId;
    const policy = targetPolicy(store, nodeId, scope);
    requireValue(canonicalDirectory(payload.directory) &&
      (policy.mode === 'localUser' || withinRoots(payload.directory, policy.roots)), 'operator_scope_mismatch', 'Enrolment is outside the destination node trusted roots', 403);
    if (action === 'agent.relocate') requireValue(policy.mode === 'localUser' || withinRoots(store.get('agent', payload.id, true, true).directory, policy.roots),
      'operator_scope_mismatch', 'Relocation requires authority over both the original and destination workspaces', 403);
    if (action === 'agent.enrol' && !store.get('agent', payload.id, false, true)) {
      const usage = nodeEnrolmentUsage(store, nodeId);
      requireValue(usage.used < Math.min(policy.maxAgents ?? scope.maxAgents, usage.reservationCeiling),
        'agent_limit', 'Node enrolment ceiling reached, including reserved preparations');
    }
  }
}

export function bootstrapNode(store, actor, input) {
  store.rootOwnerOnly(actor);
  requireValue(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(k =>
    ['key', 'id', 'name', 'mode', 'roots', 'maxAgents'].includes(k)) && typeof input.key === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(input.key) &&
    typeof input.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.id) && typeof input.name === 'string' && input.name.trim() && input.name.length <= 256,
    'invalid_bootstrap', 'Stable bootstrap key, node ID and display name required');
  requireValue(['roots', 'localUser'].includes(input.mode) && (input.mode === 'localUser' ? input.roots === undefined || Array.isArray(input.roots) && !input.roots.length :
    Array.isArray(input.roots) && input.roots.length > 0 && input.roots.length <= 32 && input.roots.every(canonicalDirectory)),
    'invalid_bootstrap', 'Explicit node-operator filesystem scope required');
  requireValue(Number.isSafeInteger(input.maxAgents ?? 100) && (input.maxAgents ?? 100) > 0 && (input.maxAgents ?? 100) <= 100,
    'invalid_bootstrap', 'A node enrolment limit of 1..100 is required');
  return store.transaction(() => {
    const identity = `bootstrap-owner:${actor.id}`, key = `bootstrap:${input.key}`, hash = digest(input);
    const previous = store.db.prepare('SELECT hash,data FROM receipts WHERE actor=? AND key=?').get(identity, key);
    if (previous) {
      requireValue(previous.hash === hash, 'operation_conflict', 'Bootstrap key belongs to a different request', 409);
      const result = JSON.parse(previous.data);
      for (const credential of [result.nodeCredential, result.operatorCredential]) {
        const current = store.db.prepare('SELECT data FROM credentials WHERE id=?').get(credential.id);
        requireValue(current && !JSON.parse(current.data).revoked, 'credential_superseded', 'Bootstrap credentials were revoked. Issue a new bootstrap explicitly', 409);
      }
      return result;
    }
    requireValue(!store.get('node', input.id, false), 'identity_conflict', 'Bootstrap requires a fresh node identity', 409);
    store.command(actor, { key: `bootstrap-node:${input.key}`, action: 'node.enrol', payload: { id: input.id, name: input.name } });
    const node = store.issueCredential({ type: 'node', id: input.id });
    const scope = { kind: 'node_operator', nodeId: input.id, mode: input.mode, roots: input.roots ?? [], maxAgents: input.maxAgents ?? 100 };
    const operator = store.issueCredential({ type: 'user', id: store.owner, scope });
    const result = { protocol: 'relay/0.2', instanceId: store.instance, nodeId: input.id, name: input.name, userId: store.owner,
      nodeToken: node.token, operatorToken: operator.token, nodeCredential: node.credential, operatorCredential: operator.credential };
    store.db.prepare('INSERT INTO receipts VALUES (?,?,?,?)').run(identity, key, hash, JSON.stringify(result));
    return result;
  });
}
