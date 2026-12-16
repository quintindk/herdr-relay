export const clampBoardOffset = (offset, max) => Math.max(0, Math.min(offset, max));

// Form fields still allow PageUp/PageDown, but own the other keys while editing.
export function boardPageDelta(input, key, viewport, editing = false) {
  if (key.pageDown) return viewport;
  if (key.pageUp) return -viewport;
  if (editing) return undefined;
  const half = Math.max(1, Math.floor(viewport / 2));
  if (key.ctrl) return input === 'd' ? half : input === 'u' ? -half : undefined;
  if (key.meta) return undefined;
  if (key.home || input === 'g') return -Infinity;
  if (key.end || input === 'G') return Infinity;
}

export function boardListPage(blocks, index, offset, viewport, delta, selectable = () => true) {
  const direction = Math.sign(delta);
  if (!Number.isFinite(delta)) {
    let next = direction < 0 ? 0 : blocks.length - 1;
    while (next >= 0 && next < blocks.length && !selectable(next)) next -= direction;
    return { index: next >= 0 && next < blocks.length ? next : index, offset: 0 };
  }
  const max = Math.max(0, (blocks[index]?.length ?? 0) - viewport);
  const start = clampBoardOffset(offset, max);
  if (direction > 0 ? start < max : start > 0) return { index, offset: clampBoardOffset(start + delta, max) };

  let next = index, lines = 0;
  for (let cursor = index; cursor + direction >= 0 && cursor + direction < blocks.length; cursor += direction) {
    lines += blocks[cursor].length;
    const candidate = cursor + direction;
    if (!selectable(candidate)) continue;
    next = candidate;
    if (lines >= Math.abs(delta)) break;
  }
  // Keep the edge of a tall row visible if there is nowhere further to go.
  return { index: next, offset: next === index ? start : 0 };
}
