import { RelayError, requireValue } from './protocol.mjs';
import { MAX_ATTACHMENT_BYTES } from './task-attachments.mjs';
import { pipeline } from 'node:stream/promises';

const invalidResponse = () => new RelayError('invalid_backend_response', 'Invalid attachment response', 502);

export async function pipeAttachmentDownload(stream, response, onBytes) {
  if (!onBytes) return pipeline(stream, response);
  const count = chunk => onBytes(Buffer.byteLength(chunk));
  stream.on('data', count);
  try { await pipeline(stream, response); }
  finally { stream.off('data', count); }
}

function observeDownload(res, expectedSize, observation) {
  let ended = false, finished = false;
  observation.bytes = 0;
  // A data listener would put IncomingMessage into flowing mode before the
  // caller received it. Observe raw chunks at the parser's existing push instead.
  const push = res.push, ownPush = Object.getOwnPropertyDescriptor(res, 'push');
  const observedPush = function (chunk, ...args) {
    if (chunk !== null) observation.bytes += Buffer.byteLength(chunk);
    return Reflect.apply(push, this, [chunk, ...args]);
  };
  res.push = observedPush;
  const onEnd = () => { ended = true; };
  const onClose = () => finish();
  function finish(error) {
    if (finished) return;
    finished = true;
    if (res.push === observedPush) {
      if (ownPush) Object.defineProperty(res, 'push', ownPush);
      else delete res.push;
    }
    res.off('end', onEnd);
    res.off('close', onClose);
    res.off('error', finish);
    observation.endDownload(error ?? (ended && observation.bytes === expectedSize && res.complete ? undefined :
      new RelayError('stream_interrupted', 'Attachment download did not complete', 502)));
  }
  res.once('end', onEnd);
  res.once('close', onClose);
  res.once('error', finish);
}

// WHATWG URLs collapse even percent-encoded dot segments. For the two exact
// dot keys, use a raw semicolon marker (a literal semicolon encodes as %3B).
const dotKey = /^\.{1,2}$/;
export function attachmentReceiptPath(key) {
  return `/v1/task-attachment-receipts/${dotKey.test(key) ? `${key};` : encodeURIComponent(key)}`;
}

export function decodeAttachmentReceiptKey(segment) {
  return /^\.{1,2};$/.test(segment) ? segment.slice(0, -1) : decodeURIComponent(segment);
}

async function readJson(res, observation) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of res) {
    bytes += chunk.length;
    if (observation) observation.bytes = bytes;
    if (bytes > 64 * 1024) throw invalidResponse();
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  throw invalidResponse();
}

// Leave the response side alive when an upload is refused before the source
// ends. pipeline(source, req) would tear down both halves and lose the receipt.
export function attachmentRequest(request, options, { readable, signal, timeoutMs, waitForContinue = false, observation }) {
  return new Promise((resolve, reject) => {
    let req, res, stopped = false;
    const stopSource = () => {
      if (!readable || stopped) return;
      stopped = true;
      readable.unpipe(req);
      if (!readable.readableEnded) readable.destroy();
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const fail = error => {
      stopSource();
      res?.destroy(error);
      req?.destroy(error);
      cleanup();
      reject(error);
    };
    const abort = () => fail(new RelayError('request_aborted', 'Attachment request aborted', 499));
    const timer = setTimeout(() => fail(new RelayError('request_timeout', 'Attachment request timed out', 504)), timeoutMs);
    timer.unref();
    const transportError = error => error instanceof RelayError ? error : new RelayError('attachment_transport_error', 'Attachment transfer failed', 502);
    try {
      if (readable) readable.once('error', error => { if (!stopped) fail(transportError(error)); });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      req = request({ ...options, signal }, async response => {
        res = response;
        if (observation) observation.status = res.statusCode;
        // A caller may await metadata before consuming this response stream.
        res.on('error', () => {});
        res.once('close', cleanup);
        stopSource();
        try {
          if (res.statusCode >= 300 && res.statusCode < 400) throw new RelayError('access_authentication_required', 'Attachment request was redirected', 401);
          if (res.statusCode !== 200) {
            const data = await readJson(res, observation);
            throw new RelayError(data.code ?? 'backend_error', data.message ?? 'Attachment request failed', res.statusCode);
          }
          if (readable) {
            const result = await readJson(res, observation);
            // Do not pool a socket with an unfinished request body.
            if (!req.writableFinished) req.destroy();
            resolve(result);
          } else {
            const sha256 = res.headers['x-content-sha256'], length = res.headers['content-length'];
            requireValue(typeof sha256 === 'string' && sha256.length === 64 && /^[0-9a-f]{64}$/.test(sha256) &&
              typeof length === 'string' && /^\d+$/.test(length) && Number(length) <= MAX_ATTACHMENT_BYTES,
              'invalid_backend_response', 'Invalid attachment digest or length header', 502);
            if (observation?.endDownload) observeDownload(res, Number(length), observation);
            resolve({ stream: res, sha256, size: Number(length) });
          }
        } catch (error) { fail(transportError(error)); }
      });
      req.on('error', error => { if (!res?.complete) fail(transportError(error)); });
      if (readable) {
        if (waitForContinue) req.once('continue', () => { if (!stopped) readable.pipe(req); });
        req.flushHeaders();
        if (!waitForContinue) readable.pipe(req);
      } else req.end();
    } catch (error) { fail(transportError(error)); }
  });
}
