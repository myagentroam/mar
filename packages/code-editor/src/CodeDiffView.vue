<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { diffNavigationSourceWindow, type CodeDiffModel, type DiffRow } from './util/code-diff.js';
import { selectedTextOffsets } from './util/diff-selection.js';
import type { InlineTextSearchResult } from './util/text-search.js';
import { navigationTargetAt, type NavigationTarget } from '@myagentroam/code-navigation';
import { createMobilePreviewPinchZoom } from './util/mobile-preview-pinch-zoom.js';
import type { NavigationSourceWindow } from './util/navigation-source-window.js';
import type { FileNavigationRequest } from './types.js';

// Owns only the text surface. Hosts supply their patch and toolbar state and handle navigation intents.
const props = defineProps<{
  readonly path: string;
  readonly model?: CodeDiffModel | undefined;
  readonly activeChange?: number;
  readonly find?: InlineTextSearchResult | undefined;
  readonly activeMatch?: number;
  readonly codeNavigationEnabled?: boolean;
  readonly fullTextLabel: string;
  readonly minimapLabel: string;
  readonly emptyFileLabel: string;
  readonly truncatedLabel?: string | undefined;
}>();
const emit = defineEmits<{
  navigateSymbol: [symbol: string];
  navigateFile: [request: FileNavigationRequest];
}>();

interface MinimapRow {
  readonly kind: DiffRow['kind'] | 'mixed';
  readonly representative: DiffRow;
}
interface DiffNavigationTarget {
  readonly rowIndex: number;
  readonly target: NavigationTarget;
  readonly window: NavigationSourceWindow;
}

const MAX_MINIMAP_ROWS = 180;

const workingTreePane = ref<HTMLElement>();
const historyDiffPane = ref<HTMLElement>();
const minimap = ref<HTMLElement>();
const minimapDragging = ref(false);
const previewPinchZoom = createMobilePreviewPinchZoom();
const navigationTarget = ref<DiffNavigationTarget>();
const workingTreeRows = computed(() => props.model?.workingTreeRows ?? []);
const pane = computed(() =>
  props.model?.hasFullText ? workingTreePane.value : historyDiffPane.value
);
const workingTreeScrollTop = ref(0);
const workingTreeViewportHeight = ref(0);
const workingTreeScrollHeight = ref(0);
const workingTreeScrollbarWidth = ref(0);
const workingTreeScrollbarHeight = ref(0);
const minimapRows = computed(() => {
  const model = props.model;
  if (!model?.hasFullText) return [];
  const rows = workingTreeRows.value;
  if (rows.length === 0) return [];
  const bucketCount = Math.min(MAX_MINIMAP_ROWS, rows.length);
  return Array.from({ length: bucketCount }, (_, index): MinimapRow => {
    const start = Math.floor((index * rows.length) / bucketCount);
    const end = Math.floor(((index + 1) * rows.length) / bucketCount);
    const bucket = rows.slice(start, Math.max(start + 1, end));
    const hasAdded = bucket.some((row) => row.kind === 'added');
    const hasDeleted = bucket.some((row) => row.kind === 'deleted');
    return {
      kind:
        hasAdded && hasDeleted ? 'mixed' : hasAdded ? 'added' : hasDeleted ? 'deleted' : 'context',
      // Mirror one body row's literal text and foreground; the band summarizes the entire bucket.
      representative: bucket.find((row) => row.kind !== 'deleted') ?? rows[start]!
    };
  });
});
const minimapViewportStyle = computed(() => {
  const scrollableHeight = Math.max(
    0,
    workingTreeScrollHeight.value - workingTreeViewportHeight.value
  );
  const viewportRatio =
    workingTreeScrollHeight.value > 0
      ? Math.min(1, workingTreeViewportHeight.value / workingTreeScrollHeight.value)
      : 1;
  const height = Math.max(6, viewportRatio * 100);
  const top =
    scrollableHeight > 0 ? ((100 - height) * workingTreeScrollTop.value) / scrollableHeight : 0;
  return { height: `${height}%`, top: `${Math.min(100 - height, Math.max(0, top))}%` };
});
const minimapStyle = computed(() => ({
  right: `calc(var(--diff-content-inset) + ${workingTreeScrollbarWidth.value}px)`,
  bottom: `max(var(--file-preview-action-clearance, 0px), var(--diff-content-inset) + ${workingTreeScrollbarHeight.value}px)`
}));

function isActiveDiffRow(row: Pick<DiffRow, 'diffIndex'>): boolean {
  return row.diffIndex !== undefined && row.diffIndex === props.activeChange;
}

function navigationSegments(row: DiffRow, rowIndex: number): readonly string[] {
  const active = navigationTarget.value;
  if (active?.rowIndex !== rowIndex) return [row.text];
  // Translate window offsets back into the clicked row, not unified-patch coordinates.
  const { from, to } = active.target;
  const start = Math.max(0, active.window.from + from);
  const end = Math.min(row.text.length, active.window.from + to);
  return [row.text.slice(0, start), row.text.slice(start, end), row.text.slice(end)];
}

function diffRowForEvent(
  event: MouseEvent
): { readonly row: DiffRow; readonly index: number } | undefined {
  const element =
    event.target instanceof Element ? event.target.closest<HTMLElement>('[data-diff-row]') : null;
  const index = Number(element?.dataset.diffRow);
  const row = workingTreeRows.value[index];
  return Number.isSafeInteger(index) && row !== undefined ? { row, index } : undefined;
}

function textOffsetAtPoint(root: HTMLElement, event: MouseEvent): number | undefined {
  const documentWithCaret = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => CaretPosition | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const position = documentWithCaret.caretPositionFromPoint?.(event.clientX, event.clientY);
  const range =
    position === undefined
      ? documentWithCaret.caretRangeFromPoint?.(event.clientX, event.clientY)
      : position === null
        ? null
        : (() => {
            const value = document.createRange();
            value.setStart(position.offsetNode, position.offset);
            value.collapse(true);
            return value;
          })();
  if (range === null || range === undefined || !root.contains(range.startContainer))
    return undefined;
  const before = document.createRange();
  before.selectNodeContents(root);
  before.setEnd(range.startContainer, range.startOffset);
  return before.toString().length;
}

function targetAtEvent(event: MouseEvent): DiffNavigationTarget | undefined {
  if (
    props.codeNavigationEnabled !== true ||
    (!event.ctrlKey && !event.metaKey) ||
    event.altKey ||
    event.shiftKey
  )
    return undefined;
  const result = diffRowForEvent(event);
  const model = props.model;
  if (result === undefined || result.row.lineNumber === null || model === undefined)
    return undefined;
  const content = (event.target as Element).closest<HTMLElement>('[data-diff-line-content]');
  if (content === null) return undefined;
  const offset = textOffsetAtPoint(content, event);
  if (offset === undefined) return undefined;
  const window = diffNavigationSourceWindow(model.afterLines, result.row.lineNumber, offset);
  const target = navigationTargetAt(props.path, window.text, window.position);
  return target === undefined ? undefined : { rowIndex: result.index, target, window };
}

function updateNavigationTarget(event: MouseEvent): void {
  navigationTarget.value = targetAtEvent(event);
}

function clearNavigationTarget(): void {
  navigationTarget.value = undefined;
}

function navigateAtEvent(event: MouseEvent): void {
  if (event.button !== 0) return;
  const target = targetAtEvent(event);
  if (target === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  navigationTarget.value = undefined;
  if (target.target.kind === 'symbol') {
    emit('navigateSymbol', target.target.value);
    return;
  }
  emit('navigateFile', {
    reference: target.target.reference,
    sourceContext: { text: target.window.text, position: target.window.position }
  });
}

function updateWorkingTreeMetrics(): void {
  const pane = workingTreePane.value;
  if (pane === undefined) return;
  workingTreeScrollTop.value = pane.scrollTop;
  workingTreeViewportHeight.value = pane.clientHeight;
  workingTreeScrollHeight.value = pane.scrollHeight;
  workingTreeScrollbarWidth.value = pane.offsetWidth - pane.clientWidth;
  workingTreeScrollbarHeight.value = pane.offsetHeight - pane.clientHeight;
}

function onMinimapPointerDown(event: PointerEvent): void {
  if (workingTreePane.value === undefined) return;
  minimapDragging.value = true;
  scrollWorkingTreeFromMinimap(event.clientY);
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  event.preventDefault();
}

function onMinimapPointerMove(event: PointerEvent): void {
  if (!minimapDragging.value) return;
  scrollWorkingTreeFromMinimap(event.clientY);
  event.preventDefault();
}

function scrollWorkingTreeFromMinimap(clientY: number): void {
  if (workingTreePane.value === undefined || minimap.value === undefined) return;
  const scrollableHeight = workingTreeScrollHeight.value - workingTreeViewportHeight.value;
  const viewportRatio =
    workingTreeScrollHeight.value > 0
      ? Math.min(1, workingTreeViewportHeight.value / workingTreeScrollHeight.value)
      : 1;
  const viewportHeight = minimap.value.clientHeight * Math.max(0.06, viewportRatio);
  const trackRange = minimap.value.clientHeight - viewportHeight;
  if (scrollableHeight <= 0 || trackRange <= 0) return;
  const pointerTop = clientY - minimap.value.getBoundingClientRect().top - viewportHeight / 2;
  workingTreePane.value.scrollTop =
    (Math.min(trackRange, Math.max(0, pointerTop)) / trackRange) * scrollableHeight;
  updateWorkingTreeMetrics();
}

function onMinimapPointerUp(event: PointerEvent): void {
  minimapDragging.value = false;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
}

function selectAll(requireFocusWithin?: HTMLElement): boolean {
  const element = pane.value;
  if (element === undefined) return false;
  const document = element.ownerDocument;
  if (
    requireFocusWithin &&
    document.activeElement !== requireFocusWithin &&
    !element.contains(document.activeElement)
  )
    return false;
  const selection = document.getSelection();
  if (selection === null) return false;
  selection.removeAllRanges();
  selection.selectAllChildren(element);
  return true;
}

// Selection and saved ranges use exactly the same row projection and exclude the gutter.
const textRows = computed(() => {
  const model = props.model;
  if (!model) return [];
  return model.hasFullText
    ? model.workingTreeRows.map((row) => ({
        text: row.text,
        oldLine: row.kind === 'deleted' ? row.oldLine : undefined,
        newLine: row.lineNumber ?? undefined
      }))
    : model.unifiedLines;
});
function textElements(element: HTMLElement) {
  return [
    ...element.querySelectorAll<HTMLElement>(
      props.model?.hasFullText ? '[data-diff-line-content]' : 'code > span'
    )
  ];
}
function selectedLines() {
  const element = pane.value;
  if (!element) return [];
  return selectedTextOffsets(element, textElements(element)).map(({ index, from, to }) => {
    const row = textRows.value[index]!;
    return { ...row, from, to, text: row.text.slice(from, to) };
  });
}
function rangeForLines(location: {
  text: string;
  startLine?: number | undefined;
  oldStartLine?: number | undefined;
  startColumn?: number | undefined;
  endColumn?: number | undefined;
}) {
  const element = pane.value;
  if (!element || !location.startColumn || !location.endColumn) return;
  const lines = location.text.split('\n');
  const rows = textRows.value;
  const from = location.startColumn - 1;
  const to = location.endColumn - 1;
  const first = rows.findIndex(
    (r) =>
      (location.startLine !== undefined && r.newLine === location.startLine) ||
      (location.oldStartLine !== undefined && r.oldLine === location.oldStartLine)
  );
  if (first < 0) return;
  // Whole-patch selections can include unnumbered leading hunk headers.
  let start = first;
  while (
    start > 0 &&
    rows[start - 1]!.newLine === undefined &&
    rows[start - 1]!.oldLine === undefined &&
    first - start < lines.length - 1
  )
    start--;
  for (; start <= first; start++) {
    const last = start + lines.length - 1;
    if (last >= rows.length) continue;
    if (
      !lines.every(
        (line, i) =>
          rows[start + i]!.text.slice(i === 0 ? from : 0, start + i === last ? to : undefined) ===
          line
      )
    )
      continue;
    const selected = rows.slice(start, last + 1);
    if (
      selected.find((r) => r.oldLine !== undefined)?.oldLine !== location.oldStartLine ||
      selected.find((r) => r.newLine !== undefined)?.newLine !== location.startLine
    )
      continue;
    const elements = textElements(element);
    const left = elements[start],
      right = elements[last];
    if (!left || !right) return;
    const range = element.ownerDocument.createRange();
    function endpoint(row: HTMLElement, offset: number) {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const count = n.textContent!.length;
        if (offset <= count) return [n, offset] as const;
        offset -= count;
      }
      return [row, 0] as const;
    }
    range.setStart(...endpoint(left, from));
    range.setEnd(...endpoint(right, to));
    return range;
  }
}

// Scroll requests target the rendered pane, and the observer never outlives that pane.
function scrollToChange(index: number): void {
  pane.value
    ?.querySelector<HTMLElement>(`[data-diff-index="${index}"]`)
    ?.scrollIntoView({ block: 'center' });
}

function scrollToMatch(index: number): void {
  pane.value
    ?.querySelector<HTMLElement>(`[data-inline-find-index="${index}"]`)
    ?.scrollIntoView({ block: 'center', inline: 'nearest' });
}

// A fixed-size scroll container need not resize when its rendered rows change.
watch(workingTreeRows, updateWorkingTreeMetrics, { flush: 'post' });

watch(
  workingTreePane,
  (element, _previous, onCleanup) => {
    if (!element) return;
    updateWorkingTreeMetrics();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateWorkingTreeMetrics);
      observer.observe(element);
      onCleanup(() => observer.disconnect());
    }
  },
  { flush: 'post' }
);

defineExpose({ pane, selectAll, selectedLines, rangeForLines, scrollToChange, scrollToMatch });
</script>

<template>
  <main
    class="unified-diff-content"
    :style="{ '--diff-number-width': `${(model?.lineDigits ?? 1) + 1.25}ch` }"
  >
    <section v-if="model?.hasFullText" class="unified-diff-pane">
      <small v-if="model.afterTruncated && truncatedLabel" class="unified-diff-truncation">{{
        truncatedLabel
      }}</small>
      <pre
        ref="workingTreePane"
        class="unified-diff-code"
        :aria-label="fullTextLabel"
        :style="previewPinchZoom.style.value"
        @scroll="updateWorkingTreeMetrics"
        @pointerdown="previewPinchZoom.pointerDown"
        @pointermove="previewPinchZoom.pointerMove"
        @pointerup="previewPinchZoom.pointerEnd"
        @pointercancel="previewPinchZoom.pointerEnd"
      ><code v-if="workingTreeRows.length > 0"><span v-for="(row, index) in workingTreeRows" :key="index" :class="['unified-diff-line', `is-${row.kind}`, { 'is-active': isActiveDiffRow(row) }]" :data-diff-index="row.diffIndex" :data-diff-row="index" :data-old-line="row.oldLine" :data-new-line="row.lineNumber"><span class="unified-diff-line-prefix">{{ row.kind === 'deleted' ? '−' : row.kind === 'added' ? '+' : ' ' }}</span><span class="unified-diff-line-content" data-diff-line-content @mousedown="navigateAtEvent" @mousemove="updateNavigationTarget" @mouseleave="clearNavigationTarget"><template v-if="find"><template v-for="(segment, segmentIndex) in find.lines[index]" :key="segmentIndex"><mark v-if="segment.matchIndex !== undefined" :class="{ 'is-current': segment.matchIndex === activeMatch }" :data-inline-find-index="segment.matchIndex">{{ segment.text }}</mark><template v-else>{{ segment.text }}</template></template></template><template v-else-if="navigationTarget?.rowIndex === index"><template v-for="(segment, segmentIndex) in navigationSegments(row, index)" :key="segmentIndex"><span v-if="segmentIndex === 1" class="diff-code-navigation-target">{{ segment }}</span><template v-else>{{ segment }}</template></template></template><template v-else>{{ row.text }}</template></span></span></code><span v-else class="unified-diff-empty">{{ emptyFileLabel }}</span></pre>
    </section>
    <template v-else-if="model?.hasUnifiedText">
      <slot name="before-unified" />
      <pre
        ref="historyDiffPane"
        class="unified-history-diff"
      ><code><span v-for="(line, index) in model.unifiedLines" :key="index" :class="[model.unifiedLineKinds[index], { 'is-active': isActiveDiffRow(line) }]" :data-old-line="line.oldLine" :data-new-line="line.newLine" :data-diff-index="line.diffIndex"><template v-if="find"><template v-for="(segment, segmentIndex) in find.lines[index]" :key="segmentIndex"><mark v-if="segment.matchIndex !== undefined" :class="{ 'is-current': segment.matchIndex === activeMatch }" :data-inline-find-index="segment.matchIndex">{{ segment.text }}</mark><template v-else>{{ segment.text }}</template></template></template><template v-else>{{ line.text }}</template></span></code></pre>
    </template>
    <slot v-else />
    <aside
      v-if="minimapRows.length"
      ref="minimap"
      class="diff-minimap"
      :class="{ 'is-dragging': minimapDragging }"
      :aria-label="minimapLabel"
      :style="minimapStyle"
      @pointerdown="onMinimapPointerDown"
      @pointermove="onMinimapPointerMove"
      @pointerup="onMinimapPointerUp"
      @pointercancel="onMinimapPointerUp"
    >
      <div class="diff-minimap-content" aria-hidden="true">
        <span
          v-for="(row, index) in minimapRows"
          :key="index"
          class="diff-minimap-row"
          :class="`is-${row.kind}`"
          ><span :class="`is-${row.representative.kind}`">{{ row.representative.text }}</span></span
        >
      </div>
      <span class="diff-minimap-viewport" aria-hidden="true" :style="minimapViewportStyle" />
    </aside>
  </main>
</template>

<style scoped>
.unified-diff-content mark {
  border-radius: 2px;
  background: var(--mar-color-warning-bg);
  color: inherit;
}
.unified-diff-content mark.is-current {
  background: var(--mar-color-warning-text);
  color: var(--mar-bg-panel);
}
.unified-diff-content {
  --diff-content-inset: 0.5rem;
  position: relative;
  display: grid;
  min-width: 0;
  min-height: 0;
  flex: 1;
  overflow: hidden;
  padding: var(--diff-content-inset);
  background: var(--mar-bg-panel);
}
.unified-diff-content :slotted(.mar-empty) {
  margin: 1rem;
}
.unified-diff-content pre {
  /* Wide code rows and their generated line numbers must scale together. */
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
  border: 0;
  border-radius: 0;
  background: var(--mar-bg-panel);
  font-family: var(--mar-font-mono, monospace);
  font-size: 13px;
  line-height: 1.45;
  white-space: pre;
  word-break: normal;
}
.unified-diff-content pre > code {
  font: inherit;
  word-break: normal;
}
.unified-diff-content pre.unified-history-diff {
  min-width: 0;
  min-height: 0;
  margin: 0;
  overflow: auto;
  box-shadow: none;
  padding: 0.55rem 0;
}
.unified-history-diff code {
  display: block;
  width: max-content;
  min-width: 100%;
}
.unified-history-diff code > span {
  display: block;
  padding-inline: calc(2 * var(--number-width) + 0.75ch) 1ch;
}
.unified-history-diff code > .is-added {
  background: var(--mar-color-success-bg);
  color: var(--mar-color-diff-add-text) !important;
}
.unified-history-diff code > .is-deleted {
  background: var(--mar-color-danger-bg);
  color: var(--mar-color-diff-del-text) !important;
}
.unified-history-diff code > .is-hunk {
  background: var(--mar-fill-muted);
  color: var(--mar-text-secondary);
  font-weight: 500;
}
.unified-history-diff code > .is-meta {
  color: var(--mar-text-secondary);
}
.unified-history-diff code > .is-mixed {
  background: var(--mar-fill-muted);
  color: var(--mar-text-secondary);
}
.unified-diff-pane {
  position: relative;
  display: grid;
  min-width: 0;
  min-height: 0;
  grid-template-rows: minmax(0, 1fr);
  background: var(--mar-bg-panel);
}
.unified-diff-truncation {
  position: absolute;
  z-index: 2;
  top: 0.4rem;
  right: 6rem;
  border: 1px solid var(--mar-border-medium);
  border-radius: 3px;
  background: var(--mar-bg-panel);
  padding: 0.2rem 0.4rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 500;
}
.unified-diff-content pre.unified-diff-code {
  min-width: 0;
  min-height: 0;
  margin: 0;
  overflow: auto;
  border: 0;
  border-radius: 0;
  box-shadow: none;
  padding: 0.55rem 5.5rem 0.55rem 0;
}
.diff-minimap {
  position: absolute;
  z-index: 1;
  top: var(--diff-content-inset);
  right: 0;
  bottom: 0;
  box-sizing: border-box;
  width: 5.5rem;
  overflow: hidden;
  border-left: 1px solid var(--mar-border-subtle);
  background: var(--mar-fill-subtle);
  padding: 0.5rem 0.25rem;
  cursor: grab;
  touch-action: none;
  user-select: none;
  font:
    5px/1.65 'SFMono-Regular',
    Consolas,
    'Liberation Mono',
    monospace;
}
.diff-minimap.is-dragging {
  cursor: grabbing;
}
.diff-minimap-content {
  display: grid;
  height: 100%;
  grid-template-rows: repeat(v-bind('minimapRows.length'), minmax(0, 1fr));
  overflow: hidden;
}
.diff-minimap-row {
  display: block;
  min-width: 0;
  overflow: hidden;
  color: var(--mar-text-primary, inherit);
  opacity: 0.65;
  white-space: pre;
}
.diff-minimap-row.is-added {
  background: color-mix(in srgb, var(--mar-color-diff-add-text) 52%, transparent);
}
.diff-minimap-row.is-deleted {
  background: color-mix(in srgb, var(--mar-color-diff-del-text) 48%, transparent);
}
.diff-minimap-row.is-mixed {
  background: linear-gradient(
    to bottom,
    color-mix(in srgb, var(--mar-color-diff-del-text) 48%, transparent) 0 50%,
    color-mix(in srgb, var(--mar-color-diff-add-text) 52%, transparent) 50% 100%
  );
}
.diff-minimap-row > span {
  display: block;
  min-width: max-content;
  transform: scaleX(0.8);
  transform-origin: left center;
}
.diff-minimap-viewport {
  position: absolute;
  right: 0;
  left: 0;
  border-block: 1px solid var(--mar-border-medium);
  background: color-mix(in srgb, var(--mar-text-secondary) 48%, transparent);
  opacity: 0.45;
  pointer-events: none;
}
.diff-minimap:is(:hover, .is-dragging) .diff-minimap-viewport {
  opacity: 0.8;
}
.unified-diff-code code {
  display: block;
  min-width: max-content;
}
/* Generated gutters stay outside native text ranges, search offsets and copied patches. */
.unified-diff-line,
.unified-history-diff code > span {
  --number-width: max(4.5ch, var(--diff-number-width));
  position: relative;
  min-height: 1.45em;
  scroll-margin-block: 8rem;
}
.unified-diff-line {
  display: grid;
  padding-inline-start: calc(2 * var(--number-width));
  grid-template-columns: 2.5ch minmax(0, 1fr);
}
:is(.unified-diff-line, .unified-history-diff code > span)::before,
:is(.unified-diff-line, .unified-history-diff code > span)::after {
  position: absolute;
  inset-block: 0;
  width: var(--number-width);
  box-sizing: border-box;
  padding-inline-end: 0.75ch;
  text-align: right;
  user-select: none;
  pointer-events: none;
  color: var(--mar-text-secondary);
  font-variant-numeric: tabular-nums;
  font-weight: 400;
}
:is(.unified-diff-line, .unified-history-diff code > span)::before {
  content: attr(data-old-line);
  inset-inline-start: 0;
}
:is(.unified-diff-line, .unified-history-diff code > span)::after {
  content: attr(data-new-line);
  inset-inline-start: var(--number-width);
  border-inline-end: 1px solid var(--mar-border-subtle);
}
.unified-diff-line-prefix {
  user-select: none;
  text-align: center;
  color: inherit;
  font-weight: 600;
}
.unified-diff-line-content {
  min-width: 0;
  padding-inline: 0.5ch 1.25ch;
}

.diff-code-navigation-target {
  cursor: pointer;
  text-decoration: underline;
  text-decoration-color: currentColor;
  text-decoration-thickness: 1px;
  text-underline-offset: 0.14em;
}
.unified-diff-line.is-deleted {
  background: var(--mar-color-danger-bg);
}
.unified-diff-line.is-added {
  background: var(--mar-color-success-bg);
}
.unified-diff-line.is-deleted,
.diff-minimap-row > .is-deleted {
  color: var(--mar-color-diff-del-text);
}
.unified-diff-line.is-added,
.diff-minimap-row > .is-added {
  color: var(--mar-color-diff-add-text);
}
.unified-diff-line.is-active,
.unified-history-diff code > .is-active {
  box-shadow: inset 1px 0 var(--mar-control-focus);
}
.unified-diff-line:is(.is-added, .is-deleted) .unified-diff-line-prefix {
  background: color-mix(in srgb, currentColor 12%, transparent);
}
.unified-diff-empty {
  display: block;
  padding: 0.55rem 1rem;
  color: var(--mar-text-secondary);
}
@media (max-width: 767px) {
  .unified-diff-content {
    --diff-content-inset: 0px;
  }
  .unified-diff-content pre.unified-diff-code {
    padding-right: 3rem;
    touch-action: pan-x pan-y;
    font-size: calc(13px * var(--mar-preview-zoom, 1));
  }
  .unified-diff-content pre:is(.unified-diff-code, .unified-history-diff) {
    padding-block-end: calc(0.55rem + var(--file-preview-action-clearance, 0px));
  }
  .diff-minimap {
    width: 3rem;
  }
}
</style>
