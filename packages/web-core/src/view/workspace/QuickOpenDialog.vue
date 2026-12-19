<script setup lang="ts">
import '@myagentroam/mar-ui/disclosure.css';
import '@myagentroam/mar-ui/surface-chrome.css';
import './git-inline-loading.css';
import { MarCheckTag } from '@myagentroam/mar-ui/check-tag';
import '@myagentroam/mar-ui/region-status.css';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import type { NodeSummary, Session, WorkspaceTab } from '../../model/workbench.js';
import {
  createQuickOpenQueryService,
  type QuickOpenTab,
  sortQuickOpenCandidates,
  type QuickOpenCandidate,
  type QuickOpenSessionCandidate,
  type QuickOpenSourceStatus
} from '../../service/quick-open-service.js';
import { createScopedHttpService } from '../../service/scoped-http-service.js';
import { WORKBENCH_HTTP_KEY } from '../../service/workbench-http-service.js';
import { translate } from '../../service/locale-preference-service.js';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { fileKeys } from '../../service/console-shortcut-keys.js';
import { workspaceFileTarget } from '../../util/file-preview.js';
import { errorMessage } from '../../util/error-presentation.js';
import FileTypeIcon from './FileTypeIcon.vue';

const props = defineProps<{
  readonly open: boolean;
  readonly nodeId: string | undefined;
  readonly workspaceId: string | undefined;
  readonly filesReady: boolean;
  readonly symbolsReady: boolean;
  readonly nodes: readonly NodeSummary[];
  readonly sessions: readonly Session[];
  readonly sessionSearchReady?: boolean;
  readonly sessionGroup?: import('@myagentroam/protocol').SessionGroup | undefined;
  readonly sessionTitle: (session: Session) => string;
  readonly openSession: (sessionId: string) => Promise<void>;
  readonly openWorkspace: (nodeId: string, workspaceId: string) => Promise<boolean>;
  readonly workspaceTabs: readonly WorkspaceTab[];
}>();
const emit = defineEmits<{
  close: [selected?: boolean];
  openFile: [path: string, line: number | undefined, column: number | undefined, external: boolean];
}>();
const dialog = ref<InstanceType<typeof MarDialog>>();
const input = ref<InstanceType<typeof MarInput>>();
const resultsId = useId();
const results = ref<HTMLUListElement>();
const tab = ref<QuickOpenTab>('ALL');
const query = ref('');
const activeKey = ref<string>();
const selectionCommitted = ref(false);
const dismissing = ref(false);
const http = inject(WORKBENCH_HTTP_KEY, undefined) ?? createScopedHttpService();
const sessionSearch = computed(() =>
  props.sessionSearchReady
    ? { group: props.sessionGroup, untitled: translate('generated.sessionPresentation.newSession') }
    : undefined
);
const queryService = createQuickOpenQueryService({
  sessionSearch: () => sessionSearch.value,
  // The visibility listener cancels existing work; this gate also blocks reactive restarts.
  canSearch: () => props.open && !dismissing.value && document.visibilityState === 'visible',
  query: () => query.value,
  tab: () => tab.value,
  nodeId: () => props.nodeId,
  workspaceId: () => props.workspaceId,
  filesReady: () => props.filesReady,
  symbolsReady: () => props.symbolsReady,
  nodes: () => props.nodes,
  workspaceTabs: () => props.workspaceTabs,
  origin: () => (typeof window === 'undefined' ? 'http://localhost' : window.location.origin),
  http
});
const {
  workspaces,
  sessions: matchedSessions,
  sessionStatus,
  files,
  symbols,
  workspaceStatus,
  fileStatus,
  symbolStatus
} = queryService;
const scheduleSearch = () => {
  if (!dismissing.value) queryService.scheduleSearch();
};
const loadWorkspaces = queryService.loadWorkspaces;
const searchText = computed(() => query.value.trim());
const fileSearchText = computed(() => {
  const location = workspaceFileTarget(
    searchText.value,
    undefined,
    typeof window === 'undefined' ? 'http://localhost' : window.location.origin
  );
  return location?.path ?? searchText.value;
});
// The shared projection may retain the open Session outside the active group.
// Apply the same scope while waiting for the Node and on legacy Nodes.
const sessionEntries = computed<QuickOpenSessionCandidate[]>(
  () =>
    matchedSessions.value ??
    props.sessions
      .filter(
        (session) =>
          session.workspaceId === props.workspaceId &&
          (props.sessionGroup === undefined ||
            (session.sessionGroup ?? 'MAIN') === props.sessionGroup)
      )
      .map((session, index) => ({
        kind: 'SESSION',
        key: `session\0${session.id}`,
        sessionId: session.id,
        title: props.sessionTitle(session),
        runner: session.runner,
        stableIndex: index
      }))
);

const entries = computed<QuickOpenCandidate[]>(() => {
  if (!props.open) return [];
  const text = searchText.value;
  switch (tab.value) {
    case 'WORKSPACE':
      return sortQuickOpenCandidates(workspaces.value, text);
    case 'SESSION':
      return sortQuickOpenCandidates(sessionEntries.value, text);
    case 'SYMBOL':
      return sortQuickOpenCandidates(symbols.value, text);
    case 'FILE':
      return sortQuickOpenCandidates(files.value, text, fileSearchText.value);
    case 'ALL':
      return sortQuickOpenCandidates(
        [...workspaces.value, ...sessionEntries.value, ...symbols.value, ...files.value],
        text,
        fileSearchText.value
      );
  }
});
const activeIndex = computed(() => {
  const index = entries.value.findIndex((entry) => entry.key === activeKey.value);
  return index < 0 ? 0 : index;
});
const statusNotices = computed(() => {
  const values: Array<{
    readonly kind: 'WORKSPACE' | 'SESSION' | 'FILE' | 'SYMBOL';
    readonly label: string;
    readonly status: QuickOpenSourceStatus;
  }> = [];
  if (tab.value === 'ALL' || tab.value === 'WORKSPACE')
    values.push({
      kind: 'WORKSPACE',
      label: 'generated.quickOpenDialog.workspace',
      status: workspaceStatus
    });
  if (tab.value === 'ALL' || tab.value === 'SESSION')
    values.push({
      kind: 'SESSION',
      label: 'generated.quickOpenDialog.session',
      status: sessionStatus
    });
  if (tab.value === 'ALL' || tab.value === 'FILE')
    values.push({ kind: 'FILE', label: 'generated.quickOpenDialog.file', status: fileStatus });
  if (tab.value === 'ALL' || tab.value === 'SYMBOL')
    values.push({
      kind: 'SYMBOL',
      label: 'generated.quickOpenDialog.symbol',
      status: symbolStatus
    });
  return values.flatMap((notice) => {
    const hasCandidates =
      (notice.kind === 'SESSION' && entries.value.some((entry) => entry.kind === 'SESSION')) ||
      (notice.kind === 'SYMBOL' && symbols.value.length > 0) ||
      (notice.kind === 'FILE' && files.value.length > 0);
    const { status } = notice;
    // A refresh does not replace usable candidates with a waiting state. Keep actual limits visible.
    const phase = status.phase === 'SEARCHING' && hasCandidates ? 'READY' : status.phase;
    return phase === 'IDLE' || (phase === 'READY' && !status.truncated)
      ? []
      : [{ ...notice, phase }];
  });
});
const emptyMessage = computed(() => {
  if (entries.value.length > 0 || statusNotices.value.length > 0) return undefined;
  switch (tab.value) {
    case 'SYMBOL':
      return symbolStatus.phase === 'READY' ? 'fileEditor.noSymbolMatch' : undefined;
    case 'FILE':
      return fileStatus.phase === 'READY' ? 'generated.quickOpenDialog.noMatches' : undefined;
    case 'ALL':
    case 'WORKSPACE':
      if (workspaceStatus.phase !== 'READY') return undefined;
  }
  return 'generated.quickOpenDialog.noMatches';
});

function statusText({ phase }: (typeof statusNotices.value)[number]): string {
  const keys = {
    IDLE: 'generated.quickOpenDialog.searching',
    READY: 'generated.quickOpenDialog.incomplete',
    SEARCHING: 'generated.quickOpenDialog.searching',
    FAILED: 'generated.quickOpenDialog.failed',
    UNAVAILABLE: 'generated.quickOpenDialog.unavailable',
    LIMITED: 'fileEditor.navigationLimited',
    TIMED_OUT: 'generated.quickOpenDialog.timedOut',
    INVALID: 'generated.quickOpenDialog.completeSymbolRequired'
  } as const;
  return translate(keys[phase]);
}

function retrySource(kind: string): void {
  if (kind === 'WORKSPACE') void loadWorkspaces();
  else scheduleSearch();
}

watch(entries, (values) => {
  if (values.length === 0) activeKey.value = undefined;
  else if (!values.some((entry) => entry.key === activeKey.value)) activeKey.value = values[0]?.key;
});
watch(
  () => props.open,
  (open) => {
    if (!open) {
      cancelSearch();
      return;
    }
    tab.value = 'ALL';
    query.value = '';
    selectionCommitted.value = false;
    dismissing.value = false;
    matchedSessions.value = undefined;
    files.value = [];
    symbols.value = [];
    activeKey.value = undefined;
    void loadWorkspaces();
  }
);
watch(searchText, scheduleSearch);
watch(tab, () => {
  activeKey.value = entries.value[0]?.key;
  scheduleSearch();
});
watch(
  [
    () => props.nodeId,
    () => props.workspaceId,
    () => props.filesReady,
    () => props.symbolsReady,
    sessionSearch
  ],
  scheduleSearch
);

function cancelSearch(): void {
  queryService.cancel();
}

function onDismissStart(): void {
  dismissing.value = true;
  // Abort immediately without changing the content or layout as the dialog fades out.
  queryService.cancel({ preserveStatus: true });
}

function onVisibilityChange(): void {
  if (dismissing.value) return;
  if (document.visibilityState === 'hidden') cancelSearch();
  else if (props.open) {
    void loadWorkspaces();
    scheduleSearch();
  }
}
let unregisterShortcuts: (() => void)[] = [];
onMounted(() => {
  const owner = () => input.value?.input?.closest('[role="dialog"]') ?? undefined;
  unregisterShortcuts = [
    consoleKeyboardShortcutService.register({
      command: 'quickOpen.choose',
      scope: 'overlay',
      priority: 130,
      owner: () => input.value?.input ?? undefined,
      keys: fileKeys.choose,
      when: () =>
        props.open &&
        !dismissing.value &&
        !selectionCommitted.value &&
        entries.value[activeIndex.value] !== undefined,
      execute: (event) => {
        choose(undefined, event.ctrlKey || event.metaKey);
        return 'HANDLED';
      }
    }),
    consoleKeyboardShortcutService.register({
      command: 'quickOpen.dismiss',
      scope: 'overlay',
      priority: 130,
      owner,
      keys: fileKeys.dismiss,
      when: () => props.open,
      execute: () => {
        dialog.value?.handleClose();
        return 'HANDLED';
      }
    })
  ];
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function')
    document.addEventListener('visibilitychange', onVisibilityChange);
});
onBeforeUnmount(() => {
  unregisterShortcuts.forEach((release) => release());
  queryService.dispose();
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function')
    document.removeEventListener('visibilitychange', onVisibilityChange);
});

function choose(entry = entries.value[activeIndex.value], external = false): void {
  if (entry === undefined || dismissing.value || selectionCommitted.value) return;
  if (
    (entry.kind === 'FILE' || entry.kind === 'SYMBOL') &&
    (entry.nodeId !== props.nodeId || entry.workspaceId !== props.workspaceId)
  )
    return;
  selectionCommitted.value = true;
  emit('close', true);
  if (entry.kind === 'FILE' || entry.kind === 'SYMBOL') {
    emit('openFile', entry.path, entry.line, entry.column, external);
    return;
  }
  if (entry.kind === 'SESSION') {
    void props.openSession(entry.sessionId);
    return;
  }
  void props.openWorkspace(entry.nodeId, entry.workspaceId);
}

function entryName(entry: QuickOpenCandidate): string {
  switch (entry.kind) {
    case 'WORKSPACE':
      return entry.workspaceLabel;
    case 'SESSION':
      return entry.title;
    case 'FILE':
      return entry.name;
    case 'SYMBOL':
      return entry.symbol;
  }
}

function entryContext(entry: QuickOpenCandidate): string | undefined {
  if (entry.kind === 'WORKSPACE') return entry.nodeLabel;
  if (entry.kind === 'SESSION') return entry.runner;
  if (entry.kind === 'SYMBOL') return entry.detail;
}

function overflowedEntryText(index: number): string | undefined {
  const labels = results.value?.children[index]?.querySelectorAll<HTMLElement>(
    '.entry-name, .entry-context, .entry-path'
  );
  if (!labels) return undefined;
  return (
    [...labels]
      .filter((label) => label.clientWidth > 0 && label.scrollWidth > label.clientWidth)
      .map((label) => label.textContent?.trim())
      .filter(Boolean)
      .join('\n') || undefined
  );
}

function highlightedPath(
  path: string,
  kind: QuickOpenCandidate['kind']
): readonly { readonly text: string; readonly matched: boolean }[] {
  const text = kind === 'FILE' ? fileSearchText.value : searchText.value;
  const terms = text.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const source = path.toLocaleLowerCase();
  const matched = new Set<number>();
  for (const term of terms) {
    let cursor = 0;
    const positions: number[] = [];
    for (const character of term) {
      const index = source.indexOf(character, cursor);
      if (index < 0) {
        positions.length = 0;
        break;
      }
      positions.push(index);
      cursor = index + 1;
    }
    for (const index of positions) matched.add(index);
  }
  const fragments: { text: string; matched: boolean }[] = [];
  for (let index = 0; index < path.length; index += 1) {
    const next = { text: path[index] ?? '', matched: matched.has(index) };
    const previous = fragments.at(-1);
    if (previous?.matched === next.matched) previous.text += next.text;
    else fragments.push(next);
  }
  return fragments;
}

function selectActiveEntry(key: string | undefined): void {
  activeKey.value = key;
  void nextTick(() => {
    results.value
      ?.querySelector<HTMLElement>('li[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  });
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'ArrowDown' && entries.value.length > 0) {
    event.preventDefault();
    selectActiveEntry(entries.value[(activeIndex.value + 1) % entries.value.length]?.key);
  } else if (event.key === 'ArrowUp' && entries.value.length > 0) {
    event.preventDefault();
    selectActiveEntry(
      entries.value[(activeIndex.value - 1 + entries.value.length) % entries.value.length]?.key
    );
  }
}
</script>

<template>
  <MarDialog
    v-if="open"
    ref="dialog"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    :model-value="open"
    :title="translate('generated.quickOpenDialog.quickOpen')"
    class="quick-open-dialog"
    width="min(680px, calc(100vw - 32px))"
    :show-close="false"
    @close="onDismissStart"
    @closed="emit('close')"
    @focus.once="input?.focus({ preventScroll: true })"
  >
    <div
      class="quick-open-tabs"
      role="group"
      :aria-label="translate('generated.quickOpenDialog.resultTypes')"
    >
      <MarCheckTag
        flat
        v-for="candidateTab in ['ALL', 'WORKSPACE', 'SESSION', 'FILE', 'SYMBOL'] as const"
        :key="candidateTab"
        :checked="tab === candidateTab"
        @change="tab = candidateTab"
      >
        {{
          translate(
            `generated.quickOpenDialog.${candidateTab.toLocaleLowerCase()}` as 'generated.quickOpenDialog.all'
          )
        }}
      </MarCheckTag>
    </div>
    <MarInput
      ref="input"
      v-model="query"
      class="quick-open-input mar-quick-filter"
      prefix-icon="search"
      :aria-label="translate('generated.quickOpenDialog.quickOpen')"
      :aria-controls="entries.length ? resultsId : undefined"
      :aria-activedescendant="entries.length ? `${resultsId}-${activeIndex}` : undefined"
      autocomplete="off"
      :placeholder="translate('generated.quickOpenDialog.enterANameOrPath')"
      @keydown="onKeydown"
    />
    <ul
      v-if="entries.length > 0"
      :id="resultsId"
      ref="results"
      :aria-label="translate('generated.quickOpenDialog.results')"
      class="quick-open-results mar-option-list"
      role="listbox"
    >
      <li
        v-for="(entry, index) in entries"
        :id="`${resultsId}-${index}`"
        :key="entry.key"
        role="option"
        :aria-selected="index === activeIndex"
      >
        <button
          type="button"
          v-tooltip="() => overflowedEntryText(index)"
          @click="choose(entry, $event.ctrlKey || $event.metaKey)"
        >
          <FileTypeIcon :name="entry.kind === 'SYMBOL' ? entry.path : entryName(entry)" />
          <span class="entry-main">
            <span class="entry-heading">
              <span class="entry-name">
                <span
                  v-for="(fragment, fragmentIndex) in highlightedPath(entryName(entry), entry.kind)"
                  :key="fragmentIndex"
                  :class="{ 'quick-open-match': fragment.matched }"
                  >{{ fragment.text }}</span
                >
              </span>
              <small v-if="entryContext(entry)" class="entry-context">{{
                entryContext(entry)
              }}</small>
            </span>
            <code v-if="entry.kind !== 'SESSION'" class="entry-path"
              ><span
                v-for="(fragment, fragmentIndex) in highlightedPath(entry.path, entry.kind)"
                :key="fragmentIndex"
                :class="{ 'quick-open-match': fragment.matched }"
                >{{ fragment.text }}</span
              ><span v-if="entry.kind === 'SYMBOL'"
                >:{{ entry.line }}{{ entry.column === undefined ? '' : `:${entry.column}` }}</span
              ></code
            >
          </span>
          <span class="entry-kind">{{
            translate(
              entry.kind === 'SYMBOL'
                ? entry.source === 'DEFINITION'
                  ? 'generated.quickOpenDialog.definition'
                  : 'generated.quickOpenDialog.reference'
                : entry.kind === 'FILE'
                  ? 'generated.quickOpenDialog.file'
                  : entry.kind === 'SESSION'
                    ? 'generated.quickOpenDialog.session'
                    : 'generated.quickOpenDialog.workspace'
            )
          }}</span>
        </button>
      </li>
    </ul>
    <!-- Announce both source feedback and the confirmed empty state in one region. -->
    <div
      class="quick-open-statuses"
      :class="{ 'has-status-notices': statusNotices.length > 0 }"
      role="status"
      aria-atomic="false"
    >
      <p v-if="emptyMessage" class="mar-region-status mar-region-status--list">
        {{ translate(emptyMessage) }}
      </p>
      <div
        v-for="notice in statusNotices"
        :key="notice.kind"
        class="quick-open-status"
        :data-source="notice.kind"
      >
        <span :class="{ 'mar-inline-loading': notice.phase === 'SEARCHING' }">
          <MarIcon v-if="notice.phase === 'SEARCHING'" name="loading-action" />
          <span>{{ translate(notice.label) }}: {{ statusText(notice) }}</span>
        </span>
        <span
          v-if="
            notice.status.truncated &&
            notice.phase !== 'READY' &&
            notice.phase !== 'SEARCHING' &&
            notice.phase !== 'LIMITED'
          "
        >
          {{ translate('generated.quickOpenDialog.incomplete') }}
        </span>
        <details v-if="notice.status.error !== undefined">
          <summary class="mar-disclosure-summary mar-disclosure-summary--inline">
            <MarIcon class="mar-disclosure-icon" name="chevron-right" />{{
              translate('generated.quickOpenDialog.details')
            }}
          </summary>
          <pre>{{ errorMessage(notice.status.error) }}</pre>
        </details>
        <MarButton
          v-if="notice.status.phase === 'FAILED' || notice.status.phase === 'TIMED_OUT'"
          link
          @click="retrySource(notice.kind)"
        >
          {{ translate('generated.quickOpenDialog.retry') }}
        </MarButton>
      </div>
    </div>
  </MarDialog>
</template>

<style scoped>
:global(.quick-open-dialog > .mar-ui-dialog__body) {
  display: flex;
  flex-direction: column;
}

.quick-open-tabs,
.quick-open-input {
  flex: none;
}

.quick-open-statuses {
  display: grid;
  align-content: start;
  flex: 0 1 auto;
  min-height: 0;
  max-height: min(40dvh, 20rem);
  overflow: auto;
  gap: 0.125rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
}

.quick-open-status {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.125rem 0.5rem;
}

.quick-open-statuses.has-status-notices {
  margin-top: 0.5rem;
}

.quick-open-statuses:has(details[open]) {
  min-height: min(2rem, 10dvh);
}

.quick-open-status pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.quick-open-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 0.125rem;
  padding-bottom: 0.25rem;
  border-bottom: 1px solid var(--mar-border-subtle);
  margin-bottom: 0.25rem;
}
.quick-open-tabs .mar-ui-check-tag {
  flex: none;
  min-width: 24px;
  padding-inline: clamp(0.25rem, 3vw - 0.375rem, 0.5rem);
  font-size: var(--mar-font-size-navigation);
}
.quick-open-results {
  display: grid;
  align-content: start;
  flex: 0 1 auto;
  min-height: 0;
  gap: 0.125rem;
  max-height: min(48vh, 360px);
  margin: 0.4rem 0 0;
  padding: 0;
  overflow: auto;
  list-style: none;
}
@media (hover: hover) {
  .quick-open-results li button:hover {
    background: var(--mar-ui-overlay-row-hover, var(--mar-fill-row-hover));
  }
}
.quick-open-results li:not([aria-selected='true']) button:active {
  background: var(--mar-ui-overlay-row-hover, var(--mar-fill-row-hover));
}
.quick-open-results li[aria-selected='true'] button,
.quick-open-results li[aria-selected='true'] button:hover {
  background: var(--mar-fill-selection);
  color: var(--mar-text-primary);
}
.quick-open-results button {
  display: grid;
  min-block-size: var(--mar-ui-menu-row-height);
  width: 100%;
  grid-template-columns: max-content minmax(0, 1fr) max-content;
  align-items: center;
  gap: var(--mar-ui-menu-row-gap);
  border: 0;
  border-radius: var(--mar-radius-selection);
  padding: 0.25rem var(--mar-ui-menu-row-padding);
  background: transparent;
  color: var(--mar-text-primary);
  font: inherit;
  font-size: var(--mar-font-size-body);
  line-height: 1.35;
  cursor: pointer;
  text-align: left;
}
.quick-open-results button:focus-visible {
  outline-offset: -2px;
}
.entry-main {
  min-width: 0;
  display: grid;
}
.entry-heading {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  min-width: 0;
}
.entry-name,
.entry-context,
.entry-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.entry-name {
  font-weight: 400;
}
.entry-context,
.entry-path,
.entry-kind {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.entry-context {
  flex: 0 0 auto;
  max-width: 40%;
}
.entry-path {
  font-family: var(--mar-font-mono);
}
.quick-open-match {
  color: var(--mar-text-primary);
  text-decoration: underline;
  text-underline-offset: 0.14em;
}
@media (forced-colors: active) {
  .quick-open-results
    li[aria-selected='true']
    button:is(:not(:focus-visible), [data-mar-quiet-focus]) {
    outline: 1px solid Highlight;
    outline-offset: -2px;
  }
}
</style>
