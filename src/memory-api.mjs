import { agentScopeAccess, effectiveMemoryInject, isMemoryScope } from './memory-store.mjs';
import { RelayError, requireValue } from './protocol.mjs';

export const memoryRoute = /^\/v1\/memories(?:\/([^/]+))?$/;
const putFields = ['scope', 'key', 'kind', 'status', 'content', 'tags', 'pinned', 'sourceAgentId', 'expiresAt'];

function checkQuery(params, keys) {
  requireValue([...params.keys()].every(key => keys.includes(key) && params.getAll(key).length === 1),
    'invalid_query', 'Unsupported or repeated memory query parameter');
}

function value(params, key) { return params.get(key) ?? undefined; }
function commaList(params, key) {
  const raw = value(params, key);
  return raw === '' ? [] : raw?.split(',');
}
function limitValue(params) {
  const limit = value(params, 'limit');
  requireValue(limit === undefined || /^\d+$/.test(limit), 'invalid_query', 'Memory limit must be an integer');
  return limit === undefined ? undefined : Number(limit);
}
function booleanValue(params, key) {
  const flag = value(params, key);
  requireValue(flag === undefined || ['true', 'false', '1', '0'].includes(flag), 'invalid_query', 'Invalid memory boolean filter');
  return flag === 'true' || flag === '1';
}

function enrolledAgent(store, actor, id) {
  requireValue(typeof id === 'string' && id.length > 0 && id.length <= 256, 'invalid_request', 'An enrolled agentId is required');
  const agent = store.get('agent', id, false, false);
  if (actor.type === 'node') requireValue(agent?.nodeId === actor.id && !agent.deletedAt, 'forbidden', 'Agent is not enrolled on this node', 403);
  else requireValue(agent && !agent.deletedAt, 'not_found', 'Agent not found', 404);
  return agent;
}

function checkScope(scope, allowed) {
  requireValue(isMemoryScope(scope), 'invalid_request', 'Invalid memory scope');
  requireValue(allowed(scope), 'forbidden', 'Agent cannot access this memory scope', 403);
}

export async function handleMemoryRequest({ store, memoryStore, actor, url, method, readJson }) {
  const [, segment] = memoryRoute.exec(url.pathname);
  const params = url.searchParams, queryAgentId = value(params, 'agentId');
  if (actor.type !== 'node') {
    store.ownerOnly(actor);
    requireValue(!actor.scope || actor.scope.kind === 'node_operator', 'forbidden', 'Owner or node operator credential required', 403);
  }
  const agentFor = id => actor.type === 'node' ? enrolledAgent(store, actor, id) : null;

  if (method === 'GET' && segment === 'boot-context') {
    checkQuery(params, ['agentId']);
    const agent = enrolledAgent(store, actor, queryAgentId);
    const readableScopes = memoryStore.scopes().filter(agentScopeAccess(store, agent));
    return { ...memoryStore.bootContext({ agentId: agent.id, readableScopes }), effectiveMemoryInject: effectiveMemoryInject(agent) };
  }
  if (method === 'GET' && (!segment || segment === 'search')) {
    const search = segment === 'search';
    checkQuery(params, ['agentId', 'scope', 'scopes', 'status', 'limit', 'pinnedOnly', ...(search ? ['q', 'kinds', 'tags'] : ['kind', 'cursor'])]);
    const agent = agentFor(queryAgentId);
    const allowed = agent ? agentScopeAccess(store, agent) : () => true;
    const selection = value(params, 'scope'), requestedScopes = commaList(params, 'scopes');
    const wildcard = /^(agent|domain|task):\*$/.test(selection);
    const scope = wildcard ? undefined : selection;
    if (scope !== undefined) checkScope(scope, allowed);
    if (requestedScopes) for (const requested of requestedScopes) checkScope(requested, allowed);
    const scopes = wildcard ? memoryStore.scopes().filter(item => item.startsWith(selection.slice(0, -1)) && allowed(item) &&
      (!requestedScopes || requestedScopes.includes(item))) : requestedScopes ?? (agent && scope === undefined ? memoryStore.scopes().filter(allowed) : undefined);
    const filters = { scope, scopes, status: value(params, 'status'), limit: limitValue(params), pinnedOnly: booleanValue(params, 'pinnedOnly') };
    if (search) return { items: memoryStore.search({ ...filters, query: value(params, 'q'), kinds: commaList(params, 'kinds'), tags: commaList(params, 'tags') }) };
    return memoryStore.list({ ...filters, kind: value(params, 'kind'), cursor: value(params, 'cursor') });
  }
  if (method === 'POST' && !segment) {
    checkQuery(params, ['agentId']);
    const body = await readJson(16 * 1024);
    requireValue(body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every(key => [...putFields, 'agentId'].includes(key)),
      'invalid_request', 'Valid memory payload required');
    const { agentId, ...input } = body;
    requireValue(agentId === undefined || queryAgentId === undefined || agentId === queryAgentId, 'invalid_request', 'Conflicting agentId values');
    const agent = agentFor(agentId ?? queryAgentId);
    if (agent) {
      checkScope(input.scope, agentScopeAccess(store, agent));
      input.sourceAgentId = agent.id;
    }
    return memoryStore.put(input);
  }
  if (method === 'PATCH' && segment) {
    checkQuery(params, []);
    requireValue(actor.type === 'user', 'forbidden', 'Owner or node operator credential required', 403);
    return memoryStore.update(decodeId(segment), await readJson(16 * 1024));
  }
  if (method === 'DELETE') {
    checkQuery(params, segment ? ['agentId'] : ['agentId', 'scope', 'key']);
    const agent = agentFor(queryAgentId);
    const allowed = agent ? agentScopeAccess(store, agent) : () => true;
    if (segment) {
      const id = decodeId(segment);
      if (agent) {
        const memory = memoryStore.get(id);
        requireValue(memory, 'not_found', 'Memory not found', 404);
        checkScope(memory.scope, allowed);
      }
      return memoryStore.delete({ id });
    }
    const scope = value(params, 'scope');
    checkScope(scope, allowed);
    return memoryStore.delete({ scope, key: value(params, 'key') });
  }
  throw new RelayError('not_found', 'Unknown memory route', 404);
}

function decodeId(segment) {
  try { return decodeURIComponent(segment); }
  catch { throw new RelayError('invalid_request', 'Invalid memory ID', 400); }
}
