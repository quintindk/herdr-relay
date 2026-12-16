import { digest, requireValue } from './protocol.mjs';
import { canonicalDirectory, withinRoots } from './interactive-contract.mjs';
import { previewCron } from './cron-schedule.mjs';
import { validateHeadlessCapabilities } from './headless-capabilities.mjs';
import { validateHeadlessPermissions } from './headless-permissions.mjs';
import { nodeGrantPolicy } from './grants.mjs';
import { requestContractUpdate, acknowledgeContractUpdate } from './headless-contract.mjs';
import { runResultNotifications } from './run-result-notifications.mjs';

const fields = (p, keys, required = keys) => requireValue(p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).every(k => keys.includes(k)) && required.every(k => Object.hasOwn(p, k)), 'invalid_headless_setup', 'Missing or unsupported headless setup fields');
const text = (s, max = 256) => requireValue(typeof s === 'string' && s.trim() && s.length <= max && !/[\x00-\x1f]/.test(s), 'invalid_headless_setup', 'Bounded text required');
export const setupTerminal = ['ready', 'blocked'];
export const headlessAccessBlockers = ['model_connection_changed', 'model_integration_mismatch', 'model_connection_unavailable',
  'integration_inspection_unavailable', 'model_unavailable'];
export const headlessProbeId = setup => `probe_${setup.id}_${setup.attempt ?? 1}`;
export const isHeadlessProbe = (executionId, setupId) => {
  const prefix = `probe_${setupId}_`;
  return Boolean(setupId && typeof executionId === 'string' && executionId.startsWith(prefix) && /^\d+$/.test(executionId.slice(prefix.length)));
};

export function headlessRequester(store, setup, grant, schedule = store.get('schedule', setup.scheduleId, false)) {
  const scopedSchedule = schedule && schedule.definition?.nodeId === setup.nodeId && schedule.definition?.targetAgentId === setup.agentId ? schedule : null;
  const originAgentId = scopedSchedule?.requesterAgentId ?? setup.requesterAgentId ?? grant.requesterAgentId;
  const originAgent = originAgentId ? store.get('agent', originAgentId, false) : null;
  return { originAgentId, originNodeId: originAgent?.nodeId ?? setup.nodeId };
}

function grantActor(store, actor, grant, requester, action) {
  if (requester) {
    store.nodeOnly(actor, requester.nodeId);
    requireValue(requester.ownerId === store.owner && (!grant.userId || grant.userId === store.owner) &&
      (action !== 'headless.grant' || grant.nodeId === requester.nodeId && grant.requesterAgentId === requester.id),
    'headless_requester_scope', 'Owner coordinator required. New grants must stay with their requester and node', 403);
    return;
  }
  store.ownerOnly(actor);
  if (actor.scope?.kind === 'grant_approval') return;
  if (actor.scope) {
    let policy = actor.scope;
    try { policy = nodeGrantPolicy(store, grant.nodeId); } catch {}
    requireValue(actor.scope.kind === 'node_operator' &&
      (policy.mode === 'localUser' || withinRoots(grant.directory, policy.roots)),
    'operator_scope_mismatch', 'Grant must stay within the destination node trusted roots', 403);
  }
}
export function headlessAuthority(store, actor, id) {
  const setup = store.get('headless_setup', id), grant = store.get('headless_grant', setup.grantId);
  if (actor.type === 'node') store.get('node', actor.id);
  else store.ownerOnly(actor);
  requireValue(grant.state === 'active' && grant.revision === setup.grantRevision && (!grant.expiresAt || Date.now() < Date.parse(grant.expiresAt)),
    'headless_grant_inactive', 'Headless authorisation expired, changed or was revoked', 403);
  validateHeadlessPermissions(grant.permissions);
  return { setup, grant };
}

export function headlessRunAuthority(store, actor, p) {
  const execution = store.get('execution', p.executionId);
  store.nodeOnly(actor, execution.targetNodeId);
  const agent = store.get('agent', execution.targetAgentId);
  requireValue(agent.headlessSetupId && execution.state === 'accepted' && !execution.cancellationRequested && execution.runId === p.runId &&
    execution.bindingId && (!execution.targetConversationId || execution.targetConversationId === agent.conversationId),
  'headless_execution_inactive', 'Exact active, uncancelled headless execution required', 403);
  const { setup, grant } = headlessAuthority(store, actor, agent.headlessSetupId);
  requireValue(setup.agentId === agent.id && setup.sessionId === agent.conversationId && execution.bindingId === setup.bindingId,
    'headless_scope_mismatch', 'Headless execution, session and binding must match the current grant', 403);
  requireValue(setup.state === 'ready' || execution.id === headlessProbeId(setup), 'headless_not_ready', 'Complete setup before job operations');
  return { execution, agent, setup, grant };
}

export function applyHeadlessSetup(store, actor, action, p, { created, changed, requester: source }) {
  if (action === 'headless.contract_request') return requestContractUpdate(store, actor, p, { created });
  if (action === 'headless.contract_applied') return acknowledgeContractUpdate(store, actor, p, changed);
  if (['agent.headless_grant', 'agent.headless_revoke'].includes(action)) {
    fields(p, ['agentId', 'conversationId', 'bindingRevision', 'payload']);
    const requester = store.agent(actor, p.agentId);
    store.nodeOnly(actor, requester.nodeId);
    requireValue(requester.mode === 'interactive' && requester.standingGrant && !requester.headlessSetupId &&
      requester.conversationId === p.conversationId && requester.bindingRevision === p.bindingRevision,
    'headless_requester_scope', 'Current enrolled interactive coordinator required', 403);
    let payload = p.payload;
    if (action === 'agent.headless_grant') {
      requireValue(payload && (payload.requesterAgentId === undefined || payload.requesterAgentId === requester.id) &&
        (payload.nodeId === undefined || payload.nodeId === requester.nodeId) &&
        (payload.directory === undefined || payload.directory === requester.directory),
      'headless_requester_scope', 'Agent grants stay with this coordinator, node and enrolled workspace', 403);
      payload = { ...payload, requesterAgentId: requester.id, nodeId: requester.nodeId, directory: requester.directory };
    }
    const operation = `headless.${action.slice('agent.headless_'.length)}`;
    const result = applyHeadlessSetup(store, actor, operation, payload, { created, changed, requester });
    store.event(operation, result, actor, result.id);
    return result;
  }
  if (action === 'headless.grant') {
    fields(p, ['id', 'requesterAgentId', 'nodeId', 'name', 'directory', 'model', 'permissions', 'contract', 'schedule', 'expiresAt', 'capabilities'], ['id', 'requesterAgentId', 'nodeId', 'name', 'directory', 'model', 'permissions', 'contract', 'schedule']);
    requireValue(canonicalDirectory(p.directory), 'invalid_headless_setup', 'Canonical workspace required');
    grantActor(store, actor, p, source, action);
    p.permissions = validateHeadlessPermissions(p.permissions);
    if (p.capabilities !== undefined) validateHeadlessCapabilities(p.capabilities);
    for (const key of ['id', 'name', 'requesterAgentId', 'nodeId']) text(p[key]);
    const requester = store.get('agent', p.requesterAgentId); store.get('node', p.nodeId);
    requireValue(requester.nodeId === p.nodeId && requester.mode === 'interactive' && requester.standingGrant, 'headless_requester_scope', 'An enrolled coordinator on the destination node is required');
    // Older grants may retain creation-time connection references. They are
    // metadata only: runtime access always follows the approved provider.
    fields(p.model, ['providerID', 'id', 'integrationID', 'connectionId'], ['providerID', 'id']); for (const v of Object.values(p.model)) text(v);
    requireValue(typeof p.contract === 'string' && /^\.opencode\/skills\/[A-Za-z0-9_-]+\/SKILL\.md$/.test(p.contract), 'invalid_headless_setup', 'Workspace skill contract required');
    fields(p.schedule, ['id', 'cron', 'timezone', 'reviewPolicy', 'runResultNotifications'], ['id', 'cron', 'timezone', 'reviewPolicy']); text(p.schedule.id);
    runResultNotifications(p.schedule.runResultNotifications);
    requireValue(p.schedule.reviewPolicy === 'none', 'invalid_headless_setup', 'This headless setup flow supports explicit none review only');
    previewCron(p.schedule.cron, p.schedule.timezone);
    if (p.expiresAt) requireValue(Date.parse(p.expiresAt) > Date.now(), 'invalid_expiry', 'Future grant expiry required');
    return created('headless_grant', { ...p, state: 'active', userId: store.owner,
      issuedBy: source ? { type: 'agent', agentId: source.id, nodeId: source.nodeId, conversationId: source.conversationId, bindingRevision: source.bindingRevision }
        : actor.scope ? { type: 'node_operator', nodeId: actor.scope.nodeId } : { type: 'user', userId: actor.id } });
  }
  if (action === 'headless.revoke') {
    fields(p, ['id', 'expectedRevision']);
    const grant = store.get('headless_grant', p.id); grantActor(store, actor, grant, source, action); store.revision(grant, p.expectedRevision);
    for (const setup of store.all('headless_setup').filter(s => s.grantId === grant.id)) {
      const schedule = store.get('schedule', setup.scheduleId, false);
      if (schedule?.definition.enabled && !schedule.cancelled) {
        requireValue(setup.nodeId === grant.nodeId && schedule.definition.nodeId === grant.nodeId && schedule.definition.targetAgentId === setup.agentId,
          'headless_scope_mismatch', 'Grant revocation cannot change an unrelated schedule', 403);
        const paused = store.apply(actor, 'schedule.pause', { id: schedule.id, expectedRevision: schedule.revision },
          { scheduleAgent: store.get('agent', setup.agentId) });
        store.event('schedule.pause', paused, actor, p.id);
      }
    }
    return changed('headless_grant', grant, { state: 'revoked' });
  }
  if (action === 'headless.request') {
    const human = actor.type === 'user';
    if (human) store.ownerOnly(actor);
    fields(p, ['grantId', 'requesterAgentId', 'sourceConversationId', 'sourceBindingRevision', 'retry', 'runResultNotifications'],
      human ? ['grantId'] : ['grantId', 'requesterAgentId', 'sourceConversationId', 'sourceBindingRevision']);
    if (p.runResultNotifications !== undefined) runResultNotifications(p.runResultNotifications);
    requireValue(p.retry === undefined || typeof p.retry === 'boolean', 'invalid_headless_setup', 'Retry must be explicit boolean');
    const grant = store.get('headless_grant', p.grantId);
    const requester = store.agent(actor, human && !Object.hasOwn(p, 'requesterAgentId') ? grant.requesterAgentId : p.requesterAgentId);
    requireValue(requester.standingGrant && requester.mode === 'interactive' && !requester.headlessSetupId && requester.ownerId === store.owner &&
      (!grant.userId || grant.userId === store.owner) &&
      (human || typeof p.sourceConversationId === 'string' && Number.isSafeInteger(p.sourceBindingRevision) &&
        requester.conversationId === p.sourceConversationId && requester.bindingRevision === p.sourceBindingRevision),
    'headless_requester_scope', 'Enrolled owner coordinator with the current receiver for node requests required', 403);
    requireValue(grant.state === 'active' && (!grant.expiresAt || Date.now() < Date.parse(grant.expiresAt)), 'headless_grant_inactive', 'Active headless grant required', 403);
    validateHeadlessPermissions(grant.permissions);
    const id = `setup_${digest([grant.nodeId, grant.name, grant.directory])}`, existing = store.get('headless_setup', id, false);
    if (existing) {
      requireValue(existing.grantId === grant.id && existing.grantRevision === grant.revision, 'headless_setup_conflict', 'Existing worker authorisation differs');
      requireValue(p.runResultNotifications === undefined || digest(runResultNotifications(existing.runResultNotifications ?? grant.schedule.runResultNotifications)) === digest(p.runResultNotifications),
        'headless_setup_conflict', 'Existing setup run result settings differ. Update the existing schedule settings at its inspected revision');
      if (p.retry && existing.state === 'blocked') {
        const probe = store.get('execution', headlessProbeId(existing), false);
        requireValue(!probe || ['completed', 'cancelled', 'failed', 'rejected'].includes(probe.state), 'headless_probe_unsettled', 'Settle the original readiness execution before retrying');
        return changed('headless_setup', existing, { state: 'requested', blocker: null, attempt: (existing.attempt ?? 1) + 1 });
      }
      return existing;
    }
    const agentId = `agent_hs_${digest([grant.nodeId, grant.name, grant.directory]).slice(0, 48)}`;
    requireValue(!store.all('agent').some(a => a.nodeId === grant.nodeId && a.name === grant.name && a.directory === grant.directory), 'headless_setup_conflict', 'A different agent already uses this workspace and name');
    requireValue(!store.get('schedule', grant.schedule.id, false), 'headless_setup_conflict', 'Schedule ID is already used');
    return created('headless_setup', { id, grantId: grant.id, grantRevision: grant.revision, requesterAgentId: requester.id, nodeId: grant.nodeId,
      agentId, sessionId: `ses_${digest(['headless-session', id]).slice(0, 32)}`, bindingId: `binding_${digest(['headless-binding', id])}`,
      name: grant.name, directory: grant.directory, scheduleId: grant.schedule.id, state: 'requested', attempt: 1,
      ...(p.runResultNotifications !== undefined || grant.schedule.runResultNotifications !== undefined ?
        { runResultNotifications: runResultNotifications(p.runResultNotifications ?? grant.schedule.runResultNotifications) } : {}) });
  }
  if (action === 'headless.retry_access') {
    fields(p, ['id', 'expectedRevision']);
    const { setup } = headlessAuthority(store, actor, p.id);
    store.nodeOnly(actor, setup.nodeId); store.revision(setup, p.expectedRevision);
    requireValue(setup.state === 'blocked' && headlessAccessBlockers.includes(setup.blocker),
      'headless_access_retry_ineligible', 'Only authentication or model-availability blocks can recover automatically');
    const probe = store.get('execution', headlessProbeId(setup), false);
    requireValue(!probe || ['completed', 'cancelled', 'failed', 'rejected'].includes(probe.state),
      'headless_probe_unsettled', 'Settle the previous readiness execution before another readiness attempt');
    const schedule = store.get('schedule', setup.scheduleId, false);
    requireValue(!schedule?.cancelled, 'schedule_cancelled', 'Cancelled schedules cannot recover automatically');
    return changed('headless_setup', setup, { state: 'requested', blocker: null, attempt: (setup.attempt ?? 1) + 1 });
  }
  fields(p, ['id', 'receipt', 'reason'], ['id']);
  const setup = store.get('headless_setup', p.id); store.nodeOnly(actor, setup.nodeId);
  if (action === 'headless.block') {
    text(p.reason);
    const probe = store.get('execution', headlessProbeId(setup), false);
    if (probe && !['completed', 'cancelled', 'failed', 'rejected'].includes(probe.state)) {
      const cancelled = store.apply(actor, 'execution.cancel', { id: probe.id, expectedRevision: probe.revision, reason: p.reason });
      store.event('execution.cancel', cancelled, actor, setup.id);
    }
    return changed('headless_setup', setup, { state: 'blocked', blocker: p.reason });
  }
  const { grant } = headlessAuthority(store, actor, p.id);
  if (action === 'headless.register') {
    const existing = store.get('agent', setup.agentId, false);
    if (existing) { requireValue(existing.headlessSetupId === setup.id && existing.mode === 'headless', 'headless_setup_conflict', 'Do not adopt another agent'); return existing; }
    const agent = store.apply(actor, 'agent.register', { id: setup.agentId, nodeId: setup.nodeId, name: setup.name, mode: 'headless', directory: setup.directory });
    const saved = store.save('agent', { ...agent, headlessSetupId: setup.id, bindingId: setup.bindingId }); store.event('agent.register', saved, actor, setup.id); return saved;
  }
  if (action === 'headless.probe') {
    const existing = store.get('execution', headlessProbeId(setup), false); if (existing) return existing;
    const agent = store.get('agent', setup.agentId);
    requireValue(agent.conversationId === setup.sessionId && agent.availability === 'available', 'headless_not_ready', 'Worker must be loaded and idle before readiness probing');
    const instructions = `Readiness check: call relay_headless_permissions${grant.capabilities ? ' and relay_headless_capabilities' : ''}, then call relay_work_submit with candidate "headless-readiness" and finish.`;
    const authority = { headlessSetup: setup };
    const task = store.apply(actor, 'task.create', { id: `probe_task_${setup.id}_${setup.attempt ?? 1}`, title: `Readiness: ${setup.name}`, description: instructions }, authority);
    store.event('task.create', task, actor, setup.id);
    const { originAgentId } = headlessRequester(store, setup, grant);
    const execution = store.apply(actor, 'execution.request', { id: headlessProbeId(setup), taskId: task.id, taskRevision: task.revision,
      targetAgentId: agent.id, originAgentId, instructions, reviewPolicy: 'none' }, authority);
    store.event('execution.request', execution, actor, setup.id); return execution;
  }
  if (action === 'headless.activate') {
    if (setup.state === 'ready') return setup;
    fields(p.receipt, ['nativeTerminalId', 'permissionsToolCallId', 'permissions', 'accessDigest', 'capabilities'], ['nativeTerminalId', 'permissionsToolCallId', 'permissions', 'accessDigest']);
    for (const key of ['nativeTerminalId', 'accessDigest', 'permissionsToolCallId']) text(p.receipt[key]);
    const provenPermissions = validateHeadlessPermissions(p.receipt.permissions);
    const execution = store.get('execution', headlessProbeId(setup));
    requireValue(execution.state === 'completed' && execution.result?.candidate === 'headless-readiness' && execution.targetAgentId === setup.agentId &&
      digest(provenPermissions) === digest(grant.permissions),
    'headless_readiness_required', 'Correlated model, granted capability inspection and native submission evidence required');
    if (grant.capabilities) {
      const proof = setup.capabilityProbe, supplied = p.receipt.capabilities;
      fields(supplied, ['taskDigest', 'fileDigest', 'digest']);
      requireValue(proof?.executionId === execution.id && proof.runId === execution.runId && digest(proof.taskActions) === digest(grant.capabilities.taskActions) && proof.rolledBack &&
        supplied.taskDigest === proof.digest && /^[a-f0-9]{64}$/.test(supplied.fileDigest) && supplied.digest === digest({ task: proof.digest, files: supplied.fileDigest }),
      'headless_capabilities_unverified', 'Confirmed proof for the exact granted task/artifact capabilities required');
    } else requireValue(!p.receipt.capabilities, 'headless_capability_not_authorised', 'Grants without native capabilities do not authorise task/artifact writes');
    const schedule = store.get('schedule', setup.scheduleId, false);
    if (setup.connectionRebind || schedule) {
      requireValue(schedule && !schedule.cancelled && schedule.definition.nodeId === setup.nodeId && schedule.definition.targetAgentId === setup.agentId,
        'headless_scope_mismatch', 'Access recovery cannot replace or retarget the original schedule');
      return changed('headless_setup', setup, { state: 'ready', blocker: null, readiness: p.receipt,
        ...(setup.connectionRebind ? { connectionRebind: { ...setup.connectionRebind, state: 'ready', readyAt: new Date().toISOString() } } : {}) });
    }
    const installed = store.apply(actor, 'schedule.install', { id: setup.scheduleId, definition: { nodeId: setup.nodeId, targetAgentId: setup.agentId,
      instructions: `Follow the job contract at ${grant.directory}/${grant.contract} and submit the result via relay_work_submit.${grant.permissions.mcp ? ' MCP tools are available via relay_mcp_tools and relay_mcp_call.' : ''}${grant.permissions.shell ? ' Shell is available via relay_shell_call.' : ''}${grant.capabilities ? ' Native task/artifact tools are enabled.' : ''} Do not inspect or expose credentials.`,
      cron: grant.schedule.cron, timezone: grant.schedule.timezone, reviewPolicy: 'none', enabled: true,
      ...(setup.runResultNotifications !== undefined ? { runResultNotifications: setup.runResultNotifications } : {}) } }, { headlessSetup: setup });
    store.event('schedule.install', installed, actor, setup.id);
    return changed('headless_setup', setup, { state: 'ready', readiness: p.receipt, scheduleRevision: installed.revision });
  }
  requireValue(false, 'invalid_action', 'Unknown headless setup action');
}
