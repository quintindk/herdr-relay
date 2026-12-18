export const memoryPageSize = 50;
// Bound both the displayed list and the number of cursor requests per refresh.
const maxPages = 10;
const maxItems = memoryPageSize * maxPages;

export function memorySelection(items, id, selectedItem) {
  return id && (selectedItem?.id === id || items.some(item => item.id === id)) ? id : null;
}

export async function loadMemoryRange(read, { items: previous = [], cursor, selectedId, verifySelected, signal,
  scanForSelection = false, label = 'Memory', pageSize = memoryPageSize } = {}) {
  const wanted = Math.max(pageSize, Math.min(previous.length, maxItems));
  const items = new Map((cursor ? previous : []).map(item => [item.id, item]));
  let nextCursor = cursor;
  const seen = new Set(cursor ? [cursor] : []);
  let pages = 0;
  const canLoad = () => pages < maxPages && items.size < maxItems;
  const loadPage = async () => {
    const response = await read(nextCursor, Math.min(pageSize, maxItems - items.size), signal);
    signal?.throwIfAborted();
    pages++;
    for (const item of response.items) items.set(item.id, item);
    nextCursor = response.nextCursor;
    if (nextCursor && seen.has(nextCursor)) throw Error(`${label} pagination returned a repeated cursor.`);
    if (nextCursor) seen.add(nextCursor);
  };
  try {
    while (canLoad()) {
      await loadPage();
      if (cursor || items.size >= wanted || !nextCursor) break;
    }
    let selectedItem = null;
    if (!cursor && nextCursor && selectedId && !items.has(selectedId) && scanForSelection) {
      while (nextCursor && !items.has(selectedId) && canLoad()) await loadPage();
    } else if (!cursor && nextCursor && selectedId && !items.has(selectedId) && verifySelected) {
      let verified;
      try { verified = await verifySelected(selectedId, signal); }
      catch (error) { if (error.status !== 404) throw error; }
      signal?.throwIfAborted();
      if (verified?.matches && verified.memory?.id === selectedId) {
        while (nextCursor && !items.has(selectedId) && canLoad()) await loadPage();
        // A capped list is not proof of removal. Keep the separately verified record for the inspector.
        if (nextCursor && !items.has(selectedId)) selectedItem = verified.memory;
      }
    }
    return { items: [...items.values()], nextCursor: items.size < maxItems && !selectedItem ? nextCursor ?? null : null, selectedItem, error: null };
  } catch (error) {
    return { items: [], nextCursor: null, selectedItem: null, error: error.message || `${label} could not load.` };
  }
}
