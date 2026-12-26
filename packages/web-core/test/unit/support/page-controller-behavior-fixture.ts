import type { MessageSubmissionSource } from '../../../src/service/workbench-session-message-service.js';
import { afterEach, beforeEach, vi } from 'vitest';
import { computed, defineComponent, h, ref, type Ref } from 'vue';
import { createWorkbenchPageController } from '../../../src/service/workbench-page-controller.js';
import { createWorkbenchNavigationService } from '../../../src/service/workbench-navigation-service.js';
import type { WorkbenchView } from '../../../src/util/workbench-route.js';
import type { SettingsSection } from '../../../src/model/settings.js';
import type { createWorkbenchLiveService } from '../../../src/service/workbench-live-service.js';
import type { createWorkspaceWatchService } from '../../../src/service/workspace-watch-service.js';
import type { WorkspaceSessionPaneServices } from '../../../src/service/workspace-session-pane-controller.js';
import type { installWorkbenchPageLifecycle } from '../../../src/service/workbench-page-lifecycle-service.js';
import type { createAdminAuthService } from '../../../src/service/admin-auth-service.js';
import type { createWorkbenchNotificationService } from '../../../src/service/workbench-notification-service.js';
import type { PwaApplicationService } from '../../../src/service/pwa-application-service.js';
import type { NodeSummary } from '../../../src/model/node.js';
import type {
  NodeWorkbenchManifest,
  Session,
  Workspace,
  WorkspaceTarget
} from '../../../src/model/workbench.js';
import { renderComponent } from './component-renderer.js';
vi.mock('@novnc/novnc', () => ({ default: class extends EventTarget {} }));

const captured = vi.hoisted(() => ({
  completion: undefined as WorkspaceSessionPaneServices['completion'] | undefined,
  paneConstruction: [] as {
    workspace: Workspace | undefined;
    ready: boolean;
    revision: number;
    connected: boolean;
  }[],
  live: undefined as Parameters<typeof createWorkbenchLiveService>[0] | undefined,
  liveConnection: undefined as ReturnType<typeof createWorkbenchLiveService> | undefined,
  useRealWatches: false,
  workspaceWatch: undefined as Parameters<typeof createWorkspaceWatchService>[0] | undefined,
  lifecycle: undefined as Parameters<typeof installWorkbenchPageLifecycle>[0] | undefined,
  authenticated: undefined as
    Parameters<typeof createAdminAuthService>[0]['onAuthenticated'] | undefined,
  signedOut: undefined as Parameters<typeof createAdminAuthService>[0]['onSignedOut'] | undefined,
  accountChanged: undefined as Parameters<typeof createAdminAuthService>[0]['onAccountChanged'],
  notificationOptions: undefined as Parameters<typeof createWorkbenchNotificationService>[1],
  waitForReady: vi.fn(async () => true),
  connectLive: vi.fn(),
  startWorkspace: vi.fn(async () => undefined),
  restartWorkspace: vi.fn(async () => undefined),
  seedNodes: undefined as ((nodes: NodeSummary[]) => Promise<void>) | undefined,
  seedManifest: undefined as ((manifest: NodeWorkbenchManifest) => Promise<void>) | undefined,
  setTarget: undefined as ((target: WorkspaceTarget | undefined) => void) | undefined,
  setSession: undefined as ((id: string | undefined) => void) | undefined,
  setDraft: undefined as ((open: boolean) => void) | undefined,
  setSessions: undefined as ((sessions: readonly Session[]) => void) | undefined,
  setWorkspaces: undefined as ((workspaces: readonly Workspace[]) => void) | undefined,
  workspaceSelection: undefined as
    | ReturnType<
        typeof import('../../../src/service/workbench-workspace-selection-service.js').createWorkbenchWorkspaceSelectionService
      >
    | undefined,
  capability: undefined as
    | ReturnType<
        typeof import('../../../src/service/workbench-capability-service.js').createWorkbenchCapabilityService
      >
    | undefined,
  notificationService: undefined as
    ReturnType<typeof createWorkbenchNotificationService> | undefined,
  tree: undefined as
    | ReturnType<
        typeof import('../../../src/service/workspace-tree-service.js').createWorkspaceTreeService
      >
    | undefined,
  tabs: undefined as
    | ReturnType<
        typeof import('../../../src/service/workspace-tab-service.js').createWorkspaceTabService
      >
    | undefined,
  tools: undefined as
    | ReturnType<
        typeof import('../../../src/service/workspace-file-tools-controller.js').createWorkspaceFileToolsController
      >
    | undefined,
  entities: undefined as
    | ReturnType<
        typeof import('../../../src/service/workbench-entity-controller.js').createWorkbenchEntityController
      >
    | undefined,
  standaloneOpen: undefined as
    | ((
        intent: import('../../../src/service/standalone-file-window-service.js').StandaloneFileOpenIntent
      ) => Promise<void>)
    | undefined,
  histories: [] as { pending: Ref<boolean> }[],
  submissionAvailable: [] as ((source: MessageSubmissionSource) => boolean)[]
}));
vi.mock('../../../src/service/workspace-session-pane-controller.js', async (original) => {
  const module =
    await original<typeof import('../../../src/service/workspace-session-pane-controller.js')>();
  return {
    ...module,
    createWorkspaceSessionPane: (...args: Parameters<typeof module.createWorkspaceSessionPane>) => {
      const owner = module.createWorkspaceSessionPane(...args);
      return {
        ...owner,
        connect: (
          services: WorkspaceSessionPaneServices,
          location: Parameters<typeof owner.connect>[1]
        ) => {
          // Constructors may inspect supplied state, without reading later page aggregates.
          captured.completion = services.completion;
          captured.paneConstruction.push({
            workspace: services.selectedWorkspace.value,
            ready: services.completion.ready.value,
            revision: services.workspaceRevision(),
            connected: services.watchConnection.connected()
          });
          void services.completion.host.value;
          return owner.connect(services, location);
        }
      };
    }
  };
});
vi.mock('../../../src/service/workbench-session-message-service.js', async (original) => {
  const module =
    await original<typeof import('../../../src/service/workbench-session-message-service.js')>();
  return {
    ...module,
    createWorkbenchSessionMessageService: (
      options: Parameters<typeof module.createWorkbenchSessionMessageService>[0]
    ) => {
      captured.submissionAvailable.push(options.submissionAvailable!);
      return module.createWorkbenchSessionMessageService(options);
    }
  };
});
vi.mock('../../../src/service/workbench-session-history-mutation-service.js', async (original) => {
  const module =
    await original<
      typeof import('../../../src/service/workbench-session-history-mutation-service.js')
    >();
  return {
    ...module,
    createWorkbenchSessionHistoryMutationService: (
      ...args: Parameters<typeof module.createWorkbenchSessionHistoryMutationService>
    ) => {
      const history = module.createWorkbenchSessionHistoryMutationService(...args);
      const pending = ref(false);
      captured.histories.push({ pending });
      return { ...history, pending: computed(() => pending.value || history.pending.value) };
    }
  };
});
vi.mock('../../../src/service/standalone-file-bootstrap-controller.js', async (original) => {
  const module =
    await original<typeof import('../../../src/service/standalone-file-bootstrap-controller.js')>();
  return {
    ...module,
    createStandaloneFileBootstrapController: (
      input: Parameters<typeof module.createStandaloneFileBootstrapController>[0]
    ) =>
      module.createStandaloneFileBootstrapController({
        ...input,
        open: (intent) => captured.standaloneOpen?.(intent) ?? input.open(intent)
      })
  };
});
vi.mock('../../../src/service/workspace-tree-service.js', async (original) => {
  const module = await original<typeof import('../../../src/service/workspace-tree-service.js')>();
  return {
    ...module,
    createWorkspaceTreeService: (...args: Parameters<typeof module.createWorkspaceTreeService>) =>
      (captured.tree = module.createWorkspaceTreeService(...args))
  };
});
vi.mock('../../../src/service/workspace-tab-service.js', async (original) => {
  const module = await original<typeof import('../../../src/service/workspace-tab-service.js')>();
  return {
    ...module,
    createWorkspaceTabService: (...args: Parameters<typeof module.createWorkspaceTabService>) =>
      (captured.tabs = module.createWorkspaceTabService(...args))
  };
});
vi.mock('../../../src/service/workspace-file-tools-controller.js', async (original) => {
  const module =
    await original<typeof import('../../../src/service/workspace-file-tools-controller.js')>();
  return {
    ...module,
    createWorkspaceFileToolsController: (
      ...args: Parameters<typeof module.createWorkspaceFileToolsController>
    ) => (captured.tools = module.createWorkspaceFileToolsController(...args))
  };
});
vi.mock('../../../src/service/workbench-entity-controller.js', async (original) => {
  const module =
    await original<typeof import('../../../src/service/workbench-entity-controller.js')>();
  return {
    ...module,
    createWorkbenchEntityController: (
      ...args: Parameters<typeof module.createWorkbenchEntityController>
    ) => (captured.entities = module.createWorkbenchEntityController(...args))
  };
});
vi.mock('../../../src/service/workbench-capability-service.js', async (original) => {
  const module =
    await original<typeof import('../../../src/service/workbench-capability-service.js')>();
  return {
    ...module,
    createWorkbenchCapabilityService: (
      options: Parameters<typeof module.createWorkbenchCapabilityService>[0]
    ) => {
      let nodes: NodeSummary[] | undefined;
      let manifest: NodeWorkbenchManifest | undefined;
      const service = module.createWorkbenchCapabilityService({
        ...options,
        request: async <T>(path: string, init?: RequestInit): Promise<T> => {
          if (path === '/api/nodes' && nodes !== undefined) return { nodes } as T;
          if (path.endsWith('/workbench-capabilities') && manifest !== undefined)
            return { manifest } as T;
          return options.request<T>(path, init);
        }
      });
      captured.capability = service;
      captured.seedNodes = async (value) => {
        nodes = value;
        try {
          await service.refreshNodes();
        } finally {
          nodes = undefined;
        }
      };
      captured.seedManifest = async (value) => {
        manifest = value;
        try {
          await service.refreshNodeManifest(options.workspaceTarget.value?.nodeId ?? 'node-a');
        } finally {
          manifest = undefined;
        }
      };
      captured.setWorkspaces = service.replaceWorkspaces;
      return service;
    }
  };
});
vi.mock('../../../src/service/workbench-workspace-selection-service.js', async (original) => {
  const module =
    await original<
      typeof import('../../../src/service/workbench-workspace-selection-service.js')
    >();
  return {
    ...module,
    createWorkbenchWorkspaceSelection: () => {
      const state = module.createWorkbenchWorkspaceSelectionState();
      captured.setTarget = (target) => {
        state.setTarget(target);
        captured.capability?.selectNode(target?.nodeId);
      };
      return {
        target: state.target,
        currentSelectionRevision: state.currentSelectionRevision,
        connect: (options: Parameters<typeof module.createWorkbenchWorkspaceSelectionService>[0]) =>
          (captured.workspaceSelection = module.createWorkbenchWorkspaceSelectionService(
            {
              ...options,
              workspaceTarget: state.target,
              setWorkspaceTarget: state.setTarget
            },
            state
          ))
      };
    }
  };
});
vi.mock('../../../src/service/workbench-session-selection-service.js', async (original) => {
  const module =
    await original<typeof import('../../../src/service/workbench-session-selection-service.js')>();
  return {
    ...module,
    createWorkbenchSessionSelection: (
      ...args: Parameters<typeof module.createWorkbenchSessionSelection>
    ) => {
      const selection = module.createWorkbenchSessionSelection(...args);
      captured.setSession = selection.setSession;
      captured.setDraft = selection.setDraftOpen;
      return selection;
    }
  };
});
vi.mock('../../../src/service/workspace-session-service.js', async (original) => {
  const module =
    await original<typeof import('../../../src/service/workspace-session-service.js')>();
  return {
    ...module,
    createWorkspaceSessionService: (
      ...args: Parameters<typeof module.createWorkspaceSessionService>
    ) => {
      const discovery = module.createWorkspaceSessionService(...args);
      captured.setSessions = discovery.projection.replaceAll;
      return discovery;
    }
  };
});
vi.mock('../../../src/service/workbench-notification-service.js', async (original) => {
  const actual =
    await original<typeof import('../../../src/service/workbench-notification-service.js')>();
  return {
    ...actual,
    createWorkbenchNotificationService: (
      ...args: Parameters<typeof actual.createWorkbenchNotificationService>
    ) => {
      captured.notificationOptions = args[1];
      const service = actual.createWorkbenchNotificationService(...args);
      captured.notificationService = service;
      return service;
    }
  };
});
vi.mock('../../../src/service/workspace-watch-service.js', async (original) => {
  const actual = await original<typeof import('../../../src/service/workspace-watch-service.js')>();
  return {
    ...actual,
    createWorkspaceWatchService: (
      options: Parameters<typeof actual.createWorkspaceWatchService>[0]
    ) => {
      captured.workspaceWatch = options;
      return actual.createWorkspaceWatchService(options);
    }
  };
});
vi.mock('../../../src/service/workbench-live-service.js', async (original) => {
  const actual = await original<typeof import('../../../src/service/workbench-live-service.js')>();
  return {
    createWorkbenchLiveService: (options: Parameters<typeof createWorkbenchLiveService>[0]) => {
      if (captured.useRealWatches) {
        captured.live = options;
        return (captured.liveConnection = actual.createWorkbenchLiveService({
          ...options,
          canConnect: () => true
        }));
      }
      const connected = ref(false);
      captured.live = {
        ...options,
        onReady: (id, resumed) => {
          connected.value = true;
          options.onReady?.(id, resumed);
        },
        onDisconnected: () => {
          connected.value = false;
          options.onDisconnected?.();
        }
      };
      return {
        connected,
        waitForReady: captured.waitForReady,
        restore: vi.fn(),
        connect: captured.connectLive,
        probe: vi.fn(),
        reconnect: vi.fn(),
        close: vi.fn(),
        sendDirect: vi.fn(),
        sendTerminalDirect: vi.fn()
      };
    }
  };
});
vi.mock('../../../src/service/workbench-page-lifecycle-service.js', () => ({
  installWorkbenchPageLifecycle: (options: Parameters<typeof installWorkbenchPageLifecycle>[0]) => {
    captured.lifecycle = options;
  }
}));
vi.mock('../../../src/service/conversation-watch-coordinator.js', async (original) => {
  const actual =
    await original<typeof import('../../../src/service/conversation-watch-coordinator.js')>();
  return {
    ...actual,
    createConversationWatchCoordinator: (
      ...args: Parameters<typeof actual.createConversationWatchCoordinator>
    ) => {
      const coordinator = actual.createConversationWatchCoordinator(...args);
      return captured.useRealWatches
        ? coordinator
        : {
            ...coordinator,
            startWorkspace: captured.startWorkspace,
            restartWorkspace: captured.restartWorkspace
          };
    }
  };
});
vi.mock('../../../src/service/admin-auth-service.js', async (original) => {
  const module = await original<typeof import('../../../src/service/admin-auth-service.js')>();
  return {
    ...module,
    createAdminAuthService: (options: Parameters<typeof module.createAdminAuthService>[0]) => {
      captured.authenticated = options.onAuthenticated;
      captured.signedOut = options.onSignedOut;
      captured.accountChanged = options.onAccountChanged;
      return module.createAdminAuthService(options);
    }
  };
});

export const mounted: ReturnType<typeof renderComponent>[] = [];

export const node: NodeSummary = {
  id: 'node-a',
  displayName: 'Fixture node',
  registeredAddress: 'fixture.invalid',
  platform: 'linux',
  architecture: 'x64',
  nodeAppVersion: '0.10.1',
  nodeVersion: '24',
  connected: true,
  disabled: false,
  capabilities: {}
};
beforeEach(() => {
  vi.clearAllMocks();
  captured.standaloneOpen = undefined;
  captured.histories.length = 0;
  captured.submissionAvailable.length = 0;
  captured.paneConstruction.length = 0;
  captured.waitForReady.mockResolvedValue(true);
  const location = Object.assign(new URL('https://console.example.test/console'), {
    reload: vi.fn()
  });
  const storage = { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('location', location);
  vi.stubGlobal('history', { state: null, replaceState: vi.fn() });
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location,
      history,
      get localStorage() {
        return globalThis.localStorage;
      },
      get sessionStorage() {
        return globalThis.sessionStorage;
      },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    })
  );
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), {
      visibilityState: 'visible',
      hasFocus: () => true,
      documentElement: { dataset: {}, style: { setProperty() {} } }
    })
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () => new Response(JSON.stringify({ nodes: [], notifications: [], recentRuns: [] }))
    )
  );
});
afterEach(() => {
  captured.lifecycle?.disposeWebVersionUpdateCheck();
  for (const view of mounted.splice(0)) view.unmount();
  captured.liveConnection?.close();
  captured.liveConnection = undefined;
  captured.useRealWatches = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

export function controller(
  pwaApplication?: PwaApplicationService,
  initialView: WorkbenchView = 'nodes'
) {
  const navigation = createWorkbenchNavigationService<WorkbenchView, SettingsSection, string>({
    initialView,
    initialSettingsSection: 'account',
    initialManagementSection: 'custom-system',
    opensMobileSidebar: (view) => view !== 'conversations'
  });
  const management = {
    items: vi.fn(() => [
      { id: 'custom-nodes', labelKey: 'navigation.nodeManagement', icon: 'node' as const }
    ])
  };
  let page!: ReturnType<typeof createWorkbenchPageController>;
  mounted.push(
    renderComponent(
      defineComponent({
        setup() {
          page = createWorkbenchPageController({
            navigation,
            management,
            systemManagementSection: 'custom-system',
            nodeManagementSection: 'custom-nodes',
            webVersion: '9.8.7-fixture',
            ...(pwaApplication === undefined ? {} : { pwaApplication })
          });
          return () => h('div');
        }
      })
    )
  );
  captured.accountChanged?.(1);
  return { page, navigation, management };
}
export { captured };
