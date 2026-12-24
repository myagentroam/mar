import {
  computed,
  inject,
  type CSSProperties,
  type InjectionKey,
  nextTick,
  onBeforeUnmount,
  onUpdated,
  shallowRef,
  watch,
  watchEffect,
  type Ref
} from 'vue';
import { atConversationBottom, conversationJumpEvent } from './conversation-scroll-service.js';
import type { ConversationItem } from '../model/workbench.js';
import { CONVERSATION_RENDER_BATCH_ITEMS } from '../util/conversation-history.js';
import type { ConversationProcessBlock } from '../util/conversation-work-process.js';
import {
  WINDOW_THRESHOLD,
  measuredReplyPrefix,
  conversationRowWindow,
  indexConversationRows,
  type ConversationRowIndex,
  type MountedBlock
} from '../util/conversation-render-window.js';

export const conversationViewportKey: InjectionKey<{
  dragging: Ref<boolean>;
  following: () => boolean;
}> = Symbol('conversation-viewport');

const rowSelector = '[data-window-block], .process-content > [data-entry-key]';

/** One timeline owns its measurements and mounted range. Only the scroll service
 * moves the reader; grouping, disclosure and data paging stay outside this service. */
export function createConversationRenderWindow(options: {
  root: Ref<HTMLElement | undefined>;
  itemCount: Ref<number>;
  totalCount: Ref<number>;
  blocks: Ref<ConversationProcessBlock[]>;
  expanded: (block: ConversationProcessBlock) => boolean;
  hit: () => string | undefined;
  restoringEntry: () => string | undefined;
  capture: (landingKey?: string) => () => void;
}) {
  const windowed = shallowRef(false);
  const track = shallowRef<{ tailHeight: number } | CSSProperties>();
  const measuredHeight = shallowRef(0);
  const mounted = shallowRef<MountedBlock[]>([]);
  const heights = new Map<string, number>();
  const estimates = new Map<string, number>();
  let entering: { first: number; end: number; top: number; travel: number } | undefined;
  let index: ConversationRowIndex | undefined;
  let viewport: HTMLElement | undefined;
  let observer: ResizeObserver | undefined;
  let frame: number | undefined;
  let width = 0,
    blockGap = 0,
    recordGap = 4,
    estimate = 64;
  let lastRange = '';
  let renderedTop = 0;
  const scrollState = inject(conversationViewportKey, undefined);
  // Following can change without a new slice. Protect only the measured part of
  // the indexed tail: an expanding group may not yet occupy its estimated space.
  const trackStyle = computed<CSSProperties | undefined>(() => {
    const current = track.value;
    if (!current || !('tailHeight' in current)) return current;
    if (!scrollState?.following()) return;
    return {
      minHeight: Math.min(current.tailHeight, measuredHeight.value) + 'px',
      alignContent: 'end'
    };
  });
  // Gestures must not invalidate the entire row projection.
  let following = scrollState?.following() ?? false;
  let dragging = false;
  let observed = new Set<HTMLElement>();

  // A few rich replies can span many screens. Remember only geometry, for as
  // long as the pane's immutable items survive, never detached DOM or HTML.
  const replySizes = new WeakMap<ConversationItem, { width: number; height: number }>();
  const replies = new Map<string, ConversationItem>();
  let session: string | undefined;
  let columnWidth = 0;
  let viewportHeight = 0;
  let prefix: ReturnType<typeof measuredReplyPrefix>;

  function completedReply(block: ConversationProcessBlock) {
    const entry = block.entries[0]?.displayItem;
    if (
      !block.groupId &&
      entry?.type === 'item' &&
      entry.item.kind === 'assistant_message' &&
      entry.item.status === 'COMPLETED'
    )
      return entry.item;
  }

  function collectReplies(
    rows: ConversationRowIndex,
    measured?: Map<string, number>,
    observedReplies?: Map<string, ConversationItem>
  ) {
    for (const { key, block } of rows.rows) {
      const item = completedReply(block);
      if (!item) continue;
      observedReplies?.set(key, item);
      if (!measured) continue;
      const box = replySizes.get(item);
      if (box?.width === columnWidth && !measured.has(key)) measured.set(key, box.height);
    }
  }

  function prepareShortWindow(rows: ConversationRowIndex, switching: boolean) {
    const measured = switching || prefix ? new Map<string, number>() : undefined;
    collectReplies(rows, measured, replies);
    if (!measured || !following || dragging || options.hit() || options.restoringEntry()) return;
    const previous = switching ? undefined : prefix?.rows.rows[prefix.first]?.key;
    return measuredReplyPrefix(rows, measured, viewportHeight, previous);
  }

  function extendPrefix(all: boolean) {
    if (!prefix) return;
    const restore = options.capture();
    const { rows, keep } = prefix;
    const first = all ? 0 : Math.max(0, prefix.first - CONVERSATION_RENDER_BATCH_ITEMS);
    prefix = first ? { rows, keep, first } : undefined;
    mounted.value = conversationRowWindow(rows, first, rows.rows.length - 1, keep).blocks;
    void nextTick(restore);
    if (prefix) schedule();
  }

  function pins(root: HTMLElement | undefined) {
    const hit = options.hit();
    const keys = hit ? [hit] : [];
    if (!root) return keys;
    const doc = root.ownerDocument;
    const selection = doc.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      selection.rangeCount &&
      selection.getRangeAt(0).intersectsNode(root)
    ) {
      // A selection can be cleared without another scroll. Listen only while
      // this timeline owns selected rows; the next frame re-arms if necessary.
      doc.addEventListener('selectionchange', schedule, { once: true });
      const range = selection.getRangeAt(0);
      for (const item of root.querySelectorAll<HTMLElement>('[data-entry-key]'))
        if (range.intersectsNode(item)) keys.push(item.dataset.entryKey!);
    }
    const active = doc.activeElement;
    if (active && root.contains(active)) {
      const key =
        active.closest<HTMLElement>('[data-entry-key]')?.dataset.entryKey ??
        active.closest<HTMLElement>('[data-window-block]')?.dataset.windowBlock;
      if (key) keys.push(key);
    }
    return keys;
  }

  function render(top: number, force: boolean, compensate: boolean) {
    if (!index) return;
    const size = viewport?.clientHeight || 600;
    // While dragging, measurements would move the native thumb under the
    // pointer. Render a small moving slice and measure only its final landing.
    const buffer = dragging ? 0.6 : 2;
    const keep = pins(options.root.value);
    let first = index.at(top - size * buffer);
    const last = index.at(top + size * (1 + buffer));
    // Adjacent previews can shrink together. Reserve a screen of ordinary rows
    // by count: a pixel buffer alone can be consumed by a single tall preview.
    if (following && !dragging && last === index.rows.length - 1) {
      const reserve = Math.ceil(size / estimate);
      first = Math.min(first, Math.max(0, last - reserve));
    }
    const range = JSON.stringify([first, last, keep]);
    const travel = renderedTop - top;
    const reading = !following && !dragging;
    const readingUp = reading && compensate && travel > 0 && (travel >= size || !keep.length);
    // A large step can leave only the lower edge of the viewport mounted.
    // Measure up to that edge before restoring, not just above the viewport.
    const fast = readingUp && travel >= size;
    if (!force && lastRange === range && !(estimates.size && readingUp)) {
      renderedTop = top;
      return;
    }
    // A taller viewport can mount unseen rows above a stationary reader, even
    // during a live rebuild. Absorb fractional errors before scrollTop rounds them.
    const stationary = reading && travel === 0 && lastRange !== range && observed.size > 0;
    lastRange = range;
    entering =
      readingUp || stationary
        ? { first, end: index.at(fast ? top + size : top), top, travel }
        : undefined;
    renderedTop = top;
    const landingKey = fast ? index.rows[index.at(top)]!.key : undefined;
    const restore = compensate ? options.capture(landingKey) : undefined;
    const { blocks, height, before, extent } = conversationRowWindow(
      index,
      first,
      last,
      keep,
      dragging
    );
    track.value = dragging
      ? {
          height: height + 'px',
          '--before': before + 'px',
          '--window-edge': Math.min(0, size - extent) + 'px'
        }
      : last === index.rows.length - 1
        ? { tailHeight: height }
        : undefined;
    mounted.value = blocks;
    if (restore) void nextTick(restore);
  }

  // Seed estimates from the first real layout, not a fixed line height. Retain
  // the estimate for this width so scrolling never rescales the entire history.
  function measureWidth(root: HTMLElement, seed?: ConversationRowIndex) {
    width = root.clientWidth;
    heights.clear();
    estimates.clear();
    const style = getComputedStyle(root);
    blockGap = parseFloat(style.rowGap);
    recordGap = parseFloat(style.getPropertyValue('--conversation-record-gap'));
    const sample: number[] = [];
    for (const element of root.querySelectorAll<HTMLElement>(rowSelector)) {
      const { windowBlock, entryKey, processId } = element.dataset;
      const key = windowBlock ?? entryKey!;
      const ordinary = windowBlock && !processId;
      const retain = seed?.positions.has(key);
      if (!ordinary && !retain) continue;
      const height = rowHeight(element);
      if (height <= 0) continue;
      if (ordinary) sample.push(height);
      if (retain) heights.set(key, height);
    }
    sample.sort((a, b) => a - b);
    estimate = sample.length ? Math.min(240, sample[Math.floor(sample.length / 2)]!) : 64;
  }
  function rebuild() {
    const root = options.root.value;
    const blocks = options.blocks.value;
    const next = indexConversationRows(blocks, options.expanded);
    const nextSession = blocks[0]?.entries[0]?.turn.sessionId;
    const switching = session !== nextSession;
    // A queued frame reads the current slice. Let the new session's first
    // resize schedule its own fill instead of consuming the outgoing frame.
    if (switching) cancelFrame();
    session = nextSession;
    replies.clear();
    for (const key of estimates.keys()) if (!next.positions.has(key)) estimates.delete(key);
    for (const key of heights.keys()) if (!next.positions.has(key)) heights.delete(key);
    // Progressive rendering hands long histories to the viewport in one batch.
    // Collapsing a process must not mount all the remaining offscreen replies.
    if (
      !next.rows.length ||
      (next.rows.length <= WINDOW_THRESHOLD && options.itemCount.value <= WINDOW_THRESHOLD) ||
      (root && !viewport) ||
      typeof document === 'undefined'
    ) {
      // Trimming history can replace estimated spacers with real rows above
      // the reader. Let the scroll owner compensate only a surviving anchor.
      const restore =
        index && !following && !dragging && next.rows.length ? options.capture() : undefined;
      track.value = undefined;
      windowed.value = false;
      index = undefined;
      prefix = root && viewport ? prepareShortWindow(next, switching) : undefined;
      mounted.value = prefix
        ? conversationRowWindow(next, prefix.first, next.rows.length - 1, prefix.keep).blocks
        : blocks.map((block) => ({ block, entries: block.entries, style: {} }));
      if (restore) void nextTick(restore);
      return;
    }
    prefix = undefined;
    // Even at the live tail, replacing measured history with the median can
    // collapse the scroll range when an append first enables windowing.
    if (root && (!index || width !== root.clientWidth))
      measureWidth(root, !index ? next : undefined);
    // Seed the virtual tail from the same immutable replies as the first slice.
    // Otherwise the estimated overscan mounts tall replies only to evict them on resize.
    if (!index && width === Math.round(columnWidth)) collectReplies(next, heights);
    next.layout(heights, blockGap, recordGap, estimate, 0, estimates);
    // Rebase before a prepend so its owner can restore the same DOM anchor after patching.
    const oldTop =
      root && viewport
        ? viewport.getBoundingClientRect().top - root.getBoundingClientRect().top
        : 0;
    const row = index?.rows[index.at(oldTop)];
    const key =
      row?.key ?? root?.querySelector<HTMLElement>('[data-window-block]')?.dataset.windowBlock;
    // Restore the neighborhood, not just a single pinned node. Otherwise its
    // estimated prefix is replaced by real neighbors *after* precise positioning.
    const saved = options.restoringEntry();
    const restore = saved === undefined ? undefined : next.positions.get(saved);
    const position = key === undefined ? undefined : next.positions.get(key);
    // While pinned, the post-patch scroll targets the new tail, not the old
    // first visible row. A large append can separate them by many screens.
    const top =
      (following && !dragging) || position === undefined
        ? next.rows.at(-1)!.end - (viewport?.clientHeight || 600)
        : next.rows[position]!.top + oldTop - (row?.top ?? 0);
    windowed.value = true;
    index = next;
    render(restore === undefined ? top : next.rows[restore]!.top, true, false);
  }

  function rowHeight(element: HTMLElement) {
    const body = element.dataset.processId ? element.querySelector('.process-body') : null;
    const bounds = element.getBoundingClientRect();
    return body ? body.getBoundingClientRect().top - bounds.top : bounds.height;
  }
  const dirty = new Set<HTMLElement>();
  function update() {
    frame = undefined;
    // Long restores replace the first slice with the virtual range next frame.
    // Do not build a batch that the range will immediately discard.
    if (prefix) {
      if (options.totalCount.value <= WINDOW_THRESHOLD) extendPrefix(false);
      return;
    }
    const root = options.root.value;
    if (!index || !root || !viewport || !root.clientWidth) return;
    if (dragging) return;
    const pinned = following && atConversationBottom(viewport);
    let top = viewport.getBoundingClientRect().top - root.getBoundingClientRect().top;
    const resized = width !== root.clientWidth;
    if (resized) measureWidth(root);
    let from = resized ? 0 : index.rows.length;
    for (const element of resized ? observed : dirty) {
      const key = element.dataset.windowBlock ?? element.dataset.entryKey!;
      const height = rowHeight(element);
      if (height > 0 && heights.get(key) !== height) {
        heights.set(key, height);
        from = Math.min(from, index.positions.get(key) ?? from);
      }
    }
    dirty.clear();
    const changed = from < index.rows.length;
    if (changed) {
      const row = index.rows[index.at(top)]!;
      const offset = top - row.top;
      index.layout(heights, blockGap, recordGap, estimate, from, estimates);
      top = row.top + offset;
    }
    // Rebase against the corrected end, not a row picked from stale estimates.
    if (pinned) top = index.rows.at(-1)!.end - viewport.clientHeight;
    render(top, changed, true);
  }
  function onScroll() {
    if (prefix && viewport && !atConversationBottom(viewport)) extendPrefix(true);
    const root = options.root.value;
    if (!index || !root || !viewport) return;
    const bottom = !dragging && atConversationBottom(viewport);
    // Native scrollTop can include several screens of growth before the index
    // does. Keep the tail mounted until the observer measures the growing row.
    const top =
      bottom && following
        ? index.rows.at(-1)!.end - viewport.clientHeight
        : viewport.getBoundingClientRect().top - root.getBoundingClientRect().top;
    // Do not wait another paint when the destination lies outside both overscan screens.
    if (dragging || Math.abs(top - renderedTop) > viewport.clientHeight * 2)
      render(top, false, bottom || (!dragging && !following && top < renderedTop));
    else schedule();
  }
  function schedule() {
    if (!dragging && (index || prefix) && frame === undefined)
      frame = requestAnimationFrame(update);
  }
  function cancelFrame() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }
  // Measure newly mounted overscan before the queued anchor restore. Waiting
  // for ResizeObserver would expose the full scroll range change for a frame.
  function settlePrefix(next: Set<HTMLElement>) {
    const range = entering;
    entering = undefined;
    if (!range || !index) return;
    let delta = 0;
    let firstChanged = index.rows.length;
    for (const element of next) {
      if (observed.has(element)) continue;
      const key = element.dataset.windowBlock ?? element.dataset.entryKey!;
      const i = index.positions.get(key);
      // Rows measured before eviction can reflow while detached. Compare their
      // fresh geometry with the index just like a first-time estimate.
      if (i === undefined || i < range.first || i >= range.end) continue;
      const row = index.rows[i]!;
      const height = rowHeight(element);
      if (height <= 0) continue;
      heights.set(key, height);
      estimates.delete(key);
      const error = height - (row.end - row.top);
      if (error !== 0) firstChanged = Math.min(firstChanged, i);
      delta += error;
    }
    // Opposite errors can leave the total unchanged but move an internal boundary.
    if (delta || (range.travel > 0 && estimates.size)) {
      const from = index.balancePrefix(
        range.first,
        delta,
        heights,
        estimates,
        estimate,
        range.travel
      );
      if (from < range.first) firstChanged = from;
    }
    if (firstChanged === index.rows.length) return;
    const reader = index.rows[range.end]!;
    const offset = range.top - reader.top;
    index.layout(heights, blockGap, recordGap, estimate, firstChanged, estimates);
    // Leave any residual displacement to the existing reading-anchor restore.
    render(reader.top + offset, true, false);
  }

  let observedShortWindow: MountedBlock[] | undefined;
  function observe() {
    const root = options.root.value;
    if (!root || !observer || (!index && !replies.size && !observed.size)) return;
    // Short lists only change their row elements when the mounted slice changes.
    if (!index && observedShortWindow === mounted.value) return;
    observedShortWindow = index ? undefined : mounted.value;
    const next = new Set<HTMLElement>();
    if (index || replies.size) {
      for (const row of root.querySelectorAll<HTMLElement>(
        index ? rowSelector : '[data-window-block]'
      )) {
        if (index || replies.has(row.dataset.windowBlock!)) next.add(row);
      }
    }
    settlePrefix(next);
    for (const element of observed)
      if (!next.has(element)) {
        observer.unobserve(element);
        dirty.delete(element);
      }
    // Leading space changes when older turns arrive. Observe the same box we measure.
    for (const element of next)
      if (!observed.has(element)) observer.observe(element, { box: 'border-box' });
    observed = next;
  }
  function disconnect() {
    cancelFrame();
    observer?.disconnect();
    observer = undefined;
    observedShortWindow = undefined;
    observed.clear();
    dirty.clear();
    viewport?.removeEventListener('scroll', onScroll);
    viewport?.removeEventListener(conversationJumpEvent, onScroll);
    viewport?.removeEventListener('focusout', schedule);
    viewport?.ownerDocument.removeEventListener('selectionchange', schedule);
    viewport = undefined;
    measuredHeight.value = columnWidth = viewportHeight = 0;
    heights.clear();
    estimates.clear();
    entering = undefined;
    index = undefined;
    prefix = undefined;
    replies.clear();
  }
  watch(options.root, (root) => {
    disconnect();
    viewport = root?.closest<HTMLElement>('.conversation-scroll') ?? undefined;
    if (!viewport || !root) return;
    observer = new ResizeObserver((entries) => {
      // Use the delivered boxes, not synchronous layout reads during a switch.
      const previousWidth = columnWidth;
      const previousHeight = viewportHeight;
      for (const { target, borderBoxSize, contentRect } of entries) {
        if (target === root) {
          columnWidth = contentRect.width;
          measuredHeight.value = contentRect.height;
        }
        if (target === viewport) viewportHeight = contentRect.height;
        const row = target as HTMLElement;
        if (!observed.has(row)) continue;
        if (index) dirty.add(row);
        const key = row.dataset.windowBlock;
        if (!key) continue;
        const position = index?.positions.get(key);
        const item =
          index && position !== undefined
            ? completedReply(index.rows[position]!.block)
            : replies.get(key);
        const box = borderBoxSize?.[0];
        if (item && box && box.blockSize > 0)
          replySizes.set(item, { width: box.inlineSize, height: box.blockSize });
      }
      // The pane can grow or reflow in the same frame as a cached switch.
      // Its old two-screen budget may now expose a spacer before the next frame.
      if (prefix && (columnWidth !== previousWidth || viewportHeight > previousHeight))
        extendPrefix(true);
      else schedule();
    });
    observer.observe(root);
    observer.observe(viewport);
    viewport.addEventListener('scroll', onScroll, { passive: true });
    viewport.addEventListener(conversationJumpEvent, onScroll);
    viewport.addEventListener('focusout', schedule);
  });
  watchEffect(rebuild);
  if (scrollState) {
    // Sending from history moves the native viewport immediately. Its scroll event
    // may arrive after paint, so mount the destination in the same Vue flush.
    watch(scrollState.following, (active) => {
      following = active;
      if (active && !dragging) onScroll();
    });
    watch(scrollState.dragging, (active) => {
      dragging = active;
      if (active && prefix) extendPrefix(true);
      const root = options.root.value;
      if (!index || !root || !viewport) return;
      const top = viewport.getBoundingClientRect().top - root.getBoundingClientRect().top;
      render(top, true, !active);
      if (!active) schedule();
    });
  }
  onUpdated(observe);
  onBeforeUnmount(disconnect);
  return { mounted, windowed, trackStyle };
}
