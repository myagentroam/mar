<script setup lang="ts">
import ManagementReadFailure from './ManagementReadFailure.vue';
import './settings-layout.css';
import { settingsHeaderActions } from './settings-header-actions.js';
import { MarDatePicker } from '@myagentroam/mar-ui/date-picker';
import { MarRadioButton, MarRadioGroup } from '@myagentroam/mar-ui/radio';
import { MarTag, type TagProps } from '@myagentroam/mar-ui/tag';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';

import { MarButton } from '@myagentroam/mar-ui/button';
import { watchManagementPageFailure } from '../../service/management-page-feedback.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { hasPointerFocus } from '@myagentroam/mar-ui/surface-focus';
import { MarTooltip } from '@myagentroam/mar-ui/tooltip';
import {
  computed,
  inject,
  onMounted,
  onUnmounted,
  reactive,
  ref,
  shallowRef,
  useId,
  watch
} from 'vue';
import { useI18n } from 'vue-i18n';
import {
  personalUsageQuerySchema,
  type AdminUsageQuery,
  type PersonalUsageRecords,
  type PersonalUsageOverview,
  type UsageGroup,
  type UsageTotals
} from '@myagentroam/protocol';
import { UsageStatisticsService } from '../../service/usage-statistics-service.js';
import { absoluteMessageTime } from '../../util/time-presentation.js';
import { cacheHitRate } from '../../util/usage-statistics-presentation.js';
import ManagementPagination from './ManagementPagination.vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';

const props = defineProps<{
  deployment?: boolean;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
}>();
const { t, locale } = useI18n();
const headerActions = props.deployment ? null : inject(settingsHeaderActions, null);
const trendId = useId();
const service = new UsageStatisticsService(
  props.request,
  (error) => {
    if (state.overview) showMessage(t('common.refreshFailed'), 'error', error);
  },
  props.deployment ? 'admin' : 'me'
);
const state = service.state;
const pagination = service.pagination;
type ReadAction = 'scope' | 'refresh' | 'records';
const readAction = ref<ReadAction>('scope');
const scopeLoading = computed(() => state.loading && readAction.value === 'scope');
const hasLoaded = ref(!!state.overview);
const initialLoading = computed(
  () => !hasLoaded.value && !state.failed && readAction.value === 'scope'
);
const resultsLoading = computed(() => scopeLoading.value && hasLoaded.value);
const results = ref<HTMLElement>();
const pendingHeight = ref(0);
const overviewPanel = ref<HTMLElement>();
const pendingOverviewHeight = ref(0);
const queryFailed = computed(() => state.failed && !state.overview);
const recordsLoading = computed(
  () => state.loading || (state.loadingPage && !pagination.loadingMore.value)
);
watchManagementPageFailure(pagination);
watch(pagination.mobileViewport, () => void refresh('scope'));
const form = ref<FormInstance>();
const purposes = [
  'conversation',
  'compact',
  'prompt_completion',
  'title',
  'other',
  'memory'
] as const;
type UsagePurpose = (typeof purposes)[number];
const draft = reactive({
  period: '24h',
  range: null as [Date, Date] | null,
  userId: '',
  runner: '',
  model: '',
  mode: '',
  purpose: 'conversation' as UsagePurpose
});
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const runners = ['mar-agent', 'codex', 'claude-code', 'opencode'] as const;
const selectedPurpose = ref(draft.purpose);
const purposeOptions = computed(() =>
  purposes.map((value) => ({ value, label: t(`usageStatistics.purposes.${value}`) }))
);
const metric = ref<'totalTokens' | 'requests'>('totalTokens');
const tokenColumns = ['inputTokens', 'cacheReadTokens', 'outputTokens', 'totalTokens'] as const;
const expandedTokenFields = ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const;
const detailFields = [
  'requestedModel',
  'actualModel',
  'sessionId',
  'runId',
  'requestId',
  'responseId',
  ...expandedTokenFields
] as const;
function isExpandedTokenField(
  key: (typeof detailFields)[number]
): key is (typeof expandedTokenFields)[number] {
  return expandedTokenFields.some((field) => field === key);
}
const usageStateTypes: Record<PersonalUsageRecords['records'][number]['state'], TagProps['type']> =
  {
    running: 'primary',
    succeeded: 'info',
    failed: 'danger',
    cancelled: 'info',
    interrupted: 'warning'
  };
// The chart is one tab stop; pointer and keyboard inspection share its tooltip.
type UsageBucket = PersonalUsageOverview['buckets'][number];
const activeBucket = shallowRef<{ index: number; anchor: SVGGElement }>();
const focusedBucketIndex = ref(0);
const activeBucketDetails = computed(() => {
  const active = activeBucket.value;
  const bucket = active && state.overview?.buckets[active.index];
  return bucket ? bucketDetails(bucket) : [];
});
const bucketReference = computed(() => {
  const target = activeBucket.value?.anchor;
  return target
    ? { contextElement: target, getBoundingClientRect: () => target.getBoundingClientRect() }
    : undefined;
});
function showBucket(index: number, event: Event): void {
  activeBucket.value = { index, anchor: event.currentTarget as SVGGElement };
}
function hideBucket(event: Event): void {
  if (activeBucket.value?.anchor === event.currentTarget) activeBucket.value = undefined;
}
function navigateBuckets(event: KeyboardEvent): void {
  if (event.key === 'Escape' && activeBucket.value) {
    event.preventDefault();
    event.stopPropagation();
    activeBucket.value = undefined;
    return;
  }
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  const current = event.currentTarget as SVGGElement;
  const target =
    event.key === 'ArrowLeft' ? current.previousElementSibling : current.nextElementSibling;
  if (target instanceof SVGElement && target.classList.contains('trend-bucket')) target.focus();
}
const modelOptions = computed(() =>
  state.availableModels.length > 0 ? state.availableModels : (state.overview?.models ?? [])
);
const query = (): AdminUsageQuery => {
  const now = Date.now();
  const base = personalUsageQuerySchema.parse({
    from:
      draft.period === 'custom'
        ? draft.range?.[0]?.getTime()
        : now - (draft.period === '24h' ? 86_400_000 : 7 * 86_400_000),
    to: draft.period === 'custom' ? draft.range?.[1]?.getTime() : now,
    timeZone,
    ...(draft.runner ? { runner: draft.runner } : {}),
    ...(draft.model ? { model: draft.model } : {}),
    ...(draft.mode ? { mode: draft.mode } : {}),
    ...(draft.purpose ? { purpose: draft.purpose } : {})
  });
  return props.deployment && draft.userId ? { ...base, userId: Number(draft.userId) } : base;
};
const rules = computed<FormRules>(() => ({
  range: [
    {
      validator: (_rule: unknown, _value: unknown, done: (error?: Error) => void) => {
        try {
          query();
          done();
        } catch {
          done(new Error(t('usageStatistics.invalidRange')));
        }
      }
    }
  ]
}));
async function refresh(action: ReadAction = 'refresh', purpose?: UsagePurpose): Promise<void> {
  const currentForm = form.value;
  if (!currentForm) return;
  const valid = await currentForm.validate().catch(() => false);
  if (form.value !== currentForm) return;
  if (purpose !== undefined && purpose !== selectedPurpose.value) return;
  if (!valid) {
    if (purpose !== undefined) selectedPurpose.value = draft.purpose;
    return;
  }
  if (purpose !== undefined) draft.purpose = purpose;
  if (action === 'scope' && state.overview) {
    pendingHeight.value = results.value?.offsetHeight ?? 0;
    pendingOverviewHeight.value = overviewPanel.value?.offsetHeight ?? 0;
  }
  readAction.value = action;
  const loaded = await service.load(query(), {
    reset: action === 'scope',
    rolling: draft.period !== 'custom'
  });
  if (loaded) {
    expandedRecords.value = [];
    service.setRecordsInteracting(false);
  }
}
function change(): void {
  form.value?.clearValidate('range');
  if (draft.period !== 'custom' || draft.range) void refresh('scope');
}
const expandedRecords = ref<string[]>([]);
function expandChanged(
  _row: unknown,
  rows: boolean | { recordId: string; ledgerId?: string }[]
): void {
  if (!Array.isArray(rows)) return;
  expandedRecords.value = rows.map(recordKey);
  service.setRecordsInteracting(expandedRecords.value.length > 0);
}
watch(
  () => state.overview,
  (overview) => {
    if (overview) hasLoaded.value = true;
    const active = activeBucket.value;
    const length = overview?.buckets.length ?? 0;
    if (
      active &&
      (active.anchor.ownerDocument.activeElement !== active.anchor ||
        active.index >= length ||
        overview?.selected.requests === '0')
    )
      activeBucket.value = undefined;
    focusedBucketIndex.value = Math.min(focusedBucketIndex.value, Math.max(0, length - 1));
  }
);
watch(
  () => state.records,
  (records) => {
    const identities = new Set(records.map(recordKey));
    expandedRecords.value = expandedRecords.value.filter((key) => identities.has(key));
    service.setRecordsInteracting(expandedRecords.value.length > 0);
  }
);
const countFormats = computed(() => ({
  exact: new Intl.NumberFormat(locale.value),
  compact: new Intl.NumberFormat(locale.value, { notation: 'compact', maximumFractionDigits: 1 })
}));
function number(value: string | null | undefined, compact = false): string {
  return countFormats.value[compact ? 'compact' : 'exact'].format(BigInt(value ?? '0'));
}
// Full counts are already readable; only genuinely additional details get a tab stop.
function additionalDetail(exact: string, visible: string) {
  return exact !== visible ? { content: exact, touch: true } : undefined;
}
function countTooltip(value: string | null | undefined) {
  return additionalDetail(number(value), number(value, true));
}
function time(value: number | null | undefined): string {
  return value == null ? t('usageStatistics.unknown') : absoluteMessageTime(value);
}
function countDetail(value: string): string {
  const compact = number(value, true);
  const exact = number(value);
  return compact === exact ? exact : `${compact} (${exact})`;
}
function fraction(value: string, maximum: string): number {
  return BigInt(maximum) === 0n ? 0 : Number((BigInt(value) * 10_000n) / BigInt(maximum)) / 10_000;
}
type CacheCounts = {
  cacheReadTokens?: string | null | undefined;
  cacheWriteTokens?: string | null | undefined;
  inputTokens?: string | null | undefined;
};
function cacheLabel(value: CacheCounts, compact = false): string {
  return t('usageStatistics.cacheWithRate', {
    tokens: number(value.cacheReadTokens, compact),
    rate: cacheHitRate(value.cacheReadTokens, value.inputTokens, locale.value)
  });
}
function cacheTooltip(value: CacheCounts): string {
  return `${t('usageStatistics.cacheReadTokens')}: ${cacheLabel(value)} · ${t('usageStatistics.cacheWriteTokens')}: ${number(value.cacheWriteTokens)}`;
}
function bucketDetails(bucket: UsageBucket): string[] {
  return [
    `${time(bucket.from)} – ${time(bucket.to)}`,
    `${t('usageStatistics.inputTokens')}: ${countDetail(bucket.inputTokens)}`,
    `${t('usageStatistics.cache')}: ${cacheLabel(bucket, true)}`,
    cacheTooltip(bucket),
    `${t('usageStatistics.outputTokens')}: ${countDetail(bucket.outputTokens)}`,
    `${t('usageStatistics.totalTokens')}: ${countDetail(bucket.totalTokens)}`
  ];
}
function hasCacheDetails(value: CacheCounts): boolean {
  return value.cacheReadTokens != null || value.cacheWriteTokens != null;
}
function recordTokenTooltip(
  row: PersonalUsageRecords['records'][number],
  key: (typeof tokenColumns)[number] | (typeof expandedTokenFields)[number]
) {
  if (key === 'cacheReadTokens')
    return hasCacheDetails(row) ? { content: cacheTooltip(row), touch: true } : undefined;
  return countTooltip(row[key]);
}
function summarizeUsage(value: UsageTotals, compact: boolean): string {
  return t('usageStatistics.selected', {
    tokens: number(value.totalTokens, compact),
    input: number(value.inputTokens, compact),
    cache: cacheLabel(value, compact),
    output: number(value.outputTokens, compact),
    requests: number(value.requests)
  });
}
const trendSummary = computed(() => {
  const value = state.overview?.selected;
  if (!value) return;
  const text = summarizeUsage(value, true);
  return { text, tooltip: additionalDetail(summarizeUsage(value, false), text) };
});
const chartMax = computed(() =>
  (state.overview?.buckets ?? []).reduce(
    (max, bucket) => (BigInt(bucket.totalTokens) > BigInt(max) ? bucket.totalTokens : max),
    '0'
  )
);
const sorted = (values: UsageGroup[]) =>
  [...values].sort((a, b) =>
    BigInt(a[metric.value]) === BigInt(b[metric.value])
      ? a.key.localeCompare(b.key)
      : BigInt(a[metric.value]) > BigInt(b[metric.value])
        ? -1
        : 1
  );
const distributions = computed(() => [
  { kind: 'runners', groups: sorted(state.overview?.runners ?? []) },
  { kind: 'models', groups: sorted(state.overview?.models ?? []) },
  ...(props.deployment ? [{ kind: 'users', groups: sorted(state.overview?.users ?? []) }] : [])
]);
const overviewCards = computed(() => {
  const windows = state.overview ?? state.retainedWindows;
  return windows || resultsLoading.value
    ? [
        { label: 'last24Hours', value: windows?.last24Hours },
        { label: 'last7Days', value: windows?.last7Days }
      ]
    : [];
});
const runnerName = (runner: string) => t(`usageStatistics.runnerNames.${runner}`);
const recordKey = (record: { recordId: string; ledgerId?: string }) =>
  record.ledgerId ?? record.recordId;
onMounted(() => {
  pagination.start();
  void refresh('scope');
  service.startAutoRefresh(document);
});
onUnmounted(() => {
  service.dispose();
});
</script>

<template>
  <section
    class="usage"
    :class="deployment ? 'usage--deployment' : 'settings-panel'"
    data-testid="usage-statistics"
  >
    <div class="usage-content mar-settings-page mar-settings-wide">
      <header>
        <div :class="{ 'mar-settings-heading': !headerActions }">
          <h2 v-if="!headerActions" class="mar-settings-page-title">
            {{ t(deployment ? 'usageStatistics.deploymentScope' : 'usageStatistics.title') }}
          </h2>
          <div class="refresh-actions">
            <span class="metadata" role="status">
              {{ state.refreshFailed ? t('usageStatistics.refreshDelayed') : '' }}
            </span>
            <Teleport :to="headerActions ?? 'body'" :disabled="!headerActions">
              <MarButton
                v-tooltip="t('usageStatistics.refresh')"
                class="mar-icon-action"
                text
                circle
                :icon="marIcon('refresh')"
                :loading="state.loading && readAction === 'refresh'"
                :disabled="state.loading"
                :aria-label="t('usageStatistics.refresh')"
                @click="refresh()"
              />
            </Teleport>
          </div>
        </div>
        <p v-if="!deployment" class="mar-settings-page-summary">
          {{ t('usageStatistics.accountScope') }}
        </p>
      </header>
      <MarSelect
        v-if="pagination.mobileViewport.value"
        v-model="selectedPurpose"
        class="usage-purpose-select"
        :options="purposeOptions"
        :aria-label="t('usageStatistics.purpose')"
        @change="refresh('scope', selectedPurpose)"
      />
      <div v-else class="usage-purpose-scroll">
        <MarSegmented
          v-model="selectedPurpose"
          :options="purposeOptions"
          :label="t('usageStatistics.purpose')"
          @change="refresh('scope', $event)"
        />
      </div>
      <div
        v-if="initialLoading"
        class="mar-page-loading-state"
        role="progressbar"
        :aria-label="t('common.loading')"
      >
        <MarBusyIndicator />
      </div>
      <p v-if="overviewCards.length" class="metadata">{{ t('usageStatistics.overviewScope') }}</p>
      <div
        v-if="overviewCards.length"
        ref="overviewPanel"
        class="overview"
        :style="
          resultsLoading && !state.retainedWindows
            ? { minBlockSize: pendingOverviewHeight + 'px' }
            : undefined
        "
      >
        <section v-for="card in overviewCards" :key="card.label" class="overview-cell">
          <h3>{{ t(`usageStatistics.${card.label}`) }}</h3>
          <template v-if="card.value">
            <div class="overview-total">
              <strong
                v-tooltip="countTooltip(card.value.totalTokens)"
                class="usage-total-count"
                :tabindex="countTooltip(card.value.totalTokens) ? 0 : undefined"
                >{{ number(card.value.totalTokens, true) }}</strong
              ><span>{{ t('usageStatistics.totalTokens') }}</span>
            </div>
            <div class="metadata">
              {{ t('usageStatistics.requestCount', { count: number(card.value.requests) }) }}
            </div>
            <dl class="overview-metrics">
              <dt>{{ t('usageStatistics.input') }}</dt>
              <dd>
                <span
                  v-tooltip="countTooltip(card.value.inputTokens)"
                  class="usage-count"
                  :tabindex="countTooltip(card.value.inputTokens) ? 0 : undefined"
                  >{{ number(card.value.inputTokens, true) }}</span
                >
              </dd>
              <dt>{{ t('usageStatistics.cache') }}</dt>
              <dd>
                <span
                  v-tooltip="{
                    touch: true,
                    content: cacheTooltip(card.value),
                    disabled: !hasCacheDetails(card.value)
                  }"
                  :class="{ 'usage-count': hasCacheDetails(card.value) }"
                  :tabindex="hasCacheDetails(card.value) ? 0 : undefined"
                  >{{ cacheLabel(card.value, true) }}</span
                >
              </dd>
              <dt>{{ t('usageStatistics.output') }}</dt>
              <dd>
                <span
                  v-tooltip="countTooltip(card.value.outputTokens)"
                  class="usage-count"
                  :tabindex="countTooltip(card.value.outputTokens) ? 0 : undefined"
                  >{{ number(card.value.outputTokens, true) }}</span
                >
              </dd>
            </dl>
          </template>
          <template v-else>
            <div class="overview-total">
              <strong>—</strong><span>{{ t('usageStatistics.totalTokens') }}</span>
            </div>
            <div class="metadata">—</div>
            <dl class="overview-metrics">
              <template v-for="metric in ['input', 'cache', 'output']" :key="metric"
                ><dt>{{ t('usageStatistics.' + metric) }}</dt>
                <dd>—</dd></template
              >
            </dl>
          </template>
        </section>
      </div>
      <MarForm
        v-show="!initialLoading"
        ref="form"
        :model="draft"
        :rules="rules"
        class="filters"
        label-position="top"
        @submit.prevent="refresh()"
      >
        <div class="filter-selects">
          <MarFormItem :label="t('usageStatistics.range')"
            ><MarSelect
              v-model="draft.period"
              :aria-label="t('usageStatistics.range')"
              @change="change"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
            >
              <MarOption :label="t('usageStatistics.last24Hours')" value="24h" /><MarOption
                :label="t('usageStatistics.last7Days')"
                value="7d"
              /><MarOption :label="t('usageStatistics.custom')" value="custom" /> </MarSelect
          ></MarFormItem>
          <MarFormItem :label="t('usageStatistics.runner')"
            ><MarSelect
              v-model="draft.runner"
              clearable
              :placeholder="t('usageStatistics.all')"
              :aria-label="t('usageStatistics.runner')"
              @change="
                draft.model = '';
                change();
              "
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
              ><MarOption
                v-for="runner in runners"
                :key="runner"
                :label="runnerName(runner)"
                :value="runner" /></MarSelect
          ></MarFormItem>
          <MarFormItem :label="t('usageStatistics.model')"
            ><MarSelect
              v-model="draft.model"
              clearable
              :placeholder="t('usageStatistics.all')"
              :aria-label="t('usageStatistics.model')"
              @change="change"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
              ><MarOption
                v-for="model in modelOptions"
                :key="model.key"
                :label="model.label || t('usageStatistics.unknown')"
                :value="model.key" /></MarSelect
          ></MarFormItem>
          <MarFormItem :label="t('usageStatistics.mode')"
            ><MarSelect
              v-model="draft.mode"
              clearable
              :placeholder="t('usageStatistics.all')"
              :aria-label="t('usageStatistics.mode')"
              @change="change"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
              ><MarOption
                v-for="mode in ['work', 'conversation']"
                :key="mode"
                :label="t(`usageStatistics.modes.${mode}`)"
                :value="mode" /></MarSelect
          ></MarFormItem>
          <MarFormItem v-if="deployment" :label="t('usageStatistics.user')">
            <MarSelect
              v-model="draft.userId"
              clearable
              filterable
              :placeholder="t('usageStatistics.all')"
              :aria-label="t('usageStatistics.user')"
              @change="change"
            >
              <MarOption
                v-for="user in state.availableUsers"
                :key="user.key"
                :label="user.label"
                :value="user.key"
              />
            </MarSelect>
          </MarFormItem>
        </div>
        <MarFormItem
          v-if="draft.period === 'custom'"
          prop="range"
          :label="t('usageStatistics.custom')"
          :validate-event="false"
          class="custom-range"
          ><MarDatePicker
            v-model="draft.range"
            type="datetimerange"
            single-panel
            :validate-event="false"
            :start-placeholder="t('usageStatistics.from')"
            :end-placeholder="t('usageStatistics.to')"
            @change="change"
            :prefix-icon="marIcon('calendar')"
            :clear-icon="marIcon('clear-input')"
            ><template #prev-month><MarIcon name="chevron-left" /></template
            ><template #next-month><MarIcon name="chevron-right" /></template
            ><template #prev-year><MarIcon name="chevrons-left" /></template
            ><template #next-year><MarIcon name="chevrons-right" /></template></MarDatePicker
        ></MarFormItem>
      </MarForm>
      <div
        v-show="!initialLoading"
        ref="results"
        :class="{ 'results-pending': resultsLoading }"
        :style="resultsLoading ? { minHeight: pendingHeight + 'px' } : undefined"
      >
        <div v-if="state.overview || resultsLoading" class="section-heading">
          <h3>{{ t('usageStatistics.trend') }}</h3>
          <span
            v-if="state.overview"
            :id="`${trendId}-summary`"
            v-tooltip="trendSummary?.tooltip"
            class="usage-count"
            :tabindex="trendSummary?.tooltip ? 0 : undefined"
            >{{ trendSummary?.text }}</span
          >
        </div>
        <div
          v-if="resultsLoading"
          role="progressbar"
          :aria-label="t('common.loading')"
          class="usage-wait"
        >
          <MarBusyIndicator class="mar-page-loading-indicator" />
        </div>
        <div v-if="queryFailed" class="usage-wait">
          <ManagementReadFailure @retry="refresh('scope')" />
        </div>
        <template v-if="state.overview">
          <p class="metadata">
            {{ t('usageStatistics.timeZone', { zone: timeZone }) }}
          </p>
          <p v-if="state.overview.selected.requests === '0'" class="mar-empty">
            {{ t('usageStatistics.empty') }}
          </p>
          <div v-else class="trend">
            <div class="legend">
              <span class="input-key" />{{ t('usageStatistics.input') }}
              <span class="cache-key" />
              <span
                v-tooltip="{
                  touch: true,
                  content: cacheTooltip(state.overview.selected),
                  disabled: !hasCacheDetails(state.overview.selected)
                }"
                :class="{ 'usage-count': hasCacheDetails(state.overview.selected) }"
                :tabindex="hasCacheDetails(state.overview.selected) ? 0 : undefined"
                >{{ t('usageStatistics.cache') }}</span
              >
              <span class="output-key" />{{ t('usageStatistics.output') }}
            </div>
            <svg
              class="usage-trend-chart"
              viewBox="0 0 800 170"
              role="group"
              :aria-label="t('usageStatistics.trend')"
              :aria-describedby="`${trendId}-range ${trendId}-summary`"
              preserveAspectRatio="none"
            >
              <line x1="0" y1="155" x2="800" y2="155" class="axis" />
              <g
                v-for="(bucket, index) in state.overview.buckets"
                :key="index"
                class="trend-bucket"
                role="img"
                :aria-label="bucketDetails(bucket).join(' · ')"
                :tabindex="index === focusedBucketIndex ? 0 : -1"
                :transform="`translate(${(index * 800) / state.overview.buckets.length},0)`"
                @pointerenter="$event.pointerType !== 'touch' && showBucket(index, $event)"
                @pointerleave="
                  $event.pointerType !== 'touch' &&
                  hasPointerFocus($event.currentTarget as SVGGElement) &&
                  hideBucket($event)
                "
                @click="showBucket(index, $event)"
                @focus="
                  focusedBucketIndex = index;
                  showBucket(index, $event);
                "
                @blur="hideBucket"
                @keydown="navigateBuckets"
              >
                <rect
                  class="input-bar"
                  :x="2"
                  :y="155 - fraction(bucket.inputTokens, chartMax) * 140"
                  :width="Math.max(1, 800 / state.overview.buckets.length - 4)"
                  :height="fraction(bucket.inputTokens, chartMax) * 140"
                />
                <rect
                  class="cache-bar"
                  :x="2"
                  :y="155 - fraction(bucket.inputTokens, chartMax) * 140"
                  :width="Math.max(1, 800 / state.overview.buckets.length - 4)"
                  :height="
                    Math.min(
                      fraction(bucket.cacheReadTokens ?? '0', chartMax),
                      fraction(bucket.inputTokens, chartMax)
                    ) * 140
                  "
                />
                <rect
                  class="output-bar"
                  :x="2"
                  :y="155 - fraction(bucket.totalTokens, chartMax) * 140"
                  :width="Math.max(1, 800 / state.overview.buckets.length - 4)"
                  :height="fraction(bucket.outputTokens, chartMax) * 140"
                />
                <rect
                  class="bucket-hit-area"
                  :width="800 / state.overview.buckets.length"
                  y="15"
                  height="140"
                />
              </g>
            </svg>
            <MarTooltip
              v-if="activeBucketDetails.length"
              :anchor="bucketReference"
              placement="bottom"
            >
              <div
                v-for="(detail, index) in activeBucketDetails"
                :key="index"
                class="usage-tooltip-detail"
              >
                {{ detail }}
              </div>
            </MarTooltip>
            <div :id="`${trendId}-range`" class="axis-labels">
              <span>{{ time(state.overview.buckets[0]?.from) }}</span
              ><span>{{ time(state.overview.buckets.at(-1)?.to) }}</span>
            </div>
          </div>
          <div class="section-heading">
            <h3>{{ t('usageStatistics.distribution') }}</h3>
            <MarRadioGroup v-model="metric" :aria-label="t('usageStatistics.metric')"
              ><MarRadioButton value="totalTokens">{{ t('usageStatistics.tokens') }}</MarRadioButton
              ><MarRadioButton value="requests">{{
                t('usageStatistics.requests')
              }}</MarRadioButton></MarRadioGroup
            >
          </div>
          <div class="distributions">
            <section v-for="distribution in distributions" :key="distribution.kind">
              <h4>{{ t(`usageStatistics.${distribution.kind}`) }}</h4>
              <p v-if="!distribution.groups.length" class="mar-empty">
                {{ t('usageStatistics.empty') }}
              </p>
              <ol v-else>
                <li v-for="group in distribution.groups" :key="group.key">
                  <div>
                    <span>{{
                      distribution.kind === 'runners'
                        ? runnerName(group.key)
                        : group.label || t('usageStatistics.unknown')
                    }}</span>
                  </div>
                  <div class="distribution-cache metadata">
                    {{ t('usageStatistics.cache') }}
                    <span
                      v-tooltip="{
                        touch: true,
                        content: cacheTooltip(group),
                        disabled: !hasCacheDetails(group)
                      }"
                      :class="{ 'usage-count': hasCacheDetails(group) }"
                      :tabindex="hasCacheDetails(group) ? 0 : undefined"
                      >{{ cacheLabel(group, true) }}</span
                    >
                    ·
                    {{
                      t(
                        metric === 'totalTokens'
                          ? 'usageStatistics.totalTokens'
                          : 'usageStatistics.requests'
                      )
                    }}
                    <strong
                      v-tooltip="countTooltip(group[metric])"
                      class="usage-count"
                      :tabindex="countTooltip(group[metric]) ? 0 : undefined"
                      >{{ number(group[metric], true) }}</strong
                    >
                  </div>
                  <div class="bar-track" aria-hidden="true">
                    <span
                      :style="{
                        width: `${fraction(group[metric], distribution.groups[0]![metric]) * 100}%`
                      }"
                    />
                  </div>
                </li>
              </ol>
            </section>
          </div>
        </template>
        <div v-show="!!state.overview" v-if="state.overview || state.failed || state.loading">
          <div class="section-heading">
            <h3>{{ t('usageStatistics.records') }}</h3>
          </div>
          <div v-if="state.recordsStale" class="records-update">
            <span class="metadata">{{ t('usageStatistics.recordsSnapshot') }}</span>
            <MarButton
              link
              :loading="state.loading && readAction === 'records'"
              :disabled="state.loading"
              @click="refresh('records')"
              >{{ t('usageStatistics.updateRecords') }}</MarButton
            >
          </div>
          <!-- Keep the server's newest-first order across pages and mobile appends. -->
          <MarTable
            :data="state.records"
            :row-key="recordKey"
            :expand-row-keys="expandedRecords"
            class="records"
            :aria-busy="recordsLoading"
            @expand-change="expandChanged"
          >
            <template v-if="state.loading && !state.overview" #empty></template>
            <template v-if="recordsLoading && !state.loading" #loading>
              <span role="progressbar" :aria-label="t('common.loading')">
                <MarBusyIndicator class="mar-read-loading-indicator" />
              </span>
            </template>
            <MarTableColumn type="expand"
              ><template #default="{ row }"
                ><dl class="record-detail">
                  <template v-for="key in detailFields" :key="key"
                    ><dt>{{ t(`usageStatistics.${key}`) }}</dt>
                    <dd>
                      <span
                        v-tooltip="recordTokenTooltip(row, key)"
                        v-if="isExpandedTokenField(key)"
                        class="usage-count"
                        :tabindex="recordTokenTooltip(row, key) ? 0 : undefined"
                        >{{
                          key === 'cacheReadTokens' ? cacheLabel(row, true) : number(row[key], true)
                        }}</span
                      >
                      <template v-else>{{ row[key] ?? t('usageStatistics.unknown') }}</template>
                    </dd></template
                  >
                  <dt>{{ t('usageStatistics.coverageLabel') }}</dt>
                  <dd>
                    {{ t(`usageStatistics.coverages.${row.coverage}`) }} ·
                    {{ t(`usageStatistics.roles.${row.agentRole}`) }}
                  </dd>
                </dl></template
              ></MarTableColumn
            >
            <MarTableColumn prop="endedAt" :label="t('usageStatistics.time')" min-width="180"
              ><template #default="{ row }">{{ time(row.endedAt) }}</template></MarTableColumn
            >
            <MarTableColumn
              v-if="deployment"
              prop="username"
              :label="t('usageStatistics.user')"
              min-width="130"
            />
            <MarTableColumn prop="runner" :label="t('usageStatistics.runner')" min-width="110"
              ><template #default="{ row }">{{ runnerName(row.runner) }}</template></MarTableColumn
            >
            <MarTableColumn :label="t('usageStatistics.model')" min-width="160"
              ><template #default="{ row }">{{
                row.actualModel ?? row.requestedModel ?? t('usageStatistics.unknown')
              }}</template></MarTableColumn
            >
            <MarTableColumn :label="t('usageStatistics.purpose')" min-width="100"
              ><template #default="{ row }">{{
                t(`usageStatistics.purposes.${row.purpose}`)
              }}</template></MarTableColumn
            >
            <MarTableColumn
              v-for="key in tokenColumns"
              :key="key"
              :prop="key"
              :label="
                key === 'cacheReadTokens' ? t('usageStatistics.cache') : t(`usageStatistics.${key}`)
              "
              :min-width="key === 'cacheReadTokens' ? 170 : 110"
            >
              <template #default="{ row }">
                <span
                  v-tooltip="recordTokenTooltip(row, key)"
                  class="usage-count"
                  :tabindex="recordTokenTooltip(row, key) ? 0 : undefined"
                  >{{
                    key === 'cacheReadTokens' ? cacheLabel(row, true) : number(row[key], true)
                  }}</span
                >
              </template>
            </MarTableColumn>
            <MarTableColumn :label="t('usageStatistics.state')" min-width="105"
              ><template #default="{ row }"
                ><MarTag
                  :type="usageStateTypes[row.state as keyof typeof usageStateTypes]"
                  effect="plain"
                  role="status"
                  :aria-label="t(`usageStatistics.states.${row.state}`)"
                  >{{ t(`usageStatistics.states.${row.state}`) }}</MarTag
                ></template
              ></MarTableColumn
            >
          </MarTable>
          <ManagementPagination
            :surface="deployment ? 'admin' : 'user'"
            v-if="pagination.total.value > 0"
            :page="state.page"
            :page-size="20"
            :total="Number(state.total)"
            :mobile="pagination.mobileViewport.value"
            :mobile-visible-count="state.records.length"
            :has-more="pagination.hasMore.value"
            :loading="state.loading || state.loadingPage"
            :loading-more="pagination.loadingMore.value"
            :failed="!state.loading && pagination.failure.value !== undefined"
            :incremental-failed="pagination.failure.value?.incremental === true"
            :error="pagination.failure.value?.error"
            :context-key="pagination.contextKey.value"
            :aria-label="t('usageStatistics.pagination')"
            @page="service.goToPage($event)"
            @load-more="service.loadMore($event)"
            @retry="service.retryPage()"
          />
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
:where(.usage) :deep(.section-heading > span) {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.usage-purpose-select {
  width: min(100%, 24rem);
  margin-top: 0.5rem;
}
.usage-purpose-scroll {
  margin: 0.5rem -3px 0;
  padding: 3px;
  overflow-x: auto;
}

.usage {
  flex: 1;
  min-height: 0;
  overflow: auto;
  width: 100%;
  box-sizing: border-box;
  color: var(--mar-text-primary);
}
.usage--deployment {
  overflow: visible;
}
.usage--deployment .usage-content {
  --settings-inset: 0px;
  padding-block-start: 0;
}
@container usage (width >= 48rem) {
  .usage--deployment .distributions {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .usage--deployment .filter-selects {
    grid-template-columns: repeat(5, minmax(0, 1fr));
  }
}
.usage-content:has(.mar-page-loading-state) {
  display: flex;
  flex-direction: column;
  min-height: 100%;
}
.usage-content {
  container: usage / inline-size;
}
.section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
}
h3,
h4 {
  font-size: var(--mar-font-size-body);
  margin: 1rem 0 0.6rem;
}
p:where(:not(.mar-settings-page-summary)) {
  margin: 0.5rem 0;
}
.metadata,
.mar-empty {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.6;
}
.refresh-actions,
.records-update {
  display: flex;
  align-items: center;
  gap: 0.5rem 1rem;
  flex-wrap: wrap;
}
.usage-wait {
  display: grid;
  place-items: center;
  min-block-size: clamp(6rem, 25cqi, 12rem);
}
.overview {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  padding: 0.5rem 0 1rem;
  border-bottom: 1px solid var(--mar-border-default);
  margin-bottom: 1rem;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.overview-cell {
  padding-right: 1rem;
}
.overview-cell + .overview-cell {
  border-left: 1px solid var(--mar-border-default);
  padding: 0 0 0 1rem;
}
.overview-cell h3 {
  margin: 0 0 0.35rem;
}
.overview-total {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 0 0.35rem;
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.overview-total strong {
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-page-title);
  font-weight: 600;
}
.overview-metrics {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 0.2rem 0.375rem;
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
  margin: 0.55rem 0 0;
}
.overview-metrics dd {
  margin: 0;
  text-align: end;
}
@container usage (width >= 48rem) {
  .overview-cell {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    column-gap: 1rem;
  }
  .overview-metrics {
    grid-area: 1 / 2 / 4 / 3;
    margin: 0;
    align-self: center;
    font-size: var(--mar-font-size-body);
  }
}
@container usage (width < 21rem) {
  .overview {
    grid-template-columns: 1fr;
    gap: 0.75rem;
  }
  .overview-cell {
    padding: 0;
  }
  .overview-cell + .overview-cell {
    border-left: 0;
    border-top: 1px solid var(--mar-border-default);
    padding: 0.75rem 0 0;
  }
}
.filters {
  container: usage-filters / inline-size;
}
.filter-selects {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 12rem));
  gap: 0.75rem;
}
@container usage-filters (width >= 44.25rem) {
  .filter-selects {
    grid-template-columns: repeat(4, 10.5rem);
  }
}
.filters :deep(.mar-ui-form-item) {
  margin-bottom: 0.5rem;
  min-width: 0;
}
.filter-selects :deep(.mar-ui-form-item__label) {
  font-size: var(--mar-font-size-body);
  font-weight: 400;
  line-height: 1.5;
}
.filters :deep(.mar-ui-select) {
  width: 100%;
}
.filters .custom-range {
  margin-top: 0.75rem;
  width: 100%;
  max-width: 38rem;
}
.custom-range :deep(.mar-ui-form-item__content) {
  display: block;
}
.custom-range :deep(.mar-ui-date-picker) {
  width: 100%;
  max-width: 100%;
  min-width: 0;
}
.section-heading > span {
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.section-heading .mar-ui-radio-group {
  --mar-ui-font-size-control: var(--mar-font-size-meta);
}
.trend {
  padding: 0.5rem 0 1rem;
}
.usage-total-count[tabindex],
.usage-count[tabindex],
.trend-bucket {
  cursor: pointer;
}
.bucket-hit-area {
  fill: transparent;
}
.trend-bucket:focus-visible:not(:where([data-mar-quiet-focus])) .bucket-hit-area {
  stroke: var(--mar-text-secondary);
  stroke-dasharray: 3 2;
  vector-effect: non-scaling-stroke;
}
.usage-trend-chart {
  width: 100%;
  height: 8rem;
}
.axis {
  stroke: var(--mar-border-default);
}
.input-bar {
  fill: var(--mar-color-accent);
}
.output-bar {
  fill: var(--mar-text-secondary);
}
.cache-bar {
  fill: var(--mar-control-color-success);
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  align-items: center;
  font-size: var(--mar-font-size-meta);
}
.legend .input-key,
.legend .output-key,
.legend .cache-key {
  width: 0.6rem;
  height: 0.6rem;
  margin-left: 0.6rem;
}
.input-key {
  background: var(--mar-color-accent);
}
.output-key {
  background: var(--mar-text-secondary);
}
.cache-key {
  background: var(--mar-control-color-success);
}
.axis-labels {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.distributions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1.5rem;
  padding-bottom: 1rem;
  border-bottom: 1px solid var(--mar-border-default);
}
ol {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 18rem;
  overflow: auto;
}
li {
  margin-bottom: 0.8rem;
}
li > div:first-child {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  font-size: var(--mar-font-size-meta);
}
li span {
  overflow-wrap: anywhere;
}
li strong {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.bar-track {
  height: 0.35rem;
  background: var(--mar-fill-subtle);
  margin-top: 0.3rem;
}
.bar-track span {
  display: block;
  height: 100%;
  background: var(--mar-conversation-activity-fg);
}
.records {
  width: 100%;
}
.record-detail {
  display: grid;
  grid-template-columns: minmax(7rem, auto) 1fr;
  gap: 0.5rem 1rem;
  padding: 0.75rem 1rem;
  margin: 0;
  font-size: var(--mar-font-size-meta);
}
dt {
  color: var(--mar-text-secondary);
}
dd {
  margin: 0;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
@media (max-width: 640px) {
  .distributions {
    grid-template-columns: 1fr;
  }
  .record-detail {
    grid-template-columns: 1fr;
    gap: 0.2rem;
  }
  dd {
    margin-bottom: 0.5rem;
  }
}
</style>
