import { captured, node, controller } from './support/page-controller-behavior-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type {
  PwaApplicationService,
  PwaApplicationState
} from '../../src/service/pwa-application-service.js';
import { STANDALONE_FILE_OPEN_EVENT } from '../../src/service/standalone-file-window-service.js';
import * as feedback from '../../src/service/message-feedback-service.js';
import { translate } from '../../src/service/locale-preference-service.js';
import type { NodeWorkbenchManifest, Session } from '../../src/model/workbench.js';
import { flushComponent } from './support/component-renderer.js';

describe('Workbench controller composition behavior', () => {
  it('gates navigation and removes only missing Aside targets from the active workspace', async () => {
    const { page } = controller();
    const workspace = { nodeId: 'node-a', workspaceId: 'workspace-a' };
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.10.1' }]);
    captured.setTarget!(workspace);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      sessionAside: { apiVersion: 1 },
      conversation: { available: true, reasonCode: null }
    });
    expect(captured.workspaceWatch?.sessionNavigation?.()).toBeUndefined();
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.69' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null }
    });
    expect(captured.workspaceWatch?.sessionNavigation?.()).toBeUndefined();
    await captured.seedManifest!({
      ...page.resources.nodeManifest!,
      sessionAside: { apiVersion: 1 }
    });
    captured.setDraft!(false);
    captured.setSession!('main');
    expect(page.aside.openAsideSession({ ...workspace, sessionId: 'gone' })).toBe(true);
    expect(captured.workspaceWatch?.sessionNavigation?.()).toEqual({
      sessionIds: ['gone'],
      summaryAnchors: [],
      limit: 100
    });

    const payload = { sessions: [], summaries: [], tree: null, missingSessionIds: ['gone'] };
    const query = captured.workspaceWatch!.sessionNavigation!()!;
    captured.workspaceWatch?.onSnapshot(
      'node-b',
      'workspace-a',
      { sessionNavigation: payload },
      'sessionNavigation',
      1,
      query
    );
    expect(page.aside.asideState?.sessions).toEqual(['gone']);
    captured.workspaceWatch?.onSnapshot(
      'node-a',
      'workspace-a',
      { sessionNavigation: payload },
      'sessionNavigation',
      1,
      query
    );
    expect(page.aside.asideState?.sessions).toEqual([]);
    expect(page.sessionList.sessionNavigationSnapshot).toBeUndefined();
    expect(captured.workspaceWatch!.sessionNavigation!()).toBeUndefined();
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 2,
      sessionAside: { apiVersion: 1 },
      sessionCollaboration: true,
      conversation: { available: true, reasonCode: null }
    });
    const updatedQuery = captured.workspaceWatch!.sessionNavigation!()!;
    expect(updatedQuery.summaryAnchors).toEqual(['main']);
    captured.workspaceWatch?.onSnapshot(
      'node-a',
      'workspace-a',
      { sessionNavigation: payload },
      'sessionNavigation',
      2,
      query
    );
    expect(page.sessionList.sessionNavigationSnapshot).toBeUndefined();
    const updatedPayload = { ...payload, missingSessionIds: [] };
    captured.workspaceWatch?.onSnapshot(
      'node-a',
      'workspace-a',
      { sessionNavigation: updatedPayload },
      'sessionNavigation',
      1,
      updatedQuery
    );
    expect(page.sessionList.sessionNavigationSnapshot).toMatchObject({
      ...workspace,
      ...updatedPayload
    });
    captured.setTarget!({ nodeId: 'node-b', workspaceId: 'workspace-a' });
    expect(page.sessionList.sessionNavigationSnapshot).toBeUndefined();
  });
  it('keeps an Aside title while the collaboration query changes without exposing the old graph', async () => {
    const { page } = controller();
    const workspace = { nodeId: 'node-a', workspaceId: 'workspace-a' };
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.69' }]);
    captured.setTarget!(workspace);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      sessionAside: { apiVersion: 1 },
      sessionCollaboration: true,
      conversation: { available: true, reasonCode: null }
    });
    captured.setDraft!(false);
    captured.setSession!('main');
    page.aside.openAsideSession({ ...workspace, sessionId: 'child' });
    const query = captured.workspaceWatch!.sessionNavigation!()!;
    const child = {
      id: 'child',
      parentSessionId: 'main',
      title: 'Child title',
      runner: 'codex',
      activity: 'IDLE',
      status: 'IDLE',
      lastActivityAt: 0
    };
    captured.workspaceWatch?.onSnapshot(
      'node-a',
      'workspace-a',
      {
        sessionNavigation: { sessions: [child], summaries: [], tree: null, missingSessionIds: [] }
      },
      'sessionNavigation',
      1,
      query
    );
    expect(page.aside.asideSessionMetadata).toEqual([child]);
    page.sessionList.setCollaborationAnchor('main');
    expect(page.sessionList.sessionNavigationSnapshot).toBeUndefined();
    expect(page.aside.asideSessionMetadata).toEqual([child]);
    captured.setTarget!({ nodeId: 'node-b', workspaceId: 'workspace-a' });
    expect(page.aside.asideSessionMetadata).toEqual([]);
  });
  it('opens the collaboration graph without a board and clears the requested board when hidden or closed', async () => {
    const { page } = controller();
    const workspace = { nodeId: 'node-a', workspaceId: 'workspace-a' };
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.69' }]);
    captured.setTarget!(workspace);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      sessionAside: { apiVersion: 1 },
      sessionCollaboration: true,
      conversation: { available: true, reasonCode: null }
    });
    captured.setDraft!(false);
    captured.setSession!('main');
    const query = () => captured.workspaceWatch!.sessionNavigation!();
    const summaries = [
      {
        anchorSessionId: 'main',
        descendantCount: 0,
        activeCount: 0,
        runningCount: 0,
        sleepingCount: 0,
        hasActiveDescendants: false,
        hasRunningCollaborators: true
      }
    ];
    captured.workspaceWatch?.onSnapshot(
      workspace.nodeId,
      workspace.workspaceId,
      { sessionNavigation: { sessions: [], summaries, tree: null, missingSessionIds: [] } },
      'sessionNavigation',
      1,
      query()
    );
    page.sessionList.setCollaborationAnchor('main');
    expect(query()).toMatchObject({
      treeAnchor: 'main',
      collaboration: {}
    });
    expect(query()?.collaboration?.boardSessionId).toBeUndefined();
    page.sessionList.setCollaborationBoard('peer');
    expect(query()).toMatchObject({
      treeAnchor: 'main',
      collaboration: { boardSessionId: 'peer' }
    });
    expect(page.sessionList.sessionNavigationSummaries).toEqual(summaries);
    expect(page.sessionList.sessionNavigationSnapshot).toBeUndefined();
    page.sessionList.setCollaborationBoard(undefined);
    expect(query()?.collaboration?.boardSessionId).toBeUndefined();
    page.sessionList.setCollaborationBoard('peer');
    page.sessionList.setCollaborationAnchor(undefined);
    expect(query()?.collaboration).toBeUndefined();
  });
  it.each(['ready', 'unlisted', 'changed-target', 'hidden', 'closed'] as const)(
    'waits for the live connection before opening session history (%s)',
    async (outcome) => {
      let resolveReady!: (ready: boolean) => void;
      captured.waitForReady.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveReady = resolve;
          })
      );
      const { page } = controller();
      const session: Session = {
        id: 'session-a',
        workspaceId: 'workspace-a',
        runner: 'codex',
        externalSessionId: 'native-a',
        activity: outcome === 'ready' ? 'RUNNING' : 'IDLE'
      };
      await captured.seedNodes!([node]);
      captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
      captured.setSessions!(outcome === 'unlisted' ? [] : [session]);
      let resolveSession!: (response: Response) => void;
      const details = new Promise<Response>((resolve) => (resolveSession = resolve));
      const watchRequests: Record<string, unknown>[] = [];
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        if (String(input).endsWith('/watch') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          watchRequests.push(body);
          queueMicrotask(() =>
            captured.live!.onWatchEvent?.({
              type: 'watch.session.snapshot',
              watchType: 'session',
              nodeId: 'node-a',
              workspaceId: 'workspace-a',
              sessionId: session.id,
              workbenchConnectionId: 'connection-a',
              watchId: body.watchId,
              nodeGeneration: 'generation-a',
              payload: { unit: 'SEGMENT', segments: [], nextCursor: null }
            })
          );
          return new Response(
            JSON.stringify({ watchId: body.watchId, nodeGeneration: 'generation-a' })
          );
        }
        return details;
      });
      const opening = page.selection.openSessionFromList(session.id);
      await flushComponent();
      expect(page.mainPaneController.state.conversation.loadingInitial.value).toBe(true);
      resolveSession(Response.json({ session }));
      await flushComponent();
      expect(captured.waitForReady).toHaveBeenCalledOnce();
      expect(watchRequests).toEqual([]);
      expect(page.mainPaneController.state.conversation.loadingInitial.value).toBe(true);
      expect(page.mainPaneController.state.conversation.initialLoadFailed.value).toBe(false);
      if (outcome === 'changed-target')
        captured.setTarget!({ nodeId: 'node-b', workspaceId: 'workspace-b' });
      if (outcome === 'hidden') Object.assign(document, { visibilityState: 'hidden' });
      if (outcome === 'ready' || outcome === 'unlisted' || outcome === 'hidden')
        captured.live!.onReady?.('connection-a', true);
      resolveReady(outcome !== 'closed');
      await flushComponent();
      page.mainPaneController.state.conversation.confirmInitialRender(
        page.mainPaneController.state.conversation.initialRenderVersion.value
      );
      await opening;
      const synchronized = outcome === 'ready' || outcome === 'unlisted';
      expect(watchRequests).toHaveLength(synchronized ? 1 : 0);
      expect(page.mainPaneController.state.conversation.initialLoadFailed.value).toBe(false);
      if (synchronized)
        expect(page.mainPaneController.state.conversation.loadingInitial.value).toBe(false);
    }
  );
  it.each([
    ['page reconnect', 'initial Watch failure'],
    ['page reconnect', 'session promoted to Main'],
    ['Node resync', 'initial Watch failure'],
    ['Node resync', 'session promoted to Main']
  ] as const)(
    'keeps Main visible when opening an Aside notification after %s: %s',
    async (recovery, scenario) => {
      const { page } = controller();
      const initialFailure = scenario === 'initial Watch failure';
      const currentGroup = initialFailure ? 'CHILD' : 'MAIN';
      const workspace = { nodeId: node.id, workspaceId: 'workspace-a' };
      const session: Session = {
        id: 'aside-session',
        workspaceId: workspace.workspaceId,
        runner: 'codex',
        externalSessionId: 'native-aside',
        sessionGroup: 'CHILD',
        activity: 'IDLE'
      };
      await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.69' }]);
      captured.setTarget!(workspace);
      captured.setWorkspaces!([{ id: workspace.workspaceId, path: '/project', kind: 'DIRECTORY' }]);
      const manifest = {
        manifestVersion: 1,
        observedAt: 1,
        conversation: { available: true, reasonCode: null },
        sessionGroups: { apiVersion: 1 },
        sessionAside: { apiVersion: 1 }
      } as const;
      await captured.seedManifest!(manifest);
      const requests: { watchId: string; workbenchConnectionId: string }[] = [];
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        if (String(input).endsWith('/workbench-capabilities')) return Response.json({ manifest });
        if (String(input).endsWith(`/${session.id}/watch`) && init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          requests.push(body);
          return requests.length === 1 && initialFailure
            ? Response.json({ code: 'SESSION_HISTORY_INITIAL_FAILED' }, { status: 500 })
            : Response.json({ watchId: body.watchId, nodeGeneration: 'generation-a' });
        }
        return Response.json({ session });
      });
      captured.live!.onReady?.('connection-a', true);
      page.aside.setAsideSurfaceVisible(true);
      expect(page.aside.openAsideSession({ ...workspace, sessionId: session.id })).toBe(true);
      const conversation = page.aside.asidePaneController.state.conversation;
      const snapshot = (request: (typeof requests)[number], sessionGroup: 'MAIN' | 'CHILD') =>
        captured.live!.onWatchEvent?.({
          ...request,
          ...workspace,
          type: 'watch.session.snapshot',
          watchType: 'session',
          sessionId: session.id,
          nodeGeneration: 'generation-a',
          payload: {
            kind: 'session-watch-snapshot',
            sequence: 1,
            session: { ...session, sessionGroup },
            runs: [],
            conversation: { unit: 'SEGMENT', segments: [], nextCursor: null }
          }
        });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      if (initialFailure) {
        await vi.waitFor(() => expect(conversation.initialLoadFailed.value).toBe(true));
      } else {
        snapshot(requests[0]!, 'CHILD');
        await flushComponent();
        conversation.confirmInitialRender(conversation.initialRenderVersion.value);
        await vi.waitFor(() => expect(conversation.loadingInitial.value).toBe(false));
      }

      if (recovery === 'Node resync') {
        captured.live!.onResyncRequired('another-node');
        await flushComponent();
        expect(requests).toHaveLength(1);
        captured.live!.onResyncRequired(node.id);
      } else captured.live!.onReady?.('connection-b', false);
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      expect(requests[1]!.watchId).not.toBe(requests[0]!.watchId);
      expect(requests[1]!.workbenchConnectionId).toBe(
        recovery === 'Node resync' ? 'connection-a' : 'connection-b'
      );
      const renderVersion = conversation.initialRenderVersion.value;
      snapshot(requests[0]!, 'CHILD');
      expect(conversation.initialRenderVersion.value).toBe(renderVersion);
      if (recovery === 'page reconnect')
        expect(conversation.initialLoadFailed.value).toBe(initialFailure);
      snapshot(requests[1]!, currentGroup);
      await flushComponent();
      conversation.confirmInitialRender(conversation.initialRenderVersion.value);
      expect(conversation.initialLoadFailed.value).toBe(false);
      expect(conversation.initialFailureCause.value).toBeUndefined();
      expect(page.sessionList.workspaceSessionGroup).toBe('MAIN');

      const now = Date.now();
      await captured.notificationOptions!.onNotificationClick!(
        {
          id: 'recovered-aside',
          source: 'server',
          kind: 'agent',
          title: 'Aside update',
          message: 'The Aside session has an update.',
          read: false,
          createdAt: now,
          updatedAt: now,
          expiresAt: now + 60_000,
          target: { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: session.id }
        },
        () => true
      );
      await flushComponent();
      expect(page.aside.asideSessionLocation).toMatchObject({
        ...workspace,
        sessionId: session.id
      });
      expect(requests).toHaveLength(2);
      expect(page.sessionList.workspaceSessionGroup).toBe('MAIN');
    }
  );
  it.each(['MAIN', undefined] as const)(
    'keeps a newly submitted main session reachable after opening New from %s',
    async (initialGroup) => {
      const { page } = controller();
      await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.19' }]);
      await captured.seedManifest!({
        manifestVersion: 1,
        observedAt: 1,
        ...(initialGroup === undefined ? {} : { sessionGroups: { apiVersion: 1 } }),
        conversation: { available: true, reasonCode: null }
      });
      captured.setWorkspaces!([{ id: 'workspace-a', path: '/project', kind: 'DIRECTORY' }]);
      captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
      let created = false;
      const main: Session = {
        id: 'created-main',
        workspaceId: 'workspace-a',
        runner: 'codex',
        externalSessionId: 'native-created',
        sessionGroup: 'MAIN',
        nativeControl: 'MAR_MANAGED',
        activity: 'IDLE'
      };
      const starts: Record<string, unknown>[] = [];
      let finishStart!: () => void;
      const pendingStart = new Promise<void>((resolve) => (finishStart = resolve));
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const url = new URL(String(input), location.href);
        if (url.pathname === '/api/agent-sessions/start') {
          starts.push(JSON.parse(String(init?.body)));
          await pendingStart;
          created = true;
          return new Response(
            JSON.stringify({
              session: main,
              run: {
                id: 'created-run',
                sessionId: main.id,
                workspaceId: main.workspaceId,
                status: 'COMPLETED',
                startedAt: 1,
                completedAt: 2
              },
              delivery: 'STARTED'
            })
          );
        }
        if (url.pathname === '/api/agent-sessions') {
          return new Response(
            JSON.stringify({
              sessions: created ? [main] : [],
              nextCursor: null
            })
          );
        }
        if (url.pathname === '/api/runner-profiles') {
          return Response.json({
            profiles: [
              {
                runner: 'codex',
                models: [],
                accessOptions: [],
                commands: [],
                capabilities: ['turn.start']
              }
            ]
          });
        }
        return new Response(JSON.stringify({ csrfToken: 'fixture', nodes: [], profiles: [] }));
      });
      await flushComponent();
      page.selection.openNewSessionComposer();
      await flushComponent();
      await page.mainPaneController.composer.loadProfiles();
      expect(page.mainPaneController.presentation.canUseComposer.value).toBe(true);
      page.mainPaneController.state.draft.input.value = 'Start a main session';
      page.mainPaneController.sendMessage();
      try {
        await vi.waitFor(() => expect(starts).toHaveLength(1));
        await flushComponent();
        expect(page.selection.draftSessionOpen).toBe(false);
        expect(page.selection.selectedSessionId).toMatch(/^draft:/);
        expect(page.mainPaneController.configuration.selectedSession.value?.id).toBe(
          page.selection.selectedSessionId
        );
        expect(page.mainPaneController.presentation.composerSessionOpen.value).toBe(true);
      } finally {
        finishStart();
      }
      await vi.waitFor(() => expect(page.selection.selectedSessionId).toBe(main.id));
      // The Node's next authoritative directory page makes the created identity reachable.
      await page.sessionList.refreshWorkspaceSessions();
      expect(page.sessionList.workspaceSessionGroup).toBe(
        initialGroup === undefined ? undefined : 'MAIN'
      );
      expect(page.mainPaneController.configuration.selectedSession.value?.id).toBe(main.id);
      expect(
        page.mainPaneController.conversationRuns.value.some((run) => run.id === 'created-run')
      ).toBe(true);
      expect(page.sessionList.visibleWorkspaceSessions.map((session) => session.id)).toContain(
        main.id
      );
      expect(page.sessionList.sessions.some((session) => session.id.startsWith('draft:'))).toBe(
        false
      );
      expect(starts).toHaveLength(1);
      expect(starts[0]).not.toHaveProperty('parentSessionId');
      expect(starts[0]).not.toHaveProperty('sessionGroup');
    }
  );
  it.each(['unfinished message', '/review unfinished message'])(
    'preserves the Main composer when opening a new session from an existing session: %s',
    async (input) => {
      const { page } = controller();
      captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
      captured.setSessions!([{ id: 'existing', workspaceId: 'workspace-a', runner: 'codex' }]);
      captured.setSession!('existing');
      const draft = page.mainPaneController.state.draft;
      draft.input.value = input;
      draft.references.value = [{ type: 'file', path: 'ref.ts', label: 'ref.ts' }];
      await flushComponent();

      page.selection.openNewSessionComposer();
      // The lifecycle fixture captures the Runner-change callback instead of installing its watcher.
      captured.lifecycle!.clearRunnerCommand();
      await flushComponent();

      expect(page.selection.draftSessionOpen).toBe(true);
      expect(draft.input.value).toBe(input);
      expect(draft.references.value).toEqual([{ type: 'file', path: 'ref.ts', label: 'ref.ts' }]);
    }
  );
  it('waits for a recovery snapshot only when the pane has a real session target', () => {
    const { page } = controller();
    captured.setTarget!({ nodeId: node.id, workspaceId: 'workspace-a' });
    const settled = page.mainPaneController.sessionRecoverySettled;
    captured.setSession!('draft:pending');
    expect(settled.value).toBe(true);
    captured.setSession!('session-a');
    expect(settled.value).toBe(false);
    page.mainPaneController.state.conversation.initialLoadFailed.value = true;
    expect(settled.value).toBe(true);
  });
  it('preserves the current draft when New Session is selected again', async () => {
    const { page } = controller();
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.19' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      sessionGroups: { apiVersion: 1 },
      conversation: { available: true, reasonCode: null }
    });
    captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
    page.selection.openNewSessionComposer();
    page.mainPaneController.state.draft.input.value = 'Keep this draft';
    await flushComponent();
    expect(page.selection.draftSessionOpen).toBe(true);
    expect(page.mainPaneController.state.draft.input.value).toBe('Keep this draft');

    page.selection.openNewSessionComposer();
    expect(page.sessionList.workspaceSessionGroup).toBe('MAIN');
    expect(page.mainPaneController.state.draft.input.value).toBe('Keep this draft');
  });
  it.each([
    ['quick', 'MAIN'],
    ['recent', 'MAIN'],
    ['explicit-target', 'MAIN'],
    ['quick', 'CHILD'],
    ['recent', 'CHILD'],
    ['explicit-target', 'CHILD']
  ] as const)(
    'aligns navigation through %s to %s while list selection stays unchanged',
    async (entry, targetGroup) => {
      const { page } = controller();
      const main = {
        id: 'existing-main',
        workspaceId: 'workspace-a',
        sessionGroup: targetGroup,
        runner: 'codex' as const,
        nativeControl: 'MAR_MANAGED' as const,
        externalSessionId: 'native-main',
        activity: 'IDLE' as const,
        control: { level: 'MANAGED' as const, capabilities: ['turn.start'] }
      };
      await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.19' }]);
      await captured.seedManifest!({
        manifestVersion: 1,
        observedAt: 1,
        sessionGroups: { apiVersion: 1 },
        conversation: { available: true, reasonCode: null }
      });
      captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
      captured.setSessions!([main]);
      const manifest = page.resources.nodeManifest;
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                session: main,
                sessions: [main],
                turns: [],
                nextCursor: null,
                profiles: [],
                manifest,
                workspaces: [{ id: 'workspace-a', path: '/project', kind: 'DIRECTORY' }]
              })
            )
        )
      );

      if (entry === 'quick') await page.selection.openSessionFromList(main.id);
      else if (entry === 'explicit-target') {
        await flushComponent();
        vi.mocked(fetch).mockClear();
        const opening = page.selection.openSessionGroupTarget({
          nodeId: 'node-a',
          workspaceId: 'workspace-a',
          sessionId: main.id
        });
        await flushComponent();
        page.mainPaneController.state.conversation.confirmInitialRender(
          page.mainPaneController.state.conversation.initialRenderVersion.value
        );
        await opening;
        expect(
          vi.mocked(fetch).mock.calls.some(([url]) => String(url).startsWith('/api/workspaces?'))
        ).toBe(false);
      } else {
        await flushComponent();
        vi.mocked(fetch).mockClear();
        await page.application.openRecentRun({
          nodeId: 'node-a',
          workspaceId: 'workspace-a',
          runId: 'recent-run',
          sessionId: main.id,
          sessionTitle: 'Existing main',
          runner: 'codex',
          status: 'SUCCEEDED',
          createdAt: 1,
          startedAt: 1,
          completedAt: 2,
          sortAt: 2,
          updatedAt: 2,
          version: 1
        });
        expect(
          vi.mocked(fetch).mock.calls.some(([url]) => String(url).startsWith('/api/workspaces?'))
        ).toBe(false);
      }
      await flushComponent();
      expect(page.selection.selectedSessionId).toBe(main.id);
      expect(page.sessionList.workspaceSessionGroup).toBe('MAIN');
    }
  );
  it('keeps Main when the Node manifest arrives after child navigation', async () => {
    const { page } = controller();
    const session: Session = {
      id: 'child-session',
      workspaceId: 'workspace-a',
      sessionGroup: 'CHILD',
      runner: 'codex'
    };
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.19' }]);
    captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
    captured.setSessions!([session]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ session, sessions: [session], turns: [] })))
    );
    const opening = page.selection.openSessionGroupTarget({
      nodeId: 'node-a',
      workspaceId: 'workspace-a',
      sessionId: session.id
    });
    await flushComponent();
    page.mainPaneController.state.conversation.confirmInitialRender(
      page.mainPaneController.state.conversation.initialRenderVersion.value
    );
    await opening;
    expect(page.sessionList.workspaceSessionGroup).toBeUndefined();
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      sessionGroups: { apiVersion: 1 },
      conversation: { available: true, reasonCode: null }
    });
    expect(page.sessionList.workspaceSessionGroup).toBe('MAIN');
  });
  it.each(['session list', 'session detail'] as const)(
    'keeps Main while loading a child through the %s',
    async (stage) => {
      const { page } = controller();
      const session: Session = {
        id: 'child-session',
        workspaceId: 'workspace-a',
        sessionGroup: 'CHILD',
        runner: 'codex'
      };
      await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.19' }]);
      await captured.seedManifest!({
        manifestVersion: 1,
        observedAt: 1,
        sessionGroups: { apiVersion: 1 },
        conversation: { available: true, reasonCode: null }
      });
      captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
      const main = {
        ...session,
        id: 'listed-main',
        externalSessionId: 'native-main',
        sessionGroup: 'MAIN' as const
      };
      captured.setSessions!(stage === 'session list' ? [] : [session]);
      let resolveDetail: (() => void) | undefined;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (
            resolveDetail === undefined &&
            (stage === 'session list'
              ? String(url).startsWith('/api/agent-sessions?')
              : String(url).startsWith('/api/agent-sessions/child-session?'))
          )
            await new Promise<void>((resolve) => (resolveDetail = resolve));
          if (String(url).startsWith('/api/agent-sessions?'))
            return Response.json({ sessions: [main], nextCursor: null });
          return Response.json({ session, turns: [] });
        })
      );
      const opening = page.selection.openSessionGroupTarget({
        nodeId: 'node-a',
        workspaceId: 'workspace-a',
        sessionId: session.id
      });
      await vi.waitFor(() => expect(resolveDetail).toBeDefined());
      resolveDetail!();
      await flushComponent();
      page.mainPaneController.state.conversation.confirmInitialRender(
        page.mainPaneController.state.conversation.initialRenderVersion.value
      );
      await opening;
      expect(page.sessionList.workspaceSessionGroup).toBe('MAIN');
      expect(page.selection.selectedSessionId).toBe(session.id);
      await page.sessionList.refreshWorkspaceSessions();
      expect(page.sessionList.visibleWorkspaceSessions.map((row) => row.id)).toEqual([main.id]);
      expect(page.selection.selectedSessionId).toBe(session.id);
    }
  );
  it.each([
    'new draft',
    'new draft before a failed lookup',
    'leave before a failed lookup'
  ] as const)('abandons scheduled session navigation after %s', async (action) => {
    const show = vi.spyOn(feedback, 'showMessage').mockImplementation(() => {});
    const { page } = controller(undefined, 'automations');
    const target = { nodeId: 'node-a', workspaceId: 'workspace-a', sessionId: 'linked-session' };
    const session: Session = {
      id: target.sessionId,
      workspaceId: target.workspaceId,
      runner: 'codex'
    };
    captured.setTarget!({ nodeId: target.nodeId, workspaceId: target.workspaceId });
    captured.setWorkspaces!([{ id: target.workspaceId, path: '/project', kind: 'DIRECTORY' }]);
    const lookup = Promise.withResolvers<Response>();
    const lookupStarted = Promise.withResolvers<void>();
    const detailRequested = vi.fn();
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).startsWith('/api/agent-sessions?')) {
        lookupStarted.resolve();
        return lookup.promise;
      }
      if (String(url).startsWith('/api/agent-sessions/linked-session?')) detailRequested();
      return Response.json({ session, turns: [], notifications: [], recentRuns: [] });
    });
    const opening = page.selection.openSessionGroupTarget(target);
    await lookupStarted.promise;
    expect(page.application.view).toBe('nodes');

    if (action !== 'leave before a failed lookup') {
      page.selection.openNewSessionComposer();
      expect(page.selection.draftSessionOpen).toBe(true);
    } else {
      page.application.selectNavigation('automations');
    }
    lookup.resolve(
      action === 'new draft'
        ? Response.json({ sessions: [session], nextCursor: null })
        : Response.json({}, { status: 503 })
    );
    await flushComponent();
    page.mainPaneController.state.conversation.confirmInitialRender(
      page.mainPaneController.state.conversation.initialRenderVersion.value
    );
    await opening;
    expect(show.mock.calls.map(([message]) => message).join('\n')).not.toMatch(
      /Unable to synchronize sessions|无法同步会话/
    );
    expect(detailRequested).not.toHaveBeenCalled();
    expect(page.selection.selectedSessionId).toBeUndefined();
    if (action !== 'leave before a failed lookup')
      expect(page.selection.draftSessionOpen).toBe(true);
    else expect(page.application.view).toBe('automations');
  });
  it('does not restart the Watch for a list switch when changing Workspace', async () => {
    const { page } = controller();
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.19' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      sessionGroups: { apiVersion: 1 },
      conversation: { available: true, reasonCode: null }
    });
    captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
    await flushComponent();
    captured.startWorkspace.mockClear();
    captured.restartWorkspace.mockClear();
    captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-b' });
    await flushComponent();
    expect(page.sessionList.workspaceSessionGroup).toBe('MAIN');
    expect(captured.startWorkspace).not.toHaveBeenCalled();
    expect(captured.restartWorkspace).not.toHaveBeenCalled();
  });
  it('does not let a cached child displace the last main session when paging', async () => {
    const { page } = controller();
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.19' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      sessionGroups: { apiVersion: 1 },
      conversation: { available: true, reasonCode: null }
    });
    captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
    const child: Session = {
      id: 'child',
      externalSessionId: 'native-child',
      workspaceId: 'workspace-a',
      runner: 'codex',
      sessionGroup: 'CHILD'
    };
    captured.setSessions!([child]);
    captured.setSession!(child.id);
    const mains = Array.from({ length: 31 }, (_, i) => ({
      ...child,
      id: `main-${i}`,
      externalSessionId: `native-${i}`,
      sessionGroup: 'MAIN' as const
    }));
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ sessions: mains.slice(0, 30), nextCursor: 'last' }))
      .mockResolvedValueOnce(Response.json({ sessions: mains.slice(30), nextCursor: null }));
    await page.sessionList.refreshWorkspaceSessions();
    expect(page.sessionList.visibleWorkspaceSessions).toHaveLength(30);
    await page.sessionList.loadMoreWorkspaceSessions();
    expect(page.sessionList.canLoadMoreWorkspaceSessions).toBe(false);
    expect(page.sessionList.visibleWorkspaceSessions.map((row) => row.id)).toEqual(
      mains.map((row) => row.id)
    );
    expect(page.selection.selectedSessionId).toBe(child.id);
  });
  it('shows only sessions in the current group page while retaining the selected session body', async () => {
    const { page } = controller();
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.19' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      sessionGroups: { apiVersion: 1 },
      conversation: { available: true, reasonCode: null }
    });
    captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
    captured.setSession!('body-session');
    captured.setSessions!([
      {
        id: 'body-session',
        workspaceId: 'workspace-a',
        runner: 'codex',
        externalSessionId: 'native-body',
        sessionGroup: 'MAIN'
      },
      {
        id: 'listed-main',
        workspaceId: 'workspace-a',
        runner: 'codex',
        externalSessionId: 'native-listed',
        sessionGroup: 'MAIN'
      },
      {
        id: 'cached-ghost',
        workspaceId: 'workspace-a',
        runner: 'codex',
        externalSessionId: 'native-ghost',
        sessionGroup: 'MAIN'
      }
    ]);
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          sessions: [
            {
              id: 'listed-main',
              workspaceId: 'workspace-a',
              runner: 'codex',
              externalSessionId: 'native-listed',
              sessionGroup: 'MAIN'
            }
          ],
          nextCursor: null
        })
      )
    );

    await page.sessionList.refreshWorkspaceSessions();

    expect(page.sessionList.sessions.map((session) => session.id)).toContain('body-session');
    expect(page.sessionList.sessions.map((session) => session.id)).toContain('cached-ghost');
    expect(page.sessionList.visibleWorkspaceSessions.map((session) => session.id)).toEqual([
      'listed-main'
    ]);
  });
  it('restores a Workspace Tab session list before workspace registration finishes', async () => {
    const { page } = controller();
    const workspaces = ['workspace-a', 'workspace-b'].map((id) => ({
      id,
      path: `/${id}`,
      kind: 'DIRECTORY' as const
    }));
    const manifest: NodeWorkbenchManifest = {
      manifestVersion: 1,
      observedAt: 1,
      sessionGroups: { apiVersion: 1 },
      conversation: { available: true, reasonCode: null }
    };
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.19' }]);
    await captured.seedManifest!(manifest);
    captured.tree!.cacheWorkspaces(node.id, workspaces);
    let holdRegistration = false;
    let release!: () => void;
    const registration = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'https://console.example.test');
      if (url.pathname === '/api/workspaces' && holdRegistration) await registration;
      const workspaceId = url.searchParams.get('workspaceId');
      return new Response(
        JSON.stringify({
          manifest,
          workspaces,
          profiles: [],
          sessions: [
            {
              id: `${workspaceId}-session`,
              workspaceId,
              runner: 'codex',
              externalSessionId: `${workspaceId}-native`,
              sessionGroup: 'MAIN'
            }
          ],
          nextCursor: null
        })
      );
    });
    for (const workspace of workspaces) {
      captured.tabs!.remember(node.id, node, workspace);
      await page.selection.strip.activate(
        page.selection.workspaceTabs.find((tab) => tab.workspaceId === workspace.id)!
      );
      await page.sessionList.refreshWorkspaceSessions();
      expect(page.sessionList.visibleWorkspaceSessions.map((session) => session.id)).toEqual([
        `${workspace.id}-session`
      ]);
    }
    holdRegistration = true;
    const switching = page.selection.strip.activate(
      page.selection.workspaceTabs.find((tab) => tab.workspaceId === 'workspace-a')!
    );
    await flushComponent();
    expect(page.sessionList.visibleWorkspaceSessions.map((session) => session.id)).toEqual([
      'workspace-a-session'
    ]);
    release();
    await switching;
    expect(page.sessionList.visibleWorkspaceSessions.map((session) => session.id)).toEqual([
      'workspace-a-session'
    ]);
  });
  it('does not project ordinary session broadcasts before a Session Watch initial', async () => {
    const { page } = controller();
    captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
    captured.setSession!('session-a');
    const session = {
      id: 'session-a',
      workspaceId: 'workspace-a',
      runner: 'codex' as const,
      externalSessionId: 'native-a',
      runnerTitle: 'Original title',
      activity: 'IDLE' as const
    };
    captured.setSessions!([session]);
    captured.live!.onEvent({
      nodeId: 'node-a',
      sequence: 1,
      category: 'session',
      payload: {
        session: { ...session, runnerTitle: 'Broadcast title', activity: 'RUNNING' }
      }
    });
    expect(page.sessionList.sessions).toEqual([session]);
  });
  it('toggles active mobile top menus without changing their selected page', async () => {
    const { page } = controller();
    await captured.authenticated!();
    page.layout.mobileViewport = true;
    for (const view of ['nodes', 'settings', 'management'] as const) {
      page.application.selectNavigation(view);
      expect(page.application.view).toBe(view);
      expect(page.layout.mobileSidebarOpen).toBe(true);
      page.application.selectNavigation(view);
      expect(page.application.view).toBe(view);
      expect(page.layout.mobileSidebarOpen).toBe(false);
    }
    page.application.selectNavigation('conversations');
    expect(page.layout.mobileSidebarOpen).toBe(false);
    page.application.selectNavigation('conversations');
    expect(page.layout.mobileSidebarOpen).toBe(true);
    page.application.selectNavigation('conversations');
    expect(page.layout.mobileSidebarOpen).toBe(false);
    page.application.selectNavigation('conversations');
    expect(page.layout.mobileSidebarOpen).toBe(true);
  });
  it.each(['nodes', 'conversations'] as const)(
    'switches to mobile %s content without opening a menu or retaining another tool surface',
    async (view) => {
      const { page } = controller();
      await captured.authenticated!();
      page.layout.mobileViewport = true;
      page.application.selectNavigation(view === 'nodes' ? 'conversations' : 'nodes');
      page.layout.openMobileWorkspaceSurface('terminal');
      page.application.selectNavigation(view);
      expect(page.application.view).toBe(view);
      expect(page.layout.mobileSidebarOpen).toBe(false);
      expect(page.layout.mobileUtilityPanel).toBeUndefined();
      expect(page.layout.mobileWorkspaceSurface).toBe('conversation');

      page.application.selectNavigation(view);
      expect(page.layout.mobileSidebarOpen).toBe(true);
      expect(page.layout.mobileUtilityPanel).toBeUndefined();
      page.layout.selectMobileUtilityPanel('activity');
      page.application.selectNavigation(view === 'nodes' ? 'conversations' : 'nodes');
      expect(page.layout.mobileSidebarOpen).toBe(false);
      expect(page.layout.mobileUtilityPanel).toBeUndefined();
    }
  );
  it('replaces hosted history and utility drawers when switching mobile menus', () => {
    const { page } = controller();
    page.layout.mobileViewport = true;
    page.application.selectNavigation('conversations');
    page.application.selectNavigation('conversations');
    expect(page.layout.mobileSidebarOpen).toBe(true);
    page.layout.selectMobileUtilityPanel('activity');
    expect(page.layout.mobileSidebarOpen).toBe(true);
    expect(page.layout.mobileUtilityPanel).toBe('activity');
    page.application.selectNavigation('conversations');
    expect(page.layout.mobileUtilityPanel).toBeUndefined();
    expect(page.layout.mobileSidebarOpen).toBe(true);
    page.layout.selectMobileUtilityPanel('activity');
    page.application.selectNavigation('settings');
    expect(page.layout.mobileUtilityPanel).toBeUndefined();
    expect(page.layout.mobileSidebarOpen).toBe(true);
  });
  it('replaces hosted related files with global navigation without retaining a hidden tool layer', () => {
    const { page } = controller();
    page.layout.mobileViewport = true;
    page.application.selectNavigation('conversations');
    page.conversation.conversationMobileFilesOpen = true;
    page.layout.selectMobileUtilityPanel('activity');
    expect(page.conversation.conversationMobileFilesOpen).toBe(false);
    expect(page.layout.mobileUtilityPanel).toBe('activity');
    page.conversation.conversationMobileFilesOpen = true;
    page.application.selectNavigation('nodes');
    expect(page.conversation.conversationMobileFilesOpen).toBe(false);
    expect(page.layout.mobileSidebarOpen).toBe(false);
  });
  it('replaces a mobile utility menu with the active Work resource menu', async () => {
    const { page } = controller();
    await captured.authenticated!();
    page.layout.mobileViewport = true;
    page.layout.selectMobileUtilityPanel('activity');
    page.application.selectNavigation('nodes');
    expect(page.layout.mobileUtilityPanel).toBeUndefined();
    expect(page.layout.mobileSidebarOpen).toBe(true);
    page.application.selectNavigation('nodes');
    expect(page.layout.mobileSidebarOpen).toBe(false);
  });
  it('consumes host navigation and version rather than recreating defaults', () => {
    const { page, navigation, management } = controller();
    expect(page.application.view).toBe(navigation.view.value);
    expect(page.application.webVersion).toBe('9.8.7-fixture');
    expect(page.application.managementSection).toBe('custom-system');
    expect(page.application.managementItems.map((item) => item.id)).toEqual(['custom-nodes']);
    expect(management.items).toHaveBeenCalledWith(page.identity.admin);
  });
  it('ignores stale notifications and routes an existing notification through the service', async () => {
    const { page } = controller();
    page.application.view = 'settings';
    captured.notificationService!.notify({
      id: 'upload-a',
      kind: 'upload',
      title: 'Upload done',
      message: 'Ready',
      target: { nodeId: 'node-a' }
    });
    const notification = captured.notificationService!.notifications.value[0]!;
    captured.notificationService!.notifications.value = [];
    await page.application.openWorkbenchNotification(notification);
    expect(page.application.view).toBe('settings');
    captured.notificationService!.notifications.value = [notification];
    await page.application.openWorkbenchNotification(notification);
    expect(page.application.view).toBe('nodes');
    expect(captured.notificationService!.notifications.value[0]!.read).toBe(true);
  });
  it('retains a pending update after an apply failure and clears it when the document is already on that build', async () => {
    let listener!: (state: PwaApplicationState) => void;
    const initial: PwaApplicationState = { offline: 'ready', checked: true };
    const applyUpdate = vi.fn().mockResolvedValue('UNAVAILABLE');
    const pwa = {
      state: ref(initial),
      applyUpdate,
      subscribe(callback: (state: PwaApplicationState) => void) {
        listener = callback;
        callback(initial);
        return () => undefined;
      }
    } as unknown as PwaApplicationService;
    const { page } = controller(pwa);
    await captured.authenticated!();
    expect(captured.notificationService!.notifications.value).toEqual([]);
    listener({
      offline: 'ready',
      checked: true,
      update: { mode: 'worker', action: 'activate', version: '9.8.7', buildId: 'new-build' }
    });
    expect(captured.notificationService!.notifications.value).toEqual([
      expect.objectContaining({ kind: 'web-update', action: 'RELOAD_PAGE' })
    ]);
    expect(applyUpdate).not.toHaveBeenCalled();
    await page.application.openWorkbenchNotification(
      captured.notificationService!.notifications.value[0]!
    );
    expect(applyUpdate).toHaveBeenCalledOnce();
    expect(applyUpdate).toHaveBeenCalledWith();
    listener({
      offline: 'preparing',
      checked: true,
      unavailableUpdate: {
        mode: 'worker',
        action: 'activate',
        version: '9.8.7',
        buildId: 'new-build'
      }
    });
    expect(captured.notificationService!.notifications.value).toEqual([
      expect.objectContaining({ kind: 'web-update', read: false })
    ]);
    listener({
      offline: 'preparing',
      checked: true,
      reload: { mode: 'worker', action: 'reload', version: '9.8.7', buildId: 'new-build' }
    });
    expect(captured.notificationService!.notifications.value).toEqual([
      expect.objectContaining({ kind: 'web-update', action: 'RELOAD_PAGE' })
    ]);
    listener({
      offline: 'preparing',
      checked: true,
      reload: { mode: 'worker', action: 'activate', version: '9.8.7', buildId: 'new-build' }
    });
    expect(captured.notificationService!.notifications.value).toEqual([]);
    listener({
      offline: 'preparing',
      checked: true,
      reload: { mode: 'worker', action: 'reload', version: '9.8.7', buildId: 'other-build' }
    });
    expect(captured.notificationService!.notifications.value).toEqual([]);
  });
  it('keeps the update already detected before the authenticated notification view starts', async () => {
    const initial: PwaApplicationState = {
      offline: 'online',
      checked: true,
      update: { mode: 'online', action: 'reload', version: '9.8.7', buildId: 'new-build' }
    };
    controller({
      state: ref(initial),
      subscribe(callback: (state: PwaApplicationState) => void) {
        callback(initial);
        return () => undefined;
      }
    } as unknown as PwaApplicationService);
    await captured.authenticated!();
    expect(captured.notificationService!.notifications.value).toEqual([
      expect.objectContaining({ kind: 'web-update', read: false })
    ]);
  });
  it('reports an unavailable waiting update as a failed check, not the latest version', async () => {
    const failure = new Error('Waiting worker not ready');
    const pwa = {
      state: ref<PwaApplicationState>({ offline: 'ready', checked: true }),
      checkForUpdate: vi.fn().mockRejectedValue(failure)
    } as unknown as PwaApplicationService;
    const showMessage = vi.spyOn(feedback, 'showMessage').mockImplementation(() => undefined);
    const { page } = controller(pwa);
    await page.application.checkForUpdates();
    expect(showMessage).toHaveBeenCalledWith(translate('webUpdate.checkFailed'), 'error', failure);
    expect(showMessage).not.toHaveBeenCalledWith(translate('webUpdate.upToDate'), 'info');
  });
  it('revalidates the application directory on first ready after a failed handshake', async () => {
    controller();
    await flushComponent();
    vi.mocked(fetch)
      .mockClear()
      .mockImplementation(async () => Response.json({ items: [] }));
    captured.live!.onDisconnected?.();
    captured.live!.onReady?.('first', false);
    await flushComponent();
    const reads = () =>
      vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === '/api/experimental/apps');
    expect(reads()).toHaveLength(1);
    captured.live!.onDisconnected?.();
    captured.live!.onReady?.('second', true);
    captured.live!.onConnectionRestored?.(true);
    await flushComponent();
    expect(reads()).toHaveLength(2);
  });
  it.each([true, false])(
    'refreshes restored Node state without duplicate workspace Watch (resumed=%s)',
    async (resumed) => {
      const { page } = controller();
      const chats = page.conversation.conversationWorkspace;
      chats.personalAgentBinding.value = {
        revision: 1,
        autoHandle: false,
        autoRevision: 0,
        autoPreferenceSupported: true,
        bound: true,
        item: null
      };
      const resetActivity = vi.spyOn(chats, 'clearActivity');
      const refreshBinding = vi
        .spyOn(chats, 'refreshPersonalAgent')
        .mockImplementation(() => undefined);
      captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
      await captured.seedNodes!([{ ...node, connected: false }]);
      vi.mocked(fetch).mockImplementation(async (input) =>
        Response.json(
          String(input) === '/api/experimental/apps' ? { items: [] } : { nodes: [node] }
        )
      );
      const recover = vi.spyOn(captured.notificationService!, 'recover').mockResolvedValue();
      captured.live!.onConnectionRestored?.(resumed);
      captured.live!.onReady?.('connection-a', resumed);
      await flushComponent();
      expect(fetch).toHaveBeenCalledWith('/api/nodes', expect.anything());
      expect(recover).toHaveBeenCalledOnce();
      expect(resetActivity).toHaveBeenCalledExactlyOnceWith();
      expect(refreshBinding).toHaveBeenCalledOnce();
      expect(captured.startWorkspace).toHaveBeenCalledTimes(resumed ? 0 : 1);
      expect(captured.restartWorkspace).not.toHaveBeenCalled();
    }
  );
  it.each([true, false])(
    'defers hidden workspace recovery until visible (resumed=%s)',
    async (resumed) => {
      controller();
      captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
      await captured.seedNodes!([node]);
      vi.spyOn(captured.notificationService!, 'recover').mockResolvedValue();
      Object.assign(document, { visibilityState: 'hidden' });
      captured.lifecycle!.handleSessionWatchVisibility();
      captured.startWorkspace.mockClear();
      captured.restartWorkspace.mockClear();
      captured.live!.onReady?.('connection-b', resumed);
      if (resumed) captured.live!.onReconnect();
      expect(captured.startWorkspace).not.toHaveBeenCalled();
      expect(captured.restartWorkspace).not.toHaveBeenCalled();
      Object.assign(document, { visibilityState: 'visible' });
      captured.lifecycle!.handleSessionWatchVisibility();
      expect(captured.startWorkspace).toHaveBeenCalledExactlyOnceWith('workspace-a');
    }
  );
  it('releases standalone intents and late route updates when its file owner is disposed', async () => {
    const { page } = controller();
    page.identity.admin = {
      authenticated: true,
      mustChangePassword: false,
      isAdmin: true,
      managementWritable: true
    };
    await captured.seedNodes!([node]);
    captured.setTarget!({ nodeId: node.id, workspaceId: 'workspace-a' });
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null }
    });
    let finish!: () => void;
    const opening = new Promise<void>((resolve) => (finish = resolve));
    const openFile = vi
      .fn()
      .mockImplementationOnce(() => opening)
      .mockResolvedValue(undefined);
    captured.standaloneOpen = openFile;
    const intent = (path: string) =>
      new CustomEvent(STANDALONE_FILE_OPEN_EVENT, {
        cancelable: true,
        detail: {
          url: `/console?standaloneFile=1&nodeId=node-a&workspaceId=workspace-a&path=${path}`
        }
      });
    try {
      window.dispatchEvent(intent('first.ts'));
      await flushComponent();
      expect(openFile).toHaveBeenCalledTimes(1);
      vi.mocked(history.replaceState).mockClear();
      page.files.fileWorkbench.dispose();
      const next = intent('next.ts');
      window.dispatchEvent(next);
      expect(next.defaultPrevented).toBe(false);
      finish();
      await flushComponent();
      expect(openFile).toHaveBeenCalledTimes(1);
      expect(history.replaceState).not.toHaveBeenCalled();
    } finally {
      finish();
      await flushComponent();
    }
  });
  it.each([false, true])(
    'serializes pending file intents and recovers after the first open (failed=%s)',
    async (failed) => {
      const { page } = controller();
      page.identity.admin = {
        authenticated: true,
        mustChangePassword: false,
        isAdmin: true,
        managementWritable: true
      };
      await captured.seedNodes!([node]);
      captured.setTarget!({ nodeId: node.id, workspaceId: 'workspace-a' });
      await captured.seedManifest!({
        manifestVersion: 1,
        observedAt: 1,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null }
      });
      let finish!: () => void;
      let reject!: (error: Error) => void;
      const first = new Promise<void>((resolve, fail) => {
        finish = resolve;
        reject = fail;
      });
      let finishSecond!: () => void;
      const second = new Promise<void>((resolve) => {
        finishSecond = resolve;
      });
      const openFile = vi
        .fn()
        .mockImplementationOnce(() => first)
        .mockImplementationOnce(() => second);
      captured.standaloneOpen = openFile;
      const open = (path: string) =>
        window.dispatchEvent(
          new CustomEvent(STANDALONE_FILE_OPEN_EVENT, {
            detail: {
              url: `/console?standaloneFile=1&nodeId=node-a&workspaceId=${page.selection.workspaceTarget!.workspaceId}&path=${path}`
            }
          })
        );
      open('first.ts');
      await flushComponent();
      expect(openFile).toHaveBeenCalledTimes(1);
      vi.mocked(history.replaceState).mockClear();
      captured.setTarget!({ nodeId: node.id, workspaceId: 'workspace-b' });
      open('second.ts');
      await flushComponent();
      expect(openFile).toHaveBeenCalledTimes(1);
      expect(page.files.standaloneFileLoading).toBe(true);
      if (failed) reject(new Error('First open failed'));
      else finish();
      await flushComponent();
      expect(openFile).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ path: 'second.ts', nodeId: 'node-a', workspaceId: 'workspace-b' })
      );
      expect(history.replaceState).not.toHaveBeenCalled();
      expect(page.files.standaloneFileError).toBe(false);
      expect(page.files.standaloneFileLoading).toBe(true);
      finishSecond();
      await flushComponent();
      expect(page.files.standaloneFileLoading).toBe(false);
      expect(page.files.standaloneFileError).toBe(false);
      expect(String(vi.mocked(history.replaceState).mock.lastCall?.[2])).toContain(
        'path=second.ts'
      );
      expect(page.selection.workspaceTarget?.workspaceId).toBe('workspace-b');
    }
  );
  it('waits for the manifest, reports unavailable files, and accepts a later retry', async () => {
    const { page } = controller();
    page.identity.admin = {
      authenticated: true,
      mustChangePassword: false,
      isAdmin: true,
      managementWritable: true
    };
    await captured.seedNodes!([node]);
    captured.setTarget!({ nodeId: node.id, workspaceId: 'workspace-a' });
    captured.capability!.selectNode(node.id);
    const openFile = vi.fn(async () => undefined);
    captured.standaloneOpen = openFile;
    const open = () =>
      window.dispatchEvent(
        new CustomEvent(STANDALONE_FILE_OPEN_EVENT, {
          detail: {
            url: '/console?standaloneFile=1&nodeId=node-a&workspaceId=workspace-a&path=retry.ts'
          }
        })
      );
    open();
    await flushComponent();
    expect(openFile).not.toHaveBeenCalled();
    expect(page.files.standaloneFileLoading).toBe(true);
    expect(page.files.standaloneFileError).toBe(false);
    captured.capability!.invalidateNodeManifest(node.id);
    await flushComponent();
    expect(page.files.standaloneFileLoading).toBe(false);
    expect(page.files.standaloneFileError).toBe(true);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null }
    });
    open();
    await flushComponent();
    expect(openFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'retry.ts', nodeId: 'node-a', workspaceId: 'workspace-a' })
    );
    expect(page.files.standaloneFileLoading).toBe(false);
    expect(page.files.standaloneFileError).toBe(false);
  });
});
