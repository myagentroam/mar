<script setup lang="ts">
// Only project the most recent cards that fit. Hidden entries keep their original deadlines in the center.
import { computed, onBeforeUnmount, onBeforeUpdate, onMounted, nextTick, ref, watch } from 'vue';

const props = defineProps<{ ids: readonly string[]; mobile: boolean }>();
const emit = defineEmits<{ dismiss: [id: string] }>();
const stack = ref<HTMLElement>();
const capacity = ref<HTMLElement>();
const limit = ref(1);
const returning = ref(false);
const swipeReturn = ref(false);
const newest = computed(() => props.ids.at(-1));
const candidates = computed(() => props.ids.slice(props.mobile ? -1 : -(limit.value + 1)));
const measuring = computed(() =>
  !props.mobile && candidates.value.length > limit.value ? candidates.value[0] : undefined
);
// Reuse the current visual positions on interruption, even if a measured row changes
// visibility without being mounted again. Keep this local to the popover.
const previous = new Map<HTMLElement, number>();
const moving = new WeakMap<HTMLElement, Animation>();
const visibleRows = () =>
  stack.value!.querySelectorAll<HTMLElement>('.preview-row:not(.measuring,.leaving)');
function beforeLeave(el: Element) {
  const row = el as HTMLElement;
  const top = previous.get(row);
  if (top !== undefined) row.style.top = `${top}px`;
  row.classList.add('leaving');
  row.inert = true;
}
// Do not animate the intermediate layout while probing another card for available space.
let scheduled = false;
onBeforeUpdate(() => {
  if (scheduled) return;
  previous.clear();
  if (props.mobile || !stack.value || matchMedia('(prefers-reduced-motion: reduce)').matches)
    return;
  const origin = stack.value.getBoundingClientRect().top;
  for (const row of visibleRows()) previous.set(row, row.getBoundingClientRect().top - origin);
  scheduled = true;
  void nextTick(animateLayout);
});
function animateLayout() {
  scheduled = false;
  if (!previous.size || !stack.value || props.mobile) return;
  const gap = parseFloat(getComputedStyle(stack.value).rowGap);
  const rows = Array.from(visibleRows());
  const shift = rows.find((row) => previous.has(row));
  const refill = shift !== undefined && shift !== rows[0];
  const delta = shift ? previous.get(shift)! - shift.offsetTop : 0;
  for (const row of previous.keys()) {
    if (!row.classList.contains('measuring') && !row.classList.contains('leaving')) continue;
    moving.get(row)?.cancel();
    if (row.classList.contains('measuring')) {
      const height = row.offsetHeight + gap;
      moving.set(
        row,
        row.animate(
          [
            { visibility: 'visible', translate: '0 0', opacity: 1 },
            { visibility: 'visible', translate: `0 -${height}px`, opacity: 0 }
          ],
          timing
        )
      );
    } else if (refill) row.classList.add('exit-down');
  }
  for (const row of rows) {
    const from = previous.get(row);
    const dy =
      from === undefined
        ? refill
          ? -row.offsetHeight - gap
          : Math.max(12, delta)
        : from - row.offsetTop;
    if (Math.abs(dy) < 1) continue;
    moving.get(row)?.cancel();
    moving.set(
      row,
      row.animate(
        [
          { translate: `0 ${dy}px`, opacity: from === undefined ? 0 : 1 },
          { translate: '0 0', opacity: 1 }
        ],
        timing
      )
    );
  }
}
const timing = { duration: 240, easing: 'cubic-bezier(.22,.72,.24,1)' };
let observer: ResizeObserver | undefined;
function measure() {
  if (!stack.value || !capacity.value || props.mobile) return;
  const available = capacity.value.getBoundingClientRect().height;
  if (!available) return;
  let used = 0;
  let count = 0;
  const gap = parseFloat(getComputedStyle(stack.value).rowGap);
  const rows = stack.value.querySelectorAll<HTMLElement>('.preview-row:not(.leaving)');
  for (const row of Array.from(rows).reverse()) {
    if (count) used += gap;
    used += row.getBoundingClientRect().height;
    if (used > available) break;
    count++;
  }
  // Measure one more candidate when all rendered items fit; do not mount the entire backlog.
  limit.value = Math.max(1, count);
}

function observeRows() {
  if (!stack.value || !observer) return;
  for (const row of stack.value.querySelectorAll('.preview-row')) observer.observe(row);
  measure();
}
onMounted(() => {
  observer = new ResizeObserver(measure);
  observer.observe(capacity.value!);
  observeRows();
});

watch(candidates, observeRows, { flush: 'post' });
onBeforeUnmount(() => observer?.disconnect());

// Capture only horizontal drags so tapping the body or the close action remains native.
let drag:
  { id: string; pointer: number; x: number; y: number; started: number; dx: number } | undefined;
let motion: Animation | undefined;
function surface() {
  return stack.value!.closest<HTMLElement>('.mar-ui-popover')!;
}
function clearDrag() {
  motion?.cancel();
  motion = undefined;
  if (!stack.value) return;
  surface().style.removeProperty('translate');
  surface().style.removeProperty('opacity');
}
onBeforeUnmount(clearDrag);
let suppressClick = false;
watch(newest, (id, old) => {
  returning.value = !!id && !props.ids.includes(old!);
  swipeReturn.value = returning.value && !!stack.value?.querySelector('.swiped:not(.leaving)');
  if (swipeReturn.value && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    surface().animate(
      [
        { translate: '0 -12px', opacity: 0 },
        { translate: '0 0', opacity: 1 }
      ],
      timing
    );
  }
  reset();
});
watch(() => props.mobile, reset);
function reset() {
  drag = undefined;
  clearDrag();
}
function start(event: PointerEvent) {
  if (!props.mobile || !event.isPrimary || event.button !== 0 || motion) return;
  suppressClick = false;
  drag = {
    id: newest.value!,
    pointer: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    started: event.timeStamp,
    dx: 0
  };
}
function move(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointer) return;
  const dx = event.clientX - drag.x;
  if (!suppressClick) {
    const dy = event.clientY - drag.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
    if (Math.abs(dx) <= Math.abs(dy)) {
      suppressClick = true;
      drag = undefined;
      return;
    }
    stack.value?.setPointerCapture(event.pointerId);
    suppressClick = true;
  }
  drag.dx = dx;
  const panel = surface();
  panel.style.translate = `${dx}px 0`;
  panel.style.opacity = String(Math.max(0.1, 1 - Math.abs(dx) / panel.clientWidth));
}
function finish(event: PointerEvent) {
  if (!drag || drag.pointer !== event.pointerId) return;
  const { dx, started, id } = drag;
  drag = undefined;
  const width = stack.value!.clientWidth;
  if (!dx) return;
  const dismiss =
    Math.abs(dx) >= width * 0.3 ||
    (Math.abs(dx) > 36 && Math.abs(dx) / (event.timeStamp - started) > 0.65);
  const end = dismiss ? Math.sign(dx) * (width + 24) : 0;
  motion = surface().animate(
    [
      { translate: `${dx}px 0`, opacity: Math.max(0.1, 1 - Math.abs(dx) / width) },
      { translate: `${end}px 0`, opacity: dismiss ? 0 : 1 }
    ],
    {
      duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : dismiss ? 160 : 180,
      easing: 'ease-out'
    }
  );
  motion.onfinish = () => {
    clearDrag();
    if (dismiss) {
      // The whole surface already left horizontally. Only animate the incoming card.
      stack.value?.querySelector('.preview-row:not(.leaving)')?.classList.add('swiped');
      emit('dismiss', id);
    }
  };
}
function blockDragClick(event: MouseEvent) {
  if (!suppressClick || event.detail === 0) return;
  event.preventDefault();
  event.stopPropagation();
  suppressClick = false;
}
</script>
<template>
  <div
    ref="stack"
    class="activity-preview"
    :class="{ mobile, returning, swipeReturn, cards: !mobile && ids.length > 1 }"
    aria-live="polite"
    @pointerdown="start"
    @pointermove="move"
    @pointerup="finish"
    @pointercancel="reset"
    @click.capture="blockDragClick"
  >
    <div ref="capacity" class="preview-capacity" aria-hidden="true" />
    <TransitionGroup
      name="preview"
      appear
      @before-leave="beforeLeave"
      @after-leave="(el) => observer?.unobserve(el)"
    >
      <div
        v-for="id in candidates"
        :data-preview-id="id"
        :key="id"
        class="preview-row"
        :class="{ measuring: id === measuring }"
        :inert="id === measuring"
      >
        <slot :id="id" />
      </div>
    </TransitionGroup>
  </div>
</template>
<style scoped>
.activity-preview {
  position: relative;
  display: grid;
  grid-auto-rows: max-content;
  row-gap: 10px;
  overflow: hidden;
  border-radius: inherit;
  max-height: calc(var(--mar-ui-popup-height) - 2px);
}
.preview-capacity {
  position: absolute;
  height: calc(var(--mar-ui-popup-height) - 2px);
  width: 1px;
  pointer-events: none;
  visibility: hidden;
}
.preview-row {
  width: 100%;
  box-sizing: border-box;
}
/* The shared popup anchors the stack; only individual cards paint and receive clicks. */
:global(.workbench-preview-cards.mar-ui-popover.mar-ui-popup) {
  background: transparent;
  border-color: transparent;
  box-shadow: none;
  backdrop-filter: none;
  pointer-events: none;
}
.cards {
  overflow: visible;
  clip-path: inset(-8px -14px);
}
.cards .preview-row {
  pointer-events: auto;
  overflow: hidden;
  border-radius: inherit;
  background: var(--mar-ui-overlay-surface);
  box-shadow:
    0 0 0 1px var(--mar-ui-overlay-border),
    0 3px 10px var(--mar-ui-shadow-medium);
}
.cards .measuring,
.cards .leaving {
  pointer-events: none;
}
.measuring {
  top: 0;
}
.measuring,
.leaving {
  position: absolute;
  pointer-events: none;
}
.swiped,
.measuring {
  visibility: hidden;
}
.mobile {
  touch-action: pan-y pinch-zoom;
  user-select: none;
}
.mobile .leaving {
  inset-block-start: 0;
}
.mobile .preview-row {
  border: 0;
}
@media (prefers-reduced-motion: no-preference) {
  .activity-preview {
    --shift: 240ms cubic-bezier(0.22, 0.72, 0.24, 1);
  }
  .mobile .preview-enter-active,
  .preview-leave-active {
    transition:
      transform var(--shift),
      opacity 180ms ease-out,
      clip-path var(--shift);
  }
  .mobile .preview-enter-from,
  .preview-leave-to {
    opacity: 0;
  }
  .cards .preview-leave-active {
    clip-path: inset(-6px -10px);
  }
  .cards .preview-leave-to {
    clip-path: inset(0 0 100%);
  }
  .cards .exit-down.preview-leave-to {
    clip-path: inset(100% 0 0);
  }
  .mobile.swipeReturn .preview-enter-active {
    transition: none;
  }
  .mobile.swipeReturn .preview-enter-from {
    opacity: 1;
    transform: none;
  }
  .mobile .preview-enter-from {
    transform: translateY(100%);
  }
  .mobile .preview-leave-to {
    transform: translateY(-100%);
  }
  .returning.mobile:not(.swipeReturn) .preview-enter-from {
    transform: translateY(-100%);
  }
  .returning.mobile .preview-leave-to {
    transform: translateY(100%);
  }
}
</style>
