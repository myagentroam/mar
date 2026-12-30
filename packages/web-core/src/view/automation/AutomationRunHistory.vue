<script setup lang="ts">
import { isConversationAutomationScope } from '@myagentroam/protocol';
import { onBeforeUnmount, ref, shallowRef, toRef, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MANAGEMENT_DEFAULT_LIMIT } from '@myagentroam/protocol';
import { translate } from '../../service/locale-preference-service.js';
import {
  affectsAutomationSource,
  automationClient,
  type AutomationInvalidation,
  type AutomationRun,
  type AutomationScope,
  type AutomationSource,
  type AutomationKey,
  type AutomationWorkspaceOption
} from '../../service/automation-client.js';
import ManagementReadFailure from '../settings/ManagementReadFailure.vue';
import { isAccessDenied } from '../../util/api-error.js';
import {
  createListReadFeedback,
  watchManagementPageFailure
} from '../../service/management-page-feedback.js';
import { managementDateTime } from '../../util/time-presentation.js';
import ManagementPagination from '../settings/ManagementPagination.vue';
import AutomationWorkspaceFilter from './AutomationWorkspaceFilter.vue';

// Owns one paged history query. The panel owns the task scope and occurrence detail.
const props = defineProps<{
  client: ReturnType<typeof automationClient>;
  mobile: boolean;
  task?: AutomationKey;
  invalidation?: AutomationInvalidation | undefined;
}>();
const emit = defineEmits<{ open: [record: AutomationRun]; accessLost: [] }>();
const msg = (key: string, args?: Record<string, number>) =>
  translate(`generated.automation.${key}`, args);
const source = ref<AutomationSource>('all');
const workspace = shallowRef<AutomationScope>();
const workspaces = shallowRef<AutomationWorkspaceOption[]>([]);
const rows = shallowRef<(AutomationRun & { key: string })[]>([]);
const page = ref(1);
const pageSize = ref(MANAGEMENT_DEFAULT_LIMIT);
const total = ref(0);
const hasMore = ref(false);
const unavailable = ref<string[]>([]);
const failure = shallowRef<{ error: unknown; retryPage: number; incremental: boolean }>();
watchManagementPageFailure({ failure, mobileViewport: toRef(props, 'mobile') });
const feedback = createListReadFeedback();
const loading = ref(false);
const background = ref(false);
const appending = ref(false);
let request: AbortController | undefined;
let refresh: ReturnType<typeof setTimeout> | undefined;

function clearRows() {
  failure.value = undefined;
  feedback.reset();
  rows.value = [];
  page.value = 1;
  total.value = 0;
  hasMore.value = false;
  unavailable.value = [];
}

async function load(
  target: number,
  mode: 'reset' | 'background' | 'refresh' | 'page' | 'append' = 'page'
) {
  if (mode !== 'reset' && mode !== 'background' && loading.value) return;
  const incremental = mode === 'append';
  if (mode === 'reset' || mode === 'refresh') clearTimeout(refresh);
  request?.abort();
  const read = new AbortController();
  request = read;
  loading.value = true;
  background.value = mode === 'background' && feedback.ready.value;
  appending.value = incremental;
  if (mode === 'reset') clearRows();
  let requestPage = target;
  let appendPage = incremental && target > 1;
  try {
    const filters = props.task
      ? { task: props.task }
      : { source: source.value, ...(workspace.value ? { workspace: workspace.value } : {}) };
    let result = await props.client.history({ ...filters, page: requestPage }, read.signal);
    if (read.signal.aborted) return;
    if (appendPage && result.page < target) {
      requestPage = 1;
      appendPage = false;
      if (result.page !== 1)
        result = await props.client.history({ ...filters, page: requestPage }, read.signal);
      if (read.signal.aborted) return;
    }
    const items = result.items.map((item) => ({
      ...item,
      key: JSON.stringify([item.nodeId, item.occurrenceId])
    }));
    if (appendPage) {
      const seen = new Set(rows.value.map((item) => item.key));
      rows.value = [...rows.value, ...items.filter((item) => !seen.has(item.key))];
    } else rows.value = items;
    if (result.workspaces) workspaces.value = result.workspaces;
    unavailable.value = result.unavailableNodeIds;
    page.value = result.page;
    pageSize.value = result.pageSize;
    total.value = result.total;
    hasMore.value = result.hasMore;
    failure.value = undefined;
    feedback.succeeded();
  } catch (error) {
    if (!read.signal.aborted) {
      if (isAccessDenied(error)) {
        clearRows();
        emit('accessLost');
        workspaces.value = [];
      }
      if (!feedback.ready.value || mode === 'refresh') feedback.rejected(error);
      else if (mode !== 'background')
        failure.value = { error, retryPage: requestPage, incremental };
    }
  } finally {
    if (!read.signal.aborted) loading.value = false;
  }
}

const reload = () => load(1, 'background');
const loadMore = () => {
  if (hasMore.value && !failure.value) void load(page.value + 1, 'append');
};
const retry = () => {
  if (failure.value?.incremental) void load(failure.value.retryPage, 'append');
};
const openRecord = (record: AutomationRun) => emit('open', record);
function openRow(record: AutomationRun, _column: unknown, event: MouseEvent) {
  // Give the detail view the same focus return target for pointer and keyboard entry.
  if (event.currentTarget instanceof Element) {
    event.currentTarget
      .closest('tr')
      ?.querySelector<HTMLButtonElement>('[data-history-record-trigger]')
      ?.focus({ preventScroll: true });
  }
  openRecord(record);
}
watch([source, workspace, () => props.mobile], () => load(1, 'reset'), { immediate: true });
watch(
  () => props.invalidation,
  (change) => {
    if (!change || change.connectionOnly) return;
    if (!affectsAutomationSource(source.value, change)) return;
    const scope = props.task ?? workspace.value;
    if (scope && change.nodeId && scope.nodeId !== change.nodeId) return;
    if (scope && change.workspaceId && scope.workspaceId !== change.workspaceId) return;
    clearTimeout(refresh);
    refresh = setTimeout(reload, 120);
  }
);
onBeforeUnmount(() => {
  clearTimeout(refresh);
  request?.abort();
});
defineExpose({ reload });
</script>

<template>
  <div class="execution-history">
    <div v-if="!task" class="history-filters mar-management-tools">
      <AutomationWorkspaceFilter
        v-model="workspace"
        v-model:source="source"
        :workspaces="workspaces"
      />
    </div>
    <div class="history-toolbar">
      <MarButton :icon="marIcon('refresh')" :disabled="loading" @click="load(1, 'refresh')">{{
        msg('refresh')
      }}</MarButton>
    </div>
    <p v-if="unavailable.length" class="notice" role="status">
      {{ msg('partial', { count: unavailable.length }) }}
    </p>
    <MarTable
      v-if="rows.length || loading || !unavailable.length"
      class="clickable-rows"
      :data="rows"
      row-key="key"
      :aria-label="msg('historyTable')"
      :aria-busy="loading"
      @row-click="openRow"
    >
      <MarTableColumn :label="task ? msg('dueAt') : msg('name')" :min-width="task ? 185 : 150">
        <template #default="{ row }">
          <MarButton link data-history-record-trigger @click.stop="openRecord(row)">{{
            task ? managementDateTime(row.dueAt) : (row.name ?? row.taskId)
          }}</MarButton>
        </template>
      </MarTableColumn>
      <MarTableColumn v-if="!task" :label="msg('node')" min-width="125"
        ><template #default="{ row }">{{ row.nodeName || '—' }}</template></MarTableColumn
      >
      <MarTableColumn v-if="!task" :label="msg('source')" min-width="160"
        ><template #default="{ row }">{{
          isConversationAutomationScope(row.workspaceId)
            ? msg('chatSource')
            : msg('workSource') + ' · ' + row.workspaceName
        }}</template></MarTableColumn
      >
      <MarTableColumn v-if="!task" :label="msg('dueAt')" min-width="185">
        <template #default="{ row }">{{ managementDateTime(row.dueAt) }}</template>
      </MarTableColumn>
      <MarTableColumn :label="msg('triggerSource')" min-width="102">
        <template #default="{ row }">{{
          row.webhookChannel === 'github'
            ? 'GitHub'
            : row.webhookChannel === 'gitlab'
              ? 'GitLab'
              : msg('scheduledTrigger')
        }}</template>
      </MarTableColumn>
      <MarTableColumn :label="msg('historyStatus')" min-width="108">
        <template #default="{ row }"
          ><MarTag>{{ msg(`state.${row.state}`) }}</MarTag></template
        >
      </MarTableColumn>
      <template v-if="loading && !appending && !background && !feedback.failed.value" #loading>
        <span role="progressbar" :aria-label="$t('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator"
        /></span>
      </template>
      <template #empty>
        <ManagementReadFailure
          v-if="feedback.failed.value"
          :retrying="loading"
          @retry="load(1, 'refresh')"
        />
        <template v-else-if="!failure">{{ msg('emptyHistory') }}</template>
      </template>
    </MarTable>
    <ManagementPagination
      surface="user"
      v-if="rows.length"
      :page="page"
      :page-size="pageSize"
      :total="total"
      :mobile="mobile"
      :mobile-visible-count="rows.length"
      :loading="loading"
      :loading-more="appending"
      :failed="failure !== undefined"
      :incremental-failed="failure?.incremental === true"
      :error="failure?.error"
      :has-more="hasMore"
      :context-key="JSON.stringify([source, workspace, mobile])"
      @page="load"
      @load-more="loadMore"
      @retry="retry"
    />
  </div>
</template>

<style scoped>
.execution-history {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
  min-width: 0;
  justify-items: stretch;
}
.history-filters,
.history-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
}
.notice {
  margin: 0;
  color: var(--mar-text-secondary);
}
</style>
