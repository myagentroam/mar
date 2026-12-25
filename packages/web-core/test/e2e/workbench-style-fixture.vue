<script setup lang="ts">
import { createFileAccessFixture } from '../support/file-access-fixture.js';

import { computed, onBeforeUnmount, ref, shallowReactive, shallowRef, watch } from 'vue';
import type { ComposerReference } from '@myagentroam/protocol';
import ConversationComposerGestureFixture from './conversation-composer-gesture-fixture.vue';
import type {
  AgentRun,
  NodeSummary,
  Session,
  Workspace,
  WorkspaceQueueItem
} from '../../src/model/workbench.js';
import Surface from '../../src/view/workbench/WorkbenchSurface.vue';
import AutomationsPanel from '../../src/view/automation/AutomationsPanel.vue';
import { registerComposerModelShortcut } from '../../src/service/composer-shortcut-service.js';
import { createConversationStateService } from '../../src/service/conversation-state-service.js';
import { createConversationScrollService } from '../../src/service/conversation-scroll-service.js';
import { createWorkbenchPageController } from '../../src/service/workbench-page-controller.js';
import { createWorkbenchNavigationService } from '../../src/service/workbench-navigation-service.js';
import type { WorkbenchView } from '../../src/util/workbench-route.js';
import type { SettingsSection } from '../../src/model/settings.js';
import type { PromptCompletionBinding } from '../../src/service/prompt-completion-client-service.js';
import ComposerToolbar from '../../src/view/composer/ComposerToolbar.vue';
import ComposerQueue from '../../src/view/composer/ComposerQueue.vue';
import ConversationComposer from '../../src/view/composer/ConversationComposer.vue';
import WorkspaceTree from '../../src/view/workspace/WorkspaceTree.vue';
import WorkspaceTabs from '../../src/view/workspace/WorkspaceTabs.vue';
import WorkspaceSessionList from '../../src/view/workspace/WorkspaceSessionList.vue';
import { runnerBrandIcon } from '../../src/util/runner-brand-icon.js';
import WorkspaceRegistrationPicker from '../../src/view/workspace/WorkspaceRegistrationPicker.vue';
import WorkbenchAside from '../../src/view/workbench/WorkbenchAside.vue';
import WorkspaceFilesPanel from '../../src/view/workspace/WorkspaceFilesPanel.vue';
import WorkspaceContentSearch from '../../src/view/workspace/WorkspaceContentSearch.vue';
import WorkspaceGitChanges from '../../src/view/workspace/WorkspaceGitChanges.vue';
import WorkspaceGitHistory from '../../src/view/workspace/WorkspaceGitHistory.vue';
import WorkspaceFileWorkbench from '../../src/view/workspace/WorkspaceFileWorkbench.vue';
import { createWorkspaceFileWorkbenchController } from '../../src/service/workspace-file-workbench-controller.js';
import type { WorkspaceFilePagePort } from '../../src/model/workspace-file-workbench.js';
import type { ChangeEntry, HistoryCommit, HistoryFile } from '../../src/model/workspace-git.js';
import { createScopedHttpService } from '../../src/service/scoped-http-service.js';
import { createWorkspaceFileOperationService } from '../../src/service/workspace-file-operation-service.js';
import {
  createWorkspaceFilesController,
  workspaceFileTreeRootName
} from '../../src/service/workspace-files-controller.js';
import { createWorkspaceContentSearchService } from '../../src/service/workspace-content-search-service.js';
import { createWorkspaceGitService } from '../../src/service/workspace-git-service.js';
import { translate } from '../../src/service/locale-preference-service.js';
import type { AsideTool } from '../../src/service/workbench-aside-service.js';
import TerminalDock from '../../src/view/terminal/TerminalDock.vue';

const gestureFixture = new URL(location.href).searchParams.has('send-gesture');
const schedule = new URL(location.href).searchParams.get('schedule');
const fixtureSchedule =
  schedule === 'all'
    ? 'mine'
    : schedule === 'mine' || schedule === 'history'
      ? schedule
      : undefined;
const scheduleRequest = async <T,>(): Promise<T> =>
  ({
    items: [],
    nodes: [],
    unavailableNodeIds: [],
    page: 1,
    pageSize: 20,
    total: 0,
    hasMore: false
  }) as T;
const composerFixture = new URL(location.href).searchParams.has('composer') && !gestureFixture;
const conversationGestureFixture = new URL(location.href).searchParams.has('hosted-gesture');
const submittedIntents = ref<string[]>([]);
const fixtureInput = ref(gestureFixture ? 'Follow up on mobile layout.' : '');
const offlineFixture = new URL(location.href).searchParams.has('offline');
const workspaceRecoveryFixture = new URL(location.href).searchParams.has('workspace-recovery');
let workspaceRecoveryRetries = 0;
const networkOfflineFixture = new URL(location.href).searchParams.has('network-offline');
const restrictionFixture = new URL(location.href).searchParams.has('restriction');
const idleComposer = new URL(location.href).searchParams.has('idle-composer');
const queuedComposer = new URL(location.href).searchParams.has('queued-composer');
const gestureReferences: ComposerReference[] = new URL(location.href).searchParams.has(
  'quoted-composer'
)
  ? [
      {
        type: 'quote',
        id: 'quote-1',
        source: 'assistant',
        messageId: 'message-1',
        label: 'Reply excerpt',
        // Use wide Latin glyphs so the overflow reproduces without installed CJK fonts.
        text: 'W'.repeat(80)
      }
    ]
  : [];
const gestureQueuedItems: WorkspaceQueueItem[] = [
  {
    queueItemId: 'queued-1',
    sessionId: 'active',
    workspaceId: 'plain',
    runner: 'mar',
    clientMessageId: 'queued-message-1',
    sessionTitle: 'Active session',
    content: 'Earlier queued message',
    createdAt: Date.now()
  }
];
const managedSessionOnly = new URL(location.href).searchParams.has('managed-session-only');
const gestureSessionId = ref('active');
const gestureWorkspaceId = ref('plain');
const gestureActiveRun = ref<AgentRun | undefined>(
  gestureFixture && !idleComposer && !managedSessionOnly
    ? {
        id: 'run-a',
        sessionId: 'active',
        status: 'RUNNING',
        recoveryState: 'NONE',
        clientMessageId: 'fixture-run-a',
        startedAt: Date.now()
      }
    : undefined
);
const gestureContextKey = computed(() =>
  JSON.stringify([gestureWorkspaceId.value, gestureSessionId.value])
);
const gestureCompletion = computed<PromptCompletionBinding>(() => ({
  enabled: false,
  contextKey: gestureContextKey.value,
  request: async () => {
    throw new DOMException('Prompt completion is disabled in this fixture.', 'AbortError');
  }
}));
function submitGestureIntent(intent: 'SEND' | 'REPLACE_CURRENT' = 'SEND'): void {
  submittedIntents.value.push(intent);
  fixtureInput.value = '';
}
function changeGestureRun(): void {
  gestureActiveRun.value = {
    id: 'run-b',
    sessionId: gestureSessionId.value,
    workspaceId: gestureWorkspaceId.value,
    status: 'RUNNING',
    recoveryState: 'NONE',
    clientMessageId: 'fixture-run-b',
    startedAt: Date.now()
  };
}
const mobile = window.matchMedia('(max-width: 767px)').matches;
const unreadFixture = new URL(location.href).searchParams.has('unread');
const contentSearchFixture = new URL(location.href).searchParams.has('content-search');
const overlappingWatchFixture = new URL(location.href).searchParams.has('overlapping-watch');
const fileRootFixture = new URL(location.href).searchParams.has('file-root');
const lateTreeFixture = new URL(location.href).searchParams.has('late-tree');
const listStateFixture = new URL(location.href).searchParams.has('list-state');
const reorderFixture = new URL(location.href).searchParams.has('session-reorder');
const hoverFixture = new URL(location.href).searchParams.has('session-hover');
const resourceDropFixture = new URL(location.href).searchParams.has('resource-drop');
const draggingWorkspace = ref<{ nodeId: string; workspaceId: string }>();
const sessionMarkersFixture = new URL(location.href).searchParams.has('session-markers');
const gitPreviewFixture = new URL(location.href).searchParams.has('git-previews');
const listState = ref(new URL(location.href).searchParams.get('list-state') ?? 'ready');
const fileRootPath = ref<string | undefined>('/home/example/my-agent-roam');
const fileFeedback = ref({ message: '', type: '' });
function reportHistoryNotice(message: string, type: string, cause?: unknown): void {
  fileFeedback.value = { message, type };
  window.dispatchEvent(new CustomEvent('fixture-history-notice', { detail: cause }));
}
const inspectorFixture =
  fileRootFixture ||
  overlappingWatchFixture ||
  contentSearchFixture ||
  lateTreeFixture ||
  gitPreviewFixture;
const toolTarget = { nodeId: 'node', workspaceId: 'workspace' };
const selectedTool = ref<AsideTool>(lateTreeFixture ? 'search' : 'files');
const toolState = computed(() => ({
  tools: ['files', 'search', 'changes', 'history'] as AsideTool[],
  sessions: [],
  active: { kind: 'tool' as const, id: selectedTool.value }
}));
const toolLabels = computed(() => [
  { id: 'files' as const, label: translate('generated.workspaceInspector.files3') },
  { id: 'search' as const, label: translate('generated.workspaceInspector.search') },
  { id: 'changes' as const, label: translate('generated.workspaceInspector.gitChanges') },
  { id: 'history' as const, label: translate('generated.workspaceInspector.gitHistory') }
]);
const toolHttp = createScopedHttpService({
  csrfToken: () => 'fixture',
  renewCsrfToken: async () => 'fixture'
});
const toolOperations = createWorkspaceFileOperationService({
  http: toolHttp,
  onWritten: async () => {}
});
const toolFiles = createWorkspaceFilesController({
  target: () => (inspectorFixture ? toolTarget : undefined),
  workspaceName: () => workspaceFileTreeRootName(fileRootPath.value),
  list: toolOperations.list,
  mutate: toolOperations.mutate,
  revealLocal: toolOperations.reveal,
  preflight: toolOperations.preflight,
  queue: () => {},
  onFailure: () => {},
  onListFailure: () => {},
  onDeletedSelection: () => {},
  onRevealSelection: async () => {},
  onMutationFailure: (error) => {
    fileFeedback.value = { message: String(error), type: 'error' };
  },
  onWorkspace: () => {}
});
if (lateTreeFixture) {
  toolFiles.tree.applyRootPage({
    entries: Array.from({ length: 500 }, (_, index) => ({
      path: `file-${String(index).padStart(3, '0')}.ts`,
      name: `file-${String(index).padStart(3, '0')}.ts`,
      kind: 'FILE' as const,
      size: 1
    })),
    nextCursor: null
  });
  toolFiles.tree.selectPath('file-450.ts');
}
const toolSearch = createWorkspaceContentSearchService({ http: toolHttp, onFailure: () => {} });
const toolGit = createWorkspaceGitService({
  http: toolHttp,
  target: () => (inspectorFixture ? toolTarget : undefined),
  gitEnabled: () => inspectorFixture,
  historyEnabled: () => inspectorFixture,
  onFailure: () => {},
  onWorkspace: () => {},
  onBranch: () => {}
});
const fixtureFilePage = shallowRef<WorkspaceFilePagePort>();
const fixtureFileWorkbench = createWorkspaceFileWorkbenchController({
  target: () => (inspectorFixture ? toolTarget : undefined),
  externalTarget: () => toolTarget,
  fileWriteEnabled: () => true,
  page: () => fixtureFilePage.value,
  prewarmEnabled: () => false,
  resolveRepositoryPath: toolGit.resolveRepositoryPath,
  comparison: toolGit.comparison,
  reveal: async () => {},
  onPopupBlocked: () => {},
  onOpenFailure: () => {},
  onRevealFailure: () => {},
  access: createFileAccessFixture({ http: toolHttp, transfers: () => ({}) }),
  preview: { onWritten: () => {} },
  navigation: { http: toolHttp, onFileTarget: () => {}, onFailure: () => {} }
});
onBeforeUnmount(() => fixtureFileWorkbench.dispose());
function openFixtureChange(entry: ChangeEntry): void {
  const intent = toolGit.changeIntent(entry);
  if (intent) void fixtureFileWorkbench.openTab(intent);
}
function openFixtureHistory(commit: HistoryCommit, file: HistoryFile): void {
  const intent = toolGit.historyIntent(commit, file);
  if (intent) void fixtureFileWorkbench.openTab(intent);
}
function registerFixtureFilePage(
  page: WorkspaceFilePagePort | undefined,
  previous?: WorkspaceFilePagePort
): void {
  if (page || fixtureFilePage.value === previous) fixtureFilePage.value = page;
}
watch(fileRootPath, (path) => toolFiles.tree.setRootName(workspaceFileTreeRootName(path)));
function selectFixtureTool(target: { id: AsideTool }): void {
  if (selectedTool.value === 'history') toolGit.cancelHistoryPending();
  selectedTool.value = target.id;
  if (target.id === 'changes') void toolGit.loadChanges(true);
  if (target.id === 'history') void toolGit.openHistory();
}
const multipleTerminalProfiles = new URL(location.href).searchParams.has('multipleProfiles');
const embeddedTerminal = new URL(location.href).searchParams.has('embedded-terminal');
const node: NodeSummary = {
  id: 'node',
  displayName: 'Node',
  registeredAddress: 'fixture.invalid',
  platform: 'linux',
  architecture: 'x64',
  nodeAppVersion: 'fixture',
  nodeVersion: 'fixture',
  connected: true,
  disabled: false,
  capabilities: {}
};
const workspaces: Workspace[] = [
  { id: 'plain', path: '/plain', kind: 'DIRECTORY' },
  { id: 'grouped', path: '/grouped', kind: 'DIRECTORY', groupName: 'Team' }
];
if (resourceDropFixture) workspaces.push({ id: 'other', path: '/other', kind: 'DIRECTORY' });
const selectedWorkspace = ref('plain');
const workspacePickerOpen = ref(false);
const selectedDirectory = ref('/home');
const pendingDirectory = ref('new-workspace');
const tabs = Array.from({ length: 8 }, (_, index) => ({
  id: String(index),
  nodeId: 'node',
  workspaceId: String(index),
  label: `Workspace ${index}`,
  lastActiveAt: index
}));
const activeTab = ref('0');
const search = ref('');
const action = ref('');
// Keep transport pending while the real dock and xterm render their presentation.
const terminalDirect = { attach: () => new Promise<never>(() => undefined) };
const openTerminalStream = () => Promise.reject(new Error('FIXTURE_NO_RELAY'));
const selectedSession = ref('active');
const markerSessions: Session[] = [
  { id: 'Scheduled', pinOrder: 0 },
  { id: 'Pinned', pinOrder: 1 },
  { id: 'Paused, still pinned', pinOrder: 2 },
  { id: 'Paused, not pinned', pinOrder: null },
  { id: 'Normal', pinOrder: null }
].map((session) => ({
  ...session,
  lastActivityAt: Date.now() - 60_000,
  runner: 'mar-agent',
  workspaceId: 'workspace'
}));
const sessions = ref(
  (hoverFixture
    ? Array.from({ length: 100 }, (_, index) => `session-${index}`)
    : reorderFixture
      ? ['pinned-one', 'pinned-two', 'pinned-three', 'active', 'idle']
      : ['active', 'idle', 'other']
  ).map(
    (id, index) =>
      ({
        id,
        runner: 'mar',
        status: 'READY',
        ...(reorderFixture
          ? { lastActivityAt: 1000 - index * 100, pinOrder: index < 3 ? index : null }
          : {})
      }) as Session
  )
);
function advanceSessionActivity(): void {
  const next = sessions.value.at(-1)!;
  const pinned = sessions.value.filter((session) => session.pinOrder !== null);
  const unpinned = sessions.value.filter((session) => session.pinOrder === null);
  sessions.value = [
    ...pinned,
    {
      ...next,
      lastActivityAt: Math.max(...unpinned.map((session) => session.lastActivityAt!)) + 1
    },
    ...unpinned.filter((session) => session.id !== next.id)
  ];
}
function movePinnedSession(session: Session, target: Session, position: 'before' | 'after'): void {
  const pinned = sessions.value.filter((session) => session.pinOrder !== null);
  pinned.splice(
    pinned.findIndex((candidate) => candidate.id === session.id),
    1
  );
  const targetIndex = pinned.findIndex((candidate) => candidate.id === target.id);
  pinned.splice(targetIndex + (position === 'after' ? 1 : 0), 0, session);
  sessions.value = [
    ...pinned.map((candidate, pinOrder) => ({ ...candidate, pinOrder })),
    ...sessions.value.filter((candidate) => candidate.pinOrder === null)
  ];
}
const sessionProps = {
  ...(unreadFixture
    ? {
        sessionGroup: 'MAIN' as const,
        groupState: {
          MAIN: { running: 1, unread: true },
          CHILD: { running: 0, unread: true }
        }
      }
    : {}),
  mobileViewport: mobile,
  canLoadMore: false,
  loadingMore: false,
  active: true,
  watchStatus: 'ready' as const,
  nodeReady: true,
  loading: false,
  workspaceKind: gitPreviewFixture ? ('GIT_WORKSPACE' as const) : ('DIRECTORY' as const),
  workspaceKindLabel: gitPreviewFixture ? 'Git workspace' : 'Directory',
  workspaceBranch: gitPreviewFixture ? 'develop' : undefined,
  title: (session: Session) => session.id,
  runnerIcon: sessionMarkersFixture ? runnerBrandIcon : () => '',
  activity: (session: Session) => (session.id === 'active' ? 'RUNNING' : 'IDLE'),
  activityLabel: () => 'Working',
  activityDateTime: () => undefined,
  activityTitle: () => undefined,
  relativeActivity: (session: Session) => {
    if (hoverFixture) performance.mark(`activity:${session.id}`);
    return sessionMarkersFixture ? '>1m' : '';
  },
  nodeId: 'node',
  workspaceId: 'workspace',
  skillSupported: false,
  mcpSupported: false,
  cleanupSessionsSupported: false,
  searchSupported: true,
  searching: false,
  refreshing: false,
  workspaceManageable: false,
  request: async <T,>() => ({}) as T,
  unreadKind: () => (unreadFixture ? ('unread' as const) : undefined)
};
const initialTerminalCapability = {
  available: true,
  reasonCode: null as string | null,
  profiles: [
    { id: 'bash', label: 'Shell' },
    ...(multipleTerminalProfiles ? [{ id: 'other-shell', label: 'Other shell' }] : [])
  ],
  supportsReplay: true,
  supportsConPty: false,
  supportsTakeover: false
};
const terminalCapability = shallowRef<typeof initialTerminalCapability | undefined>(
  initialTerminalCapability
);
const terminalEnabled = ref(true);
if (new URLSearchParams(location.search).has('terminal-capability'))
  Object.assign(window, {
    setFixtureTerminalAvailability(mode: 'unknown' | 'unsupported' | 'disabled') {
      terminalEnabled.value = mode !== 'disabled';
      terminalCapability.value =
        mode === 'unknown'
          ? undefined
          : {
              ...initialTerminalCapability,
              available: mode !== 'unsupported',
              reasonCode: mode === 'unsupported' ? 'PERMISSION_DENIED' : null
            };
    }
  });
const surfaceNode = shallowReactive({
  ...node,
  connected: workspaceRecoveryFixture || networkOfflineFixture || restrictionFixture
});
const showSurfaceUnread = offlineFixture && unreadFixture;
const surfaceTabOverflow = new URL(location.href).searchParams.has('tab-overflow');
const surfaceTarget = { nodeId: node.id, workspaceId: 'offline' };
const surfaceTab = { ...surfaceTarget, id: 'node:offline', label: 'Workspace', lastActiveAt: 1 };
const surfaceTabs = showSurfaceUnread
  ? [surfaceTab, ...(surfaceTabOverflow ? tabs.slice(1) : [])]
  : [];
const surfacePage = shallowReactive({
  view: 'nodes',
  setAsideSurfaceVisible() {},
  setAsideLayoutFit() {},
  asideViewMode: () => 'compact' as const,
  asideWidth: () => undefined,
  terminalTabOpen: () => false,
  mobileViewport: mobile,
  sidebarCollapsed: false,
  settingsSection: 'account',
  settingsItems: [],
  managementSection: 'overview',
  managementItems: [],
  conversationWorkspace: {
    snapshot: ref(undefined),
    conversations: ref([]),
    selectedNodeId: ref(undefined),
    selectedConversationId: ref(undefined)
  },
  mainPane: {
    registerShortcuts: registerComposerModelShortcut,
    conversation: createConversationStateService(() => undefined),
    scroll: createConversationScrollService(),
    draft: {
      input: fixtureInput,
      skillTokens: ref([]),
      references: ref([])
    },
    attachments: { attachments: ref([]) },
    draggingAttachments: ref(false),
    queue: {
      startEditing() {},
      finishEditing() {},
      editingQueueItemId: ref(),
      editingContent: ref(''),
      draggingQueueItemId: ref()
    },
    setInputFocus() {},
    setRangeEditor() {}
  },
  workspaceTarget: surfaceTarget,
  workspaceHost: surfaceNode,
  async refreshNodes() {
    const response = await fetch('/api/nodes');
    surfaceNode.connected = (await response.json()).nodes[0].connected;
  },
  networkUnavailable: networkOfflineFixture,
  nodeReady: false,
  nodeManifestLoading: false,
  selectedNodeStatus: restrictionFixture
    ? translate('generated.workbenchPageController.theNodeIsDisabledOnlyTheCurrent')
    : undefined,
  selectedWorkspace: undefined,
  workspaceSelectionLoading: false,
  retryWorkspaceSelection() {
    workspaceRecoveryRetries += 1;
    surfacePage.workspaceSelectionLoading = true;
  },
  workspaceTabs: surfaceTabs,
  strip: {
    directory: 'nodes',
    tabs: surfaceTabs,
    activeId: showSurfaceUnread ? surfaceTab.id : undefined
  },
  nodes: showSurfaceUnread ? [surfaceNode] : [],
  workspaceTabNodeLabel: () => 'Node',
  nodeLabel: () => 'Node',
  workspaceDirectAvailable: () => false,
  workspaceDirectDescription: () => undefined,
  workbenchNotificationService: {
    workspaceRunActivity: () => undefined,
    workspaceUnreadKind: (nodeId: string, workspaceId: string) =>
      showSurfaceUnread &&
      nodeId === surfaceTarget.nodeId &&
      workspaceId === surfaceTarget.workspaceId
        ? 'unread'
        : undefined
  },
  mobileWorkspaceSurface: 'conversation'
});
if (workspaceRecoveryFixture)
  Object.assign(window, {
    failWorkspaceRecoveryRead: () => {
      surfacePage.workspaceSelectionLoading = false;
      return workspaceRecoveryRetries;
    }
  });
if (networkOfflineFixture || showSurfaceUnread)
  Object.assign(window, {
    setWorkspaceConnection: (connected: boolean) => {
      if (networkOfflineFixture) surfacePage.networkUnavailable = !connected;
      else surfaceNode.connected = connected;
    }
  });
const offlineSurfacePage = {
  sessionList: { collaborationEnabled: false },
  application: surfacePage,
  aside: surfacePage,
  browser: { destination: ref(undefined), clearDestination() {} },
  files: { mountSurface() {}, unmountSurface() {} },
  hosted: surfacePage,
  identity: { admin: {} },
  layout: surfacePage,
  notifications: surfacePage.workbenchNotificationService,
  registration: {},
  resources: surfacePage,
  selection: surfacePage
};
let composerSurfacePage: ReturnType<typeof createWorkbenchPageController> | undefined;
if (composerFixture) {
  const withAsideSession = new URLSearchParams(location.search).has('aside-session');
  const originalFetch = window.fetch;
  window.fetch = (input, init) => {
    if (input === '/api/auth/me') {
      return Promise.resolve(
        Response.json({ authenticated: true, userId: 1, mustChangePassword: false })
      );
    }
    if (input === '/api/auth/csrf') {
      return Promise.resolve(Response.json({ csrfToken: 'fixture-csrf-token' }));
    }
    if (typeof input === 'string' && input === '/api/nodes') {
      return Promise.resolve(
        Response.json({ nodes: [withAsideSession ? { ...node, nodeAppVersion: '0.11.69' } : node] })
      );
    }
    if (typeof input === 'string' && input.startsWith('/api/workspaces?')) {
      return Promise.resolve(Response.json({ workspaces }));
    }
    if (typeof input === 'string' && input.endsWith('/workbench-capabilities')) {
      return Promise.resolve(
        Response.json({
          manifest: {
            manifestVersion: 1,
            observedAt: 1,
            conversation: { available: true, reasonCode: null },
            files: { available: true, reasonCode: null },
            sessionAside: { apiVersion: 1 },
            sessionCollaboration: true,
            ...(new URL(location.href).searchParams.has('browser')
              ? { browser: { apiVersion: 1, nodeGeneration: 'fixture', ice: false } }
              : {})
          }
        })
      );
    }
    if (typeof input === 'string' && input.startsWith('/api/runner-profiles?')) {
      return Promise.resolve(
        Response.json({
          profiles: [
            {
              runner: 'mar-agent',
              models: [
                { id: 'fixture-model', label: 'Fixture model', supportedEfforts: ['medium'] }
              ],
              accessOptions: [{ id: 'auto', label: 'Auto' }],
              commands: [],
              capabilities: ['turn.start']
            }
          ]
        })
      );
    }
    return originalFetch(input, init);
  };
  onBeforeUnmount(() => {
    window.fetch = originalFetch;
  });
  const panePage = createWorkbenchPageController({
    navigation: createWorkbenchNavigationService<WorkbenchView, SettingsSection, string>({
      initialView: 'nodes',
      initialSettingsSection: 'account',
      initialManagementSection: 'system',
      opensMobileSidebar: (view) => view === 'nodes'
    }),
    management: { items: () => [] },
    systemManagementSection: 'system',
    nodeManagementSection: 'system',
    webVersion: 'fixture'
  });
  if (withAsideSession)
    watch(
      () => panePage.aside.asideSupported,
      (supported) => {
        if (supported)
          panePage.aside.openAsideSession({
            nodeId: node.id,
            workspaceId: workspaces[0]!.id,
            sessionId: 'aside-session'
          });
      }
    );
  void (async () => {
    await panePage.resources.refreshNodes();
    await panePage.selection.strip.activate({
      id: 'node:plain',
      nodeId: node.id,
      workspaceId: workspaces[0]!.id,
      label: 'Workspace',
      lastActiveAt: 1
    });
  })();
  // This isolated surface has no live socket to finish the initial session watch.
  composerSurfacePage = {
    ...panePage,
    application: {
      ...panePage.application,
      liveConnected: true,
      workspaceWatchTopicStatus: {
        ...panePage.application.workspaceWatchTopicStatus,
        sessions: 'ready'
      }
    }
  };
}
</script>

<template>
  <AutomationsPanel
    v-if="fixtureSchedule"
    :section="fixtureSchedule"
    :ownership="schedule === 'all' ? 'all' : undefined"
    :mobile="mobile"
    :request="scheduleRequest"
  />
  <ConversationComposerGestureFixture v-else-if="conversationGestureFixture" />
  <section v-else-if="gestureFixture" class="gesture-composer-fixture">
    <ConversationComposer
      v-model:input="fixtureInput"
      placeholder="Message"
      :working="!idleComposer"
      working-label="Running"
      :working-busy="!idleComposer"
      :elapsed-label="idleComposer ? '' : '7m 13s'"
      :readonly="false"
      :drop-target="false"
      :mobile-viewport="mobile"
      :command-states="[]"
      :loading="false"
      :skill-tokens="[]"
      :file-references="gestureReferences"
      :completion="gestureCompletion"
      @submit="submitGestureIntent()"
    >
      <template #queue>
        <ComposerQueue
          v-if="queuedComposer"
          :items="gestureQueuedItems"
          :paused="idleComposer"
          :loading="false"
          :editing-queue-item-id="undefined"
          editing-content=""
          :goal="undefined"
        />
      </template>
      <template #toolbar>
        <ComposerToolbar
          :draft-session-open="true"
          runner="mar"
          :runner-options="[]"
          :runner-loading="false"
          runner-label="MAR Agent"
          :model-effort-selection="undefined"
          model-effort-label="Model"
          selected-model=""
          selected-effort=""
          :models="[]"
          :efforts="[]"
          access="auto"
          access-label="Auto"
          :access-options="[]"
          :configuration-disabled="false"
          :access-disabled="false"
          :fast-enabled="false"
          :context-usage="undefined"
          context-usage-label=""
          :can-compact-context="false"
          :mobile-viewport="mobile"
          :context-key="gestureContextKey"
          :active-run="gestureActiveRun"
          :can-interrupt="!idleComposer"
          :interrupt-visible="!idleComposer"
          :input-has-content="fixtureInput.trim().length > 0"
          :has-selected-command="false"
          :loading="false"
          :submitting="false"
          :attachments-pending="false"
          :effort-label="String"
          @stop="submittedIntents.push('STOP')"
          @send="submitGestureIntent()"
          @steer="submitGestureIntent('REPLACE_CURRENT')"
        />
      </template>
    </ConversationComposer>
  </section>
  <Surface
    v-else-if="composerFixture || offlineFixture || workspaceRecoveryFixture"
    :page="
      (offlineFixture || workspaceRecoveryFixture
        ? offlineSurfacePage
        : composerSurfacePage) as never
    "
  />
  <main v-else>
    <section v-if="!inspectorFixture" aria-label="Offline workspace" class="surface-fixture">
      <Surface :page="offlineSurfacePage as never" />
    </section>
    <section aria-label="Workspace tab fixture">
      <WorkspaceTabs
        placement="body"
        :tabs="tabs"
        :active-tab-id="activeTab"
        :node-label="() => 'Node'"
        :direct-available="() => false"
        :direct-description="() => undefined"
        :run-activity="() => undefined"
        :unread-kind="() => (unreadFixture ? 'unread' : undefined)"
        @activate="activeTab = $event.id"
      />
    </section>
    <section
      aria-label="Workspace tree fixture"
      :class="{ 'session-markers-fixture': sessionMarkersFixture && !mobile }"
    >
      <WorkspaceTree
        :visible="true"
        :nodes="
          listState === 'no-nodes'
            ? []
            : [resourceDropFixture ? { ...node, workspaceCreatable: true } : node]
        "
        :startup-status="listState === 'loading' || listState === 'failed' ? listState : 'ready'"
        :expanded-node-ids="['node']"
        :workspace-target="
          listState === 'unselected'
            ? undefined
            : { nodeId: 'node', workspaceId: selectedWorkspace }
        "
        :dragging-workspace="draggingWorkspace"
        :mobile-viewport="mobile"
        :loading="false"
        :node-label="() => 'Node'"
        :workspace-label="(workspace) => workspace.id"
        :workspaces="() => workspaces"
        @open-workspace="(_node, workspace) => (selectedWorkspace = workspace)"
        @start-workspace-drag="
          (_event, nodeId, workspaceId) => (draggingWorkspace = { nodeId, workspaceId })
        "
        @end-workspace-drag="draggingWorkspace = undefined"
      />
    </section>
    <section
      aria-label="Session fixture"
      :class="{ 'session-markers-fixture': sessionMarkersFixture && !mobile }"
    >
      <button v-if="reorderFixture" type="button" @click="advanceSessionActivity">
        Advance session activity
      </button>
      <select v-if="listStateFixture" v-model="listState" aria-label="Set fixture list state">
        <option
          v-for="state in [
            'ready',
            'busy',
            'main',
            'child',
            'loading',
            'failed',
            'searching',
            'search-failed',
            'no-nodes',
            'unselected'
          ]"
          :key="state"
        >
          {{ state }}
        </option>
      </select>
      <WorkspaceSessionList
        v-bind="sessionProps"
        :has-automation="
          (session) => session.id === 'Scheduled' || session.id.startsWith('Paused,')
        "
        :has-upcoming-automation="(session) => session.id === 'Scheduled'"
        :sessions="
          listState === 'ready' || listState === 'busy'
            ? sessionMarkersFixture
              ? markerSessions
              : sessions
            : []
        "
        :loading="listState === 'busy'"
        :watch-status="listState === 'loading' || listState === 'failed' ? listState : 'ready'"
        :session-group="
          listState === 'child'
            ? 'CHILD'
            : listState === 'main'
              ? 'MAIN'
              : sessionProps.sessionGroup
        "
        :selected-session-id="selectedSession"
        :search-query="search"
        :searching="listState === 'searching'"
        :search-ready="listState !== 'searching' && listState !== 'search-failed'"
        @open="selectedSession = $event"
        @refresh="action = 'refresh'"
        @search="action = 'search:' + $event"
        @move-pin-to="movePinnedSession"
      />
      <input v-model="search" aria-label="Set fixture search" />
      <output aria-label="Session action">{{ action }}</output>
    </section>
    <section aria-label="Workspace picker fixture">
      <button type="button" @click="workspacePickerOpen = true">Open directory picker</button>
      <WorkspaceRegistrationPicker
        v-if="workspacePickerOpen"
        :open="workspacePickerOpen"
        :directory="{
          currentPath: '/home',
          parentPath: '/',
          browseRoots: ['/'],
          selectable: true,
          entries: [{ path: '/home/example', name: 'example', selectable: true }],
          truncated: false
        }"
        :selected-path="selectedDirectory"
        :pending-directory-name="pendingDirectory"
        :loading-directory="false"
        :loading="false"
        :node-ready="true"
        :selected-path-valid="true"
        @select="
          selectedDirectory = $event;
          pendingDirectory = '';
        "
        @close="workspacePickerOpen = false"
      />
    </section>
    <section aria-label="Inspector fixture">
      <button
        v-if="fileRootFixture"
        type="button"
        @click="fileRootPath = '/home/other/my-agent-roam'"
      >
        Switch root path
      </button>
      <button v-if="fileRootFixture" type="button" @click="fileRootPath = undefined">
        Clear root path
      </button>
      <WorkbenchAside
        :workspace="toolTarget"
        :state="toolState"
        :tools="toolLabels"
        browser-label="Browser"
        :sessions="[]"
        tab-label="Workspace tools"
        :close-label="(title) => title"
        resize-label="Resize"
        :width="360"
        :min-width="200"
        :max-width="600"
        mode="compact"
        :mobile="mobile"
        @select-tool="selectFixtureTool"
      >
        <template #tool="{ tool, visible }">
          <WorkspaceFilesPanel
            v-if="inspectorFixture && tool === 'files'"
            :service="toolFiles"
            :visible="visible"
            :workspace-path="fileRootFixture ? fileRootPath : undefined"
            :mobile-viewport="mobile"
            :watch-status="overlappingWatchFixture ? 'loading' : 'idle'"
            @refresh="toolFiles.requestRefresh()"
            @failure="(error) => (fileFeedback = { message: String(error), type: 'error' })"
            @notice="(message, type) => (fileFeedback = { message, type })"
          />
          <WorkspaceContentSearch
            v-else-if="inspectorFixture && tool === 'search'"
            :service="toolSearch"
            :enabled="true"
            node-id="node"
            workspace-id="workspace"
          />
          <WorkspaceGitChanges
            v-else-if="inspectorFixture && tool === 'changes' && visible"
            :service="toolGit"
            :target="toolTarget"
            @open="openFixtureChange"
            @notice="(message, type) => (fileFeedback = { message, type })"
          />
          <WorkspaceGitHistory
            v-else-if="inspectorFixture && tool === 'history' && visible"
            :service="toolGit"
            @open="openFixtureHistory"
            @notice="reportHistoryNotice"
          />
          <p v-else-if="!inspectorFixture">
            {{ translate('generated.workspaceInspector.filesUnsupported') }}
          </p>
        </template>
      </WorkbenchAside>
      <WorkspaceFileWorkbench
        v-if="inspectorFixture"
        node-id="node"
        workspace-id="workspace"
        :controller="fixtureFileWorkbench"
        :register-page="registerFixtureFilePage"
        :adjacent-diff="toolGit.adjacentDiff"
        :load-diff="toolGit.loadDiff"
        :open-external="() => {}"
        :enabled="true"
        :code-navigation-enabled="false"
        :file-write-enabled="true"
      />
      <output
        v-if="inspectorFixture"
        aria-label="File operation feedback"
        :data-type="fileFeedback.type"
      >
        {{ fileFeedback.message }}
      </output>
    </section>
    <section aria-label="Terminal fixture">
      <TerminalDock
        :embedded="embeddedTerminal"
        node-id="node"
        workspace-id="workspace"
        csrf-token="fixture"
        :renew-csrf-token="async () => 'fixture'"
        :enabled="terminalEnabled"
        :active="true"
        :visible="embeddedTerminal"
        :mobile-mode="embeddedTerminal && mobile"
        :node-os-release="undefined"
        :capability="terminalCapability"
        :direct="terminalDirect"
        :open-stream="openTerminalStream"
        :error-message="String"
      />
    </section>
  </main>
  <aside v-if="gestureFixture" class="gesture-fixture-controls">
    <output aria-label="Submitted intents">{{ submittedIntents.join(',') }}</output>
    <button type="button" @click="changeGestureRun">Change run</button>
    <button type="button" @click="fixtureInput = ''">Clear draft</button>
    <button type="button" @click="gestureSessionId = 'other'">Change session</button>
    <button type="button" @click="gestureWorkspaceId = 'grouped'">Change workspace</button>
  </aside>
</template>

<style scoped>
main {
  padding: 12px;
  display: grid;
  gap: 24px;
}
main > section {
  min-width: 0;
}
.session-markers-fixture {
  max-inline-size: 260px;
}
.surface-fixture {
  height: 260px;
  overflow: hidden;
}
.surface-fixture :deep(.session-layout) {
  height: 260px;
}
section[aria-label='Inspector fixture'] :deep(.workbench-aside) {
  width: 100% !important;
  height: 100%;
  min-height: 280px;
}
.gesture-fixture-controls {
  position: fixed;
  top: 70px;
  right: 8px;
  z-index: 100;
}
.gesture-composer-fixture {
  display: flex;
  flex-direction: column;
  height: 100dvh;
}
.gesture-composer-fixture :deep(.composer-host) {
  margin-top: auto;
}
</style>
