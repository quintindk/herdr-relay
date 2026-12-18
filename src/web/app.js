import { agentName, auditDecisions, auditModes, canMessage, canToggleMatrix, canonicalMarkdown, closed, matrixStatus, parentTaskOptions,
  parseSecretsPolicyInputs, ref, sast, secretsPolicyFields, secretsPolicyInputs, secretsUnavailable, secretValuesNotice, statuses } from './ui-format.js';
import { encodeEntitySegment } from './entity-path.js';
import { loadMemoryRange, memorySelection } from './memory-view.js';

const $ = id => document.getElementById(id);
const enc = encodeURIComponent;
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg', timeStyle: 'medium', hourCycle: 'h23' });
const tabs = ['Tasks', 'Agents', 'Inbox', 'Grants', 'Schedule', 'Memory', 'Secrets'];
const state = { tab: 'Tasks', selected: {}, filter: 'Open', grantSection: 'pending', includeDone: false, folded: new Set(),
  board: null, visible: [], panel: null, connection: 'CONNECTING', drafts: new Map(),
  memory: { status: 'active', scope: '', kind: '', items: [], nextCursor: null, selectedItem: null, pending: false, error: null },
  secrets: { view: 'audit', mode: '', decision: '', items: [], nextCursor: null, pending: false, loaded: false, error: null } };
const creationPanels = ['taskCreate', 'grantCreate', 'scheduleCreate', 'memoryCreate'];
const memoryKinds = ['fact', 'preference', 'decision', 'person', 'thread'];
const filters = { Open: task => !closed(task) || state.includeDone, Active: task => task.status === 'in_progress',
  Blocked: task => task.status === 'blocked', 'In review': task => task.status === 'in_review' };
const attentionNames = { question: 'Question', review: 'Review', owner_message: 'Message', run_result: 'Run result', reminder: 'Reminder' };
const rowTitle = item => item.title || item.entityId || item.id;
const pretty = value => String(value ?? '—').replaceAll('_', ' ');
const conditions = { in_progress: 't-active', blocked: 't-blocked', in_review: 't-review', done: 't-done', active: 't-done',
  question: 't-blocked', review: 't-review', owner_message: 't-active', available: 't-done', busy: 't-active', offline: 't-blocked', proposed: 't-review',
  allowed: 't-done', denied: 't-blocked', error: 't-blocked' };
const selected = () => state.selected[state.tab];
const getAgent = id => state.board.agents.find(agent => agent.id === id);
const shortWorkspace = directory => directory?.split('/').filter(Boolean).at(-1) || 'No workspace';

function e(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name === 'className') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (value !== undefined && value !== null && value !== false) node.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}
const button = (text, onClick, props = {}) => e('button', { type: 'button', onclick: onClick, ...props }, text);
const pill = (text, condition) => e('span', { className: `pill ${conditions[condition] || ''}` }, text);
const p = (text, className = 'prose') => e('p', { className }, text || '—');
const section = (title, ...content) => e('section', {}, e('h2', {}, title), content);
const meta = pairs => e('dl', {}, pairs.map(([term, value]) => e('div', {}, e('dt', {}, term), e('dd', {}, value ?? '—'))));
const record = (...content) => e('div', { className: 'record' }, content);
function feedback(text, error = false) {
  $('feedback').hidden = !text;
  $('feedback').className = error ? 'error' : '';
  $('feedback').textContent = text || '';
}
async function request(path, body, signal) {
  const reply = await fetch(path, body === undefined ? { signal } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await reply.json();
  if (!reply.ok) throw Object.assign(new Error(data.message || `Request failed (${reply.status})`), { status: reply.status });
  return data;
}
const taskUrl = id => `/api/tasks/${encodeEntitySegment(id)}`;
const agentUrl = id => `/api/agents/${encodeEntitySegment(id)}`;
const inboxUrl = id => `/api/inbox/${encodeEntitySegment(id)}`;
const grantUrl = (id, operation = 'decide') => `/api/grants/${encodeEntitySegment(id)}/${operation}`;
const scheduleUrl = id => `/api/schedules/${encodeEntitySegment(id)}`;

function field(name, label, { values, value, textarea, required, max, min, number, checkbox } = {}) {
  const params = { name, required, maxlength: number ? undefined : max };
  const input = values ? e('select', params, values.map(choice => {
    const [v, text] = Array.isArray(choice) ? choice : [choice, pretty(choice)];
    return e('option', { value: v, selected: v === value }, text);
  })) : textarea ? e('textarea', { ...params, rows: 3 }, value) : e('input', { ...params, type: checkbox ? 'checkbox' : number ? 'number' : 'text',
    ...(number && { min, max, step: 1 }),
    value: checkbox ? '1' : value ?? '', checked: checkbox && value });
  return e('label', {}, e('span', {}, label), input);
}
const options = (agents, empty) => [[empty === 'human' ? 'human' : '', empty === 'human' ? 'You (human handback)' : 'None / You'],
  ...agents.map(agent => [agent.id, `${agentName(agent)} · ${agent.mode} · ${agent.nodeName} · ${agent.availabilityLabel}`])];
function form(fields, label, submit, extras = [], draftScope = label, showResult) {
  const action = e('button', { type: 'submit', className: 'accent' }, label);
  const scope = [state.tab, selected(), state.panel];
  const el = e('form', { onsubmit: async event => {
    event.preventDefault();
    if (action.disabled) return;
    action.disabled = true;
    el.setAttribute('aria-busy', 'true');
    const submitted = controls.map(({ key }) => [key, state.drafts.get(key)]);
    feedback('');
    try {
      const data = await submit(Object.fromEntries(new FormData(el, event.submitter)));
      for (const [key, draft] of submitted) if (state.drafts.get(key) === draft) state.drafts.delete(key);
      if (scope[0] === state.tab && scope[1] === selected() && scope[2] === state.panel) {
        if (showResult) { if (el.isConnected) showResult(data); return; }
        if (!controls.some(({ key }) => state.drafts.has(key))) state.panel = null;
        el.toggleAttribute('data-dirty', controls.some(({ key }) => state.drafts.has(key)));
        if (data?.newTask) { state.tab = 'Tasks'; state.filter = 'Open'; state.selected.Tasks = data.newTask; $('search').value = ''; }
        if (data?.grantRequestId) {
          state.grantSection = 'pending'; state.selected.Grants = `request:${data.grantRequestId}`; $('search').value = '';
        }
        if (data?.newMemory && !state.panel) {
          const item = data.newMemory, filter = state.memory;
          if (filter.status !== 'all' && filter.status !== item.status && !(filter.status === 'pinned' && item.pinned)) filter.status = item.status;
          filter.scope = ''; filter.kind = ''; $('search').value = '';
          state.selected.Memory = item.id;
        }
        feedback(data?.message || 'Saved.');
        await reload(true);
      } else if (!showResult) { feedback(data?.message || 'Saved.'); await reload(); }
    } catch (error) { feedback(error.message, true); }
    finally { action.disabled = false; el.removeAttribute('aria-busy'); }
  } }, fields, e('div', { className: 'inline' }, action, extras));
  // Namespace field names by form as well: comments and messages both use `body`.
  // A new record has no entity ID and must not inherit the current selection.
  const entityId = creationPanels.includes(state.panel) ? null : selected();
  const controls = [...el.querySelectorAll('input[name], textarea[name], select[name]')].map(control => {
    const key = `${state.tab}:${enc(entityId ?? '')}:${draftScope}.${control.name}`;
    const property = control.type === 'checkbox' ? 'checked' : 'value';
    const initial = control[property], stored = state.drafts.get(key);
    if (stored && (control.tagName !== 'SELECT' || [...control.options].some(option => option.value === stored.value))) control[property] = stored.value;
    return { control, key, property, initial };
  });
  const dirty = () => el.toggleAttribute('data-dirty', controls.some(({ key }) => state.drafts.has(key)));
  for (const { control, key, property, initial } of controls) {
    const save = () => {
      const value = control[property];
      if (value === initial) state.drafts.delete(key);
      else if (state.drafts.get(key)?.value !== value) state.drafts.set(key, { value });
      dirty();
    };
    control.addEventListener('input', save);
    control.addEventListener('change', save);
  }
  dirty();
  return el;
}
const statusPill = task => pill(task.blocked?.action || (task.actions?.some(a => a.kind === 'question') ? 'Question open' : pretty(task.status)),
  task.actions?.some(a => a.kind === 'question') ? 'question' : task.status);
const unread = item => ['owner_message', 'run_result', 'reminder'].includes(item.kind);
const counts = () => [state.board.tasks.filter(t => !closed(t)).length, state.board.agents.length, state.board.inbox.length,
  state.board.grants.pending.length, state.board.routines.filter(s => !s.cancelled).length, state.board.counts?.memories?.proposed ?? 0];
const match = (...parts) => {
  const query = $('search').value.trim().toLowerCase();
  return !query || parts.some(part => String(part ?? '').toLowerCase().includes(query));
};
const taskMatches = task => match(ref(task), task.id, task.title, task.description, task.assigneeAgentName);
const agentMatches = agent => match(agent.id, agentName(agent), agent.directory, agent.nodeName);
const inboxMatches = item => match(rowTitle(item), item.summary, item.from, item.entityId);
const presenceTone = agent => agent.availability === 'unknown' ? 'unknown' : agent.reportedAvailability;
function highlight() {
  for (const item of $('rows').querySelectorAll('[data-id]')) {
    const is = item.dataset.id === selected();
    item.toggleAttribute('data-selected', is);
    const control = item.matches('button') ? item : item.querySelector('.row-label');
    if (control) is ? control.setAttribute('aria-current', 'true') : control.removeAttribute('aria-current');
  }
}
function select(tab, id, focus = false) {
  const changedTab = state.tab !== tab;
  if (changedTab && (tab === 'Memory' || state.tab === 'Memory')) {
    $('search').value = '';
    invalidateMemory();
    Object.assign(state.memory, { items: [], nextCursor: null, selectedItem: null, error: null, pending: tab === 'Memory' && state.board.features?.operationalMemory });
  }
  if (changedTab && (tab === 'Secrets' || state.tab === 'Secrets')) {
    $('search').value = '';
    clearSecrets(tab === 'Secrets');
  }
  if (id && (changedTab || !state.visible.includes(id))) {
    const { tasks, inbox } = state.board;
    const task = tab === 'Tasks' && tasks.find(item => item.id === id);
    const agent = tab === 'Agents' && getAgent(id);
    const item = tab === 'Inbox' && inbox.find(item => item.id === id);
    if (task && !taskMatches(task) || agent && !agentMatches(agent) || item && !inboxMatches(item)) $('search').value = '';
    if (task) {
      if (!filters[state.filter](task)) { state.filter = 'Open'; if (closed(task)) state.includeDone = true; }
      const seen = new Set([id]);
      for (let parent = task.parentId; parent && !seen.has(parent); parent = tasks.find(item => item.id === parent)?.parentId) {
        seen.add(parent);
        state.folded.delete(parent);
      }
    }
  }
  state.tab = tab;
  if (id !== undefined) {
    state.selected[tab] = id;
    if (tab === 'Memory' && state.memory.selectedItem?.id !== id) state.memory.selectedItem = null;
  }
  state.panel = null;
  if (changedTab || id && !state.visible.includes(id)) paint();
  else { highlight(); paintFleet(); }
  inspect();
  if (changedTab && tab === 'Memory') void refreshMemoryView();
  if (changedTab && tab === 'Secrets') void refreshSecretsView();
  if (focus) $('inspector').focus();
}
function setPanel(name) {
  if (name.startsWith('memory') && !memoryActionsAvailable()) return;
  state.panel = state.panel === name ? null : name;
  inspect();
}
function paintFleet() {
  const { agents, nodes, inbox } = state.board;
  $('fleet-count').textContent = `${agents.length} enrolled · ${nodes.length} nodes`;
  $('attention-count').textContent = `Inbox (${inbox.length})`;
  $('fleet').replaceChildren(...nodes.flatMap(node => [e('div', { className: 'group' }, '● ', node.name, ' ', pill(node.locality?.toUpperCase() ?? 'UNKNOWN')),
    ...agents.filter(agent => agent.nodeId === node.id).map(agent => button([
      e('span', { className: `dot ${conditions[presenceTone(agent)] || ''}`, 'aria-hidden': 'true' }, '●'),
      e('span', {}, e('strong', {}, agentName(agent)), e('br'), e('span', { className: 'small mono' }, `${shortWorkspace(agent.directory)} · ${agent.availabilityLabel}`)),
      pill(agent.mode),
    ], () => select('Agents', agent.id), { className: 'rail-agent', 'aria-current': state.tab === 'Agents' && selected() === agent.id ? 'true' : undefined }))]));
  if (!nodes.length) $('fleet').replaceChildren(p('No nodes enrolled.', 'small'));
  $('attention').replaceChildren(...inbox.slice(0, 4).map(item => button([
    e('span', { className: 'mono small' }, `● ${attentionNames[item.kind] || pretty(item.kind)}`.toUpperCase()),
    e('strong', {}, item.summary || rowTitle(item)), e('span', { className: 'small mono' }, item.from),
  ], () => select('Inbox', item.id), { className: `attention-card ${conditions[item.kind] || ''}`, 'aria-current': state.tab === 'Inbox' && selected() === item.id ? 'true' : undefined })));
  if (!inbox.length) $('attention').replaceChildren(p('Nothing awaiting attention.', 'small'));
}
function taskRows() {
  const { tasks } = state.board;
  const items = tasks.filter(task => filters[state.filter](task) && taskMatches(task));
  const byId = new Map(items.map(task => [task.id, task])), children = new Map(), rendered = new Set();
  const fullKids = new Map();
  for (const task of tasks) if (task.parentId) fullKids.set(task.parentId, (fullKids.get(task.parentId) ?? 0) + 1);
  for (const task of items) {
    const parent = byId.has(task.parentId) ? task.parentId : null;
    children.set(parent, [...children.get(parent) ?? [], task]);
  }
  const rows = [];
  function append(task, guides = '', branch = '', ancestry = []) {
    if (rendered.has(task.id)) return;
    rendered.add(task.id);
    state.visible.push(task.id);
    const nested = children.get(task.id) ?? [], isFolded = state.folded.has(task.id) && !$('search').value.trim();
    const count = fullKids.get(task.id);
    rows.push(e('div', { 'data-id': task.id, className: 'task-row' }, e('div', { className: 'task-main' },
      e('span', { className: 'guides', 'aria-hidden': 'true' }, guides + branch), nested.length ?
        button(isFolded ? '▸' : '▾', () => fold(task.id), { className: 'fold', 'aria-label': `Fold or expand ${ref(task)}`, 'aria-expanded': String(!isFolded) }) : e('span', { className: 'guides', 'aria-hidden': 'true' }, '· '),
      button([e('span', { className: 'ref' }, ref(task)), e('strong', {}, task.title), count && [' ', pill(count)]], () => select('Tasks', task.id), { className: 'row-label', title: task.id })),
    pill(task.assigneeAgentName || task.responsibleName || 'You'), statusPill(task)));
    if (isFolded) {
      const queue = [...nested];
      for (let i = 0; i < queue.length; i++) if (!rendered.has(queue[i].id)) { rendered.add(queue[i].id); queue.push(...children.get(queue[i].id) ?? []); }
      return;
    }
    if (ancestry.length >= 60) return;
    nested.forEach((kid, index) => append(kid, guides + (branch === '├─' ? '│ ' : branch ? '  ' : ''), index === nested.length - 1 ? '└─' : '├─', [...ancestry, task.id]));
  }
  for (const task of children.get(null) ?? []) append(task);
  // Stay usable if imported data contains a broken hierarchy.
  for (const task of items) append(task);
  return [e('div', { className: 'columns' }, e('span', {}, 'Task hierarchy'), e('span', {}, 'Assignee'), e('span', {}, 'Status / Attention')), ...rows];
}
function fold(id) {
  if (!state.board.tasks.some(task => task.parentId === id)) return;
  const before = selected();
  state.folded.has(id) ? state.folded.delete(id) : state.folded.add(id);
  paintRows({ fallback: id });
  if (before !== selected()) select('Tasks', selected());
  $('rows').querySelector(`[data-id="${CSS.escape(id)}"] .fold`)?.focus();
}
function paintRows({ keepSelection = false, fallback } = {}) {
  state.visible = [];
  const row = (item, title, sub, badge) => {
    state.visible.push(item.id);
    return button([e('span', {}, e('strong', {}, title), sub && [' ', e('span', { className: 'small mono' }, sub)]), badge],
      () => select(state.tab, item.id), { className: 'other-row', 'data-id': item.id });
  };
  const board = state.board;
  let rows;
  if (state.tab === 'Tasks') rows = taskRows();
  if (state.tab === 'Agents') rows = board.nodes.flatMap(node => {
    const people = board.agents.filter(agent => agent.nodeId === node.id && agentMatches(agent));
    return people.length ? [e('div', { className: 'group' }, node.name), ...people.map(agent => row(agent, agentName(agent),
      `${agent.directory || 'No workspace'} · ${agent.mode} · ${sast(agent.lastSeenAt)}`, pill(agent.availabilityLabel, presenceTone(agent))))] : [];
  });
  if (state.tab === 'Inbox') rows = board.inbox.filter(inboxMatches).map(item =>
    row(item, rowTitle(item), item.from, pill(attentionNames[item.kind] || pretty(item.kind), item.kind)));
  if (state.tab === 'Grants') rows = board.grants[state.grantSection].filter(item => match(rowTitle(item), item.summary, item.entityId)).map(item =>
    row(item, rowTitle(item), item.summary, pill(pretty(item.stateLabel), item.section === 'pending' ? 'review' : item.section)));
  if (state.tab === 'Schedule') rows = board.routines.filter(item => match(item.id, item.cron, item.target)).map(item =>
    row(item, item.id, `${item.cron} · ${item.timezone}`, pill(item.cancelled ? 'cancelled' : pretty(item.state), item.state)));
  if (state.tab === 'Memory') {
    const create = $('memory-create');
    if (create) create.disabled = !memoryActionsAvailable();
    rows = state.memory.items.map(item => {
      state.visible.push(item.id);
      const preview = item.content.replace(/\s+/gu, ' ');
      return button([e('span', { className: 'memory-main' }, item.key && e('strong', {}, item.key),
        e('span', { className: 'inline' }, pill(item.scope), pill(item.kind), pill(item.status, item.status), item.pinned && pill('Pinned', 'question')),
        e('span', {}, preview.length > 150 ? `${preview.slice(0, 149)}…` : preview),
        e('span', { className: 'small mono' }, [...item.tags, sast(item.updatedAt)].join(' · ')))],
      () => select('Memory', item.id), { className: 'other-row', 'data-id': item.id });
    });
    if (state.memory.nextCursor) rows.push(button('Load more memories', () => refreshMemoryView(state.memory.nextCursor), { className: 'memory-more' }));
  }
  if (state.tab === 'Secrets') {
    const { items, view, nextCursor } = state.secrets;
    rows = (view === 'metadata' ? items.filter(item => match(item.key, item.projectName)) : items).map(item => view === 'audit' ?
      row(item, item.key, [auditAgent(item), item.origin, item.reason, sast(item.at)].filter(Boolean).join(' · '),
        e('span', { className: 'secret-pills' }, pill(item.decision, item.decision), pill(item.mode))) :
      row(item, item.key, [item.projectName, `${item.fields.length} ${item.fields.length === 1 ? 'field' : 'fields'}`].filter(Boolean).join(' · '),
        e('span', { className: 'secret-pills' }, item.totpFields.length > 0 && pill('TOTP'), item.invalidFormat && pill('Invalid format', 'error'))));
    if (nextCursor) rows.push(button('Load more audit records', () => refreshSecretsView(nextCursor), { className: 'memory-more' }));
    if (!state.visible.includes(selected())) state.selected.Secrets = null;
  }
  if (!['Memory', 'Secrets'].includes(state.tab) && !keepSelection && !state.visible.includes(selected())) state.selected[state.tab] = state.visible.includes(fallback) ? fallback : state.visible[0];
  const empty = state.tab === 'Memory' ? !board.features?.operationalMemory ? 'Memory is unavailable on this backend.' :
    state.memory.pending ? 'Loading memories…' : 'No matching memories.' : state.tab === 'Secrets' ? !board.features?.secretsBroker ? secretsUnavailable :
    state.secrets.pending ? 'Loading secrets…' : 'No matching records.' : 'No matching records.';
  const loadError = state.tab === 'Memory' ? state.memory.error : state.tab === 'Secrets' && state.secrets.error;
  $('rows').replaceChildren(...rows, ...(state.visible.length ? [] : [loadError ? e('p', { className: 'empty', role: 'alert' }, loadError) : p(empty, 'empty')]));
  highlight();
}
function paint(options) {
  const values = counts();
  $('views').replaceChildren(...tabs.map((tab, i) => button([tab, tab !== 'Secrets' && (tab !== 'Memory' || values[i] > 0) && pill(values[i], ['Inbox', 'Memory'].includes(tab) && values[i] ? 'blocked' : undefined)],
    () => select(tab), { 'aria-current': state.tab === tab ? 'page' : undefined })));
  const control = (text, action, active) => button(text, action, { 'aria-pressed': active === undefined ? undefined : String(active) });
  let filterControls = [];
  if (state.tab === 'Tasks') filterControls = [
    ...Object.keys(filters).map(filter => control([filter, ' ', e('span', { className: `mono ${conditions[({ Active: 'in_progress', Blocked: 'blocked', 'In review': 'in_review' })[filter]] || ''}` }, state.board.tasks.filter(filters[filter]).length)],
      () => { state.filter = filter; state.panel = null; paint(); inspect(); }, state.filter === filter)),
    control(state.includeDone ? 'h · Hide done' : 'h · Show done', toggleDone, state.includeDone),
    control(state.folded.size ? 'Expand all' : 'Fold all', () => { state.folded = state.folded.size ? new Set() : new Set(state.board.tasks.map(t => t.parentId).filter(Boolean)); paint(); inspect(); }),
  ];
  if (state.tab === 'Grants') filterControls = [...['pending', 'active', 'history'].map(name => control(`${name[0].toUpperCase()+name.slice(1)} ${state.board.grants[name].length}`,
    () => { state.grantSection = name; state.panel = null; paint(); inspect(); }, name === state.grantSection)), control('+ Standing grant', () => setPanel('grantCreate'))];
  if (state.tab === 'Schedule') filterControls = [control('+ Schedule', () => setPanel('scheduleCreate'))];
  if (state.tab === 'Agents') filterControls = [e('span', { className: 'label' }, 'Enrolled fleet · n rename · x delete inactive')];
  if (state.tab === 'Inbox') filterControls = [e('span', { className: 'label' }, 'Actionable inbox · m mark read')];
  if (state.tab === 'Memory' && state.board.features?.operationalMemory) {
    const filter = (name, label, values) => {
      const picker = field(name, label, { values, value: state.memory[name] });
      picker.addEventListener('change', event => { state.memory[name] = event.target.value; queueMemory(); });
      return picker;
    };
    filterControls = [filter('status', 'Status', [['active', 'Active'], ['proposed', 'Proposed'], ['pinned', 'Pinned'], ['all', 'All']]),
      filter('scope', 'Scope', [['', 'All'], 'owner', 'agent:*', 'domain:*', 'task:*']),
      filter('kind', 'Kind', [['', 'All'], ...memoryKinds]), button('+ Memory', () => setPanel('memoryCreate'), { id: 'memory-create', disabled: !memoryActionsAvailable() })];
  }
  if (state.tab === 'Secrets' && state.board.features?.secretsBroker) {
    const { view } = state.secrets;
    filterControls = [['audit', 'Audit log'], ['metadata', 'Configured secrets']].map(([value, name]) =>
      control(name, () => {
        if (state.secrets.view === value) return;
        state.secrets.view = value;
        $('search').value = '';
        clearSecrets(true);
        paint(); inspect(); void refreshSecretsView();
      }, view === value));
    if (view === 'audit') for (const [name, label, values] of [['decision', 'Decision', auditDecisions], ['mode', 'Mode', auditModes.map(mode => [mode, mode])]]) {
      const picker = field(name, label, { values: [['', 'All'], ...values], value: state.secrets[name] });
      picker.addEventListener('change', event => { state.secrets[name] = event.target.value; queueSecrets(); });
      filterControls.push(picker);
    }
  }
  const search = $('search'), searchLabel = state.tab === 'Memory' ? 'Search memory' : state.tab !== 'Secrets' ? 'Search tasks, agents and inbox' :
    state.secrets.view === 'audit' ? 'Exact key, agent name or agent:ID' : 'Search keys and projects';
  search.placeholder = state.tab === 'Secrets' ? `/ ${searchLabel}…` : state.tab === 'Memory' ? '/ Search memory…' : '/ Search tasks, agents, inbox…';
  search.setAttribute('aria-label', searchLabel);
  search.disabled = state.tab === 'Secrets' && !state.board.features?.secretsBroker;
  $('filters').replaceChildren(...filterControls);
  $('user').hidden = !state.board.authenticatedUser;
  $('user').textContent = state.board.authenticatedUser || '';
  $('host-version').textContent = `${location.host} · Relay v${state.board.version}`;
  paintRows(options);
  paintFleet();
}
function toggleDone() {
  state.includeDone = !state.includeDone;
  state.filter = 'Open';
  state.panel = null;
  paint();
  inspect();
}

function compose(agent) {
  const key = crypto.randomUUID();
  return form([field('subject', 'Subject', { max: 256 }), field('kind', 'Kind', { values: ['message', 'status'] }),
    field('replyPolicy', 'Reply policy', { values: ['none', 'once', 'open'] }), field('body', 'Message body', { textarea: true, required: true, max: 16000 })],
  `Send message to ${agentName(agent)}`, async data => {
    if (!data.subject.trim()) delete data.subject;
    await request(`${agentUrl(agent.id)}/messages`, { ...data, key });
    return { message: `Message queued for ${agentName(agent)}.` };
  }, [], `message.${enc(agent.id)}`);
}
function assignmentForm(task) {
  const peers = state.board.agents.filter(agent => !agent.headlessSetupId);
  const collaboration = state.board.collaborationAvailable && peers.length > 1;
  const editor = form([
    field('agentId', 'Assignee', { values: options(state.board.agents, 'human'), value: task.assigneeAgentId || 'human' }),
    field('instructions', 'Handover instructions', { textarea: true, max: 4000 }),
    collaboration && field('peerAgentId', 'Collaboration peer', { values: [['', 'None'], ...peers.map(agent => [agent.id, agentName(agent)])] }),
    collaboration && field('maxRounds', 'Peer round budget', { number: true, min: 1, max: 16, required: true, value: 2 }),
  ], 'Save assignment', data => request(`${taskUrl(task.id)}/assign`, { expectedRevision: task.revision, agentId: data.agentId,
    ...(data.instructions.trim() && { instructions: data.instructions }),
    ...(data.peerAgentId && { collaboration: { peerAgentIds: [data.peerAgentId], maxRounds: Number(data.maxRounds) } }),
  }));
  if (collaboration) {
    const { agentId, peerAgentId, maxRounds } = editor.elements;
    const updatePeers = () => {
      peerAgentId.disabled = !agentId.value || agentId.value === 'human' || Boolean(getAgent(agentId.value)?.headlessSetupId);
      for (const option of peerAgentId.options) option.disabled = option.value === agentId.value;
      if (peerAgentId.selectedOptions[0]?.disabled) { peerAgentId.value = ''; peerAgentId.dispatchEvent(new Event('input')); }
      maxRounds.disabled = peerAgentId.disabled || !peerAgentId.value;
    };
    editor.addEventListener('change', updatePeers);
    updatePeers();
  }
  return editor;
}
function taskInspector(detail) {
  const { task, comments, subtasks, attachments, executions, result, activity } = detail, id = task.id;
  const agent = getAgent(task.assigneeAgentId), current = executions.find(e => !['completed', 'failed', 'cancelled', 'rejected'].includes(e.state));
  const revision = { expectedRevision: task.revision };
  const commentKey = crypto.randomUUID();
  const assign = state.panel === 'assign' && section('Assign / hand back', assignmentForm(task));
  const status = state.panel === 'status' && section('Update status', form([field('status', 'Status', { values: statuses, value: task.status }),
    field('waitingOn', 'Blocked waiting on', { values: [['', 'Not specified'], ['me', 'Me'], ['board', 'Board']], value: task.blocked?.owner }),
    field('action', 'Required action', { value: task.blocked?.action, max: 2000 }), field('comment', 'Comment', { textarea: true, max: 16000 })], 'Update status', data => request(`${taskUrl(id)}/status`, {
    ...revision, status: data.status, ...(data.comment.trim() && { comment: data.comment }), ...(data.status === 'blocked' && { blocked: {
      ...(data.waitingOn && { owner: data.waitingOn }), ...(data.action.trim() && { action: data.action }) } }),
  })));
  const copy = async () => {
    const text = canonicalMarkdown(detail);
    try { await navigator.clipboard.writeText(text); feedback(`Copied ${text.length} characters.`); }
    catch {
      const manual = e('textarea', { readonly: true, rows: 6, 'aria-label': 'Canonical Markdown' }, text);
      $('inspector').append(manual); manual.select();
      try { if (document.execCommand('copy')) { manual.remove(); feedback(`Copied ${text.length} characters.`); return; } } catch { /* selection remains */ }
      feedback('Clipboard unavailable. Markdown selected for manual copy.', true);
    }
  };
  return [e('div', { className: 'inspector-top' }, e('div', { className: 'inline' }, pill(ref(task), 'in_progress'),
    e('span', { className: 'small mono' }, `rev ${task.revision} · ${sast(task.updatedAt)}`)),
  e('div', { className: 'inline' }, button('Assign a', () => setPanel('assign')), button('Status s', () => setPanel('status')))),
  e('h1', {}, task.title), record(meta([['Status', statusPill(task)], ['Assignee', agent ? `${agentName(agent)} · ${agent.nodeName}` : 'You'],
    ['Task ID', task.id], ['Workspace', agent?.directory], ['Created', sast(task.createdAt)], ['Parent', task.parentId && button(
      ref(state.board.tasks.find(parent => parent.id === task.parentId) ?? { id: task.parentId }), () => select('Tasks', task.parentId))]])),
  assign, status,
  current && e('div', { className: 'record execution' }, e('h2', { className: 't-active' }, '● Active execution'),
    p(`${current.id} · ${pretty(current.state)} · ${task.attentionLabel || ''}`),
    e('div', { className: 'inline' }, button('Hand back', () => setPanel('handback')),
      agent && canMessage(agent) && button('Message agent', () => setPanel('message'), { className: 'accent' }))),
  state.panel === 'handback' && form([field('reason', 'Handback reason', { required: true, max: 2000 })], 'Confirm handback', data => request(`${taskUrl(id)}/handback`, { ...revision, reason: data.reason })),
  state.panel === 'message' && agent && compose(agent),
  section('Description', p(task.description)),
  result && section('Result', record(meta([['Candidate', result.candidate], ['Outcome', pretty(result.outcome)]]), p(result.summary))),
  subtasks.length > 0 && section(`Subtasks (${subtasks.filter(closed).length} / ${subtasks.length} closed)`, subtasks.map(child =>
    record(button(`${ref(child)} ${child.title}`, () => select('Tasks', child.id)), ' ', statusPill(child)))),
  attachments.length > 0 && section('Attachments', attachments.map(attachment => {
    const url = `${taskUrl(id)}/attachments/${encodeEntitySegment(attachment.id)}/content`;
    return record(e('strong', {}, attachment.name), p(`${attachment.mimeType} · ${attachment.size} bytes · ${attachment.state}\nSHA-256 ${attachment.sha256}`, 'prose small mono'),
      attachment.state === 'active' && e('div', { className: 'inline' }, e('a', { href: url, download: attachment.name.replace(/[\x00-\x1f\x7f/\\]/g, '_') }, 'Download'),
        (attachment.size <= 1024 * 1024 || /(?:text\/(?:plain|markdown|csv|xml|yaml|x-yaml|x-markdown)|(?:json|xml|yaml|csv|markdown)(?:;|$))/i.test(attachment.mimeType)) && e('a', { href: `${url}?inline=1` }, 'Preview text')));
  })),
  activity?.length > 0 && section('Activity', activity.map(entry => record(p(entry)))),
  section('Comments', comments.map(comment => e('article', { className: 'record comment' }, e('div', { className: 'inline' },
    e('strong', { className: 't-active' }, comment.sender.name), e('time', {}, sast(comment.createdAt))), p(comment.body))),
  form([field('body', 'Comment body', { textarea: true, required: true, max: 16000 })], 'Add comment', data => request(`${taskUrl(id)}/comments`, { key: commentKey, body: data.body }), [button('Copy Markdown', copy)]))];
}
const matrixRequests = new Map();
function matrixButton(agent) {
  const enabled = !agent.remote;
  return button(enabled ? 'Enable Matrix' : 'Disable Matrix', async event => {
    const control = event.currentTarget;
    const pending = matrixRequests.get(agent.id);
    if (pending?.busy) return;
    const key = pending?.enabled === enabled && pending.revision === agent.revision ? pending.key : crypto.randomUUID();
    matrixRequests.set(agent.id, { enabled, key, revision: agent.revision, busy: true });
    control.disabled = true;
    try {
      await request(`${agentUrl(agent.id)}/remote`, { enabled, key });
      matrixRequests.delete(agent.id);
      feedback(`Matrix ${enabled ? 'enabled' : 'disabled'} for ${agentName(agent)}.`);
      await reload(true);
    } catch (error) {
      matrixRequests.get(agent.id).busy = false;
      feedback(error.message, true);
    } finally { control.disabled = false; }
  });
}
function agentInspector({ agent, tasks, deletePreview, matrixGateway }, messages) {
  const id = agent.id;
  const matrix = matrixStatus(agent, matrixGateway);
  return [e('div', { className: 'inspector-top' }, pill(agent.mode), e('div', { className: 'inline' }, button('Rename n', () => setPanel('rename')),
    canToggleMatrix(agent, matrixGateway) && matrixButton(agent),
    deletePreview.eligible && button('Delete x', () => setPanel('agentDelete')))), e('h1', {}, agentName(agent)),
  record(meta([['Agent ID', id], ['Node', `${agent.nodeName} · ${agent.machineName}`], ['Workspace', agent.directory],
    ['Availability', e('span', { 'data-presence': 'availability' }, agent.availabilityLabel)],
    ['Last seen', e('span', { 'data-presence': 'last-seen' }, sast(agent.lastSeenAt))],
    ['Revision', agent.revision], ['Binding', agent.bindingId], ['Conversation', agent.conversationId]]), matrix && p(`Matrix: ${matrix}`)),
  state.panel === 'rename' && form([field('name', 'New name', { value: agent.rawName, required: true, max: 256 })], 'Confirm rename', data => request(`${agentUrl(id)}/rename`, { name: data.name, expectedNameRevision: agent.nameRevision ?? 0 })),
  state.panel === 'agentDelete' && deletePreview.eligible && form([field('reason', 'Deletion reason', { required: true, max: 2000 })], 'Confirm delete', data => request(`${agentUrl(id)}/delete`, { ...data, expectedRevision: deletePreview.expectedRevision })),
  secretsPolicyEditor(agent),
  section('Active tasks', tasks.length ? tasks.map(task => record(button(`${ref(task)} ${task.title}`, () => select('Tasks', task.id)))) : p('No active tasks.')),
  section('Messages', canMessage(agent) ? compose(agent) : p('Direct owner messaging requires a bound receiving chat.'),
    messages.slice(0, 20).map(message => record(e('strong', {}, message.subject || pretty(message.direction)), ' ', pill(message.state),
      p(`${message.id} · ${sast(message.createdAt)}`, 'small mono'), p(message.body), message.source === 'owner_message' && message.state === 'unread' &&
      button('Mark read', () => runRead({ id: `owner-message:${message.id}`, revision: message.revision })))),
    e('a', { href: `/agent/agents/${encodeEntitySegment(id)}/messages` }, 'Full agent message history'))];
}
function secretsPolicyEditor(agent) {
  const policy = agent.secretsPolicy;
  let pending;
  const editor = () => form(secretsPolicyInputs(policy).map(({ name, label, value, textarea }) => field(name, label, { value, textarea, max: 8256 })),
    'Save policy', data => {
      const secretsPolicy = data.operation === 'clear' ? null : parseSecretsPolicyInputs(data);
      const fingerprint = JSON.stringify(secretsPolicy);
      if (pending?.fingerprint !== fingerprint) pending = { fingerprint, key: crypto.randomUUID() };
      return request(`${agentUrl(agent.id)}/secrets-policy`, { expectedRevision: agent.revision, secretsPolicy, key: pending.key });
    }, [e('button', { type: 'submit', name: 'operation', value: 'clear' }, 'Deny all (clear)'), button('Cancel', () => setPanel('secretsPolicy'))]);
  return section('Secrets policy', policy ? meta(secretsPolicyFields.map(([name, label]) =>
    [label, policy[name]?.length ? e('span', { className: 'secret-pills' }, policy[name].map(value => pill(value))) : '—'])) : p('Deny all'),
  state.panel === 'secretsPolicy' ? editor() : button('Edit secrets policy', () => setPanel('secretsPolicy')));
}
async function runRead(item) {
  try { const data = await request(`${inboxUrl(item.id)}/read`, { expectedRevision: item.revision }); feedback(data.message); await reload(true); }
  catch (error) { feedback(error.message, true); }
}
function inboxInspector(item) {
  const target = `${inboxUrl(item.id)}/decide`;
  return [e('div', { className: 'inspector-top' }, pill(attentionNames[item.kind] || pretty(item.kind), item.kind)), e('h1', {}, rowTitle(item)),
    record(meta([['ID', item.entityId], ['From', item.from], ['Status', item.stateLabel], ['Candidate', item.candidate], ['Timestamp', sast(item.createdAt)], ['Node', item.nodeName]])),
    section('Content', p(item.summary), item.context && p(item.context), item.taskId && button(`Open task ${ref(state.board.tasks.find(t => t.id === item.taskId) ?? { id: item.taskId })}`, () => select('Tasks', item.taskId))),
    item.kind === 'question' && !item.disabled && form([field('body', 'Answer', { textarea: true, required: true, max: 4000 })], 'Answer question', data => request(target, { ...data, expectedRevision: item.revision })),
    item.kind === 'review' && !item.disabled && form([field('decision', 'Decision', { values: [['accept', 'Accept'], ['reject', 'Reject']] }),
      field('reason', 'Reason', { textarea: true, required: true, max: 4000 })], 'Submit review', data => request(target, { ...data, expectedRevision: item.revision })),
    unread(item) && button('Mark read m', () => runRead(item)), item.effect && p(item.effect, 'small')];
}
function repairPreviewSection(repair) {
  return section('Interactive repair preview', record(meta([['Affected preparation', repair.preparationId],
    ['Resume checkpoint', repair.checkpoint?.phase ?? 'Not inspected'], ['Retained', repair.preserves.join(', ')]])),
  repair.changes.map(({ field: name, before, after }) => record(e('strong', {}, `Scope change: ${name}`),
    meta([['Before', JSON.stringify(before)], ['After', JSON.stringify(after)]]))),
  e('details', {}, e('summary', {}, 'Full before and after scope and checkpoint'), meta([
    ['Before scope', p(JSON.stringify(repair.before, null, 2))], ['After scope', p(JSON.stringify(repair.scope, null, 2))],
    ['Checkpoint', p(JSON.stringify(repair.checkpoint, null, 2))],
  ])));
}
function repairEditor(item) {
  const targets = item.repairTargets, ceiling = state.board.nodePolicies?.[item.nodeId]?.maxAgents ?? item.scope?.maxAgents;
  const previewDock = e('div');
  const id = `repair_${crypto.randomUUID()}`;
  const editor = form([
    field('preparationId', 'Blocked preparation', { values: targets.map(t => [t.id, `${t.name} · ${t.id}`]) }),
    field('maxAgents', 'Node-wide enrolment ceiling', { number: true, min: 1, max: ceiling, value: ceiling, required: true }),
    field('allowDispatch', 'Allow assignment', { checkbox: true, value: item.scope?.allowDispatch }),
  ], 'Preview repair', data => {
    const target = targets.find(t => t.id === data.preparationId);
    const scope = { ...item.scope, mode: 'roots', roots: [target.directory], profiles: [target.profile ?? 'build'],
      allowNewEnrolments: target.newEnrolment ?? true, allowCreateDirectories: target.createDirectory ?? item.scope?.allowCreateDirectories ?? false,
      allowReplacement: target.instance === 'replace', maxAgents: Number(data.maxAgents), allowDispatch: Boolean(data.allowDispatch) };
    if (scope.expiresAt && Date.parse(scope.expiresAt) <= Date.now()) delete scope.expiresAt;
    return request(grantUrl(target.id, 'repair-preview'), { scope });
  }, [], undefined, preview => {
    editor.hidden = true;
    previewDock.dataset.repairPreview = '';
    const edit = button('Edit repair scope', () => {
      previewDock.replaceChildren(); delete previewDock.dataset.repairPreview; editor.hidden = false; editor.elements.preparationId.focus();
    });
    const action = preview.eligible ? form([
      field('reason', 'Repair reason (optional)', { textarea: true, max: 2000 }),
    ], 'Request repair approval', ({ reason }) => request(grantUrl(id, 'repair-request'), { key: id, preview, reason: reason.trim() }), [edit],
    `repair.${enc(preview.preparationId)}`) : e('div', {}, p(`Repair unavailable: ${preview.reason}${preview.pendingRequestId ? ` (${preview.pendingRequestId})` : ''}`), edit);
    previewDock.replaceChildren(repairPreviewSection(preview), action);
    previewDock.querySelector('textarea, button')?.focus();
  });
  return section('Repair interactive preparation', p('Requests one-off permission. The original preparation and standing grant are retained.'), editor, previewDock);
}
function grantInspector(item) {
  const repair = item.repairPreview, canRepair = state.board.interactiveRecoveryAvailable && item.repairTargets?.length;
  return [e('div', { className: 'inspector-top' }, pill(item.stateLabel)), e('h1', {}, rowTitle(item)),
    record(meta([['ID', item.entityId], ['Kind', pretty(item.kind)], ['Requester', item.requesterName], ['Node', item.nodeName], ['Revision', item.revision], ['Expires', sast(item.expiresAt)], ['Decided by', item.decidedBy], ['Recorded', sast(item.at)]])),
    section('Scope and decision', p(item.summary), item.topic && p(item.topic), p(item.limits), item.warning && p(item.warning),
      item.folders?.length > 0 && p(item.folders.join('\n')), item.profiles?.length > 0 && p(`Profiles: ${item.profiles.join(', ')}`), item.actions?.length > 0 && p(item.actions.join('\n'))),
    Boolean(canRepair) && repairEditor(item),
    repair && repairPreviewSection(repair),
    item.kind === 'interactive_repair' && !repair && p('Repair preview unavailable. Refresh before deciding.'),
    (item.section === 'pending' && (item.kind !== 'interactive_repair' || repair) || item.canRevoke && item.section === 'active') && form([
      field('decision', 'Decision', { values: item.section === 'pending' ? (['headless_contract', 'interactive_repair'].includes(item.kind) ? [['approve_once', 'Approve once'], ['reject', 'Reject']] :
        [['approve_once', 'Approve once'], ['allow_scope', 'Approve standing scope'], ['reject', 'Reject']]) : [['revoke', 'Revoke']] }),
      field('reason', 'Reason', { textarea: true, max: 2000 }),
    ], 'Confirm decision', data => request(grantUrl(item.id), { ...data, expectedRevision: item.revision }))];
}
function scheduleInspector(item) {
  const id = item.id, base = scheduleUrl(id);
  const operation = item.enabled && !item.cancelled ? 'pause' : 'resume';
  return [e('div', { className: 'inspector-top' }, pill(item.cancelled ? 'cancelled' : pretty(item.state), item.state), !item.cancelled && e('div', { className: 'inline' },
    button(`${operation} p`, () => setPanel(operation)), button('Delete x', () => setPanel('scheduleDelete')),
    item.intent !== 'reminder' && button('Notifications n', () => setPanel('notifications')))),
  e('h1', {}, id), record(meta([['Cron', item.cron], ['Timezone', item.timezone], ['Next run (estimate)', sast(item.nextRunAt)], ['Target', item.target],
    ['Node', item.ownerNodeId], ['Intent', item.intent], ['Revision', item.revision], ['Applied revision', item.appliedRevision]])), p(item.delivery?.reason),
  section(item.intent === 'reminder' ? 'Reminder' : 'Instructions', p(item.instructions)),
  ['pause', 'resume', 'scheduleDelete'].includes(state.panel) && form(state.panel === 'scheduleDelete' ? [field('reason', 'Deletion reason', { required: true, max: 2000 })] : [],
    `Confirm ${state.panel === 'scheduleDelete' ? 'delete' : operation}`, data => request(`${base}/control`, { ...data, expectedRevision: item.revision, operation: state.panel === 'scheduleDelete' ? 'delete' : operation })),
  state.panel === 'notifications' && item.intent !== 'reminder' && form([field('inbox', 'Notify Inbox', { checkbox: true, value: item.runResultNotifications?.inbox }),
    item.requesterAgentId && field('requester', 'Notify requester', { checkbox: true, value: item.runResultNotifications?.requester })], 'Save notifications', data => request(`${base}/notifications`, {
    expectedRevision: item.revision, policy: { inbox: Boolean(data.inbox), requester: Boolean(data.requester) },
  })), section('Occurrences', item.runs?.length ? item.runs.map(run => record(e('strong', {}, run.id), ' ', pill(pretty(run.status)),
    p(sast(run.triggeredAt), 'small'), p(run.summary), run.nativeTaskId && button(`Open task ${run.nativeTaskId}`, () => select('Tasks', run.nativeTaskId)))) : p('No published occurrences.'))];
}

function taskCreate() {
  const key = crypto.randomUUID();
  return section('Create task', form([field('title', 'Title', { required: true, max: 512 }), field('description', 'Description', { textarea: true }),
    field('parentId', 'Parent task', { values: parentTaskOptions(state.board.tasks) }), field('status', 'Initial status', { values: ['todo', 'backlog'] }),
    field('assignAgentId', 'Assign to agent', { values: options(state.board.agents.filter(a => a.mode === 'interactive')) }),
    field('instructions', 'Handover instructions', { textarea: true, max: 4000 }),
  ], 'Create task', async data => {
    if (!data.parentId) delete data.parentId;
    for (const field of ['assignAgentId', 'instructions']) if (!data[field].trim()) delete data[field];
    const result = await request('/api/tasks', { ...data, key });
    return { newTask: result.task.id, message: `Created ${ref(result.task)}.` };
  }, [button('Cancel', () => setPanel('taskCreate'))]));
}
function grantCreate() {
  return section('Create standing grant', form([
    field('nodeId', 'Node', { values: state.board.nodes.map(node => [node.id, node.name]), required: true }),
    field('requesterAgentId', 'Requester', { values: options(state.board.agents.filter(a => a.mode === 'interactive')), required: true }),
    field('roots', 'Trusted directory roots (one per line)', { textarea: true, required: true }),
    field('allowNewEnrolments', 'Allow new enrolments', { checkbox: true }), field('allowCreateDirectories', 'Allow directory creation', { checkbox: true }),
    field('allowReplacement', 'Allow replacement', { checkbox: true }), field('allowDispatch', 'Allow dispatch', { checkbox: true }),
  ], 'Create standing grant', data => request('/api/grants', { nodeId: data.nodeId, requesterAgentId: data.requesterAgentId,
    scope: { mode: 'roots', roots: data.roots.split('\n').map(root => root.trim()).filter(Boolean),
      allowNewEnrolments: Boolean(data.allowNewEnrolments), allowCreateDirectories: Boolean(data.allowCreateDirectories),
      allowReplacement: Boolean(data.allowReplacement), allowDispatch: Boolean(data.allowDispatch) } }), [button('Cancel', () => setPanel('grantCreate'))]));
}
function scheduleCreate() {
  const preview = e('p', { className: 'prose small', role: 'status' });
  const target = field('agentId', 'Target agent', { values: options(state.board.agents.filter(a => a.mode === 'interactive' && a.standingGrant?.scheduleManagement)) });
  const review = field('reviewPolicy', 'Review policy', { values: ['none', 'human'] });
  const previewButton = button('Preview cron', async () => {
    const data = new FormData(previewButton.form);
    try {
      const params = new URLSearchParams({ cron: data.get('cron'), timezone: data.get('timezone') });
      const result = await request(`/api/schedule-preview?${params}`);
      preview.textContent = [...result.nextRuns.map(sast), ...(result.warnings ?? [])].join('\n');
    } catch (error) { preview.textContent = error.message; }
  });
  const editor = form([field('id', 'Schedule ID', { required: true, max: 256 }),
    field('nodeId', 'Node', { values: state.board.nodes.map(node => [node.id, node.name]), required: true }),
    field('intent', 'Schedule kind', { values: ['job', 'reminder'] }), target,
    field('instructions', 'Instructions or reminder text', { textarea: true, required: true, max: 16000 }),
    field('cron', 'Cron expression', { required: true, value: '0 9 * * *' }), field('timezone', 'Timezone', { required: true, value: 'Africa/Johannesburg' }), review,
    field('enabled', 'Enable schedule', { checkbox: true, value: true }),
  ], 'Create schedule', data => request('/api/schedules', { id: data.id, definition: {
    nodeId: data.nodeId, intent: data.intent, ...(data.intent === 'job' && { targetAgentId: data.agentId }),
    instructions: data.instructions, cron: data.cron, timezone: data.timezone, enabled: Boolean(data.enabled),
    reviewPolicy: data.intent === 'job' ? data.reviewPolicy : 'none',
  } }), [previewButton, button('Cancel', () => setPanel('scheduleCreate'))]);
  const updateTargets = () => {
    const select = target.querySelector('select');
    target.hidden = review.hidden = editor.elements.intent.value === 'reminder';
    for (const option of select.options) option.disabled = Boolean(option.value && getAgent(option.value)?.nodeId !== editor.elements.nodeId.value);
    if (select.selectedOptions[0]?.disabled) select.value = '';
  };
  editor.addEventListener('change', updateTargets); updateTargets();
  return section('Create schedule', editor, preview);
}

let memoryTimer, memoryRequest;
const memoryActionsAvailable = () => state.board.features?.operationalMemory && !state.memory.pending && !state.memory.error;
function invalidateMemory() {
  clearTimeout(memoryTimer);
  memoryTimer = undefined;
  memoryRequest?.abort();
  memoryRequest = undefined;
}
function queueMemory() {
  invalidateMemory();
  state.panel = null;
  Object.assign(state.memory, { items: [], nextCursor: null, selectedItem: null, pending: true, error: null });
  paintRows();
  void inspect();
  memoryTimer = setTimeout(() => { memoryTimer = undefined; void refreshMemoryView(); }, 150);
}
async function fetchMemories(cursor) {
  if (state.tab !== 'Memory') return false;
  invalidateMemory();
  const controller = memoryRequest = new AbortController();
  const { status, scope, kind, items } = state.memory;
  const params = new URLSearchParams({ status: status === 'pinned' ? 'all' : status });
  const q = $('search').value.trim();
  if (scope) params.set('scope', scope);
  if (kind) params.set('kind', kind);
  if (status === 'pinned') params.set('pinnedOnly', '1');
  const verifySelected = q ? undefined : (id, signal) => request(`/api/memories/${encodeEntitySegment(id)}?${params}`, undefined, signal);
  const result = !state.board.features?.operationalMemory ? { items: [], nextCursor: null, selectedItem: null, error: null } :
    await loadMemoryRange((pageCursor, limit, signal) => {
      const page = new URLSearchParams(params);
      if (q) page.set('q', q);
      page.set('limit', limit);
      if (pageCursor) page.set('cursor', pageCursor);
      return request(`/api/memories?${page}`, undefined, signal);
    }, { items, cursor, selectedId: state.selected.Memory, verifySelected, signal: controller.signal });
  if (controller.signal.aborted) return false;
  memoryRequest = undefined;
  state.selected.Memory = memorySelection(result.items, state.selected.Memory, result.selectedItem);
  Object.assign(state.memory, { ...result, selectedItem: result.selectedItem?.id === state.selected.Memory ? result.selectedItem : null, pending: false });
  if (result.error || !state.selected.Memory && state.panel === 'memoryEdit') state.panel = null;
  return true;
}
async function refreshMemoryView(cursor) {
  if (await fetchMemories(cursor)) { paintRows(); await inspect(); }
}

let secretsTimer, secretsRequest, metadataRevision = 0, loadedMetadataRevision = -1;
const auditAgent = item => item.agentId ? agentName(getAgent(item.agentId) ?? { name: item.agentId }) : 'Owner CLI';
const secretNames = names => names.join(', ') || '—';
function invalidateSecrets() {
  clearTimeout(secretsTimer);
  secretsTimer = undefined;
  secretsRequest?.abort();
  secretsRequest = undefined;
}
function clearSecrets(pending = false) {
  invalidateSecrets();
  state.selected.Secrets = null;
  Object.assign(state.secrets, { items: [], nextCursor: null, pending: pending && state.board.features?.secretsBroker, loaded: false, error: null });
}
function queueSecrets() {
  if (state.secrets.view === 'metadata') { paintRows(); inspect(); return; }
  clearSecrets(true);
  paintRows(); inspect();
  secretsTimer = setTimeout(() => { secretsTimer = undefined; void refreshSecretsView(); }, 150);
}
async function fetchSecrets(cursor, refreshMetadata = false) {
  if (state.tab !== 'Secrets') return false;
  if (!state.board.features?.secretsBroker) { clearSecrets(); return true; }
  const { mode, decision, view, items, loaded } = state.secrets;
  const revision = metadataRevision;
  if (view === 'metadata' && loaded && loadedMetadataRevision === revision && !refreshMetadata) return true;
  invalidateSecrets();
  const controller = secretsRequest = new AbortController();
  const signal = controller.signal;
  let result;
  try {
    if (view === 'metadata') result = { ...await request('/api/secrets', undefined, signal), nextCursor: null, error: null };
    else {
      const params = new URLSearchParams();
      if (mode) params.set('mode', mode);
      if (decision) params.set('decision', decision);
      const q = $('search').value.trim();
      if (q.startsWith('agent:')) params.set('agentId', q.slice(6).trim());
      else if (q) {
        const agent = state.board.agents.find(agent => agent.id === q || agentName(agent)?.toLowerCase() === q.toLowerCase());
        params.set(agent ? 'agentId' : 'key', agent?.id ?? q);
      }
      result = await loadMemoryRange((pageCursor, limit) => {
        const page = new URLSearchParams(params);
        page.set('limit', limit);
        if (pageCursor) page.set('cursor', pageCursor);
        return request(`/api/secrets/audit?${page}`, undefined, signal);
      }, { items, cursor, selectedId: state.selected.Secrets, signal, scanForSelection: true, label: 'Audit' });
    }
  } catch (error) { result = { items: [], nextCursor: null, error: error.message || 'Could not load secret metadata.' }; }
  if (signal.aborted) return false;
  secretsRequest = undefined;
  const id = state.selected.Secrets;
  if (view === 'metadata') {
    loadedMetadataRevision = revision;
    const previous = items.find(item => item.id === id);
    state.selected.Secrets = previous && result.items.some(item => item.id === id && item.key === previous.key) ? id : null;
  } else state.selected.Secrets = memorySelection(result.items, id);
  Object.assign(state.secrets, { ...result, pending: false, loaded: true });
  return true;
}
async function refreshSecretsView(cursor) {
  if (await fetchSecrets(cursor)) { paintRows(); await inspect(); }
}
function secretsInspector(item) {
  if (!item) return [p('Select a record to inspect it.', 'empty')];
  return state.secrets.view === 'metadata' ? [e('h1', {}, item.key), p(secretValuesNotice),
    meta([['Key', item.key], ['Project', item.projectName], ['Field names', secretNames(item.fields)], ['Allowed origins', secretNames(item.allowedOrigins)],
      ['TOTP fields', secretNames(item.totpFields)], ['Has note', item.hasNote ? 'Yes' : 'No'], ['Format status', item.invalidFormat ? 'Invalid format' : 'Valid']])] :
    [e('h1', {}, item.key), pill(item.decision, item.decision),
      meta([['ID', item.id], ['Timestamp (SAST)', sast(item.at)], ['Actor', `${item.actorType}: ${item.actorId}`], ['Agent', auditAgent(item)],
        ['Node', item.nodeId], ['Secret key', item.key], ['Project', item.project], ['Mode', item.mode], ['Fields', secretNames(item.fields)],
        ['Origin', item.origin], ['Reason', item.reason], ['Decision', item.decision]])];
}
function memoryEditor(item) {
  const counter = e('span', { className: 'small mono', 'aria-live': 'polite' });
  const editor = form([
    !item && field('scope', 'Scope (owner, agent:<id>, domain:<name> or task:<id>)', { value: 'owner', required: true, max: 262 }),
    !item && field('key', 'Key (optional)'),
    field('kind', 'Kind', { values: memoryKinds, value: item?.kind ?? 'fact' }),
    field('content', 'Content', { value: item?.content, textarea: true, required: true, max: 500 }), counter,
    field('tags', 'Tags (comma-separated)', { value: item?.tags.join(', ') }),
    field('pinned', 'Pinned', { checkbox: true, value: item?.pinned }),
    field('status', 'Status', { values: ['active', 'proposed'], value: item?.status ?? 'active' }),
    field('expiresAt', 'Expires at (optional ISO 8601)', { value: item?.expiresAt }),
  ], item ? 'Save memory' : 'Create memory', async data => {
    const payload = { kind: data.kind, status: data.status, content: data.content,
      tags: data.tags.split(',').map(tag => tag.trim()).filter(Boolean), pinned: data.pinned === '1', expiresAt: data.expiresAt.trim() || null };
    if (!item) Object.assign(payload, { scope: data.scope.trim(), key: data.key.trim() || null });
    const result = await request(item ? `/api/memories/${encodeEntitySegment(item.id)}/update` : '/api/memories', payload);
    return item ? { message: 'Memory updated.' } : { message: 'Memory saved.', newMemory: result.memory };
  }, [button('Cancel', () => setPanel(item ? 'memoryEdit' : 'memoryCreate'))]);
  const content = editor.elements.content;
  const count = () => { counter.textContent = `${content.value.length}/500 characters`; };
  content.addEventListener('input', count); count();
  return editor;
}
const memoryCreate = () => section('New memory', memoryEditor());
function memoryInspector(item) {
  if (!item) return [p('Select a memory to inspect it.', 'empty')];
  const url = `/api/memories/${encodeEntitySegment(item.id)}`;
  const mutate = (operation, payload, message) => async event => {
    if (!memoryActionsAvailable() || state.tab !== 'Memory' || selected() !== item.id) return;
    if (operation === 'delete' && !window.confirm(`Delete memory ${item.key || item.id}? This cannot be undone.`)) return;
    const action = event.currentTarget;
    action.disabled = true;
    try { await request(`${url}/${operation}`, payload); feedback(message); await reload(true); }
    catch (error) { feedback(error.message, true); }
    finally { action.disabled = false; }
  };
  return [e('h1', {}, item.key || 'Memory'), e('div', { className: 'inline' },
    item.status === 'proposed' && button('Approve', mutate('update', { status: 'active' }, 'Memory approved.')),
    button(item.pinned ? 'Unpin' : 'Pin', mutate('update', { pinned: !item.pinned }, item.pinned ? 'Memory unpinned.' : 'Memory pinned.')),
    button('Edit', () => setPanel('memoryEdit')), button('Delete', mutate('delete', {}, 'Memory deleted.'))),
  state.panel === 'memoryEdit' ? section('Edit memory', memoryEditor(item)) : section('Content', p(item.content)),
  section('Details', meta([['Scope', item.scope], ['Kind', item.kind], ['Status', item.status], ['Pinned', item.pinned ? 'Yes' : 'No'],
    ['Tags', item.tags.join(', ') || '—'], ['Source agent', item.sourceAgentId], ['Created', sast(item.createdAt)], ['Updated', sast(item.updatedAt)],
    ['Expires', sast(item.expiresAt)], ['ID', item.id]]))];
}

let inspection = 0, inspected = '';
async function inspect() {
  const epoch = ++inspection, dock = $('inspector'), id = selected();
  const selection = `${state.tab}:${id}`;
  if (selection !== inspected) dock.replaceChildren(p('Loading inspector…', 'empty'));
  inspected = selection;
  delete dock.dataset.deleteEligible;
  dock.querySelector('[data-outside-filter]')?.remove();
  if (state.tab === 'Memory' && !memoryActionsAvailable()) {
    dock.replaceChildren(p(state.memory.pending ? 'Loading memories…' : 'No memory selected.', 'empty'));
    return;
  }
  if (creationPanels.includes(state.panel)) {
    const creator = { taskCreate, grantCreate, scheduleCreate, memoryCreate }[state.panel];
    dock.replaceChildren(creator());
    dock.querySelector('input, select')?.focus();
    return;
  }
  if (!id) { dock.replaceChildren(p('Select a record to inspect it.', 'empty')); return; }
  try {
    let result, eligible;
    if (state.tab === 'Tasks') {
      const detail = await request(taskUrl(id));
      if (epoch !== inspection) return;
      result = taskInspector(detail);
    } else if (state.tab === 'Agents') {
      const [detail, messages] = await Promise.all([request(agentUrl(id)), request(`/api/messages?${new URLSearchParams({ agentId: id })}`)]);
      if (epoch !== inspection) return;
      eligible = detail.deletePreview.eligible;
      result = agentInspector(detail, messages.items);
    } else if (state.tab === 'Inbox') result = inboxInspector(state.board.inbox.find(item => item.id === id));
    else if (state.tab === 'Grants') result = grantInspector(state.board.grants[state.grantSection].find(item => item.id === id));
    else if (state.tab === 'Memory') result = memoryInspector(state.memory.items.find(item => item.id === id) ?? state.memory.selectedItem);
    else if (state.tab === 'Secrets') result = secretsInspector(state.secrets.items.find(item => item.id === id));
    else {
      const item = await request(scheduleUrl(id));
      if (epoch !== inspection) return;
      result = scheduleInspector(item);
    }
    if (epoch !== inspection) return;
    dock.replaceChildren(...result.filter(Boolean));
    if (eligible) dock.dataset.deleteEligible = 'true';
    if (state.panel) dock.querySelector('form input, form textarea, form select, form button')?.focus();
  } catch (error) { if (epoch === inspection) dock.replaceChildren(p(error.message, 'empty')); }
}
let refreshSeq = 0, forcedRefresh = 0, refreshAfterForce = false;
async function reload(force = false, refreshMetadata = false) {
  if (!force && forcedRefresh) { refreshAfterForce = true; return; }
  const seq = ++refreshSeq;
  if (force) forcedRefresh = seq;
  try {
    const board = await request('/api/board');
    if (seq !== refreshSeq) return;
    state.board = board;
    if (state.tab === 'Memory') await fetchMemories();
    if (state.tab === 'Secrets') await fetchSecrets(undefined, refreshMetadata);
    if (seq !== refreshSeq) return;
    const dock = $('inspector');
    const editing = state.panel || dock.querySelector('form[data-dirty], form[aria-busy="true"], [data-repair-preview]') ||
      dock.contains(document.activeElement) && document.activeElement.matches('form :is(input, textarea, select):not([readonly])');
    const keepSelection = !force && Boolean(editing) && (state.tab !== 'Memory' ||
      memoryActionsAvailable() && (selected() || state.panel === 'memoryCreate'));
    paint({ keepSelection });
    if (!keepSelection) await inspect();
    else if (selected() && !state.visible.includes(selected()) && !(state.tab === 'Memory' && state.memory.selectedItem) && !creationPanels.includes(state.panel)) {
      if (!dock.querySelector('[data-outside-filter]')) dock.prepend(e('p', { className: 'record small', role: 'status', 'data-outside-filter': true },
        'This record left the current list. The inspector is keeping your editor open.'));
    } else dock.querySelector('[data-outside-filter]')?.remove();
    if (keepSelection && state.tab === 'Agents') {
      const agent = getAgent(selected()), availability = dock.querySelector('[data-presence="availability"]'), seen = dock.querySelector('[data-presence="last-seen"]');
      if (agent && availability && seen) { availability.textContent = agent.availabilityLabel; seen.textContent = sast(agent.lastSeenAt); }
    }
    if (board.maintenance) feedback('Backend maintenance is active. Writes are unavailable.', true);
  } catch (error) { if (seq === refreshSeq) feedback(error.message, true); }
  finally {
    if (forcedRefresh === seq) {
      forcedRefresh = 0;
      if (refreshAfterForce) { refreshAfterForce = false; reload(); }
    }
  }
}
function connection() {
  const status = $('connection');
  status.textContent = state.connection === 'LIVE' ? `● LIVE · ${clock.format(new Date())} SAST` : `● ${state.connection}`;
  status.classList.toggle('t-done', state.connection === 'LIVE');
  status.classList.toggle('t-blocked', state.connection !== 'LIVE');
}
const events = new EventSource('/api/events');
let refreshTimer;
const onChange = () => { refreshTimer ??= setTimeout(() => { refreshTimer = undefined; reload(); }, 120); };
events.addEventListener('open', () => { state.connection = 'LIVE'; connection(); onChange(); });
events.addEventListener('error', () => { state.connection = navigator.onLine && events.readyState !== EventSource.CLOSED ? 'RECONNECTING' : 'OFFLINE'; connection(); });
events.addEventListener('change', event => {
  // Keep the invalidation across coalesced or deferred reloads, including when
  // another audit change arrives while metadata is already being fetched.
  try { if (JSON.parse(event.data)?.type === 'secret.audit') metadataRevision++; }
  catch { /* Still refresh the board if the event payload is malformed. */ }
  onChange();
});
events.addEventListener('presence', onChange);
window.addEventListener('offline', () => { state.connection = 'OFFLINE'; connection(); });
window.addEventListener('online', () => { if (state.connection !== 'LIVE') { state.connection = 'RECONNECTING'; connection(); } });
setInterval(connection, 1000);
setInterval(() => {
  if (!document.hidden && state.board?.agents.some(agent => agent.availability !== 'unknown')) onChange();
}, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) onChange(); });
$('new-task').addEventListener('click', () => { if (state.board) setPanel('taskCreate'); });
$('search').addEventListener('input', () => { if (state.board) {
  if (state.tab === 'Memory') queueMemory();
  else if (state.tab === 'Secrets') queueSecrets();
  else { state.panel = null; paintRows(); inspect(); }
} });
document.addEventListener('keydown', event => {
  const key = event.key.toLowerCase();
  if (key === 'k' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); $('search').focus(); return; }
  if (!state.board || event.metaKey || event.ctrlKey || event.altKey) return;
  if (key === 'escape') {
    if (state.panel) { state.panel = null; inspect(); $('inspector').focus(); }
    else if ($('search').value) { $('search').value = ''; if (state.tab === 'Memory') queueMemory(); else if (state.tab === 'Secrets') queueSecrets(); else { paintRows(); inspect(); } }
    $('search').blur();
    return;
  }
  if (event.target.matches('input, textarea, select, [contenteditable]')) return;
  const id = selected(), tab = state.tab;
  if (['j', 'k', 'arrowdown', 'arrowup'].includes(key)) {
    event.preventDefault();
    const step = ['j', 'arrowdown'].includes(key) ? 1 : -1, index = state.visible.indexOf(id);
    const next = state.visible[Math.max(0, Math.min(index + step, state.visible.length - 1))];
    if (next) { select(tab, next); $('rows').querySelector(`[data-id="${CSS.escape(next)}"]`)?.scrollIntoView({ block: 'nearest' }); }
  } else if (key === 'enter' && (event.target === document.body || event.target.closest('#rows'))) { event.preventDefault(); $('inspector').focus(); }
  else if (key === ' ' && tab === 'Tasks' && id && (event.target === document.body || event.target.closest('#rows'))) { event.preventDefault(); fold(id); }
  else if (key === '/') { event.preventDefault(); $('search').focus(); }
  else if (/^[1-7]$/.test(key)) select(tabs[Number(key) - 1]);
  else if (key === 'r') reload(false, true);
  else if (tab === 'Tasks' && key === 'h') toggleDone();
  else if (tab === 'Tasks' && key === 'a' && id) setPanel('assign');
  else if (tab === 'Tasks' && key === 's' && id) setPanel('status');
  else if (tab === 'Inbox' && key === 'm' && id) { const item = state.board.inbox.find(item => item.id === id); if (item && unread(item)) runRead(item); }
  else if (tab === 'Agents' && key === 'n' && id) setPanel('rename');
  else if (tab === 'Agents' && key === 'x' && $('inspector').dataset.deleteEligible) setPanel('agentDelete');
  else if (tab === 'Schedule') {
    const item = state.board.routines.find(item => item.id === id);
    if (key === 'c') setPanel('scheduleCreate');
    else if (item && !item.cancelled && key === 'p') setPanel(item.enabled ? 'pause' : 'resume');
    else if (item && !item.cancelled && key === 'x') setPanel('scheduleDelete');
    else if (item && !item.cancelled && item.intent !== 'reminder' && key === 'n') setPanel('notifications');
  }
});
reload();
