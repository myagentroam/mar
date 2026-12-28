import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { computed, createSSRApp, h, nextTick, shallowReactive, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import Surface from '../../src/view/workbench/WorkbenchSurface.vue?unit-render';
import SessionPane from '../../src/view/workbench/WorkspaceSessionPane.vue?unit-render';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';
import {
  i18n,
  localePreferenceService,
  translate
} from '../../src/service/locale-preference-service.js';
import { createConversationStateService } from '../../src/service/conversation-state-service.js';
import { createConversationScrollService } from '../../src/service/conversation-scroll-service.js';
import type { ScopedHttpService } from '../../src/service/scoped-http-service.js';
import { createWorkbenchAnchoredHistory } from '../../src/service/workbench-anchored-history-service.js';
import type { WorkbenchSelectionView } from '../../src/service/workbench-session-selection-service.js';
import { createWorkspaceFileToolsController } from '../../src/service/workspace-file-tools-controller.js';
import { createWorkspaceSessionHistorySearchService } from '../../src/service/workspace-session-history-search-service.js';
import { ApiError } from '../../src/util/api-error.js';

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '28px' }));
});
afterAll(() => vi.unstubAllGlobals());

vi.mock('../../src/service/mobile-surface-focus-service.js', () => ({
  createMobileSurfaceFocusService: () => ({ dispose: vi.fn() })
}));

const lifetime = vi.hoisted(() => ({ mounted: 0, unmounted: 0 }));
vi.mock('../../src/view/settings/SettingsContent.vue?unit-render', async () => {
  const { defineComponent, h } = await import('vue');
  return { __esModule: true, default: defineComponent(() => () => h('settings-fixture')) };
});
vi.mock('../../src/view/conversation/ConversationWorkspacePage.vue?unit-render', async () => {
  const { defineComponent, h } = await import('vue');
  return { default: defineComponent(() => () => h('hosted-fixture')) };
});
vi.mock('../../src/service/management-composition.js', async () => {
  const { defineComponent, h } = await import('vue');
  const component = defineComponent({
    emits: ['extensionChanged'],
    setup:
      (_, { emit }) =>
      () =>
        h(
          'button',
          { 'data-testid': 'extension', onClick: () => emit('extensionChanged') },
          'Change extension'
        )
  });
  return {
    useManagementComposition: () => ({
      resolve: () => ({ id: 'system', component, props: () => ({}) })
    })
  };
});
vi.mock('../../src/view/workbench/WorkbenchHeader.vue?unit-render', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      setup:
        (_, { slots }) =>
        () =>
          h('header', slots['workspace-tabs']?.())
    })
  };
});
vi.mock('../../src/view/workspace/WorkspaceTabs.vue?unit-render', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      setup:
        (_, { attrs }) =>
        () =>
          h('tab-strip', attrs)
    })
  };
});
vi.mock('../../src/view/workspace/WorkspaceRegistrationPicker.vue?unit-render', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      props: ['nodeReady', 'selectedPath'],
      setup: (props) => () => h('registration-picker', props)
    })
  };
});
vi.mock('../../src/view/automation/AutomationsPanel.vue?unit-render', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      emits: ['openTarget'],
      setup:
        (_, { emit }) =>
        () =>
          h('button', {
            'data-testid': 'scheduled-run',
            onClick: () =>
              emit('openTarget', {
                nodeId: 'node',
                workspaceId: 'one',
                sessionId: 'session'
              })
          })
    })
  };
});
vi.mock('../../src/view/terminal/TerminalDock.vue?unit-render', async () => {
  const { defineComponent, h, onMounted, onUnmounted } = await import('vue');
  return {
    default: defineComponent({
      props: ['errorMessage'],
      setup: (props, { attrs }) => {
        onMounted(() => lifetime.mounted++);
        onUnmounted(() => lifetime.unmounted++);
        return () => h('terminal-fixture', { ...attrs, ...props });
      }
    })
  };
});

vi.mock('../../src/view/workspace/WorkspaceSessionList.vue?unit-render', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/workspace/FileTypeIcon.vue?unit-render', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/workspace/WorkspaceFileWorkbench.vue?unit-render', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/conversation/ConversationHeader.vue?unit-render', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/conversation/ConversationScroll.vue?unit-render', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/composer/ConversationComposer.vue?unit-render', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    default: defineComponent({
      props: [
        'placeholder',
        'readonly',
        'loading',
        'working',
        'workingLabel',
        'workingBusy',
        'elapsedLabel',
        'connectionLabel'
      ],
      setup: (props) => () => h('composer-fixture', { ...props })
    })
  };
});

type FileTools = ReturnType<typeof createWorkspaceFileToolsController>;
function pageFixture() {
  const tabs = ['one', 'two'].map((id) => ({
    id,
    nodeId: 'node',
    workspaceId: id,
    label: id,
    lastActiveAt: 1
  }));
  const mainPane = {
    registerShortcuts: () => () => undefined,
    conversation: createConversationStateService(vi.fn()),
    scroll: createConversationScrollService(),
    draft: { input: ref(''), skillTokens: ref([]), references: ref([]) },
    attachments: { attachments: ref([]) },
    draggingAttachments: ref(false),
    queue: {
      startEditing: vi.fn(),
      finishEditing: vi.fn(),
      editingQueueItemId: ref(),
      editingContent: ref(''),
      draggingQueueItemId: ref()
    },
    setInputFocus: vi.fn(),
    setRangeEditor: vi.fn()
  };
  const page = {
    browser: { destination: ref(undefined), clearDestination: vi.fn() },
    browserCapability: () => undefined,
    browserConnectionReady: () => false,
    application: shallowReactive({
      view: 'nodes',
      managementSection: 'overview',
      workPromptCompletion: { enabled: false },
      workspaceWatchTopicStatus: {}
    }),
    aside: shallowReactive({
      setAsideSurfaceVisible: vi.fn(),
      setAsideLayoutFit: vi.fn(),
      asideViewMode: () => 'compact' as const,
      asideWidth: () => 320,
      terminalTabOpen: () => true,
      asideState: {
        tools: ['terminal'],
        sessions: [],
        terminalOpen: true,
        active: { kind: 'tool', id: 'terminal' }
      },
      asideSessionMetadata: []
    }),
    layout: shallowReactive({
      mobileViewport: false,
      sidebarCollapsed: false,
      mobileWorkspaceSurface: 'conversation'
    }),
    settings: shallowReactive({
      settingsSection: 'account',
      settingsItems: [],
      managementItems: []
    }),
    identity: shallowReactive({ loading: false, admin: {}, refreshAdmin: vi.fn() }),
    conversation: {
      conversationWorkspace: {
        snapshot: ref(undefined),
        conversations: ref([]),
        selectedNodeId: ref(undefined),
        selectedConversationId: ref(undefined)
      }
    },
    selection: shallowReactive({
      workspaceTarget: { nodeId: 'node', workspaceId: 'one' },
      openSession: vi.fn(),
      workspaceTabs: tabs,
      strip: { directory: 'nodes', tabs, activeId: 'one' },
      activeWorkspaceTabId: 'one',
      workspaceStartupStatus: 'ready' as 'loading' | 'failed' | 'ready',
      workspaceSelectionLoading: false,
      workspaceTabNodeLabel: () => 'Node'
    }),
    resources: shallowReactive({
      workspaceHost: { connected: false },
      selectedWorkspace: undefined as { kind: string } | undefined,
      nodeManifest: undefined as object | undefined,
      nodeManifestLoading: false,
      nodeLabel: () => 'Node',
      workspaceDirectAvailable: () => false,
      workspaceDirectDescription: () => undefined,
      nodes: []
    }),
    notifications: {
      workspaceRunActivity: (_nodeId: string, _workspaceId: string) => undefined,
      workspaceUnreadKind: (_nodeId: string, _workspaceId: string) => undefined
    },
    terminal: shallowReactive({
      terminalReady: true,
      terminalDocks: new Map(),
      openNodeStream: vi.fn()
    }),
    registration: shallowReactive({
      workspaceRegistrationNodeId: undefined as string | undefined,
      workspaceRegistrationReady: false,
      selectedWorkspaceDirectoryPath: ''
    }),
    files: shallowReactive({ filesReady: false, contentSearchReady: false }) as {
      filesReady: boolean;
      contentSearchReady: boolean;
      workspaceGit: FileTools['git'];
      workspaceSearch: FileTools['search'];
      workspaceFiles: FileTools['files'];
    },
    search: shallowReactive({
      activeSegment: 'files',
      selectSegment: vi.fn(),
      sessionHistorySearchReady: false,
      sessionHistory: createWorkspaceSessionHistorySearchService({
        workspace: ref(undefined),
        ready: ref(false),
        http: { request: vi.fn() } as unknown as ScopedHttpService
      })
    }),
    interactions: { notice: vi.fn() },
    sessionList: { sessions: [] },
    _test: shallowReactive({
      mainPane,
      tools: undefined as ReturnType<typeof createWorkspaceFileToolsController> | undefined,
      historyReady: false,
      composerSessionOpen: false,
      composerRunner: '',
      composerInputDisabled: false,
      composerWorking: false,
      conversationTurns: [],
      onBranch: vi.fn(),
      http: { request: () => new Promise(() => {}) } as ScopedHttpService
    }),
    mainPaneController: undefined as unknown
  };
  const tools = createWorkspaceFileToolsController({
    target: computed(() => page.selection.workspaceTarget),
    http: { request: (...args) => page._test.http.request(...args) },
    workspacePath: () => '/workspace',
    workspaceKind: () => page.resources.selectedWorkspace?.kind,
    workbench: { invalidateDeletedSelection: vi.fn(), openToolIntent: vi.fn() },
    updateBranch: (...args) => page._test.onBranch(...args),
    queueUploads: vi.fn(),
    notice: vi.fn(),
    errorMessage: String,
    cache: () => ({ isActive: () => true, updateSearch: vi.fn(), view: () => ({}) }) as never,
    visible: () => page.application.view === 'nodes' && page.aside.asideState !== undefined,
    activeTool: () =>
      page.aside.asideState?.active?.kind === 'tool' ? page.aside.asideState.active.id : undefined,
    ready: () => page.files.filesReady === true,
    searchReady: () => page.files.contentSearchReady === true,
    isGit: () => page.resources.selectedWorkspace?.kind === 'GIT_WORKSPACE',
    historySupported: () =>
      page._test.historyReady === true &&
      (page.resources.nodeManifest as { git?: { supportsHistory?: boolean } } | undefined)?.git
        ?.supportsHistory !== false,
    workspace: () =>
      page.resources.selectedWorkspace === undefined
        ? undefined
        : ({ path: '/workspace', ...page.resources.selectedWorkspace } as never),
    updateWorkspace: vi.fn()
  });
  Object.assign(page._test, { tools, historyReady: false });
  Object.assign(page.files, {
    workspaceFiles: tools.files,
    workspaceGit: tools.git,
    workspaceSearch: tools.search,
    mountSurface: tools.mountSurface,
    unmountSurface: tools.unmountSurface,
    setWorkspaceFilesPanel: tools.setFilesPanel,
    setWorkspaceSearchPanel: tools.setSearchPanel
  });
  return page;
}

function extendPage(
  page: ReturnType<typeof pageFixture>,
  groups: Record<string, Record<string, unknown>>
) {
  for (const [name, values] of Object.entries(groups))
    Object.assign((page as Record<string, object>)[name]!, values);
  return page;
}

function inactiveAnchoredHistory(scroll: ReturnType<typeof createConversationScrollService>) {
  return createWorkbenchAnchoredHistory({
    workspaceTarget: ref(undefined),
    sessionId: ref(undefined),
    request: vi.fn(),
    sessionPathId: (id) => id,
    scroll,
    clearCachedReading: vi.fn(),
    refreshLatest: vi.fn(),
    errorMessage: String
  });
}

function installTerminalWorkspace(page: ReturnType<typeof pageFixture>) {
  extendPage(page, {
    resources: {
      workspaceKindLabel: () => '',
      workspaceBranchLabel: () => '',
      selectedWorkspace: { id: 'one', kind: 'DIRECTORY', path: '/workspace' }
    }
  });
  page.resources.workspaceHost = { connected: true };
  installMainPane(page);
}
function installMainPane(page: ReturnType<typeof pageFixture>): void {
  Object.assign(page, {
    mainPaneController: {
      state: {
        ...page._test.mainPane,
        workspaceTarget: ref(page.selection.workspaceTarget),
        skillTokens: { remove: vi.fn() }
      },
      presentation: { composerSessionOpen: ref(false), sessionPaneOpen: ref(false) },
      configuration: {},
      runner: {},
      references: {},
      interactions: { registerShortcuts: () => () => undefined },
      currentSessionQueue: { items: [], paused: false },
      submitting: ref(false),
      canInterrupt: ref(false),
      performance: { current: ref(undefined) },
      conversationWindow: { paging: { olderHistoryError: ref(undefined) } },
      anchoredHistory: inactiveAnchoredHistory(page._test.mainPane.scroll),
      selectedSessionId: ref(undefined),
      draftOpen: ref(false),
      nodeManifest: ref(undefined),
      status: { manifestLoading: ref(false) },
      loading: ref(false),
      mobileViewport: ref(false),
      completion: ref(undefined),
      sessionContextKey: ref('main'),
      attachmentInput: { bindings: () => ({}) }
    }
  });
}

describe('Workbench surface composition behavior', () => {
  it.each([false, true])(
    'opens the session linked from a scheduled execution in Work (mobile=%s)',
    async (mobileViewport) => {
      const page = extendPage(pageFixture(), {
        application: { view: 'automations', scheduleLocation: { section: 'history' } },
        layout: { mobileViewport },
        selection: { workspaceStartupStatus: 'loading' }
      });
      installMainPane(page);
      const openSessionGroupTarget = vi.fn(async () => {
        page.application.view = 'nodes';
      });
      extendPage(page, { selection: { openSessionGroupTarget } });
      const view = renderComponent(Surface, { page });
      try {
        await trigger(
          view.findAll('button').find((node) => node.props['data-testid'] === 'scheduled-run')!,
          'onClick'
        );
        await flushComponent();
        expect(openSessionGroupTarget).toHaveBeenCalledExactlyOnceWith({
          nodeId: 'node',
          workspaceId: 'one',
          sessionId: 'session'
        });
        expect(
          view.findAll('button').some((node) => node.props['data-testid'] === 'scheduled-run')
        ).toBe(false);
      } finally {
        view.unmount();
      }
    }
  );
  it.each([false, true])(
    'hides Workspace Tab markers while offline without clearing unread state (mobile=%s)',
    async (mobileViewport) => {
      const nodes = shallowReactive([
        { id: 'node', connected: true },
        { id: 'other-node', connected: true }
      ]);
      const activeRun = ref(true);
      const page = extendPage(pageFixture(), {
        application: { networkUnavailable: false },
        layout: { mobileViewport },
        resources: { nodes },
        notifications: {
          workspaceRunActivity: (nodeId: string, workspaceId: string) =>
            activeRun.value && workspaceId === (nodeId === 'node' ? 'one' : 'other')
              ? nodeId === 'node'
                ? 'running'
                : 'transitioning'
              : undefined,
          workspaceUnreadKind: (nodeId: string, workspaceId: string) =>
            workspaceId === (nodeId === 'node' ? 'one' : 'other') ? 'urgent' : undefined
        }
      });
      const view = renderComponent(Surface, { page });
      try {
        const tabProps = () =>
          view.findAll('tab-strip')[0]!.props as {
            'run-activity': typeof page.notifications.workspaceRunActivity;
            'unread-kind': typeof page.notifications.workspaceUnreadKind;
          };
        const activity = (nodeId: string, workspaceId: string) =>
          tabProps()['run-activity'](nodeId, workspaceId);
        const unread = (nodeId: string, workspaceId: string) =>
          tabProps()['unread-kind'](nodeId, workspaceId);
        expect(activity('node', 'one')).toBe('running');
        expect(activity('node', 'two')).toBeUndefined();
        expect(activity('other-node', 'other')).toBe('transitioning');
        expect(activity('unknown-node', 'other')).toBeUndefined();
        expect(unread('node', 'one')).toBe('urgent');
        expect(unread('node', 'two')).toBeUndefined();
        expect(unread('other-node', 'other')).toBe('urgent');
        expect(unread('unknown-node', 'other')).toBeUndefined();

        Object.assign(page.application, { networkUnavailable: true });
        await nextTick();
        expect(activity('node', 'one')).toBeUndefined();
        expect(activity('other-node', 'other')).toBeUndefined();
        expect(nodes[0]!.connected).toBe(true);
        expect(page.notifications.workspaceRunActivity('node', 'one')).toBe('running');
        expect(unread('node', 'one')).toBeUndefined();
        expect(unread('other-node', 'other')).toBeUndefined();
        expect(page.notifications.workspaceUnreadKind('node', 'one')).toBe('urgent');

        Object.assign(page.application, { networkUnavailable: false });
        nodes[0] = { id: 'node', connected: false };
        await nextTick();
        expect(activity('node', 'one')).toBeUndefined();
        expect(activity('other-node', 'other')).toBe('transitioning');
        expect(unread('node', 'one')).toBeUndefined();
        expect(unread('other-node', 'other')).toBe('urgent');

        nodes[0] = { id: 'node', connected: true };
        await nextTick();
        expect(activity('node', 'one')).toBe('running');
        activeRun.value = false;
        await nextTick();
        expect(activity('node', 'one')).toBeUndefined();
        expect(unread('node', 'one')).toBe('urgent');
      } finally {
        view.unmount();
      }
    }
  );

  it.each(['zh-CN', 'en-US'] as const)(
    'shows the correct unavailable Files reason without requests in %s',
    async (locale) => {
      const preference = localePreferenceService();
      const previousLocale = preference.locale.value;
      preference.setLocale(locale);
      const list = vi.fn();
      const page = extendPage(pageFixture(), {
        resources: {
          workspaceHost: { connected: false },
          selectedWorkspace: { kind: 'DIRECTORY' },
          workspaceKindLabel: () => '',
          workspaceBranchLabel: () => '',
          nodeManifest: undefined as object | undefined,
          nodeManifestLoading: false,
          selectedWorkspaceBranch: undefined
        },
        files: { filesReady: false, contentSearchReady: false, workspaceFileWorkbench: {} },
        aside: {
          asideState: { tools: ['files'], sessions: [], active: { kind: 'tool', id: 'files' } }
        },
        application: { workPromptCompletion: { enabled: false }, workspaceWatchTopicStatus: {} }
      });
      page._test.http = { request: list } as unknown as ScopedHttpService;
      installMainPane(page);
      const savedWindow = globalThis.window;
      vi.stubGlobal('window', undefined);
      try {
        async function renderUnavailable() {
          const app = createSSRApp({ render: () => h(Surface, { page } as never) });
          app.use(i18n);
          app.directive('tooltip', {});
          return renderToString(app);
        }
        const offline = await renderUnavailable();
        expect(offline).toContain(translate('common.nodeOfflineRetry'));
        expect(offline).not.toContain('workspace-tool-unavailable');
        // Keep the disconnected tree behind the inert Aside without issuing reads.
        expect(offline).toContain('role="tree"');
        expect(offline).toMatch(/<div(?=[^>]*class="workspace-aside")(?=[^>]*inert)/u);
        page.resources.workspaceHost = { connected: true };
        page.resources.nodeManifestLoading = true;
        for (const tool of ['files', 'search', 'changes', 'history']) {
          page.aside.asideState = {
            tools: [tool],
            sessions: [],
            terminalOpen: false,
            active: { kind: 'tool', id: tool }
          };
          const loading = await renderUnavailable();
          expect(loading).toContain(translate('generated.workspaceInspector.loading'));
          expect(loading).toMatch(
            /<p[^>]*workspace-tool-loading[^>]*role="status"[^>]*>\s*<svg[^>]*data-mar-icon="loading-action"/u
          );
          expect(loading).not.toContain('role="tree"');
          page.resources.nodeManifestLoading = false;
          page.resources.nodeManifest = {};
          const unknown = await renderUnavailable();
          expect(unknown).not.toContain('workspace-tool-unavailable');
          expect(unknown).not.toContain('role="tree"');
          page.resources.nodeManifest = {
            files: { available: false, reasonCode: 'FILES_UNSUPPORTED' }
          };
          const unsupported = await renderUnavailable();
          expect(unsupported).toContain(translate('generated.workspaceInspector.filesUnsupported'));
          page.resources.nodeManifest = {
            files: { available: false, reasonCode: 'PERMISSION_DENIED' }
          };
          expect(await renderUnavailable()).toContain(translate('errors.PERMISSION_DENIED'));
          Object.assign(page.resources.workspaceHost, { disabled: true });
          expect(await renderUnavailable()).not.toContain('workspace-tool-unavailable');
          page.resources.workspaceHost = { connected: true };
          page.resources.nodeManifest = undefined;
          page.resources.nodeManifestLoading = true;
        }
        page.aside.asideState = {
          tools: ['files'],
          sessions: [],
          terminalOpen: false,
          active: { kind: 'tool', id: 'files' }
        };
        page.resources.nodeManifestLoading = false;
        page.resources.nodeManifest = {};
        expect(await renderUnavailable()).not.toContain('workspace-tool-unavailable');
        page.resources.workspaceHost = { connected: false };
        page.resources.nodeManifest = undefined;
        expect(list).not.toHaveBeenCalled();
      } finally {
        vi.stubGlobal('window', savedWindow);
      }
      const view = renderComponent(Surface, { page });
      try {
        expect(textContent(view.root)).toContain(translate('common.nodeOfflineRetry'));
        page.resources.workspaceHost = { connected: true };
        page.resources.nodeManifestLoading = true;
        await nextTick();
        expect(textContent(view.root)).toContain(
          translate('generated.workbenchSurface.connectionOffline')
        );
        page.resources.nodeManifestLoading = false;
        page.resources.nodeManifest = {
          files: { available: false, reasonCode: 'FILES_UNSUPPORTED' }
        };
        await nextTick();
        expect(textContent(view.root)).toContain(
          translate('generated.workspaceInspector.filesUnsupported')
        );
        expect(view.findAll('tree')).toHaveLength(0);
        expect(list).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        preference.setLocale(previousLocale);
      }
    }
  );
  it('applies Changes Watch data without rereading and refreshes Run invalidations', async () => {
    const page = extendPage(pageFixture(), {
      resources: {
        workspaceHost: { connected: true },
        selectedWorkspace: { kind: 'GIT_WORKSPACE' },
        workspaceKindLabel: () => '',
        workspaceBranchLabel: () => '',
        nodeManifest: {},
        nodeManifestLoading: false,
        selectedWorkspaceBranch: undefined
      },
      files: { filesReady: true, workspaceFileWorkbench: {} },
      aside: {
        asideState: { tools: ['changes'], sessions: [], active: { kind: 'tool', id: 'changes' } }
      },
      application: { workPromptCompletion: { enabled: false }, workspaceWatchTopicStatus: {} }
    });
    installMainPane(page);
    let reads = 0;
    const http = {
      request: vi.fn(async (url: string) => {
        if (url.includes('/git/fetch')) return { fetchFailed: false, updated: false };
        reads += 1;
        return { branch: 'main', changes: [] };
      })
    } as unknown as ScopedHttpService;
    const onBranch = vi.fn(() => {
      if (reads < 5) page.resources.selectedWorkspace = { ...page.resources.selectedWorkspace! };
    });
    page._test.http = http;
    page._test.historyReady = true;
    page._test.onBranch = onBranch;
    const view = renderComponent(Surface, { page });
    try {
      await vi.waitFor(() => expect(reads).toBeGreaterThan(0));
      await flushComponent();
      expect(reads).toBe(1);
      expect(onBranch).toHaveBeenCalledOnce();
      expect(page.files.workspaceGit.changesRefreshing.value).toBe(false);
      page.files.workspaceGit.applyWatch({ branch: 'watch/main', changes: [] }, 1);
      await flushComponent();
      expect(reads).toBe(1);
      expect(page.files.workspaceGit.changes.value).toEqual({ branch: 'watch/main', changes: [] });
      page._test.tools!.invalidate('changes');
      await flushComponent();
      expect(reads).toBe(2);
    } finally {
      view.unmount();
      page.files.workspaceGit.reset();
    }
  });
  it('releases the Changes batch observer when switching Workspace without replacing the Git owner', async () => {
    let intersection: IntersectionObserverCallback | undefined;
    const disconnect = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          intersection = callback;
        }
        observe = vi.fn();
        disconnect = disconnect;
      }
    );
    const page = extendPage(pageFixture(), {
      resources: {
        workspaceHost: { connected: true },
        selectedWorkspace: { kind: 'GIT_WORKSPACE' },
        workspaceKindLabel: () => '',
        workspaceBranchLabel: () => '',
        nodeManifest: {},
        nodeManifestLoading: false,
        selectedWorkspaceBranch: undefined
      },
      files: { filesReady: true, workspaceFileWorkbench: {} },
      aside: {
        asideState: { tools: ['changes'], sessions: [], active: { kind: 'tool', id: 'changes' } }
      },
      application: { workPromptCompletion: { enabled: false }, workspaceWatchTopicStatus: {} }
    });
    installMainPane(page);
    const http = { request: () => new Promise(() => {}) } as ScopedHttpService;
    page._test.http = http;
    page._test.historyReady = true;

    page.files.workspaceGit.applyWatch(
      {
        repositories: [
          {
            repositoryPath: '',
            source: 'ROOT',
            repositoryName: 'root',
            changes: Array.from({ length: 201 }, (_, i) => ({
              path: `f${i}.ts`,
              state: 'UNSTAGED',
              change: 'MODIFIED',
              diffAvailable: true
            }))
          }
        ]
      },
      1
    );
    const git = page.files.workspaceGit;
    const reset = vi.spyOn(git, 'reset');
    const view = renderComponent(Surface, { page });
    const rows = () =>
      view
        .findAll('li')
        .filter((node) => String(node.props.class).split(/\s+/u).includes('change-entry'));
    try {
      await nextTick();
      expect(rows()).toHaveLength(100);
      expect(intersection).toBeDefined();
      intersection!(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
      await nextTick();
      expect(rows()).toHaveLength(200);
      const oldIntersection = intersection!;
      page.selection.workspaceTarget = { nodeId: 'node', workspaceId: 'two' };
      await nextTick();
      oldIntersection(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
      await nextTick();
      expect(rows()).toHaveLength(0);
      expect(disconnect).toHaveBeenCalled();
      expect(page.files.workspaceGit.changesRefreshing.value).toBe(true);
      expect(page.files.workspaceGit).toBe(git);
      expect(reset).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      page.files.workspaceGit.reset();
      vi.stubGlobal('IntersectionObserver', undefined);
    }
  });
  it('replaces the old History view on a same-tool Workspace switch without replacing Git', async () => {
    const page = extendPage(pageFixture(), {
      resources: {
        workspaceHost: { connected: true },
        selectedWorkspace: { kind: 'GIT_WORKSPACE' },
        workspaceKindLabel: () => '',
        workspaceBranchLabel: () => '',
        nodeManifest: {},
        nodeManifestLoading: false,
        selectedWorkspaceBranch: undefined
      },
      files: { filesReady: true, workspaceFileWorkbench: {} },
      aside: {
        asideState: { tools: ['history'], sessions: [], active: { kind: 'tool', id: 'history' } }
      },
      application: { workPromptCompletion: { enabled: false }, workspaceWatchTopicStatus: {} }
    });
    installMainPane(page);
    const http = { request: () => new Promise(() => {}) } as ScopedHttpService;
    page._test.http = http;
    page._test.historyReady = true;

    page.files.workspaceGit.restore({
      changes: { repositories: [] },
      historyCommits: [
        {
          hash: 'a'.repeat(40),
          parents: [],
          subject: 'A',
          authorName: 'A',
          authorEmail: 'a@example.test',
          committedAt: 1,
          refs: []
        }
      ]
    });
    const git = page.files.workspaceGit;
    const reset = vi.spyOn(git, 'reset');
    const view = renderComponent(Surface, { page });
    try {
      await nextTick();
      const historyView = () =>
        view.findAll('section').find((node) => node.props.class === 'git-history');
      const previous = historyView();
      expect(previous).toBeDefined();
      page.selection.workspaceTarget = { nodeId: 'node', workspaceId: 'two' };
      await nextTick();
      expect(historyView()).toBeDefined();
      expect(historyView()).not.toBe(previous);
      expect(page.files.workspaceGit).toBe(git);
      expect(reset).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      page.files.workspaceGit.reset();
    }
  });
  it('shows one inline error for an expired history hit', async () => {
    const notice = vi.fn();
    const page = extendPage(pageFixture(), {
      resources: {
        workspaceHost: { connected: true },
        selectedWorkspace: { id: 'one', kind: 'DIRECTORY' },
        workspaceKindLabel: () => '',
        workspaceBranchLabel: () => ''
      },
      selection: { workspaceTabLabel: () => 'Workspace' },
      application: { notice },
      aside: {
        asideState: { tools: ['search'], sessions: [], active: { kind: 'tool', id: 'search' } }
      }
    });
    const history = createWorkspaceSessionHistorySearchService({
      workspace: computed(() => page.selection.workspaceTarget),
      ready: ref(true),
      http: {
        request: vi.fn().mockResolvedValue({
          matches: [
            {
              sessionId: 'session',
              title: 'Session title',
              segmentId: 'segment',
              itemId: 'item',
              timestamp: null,
              snippet: { before: '', match: 'needle', after: '' }
            }
          ],
          nextCursor: null,
          partial: false
        })
      } as unknown as ScopedHttpService
    });
    Object.assign(page.search, {
      activeSegment: 'session-history',
      sessionHistory: history,
      sessionHistorySearchReady: true
    });
    page.selection.openSession.mockImplementation(async () => {
      throw new ApiError('SESSION_HISTORY_ANCHOR_NOT_FOUND', 'Matched message is unavailable.');
    });
    installMainPane(page);
    await history.search('needle');
    const view = renderComponent(Surface, { page });
    try {
      const hit = view
        .findAll('button')
        .find((node) => 'data-session-history-result' in node.props);
      expect(hit).toBeDefined();
      await trigger(hit!, 'onClick');
      await flushComponent();
      const error = translate('errors.SESSION_HISTORY_ANCHOR_NOT_FOUND');
      const errors = view.findAll('div').filter((node) => node.props.role === 'alert');
      expect(errors.map(textContent).filter((message) => message.includes(error))).toHaveLength(1);
      expect(notice).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it('retains a visited search panel only for the current workspace', async () => {
    const page = extendPage(pageFixture(), {
      resources: {
        workspaceHost: { connected: true },
        selectedWorkspace: { id: 'one', kind: 'DIRECTORY' },
        workspaceKindLabel: () => '',
        workspaceBranchLabel: () => ''
      },
      selection: { workspaceTabLabel: () => 'Workspace' },
      aside: {
        asideState: {
          tools: ['files', 'search'],
          sessions: [],
          active: { kind: 'tool', id: 'search' }
        }
      },
      files: { filesReady: true, contentSearchReady: true }
    });
    installMainPane(page);
    const view = renderComponent(Surface, { page });
    const search = () =>
      view.findAll('div').find((node) => node.props.class === 'workspace-search-panel');
    try {
      await flushComponent();
      const first = search();
      expect(first).toBeDefined();
      const initial = page.aside.asideState;
      page.aside.asideState = { ...initial, active: { kind: 'tool', id: 'files' } };
      await flushComponent();
      expect(search() === first).toBe(true);
      page.selection.workspaceTarget = { nodeId: 'node', workspaceId: 'two' };
      page.selection.activeWorkspaceTabId = 'two';
      await flushComponent();
      expect(search()).toBeUndefined();
      page.aside.asideState = initial;
      await flushComponent();
      expect(search()).toBeDefined();
      expect(search() === first).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it.each([
    ['search', 'aside', 'success'],
    ['search', 'aside', 'failure'],
    ['search', 'capability', 'success'],
    ['search', 'capability', 'failure'],
    ['search', 'enabled', 'success'],
    ['search', 'enabled', 'failure'],
    ['files', 'aside', 'success'],
    ['files', 'aside', 'failure'],
    ['files', 'enabled', 'success'],
    ['files', 'enabled', 'failure']
  ] as const)(
    'invalidates pending %s through the real Surface when %s changes before late %s',
    async (tool, cause, outcome) => {
      let resolve!: (value: never) => void;
      let reject!: (error: unknown) => void;
      const response = new Promise<never>((accept, fail) => {
        resolve = accept;
        reject = fail;
      });
      const failure = vi.fn();
      const page = extendPage(pageFixture(), {
        resources: {
          workspaceHost: { connected: true },
          selectedWorkspace: { id: 'one', kind: 'DIRECTORY' },
          workspaceKindLabel: () => '',
          workspaceBranchLabel: () => ''
        },
        files: {
          filesReady: true,
          contentSearchReady: true,
          setWorkspaceFilesPanel: vi.fn(),
          setWorkspaceSearchPanel: vi.fn(),
          reportWorkspaceFileFailure: failure
        },
        application: {
          workspaceWatchTopicStatus: { files: 'ready' },
          workPromptCompletion: { enabled: false }
        },
        selection: { workspaceTabLabel: () => 'Workspace' },
        aside: {
          asideState: { tools: [tool], sessions: [], active: { kind: 'tool', id: tool as string } }
        }
      });
      installMainPane(page);
      page._test.http = { request: () => response } as ScopedHttpService;

      const view = renderComponent(Surface, { page });
      try {
        await flushComponent();
        const pending =
          tool === 'search'
            ? page.files.workspaceSearch.search({
                ...page.selection.workspaceTarget,
                query: 'old',
                useRegex: false
              })
            : page.files.workspaceFiles.preflight([{ name: 'old.txt' } as File], '.');
        expect(
          tool === 'search'
            ? page.files.workspaceSearch.loading.value
            : page.files.workspaceFiles.preparing.value
        ).toBe(true);
        if (cause === 'aside')
          page.aside.asideState = {
            ...page.aside.asideState,
            active: { kind: 'tool', id: 'terminal' }
          };
        else if (cause === 'enabled') page.files.filesReady = false;
        else page.files.contentSearchReady = false;
        await nextTick();
        expect(
          tool === 'search'
            ? page.files.workspaceSearch.loading.value
            : page.files.workspaceFiles.preparing.value
        ).toBe(false);
        if (outcome === 'failure') reject(new Error('late failure'));
        else
          resolve(
            (tool === 'search'
              ? {
                  search: {
                    matches: [{ path: 'old.txt', line: 1, column: 1, preview: 'old' }],
                    truncated: false
                  }
                }
              : [{ status: 'READY', path: 'old.txt' }]) as never
          );
        await pending;
        expect(page.files.workspaceSearch.matches.value).toEqual([]);
        expect(page.files.workspaceSearch.error.value).toBeUndefined();
        expect(failure).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    }
  );
  it.each(['collapse', 'other tool'] as const)(
    'invalidates a pending session-history hit when hiding search via %s',
    async (action) => {
      let finish!: () => void;
      const response = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const navigate = vi.fn();
      const openSession = vi.fn<WorkbenchSelectionView['openSession']>(async (_id, options) => {
        await response;
        if (options?.message?.isCurrent?.()) navigate();
      });
      const page = extendPage(pageFixture(), {
        resources: {
          workspaceHost: { connected: true },
          selectedWorkspace: { id: 'one', kind: 'DIRECTORY' },
          workspaceKindLabel: () => '',
          workspaceBranchLabel: () => ''
        },
        selection: { workspaceTabLabel: () => 'Workspace', openSession },
        aside: {
          asideState: {
            tools: ['search', 'files'],
            sessions: [],
            active: { kind: 'tool', id: 'search' }
          }
        },
        search: { activeSegment: 'session-history', sessionHistorySearchReady: true }
      });
      installMainPane(page);
      page.search.sessionHistory = createWorkspaceSessionHistorySearchService({
        workspace: computed(() => page.selection.workspaceTarget),
        ready: ref(true),
        http: {
          request: vi.fn(async () => ({
            matches: [
              {
                sessionId: 'session',
                title: 'Archived session',
                segmentId: 'segment',
                itemId: 'item',
                timestamp: null,
                snippet: { before: '', match: 'needle', after: '' }
              }
            ],
            nextCursor: null,
            partial: false
          }))
        } as unknown as ScopedHttpService
      });
      const view = renderComponent(Surface, { page });
      const findHit = () =>
        view.findAll('button').find((button) => 'data-session-history-result' in button.props)!;
      try {
        await page.search.sessionHistory.search('needle');
        await flushComponent();
        const pending = trigger(findHit(), 'onClick');
        expect(openSession).toHaveBeenCalledOnce();
        const initialAside = page.aside.asideState;
        const hiddenAside =
          action === 'collapse'
            ? { ...initialAside, collapsed: true }
            : { ...initialAside, active: { kind: 'tool', id: 'files' } };
        page.aside.asideState = hiddenAside;
        await nextTick();
        page.aside.asideState = initialAside;
        await nextTick();
        finish();
        await pending;
        expect(navigate).not.toHaveBeenCalled();
        expect(textContent(findHit())).toContain('Archived session');
        await trigger(findHit(), 'onClick');
        expect(navigate).toHaveBeenCalledOnce();
      } finally {
        finish();
        view.unmount();
      }
    }
  );

  it.each(['hidden', 'capability'] as const)(
    'invalidates the initial History bootstrap when %s while Changes is pending',
    async (reason) => {
      let finish!: (value: unknown) => void;
      const pending = new Promise<unknown>((resolve) => {
        finish = resolve;
      });
      const requests: string[] = [];
      const request = vi.fn((path: string) => {
        requests.push(path);
        return pending;
      });
      const failure = vi.fn();
      const page = extendPage(pageFixture(), {
        resources: {
          workspaceHost: { connected: true },
          selectedWorkspace: { kind: 'GIT_WORKSPACE' } as { kind: string } | undefined,
          nodeManifest: { git: { supportsHistory: true } } as { git: { supportsHistory: boolean } },
          workspaceKindLabel: () => '',
          workspaceBranchLabel: () => ''
        },
        files: { filesReady: true },
        application: { workspaceWatchTopicStatus: {}, workPromptCompletion: { enabled: false } },
        selection: { workspaceTabLabel: () => 'Workspace' },
        aside: {
          asideState: { tools: ['history'], sessions: [], active: { kind: 'tool', id: 'history' } }
        }
      });
      installMainPane(page);
      page._test.http = { request } as ScopedHttpService;
      page._test.historyReady = true;

      const view = renderComponent(Surface, { page });
      try {
        await flushComponent();
        expect(requests).toHaveLength(1);
        expect(requests[0]).toContain('/workspaces/one/changes');
        if (reason === 'hidden')
          page.aside.asideState = {
            ...page.aside.asideState,
            active: { kind: 'tool', id: 'terminal' }
          };
        else page.resources.nodeManifest = { git: { supportsHistory: false } };
        finish({
          changes: {
            workspace: { id: 'one', kind: 'GIT_WORKSPACE' },
            changes: [],
            repositories: []
          }
        });
        await flushComponent();
        expect(requests).toHaveLength(1);
        expect(page.files.workspaceGit.historyLoading.value).toBe(false);
        expect(page.files.workspaceGit.historyError.value).toBeUndefined();
        expect(failure).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        page.files.workspaceGit.reset();
      }
    }
  );
  it.each(['zh-CN', 'en-US'] as const)(
    'renders Workspace recovery without an empty illustration and retries in %s',
    async (locale) => {
      const preference = localePreferenceService();
      const previousLocale = preference.locale.value;
      preference.setLocale(locale);
      const retry = vi.fn(() => {
        page.selection.workspaceSelectionLoading = true;
      });
      const page = extendPage(pageFixture(), {
        resources: { workspaceHost: { connected: true } },
        selection: { workspaceSelectionLoading: false, retryWorkspaceSelection: retry }
      });
      const view = renderComponent(Surface, { page });
      try {
        expect(view.findAll('MarEmpty')).toHaveLength(0);
        expect(textContent(view.root)).toContain(
          translate('generated.workbenchSurface.workspaceMetadataUnavailable')
        );
        const button = view
          .findAll('MarButton')
          .find((node) => textContent(node).includes(translate('common.loadFailedRetry')))!;
        await trigger(button, 'onClick');
        expect(retry).toHaveBeenCalledTimes(1);
        const busyRetry = view.findAll('MarButton')[0];
        expect(busyRetry?.props['aria-busy']).toBe(true);
        expect(busyRetry?.props['aria-disabled']).toBe(true);
        await trigger(busyRetry!, 'onClick');
        expect(retry).toHaveBeenCalledTimes(1);
        const status = view
          .findAll('p')
          .find((node) =>
            textContent(node).includes(
              translate('generated.workbenchSurface.workspaceMetadataUnavailable')
            )
          );
        expect(status?.props['aria-hidden']).toBe(true);
        page.selection.workspaceSelectionLoading = false;
        await flushComponent();
        expect(status?.props['aria-hidden']).toBeUndefined();
        expect(textContent(view.root)).toContain(translate('common.loadFailedRetry'));
        page.resources.workspaceHost = { connected: false };
        await flushComponent();
        expect(textContent(view.root)).not.toContain(translate('common.loadFailedRetry'));
      } finally {
        view.unmount();
        preference.setLocale(previousLocale);
      }
    }
  );

  it.each(['zh-CN', 'en-US'] as const)(
    'never labels a temporarily disabled Codex Composer as read-only in %s',
    async (locale) => {
      const preference = localePreferenceService();
      const previousLocale = preference.locale.value;
      preference.setLocale(locale);
      const page = extendPage(pageFixture(), {
        resources: {
          selectedWorkspace: { id: 'one', kind: 'DIRECTORY', path: '/workspace' },
          workspaceHost: { connected: true, disabled: false },
          workspaceKindLabel: () => '',
          workspaceBranchLabel: () => '',
          nodeManifest: { manifestVersion: 1 } as object | undefined,
          nodeManifestLoading: false
        },
        application: { workspaceWatchTopicStatus: {}, workPromptCompletion: { enabled: false } },
        selection: { workspaceTabLabel: () => 'Workspace' },
        _test: {
          composerSessionOpen: true,
          composerRunner: 'codex',
          composerInputDisabled: true,
          composerWorking: false,
          conversationTurns: []
        }
      });
      const connected = ref(true);
      const loadingContent = ref(false);
      const paneController = {
        conversationRuns: ref([]),
        selectedWorkspace: ref(undefined),
        images: { attachments: ref([]), open: vi.fn(), markUnavailable: vi.fn() },
        userInput: { answer: vi.fn(), submitted: vi.fn(), setAnswer: vi.fn(), submit: vi.fn() },
        activePlanContinuation: ref(undefined),
        plan: { implementPlan: vi.fn() },
        approvals: { decideApproval: vi.fn() },
        imageResourceUrl: ref(undefined),
        state: {
          ...page._test.mainPane,
          workspaceTarget: ref(page.selection.workspaceTarget),
          skillTokens: { remove: vi.fn() }
        },
        presentation: {
          composerSessionOpen: computed(() => page._test.composerSessionOpen),
          sessionPaneOpen: computed(() => page._test.composerSessionOpen),
          nodeReady: connected,
          workspaceHost: computed(() => page.resources.workspaceHost),
          composerWorking: computed(() => page._test.composerWorking),
          composerWorkingLabel: ref('Current activity'),
          composerWorkingBusy: ref(true),
          workingElapsedLabel: ref('1s'),
          composerInputDisabled: computed(() => page._test.composerInputDisabled)
        },
        configuration: { activeRunner: computed(() => page._test.composerRunner) },
        runner: {},
        references: {},
        interactions: { registerShortcuts: () => () => undefined },
        currentSessionQueue: { items: [], paused: false },
        submitting: ref(false),
        canInterrupt: ref(false),
        performance: { current: ref(undefined) },
        filesReady: ref(false),
        terminalReady: ref(false),
        conversationWindow: { paging: { olderHistoryError: ref(undefined) } },
        anchoredHistory: inactiveAnchoredHistory(page._test.mainPane.scroll),
        selectedSessionId: ref(undefined),
        draftOpen: ref(false),
        nodeManifest: computed(() => page.resources.nodeManifest),
        status: {
          manifestLoading: computed(() => page.resources.nodeManifestLoading),
          connected: () => connected.value,
          initialContentLoading: () => loadingContent.value
        },
        loading: ref(false),
        mobileViewport: ref(false),
        completion: ref(undefined),
        secretClient: ref(undefined),
        sessionContextKey: ref('main'),
        attachmentInput: { bindings: () => ({}) }
      };
      const view = renderComponent(SessionPane, {
        pane: 'main',
        connection: 'ready',
        controller: paneController
      });
      try {
        const composer = () => view.findAll('composer-fixture')[0]!.props;
        expect(page._test.mainPane.setInputFocus).toHaveBeenCalledOnce();
        expect(page._test.mainPane.setRangeEditor).toHaveBeenCalledOnce();
        const guidance = translate(
          'generated.workbenchSurface.typeForCommandsToReferenceWorkspaceFiles',
          { value0: 'Codex' }
        );
        expect(composer()).toMatchObject({ placeholder: guidance, readonly: true, working: false });
        page._test.composerWorking = true;
        await flushComponent();
        expect(composer()).toMatchObject({ placeholder: guidance, readonly: true, working: true });
        page._test.composerInputDisabled = false;
        await flushComponent();
        expect(composer()).toMatchObject({ placeholder: guidance, readonly: false, working: true });
        page._test.composerInputDisabled = true;
        page.resources.nodeManifest = undefined;
        page.resources.nodeManifestLoading = true;
        await flushComponent();
        expect(composer()).toMatchObject({
          placeholder: translate('generated.workspaceInspector.loading'),
          readonly: true
        });
        page.resources.nodeManifestLoading = false;
        await flushComponent();
        expect(composer()).toMatchObject({
          placeholder: guidance,
          readonly: true
        });

        loadingContent.value = true;
        await flushComponent();
        expect(composer()).toMatchObject({ connectionLabel: '', working: false, readonly: true });

        loadingContent.value = false;
        await flushComponent();
        expect(composer()).toMatchObject({
          connectionLabel: '',
          working: true,
          workingLabel: 'Current activity',
          workingBusy: true,
          elapsedLabel: '1s'
        });

        connected.value = false;
        await flushComponent();
        expect(composer().connectionLabel).toBe(translate('conversationActivity.reconnecting'));
      } finally {
        view.unmount();
        expect(page._test.mainPane.setInputFocus).toHaveBeenCalledTimes(2);
        expect(page._test.mainPane.setRangeEditor).toHaveBeenCalledTimes(2);
        preference.setLocale(previousLocale);
      }
    }
  );

  it('refreshes the host after the active management extension changes', async () => {
    const page = pageFixture();
    page.application.view = 'management';
    const view = renderComponent(Surface, { page });
    try {
      await trigger(
        view.findAll('button').find((node) => node.props['data-testid'] === 'extension')!,
        'onClick'
      );
      expect(page.identity.refreshAdmin).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
    }
  });
  it('passes the live registration path and readiness to the picker', async () => {
    const page = pageFixture();
    page.registration.workspaceRegistrationNodeId = 'node';
    const view = renderComponent(Surface, { page });
    try {
      for (const allowed of [false, true]) {
        const selectedPath = allowed ? '/candidate' : '';
        page.registration.selectedWorkspaceDirectoryPath = selectedPath;
        page.registration.workspaceRegistrationReady = allowed;
        await flushComponent();
        expect(view.findAll('registration-picker')[0]?.props).toMatchObject({
          nodeReady: allowed,
          selectedPath
        });
      }
    } finally {
      view.unmount();
    }
  });
  it('keeps cached terminal instances alive while switching tabs and hiding unavailable terminals', async () => {
    lifetime.mounted = 0;
    lifetime.unmounted = 0;
    const page = pageFixture();
    installTerminalWorkspace(page);
    const view = renderComponent(Surface, { page });
    try {
      expect(lifetime.mounted).toBe(2);
      const docks = () => view.findAll('terminal-fixture');
      const formatError = docks()[0]!.props.errorMessage as (error: unknown) => string;
      expect(formatError(new Error('Fixture diagnostic'))).toContain('Fixture diagnostic');
      expect(docks().map((node) => node.props.enabled)).toEqual([true, false]);
      page.selection.activeWorkspaceTabId = 'two';
      await flushComponent();
      expect(docks().map((node) => node.props.visible)).toEqual([false, true]);
      page.terminal.terminalReady = false;
      await flushComponent();
      expect(
        docks().every((node) => node.props.enabled === false && node.props.visible === false)
      ).toBe(true);
      expect(docks().every((node) => node.parent?.style.display === 'none')).toBe(true);
      expect(lifetime).toEqual({ mounted: 2, unmounted: 0 });
      // Detach the simulated Teleport target before destroying its host tree.
      page.application.view = 'settings';
      await flushComponent();
      page.selection.workspaceTabs = page.selection.workspaceTabs.slice(1);
      await flushComponent();
      expect(lifetime.unmounted).toBe(1);
    } finally {
      view.unmount();
    }
    expect(lifetime.unmounted).toBe(2);
  });

  it('keeps Dock ownership across temporary top-level views and destroys only removed tabs', async () => {
    lifetime.mounted = 0;
    lifetime.unmounted = 0;
    const page = pageFixture();
    installTerminalWorkspace(page);
    const view = renderComponent(Surface, { page });
    try {
      const instances = [...page.terminal.terminalDocks.values()];
      expect(instances).toHaveLength(2);
      for (const target of ['settings', 'conversations', 'management']) {
        page.application.view = target;
        await flushComponent();
        expect(lifetime).toEqual({ mounted: 2, unmounted: 0 });
        expect([...page.terminal.terminalDocks.values()][0]).toBe(instances[0]);
        expect(view.findAll('terminal-fixture')).toHaveLength(2);
        expect(
          view
            .findAll('terminal-fixture')
            .every(
              (node) =>
                node.props.active === false &&
                node.props.enabled === false &&
                node.props.visible === false
            )
        ).toBe(true);
        page.application.view = 'nodes';
        await flushComponent();
        expect(lifetime).toEqual({ mounted: 2, unmounted: 0 });
        expect(view.findAll('terminal-fixture')[0]?.props.visible).toBe(true);
      }
      page.application.view = 'settings';
      page.selection.workspaceTabs = page.selection.workspaceTabs.slice(1);
      await flushComponent();
      expect(lifetime).toEqual({ mounted: 2, unmounted: 1 });
    } finally {
      view.unmount();
    }
    expect(lifetime).toEqual({ mounted: 2, unmounted: 2 });
  });

  it('mounts exactly one workspace tab strip at the placement selected by the viewport', async () => {
    const page = pageFixture();
    const view = renderComponent(Surface, { page });
    try {
      expect(view.findAll('tab-strip').map((node) => node.props.placement)).toEqual(['header']);
      page.layout.mobileViewport = true;
      await flushComponent();
      expect(view.findAll('tab-strip').map((node) => node.props.placement)).toEqual(['body']);
      page.layout.mobileViewport = false;
      await flushComponent();
      expect(view.findAll('tab-strip').map((node) => node.props.placement)).toEqual(['header']);
    } finally {
      view.unmount();
    }
  });
});
