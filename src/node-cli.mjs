#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { closeSync, mkdirSync, writeFileSync, existsSync, unlinkSync, lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { nativeBackendClient } from './backend-client.mjs';
import { NodeJournal } from './node-journal.mjs';
import { tickNode } from './node-execution.mjs';
import { startNodeService } from './node-service.mjs';
import { serviceLock } from './service-lock.mjs';
import { RelayError, requireValue, digest } from './protocol.mjs';
import { tickAutomation } from './node-automation.mjs';
import { hermesNodeBinding } from './node-hermes.mjs';
import { tickAgentNotices } from './node-notices.mjs';
import { bindingPresence, createHerdrSnapshotCache, herdrInventory, publishHerdrInventory, resolveLiveHerdrSockets } from './node-discovery.mjs';
import { nodeHeartbeat } from './node-heartbeat.mjs';
import { provisionNodeWorktree, finaliseNodeWorktree, retireNodeWorktree } from './node-resources.mjs';
import { nodeTasks } from './node-tasks.mjs';
import { enrolledDirectory, resolveFolderBinding } from './node-folder.mjs';
import { configureV2WorkerSession, v2WorkerInstructions, usesV2WorkerTools } from './node-worker-instructions.mjs';
import { NativeReceivers, receiverHotLoad, receiverRefresh, receiverWorkerIndex } from './native-receivers.mjs';
import { tickInteractive } from './node-interactive.mjs';
import { releaseVersion } from './release-info.mjs';
import { readPrivateConfig, writePrivateJson } from './private-files.mjs';
import { nodeAgentInstructions } from './node-agent-instructions.mjs';
import { tickHeadlessSetups, assertHeadlessAccess } from './node-headless-setup.mjs';
import { tickHeadlessContractUpdates } from './node-headless-contract.mjs';
import { HeadlessAccess } from '../packages/opencode-relay/headless-access.mjs';
import { NodeRunResultMessages } from './node-run-result-messages.mjs';
import { NodeStreamClient } from './node-stream-client.mjs';
import { openNoFollowDirectory } from './task-attachments-cli.mjs';
import { safeErrorCode } from './telemetry-policy.mjs';
import { createOpencodeFetch, extractEnvContext, initTelemetry, logTelemetry, recordOperationMetric, shutdownTelemetry,
  telemetryEnabled, withSpan } from './telemetry.mjs';

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const workerWorkspace = directory => {
  const { fd, path, entry } = openNoFollowDirectory(resolve(directory));
  try { return { directory: path, directoryIdentity: { dev: entry.dev, ino: entry.ino } }; }
  finally { closeSync(fd); }
};
const transientBindingStatus = status => status === 408 || status === 429 || status >= 500;
const transientBindingError = error => error?.code !== 'maintenance' && (transientBindingStatus(error?.status) || transientBindingStatus(error?.cause?.status) ||
  error?.name === 'ClientError' && error.reason === 'Transport' || error?.message === 'fetch failed' ||
  ['runtime_launch_uncertain', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT'].includes(error?.code) || error?.name === 'TimeoutError');
try {
  if (telemetryEnabled()) await initTelemetry({ serviceName: 'herdr-relay-node', serviceVersion: releaseVersion });
  const { values } = parseArgs({ options: { config: { type: 'string' } } });
  requireValue(values.config, 'invalid_request', 'Usage: node src/node-cli.mjs --config PRIVATE_JSON');
  const config = readPrivateConfig(resolve(values.config));
  requireValue(config.nodeId && config.stateDirectory && config.backend && Array.isArray(config.bindings), 'invalid_config', 'Node, state, backend and bindings required');
  requireValue(config.bindings.length <= 100, 'invalid_config', 'At most 100 explicit bindings supported');
  requireValue(!config.tasks || config.tasks.type === 'native', 'unsupported_provider_lifecycle',
    'Node execution requires the native Relay task backend');
  const directory = resolve(config.stateDirectory);
  const maintenance = () => existsSync(join(directory, 'maintenance.json'));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const unlock = serviceLock(directory);
  let journal, service, timer, streamClient;
  let pending = Promise.resolve(), closed = false;
  const close = async () => {
    if (closed) return;
    closed = true; clearTimeout(timer);
    try { await streamClient?.close(); await pending; await service?.close(); journal?.close(); unlock(); }
    finally { await shutdownTelemetry(); }
  };
  const start = async () => {
    const api = nativeBackendClient(config.backend);
    const infoPath = join(directory, 'backend-instance.json');
    let info;
    let connectedAtStartup = true;
    try {
      info = await api('GET', '/v1/info');
      if (!existsSync(infoPath)) writeFileSync(infoPath, JSON.stringify({ ...info, url: config.backend.url }), { flag: 'wx', mode: 0o600 });
      else {
        const pinned = readPrivateConfig(infoPath);
        requireValue(pinned.instanceId === info.instanceId && pinned.url === config.backend.url, 'backend_identity_mismatch', 'Node backend scope changed');
      }
    } catch (error) {
      if ((error.status && !transientBindingStatus(error.status)) || !existsSync(infoPath)) throw error;
      info = readPrivateConfig(infoPath);
      connectedAtStartup = false;
      requireValue(info.url === config.backend.url, 'backend_identity_mismatch', 'Offline backend URL changed');
    }
    requireValue(info.protocol === 'relay/0.2', 'protocol_mismatch', 'Native backend protocol mismatch');
    let backendConnected = connectedAtStartup, nextBackendProbe = 0;
    journal = new NodeJournal(join(directory, 'node.sqlite'), { nodeId: config.nodeId, instanceId: info.instanceId });
    const tasks = nodeTasks(journal, config.tasks, { nativeApi: api });
    const bindings = new Map();
    const ownedDefinitions = new Map();
    const workers = [];
    const nativeEndpoints = new Map();
    const socketPath = join(directory, 'node.sock');
    const receivers = new NativeReceivers(journal);
    const historicalBindings = new Map();
    const contextFiles = new Map();
    const updateStreamFeatures = async fresh => {
      if (closed || fresh?.instanceId !== info.instanceId || fresh.protocol !== info.protocol) return;
      if (fresh.features?.matrixGateway === true) {
        streamClient ??= new NodeStreamClient({ nodeId: config.nodeId, api, backend: config.backend, bindings, historicalBindings,
          isAgentRemote: agentId => journal.entity('agent', agentId)?.remote === true,
          getAgentRevision: agentId => journal.entity('agent', agentId)?.revision });
        streamClient.syncBindings();
      } else if (streamClient) {
        const current = streamClient;
        streamClient = undefined;
        await current.close();
      }
    };
    let tickStatus = 'ok';
    const reportPhaseError = (phase, error) => {
      tickStatus = 'error';
      console.error(JSON.stringify({ code: safeErrorCode(error?.code) ?? 'node_tick_failed' }));
      logTelemetry('error', 'node.tick_failed', { error, phase });
    };
    const phase = async (name, attributes, run) => {
      try { await withSpan(name, attributes, run); }
      catch (error) { reportPhaseError(name, error); }
    };
    const heartbeat = nodeHeartbeat({ journal, api, receivers, bindings, availability: (binding, ctx) => bindingPresence(binding, ctx),
      getInfo: async () => { const fresh = await api('GET', '/v1/info'); await updateStreamFeatures(fresh); return fresh; },
      herdrSessions: (_agentId, _binding, cache) => (cache ?? createHerdrSnapshotCache(herdrInventory)).getAllOpenSessions(resolveLiveHerdrSockets(config, receivers)),
      reportError: reportPhaseError });
    const deferredBindings = new Set();
    const pendingConfiguredRegistrations = new Map(config.bindings.map(entry => [entry, 0]));
    let startupIncomplete = false;
    const registerConfiguredBinding = async (entry, binding) => {
      let agent;
      try { agent = await api('GET', `/v1/agents/${encodeURIComponent(entry.agentId)}`); }
      catch (error) { if (error.status !== 404) throw error; }
      if (!agent) {
        requireValue(!maintenance(), 'maintenance', 'Do not register a new configured agent during upgrade health checks', 503);
        agent = await api('POST', '/v1/commands', { key: `agent-register:${digest([config.nodeId, entry.agentId])}`,
          action: 'agent.register', payload: { id: entry.agentId, nodeId: config.nodeId, name: entry.name ?? entry.agentId,
            capabilities: entry.capabilities ?? [], mode: entry.mode ?? 'headless',
            ...(binding.identity?.directory || entry.directory ? { directory: enrolledDirectory(binding) } : {}) } });
      }
      requireValue(agent.nodeId === config.nodeId, 'agent_owner_changed', 'Agent belongs to another node');
      if (agent.deletedAt) { receivers.markDeleted(agent); return false; }
      if (agent.directory) requireValue(agent.directory === enrolledDirectory(binding),
        'agent_directory_changed', 'Configured native directory differs from enrolled folder');
      heartbeat.remember(agent);
      const key = `runtime-health:${entry.agentId}`;
      if (receivers.get(key)?.terminal) journal.db.prepare('DELETE FROM settings WHERE key=?').run(key);
      return true;
    };
    const bindingNativeIdentity = (entry, binding) => digest(entry.harness === 'hermes'
      ? ['hermes', entry.hermes.url, entry.hermes.profile ?? '', entry.conversationId]
      : ['opencode-v2', binding.runtime?.descriptor.origin ?? entry.url, binding.identity?.sessionId ?? entry.identity.sessionId]);
    const unloadConfiguredBinding = entry => {
      const binding = bindings.get(entry.agentId);
      if (binding?.id !== entry.id) return;
      bindings.delete(entry.agentId);
      historicalBindings.delete(entry.id);
      contextFiles.delete(entry.id);
      ownedDefinitions.delete(entry.agentId);
      const sessionId = binding.identity?.sessionId ?? entry.conversationId;
      const index = workers.findIndex(worker => worker.agentId === entry.agentId && worker.sessionId === sessionId &&
        worker.bindingId === (entry.receiverGeneration ? entry.id : undefined));
      if (index !== -1) workers.splice(index, 1);
      if (![...historicalBindings.values()].some(item => item.agentId === entry.agentId)) nativeEndpoints.delete(bindingNativeIdentity(entry, binding));
    };
    const blockConfiguredBinding = (entry, error) => {
      const code = safeErrorCode(error?.code) ?? 'binding_configuration_failed';
      journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(`runtime-health:${entry.agentId}`, JSON.stringify({ state: 'blocked', reason: code, terminal: true, at: new Date().toISOString() }));
      reportPhaseError('node.load_binding', error);
      console.error(JSON.stringify({ code, agentId: entry.agentId, terminal: true }));
      deferredBindings.delete(entry);
      pendingConfiguredRegistrations.delete(entry);
      unloadConfiguredBinding(entry);
      startupIncomplete = false;
    };
    const loadBinding = entry => withSpan('node.load_binding', { 'agent.id': entry.agentId }, () => loadBindingEntry(entry));
    const loadBindingEntry = async entry => {
      if (receivers.isDeleted(entry.agentId)) return;
      if (backendConnected) {
        try {
          const agent = await api('GET', `/v1/agents/${encodeURIComponent(entry.agentId)}`);
          heartbeat.remember(agent);
          if (agent.deletedAt) { receivers.markDeleted(agent); return; }
        } catch (error) { if (error.status !== 404) throw error; }
      }
      if (historicalBindings.has(entry.id)) return historicalBindings.get(entry.id);
      requireValue(['opencode-v2', 'opencode-v2-owned', 'hermes'].includes(entry.harness) && entry.agentId && entry.id,
        'invalid_binding', 'Explicit supported native binding required');
      const directWorkerTools = usesV2WorkerTools(entry);
      const retirement = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`retired-binding:${entry.id}`);
      if (retirement) {
        requireValue(JSON.parse(retirement.value).state === 'retired', 'retirement_pending', 'Inspect incomplete owned retirement before restarting this binding');
        return;
      }
      requireValue(entry.receiverGeneration || !bindings.has(entry.agentId), 'duplicate_binding', 'Agent has multiple local bindings');
      const contextFile = join(directory, `worker-${digest(entry.receiverGeneration ? [entry.agentId, entry.id] : entry.agentId)}.json`);
      if (entry.worktree) {
        requireValue(entry.harness === 'opencode-v2-owned' && entry.directory === entry.worktree.path,
          'invalid_worktree', 'Owned worktree path must equal the explicit owned runtime directory');
        provisionNodeWorktree(journal, { key: entry.worktree.key, repository: entry.worktree.repository, path: entry.worktree.path,
          branch: entry.worktree.branch, ...(entry.worktree.base ? { base: entry.worktree.base } : {}), bindingId: entry.id });
      }
      let binding;
      if (entry.harness === 'hermes') {
        binding = hermesNodeBinding(entry);
        await binding.native.snapshot();
      } else if (entry.harness === 'opencode-v2-owned') {
        const { provisionOwnedV2 } = await import('../packages/opencode-relay/provision.mjs');
        requireValue(entry.directory && entry.executable && entry.config && entry.reserved === true,
          'invalid_binding', 'Owned v2 executable, directory, private policy and reservation required');
        const canRestart = !bindingUnsettled(entry.id) &&
          !journal.db.prepare("SELECT data FROM notices WHERE state IN ('observing','uncertain','conflict')").all()
            .some(row => JSON.parse(row.data).bindingId === entry.id);
        try {
          binding = await provisionOwnedV2({ stateDirectory: directory, bindingId: entry.id, agentId: entry.agentId,
            executable: entry.executable, workspace: entry.directory, config: entry.config, workerContextFile: contextFile,
            resume: entry.resume === true && canRestart });
        } catch (error) {
          if (error.code !== 'runtime_launch_uncertain') throw error;
          journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(`runtime-health:${entry.agentId}`, JSON.stringify({ state: 'blocked', reason: error.code, invocationReplayed: false }));
          return;
        }
      } else {
        const { OpenCode } = await import('@opencode/client');
        const { NativeOpenCodeV2, observeV2, checkV2Version } = await import('../packages/opencode-relay/native.mjs');
        requireValue(entry.identity && entry.url && entry.authFile && entry.reserved === true,
          'invalid_binding', 'Exact OpenCode identity, private auth and explicit conversation reservation required');
        const origin = new URL(entry.url);
        requireValue(origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname) && !origin.username && !origin.password,
          'invalid_binding', 'Native service must be local');
        const auth = readPrivateConfig(entry.authFile);
        requireValue(typeof auth.password === 'string' && auth.password, 'invalid_native_auth', 'Native password required');
        const authorization = `Basic ${Buffer.from(`opencode:${auth.password}`).toString('base64')}`;
        const client = OpenCode.make({ baseUrl: origin.origin, headers: { authorization },
        fetch: createOpencodeFetch({ timeoutMs: 15000 }) });
        checkV2Version((await client.server.info()).version);
        const native = new NativeOpenCodeV2(client, entry.identity);
        // Historical conversations can be archived. They must not prevent the
        // new receiver starting or erase their pinned recovery obligations.
        if (!entry.receiverGeneration) await native.verify();
        if (entry.headlessSetupId) {
          const verify = native.verify.bind(native);
          native.verify = async options => {
            const { grant } = await assertHeadlessAccess(api, client, entry.headlessSetupId, entry.identity.directory);
            const session = await verify(options);
            requireValue(session.model?.providerID === grant.model.providerID && session.model?.id === grant.model.id,
              'headless_model_changed', 'Headless session model changed from the authorised connection');
            return session;
          };
        }
        binding = { id: entry.id, identity: entry.identity, native, observe: observeV2,
          streamEndpointKey: digest([origin.origin, authorization]) };
      }
      if (entry.harness.startsWith('opencode-v2')) await configureV2WorkerSession(binding, entry.sessionPermissions);
      else requireValue(entry.sessionPermissions === undefined, 'invalid_permissions', 'Session permissions require a V2 binding');
      const nativeIdentity = bindingNativeIdentity(entry, binding);
      requireValue(!nativeEndpoints.has(nativeIdentity) || entry.receiverGeneration && nativeEndpoints.get(nativeIdentity) === entry.agentId,
        'conversation_alias', 'One exact conversation may receive work for only one agent');
      const worker = existsSync(contextFile) ? readPrivateConfig(contextFile) :
        { socketPath, agentId: entry.agentId, sessionId: binding.identity?.sessionId ?? entry.identity?.sessionId ?? entry.conversationId,
          ...(entry.directory ? workerWorkspace(entry.directory) : {}),
          ...(entry.mode ? { mode: entry.mode } : {}),
          ...(entry.headlessSetupId ? { headlessSetupId: entry.headlessSetupId } : {}),
          ...(entry.receiverGeneration ? { bindingId: entry.id, bindingRevision: entry.receiverGeneration } : {}), token: randomBytes(32).toString('hex') };
      requireValue(worker.socketPath === socketPath && worker.agentId === entry.agentId, 'context_conflict', 'Worker context changed');
      requireValue(worker.sessionId === (binding.identity?.sessionId ?? entry.identity?.sessionId ?? entry.conversationId),
        'context_conflict', 'Worker context belongs to a different conversation');
      if (!existsSync(contextFile)) writeFileSync(contextFile, JSON.stringify(worker), { flag: 'wx', mode: 0o600 });
      const cli = `herdr-relay native work --context ${quote(contextFile)}`;
      const configured = { ...binding, nativeEndpoint: nativeIdentity, interactive: entry.mode === 'interactive' && !!entry.receiverGeneration, agentId: entry.agentId, ...(entry.headlessSetupId ? { headlessSetupId: entry.headlessSetupId } : {}), ...(entry.receiverGeneration ? { receiverGeneration: entry.receiverGeneration } : {}),
        ...(entry.directory ? { directory: resolve(entry.directory) } : {}), agentInstructions: () => nodeAgentInstructions({ directTools: directWorkerTools, cli }),
      workerInstructions: execution => directWorkerTools ? v2WorkerInstructions(execution) :
        `Read and check cancellation: ${cli} read --execution ${quote(execution.id)} --run ${quote(execution.runId)}\n` +
        (execution.allowDelegation ? `Explicit bounded delegation is granted. Use ${cli} delegate --execution ${quote(execution.id)} --run ${quote(execution.runId)} --key KEY --file CHILD_JSON with {id,taskId,title,instructions,targetAgentId,reviewPolicy}. Then stage ${cli} wait-children --execution ${quote(execution.id)} --run ${quote(execution.runId)} --key WAIT_KEY --file WAIT_JSON with {childExecutionIds:[...]}, and finish the turn.\n` : '') +
        (execution.childExecutionIds?.length ? `Inspect supplied child receipts and refresh with ${cli} children --execution ${quote(execution.id)} --run ${quote(execution.runId)}. Only children with explicit agent review grants may be decided using ${cli} review-child --execution ${quote(execution.id)} --run ${quote(execution.runId)} --key KEY --file JSON with {id,expectedRevision,candidate,decision,reason}. Others require the human. Final root review remains human.\n` : '') +
        `Use the assigned scope. Do not read credentials. When read returns inputRevision, pass --input-revision with that exact value on subsequent worker mutations. A stale revision means new human steering must be read first. To ask asynchronously, create JSON {"prompt":"...","humanRequired":false} and call ${cli} ask --execution ${quote(execution.id)} --run ${quote(execution.runId)} --key QUESTION_KEY --file /absolute/question.json.\n` +
        `Otherwise write JSON {"candidate":"EXACT_CANDIDATE","summary":"RESULT"} and call ${cli} submit --execution ${quote(execution.id)} --run ${quote(execution.runId)} --key RESULT_KEY --file /absolute/result.json. After ask or submit finish this turn immediately.\n` };
      if (!workers.some(existing => existing.agentId === worker.agentId && existing.sessionId === worker.sessionId && existing.bindingId === worker.bindingId)) workers.push(worker);
      contextFiles.set(entry.id, contextFile);
      if (entry.harness === 'opencode-v2-owned') ownedDefinitions.set(entry.agentId, { entry, contextFile, failures: 0 });
      nativeEndpoints.set(nativeIdentity, entry.agentId);
      historicalBindings.set(entry.id, configured);
      if (!entry.receiverGeneration) bindings.set(entry.agentId, configured);
      return configured;
    };
    // Terminal-unresolved rows must still fence restarts even though tickWork
    // intentionally excludes terminal executions already marked unresolved.
    const bindingUnsettled = id => journal.unsettledWorkForBinding(id).some(work =>
      !['native_finished', 'settled', 'settled_waiting'].includes(work.state)) || journal.terminalUnresolvedWorkForBinding(id);
    const publishWorkerIndex = config.identityVersion === 2 ? receiverWorkerIndex({ path: join(directory, 'worker-index.json'),
      nodeId: config.nodeId, bindings, historicalBindings, contextFiles }) : () => {};
    const registerPendingConfiguredBindings = async ({ startup = false } = {}) => {
      if (!backendConnected) return;
      let indexChanged = false;
      for (const [entry, retryAt] of pendingConfiguredRegistrations) {
        if (receivers.isDeleted(entry.agentId) || receivers.get(`retired-binding:${entry.id}`)) {
          pendingConfiguredRegistrations.delete(entry);
          deferredBindings.delete(entry);
          continue;
        }
        const binding = bindings.get(entry.agentId);
        if (binding?.id !== entry.id || Date.now() < retryAt) continue;
        try {
          if (!await registerConfiguredBinding(entry, binding)) {
            unloadConfiguredBinding(entry);
            indexChanged = true;
          }
          pendingConfiguredRegistrations.delete(entry);
        } catch (error) {
          if (transientBindingError(error) || (!startup && error.code === 'maintenance')) {
            pendingConfiguredRegistrations.set(entry, Date.now() + 5_000);
            reportPhaseError('node.load_binding', error);
          } else if (startup) throw error;
          else {
            blockConfiguredBinding(entry, error);
            indexChanged = true;
          }
        }
      }
      if (indexChanged) publishWorkerIndex(receivers.deletedSet(), receivers.retiredSet());
    };
    let initialRefresh = true;
    const refreshReceiverBindings = receiverRefresh({ receivers, bindings, historicalBindings, nativeEndpoints, publishWorkerIndex,
      loadBinding: async entry => {
        // The startup loop already attempted these entries. Let the refresh
        // timer back off before retrying native I/O.
        if (deferredBindings.has(entry) && initialRefresh) return;
        const loaded = await loadBinding(entry);
        if (loaded) deferredBindings.delete(entry);
        return loaded;
      },
      extraBindings: () => [...deferredBindings, ...receivers.list('headless-op').flatMap(op => op.binding ? [op.binding] : [])],
      onExtraBindingError: (error, entry) => {
        if (deferredBindings.has(entry) && !transientBindingError(error)) blockConfiguredBinding(entry, error);
        else if (entry.headlessSetupId) console.error(JSON.stringify({ code: 'headless_binding_blocked', agentId: entry.agentId }));
        else reportPhaseError('node.load_binding', error);
      },
      reportError: error => reportPhaseError('node.load_binding', error) });
    const refreshReceivers = async () => {
      const result = await refreshReceiverBindings();
      streamClient?.syncBindings();
      return result;
    };
    const hotLoadBinding = receiverHotLoad({ receivers, loadBinding, publishWorkerIndex });
    for (const entry of config.bindings) {
      try {
        if (await loadBinding(entry) === undefined) {
          if (receivers.isDeleted(entry.agentId) || receivers.get(`retired-binding:${entry.id}`)?.state === 'retired') pendingConfiguredRegistrations.delete(entry);
          else deferredBindings.add(entry);
        }
      } catch (error) {
        if (!transientBindingError(error)) throw error;
        deferredBindings.add(entry);
        reportPhaseError('node.load_binding', error);
      }
    }
    const startupRefreshComplete = await refreshReceivers();
    initialRefresh = false;
    await registerPendingConfiguredBindings({ startup: true });
    startupIncomplete = !startupRefreshComplete || pendingConfiguredRegistrations.size > 0;
    if (existsSync(socketPath)) {
      requireValue(lstatSync(socketPath).isSocket(), 'socket_conflict', 'Node socket path is not a socket');
      unlinkSync(socketPath);
    }
    const coordinatorClient = worker => {
      const binding = historicalBindings.get(worker.bindingId);
      requireValue(binding?.native?.client && binding.identity?.directory, 'native_integration_unavailable', 'Coordinator requires a verified OpenCode binding');
      return binding;
    };
    service = await startNodeService({ journal, socketPath, workers, api, tasks, maintenance,
      resolveBinding: async (agentId, pinned) => { const binding = historicalBindings.get(pinned.bindingId); return binding?.agentId === agentId ? binding : null; },
      getBackendFeatures: async () => (await api('GET', '/v1/info')).features,
      getHeadlessConnections: async worker => {
        const binding = coordinatorClient(worker); return binding.native.client.rpc(HeadlessAccess).inspect({}, { location: { directory: binding.identity.directory } });
      },
      getHeadlessAccess: async (worker, setup) => assertHeadlessAccess(api, coordinatorClient(worker).native.client, setup.id, setup.directory),
      getNativeModel: async worker => {
      const binding = historicalBindings.get(worker.bindingId);
      requireValue(binding?.native.verify, 'native_model_unavailable', 'Requester native model cannot be resolved');
      const session = await binding.native.verify(), model = session.model;
      requireValue(model?.providerID && model.id, 'native_model_unavailable', 'Requester has no resolved native model');
      return { providerID: model.providerID, id: model.id, ...(model.variant && model.variant !== 'default' ? { variant: model.variant } : {}) };
    } });
    if (connectedAtStartup) await updateStreamFeatures(info);
    let lastHeartbeat = 0;
    const runResultMessages = new NodeRunResultMessages();
    let reportedPause;
    const tickWork = async () => {
      const resolveBinding = async (agentId, pinned) => {
        const binding = pinned?.bindingId ? historicalBindings.get(pinned.bindingId) : bindings.get(agentId);
        if (receivers.isDeleted(agentId)) return null;
        if (binding && binding.agentId !== agentId) return null;
        const owned = ownedDefinitions.get(agentId);
        if (!owned || !binding) return binding;
        if (journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`retired-binding:${binding.id}`)) return null;
        try { binding.runtime.verify(); return binding; }
        catch {
          // A dead process is not proof that an unsettled native turn completed.
          // Recovery only resumes an idle owned binding with all old evidence kept.
          const unsettled = bindingUnsettled(binding.id);
          const notices = journal.db.prepare("SELECT data FROM notices WHERE state IN ('observing','uncertain','conflict')").all()
            .some(row => JSON.parse(row.data).bindingId === binding.id);
          if (unsettled || notices || owned.failures >= 3) return null;
          try {
            const { provisionOwnedV2 } = await import('../packages/opencode-relay/provision.mjs');
            const recovered = await provisionOwnedV2({ stateDirectory: directory, bindingId: owned.entry.id, agentId,
              executable: owned.entry.executable, workspace: owned.entry.directory, config: owned.entry.config,
              workerContextFile: owned.contextFile, resume: true });
            const next = { ...binding, ...recovered };
            // Provisioning resumes the same persisted session ID and worker context path.
            // The runtime generation changes, but its worker-index entry does not.
            bindings.set(agentId, next); owned.failures = 0;
            journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
              .run(`runtime-health:${agentId}`, JSON.stringify({ state: 'ready', generation: recovered.runtime.descriptor.generation, at: new Date().toISOString() }));
            return next;
          } catch (error) {
            owned.failures++;
            journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
              .run(`runtime-health:${agentId}`, JSON.stringify({ state: 'blocked', attempts: owned.failures, reason: error.code ?? 'recovery_failed' }));
            return null;
          }
        }
      };
      resolveBinding.folder = directory => resolveFolderBinding(bindings, directory, resolveBinding);
      const tickPhases = async () => {
        const paused = maintenance();
        if (reportedPause !== paused) await phase('node.runtime_status', {}, () => {
          writePrivateJson(join(directory, 'runtime.json'), { version: releaseVersion, pid: process.pid, nodeId: config.nodeId,
            instanceId: info.instanceId, admissionsPaused: paused, observedAt: new Date().toISOString() });
          reportedPause = paused;
        });
        let bindingsReady = false;
        await phase('node.refresh_receivers', {}, async () => {
          if (!backendConnected && Date.now() >= nextBackendProbe) {
            try {
              const fresh = await api('GET', '/v1/info');
              requireValue(fresh.instanceId === info.instanceId && fresh.protocol === info.protocol,
                'backend_identity_mismatch', 'Node backend scope changed');
              backendConnected = true;
              journal.bumpSettingsEpoch();
              await updateStreamFeatures(fresh);
            } catch (error) { reportPhaseError('node.refresh_receivers', error); }
            finally { nextBackendProbe = Date.now() + 5_000; }
          }
          bindingsReady = await refreshReceivers();
        });
        if (!maintenance() && pendingConfiguredRegistrations.size) await phase('node.register_configured_bindings', {}, () => registerPendingConfiguredBindings());
        if (startupIncomplete && bindingsReady && !pendingConfiguredRegistrations.size) {
          startupIncomplete = false;
          console.log(JSON.stringify({ state: 'bindings_recovered', bindings: bindings.size }));
        }
        if (maintenance()) await phase('node.maintenance_sync', {}, async () => { await journal.flush(api); await journal.poll(api); });
        else await phase('node.tick_node', {}, () => tickNode(journal, api, resolveBinding));
        streamClient?.syncBindings();
        if (maintenance()) return;
        await phase('node.tick_interactive', {}, () => tickInteractive(journal, api, config, resolveBinding));
        // Requests arrive through the durable journal after capability negotiation.
        // Do not pin this gate to startup features: backend-only upgrades can add it.
        await phase('node.tick_headless_setups', {}, () => tickHeadlessSetups(journal, api, config, hotLoadBinding, resolveBinding));
        await phase('node.tick_headless_contracts', {}, () => tickHeadlessContractUpdates(journal, api, resolveBinding));
        await phase('node.tick_automation', {}, () => tickAutomation(journal, resolveBinding, Date.now(), api));
        await phase('node.tick_notices', {}, () => tickAgentNotices(journal, api, resolveBinding));
        // Best-effort notices may inspect an already loaded receiver, never use
        // the work resolver's owned-runtime recovery/provisioning path.
        await phase('node.tick_run_results', {}, () => runResultMessages.tick(journal, api, async (agentId, pinned) => {
          const binding = pinned?.bindingId ? historicalBindings.get(pinned.bindingId) : bindings.get(agentId);
          if (!binding || journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`retired-binding:${binding.id}`)) return null;
          try { binding.runtime?.verify(); return binding; } catch { return null; }
        }));
        const ownedLifecycle = async () => {
          for (const [agentId, owned] of ownedDefinitions) {
            const binding = bindings.get(agentId);
            if (!binding || receivers.isDeleted(agentId)) continue;
            if (binding.runtime?.relayPluginUpdatePending) {
              await binding.runtime.tryRelayPluginUpdate();
              journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
                .run(`runtime-health:${agentId}`, JSON.stringify({ state: 'ready', generation: binding.runtime.descriptor.generation,
                  pluginReloadPending: binding.runtime.relayPluginUpdatePending }));
            }
            if (!owned.entry.retireOnCompletion && !owned.entry.worktree?.finalise) continue;
            const priorRetirement = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`retired-binding:${binding.id}`);
            if (priorRetirement && JSON.parse(priorRetirement.value).state === 'retired') continue;
            const works = journal.worksForBinding(binding.id);
            const settled = works.filter(work => work.execution.state === 'completed' && work.execution.result &&
              ['native_finished', 'settled'].includes(work.state));
            for (const work of settled) {
              const execution = await api('GET', `/v1/executions/${encodeURIComponent(work.id)}`);
              requireValue(execution.state === 'completed' && execution.result.candidate === work.execution.result.candidate &&
                execution.runId === work.execution.runId &&
                (execution.reviewPolicy === 'none' || execution.review?.decision === 'accept' && execution.review.resultDigest === execution.result.digest),
                'acceptance_required', 'Completion changed before lifecycle action');
              if (owned.entry.worktree?.finalise) {
                finaliseNodeWorktree(journal, { key: owned.entry.worktree.key, runId: execution.runId,
                  candidate: execution.result.candidate, message: owned.entry.worktree.commitMessage ?? 'Relay task result' });
              }
              if (owned.entry.retireOnCompletion) {
                const prior = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`retired-binding:${binding.id}`);
                if (prior && JSON.parse(prior.value).state === 'retired') continue;
                requireValue(works.every(item => ['completed', 'cancelled', 'failed', 'rejected'].includes(item.execution.state) &&
                  ['native_finished', 'settled'].includes(item.state)),
                  'runtime_busy', 'Owned binding still has unsettled work');
                requireValue(!journal.db.prepare("SELECT data FROM notices WHERE state IN ('observing','uncertain','conflict')").all()
                  .some(row => JSON.parse(row.data).bindingId === binding.id), 'runtime_busy', 'Owned binding has unsettled notice work');
                // Fence local admission before process shutdown. Retrying keeps this
                // explicit retirement rather than automatically resuming the runtime.
                const fenced = journal.db.prepare('INSERT OR IGNORE INTO settings VALUES (?,?)')
                  .run(`retired-binding:${binding.id}`, JSON.stringify({ executionId: work.id, state: 'retiring' }));
                if (fenced.changes) journal.bumpSettingsEpoch();
                await binding.runtime.stop();
                if (owned.entry.worktree?.cleanup) await retireNodeWorktree(journal, api, { key: owned.entry.worktree.key,
                  runId: execution.runId, candidate: execution.result.candidate });
                journal.db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({ executionId: work.id, state: 'retired' }), `retired-binding:${binding.id}`);
                journal.bumpSettingsEpoch();
              }
            }
          }
        };
        await phase('node.owned_lifecycle', {}, ownedLifecycle);
        const heartbeatCycle = async () => {
          lastHeartbeat = Date.now();
          const herdrCache = createHerdrSnapshotCache(herdrInventory);
          await heartbeat.cycle(lastHeartbeat, info, (agentId, binding) =>
            binding.identity?.sessionId ?? config.bindings.find(entry => entry.agentId === agentId).conversationId, herdrCache);
          if (config.herdr?.socketPath) await withSpan('node.herdr_inventory', {}, async () => {
            const snapshot = await herdrCache.getSnapshot(config.herdr.socketPath);
            requireValue(snapshot, 'herdr_inventory_unavailable', 'Herdr inventory unavailable');
            return publishHerdrInventory(api, { ...config.herdr, nodeId: config.nodeId }, snapshot);
          });
        };
        if (Date.now() - lastHeartbeat >= 5000) await phase('node.heartbeat_cycle', { binding_count: bindings.size }, heartbeatCycle);
      };
      await tickPhases();
    };
    const tick = () => {
      if (closed) return;
      pending = withSpan('node.tick', {}, span => {
        const started = performance.now();
        tickStatus = 'ok';
        return tickWork().catch(error => reportPhaseError('node.tick', error)).finally(() => {
          if (tickStatus === 'error') span.setStatus({ code: 2 });
          recordOperationMetric({ name: 'node.tick', durationMs: performance.now() - started, status: tickStatus });
        });
      }).finally(() => { if (!closed) timer = setTimeout(tick, 1000); });
    };
    process.once('SIGTERM', () => { void close(); }); process.once('SIGINT', () => { void close(); });
    return () => {
      tick();
      console.log(JSON.stringify({ state: 'running', nodeId: config.nodeId, socketPath, bindings: bindings.size }));
    };
  };
  try {
    const run = await withSpan('node.startup', { parentContext: extractEnvContext(), attributes: {
      'node.id': config.nodeId, binding_count: config.bindings.length } }, start);
    run();
  } catch (error) { await close(); throw error; }
} catch (error) {
  console.error(JSON.stringify({ code: safeErrorCode(error?.code) ?? 'node_failed',
    message: error instanceof RelayError ? (error.remote ? 'Backend refused node startup' : error.message) : 'Node failed to start' }));
  process.exitCode = 1;
  await shutdownTelemetry();
}
