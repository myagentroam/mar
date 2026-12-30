<script lang="ts">
import ConversationScroll from './ConversationScroll.vue';
import ConversationTimeline from './ConversationTimeline.vue';
import ConversationComposer from '../composer/ConversationComposer.vue';

// Adapters supply domain actions. The window owns first paint, activity and editor placement.
export type WindowHistory = Omit<
  InstanceType<typeof ConversationScroll>['$props'],
  'loadingInitial' | 'interrupted' | 'fadeEdges'
>;
export type WindowTimeline = Omit<
  InstanceType<typeof ConversationTimeline>['$props'],
  'initializing' | 'synchronized' | 'retainKnownActivity' | 'hosted'
>;
export type WindowComposer = Omit<
  InstanceType<typeof ConversationComposer>['$props'],
  'activityContext' | 'connectionLabel' | 'connectionBusy' | 'nodeOffline'
>;
</script>
<script setup lang="ts">
import { computed, ref } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
const props = defineProps<{
  history?: WindowHistory | undefined;
  timeline?: WindowTimeline | undefined;
  composer?: WindowComposer | undefined;
  hosted?: boolean;
  draft?: boolean;
  disconnected: boolean;
  nodeOffline?: boolean;
  pending?: boolean;
}>();
// Before the first hosted snapshot there is no editor to announce reconnection.
const reconnectingHistory = computed(() => props.hosted && props.disconnected && !props.composer);
// A cached snapshot (even an empty conversation) is content, not an initial load.
const loading = computed(
  () =>
    reconnectingHistory.value ||
    (props.pending &&
      (!props.hosted || !props.timeline || props.history?.initialLoadFailed === true))
);
// The history retry owns its own progress. Page reconnection takes precedence over Node state.
const showOffline = computed(() => props.nodeOffline && !props.disconnected && !loading.value);
const editor = ref<InstanceType<typeof ConversationComposer>>();
defineExpose({ editor });
</script>
<template>
  <ConversationScroll
    v-if="history"
    v-bind="history"
    fade-edges
    :class="{ 'conversation-timeline-scroll': hosted }"
    :loading-initial="loading"
    :interrupted="reconnectingHistory"
  >
    <template v-if="$slots['empty-description']" #empty-description
      ><slot name="empty-description"
    /></template>
    <ConversationTimeline
      v-if="timeline"
      v-bind="timeline"
      :hosted="hosted"
      :initializing="loading && !history.initialLoadFailed"
      :synchronized="!disconnected && timeline.nodeReady"
      :retain-known-activity="!loading && (disconnected || !timeline.nodeReady)"
    />
  </ConversationScroll>
  <ConversationComposer
    v-if="composer"
    ref="editor"
    v-bind="composer"
    :quote-target="timeline?.quoteTarget"
    :open-quote-file="
      timeline?.onOpenFile
        ? (path, line, column) => timeline?.onOpenFile?.(path, line, column, false)
        : undefined
    "
    :activity-context="history?.contextKey"
    :class="{ 'conversation-draft-composer': draft }"
    :connection-busy="disconnected"
    :connection-label="
      disconnected
        ? translate('conversationActivity.reconnecting')
        : showOffline
          ? translate('conversationActivity.nodeOffline')
          : ''
    "
    :node-offline="!!showOffline"
  >
    <template #queue><slot name="queue" /></template>
    <template #attachments><slot name="attachments" /></template>
    <template #toolbar><slot name="toolbar" /></template>
    <template #picker><slot name="picker" /></template>
  </ConversationComposer>
</template>
<style scoped>
.conversation-draft-composer :deep(.composer) {
  background: transparent;
}
.conversation-timeline-scroll {
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
}

.conversation-timeline-scroll :deep(.conversation-scroll) {
  padding-block: 0;
}

.conversation-timeline-scroll :deep(.conversation-history-control),
.conversation-timeline-scroll :deep(.conversation-reload:not(.is-centered)),
.conversation-timeline-scroll :deep(.conversation-loading-initial:not(.is-centered)) {
  margin-block-start: 0.75rem;
}

.conversation-timeline-scroll :deep(.conversation-timeline) {
  padding-block: 18px 30px;
}

@media (max-width: 767px) {
  .conversation-timeline-scroll :deep(.conversation-scroll) {
    padding-block-start: 50px;
  }
}
</style>
