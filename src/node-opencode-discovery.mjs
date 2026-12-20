import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { NativeOpenCodeV2, checkV2Version, openCodeMediaFetcher } from '../packages/opencode-relay/native.mjs';
import { digest, requireValue } from './protocol.mjs';
import { readPrivateConfig, writePrivateJson } from './private-files.mjs';
import { createOpencodeFetch, withSpan } from './telemetry.mjs';
import { opencodeConnectionError } from './opencode-connection-errors.mjs';

function localOrigin(value) {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) && !url.username && !url.password) return url.origin;
  } catch { /* Invalid native endpoint. */ }
}

export async function localOpenCodeClient(url, password, dependencies = {}) {
  const origin = localOrigin(url);
  requireValue(origin, 'invalid_binding', 'Native service must be authenticated loopback HTTP');
  requireValue(typeof password === 'string' && password, 'invalid_native_auth', 'Native password required');
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const makeClient = dependencies.makeClient ?? (await import('@opencode/client')).OpenCode.make;
  const transport = createOpencodeFetch({ timeoutMs: 15000 });
  return { client: makeClient({ baseUrl: origin, headers: { authorization },
    fetch: async (target, options) => {
      requireValue(localOrigin(target instanceof Request ? target.url : String(target)) === origin,
        'invalid_binding', 'Native requests must stay on the registered loopback origin');
      const response = await transport(target, { ...options, redirect: 'error' });
      // Some SDK methods decode a declared 401 without preserving its HTTP status.
      if (response.status === 401) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(new Error('Unauthorized'), { status: 401 });
      }
      return response;
    } }), key: digest([origin, authorization]), url: origin, fetchMedia: openCodeMediaFetcher(origin, authorization, transport) };
}

async function defaultRegistration(dependencies) {
  if (dependencies.registrationPath) return dependencies.registrationPath;
  const { Service } = await import('@opencode/client/service');
  // The installed SDK 2.1 does not expose registrationPath yet.
  return Service.registrationPath?.() ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'opencode', 'service.json');
}
const version = value => { try { checkV2Version(value); return true; } catch { return false; } };
const matchesSession = (session, identity) => session?.id === identity.sessionId &&
  session.location?.directory === identity.directory && session.time?.created === identity.createdAt;
const getSession = (client, { sessionId }, options) => Promise.resolve()
  .then(() => client.session.get({ sessionID: sessionId }, options)).catch(() => null);

// Read the registration once. Service.discover would read it again and probe it
// with its own redirect-following fetch, outside Relay's loopback transport.
export async function connectRegisteredOpenCode(file, dependencies = {}) {
  let url, password, registration;
  if (dependencies.discover) {
    const endpoint = await dependencies.discover({ ...(file && { file }), version });
    requireValue(endpoint?.auth?.type === 'basic' && endpoint.auth.username === 'opencode',
      'native_service_unavailable', 'An authenticated existing OpenCode 2.x service is required');
    ({ url, auth: { password } } = endpoint);
  } else {
    try { registration = readPrivateConfig(file ?? await defaultRegistration(dependencies)); }
    catch { /* Treat missing or unreadable local state as no registered service. */ }
    requireValue(registration && Number.isSafeInteger(registration.pid) && registration.pid > 0,
      'native_service_unavailable', 'An authenticated existing OpenCode 2.x service is required');
    ({ url, password } = registration);
  }
  const connection = await localOpenCodeClient(url, password, dependencies);
  await withSpan('opencode.server_info', {}, async () => {
    const info = await connection.client.server.info({ signal: AbortSignal.timeout(3000) });
    checkV2Version(info.version);
    requireValue(!registration || info.pid === registration.pid && (!registration.version || info.version === registration.version),
      'native_service_unavailable', 'The running OpenCode service does not match its registration');
  });
  return { ...connection, password };
}

function registrationProbes(dependencies) {
  const cache = new Map(), now = dependencies.now ?? Date.now;
  return (file, failedKey) => {
    for (const [path, entry] of cache) if (!entry.pending && entry.until <= now()) cache.delete(path);
    const cached = cache.get(file);
    if (cached?.pending) return cached.pending;
    // Share failures (and recent discoveries) across the entire node. If the
    // discovered endpoint itself just failed, let it refresh once immediately.
    if (cached && (cached.value?.key !== failedKey || cached.failedKey === failedKey)) return cached.value;
    const entry = { failedKey };
    entry.pending = connectRegisteredOpenCode(file, dependencies).catch(() => undefined).then(value => {
      entry.pending = null;
      entry.value = value;
      entry.until = now() + 2000;
      return value;
    });
    cache.set(file, entry);
    return entry.pending;
  };
}

async function findLocalOpenCode(entry, registrations, dependencies, probe, failedKey) {
  const candidates = new Map();
  const paths = new Set([await defaultRegistration(dependencies), entry.serviceRegistration, ...registrations].filter(Boolean).map(file => resolve(file)));
  await Promise.all([...paths].map(async file => {
    const connection = await probe(file, failedKey);
    if (connection && connection.key !== failedKey) candidates.set(connection.key, connection);
  }));
  if (candidates.size <= 1) return candidates.values().next().value;
  const ranked = await Promise.all([...candidates.values()].map(async candidate => {
    const { directory } = entry.identity;
    const { client } = candidate;
    const options = { signal: AbortSignal.timeout(3000) };
    if (matchesSession(await getSession(client, entry.identity, options), entry.identity)) return { candidate, score: 2 };
    const list = await Promise.resolve().then(() => client.session.list({ directory, limit: 50 }, options)).catch(() => null);
    if (list?.data?.some(session => matchesSession(session, entry.identity))) return { candidate, score: 2 };
    return { candidate, score: list?.data?.some(item => item.location?.directory === directory) ? 1 : 0 };
  }));
  ranked.sort((a, b) => b.score - a.score);
  return ranked[0].score > ranked[1].score ? ranked[0].candidate : undefined;
}

export function discoverLocalOpenCode(entry, registrations = [], dependencies = {}) {
  return findLocalOpenCode(entry, registrations, dependencies, registrationProbes(dependencies));
}

// Non-owned bindings may be stored in either registry, or sourced from node.json.
// An override for the latter is tied to the exact original configured coordinates.
export function createLocalOpenCodeBindings(records, registrations = [], dependencies = {}) {
  const probeRegistration = registrationProbes(dependencies);
  const directKey = entry => `native-binding:${entry.id}`;
  const headlessKey = entry => `headless-op:${entry.headlessSetupId}`;
  const overrideKey = entry => `binding-endpoint:${entry.id}`;
  const source = entry => digest([entry.agentId, entry.identity, entry.url, entry.authFile]);
  const coordinates = entry => {
    const saved = records.get(directKey(entry)) ?? (entry.headlessSetupId && records.get(headlessKey(entry))?.binding);
    if (saved?.id === entry.id) return { ...entry, ...saved };
    const override = records.get(overrideKey(entry));
    return override?.source === source(entry) ? { ...entry, url: override.url, authFile: override.authFile ?? entry.authFile } : entry;
  };
  const persist = (entry, current, found) => {
    const latest = coordinates(entry);
    if (records.isDeleted?.(entry.agentId) || records.get(`retired-binding:${entry.id}`) ||
      latest.url !== current.url || latest.authFile !== current.authFile) return null;
    const authFile = join(records.journal.stateDirectory, `native-auth-${randomUUID()}.json`);
    writePrivateJson(authFile, { password: found.password }, true);
    const endpoint = { url: found.url, authFile };
    const direct = records.get(directKey(entry));
    const op = entry.headlessSetupId && records.get(headlessKey(entry));
    if (direct?.id === entry.id) records.put(directKey(entry), { ...direct, ...endpoint });
    else if (op?.binding?.id === entry.id) records.put(headlessKey(entry), { ...op, binding: { ...op.binding, ...endpoint } });
    else records.put(overrideKey(entry), { source: source(entry), ...endpoint });
    return endpoint;
  };
  const open = async entry => localOpenCodeClient(entry.url, readPrivateConfig(entry.authFile).password, dependencies);
  const probe = async ({ client }) => checkV2Version((await client.server.info()).version);
  const ownsSession = async ({ client }, identity) => matchesSession(
    await getSession(client, identity, { signal: AbortSignal.timeout(3000) }), identity);
  const attempts = new Map();
  const refresh = (entry, failedKey) => {
    if (attempts.has(entry.id)) return attempts.get(entry.id);
    const run = async () => {
      if (records.isDeleted?.(entry.agentId) || records.get(`retired-binding:${entry.id}`)) return null;
      const current = coordinates(entry);
      // An explicit same-session re-attach may already have saved working credentials.
      const saved = await open(current);
      if (saved.key !== failedKey) {
        try { await probe(saved); if (await ownsSession(saved, entry.identity)) return { ...saved, authFile: current.authFile }; }
        catch (error) { if (!opencodeConnectionError(error)) throw error; }
      }
      const found = await findLocalOpenCode(current, registrations, dependencies, probeRegistration, failedKey);
      if (!found || !await ownsSession(found, entry.identity)) return null;
      const endpoint = records.journal.transaction(() => persist(entry, current, found));
      return endpoint && { client: found.client, key: found.key, fetchMedia: found.fetchMedia, ...endpoint };
    };
    const pending = run().finally(() => attempts.delete(entry.id));
    attempts.set(entry.id, pending);
    return pending;
  };
  return async entry => {
    let active = coordinates(entry), connection = await open(active);
    try { await probe(connection); }
    catch (error) {
      if (!opencodeConnectionError(error)) throw error;
      connection = await refresh(entry, connection.key);
      if (!connection) throw error;
      active = connection;
    }
    const binding = { id: entry.id, identity: entry.identity, streamEndpointKey: connection.key };
    let fetchMedia = connection.fetchMedia;
    const native = new NativeOpenCodeV2(connection.client, entry.identity, { fetchMedia: (...args) => fetchMedia(...args), refreshClient: async () => {
      const fresh = await refresh(entry, binding.streamEndpointKey);
      if (!fresh) return null;
      binding.streamEndpointKey = fresh.key;
      fetchMedia = fresh.fetchMedia;
      active = fresh;
      return fresh.client;
    } });
    return Object.assign(binding, { native, async syncNativeEndpoint() {
      const current = coordinates(entry);
      if (current.url === active.url && current.authFile === active.authFile) return true;
      if ((await open(current)).key === binding.streamEndpointKey) { active = current; return true; }
      return Boolean(await native.refreshClient());
    } });
  };
}
