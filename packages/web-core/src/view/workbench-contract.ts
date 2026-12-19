import type { WorkbenchUploadsView } from '../service/workspace-upload-service.js';
import type { WorkspaceSessionPaneView } from '../service/workspace-session-pane-controller.js';
import type {
  createWorkspaceSessionHistorySearchService,
  WorkspaceHistorySearchScope
} from '../service/workspace-session-history-search-service.js';
import type { WorkbenchInteractionsView } from '../service/workbench-page-interaction-service.js';
import type { QuickPrompt } from '../model/workbench.js';
import type { WorkbenchRegistrationView } from '../service/workspace-registration-service.js';
import type { WorkbenchResourcesView } from '../service/workbench-capability-service.js';
import type { WorkbenchIdentityView } from '../service/admin-auth-service.js';
import type { WorkbenchNotificationsView } from '../service/workbench-notification-service.js';
import type { WorkbenchFilesView } from '../service/workspace-file-tools-controller.js';
import type { WorkbenchAsideView } from '../service/workbench-aside-service.js';
import type { WorkbenchSelectionView } from '../service/workbench-session-selection-service.js';
import type { WorkbenchSessionListView } from '../service/workspace-session-service.js';
import type { WorkbenchConversationView } from '../service/conversation-workspace-service.js';
import type { WorkbenchTerminalView } from '../service/terminal-service.js';
import type { WorkbenchTreeView } from '../service/workbench-workspace-tree-controller.js';
import type { WorkbenchLayoutView } from '../service/workbench-layout-service.js';
import type { WorkbenchApplicationView } from '../service/workbench-page-interaction-service.js';
import type { ComposerQuoteTarget } from '../model/composer-quote.js';
import type {
  WorkbenchBrowserCapability,
  WorkbenchBrowserService
} from '../service/workbench-browser-service.js';

export type WorkspaceSearchSegment = 'files' | 'session-history';

export interface WorkbenchShellView<ManagementSection extends string, RegistrationContext> {
  readonly application: WorkbenchApplicationView<ManagementSection>;
  readonly files: WorkbenchFilesView;
  readonly conversation: WorkbenchConversationView;
  readonly identity: WorkbenchIdentityView;
  readonly interactions: WorkbenchInteractionsView;
  readonly layout: WorkbenchLayoutView;
  readonly notifications: WorkbenchNotificationsView;
  readonly notesRequest: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly registration: WorkbenchRegistrationView<RegistrationContext>;
  readonly resources: WorkbenchResourcesView;
  readonly selection: WorkbenchSelectionView;
  readonly sessionList: WorkbenchSessionListView;
  readonly tree: WorkbenchTreeView;
  readonly uploads: WorkbenchUploadsView;
}

export interface WorkbenchSurfaceView<ManagementSection extends string, RegistrationContext> {
  readonly application: WorkbenchApplicationView<ManagementSection>;
  readonly aside: WorkbenchAsideView;
  readonly browser: WorkbenchBrowserService;
  readonly browserCapability: () => WorkbenchBrowserCapability | undefined;
  readonly browserConnectionReady: () => boolean;
  readonly browserQuoteTarget: () => ComposerQuoteTarget | undefined;
  readonly files: WorkbenchFilesView;
  readonly conversation: WorkbenchConversationView;
  readonly identity: WorkbenchIdentityView;
  readonly interactions: WorkbenchInteractionsView;
  readonly layout: WorkbenchLayoutView;
  readonly mainPaneController: WorkspaceSessionPaneView;
  readonly notifications: WorkbenchNotificationsView;
  readonly registration: WorkbenchRegistrationView<RegistrationContext>;
  readonly resources: WorkbenchResourcesView;
  readonly search: {
    readonly activeSegment: WorkspaceSearchSegment;
    readonly selectSegment: (segment: WorkspaceSearchSegment) => void;
    readonly sessionHistory: ReturnType<typeof createWorkspaceSessionHistorySearchService>;
    readonly sessionHistorySearchReady: boolean;
    readonly currentHistory?: ReturnType<typeof createWorkspaceSessionHistorySearchService>;
    readonly currentHistorySessionId?: string | undefined;
    readonly currentHistorySearchReady?: boolean;
    readonly currentSessionFindAvailable?: boolean;
    readonly historyScope?: WorkspaceHistorySearchScope;
    readonly selectHistoryScope?: (scope: WorkspaceHistorySearchScope) => void;
    readonly openCurrentSessionFind?: () => boolean;
  };
  readonly selection: WorkbenchSelectionView;
  readonly sessionList: WorkbenchSessionListView;
  readonly settings: {
    readonly quickPrompts: readonly QuickPrompt[];
    readonly quickPromptsLoading: boolean;
    readonly quickPromptsFailed: boolean;
    readonly refreshQuickPrompts: () => Promise<void>;
  };
  readonly terminal: WorkbenchTerminalView;
}
