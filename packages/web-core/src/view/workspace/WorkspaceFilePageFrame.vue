<script setup lang="ts">
import './file-tooltip-trigger.css';
import {
  activeShortcutModal,
  consoleKeyboardShortcutService
} from '../../service/console-keyboard-shortcut-service.js';
import { fileKeys } from '../../service/console-shortcut-keys.js';
import './file-preview.css';
import './view-toolbar-control.css';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useSlots, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { createMobileSurfaceFocusService } from '../../service/mobile-surface-focus-service.js';
import { translate } from '../../service/locale-preference-service.js';
import WorkspaceFloatingActions from '../common/WorkspaceFloatingActions.vue';
import FilePreviewLoading from './FilePreviewLoading.vue';
import FilePreviewState from './FilePreviewState.vue';
import type { FileIconKind } from '../../icon-themes/index.js';
import FileTypeIcon from './FileTypeIcon.vue';

// The frame anchors the mobile actions to the preview; disclosure belongs to the shared toolbar.
const props = defineProps<{
  readonly active?: boolean;
  readonly fileName: string;
  readonly iconKind?: FileIconKind;
  readonly path: string;
  readonly sourceLabel?: string | undefined;
  readonly loading?: boolean;
  readonly loadError?: string | undefined;
  readonly fullscreen?: boolean;
  readonly contained?: boolean;
  readonly mobileActionsLabel?: string | undefined;
  readonly collapsibleActions?: boolean;
}>();

const pathLabel = computed(() => (props.path === props.fileName ? undefined : props.path));
const emit = defineEmits<{ retry: [] }>();
const root = ref<HTMLElement>();
// A host command is not text input. Claim it even while a read or confirmation is pending.
function activeFile() {
  return (
    props.active !== false &&
    !!root.value?.getClientRects().length &&
    !root.value.closest('[inert]')
  );
}
function reloadFile() {
  if (!props.loading) emit('retry');
}
function onDesktopReload(event: Event) {
  if (event.defaultPrevented || !activeFile()) return;
  const modal = activeShortcutModal();
  event.preventDefault();
  if (!modal || modal.contains(root.value!)) reloadFile();
}
onMounted(() => window.addEventListener('mar-desktop-reload', onDesktopReload));
onBeforeUnmount(() => window.removeEventListener('mar-desktop-reload', onDesktopReload));
onBeforeUnmount(
  consoleKeyboardShortcutService.register({
    command: 'filePreview.reload',
    priority: 120,
    scope: 'file-preview',
    modalOwner: () => root.value,
    keys: fileKeys.reload,
    when: activeFile,
    execute: (event) => {
      if (!event.repeat) reloadFile();
      return 'HANDLED';
    }
  })
);
const retrying = ref(false);
watch(
  () => props.path,
  () => {
    retrying.value = false;
  }
);
watch(
  () => props.loading,
  (loading) => {
    if (loading || !retrying.value) return;
    const active = document.activeElement;
    if (!props.loadError && active?.closest('.file-preview-state') && root.value?.contains(active))
      root.value.focus({ preventScroll: true });
    retrying.value = false;
  }
);
async function retryRead(): Promise<void> {
  if (props.loading || retrying.value) return;
  retrying.value = true;
  emit('retry');
  await nextTick();
  if (!props.loading) retrying.value = false;
}
// WebKit can keep reverse Tab on the disclosure after reopening an inert dock.
// The More trigger immediately precedes it whenever the file dock is expanded.
function returnToMore(event: KeyboardEvent) {
  const toggle = event.target;
  if (
    event.defaultPrevented ||
    !(toggle instanceof HTMLElement) ||
    !toggle.matches('.workspace-floating-actions-toggle[aria-expanded="true"]')
  )
    return;
  const more = (event.currentTarget as HTMLElement).querySelector<HTMLButtonElement>(
    '[data-file-more]:enabled'
  );
  if (!more) return;
  event.preventDefault();
  more.focus({ preventScroll: true });
}
const slots = useSlots();
const focus = createMobileSurfaceFocusService({
  isOpen: () => props.fullscreen === true && !props.contained,
  regions: () => [root.value]
});
onBeforeUnmount(focus.dispose);

defineExpose({ root });
</script>

<template>
  <section
    ref="root"
    class="workspace-file-page-frame"
    :role="props.fullscreen && !props.contained ? 'dialog' : 'region'"
    :aria-modal="(props.fullscreen && !props.contained) || undefined"
    tabindex="-1"
    :class="{ 'is-loading': props.loading, 'is-fullscreen': props.fullscreen && !props.contained }"
    :aria-busy="props.loading || undefined"
  >
    <header class="file-preview-header workspace-file-page-frame-header">
      <FileTypeIcon
        class="file-preview-kind"
        :name="props.fileName"
        :kind="props.iconKind ?? 'FILE'"
      />
      <div class="workspace-file-page-frame-title">
        <div class="workspace-file-page-frame-heading">
          <h2
            v-tooltip="{ content: props.path, touch: true, overflowOnly: true }"
            :aria-description="pathLabel"
          >
            {{ props.fileName }}
          </h2>
          <span v-if="props.sourceLabel || slots.metadata" class="mar-file-preview-eyebrow">
            <slot name="metadata">{{ props.sourceLabel }}</slot>
          </span>
        </div>
        <small
          v-if="pathLabel"
          v-tooltip="{ content: pathLabel, touch: true, overflowOnly: true }"
          >{{ pathLabel }}</small
        >
        <slot name="status" />
      </div>
      <div
        class="mar-file-preview-actions file-preview-desktop-actions"
        role="group"
        :aria-label="
          props.mobileActionsLabel ?? translate('generated.filePreviewDialog.filePreviewActions')
        "
      >
        <slot name="leading-actions" />
        <slot name="primary-actions" />
        <slot name="secondary-actions" />
      </div>
      <div v-if="slots['mobile-header-actions']" class="file-preview-mobile-header-actions">
        <slot name="mobile-header-actions" />
      </div>
    </header>
    <div class="workspace-file-page-frame-content">
      <FilePreviewLoading v-if="props.loading && !retrying" overlay />
      <FilePreviewState
        v-if="retrying || (!props.loading && props.loadError)"
        :message="props.loadError ?? ''"
        :retrying="retrying"
        retryable
        @retry="retryRead"
      />
      <slot v-else-if="!props.loadError" />
    </div>
    <WorkspaceFloatingActions
      v-if="slots['mobile-actions'] || slots['mobile-menu']"
      v-slot="{ expanded }"
      class="workspace-file-mobile-actions"
      @keydown.shift.tab.exact="returnToMore"
      :label="
        props.mobileActionsLabel ?? translate('generated.filePreviewDialog.filePreviewActions')
      "
      :collapse-label="translate('filePreviewDialog.collapseToolbar')"
      :expand-label="translate('filePreviewDialog.expandToolbar')"
      :collapsible="props.collapsibleActions || !!slots['mobile-menu']"
    >
      <slot name="mobile-actions" />
      <MarDropdown
        v-if="slots['mobile-menu']"
        :disabled="!expanded"
        placement="top-end"
        popper-class="mar-ui-popup--animated-exit"
      >
        <MarButton
          data-file-more
          v-tooltip="translate('filePreviewDialog.moreActions')"
          :aria-label="translate('filePreviewDialog.moreActions')"
          icon="more"
          circle
        />
        <template #dropdown>
          <MarDropdownMenu :aria-label="translate('filePreviewDialog.moreActions')">
            <slot name="mobile-menu" />
          </MarDropdownMenu>
        </template>
      </MarDropdown>
    </WorkspaceFloatingActions>
  </section>
</template>

<style scoped>
.workspace-file-page-frame {
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
}

.workspace-file-page-frame.is-fullscreen {
  position: fixed;
  z-index: 50;
  inset: 0;
  background: var(--mar-bg-page);
  color: var(--mar-text-primary);
}

.workspace-file-page-frame-title {
  min-width: 0;
  flex: 1;
}

.workspace-file-page-frame-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  border-bottom: 1px solid var(--mar-workbench-divider);
  background: var(--mar-bg-panel);
  padding: 0.3rem 1rem;
}

.workspace-file-page-frame-header .file-preview-kind {
  font-size: 1.25rem;
}

.workspace-file-page-frame-heading {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}

.workspace-file-page-frame-heading > h2 {
  margin: 0;
  font-family: var(--mar-font-mono);
  font-size: var(--mar-font-size-title);
  font-weight: 600;
}

.workspace-file-page-frame-heading > h2,
.workspace-file-page-frame-title > small {
  display: block;
  overflow: hidden;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mar-file-preview-eyebrow {
  flex: none;
  border-inline-start: 1px solid var(--mar-border-default);
  padding-inline-start: 0.5rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 400;
  line-height: 1.2;
  white-space: nowrap;
}

.workspace-file-page-frame-title > small {
  margin-block-start: 0.1875rem;
  color: var(--mar-text-secondary);
  font-family: var(--mar-font-mono);
  font-size: var(--mar-font-size-detail);
}

.workspace-file-page-frame-content {
  position: relative;
  isolation: isolate;
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}

.workspace-file-page-frame > .workspace-file-mobile-actions,
.file-preview-mobile-header-actions {
  display: none;
}

@media (min-width: 768px) {
  .workspace-file-page-frame-header {
    box-sizing: border-box;
    container: file-header / inline-size;
    min-height: var(--mar-workbench-header-height);
    height: var(--mar-workbench-header-height);
    flex-shrink: 0;
    padding: 0 12px;
  }

  .file-preview-desktop-actions {
    align-items: center;
    gap: 4px;
  }

  .file-preview-desktop-actions :deep(.mar-ui-button + .mar-ui-button) {
    margin-left: 0;
  }
}

@media (max-width: 767px) {
  .workspace-file-page-frame:has(> .workspace-file-mobile-actions) {
    /* The surface stays full height; scroll ends and fixed content controls can clear the overlay. */
    --file-preview-action-clearance: calc(
      46px + 0.75rem + var(--floating-actions-safe-bottom, env(safe-area-inset-bottom, 0px))
    );
  }

  .workspace-file-page-frame-header > .file-preview-desktop-actions {
    display: none;
  }
  .workspace-file-page-frame-header {
    padding: 0.5rem 0.75rem;
  }

  .workspace-file-page-frame-header .file-preview-kind {
    font-size: 1rem;
  }

  .workspace-file-page-frame.is-fullscreen {
    padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px)
      env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px);
  }

  .file-preview-mobile-header-actions {
    display: flex;
    align-self: center;
  }

  .workspace-file-page-frame > .workspace-file-mobile-actions {
    display: flex;
  }

  .file-preview-mobile-header-actions :deep(.mar-icon-action) {
    --mar-ui-button-icon-size: 18px;
    inline-size: 36px;
    min-inline-size: 36px;
    block-size: 36px;
    margin-inline-start: 0;
  }
}
</style>
