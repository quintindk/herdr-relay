import { matrixMediaId } from './matrix-media.mjs';
import { validateMatrixUsername } from './matrix-identity.mjs';
import { isHeadlessWorker } from './agent-lifecycle.mjs';
import { headlessProbeId, headlessRunAuthority } from './headless-setup-contract.mjs';
import { authoriseOperator } from './node-bootstrap.mjs';
import { RelayError, requireValue } from './protocol.mjs';

const sendRoute = '/v1/matrix/media/send';
const downloadRoute = /^\/v1\/matrix\/media\/([^/]+)$/;
export const isMatrixMediaRoute = (method, path) => method === 'POST' && path === sendRoute ||
  method === 'GET' && path !== sendRoute && downloadRoute.test(path);

const metadataFields = new Map(Object.entries({ agentId: 'agent-id', filename: 'filename', caption: 'caption', roomId: 'room-id',
  threadRootId: 'thread-root-id', durationMs: 'duration-ms', width: 'width', height: 'height', mimetype: 'mimetype' }));
const identityFields = new Map(Object.entries({ bindingId: 'binding-id', sessionId: 'session-id', bindingRevision: 'binding-revision',
  executionId: 'execution-id', runId: 'run-id' }));
const boundedId = (value, limit = 256) => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\s\p{Cc}]/u.test(value);
const agentIdRequired = value => requireValue(boundedId(value), 'invalid_request', 'An exact agent ID is required');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodePercent(value) {
  if (/%(?![0-9a-f]{2})/i.test(value)) throw Error();
  return value.replace(/(?:%[0-9a-f]{2})+/gi, bytes => utf8.decode(Buffer.from(bytes.replaceAll('%', ''), 'hex')));
}

function decodeTextHeader(value) {
  try {
    if (!value.startsWith('base64:')) return decodePercent(value);
    const encoded = value.slice(7);
    if (!/^[a-z0-9+/_-]*={0,2}$/i.test(encoded) || encoded.replace(/=+$/, '').length % 4 === 1) throw Error();
    return utf8.decode(Buffer.from(encoded, 'base64'));
  } catch { throw new RelayError('invalid_request', 'Invalid Matrix media header encoding', 400); }
}

function uploadMetadata(req, url) {
  // URLSearchParams tolerates malformed escapes and replaces invalid UTF-8.
  // Validate first, then let it interpret form separators and '+' as a space.
  try { decodePercent(url.search); }
  catch { throw new RelayError('invalid_query', 'Invalid Matrix media query encoding', 400); }
  const commit = url.searchParams.get('phase') === 'commit';
  requireValue([...url.searchParams.keys()].every(key => (key === 'phase' || !commit && metadataFields.has(key)) && url.searchParams.getAll(key).length === 1),
    'invalid_query', 'Unknown or repeated Matrix media parameter');
  const metadata = {};
  for (const [field, suffix] of [...metadataFields, ...identityFields]) {
    const header = req.headersDistinct[`x-relay-${suffix}`];
    requireValue(!header || header.length === 1 && !url.searchParams.has(field), 'invalid_request', 'Repeated Matrix media metadata');
    let value = url.searchParams.get(field) ?? header?.[0];
    if (value === undefined) continue;
    requireValue(!commit || field === 'agentId' || identityFields.has(field), 'invalid_request', 'Commit takes only caller identity headers');
    // Node decodes HTTP header bytes as Latin-1. Unicode must arrive encoded.
    requireValue(!header || !/[^\x20-\x7e]/.test(value), 'invalid_request', 'Matrix media headers must use printable ASCII');
    if (field === 'filename' || field === 'caption') {
      if (header) value = decodeTextHeader(value);
      requireValue(value.length <= (field === 'filename' ? 1024 : 10_000) && !value.includes('\0'),
        'invalid_request', 'Invalid Matrix media text metadata');
    } else if (field === 'width' || field === 'height') {
      // Dimensions are advisory. The gateway drops invalid values or uses the image header instead.
      if (!/^\d+$/.test(value)) continue;
      value = Number(value);
    } else if (field === 'durationMs' || field === 'bindingRevision') {
      requireValue(/^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0,
        'invalid_request', 'Invalid Matrix media numeric metadata');
      value = Number(value);
    } else if (field === 'mimetype') {
      requireValue(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(value) && value.length <= 128,
        'invalid_request', 'Invalid Matrix media MIME metadata');
    } else {
      requireValue(boundedId(value, field === 'agentId' ? 256 : 512) &&
        (field !== 'roomId' || value.startsWith('!')) && (field !== 'threadRootId' || value.startsWith('$')),
      'invalid_request', 'Invalid Matrix media routing metadata');
    }
    metadata[field] = value;
  }
  agentIdRequired(metadata.agentId);
  const contentType = req.headers['content-type']?.split(';', 1)[0].trim();
  if (commit) {
    requireValue(contentType === 'application/json', 'invalid_request', 'Commit requires a JSON body');
    return metadata;
  }
  requireValue(contentType && contentType.length <= 128 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(contentType),
    'invalid_request', 'A binary media Content-Type is required');
  return { ...metadata, mimetype: metadata.mimetype ?? contentType };
}

const checkGateway = gateway => {
  requireValue(gateway, 'matrix_not_configured', 'Matrix is not configured', 503);
  requireValue(gateway.mediaEnabled, 'matrix_media_disabled', 'Matrix media is disabled', 503);
};

export function readMatrixMedia({ actor, url, store, gateway }) {
  requireValue(actor.type === 'node', 'forbidden', 'A node credential is required', 403);
  requireValue(url.searchParams.size === 1 && url.searchParams.has('agentId'), 'invalid_query', 'Only an exact agent ID is required');
  const agentId = url.searchParams.get('agentId');
  agentIdRequired(agentId);
  const agent = store.get('agent', agentId, false);
  requireValue(agent?.nodeId === actor.id && !agent.deletedAt, 'forbidden', 'Agent is not enrolled on this node', 403);
  checkGateway(gateway);
  const id = downloadRoute.exec(url.pathname)[1];
  const staged = matrixMediaId.test(id) ? gateway.readStagedMedia({ id, nodeId: actor.id, agentId }) : null;
  requireValue(staged, 'not_found', 'Staged Matrix media was not found', 404);
  return staged;
}

function nodeMediaAuthorisation(store, actor, { agentId, bindingId, sessionId, bindingRevision, executionId, runId }) {
  const stale = () => { throw new RelayError('stale_binding', 'Receiving conversation changed', 409); };
  return () => {
    const agent = store.get('agent', agentId, false);
    requireValue(agent?.nodeId === actor.id && agent.remote === true && !agent.deletedAt && !agent.archivedAt,
      'forbidden', 'An enrolled remote agent is required', 403);
    try { validateMatrixUsername(agent.matrixUsername); }
    catch { throw new RelayError('forbidden', 'An enrolled remote agent is required', 403); }
    if (!isHeadlessWorker(agent)) {
      if (!bindingId || !sessionId || !bindingRevision || agent.bindingId !== bindingId || agent.conversationId !== sessionId ||
          agent.bindingRevision !== bindingRevision) stale();
      return;
    }
    const deny = () => new RelayError('forbidden', 'An active headless execution and grant are required', 403);
    if (!executionId || !runId) throw deny();
    let authority;
    try { authority = headlessRunAuthority(store, actor, { executionId, runId }); }
    catch (error) { if (error instanceof RelayError && error.status < 500) throw deny(); throw error; }
    const { execution, setup, agent: target } = authority;
    if (target.id !== agentId || setup.nodeId !== actor.id || setup.state !== 'ready' || execution.id === headlessProbeId(setup)) throw deny();
    if (!bindingId || !sessionId || setup.bindingId !== bindingId || setup.sessionId !== sessionId ||
        (agent.bindingId && agent.bindingId !== bindingId)) stale();
  };
}

export function createMatrixMediaSender() {
  let activeUploads = 0, activeCommits = 0;
  return async ({ req, res, actor, url, store, gateway, readJson, countBytes }) => {
    const metadata = uploadMetadata(req, url);
    const phase = url.searchParams.get('phase');
    requireValue(phase === null || phase === 'upload' || phase === 'commit', 'invalid_query', 'Unknown Matrix media phase');
    const agent = store.get('agent', metadata.agentId, false);
    requireValue(agent?.remote === true && !agent.deletedAt && !agent.archivedAt,
      'forbidden', 'An enrolled remote agent is required', 403);
    let assertCaller, receiverKey;
    if (actor.type === 'node') {
      requireValue(req.headersDistinct['x-relay-agent-id'], 'invalid_request', 'An exact node media caller is required');
      requireValue(phase !== null, 'matrix_media_phase_required', 'Node media requires upload and commit phases', 409);
      assertCaller = nodeMediaAuthorisation(store, actor, metadata);
      receiverKey = JSON.stringify([...identityFields.keys()].map(field => metadata[field] ?? null));
    } else {
      requireValue(phase === null, 'forbidden', 'A node credential is required for phased media', 403);
      store.ownerOnly(actor);
      assertCaller = () => authoriseOperator(store, actor, 'matrix.media.send', { id: agent.id }, { requireDestinationPolicy: true });
    }
    assertCaller();
    checkGateway(gateway);
    const controller = new AbortController();
    const onClose = () => controller.abort();
    const assertAuthorised = () => {
      assertCaller();
      if (res.destroyed) controller.abort();
      controller.signal.throwIfAborted();
    };
    if (phase === 'commit') {
      const body = await readJson(64 * 1024);
      requireValue(body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every(key => ['ticketId', 'caption', 'threadRootId'].includes(key)) &&
        typeof body.ticketId === 'string' && /^[a-f0-9-]{36}$/.test(body.ticketId) &&
        (body.caption === undefined || typeof body.caption === 'string' && body.caption.length <= 10_000 && !body.caption.includes('\0')) &&
        (body.threadRootId === undefined || boundedId(body.threadRootId, 512) && body.threadRootId.startsWith('$')),
      'invalid_request', 'Invalid Matrix media commit');
      requireValue(activeCommits < 4, 'resource_busy', 'Matrix media commits are busy; please try again', 503);
      res.once('close', onClose);
      activeCommits++;
      try {
        assertAuthorised();
        return await gateway.commitAgentMedia({ ...body, nodeId: actor.id, agentId: agent.id, receiverKey, assertAuthorised });
      } finally { activeCommits--; res.removeListener('close', onClose); }
    }
    const limit = gateway.maxOutboundBytes;
    const checkSize = bytes => requireValue(bytes <= limit, 'media_too_large', 'Matrix media exceeds the upload limit', 413);
    if (req.headers['content-length'] !== undefined) checkSize(Number(req.headers['content-length']));
    requireValue(activeUploads < 4, 'resource_busy', 'Matrix media uploads are busy; please try again', 503);
    res.once('close', onClose);
    activeUploads++;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        countBytes(size);
        checkSize(size);
        chunks.push(chunk);
      }
      const options = { ...metadata, buffer: Buffer.concat(chunks, size), signal: controller.signal, assertAuthorised };
      return phase === 'upload' ? await gateway.uploadAgentMedia({ ...options, nodeId: actor.id, receiverKey }) :
        await gateway.sendAgentMedia(options);
    } finally { res.removeListener('close', onClose); activeUploads--; }
  };
}
