import { CONVERSATION_RENDER_BATCH_ITEMS } from './conversation-history.js';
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
  expanded: (block: ConversationProcessBlock) => boolean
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
  // Walk from the live viewport, never from an absolute scroll offset. Only
  // measured records can consume pixels. Discover unknown neighbors in batches.
  function around(
    first: number,
    last: number,
    above: number,
    below: number,
    heights: ReadonlyMap<string, number>
  ) {
    function edge(at: number, direction: -1 | 1, left: number) {
      while (left > 0 && rows[at + direction]) {
        const next = at + direction;
        const height = heights.get(rows[next]!.key);
        if (height === undefined)
          return Math.max(
            0,
            Math.min(rows.length - 1, at + direction * CONVERSATION_RENDER_BATCH_ITEMS)
          );
        left -=
          height +
          (direction < 0 ? rows[at]!.top - rows[next]!.end : rows[next]!.top - rows[at]!.end);
        at = next;
      }
      return at;
    }
    return { first: edge(first, -1, above), last: edge(last, 1, below) };
  }

  // Redistribute only unused scrollbar space. Already visited records keep
  // their real dimensions; this never selects records for normal reading.
  function distributeTrack(
    first: number,
    delta: number,
    heights: ReadonlyMap<string, number>,
    slots: Map<string, number>,
    step: number,
    travel = 0
  ) {
    const start = Math.max(0, first - 256);
    let count = 0,
      space = -delta;
    for (let i = start; i < first; i++) {
      const key = rows[i]!.key;
      if (heights.has(key)) continue;
      count++;
      space += slots.get(key) ?? step;
    }
    if (!count) return first;
    // Return borrowed space as the user advances, never while stationary.
    space += travel;
    const unit = Math.max(1, space / count);
    for (let i = start; i < first; i++) {
      const key = rows[i]!.key;
      if (heights.has(key)) continue;
      if (unit === step) slots.delete(key);
      else slots.set(key, unit);
    }
    return start;
  }

  // Measurements change offsets, never row identities. Reuse the index while scrolling.
  function layout(
    heights: ReadonlyMap<string, number>,
    blockGap: number,
    recordGap: number,
    navigationStep: number,
    from = 0,
    slots?: ReadonlyMap<string, number>
  ) {
    let end = rows[from - 1]?.end ?? 0;
    for (let i = from; i < rows.length; i++) {
      const row = rows[i]!;
      const gap = row.entry ? (rows[i - 1]?.entry ? recordGap : 0) : i ? blockGap : 0;
      row.top = end + gap;
      row.end = end = row.top + (heights.get(row.key) ?? slots?.get(row.key) ?? navigationStep);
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
  return { rows, positions, layout, at, around, distributeTrack };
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
