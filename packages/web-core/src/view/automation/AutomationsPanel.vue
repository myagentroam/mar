<script setup lang="ts">
import { isConversationAutomationScope } from '@myagentroam/protocol';
import {
  computed,
  nextTick,
  onBeforeUnmount,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch
} from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarInput } from '@myagentroam/mar-ui/input';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { MarTag } from '@myagentroam/mar-ui/tag';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MANAGEMENT_DEFAULT_LIMIT } from '@myagentroam/protocol';
import ManagementReadFailure from '../settings/ManagementReadFailure.vue';
import { createListReadFeedback } from '../../service/management-page-feedback.js';
import { errorCode, isAccessDenied } from '../../util/api-error.js';
import { errorSummary } from '../../util/error-presentation.js';
import { managementDateTime } from '../../util/time-presentation.js';
import { runStatusLabel } from '../../util/session-presentation.js';
import { translate } from '../../service/locale-preference-service.js';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { createAutomationSessionTitles } from '../../service/automation-session-titles.js';
import {
  affectsAutomationSource,
  automationClient,
  type AutomationCardSummary,
  type AutomationDetail,
  type AutomationInvalidation,
  type AutomationNode,
  type AutomationRun,
  type AutomationRunDetail,
  type AutomationRequest,
  type AutomationRunReceipt,
  type AutomationScope,
  type AutomationSource,
  type AutomationSessionScope,
  type AutomationKey,
  type AutomationLink,
  type AutomationWorkspaceOption
} from '../../service/automation-client.js';
import AutomationCard from './AutomationCard.vue';
import AutomationEditor from './AutomationEditor.vue';
import AutomationRunHistory from './AutomationRunHistory.vue';
import AutomationWorkspaceFilter from './AutomationWorkspaceFilter.vue';
import ManagementPagination from '../settings/ManagementPagination.vue';
import type {
  AutomationOwnership,
  AutomationSection,
  AutomationSessionContext
} from './automation-navigation.js';

// Owns task cards and modal selection. History owns its paged reads; the editor owns its draft.
const props = defineProps<{
  request: AutomationRequest;
  section: AutomationSection;
  ownership?: AutomationOwnership | undefined;
  mobile?: boolean;
  session?: AutomationSessionContext | undefined;
  linkedTask?: AutomationLink | undefined;
  invalidation?: AutomationInvalidation | undefined;
}>();
const emit = defineEmits<{
  openTarget: [target: AutomationSessionScope];
  showAllSchedules: [];
  'update:ownership': [ownership: AutomationOwnership];
}>();
const client = automationClient(props.request);
const panelTitleId = useId();
const searchId = useId();
const msg = (key: string, args?: Record<string, number | string>) =>
  translate(`generated.automation.${key}`, args);
const sessionContext = computed(() => (props.section === 'history' ? undefined : props.session));
const sessionScope = computed(() => sessionContext.value?.scope);
// A fixed session includes all its authorized tasks regardless of the global ownership filter.
const mineOnly = computed(() => !sessionScope.value && props.ownership !== 'all');
const chatScope = computed(() =>
  isConversationAutomationScope(sessionScope.value?.workspaceId ?? '')
);
const canCreateChat = ref(false);
const title = computed(() =>
  msg(chatScope.value ? 'chatTitle' : sessionContext.value ? 'sessionTitle' : props.section)
);
const summary = computed(() =>
  sessionContext.value
    ? msg(chatScope.value ? 'currentChat' : 'currentSession', { name: sessionContext.value.title })
    : msg(
        props.section === 'history'
          ? 'historySummary'
          : source.value === 'chat'
            ? 'createChatHint'
            : mineOnly.value
              ? 'mineSummary'
              : 'allSummary'
      )
);
const tasks = ref<AutomationCardSummary[]>([]);
const globalNodes = shallowRef<AutomationNode[]>();
const sessionNodes = shallowRef<{ scope: AutomationSessionScope; nodes: AutomationNode[] }>();
const nodes = computed(() => {
  const scope = sessionScope.value;
  if (!scope) return globalNodes.value;
  const confirmed = sessionNodes.value;
  return confirmed?.scope === scope ? confirmed.nodes : undefined;
});
const canCreate = computed(() =>
  chatScope.value
    ? !!nodes.value && canCreateChat.value
    : nodes.value?.some((node) => node.connected && node.supported !== false) === true
);
const source = ref<AutomationSource>('all');
const search = ref('');
const taskName = ref('');
function applySearch() {
  taskName.value = search.value.trim();
}
watch(search, (value, _, onCleanup) => {
  if (!value.trim()) return applySearch();
  const timer = setTimeout(applySearch, 250);
  onCleanup(() => clearTimeout(timer));
});
const workspace = shallowRef<AutomationScope>();
const workspaces = shallowRef<AutomationWorkspaceOption[]>([]);
const page = ref(1);
const pageSize = ref(MANAGEMENT_DEFAULT_LIMIT);
const total = ref(0);
const hasMore = ref(false);
const failure = shallowRef<{ error: unknown; page: number; incremental: boolean }>();
const loading = ref(false);
const manualRefresh = ref(false);
const loadingMore = ref(false);
const feedback = createListReadFeedback();
const selectedTask = shallowRef<AutomationKey>();
const historyView = useTemplateRef('historyView');
type OccurrenceKey = Pick<AutomationRun, 'nodeId' | 'workspaceId' | 'taskId' | 'occurrenceId'>;
const selectedOccurrence = shallowRef<OccurrenceKey>();
const occurrence = shallowRef<AutomationRunDetail>();
const detailFailure = shallowRef<unknown>();
const detailLoading = ref(false);
const runReceipt = shallowRef<AutomationRunReceipt>();
const editor = shallowRef<
  | {
      key: AutomationKey;
      detail: AutomationDetail;
      readonly sessionTitle: string | undefined;
      invoker?: HTMLElement;
    }
  | 'new'
>();
let listRead: AbortController | undefined;
let detailRead: AbortController | undefined;
let refresh: ReturnType<typeof setTimeout> | undefined;
const identity = ({ nodeId, workspaceId, id }: AutomationKey) =>
  JSON.stringify([nodeId, workspaceId, id]);
const context = computed(() =>
  JSON.stringify([
    props.section,
    mineOnly.value,
    taskName.value,
    source.value,
    sessionScope.value ?? workspace.value,
    props.mobile === true
  ])
);
const date = (time: number | null) =>
  time === null ? msg('notRecorded') : managementDateTime(time);

const titles = createAutomationSessionTitles(client);

function clearList() {
  titles.reset();
  tasks.value = [];
  page.value = 1;
  total.value = 0;
  hasMore.value = false;
  failure.value = undefined;
  feedback.reset();
}
async function load(next: number, mode: 'reset' | 'background' | 'manual' | 'page' = 'page') {
  if (props.section === 'history') return;
  if ((mode === 'page' || mode === 'manual') && loading.value) return;
  cancelRefresh();
  listRead?.abort();
  const read = new AbortController();
  listRead = read;
  if (mode === 'reset') clearList();
  const incremental = props.mobile === true && next > 1;
  loadingMore.value = incremental;
  manualRefresh.value = mode === 'manual' && feedback.ready.value;
  loading.value = true;
  const fixedSession = sessionScope.value;
  const target = fixedSession ?? workspace.value;
  const filters = {
    ...(taskName.value ? { q: taskName.value } : {}),
    mine: mineOnly.value,
    source: source.value,
    ...(target ? { target } : {})
  };
  const readContext = context.value;
  const current = () => !read.signal.aborted && readContext === context.value;
  let requestPage = next;
  let append = props.mobile === true && next > 1;
  try {
    let result = await client.list({ ...filters, page: requestPage }, read.signal);
    if (!current()) return;
    if (append && result.page < requestPage) {
      requestPage = 1;
      append = false;
      if (result.page !== 1) result = await client.list({ ...filters, page: 1 }, read.signal);
      if (!current()) return;
    }
    const start = append ? tasks.value.length : 0;
    if (append) {
      const seen = new Set(tasks.value.map(identity));
      tasks.value = [...tasks.value, ...result.items.filter((task) => !seen.has(identity(task)))];
    } else {
      if (mode !== 'reset') titles.reset();
      tasks.value = result.items;
    }
    titles.load(tasks.value.slice(start), sessionContext.value);
    canCreateChat.value = result.canCreateConversation === true;
    if (fixedSession) sessionNodes.value = { scope: fixedSession, nodes: result.nodes };
    else if (!target) globalNodes.value = result.nodes;
    if (result.workspaces) workspaces.value = result.workspaces;
    page.value = result.page;
    pageSize.value = result.pageSize;
    total.value = result.total;
    hasMore.value = result.hasMore;
    failure.value = undefined;
    feedback.succeeded();
  } catch (error) {
    if (!current()) return;
    if (isAccessDenied(error)) {
      clearList();
      closeDetail();
      canCreateChat.value = false;
      if (fixedSession) sessionNodes.value = undefined;
      else globalNodes.value = undefined;
      workspaces.value = [];
    }
    if (!feedback.ready.value || mode === 'manual') feedback.rejected(error);
    else if (mode === 'page') failure.value = { error, page: requestPage, incremental };
  } finally {
    if (current()) {
      loading.value = false;
      manualRefresh.value = false;
    }
  }
}
const reload = () => load(1, 'background');
const refreshTasks = () => load(1, 'manual');
const loadMore = () => {
  if (hasMore.value && !failure.value) void load(page.value + 1);
};
const retry = () => {
  if (failure.value) void load(failure.value.page);
};
function resetRecord() {
  detailRead?.abort();
  selectedOccurrence.value = undefined;
  occurrence.value = undefined;
  detailFailure.value = undefined;
  detailLoading.value = false;
  runReceipt.value = undefined;
}
function closeDetail() {
  resetRecord();
  selectedTask.value = undefined;
  editor.value = undefined;
}
watch([() => props.section, sessionScope], () => {
  search.value = '';
  taskName.value = '';
  source.value = 'all';
  workspace.value = undefined;
});
// A delayed name search or a layout change must not dismiss an open editor.
watch([() => props.section, mineOnly, sessionScope, source, workspace], closeDetail);
// The creation catalog belongs to the scope instance, even when the pagination key is unchanged.
watch(
  [context, sessionScope],
  () => {
    cancelRefresh();
    listRead?.abort();
    if (props.section === 'history') {
      titles.reset();
      loading.value = false;
    } else void load(1, 'reset');
  },
  { immediate: true }
);
watch(
  () => props.invalidation,
  (change) => {
    if (!change) return;
    const matches = (scope: AutomationScope) =>
      (!change.nodeId || change.nodeId === scope.nodeId) &&
      (!change.workspaceId || change.workspaceId === scope.workspaceId);
    const open =
      selectedTask.value ??
      selectedOccurrence.value ??
      (editor.value === 'new' ? sessionScope.value : editor.value?.key);
    // Dialogs follow their target scope, independently of the current list filter.
    if (change.verify && open && matches(open)) closeDetail();
    if (!affectsAutomationSource(source.value, change)) return;
    const bound = sessionScope.value ?? workspace.value;
    if (props.section === 'history' || (bound && !matches(bound))) return;
    cancelRefresh();
    refresh = setTimeout(reload, 120);
  }
);
function cancelRefresh() {
  clearTimeout(refresh);
  refresh = undefined;
}
onBeforeUnmount(() => {
  cancelRefresh();
  listRead?.abort();
  titles.reset();
  detailRead?.abort();
});

async function openTask(
  key: AutomationKey & Partial<Pick<AutomationCardSummary, 'sessionId' | 'sessionTitle'>>,
  proposalId?: string
) {
  const active = globalThis.document?.activeElement;
  const invoker =
    active && active instanceof HTMLElement && active !== active.ownerDocument.body
      ? active
      : undefined;
  closeDetail();
  selectedTask.value = key;
  const read = new AbortController();
  detailRead = read;
  detailLoading.value = true;
  try {
    let detail = await client.detail(key, read.signal);
    if (!read.signal.aborted) {
      if (proposalId !== undefined) {
        const proposal = detail.proposals.find((item) => item.id === proposalId);
        if (proposal === undefined) throw new Error('SCHEDULE_NOT_FOUND');
        detail = { ...detail, proposals: [proposal] };
      }
      selectedTask.value = undefined;
      editor.value = {
        key,
        detail,
        // A refresh can replace the card while its title is still pending.
        get sessionTitle() {
          const { sessionId } = detail.task;
          if (!sessionId) return undefined;
          const current = tasks.value.find(
            (item) =>
              item.nodeId === key.nodeId &&
              item.workspaceId === key.workspaceId &&
              item.sessionId === sessionId
          );
          return (
            current?.sessionTitle ??
            (key.sessionId === sessionId ? (key.sessionTitle ?? undefined) : undefined)
          );
        },
        ...(invoker ? { invoker } : {})
      };
    }
  } catch (error) {
    if (!read.signal.aborted) {
      detailFailure.value = error;
      if (errorCode(error) === 'SCHEDULE_NOT_FOUND' || errorCode(error) === 'WORKSPACE_NOT_FOUND')
        void reload();
    }
  } finally {
    if (!read.signal.aborted) detailLoading.value = false;
  }
}
function dismissDetail() {
  // A record opened from the editor is a child layer, not a replacement for its draft.
  if (editor.value && selectedOccurrence.value) resetRecord();
  else closeDetail();
}
function closeEditor() {
  const invoker = editor.value === 'new' ? undefined : editor.value?.invoker;
  closeDetail();
  // The loading and loaded dialogs are different layers, so restore the original invoker.
  if (invoker) void nextTick(() => invoker.isConnected && invoker.focus({ preventScroll: true }));
}
async function openOccurrence(item: OccurrenceKey) {
  resetRecord();
  selectedOccurrence.value = item;
  const read = new AbortController();
  detailRead = read;
  detailLoading.value = true;
  try {
    const result = await client.occurrence(item, read.signal);
    if (read.signal.aborted) return;
    if (result.taskId !== item.taskId) throw new Error('SCHEDULE_NOT_FOUND');
    occurrence.value = result;
    if (result.run !== null) {
      const receipt = isConversationAutomationScope(item.workspaceId)
        ? { id: result.run.runId, status: result.state }
        : await client.runReceipt(item, result.run, read.signal);
      if (!read.signal.aborted) runReceipt.value = receipt;
    }
  } catch (error) {
    if (!read.signal.aborted) {
      detailFailure.value = error;
      if (errorCode(error) === 'SCHEDULE_NOT_FOUND' || errorCode(error) === 'WORKSPACE_NOT_FOUND')
        void historyView.value?.reload();
    }
  } finally {
    if (!read.signal.aborted) detailLoading.value = false;
  }
}
function openRunSession() {
  const item = selectedOccurrence.value;
  const run = occurrence.value?.run;
  // The receipt identifies a historical Run, not the destination pane's active Run.
  if (item && run && runReceipt.value)
    emit('openTarget', {
      nodeId: item.nodeId,
      workspaceId: item.workspaceId,
      sessionId: run.sessionId
    });
}
function reasonLabel(code: string): string {
  const key = `errors.${code}`;
  const localized = translate(key);
  return localized === key ? msg('reasonUnavailable') : localized;
}
function changed() {
  closeDetail();
  void reload();
}
watch(
  () => props.linkedTask,
  (task) => {
    if (!task) return;
    if (task.reference.kind === 'proposal') void openTask(task, task.reference.id);
    else {
      closeDetail();
      void openOccurrence({
        nodeId: task.nodeId,
        workspaceId: task.workspaceId,
        taskId: task.id,
        occurrenceId: task.reference.id
      });
    }
  },
  { immediate: true }
);
</script>

<template>
  <section
    class="schedule-panel"
    :class="{ 'schedule-panel--tasks': section !== 'history' }"
    :aria-labelledby="panelTitleId"
  >
    <header>
      <h2 :id="panelTitleId" class="mar-settings-page-title">{{ title }}</h2>
      <p class="mar-settings-page-summary">{{ summary }}</p>
    </header>
    <AutomationRunHistory
      v-if="section === 'history'"
      ref="historyView"
      :client="client"
      :mobile="mobile === true"
      :invalidation="invalidation"
      @open="openOccurrence"
      @access-lost="resetRecord"
    />
    <template v-else>
      <div
        v-if="!sessionContext"
        class="schedule-filters mar-management-tools"
        role="search"
        :aria-label="msg('filters')"
      >
        <div class="schedule-search mar-management-list">
          <div class="mar-resource-filters">
            <div class="mar-filter-field">
              <label :for="searchId">{{ $t('common.filterLabel', { label: msg('name') }) }}</label>
              <MarInput
                :id="searchId"
                v-model="search"
                clearable
                :maxlength="160"
                :clear-icon="marIcon('clear-input')"
                :placeholder="msg('searchTasks')"
                @keydown.enter="!$event.isComposing && applySearch()"
              />
            </div>
          </div>
        </div>
        <AutomationWorkspaceFilter
          v-model="workspace"
          v-model:source="source"
          :workspaces="workspaces"
        />
        <div v-if="source !== 'chat'" class="scope-filter">
          <span>{{ $t('common.filterLabel', { label: msg('taskScope') }) }}</span>
          <MarSegmented
            :label="msg('taskScope')"
            :model-value="props.ownership ?? 'owned'"
            :options="[
              { value: 'owned', label: msg('onlyMine') },
              { value: 'all', label: msg('allVisible') }
            ]"
            @update:model-value="emit('update:ownership', $event)"
          />
        </div>
      </div>
      <div class="schedule-toolbar">
        <MarButton
          v-if="sessionContext"
          :icon="marIcon('automation')"
          @click="emit('showAllSchedules')"
          >{{ msg('showAllSchedules') }}</MarButton
        >
        <MarButton
          :icon="marIcon('refresh')"
          :disabled="loading"
          :loading="manualRefresh"
          @click="refreshTasks"
          >{{ msg('refresh') }}</MarButton
        >
        <MarButton
          v-if="sessionContext || source !== 'chat'"
          :class="{ 'schedule-create--pending': nodes === undefined }"
          type="primary"
          :icon="marIcon('plus')"
          :disabled="!canCreate"
          @click="editor = 'new'"
          >{{ msg('create') }}</MarButton
        >
      </div>
      <ManagementReadFailure
        v-if="feedback.failed.value"
        :retrying="loading"
        @retry="refreshTasks"
      />
      <div
        v-else-if="loading && !feedback.ready.value"
        class="mar-page-loading-state"
        role="progressbar"
        :aria-label="$t('common.loading')"
      >
        <MarBusyIndicator />
      </div>
      <template v-else>
        <ManagementReadFailure
          v-if="failure && !failure.incremental"
          :retrying="loading"
          @retry="retry"
        />
        <p v-if="!tasks.length && !failure" class="panel-empty">
          {{
            msg(
              taskName
                ? 'noMatchingTasks'
                : chatScope
                  ? 'emptyChat'
                  : sessionContext
                    ? 'emptySessionTasks'
                    : 'emptyTasks'
            )
          }}
        </p>
        <ul v-else-if="tasks.length" class="cards" :aria-label="msg('tasks')" :aria-busy="loading">
          <AutomationCard
            v-for="item in tasks"
            :key="identity(item)"
            :task="item"
            @edit="openTask(item)"
            @open-target="emit('openTarget', $event)"
          />
        </ul>
      </template>
      <ManagementPagination
        surface="user"
        v-if="tasks.length"
        class="schedule-pagination"
        :page="page"
        :page-size="pageSize"
        :total="total"
        :mobile="mobile === true"
        :mobile-visible-count="tasks.length"
        :loading="loading"
        :loading-more="loadingMore"
        :failed="failure !== undefined"
        :incremental-failed="failure?.incremental === true"
        :error="failure?.error"
        :has-more="hasMore"
        :context-key="context"
        @page="load"
        @load-more="loadMore"
        @retry="retry"
      />
    </template>
    <AutomationEditor
      v-if="editor"
      :client="client"
      :nodes="nodes ?? []"
      :locked-session="editor === 'new' ? sessionContext : undefined"
      :editing="editor === 'new' ? undefined : editor"
      @close="closeEditor"
      @changed="changed"
    >
      <template #history="{ task }">
        <AutomationRunHistory
          ref="historyView"
          :client="client"
          :mobile="mobile === true"
          :task="task"
          :invalidation="invalidation"
          @open="openOccurrence"
          @access-lost="resetRecord"
        />
      </template>
    </AutomationEditor>
    <MarDialog
      v-if="selectedTask || selectedOccurrence"
      :model-value="true"
      :title="selectedOccurrence ? msg('occurrence') : msg('title')"
      width="min(720px, calc(100vw - 32px))"
      @update:model-value="(open) => !open && dismissDetail()"
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
    >
      <div>
        <p v-if="detailFailure" role="alert">
          {{ errorSummary(detailFailure, msg('loadFailed')) }}
        </p>
        <div
          v-else-if="detailLoading"
          class="mar-page-loading-state"
          role="progressbar"
          :aria-label="$t('common.loading')"
        >
          <MarBusyIndicator />
        </div>
        <template v-else-if="occurrence">
          <h3>{{ occurrence.name ?? occurrence.taskId }}</h3>
          <MarTag>{{ msg(`state.${occurrence.state}`) }}</MarTag>
          <MarDescriptions class="occurrence-facts" :column="1" border>
            <MarDescriptionsItem :label="msg('triggerSource')">{{
              occurrence.webhookChannel === 'github'
                ? 'GitHub'
                : occurrence.webhookChannel === 'gitlab'
                  ? 'GitLab'
                  : msg('scheduledTrigger')
            }}</MarDescriptionsItem>
            <MarDescriptionsItem :label="msg('dueAt')">{{
              date(occurrence.dueAt)
            }}</MarDescriptionsItem>
            <MarDescriptionsItem :label="msg('actualStart')">{{
              date(occurrence.startedAt)
            }}</MarDescriptionsItem>
            <MarDescriptionsItem :label="msg('actualEnd')">{{
              date(occurrence.endedAt)
            }}</MarDescriptionsItem>
            <MarDescriptionsItem
              v-if="occurrence.startedAt !== null && occurrence.endedAt !== null"
              :label="msg('duration')"
            >
              {{
                msg('seconds', {
                  count: Math.max(0, Math.round((occurrence.endedAt - occurrence.startedAt) / 1000))
                })
              }}
            </MarDescriptionsItem>
            <MarDescriptionsItem v-if="occurrence.reason" :label="msg('reason')">
              {{ reasonLabel(occurrence.reason) }}
            </MarDescriptionsItem>
            <MarDescriptionsItem v-if="runReceipt" :label="msg('originalRun')">
              {{ runStatusLabel(runReceipt.status) }} · <code>{{ runReceipt.id }}</code>
            </MarDescriptionsItem>
          </MarDescriptions>
          <h4>{{ msg('promptSnapshot') }}</h4>
          <p class="snapshot">{{ occurrence.snapshot?.objective ?? msg('notRecorded') }}</p>
        </template>
      </div>
      <template #footer>
        <MarButton v-if="runReceipt" type="primary" @click="openRunSession">{{
          msg(
            isConversationAutomationScope(selectedOccurrence?.workspaceId ?? '')
              ? 'openChat'
              : 'openRun'
          )
        }}</MarButton>
        <MarButton @click="dismissDetail">{{ msg('close') }}</MarButton>
      </template>
    </MarDialog>
  </section>
</template>

<style scoped>
.schedule-panel {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-inline-size: 0;
  min-block-size: 0;
  overflow: auto;
  overflow-anchor: none;
  gap: 12px;
  padding: 0.875rem 1rem;
  background: var(--mar-bg-panel);
  color: var(--mar-text-primary);
}
.schedule-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.schedule-toolbar .mar-ui-button + .mar-ui-button {
  margin-inline-start: 0;
}
@media (max-width: 767px) {
  .schedule-panel {
    padding: 0.75rem;
  }
}
.schedule-panel--tasks {
  background: var(--mar-bg-page);
}
.schedule-panel--tasks
  > :is(
    header,
    .schedule-filters,
    .schedule-toolbar,
    .cards,
    .notice,
    .panel-empty,
    .schedule-pagination,
    .mar-page-loading-state
  ) {
  max-inline-size: 1560px;
}
.schedule-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}
.schedule-search {
  inline-size: min(100%, 324px);
}
.schedule-filters .mar-filter-field {
  align-items: center;
  gap: 6px;
}
.mar-filter-field > label {
  font-size: var(--mar-font-size-detail);
  font-weight: inherit;
  color: var(--mar-text-secondary);
  white-space: nowrap;
}
.scope-filter {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--mar-font-size-detail);
  color: var(--mar-text-secondary);
  white-space: nowrap;
}
.schedule-create--pending {
  visibility: hidden;
}
.schedule-panel--tasks .schedule-pagination {
  background: transparent;
}
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 420px), 1fr));
  gap: 1rem;
  padding: 0;
  margin: 0;
  list-style: none;
}
.occurrence-facts {
  margin: 0.75rem 0;
}
.notice,
.panel-empty {
  margin: 0;
  color: var(--mar-text-secondary);
}
.snapshot {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
