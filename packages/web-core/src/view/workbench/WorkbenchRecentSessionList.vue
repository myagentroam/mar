<script setup lang="ts">
import NotificationUnreadBadge from '../session/NotificationUnreadBadge.vue';
import '../session/session-markers.css';
import './activity-list.css';
import { MarButton } from '@myagentroam/mar-ui/button';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { ref } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import type {
  RecentRun,
  WorkbenchNotificationView
} from '../../service/workbench-notification-service.js';
import { recentRunTimeReference } from '../../util/notification-presentation.js';

const props = defineProps<{
  readonly runs: readonly RecentRun[];
  readonly snapshotState?: 'loading' | 'ready' | 'failed';
  readonly retrySnapshot?: () => Promise<void>;
  readonly sessionUnreadKind: WorkbenchNotificationView['sessionUnreadKind'];
  readonly conversationUnreadKind: WorkbenchNotificationView['conversationUnreadKind'];
  readonly runTime: (run: RecentRun) => string;
}>();
const emit = defineEmits<{
  openRecentRun: [run: RecentRun];
}>();
const retrying = ref(false);

async function retry(): Promise<void> {
  if (retrying.value || props.snapshotState !== 'failed' || !props.retrySnapshot) return;
  retrying.value = true;
  try {
    await props.retrySnapshot();
  } catch {
    // The snapshot state owns the in-place failure feedback.
  } finally {
    retrying.value = false;
  }
}
const RUN_STATUS_KEYS = {
  RUNNING: 'workbenchNotificationCenter.runStatus.RUNNING',
  CANCELLING: 'workbenchNotificationCenter.runStatus.CANCELLING',
  SUCCEEDED: 'workbenchNotificationCenter.runStatus.SUCCEEDED',
  FAILED: 'workbenchNotificationCenter.runStatus.FAILED',
  CANCELLED: 'workbenchNotificationCenter.runStatus.CANCELLED',
  INTERRUPTED: 'workbenchNotificationCenter.runStatus.INTERRUPTED'
} as const satisfies Record<RecentRun['status'], string>;
const RUN_ATTENTION_KEYS = {
  APPROVAL: 'workbenchNotificationCenter.runAttention.approval',
  USER_INPUT: 'workbenchNotificationCenter.runAttention.userInput',
  BOTH: 'workbenchNotificationCenter.runAttention.both'
} as const satisfies Record<NonNullable<RecentRun['pendingAttention']>, string>;

function runTitle(run: RecentRun): string {
  return run.targetType === 'CONVERSATION'
    ? translate('workbenchNotificationCenter.recentConversationTitle', { title: run.sessionTitle })
    : translate('workbenchNotificationCenter.recentRunTitle', {
        value0: run.workspaceName || run.workspaceId,
        value1: run.sessionTitle
      });
}

function runDisplayStatus(run: RecentRun): RecentRun['status'] {
  return run.status === 'INTERRUPTED' && run.interruptionReason === 'USER_STOP'
    ? 'CANCELLED'
    : run.status;
}

function runStatusKey(run: RecentRun): string {
  return run.pendingAttention === undefined
    ? RUN_STATUS_KEYS[runDisplayStatus(run)]
    : RUN_ATTENTION_KEYS[run.pendingAttention];
}

function runStatusType(run: RecentRun): 'success' | 'danger' | 'warning' | 'info' {
  if (run.pendingAttention !== undefined) return 'warning';
  if (run.status === 'RUNNING') return 'success';
  if (run.status === 'FAILED') return 'danger';
  return 'info';
}
</script>

<template>
  <section
    class="recent-sessions-panel"
    :aria-label="translate('workbenchNotificationCenter.recentSessions')"
  >
    <div v-if="runs.length === 0" class="recent-sessions-empty mar-activity-empty">
      <MarButton
        v-if="retrying || snapshotState === 'failed'"
        link
        :aria-disabled="retrying || undefined"
        :aria-busy="retrying || undefined"
        :aria-label="retrying ? translate('common.loading') : undefined"
        @click="retry"
      >
        <MarBusyIndicator v-if="retrying" class="mar-read-loading-indicator" />
        <template v-else>{{ translate('common.loadFailedRetry') }}</template>
      </MarButton>
      <span
        v-else-if="snapshotState === 'loading'"
        role="progressbar"
        :aria-label="translate('common.loading')"
      >
        <MarBusyIndicator class="mar-read-loading-indicator" />
      </span>
      <template v-else>{{ translate('workbenchNotificationCenter.noRecentSessions') }}</template>
    </div>
    <ul v-else class="recent-sessions-list mar-activity-list">
      <li v-for="run in runs" :key="JSON.stringify([run.nodeId, run.conversationId, run.runId])">
        <button v-tooltip="runTitle(run)" type="button" @click="emit('openRecentRun', run)">
          <span class="recent-session-heading">
            <MarTag
              class="recent-run-source"
              :type="run.targetType === 'CONVERSATION' ? 'info' : 'primary'"
              >{{
                translate(
                  run.targetType === 'CONVERSATION'
                    ? 'workbenchNotificationCenter.chatSource'
                    : 'workbenchNotificationCenter.workSource'
                )
              }}</MarTag
            >
            <span class="recent-session-title mar-activity-title">{{ run.sessionTitle }}</span>
            <NotificationUnreadBadge
              class="recent-session-unread"
              :kind="
                run.targetType === 'CONVERSATION'
                  ? conversationUnreadKind(run.nodeId, run.conversationId)
                  : sessionUnreadKind(
                      run.nodeId,
                      run.workspaceId,
                      run.sessionId,
                      run.pendingAttention
                    )
              "
            />
          </span>
          <MarTag class="mar-activity-tag" :type="runStatusType(run)">{{
            translate(runStatusKey(run))
          }}</MarTag>
          <small class="mar-activity-summary" v-tooltip="run.userMessage">{{
            run.userMessage
          }}</small>
          <span class="recent-run-meta">
            <template v-if="run.targetType !== 'CONVERSATION'">
              <bdi class="recent-run-workspace">{{ run.workspaceName || run.workspaceId }}</bdi>
              <span aria-hidden="true">·</span>
            </template>
            <time :datetime="new Date(recentRunTimeReference(run)).toISOString()">{{
              runTime(run)
            }}</time>
          </span>
        </button>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.recent-sessions-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.recent-sessions-empty {
  overflow: auto;
}
.recent-sessions-list {
  min-height: 0;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  list-style: none;
}
.recent-sessions-list > li + li {
  border-top: 1px solid var(--mar-border-subtle);
}
.recent-sessions-list button {
  display: grid;
  width: 100%;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 0.12rem 0.6rem;
  padding: 0.5rem 0.65rem;
  border: 0;
  background: transparent;
  color: var(--mar-text-primary);
  font: inherit;
  font-size: var(--mar-font-size-meta);
  text-align: left;
  cursor: pointer;
}
.recent-sessions-list button:focus-visible {
  outline-offset: -2px;
}
.recent-session-heading {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 0.25rem;
}
.recent-session-title,
.recent-sessions-list small {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.recent-sessions-list small {
  grid-column: 1 / -1;
  grid-row: 2;
}
.recent-session-heading .recent-run-source {
  border: 0;
  border-radius: 4px;
  min-block-size: 18px;
  padding-inline: 5px;
  background: color-mix(in srgb, currentColor 11%, transparent);
  color: var(--mar-text-secondary);
}
.recent-session-heading .recent-run-source[data-type='primary'] {
  color: var(--mar-link-text);
}
.recent-sessions-list .mar-activity-tag {
  grid-column: 2;
  grid-row: 1;
  justify-self: end;
}
.recent-run-meta {
  display: flex;
  align-items: baseline;
  gap: 0.3rem;
  grid-column: 1 / -1;
  grid-row: 3;
  min-width: 0;
  color: var(--mar-text-muted);
}
.recent-run-workspace {
  min-width: 3em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.recent-run-workspace ~ time {
  flex: none;
  max-width: calc(100% - 5em);
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>
