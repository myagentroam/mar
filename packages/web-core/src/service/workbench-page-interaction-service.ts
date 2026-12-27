import type { QuickOpenCandidate } from './quick-open-service.js';
import type { MarIconName } from '@myagentroam/mar-ui/icons';
import type { PromptCompletionBinding } from './prompt-completion-client-service.js';
import type { WorkbenchNotification } from './workbench-notification-service.js';
import type { SettingsSection } from '../model/settings.js';
import type { createWebPerformanceDiagnostics } from './web-performance-diagnostic-service.js';
import type { WorkspaceWatchTopicStatus } from './workspace-watch-service.js';
import type {
  ComposerAttachment,
  WorkspaceTarget,
  NodeSummary,
  Session,
  Workspace,
  WorkspaceTab
} from '../model/workbench.js';
import { createWorkbenchPageShortcuts } from './workbench-page-shortcuts.js';
import type { MessageFeedback } from '../model/message-feedback.js';
import type { ComposerAttachmentFile } from '@myagentroam/protocol';
import { computed, nextTick, ref, type Ref } from 'vue';
import { runnerBrandIcon } from '../util/runner-brand-icon.js';
import type { WorkspaceFileWorkbenchHandle } from '../model/workspace-file-workbench.js';
import type { WorkspaceFileOpenIntent } from '../util/workspace-file-tab.js';
import type { WorkbenchView } from '../util/workbench-route.js';
import { nodePresentation, sessionActivityTitle } from '../util/workbench-presentation.js';
import { formatRelativeSessionActivity } from '../util/session-list.js';
import { translate } from '../service/locale-preference-service.js';
import { toolChangeOpenIntent } from './tool-change-review-service.js';
import type { FileChangeEntry } from '../util/conversation-presentation.js';
import { copyConversationMessage as copyMessage } from './workbench-conversation-copy-service.js';
import { isHtmlFile } from '../util/file-preview.js';
import { needsReadablePreviewCheck } from './workspace-file-preview-service.js';
import type { ConversationImagePreview } from './conversation-image-service.js';

import type { WorkbenchTab } from './workbench-tabs.js';
export interface WorkbenchPageInteractionOptions {
  readonly view: Readonly<Ref<WorkbenchView>>;
  readonly canQuickOpen: () => boolean;
  readonly workspaceStartupReady: Readonly<Ref<boolean>>;
  readonly nodes: Readonly<Ref<readonly NodeSummary[]>>;
  readonly workspaceTabs: Readonly<Ref<readonly WorkbenchTab[]>>;
  readonly activeWorkspaceTabId: Readonly<Ref<string | undefined>>;
  readonly activateWorkspaceTab: (tab: WorkbenchTab) => Promise<unknown>;
  readonly closeWorkspaceTab: (tab: WorkbenchTab) => void;
  readonly closeUnpinnedWorkspaceTabs: () => void;
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly selectedWorkspace: Readonly<Ref<Workspace | undefined>>;
  readonly selectedSessionId?: Readonly<Ref<string | undefined>>;
  readonly nodeReady: Readonly<Ref<boolean>>;
  readonly openNewSessionComposer: () => void;
  readonly filesReady: Readonly<Ref<boolean>>;
  readonly contentSearchReady: Readonly<Ref<boolean>>;
  readonly sessionHistorySearchReady: Readonly<Ref<boolean>>;
  readonly openCurrentSessionFind?: () => boolean;
  readonly terminalReady: Readonly<Ref<boolean>>;
  readonly workspaceFileWorkbench: Ref<WorkspaceFileWorkbenchHandle | null | undefined>;
  readonly openWorkspaceFileExternal: (path: string, line?: number, column?: number) => void;
  readonly fileWorkbench: {
    openTab(intent: WorkspaceFileOpenIntent): Promise<void>;
    openMarkdownHeading(
      path: string,
      heading: string,
      external: boolean,
      quotePane: 'main' | 'aside'
    ): void;
    openFile(
      path: string,
      line?: number,
      column?: number,
      quotePane?: 'main' | 'aside'
    ): Promise<void>;
  };
  readonly showAsideTool: (
    tool: 'search' | 'changes',
    searchSegment?: 'files' | 'session-history'
  ) => void;
  readonly openAttachmentImage?: (attachment: ComposerAttachmentFile) => Promise<void>;
  readonly openHtml: (path: string) => void;
  readonly openHtmlExternal: (path: string) => void;
  readonly toggleTerminal: () => void;
  readonly sessionActivityClockNow: Readonly<Ref<number>>;
  readonly notice: MessageFeedback;
  readonly formatSessionTime: (value: number) => string;
}

export function createWorkbenchPageInteractionService(options: WorkbenchPageInteractionOptions) {
  const quickOpenVisible = ref(false);
  function openAgentFileChange(entry: FileChangeEntry): void {
    const target = options.workspaceTarget.value;
    const sessionId = options.selectedSessionId?.value;
    if (!target || !sessionId || !options.nodeReady.value) return;
    const intent = toolChangeOpenIntent(entry, { ...target, sessionId, scope: 'SESSION' });
    if (intent) void options.fileWorkbench.openTab(intent);
  }
  let quickOpenOrigin: HTMLElement | undefined;

  function workspaceTabNodeLabel(tab: WorkspaceTab): string {
    const node = options.nodes.value.find((candidate) => candidate.id === tab.nodeId);
    return node === undefined ? (tab.nodeLabel ?? tab.nodeId) : nodePresentation(node);
  }

  function sessionRelativeActivity(session: Session): string {
    if (session.externalDiscovered === false) return '—';
    return formatRelativeSessionActivity(
      session.lastActivityAt,
      options.sessionActivityClockNow.value
    );
  }

  function sessionActivityTooltip(session: Session): string | undefined {
    return sessionActivityTitle(session, options.formatSessionTime);
  }

  function openAgentWorkspaceFile(
    path: string,
    line?: number,
    column?: number,
    external = false,
    attachment?: ComposerAttachmentFile,
    quotePane: 'main' | 'aside' = 'main',
    heading?: string
  ): void {
    if (
      !external &&
      attachment?.mime.startsWith('image/') &&
      options.openAttachmentImage !== undefined
    ) {
      void options.openAttachmentImage(attachment);
      return;
    }
    openWorkspaceFile(path, line, column, external, true, quotePane, heading);
  }

  function openQuickWorkspaceFile(
    path: string,
    line?: number,
    column?: number,
    external = false
  ): void {
    openWorkspaceFile(path, line, column, external);
  }

  function openWorkspaceFile(
    path: string,
    line: number | undefined,
    column: number | undefined,
    external: boolean,
    fromMessage = false,
    quotePane: 'main' | 'aside' = 'main',
    heading?: string
  ): void {
    const workspaceRoot = options.selectedWorkspace.value?.path
      .replaceAll('\\', '/')
      .replace(/\/+$/, '');
    const normalizedPath = path.replaceAll('\\', '/');
    const windowsWorkspace = workspaceRoot !== undefined && /^[a-z]:\//i.test(workspaceRoot);
    const comparablePath = windowsWorkspace ? normalizedPath.toLocaleLowerCase() : normalizedPath;
    const comparableRoot = windowsWorkspace ? workspaceRoot.toLocaleLowerCase() : workspaceRoot;
    const workspacePath =
      workspaceRoot !== undefined &&
      comparableRoot !== undefined &&
      comparablePath.startsWith(`${comparableRoot}/`)
        ? normalizedPath.slice(workspaceRoot.length + 1)
        : normalizedPath;
    const preview =
      fromMessage && line === undefined && column === undefined && heading === undefined;
    if (
      preview &&
      isHtmlFile(workspacePath) &&
      (external || !needsReadablePreviewCheck(workspacePath)) &&
      !workspacePath.startsWith('/') &&
      !/^[a-z]:\//i.test(workspacePath) &&
      !workspacePath.split('/').some((segment) => segment === '..' || segment === '')
    ) {
      if (external) options.openHtmlExternal(workspacePath);
      else options.openHtml(workspacePath);
      return;
    }
    if (!options.filesReady.value) {
      options.notice(
        translate('generated.workbenchPageInteractionService.filePreviewIsCurrentlyUnavailable'),
        'error'
      );
      return;
    }
    if (heading !== undefined) {
      options.fileWorkbench.openMarkdownHeading(workspacePath, heading, external, quotePane);
      return;
    }
    if (external) {
      options.openWorkspaceFileExternal(workspacePath, line, column);
      return;
    }
    void options.fileWorkbench.openFile(workspacePath, line, column, quotePane);
  }

  function canShowQuickOpen(): boolean {
    return !quickOpenVisible.value && options.canQuickOpen();
  }

  function openQuickOpenDialog(): void {
    quickOpenOrigin =
      document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    quickOpenVisible.value = true;
  }

  function closeQuickOpen(selected = false): void {
    quickOpenVisible.value = false;
    if (!selected) void nextTick(() => quickOpenOrigin?.focus());
  }

  const workspaceShortcuts = createWorkbenchPageShortcuts(options, {
    visible: quickOpenVisible,
    canShow: canShowQuickOpen,
    show: openQuickOpenDialog
  });
  const copyConversationMessage = (text: string, onSuccess: () => void): Promise<void> =>
    copyMessage(text, onSuccess, options.notice);

  return {
    quickOpenVisible: computed(() => quickOpenVisible.value),
    openAgentFileChange,
    closeQuickOpen,
    copyConversationMessage,
    workspaceShortcuts,
    openAgentWorkspaceFile,
    openQuickWorkspaceFile,
    showQuickOpen() {
      if (canShowQuickOpen()) openQuickOpenDialog();
    },
    runnerBrandIcon,
    sessionActivityTitle: sessionActivityTooltip,
    sessionRelativeActivity,
    workspaceTabNodeLabel
  };
}

export interface WorkbenchInteractionsView {
  attachmentPreview: ComposerAttachment | undefined;
  attachmentPreviewOpen: boolean;
  closeQuickOpen: (selected?: boolean) => void;
  conversationImagePreview: ConversationImagePreview | undefined;
  conversationImagePreviewOpen: boolean;
  invalidateConversationFilePreview: () => void;
  handleConversationImagePreviewError: (url: string) => Promise<void>;
  openQuickTarget: (entry: QuickOpenCandidate, external?: boolean) => Promise<boolean | void>;
  openAttachmentPreview: (attachment: ComposerAttachment) => void;
  showQuickOpen: () => void;
  quickOpenVisible: boolean;
}

export interface WorkbenchApplicationView<ManagementSection extends string> {
  workPromptCompletion: PromptCompletionBinding;
  webVersion: string;
  pwaState:
    | {
        readonly offline: 'preparing' | 'ready' | 'degraded' | 'online';
        readonly checked: boolean;
        readonly update?: {
          readonly mode: 'worker' | 'online';
          readonly action: 'activate' | 'reload';
          readonly version: string;
          readonly buildId: string;
        };
        readonly reload?: {
          readonly mode: 'worker' | 'online';
          readonly action: 'activate' | 'reload';
          readonly version: string;
          readonly buildId: string;
        };
      }
    | { offline: 'online'; checked: false };
  checkingForUpdates: boolean;
  checkForUpdates: () => Promise<void>;
  applyWebUpdate: () => Promise<void>;
  retryWorkspaceWatch: () => Promise<void>;
  liveConnected: boolean;
  scheduleInvalidation?: import('./automation-client.js').AutomationInvalidation | undefined;
  scheduleLocation: import('../view/automation/automation-navigation.js').AutomationsLocation;
  sections: ReturnType<typeof import('./settings-navigation.js').createSettingsNavigation>;
  openContextSettings: (section: SettingsSection, browserId?: string) => void;
  canReturn: boolean;
  returnContext: () => void;
  browserResume: { id: string | undefined } | undefined;
  consumeBrowserResume: () => void;
  openSchedules: (
    session: import('../view/automation/automation-navigation.js').AutomationSessionContext
  ) => void;
  selectScheduleSection: (
    section: import('../view/automation/automation-navigation.js').AutomationSection,
    ownership?: import('../view/automation/automation-navigation.js').AutomationOwnership
  ) => void;
  networkUnavailable: boolean;
  codeNavigationReady: boolean;
  managementItems: readonly {
    readonly id: ManagementSection;
    readonly label: string;
    readonly icon: MarIconName;
  }[];
  managementSection: ManagementSection;
  navigationItems: readonly {
    readonly id: WorkbenchView;
    readonly label: string;
    readonly icon: string;
  }[];
  notice: MessageFeedback;
  openHtmlExternal: (path: string) => void;
  openWorkbenchNotification: (notification: WorkbenchNotification | string) => Promise<void>;
  openRecentRun: (run: import('./workbench-notification-service.js').RecentRun) => Promise<void>;
  runnerBrandIcon: (value: Session['runner']) => string;
  selectManagementSection: (section: ManagementSection) => void;
  selectNavigation: (nextView: WorkbenchView) => void;
  selectPrimaryNavigation: (target: WorkbenchView) => void;
  selectSettingsSection: (section: SettingsSection) => void;
  settingsItems: readonly { readonly id: SettingsSection; readonly label: string }[];
  settingsSection: SettingsSection;
  view: WorkbenchView;
  webPerformanceDiagnostics: ReturnType<typeof createWebPerformanceDiagnostics>;
  workspaceWatchTopicStatus: {
    readonly files: WorkspaceWatchTopicStatus;
    readonly sessions: WorkspaceWatchTopicStatus;
    readonly changes: WorkspaceWatchTopicStatus;
    readonly sessionNavigation: WorkspaceWatchTopicStatus;
  };
}
