import { requireValue } from './protocol.mjs';

export function nativeModelResolver(bindings, historicalBindings) {
  return async worker => {
    const matches = binding => binding?.agentId === worker.agentId && worker.sessionId &&
      (binding.identity?.sessionId ?? binding.conversationId) === worker.sessionId;
    const current = bindings.get(worker.agentId);
    const binding = worker.bindingId ? historicalBindings.get(worker.bindingId) ?? (current?.id === worker.bindingId ? current : undefined) :
      matches(current) ? current : [...historicalBindings.values()].find(matches);
    requireValue(matches(binding) && binding.native?.verify, 'native_model_unavailable', 'Requester native model cannot be resolved');
    const { model } = await binding.native.verify();
    requireValue(model?.providerID && model.id, 'native_model_unavailable', 'Requester has no resolved native model');
    return { providerID: model.providerID, id: model.id, ...(model.variant && model.variant !== 'default' ? { variant: model.variant } : {}) };
  };
}

export function usesV2WorkerTools(entry) {
  // Existing external chats may explicitly use their already-available shell.
  // This selects instructions only. It never grants shell permission.
  requireValue(entry.workerTransport === undefined || ['tools', 'cli'].includes(entry.workerTransport),
    'invalid_worker_transport', 'Worker transport must be tools or cli');
  requireValue(entry.workerTransport === undefined || entry.harness === 'opencode-v2',
    'invalid_worker_transport', 'Transport override requires an external OpenCode v2 binding');
  return entry.harness.startsWith('opencode-v2') && entry.workerTransport !== 'cli';
}

// Session policy is explicit operator configuration, never an automatic grant.
export async function configureV2WorkerSession(binding, permissions) {
  if (permissions === undefined) return;
  requireValue(Array.isArray(permissions) && permissions.every(rule => rule &&
    Object.keys(rule).every(key => ['action', 'resource', 'effect'].includes(key)) &&
    typeof rule.action === 'string' && rule.action && typeof rule.resource === 'string' &&
    ['allow', 'deny', 'ask'].includes(rule.effect)), 'invalid_permissions', 'Explicit V2 session permission rules required');
  await binding.native.client.session.update({ sessionID: binding.identity.sessionId, permissions });
}

// V2 bindings default to direct scoped tools. Do not also advertise shell commands,
// which can be unavailable under the worker's deliberately restricted policy.
export function v2WorkerInstructions(execution) {
  return `Read relay_work_read for this execution and cancellation state.
For task-bound work, relay_cli supports assigned-task reads, comments, and updates. Use relay_owner_message for requested owner Inbox updates.
${execution.collaboration ? `Collaboration is enabled with ${execution.collaboration.peerAgentIds.join(', ')} (max ${execution.collaboration.maxRounds} rounds, deadline ${execution.collaboration.deadline}). Use relay_delegate and finish this turn; Relay resumes you with peer results.\n` : execution.allowDelegation ? 'Delegation is enabled. Use relay_delegate and relay_wait_children, then finish this turn.\n' : ''}${execution.childExecutionIds?.length ? 'Use relay_children to inspect peer outcomes.\n' : ''}If blocked on a decision, call relay_work_ask and finish this turn.
When done, call relay_work_submit with {key,candidate,summary} and finish this turn. Do not read or expose credential files.
`;
}
