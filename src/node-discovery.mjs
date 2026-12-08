import { SPAN_KIND, withSpan } from './telemetry.mjs';
import { connect } from 'node:net';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, basename, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { digest, requireValue } from './protocol.mjs';
import { homedir, hostname } from 'node:os';

export const DEFAULT_OFFLINE_AFTER_MS = 24 * 60 * 60 * 1000;

// A hostname is a node-reported display label, never a machine identity or grant.
export function nodeHeartbeatPayload(nodeId, info, machine = { hostname: hostname(), platform: process.platform }) {
  return { id: nodeId, ...(info.features?.nodeMachineAdvertisement === true ? { machine } : {}) };
}

export async function bindingAvailability(binding) {
  return withSpan('node.binding_availability', {}, async () => {
    try {
      if (binding.native.availability) return await binding.native.availability();
      // Hermes has no separate verified status call in the current adapter.
      return (await binding.native.snapshot()).idle ? 'available' : 'busy';
    } catch { return 'unknown'; }
  });
}

export async function bindingPresence(binding, { openHerdrSessions = null, nowMs = Date.now(), offlineAfterMs = DEFAULT_OFFLINE_AFTER_MS } = {}) {
  try {
    const presence = await binding.native.presence?.();
    const updatedAt = presence?.updatedAt ?? null;
    const rawAvailability = presence?.availability ?? await binding.native.availability?.() ??
      ((await binding.native.snapshot()).idle ? 'available' : 'busy');
    if (binding.interactive !== true || binding.headlessSetupId)
      return { availability: rawAvailability, lastActivityAt: updatedAt, inHerdr: null };

    const sessionId = binding.identity?.sessionId ?? binding.conversationId ?? null;
    const inHerdr = openHerdrSessions instanceof Set && sessionId ? openHerdrSessions.has(sessionId) : null;
    const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
    const offline = inHerdr === false && rawAvailability === 'available' && Number.isFinite(updatedMs) && nowMs - updatedMs > offlineAfterMs;
    return { availability: offline ? 'offline' : rawAvailability, lastActivityAt: updatedAt, inHerdr };
  } catch { return { availability: 'unknown', lastActivityAt: null, inHerdr: null }; }
}

export function resolveHerdrSocket(config, receivers, { env = process.env, home = homedir() } = {}) {
  const candidates = new Set([config?.herdr?.socketPath, config?.interactive?.herdrSocketPath,
    ...(receivers?.list?.('interactive-driver') ?? []).map(driver => driver.herdrSocketPath),
    env.HERDR_SOCKET_PATH, join(env.XDG_CONFIG_HOME || join(home, '.config'), 'herdr', 'herdr.sock')]);
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !isAbsolute(candidate)) continue;
    try { if (statSync(candidate).isSocket()) return candidate; }
    catch { /* Try the next candidate if this one vanished or is inaccessible. */ }
  }
  return null;
}

function liveSocket(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  try { return statSync(path).isSocket() ? realpathSync(path) : null; }
  catch { return null; }
}

export function resolveLiveHerdrSockets(config, receivers, { env = process.env, home = homedir() } = {}) {
  const configured = [config?.herdr?.socketPath, config?.interactive?.herdrSocketPath, env.HERDR_SOCKET_PATH].filter(value => value !== undefined && value !== null);
  const required = [...new Set(configured)].map(liveSocket);
  // A configured instance is still in scope even if its socket disappeared.
  if (required.includes(null)) return null;
  const candidates = [
    ...(receivers?.list?.('interactive-driver') ?? []).map(driver => driver?.herdrSocketPath),
    ...(receivers?.list?.('interactive-op') ?? []).map(op => op?.driverSocket),
    join(env.XDG_CONFIG_HOME || join(home, '.config'), 'herdr', 'herdr.sock'),
  ];
  const sockets = new Set(required);
  for (const path of new Set(candidates)) {
    const socket = liveSocket(path);
    if (socket !== null) sockets.add(socket);
  }
  return sockets.size ? [...sockets] : null;
}

const validHerdrAgent = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);

export function openHerdrSessionsFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || snapshot.protocol !== 22 ||
    !['agents', 'panes', 'tabs', 'workspaces'].every(key => Array.isArray(snapshot[key]))) return null;
  const sessions = new Set();
  for (const entry of snapshot.agents) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !validHerdrAgent(entry.agent)) return null;
    const ref = entry.agent_session;
    if (ref?.agent !== undefined && !validHerdrAgent(ref.agent)) return null;
    if (entry.agent !== 'opencode') {
      if (ref?.agent === 'opencode') return null;
      continue;
    }
    if (!ref || typeof ref !== 'object' || Array.isArray(ref) || (ref.agent !== undefined && ref.agent !== 'opencode') ||
      ref.kind !== 'id' || typeof ref.value !== 'string' || !ref.value || /\s/.test(ref.value)) return null;
    sessions.add(ref.value);
  }
  return sessions;
}

export async function readOpenHerdrSessions(socketPath, inventory = herdrInventory) {
  if (!socketPath) return null;
  try { return openHerdrSessionsFromSnapshot(await inventory(socketPath)); }
  catch { return null; }
}

export function createHerdrSnapshotCache(inventory = herdrInventory) {
  const snapshots = new Map();
  const getSnapshot = async socketPath => {
    if (typeof socketPath !== 'string' || !isAbsolute(socketPath)) return null;
    if (snapshots.has(socketPath)) return snapshots.get(socketPath);
    const path = liveSocket(socketPath) ?? socketPath;
    if (!snapshots.has(path)) snapshots.set(path, Promise.resolve().then(() => inventory(path)).catch(() => null));
    const snapshot = snapshots.get(path);
    snapshots.set(socketPath, snapshot);
    return snapshot;
  };
  const getOpenSessions = socketPath => readOpenHerdrSessions(socketPath, getSnapshot);
  const getAllOpenSessions = async sockets => {
    if (!Array.isArray(sockets) || !sockets.length) return null;
    const inventories = await Promise.all(sockets.map(getOpenSessions));
    if (inventories.includes(null)) return null;
    const sessions = new Set();
    for (const inventory of inventories) for (const id of inventory) sessions.add(id);
    return sessions;
  };
  return { getSnapshot, getOpenSessions, getAllOpenSessions };
}

export function herdrInventory(socketPath) {
  return withSpan('herdr.inventory', { kind: SPAN_KIND.CLIENT, attributes: { 'herdr.operation': 'session.snapshot' } }, () => {
    requireValue(isAbsolute(socketPath), 'invalid_herdr_config', 'Absolute Herdr socket required');
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      let data = '', done = false;
      const finish = (error, value) => {
        if (done) return; done = true; clearTimeout(timer); socket.destroy();
        error ? reject(error) : resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('Herdr inventory timed out')), 5000);
      socket.setEncoding('utf8');
      socket.once('connect', () => socket.write(`${JSON.stringify({ id: 'relay-native-snapshot', method: 'session.snapshot', params: {} })}\n`));
      socket.on('data', chunk => {
        data += chunk;
        if (data.length > 4 * 1024 * 1024) return finish(new Error('Herdr inventory too large'));
        const end = data.indexOf('\n'); if (end < 0) return;
        try {
          const response = JSON.parse(data.slice(0, end));
          requireValue(response.id === 'relay-native-snapshot' && Array.isArray(response.result?.snapshot?.agents), 'invalid_herdr_snapshot', 'Complete snapshot required');
          finish(null, response.result.snapshot);
        } catch (error) { finish(error); }
      });
      socket.on('error', error => finish(error)); socket.on('close', () => finish(new Error('Herdr inventory disconnected')));
    });
  });
}

export async function publishHerdrInventory(api, { nodeId, socketPath, excludedWorkspaces = [] }, snapshot) {
  return withSpan('node.publish_herdr_inventory', {}, async () => {
    const clean = value => stripVTControlCharacters(String(value ?? '')).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, 240);
    const seen = new Map();
    for (const item of snapshot.agents) {
      const ref = item?.agent_session;
      if (!ref) continue;
      if (excludedWorkspaces.includes(item.workspace_id) || ref.agent !== item.agent ||
        !['id', 'path'].includes(ref.kind) || typeof ref.value !== 'string' || !ref.value || ref.kind === 'path' && !isAbsolute(ref.value)) continue;
      const id = `observed_${digest([nodeId, socketPath, item.agent, ref.kind, ref.value])}`;
      seen.set(id, [...(seen.get(id) ?? []), item]);
    }
    const published = [];
    for (const [id, matches] of seen) {
      const item = matches[0];
      let agent;
      try { agent = await api('GET', `/v1/agents/${id}`); }
      catch (error) {
        if (error.status !== 404) throw error;
        agent = await api('POST', '/v1/commands', { key: `observe-register:${id}`, action: 'agent.register', payload: {
          id, nodeId, name: clean(item.name || basename(item.cwd ?? '') || `${item.agent} conversation`),
          mode: 'interactive', capabilities: ['observation_only'],
        } });
      }
      if (agent.deletedAt) continue;
      requireValue(agent.nodeId === nodeId && agent.capabilities.includes('observation_only'), 'agent_identity_changed', 'Observation record changed ownership');
      agent = await api('POST', '/v1/commands', { key: `observe:${id}:${agent.revision}`, action: 'agent.advertise', payload: {
        id, expectedRevision: agent.revision, availability: 'unknown', conversationId: item.agent_session.value,
      } });
      published.push(agent);
    }
    // Last-seen freshness, not a fabricated offline/dead-process claim, fences lost
    // observations. Directory presence never creates native delivery bindings.
    return published;
  });
}
