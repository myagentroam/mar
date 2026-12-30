<script setup lang="ts">
import { isAccessDenied } from '../util/api-error.js';
import ManagementReadFailure from './settings/ManagementReadFailure.vue';
import { showMessage } from '../service/message-feedback-service.js';
import { translate } from '../service/locale-preference-service.js';
import '@myagentroam/mar-ui/disclosure.css';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { msg, healthLabel, healthTag, elapsed, statusDate } from './system-status-format.js';
import CoreAvailability from './CoreAvailability.vue';
import { statusChecks } from '@myagentroam/protocol';
import type {
  Health,
  NodeStatusPage,
  StatusDay,
  StatusDetail,
  StatusKey,
  StatusSummary
} from '@myagentroam/protocol';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { localePreferenceService } from '../service/locale-preference-service.js';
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
let displayedDays: WindowDays = 30;
const displayedGeneration = ref(0);
const summaryLoading = ref(true);
const historyPending = computed(() => summaryLoading.value && !!summary.value);
const summaryRefreshing = ref(false);
const summaryError = ref(false);
const expandedKey = ref<StatusKey | 'nodes'>();
const selectedIndex = ref<number>();
const selectedDay = computed(() =>
  selectedIndex.value === undefined || !summary.value
    ? undefined
    : statusDate(summary.value.startDay, selectedIndex.value)
);
const detail = ref<StatusDetail>();
const detailLoading = ref(false);
const detailError = ref(false);
const details = new Map<StatusKey, StatusDetail>();
const nodePage = ref<NodeStatusPage>();
const nodeLoading = ref(false);
const nodeError = ref(false);
const requestedNodePage = ref(1);
let summaryAbort: AbortController | undefined;
let detailAbort: AbortController | undefined;
let nodeAbort: AbortController | undefined;
let summaryGeneration = 0;
let detailGeneration = 0;
let nodeGeneration = 0;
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

function rowLabel(key: StatusKey): string {
  return msg(`row.${key}`);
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
  if (['enabled', 'configured', 'inferring', 'running', 'retrying'].includes(gauge))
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
const statisticsOpen = ref(false);
const checks = computed(() =>
  statusChecks.map((key) => ({ key, state: summary.value?.checks?.[key] ?? 'unknown' }))
);
const applicable = computed(() => checks.value.filter((check) => check.state !== 'disabled'));
const passed = computed(() => applicable.value.filter((check) => check.state === 'normal').length);
const affected = computed(() => summary.value?.rows.filter((row) => isAffected(row.state)) ?? []);
const verdict = computed(() => {
  if (affected.value.length || checks.value.some((check) => isAffected(check.state)))
    return 'affected';
  return passed.value && passed.value === applicable.value.length ? 'healthy' : 'incomplete';
});
function latest(field: 'lastSuccess' | 'lastFailure') {
  return formatTime(detail.value?.days.findLast((day) => day[field] !== undefined)?.[field]);
}
function samples(key: StatusKey): number {
  const row = rowFor(key);
  return row ? row.success + row.failure : 0;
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
  if (refresh || summary.value) {
    details.clear();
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
  summaryRefreshing.value = refresh && !!summary.value;
  summaryLoading.value = !summaryRefreshing.value;
  summaryError.value = false;
  try {
    const result = await props.service.summary(days.value, summaryAbort.signal);
    if (generation === summaryGeneration) {
      displayedGeneration.value = generation;
      displayedDays = days.value;
      summary.value = result;
    }
  } catch (error) {
    if (generation === summaryGeneration && !summaryAbort.signal.aborted) {
      if (isAccessDenied(error)) summary.value = undefined;
      if (summary.value) {
        days.value = displayedDays;
        showMessage(translate('common.refreshFailed'), 'error', error);
      } else summaryError.value = true;
    }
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
  } catch (error) {
    if (generation === nodeGeneration && !nodeAbort.signal.aborted) {
      if (isAccessDenied(error)) nodePage.value = undefined;
      nodeError.value = true;
    }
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
  if (key !== 'nodes') selectedIndex.value = days.value - 1;
  if (key === 'nodes') void loadNodePage();
  else void loadDetail(key);
}
function changeWindow(option: WindowDays) {
  if (option === days.value) return;
  days.value = option;
  void loadSummary();
}
onMounted(() => {
  void loadSummary();
});
onBeforeUnmount(() => {
  summaryAbort?.abort();
  detailAbort?.abort();
  nodeAbort?.abort();
});
</script>

<template>
  <section class="system-status" :aria-label="msg('overviewLabel')">
    <div
      v-if="summaryLoading && !summary"
      class="mar-page-loading-state"
      role="progressbar"
      :aria-label="msg('loading')"
    >
      <MarBusyIndicator />
    </div>
    <header v-if="summary" class="system-status__header">
      <div role="status">
        <template v-if="summary.enabled">
          <h2 class="system-status__conclusion" :data-verdict="verdict">{{ msg(verdict) }}</h2>
          <p>
            {{ msg('checkCount', { passed, total: applicable.length }) }}
            <template
              v-if="
                passed > 0 &&
                passed === applicable.length &&
                summary.availability?.overall.healthySince !== undefined
              "
            >
              ·
              {{
                msg('continuous', {
                  time: elapsed(summary.asOf - summary.availability.overall.healthySince)
                })
              }}</template
            >
            <span class="sample-time"
              >{{ msg('asOf', { time: formatTime(summary.asOf) }) }} · {{ summary.timeZone }}</span
            >
          </p>
        </template>
        <h2 v-else>{{ msg('overview') }}</h2>
      </div>
      <MarButton
        icon="refresh"
        :loading="summaryRefreshing"
        :disabled="summaryRefreshing || summaryLoading"
        @click="loadSummary(true)"
        >{{ msg('refresh') }}</MarButton
      >
    </header>
    <ManagementReadFailure
      v-if="summaryError"
      :message="msg('loadFailed')"
      @retry="loadSummary(true)"
    />
    <div v-if="summary">
      <p v-if="!summary.enabled" class="system-status__feedback">{{ msg('collectionDisabled') }}</p>
      <p v-else-if="!summary.historyAvailable" class="system-status__feedback">
        {{ msg('historyUnavailable') }}
      </p>
      <template v-if="summary.enabled">
        <div>
          <p v-if="summary.checks?.hosting === 'failed'" class="system-status__issue">
            {{ msg(summary.hosting?.online === 0 ? 'hostsOffline' : 'hostsUnavailable') }}
          </p>
          <p v-else-if="summary.checks?.hosting === 'partial'" class="system-status__issue">
            {{ msg('hostsFull') }}
          </p>
          <p v-for="row in affected" :key="row.key" class="system-status__issue">
            {{ rowLabel(row.key) }}{{ msg('issueSeparator') }}{{ healthLabel(row.state)
            }}<template v-if="row.issue"> · {{ diagnosticLabel(row.issue) }}</template>
          </p>
          <p
            v-if="summary.hosting?.total && summary.checks?.hosting !== 'normal'"
            class="system-status__coverage"
          >
            {{
              msg('hostingCount', {
                count: summary.hosting.available,
                total: summary.hosting.total
              })
            }}
          </p>
        </div>
        <div class="system-status__history">
          <p>{{ msg('dailyHistory', { days, timeZone: summary.timeZone }) }}</p>
          <div class="system-status__windows" :aria-label="msg('windowLabel')">
            <MarButton
              v-for="option in [7, 30, 90] as const"
              :key="option"
              text
              :aria-pressed="days === option"
              @click="changeWindow(option)"
              >{{ msg('days', { days: option }) }}</MarButton
            >
          </div>
        </div>
        <div class="system-status__results">
          <div
            v-if="historyPending"
            class="system-status__waiting"
            role="progressbar"
            :aria-label="msg('loading')"
          >
            <MarBusyIndicator class="mar-page-loading-indicator" />
          </div>
          <div
            :class="{ 'history-hidden': historyPending }"
            :inert="summaryRefreshing || historyPending"
            :aria-busy="summaryRefreshing || historyPending"
          >
            <CoreAvailability
              :key="displayedGeneration"
              :summary="summary"
              :format-day="formatDay"
              :format-time="formatTime"
            />
            <MarButton
              class="system-status__toggle"
              text
              :icon="statisticsOpen ? 'chevron-up' : 'chevron-down'"
              :aria-expanded="statisticsOpen"
              @click="statisticsOpen = !statisticsOpen"
              >{{ msg('statistics') }}</MarButton
            >
            <template v-if="statisticsOpen">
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
                </div>
                <div v-for="key in group.visible" :key="key" class="system-status__row-wrap">
                  <div class="system-status__row">
                    <MarButton
                      class="system-status__row-name"
                      :data-metric="key"
                      text
                      :aria-expanded="expandedKey === key"
                      @click="toggleRow(key)"
                    >
                      <span class="system-status__row-label">
                        <span>{{ rowLabel(key) }}</span>
                        <MarTag
                          v-if="key !== 'workbench' && isAffected(rowFor(key)?.state)"
                          :type="healthTag(rowFor(key)?.state ?? 'unknown')"
                          effect="light"
                        >
                          {{ healthLabel(rowFor(key)?.state ?? 'unknown') }}
                        </MarTag>
                      </span>
                    </MarButton>
                    <div class="system-status__metrics">
                      <span v-if="key === 'workbench'">{{
                        msg('handshakes', { count: rowFor(key)?.success ?? 0 })
                      }}</span>
                      <span v-else>{{
                        samples(key)
                          ? msg('successRate', { rate: successPercent(key) })
                          : msg('notObserved')
                      }}</span>
                      <span v-if="key !== 'workbench' && samples(key)">{{
                        msg('samples', { count: samples(key) })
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
                    <div
                      v-if="detail && selectedIndex !== undefined"
                      class="system-status__selector"
                    >
                      <MarButton :disabled="selectedIndex === 0" @click="selectedIndex--">{{
                        msg('previousDay')
                      }}</MarButton>
                      <MarButton :disabled="selectedIndex === days - 1" @click="selectedIndex++">{{
                        msg('nextDay')
                      }}</MarButton>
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
                    </div>
                    <p v-if="detail" class="system-status__as-of">
                      {{ msg('detailAsOf', { time: formatTime(detail.asOf) }) }}
                    </p>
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
                      <p v-if="selectedDayEntry">
                        {{ dayTotals(selectedDayEntry) }}
                      </p>
                      <p v-if="selectedDayEntry">
                        {{ msg('dayReasons', { reasons: dayReasons(selectedDayEntry) }) }}
                      </p>
                      <ul v-if="visibleIncidents.length" class="system-status__incidents">
                        <li
                          v-for="incident in visibleIncidents"
                          :key="`${incident.key}-${incident.start}-${incident.reason}`"
                        >
                          <strong>{{ diagnosticLabel(incident.reason) }}</strong
                          ><span
                            >{{ formatTime(incident.start) }} –
                            {{ incidentEndLabel(incident) }}</span
                          ><span>{{ msg('incidentCount', { count: incident.count }) }}</span>
                        </li>
                      </ul>
                      <p v-else class="system-status__empty">{{ msg('noIncidents') }}</p>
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
                  <p v-if="nodePage" class="system-status__as-of">
                    {{ msg('detailAsOf', { time: formatTime(nodePage.asOf) }) }}
                  </p>
                  <p v-if="nodeLoading" role="status">{{ msg('loading') }}</p>
                  <div v-else-if="nodeError" role="alert">
                    {{ msg('detailFailed') }}
                    <MarButton @click="loadNodePage(requestedNodePage)">{{
                      msg('retry')
                    }}</MarButton>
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
                                <summary
                                  class="mar-disclosure-summary mar-disclosure-summary--inline"
                                >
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
                    <span
                      >{{ rowLabel(incident.key) }} · {{ diagnosticLabel(incident.reason) }}</span
                    ><span
                      >{{ formatTime(incident.start) }} – {{ incidentEndLabel(incident) }}</span
                    >
                  </li>
                </ul>
                <p v-else class="system-status__empty">{{ msg('noIncidents') }}</p>
              </section>
            </template>
          </div>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.system-status {
  flex: 1;
  display: flex;
  flex-direction: column;
  container-type: inline-size;
  --status-columns: minmax(0, 1fr) auto;
  font-variant-numeric: tabular-nums;
}
.system-status__results {
  position: relative;
}
.history-hidden {
  visibility: hidden;
}
.system-status__waiting {
  position: absolute;
  inset: 0 0 auto;
  display: grid;
  place-items: center;
  min-block-size: 16rem;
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
.system-status__conclusion[data-verdict='healthy']::before {
  background: var(--mar-color-success-text);
}
.system-status__selector {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.system-status__toggle {
  margin-block: 18px 8px;
}
.sample-time {
  display: block;
  margin-top: 3px;
}
.system-status__history {
  padding-top: 12px;
  border-top: 1px solid var(--mar-border-subtle);
  margin-top: 18px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.system-status__conclusion[data-verdict='affected']::before {
  background: var(--mar-color-warning-accent);
}
.system-status__coverage {
  margin: 0;
  font-size: var(--mar-font-size-meta);
}
.system-status__history p {
  margin: 0;
}
.system-status h2 {
  font-size: var(--mar-font-size-page-title);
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
.system-status__windows {
  border: 1px solid var(--mar-border-subtle);
  border-radius: 8px;
  padding: 2px;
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
  font-weight: 600;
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
.system-status__metrics {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 5px 12px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  white-space: normal;
}
.system-status__issue {
  color: var(--mar-color-warning-text);
}
.system-status__node-note {
  color: var(--mar-text-secondary);
}
.system-status__detail {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  margin-bottom: 12px;
  border-radius: var(--mar-radius-surface);
  background: var(--mar-bg-subtle);
  font-size: var(--mar-font-size-detail);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.system-status__detail p,
.system-status__detail dl,
.system-status__detail dd {
  margin: 0;
}
.system-status__detail .system-status__incidents,
.system-status__detail .system-status__pager {
  margin-top: 0;
}
.system-status__as-of,
.system-status__empty,
.system-status__gauges dt {
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.system-status__gauges {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr));
  gap: 10px 16px;
  padding-block: 10px;
  border-block: 1px solid var(--mar-border-subtle);
}
.system-status__gauges dd {
  font-weight: 500;
  margin-top: 3px;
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
.system-status__row--nodes {
  grid-template-columns: minmax(14rem, 19%) 1fr;
}

@container (max-width: 38rem) {
  .system-status__row {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  .system-status__row:not(.system-status__row--nodes) {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 2px 8px;
    padding: 8px 0;
  }
  .system-status__row .system-status__metrics {
    grid-column: 2;
    grid-row: 1;
    max-width: 9rem;
    justify-content: flex-end;
  }
}
@container (max-width: 520px) {
  .system-status__header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
  }
  .system-status__header [role='status'] {
    display: grid;
    grid-template-columns: subgrid;
    grid-column: 1/-1;
    grid-row: 1;
  }
  .system-status__header h2 {
    font-size: var(--mar-font-size-title);
    text-wrap: balance;
    min-height: var(--mar-utility-control-size);
  }
  .system-status__header p {
    grid-column: 1/-1;
    text-wrap: balance;
  }
  .system-status__header :deep(button) {
    grid-column: 2;
    grid-row: 1;
    justify-self: end;
  }
}
@media (max-width: 767px) {
  .system-status__header {
    align-items: flex-start;
    gap: 8px;
  }
  .system-status__header :deep(button) {
    flex-shrink: 0;
  }

  .system-status__detail {
    padding: 12px;
  }
}
@media (forced-colors: active) {
  .system-status__windows :deep([aria-pressed='true']) {
    text-decoration: underline;
  }
}
</style>
