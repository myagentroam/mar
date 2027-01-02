import { installAppShortcuts } from './mini-apps/app-shortcuts.js';
import { useStandaloneFileTheme } from './mini-apps/standalone-file-theme.js';
import { workspaceHtmlSite } from './html-preview-site.js';
import { installOperator, type OperatorChoice } from './operator/workbench-operator.js';
import { conversationTitle } from '../util/conversation-title.js';
import { mountFileTransfers } from './mobile-file-transfer.js';
import { TOOLTIP_SERVICE_KEY } from './tooltip-service.js';
import { mountWorkbenchServices } from './workbench-services.js';
import { installExtensions } from './mini-apps/workbench-extensions.js';
import { themePreferenceService, notifyPaletteChange } from './theme-preference-service.js';
import { authenticatedMiniAppTarget } from './mini-apps/mini-app-navigation.js';
/**
 * Workbench application composition root.
 * Creates domain owners, connects narrow cross-domain ports, and wires the page lifecycle.
 * Domain state, loading/cache/Watch rules, and resource lifetimes belong to their owners.
 * Resource context is created before file/Panes; Watch collaboration is connected afterwards.
 * Lifecycle activation follows all connections. Forward callbacks are event/action ports only;
 * constructors must not invoke them or read state from a later application aggregate.
 * Do not add shared writable state, flat forwarding APIs, or domain workflows here.
 * Authentication transitions bind immutable account storage and invoke domain reset ports here;
 * ordinary page disposal stays with each domain and preserves allowed refresh recovery.
 * Views consume explicit view contracts, not this factory's inferred return type.
 */
import {
  MINI_APP_CATALOG,
  createMiniAppCatalogService
} from './mini-apps/mini-app-catalog-service.js';
import type { QuickOpenCandidate } from './quick-open-service.js';
import { chatTab, type TabPlacement } from './workbench-tab-collection.js';
import { dismissMarDialogs, getMarDialogLayer } from '@myagentroam/mar-ui/dialog';
import { createWorkbenchWatchRecovery } from './workbench-watch-coordinator.js';
import {
  ACCOUNT_STORAGE_KEY,
  createAccountStorage,
  unboundAccountStorage
} from './account-storage-service.js';
import {
  canUseComposerSendHistory,
  createComposerSendHistory
} from './composer-send-history-service.js';
import type {
  WorkbenchShellView,
  WorkbenchSurfaceView,
  WorkspaceSearchSegment
} from '../view/workbench-contract.js';
import { clearMessages, showMessage } from './message-feedback-service.js';
import type { WorkspaceTarget } from '../model/workbench.js';
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  provide,
  proxyRefs,
  ref,
  shallowRef,
  watch
} from 'vue';
import { createConversationSelectionService } from '@myagentroam/web-core/conversation-selection';
import { createAdminAuthService } from './admin-auth-service.js';
import { createRunnerUsageService } from './runner-usage-service.js';
import { createRunnerProfileService } from './runner-profile-service.js';
import { createWorkspaceRegistrationService } from './workspace-registration-service.js';
import { createWorkspaceSessionService } from './workspace-session-service.js';
import {
  absoluteSessionTime as formatSessionTime,
  agentSessionPathId,
  errorMessage as message,
  nodePresentation as nodeLabel,
  sessionActivityDateTime,
  workspaceBranchLabel,
  workspaceKindLabel,
  workspaceTabId,
  workspaceTabLabel
} from '../util/workbench-presentation.js';
import { createWorkbenchRouteService } from './workbench-route-service.js';
import { createMobileMenuHistoryService } from './mobile-menu-history-service.js';
import { captureMobileLayerRoute } from './mobile-layer-history-service.js';
import { createWorkbenchEntityService } from './workbench-entity-service.js';
import { parseNodeUpgradeProgress } from '../model/node-upgrade.js';
import { createWorkspaceUploadService } from './workspace-upload-service.js';
import { createWorkspaceFileStreamClient } from './workspace-file-stream-client.js';
import { createConversationFileDownloadService } from './conversation-file-download-service.js';
import { createWorkbenchLiveService } from './workbench-live-service.js';
import { createWorkbenchBrowserService } from './workbench-browser-service.js';
import { createWorkbenchDirectTransportCoordinator } from './workbench-direct-transport-coordinator.js';
import { createWorkbenchNodeConnectionService } from './workbench-node-connection-service.js';
import { createWebPerformanceDiagnostics } from './web-performance-diagnostic-service.js';
import { createWorkbenchLayoutService } from './workbench-layout-service.js';
import {
  createWorkspaceSessionPane,
  type WorkspaceSessionPaneServices
} from './workspace-session-pane-controller.js';
import {
  createWorkbenchCapabilityService,
  createSelectedNodeStatus
} from './workbench-capability-service.js';
import type { ManagementComposition } from './management-composition.js';
import {
  createWorkbenchNavigationPresentation,
  type WorkbenchNavigationService
} from './workbench-navigation-service.js';
import type { WorkspaceRegistrationInput } from './workspace-registration-service.js';
import { createSettingsNavigation } from './settings-navigation.js';
import { createWorkbenchContextNavigation } from './workbench-context-navigation.js';
import type { SettingsSection } from '../model/settings.js';
import type { WorkbenchView } from '../util/workbench-route.js';
import {
  createWorkbenchWebUpdateService,
  createWorkbenchVisibleSessions
} from './workbench-notification-service.js';
import { createWorkbenchTargetNavigation } from './workbench-notification-navigation-service.js';
import { createSessionSnapshotRefreshService } from './session-snapshot-refresh-service.js';
import { createComposerAttachmentService } from './composer-attachment-service.js';
import { createWorkspaceWatchService } from './workspace-watch-service.js';
import { createWorkspaceWatchProjection } from './workspace-watch-projection.js';
import { createWorkbenchWorkspaceContext } from './workspace-context-service.js';
import { createWorkbenchViewWatchService as createWorkbenchNavigationWatchService } from './workbench-view-watch-service.js';
import {
  createConversationWatchCoordinator,
  createConversationWatchRecovery
} from './conversation-watch-coordinator.js';
import { createWorkspaceFileToolsController } from './workspace-file-tools-controller.js';
import {
  createWorkspaceSessionHistorySearchService,
  type WorkspaceHistorySearchScope
} from './workspace-session-history-search-service.js';
import { createWorkspaceFileWorkbenchController } from './workspace-file-workbench-controller.js';
import { createWorkspaceFileAccessService } from './workspace-file-access-service.js';
import { filePreviewErrorMessage } from '../util/error-presentation.js';
import {
  createSessionReferenceOpener,
  createWorkbenchSessionSelection
} from './workbench-session-selection-service.js';
import { createSessionDraftService } from './session-draft-service.js';
import { automationClient } from './automation-client.js';
import { createAutomationSessionIndicators } from './automation-session-indicators.js';
import {
  asideViewMode,
  createWorkbenchAsideService,
  type AsideLayoutFit,
  type AsideWorkspace
} from './workbench-aside-service.js';
import {
  createSessionNavigationProjection,
  sessionNavigationQuery
} from './session-navigation-projection.js';
import { readCollaborationMessagePreview } from './collaboration-message-preview.js';
import { createWorkbenchSessionIdentity } from './workbench-session-identity.js';
import { createWorkbenchSubmissionOwner } from './workbench-submission-service.js';
import { WORKBENCH_HTTP_KEY } from './workbench-http-service.js';
import type { WorkspaceFileWorkbenchHandle } from '../model/workspace-file-workbench.js';

import type { TerminalDockHandle } from './terminal-service.js';
import {
  createWorkbenchWorkspaceSelection,
  type WorkspaceSessionRestoration
} from './workbench-workspace-selection-service.js';
import { createWorkbenchWorkspaceCache } from './workbench-workspace-cache-controller.js';
import { WORKSPACE_SESSION_DETAIL_CACHE_LIMIT } from './workspace-view-cache-service.js';
import { createWorkbenchWorkspaceTreeController } from './workbench-workspace-tree-controller.js';
import { createWorkbenchPresentationStateService } from './workbench-presentation-state-service.js';
import { createWorkbenchEntityController } from './workbench-entity-controller.js';
import { createWorkbenchPageStateService } from './workbench-base-state-service.js';
import { createWorkbenchPageInteractionService } from './workbench-page-interaction-service.js';
import type { PwaApplicationService } from './pwa-application-service.js';
import { createWorkbenchNewSessionController } from './workbench-new-session-controller.js';
import { installWorkbenchPageLifecycle } from './workbench-page-lifecycle-service.js';
import { createComposerSkillService } from './composer-skill-service.js';
import { createQuickPromptService, QUICK_PROMPT_WRITES } from './quick-prompt-service.js';

import { createConversationWorkspaceService } from './conversation-workspace-service.js';
import { sendFileUploadBody } from './workspace-upload-stream.js';
import { promptCompletionPreferenceService } from './prompt-completion-preference-service.js';
import { PromptCompletionClientService } from './prompt-completion-client-service.js';

import { createWorkbenchTabs } from './workbench-tabs.js';
import { createWorkspaceTabService } from './workspace-tab-service.js';
import { createWorkspaceTreeService } from './workspace-tree-service.js';
import type { Session, Workspace } from '../model/workbench.js';
import { WORKSPACE_SESSION_PAGE_SIZE } from '../util/session-list.js';
import { translate, currentLocale, localePreferenceService } from './locale-preference-service.js';
import {
  sessionActivity,
  sessionActivityLabel,
  sessionHasNativeIdentity,
  sessionTitle
} from '../util/session-presentation.js';

const MAX_WORKBENCH_TABS = 8;

const WORKSPACE_WATCH_HEARTBEAT_MS = 15_000;

const SESSION_WATCH_HEARTBEAT_MS = 15_000;

const SESSION_WATCH_CONFIRMATION_TIMEOUT_MS = 45_000;

const SESSION_WATCH_REQUEST_TIMEOUT_MS = 10_000;

/** Composes one page's domain owners before installing lifecycle and starting authentication.
 * Authentication alone decides account changes; this root binds storage and invokes domain cleanup.
 * Domain services own data, cancellation and serialization; views own their mounted local resources.
 * Do not add authentication decisions, upload algorithms or a second cleanup registry here.
 */
export function createWorkbenchPageController<
  ManagementSection extends string,
  RegistrationContext = void
>(options: {
  readonly navigation: WorkbenchNavigationService<
    WorkbenchView,
    SettingsSection,
    ManagementSection
  >;
  readonly management: Pick<ManagementComposition<ManagementSection>, 'items'>;
  readonly systemManagementSection: ManagementSection;
  readonly nodeManagementSection: ManagementSection;
  readonly webVersion: string;
  readonly pwaApplication?: PwaApplicationService;
  readonly submitWorkspaceRegistration?: (
    request: <T>(path: string, init?: RequestInit) => Promise<T>,
    input: WorkspaceRegistrationInput,
    context: RegistrationContext | undefined
  ) => Promise<unknown>;
}) {
  const managementComposition = options.management;
  const workspaceStartupStatus = ref<'loading' | 'failed' | 'ready'>('loading');

  const baseState = createWorkbenchPageStateService({
    navigation: options.navigation,
    sessionPageSize: WORKSPACE_SESSION_PAGE_SIZE,
    onUnauthenticated: () => returnToLogin(),
    onWorkspaceRunCompleted: refreshCurrentVisibleTool,
    navigationRevision: () => sections.revision,
    onNotificationClick: (notification, begin) =>
      targetNavigation.openWorkbenchNotification(notification, begin),
    visibleWorkspaceTargets: () => visibleWorkspaceNotificationTargets(),
    visibleConversationTarget
  });

  function visibleConversationTarget(): { nodeId: string; conversationId: string } | undefined {
    // A cancelled or ineligible Watch can settle without delivering the selected conversation.
    const conversation = conversationWorkspace.snapshot.value?.conversation;
    return conversation && { nodeId: conversation.nodeId, conversationId: conversation.id };
  }

  const navigationService = baseState.navigation;
  const accountStorage = shallowRef(unboundAccountStorage);
  let storageUserId: number | undefined;
  const composerSendHistory = createComposerSendHistory({
    canUseNode: (nodeId) =>
      canUseComposerSendHistory(
        nodes.value.find((node) => node.id === nodeId)?.ownership,
        storageUserId
      )
  });
  provide(ACCOUNT_STORAGE_KEY, accountStorage);
  baseState.notifications.bindStorage(unboundAccountStorage);

  let openNewSessionComposerShortcut = (): void => undefined;
  const {
    view,
    settingsSection,
    managementSection,
    mobileViewport,
    sidebarCollapsed,
    mobileSidebarOpen,
    mobileWorkspaceSurface,
    start: startNavigation,
    dispose: disposeNavigation,
    closeMobileSidebar,
    selectSettings: selectSettingsSection,
    selectManagement: selectManagementSection,
    openMobileWorkspaceSurface,
    closeMobileWorkspaceSurface
  } = navigationService;
  const adminState = baseState.admin;

  const {
    admin,
    loaded: adminLoaded,
    loading,
    sessions: adminSessions,
    newPassword,
    passwordValidationError,
    csrfToken
  } = adminState;

  const workbenchHttpService = baseState.http;
  provide(WORKBENCH_HTTP_KEY, workbenchHttpService);
  const miniApps = createMiniAppCatalogService(workbenchHttpService);
  let resyncApps = false;
  provide(MINI_APP_CATALOG, miniApps);

  const { request, renewCsrfToken } = workbenchHttpService;
  const workspaceToolsHttp = workbenchHttpService;

  const notice = showMessage;
  onBeforeUnmount(clearMessages);
  const submissionOwner = createWorkbenchSubmissionOwner();
  onBeforeUnmount(submissionOwner.clear);
  const workspaceSelection = createWorkbenchWorkspaceSelection();
  const workspaceTarget = workspaceSelection.target;
  const sessionSelection = createWorkbenchSessionSelection(workspaceTarget);
  const selectedSessionId = sessionSelection.sessionId;
  const draftSessionOpen = sessionSelection.draftOpen;
  const draftTarget = sessionSelection.draftTarget;
  const drafts = createSessionDraftService({ target: draftTarget, storage: unboundAccountStorage });
  const workbenchCapabilityService = createWorkbenchCapabilityService({
    workspaceTarget,
    onNodeConnected: (nodeId) => handleNodeConnected(nodeId, false),
    isNetworkUnavailable: () => workbenchHttpService.networkUnavailable.value,
    request,
    notice,
    errorMessage: message
  });

  const {
    nodes,
    serverVersion,
    workspaces,
    manifest: nodeManifest,
    manifestLoading: nodeManifestLoading
  } = workbenchCapabilityService;
  const workspaceContext = createWorkbenchWorkspaceContext({
    workspaceTarget,
    nodes,
    workspaces,
    nodeManifest
  });
  const { selectedWorkspace, workspaceHost, nodeReady, filesReady, terminalReady } =
    workspaceContext;
  const contentSearchReady = computed(() => filesReady.value);
  const sessionHistorySupported = computed(() => {
    const target = workspaceTarget.value;
    const workspace = selectedWorkspace.value;
    const host = workspaceHost.value;
    return (
      target !== undefined &&
      workspace?.id === target.workspaceId &&
      host?.id === target.nodeId &&
      host.disabled === false
    );
  });
  const sessionHistorySearchReady = computed(
    () => sessionHistorySupported.value && workspaceHost.value?.connected === true
  );
  const sessionHistorySearch = createWorkspaceSessionHistorySearchService({
    supported: sessionHistorySupported,
    http: workspaceToolsHttp,
    workspace: workspaceTarget,
    ready: sessionHistorySearchReady
  });
  const activeSearchSegment = ref<WorkspaceSearchSegment>('files');
  const historySearchScope = ref<WorkspaceHistorySearchScope>('workspace');
  function selectSearchSegment(segment: WorkspaceSearchSegment): void {
    activeSearchSegment.value = segment;
  }
  watch(
    [contentSearchReady, sessionHistorySearchReady, nodeManifest],
    ([files, history, manifest]) => {
      if (!manifest || !workspaceHost.value?.connected) return;
      if (files !== history) selectSearchSegment(files ? 'files' : 'session-history');
    }
  );
  onBeforeUnmount(sessionHistorySearch.reset);
  const codeNavigationReady = computed(() => filesReady.value);
  const codeNavigationPrewarmReady = computed(() => codeNavigationReady.value);
  const fileWriteReady = computed(() => filesReady.value);
  const workspaceNodeId = computed(() => workspaceTarget.value?.nodeId);
  const activeWorkspaceId = computed(() => workspaceTarget.value?.workspaceId);
  const mainSurfaceVisible = computed(
    () => !mobileViewport.value || mobileWorkspaceSurface.value === 'conversation'
  );
  const workbenchConnectionId = ref<string>();
  const watchCoordinator: {
    current?: ReturnType<typeof createConversationWatchCoordinator>;
  } = {};
  const conversationWorkspace = createConversationWorkspaceService({
    composerSendHistory,
    onRemoved: (node, id) => strip.forget(node, id),
    request,
    downloads: createConversationFileDownloadService({
      http: workbenchHttpService,
      openStream: (nodeId, target, signal) => nodeConnections.openStream(nodeId, target, signal),
      ...(options.pwaApplication === undefined
        ? {}
        : { activeWorker: options.pwaApplication.activeWorker })
    }),
    sendUploadBody: async ({ nodeId, conversationId, uploadId }, file, signal, onProgress) =>
      sendFileUploadBody(
        await nodeConnections.openStream(
          nodeId,
          { kind: 'conversation-file-upload', conversationId, uploadId },
          signal
        ),
        file,
        signal,
        onProgress
      ),
    workbenchConnectionId: readyWorkbenchConnectionId,
    heartbeatMs: SESSION_WATCH_HEARTBEAT_MS,
    requestTimeoutMs: SESSION_WATCH_REQUEST_TIMEOUT_MS,
    confirmationTimeoutMs: SESSION_WATCH_CONFIRMATION_TIMEOUT_MS
  });
  const conversationWatchRecovery = createConversationWatchRecovery({
    isActive: () => view.value === 'conversations',
    selectedConversationId: () => conversationWorkspace.selectedConversationId.value,
    selectedNodeId: () => conversationWorkspace.selectedNodeId.value,
    coordinator: () => watchCoordinator.current
  });

  const webPerformanceDiagnostics = createWebPerformanceDiagnostics({
    context: () => ({
      view: view.value,
      ...(workspaceNodeId.value === undefined ? {} : { nodeId: workspaceNodeId.value }),
      ...(activeWorkspaceId.value === undefined ? {} : { workspaceId: activeWorkspaceId.value }),
      ...(selectedSessionId.value === undefined ? {} : { sessionId: selectedSessionId.value })
    })
  });
  const scheduleInvalidation =
    shallowRef<import('./automation-client.js').AutomationInvalidation>();
  const defaultScheduleLocation = { section: 'mine' } as const;
  const scheduleLocation =
    shallowRef<import('../view/automation/automation-navigation.js').AutomationsLocation>(
      defaultScheduleLocation
    );
  function recoverVisibleNotifications(): void {
    const workspace = workspaceTarget.value;
    const sessionId = selectedSessionId.value;
    void workbenchNotificationService
      // Ready and resumed callbacks schedule their refreshes in the same message dispatch.
      .recover(
        workspace === undefined || sessionId === undefined
          ? undefined
          : {
              target: { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId },
              ready: Promise.resolve().then(() => sessionSnapshotRefreshService.whenSettled())
            }
      )
      .catch(() => undefined);
  }

  function beginVisibleWatches(): void {
    if (document.visibilityState === 'hidden') return;
    conversationWatchRecovery.restoreConnection('begin');
    if (view.value !== 'nodes') return;
    if (activeWorkspaceId.value !== undefined)
      void watchCoordinator.current?.startWorkspace(activeWorkspaceId.value);
    if (selectedSessionId.value !== undefined) refreshSelectedSessionSnapshot(0, true);
    asidePaneController.restoreVisibleWatch();
  }

  const activeTarget = computed(() => {
    if (view.value !== 'conversations') return workspaceTarget.value;
    const nodeId = conversationWorkspace.selectedNodeId.value;
    const conversationId = conversationWorkspace.selectedConversationId.value;
    return nodeId && conversationId ? { nodeId, conversationId } : undefined;
  });
  const workbenchLiveConnection = createWorkbenchLiveService({
    diagnostics: webPerformanceDiagnostics,
    canConnect: () => admin.value.authenticated && !admin.value.mustChangePassword,
    onOperator: (frame) => void operator.handle(frame),
    onMiniAppChanged: miniApps.live.changed,
    // A disable invalidates immediately. An enable alone cannot grant readiness.
    onPromptCompletionChanged: () => void refreshServerCapabilities(true),
    onAutomationChanged: ({ nodeId, workspaceId }) => {
      scheduleInvalidation.value = { nodeId, workspaceId };
    },
    onEvent: (event) => {
      if (workbenchNotificationService.project(event)) return;
      mainPaneController.events.applyBroadcast(event);
    },
    onNotificationMessage: (message) =>
      workbenchNotificationService.projectServerMessage(message) ||
      conversationWorkspace.applyDirectoryMessage(message),
    onResyncRequired: handleWorkbenchResync,
    onNodeConnection: (nodeId, connected) => {
      scheduleInvalidation.value = { nodeId, verify: true, connectionOnly: true };
      // The live dispatcher owns resync, including node replacement and missed events.
      const wasConnected = workbenchCapabilityService.setNodeConnection(nodeId, connected);
      if (!connected) {
        conversationWorkspace.clearActivity(nodeId);
        directTransport.nodeInvalidated(nodeId);
        nodeConnections.closeNode(nodeId);
      } else {
        if (!wasConnected) operator.nodeReady(nodeId);
        void directTransport.refresh(nodeId);
        void refreshNodes();
      }
      return connected && !wasConnected;
    },
    onNodeUpgrade: (nodeId, snapshot) => {
      const progress = snapshot === null ? null : parseNodeUpgradeProgress(snapshot);
      if (progress === undefined) return;
      workbenchCapabilityService.applyUpgrade(nodeId, progress);
    },
    onNodeReplaced: (nodeId) => {
      if (nodeId !== activeTarget.value?.nodeId) return;
      showMessage(
        translate('generated.workbenchPageController.aNewerInstanceWithTheSameIdentity'),
        'warning'
      );
    },
    onReconnect: () => {
      if (document.visibilityState === 'hidden') return;
      conversationWatchRecovery.restoreConnection('restart');
      if (view.value !== 'nodes') return;
      if (activeWorkspaceId.value !== undefined)
        void watchCoordinator.current?.restartWorkspace(activeWorkspaceId.value);
      if (selectedSessionId.value !== undefined) refreshSelectedSessionSnapshot(0, true);
      asidePaneController.restoreVisibleWatch();
    },
    onConnectionRestored: () => {
      // A browser can miss both terminal events and a Node replacement while offline.
      conversationWorkspace.clearActivity();
      if (view.value !== 'conversations') {
        conversationWorkspace.invalidateHistory();
        if (conversationWorkspace.personalAgentBinding.value)
          conversationWorkspace.refreshPersonalAgent();
      }
      scheduleInvalidation.value = { verify: true };
      workbenchCapabilityService.clearUpgradeProgress();
      void refreshNodes();
      recoverVisibleNotifications();
    },
    onDisconnected: () => {
      resyncApps = true;
      miniApps.disconnected();
      browser.disconnected();
      watchCoordinator.current?.pause();
      directTransport.connectionLost();
    },
    onReady: (connectionId, resumed) => {
      // Close the gap between the login snapshot and subscription, including reconnects.
      void refreshServerCapabilities(true);
      // The first successful open after a failed handshake is not a restored socket.
      if (resyncApps || workbenchConnectionId.value !== undefined) miniApps.live.resync();
      resyncApps = false;
      workbenchConnectionId.value = connectionId;
      directTransport.connectionReady(connectionId, resumed);
      browser.controlReady();
      if (resumed) return;
      beginVisibleWatches();
    },
    onWatchEvent: (event) => {
      if (watchCoordinator.current?.handleEvent(event))
        browser.presentFromWatch(event, selectedSessionId.value);
    },
    onDirectMessage: (message) => directTransport.handleDirect(message),
    onTerminalDirectMessage: (message) => directTransport.handleTerminalDirect(message),
    onBrowserMessage: (message) => browser.handle(message),
    onUnauthenticated: () => returnToLogin(),
    onInvalidMessage: () =>
      notice(translate('generated.workbenchPageController.receivedAnUnreadableLiveUpdate'), 'error')
  });

  const {
    restore: restoreWorkbenchEventCursors,
    connect: connectWorkbenchLive,
    close: closeWorkbenchSocket
  } = workbenchLiveConnection;

  function readyWorkbenchConnectionId(): string | undefined {
    // A retained logical ID is only a resume candidate until the next socket is ready.
    return workbenchLiveConnection.connected.value ? workbenchConnectionId.value : undefined;
  }

  const directTransport = createWorkbenchDirectTransportCoordinator({
    http: workbenchHttpService.request,
    nodes: () => nodes.value,
    selectedNode: () => {
      const target = activeTarget.value;
      return target && 'workspaceId' in target ? target.nodeId : undefined;
    },
    conversation: () => {
      const target = activeTarget.value;
      return target && 'conversationId' in target ? target : undefined;
    },
    onLeaseExpired: (nodeId) => nodeConnections.expireNode(nodeId),
    onDirectReady: (nodeId) => void nodeConnections.directReady(nodeId),
    discover: workbenchCapabilityService.discoverNodeManifest,
    sendDirect: (message): boolean => workbenchLiveConnection.sendDirect(message),
    sendTerminalDirect: (message): boolean => workbenchLiveConnection.sendTerminalDirect(message)
  });
  const nodeConnections = createWorkbenchNodeConnectionService({
    http: workbenchHttpService,
    connectDirect: directTransport.connectNodePath,
    isNodeActive: directTransport.isNodeActive
  });
  const fileStreams = createWorkspaceFileStreamClient(nodeConnections.openRoutedStream);
  const browser = createWorkbenchBrowserService({
    send: workbenchLiveConnection.sendBrowser,
    http: workbenchHttpService.request,
    openStream: nodeConnections.openStream,
    ...(options.pwaApplication === undefined
      ? {}
      : { activeDownloadWorker: options.pwaApplication.activeWorker }),
    connectionId: readyWorkbenchConnectionId
  });
  watch(
    workspaceTarget,
    (next) => {
      const scope = browser.destination.value?.scope;
      if (scope && (scope.nodeId !== next?.nodeId || scope.workspaceId !== next.workspaceId))
        browser.clearDestination();
    },
    { flush: 'sync' }
  );

  const {
    workspaceDirectAvailable,
    workspaceDirectDescription,
    workspaceLocalFileManagerAvailable
  } = directTransport;

  const fileAccess = createWorkspaceFileAccessService({
    request,
    http: workspaceToolsHttp,
    downloads: fileStreams,
    ...(options.pwaApplication === undefined
      ? {}
      : { activeWorker: options.pwaApplication.activeWorker })
  });

  const workspaceSessionPaging = baseState.paging;

  const { nextCursors: workspaceSessionNextCursors } = workspaceSessionPaging;

  const workbenchNotificationService = baseState.notifications;

  const { start: startWorkbenchNotifications, dispose: disposeWorkbenchNotifications } =
    workbenchNotificationService;
  const webUpdates = createWorkbenchWebUpdateService({
    application: options.pwaApplication,
    notifications: workbenchNotificationService,
    message: showMessage
  });
  const {
    state: pwaState,
    checking: checkingForUpdates,
    start: startWebVersionUpdateCheck,
    check: checkForUpdates,
    apply: applyWebUpdate
  } = webUpdates;

  let mainDraftAttachmentRevision = 0;
  const composerAttachmentService = createComposerAttachmentService({
    context: () => draftTarget.value,
    onAdded: ({ nodeId, workspaceId, pane }) => {
      const draft = draftTarget.value;
      if (
        pane === 'main' &&
        draft?.kind === 'workspace' &&
        draft.nodeId === nodeId &&
        draft.workspaceId === workspaceId
      ) {
        mainDraftAttachmentRevision += 1;
      }
    },
    notice,
    request,

    sendBody: fileStreams.upload
  });

  const workbenchAsideService = createWorkbenchAsideService({ mobileViewport });
  function openHtmlAside(path: string): void {
    const target = workspaceTarget.value;
    if (!target || !workbenchAsideService.current(target).tools.includes('html')) {
      notice(
        translate('generated.workbenchPageInteractionService.filePreviewIsCurrentlyUnavailable'),
        'error'
      );
      return;
    }
    selectAsideTool({ ...target, id: 'html', path });
  }
  const asideTarget = computed(() => {
    const workspace = workspaceTarget.value;
    if (workspace === undefined) return undefined;
    const active = workbenchAsideService.current(workspace).active;
    return active?.kind === 'session'
      ? { kind: 'session' as const, ...workspace, sessionId: active.sessionId }
      : undefined;
  });
  const mainPaneOwner = createWorkspaceSessionPane({
    draftTarget: draftTarget,
    drafts: drafts,
    attachments: composerAttachmentService,
    submissions: submissionOwner,
    onConversationOverflow: () =>
      void mainPaneController.conversationWindow.paging.refreshRecentConversationTurns()
  });
  const asidePaneOwner = createWorkspaceSessionPane({
    pane: 'aside',
    draftTarget: asideTarget,
    drafts: drafts,
    attachments: composerAttachmentService,
    submissions: submissionOwner,
    onConversationOverflow: () =>
      void asidePaneController.conversationWindow.paging.refreshRecentConversationTurns()
  });
  const mainPane = mainPaneOwner.state;
  const asidePane = asidePaneOwner.state;

  const {
    skillTokens: composerSkillTokens,
    references: composerFileReferences,
    persist: persistSessionDraft
  } = mainPane.draft;
  const composerSkillTokenService = mainPane.skillTokens;

  // Node has not returned the real Run ID when the first message is sent. Retain the prior activity
  // so the new session appears managed immediately and can recover losslessly if Node rejects it.
  const runService = mainPane.run;

  const { runs } = runService;

  const workspaceSessionDiscovery = createWorkspaceSessionService({
    groupingSupported: () => nodeManifest.value?.sessionGroups?.apiVersion === 1,
    runs,
    workspaceTarget,
    selectedSessionId,
    setSelectedSessionId: sessionSelection.setSession,
    paging: workspaceSessionPaging,
    pageSize: WORKSPACE_SESSION_PAGE_SIZE,
    tabId: workspaceTabId,
    request,
    notice,
    errorMessage: message
  });
  const sessionProjection = workspaceSessionDiscovery.projection;
  const sessions = sessionProjection.sessions;

  const conversationState = mainPane.conversation;

  const {
    turns: conversationTurns,
    contextUsage: sessionContextUsage,
    currentDetailRequest
  } = conversationState;

  const workspaceFileWorkbench = ref<WorkspaceFileWorkbenchHandle | null>();
  const terminalDocks = new Map<string, TerminalDockHandle>();

  const {
    preview: attachmentPreview,
    previewOpen: attachmentPreviewOpen,
    clearAll: clearAllNewSessionAttachments,
    openPreview: openAttachmentPreview
  } = composerAttachmentService;

  const runnerProfileService = createRunnerProfileService({
    workspaceTarget,
    request,
    notice,
    errorMessage: message
  });

  const { profiles: runnerProfiles, loading: runnerProfilesLoading } = runnerProfileService;

  const queueProjection = mainPane.queueProjection;
  const workspaceQueue = queueProjection.queue;

  const conversationProjectionService = conversationState.projection;

  const conversationScrollService = mainPane.scroll;

  const { element: conversationScroll, following: followConversation } = conversationScrollService;

  const workspaceCache = createWorkbenchWorkspaceCache(workspaceTabId);
  const workspaceViewCacheService = workspaceCache.cache;

  const workspaceTreeService = createWorkspaceTreeService({
    persist: persistWorkbenchState
  });

  const { expandedNodeIds, nodeOrder, workspacesByNode, workspaceOrderByNode, draggingWorkspace } =
    workspaceTreeService;
  const orderedNodes = computed(() => workspaceTreeService.orderedNodes(nodes.value));
  function moveNode(nodeId: string, targetIndex: number): void {
    workspaceTreeService.moveNode(nodes.value, nodeId, targetIndex);
  }

  const workspaceTabService = createWorkspaceTabService({
    maxTabs: MAX_WORKBENCH_TABS,
    onChatEvict: (tab) => strip.release(tab),
    tabId: workspaceTabId,
    workspaceLabel: workspaceTabLabel,
    nodeLabel,
    onEvict: (tab) => {
      if (activeWorkspaceTabId.value === tab.id) workbenchWorkspaceSelectionService.clear();
      discardWorkspaceViewCache(tab.nodeId, tab.workspaceId);
      drafts.releaseWorkspace(tab.nodeId, tab.workspaceId);
      workbenchAsideService.removeWorkspace(tab);
      void terminalDocks.get(tab.id)?.release();
      terminalDocks.delete(tab.id);
    },
    onChange: persistWorkbenchState
  });

  const workspaceTabs = workspaceTabService.tabs;

  const workbenchLayoutService = createWorkbenchLayoutService({
    storage: { local: unboundAccountStorage, session: unboundAccountStorage },
    sidebarCollapsed,
    expandedNodeIds,
    nodeOrder,
    workspaceOrderByNode,
    workspaceTabs: workspaceTabService.collection.all,
    maxWorkspaceTabs: MAX_WORKBENCH_TABS,
    restoreTree: workspaceTreeService.restore,
    restoreTabs: workspaceTabService.restore
  });

  const navigationPresentation = createWorkbenchNavigationPresentation({
    navigation: navigationService,
    management: managementComposition,
    admin,
    defaultManagement: options.systemManagementSection,
    layout: workbenchLayoutService,
    recoverNotifications: () => workbenchNotificationService.recover()
  });
  const {
    navigationItems,
    settingsItems,
    managementItems,
    selectNavigation,
    conversationMobileFilesOpen,
    closeConversationMobileFiles
  } = navigationPresentation;

  const contextNavigation = createWorkbenchContextNavigation<ManagementSection>({
    navigation: navigationService,
    select: selectNavigation,
    canManage: (id) => managementItems.value.some((item) => item.id === id),
    canConfigure: (id) => settingsItems.value.some((item) => item.id === id),
    browserScope: (mode) =>
      JSON.stringify(
        mode === 'nodes'
          ? [workspaceTarget.value?.nodeId, workspaceTarget.value?.workspaceId]
          : [
              conversationWorkspace.selectedNodeId.value,
              conversationWorkspace.selectedConversationId.value
            ]
      ),
    revealBrowser(mode) {
      if (!mobileViewport.value) return;
      if (mode === 'nodes') openMobileWorkspaceSurface('inspector');
      else conversationMobileFilesOpen.value = true;
    }
  });
  const sections = createSettingsNavigation(contextNavigation.openSettings);
  // A category change supersedes pending target lookups even within the same module.
  watch([view, settingsSection, managementSection, scheduleLocation], sections.invalidate, {
    flush: 'sync'
  });
  function setScheduleLocation(location: typeof scheduleLocation.value): void {
    closeMobileSidebar();
    closeMobileWorkspaceSurface();
    closeConversationMobileFiles();
    scheduleLocation.value = location;
  }

  function openSchedules(
    session: import('../view/automation/automation-navigation.js').AutomationSessionContext
  ): void {
    contextNavigation.enter(() => {
      setScheduleLocation({ section: 'mine', session });
      if (view.value !== 'automations') selectNavigation('automations');
    });
  }

  function selectScheduleSection(
    section: typeof scheduleLocation.value.section,
    ownership?: typeof scheduleLocation.value.ownership
  ): void {
    if (view.value === 'automations')
      setScheduleLocation({ section, ...(ownership && { ownership }) });
  }

  watch(view, (next, previous) => {
    // Route changes, including links that bypass the rail, own foreground Watch recovery.
    if (next === 'nodes') void refreshServerCapabilities(previous === 'management');
    navigationWatchService.transition(previous, next);
  });
  watch(
    view,
    (next) => {
      if (next !== 'automations') scheduleLocation.value = defaultScheduleLocation;
    },
    { flush: 'sync' }
  );
  watch(
    () => admin.value.userId,
    () => {
      scheduleLocation.value = defaultScheduleLocation;
    }
  );

  const composerSkillService = createComposerSkillService({ workspaceTarget, request });
  const composerSkillTargets = composerSkillService;
  const quickPromptService = createQuickPromptService({ request });
  provide(QUICK_PROMPT_WRITES, quickPromptService.writes);
  const quickPromptTargets = quickPromptService;
  const completionPreferences = promptCompletionPreferenceService();
  const completionClient = new PromptCompletionClientService({
    request,
    onConfigurationUnavailable: () => void refreshServerCapabilities(true),
    connectionId: () => workbenchConnectionId.value
  });

  const asideSurfaceVisible = ref(false);
  const asideLayoutFit = shallowRef<AsideLayoutFit>();
  const fileWorkbench: ReturnType<typeof createWorkspaceFileWorkbenchController> =
    createWorkspaceFileWorkbenchController({
      page: () => undefined,
      externalTarget: () => workspaceTarget.value,
      target: () => (filesReady.value ? workspaceTarget.value : undefined),
      fileWriteEnabled: () => fileWriteReady.value,
      prewarmEnabled: () => codeNavigationPrewarmReady.value,
      onPopupBlocked: () =>
        notice(
          translate('generated.workspaceInspector.theBrowserBlockedTheFilePreviewWindow'),
          'error'
        ),
      resolveRepositoryPath: (repositoryPath, worktreePath) =>
        fileTools.git.resolveRepositoryPathForOpen(repositoryPath, worktreePath),
      reveal: (path, current) => fileTools.revealFileTree(path, current),
      comparison: (path) => fileTools.git.comparison(path),
      onOpenFailure: (error, path) => notice(filePreviewErrorMessage(error, path), 'error', error),
      onDownloadFailure: (error, path) => fileTools.reportFailure(error, path),
      onRevealFailure: (error) => notice(message(error), 'error', error),
      access: (target) => fileAccess.forWorkspace(target),
      preview: {
        onWritten: (target) => {
          if (
            workspaceTarget.value?.nodeId === target.nodeId &&
            workspaceTarget.value.workspaceId === target.workspaceId
          )
            fileTools.refreshAfterWrite();
        }
      },
      navigation: {
        http: workspaceToolsHttp,
        onFailure: (error) => fileTools.reportFailure(error, translate('fileEditor.definitions')),
        onFileTarget: (target, pageId) => fileWorkbench.openNavigationTarget(target, pageId)
      },
      lifecycle: {
        ready: () => filesReady.value,
        workspaceKind: () => selectedWorkspace.value?.kind,
        isReloadingForUpdate: () => options.pwaApplication?.isReloadingForUpdate() === true,
        bootstrap: {
          authenticated: () => admin.value.authenticated,
          hasNodes: () => nodes.value.length > 0,
          manifestLoading: () => nodeManifestLoading.value,
          selectWorkspace,
          captureRoute: captureMobileLayerRoute
        }
      }
    });
  const fileTools: ReturnType<typeof createWorkspaceFileToolsController> =
    createWorkspaceFileToolsController({
      target: workspaceTarget,
      http: workspaceToolsHttp,
      workspacePath: () => selectedWorkspace.value?.path,
      workspaceKind: () => selectedWorkspace.value?.kind,
      workbench: fileWorkbench,
      updateBranch: (workspaceId, branch) =>
        updateWorkspaceBranch(workspaceTarget.value?.nodeId ?? '', workspaceId, branch),
      queueUploads: (uploads) => queueWorkspaceUploads(uploads),
      notice,
      errorMessage: message,
      cache: () => workspaceViewCacheService,
      ready: () => filesReady.value,
      visible: () => asideSurfaceVisible.value,
      activeTool: () => {
        const target = workspaceTarget.value;
        const active =
          target === undefined ? undefined : workbenchAsideService.current(target).active;
        return active?.kind === 'tool' ? active.id : undefined;
      },
      searchReady: () => contentSearchReady.value,
      historySupported: () => nodeManifest.value?.git?.supportsHistory === true,
      isGit: () => selectedWorkspace.value?.kind === 'GIT_WORKSPACE',
      workspace: () => selectedWorkspace.value,
      updateWorkspace: updateWorkspaceMetadata
    });
  const { files: workspaceFiles, git: workspaceGit, search: workspaceSearch } = fileTools;
  const openWorkspaceGitChange = fileTools.openGitChange;
  const openWorkspaceHistoryDiff = fileTools.openHistoryDiff;
  const adjacentWorkspaceDiff = workspaceGit.adjacentDiff;
  const reportWorkspaceFileFailure = fileTools.reportFailure;
  const loadWorkspaceDiff = fileTools.loadDiff;
  const downloadWorkspaceFile = fileWorkbench.downloadPath;
  const openWorkspaceFileExternal = fileWorkbench.openExternal;
  const openHtmlExternal = fileWorkbench.openHtmlExternal;
  onBeforeUnmount(() => {
    fileTools.dispose();
    fileWorkbench.dispose();
  });

  const sessionPaneServices: WorkspaceSessionPaneServices = {
    view,
    composerSendHistory,
    cache: workspaceViewCacheService,
    capabilities: workbenchCapabilityService,
    profiles: runnerProfileService,
    skills: composerSkillService,
    prompts: quickPromptService,
    discovery: workspaceSessionDiscovery,
    mobileViewport,
    selectedWorkspace,
    request,
    notice,
    errorMessage: message,
    ensureDraftSupported: (profiles) => ensureDraftRunnerSupported(profiles),
    connectionId: readyWorkbenchConnectionId,
    workspaceRevision: workspaceSelection.currentSelectionRevision,
    completion: {
      client: completionClient,
      // Keep the browser preference independent of deployment policy for both panes.
      enabled: computed(
        () =>
          workbenchCapabilityService.promptCompletionConfigured.value &&
          completionPreferences.enabled.value
      ),
      ready: nodeReady,
      host: workspaceHost,
      attention: () => workspaceFileWorkbench.value?.predictionAttention?.() ?? []
    },
    files: {
      attachments: (target) => fileAccess.forWorkspace(target).attachments,
      openChange: (intent) => fileWorkbench.openTab(intent),
      openFile: (path, line, column, external, quotePane, heading) =>
        openAgentWorkspaceFile(path, line, column, external, undefined, quotePane, heading)
    },
    identity: { replace: replaceSessionForTarget, transfer: transferSessionSubmission },
    events: {
      invalidateWorkspace: fileTools.invalidateWorkspace,
      onNodeConnected: handleNodeConnected
    },
    watchConnection: {
      hostAvailable: () => workspaceContext.hostAvailable.value,
      waitReady: workbenchLiveConnection.waitForReady,
      connected: () => workbenchLiveConnection.connected.value
    }
  };
  const mainPaneController = mainPaneOwner.connect(sessionPaneServices, {
    kind: 'main',
    visible: mainSurfaceVisible,
    refresh: () => refreshSelectedSessionSnapshot(),
    open: openSession,
    openBranchAside: (session) => {
      const workspace = workspaceTarget.value;
      if (
        !workspace ||
        mobileViewport.value ||
        asideLayoutFit.value?.content === false ||
        !workbenchSessionSelectionService.openAsideSession({ ...workspace, sessionId: session.id })
      )
        return;
      return asideLifecycle.completeBranchOpening(session.id);
    },
    markRead: markVisibleSessionRead,
    navigation: () => workbenchSessionSelectionService,
    selection: sessionSelection,
    saveCurrent: saveCurrentWorkspaceView,
    closeMobile: closeMobileWorkspaceSurface,
    createDraft: (title) => createDraftSession(title),
    beginWatch: (id) => navigationWatchService.requestSessionWatch(id),
    replaceSession
  });
  const asideLoading = asidePane.conversation.loadingInitial;
  const sessionAsideSupported = computed(() => nodeManifest.value?.sessionAside?.apiVersion === 1);
  const asideVisible = computed(
    () =>
      asideSurfaceVisible.value &&
      asideTarget.value !== undefined &&
      view.value === 'nodes' &&
      (!mobileViewport.value || mobileWorkspaceSurface.value === 'inspector') &&
      sessionAsideSupported.value
  );
  const visibleSessions = createWorkbenchVisibleSessions({
    workspaceTarget,
    selectedWorkspace,
    workspaceHost: computed(() => workspaceHost.value),
    view,
    mainSurfaceVisible: computed(
      () => mainSurfaceVisible.value && !mainPane.conversation.initialLoadFailed.value
    ),
    draftSessionOpen,
    selectedSessionId,
    mainLoading: mainPane.conversation.loadingInitial,
    asideVisible: computed(
      () => asideVisible.value && !asidePane.conversation.initialLoadFailed.value
    ),
    asideTarget,
    asideLoading,
    markSessionRead: workbenchNotificationService.markSessionRead
  });
  function visibleWorkspaceNotificationTargets() {
    return visibleSessions.targets();
  }
  function markVisibleSessionRead(nodeId: string, workspaceId: string, sessionId: string) {
    return visibleSessions.markRead(nodeId, workspaceId, sessionId);
  }
  const asidePaneController = asidePaneOwner.connect(sessionPaneServices, {
    kind: 'aside',
    target: asideTarget,
    visible: asideVisible,
    refresh: reloadAsideSession,
    open: openAsideTarget,
    markRead: markVisibleSessionRead,
    replaceSession: (target, id) => workbenchSessionSelectionService.replaceAsideSession(target, id)
  });
  const conversationImageService = mainPaneController.images;
  const imagePreviewOwner = shallowRef(conversationImageService);
  for (const images of [mainPaneController.images, asidePaneController.images])
    watch(
      images.previewOpen,
      (open) => {
        if (!open || imagePreviewOwner.value === images) return;
        imagePreviewOwner.value.previewOpen.value = false;
        imagePreviewOwner.value = images;
      },
      { flush: 'sync' }
    );
  const conversationImagePreview = computed({
    get: () => imagePreviewOwner.value.preview.value,
    set: (value) => (imagePreviewOwner.value.preview.value = value)
  });
  const conversationImagePreviewOpen = computed({
    get: () => imagePreviewOwner.value.previewOpen.value,
    set: (value) => (imagePreviewOwner.value.previewOpen.value = value)
  });
  const { retain: retainRunImagePreviews } = conversationImageService;

  const composerConfigurationService = mainPaneController.configuration;
  const { selectedSession } = composerConfigurationService;
  const currentHistorySessionId = computed(() => {
    const session = selectedSession.value;
    return !draftSessionOpen.value &&
      sessionHasNativeIdentity(session) &&
      session.id === selectedSessionId.value &&
      session.workspaceId === workspaceTarget.value?.workspaceId &&
      session.sessionGroup !== 'CHILD' &&
      session.control?.capabilities?.includes('history.read') === true
      ? session.id
      : undefined;
  });
  const currentHistorySupported = computed(
    () => sessionHistorySupported.value && currentHistorySessionId.value !== undefined
  );
  const currentHistorySearchReady = computed(
    () => currentHistorySupported.value && workspaceHost.value?.connected === true
  );
  const currentHistorySearch = createWorkspaceSessionHistorySearchService({
    supported: currentHistorySupported,
    http: workspaceToolsHttp,
    workspace: workspaceTarget,
    sessionId: currentHistorySessionId,
    ready: currentHistorySearchReady
  });
  // Preserve the search data when Aside no longer fits, but do not claim the browser shortcut.
  const currentSessionFindAvailable = computed(
    () =>
      currentHistorySearchReady.value &&
      !workbenchHttpService.networkUnavailable.value &&
      (mobileViewport.value || asideLayoutFit.value?.compact === true)
  );
  onBeforeUnmount(currentHistorySearch.reset);
  watch(workspaceTarget, () => (historySearchScope.value = 'workspace'), { flush: 'sync' });
  function openCurrentSessionFind(): boolean {
    const target = workspaceTarget.value;
    if (target === undefined || !currentSessionFindAvailable.value) return false;
    historySearchScope.value = 'session';
    selectSearchSegment('session-history');
    selectAsideTool({ ...target, id: 'search' });
    void nextTick(fileTools.focusSearch);
    return true;
  }
  function selectHistoryScope(scope: WorkspaceHistorySearchScope): void {
    if (scope === 'workspace' || currentHistorySearchReady.value) historySearchScope.value = scope;
  }

  const {
    runner: newSessionRunner,
    modelId: newSessionModel,
    effort: newSessionEffort,
    access: newSessionAccess,
    apply: applyComposerDefaultConfiguration
  } = composerConfigurationService;

  const runnerInteractionService = mainPaneController.runner;

  const composerReferenceService = mainPaneController.references;

  const mainPanePresentation = mainPaneController.presentation;
  const {
    canUseComposer,
    canDeleteSession,
    sessionActivityClockNow,
    workspaceSessions: unfilteredWorkspaceSessions,
    canLoadMoreWorkspaceSessions: canLoadMoreUnfilteredWorkspaceSessions,
    onlineNodeCount
  } = createWorkbenchPresentationStateService({
    context: workspaceContext,
    workspaceTarget,
    sessions,
    nodes,
    nextCursors: workspaceSessionNextCursors,
    tabId: workspaceTabId,
    pane: mainPanePresentation
  });

  const cleanupSessionsEnabled = true;
  const workspaceGitPolicySupported = true;
  const workspaceSessionSearchEnabled = true;

  const { ensureFresh: ensureComposerSkills } = composerSkillService;
  watch(composerSkillTargets.skills, composerSkillTokenService.reconcile);
  watch(
    composerSkillTokens,
    (tokens) => {
      if (tokens.length > 0) ensureComposerSkills();
    },
    { immediate: true }
  );

  const {
    refreshNodes,
    nodeListConfirmed,
    refreshServerCapabilities,
    refreshNodeManifest,
    invalidateNodeManifest,
    retainNodeManifests
  } = workbenchCapabilityService;
  watch(
    [workspaceTabs, workspaceNodeId],
    ([tabs, selected]) => {
      const retained = new Set([
        ...tabs.map((tab) => tab.nodeId),
        ...(selected === undefined ? [] : [selected])
      ]);
      retainNodeManifests(retained);
      runnerProfileService.retainNodes(retained);
    },
    { flush: 'sync' }
  );

  const activeWorkspaceTabId = computed(() =>
    workspaceNodeId.value === undefined || activeWorkspaceId.value === undefined
      ? undefined
      : workspaceTabId(workspaceNodeId.value, activeWorkspaceId.value)
  );

  const selectedNodeStatus = createSelectedNodeStatus({
    host: workspaceHost,
    manifest: nodeManifest,
    loading: nodeManifestLoading
  });

  const workbenchEntityActions = createWorkbenchEntityService({
    canDeleteSession,
    submissions: submissionOwner,
    workspaceTarget,
    request,
    renewCsrfToken,
    sessionPathId: agentSessionPathId,
    nodeLabel,
    sessionTitle,
    notice,
    errorMessage: message
  });

  const workspaceUploadService = createWorkspaceUploadService({
    storage: unboundAccountStorage,
    workspaceTarget,
    request,
    sendBody: fileStreams.upload,
    onFilesChanged: () => fileTools.invalidate('files'),
    onTaskChanged: workbenchNotificationService.recordUpload
  });

  const {
    tasks: workspaceUploadTasks,
    recoveryInput: workspaceUploadRecoveryInput,
    restore: restoreWorkspaceUploads,
    statusLabel: workspaceUploadStatusLabel,
    queue: queueWorkspaceUploads,
    cancel: cancelWorkspaceUpload,
    retry: retryWorkspaceUpload,
    recover: recoverWorkspaceUpload,
    remove: deleteWorkspaceUpload,
    dispose: disposeWorkspaceUploads
  } = workspaceUploadService;
  const asideSessionLocation = shallowRef<import('./workbench-aside-service.js').AsideSession>();
  async function lookupSession(nodeId: string, sessionId: string) {
    const result = await request<{ session: Session }>(
      `/api/agent-sessions/${agentSessionPathId(sessionId)}?nodeId=${encodeURIComponent(nodeId)}`
    );
    return result.session;
  }
  const protectedOrigin = () => sections.editing || contextNavigation.canReturn.value;
  const targetNavigation = createWorkbenchTargetNavigation({
    sections,
    isRecent: (run) =>
      !protectedOrigin() ||
      workbenchNotificationService.recentRuns.value.some(
        (item) =>
          item.runId === run.runId &&
          item.nodeId === run.nodeId &&
          item.workspaceId === run.workspaceId &&
          item.sessionId === run.sessionId &&
          item.conversationId === run.conversationId
      ),
    validateTarget(target) {
      // Only detours and order drafts need a read before foreground activation.
      if (!protectedOrigin()) return;
      if (target.targetType === 'CONVERSATION')
        return conversationWorkspace
          .locateConversation(target.nodeId, target.conversationId)
          .then(() => true);
      const client = automationClient(request);
      const signal = new AbortController().signal;
      if (target.targetType === 'SCHEDULED_TASK') {
        const scope = { nodeId: target.nodeId, workspaceId: target.workspaceId };
        return target.reference.kind === 'occurrence'
          ? client
              .occurrence({ ...scope, occurrenceId: target.reference.id }, signal)
              .then(() => true)
          : client.detail({ ...scope, id: target.taskId }, signal).then(() => true);
      }
      if (target.workspaceId && target.sessionId)
        return lookupSession(target.nodeId, target.sessionId).then(
          (session) =>
            session.workspaceId === target.workspaceId &&
            (session.id === target.sessionId || session.externalSessionId === target.sessionId)
        );
      return Promise.resolve(nodes.value.some((node) => node.id === target.nodeId));
    },
    dismissDialogs: (current) =>
      typeof document !== 'undefined' && getMarDialogLayer(document)
        ? dismissMarDialogs(document, current)
        : undefined,
    workspaceTarget,
    view,
    sessions,
    selectView: (target) => {
      if (view.value !== target) {
        closeMobileSidebar();
        closeMobileWorkspaceSurface();
        closeConversationMobileFiles();
      }
      navigationService.selectView(target, 'preserve-layout');
    },
    applyWebUpdate,
    reuseWorkspace: (target) => {
      closeMobileSidebar();
      workspaceTabService.collection.touch(workspaceTabId(target.nodeId, target.workspaceId));
    },
    selectWorkspace: (target, restore) => selectWorkspace(target, restore, 'front'),
    syncWorkspaceSessions: (workspaceId, isCurrent) =>
      workspaceSessionDiscovery.synchronize(workspaceId, { reportFailure: isCurrent }),
    chatRevision: () => conversationSelection.revision(),
    openConversationTarget: (nodeId, id) =>
      conversationSelection.openTarget(nodeId, id, undefined, 'front'),
    openLinkedSchedule: (link) => {
      contextNavigation.clear();
      setScheduleLocation({
        section: link.reference.kind === 'occurrence' ? 'history' : 'mine',
        link
      });
      if (view.value !== 'automations') selectNavigation('automations');
    },
    selection: () => workbenchSessionSelectionService,
    onAsideRevealed: (target) => {
      asideSessionLocation.value = { ...target };
    },
    notice
  });
  const { openRecentRun, openSessionGroupTarget, openNavigatedSession } = targetNavigation;

  const openSessionFromList = (sessionId: string) =>
    workbenchSessionSelectionService.selectSession(sessionId);

  const {
    workspaceViewCache,
    discardWorkspaceViewCache,
    discardNodeViewCaches,
    saveCurrentWorkspaceView: saveMainWorkspaceView,
    restoreWorkspaceView,
    restoreWorkspaceDraft
  } = workspaceCache.connect({
    paging: workspaceSessionPaging,
    sessions,
    sessionList: workspaceSessionDiscovery,
    captureDetail: mainPaneController.captureDetail,
    queue: workspaceQueue,
    runner: newSessionRunner,
    modelId: newSessionModel,
    effort: newSessionEffort,
    access: newSessionAccess,
    workspaceTarget,
    selectedSessionId,
    fileWorkbench,
    files: {
      snapshot: () => workspaceFiles.tree.snapshot(),
      restore: fileTools.restoreFiles
    },
    git: {
      snapshot: () => workspaceGit.snapshot(),
      restore: fileTools.restoreGit
    },
    search: { snapshot: fileTools.searchSnapshot, restore: fileTools.restoreSearch },
    restoreDraftConfiguration: applyComposerDefaultConfiguration,
    persistDraft: persistSessionDraft,
    flushConversation: conversationProjectionService.flushPendingTextDeltas,
    maximumDetails: WORKSPACE_SESSION_DETAIL_CACHE_LIMIT,
    otherVisibleSessionId: () =>
      view.value === 'nodes' &&
      (!mobileViewport.value || mobileWorkspaceSurface.value === 'inspector')
        ? asideTarget.value?.sessionId
        : undefined
  });
  function saveCurrentWorkspaceView(): void {
    saveAsideContext();
    saveMainWorkspaceView();
  }

  let reactivateConnectedWorkspace = (_nodeId: string): boolean => false;

  function refreshCurrentVisibleTool(nodeId: string, workspaceId: string): void {
    if (
      view.value !== 'nodes' ||
      workspaceNodeId.value !== nodeId ||
      activeWorkspaceId.value !== workspaceId
    )
      return;
    const active = workbenchAsideService.current({ nodeId, workspaceId }).active;
    if (!asideSurfaceVisible.value || active?.kind !== 'tool') return;
    if (active.id === 'changes' || active.id === 'files') fileTools.refreshVisible(active.id);
  }

  const navigationWatchService = createWorkbenchNavigationWatchService({
    coordinator: () => watchCoordinator.current,
    currentView: () => view.value,
    workspaceTarget: () => workspaceTarget.value,
    selectedSessionId: () => selectedSessionId.value,
    selectedConversationId: () => conversationWorkspace.selectedConversationId.value
  });

  const conversationSelection = createConversationSelectionService({
    onSelect: (node, id, snapshot, placement) => {
      if (!snapshot || !strip.draft.value) strip.rememberChat(node, id, placement);
    },
    onUnavailable: (node, id) => strip.forget(node, id),
    workspace: conversationWorkspace,
    markRead: (nodeId, conversationId) => {
      const target = visibleConversationTarget();
      if (
        view.value === 'conversations' &&
        target?.nodeId === nodeId &&
        target.conversationId === conversationId
      )
        workbenchNotificationService.markConversationRead(nodeId, conversationId);
    },
    coordinator: () => watchCoordinator.current
  });
  const selectConversation: typeof conversationSelection.select = (target, snapshot, placement) => {
    navigationService.selectView('conversations', 'preserve-layout');
    closeMobileSidebar();
    closeMobileWorkspaceSurface();
    closeConversationMobileFiles();
    return conversationSelection.select(target, snapshot, placement);
  };
  const clearConversation = conversationSelection.clear;

  async function restoreConversationRoute(generation: number): Promise<void> {
    const target = conversationRoute;
    const selectionRevision = conversationSelection.revision();
    try {
      const shouldRestore = () =>
        generation === authenticationRestoreGeneration &&
        restoringConversationRoute.value &&
        view.value === 'conversations' &&
        conversationSelection.revision() === selectionRevision &&
        conversationWorkspace.selectedConversationId.value === undefined;
      if (target === undefined || !shouldRestore()) return;
      await conversationSelection.restoreTarget(target, syncWorkbenchRoute);
    } finally {
      if (generation === authenticationRestoreGeneration) restoringConversationRoute.value = false;
    }
  }

  const adminAuthService = createAdminAuthService({
    presentation: {
      translate,
      currentLocale,
      setLocale: (locale) => localePreferenceService().setLocale(locale)
    },
    admin,
    loaded: adminLoaded,
    sessions: adminSessions,
    password: newPassword,
    passwordError: passwordValidationError,
    csrfToken,
    loading,
    request,
    renewCsrfToken,
    onAuthenticated: handleAuthenticated,
    onAccountChanged: bindAccountStorage,
    invalidateRequests: () => {
      clearMessages();
      workbenchHttpService.invalidateAuthentication();
    },
    onSignedOut: handleSignedOut,
    notice,
    errorMessage: message
  });

  const {
    authenticationUnknown,
    restoring: authenticationRestoring,
    returnToLogin,
    refresh: refreshAdmin,
    refreshSessions: refreshAdminSessions
  } = adminAuthService;

  const runnerUsageService = createRunnerUsageService({
    request,
    error: (value, cause) => showMessage(value, 'error', cause),
    errorMessage: message
  });

  const {
    nodeDetails,
    detailsOpen: nodeDetailsDialogOpen,
    loading: runnerUsageLoading,
    details: runnerUsageDetails,
    usageOpen: runnerUsageDialogOpen,
    openNode: showNodeDetails,
    disabledReason: runnerUsageDisabledReason,
    show: showRunnerUsage,
    clearNode: clearNodeDetails
  } = runnerUsageService;

  const workspaceRegistrationNodeId = ref<string>();
  const workspaceRegistrationNode = computed(() =>
    nodes.value.find((node) => node.id === workspaceRegistrationNodeId.value)
  );
  const workspaceRegistrationReady = computed(
    () =>
      workspaceRegistrationNode.value?.connected === true &&
      workspaceRegistrationNode.value.disabled !== true
  );

  const workspaceRegistrationService = createWorkspaceRegistrationService<RegistrationContext>({
    ...(options.submitWorkspaceRegistration === undefined
      ? {}
      : {
          submit: (input: WorkspaceRegistrationInput, context: RegistrationContext | undefined) =>
            options.submitWorkspaceRegistration!(request, input, context)
        }),
    targetNodeId: workspaceRegistrationNodeId,
    request,
    onRegistered: async (nodeId, workspaceId) => {
      closeWorkspaceRegistration();
      await selectWorkspace({ nodeId, workspaceId });
    },
    notice,
    error: (value, cause) => showMessage(value, 'error', cause),
    errorMessage: message
  });

  const {
    path: selectedWorkspaceDirectoryPath,
    preserveGitConfig: workspacePreserveGitConfig,
    pendingDirectoryName: pendingWorkspaceDirectoryName,
    directory: workspaceDirectory,
    loadingDirectory: loadingWorkspaceDirectory,
    selectedPathValid: selectedWorkspaceDirectorySelectable,
    reset: resetWorkspaceRegistration,
    load: loadWorkspaceDirectories,
    select: selectWorkspaceDirectory,
    selectPendingDirectory: selectPendingWorkspaceDirectory,
    discardPendingDirectory: discardPendingWorkspaceDirectory,
    register: registerWorkspace
  } = workspaceRegistrationService;

  const {
    currentGroup: workspaceSessionGroup,
    refreshing: refreshingWorkspaceSessions,
    searchQuery: workspaceSessionSearchQuery,
    searching: searchingWorkspaceSessions,
    searchReady: workspaceSessionSearchReady,
    preserveRunning: preserveRunningSession,
    merge: mergeSessions,
    applySnapshot: applyWorkspaceSessionSnapshot,
    search: searchWorkspaceSessions,
    synchronize: syncWorkspaceSessions,
    refresh: refreshWorkspaceSessions
  } = workspaceSessionDiscovery;
  const {
    visible: visibleWorkspaceSessions,
    canLoadMore: canLoadMoreWorkspaceSessions,
    loadingMore: loadingMoreVisibleWorkspaceSessions,
    restoringRange,
    loadMoreError: loadMoreWorkspaceSessionsError,
    loadMore: loadMoreVisibleWorkspaceSessions
  } = workspaceSessionDiscovery.createVisibleList({
    unfiltered: unfilteredWorkspaceSessions,
    canLoadMore: canLoadMoreUnfilteredWorkspaceSessions
  });
  const automationIndicators = createAutomationSessionIndicators({
    scope: () =>
      view.value === 'nodes' && nodeManifest.value?.automationExecution?.apiVersion === 1
        ? workspaceTarget.value
        : undefined,
    sessionIds: () => visibleWorkspaceSessions.value.map((session) => session.externalSessionId),
    invalidation: () => scheduleInvalidation.value,
    read: automationClient(request).sessionIndicators
  });

  let authenticationRestoreGeneration = 0;

  async function restoreAuthenticatedWorkspace(generation: number): Promise<void> {
    await refreshNodes();
    if (generation === authenticationRestoreGeneration) await restoreWorkspaceStartup();
  }

  async function restoreWorkspaceStartup(): Promise<void> {
    if (workspaceStartupStatus.value === 'ready') return;
    if (!nodeListConfirmed.value) {
      workspaceStartupStatus.value = 'failed';
      return;
    }
    if (view.value !== 'nodes') return;
    // Selection commits the Workspace target before awaiting session lookup or history.
    const restoring = restoreWorkbenchRoute();
    workspaceStartupStatus.value = 'ready';
    await restoring;
  }

  function retryWorkspaceStartup(): void {
    if (workspaceStartupStatus.value !== 'failed') return;
    workspaceStartupStatus.value = 'loading';
    const generation = authenticationRestoreGeneration;
    void refreshNodes()
      .then(() => {
        if (generation === authenticationRestoreGeneration) return restoreWorkspaceStartup();
      })
      .catch((error: unknown) => {
        if (generation === authenticationRestoreGeneration) notice(message(error), 'error', error);
      });
  }

  async function handleAuthenticated(): Promise<void> {
    const target = authenticatedMiniAppTarget(new URL(location.href));
    if (target) {
      location.replace(target);
      return;
    }
    const generation = ++authenticationRestoreGeneration;
    startWebVersionUpdateCheck();
    void refreshServerCapabilities();
    // The Work inventory and conversation route have independent readiness requirements.
    const workspaceRestore = restoreAuthenticatedWorkspace(generation);
    connectWorkbenchLive();
    await Promise.all([
      startWorkbenchNotifications(),
      workspaceRestore,
      restoreConversationRoute(generation)
    ]);
    if (generation !== authenticationRestoreGeneration) return;
    const openedSystemNotification =
      await workbenchNotificationService.openPendingSystemNotification();
    if (generation !== authenticationRestoreGeneration) return;
    if (!openedSystemNotification && view.value === 'nodes')
      void workbenchNotificationService.markVisibleRead();
  }

  function handleSignedOut(): void {
    sections.invalidate();
    contextNavigation.clear();
    // Disconnect persistent snapshots before clearing reactive Workspace state.
    composerSendHistory.clearAccount();
    workbenchLayoutService.bindStorage({
      local: unboundAccountStorage,
      session: unboundAccountStorage
    });
    workbenchRouteService.bindStorage(unboundAccountStorage);
    composerAttachmentService.clearAll();
    submissionOwner.clear();
    runnerInteractionService.reset();
    composerReferenceService.cancelSearch();
    composerReferenceService.close();
    closeQuickOpen();
    workspaceUploadService.clear();
    workspaceUploadService.bindStorage(unboundAccountStorage);
    drafts.clear();
    drafts.bindStorage(unboundAccountStorage);
    accountStorage.value = unboundAccountStorage;
    storageUserId = undefined;
    workbenchAsideService.clear();
    browser.clearDestination();
    clearMessages();
    authenticationRestoreGeneration += 1;
    workspaceStartupStatus.value = 'loading';
    void workbenchNotificationService.systemNotifications.invalidatePush();
    disposeWorkbenchNotifications();
    workbenchNotificationService.notifications.value = [];
    workbenchNotificationService.bindStorage(unboundAccountStorage);
    webUpdates.stop();
    watchCoordinator.current?.dispose();
    clearConversation();
    conversationWorkspace.clear();
    restoringConversationRoute.value = false;
    asidePane.clearSelection();
    directTransport.reset();
    nodeConnections.reset();
    closeWorkbenchLive();
    workbenchCapabilityService.resetResources();
    workbenchWorkspaceSelectionService.clear();
    workspaceTreeService.clear();
    workspaceTabService.restore([]);
    strip.draft.value = false;
    terminalDocks.clear();
    quickPromptService.dispose();
    composerSkillService.clear();
    closeWorkspaceRegistration();
    clearNodeDetails();
    retainNodeManifests(new Set());
    runnerProfileService.retainNodes(new Set());
    workspaceGit.clear();
    workspaceViewCacheService.clear();
  }

  function bindAccountStorage(userId: number): void {
    if (storageUserId === userId) return;
    sections.invalidate();
    contextNavigation.clear();
    const local = createAccountStorage(localStorage, userId);
    const session = createAccountStorage(sessionStorage, userId);
    // Remove only retired Notes state for the authenticated account.
    try {
      local.removeItem('mar.workbench.notes.size.v1');
      localStorage.removeItem('mar.workbench.notes.selection.' + userId);
      sessionStorage.removeItem('mar.workbench.notes.drafts.v1.' + userId);
    } catch {
      /* Browser storage can be disabled. */
    }
    storageUserId = userId;
    accountStorage.value = local;
    composerSendHistory.bindStorage(local);
    drafts.bindStorage(session);
    conversationWorkspace.composerDraft.bindStorage(session);
    workbenchLayoutService.bindStorage({ local, session });
    workbenchRouteService.bindStorage(local);
    // An initial Settings or Management route can hide the restored Work mode.
    strip.directory.value = workbenchRouteService.workMode();
    workspaceUploadService.bindStorage(session);
    workbenchNotificationService.bindStorage(local, local.physicalKey);
    restoreWorkbenchState();

    restoringConversationRoute.value =
      conversationRoute !== undefined && view.value === 'conversations';
    restoreWorkspaceUploads();
  }

  function persistWorkbenchState(): void {
    workbenchLayoutService.persist();
  }

  function restoreWorkbenchState(): void {
    workbenchLayoutService.restore();
  }

  const {
    loading: workspaceTreeLoading,
    updateWorkspaceBranch,
    updateWorkspaceMetadata: updateWorkspaceMetadataCache,
    rememberWorkspace,
    closeWorkspaceTab,
    closeUnpinnedWorkspaceTabs,
    activateWorkspaceTab,
    activateMostRecentTab,
    openWorkspaceTab,
    orderedWorkspaces,
    toggleNodeExpansion,
    refreshNodeWorkspaces,
    refreshingTree,
    refreshWorkspaceTree,
    openWorkspaceFromTree,
    startWorkspaceDrag,
    reorderWorkspace,
    moveWorkspaceToGroup,
    moveWorkspaceGroup,
    renameWorkspace,
    cleanupWorkspaceSessions,
    removeWorkspace
  } = createWorkbenchWorkspaceTreeController({
    nodes,
    nodeListConfirmed,
    workspaces,
    replaceWorkspaces: workbenchCapabilityService.replaceWorkspaces,
    sessions,
    removeWorkspaceSessions: sessionProjection.removeWorkspace,
    workspaceTarget,
    selectedSessionId,
    activeTabId: activeWorkspaceTabId,
    allowTabFallback: () => view.value === 'nodes',
    activateChat: (tab) => void strip.activate(tab),
    showWorkbench: () => {
      navigationService.selectView('nodes', 'preserve-layout');
    },
    notice,
    workspacesByNode,
    isNetworkUnavailable: () => workbenchHttpService.networkUnavailable.value,
    tabs: workspaceTabService,
    tree: workspaceTreeService,
    releaseTerminalDock: (tabId) => void terminalDocks.get(tabId)?.release(),
    deleteTerminalDock: (tabId) => terminalDocks.delete(tabId),
    request,
    saveCurrent: saveCurrentWorkspaceView,
    discardCache: (nodeId, workspaceId) => {
      discardWorkspaceViewCache(nodeId, workspaceId);
      drafts.releaseWorkspace(nodeId, workspaceId);
      workbenchAsideService.removeWorkspace({ nodeId, workspaceId });
    },
    releaseRemovedWorkspaceDrafts: (nodeId, workspaceId) => {
      drafts.releaseWorkspace(nodeId, workspaceId, { invalidateSubmissions: true });
    },
    activateWorkspace: selectWorkspace,
    workspaceTabSession: workbenchNotificationService.workspaceTabSession,
    hasAsideSession: (target, sessionId) =>
      workbenchSessionSelectionService.hasAsideSession(target, sessionId),
    openWorkspaceTabSession: (sessionId) => openNavigatedSession(sessionId),
    clearWorkspace: () => workbenchWorkspaceSelectionService.clear(),
    currentSelectionRevision: () => workbenchWorkspaceSelectionService.currentSelectionRevision(),
    cleanupSessionsEnabled: () => cleanupSessionsEnabled,
    // Cleanup has its own receipt; a later read must not report the write as failed.
    refreshWorkspaceSessions: (id) => syncWorkspaceSessions(id, { reportFailure: () => false }),
    refreshNodes,
    closeMobileSidebar,
    closeMobileWorkspaceSurface,
    errorMessage: message,
    tabLabel: workspaceTabLabel
  });
  function updateWorkspaceMetadata(nodeId: string, value: Workspace): void {
    const previous = (
      nodeId === workspaceNodeId.value ? workspaces.value : (workspacesByNode.value[nodeId] ?? [])
    ).find((workspace) => workspace.id === value.id);
    updateWorkspaceMetadataCache(nodeId, value);
    if (
      nodeId === workspaceNodeId.value &&
      value.id === activeWorkspaceId.value &&
      previous?.kind !== value.kind
    )
      void watchCoordinator.current?.restartWorkspace(value.id);
  }

  function showWorkSurface(surface: 'nodes' | 'conversations'): void {
    const changed = view.value !== surface;
    navigationService.selectView(surface, 'preserve-layout');
    if (changed) void workbenchNotificationService.recover().catch(() => undefined);
    closeMobileSidebar();
    closeMobileWorkspaceSurface();
    closeConversationMobileFiles();
  }

  const strip = createWorkbenchTabs({
    view,
    collection: workspaceTabService.collection,
    chatRevision: conversationSelection.revision,
    selectChat: (nodeId, id, placement) =>
      conversationSelection.openTarget(nodeId, id, undefined, placement),
    workspaceId: activeWorkspaceTabId,
    chats: conversationWorkspace,
    openWorkspace: openWorkspaceTab,
    closeWorkspace: closeWorkspaceTab,
    closeWorkspaces: closeUnpinnedWorkspaceTabs,
    activateMostRecentTab,
    clearChat: clearConversation,
    show: showWorkSurface
  });
  const {
    closeQuickOpen,
    showQuickOpen,
    quickOpenVisible,
    workspaceShortcuts,
    openAgentWorkspaceFile,
    openQuickWorkspaceFile,
    runnerBrandIcon,
    sessionActivityTitle,
    sessionRelativeActivity,
    workspaceTabNodeLabel
  } = createWorkbenchPageInteractionService({
    selectedSessionId,
    view,
    canQuickOpen: () =>
      adminLoaded.value &&
      admin.value.authenticated &&
      !adminAuthService.view.locked &&
      !adminAuthService.view.signingOut &&
      !standaloneFileMode.value,
    workspaceStartupReady: computed(() => workspaceStartupStatus.value === 'ready'),
    nodes,
    workspaceTabs: strip.tabs,
    activeWorkspaceTabId: strip.activeId,
    activateWorkspaceTab: strip.activate,
    closeWorkspaceTab: strip.close,
    closeUnpinnedWorkspaceTabs: strip.closeAll,
    workspaceTarget,
    selectedWorkspace,
    nodeReady,
    openNewSessionComposer: () => openNewSessionComposerShortcut(),
    filesReady,
    contentSearchReady,
    sessionHistorySearchReady,
    openCurrentSessionFind,
    terminalReady,
    workspaceFileWorkbench,
    fileWorkbench,
    openWorkspaceFileExternal,
    showAsideTool: (tool, searchSegment) => {
      const target = workspaceTarget.value;
      if (target === undefined) return;
      if (tool === 'search' && searchSegment !== undefined) {
        if (searchSegment === 'session-history') historySearchScope.value = 'workspace';
        selectSearchSegment(searchSegment);
      }
      const active = workbenchAsideService.current(target).active;
      const refreshChanges =
        tool === 'changes' &&
        asideSurfaceVisible.value &&
        active?.kind === 'tool' &&
        active.id === 'changes';
      selectAsideTool({ ...target, id: tool });
      // Entering Changes loads via the surface lifecycle; reselecting needs an explicit refresh.
      if (refreshChanges) void fileTools.git.loadChanges(true);
      void nextTick(() => {
        if (tool === 'search') fileTools.focusSearch();
      });
    },
    openAttachmentImage: conversationImageService.openFileAttachment,
    openHtml: openHtmlAside,
    openHtmlExternal,
    toggleTerminal: () => toggleAsideTerminal(),
    sessionActivityClockNow,
    notice,
    formatSessionTime
  });

  // Quick Open owns the navigation intent; existing tab and pane owners perform selection.
  async function openQuickTarget(
    entry: QuickOpenCandidate,
    external = false
  ): Promise<boolean | void> {
    if (entry.kind === 'CONVERSATION') {
      strip.directory.value = 'conversations';
      await strip.activate(chatTab(entry.nodeId, entry.id), 'front');
      return;
    }
    if (entry.kind === 'FILE' && external) {
      openQuickWorkspaceFile(entry.path, entry.line, entry.column, true);
      return;
    }
    strip.directory.value = 'nodes';
    if (entry.kind === 'WORKSPACE') {
      return openQuickWorkspace(entry.nodeId, entry.workspaceId);
    }
    showWorkSurface('nodes');
    if (activeWorkspaceTabId.value)
      workspaceTabService.collection.touch(activeWorkspaceTabId.value);
    if (entry.kind === 'SESSION') await openSessionFromList(entry.sessionId);
    else openQuickWorkspaceFile(entry.path, entry.line, entry.column);
  }

  async function openQuickWorkspace(nodeId: string, workspaceId: string): Promise<boolean> {
    const existing = workspaceTabs.value.find(
      (tab) => tab.nodeId === nodeId && tab.workspaceId === workspaceId
    );
    if (existing !== undefined) return activateWorkspaceTab(existing, 'front');
    return selectWorkspace({ nodeId, workspaceId }, true, 'front');
  }

  const composerController = mainPaneController.composer;

  const {
    loadProfiles: loadRunnerProfiles,
    applyDefaults: applyRunnerDefaults,
    normalize: normalizeNewSessionOptions
  } = composerController;

  const collaborationEnabled = computed(
    () => sessionAsideSupported.value && nodeManifest.value?.sessionCollaboration === true
  );
  const collaborationAnchor = ref<string>();
  const collaborationBoardSessionId = ref<string>();
  function setCollaborationAnchor(sessionId: string | undefined): void {
    collaborationAnchor.value = sessionId;
    collaborationBoardSessionId.value = undefined;
  }
  const sessionNavigation = createSessionNavigationProjection((workspace, missing) => {
    workbenchSessionSelectionService.removeMissingAside(workspace, missing);
  });
  const navigationQuery = computed(() => {
    const target = workspaceTarget.value;
    if (target === undefined) return undefined;
    const aside = workbenchAsideService.current(target);
    const visibleAnchors: string[] = [];
    if (
      (!mobileViewport.value || mobileWorkspaceSurface.value === 'conversation') &&
      !draftSessionOpen.value &&
      selectedSessionId.value !== undefined
    )
      visibleAnchors.push(selectedSessionId.value);
    if (
      (!mobileViewport.value || mobileWorkspaceSurface.value === 'inspector') &&
      aside.active?.kind === 'session'
    )
      visibleAnchors.push(aside.active.sessionId);
    return sessionNavigationQuery({
      enabled: sessionAsideSupported.value,
      asideSessionIds: aside.sessions,
      visibleAnchors,
      collaborationAnchor: collaborationAnchor.value,
      collaborationEnabled: collaborationEnabled.value,
      boardSessionId: collaborationBoardSessionId.value
    });
  });

  const workspaceWatchProjection = createWorkspaceWatchProjection({
    workspaceTarget,
    navigation: { query: () => navigationQuery.value, accept: sessionNavigation.accept },
    files: fileTools,
    updateBranch: updateWorkspaceBranch,
    sessions: {
      current: sessions,
      selectedId: selectedSessionId,
      applySnapshot: applyWorkspaceSessionSnapshot,
      reconcile: mainPaneController.watch.reconcileWorkspaceSnapshot
    }
  });
  const workspaceWatchService = createWorkspaceWatchService({
    // Only a visible initial lease may request delayed path metadata, never Ctags.
    prepareFiles: () =>
      filesReady.value && typeof document !== 'undefined' && document.visibilityState === 'visible',
    sessionGroup: () => workspaceSessionGroup.value,
    sessionNavigation: () => navigationQuery.value,
    workspaceTarget,
    workspaces,
    heartbeatMs: WORKSPACE_WATCH_HEARTBEAT_MS,
    enabled: () => workspaceContext.hostAvailable.value && document.visibilityState !== 'hidden',
    workbenchConnectionId: readyWorkbenchConnectionId,
    request,
    onSnapshot: workspaceWatchProjection.accept
  });

  watch(
    [workspaceTarget, workspaceSessionGroup] as const,
    ([target, group], [previousTarget, previousGroup]) => {
      if (
        target !== undefined &&
        target.nodeId === previousTarget?.nodeId &&
        target.workspaceId === previousTarget?.workspaceId &&
        group !== previousGroup
      )
        void watchCoordinator.current?.startWorkspace(target.workspaceId);
    }
  );

  function selectWorkspace(
    target: WorkspaceTarget,
    restoreSession?: WorkspaceSessionRestoration,
    placement?: TabPlacement
  ): Promise<boolean> {
    return workbenchWorkspaceSelectionService.select(target, restoreSession, placement);
  }

  const workbenchWorkspaceSelectionService = workspaceSelection.connect({
    selectedSessionId,
    setSelectedSessionId: sessionSelection.setSession,
    workspaces,
    replaceWorkspaces: workbenchCapabilityService.replaceWorkspaces,
    sessions,
    replaceSessions: workspaceSessionDiscovery.replaceSessions,
    setDraftOpen: sessionSelection.setDraftOpen,
    profilesLoading: runnerProfilesLoading,
    isCacheActive: workspaceViewCacheService.isActive,
    hasCache: workspaceViewCacheService.has,
    nodeListConfirmed,
    host: (nodeId) => nodes.value.find((node) => node.id === nodeId),
    isNetworkUnavailable: () => workbenchHttpService.networkUnavailable.value,
    cachedWorkspaces: workspaceTreeService.workspacesForNode,
    cacheWorkspaces: workspaceTreeService.cacheWorkspaces,
    rememberTarget: (target, placement) =>
      workspaceTabService.rememberTarget(
        target,
        nodes.value.find((node) => node.id === target.nodeId),
        placement
      ),
    invalidateWorkspace: (target) => {
      const tab = workspaceTabs.value.find(
        (candidate) =>
          candidate.nodeId === target.nodeId && candidate.workspaceId === target.workspaceId
      );
      if (
        workspaceTarget.value?.nodeId === target.nodeId &&
        workspaceTarget.value.workspaceId === target.workspaceId
      ) {
        workspaceViewCacheService.deactivate();
        watchCoordinator.current?.stopWorkspace();
        watchCoordinator.current?.stopSession();
      }
      discardWorkspaceViewCache(target.nodeId, target.workspaceId);
      drafts.releaseWorkspace(target.nodeId, target.workspaceId, { invalidateSubmissions: true });
      workbenchAsideService.removeWorkspace(target);
      if (tab !== undefined) closeWorkspaceTab(tab, true);
      else if (
        workspaceTarget.value?.nodeId === target.nodeId &&
        workspaceTarget.value.workspaceId === target.workspaceId
      )
        workbenchWorkspaceSelectionService.clear();
    },
    deactivateCache: workspaceViewCacheService.deactivate,
    clearContent: mainPane.clearSelection,
    showWorkbench: () => {
      navigationService.selectView('nodes', 'preserve-layout');
    },
    closeSidebar: closeMobileSidebar,
    restoreProfiles: runnerProfileService.restore,
    selectManifestNode: workbenchCapabilityService.selectNode,
    refreshManifest: (nodeId) => refreshNodeManifest(nodeId, true),
    refreshTransport: (nodeId) => void directTransport.refresh(nodeId, true),
    request,
    notice,
    errorMessage: message,
    stopWatch: () => {
      watchCoordinator.current?.stopWorkspace();
      watchCoordinator.current?.stopSession();
    },
    startWatch: (workspaceId: string) =>
      watchCoordinator.current?.startWorkspace(workspaceId) ?? Promise.resolve(),
    saveCurrent: saveCurrentWorkspaceView,
    activateCache: workspaceViewCacheService.activate,
    restoreWorkspaceView,
    refreshVisibleTool: (nodeId, workspaceId) => {
      void nextTick(() => {
        refreshCurrentVisibleTool(nodeId, workspaceId);
      });
    },
    initializePaging: workspaceSessionPaging.initialize,
    tabId: workspaceTabId,
    rememberWorkspace,
    refreshTabLabel: (node, workspace) =>
      workspaceTabService.updateLabel(node, workspace.id, workspaceTabLabel(workspace)),
    viewCache: workspaceViewCache,
    resetQueue: queueProjection.reset,
    openSession,
    openDraft: () => showDraftSessionComposer(),
    restoreDraft: (cache) => {
      restoreWorkspaceDraft(cache);
    },
    hasProfiles: runnerProfileService.has,
    loadProfiles: loadRunnerProfiles,
    takeRestoredSelection: workspaceTabService.takeRestoredSelection,
    restoreSession: (workspaceId, sessionId, openOptions) =>
      workbenchRouteService.restoreSession(workspaceId, sessionId, openOptions)
  });

  reactivateConnectedWorkspace = (nodeId) => {
    const target = workspaceTarget.value;
    if (target?.nodeId !== nodeId) return false;
    void selectWorkspace(target);
    return true;
  };

  const { standaloneFileMode, standaloneFileLoading, standaloneFileError } =
    fileWorkbench.standalone!;

  const workbenchSessionSelectionService = sessionSelection.connect({
    secondaryPane: {
      target: asideTarget,
      reloadChecked: () => asidePaneController.secondary!.reloadChecked(),
      completeOpening: (message) => asidePaneController.secondary!.completeOpening(message)
    },
    pane: mainPaneController.opening!,
    aside: workbenchAsideService,
    canOpenAside: () => sessionAsideSupported.value,
    canRevealAside: () => mobileViewport.value || asideLayoutFit.value?.content !== false,
    saveAside: () => saveAsideContext(),
    sessions,
    revealMobileAside: () => {
      if (mobileViewport.value) openMobileWorkspaceSurface('inspector');
    },
    workspaceTabId,
    ensureSessionVisible: workspaceSessionPaging.ensureVisible,
    markSessionRead: markVisibleSessionRead,
    saveCurrent: saveCurrentWorkspaceView,
    selectWorkspace
  });

  const workbenchRouteService = createWorkbenchRouteService({
    storage: unboundAccountStorage,
    nodes,
    sessions,
    workspaceTarget,
    selectedSessionId,
    draftInput: mainPane.draft.input,
    selectedConversationNodeId: conversationWorkspace.selectedNodeId,
    selectedConversationId: conversationWorkspace.selectedConversationId,
    view,
    managementSection,
    settingsSection,
    activateWorkspace: (target) => selectWorkspace(target, false),
    openSession,
    lookupSession,
    openDraft: () => showDraftSessionComposer(),
    notice: (error) => notice(message(error), 'error', error),
    currentSelectionRevision: () =>
      currentDetailRequest() +
      workbenchWorkspaceSelectionService.currentSelectionRevision() +
      mainDraftAttachmentRevision,
    rememberSession: workspaceTabService.rememberSession
  });

  const {
    restore: restoreWorkbenchRoute,
    sync: syncWorkbenchRoute,
    conversationRoute
  } = workbenchRouteService;
  watch([view, nodeListConfirmed], ([currentView, confirmed], [previousView]) => {
    if (
      currentView !== 'nodes' ||
      !confirmed ||
      (previousView === 'nodes' && workspaceStartupStatus.value !== 'failed')
    )
      return;
    const generation = authenticationRestoreGeneration;
    void restoreWorkspaceStartup().catch((error: unknown) => {
      if (generation === authenticationRestoreGeneration) notice(message(error), 'error', error);
    });
  });
  const mobileMenuHistory = createMobileMenuHistoryService({
    isOpen: () =>
      mobileViewport.value &&
      (mobileSidebarOpen.value ||
        conversationMobileFilesOpen.value ||
        mobileWorkspaceSurface.value !== 'conversation'),
    close: () => {
      closeMobileSidebar();
      closeConversationMobileFiles();
      closeMobileWorkspaceSurface();
    },
    syncRoute: syncWorkbenchRoute
  });
  const restoringConversationRoute = ref(conversationRoute !== undefined);

  const { renameSession, setSessionPinned, movePinnedSession, movePinnedSessionTo, deleteSession } =
    createWorkbenchEntityController({
      actions: workbenchEntityActions,
      replaceNode: workbenchCapabilityService.replaceNode,
      removeNode: workbenchCapabilityService.removeNode,
      sessions,
      removeSessionId: sessionProjection.removeId,
      clearSessions: () => sessionProjection.replaceAll([]),
      clearActiveSelection: mainPane.clearSelection,
      clearRuns: mainPane.clearRuns,
      workspaceTarget,
      selectedSessionId,
      setSelectedSessionId: sessionSelection.setSession,
      workspaces,
      replaceWorkspaces: workbenchCapabilityService.replaceWorkspaces,
      clearWorkspace: () => workbenchWorkspaceSelectionService.clear(),
      caches: workspaceViewCacheService,
      tabs: workspaceTabService,
      tree: workspaceTreeService,
      replaceSession,
      refreshSessions: refreshWorkspaceSessions,
      releaseSessionDraft: drafts.releaseSession,
      discardNodeCaches: (nodeId) => {
        discardNodeViewCaches(nodeId);
        drafts.releaseNode(nodeId, { invalidateSubmissions: true });
        workbenchAsideService.removeNode(nodeId);
      },
      openDraft: () => showDraftSessionComposer(),
      replaceUrl: syncWorkbenchRoute,
      clearNodeDetails
    });

  const openNodeRegistrationOnEntry = ref(false);
  watch(
    [view, managementSection],
    ([nextView, section]) => {
      if (nextView !== 'management' || section !== options.nodeManagementSection) {
        openNodeRegistrationOnEntry.value = false;
      }
    },
    { flush: 'sync' }
  );

  function openNodeRegistration(): void {
    navigationService.selectView('management', 'preserve-layout');
    selectManagementSection(options.nodeManagementSection);
  }

  function openNodeRegistrationFromTree(): void {
    if (admin.value.managementWritable !== true) return;
    openNodeRegistration();
    openNodeRegistrationOnEntry.value = true;
  }

  function closeWorkspaceRegistration(): void {
    workspaceRegistrationNodeId.value = undefined;
    resetWorkspaceRegistration();
  }

  async function addWorkspaceForNode(nodeId: string): Promise<void> {
    closeMobileSidebar();
    navigationService.selectView('nodes', 'preserve-layout');
    workspaceRegistrationNodeId.value = nodeId;
    resetWorkspaceRegistration();
    await loadWorkspaceDirectories();
  }

  const {
    createDraftSession,
    ensureDraftRunnerSupported,
    showDraft: showDraftSessionComposer,
    openNewSessionComposer: openDraftSessionComposer
  } = createWorkbenchNewSessionController({
    workspaceTarget,
    selectedSessionId,
    setSelectedSessionId: sessionSelection.setSession,
    selectedWorkspace,
    sessions,
    prependSession: sessionProjection.prepend,
    prepareDraft: mainPaneController.prepareDraft,
    focusDraft: mainPaneController.focusDraft,
    draftSessionOpen,
    setDraftOpen: sessionSelection.setDraftOpen,
    newSessionRunner,
    newSessionModel,
    newSessionEffort,
    newSessionAccess,
    runnerProfiles,
    canUseComposer,
    closeMobileWorkspaceSurface,
    saveCurrent: saveCurrentWorkspaceView,
    stopSelectedSessionWatch,
    applyRunnerDefaults
  });
  function openNewSessionComposer(): void {
    workbenchSessionSelectionService.invalidateNavigation();
    openDraftSessionComposer();
  }
  openNewSessionComposerShortcut = openNewSessionComposer;

  watch(
    [view, settingsSection, () => admin.value.authenticated, () => admin.value.mustChangePassword],
    ([currentView, currentSection, authenticated, mustChangePassword]) => {
      if (
        currentView === 'settings' &&
        currentSection === 'account' &&
        authenticated &&
        !mustChangePassword
      )
        void refreshAdminSessions();
    },
    { immediate: true }
  );

  async function openSession(
    sessionId: string,
    options: Parameters<typeof workbenchSessionSelectionService.openSession>[1] = {}
  ): Promise<void> {
    return workbenchSessionSelectionService.openSession(sessionId, options);
  }

  function reloadSelectedSession(): void {
    if (selectedSessionId.value !== undefined)
      void openSession(selectedSessionId.value, { markReadAfterOpen: true });
  }

  const sessionWatchController = mainPaneController.watch;
  watchCoordinator.current = createConversationWatchCoordinator({
    workspace: workspaceWatchService,
    session: sessionWatchController,
    secondary: asidePaneController.watch,
    conversation: conversationWorkspace
  });
  mainPaneOwner.connectWatchCoordinator(watchCoordinator.current);
  asidePaneOwner.connectWatchCoordinator(watchCoordinator.current);
  function saveAsideContext(): void {
    asidePaneController.secondary!.save();
  }
  const asideLifecycle = asidePaneController.secondary!;
  function reloadAsideSession(): void {
    void asideLifecycle.reload();
  }
  function openAsideTarget(sessionId: string): Promise<void> {
    return workbenchSessionSelectionService.openAsideTarget(sessionId);
  }
  workbenchAsideService.observeCapabilities({
    workspace: workspaceTarget,
    manifest: nodeManifest,
    selectedWorkspace,
    sessionHistorySearchReady: sessionHistorySupported
  });
  const { select: selectAsideTool, toggleTerminal: toggleAsideTerminal } =
    workbenchAsideService.createInteraction({
      workspace: workspaceTarget,
      mobileSurface: mobileWorkspaceSurface,
      saveSession: saveAsideContext,
      openMobile: openMobileWorkspaceSurface,
      closeMobile: closeMobileWorkspaceSurface
    });

  async function closeAsideTerminal(target: AsideWorkspace): Promise<void> {
    if (!workbenchAsideService.current(target).terminalOpen) return;
    const id = workspaceTabId(target.nodeId, target.workspaceId);
    const dock = terminalDocks.get(id);
    if ((dock && !(await dock.closeAll())) || terminalDocks.get(id) !== dock) return;
    selectAfterTerminalClose(target);
  }

  function selectAfterTerminalClose(target: AsideWorkspace): void {
    const active = workbenchAsideService.current(target).active;
    workbenchAsideService.closeTerminal(target);
    if (
      mobileViewport.value &&
      active?.kind === 'tool' &&
      active.id === 'terminal' &&
      workspaceTabId(target.nodeId, target.workspaceId) === activeWorkspaceTabId.value &&
      (mobileWorkspaceSurface.value === 'terminal' || mobileWorkspaceSurface.value === 'inspector')
    )
      closeMobileWorkspaceSurface();
  }

  watch(
    navigationQuery,
    () => {
      const target = workspaceTarget.value;
      if (
        target !== undefined &&
        view.value === 'nodes' &&
        workbenchLiveConnection.connected.value &&
        workbenchConnectionId.value !== undefined
      )
        void watchCoordinator.current?.startWorkspace(target.workspaceId);
    },
    { deep: true }
  );

  function stopSelectedSessionWatch(): void {
    watchCoordinator.current?.stopSession();
  }

  function handleSessionWatchVisibility(): void {
    if (document.visibilityState === 'visible' && view.value === 'nodes' && nodeListConfirmed.value)
      void refreshServerCapabilities();
    watchRecovery.handleVisibility();
  }

  const sessionIdentity = createWorkbenchSessionIdentity({
    workspaceTarget,
    submissions: submissionOwner,
    projection: {
      sessions,
      selectedSessionId,
      setSelectedSessionId: sessionSelection.setSession,
      removeSessionExact: sessionProjection.removeExact,
      currentSelectionRevision: currentDetailRequest,
      preserveRunning: preserveRunningSession,
      mergeSessions
    }
  });
  function transferSessionSubmission(
    nodeId: string,
    workspaceId: string,
    previousId: string,
    nextId: string
  ): void {
    sessionIdentity.transfer(nodeId, workspaceId, previousId, nextId);
  }
  function replaceSessionForTarget(
    nodeId: string,
    workspaceId: string,
    previousId: string,
    next: Session
  ): void {
    sessionIdentity.replace(nodeId, workspaceId, previousId, next);
  }
  function replaceSession(previousId: string, next: Session): void {
    sessionIdentity.replaceCurrent(previousId, next);
  }

  function scrollConversationToLatest(): void {
    composerInteractions.scrollConversationToLatest();
  }

  // Realtime backfill covers only the event-log window. If the active session ended while offline,
  // converge Run, Session, and final Turn from the Node snapshot instead of leaving stale Working UI.
  const sessionSnapshotRefreshService = createSessionSnapshotRefreshService({
    workspaceTarget,
    selectedSessionId,
    refresh: (sessionId, deferInitialScroll) =>
      openSession(sessionId, { preserveMobileWorkspaceSurface: true, deferInitialScroll })
  });

  function refreshSelectedSessionSnapshot(delayMs = 0, deferInitialScroll = false): void {
    sessionSnapshotRefreshService.schedule(delayMs, deferInitialScroll);
  }

  function closeWorkbenchLive(): void {
    sessionSnapshotRefreshService.clear();
    directTransport.connectionLost();
    closeWorkbenchSocket();
  }

  const watchRecovery = createWorkbenchWatchRecovery({
    view,
    workspaceTarget,
    selectedWorkspace,
    selectedSessionId,
    coordinator: () => watchCoordinator.current,
    invalidateManifest: invalidateNodeManifest,
    refreshManifest: refreshNodeManifest,
    reactivate: (id) => reactivateConnectedWorkspace(id),
    discardNodeCache: discardNodeViewCaches,
    resetSession: mainPane.resetRealtime,
    refreshSession: refreshSelectedSessionSnapshot,
    resumeSuspendedWatches: () => {
      beginVisibleWatches();
      recoverVisibleNotifications();
    },
    live: workbenchLiveConnection
  });
  function handleNodeConnected(nodeId: string, restartWatch = true): void {
    watchRecovery.connected(nodeId, restartWatch);
    if (restartWatch) conversationWatchRecovery.resyncNode(nodeId);
  }
  function handleWorkbenchResync(nodeId: string): void {
    scheduleInvalidation.value = { nodeId, verify: true };
    watchRecovery.resync(nodeId);
    conversationWatchRecovery.resyncNode(nodeId);
  }

  const workPromptCompletion = mainPaneController.completion;
  const composerInteractions = mainPaneController.interactions;

  installWorkbenchPageLifecycle({
    persistenceSources: [
      sidebarCollapsed,
      workspaceTabs,
      expandedNodeIds,
      nodeOrder,
      workspaceOrderByNode
    ],
    cacheSources: [
      runs,
      conversationTurns,
      workspaceQueue,
      sessionContextUsage,
      composerSkillTokens,
      composerFileReferences
    ],
    routeSources: [
      view,
      settingsSection,
      managementSection,
      workspaceNodeId,
      activeWorkspaceId,
      selectedSessionId,
      () => selectedSession.value?.externalSessionId,
      conversationWorkspace.selectedNodeId,
      conversationWorkspace.selectedConversationId
    ],
    newSessionRunner,
    newSessionModel,
    workspaceTarget,
    selectedSessionId,
    conversationTurns,
    conversationScroll,
    followConversation,
    persistWorkbenchState,
    syncWorkbenchRoute,
    normalizeNewSessionOptions,
    clearRunnerCommand: runnerInteractionService.reset,
    clearComposerModelEffort: composerConfigurationService.clearModelEffortSelection,
    closeFileReferences: () => {
      composerReferenceService.cancelSearch();
      composerReferenceService.close();
    },
    saveCurrentWorkspaceView,
    scrollConversationToLatest,
    stopSelectedSessionWatch,
    restoreWorkbenchState,
    restoreWorkbenchEventCursors,
    restoreWorkspaceUploads,
    startNavigation: () => {
      startNavigation();
      mobileMenuHistory.start();
    },
    handleSessionWatchVisibility,
    workspaceShortcuts,
    refreshAdmin,
    recordSessionActivity: adminAuthService.recordSessionActivity,
    recoverAuthentication: () => {
      if (authenticationUnknown.value && !authenticationRestoring.value) void refreshAdmin();
    },
    cancelFileReferenceSearch: composerReferenceService.cancelSearch,
    disposeNavigation: () => {
      mobileMenuHistory.dispose();
      disposeNavigation();
    },
    disposeWorkspaceUploads,
    disposeWorkbenchNotifications,
    disposeWebVersionUpdateCheck: webUpdates.stop,
    stopWorkspaceWatch: () => watchCoordinator.current?.stopWorkspace(),
    closeWorkbenchLive,
    disposeDirectTransport: () => {
      directTransport.dispose();
      nodeConnections.reset();
    },
    clearNewSessionAttachments: clearAllNewSessionAttachments,
    releaseRunImagePreviews: () => retainRunImagePreviews([])
  });

  const authenticatedAccount = computed(() =>
    adminLoaded.value &&
    admin.value.authenticated &&
    !admin.value.mustChangePassword &&
    !adminAuthService.view.locked &&
    !adminAuthService.view.signingOut &&
    admin.value.userId
      ? String(admin.value.userId)
      : ''
  );
  const extensionAccount = computed(() =>
    standaloneFileMode.value ? '' : authenticatedAccount.value
  );
  if (standaloneFileMode.value)
    useStandaloneFileTheme(workbenchHttpService, authenticatedAccount, adminLoaded);
  const visibleRun = computed(() =>
    view.value === 'conversations'
      ? conversationWorkspace.snapshot.value?.run
      : view.value === 'nodes' && selectedSessionId.value
        ? runs.value.find((run) => run.sessionId === selectedSessionId.value)
        : undefined
  );
  // Keep the page's service inventory here, alongside its composition. Authentication
  // forms and their raw password/CSRF refs are not service directory entries.
  mountFileTransfers(extensionAccount, mobileViewport, workbenchNotificationService);
  mountWorkbenchServices(extensionAccount, {
    tooltip: inject(TOOLTIP_SERVICE_KEY, null),
    http: workbenchHttpService,
    navigation: navigationService,
    notifications: workbenchNotificationService,
    miniApps,
    paging: baseState.paging,
    locale: localePreferenceService(),
    get theme() {
      return themePreferenceService();
    },
    translate,
    watch,
    auth: {
      login: adminAuthService.login,
      logout: adminAuthService.logout,
      refresh: adminAuthService.refresh,
      refreshSessions: adminAuthService.refreshSessions,
      logoutSession: adminAuthService.logoutSession,
      changePassword: adminAuthService.changePassword
    },
    webUpdates,
    live: workbenchLiveConnection,
    directTransport,
    nodeConnections,
    webPerformanceDiagnostics,
    capabilities: workbenchCapabilityService,
    layout: workbenchLayoutService,
    aside: workbenchAsideService,
    navigationPresentation,
    route: workbenchRouteService,
    mobileMenuHistory,
    targetNavigation,
    navigationWatch: navigationWatchService,
    workspaceContext,
    workspaceSelection: workbenchWorkspaceSelectionService,
    sessionSelection: workbenchSessionSelectionService,
    workspaceRegistration: workspaceRegistrationService,
    workspaceTree: workspaceTreeService,
    workspaceTabs: workspaceTabService,
    workspaceCache,
    workspaceWatch: workspaceWatchService,
    workspaceWatchProjection,
    watchRecovery,
    entities: workbenchEntityActions,
    workspaceSessions: workspaceSessionDiscovery,
    sessionNavigation,
    sessionIdentity,
    sessionSnapshotRefresh: sessionSnapshotRefreshService,
    sessionHistorySearch,
    currentHistorySearch,
    conversationWorkspace,
    conversationSelection,
    conversationWatchRecovery,
    conversationProjection: conversationProjectionService,
    conversationScroll: conversationScrollService,
    conversationImages: conversationImageService,
    mainPane: mainPaneController,
    asidePane: asidePaneController,
    run: runService,
    runnerProfiles: runnerProfileService,
    runnerUsage: runnerUsageService,
    runnerInteraction: runnerInteractionService,
    drafts,
    composerSendHistory,
    composer: composerController,
    composerAttachments: composerAttachmentService,
    composerConfiguration: composerConfigurationService,
    composerReferences: composerReferenceService,
    composerSkills: composerSkillService,
    composerSkillTokens: composerSkillTokenService,
    quickPrompts: quickPromptService,
    completionPreferences,
    completionClient,
    browser,
    fileAccess,
    fileStreams,
    fileWorkbench,
    fileTools,
    workspaceFiles,
    workspaceGit,
    workspaceSearch,
    uploads: workspaceUploadService,
    automationIndicators
  });
  if (!standaloneFileMode.value)
    installAppShortcuts(
      miniApps,
      extensionAccount,
      accountStorage,
      readyWorkbenchConnectionId,
      // Only a confirmed logout may discard hidden app windows, not bootstrap or a pending logout.
      () =>
        !adminLoaded.value ||
        adminAuthService.view.authenticationUnknown ||
        adminAuthService.view.locked ||
        (adminAuthService.view.signingOut && admin.value.authenticated)
    );
  const extensions = installExtensions(
    miniApps,
    extensionAccount,
    readyWorkbenchConnectionId,
    computed(() => ({
      runId: visibleRun.value?.id ?? null,
      runStatus: visibleRun.value?.status ?? null,
      running: visibleRun.value?.status === 'RUNNING',
      page: view.value,
      mode: view.value === 'conversations' ? 'conversation' : 'work',
      mobile: mobileViewport.value,
      theme: themePreferenceService().baseTheme.value,
      locale: currentLocale(),
      nodeId:
        (view.value === 'conversations'
          ? conversationWorkspace.selectedNodeId.value
          : workspaceNodeId.value) ?? null,
      workspaceId: view.value === 'nodes' ? (activeWorkspaceId.value ?? null) : null,
      sessionId: view.value === 'nodes' ? (selectedSessionId.value ?? null) : null,
      conversationId:
        view.value === 'conversations'
          ? (conversationWorkspace.selectedConversationId.value ?? null)
          : null
    })),
    notifyPaletteChange,
    standaloneFileMode.value ? undefined : adminLoaded
  );
  // Visibility scopes only the grant prompt, never the lifetime of page control.
  const operatorMenuChoices = computed<OperatorChoice[]>(() => {
    const list: OperatorChoice[] = [];
    const workspace = selectedWorkspace.value;
    const nodeIdForWork = workspaceNodeId.value;
    if (
      view.value === 'nodes' &&
      workspace &&
      workspace.id === activeWorkspaceId.value &&
      nodeIdForWork
    ) {
      const add = (session: typeof selectedSession.value, id: string | undefined) => {
        if (
          session?.runner === 'mar-agent' &&
          session.workspaceId === workspace.id &&
          session.id === id
        )
          list.push({
            target: { nodeId: nodeIdForWork, workspaceId: workspace.id, sessionId: id },
            workspace: workspaceTabLabel(workspace),
            title: sessionTitle(session)
          });
      };
      if (!draftSessionOpen.value && mainSurfaceVisible.value)
        add(selectedSession.value, selectedSessionId.value);
      if (asideVisible.value)
        add(asidePaneController.configuration.selectedSession.value, asideTarget.value?.sessionId);
    }
    if (view.value !== 'conversations') return list;
    const nodeId = conversationWorkspace.selectedNodeId.value;
    const conversationId = conversationWorkspace.selectedConversationId.value;
    if (nodeId && conversationId) {
      const current = conversationWorkspace.snapshot.value?.conversation;
      const chat =
        conversationWorkspace.findConversation(nodeId, conversationId) ??
        (current?.id === conversationId && current.nodeId === nodeId ? current : undefined);
      if (chat)
        list.push({
          target: { nodeId, conversationId },
          title: conversationTitle(chat)
        });
    }
    return list;
  });
  const operator = installOperator(
    workbenchHttpService,
    extensions,
    readyWorkbenchConnectionId,
    operatorMenuChoices,
    extensionAccount,
    // Directory rows need not be open. Keep them out of the operator's visible panes.
    (row) => {
      if ('conversationId' in row) {
        const chat = conversationWorkspace.findConversation(row.nodeId, row.conversationId);
        return chat && { target: row, title: conversationTitle(chat) };
      }
      const workspace = selectedWorkspace.value;
      const nodeId = workspaceNodeId.value;
      if (
        nodeId !== row.nodeId ||
        !workspace ||
        workspace.id !== row.workspaceId ||
        workspace.id !== activeWorkspaceId.value
      )
        return;
      const session = visibleWorkspaceSessions.value.find(
        (item) => item.id === row.sessionId && item.workspaceId === row.workspaceId
      );
      if (session?.runner !== 'mar-agent') return;
      return { target: row, workspace: workspaceTabLabel(workspace), title: sessionTitle(session) };
    }
  );
  const browserQuoteTarget = computed(() => {
    const draft = draftTarget.value;
    if (!draft || !mainPaneController.canQuote()) return;
    // The target's identity also tells the browser when to end an active picker.
    // The browser never receives the draft; Main owns admission and persistence.
    return {
      capture: () =>
        draftTarget.value === draft ? mainPaneController.quoteTarget.capture() : undefined
    };
  });

  return {
    layout: navigationPresentation.layoutView,
    browser,
    browserQuoteTarget: () => browserQuoteTarget.value,
    browserCapability: () => {
      const manifest = nodeManifest.value;
      if (manifest?.browser)
        return {
          ...manifest.browser,
          resizeViewport: manifest.browserViewportResize === true,
          vnc: manifest.browserVnc === true,
          tabIcons: manifest.browserTabIcons === true,
          downloadManagement: manifest.browserDownloadManagement === true,
          agentActivity: manifest.browserAgentActivity === true,
          foregroundPresence: manifest.browserForegroundPresence === true,
          nativeTouch: manifest.browserNativeTouch === true,
          contextMenu: manifest.browserContextMenu === true,
          find: manifest.browserFind === true,
          elementPick: manifest.browserElementPick === true,
          tabControls: manifest.browserTabControls === true,
          downloadWorkspace: manifest.browserDownloadWorkspace === true,
          downloadProgress: manifest.browserDownloadProgress === true
        };
    },
    browserConnectionReady: () => workbenchLiveConnection.connected.value,
    tree: proxyRefs({
      startupStatus: workbenchCapabilityService.nodeListStatus,
      draggingWorkspace,
      expandedNodeIds,
      workspaceTreeRevealTarget: workspaceTreeService.revealTarget,
      moveTreeWorkspace: workspaceTreeService.moveWorkspace,
      endWorkspaceDrag: workspaceTreeService.endDrag,
      orderedNodes,
      moveNode,
      refreshNodeWorkspaces,
      refreshingTree,
      refreshWorkspaceTree,
      orderedWorkspaces,
      toggleNodeExpansion,
      addWorkspaceForNode,
      openWorkspaceFromTree,
      reorderWorkspace,
      moveWorkspaceToGroup,
      moveWorkspaceGroup,
      renameWorkspace,
      removeWorkspace,
      startWorkspaceDrag
    }),
    terminal: proxyRefs({
      terminalDocks,
      openNodeStream: nodeConnections.openStream,
      terminalReady
    }),
    conversation: proxyRefs({
      clearConversation,
      conversationMobileFilesOpen,
      conversationWorkspace,
      restoringConversationRoute,
      selectConversation
    }),
    sessionList: proxyRefs({
      hasSessionPage: workspaceSessionDiscovery.hasSessionPage,
      quickOpenSessionSearchReady: nodeReady,
      mutationLoading: computed(
        () => workbenchEntityActions.loading.value || workspaceTreeLoading.value
      ),
      sessions,
      visibleWorkspaceSessions,
      hasAutomation: (session: Session) =>
        automationIndicators.hasAutomation(session.externalSessionId),
      hasUpcomingAutomation: (session: Session) =>
        automationIndicators.hasUpcomingAutomation(session.externalSessionId),
      canLoadMoreWorkspaceSessions,
      loadMoreWorkspaceSessionsError,
      loadMoreWorkspaceSessions: loadMoreVisibleWorkspaceSessions,
      loadingMoreWorkspaceSessions: loadingMoreVisibleWorkspaceSessions,
      restoringRange,
      refreshWorkspaceSessions,
      refreshingWorkspaceSessions,
      searchingWorkspaceSessions,
      searchWorkspaceSessions,
      workspaceSessionSearchEnabled,
      workspaceSessionSearchQuery,
      workspaceSessionSearchReady,
      workspaceSessionGroup,
      deleteSession,
      canDeleteSession,
      cleanupWorkspaceSessions,
      cleanupSessionsEnabled,
      renameSession,
      movePinnedSession,
      movePinnedSessionTo,
      setSessionPinned,
      collaborationEnabled,
      setCollaborationAnchor,
      setCollaborationBoard: (sessionId: string | undefined) => {
        collaborationBoardSessionId.value = sessionId;
      },
      collaborationProfiles: runnerProfiles,
      readCollaborationMessage: async (sessionId: string, signal: AbortSignal) => {
        const target = workspaceTarget.value;
        if (!target) throw new Error('The collaboration workspace is unavailable.');
        return readCollaborationMessagePreview(request, target.nodeId, sessionId, signal);
      },
      sessionNavigationSnapshot: computed(() => {
        return sessionNavigation.current(workspaceTarget.value, navigationQuery.value);
      }),
      sessionNavigationSummaries: computed(() =>
        sessionNavigation.knownSummaries(workspaceTarget.value, navigationQuery.value)
      ),
      sessionActivity,
      sessionActivityDateTime,
      sessionActivityLabel,
      sessionActivityTitle,
      sessionRelativeActivity,
      sessionTitle,
      reloadSelectedSession
    }),
    selection: proxyRefs({
      workspaceStartupStatus,
      retryWorkspaceStartup,
      strip: proxyRefs(strip),
      activeWorkspaceTabId,
      workspaceTarget,
      workspaceTabs,
      workspaceTabLabel,
      workspaceTabNodeLabel,
      workspaceSelectionLoading: workbenchWorkspaceSelectionService.loading,
      retryWorkspaceSelection: () => {
        if (workspaceTarget.value !== undefined) void selectWorkspace(workspaceTarget.value);
      },
      selectedSessionId,
      openSessionFromList,
      openReference: createSessionReferenceOpener({
        selection: workbenchSessionSelectionService,
        workspace: workspaceTarget,
        lookup: lookupSession,
        visible: () => view.value === 'nodes',
        activate: (target, aside) =>
          workbenchWorkspaceSelectionService.select(
            target,
            aside ? 'behind-aside' : false,
            'front',
            true
          )
      }),
      openSession,
      openSessionGroupTarget,
      openNewSessionComposer,
      draftSessionOpen
    }),
    aside: proxyRefs({
      asidePaneController: asidePaneController.view,
      asideSessionLocation,
      asideSessionMetadata: computed(() => {
        const workspace = workspaceTarget.value;
        return navigationQuery.value === undefined || workspace === undefined
          ? []
          : sessionNavigation.knownSessions(
              workspace,
              workbenchAsideService.current(workspace).sessions
            );
      }),
      asideState: computed(() => {
        const target = workspaceTarget.value;
        return target === undefined ? undefined : workbenchAsideService.current(target);
      }),
      asideSupported: sessionAsideSupported,
      asideViewMode,
      asideWidth: workbenchLayoutService.asideWidth,
      closeAsideSession: workbenchSessionSelectionService.closeAsideSession,
      closeAsideBrowser: workbenchAsideService.closeBrowser,
      closeHtml: workbenchAsideService.closeHtml,
      openHtmlPreview: (path: string) => {
        const target = workspaceTarget.value;
        if (!target) throw new Error('FILE_PREVIEW_UNAVAILABLE');
        return workspaceHtmlSite(target.nodeId, target.workspaceId, path);
      },
      closeAsideTerminal,
      terminalSessionsEnded: selectAfterTerminalClose,
      terminalTabOpen: (target: AsideWorkspace) =>
        workbenchAsideService.current(target).terminalOpen === true,
      openAsideSession: workbenchSessionSelectionService.openAsideSession,
      openHtmlAside,
      reloadAsideSession,
      selectAsideTool,
      setAsideCollapsed: workbenchAsideService.setCollapsed,
      setAsideLayoutFit: (fit: AsideLayoutFit | undefined) => {
        asideLayoutFit.value = fit;
      },
      setAsideSurfaceVisible: (visible: boolean) => {
        asideSurfaceVisible.value = visible;
      },
      toggleAsideTerminal
    }),
    search: proxyRefs({
      activeSegment: activeSearchSegment,
      selectSegment: selectSearchSegment,
      sessionHistory: sessionHistorySearch,
      sessionHistorySearchReady,
      currentHistory: currentHistorySearch,
      currentHistorySessionId,
      currentHistorySearchReady,
      currentSessionFindAvailable,
      historyScope: historySearchScope,
      selectHistoryScope,
      openCurrentSessionFind
    }),
    files: proxyRefs({
      fileWorkbench,
      quoteTargetFor: (tab: import('../util/workspace-file-tab.js').WorkspaceFileTab) => {
        if (standaloneFileMode.value) return undefined;
        const pane = tab.quotePane === 'aside' ? asidePaneController : mainPaneController;
        const target = pane.state.workspaceTarget.value;
        return target?.nodeId === tab.nodeId && target.workspaceId === tab.workspaceId
          ? pane.quoteTarget
          : undefined;
      },
      workspaceFileWorkbench,
      mountSurface: fileTools.mountSurface,
      unmountSurface: fileTools.unmountSurface,
      workspaceFiles,
      workspaceGit,
      workspaceSearch,
      setWorkspaceFilePage: fileWorkbench.setPage,
      setWorkspaceFilesPanel: fileTools.setFilesPanel,
      setWorkspaceSearchPanel: fileTools.setSearchPanel,
      downloadWorkspaceFile,
      openWorkspaceFileExternal,
      openWorkspaceGitChange,
      openWorkspaceHistoryDiff,
      loadWorkspaceDiff,
      adjacentWorkspaceDiff,
      reportWorkspaceFileFailure,
      fileWriteReady,
      contentSearchReady,
      filesReady,
      standaloneFileMode,
      standaloneFileLoading,
      standaloneFileError
    }),
    mainPaneController: mainPaneController.view,
    notifications: workbenchNotificationService,
    identity: adminAuthService.view,
    application: proxyRefs({
      workPromptCompletion,
      webVersion: options.webVersion,
      pwaState,
      checkingForUpdates,
      checkForUpdates,
      applyWebUpdate,
      retryWorkspaceWatch: () => workspaceWatchService.retryFailed(),
      liveConnected: workbenchLiveConnection.connected,
      scheduleInvalidation,
      scheduleLocation,
      openSchedules,
      sections,
      openContextSettings: contextNavigation.openSettings,
      canReturn: contextNavigation.canReturn,
      returnContext: () => sections.request(contextNavigation.back),
      browserResume: contextNavigation.resume,
      consumeBrowserResume: contextNavigation.consumed,
      selectScheduleSection,
      networkUnavailable: workbenchHttpService.networkUnavailable,
      codeNavigationReady,
      managementItems,
      managementSection,
      navigationItems,
      notice,
      openHtmlExternal,
      openWorkbenchNotification: workbenchNotificationService.openNotification,
      openRecentRun,
      runnerBrandIcon,
      selectManagementSection,
      selectNavigation,
      selectPrimaryNavigation: (target: WorkbenchView) =>
        contextNavigation.primary(target === 'nodes' ? workbenchRouteService.workMode() : target),
      selectSettingsSection,
      settingsItems,
      settingsSection,
      view,
      webPerformanceDiagnostics,
      workspaceWatchTopicStatus: workspaceWatchService.topicStatus
    }),
    resources: proxyRefs({
      onlineNodeCount,
      serverVersion,
      nodeUpgradeProgress: workbenchCapabilityService.upgradeProgress,
      nodeDetails,
      nodeDetailsDialogOpen,
      nodeLabel,
      nodeManifest,
      nodeManifestLoading,
      nodeReady,
      nodes,
      refreshNodes,
      runnerUsageDetails,
      runnerUsageDialogOpen,
      runnerUsageDisabledReason,
      runnerUsageLoading,
      workspaceHost,
      selectedNodeStatus,
      selectedWorkspace,
      showNodeDetails,
      showRunnerUsage,
      workspaceBranchLabel,
      workspaceDirectAvailable,
      workspaceDirectDescription,
      workspaceLocalFileManagerAvailable,
      workspaceKindLabel
    }),
    registration: proxyRefs({
      loadWorkspaceDirectories,
      loadingWorkspaceDirectory,
      registrationLoading: workspaceRegistrationService.loading,
      pendingWorkspaceDirectoryName,
      openNodeRegistration,
      openNodeRegistrationFromTree,
      openNodeRegistrationOnEntry,
      registerWorkspace,
      workspacePreserveGitConfig,
      workspaceGitPolicySupported,
      selectWorkspaceDirectory,
      selectPendingWorkspaceDirectory,
      discardPendingWorkspaceDirectory,
      selectedWorkspaceDirectoryPath,
      selectedWorkspaceDirectorySelectable,
      workspaceDirectory,
      workspaceRegistrationNodeId,
      workspaceRegistrationNode,
      workspaceRegistrationReady,
      closeWorkspaceRegistration
    }),
    settings: proxyRefs({
      quickPrompts: quickPromptTargets.prompts,
      quickPromptsLoading: quickPromptTargets.loading,
      quickPromptsFailed: quickPromptTargets.failed,
      refreshQuickPrompts: quickPromptService.refresh
    }),
    interactions: proxyRefs({
      attachmentPreview,
      attachmentPreviewOpen,
      closeQuickOpen,
      showQuickOpen,
      conversationImagePreview,
      conversationImagePreviewOpen,
      invalidateConversationFilePreview: () => imagePreviewOwner.value.invalidateFilePreview(),
      handleConversationImagePreviewError: (url: string) =>
        imagePreviewOwner.value.previewFailed(url),
      openQuickTarget,
      openAttachmentPreview,
      quickOpenVisible
    }),
    uploads: proxyRefs({
      cancelWorkspaceUpload,
      deleteWorkspaceUpload,
      recoverWorkspaceUpload,
      retryWorkspaceUpload,
      workspaceUploadRecoveryInput,
      workspaceUploadStatusLabel,
      workspaceUploadTasks
    })
  } satisfies WorkbenchShellView<ManagementSection, RegistrationContext> &
    WorkbenchSurfaceView<ManagementSection, RegistrationContext>;
}

/** Domain contracts consumed independently by the shell and work surface. */
