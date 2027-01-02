<script setup lang="ts">
import { type NotificationUnreadKind } from '../../util/notification-unread.js';
import NotificationUnreadBadge from '../session/NotificationUnreadBadge.vue';
import {
  readContextMenuTrigger,
  usePersistentRowActions,
  useRowContextMenu
} from '../overlays/row-context-menu.js';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';
import '../session/runner-brand-icon.css';
import '../session/session-directory.css';
import '../session/session-markers.css';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarTag } from '@myagentroam/mar-ui/tag';
import SearchInputAction from '../workbench/SearchInputAction.vue';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarDropdown, MarDropdownMenu, MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { shortcutTooltip, workspaceKeys } from '../../service/console-shortcut-keys.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon } from '@myagentroam/mar-ui/icons';
import { marIcon } from '@myagentroam/mar-ui/icons';

import WorkspaceMenuItems from './WorkspaceMenuItems.vue';
import { workspaceMenuKey } from './workspace-menu.js';
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import type { Session, Workspace } from '../../model/workbench.js';
import { createEffectiveWorkspaceSkillService } from '../../service/effective-workspace-skill-service.js';
import { createMcpCenterService } from '../../service/mcp-center-service.js';
import { workspaceSessionSearchMaxLength } from '../../service/workspace-session-service.js';
import { translate } from '../../service/locale-preference-service.js';
import { vSessionReorderMotion } from '../session/session-reorder-motion.js';
import '../session/session-list-title.css';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import WorkspaceSessionActionsMenu from './WorkspaceSessionActionsMenu.vue';
import WorkspaceSessionRow from './WorkspaceSessionRow.vue';

const props = defineProps<{
  readonly sessionGroup?: import('@myagentroam/protocol').SessionGroup | undefined;
  readonly sessions: readonly Session[];
  readonly selectedSessionId: string | undefined;
  readonly mobileViewport: boolean;
  readonly canLoadMore: boolean;
  readonly loadingMore: boolean;
  readonly loadMoreError?: unknown;
  readonly active?: boolean;
  readonly hasSessionPage?: boolean;
  readonly restoringRange?: boolean;
  readonly watchStatus: 'idle' | 'loading' | 'ready' | 'failed';
  readonly nodeReady: boolean;
  readonly automationEnabled?: boolean;
  readonly hasAutomation?: (session: Session) => boolean;
  readonly hasUpcomingAutomation?: (session: Session) => boolean;
  readonly loading: boolean;
  readonly workspaceKind: Workspace['kind'] | undefined;
  readonly workspaceKindLabel: string;
  readonly workspaceBranch: string | undefined;
  readonly title: (session: Session) => string;
  readonly runnerIcon: (runner: Session['runner']) => string;
  readonly activity: (session: Session) => string;
  readonly canDeleteSession?: (session: Session) => boolean;
  readonly activityLabel: (session: Session) => string;
  readonly activityDateTime: (session: Session) => string | undefined;
  readonly activityTitle: (session: Session) => string | undefined;
  readonly relativeActivity: (session: Session) => string;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly skillSupported: boolean;
  readonly mcpSupported: boolean;
  readonly cleanupSessionsSupported: boolean;
  readonly searchSupported: boolean;
  readonly searchQuery: string;
  readonly searching: boolean;
  readonly searchReady?: boolean;
  readonly refreshing: boolean;
  readonly workspaceManageable: boolean;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly unreadKind: (sessionId: string) => NotificationUnreadKind | undefined;
  readonly asideSupported?: boolean;
  readonly collaborationEnabled?: boolean;
}>();

const emit = defineEmits<{
  openCollaboration: [sessionId: string, title: string];
  openAside: [
    target: { readonly nodeId: string; readonly workspaceId: string; readonly sessionId: string }
  ];
  create: [];
  open: [sessionId: string];
  openMain: [sessionId: string];
  openDialog: [kind: 'share' | 'prompt' | 'schedule', session: Session];
  rename: [session: Session];
  pin: [session: Session, pinned: boolean];
  movePin: [session: Session, direction: 'up' | 'down'];
  movePinTo: [session: Session, target: Session, position: 'before' | 'after'];
  deleteSession: [session: Session];
  cleanupSessions: [];
  loadMore: [];
  search: [query: string];
  refresh: [];
}>();

const draggingPinnedSessionId = ref<string>();
const menu = inject(workspaceMenuKey, undefined);
const workspaceMenu = computed(() => menu?.current);
const asideActionTarget = ref<{ nodeId: string; workspaceId: string; sessionId: string }>();
function updateSessionActions(visible: boolean, session: Session): void {
  if (!visible && openSessionActionsId.value !== session.id) return;
  openSessionActionsId.value = visible ? session.id : undefined;
  if (visible)
    asideActionTarget.value = {
      nodeId: props.nodeId,
      workspaceId: session.workspaceId,
      sessionId: session.id
    };
}
const sessionListElement = ref<HTMLElement>();
// Restore cached rows in paint-sized batches. Only the workspace switch owns
// this limit: paging, live reorders and search results are not new restores.
const restoreBatch = 8;
const restoredCount = ref(Infinity);
const restoredSessions = computed(() =>
  restoredCount.value < props.sessions.length
    ? props.sessions.slice(0, restoredCount.value)
    : props.sessions
);
watch([() => props.nodeId, () => props.workspaceId], (_, __, onCleanup) => {
  const total = props.sessions.length;
  restoredCount.value = total > restoreBatch ? restoreBatch : Infinity;
  if (total <= restoreBatch) return;
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(fill);
  });
  function fill() {
    const next = restoredCount.value + restoreBatch;
    restoredCount.value = next >= total ? Infinity : next;
    if (next < total) frame = requestAnimationFrame(fill);
  }
  onCleanup(() => cancelAnimationFrame(frame));
});
const appendMarker = ref<HTMLElement>();
const retryingAppend = ref(false);
const hasListContent = computed(
  () => props.sessions.length > 0 || props.canLoadMore || props.loadMoreError !== undefined
);
let appendObserver: IntersectionObserver | undefined;
function canAppend(): boolean {
  return (
    props.active !== false &&
    props.nodeReady &&
    props.watchStatus === 'ready' &&
    props.canLoadMore &&
    !props.loading &&
    !props.searching &&
    !props.refreshing &&
    !props.loadingMore &&
    props.loadMoreError === undefined
  );
}
watch(
  () => [
    sessionListElement.value,
    appendMarker.value,
    props.active,
    props.sessions,
    props.canLoadMore,
    props.loading,
    props.searching,
    props.refreshing,
    props.loadingMore,
    props.restoringRange,
    props.loadMoreError,
    props.watchStatus,
    props.nodeReady,
    props.searchQuery
  ],
  () => {
    appendObserver?.disconnect();
    if (props.restoringRange || (!props.loadingMore && props.loadMoreError === undefined))
      retryingAppend.value = false;
    const root = sessionListElement.value;
    const marker = appendMarker.value;
    if (
      !canAppend() ||
      root === undefined ||
      marker === undefined ||
      typeof IntersectionObserver === 'undefined'
    )
      return;
    appendObserver = new IntersectionObserver(
      (entries) => {
        if (
          entries.some((entry) => entry.isIntersecting) &&
          canAppend() &&
          root.getClientRects().length > 0
        )
          emit('loadMore');
      },
      { root, rootMargin: '0px 0px 96px 0px' }
    );
    appendObserver.observe(marker);
  },
  { flush: 'post' }
);
function retryAppend(): void {
  if (props.loadingMore || !props.canLoadMore) return;
  retryingAppend.value = true;
  emit('loadMore');
}
onBeforeUnmount(() => appendObserver?.disconnect());
const sessionReorderSnapshot = computed(() => ({
  context: JSON.stringify([props.nodeId, props.workspaceId, props.searchQuery]),
  ready:
    restoredCount.value >= props.sessions.length &&
    props.watchStatus === 'ready' &&
    !props.loading &&
    !props.searching &&
    !props.refreshing &&
    !props.loadingMore &&
    draggingPinnedSessionId.value === undefined,
  // Partial lists cannot animate. Build the baseline once, when all rows are present.
  items:
    restoredCount.value < props.sessions.length
      ? []
      : props.sessions.map((session) => ({
          key: session.id,
          lastActivityAt: session.lastActivityAt,
          pin: session.pinOrder ?? null
        }))
}));
const dragOverPinnedSessionId = ref<string>();
const dragOverPinnedPosition = ref<'before' | 'after'>('before');
const openSessionActionsId = ref<string>();
const searchField = ref<InstanceType<typeof MarInput>>();
const searchInput = ref(props.searchQuery);
const hasSearchTerm = computed(() => searchInput.value.trim() !== '');
const pendingSearch = computed(
  () =>
    hasSearchTerm.value && (!props.searchReady || searchInput.value.trim() !== props.searchQuery)
);
const searchActionLabel = computed(() => {
  if (!hasSearchTerm.value)
    return translate('generated.workspaceSessionList.refreshWorkspaceSessions');
  return translate(
    pendingSearch.value ? 'workspaceSessions.searchAction' : 'workspaceSessions.refreshResults'
  );
});
const initialListLoading = computed(() => props.watchStatus === 'loading' && !props.hasSessionPage);
const searchInitialLoading = computed(() => props.searching && !props.searchReady);
const searchActionLoading = computed(
  () => !searchInitialLoading.value && (props.refreshing || props.searching)
);
watch(
  [() => props.nodeId, () => props.workspaceId, () => props.searchQuery],
  () => (searchInput.value = props.searchQuery)
);
const skillDialogOpen = ref(false);
const skillService = createEffectiveWorkspaceSkillService(props.request);
const mcpDialogOpen = ref(false);
const mcpService = createMcpCenterService(props.request);
const loadedMcps = mcpService.loadedInstallations;
const executionBuiltIns = computed(() => mcpService.inspection.value?.executionBuiltIns ?? []);

async function openSkills(): Promise<void> {
  skillDialogOpen.value = true;
  try {
    await skillService.load(props.nodeId, props.workspaceId);
  } catch {
    showMessage(
      translate('generated.workspaceSessionList.unableToLoadCurrentSkillsTryAgain'),
      'error'
    );
  }
}

async function openMcps(): Promise<void> {
  mcpDialogOpen.value = true;
  try {
    await mcpService.run(() => mcpService.loadWorkspace(props.nodeId, props.workspaceId));
  } catch {
    showMessage(
      translate('generated.workspaceSessionList.unableToLoadCurrentMCPServersTry'),
      'error'
    );
  }
}

function skillWarningLabel(status: string): string {
  if (status === 'PARTIAL') {
    return translate('generated.workspaceSessionList.incompleteInstallation');
  }
  if (status === 'GIT_EXCLUDE_BROKEN') {
    return translate('generated.workspaceSessionList.invalidGitRules');
  }
  return translate('generated.workspaceSessionList.invalidDirectory');
}

function pinned(session: Session): boolean {
  return session.pinOrder !== null && session.pinOrder !== undefined;
}

function startPinnedDrag(event: DragEvent, session: Session): void {
  if (!pinnedDragEnabled(session)) {
    event.preventDefault();
    return;
  }
  draggingPinnedSessionId.value = session.id;
  if (event.dataTransfer !== null) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', session.id);
  }
}

function pinnedDragEnabled(session: Session): boolean {
  return !props.mobileViewport && pinned(session) && !props.loading;
}

function clearPinnedDrag(): void {
  draggingPinnedSessionId.value = undefined;
  dragOverPinnedSessionId.value = undefined;
}

function dragOverPinned(event: DragEvent, session: Session): void {
  const sourceId = draggingPinnedSessionId.value;
  if (!pinnedDragEnabled(session) || sourceId === undefined || sourceId === session.id) {
    dragOverPinnedSessionId.value = undefined;
    return;
  }
  event.preventDefault();
  if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move';
  dragOverPinnedSessionId.value = session.id;
  dragOverPinnedPosition.value = pinnedDropPosition(event);
}

function pinnedDropPosition(event: DragEvent): 'before' | 'after' {
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
  return event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after';
}

function leavePinnedDrop(event: DragEvent, sessionId: string): void {
  if (dragOverPinnedSessionId.value !== sessionId) return;
  const row = event.currentTarget as HTMLElement;
  if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
  dragOverPinnedSessionId.value = undefined;
}

function dropPinned(event: DragEvent, session: Session): void {
  if (!pinnedDragEnabled(session)) {
    clearPinnedDrag();
    return;
  }
  const source = props.sessions.find((candidate) => candidate.id === draggingPinnedSessionId.value);
  const position = pinnedDropPosition(event);
  clearPinnedDrag();
  if (source === undefined || source.id === session.id) return;
  emit('movePinTo', source, session, position);
}

const persistentRowActions = usePersistentRowActions();
const contextMenus = useRowContextMenu();

function openSessionMenu(session: Session, event: MouseEvent | KeyboardEvent): void {
  if (props.loading || props.active === false) return;
  const source = readContextMenuTrigger(event);
  if (!source) return;
  if (event instanceof KeyboardEvent) event.preventDefault();
  else {
    // This is a pure object row. Its independent More entry stays usable even without right-click.
    if (!preventNativeContextMenu(event) || !isSupportContextMenu()) return;
  }
  void contextMenus.openAt(session.id, source);
}

function keepSessionActions(sessionId: string): boolean {
  return (
    persistentRowActions.value ||
    contextMenus.isPending(sessionId) ||
    openSessionActionsId.value === sessionId
  );
}

function openSession(sessionId: string): void {
  emit('open', sessionId);
}

async function exitSessionSearch(event: MouseEvent): Promise<void> {
  emit('search', '');
  if (event.detail !== 0) return;

  // The exit button disappears. Resume keyboard navigation without changing selection.
  await nextTick();
  const list = sessionListElement.value;
  const target =
    list?.querySelector<HTMLButtonElement>('.session-link[aria-current]') ??
    list?.querySelector<HTMLButtonElement>('.session-link');
  if (target) target.focus();
  else searchField.value?.focus();
}

function submitSessionSearch(): void {
  if (!props.nodeReady || props.searching || props.refreshing) return;
  if (hasSearchTerm.value) {
    emit('search', searchInput.value);
    return;
  }
  if (props.searchQuery !== '') emit('search', '');
  emit('refresh');
}
</script>

<template>
  <aside
    tabindex="-1"
    :inert="active === false || (mobileViewport && !active)"
    class="conversation-sidebar mar-session-directory"
    :aria-label="translate('generated.workspaceSessionList.workspaceSessions')"
  >
    <div class="mar-sidebar-heading session-heading">
      <div class="session-heading-meta">
        <h2>{{ translate('common.workspace') }}</h2>
        <span
          v-if="workspaceKind === 'GIT_WORKSPACE' && workspaceBranch !== undefined"
          v-tooltip="{ content: workspaceBranch, touch: true }"
          class="workspace-branch-tag"
        >
          <MarIcon
            name="branch"
            size="1.15em"
            role="img"
            aria-hidden="false"
            :aria-label="workspaceKindLabel"
          />
          <span class="workspace-branch-name">{{ workspaceBranch }}</span>
        </span>
      </div>
      <MarDropdown
        :key="JSON.stringify([nodeId, workspaceId])"
        trigger="click"
        popper-class="workspace-tool-menu"
        :disabled="active === false"
      >
        <button
          class="workspace-more-button mar-icon-action mar-workbench-action"
          v-tooltip="translate('generated.workspaceSessionList.moreWorkspaceActions')"
          :aria-label="translate('generated.workspaceSessionList.moreWorkspaceActions')"
          :disabled="!nodeReady"
          type="button"
        >
          <MarIcon name="more" />
        </button>
        <template #dropdown>
          <MarDropdownMenu>
            <WorkspaceMenuItems v-if="workspaceMenu" v-bind="workspaceMenu" />
            <MarDropdownItem v-if="skillSupported" :divided="!!workspaceMenu" @click="openSkills">
              <MarIcon name="collection" /><span>{{
                translate('generated.workspaceSessionList.loadedSkills')
              }}</span>
            </MarDropdownItem>
            <MarDropdownItem
              v-if="mcpSupported"
              :divided="!!workspaceMenu && !skillSupported"
              @click="openMcps"
            >
              <MarIcon name="connection" /><span>{{
                translate('generated.workspaceSessionList.loadedMCP')
              }}</span>
            </MarDropdownItem>
            <MarDropdownItem
              v-if="cleanupSessionsSupported"
              divided
              :disabled="loading || !nodeReady || !workspaceManageable"
              @click="emit('cleanupSessions')"
            >
              <MarIcon name="delete" /><span>{{
                translate('generated.workspaceSessionList.cleanupSessions')
              }}</span>
            </MarDropdownItem>
          </MarDropdownMenu>
        </template>
      </MarDropdown>
    </div>
    <form
      v-if="searchSupported"
      class="session-search directory-search mar-session-control-row"
      :aria-label="translate('workspaceSessions.searchLabel')"
      role="search"
      @submit.prevent="submitSessionSearch"
    >
      <MarInput
        ref="searchField"
        v-model="searchInput"
        :maxlength="workspaceSessionSearchMaxLength"
        prefix-icon="search"
        :placeholder="translate('workspaceSessions.searchPlaceholder')"
        :aria-label="translate('workspaceSessions.searchLabel')"
        class="mar-quick-filter"
        clearable
        @clear="emit('search', '')"
        :clear-icon="marIcon('clear-input')"
      >
        <template #suffix>
          <SearchInputAction
            class="session-search-button"
            :label="searchActionLabel"
            :disabled="!nodeReady || searching || refreshing"
            :loading="searchActionLoading"
            :icon="pendingSearch ? 'search' : 'refresh'"
            native-type="submit"
          />
        </template>
      </MarInput>
    </form>
    <div class="new-session-form mar-session-control-row">
      <MarButton
        v-tooltip="
          shortcutTooltip(
            translate('generated.workspaceSessionList.newSession'),
            nodeReady ? workspaceKeys.newSession : []
          )
        "
        class="new-session-button mar-session-create-action mar-workbench-control"
        icon="session-add"
        :disabled="!nodeReady"
        @click="emit('create')"
      >
        {{ translate('generated.workspaceSessionList.newSession') }}
      </MarButton>
    </div>
    <div v-if="searchQuery" class="session-search-status">
      <span>{{ translate('workspaceSessions.searchResults') }}</span>
      <MarButton text icon="close" @click="exitSessionSearch">
        {{ translate('workspaceSessions.exitSearch') }}
      </MarButton>
    </div>
    <div
      v-if="searchInitialLoading || (initialListLoading && !searchActionLoading)"
      class="watch-status"
      :class="{ 'is-centered': !hasListContent }"
      role="status"
      :aria-label="translate('workspaceWatch.loadingSessions')"
    >
      <MarBusyIndicator class="mar-read-loading-indicator" />
    </div>
    <p
      v-else-if="watchStatus === 'failed'"
      class="watch-status failed"
      :class="{ 'is-centered': !hasListContent }"
      role="status"
    >
      {{ translate('workspaceWatch.sessionsFailed') }}
    </p>
    <ul
      v-if="hasListContent"
      v-session-reorder-motion="sessionReorderSnapshot"
      ref="sessionListElement"
      class="session-list"
    >
      <!-- Only parent-owned row bindings belong here. The slot tracks live metadata and menu
           dependencies in the row itself, independently of list selection and restore batches. -->
      <WorkspaceSessionRow
        v-for="session in restoredSessions"
        :key="session.id"
        v-memo="[
          session,
          selectedSessionId === session.id,
          keepSessionActions(session.id),
          pinnedDragEnabled(session),
          draggingPinnedSessionId === session.id,
          dragOverPinnedSessionId === session.id ? dragOverPinnedPosition : undefined
        ]"
        v-slot="{ showActions, selected }"
        :selected="selectedSessionId === session.id"
        :keep-actions="keepSessionActions(session.id)"
        :class="{
          'dragging-pinned': draggingPinnedSessionId === session.id,
          'drag-over-pinned': dragOverPinnedSessionId === session.id,
          'drag-over-pinned-after':
            dragOverPinnedSessionId === session.id && dragOverPinnedPosition === 'after'
        }"
        :draggable="pinnedDragEnabled(session)"
        @dragend="clearPinnedDrag"
        @dragleave="leavePinnedDrop($event, session.id)"
        @dragover="dragOverPinned($event, session)"
        @drop.prevent="dropPinned($event, session)"
        @dragstart="startPinnedDrag($event, session)"
      >
        <div
          :data-session-id="session.id"
          :class="[
            'session-row mar-session-list-row',
            {
              pinned: pinned(session),
              selected
            }
          ]"
          @contextmenu="openSessionMenu(session, $event)"
          @keydown="openSessionMenu(session, $event)"
        >
          <button
            v-tooltip="title(session)"
            :class="['session-link', { selected }]"
            type="button"
            :aria-current="selected ? 'page' : undefined"
            @click="openSession(session.id)"
          >
            <span class="session-link-content">
              <span class="session-title-row mar-session-list-title">
                <img
                  :src="runnerIcon(session.runner)"
                  :data-runner="session.runner"
                  alt=""
                  aria-hidden="true"
                  class="mar-runner-brand-icon"
                />
                <MarIcon
                  v-if="hasAutomation?.(session) === true"
                  v-tooltip="translate('generated.automation.boundIndicator')"
                  name="automation"
                  class="session-status-indicator"
                  role="img"
                  aria-hidden="false"
                  :aria-label="translate('generated.automation.boundIndicator')"
                />
                <MarIcon
                  v-else-if="pinned(session)"
                  v-tooltip="translate('generated.workspaceSessionList.pinned2')"
                  name="pin"
                  class="session-status-indicator"
                  role="img"
                  aria-hidden="false"
                  :aria-label="translate('generated.workspaceSessionList.pinned')"
                />
                <strong>{{ title(session) }}</strong>
                <span class="session-meta">
                  <NotificationUnreadBadge
                    class="session-unread-label"
                    :kind="unreadKind(session.id)"
                  />
                  <span
                    v-tooltip="activityLabel(session)"
                    v-if="nodeReady && activity(session) === 'RUNNING'"
                    :class="['mar-session-activity', activity(session).toLocaleLowerCase()]"
                    :aria-label="activityLabel(session)"
                    role="img"
                    ><i aria-hidden="true"
                  /></span>
                  <time
                    v-tooltip="activityTitle(session)"
                    class="session-relative-time mar-session-list-meta"
                    :datetime="activityDateTime(session)"
                    >{{ relativeActivity(session) }}</time
                  >
                </span>
              </span>
            </span>
          </button>
          <MarDropdown
            v-if="showActions"
            :ref="contextMenus.bind(session.id)"
            :disabled="loading || active === false"
            class="session-row-actions"
            placement="bottom-end"
            popper-class="session-action-menu"
            trigger="click"
            @visible-change="updateSessionActions($event, session)"
            @command="
              $event === 'collaboration' && emit('openCollaboration', session.id, title(session))
            "
          >
            <button
              v-tooltip="translate('generated.workspaceSessionList.moreSessionActions2')"
              class="session-more-button mar-icon-action mar-icon-action--inline"
              :aria-label="
                translate('generated.workspaceSessionList.moreSessionActions', {
                  value0: title(session)
                })
              "
              type="button"
            >
              <MarIcon name="more" />
            </button>
            <template #dropdown>
              <WorkspaceSessionActionsMenu
                :node-id="nodeId"
                :session="session"
                :list-context="{ sessions, canDelete: canDeleteSession?.(session) !== false }"
                :can-navigate="asideSupported === true"
                :automation-enabled="automationEnabled === true"
                :has-upcoming-automation="hasUpcomingAutomation?.(session) === true"
                :collaboration-enabled="collaborationEnabled === true"
                :navigation-disabled="loading || !nodeReady"
                :mutating="loading"
                @open="
                  (id, destination) => {
                    if (destination === 'main') emit('openMain', id);
                    else if (asideActionTarget) emit('openAside', asideActionTarget);
                  }
                "
                @pin="emit('pin', session, $event)"
                @move-pin="emit('movePin', session, $event)"
                @rename="emit('rename', session)"
                @dialog="emit('openDialog', $event, session)"
                @delete="emit('deleteSession', session)"
              />
            </template>
          </MarDropdown>
        </div>
      </WorkspaceSessionRow>
      <li
        v-if="restoredCount >= sessions.length && (canLoadMore || loadMoreError !== undefined)"
        ref="appendMarker"
        class="mar-list-append-state"
        :aria-busy="loadingMore"
      >
        <span
          v-if="loadingMore && !restoringRange && !retryingAppend"
          role="status"
          :aria-label="translate('generated.workspaceSessionList.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator"
        /></span>
        <MarButton
          v-if="retryingAppend || (loadMoreError !== undefined && !loadingMore)"
          link
          :aria-disabled="loadingMore"
          :aria-busy="loadingMore"
          :aria-label="loadingMore ? translate('common.loading') : undefined"
          @click="retryAppend"
        >
          <MarBusyIndicator v-if="loadingMore" class="mar-read-loading-indicator" />
          <template v-else>{{ translate('common.loadFailedRetry') }}</template>
        </MarButton>
      </li>
    </ul>
    <p
      v-else-if="
        !initialListLoading &&
        watchStatus !== 'failed' &&
        !searchInitialLoading &&
        (!searchQuery || searchReady)
      "
      class="mar-empty sidebar-empty"
    >
      {{
        translate(
          searchQuery
            ? 'sessionGroups.noResults'
            : sessionGroup === 'MAIN'
              ? 'sessionGroups.emptyMain'
              : 'generated.workspaceSessionList.syncingOpenCodeCodexAndClaudeCodeSessions'
        )
      }}
    </p>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="skillDialogOpen"
      v-model="skillDialogOpen"
      :title="translate('generated.workspaceSessionList.currentSkills')"
      width="min(560px, calc(100vw - 32px))"
      append-to-body
    >
      <div v-mar-loading:region="skillService.loading.value" class="effective-skill-list">
        <p v-if="!skillService.loading.value && skillService.skills.value.length === 0">
          {{ translate('generated.workspaceSessionList.thisWorkspaceHasNoAvailableSkills') }}
        </p>
        <div
          v-for="skill in skillService.skills.value"
          :key="skill.name"
          class="effective-skill-row"
        >
          <div>
            <strong>{{ skill.name }}</strong>
            <p>
              {{ skill.description || translate('generated.workspaceSessionList.noDescription') }}
            </p>
          </div>
          <span class="effective-skill-tags">
            <MarTag
              v-if="skill.localStatus !== 'VALID' && skill.localStatus !== 'UNKNOWN_VERSION'"
              effect="plain"
              type="warning"
            >
              {{ skillWarningLabel(skill.localStatus) }}
            </MarTag>
            <MarTag effect="plain" :type="skill.source === 'WORKSPACE' ? 'primary' : 'info'">
              {{
                skill.source === 'WORKSPACE'
                  ? translate('common.workspace')
                  : translate('common.nodeHome')
              }}
            </MarTag>
          </span>
        </div>
      </div>
    </MarDialog>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="mcpDialogOpen"
      v-model="mcpDialogOpen"
      :title="translate('generated.workspaceSessionList.loadedMCP2')"
      width="min(560px, calc(100vw - 32px))"
      append-to-body
    >
      <div v-mar-loading:region="mcpService.loading.value" class="effective-skill-list">
        <p
          v-if="
            !mcpService.loading.value && loadedMcps.length === 0 && executionBuiltIns.length === 0
          "
        >
          {{ translate('generated.workspaceSessionList.thisWorkspaceHasNoLoadedMCPServers') }}
        </p>
        <div v-for="mcp in loadedMcps" :key="mcp.serverName" class="effective-skill-row">
          <div>
            <strong>{{ mcp.displayName }}</strong>
            <p>
              {{ mcp.description || translate('generated.workspaceSessionList.noDescription') }}
            </p>
            <p class="effective-mcp-meta">{{ mcp.serverName }} · {{ mcp.version }}</p>
          </div>
          <span class="effective-skill-tags">
            <MarTag effect="plain" type="success">{{
              translate('generated.workspaceSessionList.loaded')
            }}</MarTag>
            <MarTag effect="plain" :type="mcp.origin === 'WORKSPACE' ? 'primary' : 'info'">
              {{
                mcp.origin === 'WORKSPACE'
                  ? translate('common.workspace')
                  : translate('common.node')
              }}
            </MarTag>
          </span>
        </div>
        <template v-if="executionBuiltIns.length > 0">
          <div
            v-for="serverName in executionBuiltIns"
            :key="serverName"
            class="effective-skill-row"
          >
            <div>
              <strong>{{
                translate(
                  serverName === 'mar_automation' || serverName === 'mar_schedule'
                    ? 'generated.workspaceSessionList.marScheduleMcp'
                    : serverName === 'mar'
                      ? 'generated.workspaceSessionList.marTools'
                      : 'generated.workspaceSessionList.marNotificationMcp'
                )
              }}</strong>
              <p>
                {{
                  translate(
                    serverName === 'mar_automation' || serverName === 'mar_schedule'
                      ? 'generated.workspaceSessionList.marScheduleMcpDescription'
                      : serverName === 'mar'
                        ? 'generated.workspaceSessionList.marToolsDescription'
                        : 'generated.workspaceSessionList.marNotificationMcpDescription'
                  )
                }}
              </p>
              <p class="effective-mcp-meta">{{ serverName }}</p>
            </div>
            <span class="effective-skill-tags">
              <MarTag effect="plain" type="info">{{
                translate('generated.workspaceSessionList.executionInjected')
              }}</MarTag>
              <MarTag effect="plain" type="info">{{
                translate('generated.workspaceSessionList.builtInMcp')
              }}</MarTag>
            </span>
          </div>
        </template>
      </div>
    </MarDialog>
  </aside>
</template>

<style scoped>
.conversation-sidebar {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  border-right: 1px solid var(--mar-workbench-divider);
  background: var(--mar-bg-chrome);
  padding: 0 12px 12px;
}

.watch-status {
  margin: 0.25rem 0.45rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  text-align: center;
}

.watch-status.is-centered {
  display: grid;
  flex: 1 1 auto;
  margin: 0;
  place-items: safe center;
}

.session-heading-meta {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 10px;
}

.session-heading-meta h2 {
  flex: none;
  color: var(--mar-text-primary);
  line-height: 1.4;
}

.workspace-branch-tag {
  display: inline-flex;
  min-width: 0;
  max-width: 10rem;
  align-items: center;
  gap: 0.25rem;
  color: var(--mar-text-muted);
  font-size: var(--mar-font-size-meta);
  line-height: 1.2;
}

.workspace-branch-tag .mar-icon {
  flex: none;
}

.workspace-branch-name {
  min-width: 0;
  overflow: hidden;
  color: inherit;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-search {
  margin-bottom: 8px;
}

.new-session-form {
  margin-bottom: 10px;
}

.new-session-form:has(+ .session-search-status) {
  margin-bottom: 4px;
}

.session-search-status {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  margin-bottom: 4px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-control);
  font-weight: 500;
  line-height: 1.35;
}

.session-search .session-search-button:disabled,
.session-heading .workspace-more-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.session-row {
  display: flex;
  min-width: 0;
  align-items: stretch;
  border-radius: var(--mar-radius-selection);
  background: transparent;
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}

.session-link:focus-visible {
  outline-offset: -2px;
}

.session-link {
  display: grid;
  min-width: 0;
  flex: 1 1 auto;
  width: 100%;
  gap: 2px;
  border: 0;
  min-height: var(--mar-session-row-min-height);
  border-radius: inherit;
  background: transparent;
  color: var(--mar-text-primary);
  padding-block: var(--mar-session-row-padding-block);
  padding-inline: 0.65rem 10px;
  text-align: left;
  cursor: pointer;
}

.session-link:disabled {
  cursor: not-allowed;
}

.session-link:hover:not(:disabled),
.session-link.selected {
  color: var(--mar-text-primary);
}

.session-link strong {
  display: block;
  min-width: 0;
  flex: 1;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-title-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 0.4rem;
}

.session-link-content {
  display: grid;
  width: 100%;
  min-width: 0;
  gap: 2px;
}

.session-row:hover {
  background: var(--mar-fill-row-hover);
}

.session-row.selected,
.session-row.selected:hover {
  background: var(--mar-fill-selection);
}

.session-row:has(.session-row-actions) .session-link {
  padding-inline-end: var(--mar-session-action-gap);
}

.session-row-actions {
  display: inline-flex;
  flex: none;
  align-items: center;
  padding-inline-end: var(--mar-session-action-inset);
  background: transparent;
}

.session-more-button {
  --mar-ui-action-icon-size: 14px;
  display: inline-grid;
  width: var(--mar-session-action-size);
  height: var(--mar-session-action-size);
  place-items: center;
  border: 0;
  border-radius: var(--mar-radius-control);
  background: transparent;
  color: var(--mar-text-secondary);
  cursor: pointer;
}

.session-more-button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.session-relative-time {
  flex: none;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  white-space: nowrap;
}

.session-meta {
  display: contents;
}

@media (min-width: 768px) {
  .session-list {
    container-type: inline-size;
  }

  @container (width < 242px) {
    .session-link {
      padding-inline: 6px 3px;
    }

    .session-title-row {
      gap: 3px;
    }

    .session-row {
      --mar-session-action-inset: 2px;
    }
  }

  /* Stack only the metadata when even compact spacing cannot fit the title beside More. */
  @container (width < 220px) {
    .session-link:has(.session-unread-label) {
      padding-block: 2px;
    }

    .session-title-row:has(.session-unread-label) {
      gap: 2px;
    }

    .session-meta:has(.session-unread-label) {
      display: grid;
      flex: none;
      justify-items: end;
      align-items: center;
      gap: 1px 3px;
    }

    .session-meta:has(.session-unread-label) .mar-session-activity {
      grid-area: 1 / 2 / 3;
    }
  }
}

.sidebar-empty {
  margin: 0.9rem 0;
  font-size: var(--mar-font-size-meta);
  text-align: center;
}

@media (max-width: 767px) {
  .conversation-sidebar {
    background: var(--mar-bg-chrome);
  }
}
</style>

<style scoped>
.session-list {
  min-height: 0;
  flex: 1 1 auto;
  margin: 0 -12px;
  padding: 0;
  list-style: none;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.session-list li {
  border-bottom: 0;
  padding: 1px 6px;
}

.session-list li:first-child {
  padding-top: 4px;
}

.session-status-indicator {
  width: 14px;
  height: 14px;
  flex: none;
  margin-inline: -0.12rem;
}
.effective-skill-list {
  min-height: 96px;
}
.effective-skill-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 0;
  border-bottom: 1px solid var(--mar-border-subtle);
}
.effective-skill-row > div {
  min-width: 0;
  flex: 1 1 auto;
  overflow-wrap: anywhere;
}
.effective-skill-row p {
  margin: 4px 0 0;
  color: var(--mar-text-secondary);
}
.effective-skill-tags {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  gap: 6px;
}

.effective-skill-row .effective-mcp-meta {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.session-list li[draggable='true'] {
  cursor: grab;
}

.session-list li.dragging-pinned {
  opacity: 0.5;
}

.session-list li.drag-over-pinned {
  position: relative;
}

.session-list li.drag-over-pinned::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.session-list li.drag-over-pinned:not(.drag-over-pinned-after)::after {
  border-top: var(--mar-drop-indicator-width) solid var(--mar-drop-indicator);
}

.session-list li.drag-over-pinned-after::after {
  border-bottom: var(--mar-drop-indicator-width) solid var(--mar-drop-indicator);
}

@media (max-width: 767px) {
  .session-list {
    max-height: none;
    overflow: auto;
  }

  .effective-skill-row {
    flex-direction: column;
    gap: 8px;
  }

  .effective-skill-tags {
    width: 100%;
  }
}
</style>
