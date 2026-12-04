<script setup lang="ts">
// Owns Diff-body selection and preview commands; CodeDiffView owns rendered rows.
// WorkspacePreviewContextMenu renders commands; Composer retains draft ownership.
import {
  diffNavigationKeys,
  fileKeys,
  shortcutTooltip
} from '../../service/console-shortcut-keys.js';
import './file-tooltip-trigger.css';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import './file-preview.css';
import type { ComposerQuoteTarget } from '../../model/composer-quote.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';

import { MarIcon } from '@myagentroam/mar-ui/icons';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';

import CodeDiffView from '@myagentroam/code-editor/diff';
import { projectCodeDiff } from '@myagentroam/code-editor/diff-model';
import { inlineTextSearch } from '@myagentroam/code-editor/text-search';
import type { FileNavigationRequest } from '@myagentroam/code-editor/navigation';
import { translate } from '../../service/locale-preference-service.js';
import InlineFindBar from './InlineFindBar.vue';
import WorkspaceFilePageFrame from './WorkspaceFilePageFrame.vue';
import FilePreviewState from './FilePreviewState.vue';
import WorkspacePreviewContextMenu from './WorkspacePreviewContextMenu.vue';
import WorkspacePreviewQuoteButton from './WorkspacePreviewQuoteButton.vue';

const props = withDefaults(
  defineProps<{
    readonly path: string;
    readonly quoteTarget?: ComposerQuoteTarget | undefined;
    readonly revision?: string | undefined;
    readonly diff: unknown;
    readonly paths: readonly string[];
    readonly loading: boolean;
    readonly loadFailed?: boolean;
    readonly loadErrorMessage?: string | undefined;
    readonly source?: 'WORKING_TREE' | 'HISTORY' | 'TOOL_CHANGE';
    readonly previewEnabled: boolean;
    readonly active?: boolean;
    readonly focusOnMount?: boolean;
    readonly embedded?: boolean;
    readonly codeNavigationEnabled?: boolean;
  }>(),
  { active: true }
);

const emit = defineEmits<{
  close: [];
  quoted: [];
  download: [];
  moveFile: [direction: -1 | 1];
  preview: [];
  edit: [];
  navigateSymbol: [symbol: string];
  navigateFile: [request: FileNavigationRequest];
  retry: [];
}>();

// The workbench owns file state, shortcuts and composer actions; the package owns the diff body.
const activeDiffIndex = ref(-1);
const diffView = ref<InstanceType<typeof CodeDiffView>>();
const findBar = ref<InstanceType<typeof InlineFindBar>>();
const findOpen = ref(false);
const findQuery = ref('');
const activeFindIndex = ref(0);
const diffRoot = ref<{ readonly root: HTMLElement | undefined }>();
let unregisterFindShortcut: (() => void) | undefined;
let unregisterContextMenuShortcut: (() => void) | undefined;
const contextMenu = ref<{
  openAt(
    anchor: { readonly clientX: number; readonly clientY: number } | HTMLElement,
    origin: HTMLElement
  ): Promise<void>;
  close(): void;
}>();
const quoteAction = ref<() => void>();
const copiedSelection = ref('');
const contextMenuOpen = ref(false);
const quoteBubbleVisible = ref(false);
const quoteBubbleAnchor = shallowRef<DOMRect>();
let dismissedSelection: Range | undefined;
let selectionPointer: number | undefined;
let interactionEpoch = 0;
let selectionIntentVersion = 0;
let menuSelection: DiffMenuSelection | undefined;
let disposed = false;
const value = computed(() =>
  typeof props.diff === 'object' && props.diff !== null
    ? (props.diff as {
        readonly binary?: unknown;
        readonly text?: unknown;
        readonly summary?: unknown;
        readonly afterText?: unknown;
        readonly afterTruncated?: unknown;
      })
    : undefined
);
const projectedDiff = computed(() => {
  const { text, summary, afterText, afterTruncated } = value.value ?? {};
  return projectCodeDiff({
    text: typeof text === 'string' ? text : typeof summary === 'string' ? summary : '',
    ...(typeof afterText === 'string' ? { afterText } : {}),
    afterTruncated: afterTruncated === true
  });
});
const model = computed(() =>
  props.loading || props.loadFailed || value.value?.binary === true
    ? undefined
    : projectedDiff.value
);
const changeCount = computed(() => projectedDiff.value.changeCount);
const searchableLines = computed(() => {
  const diff = model.value;
  if (!diff) return [];
  if (diff.hasFullText) return diff.workingTreeRows.map(({ text }) => text);
  return diff.hasUnifiedText ? diff.unifiedLines.map(({ text }) => text) : [];
});
const findResult = computed(() => inlineTextSearch(searchableLines.value, findQuery.value));
const activeFindNumber = computed(() =>
  findResult.value.total === 0 ? 0 : activeFindIndex.value + 1
);
const findAvailable = computed(() => searchableLines.value.length > 0);
const activeDiffNumber = computed(() =>
  activeDiffIndex.value < 0 ? 0 : activeDiffIndex.value + 1
);
const currentFileNumber = computed(() => props.paths.findIndex((path) => path === props.path) + 1);

interface SelectedDiffLine {
  readonly text: string;
  readonly oldLine?: number | undefined;
  readonly newLine?: number | undefined;
}

interface DiffSelectionSnapshot {
  readonly epoch: number;
  readonly rows: readonly SelectedDiffLine[];
  readonly text: string;
  readonly range: Range | undefined;
}

interface DiffMenuSelection {
  readonly epoch: number;
  readonly intentVersion: number;
  readonly range: Range;
}

function diffTextSurfaceReady(): boolean {
  const current = model.value;
  return (
    !disposed &&
    props.active !== false &&
    !props.loading &&
    !props.loadFailed &&
    current !== undefined &&
    (current.hasFullText || current.hasUnifiedText)
  );
}

function clipboardWriteAvailable(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';
}

function diffTextPane(root = diffRoot.value?.root): HTMLElement | undefined {
  return root?.querySelector<HTMLElement>('.unified-diff-pane, .unified-history-diff') ?? undefined;
}

function diffContextTarget(target: EventTarget | null): HTMLElement | undefined {
  const root = diffRoot.value?.root;
  if (target === root) return root;
  if (!(target instanceof Element)) return undefined;
  if (target.closest('a,button,input,textarea,select,[role="button"],.diff-minimap'))
    return undefined;
  const pane = target.closest<HTMLElement>('.unified-diff-pane, .unified-history-diff');
  return pane && root?.contains(pane) ? pane : undefined;
}

function currentDiffRange(): Range | undefined {
  const pane = diffTextPane();
  const selection = pane?.ownerDocument.getSelection();
  if (!pane || !selection || selection.isCollapsed || selection.rangeCount !== 1) return undefined;
  const range = selection.getRangeAt(0);
  return pane.contains(range.startContainer) && pane.contains(range.endContainer)
    ? range.cloneRange()
    : undefined;
}

function currentQuoteRange(): Range | undefined {
  const range = currentDiffRange();
  const pane = diffTextPane();
  if (!range || !pane) return undefined;
  for (const control of pane.querySelectorAll('a,button,input,textarea,select,[role="button"]'))
    if (range.intersectsNode(control)) return undefined;
  return range;
}

function captureDiffSelection(): DiffSelectionSnapshot | undefined {
  if (!diffTextSurfaceReady()) return undefined;
  const rows = diffView.value?.selectedLines() ?? [];
  const text = rows.map(({ text }) => text).join('\n');
  if (rows.length === 0 || text.length === 0) return undefined;
  return { epoch: interactionEpoch, rows, text, range: currentDiffRange() };
}

function sameRange(left: Range | undefined, right: Range | undefined): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.startContainer === right.startContainer &&
    left.startOffset === right.startOffset &&
    left.endContainer === right.endContainer &&
    left.endOffset === right.endOffset
  );
}

function sameSelectedLines(
  left: readonly SelectedDiffLine[],
  right: readonly SelectedDiffLine[]
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (line, index) =>
        line.text === right[index]?.text &&
        line.oldLine === right[index]?.oldLine &&
        line.newLine === right[index]?.newLine
    )
  );
}

function selectionIsCurrent(selection: DiffSelectionSnapshot): boolean {
  if (
    !diffTextSurfaceReady() ||
    selection.epoch !== interactionEpoch ||
    !sameSelectedLines(selection.rows, diffView.value?.selectedLines() ?? [])
  )
    return false;
  return selection.range === undefined || sameRange(currentQuoteRange(), selection.range);
}

function quoteActionFor(
  selection: DiffSelectionSnapshot,
  requireCurrentSelection: boolean
): (() => void) | undefined {
  const receive = props.quoteTarget?.capture();
  if (!receive || !selection.text.trim()) return undefined;
  const oldLines = selection.rows.flatMap(({ oldLine }) =>
    oldLine === undefined ? [] : [oldLine]
  );
  const newLines = selection.rows.flatMap(({ newLine }) =>
    newLine === undefined ? [] : [newLine]
  );
  if (oldLines.length === 0 && newLines.length === 0) return undefined;
  const path = props.path;
  const quote = {
    type: 'quote' as const,
    source: 'diff' as const,
    path,
    label: `${path.split('/').at(-1)} · Diff`,
    origin: props.source ?? 'WORKING_TREE',
    ...(props.revision ? { revision: props.revision } : {}),
    side: (oldLines.length ? (newLines.length ? 'mixed' : 'old') : 'new') as
      'mixed' | 'old' | 'new',
    ...(newLines.length ? { startLine: newLines[0]!, endLine: newLines.at(-1)! } : {}),
    ...(oldLines.length ? { oldStartLine: oldLines[0]!, oldEndLine: oldLines.at(-1)! } : {}),
    text: selection.text
  };
  return () => {
    const current =
      selection.epoch === interactionEpoch &&
      diffTextSurfaceReady() &&
      (!requireCurrentSelection || selectionIsCurrent(selection));
    const added = current && receive(quote);
    quoteAction.value = undefined;
    hideQuoteBubble(true);
    if (added) emit('quoted');
  };
}

function prepareContextMenuActions(): DiffSelectionSnapshot | undefined {
  const selection = captureDiffSelection();
  copiedSelection.value = selection?.text ?? '';
  quoteAction.value = selection ? quoteActionFor(selection, false) : undefined;
  return selection;
}

function hideQuoteBubble(dismissCurrent = false): void {
  if (dismissCurrent) dismissedSelection = currentQuoteRange() ?? dismissedSelection;
  quoteBubbleVisible.value = false;
  quoteBubbleAnchor.value = undefined;
}

function refreshQuoteBubble(): void {
  if (contextMenuOpen.value || !diffTextSurfaceReady()) {
    hideQuoteBubble();
    return;
  }
  const range = currentQuoteRange();
  const selection = captureDiffSelection();
  if (!range || !selection || !selection.text.trim()) {
    quoteAction.value = undefined;
    hideQuoteBubble();
    return;
  }
  if (dismissedSelection !== undefined) {
    if (sameRange(range, dismissedSelection)) {
      hideQuoteBubble();
      return;
    }
    dismissedSelection = undefined;
  }
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    quoteAction.value = undefined;
    hideQuoteBubble();
    return;
  }
  const snapshot = { ...selection, range };
  quoteAction.value = quoteActionFor(snapshot, true);
  quoteBubbleAnchor.value = new DOMRect(rect.x, rect.y, rect.width, rect.height);
  quoteBubbleVisible.value = quoteAction.value !== undefined;
}

function selectionPointerDown(event: PointerEvent): void {
  if (props.active === false || !(event.target instanceof Node)) return;
  if (
    event.target instanceof Element &&
    event.target.closest('[data-workspace-preview-quote-actions], .preview-context-actions')
  )
    return;
  selectionIntentVersion++;
  if (event.button !== 0) return;
  hideQuoteBubble(true);
  selectionPointer = diffRoot.value?.root?.contains(event.target) ? event.pointerId : undefined;
}

function finishSelectionPointer(event: PointerEvent): void {
  if (event.pointerId !== selectionPointer) return;
  selectionPointer = undefined;
  refreshQuoteBubble();
}

function selectionChanged(): void {
  if (contextMenuOpen.value) {
    const range = currentDiffRange();
    if (range && menuSelection && !sameRange(range, menuSelection.range)) selectionIntentVersion++;
    return;
  }
  if (selectionPointer === undefined) refreshQuoteBubble();
}

function windowBlurred(): void {
  if (props.active !== false) hideQuoteBubble(true);
}

function dismissQuoteBubbleOnScroll(): void {
  if (quoteBubbleVisible.value) hideQuoteBubble(true);
}

function invalidateDiffInteraction(): void {
  interactionEpoch++;
  menuSelection = undefined;
  contextMenuOpen.value = false;
  contextMenu.value?.close();
  copiedSelection.value = '';
  quoteAction.value = undefined;
  hideQuoteBubble();
  dismissedSelection = undefined;
  selectionPointer = undefined;
}

function contextMenuVisibilityChanged(visible: boolean): void {
  contextMenuOpen.value = visible;
  if (visible) return;
  const previous = menuSelection;
  menuSelection = undefined;
  void nextTick(() => {
    restoreDiffMenuSelection(previous, false);
    refreshQuoteBubble();
  });
}

function restoreDiffMenuSelection(
  previous: DiffMenuSelection | undefined,
  menuOpen: boolean
): void {
  const pane = diffTextPane();
  const selection = pane?.ownerDocument.getSelection();
  if (
    contextMenuOpen.value !== menuOpen ||
    !previous ||
    previous.epoch !== interactionEpoch ||
    previous.intentVersion !== selectionIntentVersion ||
    !diffTextSurfaceReady() ||
    !pane?.contains(previous.range.startContainer) ||
    !pane.contains(previous.range.endContainer) ||
    selection === null ||
    selection === undefined ||
    !selection.isCollapsed ||
    (diffView.value?.selectedLines().length ?? 0) !== 0
  )
    return;
  // Restore only the captured range when its source is unchanged and no newer pointer selection intervened.
  selection.removeAllRanges();
  selection.addRange(previous.range.cloneRange());
}

function restoreSelectionOnMenuFocus(): void {
  if (!contextMenuOpen.value) return;
  void nextTick(() => restoreDiffMenuSelection(menuSelection, true));
}

function openContextMenuAt(
  anchor: { readonly clientX: number; readonly clientY: number } | HTMLElement,
  origin: HTMLElement
): void {
  const menu = contextMenu.value;
  if (menu === undefined) return;
  void menu.openAt(anchor, origin).then(() => {
    void nextTick(() => restoreDiffMenuSelection(menuSelection, true));
  });
}

function openKeyboardPreviewMenu(event: KeyboardEvent): 'HANDLED' | 'IGNORED' {
  const origin = diffContextTarget(event.target);
  const root = diffRoot.value?.root;
  if (
    !origin ||
    !root ||
    !diffTextSurfaceReady() ||
    !clipboardWriteAvailable() ||
    contextMenuOpen.value ||
    !contextMenu.value
  )
    return 'IGNORED';
  const selected = prepareContextMenuActions();
  hideQuoteBubble();
  menuSelection =
    selected?.range === undefined
      ? undefined
      : {
          epoch: selected.epoch,
          intentVersion: selectionIntentVersion,
          range: selected.range
        };
  contextMenuOpen.value = true;
  const body = diffTextPane(root) ?? origin;
  openContextMenuAt(body, root);
  return 'HANDLED';
}

function openPreviewMenu(event: Event): void {
  const pointer = event as PointerEvent;
  const origin = diffContextTarget(event.target);
  if (
    !origin ||
    !diffTextSurfaceReady() ||
    pointer.pointerType !== 'mouse' ||
    !isSupportContextMenu() ||
    !clipboardWriteAvailable() ||
    !contextMenu.value ||
    !preventNativeContextMenu(event)
  ) {
    if (contextMenuOpen.value) {
      contextMenuOpen.value = false;
      contextMenu.value?.close();
    }
    return;
  }
  hideQuoteBubble(true);
  copiedSelection.value = '';
  quoteAction.value = undefined;
  const selected = prepareContextMenuActions();
  menuSelection =
    selected?.range === undefined
      ? undefined
      : {
          epoch: selected.epoch,
          intentVersion: selectionIntentVersion,
          range: selected.range
        };
  contextMenuOpen.value = true;
  openContextMenuAt(
    { clientX: pointer.clientX, clientY: pointer.clientY },
    diffRoot.value?.root ?? origin
  );
}

async function focusDiff(index: number): Promise<void> {
  const count = changeCount.value;
  if (count === 0) {
    activeDiffIndex.value = -1;
    return;
  }
  activeDiffIndex.value = (index + count) % count;
  await nextTick();
  diffView.value?.scrollToChange(activeDiffIndex.value);
}

function moveDiff(direction: -1 | 1): void {
  void focusDiff(activeDiffIndex.value + direction);
}

async function openFind(): Promise<void> {
  findOpen.value = true;
  await nextTick();
  await findBar.value?.focus();
}

function closeFind(): void {
  findOpen.value = false;
  focus();
}

function openInternalFind(): boolean {
  if (!findAvailable.value) return false;
  void openFind();
  return true;
}

function focus(): void {
  diffRoot.value?.root?.focus();
}

function selectAll(fromMenu = false): boolean {
  if (!findAvailable.value) return false;
  return diffView.value?.selectAll(fromMenu ? undefined : diffRoot.value?.root) ?? false;
}

async function copySelection(): Promise<void> {
  const text = copiedSelection.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    showMessage(translate('filePreviewContext.clipboardFailed'), 'error');
  }
}

function reloadDiff(): void {
  if (props.active !== false && !props.loading) emit('retry');
}

function toggleEdit(): 'CHANGED' | 'UNAVAILABLE' {
  emit('edit');
  return 'CHANGED';
}

async function canClose(): Promise<boolean> {
  return true;
}

async function moveFind(direction: -1 | 1): Promise<void> {
  const total = findResult.value.total;
  if (total === 0) return;
  activeFindIndex.value = (activeFindIndex.value + direction + total) % total;
  await nextTick();
  diffView.value?.scrollToMatch(activeFindIndex.value);
}

watch(findQuery, () => {
  activeFindIndex.value = 0;
  void nextTick(() => diffView.value?.scrollToMatch(0));
});

watch(
  () => props.quoteTarget?.capture(),
  (receive) => {
    if (!receive) {
      quoteAction.value = undefined;
      hideQuoteBubble();
    } else if (!contextMenuOpen.value) {
      refreshQuoteBubble();
    }
  },
  { flush: 'sync' }
);

watch(
  () => [props.path, props.diff],
  async () => {
    findOpen.value = false;
    findQuery.value = '';
    await focusDiff(0);
  },
  { immediate: true, flush: 'post' }
);
watch(
  () =>
    [
      props.active,
      props.path,
      props.diff,
      props.revision,
      props.source,
      props.loading,
      props.loadFailed,
      model.value
    ] as const,
  invalidateDiffInteraction,
  { flush: 'sync' }
);
watch(
  () => props.active !== false,
  (active) => {
    if (typeof document === 'undefined' || props.embedded === true) return;
    document.documentElement.classList.toggle('file-preview-open', active);
    document.body.classList.toggle('file-preview-open', active);
  },
  { immediate: true }
);
let unregisterNavigationShortcuts: (() => void)[] = [];
onMounted(() => {
  unregisterNavigationShortcuts = diffNavigationKeys.map((chord) =>
    consoleKeyboardShortcutService.register({
      command: `diff.navigate.${chord.key}`,
      scope: 'file-preview',
      priority: 120,
      owner: () => diffRoot.value?.root,
      keys: [chord],
      when: (event) =>
        props.active !== false &&
        !contextMenuOpen.value &&
        !(event.target as HTMLElement | null)?.closest('input, textarea, [contenteditable="true"]'),
      execute: () => {
        if (chord.key === 'ArrowLeft' || chord.key === 'ArrowRight') {
          if (props.paths.length > 1 && !props.loading)
            emit('moveFile', chord.key === 'ArrowLeft' ? -1 : 1);
        } else moveDiff(chord.key === 'ArrowUp' ? -1 : 1);
        return 'HANDLED';
      }
    })
  );
  unregisterFindShortcut = consoleKeyboardShortcutService.register({
    command: 'diff.dismissFind',
    scope: 'file-preview',
    priority: 120,
    owner: () => diffRoot.value?.root,
    keys: fileKeys.dismiss,
    when: () => props.active !== false && findOpen.value,
    execute: () => {
      closeFind();
      return 'HANDLED';
    }
  });
  unregisterContextMenuShortcut = consoleKeyboardShortcutService.register({
    command: 'diff.openContextMenu',
    scope: 'file-preview',
    priority: 130,
    owner: () => diffRoot.value?.root,
    keys: [{ key: 'ContextMenu' }, { key: 'F10', shift: true }],
    when: (event) =>
      diffTextSurfaceReady() &&
      clipboardWriteAvailable() &&
      !contextMenuOpen.value &&
      diffContextTarget(event.target) !== undefined,
    execute: openKeyboardPreviewMenu
  });
  document.addEventListener('selectionchange', selectionChanged);
  document.addEventListener('pointerdown', selectionPointerDown, true);
  document.addEventListener('pointerup', finishSelectionPointer, true);
  document.addEventListener('pointercancel', finishSelectionPointer, true);
  document.addEventListener('scroll', dismissQuoteBubbleOnScroll, true);
  window.addEventListener('blur', windowBlurred);
  window.addEventListener('focus', refreshQuoteBubble);
  if (props.active !== false && props.focusOnMount !== false) focus();
});
onBeforeUnmount(() => {
  unregisterFindShortcut?.();
  unregisterContextMenuShortcut?.();
  unregisterNavigationShortcuts.forEach((release) => release());
  disposed = true;
  invalidateDiffInteraction();
  document.removeEventListener('selectionchange', selectionChanged);
  document.removeEventListener('pointerdown', selectionPointerDown, true);
  document.removeEventListener('pointerup', finishSelectionPointer, true);
  document.removeEventListener('pointercancel', finishSelectionPointer, true);
  document.removeEventListener('scroll', dismissQuoteBubbleOnScroll, true);
  window.removeEventListener('blur', windowBlurred);
  window.removeEventListener('focus', refreshQuoteBubble);
  if (props.embedded !== true && props.active !== false) {
    document.documentElement.classList.remove('file-preview-open');
    document.body.classList.remove('file-preview-open');
  }
});
defineExpose({
  focus,
  openFind: openInternalFind,
  selectAll,
  toggleEdit,
  canClose
});
</script>

<template>
  <WorkspaceFilePageFrame
    ref="diffRoot"
    tabindex="-1"
    :role="embedded ? 'region' : 'dialog'"
    :aria-modal="embedded ? undefined : true"
    :class="{ 'has-inline-find': findOpen, 'is-embedded': embedded }"
    :file-name="path.split('/').at(-1) ?? path"
    :path="path"
    :loading="props.loading"
    :load-error="
      props.loadFailed
        ? (props.loadErrorMessage ?? translate('generated.gitDiffViewer.gitDiffLoadFailed'))
        : undefined
    "
    @retry="reloadDiff"
    :source-label="
      translate(props.source === 'TOOL_CHANGE' ? 'presentation.thisChange' : 'common.gitDiff')
    "
    :mobile-actions-label="translate('generated.gitDiffViewer.diffPreviewActions')"
    :aria-label="`${path} ${translate(props.source === 'TOOL_CHANGE' ? 'presentation.thisChange' : 'common.gitDiff')}`"
    @contextmenu.self="openPreviewMenu"
  >
    <template #status>
      <div class="diff-mobile-summary" :aria-label="translate('gitDiffViewer.mobileSummary')">
        <span
          v-tooltip="translate('generated.gitDiffViewer.filesAvailable', { value0: paths.length })"
        >
          {{
            translate('gitDiffViewer.mobileFileSummary', {
              value0: currentFileNumber,
              value1: paths.length
            })
          }}
        </span>
        <span v-tooltip="translate('generated.gitDiffViewer.changes', { value0: changeCount })">
          {{
            translate('gitDiffViewer.mobileChangeSummary', {
              value0: activeDiffNumber,
              value1: changeCount
            })
          }}
        </span>
      </div>
    </template>
    <template #mobile-actions>
      <MarButton
        circle
        v-tooltip="
          shortcutTooltip(
            translate('generated.gitDiffViewer.previousFile'),
            paths.length > 1 && !loading ? [diffNavigationKeys[0]] : []
          )
        "
        :disabled="props.paths.length < 2 || props.loading"
        :aria-label="translate('generated.gitDiffViewer.previousFile')"
        @click="emit('moveFile', -1)"
        ><MarIcon name="chevron-left"
      /></MarButton>
      <MarButton
        circle
        v-tooltip="
          shortcutTooltip(
            translate('generated.gitDiffViewer.previousChange'),
            changeCount > 0 ? [diffNavigationKeys[2]] : []
          )
        "
        :disabled="changeCount === 0"
        :aria-label="translate('generated.gitDiffViewer.previousChange')"
        @click="moveDiff(-1)"
        ><MarIcon name="chevron-up"
      /></MarButton>
      <MarButton
        circle
        v-tooltip="
          shortcutTooltip(
            translate('generated.gitDiffViewer.nextChange'),
            changeCount > 0 ? [diffNavigationKeys[3]] : []
          )
        "
        :disabled="changeCount === 0"
        :aria-label="translate('generated.gitDiffViewer.nextChange')"
        @click="moveDiff(1)"
        ><MarIcon name="chevron-down"
      /></MarButton>
      <MarButton
        circle
        v-tooltip="
          shortcutTooltip(
            translate('generated.gitDiffViewer.nextFile'),
            paths.length > 1 && !loading ? [diffNavigationKeys[1]] : []
          )
        "
        :disabled="props.paths.length < 2 || props.loading"
        :aria-label="translate('generated.gitDiffViewer.nextFile')"
        @click="emit('moveFile', 1)"
        ><MarIcon name="chevron-right"
      /></MarButton>
    </template>
    <template #mobile-menu>
      <MarDropdownItem icon="source-code" @click="toggleEdit">
        {{ translate('fileEditor.openSource') }}
      </MarDropdownItem>
      <MarDropdownItem v-if="findAvailable" icon="search" @click="openInternalFind">
        {{ translate('inlineFind.label') }}
      </MarDropdownItem>
      <MarDropdownItem icon="download" @click="emit('download')">
        {{ translate('generated.gitDiffViewer.downloadDiff') }}
      </MarDropdownItem>
      <MarDropdownItem icon="refresh" @click="reloadDiff">
        {{ translate('filePreviewContext.reload') }}
      </MarDropdownItem>
    </template>
    <template v-if="!embedded" #mobile-header-actions>
      <MarButton
        class="mar-icon-action"
        v-tooltip="translate('generated.gitDiffViewer.closeDiffPreview2')"
        :aria-label="translate('generated.gitDiffViewer.closeDiffPreview2')"
        icon="close"
        text
        @click="emit('close')"
      />
    </template>
    <template #primary-actions>
      <div
        class="mar-file-preview-actions diff-preview-toolbar"
        :aria-label="translate('generated.gitDiffViewer.diffToolbar')"
      >
        <MarButton
          class="file-toolbar-control"
          v-tooltip="translate('filePreviewContext.reload')"
          circle
          :disabled="props.active === false || props.loading"
          :aria-label="translate('filePreviewContext.reload')"
          @click="reloadDiff"
        >
          <MarIcon name="refresh" />
        </MarButton>
        <MarButton
          class="file-toolbar-control"
          v-tooltip="shortcutTooltip(translate('fileEditor.openSource'), fileKeys.toggleEdit)"
          circle
          :aria-label="translate('fileEditor.openSource')"
          @click="toggleEdit"
          ><MarIcon name="source-code"
        /></MarButton>
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            shortcutTooltip(
              translate('generated.gitDiffViewer.previousFile'),
              paths.length > 1 && !loading ? [diffNavigationKeys[0]] : []
            )
          "
          :disabled="paths.length < 2 || loading"
          :aria-label="translate('generated.gitDiffViewer.previousFile')"
          circle
          @click="emit('moveFile', -1)"
        >
          <MarIcon name="chevron-left" />
        </MarButton>
        <span
          v-tooltip="translate('generated.gitDiffViewer.filesAvailable', { value0: paths.length })"
          class="diff-toolbar-count"
        >
          {{ currentFileNumber }} / {{ paths.length }}
        </span>
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            shortcutTooltip(
              translate('generated.gitDiffViewer.nextFile'),
              paths.length > 1 && !loading ? [diffNavigationKeys[1]] : []
            )
          "
          :disabled="paths.length < 2 || loading"
          :aria-label="translate('generated.gitDiffViewer.nextFile')"
          circle
          @click="emit('moveFile', 1)"
        >
          <MarIcon name="chevron-right" />
        </MarButton>
        <span class="diff-toolbar-divider" aria-hidden="true" />
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            shortcutTooltip(
              translate('generated.gitDiffViewer.previousChange'),
              changeCount > 0 ? [diffNavigationKeys[2]] : []
            )
          "
          :disabled="changeCount === 0"
          :aria-label="translate('generated.gitDiffViewer.previousChange')"
          circle
          @click="moveDiff(-1)"
        >
          <MarIcon name="chevron-up" />
        </MarButton>
        <span
          v-tooltip="translate('generated.gitDiffViewer.changes', { value0: changeCount })"
          class="diff-toolbar-count"
        >
          {{ activeDiffNumber }} / {{ changeCount }}
        </span>
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            shortcutTooltip(
              translate('generated.gitDiffViewer.nextChange'),
              changeCount > 0 ? [diffNavigationKeys[3]] : []
            )
          "
          :disabled="changeCount === 0"
          :aria-label="translate('generated.gitDiffViewer.nextChange')"
          circle
          @click="moveDiff(1)"
        >
          <MarIcon name="chevron-down" />
        </MarButton>
        <MarButton
          class="file-toolbar-control diff-close-button"
          v-tooltip="translate('generated.gitDiffViewer.closeDiffPreview')"
          v-if="!embedded"
          :aria-label="translate('generated.gitDiffViewer.closeDiffPreview')"
          circle
          @click="emit('close')"
        >
          <MarIcon name="close" />
        </MarButton>
      </div>
    </template>
    <InlineFindBar
      v-if="findOpen && findAvailable"
      ref="findBar"
      v-model="findQuery"
      :current="activeFindNumber"
      :total="findResult.total"
      :truncated="findResult.truncated"
      @previous="moveFind(-1)"
      @next="moveFind(1)"
      @close="closeFind"
    />
    <CodeDiffView
      ref="diffView"
      class="mar-file-preview-content"
      :path="path"
      :model="model"
      :active-change="activeDiffIndex"
      :find="findOpen && findQuery ? findResult : undefined"
      :active-match="activeFindIndex"
      :code-navigation-enabled="codeNavigationEnabled === true"
      :truncated-label="translate('generated.gitDiffViewer.showingTheFirst512KiB')"
      :full-text-label="translate('generated.gitDiffViewer.fullWorkingTreeFile')"
      :empty-file-label="translate('generated.gitDiffViewer.emptyFile')"
      :minimap-label="translate('generated.gitDiffViewer.diffCodeMinimap')"
      @click="focus"
      @contextmenu="openPreviewMenu"
      @navigate-symbol="emit('navigateSymbol', $event)"
      @navigate-file="emit('navigateFile', $event)"
    >
      <template #before-unified>
        <p
          v-if="props.source !== 'HISTORY' && props.source !== 'TOOL_CHANGE'"
          class="diff-fallback-message"
        >
          {{ translate('generated.gitDiffViewer.theCurrentNodeDidNotReturnThe') }}
        </p>
      </template>
      <template v-if="!props.loading && !props.loadFailed" #default>
        <FilePreviewState
          v-if="value?.binary === true"
          :message="translate('generated.gitDiffViewer.binaryFilesDoNotSupportDiff')"
        >
          <template #actions>
            <span
              v-tooltip="{
                content: previewEnabled
                  ? undefined
                  : translate('generated.gitDiffViewer.filePreviewRequiresNewerNode'),
                disabled: previewEnabled
              }"
              class="mar-tooltip-control"
              ><MarButton
                :disabled="!previewEnabled"
                :aria-description="
                  previewEnabled
                    ? undefined
                    : translate('generated.gitDiffViewer.filePreviewRequiresNewerNode')
                "
                @click="emit('preview')"
              >
                {{ translate('generated.gitDiffViewer.openFilePreview') }}
              </MarButton></span
            >
          </template>
        </FilePreviewState>
        <FilePreviewState
          v-else
          :message="translate('generated.gitDiffViewer.gitDiffHasNoDisplayableTextContent')"
        >
          <template v-if="previewEnabled" #actions
            ><MarButton @click="emit('preview')">{{
              translate('generated.gitDiffViewer.openFilePreview')
            }}</MarButton></template
          >
        </FilePreviewState>
      </template>
    </CodeDiffView>
    <WorkspacePreviewQuoteButton
      :visible="quoteBubbleVisible"
      :anchor="quoteBubbleAnchor"
      @quote="quoteAction?.()"
    />
    <WorkspacePreviewContextMenu
      ref="contextMenu"
      :paste-enabled="false"
      :copy-enabled="copiedSelection.length > 0 && clipboardWriteAvailable()"
      :select-all-enabled="findAvailable"
      :quote-enabled="quoteAction !== undefined"
      :reload-enabled="props.active !== false && !props.loading"
      @visible-change="contextMenuVisibilityChanged"
      @focusin="restoreSelectionOnMenuFocus"
      @select-all="selectAll(true)"
      @quote="quoteAction?.()"
      @copy="copySelection"
      @reload="reloadDiff"
    />
  </WorkspaceFilePageFrame>
</template>

<style scoped>
.diff-preview-toolbar {
  align-items: center;
}
.diff-fallback-message {
  margin: 0;
  border-bottom: 1px solid var(--mar-border-medium);
  background: var(--mar-fill-subtle);
  padding: 0.55rem 0.75rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
}
.diff-toolbar-count {
  min-width: 2.65rem;
  color: var(--mar-text-secondary);
  font-family: var(--mar-font-mono);
  font-size: var(--mar-font-size-meta);
  text-align: center;
  white-space: nowrap;
}
.diff-toolbar-divider {
  width: 1px;
  height: 1.3rem;
  margin: 0 0.1rem;
  background: var(--mar-border-medium);
}
.diff-mobile-summary {
  display: none;
}
@media (max-width: 767px) {
  .diff-preview-toolbar {
    display: none;
  }

  .diff-close-button {
    display: none;
  }
  .diff-mobile-summary {
    display: flex;
    gap: 0.55rem;
    margin-top: 0.2rem;
    color: var(--mar-text-secondary);
    font-family: var(--mar-font-mono);
    font-size: var(--mar-font-size-meta);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
}
</style>
