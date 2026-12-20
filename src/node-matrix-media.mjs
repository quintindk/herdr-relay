import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync,
  rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackendRequest } from './backend-client.mjs';
import { detectMediaMime, sanitizeMediaFilename } from './matrix-media.mjs';
import { digest, RelayError, requireValue } from './protocol.mjs';
import { hasActiveNoticeForBinding } from './node-journal.mjs';
import { isHeadlessProbe } from './headless-setup-contract.mjs';

export const matrixMediaMaxBytes = 25 * 1024 * 1024;
export const matrixMediaInlineLimitBytes = 20 * 1024 * 1024;
const chunkBytes = 64 * 1024;
const readyFile = /^[a-z0-9_-]{1,128}-.+$/is;
const tempFile = /^\.stage-[a-f0-9-]{36}$/;
const agentDirectory = /^[a-f0-9]{64}$/;
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const fdPath = fd => `/proc/self/fd/${fd}`;
const beneath = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const forbidden = () => new RelayError('forbidden', 'Media path must be a regular file inside an allowed directory, without symlinks', 403);
const checkSize = (size, maxBytes) => requireValue(size <= maxBytes, 'media_too_large', 'Matrix media exceeds the size limit', 413);
const checkNotEmpty = size => requireValue(size > 0, 'invalid_request', 'Matrix media file is empty');

export function activeHeadlessEffectRun(journal, { agentId, bindingId, sessionId, headlessSetupId }, operation) {
  const work = journal.openWorkForAgent(agentId).filter(w => w.bindingId === bindingId && w.nativeConversationId === sessionId);
  requireValue(!work.some(w => isHeadlessProbe(w.id, headlessSetupId)), 'headless_probe_forbidden', `Readiness cannot ${operation}`, 403);
  const active = work.filter(w => w.execution.state === 'accepted' && !w.execution.cancellationRequested && !w.staged && w.invocation &&
    ['intent', 'observing', 'uncertain'].includes(w.state));
  requireValue(active.length === 1 && !hasActiveNoticeForBinding(journal, bindingId),
    'headless_notice_forbidden', `Headless notices cannot ${operation}`, 403);
  return active[0];
}

// Anchor each open to the previous directory descriptor. Checking realpath and
// reopening by pathname would let a concurrent directory swap escape the root.
function openDirectory(path, { create = false } = {}) {
  let fd = openSync(sep, dirFlags);
  try {
    for (const segment of path.split(sep).filter(Boolean)) {
      const current = join(fdPath(fd), segment);
      if (create) try { mkdirSync(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const next = openSync(current, dirFlags);
      closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

export function readContainedMediaFile(inputPath, { workspaceDir, extraRoots = ['/tmp/opencode'], maxBytes = matrixMediaMaxBytes }) {
  if (typeof inputPath !== 'string' || !inputPath || inputPath.includes('\0') || inputPath.split(sep).includes('..') ||
      (!isAbsolute(inputPath) && !workspaceDir)) throw forbidden();
  const path = resolve(workspaceDir ?? sep, inputPath);
  if (![workspaceDir, ...extraRoots].some(root => root && isAbsolute(root) && beneath(path, resolve(root)))) throw forbidden();
  // Refuse symlinks even in path components that normalisation would hide.
  const unnormalised = isAbsolute(inputPath) ? inputPath : `${workspaceDir}${sep}${inputPath}`;
  const parentPath = unnormalised.slice(0, unnormalised.lastIndexOf(sep)) || sep;
  const leaf = unnormalised.slice(unnormalised.lastIndexOf(sep) + 1);
  if (!leaf || leaf === '.') throw forbidden();
  let parent, fd;
  try {
    parent = openDirectory(parentPath);
    fd = openSync(join(fdPath(parent), leaf), fileFlags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw forbidden();
    checkSize(stat.size, maxBytes);
    const chunks = [];
    let size = 0;
    while (size <= maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(chunkBytes, maxBytes + 1 - size));
      const bytes = readSync(fd, chunk, 0, chunk.length, null);
      if (!bytes) break;
      size += bytes;
      checkSize(size, maxBytes);
      chunks.push(chunk.subarray(0, bytes));
    }
    checkNotEmpty(size);
    return Buffer.concat(chunks, size);
  } catch (error) { if (error instanceof RelayError) throw error; throw forbidden(); }
  finally {
    if (fd !== undefined) closeSync(fd);
    if (parent !== undefined) closeSync(parent);
  }
}

export async function readBoundedMedia(value, maxBytes = matrixMediaMaxBytes, signal, { allowErrorResponse = false, allowEmpty = false } = {}) {
  signal?.throwIfAborted();
  if (value instanceof Response) {
    try {
      requireValue(allowErrorResponse || value.ok, 'matrix_media_failed', 'Media download failed', value.status);
      checkSize(Number(value.headers.get('content-length')), maxBytes);
    } catch (error) { void value.body?.cancel().catch(() => {}); throw error; }
    return readBoundedStream(value.body, maxBytes, signal, { allowEmpty });
  }
  if (value instanceof ReadableStream) return readBoundedStream(value, maxBytes, signal, { allowEmpty });
  const bytes = value instanceof Uint8Array || value instanceof ArrayBuffer ? value : value?.data ?? value?.bytes;
  if (bytes instanceof Response || bytes instanceof ReadableStream) return readBoundedMedia(bytes, maxBytes, signal, { allowErrorResponse, allowEmpty });
  requireValue(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer, 'invalid_backend_response', 'Media bytes are unavailable', 502);
  checkSize(bytes.byteLength, maxBytes);
  if (!allowEmpty) checkNotEmpty(bytes.byteLength);
  return Buffer.from(bytes);
}

export async function readBoundedStream(body, maxBytes, signal, { allowEmpty = false } = {}) {
  requireValue(body, 'invalid_backend_response', 'Matrix media response was empty', 502);
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  let done = false;
  try {
    signal?.throwIfAborted();
    const chunks = [];
    let size = 0;
    for (;;) {
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) { done = true; break; }
      size += next.value.byteLength;
      checkSize(size, maxBytes);
      chunks.push(next.value);
    }
    if (!allowEmpty) checkNotEmpty(size);
    return Buffer.concat(chunks, size);
  } finally {
    if (!done) cancel();
    reader.releaseLock();
    signal?.removeEventListener('abort', cancel);
  }
}

function privateDirectory(path, open = () => openSync(path, dirFlags)) {
  const fd = open();
  try {
    if (process.getuid && fstatSync(fd).uid !== process.getuid()) throw forbidden();
    fchmodSync(fd, 0o700);
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

export class NodeMatrixMediaStaging {
  #timer;
  #closed = false;
  #storedBytes = 0;
  #reservedBytes = 0;
  #ownedFiles = new Set();

  constructor({ directory = '/tmp/opencode/relay-matrix-media', ttlMs = 60 * 60 * 1000, maxTotalBytes = 256 * 1024 * 1024 } = {}) {
    this.directory = resolve(directory);
    requireValue(this.directory !== sep && isAbsolute(directory) && !directory.split(sep).includes('..') &&
      Number.isSafeInteger(ttlMs) && ttlMs > 0 && Number.isSafeInteger(maxTotalBytes) && maxTotalBytes > 0,
    'invalid_config', 'Invalid Matrix media staging settings');
    this.ttlMs = ttlMs;
    this.maxTotalBytes = maxTotalBytes;
    this.sweep();
    this.#timer = setInterval(() => this.sweep(), Math.min(ttlMs, 60_000)).unref();
  }

  get storedBytes() { return this.#storedBytes; }
  get reservedBytes() { return this.#reservedBytes; }

  #root(create) {
    return privateDirectory(this.directory, () => openDirectory(this.directory, { create }));
  }

  sweep(now = Date.now()) {
    if (this.#closed) return;
    try { this.#scan(now); } catch { /* Staging I/O must not terminate the node. */ }
  }

  #scan(now) {
    const files = [];
    let root, size = 0;
    try { root = this.#root(false); }
    catch (error) { if (error.code === 'ENOENT') { this.#storedBytes = 0; this.#ownedFiles.clear(); return files; } throw error; }
    try {
      for (const entry of readdirSync(fdPath(root), { withFileTypes: true })) {
        if (!entry.isDirectory() || !agentDirectory.test(entry.name)) continue;
        const path = join(fdPath(root), entry.name);
        let dir;
        try {
          dir = privateDirectory(path);
          for (const name of readdirSync(fdPath(dir))) {
            if (!readyFile.test(name) && !tempFile.test(name)) continue;
            const staged = join(fdPath(dir), name);
            try {
              const stat = lstatSync(staged);
              if (!stat.isFile()) continue;
              if (now - stat.mtimeMs >= this.ttlMs) {
                unlinkSync(staged);
                this.#ownedFiles.delete(join(entry.name, name));
                continue;
              }
              files.push({ agent: entry.name, name, stat }); size += stat.size;
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
          try { rmdirSync(path); } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        finally { if (dir !== undefined) closeSync(dir); }
      }
    } finally { closeSync(root); }
    this.#storedBytes = size;
    return files;
  }

  #reserve(needed) {
    const fits = () => this.#storedBytes + this.#reservedBytes + needed <= this.maxTotalBytes;
    const quota = () => new RelayError('media_staging_full', 'Matrix media staging is full', 507);
    const files = this.#scan(Date.now());
    if (this.#reservedBytes + needed > this.maxTotalBytes) throw quota();
    if (!fits()) {
      const root = this.#root(false);
      try {
        for (const { agent, name, stat } of files.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs)) {
          if (fits()) break;
          const path = join(fdPath(root), agent);
          let dir;
          try {
            dir = privateDirectory(path);
            const staged = join(fdPath(dir), name);
            const current = lstatSync(staged);
            if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size) continue;
            unlinkSync(staged);
            this.#ownedFiles.delete(join(agent, name));
            this.#storedBytes -= stat.size;
            try { rmdirSync(path); } catch { /* May still contain newer files. */ }
          } catch { /* Keep unavailable files in the quota until the next scan. */ }
          finally { if (dir !== undefined) closeSync(dir); }
        }
      } finally { closeSync(root); }
    }
    if (!fits()) throw quota();
    this.#reservedBytes += needed;
  }

  async downloadStagedAttachment(att, { agentId, backend, signal, maxBytes = Math.min(100 * 1024 * 1024, Math.max(att.size ?? 0, matrixMediaMaxBytes)),
    request = backend.fetch ?? fetch } = {}) {
    requireValue(typeof att.id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(att.id), 'invalid_request', 'Invalid staged media ID');
    const downloadSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(60_000)]);
    downloadSignal.throwIfAborted();
    const needed = Number.isSafeInteger(att.size) && att.size >= 0 ? att.size : maxBytes;
    checkSize(needed, maxBytes);
    requireValue(!this.#closed, 'matrix_media_failed', 'Matrix media staging is closed', 503);
    this.#reserve(needed);
    try {
      const response = await request(...buildBackendRequest(backend, 'GET',
        `/v1/matrix/media/${encodeURIComponent(att.id)}?agentId=${encodeURIComponent(agentId)}`, { signal: downloadSignal }));
      const buffer = await readBoundedMedia(response, needed, downloadSignal, { allowEmpty: true });
      downloadSignal.throwIfAborted();
      requireValue(!this.#closed, 'matrix_media_failed', 'Matrix media staging is closed', 503);
      return this.#stage(att, agentId, buffer);
    } finally { this.#reservedBytes -= needed; }
  }

  #stage(att, agentId, buffer) {
    const name = digest(agentId);
    let safeName = sanitizeMediaFilename(att.name, att.mime);
    while (Buffer.byteLength(`${att.id}-${safeName}`) > 255) {
      const dot = safeName.lastIndexOf('.');
      safeName = [...safeName.slice(0, dot)].slice(0, -1).join('') + safeName.slice(dot);
    }
    const filename = `${att.id}-${safeName}`;
    const tmp = `.stage-${randomUUID()}`;
    const root = this.#root(true);
    let dir;
    try {
      const path = join(fdPath(root), name);
      try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      dir = privateDirectory(path);
      const tempPath = join(fdPath(dir), tmp);
      const fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        try { fchmodSync(fd, 0o600); writeFileSync(fd, buffer); } finally { closeSync(fd); }
        const finalPath = join(fdPath(dir), filename);
        let previous;
        try { previous = lstatSync(finalPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        renameSync(tempPath, finalPath);
        this.#ownedFiles.add(join(name, filename));
        this.#storedBytes += buffer.length - (previous?.isFile() ? previous.size : 0);
      } catch (error) { try { unlinkSync(tempPath); } catch { /* Already removed. */ } throw error; }
    } finally {
      if (dir !== undefined) closeSync(dir);
      closeSync(root);
    }
    return { localPath: join(this.directory, name, filename), size: buffer.length };
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    if (!this.#ownedFiles.size) return;
    let root;
    try {
      root = this.#root(false);
      for (const ownedFile of this.#ownedFiles) {
        const path = join(fdPath(root), dirname(ownedFile));
        let dir;
        try {
          dir = privateDirectory(path);
          const staged = join(fdPath(dir), basename(ownedFile));
          const stat = lstatSync(staged);
          if (stat.isFile()) { unlinkSync(staged); this.#storedBytes -= stat.size; }
        } catch { /* Missing or inaccessible files are left to startup recovery. */ }
        finally { if (dir !== undefined) closeSync(dir); }
        try { rmdirSync(path); } catch { /* Leave non-empty directories alone. */ }
      }
    } catch { /* Staging I/O must not prevent shutdown. */ }
    finally {
      this.#ownedFiles.clear();
      if (root !== undefined) closeSync(root);
    }
  }
}

export async function sendMediaViaBackend({ backend, agentId, bindingId, sessionId, bindingRevision, executionId, runId,
  buffer, filename, caption, roomId, threadRootId, durationMs, signal, assertMediaReceiver,
  request = backend.fetch ?? fetch }) {
  requireValue(agentId && bindingId && sessionId && (bindingRevision === undefined ? executionId && runId :
    Number.isSafeInteger(bindingRevision) && bindingRevision > 0 && executionId === undefined && runId === undefined),
  'stale_binding', 'Exact Matrix media caller required', 409);
  const text = value => encodeURIComponent(value.toWellFormed());
  const identity = { 'X-Relay-Agent-Id': agentId, 'X-Relay-Binding-Id': bindingId, 'X-Relay-Session-Id': sessionId,
    ...(bindingRevision === undefined ? {} : { 'X-Relay-Binding-Revision': String(bindingRevision) }),
    ...(executionId === undefined ? {} : { 'X-Relay-Execution-Id': executionId }),
    ...(runId === undefined ? {} : { 'X-Relay-Run-Id': runId }) };
  const uploadHeaders = { ...identity, 'Content-Type': 'application/octet-stream', 'X-Relay-Filename': text(filename),
    ...(roomId === undefined ? {} : { 'X-Relay-Room-Id': roomId }),
    ...(durationMs === undefined ? {} : { 'X-Relay-Duration-Ms': String(durationMs) }) };
  requireValue(Object.values(uploadHeaders).every(value => typeof value === 'string' && !/[^\x20-\x7e]/.test(value)),
    'invalid_request', 'Matrix media headers must use printable ASCII');
  const requestSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(120_000)]);
  const post = async (phase, headers, body) => {
    assertMediaReceiver();
    requestSignal.throwIfAborted();
    const response = await request(...buildBackendRequest(backend, 'POST', `/v1/matrix/media/send?phase=${phase}`, { signal: requestSignal, headers, body }));
    let result;
    try { result = JSON.parse((await readBoundedMedia(response, chunkBytes, requestSignal, { allowErrorResponse: true })).toString('utf8')); }
    catch { requestSignal.throwIfAborted(); throw new RelayError('invalid_backend_response', 'Matrix media backend returned invalid JSON', 502); }
    requireValue(result && typeof result === 'object' && !Array.isArray(result), 'invalid_backend_response', 'Invalid Matrix media response', 502);
    if (!response.ok) throw new RelayError(result.code ?? 'backend_error', result.message ?? 'Matrix media request failed', response.status);
    return result;
  };
  const { ticketId } = await post('upload', uploadHeaders, buffer);
  requireValue(typeof ticketId === 'string' && /^[a-f0-9-]{36}$/.test(ticketId), 'invalid_backend_response', 'Invalid Matrix media upload ticket', 502);
  // The backend has uploaded bytes but has not posted. The second local check
  // gates publication even if the backend has not received a binding change.
  return post('commit', { ...identity, 'Content-Type': 'application/json' }, JSON.stringify({ ticketId, caption, threadRootId }));
}

const visualMime = mime => typeof mime === 'string' && /^(?:image|video)\/[a-z0-9][a-z0-9.+-]*$/i.test(mime);

export function extractSavedMediaPaths(source, text) {
  if (typeof text !== 'string') return [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(?:<background-result(?:\s[^>]*)?>|<\/background-result>)$/.test(line)) continue;
    if (source === 'generate_image') {
      const saved = /^(?:Image request finished\.\s+)?Saved image:\s+(.+)\s+\([^()\r\n]+\)\.$/.exec(line);
      if (saved) return [saved[1].trim()].filter(Boolean);
    } else if (source === 'generate_video') {
      const single = /^(?:Video request finished\.\s+)?Saved video:\s+(.+)\.$/.exec(line);
      if (single) return [single[1].trim()].filter(Boolean);
      const multiple = /^(?:Video request finished\.\s+)?Saved (\d+) videos:\s+(.+)\.$/.exec(line);
      if (!multiple) continue;
      const expectedCount = Number(multiple[1]);
      if (expectedCount < 2 || expectedCount > 8) return [];
      const items = multiple[2].split(', ', 9).map(path => path.trim());
      return items.length === expectedCount && items.every(Boolean) ? items : [];
    }
  }
  return [];
}

export function resolveGeneratedMediaFile(filePath, kind, { workspaceDir, extraRoots, maxBytes }) {
  requireValue(kind === 'image' || kind === 'video', 'invalid_request', 'Unknown generated media kind');
  const buffer = readContainedMediaFile(filePath, { workspaceDir, extraRoots, maxBytes });
  const mime = detectMediaMime(buffer);
  requireValue(visualMime(mime) && mime.startsWith(`${kind}/`), 'invalid_request', 'Generated media does not match the job kind');
  return { buffer, filename: sanitizeMediaFilename(basename(filePath), mime) };
}

export function* generatedMediaItems(data) {
  let count = 0;
  if (Array.isArray(data.content)) for (const item of data.content) {
    if (item?.type !== 'file' || typeof item.uri !== 'string' || !visualMime(item.mime)) continue;
    yield item;
    if (++count === 8) return;
  }
  const seen = new Set();
  for (const blobs of [data.output?.blobs, data.metadata?.blobs]) if (Array.isArray(blobs)) for (const blob of blobs) {
    const blobID = blob?.id ?? blob?.blobID;
    const mime = visualMime(blob?.mime) ? blob.mime : blob?.type === 'image' ? 'image/png' : blob?.type === 'video' ? 'video/mp4' : undefined;
    if (typeof blobID !== 'string' || !blobID || blobID.length > 256 || seen.has(blobID) || !mime) continue;
    seen.add(blobID);
    yield { blobID, mime, name: blob.name, filename: blob.filename, durationMs: blob.durationMs };
    if (++count === 8) return;
  }
}

export async function resolveGeneratedMedia(item, { client, fetchMedia, workspaceDir, signal, maxBytes = matrixMediaMaxBytes }) {
  const { uri, blobID, mime } = item;
  let buffer, localName;
  if (uri?.startsWith('data:')) {
    const comma = uri.indexOf(',');
    requireValue(comma > 5 && comma <= 160 && /^data:(?:image|video)\/[a-z0-9.+-]+;base64$/i.test(uri.slice(0, comma)),
      'invalid_request', 'Invalid generated media URI');
    checkSize(uri.length - comma - 1, Math.ceil(maxBytes / 3) * 4);
    const encoded = uri.slice(comma + 1);
    const unpadded = encoded.length - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);
    requireValue(unpadded % 4 !== 1 && (encoded.length === unpadded || encoded.length % 4 === 0) && /^[a-z0-9+/]+={0,2}$/i.test(encoded),
      'invalid_request', 'Invalid generated media base64');
    checkSize(Math.floor(unpadded * 3 / 4), maxBytes);
    buffer = Buffer.from(encoded, 'base64');
  } else if (uri?.startsWith('file://')) {
    // URL parsers normalise dot segments before fileURLToPath returns a path.
    requireValue(!/(?:^|\/)(?:\.|%2e){2}(?:\/|$|[?#])/i.test(uri), 'forbidden', 'Invalid generated file path', 403);
    const path = fileURLToPath(uri);
    buffer = readContainedMediaFile(path, { workspaceDir, maxBytes });
    localName = basename(path);
  } else if (uri && /^media:[a-f0-9]{64}$/i.test(uri)) {
    const hash = uri.slice(6);
    const value = fetchMedia ? await fetchMedia(`/api/experimental/media/${encodeURIComponent(hash)}`, { signal }) :
      await client?.experimental?.media?.get?.({ hash }, { signal });
    buffer = await readBoundedMedia(value, maxBytes, signal);
  } else if (blobID) {
    requireValue(!['.', '..'].includes(blobID), 'invalid_request', 'Invalid generated media blob ID');
    const value = fetchMedia ? await fetchMedia(`/api/experimental/blob/${encodeURIComponent(blobID)}/content`, { signal }) :
      await client?.experimental?.blob?.content?.({ blobID }, { signal });
    buffer = await readBoundedMedia(value, maxBytes, signal);
  } else throw new RelayError('invalid_request', 'Unsupported generated media URI');
  const actualMime = detectMediaMime(buffer);
  requireValue(visualMime(actualMime), 'invalid_request', 'Generated media is not a recognised image or video');
  const durationMs = Number.isSafeInteger(item.durationMs) && item.durationMs > 0 && item.durationMs <= 86_400_000 ? item.durationMs : undefined;
  return { buffer, filename: sanitizeMediaFilename(item.name ?? item.filename ?? localName ?? mime.split('/')[0], actualMime), durationMs };
}
