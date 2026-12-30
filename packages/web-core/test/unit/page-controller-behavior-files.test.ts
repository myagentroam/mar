import { captured, mounted, node, controller } from './support/page-controller-behavior-fixture.js';
import type { SessionHistoryWindow } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import * as directCoordinator from '../../src/service/workbench-direct-transport-coordinator.js';
import * as snapshotRefresh from '../../src/service/session-snapshot-refresh-service.js';
import * as directRead from '../../src/service/workspace-direct-file-read-service.js';
import * as directObject from '../../src/service/workspace-direct-object-url-service.js';
import * as directDownload from '../../src/service/workspace-direct-download-stream-service.js';
import * as fileStreamClient from '../../src/service/workspace-file-stream-client.js';
import * as draftOwner from '../../src/service/session-draft-service.js';
import { createWorkspaceFileTabService } from '../../src/service/workspace-file-tab-service.js';
import type {
  PwaApplicationService,
  PwaApplicationState
} from '../../src/service/pwa-application-service.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import * as feedback from '../../src/service/message-feedback-service.js';
import type { Session } from '../../src/model/workbench.js';
import { flushComponent } from './support/component-renderer.js';

describe('Workbench controller composition behavior', () => {
  it('releases draft cache owners on actual tab close and account sign-out', async () => {
    const created = vi.spyOn(draftOwner, 'createSessionDraftService');
    const { page } = controller();
    const owner = created.mock.results[0]!.value as ReturnType<
      typeof draftOwner.createSessionDraftService
    >;
    const a = { kind: 'workspace' as const, nodeId: node.id, workspaceId: 'a' };
    const b = { kind: 'workspace' as const, nodeId: node.id, workspaceId: 'b' };
    await captured.seedNodes!([node]);
    captured.tabs!.remember(node.id, node, { id: 'a', path: '/a', kind: 'DIRECTORY' });
    captured.tabs!.remember(node.id, node, { id: 'b', path: '/b', kind: 'DIRECTORY' });
    captured.setTarget!(b);
    await nextTick();
    const first = owner.forTarget(a);
    page.selection.strip.close(
      page.selection.workspaceTabs.find((tab) => tab.workspaceId === 'a')!
    );
    expect(owner.forTarget(a)).not.toBe(first);
    const second = owner.forTarget(b);
    captured.signedOut!();
    await nextTick();
    expect(owner.forTarget(b)).not.toBe(second);
  });
  it('does not reuse the previous account Changes fetch after signing out', async () => {
    const { page } = controller();
    const workspace = { id: 'workspace-a', path: '/project', kind: 'GIT_WORKSPACE' as const };
    const activate = async () => {
      await captured.seedNodes!([node]);
      captured.setTarget!({ nodeId: node.id, workspaceId: workspace.id });
      await flushComponent();
      captured.tree!.cacheWorkspaces(node.id, [workspace]);
      captured.setWorkspaces!([workspace]);
      await captured.seedManifest!({
        manifestVersion: 1,
        observedAt: 1,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        git: { available: true, reasonCode: null, supportsHistory: true }
      });
    };
    let fetches = 0;
    vi.mocked(fetch).mockImplementation(async (request) => {
      const result = String(request).includes('/git/fetch')
        ? { fetchFailed: ++fetches === 1, updated: false }
        : { changes: [] };
      return new Response(JSON.stringify(result));
    });
    await activate();
    await page.files.workspaceGit.loadChanges(true);
    await vi.waitFor(() => expect(page.files.workspaceGit.changesFetchFailed.value).toBe(true));
    captured.signedOut!();
    await flushComponent();
    await activate();
    await page.files.workspaceGit.loadChanges(true);
    await vi.waitFor(() => expect(fetches).toBe(2));
    expect(page.files.workspaceGit.changesFetchFailed.value).toBe(false);
  });
  it('provides complete resource and selection state before either Pane connects', () => {
    controller();
    expect(captured.paneConstruction).toEqual([
      { workspace: undefined, ready: false, revision: 0, connected: false },
      { workspace: undefined, ready: false, revision: 0, connected: false }
    ]);
  });
  it('repairs the Aside paging cursor through its own recent-window read after overflow', async () => {
    const { page } = controller();
    const workspace = { nodeId: 'node-a', workspaceId: 'workspace-a' };
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.69' }]);
    captured.setTarget!(workspace);
    captured.setWorkspaces!([{ id: workspace.workspaceId, path: '/project', kind: 'DIRECTORY' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 }
    });
    expect(page.aside.openAsideSession({ ...workspace, sessionId: 'aside' })).toBe(true);
    const segment = (index: number) => ({
      id: `segment-${index}`,
      sessionId: 'aside',
      turnId: `turn-${index}`,
      runId: null,
      index: 0,
      status: 'SUCCEEDED',
      items: []
    });
    const previous = vi.mocked(fetch).getMockImplementation()!;
    const reads: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = String(input);
      if (!path.startsWith('/api/agent-sessions/aside/turns?')) return previous(input, init);
      reads.push(path);
      return new Response(
        JSON.stringify({
          unit: 'SEGMENT',
          segments: Array.from({ length: 15 }, (_, offset) => segment(16 + offset)),
          nextCursor: 'before-segment-16'
        })
      );
    });
    const history = page.aside.asidePaneController.state.conversation;
    const projected = (index: number) => ({ ...segment(index), segmentIndex: 0 });
    history.projection.restoreWindow(
      Array.from({ length: 30 }, (_, index) => projected(index)),
      'older'
    );
    history.projection.mergeLatest({ turns: [projected(30)], nextCursor: 'before-segment-30' });
    expect(history.nextCursor.value).toBeNull();
    await vi.waitFor(() => expect(history.nextCursor.value).toBe('before-segment-16'));
    expect(reads).toEqual(['/api/agent-sessions/aside/turns?nodeId=node-a&limit=15&unit=SEGMENT']);
    expect(history.turns.value[0]?.id).toBe('segment-16');
  });
  it('does not restore an old Aside message after clearing and reopening the same session', async () => {
    const { page } = controller();
    const workspace = { nodeId: node.id, workspaceId: 'workspace-a' };
    const session: Session = {
      id: 'clear-aside',
      workspaceId: workspace.workspaceId,
      runner: 'mar-agent',
      externalSessionId: 'native-aside',
      activity: 'IDLE',
      control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
    };
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.69' }]);
    captured.setTarget!(workspace);
    captured.setWorkspaces!([{ id: workspace.workspaceId, path: '/project', kind: 'DIRECTORY' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 }
    });
    captured.setSessions!([session]);
    const watchRequests: { watchId: string; workbenchConnectionId: string }[] = [];
    const lookupResponse = Promise.withResolvers<Response>();
    const lookup = vi.fn(() => lookupResponse.promise);
    const clear = vi.fn(() => Response.json({ session }));
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith('/history/window')) return lookup();
      if (path.endsWith('/commands') && init?.method === 'POST') return clear();
      if (path.endsWith(`/${session.id}/watch`) && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        watchRequests.push(body);
        return Response.json({ watchId: body.watchId, nodeGeneration: 'generation-a' });
      }
      return Response.json({ session, csrfToken: 'fixture' });
    });
    const pane = page.aside.asidePaneController;
    const segment = {
      id: 'old-segment',
      sessionId: session.id,
      turnId: 'old-turn',
      runId: null,
      index: 0,
      status: 'SUCCEEDED',
      startedAt: 1,
      completedAt: 2,
      items: [
        {
          id: 'old-item',
          sessionId: session.id,
          turnId: 'old-turn',
          runId: null,
          parentItemId: null,
          sourceSequence: 1,
          revision: 1,
          kind: 'assistant_message',
          status: 'COMPLETED',
          startedAt: 1,
          completedAt: 2,
          payload: { text: 'Cleared message', format: 'markdown', model: null }
        }
      ]
    } satisfies SessionHistoryWindow['segments'][number];
    async function applySnapshot(index: number, segments: SessionHistoryWindow['segments']) {
      await vi.waitFor(() => expect(watchRequests).toHaveLength(index + 1));
      captured.live!.onWatchEvent?.({
        ...watchRequests[index]!,
        ...workspace,
        type: 'watch.session.snapshot',
        watchType: 'session',
        sessionId: session.id,
        nodeGeneration: 'generation-a',
        payload: {
          kind: 'session-watch-snapshot',
          sequence: index + 1,
          session,
          runs: [],
          conversation: { unit: 'SEGMENT', segments, nextCursor: null }
        }
      });
      await flushComponent();
      const conversation = pane.state.conversation;
      conversation.confirmInitialRender(conversation.initialRenderVersion.value);
    }

    captured.live!.onReady?.('connection-a', true);
    page.aside.setAsideSurfaceVisible(true);
    const opening = page.selection.openSession(session.id, {
      pane: 'aside',
      message: { anchor: { segmentId: segment.id, itemId: segment.items[0]!.id } }
    });
    const openingError = opening.catch((error: unknown) => error);
    await applySnapshot(0, [segment]);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    vi.spyOn(MarMessageBox, 'confirm').mockResolvedValue('confirm');
    pane.selectCommand({
      id: 'clear',
      runner: 'mar-agent',
      label: '/clear',
      description: 'Clear session history',
      inputHint: '/clear',
      source: 'MAR_RUNTIME',
      interaction: 'DESTRUCTIVE_ACTION',
      available: true,
      reasonCode: null
    });
    await applySnapshot(1, []);
    expect(clear).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(pane.loading.value).toBe(false));
    lookupResponse.resolve(
      Response.json({ beforeCursor: null, afterCursor: null, segments: [segment] })
    );
    const error = await openingError;
    expect(pane.anchoredHistory.reading.value).toBe(false);
    expect(pane.state.conversation.turns.value).toEqual([]);
    expect(error).toMatchObject({ code: 'SESSION_HISTORY_ANCHOR_NOT_FOUND' });
  });
  it('keeps history operation loading independent for Main and Aside', () => {
    const { page } = controller();
    const main = page.mainPaneController;
    const aside = page.aside.asidePaneController;
    main.state.conversation.loadingInitial.value = false;
    aside.state.conversation.loadingInitial.value = false;
    expect(captured.histories).toHaveLength(2);
    expect(captured.submissionAvailable.map((available) => available('action'))).toEqual([
      true,
      true
    ]);
    expect(main.loading.value).toBe(false);
    expect(aside.loading.value).toBe(false);
    captured.histories[0]!.pending.value = true;
    expect(main.loading.value).toBe(true);
    expect(aside.loading.value).toBe(false);
    expect(captured.submissionAvailable.map((available) => available('action'))).toEqual([
      false,
      true
    ]);
    captured.histories[1]!.pending.value = true;
    captured.histories[0]!.pending.value = false;
    expect(main.loading.value).toBe(false);
    expect(aside.loading.value).toBe(true);
    expect(captured.submissionAvailable.map((available) => available('action'))).toEqual([
      true,
      false
    ]);
    captured.histories[1]!.pending.value = false;
    expect(aside.loading.value).toBe(false);
    expect(captured.submissionAvailable.map((available) => available('action'))).toEqual([
      true,
      true
    ]);
  });
  it('protects suspended drafts on unload but permits PWA updates and removes its listener on unmount', () => {
    const isReloadingForUpdate = vi.fn(() => false);
    const { page } = controller({
      state: ref<PwaApplicationState>({ offline: 'ready', checked: true }),
      isReloadingForUpdate
    } as unknown as PwaApplicationService);
    const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(unload()).toBe(true);
    const tabs = createWorkspaceFileTabService();
    const tab = tabs.open({
      kind: 'WORKTREE_TEXT',
      nodeId: node.id,
      workspaceId: 'workspace-a',
      path: 'index.html',
      repositoryPath: '',
      worktreePath: ''
    });
    page.files.fileWorkbench.restore({
      fileTabs: tabs.snapshot(),
      dirtyTextDrafts: [
        {
          tabIdentity: tab.identity,
          path: tab.path,
          content: 'unsaved HTML',
          expectedRevision: 'r1'
        }
      ],
      fileWindowSuspended: true
    });
    expect(page.files.fileWorkbench.hasSuspendedDrafts()).toBe(true);
    expect(unload()).toBe(false);
    isReloadingForUpdate.mockReturnValue(true);
    expect(unload()).toBe(true);
    isReloadingForUpdate.mockReturnValue(false);
    mounted.pop()!.unmount();
    expect(unload()).toBe(true);
  });
  it.each([false, true])(
    'refreshes Changes on each shortcut without duplicate opening reads, initially visible: %s',
    async (visible) => {
      const { page } = controller();
      const workspace = { id: 'workspace-a', path: '/project', kind: 'GIT_WORKSPACE' as const };
      const target = { nodeId: node.id, workspaceId: workspace.id };
      await captured.seedNodes!([node]);
      captured.setTarget!(target);
      await nextTick();
      captured.setWorkspaces!([workspace]);
      await captured.seedManifest!({
        manifestVersion: 1,
        observedAt: 1,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null }
      });
      await nextTick();
      page.aside.selectAsideTool({ ...target, id: 'files' });
      const loadChanges = vi.spyOn(page.files.workspaceGit, 'loadChanges').mockResolvedValue();
      page.files.mountSurface();
      page.aside.setAsideSurfaceVisible(visible);
      await nextTick();
      const shortcut = captured.lifecycle!.workspaceShortcuts.find(
        (binding) => binding.command === 'workspace.changes'
      );
      expect(shortcut).toBeDefined();
      expect(shortcut!.execute({} as KeyboardEvent)).toBe('HANDLED');
      await nextTick();
      expect(page.aside.asideState?.active).toEqual({ kind: 'tool', id: 'changes' });
      expect(loadChanges).toHaveBeenCalledTimes(visible ? 1 : 0);
      if (!visible) {
        page.aside.setAsideSurfaceVisible(true);
        await nextTick();
      }
      expect(loadChanges).toHaveBeenCalledTimes(1);
      expect(loadChanges).toHaveBeenLastCalledWith(true);

      expect(shortcut!.execute({} as KeyboardEvent)).toBe('HANDLED');
      await nextTick();
      expect(loadChanges).toHaveBeenCalledTimes(2);
      expect(loadChanges).toHaveBeenLastCalledWith(true);
      expect(shortcut!.execute({ repeat: true } as KeyboardEvent)).toBe('HANDLED');
      await nextTick();
      expect(loadChanges).toHaveBeenCalledTimes(2);
      expect(shortcut!.execute({} as KeyboardEvent)).toBe('HANDLED');
      await nextTick();
      expect(loadChanges).toHaveBeenCalledTimes(3);
      expect(loadChanges).toHaveBeenLastCalledWith(true);
      page.files.unmountSurface();
    }
  );
  it('uses the current CSRF token and renews it for a Files mutation', async () => {
    Object.assign(window, { sessionStorage });
    const { page } = controller();
    const workspace = { id: 'workspace-a', path: '/project', kind: 'DIRECTORY' as const };
    await captured.seedNodes!([node]);
    captured.setTarget!({ nodeId: node.id, workspaceId: workspace.id });
    await nextTick();
    captured.setWorkspaces!([workspace]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 }
    });
    page.identity.csrfToken = 'updated-after-owner-creation';
    const writes: (string | undefined)[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith('/files/mutate')) {
        writes.push((init?.headers as Record<string, string>)['x-csrf-token']);
        return writes.length === 1
          ? new Response(JSON.stringify({ error: { code: 'CSRF_INVALID' } }), { status: 403 })
          : new Response(JSON.stringify({}));
      }
      if (path === '/api/auth/csrf') return new Response(JSON.stringify({ csrfToken: 'renewed' }));
      return new Response(JSON.stringify({ files: { entries: [], nextCursor: null } }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const scope = page.files.workspaceFiles.captureTarget();
    expect(scope).toBeDefined();
    await page.files.workspaceFiles.mutate(scope!, 'DELETE', 'obsolete.txt');
    expect(writes).toEqual(['updated-after-owner-creation', 'renewed']);
    expect(page.identity.csrfToken).toBe('renewed');
  });
  it('routes live file and Git transport capabilities through the root-owned file workbench', async () => {
    const createCoordinator = directCoordinator.createWorkbenchDirectTransportCoordinator;
    const coordinator = vi
      .spyOn(directCoordinator, 'createWorkbenchDirectTransportCoordinator')
      .mockImplementation((input) => ({
        ...createCoordinator(input),
        isConnected: () => true,
        workspaceDirectAvailable: () => true
      }));
    const bytes = new TextEncoder().encode('direct text');
    vi.spyOn(directRead, 'readWorkspaceDirectFileRange').mockResolvedValue({
      bytes,
      size: bytes.length,
      offset: 0,
      nextOffset: null,
      revision: 'a'.repeat(64)
    });
    vi.spyOn(directObject, 'readWorkspaceFileObjectUrl').mockImplementation(
      async (_name, _signal, receive) => {
        await receive({ write: vi.fn(), close: vi.fn(), abort: vi.fn() });
        return 'blob:fixture';
      }
    );
    const download = vi.fn<
      ReturnType<typeof fileStreamClient.createWorkspaceFileStreamClient>['download']
    >(async ({ descriptor, sink }) => {
      if (descriptor.direction === 'DOWNLOAD' && descriptor.range !== undefined) {
        await sink.write(bytes);
        await sink.close();
      }
    });
    vi.spyOn(fileStreamClient, 'createWorkspaceFileStreamClient').mockReturnValue({
      upload: vi.fn(),
      download
    });
    vi.spyOn(directDownload, 'downloadWorkspaceFileToBrowser').mockImplementation(async (input) => {
      await input.download({ write: vi.fn(), close: vi.fn(), abort: vi.fn() });
      return 'COMPLETED';
    });
    const identity = { size: bytes.length, revision: 'b'.repeat(64) };
    vi.spyOn(directRead, 'readWorkspaceDirectFileMetadata').mockResolvedValue(identity);
    vi.spyOn(directRead, 'readGitDirectFileMetadata').mockResolvedValue(identity);
    const pwa = {
      state: ref({ offline: 'online', checked: false }),
      subscribe: () => () => {},
      activeWorker: () => undefined
    } as unknown as PwaApplicationService;
    const { page } = controller(pwa);
    const workspace = { id: 'workspace-a', path: '/project', kind: 'GIT_WORKSPACE' as const };
    await captured.seedNodes!([node]);
    captured.setTarget!({ nodeId: node.id, workspaceId: workspace.id });
    await nextTick();
    captured.setWorkspaces!([workspace]);
    captured.tree!.cacheWorkspaces(node.id, [workspace]);
    const manifest = {
      manifestVersion: 1,
      observedAt: 1,
      nodeGeneration: 'generation-a',
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 },
      directTransfer: { range: true, download: true, gitCommitBlob: true }
    } as unknown as NonNullable<typeof page.resources.nodeManifest>;
    await captured.seedManifest!(manifest);
    expect(coordinator).toHaveBeenCalledTimes(1);
    await page.files.fileWorkbench.openFile('direct.txt');
    await page.files.fileWorkbench.openTab({
      kind: 'HISTORY_TEXT',
      nodeId: node.id,
      workspaceId: workspace.id,
      path: 'history.txt',
      repositoryPath: '',
      worktreePath: '',
      commit: 'b'.repeat(40),
      refs: ['main']
    });
    expect(download.mock.calls.map(([input]) => input.descriptor.resource.kind)).toEqual([
      'WORKSPACE_FILE',
      'GIT_COMMIT_BLOB'
    ]);
    download.mockClear();
    await page.files.fileWorkbench.openFile('report.pdf');
    await page.files.fileWorkbench.openTab({
      kind: 'HISTORY_TEXT',
      nodeId: node.id,
      workspaceId: workspace.id,
      path: 'history.pdf',
      repositoryPath: '',
      worktreePath: '',
      commit: 'b'.repeat(40),
      refs: ['main']
    });
    expect(download.mock.calls.map(([input]) => input.descriptor.resource.kind)).toEqual([
      'WORKSPACE_FILE',
      'GIT_COMMIT_BLOB'
    ]);
    download.mockClear();
    await page.files.fileWorkbench.downloadTarget({
      ...page.selection.workspaceTarget!,
      path: 'download.png'
    });
    await page.files.fileWorkbench.downloadTarget({
      ...page.selection.workspaceTarget!,
      path: 'history.png',
      history: { commit: 'b'.repeat(40), repositoryPath: '', refs: ['main'] }
    });
    expect(download.mock.calls.map(([input]) => input.descriptor.resource.kind)).toEqual([
      'WORKSPACE_FILE',
      'GIT_COMMIT_BLOB'
    ]);
    download.mockClear();
    await captured.seedManifest!({
      ...manifest,
      directTransfer: {
        ...manifest.directTransfer!,
        range: false,
        download: false,
        gitCommitBlob: false
      }
    });
    await page.files.fileWorkbench.openFile('relay.txt');
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({
        descriptor: expect.objectContaining({
          resource: expect.objectContaining({ path: 'relay.txt' })
        })
      })
    );
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/files/read?'))).toBe(
      false
    );
  });
  it.each(['FILE_NOT_FOUND', 'PERMISSION_DENIED'])(
    'keeps a successful preview independent of a directory %s failure',
    async (code) => {
      const show = vi.spyOn(feedback, 'showMessage').mockImplementation(() => {});
      const download = vi.fn(
        async ({
          sink
        }: Parameters<
          ReturnType<typeof fileStreamClient.createWorkspaceFileStreamClient>['download']
        >[0]) => {
          await sink.write(new TextEncoder().encode('safe'));
          await sink.close();
        }
      );
      vi.spyOn(fileStreamClient, 'createWorkspaceFileStreamClient').mockReturnValue({
        upload: vi.fn(),
        download
      });
      const { page } = controller();
      const workspace = { id: 'workspace-a', path: '/project', kind: 'DIRECTORY' as const };
      await captured.seedNodes!([node]);
      captured.setTarget!({ nodeId: node.id, workspaceId: workspace.id });
      await flushComponent();
      captured.tree!.cacheWorkspaces(node.id, [workspace]);
      captured.setWorkspaces!([workspace]);
      await captured.seedManifest!({
        manifestVersion: 1,
        observedAt: 1,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        sessionAside: { apiVersion: 1 }
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (request: string | URL | Request) => {
          const url = new URL(String(request), 'https://console.example.test');
          return url.pathname.endsWith('/files/direct-metadata')
            ? new Response(
                JSON.stringify({
                  file: { size: 4, revision: 'a'.repeat(64) }
                })
              )
            : new Response(JSON.stringify({ error: code }), { status: 404 });
        })
      );
      await page.files.fileWorkbench.openFile('missing/result.md');
      await flushComponent();
      expect(page.files.fileWorkbench.frames.value[0]?.fileContent.value).toMatchObject({
        path: 'missing/result.md',
        content: 'safe'
      });
      expect(show).toHaveBeenCalledTimes(code === 'PERMISSION_DENIED' ? 1 : 0);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ error: code }), { status: 404 }))
      );
      await page.files.fileWorkbench.openWorkspaceFile('missing/failure.md');
      const failed = page.files.fileWorkbench.frames.value.find(
        (frame) => frame.target.value?.path === 'missing/failure.md'
      )!;
      expect(failed.error.value).toMatchObject({ code });
      expect(failed.loading.value).toBe(false);
      expect(page.files.fileWorkbench.frames.value[0]?.fileContent.value?.content).toBe('safe');
      expect(show).toHaveBeenCalledTimes(code === 'PERMISSION_DENIED' ? 1 : 0);
      download.mockImplementationOnce(async ({ sink }) => {
        await sink.write(new TextEncoder().encode('recovered'));
        await sink.close();
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                file: {
                  size: 9,
                  revision: 'b'.repeat(64)
                }
              })
            )
        )
      );
      await page.files.fileWorkbench.reloadFile(failed.id);
      expect(failed.error.value).toBeUndefined();
      expect(failed.fileContent.value?.content).toBe('recovered');
    }
  );
  it.each(
    (['files', 'changes', 'history'] as const).flatMap((area) =>
      ['CAPABILITY_UNAVAILABLE', 'NETWORK_UNAVAILABLE'].map((code) => ({ area, code }))
    )
  )(
    'keeps a $area $code failure in its owner and recovers without a Message',
    async ({ area, code }) => {
      const show = vi.spyOn(feedback, 'showMessage').mockImplementation(() => {});
      const { page } = controller();
      const workspace = { id: 'workspace-a', path: '/project', kind: 'GIT_WORKSPACE' as const };
      await captured.seedNodes!([node]);
      captured.setTarget!({ nodeId: node.id, workspaceId: workspace.id });
      await flushComponent();
      captured.tree!.cacheWorkspaces(node.id, [workspace]);
      captured.setWorkspaces!([workspace]);
      await captured.seedManifest!({
        manifestVersion: 1,
        observedAt: 1,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        git: { available: true, reasonCode: null, supportsHistory: true }
      });
      let fail = true;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (request: string | URL | Request) => {
          const path = new URL(String(request), 'https://console.example.test').pathname;
          if (fail && code === 'NETWORK_UNAVAILABLE') throw new TypeError('Failed to fetch');
          if (path.endsWith('/git/refs')) return new Response(JSON.stringify({ refs: [] }));
          if (fail)
            return new Response(JSON.stringify({ error: code }), {
              status: 403
            });
          return new Response(
            JSON.stringify(
              area === 'files'
                ? {
                    workspace,
                    files: {
                      entries: [
                        { path: 'recovered.ts', name: 'recovered.ts', kind: 'FILE', size: 1 }
                      ],
                      nextCursor: null
                    }
                  }
                : area === 'changes'
                  ? { workspace, changes: [] }
                  : { commits: [], nextCursor: null }
            )
          );
        })
      );
      const read = () =>
        area === 'files'
          ? page.files.workspaceFiles.refresh()
          : area === 'changes'
            ? page.files.workspaceGit.loadChanges()
            : page.files.workspaceGit.loadHistory(true);
      await read();
      const failure =
        area === 'files'
          ? page.files.workspaceFiles.tree.refreshError.value?.cause
          : area === 'changes'
            ? page.files.workspaceGit.changesFailureCause.value
            : page.files.workspaceGit.historyFailureCause.value;
      expect(failure).toMatchObject({ code });
      expect(page.application.networkUnavailable).toBe(code === 'NETWORK_UNAVAILABLE');
      expect(show).not.toHaveBeenCalled();
      fail = false;
      await read();
      expect(page.application.networkUnavailable).toBe(false);
      if (area === 'files') {
        expect(page.files.workspaceFiles.tree.refreshError.value).toBeUndefined();
        expect(page.files.workspaceFiles.tree.root.value.children[0]?.path).toBe('recovered.ts');
      } else if (area === 'changes') {
        expect(page.files.workspaceGit.changesFailureCause.value).toBeUndefined();
        expect(page.files.workspaceGit.changesError.value).toBe(false);
      } else {
        expect(page.files.workspaceGit.historyFailureCause.value).toBeUndefined();
        expect(page.files.workspaceGit.historyError.value).toBeUndefined();
      }
      expect(show).not.toHaveBeenCalled();
    }
  );
  it('keeps Git changes when a file read reports an unavailable capability', async () => {
    const show = vi.spyOn(feedback, 'showMessage').mockImplementation(() => {});
    vi.spyOn(fileStreamClient, 'createWorkspaceFileStreamClient').mockReturnValue({
      upload: vi.fn(),
      async download({ sink }) {
        await sink.write(new TextEncoder().encode('recovered'));
        await sink.close();
      }
    });
    const { page } = controller();
    const workspace = { id: 'workspace-a', path: '/project', kind: 'GIT_WORKSPACE' as const };
    await captured.seedNodes!([node]);
    captured.setTarget!({ nodeId: node.id, workspaceId: workspace.id });
    await flushComponent();
    captured.tree!.cacheWorkspaces(node.id, [workspace]);
    captured.setWorkspaces!([workspace]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 }
    });
    const changes = { changes: [{ path: 'kept.txt' }] };
    page.files.workspaceGit.restore({ changes });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'CAPABILITY_UNAVAILABLE' }), { status: 403 })
      )
    );
    await page.files.fileWorkbench.openWorkspaceFile('missing.txt');
    expect(page.files.workspaceGit.snapshot().changes).toEqual(changes);
    const failed = page.files.fileWorkbench.frames.value[0]!;
    expect(failed.error.value).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(failed.loading.value).toBe(false);
    expect(show).not.toHaveBeenCalled();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              file: { size: 9, revision: 'c'.repeat(64) }
            })
          )
      )
    );
    await page.files.fileWorkbench.reloadFile(failed.id);
    expect(failed.error.value).toBeUndefined();
    expect(failed.fileContent.value?.content).toBe('recovered');
    expect(page.files.workspaceGit.snapshot().changes).toEqual(changes);
  });
  it('does not reapply stale Git Watch metadata after Files changes the Workspace kind', async () => {
    const { page } = controller();
    const workspace = { id: 'workspace-a', path: '/project', kind: 'GIT_WORKSPACE' as const };
    await captured.seedNodes!([node]);
    captured.setWorkspaces!([workspace]);
    captured.setTarget!({ nodeId: node.id, workspaceId: workspace.id });
    await flushComponent();
    captured.tree!.cacheWorkspaces(node.id, [workspace]);
    captured.setWorkspaces!([workspace]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 }
    });
    const update = (
      data: { files?: unknown; changes?: unknown },
      topic: 'files' | 'changes' | 'sessions'
    ) => {
      captured.tools!.acceptWatch(node.id, workspace.id, data, { topic, revision: 1 });
    };
    update({ changes: { workspace, changes: [], repositories: [] } }, 'changes');
    await nextTick();
    update(
      {
        files: {
          files: { entries: [], nextCursor: null },
          workspace: { ...workspace, kind: 'DIRECTORY' }
        }
      },
      'files'
    );
    await nextTick();
    expect(page.resources.selectedWorkspace?.kind).toBe('DIRECTORY');
    update({}, 'sessions');
    await nextTick();
    expect(page.resources.selectedWorkspace?.kind).toBe('DIRECTORY');
    update({ changes: { workspace, changes: [], repositories: [] } }, 'changes');
    await nextTick();
    expect(page.resources.selectedWorkspace?.kind).toBe('GIT_WORKSPACE');
  });
  it('restores hidden Search drafts per Workspace and distinguishes an absent panel from clearing', async () => {
    const { page } = controller();
    await captured.seedNodes!([node]);
    captured.setWorkspaces!([
      { id: 'a', path: '/a', kind: 'DIRECTORY' },
      { id: 'b', path: '/b', kind: 'DIRECTORY' }
    ]);
    const openWorkspace = (workspaceId: string) =>
      page.interactions.openQuickTarget({
        kind: 'WORKSPACE',
        key: workspaceId,
        nodeId: node.id,
        workspaceId,
        nodeLabel: node.id,
        workspaceLabel: workspaceId,
        path: '/' + workspaceId,
        stableIndex: 0
      });
    let draft = { contentQuery: '', contentUseRegex: false };
    const panel = {
      focus: async () => {},
      snapshot: () => ({ ...draft }),
      restore: (value: { contentQuery?: unknown; contentUseRegex?: unknown }) => {
        draft = {
          contentQuery: typeof value.contentQuery === 'string' ? value.contentQuery : '',
          contentUseRegex: value.contentUseRegex === true
        };
      }
    };
    expect(await openWorkspace('a')).toBe(true);
    page.files.setWorkspaceSearchPanel(panel);
    draft = { contentQuery: 'needle', contentUseRegex: true };
    expect(await openWorkspace('b')).toBe(true);
    expect(draft).toEqual({ contentQuery: '', contentUseRegex: false });
    page.files.setWorkspaceSearchPanel(null);
    const order = page.selection.strip.tabs.map((tab) => tab.id);
    expect(await openWorkspace('a')).toBe(true);
    expect(page.selection.strip.tabs.map((tab) => tab.id)).toEqual([...order].reverse());
    expect(await openWorkspace('b')).toBe(true);
    expect(await openWorkspace('a')).toBe(true);
    page.files.setWorkspaceSearchPanel(panel);
    expect(draft).toEqual({ contentQuery: 'needle', contentUseRegex: true });
    draft = { contentQuery: '', contentUseRegex: false };
    expect(await openWorkspace('b')).toBe(true);
    expect(await openWorkspace('a')).toBe(true);
    expect(draft).toEqual({ contentQuery: '', contentUseRegex: false });
  });
  it('keeps a single HTML site per Workspace without Browser capability', async () => {
    const { page } = controller();
    const a = { nodeId: node.id, workspaceId: 'a' };
    const b = { nodeId: node.id, workspaceId: 'b' };
    await captured.seedNodes!([node]);
    captured.setTarget!(a);
    const manifest = {
      manifestVersion: 1 as const,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null }
    };
    await captured.seedManifest!(manifest);
    await nextTick();
    page.aside.openHtmlAside('unavailable.html');
    expect(page.aside.asideState?.htmlPath).toBeUndefined();
    expect(page.browser.destination.value).toBeUndefined();
    await captured.seedManifest!({
      ...manifest,
      files: { ...manifest.files, htmlPreview: true }
    });
    await nextTick();
    page.aside.openHtmlAside('a.html');
    expect(page.aside.asideState?.active).toEqual({ kind: 'tool', id: 'html' });
    expect(page.aside.asideState?.htmlPath).toBe('a.html');
    expect(page.browser.destination.value).toBeUndefined();
    page.aside.openHtmlAside('b.htm');
    expect(page.aside.asideState?.htmlPath).toBe('b.htm');
    page.aside.closeHtml(a);
    expect(page.aside.asideState?.htmlPath).toBeUndefined();
    expect(page.aside.asideState?.active).toEqual({ kind: 'tool', id: 'files' });
    captured.setTarget!(b);
    await nextTick();
    expect(page.browser.destination.value).toBeUndefined();
    page.browser.openDestination(b, { url: 'https://example.test' });
    captured.signedOut!();
    expect(page.browser.destination.value).toBeUndefined();
  });
  it('projects and closes the image preview from its owning Main or Aside pane', () => {
    const { page } = controller();
    const main = page.mainPaneController.images;
    const aside = page.aside.asidePaneController.images;
    aside.open({ name: 'aside.png', previewUrl: '/api/aside-image' });
    expect(page.interactions.conversationImagePreviewOpen).toBe(true);
    expect(page.interactions.conversationImagePreview).toEqual({
      name: 'aside.png',
      url: '/api/aside-image'
    });
    page.interactions.conversationImagePreviewOpen = false;
    expect(aside.previewOpen.value).toBe(false);
    main.open({ name: 'main.png', previewUrl: '/api/main-image' });
    expect(page.interactions.conversationImagePreview?.name).toBe('main.png');
    aside.open({ name: 'aside-again.png', previewUrl: '/api/aside-image-2' });
    expect(main.previewOpen.value).toBe(false);
    expect(page.interactions.conversationImagePreview?.name).toBe('aside-again.png');
    page.interactions.conversationImagePreviewOpen = false;
    page.interactions.conversationImagePreview = undefined;
    expect(aside.previewOpen.value).toBe(false);
    expect(aside.preview.value).toBeUndefined();
  });
  it('routes preview load failures to the pane that opened the image', async () => {
    const { page } = controller();
    const aside = vi.spyOn(page.aside.asidePaneController.images, 'previewFailed');
    const main = vi.spyOn(page.mainPaneController.images, 'previewFailed');
    page.aside.asidePaneController.images.open({
      name: 'aside.png',
      previewUrl: '/api/aside-image'
    });
    await page.interactions.handleConversationImagePreviewError('/api/aside-image');
    expect(aside).toHaveBeenCalledWith('/api/aside-image');
    expect(main).not.toHaveBeenCalled();
  });
  it('supplies file-owned image resolvers for Main and Aside without losing captured targets', async () => {
    const { page } = controller();
    const a = { nodeId: node.id, workspaceId: 'workspace-a' };
    const b = { nodeId: 'node-b', workspaceId: 'workspace-b' };
    await captured.seedNodes!([
      { ...node, nodeAppVersion: '0.11.69' },
      { ...node, id: b.nodeId }
    ]);
    captured.setTarget!(a);
    captured.setWorkspaces!([{ id: a.workspaceId, path: '/project', kind: 'DIRECTORY' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 }
    });
    expect(page.aside.openAsideSession({ ...a, sessionId: 'aside-a' })).toBe(true);
    const path = 'images/a & b.png';
    const main = page.mainPaneController.imageResourceUrl.value!;
    const aside = page.aside.asidePaneController.imageResourceUrl.value!;
    const target = (resolver: (path: string) => string) => {
      const url = new URL(resolver(path), 'https://console.example.test');
      return {
        pathname: url.pathname,
        node: url.searchParams.get('nodeId'),
        path: url.searchParams.get('path')
      };
    };
    expect(target(main)).toEqual({
      pathname: '/api/workspaces/workspace-a/files/content',
      node: node.id,
      path
    });
    expect(target(aside)).toEqual(target(main));
    captured.setTarget!(b);
    expect(target(page.mainPaneController.imageResourceUrl.value!)).toEqual({
      pathname: '/api/workspaces/workspace-b/files/content',
      node: b.nodeId,
      path
    });
    expect(target(main).node).toBe(a.nodeId);
    expect(target(aside)).toEqual(target(main));
    expect(page.aside.asidePaneController.imageResourceUrl.value).toBeUndefined();
    captured.setTarget!(undefined);
    expect(page.mainPaneController.imageResourceUrl.value).toBeUndefined();
  });
  it('projects only actually visible Main and Aside sessions to the notification owner', async () => {
    const { page } = controller();
    const workspace = { nodeId: 'node-a', workspaceId: 'workspace-a' };
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.69' }]);
    captured.setTarget!(workspace);
    captured.setWorkspaces!([{ id: workspace.workspaceId, path: '/project', kind: 'DIRECTORY' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 }
    });
    await nextTick();
    captured.setDraft!(false);
    captured.setSessions!(
      ['main', 'background', 'aside'].map((id) => ({
        id,
        workspaceId: workspace.workspaceId,
        runner: 'codex',
        activity: 'IDLE'
      }))
    );
    captured.setSession!('main');
    page.aside.setAsideSurfaceVisible(true);
    expect(page.aside.openAsideSession({ ...workspace, sessionId: 'background' })).toBe(true);
    expect(page.aside.openAsideSession({ ...workspace, sessionId: 'aside' })).toBe(true);
    page.mainPaneController.state.conversation.loadingInitial.value = false;
    page.aside.asidePaneController.state.conversation.loadingInitial.value = false;
    const visible = () => captured.notificationOptions?.activeTargets?.();
    page.mainPaneController.state.conversation.initialLoadFailed.value = true;
    expect(visible()).toEqual([
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'aside' }
    ]);
    page.aside.asidePaneController.state.conversation.initialLoadFailed.value = true;
    expect(visible()).toEqual([]);
    page.mainPaneController.state.conversation.initialLoadFailed.value = false;
    page.aside.asidePaneController.state.conversation.initialLoadFailed.value = false;
    expect(visible()).toEqual([
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'main' },
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'aside' }
    ]);
    page.application.selectNavigation('automations');
    expect(page.application.view).toBe('automations');
    expect(visible()).toEqual([]);
    page.application.selectNavigation('nodes');
    expect(page.aside.asideState?.active).toEqual({ kind: 'session', sessionId: 'aside' });
    page.aside.asidePaneController.state.conversation.loadingInitial.value = false;
    expect(visible()).toEqual([
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'main' },
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'aside' }
    ]);
    await captured.seedNodes!([{ ...page.resources.nodes[0]!, connected: false }]);
    expect(visible()).toEqual([]);
    await captured.seedNodes!([{ ...page.resources.nodes[0]!, connected: true }]);
    expect(page.aside.asideState?.active).toEqual({ kind: 'session', sessionId: 'aside' });
    expect(visible()).toEqual([
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'main' }
    ]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 2,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 }
    });
    page.aside.asidePaneController.state.conversation.loadingInitial.value = false;
    expect(visible()).toEqual([
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'main' },
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'aside' }
    ]);
    page.layout.mobileViewport = true;
    page.layout.mobileWorkspaceSurface = 'inspector';
    expect(visible()).toEqual([]);
    page.aside.asidePaneController.state.conversation.loadingInitial.value = false;
    expect(visible()).toEqual([
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'aside' }
    ]);
    page.aside.selectAsideTool({ ...workspace, id: 'files' });
    expect(visible()).toEqual([]);
    page.layout.mobileWorkspaceSurface = 'conversation';
    expect(visible()).toEqual([
      { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: 'main' }
    ]);
    captured.setDraft!(true);
    expect(visible()).toEqual([]);
  });
  it('binds reconnect readiness to Main without delaying an independent visible Aside confirmation', async () => {
    let finishMain!: (completed: boolean) => void;
    const mainReady = new Promise<boolean>((resolve) => (finishMain = resolve));
    const createRefresh = snapshotRefresh.createSessionSnapshotRefreshService;
    const settled = vi.fn(() => mainReady);
    vi.spyOn(snapshotRefresh, 'createSessionSnapshotRefreshService').mockImplementation(
      (options) => ({
        ...createRefresh(options),
        whenSettled: settled
      })
    );
    const { page } = controller();
    const workspace = { nodeId: 'node-a', workspaceId: 'workspace-a' };
    await captured.seedNodes!([{ ...node, nodeAppVersion: '0.11.69' }]);
    captured.setTarget!(workspace);
    captured.setWorkspaces!([{ id: workspace.workspaceId, path: '/project', kind: 'DIRECTORY' }]);
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null },
      files: { available: true, reasonCode: null },
      sessionAside: { apiVersion: 1 }
    });
    captured.setDraft!(false);
    captured.setSessions!(
      ['main', 'aside'].map((id) => ({
        id,
        workspaceId: workspace.workspaceId,
        runner: 'codex',
        activity: 'IDLE'
      }))
    );
    captured.setSession!('main');
    // Reconnect starts with an already rendered Aside, not a failed initial load.
    const aside = page.aside.asidePaneController.state.conversation;
    const session = {
      id: 'aside',
      workspaceId: workspace.workspaceId,
      runner: 'codex',
      activity: 'IDLE'
    };
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input) === '/api/experimental/apps') return Response.json({ items: [] });
      if (String(input).endsWith('/aside/watch') && init?.method === 'POST') {
        const { watchId, workbenchConnectionId } = JSON.parse(String(init.body));
        queueMicrotask(() =>
          captured.live!.onWatchEvent?.({
            type: 'watch.session.snapshot',
            watchType: 'session',
            ...workspace,
            sessionId: session.id,
            watchId,
            workbenchConnectionId,
            nodeGeneration: 'generation-a',
            payload: { unit: 'SEGMENT', segments: [], nextCursor: null }
          })
        );
        return Response.json({ watchId, nodeGeneration: 'generation-a' });
      }
      return Response.json({ session });
    });
    captured.live!.onReady?.('connection-a', true);
    page.aside.setAsideSurfaceVisible(true);
    expect(page.aside.openAsideSession({ ...workspace, sessionId: 'aside' })).toBe(true);
    page.mainPaneController.state.conversation.loadingInitial.value = false;
    await vi.waitFor(() => expect(aside.initialRenderVersion.value).toBeGreaterThan(0));
    aside.confirmInitialRender(aside.initialRenderVersion.value);
    await vi.waitFor(() => expect(aside.loadingInitial.value).toBe(false));
    expect(aside.initialLoadFailed.value).toBe(false);
    const notifications = ['main', 'aside'].map((sessionId) => ({
      id: sessionId,
      kind: 'run',
      title: 'Completed',
      message: '',
      target: { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId },
      read: false,
      createdAt: 1,
      updatedAt: 1,
      expiresAt: Date.now() + 60_000
    }));
    let confirmAside!: () => void;
    const asideRead = new Promise<void>((resolve) => (confirmAside = resolve));
    const readSessions: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === '/api/experimental/apps') return Response.json({ items: [] });
      if (path === '/api/notifications') return new Response(JSON.stringify({ notifications }));
      if (path === '/api/notifications/session/read') {
        const { sessionId } = JSON.parse(String(init?.body));
        readSessions.push(sessionId);
        if (sessionId === 'aside') await asideRead;
        notifications.find((entry) => entry.id === sessionId)!.read = true;
        return new Response('{}');
      }
      return new Response(JSON.stringify({ nodes: [{ ...node, nodeAppVersion: '0.11.69' }] }));
    });
    try {
      captured.live!.onConnectionRestored?.(true);
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(readSessions).toEqual(['aside']));
      expect(captured.notificationService!.unreadCount.value).toBe(2);
      confirmAside();
      await vi.waitFor(() =>
        expect(
          captured.notificationService!.notifications.value.find((item) => item.id === 'aside')
            ?.read
        ).toBe(true)
      );
      expect(
        captured.notificationService!.notifications.value.find((item) => item.id === 'main')?.read
      ).toBe(false);
      expect(readSessions).toEqual(['aside']);
      finishMain(true);
      await vi.waitFor(() => expect(captured.notificationService!.unreadCount.value).toBe(0));
      expect(readSessions).toEqual(['aside', 'main']);
    } finally {
      confirmAside();
      finishMain(false);
      captured.notificationService!.dispose();
    }
  });
  it('marks the newly loaded recent session read only after it becomes visible', async () => {
    const { page } = controller();
    const workspace = { nodeId: 'node-a', workspaceId: 'workspace-a' };
    const session: Session = {
      id: 'recent-session',
      workspaceId: workspace.workspaceId,
      runner: 'codex',
      externalSessionId: 'native-recent',
      activity: 'IDLE'
    };
    await captured.seedNodes!([node]);
    captured.setWorkspaces!([{ id: workspace.workspaceId, path: '/project', kind: 'DIRECTORY' }]);
    captured.setTarget!(workspace);
    captured.setDraft!(false);
    captured.setSessions!([session]);
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith('/watch') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        queueMicrotask(() =>
          captured.live!.onWatchEvent?.({
            type: 'watch.session.snapshot',
            watchType: 'session',
            ...workspace,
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
      return new Response(
        JSON.stringify({ session, sessions: [session], notifications: [], recentRuns: [] })
      );
    });
    captured.live!.onReady?.('connection-a', true);
    await flushComponent();
    captured.notificationService!.notifications.value = [
      {
        id: 'unread-recent',
        source: 'server',
        kind: 'run',
        title: 'Completed',
        message: '',
        target: { targetType: 'WORKSPACE_SESSION', ...workspace, sessionId: session.id },
        read: false,
        createdAt: 1,
        updatedAt: 1,
        expiresAt: Date.now() + 60_000
      }
    ];
    captured.setSession!('previous-session');
    const opening = page.application.openRecentRun({
      ...workspace,
      runId: 'recent-run',
      sessionId: session.id,
      sessionTitle: 'Recent',
      runner: 'codex',
      status: 'SUCCEEDED',
      createdAt: 1,
      startedAt: 1,
      completedAt: 2,
      sortAt: 2,
      updatedAt: 2,
      version: 1
    });
    await flushComponent();
    expect(captured.notificationService!.notifications.value[0]?.read).toBe(false);
    await flushComponent();
    page.mainPaneController.state.conversation.confirmInitialRender(
      page.mainPaneController.state.conversation.initialRenderVersion.value
    );
    await opening;
    expect(page.mainPaneController.state.conversation.initialLoadFailed.value).toBe(false);
    await vi.waitFor(() =>
      expect(captured.notificationService!.notifications.value[0]?.read).toBe(true)
    );
  });
  it('opens a tool change with the pane’s full workspace and session identity', async () => {
    const { page } = controller();
    const openWorkspaceFileTab = vi
      .spyOn(page.files.fileWorkbench, 'openTab')
      .mockResolvedValue(undefined);
    await captured.seedNodes!([node]);
    captured.setTarget!({ nodeId: 'node-a', workspaceId: 'workspace-a' });
    await captured.seedManifest!({
      manifestVersion: 1,
      observedAt: 1,
      conversation: { available: true, reasonCode: null }
    });
    captured.setDraft!(false);
    captured.setSession!('session-a');
    const entry = {
      path: 'src/file.ts',
      change: 'MODIFIED',
      status: 'Modified',
      changeId: 'change-a',
      diff: {
        status: 'available' as const,
        source: 'TOOL_CHANGE' as const,
        format: 'unified-diff' as const,
        resourceRef: 'resource-a',
        byteSize: 1,
        sha256: 'a'.repeat(64)
      }
    };
    page.mainPaneController.openFileChange(entry);
    expect(openWorkspaceFileTab).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: 'node-a',
        workspaceId: 'workspace-a',
        path: 'src/file.ts',
        toolChange: expect.objectContaining({ scope: 'SESSION', sessionId: 'session-a' })
      })
    );
    captured.setSession!(undefined);
    page.mainPaneController.openFileChange(entry);
    expect(openWorkspaceFileTab).toHaveBeenCalledTimes(1);
  });
});
