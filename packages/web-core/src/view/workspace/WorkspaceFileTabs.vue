<script setup lang="ts">
import FileReadingScope from './FileReadingScope.js';
import '../../styles/workbench-tab-header.css';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { mobile, transferUploadsKey } from '../../service/mobile-file-transfer.js';
import MobileTransferProgress from '../workbench/MobileTransferProgress.vue';
import { inject, computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import {
  closeAllTabsKeys,
  closeTabKeys,
  fileKeys,
  shortcutTooltip
} from '../../service/console-shortcut-keys.js';
import { MarTabs, tabStripIdentity } from '@myagentroam/mar-ui/tabs';
import {
  consoleKeyboardShortcutService,
  type ConsoleShortcutBinding
} from '../../service/console-keyboard-shortcut-service.js';
import { createFilePreviewWindowInteractionService } from '../../service/file-preview-window-interaction-service.js';
import FilePreviewSurface from './FilePreviewSurface.vue';
import { translate } from '../../service/locale-preference-service.js';
import type { WorkspaceFileTab } from '../../util/workspace-file-tab.js';

export interface WorkspaceFilePageHandle {
  focus(): void;
  cursorPosition?(): { readonly line: number; readonly column: number } | undefined;
  navigateTo?(line: number, column?: number, moveFocus?: boolean): void;
  openFind(): boolean;
  selectAll(): boolean;
  toggleEdit(): 'CHANGED' | 'UNAVAILABLE';
  canClose(): Promise<boolean>;
  captureDirtyDrafts?(): readonly unknown[];
  isSaving?(): boolean;
  prepareForConfirmedClose?(): void;
}

const transferUploads = inject(transferUploadsKey, undefined);
const props = defineProps<{
  readonly tabs: readonly WorkspaceFileTab[];
  readonly presentation?: 'overlay' | 'window';
  readonly activeTabId?: number | undefined;
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  readonly canCloseUnmountedTab?: (id: number) => Promise<boolean>;
  readonly prepareConfirmedClose?: (ids: readonly number[]) => () => void;
  readonly initialFocusClose?: boolean;
  readonly suspended?: boolean;
  readonly collapsible?: boolean;
}>();

const emit = defineEmits<{
  suspend: [];
  activate: [id: number];
  close: [id: number];
  closeAll: [ids: readonly number[]];
  closeLast: [];
  pageReady: [id: number];
  move: [id: number, targetIndex: number];
  back: [];
  forward: [];
}>();
const root = ref<HTMLElement>();
const closeButton = ref<HTMLButtonElement>();
const tabPrefix = `file-tabs-${useId()}`;
const surface = ref<InstanceType<typeof FilePreviewSurface>>();
const pageHandles = new Map<number, WorkspaceFilePageHandle>();
const closing = ref(false);
const leaving = ref(false);
// Tab count changes chrome only. The panel and the single window-close control keep their identity.
const multiple = computed(() => props.tabs.length > 1);
const activeTab = computed(
  () => props.tabs.find((tab) => tab.id === props.activeTabId) ?? props.tabs.at(-1)
);
const previewLabel = computed(() => {
  const tab = activeTab.value;
  if (tab?.kind === 'TOOL_CHANGE_DIFF')
    return `${tab.path} ${translate('presentation.thisChange')}`;
  if (tab?.kind === 'WORKTREE_DIFF' || tab?.kind === 'HISTORY_DIFF')
    return `${tab.path} ${translate('common.gitDiff')}`;
  return translate('generated.filePreviewDialog.filePreview', { value0: tab?.path ?? '' });
});
let unregisterShortcut: (() => void) | undefined;
const windowInteraction = createFilePreviewWindowInteractionService({
  isOpen: () => !props.suspended && props.tabs.length > 0,
  root: () => root.value,
  closeWindow: requestCloseAll,
  closeTab: () => (activeTab.value === undefined ? false : requestClose(activeTab.value.id))
});

function registerPageHandle(id: number, handle: unknown): void {
  if (isPageHandle(handle)) {
    pageHandles.set(id, handle);
    void nextTick(() => {
      if (pageHandles.get(id) === handle) emit('pageReady', id);
    });
  } else pageHandles.delete(id);
}

function isPageHandle(value: unknown): value is WorkspaceFilePageHandle {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as WorkspaceFilePageHandle).focus === 'function' &&
    typeof (value as WorkspaceFilePageHandle).openFind === 'function' &&
    typeof (value as WorkspaceFilePageHandle).selectAll === 'function' &&
    typeof (value as WorkspaceFilePageHandle).toggleEdit === 'function' &&
    typeof (value as WorkspaceFilePageHandle).canClose === 'function'
  );
}

async function requestClose(id: number): Promise<boolean> {
  return requestCloseTabs([id], false);
}

async function requestCloseAll(): Promise<boolean> {
  return requestCloseTabs(
    props.tabs.map((tab) => tab.id),
    true
  );
}

watch(
  () => props.tabs,
  () => {
    if (closing.value) surface.value?.cancelClose();
  },
  { flush: 'sync' }
);

async function requestCloseTabs(ids: readonly number[], all: boolean): Promise<boolean> {
  if (closing.value || ids.length === 0) return false;
  const tabs = [...props.tabs];
  if (ids.some((id) => !tabs.some((tab) => tab.id === id))) return false;
  const handles = ids.map((id) => pageHandles.get(id));
  const current = () =>
    props.tabs.length === tabs.length &&
    props.tabs.every((tab, index) => tab === tabs[index]) &&
    ids.every((id, index) => pageHandles.get(id) === handles[index]);
  closing.value = true;
  let resumeAfterInterruptedClose: (() => void) | undefined;
  try {
    for (const [index, handle] of handles.entries()) {
      const canClose = handle?.canClose() ?? props.canCloseUnmountedTab?.(ids[index]!) ?? true;
      if (!(await canClose)) return false;
    }
    if (!current()) return false;
    resumeAfterInterruptedClose = props.prepareConfirmedClose?.(ids);
    const closesLastTab = ids.length === props.tabs.length;
    if (closesLastTab && props.presentation !== 'window' && surface.value) {
      leaving.value = true;
      if (!(await surface.value.close())) return false;
      if (!current()) {
        surface.value?.cancelClose();
        return false;
      }
    }
    for (const handle of handles) handle?.prepareForConfirmedClose?.();
    resumeAfterInterruptedClose = undefined;
    if (all) emit('closeAll', ids);
    else emit('close', ids[0]!);
    if (closesLastTab) emit('closeLast');
    else {
      // The focused close control can disappear with the entire strip at two → one.
      void nextTick(() => {
        if (root.value && document.activeElement === document.body) focusActivePage();
      });
    }
    return true;
  } finally {
    leaving.value = false;
    closing.value = false;
    resumeAfterInterruptedClose?.();
  }
}

const shortcutOwner = () => (props.suspended ? undefined : root.value);
const activeHandle = () =>
  activeTab.value === undefined ? undefined : pageHandles.get(activeTab.value.id);
const shortcutBindings: readonly ConsoleShortcutBinding[] = [
  {
    command: 'filePreview.back',
    priority: 100,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: fileKeys.back,
    when: () => true,
    execute: () => {
      if (props.canGoBack) emit('back');
      return 'HANDLED';
    }
  },
  {
    command: 'filePreview.forward',
    priority: 100,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: fileKeys.forward,
    when: () => true,
    execute: () => {
      if (props.canGoForward) emit('forward');
      return 'HANDLED';
    }
  },
  {
    command: 'filePreview.find',
    priority: 100,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: fileKeys.find,
    when: () => true,
    execute: () => (activeHandle()?.openFind() ? 'HANDLED' : 'IGNORED')
  },
  {
    command: 'filePreview.selectAll',
    priority: 100,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: fileKeys.selectAll,
    when: (event) =>
      !(
        event.target instanceof Element &&
        event.target.closest(
          'input, textarea, [contenteditable]:not([contenteditable="false"])'
        ) !== null
      ),
    execute: () => (activeHandle()?.selectAll() ? 'HANDLED' : 'IGNORED')
  },
  {
    command: 'filePreview.toggleEdit',
    priority: 100,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: fileKeys.toggleEdit,
    when: () => true,
    execute: () => (activeHandle()?.toggleEdit() === 'CHANGED' ? 'HANDLED' : 'IGNORED')
  }
];

function activate(id: number): void {
  emit('activate', id);
}

function captureDirtyDrafts(): readonly unknown[] {
  return [...pageHandles.values()].flatMap((handle) => handle.captureDirtyDrafts?.() ?? []);
}
function hasPendingSave(): boolean {
  return [...pageHandles.values()].some((handle) => handle.isSaving?.() === true);
}

function cursorPosition(
  id: number
): { readonly line: number; readonly column: number } | undefined {
  return pageHandles.get(id)?.cursorPosition?.();
}

function navigateTo(id: number, line: number, column?: number, moveFocus?: boolean): void {
  pageHandles.get(id)?.navigateTo?.(line, column, moveFocus);
}

function focusPage(id: number): boolean {
  const handle = pageHandles.get(id);
  if (handle === undefined) return false;
  handle.focus();
  return true;
}

function focusActivePage(): void {
  const handle = activeTab.value && pageHandles.get(activeTab.value.id);
  if (handle) handle.focus();
  else root.value?.focus();
}

onMounted(() => {
  if (props.presentation === 'window') {
    document.documentElement.classList.add('file-preview-open');
    document.body.classList.add('file-preview-open');
  }
  windowInteraction.mount();
  const unregister = shortcutBindings.map((binding) =>
    consoleKeyboardShortcutService.register(binding)
  );
  unregister.push(
    consoleKeyboardShortcutService.registerRegion({
      scope: 'file-preview',
      root: shortcutOwner,
      blocksOtherScopes: true
    })
  );
  unregisterShortcut = () => unregister.forEach((release) => release());
});
onBeforeUnmount(() => {
  unregisterShortcut?.();
  windowInteraction.dispose();
  if (props.presentation === 'window') {
    document.documentElement.classList.remove('file-preview-open');
    document.body.classList.remove('file-preview-open');
  }
});
defineExpose({
  requestClose,
  requestCloseAll,
  captureDirtyDrafts,
  hasPendingSave,
  cursorPosition,
  navigateTo,
  focusPage,
  focusClose: () => closeButton.value?.focus({ preventScroll: true })
});
</script>

<template>
  <FilePreviewSurface
    v-if="props.tabs.length > 0"
    ref="surface"
    :overlay="props.presentation !== 'window'"
    :label="previewLabel"
    :suspended="suspended"
    :retain="collapsible"
    @focus="focusActivePage"
    :request-dismiss="requestCloseAll"
    :block-external-dismiss="hasPendingSave"
  >
    <section
      ref="root"
      class="workspace-file-tabs"
      :class="{
        'is-collapsible': collapsible,
        'is-window': props.presentation === 'window',
        'is-single': !multiple
      }"
      :inert="leaving"
      tabindex="-1"
      :role="props.presentation === 'window' && multiple ? 'region' : undefined"
      :aria-label="multiple ? translate('generated.filePreviewDialog.filePreviewTabs') : undefined"
    >
      <MobileTransferProgress
        v-if="mobile && transferUploads && presentation !== 'window'"
        class="file-transfer-strip"
        :uploads="transferUploads"
      />
      <header
        :class="
          multiple ? 'workspace-file-tab-header mar-tab-header' : 'workspace-file-single-close'
        "
      >
        <!-- @vue-generic {number} -->
        <MarTabs
          v-if="multiple"
          mode="strip"
          appearance="workbench"
          class="workspace-file-tab-list"
          :id-prefix="tabPrefix"
          :tabs="
            props.tabs.map((tab) => ({
              name: tab.id,
              label: tab.fileName,
              description: tab.path,
              closeLabel: translate('generated.filePreviewDialog.closePreview'),
              closeTooltip: shortcutTooltip(
                translate('generated.filePreviewDialog.closePreview'),
                !closing && tab.id === activeTab?.id ? closeTabKeys : []
              ),
              closeDisabled: closing
            }))
          "
          :model-value="activeTab?.id"
          :label="translate('generated.filePreviewDialog.filePreviewTabs')"
          item-class="workspace-file-tab"
          tab-class="workspace-file-tab-activate"
          close-class="workspace-file-tab-close"
          @tab-activate="activate"
          @tab-close="requestClose"
        />
        <button
          v-if="collapsible"
          type="button"
          class="mar-icon-button mar-icon-action workspace-file-window-collapse"
          :disabled="closing"
          :aria-label="translate('filePreviewDialog.collapseWindow')"
          v-tooltip="translate('filePreviewDialog.collapseWindow')"
          @click="emit('suspend')"
        >
          <MarIcon name="subtract" />
        </button>
        <button
          ref="closeButton"
          v-tooltip="
            shortcutTooltip(
              translate('filePreviewDialog.closeFileWindow'),
              closing ? [] : [...closeAllTabsKeys, ...fileKeys.dismiss]
            )
          "
          class="mar-icon-button mar-icon-action workspace-file-window-close"
          type="button"
          :autofocus="initialFocusClose || undefined"
          :disabled="closing"
          :aria-label="translate('filePreviewDialog.closeFileWindow')"
          @click="requestCloseAll"
        >
          <MarIcon name="close" />
        </button>
      </header>
      <div class="workspace-file-tab-content">
        <div
          v-for="tab in props.tabs"
          v-show="tab.id === activeTab?.id"
          :id="tabStripIdentity(tabPrefix, tab.id).panel"
          :key="tab.id"
          class="workspace-file-tab-panel"
          :role="multiple ? 'tabpanel' : undefined"
          :aria-labelledby="multiple ? tabStripIdentity(tabPrefix, tab.id).tab : undefined"
        >
          <FileReadingScope :key="tab.identity" :identity="tab.identity">
            <slot
              :tab="tab"
              :active="!suspended && tab.id === activeTab?.id"
              :register-page-handle="(handle: unknown) => registerPageHandle(tab.id, handle)"
              :request-close="() => requestClose(tab.id)"
              :request-close-all="requestCloseAll"
            />
          </FileReadingScope>
        </div>
      </div>
    </section>
  </FilePreviewSurface>
</template>

<style scoped>
.workspace-file-tabs {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  background: var(--mar-bg-page);
  color: var(--mar-text-primary);
}

.workspace-file-tabs.is-single {
  position: relative;
}
.workspace-file-single-close {
  position: absolute;
  z-index: 1;
  inset-block-start: 0;
  inset-inline-end: 8px;
  display: flex;
  block-size: calc(var(--mar-workbench-header-height) - 1px);
}
.workspace-file-tabs.is-single :deep(.file-preview-header) {
  padding-inline-end: 50px;
  min-block-size: var(--mar-workbench-header-height);
  box-sizing: border-box;
}

.workspace-file-tabs.is-window {
  position: fixed;
  z-index: 50;
  inset: 0;
}

.workspace-file-tab-header {
  --mar-tab-font-size: var(--mar-font-size-navigation);
  --mar-tab-font-weight: 400;
  position: relative;
  z-index: 1;
  height: 32px;
  flex: 0 0 32px;
  align-items: stretch;
  color: var(--mar-text-secondary);
}

.workspace-file-tabs.is-single.is-collapsible :deep(.file-preview-header) {
  padding-inline-end: 82px;
}
.workspace-file-window-collapse,
.workspace-file-window-close {
  display: grid;
  width: 24px;
  min-width: 24px;
  height: 24px;
  flex: 0 0 24px;
  align-self: center;
  place-items: center;
  margin-inline: 0.25rem;
  font-size: 13px;
}

.workspace-file-window-collapse:focus-visible,
.workspace-file-window-close:focus-visible {
  outline-offset: -2px;
}

.workspace-file-tab-content {
  display: flex;
  min-height: 0;
  flex: 1;
  overflow: hidden;
}
.workspace-file-tab-panel {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
}

@media (max-width: 767px) {
  .workspace-file-tabs:not(.is-window) {
    position: relative;
  }
  .workspace-file-tabs .file-transfer-strip {
    inset-block: 37px auto;
    z-index: 2;
  }
  .workspace-file-tabs.is-single .file-transfer-strip {
    inset-block-start: calc(var(--mar-workbench-header-height) - 3px);
  }
  .workspace-file-tab-header {
    --mar-ui-tab-strip-item-height: 36px;
    height: 40px;
    min-height: 40px;
    flex: 0 0 40px;
  }

  .workspace-file-window-collapse,
  .workspace-file-window-close {
    width: 36px;
    min-width: 36px;
    height: 36px;
    flex-basis: 36px;
  }
}
</style>
