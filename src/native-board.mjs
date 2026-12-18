import { randomUUID } from 'node:crypto';
import { secretMetadata, secretAuditMetadata } from './secrets-metadata.mjs';
import { recordOperationMetric, withSpan } from './telemetry.mjs';
import { digest, requireValue, validKey } from './protocol.mjs';
import { validateMatrixUsername } from './matrix-identity.mjs';
import { previewCron } from './cron-schedule.mjs';
import { nativeAgentLabel, nativeAttention } from './native-board-attention.mjs';
import { buildGrantsView } from './grants-view.mjs';
import { runResultNotifications } from './run-result-notifications.mjs';
import { agentName } from './agent-name.mjs';
import { canonicalDirectory, withinRoots } from './interactive-contract.mjs';
import { collaborationRequest } from './collaboration.mjs';
import { nativeBoardLifecycle } from './native-board-lifecycle.mjs';
import { canMarkInboxRead } from './inbox-read.mjs';
import { presenceFresh } from './presence.mjs';

export function boardLocalIdentity(context) {
  return context?.scope?.kind === 'node_operator' && context.nodeId === context.scope.nodeId && context.instanceId
    ? { localNodeId: context.nodeId, localInstanceId: context.instanceId } : {};
}

export function boardExecutionCommand(task, key, payload, collaboration) {
  requireValue(typeof payload.targetAgentId === 'string' && payload.targetAgentId && typeof payload.instructions === 'string' &&
    payload.instructions.trim() && payload.instructions.length <= 4000, 'invalid_handover', 'Select an agent and provide a bounded handover');
  requireValue(payload.reviewPolicy === undefined || ['none', 'human'].includes(payload.reviewPolicy), 'unsupported_policy', 'Use none or human review');
  return { key, action: 'execution.request', payload: { id: `execution_${digest([task.id, key])}`, taskId: task.id, taskRevision: task.revision,
    targetAgentId: payload.targetAgentId, reviewPolicy: payload.reviewPolicy ?? 'none',
    ...(payload.allowDelegation !== undefined ? { allowDelegation: payload.allowDelegation } : {}), ...(collaboration ? { collaboration } : {}),
    instructions: `Read task ${task.reference ?? task.id} (${task.id}), its description and comments before acting.\nHuman handover:\n${payload.instructions.trim()}` } };
}

export function nativeBoard(api, { decisionJournal, localNodeId, localInstanceId, ownerGrantApi } = {}) {
  const terminalId = `terminal:${randomUUID()}`;
  const grantApi = ownerGrantApi ?? api;
  const all = (collection, signal, filters = {}) => withSpan('board.load_collection', { attributes: { kind: collection } },
    span => readCollection(collection, signal, filters, span));
  const readCollection = async (collection, signal, filters, span) => {
    const items = [];
    const cursors = new Set(), ids = new Set();
    let cursor, pageCount = 0;
    try {
      do {
        const page = await api('GET', `/v1/${collection}?${new URLSearchParams({ limit: '100', ...filters, ...(cursor ? { cursor } : {}) })}`, undefined, { signal });
        pageCount++;
        requireValue(page && Array.isArray(page.items), 'invalid_backend_response', 'Native board requires a complete collection page');
        for (const item of page.items) {
          requireValue(item && typeof item.id === 'string' && !ids.has(item.id), 'invalid_backend_response', 'Native board collection contains duplicate or invalid identities');
          ids.add(item.id);
        }
        items.push(...page.items); cursor = page.nextCursor;
        requireValue(items.length <= 100000 && (!cursor || typeof cursor === 'string' && !cursors.has(cursor)),
          'incomplete_collection', 'Native board collection is too large or has a repeated cursor');
        if (cursor) cursors.add(cursor);
      } while (cursor);
    }
    finally { span.setAttributes({ page_count: pageCount, item_count: items.length }); }
    return items;
  };
  const scoped = task => ({ ...task, companyId: 'native',
    identifier: task.reference || task.identifier || task.source?.metadata?.identifier ||
      (task.id.length > 24 ? `${task.id.slice(0,12)}…${task.id.slice(-8)}` : task.id),
    assigneeUserId: task.responsibleUserId, assigneeAgentId: null });
  const publicationItems = (security = false) => (decisionJournal?.pending() ?? []).filter(p => p.command.action.startsWith('grant.') === security).map(p => ({
    id: `publication:${p.key}`, kind: 'publication', entityId: p.command.payload.id, key: p.key, section: 'pending',
    title: p.state === 'conflict' ? 'Decision refused: inspect before trying again' : 'Confirmed decision awaiting acknowledgement',
    summary: `${p.command.action}: ${p.command.payload.body ?? p.command.payload.reason ?? p.command.payload.name ?? 'acknowledgement'}`,
    context: p.state === 'conflict' ? `Refused (${p.error}). Dismiss this refused operation, then reopen the current item for a fresh decision.`
      : 'Outcome is unconfirmed. Retry reuses your original confirmation and operation key.',
    from: 'This terminal', stateLabel: p.state === 'conflict' ? 'Decision refused' : 'Publication unconfirmed', publicationState: p.state,
    action: p.state === 'conflict' ? 'dismiss' : 'retry', error: p.error, command: p.command, instanceId: p.instance,
  }));
  const load = signal => withSpan('board.load', {}, () => readBoardData(signal));
  const readBoardData = async signal => {
    const collections = ['tasks', 'agents', 'nodes', 'schedules', 'questions', 'executions', 'occurrences', 'notifications', 'monitor_results', 'headless_setups'];
    const [info, ...values] = await Promise.all([api('GET', '/v1/info', undefined, { signal }), ...collections.map(name => all(name, signal))]);
    requireValue(info.userId && info.instanceId, 'invalid_backend_response', 'Native board requires backend and human identity');
    const data = Object.fromEntries(collections.map((name, i) => [name, values[i]]));
    data.owner_messages = info.features?.ownerInboxMessages ? await all('owner_messages', signal, { status: 'unread' }) : [];
    let grants = { pending: [], active: [], history: [] }, nodePolicies = {};
    if (info.features?.grantsManagement) {
      const names = ['provision_grants', 'headless_grants', 'task_reference_grants', 'review_grants', 'grant_requests', 'grant_decisions', 'provision_requests'];
      const records = Object.fromEntries(await Promise.all(names.map(async name => [name, await all(name, signal)])));
      grants = buildGrantsView({ requests: records.grant_requests, decisions: records.grant_decisions,
        grants: { interactive: records.provision_grants, headless: records.headless_grants, reference: records.task_reference_grants, review: records.review_grants },
        agents: data.agents, nodes: data.nodes, preparations: records.provision_requests, userId: info.userId });
      const publications = publicationItems(true), locked = new Set(publications.map(p => p.entityId));
      grants.pending = [...publications, ...grants.pending.filter(item => !locked.has(item.entityId))];
      nodePolicies = Object.fromEntries(await Promise.all(data.nodes.map(async node => {
        try { return [node.id, await api('GET', `/v1/nodes/${encodeURIComponent(node.id)}/provisioning-policy`, undefined, { signal })]; }
        catch { return [node.id, null]; }
      })));
    }
    const { inbox, attention } = nativeAttention({ ...data, monitorResults: data.monitor_results, userId: info.userId });
    return { ...data, info, attention, grants, nodePolicies, inbox: [...publicationItems(), ...inbox].map(item => ({ ...item, instanceId: item.instanceId ?? info.instanceId })) };
  };
  const localNode = (nodes, info) => localNodeId && localInstanceId === info.instanceId ? nodes.find(n => n.id === localNodeId) : null;
  const presentAgent = (agent, nodes, info) => {
    const node = nodes.find(node => node.id === agent.nodeId);
    const at = Date.now(), fresh = presenceFresh(node?.lastSeenAt, at) && presenceFresh(agent.lastSeenAt, at);
    const reported = agent.availability ?? 'unknown';
    const local = localNode(nodes, info);
    return { ...agent, remote: Boolean(agent.remote), matrixUsername: agent.matrixUsername ?? null,
      companyId: 'native', rawName: agent.name, displayName: nativeAgentLabel(agent),
      locality: local ? agent.nodeId === local.id ? 'local' : 'remote' : 'unknown',
      name: `${nativeAgentLabel(agent)} @ ${node?.name ?? 'Unknown node'} / ${node?.machine?.hostname ?? 'machine not advertised'}`,
      nodeName: node?.name ?? 'Unknown node', nodeLastSeenAt: node?.lastSeenAt ?? null,
      machineName: node?.machine?.hostname ?? 'Not advertised', machinePlatform: node?.machine?.platform ?? null,
      reportedAvailability: reported, availabilityLabel: fresh && reported === 'offline' ? 'Offline' : fresh && reported === 'busy' ? 'Busy (reported)'
        : fresh && reported === 'available' ? 'Available (reported)' : 'Unknown or stale',
      availability: !fresh ? 'unknown' : reported === 'offline' ? 'offline' : ['busy', 'available'].includes(reported) ? 'present' : 'unknown',
      nativeState: 'unknown', bridgeState: null };
  };
  const routine = (schedule, agents = [], setups = []) => {
    const d = schedule.definition;
    const target = agents.find(a => a.id === d.targetAgentId);
    const setup = setups.find(s => s.id === target?.headlessSetupId);
    const contractPending = setup?.contract && setup.appliedContractRevision !== setup.contract.revision;
    const workerBlocked = target?.headlessSetupId && (!setup || setup.state !== 'ready');
    const pending = schedule.appliedRevision !== schedule.revision;
    const expired = d.expiresAt && Date.parse(d.expiresAt) <= Date.now();
    const state = pending ? 'change_pending' : schedule.cancelled ? 'cancelled' : schedule.transfer?.state === 'requested' || schedule.transfer?.state === 'fenced' ? 'transferring'
      : !d.enabled ? 'paused' : expired ? 'expired' : contractPending ? 'awaiting_contract_activation' : workerBlocked ? 'worker_unavailable' : 'active';
    const preview = state === 'active' ? d.cron ? previewCron(d.cron, d.timezone).nextRuns[0] : Date.parse(d.at) > Date.now() ? d.at : null : null;
    const next = preview && (!d.expiresAt || Date.parse(preview) < Date.parse(d.expiresAt)) ? preview : null;
    return { id: schedule.id, scheduleId: schedule.id, routineId: schedule.id, companyId: 'native', title: schedule.id,
      state, backendStatus: pending ? 'change pending' : 'applied', revision: schedule.revision, appliedRevision: schedule.appliedRevision,
      enabled: d.enabled, cancelled: !!schedule.cancelled,
      intent: d.intent ?? 'job', executionMode: d.targetFolder ? 'interactive_folder' : d.targetConversationId ? 'interactive_exact' :
        agents.find(a => a.id === d.targetAgentId)?.standingGrant ? 'interactive_agent' : agents.find(a => a.id === d.targetAgentId)?.mode === 'interactive' ? 'interactive_exact' : 'headless',
      cron: d.cron ?? `at ${d.at}`, timezone: d.timezone ?? 'Africa/Johannesburg', nextRunAt: next ?? null, nextRunIsEstimate: true,
      target: d.targetFolder ?? d.targetAgentId ?? 'human', targetAgentId: d.targetAgentId, targetConversationId: d.targetConversationId,
       targetDirectory: d.targetFolder, ownerNodeId: d.nodeId,
       runResultNotifications: runResultNotifications(d.runResultNotifications),
       contractRevision: setup?.contract?.revision ?? null, appliedContractRevision: setup?.appliedContractRevision ?? null,
       delivery: { state: pending ? 'change_pending' : state,
         reason: contractPending ? `Approved contract revision ${setup.contract.revision}, applied ${setup.appliedContractRevision ?? 0}. Admission waits for node activation. Inspect coordinator setup status for the exact local wait.`
           : workerBlocked ? `Worker setup ${setup?.state ?? 'unavailable'}${setup?.blocker ? `: ${setup.blocker}` : ''}. No admission readiness established.`
             : `Requested revision ${schedule.revision}, applied ${schedule.appliedRevision ?? 0}. Local node owns admission and clock.` } };
  };
  const readBoard = async signal => {
    const { tasks, agents, nodes, schedules, inbox, attention, info, grants, nodePolicies, headless_setups } = await load(signal);
    return { companies: [{ id: 'native', name: 'Relay' }], projects: [], nodes, routines: schedules.map(s => routine(s, agents, headless_setups)),
      info: { features: { matrixGateway: Boolean(info.features?.matrixGateway), operationalMemory: Boolean(info.features?.operationalMemory), secretsBroker: Boolean(info.features?.secretsBroker) } },
      memoryAvailable: Boolean(info.features?.operationalMemory),
      secretsAvailable: Boolean(info.features?.secretsBroker),
      inbox, grants, grantsAvailable: !!info.features?.grantsManagement, collaborationAvailable: !!info.features?.boundedCollaboration,
      interactiveRecoveryAvailable: !!info.features?.interactiveRecovery, agentRenamingAvailable: !!info.features?.agentRename,
      agentDeletionAvailable: !!info.features?.agentDeletion, scheduleManagementAvailable: !!info.features?.humanScheduleManagement, nodePolicies,
      tasks: tasks.map(t => ({ ...scoped(t), instanceId: info.instanceId, ...attention(t), responsibleName: t.responsibleUserId === info.userId ? 'You' : t.responsibleUserId })),
      showEmptyLocalBoard: false,
      localNode: localNode(nodes, info) ? { id: localNodeId, name: localNode(nodes, info).name ?? localNodeId } : null,
      agents: agents.map(agent => presentAgent(agent, nodes, info)), fetchedAt: new Date().toISOString(), warnings: ['Native task view. Assignment is separate from execution.',
        'Schedule next times are clock previews, not admission receipts. Occurrence history contains published receipts, not all local pending/running work.'] };
  };
  const board = {
    ...nativeBoardLifecycle(api, { decisionJournal, all }),
    async listSecrets({ project } = {}) {
      const { items } = await api('GET', project === undefined ? '/v1/secrets' : `/v1/secrets?${new URLSearchParams({ project })}`);
      return { items: items.map(secretMetadata) };
    },
    async listSecretAudit({ agentId, key, mode, decision, limit, cursor } = {}) {
      const params = new URLSearchParams(Object.entries({ agentId, key, mode, decision, limit, cursor }).filter(([, value]) => value !== undefined));
      const page = await api('GET', `/v1/secrets/audit${params.size ? `?${params}` : ''}`);
      return { items: page.items.map(secretAuditMetadata), nextCursor: typeof page.nextCursor === 'string' ? page.nextCursor : null };
    },
    listMemories({ scope, scopes, kind, status, pinnedOnly, cursor, limit } = {}) {
      const params = new URLSearchParams(Object.entries({ scope, scopes, kind, status, pinnedOnly, cursor, limit }).filter(([, value]) => value !== undefined));
      return api('GET', `/v1/memories?${params}`);
    },
    searchMemories({ query, scope, scopes, kinds, tags, status, pinnedOnly, limit } = {}) {
      const params = new URLSearchParams(Object.entries({ q: query, scope, scopes, kinds, tags, status, pinnedOnly, limit }).filter(([, value]) => value !== undefined));
      return api('GET', `/v1/memories/search?${params}`);
    },
    approveMemory: ({ id }) => api('PATCH', `/v1/memories/${encodeURIComponent(id)}`, { status: 'active' }),
    pinMemory: ({ id, pinned }) => api('PATCH', `/v1/memories/${encodeURIComponent(id)}`, { pinned }),
    deleteMemory: ({ id }) => api('DELETE', `/v1/memories/${encodeURIComponent(id)}`),
    putMemory: payload => api('POST', '/v1/memories', payload),
    read(signal) {
      return withSpan('board.read', {}, async () => {
        const started = performance.now();
        let status = 'ok';
        try { return await readBoard(signal); }
        catch (error) { status = 'error'; throw error; }
        finally { recordOperationMetric({ name: 'board.read', durationMs: performance.now() - started, status }); }
      });
    },
    async detailAgent({ agentId }) {
      const { agents, nodes, tasks, executions, schedules, attention, info } = await load();
      const agent = agents.find(a => a.id === agentId);
      requireValue(agent, 'agent_missing', 'Agent no longer appears in the directory');
      const taskIds = new Set(executions.filter(e => e.targetAgentId === agentId && !['completed', 'cancelled', 'failed', 'rejected'].includes(e.state)).map(e => e.taskId));
      return { agent: presentAgent(agent, nodes, info), tasks: tasks.filter(t => taskIds.has(t.id)).map(t => ({ title: t.title, attentionLabel: attention(t).attentionLabel })),
        persistentSchedules: schedules.filter(s => s.definition.targetAgentId === agent.id && !s.definition.targetConversationId).length,
        historicalAttempts: executions.filter(e => e.targetAgentId === agent.id && e.bindingId && e.bindingId !== agent.bindingId &&
          !['completed', 'cancelled', 'failed', 'rejected'].includes(e.state)).map(e => ({ id: e.id, state: e.state, conversationId: e.targetConversationId })) };
    },
    pendingDecisions: publicationItems,
    async setAgentRemote({ agentId, enabled, username, key = randomUUID() }) {
      requireValue(typeof agentId === 'string' && agentId.length > 0 && agentId.length <= 256 && !/[\s\x00-\x1f]/.test(agentId) &&
        typeof enabled === 'boolean' && (enabled || username === undefined),
        'invalid_request', 'An exact agent ID and boolean enabled flag are required. Username is only valid when enabling');
      requireValue(validKey(key), 'invalid_key', 'Use a bounded non-empty idempotency key');
      if (username !== undefined) validateMatrixUsername(username);
      const [info, agents, identity] = await Promise.all([api('GET', '/v1/info'),
        all('agents', undefined, { includeArchived: 'true' }), api('GET', '/v1/identity')]);
      requireValue(identity.type === 'user' && identity.id === info.userId, 'forbidden', 'Human operator context required', 403);
      // Collection lookup preserves dot IDs. The detail route is only safe for
      // other IDs and can still distinguish a tombstone from a missing agent.
      const agent = agents.find(item => item.id === agentId) ?? (agentId === '.' || agentId === '..' ? null :
        await api('GET', `/v1/agents/${encodeURIComponent(agentId)}`));
      requireValue(agent, 'not_found', 'Unknown agent', 404);
      requireValue(!agent.deletedAt, 'agent_deleted', 'Deleted agents cannot change Matrix access', 410);
      requireValue(agent.mode === 'interactive', 'invalid_agent_mode', 'Only interactive agents can change Matrix access');
      if (identity.scope) requireValue(identity.scope.kind === 'node_operator' &&
        (identity.scope.nodeId !== agent.nodeId || identity.scope.mode === 'localUser' || canonicalDirectory(agent.directory) && withinRoots(agent.directory, identity.scope.roots ?? [])),
        'operator_scope_mismatch', 'Agent is outside this operator workspace scope', 403);
      return api('POST', '/v1/commands', { key, action: 'agent.remote', payload: { id: agentId, enabled, ...(username !== undefined && { username }) } });
    },
    async prepareAgentRename({ agentId }) {
      const [info, agent, identity] = await Promise.all([api('GET', '/v1/info'), api('GET', `/v1/agents/${encodeURIComponent(agentId)}`), api('GET', '/v1/identity')]);
      requireValue(info.features?.agentRename, 'backend_upgrade_required', 'Upgrade the backend to rename agents');
      requireValue(!agent.deletedAt, 'agent_deleted', 'Deleted agents cannot be renamed or reactivated', 410);
      requireValue(identity.type === 'user' && identity.id === info.userId, 'forbidden', 'Human operator context required', 403);
      if (identity.scope) requireValue(identity.scope.kind === 'node_operator' &&
        (identity.scope.nodeId !== agent.nodeId || identity.scope.mode === 'localUser' || canonicalDirectory(agent.directory) && withinRoots(agent.directory, identity.scope.roots ?? [])),
        'operator_scope_mismatch', 'Agent is outside this operator workspace scope', 403);
      requireValue(!decisionJournal?.pending().some(p => p.command.action === 'agent.rename' && p.command.payload.id === agentId),
        'decision_pending', 'Reconcile the original confirmed rename in Inbox first');
      return { agentId: agent.id, name: agent.name, expectedNameRevision: agent.nameRevision ?? 0, nodeId: agent.nodeId,
        directory: agent.directory, instanceId: info.instanceId };
    },
    async renameAgent({ agentId, expectedNameRevision, instanceId, key, name }) {
      requireValue(decisionJournal && key && instanceId, 'decision_storage_required', 'A durable confirmed rename is required');
      name = agentName(name);
      const command = { key, action: 'agent.rename', payload: { id: agentId, expectedNameRevision, name } };
      const previous = decisionJournal.inspect(key);
      if (!previous) {
        const fresh = await board.prepareAgentRename({ agentId });
        requireValue(fresh.instanceId === instanceId, 'backend_identity_changed', 'Backend changed since the rename preview');
        requireValue(fresh.expectedNameRevision === expectedNameRevision, 'stale_agent_name', 'Agent name changed. Reopen the rename preview', 409);
      }
      const agent = await decisionJournal.submit(api, command, instanceId);
      return { state: 'recorded', agent, message: previous ? 'Original rename reconciled. Refreshing the current agent name.'
        : `Agent renamed to ${agent.name}.` };
    },
    async prepareHandback({ taskId }) {
      const { tasks, executions, agents, nodes, info } = await load();
      requireValue(info.features?.taskRevisionHandback, 'backend_upgrade_required', 'Backend must support RC4 task-revision-fenced human handback');
      const task = tasks.find(t => t.id === taskId);
      requireValue(task, 'task_missing', 'Task no longer exists');
      requireValue(!decisionJournal?.pending().some(p => p.command.action === 'execution.request' && p.command.payload.taskId === taskId),
        'decision_pending', 'Reconcile the original pending handover in Inbox first');
      const active = executions.filter(e => e.taskId === taskId && !['completed', 'cancelled', 'failed', 'rejected'].includes(e.state));
      requireValue(active.length <= 1, 'handback_ambiguous', 'Multiple assignments require individual inspection');
      const execution = active[0];
      requireValue(!execution || !['done', 'cancelled'].includes(task.status), 'task_terminal', 'Inspect the existing assignment separately; this task is already closed');
      requireValue(!execution?.result && !['in_review', 'monitor_review'].includes(execution?.state), 'review_required', 'Review the submitted result instead of discarding it');
      requireValue(!execution || !executions.some(e => e.parentExecutionId === execution.id && !['completed', 'cancelled', 'failed', 'rejected'].includes(e.state)),
        'child_work_pending', 'Inspect and withdraw outstanding child assignments separately');
      return { taskId, task: scoped(task), expectedRevision: task.revision, instanceId: info.instanceId, alreadyHuman: !execution,
        workerName: execution ? nativeAgentLabel(agents.find(a => a.id === execution.targetAgentId)) : null,
        nodeName: execution ? nodes.find(n => n.id === execution.targetNodeId)?.name ?? 'Unknown node' : null,
        executionId: execution?.id ?? null, executionRevision: execution?.revision ?? null };
    },
    async handbackTask({ taskId, expectedRevision, instanceId, executionId, executionRevision, key, reason }) {
      requireValue(decisionJournal && key && executionId && typeof reason === 'string' && reason.trim() && reason.trim().length <= 2000,
        'invalid_handback', 'Exact human handback preview and reason required');
      const command = { key, action: 'execution.handback', payload: { id: executionId, expectedRevision: executionRevision,
        taskRevision: expectedRevision, reason: reason.trim() } };
      const previous = decisionJournal.inspect(key);
      if (!previous) {
        const fresh = await board.prepareHandback({ taskId });
        requireValue(fresh.instanceId === instanceId && fresh.expectedRevision === expectedRevision && fresh.executionId === executionId &&
          fresh.executionRevision === executionRevision, 'stale_handback', 'Task or assignment changed. Inspect a fresh handback preview');
      } else requireValue(previous.command.payload.id === executionId, 'decision_conflict', 'Original handback identity changed');
      const execution = await decisionJournal.submit(api, command, instanceId);
      requireValue(execution.taskId === taskId, 'invalid_decision_receipt', 'Handback task differs from the preview');
      return { state: 'recorded', execution, message: 'Assignment withdrawn. Task returned to Todo.' };
    },
    async dispatchTask({ taskId, expectedRevision, instanceId, key, payload }) {
      requireValue(decisionJournal && key && payload?.targetAgentId && typeof payload.instructions === 'string' &&
        payload.instructions.trim() && payload.instructions.length <= 4000, 'invalid_handover', 'Select an agent and provide a bounded handover');
      requireValue(payload.allowDelegation === undefined || typeof payload.allowDelegation === 'boolean', 'invalid_handover', 'Collaboration must be an explicit handover choice');
      requireValue(payload.reviewPolicy === undefined || ['none', 'human'].includes(payload.reviewPolicy), 'unsupported_policy', 'Use none or human review');
      const collaboration = payload.collaboration === undefined ? undefined : collaborationRequest(payload.collaboration);
      requireValue(!collaboration || payload.allowDelegation === true, 'invalid_handover', 'A collaborative handover must allow delegation');
      const previous = decisionJournal.inspect(key);
      if (previous) {
        const command = previous.command;
        const marker = '\nHuman handover:\n';
        requireValue(command.action === 'execution.request' && command.payload.taskId === taskId && command.payload.taskRevision === expectedRevision &&
          command.payload.targetAgentId === payload.targetAgentId && command.payload.instructions.includes(marker) &&
          command.payload.reviewPolicy === (payload.reviewPolicy ?? 'none') &&
          command.payload.instructions.slice(command.payload.instructions.indexOf(marker) + marker.length) === payload.instructions.trim() &&
          (command.payload.allowDelegation ?? false) === (payload.allowDelegation ?? false) &&
          digest(command.payload.collaboration ?? null) === digest(collaboration ?? null),
        'decision_conflict', 'Confirmed handover payload changed');
        const execution = await decisionJournal.submit(api, command, previous.instance);
        return { state: 'recorded', execution, message: 'Original execution request reconciled. No additional work was sent.' };
      }
      requireValue(!(decisionJournal.pending().some(item => item.command.action === 'execution.request' && item.command.payload.taskId === taskId)),
        'decision_pending', 'This task has an unconfirmed execution request. Reconcile its original key from Inbox');
      const task = await api('GET', `/v1/tasks/${encodeURIComponent(taskId)}`);
      requireValue(task.revision === expectedRevision, 'stale_revision', 'Task changed. Refresh and inspect the handover again', 409);
      const info = await api('GET', '/v1/info');
      requireValue(!instanceId || info.instanceId === instanceId, 'backend_identity_changed', 'Backend identity changed since the task preview. No work was requested');
      requireValue(!collaboration || info.features?.boundedCollaboration, 'backend_upgrade_required', 'Upgrade the backend and owning nodes for bounded collaboration');
      const command = boardExecutionCommand(task, key, payload, collaboration);
      const execution = await decisionJournal.submit(api, command, info.instanceId);
      return { state: 'recorded', execution, message: 'Execution requested. Delivery waits for the designated receiver and available capacity.' };
    },
    pendingGrantDecisions: () => publicationItems(true),
    async detailGrant({ id }) {
      const data = await load();
      const item = [...data.grants.pending, ...data.grants.active, ...data.grants.history].find(item => item.id === id);
      requireValue(item, 'grant_unavailable', 'Security item changed. Refresh Grants');
      return { ...item, instanceId: data.info.instanceId };
    },
    async decideGrant({ item, key, decision, reason, scope }) {
      requireValue(decisionJournal && item && key, 'decision_storage_required', 'Durable Grants decision storage required');
      if (item.kind === 'publication') {
        if (item.action === 'dismiss') decisionJournal.dismiss(item.key); else await decisionJournal.retry(grantApi, item.key);
        return { state: 'recorded', message: item.action === 'dismiss' ? 'Refused security decision dismissed.' : 'Original security decision reconciled.' };
      }
      const pending = item.section === 'pending';
      requireValue(pending || item.canRevoke, 'grant_unavailable', 'This record is history, not a revocable permission. Inspect its linked preparation instead.');
      const command = pending ? { key, action: 'grant.request_decide', payload: { id: item.entityId, expectedRevision: item.revision,
        requestHash: item.requestHash, decision, reason: reason ?? '', ...(decision === 'allow_scope' ? { scope: scope ?? item.scope } :
          decision === 'approve_once' && item.kind === 'interactive' && scope ? { scope } : {}) } } :
        { key, action: 'grant.revoke', payload: { id: item.entityId, kind: item.kind, expectedRevision: item.revision, reason: reason ?? '' } };
      await decisionJournal.submit(grantApi, command, item.instanceId);
      return { state: 'recorded', message: pending ? decision === 'reject' ? 'Permission rejected. No operation started.' : item.kind === 'headless_contract' ? 'Instruction revision approved. Activation waits for a settled worker and node acknowledgement. Existing scope is unchanged.' : 'Permission recorded. The saved preparation resumes automatically.' : 'Permission revoked. Existing processes were not terminated.' };
    },
    async prepareInteractiveRepair({ id, scope }) {
      const info = await api('GET', '/v1/info');
      requireValue(info.features?.interactiveRecovery, 'backend_upgrade_required', 'Upgrade the backend for linked preparation repair');
      const preview = await api('POST', '/v1/interactive-repair-preview', { id, ...(scope ? { scope } : {}) });
      return { ...preview, instanceId: info.instanceId };
    },
    async requestInteractiveRepair({ key, id, preview, reason }) {
      requireValue(decisionJournal && key && preview?.eligible && preview.instanceId, 'repair_not_eligible',
        `Repair is not ready: ${preview?.reason ?? 'inspect the exact preparation first'}`);
      const payload = { id, preparationId: preview.preparationId, expectedRevision: preview.expectedRevision,
        scope: preview.scope, previewHash: preview.previewHash, reason: reason ?? '' };
      await decisionJournal.submit(grantApi, { key, action: 'grant.repair_request', payload }, preview.instanceId);
      return { state: 'recorded', message: 'Repair permission requested. Approve its exact changes in Grants → Pending. The original task and preparation are retained.' };
    },
    async createGrant({ key, payload }) {
      requireValue(decisionJournal, 'decision_storage_required', 'Durable Grants decision storage required');
      const info = await api('GET', '/v1/info');
      await decisionJournal.submit(grantApi, { key, action: 'grant.create', payload }, info.instanceId);
      return { state: 'recorded', message: 'Standing permission created. Matching waiting requests resume automatically.' };
    },
    async detailInbox({ id }) {
      const local = publicationItems().find(item => item.id === id);
      if (local) return local;
      const data = await load();
      const item = data.inbox.find(item => item.id === id);
      requireValue(item, 'decision_unavailable', 'This item changed or was resolved. Refresh Inbox');
      return item;
    },
    async markInboxRead({ item, key }) {
      requireValue(decisionJournal, 'decision_storage_required', 'Durable read acknowledgement storage is required');
      requireValue(canMarkInboxRead(item) && typeof item.entityId === 'string' && item.entityId &&
        Number.isSafeInteger(item.revision) && item.revision > 0 && typeof item.instanceId === 'string' && item.instanceId && typeof key === 'string' && key,
      'read_unavailable', 'Select an unread message, informational result or reminder');
      const payload = { id: item.entityId, expectedRevision: item.revision };
      const pending = decisionJournal.pending().find(record => record.command.action === item.action &&
        record.command.payload.id === item.entityId);
      requireValue(!pending || pending.state === 'pending' && pending.instance === item.instanceId && digest(pending.command.payload) === digest(payload),
        'decision_pending', 'Inspect the original read acknowledgement in Inbox before deciding again');
      const proposed = { key, action: item.action, payload };
      const command = pending?.command ?? decisionJournal.recorded(proposed, item.instanceId)?.command ?? proposed;
      const receipt = await decisionJournal.submit(api, command, item.instanceId);
      requireValue(receipt?.id === payload.id && receipt.state === (item.kind === 'owner_message' ? 'read' : 'acknowledged') && receipt.revision === payload.expectedRevision + 1,
        'invalid_decision_receipt', 'Read acknowledgement is unconfirmed. Reconcile the original operation in Inbox', 502);
      return { state: 'recorded', ...(item.kind === 'owner_message' ? { messageId: receipt.id } : { notificationId: receipt.id }), key: command.key,
        message: item.kind === 'owner_message' ? 'Message marked read. Full text and sender history are retained.' :
          item.kind === 'run_result' ? 'Result marked read. Outcome and future runs are unchanged.' : 'Reminder marked read. No model turn started.' };
    },
    async decideInbox({ item, body, decision, reason, key }) {
      requireValue(decisionJournal, 'decision_storage_required', 'Durable human decision storage is required');
      requireValue(item && typeof key === 'string' && key, 'invalid_request', 'Exact preview and stable operation key required');
      if (item.kind === 'publication') {
        if (item.action === 'dismiss') { decisionJournal.dismiss(item.key); return { state: 'recorded', message: 'Refused operation dismissed. Reopen the current item before deciding again.' }; }
        await decisionJournal.retry(api, item.key);
        return { state: 'recorded', message: 'Original confirmed decision published.' };
      }
      requireValue(!item.disabled && ['question.answer', 'execution.review', 'execution.monitor_review', 'occurrence.review', 'notification.acknowledge', 'owner_message.read'].includes(item.action),
        'decision_unavailable', 'This item does not permit a human decision');
      const payload = { id: item.entityId, expectedRevision: item.revision };
      if (item.kind === 'question') {
        requireValue(typeof body === 'string' && body.trim() && body.trim().length <= 4000, 'invalid_answer', 'Answer must contain 1..4000 characters');
        payload.body = body.trim();
      } else if (item.kind === 'review') {
        requireValue(['accept', 'reject'].includes(decision) && typeof reason === 'string' && reason.trim() && reason.trim().length <= 4000,
          'invalid_review', 'Exact decision and review reason required');
        Object.assign(payload, { candidate: item.candidate, decision, reason: reason.trim() });
      }
      if (!['execution.monitor_review', 'notification.acknowledge', 'owner_message.read'].includes(item.action)) payload.source = {
        conversationId: terminalId, messageId: `dialog:${key}`, digest: digest(payload),
      };
      await decisionJournal.submit(api, { key, action: item.action, payload }, item.instanceId);
      const message = item.kind === 'review' ? item.action === 'execution.monitor_review'
        ? decision === 'accept' ? 'Check accepted. Monitoring can continue within its existing window.' : 'Check rejected. Monitoring is blocked.'
        : item.action === 'occurrence.review' ? decision === 'accept' ? 'Scheduled result accepted.' : 'Scheduled result rejected. Future scheduled runs are unchanged.'
          : decision === 'accept' ? 'Result accepted. Task completed.' : 'Changes requested. Task returned to Todo; no new turn started.'
        : item.kind === 'owner_message' ? 'Message marked read. Full text and sender history are retained.' :
          item.kind === 'run_result' ? 'Result marked read. Outcome and future runs are unchanged.' : item.kind === 'reminder' ? 'Reminder acknowledged. No model turn started.' : item.effect;
      return { state: 'recorded', message };
    },
    async updateRunResultNotifications({ scheduleId, expectedRevision, policy, key }) {
      requireValue(decisionJournal && key, 'decision_storage_required', 'Durable human settings publication required');
      const info = await api('GET', '/v1/info');
      requireValue(info.features?.runResultNotifications, 'backend_upgrade_required', 'Backend must support run result notifications');
      const schedule = await decisionJournal.submit(api, { key, action: 'schedule.result_notifications', payload: {
        id: scheduleId, expectedRevision, runResultNotifications: runResultNotifications(policy),
      } }, info.instanceId);
      return { state: 'recorded', schedule, message: 'Run result notifications saved. Future runs use the settings after node acknowledgement.' };
    },
    async detailRoutine({ scheduleId }) {
      const schedule = await api('GET', `/v1/schedules/${encodeURIComponent(scheduleId)}`);
      const [agents, occurrences, executions, setups] = await Promise.all([all('agents'), all('occurrences'), all('executions'), all('headless_setups')]);
      return { ...routine(schedule, agents, setups), runs: occurrences.filter(o => o.scheduleId === scheduleId)
        .sort((a, b) => b.intendedAt.localeCompare(a.intendedAt)).slice(0, 50).map(o => {
          const execution = executions.find(e => e.id === o.id && e.localOccurrence && e.targetNodeId === o.nodeId);
          return { id: o.id, status: o.state, triggeredAt: o.intendedAt,
            summary: o.summary ?? (o.failure ? `${o.failure.message} (${o.failure.stage}/${o.failure.code})` : o.reason ?? ''), failure: o.failure ?? null, nativeOccurrence: true,
            linkedIssueId: execution?.taskId ?? null, nativeTaskId: execution?.taskId ?? null };
        }) };
    },
    async inspectTask({ taskId }) {
      const task = await api('GET', `/v1/tasks/${encodeURIComponent(taskId)}`);
      const { executions, questions } = await load();
      return { task: scoped(task), revision: task.revision, defaultHumanUserId: task.responsibleUserId,
        interactions: [...executions.filter(e => e.taskId === taskId && !['completed', 'failed', 'cancelled', 'rejected'].includes(e.state)),
          ...questions.filter(q => q.taskId === taskId && q.status === 'open' && q.blocking)].map(item => ({ id: item.id, status: 'pending' })) };
    },
    async detailTask({ taskId }) {
      const [{ tasks, executions, questions, attention, inbox, info }, comments] = await Promise.all([load(), all('comments')]);
      const task = tasks.find(t => t.id === taskId);
      requireValue(task, 'task_missing', 'Task not found');
      const attachments = info.features?.taskAttachments ? await all('task_attachments', undefined, { taskId }) : undefined;
      const execution = executions.filter(e => e.taskId === taskId && e.result).sort((a, b) => (b.result.sequence ?? 0) - (a.result.sequence ?? 0))[0];
      return { task: { ...scoped(task), ...attention(task), responsibleName: task.responsibleUserId === info.userId ? 'You' : task.responsibleUserId }, actions: inbox.filter(i => i.taskId === taskId),
        ...(attachments !== undefined ? { attachments } : {}),
        activity: [...questions.filter(q => q.taskId === taskId).map(q => `${q.status === 'answered' ? 'Answered' : 'Question'}: ${q.prompt}${q.answer ? ` — ${q.answer.body}` : ''}`),
          ...executions.filter(e => e.taskId === taskId && e.review).map(e => `Review ${e.review.decision}: ${e.review.reason}`)],
        revision: task.revision, comments: comments.filter(c => c.taskId === taskId).map(c => ({ ...c,
        authorUserId: c.author.type === 'user' ? c.author.id : null, authorAgentId: null })),
      result: execution?.result, review: execution?.state === 'in_review' ? { candidate: execution.result.candidate,
        interactionId: execution.id, executionRevision: execution.revision } : null };
    },
    async statusTask(input) {
      const result = await api('POST', '/v1/commands', { key: input.key ?? randomUUID(), action: 'task.update',
        payload: { id: input.taskId, expectedRevision: input.expectedRevision, changes: { status: input.payload.status },
          ...(input.payload.comment ? { comment: input.payload.comment } : {}) } });
      return { state: 'recorded', task: scoped(result), revision: result.revision, outcome: { confirmed: result.status === input.payload.status } };
    },
    async reviewTask(input) {
      const task = await api('GET', `/v1/tasks/${encodeURIComponent(input.taskId)}`);
      requireValue(task.revision === input.expectedRevision, 'stale_revision', 'Task changed since review preview');
      const execution = await api('GET', `/v1/executions/${encodeURIComponent(input.interactionId)}`);
      requireValue(execution.taskId === input.taskId && execution.result.candidate === input.candidate, 'stale_candidate', 'Candidate changed');
      const result = await api('POST', '/v1/commands', { key: input.key, action: 'execution.review', payload: {
        id: execution.id, expectedRevision: execution.revision, candidate: input.candidate, decision: input.action,
        reason: input.reason?.trim() || 'Accepted from native task board',
      } });
      return { state: 'recorded', decision: input.action, receipt: { status: input.action === 'accept' ? 'accepted' : 'rejected' },
        outcome: { confirmed: result.state === (input.action === 'accept' ? 'completed' : 'rejected') } };
    },
  };
  return board;
}
