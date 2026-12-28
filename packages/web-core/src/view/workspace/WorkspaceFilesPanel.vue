<script setup lang="ts">
import '../../styles/region-retry-action.css';
import './git-inline-loading.css';
import '@myagentroam/mar-ui/region-status.css';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import SearchInputAction from '../workbench/SearchInputAction.vue';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownMenu, MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { createUuid } from '../../util/uuid.js';
import { computed, ref, watch, onBeforeUnmount } from 'vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { isHtmlFile, isMarkdownFile } from '../../util/file-preview.js';
import { needsReadablePreviewCheck } from '../../service/workspace-file-preview-service.js';
import WorkspaceFileTree from './WorkspaceFileTree.vue';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { errorMessage } from '../../util/error-presentation.js';
import { fileSizeLabel, workspaceAbsolutePath } from '../../util/file-presentation.js';
import { MarMessageBox } from '../../service/message-box-service.js';
import { translate } from '../../service/locale-preference-service.js';
import {
  fileTreeViewPreferenceService,
  type FileTreeViewMode
} from '../../service/file-tree-view-preference-service.js';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import type { MessageType } from '../../model/message-feedback.js';
import type { WorkspaceFileTreeNode } from '../../service/workspace-file-tree-service.js';
import type { WorkspaceWatchTopicStatus } from '../../service/workspace-watch-service.js';
import type {
  createWorkspaceFilesController,
  WorkspaceUploadPreflight
} from '../../service/workspace-files-controller.js';

interface PendingUpload {
  readonly id: string;
  readonly file: File;
  readonly path: string | null;
  readonly status: 'READY' | 'EXISTS_FILE' | 'EXISTS_DIRECTORY' | 'INVALID_NAME';
  overwrite: boolean;
}

const props = defineProps<{
  readonly htmlAvailable?: boolean;
  service: ReturnType<typeof createWorkspaceFilesController>;
  workspacePath?: string | undefined;
  localFileManagerEnabled?: boolean | undefined;
  mobileViewport: boolean;
  visible: boolean;
  disabled?: boolean;
  watchStatus?: WorkspaceWatchTopicStatus;
}>();
const emit = defineEmits<{
  refresh: [];
  retryWatch: [];
  open: [path: string, external: boolean, render?: 'markdown' | 'html'];
  html: [path: string];
  download: [path: string];
  failure: [error: unknown, action: string];
  notice: [value: string, type: MessageType];
}>();
const filesController = props.service;
const fileTree = filesController.tree;
const { mode: viewMode, setMode: setViewMode } = fileTreeViewPreferenceService();
const viewModes = ['tree', 'compact'] as const satisfies readonly FileTreeViewMode[];
const viewModeLabels = {
  tree: 'fileTreeView.tree',
  compact: 'fileTreeView.compact'
} as const;
const invalidDropMessages = {
  'target-changed': 'generated.workspaceInspector.dropTargetChanged',
  'invalid-move-target': 'generated.workspaceInspector.invalidMoveTarget',
  'unsupported-directory-upload':
    'generated.workspaceInspector.foldersCannotBeDroppedCompressThemBefore'
} as const;
const filesBusy = filesController.refreshing;
const rootReady = computed(() => fileTree.root.value.loaded);
const retryingWatch = ref(false);
watch(
  () => props.watchStatus,
  (status) => {
    if (status !== 'loading') retryingWatch.value = false;
  },
  { flush: 'sync' }
);
const buttonLoading = computed(
  () => filesBusy.value && rootReady.value && !fileTree.refreshError.value
);
const lifetime = new AbortController();
onBeforeUnmount(() => lifetime.abort());
const readBusy = computed(() => filesBusy.value || props.watchStatus === 'loading');
const showReadState = computed(
  () =>
    !!fileTree.refreshError.value ||
    (!buttonLoading.value &&
      (props.watchStatus === 'loading' ||
        props.watchStatus === 'failed' ||
        (!rootReady.value && filesBusy.value)))
);
const showRetry = computed(
  () => !!fileTree.refreshError.value || props.watchStatus === 'failed' || retryingWatch.value
);
function retryRead(): void {
  if (readBusy.value) return;
  if (fileTree.refreshError.value) emit('refresh');
  else if (props.watchStatus === 'failed') {
    retryingWatch.value = true;
    emit('retryWatch');
  }
}
const preparingUploads = filesController.preparing;
const fileDisplayFilter = ref('');
const uploadInput = ref<HTMLInputElement>();
const fileTreeView = ref<{ reveal(path: string, current?: () => boolean): Promise<void> }>();
const uploadDialogOpen = ref(false);
const pendingUploads = ref<PendingUpload[]>([]);
const pendingUploadDirectory = ref('.');
const pendingUploadTransaction = ref<WorkspaceUploadPreflight>();

function childPath(directory: string, name: string): string {
  return directory === '.' ? name : `${directory}/${name}`;
}

async function promptName(title: string, initialValue = ''): Promise<string | undefined> {
  try {
    const result = await MarMessageBox.prompt('', title, {
      signal: lifetime.signal,
      inputValue: initialValue,
      inputPlaceholder: translate('generated.workspaceInspector.enterAName'),
      confirmButtonText: title,
      cancelButtonText: translate('generated.workspaceInspector.cancel'),
      inputValidator: (value) =>
        value.trim().length > 0 &&
        value === value.trim() &&
        !value.includes('/') &&
        !value.includes('\\') &&
        value !== '.' &&
        value !== '..' &&
        value !== '.git'
          ? true
          : translate('generated.workspaceInspector.enterAValidSingleLevelName')
    });
    return result.value;
  } catch {
    return undefined;
  }
}

async function onFileTreeAction(
  action:
    | 'OPEN'
    | 'OPEN_EXTERNAL'
    | 'PREVIEW_HTML'
    | 'CREATE_FILE'
    | 'CREATE_DIRECTORY'
    | 'DOWNLOAD'
    | 'COPY_PATH'
    | 'COPY_ABSOLUTE_PATH'
    | 'REVEAL_LOCAL'
    | 'RENAME'
    | 'DELETE'
    | 'UPLOAD',
  node: WorkspaceFileTreeNode
): Promise<void> {
  const scope = filesController.captureTarget();
  if (scope === undefined) return;
  const current = () => filesController.isCurrentTarget(scope);
  try {
    if (action === 'OPEN') {
      emit('open', node.path, false);
      return;
    }
    if (action === 'OPEN_EXTERNAL') {
      // The menu requests a rendered view; modifier-click still opens the editor.
      const path = node.path;
      if (!needsReadablePreviewCheck(path)) {
        if (isMarkdownFile(path)) return emit('open', path, true, 'markdown');
        if (props.htmlAvailable !== false && isHtmlFile(path))
          return emit('open', path, true, 'html');
      }
      emit('open', path, true);
      return;
    }
    if (action === 'PREVIEW_HTML') {
      emit('html', node.path);
      return;
    }
    if (action === 'COPY_PATH') {
      await navigator.clipboard.writeText(node.path);
      if (current())
        emit('notice', translate('generated.workspaceInspector.relativePathCopied'), 'info');
      return;
    }
    if (action === 'COPY_ABSOLUTE_PATH') {
      if (!props.workspacePath) return;
      await navigator.clipboard.writeText(workspaceAbsolutePath(props.workspacePath, node.path));
      if (current())
        emit('notice', translate('generated.workspaceInspector.absolutePathCopied'), 'info');
      return;
    }
    if (action === 'REVEAL_LOCAL') {
      if (props.localFileManagerEnabled === true)
        await filesController.revealLocal(scope, node.path);
      return;
    }
    if (action === 'DOWNLOAD') {
      emit('download', node.path);
      return;
    }
    if (action === 'UPLOAD') {
      fileTree.select(node);
      chooseUploadFiles();
      return;
    }
    if (action === 'CREATE_FILE' || action === 'CREATE_DIRECTORY') {
      const name = await promptName(
        action === 'CREATE_FILE'
          ? translate('generated.workspaceInspector.newFile')
          : translate('generated.workspaceInspector.newFolder')
      );
      if (name === undefined || !current()) return;
      await filesController.mutate(scope, action, childPath(node.path, name));
      return;
    }
    if (action === 'RENAME') {
      const name = await promptName(translate('generated.workspaceInspector.rename'), node.name);
      if (name === undefined || name === node.name || !current()) return;
      const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '.';
      await filesController.mutate(scope, 'MOVE', node.path, childPath(parent, name));
      return;
    }
    await MarMessageBox.confirm(
      node.kind === 'DIRECTORY'
        ? translate('generated.workspaceInspector.deleteFolderAndAllOfItsContents', {
            value0: node.name
          })
        : translate('generated.workspaceInspector.deleteFile', { value0: node.name }),
      translate('generated.workspaceInspector.confirmDeletion'),
      {
        type: 'danger',
        signal: lifetime.signal,
        submit: async () => {
          if (!current()) throw 'cancel';
          await filesController.mutate(
            scope,
            'DELETE',
            node.path,
            undefined,
            'operation',
            lifetime.signal
          );
        },
        confirmButtonText: translate('generated.workspaceInspector.delete'),
        cancelButtonText: translate('generated.workspaceInspector.cancel2')
      }
    );
  } catch (error) {
    if (error === 'cancel' || error === 'close') return;
    if (current()) emit('failure', error, translate('generated.workspaceInspector.fileOperation'));
  }
}

async function moveTreeNode(
  source: WorkspaceFileTreeNode,
  directory: WorkspaceFileTreeNode
): Promise<void> {
  const scope = filesController.captureTarget();
  if (scope === undefined) return;
  await filesController.mutate(
    scope,
    'MOVE',
    source.path,
    childPath(directory.path, source.name),
    'move'
  );
}

function chooseUploadFiles(): void {
  uploadInput.value?.click();
}

async function prepareUploads(
  files: Iterable<File>,
  directory = fileTree.uploadDirectory()
): Promise<void> {
  const transaction = await filesController.preflight([...files], directory);
  if (
    transaction === undefined ||
    !props.visible ||
    props.disabled ||
    !filesController.isCurrentPreflight(transaction)
  )
    return;
  pendingUploadTransaction.value = transaction;
  pendingUploads.value = transaction.files.map((file, index) => ({
    ...transaction.candidates[index]!,
    id: createUuid(),
    file,
    overwrite: false
  }));
  pendingUploadDirectory.value = directory;
  uploadDialogOpen.value = true;
}

function onUploadFiles(event: Event): void {
  const input = event.target as HTMLInputElement;
  if (input.files !== null) void prepareUploads(input.files);
  input.value = '';
}

function onTreeFileDrop(directory: string, files: readonly File[]): void {
  if (files.length === 0) {
    emit(
      'notice',
      translate('generated.workspaceInspector.onlyFilesCanBeDroppedCompressFolders'),
      'warning'
    );
    return;
  }
  void prepareUploads(files, directory);
}

function confirmUploads(): void {
  const transaction = pendingUploadTransaction.value;
  const blocked =
    transaction === undefined
      ? undefined
      : filesController.submit(
          transaction,
          pendingUploads.value.map((entry) => entry.overwrite)
        );
  if (blocked !== undefined && blocked > 0)
    emit(
      'notice',
      translate('generated.workspaceInspector.filesWereNotUploadedBecauseOfConflicts', {
        value0: blocked
      }),
      'warning'
    );
  uploadDialogOpen.value = false;
  pendingUploads.value = [];
  pendingUploadTransaction.value = undefined;
}

watch(
  () => props.visible && !props.disabled,
  (visible, wasVisible) => {
    if (wasVisible && !visible) {
      uploadDialogOpen.value = false;
      pendingUploads.value = [];
      pendingUploadTransaction.value = undefined;
    }
  },
  { flush: 'sync' }
);

defineExpose({
  chooseUploadFiles,
  reveal: (path: string, current?: () => boolean) => fileTreeView.value?.reveal(path, current),
  invalidate: () => {
    pendingUploadTransaction.value = undefined;
  },
  reset: () => {
    uploadDialogOpen.value = false;
    pendingUploads.value = [];
    pendingUploadTransaction.value = undefined;
    fileDisplayFilter.value = '';
  }
});
</script>

<template>
  <section class="file-explorer">
    <div class="explorer-toolbar">
      <input
        ref="uploadInput"
        class="workspace-upload-input"
        type="file"
        multiple
        @change="onUploadFiles"
      />
      <MarInput
        v-model="fileDisplayFilter"
        prefix-icon="search"
        class="file-display-filter mar-quick-filter"
        :aria-label="translate('workspaceDisplayFilter.label')"
        clearable
        :placeholder="translate('workspaceDisplayFilter.placeholder')"
        :clear-icon="marIcon('clear-input')"
      >
        <template #suffix>
          <SearchInputAction
            class="file-explorer-utility-button"
            :label="translate('generated.workspaceInspector.refreshFiles')"
            :disabled="filesBusy"
            :loading="buttonLoading"
            @click="emit('refresh')"
          />
        </template>
      </MarInput>
      <button
        v-tooltip="translate('generated.workspaceInspector.uploadFiles2')"
        class="file-explorer-utility-button mar-workbench-action mar-icon-button mar-icon-action"
        :disabled="preparingUploads"
        :aria-label="translate('generated.workspaceInspector.uploadFiles')"
        :aria-busy="preparingUploads || undefined"
        type="button"
        @click="chooseUploadFiles"
      >
        <MarIcon name="loading-action" v-if="preparingUploads" />
        <MarIcon name="document-add" v-else />
      </button>
      <!-- @vue-generic {FileTreeViewMode} -->
      <MarDropdown placement="bottom-end" :persistent="false" @command="setViewMode">
        <button
          v-tooltip="translate('fileTreeView.label')"
          class="file-explorer-utility-button mar-workbench-action mar-icon-button mar-icon-action"
          :aria-label="translate('fileTreeView.label')"
          type="button"
        >
          <MarIcon name="adjustments" />
        </button>
        <template #dropdown>
          <MarDropdownMenu>
            <MarDropdownItem
              v-for="mode in viewModes"
              :key="mode"
              :command="mode"
              :checked="viewMode === mode"
            >
              {{ translate(viewModeLabels[mode]) }}
            </MarDropdownItem>
          </MarDropdownMenu>
        </template>
      </MarDropdown>
    </div>
    <WorkspaceFileTree
      :html-available="htmlAvailable !== false"
      v-if="visible"
      :hide-rows="!rootReady && showReadState"
      ref="fileTreeView"
      :root="fileTree.root.value"
      :root-path="workspacePath"
      :filter="fileDisplayFilter"
      :view-mode="viewMode"
      :selected-path="fileTree.selectedPath.value"
      :disabled="!!disabled"
      :mutations-enabled="!disabled"
      :local-file-manager-enabled="localFileManagerEnabled"
      :mobile-viewport="mobileViewport"
      @toggle="fileTree.toggle"
      @open="(node) => emit('open', node.path, false)"
      @open-external="(node) => emit('open', node.path, true)"
      @action="onFileTreeAction"
      @move="moveTreeNode"
      @load-more="fileTree.loadMore"
      @select="fileTree.select"
      @drop-files="onTreeFileDrop"
      @invalid-drop="(reason) => emit('notice', translate(invalidDropMessages[reason]), 'warning')"
    >
      <template #read-state>
        <MarRegionStatus
          v-if="showReadState"
          class="watch-status"
          :placement="rootReady ? 'top' : 'center'"
        >
          <MarButton
            v-if="showRetry"
            v-tooltip="
              !readBusy && fileTree.refreshError.value
                ? errorMessage(fileTree.refreshError.value.cause)
                : ''
            "
            :aria-description="
              !readBusy && fileTree.refreshError.value
                ? errorMessage(fileTree.refreshError.value.cause)
                : undefined
            "
            class="files-read-retry mar-region-retry-action"
            :class="{ failed: !readBusy }"
            link
            :aria-disabled="readBusy"
            :aria-busy="readBusy || undefined"
            :aria-label="readBusy ? translate('generated.workspaceInspector.loading') : undefined"
            @click="retryRead"
          >
            <span v-if="readBusy" class="mar-inline-loading">
              <MarIcon name="loading-action" />{{
                translate('generated.workspaceInspector.loading')
              }}
            </span>
            <template v-else>{{ translate('common.loadFailedRetry') }}</template>
          </MarButton>
          <p v-else class="mar-region-status" role="status">
            <MarIcon name="loading-action" />{{ translate('generated.workspaceInspector.loading') }}
          </p>
        </MarRegionStatus>
      </template>
    </WorkspaceFileTree>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="uploadDialogOpen"
      v-model="uploadDialogOpen"
      class="upload-confirm-dialog"
      :title="translate('generated.workspaceInspector.confirmFileUpload')"
      append-to-body
      width="560px"
    >
      <p class="upload-dialog-target">
        {{ translate('generated.workspaceInspector.targetDirectory') }}:
        <code>{{ pendingUploadDirectory }}</code>
      </p>
      <ul class="upload-dialog-list">
        <li v-for="entry in pendingUploads" :key="entry.id">
          <span
            ><strong>{{ entry.file.name }}</strong
            ><small>{{ fileSizeLabel(entry.file.size) }}</small></span
          >
          <MarSelect
            v-if="entry.status === 'EXISTS_FILE'"
            v-model="entry.overwrite"
            :aria-label="translate('generated.workspaceInspector.existingFileHandling')"
          >
            <MarOption :value="false" :label="translate('generated.workspaceInspector.skip')" />
            <MarOption :value="true" :label="translate('generated.workspaceInspector.overwrite')" />
          </MarSelect>
          <small v-else-if="entry.status === 'READY'">{{
            translate('generated.workspaceInspector.newFile2')
          }}</small>
          <small v-else
            >{{ translate('generated.workspaceInspector.cannotUpload') }}:
            {{
              entry.status === 'EXISTS_DIRECTORY'
                ? translate('generated.workspaceInspector.aDirectoryHasTheSameName')
                : translate('generated.workspaceInspector.invalidNameOrDuplicateInBatch')
            }}</small
          >
        </li>
      </ul>
      <template #footer>
        <MarButton @click="uploadDialogOpen = false">{{
          translate('generated.workspaceInspector.cancel4')
        }}</MarButton>
        <MarButton type="primary" @click="confirmUploads">{{
          translate('generated.workspaceInspector.startUpload')
        }}</MarButton>
      </template>
    </MarDialog>
  </section>
</template>

<style scoped>
.watch-status {
  padding-inline: 8px;
}

.watch-status [role='status'] {
  cursor: default;
}

.file-explorer {
  display: flex;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
}

.explorer-toolbar {
  display: flex;
  justify-content: flex-start;
  gap: 0.25rem;
  align-items: center;
  border-bottom: 1px solid var(--mar-workbench-divider);
  padding-block: 6px;
  padding-inline: var(--mar-inspector-content-inset);
}

.file-display-filter {
  min-width: 0;
  flex: 1 1 auto;
}

.workspace-upload-input {
  display: none;
}

.upload-dialog-target {
  margin-bottom: 0.65rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
}

.upload-dialog-list {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
}

.upload-dialog-list li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 0.65rem;
  align-items: center;
  border-top: 1px solid var(--mar-border-subtle);
  padding: 0.5rem 0;
}

.upload-dialog-list span,
.upload-dialog-list small {
  min-width: 0;
}

.upload-dialog-list strong,
.upload-dialog-list span > small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.upload-dialog-list span > small,
.upload-dialog-list > small {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
</style>
