import type { ConversationProcessBlock } from './conversation-work-process.js';

type Entry = ConversationProcessBlock['entries'][number];
export const WINDOW_THRESHOLD = 80;
type Margins = { marginBlockStart?: string; marginBlockEnd?: string };
export type MountedBlock = {
  block: ConversationProcessBlock;
  style: Margins;
  entries: (Entry & { style?: Margins })[];
};

export function entryKey({ turn, displayItem }: Entry) {
  return turn.sessionId + ':' + displayItem.id;
}

/** Display rows, not raw events, share one viewport budget. The first row of a
 * process is its heading; child rows remain inside that keyed section in the DOM. */
export function indexConversationRows(
  blocks: readonly ConversationProcessBlock[],
  expanded: (block: ConversationProcessBlock) => boolean,
  replyEstimate?: (block: ConversationProcessBlock) => number
) {
  const rows: {
    key: string;
    block: ConversationProcessBlock;
    entry?: Entry;
    top: number;
    end: number;
  }[] = [];
  const positions = new Map<string, number>();
  for (const block of blocks) {
    const key = 'block:' + block.id;
    positions.set(key, rows.length);
    if (!block.groupId)
      for (const entry of block.entries) positions.set(entryKey(entry), rows.length);
    rows.push({ key, block, top: 0, end: 0 });
    if (!block.groupId || !expanded(block)) continue;
    for (const entry of block.entries) {
      const key = entryKey(entry);
      positions.set(key, rows.length);
      rows.push({ key, block, entry, top: 0, end: 0 });
    }
  }
  function baseHeight(i: number, estimate: number) {
    const row = rows[i]!;
    return row.entry
      ? 44
      : row.block.groupId
        ? 36
        : Math.max(estimate, replyEstimate?.(row.block) ?? 0);
  }

  // Only borrow from nearby, unmeasured rows. Bound both the work and the
  // error carried into the next window; the top of history has no spare space.
  function balancePrefix(
    first: number,
    delta: number,
    heights: ReadonlyMap<string, number>,
    estimates: Map<string, number>,
    estimate: number,
    travel = 0
  ) {
    const start = Math.max(0, first - 256);
    // Release deferred corrections during upward travel, not all at the top.
    // Spend only part of the movement so the thumb still advances.
    let debt = delta;
    let total = 0;
    for (let i = start; i < first; i++) {
      const key = rows[i]!.key;
      if (heights.has(key)) continue;
      const base = baseHeight(i, estimate);
      total += base;
      debt += base - (estimates.get(key) ?? base);
    }
    if (!total || (!delta && debt <= 0)) return first;
    const remaining = debt > 0 ? Math.max(0, debt - travel * 0.8) : debt;
    const scale = Math.max(1 / 3, Math.min(2, 1 - remaining / total));
    for (let i = start; i < first; i++) {
      const key = rows[i]!.key;
      if (heights.has(key)) continue;
      if (scale === 1) estimates.delete(key);
      else estimates.set(key, baseHeight(i, estimate) * scale);
    }
    return start;
  }

  // Measurements change offsets, never row identities. Reuse the index while scrolling.
  function layout(
    heights: ReadonlyMap<string, number>,
    blockGap: number,
    recordGap: number,
    estimate: number,
    from = 0,
    estimates?: ReadonlyMap<string, number>
  ) {
    let end = rows[from - 1]?.end ?? 0;
    for (let i = from; i < rows.length; i++) {
      const row = rows[i]!;
      const gap = row.entry ? (rows[i - 1]?.entry ? recordGap : 0) : i ? blockGap : 0;
      row.top = end + gap;
      row.end = end =
        row.top + (heights.get(row.key) ?? estimates?.get(row.key) ?? baseHeight(i, estimate));
    }
  }
  function at(offset: number) {
    let lo = 0,
      hi = rows.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid]!.top <= offset) lo = mid;
      else hi = mid;
    }
    return lo;
  }
  return { rows, positions, layout, at, balancePrefix };
}

export type ConversationRowIndex = ReturnType<typeof indexConversationRows>;

/** A cached short timeline only defers measured replies above two full screens.
 * Keep every unknown row, including process children, in its original position. */
export function measuredReplyPrefix(
  rows: ConversationRowIndex,
  heights: ReadonlyMap<string, number>,
  viewportHeight: number,
  previousFirst?: string
) {
  if (!heights.size || !viewportHeight) return;
  const keep: string[] = [];
  let covered = 0;
  let first = 0;
  for (let i = rows.rows.length - 1; i >= 0; i--) {
    const key = rows.rows[i]!.key;
    const height = heights.get(key);
    if (height === undefined) keep.push(key);
    else if (covered < viewportHeight * 2) covered += height;
    else if (!first) first = i + 1;
  }
  if (!first) return;
  // A refresh may prepend older records between batches. Preserve the first
  // mounted reply by identity; its previous offset is no longer meaningful.
  if (previousFirst !== undefined) {
    first = Math.min(first, rows.positions.get(previousFirst) ?? first);
    if (!first) return;
  }
  // Gaps are part of each measured border box. Only omitted rows need sizes.
  rows.layout(heights, 0, 0, 0);
  return { rows, keep, first };
}

/** Keep isolated pins without mounting intervening records. Grid margins replace
 * omitted rows, so a placeholder never becomes a focus or reading target. */
export function conversationRowWindow(
  index: ConversationRowIndex,
  first: number,
  last: number,
  pins: readonly string[],
  dragging = false
) {
  const { rows, positions } = index;
  const selected = new Set<number>();
  for (let i = first; i <= last; i++) selected.add(i);
  for (const key of pins) {
    const i = positions.get(key);
    if (i !== undefined) selected.add(i);
  }
  // Even an isolated heading needs a child to carry the remaining body height.
  for (const i of selected) if (!rows[i]!.entry && rows[i + 1]?.entry) selected.add(i + 1);
  const result: MountedBlock[] = [];
  // During a thumb drag the outer track holds the full height. Move both
  // boundary gaps out of the sticky slice, even inside one long process.
  let before = 0,
    after = 0;
  let current: MountedBlock | undefined;
  let nextBlock = 0,
    nextChild = 0;
  const ordered = [...selected].sort((a, b) => a - b);
  for (const [at, i] of ordered.entries()) {
    const { block, entry, top, end } = rows[i]!;
    if (current?.block !== block) {
      const start = positions.get('block:' + block.id)!;
      const skip = rows[start]!.top - rows[nextBlock]!.top;
      if (dragging && !current) before = skip;
      current = {
        block,
        style: skip && (!dragging || current) ? { marginBlockStart: skip + 'px' } : {},
        entries: block.groupId ? [] : block.entries
      };
      result.push(current);
      nextChild = start + 1;
      nextBlock = nextChild + (rows[nextChild]?.entry ? block.entries.length : 0);
    }
    if (!entry) continue;
    const skip = top - rows[nextChild]!.top;
    const style: Margins = {};
    if (dragging && at === 0) before += skip;
    else if (skip) style.marginBlockStart = skip + 'px';
    if ((ordered[at + 1] ?? rows.length) >= nextBlock && i + 1 < nextBlock) {
      const gap = rows[nextBlock - 1]!.end - end;
      if (dragging && at === ordered.length - 1) after += gap;
      else style.marginBlockEnd = gap + 'px';
    }
    current.entries.push({ ...entry, style });
    nextChild = i + 1;
  }
  const height = rows.at(-1)!.end;
  if (current && nextBlock < rows.length) {
    const gap = height - rows[nextBlock - 1]!.end;
    if (dragging) after += gap;
    else current.style.marginBlockEnd = gap + 'px';
  }
  return { blocks: result, before, extent: height - before - after, height };
}
