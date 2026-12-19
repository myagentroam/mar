<script setup lang="ts">
import '@myagentroam/mar-ui/disclosure.css';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarTag } from '@myagentroam/mar-ui/tag';
import type {
  Health,
  NodeStatusPage,
  StatusDay,
  StatusDetail,
  StatusKey,
  StatusSummary
} from '@myagentroam/protocol';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { localePreferenceService, translate } from '../service/locale-preference-service.js';
import type { SystemStatusService } from '../service/system-status-service.js';

type WindowDays = 7 | 30 | 90;
const props = defineProps<{ readonly service: SystemStatusService }>();
const groups: readonly { key: string; rows: readonly StatusKey[] }[] = [
  { key: 'core', rows: ['api', 'login', 'workbench', 'relay'] },
  {
    key: 'agents',
    rows: ['sessionStart', 'conversationCreate', 'sessionMessage', 'conversationMessage']
  },
  {
    key: 'memory',
    rows: [
      'memory',
      'memoryPrepare',
      'memorySource',
      'memoryRead',
      'memoryExtract',
      'memorySummary',
      'memoryRecall',
      'memoryManual',
      'memoryCommit'
    ]
  },
  { key: 'assistant', rows: ['compact', 'title', 'prediction'] },
  { key: 'automation', rows: ['automation', 'webhook'] },
  { key: 'notifications', rows: ['push', 'mail'] }
];
const days = ref<WindowDays>(30);
const summary = ref<StatusSummary>();
const summaryLoading = ref(false);
const summaryRefreshing = ref(false);
const summaryError = ref(false);
const expandedKey = ref<StatusKey | 'nodes'>();
const selectedIndex = ref<number>();
const selectedDay = computed(() =>
  selectedIndex.value === undefined ? undefined : dayFor(selectedIndex.value)
);
const focusedDay = ref<{ key: StatusKey; index: number }>();
const detail = ref<StatusDetail>();
const detailLoading = ref(false);
const detailError = ref(false);
const details = new Map<StatusKey, StatusDetail>();
const nodePage = ref<NodeStatusPage>();
const nodeLoading = ref(false);
const nodeError = ref(false);
const requestedNodePage = ref(1);
const mobileOffset = ref(0);
const narrow = ref(false);
let summaryAbort: AbortController | undefined;
let detailAbort: AbortController | undefined;
let nodeAbort: AbortController | undefined;
let summaryGeneration = 0;
let detailGeneration = 0;
let nodeGeneration = 0;
let viewportQuery: MediaQueryList | undefined;
let viewportChange: ((event: MediaQueryListEvent) => void) | undefined;
const locale = localePreferenceService().locale;
const timeFormatter = computed(
  () =>
    new Intl.DateTimeFormat(locale.value, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: summary.value?.timeZone
    })
);
const dateFormatter = computed(
  () => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeZone: 'UTC' })
);
const expandedGroups = ref(new Set<string>());
function isAffected(state?: Health) {
  return state === 'degraded' || state === 'partial' || state === 'failed';
}
const visibleGroups = computed(() =>
  groups.map((group) => {
    const preview =
      group.rows.length > 4
        ? group.rows.filter((key, i) => i < 3 || isAffected(rowFor(key)?.state))
        : group.rows;
    return {
      ...group,
      preview,
      visible: expandedGroups.value.has(group.key) ? group.rows : preview
    };
  })
);
function toggleGroup(group: (typeof visibleGroups.value)[number]) {
  if (!expandedGroups.value.delete(group.key)) {
    expandedGroups.value.add(group.key);
    return;
  }
  const key = expandedKey.value;
  if (key && key !== 'nodes' && group.rows.includes(key) && !group.preview.includes(key))
    toggleRow(key);
}
const dateLabels = new Map<string, string>();

function msg(key: string, parameters?: Record<string, string | number>): string {
  return translate(`systemInformation.status.${key}`, parameters);
}
function rowLabel(key: StatusKey): string {
  return msg(`row.${key}`);
}
function healthLabel(state: string): string {
  return msg(`state.${state}`);
}
function healthTag(state: Health) {
  if (state === 'normal') return 'success';
  if (state === 'degraded' || state === 'partial') return 'warning';
  if (state === 'failed') return 'danger';
  return 'info';
}
function formatTime(epoch: number | undefined): string {
  if (epoch === undefined || epoch <= 0) return msg('notObserved');
  return timeFormatter.value.format(epoch);
}
function formatDay(day: string): string {
  const cacheKey = `${locale.value}:${day}`;
  const cached = dateLabels.get(cacheKey);
  if (cached) return cached;
  const [year, month, date] = day.split('-').map(Number);
  const label = dateFormatter.value.format(
    new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, date ?? 1))
  );
  dateLabels.set(cacheKey, label);
  return label;
}
function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${Math.max(0, seconds)} s`;
  // A complete local day can span more or less than 24 elapsed hours.
  if (seconds >= 3600)
    return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
  return `${Math.max(0, Math.round(seconds / 60))} min`;
}
function diagnosticLabel(code: string): string {
  const issue = msg(`issue.${code}`);
  if (!issue.startsWith('systemInformation.status.issue.')) return issue;
  const reason = msg(`reason.${code}`);
  return reason.startsWith('systemInformation.status.reason.') ? msg('reason.other') : reason;
}
function gaugeLabel(key: StatusKey, gauge: string): string {
  const label = msg(`gauge.${key}.${gauge}`);
  return label.startsWith('systemInformation.status.gauge.') ? msg('gauge.other') : label;
}
function gaugeValue(gauge: string, value: number): string {
  if (
    gauge.endsWith('At') ||
    gauge === 'wakeAt' ||
    gauge === 'scanStartedAt' ||
    gauge === 'fullSince'
  )
    return formatTime(value);
  if (gauge.endsWith('Ms')) return formatDuration(value);
  if (['enabled', 'configured', 'inferring', 'running'].includes(gauge))
    return value ? msg('yes') : msg('no');
  return String(value);
}
function rowFor(key: StatusKey): StatusSummary['rows'][number] | undefined {
  return summary.value?.rows.find((row) => row.key === key);
}
function successPercent(key: StatusKey): string {
  const row = rowFor(key);
  if (!row || row.success + row.failure === 0) return msg('notObserved');
  if (row.failure === 0) return '100%';
  if (row.success === 0) return '0%';
  return `${Math.min(99.9, Math.round((row.success / (row.success + row.failure)) * 1000) / 10)}%`;
}
function dayFor(index: number): string {
  if (!summary.value) return '';
  // Plain date labels have no instant; calendar arithmetic must not apply the browser offset.
  const date = new Date(summary.value.startDay);
  date.setUTCDate(date.getUTCDate() + index);
  return date.toISOString().slice(0, 10);
}
function dayName(key: StatusKey, state: string, index: number, gap: boolean): string {
  const name = msg(key === 'workbench' ? 'handshakeDay' : 'dayAccessibleName', {
    row: rowLabel(key),
    date: formatDay(dayFor(index)),
    state: healthLabel(state)
  });
  return gap ? `${name} · ${msg('gap')}` : name;
}
function visibleDays(key: StatusKey): readonly { state: string; index: number; gap: boolean }[] {
  const row = rowFor(key);
  if (!row) return [];
  const start = narrow.value ? mobileOffset.value : 0;
  const end = narrow.value ? Math.min(row.states.length, start + 30) : row.states.length;
  return row.states.slice(start, end).map((state, offset) => ({
    state,
    index: start + offset,
    gap: row.gaps[start + offset] ?? false
  }));
}
function dayTabIndex(key: StatusKey, index: number): number {
  const visibleStart = narrow.value ? mobileOffset.value : 0;
  if (
    focusedDay.value?.key === key &&
    focusedDay.value.index >= visibleStart &&
    focusedDay.value.index < Math.min(days.value, visibleStart + (narrow.value ? 30 : 90))
  ) {
    return focusedDay.value.index === index ? 0 : -1;
  }
  return index === visibleStart ? 0 : -1;
}
function onDayKeydown(event: KeyboardEvent, key: StatusKey, index: number): void {
  const count = rowFor(key)?.states.length ?? 0;
  let target: number | undefined;
  if (event.key === 'ArrowRight') target = Math.min(count - 1, index + 1);
  else if (event.key === 'ArrowLeft') target = Math.max(0, index - 1);
  else if (event.key === 'Home') target = 0;
  else if (event.key === 'End') target = count - 1;
  if (target === undefined || target < 0) return;
  event.preventDefault();
  focusedDay.value = { key, index: target };
  if (narrow.value) mobileOffset.value = pageStart(target);
  void nextTick(() => {
    document
      .querySelector<HTMLButtonElement>(`[data-status-row="${key}"] [data-day-index="${target}"]`)
      ?.focus();
  });
}
function conclusion(): string {
  const rows = summary.value?.rows ?? [];
  const affected = rows.filter((row) => isAffected(row.state));
  if (affected.length) {
    return msg('affectedConclusion', {
      count: affected.length,
      rows: affected
        .slice(0, 3)
        .map((row) => `${rowLabel(row.key)}${msg('issueSeparator')}${healthLabel(row.state)}`)
        .join(' / ')
    });
  }
  const availabilityRows = rows.filter(
    (row) => row.key !== 'workbench' && row.state !== 'disabled'
  );
  return availabilityRows.length > 0 && availabilityRows.every((row) => row.state === 'normal')
    ? msg('normalConclusion')
    : msg('unknownConclusion');
}
function latest(field: 'lastSuccess' | 'lastFailure') {
  return formatTime(detail.value?.days.findLast((day) => day[field] !== undefined)?.[field]);
}
function samples(key: StatusKey): number {
  const row = rowFor(key);
  return row ? row.success + row.failure : 0;
}
function pageStart(index: number): number {
  return Math.floor(index / 30) * 30;
}
function mobilePage(direction: -1 | 1): void {
  if (!summary.value) return;
  const last = Math.max(0, summary.value.days - 30);
  mobileOffset.value = Math.min(last, Math.max(0, mobileOffset.value + direction * 30));
}
function dayReasons(day: StatusDay): string {
  return (
    Object.entries(day.reasons)
      .filter(([, count]) => count > 0)
      .map(([code, count]) => `${diagnosticLabel(code)} (${count})`)
      .join(' · ') || msg('noReasons')
  );
}
function dayAverage(day: StatusDay): string {
  return day.timed > 0 ? formatDuration(day.totalMs / day.timed) : msg('notObserved');
}
function dayRange(day: StatusDay): string {
  return day.timed > 0 ? formatDuration(day.maxMs) : msg('notObserved');
}
function dayTotals(day: StatusDay): string {
  return msg('dayOutcomes', {
    success: day.success,
    failure: day.failure,
    skip: day.skip,
    unknown: day.unknown,
    partial: day.partial,
    timed: day.timed,
    mean: dayAverage(day),
    max: dayRange(day)
  });
}
const selectedDayEntry = computed(() => {
  return selectedDay.value
    ? detail.value?.days.find((day) => day.day === selectedDay.value)
    : undefined;
});
// Compare civil dates in the same zone as the Server, even for 23/25-hour days.
const calendarFormatter = computed(
  () =>
    new Intl.DateTimeFormat('en-US', {
      timeZone: summary.value?.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
);
function serverDay(epoch: number) {
  const parts = calendarFormatter.value.formatToParts(epoch);
  return ['year', 'month', 'day']
    .map((type) => parts.find((part) => part.type === type)!.value)
    .join('-');
}
const visibleIncidents = computed(() => {
  const data = detail.value;
  const day = selectedDay.value;
  if (!data) return [];
  if (!day) return data.incidents;
  return data.incidents.filter(
    (item) =>
      serverDay(item.start) <= day &&
      serverDay(item.interrupted ? item.last : (item.end ?? data.asOf)) >= day
  );
});
function incidentEndLabel(
  incident: StatusDetail['incidents'][number] | StatusSummary['incidents'][number]
): string {
  if (incident.interrupted) return msg('interrupted');
  return incident.end ? formatTime(incident.end) : msg('ongoing');
}

async function loadSummary(refresh = false): Promise<void> {
  summaryAbort?.abort();
  details.clear();
  if (refresh) {
    detailAbort?.abort();
    nodeAbort?.abort();
    detailGeneration++;
    nodeGeneration++;
    detail.value = undefined;
    nodePage.value = undefined;
    selectedIndex.value = undefined;
    expandedKey.value = undefined;
  }
  summaryAbort = new AbortController();
  const generation = ++summaryGeneration;
  summaryLoading.value = !summary.value || !refresh;
  summaryRefreshing.value = refresh;
  summaryError.value = false;
  try {
    const result = await props.service.summary(days.value, summaryAbort.signal);
    if (generation === summaryGeneration) {
      summary.value = result;
      if (narrow.value) mobileOffset.value = pageStart(result.days - 1);
    }
  } catch {
    if (generation === summaryGeneration && !summaryAbort.signal.aborted) summaryError.value = true;
  } finally {
    if (generation === summaryGeneration) {
      summaryLoading.value = false;
      summaryRefreshing.value = false;
    }
  }
}
async function loadDetail(key: StatusKey): Promise<void> {
  detailAbort?.abort();
  detailAbort = new AbortController();
  const generation = ++detailGeneration;
  detail.value = details.get(key);
  detailError.value = false;
  detailLoading.value = !detail.value;
  if (detail.value) return;
  try {
    const result = await props.service.detail(key, days.value, detailAbort.signal);
    if (generation === detailGeneration && expandedKey.value === key) {
      details.set(key, result);
      detail.value = result;
    }
  } catch {
    if (generation === detailGeneration && !detailAbort.signal.aborted) detailError.value = true;
  } finally {
    if (generation === detailGeneration) detailLoading.value = false;
  }
}
async function loadNodePage(page = 1): Promise<void> {
  nodeAbort?.abort();
  nodeAbort = new AbortController();
  requestedNodePage.value = page;
  const generation = ++nodeGeneration;
  nodeLoading.value = true;
  nodeError.value = false;
  try {
    const result = await props.service.nodes(page, days.value, nodeAbort.signal);
    if (generation === nodeGeneration && expandedKey.value === 'nodes') nodePage.value = result;
  } catch {
    if (generation === nodeGeneration && !nodeAbort.signal.aborted) nodeError.value = true;
  } finally {
    if (generation === nodeGeneration) nodeLoading.value = false;
  }
}
function toggleRow(key: StatusKey | 'nodes'): void {
  detailAbort?.abort();
  nodeAbort?.abort();
  detailGeneration++;
  nodeGeneration++;
  detail.value = undefined;
  nodePage.value = undefined;
  selectedIndex.value = undefined;
  if (expandedKey.value === key) {
    expandedKey.value = undefined;
    return;
  }
  expandedKey.value = key;
  if (key === 'nodes') void loadNodePage();
  else void loadDetail(key);
}
function selectDay(key: StatusKey, index: number): void {
  selectedIndex.value = index;
  if (expandedKey.value !== key) {
    detailAbort?.abort();
    nodeAbort?.abort();
    nodeGeneration++;
    expandedKey.value = key;
    void loadDetail(key);
  }
}
watch(days, () => {
  // A focus index and snapshot belong to one date window only.
  focusedDay.value = undefined;
  summary.value = undefined;
  detailAbort?.abort();
  nodeAbort?.abort();
  detailGeneration++;
  nodeGeneration++;
  detail.value = undefined;
  nodePage.value = undefined;
  selectedIndex.value = undefined;
  expandedKey.value = undefined;
  mobileOffset.value = 0;
  void loadSummary();
});
onMounted(() => {
  viewportQuery = window.matchMedia('(max-width: 767px)');
  narrow.value = viewportQuery.matches;
  viewportChange = (event) => {
    narrow.value = event.matches;
    if (event.matches && summary.value) {
      // Keep the focused button mounted, or retain the selected detail's date.
      const focused = document.activeElement?.matches('.system-status__day')
        ? focusedDay.value?.index
        : undefined;
      mobileOffset.value = pageStart(focused ?? selectedIndex.value ?? summary.value.days - 1);
    }
  };
  viewportQuery.addEventListener('change', viewportChange);
  void loadSummary();
});
onBeforeUnmount(() => {
  summaryAbort?.abort();
  detailAbort?.abort();
  nodeAbort?.abort();
  if (viewportQuery && viewportChange) viewportQuery.removeEventListener('change', viewportChange);
  viewportQuery = undefined;
  viewportChange = undefined;
});
</script>

<template>
  <section class="system-status" :aria-label="msg('overviewLabel')">
    <header class="system-status__header">
      <div>
        <h2
          v-if="summary?.enabled && !summaryError"
          class="system-status__conclusion"
          :data-issue="summary.rows.some((row) => isAffected(row.state))"
        >
          {{ conclusion() }}
        </h2>
        <h2 v-else>{{ msg('overview') }}</h2>
        <p v-if="summary">
          {{ msg('asOf', { time: formatTime(summary.asOf) }) }} ·
          {{ msg('dailyHistory', { days, timeZone: summary.timeZone }) }}
        </p>
      </div>
      <div class="system-status__actions">
        <div class="system-status__windows" :aria-label="msg('windowLabel')">
          <MarButton
            v-for="option in [7, 30, 90] as const"
            :key="option"
            text
            :aria-pressed="days === option"
            @click="days = option"
            >{{ msg('days', { days: option }) }}</MarButton
          >
        </div>
        <MarButton icon="refresh" :disabled="summaryRefreshing" @click="loadSummary(true)">{{
          msg('refresh')
        }}</MarButton>
      </div>
    </header>
    <div v-if="summaryLoading" class="system-status__feedback" role="status">
      {{ msg('loading') }}
    </div>
    <div v-else-if="summaryError" class="system-status__feedback" role="alert">
      {{ msg('loadFailed') }} <MarButton @click="loadSummary(true)">{{ msg('retry') }}</MarButton>
    </div>
    <div v-else-if="summary" :inert="summaryRefreshing" :aria-busy="summaryRefreshing">
      <p v-if="!summary.enabled" class="system-status__feedback">{{ msg('collectionDisabled') }}</p>
      <p v-else-if="!summary.historyAvailable" class="system-status__feedback">
        {{ msg('historyUnavailable') }}
      </p>
      <template v-if="summary.enabled">
        <div v-if="narrow && days > 30" class="system-status__mobile-pages">
          <MarButton :disabled="mobileOffset === 0" @click="mobilePage(-1)">{{
            msg('previousDays')
          }}</MarButton>
          <span>{{
            msg('visibleDays', {
              from: mobileOffset + 1,
              to: Math.min(days, mobileOffset + 30),
              total: days
            })
          }}</span>
          <MarButton :disabled="mobileOffset + 30 >= days" @click="mobilePage(1)">{{
            msg('nextDays')
          }}</MarButton>
        </div>
        <section
          v-for="group in visibleGroups"
          :key="group.key"
          class="system-status__group"
          :aria-label="msg(`group.${group.key}`)"
        >
          <div class="system-status__axis">
            <h3>
              {{ msg(`group.${group.key}`) }}
              <span>{{ msg('groupCount', { count: group.rows.length }) }}</span>
            </h3>
            <div v-if="summary.startDay && !narrow">
              <span>{{ summary.startDay }}</span
              ><span>{{ dayFor(summary.days - 1) }}</span>
            </div>
          </div>
          <div v-for="key in group.visible" :key="key" class="system-status__row-wrap">
            <div class="system-status__row">
              <MarButton
                class="system-status__row-name"
                text
                :aria-expanded="expandedKey === key"
                @click="toggleRow(key)"
              >
                <span class="system-status__row-label">
                  <span>{{ rowLabel(key) }}</span>
                  <MarTag
                    v-if="key !== 'workbench' && rowFor(key)?.state !== 'normal'"
                    :type="healthTag(rowFor(key)?.state ?? 'unknown')"
                    effect="light"
                  >
                    {{ healthLabel(rowFor(key)?.state ?? 'unknown') }}
                  </MarTag>
                  <span v-else-if="key !== 'workbench'" class="sr-only">{{
                    healthLabel('normal')
                  }}</span>
                </span>
              </MarButton>
              <div
                class="system-status__days"
                :class="{ 'system-status__days--dense': days === 90 }"
                role="toolbar"
                :data-status-row="key"
                :aria-label="msg('historyFor', { row: rowLabel(key) })"
              >
                <button
                  v-for="day in visibleDays(key)"
                  :key="day.index"
                  type="button"
                  class="system-status__day"
                  :class="`system-status__day--${day.state}`"
                  :data-day-index="day.index"
                  :tabindex="dayTabIndex(key, day.index)"
                  :aria-label="dayName(key, day.state, day.index, day.gap)"
                  :title="dayName(key, day.state, day.index, day.gap)"
                  :aria-pressed="expandedKey === key && selectedIndex === day.index"
                  @focus="focusedDay = { key, index: day.index }"
                  @keydown="onDayKeydown($event, key, day.index)"
                  @click="selectDay(key, day.index)"
                ></button>
              </div>
              <div class="system-status__metrics">
                <span v-if="key === 'workbench'">{{
                  msg('handshakes', { count: rowFor(key)?.success ?? 0 })
                }}</span>
                <span v-else>{{
                  samples(key)
                    ? msg('successRate', { rate: successPercent(key) })
                    : msg('notObserved')
                }}</span>
                <span v-if="rowFor(key)?.partial">{{
                  msg('partialCount', { count: rowFor(key)!.partial })
                }}</span>
              </div>
            </div>
            <section
              v-if="expandedKey === key"
              class="system-status__detail"
              :aria-label="msg('detailFor', { row: rowLabel(key) })"
            >
              <p v-if="key !== 'workbench'" class="system-status__stats">
                <span>{{ msg('samples', { count: samples(key) }) }}</span>
                <span>{{ msg('failureCount', { count: rowFor(key)?.failure ?? 0 }) }}</span>
                <span v-if="rowFor(key)?.timed">{{
                  msg('meanTime', {
                    time: formatDuration(rowFor(key)!.totalMs / rowFor(key)!.timed)
                  })
                }}</span>
                <span v-if="rowFor(key)?.issue" class="system-status__issue">{{
                  diagnosticLabel(rowFor(key)!.issue!)
                }}</span>
              </p>
              <p v-if="selectedDay">
                {{ msg('selectedDay', { date: formatDay(selectedDay) }) }}
                <template v-if="selectedDayEntry">
                  ·
                  {{
                    key === 'workbench'
                      ? msg('handshakes', { count: selectedDayEntry.success })
                      : healthLabel(selectedDayEntry.state)
                  }}
                  <span v-if="selectedDayEntry.gap"> · {{ msg('gap') }}</span>
                </template>
              </p>
              <p v-if="detail">{{ msg('detailAsOf', { time: formatTime(detail.asOf) }) }}</p>
              <p v-if="detailLoading" role="status">{{ msg('loading') }}</p>
              <div v-else-if="detailError" role="alert">
                {{ msg('detailFailed') }}
                <MarButton @click="loadDetail(key)">{{ msg('retry') }}</MarButton>
              </div>
              <p v-else-if="detail?.key === 'workbench'">
                {{ msg('lastHandshake', { time: latest('lastSuccess') }) }}
              </p>
              <template v-else-if="detail?.key === key">
                <dl class="system-status__gauges">
                  <div>
                    <dt>{{ msg('lastSuccess') }}</dt>
                    <dd>{{ latest('lastSuccess') }}</dd>
                  </div>
                  <div>
                    <dt>{{ msg('lastFailure') }}</dt>
                    <dd>{{ latest('lastFailure') }}</dd>
                  </div>
                  <div v-for="(value, gauge) in detail.gauges" :key="gauge">
                    <dt>{{ gaugeLabel(key, gauge) }}</dt>
                    <dd>{{ gaugeValue(gauge, value) }}</dd>
                  </div>
                </dl>
                <p v-if="selectedDayEntry" class="system-status__selected-day">
                  {{ dayTotals(selectedDayEntry) }}
                </p>
                <p v-if="selectedDayEntry" class="system-status__selected-day">
                  {{ msg('dayReasons', { reasons: dayReasons(selectedDayEntry) }) }}
                </p>
                <ul v-if="visibleIncidents.length" class="system-status__incidents">
                  <li
                    v-for="incident in visibleIncidents"
                    :key="`${incident.key}-${incident.start}-${incident.reason}`"
                  >
                    <strong>{{ diagnosticLabel(incident.reason) }}</strong
                    ><span>{{ formatTime(incident.start) }} – {{ incidentEndLabel(incident) }}</span
                    ><span>{{ msg('incidentCount', { count: incident.count }) }}</span>
                  </li>
                </ul>
                <p v-else>{{ msg('noIncidents') }}</p>
              </template>
            </section>
          </div>
          <MarButton
            v-if="group.preview.length < group.rows.length"
            text
            class="system-status__more"
            :icon="expandedGroups.has(group.key) ? 'chevron-up' : 'chevron-down'"
            :aria-expanded="expandedGroups.has(group.key)"
            @click="toggleGroup(group)"
          >
            {{
              expandedGroups.has(group.key)
                ? msg('collapseGroup')
                : msg('moreRows', { count: group.rows.length - group.preview.length })
            }}
          </MarButton>
        </section>
        <section class="system-status__group" :aria-label="msg('group.nodes')">
          <h3>{{ msg('group.nodes') }}</h3>
          <div class="system-status__row-wrap">
            <div class="system-status__row system-status__row--nodes">
              <MarButton
                class="system-status__row-name"
                text
                :aria-expanded="expandedKey === 'nodes'"
                @click="toggleRow('nodes')"
              >
                <span class="system-status__row-label">
                  <span>{{ msg('nodeConnections') }}</span>
                  <MarTag type="info" effect="light">{{
                    msg('onlineNodes', { online: summary.online, total: summary.nodes })
                  }}</MarTag>
                </span>
              </MarButton>
              <span class="system-status__node-note">{{
                msg('nodeCoverage', { reporting: summary.reporting, total: summary.nodes })
              }}</span>
            </div>
          </div>
          <section v-if="expandedKey === 'nodes'" class="system-status__detail">
            <p v-if="nodePage">{{ msg('detailAsOf', { time: formatTime(nodePage.asOf) }) }}</p>
            <p v-if="nodeLoading" role="status">{{ msg('loading') }}</p>
            <div v-else-if="nodeError" role="alert">
              {{ msg('detailFailed') }}
              <MarButton @click="loadNodePage(requestedNodePage)">{{ msg('retry') }}</MarButton>
            </div>
            <div v-else-if="nodePage" class="system-status__table-scroll">
              <table :aria-label="msg('nodeHistory')">
                <thead>
                  <tr>
                    <th scope="col">{{ msg('node') }}</th>
                    <th scope="col">{{ msg('nodeState') }}</th>
                    <th scope="col">{{ msg('changedAt') }}</th>
                    <th scope="col">{{ msg('nodeHistory') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <template v-for="node in nodePage.items" :key="node.id"
                    ><tr>
                      <td>{{ node.name }}</td>
                      <td>{{ node.online ? msg('connected') : msg('disconnected') }}</td>
                      <td>{{ formatTime(node.changedAt) }}</td>
                      <td>
                        <details>
                          <summary class="mar-disclosure-summary mar-disclosure-summary--inline">
                            <MarIcon
                              class="mar-disclosure-icon"
                              name="chevron-right"
                              aria-hidden="true"
                            />{{ msg('viewNodeHistory') }}
                          </summary>
                          <ul class="system-status__node-days">
                            <li
                              v-for="day in node.days"
                              :key="day.day"
                              :data-gap="day.gap || undefined"
                            >
                              {{ formatDay(day.day) }} ·
                              {{
                                msg('nodeObservedOnline', {
                                  online: formatDuration(day.onlineMs),
                                  observed: formatDuration(day.observedMs),
                                  disconnects: day.disconnects
                                })
                              }}<span v-if="day.gap"> · {{ msg('gap') }}</span>
                            </li>
                          </ul>
                        </details>
                      </td>
                    </tr></template
                  >
                </tbody>
              </table>
              <nav class="system-status__pager" :aria-label="msg('nodePagination')">
                <MarButton
                  :disabled="nodePage.page <= 1 || nodeLoading"
                  @click="loadNodePage(nodePage.page - 1)"
                  >{{ msg('previousPage') }}</MarButton
                ><span>{{
                  msg('pageOf', {
                    page: nodePage.page,
                    pages: Math.max(1, Math.ceil(nodePage.total / 20)),
                    total: nodePage.total
                  })
                }}</span
                ><MarButton
                  :disabled="nodePage.page * 20 >= nodePage.total || nodeLoading"
                  @click="loadNodePage(nodePage.page + 1)"
                  >{{ msg('nextPage') }}</MarButton
                >
              </nav>
            </div>
          </section>
        </section>
        <p class="system-status__coverage">{{ msg('collectionBoundary') }}</p>
        <section class="system-status__recent" :aria-label="msg('recentIncidents')">
          <h3>{{ msg('recentIncidents') }}</h3>
          <ul v-if="summary.incidents.length">
            <li
              v-for="incident in summary.incidents"
              :key="`${incident.key}-${incident.start}-${incident.reason}`"
            >
              <span>{{ rowLabel(incident.key) }} · {{ diagnosticLabel(incident.reason) }}</span
              ><span>{{ formatTime(incident.start) }} – {{ incidentEndLabel(incident) }}</span>
            </li>
          </ul>
          <p v-else>{{ msg('noIncidents') }}</p>
        </section>
      </template>
    </div>
  </section>
</template>

<style scoped>
.system-status {
  container-type: inline-size;
  max-width: 1080px;
  margin-inline: auto;
  --status-columns: minmax(15rem, 25%) minmax(0, 1fr) minmax(10rem, 17%);
  font-variant-numeric: tabular-nums;
}
.system-status__axis {
  display: grid;
  grid-template-columns: var(--status-columns);
  gap: 16px;
  align-items: baseline;
}
.system-status__axis > div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.system-status__axis > div::before {
  content: '';
  height: 1px;
  background: var(--mar-border-subtle);
  flex: 1;
  order: 1;
  margin-inline: 12px;
}
.system-status__axis span:last-child {
  order: 2;
}
.system-status__conclusion {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  font-weight: 600;
  line-height: 1.6;
}
.system-status__conclusion::before {
  content: '';
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: none;
  background: var(--mar-border-medium);
}
.system-status__conclusion[data-issue='true']::before {
  background: var(--mar-color-warning-accent);
}
.system-status__coverage {
  margin: 0;
  font-size: var(--mar-font-size-meta);
}
.system-status h2 {
  font-size: var(--mar-font-size-title);
}
.system-status__header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}
.system-status__header h2,
.system-status__header p {
  margin: 0;
}
.system-status__header p,
.system-status__coverage {
  margin-top: 6px;
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.system-status__actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
}
.system-status__windows {
  display: flex;
  gap: 2px;
}
.system-status__windows :deep([aria-pressed='true']) {
  background: var(--mar-bg-subtle);
  color: var(--mar-text-primary);
  font-weight: 600;
}
.system-status__group {
  margin-top: 24px;
}
.system-status__group h3,
.system-status__recent h3 {
  font-size: var(--mar-font-size-body);
  margin: 0 0 8px;
}
.system-status__axis h3 span {
  font-size: var(--mar-font-size-meta);
  font-weight: 400;
  color: var(--mar-text-secondary);
  margin-inline-start: 6px;
}
.system-status__more {
  margin-top: 6px;
}
.system-status__stats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  margin: 0 0 12px;
}
.system-status__row-wrap {
  border-bottom: 1px solid color-mix(in srgb, var(--mar-border-subtle) 65%, transparent);
}
.system-status__row {
  display: grid;
  grid-template-columns: var(--status-columns);
  align-items: center;
  gap: 16px;
  padding: 10px 0;
}
.system-status__row .system-status__row-name {
  width: 100%;
  padding-inline: 0;
  justify-content: flex-start;
  color: var(--mar-text-primary);
  text-align: left;
}
.system-status__row-label {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
}
.system-status__days {
  display: grid;
  grid-template-columns: none;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 3px;
  min-width: 0;
  min-height: 24px;
}
.system-status__days--dense {
  gap: 2px;
}
.system-status__day {
  position: relative;
  min-width: 0;
  min-height: 24px;
  padding: 0;
  border: 0;
  background: none;
  cursor: pointer;
}
.system-status__day::before {
  content: '';
  position: absolute;
  inset: 5px 0 auto;
  box-sizing: border-box;
  height: 14px;
  border-radius: 2px;
  background: var(--mar-bg-subtle);
}
.system-status__day--normal::before {
  background: color-mix(in srgb, var(--mar-color-success-text) 60%, var(--mar-color-success-bg));
}
.system-status__day--limited::before {
  background: var(--mar-border-medium);
}
.system-status__day--degraded::before,
.system-status__day--partial::before {
  background: var(--mar-color-warning-accent);
}
.system-status__day--failed::before {
  background: var(--mar-color-danger-text);
}
.system-status__day--unknown::before,
.system-status__day--disabled::before {
  background: var(--mar-border-default);
}
.system-status__day:hover::before {
  height: 17px;
  top: 3px;
}
/* Adjacent dates can be only a few pixels wide in the 90-day window. */
.system-status__day[aria-pressed='true'] {
  border-bottom: 3px solid var(--mar-text-primary);
}
.system-status__day:focus-visible {
  outline: 2px solid var(--mar-control-focus);
  outline-offset: 0;
}
.system-status__metrics {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 5px 12px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  white-space: nowrap;
}
.system-status__issue {
  color: var(--mar-color-warning-text);
}
.system-status__node-note {
  color: var(--mar-text-secondary);
}
.system-status__detail {
  padding: 12px 16px 16px;
  margin: 0 0 8px 18px;
  border-inline-start: 2px solid var(--mar-border-subtle);
  background: var(--mar-bg-subtle);
}
.system-status__gauges {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px 16px;
}
.system-status__gauges div {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.system-status__gauges dt,
.system-status__gauges dd {
  margin: 0;
}
.system-status__gauges dt {
  color: var(--mar-text-secondary);
}
.system-status__selected-day {
  margin: 8px 0;
}
.system-status__incidents,
.system-status__recent ul,
.system-status__node-days {
  list-style: none;
  padding: 0;
  margin: 12px 0 0;
}
.system-status__incidents li,
.system-status__recent li,
.system-status__node-days li {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  padding: 10px 0;
  border-top: 1px solid var(--mar-border-subtle);
}
.system-status__recent {
  margin-top: 24px;
}
.system-status__feedback {
  padding: 12px 0;
}
.system-status__recent p {
  color: var(--mar-text-secondary);
}
.system-status__table-scroll {
  max-width: 100%;
  overflow-x: auto;
}
.system-status__table-scroll table {
  width: 100%;
  border-collapse: collapse;
}
.system-status__table-scroll th,
.system-status__table-scroll td {
  padding: 8px;
  text-align: start;
  border-bottom: 1px solid var(--mar-border-subtle);
  vertical-align: top;
}
.system-status__node-days {
  max-height: 16rem;
  overflow: auto;
}
.system-status__pager {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
  margin-top: 12px;
}
.system-status__mobile-pages {
  display: none;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.system-status__metrics span:first-child {
  color: var(--mar-text-primary);
  font-weight: 600;
}
.system-status__gauges dd {
  font-weight: 600;
  text-align: end;
}
.system-status__gauges div {
  flex-direction: column;
  gap: 3px;
  align-items: flex-start;
}
.system-status__gauges {
  margin: 0;
  grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr));
}
.system-status__row--nodes {
  grid-template-columns: minmax(14rem, 19%) 1fr;
}
/* Reserve 25rem for labels and metrics, two 16px gaps and 90 dates at 5px each. */
@container (max-width: calc(25rem + 482px)) {
  .system-status__row,
  .system-status__axis {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  .system-status__row:not(.system-status__row--nodes) {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 2px 8px;
    padding: 8px 0;
  }
  .system-status__row .system-status__days {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .system-status__row .system-status__metrics {
    grid-column: 2;
    grid-row: 1;
    max-width: 9rem;
    justify-content: flex-end;
  }
  .system-status__axis > div {
    display: none;
  }
  .system-status__days {
    gap: 1px;
  }
}
@media (max-width: 767px) {
  .system-status__header {
    display: grid;
  }
  .system-status__actions {
    width: 100%;
    flex-wrap: wrap;
    justify-content: space-between;
  }
  .system-status__mobile-pages {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-top: 12px;
  }
  .system-status__mobile-pages span {
    color: var(--mar-text-secondary);
    font-size: var(--mar-font-size-meta);
  }
  .system-status__detail {
    margin-inline-start: 4px;
  }
}
@media (forced-colors: active) {
  .system-status__day::before {
    border: 1px solid ButtonText;
    border-radius: 0;
  }
  .system-status__day--unknown::before,
  .system-status__day--disabled::before {
    border-style: dotted;
    border-color: GrayText;
  }
  .system-status__day--limited::before {
    border-style: dashed;
  }
  .system-status__day--degraded::before,
  .system-status__day--partial::before {
    border-block: 4px solid ButtonText;
    border-inline: none;
  }
  .system-status__day--failed::before {
    border-block: 7px solid ButtonText;
    border-inline: none;
  }
  .system-status__windows :deep([aria-pressed='true']) {
    text-decoration: underline;
  }
}
</style>
