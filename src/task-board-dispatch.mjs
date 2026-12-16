import React from 'react';
import { Box, Text, useInput } from 'ink';
import { decisionText } from './task-board-decision.mjs';
import { wrapBoardText } from './task-board-view.mjs';
import { BoardText, modalSize, appendBoardInput } from './board-text.mjs';
import { boardPageDelta, clampBoardOffset } from './board-keys.mjs';

const h = React.createElement;
export function assignmentRows(agents, columns) {
  const rows = []; let node;
  agents.forEach((agent, index) => {
    if (agent.kind !== 'human' && agent.nodeId !== node) {
      node = agent.nodeId;
      for (const text of wrapBoardText(`${agent.nodeName || 'Unknown node'}${agent.locality === 'local' ? ' · this node' : ''}`, columns)) rows.push({ text, heading: true });
    }
    const text = agent.kind === 'human' ? 'You (human)' : `  ${agent.displayName || agent.name} · ${agent.availabilityLabel || agent.availability || 'Unknown'} · ${agent.mode || 'Unknown mode'}\n  ${agent.directory || 'Workspace not advertised'}`;
    for (const line of wrapBoardText(text, columns)) rows.push({ text: line, index });
  });
  return rows;
}

export function NativeDispatchModal({ modal, setModal, submit, prepareHuman, width, height }) {
  const agent = modal.agents[modal.index], human = agent?.kind === 'human';
  const peers = modal.agents.filter(peer => peer.kind !== 'human' && peer.id !== agent?.id && !peer.headlessSetupId);
  const peer = peers.find(peer => peer.id === modal.peerAgentId);
  const { width: w, height: size } = modalSize(width, height, 96, 27), columns = Math.max(1, w - 6);
  const rows = assignmentRows(modal.agents, columns), agentLines = [];
  rows.forEach((row, line) => { if (row.index !== undefined) agentLines[row.index] ??= line; });
  const selected = agentLines[modal.index] ?? 0;
  const viewport = Math.max(1, size - 9), start = clampBoardOffset(selected - (viewport > 1 ? 1 : 0), rows.length - viewport);
  const title = modal.stage === 'select' ? 'Assign task' : human ? 'Take back from agent → Todo' : 'Send task';
  const content = modal.stage === 'select' ? '' : human ? modal.preview?.alreadyHuman ? 'Already with you. No outstanding assignment was found. No operation will be created.'
    : `From: ${modal.preview?.workerName || 'Selected worker'} · ${modal.preview?.nodeName || 'Selected node'}\nWithdraw this assignment and return the task to Todo. Unanswered questions are superseded, not answered. History is preserved. Native process termination is not claimed.\n\nReason\n${modal.text}${modal.stage !== 'confirm' ? '▏' : ''}\n${modal.stage === 'confirm' ? '\nConfirm this exact handback.' : ''}`
    : `To: ${agent.displayName || agent.name} · ${agent.nodeName || agent.nodeId}\n${agent.directory || ''}\n` +
      (peer ? `Collaborate with: ${peer.displayName || peer.name} · ${modal.maxRounds ?? 2} peer rounds · 10 minute limit\n` :
        modal.collaborationAvailable ? 'Collaboration: off · Ctrl+B selects a peer\n' : '') + `\nHandover\n${modal.text}▏`;
  const maxScroll = Math.max(0, wrapBoardText(content, columns).length - viewport);
  const editing = modal.stage !== 'confirm' && !modal.locked && !modal.preview?.alreadyHuman;
  const scroll = clampBoardOffset(modal.scroll ?? (editing ? maxScroll : 0), maxScroll);
  useInput((input, key) => {
    if (modal.busy) return;
    if (key.escape) { if (modal.stage !== 'select' && !modal.locked) setModal({ ...modal, stage: 'select', scroll: 0 }); else setModal(null); return; }
    if (modal.stage === 'select') {
      const page = boardPageDelta(input, key, viewport);
      const step = key.downArrow || input === 'j' ? 1 : key.upArrow || input === 'k' ? -1 : 0;
      if (page !== undefined || step) {
        const direction = Math.sign(page ?? step), last = modal.agents.length - 1;
        let next = clampBoardOffset(modal.index + direction, last);
        if (page === Infinity || page === -Infinity) next = direction > 0 ? Math.max(0, last) : 0;
        else if (page !== undefined) {
          const targetLine = selected + page;
          // Keep the new selection within one page of rendered lines, unless even the next agent is further away.
          while (next + direction >= 0 && next + direction <= last && direction * (agentLines[next + direction] - targetLine) <= 0) next += direction;
        }
        setModal({ ...modal, index: next }); return;
      }
      if (key.return) {
        if (human) void prepareHuman(modal);
        else setModal({ ...modal, stage: 'handover', text: '', peerAgentId: null, maxRounds: 2, error: '', scroll: undefined });
      }
      return;
    }
    const page = boardPageDelta(input, key, viewport, editing);
    if (page !== undefined) { setModal({ ...modal, scroll: clampBoardOffset(scroll + page, maxScroll) }); return; }
    if (modal.locked) return;
    if (!human && key.ctrl && input === 'b') {
      if (!modal.collaborationAvailable) { setModal({ ...modal, error: 'Bounded collaboration needs the upgraded backend and nodes' }); return; }
      if (agent.headlessSetupId) { setModal({ ...modal, error: 'Select a general coordinator, not a separately pinned headless job' }); return; }
      if (!peers.length) { setModal({ ...modal, error: 'No independent enrolled peer is available' }); return; }
      const index = peers.findIndex(candidate => candidate.id === modal.peerAgentId);
      setModal({ ...modal, peerAgentId: index === peers.length - 1 ? null : peers[index + 1].id, error: '', scroll: undefined }); return;
    }
    if (!human && key.ctrl && input === 'r' && peer) {
      setModal({ ...modal, maxRounds: (modal.maxRounds ?? 2) % 4 + 1, error: '', scroll: undefined }); return;
    }
    if (key.return && !key.shift) {
      if (human && modal.preview?.alreadyHuman) { setModal(null); return; }
      if (!modal.text.trim()) { setModal({ ...modal, error: human ? 'A handback reason is required' : 'A handover is required' }); return; }
      if (human && modal.stage !== 'confirm') setModal({ ...modal, stage: 'confirm', scroll: 0 });
      else void submit(modal);
      return;
    }
    if (modal.stage === 'confirm') return;
    const text = appendBoardInput(modal.text, input, key, human ? 2000 : 4000);
    if (text !== modal.text) setModal({ ...modal, text, scroll: undefined });
  });
  return h(Box, { position: 'absolute', left: Math.max(0, Math.floor((width - w) / 2)), top: Math.max(0, Math.floor((height - size) / 2)),
    width: w, height: size, borderStyle: 'round', borderColor: 'cyan', backgroundColor: 'black', paddingX: 2, flexDirection: 'column', overflow: 'hidden' },
  h(Text, { bold: true, color: 'cyan' }, title),
  h(BoardText, { text: decisionText(modal.task.title), columns, rows: 2 }),
  modal.stage === 'select' ? h(Box, { height: viewport, flexDirection: 'column', overflow: 'hidden' },
    ...rows.slice(start, start + viewport).map((row, i) => h(Text, { key: i, bold: row.heading, color: row.heading ? 'cyan' : undefined,
      inverse: row.index === modal.index, wrap: 'truncate-end' }, row.text)))
    : h(BoardText, { text: content, columns, rows: viewport, scroll }),
  h(Text, { color: 'red', wrap: 'wrap' }, decisionText(modal.error || '')),
  h(Text, { dimColor: true, wrap: 'wrap' }, modal.busy ? 'Inspecting/publishing…' : modal.locked ? 'Esc close · Reconcile the original request in Inbox' : modal.stage === 'select'
    ? '↑↓ select · Enter inspect · Esc cancel' : modal.preview?.alreadyHuman ? 'Enter/Esc close' : modal.stage === 'confirm'
      ? 'Enter confirm · Esc back' : human ? 'Type reason · PgUp/Dn · Enter preview · Esc back' :
        `${modal.collaborationAvailable ? 'Ctrl+B peer · Ctrl+R rounds · ' : ''}Enter send · Shift+Enter newline · PgUp/Dn · Esc back`));
}
