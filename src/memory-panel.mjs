import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { nativeBoardTabs } from './grants-panel.mjs';
import { boardListPage, boardPageDelta, clampBoardOffset } from './board-keys.mjs';
import { boardRowViewport } from './board-row-layout.mjs';
import { appendBoardInput, BoardText, modalSize } from './board-text.mjs';
import { wrapBoardText } from './task-board-view.mjs';
import { decisionText } from './task-board-decision.mjs';

const h = React.createElement;
const statuses = ['Active', 'Proposed', 'Pinned', 'All'];
const scopes = ['All scopes', 'owner', 'agent:*', 'domain:*', 'task:*'];
const scopeMatches = (item, scope) => scope === scopes[0] || (scope.endsWith('*') ? item.scope.startsWith(scope.slice(0, -1)) : item.scope === scope);
const clean = value => decisionText(value ?? '—');
const cleanContent = value => String(value ?? '').split(/\r?\n/).map(clean).join('\n');
const heading = item => `${item.key ? `${clean(item.key)} · ` : ''}${clean(item.scope)} · ${clean(item.kind)} · ${clean(item.status)}${item.pinned ? ' · pinned' : ''}`;
const fields = item => [heading(item), `ID: ${clean(item.id)}`, `Tags: ${clean(item.tags?.join(', ') || '—')}`,
  `Source agent: ${clean(item.sourceAgentId)}`, `Created: ${clean(item.createdAt)}`, `Updated: ${clean(item.updatedAt)}`,
  `Expires: ${clean(item.expiresAt)}`, '', cleanContent(item.content)].join('\n');
const noMemories = [];
const pageSize = 100, rowCap = 500;
const errorText = error => error?.message || error?.code || 'Request failed';

export function MemoryPanel({ board, offline, loaded, width, height, listMemories, searchMemories, approveMemory, pinMemory, deleteMemory, refresh, onView, onQuit }) {
  const [section, setSection] = useState(0), [scopeIndex, setScope] = useState(0), [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false), [result, setResult] = useState(null), [generation, setGeneration] = useState(0);
  const [failure, setFailure] = useState(null);
  const [selectedId, setSelectedId] = useState(null), [indexHint, setIndexHint] = useState(0), [offset, setOffset] = useState(0);
  const [dialog, setDialog] = useState(null), [notice, setNotice] = useState('');
  const busy = useRef(false), request = useRef(null);
  const memories = board.memories ?? noMemories, status = section < 2 ? statuses[section].toLowerCase() : 'all', scope = scopes[scopeIndex];
  const text = query.trim().toLowerCase();
  const pinnedOnly = section === 2 ? true : undefined, selectedScope = scopeIndex ? scope : undefined;
  const lookup = JSON.stringify([text, status, pinnedOnly, selectedScope, generation]);
  const fetchPage = text ? searchMemories : listMemories;
  const online = !offline && board.memoryAvailable;
  const page = result?.lookup === lookup ? result : null;
  const memoryError = (failure?.lookup === lookup && failure.message) || board.memoryError;
  useEffect(() => {
    if (!online || !fetchPage) return;
    const filters = { status, ...(pinnedOnly && { pinnedOnly }), ...(selectedScope && { scope: selectedScope }), limit: pageSize };
    const active = { lookup, filters, nextCursor: null, loadingMore: false };
    request.current = active;
    setFailure(null);
    const load = async () => {
      try {
        const response = await fetchPage(text ? { ...filters, query: text } : filters);
        if (!Array.isArray(response?.items)) throw new Error('Invalid memory page');
        if (request.current === active) {
          active.nextCursor = text ? null : response.nextCursor;
          setResult({ ...response, items: response.items.slice(0, pageSize), lookup });
        }
      } catch (error) {
        if (request.current === active) setFailure({ lookup, message: errorText(error) });
      }
    };
    const timer = text ? setTimeout(load, 150) : undefined;
    if (!text) void load();
    return () => { request.current = null; clearTimeout(timer); };
  }, [text, status, pinnedOnly, selectedScope, lookup, online, fetchPage]);

  const matches = item => scopeMatches(item, scope) && (status === 'all' || item.status === status) && (section !== 2 || item.pinned);
  const terms = text.split(/\s+/);
  const items = ((!offline || !board.memories) ? page?.items : undefined) ?? memories.filter(row => matches(row) && (!text || terms.every(term =>
    [row.key, row.content, row.scope, row.kind, row.tags?.join(' ')].join(' ').toLowerCase().includes(term))));
  const canLoadMore = Boolean(online && listMemories && !text && page?.nextCursor && items.length < rowCap);
  const loading = !loaded || Boolean(online && fetchPage && !page);

  async function loadMore() {
    const active = request.current;
    if (!canLoadMore || active?.lookup !== lookup || active.nextCursor !== page.nextCursor || active.loadingMore) return;
    active.loadingMore = true;
    setFailure(null);
    try {
      const response = await listMemories({ ...active.filters, cursor: page.nextCursor, limit: Math.min(pageSize, rowCap - items.length) });
      if (!Array.isArray(response?.items) || response.nextCursor === page.nextCursor) throw new Error('Invalid next memory page');
      if (request.current === active) {
        const rows = new Map(items.map(row => [row.id, row]));
        for (const row of response.items) rows.set(row.id, row);
        active.nextCursor = response.nextCursor;
        setResult({ ...response, items: [...rows.values()].slice(0, rowCap), lookup });
      }
    } catch (error) {
      if (request.current === active) setFailure({ lookup, message: errorText(error) });
    } finally { active.loadingMore = false; }
  }
  const exact = items.findIndex(item => item.id === selectedId), index = exact >= 0 ? exact : clampBoardOffset(indexHint, items.length - 1);
  const item = items[index];
  useEffect(() => { if (!selectedId && item) setSelectedId(item.id); }, [item, selectedId]);
  const reset = () => { setSelectedId(null); setIndexHint(0); setOffset(0); };
  const select = next => { setIndexHint(next); setSelectedId(items[next]?.id ?? null); };
  const reload = (id, patch) => { setGeneration(value => value + 1); refresh?.(id, patch); };
  const frame = dialog && modalSize(width, height);
  const cols = Math.max(1, (frame?.width ?? width) - 4);
  const currentRow = id => items.find(row => row.id === id) ?? memories.find(row => row.id === id);
  const detail = dialog && (dialog.confirm ? `Delete memory ${clean(dialog.item.key ?? dialog.item.id)}?\nThis cannot be undone.` : fields(currentRow(dialog.item.id) ?? dialog.item));
  const dialogKeys = dialog?.confirm ? 'Enter delete · Esc cancel' : 'a approve · p pin · x delete · PgUp/Dn · Esc close';
  const keysRows = dialog ? wrapBoardText(dialogKeys, cols).length : 0;
  const detailRows = Math.max(1, (frame?.height ?? 6) - 3 - keysRows - (notice ? 1 : 0));
  const header = ['RELAY / MEMORY', nativeBoardTabs(board, offline, loaded).map(([id, title]) => id === 'memory' ? `[${title}]` : title).join('  '),
    `${statuses.map((label, i) => i === section ? `[${label}]` : label).join('  ')} · ${scope}`,
    page?.nextCursor ? `Showing ${items.length} of ${page.total}${canLoadMore ? ' · m more' : items.length >= rowCap ? ' · row limit reached; narrow the filters' : ''}` : null,
    offline ? 'OFFLINE · showing last known state' : null,
    memoryError ? `Memory could not load: ${clean(memoryError)}` : null].filter(Boolean).flatMap(line => wrapBoardText(line, width));
  const footer = [searching ? `/${query}▏` : notice || (text ? `Search: ${query}` : 'Enter inspect · a approve · p pin · x delete'),
    '1–4 status · f scope · / search · r refresh · Tab view · q quit'].flatMap(line => wrapBoardText(line, width)).slice(0, Math.max(1, height - header.length - 3));
  const viewport = Math.max(1, height - header.length - footer.length - 2);
  const blocks = items.map(row => [heading(row), cleanContent(row.content), ...(row.tags?.length ? [`Tags: ${clean(row.tags.join(', '))}`] : []), '']
    .flatMap((line, i) => wrapBoardText(line, Math.max(1, width - 4)).map(text => ({ text, heading: i === 0 }))));

  async function mutate(action, row) {
    if (!row || busy.current) return;
    const callback = { a: approveMemory, p: pinMemory, x: deleteMemory }[action];
    if (offline || !callback) { setNotice('Memory changes are unavailable.'); return; }
    if (action === 'a' && row.status !== 'proposed') { setNotice('Only proposed memories can be approved.'); return; }
    busy.current = true;
    const patch = action === 'a' ? { status: 'active' } : action === 'p' ? { pinned: !row.pinned } : null;
    try {
      await callback({ id: row.id, ...(action === 'p' && patch) });
      setNotice(action === 'a' ? 'Memory approved.' : action === 'x' ? 'Memory deleted.' : patch.pinned ? 'Memory pinned.' : 'Memory unpinned.');
      setDialog(value => action === 'x' ? null : value && { ...value, item: { ...row, ...patch } });
      reload(row.id, patch);
    } catch (error) { setNotice(clean(error.message || 'Memory change failed.')); }
    finally { busy.current = false; }
  }
  useInput((input, key) => {
    if (busy.current) return;
    if (dialog) {
      if (key.escape) { setDialog(dialog.confirm && dialog.back ? dialog.back : null); setNotice(''); return; }
      if (dialog.confirm) { if (key.return) void mutate('x', dialog.item); return; }
      const target = currentRow(dialog.item.id) ?? dialog.item;
      if (input === 'x' && !key.ctrl && !key.meta) { setDialog({ item: target, confirm: true, back: dialog, scroll: 0 }); setNotice(''); return; }
      if (['a', 'p'].includes(input) && !key.ctrl && !key.meta) { void mutate(input, target); return; }
      const delta = boardPageDelta(input, key, detailRows) ?? (key.upArrow || input === 'k' ? -1 : key.downArrow || input === 'j' ? 1 : undefined);
      if (delta !== undefined) setDialog({ ...dialog, scroll: clampBoardOffset(dialog.scroll + delta, wrapBoardText(detail, cols).length - detailRows) });
      return;
    }
    if (searching) {
      if (key.escape) { setQuery(''); setSearching(false); reset(); }
      else if (key.return) setSearching(false);
      else { const next = appendBoardInput(query, input, key, 512).replace(/\n/g, ' '); if (next !== query) { setQuery(next); reset(); } }
      return;
    }
    if (key.tab) { onView(key.shift ? -1 : 1); return; }
    if (key.escape && query) { setQuery(''); reset(); return; }
    if (key.escape || input === 'q') { onQuit(); return; }
    if (key.leftArrow || key.rightArrow || /^[1-4]$/.test(input)) {
      setSection(/^[1-4]$/.test(input) ? Number(input) - 1 : (section + (key.rightArrow ? 1 : 3)) % 4); reset(); return;
    }
    const delta = boardPageDelta(input, key, viewport);
    if (delta !== undefined) {
      const next = boardListPage(blocks, index, offset, viewport, delta);
      select(next.index); setOffset(next.offset); return;
    }
    if (key.downArrow || input === 'j' || key.upArrow || input === 'k') {
      select(clampBoardOffset(index + (key.downArrow || input === 'j' ? 1 : -1), items.length - 1)); setOffset(0); return;
    }
    if (key.ctrl || key.meta) return;
    if (input === 'f') { setScope((scopeIndex + 1) % scopes.length); reset(); }
    if (input === '/') setSearching(true);
    if (input === 'r') reload();
    if (input === 'm') { void loadMore(); return; }
    if (!item) return;
    if (key.return || input === 'x') { setDialog({ item, confirm: input === 'x', scroll: 0 }); setNotice(''); }
    if (['a', 'p'].includes(input)) void mutate(input, item);
  });

  const line = (text, key, style = {}) => h(Text, { key, wrap: 'truncate-end', flexShrink: 0, ...style }, text || ' ');
  return h(Box, { width, height, flexDirection: 'column', justifyContent: dialog ? 'center' : undefined, alignItems: dialog ? 'center' : undefined }, dialog ?
    h(Box, { ...frame, borderStyle: 'round', borderColor: 'yellow', paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
      line(dialog.confirm ? 'Confirm deletion' : 'Memory detail', 'title', { bold: true }),
      h(BoardText, { text: detail, columns: cols, rows: detailRows, scroll: dialog.scroll }),
      notice && line(notice, 'notice', { color: 'cyan' }),
      ...wrapBoardText(dialogKeys, cols).map((text, i) => line(text, i, { dimColor: true }))) :
    h(React.Fragment, null, ...header.map((text, i) => line(text, `header:${i}`, { color: i === 0 ? 'yellow' : undefined })),
      h(Box, { flexGrow: 1, borderStyle: 'round', paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
        !items.length && !memoryError && line(loading ? 'Loading Memory…' :
          !board.memoryAvailable ? 'Memory is unavailable on this backend.' : 'No matching memories.', 'empty', { dimColor: true }),
        ...boardRowViewport(blocks, index, viewport, offset).map((row, i) => line(row.text, i, { bold: row.heading, inverse: row.rowIndex === index }))),
      ...footer.map((text, i) => line(text, `footer:${i}`, { dimColor: !notice, color: notice ? 'cyan' : undefined }))));
}
