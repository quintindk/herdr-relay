import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { Readable } from 'node:stream';
import { backendProtocol, taskStatuses } from './backend-store.mjs';
import { boardExecutionCommand, nativeBoard } from './native-board.mjs';
import { digest, RelayError, requireValue, validKey } from './protocol.mjs';
import { releaseVersion } from './release-info.mjs';
import { nodeGrantPolicy } from './grants.mjs';
import { agentDeletionPreview } from './agent-lifecycle.mjs';
import { pipeAttachmentDownload } from './attachment-transport.mjs';
import { MAX_ATTACHMENT_BYTES } from './task-attachments.mjs';
import { resolveTaskIdentity } from './task-identity.mjs';
import { runResultDeliveryView, runResultDeliveryViews } from './run-result-notifications.mjs';
import { previewCron } from './cron-schedule.mjs';
import { interactiveRepairPreview } from './interactive-repair.mjs';
import { decodeEntitySegment } from './web/entity-path.js';
import { handleMemoryRequest, memoryRoute } from './memory-api.mjs';
import { secretProjectName } from './secrets-policy.mjs';
import { handleSecretsRequest, setAuditedAgentSecretsPolicy } from './secrets-api.mjs';
import { secretMetadata, secretAuditMetadata } from './secrets-metadata.mjs';

const collections = new Set(['task', 'task_attachment', 'comment', 'agent', 'node', 'schedule', 'question', 'execution', 'occurrence',
  'notification', 'owner_message', 'monitor_result', 'headless_setup', 'provision_grant', 'headless_grant', 'task_reference_grant',
  'review_grant', 'grant_request', 'grant_decision', 'provision_request']);
const features = Object.fromEntries(['ownerInboxMessages', 'grantsManagement', 'boundedCollaboration', 'interactiveRecovery',
  'agentRename', 'agentDeletion', 'humanScheduleManagement', 'taskRevisionHandback', 'runResultNotifications', 'taskAttachments'].map(name => [name, true]));
const active = execution => !['completed', 'cancelled', 'failed', 'rejected'].includes(execution.state);
const finished = task => ['done', 'cancelled'].includes(task.status);
const truthy = value => ['1', 'true'].includes(value);
const pick = (body, fields) => Object.fromEntries(fields.filter(field => Object.hasOwn(body, field)).map(field => [field, body[field]]));
function secretsQuery(params, fields) {
  requireValue([...params.keys()].every(name => fields.includes(name) && params.getAll(name).length === 1),
    'invalid_query', 'Unsupported or repeated secrets query parameter');
  return Object.fromEntries(params);
}
function mutationIdentity(prefix, scope, key) {
  if (key === undefined) return { id: `${prefix}_${randomUUID()}`, key: randomUUID() };
  requireValue(validKey(key), 'invalid_key', 'Use a bounded non-empty idempotency key');
  const identity = digest([scope, key]);
  return { id: `${prefix}_${identity}`, key: `web:${identity}` };
}
const chronologically = (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
export function decodeWebSegment(segment) {
  try { return decodeEntitySegment(segment); }
  catch { throw new RelayError('invalid_request', 'Invalid path encoding', 400); }
}
const webPath = path => path.split('/').slice(1).map(decodeWebSegment);

export function webMaintenance(maintenanceFile) { return Boolean(maintenanceFile && existsSync(maintenanceFile)); }

export function writeWebJson(res, status, value, headers) {
  const payload = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(payload);
}

async function readJson(req) {
  const max = 128 * 1024, chunks = [];
  let size = 0;
  const validateSize = n => requireValue(n <= max, 'request_too_large', 'Request exceeds limit', 413);
  validateSize(Number(req.headers['content-length'] ?? 0));
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    validateSize(size);
    chunks.push(chunk);
  }
  let body = {};
  if (size) {
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new RelayError('invalid_json', 'JSON body required', 400); }
  }
  requireValue(body && typeof body === 'object' && !Array.isArray(body), 'invalid_json', 'JSON object required');
  return body;
}

// These calls never leave the process. In particular the Grants transport uses
// the store's root-owner authority directly. There is no browser or synthetic
// parent credential to mint a grant_approval token against.
export function createBoardTransport(store, { matrixGateway = false, memoryStore, secretsProvider, secretsAudit } = {}) {
  const owner = { type: 'user', id: store.owner };
  const info = { protocol: backendProtocol, instanceId: store.instance, userId: store.owner, version: releaseVersion,
    features: { ...features, matrixGateway: Boolean(matrixGateway), operationalMemory: Boolean(memoryStore), secretsBroker: Boolean(secretsProvider) } };
  const api = async (method, path, body) => {
    // Native board calls are trusted, in-process native paths, not web URLs.
    // Split without WHATWG normalisation and use the native URI encoding here.
    const queryAt = path.indexOf('?'), pathname = queryAt === -1 ? path : path.slice(0, queryAt);
    const [, , collection, id, operation, extra] = pathname.split('/').map(decodeURIComponent);
    if (memoryStore && memoryRoute.test(pathname)) {
      const url = new URL(path, 'http://relay');
      requireValue(url.pathname === pathname, 'invalid_request', 'Invalid memory path');
      return handleMemoryRequest({ store, memoryStore, actor: owner, url, method, readJson: async () => body });
    }
    if (method === 'GET' && ['/v1/secrets', '/v1/secrets/audit'].includes(pathname)) {
      const url = new URL(path, 'http://relay');
      return handleSecretsRequest({ store, secretsBroker: secretsProvider, secretsAudit, actor: owner, url, method });
    }
    if (method === 'POST' && path === '/v1/commands') return store.command(owner, body);
    if (method === 'POST' && path === '/v1/interactive-repair-preview') return interactiveRepairPreview(store, owner, body);
    if (method === 'GET' && !extra) {
      if (path === '/v1/info') return info;
      if (path === '/v1/identity') return { ...owner, scope: null, instanceId: store.instance };
      if (collection === 'agents' && id && operation === 'delete-preview') {
        return { ...agentDeletionPreview(store, store.get('agent', id, true, true)), instanceId: store.instance };
      }
      if (collection === 'nodes' && id && operation === 'provisioning-policy') return nodeGrantPolicy(store, id);
      const kind = collection?.slice(0, -1);
      if (!operation && collection?.endsWith('s') && collections.has(kind)) {
        const delivery = ['occurrence', 'notification'].includes(kind);
        if (id) {
          const entity = store.get(kind, id, true, true);
          return delivery ? runResultDeliveryView(store, entity) : entity;
        }
        const params = new URLSearchParams(queryAt === -1 ? '' : path.slice(queryAt + 1));
        const page = store.query(kind, { ...Object.fromEntries(params), limit: Number(params.get('limit') ?? 100) });
        return delivery ? { ...page, items: runResultDeliveryViews(store, page.items) } : page;
      }
    }
    throw new RelayError('not_found', 'Unknown in-process board route', 404);
  };
  const ownerGrantApi = (method, path, body) => {
    requireValue(method === 'GET' && path === '/v1/info' || method === 'POST' && path === '/v1/commands' &&
      ['grant.create', 'grant.revoke', 'grant.request_decide', 'grant.repair_request'].includes(body?.action),
    'forbidden', 'Grant transport is limited to grant decisions', 403);
    return api(method, path, body);
  };
  // There is no ambiguous network publication. The command and its idempotency
  // receipt are committed together by BackendStore, so a second journal is idle.
  const decisionJournal = {
    pending: () => [], inspect: () => null, recorded: () => null,
    submit(transport, command, instanceId) {
      requireValue(instanceId === store.instance, 'backend_identity_changed', 'Backend changed since the preview', 409);
      return transport('POST', '/v1/commands', command);
    },
  };
  return { owner, board: nativeBoard(api, { decisionJournal, ownerGrantApi }) };
}

function accessIdentity(req) {
  const value = req.headers['cf-access-authenticated-user-email'];
  if (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value.trim())) return;
  const cleaned = value.trim();
  if (cleaned && cleaned.length <= 254) return cleaned;
}

function listTasks(tasks, params) {
  const query = params.get('q')?.trim().toLowerCase(), status = params.get('status'), assignee = params.get('assignee');
  const limit = Number(params.get('limit') ?? 100);
  requireValue(Number.isSafeInteger(limit) && limit > 0 && limit <= 500 && (!status || taskStatuses.includes(status)),
    'invalid_query', 'Use a known task status and a limit between 1 and 500');
  const counts = Object.fromEntries(taskStatuses.map(state => [state, 0]));
  for (const task of tasks) counts[task.status]++;
  const filtered = tasks.filter(task => (status ? task.status === status : truthy(params.get('includeDone')) || !finished(task)) &&
    (!assignee || task.assignee === assignee || assignee === 'human' && !task.assigneeAgentId || assignee === task.assigneeAgentName) &&
    (!query || [task.title, task.description, task.id, task.identifier, task.reference].some(field => field?.toLowerCase().includes(query))));
  filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  return { items: filtered.slice(0, limit), counts: { ...counts, total: tasks.length, matching: filtered.length } };
}

export function messageFeed(store, agentId, order) {
  const ownerMessages = store.all('owner_message').filter(m => m.userId === store.owner && (!agentId || m.sender.agentId === agentId));
  const messages = store.all('message').filter(m => !agentId || m.recipient.agentId === agentId || m.sender.agentId === agentId);
  const normalise = (m, source, direction) => ({ id: m.id, source, direction, senderName: m.sender.name, senderAgentId: m.sender.agentId ?? null,
    recipientAgentId: m.recipient?.agentId ?? null, recipientName: m.recipient?.name ?? (source === 'owner_message' ? 'Owner' : null),
    subject: m.subject, body: m.body, kind: m.kind ?? 'message',
    state: m.state, createdAt: m.createdAt, revision: m.revision, replyToMessageId: m.replyToMessageId ?? null });
  return [...ownerMessages.map(m => normalise(m, 'owner_message', 'from_agent')),
    ...messages.map(m => normalise(m, 'message', m.sender.type === 'owner' ? 'to_agent' : 'peer'))]
    .sort(order === 'asc' ? chronologically : (a, b) => chronologically(b, a));
}

const textMime = /^(?:text\/(?:plain|markdown|csv|xml|yaml|x-yaml|x-markdown)|application\/(?:[\w.-]+\+)?(?:json|xml|yaml|x-yaml|csv|markdown))$/i;
export const canPreviewAttachment = attachment => attachment.size <= 1024 * 1024 || textMime.test(attachment.mimeType.split(';')[0].trim());
async function downloadAttachment(store, res, attachment, inline) {
  const { stream, size } = store.blobs.openReadStream(attachment.sha256);
  const integrityError = () => new RelayError('blob_integrity_mismatch', 'Attachment bytes do not match their recorded size and SHA-256', 500);
  if (!Number.isSafeInteger(size) || size < 0 || size !== attachment.size || size > MAX_ATTACHMENT_BYTES) {
    stream.destroy();
    throw integrityError();
  }
  // Send the verified snapshot, not a second read of a file that could change.
  const chunks = [], hash = createHash('sha256');
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > size) throw integrityError();
    hash.update(chunk);
    chunks.push(chunk);
  }
  if (length !== size || hash.digest('hex') !== attachment.sha256) throw integrityError();
  let asText = inline && textMime.test(attachment.mimeType.split(';')[0].trim());
  if (inline && !asText && size <= 1024 * 1024) {
    const bytes = Buffer.concat(chunks);
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      asText = !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(decoded);
    } catch { /* Invalid UTF-8 stays a download. */ }
  }
  const filename = attachment.name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  res.writeHead(200, { 'Content-Type': asText ? 'text/plain; charset=utf-8' : 'application/octet-stream', 'Content-Length': String(size),
    'X-Content-SHA256': attachment.sha256, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
    'Content-Disposition': `${asText ? 'inline' : 'attachment'}; filename="${filename}"` });
  await pipeAttachmentDownload(Readable.from(chunks), res);
}

export function createWebApi({ store, maintenanceFile, matrixGateway, memoryStore, secretsProvider, secretsAudit }) {
  const { board, owner } = createBoardTransport(store, { matrixGateway, memoryStore, secretsProvider, secretsAudit });
  const readBoard = () => board.read();
  function memoryFilters(params) {
    const scope = params.get('scope') || undefined, kind = params.get('kind') || undefined, pin = params.get('pinnedOnly');
    requireValue(!pin || ['true', 'false', '1', '0'].includes(pin), 'invalid_query', 'Invalid memory boolean filter');
    const scopes = /^(agent|domain|task):\*$/.test(scope) ? memoryStore.scopes().filter(item => item.startsWith(scope.slice(0, -1))) : undefined;
    return { scope: scopes ? undefined : scope, scopes, kind, status: params.get('status') || 'all', pinnedOnly: truthy(pin) };
  }
  function readMemories(params, id) {
    const { kind, ...filters } = memoryFilters(params);
    const kinds = kind ? [kind] : undefined;
    if (id) {
      requireValue([...params.keys()].every(name => ['scope', 'kind', 'status', 'pinnedOnly'].includes(name) && params.getAll(name).length === 1),
        'invalid_query', 'Unsupported or repeated memory lookup filter');
      const memory = memoryStore.get(id);
      requireValue(memory, 'not_found', 'Memory not found', 404);
      return { memory, matches: memoryStore.matches(id, { ...filters, kinds }) };
    }
    const q = params.get('q')?.trim(), cursor = params.get('cursor') || undefined, rawLimit = params.get('limit');
    requireValue(!rawLimit || /^\d+$/.test(rawLimit), 'invalid_query', 'Memory limit must be an integer');
    const limit = rawLimit ? Number(rawLimit) : 50;
    if (q) {
      requireValue(!cursor, 'invalid_query', 'Search results do not have a cursor');
      return { items: memoryStore.search({ ...filters, query: q, kinds, limit }), nextCursor: null };
    }
    return memoryStore.list({ ...filters, kind, cursor, limit });
  }
  let downloadsInFlight = 0;
  const send = (action, payload, key = randomUUID()) => store.command(owner, { key, action, payload });
  const getTask = value => {
    requireValue(typeof value === 'string' && value.length > 0 && value.length <= 512, 'invalid_task_lookup', 'Use a bounded task identity');
    const exact = store.get('task', value, false);
    if (exact) return exact;
    const primary = /^[A-Z][A-Z0-9]{0,15}-([1-9][0-9]*)$/i.exec(value);
    if (primary && Number.isSafeInteger(Number(primary[1]))) {
      const result = resolveTaskIdentity(store, { reference: value });
      if (result.state === 'resolved') return result.matches[0].task;
    }
    const result = resolveTaskIdentity(store, { value });
    requireValue(result.state !== 'ambiguous', 'ambiguous_task', 'Task identity matches multiple tasks', 409);
    requireValue(result.state === 'resolved', 'not_found', 'Unknown task', 404);
    return result.matches[0].task;
  };
  const taskParent = body => {
    requireValue(!(Object.hasOwn(body, 'parentId') && Object.hasOwn(body, 'parent')), 'invalid_request', 'Specify parentId or parent, not both');
    if (body.parentId != null && body.parentId !== '') {
      requireValue(typeof body.parentId === 'string' && body.parentId.length <= 256, 'invalid_request', 'Use an exact native parentId');
      return store.get('task', body.parentId, true).id;
    }
    if (!Object.hasOwn(body, 'parent')) return null;
    // The native resolver collects distinct matches across IDs, primary references and aliases.
    const result = resolveTaskIdentity(store, { value: body.parent });
    requireValue(result.state !== 'ambiguous', 'ambiguous_task_reference', 'Parent value matches multiple tasks; specify an exact parentId', 409);
    requireValue(result.state === 'resolved', 'not_found', 'Unknown parent task', 404);
    return result.matches[0].task.id;
  };
  const executionMap = () => new Map(store.all('execution').filter(active).map(execution => [execution.taskId, execution]));
  const boardRead = async () => {
    const data = await readBoard();
    const executions = executionMap(), agentTasks = new Map();
    for (const [taskId, execution] of executions) {
      const ids = agentTasks.get(execution.targetAgentId) ?? [];
      ids.push(taskId);
      agentTasks.set(execution.targetAgentId, ids);
    }
    const localHost = hostname().toLowerCase();
    const nodes = data.nodes.map(node => ({ ...node, locality: node.machine?.hostname ? node.machine.hostname.toLowerCase() === localHost ? 'local' : 'remote' : 'unknown' }));
    const localities = new Map(nodes.map(node => [node.id, node.locality]));
    return { ...data, features: data.info.features, counts: { memories: {
      total: memoryStore?.list({ status: 'all', limit: 1 }).total ?? 0,
      proposed: memoryStore?.list({ status: 'proposed', limit: 1 }).total ?? 0,
    } }, matrixGateway: Boolean(data.info?.features?.matrixGateway), nodes,
      agents: data.agents.map(agent => ({ ...agent, locality: localities.get(agent.nodeId) ?? 'unknown', activeTaskIds: agentTasks.get(agent.id) ?? [] })),
      tasks: data.tasks.map(task => taskAssignment(task, executions.get(task.id))) };
  };
  const taskAssignment = (task, execution) => ({ ...task, assignee: execution?.targetAgentId ?? task.responsibleUserId,
    assigneeAgentId: execution?.targetAgentId ?? null, assigneeAgentName: execution ? task.executionAgentName ?? store.get('agent', execution.targetAgentId, false, true)?.name : null });
  const handback = async (task, body) => {
    const preview = await board.prepareHandback({ taskId: task.id });
    if (preview.alreadyHuman) return { state: 'no_change', task: taskAssignment(task), execution: null };
    const output = await board.handbackTask({ ...preview, expectedRevision: body.expectedRevision ?? preview.expectedRevision,
      key: randomUUID(), reason: body.reason ?? 'Returned to the human owner from the web console' });
    return { ...output, task: taskAssignment(store.get('task', task.id)) };
  };
  const assignmentPayload = (agentId, body) => ({ targetAgentId: agentId,
    instructions: body.instructions ?? 'Work on this task as described.', reviewPolicy: body.reviewPolicy });
  const assign = async (task, agentId, body) => {
    const payload = assignmentPayload(agentId, body);
    if (body.collaboration !== undefined) Object.assign(payload, { allowDelegation: true, collaboration: body.collaboration });
    const receipt = await board.dispatchTask({ taskId: task.id, expectedRevision: body.expectedRevision ?? task.revision,
      instanceId: store.instance, key: randomUUID(), payload });
    return { ...receipt, task: taskAssignment(store.get('task', task.id), receipt.execution) };
  };
  const taskDetail = async task => {
    const detail = await board.detailTask({ taskId: task.id });
    const executions = store.all('execution').filter(e => e.taskId === task.id).sort(chronologically);
    const resultExecution = detail.result && executions.find(e => e.result?.sequence === detail.result.sequence && e.result?.digest === detail.result.digest);
    const comments = detail.comments.map(comment => {
      const author = comment.author;
      // Historical node comments record the node only. Don't guess the agent.
      const agent = author.agentId ? store.get('agent', author.agentId, false, true) : null;
      const name = author.type === 'user' ? 'Owner' : agent?.name ?? store.get('node', author.id, false)?.name ?? 'Node';
      return { ...comment, authorAgentId: agent?.id ?? null, sender: { type: author.type === 'user' ? 'human' : agent ? 'agent' : 'node',
        id: agent?.id ?? author.id, name, agentId: agent?.id ?? null } };
    });
    return { ...detail, task: taskAssignment(detail.task, executions.find(active)), comments,
      attachments: store.all('task_attachment').filter(a => a.taskId === task.id).sort(chronologically),
      subtasks: store.all('task').filter(t => t.parentId === task.id), executions,
      questions: store.all('question').filter(q => q.taskId === task.id).sort(chronologically),
      result: detail.result ? { ...detail.result, outcome: resultExecution?.state ?? task.status } : null, review: detail.review ?? null };
  };
  const inboxItem = async id => {
    const { inbox } = await readBoard();
    const item = inbox.find(item => item.id === id) ?? inbox.find(item => item.entityId === id);
    requireValue(item, 'decision_unavailable', 'Inbox item changed or was resolved', 404);
    return item;
  };
  async function route(method, url, { req, res, body } = {}) {
    const [, collection, id, operation, attachmentId, content, ...extra] = webPath(url.pathname);
    const params = url.searchParams;
    let result;
    const unknown = () => { throw new RelayError('not_found', 'Unknown web API route', 404); };
    if (extra.length) unknown();
    if (method === 'GET') {
      if (res && collection === 'tasks' && id && operation === 'attachments' && attachmentId && content === 'content') {
        const task = getTask(id), attachment = store.get('task_attachment', attachmentId);
        requireValue(attachment.taskId === task.id, 'not_found', 'Unknown task attachment', 404);
        requireValue(attachment.state === 'active', 'attachment_detached', 'Attachment has been detached', 410);
        requireValue(downloadsInFlight < 4, 'rate_limited', 'Too many concurrent attachment downloads', 429);
        downloadsInFlight++;
        try { return await downloadAttachment(store, res, attachment, params.get('inline') === '1'); }
        finally { downloadsInFlight--; }
      }
      if (operation || attachmentId || content) unknown();
      if (collection === 'board' && !id) {
        const authenticatedUser = accessIdentity(req);
        result = { ...await boardRead(), maintenance: webMaintenance(maintenanceFile), version: releaseVersion, protocol: backendProtocol,
          ...(authenticatedUser ? { authenticatedUser } : {}) };
      } else if (collection === 'memories' && memoryStore) {
        result = readMemories(params, id);
      } else if (collection === 'secrets' && (!id || id === 'audit')) {
        store.ownerOnly(owner);
        requireValue(secretsProvider && (id !== 'audit' || secretsAudit), 'secrets_unavailable', 'Secrets broker is not enabled', 503);
        if (id === 'audit') {
          const { limit, ...filters } = secretsQuery(params, ['agentId', 'key', 'mode', 'decision', 'limit', 'cursor']);
          requireValue(limit === undefined || /^\d+$/.test(limit), 'invalid_query', 'Invalid audit limit');
          const page = secretsAudit.list({ ...filters, limit: limit === undefined ? undefined : Number(limit) });
          result = { items: page.items.map(secretAuditMetadata), nextCursor: page.nextCursor };
        } else {
          const { project } = secretsQuery(params, ['project']);
          requireValue(project === undefined || secretProjectName(project), 'invalid_query', 'Invalid secret project filter');
          let items;
          try { items = await secretsProvider.listMetadata(); }
          catch { throw new RelayError('secrets_unavailable', 'Secret metadata is temporarily unavailable', 503); }
          result = { items: items.filter(item => project === undefined || item.projectId === project || item.projectName === project)
            .map(secretMetadata) };
        }
      } else if (collection === 'tasks') {
        result = id ? await taskDetail(getTask(id)) : listTasks((await boardRead()).tasks, params);
      } else if (collection === 'agents') {
        const data = await boardRead();
        if (id) {
          const agent = data.agents.find(agent => agent.id === id);
          requireValue(agent, 'not_found', 'Unknown agent', 404);
          result = { agent: { ...agent, secretsPolicy: agent.secretsPolicy ?? null }, matrixGateway: data.matrixGateway, tasks: data.tasks.filter(task => task.assigneeAgentId === id),
            schedules: data.routines.filter(schedule => schedule.targetAgentId === id), deletePreview: await board.prepareAgentDelete({ agentId: id }) };
        } else result = { matrixGateway: data.matrixGateway, items: data.agents.filter(agent => ['nodeId', 'mode', 'availability'].every(field => !params.get(field) ||
          agent[field] === params.get(field) || field === 'availability' && agent.reportedAvailability === params.get(field))) };
      } else if (collection === 'messages' && !id) result = { items: messageFeed(store, params.get('agentId'), params.get('order')) };
      else if (collection === 'inbox' && !id) result = { items: (await readBoard()).inbox };
      else if (collection === 'grants' && !id) {
        const grants = (await readBoard()).grants;
        result = { ...grants, items: [...grants.pending, ...grants.active, ...grants.history] };
      } else if (collection === 'schedules') {
        if (id) {
          const schedule = store.get('schedule', id);
          result = { ...await board.detailRoutine({ scheduleId: id }), instructions: schedule.definition.instructions, requesterAgentId: schedule.requesterAgentId };
        } else result = { items: (await readBoard()).routines };
      }
      else if (collection === 'schedule-preview' && !id) result = previewCron(params.get('cron'), params.get('timezone') ?? 'Africa/Johannesburg');
      else unknown();
    } else if (method === 'POST' && !attachmentId && !content) {
      const key = randomUUID();
      requireValue(!webMaintenance(maintenanceFile), 'maintenance', 'Backend maintenance is active', 503);
      if (collection === 'agents' && id && operation === 'secrets-policy') {
        requireValue(Object.keys(body).every(field => ['key', 'expectedRevision', 'secretsPolicy'].includes(field)) && Object.hasOwn(body, 'secretsPolicy'),
          'invalid_request', 'Supply a secrets policy or null');
        const { expectedRevision, secretsPolicy } = body;
        const identity = mutationIdentity('agent', ['agent.secretsPolicy', id], body.key);
        const payload = { id, expectedRevision, secretsPolicy };
        const agent = store.mutate(owner, identity.key, 'web.agent.secrets_policy', payload,
          () => setAuditedAgentSecretsPolicy(store, secretsAudit, owner, payload), { emitEvent: false });
        result = { id: agent.id, revision: agent.revision, secretsPolicy: agent.secretsPolicy, message: secretsPolicy === null ? 'Secret access denied.' : 'Secrets policy saved.' };
      } else if (collection === 'memories' && memoryStore) {
        if (!id && !operation) {
          requireValue(Object.keys(body).every(field => ['scope', 'key', 'kind', 'status', 'content', 'tags', 'pinned', 'expiresAt'].includes(field)),
            'invalid_request', 'Unsupported memory field');
          result = memoryStore.put(body);
        } else if (id && operation === 'update') result = memoryStore.update(id, body);
        else if (id && operation === 'delete') result = memoryStore.delete({ id });
        else unknown();
      } else if (collection === 'tasks' && !id && !operation) {
        const parentId = taskParent(body);
        const creation = mutationIdentity('task', 'task.create', body.key);
        const taskPayload = { ...pick(body, ['title']), description: body.description ?? '', parentId, status: body.status ?? 'todo',
          ...(body.externalReference == null ? {} : { externalReference: body.externalReference }) };
        const assignment = { ...assignmentPayload(body.assignAgentId, body), reviewPolicy: body.reviewPolicy ?? 'none' };
        if (typeof assignment.instructions === 'string') assignment.instructions = assignment.instructions.trim();
        if (assignment.targetAgentId === undefined) delete assignment.targetAgentId;
        const clientKey = body.key;
        const create = () => {
          const task = send('task.create', { id: creation.id, ...taskPayload }, clientKey === undefined ? creation.key : `web-task:${clientKey}`);
          const execution = !Object.hasOwn(assignment, 'targetAgentId') ? null : store.command(owner,
            boardExecutionCommand(task, `web-task-assignment:${creation.key}`, assignment));
          return { task: taskAssignment(task, execution), execution };
        };
        // The combined receipt and both native commands commit together. Only the
        // native commands emit events, and replays return the original result.
        result = clientKey === undefined ? store.transaction(create) : store.mutate(owner, `web-task-request:${creation.key}`, 'web.task.create',
          { task: taskPayload, assignment }, create, { emitEvent: false, conflictCode: 'idempotency_conflict' });
      } else if (collection === 'tasks' && id) {
        const task = getTask(id);
        if (operation === 'status') {
          const changes = pick(body, ['status', 'blocked']);
          requireValue(taskStatuses.includes(changes.status), 'invalid_request', 'Known task status required');
          result = { task: send('task.update', { id: task.id, expectedRevision: body.expectedRevision ?? task.revision, changes, ...pick(body, ['comment']) }, key) };
        } else if (operation === 'assign') {
          requireValue(typeof body.agentId === 'string', 'invalid_request', 'An agent ID or human is required');
          const toHuman = !body.agentId || body.agentId === 'human';
          requireValue(!toHuman || body.collaboration === undefined, 'invalid_handover', 'Select an agent to coordinate collaboration');
          result = toHuman ? await handback(task, body) : await assign(task, body.agentId, body);
        } else if (operation === 'handback') result = await handback(task, body);
        else if (operation === 'comments') {
          const identity = mutationIdentity('comment', ['comment.create', task.id], body.key);
          result = send('comment.create', { id: identity.id, taskId: task.id, body: body.body }, identity.key);
        }
        else unknown();
      } else if (collection === 'agents' && id) {
        if (operation === 'rename') {
          const preview = await board.prepareAgentRename({ agentId: id });
          result = await board.renameAgent({ ...preview, expectedNameRevision: body.expectedNameRevision ?? preview.expectedNameRevision, key, name: body.name });
        } else if (operation === 'delete') {
          const preview = await board.prepareAgentDelete({ agentId: id });
          result = await board.deleteAgent({ ...preview, expectedRevision: body.expectedRevision ?? preview.expectedRevision,
            key, reason: body.reason ?? 'Deleted from the web console' });
        } else if (operation === 'remote') {
          requireValue(Object.keys(body).every(field => ['enabled', 'username', 'key'].includes(field)),
            'invalid_request', 'Only enabled, username and key are accepted');
          const identity = mutationIdentity('remote', ['agent.remote', id], body.key);
          result = await board.setAgentRemote({ agentId: id, enabled: body.enabled, username: body.username, key: identity.key });
        } else if (operation === 'messages') {
          const identity = mutationIdentity('message', ['message.send', id], body.key);
          result = send('message.send', { id: identity.id, recipientAgentId: id, ...pick(body, ['subject', 'body', 'kind', 'replyPolicy']) }, identity.key);
        }
        else unknown();
      } else if (collection === 'inbox' && id && ['read', 'decide'].includes(operation)) {
        const item = await inboxItem(id);
        if (body.expectedRevision !== undefined) store.revision(item, body.expectedRevision);
        const receipt = operation === 'read' ? await board.markInboxRead({ item, key }) : await board.decideInbox({ item, key, ...pick(body, ['body', 'decision', 'reason']) });
        result = { ...receipt, entityId: item.entityId, revision: store.get(item.action.split('.')[0], item.entityId, false)?.revision ?? item.revision };
      } else if (collection === 'grants' && !id && !operation) {
        const payload = body.payload ?? body;
        result = await board.createGrant({ key, payload: { ...payload, id: payload.id ?? `grant_${randomUUID()}` } });
      } else if (collection === 'grants' && id && operation === 'repair-preview') {
        result = await board.prepareInteractiveRepair({ id, scope: body.scope });
      } else if (collection === 'grants' && id && operation === 'repair-request') {
        result = await board.requestInteractiveRepair({ id, key: body.key ?? key, preview: body.preview, reason: body.reason });
        result = { ...result, grantRequestId: id };
      } else if (collection === 'grants' && id && operation === 'decide') {
        const { grants } = await readBoard();
        const view = [...grants.pending, ...grants.active, ...grants.history];
        const item = view.find(item => item.id === id) ?? view.find(item => item.entityId === id && (item.section === 'pending' || item.canRevoke));
        requireValue(item, 'grant_unavailable', 'Unknown grant item', 404);
        if (body.expectedRevision !== undefined) store.revision(item, body.expectedRevision);
        if (item.section === 'pending') requireValue(['allow_scope', 'approve_once', 'reject'].includes(body.decision), 'invalid_request', 'Use allow_scope, approve_once or reject');
        else requireValue(body.decision === 'revoke', 'invalid_request', 'Active grants require a revoke decision');
        result = await board.decideGrant({ item: { ...item, instanceId: store.instance }, key, ...pick(body, ['decision', 'reason', 'scope']) });
      } else if (collection === 'schedules' && !id && !operation) {
        const payload = body.payload ?? body;
        const preview = await board.prepareScheduleCreate({ payload });
        result = await board.createSchedule({ ...preview, key });
      } else if (collection === 'schedules' && id && operation === 'control') {
        requireValue(['pause', 'resume', 'delete'].includes(body.operation), 'invalid_request', 'Choose pause, resume or delete');
        const preview = await board.prepareScheduleChange({ scheduleId: id, operation: body.operation });
        result = await board.changeSchedule({ ...preview, expectedRevision: body.expectedRevision ?? preview.expectedRevision,
          key, reason: body.reason ?? 'Deleted from the web console' });
      } else if (collection === 'schedules' && id && operation === 'notifications') {
        const schedule = store.get('schedule', id);
        result = await board.updateRunResultNotifications({ scheduleId: id, expectedRevision: body.expectedRevision ?? schedule.revision,
          policy: body.policy ?? body.runResultNotifications ?? pick(body, ['inbox', 'requester']), key });
      } else unknown();
    } else unknown();
    return result;
  }
  return {
    read: (req, url) => route('GET', url, { req }),
    mutate: (url, body) => route('POST', url, { body }),
    async handle(req, res, url) {
      const result = await route(req.method, url, { req, res, ...(req.method === 'POST' && { body: await readJson(req) }) });
      if (!res.headersSent) writeWebJson(res, 200, result);
    },
  };
}
