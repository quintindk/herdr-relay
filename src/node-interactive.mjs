import { SPAN_KIND, withSpan } from './telemetry.mjs';
import { connect } from 'node:net';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { NativeReceivers } from './native-receivers.mjs';
import { nativeConnection } from './native-enrol.mjs';
import { canonicalDirectory, withinRoots, interactiveTerminal } from './interactive-contract.mjs';
import { digest, now, RelayError, requireValue } from './protocol.mjs';
import { inspectInteractiveCheckpoint } from './node-interactive-recovery.mjs';

export function herdrRpc(socketPath, method, params) {
  return withSpan('herdr.rpc', { kind: SPAN_KIND.CLIENT, attributes: { 'herdr.operation': method } }, () => {
    requireValue(isAbsolute(socketPath), 'invalid_herdr_config', 'Explicit local Herdr socket required');
    return new Promise((resolve, reject) => {
      const id = randomUUID(), socket = connect(socketPath);
      let data = '', finished = false;
      const finish = (error, result) => { if (finished) return; finished = true; clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(result); };
      const timer = setTimeout(() => finish(Object.assign(Error('Herdr request outcome is uncertain'), { code: 'herdr_uncertain' })), 40000);
      socket.setEncoding('utf8');
      socket.on('connect', () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
      socket.on('error', error => finish(error)); socket.on('close', () => finish(Object.assign(Error('Herdr disconnected'), { code: 'herdr_uncertain' })));
      socket.on('data', chunk => {
        data += chunk;
        if (data.length > 4 * 1024 * 1024) { finish(Error('Herdr response too large')); return; }
        const end = data.indexOf('\n'); if (end < 0) return;
        try {
          const response = JSON.parse(data.slice(0, end));
          requireValue(response.id === id && !response.error && response.result, 'herdr_uncertain', 'Herdr outcome was not verified');
          finish(null, response.result);
        } catch (error) { finish(error); }
      });
    });
  });
}

const directoryIdentity = directory => {
  requireValue(realpathSync(directory) === directory && lstatSync(directory).isDirectory(), 'directory_identity_changed', 'Canonical existing workspace directory required');
  const stat = lstatSync(directory);
  return { directory, dev: stat.dev, ino: stat.ino };
};
const exactPlacement = (snapshot, op, ready = false) => {
  const p = op.placement;
  const panes = snapshot.panes.filter(item => item.pane_id === p.paneId || item.terminal_id === p.terminalId);
  requireValue(panes.length === 1 && panes[0].pane_id === p.paneId && panes[0].terminal_id === p.terminalId &&
    panes[0].workspace_id === p.workspaceId && panes[0].tab_id === p.tabId && panes[0].cwd === op.directory,
    'placement_changed', 'Prepared pane identity or workspace changed');
  const agents = snapshot.agents.filter(item => item.pane_id === p.paneId);
  if (!ready) return { pane: panes[0], agent: agents[0] };
  const agent = agents[0];
  if (!agent?.agent_session || agent.launch_pending || agent.interactive_ready === false) return null;
  requireValue(agents.length === 1 && agent.agent === 'opencode' && agent.agent_session.kind === 'id' &&
    agent.agent_session.value === op.sessionId && agent.cwd === op.directory && agent.terminal_id === p.terminalId &&
    agent.workspace_id === p.workspaceId && agent.tab_id === p.tabId,
    'native_placement_mismatch', 'Herdr does not contain the exact prepared native session');
  return { pane: panes[0], agent };
};

// The same addressed-request driver runs locally and remotely. It never uses
// owner credentials or sends native work. Filesystem, pane and process effects
// have their own durable intent; absent observations never permit replay.
// Sync confirmed Relay agent renames to their attached Herdr workspace labels.
// Best-effort: an unavailable Herdr socket or detached session never blocks ticks.
export async function syncHerdrWorkspaceRenames(journal, config = {}, dependencies = {}) {
  const records = new NativeReceivers(journal);
  const pending = records.list('enrolment').filter(enrolment =>
    Number.isSafeInteger(enrolment.nameRevision) && enrolment.nameRevision > 0 &&
    (records.get(`herdr-workspace-rename:${enrolment.id}`)?.nameRevision ?? 0) < enrolment.nameRevision);
  if (!pending.length) return [];
  const snapshots = new Map(), synced = [];
  const resolveSocket = agentId => {
    const own = records.get(`interactive-driver:${agentId}`);
    if (own?.herdrSocketPath && existsSync(own.herdrSocketPath)) return own.herdrSocketPath;
    if (config.interactive?.herdrSocketPath && existsSync(config.interactive.herdrSocketPath)) return config.interactive.herdrSocketPath;
    if (config.herdr?.socketPath && existsSync(config.herdr.socketPath)) return config.herdr.socketPath;
    const sockets = [...new Set(records.list('interactive-driver').map(d => d.herdrSocketPath).filter(p => p && existsSync(p)))];
    return sockets.length === 1 ? sockets[0] : null;
  };
  const resolveSessionId = agentId => {
    const cached = journal.db.prepare("SELECT data FROM cached_entities WHERE kind='agent' AND id=?").get(agentId);
    const entity = cached && JSON.parse(cached.data).entity;
    if (entity?.conversationId) return entity.conversationId;
    const receiver = records.receiver(agentId);
    const binding = receiver?.state === 'active' && receiver.bindingId ? records.get(`native-binding:${receiver.bindingId}`) : null;
    return binding?.identity?.sessionId ?? null;
  };
  for (const enrolment of pending) {
    try {
      if (typeof enrolment.name !== 'string' || !enrolment.name.trim() || enrolment.name.length > 256 ||
        /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(enrolment.name)) continue;
      const sessionId = resolveSessionId(enrolment.id);
      if (!sessionId) continue;
      const socket = dependencies.rpc ? '__injected__' : resolveSocket(enrolment.id);
      if (!socket) continue;
      const callRpc = dependencies.rpc ?? ((method, params) => herdrRpc(socket, method, params));
      let view = snapshots.get(socket);
      if (!view) {
        view = (await callRpc('session.snapshot', {})).snapshot;
        if (!Array.isArray(view?.agents) || !Array.isArray(view?.workspaces)) continue;
        snapshots.set(socket, view);
      }
      const herdrAgent = view.agents.find(item => item.agent === 'opencode' && item.agent_session?.kind === 'id' && item.agent_session?.value === sessionId);
      if (!herdrAgent?.workspace_id) continue;
      const workspace = view.workspaces.find(ws => ws.workspace_id === herdrAgent.workspace_id);
      if (!workspace) continue;
      if (workspace.label !== enrolment.name) {
        await callRpc('workspace.rename', { workspace_id: workspace.workspace_id, label: enrolment.name });
        workspace.label = enrolment.name;
      }
      records.put(`herdr-workspace-rename:${enrolment.id}`, { nameRevision: enrolment.nameRevision, name: enrolment.name,
        workspaceId: workspace.workspace_id, syncedAt: now() });
      synced.push({ agentId: enrolment.id, workspaceId: workspace.workspace_id, name: enrolment.name, nameRevision: enrolment.nameRevision });
    } catch {}
  }
  return synced;
}

export async function tickInteractive(journal, api, config, resolveBinding, dependencies = {}) {
  return withSpan('node.interactive_loop', {}, async () => {
    await runInteractiveTick(journal, api, config, resolveBinding, dependencies);
    await syncHerdrWorkspaceRenames(journal, config, dependencies);
  });
}

async function runInteractiveTick(journal, api, config, resolveBinding, dependencies) {
  const records = new NativeReceivers(journal);
  const native = dependencies.native ?? (() => nativeConnection({ serviceRegistration: config.interactive?.serviceRegistration }));
  const rejectAttachment = async (operation, error) => {
    const agent = await api('GET', `/v1/agents/${encodeURIComponent(operation.binding.agentId)}`);
    journal.transaction(() => {
      records.reject(operation, error, agent);
      if (agent?.deletedAt && agent.nodeId === journal.nodeId) records.markDeleted(agent);
    });
  };
  for (const request of records.list('interactive-request')) {
    let driverSocket;
    const rpc = dependencies.rpc ?? ((method, params) => herdrRpc(driverSocket, method, params));
    const snapshot = async () => {
      const value = (await rpc('session.snapshot', {})).snapshot;
      requireValue(value?.protocol === 22 && ['agents', 'panes', 'tabs', 'workspaces'].every(k => Array.isArray(value[k])),
        'invalid_herdr_snapshot', 'A complete supported Herdr snapshot is required');
      return value;
    };
    // Receipt reconciliation is not a fresh permission to mutate. Finish a
    // proved local attachment (or restore after a definitive refusal) even if
    // cancellation/revocation arrived while its reply was lost.
    const attempt = request.repair?.attempt;
    const attachmentKey = `interactive-${digest(request.id)}${attempt ? `-repair-${attempt}` : ''}`;
    const publicationKey = key => `interactive:${request.id}:${attempt ? `attempt-${attempt}:` : ''}${key}`;
    const attachment = records.get(`attachment:${attachmentKey}`);
    if (attachment?.state === 'pending') {
      const publication = journal.receipt(publicationKey('attach'));
      if (publication?.state === 'recorded') records.confirm(attachment, publication.receipt);
      else if (['conflict', 'refused'].includes(publication?.state)) {
        try { await rejectAttachment(attachment, { code: publication.error }); } catch {}
      }
    }
    let op = records.get(`interactive-op:${request.id}`) ?? { id: request.id, directory: request.directory, phase: 'initial' };
    const resolveCheckpointDriverSocket = () => {
      const reported = records.list('interactive-driver').filter(driver => existsSync(driver.herdrSocketPath));
      const sockets = [...new Set(reported.map(driver => driver.herdrSocketPath))];
      return op.driverSocket ?? config.interactive?.herdrSocketPath ?? config.herdr?.socketPath ??
        reported.find(driver => driver.agentId === request.agentId)?.herdrSocketPath ??
        reported.find(driver => driver.agentId === request.requesterAgentId)?.herdrSocketPath ??
        (sockets.length === 1 ? sockets[0] : undefined);
    };
    const matchesPreviousReceiver = (receiver, state) => {
      if (request.instance !== 'ensure' || request.newEnrolment || !request.previousConversationId) return false;
      if (receiver?.state !== state || !receiver.bindingId || receiver.generation < request.expectedBindingRevision) return false;
      const existingBinding = records.get(`native-binding:${receiver.bindingId}`);
      return existingBinding?.identity?.sessionId === request.previousConversationId &&
        existingBinding.identity.directory === op.directory;
    };
    const sameSessionReceiver = receiver => matchesPreviousReceiver(receiver, 'active');
    const pendingSameSessionReceiver = receiver => matchesPreviousReceiver(receiver, 'pending');
    const awaitingReceiverRefresh = receiver => receiver?.key !== attachmentKey && pendingSameSessionReceiver(receiver);
    const writeReceiverContext = receiver => records.put(`interactive-context:${receiver.bindingId}`, {
      requestId: request.id, requesterAgentId: request.requesterAgentId, topic: request.topic ?? '', authority: 'discussion_context_only', at: now(),
    });
    const confirmSameSessionReceiver = async (receiver, staleMessage) => {
      const agent = await api('GET', `/v1/agents/${encodeURIComponent(request.agentId)}`);
      const sameScope = agent.conversationId === op.sessionId && agent.directory === op.directory;
      if (sameScope && agent.bindingId === receiver.bindingId && agent.bindingRevision === receiver.generation) {
        const latest = records.receiver(request.agentId);
        return latest?.state === 'active' && latest.bindingId === receiver.bindingId && latest.generation === receiver.generation;
      }
      // The backend confirmed the same chat; wait for the local receiver to catch up.
      if (sameScope && agent.bindingRevision > receiver.generation) return false;
      throw new RelayError('stale_binding', staleMessage, 409);
    };
    const save = patch => { op = records.put(`interactive-op:${request.id}`, { ...op, ...patch }); return op; };
    const authority = () => api('GET', `/v1/provision_requests/${encodeURIComponent(request.id)}/authority?driverProtocol=1`);
    const command = async (key, action, payload) => {
      const fullKey = publicationKey(key);
      journal.queue({ key: fullKey, action, payload }); await journal.flush(api);
      const receipt = journal.receipt(fullKey);
      requireValue(receipt?.state === 'recorded', 'publication_pending', 'Provisioning mutation awaits a receipt');
      return receipt.receipt;
    };
    const progress = async (state, extra = {}, { beforeQueue, keySuffix = '' } = {}) => {
      const current = await api('GET', `/v1/provision_requests/${encodeURIComponent(request.id)}`);
      if (current.state === state) return current;
      if (beforeQueue && !beforeQueue(current)) return null;
      return command(`progress-${state}-${current.revision}${keySuffix}`, 'interactive.progress', { id: request.id, expectedRevision: current.revision, state, ...extra });
    };
    try {
      driverSocket = resolveCheckpointDriverSocket();
      if (interactiveTerminal.includes(request.state)) {
        if (['blocked', 'cancelled'].includes(request.state)) {
          const features = (await api('GET', '/v1/info')).features;
          if (features?.interactiveRecovery) {
            const inspection = await inspectInteractiveCheckpoint(journal, records, api, request, records.get(`interactive-op:${request.id}`), { snapshot, native });
            const current = await api('GET', `/v1/provision_requests/${encodeURIComponent(request.id)}`);
            if (current.revision === request.revision && (digest(current.checkpoint ?? null) !== digest(inspection.checkpoint) ||
              current.admission?.state === 'reserved' && inspection.checkpoint.safe))
              await command(`inspect-${current.revision}-${digest(inspection.checkpoint)}`, 'interactive.repair_checkpoint', { id: request.id,
                expectedRevision: current.revision, checkpoint: inspection.checkpoint });
          }
        }
        continue;
      }
      const { grant } = await authority();
      if (request.state === 'waiting_node_upgrade' && op.phase === 'blocked' && op.blocker === 'interactive_node_upgrade_required' && !request.repair) {
        requireValue(!op.directoryIntent && !op.directoryIdentity && !op.sessionId && !op.workspaceIntent && !op.startIntent && !op.bindingId,
          'repair_checkpoint_changed', 'The old driver has unexpected effects. Inspect this preparation before continuing.', 409);
        save({ phase: 'initial', blocker: undefined });
      }
      if (request.repair && op.repairAppliedAttempt !== request.repair.attempt) {
        const inspection = await inspectInteractiveCheckpoint(journal, records, api, { ...request, state: 'blocked' }, op, { snapshot, native });
        requireValue(inspection.checkpoint.safe && digest(inspection.checkpoint) === request.repair.checkpointHash,
          'repair_checkpoint_changed', 'Local preparation changed since repair approval. Inspect the original resources before continuing.', 409);
        for (const key of inspection.refusedKeys) {
          const item = journal.receipt(key);
          journal.recordPublication({ ...item, state: 'superseded', outcome: 'refused', applied: false, effectsUncertain: false,
            repairRequestId: request.repair.requestId, reconciliation: 'terminal_request_fence_and_absent_enrolment' });
        }
        save({ ...inspection.reconciled, phase: inspection.checkpoint.phase, repairAppliedAttempt: request.repair.attempt, blocker: undefined });
      }
      let policy = config.interactive;
      if (grant.managed) {
        const reported = records.list('interactive-driver').filter(driver => existsSync(driver.herdrSocketPath));
        const own = reported.find(driver => driver.agentId === request.requesterAgentId);
        const sockets = [...new Set(reported.map(driver => driver.herdrSocketPath))];
        const socket = op.driverSocket ?? policy?.herdrSocketPath ?? config.herdr?.socketPath ?? own?.herdrSocketPath ?? (sockets.length === 1 ? sockets[0] : undefined);
        if (!socket && op.phase === 'initial' && !op.directoryIntent) {
          await progress('waiting_driver', { reason: sockets.length > 1 ? 'Select the destination Herdr driver; multiple instances are available.' : 'Waiting for a verified Herdr connection from an enrolled TUI.' });
          continue;
        }
        policy = { ...policy, mode: grant.mode, roots: grant.roots, profiles: grant.profiles, maxAgents: grant.maxAgents,
          allowNewEnrolments: grant.allowNewEnrolments, allowCreateDirectories: grant.allowCreateDirectories,
          allowReplacement: grant.allowReplacement, herdrSocketPath: socket };
      }
      requireValue(policy && ['roots', 'localUser'].includes(policy.mode) && isAbsolute(policy.herdrSocketPath ?? ''),
        'interactive_not_configured', 'Destination node has no interactive provisioning policy');
      driverSocket = policy.herdrSocketPath;
      requireValue(canonicalDirectory(request.directory) && (policy.mode === 'localUser' || Array.isArray(policy.roots) && withinRoots(request.directory, policy.roots.map(p => grant.managed && !existsSync(p) ? p : realpathSync(p)))) &&
        (grant.mode === 'localUser' || withinRoots(request.directory, grant.roots)), 'provisioning_directory_forbidden', 'Destination policy refuses this workspace');
      requireValue((policy.profiles ?? ['build']).includes(request.profile), 'profile_forbidden', 'Native profile is not allowed by this node');
      const guard = async () => {
        await authority();
        if (op.directoryIdentity) requireValue(digest(directoryIdentity(op.directory)) === digest(op.directoryIdentity), 'directory_identity_changed', 'Workspace directory was replaced');
        const receiver = records.receiver(request.agentId);
        if (awaitingReceiverRefresh(receiver)) return false;
        if (op.bindingId) requireValue(receiver?.state === 'active' &&
          (receiver.bindingId === op.bindingId || op.sessionId === request.previousConversationId && sameSessionReceiver(receiver)),
          'stale_binding', 'The prepared receiver was replaced');
        else requireValue((receiver?.generation ?? 0) === request.expectedBindingRevision && receiver?.state !== 'pending' ||
          receiver?.key === attachmentKey || sameSessionReceiver(receiver), 'stale_binding', 'Receiving chat changed during preparation');
        return true;
      };
      if (awaitingReceiverRefresh(records.receiver(request.agentId))) continue;
      if (op.phase === 'initial') {
        if (grant.managed) {
          try { await snapshot(); }
          catch { await progress('waiting_driver', { reason: 'Waiting for the destination Herdr driver to become available.' }); continue; }
          if (!op.driverSocket) save({ driverSocket });
        }
        if (request.admissionRequired) {
          const current = await authority(), localCeiling = grant.managed ? grant.maxAgents : policy.maxAgents ?? 10;
          const admitted = await command(`reserve-${current.request.revision}-${current.capacity.version}`, 'interactive.reserve', {
            id: request.id, expectedRevision: current.request.revision, localCeiling });
          if (admitted.state === 'waiting_capacity') {
            const inspection = await inspectInteractiveCheckpoint(journal, records, api, admitted, op, { snapshot, native });
            if (digest(admitted.checkpoint ?? null) !== digest(inspection.checkpoint)) await command(`inspect-${admitted.revision}-${digest(inspection.checkpoint)}`,
              'interactive.repair_checkpoint', { id: request.id, expectedRevision: admitted.revision, checkpoint: inspection.checkpoint });
            continue;
          }
          requireValue(['reserved', 'existing', 'consumed'].includes(admitted.admission?.state), 'interactive_admission_required', 'A confirmed reservation is required before filesystem effects');
        }
        await progress('accepted'); if (!await guard()) continue;
        if (!existsSync(op.directory)) {
          requireValue(request.createDirectory && policy.allowCreateDirectories && grant.allowCreateDirectories, 'directory_creation_forbidden', 'Directory does not exist and creation is not authorised');
          if (request.worktree && request.worktreeSource && existsSync(request.worktreeSource)) {
            if (!existsSync(dirname(op.directory))) mkdirSync(dirname(op.directory), { recursive: true, mode: 0o700 });
            const parent = realpathSync(dirname(op.directory));
            requireValue(join(parent, basename(op.directory)) === op.directory, 'provisioning_directory_forbidden', 'New directory escaped its canonical parent');
            save({ directoryIntent: true, worktree: true });
            const branch = `relay/${String(request.name).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || request.id}`;
            try { execFileSync('git', ['-C', request.worktreeSource, 'worktree', 'add', '-b', branch, op.directory], { stdio: 'pipe' }); }
            catch { execFileSync('git', ['-C', request.worktreeSource, 'worktree', 'add', '--detach', op.directory], { stdio: 'pipe' }); }
            writeFileSync(join(op.directory, '.relay-workspace-owner'), request.id, { mode: 0o600, flag: 'wx', flush: true });
          } else {
            requireValue(existsSync(dirname(op.directory)), 'directory_parent_missing', 'The new agent folder needs an existing parent directory');
            const parent = realpathSync(dirname(op.directory));
            requireValue(join(parent, basename(op.directory)) === op.directory, 'provisioning_directory_forbidden', 'New directory escaped its canonical parent');
            save({ directoryIntent: true });
            mkdirSync(op.directory, { mode: 0o700 });
            writeFileSync(join(op.directory, '.relay-workspace-owner'), request.id, { mode: 0o600, flag: 'wx', flush: true });
          }
        } else if (op.directoryIntent) {
          requireValue(readFileSync(join(op.directory, '.relay-workspace-owner'), 'utf8') === request.id,
            'directory_creation_uncertain', 'Existing directory was not proved to be created by this request');
        }
        save({ directoryIdentity: directoryIdentity(op.directory), phase: 'directory' });
        continue;
      }
      if (!await guard()) continue;
      if (op.phase === 'directory') {
        if (request.newEnrolment) {
          requireValue(policy.allowNewEnrolments && records.list('enrolment').length < Math.min(policy.maxAgents ?? 10, grant.maxAgents) ||
            records.get(`enrolment:${request.agentId}`), 'agent_limit', 'New enrolment is disabled or the local agent limit was reached');
          // A repaired directory-phase request still needs admission before
          // enrolment. The original directory and identity are reused.
          if (request.admissionRequired) {
            const current = await authority();
            const admitted = await command(`reserve-${current.request.revision}-${current.capacity.version}`, 'interactive.reserve', {
              id: request.id, expectedRevision: current.request.revision, localCeiling: grant.managed ? grant.maxAgents : policy.maxAgents ?? 10 });
            if (admitted.state === 'waiting_capacity') continue;
          }
          const enrolment = records.enrol({ id: request.agentId, directory: op.directory, name: request.name, transport: 'tools' });
          await command('enrol', 'interactive.enrol', { id: request.id });
          requireValue(enrolment.id === request.agentId, 'agent_identity_changed', 'Prepared enrolment identity differs');
        } else requireValue(records.get(`enrolment:${request.agentId}`)?.directory === op.directory, 'enrolment_missing', 'Destination has no matching local enrolment');
        const connection = await native();
        let existing;
        if (request.instance === 'ensure' && request.previousConversationId) {
          try { existing = await connection.client.session.get({ sessionID: request.previousConversationId }); }
          catch (error) { if (error.status !== 404 && !['NotFoundError', 'SessionNotFoundError'].includes(error.name)) throw error; }
          if (existing?.time.archived) existing = null;
          if (existing) requireValue(existing.location?.directory === op.directory && !existing.parentID && !existing.revert, 'native_identity_mismatch', 'Existing receiving session changed scope');
        }
        requireValue(existing || !request.previousConversationId || grant.allowReplacement && policy.allowReplacement,
          'replacement_forbidden', 'Opening a replacement requires an explicit grant and local policy');
        let model = existing?.model ?? policy.model ?? request.model;
        if (!model) {
          const profile = await connection.client.agent.get({ agentID: request.profile, location: { directory: op.directory } });
          const fallback = profile.data.model ?? (await connection.client.model.default({ location: { directory: op.directory } })).data;
          requireValue(fallback?.id && fallback.providerID, 'native_model_unavailable', 'No explicit or resolvable model for the new native session');
          model = { id: fallback.id, providerID: fallback.providerID,
            ...(fallback.variant && fallback.variant !== 'default' ? { variant: fallback.variant } : {}) };
        }
        save({ sessionId: existing?.id ?? request.desiredSessionId, model, phase: 'selected' });
        continue;
      }
      const connection = await native();
      const session = async () => {
        let value;
        try { value = await connection.client.session.get({ sessionID: op.sessionId }); }
        catch (error) { if (error.status !== 404 && !['NotFoundError', 'SessionNotFoundError'].includes(error.name)) throw error; }
        if (!value && op.sessionId === request.desiredSessionId && op.phase === 'selected') {
          requireValue(!op.sessionIntent, 'native_create_uncertain', 'A previous native session create has no observation. No resend is permitted.', 409);
          if (!await guard()) return;
          save({ sessionIntent: true });
          value = await connection.client.session.create({ id: op.sessionId, location: { directory: op.directory }, agent: request.profile, model: op.model,
            title: request.name, metadata: { relayProvisionRequest: request.id, relayDiscussionTopic: request.topic ?? '' } });
        }
        requireValue(value?.id === op.sessionId && value.location?.directory === op.directory && !value.time.archived && !value.parentID && !value.revert &&
          (op.sessionId !== request.desiredSessionId || value.metadata?.relayProvisionRequest === request.id), 'native_identity_mismatch', 'Exact prepared native session unavailable');
        if (op.model) requireValue(value.model?.id === op.model.id && value.model.providerID === op.model.providerID &&
          (!op.model.variant || op.model.variant === 'default' || value.model.variant === op.model.variant),
            'native_model_changed', 'Native model differs from the explicitly resolved model');
        if (op.sessionIntent && !op.sessionObserved) save({ sessionObserved: true });
        return value;
      };
      const currentSession = await session();
      if (!currentSession) continue;
      if (op.phase === 'selected') {
        const view = await snapshot();
        const matches = view.agents.filter(a => a.agent_session?.kind === 'id' && a.agent_session.value === op.sessionId);
        requireValue(matches.length <= 1, 'ambiguous_placement', 'The native session appears in multiple Herdr panes');
        if (matches.length) {
          const a = matches[0];
          requireValue(a.cwd === op.directory && a.agent === 'opencode', 'native_placement_mismatch', 'Existing pane belongs to another workspace or harness');
          save({ reused: true, placement: { workspaceId: a.workspace_id, tabId: a.tab_id, paneId: a.pane_id, terminalId: a.terminal_id }, phase: 'opening' });
          continue;
        }
        await progress('preparing_workspace');
        const label = `relay-${digest(request.id).slice(0, 20)}`;
        if (!op.workspaceIntent) {
          if (!await guard()) continue;
          save({ workspaceIntent: { label, beforeIds: view.workspaces.map(w => w.workspace_id) } });
          const result = await rpc('workspace.create', { cwd: op.directory, label, focus: false,
            ...(policy.environment ? { env: policy.environment } : {}) });
          const pane = result.root_pane;
          requireValue(result.type === 'workspace_created' && pane?.cwd === op.directory && pane.workspace_id === result.workspace?.workspace_id &&
            pane.tab_id === result.tab?.tab_id && pane.pane_id && pane.terminal_id, 'herdr_uncertain', 'Workspace create receipt did not prove its placement');
          save({ placement: { workspaceId: pane.workspace_id, tabId: pane.tab_id, paneId: pane.pane_id, terminalId: pane.terminal_id }, reused: false, phase: 'workspace' });
        } else {
          const candidates = view.workspaces.filter(w => w.label === label && !op.workspaceIntent.beforeIds.includes(w.workspace_id));
          requireValue(candidates.length <= 1, 'ambiguous_placement', 'Multiple possible workspace create outcomes');
          const panes = view.panes.filter(p => p.workspace_id === candidates[0]?.workspace_id && p.cwd === op.directory);
          if (!candidates.length || panes.length !== 1) { save({ blocker: 'workspace_create_uncertain' }); await progress('uncertain', { reason: 'Workspace create outcome is uncertain. No resend is permitted.' }); continue; }
          const p = panes[0];
          save({ placement: { workspaceId: p.workspace_id, tabId: p.tab_id, paneId: p.pane_id, terminalId: p.terminal_id }, reused: false, phase: 'workspace' });
        }
        continue;
      }
      if (op.phase === 'workspace') {
        const view = await snapshot(), { pane } = exactPlacement(view, op);
        if (!op.startIntent) {
          requireValue(!pane.agent && !view.agents.some(a => a.pane_id === pane.pane_id && a.agent), 'pane_occupied', 'Prepared shell is no longer empty');
          await progress('opening_chat'); if (!await guard()) continue;
          save({ startIntent: true });
          await rpc('agent.start', { pane_id: pane.pane_id, name: `relay-${digest(request.id).slice(0, 20)}`, kind: 'opencode', args: ['--session', op.sessionId], timeout_ms: 30000 });
          save({ phase: 'opening' });
        } else {
          if (!exactPlacement(view, op, true)) { save({ blocker: 'native_start_uncertain' }); await progress('uncertain', { reason: 'Interactive launch is unproved. No resend is permitted.' }); continue; }
          save({ phase: 'opening' });
        }
        continue;
      }
      if (op.phase === 'opening') {
        if (!exactPlacement(await snapshot(), op, true)) continue;
        save({ phase: 'attaching' }); continue;
      }
      if (op.phase === 'attaching') {
        await progress('attaching'); if (!await guard()) continue;
        const verifyReceiver = receiver => {
          writeReceiverContext(receiver);
          save({ bindingId: receiver.bindingId, generation: receiver.generation, phase: 'verifying' });
        };
        if (request.instance === 'ensure' && op.sessionId === request.previousConversationId) {
          const currentReceiver = records.receiver(request.agentId);
          if (sameSessionReceiver(currentReceiver)) {
            if (await confirmSameSessionReceiver(currentReceiver, 'Receiving chat changed during preparation')) verifyReceiver(currentReceiver);
            continue;
          }
        }
        const authFile = join(config.stateDirectory, `native-auth-${digest([connection.url, connection.password])}.json`);
        if (!existsSync(authFile)) writeFileSync(authFile, JSON.stringify({ password: connection.password }), { mode: 0o600, flag: 'wx', flush: true });
        const operation = records.prepare({ agentId: request.agentId, identity: { sessionId: currentSession.id, projectId: currentSession.projectID,
          directory: op.directory, createdAt: currentSession.time.created }, url: connection.url, authFile,
          expectedGeneration: request.expectedBindingRevision, key: attachmentKey });
        if (operation.state === 'pending') {
          let agent;
          try { agent = await command('attach', 'interactive.attach', { id: request.id, attachment: operation.command.payload }); }
          catch (error) {
            const publication = journal.receipt(publicationKey('attach'));
            // Flush may fail on a different command, before or after this one.
            if (publication?.state === 'pending') continue;
            if (publication?.state === 'recorded') agent = publication.receipt;
            else if (['conflict', 'refused'].includes(publication?.state)) {
              await rejectAttachment(operation, { code: publication.error });
              throw new RelayError(publication.error, 'Backend refused this attachment', publication.refusal?.status ?? 409);
            } else throw error;
          }
          records.confirm(operation, agent);
        }
        const receiver = records.receiver(request.agentId);
        requireValue(receiver.state === 'active' && receiver.bindingId === operation.binding.id, 'stale_binding', 'Attachment was superseded');
        verifyReceiver(receiver); continue;
      }
      if (op.phase === 'verifying') {
        const receiverMatchesOp = () => {
          const latest = records.receiver(request.agentId);
          return latest?.state === 'active' && latest.bindingId === op.bindingId && latest.generation === op.generation;
        };
        const currentReceiver = records.receiver(request.agentId);
        if (awaitingReceiverRefresh(currentReceiver)) continue;
        if (currentReceiver?.bindingId !== op.bindingId && op.sessionId === request.previousConversationId && sameSessionReceiver(currentReceiver)) {
          if (!await confirmSameSessionReceiver(currentReceiver, 'The prepared receiver was replaced')) continue;
          writeReceiverContext(currentReceiver);
          save({ bindingId: currentReceiver.bindingId, generation: currentReceiver.generation });
        }
        const binding = await resolveBinding(request.agentId);
        if (binding?.id !== op.bindingId) continue;
        await binding.native.snapshot();
        if (!exactPlacement(await snapshot(), op, true)) continue;
        if (!await guard()) continue;
        if (!receiverMatchesOp()) continue;
        // Keep the recovery marker until placement and attachment are proven.
        // Naming is presentation only and must never replay an attachment.
        let workspaceNameState = 'unconfirmed';
        try {
          requireValue(typeof request.name === 'string' && request.name.trim() && request.name.length <= 256 &&
            !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(request.name), 'invalid_workspace_label', 'Safe agent label required');
          await rpc('workspace.rename', { workspace_id: op.placement.workspaceId, label: request.name });
          workspaceNameState = 'renamed';
        } catch {}
        save({ workspaceNameState });
        if (!receiverMatchesOp()) continue;
        const receipt = { ...op.placement, agentId: request.agentId, conversationId: op.sessionId, bindingId: op.bindingId,
          generation: op.generation, directory: op.directory, reused: op.reused, readyAt: now(), ...(currentSession.model ? { model: currentSession.model } : {}) };
        const keySuffix = op.generation > request.expectedBindingRevision ? `-g${op.generation}` : '';
        let readyKey, published;
        try {
          published = await progress('ready', { receipt }, { keySuffix, beforeQueue: current => {
            if (!receiverMatchesOp()) return false;
            readyKey = publicationKey(`progress-ready-${current.revision}${keySuffix}`);
            return journal.receipt(readyKey)?.state !== 'superseded';
          } });
        } catch (error) {
          if (error.code !== 'stale_binding' || request.instance !== 'ensure' || op.sessionId !== request.previousConversationId) throw error;
          const currentAgent = await api('GET', `/v1/agents/${encodeURIComponent(request.agentId)}`);
          if (!(currentAgent.conversationId === op.sessionId && currentAgent.directory === op.directory && currentAgent.bindingRevision > op.generation)) throw error;
          const item = readyKey && journal.receipt(readyKey);
          // Retire only the exact ready attempt rejected by the backend, not another outbox failure.
          if (!item || !['conflict', 'refused'].includes(item.state) || item.error !== 'stale_binding' || item.applied === true || item.receipt) throw error;
          journal.db.prepare('UPDATE outbox SET state=?,data=? WHERE key=? AND state=?').run('superseded', JSON.stringify({
            ...item, state: 'superseded', outcome: 'refused', applied: false, effectsUncertain: false, inspectionRequired: false,
          }), readyKey, item.state);
          continue;
        }
        if (published) save({ phase: 'ready', receipt: published.receipt });
      }
    } catch (error) {
      // Do not expose native auth, environment, raw CLI errors or arbitrary
      // transport messages through backend progress records.
      const reason = typeof error.code === 'string' ? error.code : 'provisioning_transport_unavailable';
      save({ blocker: reason });
      if (error.code === 'herdr_uncertain' || error.code === 'native_create_uncertain' ||
        op.sessionIntent && !op.sessionObserved && op.phase === 'selected' && (!error.status || error.status >= 500) ||
        op.workspaceIntent && !op.placement || op.startIntent && op.phase === 'workspace') {
        try { await progress('uncertain', { reason }); } catch {}
      } else if (error.status && error.status < 500 || ['interactive_not_configured', 'profile_forbidden', 'agent_limit', 'directory_creation_forbidden', 'directory_parent_missing',
        'provisioning_directory_forbidden', 'directory_identity_changed', 'directory_creation_uncertain', 'ambiguous_placement', 'placement_changed',
        'native_placement_mismatch', 'pane_occupied', 'enrolment_missing', 'enrolment_exists', 'native_identity_mismatch', 'native_model_unavailable', 'native_model_changed'].includes(error.code)) {
        try { await progress('blocked', { reason }); save({ resumePhase: op.phase === 'blocked' ? op.resumePhase : op.phase, phase: 'blocked' }); } catch {}
      }
    }
  }
}
