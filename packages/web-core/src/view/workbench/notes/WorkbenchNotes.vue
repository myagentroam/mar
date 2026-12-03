<script setup lang="ts">
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import { scratchpadId } from '@myagentroam/protocol';
import { onBeforeUnmount, onMounted, ref, watch, type CSSProperties } from 'vue';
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
  else if (service.pending.value) void service.flush();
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
      width="min(29rem, calc(100vw - 72px))"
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
      <section v-if="open" :aria-label="$t('notes.title')">
        <WorkbenchNotesEditor v-model="selected" :service="service" />
      </section>
    </MarPopover>
  </div>
</template>

<style scoped>
.notes-entry {
  flex: none;
  width: 100%;
}
.notes-entry > :deep(.mar-ui-popover__reference) {
  display: flex;
  width: 100%;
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
