import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createWebApi, webMaintenance, writeWebJson } from './web-api.mjs';
import { RelayError, requireValue } from './protocol.mjs';
import { allowedWebHosts, trustedWebHost } from './web-hosts.mjs';
import { agentCsp, handleAgentHtml } from './web-agent-html.mjs';

const spaCsp = "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const assets = new Map(Object.entries({ 'app.js': 'text/javascript', 'ui-format.js': 'text/javascript', 'entity-path.js': 'text/javascript', 'agent.js': 'text/javascript',
  'memory-view.js': 'text/javascript', 'styles.css': 'text/css', 'agent.css': 'text/css' }).map(([name, mime]) => [`/assets/${name}`, [name, mime]]));

function protectRequest(req, allowedHosts) {
  const expected = trustedWebHost(req, allowedHosts);
  if (req.method === 'POST') {
    const fetchSite = req.headers['sec-fetch-site'];
    requireValue(fetchSite === undefined || fetchSite === 'same-origin' || fetchSite === 'none',
      'cross_site_forbidden', 'Cross-site writes are not allowed', 403);
  }
  if (req.headers.origin === undefined) return;
  let actual;
  try { actual = new URL(req.headers.origin).host; } catch { /* Origin must parse. */ }
  requireValue(Boolean(actual) && actual === expected, 'cross_origin_forbidden', 'Cross-origin web console requests are not allowed', 403);
}

export async function startWebConsole({ port = 0, webAllowedHosts, store, streamHub, maintenanceFile, matrixGateway, memoryStore, secretsProvider, secretsAudit, rateLimitMax = 120,
  rateLimitWindowMs = 60000, keepaliveMs = 20000 } = {}) {
  requireValue([rateLimitMax, rateLimitWindowMs, keepaliveMs].every(value => Number.isSafeInteger(value) && value > 0),
    'invalid_config', 'Web console limits must be positive integers');
  const allowedHosts = new Set(allowedWebHosts(webAllowedHosts));
  const api = createWebApi({ store, maintenanceFile, matrixGateway, memoryStore, secretsProvider, secretsAudit });
  const clients = new Set(), pending = new Map(), mutations = [];
  let broadcastTimer;
  const broadcast = payload => {
    for (const client of clients) if (client.destroyed || !client.write(payload)) client.destroy();
  };
  const enqueue = (name, type, entityId, event) => {
    if (!clients.size) return;
    pending.set(JSON.stringify([name, type, entityId]), { name, event });
    broadcastTimer ??= setImmediate(() => {
      broadcastTimer = undefined;
      const payload = [...pending.values()].map(({ name, event }) => `event: ${name}\ndata: ${JSON.stringify(event)}\n\n`).join('');
      pending.clear();
      broadcast(payload);
    }).unref();
  };
  const onEvent = ({ type, entityId, revision, at }) => enqueue('change', type, entityId, { type, entityId, revision, at });
  const onPresence = event => enqueue('presence', event.kind, event.entityId, event);
  const limitMutation = () => {
    const now = performance.now();
    while (mutations.length && now - mutations[0] >= rateLimitWindowMs) mutations.shift();
    requireValue(mutations.length < rateLimitMax, 'rate_limited', 'Too many web console writes', 429);
    mutations.push(now);
  };
  // Route missing Host through the same 403 policy rather than Node's default 400.
  const server = createServer({ requireHostHeader: false }, async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      protectRequest(req, allowedHosts);
      requireValue(req.url?.startsWith('/') && !req.url.startsWith('//') && !req.url.includes('\\'), 'invalid_request', 'Relative path required');
      // WHATWG URL removes literal and percent-encoded dot segments. Reject
      // traversal and enforce the static allowlist before any route dispatch.
      const rawPath = req.url.split('?', 1)[0];
      if (rawPath.split('/').some(segment => /^(?:\.|%2e){1,2}$/i.test(segment)) || rawPath.startsWith('/assets/') && !assets.has(rawPath)) {
        throw new RelayError('not_found', 'Unknown web console route', 404);
      }
      const url = new URL(req.url, 'http://relay');
      const agentRoute = url.pathname === '/agent' || url.pathname.startsWith('/agent/');
      if (agentRoute) res.setHeader('Content-Security-Policy', agentCsp);
      if (req.method === 'POST') {
        if (!agentRoute) requireValue(!webMaintenance(maintenanceFile), 'maintenance', 'Backend maintenance is active', 503);
        limitMutation();
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        requireValue(clients.size < 128, 'rate_limited', 'Too many web console event streams', 429);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        clients.add(res);
        const cleanup = () => clients.delete(res);
        res.once('close', cleanup);
        res.once('error', cleanup);
        res.write(': connected\n\n');
        return;
      }
      if (['GET', 'HEAD'].includes(req.method) && (rawPath === '/' || assets.has(rawPath))) {
        const [name, mime] = assets.get(rawPath) ?? ['index.html', 'text/html'];
        const content = await readFile(new URL(`./web/${name}`, import.meta.url));
        res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8`, 'Cache-Control': 'no-store',
          ...(rawPath === '/' && { 'Content-Security-Policy': spaCsp }) });
        res.end(req.method === 'HEAD' ? undefined : content);
        return;
      }
      if (agentRoute) return await handleAgentHtml(req, res, url, api);
      if (url.pathname.startsWith('/api/')) return await api.handle(req, res, url);
      throw new RelayError('not_found', 'Unknown web console route', 404);
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      const known = error instanceof RelayError, status = known ? error.status : 500;
      writeWebJson(res, status, { code: known ? error.code : 'internal_error',
        message: known && (status < 500 || ['maintenance', 'secrets_unavailable'].includes(error.code)) ? error.message : 'Web console request failed' },
      { ...(!req.complete ? { Connection: 'close' } : {}), ...(status === 429 ? { 'Retry-After': String(Math.ceil(rateLimitWindowMs / 1000)) } : {}) });
    }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const unsubscribe = store.addEventListener(onEvent);
  const unsubscribeMemory = memoryStore?.addEventListener(event => onEvent({ ...event, type: 'memory.changed' }));
  const unsubscribeSecrets = secretsAudit?.addEventListener(({ at }) => onEvent({ type: 'secret.audit', entityId: 'secrets-audit', at }));
  const unsubscribePresence = store.addPresenceListener(onPresence);
  const keepalive = setInterval(() => broadcast(': keepalive\n\n'), keepaliveMs).unref();
  let closing;
  const actualPort = server.address().port;
  return { origin: `http://127.0.0.1:${actualPort}`, port: actualPort, close: () => closing ??= new Promise(resolve => {
    clearInterval(keepalive);
    clearImmediate(broadcastTimer);
    unsubscribe();
    unsubscribeMemory?.();
    unsubscribeSecrets?.();
    unsubscribePresence();
    pending.clear();
    for (const client of clients) client.end();
    clients.clear();
    const deadline = setTimeout(() => server.closeAllConnections(), 1000).unref();
    server.close(() => { clearTimeout(deadline); resolve(); });
  }) };
}
