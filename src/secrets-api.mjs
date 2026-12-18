import { RelayError, requireValue } from './protocol.mjs';
import { agentCanAccessSecret, agentSecretModes, assertInjectableSecretField, isPlainObject, secretFieldPattern, secretKeyPattern, secretProjectName } from './secrets-policy.mjs';
import { selectSecret, validateSecretTarget } from './secrets-provider.mjs';
import { DENIED_SECRET_AUDIT_KEY, SECRET_REASON_CODES, secretOrigin } from './secrets-audit.mjs';
import { originMatchesAllowed } from './secrets-origins.mjs';
import { isHeadlessWorker } from './agent-lifecycle.mjs';
import { isHeadlessProbe } from './headless-setup-contract.mjs';

export const secretsRoute = /^\/v1\/secrets(?:\/([^/]+))?$/;
const policyRoute = /^\/v1\/secrets\/policy\/([^/]+)$/;
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\x00-\x1f\x7f]/.test(id);
const value = (url, name) => url.searchParams.get(name) ?? undefined;
const parsedProject = url => {
  const project = value(url, 'project');
  requireValue(project === undefined || secretProjectName(project), 'invalid_query', 'Invalid secret project filter');
  return project;
};
const projectMatches = (item, project) => project === undefined || item.projectId === project || item.projectName === project;
const request = (body, keys) => requireValue(isPlainObject(body) && Object.keys(body).every(key => keys.includes(key)),
  'invalid_request', 'Invalid secrets request payload');
const forbidden = () => new RelayError('forbidden', 'Owner or node operator credential required', 403);
const denied = () => new RelayError('secret_access_denied', 'Agent cannot access this secret in the requested mode', 403);
const auditFields = names => names.filter(name => secretFieldPattern.test(name)).slice(0, 128);

function decodeKeySafe(segment) {
  let key;
  try { key = decodeURIComponent(segment); } catch { return DENIED_SECRET_AUDIT_KEY; }
  return secretKeyPattern.test(key) && !['.', '..'].includes(key) ? key : DENIED_SECRET_AUDIT_KEY;
}

export function setAuditedAgentSecretsPolicy(store, audit, actor, payload) {
  requireValue(audit, 'secrets_unavailable', 'Secrets broker is not enabled', 503);
  const entry = { actorType: actor.type, actorId: actor.id, nodeId: actor.type === 'node' ? actor.id : actor.scope?.nodeId,
    agentId: validId(payload.id) ? payload.id : null, key: '*', mode: 'policy' };
  return store.transaction(() => {
    let agent;
    try { agent = store.setAgentSecretsPolicy(actor, payload); }
    catch (error) {
      audit.record({ ...entry, decision: 'denied', reason: error.status === 403 ? 'unauthorised_actor' : 'policy_check' },
        { deferNotify: queueMicrotask }); // The denial survives the backend rollback.
      throw error;
    }
    audit.record({ ...entry, nodeId: agent.nodeId, decision: 'allowed', reason: 'policy_check' },
      { deferNotify: notify => store.afterCommit.push(notify) });
    return agent;
  });
}

export async function handleSecretsRequest({ store, secretsBroker: provider, secretsAudit: audit, actor, url, method, readJson }) {
  const policy = method === 'PUT' && policyRoute.exec(url.pathname);
  if (policy) {
    requireValue(audit, 'secrets_unavailable', 'Secrets broker is not enabled', 503);
    let id;
    try { id = decodeURIComponent(policy[1]); }
    catch { throw new RelayError('invalid_request', 'Invalid agent ID', 400); }
    if (actor.type !== 'user') return setAuditedAgentSecretsPolicy(store, audit, actor, { id });
    requireValue(!url.search, 'invalid_query', 'Unsupported secrets query parameters');
    const body = await readJson(64 * 1024);
    request(body, ['expectedRevision', 'secretsPolicy']);
    const agent = setAuditedAgentSecretsPolicy(store, audit, actor, { id, ...body });
    return { id: agent.id, revision: agent.revision, secretsPolicy: agent.secretsPolicy };
  }
  const route = secretsRoute.exec(url.pathname);
  const segment = route?.[1], node = actor.type === 'node';
  if (!route || !(method === 'GET' && (!segment || segment === 'audit') ||
      method === 'POST' && (!segment || segment === 'resolve') || method === 'DELETE' && segment))
    throw new RelayError('not_found', 'Unknown secrets route', 404);
  requireValue(provider && audit, 'secrets_unavailable', 'Secrets broker is not enabled', 503);
  if (actor.type === 'user') {
    store.ownerOnly(actor);
    if (actor.scope && actor.scope.kind !== 'node_operator') throw forbidden();
  }
  const query = (...allowed) => requireValue([...url.searchParams.keys()].every(key => allowed.includes(key) && url.searchParams.getAll(key).length === 1),
    'invalid_query', 'Unsupported or repeated secrets query parameter');
  const enrolled = (id, executionId, runId, entry) => {
    requireValue(validId(id),
      'invalid_request', 'An enrolled agentId is required');
    const agent = store.get('agent', id, false);
    requireValue(agent?.nodeId === actor.id && !agent.deletedAt && !agent.archivedAt, 'forbidden', 'Agent is not enrolled on this node', 403);
    entry.agentId = agent.id;
    if (!isHeadlessWorker(agent)) {
      requireValue(Boolean(agent.standingGrant), 'forbidden', 'Agent is not enrolled on this node', 403);
      return agent;
    }
    requireValue(validId(executionId) && validId(runId), 'forbidden', 'An active headless execution is required', 403);
    const setup = agent.headlessSetupId && store.get('headless_setup', agent.headlessSetupId, false);
    const grant = setup?.grantId && store.get('headless_grant', setup.grantId, false);
    const execution = store.get('execution', executionId, false);
    requireValue(setup?.agentId === agent.id && setup.nodeId === actor.id && setup.state === 'ready' &&
      setup.sessionId && setup.sessionId === agent.conversationId && setup.bindingId && execution?.bindingId === setup.bindingId &&
      grant?.state === 'active' && grant.revision === setup.grantRevision && (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now()) &&
      execution.targetAgentId === agent.id && execution.targetNodeId === actor.id && execution.state === 'accepted' && !execution.cancellationRequested &&
      (!execution.targetConversationId || execution.targetConversationId === setup.sessionId) && execution.runId === runId && !isHeadlessProbe(execution.id, setup.id),
    'forbidden', 'Active headless execution and grant required', 403);
    if (entry.mode === 'inject_exec') requireValue(grant.permissions?.shell === true,
      'headless_shell_denied', 'Headless grant does not allow shell execution', 403);
    return agent;
  };
  const subject = item => ({ key: item.key, project: item.projectName, projectId: item.projectId, defaultProject: provider.defaultProject });
  const record = entry => audit.record({ actorType: actor.type, actorId: actor.id, nodeId: node ? actor.id : actor.scope?.nodeId ?? null, ...entry });
  const ownerOnly = (mode, key = DENIED_SECRET_AUDIT_KEY) => {
    if (actor.type === 'user') return;
    record({ key, mode, decision: 'denied', reason: 'unauthorised_actor', fields: [] });
    throw forbidden();
  };
  const audited = async (entry, operation) => {
    let result;
    try { result = await operation(entry); }
    catch (error) {
      record({ ...entry, decision: error.status === 403 ? 'denied' : 'error' });
      throw error;
    }
    record({ ...entry, decision: 'allowed' });
    return result;
  };

  if (method === 'GET' && !segment) {
    query('agentId', 'project', 'refresh', 'executionId', 'runId');
    const project = parsedProject(url), agentId = value(url, 'agentId'), refresh = value(url, 'refresh');
    const executionId = value(url, 'executionId'), runId = value(url, 'runId');
    requireValue(refresh === undefined || refresh === '1', 'invalid_query', 'Invalid secrets refresh flag');
    return audited({ key: '*', mode: 'list' }, async entry => {
      if (node && refresh) throw forbidden();
      if (node) enrolled(agentId, executionId, runId, entry);
      const metadata = (await provider.listMetadata({ refresh: refresh === '1' })).filter(item => projectMatches(item, project));
      if (!node) return { items: metadata };
      const agent = enrolled(agentId, executionId, runId, entry);
      return { items: metadata.flatMap(item => {
        if (item.invalidFormat) return [];
        const modes = Object.entries(agentSecretModes(agent, subject(item))).filter(([, enabled]) => enabled).map(([name]) => name);
        return modes.length ? [{ ...item, modes }] : [];
      }) };
    });
  }
  if (method === 'POST' && segment === 'resolve') {
    query();
    const body = await readJson(16384);
    request(body, ['key', 'project', 'fields', 'mode', 'agentId', 'executionId', 'runId', 'origin', 'reason', 'totp', 'includeRawTotp']);
    const { key, project, fields, mode, agentId, executionId, runId, origin, reason, totp, includeRawTotp } = body;
    validateSecretTarget(key, project);
    requireValue(['inject_exec', 'inject_fill', 'read'].includes(mode) && (totp === undefined || typeof totp === 'boolean') &&
      (includeRawTotp === undefined || typeof includeRawTotp === 'boolean') && (origin === undefined || secretOrigin(origin)),
      'invalid_request', 'Invalid secret access mode or options');
    requireValue(reason === undefined ? mode !== 'read' : SECRET_REASON_CODES.includes(reason) && (mode !== 'read' || reason !== 'unauthorised_actor'),
      'invalid_request', 'Supply an allowed secret access reason code (required for read)');
    const auditReason = reason ?? (mode === 'inject_fill' ? 'browser_login' : 'cli_exec');
    return audited({ key, mode, reason: auditReason }, async entry => {
      const currentAgent = () => node ? enrolled(agentId, executionId, runId, entry) : null;
      const agent = currentAgent();
      if (!node && mode !== 'inject_exec') throw forbidden();
      if (node && includeRawTotp) throw denied();
      const accessMode = mode === 'read' ? 'read' : 'inject';
      if (node && !agent?.secretsPolicy?.[accessMode]?.length) throw denied();
      const metadata = await provider.listMetadata();
      const current = currentAgent();
      const candidates = node ? metadata.filter(item => agentCanAccessSecret(current, { ...subject(item), mode: accessMode })) : metadata;
      let item;
      try { item = selectSecret(candidates, { key, project }); }
      catch (error) {
        // Missing and hidden entries look identical to node callers.
        if (node && error.code === 'secret_not_found') throw denied();
        throw error;
      }
      entry.project = item.projectName;
      const permission = { ...subject(item), mode: accessMode };
      if (node && mode === 'inject_exec') {
        // Check the field names in metadata before retrieving the current secret value.
        for (const field of fields === undefined ? item.fields : Array.isArray(fields) ? fields : [])
          if (typeof field === 'string') assertInjectableSecretField(field);
      }
      const result = await provider.resolve({ key, project: item.projectId ?? project, fields, totp, includeRawTotp, expectedId: item.id });
      // A concurrent policy change should take effect even if Bitwarden was already queried.
      if (node && !agentCanAccessSecret(currentAgent(), permission)) throw denied();
      if (mode === 'inject_fill') {
        requireValue(originMatchesAllowed(origin, result.allowedOrigins),
          'origin_mismatch', 'Browser origin is not allowed for this secret', 403);
        entry.origin = origin;
      }
      entry.fields = auditFields(Object.keys(result.fields));
      return result;
    });
  }
  if (method === 'POST' && !segment) {
    ownerOnly('put'); query();
    const body = await readJson(64 * 1024);
    request(body, ['key', 'project', 'fields', 'merge', 'note']);
    validateSecretTarget(body.key, body.project);
    return audited({ key: body.key, mode: 'put', reason: 'owner_cli' }, async entry => {
      const result = await provider.put(body);
      entry.project = result.projectName;
      entry.fields = auditFields(result.fields);
      return result;
    });
  }
  if (method === 'DELETE' && segment) {
    const key = decodeKeySafe(segment);
    ownerOnly('delete', key); query('project');
    const project = parsedProject(url);
    validateSecretTarget(key, project);
    return audited({ key, mode: 'delete', reason: 'owner_cli' }, async entry => {
      const result = await provider.delete({ key, project });
      entry.project = result.projectName;
      return result;
    });
  }
  if (method === 'GET' && segment === 'audit') {
    ownerOnly('list'); query('agentId', 'key', 'mode', 'decision', 'limit', 'cursor');
    const limit = value(url, 'limit');
    requireValue(limit === undefined || /^\d+$/.test(limit), 'invalid_query', 'Invalid audit limit');
    return audit.list({ agentId: value(url, 'agentId'), key: value(url, 'key'), mode: value(url, 'mode'), decision: value(url, 'decision'),
      limit: limit === undefined ? undefined : Number(limit), cursor: value(url, 'cursor') });
  }
  throw new RelayError('not_found', 'Unknown secrets route', 404);
}
