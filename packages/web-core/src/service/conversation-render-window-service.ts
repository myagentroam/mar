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
import type { ConversationItem, ConversationTurn } from '../model/workbench.js';
import {
  CONVERSATION_INITIAL_RENDER_ITEMS,
  CONVERSATION_RENDER_BATCH_ITEMS,
  conversationPayload
} from '../util/conversation-history.js';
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

const DEFAULT_ROW_HEIGHT = 64;
const rowSelector = '[data-window-block], .process-content > [data-entry-key]';

/** One timeline owns its measurements and mounted range. Only the scroll service
 * moves the reader; grouping, disclosure and data paging stay outside this service. */
export function createConversationRenderWindow(options: {
  root: Ref<HTMLElement | undefined>;
  itemCount: Ref<number>;
  totalCount: Ref<number>;
  windowIdentity: () => readonly ConversationTurn[];
  finishPreview: () => void;
  blocks: () => ConversationProcessBlock[] | undefined;
  expanded: (block: ConversationProcessBlock) => boolean;
  hit: () => string | undefined;
  restoringEntry: () => string | undefined;
  capture: (landingKey?: string) => () => void;
}) {
  const windowed = shallowRef(false);
  const track = shallowRef<{ tailHeight: number } | CSSProperties>();
  const measuredHeight = shallowRef(0);
  const measuringHeight = shallowRef(0);
  const mounted = shallowRef<MountedBlock[]>([]);
  // A cached pane restores the same immutable window. Transfer its numeric
  // geometry, never DOM or projected rows, without copying the history on switch.
  type Geometry = {
    width: number;
    height: number;
    estimate: number;
    heights: Map<string, number>;
    estimates: Map<string, number>;
  };
  const geometry = new WeakMap<readonly ConversationTurn[], Geometry>();
  let activeTurns: readonly ConversationTurn[] | undefined;
  let restoring: Geometry | undefined;
  let heights = new Map<string, number>();
  let estimates = new Map<string, number>();
  let entering:
    { first: number; end: number; top: number; travel: number; landing?: number } | undefined;
  let index: ConversationRowIndex | undefined;
  let viewport: HTMLElement | undefined;
  let observer: ResizeObserver | undefined;
  let frame: number | undefined;
  let width = 0,
    blockGap = 0,
    recordGap = 4,
    estimate = DEFAULT_ROW_HEIGHT;
  let lastRange = '';
  let renderedTop = 0;
  let renderedBuffer = 0;
  const scrollState = inject(conversationViewportKey, undefined);
  // Following can change without a new slice. Protect only the measured part of
  // the indexed tail: an expanding group may not yet occupy its estimated space.
  const trackStyle = computed<CSSProperties | undefined>(() => {
    if (measuringHeight.value)
      return {
        minHeight: measuringHeight.value + 'px',
        alignContent: 'start',
        overflowAnchor: 'none'
      };
    const current = track.value;
    if (!current || !('tailHeight' in current)) return current;
    if (!scrollState?.following()) return;
    return {
      minHeight: Math.min(current.tailHeight, measuredHeight.value) + 'px',
      // The scroll service owns the tail. Native anchoring can otherwise
      // move it back after the last frame of a process expansion.
      overflowAnchor: 'none',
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

  // A median row is a poor placeholder for a multi-screen reply. Estimate
  // explicit Markdown breaks and wrapping once per immutable reply and width.
  // Keep guesses out of measured geometry and never scan the streaming item.
  const replyEstimates = new WeakMap<ConversationItem, { width: number; height: number }>();
  function replyEstimate(block: ConversationProcessBlock) {
    const item = completedReply(block);
    if (!item || !width) return 0;
    const cached = replyEstimates.get(item);
    if (cached?.width === width) return cached.height;
    const text = conversationPayload(item.payload)?.text;
    let height = 0;
    if (typeof text === 'string') {
      // Approximate the reading column in half-em cells, leaving both insets.
      const cells = Math.max(1, Math.floor((width - 24) / 7));
      let end = 0;
      for (const match of text.matchAll(/[^\r\n]+/g)) {
        const line = match[0];
        if (end) height += match.index - end > (text[end] === '\r' ? 2 : 1) ? 36 : 24;
        end = match.index + line.length;
        if (line.length * 2 > cells) {
          let length = line.length;
          for (let i = 0; i < line.length; i++) if (line.charCodeAt(i) > 255) length++;
          height += 24 * (Math.ceil(length / cells) - 1);
        }
      }
    }
    // Bound the estimate by the text alone. The sample already includes row chrome.
    if (height) height += 24;
    replyEstimates.set(item, { width, height });
    return height;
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

  function readingUpward(top: number) {
    return !dragging && !following && top < renderedTop;
  }

  function render(top: number, force: boolean, compensate: boolean, inSpacer = false) {
    if (!index) return;
    const size = viewport?.clientHeight || 600;
    // While dragging, measurements would move the native thumb under the
    // pointer. Render a small moving slice and measure only its final landing.
    // Following only needs a lead-in above the tail. Restore the full reading
    // buffer as soon as the reader leaves it, without dropping pinned rows.
    renderedBuffer = size * (dragging ? 0.6 : following ? 1 : 2);
    const keep = pins(options.root.value);
    let first = index.at(top - renderedBuffer);
    let last = index.at(top + size + renderedBuffer);
    const travel = renderedTop - top;
    const reading = !following && !dragging;
    // A seek into a spacer has no surviving DOM anchor. Measure the destination
    // in either direction, without mistaking travel inside a tall row for a seek.
    const seek = compensate && reading && inSpacer;
    const fast = seek || (compensate && reading && travel >= size);
    const landing = fast || inSpacer ? index.at(top) : undefined;
    // Adjacent previews can shrink together. Reserve a screen of ordinary rows
    // by count: a pixel buffer alone can be consumed by a single tall preview.
    if (inSpacer && landing !== undefined) {
      const row = index.rows[landing]!;
      // A nearly collapsed landing must not pull in the whole history.
      const reserve = Math.min(
        WINDOW_THRESHOLD,
        Math.ceil(size / Math.min(estimate, row.end - row.top))
      );
      last = Math.max(last, Math.min(index.rows.length - 1, landing + reserve));
    } else if (following && !dragging && last === index.rows.length - 1) {
      const reserve = Math.ceil(size / estimate);
      first = Math.min(first, Math.max(0, last - reserve));
    }
    const range = JSON.stringify([first, last, keep]);
    // Pins preserve DOM identity, not scroll intent. settlePrefix already
    // excludes isolated rows outside the incoming window.
    const readingUp = compensate && readingUpward(top);
    if (!force && lastRange === range && !(estimates.size && readingUp)) {
      renderedTop = top;
      return;
    }
    // A taller viewport can mount unseen rows above a stationary reader, even
    // during a live rebuild. Absorb fractional errors before scrollTop rounds them.
    const changedRange = lastRange !== range;
    const stationary = reading && travel === 0 && changedRange && observed.size > 0;
    const swap = compensate && changedRange && readingUp ? options.root.value : undefined;
    lastRange = range;
    entering =
      seek && landing !== undefined
        ? { first, end: last + 1, top, travel, landing }
        : readingUp || stationary
          ? { first, end: index.at(fast ? top + size : top), top, travel }
          : undefined;
    renderedTop = top;
    const landingKey = landing === undefined ? undefined : index.rows[landing]!.key;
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
    // Only the incoming prefix is under manual anchoring. Leave ordinary
    // resizes (e.g. an image decoding above the reader) to the browser.
    if (swap) measuringHeight.value = swap.offsetHeight;
    mounted.value = blocks;
    if (restore)
      void nextTick(() => {
        restore();
        if (swap) measuringHeight.value = 0;
      });
  }

  // Width invalidates measured heights, not the population sampled at entry.
  // On resize, resample only rows that represented the previous median. If
  // none remain mounted, keep the baseline rather than extrapolating a tall tail.
  function measureWidth(root: HTMLElement, seed?: ConversationRowIndex) {
    width = root.clientWidth;
    dirty.clear();
    const previous = heights;
    heights = new Map();
    estimates.clear();
    const style = getComputedStyle(root);
    blockGap = parseFloat(style.rowGap);
    recordGap = parseFloat(style.getPropertyValue('--conversation-record-gap'));
    if (!seed) return;
    const sample: number[] = [];
    for (const element of index ? observed : root.querySelectorAll<HTMLElement>(rowSelector)) {
      const { windowBlock, entryKey, processId } = element.dataset;
      const key = windowBlock ?? entryKey!;
      const ordinary = windowBlock && !processId;
      if (!seed.positions.has(key)) continue;
      const height = rowHeight(element);
      if (height <= 0) continue;
      if (ordinary && (!index || previous.get(key) === estimate)) sample.push(height);
      heights.set(key, height);
    }
    if (sample.length) {
      sample.sort((a, b) => a - b);
      estimate = Math.min(240, sample[Math.floor(sample.length / 2)]!);
    }
  }
  function switchWindow(turns: readonly ConversationTurn[]) {
    // Never consume the outgoing frame against the incoming slice.
    cancelFrame();
    if (activeTurns && restoring) geometry.set(activeTurns, restoring);
    else if (index && activeTurns && width) {
      geometry.set(activeTurns, {
        width,
        height: index.rows.at(-1)!.end,
        estimate,
        heights,
        estimates
      });
    }
    // Take ownership once. A Watch snapshot may replace the source array
    // between the preview and full projection without changing the session.
    restoring = geometry.get(turns);
    if (restoring) geometry.delete(turns);
    estimate = DEFAULT_ROW_HEIGHT;
    heights = new Map();
    estimates = new Map();
    index = undefined;
    entering = undefined;
  }

  function rebuild() {
    const root = options.root.value;
    const blocks = options.blocks();
    if (!blocks) return;
    const next = indexConversationRows(blocks, options.expanded, replyEstimate);
    const nextSession = blocks[0]?.entries[0]?.turn.sessionId;
    const switching = session !== nextSession;
    const turns = options.windowIdentity();
    if (switching) switchWindow(turns);
    activeTurns = turns;
    session = nextSession;
    replies.clear();
    // Progressive rendering hands long histories to the viewport in one batch.
    // Collapsing a process must not mount all the remaining offscreen replies.
    if (
      !next.rows.length ||
      (next.rows.length <= WINDOW_THRESHOLD &&
        options.itemCount.value <= CONVERSATION_INITIAL_RENDER_ITEMS) ||
      (root && !viewport) ||
      typeof document === 'undefined'
    ) {
      // Trimming history can replace estimated spacers with real rows above
      // the reader. Let the scroll owner compensate only a surviving anchor.
      const restore =
        index && !following && !dragging && next.rows.length ? options.capture() : undefined;
      // The first paint only projects the tail. Keep the missing prefix in
      // the scroll range until the full index takes over on the next frame.
      if (options.itemCount.value >= options.totalCount.value) restoring = undefined;
      track.value = restoring
        ? { minHeight: restoring.height + 'px', alignContent: 'end' }
        : undefined;
      windowed.value = false;
      if (index) {
        heights.clear();
        estimates.clear();
        index = undefined;
      }
      prefix = root && viewport ? prepareShortWindow(next, switching) : undefined;
      if (prefix) {
        const slice = conversationRowWindow(next, prefix.first, next.rows.length - 1, prefix.keep);
        // The bottom-aligned track already reserves the cached range. A measured prefix
        // can exceed that estimate and briefly push the tail past its restored position.
        if (restoring) delete slice.blocks[0]?.style.marginBlockStart;
        mounted.value = slice.blocks;
      } else {
        mounted.value = blocks.map((block) => ({ block, entries: block.entries, style: {} }));
      }
      if (restore) void nextTick(restore);
      return;
    }
    prefix = undefined;
    // Only the full window has the settled column width. During the preview
    // a newly mounted pane can still be negotiating its scrollbar gutter.
    const retainedRange = restoring?.width === root?.clientWidth ? restoring : undefined;
    if (retainedRange) {
      // The mounted tail may consist of just one oversized reply. It is not
      // a representative sample for re-estimating the entire unseen prefix.
      ({ width, estimate, heights, estimates } = retainedRange);
    } else if (root && (!index || width !== root.clientWidth)) {
      // Only seed from this session's own first batch, never the outgoing DOM.
      measureWidth(root, switching ? undefined : next);
      // Seed the virtual tail from the same immutable replies as the first slice.
      // Otherwise the estimated overscan mounts tall replies only to evict them on resize.
      if (!index && width === Math.round(columnWidth)) collectReplies(next, heights);
      // The first preview block was flush against the top. Once it has a
      // predecessor, its cached border box lacks the leading separation.
      if (!index && !switching) {
        const first = root.querySelector<HTMLElement>('[data-window-block]');
        const key = first?.dataset.windowBlock;
        if (key && first.classList.contains('is-flush') && next.positions.get(key))
          heights.delete(key);
      }
    }
    restoring = undefined;
    for (const key of estimates.keys()) if (!next.positions.has(key)) estimates.delete(key);
    for (const key of heights.keys()) if (!next.positions.has(key)) heights.delete(key);
    // Rebase before a prepend so its owner can restore the same DOM anchor after patching.
    const { top: oldTop, inSpacer } =
      root && viewport ? reconcileReadingTop(root, viewport) : { top: 0, inSpacer: false };
    next.layout(heights, blockGap, recordGap, estimate, 0, estimates);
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
    // The preview already spans the cached range. Its first mounted row is a
    // tail sample, not the origin of a seek into the unmounted prefix.
    const top =
      retainedRange && (!following || dragging)
        ? oldTop
        : (following && !dragging) || position === undefined
          ? next.rows.at(-1)!.end - (viewport?.clientHeight || 600)
          : next.rows[position]!.top + oldTop - (row?.top ?? 0);
    windowed.value = true;
    index = next;
    // A streaming patch can precede scroll delivery or observe a displaced
    // stationary reader. Use the same compensation as a scroll-driven render,
    // but never compete with a prepend or an explicit restore.
    const compensate =
      !following &&
      !dragging &&
      top !== renderedTop &&
      restore === undefined &&
      row !== undefined &&
      position !== undefined &&
      next.rows[position]!.top === row.top;
    render(restore === undefined ? top : next.rows[restore]!.top, true, compensate, inSpacer);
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
      if (options.totalCount.value <= CONVERSATION_INITIAL_RENDER_ITEMS) extendPrefix(false);
      return;
    }
    const root = options.root.value;
    if (!index || !root || !viewport || !root.clientWidth) return;
    if (dragging) return;
    const pinned = following && atConversationBottom(viewport);
    const { top: readingTop, inSpacer } = reconcileReadingTop(root, viewport);
    let top = readingTop;
    const resized = width !== root.clientWidth;
    if (resized) measureWidth(root, index);
    let from = resized ? 0 : index.rows.length;
    for (const element of dirty) {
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
    render(top, changed, true, inSpacer);
  }
  // Native anchoring may scroll by several screens before ResizeObserver
  // delivers a changed row. Resolve a still-visible row in the old index so
  // that we don't evict it by treating the new offset as a seek.
  function reconcileReadingTop(root: HTMLElement, viewport: HTMLElement) {
    const bounds = viewport.getBoundingClientRect();
    const top = bounds.top - root.getBoundingClientRect().top;
    if (!index || dragging || following) return { top, inSpacer: false };
    // A growing predecessor can cover a stationary reader. Preserve the
    // original row in that case, not the new occupant of its screen position.
    const prior = Math.abs(top - renderedTop) < 1 ? index.rows[index.at(renderedTop)] : undefined;
    const priorOffset = prior ? renderedTop - prior.top : 0;
    // Reconcile the entire visible strip before slicing. An offset inside a
    // newly grown row can exceed its old extent, and several shrinking rows
    // can otherwise put opposite viewport edges multiple buffers apart.
    // Use mounted boxes, not hit testing: overlays and gaps can hide the center.
    let anchor: ConversationRowIndex['rows'][number] | undefined;
    let offset = 0;
    const center = bounds.top + bounds.height / 2;
    let from = index.rows.length;
    for (const row of observed) {
      const rect = row.getBoundingClientRect();
      if (rect.top >= bounds.bottom) break;
      if (rect.bottom <= bounds.top) continue;
      const height = row.dataset.processId ? rowHeight(row) : rect.height;
      if (height <= 0 || rect.top + height <= bounds.top) continue;
      const key = row.dataset.windowBlock ?? row.dataset.entryKey!;
      const position = index.positions.get(key);
      if (position === undefined) continue;
      if (!anchor || rect.top < center) {
        anchor = index.rows[position]!;
        offset = bounds.top - rect.top;
      }
      // Leave first measurements to the prefix/prepend owner unless the
      // viewport has already entered a part missing from the placeholder.
      // A downward seek can land there before the first observer delivery.
      const previous = heights.get(key);
      const indexed = index.rows[position]!;
      const beyondEstimate = bounds.top - rect.top >= indexed.end - indexed.top;
      if (previous !== height && (previous !== undefined || beyondEstimate)) {
        heights.set(key, height);
        from = Math.min(from, position);
      }
    }
    if (!anchor) return { top, inSpacer: observed.size > 0 };
    if (from < index.rows.length) {
      index.layout(heights, blockGap, recordGap, estimate, from, estimates);
      // Even unchanged endpoints can now require different spacer margins.
      lastRange = '';
      if (prior) return { top: prior.top + priorOffset, inSpacer: false };
    }
    const mapped = anchor.top + offset;
    return { top: Math.abs(mapped - top) >= 1 ? mapped : top, inSpacer: false };
  }
  function onScroll() {
    if (restoring && viewport && (!following || dragging) && !atConversationBottom(viewport)) {
      options.finishPreview();
      return;
    }
    if (prefix && viewport && !atConversationBottom(viewport)) extendPrefix(true);
    const root = options.root.value;
    if (!index || !root || !viewport) return;
    const bottom = !dragging && atConversationBottom(viewport);
    // Native scrollTop can include several screens of growth before the index
    // does. Keep the tail mounted until the observer measures the growing row.
    const { top, inSpacer } =
      bottom && following
        ? { top: index.rows.at(-1)!.end - viewport.clientHeight, inSpacer: false }
        : reconcileReadingTop(root, viewport);
    // The previous window can still be the smaller tail slice after wheel intent.
    if (dragging || Math.abs(top - renderedTop) > renderedBuffer)
      render(top, false, bottom || readingUpward(top) || inSpacer, inSpacer);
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
    // Only continuous reading borrows height from the prefix. A spacer seek
    // has its own destination row and no previous on-screen position to keep.
    if (range.landing === undefined && (delta || (range.travel > 0 && estimates.size))) {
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
    const reader = index.rows[range.landing ?? range.end]!;
    const offset = range.top - reader.top;
    index.layout(heights, blockGap, recordGap, estimate, firstChanged, estimates);
    // Leave any residual displacement to the existing reading-anchor restore.
    render(
      reader.top + (range.landing !== undefined && offset >= reader.end - reader.top ? 0 : offset),
      true,
      false,
      range.landing !== undefined
    );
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
      const { top, inSpacer } = reconcileReadingTop(root, viewport);
      render(top, true, !active, inSpacer);
      if (!active) schedule();
    });
  }
  onUpdated(observe);
  onBeforeUnmount(disconnect);
  return { mounted, windowed, trackStyle };
}
