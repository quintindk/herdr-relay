const retries = new WeakMap();
const snapshotRetryLimit = 512;
const unscopedRetryLimit = 4096;
export const snapshotIncomplete = 'native_snapshot_incomplete';
export const snapshotBackoffSize = journal => retries.get(journal)?.entries.size ?? 0;

export function snapshotBackedOff(journal, key, clock, scope) {
  const pending = retries.get(journal);
  if (!pending) return false;
  if (pending.entries.get(key) > clock) return true;
  pending.entries.delete(key);
  if (typeof scope === 'string' && scope) {
    if (pending.overflowScopes.get(scope) > clock) return true;
    pending.overflowScopes.delete(scope);
  }
  return false;
}

export function deferSnapshot(journal, key, clock, scope) {
  if (!retries.has(journal)) retries.set(journal, { entries: new Map(), overflowScopes: new Map() });
  const { entries, overflowScopes } = retries.get(journal);
  for (const map of [entries, overflowScopes]) for (const [id, deadline] of map) if (deadline <= clock) map.delete(id);
  const deadline = clock + 60_000;
  if (entries.has(key) || entries.size < snapshotRetryLimit) entries.set(key, deadline);
  else if (typeof scope === 'string' && scope) {
    // Saturation must not evict a live deadline or throttle another binding.
    overflowScopes.set(scope, Math.max(overflowScopes.get(scope) ?? 0, deadline));
  } else if (entries.size < unscopedRetryLimit) entries.set(key, deadline);
}

export function saveIncompleteSnapshot(journal, work, clock = Date.now()) {
  journal.transaction(() => {
    const current = journal.work(work.id);
    if (!work.invocation || !current?.invocation || current.state === 'administratively_abandoned' ||
      current.state === 'conflict' && current.error === snapshotIncomplete ||
      current.invocation.messageId !== work.invocation.messageId) return;
    journal.save({ ...current, state: 'conflict', conflictAt: current.conflictAt ?? new Date(clock).toISOString(),
      observation: { state: 'conflict', reason: snapshotIncomplete },
      ...(current.observation ? { previousSnapshotObservation: current.observation } : {}), error: snapshotIncomplete });
  });
}
