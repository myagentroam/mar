<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { SessionGroup } from '@myagentroam/protocol';
import type { Session } from '../../src/model/workbench.js';
import WorkspaceSessionList from '../../src/view/workspace/WorkspaceSessionList.vue';
import WorkspaceTabs from '../../src/view/workspace/WorkspaceTabs.vue';
import ConversationHeader from '../../src/view/conversation/ConversationHeader.vue';
import WorkbenchActivityCenter from '../../src/view/workbench/WorkbenchActivityCenter.vue';
import { createWorkbenchNotificationService } from '../../src/service/workbench-notification-service.js';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import { translate } from '../../src/service/locale-preference-service.js';

const mobile = matchMedia('(max-width: 767px)').matches;
const watchStatus = new URL(location.href).searchParams.get('watch-status');
const mobileOpen = ref(false);
const mobileTarget = document.getElementById('recent-mobile')!;
const group = ref<SessionGroup>('MAIN');
const selected = ref('main');
const networkSession = ref('');
onMounted(() => document.addEventListener('keydown', consoleKeyboardShortcutService.handle, true));
onBeforeUnmount(() =>
  document.removeEventListener('keydown', consoleKeyboardShortcutService.handle, true)
);
const sessions = ref<Session[]>([
  {
    id: 'main',
    externalSessionId: 'main',
    sessionGroup: 'MAIN',
    runner: 'mar-agent',
    status: 'READY'
  },
  { id: 'child', sessionGroup: 'CHILD', runner: 'mar-agent', status: 'READY' }
] as Session[]);
const readSessions = ref(new Set<string>());
let rowReads: string[] | undefined;
if (new URL(location.href).searchParams.has('selection-probe')) {
  sessions.value.push(...['second', 'untouched'].map((id) => ({ ...sessions.value[0]!, id })));
  rowReads = [];
  Object.assign(window, { rowReads });
}
const service = createWorkbenchNotificationService(ref(undefined));
const now = Date.now();
service.recentRuns.value = Array.from({ length: 103 }, (_, index) => ({
  nodeId: 'node',
  workspaceId: 'workspace',
  sessionId: index === 0 ? 'main' : `child-${index}`,
  sessionGroup: index === 0 ? 'MAIN' : 'CHILD',
  sessionTitle: index === 0 ? 'Main project conversation' : `Child collaboration ${index}`,
  workspaceName: 'Project',
  runner: 'mar-agent',
  status: index === 1 ? 'SUCCEEDED' : 'RUNNING',
  runId: `run-${index}`,
  createdAt: now,
  startedAt: now,
  completedAt: index === 1 ? now : null,
  sortAt: now,
  updatedAt: now,
  version: 1
}));
if (new URL(location.href).searchParams.has('stop-statuses')) {
  service.recentRuns.value = [
    {
      ...service.recentRuns.value[0]!,
      status: 'INTERRUPTED',
      interruptionReason: 'USER_STOP',
      completedAt: now
    },
    {
      ...service.recentRuns.value[1]!,
      sessionGroup: 'MAIN',
      status: 'INTERRUPTED',
      completedAt: now
    }
  ];
}
if (new URL(location.href).searchParams.has('cancelling')) {
  service.recentRuns.value = [
    { ...service.recentRuns.value[0]!, status: 'CANCELLING' },
    {
      ...service.recentRuns.value[1]!,
      sessionGroup: 'MAIN',
      status: 'CANCELLING',
      completedAt: null
    }
  ];
}
service.notifications.value = ['MAIN', 'CHILD'].map((sessionGroup) => ({
  id: sessionGroup,
  source: 'server',
  sourceId: sessionGroup,
  kind: 'run',
  title: 'Completed',
  createdAt: now,
  updatedAt: now,
  expiresAt: now + 60_000,
  read: false,
  target: {
    targetType: 'WORKSPACE_SESSION',
    nodeId: 'node',
    workspaceId: 'workspace',
    sessionId: sessionGroup === 'MAIN' ? 'main' : 'child-1',
    sessionGroup,
    sessionTitle: 'Project'
  }
})) as typeof service.notifications.value;
if (new URL(location.href).searchParams.has('unread-only')) {
  service.recentRuns.value = service.recentRuns.value.map((run) => ({
    ...run,
    status: 'SUCCEEDED' as const
  }));
}
function openTarget(sessionId: string): void {
  selected.value = sessionId;
  group.value = sessionId === 'main' ? 'MAIN' : 'CHILD';
}
const shown = computed(() =>
  new URL(location.href).searchParams.has('empty-sessions')
    ? []
    : sessions.value.filter((session) => session.sessionGroup === group.value)
);
const props = {
  mobileViewport: mobile,
  canLoadMore: false,
  loadingMore: false,
  active: true,
  watchStatus: watchStatus === 'loading' || watchStatus === 'failed' ? watchStatus : 'ready',
  nodeReady: true,
  asideSupported: true,
  loading: false,
  workspaceKind: 'DIRECTORY' as const,
  workspaceKindLabel: 'Directory',
  workspaceBranch: undefined,
  title: (session: Session) =>
    session.id === 'main'
      ? 'Main project conversation'
      : 'Child collaboration with a long descriptive title',
  runnerIcon: () => '',
  activity: () => 'RUNNING',
  activityLabel: () => 'Working',
  activityDateTime: () => undefined,
  activityTitle: () => undefined,
  relativeActivity: (session: Session) => {
    rowReads?.push(session.id);
    return '';
  },
  nodeId: 'node',
  workspaceId: 'workspace',
  skillSupported: false,
  mcpSupported: false,
  cleanupSessionsSupported: false,
  searchSupported: true,
  searchQuery: '',
  searching: false,
  refreshing: false,
  workspaceManageable: false,
  unreadKind: (id: string) => (readSessions.value.has(id) ? undefined : ('unread' as const))
};
</script>

<template>
  <main class="fixture">
    <aside>
      <WorkspaceSessionList
        v-bind="props"
        :sessions="shown"
        :selected-session-id="selected"
        :session-group="group"
        @select-group="group = $event"
        @open="selected = $event"
        collaboration-enabled
        @open-collaboration="networkSession = $event"
      />
    </aside>
    <section class="conversation">
      <button v-if="rowReads" @click="readSessions.add('untouched')">Mark untouched as read</button>
      <WorkspaceTabs
        :placement="mobile ? 'body' : 'header'"
        :tabs="[
          {
            id: 'workspace',
            nodeId: 'node',
            workspaceId: 'workspace',
            label: 'Project',
            lastActiveAt: now
          }
        ]"
        active-tab-id="workspace"
        :node-label="() => 'Node'"
        :direct-available="() => false"
        :direct-description="() => undefined"
        :run-activity="service.workspaceRunActivity"
        :unread-kind="() => undefined"
      />
      <ConversationHeader
        :session="sessions[0]"
        runner="mar-agent"
        :files-ready="false"
        :terminal-ready="false"
        :content-search-ready="false"
        :runner-icon="props.runnerIcon"
        :session-title="props.title"
      />
      <p>{{ selected }}</p>
      <p>{{ translate('sessionGroups.main') }}</p>
      <output data-testid="network-session">{{ networkSession }}</output>
    </section>
    <div class="recent-host">
      <WorkbenchActivityCenter
        :service="service"
        :uploads="[]"
        :status-label="() => ''"
        :mobile-mode="mobile"
        v-model:mobile-open="mobileOpen"
        :mobile-panel-target="mobileTarget"
        @open-recent-run="openTarget($event.sessionId)"
      />
    </div>
  </main>
</template>

<style scoped>
.fixture {
  display: flex;
  gap: 1rem;
  padding: 1rem;
  min-height: 95vh;
  background: var(--mar-bg-page);
  color: var(--mar-text-primary);
}
aside {
  width: 320px;
  flex: none;
  background: var(--mar-bg-panel);
}
.conversation {
  flex: 1;
  min-width: 0;
}
.recent-host {
  width: 2.5rem;
  flex: none;
}
@media (max-width: 767px) {
  .fixture {
    display: block;
    padding: 0.5rem;
    min-height: 0;
  }
  aside {
    width: 100%;
  }
  .conversation {
    min-height: 3rem;
  }
}
:global(#recent-mobile) {
  max-height: 420px;
  overflow-y: auto;
}
</style>
