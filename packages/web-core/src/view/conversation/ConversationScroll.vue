<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate } from '../../service/locale-preference-service.js';
import {
  atConversationBottom,
  hasWindowedTimeline
} from '../../service/conversation-scroll-service.js';
import { conversationViewportKey } from '../../service/conversation-render-window-service.js';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onBeforeUpdate,
  onMounted,
  onUpdated,
  provide,
  ref,
  watch
} from 'vue';

const dragStart = ref<{ top: number; following: boolean }>();
const dragging = computed(() => dragStart.value !== undefined);
const scrollbarGutter = ref(0);

const props = defineProps<{
  readonly fadeEdges?: boolean;
  readonly contextKey?: string | undefined;
  readonly hasOlder: boolean;
  readonly pagingBlocked?: boolean;
  readonly historyPruned?: boolean;
  readonly readingHistory?: boolean;
  readonly hasNewer?: boolean;
  readonly loadingNewer?: boolean;
  readonly newerError?: string;
  readonly loadingInitial: boolean;
  readonly interrupted?: boolean;
  readonly initialNodeOffline?: boolean;
  readonly initialLoadFailed: boolean;
  readonly allowPagingOnReadError?: boolean;
  readonly initialError?: string | undefined;
  readonly loadingOlder: boolean;
  readonly olderError?: string;
  readonly hasTurns: boolean;
  readonly following: boolean;
  readonly emptyPrompt?: 'workspace' | 'conversation' | undefined;
}>();

provide(conversationViewportKey, { dragging, following: () => props.following });

const emit = defineEmits<{
  scrollElement: [element: HTMLElement | undefined];
  scroll: [];
  scrollIntent: [];
  loadOlder: [];
  loadNewer: [];
  latest: [];
  reload: [];
}>();

const region = ref<HTMLElement>();
const element = ref<HTMLElement>();
const content = ref<HTMLElement>();
const historyMarker = ref<HTMLElement>();
const newerMarker = ref<HTMLElement>();
const showFocusOutline = ref(false);
const canScrollUp = ref(false);
const canScrollDown = ref(false);
// Being temporarily unable to page does not mean the history boundary was reached.
const canPageOlder = computed(() => props.hasOlder && !props.pagingBlocked);
const canPageNewer = computed(() => props.hasNewer && !props.pagingBlocked);
const showLatest = computed(
  () => props.readingHistory || (canScrollDown.value && !props.following && props.hasTurns)
);
let contentObserver: ResizeObserver | undefined;
let renderedEmpty = false;
let previousComposerRect: DOMRect | undefined;
let composerAnimation: Animation | undefined;
let motionPreference: MediaQueryList | undefined;
const reloading = ref<'offline' | 'load'>();
const offlineRetry = computed(() => props.initialNodeOffline || reloading.value === 'offline');
const olderAction = ref<'retry' | 'load'>();
let touchY: number | undefined;
let scrollbarPointerY: number | undefined;
let initialLayoutChecked = false;
let initialLayoutFrame: number | undefined;

function historyMarkerVisible(marker = historyMarker.value): boolean {
  const current = element.value;
  if (!current || current.clientHeight === 0 || !marker) return false;
  const markerRect = marker.getBoundingClientRect();
  const viewport = current.getBoundingClientRect();
  return markerRect.bottom > viewport.top && markerRect.top < viewport.bottom;
}

function scheduleInitialHistoryCheck(): void {
  if (props.readingHistory || initialLayoutChecked || initialLayoutFrame !== undefined) return;
  initialLayoutFrame = requestAnimationFrame(() => {
    initialLayoutFrame = undefined;
    const current = element.value;
    if (
      initialLayoutChecked ||
      props.readingHistory ||
      current === undefined ||
      current.clientHeight === 0 ||
      props.loadingInitial ||
      (props.initialLoadFailed && !props.allowPagingOnReadError) ||
      props.loadingOlder ||
      !props.hasTurns
    )
      return;
    initialLayoutChecked = true;
    if (!props.olderError && historyMarkerVisible()) void loadOlder();
  });
}

function canScroll(current = element.value): boolean {
  return (
    current !== undefined && current.clientHeight > 0 && current.scrollHeight > current.clientHeight
  );
}

function updateScrollRange(): void {
  const current = element.value;
  // Layout can reach the end without a downward scroll gesture.
  canScrollUp.value = !!current && current.scrollTop > 1 && canScroll(current);
  canScrollDown.value =
    current !== undefined && current.clientHeight > 0 && !atConversationBottom(current);
}

function onScroll(): void {
  updateScrollRange();
  emit('scroll');
}

let collapseRevision = 0;
let previewPauseRevision: number | undefined;
// A deliberate collapse can return the reader to the live tail. Unlike a
// generic resize, it may resume following unless a newer gesture intervenes.
async function onDisclosureClick(event: MouseEvent): Promise<void> {
  if (!(event.target instanceof Element)) return;
  const control = event.target.closest(
    'summary, .process-heading, .is-user-message > .detail-preview-toggle'
  );
  if (!control) return;
  const revision = ++collapseRevision;
  const current = element.value;
  if (!current || props.readingHistory) return;
  const preview = control.matches('.detail-preview-toggle') ? control.previousElementSibling : null;
  const expanding = !!preview && control.getAttribute('aria-expanded') === 'false';
  // Pause tail following before the first expansion frame so the reader sees line nine,
  // not the end of the message. Resume only if the expanded text still fits.
  if (expanding) {
    if (!props.following) return;
    previewPauseRevision = revision;
    emit('scrollIntent');
  } else if (!showLatest.value) {
    // A quick reversal can cancel the expansion before there is any scroll range.
    // Only undo our own pause, never a newer gesture or a history navigation.
    if (preview && previewPauseRevision === revision - 1 && atConversationBottom(current))
      emit('latest');
    return;
  }
  const body =
    preview ??
    (control.matches('details[open] > summary')
      ? control.parentElement
      : control.matches('.process-heading[aria-expanded="true"]')
        ? control.closest('[data-process-id]')?.querySelector('.process-body')
        : undefined);
  if (!body) return;
  const height = current.scrollHeight;
  // Native details and process groups finish via different animations. With
  // reduced motion both settle at the next layout without a transition event.
  await new Promise(requestAnimationFrame);
  if (revision !== collapseRevision) return;
  const animations = body
    .getAnimations()
    .filter((animation) => animation.effect?.getTiming().iterations !== Infinity);
  if (animations.length) {
    await Promise.allSettled(animations.map((animation) => animation.finished));
    await new Promise(requestAnimationFrame);
  }
  if (
    revision !== collapseRevision ||
    props.readingHistory ||
    props.following ||
    !current.clientHeight ||
    (!expanding && current.scrollHeight >= height) ||
    (body instanceof HTMLDetailsElement
      ? body.open
      : control.getAttribute('aria-expanded') !== String(expanding))
  )
    return;
  if (expanding) previewPauseRevision = undefined;
  updateScrollRange();
  if (!canScrollDown.value) emit('latest');
}

function onUpwardIntent(): void {
  collapseRevision++;
  const atHistoryBoundary = !props.olderError && historyMarkerVisible();
  if (canScroll() || atHistoryBoundary) emit('scrollIntent');
  if (atHistoryBoundary) void loadOlder();
}

function onWheel(event: WheelEvent): void {
  if (event.ctrlKey) return;
  if (event.deltaY < 0) onUpwardIntent();
  else if (event.deltaY > 0) onDownwardIntent(event);
}

function onDownwardIntent(wheel?: WheelEvent): void {
  if (!newerMarker.value || !historyMarkerVisible(newerMarker.value) || props.newerError) return;
  // A fast response can extend the range before Chromium applies the wheel's
  // default scroll. Consume only the outward gesture at the local history end.
  const current = element.value;
  if (wheel?.cancelable && current && atConversationBottom(current)) wheel.preventDefault();
  loadNewer();
}

function loadNewer(): void {
  if (canPageNewer.value && !props.loadingNewer && !props.loadingInitial) emit('loadNewer');
}

function onTouchStart(event: TouchEvent): void {
  touchY = event.touches[0]?.clientY;
}

function onTouchMove(event: TouchEvent): void {
  const nextY = event.touches[0]?.clientY;
  if (nextY !== undefined && touchY !== undefined) {
    if (nextY > touchY) onUpwardIntent();
    else if (nextY < touchY) onDownwardIntent();
  }
  touchY = nextY;
}

function onScrollFocus(): void {
  // Keep the browser's indication at focus entry, not when a modifier later changes its heuristic.
  showFocusOutline.value =
    element.value?.matches(':focus-visible:not([data-mar-quiet-focus])') === true;
}

function onScrollKeydown(event: KeyboardEvent): void {
  const target = event.target;
  if (
    event.defaultPrevented ||
    (target instanceof HTMLElement &&
      (target.isContentEditable || target.closest('input, textarea, select')))
  )
    return;
  // Modified Page Up/Down shortcuts do not scroll the conversation.
  if ((event.ctrlKey || event.altKey) && (event.key === 'PageUp' || event.key === 'PageDown'))
    return;
  const scrollsUp =
    ['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey);
  if (
    target === event.currentTarget &&
    !element.value?.hasAttribute('data-mar-quiet-focus') &&
    (scrollsUp || ['ArrowDown', 'PageDown', 'End', ' '].includes(event.key))
  )
    showFocusOutline.value = true;
  if (scrollsUp) {
    onUpwardIntent();
    // Native smooth Home can stop at an intermediate estimate when measuring
    // virtual rows changes the range. Resolve the boundary in one scroll.
    if (
      event.key === 'Home' &&
      target === event.currentTarget &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      element.value &&
      hasWindowedTimeline(element.value)
    ) {
      event.preventDefault();
      element.value.scrollTop = 0;
    }
  } else if (
    ['ArrowDown', 'PageDown', 'End', ' '].includes(event.key) &&
    (target === event.currentTarget ||
      (target instanceof HTMLElement && target.hasAttribute('data-history-item')))
  )
    onDownwardIntent();
}

// Native scrollbar releases can land outside the pane. Own this short-lived
// gesture here, alongside the existing gutter hit test and paging intent.
function releaseScrollbar() {
  // Resolve the landing before measurements resume, even if no scroll event
  // arrived. The end of a history window is not the live tail.
  const start = dragStart.value;
  const current = element.value;
  if (start && current?.clientHeight) {
    // Only a stationary thumb needs explicit resumption. Even a one-pixel
    // upward step within the bottom tolerance belongs to the scroll service.
    if (
      start.following &&
      !props.readingHistory &&
      current.scrollTop === start.top &&
      atConversationBottom(current)
    )
      emit('latest');
    else onScroll();
  }
  clearScrollbar();
}
function clearScrollbar() {
  scrollbarPointerY = undefined;
  dragStart.value = undefined;
  window.removeEventListener('pointerup', releaseScrollbar, true);
  window.removeEventListener('pointercancel', releaseScrollbar, true);
  window.removeEventListener('blur', releaseScrollbar);
}
function scrollbarWidthOf(viewport: HTMLElement): number {
  return viewport.offsetWidth - viewport.clientWidth - viewport.clientLeft;
}
function onScrollPointerdown(event: PointerEvent): void {
  if (dragging.value) releaseScrollbar();
  scrollbarPointerY = undefined;
  collapseRevision++;
  if (event.button === 0) showFocusOutline.value = false;
  const current = element.value;
  if (
    event.button !== 0 ||
    event.pointerType === 'touch' ||
    current === undefined ||
    !canScroll(current) ||
    event.target !== current
  )
    return;
  const scrollbarWidth = scrollbarWidthOf(current);
  const right = current.getBoundingClientRect().right;
  if (scrollbarWidth <= 0) {
    // Overlay scrollbars have no gutter; a click alone must not pause following.
    const overlayWidth = 8;
    if (event.clientX >= right - overlayWidth && event.clientX < right)
      scrollbarPointerY = event.clientY;
    return;
  }
  if (event.clientX >= right - scrollbarWidth && event.clientX < right) {
    scrollbarPointerY = event.clientY;
    if (hasWindowedTimeline(current)) {
      dragStart.value = { top: current.scrollTop, following: props.following };
      window.addEventListener('pointerup', releaseScrollbar, true);
      window.addEventListener('pointercancel', releaseScrollbar, true);
      window.addEventListener('blur', releaseScrollbar);
    }
    emit('scrollIntent');
  }
}

function onScrollbarPointermove(event: PointerEvent): void {
  if (scrollbarPointerY === undefined) return;
  if (event.buttons === 1) {
    if (event.clientY < scrollbarPointerY) onUpwardIntent();
    else if (event.clientY > scrollbarPointerY) onDownwardIntent();
  }
  if (event.buttons === 1) scrollbarPointerY = event.clientY;
  else releaseScrollbar();
}

const showEmptyPrompt = computed(
  () =>
    props.emptyPrompt !== undefined &&
    !props.hasTurns &&
    !props.hasOlder &&
    !props.loadingInitial &&
    !props.initialLoadFailed &&
    !props.loadingOlder &&
    !props.olderError &&
    !reloading.value
);

watch(
  () => props.contextKey,
  () => {
    reloading.value = undefined;
    collapseRevision++;
    clearScrollbar();
    initialLayoutChecked = false;
  }
);
watch(
  () => props.loadingInitial,
  (loading) => {
    if (loading) initialLayoutChecked = false;
    if (!loading) {
      const button = element.value?.querySelector('.conversation-reload');
      if (reloading.value && !props.initialLoadFailed && button === document.activeElement)
        element.value?.focus({ preventScroll: true });
      reloading.value = undefined;
    }
  }
);
watch(
  () => props.loadingOlder,
  (loading) => {
    if (loading) initialLayoutChecked = true;
    if (!loading) {
      const button = element.value?.querySelector('.conversation-history-control button');
      if (!props.olderError && button === document.activeElement)
        element.value?.focus({ preventScroll: true });
      olderAction.value = undefined;
    }
  }
);

async function reload(): Promise<void> {
  if (props.loadingInitial || reloading.value) return;
  reloading.value = props.initialNodeOffline ? 'offline' : 'load';
  emit('reload');
  await nextTick();
  if (!props.loadingInitial) reloading.value = undefined;
}

async function loadOlder(): Promise<void> {
  if (
    props.loadingInitial ||
    (props.initialLoadFailed && !props.allowPagingOnReadError) ||
    !canPageOlder.value ||
    props.loadingOlder ||
    olderAction.value !== undefined
  )
    return;
  olderAction.value = props.olderError ? 'retry' : 'load';
  emit('loadOlder');
  await nextTick();
  if (!props.loadingOlder) olderAction.value = undefined;
}

function composerHost(): HTMLElement | undefined {
  const sibling = region.value?.nextElementSibling;
  return sibling instanceof HTMLElement && sibling.classList.contains('composer-host')
    ? sibling
    : undefined;
}

function cancelComposerMotion(): void {
  composerAnimation?.cancel();
  composerAnimation = undefined;
}

function updateMotionPreference(event: MediaQueryListEvent): void {
  if (event.matches) cancelComposerMotion();
}

onBeforeUpdate(() => {
  if (
    (!canPageOlder.value && historyMarker.value?.contains(document.activeElement)) ||
    (!canPageNewer.value && newerMarker.value?.contains(document.activeElement))
  )
    element.value?.focus({ preventScroll: true });
  const composer = composerHost();
  const motionAllowed =
    motionPreference?.matches === false &&
    window.matchMedia('(min-width: 768px)').matches &&
    !document.hidden;
  if (showEmptyPrompt.value || !motionAllowed) cancelComposerMotion();
  previousComposerRect =
    renderedEmpty && !showEmptyPrompt.value && composer !== undefined && motionAllowed
      ? composer.getBoundingClientRect()
      : undefined;
});

onUpdated(() => {
  scheduleInitialHistoryCheck();
  renderedEmpty = showEmptyPrompt.value;
  const previous = previousComposerRect;
  previousComposerRect = undefined;
  const composer = composerHost();
  if (previous === undefined || composer === undefined) return;
  const next = composer.getBoundingClientRect();
  const deltaX = previous.x - next.x;
  const deltaY = previous.y - next.y;
  cancelComposerMotion();
  if (Math.abs(deltaX) < 0.5 && Math.abs(deltaY) < 0.5) return;
  const animation = composer.animate(
    [{ transform: `translate(${deltaX}px, ${deltaY}px)` }, { transform: 'translate(0px, 0px)' }],
    { duration: 180, easing: 'cubic-bezier(0.2, 0, 0, 1)' }
  );
  composerAnimation = animation;
  const finished = () => {
    if (composerAnimation === animation) composerAnimation = undefined;
  };
  void animation.finished.then(finished, finished);
});

onMounted(() => {
  renderedEmpty = showEmptyPrompt.value;
  motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
  motionPreference.addEventListener('change', updateMotionPreference);
  emit('scrollElement', element.value);
  updateScrollRange();
  scheduleInitialHistoryCheck();
  if (content.value && typeof ResizeObserver !== 'undefined') {
    contentObserver = new ResizeObserver((entries) => {
      // Only the scrollport, never its growing message content, sizes inline diagrams.
      for (const { target, contentRect } of entries) {
        if (target === element.value && contentRect.height > 0)
          element.value.style.setProperty('--scroll-content-height', `${contentRect.height}px`);
      }
      if (element.value) scrollbarGutter.value = scrollbarWidthOf(element.value);
      onScroll();
      scheduleInitialHistoryCheck();
    });
    contentObserver.observe(content.value);
    if (element.value) contentObserver.observe(element.value);
  }
});
onBeforeUnmount(() => {
  collapseRevision++;
  clearScrollbar();
  if (initialLayoutFrame !== undefined) cancelAnimationFrame(initialLayoutFrame);
  contentObserver?.disconnect();
  motionPreference?.removeEventListener('change', updateMotionPreference);
  cancelComposerMotion();
  emit('scrollElement', undefined);
});
</script>

<template>
  <div
    ref="region"
    class="conversation-scroll-region"
    :style="{ '--conversation-scrollbar': `${scrollbarGutter}px` }"
    :class="{
      'under-header': fadeEdges && hasTurns,
      'fade-top': fadeEdges && hasTurns && canScrollUp,
      'fade-bottom': canScrollDown,
      'is-empty': showEmptyPrompt,
      'is-workspace-welcome': showEmptyPrompt && emptyPrompt === 'workspace'
    }"
  >
    <div
      ref="element"
      class="conversation-scroll"
      :class="{ 'shows-focus-outline': showFocusOutline }"
      tabindex="0"
      @focus="onScrollFocus"
      @scroll="onScroll"
      @click.capture="onDisclosureClick"
      v-bind="canPageNewer ? { onWheel } : { onWheelPassive: onWheel }"
      @touchstart.passive="onTouchStart"
      @touchmove.passive="onTouchMove"
      @keydown="onScrollKeydown"
      @pointerdown="onScrollPointerdown"
      @pointermove="onScrollbarPointermove"
      @pointerup="scrollbarPointerY = undefined"
      @pointercancel="scrollbarPointerY = undefined"
    >
      <div
        ref="content"
        class="conversation-scroll-content"
        :class="{ 'is-empty': showEmptyPrompt }"
      >
        <div
          v-if="historyPruned && !hasOlder && !readingHistory"
          class="conversation-load-older pruned-history-notice"
          role="status"
        >
          {{ translate('generated.conversationComposer.historyWasPruned') }}
        </div>
        <div
          v-if="interrupted"
          role="status"
          class="conversation-load-older conversation-interrupted is-centered"
        >
          {{ translate('generated.workbenchSurface.connectionOffline') }}
        </div>
        <div
          v-else-if="loadingInitial && !initialLoadFailed && !reloading"
          class="conversation-load-older conversation-loading-initial"
          :class="{ 'is-centered': !hasTurns, 'mar-page-loading-state': !hasTurns }"
          role="status"
          aria-live="polite"
          :aria-label="translate('generated.conversationScroll.loadingConversationHistory')"
        >
          <MarBusyIndicator
            class="history-busy-indicator"
            :class="{ 'mar-read-loading-indicator': hasTurns }"
          />
        </div>
        <MarButton
          v-else-if="initialLoadFailed || reloading"
          class="conversation-load-older conversation-reload"
          :class="{ 'is-centered': !hasTurns }"
          v-tooltip="!loadingInitial && !reloading ? initialError : ''"
          :aria-description="!loadingInitial && !reloading ? initialError : undefined"
          link
          native-type="button"
          :aria-disabled="loadingInitial || !!reloading"
          :aria-busy="loadingInitial || !!reloading"
          :aria-label="
            !offlineRetry && (loadingInitial || reloading)
              ? translate('generated.conversationScroll.loadingConversationHistory')
              : undefined
          "
          @click="reload"
        >
          <template v-if="offlineRetry">{{ translate('common.nodeOfflineRetry') }}</template>
          <MarBusyIndicator
            v-else-if="loadingInitial || !!reloading"
            class="history-busy-indicator mar-read-loading-indicator"
          />
          <template v-else>{{ translate('common.loadFailedRetry') }}</template>
        </MarButton>
        <div
          v-if="
            !loadingInitial &&
            ((!initialLoadFailed && !reloading) || allowPagingOnReadError) &&
            canPageOlder &&
            hasTurns
          "
          ref="historyMarker"
          class="conversation-history-control"
          :aria-busy="loadingOlder || olderAction !== undefined"
        >
          <div
            v-if="(loadingOlder || olderAction !== undefined) && olderAction !== 'retry'"
            class="conversation-load-older"
            role="status"
            :aria-label="translate('generated.conversationScroll.loadingEarlierMessages')"
          >
            <MarBusyIndicator class="history-busy-indicator mar-read-loading-indicator" />
          </div>
          <MarButton
            v-if="olderAction === 'retry' || (olderError && !loadingOlder)"
            class="conversation-load-older conversation-history-error"
            v-tooltip="!loadingOlder && olderAction === undefined ? olderError : ''"
            :aria-description="!loadingOlder && olderAction === undefined ? olderError : undefined"
            link
            native-type="button"
            :aria-disabled="loadingOlder"
            :aria-busy="loadingOlder"
            :aria-label="
              loadingOlder || olderAction !== undefined
                ? translate('generated.conversationScroll.loadingEarlierMessages')
                : undefined
            "
            data-history-action="retry"
            @click="loadOlder"
          >
            <MarBusyIndicator
              v-if="loadingOlder || olderAction !== undefined"
              class="history-busy-indicator mar-read-loading-indicator"
            />
            <template v-else>{{ translate('common.loadFailedRetry') }}</template>
          </MarButton>
          <MarButton
            v-if="readingHistory && !olderError && !loadingOlder && olderAction === undefined"
            link
            native-type="button"
            @click="loadOlder"
            >{{ translate('generated.conversationScroll.loadEarlierMessages') }}</MarButton
          >
        </div>
        <section v-if="showEmptyPrompt" class="conversation-empty">
          <h2>{{ translate(`conversationEmpty.${emptyPrompt}.title`) }}</h2>
          <slot name="empty-description">
            <p>{{ translate(`conversationEmpty.${emptyPrompt}.description`) }}</p>
          </slot>
        </section>
        <slot />
        <div v-if="canPageNewer" ref="newerMarker" class="conversation-history-control">
          <MarButton
            class="conversation-load-older"
            :class="{ 'conversation-history-error': newerError }"
            link
            native-type="button"
            v-tooltip="!loadingNewer ? newerError : ''"
            :aria-disabled="loadingNewer"
            :aria-busy="loadingNewer"
            :aria-label="
              loadingNewer
                ? translate('generated.conversationScroll.loadingLaterMessages')
                : undefined
            "
            :aria-description="!loadingNewer ? newerError || undefined : undefined"
            @click="loadNewer"
          >
            <MarBusyIndicator
              v-if="loadingNewer"
              class="history-busy-indicator mar-read-loading-indicator"
            />
            <template v-else>{{
              translate(
                newerError
                  ? 'common.loadFailedRetry'
                  : 'generated.conversationScroll.loadLaterMessages'
              )
            }}</template>
          </MarButton>
        </div>
      </div>
    </div>
    <Transition name="conversation-latest">
      <MarButton
        v-if="showLatest"
        v-tooltip="translate('generated.conversationScroll.jumpToLatest')"
        :aria-label="translate('generated.conversationScroll.jumpToLatest')"
        class="conversation-latest"
        icon="to-bottom"
        circle
        native-type="button"
        @click="emit('latest')"
      />
    </Transition>
    <div v-if="$slots.status" class="conversation-status" :class="{ 'has-latest': showLatest }">
      <slot name="status" />
    </div>
  </div>
</template>

<style scoped>
@media (min-width: 768px) {
  .conversation-scroll-region.is-empty {
    margin-top: auto;
  }
}

.conversation-history-control {
  /* Keep loading and retry feedback from shifting the reading viewport. */
  min-height: calc(24px + 0.8rem);
  text-align: center;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.conversation-history-error {
  overflow-wrap: anywhere;
  margin: 0;
}

.conversation-scroll-region {
  --latest-button-size: 32px;
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.conversation-scroll {
  /* Scroll gestures extend behind the header and working badge, but diagrams
     should fit the unobscured reading area. */
  --mar-reply-viewport-height: calc(
    var(--scroll-content-height, 100dvh) - var(--title-overlap, 0px) - var(--working-overlap, 0px)
  );
  height: 100%;
  min-width: 0;
  overflow: auto;
  padding: 1rem clamp(1rem, 4vw, 2.5rem);
  background: var(--mar-conversation-canvas);
}

@media (min-width: 768px) {
  .conversation-scroll {
    /* A narrow pane on a wide screen needs the same gutters as any other pane of its size. */
    /* Classic scrollbars consume part of the end gutter; overlay scrollbars consume none. */
    padding-inline: var(--mar-conversation-gutter)
      max(0px, calc(var(--mar-conversation-gutter) - var(--conversation-scrollbar)));
    overscroll-behavior: contain;
  }
}

:where(.conversation-header + .conversation-scroll-region:not(.is-empty)) .conversation-scroll {
  padding-block-start: 0.5rem;
}

/* Extend the native viewport behind the title without moving the first row. */
@media (forced-colors: none) {
  :where(.conversation-header) + .under-header {
    --title-overlap: 36px;
    --title-fade-height: calc(var(--title-overlap) + 12px);
    margin-block-start: calc(-1 * var(--title-overlap));
  }
  /* The working badge stays in flow, but the text can pass behind its row. */
  .under-header:has(+ .composer-host .composer-working) {
    --working-overlap: 1.6rem;
    margin-block-end: calc(-1 * var(--working-overlap));
  }
  .under-header .conversation-scroll-content {
    margin-block-start: var(--title-overlap, 0px);
    margin-block-end: var(--working-overlap, 0px);
  }
  .under-header .conversation-scroll {
    scroll-padding-block: var(--title-fade-height, 0px) var(--working-overlap, min(28px, 12%));
  }
  /* Hit-test the covered rows inside the scrollport so wheel and touch still scroll natively. */
  .fade-top .conversation-scroll::before,
  .under-header .conversation-scroll::after {
    content: '';
    display: block;
    position: sticky;
    z-index: 1;
  }
  .fade-top .conversation-scroll::before {
    top: 0;
    height: var(--title-overlap, 0px);
    margin-bottom: calc(-1 * var(--title-overlap, 0px));
  }
  .under-header .conversation-scroll::after {
    bottom: 0;
    height: var(--working-overlap, 0px);
    margin-top: calc(-1 * var(--working-overlap, 0px));
  }
  .fade-top::before,
  .under-header::after {
    content: '';
    position: absolute;
    z-index: 1;
    inset-inline: 0 var(--conversation-scrollbar);
    pointer-events: none;
  }
  .fade-top::before {
    top: 0;
    height: var(--title-fade-height, 0px);
    background: linear-gradient(to bottom, var(--mar-conversation-canvas) 18px, transparent);
  }
  .under-header::after {
    background: linear-gradient(to top, var(--mar-conversation-canvas), transparent);
    bottom: 0;
    height: var(--working-overlap, min(28px, 12%));
  }
  /* Fade across one line into the top inset, keeping the status text fully backed. */
  .under-header:has(+ .composer-host .composer-working)::after {
    --status-cover: calc(var(--working-overlap) - 0.35rem);
    height: calc(var(--status-cover) + 1.5rem);
    background: linear-gradient(
      to top,
      var(--mar-conversation-canvas) var(--status-cover),
      transparent
    );
  }
  /* Creating these boxes on the first upward scroll can interrupt a native wheel burst. */
  .under-header:not(.fade-bottom)::after,
  .under-header:not(.fade-bottom) .conversation-scroll::after {
    visibility: hidden;
  }
  .conversation-scroll-region:has(.shows-focus-outline:focus)::before {
    clip-path: inset(2px 2px 0);
  }
  .conversation-scroll-region:has(.shows-focus-outline:focus)::after {
    clip-path: inset(0 2px 2px);
  }
}

.conversation-scroll:focus-visible:not(.shows-focus-outline) {
  outline: none;
}

.conversation-scroll.shows-focus-outline:focus {
  outline: 2px solid var(--mar-control-focus);
  outline-offset: -2px;
}

:where(.conversation-scroll-region:not(.is-empty)) .conversation-scroll {
  padding-bottom: 0.5rem;
}

.conversation-scroll-content {
  display: flow-root;
}

.conversation-scroll-content.is-empty {
  display: flex;
  flex-direction: column;
  min-height: 100%;
}

.conversation-empty {
  display: grid;
  flex: none;
  justify-items: center;
  gap: 0.75rem;
  padding: 0.5rem 1rem 1rem;
  text-align: center;
  overflow-wrap: anywhere;
}

.conversation-scroll-region.is-workspace-welcome .conversation-empty {
  gap: 0.5rem;
  padding-block-end: 0.625rem;
}

@media (max-width: 767px) {
  .conversation-scroll-region.is-empty .conversation-scroll {
    padding-block-end: 0;
  }

  .conversation-empty {
    margin-block-start: auto;
  }

  .conversation-scroll-region.is-workspace-welcome {
    display: flex;
    flex: 0 1 auto;
    margin-block-start: auto;
  }

  .conversation-scroll-region.is-workspace-welcome .conversation-scroll {
    flex: 1;
    height: auto;
    padding-block-start: 0;
  }
}

@media (min-width: 768px) {
  .conversation-scroll-region.is-empty {
    flex: 0 0 auto;
  }

  .conversation-scroll-region.is-empty .conversation-scroll {
    height: auto;
    overflow: visible;
    background: transparent;
  }

  .conversation-scroll-region.is-workspace-welcome .conversation-scroll {
    padding-block-end: 0;
  }

  .conversation-scroll-region.is-empty .conversation-scroll-content.is-empty {
    min-height: 0;
  }
}

.conversation-empty h2 {
  margin: 0;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-page-title);
  font-weight: 600;
  line-height: 1.4;
}

.conversation-empty p {
  max-width: 28rem;
  margin: 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  line-height: 1.6;
}

.conversation-load-older {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 24px;
  width: max-content;
  max-width: 100%;
  margin: 0 auto 0.8rem;
}

.conversation-loading-initial.is-centered,
.conversation-interrupted.is-centered,
.conversation-reload.is-centered {
  position: absolute;
  inset: 50% auto auto 50%;
  max-width: calc(100% - 16px);
  margin: 0;
  transform: translate(-50%, -50%);
}

.conversation-loading-initial.is-centered {
  position: absolute;
  inset: 0;
  width: auto;
  max-width: none;
  transform: none;
  pointer-events: none;
}

.conversation-latest {
  --mar-ui-button-icon-size: 18px;
  --mar-ui-button-fg: var(--mar-text-secondary);
  --mar-ui-button-bg: var(--mar-control-bg-color-overlay);
  --mar-ui-button-border: var(--mar-border-default);
  --mar-ui-button-hover-fg: var(--mar-text-primary);
  --mar-ui-button-hover-bg: var(--mar-fill-row-hover);
  --mar-ui-button-hover-border: var(--mar-border-medium);
  --mar-ui-button-active-fg: var(--mar-text-primary);
  --mar-ui-button-active-bg: var(--mar-fill-selection);
  --mar-ui-button-active-border: var(--mar-border-medium);
  position: absolute;
  right: 1rem;
  bottom: calc(0.75rem + var(--working-overlap, 0px));
  z-index: 2;
  width: var(--latest-button-size);
  height: var(--latest-button-size);
  padding: 0;
  margin: 0;
  box-shadow: 0 2px 8px var(--mar-shadow-soft);
}

.conversation-latest-enter-active,
.conversation-latest-leave-active {
  transition:
    opacity 160ms ease,
    transform 160ms ease;
}

.conversation-latest-enter-from,
.conversation-latest-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

.conversation-latest-leave-active {
  pointer-events: none;
}

@media (prefers-reduced-motion: reduce) {
  .conversation-latest-enter-active,
  .conversation-latest-leave-active {
    transition: none;
  }
}

.conversation-status {
  position: absolute;
  right: 1rem;
  bottom: calc(0.25rem + var(--working-overlap, 0px));
  z-index: 2;
}

.conversation-status.has-latest {
  bottom: calc(0.75rem + var(--latest-button-size) + 0.5rem + var(--working-overlap, 0px));
}

@media (max-width: 767px) {
  .conversation-scroll-region:has(.conversation-status:not(:empty)) .conversation-scroll {
    padding-bottom: calc(var(--mar-utility-control-size) + 0.5rem);
  }
}
</style>
