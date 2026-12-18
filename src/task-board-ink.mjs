import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput, useWindowSize } from 'ink';
import { randomUUID } from 'node:crypto';
import { buildBoardRows, buildAgentRows, wrapBoardText } from './task-board-view.mjs';
import { BoardDecisionModal, decisionText } from './task-board-decision.mjs';
import { copyTextToClipboard } from './clipboard.mjs';
import { GrantsPanel, nativeBoardTabLine, nativeBoardViews } from './grants-panel.mjs';
import { MemoryPanel } from './memory-panel.mjs';
import { SecretsPanel } from './secrets-panel.mjs';
import { NativeDispatchModal } from './task-board-dispatch.mjs';
import { RunResultNotificationsPanel } from './run-result-notifications-panel.mjs';
import { BoardText, modalSize, appendBoardInput } from './board-text.mjs';
import { routineDetailLayout } from './board-detail-layout.mjs';
import { layoutBoardRows, boardRowViewport } from './board-row-layout.mjs';
import { boardListPage, boardPageDelta, clampBoardOffset } from './board-keys.mjs';
import { AgentRenamePanel } from './agent-rename-panel.mjs';
import { LifecycleDeletePanel, ScheduleCreatePanel, scheduleFormPayload } from './lifecycle-panels.mjs';
import { canMarkInboxRead } from './inbox-read.mjs';

const h = React.createElement;
const statuses = ['backlog', 'todo', 'in_progress', 'blocked', 'in_review', 'done', 'cancelled'];
const labels = { backlog: 'Backlog', todo: 'Todo', in_progress: 'Active', blocked: 'Blocked',
  in_review: 'In review', done: 'Done', cancelled: 'Cancelled', delete: 'Delete permanently' };
const terminal = status => ['done', 'cancelled'].includes(status);
const clean = value => decisionText(value).trim();
const shellQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
const attachmentSize = bytes => {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
};
const lastSeenLabel = value => Number.isFinite(Date.parse(value)) ? `${new Date(value).toLocaleString('en-GB', {
  timeZone: 'Africa/Johannesburg', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})} SAST` : 'Not yet reported';
const taskCounts = tasks => ({ open: tasks.filter(task => !terminal(task.status)).length,
  active: tasks.filter(task => task.status === 'in_progress').length,
  blocked: tasks.filter(task => task.status === 'blocked').length,
  review: tasks.filter(task => task.status === 'in_review').length });
export const taskRowStyle = (task, overlay = false, context = false) => ({
  color: task.status === 'blocked' ? 'yellow' : task.status === 'in_progress' ? 'cyan'
    : task.status === 'in_review' ? 'magenta' : undefined,
  dimColor: overlay || terminal(task.status) || context,
});

function StatusModal({ modal, setModal, submit, width, height }) {
  const status = modal.options[modal.index];
  const fields = ['status', ...(status === 'blocked' && modal.needsDescriptor ? ['owner', 'action'] : []), ...(status === 'delete' ? [] : ['comment'])];
  const { width: modalWidth, height: modalHeight } = modalSize(width, height, 72, 24);
  const contentWidth = Math.max(1, modalWidth - 6), viewport = Math.max(1, modalHeight - 8);
  const content = [];
  const add = (text, field, option) => wrapBoardText(text, contentWidth).forEach(line => content.push({ text: line, field, option }));
  if (modal.confirm) add(status === 'delete' ? `Confirm permanent deletion of ${modal.task.identifier || modal.task.id}. This cannot be undone.`
    : `Confirm ${labels[modal.task.status] || modal.task.status} → ${labels[status]}`, 'confirm');
  else modal.options.forEach((value, index) => add(`${modal.index === index ? '●' : '○'} ${labels[value]}`, 'status', index));
  if (status === 'blocked' && modal.needsDescriptor) {
    add(`Waiting on ${modal.owner === 'board' ? 'Board' : 'Me'}`, 'owner');
    add(`Required action\n${modal.action}${!modal.confirm && modal.field === 'action' ? '▏' : ''}`, 'action');
  }
  if (status !== 'delete') add(`Comment (optional) · ${modal.comment.length}/4000 · ${wrapBoardText(modal.comment, contentWidth).length} lines\n${modal.comment}${!modal.confirm && modal.field === 'comment' ? '▏' : ''}`, 'comment');
  const focused = content.findLastIndex(line => line.field === modal.field && (line.option === undefined || line.option === modal.index));
  const maxScroll = Math.max(0, content.length - viewport);
  const start = modal.scroll === undefined ? modal.confirm ? 0 : Math.max(0, Math.min(maxScroll, focused - viewport + 1)) : Math.min(modal.scroll, maxScroll);
  useInput((input, key) => {
    if (modal.busy) return;
    if (key.escape) {
      if (modal.confirm) setModal(value => ({ ...value, confirm: false, scroll: undefined })); else setModal(null);
      return;
    }
    const page = boardPageDelta(input, key, viewport, !modal.confirm && ['action', 'comment'].includes(modal.field));
    if (page !== undefined) { setModal(value => ({ ...value, scroll: clampBoardOffset(start + page, maxScroll) })); return; }
    if (modal.confirm) { if (key.return || input === '\r' || input === '\n') void submit(modal); return; }
    if (key.tab) { setModal(value => ({ ...value, field: fields[(fields.indexOf(value.field) + (key.shift ? fields.length - 1 : 1)) % fields.length], scroll: undefined })); return; }
    if (modal.field === 'status' && (key.upArrow || key.downArrow || input === 'j' || input === 'k')) {
      const delta = key.downArrow || input === 'j' ? 1 : -1;
      setModal(value => ({ ...value, index: Math.max(0, Math.min(modal.options.length - 1, value.index + delta)), scroll: undefined })); return;
    }
    if (modal.field === 'owner' && (key.upArrow || key.downArrow || input === 'j' || input === 'k' || input === ' ')) {
      setModal(value => ({ ...value, owner: value.owner === 'board' ? 'me' : 'board' })); return;
    }
    if ((key.return || input === '\r' || input === '\n') && !key.shift) {
      if (status === 'blocked' && modal.needsDescriptor && !modal.action.trim()) {
        setModal(value => ({ ...value, error: 'Required action is needed for Blocked' }));
      } else setModal(value => ({ ...value, confirm: true, error: '', scroll: 0 }));
      return;
    }
    if (['action', 'comment'].includes(modal.field)) {
      const field = modal.field, limit = field === 'action' ? 2000 : 4000;
      const next = appendBoardInput(modal[field], input, key, limit);
      if (next !== modal[field]) setModal(value => ({ ...value, [field]: next, scroll: undefined }));
    }
  });
  return h(Box, { position: 'absolute', width: modalWidth, height: modalHeight,
    left: Math.max(0, Math.floor((width - modalWidth) / 2)), top: Math.max(0, Math.floor((height - modalHeight) / 2)),
    borderStyle: 'round', borderColor: 'cyan', backgroundColor: 'black', paddingX: 2, flexDirection: 'column', overflow: 'hidden' },
  h(BoardText, { text: `Change status · ${modal.task.identifier || modal.task.id}\n${modal.field === 'comment' ? `Comment (optional) · ${modal.comment.length}/4000 · ${wrapBoardText(modal.comment, contentWidth).length} lines` : ''}`,
    columns: contentWidth, rows: 2, bold: true, color: 'cyan' }),
  h(Box, { height: viewport, flexDirection: 'column', flexShrink: 0, overflow: 'hidden' }, ...content.slice(start, start + viewport).map((line, index) =>
    h(Text, { key: index, wrap: 'truncate-end', inverse: !modal.confirm && line.field === modal.field && (line.option === undefined || line.option === modal.index) }, line.text || ' '))),
  h(BoardText, { text: modal.error || `${start + 1}-${Math.min(content.length, start + viewport)}/${content.length}`, columns: contentWidth, rows: 1, color: modal.error ? 'red' : 'gray' }),
  h(Text, { dimColor: true, wrap: 'wrap' }, modal.confirm ? 'PgUp/Dn inspect · Enter apply · Esc back' : '↑↓ select · Tab field · PgUp/Dn · Enter review · Esc cancel'));
}

function AssignmentModal({ modal, setModal, submit, width, height }) {
  const { width: modalWidth, height: modalHeight } = modalSize(width, height, 72, Math.max(9, modal.agents.length + 6));
  const viewport = Math.max(1, modalHeight - 6);
  const start = clampBoardOffset(modal.index - Math.floor(viewport / 2), modal.agents.length - viewport);
  useInput((input, key) => {
    if (modal.busy) return;
    if (key.escape) { setModal(null); return; }
    const move = boardPageDelta(input, key, viewport) ?? (key.downArrow || input === 'j' ? 1 : key.upArrow || input === 'k' ? -1 : undefined);
    if (move !== undefined) { setModal(value => ({ ...value, index: clampBoardOffset(value.index + move, value.agents.length - 1) })); return; }
    if (key.return || input === '\r' || input === '\n') void submit(modal);
  });
  return h(Box, { position: 'absolute', width: modalWidth, height: modalHeight,
    left: Math.max(0, Math.floor((width - modalWidth) / 2)), top: Math.max(0, Math.floor((height - modalHeight) / 2)),
    borderStyle: 'round', borderColor: 'cyan', backgroundColor: 'black', paddingX: 2, flexDirection: 'column', overflow: 'hidden' },
  h(Text, { bold: true, color: 'cyan', wrap: 'truncate-end' }, `Assign · ${modal.task.identifier || modal.task.id}`),
  h(Box, { height: 1 }),
  ...modal.agents.slice(start, start + viewport).map((agent, i) => {
    const active = modal.index === start + i;
    return h(Text, { key: agent.id, inverse: active, bold: active, color: active ? 'cyan' : undefined, wrap: 'truncate-end', flexShrink: 0 },
      `${active ? '●' : '○'} ${agent.name || agent.id} · ${agent.availability}`);
  }),
  modal.error ? h(Text, { color: 'red', wrap: 'truncate-end' }, modal.error) : null,
  h(Box, { flexGrow: 1 }), h(Text, { dimColor: true, wrap: 'truncate-end' }, '↑↓ select · PgUp/Dn · Enter assign · Esc cancel'));
}

function ReviewModal({ modal, setModal, submit, width, height }) {
  const { width: modalWidth, height: modalHeight } = modalSize(width, height, 72, 24);
  const columns = Math.max(1, modalWidth - 6), viewport = Math.max(1, modalHeight - 8);
  const editing = !modal.confirm && modal.decision === 'reject';
  const text = `Candidate ${modal.candidate}\n\nFeedback\n${modal.reason}${editing ? '▏' : ''}${modal.error ? `\nError: ${modal.error}` : ''}`;
  const maxScroll = Math.max(0, wrapBoardText(text, columns).length - viewport);
  const start = clampBoardOffset(modal.scroll ?? (editing ? maxScroll : 0), maxScroll);
  useInput((input, key) => {
    if (modal.busy) return;
    if (key.escape) {
      if (modal.confirm) setModal(value => ({ ...value, confirm: false, scroll: undefined })); else setModal(null);
      return;
    }
    const page = boardPageDelta(input, key, viewport, editing);
    if (page !== undefined) { setModal(value => ({ ...value, scroll: clampBoardOffset(start + page, maxScroll) })); return; }
    if (modal.confirm) { if (key.return || input === '\r' || input === '\n') void submit(modal); return; }
    if (modal.decision === 'reject') {
      if ((key.return || input === '\r' || input === '\n') && !key.shift) {
        if (modal.reason.trim()) setModal(value => ({ ...value, confirm: true, error: '', scroll: 0 }));
        else setModal(value => ({ ...value, error: 'Rejection feedback is required' }));
        return;
      }
      const reason = appendBoardInput(modal.reason, input, key, 4000);
      if (reason !== modal.reason) setModal(value => ({ ...value, reason, scroll: undefined }));
      return;
    }
    if (key.return || input === '\r' || input === '\n') setModal(value => ({ ...value, confirm: true, scroll: 0 }));
  });
  return h(Box, { position: 'absolute', width: modalWidth, height: modalHeight,
    left: Math.max(0, Math.floor((width - modalWidth) / 2)), top: Math.max(0, Math.floor((height - modalHeight) / 2)),
    borderStyle: 'round', borderColor: 'magenta', backgroundColor: 'black', paddingX: 2, flexDirection: 'column', overflow: 'hidden' },
  h(BoardText, { text: `${modal.decision === 'accept' ? 'Approve' : 'Reject'} · ${modal.identifier}`, columns, rows: 2, bold: true, color: 'magenta' }),
  h(BoardText, { text, columns, rows: viewport, scroll: start }),
  modal.confirm ? h(Text, { bold: true, color: 'magenta' }, `Confirm ${modal.decision}`) : null,
  h(Box, { flexGrow: 1 }),
  h(Text, { dimColor: true }, modal.confirm ? 'Enter apply · Esc back' : modal.decision === 'reject' ? 'Type feedback · Enter review · Esc cancel' : 'Enter review · Esc cancel'));
}

function AgentDetailModal({ detail, close, rename, remove, matrixGateway, width, height }) {
  const [scroll, setScroll] = useState(0), [technical, setTechnical] = useState(false);
  const { width: w, height: size } = modalSize(width, height, 100, 26), viewport = Math.max(1, size - 8);
  const agent = detail.data?.agent;
  const lines = (agent ? [
    `Agent: ${agent.displayName || agent.name || 'Unknown agent'}`,
    `Mode: ${agent.mode || 'Unknown'}`, `Availability: ${agent.availabilityLabel || 'Unknown or stale'}`,
    ...(matrixGateway || agent.remote ? [`Matrix: ${agent.remote && agent.matrixUsername ? `@${agent.matrixUsername}` : 'off'}`] : []),
    `Node: ${agent.nodeName || 'Unknown node'}${agent.locality === 'local' ? ' (local node)' : agent.locality === 'remote' ? ' (remote node)' : ''}`, `Workspace: ${agent.directory || 'Not advertised'}`,
    ...(technical ? [`Agent identity: ${agent.id}`, `Node identity: ${agent.nodeId}`, `Conversation identity: ${agent.conversationId || 'None advertised'}`,
      `Binding revision: ${agent.bindingRevision ?? 'Unknown'}`, `Last reported availability: ${agent.reportedAvailability || 'unknown'}`,
      ...(typeof agent.inHerdr === 'boolean' ? [`In Herdr: ${agent.inHerdr ? 'yes' : 'no'}`] : [])] : []),
    `Secrets policy: ${agent.secretsPolicy ? ['projects', 'inject', 'read', 'deny'].map(name =>
      `${name}: ${agent.secretsPolicy[name]?.map(decisionText).join(', ') || '—'}`).join(' · ') : 'Deny all'}`,
    `Machine: ${agent.machineName || 'Not advertised'}${agent.machinePlatform ? ` (${agent.machinePlatform})` : ''}`,
    `Agent last seen: ${lastSeenLabel(agent.lastSeenAt)}`, `Node last seen: ${lastSeenLabel(agent.nodeLastSeenAt)}`,
    ...(agent.lastActivityAt ? [`Last activity: ${lastSeenLabel(agent.lastActivityAt)}`] : []),
    `Capabilities: ${agent.capabilities?.length ? agent.capabilities.join(', ') : 'None advertised'}`,
    ...(agent.standingGrant ? [`Receiving chat: ${agent.conversationId || 'Not attached'}`, `Receiver generation: ${agent.bindingRevision ?? 0}`,
      `Persistent schedules: ${detail.data.persistentSchedules ?? 0}`,
      ...(detail.data.historicalAttempts?.length ? [`Historical pinned attempts: ${detail.data.historicalAttempts.length}. Attachment does not move or replay them.`] : [])] : []),
    '', 'Directory availability is advisory. It does not grant dispatch authority.', '',
    `Outstanding tasks (${detail.data.tasks.length})`,
    ...(detail.data.tasks.length ? detail.data.tasks.flatMap(t => [t.title, `  ${t.attentionLabel || 'State unavailable'}`]) : ['No outstanding tasks reported.']),
  ] : [detail.error ? `Agent detail unavailable: ${detail.error}` : 'Loading agent…']).flatMap(line => wrapBoardText(line, w - 6));
  const maxScroll = Math.max(0, lines.length - viewport), start = Math.min(scroll, maxScroll);
  useInput((input, key) => {
    if (input === 'n' && rename && agent) { void rename(agent); return; }
    if (input === 'x' && remove && agent) { void remove(agent); return; }
    if (key.escape || key.return || input === 'q') { close(); return; }
    if (input === 't') { setTechnical(value => !value); setScroll(0); return; }
    const move = boardPageDelta(input, key, viewport) ?? (key.downArrow || input === 'j' ? 1 : key.upArrow || input === 'k' ? -1 : undefined);
    if (move !== undefined) setScroll(clampBoardOffset(start + move, maxScroll));
  });
  return h(Box, { position: 'absolute', width: w, height: size, left: Math.max(0, Math.floor((width - w) / 2)), top: Math.max(0, Math.floor((height - size) / 2)),
    borderStyle: 'round', borderColor: 'cyan', backgroundColor: 'black', paddingX: 2, flexDirection: 'column', overflow: 'hidden' },
  h(Text, { bold: true, color: 'cyan' }, 'Agent details'),
  h(Box, { height: viewport, flexDirection: 'column', overflow: 'hidden' }, ...lines.slice(start, start + viewport).map((line, i) => h(Text, { key: i, wrap: 'truncate-end' }, line || ' '))),
  h(Box, { flexGrow: 1 }), h(Text, { dimColor: true }, `${start + 1}-${Math.min(lines.length, start + viewport)}/${lines.length}`),
  h(Text, { dimColor: true, wrap: 'truncate-end' }, `j/k · PgUp/PgDn · ${rename ? 'n rename · ' : ''}${remove ? 'x delete · ' : ''}t details · Esc close`));
}

function DetailModal({ detail, close, openOccurrence, openAction, review, openRunResultNotifications, controlSchedule, width, height }) {
  const actions = detail.data?.actions ?? [];
  const taskTabs = [...(actions.length ? ['Actions'] : []), 'Overview', 'Result', 'Comments',
    ...(detail.data?.attachments !== undefined ? ['Attachments'] : []), ...(detail.data?.activity ? ['Activity'] : [])];
  const [tab, setTab] = useState(0);
  const [actionIndex, setActionIndex] = useState(0);
  const [technical, setTechnical] = useState(false);
  const [scrolls, setScrolls] = useState({ Overview: 0, Result: 0, Comments: 0, Attachments: 0, Routine: 0 });
  const detailId = detail.row?.taskId ?? detail.row?.routine?.id ?? detail.data?.task?.id ?? detail.data?.scheduleId;
  useEffect(() => {
    setTab(0); setActionIndex(0); setTechnical(false); setScrolls({ Overview: 0, Result: 0, Comments: 0, Attachments: 0, Routine: 0 });
  }, [detail.kind, detailId]);
  const { width: modalWidth, height: modalHeight } = modalSize(width, height, 100, 26);
  const contentWidth = Math.max(1, modalWidth - 6);
  const title = detail.kind === 'task' ? detail.data?.actions !== undefined ? decisionText(detail.data?.task?.title) : `${detail.data?.task?.identifier || detail.data?.task?.id || 'Task'} · ${detail.data?.task?.title || ''}`
    : `CRON · ${detail.data?.title || ''}`;
  const titleRows = Math.min(3, wrapBoardText(title, contentWidth).length);
  const tabsText = taskTabs.map((name, i) => tab === i ? `[${name}]` : name).join(' · ');
  const tabsRows = wrapBoardText(tabsText, contentWidth).length;
  const footerText = detail.kind === 'task' ? `${actions.length && taskTabs[tab] === 'Actions' ? 'Enter act · ' : detail.data?.review ? 'A approve · F/R reject · ' : ''}↑↓ scroll · PgUp/PgDn · Home/End · Tab section · Esc close`
    : `↑↓ scroll · PgUp/PgDn · [/] occurrences · n notices · ${controlSchedule ? 'x delete · p pause/resume · ' : ''}o task · Esc close`;
  const footerRows = wrapBoardText(footerText, contentWidth).length;
  const viewportHeight = Math.max(1, modalHeight - 2 - titleRows - footerRows - 2 - (detail.kind === 'task' ? tabsRows + 1 : 0));
  const wrapLines = value => wrapBoardText(value, contentWidth);
  let content = [], taskSections;
  const actionStarts = [];
  if (!detail.loading && !detail.error && detail.kind === 'task') {
    const task = detail.data.task;
    const result = detail.data.result;
    taskSections = {
      Actions: [task.attentionLabel || 'Needs your attention', ''],
      Overview: [...(task.reference ? [`Reference: ${task.reference}`, ...(task.source?.metadata?.identifier ? [`Imported alias: ${task.source.metadata.identifier}`] : []), ''] : []),
        'Title', ...wrapLines(task.title), '', ...(task.originKind === 'routine_execution' ? [`Routine occurrence ${task.originRunId}`, ''] : []),
        ...(task.attentionLabel ? [task.attentionLabel, `Responsible: ${task.responsibleName || task.responsibleUserId || 'Not set'}`, `Worker: ${task.executionAgentName || 'None'}`, ''] : []),
        ...(task.executionNodeName ? [`Node: ${task.executionNodeName}`, `Machine: ${task.executionMachineName || 'Not advertised'}`, ''] : []),
        ...(detail.data.attachments?.length ? [`Attachments: ${detail.data.attachments.length}`, ''] : []),
        'Summary', '', ...wrapLines(task.description || 'No description.'), ...(technical ? ['', `Task identity: ${task.id}`] : [])],
      Result: result ? ['Submitted result', '', ...wrapLines(result.summary), '',
        ...(detail.data.actions !== undefined && !technical ? ['Exact candidate identity: press t for technical details'] : [`Candidate  ${result.candidate}`]),
        ...(result.peerFailures?.length ? ['', 'Peer attempts needing attention', ...result.peerFailures.flatMap(peer =>
          wrapLines(`${peer.id}: ${peer.state}${peer.settlement?.evidence ? ` · ${peer.settlement.evidence}` : ''}`))] : []),
        ...(result.deliverables ? ['', 'Deliverables', ...wrapLines(JSON.stringify(result.deliverables))] : []),
        ...(result.checks ? ['', 'Checks', ...wrapLines(JSON.stringify(result.checks))] : [])] : ['No Relay result.'],
      Comments: detail.data.comments?.length ? detail.data.comments.flatMap((comment, index) => [
        `${comment.authorUserId || comment.authorAgentId || 'system'}${comment.createdAt ? ` · ${comment.createdAt}` : ''}`,
        ...wrapLines(comment.body), ...(index < detail.data.comments.length - 1 ? [''] : [])]) : ['No comments.'],
      Attachments: detail.data.attachments?.length ? detail.data.attachments.flatMap((a, index, attachments) => [
        `${clean(a.name)} · ${attachmentSize(a.size)} · ${clean(a.id)} · sha256:${clean(a.sha256.slice(0, 12))}`,
        `Uploaded by ${clean(a.uploadedBy?.type ?? 'unknown')}:${clean(a.uploadedBy?.id ?? '')}${a.createdAt ? ` · ${clean(a.createdAt)}` : ''}`,
        `herdr-relay native task download --output <path> -- ${shellQuote(clean(task.reference || task.id))} ${shellQuote(clean(a.id))}`,
        ...(index < attachments.length - 1 ? [''] : []),
      ]) : ['No attachments.'],
      Activity: detail.data.activity?.length ? detail.data.activity.flatMap(wrapLines) : ['No recorded interactions.'],
    };
    if (taskTabs[tab] === 'Actions') {
      taskSections.Actions = taskSections.Actions.flatMap(wrapLines);
      actions.forEach((item, i) => {
        actionStarts.push(taskSections.Actions.length);
        taskSections.Actions.push(...wrapLines(`${i === actionIndex ? '›' : ' '} ${item.kind === 'question' ? 'Answer question' : item.kind === 'review' ? 'Review result' : 'Acknowledge reminder'}`),
          ...wrapLines(item.summary), '');
      });
    }
    content = taskSections[taskTabs[tab]];
  }
  const routineLayout = detail.kind === 'routine' && detail.data && !detail.loading && !detail.error
    ? routineDetailLayout(detail.data, detail.occurrences, contentWidth) : null;
  content = routineLayout ? routineLayout.lines.map(line => line.text) : actionStarts.length ? content : content.flatMap(wrapLines);
  if (detail.error) content = wrapLines(`Detail failed: ${detail.error}`);
  const scrollKey = detail.kind === 'task' ? taskTabs[tab] : 'Routine';
  const scroll = Math.min(scrolls[scrollKey] ?? 0, Math.max(0, content.length - viewportHeight));
  const setScroll = update => setScrolls(value => ({ ...value,
    [scrollKey]: typeof update === 'function' ? update(value[scrollKey] ?? 0) : update }));
  const maxScroll = Math.max(0, content.length - viewportHeight);
  useInput((input, key) => {
    if (detail.kind === 'routine' && input === 'n') { openRunResultNotifications?.(detail.data); return; }
    if (detail.kind === 'routine' && controlSchedule && detail.data && ['x', 'p'].includes(input)) {
      void controlSchedule(detail.data, input === 'x' ? 'delete' : detail.data.enabled === false || detail.data.state === 'paused' ? 'resume' : 'pause'); return;
    }
    if (detail.kind === 'task' && input === 't') { setTechnical(value => !value); return; }
    const page = boardPageDelta(input, key, viewportHeight);
    if (detail.kind === 'task' && taskTabs[tab] === 'Actions') {
      if (key.return) { void openAction(actions[actionIndex]); return; }
      const move = page ?? (key.downArrow || input === 'j' ? 1 : key.upArrow || input === 'k' ? -1 : undefined);
      if (move !== undefined && actionStarts.length) {
        if (!Number.isFinite(move)) {
          setActionIndex(move < 0 ? 0 : actions.length - 1);
          setScroll(move < 0 ? 0 : maxScroll);
          return;
        }
        const start = actionStarts[actionIndex], end = (actionStarts[actionIndex + 1] ?? content.length) - viewportHeight;
        if (page !== undefined && end > start && (page > 0 ? scroll < end : scroll > start)) {
          setScroll(page > 0 ? Math.min(scroll + page, end) : Math.max(scroll + page, start));
          return;
        }
        const direction = Math.sign(move), target = actionStarts[actionIndex] + move;
        let next = clampBoardOffset(actionIndex + direction, actions.length - 1);
        while (next + direction >= 0 && next + direction < actions.length && direction * (actionStarts[next] - target) < 0) next += direction;
        if (next !== actionIndex) {
          setActionIndex(next);
          const heading = actionStarts[next];
          if (page !== undefined || heading < scroll || heading >= scroll + viewportHeight) setScroll(Math.min(maxScroll, heading));
        } else if (page !== undefined) setScroll(direction > 0 ? maxScroll : 0);
        return;
      }
    }
    if (detail.kind === 'task' && ['A', 'F', 'R'].includes(input)) { review(input); return; }
    if (key.escape || input === 'q' || input === '\r' || input === '\n') close();
    if (detail.kind === 'task' && (key.tab || input === '\t')) {
      setTab(value => (value + (key.shift ? taskTabs.length - 1 : 1)) % taskTabs.length);
      return;
    }
    const move = delta => {
      const next = Math.max(0, Math.min(maxScroll, scroll + delta)); setScroll(next);
      if (routineLayout) {
        const index = routineLayout.lines.slice(next, next + viewportHeight).find(line => line.occurrenceIndex !== undefined)?.occurrenceIndex;
        if (index !== undefined) detail.setOccurrence(index);
      }
    };
    if (routineLayout && (input === '[' || input === ']')) {
      const next = Math.max(0, Math.min(detail.occurrences.length - 1, detail.occurrence + (input === ']' ? 1 : -1)));
      detail.setOccurrence(next); setScroll(Math.min(maxScroll, routineLayout.ranges[next]?.start ?? 0)); return;
    }
    if (key.downArrow || input === 'j') move(1);
    if (key.upArrow || input === 'k') move(-1);
    if (page === -Infinity) { setScroll(0); if (detail.kind === 'routine') detail.setOccurrence(0); }
    else if (page === Infinity) { setScroll(maxScroll); if (detail.kind === 'routine') detail.setOccurrence(Math.max(0, detail.occurrences.length - 1)); }
    else if (page !== undefined) move(page);
    if (detail.kind === 'routine' && input === 'o') void openOccurrence();
  });
  const box = { position: 'absolute', width: modalWidth, height: modalHeight,
    left: Math.max(0, Math.floor((width - modalWidth) / 2)), top: Math.max(0, Math.floor((height - modalHeight) / 2)),
    borderStyle: 'round', borderColor: 'magenta', backgroundColor: 'black', paddingX: 2, flexDirection: 'column', overflow: 'hidden' };
  if (detail.loading) return h(Box, box, h(Text, { color: 'magenta' }, 'Loading detail...'));
  if (detail.error) return h(Box, box, h(Text, { color: 'red' }, 'Detail unavailable'),
    h(BoardText, { text: `Detail failed: ${detail.error}`, columns: contentWidth, rows: viewportHeight, scroll, color: 'red' }),
    h(Text, { dimColor: true }, 'PgUp/PgDn · Esc close'));
  if (detail.kind === 'task') {
    const task = detail.data.task;
    return h(Box, box,
      h(BoardText, { text: title, columns: contentWidth, rows: titleRows, bold: true, color: 'magenta' }),
      h(Text, { dimColor: true }, `${task.status} · ${task.responsibleName || 'Human responsibility'}`),
      h(BoardText, { text: tabsText, columns: contentWidth, rows: tabsRows, color: 'cyan' }),
      h(Box, { height: viewportHeight, flexDirection: 'column', overflow: 'hidden', marginTop: 1 },
        ...content.slice(scroll, scroll + viewportHeight).map((line, index) => h(Text, { key: `${scroll}:${index}`,
          bold: ['Summary', 'Submitted result', 'Deliverables', 'Checks'].includes(line),
          color: line.startsWith('Routine occurrence ') ? 'cyan' : undefined,
          dimColor: ['No comments.', 'No Relay result.'].includes(line) }, line || ' '))),
      h(BoardText, { text: footerText, columns: contentWidth, rows: footerRows, dimColor: true }),
      h(Text, { dimColor: true }, `${content.length ? scroll + 1 : 0}-${Math.min(content.length, scroll + viewportHeight)}/${content.length}`));
  }
  const occurrences = detail.occurrences;
  return h(Box, box,
    h(BoardText, { text: title, columns: contentWidth, rows: titleRows, bold: true, color: 'magenta' }),
    h(Box, { height: viewportHeight, flexDirection: 'column', overflow: 'hidden', marginTop: 1 },
      ...content.slice(scroll, scroll + viewportHeight).map((line, index) => {
        const meta = routineLayout.lines[scroll + index], occurrenceIndex = meta.occurrenceIndex, entry = occurrences[occurrenceIndex];
        return h(Text, { key: `${scroll}:${index}`, wrap: 'truncate-end', bold: meta.heading, inverse: occurrenceIndex !== undefined && occurrenceIndex === detail.occurrence,
          color: entry?.task ? 'cyan' : entry?.mismatch ? 'red' : undefined }, line || ' ');
      })),
    h(BoardText, { text: footerText, columns: contentWidth, rows: footerRows, dimColor: true }),
    h(Text, { dimColor: true }, `${content.length ? scroll + 1 : 0}-${Math.min(content.length, scroll + viewportHeight)}/${content.length}`));
}

export function TaskBoardInkApp({ read, inspectTask, detailTask, detailAgent, detailRoutine, reviewTask, detailInbox, decideInbox, markInboxRead, pendingDecisions, copyToClipboard = copyTextToClipboard,
  listMemories, searchMemories, approveMemory, pinMemory, deleteMemory, listSecrets, listSecretAudit, initialView = 'tasks',
  prepareAgentDelete, deleteAgent, setAgentRemote, prepareScheduleCreation, prepareScheduleCreate, createSchedule, prepareScheduleChange, changeSchedule,
  detailGrant, decideGrant, createGrant, prepareInteractiveRepair, requestInteractiveRepair, pendingGrantDecisions, updateRunResultNotifications, prepareAgentRename, renameAgent, dispatchTask, prepareHandback, handbackTask, assignTask, statusTask, deleteTask, onQuit, interval = 5000, width: fixedWidth, height: fixedHeight }) {
  const window = useWindowSize(); const { exit } = useApp();
  const width = fixedWidth ?? window.columns ?? 100, height = fixedHeight ?? window.rows ?? 30;
  const [board, setBoard] = useState(() => ({ companies: [], agents: [], projects: [], tasks: [], routines: [],
    ...(pendingDecisions ? { inbox: pendingDecisions() } : {}), grants: { pending: [], active: [], history: [] }, nodes: [], fetchedAt: null, warnings: [] }));
  const native = Array.isArray(board.inbox);
  const matrixGateway = board.info?.features?.matrixGateway;
  const matrixBusy = useRef(false);
  const [view, setView] = useState(initialView);
  const includeMemory = view === 'memory';
  const readFixtureMemory = includeMemory && !listMemories;
  const [selectedNativeId, setSelectedNativeId] = useState(null);
  const [decisionModal, setDecisionModal] = useState(null);
  const [settingsModal, setSettingsModal] = useState(null);
  const [renameModal, setRenameModal] = useState(null);
  const [lifecycleModal, setLifecycleModal] = useState(null), [newScheduleModal, setNewScheduleModal] = useState(null);
  const [decisionReceipt, setDecisionReceipt] = useState(null);
  const readsInFlight = useRef(new Set());
  const nativeSelection = useRef(null);
  const [offline, setOffline] = useState(''); const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState(0); const [modal, setModal] = useState(null);
  const [rowScroll, setRowScroll] = useState(0);
  const [assignment, setAssignment] = useState(null); const [reviewModal, setReviewModal] = useState(null);
  const [reviewFeedback, setReviewFeedback] = useState('');
  const [quitting, setQuitting] = useState(false);
  const [notice, updateNotice] = useState(null); const [showDone, setShowDone] = useState(false);
  const setNotice = text => updateNotice(text ? { text } : null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => updateNotice(null), 2000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [showIdle, setShowIdle] = useState(false); const [filter, setFilter] = useState(''); const [searching, setSearching] = useState(false);
  const [collapsed, setCollapsed] = useState(() => new Set()); const [refreshGeneration, setRefreshGeneration] = useState(0);
  const [detail, setDetail] = useState(null); const [occurrence, setOccurrence] = useState(0);
  useEffect(() => {
    let disposed = false, timer, active;
    const refresh = async () => {
      try {
        active = new AbortController(); const value = await read(active.signal, { includeMemory: readFixtureMemory });
        if (!disposed) { setBoard({ ...value, routines: value.routines ?? [], warnings: value.warnings ?? [] }); setOffline(''); setLoaded(true); }
      }
      catch (error) { if (!disposed) {
        setOffline(clean(error.message || error.code || 'offline'));
        if (pendingDecisions) setBoard(value => ({ ...value, inbox: [...pendingDecisions(), ...(value.inbox ?? []).filter(i => i.kind !== 'publication')] }));
        if (pendingGrantDecisions) setBoard(value => ({ ...value, grants: { ...value.grants,
          pending: [...pendingGrantDecisions(), ...(value.grants?.pending ?? []).filter(i => i.kind !== 'publication')] } }));
      } }
      if (!disposed) timer = setTimeout(refresh, interval);
    };
    void refresh();
    return () => { disposed = true; clearTimeout(timer); active?.abort(); };
  }, [read, interval, refreshGeneration, pendingDecisions, pendingGrantDecisions, readFixtureMemory]);
  const taskRows = useMemo(() => {
    const all = buildBoardRows(board, { showDone, showIdle, filter });
    const expanded = new Set(all.filter(row => row.expandable && !collapsed.has(row.id)).map(row => row.id));
    const rows = buildBoardRows(board, { showDone, showIdle, filter, expanded });
    return native ? rows.filter(row => row.type !== 'group' || row.counts.total > 0) : rows;
  }, [board, showDone, showIdle, filter, collapsed]);
  const routineRows = useMemo(() => board.routines.filter(routine => showDone || !routine.cancelled && routine.state !== 'cancelled')
    .map(routine => ({ id: `cron:${routine.id}`, type: 'routine', routine })), [board.routines, showDone]);
  const inboxRows = useMemo(() => (board.inbox ?? []).filter(item => !filter || decisionText(`${item.title} ${item.summary} ${item.from} ${item.stateLabel}`).toLowerCase().includes(filter.toLowerCase()))
    .map(item => ({ id: item.id, type: 'inbox', item })), [board.inbox, filter]);
  const agentRows = useMemo(() => buildAgentRows(board, { filter, collapsed }), [board.agents, board.localNode, filter, collapsed]);
  const rows = useMemo(() => native ? view === 'inbox' ? inboxRows : view === 'agents' ? agentRows : view === 'schedules' ? routineRows : taskRows : [
    ...(routineRows.length ? [{ id: 'section:cron', type: 'section', label: `CRON · ${routineRows.length}` }, ...routineRows] : []),
    { id: 'section:tasks', type: 'section', label: `TASKS · ${taskRows.filter(row => row.type === 'task').length}` },
    ...taskRows,
  ], [native, view, inboxRows, agentRows, routineRows, taskRows]);
  const nativeIndex = selectedNativeId ? rows.findIndex(row => row.id === selectedNativeId) : -1;
  const selectedIndex = native ? nativeIndex >= 0 ? nativeIndex : Math.min(selected, Math.max(0, rows.length - 1)) : rows[selected]?.type === 'section'
    ? Math.max(0, rows.findIndex((row, index) => index >= selected && row.type !== 'section')) : selected;
  useEffect(() => { setRowScroll(0); }, [selectedIndex, selectedNativeId, view, width, height]);
  nativeSelection.current = { view, id: rows[selectedIndex]?.id, index: selectedIndex };
  useEffect(() => {
    if (native && nativeIndex < 0 && rows[selectedIndex]) {
      setSelectedNativeId(current => current === selectedNativeId ? rows[selectedIndex].id : current);
    }
  }, [native, nativeIndex, rows, selectedIndex, selectedNativeId]);
  useEffect(() => { setSelected(value => {
    value = Math.max(0, Math.min(rows.length - 1, value));
    if (rows[value]?.type !== 'section') return value;
    const next = rows.findIndex((row, index) => index >= value && row.type !== 'section');
    return next >= 0 ? next : Math.max(0, rows.findLastIndex(row => row.type !== 'section'));
  }); }, [rows]);
  const openInbox = async item => {
    if (!item || !detailInbox || !decideInbox) { setNotice('Decision interface unavailable'); return; }
    const requestId = randomUUID();
    setDecisionModal({ item: { ...item, summary: 'Loading current decision…', disabled: true }, requestId, stage: 'inspect', index: 0,
      text: '', scroll: 0, technical: false, key: `human-board:${randomUUID()}`, error: '', busy: true });
    try {
      const fresh = await detailInbox({ id: item.id });
      setDecisionModal(value => value?.requestId === requestId ? { ...value, item: fresh, busy: false,
        stage: !fresh.disabled && ['question', 'review'].includes(fresh.kind) ? 'edit' : 'inspect', field: fresh.kind === 'review' ? 'decision' : 'text' } : value);
    } catch (error) {
      setDecisionModal(value => value?.requestId === requestId ? { ...value, busy: false, error: decisionText(error.message) } : value);
    }
  };
  const markSelectedRead = async item => {
    if (!canMarkInboxRead(item)) { setNotice('Select an unread message, informational result or reminder. Enter opens decisions.'); return; }
    if (!markInboxRead) { setNotice('Mark as read is unavailable'); return; }
    if (readsInFlight.current.has(item.entityId)) return;
    readsInFlight.current.add(item.entityId);
    setNotice('Marking item read…');
    try {
      const result = await markInboxRead({ item: { ...item }, key: `human-read:${randomUUID()}` });
      if (result?.state !== 'recorded' || (result.messageId ?? result.notificationId) !== item.entityId) throw Error('Read acknowledgement is unconfirmed. Inspect Inbox.');
      const publications = pendingDecisions?.();
      const selection = nativeSelection.current;
      if (selection.view === 'inbox' && selection.id === item.id) { setSelected(selection.index); setSelectedNativeId(null); }
      setBoard(value => ({ ...value, inbox: [...(publications ?? []), ...(value.inbox ?? []).filter(entry =>
        !(canMarkInboxRead(entry) && entry.entityId === item.entityId) && (!publications || entry.kind !== 'publication'))] }));
      setNotice(result.message || 'Item marked read');
      setRefreshGeneration(value => value + 1);
    } catch (error) {
      setNotice(clean(error.message || 'Read acknowledgement is unconfirmed. Inspect Inbox.'));
      if (pendingDecisions) setBoard(value => ({ ...value, inbox: [...pendingDecisions(), ...(value.inbox ?? []).filter(entry => entry.kind !== 'publication')] }));
    } finally { readsInFlight.current.delete(item.entityId); }
  };
  const submitDecision = async current => {
    setDecisionModal({ ...current, busy: true, locked: true, error: '' });
    try {
      const result = await decideInbox({ item: current.item, key: current.key, body: current.text,
        decision: current.index === 0 ? 'accept' : 'reject', reason: current.text });
      if (result.state !== 'recorded') throw Error('Decision is not confirmed');
      setDecisionModal(null); setDetail(null); setNotice('');
      setDecisionReceipt({ message: result.message || 'Decision recorded', title: current.item.title, kind: current.item.kind });
      setView('inbox'); setFilter(''); setSearching(false); setSelected(0); setSelectedNativeId(null);
      setBoard(value => ({ ...value, inbox: (value.inbox ?? []).filter(item => item.id !== current.item.id) }));
      setRefreshGeneration(value => value + 1);
    } catch (error) {
      setDecisionModal({ ...current, busy: false, locked: true, error: decisionText(error.message || 'Publication is not confirmed. Inspect Inbox.') });
      if (pendingDecisions) setBoard(value => ({ ...value, inbox: [...pendingDecisions(), ...(value.inbox ?? []).filter(i => i.kind !== 'publication')] }));
    }
  };
  const openRunResultNotifications = routine => {
    if (!updateRunResultNotifications || !routine || routine.intent === 'reminder' || routine.state === 'cancelled') { setNotice('Run result settings unavailable'); return; }
    setSettingsModal({ scheduleId: routine.id, expectedRevision: routine.revision,
      policy: { inbox: !!routine.runResultNotifications?.inbox, requester: !!routine.runResultNotifications?.requester },
      index: 0, confirm: false, key: `run-result-settings:${randomUUID()}`, busy: false, error: '' });
    setDetail(null);
  };
  const submitRunResultNotifications = async current => {
    setSettingsModal({ ...current, busy: true, error: '' });
    try {
      const result = await updateRunResultNotifications(current);
      if (result.state !== 'recorded') throw Error('Settings publication is not confirmed');
      setSettingsModal(null); setNotice(result.message); setRefreshGeneration(value => value + 1);
    } catch (error) { setSettingsModal({ ...current, busy: false, locked: true, error: clean(error.message || 'Inspect the original settings publication in Inbox') }); }
  };
  const openAgentRename = async agent => {
    if (offline) { setNotice('Refresh the board connection before renaming'); return; }
    if (!board.agentRenamingAvailable || !prepareAgentRename || !renameAgent) { setNotice('Agent renaming is unavailable. Upgrade the backend and TUI'); return; }
    const requestId = randomUUID();
    setDetail(null); setRenameModal({ requestId, key: `agent-rename:${randomUUID()}`, name: '', busy: true, error: '', confirm: false });
    try {
      const preview = await prepareAgentRename({ agentId: agent.id });
      setRenameModal(value => value?.requestId === requestId ? { ...value, preview, name: preview.name, busy: false } : value);
    } catch (error) { setRenameModal(value => value?.requestId === requestId ? { ...value, busy: false, error: clean(error.message) } : value); }
  };
  const submitAgentRename = async current => {
    setRenameModal({ ...current, busy: true, error: '' });
    try {
      const result = await renameAgent({ ...current.preview, key: current.key, name: current.name });
      if (result.state !== 'recorded' || result.agent?.id !== current.preview.agentId || result.agent?.name !== current.name) throw Error('Agent rename is not confirmed');
      setRenameModal(null); setNotice(result.message || `Agent renamed to ${current.name}`); setRefreshGeneration(value => value + 1);
    } catch (error) {
      const publications = pendingDecisions?.();
      const publication = publications?.find(item => item.key === current.key);
      setRenameModal({ ...current, busy: false, locked: publications ? !!publication : true, refused: publication?.action === 'dismiss',
        error: clean(error.message || 'Rename is unconfirmed. Reconcile the original operation in Inbox') });
      setRefreshGeneration(value => value + 1);
    }
  };
  const lifecycleError = (set, current, error) => {
    const publications = pendingDecisions?.(), publication = publications?.find(item => item.key === current.key);
    set(value => value?.requestId === current.requestId ? { ...current, busy: false, locked: publications ? !!publication : true,
      refused: publication?.action === 'dismiss', error: clean(error.message || 'Acknowledgement is unconfirmed. Reconcile the original operation in Inbox') } : value);
    setRefreshGeneration(value => value + 1);
  };
  const refreshLifecycle = async current => {
    setLifecycleModal(value => value?.requestId === current.requestId ? { ...value, busy: true, error: '' } : value);
    try {
      const preview = current.kind === 'agent' ? await prepareAgentDelete({ agentId: current.itemId }) :
        await prepareScheduleChange({ scheduleId: current.itemId, operation: current.operation });
      setLifecycleModal(value => value?.requestId === current.requestId ? { ...value, preview, busy: false, scroll: preview.eligible ? undefined : 0 } : value);
    } catch (error) { setLifecycleModal(value => value?.requestId === current.requestId ? { ...value, busy: false, error: clean(error.message) } : value); }
  };
  const openLifecycle = async (kind, item, operation = 'delete') => {
    if (offline) { setNotice('Refresh the board connection before making changes'); return; }
    if (kind === 'agent' ? !board.agentDeletionAvailable || !prepareAgentDelete || !deleteAgent :
      !board.scheduleManagementAvailable || !prepareScheduleChange || !changeSchedule) { setNotice('Control unavailable. Upgrade the backend and TUI'); return; }
    const requestId = randomUUID(); setDetail(null);
    const current = { requestId, itemId: item.id, kind, operation, key: `human-${kind}-${operation}:${randomUUID()}`, field: 'reason',
      reason: `Removed from the ${kind === 'agent' ? 'Agents' : 'Schedule'} TUI`, busy: true, confirm: false, error: '' };
    setLifecycleModal(current); await refreshLifecycle(current);
  };
  const submitLifecycle = async current => {
    setLifecycleModal({ ...current, busy: true, locked: true, error: '' });
    try {
      const result = current.kind === 'agent' ? await deleteAgent({ ...current.preview, key: current.key, reason: current.reason.trim() }) :
        await changeSchedule({ ...current.preview, operation: current.operation, key: current.key, reason: current.reason.trim() });
      if (result.state !== 'recorded' || (current.kind === 'agent' ? result.agent?.id !== current.preview.agentId || !result.agent?.deletedAt :
        result.schedule?.id !== current.preview.scheduleId || (current.operation === 'delete' ? !result.schedule.cancelled || result.schedule.definition?.enabled !== false :
          result.schedule.definition?.enabled !== (current.operation === 'resume')))) throw Error('Control acknowledgement does not match the confirmed item');
      setLifecycleModal(null); setNotice(result.message); setRefreshGeneration(value => value + 1);
    } catch (error) { lifecycleError(setLifecycleModal, current, error); }
  };
  const openScheduleCreation = async () => {
    if (offline) { setNotice('Refresh the board connection before creating a schedule'); return; }
    if (!board.scheduleManagementAvailable || !prepareScheduleCreation || !prepareScheduleCreate || !createSchedule) { setNotice('Schedule creation unavailable. Upgrade the backend and TUI'); return; }
    const requestId = randomUUID();
    setNewScheduleModal({ requestId, key: `human-schedule-create:${randomUUID()}`, busy: true, confirm: false, error: '',
      field: 'id', id: '', instructions: '', cron: '0 9 * * *', timezone: 'Africa/Johannesburg', reviewPolicy: 'human', enabled: false, targetIndex: 0, nodeIndex: 0 });
    try {
      const candidates = await prepareScheduleCreation();
      setNewScheduleModal(value => value?.requestId === requestId ? { ...value, candidates, intent: candidates.agents.length ? 'job' : 'reminder', busy: false } : value);
    } catch (error) { setNewScheduleModal(value => value?.requestId === requestId ? { ...value, busy: false, error: clean(error.message) } : value); }
  };
  const previewNewSchedule = async current => {
    setNewScheduleModal({ ...current, busy: true, error: '' });
    try {
      const preview = await prepareScheduleCreate({ payload: scheduleFormPayload(current) });
      setNewScheduleModal(value => value?.requestId === current.requestId ? { ...value, preview, instructions: preview.definition.instructions,
        cron: preview.definition.cron, busy: false, confirm: true, scroll: 0 } : value);
    } catch (error) { setNewScheduleModal(value => value?.requestId === current.requestId ? { ...value, busy: false, error: clean(error.message) } : value); }
  };
  const submitNewSchedule = async current => {
    setNewScheduleModal({ ...current, busy: true, locked: true, error: '' });
    try {
      const result = await createSchedule({ ...current.preview, key: current.key });
      if (result.state !== 'recorded' || result.schedule?.id !== current.preview.id || result.schedule.definition?.enabled !== current.preview.definition.enabled)
        throw Error('Schedule creation acknowledgement does not match its preview');
      setNewScheduleModal(null); setNotice(result.message); setRefreshGeneration(value => value + 1);
    } catch (error) { lifecycleError(setNewScheduleModal, current, error); }
  };
  const submit = async current => {
    const status = current.options[current.index]; setModal({ ...current, busy: true, error: '' });
    try {
      if (status === 'delete') {
        const result = await deleteTask({ companyId: current.task.companyId, taskId: current.task.id,
          expectedRevision: current.revision, key: current.key, reason: 'Deleted from the Ink task board' });
        if (result.state !== 'recorded' || result.deleted !== true || result.outcome?.confirmed !== true ||
          result.task?.id !== current.task.id || result.task?.companyId !== current.task.companyId) throw Error('Deletion is not confirmed');
        setBoard(value => ({ ...value, tasks: value.tasks.filter(task => task.id !== current.task.id || task.companyId !== current.task.companyId) }));
        setNotice(`Deleted ${current.task.identifier || current.task.id}`); setModal(null);
        setRefreshGeneration(value => value + 1);
        return;
      }
      const payload = { status, ...(current.comment.trim() ? { comment: current.comment.trim() } : {}) };
      if (status === 'blocked' && current.needsDescriptor) payload.unblockDescriptor = {
        owner: current.owner === 'board' ? 'board' : { userId: current.task.assigneeUserId }, action: current.action.trim(),
      };
      const result = await statusTask({ companyId: current.task.companyId, taskId: current.task.id,
        expectedRevision: current.revision, key: current.key, reason: 'Status changed from the Ink task board', payload });
      if (result.state !== 'recorded' || result.outcome?.confirmed !== true || result.task?.status !== status) throw Error('Status change is not confirmed');
      setBoard(value => ({ ...value, tasks: value.tasks.map(task => task.id === current.task.id && task.companyId === current.task.companyId
        ? { ...task, status } : task) }));
      setNotice(`Changed ${current.task.identifier || current.task.id} to ${labels[status]}`); setModal(null);
    } catch (error) { setModal({ ...current, busy: false, error: clean(error.message || error.code || 'status failed') }); }
  };
  const submitAssignment = async current => {
    const agent = current.agents[current.index]; setAssignment({ ...current, busy: true, error: '' });
    try {
      if (current.native) {
        if (agent.kind === 'human') {
          const result = await handbackTask({ ...current.preview, key: current.key, reason: current.text });
          if (result.state !== 'recorded') throw Error('Handback is not confirmed');
          setNotice(result.message); setAssignment(null); setRefreshGeneration(value => value + 1); return;
        }
        const result = await dispatchTask({ taskId: current.task.id, expectedRevision: current.task.revision, instanceId: current.task.instanceId, key: current.key,
          payload: { targetAgentId: agent.id, instructions: current.text, ...(current.peerAgentId ? { allowDelegation: true,
            collaboration: { peerAgentIds: [current.peerAgentId], maxRounds: current.maxRounds ?? 2, timeoutSeconds: 600 } } : {}) } });
        if (result.state !== 'recorded' || result.execution?.targetAgentId !== agent.id || result.execution?.taskId !== current.task.id) throw Error('Execution request is not confirmed');
        setNotice(result.message); setAssignment(null); setRefreshGeneration(value => value + 1); return;
      }
      const snapshot = await inspectTask({ companyId: current.task.companyId, taskId: current.task.id });
      if (snapshot.task?.id !== current.task.id || snapshot.task.companyId !== current.task.companyId || !snapshot.revision) throw Error('Assignment preview identity is not confirmed');
      const result = await assignTask({ companyId: current.task.companyId, taskId: current.task.id,
        expectedRevision: snapshot.revision, key: randomUUID(), reason: 'Assigned from the Ink task board', payload: { assigneeAgentId: agent.id } });
      if (result.outcome?.confirmed !== true || result.task?.assigneeAgentId !== agent.id) throw Error('Assignment is not confirmed');
      setBoard(value => ({ ...value, tasks: value.tasks.map(task => task.id === current.task.id && task.companyId === current.task.companyId
        ? { ...task, assigneeAgentId: agent.id, assigneeUserId: null } : task) }));
      setNotice(`Assigned ${current.task.identifier || current.task.id} to ${agent.name || agent.id}`); setAssignment(null);
    } catch (error) {
      const publications = current.native ? pendingDecisions?.() : null;
      const retained = current.native && (publications ? publications.some(item => item.key === current.key) : true);
      setAssignment({ ...current, busy: false, locked: retained, error: clean(error.message || error.code || 'assignment failed') });
      if (publications) setBoard(value => ({ ...value, inbox: [...publications, ...(value.inbox ?? []).filter(item => item.kind !== 'publication')] }));
      if (current.native) setRefreshGeneration(value => value + 1);
    }
  };
  const prepareHuman = async current => {
    setAssignment({ ...current, busy: true, error: '' });
    try {
      if (!prepareHandback || !handbackTask) throw Error('Human handback is unavailable on this board');
      const preview = await prepareHandback({ taskId: current.task.id });
      setAssignment({ ...current, task: preview.task || current.task, busy: false, stage: 'handback', preview, text: '', scroll: undefined });
    } catch (error) { setAssignment({ ...current, busy: false, error: clean(error.message) }); }
  };
  const prepareReview = key => {
    const nativeReview = detail?.data?.actions?.find(item => item.kind === 'review');
    if (nativeReview) { void openInbox(nativeReview); return; }
    const candidate = detail?.data?.review, task = detail?.data?.task;
    if (!candidate || !task || !reviewTask) { setNotice('No pending candidate'); return; }
    if (key === 'R' && !reviewFeedback.trim()) { setNotice('Rejection feedback is required; press F'); return; }
    const decision = key === 'A' ? 'accept' : 'reject';
    setReviewModal({ decision, reason: decision === 'reject' ? reviewFeedback : '', confirm: key === 'A' || key === 'R', busy: false, error: '',
      identifier: task.identifier || task.id, companyId: task.companyId, taskId: task.id, runId: candidate.runId,
      interactionId: candidate.interactionId, candidate: candidate.candidate, expectedRevision: detail.data.revision, key: randomUUID() });
  };
  const submitReview = async current => {
    setReviewModal({ ...current, busy: true, error: '' });
    try {
      const result = await reviewTask({ action: current.decision, companyId: current.companyId, taskId: current.taskId,
        runId: current.runId, interactionId: current.interactionId, candidate: current.candidate,
        expectedRevision: current.expectedRevision, key: current.key, ...(current.reason.trim() ? { reason: current.reason.trim() } : {}) });
      const expected = current.decision === 'accept' ? 'accepted' : 'rejected';
      if (result.state !== 'recorded' || result.receipt?.status !== expected) throw Error('Review decision is not confirmed');
      setReviewFeedback(''); setReviewModal(null); setDetail(null); setNotice(`${current.decision === 'accept' ? 'Approved' : 'Rejected'} ${current.identifier}`);
      setRefreshGeneration(value => value + 1);
    } catch (error) { setReviewModal({ ...current, busy: false, error: clean(error.message || error.code || 'review failed') }); }
  };
  useInput((input, key) => {
    if (includeMemory || view === 'secrets' || native && view === 'grants') return;
    if (modal || assignment || reviewModal || detail || decisionModal || settingsModal || renameModal || lifecycleModal || newScheduleModal) return;
    if (searching) {
      if (key.escape) { setSearching(false); setFilter(''); }
      else if (key.return) setSearching(false);
      else if (key.backspace || key.delete) setFilter(value => [...value].slice(0, -1).join(''));
      else if (input && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(input)) setFilter(value => value + input);
      setSelected(0); setSelectedNativeId(null); setRowScroll(0); return;
    }
    if (key.escape && decisionReceipt) { setDecisionReceipt(null); return; }
    if (input === 'q' || key.escape) { setQuitting(true); (onQuit ?? exit)(); return; }
    if (input === 'h') { setShowDone(value => !value); return; }
    if (input === 'i') { if (native) setNotice('All enrolled agents, including stale reports, are listed in Agents'); else setShowIdle(value => !value); return; }
    if (input === '/') { setSearching(true); return; }
    if (input === 'r') { setRefreshGeneration(value => value + 1); return; }
    if (native && view === 'inbox' && input === 'm' && !key.ctrl && !key.meta) { void markSelectedRead(rows[selectedIndex]?.item); return; }
    if (native && key.tab) {
      const views = nativeBoardViews;
      setView(value => views[(views.indexOf(value) + (key.shift ? views.length - 1 : 1)) % views.length]);
      setSelected(0); setSelectedNativeId(null); return;
    }
    const selectable = index => rows[index]?.type !== 'section';
    const select = next => { setSelected(next); if (native) setSelectedNativeId(rows[next]?.id ?? null); };
    const page = boardPageDelta(input, key, bodyHeight);
    if (page !== undefined) {
      const next = boardListPage(rowBlocks, selectedIndex, rowScroll, bodyHeight, page, selectable);
      if (next.index !== selectedIndex) select(next.index);
      setRowScroll(next.offset);
      return;
    }
    const step = key.downArrow || input === 'j' ? 1 : key.upArrow || input === 'k' ? -1 : 0;
    if (step) {
      let next = selectedIndex + step;
      while (next >= 0 && next < rows.length && !selectable(next)) next += step;
      if (next >= 0 && next < rows.length) { select(next); setRowScroll(0); }
      return;
    }
    if (input === ' ' || key.leftArrow || key.rightArrow) {
      const row = rows[selectedIndex];
      if (key.leftArrow && row?.type === 'agent' && row.groupId) {
        setSelectedNativeId(row.groupId); setSelected(rows.findIndex(parent => parent.id === row.groupId)); return;
      }
      if (row?.expandable) setCollapsed(value => {
        const next = new Set(value);
        if (key.rightArrow) next.delete(row.id);
        else if (key.leftArrow) next.add(row.id);
        else if (next.has(row.id)) next.delete(row.id); else next.add(row.id);
        return next;
      });
      return;
    }
    if (input === 's') {
      const row = rows[selectedIndex];
      if (row?.type !== 'task') { setNotice('Select a task'); return; }
      void inspectTask({ companyId: row.companyId, taskId: row.taskId }).then(snapshot => {
        if (snapshot.task?.id !== row.taskId || snapshot.task.companyId !== row.companyId || !snapshot.revision) throw Error('Status preview identity is not confirmed');
        const humanOwned = snapshot.task.assigneeUserId && !snapshot.task.assigneeAgentId;
        const pending = snapshot.interactions?.some(item => item.status === 'pending');
        const options = [...(humanOwned && !pending ? statuses : []), ...(deleteTask ? ['delete'] : [])];
        if (!options.length) throw Error(pending ? 'Resolve pending candidate or interaction first' : 'Task must be human-owned');
        setModal({ task: snapshot.task, revision: snapshot.revision, key: randomUUID(), options, index: Math.max(0, options.indexOf(snapshot.task.status)),
          field: 'status', comment: '', action: snapshot.task.unblockDescriptor?.action ?? '',
          owner: snapshot.task.unblockDescriptor?.owner === 'board' ? 'board' : 'me',
          needsDescriptor: !(snapshot.task.blockedByIssueIds?.length || snapshot.task.blockedBy?.length || snapshot.task.unblockDescriptor),
          confirm: false, busy: false, error: '' }); setNotice('');
      }).catch(error => setNotice(`Status unavailable: ${clean(error.message)}`));
    }
    if (native && view === 'schedules' && input === 'n') {
      const row = rows[selectedIndex]; if (row?.type === 'routine') openRunResultNotifications(row.routine); return;
    }
    if (native && view === 'agents' && input === 'n') {
      const row = rows[selectedIndex];
      if (row?.type !== 'agent') setNotice('Select an agent to rename'); else void openAgentRename(row.agent);
      return;
    }
    if (native && view === 'agents' && input === 'm' && !key.ctrl && !key.meta && matrixGateway && setAgentRemote) {
      const row = rows[selectedIndex], agent = row?.type === 'agent' ? row.agent : null;
      if (agent?.mode !== 'interactive' || agent.deletedAt || agent.archivedAt) { setNotice('Select an active interactive agent'); return; }
      if (matrixBusy.current) return;
      matrixBusy.current = true;
      const enabled = !agent.remote;
      void setAgentRemote({ agentId: agent.id, enabled, key: randomUUID() }).then(receipt => {
        if (receipt.id !== agent.id || receipt.remote !== enabled) throw Error('Matrix change is not confirmed');
        setBoard(value => ({ ...value, agents: value.agents.map(item => item.id === agent.id
          ? { ...item, remote: receipt.remote, matrixUsername: receipt.matrixUsername } : item) }));
        setNotice(`Matrix ${enabled ? 'enabled' : 'disabled'} for ${clean(agent.displayName ?? agent.name)}`);
      }).catch(error => setNotice(`Matrix change failed: ${clean(error.message)}`)).finally(() => {
        matrixBusy.current = false;
        setRefreshGeneration(value => value + 1);
      });
      return;
    }
    if (native && view === 'schedules' && input === 'c') { void openScheduleCreation(); return; }
    if (native && ['agents', 'schedules'].includes(view) && (input === 'x' || view === 'schedules' && input === 'p')) {
      const row = rows[selectedIndex];
      if (view === 'agents' && row?.type === 'agent') void openLifecycle('agent', row.agent);
      else if (view === 'schedules' && row?.type === 'routine') void openLifecycle('schedule', row.routine,
        input === 'x' ? 'delete' : row.routine.enabled === false || row.routine.state === 'paused' ? 'resume' : 'pause');
      else setNotice(`Select ${view === 'agents' ? 'an agent' : 'a schedule'}`);
      return;
    }
    if (input === 'a') {
      if (native && !dispatchTask) { setNotice('Native execution handover is unavailable'); return; }
      const row = rows[selectedIndex];
      if (row?.type !== 'task') { setNotice('Select a task'); return; }
      let agents = board.agents.filter(agent => agent.companyId === row.companyId && (native
        ? !agent.capabilities?.includes('observation_only') : agent.availability === 'present'))
        .sort((left, right) => (left.locality === 'local' ? 0 : 1) - (right.locality === 'local' ? 0 : 1) ||
          clean(left.nodeName || left.nodeId).localeCompare(clean(right.nodeName || right.nodeId)) ||
          (left.nodeId || '').localeCompare(right.nodeId || '') || clean(left.name || left.id).localeCompare(clean(right.name || right.id)) || left.id.localeCompare(right.id));
      if (native) agents = [{ id: 'human', kind: 'human', displayName: 'You (human)' }, ...agents];
      if (!agents.length) { setNotice('Assignment unavailable: no present agents in this company'); return; }
      setAssignment({ task: row.task, agents, index: Math.max(0, agents.findIndex(agent => agent.id === row.task.assigneeAgentId)), busy: false, error: '',
        ...(native ? { native: true, stage: 'select', text: '', key: `human-dispatch:${randomUUID()}`, collaborationAvailable: !!board.collaborationAvailable,
          peerAgentId: null, maxRounds: 2 } : {}) });
      setNotice(''); return;
    }
    if (key.return || input === 'd' || key.tab) {
      const row = rows[selectedIndex]; if (!row || row.type === 'group') return;
      if (row.type === 'machine') {
        setCollapsed(value => { const next = new Set(value); if (next.has(row.id)) next.delete(row.id); else next.add(row.id); return next; }); return;
      }
      if (row.type === 'inbox') { void openInbox(row.item); return; }
      if (row.type === 'section') return;
      const requestId = randomUUID();
      setOccurrence(0); setDetail({ kind: row.type === 'routine' ? 'routine' : row.type === 'agent' ? 'agent' : 'task', row, requestId, loading: true });
      const request = row.type === 'routine'
        ? detailRoutine({ companyId: row.routine.companyId, scheduleId: row.routine.id })
        : row.type === 'agent' ? detailAgent ? detailAgent({ agentId: row.agent.id }) : Promise.reject(Error('Agent detail is unavailable'))
          : detailTask({ companyId: row.companyId, taskId: row.taskId });
      void request.then(data => setDetail(value => value?.requestId === requestId ? { ...value, loading: false, data } : value))
        .catch(error => setDetail(value => value?.requestId === requestId ? { ...value, loading: false, error: clean(error.message || error.code || 'detail failed') } : value));
    }
  });
  const rowText = row => {
    if (row.type === 'section') return row.label;
    if (row.type === 'inbox') return `${row.item.kind === 'question' ? 'Question' : row.item.kind === 'review' ? 'Review' : row.item.kind === 'run_result' ? 'Run result' : row.item.kind === 'reminder' ? 'Reminder' : 'Publication'} · ${decisionText(row.item.title)}  · ${decisionText(row.item.summary)}`;
    if (row.type === 'routine') return `  ◆ ${row.routine.title}  [${row.routine.state}]  ${row.routine.cron}  next ${row.routine.nextRunAt || '-'}`;
    const fold = row.expandable ? row.expanded ? '▾' : '▸' : '·';
    if (row.type === 'group') return `${fold} ${row.name}${row.agent ? ` / ${row.agent.availability || 'unknown'}` : ''}  · ${row.counts.open} open`;
    const guides = row.guides.map(continuation => continuation ? '│ ' : '  ').join('');
    const branch = row.last ? '└─' : '├─';
    const context = row.context ? ` [via ${row.owner}]` : '';
    const anomaly = row.anomaly ? ` [${row.anomaly}]` : '';
    const subtree = row.descendants ? ` [+${row.descendants}/${row.counts.open} open]` : '';
    if (native && row.task.reference) {
      const prefix = `${guides}${branch}${fold} ${row.task.reference}  `;
      // Reference identity takes precedence over optional tree guides and status.
      const safePrefix = prefix.length + 8 <= width - 4 ? prefix : `${row.task.reference}  `;
      return `${safePrefix}${clean(row.task.title)}${anomaly}${subtree}`;
    }
    return `${guides}${branch}${fold} ${native ? '' : `${row.task.identifier || row.task.id}${context}  `}${clean(row.task.title)}${anomaly}${subtree}`;
  };
  const statusLabel = task => native && task.attentionLabel
    ? `${labels[task.status] ?? task.status} · ${decisionText(task.attentionLabel)}` : `[${labels[task.status] ?? task.status}]`;
  const rowBlocks = layoutBoardRows(rows, { columns: width, native, rowText, statusLabel });
  if (quitting) return null;
  if (view === 'secrets') return h(SecretsPanel, { board, offline, loaded, width, height, listSecrets, listSecretAudit, interval,
    onView: delta => { setView(value => nativeBoardViews[(nativeBoardViews.indexOf(value) + delta + nativeBoardViews.length) % nativeBoardViews.length]); setSelected(0); setSelectedNativeId(null); },
    onQuit: () => { setQuitting(true); (onQuit ?? exit)(); } });
  if (includeMemory) return h(MemoryPanel, { board, offline, loaded, width, height, listMemories, searchMemories, approveMemory, pinMemory, deleteMemory,
    refresh: listMemories ? undefined : (id, patch) => {
      if (id) setBoard(value => ({ ...value, memories: (value.memories ?? []).flatMap(item => item.id !== id ? [item] : patch ? [{ ...item, ...patch }] : []) }));
      setRefreshGeneration(value => value + 1);
    },
    onView: delta => { setView(value => nativeBoardViews[(nativeBoardViews.indexOf(value) + delta + nativeBoardViews.length) % nativeBoardViews.length]); setSelected(0); setSelectedNativeId(null); },
    onQuit: () => { setQuitting(true); (onQuit ?? exit)(); } });
  if (native && view === 'grants') return h(GrantsPanel, { board, offline, loaded, width, height, detailGrant, decideGrant, createGrant, prepareInteractiveRepair, requestInteractiveRepair, pendingGrantDecisions,
    refresh: publications => { if (publications) setBoard(value => ({ ...value, grants: { ...value.grants,
      pending: [...publications, ...(value.grants?.pending ?? []).filter(i => i.kind !== 'publication')] } })); setRefreshGeneration(value => value + 1); },
    onView: delta => { setView(value => nativeBoardViews[(nativeBoardViews.indexOf(value) + delta + nativeBoardViews.length) % nativeBoardViews.length]); setSelected(0); setSelectedNativeId(null); },
    onQuit: () => { setQuitting(true); (onQuit ?? exit)(); } });
  const summary = taskCounts(board.tasks);
  const overlay = Boolean(modal || assignment || reviewModal || detail || decisionModal || settingsModal || renameModal || lifecycleModal || newScheduleModal);
  const localAgentCount = board.agents.filter(agent => board.localNode && agent.nodeId === board.localNode.id).length;
  const nativeCounts = view === 'agents'
    ? `${board.localNode ? `Local node: ${clean(board.localNode.name)} · ${localAgentCount} local` : 'Local node: not identified'} · ${board.agents.filter(a => a.mode === 'interactive').length} interactive   ${board.agents.filter(a => a.mode === 'headless').length} headless`
    : view === 'inbox' ? `${board.inbox?.some(i => i.kind === 'owner_message') ? `${board.inbox.filter(i => i.kind === 'owner_message').length} messages   ` : ''}${board.inbox?.filter(i => i.kind === 'question').length ?? 0} questions   ${board.inbox?.filter(i => i.kind === 'review').length ?? 0} reviews   ${board.inbox?.filter(i => i.kind === 'run_result').length ?? 0} run results   ${board.inbox?.filter(i => i.kind === 'reminder').length ?? 0} reminders`
      : view === 'schedules' ? `${board.routines.filter(r => r.state === 'active').length} active   ${board.routines.filter(r => r.state === 'paused').length} paused`
        : `${summary.open} open   ${summary.active} active   ${summary.blocked} blocked   ${summary.review} in review`;
  const emptyLabel = view === 'inbox' ? offline ? 'Inbox unavailable. Showing last known state.' : !loaded ? 'Loading inbox…' : 'No decisions need your attention.'
    : view === 'agents' ? 'No agents advertised.' : view === 'schedules' ? 'No schedules installed.' : showDone ? 'No matching tasks.' : 'No open tasks.';
  const heading = native ? `RELAY / ${view === 'schedules' ? 'SCHEDULE' : view.toUpperCase()}` : 'RELAY / TASKS';
  const live = `${offline ? 'OFFLINE' : loaded ? '● LIVE' : 'LOADING'}${board.fetchedAt ? ` · last updated ${new Date(board.fetchedAt).toLocaleTimeString('en-GB', { timeZone: 'Africa/Johannesburg', hour12: false })} SAST` : ''}`;
  const header = [heading + ' · ' + (native ? offline ? 'Inbox unavailable: showing cached state' : `${board.agents.length} agents · ${board.inbox.length} need attention` : `${board.companies.length} companies · ${board.agents.length} agents`),
    ...(native ? [nativeBoardTabLine(board, offline, loaded, view, width)] : []),
    native ? `${view === 'agents' && board.localNode ? `LOCAL ${board.localNode.name} · ${localAgentCount} ${localAgentCount === 1 ? 'agent' : 'agents'} · ` : ''}${nativeCounts} · ${live}`
      : `OPEN ${summary.open}  ACTIVE ${summary.active}  BLOCKED ${summary.blocked}  REVIEW ${summary.review}  ${live}`]
    .flatMap(text => wrapBoardText(text, width));
  const pagingHint = `PgUp/Dn · g/G${width >= 100 ? ' · Ctrl+U/D' : ''}`;
  const footer = (searching ? [`/${filter}▏  Enter apply · Esc clear`] : notice ? [notice.text] : native && decisionReceipt
    ? [`✓ ${decisionReceipt.message}`, decisionReceipt.kind === 'question' ? 'Any required review will appear in this Inbox.' : decisionReceipt.title,
      'Esc dismiss acknowledgement · Tab view · Enter open · q quit']
    : [native ? width < 65 ? `j/k · ${pagingHint} · Enter · Tab · Space fold · /`
      : `j/k · ${pagingHint} · Enter open · Tab view · Space fold · / search` : `j/k · ${pagingHint} · Enter/Tab detail · Space/←/→ fold · / search`,
      native ? view === 'schedules' ? `${board.scheduleManagementAvailable && createSchedule ? 'c create · x delete · p pause/resume · ' : ''}n run result notifications · h cancelled · r refresh · q quit`
        : view === 'agents' ? `${matrixGateway && setAgentRemote ? 'm matrix · ' : ''}${board.agentRenamingAvailable && renameAgent ? 'n rename · ' : ''}${board.agentDeletionAvailable && deleteAgent ? 'x delete inactive · ' : ''}r refresh · q quit`
        : view === 'inbox' ? `${markInboxRead ? 'm mark read · ' : ''}r refresh · q quit`
        : `h done · ${dispatchTask ? 'a assign · ' : ''}r refresh · s status · q quit` : 'h done · i idle · r refresh · a assign · s status · q quit'])
    .flatMap(text => wrapBoardText(text, width));
  const bodyHeight = Math.max(1, height - header.length - footer.length - (native ? 3 : 2));
  const visible = boardRowViewport(rowBlocks, selectedIndex, bodyHeight, rowScroll);
  const background = h(Box, { width, height, flexDirection: 'column' },
    ...header.map((line, index) => h(Text, { key: `header:${index}`, wrap: 'truncate-end', flexShrink: 0, dimColor: overlay, color: index === 0 ? 'cyan' : undefined }, line)),
    h(Box, { borderStyle: native ? 'round' : 'single', borderColor: native || modal || assignment || reviewModal ? 'gray' : 'cyan',
      paddingX: native ? 1 : 0, paddingTop: native ? 1 : 0, flexDirection: 'column', flexGrow: 1, overflow: 'hidden' },
      !visible.length && native ? h(Box, { flexGrow: 1, alignItems: 'center', justifyContent: 'center', flexDirection: 'column' },
        h(Text, { dimColor: true, wrap: 'wrap' }, emptyLabel),
        h(Text, { dimColor: true, wrap: 'wrap' }, view === 'tasks' && !showDone ? 'Press h to include completed tasks.' : 'Tab switches views · r refreshes')) : null,
      ...visible.map((line, index) => {
        const row = rows[line.rowIndex], active = line.rowIndex === selectedIndex && !overlay;
        const taskStyle = row.type === 'task' ? taskRowStyle(row.task, Boolean(modal || assignment || reviewModal || detail), row.context) : null;
        const tone = row.local ? 'green' : ['section', 'group', 'machine', 'agent'].includes(row.type) ? 'cyan' : ['routine', 'inbox'].includes(row.type) ? 'magenta' : taskStyle?.color;
        const dimmed = taskStyle?.dimColor ?? Boolean(modal || assignment || reviewModal || detail);
        const style = { inverse: active, dimColor: dimmed, color: tone, bold: line.heading && ['section', 'group', 'machine', 'inbox', 'routine'].includes(row.type), wrap: 'truncate-end' };
        return h(Box, { key: `${row.id}:${index}`, height: 1, flexShrink: 0 },
          h(Box, { width: line.leftWidth, flexGrow: line.leftWidth ? 0 : 1 }, h(Text, style, line.text ?? line.left ?? ' ')),
          line.rightWidth ? h(Box, { width: line.rightWidth, marginLeft: line.gap }, h(Text, style, line.right)) : null);
      })),
    ...footer.map((line, index) => h(Text, { key: `footer:${index}`, wrap: 'truncate-end', flexShrink: 0, dimColor: overlay || !notice && !decisionReceipt,
      color: notice || decisionReceipt ? 'cyan' : undefined }, line)));
  let detailView = detail;
  if (detail?.kind === 'routine' && detail.data) {
    const tasks = new Map(board.tasks.map(task => [`${task.companyId}:${task.id}`, task]));
    const occurrences = detail.data.runs.map(run => {
      const task = run.linkedIssueId ? tasks.get(`${detail.data.companyId}:${run.linkedIssueId}`) : null;
      const match = task && (run.nativeOccurrence ? run.nativeTaskId === task.id
        : task.origin?.kind === 'routine_execution' && task.origin.routineId === detail.data.routineId && task.origin.runId === run.id);
      return { run, task: match ? task : null, mismatch: Boolean(task && !match) };
    });
    detailView = { ...detail, occurrences, occurrence, setOccurrence };
  }
  const openOccurrence = async () => {
    const entry = detailView?.occurrences?.[occurrence]; if (!entry?.task) return;
    const row = { taskId: entry.task.id };
    setDetail({ kind: 'task', row, loading: true });
    try { setDetail({ kind: 'task', row, loading: false, data: await detailTask({ companyId: entry.task.companyId, taskId: entry.task.id }) }); }
    catch (error) { setDetail({ kind: 'task', row, loading: false, error: clean(error.message || error.code || 'detail failed') }); }
  };
  return h(Box, { width, height }, background,
    modal ? h(StatusModal, { modal, setModal, submit, width, height }) : null,
    assignment ? h(assignment.native ? NativeDispatchModal : AssignmentModal, { modal: assignment, setModal: setAssignment, submit: submitAssignment, prepareHuman, width, height }) : null,
    reviewModal ? h(ReviewModal, { modal: reviewModal, setModal: value => {
      if (typeof value === 'function') setReviewModal(current => { const next = value(current); if (next?.reason !== undefined) setReviewFeedback(next.reason); return next; });
      else { if (value?.reason !== undefined) setReviewFeedback(value.reason); setReviewModal(value); }
    }, submit: submitReview, width, height }) : null,
    detailView && !reviewModal && !decisionModal ? detailView.kind === 'agent'
      ? h(AgentDetailModal, { detail: detailView, close: () => setDetail(null), rename: board.agentRenamingAvailable && renameAgent ? openAgentRename : undefined,
        remove: board.agentDeletionAvailable && deleteAgent ? agent => openLifecycle('agent', agent) : undefined, matrixGateway, width, height })
      : h(DetailModal, { detail: detailView, close: () => setDetail(null), openOccurrence, openAction: openInbox, review: prepareReview, openRunResultNotifications,
        controlSchedule: board.scheduleManagementAvailable && changeSchedule ? (routine, operation) => openLifecycle('schedule', routine, operation) : undefined, width, height }) : null,
    renameModal ? h(AgentRenamePanel, { modal: renameModal, setModal: setRenameModal, submit: submitAgentRename, close: () => {
      setRenameModal(null);
      if (renameModal.locked) { setView('inbox'); setSelected(0); setSelectedNativeId(null); }
    }, width, height }) : null,
    settingsModal ? h(RunResultNotificationsPanel, { modal: settingsModal, setModal: setSettingsModal, submit: submitRunResultNotifications, width, height }) : null,
    lifecycleModal ? h(LifecycleDeletePanel, { modal: lifecycleModal, setModal: setLifecycleModal, submit: submitLifecycle, refresh: refreshLifecycle, close: () => {
      setLifecycleModal(null); if (lifecycleModal.locked) { setView('inbox'); setSelected(0); setSelectedNativeId(null); }
    }, width, height }) : null,
    newScheduleModal ? h(ScheduleCreatePanel, { modal: newScheduleModal, setModal: setNewScheduleModal, preview: previewNewSchedule, submit: submitNewSchedule, close: () => {
      setNewScheduleModal(null); if (newScheduleModal.locked) { setView('inbox'); setSelected(0); setSelectedNativeId(null); }
    }, width, height }) : null,
    decisionModal ? h(BoardDecisionModal, { modal: decisionModal, setModal: setDecisionModal, submit: submitDecision, width, height, copyToClipboard }) : null);
}

export async function watchTaskBoardInk(read, options = {}) {
  let instance, resolveQuit;
  const input = options.input ?? process.stdin;
  const quit = new Promise(resolve => { resolveQuit = resolve; });
  instance = render(h(TaskBoardInkApp, { read, ...options, onQuit: () => {
    instance.cleanup(); input.pause?.(); input.unref?.(); resolveQuit();
    if (options.exitProcess) setImmediate(() => process.exit(0));
  } }), {
    stdin: input, stdout: options.output ?? process.stdout, stderr: options.error ?? process.stderr,
    alternateScreen: true, exitOnCtrlC: true,
  });
  try { await Promise.race([quit, instance.waitUntilExit()]); }
  finally {
    instance.cleanup(); input.pause?.(); input.unref?.();
    // Ink retains a read handle on the process TTY after alternate-screen cleanup.
    // This command owns stdin, so close that handle once the board exits.
    if (input === process.stdin) input.destroy?.();
  }
}
