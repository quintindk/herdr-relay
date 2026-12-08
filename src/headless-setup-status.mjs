import { runResultNotifications } from './run-result-notifications.mjs';

export async function listHeadlessGrants(api) {
  const items = [];
  let cursor;
  do {
    const page = await api('GET', `/v1/headless_grants?${new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) })}`);
    items.push(...page.items); cursor = page.nextCursor;
  } while (cursor);
  return { items, complete: true };
}

export async function readHeadlessSetupStatus(api, id, { nodeId, checkLocalAccess, readLocalState } = {}) {
  const setup = await api('GET', `/v1/headless_setups/${encodeURIComponent(id)}`);
  let schedule = null;
  try { schedule = await api('GET', `/v1/schedules/${encodeURIComponent(setup.scheduleId)}`); }
  catch (error) { if (error.status !== 404) throw error; }
  const local = setup.nodeId === nodeId && Boolean(readLocalState);
  let blocker = setup.blocker ?? null;
  try {
    const { grant } = await api('GET', `/v1/headless_setups/${encodeURIComponent(setup.id)}/authority`);
    if (local) await checkLocalAccess?.(setup, grant);
  } catch (error) {
    if (blocker !== 'agent_deleted') blocker = error.code ?? 'headless_grant_unavailable';
  }
  const scheduleScoped = !schedule || schedule.definition.nodeId === setup.nodeId && schedule.definition.targetAgentId === setup.agentId;
  if (!scheduleScoped && !blocker) blocker = 'headless_scope_mismatch';
  const scheduleEnabled = Boolean(schedule && scheduleScoped && schedule.definition.enabled && !schedule.cancelled);
  const { installed, op } = local ? readLocalState(setup) : {};
  const activationPending = setup.contract && setup.appliedContractRevision !== setup.contract.revision;
  let state = setup.state;
  if (blocker) state = !scheduleScoped || ['ready', 'blocked'].includes(state) ? 'blocked' : 'waiting_for_access';
  else if (activationPending) state = 'awaiting_contract_activation';
  else if (state === 'ready' && schedule?.appliedRevision !== schedule?.revision) state = 'awaiting_schedule_ack';
  return { id: setup.id, agentId: setup.agentId, scheduleId: setup.scheduleId, state,
    blocker, local, scheduleEnabled, revision: schedule?.revision ?? null, appliedRevision: schedule?.appliedRevision ?? null,
    runResultNotifications: runResultNotifications((scheduleScoped ? schedule?.definition.runResultNotifications : undefined) ?? setup.runResultNotifications),
    contract: setup.contract ?? null, appliedContractRevision: setup.appliedContractRevision ?? 0,
    contractActivation: setup.contractActivation ? { ...setup.contractActivation, localState: op?.contractActivation?.state ?? null,
      blocker: activationPending ? op?.contractBlocker ?? null : null,
      wait: activationPending ? op?.contractWait?.requestId === setup.contract.requestId ? op.contractWait : {
        reason: 'awaiting_node_activation_check', requestId: setup.contract.requestId,
      } : null } : null,
    connectionRebind: setup.connectionRebind ?? null,
    nextFiring: local && state === 'ready' && scheduleEnabled && schedule.revision === schedule.appliedRevision &&
      installed?.definition.revision === schedule.revision && installed.state === 'active' ? installed.nextAt : null,
    runtime: 'shared-auth-headless', restartRequired: false };
}
