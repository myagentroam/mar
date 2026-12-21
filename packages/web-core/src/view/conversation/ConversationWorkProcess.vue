<script setup lang="ts">
import { computed, nextTick, onMounted, onUpdated, ref, watch } from 'vue';
import { animateContent, textReveal } from '@myagentroam/markdown-preview/reveal';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import ConversationProcessDuration from './ConversationProcessDuration.vue';
import SessionPerformanceInfo from './SessionPerformanceInfo.vue';
import { translate } from '../../service/locale-preference-service.js';
import {
  conversationProcessLabel,
  type ConversationProcessBlock
} from '../../util/conversation-work-process.js';
import type { RunPerformance } from '@myagentroam/protocol';
import { sessionTiming } from '../../util/session-performance-presentation.js';

const props = defineProps<{
  block: ConversationProcessBlock;
  synchronized: boolean;
  entering?: boolean;
  captureRenderAnchor?: (mode: 'window') => () => void;
  retainKnownActivity?: boolean;
  performance?: RunPerformance | undefined;
  responseSince?: number | undefined;
  historyHitId?: string | undefined;
}>();
const root = ref<HTMLElement>();
const manualOpen = defineModel<boolean | null>('manualOpen', { default: null });
const emit = defineEmits<{ bodyFocus: [inside: boolean] }>();
const open = computed(
  () => manualOpen.value ?? (props.historyHitId !== undefined || props.block.active)
);
function leaveBody(event: FocusEvent) {
  if (
    event.relatedTarget instanceof Node &&
    (event.currentTarget as HTMLElement).contains(event.relatedTarget)
  )
    return;
  emit('bodyFocus', false);
}
const statusLabel = computed(() =>
  conversationProcessLabel(props.block, props.synchronized, props.retainKnownActivity)
);
const showActiveProgress = computed(() => props.synchronized);
const observedPerformance = computed(() =>
  props.synchronized && props.block.runId === props.performance?.runId
    ? props.performance
    : undefined
);
const performanceDetails = computed(() => sessionTiming(observedPerformance.value, true));
const heading = ref<HTMLButtonElement>();
// Reveal a new preview or metric once, not on text changes, ticks or history mount.
let wasSynchronized = false;
onUpdated(() => {
  wasSynchronized = props.synchronized;
});
function revealText(node: HTMLElement) {
  if (
    !props.block.active ||
    (!wasSynchronized && !props.entering) ||
    document.hidden ||
    matchMedia('(prefers-reduced-motion: reduce)').matches
  )
    return;
  node.animate(
    { opacity: [textReveal.opacity, 1] },
    { id: 'mar-process-text', duration: textReveal.duration, easing: 'ease-out' }
  );
}
// Decide before insertion, while synchronization still describes the previous render.
const vProcessText = { beforeMount: revealText };
onMounted(() => {
  wasSynchronized = props.synchronized;
  if (props.entering && heading.value) animateContent(heading.value, 'mar-process-heading');
});
watch([open, () => props.historyHitId], async ([isOpen, hit], [wasOpen, previousHit]) => {
  if (isOpen === wasOpen || hit !== previousHit) return;
  const element = root.value;
  const scroll = element?.closest<HTMLElement>('.conversation-scroll');
  if (!element || !scroll) return;
  // Resize observation owns tail following. Only a process above the reader
  // needs anchor compensation; total growth may include unrelated live output.
  if (element.getBoundingClientRect().bottom > scroll.getBoundingClientRect().top) return;
  const restore = props.captureRenderAnchor?.('window');
  await nextTick();
  if (element.isConnected) restore?.();
});
</script>

<template>
  <section ref="root" class="conversation-process is-group" :data-process-id="block.groupId">
    <Transition
      name="process-summary"
      @before-leave="(el) => el.setAttribute('aria-hidden', 'true')"
    >
      <p
        v-if="block.active && synchronized && block.preview"
        v-process-text
        class="process-summary"
      >
        {{ block.preview.text }}
      </p>
    </Transition>
    <div class="process-heading-row">
      <button
        type="button"
        ref="heading"
        class="process-heading"
        :aria-expanded="open"
        @click="manualOpen = !open"
      >
        <MarIcon name="chevron-right" class="process-chevron" :class="{ 'is-open': open }" />
        <span
          class="process-meta process-activity"
          :class="{
            'is-active': block.active && showActiveProgress,
            'is-completed': block.status === 'completed'
          }"
        >
          <MarBusyIndicator
            v-if="block.active && showActiveProgress"
            class="process-activity-indicator"
          />
          <span class="process-activity-label">{{ statusLabel }}</span>
        </span>
        <ConversationProcessDuration :block="block" :show-active-progress="showActiveProgress" />
        <span v-if="block.partial" class="process-meta">{{
          translate('conversationProcess.partial')
        }}</span>
      </button>
      <div
        v-if="
          performanceDetails.length || observedPerformance?.usage || responseSince !== undefined
        "
        class="process-metrics"
      >
        <span v-if="performanceDetails.length" class="process-performance"
          ><span v-for="(field, i) in performanceDetails" :key="field.key" v-process-text
            >{{ i ? ' · ' : '· ' }}{{ field.text }}</span
          ></span
        >
        <SessionPerformanceInfo
          :performance="observedPerformance"
          :response-since="responseSince"
        />
      </div>
    </div>
    <div
      class="process-body"
      :class="{ 'is-collapsed': !open }"
      :aria-hidden="!open"
      :inert="!open"
    >
      <Transition name="process-content">
        <div
          v-if="open"
          class="process-content"
          @focusin="emit('bodyFocus', true)"
          @focusout="leaveBody"
        >
          <slot />
        </div>
      </Transition>
    </div>
  </section>
</template>

<style scoped>
.conversation-process,
.process-content {
  min-width: 0;
}
.process-heading-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  column-gap: var(--conversation-record-gap, 8px);
  padding-inline: var(--conversation-item-inset, 12px);
  border-radius: var(--mar-radius-control);
}
.process-heading {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: var(--conversation-record-gap, 8px);
  max-width: 100%;
  min-width: 0;
  padding: 4px 0;
  border: 0;
  background: transparent;
  color: var(--mar-text-primary);
  font: inherit;
  font-size: var(--mar-font-size-body);
  line-height: 20px;
  text-align: start;
  cursor: pointer;
  border-radius: var(--mar-radius-control);
}
@media (hover: hover) and (pointer: fine) {
  .process-heading-row:hover {
    background-color: var(--mar-fill-row-hover);
  }
}
.process-heading-row:active {
  background-color: var(--mar-fill-row-hover);
}
.process-chevron {
  /* This row disclosure matches the nested summary arrows, not standalone mobile actions. */
  font-size: inherit;
  width: 1em;
  height: 1em;
  flex: none;
  transition: transform var(--mar-motion-duration-fast);
}
.process-chevron.is-open {
  transform: rotate(90deg);
}
.process-meta {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.process-metrics {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  font-size: var(--mar-font-size-body);
  line-height: 20px;
}
.process-performance {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  color: var(--mar-text-secondary);
  font-variant-numeric: tabular-nums;
  text-box: trim-both cap alphabetic;
  overflow-wrap: anywhere;
}
.process-summary {
  margin: 0 var(--conversation-item-inset, 12px) var(--conversation-record-gap, 4px);
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.process-activity {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 0.34rem;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-body);
  font-weight: 500;
}
.process-activity.is-active {
  font-weight: 600;
}
/* Keep the label aligned when the ring disappears, without a completion icon. */
.process-activity.is-completed::before {
  content: '';
}
.process-activity.is-completed::before,
.process-activity-indicator {
  flex: none;
  width: 10px;
  height: 10px;
}
.process-activity-indicator {
  border-width: 1.5px;
  color: var(--mar-conversation-activity-fg);
}
@media (prefers-reduced-motion: no-preference) {
  .process-summary-leave-active {
    height: 1.5em;
    transition:
      height var(--mar-motion-duration-fast),
      margin-bottom var(--mar-motion-duration-fast),
      opacity var(--mar-motion-duration-collapse);
  }
  .process-summary-leave-to {
    height: 0;
    margin-bottom: 0;
    opacity: 0;
  }
}
.process-activity-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.process-body {
  display: grid;
  grid-template-rows: 1fr;
  transition: grid-template-rows var(--mar-motion-duration-fast);
}
.process-body.is-collapsed {
  grid-template-rows: 0fr;
}
.process-content {
  display: grid;
  gap: var(--conversation-record-gap, 8px);
  min-height: 0;
}
.process-content-enter-active,
.process-content-leave-active {
  transition: opacity var(--mar-motion-duration-fast);
}
.process-content-enter-from,
.process-content-leave-to {
  opacity: 0;
}
.is-group .process-content {
  overflow: hidden;
  padding-inline-start: 8px;
}
@media (max-width: 767px) {
  .is-group .process-content {
    padding-inline-start: 4px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .process-body,
  .process-chevron,
  .process-content-enter-active,
  .process-content-leave-active {
    transition: none;
  }
}
</style>
