<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarTag } from '@myagentroam/mar-ui/tag';
import {
  statusChecks,
  type StatusCheck,
  type StatusSummary,
  type AvailabilityKey,
  type AvailabilityDay,
  type Health
} from '@myagentroam/protocol';
import { msg, healthLabel, healthTag, elapsed, statusDate } from './system-status-format.js';
const props = defineProps<{
  summary: StatusSummary;
  formatDay: (day: string) => string;
  formatTime: (at: number) => string;
}>();
const days = computed(() => props.summary.days);
const root = ref<HTMLElement>();
const selected = ref<{ key: AvailabilityKey; index: number }>();
const focusedDay = ref<{ key: AvailabilityKey; index: number }>();
const tracks: readonly AvailabilityKey[] = ['overall', ...statusChecks];
function name(key: AvailabilityKey) {
  return msg('check.' + key);
}
function streak(key: StatusCheck) {
  if (props.summary.checks?.[key] !== 'normal') return '—';
  const start = props.summary.availability?.[key].healthySince;
  return start === undefined ? '—' : elapsed(props.summary.asOf - start);
}
function percent(healthy: number, observed: number) {
  if (!observed) return msg('notObserved');
  if (healthy === observed) return '100%';
  return Math.min(99.99, (healthy * 100) / observed).toFixed(2) + '%';
}
const overall = computed(() => props.summary.availability?.overall);
const selectedDay = computed(() => {
  const entry = selected.value;
  if (!entry) return;
  const row = props.summary.availability?.[entry.key].days[entry.index];
  if (row) return dayName(entry.key, row, entry.index);
});
// Classify measured time before rounding; the worst observation stays in the day label.
function availabilityBand({ healthyMs, observedMs }: AvailabilityDay) {
  if (!observedMs) return 'unknown';
  if (healthyMs === observedMs) return 'full';
  const rate = healthyMs / observedMs;
  if (rate >= 0.99) return 'high';
  if (rate >= 0.95) return 'reduced';
  if (rate >= 0.9) return 'low';
  return 'critical';
}
const mobileOffset = ref(0);
const narrow = ref(false);
let viewportQuery: MediaQueryList | undefined;
let viewportChange: ((event: MediaQueryListEvent) => void) | undefined;
function checkLabel(state: Health) {
  if (state === 'unknown') return msg('unverified');
  return state === 'failed' || state === 'degraded' ? msg('attention') : healthLabel(state);
}
function dayFor(index: number) {
  return statusDate(props.summary.startDay, index);
}
function dayName(
  key: AvailabilityKey,
  { state, gap, healthyMs, observedMs }: AvailabilityDay,
  index: number
): string {
  const label = msg('dayAccessibleName', {
    row: name(key),
    date: props.formatDay(dayFor(index)),
    state: state === 'failed' ? msg('unavailable') : healthLabel(state)
  });
  const status = gap ? `${label} · ${msg('gap')}` : label;
  if (!observedMs) return status;
  // Truncate daily rates so a value just below a cutoff never displays as the next band.
  const rate = (Math.floor((healthyMs * 10000) / observedMs) / 100).toFixed(2) + '%';
  return (
    status +
    ' · ' +
    msg('measured', { time: elapsed(observedMs), rate: healthyMs === observedMs ? '100%' : rate })
  );
}
function visibleDays(key: AvailabilityKey) {
  const row = props.summary.availability?.[key];
  if (!row) return [];
  const start = narrow.value ? mobileOffset.value : 0;
  const end = narrow.value ? Math.min(row.days.length, start + 30) : row.days.length;
  return row.days.slice(start, end).map((day, offset) => ({
    band: availabilityBand(day),
    index: start + offset,
    label: dayName(key, day, start + offset)
  }));
}
function dayTabIndex(key: AvailabilityKey, index: number): number {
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
function onDayKeydown(event: KeyboardEvent, key: AvailabilityKey, index: number): void {
  const count = days.value;
  let target: number | undefined;
  if (event.key === 'ArrowRight') target = Math.min(count - 1, index + 1);
  else if (event.key === 'ArrowLeft') target = Math.max(0, index - 1);
  else if (event.key === 'Home') target = 0;
  else if (event.key === 'End') target = count - 1;
  if (target === undefined || target < 0) return;
  event.preventDefault();
  focusedDay.value = { key, index: target };
  if (narrow.value) showPage(target);
  void nextTick(() => {
    root.value
      ?.querySelector<HTMLButtonElement>(`[data-status-row="${key}"] [data-day-index="${target}"]`)
      ?.focus();
  });
}
function pageStart(index: number): number {
  return Math.floor(index / 30) * 30;
}
function showPage(index: number) {
  mobileOffset.value = pageStart(index);
  if (selected.value && pageStart(selected.value.index) !== mobileOffset.value)
    selected.value = undefined;
}
function mobilePage(direction: -1 | 1): void {
  const last = Math.max(0, props.summary.days - 30);
  showPage(Math.min(last, Math.max(0, mobileOffset.value + direction * 30)));
}
onMounted(() => {
  viewportQuery = window.matchMedia('(max-width: 767px)');
  narrow.value = viewportQuery.matches;
  if (narrow.value) showPage(days.value - 1);
  viewportChange = (event) => {
    narrow.value = event.matches;
    if (event.matches) {
      // Keep the focused button mounted, or retain the selected detail's date.
      const focused = document.activeElement?.matches('.system-status__day')
        ? focusedDay.value?.index
        : undefined;
      showPage(focused ?? selected.value?.index ?? props.summary.days - 1);
    }
  };
  viewportQuery.addEventListener('change', viewportChange);
});
onBeforeUnmount(() => {
  if (viewportQuery && viewportChange) viewportQuery.removeEventListener('change', viewportChange);
});
</script>
<template>
  <section ref="root" class="availability" :aria-label="name('overall')">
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

    <template v-for="key in tracks" :key="key">
      <div v-if="key === 'server'" class="titles">
        <span>{{ msg('service') }}</span
        ><span>{{ msg('current') }}</span
        ><span>{{ msg('period', { days }) }}</span
        ><span>{{ msg('streak') }}</span>
      </div>
      <div :class="key === 'overall' ? 'overall' : 'service'">
        <template v-if="key === 'overall'">
          <div>
            <strong>{{ name(key) }}</strong
            ><span v-if="overall?.observedMs" class="observed">{{
              msg('observationTime', { time: elapsed(overall.observedMs) })
            }}</span>
          </div>
          <strong class="rate" v-if="overall?.observedMs">{{
            percent(overall.healthyMs, overall.observedMs)
          }}</strong>
        </template>
        <template v-else
          ><span
            >{{ name(key)
            }}<small
              v-if="key === 'hosting' && summary.hosting?.total"
              :title="
                msg('hostingCount', {
                  count: summary.hosting.available,
                  total: summary.hosting.total
                })
              "
            >
              {{ summary.hosting.available }}/{{ summary.hosting.total }}</small
            ></span
          ><span
            ><MarTag :type="healthTag(summary.checks?.[key] ?? 'unknown')" effect="light">{{
              checkLabel(summary.checks?.[key] ?? 'unknown')
            }}</MarTag></span
          ></template
        >
        <div
          class="system-status__days"
          :class="{ 'system-status__days--dense': days === 90 }"
          role="toolbar"
          :data-status-row="key"
          :aria-label="msg('historyFor', { row: name(key) })"
        >
          <button
            v-for="day in visibleDays(key)"
            :key="day.index"
            type="button"
            class="system-status__day"
            :class="`system-status__day--${day.band}`"
            :data-day-index="day.index"
            :tabindex="dayTabIndex(key, day.index)"
            :aria-label="day.label"
            :title="day.label"
            :aria-pressed="selected?.key === key && selected.index === day.index"
            @focus="focusedDay = { key, index: day.index }"
            @keydown="onDayKeydown($event, key, day.index)"
            @click="selected = { key, index: day.index }"
          ></button>
        </div>

        <span v-if="key !== 'overall'" class="streak"
          ><span>{{ msg('streak') }} </span>{{ streak(key) }}</span
        >
        <div v-else class="axis">
          <span>{{ formatDay(dayFor(narrow ? mobileOffset : 0)) }}</span
          ><span v-if="overall?.days.some((day) => day.gap)">{{ msg('gapsNote') }}</span
          ><span>{{
            formatDay(dayFor(narrow ? Math.min(days - 1, mobileOffset + 29) : days - 1))
          }}</span>
        </div>
      </div>
      <p v-if="selected?.key === key" role="status">{{ selectedDay }}</p>
    </template>
    <section class="events">
      <h3>{{ msg('recentCore') }}</h3>
      <p v-if="!summary.coreEvents?.length">{{ msg('noIncidents') }}</p>
      <ol v-else>
        <li v-for="e in summary.coreEvents" :key="e.key + ':' + e.start" :data-peak="e.peak">
          <div class="event-title">
            <strong
              >{{ name(e.key) }} ·
              {{ e.peak === 'failed' ? msg('unavailable') : healthLabel(e.peak) }}</strong
            >
            <MarTag
              :type="e.end !== undefined ? 'success' : e.interrupted ? 'info' : healthTag(e.peak)"
              effect="light"
              >{{
                e.end !== undefined
                  ? msg('restored')
                  : e.interrupted
                    ? msg('interrupted')
                    : msg('ongoing')
              }}</MarTag
            >
          </div>
          <div class="event-meta">
            <time :datetime="new Date(e.start).toISOString()">{{ formatTime(e.start) }}</time>
            <span
              >·
              {{
                msg(e.interrupted ? 'observedDuration' : 'incidentDuration', {
                  time: elapsed((e.interrupted ? e.last : (e.end ?? e.last)) - e.start)
                })
              }}</span
            >
          </div>
        </li>
      </ol>
    </section>
  </section>
</template>
<style scoped>
.availability {
  --columns: minmax(9rem, 20%) 12% minmax(0, 1fr) 17%;
  font-size: var(--mar-font-size-body);
}
.service small {
  margin-inline-start: 8px;
  color: var(--mar-text-secondary);
  white-space: nowrap;
}
.titles,
.service {
  display: grid;
  grid-template-columns: var(--columns);
  align-items: center;
  padding: 12px 0;
  border-bottom: 1px solid var(--mar-border-subtle);
}
.titles,
.axis,
.event-meta,
.availability p,
.observed {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.overall {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 16px 0 16px;
}
.overall .system-status__days,
.axis {
  width: 100%;
}
.axis {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px;
}
.streak,
.titles span:last-child {
  text-align: end;
}
.streak span {
  display: none;
}
.rate {
  font-size: var(--mar-font-size-display);
  letter-spacing: -0.025em;
}
.observed {
  display: block;
  margin-top: 3px;
}
.overall strong:first-child,
.events h3 {
  font-size: var(--mar-font-size-title);
}
.events {
  margin-top: 28px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--mar-border-subtle);
}
.events h3 {
  margin: 0 0 6px;
  font-weight: 600;
}
.events ol {
  margin: 0;
  padding: 0;
  list-style: none;
}
.events li {
  position: relative;
  padding: 12px 0 12px 22px;
  line-height: 1.5;
}
.events li::before {
  content: '';
  position: absolute;
  left: 1px;
  top: 18px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--mar-color-warning-accent);
}
.events li[data-peak='failed']::before {
  background: var(--mar-color-danger-text);
}
.events li:not(:last-child)::after {
  content: '';
  position: absolute;
  left: 4.5px;
  top: 30px;
  bottom: -14px;
  border-left: 1px solid var(--mar-border-default);
}
.event-title,
.event-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
}
.event-meta {
  margin-top: 3px;
  column-gap: 5px;
}
.system-status__mobile-pages {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: var(--mar-font-size-meta);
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
.service .system-status__days--dense {
  gap: 1px;
}
.service .system-status__days--dense .system-status__day::before {
  border-radius: 1px;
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
  inset: 6px 0 auto;
  box-sizing: border-box;
  height: 12px;
  border-radius: 2px;
  background: var(--mar-bg-subtle);
}
.system-status__day--full::before {
  background: var(--mar-color-success-text);
}
.system-status__day--high::before {
  background: color-mix(in oklab, var(--mar-color-success-text) 65%, var(--mar-color-success-bg));
}
[data-theme='dark'] .system-status__day--full::before {
  background: color-mix(in oklab, var(--mar-color-success-text) 65%, var(--mar-color-success-bg));
}
[data-theme='dark'] .system-status__day--high::before {
  background: var(--mar-color-success-text);
}
.system-status__day--reduced::before {
  background: var(--mar-color-warning-accent);
}
.system-status__day--low::before {
  background: color-mix(
    in oklab,
    var(--mar-color-warning-accent) 52%,
    var(--mar-color-danger-text)
  );
}
.system-status__day--critical::before {
  background: var(--mar-color-danger-text);
}
.system-status__day--unknown::before {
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
.system-status__day:focus-visible:not(:where([data-mar-quiet-focus])) {
  outline: 2px solid var(--mar-control-focus);
  outline-offset: 0;
}

.overall .system-status__day::before {
  height: 22px;
  top: 1px;
}
@container (max-width:720px) {
  .titles {
    display: none;
  }
  .service {
    grid-template-columns: minmax(0, auto) auto 1fr;
    gap: 4px 8px;
    padding: 8px 0;
  }
  .service .system-status__days {
    grid-column: 1/-1;
    grid-row: 2;
  }
  .streak {
    text-wrap: balance;
    grid-column: 3;
    grid-row: 1;
    font-size: var(--mar-font-size-meta);
  }
  .streak span {
    display: inline;
    margin-inline-end: 5px;
  }
  .system-status__days {
    gap: 1px;
  }
  .rate {
    font-size: var(--mar-font-size-page-title);
  }
  .axis span:nth-child(2):not(:last-child) {
    order: 3;
    width: 100%;
  }
}
@media (forced-colors: active) {
  .system-status__day::before {
    border: 1px solid ButtonText;
    border-radius: 0;
  }
  .system-status__day--unknown::before {
    border-style: dotted;
    border-color: GrayText;
  }
  .system-status__day--high::before {
    border-style: dashed;
  }
  .system-status__day--reduced::before {
    border: 3px double ButtonText;
  }
  .system-status__day--low::before {
    border-block: 4px solid ButtonText;
    border-inline: none;
  }
  .system-status__day--critical::before {
    border-block: 7px solid ButtonText;
    border-inline: none;
  }
}
</style>
