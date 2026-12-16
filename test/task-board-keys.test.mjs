import assert from 'node:assert/strict';
import test from 'node:test';
import React, { useState } from 'react';
import { Box } from 'ink';
import { render } from 'ink-testing-library';
import { stripVTControlCharacters } from 'node:util';
import { TaskBoardInkApp } from '../src/task-board-ink.mjs';
import { NativeDispatchModal } from '../src/task-board-dispatch.mjs';
import { BoardDecisionModal } from '../src/task-board-decision.mjs';

const h = React.createElement;
const tick = () => new Promise(resolve => setTimeout(resolve, 55));
const keys = { down: '\x1b[6~', up: '\x1b[5~', home: '\x1b[H', end: '\x1b[F', halfDown: '\x04', halfUp: '\x15', enter: '\r', esc: '\x1b', tab: '\t' };
const frame = app => stripVTControlCharacters(app.lastFrame() ?? '');
const press = async (app, ...inputs) => { for (const input of inputs) { app.stdin.write(input); await tick(); } };
async function ready(app) {
  for (let i = 0; i < 50; i++) {
    await tick();
    if (frame(app).includes('● LIVE')) return;
  }
  assert.fail('Board did not load');
}
const range = (n, fn) => Array.from({ length: n }, (_, i) => fn(i, String(i).padStart(2, '0')));
const tasks = range(24, (_, id) => ({ id, title: `Task ${id}`, companyId: 'company', status: 'todo', assigneeUserId: 'local-board' }));
const agents = range(24, (_, id) => ({ id, name: `Worker ${id}`, companyId: 'company', nodeId: 'node', nodeName: 'Node', mode: 'interactive', availability: 'present' }));
const inbox = range(24, (_, id) => ({ id, kind: 'reminder', title: `Reminder ${id}`, summary: 'Summary', stateLabel: 'Unread' }));
const routines = range(24, (_, id) => ({ id, companyId: 'company', title: `Routine ${id}`, state: 'active', cron: '0 * * * *', timezone: 'UTC' }));
const pending = range(24, (_, id) => ({ id, title: `Permission ${id}`, section: 'pending', summary: 'Summary', stateLabel: 'Pending' }));
const board = { companies: [{ id: 'company', name: 'Relay' }], tasks, agents, inbox, routines, projects: [], grantsAvailable: true, grants: { pending } };

test('Tasks pages line-sized rows and keeps g/G as text in search', async t => {
  const opened = [];
  const app = render(h(TaskBoardInkApp, { width: 120, height: 17, interval: 60000,
    read: async () => ({ ...board, tasks: tasks.map(task => ({ ...task, title: task.id === '23' ? 'Task 23 gG' : task.title })) }),
    detailTask: async ({ taskId }) => { opened.push(taskId); return { task: tasks.find(task => task.id === taskId), actions: [] }; } }));
  t.after(() => app.unmount()); await ready(app);
  async function selected(id) {
    const calls = opened.length;
    await press(app, keys.enter); assert.equal(opened.length, calls + 1, frame(app));
    assert.equal(opened.at(-1), id, frame(app)); await press(app, keys.esc);
  }
  await press(app, 'j', keys.down); await selected('09');
  await press(app, keys.up); await selected('00');
  await press(app, keys.halfDown); await selected('04');
  await press(app, keys.halfUp); await selected('00');
  await press(app, keys.end); await selected('23');
  await press(app, keys.home); assert.match(frame(app), /Task 00/); assert.doesNotMatch(frame(app), /Task 23/);
  await press(app, 'G'); await selected('23');
  await press(app, 'g', 'j'); await selected('00');
  await press(app, '/', 'g', 'G', keys.halfDown, keys.halfUp, keys.home, keys.end);
  assert.match(frame(app), /\/gG▏/);
  await press(app, keys.enter, 'G'); await selected('23');
});

test('legacy Tasks jumps over both section headers rather than selecting them', async t => {
  const opened = [];
  const app = render(h(TaskBoardInkApp, { width: 120, height: 7, interval: 60000,
    read: async () => ({ ...board, inbox: undefined, agents: [], routines: routines.slice(0, 1), tasks: tasks.slice(0, 2) }),
    detailRoutine: async ({ scheduleId }) => { opened.push(scheduleId); throw Error('Read stub'); } }));
  t.after(() => app.unmount()); await ready(app);
  assert.match(frame(app), /Routine 00/);
  await press(app, keys.down); assert.match(frame(app), /Human: Board/);
  await press(app, keys.down); assert.match(frame(app), /Task 00/);
  await press(app, keys.up); assert.match(frame(app), /Human: Board/);
  await press(app, keys.up, keys.enter); assert.deepEqual(opened, ['00']);
  await press(app, keys.esc, 'G'); assert.match(frame(app), /Task 01/);
  await press(app, 'g'); assert.match(frame(app), /Routine 00/);
});

for (const [view, tabs, stride, halfStride, detail] of [
  ['Agents', 1, 9, 4, 'detailAgent'], ['Inbox', 2, 3, 1, 'detailInbox'],
  ['Grants', 3, 3, 1, 'detailGrant'], ['Schedule', 4, 3, 1, 'detailRoutine'],
]) test(`${view} pages across rendered rows in both directions`, async t => {
  const opened = [];
  const app = render(h(TaskBoardInkApp, { width: 120, height: 17, interval: 60000, read: async () => board,
    [detail]: async ({ id, agentId, scheduleId }) => { opened.push(id ?? agentId ?? scheduleId); throw Error('Read stub'); },
    decideInbox: async () => assert.fail('Navigation must not publish') }));
  t.after(() => app.unmount()); await ready(app); await press(app, ...Array(tabs).fill(keys.tab));
  const selected = async index => {
    const calls = opened.length;
    await press(app, keys.enter); assert.equal(opened.length, calls + 1, frame(app));
    assert.equal(opened.at(-1), String(index).padStart(2, '0'), frame(app)); await press(app, keys.esc);
  };
  if (view === 'Agents') await press(app, 'j'); // Machine heading is selectable too.
  await press(app, keys.down); await selected(stride);
  await press(app, keys.up); await selected(0);
  await press(app, keys.halfDown); await selected(halfStride);
  await press(app, keys.halfUp); await selected(0);
  await press(app, keys.end); await selected(23);
  await press(app, keys.home);
  if (view === 'Agents') await press(app, 'j');
  await selected(0);
});

test('Inbox pages inside a tall card before changing selection in either direction', async t => {
  const tall = { ...inbox[1], title: 'TALL-TITLE', summary: 'One\nTwo\nThree\nFour\nFive', stateLabel: 'TALL-STATE' };
  const opened = [];
  const app = render(h(TaskBoardInkApp, { width: 120, height: 13, interval: 60000,
    read: async () => ({ ...board, inbox: [inbox[0], tall, inbox[2]] }),
    detailInbox: async ({ id }) => { opened.push(id); return inbox.find(item => item.id === id); }, decideInbox: async () => assert.fail('Unexpected write') }));
  t.after(() => app.unmount()); await ready(app); await press(app, keys.tab, keys.tab, 'j');
  assert.match(frame(app), /TALL-TITLE/); assert.doesNotMatch(frame(app), /TALL-STATE/);
  await press(app, keys.down); assert.doesNotMatch(frame(app), /TALL-TITLE/); assert.match(frame(app), /TALL-STATE/);
  await press(app, keys.down, keys.enter); assert.deepEqual(opened, ['02']); await press(app, keys.esc, 'k');
  assert.match(frame(app), /TALL-TITLE/);
  await press(app, keys.halfDown); assert.match(frame(app), /TALL-STATE/);
  await press(app, keys.up); assert.match(frame(app), /TALL-TITLE/); assert.doesNotMatch(frame(app), /TALL-STATE/);
  await press(app, keys.up, keys.enter); assert.deepEqual(opened, ['02', '00']);
});

test('Grants pins the first item on g even when the index does not change', async t => {
  const [a, b, z] = ['A', 'B', 'Z'].map(id => ({ ...pending[0], id, title: `Grant ${id}` }));
  let items = [a, b];
  const opened = [];
  const app = render(h(TaskBoardInkApp, { width: 90, height: 22, interval: 60000,
    read: async () => ({ ...board, grants: { pending: items } }), detailGrant: async ({ id }) => { opened.push(id); return items.find(item => item.id === id); } }));
  t.after(() => app.unmount()); await ready(app); await press(app, keys.tab, keys.tab, keys.tab, 'g');
  items = [z, a, b]; await press(app, 'r'); assert.match(frame(app), /Grant Z/);
  await press(app, keys.enter); assert.deepEqual(opened, ['A']);
});

test('Assignment picker pages its clipped agent list and confirms the visible selection', async t => {
  const sent = [];
  const app = render(h(TaskBoardInkApp, { width: 80, height: 15, interval: 60000,
    read: async () => ({ ...board, inbox: undefined, routines: [], tasks: tasks.slice(0, 1) }),
    inspectTask: async () => ({ task: tasks[0], revision: 'revision' }),
    assignTask: async input => { sent.push(input); throw Error('Stop after recording selection'); } }));
  t.after(() => app.unmount()); await ready(app); await press(app, 'g', 'j', 'a');
  assert.match(frame(app), /● Worker 00/); assert.doesNotMatch(frame(app), /Worker 23 · present/);
  await press(app, keys.down); assert.match(frame(app), /● Worker 07/);
  await press(app, keys.up); assert.match(frame(app), /● Worker 00/);
  await press(app, keys.halfDown); assert.match(frame(app), /● Worker 03/);
  await press(app, keys.halfUp); assert.match(frame(app), /● Worker 00/);
  await press(app, keys.end); assert.match(frame(app), /● Worker 23/);
  await press(app, keys.home); assert.match(frame(app), /● Worker 00/);
  await press(app, 'G', keys.enter); assert.equal(sent[0]?.payload.assigneeAgentId, '23');
});

test('Native dispatch pages by visible agent lines across nodes and clamps pages in handback confirm', async t => {
  let state;
  const workers = agents.map((agent, i) => i < 2 ? { ...agent, nodeName: 'First node' } : { ...agent, nodeId: 'other', nodeName: 'Second node' });
  function Harness() {
    const [modal, setModal] = useState({ agents: [{ id: 'human', kind: 'human' }, ...workers], index: 0, stage: 'select', task: tasks[0], text: '' });
    state = modal;
    return h(Box, { width: 80, height: 17 }, h(NativeDispatchModal, { modal, setModal, width: 80, height: 17,
      prepareHuman: value => setModal({ ...value, stage: 'handback', text: range(32, (_, id) => `Reason ${id}`).join('\n') }),
      submit: () => assert.fail('Unexpected write') }));
  }
  const app = render(h(Harness)); t.after(() => app.unmount()); await tick();
  assert.match(frame(app), /First node/); assert.match(frame(app), /Worker 01/); assert.doesNotMatch(frame(app), /Worker 02/);
  await press(app, keys.down); assert.equal(state.index, 2); assert.match(frame(app), /Worker 01/); assert.match(frame(app), /Second node/);
  await press(app, keys.down); assert.equal(state.index, 4); assert.match(frame(app), /Worker 03/); assert.doesNotMatch(frame(app), /Worker 01/);
  await press(app, keys.up); assert.equal(state.index, 2); assert.match(frame(app), /Worker 01/);
  await press(app, keys.up); assert.equal(state.index, 0); assert.match(frame(app), /You \(human\)/);
  await press(app, keys.halfDown); assert.equal(state.index, 1); assert.match(frame(app), /Worker 00/);
  await press(app, keys.halfUp); assert.equal(state.index, 0); assert.match(frame(app), /You \(human\)/);
  await press(app, keys.end); assert.equal(state.index, 24);
  await press(app, keys.home, keys.enter); assert.equal(state.stage, 'handback');
  await press(app, keys.up); assert.doesNotMatch(frame(app), /Reason 31/);
  await press(app, keys.down); assert.match(frame(app), /Reason 31/);
  await press(app, 'g', 'G'); assert.match(state.text, /31gG$/);
  await press(app, keys.enter); assert.equal(state.stage, 'confirm');
  await press(app, keys.down); assert.equal(state.scroll, 6);
  await press(app, keys.up); assert.equal(state.scroll, 0);
  await press(app, keys.end); assert.match(frame(app), /Confirm this exact handback/);
  await press(app, keys.home); assert.match(frame(app), /From: Selected worker/);
});

const scrollRange = app => {
  const match = frame(app).match(/\b(\d+)[–-](\d+)\/(\d+)\b/);
  assert.ok(match, frame(app)); return match.slice(1).map(Number);
};

async function checkScrollKeys(app) {
  await press(app, keys.home);
  const [first, page, total] = scrollRange(app);
  assert.equal(first, 1); assert.ok(total > page * 2);
  const bottom = total - page + 1, half = Math.max(1, Math.floor(page / 2));
  await press(app, keys.down); assert.equal(scrollRange(app)[0], page + 1);
  await press(app, keys.up); assert.equal(scrollRange(app)[0], 1);
  await press(app, keys.halfDown); assert.equal(scrollRange(app)[0], half + 1);
  await press(app, keys.halfUp); assert.equal(scrollRange(app)[0], 1);
  await press(app, keys.end, keys.down); assert.equal(scrollRange(app)[0], bottom);
  await press(app, 'g'); assert.equal(scrollRange(app)[0], 1);
  await press(app, 'G'); assert.equal(scrollRange(app)[0], bottom);
  await press(app, keys.home); assert.equal(scrollRange(app)[0], 1);
}

const longText = range(112, (_, id) => `Entry-${id}`).join(' ');
async function openPanel(t, props, ...route) {
  const app = render(h(TaskBoardInkApp, { width: 60, height: 20, interval: 60000, read: async () => board, ...props }));
  t.after(() => app.unmount()); await ready(app); await press(app, ...route);
  return app;
}

async function checkPageMarkers(app, first, last) {
  await press(app, keys.home);
  const top = frame(app);
  assert.match(top, first); assert.doesNotMatch(top, last);
  await press(app, keys.halfDown);
  const half = frame(app); assert.notEqual(half, top);
  await press(app, keys.halfUp); assert.equal(frame(app), top);
  await press(app, keys.down); assert.notEqual(frame(app), top); assert.notEqual(frame(app), half);
  await press(app, keys.up); assert.equal(frame(app), top);
  await press(app, keys.end);
  const bottom = frame(app); assert.match(bottom, last); assert.doesNotMatch(bottom, first);
  await press(app, keys.down); assert.equal(frame(app), bottom);
  await press(app, keys.home); assert.equal(frame(app), top);
}

async function checkEditorKeepsText(app) {
  await press(app, 'g', 'G');
  const edited = frame(app); assert.match(edited, /gG/);
  // These editors do not bind Ctrl+U to clear. It must not move their viewport either.
  await press(app, keys.halfUp); assert.equal(frame(app), edited);
}

test('StatusModal retains comment input and pages the confirmation', async t => {
  const writes = [];
  const app = await openPanel(t, {
    inspectTask: async () => ({ task: tasks[0], revision: 'revision' }),
    statusTask: async input => { writes.push(input); return { state: 'recorded', outcome: { confirmed: true }, task: tasks[0] }; },
  }, 'j', 's', keys.tab, `${longText} CommentTail`);
  await checkEditorKeepsText(app);
  await press(app, keys.enter); await checkPageMarkers(app, /Confirm Todo → Todo/, /CommentTailgG/);
  await press(app, keys.enter); assert.equal(writes[0]?.payload.comment, `${longText} CommentTailgG`);
});

test('ReviewModal retains rejection feedback and pages the confirmation', async t => {
  const writes = [];
  const app = await openPanel(t, {
    detailTask: async () => ({ task: tasks[0], revision: 'revision', review: { candidate: 'first-candidate', runId: 'run' } }),
    reviewTask: async input => { writes.push(input); return { state: 'recorded', receipt: { status: 'rejected' } }; },
  }, 'j', keys.enter, 'F', `${longText} FeedbackTail`);
  await checkEditorKeepsText(app);
  await press(app, keys.enter); await checkPageMarkers(app, /Candidate first-candidate/, /FeedbackTailgG/);
  await press(app, keys.enter); assert.equal(writes[0]?.reason, `${longText} FeedbackTailgG`);
});

test('GrantDialog retains the reason and pages the approval confirmation', async t => {
  const writes = [], grant = { ...pending[0], kind: 'interactive_repair', requesterName: 'First Requester', topic: longText };
  const app = await openPanel(t, { read: async () => ({ ...board, grants: { pending: [grant] } }),
    detailGrant: async () => grant,
    decideGrant: async input => { writes.push(input); return { state: 'recorded', message: 'Recorded' }; },
  }, keys.tab, keys.tab, keys.tab, keys.enter, keys.tab, keys.down, `${longText} GrantReasonTail`);
  await checkEditorKeepsText(app);
  await press(app, keys.enter); await checkPageMarkers(app, /Requesting agent: First Requester/, /GrantReasonTailgG/);
  await press(app, keys.enter); assert.equal(writes[0]?.reason, `${longText} GrantReasonTailgG`);
});

test('RepairDialog retains the reason and pages the repair confirmation', async t => {
  const writes = [], grant = { ...pending[0], section: 'active', nodeId: 'node', scope: { maxAgents: 10 },
    repairTargets: [{ id: 'target', name: 'Repair target', directory: '/work/target', state: 'blocked', reason: longText }] };
  const app = await openPanel(t, { read: async () => ({ ...board, interactiveRecoveryAvailable: true, grants: { active: [grant] } }),
    detailGrant: async () => grant,
    prepareInteractiveRepair: async () => ({ eligible: true, changes: [], checkpoint: { phase: 'directory' }, preserves: [] }),
    requestInteractiveRepair: async input => { writes.push(input); return { state: 'recorded', message: 'Recorded' }; },
  }, keys.tab, keys.tab, keys.tab, '2', 'p', keys.tab, keys.tab);
  for (let i = 0; i < 4; i++) await press(app, keys.down);
  await checkEditorKeepsText(app);
  await press(app, keys.enter); await checkPageMarkers(app, /Preparation: Repair target/, /Confirm: Request repair approval/);
  await press(app, keys.enter); assert.equal(writes[0]?.reason, 'gG');
});

test('LifecycleDeletePanel clears the reason in edit and scrolls the confirmation', async t => {
  const writes = [];
  const app = await openPanel(t, { read: async () => ({ ...board, agentDeletionAvailable: true }),
    prepareAgentDelete: async ({ agentId }) => ({ agentId, name: 'Deletion target', nodeId: 'node', directory: longText, eligible: true }),
    deleteAgent: async input => { writes.push(input); return { state: 'recorded', agent: { id: input.agentId, deletedAt: 'now' } }; },
  }, keys.tab, 'j', 'x');
  await press(app, 'g', 'G'); assert.match(frame(app), /TUIgG▏/);
  await press(app, keys.halfUp); assert.doesNotMatch(frame(app), /TUIgG/);
  await press(app, 'g', 'G', keys.enter); await checkPageMarkers(app, /Deletion target/, /Confirm delete of this agent\?/);
  await press(app, keys.enter); assert.equal(writes[0]?.reason, 'gG');
});

test('ScheduleCreatePanel clears the ID in edit and pages the preview', async t => {
  const previews = [];
  const app = await openPanel(t, { read: async () => ({ ...board, scheduleManagementAvailable: true }),
    prepareScheduleCreation: async () => ({ agents: [{ ...agents[0], directory: '/work' }], nodes: [] }),
    prepareScheduleCreate: async ({ payload }) => {
      previews.push(payload);
      return { ...payload, nextRuns: [], warnings: [longText, 'ScheduleTail'] };
    },
    createSchedule: async () => assert.fail('Navigation must not create the schedule'),
  }, keys.tab, keys.tab, keys.tab, keys.tab, 'c', 'old', 'g', 'G');
  assert.match(frame(app), /oldgG▏/);
  await press(app, keys.halfUp, 'g', 'G', keys.tab, keys.tab, keys.tab, 'Schedule instructions', keys.enter);
  assert.equal(previews[0]?.id, 'gG');
  await checkPageMarkers(app, /Kind: Existing interactive agent job/, /ScheduleTail/);
});

test('AgentRenamePanel clears the name in edit and pages the confirmation', async t => {
  const writes = [];
  const app = await openPanel(t, { read: async () => ({ ...board, agentRenamingAvailable: true }),
    prepareAgentRename: async ({ agentId }) => ({ agentId, name: 'Before', nodeId: 'node', directory: longText }),
    renameAgent: async input => { writes.push(input); return { state: 'recorded', agent: { id: input.agentId, name: input.name } }; },
  }, keys.tab, 'j', 'n', 'g', 'G', keys.down, keys.end);
  // The long workspace pushes the name field below the fold. Page in edit mode to find it.
  for (let i = 0; i < 2; i++) await press(app, keys.down);
  assert.match(frame(app), /BeforegG▏/);
  await press(app, keys.halfUp, 'g', 'G', keys.enter);
  await checkPageMarkers(app, /Current name: Before/, /schedules stay unchanged\./);
  await press(app, keys.enter); assert.equal(writes[0]?.name, 'gG');
});

test('RunResultNotificationsPanel pages the read-only confirmation without changing the toggles', async t => {
  const writes = [], routine = { ...routines[0], id: `ScheduleHead ${longText}`, revision: 1 };
  const app = await openPanel(t, { read: async () => ({ ...board, routines: [routine] }),
    updateRunResultNotifications: async input => { writes.push(input); return { state: 'recorded', message: 'Saved' }; },
  }, keys.tab, keys.tab, keys.tab, keys.tab, 'n', ' ', keys.enter);
  await checkPageMarkers(app, /ScheduleHead/, /Confirm these exact settings\?/);
  await press(app, 'G'); assert.match(frame(app), /Confirm these exact settings\?/);
  await press(app, 'g'); assert.match(frame(app), /ScheduleHead/);
  await press(app, keys.enter); assert.deepEqual(writes[0]?.policy, { inbox: true, requester: false });
});

test('AgentDetail scrolls by full and half viewports and jumps to either edge', async t => {
  const app = render(h(TaskBoardInkApp, { width: 100, height: 20, interval: 60000, read: async () => board,
    detailAgent: async () => ({ agent: agents[0], tasks }) }));
  t.after(() => app.unmount()); await ready(app); await press(app, keys.tab, 'j', keys.enter);
  assert.match(frame(app), /Agent details/); await checkScrollKeys(app);
});

test('DetailModal pages the Actions selection and scrolls the Overview independently', async t => {
  const actions = range(16, (_, id) => ({ id, kind: 'reminder', summary: `Action ${id}` }));
  const description = range(40, (_, id) => `Description ${id}`).join('\n');
  const opened = [];
  const app = render(h(TaskBoardInkApp, { width: 100, height: 22, interval: 60000, read: async () => board,
    detailTask: async () => ({ task: { ...tasks[0], description }, actions }),
    detailInbox: async ({ id }) => { opened.push(id); return inbox[0]; }, decideInbox: async () => assert.fail('Unexpected write') }));
  t.after(() => app.unmount()); await ready(app); await press(app, 'j', keys.enter);
  const action = () => {
    const match = frame(app).match(/› Acknowledge reminder[^\n]*\n[^\n]*Action (\d+)/);
    assert.ok(match, frame(app)); return Number(match[1]);
  };
  assert.equal(action(), 0);
  await press(app, keys.down); assert.ok(action() > 0);
  await press(app, keys.up); assert.equal(action(), 0);
  await press(app, keys.end); assert.equal(action(), 15);
  await press(app, keys.home); assert.equal(action(), 0);
  await press(app, 'G'); assert.equal(action(), 15);
  await press(app, 'g'); assert.equal(action(), 0);
  await press(app, keys.tab); assert.match(frame(app), /\[Overview\]/); await checkScrollKeys(app);
  await press(app, '\x1b[Z', keys.end, keys.enter); assert.deepEqual(opened, ['15']);
});

test('DetailModal keeps a lone tall action at the scroll boundary when paging past it', async t => {
  const summary = range(50, (_, id) => `Action line ${id}`).join('\n');
  const app = render(h(TaskBoardInkApp, { width: 100, height: 22, interval: 60000, read: async () => board,
    detailTask: async () => ({ task: tasks[0], actions: [{ kind: 'reminder', summary }] }) }));
  t.after(() => app.unmount()); await ready(app); await press(app, 'j', keys.enter, 'G');
  const bottom = scrollRange(app);
  assert.deepEqual(bottom, [43, 54, 54]);
  await press(app, keys.down); assert.deepEqual(scrollRange(app), bottom);
  await press(app, keys.halfDown); assert.deepEqual(scrollRange(app), bottom);
  await press(app, keys.halfUp); assert.deepEqual(scrollRange(app), [37, 48, 54]);
  await press(app, 'g', keys.up, keys.halfUp); assert.deepEqual(scrollRange(app), [1, 12, 54]);
});

test('BoardDecisionModal pages inspect and confirm but accepts g/G in answer and review editors', async t => {
  const summary = range(50, (_, id) => `Context ${id}`).join('\n');
  for (const kind of ['question', 'review']) {
    const sent = [];
    function Harness() {
      const [modal, setModal] = useState({ item: { title: 'Decision', kind, summary, stateLabel: 'Unread' },
        index: 0, stage: 'edit', field: 'text', text: '', scroll: 0 });
      return h(Box, { width: 90, height: 22 }, h(BoardDecisionModal, { modal, setModal, width: 90, height: 22, submit: value => sent.push(value.text) }));
    }
    const app = render(h(Harness)); t.after(() => app.unmount()); await tick();
    await press(app, 'g', 'G'); assert.match(frame(app), /gG▏/);
    await press(app, keys.up); assert.doesNotMatch(frame(app), /gG▏/);
    await press(app, keys.down); assert.match(frame(app), /gG▏/);
    await press(app, keys.enter); assert.match(frame(app), /Confirm this exact decision/);
    await checkScrollKeys(app); await press(app, keys.enter); assert.deepEqual(sent, ['gG']);
    app.unmount();
  }
  const item = { ...inbox[0], summary };
  const app = render(h(TaskBoardInkApp, { width: 90, height: 22, interval: 60000,
    read: async () => ({ ...board, inbox: [item] }), detailInbox: async () => item, decideInbox: async () => assert.fail('Unexpected write') }));
  t.after(() => app.unmount()); await ready(app); await press(app, keys.tab, keys.tab, keys.enter);
  await checkScrollKeys(app);
});
