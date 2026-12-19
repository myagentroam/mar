<script setup lang="ts">
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import { scratchpadId } from '@myagentroam/protocol';
import {
  computed,
  inject,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  type CSSProperties
} from 'vue';
import {
  ACCOUNT_STORAGE_KEY,
  unboundAccountStorage
} from '../../../service/account-storage-service.js';
import { createMobileLayerHistoryService } from '../../../service/mobile-layer-history-service.js';
import { createWorkbenchNotesService } from '../../../service/workbench-notes-service.js';
import WorkbenchNotesEditor from './WorkbenchNotesEditor.vue';

/** Owns the workbench entry, overlay and account-scoped service lifetime; the editor owns its UI. */
const props = defineProps<{
  accountId: number;
  disabled?: boolean;
  mobile: boolean;
  liveConnected: boolean;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
}>();
const open = ref(false);
const storage = inject(ACCOUNT_STORAGE_KEY, shallowRef(unboundAccountStorage));
const sizeKey = 'mar.workbench.notes.size.v1';
type Size = { width: number; height: number };
const panel = ref<HTMLElement>();
const preferred = ref<Size>();
const preview = ref<Size>();
const panelStyle = computed(() => {
  const size = preview.value ?? preferred.value;
  return size && { width: size.width + 'px', height: size.height + 'px' };
});
let drag: (Size & { id: number; x: number; y: number }) | undefined;

// Keep the preferred desktop size independent of the temporary CSS viewport limits.
function resize(width: number, height: number): Size {
  return {
    width: Math.round(Math.min(960, Math.max(320, width))),
    height: Math.round(Math.min(720, Math.max(180, height)))
  };
}

watch(
  storage,
  (local) => {
    cancelResize();
    preferred.value = undefined;
    try {
      const size = JSON.parse(local.getItem(sizeKey) ?? 'null');
      if (Number.isFinite(size?.width) && Number.isFinite(size?.height))
        preferred.value = resize(size.width, size.height);
    } catch {
      // Missing or unreadable preferences leave the responsive defaults in place.
    }
  },
  { immediate: true }
);

function saveSize(size: Size) {
  preferred.value = size;
  try {
    storage.value.setItem(sizeKey, JSON.stringify(size));
  } catch {
    // Keep resizing available for this page even if storage is blocked.
  }
}

// Start from the visible bounds, but never save a viewport clamp on an untouched axis.
function adjustedSize(bounds: Size, dx: number, dy: number): Size {
  const saved = preferred.value ?? bounds;
  return resize(
    dx === 0 ? saved.width : bounds.width + dx,
    dy === 0 ? saved.height : bounds.height + dy
  );
}

function startResize(event: PointerEvent) {
  if (!panel.value || drag || event.button !== 0 || !event.isPrimary) return;
  event.preventDefault();
  const { width, height } = panel.value.getBoundingClientRect();
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY, width, height };
}
function moveResize(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return;
  // The popover is anchored at the lower left, so upward motion increases height.
  preview.value = adjustedSize(drag, event.clientX - drag.x, drag.y - event.clientY);
}
function cancelResize() {
  drag = undefined;
  preview.value = undefined;
}
function endResize(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return;
  if (preview.value) saveSize(preview.value);
  cancelResize();
}
function resizeKey(event: KeyboardEvent) {
  if (!panel.value || drag) return;
  const dx = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0;
  const dy = event.key === 'ArrowDown' ? -16 : event.key === 'ArrowUp' ? 16 : 0;
  if (!dx && !dy) return;
  event.preventDefault();
  saveSize(adjustedSize(panel.value.getBoundingClientRect(), dx, dy));
}

const mobileDialog = ref<InstanceType<typeof MarDialog>>();
const mobileViewportStyle = ref<CSSProperties>();
// Store only unconfirmed drafts in this tab. The service clears them on account teardown.
const draftKey = `mar.workbench.notes.drafts.v1.${props.accountId}`;
const service = createWorkbenchNotesService(props.request, {
  read: () => sessionStorage.getItem(draftKey),
  write(value) {
    if (value === null) sessionStorage.removeItem(draftKey);
    else sessionStorage.setItem(draftKey, value);
  }
});
const selectionKey = `mar.workbench.notes.selection.${props.accountId}`;
const selected = ref(scratchpadId);
const history = createMobileLayerHistoryService({
  isOpen: () => props.mobile && open.value,
  close: () => mobileDialog.value?.handleClose()
});

function resume(): void {
  if (open.value || service.pending.value) void service.refresh();
}

function visible(): void {
  if (document.visibilityState === 'visible') resume();
  else if (service.pending.value) void service.flush();
}

onMounted(() => {
  try {
    selected.value = localStorage.getItem(selectionKey) ?? scratchpadId;
  } catch {
    // Storage denial only disables remembering the selected tab on this browser.
  }
  history.start();
  document.addEventListener('visibilitychange', visible);
  window.addEventListener('online', resume);
});
onBeforeUnmount(() => {
  history.dispose();
  document.removeEventListener('visibilitychange', visible);
  window.removeEventListener('online', resume);
  service.dispose();
});

watch(selected, (id) => {
  try {
    localStorage.setItem(selectionKey, id);
  } catch {
    // The current surface still keeps its selected tab in memory.
  }
});
watch(open, (value) => {
  if (value) void service.refresh();
  else {
    cancelResize();
    if (service.pending.value) void service.flush();
  }
});
watch(
  () => props.mobile && open.value,
  (showing, _, onCleanup) => {
    const viewport = showing ? window.visualViewport : undefined;
    if (!viewport) return;
    // Some keyboards resize only the visual viewport. Keep that constraint local to Notes.
    const fitToViewport = () => {
      mobileViewportStyle.value =
        viewport.scale === 1
          ? {
              '--notes-viewport-height': `${viewport.height}px`,
              '--notes-viewport-offset': `${viewport.offsetTop}px`
            }
          : undefined;
    };
    fitToViewport();
    viewport.addEventListener('resize', fitToViewport);
    viewport.addEventListener('scroll', fitToViewport);
    onCleanup(() => {
      viewport.removeEventListener('resize', fitToViewport);
      viewport.removeEventListener('scroll', fitToViewport);
      mobileViewportStyle.value = undefined;
    });
  }
);
watch(
  () => props.mobile,
  () => {
    open.value = false;
  }
);
watch(
  () => props.disabled,
  (disabled) => {
    if (disabled) open.value = false;
  }
);
watch(
  () => props.liveConnected,
  (connected) => {
    if (connected) resume();
  }
);
</script>

<template>
  <div v-show="!disabled" class="notes-entry">
    <button
      v-if="mobile"
      type="button"
      class="nav-menu-button mar-icon-action"
      aria-haspopup="dialog"
      :aria-expanded="open"
      :aria-label="$t('notes.title')"
      @click="open = true"
    >
      <MarIcon name="sticky-note" aria-hidden="true" />
    </button>
    <MarDialog
      v-if="mobile && open"
      ref="mobileDialog"
      v-model="open"
      :title="$t('notes.title')"
      class="notes-mobile-dialog"
      :style="mobileViewportStyle"
      width="min(30rem, calc(100vw - 32px))"
      focus-close-on-open
      append-to-body
    >
      <WorkbenchNotesEditor v-model="selected" :service="service" mobile />
    </MarDialog>
    <MarPopover
      v-if="!mobile"
      v-model:visible="open"
      trigger="click"
      :hide-after="0"
      :show-arrow="false"
      placement="right-end"
      width="max-content"
      :popper-style="{ '--mar-ui-popup-padding': '0' }"
      popper-class="mar-content-popover"
    >
      <template #reference>
        <button
          v-tooltip="{ content: $t('notes.title'), placement: 'right', disabled: open }"
          type="button"
          class="nav-menu-button mar-icon-action"
          :aria-expanded="open"
          :aria-label="$t('notes.title')"
          @click="open = !open"
        >
          <MarIcon name="sticky-note" aria-hidden="true" />
        </button>
      </template>
      <section
        v-if="open"
        ref="panel"
        class="notes-desktop"
        :aria-label="$t('notes.title')"
        :style="panelStyle"
      >
        <WorkbenchNotesEditor v-model="selected" :service="service" />
        <button
          v-if="service.snapshot.value"
          type="button"
          class="notes-resize"
          :aria-label="$t('notes.resize')"
          aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
          @pointerdown="startResize"
          @pointermove="moveResize"
          @pointerup="endResize"
          @lostpointercapture="cancelResize"
          @keydown="resizeKey"
        />
      </section>
    </MarPopover>
  </div>
</template>

<style scoped>
.notes-desktop {
  --notes-max-height: min(calc(100dvh - 20px), max(180px, calc(100dvh - 176px)));
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  padding: 12px;
  width: 29rem;
  height: calc(clamp(6rem, 31dvh, 13rem) + 56px);
  max-width: calc(100vw - 80px);
  max-height: var(--notes-max-height);
}
/* Reserve comparison space without changing the account's saved panel size. */
.notes-desktop:has(.notes-conflict) {
  min-height: min(23rem, var(--notes-max-height));
}
.notes-resize {
  /* Anchor to the positioned popover, outside its rounded content clip.
     Extend over the rim without taking more space from the tabs. */
  position: absolute;
  top: -4px;
  right: -4px;
  z-index: 2;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  background: transparent;
  outline-offset: -3px;
  cursor: nesw-resize;
  touch-action: none;
  -webkit-user-select: none;
  user-select: none;
}
.notes-entry {
  flex: none;
  width: 100%;
}
.notes-entry > :deep(.mar-ui-popover__reference) {
  display: flex;
  width: 100%;
}
:global(.notes-mobile-dialog > .mar-ui-dialog__body) {
  display: flex;
  flex-direction: column;
}
:global(.mar-ui-dialog.notes-mobile-dialog) {
  --mar-ui-dialog-surface: var(--mar-ui-overlay-surface);
  --mar-ui-dialog-top-gap: max(
    16px,
    env(safe-area-inset-top, 0px),
    min(calc(var(--notes-viewport-height, 100dvh) * 0.19), 10rem)
  );
  margin-block-start: calc(var(--notes-viewport-offset, 0px) + var(--mar-ui-dialog-top-gap));
  max-block-size: calc(
    var(--notes-viewport-height, 100dvh) - var(--mar-ui-dialog-top-gap) -
      var(--mar-ui-dialog-bottom-gap)
  );
}
</style>
