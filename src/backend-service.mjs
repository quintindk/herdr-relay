import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { BackendStore, backendProtocol } from './backend-store.mjs';
import { RelayError, requireValue } from './protocol.mjs';
import { interactiveAuthority } from './interactive-contract.mjs';
import { headlessAuthority, headlessProbeId, headlessRunAuthority } from './headless-setup-contract.mjs';
import { headlessExecutionScope, headlessReferenceLookup } from './headless-tasks.mjs';
import { bootstrapNode, authoriseOperator } from './node-bootstrap.mjs';
import { messageParticipant, queryMessages } from './agent-messages.mjs';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { releaseVersion, compatibility } from './release-info.mjs';
import { resolveTaskIdentity } from './task-identity.mjs';
import { issueGrantApprovalSession, nodeGrantPolicy } from './grants.mjs';
import { interactiveRepairPreview } from './interactive-repair.mjs';
import { agentDeletionPreview, archiveStaleAgents } from './agent-lifecycle.mjs';
import { runResultDeliveryView, runResultDeliveryViews } from './run-result-notifications.mjs';
import { authoriseAttachmentRead, authoriseBlobUpload, validateAttachmentSize } from './task-attachments.mjs';
import { decodeAttachmentReceiptKey, pipeAttachmentDownload } from './attachment-transport.mjs';
import { NodeStreamHub, NODE_STREAM_BODY_LIMIT, validateNodeStreamBatch } from './node-stream.mjs';
import { createMatrixMediaSender, isMatrixMediaRoute, readMatrixMedia } from './matrix-media-api.mjs';
import { startWebConsole } from './web-server.mjs';
import { isClosedMemoryTask, MemoryStore } from './memory-store.mjs';
import { handleMemoryRequest, memoryRoute } from './memory-api.mjs';
import { loadSecretsConfig } from './secrets-config.mjs';
import { createSecretsProvider } from './secrets-provider.mjs';
import { SecretsAudit } from './secrets-audit.mjs';
import { handleSecretsRequest } from './secrets-api.mjs';
import { resolveNamePool } from './simpsons-names.mjs';
import { extractContext, httpSpanName, initTelemetry, logTelemetry, normaliseBackendRoute, recordHttpServerMetric, SPAN_KIND,
  telemetryEnabled, withSpan, withSpanSync } from './telemetry.mjs';

const equal = (a, b) => {
  const x = Buffer.from(a ?? ''), y = Buffer.from(b ?? '');
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};

export async function startBackend({ database, userId = 'owner', port = 0, webPort = null, webAllowedHosts, ingressKeys = [], maintenanceFile, blobDirectory,
  ageOutIntervalMs = 5 * 60 * 1000, matrixConfig, mediaStagingMaxTotalBytes, memoryDatabase, memorySweepIntervalMs = 5 * 60_000, secretsProvider, secretsAudit }) {
  const stateDir = database === ':memory:' ? null : dirname(resolve(database));
  const defaultMatrix = stateDir ? join(stateDir, 'matrix.json') : null;
  const matrixInput = matrixConfig ?? (defaultMatrix && existsSync(defaultMatrix) ? defaultMatrix : null);
  const matrix = matrixInput !== null && matrixInput !== false ? (await import('./matrix-config.mjs')).loadMatrixConfig(matrixInput) : null;
  const secretsConfig = !secretsProvider && stateDir ? loadSecretsConfig(stateDir) : null;
  const secretsBroker = secretsProvider ?? (secretsConfig?.enabled ? createSecretsProvider(secretsConfig) : null);
  const collect = telemetryEnabled();
  if (collect) await initTelemetry({ serviceName: 'herdr-relay-backend', serviceVersion: releaseVersion });
  const store = new BackendStore(database, { userId, blobDirectory });
  const streamHub = new NodeStreamHub();
  const sendMatrixMedia = createMatrixMediaSender();
  let matrixGateway, webConsole, memoryStore, unsubscribeMemory;
  const handleRequest = async (req, res, { started, url, urlError, method, route }, span) => {
    let requestBytes = 0, responseBytes = 0, commandAction, errorCode, failed = false;
    const matrixMediaRoute = isMatrixMediaRoute(req.method, url?.pathname);
    const matrixMediaUpload = matrixMediaRoute && req.method === 'POST';
    const endJson = value => {
      const payload = JSON.stringify(value);
      if (collect && payload !== undefined) responseBytes = Buffer.byteLength(payload);
      res.end(payload);
    };
    const readJson = limit => withSpan('http.body_read', {}, async bodySpan => {
      const chunks = [];
      try {
        requireValue(Number(req.headers['content-length']) <= limit || req.headers['content-length'] === undefined,
          'request_too_large', 'Request exceeds limit', 413);
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          requestBytes += chunk.length;
          requireValue(requestBytes <= limit, 'request_too_large', 'Request exceeds limit', 413);
          chunks.push(chunk);
        }
        try { return JSON.parse(Buffer.concat(chunks).toString()); }
        catch { throw new RelayError('invalid_json', 'JSON body required', 400); }
      } finally { bodySpan.setAttribute('request_bytes', requestBytes); }
    });
    try {
      if (urlError) throw urlError;
      const blobUpload = req.method === 'PUT' && /^\/v1\/blobs\/[^/]+$/.test(url.pathname);
      req.setTimeout(blobUpload || matrixMediaUpload ? 30000 : 15000);
      const actor = withSpanSync('auth.authenticate', {}, () => {
        if (ingressKeys.length) requireValue(ingressKeys.some(key => equal(req.headers['x-api-key'], key)),
          'unauthorised', 'Valid ingress key required', 401);
        return store.authenticate(req.headers.authorization?.replace(/^Bearer /, '') ?? '');
      });
      if (actor.scope?.kind === 'grant_approval') requireValue(req.method === 'GET' && url.pathname === '/v1/info' || req.method === 'POST' && url.pathname === '/v1/commands',
        'forbidden', 'This legacy session only manages grants', 403);
      let streamNodeId;
      if ((req.method === 'GET' || req.method === 'POST') && /^\/v1\/nodes\/[^/]+\/stream$/.test(url.pathname)) {
        try { streamNodeId = decodeURIComponent(url.pathname.split('/')[3]); }
        catch { throw new RelayError('invalid_request', 'Invalid node path', 400); }
        requireValue(actor.type === 'node' && actor.id === streamNodeId, 'forbidden', 'Node stream requires its own node credential', 403);
      }
      const maintenance = Boolean(maintenanceFile && existsSync(maintenanceFile));
      requireValue(req.method === 'GET' || req.method === 'POST' && url.pathname === '/v1/interactive-repair-preview' || !maintenance,
        'maintenance', 'Backend upgrade maintenance is active. Retry the same immutable operation after it completes', 503);
      requireValue(req.url?.startsWith('/') && !req.url.startsWith('//'), 'invalid_request', 'Relative API path required');
      // Browser-originated writes are not part of this API. Harnesses use the
      // local credential connector; cross-site pages cannot borrow that context.
      requireValue(!req.headers.origin, 'origin_not_allowed', 'Browser Origin requests are not supported by the native API', 403);
      let result;
      if (req.method === 'GET' && url.pathname === '/v1/info') result = { protocol: backendProtocol, instanceId: store.instance, userId: store.owner,
        version: releaseVersion, compatibility, maintenance,
        features: { activeProviderConnections: true, ownerInboxMessages: true, agentDeletion: true, agentPresenceAging: true, humanScheduleManagement: true, boundedCollaboration: true, interactiveRecovery: true, interactiveCapacity: true, interactiveGrantMatching: true, agentRename: true, agentWorkspaceRelocation: true, taskRevisionHandback: true, runResultNotifications: true, administrativeHandback: true, headlessContractRevisions: true, interactiveExistingTaskDispatch: true, scheduledHeadlessAdmission: true, nodeMachineAdvertisement: true, interactiveProvisioning: true, grantsManagement: true, scopedNodeBootstrap: true, agentMessages: true, agentMessageReplies: true, headlessSetup: true, headlessCapabilities: true, headlessToolPermissions: true, nodeHeadlessGrants: true, taskIdentity: true, taskAttachments: true, nodeEventStream: true, operationalMemory: true, secretsBroker: Boolean(secretsBroker), matrixGateway: Boolean(matrixGateway), matrixMedia: Boolean(matrixGateway && matrixGateway.mediaEnabled !== false) } };
      else if (matrixMediaRoute) {
        const scope = { req, actor, url, store, gateway: matrixGateway };
        if (req.method === 'GET') {
          const { buffer, mime } = readMatrixMedia(scope);
          responseBytes = buffer.length;
          res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buffer.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.end(buffer);
          return;
        }
        result = await sendMatrixMedia({ ...scope, res, readJson, countBytes: bytes => { requestBytes = bytes; } });
      }
      else if (url.pathname.startsWith('/v1/secrets')) result = await handleSecretsRequest({ store, secretsBroker, secretsAudit, actor, url, method: req.method, readJson });
      else if (memoryRoute.test(url.pathname)) result = await handleMemoryRequest({ store, memoryStore, actor, url, method: req.method, readJson });
      else if (req.method === 'GET' && url.pathname === '/v1/identity') result = { type: actor.type, id: actor.id,
        credentialId: actor.credentialId, scope: actor.scope ?? null, instanceId: store.instance };
      else if (req.method === 'GET' && url.pathname === '/v1/name-pool') {
        requireValue(actor.type === 'node' || actor.type === 'user', 'forbidden', 'Node or user credential required', 403);
        requireValue(url.searchParams.size === 0, 'invalid_query', 'Name pool takes no query parameters');
        const { pool, configured, warning, excludedCount } = resolveNamePool(store, stateDir);
        result = { pool, configured, warning, excludedCount };
      }
      else if (streamNodeId !== undefined) {
        requireValue(!url.search, 'invalid_query', 'Node stream takes no query parameters');
        if (req.method === 'GET') {
          streamHub.attachNodeStream(streamNodeId, req, res);
          return;
        }
        const body = await readJson(NODE_STREAM_BODY_LIMIT);
        validateNodeStreamBatch(body);
        const agent = store.get('agent', body.agentId, false, false);
        requireValue(agent?.nodeId === streamNodeId && !agent.deletedAt, 'forbidden', 'Agent is not enrolled on this node', 403);
        requireValue(agent.remote === true, 'remote_disabled', 'Agent remote streaming is disabled', 403);
        result = streamHub.ingestOutbound(streamNodeId, body);
      }
      else if (req.method === 'GET' && /^\/v1\/agents\/[^/]+\/delete-preview$/.test(url.pathname)) {
        const id = decodeURIComponent(url.pathname.split('/')[3]);
        store.ownerOnly(actor); authoriseOperator(store, actor, 'agent.delete', { id });
        result = { ...agentDeletionPreview(store, store.get('agent', id, true, true)), instanceId: store.instance };
      }
      else if (req.method === 'GET' && /^\/v1\/command-receipts\/[^/]+$/.test(url.pathname)) {
        requireValue(url.searchParams.size === 1 && url.searchParams.has('executionId'), 'invalid_query', 'Exact owning execution required');
        result = store.commandReceipt(actor, decodeURIComponent(url.pathname.split('/')[3]), url.searchParams.get('executionId'));
      }
      else if (req.method === 'GET' && /^\/v1\/task-attachment-receipts\/[^/]+$/.test(url.pathname)) {
        requireValue(url.searchParams.size === 0, 'invalid_query', 'Attachment receipt lookup takes no query parameters');
        result = store.attachmentReceiptState(actor, decodeAttachmentReceiptKey(url.pathname.split('/')[3]));
      }
      else if (req.method === 'GET' && /^\/v1\/nodes\/[^/]+\/provisioning-policy$/.test(url.pathname)) result = nodeGrantPolicy(store, decodeURIComponent(url.pathname.split('/')[3]));
      else if (req.method === 'GET' && /^\/v1\/provision_requests\/[^/]+\/authority$/.test(url.pathname)) {
        requireValue([...url.searchParams.keys()].every(key => key === 'driverProtocol') && url.searchParams.getAll('driverProtocol').length <= 1 &&
          (!url.searchParams.has('driverProtocol') || url.searchParams.get('driverProtocol') === '1'), 'invalid_query', 'Supported provisioning driver protocol required');
        result = interactiveAuthority(store, actor, decodeURIComponent(url.pathname.split('/')[3]), { driverProtocol: Number(url.searchParams.get('driverProtocol') ?? 0) });
      }
      else if (req.method === 'GET' && /^\/v1\/headless_setups\/[^/]+\/authority$/.test(url.pathname)) {
        result = headlessAuthority(store, actor, decodeURIComponent(url.pathname.split('/')[3]));
        if (actor.type === 'node' && result.setup.nodeId === actor.id) {
          const agent = store.get('agent', result.setup.agentId, false);
          result.secretsPolicy = agent?.headlessSetupId === result.setup.id && agent.nodeId === actor.id ? agent.secretsPolicy ?? null : null;
        }
      }
      else if (req.method === 'GET' && url.pathname === '/v1/snapshot') result = store.snapshot(actor);
      else if (req.method === 'GET' && url.pathname === '/v1/task-identity') {
        requireValue([...url.searchParams.keys()].every(key => ['value', 'reference', 'scope'].includes(key)) &&
          [...url.searchParams.keys()].every(key => url.searchParams.getAll(key).length === 1), 'invalid_task_lookup', 'Unsupported or repeated task identity lookup fields');
        result = resolveTaskIdentity(store, Object.fromEntries(url.searchParams));
      }
      else if (req.method === 'GET' && /^\/v1\/messages(?:\/[^/]+)?$/.test(url.pathname)) {
        requireValue([...url.searchParams.keys()].every(k => ['agentId', 'direction', 'limit', 'cursor'].includes(k)), 'invalid_query', 'Unsupported message filter');
        const id = url.pathname.split('/')[3];
        requireValue(!id || url.searchParams.size === 0, 'invalid_query', 'Exact message inspection takes no collection filters');
        result = id ? messageParticipant(store, actor, store.get('message', decodeURIComponent(id))) : queryMessages(store, actor, {
          agentId: url.searchParams.get('agentId'), direction: url.searchParams.get('direction') ?? undefined,
          cursor: url.searchParams.get('cursor') ?? undefined, limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
        });
      }
      else if (req.method === 'GET' && /^\/v1\/owner_messages(?:\/[^/]+)?$/.test(url.pathname)) {
        store.ownerOnly(actor);
        const id = url.pathname.split('/')[3];
        requireValue([...url.searchParams.keys()].every(key => ['cursor', 'limit', 'status'].includes(key)) && (!id || url.searchParams.size === 0),
          'invalid_query', 'Only owner message pagination or exact message inspection is supported');
        result = id ? store.get('owner_message', decodeURIComponent(id)) : store.query('owner_message', {
          cursor: url.searchParams.get('cursor') ?? undefined, status: url.searchParams.get('status') ?? undefined,
          limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined });
      }
      else if (req.method === 'GET' && url.pathname === '/v1/activity') result = store.activity({
        actor, from: url.searchParams.get('from'), to: url.searchParams.get('to'), taskId: url.searchParams.get('taskId') ?? undefined,
        cursor: url.searchParams.get('cursor') ?? undefined, limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
      });
      else if (req.method === 'GET' && url.pathname === '/v1/references') {
        const reference = { namespace: url.searchParams.get('namespace'), externalId: url.searchParams.get('externalId') };
        result = store.get('reference', store.referenceIdentity(reference), false);
      }
      else if (req.method === 'GET' && url.pathname === '/v1/events') result = store.events({ actor, cursor: url.searchParams.get('cursor') ?? undefined,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined });
      else if (blobUpload) {
        authoriseBlobUpload(store, actor);
        requireValue(url.searchParams.size === 0, 'invalid_query', 'Blob upload takes no query parameters');
        const length = req.headers['content-length'];
        requireValue(length === undefined || /^\d+$/.test(length), 'invalid_attachment', 'Content-Length must be a non-negative integer');
        const expectedSize = length === undefined ? undefined : validateAttachmentSize(Number(length));
        result = await withSpan('blob.put', {}, async blobSpan => {
          try {
            return await store.blobs.putStream(url.pathname.split('/')[3], req, { expectedSize,
              ...(collect && { onChunk: size => { requestBytes += size; } }) });
          } finally { blobSpan.setAttribute('request_bytes', requestBytes); }
        });
      }
      else if (req.method === 'GET' && /^\/v1\/tasks\/[^/]+\/attachments\/[^/]+\/content$/.test(url.pathname)) {
        authoriseAttachmentRead(store, actor);
        requireValue(url.searchParams.size === 0, 'invalid_query', 'Attachment content takes no query parameters');
        const [, , , taskId, , id] = url.pathname.split('/');
        const attachment = store.get('task_attachment', decodeURIComponent(id));
        requireValue(attachment.taskId === decodeURIComponent(taskId), 'not_found', 'Unknown task attachment', 404);
        requireValue(attachment.state === 'active', 'attachment_detached', 'Attachment was detached and its content is no longer available', 410);
        await withSpan('blob.read', {}, async blobSpan => {
          const { stream, size } = store.blobs.openReadStream(attachment.sha256);
          if (size !== attachment.size) {
            stream.destroy();
            throw new RelayError('blob_size_mismatch', 'Blob size does not match the attachment size', 500);
          }
          const filename = attachment.name.replace(/[^\x20-\x7e]|["\\]/g, '_');
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size),
            'X-Content-SHA256': attachment.sha256, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="${filename}"` });
          try { await pipeAttachmentDownload(stream, res, collect ? bytes => { responseBytes += bytes; } : undefined); }
          catch (error) { failed = true; throw error; }
          finally { blobSpan.setAttribute('response_bytes', responseBytes); }
        });
        return;
      }
      else if (req.method === 'GET' && /^\/v1\/(task|task_attachment|task_reference_grant|review_grant|grant_request|grant_decision|execution|question|agent|node|comment|schedule|occurrence|notification|monitor_result|artifact|provision_grant|provision_request|headless_grant|headless_setup)s(?:\/[^/]+)?$/.test(url.pathname)) {
        const [, plural, id] = url.pathname.split('/').slice(1);
        const kind = plural.slice(0, -1);
        if (kind === 'task_attachment') {
          authoriseAttachmentRead(store, actor);
          if (id) requireValue(url.searchParams.size === 0, 'invalid_query', 'Exact attachment inspection takes no collection filters');
          else requireValue([...url.searchParams.keys()].every(key => url.searchParams.getAll(key).length === 1),
            'invalid_query', 'Attachment collection filters cannot be repeated');
        }
        requireValue([...url.searchParams.keys()].every(key => ['cursor', 'taskId', 'status', 'limit', ...(kind === 'agent' ? ['includeArchived'] : [])].includes(key)),
          'invalid_query', 'Unsupported collection filters');
        result = id ? store.get(kind, decodeURIComponent(id), true, true) : store.query(kind, {
          cursor: url.searchParams.get('cursor') ?? undefined, taskId: url.searchParams.get('taskId') ?? undefined,
          status: url.searchParams.get('status') ?? undefined, limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
          ...(kind === 'agent' && url.searchParams.has('includeArchived') ? { includeArchived: ['true', '1'].includes(url.searchParams.get('includeArchived')) } : {}),
        });
        if (['occurrence', 'notification'].includes(kind)) result = id ? runResultDeliveryView(store, result)
          : { ...result, items: runResultDeliveryViews(store, result.items) };
      } else if (req.method === 'POST' && ['/v1/commands', '/v1/interactive-repair-preview', '/v1/grants/ui-session', '/v1/node-credentials', '/v1/node-credentials/rotate', '/v1/node-bootstrap', '/v1/headless/read', '/v1/run-result-messages/take'].includes(url.pathname)) {
        const body = await readJson(128 * 1024);
        if (url.pathname === '/v1/interactive-repair-preview') result = interactiveRepairPreview(store, actor, body);
        else if (url.pathname === '/v1/run-result-messages/take') {
          requireValue(body && Object.keys(body).length === 1 && Object.hasOwn(body, 'consumerId'), 'invalid_request', 'Only the current ephemeral consumer is supported');
          result = store.runResultMessages.take(store, actor, body);
        }
        else if (url.pathname === '/v1/grants/ui-session') result = issueGrantApprovalSession(store, actor, body);
        else if (url.pathname === '/v1/headless/read') {
          requireValue(body && ['access', 'references', 'permissions'].includes(body.operation), 'invalid_headless_request', 'Exact headless read operation required');
          const { operation, ...payload } = body;
          if (operation === 'permissions') {
            requireValue(Object.keys(payload).every(key => ['executionId', 'runId'].includes(key)), 'invalid_headless_request', 'No connector scope overrides permitted');
            const { setup, grant, execution, agent } = headlessRunAuthority(store, actor, payload);
            result = { id: setup.id, sessionId: setup.sessionId, model: grant.model, permissions: grant.permissions, directory: grant.directory,
              contract: grant.contract, capabilities: grant.capabilities ?? null, readiness: execution.id === headlessProbeId(setup),
              secretsPolicy: agent.secretsPolicy ?? null };
          } else if (operation === 'references') result = headlessReferenceLookup(store, actor, payload);
          else {
            requireValue(Object.keys(payload).every(k => ['executionId', 'runId'].includes(k)), 'invalid_headless_request', 'Scope lookup takes no overrides');
            const scope = headlessExecutionScope(store, actor, payload);
            result = { id: scope.setup.id, directory: scope.setup.directory, profile: scope.profile, readiness: scope.execution.id === headlessProbeId(scope.setup) };
          }
        }
        else if (url.pathname === '/v1/node-bootstrap') result = bootstrapNode(store, actor, body);
        else if (url.pathname.startsWith('/v1/node-credentials')) {
          requireValue(body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every(key => ['nodeId', 'key'].includes(key)),
            'invalid_request', 'Only nodeId and issuance key are supported');
          result = url.pathname.endsWith('/rotate') ? store.rotateCredential(actor, body.nodeId, body.key) : store.enrolCredential(actor, body.nodeId, body.key);
        }
        else {
          requireValue(body && Object.keys(body).every(key => ['key', 'action', 'payload'].includes(key)), 'invalid_request', 'Unsupported command fields');
          if (typeof body.action === 'string') {
            commandAction = body.action;
            span.setAttribute('relay.command_action', commandAction);
          }
          result = store.command(actor, body);
        }
      } else throw new RelayError('not_found', 'Unknown backend route', 404);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      endJson(result);
    } catch (error) {
      errorCode = error.code ?? (failed ? 'stream_interrupted' : 'internal_error');
      if (failed) span.recordException(error);
      if (res.destroyed || res.headersSent) return;
      res.writeHead(error instanceof RelayError ? error.status : 500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        ...(!req.complete && (req.method === 'PUT' || matrixMediaUpload || error.status === 413) ? { Connection: 'close' } : {}) });
      endJson({ code: errorCode, message: error instanceof RelayError ? error.message : 'Backend request failed' });
    } finally {
      const status = res.headersSent ? res.statusCode : undefined, durationMs = performance.now() - started;
      span.setAttributes({ 'http.response.status_code': status, 'http.response.body.size': responseBytes,
        'http.request.body.size': requestBytes, 'error.code': errorCode });
      if (failed || status >= 500 || (!status && errorCode)) span.setStatus({ code: 2 });
      recordHttpServerMetric({ method, route, commandAction, status, errorCode, failed,
        durationMs, requestBytes, responseBytes });
      if (status >= 500) logTelemetry('error', 'backend.request_failed', { route, method, status, error_code: errorCode, duration_ms: durationMs });
    }
  };
  // A 4,000-character UTF-8 caption can use 36,000 ASCII bytes when percent-encoded.
  const server = createServer(matrix?.enabled && matrix.media?.enabled ? { maxHeaderSize: 64 * 1024 } : {}, (req, res) => {
    const started = performance.now();
    let url, urlError;
    try { url = new URL(req.url, 'http://relay'); } catch (error) { urlError = error; }
    const method = req.method, route = normaliseBackendRoute(method, url?.pathname);
    return withSpan(httpSpanName(method, route, 'server'), { kind: SPAN_KIND.SERVER,
      parentContext: extractContext(req.headers), attributes: { 'http.request.method': method, 'http.route': route } },
      span => handleRequest(req, res, { started, url, urlError, method, route }, span));
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 10000;
  const closeApi = () => new Promise(resolve => {
    // Don't let a partial request or stalled client keep shutdown open.
    const deadline = setTimeout(() => server.closeAllConnections(), 1000).unref();
    server.close(() => { clearTimeout(deadline); resolve(); });
    server.closeIdleConnections();
  });
  const closeStores = () => {
    unsubscribeMemory?.();
    try { secretsAudit?.close(); } finally { try { memoryStore?.close(); } finally { store.close(); } }
  };
  const pruneMemory = action => {
    try { action(); }
    catch { logTelemetry('error', 'backend.memory_prune_failed'); }
  };
  try {
    if (secretsBroker) secretsAudit ??= new SecretsAudit({ stateDir });
    memoryStore = new MemoryStore({ stateDir, database: memoryDatabase });
    unsubscribeMemory = store.addEventListener(event => {
      if (event.type.startsWith('task.') && isClosedMemoryTask(event.data)) pruneMemory(() => memoryStore.pruneTask(event.data.id));
    });
    if (matrix?.enabled) {
      const { startMatrixGateway } = await import('./matrix-gateway.mjs');
      matrixGateway = await startMatrixGateway({ config: matrix, store, streamHub,
        stateFile: stateDir ? join(stateDir, 'matrix-state.json') : undefined,
        mediaDirectory: stateDir ? join(stateDir, 'matrix-media') : undefined, mediaStagingMaxTotalBytes });
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    if (webPort != null && webPort !== false) webConsole = await startWebConsole({ port: webPort, webAllowedHosts, store, streamHub, maintenanceFile,
      memoryStore, secretsProvider: secretsBroker, secretsAudit, matrixGateway: Boolean(matrixGateway) });
  } catch (error) {
    streamHub.close();
    try { await Promise.allSettled([matrixGateway?.close(), webConsole?.close(), server.listening && closeApi()]); }
    finally { closeStores(); }
    throw error;
  }
  const ageOutTimer = ageOutIntervalMs > 0 ? setInterval(() => {
    try {
      if (!maintenanceFile || !existsSync(maintenanceFile)) archiveStaleAgents(store, { type: 'user', id: store.owner });
    } catch (error) {
      logTelemetry('error', 'backend.age_out_failed', { error });
      console.error(JSON.stringify({ code: 'agent_age_out_failed' }));
    }
  }, ageOutIntervalMs).unref() : null;
  const memorySweepTimer = memorySweepIntervalMs > 0 ? setInterval(() => {
    if (maintenanceFile && existsSync(maintenanceFile)) return;
    pruneMemory(() => memoryStore.pruneExpired());
    pruneMemory(() => memoryStore.pruneClosedTasks(store.all('task').filter(isClosedMemoryTask).map(task => task.id)));
  }, memorySweepIntervalMs).unref() : null;
  let closing;
  return { store, memoryStore, secretsBroker, secretsAudit, streamHub, matrixGateway, webConsole, webOrigin: webConsole?.origin ?? null,
    origin: `http://127.0.0.1:${server.address().port}`, close: () => closing ??= (async () => {
    clearInterval(ageOutTimer);
    clearInterval(memorySweepTimer);
    streamHub.close();
    const httpClosed = Promise.all([closeApi(), webConsole?.close()]);
    try { await matrixGateway?.close(); } finally { try { await httpClosed; } finally { closeStores(); } }
  })() };
}
