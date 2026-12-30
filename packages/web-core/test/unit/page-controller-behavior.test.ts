import { captured, node, controller } from './support/page-controller-behavior-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import * as fileStreamClient from '../../src/service/workspace-file-stream-client.js';
import * as draftOwner from '../../src/service/session-draft-service.js';
import { createAccountStorage } from '../../src/service/account-storage-service.js';
import * as attachmentOwner from '../../src/service/composer-attachment-service.js';
import * as conversationSelectionOwner from '../../src/service/conversation-selection-service.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import * as feedback from '../../src/service/message-feedback-service.js';
import { translate } from '../../src/service/locale-preference-service.js';
import type { NodeWorkbenchManifest, Session, Workspace } from '../../src/model/workbench.js';
import { flushComponent } from './support/component-renderer.js';

describe('Workbench controller composition behavior', () => {
  it('gates prediction on deployment readiness without replacing the browser preference', async () => {
    const { navigation } = controller();
    const enabled = captured.completion!.enabled;
    expect(enabled.value).toBe(false);
    let configured = true;
    vi.mocked(fetch).mockImplementation(async (path) =>
      Response.json(
        path === '/api/workbench-capabilities'
          ? { promptCompletionConfigured: configured, promptCompletionEligible: true }
          : { nodes: [], notifications: [], recentRuns: [] }
      )
    );
    await captured.authenticated!();
    await flushComponent();
    expect(enabled.value).toBe(true);
    configured = false;
    captured.live!.onPromptCompletionChanged!(false);
    expect(enabled.value).toBe(false);
    await flushComponent();
    captured.live!.onPromptCompletionChanged!(true);
    await flushComponent();
    expect(enabled.value).toBe(false);
    configured = true;
    captured.live!.onPromptCompletionChanged!(true);
    await flushComponent();
    expect(enabled.value).toBe(true);
    navigation.selectView('management');
    await flushComponent();
    let finish!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        })
    );
    navigation.selectView('nodes');
    await flushComponent();
    expect(enabled.value).toBe(false);
    finish(Response.json({ promptCompletionConfigured: false }));
    await flushComponent();
    expect(enabled.value).toBe(false);
    await captured.capability!.refreshServerCapabilities();
    expect(enabled.value).toBe(true);
  });
  it('returns to the active mode, not the automation target, and forgets detours on account changes', () => {
    const { page } = controller(undefined, 'conversations');
    const app = page.application;
    app.openSchedules({
      scope: { nodeId: 'other', workspaceId: 'work', sessionId: 'unselected' },
      title: 'Other'
    });
    expect(app.scheduleLocation.session?.scope.sessionId).toBe('unselected');
    const beforeCategory = app.sections.revision;
    app.selectScheduleSection('history');
    expect(app.sections.revision).not.toBe(beforeCategory);
    expect(app.canReturn).toBe(true);
    app.returnContext();
    expect(app.view).toBe('conversations');
    expect(app.canReturn).toBe(false);
    app.openContextSettings('browser', 'live');
    expect(app.canReturn).toBe(true);
    captured.accountChanged!(2);
    expect(app.canReturn).toBe(false);
    app.returnContext();
    expect(app.view).toBe('settings');
    expect(app.browserResume).toBeUndefined();
  });
  it('starts realtime and restores the hosted deep link while the initial Node list is still pending', async () => {
    window.location.search = '?view=conversations&node=host-node&conversation=old-conversation';
    const { page } = controller(undefined, 'conversations');
    let finishNodes!: (response: Response) => void;
    vi.mocked(fetch).mockImplementation(async (path) =>
      path === '/api/nodes'
        ? new Promise<Response>((resolve) => (finishNodes = resolve))
        : new Response(JSON.stringify({ notifications: [], recentRuns: [] }))
    );

    const restoring = captured.authenticated!();
    await flushComponent();
    expect(captured.connectLive).toHaveBeenCalledOnce();
    expect(page.conversation.conversationWorkspace.selectedConversationId.value).toBe(
      'old-conversation'
    );
    expect(page.conversation.restoringConversationRoute).toBe(false);
    expect(page.tree.startupStatus).toBe('loading');
    finishNodes(new Response(JSON.stringify({ nodes: [] })));
    await restoring;
    expect(page.tree.startupStatus).toBe('ready');
    expect(page.tree.orderedNodes).toEqual([]);
    expect(page.application.view).toBe('conversations');
  });
  it('seeds the directory from the saved mode without following later chat tab activations', async () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation((key) =>
      key.endsWith('mar.workbench.mode.v1') ? 'conversations' : null
    );
    const { page, navigation } = controller();
    const strip = page.selection.strip;
    expect(strip.directory).toBe('conversations');
    strip.rememberChat('host-node', 'saved-chat');
    const chat = strip.tabs[0]!;
    strip.directory = 'nodes';
    navigation.selectView('nodes');
    await flushComponent();
    await strip.activate(chat);
    await flushComponent();
    expect(strip.activeId).toBe(chat.id);
    expect(strip.directory).toBe('nodes');

    page.application.selectPrimaryNavigation('settings');
    await flushComponent();
    expect(page.application.view).toBe('settings');
    page.application.selectPrimaryNavigation('nodes');
    await flushComponent();
    expect(page.application.view).toBe('conversations');
    expect(strip.activeId).toBe(chat.id);
    expect(strip.directory).toBe('nodes');
  });
  it.each(['a', 'b'])(
    'promotes the existing Workspace %s when opening a notification',
    async (workspaceId) => {
      const { page } = controller();
      await captured.seedNodes!([node]);
      const workspaces = ['a', 'b'].map((id) => ({
        id,
        path: '/' + id,
        kind: 'DIRECTORY' as const
      }));
      captured.setWorkspaces!(workspaces);
      for (const workspace of workspaces) captured.tabs!.remember(node.id, node, workspace);
      captured.setTarget!({ nodeId: node.id, workspaceId: 'a' });
      const strip = page.selection.strip;
      strip.newChat();
      const before = strip.tabs.map((tab) => tab.id);
      const target = strip.tabs.find(
        (tab) => 'workspaceId' in tab && tab.workspaceId === workspaceId
      )!;
      const notifications = captured.notificationService!;
      notifications.notify({
        id: 'download',
        kind: 'download',
        title: 'Download',
        message: 'Ready',
        target: { nodeId: node.id, workspaceId, sessionId: 'main' }
      });
      await page.application.openWorkbenchNotification(notifications.notifications.value[0]!);
      expect(strip.activeId).toBe(target.id);
      expect(strip.tabs.map((tab) => tab.id)).toEqual([
        target.id,
        ...before.filter((id) => id !== target.id)
      ]);
    }
  );
  it('preserves tab order on chat recovery and promotes the same chat on explicit selection', async () => {
    const { page } = controller(undefined, 'conversations');
    const strip = page.selection.strip;
    const target = { nodeId: 'host-node', id: 'first' };
    strip.rememberChat(target.nodeId, target.id);
    strip.rememberChat(target.nodeId, 'second');
    const before = strip.tabs.map((tab) => tab.id);
    await strip.activate(strip.tabs[1]!);
    expect(strip.tabs.map((tab) => tab.id)).toEqual(before);
    await page.interactions.openQuickTarget({
      ...target,
      kind: 'CONVERSATION',
      key: target.id,
      title: 'First',
      titleSource: 'CUSTOM',
      project: undefined,
      stableIndex: 0
    });
    expect(strip.tabs.map((tab) => tab.id)).toEqual([...before].reverse());
    strip.rememberChat(target.nodeId, 'second');
    await page.conversation.selectConversation(target);
    expect(strip.tabs.map((tab) => tab.id)).toEqual(before);
    await page.conversation.selectConversation(target, undefined, 'front');
    expect(strip.tabs.map((tab) => tab.id)).toEqual([...before].reverse());
  });
  it('recovers the node directory in Chat without restoring the cached Workspace', async () => {
    const workspace = { nodeId: node.id, workspaceId: 'workspace-a' };
    vi.spyOn(localStorage, 'getItem').mockImplementation((key) =>
      key.endsWith('mar.workbench.selection.v1') ? JSON.stringify({ workspace }) : null
    );
    const { page } = controller(undefined, 'conversations');
    vi.mocked(fetch).mockImplementation(async (path) =>
      path === '/api/nodes'
        ? new Response('{}', { status: 503 })
        : new Response(JSON.stringify({ notifications: [], recentRuns: [] }))
    );
    await captured.authenticated!();
    expect(page.tree.startupStatus).toBe('failed');
    vi.mocked(fetch).mockImplementation(
      async () => new Response(JSON.stringify({ nodes: [{ ...node, connected: false }] }))
    );
    const retry = page.resources.refreshNodes();
    expect(page.tree.startupStatus).toBe('loading');
    await retry;
    expect(page.tree.startupStatus).toBe('ready');
    expect(page.tree.orderedNodes.map((item) => item.id)).toEqual([node.id]);
    expect(page.selection.workspaceTarget).toBeUndefined();
    expect(page.application.view).toBe('conversations');
    page.application.selectNavigation('nodes');
    await flushComponent();
    expect(page.selection.workspaceTarget).toEqual(workspace);
  });
  it('does not let a late directory lookup replace a newer selection while live is unavailable', async () => {
    window.location.search = '?view=conversations&node=host-node&conversation=old-conversation';
    let finishLocation!: (response: Response) => void;
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).includes('/api/conversations/host-node/old-conversation'))
        return new Promise<Response>((resolve) => (finishLocation = resolve));
      return new Response(JSON.stringify({ nodes: [], notifications: [], recentRuns: [] }));
    });
    captured.waitForReady.mockReturnValue(new Promise(() => {}));
    const { page } = controller(undefined, 'conversations');
    const restoring = captured.authenticated!();
    await flushComponent();

    expect(captured.waitForReady).not.toHaveBeenCalled();
    expect(finishLocation).toBeTypeOf('function');
    await page.conversation.selectConversation({
      nodeId: 'host-node',
      id: 'new-conversation'
    } as Parameters<typeof page.conversation.selectConversation>[0]);

    finishLocation(
      new Response(
        JSON.stringify({
          conversation: {
            id: 'old-conversation',
            nodeId: 'host-node',
            templateId: 'template',
            templateName: 'Template',
            createdAt: 1,
            lastActivityAt: 1,
            updatedAt: 1,
            activity: { status: 'IDLE', updatedAt: 1, version: 1 },
            title: 'Old conversation',
            titleSource: 'CUSTOM',
            pinnedAt: null,
            projectId: null,
            directoryVersion: 1
          },
          project: null
        })
      )
    );
    await restoring;
    expect(page.conversation.conversationWorkspace.selectedConversationId.value).toBe(
      'new-conversation'
    );
    expect(page.conversation.restoringConversationRoute).toBe(false);
  });
  it('keeps the Chat directory accessible when Workspace startup is blocked', async () => {
    const { page } = controller();
    page.layout.mobileViewport = true;
    page.application.selectNavigation('nodes');
    expect(page.layout.mobileSidebarOpen).toBe(true);
    page.layout.closeMobileSidebar();

    vi.mocked(fetch).mockImplementation(async (path) =>
      path === '/api/nodes'
        ? new Response('{}', { status: 503 })
        : new Response(JSON.stringify({ notifications: [], recentRuns: [] }))
    );
    await captured.authenticated!();
    expect(page.selection.workspaceStartupStatus).toBe('failed');
    page.application.selectNavigation('nodes');
    expect(page.layout.mobileSidebarOpen).toBe(true);
    page.layout.closeMobileSidebar();

    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ nodes: [] })));
    page.selection.retryWorkspaceStartup();
    await flushComponent();
    expect(page.selection.workspaceStartupStatus).toBe('ready');
    expect(page.layout.mobileSidebarOpen).toBe(false);
    page.application.selectNavigation('nodes');
    expect(page.layout.mobileSidebarOpen).toBe(true);
  });
  it('does not reopen a hosted deep link after a newer selection is cleared', async () => {
    window.location.search = '?view=conversations&node=host-node&conversation=old-conversation';
    let finishLive!: (ready: boolean) => void;
    captured.waitForReady.mockReturnValue(new Promise((resolve) => (finishLive = resolve)));
    const { page } = controller(undefined, 'conversations');
    const restoring = captured.authenticated!();
    page.conversation.clearConversation();
    finishLive(true);
    await restoring;
    expect(page.conversation.conversationWorkspace.selectedConversationId.value).toBeUndefined();
    expect(page.conversation.restoringConversationRoute).toBe(false);
  });
  it('restores the cached Workspace without waiting for realtime readiness', async () => {
    const workspace = { nodeId: node.id, workspaceId: 'workspace-a' };
    vi.spyOn(localStorage, 'getItem').mockImplementation((key) =>
      key.endsWith('mar.workbench.selection.v1') ? JSON.stringify({ workspace }) : null
    );
    captured.waitForReady.mockReturnValue(new Promise(() => {}));
    const { page } = controller();
    vi.mocked(fetch).mockImplementation(
      async (path) =>
        new Response(
          JSON.stringify(
            path === '/api/nodes'
              ? { nodes: [{ ...node, connected: false }] }
              : { notifications: [], recentRuns: [] }
          )
        )
    );

    expect(page.selection.workspaceStartupStatus).toBe('loading');
    await captured.authenticated!();
    expect(page.selection.workspaceStartupStatus).toBe('ready');
    expect(page.selection.workspaceTarget).toEqual(workspace);
    expect(captured.waitForReady).not.toHaveBeenCalled();
  });
  it('warns only for the foreground Node when switching between Workspace and Chat', () => {
    const { page, navigation } = controller();
    captured.setTarget!({ nodeId: node.id, workspaceId: 'workspace-a' });
    navigation.selectView('conversations');
    page.conversation.conversationWorkspace.selectConversation('node-b', 'chat-b');
    const show = vi.spyOn(feedback, 'showMessage').mockImplementation(() => {});
    const replaced = captured.live!.onNodeReplaced!;
    const warning = translate(
      'generated.workbenchPageController.aNewerInstanceWithTheSameIdentity'
    );
    replaced(node.id);
    expect(show).not.toHaveBeenCalled();
    replaced('node-b');
    expect(show).toHaveBeenCalledExactlyOnceWith(warning, 'warning');

    navigation.selectView('nodes');
    show.mockClear();
    replaced('node-b');
    expect(show).not.toHaveBeenCalled();
    replaced(node.id);
    expect(show).toHaveBeenCalledExactlyOnceWith(warning, 'warning');
  });
  it('clears conversation activity when the same Node reconnects without an offline frame', () => {
    const { page } = controller(undefined, 'conversations');
    const clear = vi.spyOn(page.conversation.conversationWorkspace, 'clearActivity');
    captured.live!.onNodeConnection(node.id, false);
    captured.live!.onNodeConnection(node.id, true);
    captured.live!.onNodeReplaced?.(node.id);
    expect(clear).toHaveBeenCalledExactlyOnceWith(node.id);
  });
  it.each([false, true])(
    'notifies Browser when the control socket is ready (resumed=%s)',
    (resumed) => {
      const { page } = controller();
      const controlReady = vi.spyOn(page.browser, 'controlReady');

      captured.live!.onReady!('browser-control-connection', resumed);

      expect(controlReady).toHaveBeenCalledOnce();
    }
  );
  it.each(['nodes', 'conversations'] as const)(
    'recovers only the active %s Watch after fresh and resumed readiness and a matching Node gap',
    async (view) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      captured.useRealWatches = true;
      const sockets: FakeSocket[] = [];
      class FakeSocket extends EventTarget {
        static readonly OPEN = 1;
        readonly readyState = FakeSocket.OPEN;
        readonly send = vi.fn();
        constructor() {
          super();
          sockets.push(this);
        }
        close(): void {
          this.dispatchEvent(new Event('close'));
        }
        frame(message: object): void {
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
        }
      }
      vi.stubGlobal('WebSocket', FakeSocket);
      const { page } = controller(undefined, view);
      const workspace = { nodeId: node.id, workspaceId: 'workspace-a' };
      await captured.seedNodes!([node]);
      captured.setWorkspaces!([{ id: workspace.workspaceId, path: '/project', kind: 'DIRECTORY' }]);
      captured.setTarget!(workspace);
      const conversationWorkspace = page.conversation.conversationWorkspace;
      conversationWorkspace.selectConversation(node.id, 'conversation-a');
      const operations: Array<{
        path: string;
        method: string;
        body: { nodeId?: string; workbenchConnectionId: string; watchId: string; mode?: string };
      }> = [];
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        if (String(input) === '/api/experimental/apps') return Response.json({ items: [] });
        const path = String(input);
        const method = init?.method ?? 'GET';
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (path.endsWith('/watch') || path.endsWith('/workbench-capabilities'))
          operations.push({ path, method, body });
        return new Response(
          JSON.stringify({
            nodes: [node],
            accepted: true,
            watchId: body.watchId,
            expiresAt: Date.now() + 30_000,
            nodeGeneration: 'generation-a'
          })
        );
      });
      const initials = () => operations.filter(({ body }) => body.mode === 'initial');
      const ready = (socket: FakeSocket, connection: string, resumed: boolean) =>
        socket.frame({
          type: 'workbench.ready',
          workbenchConnectionId: connection,
          workbenchResumeToken: `token-${connection}`,
          resumed
        });
      const watchPath =
        view === 'nodes'
          ? '/api/workspaces/workspace-a/watch'
          : '/api/nodes/node-a/conversations/conversation-a/watch';
      const expectInitials = (connections: string[]) => {
        expect(initials().map(({ path, body }) => [path, body.workbenchConnectionId])).toEqual(
          connections.map((connection) => [watchPath, connection])
        );
        const ids = initials().map(({ body }) => body.watchId);
        expect(ids.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
        expect(new Set(ids).size).toBe(connections.length);
        if (view === 'nodes')
          expect(initials().every(({ body }) => body.nodeId === workspace.nodeId)).toBe(true);
      };
      const snapshot = (subscription: (typeof operations)[number]['body']) => {
        const identity = {
          workbenchConnectionId: subscription.workbenchConnectionId,
          watchId: subscription.watchId,
          nodeId: node.id,
          nodeGeneration: 'generation-a',
          revision: 1
        };
        return {
          type: 'watch.event',
          event:
            view === 'nodes'
              ? {
                  ...identity,
                  type: 'watch.workspace.snapshot',
                  workspaceId: workspace.workspaceId,
                  topic: 'sessions',
                  payload: { sessions: [] }
                }
              : {
                  ...identity,
                  type: 'watch.conversation.snapshot',
                  conversationId: 'conversation-a',
                  snapshotSequence: 1,
                  expiresAt: Date.now() + 30_000,
                  payload: {
                    conversation: {
                      id: 'conversation-a',
                      nodeId: node.id,
                      sessionId: 'hosted-session',
                      templateId: 'template-a',
                      templateName: 'Template',
                      activeVersionId: 'version-a',
                      title: 'Conversation',
                      titleSource: 'CUSTOM',
                      pinnedAt: null,
                      projectId: null,
                      directoryVersion: 1,
                      status: 'ACTIVE',
                      modelId: 'model-a',
                      createdAt: 1,
                      updatedAt: 1,
                      lastActivityAt: 1
                    },
                    template: {
                      id: 'template-a',
                      nodeId: node.id,
                      name: 'Template',
                      description: '',
                      status: 'ACTIVE',
                      currentVersionId: 'version-a',
                      available: true,
                      createdAt: 1,
                      updatedAt: 1
                    },
                    run: null,
                    turns: [],
                    historyNextCursor: null,
                    files: [],
                    models: [],
                    error: null,
                    snapshotSequence: 1
                  }
                }
        };
      };
      const watchReady = () =>
        view === 'nodes'
          ? page.application.workspaceWatchTopicStatus.sessions === 'ready'
          : conversationWorkspace.watchReady.value;
      const confirm = async (socket: FakeSocket, index: number) => {
        expect(watchReady()).toBe(false);
        if (index > 0) {
          socket.frame(snapshot(initials()[index - 1]!.body));
          await flushComponent();
          expect(watchReady()).toBe(false);
        }
        socket.frame(snapshot(initials()[index]!.body));
        await flushComponent();
        expect(watchReady()).toBe(true);
        if (view === 'conversations')
          expect(captured.notificationOptions?.activeTargets?.()).toEqual([
            { targetType: 'CONVERSATION', nodeId: node.id, conversationId: 'conversation-a' }
          ]);
      };

      captured.liveConnection!.connect();
      sockets[0]!.dispatchEvent(new Event('open'));
      expectInitials([]);
      ready(sockets[0]!, 'connection-original', false);
      await flushComponent();
      expectInitials(['connection-original']);
      await confirm(sockets[0]!, 0);

      sockets[0]!.close();
      await vi.advanceTimersByTimeAsync(500);
      sockets[1]!.dispatchEvent(new Event('open'));
      expectInitials(['connection-original']);
      ready(sockets[1]!, 'connection-fresh', false);
      await flushComponent();
      expectInitials(['connection-original', 'connection-fresh']);
      await confirm(sockets[1]!, 1);

      sockets[1]!.close();
      await vi.advanceTimersByTimeAsync(500);
      sockets[2]!.dispatchEvent(new Event('open'));
      expectInitials(['connection-original', 'connection-fresh']);
      ready(sockets[2]!, 'connection-fresh', true);
      await flushComponent();
      const connections = ['connection-original', 'connection-fresh', 'connection-fresh'];
      expectInitials(connections);
      if (view === 'conversations') await confirm(sockets[2]!, 2);

      sockets[2]!.frame({ type: 'resync-required', nodeId: 'other-node' });
      await flushComponent();
      expectInitials(connections);
      const recoveryStart = operations.length;
      sockets[2]!.frame({ type: 'resync-required', nodeId: node.id });
      await flushComponent();
      expectInitials([...connections, 'connection-fresh']);
      const recovery = operations.slice(recoveryStart);
      if (view === 'nodes') {
        expect(recovery[0]?.path).toBe('/api/nodes/node-a/workbench-capabilities');
      } else {
        expect(recovery.map(({ path, method }) => [path, method])).toEqual([
          [watchPath, 'DELETE'],
          [watchPath, 'POST']
        ]);
        expect(recovery[0]?.body).toEqual({
          watchId: initials()[2]!.body.watchId,
          workbenchConnectionId: 'connection-fresh'
        });
        await confirm(sockets[2]!, 3);
      }
    }
  );
  it('does not read a hosted selection without a snapshot when the Watch cannot start', async () => {
    const { page } = controller(undefined, 'conversations');
    const mark = vi.spyOn(captured.notificationService!, 'markConversationRead');
    await page.conversation.selectConversation({
      nodeId: 'host-node',
      id: 'not-loaded'
    } as Parameters<typeof page.conversation.selectConversation>[0]);
    expect(page.conversation.conversationWorkspace.snapshot.value).toBeUndefined();
    expect(captured.notificationOptions?.activeTargets?.()).toEqual([]);
    expect(mark).not.toHaveBeenCalled();
  });
  it('finishes hosted route restoration when navigation leaves conversations before readiness', async () => {
    window.location.search = '?view=conversations&node=host-node&conversation=old-conversation';
    const { page, navigation } = controller(undefined, 'conversations');
    expect(page.conversation.restoringConversationRoute).toBe(true);
    navigation.selectView('settings');
    await captured.authenticated!();
    expect(page.conversation.restoringConversationRoute).toBe(false);
    navigation.selectView('conversations');
    expect(page.conversation.restoringConversationRoute).toBe(false);
  });
  it('restarts hosted route restoration for a new account and ignores the previous settlement', async () => {
    window.location.search = '?view=conversations&node=host-node&conversation=old-conversation';
    let finishPrevious!: () => void;
    let finishCurrent!: () => void;
    const previous = new Promise<void>((resolve) => {
      finishPrevious = resolve;
    });
    const current = new Promise<void>((resolve) => {
      finishCurrent = resolve;
    });
    const restoreTarget = vi.fn().mockReturnValueOnce(previous).mockReturnValueOnce(current);
    const clear = vi.fn();
    const createSelection = conversationSelectionOwner.createConversationSelectionService;
    vi.spyOn(conversationSelectionOwner, 'createConversationSelectionService').mockImplementation(
      (options) => {
        const owner = createSelection(options);
        clear.mockImplementation(owner.clear);
        return { ...owner, clear, restoreTarget };
      }
    );
    const { page } = controller(undefined, 'conversations');
    const previousRestoration = captured.authenticated!();
    await vi.waitFor(() => expect(restoreTarget).toHaveBeenCalledTimes(1));
    captured.signedOut!();
    captured.accountChanged!(2);
    expect(clear).toHaveBeenCalledOnce();
    expect(page.conversation.restoringConversationRoute).toBe(true);
    const currentRestoration = captured.authenticated!();
    await vi.waitFor(() => expect(restoreTarget).toHaveBeenCalledTimes(2));
    finishPrevious();
    await previousRestoration;
    expect(page.conversation.restoringConversationRoute).toBe(true);
    finishCurrent();
    await currentRestoration;
    expect(page.conversation.restoringConversationRoute).toBe(false);
    captured.accountChanged!(2);
    expect(page.conversation.restoringConversationRoute).toBe(false);
  });
  it('reloads before handing the same Node and Workspace to the next account without drafts, attachments or late upload side effects', async () => {
    function storage(): Storage {
      const values = new Map<string, string>();
      return {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => values.clear()
      };
    }
    const local = storage();
    const session = storage();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', session);
    let release!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sendBody = vi.fn<
      ReturnType<typeof fileStreamClient.createWorkspaceFileStreamClient>['upload']
    >(() => uploadGate);
    vi.spyOn(fileStreamClient, 'createWorkspaceFileStreamClient').mockReturnValue({
      upload: sendBody,
      download: vi.fn()
    });
    const paths: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = String(input);
      paths.push(path);
      if (path === '/api/auth/login') {
        const { username } = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            authenticated: true,
            userId: username === 'first' ? 1 : 2,
            username,
            mustChangePassword: false,
            csrfToken: `csrf-${username}`
          })
        );
      }
      return new Response(
        JSON.stringify({
          nodes: [],
          workspaces: [],
          sessions: [],
          notifications: [],
          recentRuns: []
        })
      );
    });
    const attachments = vi.spyOn(attachmentOwner, 'createComposerAttachmentService');
    const created = vi.spyOn(draftOwner, 'createSessionDraftService');
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:first-account');
    const { page } = controller();
    const drafts = created.mock.results[0]!.value as ReturnType<
      typeof draftOwner.createSessionDraftService
    >;
    const owner = attachments.mock.results[0]!.value as ReturnType<
      typeof attachmentOwner.createComposerAttachmentService
    >;
    const target = { kind: 'workspace' as const, nodeId: node.id, workspaceId: 'shared-workspace' };
    await page.identity.login({ username: 'first', password: 'password' });
    expect(window.location.reload).not.toHaveBeenCalled();
    const slot = drafts.forTarget(target);
    slot.input.value = 'Private first-account question';
    slot.persist();
    const pane = owner.forTarget(() => target);
    pane.add([new File(['image'], 'private.png', { type: 'image/png' })]);
    owner.openPreview(pane.attachments.value[0]!);
    await vi.waitFor(() => expect(sendBody).toHaveBeenCalledOnce());
    expect(paths.some((path) => path.endsWith('/uploads'))).toBe(false);
    expect(
      session.getItem('mar.account.v1.1.mar.workbench.draft.node-a.shared-workspace')
    ).not.toBeNull();
    try {
      await page.identity.login({ username: 'second', password: 'password' });
      expect(page.identity.admin.authenticated).toBe(false);
      expect(window.location.reload).toHaveBeenCalledOnce();
      expect(sendBody.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expect(pane.attachments.value).toEqual([]);
      expect(owner.preview.value).toBeUndefined();
      expect(revoked).toHaveBeenCalledWith('blob:first-account');
      expect(drafts.forTarget(target).input.value).toBe('');
      expect(
        session.getItem('mar.account.v1.1.mar.workbench.draft.node-a.shared-workspace')
      ).toBeNull();
      release();
      await flushComponent();
      expect(page.identity.admin.authenticated).toBe(false);
      expect(paths.some((path) => /\/(cancel|complete)$/.test(path))).toBe(false);
      expect(
        session.getItem('mar.account.v1.2.mar.workbench.draft.node-a.shared-workspace')
      ).toBeNull();
    } finally {
      release();
    }
  });
  it.each(
    (
      [
        'node-missing',
        'workspace-missing',
        'FORBIDDEN',
        'NODE_NOT_FOUND',
        'WORKSPACE_NOT_FOUND',
        '403',
        '404',
        'NODE_OFFLINE',
        'disconnected',
        'network',
        '500'
      ] as const
    ).flatMap((reason) =>
      (['message', 'queue'] as const).map((submission) => ({ reason, submission }))
    )
  )(
    'settles pending $submission according to actual Workspace selection invalidation: $reason',
    async ({ reason, submission }) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: vi.fn((key: string) => values.get(key) ?? null),
        setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
        removeItem: vi.fn((key: string) => void values.delete(key)),
        clear: vi.fn(() => values.clear()),
        get length() {
          return values.size;
        },
        key: (index: number) => [...values.keys()][index] ?? null
      };
      vi.stubGlobal('sessionStorage', storage);
      const created = vi.spyOn(draftOwner, 'createSessionDraftService');
      const { page } = controller();
      const drafts = created.mock.results[0]!.value as ReturnType<
        typeof draftOwner.createSessionDraftService
      >;
      const workspace: Workspace = { id: 'workspace-a', path: '/project', kind: 'DIRECTORY' };
      const session: Session = {
        id: 'session-a',
        workspaceId: workspace.id,
        runner: 'codex',
        externalSessionId: 'native-a',
        nativeControl: 'MAR_MANAGED',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['turn.start'] }
      };
      const target = {
        kind: 'session' as const,
        nodeId: node.id,
        workspaceId: workspace.id,
        sessionId: session.id
      };
      const manifest: NodeWorkbenchManifest = {
        manifestVersion: 1,
        observedAt: 1,
        conversation: { available: true, reasonCode: null }
      };
      let invalidate = false;
      let catalogReads = 0;
      let writes = 0;
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const path = new URL(String(input), location.href).pathname;
        if (
          path.endsWith('/messages') ||
          (path === '/api/queue-items/item' && init?.method === 'PATCH')
        ) {
          writes += 1;
          await pending;
          return new Response(
            JSON.stringify(
              submission === 'message'
                ? {
                    session,
                    run: {
                      id: 'late-run',
                      sessionId: session.id,
                      workspaceId: workspace.id,
                      status: 'COMPLETED',
                      startedAt: 1,
                      completedAt: 2
                    },
                    delivery: 'STARTED'
                  }
                : {}
            )
          );
        }
        if (path === '/api/workspaces') {
          catalogReads += 1;
          if (invalidate) {
            if (reason === 'network') throw new TypeError('Failed to fetch');
            if (reason === 'workspace-missing')
              return new Response(JSON.stringify({ workspaces: [] }));
            if (['403', '404', '500'].includes(reason))
              return new Response('{}', { status: Number(reason) });
            return new Response(JSON.stringify({ error: reason }), {
              status: reason === 'NODE_OFFLINE' ? 503 : 403
            });
          }
        }
        return new Response(
          JSON.stringify({
            manifest,
            workspaces: [workspace],
            sessions: [session],
            profiles: [],
            csrfToken: 'fixture'
          })
        );
      });
      await captured.seedNodes!([node]);
      captured.tree!.cacheWorkspaces(node.id, [workspace]);
      await captured.workspaceSelection!.select(target);
      await vi.waitFor(() => expect(captured.workspaceSelection!.loading.value).toBe(false));
      captured.setSessions!([session]);
      captured.setSession!(session.id);
      captured.setDraft!(false);
      await flushComponent();
      const slot = drafts.forTarget(target);
      slot.input.value = 'Pending input';
      if (submission === 'queue') {
        page.mainPaneController.state.queue.startEditing({
          queueItemId: 'item',
          content: 'Before edit'
        });
        page.mainPaneController.state.queue.editingContent.value = 'Pending queue edit';
      }
      slot.persist();
      const isolated = [
        { ...target, workspaceId: 'other-workspace' },
        { ...target, nodeId: 'other-node' }
      ].map((target) => {
        const slot = drafts.forTarget(target);
        slot.input.value = 'Other pending input';
        slot.persist();
        return { target, slot, settlement: slot.retain() };
      });
      const submitting =
        submission === 'message'
          ? page.mainPaneController.sendMessage()
          : page.mainPaneController.queueActions.save('item');
      try {
        await vi.waitFor(() => expect(writes).toBe(1));
        const revoked = !['NODE_OFFLINE', 'disconnected', 'network', '500'].includes(reason);
        const previousReads = catalogReads;
        invalidate = true;
        if (reason === 'node-missing') await captured.seedNodes!([]);
        if (reason === 'disconnected') await captured.seedNodes!([{ ...node, connected: false }]);
        await captured.workspaceSelection!.select(target);
        if (!['node-missing', 'disconnected'].includes(reason))
          await vi.waitFor(() => expect(catalogReads).toBeGreaterThan(previousReads));
        await vi.waitFor(() => expect(captured.workspaceSelection!.loading.value).toBe(false));
        await flushComponent();
        if (revoked) {
          expect(page.selection.workspaceTarget).toBeUndefined();
          expect(page.selection.workspaceTabs).toHaveLength(0);
        } else {
          expect(page.selection.workspaceTabs).toHaveLength(1);
          page.selection.strip.close(page.selection.workspaceTabs[0]!);
          await flushComponent();
        }
        storage.setItem.mockClear();
        storage.removeItem.mockClear();
        finish();
        await submitting;
        await flushComponent();
        if (revoked) {
          const draftWrites = [...storage.setItem.mock.calls, ...storage.removeItem.mock.calls]
            .map(([key]) => key.replace('mar.account.v1.1.', ''))
            .filter(
              (key) =>
                key.startsWith('mar.workbench.draft.') ||
                key.startsWith('mar.workbench.aside-draft.') ||
                key.startsWith('mar.workbench.queue-edit.')
            );
          expect(draftWrites).toEqual([]);
          expect(slot.input.value).toBe('Pending input');
          if (submission === 'queue')
            expect(slot.queueEdit.value?.content).toBe('Pending queue edit');
          storage.getItem.mockClear();
          drafts.forTarget(target);
          expect(storage.getItem).toHaveBeenCalledWith(
            `mar.account.v1.1.mar.workbench.draft.${node.id}.${workspace.id}`
          );
        } else {
          const restored = draftOwner.createSessionDraftService({
            target: ref(target),
            storage: createAccountStorage(storage as Storage, 1)
          });
          expect(restored.input.value).toBe(submission === 'message' ? '' : 'Pending input');
          expect(restored.queueEdit.value).toBeUndefined();
        }
        for (const other of isolated) {
          other.settlement.settle(() => {
            other.slot.input.value = '';
          });
          other.settlement.release();
          expect(
            draftOwner.createSessionDraftService({
              target: ref(other.target),
              storage: createAccountStorage(storage as Storage, 1)
            }).input.value
          ).toBe('');
        }
      } finally {
        finish();
        await submitting;
        for (const other of isolated) other.settlement.release();
      }
    }
  );
  it.each(
    (['node', 'workspace'] as const).flatMap((resource) =>
      (['success', 'failure', 'cancel'] as const).flatMap((outcome) =>
        (['message', 'queue'] as const).flatMap((submission) =>
          [false, true].map((closed) => ({ resource, outcome, submission, closed }))
        )
      )
    )
  )(
    'settles pending $submission only while its owner survives actual $resource removal: $outcome, closed $closed',
    async ({ resource, outcome, submission, closed }) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: vi.fn((key: string) => values.get(key) ?? null),
        setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
        removeItem: vi.fn((key: string) => void values.delete(key)),
        clear: vi.fn(() => values.clear()),
        get length() {
          return values.size;
        },
        key: (index: number) => [...values.keys()][index] ?? null
      };
      vi.stubGlobal('sessionStorage', storage);
      const created = vi.spyOn(draftOwner, 'createSessionDraftService');
      const { page } = controller();
      const drafts = created.mock.results[0]!.value as ReturnType<
        typeof draftOwner.createSessionDraftService
      >;
      const workspace: Workspace = {
        id: 'workspace-a',
        path: '/project',
        kind: 'DIRECTORY',
        manageable: true
      };
      const session: Session = {
        id: 'session-a',
        workspaceId: workspace.id,
        runner: 'codex',
        externalSessionId: 'native-a',
        nativeControl: 'MAR_MANAGED',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['turn.start'] }
      };
      const target = {
        kind: 'session' as const,
        nodeId: node.id,
        workspaceId: workspace.id,
        sessionId: session.id
      };
      await captured.seedNodes!([node]);
      captured.setTarget!(target);
      captured.setWorkspaces!([workspace]);
      captured.tree!.cacheWorkspaces(node.id, [workspace]);
      captured.tabs!.remember(node.id, node, workspace);
      await captured.seedManifest!({
        manifestVersion: 1,
        observedAt: 1,
        conversation: { available: true, reasonCode: null }
      });
      captured.setSessions!([session]);
      captured.setSession!(session.id);
      await flushComponent();
      const isolated = [
        { ...target, workspaceId: 'other-workspace' },
        { ...target, nodeId: 'other-node' }
      ].map((target) => {
        const slot = drafts.forTarget(target);
        slot.input.value = 'Other pending input';
        slot.persist();
        return { target, slot, settlement: slot.retain() };
      });
      const slot = drafts.forTarget(target);
      slot.input.value = 'Pending input';
      if (submission === 'queue') {
        page.mainPaneController.state.queue.startEditing({
          queueItemId: 'item',
          content: 'Before edit'
        });
        page.mainPaneController.state.queue.editingContent.value = 'Pending queue edit';
      }
      slot.persist();
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let writes = 0;
      let deletions = 0;
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const path = new URL(String(input), location.href).pathname;
        if (init?.method === 'DELETE') {
          deletions += 1;
          if (outcome === 'failure')
            return new Response(
              JSON.stringify({ code: 'REJECTED', message: 'Deletion rejected' }),
              { status: 409 }
            );
        }
        if (
          path.endsWith('/messages') ||
          (path === '/api/queue-items/item' && init?.method === 'PATCH')
        ) {
          writes += 1;
          await pending;
          return new Response(
            JSON.stringify(
              submission === 'message'
                ? {
                    session,
                    run: {
                      id: 'late-run',
                      sessionId: session.id,
                      workspaceId: workspace.id,
                      status: 'COMPLETED',
                      startedAt: 1,
                      completedAt: 2
                    },
                    delivery: 'STARTED'
                  }
                : {}
            )
          );
        }
        return new Response(JSON.stringify({ csrfToken: 'fixture', nodes: [], profiles: [] }));
      });
      vi.spyOn(MarMessageBox, 'confirm').mockImplementation(async (_message, _title, options) => {
        if (outcome === 'cancel') throw 'cancel';
        await options!.submit!(new AbortController().signal);
        return 'confirm' as Awaited<ReturnType<typeof MarMessageBox.confirm>>;
      });
      const submitting =
        submission === 'message'
          ? page.mainPaneController.sendMessage()
          : page.mainPaneController.queueActions.save('item');
      try {
        await vi.waitFor(() => expect(writes).toBe(1));
        if (closed) {
          page.selection.strip.close(
            page.selection.workspaceTabs.find((tab) => tab.workspaceId === workspace.id)!
          );
          await flushComponent();
        }
        if (resource === 'node') await captured.entities!.deleteNode(node);
        else await page.tree.removeWorkspace(node.id, workspace);
        expect(deletions).toBe(outcome === 'cancel' ? 0 : 1);
        if (outcome !== 'success' && !closed) {
          expect(page.selection.workspaceTabs.some((tab) => tab.workspaceId === workspace.id)).toBe(
            true
          );
          page.selection.strip.close(
            page.selection.workspaceTabs.find((tab) => tab.workspaceId === workspace.id)!
          );
        }
        await flushComponent();
        storage.setItem.mockClear();
        storage.removeItem.mockClear();
        finish();
        await submitting;
        await flushComponent();
        if (outcome === 'success') {
          const draftWriteKeys = [...storage.setItem.mock.calls, ...storage.removeItem.mock.calls]
            .map(([key]) => key.replace('mar.account.v1.1.', ''))
            .filter(
              (key) =>
                key.startsWith('mar.workbench.draft.') ||
                key.startsWith('mar.workbench.aside-draft.') ||
                key.startsWith('mar.workbench.queue-edit.')
            );
          expect(draftWriteKeys).toEqual([]);
          expect(slot.input.value).toBe('Pending input');
          if (submission === 'queue')
            expect(slot.queueEdit.value?.content).toBe('Pending queue edit');
          // A removed owner must not have recreated its slot or its Composer in the cache.
          storage.getItem.mockClear();
          drafts.forTarget(target);
          expect(storage.getItem).toHaveBeenCalledWith(
            `mar.account.v1.1.mar.workbench.draft.${node.id}.${workspace.id}`
          );
        } else {
          const restored = draftOwner.createSessionDraftService({
            target: ref(target),
            storage: createAccountStorage(storage as Storage, 1)
          });
          expect(restored.input.value).toBe(submission === 'message' ? '' : 'Pending input');
          expect(restored.queueEdit.value).toBeUndefined();
        }
        for (const other of isolated) {
          other.settlement.settle(() => {
            other.slot.input.value = '';
          });
          other.settlement.release();
          const invalidated =
            resource === 'node' && outcome === 'success' && other.target.nodeId === node.id;
          expect(
            draftOwner.createSessionDraftService({
              target: ref(other.target),
              storage: createAccountStorage(storage as Storage, 1)
            }).input.value
          ).toBe(invalidated ? 'Other pending input' : '');
        }
      } finally {
        finish();
        await submitting;
        for (const other of isolated) other.settlement.release();
      }
    }
  );
});
