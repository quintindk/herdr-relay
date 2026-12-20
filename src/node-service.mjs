import { createServer } from 'node:http';
import { Transform, finished } from 'node:stream';
import { chmodSync, existsSync, unlinkSync, realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join } from 'node:path';
import { pickSimpsonsName, reservedAgentCharacters } from './simpsons-names.mjs';
import { headlessArtifactOperation, recordHeadlessObservation, probeHeadlessArtifacts } from './headless-artifacts.mjs';
import { headlessProbeId, isHeadlessProbe } from './headless-setup-contract.mjs';
import { digest, requireValue, RelayError, canonical } from './protocol.mjs';
import { nativeTasksProvider } from './tasks-provider.mjs';
import { herdrInventory } from './node-discovery.mjs';
import { executionAttachmentReceiptKey, nativeReadApi } from './native-worker-api.mjs';
import { reconcileDispatchIdentity, refusedDispatchErrors, dispatchReceipt } from './interactive-dispatch-reconciliation.mjs';
import { reconcileInteractiveWork, previewInteractiveRecovery, applyInteractiveRecovery } from './native-interaction.mjs';
import { inspectContract, previewContractUpdate } from './node-headless-contract.mjs';
import { contractRequestFields } from './headless-contract.mjs';
import { validateHeadlessTaskPayload } from './headless-task-schema.mjs';
import { abandonedWork } from './node-journal.mjs';
import { runResultNotifications } from './run-result-notifications.mjs';
import { validateOwnerMessage } from './owner-messages.mjs';
import { MAX_ATTACHMENT_BYTES, validateAttachmentSize, validateSha256 } from './task-attachments.mjs';
import { attachmentReceiptPath, pipeAttachmentDownload } from './attachment-transport.mjs';
import { releaseVersion } from './release-info.mjs';
import { isHeadlessWorker } from './agent-lifecycle.mjs';
import { listHeadlessGrants, readHeadlessSetupStatus } from './headless-setup-status.mjs';
import { scheduledWaitAvailable } from './collaboration.mjs';
import { handleNodeSecret, secretExecSlots, secretRoutes } from './node-secrets.mjs';
import { activeHeadlessEffectRun, readContainedMediaFile, sendMediaViaBackend } from './node-matrix-media.mjs';
import { extractContext, httpSpanName, initTelemetry, logTelemetry, normaliseNodeRoute, recordHttpServerMetric, SPAN_KIND,
  telemetryEnabled, withSpan } from './telemetry.mjs';

const preparationRecovery = Object.freeze({
  native_identity_mismatch: 'Check the OpenCode chat and its Relay attachment, then retry with the same ID and key.',
  native_model_unavailable: 'Select a model in the requesting chat, then retry with the same ID and key.',
});
const maxTrackedPeerMessageNotices = 256;
const maxSpawnAgentPages = 20;
const memoryReads = ['/agent/memory-search', '/agent/memory-list', '/agent/memory-boot-context'];
const memoryWrites = ['/agent/memory-put', '/agent/memory-delete'];
const matrixSendMediaRoute = '/agent/matrix-send-media';

function validateMatrixMediaRequest(body) {
  const text = (value, max, min = 0) => typeof value === 'string' && value.length >= min && value.length <= max && !value.includes('\0');
  requireValue(Object.keys(body).every(key => ['path', 'caption', 'filename', 'roomId', 'threadRootId', 'durationMs', 'assistantMessageId'].includes(key)) &&
    text(body.path, 4096, 1) && (body.caption === undefined || text(body.caption, 4000)) &&
    (body.filename === undefined || text(body.filename, 256)) &&
    (body.assistantMessageId === undefined || text(body.assistantMessageId, 512, 1)) &&
    (body.roomId === undefined || text(body.roomId, 256) && body.roomId.startsWith('!')) &&
    (body.threadRootId === undefined || text(body.threadRootId, 256) && body.threadRootId.startsWith('$')) &&
    (body.durationMs === undefined || Number.isSafeInteger(body.durationMs) && body.durationMs > 0 && body.durationMs <= 86_400_000),
  'invalid_request', 'Invalid Matrix media request');
}

function memoryQuery(body, agentId, search) {
  const lists = search ? ['scopes', 'kinds', 'tags'] : ['scopes'];
  const text = search ? ['q', 'query', 'status'] : ['scope', 'status', 'kind', 'cursor'];
  const params = new URLSearchParams({ agentId });
  requireValue(body.q === undefined || body.query === undefined, 'invalid_request', 'Use q or query, not both');
  for (const [key, value] of Object.entries(body)) {
    requireValue(lists.includes(key) ? Array.isArray(value) && value.every(item => typeof item === 'string' && item.length && !item.includes(',')) :
      text.includes(key) ? typeof value === 'string' : key === 'limit' ? Number.isSafeInteger(value) :
        !search && key === 'pinnedOnly' && typeof value === 'boolean', 'invalid_request', 'Invalid memory filter');
    params.set(key === 'query' ? 'q' : key, value);
  }
  return params;
}

async function preparationModel(worker, getNativeModel) {
  try { return await getNativeModel?.(worker); }
  catch (error) {
    // Only fixed, known guidance is public. Native errors can contain private
    // responses, credentials or paths and must never be echoed as instructions.
    if (Object.hasOwn(preparationRecovery, error.code)) throw new RelayError(error.code, `[${error.code}] ${preparationRecovery[error.code]}`, 409);
    throw error;
  }
}

// Worker credentials are exact agent scopes. They confer neither owner backend
// access nor authority over a different node's execution.
export async function startNodeService({ journal, socketPath, workers, api, tasks, resolveBinding, resolveActiveBinding, getNativeModel, getHeadlessConnections, getHeadlessAccess, getBackendFeatures,
  backend, getActiveMatrixRoute, maxPeerMessagesPerNotice = 10, maintenance = () => false, browserFill, browserTarget, maxConcurrentExecs = 4, containment }) {
  const reserveExec = secretExecSlots(maxConcurrentExecs);
  // Test seam only. The node CLI never supplies this factory from configuration.
  requireValue(containment === undefined || typeof containment === 'function', 'invalid_config', 'Invalid secret execution containment factory');
  const collect = telemetryEnabled();
  if (collect) await initTelemetry({ serviceName: 'herdr-relay-node', serviceVersion: releaseVersion });
  tasks ??= api ? { ...nativeTasksProvider(api), type: 'native' } : null;
  requireValue(!existsSync(socketPath), 'socket_exists', 'Node socket already exists. Verify the old service before removing it');
  const peerMessageKeysByNotice = new Map();
  const memoryBootCache = new Map();
  let matrixAvailable = false, featuresRefreshAt = 0, featureRefresh;
  const attachmentMatrixAvailability = async () => {
    if (!getBackendFeatures || Date.now() < featuresRefreshAt) return matrixAvailable;
    featureRefresh ??= Promise.resolve().then(getBackendFeatures).then(features => {
      matrixAvailable = features?.matrixGateway === true;
    }).catch(() => { /* An offline backend must not hide an existing local attachment. */ }).finally(() => {
      featuresRefreshAt = Date.now() + 30000;
      featureRefresh = undefined;
    });
    await featureRefresh;
    return matrixAvailable;
  };
  const handleRequest = async (req, res, { started, url, urlError, method, route }, span) => {
    const secretRequest = secretRoutes.has(url?.pathname);
    if (secretRequest || url?.pathname === matrixSendMediaRoute) res.setHeader('Cache-Control', 'no-store');
    let requestBytes = 0, responseBytes = 0, errorCode, failed = false;
    const endJson = value => {
      const payload = JSON.stringify(value);
      if (collect && payload !== undefined) responseBytes = Buffer.byteLength(payload);
      res.end(payload);
    };
    try {
      const auth = req.headersDistinct.authorization;
      requireValue(auth?.length === 1, 'unauthorised', 'Single worker credential required', 401);
      const token = auth[0].match(/^Bearer (.+)$/)?.[1] ?? '';
      const worker = workers.find(item => digest(item.token) === digest(token));
      requireValue(worker && token, 'unauthorised', 'Worker credential required', 401);
      if (urlError) throw urlError;
      const path = url.pathname;
      const continueRequest = () => { if (req.headers.expect?.toLowerCase() === '100-continue') res.writeContinue(); };
      const ownsWork = work => work?.execution.targetAgentId === worker.agentId &&
        (!worker.sessionId || !work.nativeConversationId || work.nativeConversationId === worker.sessionId) &&
        (!worker.bindingId || work.bindingId === worker.bindingId);
      const runningWorkerWork = () => journal.openWorkForAgent(worker.agentId).filter(w => ownsWork(w) && w.invocation &&
        ['intent', 'observing', 'uncertain', 'native_finished', 'conflict'].includes(w.state));
      const lookupWork = async ({ executionId, runId, inputRevision }, { read = false, scoped = false, checkBinding } = {}) => {
        let work = journal.work(executionId);
        requireValue(ownsWork(work) && work.execution.runId === runId, 'forbidden', 'Exact current worker execution required', 403);
        requireValue(!abandonedWork(work) || read, 'work_abandoned', 'This invocation was administratively abandoned; it cannot dispatch effects or submit a result', scoped ? 403 : undefined);
        if (resolveBinding) {
          const binding = await resolveBinding(worker.agentId, work);
          if (binding) {
            checkBinding?.(binding);
            work = await reconcileInteractiveWork(journal, binding, work);
          }
        }
        if (work.interaction && !read) requireValue(inputRevision === work.interaction.revision ||
          inputRevision === undefined && work.interaction.inputIds.length === 0,
        'stale_input_revision', 'Human input changed. Read the current execution before acting', scoped ? 403 : 409);
        return work;
      };
      const verifyExecutionScope = async ({ executionId, runId, sourceMessageId, inputRevision }) => {
        const active = allowed => requireValue(allowed, 'execution_source_required',
          'Native CLI requires an exact active task execution, not a human operator context', 403);
        active(api && !isHeadlessProbe(executionId, worker.headlessSetupId));
        const work = await lookupWork({ executionId, runId, inputRevision }, { scoped: true,
          checkBinding: binding => active(isHeadlessWorker(worker) ? isHeadlessWorker(binding) : binding.interactive !== false && !isHeadlessWorker(binding)) });
        active(work.execution.state === 'accepted' && !work.execution.cancellationRequested && !work.staged &&
          work.execution.taskId && !work.execution.monitor && !work.execution.localOccurrence &&
          ['intent', 'observing', 'uncertain', 'native_finished'].includes(work.state) && sourceMessageId && sourceMessageId === work.invocation?.messageId);
        return work;
      };
      const checkMaintenance = () => requireValue(!maintenance(), 'maintenance', 'Node upgrade maintenance is active. Retry the same immutable operation afterwards', 503);
      const clientLifetime = () => {
        const controller = new AbortController();
        res.once('close', () => { if (!res.writableFinished) controller.abort(); });
        return controller;
      };
      if (req.method === 'GET' && path === '/work/task-attachment-content') {
        const keys = [...url.searchParams.keys()];
        const p = Object.fromEntries(url.searchParams);
        requireValue(new Set(keys).size === keys.length && keys.every(key => ['executionId', 'runId', 'sourceMessageId', 'taskId', 'id', 'inputRevision'].includes(key)) &&
          p.executionId && p.runId && p.sourceMessageId && p.taskId && p.id && p.inputRevision !== '', 'invalid_query', 'Exact attachment and execution scope required');
        const controller = clientLifetime();
        const work = await verifyExecutionScope(p);
        requireValue(p.taskId === work.execution.taskId, 'execution_cli_scope', 'Execution CLI can only download attachments from its assigned task', 403);
        const { stream, sha256, size } = await api.downloadAttachment(p.taskId, p.id, { signal: controller.signal });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size), 'X-Content-SHA256': sha256, 'Cache-Control': 'no-store' });
        try { await pipeAttachmentDownload(stream, res, collect ? bytes => { responseBytes += bytes; } : undefined); }
        catch (error) { failed = true; throw error; }
        return;
      }
      if (req.method === 'PUT' && path === '/work/blob') {
        // Scope checks and upstream cleanup can finish before a late reset.
        req.on('error', () => {});
        checkMaintenance();
        requireValue(url.searchParams.size === 0, 'invalid_query', 'Blob upload takes no query parameters');
        req.setTimeout(30000, () => req.destroy());
        const header = name => {
          const values = req.headersDistinct[name];
          requireValue(!values || values.length === 1 && values[0], 'invalid_request', `Invalid ${name} header`);
          return values?.[0];
        };
        const sha256 = validateSha256(header('x-relay-sha256')), length = header('content-length');
        requireValue(/^\d+$/.test(length ?? ''), 'invalid_attachment', 'Content-Length must be a non-negative integer');
        const size = validateAttachmentSize(Number(length));
        const executionId = header('x-relay-execution-id'), runId = header('x-relay-run-id'), sourceMessageId = header('x-relay-source-message-id');
        const taskId = header('x-relay-task-id'), inputRevision = header('x-relay-input-revision');
        requireValue(executionId && runId && sourceMessageId && taskId, 'invalid_request', 'Exact execution and task headers required');
        const controller = clientLifetime();
        const work = await verifyExecutionScope({ executionId, runId, sourceMessageId, inputRevision });
        requireValue(taskId === work.execution.taskId, 'execution_cli_scope', 'Execution CLI can only upload attachments to its assigned task', 403);
        const capped = new Transform({ transform(chunk, encoding, callback) {
          requestBytes += chunk.length;
          if (requestBytes > MAX_ATTACHMENT_BYTES) return callback(new RelayError('blob_too_large', 'Attachment exceeds the size limit', 413));
          if (requestBytes > size) return callback(new RelayError('blob_size_mismatch', 'Upload exceeds Content-Length'));
          callback(null, chunk);
        } });
        const stopWatching = finished(req, { readable: true, writable: false }, error => {
          if (error) capped.destroy(error);
        });
        try {
          // Keep req alive on validation/upstream errors so the caller gets the refusal.
          const upload = api.uploadBlob(sha256, capped, { size, signal: controller.signal });
          // Refuse maintenance and bad worker scope before the client's first
          // body write can race the final response on the UNIX socket.
          continueRequest();
          req.pipe(capped);
          const result = await upload;
          res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result);
        } finally { stopWatching(); req.unpipe(capped); capped.destroy(); }
        return;
      }
      requireValue(req.method === 'POST', 'invalid_request', 'POST required');
      continueRequest();
      const chunks = [];
      for await (const chunk of req) {
        requestBytes += chunk.length; requireValue(requestBytes <= 128 * 1024, 'request_too_large', 'Request too large', 413); chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { throw new RelayError('invalid_json', 'JSON request required'); }
      requireValue(body && typeof body === 'object' && !Array.isArray(body), 'invalid_request', 'Object required');
      const readOnly = ['/agent/interactive-repair-preview', '/agent/interactive-reconcile-preview', '/agent/headless-contract-preview', '/agent/native-api', '/work/native-api', '/work/current', '/work/read', '/work/children', '/agent/interactive-context', '/agent/interactive-grants', '/agent/interactive-status',
        '/agent/status', '/agent/schedules', '/agent/notifications', '/agent/tasks', '/agent/agents', '/agent/task', '/agent/task-identity', '/agent/comments', '/agent/relations',
        '/agent/questions', '/agent/messages', '/agent/message', '/agent/headless-status', '/agent/headless-grants', '/agent/headless-access', '/agent/headless-connections'];
      if (!readOnly.includes(path) && !memoryReads.includes(path)) checkMaintenance();
      const currentReceiver = () => {
        requireValue(worker.bindingId && worker.bindingRevision, 'standing_enrolment_required', 'Stable agent enrolment required', 403);
        journal.assertReceiver({ id: worker.bindingId, agentId: worker.agentId, receiverGeneration: worker.bindingRevision });
      };
      const assertBindingNotRetired = bindingId => {
        requireValue(!journal.db.prepare('SELECT 1 FROM settings WHERE key=?').get(`retired-binding:${bindingId}`),
          'stale_binding', 'Receiving binding has retired', 409);
        return bindingId;
      };
      const currentInteractiveReceiver = () => {
        try { currentReceiver(); }
        catch (error) {
          if (error.code !== 'receiver_replaced') throw error;
          throw new RelayError('stale_binding', 'Receiving conversation changed', 409);
        }
        return assertBindingNotRetired(worker.bindingId);
      };
      const currentHeadlessReceiver = () => {
        journal.assertReceiver(worker); // Includes the local deletion tombstone.
        const active = resolveActiveBinding?.(worker.agentId);
        requireValue(active?.id && active.agentId === worker.agentId && isHeadlessWorker(active) &&
          active.headlessSetupId === worker.headlessSetupId && worker.sessionId &&
          (active.identity?.sessionId ?? active.conversationId) === worker.sessionId,
        'stale_binding', 'Current headless receiver required', 409);
        assertBindingNotRetired(active.id);
        return active;
      };
      if (secretRequest || path === matrixSendMediaRoute) {
        requireValue(!url.search, 'invalid_query', secretRequest ? 'Pass secret request options in the request body' : 'Pass media options in the request body');
        const operation = secretRequest ? 'access secrets' : 'send Matrix media';
        const headless = isHeadlessWorker(worker);
        const receiver = () => {
          try {
            if (headless) return currentHeadlessReceiver();
            const id = currentInteractiveReceiver();
            const active = resolveActiveBinding?.(worker.agentId);
            requireValue((secretRequest && !resolveActiveBinding) || active?.id === id && !isHeadlessWorker(active) && worker.sessionId &&
              (active.identity?.sessionId ?? active.conversationId) === worker.sessionId,
            'stale_binding', 'Current interactive receiver required', 409);
            return active ?? { id };
          } catch (error) {
            if (!['standing_enrolment_required', 'agent_deleted', 'receiver_replaced'].includes(error.code)) throw error;
            throw new RelayError('stale_binding', 'Receiving conversation changed', 409);
          }
        };
        const binding = receiver();
        const run = () => activeHeadlessEffectRun(journal, { ...worker, bindingId: binding.id }, operation);
        const pinned = headless ? run() : undefined;
        const assertReceiver = () => {
          requireValue(receiver().id === binding.id, 'stale_binding', 'Receiving conversation changed', 409);
          if (!pinned) return;
          const current = run();
          requireValue(current.id === pinned.id && current.execution.runId === pinned.execution.runId,
            'headless_notice_forbidden', secretRequest ? 'Headless execution changed before secrets delivery' : 'Headless execution changed before Matrix media delivery', 403);
        };
        if (!secretRequest) {
          validateMatrixMediaRequest(body);
          requireValue(backend, 'backend_unavailable', 'Native backend required', 503);
          const reqSignal = clientLifetime().signal;
          assertReceiver();
          const buffer = readContainedMediaFile(body.path, { workspaceDir: binding.directory ?? binding.identity?.directory });
          const route = body.roomId === undefined ? getActiveMatrixRoute?.(worker.agentId, worker.sessionId, body.assistantMessageId) : undefined;
          const signal = route ? AbortSignal.any([reqSignal, route.signal]) : reqSignal;
          const assertMediaReceiver = () => {
            assertReceiver();
            requireValue(!route || route.isStillActive(), 'route_cleared', 'Matrix route cleared during media delivery', 409);
          };
          const roomId = body.roomId ?? route?.roomId;
          const threadRootId = body.threadRootId ?? route?.threadRoot ?? undefined;
          let result;
          try {
            result = await sendMediaViaBackend({ backend, agentId: worker.agentId, buffer, signal, roomId, threadRootId, assertMediaReceiver,
              bindingId: binding.id, sessionId: worker.sessionId,
              ...(headless ? { executionId: pinned.id, runId: pinned.execution.runId } : { bindingRevision: worker.bindingRevision }),
              filename: body.filename ?? basename(body.path), caption: body.caption, durationMs: body.durationMs });
          } catch (error) { assertMediaReceiver(); throw error; }
          assertReceiver();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          endJson(result); return;
        }
        requireValue(api, 'backend_unavailable', 'Native backend required', 503);
        const result = await handleNodeSecret({ path, body, agentId: worker.agentId, api, assertReceiver,
          activeRun: pinned && { ...pinned, sessionId: worker.sessionId, setupId: worker.headlessSetupId },
          directory: binding.directory ?? binding.identity?.directory ?? worker.directory, browserFill, browserTarget,
          reserveExec, containment, requestSignal: clientLifetime().signal });
        assertReceiver();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        endJson(result); return;
      }
      if (memoryReads.includes(path) || memoryWrites.includes(path)) {
        const { agentId } = worker;
        requireValue(typeof agentId === 'string' && agentId.length, 'forbidden', 'Enrolled worker required', 403);
        const headless = isHeadlessWorker(worker);
        if (headless && memoryWrites.includes(path)) {
          requireValue(!runningWorkerWork().some(w => isHeadlessProbe(w.id, worker.headlessSetupId)),
            'headless_probe_forbidden', 'Readiness cannot change operational memory', 403);
        }
        const assertMemoryReceiver = () => {
          if (!headless) return currentInteractiveReceiver();
          return currentHeadlessReceiver().id;
        };
        const activeId = assertMemoryReceiver();
        requireValue(api, 'backend_unavailable', 'Native backend required', 503);
        requireValue(!url.search, 'invalid_query', 'Pass memory filters in the request body');
        const identity = new URLSearchParams({ agentId });
        let result;
        if (path === '/agent/memory-put') {
          result = await api('POST', '/v1/memories', { ...body, agentId });
          memoryBootCache.clear();
        } else if (path === '/agent/memory-delete') {
          const byId = body.id !== undefined;
          requireValue(byId ? Object.keys(body).length === 1 && typeof body.id === 'string' && body.id.length > 0 && !['.', '..'].includes(body.id) :
            Object.keys(body).length === 2 && typeof body.scope === 'string' && typeof body.key === 'string',
          'invalid_request', 'Choose memory ID or scope and key');
          if (!byId) { identity.set('scope', body.scope); identity.set('key', body.key); }
          result = await api('DELETE', `/v1/memories${byId ? `/${encodeURIComponent(body.id)}` : ''}?${identity}`);
          memoryBootCache.clear();
        } else if (path === '/agent/memory-boot-context') {
          requireValue(Object.keys(body).length === 0, 'invalid_request', 'Boot context takes no overrides');
          const receiver = JSON.stringify([activeId, worker.sessionId, worker.bindingRevision]);
          let entry = memoryBootCache.get(agentId);
          if (!entry || entry.receiver !== receiver || entry.expiresAt <= performance.now()) {
            memoryBootCache.delete(agentId);
            if (memoryBootCache.size >= 256) memoryBootCache.delete(memoryBootCache.keys().next().value);
            entry = { receiver, expiresAt: performance.now() + 10_000, request: api('GET', `/v1/memories/boot-context?${identity}`) };
            memoryBootCache.set(agentId, entry);
          }
          try { result = await entry.request; }
          catch (error) {
            if (memoryBootCache.get(agentId) === entry) memoryBootCache.delete(agentId);
            throw error;
          }
        } else {
          const search = path === '/agent/memory-search';
          result = await api('GET', `/v1/memories${search ? '/search' : ''}?${memoryQuery(body, agentId, search)}`);
        }
        requireValue(assertMemoryReceiver() === activeId, 'stale_binding', 'Receiving conversation changed', 409);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        endJson(result); return;
      }
      const ownerMessage = async (input, work, { runScoped = false } = {}) => {
        validateOwnerMessage(input);
        requireValue(api && (await getBackendFeatures?.())?.ownerInboxMessages, 'backend_upgrade_required', 'Backend must support plain owner Inbox messages');
        const scope = [worker.agentId, ...(runScoped ? [work.id, work.execution.runId] : []), input.key];
        const key = `owner-message:${digest(scope)}`;
        const previous = journal.receipt(key)?.command.payload;
        const metadata = previous ? (previous.executionId ? { executionId: previous.executionId, runId: previous.runId } : {}) :
          work ? { executionId: work.id, runId: work.execution.runId } : {};
        const command = { key, action: 'owner_message.send', payload: {
          id: `owner_message_${digest(scope)}`, senderAgentId: worker.agentId, sourceConversationId: worker.sessionId,
          ...(isHeadlessWorker(worker) ? metadata : { sourceBindingRevision: worker.bindingRevision }),
          ...(input.subject !== undefined ? { subject: input.subject } : {}), body: input.body } };
        journal.queue(command);
        await journal.flush(async (method, path, body) => {
          const result = await api(method, path, body);
          if (method === 'POST' && path === '/v1/commands' && body.action === 'owner_message.send') {
            const p = body.payload;
            requireValue(result?.id === p.id && result.state === 'unread' && result.revision === 1 && result.authority === 'information_only' &&
              result.sender?.agentId === p.senderAgentId && result.sender.conversationId === p.sourceConversationId &&
              result.subject === (p.subject ?? 'Agent update') && result.body === p.body && typeof result.userId === 'string' && result.userId,
            'invalid_owner_message_receipt', 'Owner message acknowledgement is unconfirmed. Reconcile the original key', 502);
          }
          return result;
        });
        return journal.receipt(command.key);
      };
      const checkContract = (setup, grant) => {
        const op = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`headless-op:${setup.id}`);
        if (!op) { requireValue(!setup.contract, 'job_contract_missing', 'Pinned instruction state is missing'); return; }
        return inspectContract(journal, setup, grant);
      };
      if (['/agent/headless-contract-preview', '/agent/headless-contract-request'].includes(path)) {
        currentReceiver();
        requireValue(api && !isHeadlessWorker(worker) && (await getBackendFeatures?.())?.headlessContractRevisions,
          'headless_requester_scope', 'Interactive coordinator and contract-revision capable backend required', 403);
        requireValue(Object.keys(body).every(k => ['setupId', 'files', 'key', 'previewHash'].includes(k)) && typeof body.setupId === 'string', 'invalid_contract_update', 'Exact setup and candidate files required');
        const { setup, grant } = await api('GET', `/v1/headless_setups/${encodeURIComponent(body.setupId)}/authority`);
        requireValue(setup.directory === grant.directory, 'headless_requester_scope', 'Setup workspace differs from its grant', 403);
        const request = path.endsWith('request');
        const key = `contract-request:${worker.agentId}:${body.key}`;
        const previous = request && journal.receipt(key);
        if (previous) {
          requireValue(previous.command.payload.previewHash === body.previewHash &&
            digest(previous.command.payload.files.map(f => ({ path: f.path, content: f.after }))) === digest(body.files), 'operation_conflict', 'Original instruction request changed');
          await journal.flush(api);
          res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(journal.receipt(key)); return;
        }
        const preview = previewContractUpdate(setup, grant, body.files, { local: setup.nodeId === journal.nodeId });
        let result = preview;
        if (request) {
          requireValue(typeof body.key === 'string' && /^[A-Za-z0-9:_.-]{1,100}$/.test(body.key) && body.previewHash === preview.previewHash,
            'stale_contract_preview', 'Stable key and exact preview hash required');
          requireValue(!journal.openWorkForAgent(worker.agentId).some(ownsWork),
            'headless_human_context_required', 'Assigned executions cannot authorise instruction updates', 403);
          journal.queue({ key, action: 'headless.contract_request', payload: { id: `contract_${digest([worker.agentId, body.key])}`,
            ...contractRequestFields(preview), requesterAgentId: worker.agentId,
            sourceConversationId: worker.sessionId, sourceBindingRevision: worker.bindingRevision } });
          await journal.flush(api); result = journal.receipt(key);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (path === '/agent/native-api') {
        if (!isHeadlessWorker(worker)) currentReceiver();
        else journal.assertReceiver(worker);
        requireValue(api && Object.keys(body).length === 1 && body.request,
          'agent_cli_read_only', 'Bound read-only CLI request required', 403);
        const result = await nativeReadApi(api, body.request, worker);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (['/agent/interactive-reconcile-preview', '/agent/interactive-reconcile-apply'].includes(path)) {
        currentReceiver();
        requireValue(api && resolveBinding && !worker.headlessSetupId && Object.keys(body).every(k => ['executionId', 'key', 'previewHash', 'sourceMessageId'].includes(k)),
          'recovery_ineligible', 'Exact local interactive recovery required');
        const work = journal.work(body.executionId);
        requireValue(ownsWork(work), 'forbidden', 'Recovery belongs to another assignment', 403);
        const key = `interactive-recovery:${worker.agentId}:${body.key}`;
        const applied = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
        if (path.endsWith('apply') && applied) {
          const previous = JSON.parse(applied.value);
          requireValue(previous.previewHash === body.previewHash && previous.sourceMessageId === body.sourceMessageId && previous.executionId === body.executionId,
            'operation_conflict', 'Recovery key changed');
          res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(previous); return;
        }
        const fresh = await api('GET', `/v1/executions/${encodeURIComponent(work.id)}`);
        requireValue(fresh.state === 'accepted' && !fresh.cancellationRequested && fresh.revision === work.execution.revision && fresh.runId === work.execution.runId,
          'recovery_ineligible', 'Backend execution changed; inspect it again');
        const binding = await resolveBinding(worker.agentId, work), preview = await previewInteractiveRecovery(journal, binding, work);
        let result = preview;
        if (path.endsWith('apply')) {
          const current = await api('GET', `/v1/executions/${encodeURIComponent(work.id)}`);
          requireValue(current.revision === fresh.revision && !current.cancellationRequested && current.state === 'accepted', 'recovery_ineligible', 'Execution changed during recovery inspection');
          requireValue(typeof body.key === 'string' && /^[A-Za-z0-9:_.-]{1,100}$/.test(body.key) && preview.previewHash === body.previewHash,
            'stale_recovery_preview', 'Exact preview and immutable key required');
          result = journal.transaction(() => {
            currentReceiver();
            const recovered = applyInteractiveRecovery(journal, work, preview, body.sourceMessageId);
            const receipt = { state: 'applied', executionId: work.id, previewHash: body.previewHash, sourceMessageId: body.sourceMessageId, localState: recovered.state, promptReplayed: false };
            journal.db.prepare('INSERT INTO settings VALUES (?,?)').run(key, JSON.stringify(receipt)); return receipt;
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (path === '/agent/headless-access') {
        const noticeOnly = body.noticeOnly === true && Object.keys(body).length === 1;
        requireValue(api && worker.headlessSetupId && (noticeOnly || Object.keys(body).length === 0), 'headless_grant_required', 'Exact headless worker scope required', 403);
        const result = await api('GET', `/v1/headless_setups/${worker.headlessSetupId}/authority`);
        requireValue(result.setup.agentId === worker.agentId && result.setup.sessionId === worker.sessionId, 'headless_scope_mismatch', 'Headless session scope changed', 403);
        const { accessReferences } = await import('../packages/opencode-relay/headless-access.mjs');
        const refs = accessReferences(result.grant);
        const scope = noticeOnly ? { id: result.setup.id, sessionId: result.setup.sessionId, directory: result.setup.directory,
          model: refs.model, permissions: { mcp: false, shell: false }, noticeOnly: true } : { ...refs, ...checkContract(result.setup, result.grant) };
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(scope); return;
      }
      if (path === '/agent/headless-connections') {
        currentReceiver(); requireValue(Object.keys(body).length === 0 && getHeadlessConnections, 'native_integration_unavailable', 'Existing authenticated OpenCode connection discovery unavailable');
        const result = await getHeadlessConnections(worker);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (path === '/agent/headless-grant' || path === '/agent/headless-revoke') {
        currentReceiver();
        requireValue(!isHeadlessWorker(worker), 'headless_requester_scope', 'A headless worker cannot issue or revoke grants', 403);
        requireValue(api && (await getBackendFeatures?.())?.nodeHeadlessGrants, 'backend_upgrade_required', 'Backend must support node-local headless grants');
        requireValue(Object.keys(body).every(k => ['key', 'payload'].includes(k)) && typeof body.key === 'string' &&
          body.key.trim() && body.key.length <= 100 && body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload),
        'invalid_request', 'Stable key and exact grant payload required');
        const operation = path.endsWith('grant') ? 'grant' : 'revoke';
        if (body.payload.schedule?.runResultNotifications !== undefined) {
          runResultNotifications(body.payload.schedule.runResultNotifications);
          requireValue((await getBackendFeatures?.())?.runResultNotifications, 'backend_upgrade_required', 'Backend must support run result notifications');
        }
        const command = { key: `agent-headless:${worker.agentId}:${operation}:${body.key}`, action: `agent.headless_${operation}`,
          payload: { agentId: worker.agentId, conversationId: worker.sessionId, bindingRevision: worker.bindingRevision, payload: body.payload } };
        journal.queue(command); await journal.flush(api);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(journal.receipt(command.key)); return;
      }
      if (['/agent/headless-setup', '/agent/headless-status', '/agent/headless-grants'].includes(path)) {
        currentReceiver(); requireValue(api, 'backend_unavailable', 'Native backend required');
        requireValue((await getBackendFeatures?.())?.headlessSetup, 'backend_upgrade_required', 'Backend must support authenticated headless setup');
        let result;
        if (path.endsWith('grants')) {
          requireValue(Object.keys(body).length === 0, 'invalid_request', 'Grant discovery takes no overrides');
          result = await listHeadlessGrants(api);
        } else if (path.endsWith('setup')) {
          requireValue(!isHeadlessWorker(worker), 'headless_requester_scope', 'A headless worker cannot request setups', 403);
          requireValue(Object.keys(body).every(k => ['key', 'grantId', 'retry', 'runResultNotifications'].includes(k)) && typeof body.key === 'string' && body.key.trim() && body.key.length <= 100 && typeof body.grantId === 'string' && (body.retry === undefined || typeof body.retry === 'boolean'),
            'invalid_request', 'Stable key and authorised grant ID required');
          if (body.runResultNotifications !== undefined) {
            runResultNotifications(body.runResultNotifications);
            requireValue((await getBackendFeatures?.())?.runResultNotifications, 'backend_upgrade_required', 'Backend must support run result notifications');
          }
          requireValue(!journal.openWorkForAgent(worker.agentId).some(w => ownsWork(w) && w.execution.state !== 'in_review'),
            'headless_human_context_required', 'Scheduled/delegated work cannot reuse human-chat setup authority', 403);
          requireValue(!journal.db.prepare("SELECT data FROM notices WHERE state IN ('observing','uncertain')").all()
            .some(row => { const notice = JSON.parse(row.data); return notice.kind === 'message' && notice.bindingId === worker.bindingId; }),
            'headless_human_context_required', 'Peer messages cannot authorise headless setup', 403);
          const command = { key: `headless-source:${worker.agentId}:${body.key}`, action: 'headless.request', payload: { grantId: body.grantId, ...(body.retry ? { retry: true } : {}),
            ...(body.runResultNotifications !== undefined ? { runResultNotifications: body.runResultNotifications } : {}),
            requesterAgentId: worker.agentId, sourceConversationId: worker.sessionId, sourceBindingRevision: worker.bindingRevision } };
          journal.queue(command); await journal.flush(api); result = journal.receipt(command.key);
        } else {
          requireValue(Object.keys(body).length === 1 && typeof body.id === 'string', 'invalid_request', 'Exact setup ID required');
          result = await readHeadlessSetupStatus(api, body.id, { nodeId: journal.nodeId,
            checkLocalAccess: async (setup, grant) => {
              checkContract(setup, grant);
              await getHeadlessAccess?.(worker, setup);
            },
            readLocalState: setup => {
              const schedule = journal.db.prepare('SELECT data FROM schedules WHERE id=?').get(setup.scheduleId);
              const op = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`headless-op:${setup.id}`);
              return { installed: schedule && JSON.parse(schedule.data), op: op && JSON.parse(op.value) };
            },
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (path === '/agent/interactive-context') {
        currentInteractiveReceiver();
        requireValue(Object.keys(body).length === 0, 'invalid_request', 'Discussion context takes no overrides');
        const row = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`interactive-context:${worker.bindingId}`);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(row ? JSON.parse(row.value) : { topic: null }); return;
      }
      if (path === '/agent/interactive-grants') {
        requireValue(api && Object.keys(body).length === 0, 'invalid_request', 'Grant discovery takes no overrides');
        const items = [];
        let cursor;
        do {
          const page = await api('GET', `/v1/provision_grants?${new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) })}`);
          items.push(...page.items.filter(g => g.requesterAgentId === worker.agentId)); cursor = page.nextCursor;
        } while (cursor);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson({ items, complete: true }); return;
      }
      if (path === '/agent/interactive-driver') {
        currentReceiver();
        requireValue(Object.keys(body).every(k => k === 'herdrSocketPath') && isAbsolute(body.herdrSocketPath ?? ''), 'invalid_request', 'Local Herdr socket required');
        requireValue(!worker.headlessSetupId, 'interactive_human_context_required', 'Interactive caller required', 403);
        const socket = realpathSync(body.herdrSocketPath), stat = statSync(socket);
        requireValue(stat.isSocket() && (!process.getuid || stat.uid === process.getuid()), 'invalid_herdr_config', 'Herdr socket must belong to this OS user');
        const snapshot = await herdrInventory(socket);
        requireValue(snapshot.protocol === 22 && snapshot.agents.some(agent => agent.agent === 'opencode' && agent.agent_session?.kind === 'id' && agent.agent_session.value === worker.sessionId),
          'native_placement_mismatch', 'Herdr must report the exact calling OpenCode session');
        journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(`interactive-driver:${worker.agentId}`, JSON.stringify({ agentId: worker.agentId, bindingId: worker.bindingId,
            bindingRevision: worker.bindingRevision, conversationId: worker.sessionId, herdrSocketPath: socket, verifiedAt: new Date().toISOString() }));
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson({ state: 'registered' }); return;
      }
      if (path === '/agent/interactive-status') {
        requireValue(api && Object.keys(body).length === 1 && typeof body.id === 'string', 'invalid_request', 'Exact preparation ID required');
        if ((await getBackendFeatures?.())?.grantsManagement) {
          let permission;
          try { permission = await api('GET', `/v1/grant_requests/${encodeURIComponent(body.id)}`); }
          catch (error) { if (error.status !== 404) throw error; }
          if (permission) {
            requireValue(permission.requesterAgentId === worker.agentId, 'forbidden', 'Permission request belongs to another agent', 403);
            if (permission.state !== 'approved') {
              res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(permission); return;
            }
            if (permission.kind === 'interactive_repair') body.id = permission.provisionRequestId;
          }
        }
        const request = await api('GET', `/v1/provision_requests/${encodeURIComponent(body.id)}`);
        requireValue(request.requesterAgentId === worker.agentId, 'forbidden', 'Only the initiating agent may inspect this request', 403);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(request); return;
      }
      if (['/agent/interactive-repair-preview', '/agent/interactive-repair-request'].includes(path)) {
        currentReceiver();
        requireValue(!worker.headlessSetupId, 'interactive_human_context_required', 'Headless jobs cannot request interactive preparation repair', 403);
        requireValue(api && (await getBackendFeatures?.())?.interactiveRecovery,
          'backend_upgrade_required', 'Interactive recovery requires the original interactive requester and a recovery-capable backend', 409);
        const previewing = path.endsWith('preview');
        requireValue(Object.keys(body).every(key => (previewing ? ['id', 'scope'] : ['key', 'payload']).includes(key)), 'invalid_request', 'Exact repair preview or immutable request payload required');
        if (previewing) requireValue(typeof body.id === 'string' && body.id.trim() && body.id.length <= 96,
          'invalid_request', 'Exact original preparation ID required');
        const source = { requesterAgentId: worker.agentId, sourceConversationId: worker.sessionId, sourceBindingRevision: worker.bindingRevision };
        let result;
        if (previewing) result = await api('POST', '/v1/interactive-repair-preview', { ...body, ...source });
        else {
          requireValue(typeof body.key === 'string' && body.key.trim() && body.key.length <= 100 && body.payload &&
            Object.keys(body.payload).every(key => ['id', 'preparationId', 'expectedRevision', 'scope', 'previewHash', 'reason'].includes(key)),
            'invalid_request', 'A repair request needs its inspected revision, exact preview hash and unchanged scope');
          const key = `interactive-source:${worker.agentId}:${body.key}`;
          journal.queue({ key, action: 'interactive.repair_request', payload: { ...body.payload, ...source } });
          await journal.flush(api); result = journal.receipt(key);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (path === '/agent/interactive-spawn') {
        if (!isHeadlessWorker(worker)) currentReceiver();
        else journal.assertReceiver(worker);
        const allowed = ['key', 'id', 'nodeId', 'directory', 'agentId', 'name', 'createDirectory', 'instance', 'profile', 'topic',
          'ephemeral', 'pinned', 'worktree', 'instructions', 'title', 'taskId', 'taskRevision', 'executionId'];
        requireValue(api && Object.keys(body).every(k => allowed.includes(k)), 'invalid_request', 'Unsupported spawn fields');
        requireValue(body.key === undefined || typeof body.key === 'string' && body.key.trim() && body.key.length <= 100,
          'invalid_request', 'Spawn key must be a non-empty string of at most 100 characters');
        const opKey = body.key ?? `spawn-${randomUUID().slice(0, 12)}`;
        const key = `interactive-source:${worker.agentId}:${opKey}`;
        const nodeId = body.nodeId ?? journal.nodeId;
        const ephemeral = Boolean(body.ephemeral);
        const worktree = Boolean(body.worktree);
        const inferName = !body.name && !body.agentId && body.directory;
        let activeNames = [], reserved = [], pool, model;
        if (!journal.receipt(key)) {
          if (inferName && ephemeral) {
            const agents = [];
            const cursors = new Set();
            const agentPath = '/v1/agents?limit=500';
            try {
              let pagePath = agentPath;
              for (let page = 0; page < maxSpawnAgentPages; page++) {
                const { items, nextCursor } = await api('GET', pagePath);
                if (Array.isArray(items)) agents.push(...items.filter(agent => agent && typeof agent === 'object'));
                if (typeof nextCursor !== 'string' || !nextCursor || cursors.has(nextCursor)) break;
                cursors.add(nextCursor);
                pagePath = `${agentPath}&cursor=${encodeURIComponent(nextCursor)}`;
              }
            } catch { /* Keep reservations from any pages already read. */ }
            activeNames = agents.map(agent => agent.name);
            reserved = reservedAgentCharacters(agents);
            try {
              const response = await api('GET', '/v1/name-pool');
              if (Array.isArray(response?.pool)) pool = response.pool;
            } catch { /* Older backends do not serve the pool. Keep the local reservations. */ }
          }
          model = await preparationModel(worker, getNativeModel);
        }
        // A concurrent retry may have queued the command during discovery.
        // Reuse its defaults, but reconstruct the command so queue() still
        // detects any explicit payload changes. No await between read and queue.
        const previous = journal.receipt(key)?.command.payload;
        const id = body.id ?? previous?.id ?? `prep-${randomUUID().slice(0, 12)}`;
        const name = inferName ? previous?.name ?? (ephemeral
          ? pickSimpsonsName(basename(body.directory), activeNames, { pool, exclude: reserved }) : basename(body.directory)) : body.name;
        const directory = worktree && body.directory && name ? join(body.directory, '.worktrees', name) : body.directory;
        const worktreeSource = worktree && body.directory ? body.directory : undefined;
        const initialTask = body.instructions ? {
          taskId: body.taskId ?? previous?.initialTask?.taskId ?? `task_${digest([id, opKey]).slice(0, 16)}`,
          ...(body.taskRevision !== undefined ? { taskRevision: body.taskRevision } : {}),
          executionId: body.executionId ?? previous?.initialTask?.executionId ?? `exec_${digest([id, opKey]).slice(0, 16)}`,
          title: body.title ?? body.instructions.split('\n')[0].slice(0, 120),
          instructions: body.instructions,
        } : undefined;
        const inheritedModel = previous ? previous.model : model;
        const command = { key, action: 'interactive.request', payload: {
          id, nodeId, ...(directory ? { directory } : {}), ...(body.agentId ? { agentId: body.agentId } : {}),
          ...(name ? { name } : {}), createDirectory: body.createDirectory ?? Boolean(worktree || ephemeral),
          ...(body.instance ? { instance: body.instance } : {}), ...(body.profile ? { profile: body.profile } : {}),
          ...(body.topic ? { topic: body.topic } : {}), ...(ephemeral ? { ephemeral: true } : {}),
          ...(body.pinned ? { pinned: true } : {}), ...(worktree ? { worktree: true } : {}),
          ...(worktreeSource ? { worktreeSource } : {}), ...(initialTask ? { initialTask } : {}),
          ...(inheritedModel ? { model: inheritedModel } : {}),
          requesterAgentId: worker.agentId, sourceConversationId: worker.sessionId,
          sourceBindingRevision: worker.bindingRevision ?? (isHeadlessWorker(worker) ? 1 : undefined),
        } };
        journal.queue(command);
        await journal.flush(api);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(journal.receipt(key)); return;
      }
      if (['/agent/interactive-prepare', '/agent/interactive-dispatch', '/agent/interactive-cancel'].includes(path)) {
        currentReceiver();
        requireValue(!worker.headlessSetupId, 'interactive_human_context_required', 'Headless jobs cannot use interactive provisioning', 403);
        requireValue(api && Object.keys(body).every(k => ['key', 'payload'].includes(k)) && typeof body.key === 'string' &&
          body.key.trim() && body.key.length <= 100 && body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload), 'invalid_request', 'Immutable key and bounded provisioning payload required');
        requireValue(path === '/agent/interactive-prepare' || !journal.openWorkForAgent(worker.agentId).some(w => ownsWork(w) && w.execution.state !== 'in_review'),
          'interactive_human_context_required', 'Scheduled and delegated executions cannot create agents through the human-chat route', 403);
        const operation = path.slice('/agent/interactive-'.length);
        const allowed = operation === 'prepare' ? ['id', 'grantId', 'nodeId', 'directory', 'agentId', 'name', 'createDirectory', 'instance', 'profile', 'topic', 'permissionScope'] :
          operation === 'dispatch' ? ['id', 'taskId', 'taskRevision', 'executionId', 'title', 'instructions'] : ['id', 'expectedRevision', 'reason'];
        requireValue(Object.keys(body.payload).every(k => allowed.includes(k)), 'invalid_request', 'Caller cannot override its provisioning identity');
        if (operation === 'prepare' && !body.payload.grantId) requireValue((await getBackendFeatures?.())?.grantsManagement,
          'backend_upgrade_required', 'Backend must support Grants approval requests');
        const key = `interactive-source:${worker.agentId}:${body.key}`;
        const previous = journal.receipt(key);
        const inheritedModel = operation === 'prepare' ? previous ? previous.command.payload.model : await preparationModel(worker, getNativeModel) : undefined;
        if (operation === 'prepare' && body.payload.permissionScope !== undefined) requireValue((await getBackendFeatures?.())?.interactiveGrantMatching,
          'backend_upgrade_required', 'Upgrade the backend before requesting scope-aware interactive permission. An older matcher may reuse an insufficient grant.', 409);
        const command = { key, action: `interactive.${operation === 'prepare' ? 'request' : operation}`,
          payload: { ...body.payload, ...(inheritedModel ? { model: inheritedModel } : {}), requesterAgentId: worker.agentId, sourceConversationId: worker.sessionId, sourceBindingRevision: worker.bindingRevision } };
        journal.queue(command);
        if (operation === 'dispatch' && previous?.error === 'identity_conflict' && ['conflict', 'superseded'].includes(previous.state))
          await reconcileDispatchIdentity(journal, api, worker, command, await getBackendFeatures?.());
        try { await journal.flush(api); }
        catch (error) {
          const item = journal.receipt(key);
          if (operation !== 'dispatch' || item?.state !== 'conflict' || !refusedDispatchErrors.has(item.error)) throw error;
          journal.reconcileRefusedDispatch(command, { reason: 'Backend refused this exact dispatch without applying changes. Inspect the saved task, preparation and execution; do not create duplicates.' });
        }
        const item = journal.receipt(key);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(operation === 'dispatch' ? dispatchReceipt(item) : item); return;
      }
      if (path === '/agent/status') {
        requireValue(Object.keys(body).length === 0, 'invalid_request', 'Status takes no overrides');
        const matrixAvailable = await attachmentMatrixAvailability();
        const row = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`receiver:${worker.agentId}`);
        const receiver = row ? { ...JSON.parse(row.value), ...(journal.db.prepare('SELECT 1 FROM settings WHERE key=?').get(`agent-deleted:${worker.agentId}`) ? { state: 'deleted' } : {}) } : null;
        const enrolment = JSON.parse(journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`enrolment:${worker.agentId}`)?.value ?? 'null');
        const cachedAgent = journal.entity('agent', worker.agentId);
        const matrixAgent = cachedAgent && Object.hasOwn(cachedAgent, 'remote') ? cachedAgent : enrolment;
        const node = journal.cached('node').find(entry => entry.entity.id === journal.nodeId)?.entity;
        const works = journal.openWorkForAgent(worker.agentId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        endJson({ agentId: worker.agentId, agentName: enrolment?.name ?? null,
          remote: matrixAgent?.remote === true, matrixUsername: matrixAgent?.matrixUsername ?? null, matrixAvailable,
          nodeId: journal.nodeId, nodeName: node?.name ?? null, sessionId: worker.sessionId, receiver,
          receivingHere: receiver?.state === 'active' && receiver.bindingId === worker.bindingId,
          obligations: works.map(w => ({ id: w.id, state: w.execution.state, localState: w.state, conversationId: w.nativeConversationId,
            observation: w.observation ?? null, recovery: w.recovery ?? null })) }); return;
      }
      if (path === '/agent/owner-message') {
        let work;
        if (!isHeadlessWorker(worker)) currentReceiver();
        else {
          journal.assertReceiver(worker);
          const running = runningWorkerWork();
          requireValue(!running.some(w => isHeadlessProbe(w.id, worker.headlessSetupId)),
            'headless_probe_forbidden', 'Readiness cannot send real owner messages', 403);
          if (running.length === 1 && running[0].execution.state === 'accepted' && !running[0].execution.cancellationRequested) work = running[0];
        }
        const result = await ownerMessage(body, work);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (path === '/agent/message-send') {
        if (!isHeadlessWorker(worker)) currentReceiver();
        else journal.assertReceiver(worker);
        requireValue(api && Object.keys(body).every(k => ['key', 'recipientAgentId', 'kind', 'subject', 'body', 'replyPolicy', 'replyToMessageId'].includes(k)) &&
          typeof body.key === 'string' && body.key.trim() && body.key.length <= 100 && typeof body.recipientAgentId === 'string' &&
          typeof body.body === 'string', 'invalid_request', 'Immutable key, exact recipient and message body required');
        const supportsReplies = (await getBackendFeatures?.())?.agentMessageReplies === true;
        requireValue(supportsReplies || !body.replyToMessageId && (body.replyPolicy ?? 'none') === 'none', 'backend_upgrade_required', 'Backend must be upgraded before reply envelopes can be used');
        const { key, replyPolicy, replyToMessageId, ...payload } = body;
        const command = { key: `message-send:${worker.agentId}:${key}`, action: 'message.send', payload: {
          ...payload, ...(supportsReplies ? { replyPolicy: replyToMessageId ? (replyPolicy === 'open' ? 'open' : 'none') : replyPolicy ?? 'once',
            ...(replyToMessageId ? { replyToMessageId } : {}) } : {}),
          id: `message_${digest([worker.agentId, key])}`, senderAgentId: worker.agentId,
          sourceConversationId: worker.sessionId, ...(isHeadlessWorker(worker) ? {} : { sourceBindingRevision: worker.bindingRevision }),
        } };
        const incoming = isHeadlessWorker(worker) ? journal.db.prepare(`SELECT id FROM notices WHERE state IN ('observing','uncertain')
          AND json_extract(data, '$.kind')='message' AND json_extract(data, '$.agentId')=? AND json_extract(data, '$.nativeConversationId')=?
          ORDER BY rowid LIMIT 1`).get(worker.agentId, worker.sessionId) :
          worker.bindingId && journal.db.prepare(`SELECT id FROM notices WHERE state IN ('observing','uncertain')
            AND json_extract(data, '$.kind')='message' AND json_extract(data, '$.bindingId')=? ORDER BY rowid LIMIT 1`).get(worker.bindingId);
        let keys = incoming && peerMessageKeysByNotice.get(incoming.id);
        const isNew = incoming && !keys?.has(command.key) && !journal.receipt(command.key);
        if (isNew) requireValue((keys?.size ?? 0) < maxPeerMessagesPerNotice, 'message_fanout_limit',
          'Too many outbound peer messages sent during a single incoming message notice', 429);
        if (isNew && !keys && peerMessageKeysByNotice.size >= maxTrackedPeerMessageNotices) {
          const active = new Set(journal.db.prepare("SELECT id FROM notices WHERE state IN ('observing','uncertain')").all().map(row => row.id));
          for (const id of peerMessageKeysByNotice.keys()) if (!active.has(id)) peerMessageKeysByNotice.delete(id);
          requireValue(peerMessageKeysByNotice.size < maxTrackedPeerMessageNotices, 'message_fanout_limit',
            'Too many active message notices tracking outbound peer fan-out', 429);
        }
        // Count queued keys before flushing, including sends with an uncertain outcome.
        journal.queue(command);
        if (isNew) {
          if (!keys) peerMessageKeysByNotice.set(incoming.id, keys = new Set());
          keys.add(command.key);
        }
        await journal.flush(api);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(journal.receipt(command.key)); return;
      }
      if (path === '/agent/messages' || path === '/agent/message') {
        if (!isHeadlessWorker(worker)) currentReceiver();
        requireValue(api, 'backend_unavailable', 'Message backend unavailable', 503);
        const inspect = path === '/agent/message';
        requireValue(Object.keys(body).every(k => (inspect ? ['id'] : ['direction', 'cursor', 'limit']).includes(k)) &&
          (!inspect || typeof body.id === 'string' && body.id), 'invalid_request', 'Only exact message ID or bounded inbox/sent pagination is supported');
        const result = inspect ? await api('GET', `/v1/messages/${encodeURIComponent(body.id)}`) :
          await api('GET', `/v1/messages?${new URLSearchParams({ agentId: worker.agentId, ...body })}`);
        if (inspect) requireValue([result.sender.agentId, result.recipient.agentId].includes(worker.agentId), 'forbidden', 'Message belongs to different agents', 403);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (path === '/agent/schedules') {
        requireValue(Object.keys(body).length === 0, 'invalid_request', 'Schedule lookup takes no overrides');
        const items = journal.db.prepare('SELECT data FROM schedules ORDER BY id').all().map(row => JSON.parse(row.data))
          .filter(s => s.definition.targetAgentId === worker.agentId && !s.definition.targetConversationId);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson({ items, complete: true, scope: 'locally_installed_agent_schedules' }); return;
      }
      if (['/agent/schedule-install', '/agent/schedule-pause', '/agent/schedule-resume', '/agent/schedule-cancel', '/agent/schedule-result-notifications'].includes(path)) {
        currentReceiver();
        requireValue(api && Object.keys(body).every(k => ['key', 'payload'].includes(k)) && typeof body.key === 'string' && body.key.trim() && body.payload,
          'invalid_request', 'Stable operation key and exact schedule payload required');
        const operation = path.slice('/agent/schedule-'.length).replaceAll('-', '_');
        const payload = structuredClone(body.payload);
        if (operation === 'result_notifications') requireValue(payload && typeof payload === 'object' && !Array.isArray(payload) &&
          Object.keys(payload).every(key => ['id', 'expectedRevision', 'runResultNotifications'].includes(key)) && Object.hasOwn(payload, 'runResultNotifications') &&
          typeof payload.id === 'string' && payload.id.trim() && payload.id.length <= 256 && Number.isSafeInteger(payload.expectedRevision) && payload.expectedRevision > 0,
        'invalid_request', 'Run result settings require only payload.id, positive payload.expectedRevision and payload.runResultNotifications');
        if (operation === 'result_notifications' || payload.definition?.runResultNotifications !== undefined) {
          runResultNotifications(operation === 'result_notifications' ? payload.runResultNotifications : payload.definition.runResultNotifications);
          requireValue((await getBackendFeatures?.())?.runResultNotifications, 'backend_upgrade_required', 'Backend must support run result notifications');
        }
        if (operation === 'install') {
          requireValue(payload.definition && !payload.definition.nodeId && !payload.definition.targetAgentId &&
            !payload.definition.targetFolder && !payload.definition.targetConversationId, 'forbidden', 'Persistent schedules target only this agent', 403);
          payload.definition = { ...payload.definition, nodeId: journal.nodeId, targetAgentId: worker.agentId };
        }
        const command = { key: `agent-schedule:${worker.agentId}:${body.key}`, action: `agent.schedule_${operation}`,
          payload: { agentId: worker.agentId, conversationId: worker.sessionId, bindingRevision: worker.bindingRevision, payload } };
        journal.queue(command); await journal.flush(api);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(journal.receipt(command.key)); return;
      }
      if (path === '/agent/notifications') {
        requireValue(Object.keys(body).length === 0, 'invalid_request', 'No notification scope override supported');
        const items = journal.db.prepare('SELECT data FROM local_notifications ORDER BY id').all().map(row => JSON.parse(row.data));
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson({ items, complete: true }); return;
      }
      if (['/agent/tasks', '/agent/agents'].includes(path)) {
        const allowedKeys = path.endsWith('agents') ? ['cursor', 'limit', 'includeArchived'] : ['cursor', 'limit'];
        requireValue((path.endsWith('tasks') ? tasks : api) && Object.keys(body).every(key => allowedKeys.includes(key)), 'invalid_request', 'Only supported query fields are allowed');
        const query = new URLSearchParams(Object.entries(body).map(([key, value]) => [key, String(value)]));
        let result;
        try { result = path.endsWith('tasks') ? await tasks.listTasks(body) : await api('GET', `/v1/agents?${query}`); }
        catch (error) {
          if (error.status && error.status < 500) throw error;
          const limit = body.limit ?? 100;
          requireValue(Number.isInteger(limit) && limit > 0 && limit <= 500, 'invalid_query', 'Bounded cache limit required');
          result = { items: journal.cached(path.endsWith('tasks') ? 'task' : 'agent').slice(0, limit).map(item => ({ ...item.entity, fetchedAt: item.fetchedAt })),
            complete: false, nextCursor: null, stale: true, warnings: ['Backend unavailable. Local event cache is incomplete, bounded and not current.'] };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (path === '/agent/task-identity') {
        requireValue(tasks?.resolveTaskIdentity && body && Object.keys(body).every(key => ['value', 'reference', 'scope'].includes(key)),
          'unsupported_operation', 'Selected Tasks provider must support exact native task identity lookup');
        const result = await tasks.resolveTaskIdentity(body);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (['/agent/task', '/agent/comments', '/agent/relations'].includes(path)) {
        requireValue(tasks && typeof body.taskId === 'string' && body.taskId && Object.keys(body).every(key =>
          (path === '/agent/comments' ? ['taskId', 'cursor', 'limit'] : ['taskId']).includes(key)),
        'invalid_request', 'Exact task ID and supported pagination required');
        const operation = path === '/agent/task' ? 'getTask' : path === '/agent/comments' ? 'listComments' : 'listRelations';
        requireValue(typeof tasks[operation] === 'function', 'unsupported_operation', 'Selected Tasks provider does not support this read');
        const { taskId, ...query } = body;
        const result = await tasks[operation](taskId, query);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      if (path === '/work/current') {
        requireValue(typeof worker.sessionId === 'string' && body.sessionId === worker.sessionId && Object.keys(body).length === 1,
          'forbidden', 'Exact enrolled native session required', 403);
        const accepted = () => journal.openWorkForAgent(worker.agentId).filter(work => ownsWork(work) && work.execution.state === 'accepted');
        if (resolveBinding) for (const work of accepted()) {
          const binding = await resolveBinding(worker.agentId, work);
          if (binding) await reconcileInteractiveWork(journal, binding, work);
        }
        const matching = accepted();
        const candidates = matching.filter(work =>
          ['intent', 'observing', 'uncertain', 'native_finished'].includes(work.state) && work.execution.state === 'accepted');
        const conflicts = matching.filter(work => work.state === 'conflict');
        const current = matching.length !== 1 ? null : candidates.length === 1 ? candidates[0] : candidates.length === 0 && conflicts.length === 1 ? conflicts[0] : null;
        requireValue(current, 'work_ambiguous', matching.length ? 'Multiple or non-running execution records require inspection' :
          'No active execution in this chat. Enrolment and schedule ownership do not themselves start a worker run', 409);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        endJson({ execution: current.execution, answer: current.answer ?? null, localState: current.state, sourceMessageId: current.invocation?.messageId ?? null,
          blocked: current.state === 'conflict', observation: current.observation ?? null, recovery: current.recovery ?? null,
          inputRevision: current.interaction?.revision ?? null, interaction: current.interaction ?? null }); return;
      }
      if (path === '/work/children') {
        const parent = journal.work(body.executionId);
        requireValue(api && ownsWork(parent) && parent.execution.runId === body.runId,
          'forbidden', 'Exact parent execution required', 403);
        const items = [];
        let cursor;
        do {
          const page = await api('GET', `/v1/executions?${new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) })}`);
          items.push(...page.items.filter(item => item.parentExecutionId === parent.id)); cursor = page.nextCursor;
        } while (cursor);
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson({ items, complete: true }); return;
      }
      if (['/agent/questions', '/agent/answer', '/agent/forward'].includes(path)) {
        requireValue(api, 'backend_unavailable', 'Agent interaction connector unavailable', 503);
        let result;
        if (path === '/agent/questions') {
          requireValue(Object.keys(body).length === 0, 'invalid_request', 'Question inbox takes no overrides');
          const items = [];
          let cursor;
          do {
            const query = new URLSearchParams({ status: 'open', limit: '100', ...(cursor ? { cursor } : {}) });
            const page = await api('GET', `/v1/questions?${query}`);
            items.push(...page.items.filter(q => q.addressedTo.type === 'agent' && q.addressedTo.id === worker.agentId));
            cursor = page.nextCursor;
          } while (cursor);
          result = { items, complete: true };
        } else {
          if (worker.bindingId) {
            const addressedNotice = journal.db.prepare("SELECT data FROM notices WHERE state IN ('observing','uncertain')").all()
              .map(row => JSON.parse(row.data)).some(n => n.bindingId === worker.bindingId && n.questionId === body.id);
            if (!addressedNotice) currentReceiver();
          }
          requireValue(Object.keys(body).every(key => ['id', 'expectedRevision', 'key', 'body', 'reason'].includes(key)) &&
            typeof body.id === 'string' && body.id && typeof body.key === 'string', 'invalid_request', 'Exact question, revision and key required');
          const action = path === '/agent/answer' ? 'question.answer' : 'question.forward';
          const payload = { id: body.id, expectedRevision: body.expectedRevision, agentId: worker.agentId,
            ...(action === 'question.answer' ? { body: body.body } : { reason: body.reason }) };
          const command = { key: `agent:${worker.agentId}:${body.key}`, action, payload };
          journal.queue(command); await journal.flush(api);
          result = journal.receipt(command.key);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result); return;
      }
      requireValue(path.startsWith('/work/'), 'not_found', 'Unknown node route', 404);
      const work = path === '/work/native-api' ? await verifyExecutionScope(body) : await lookupWork(body, { read: path === '/work/read' });
      let result;
      if (path === '/work/native-api') {
        requireValue(Object.keys(body).every(key => ['executionId', 'runId', 'sourceMessageId', 'inputRevision', 'request'].includes(key)),
        'execution_source_required', 'Native CLI requires this exact active task execution, not a human operator context', 403);
        const request = body.request;
        requireValue(request && Object.keys(request).every(key => ['method', 'path', 'body'].includes(key)) &&
          typeof request.path === 'string' && request.path.startsWith('/v1/'), 'invalid_request', 'Bounded native API request required');
        const target = new URL(request.path, 'http://relay');
        requireValue(target.origin === 'http://relay' && !target.hash && !request.path.includes('\\'), 'invalid_request', 'Native API path required');
        const scopedKey = key => `execution-cli:${digest([work.id, body.runId, key])}`;
        if (request.method === 'GET') {
          const key = executionAttachmentReceiptKey(target, request);
          if (key === undefined) result = await nativeReadApi(api, request, worker, { taskId: work.execution.taskId ?? null });
          else {
            const scoped = scopedKey(key);
            result = journal.receipt(scoped)?.state === 'recorded' ? { state: 'recorded' }
              : await api('GET', attachmentReceiptPath(scoped));
          }
        } else {
          requireValue(request.method === 'POST' && request.path === '/v1/commands' && request.body &&
            Object.keys(request.body).every(key => ['key', 'action', 'payload'].includes(key)), 'forbidden', 'Native execution mutation required', 403);
          const command = request.body, p = command.payload;
          requireValue(typeof command.key === 'string' && command.key.trim() && command.key.length <= 128 && p &&
            (command.action === 'comment.create' && p.taskId === work.execution.taskId ||
              command.action === 'task.attach' && p.taskId === work.execution.taskId && !work.execution.monitor && !work.execution.localOccurrence ||
              command.action === 'task.update' && p.id === work.execution.taskId || command.action === 'execution.progress' && p.id === work.id),
          'execution_cli_scope', 'Execution CLI may comment on, update or attach to its assigned task, or report its own progress. Task creation, dispatch and administration require separate authority', 403);
          checkMaintenance();
          const key = scopedKey(command.key);
          try { journal.queue({ ...command, key }); }
          catch (error) {
            if (command.action === 'task.attach' && error.code === 'operation_conflict') throw new RelayError(error.code, error.message, 409);
            throw error;
          }
          try { await journal.flush(api); } catch (error) {
            const receipt = journal.receipt(key);
            if (receipt?.state === 'conflict') {
              journal.db.prepare('UPDATE outbox SET state=?,data=? WHERE key=?').run('superseded', JSON.stringify({ ...receipt,
                state: 'superseded', outcome: 'refused', applied: false }), key);
            }
            throw error;
          }
          const receipt = journal.receipt(key);
          requireValue(receipt?.state === 'recorded', 'publication_pending', 'Reconcile the original execution CLI key', 503);
          result = receipt.receipt;
        }
      }
      else if (path === '/work/owner-message') {
        requireValue(api && isHeadlessWorker(worker) && work.execution.state === 'accepted' && !work.execution.cancellationRequested &&
          Object.keys(body).every(key => ['executionId', 'runId', 'inputRevision', 'key', 'payload'].includes(key)) && body.payload &&
          Object.keys(body.payload).every(key => ['subject', 'body'].includes(key)),
        'headless_execution_inactive', 'Exact active headless run required when specifying execution metadata', 403);
        requireValue(!isHeadlessProbe(work.id, worker.headlessSetupId),
          'headless_probe_forbidden', 'Readiness cannot send real owner messages', 403);
        result = await ownerMessage({ ...body.payload, key: body.key }, work, { runScoped: true });
      }
      else if (path === '/work/read') result = { execution: work.execution, localState: work.state, inputRevision: work.interaction?.revision ?? null,
        answer: work.answer ?? null, cancellationRequested: work.execution.cancellationRequested };
      else if (['/work/headless-access', '/work/headless-scope'].includes(path)) {
        const inspection = path === '/work/headless-scope';
        requireValue(api && worker.headlessSetupId && work.execution.state === 'accepted' && !work.execution.cancellationRequested &&
          Object.keys(body).every(key => ['executionId', 'runId', ...(inspection ? ['payload'] : [])].includes(key)),
          'headless_execution_inactive', 'Exact active headless tool scope required', 403);
        if (inspection) requireValue(body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) && Object.keys(body.payload).length === 0,
          'invalid_headless_request', 'Scope inspection takes no overrides');
        const result = await api('POST', '/v1/headless/read', { operation: 'permissions', executionId: work.id, runId: body.runId });
        requireValue(result.id === worker.headlessSetupId && result.sessionId === worker.sessionId, 'headless_scope_mismatch', 'Connector grant belongs to another worker', 403);
        const authority = await api('GET', `/v1/headless_setups/${worker.headlessSetupId}/authority`);
        const contract = checkContract(authority.setup, authority.grant);
        // Inspection is available to every headless grant. Empty native task/file
        // capabilities do not negate its separately approved shell/MCP permission.
        if (inspection && result.capabilities) journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(`headless-authority:${work.id}:${body.runId}`, JSON.stringify({ id: result.id, directory: result.directory,
            profile: result.capabilities, readiness: result.readiness }));
        const response = inspection ? { permissions: result.permissions, sourceNamespaces: result.capabilities?.sourceNamespaces ?? [],
          taskActions: result.capabilities?.taskActions ?? [], artifacts: result.capabilities?.artifacts ?? null } :
          { ...result, ...contract, outcomeStaged: Boolean(work.staged) };
        res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(response); return;
      }
      else if (['/work/headless-task', '/work/headless-reference', '/work/headless-artifacts', '/work/headless-observation', '/work/headless-capabilities'].includes(path)) {
        requireValue(api && worker.headlessSetupId && work.execution.state === 'accepted' && !work.execution.cancellationRequested && !work.staged &&
          Object.keys(body).every(k => ['executionId', 'runId', 'key', 'payload'].includes(k)) && body.payload && typeof body.payload === 'object',
        'headless_execution_inactive', 'Exact active headless execution and capability payload required', 403);
        const scopeKey = `headless-authority:${work.id}:${body.runId}`;
        let scope, offline = false;
        try {
          scope = await api('POST', '/v1/headless/read', { operation: 'access', executionId: work.id, runId: body.runId });
          journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(scopeKey, JSON.stringify(scope));
        } catch (error) {
          const cached = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(scopeKey);
          const auditOnly = path === '/work/headless-observation' || path === '/work/headless-artifacts' && body.payload.operation === 'receipt' && ['pending', 'uncertain'].includes(body.payload.status);
          requireValue(auditOnly && cached && (!error.status || error.status >= 500), error.code ?? 'headless_authority_unavailable', 'Fresh authorisation required; only uncertain audit records can use cached scope offline');
          scope = JSON.parse(cached.value); offline = true;
        }
        if (path === '/work/headless-task') {
          requireValue(typeof body.key === 'string' && body.key === body.payload.key, 'invalid_headless_request', 'Exact stable mutation key required');
          validateHeadlessTaskPayload(body.payload.operation, body.payload.payload);
          const command = { key: `headless-transport:${digest([work.id, body.runId, body.payload.source, body.payload.operation, body.key])}`, action: 'headless.task',
            payload: { executionId: work.id, runId: body.runId, ...body.payload } };
          requireValue(!Object.hasOwn(body.payload, 'executionId') && !Object.hasOwn(body.payload, 'runId'), 'invalid_headless_request', 'Worker cannot override execution scope');
          journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(`headless-task-intent:${command.key}`, JSON.stringify({ setupId: scope.id, commandKey: command.key }));
          journal.queue(command);
          try { await journal.flush(api); }
          catch (error) {
            const refused = journal.receipt(command.key);
            if (refused?.state === 'refused' && refused.applied === false) {
              res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(refused); return;
            }
            if (refused?.state === 'conflict' && refused.inspectionRequired === true) {
              res.writeHead(200, { 'Content-Type': 'application/json' }); endJson({ ...refused,
                message: 'Revision conflict requires inspection. This command did not apply; its original key and payload are retained.' }); return;
            }
            const definitive = ['stale_revision', 'headless_task_busy', 'headless_task_forbidden', 'headless_operation_forbidden', 'reference_conflict', 'task_blocked', 'execution_unsettled', 'acceptance_required'];
            if (refused?.state !== 'conflict' || !definitive.includes(refused.error)) throw error;
            // These transaction refusals prove no mutation committed. Retain the
            // command/error as a refusal, not an unresolved or applied operation.
            const retained = { ...refused, state: 'superseded', outcome: 'refused', applied: false, effectsUncertain: false, refusalKind: 'transactional_policy' };
            journal.db.prepare('UPDATE outbox SET state=?,data=? WHERE key=?').run('superseded', JSON.stringify(retained), command.key);
          }
          result = journal.receipt(command.key);
          if (result?.outcome === 'refused') result = { ...result, state: 'refused' };
          if (result?.state === 'recorded') journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(`headless-task-proof:${scope.id}:${result.receipt.id}`, JSON.stringify(result.receipt));
        } else if (path === '/work/headless-reference') {
          requireValue(!Object.hasOwn(body.payload, 'executionId') && !Object.hasOwn(body.payload, 'runId'), 'invalid_headless_request', 'No scope overrides permitted');
          result = await api('POST', '/v1/headless/read', { ...body.payload, operation: 'references', executionId: work.id, runId: body.runId });
        } else if (path === '/work/headless-artifacts') {
          requireValue(!scope.readiness || ['inventory', 'read', 'state'].includes(body.payload.operation), 'headless_probe_forbidden', 'Readiness cannot mutate real job artifacts or checkpoints');
          result = { ...headlessArtifactOperation(journal, scope, work, body.payload), ...(offline ? { authorisation: 'cached_uncertain_audit_only' } : {}) };
        } else if (path === '/work/headless-observation') result = recordHeadlessObservation(journal, scope, work, body.payload);
        else {
          requireValue(Object.keys(body.payload).length === 0, 'invalid_headless_request', 'Capability canary takes no overrides');
          const authority = await api('GET', `/v1/headless_setups/${worker.headlessSetupId}/authority`);
          requireValue(work.id === headlessProbeId(authority.setup), 'headless_probe_forbidden', 'Only readiness execution can run capability canaries');
          const key = `headless-capability:${digest([work.id, body.runId])}`;
          journal.queue({ key, action: 'headless.capability_probe', payload: { executionId: work.id, runId: body.runId } }); await journal.flush(api);
          const taskProof = journal.receipt(key);
          requireValue(taskProof?.state === 'recorded' && taskProof.receipt.capabilityProbe, 'headless_probe_failed', 'Backend task canary is not confirmed');
          const files = probeHeadlessArtifacts(journal, scope, work), task = taskProof.receipt.capabilityProbe;
          result = { task, files, digest: digest({ task: task.digest, files: files.digest }), businessCoverageVerified: false };
          journal.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(`headless-capability-proof:${work.id}:${body.runId}`, JSON.stringify(result));
        }
      }
      else if (path === '/work/delegate') {
        requireValue(api && (work.execution.allowDelegation || work.execution.headlessScheduled) && work.execution.state === 'accepted' && !work.execution.cancellationRequested &&
          !work.staged, 'delegation_not_authorised', 'Current execution needs an explicit delegation grant', 403);
        requireValue(Object.keys(body).every(key => ['executionId', 'runId', 'inputRevision', 'key', 'payload'].includes(key)) && body.payload &&
          typeof body.key === 'string' && body.key.trim() &&
          Object.keys(body.payload).every(key => ['taskId', 'id', 'title', 'instructions', 'targetAgentId', 'reviewPolicy', 'reviewGrantId'].includes(key)),
        'invalid_request', 'Unsupported delegation fields');
        const command = { key: `delegate:${worker.agentId}:${body.key}`, action: 'execution.delegate', payload: {
          ...body.payload, parentExecutionId: work.id, expectedRevision: work.execution.revision,
        } };
        journal.queue(command); await journal.flush(api); result = journal.receipt(command.key);
      }
      else if (path === '/work/review-child') {
        requireValue(api && work.execution.state === 'accepted' && !work.execution.cancellationRequested && body.payload,
          'review_not_authorised', 'Current parent execution required', 403);
        requireValue(Object.keys(body.payload).every(key => ['id', 'expectedRevision', 'candidate', 'decision', 'reason'].includes(key)) &&
          typeof body.key === 'string' && body.key, 'invalid_request', 'Exact candidate decision required');
        const command = { key: `agent-review:${worker.agentId}:${body.key}`, action: 'execution.agent_review',
          payload: { ...body.payload, reviewerExecutionId: work.id, reviewerRunId: work.execution.runId } };
        journal.queue(command); await journal.flush(api); result = journal.receipt(command.key);
      }
      else if (['/work/ask', '/work/submit', '/work/wait-children', '/work/delay'].includes(path)) {
        requireValue(['intent', 'observing', 'uncertain', 'native_finished'].includes(work.state) &&
          !work.execution.cancellationRequested && work.execution.state === 'accepted', 'execution_inactive', 'Current worker turn required');
        requireValue(Object.keys(body).every(key => ['executionId', 'runId', 'inputRevision', 'key', 'payload'].includes(key)) &&
          typeof body.key === 'string' && body.key.length > 0 && body.payload && typeof body.payload === 'object', 'invalid_request', 'Key and payload required');
        let kind = path === '/work/ask' ? 'question' : path === '/work/wait-children' ? 'children' : path === '/work/delay' ? 'delay' : 'result';
        requireValue(!work.execution.localOccurrence || work.execution.headlessScheduled || ['result', 'question'].includes(kind),
          'unsupported_operation', 'This offline occurrence has no backend execution for a wait or delay');
        if (kind === 'delay' || kind === 'children') requireValue(scheduledWaitAvailable(work.execution),
          'scheduled_wait_limit', 'Scheduled continuation budget is exhausted', 409);
        const allowed = kind === 'question' ? ['prompt', 'humanRequired'] : kind === 'children' ? ['childExecutionIds'] : kind === 'delay' ? ['until', 'reason'] : ['candidate', 'summary'];
        requireValue(Object.keys(body.payload).every(key => allowed.includes(key)) && (kind === 'delay' ?
          Number.isFinite(Date.parse(body.payload.until)) && typeof body.payload.reason === 'string' && body.payload.reason.trim() : kind === 'children' ?
          Array.isArray(body.payload.childExecutionIds) && body.payload.childExecutionIds.length > 0 && body.payload.childExecutionIds.length <= 64 &&
          body.payload.childExecutionIds.every(id => typeof id === 'string' && id.length > 0) : kind === 'question' ?
          typeof body.payload.prompt === 'string' && body.payload.prompt.trim() && body.payload.prompt.length <= 4000 &&
          (body.payload.humanRequired === undefined || typeof body.payload.humanRequired === 'boolean') :
          typeof body.payload.candidate === 'string' && body.payload.candidate.trim() && body.payload.candidate.length <= 512 &&
          typeof body.payload.summary === 'string' && body.payload.summary.trim() && body.payload.summary.length <= 16000),
        'invalid_request', 'Invalid worker outcome');
        if (work.execution.headlessScheduled && kind === 'delay') requireValue(Date.parse(body.payload.until) > Date.now() && body.payload.reason.length <= 2000,
          'invalid_delay', 'Future continuation time and bounded reason required');
        if (work.execution.headlessScheduled && kind === 'children') {
          const ids = body.payload.childExecutionIds;
          requireValue(new Set(ids).size === ids.length, 'invalid_child_wait', 'Child executions must be distinct');
          for (const id of ids) requireValue((await api('GET', `/v1/executions/${encodeURIComponent(id)}`)).parentExecutionId === work.id,
            'invalid_child_wait', 'Wait references unrelated execution');
        }
        if (kind === 'result' && work.execution.monitor) kind = 'monitor_result';
        const staged = { kind, key: body.key, payload: body.payload, runId: body.runId,
          ...(work.interaction ? { inputRevision: work.interaction.revision, anchorId: work.interaction.anchorId } : {}) };
        journal.transaction(() => {
          const current = journal.work(work.id);
          requireValue(current?.execution.runId === body.runId && current.execution.state === 'accepted' && !current.execution.cancellationRequested,
            'execution_inactive', 'Current worker turn required');
          requireValue(!current.staged || canonical(current.staged) === canonical(staged), 'operation_conflict', 'Worker outcome already recorded');
          journal.save({ ...current, staged });
        });
        result = { state: 'staged', nativeSettlementRequired: true, instruction: 'Finish this native turn without further work.' };
      } else throw new RelayError('not_found', 'Unknown worker route', 404);
      res.writeHead(200, { 'Content-Type': 'application/json' }); endJson(result);
    } catch (error) {
      errorCode = (secretRequest && !(error instanceof RelayError) ? undefined : error.code) ?? (failed ? 'stream_interrupted' : 'node_error');
      if (failed) span.recordException(error);
      if (res.destroyed || res.headersSent) { if (!res.destroyed) res.destroy(); return; }
      if (req.method === 'PUT' && !req.complete) res.setHeader('Connection', 'close');
      res.writeHead(error instanceof RelayError ? error.status : 500, { 'Content-Type': 'application/json' });
      endJson({ code: errorCode, message: error instanceof RelayError ? error.message : 'Node request failed' });
    } finally {
      const status = res.headersSent ? res.statusCode : undefined, durationMs = performance.now() - started;
      span.setAttributes({ 'http.response.status_code': status, 'http.response.body.size': responseBytes,
        'http.request.body.size': requestBytes, 'error.code': errorCode });
      if (failed || status >= 500 || (!status && errorCode)) span.setStatus({ code: 2 });
      recordHttpServerMetric({ method, route, status, errorCode, failed, durationMs, requestBytes, responseBytes });
      if (status >= 500) logTelemetry('error', 'node.request_failed', { route, method, status, error_code: errorCode, duration_ms: durationMs });
    }
  };
  const handle = (req, res) => {
    const started = performance.now();
    let url, urlError;
    try { url = new URL(req.url, 'http://node'); } catch (error) { urlError = error; }
    const method = req.method, route = normaliseNodeRoute(method, url?.pathname);
    return withSpan(httpSpanName(method, route, 'server'), { kind: SPAN_KIND.SERVER,
      parentContext: extractContext(req.headers), attributes: { 'http.request.method': method, 'http.route': route } },
      span => handleRequest(req, res, { started, url, urlError, method, route }, span));
  };
  const server = createServer(handle);
  server.on('checkContinue', handle);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  chmodSync(socketPath, 0o600);
  let closing;
  return { close: () => closing ??= new Promise(resolve => {
    server.close(() => { if (existsSync(socketPath)) unlinkSync(socketPath); resolve(); }); server.closeIdleConnections();
  }) };
}
