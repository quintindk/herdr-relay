import { RelayError, requireValue } from './protocol.mjs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { attachmentRequest } from './attachment-transport.mjs';
import { validateAttachmentSize, validateSha256 } from './task-attachments.mjs';
import { httpSpanName, injectHeaders, normaliseBackendRoute, withHttpClientSpan } from './telemetry.mjs';

function backendConnection({ url, token, ingressKey, cloudflareAccess, trustedHttpProxyOrigin }) {
  const origin = new URL(url);
  requireValue(origin.pathname === '/' && !origin.search && !origin.hash, 'invalid_backend', 'Backend URL must be an origin');
  if (trustedHttpProxyOrigin !== undefined) {
    let proxy;
    try { proxy = new URL(trustedHttpProxyOrigin); } catch {}
    requireValue(typeof trustedHttpProxyOrigin === 'string' && proxy?.protocol === 'http:' &&
      !proxy.username && !proxy.password && proxy.pathname === '/' && !proxy.search && !proxy.hash &&
      proxy.origin === origin.origin, 'invalid_backend', 'Trusted HTTP proxy must match the exact backend origin');
  }
  requireValue(!origin.username && !origin.password && (origin.protocol === 'https:' ||
    origin.protocol === 'http:' && (['127.0.0.1', '[::1]'].includes(origin.hostname) || trustedHttpProxyOrigin !== undefined)),
  'invalid_backend', 'Use HTTPS, local loopback or an explicitly trusted HTTP proxy origin');
  requireValue(typeof token === 'string' && token.length > 0 && (!cloudflareAccess ||
    typeof cloudflareAccess.clientId === 'string' && cloudflareAccess.clientId &&
    typeof cloudflareAccess.clientSecret === 'string' && cloudflareAccess.clientSecret), 'invalid_credentials', 'Explicit actor and optional complete Access credentials required');
  const headers = { Authorization: `Bearer ${token}`, ...(ingressKey ? { 'X-API-Key': ingressKey } : {}),
    ...(cloudflareAccess ? { 'CF-Access-Client-Id': cloudflareAccess.clientId, 'CF-Access-Client-Secret': cloudflareAccess.clientSecret } : {}) };
  const resolvePath = path => {
    requireValue(typeof path === 'string' && path.startsWith('/v1/') && !path.includes('\\'), 'invalid_request', 'Native backend route required');
    const target = new URL(path, origin);
    requireValue(target.origin === origin.origin && target.pathname.startsWith('/v1/') && !target.hash,
      'invalid_request', 'Native backend route must remain inside the configured origin');
    return target;
  };
  return { origin, headers, resolvePath };
}

export function buildBackendStreamRequest(connection, nodeId, signal) {
  const { headers, resolvePath } = backendConnection(connection);
  return [resolvePath(`/v1/nodes/${encodeURIComponent(nodeId)}/stream`), {
    method: 'GET', redirect: 'error', signal, headers: injectHeaders({ ...headers, Accept: 'text/event-stream' }),
  }];
}

export function buildBackendRequest(connection, method, path, { signal, headers: extraHeaders, body } = {}) {
  const { headers, resolvePath } = backendConnection(connection);
  return [resolvePath(path), { method, redirect: 'error', signal, body, headers: injectHeaders({ ...headers, ...extraHeaders }) }];
}

export function nativeBackendClient({ url, token, ingressKey, cloudflareAccess, trustedHttpProxyOrigin, fetch: request = fetch }) {
  const { origin, headers, resolvePath } = backendConnection({ url, token, ingressKey, cloudflareAccess, trustedHttpProxyOrigin });
  const client = async (method, path, body, { signal } = {}) => {
    const target = resolvePath(path);
    const route = normaliseBackendRoute(method, target.pathname);
    const commandAction = method === 'POST' && route === '/v1/commands' && typeof body?.action === 'string' ? body.action : undefined;
    return withHttpClientSpan(httpSpanName(method, route, 'client'),
      { target: 'backend', method, route, commandAction }, async observation => {
        const timeout = AbortSignal.timeout(10000);
        const response = await request(target, { method, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
           headers: injectHeaders({ ...headers, 'Content-Type': 'application/json' }),
          body: body === undefined ? undefined : JSON.stringify(body) });
        if (observation) {
          observation.status = response.status;
          const length = response.headers.get('content-length');
          if (/^\d+$/.test(length ?? '')) observation.bytes = Number(length);
        }
        let result;
        if (response.headers.get('content-type')?.includes('application/json')) result = await response.json();
        else {
          await response.body?.cancel();
          throw new RelayError(response.status >= 300 && response.status < 400 ? 'access_authentication_required' : 'invalid_backend_response',
            'Native backend returned a non-JSON response', response.status >= 300 && response.status < 400 ? 401 : 502);
        }
        // The native backend serialises JSON compactly, including when its HTTP
        // response is chunked and provides no Content-Length.
        if (observation && observation.bytes === undefined && response instanceof Response) {
          try { observation.bytes = Buffer.byteLength(JSON.stringify(result)); } catch { /* Measurement must not affect the response. */ }
        }
        if (!response.ok) {
          const error = new RelayError(result.code ?? 'backend_error', result.message ?? 'Native backend request failed', response.status);
          Object.defineProperty(error, 'remote', { value: true });
          throw error;
        }
        return result;
      });
  };
  const binaryRequest = (method, path, contentHeaders, options) => withHttpClientSpan(method === 'PUT' ? 'attachment.upload_blob' : 'attachment.download_blob',
    { target: 'backend', method, route: normaliseBackendRoute(method, path), streamDownload: method === 'GET' }, observation =>
      attachmentRequest(origin.protocol === 'https:' ? httpsRequest : httpRequest, {
        protocol: origin.protocol, hostname: origin.hostname.replace(/^\[|\]$/g, ''), port: origin.port, agent: false, method, path,
         headers: injectHeaders({ ...headers, ...contentHeaders }),
      }, { ...options, observation }));
  client.uploadBlob = async (sha256, readable, { size, signal, timeoutMs = 120000 } = {}) => {
    validateSha256(sha256);
    validateAttachmentSize(size);
    const result = await binaryRequest('PUT', `/v1/blobs/${sha256}`, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
      { readable, signal, timeoutMs });
    requireValue(result.sha256 === sha256 && result.size === size, 'invalid_backend_response', 'Invalid attachment upload receipt', 502);
    return result;
  };
  client.downloadAttachment = (taskId, attachmentId, { signal, timeoutMs = 120000 } = {}) => binaryRequest('GET',
    `/v1/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}/content`, {}, { signal, timeoutMs });
  client.withToken = value => nativeBackendClient({ url, token: value, ingressKey, cloudflareAccess, trustedHttpProxyOrigin, fetch: request });
  return client;
}
