<script setup lang="ts">
// Renders the related-file hierarchy; the workspace page owns expansion state and file actions.
import type { useConversationFilePages } from '../../service/conversation-file-pages.js';
import type { ConversationFileProjection } from '@myagentroam/protocol';
import type { ConversationFileTreeNode } from '../../service/conversation-file-tree-service.js';
import { translate } from '../../service/locale-preference-service.js';
import { fileSizeLabel } from '../../util/file-presentation.js';
import ConversationDirectoryStatus from './ConversationDirectoryStatus.vue';
import ConversationBranch from './ConversationBranch.vue';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';

const props = withDefaults(
  defineProps<{
    nodes: readonly ConversationFileTreeNode[];
    refreshing?: boolean;
    depth?: number;
    path?: string;
    pages?: ReturnType<typeof useConversationFilePages> | undefined;
    directoryExpanded: (path: string) => boolean;
    directoryLabel: (path: string) => string;
    toggleDirectory: (path: string) => void;
    openFile: (file: ConversationFileProjection, external: boolean) => void;
    deleteBranch: (node: ConversationFileTreeNode) => void;
    deleteDisabled: boolean;
  }>(),
  { depth: 0, path: '' }
);

function deleteLabel(node: ConversationFileTreeNode): string {
  return node.kind === 'DIRECTORY'
    ? translate('conversations.folderDeleteNamed', { name: node.path })
    : translate('conversations.fileDeleteNamed', { name: node.file.displayName });
}
</script>

<template>
  <template v-for="node in nodes" :key="`${node.kind}:${node.path}`">
    <div class="file-row" :style="{ '--file-depth': depth }">
      <button
        v-if="node.kind === 'DIRECTORY'"
        v-tooltip="node.path"
        class="file-directory"
        type="button"
        :aria-expanded="directoryExpanded(node.path)"
        :aria-busy="pages?.page(node.path)?.loading"
        :aria-label="directoryLabel(node.path)"
        @click="toggleDirectory(node.path)"
      >
        <MarIcon name="chevron-right" class="file-directory-chevron" />
        <MarIcon v-if="pages?.page(node.path)?.loading" name="loading-action" class="tree-kind" />
        <FileTypeIcon v-else class="tree-kind" :name="node.name" :kind="node.kind" />
        <span class="file-name">{{ node.name }}</span>
      </button>
      <button
        v-else
        v-tooltip="node.file.relativePath"
        :aria-label="node.file.relativePath"
        class="file-open"
        type="button"
        @click="openFile(node.file, $event.ctrlKey || $event.metaKey)"
      >
        <FileTypeIcon class="tree-kind" :name="node.name" :kind="node.kind" />
        <span class="file-name">{{ node.file.displayName }}</span>
        <small>{{ fileSizeLabel(node.file.size) }}</small>
      </button>
      <button
        v-tooltip="deleteLabel(node)"
        class="file-delete mar-icon-action mar-icon-action--inline"
        type="button"
        :disabled="deleteDisabled || (node.kind === 'DIRECTORY' && !node.directoryRevision)"
        :aria-label="deleteLabel(node)"
        @click="deleteBranch(node)"
      >
        <MarIcon name="delete" />
      </button>
    </div>
    <ConversationBranch v-if="node.kind === 'DIRECTORY'" :open="directoryExpanded(node.path)">
      <ConversationFileTree
        v-bind="props"
        :path="node.path"
        :nodes="pages?.page(node.path)?.nodes ?? node.children"
        :depth="depth + 1"
      />
    </ConversationBranch>
  </template>
  <ConversationDirectoryStatus
    v-if="!path && !refreshing && !pages?.page(path)?.cursor"
    :loading="pages?.page(path)?.loading === true"
    :failed="!!pages?.page(path)?.error"
    @retry="pages?.load(path)"
  />
  <MarButton
    v-else-if="pages?.page(path)?.error || pages?.page(path)?.cursor"
    :disabled="!path && refreshing"
    link
    class="file-page"
    :style="{ '--file-depth': depth }"
    :loading="(!!path || !refreshing) && pages?.page(path)?.loading === true"
    @click="pages?.load(path, !!pages.page(path)?.cursor)"
  >
    {{ translate(pages?.page(path)?.error ? 'common.loadFailedRetry' : 'conversations.loadMore') }}
  </MarButton>
</template>

<style scoped>
.file-page {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  padding-inline-start: min(calc(var(--file-depth, 0) * 8px + 4px), 44px);
}

.file-directory,
.file-open {
  display: grid;
  width: 100%;
  min-width: 0;
  min-height: var(--file-row-height);
  align-items: center;
  gap: 0;
  border: 0;
  border-radius: var(--mar-radius-selection);
  background: transparent;
  color: var(--mar-text-primary);
  padding: 2px 4px;
  text-align: left;
  font-size: var(--mar-font-size-body);
  font-weight: 400;
  cursor: pointer;
}

.file-directory {
  grid-template-columns: var(--tree-columns);
}

.file-directory:focus-visible {
  outline-offset: -1px;
}

.file-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-directory-chevron {
  color: var(--mar-text-secondary);
  font-size: 12px;
  transition: transform var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse);
}

.file-directory[aria-expanded='true'] .file-directory-chevron {
  transform: rotate(90deg);
}

.tree-kind {
  font-size: var(--tree-icon-size);
}
.file-open .tree-kind {
  grid-column: 2;
}

.file-row {
  --file-row-height: 26px;
  --tree-icon-size: 0.875rem;
  --tree-columns: 12px max(18px, calc(var(--tree-icon-size) + 2px)) minmax(0, 1fr);
  padding-inline-start: min(calc(var(--file-depth) * 8px), 40px);
  display: grid;
  box-sizing: border-box;
  grid-template-columns: minmax(0, 1fr) 30px;
  align-items: center;
  border-radius: var(--mar-radius-selection);
}

.file-row:hover,
.file-row:has(> .file-directory:focus-visible:not(:where([data-mar-quiet-focus]))) {
  background: var(--mar-fill-row-hover);
}

.file-open {
  grid-template-columns: var(--tree-columns) auto;
}

.file-open:focus-visible {
  outline-offset: -2px;
}

.file-open small {
  margin-inline-start: 5px;
  justify-self: end;
  color: var(--mar-text-secondary);
  line-height: 1.35;
  text-align: right;
}

.file-delete {
  --mar-ui-action-icon-size: 14px;
  display: inline-grid;
  width: var(--file-row-height);
  height: var(--file-row-height);
  place-items: center;
  border: 0;
  border-radius: var(--mar-radius-control);
  background: transparent;
  cursor: pointer;
}

.file-delete:hover:not(:disabled) {
  color: var(--mar-color-danger-text);
}

.file-delete:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

@media (max-width: 767px), (pointer: coarse) {
  .file-row {
    --file-row-height: 28px;
  }
}

@media (max-width: 767px) {
  .file-directory > .file-name {
    white-space: normal;
    overflow-wrap: anywhere;
  }
}

@media (prefers-reduced-motion: reduce) {
  .file-directory-chevron {
    transition: none;
  }
}
</style>
