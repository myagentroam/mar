<script setup lang="ts">
import { readContextMenuTrigger, useRowContextMenu } from '../overlays/row-context-menu.js';
import './inspector-row.css';
import { MarDropdown, MarDropdownMenu, MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, watchEffect } from 'vue';
import {
  visibleWorkspaceFileTreeRows,
  workspaceFileTreeRowRepresentsPath,
  workspaceFileTreeWindow,
  type WorkspaceFileTreeNode,
  type WorkspaceFileTreeVisibleRow
} from '../../service/workspace-file-tree-service.js';
import type { FileTreeViewMode } from '../../service/file-tree-view-preference-service.js';
import { localePreferenceService, translate } from '../../service/locale-preference-service.js';
import FileTypeIcon from './FileTypeIcon.vue';
import { errorMessage } from '../../util/error-presentation.js';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { isHtmlFile } from '../../util/file-preview.js';

const props = defineProps<{
  readonly htmlAvailable?: boolean;
  readonly root: WorkspaceFileTreeNode;
  readonly rootPath?: string | undefined;
  readonly filter: string;
  readonly viewMode?: FileTreeViewMode;
  readonly selectedPath: string | undefined;
  readonly disabled: boolean;
  readonly mutationsEnabled: boolean;
  readonly localFileManagerEnabled?: boolean;
  readonly mobileViewport: boolean;
  readonly hideRows?: boolean;
}>();
const locale = localePreferenceService().locale;
const emit = defineEmits<{
  toggle: [node: WorkspaceFileTreeNode, followSingleChild?: true];
  open: [node: WorkspaceFileTreeNode];
  openExternal: [node: WorkspaceFileTreeNode];
  action: [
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
  ];
  move: [source: WorkspaceFileTreeNode, directory: WorkspaceFileTreeNode];
  loadMore: [node: WorkspaceFileTreeNode];
  select: [node: WorkspaceFileTreeNode];
  dropFiles: [directory: string, files: readonly File[]];
  invalidDrop: [reason: 'target-changed' | 'invalid-move-target' | 'unsupported-directory-upload'];
}>();
const container = ref<HTMLElement>();
const readState = ref<HTMLElement>();
const focusedPath = ref('.');
const dropTarget = ref<{
  rowPath?: string;
  segmentPath?: string;
  kind: 'root-upload' | 'directory-upload' | 'directory-move';
}>();
const movingNode = ref<WorkspaceFileTreeNode>();
let expandingSelection: WorkspaceFileTreeNode | undefined;
let pressedSegment: WorkspaceFileTreeNode | undefined;
let dragPoint: { x: number; y: number } | undefined;
let refreshedDrop: { path: string; x: number; y: number } | undefined;
const contextMenus = useRowContextMenu();
const actionNodePath = ref<string>();
const menuTargetPath = ref<string>();
const hoveredActionNodePath = ref<string>();
const focusedActionNodePath = ref<string>();
const touchQuery =
  typeof window === 'undefined' ? undefined : window.matchMedia?.('(any-pointer: coarse)');
const touchInput = ref(touchQuery?.matches ?? false);
function updateTouchInput(): void {
  touchInput.value = touchQuery?.matches ?? false;
}
const hoveredDropDirectory = computed(() =>
  dropTarget.value?.kind === 'directory-move' || dropTarget.value?.kind === 'directory-upload'
    ? (dropTarget.value.segmentPath ?? dropTarget.value.rowPath)
    : undefined
);
const rows = computed(() =>
  visibleWorkspaceFileTreeRows(
    props.root,
    props.filter,
    props.viewMode,
    // Hover expansion may add rows, but must not change the destination under the pointer.
    props.viewMode === 'compact' && hoveredDropDirectory.value !== undefined
      ? dropTarget.value?.rowPath
      : undefined
  )
);
const scrollTop = ref(0);
const scrollLeft = ref(0);
const viewportHeight = ref(0);
const rowHeight = ref(24);
const DIRECTORY_HOVER_EXPANSION_DELAY_MS = 500;
let directoryHoverExpansionTimer: ReturnType<typeof setTimeout> | undefined;
let directoryHoverExpansionPath: string | undefined;
const windowedRows = computed(() => {
  const window = workspaceFileTreeWindow(
    rows.value.length,
    scrollTop.value,
    viewportHeight.value,
    rowHeight.value,
    8
  );
  return { ...window, rows: rows.value.slice(window.start, window.end) };
});
watchEffect(() => {
  if (props.disabled || props.hideRows || props.filter.trim() !== '' || viewportHeight.value <= 0)
    return;
  const start = Math.floor(scrollTop.value / rowHeight.value);
  const end = Math.ceil((scrollTop.value + viewportHeight.value) / rowHeight.value);
  const boundary = rows.value
    .slice(start, end)
    .find(
      (row) =>
        row.loadMore &&
        row.node.expanded &&
        !row.node.loading &&
        row.node.failedAppend === undefined
    );
  if (boundary) emit('loadMore', boundary.node);
});
const hasFilteredResult = computed(
  () => props.filter.trim().length === 0 || rows.value.some((row) => row.node.path !== '.')
);

function openFile(node: WorkspaceFileTreeNode, event?: MouseEvent): void {
  focusedPath.value = node.path;
  if (event?.ctrlKey || event?.metaKey) emit('openExternal', node);
  else emit('open', node);
}

function toggleFromControl(node: WorkspaceFileTreeNode, followSelection = false): void {
  const compactExpansion = props.viewMode === 'compact' && !node.expanded;
  expandingSelection = compactExpansion && followSelection ? node : undefined;
  emit('toggle', node, compactExpansion ? true : undefined);
}

function segmentAt(row: WorkspaceFileTreeVisibleRow, target: EventTarget | null) {
  if (!row.segments || !(target instanceof Element)) return;
  const path = target.closest('[data-segment-path]')?.getAttribute('data-segment-path');
  return row.segments.find((segment) => segment.path === path);
}

function activeSegment(row: WorkspaceFileTreeVisibleRow): WorkspaceFileTreeNode {
  return (
    row.segments?.find(({ path }) => path === focusedPath.value) ??
    row.segments?.find(({ path }) => path === props.selectedPath) ??
    row.node
  );
}

function menuSegment(row: WorkspaceFileTreeVisibleRow): WorkspaceFileTreeNode | undefined {
  if (actionNodePath.value !== row.node.path) return activeSegment(row);
  return (
    row.segments?.find(({ path }) => path === menuTargetPath.value) ??
    (row.node.path === menuTargetPath.value ? row.node : undefined)
  );
}

function selectDirectory(node: WorkspaceFileTreeNode): void {
  focusedPath.value = node.path;
  revealName(node.path);
  emit('select', node);
}

function clickRow(event: MouseEvent, row: WorkspaceFileTreeVisibleRow): void {
  const { node } = row;
  if (node.kind !== 'DIRECTORY') return openFile(node, event);
  // Only the last folder owns the row's expansion, even when an ancestor is selected.
  if (event.target instanceof Element && event.target.closest('.tree-chevron')) {
    focusedPath.value = activeSegment(row).path;
    return toggleFromControl(node);
  }
  const target = segmentAt(row, event.target) ?? node;
  selectDirectory(target);
  if (target.path === node.path) toggleFromControl(node, true);
}

function openRowMenu(event: MouseEvent | KeyboardEvent, row: WorkspaceFileTreeVisibleRow): void {
  if (props.disabled) return;
  // A browser-generated touch contextmenu uses the same point and path as a right-click.
  const source = readContextMenuTrigger(event);
  if (!source) return;
  const segment =
    (event instanceof MouseEvent ? segmentAt(row, event.target) : undefined) ?? activeSegment(row);
  if (event instanceof KeyboardEvent) event.preventDefault();
  else if (!isSupportContextMenu() || !preventNativeContextMenu(event)) return;
  if (actionNodePath.value !== undefined && actionNodePath.value !== row.node.path)
    contextMenus.close(actionNodePath.value);
  // The compact path segment is a command target, not a change to the current tree selection.
  menuTargetPath.value = segment.path;
  void contextMenus.openAt(row.node.path, source);
}

function onKeydown(event: KeyboardEvent, row: WorkspaceFileTreeVisibleRow): void {
  const nodes = rows.value.filter((candidate) => !candidate.loadMore);
  const index = nodes.findIndex((candidate) => candidate.node.path === row.node.path);
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const offset = event.key === 'ArrowDown' ? 1 : -1;
    const target = nodes[Math.max(0, Math.min(nodes.length - 1, index + offset))];
    if (target !== undefined) focus(target.node.path);
    return;
  }
  const segment = activeSegment(row);
  if (row.segments && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    const offset = event.key === 'ArrowLeft' ? -1 : 1;
    const adjacent = row.segments[row.segments.indexOf(segment) + offset];
    if (adjacent) {
      event.preventDefault();
      selectDirectory(adjacent);
      return;
    }
  }
  if (event.key === 'ArrowRight' && row.node.kind === 'DIRECTORY' && !row.node.expanded) {
    event.preventDefault();
    toggleFromControl(row.node);
  } else if (event.key === 'ArrowLeft' && row.node.kind === 'DIRECTORY' && row.node.expanded) {
    event.preventDefault();
    toggleFromControl(row.node);
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    if (row.node.kind !== 'DIRECTORY') openFile(row.node);
    else if (event.key === ' ') selectDirectory(segment);
    else toggleFromControl(row.node);
  }
}

function focus(path: string): void {
  focusedPath.value = path;
  revealRow(path);
  void nextTick(() => {
    rowElement(path)?.focus({ preventScroll: true });
    revealName(path);
  });
}

function rowElement(path: string): HTMLButtonElement | undefined {
  const escaped = CSS.escape(path);
  return (
    container.value?.querySelector<HTMLButtonElement>(`[data-file-path="${escaped}"]`) ?? undefined
  );
}

async function reveal(path: string, needed: () => boolean = () => true): Promise<void> {
  if (!needed()) return;
  revealRow(path);
  await nextTick();
  if (needed()) revealName(path);
}

function revealName(path: string): void {
  const scroller = container.value;
  if (!scroller || scroller.scrollWidth <= scroller.clientWidth) return;
  const labelElement =
    scroller.querySelector(`[data-segment-path="${CSS.escape(path)}"]`) ??
    rowElement(path)?.querySelector('.tree-name');
  if (!labelElement) return;
  const label = labelElement.getBoundingClientRect();
  const left = scroller.getBoundingClientRect().left + scroller.clientLeft;
  const right = left + scroller.clientWidth;
  // Keep reveal on the tree's own inline axis, without scrolling the surrounding pane.
  if (label.left < left || label.width > right - left) scroller.scrollLeft += label.left - left;
  else if (label.right > right) scroller.scrollLeft += label.right - right;
  scrollLeft.value = Math.max(0, scroller.scrollLeft);
}

function revealRow(path: string): void {
  const index = rows.value.findIndex((row) => workspaceFileTreeRowRepresentsPath(row, path));
  const element = container.value;
  if (index < 0 || element === undefined || props.hideRows) return;
  const top = rowsStart(element) + index * rowHeight.value;
  const bottom = top + rowHeight.value;
  if (top < element.scrollTop) element.scrollTop = top;
  else if (bottom > element.scrollTop + element.clientHeight)
    element.scrollTop = bottom - element.clientHeight;
  updateViewport();
}

function rowStartPath(row: WorkspaceFileTreeVisibleRow): string {
  return row.compactedFrom ?? row.node.path;
}

function rowsStart(element: HTMLElement): number {
  return (
    Number.parseFloat(getComputedStyle(element).paddingTop) + (readState.value?.offsetHeight ?? 0)
  );
}

function updateViewport(): void {
  const element = container.value;
  if (element === undefined) return;
  // Virtual rows, reveal and paging use coordinates relative to the start of the tree rows.
  const offset = element.scrollTop - rowsStart(element);
  scrollTop.value = Math.max(0, offset);
  viewportHeight.value = Math.max(0, element.clientHeight + Math.min(0, offset));
  scrollLeft.value = Math.max(0, element.scrollLeft);
  const configuredRowHeight = Number.parseFloat(
    getComputedStyle(element).getPropertyValue('--file-tree-row-size')
  );
  if (Number.isFinite(configuredRowHeight) && configuredRowHeight > 0)
    rowHeight.value = configuredRowHeight;
}

let resizeObserver: ResizeObserver | undefined;
let unregisterMenuShortcut: (() => void) | undefined;
onMounted(() => {
  touchQuery?.addEventListener('change', updateTouchInput);
  // ResizeObserver supplies the initial viewport after layout. Only an explicit
  // reveal needs the full window synchronously during workspace restoration.
  if (props.selectedPath !== undefined) {
    updateViewport();
    void reveal(props.selectedPath);
  }
  resizeObserver = new ResizeObserver(updateViewport);
  if (container.value !== undefined) resizeObserver.observe(container.value);
  if (readState.value !== undefined) resizeObserver.observe(readState.value);
  unregisterMenuShortcut = consoleKeyboardShortcutService.register({
    command: 'workspaceFileTree.dismissMenu',
    scope: 'overlay',
    priority: 100,
    modalOwner: () => container.value,
    keys: [{ key: 'Escape' }],
    when: (event) => {
      const path = actionNodePath.value;
      return (
        path !== undefined &&
        event.target instanceof Node &&
        rowElement(path)?.closest('.file-tree-row-shell')?.contains(event.target) === true
      );
    },
    execute: () => {
      const path = actionNodePath.value;
      if (path === undefined) return 'IGNORED';
      // Page capture runs first; let the dropdown restore the row or button that opened it.
      contextMenus.close(path);
      return 'HANDLED';
    }
  });
});
onBeforeUnmount(() => {
  touchQuery?.removeEventListener('change', updateTouchInput);
  resizeObserver?.disconnect();
  unregisterMenuShortcut?.();
  cancelDirectoryHoverExpansion();
});
watch(
  () => rows.value.length,
  () => void nextTick(updateViewport)
);
watch(
  () => props.viewMode,
  () => void reveal(props.selectedPath ?? focusedPath.value),
  { flush: 'post' }
);
watch(
  () => props.root,
  () => {
    if (props.viewMode !== 'compact') return;
    const path = dropTarget.value?.kind === 'root-upload' ? '.' : hoveredDropDirectory.value;
    if (path !== undefined && dragPoint !== undefined && refreshedDrop === undefined) {
      // Browsers repeat dragover even when the pointer hasn't moved. A refreshed row
      // must not silently replace the directory last highlighted by this gesture.
      refreshedDrop = { path, ...dragPoint };
      cancelDirectoryHoverExpansion();
    }
  },
  { flush: 'sync' }
);
watch(rows, async (nextRows, previousRows) => {
  // Follow only a name click through its own expansion, never a refresh or drag hover.
  let followedPath: string | undefined;
  const start = expandingSelection;
  if (start && !start.loading) {
    expandingSelection = undefined;
    if (start.expanded && props.selectedPath === start.path && focusedPath.value === start.path) {
      const merged = nextRows.find((row) => row.segments?.includes(start));
      const opened = merged?.segments?.findLast((segment) => segment.expanded);
      if (opened && opened !== start) {
        followedPath = opened.path;
        selectDirectory(opened);
      }
    }
  }
  const active = document.activeElement;
  if (!active || !container.value?.contains(active)) return;
  const rowControl = active
    .closest('.file-tree-row-shell')
    ?.querySelector<HTMLButtonElement>('[data-file-path]');
  const rowPath = rowControl?.dataset.filePath;
  const before = previousRows.find((row) => !row.loadMore && row.node.path === rowPath);
  if (before === undefined) return;
  const originalPath = followedPath ?? activeSegment(before).path;
  const after = nextRows.find((row) => workspaceFileTreeRowRepresentsPath(row, originalPath));
  if (after && rowStartPath(before) === rowStartPath(after) && after.node.path === rowPath) return;
  const path = after === undefined ? '.' : originalPath;
  // A reused row can represent another folder and its old menu may unmount.
  // Restore either kind of focus by the original real path, not the reused DOM key.
  await nextTick();
  const stillOwnsFocus = () =>
    document.activeElement === active ||
    (!active.isConnected &&
      (document.activeElement === rowControl || document.activeElement === document.body));
  if (!stillOwnsFocus() || props.disabled || props.hideRows) return;
  focusedPath.value = path;
  focusedActionNodePath.value = after?.node.path ?? '.';
  revealRow(path);
  await nextTick();
  if (stillOwnsFocus()) {
    rowElement(after?.node.path ?? '.')?.focus({ preventScroll: true });
    revealName(path);
  }
});

function drop(event: DragEvent, node?: WorkspaceFileTreeNode): void {
  cancelDirectoryHoverExpansion();
  const source = movingNode.value;
  const markedDirectory = hoveredDropDirectory.value;
  const destination =
    node?.kind === 'DIRECTORY' ? node.path : source === undefined ? '.' : undefined;
  // Compact rows can regroup between hover and drop; never redirect to the new row's path.
  const changedDirectory =
    props.viewMode === 'compact' &&
    (refreshedDrop !== undefined
      ? refreshedDrop.path !== destination
      : (markedDirectory !== undefined || (destination !== undefined && destination !== '.')) &&
        markedDirectory !== destination);
  dropTarget.value = undefined;
  movingNode.value = undefined;
  releasedDropPoint();
  if (!acceptsTreeDrop(event)) return;
  event.preventDefault();
  if (source !== undefined) {
    if (props.mobileViewport) return;
    if (node === undefined || !canDropIntoDirectory(source, node))
      emit('invalidDrop', 'invalid-move-target');
    else if (changedDirectory) emit('invalidDrop', 'target-changed');
    else emit('move', source, node);
    return;
  }
  const hasDirectory = [...(event.dataTransfer?.items ?? [])].some((item) => {
    const entry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory: boolean } | null }
    ).webkitGetAsEntry?.();
    return entry?.isDirectory === true;
  });
  if (hasDirectory) {
    emit('invalidDrop', 'unsupported-directory-upload');
    return;
  }
  const files = [...(event.dataTransfer?.files ?? [])];
  if (files.length === 0) return;
  if (changedDirectory) {
    emit('invalidDrop', 'target-changed');
    return;
  }
  const directory = node?.kind === 'DIRECTORY' ? node.path : '.';
  emit('dropFiles', directory, files);
}

function canDropIntoDirectory(
  source: WorkspaceFileTreeNode,
  target: WorkspaceFileTreeNode
): boolean {
  return (
    target.kind === 'DIRECTORY' &&
    target.path !== source.path &&
    !target.path.startsWith(`${source.path}/`)
  );
}

function isFileUploadDrag(event: DragEvent): boolean {
  const transfer = event.dataTransfer;
  return (
    transfer !== null &&
    (Array.from(transfer.types).includes('Files') ||
      [...transfer.items].some((item) => item.kind === 'file'))
  );
}

function cancelDirectoryHoverExpansion(path?: string): void {
  if (path !== undefined && directoryHoverExpansionPath !== path) return;
  if (directoryHoverExpansionTimer !== undefined) clearTimeout(directoryHoverExpansionTimer);
  directoryHoverExpansionTimer = undefined;
  directoryHoverExpansionPath = undefined;
}

function scheduleDirectoryHoverExpansion(node: WorkspaceFileTreeNode): void {
  if (directoryHoverExpansionPath === node.path) return;
  cancelDirectoryHoverExpansion();
  directoryHoverExpansionPath = node.path;
  directoryHoverExpansionTimer = setTimeout(() => {
    if (directoryHoverExpansionPath !== node.path) return;
    directoryHoverExpansionTimer = undefined;
    directoryHoverExpansionPath = undefined;
    if (node.kind === 'DIRECTORY' && !node.expanded) emit('toggle', node);
  }, DIRECTORY_HOVER_EXPANSION_DELAY_MS);
}

function acceptsTreeDrop(event: DragEvent): boolean {
  return (
    !props.hideRows && !(event.target instanceof Node && readState.value?.contains(event.target))
  );
}

function updateDropPoint(event: DragEvent): boolean {
  if (refreshedDrop && refreshedDrop.x === event.clientX && refreshedDrop.y === event.clientY)
    return false;
  refreshedDrop = undefined;
  dragPoint = { x: event.clientX, y: event.clientY };
  return true;
}

function releasedDropPoint(): void {
  refreshedDrop = undefined;
  dragPoint = undefined;
}

function enterRootDropTarget(event: DragEvent): void {
  if (!acceptsTreeDrop(event)) {
    cancelDirectoryHoverExpansion();
    dropTarget.value = undefined;
    return;
  }
  event.preventDefault();
  if (!updateDropPoint(event)) return;
  cancelDirectoryHoverExpansion();
  dropTarget.value =
    movingNode.value === undefined && isFileUploadDrag(event) ? { kind: 'root-upload' } : undefined;
}

function leaveRootDropTarget(event: DragEvent): void {
  if (event.relatedTarget instanceof Node && container.value?.contains(event.relatedTarget)) return;
  if (dropTarget.value?.rowPath !== undefined) return;
  if (event.relatedTarget instanceof Node) releasedDropPoint();
  dropTarget.value = undefined;
}

function enterDropTarget(event: DragEvent, row: WorkspaceFileTreeVisibleRow): void {
  if (!updateDropPoint(event)) return;
  const node = segmentAt(row, event.target) ?? row.node;
  const address = {
    rowPath: row.node.path,
    ...(row.segments === undefined ? {} : { segmentPath: node.path })
  };
  const source = movingNode.value;
  if (
    dropTarget.value?.rowPath === address.rowPath &&
    dropTarget.value.segmentPath === address.segmentPath
  )
    return;
  if (source !== undefined) {
    dropTarget.value = canDropIntoDirectory(source, node)
      ? { ...address, kind: 'directory-move' }
      : undefined;
  } else {
    dropTarget.value = isFileUploadDrag(event)
      ? {
          ...address,
          kind: node.kind === 'DIRECTORY' && node.path !== '.' ? 'directory-upload' : 'root-upload'
        }
      : undefined;
  }
  if (directoryHoverExpansionPath !== node.path) cancelDirectoryHoverExpansion();
  if (dropTarget.value !== undefined && node.kind === 'DIRECTORY' && !node.expanded) {
    if (source !== undefined) {
      cancelDirectoryHoverExpansion();
      emit('toggle', node);
    } else scheduleDirectoryHoverExpansion(node);
  } else cancelDirectoryHoverExpansion(node.path);
}

function leaveDropTarget(event: DragEvent, path: string): void {
  const currentTarget = event.currentTarget;
  const relatedTarget = event.relatedTarget;
  if (
    currentTarget instanceof HTMLElement &&
    relatedTarget instanceof Node &&
    currentTarget.contains(relatedTarget)
  )
    return;
  if (dropTarget.value?.rowPath === path) {
    cancelDirectoryHoverExpansion();
    dropTarget.value = undefined;
  }
  if (relatedTarget instanceof Node && !container.value?.contains(relatedTarget))
    releasedDropPoint();
}

function fileMoveEnabled(node: WorkspaceFileTreeNode): boolean {
  return props.mutationsEnabled && !props.mobileViewport && node.path !== '.';
}

function startMove(event: DragEvent, node: WorkspaceFileTreeNode): void {
  pressedSegment = undefined;
  if (!fileMoveEnabled(node)) {
    event.preventDefault();
    return;
  }
  cancelDirectoryHoverExpansion();
  releasedDropPoint();
  dropTarget.value = undefined;
  movingNode.value = node;
  event.dataTransfer?.setData('application/x-mar-workspace-path', node.path);
  if (event.dataTransfer !== null) event.dataTransfer.effectAllowed = 'move';
}

function endDrag(): void {
  pressedSegment = undefined;
  cancelDirectoryHoverExpansion();
  releasedDropPoint();
  movingNode.value = undefined;
  dropTarget.value = undefined;
}

function action(command: string, node: WorkspaceFileTreeNode | undefined): void {
  if (node === undefined) return;
  if (
    command === 'OPEN' ||
    command === 'OPEN_EXTERNAL' ||
    command === 'PREVIEW_HTML' ||
    command === 'CREATE_FILE' ||
    command === 'CREATE_DIRECTORY' ||
    command === 'DOWNLOAD' ||
    command === 'COPY_PATH' ||
    command === 'COPY_ABSOLUTE_PATH' ||
    command === 'REVEAL_LOCAL' ||
    command === 'RENAME' ||
    command === 'DELETE' ||
    command === 'UPLOAD'
  )
    emit('action', command, node);
}

function nodeActionsVisible(path: string): boolean {
  return (
    props.mobileViewport ||
    touchInput.value ||
    contextMenus.isPending(path) ||
    hoveredActionNodePath.value === path ||
    focusedActionNodePath.value === path ||
    actionNodePath.value === path
  );
}

function clearFocus(event: FocusEvent): void {
  const target = event.currentTarget;
  if (
    target instanceof HTMLElement &&
    event.relatedTarget instanceof Node &&
    target.contains(event.relatedTarget)
  )
    return;
  focusedActionNodePath.value = undefined;
}

function setActionMenuVisible(visible: boolean, path: string, fallbackPath?: string): void {
  if (visible) {
    actionNodePath.value = path;
    if (!contextMenus.isPending(path)) menuTargetPath.value = fallbackPath;
  } else if (actionNodePath.value === path) {
    actionNodePath.value = undefined;
    menuTargetPath.value = undefined;
  }
}

defineExpose({ reveal });
</script>

<template>
  <div
    ref="container"
    class="workspace-file-tree"
    :class="{ 'is-root-drop-target': !hideRows && dropTarget?.kind === 'root-upload' }"
    @dragenter="enterRootDropTarget"
    @dragleave="leaveRootDropTarget"
    @dragover="enterRootDropTarget"
    @drop="drop($event)"
    @scroll="updateViewport"
  >
    <div ref="readState" class="file-tree-read-state" :class="{ 'is-centered': hideRows }">
      <slot name="read-state" />
    </div>
    <div
      v-show="!hideRows"
      class="file-tree-virtual-space"
      :style="{
        height: `${windowedRows.totalHeight}px`,
        '--file-tree-scroll-left': `${scrollLeft}px`
      }"
      role="tree"
      :aria-label="translate('generated.workspaceFileTree.fileTree')"
    >
      <div
        class="file-tree-virtual-window"
        :style="{ transform: `translateY(${windowedRows.offset}px)` }"
      >
        <template
          v-for="row in windowedRows.rows"
          :key="`${rowStartPath(row)}:${row.loadMore ? 'more' : 'node'}`"
          v-memo="[
            row.node,
            row.node.name,
            rootPath,
            row.node.kind,
            row.node.expanded,
            row.node.loading,
            row.node.failedAppend,
            row.depth,
            row.loadMore,
            row.compactedFrom,
            workspaceFileTreeRowRepresentsPath(row, selectedPath) ? selectedPath : undefined,
            dropTarget?.rowPath === row.node.path ? dropTarget.kind : undefined,
            dropTarget?.rowPath === row.node.path ? dropTarget.segmentPath : undefined,
            workspaceFileTreeRowRepresentsPath(row, focusedPath) ? focusedPath : undefined,
            actionNodePath === row.node.path ? menuTargetPath : undefined,
            nodeActionsVisible(row.node.path),
            disabled,
            mutationsEnabled,
            mobileViewport,
            locale
          ]"
        >
          <div
            v-if="!row.loadMore"
            class="file-tree-row-shell"
            :class="{
              'mar-inspector-row': !disabled,
              selected: workspaceFileTreeRowRepresentsPath(row, selectedPath),
              'drop-target':
                row.segments === undefined &&
                dropTarget?.rowPath === row.node.path &&
                dropTarget.kind !== 'root-upload',
              'is-upload-drop-target':
                row.segments === undefined &&
                dropTarget?.rowPath === row.node.path &&
                dropTarget.kind === 'directory-upload'
            }"
            @dragenter.stop.prevent="enterDropTarget($event, row)"
            @dragleave.stop="leaveDropTarget($event, row.node.path)"
            @dragover.stop.prevent="enterDropTarget($event, row)"
            @drop.stop="drop($event, segmentAt(row, $event.target) ?? row.node)"
            @mouseenter="hoveredActionNodePath = row.node.path"
            @mouseleave="hoveredActionNodePath = undefined"
            @focusin="focusedActionNodePath = row.node.path"
            @focusout="clearFocus"
            @contextmenu="openRowMenu($event, row)"
            @keydown="openRowMenu($event, row)"
          >
            <button
              v-tooltip="
                row.node.path === '.' ? (rootPath ?? row.node.name) : activeSegment(row).path
              "
              :aria-label="
                row.node.path === '.' ? (rootPath ?? row.node.name) : activeSegment(row).path
              "
              class="file-tree-row mar-inspector-row-action"
              type="button"
              role="treeitem"
              :data-file-path="row.node.path"
              :aria-expanded="row.node.kind === 'DIRECTORY' ? row.node.expanded : undefined"
              :aria-selected="workspaceFileTreeRowRepresentsPath(row, selectedPath)"
              aria-haspopup="menu"
              :aria-level="row.depth + 1"
              :disabled="disabled"
              :tabindex="workspaceFileTreeRowRepresentsPath(row, focusedPath) ? 0 : -1"
              :style="{ '--tree-depth': row.depth }"
              :draggable="fileMoveEnabled(row.node)"
              @click="clickRow($event, row)"
              @keydown="onKeydown($event, row)"
              @pointerdown="pressedSegment = segmentAt(row, $event.target)"
              @pointerup="pressedSegment = undefined"
              @pointercancel="pressedSegment = undefined"
              @dragstart="
                startMove(
                  $event,
                  pressedSegment ?? segmentAt(row, $event.target) ?? activeSegment(row)
                )
              "
              @dragend="endDrag"
            >
              <MarIcon
                name="chevron-right"
                v-if="row.node.kind === 'DIRECTORY'"
                class="tree-chevron"
                :class="{ expanded: row.node.expanded }"
              />
              <span v-else class="tree-chevron"></span>
              <FileTypeIcon class="tree-kind" :name="row.node.name" :kind="row.node.kind" />
              <span class="tree-name">
                <template v-if="row.segments">
                  <template v-for="(segment, index) in row.segments" :key="segment.path">
                    <span v-if="index" class="tree-separator">/</span>
                    <span
                      class="tree-segment"
                      :data-segment-path="segment.path"
                      :class="{
                        'is-selected': selectedPath === segment.path,
                        'is-focused': focusedPath === segment.path,
                        'drop-target':
                          hoveredDropDirectory === segment.path &&
                          dropTarget?.rowPath === row.node.path,
                        'is-upload-drop-target':
                          hoveredDropDirectory === segment.path &&
                          dropTarget?.rowPath === row.node.path &&
                          dropTarget.kind === 'directory-upload'
                      }"
                      >{{ segment.name }}</span
                    >
                  </template>
                </template>
                <template v-else>{{ row.node.name }}</template>
              </span>
            </button>
            <!-- Menu visibility follows the rendered row; commands follow the active real path. -->
            <MarDropdown
              v-if="nodeActionsVisible(row.node.path)"
              :key="row.node.path"
              :ref="contextMenus.bind(row.node.path)"
              class="file-tree-context-menu"
              :disabled="disabled"
              trigger="click"
              placement="bottom-start"
              :offset="12"
              :persistent="false"
              @command="action($event, menuSegment(row))"
              @visible-change="setActionMenuVisible($event, row.node.path, activeSegment(row).path)"
            >
              <button
                class="file-tree-more mar-inspector-row-more mar-icon-action mar-icon-action--inline"
                type="button"
                v-tooltip="
                  translate('generated.workspaceFileTree.moreActionsFor', {
                    value0: (menuSegment(row) ?? activeSegment(row)).name
                  })
                "
                :aria-label="
                  translate('generated.workspaceFileTree.moreActionsFor', {
                    value0: (menuSegment(row) ?? activeSegment(row)).name
                  })
                "
                @click.stop
              >
                <MarIcon name="more" />
              </button>
              <template #dropdown>
                <MarDropdownMenu
                  :aria-label="
                    translate('generated.workspaceFileTree.moreActionsFor', {
                      value0: (menuSegment(row) ?? activeSegment(row)).name
                    })
                  "
                >
                  <MarDropdownItem v-if="row.node.kind === 'FILE'" command="OPEN"
                    ><MarIcon name="view" />{{
                      translate('generated.workspaceFileTree.open')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem v-if="row.node.kind === 'FILE'" command="OPEN_EXTERNAL"
                    ><MarIcon name="external-link" />{{
                      translate('generated.workspaceFileTree.openInNewWindow')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem
                    v-if="
                      htmlAvailable !== false &&
                      row.node.kind === 'FILE' &&
                      isHtmlFile(row.node.path)
                    "
                    command="PREVIEW_HTML"
                    ><MarIcon name="view" />{{ translate('htmlPreview.preview') }}</MarDropdownItem
                  >
                  <MarDropdownItem v-if="row.node.kind === 'FILE'" command="DOWNLOAD"
                    ><MarIcon name="download" />{{
                      translate('generated.workspaceFileTree.download')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem
                    v-if="mutationsEnabled && row.node.kind === 'DIRECTORY'"
                    command="CREATE_FILE"
                    ><MarIcon name="document-add" />{{
                      translate('generated.workspaceFileTree.newFile')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem
                    v-if="mutationsEnabled && row.node.kind === 'DIRECTORY'"
                    command="CREATE_DIRECTORY"
                    ><MarIcon name="folder-add" />{{
                      translate('generated.workspaceFileTree.newFolder')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem v-if="row.node.kind === 'DIRECTORY'" command="UPLOAD"
                    ><MarIcon name="upload" />{{
                      translate('generated.workspaceFileTree.uploadFiles')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem command="COPY_PATH" divided
                    ><MarIcon name="path-relative" />{{
                      translate('generated.workspaceFileTree.copyRelativePath')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem command="COPY_ABSOLUTE_PATH" :disabled="!rootPath"
                    ><MarIcon name="path-absolute" />{{
                      translate('generated.workspaceFileTree.copyAbsolutePath')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem v-if="localFileManagerEnabled" command="REVEAL_LOCAL"
                    ><MarIcon name="folder-open" />{{
                      translate('generated.workspaceFileTree.openInLocalFileManager')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem v-if="mutationsEnabled && row.node.path !== '.'" command="RENAME"
                    ><MarIcon name="edit" />{{
                      translate('generated.workspaceFileTree.rename')
                    }}</MarDropdownItem
                  >
                  <MarDropdownItem
                    v-if="mutationsEnabled && row.node.path !== '.'"
                    command="DELETE"
                    danger
                    divided
                    ><MarIcon name="delete" />{{
                      translate('generated.workspaceFileTree.delete')
                    }}</MarDropdownItem
                  >
                </MarDropdownMenu>
              </template>
            </MarDropdown>
            <span v-else class="file-tree-more mar-inspector-row-more" aria-hidden="true"></span>
          </div>
          <div v-else class="file-tree-load-more" :style="{ '--tree-depth': row.depth }">
            <MarButton
              v-if="row.node.failedAppend !== undefined"
              class="mar-text-action"
              link
              v-tooltip="!row.node.loading ? errorMessage(row.node.failure) : ''"
              :aria-description="!row.node.loading ? errorMessage(row.node.failure) : undefined"
              :aria-disabled="row.node.loading || disabled"
              :aria-busy="row.node.loading || undefined"
              @click="!row.node.loading && !disabled && emit('loadMore', row.node)"
            >
              <template v-if="row.node.loading"
                ><MarIcon name="loading-action" />
                {{ translate('generated.workspaceInspector.loading') }}</template
              >
              <template v-else>{{ translate('common.loadFailedRetry') }}</template>
            </MarButton>
            <span v-else-if="row.node.loading" role="status"
              ><MarIcon name="loading-action" />
              {{ translate('generated.workspaceInspector.loading') }}</span
            >
          </div>
        </template>
      </div>
    </div>
    <p v-if="!hideRows && !hasFilteredResult" class="file-tree-empty">
      {{ translate('workspaceDisplayFilter.empty') }}
    </p>
  </div>
</template>

<style scoped>
.workspace-file-tree {
  --file-tree-row-size: var(--mar-compact-row-size);
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
  min-width: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding-block: 4px 8px;
  padding-inline: var(--mar-inspector-content-inset);
  outline: none;
}

.file-tree-read-state {
  display: flex;
  flex: none;
  flex-direction: column;
}

.file-tree-read-state.is-centered {
  flex: 1 1 auto;
  min-height: 0;
}

.workspace-file-tree.is-root-drop-target {
  outline: var(--mar-drop-import-width) dashed var(--mar-drop-indicator);
  outline-offset: calc(-1px - var(--mar-drop-import-width));
  background: var(--mar-fill-soft);
}

.file-tree-virtual-space,
.file-tree-virtual-window {
  position: relative;
  flex: none;
  width: 100%;
  min-width: 0;
}

.file-tree-virtual-window {
  position: absolute;
  inset: 0 auto auto 0;
  width: max-content;
  min-width: 100%;
}

.file-tree-virtual-space {
  /* Keep an already panned viewport stable when the widest row leaves the virtual window. */
  min-width: calc(100% + var(--file-tree-scroll-left));
}

.file-tree-empty {
  margin: 0;
  color: var(--mar-text-secondary);
  padding: 0.45rem 0.65rem;
  font-size: var(--mar-font-size-meta);
  text-align: center;
}

@media (min-width: 768px) {
  .workspace-file-tree {
    --file-tree-row-size: 24px;
  }
}

.file-tree-row,
.file-tree-load-more {
  display: grid;
  width: 100%;
  min-width: 0;
  min-height: var(--file-tree-row-size);
  height: var(--file-tree-row-size);
  box-sizing: border-box;
  border: 0;
  background: transparent;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  line-height: 1.25;
  text-align: left;
  white-space: nowrap;
}

.file-tree-row {
  min-height: calc(var(--file-tree-row-size) - 2px);
  height: calc(var(--file-tree-row-size) - 2px);
  grid-template-columns: 0.8rem 18px max-content;
  gap: 0;
  width: auto;
  flex: 1;
  align-items: center;
  padding: 0 6px 0 calc(4px + var(--tree-depth) * 8px);
  cursor: pointer;
}

.file-tree-row-shell {
  position: relative;
  display: flex;
  width: 100%;
  min-width: 0;
  height: var(--file-tree-row-size);
  box-sizing: border-box;
  border-block: 1px solid transparent;
  border-radius: var(--mar-radius-selection);
  background-clip: padding-box;
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}

.file-tree-row-shell.selected {
  background-color: var(--mar-fill-selection);
}

.file-tree-row-shell.selected .file-tree-row {
  color: var(--mar-text-primary);
}

.file-tree-row-shell.drop-target,
.tree-segment.drop-target {
  background-color: var(--mar-fill-soft);
  outline: var(--mar-drop-indicator-width) solid var(--mar-drop-indicator);
  outline-offset: calc(-1 * var(--mar-drop-indicator-width));
}

.file-tree-row-shell.is-upload-drop-target,
.tree-segment.is-upload-drop-target {
  outline-style: dashed;
  outline-width: var(--mar-drop-import-width);
  outline-offset: calc(-1 * var(--mar-drop-import-width));
}

.file-tree-row:disabled {
  cursor: default;
}

.file-tree-context-menu {
  display: contents;
}

.tree-chevron,
.tree-kind {
  color: var(--mar-text-secondary);
}

.tree-chevron {
  font-size: 0.6rem;
}

.tree-kind {
  font-size: 0.875rem;
}

.tree-chevron.expanded {
  transform: rotate(90deg);
}

@media (prefers-reduced-motion: no-preference) {
  .tree-chevron {
    transition: transform 100ms ease;
  }
}

.tree-name {
  font-size: var(--mar-font-size-navigation);
  padding-right: 2px;
  color: var(--mar-text-primary);
  line-height: 1.5;
}

.tree-separator {
  margin-inline: 3px;
  color: var(--mar-text-secondary);
}

.tree-segment {
  border-radius: var(--mar-radius-marker);
}

.selected .tree-segment:not(.is-selected, .drop-target) {
  color: var(--mar-text-secondary);
}

/* Keep the action in the tab order after a pointer click, without a second visible trigger. */
@media (hover: hover) and (not (any-pointer: coarse)) {
  .file-tree-virtual-window:has(.file-tree-row-shell:hover)
    .file-tree-row-shell:not(:hover):has(:focus:is(:not(:focus-visible), [data-mar-pointer-return]))
    .file-tree-more[aria-expanded='false'] {
    opacity: 0;
  }
}

.file-tree-row:focus-visible:not(:where([data-mar-quiet-focus]))
  .tree-segment.is-focused:not(.drop-target) {
  outline: 1px solid currentColor;
  outline-offset: -1px;
}

.file-tree-load-more > button,
.file-tree-load-more > span {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 4px;
  min-width: 0;
  height: 100%;
  box-sizing: border-box;
  border: 0;
  background: transparent;
  font: inherit;
  margin: 0;
  padding: 0;
  text-align: left;
}

.file-tree-load-more {
  --mar-ui-action-icon-size: 1em;
  font-size: var(--mar-font-size-meta);
  padding: 0 6px 0 calc(4px + 0.8rem + 18px + var(--tree-depth) * 8px);
}

.file-tree-load-more > button {
  cursor: pointer;
}
@media (forced-colors: active) {
  .tree-segment.is-selected {
    text-decoration: underline;
  }
  .file-tree-row-shell.selected .file-tree-row:is(:not(:focus-visible), [data-mar-quiet-focus]) {
    outline: 1px solid CanvasText;
    outline-offset: -1px;
  }
}
</style>
