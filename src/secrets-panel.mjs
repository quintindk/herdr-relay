import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { nativeBoardTabLine } from './grants-panel.mjs';
import { boardListPage, boardPageDelta, clampBoardOffset } from './board-keys.mjs';
import { boardRowViewport } from './board-row-layout.mjs';
import { appendBoardInput, BoardText, modalSize } from './board-text.mjs';
import { wrapBoardText } from './task-board-view.mjs';
import { decisionText } from './task-board-decision.mjs';
import { auditDecisions, auditModes, sast } from './web/ui-format.js';
import { loadMemoryRange } from './web/memory-view.js';
import { secretMetadata, secretAuditMetadata } from './secrets-metadata.mjs';

const h = React.createElement;
const decisions = ['', ...auditDecisions.map(([value]) => value)], modes = ['', ...auditModes];
const safe = value => decisionText(value ?? '—');
const names = values => values.join(', ') || '—';
const rowCap = 500;
const agentLabel = (row, board) => {
  if (!row.agentId) return row.actorType === 'user' ? 'Owner CLI' : '—';
  const agent = board.agents.find(agent => agent.id === row.agentId);
  return agent?.displayName || agent?.name || row.agentId;
};
const auditFields = (row, board) => [
  ['ID', row.id], ['Timestamp (SAST)', sast(row.at)], ['Actor', `${row.actorType}: ${row.actorId}`],
  ['Agent', agentLabel(row, board)], ['Node', row.nodeId], ['Secret key', row.key], ['Project', row.project],
  ['Mode', row.mode], ['Fields', names(row.fields)], ['Origin', row.origin], ['Reason', row.reason], ['Decision', row.decision],
];
const metadataFields = row => [
  ['Key', row.key], ['Project', row.projectName], ['Fields', names(row.fields)], ['Allowed origins', names(row.allowedOrigins)],
  ['TOTP fields', names(row.totpFields)], ['Has note', row.hasNote ? 'Yes' : 'No'], ['Format', row.invalidFormat ? 'Invalid format' : 'Valid'],
  ['', 'Secret values are never shown.'],
];

export function SecretsPanel({ board, offline, loaded, width, height, listSecrets, listSecretAudit, interval = 5000, onView, onQuit }) {
  const [section, setSection] = useState(0), [decisionIndex, setDecision] = useState(0), [modeIndex, setMode] = useState(0);
  const [auditQuery, setAuditQuery] = useState(''), [metadataQuery, setMetadataQuery] = useState('');
  const [searching, setSearching] = useState(false), [generation, refresh] = useState(0);
  const [page, setPage] = useState(null), [selection, select] = useState(null), [offset, setOffset] = useState(0);
  const [dialog, setDialog] = useState(null);
  const active = useRef(null), cached = useRef(null), selected = useRef(null);
  const audit = section === 0, mode = modes[modeIndex], decision = decisions[decisionIndex];
  const [query, setQuery] = audit ? [auditQuery, setAuditQuery] : [metadataQuery, setMetadataQuery];
  const key = audit ? auditQuery.trim() : '', term = audit ? '' : metadataQuery.trim().toLowerCase();
  const lookup = JSON.stringify([section, audit && mode, audit && decision, audit && key]);
  const online = !offline && board.secretsAvailable;
  const save = result => { cached.current = result; setPage(result); };
  const reload = () => refresh(value => value + 1);
  useEffect(() => {
    if (board.secretsAvailable) return;
    cached.current = null;
    selected.current = null;
    setPage(null);
    select(null);
    setOffset(0);
    setDialog(null);
  }, [board.secretsAvailable]);
  useEffect(() => {
    if (!online) return;
    const request = active.current = { lookup, busy: false, filters: { ...(key && { key }), ...(mode && { mode }), ...(decision && { decision }) } };
    let timer;
    const update = async () => {
      if (request.busy) { timer = setTimeout(update, interval); return; }
      request.busy = true;
      try {
        let result;
        if (audit) result = await loadMemoryRange(async (cursor, limit) => {
          const response = await listSecretAudit({ ...request.filters, limit, ...(cursor && { cursor }) });
          return { items: response.items.map(secretAuditMetadata), nextCursor: response.nextCursor };
        }, { items: cached.current?.lookup === lookup ? cached.current.items : [], selectedId: selected.current,
          scanForSelection: true, label: 'Audit', pageSize: 100 });
        else result = { items: (await listSecrets()).items.map(secretMetadata), nextCursor: null };
        if (active.current === request) save(result.error ? { lookup, items: [], error: true } : { lookup, ...result });
      } catch {
        if (active.current === request) save({ lookup, items: [], error: true });
      } finally {
        request.busy = false;
        if (active.current === request && audit) timer = setTimeout(update, interval);
      }
    };
    if (audit && key) timer = setTimeout(update, 150);
    else void update();
    return () => { active.current = null; clearTimeout(timer); };
  }, [audit, lookup, key, mode, decision, online, listSecrets, listSecretAudit, interval, generation]);

  const result = board.secretsAvailable && page?.lookup === lookup ? page : null;
  const items = useMemo(() => (result?.items ?? []).filter(row => !term ||
    [row.key, row.projectName, row.projectId, ...row.fields].some(value => value?.toLowerCase().includes(term))), [result, term]);
  const index = Math.max(0, items.findIndex(row => row.id === selection)), item = items[index];
  const canLoad = online && audit && result?.nextCursor && items.length < rowCap;
  useEffect(() => {
    selected.current = item?.id ?? null;
    if (result && (item?.id ?? null) !== selection) select(item?.id ?? null);
  }, [item, result, selection]);
  useEffect(() => { if (dialog && !items.some(row => row.id === dialog.id)) setDialog(null); }, [dialog, items]);
  const loadMore = async () => {
    const request = active.current, cursor = result?.nextCursor;
    if (!canLoad || request?.lookup !== lookup || request.busy) return;
    request.busy = true;
    try {
      const { items: more, nextCursor } = await listSecretAudit({ ...request.filters, cursor, limit: Math.min(100, rowCap - items.length) });
      if (nextCursor === cursor) throw Error('Repeated audit cursor');
      const rows = new Map(items.map(row => [row.id, row]));
      for (const raw of more) { const row = secretAuditMetadata(raw); rows.set(row.id, row); }
      if (active.current === request) save({ lookup, items: [...rows.values()].slice(0, rowCap), nextCursor });
    } catch { if (active.current === request) save({ lookup, items: [], error: true }); }
    finally { request.busy = false; }
  };
  const reset = () => { selected.current = null; select(null); setOffset(0); };
  const heading = row => audit ? `${safe(row.key)} · ${safe(row.decision)} · ${safe(row.mode)}` :
    `${safe(row.key)} · ${safe(row.projectName)}${row.totpFields.length ? ' · TOTP' : ''}${row.invalidFormat ? ' · Invalid format' : ''}`;
  const sub = row => audit ? [agentLabel(row, board), row.origin, row.reason, sast(row.at)].filter(Boolean).map(safe).join(' · ') :
    `${row.fields.length} ${row.fields.length === 1 ? 'field' : 'fields'}`;
  const blocks = items.map(row => [heading(row), sub(row)].flatMap((text, i) =>
    wrapBoardText(text, Math.max(1, width - 4)).map(text => ({ text, heading: i === 0 }))));
  const header = ['RELAY / SECRETS', nativeBoardTabLine(board, offline, loaded, 'secrets', width),
    audit ? '[Audit]  Secrets' : 'Audit  [Secrets]', audit && board.secretsAvailable ? `Decision: ${decision || 'All'} · Mode: ${mode || 'All'}` : null,
    canLoad ? `${items.length} audit records · m more` : items.length >= rowCap && audit ? '500 rows · narrow the filters' : null,
    offline ? 'OFFLINE · showing last known state' : null].filter(Boolean).flatMap(text => wrapBoardText(text, width));
  const footer = [searching ? `/${query}▏ · Enter apply · Esc clear` : query.trim() ? `${audit ? 'Key' : 'Search'}: ${query.trim()}` : null,
    audit ? '1/2 sections · f decision · t mode · / key' : '1/2 sections · / key, project or field · metadata only',
    'Enter inspect · PgUp/Dn · g/G · r refresh · Tab view · q quit'].filter(Boolean).flatMap(text => wrapBoardText(text, width));
  const viewport = Math.max(1, height - header.length - footer.length - 2);
  const detail = dialog && items.find(row => row.id === dialog.id);
  const frame = modalSize(width, height), cols = frame.width - 4;
  const detailText = detail ? (audit ? auditFields(detail, board) : metadataFields(detail))
    .map(([label, value]) => label ? `${label}: ${safe(value)}` : safe(value)).join('\n') : '';
  const modalKeys = wrapBoardText('PgUp/Dn · Home/End · Esc close', cols), detailRows = Math.max(1, frame.height - modalKeys.length - 3);

  useInput((input, keypress) => {
    if (detail) {
      if (keypress.escape || input === 'q') { setDialog(null); return; }
      const delta = boardPageDelta(input, keypress, detailRows) ?? (keypress.upArrow || input === 'k' ? -1 : keypress.downArrow || input === 'j' ? 1 : undefined);
      if (delta !== undefined) setDialog({ ...dialog, scroll: clampBoardOffset(dialog.scroll + delta, wrapBoardText(detailText, cols).length - detailRows) });
      return;
    }
    if (searching) {
      if (keypress.escape) { setQuery(''); setSearching(false); reset(); }
      else if (keypress.return) setSearching(false);
      else { setQuery(value => appendBoardInput(value, input, keypress, 128).replace(/\n/g, ' ')); reset(); }
      return;
    }
    if (keypress.tab) { onView(keypress.shift ? -1 : 1); return; }
    if (keypress.escape && query) { setQuery(''); reset(); return; }
    if (keypress.escape || input === 'q') { onQuit(); return; }
    if (keypress.leftArrow || keypress.rightArrow || input === '1' || input === '2') {
      const next = input === '1' ? 0 : input === '2' ? 1 : 1 - section;
      if (next !== section) { setSection(next); reset(); }
      return;
    }
    const delta = boardPageDelta(input, keypress, viewport);
    if (delta !== undefined) {
      const next = boardListPage(blocks, index, offset, viewport, delta);
      select(items[next.index]?.id ?? null); setOffset(next.offset); return;
    }
    if (keypress.ctrl || keypress.meta) return;
    if (keypress.downArrow || keypress.upArrow || input === 'j' || input === 'k') {
      const next = clampBoardOffset(index + (keypress.downArrow || input === 'j' ? 1 : -1), items.length - 1);
      select(items[next]?.id ?? null); setOffset(0); return;
    }
    if (input === 'r') reload();
    if (audit && input === 'f') { setDecision((decisionIndex + 1) % decisions.length); reset(); }
    if (audit && input === 't') { setMode((modeIndex + 1) % modes.length); reset(); }
    if (input === '/') setSearching(true);
    if (input === 'm') void loadMore();
    if (keypress.return && item) setDialog({ id: item.id, scroll: 0 });
  });

  const line = (text, key, style = {}) => h(Text, { key, flexShrink: 0, wrap: 'truncate-end', ...style }, text || ' ');
  const status = !loaded ? 'Loading Secrets…' : !board.secretsAvailable ? 'Secrets broker is not enabled. Configure secrets.json on the backend.' :
    result?.error ? 'Secrets could not load. Press r to retry.' : offline ? 'Secrets are unavailable while offline.' :
    !result ? 'Loading Secrets…' : 'No matching records.';
  return h(Box, { width, height, flexDirection: 'column', justifyContent: detail ? 'center' : undefined, alignItems: detail ? 'center' : undefined }, detail ?
    h(Box, { ...frame, borderStyle: 'round', borderColor: 'yellow', paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
      line(audit ? 'Audit detail' : 'Secret metadata', 'title', { bold: true }),
      h(BoardText, { text: detailText, columns: cols, rows: detailRows, scroll: dialog.scroll }),
      ...modalKeys.map((text, i) => line(text, i, { dimColor: true }))) :
    h(React.Fragment, null, ...header.map((text, i) => line(text, `header:${i}`, { color: i === 0 ? 'yellow' : undefined })),
      h(Box, { flexGrow: 1, borderStyle: 'round', paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
        ...(!items.length ? wrapBoardText(status, Math.max(1, width - 4)).map((text, i) => line(text, `status:${i}`, { dimColor: true })) : []),
        ...boardRowViewport(blocks, index, viewport, offset).map((row, i) => line(row.text, i, { bold: row.heading, inverse: row.rowIndex === index }))),
      ...footer.map((text, i) => line(text, `footer:${i}`, { dimColor: true }))));
}
