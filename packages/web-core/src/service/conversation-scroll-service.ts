import { nextTick, queuePostFlushCb, ref, type Ref, watch } from 'vue';
import type {
  ConversationHistoryAnchor,
  ConversationHistoryPosition,
  ConversationTurn
} from '../model/workbench.js';
import { firstHistoryMatch } from './conversation-history-highlight-service.js';

export const conversationJumpEvent = 'conversation-jump';

// Nested previews may use the same attribute without owning this scroll range.
export function hasWindowedTimeline(viewport: HTMLElement): boolean {
  return (
    viewport.querySelector(
      ':scope > .conversation-scroll-content > .conversation-timeline[data-windowed]'
    ) !== null
  );
}

export function atConversationBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.clientHeight - element.scrollTop <= 1;
}

// Client rects include CSS zoom; native scroll offsets and spacer styles do not.
export function conversationScale(viewport: HTMLElement) {
  if (viewport.currentCSSZoom) return viewport.currentCSSZoom;
  // Older WebKit exposes only the scaled border box and integer layout size.
  const height = viewport.offsetHeight;
  if (!height) return 1;
  const rendered = viewport.getBoundingClientRect().height;
  return rendered && Math.abs(rendered - height) > 0.5 ? rendered / height : 1;
}

function scrollDisplacement(viewport: HTMLElement, pixels: number) {
  const scale = conversationScale(viewport);
  const delta = pixels / scale;
  // Older WebKit truncates fractional writes on a zoomed scroll container.
  return scale !== 1 && !viewport.currentCSSZoom ? Math.round(delta) : delta;
}

const FOLLOW_RETENTION_PX = 28;
const LOAD_OLDER_THRESHOLD_PX = 48;

// Vue uses comments and empty text nodes as anchors. Neither can change the range.
function hasContent(nodes: NodeList): boolean {
  for (const node of nodes)
    if (node.nodeType === Node.ELEMENT_NODE || (node.nodeType === Node.TEXT_NODE && node.nodeValue))
      return true;
  return false;
}

// Independent edits in different rows are not a replacement. Within a single
// delivery only a removal followed by insertion in the same parent can qualify.
function replacedContent(records: MutationRecord[]): boolean {
  const removed = new Set<Node>();
  for (const record of records) {
    if (removed.has(record.target) && hasContent(record.addedNodes)) return true;
    if (hasContent(record.removedNodes)) removed.add(record.target);
  }
  return false;
}

/** Owns conversation following, explicit navigation, and reading-anchor compensation. */
export function createConversationScrollService(
  turns?: Readonly<Ref<readonly ConversationTurn[]>>
) {
  const element = ref<HTMLElement>();
  const following = ref(true);
  const positioningInitialConversation = ref(false);
  let clientWidth: number | undefined;
  let clientHeight: number | undefined;
  let scrollHeight: number | undefined;
  let lastScrollTop = 0;
  let replacements: MutationObserver | undefined;
  let clampedTop: number | undefined;
  let latestJump: { target: number; distant: boolean } | undefined;
  let historyReading = false;
  type Anchor = { readonly element: Element; readonly top: number };
  let readingAnchor: (Anchor & { readonly center?: Anchor | undefined }) | undefined;

  // Check the old range before a patch or delayed calibration can overwrite
  // native travel. Leave lastScrollTop for scroll delivery and history paging.
  function continueFollowing(current: HTMLElement): boolean {
    if (!following.value || positioningInitialConversation.value) return following.value;
    const top = current.scrollTop;
    if (
      top <= lastScrollTop - 1 &&
      top !== clampedTop &&
      current.clientHeight > 0 &&
      !hasLayoutChange(current)
    )
      following.value = false;
    return following.value;
  }

  if (turns)
    watch(turns, (next, previous) => {
      const current = element.value;
      if (!current || !previous.length || next[0]?.sessionId !== previous[0]?.sessionId) return;
      if (
        continueFollowing(current) ||
        latestJump ||
        historyReading ||
        hasWindowedTimeline(current)
      )
        return;
      // A short timeline can still span many screens. Preserve the message
      // across same-session patches, even if its Markdown nodes are replaced
      // and the browser clamps the old scroll position to the new bottom.
      const position = captureHistoryPosition();
      if (!position?.entry) return;
      // Finish in this render flush, before mutation observers and later input
      // can move the viewport independently of the patch.
      queuePostFlushCb(() => {
        if (
          element.value !== current ||
          turns.value !== next ||
          following.value ||
          latestJump ||
          historyReading
        )
          return;
        if (current.scrollTop !== position.scrollTop && !hasLayoutChange(current)) return;
        const offset = entryDisplacement(current, position);
        if (offset !== undefined && Math.abs(offset) >= 0.5) {
          current.scrollTop += offset;
          lastScrollTop = current.scrollTop;
          updateLayout(current);
          captureReadingAnchor(current);
        }
      });
    });

  function setElement(next: HTMLElement | undefined): void {
    const previous = element.value;
    if (previous !== next) {
      if (previous !== undefined) {
        if (Reflect.has(previous, 'onscrollend'))
          previous.removeEventListener('scrollend', handleScrollEnd);
        cancelLatestScroll(previous);
      }
      clampedTop = undefined;
      replacements?.disconnect();
      replacements = undefined;
      if (next !== undefined && Reflect.has(next, 'onscrollend'))
        next.addEventListener('scrollend', handleScrollEnd);
      // A preview can temporarily shorten the range and queue a native scroll.
      // Record the clamp on removal; the preview may return in several batches
      // before scroll delivery, with no net change for ResizeObserver to see.
      if (next && typeof MutationObserver !== 'undefined') {
        replacements = new MutationObserver((records) => {
          if (!following.value || !records.some((record) => record.removedNodes.length)) return;
          const top = next.scrollTop;
          if (top >= lastScrollTop) return;
          // Proximity alone is not a clamp: a one-pixel native step is valid.
          const shortened = scrollHeight !== undefined && next.scrollHeight < scrollHeight;
          if ((shortened && atConversationBottom(next)) || replacedContent(records))
            clampedTop = top;
        });
        replacements.observe(next, { childList: true, subtree: true });
      }
    }
    element.value = next;
    clientWidth = next?.clientWidth;
    clientHeight = next?.clientHeight;
    scrollHeight = next?.scrollHeight;
    lastScrollTop = next?.scrollTop ?? 0;
    readingAnchor = undefined;
  }

  function hasLayoutChange(current: HTMLElement): boolean {
    const reflow = current.clientWidth !== clientWidth || current.scrollHeight !== scrollHeight;
    const resized = current.clientHeight !== clientHeight;
    if (reflow || !resized) return reflow;
    // A height-only resize can clamp the viewport to its new bottom, but it
    // cannot explain even one full pixel above that clamp. The tolerance for
    // resuming at the bottom must not swallow a step in the other direction.
    // scrollHeight rounds to whole pixels; preserve the fractional tail
    // coordinate by subtracting only the viewport's increase in height.
    const clamped = lastScrollTop - Math.max(0, current.clientHeight - (clientHeight ?? 0));
    return !following.value || current.scrollTop > clamped - 1;
  }

  function updateLayout(current: HTMLElement): boolean {
    const changed = hasLayoutChange(current);
    clientWidth = current.clientWidth;
    clientHeight = current.clientHeight;
    scrollHeight = current.scrollHeight;
    return changed;
  }

  function firstVisibleEntry(current: HTMLElement, viewport: DOMRect, from = viewport.top) {
    for (const item of current.querySelectorAll<HTMLElement>('[data-entry-key]')) {
      const bounds = item.getBoundingClientRect();
      if (bounds.bottom > from && bounds.top < viewport.bottom) return item;
    }
  }

  function readingElement(current: HTMLElement, bounds: DOMRect, offset = bounds.height / 2) {
    const hit = current.ownerDocument.elementFromPoint(
      bounds.left + bounds.width / 2,
      bounds.top + offset
    );
    return hit && hit !== current && current.contains(hit) ? hit : undefined;
  }

  function visibleReadingAnchor(current: HTMLElement) {
    const bounds = current.getBoundingClientRect();
    // Expanding rows inside the viewport must not push the first line away.
    const windowed = hasWindowedTimeline(current);

    // A spacer or the body spanning a whole process is not a reading row.
    const usable = (node: Element | undefined) =>
      node &&
      !node.classList?.contains('process-content') &&
      !node.classList?.contains('conversation-timeline');
    // A floating control can obscure either hit. Resolve each at its own
    // reading height: a shrinking top row cannot stand in for the center.
    function at(offset: number) {
      const hit = readingElement(current, bounds, offset);
      return windowed && !usable(hit)
        ? firstVisibleEntry(current, bounds, bounds.top + offset)
        : hit;
    }
    const center = at(bounds.height / 2);
    const candidate = windowed ? (at(1) ?? center) : center;
    if (!candidate) return;
    const snapshot = (element: Element) => ({
      element,
      top: element.getBoundingClientRect().top - bounds.top
    });
    return {
      ...snapshot(candidate),
      center: center && center !== candidate ? snapshot(center) : undefined
    };
  }

  function captureReadingAnchor(current: HTMLElement): void {
    readingAnchor = visibleReadingAnchor(current);
  }

  // The pane can move independently of its content (e.g. a header appearing).
  function anchorMovement(current: HTMLElement, anchor: Anchor) {
    return (
      anchor.element.getBoundingClientRect().top - current.getBoundingClientRect().top - anchor.top
    );
  }

  function readingPositionUnchanged(current: HTMLElement): boolean {
    // Height can also change below the reader; compare the actual visible element.
    return (
      readingAnchor !== undefined &&
      current.contains(readingAnchor.element) &&
      Math.abs(anchorMovement(current, readingAnchor)) < 1
    );
  }

  // A row above the reader can resize after native travel but before either
  // scroll delivery or a streaming patch. Preserve the travel, not the old
  // screen coordinate: only the change in content coordinates is reflow.
  function reconcileReadingTravel(current: HTMLElement) {
    if (!readingAnchor || following.value || latestJump) return;
    const travel = lastScrollTop - current.scrollTop;
    // Once an earlier row crosses the top edge, its own shrinking bottom
    // cannot track travel. Keep using the body of the page during motion.
    const anchor = travel ? (readingAnchor.center ?? readingAnchor) : readingAnchor;
    if (!current.contains(anchor.element)) return;
    if (Math.abs(travel) >= current.clientHeight) return;
    // The content ResizeObserver also delivers stationary reflows before paint.
    if (!travel && current.scrollHeight === scrollHeight) return;
    const movement = scrollDisplacement(current, anchorMovement(current, anchor));
    const shift = movement - travel;
    if (Math.abs(shift) < 1 || !hasWindowedTimeline(current)) return;
    const before = current.scrollTop;
    // Round opposite half-pixel shifts symmetrically on integer scroll rails.
    current.scrollTop =
      before +
      (Number.isInteger(before) && Number.isInteger(lastScrollTop)
        ? Math.sign(shift) * Math.round(Math.abs(shift))
        : shift);
    lastScrollTop += current.scrollTop - before;
    if (!travel) captureReadingAnchor(current);
  }

  function handleScroll(onLoadOlder: () => void): void {
    const current = element.value;
    if (current === undefined || positioningInitialConversation.value) return;
    reconcileReadingTravel(current);
    const clamped = clampedTop === current.scrollTop;
    clampedTop = undefined;
    const layoutChanged = updateLayout(current);
    if (latestJump !== undefined) {
      if (atConversationBottom(current)) scrollToLatest();
      else if (!Reflect.has(current, 'onscrollend') && current.scrollTop >= latestJump.target - 1)
        finishJump();
      return;
    }
    // Layout can also move scrollTop. Explicit upward intent stops following before the scroll event.
    if ((layoutChanged || clamped) && following.value) {
      scrollToLatest();
      return;
    }
    const anchored = readingPositionUnchanged(current);
    // A full pixel is already outside the anchor tolerance. Record that move
    // before a virtual measurement can restore the pre-gesture position.
    const movedUp = !anchored && current.scrollTop <= lastScrollTop - 1;
    const movedDown = !anchored && current.scrollTop > lastScrollTop;
    const distanceFromBottom = current.scrollHeight - current.scrollTop - current.clientHeight;
    lastScrollTop = current.scrollTop;
    if (layoutChanged && !movedUp && !movedDown) {
      if (readingAnchor === undefined) captureReadingAnchor(current);
      return;
    }
    // A small gap can be tolerated while already following, but a partial
    // downward movement must not let the next streaming update reclaim the viewport.
    following.value =
      !historyReading &&
      !movedUp &&
      (following.value
        ? distanceFromBottom < FOLLOW_RETENTION_PX
        : movedDown && atConversationBottom(current));
    if (following.value) readingAnchor = undefined;
    else if (movedUp || movedDown || readingAnchor === undefined) captureReadingAnchor(current);
    if (
      movedUp &&
      current.scrollTop < LOAD_OLDER_THRESHOLD_PX &&
      current.scrollHeight > current.clientHeight + LOAD_OLDER_THRESHOLD_PX
    )
      onLoadOlder();
  }

  function handleResize(): void {
    const current = element.value;
    if (current === undefined || !updateLayout(current) || !following.value) return;
    void scrollToLatestAfterLayout();
  }

  function stopFollowing(): void {
    const current = element.value;
    if (current === undefined) return;
    cancelLatestScroll(current);
    clampedTop = undefined;
    following.value = false;
    positioningInitialConversation.value = false;
    updateLayout(current);
    lastScrollTop = current.scrollTop;
    captureReadingAnchor(current);
  }

  function scrollToLatest(): void {
    const current = element.value;
    if (current === undefined || historyReading) return;
    latestJump = undefined;
    clampedTop = undefined;
    // A second delta can arrive before ResizeObserver records this new range.
    updateLayout(current);
    current.scrollTop = current.scrollHeight;
    lastScrollTop = current.scrollTop;
    following.value = true;
    readingAnchor = undefined;
  }

  function cancelLatestScroll(current: HTMLElement): void {
    if (latestJump === undefined) return;
    latestJump = undefined;
    current.scrollTo({ top: current.scrollTop, behavior: 'instant' });
  }

  function finishJump() {
    // A distant jump has already animated its final leg. Let following own
    // any growth during that leg instead of replaying it for each batch.
    if (latestJump?.distant) scrollToLatest();
    else void jumpToLatest();
  }

  function handleScrollEnd(): void {
    const current = element.value;
    // A previously queued scrollend can arrive before a new jump has moved the viewport.
    if (current === undefined || latestJump === undefined || current.scrollTop === lastScrollTop)
      return;
    // Measuring virtual rows can interrupt native smooth scrolling before it
    // reaches the estimate. Ordinary content growth must not restart a stopped jump.
    if (
      current.scrollTop >= latestJump.target - 1 ||
      (current.scrollHeight - current.clientHeight !== latestJump.target &&
        hasWindowedTimeline(current))
    ) {
      finishJump();
      return;
    }
    latestJump = undefined;
    lastScrollTop = current.scrollTop;
    captureReadingAnchor(current);
  }

  async function jumpToLatest(): Promise<void> {
    const current = element.value;
    if (current === undefined || historyReading) return;
    const bottom = current.scrollHeight - current.clientHeight;
    if (
      atConversationBottom(current) ||
      current.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      scrollToLatest();
      return;
    }
    const distant =
      bottom - current.scrollTop > current.clientHeight * 3 && hasWindowedTimeline(current);
    const jump = { target: bottom, distant };
    latestJump = jump;
    if (distant) {
      // Let a simultaneous reading gesture cancel before evicting visible rows.
      await nextTick();
      if (latestJump !== jump) return;
      current.dispatchEvent(new Event(conversationJumpEvent));
      // Only the committed tail layout gives us the actual animation target.
      await nextTick();
      if (latestJump !== jump) return;
      jump.target = current.scrollHeight - current.clientHeight;
      if (jump.target <= 1) return scrollToLatest();
      current.scrollTop = Math.max(0, jump.target - current.clientHeight * 2);
    }
    lastScrollTop = current.scrollTop;
    current.scrollTo({ top: jump.target, behavior: 'smooth' });
  }

  function captureAnchor(
    mode: 'progressive' | 'prepend' | 'window',
    landingKey?: string
  ): () => void {
    const target = element.value;
    if (target === undefined) return () => undefined;
    if (mode === 'window') reconcileReadingTravel(target);
    const previousHeight = target.scrollHeight;
    const previousTop = target.scrollTop;
    // A jump to the local history boundary can land on an estimated spacer.
    // Anchor that edge for this slice replacement only, never for a page append.
    const historyEnd =
      mode === 'window' && historyReading && previousTop > 0 && atConversationBottom(target);
    const wasFollowing = mode !== 'prepend' && continueFollowing(target);
    // ResizeObserver runs after the row changed height. Hit testing now can pick
    // the newly expanded row instead of the one the reader was looking at.
    const stableReader =
      mode === 'window' &&
      previousTop === lastScrollTop &&
      readingAnchor &&
      target.contains(readingAnchor.element)
        ? readingAnchor
        : undefined;
    // Only scroll delivery owns paging. A render can precede that event, so
    // do not consume its upward movement as part of a window correction.
    const pendingUp =
      mode !== 'prepend' &&
      !wasFollowing &&
      previousTop <= lastScrollTop - 1 &&
      !readingPositionUnchanged(target);
    const pageAnchor = wasFollowing ? undefined : (stableReader ?? visibleReadingAnchor(target));
    return () => {
      if (element.value !== target || latestJump !== undefined) return;
      const top = target.scrollTop;
      // An upward step can remount a shorter row and clamp the old offset
      // before prefix measurement finishes. The final bottom may already differ.
      const clamped =
        mode === 'window' &&
        top < previousTop &&
        previousTop + target.clientHeight > target.scrollHeight;
      if (top !== previousTop && !clamped) return;
      if (historyEnd && historyReading) {
        target.scrollTop = target.scrollHeight - target.clientHeight;
        lastScrollTop = target.scrollTop;
        updateLayout(target);
        captureReadingAnchor(target);
        return;
      }
      if (wasFollowing) {
        if (following.value) scrollToLatest();
        return;
      }
      // Progressive mounting and page repair can coincide with tail growth.
      // A virtual swap must use a row, never total growth, for compensation.
      let displacement = 0;
      if (pageAnchor && target.contains(pageAnchor.element)) {
        displacement = scrollDisplacement(target, anchorMovement(target, pageAnchor));
      } else if (landingKey) {
        // A fast jump can land entirely in a spacer. After reflow the old
        // offset may still fit but point at a different message.
        const key = CSS.escape(landingKey);
        const row = target.querySelector(`[data-window-block="${key}"],[data-entry-key="${key}"]`);
        if (row) {
          const bounds = row.getBoundingClientRect();
          const viewport = target.getBoundingClientRect();
          if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom)
            displacement = scrollDisplacement(target, bounds.top - viewport.top);
        }
      } else if (!pageAnchor && mode !== 'window') {
        displacement = target.scrollHeight - previousHeight;
      }
      if (displacement !== 0) target.scrollTop = top + displacement;
      updateLayout(target);
      if (pendingUp && previousTop < lastScrollTop) {
        // Move the origin along with the window so scroll delivery sees only
        // the outstanding gesture, never a second copy of this correction.
        lastScrollTop += target.scrollTop - previousTop;
        return;
      }
      lastScrollTop = target.scrollTop;
      if (!following.value) captureReadingAnchor(target);
    };
  }

  function captureRenderAnchor(
    mode: 'window' | 'progressive' = 'progressive',
    landingKey?: string
  ): () => void {
    return captureAnchor(mode, landingKey);
  }

  function capturePrependAnchor(): () => void {
    return captureAnchor('prepend');
  }

  function setHistoryReading(reading: boolean): void {
    historyReading = reading;
    if (reading) stopFollowing();
  }

  function captureHistoryPosition(): ConversationHistoryPosition | undefined {
    const current = element.value;
    if (current === undefined || current.clientHeight === 0) return undefined;
    const viewport = current.getBoundingClientRect();
    // The tab picker can cover the reader. In that case hit testing sees the
    // picker, but mounted entries still have their original viewport offsets.
    const visible =
      readingElement(current, viewport)?.closest<HTMLElement>('[data-entry-key]') ??
      firstVisibleEntry(current, viewport);
    const scrollTop = current.scrollTop;
    const key = visible?.dataset['entryKey'];
    if (!visible || key === undefined) return { scrollTop };
    return {
      scrollTop,
      entry: { key, offset: visible.getBoundingClientRect().top - viewport.top }
    };
  }

  function entryDisplacement(current: HTMLElement, position: ConversationHistoryPosition) {
    const entry = position.entry;
    const item = entry && current.querySelector(`[data-entry-key="${CSS.escape(entry.key)}"]`);
    if (!entry || !item) return;
    return scrollDisplacement(
      current,
      item.getBoundingClientRect().top - current.getBoundingClientRect().top - entry.offset
    );
  }

  function restoreHistoryPosition(position: ConversationHistoryPosition): void {
    const current = element.value;
    if (current === undefined) return;
    const delta = entryDisplacement(current, position);
    current.scrollTop = delta === undefined ? position.scrollTop : current.scrollTop + delta;
    lastScrollTop = current.scrollTop;
    updateLayout(current);
    captureReadingAnchor(current);
  }

  function revealHistoryItem(anchor: ConversationHistoryAnchor, focus = true): void {
    const current = element.value;
    const item = current?.querySelector<HTMLElement>(
      `[data-history-segment="${CSS.escape(anchor.segmentId)}"][data-history-item="${CSS.escape(anchor.itemId)}"]`
    );
    if (!current || !item) return;
    // A long reply can begin well above the matched words. Non-visible matches still reveal the message.
    const match = firstHistoryMatch(item);
    const bounds = match?.bounds ?? item.getBoundingClientRect();
    if (match) {
      const scroller = match.range.startContainer.parentElement?.closest<HTMLElement>('pre,table');
      if (scroller && item.contains(scroller) && scroller.scrollWidth > scroller.clientWidth) {
        // Reveal a clipped match on its own inline axis; the Main pane moves only vertically.
        const left = scroller.getBoundingClientRect().left + scroller.clientLeft;
        const right = left + scroller.clientWidth;
        const fullMatch = match.range.getBoundingClientRect();
        const inlineBounds = fullMatch.width <= scroller.clientWidth ? fullMatch : bounds;
        if (inlineBounds.left < left || fullMatch.width > scroller.clientWidth)
          scroller.scrollLeft += inlineBounds.left - left;
        else if (inlineBounds.right > right) scroller.scrollLeft += inlineBounds.right - right;
      }
    }
    current.scrollTop +=
      bounds.top -
      current.getBoundingClientRect().top -
      Math.max(0, (current.clientHeight - bounds.height) / 2);
    lastScrollTop = current.scrollTop;
    updateLayout(current);
    captureReadingAnchor(current);
    if (focus) item.focus({ preventScroll: true });
  }

  async function scrollToLatestAfterLayout(isCurrent: () => boolean = () => true): Promise<void> {
    const target = element.value;
    if (target === undefined || !isCurrent()) return;
    const canResume = () => element.value === target && isCurrent() && continueFollowing(target);
    scrollToLatest();
    await nextTick();
    if (!canResume()) return;
    scrollToLatest();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    // ResizeObserver owns later growth once this frame releases the initial render.
    if (canResume()) scrollToLatest();
  }

  return {
    element,
    following,
    positioningInitialConversation,
    setElement,
    handleScroll,
    handleResize,
    stopFollowing,
    setHistoryReading,
    revealHistoryItem,
    captureHistoryPosition,
    restoreHistoryPosition,
    scrollToLatest,
    jumpToLatest,
    captureRenderAnchor,
    capturePrependAnchor,
    scrollToLatestAfterLayout
  };
}
