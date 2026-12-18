import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { RelayError, requireValue, validKey } from './protocol.mjs';
import { canPreviewAttachment, decodeWebSegment } from './web-api.mjs';
import { encodeEntitySegment } from './web/entity-path.js';
import { agentName, auditDecisions, auditModes, canMessage, canToggleMatrix, canonicalMarkdown, closed, matrixStatus, parentTaskOptions,
  parseSecretsPolicyInputs, ref, sast, secretsPolicyFields, secretsPolicyInputs, secretsUnavailable, secretValuesNotice, statuses } from './web/ui-format.js';

export const agentCsp = "default-src 'none'; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const json = value => JSON.stringify(value).replaceAll('</', '<\\/').replaceAll('<', '\\u003c')
  .replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
const enc = encodeURIComponent;
// Keep the literal /new route for the creation form, not a task with that ID.
const taskPath = task => `/agent/tasks/${task.id === 'new' ? '%6Eew' : encodeEntitySegment(task.id)}`;
const agentPath = id => `/agent/agents/${encodeEntitySegment(id)}`;
const agentMessages = id => `${agentPath(id)}/messages`;
const link = (url, label) => `<a href="${esc(url)}">${esc(label)}</a>`;
const button = label => `<button type="submit">${esc(label)}</button>`;
const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const key = (values = {}) => hidden('key', values.key || randomUUID());
const input = (name, label, value, options = '') => `<label for="${name}">${label}</label><input id="${name}" name="${name}" value="${esc(value)}" ${options}>`;
const textarea = (id, name, label, value, options = '') => `<label for="${esc(id)}">${esc(label)}</label><textarea id="${esc(id)}" name="${esc(name)}" rows="4" ${options}>\n${esc(value)}</textarea>`;
const select = (id, name, label, choices, value) => `<label for="${esc(id)}">${esc(label)}</label><select id="${esc(id)}" name="${esc(name)}">${(value != null && !choices.some(choice => (Array.isArray(choice) ? choice[0] : choice) === value) ? [...choices, [value, `${value} (unavailable)`]] : choices).map(choice => {
  const [v, text] = Array.isArray(choice) ? choice : [choice, choice];
  return `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(text)}</option>`;
}).join('')}</select>`;
const form = (method, action, html, inline = false) => `<form method="${method}" action="${esc(action)}"${inline ? ' class="inline"' : ''}>${html}</form>`;
const matrixLabel = (agent, gateway) => {
  const status = matrixStatus(agent, gateway);
  return status ? `Matrix: ${status}` : '';
};
const matrixForm = (agent, gateway, values) => canToggleMatrix(agent, gateway) ?
  form('POST', `${agentPath(agent.id)}/remote`, key(values) + hidden('enabled', !agent.remote) + button(agent.remote ? 'Disable Matrix' : 'Enable Matrix'), true) : '';
function table(head, rows, className) {
  if (!rows.length) return '<p>No matching records.</p>';
  const stacked = className === 'attachments' || className === 'subtasks';
  // Preserve the native table roles in browsers that infer them from CSS display.
  const role = name => stacked ? ` role="${name}"` : '';
  return `<table${className ? ` class="${esc(className)} stacked-table"` : ''}${role('table')}><thead${role('rowgroup')}><tr${role('row')}>${head.map(label =>
    `<th scope="col"${role('columnheader')}>${esc(label)}</th>`).join('')}</tr></thead><tbody${role('rowgroup')}>${rows.map(row =>
    `<tr${role('row')}>${row.map((cell, index) => `<td${role('cell')}>${stacked ? `<span class="cell-label" aria-hidden="true">${esc(head[index])}</span>` : ''}${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
const dl = pairs => `<dl>${pairs.map(([name, value]) => `<dt>${esc(name)}</dt><dd>${esc(value ?? '—')}</dd>`).join('')}</dl>`;
const prose = text => `<pre class="prose-block">\n${esc(text)}</pre>`;
const nav = [['/agent', 'Home'], ['/agent/tasks', 'Tasks'], ['/agent/tasks/new', 'New task'], ['/agent/agents', 'Agents'], ['/agent/messages', 'Messages'], ['/agent/inbox', 'Inbox'], ['/agent/memory', 'Memory'], ['/agent/secrets', 'Secrets'], ['/', 'Human SPA /']];
const memoryKinds = ['fact', 'preference', 'decision', 'person', 'thread'];
const receiptKey = randomBytes(32);
const receiptProof = (path, values) => createHmac('sha256', receiptKey).update(JSON.stringify([path, values])).digest('hex');
function receiptFrom(url) {
  const values = ['status', 'entityId', 'revision', 'message'].map(name => url.searchParams.get(name));
  const proof = url.searchParams.get('receipt');
  if (!/^[0-9a-f]{64}$/.test(proof ?? '') || !timingSafeEqual(Buffer.from(proof), Buffer.from(receiptProof(url.pathname, values)))) return null;
  return { action: values[0], entityId: values[1], revision: values[2], message: values[3] };
}
function page(req, res, url, status, { title, endpoint, state, content, authenticatedUser, canonicalPath, error }) {
  const receipt = error ?? receiptFrom(url);
  const banner = error?.status ? `<div role="alert" class="banner banner-err">${dl([['status', error.status], ['message', error.message]])}</div>` :
    receipt ? `<div role="${error ? 'alert' : 'status'}" class="banner banner-${error ? 'err' : 'ok'}" data-action="${esc(receipt.action)}" data-entity-id="${esc(receipt.entityId)}" data-revision="${esc(receipt.revision)}">${dl([
    ['action', receipt.action], ['entityId', receipt.entityId], ['revision', receipt.revision], ['message', receipt.message],
  ])}</div>` : '';
  const refresh = new URL(url);
  if (canonicalPath) refresh.pathname = canonicalPath;
  if (refresh.searchParams.has('receipt')) for (const name of ['status', 'entityId', 'revision', 'message', 'receipt']) refresh.searchParams.delete(name);
  // A no-referrer document submits native POST forms with Origin: null in
  // Chromium. Keep the real Origin on same-origin forms, never on external links.
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': agentCsp, 'Referrer-Policy': 'same-origin',
    ...(!req.complete ? { Connection: 'close' } : {}) });
  res.end(`<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} | Relay Agent Console</title><link rel="stylesheet" href="/assets/agent.css"><script type="module" src="/assets/agent.js"></script></head><body><header><strong>Relay Agent Console</strong>${authenticatedUser ? `<p>Signed in as ${esc(authenticatedUser)}</p>` : ''}<nav aria-label="Console">${[...nav, [refresh.pathname + refresh.search, 'Refresh view'], [endpoint, 'View JSON']].map(([url, label]) => link(url, label)).join('')}</nav></header><main>${banner}<h1>${esc(title)}</h1>${content}</main><script type="application/json" id="relay-state">${json(state)}</script></body></html>`);
}

const agentOptions = (agents, allContext = false) => agents.map(agent => [agent.id, `${agentName(agent)} — ${agent.mode} · ${agent.nodeName} · ${agent.availabilityLabel}${allContext ? ` · ${agent.directory ?? '—'}` : ''}`]);
const findTask = value => form('GET', '/agent/tasks', input('q', 'Search query', value, 'type="search"') + button('Find tasks'), true);
const taskRows = (items, board) => items.map(task => {
  const parent = board.tasks.find(item => item.id === task.parentId);
  return [esc(ref(task)), esc(task.id), parent ? link(taskPath(parent), `Parent ${ref(parent)} of ${ref(task)}`) : esc(task.parentId ?? '—'),
    link(taskPath(task), `Open task ${ref(task)} — ${task.title}`), esc(task.assigneeAgentName || task.responsibleName || 'You'),
    esc([task.status, task.attentionLabel].filter(Boolean).join(' · ')), esc(sast(task.updatedAt))];
});
const taskTable = (items, board, className) => table(['Ref', 'Task ID', 'Parent', 'Title', 'Assignee', 'Status / Attention', 'Updated (SAST)'], taskRows(items, board), className);
const revision = value => hidden('expectedRevision', value);
const names = values => values?.join(', ') || '—';

function secretsPolicyForm(agent) {
  const policy = agent.secretsPolicy, action = `${agentPath(agent.id)}/secrets-policy`;
  return `<section><h2>Secrets policy</h2>${policy ? dl(secretsPolicyFields.map(([name, label]) => [label, names(policy[name])])) : '<p>Deny all</p>'}
    <details><summary>Edit secrets policy</summary>${form('POST', action, key() + revision(agent.revision) + hidden('operation', 'save') +
      secretsPolicyInputs(policy).map(field => field.textarea ? textarea(field.name, field.name, field.label, field.value, 'maxlength="8256"') :
        input(field.name, field.label, field.value, 'maxlength="8256"')).join('') + button('Save policy'))}
    ${form('POST', action, key() + revision(agent.revision) + hidden('operation', 'clear') + button('Deny all (clear)'))}</details></section>`;
}

async function secretsView(api, req, board, params) {
  const title = 'Secrets', canonicalPath = '/agent/secrets';
  if (!board.features?.secretsBroker) return { title, endpoint: '/api/board', state: { available: false }, content: `<p>${esc(secretsUnavailable)}</p>` };
  // Empty form controls mean "all". Preserve duplicates so the API rejects them.
  const query = new URLSearchParams([...params].filter(([name, value]) => value || params.getAll(name).length > 1 ||
    !['decision', 'mode', 'key', 'agentId'].includes(name)));
  const auditPath = withSearch('secrets/audit', query);
  const audit = await api.read(req, apiUrl(auditPath));
  let metadata;
  try { metadata = await api.read(req, apiUrl('secrets')); }
  catch (error) { if (error.code !== 'secrets_unavailable') throw error; }
  const agents = new Map(board.agents.map(agent => [agent.id, agentName(agent)]));
  const filter = form('GET', canonicalPath,
    select('decision', 'decision', 'Decision', [['', 'All'], ...auditDecisions], query.get('decision') ?? '') +
    select('mode', 'mode', 'Mode', [['', 'All'], ...auditModes], query.get('mode') ?? '') +
    input('key', 'Secret key', query.get('key'), 'maxlength="128"') + input('agentId', 'Agent ID', query.get('agentId'), 'maxlength="256"') + button('Apply filters'), true);
  const next = new URLSearchParams(query);
  if (audit.nextCursor) next.set('cursor', audit.nextCursor);
  const selectedAgent = board.agents.find(agent => agent.id === query.get('agentId'));
  return { title, canonicalPath, endpoint: `/api/${auditPath}`, state: { metadata: metadata?.items ?? [], audit }, content:
    `<p>${esc(secretValuesNotice)}</p><h2>Configured secrets</h2>${metadata ? table(['Key', 'Project', 'Field names', 'Allowed origins', 'TOTP fields', 'Has note', 'Format status'],
      metadata.items.map(item => [esc(item.key), esc(item.projectName ?? '—'), esc(names(item.fields)), esc(names(item.allowedOrigins)), esc(names(item.totpFields)),
        item.hasNote ? 'Yes' : 'No', item.invalidFormat ? '<strong>Invalid format</strong>' : 'Valid'])) : '<p role="status">Secret metadata is temporarily unavailable.</p>'}
    <h2>Audit log</h2>${filter}<p>${link(canonicalPath, 'Reset filters')}</p>${table(['ID', 'Timestamp (SAST)', 'Actor', 'Agent', 'Node', 'Secret key', 'Project', 'Mode', 'Fields', 'Origin', 'Reason', 'Decision'],
      audit.items.map(item => [esc(item.id), esc(sast(item.at)), esc(`${item.actorType}: ${item.actorId}`), item.agentId ?
        agents.has(item.agentId) ? link(agentPath(item.agentId), agents.get(item.agentId)) : esc(item.agentId) : 'Owner CLI',
      ...[item.nodeId, item.key, item.project, item.mode, names(item.fields), item.origin, item.reason, item.decision].map(value => esc(value ?? '—'))]))}
    ${audit.nextCursor ? `<p>${link(withSearch(canonicalPath, next), 'Next page')}</p>` : ''}
    ${selectedAgent ? secretsPolicyForm(selectedAgent) :
      `<p>${link('/agent/agents', 'Choose an agent to edit its secrets policy')}</p>`}` };
}

function taskDetail(detail, board, values, operation) {
  const { task, comments, attachments, subtasks, executions } = detail;
  const reference = ref(task), parent = board.tasks.find(item => item.id === task.parentId);
  const running = executions.find(e => !['completed', 'cancelled', 'rejected', 'failed'].includes(e.state));
  const assign = operation === 'assign' ? values : {}, status = operation === 'status' ? values : {}, comment = operation === 'comments' ? values : {};
  const base = taskPath(task);
  const markdown = canonicalMarkdown(detail);
  // Approximate wrapping at a narrow width for browsers without field-sizing or JS.
  const markdownRows = Math.max(10, markdown.split(/\r\n?|\n/).reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / 40)), 0) + 2);
  return `${link('/agent/tasks', 'Back to tasks')}${dl([['Ref', reference], ['Task ID', task.id], ['Revision', task.revision], ['Status', task.status],
    ['Attention', [task.attentionLabel, task.blocked?.owner, task.blocked?.action].filter(Boolean).join(' · ') || '—'],
    ['Responsible', task.responsibleName ?? task.responsibleUserId], ['Active assignee', task.assigneeAgentName], ['Active execution', running && `${running.id} · ${running.state}`],
    ['Parent', parent ? `${ref(parent)} · ${parent.title}` : task.parentId], ['Created (SAST)', sast(task.createdAt)], ['Updated (SAST)', sast(task.updatedAt)]])}
    ${parent ? link(taskPath(parent), `Open parent ${ref(parent)} of ${reference}`) : ''}
    <section><h2>Description</h2>${prose(task.description)}</section>
    <section><h2>Canonical Markdown</h2><button type="button" data-copy-target="task-markdown-copy">Copy task ${esc(reference)} + comments to clipboard</button> <span role="status" id="copy-status"></span><textarea id="task-markdown-copy" class="copy-textarea" readonly rows="${markdownRows}" aria-label="Canonical Markdown for ${esc(reference)}">\n${esc(markdown)}</textarea></section>
    ${subtasks.length ? `<section><h2>Subtasks</h2>${taskTable(subtasks, board, 'subtasks')}</section>` : ''}
    <section><h2>Attachments</h2>${table(['Filename', 'MIME', 'Size', 'SHA-256', 'State', 'Actions'], attachments.map(item => {
      const url = `/api/tasks/${encodeEntitySegment(task.id)}/attachments/${encodeEntitySegment(item.id)}/content`;
      const filename = item.name.replace(/[\x00-\x1f\x7f/\\]/g, '_');
      return [esc(item.name), esc(item.mimeType), `${esc(item.size)} bytes`, esc(item.sha256), esc(item.state), item.state === 'active' ?
        `<a href="${esc(url)}" download="${esc(filename)}">${esc(`Download ${item.name} (${reference})`)}</a>${canPreviewAttachment(item) ? ` · ${link(`${url}?inline=1`, `Preview ${item.name} (${reference})`)}` : ''}` : '—'];
    }), 'attachments')}</section>
    <section><h2>Assign / Hand back</h2>${form('POST', `${base}/assign`, revision(task.revision) + select('agentId', 'agentId', 'Assignee', [['human', 'You (human handback)'], ...agentOptions(board.agents, true)], assign.agentId ?? task.assigneeAgentId ?? 'human') +
      textarea('instructions', 'instructions', 'Handover instructions', assign.instructions) + button(`Assign ${reference}`))}</section>
    <section><h2>Update status</h2>${form('POST', `${base}/status`, revision(task.revision) + select('status', 'status', 'Status', statuses, status.status ?? task.status) +
      select('waitingOn', 'waitingOn', 'Blocked waiting on', [['', 'Not specified'], ['me', 'Me'], ['board', 'Board']], status.waitingOn ?? task.blocked?.owner ?? '') +
      input('requiredAction', 'Required action', status.requiredAction ?? task.blocked?.action, 'maxlength="2000"') + textarea('status-comment', 'comment', 'Comment', status.comment, 'maxlength="16000"') + button(`Update status for ${reference}`))}</section>
    <section><h2>Comments</h2>${comments.length ? `<ol class="records">${comments.map(comment => `<li><strong>${esc(comment.sender.name)}</strong> · <time>${esc(sast(comment.createdAt))}</time>${prose(comment.body)}</li>`).join('')}</ol>` : '<p>No comments yet.</p>'}
    ${form('POST', `${base}/comments`, key(comment) + textarea('comment-body', 'body', 'Comment body', comment.body, 'required maxlength="16000"') + button(`Add comment to ${reference}`))}</section>`;
}

const mark = (item, back) => form('POST', `/agent/inbox/${encodeEntitySegment(item.id)}/read`, revision(item.revision) + (back ? hidden('returnTo', back) : '') + button(`Mark read (${item.entityId})`), true);
function inbox(items, board, values, failedId) {
  return items.length ? `<ol class="records">${items.map(item => {
    const id = enc(item.entityId), v = item.id === failedId ? values : {};
    const target = `/agent/inbox/${encodeEntitySegment(item.id)}/decide`;
    let action = '';
    if (!item.disabled && item.kind === 'question') action = form('POST', target, revision(item.revision) + textarea(`answer-${id}`, 'body', `Answer for ${item.entityId}`, v.body, 'required maxlength="4000"') + button(`Answer question ${item.entityId}`));
    else if (!item.disabled && item.kind === 'review') action = form('POST', target, revision(item.revision) + select(`decision-${id}`, 'decision', `Decision for ${item.entityId}`, [['accept', 'Accept'], ['reject', 'Reject']], v.decision) + textarea(`reason-${id}`, 'reason', `Reason for ${item.entityId}`, v.reason, 'required maxlength="4000"') + button(`Review candidate ${item.entityId}`));
    else if (['owner_message', 'run_result', 'reminder'].includes(item.kind)) action = mark(item);
    const task = item.taskId && (board.tasks.find(task => task.id === item.taskId) ?? { id: item.taskId });
    return `<li><h2>${esc(item.kind.replaceAll('_', ' '))} · ${esc(item.title || item.entityId)}</h2>${dl([['ID', item.entityId], ['From', item.from], ['State', item.stateLabel], ['Candidate', item.candidate], ['Timestamp (SAST)', sast(item.createdAt)]])}${task ? link(taskPath(task), `Open task ${ref(task)} for ${item.entityId}`) : ''}${prose(item.summary)}${item.context ? prose(item.context) : ''}${action}</li>`;
  }).join('')}</ol>` : '<p>Inbox is clear.</p>';
}

function messageTable(items, back) {
  const party = (name, id) => esc(name && id ? `${name} (${id})` : name || id || '—');
  return table(['Timestamp (SAST)', 'Direction', 'From', 'To', 'Message ID', 'State', 'Subject', 'Body', 'Actions'], items.map(item => [esc(sast(item.createdAt)),
    esc(({ from_agent: 'From agent', to_agent: 'To agent', peer: 'Peer' })[item.direction]), party(item.senderName, item.senderAgentId),
    party(item.recipientName, item.recipientAgentId), esc(item.id), esc(item.state), esc(item.subject), prose(item.body),
    item.source === 'owner_message' && item.state === 'unread' ? mark({ ...item, entityId: item.id, id: `owner-message:${item.id}` }, back) : '—']));
}

const apiUrl = path => new URL(`/api/${path}`, 'http://relay');
const withSearch = (path, params) => `${path}${params.size ? `?${params}` : ''}`;
const allowedSearch = (params, names) => new URLSearchParams(names.filter(name => params.has(name)).map(name => [name, params.get(name)]));
function readableError(error) { return error instanceof RelayError && (error.status < 500 || error.code === 'maintenance') ? error.message : 'Web console request failed'; }

async function view(api, req, pathname, params, values = {}, operation, failedId) {
  const read = path => api.read(req, apiUrl(path));
  const board = await read('board');
  const base = { authenticatedUser: board.authenticatedUser };
  const exact = pathname.split('/').slice(2).map(decodeWebSegment);
  const [section, id, sub, ...extra] = exact;
  if (pathname === '/agent') {
    const counts = { 'Open tasks': board.tasks.filter(task => !closed(task)).length, Active: board.tasks.filter(task => task.status === 'in_progress').length,
      Blocked: board.tasks.filter(task => task.status === 'blocked').length, 'In review': board.tasks.filter(task => task.status === 'in_review').length,
      'Enrolled agents': board.agents.length, 'Unread inbox items': board.inbox.length };
    return { ...base, title: 'Command Home', endpoint: '/api/board', state: { counts, ...base }, content: `${dl(Object.entries(counts))}<h2>Find work</h2>${findTask()}` };
  }
  if (section === 'tasks' && !sub && !extra.length) {
    if (!id) {
      const query = allowedSearch(params, ['q', 'status', 'assignee', 'includeDone', 'limit']);
      const path = withSearch('tasks', query), state = await read(path);
      return { ...base, title: 'Find Tasks', endpoint: `/api/${path}`, state, content: form('GET', '/agent/tasks', input('q', 'Search query', query.get('q'), 'type="search"') +
        select('status', 'status', 'Status', [['', 'All'], ...statuses], query.get('status') ?? '') +
        select('assignee', 'assignee', 'Assignee', [['', 'All'], ['human', 'Human'], ...board.agents.map(agent => [agent.id, agentName(agent)])], query.get('assignee') ?? '') +
        `<label><input type="checkbox" name="includeDone" value="1"${['1', 'true'].includes(query.get('includeDone')) ? ' checked' : ''}> Include done/cancelled</label>` + button('Apply filters'), true) +
         `<p>${link('/agent/tasks', 'Reset')}</p><p>Showing ${state.items.length} of ${state.counts.matching} matching tasks.</p>${taskTable(state.items, board)}` };
    }
    if (pathname === '/agent/tasks/new') {
      const agents = board.agents.filter(agent => agent.mode === 'interactive');
      const parents = parentTaskOptions(board.tasks);
      return { ...base, title: 'Create Task', endpoint: '/api/agents?mode=interactive', state: { agents }, content: form('POST', '/agent/tasks/new', key(values) +
        input('title', 'Title', values.title, 'required maxlength="512"') + textarea('description', 'description', 'Description', values.description) +
        select('parentId', 'parentId', 'Parent task', parents, parents.some(([id]) => id === values.parentId) ? values.parentId : '') +
        select('status', 'status', 'Initial status', ['todo', 'backlog'], values.status ?? 'todo') +
        select('assignAgentId', 'assignAgentId', 'Assign to agent', [['', 'Unassigned / You'], ...agentOptions(agents)], values.assignAgentId ?? '') +
        textarea('instructions', 'instructions', 'Handover instructions', values.instructions) + button('Create task')) };
    }
    const state = await read(`tasks/${encodeEntitySegment(id)}`);
    return { ...base, title: `${ref(state.task)} · ${state.task.title}`, endpoint: `/api/tasks/${encodeEntitySegment(state.task.id)}`, canonicalPath: taskPath(state.task),
      state, content: taskDetail(state, board, values, operation) };
  }
  if (section === 'agents' && !id && !sub && !extra.length) {
    const query = allowedSearch(params, ['nodeId', 'mode', 'availability']), path = withSearch('agents', query), state = await read(path);
    return { ...base, title: 'Agent Directory', endpoint: `/api/${path}`, state, content: form('GET', '/agent/agents',
      select('nodeId', 'nodeId', 'Node', [['', 'All'], ...board.nodes.map(node => [node.id, node.name])], query.get('nodeId') ?? '') +
      select('mode', 'mode', 'Mode', [['', 'All'], 'interactive', 'headless'], query.get('mode') ?? '') +
      select('availability', 'availability', 'Availability', [['', 'All'], 'available', 'busy', 'present', 'offline', 'unknown'], query.get('availability') ?? '') + button('Apply filters'), true) +
      table(['Agent ID', 'Name', 'Node', 'Workspace', 'Mode', 'Availability', 'Last seen (SAST)', 'Active tasks', 'Actions'], state.items.map(agent => [
        link(agentPath(agent.id), agent.id), esc(agentName(agent)), esc(`${agent.nodeName} (${agent.locality})`), esc(agent.directory), esc(agent.mode), esc(agent.availabilityLabel), esc(sast(agent.lastSeenAt)),
        esc(agent.activeTaskIds.length), `${link(agentMessages(agent.id), `Messages (${agentName(agent)}) · ${agent.id}`)} · ${link(`/agent/tasks?assignee=${enc(agent.id)}`, `Tasks (${agentName(agent)}) · ${agent.id}`)}${
          matrixLabel(agent, state.matrixGateway) ? `<p>${esc(matrixLabel(agent, state.matrixGateway))}</p>` : ''}${matrixForm(agent, state.matrixGateway)}`])) };
  }
  if (section === 'agents' && id && !sub && !extra.length) {
    const path = `agents/${encodeEntitySegment(id)}`, state = await read(path);
    const { agent, matrixGateway } = state;
    const matrix = matrixLabel(agent, matrixGateway);
    const retry = operation === 'remote' && failedId === id && values.enabled === String(!agent.remote) && validKey(values.key) ? values : {};
    return { ...base, title: agentName(agent), endpoint: `/api/${path}`, state, content: `${link('/agent/agents', 'Back to agents')}${
      dl([['Agent ID', agent.id], ['Node', agent.nodeName], ['Workspace', agent.directory], ['Mode', agent.mode], ['Availability', agent.availabilityLabel]])}${
      matrix ? `<p>${esc(matrix)}</p>` : ''}${matrixForm(agent, matrixGateway, retry)}<p>${link(agentMessages(id), 'Messages')}</p>${secretsPolicyForm(agent)}` };
  }
  if ((section === 'messages' && !id && !sub || section === 'agents' && id && sub === 'messages') && !extra.length) {
    const specific = section === 'agents', order = params.get('order') === 'asc' ? 'asc' : 'desc';
    const query = new URLSearchParams({ order });
    const agentId = specific ? id : params.get('agentId');
    if (agentId) query.set('agentId', agentId);
    const agent = specific ? board.agents.find(agent => agent.id === id) : null;
    requireValue(!specific || agent, 'not_found', 'Unknown agent', 404);
    const path = withSearch('messages', query), state = await read(path);
    const canonicalPath = specific ? agentMessages(agent.id) : pathname;
    const formFilter = form('GET', canonicalPath, (specific ? '' : select('agentId', 'agentId', 'Agent', [['', 'All agents'], ...board.agents.map(agent => [agent.id, agentName(agent)])], agentId ?? '')) +
      select('order', 'order', 'Message order', [['desc', 'Newest first'], ['asc', 'Oldest first']], order) + button('Apply filters'), true);
    const compose = !agent ? `<ul>${board.agents.map(agent => `<li>${link(agentMessages(agent.id), `Messages for ${agentName(agent)} (${agent.id})`)}</li>`).join('')}</ul>` :
      dl([['Agent ID', agent.id], ['Name', agentName(agent)], ['Node', agent.nodeName], ['Mode', agent.mode], ['Availability', agent.availabilityLabel]]) +
      (canMessage(agent) ? form('POST', canonicalPath, key(values) + input('subject', 'Subject', values.subject, 'maxlength="256"') +
        select('kind', 'kind', 'Kind', ['message', 'status'], values.kind ?? 'message') + select('replyPolicy', 'replyPolicy', 'Reply policy', ['none', 'once', 'open'], values.replyPolicy ?? 'none') +
        textarea('message-body', 'body', 'Message body', values.body, 'required maxlength="16000"') + button(`Send message to ${agentName(agent)}`)) : '<p>Direct owner messaging requires a bound receiving chat.</p>');
    const back = withSearch(canonicalPath, specific ? new URLSearchParams({ order }) : query);
    return { ...base, title: agent ? `Messages for ${agentName(agent)}` : 'Global Messages', endpoint: `/api/${path}`, canonicalPath,
      state: { ...state, ...(agent && { agent }) }, content: compose + formFilter + messageTable(state.items, back) };
  }
  if (section === 'inbox' && !id && !sub && !extra.length) {
    const state = await read('inbox');
    return { ...base, title: 'Actionable Inbox', endpoint: '/api/inbox', state, content: inbox(state.items, board, values, failedId) };
  }
  if (pathname === '/agent/secrets') return { ...base, ...await secretsView(api, req, board, params) };
  if (pathname === '/agent/memory') {
    if (!board.features?.operationalMemory) return { ...base, title: 'Memory', endpoint: '/api/board', state: { available: false }, content: '<p>Memory is unavailable on this backend.</p>' };
    const query = allowedSearch(params, ['q', 'scope', 'kind', 'status', 'pinnedOnly', 'limit', 'cursor']);
    // Signed action receipts also use a status parameter, which is not a filter.
    if (receiptFrom(new URL(withSearch(pathname, params), 'http://relay'))) query.delete('status');
    const path = withSearch('memories', query), state = await read(path);
    const filters = form('GET', pathname, input('q', 'Search memory', query.get('q'), 'type="search" maxlength="4096"') +
      select('filter-scope', 'scope', 'Scope', [['', 'All'], 'owner', 'agent:*', 'domain:*', 'task:*'], query.get('scope') ?? '') +
      select('filter-kind', 'kind', 'Kind', [['', 'All'], ...memoryKinds], query.get('kind') ?? '') +
      select('filter-status', 'status', 'Status', ['all', 'active', 'proposed'], query.get('status') ?? 'all') +
      `<label><input type="checkbox" name="pinnedOnly" value="1"${['1', 'true'].includes(query.get('pinnedOnly')) ? ' checked' : ''}> Pinned only</label>` + button('Apply filters'), true);
    const create = form('POST', '/agent/memory', input('scope', 'Scope', values.scope ?? 'owner', 'required maxlength="262"') +
      input('key', 'Key (optional)', values.key) + select('kind', 'kind', 'Kind', memoryKinds, values.kind ?? 'fact') +
      select('status', 'status', 'Status', ['active', 'proposed'], values.status ?? 'active') +
      textarea('memory-content', 'content', 'Content', values.content, 'required maxlength="500"') + input('tags', 'Tags (comma-separated)', values.tags) +
      input('expiresAt', 'Expires at (optional ISO 8601)', values.expiresAt) +
      `<label><input type="checkbox" name="pinned" value="1"${values.pinned === '1' ? ' checked' : ''}> Pinned</label>` + button('Create memory'));
    const rows = state.items.map(item => {
      const base = `/agent/memory/${encodeEntitySegment(item.id)}`;
      return `<article><h3>${esc(item.key ?? item.id)}</h3>${dl([['Scope', item.scope], ['Kind', item.kind], ['Status', item.status],
        ['Pinned', item.pinned ? 'Yes' : 'No'], ['Tags', item.tags.join(', ')], ['Updated', sast(item.updatedAt)]])}${prose(item.content)}` +
        (item.status === 'proposed' ? form('POST', `${base}/approve`, button('Approve')) : '') +
        form('POST', `${base}/pin`, hidden('pinned', item.pinned ? '0' : '1') + button(item.pinned ? 'Unpin' : 'Pin')) +
        form('POST', `${base}/delete`, '<label><input type="checkbox" name="confirm" value="1" required> Confirm deletion</label>' + button('Delete')) + '</article>';
    });
    const next = new URLSearchParams(query);
    if (state.nextCursor) next.set('cursor', state.nextCursor);
    return { ...base, title: 'Memory', endpoint: `/api/${path}`, state, content: filters + '<h2>New memory</h2>' + create + '<h2>Memories</h2>' +
      (rows.join('') || '<p>No matching memories.</p>') + (state.nextCursor ? `<p>${link(withSearch(pathname, next), 'Next page')}</p>` : '') };
  }
  throw new RelayError('not_found', 'Unknown agent console route', 404);
}

async function readForm(req) {
  requireValue(req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/x-www-form-urlencoded', 'invalid_form', 'URL-encoded form required', 415);
  const max = 128 * 1024, chunks = [];
  const check = size => requireValue(size <= max, 'request_too_large', 'Form exceeds 128 KiB', 413);
  let size = 0;
  check(Number(req.headers['content-length'] ?? 0));
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    check(size);
    chunks.push(chunk);
  }
  const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  requireValue(params.size <= 32 && new Set(params.keys()).size === params.size, 'invalid_form', 'Use unique form fields');
  return Object.fromEntries(params);
}
const exactRevision = values => {
  if (values.expectedRevision === undefined) return {};
  const rev = Number(values.expectedRevision);
  requireValue(/^\d+$/.test(values.expectedRevision) && Number.isSafeInteger(rev), 'invalid_form', 'Invalid revision');
  return { expectedRevision: rev };
};
function requireKey(values) { requireValue(validKey(values.key), 'invalid_key', 'A form idempotency key is required'); return values.key; }
function localMessageReturn(value) {
  const match = /^(\/agent\/(?:messages|agents\/([^/\\?#]+)\/messages))(\?[^#]*)?$/.exec(value ?? '');
  if (!match) return '/agent/inbox';
  const parsed = new URL(value, 'http://relay');
  if (parsed.pathname !== match[1]) return '/agent/inbox';
  try { return withSearch(match[2] ? agentMessages(decodeWebSegment(match[2])) : match[1], allowedSearch(parsed.searchParams, ['agentId', 'order'])); }
  catch { return '/agent/inbox'; }
}

export async function handleAgentHtml(req, res, url, api) {
  let values = {}, operation = req.method === 'GET' ? 'read' : 'submit', entityId = '', returnTo = url.pathname;
  try {
    if (req.method === 'GET') return page(req, res, url, 200, await view(api, req, url.pathname, url.searchParams));
    requireValue(req.method === 'POST', 'method_not_allowed', 'Use GET or POST', 405);
    const task = /^\/agent\/tasks\/([^/]+)\/(assign|handback|status|comments)$/.exec(url.pathname);
    const agent = /^\/agent\/agents\/([^/]+)\/(messages|remote|secrets-policy)$/.exec(url.pathname);
    const item = /^\/agent\/inbox\/([^/]+)\/(read|decide)$/.exec(url.pathname);
    const memory = /^\/agent\/memory\/([^/]+)\/(approve|pin|delete)$/.exec(url.pathname);
    let endpoint, body, result, receiptEntity;
    if (url.pathname === '/agent/tasks/new') {
      operation = 'create'; endpoint = 'tasks';
      values = await readForm(req);
      const status = values.status || 'todo';
      requireValue(['todo', 'backlog'].includes(status), 'invalid_form', 'Initial status must be todo or backlog');
      if (values.assignAgentId) {
        const { items } = await api.read(req, apiUrl('agents?mode=interactive'));
        requireValue(items.some(agent => agent.id === values.assignAgentId), 'invalid_form', 'Choose an enrolled interactive agent');
      }
      body = { title: values.title, description: values.description, status, key: requireKey(values), ...(values.parentId && { parentId: values.parentId }),
        ...(values.assignAgentId && { assignAgentId: values.assignAgentId }), ...(values.instructions?.trim() && { instructions: values.instructions }) };
    } else if (task) {
      operation = task[2]; entityId = decodeWebSegment(task[1]);
      returnTo = taskPath({ id: entityId }); endpoint = `tasks/${encodeEntitySegment(entityId)}/${operation}`;
      values = await readForm(req);
      body = exactRevision(values);
      if (operation === 'assign') Object.assign(body, { agentId: values.agentId, ...(values.instructions?.trim() && { instructions: values.instructions }) });
      if (operation === 'status') {
        requireValue(!values.waitingOn || ['me', 'board'].includes(values.waitingOn), 'invalid_form', 'Blocked waiting on must be Me or Board');
        Object.assign(body, { status: values.status, ...(values.comment?.trim() && { comment: values.comment }),
          ...(values.status === 'blocked' && { blocked: { ...(values.waitingOn && { owner: values.waitingOn }), ...(values.requiredAction?.trim() && { action: values.requiredAction }) } }) });
      }
      if (operation === 'comments') body = { key: requireKey(values), body: values.body };
    } else if (agent) {
      operation = agent[2] === 'messages' ? 'message' : agent[2]; entityId = decodeWebSegment(agent[1]);
      returnTo = operation === 'message' ? agentMessages(entityId) : agentPath(entityId); endpoint = `agents/${encodeEntitySegment(entityId)}/${agent[2]}`;
      values = await readForm(req);
      if (operation === 'secrets-policy') {
        // The shared Web API handles revision fencing and policy auditing for both consoles.
        const { expectedRevision } = exactRevision(values);
        requireValue(expectedRevision !== undefined && ['save', 'clear'].includes(values.operation) &&
          Object.keys(values).every(field => ['key', 'operation', 'expectedRevision', ...secretsPolicyFields.map(([name]) => name)].includes(field)),
        'invalid_form', 'Invalid secrets policy form');
        body = { key: requireKey(values), expectedRevision, secretsPolicy: values.operation === 'clear' ? null : parseSecretsPolicyInputs(values) };
      } else if (operation === 'remote') {
        requireValue(Object.keys(values).every(field => ['key', 'enabled'].includes(field)) && ['true', 'false'].includes(values.enabled),
          'invalid_form', 'Matrix access requires a boolean enabled value');
        body = { key: requireKey(values), enabled: values.enabled === 'true' };
      } else body = { key: requireKey(values), body: values.body, ...(values.subject?.trim() && { subject: values.subject }), kind: values.kind || 'message', replyPolicy: values.replyPolicy || 'none' };
    } else if (url.pathname === '/agent/memory' || memory) {
      returnTo = '/agent/memory';
      operation = `memory-${memory?.[2] ?? 'create'}`;
      values = await readForm(req);
      if (!memory) {
        endpoint = 'memories';
        body = { scope: values.scope, key: values.key?.trim() || null, kind: values.kind, status: values.status || 'active',
          content: values.content, tags: (values.tags ?? '').split(',').map(tag => tag.trim()).filter(Boolean), pinned: values.pinned === '1', expiresAt: values.expiresAt?.trim() || null };
      } else {
        entityId = decodeWebSegment(memory[1]);
        endpoint = `memories/${encodeEntitySegment(entityId)}/${memory[2] === 'delete' ? 'delete' : 'update'}`;
        if (memory[2] === 'delete') {
          requireValue(values.confirm === '1', 'invalid_form', 'Confirm memory deletion');
          body = {};
        } else if (memory[2] === 'approve') body = { status: 'active' };
        else {
          requireValue(['1', '0'].includes(values.pinned), 'invalid_form', 'Pin requires a boolean value');
          body = { pinned: values.pinned === '1' };
        }
      }
    } else if (item) {
      operation = item[2]; entityId = decodeWebSegment(item[1]);
      endpoint = `inbox/${encodeEntitySegment(entityId)}/${operation}`; returnTo = '/agent/inbox';
      values = await readForm(req);
      if (operation === 'read') returnTo = localMessageReturn(values.returnTo);
      body = { ...exactRevision(values), body: values.body, decision: values.decision, reason: values.reason };
    } else throw new RelayError('not_found', 'Unknown agent console form', 404);
    result = await api.mutate(apiUrl(endpoint), body);
    if (result.task) returnTo = taskPath(result.task);
    else if (operation === 'comments') returnTo = taskPath({ id: result.taskId });
    receiptEntity = result.task ?? result.execution ?? result.memory ?? result;
    const target = new URL(returnTo, 'http://relay');
    const receipt = [operation, String(receiptEntity.entityId ?? receiptEntity.id ?? entityId), String(receiptEntity.revision ?? '—'), String(result.message ?? ({ create: 'Task created.', status: 'Task status updated.', comments: 'Comment added.', message: 'Message queued.', assign: 'Task is already with you.', handback: 'Task is already with you.', remote: result.remote ? 'Matrix enabled.' : 'Matrix disabled.',
      'memory-create': 'Memory saved.', 'memory-approve': 'Memory approved.', 'memory-pin': result.pinned ? 'Memory pinned.' : 'Memory unpinned.', 'memory-delete': 'Memory deleted.' })[operation])];
    ['status', 'entityId', 'revision', 'message'].forEach((name, index) => target.searchParams.set(name, receipt[index]));
    target.searchParams.set('receipt', receiptProof(target.pathname, receipt));
    res.writeHead(303, { Location: target.pathname + target.search, 'Cache-Control': 'no-store', 'Content-Security-Policy': agentCsp });
    res.end();
  } catch (error) {
    if (res.destroyed || res.headersSent) return;
    const status = error instanceof RelayError ? error.status : 500;
    const message = readableError(error);
    const target = new URL(returnTo, 'http://relay');
    let data = { title: 'Request failed', endpoint: '/api/board', state: { code: error instanceof RelayError ? error.code : 'internal_error', message }, content: '' };
    if (operation === 'secrets-policy' || url.pathname === '/agent/secrets') {
      const safeTarget = operation === 'secrets-policy' && entityId ? new URL(agentPath(entityId), 'http://relay') : new URL('/agent/secrets', 'http://relay');
      const safeMessage = error.code === 'stale_revision' ? 'The agent changed. Review the current policy and try again.' :
        error.code === 'maintenance' ? 'Backend maintenance is active. Writes are unavailable.' : status < 500 ?
          (operation === 'secrets-policy' ? 'The secrets policy could not be saved. Check the revision and policy fields.' : 'Invalid secrets filters.') : 'Secrets view is unavailable.';
      data.state.message = safeMessage;
      if (operation === 'secrets-policy' && entityId) {
        try { data = await view(api, req, safeTarget.pathname, safeTarget.searchParams); }
        catch { /* Do not reflect the rejected form or a missing agent. */ }
      }
      return page(req, res, safeTarget, status, { ...data, error: { status, message: safeMessage } });
    }
    if (operation.startsWith('memory-')) {
      return page(req, res, target, status, { ...data, endpoint: '/api/memories', error: { status, message } });
    }
    if (req.method === 'POST' && (status < 500 || error.code === 'maintenance')) {
      try { data = await view(api, req, target.pathname, target.searchParams, values, operation, entityId); }
      catch { /* Unknown/stale targets have no form to preserve. */ }
    }
    page(req, res, req.method === 'POST' ? target : url, status, { ...data, error: { action: operation, entityId: entityId || '—', revision: values.expectedRevision ?? '—', message } });
  }
}
