import { ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import type {
  NodeWorkbenchManifest,
  Session,
  Workspace,
  WorkspaceTarget
} from '../../src/model/workbench.js';
import {
  createWorkbenchWorkspaceSelection,
  createWorkbenchWorkspaceSelectionService
} from '../../src/service/workbench-workspace-selection-service.js';
import { createWorkspaceViewCacheService } from '../../src/service/workspace-view-cache-service.js';
import { ApiError } from '../../src/util/api-error.js';

const target = (nodeId = 'node-1', workspaceId = 'workspace-1'): WorkspaceTarget => ({
  nodeId,
  workspaceId
});
const workspace = (id: string): Workspace => ({ id, path: `/tmp/${id}`, kind: 'DIRECTORY' });
function fixture(create = createWorkbenchWorkspaceSelectionService) {
  const workspaceTarget = ref<WorkspaceTarget>();
  const selectedSessionId = ref<string>();
  const selectedRunId = ref<string>();
  const cache = createWorkspaceViewCacheService(
    (nodeId, workspaceId) => `${nodeId}:${workspaceId}`
  );
  const cached = new Map<string, readonly Workspace[]>([
    ['node-1', [workspace('workspace-1'), workspace('workspace-2')]],
    ['node-2', [workspace('workspace-3')]]
  ]);
  const sessions = ref<Session[]>([]);
  const workspaces = ref<Workspace[]>([]);
  const draftOpen = ref(false);
  const profilesLoading = ref(false);
  const events: string[] = [];
  const stopWatch = vi.fn(() => {
    events.push('stop');
  });
  const saveCurrent = vi.fn(() => {
    events.push('save');
  });
  const activateCache = vi.fn((nodeId: string, workspaceId: string) => {
    events.push('activate');
    cache.activate(nodeId, workspaceId);
  });
  const restoreWorkspaceView = vi.fn(() => {
    events.push('fileWorkbench');
  });
  const refreshVisibleTool = vi.fn();
  const restoreDraft = vi.fn(() => {
    events.push('draft');
  });
  const startWatch = vi.fn(async () => {
    events.push('watch');
  });
  const openSession = vi.fn(async (id: string) => {
    events.push('session');
    selectedSessionId.value = id;
  });
  const openDraft = vi.fn(() => {
    events.push('open-draft');
    draftOpen.value = true;
  });
  const restoreSession = vi.fn(async () => undefined);
  const takeRestoredSelection = vi.fn<() => { readonly selectedSessionId?: string } | undefined>(
    () => undefined
  );
  const hasProfiles = vi.fn(() => true);
  const loadProfiles = vi.fn(async () => undefined);
  const refreshManifest = vi.fn(async () => undefined);
  const restoreManifest = vi.fn<() => NodeWorkbenchManifest | undefined>(() => undefined);
  const refreshTransport = vi.fn();
  const host = vi.fn<() => { connected: boolean; disabled: boolean } | undefined>(() => ({
    connected: true,
    disabled: false
  }));
  const isNetworkUnavailable = vi.fn(() => true);
  const clearContent = vi.fn();
  const cacheWorkspaces = vi.fn((nodeId: string, values: readonly Workspace[]) => {
    cached.set(nodeId, values);
  });
  const rememberWorkspace = vi.fn();
  const rememberTarget = vi.fn();
  const request = vi.fn<() => Promise<{ workspaces: Workspace[] }>>(() => new Promise(() => {}));
  const notice = vi.fn();
  const invalidateWorkspace = vi.fn((value: WorkspaceTarget) => {
    cache.remove(value.nodeId, value.workspaceId);
    service.clear();
  });
  const service = create({
    workspaceTarget,
    setWorkspaceTarget: (target) => {
      workspaceTarget.value = target;
    },
    selectedSessionId,
    setSelectedSessionId: (id) => {
      selectedSessionId.value = id;
    },
    workspaces,
    replaceWorkspaces: (values) => {
      workspaces.value = [...values];
    },
    sessions,
    replaceSessions: (values) => {
      sessions.value = [...values];
    },
    setDraftOpen: (value) => {
      draftOpen.value = value;
    },
    profilesLoading,
    isCacheActive: cache.isActive,
    hasCache: cache.has,
    nodeListConfirmed: ref(true),
    host,
    isNetworkUnavailable,
    cachedWorkspaces: (nodeId) => cached.get(nodeId) ?? [],
    cacheWorkspaces,
    refreshTabLabel: vi.fn(),
    rememberWorkspace,
    rememberTarget,
    invalidateWorkspace,
    deactivateCache: cache.deactivate,
    clearContent,
    showWorkbench: vi.fn(),
    closeSidebar: vi.fn(),
    restoreProfiles: vi.fn(),
    selectManifestNode: vi.fn(),
    refreshManifest,
    refreshTransport,
    request: request as never,
    notice,
    errorMessage: (error) => (error as Error).message,
    stopWatch,
    startWatch,
    saveCurrent,
    activateCache,
    restoreWorkspaceView,
    refreshVisibleTool,
    initializePaging: vi.fn(),
    tabId: (nodeId, workspaceId) => `${nodeId}:${workspaceId}`,
    viewCache: cache.view,
    resetQueue: vi.fn(),
    openSession,
    openDraft,
    restoreDraft,
    hasProfiles,
    loadProfiles,
    takeRestoredSelection,
    restoreSession
  });
  return {
    service,
    workspaceTarget,
    selectedSessionId,
    selectedRunId,
    cache,
    cached,
    sessions,
    workspaces,
    draftOpen,
    profilesLoading,
    events,
    stopWatch,
    saveCurrent,
    activateCache,
    restoreWorkspaceView,
    refreshVisibleTool,
    restoreDraft,
    startWatch,
    openSession,
    openDraft,
    restoreSession,
    takeRestoredSelection,
    hasProfiles,
    loadProfiles,
    refreshManifest,
    restoreManifest,
    refreshTransport,
    host,
    isNetworkUnavailable,
    clearContent,
    cacheWorkspaces,
    rememberWorkspace,
    rememberTarget,
    request,
    notice,
    invalidateWorkspace
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('Workspace-only foreground selection', () => {
  it('exposes the same selection revision before and after connecting application ports', async () => {
    const owner = createWorkbenchWorkspaceSelection();
    expect(owner.currentSelectionRevision()).toBe(0);
    const f = fixture((options) => owner.connect(options));
    expect(owner.currentSelectionRevision()).toBe(f.service.currentSelectionRevision());
    await f.service.select(target());
    expect(owner.target.value).toEqual(target());
    expect(owner.currentSelectionRevision()).toBe(1);
    expect(owner.currentSelectionRevision()).toBe(f.service.currentSelectionRevision());
    f.service.clear();
    expect(owner.target.value).toBeUndefined();
    expect(owner.currentSelectionRevision()).toBe(2);
    expect(owner.currentSelectionRevision()).toBe(f.service.currentSelectionRevision());
  });

  it.each([target(), target('node-2', 'workspace-3')])(
    'activates $nodeId/$workspaceId without waiting for any request',
    async (value) => {
      const f = fixture();
      f.refreshManifest.mockImplementation(() => new Promise(() => {}));
      f.loadProfiles.mockImplementation(() => new Promise(() => {}));
      const activation = f.service.select(value);
      expect(f.workspaceTarget.value).toEqual(value);
      expect(f.cache.isActive(value.nodeId, value.workspaceId)).toBe(true);
      expect(f.draftOpen.value).toBe(true);
      await expect(activation).resolves.toBe(true);
      expect(f.service.loading.value).toBe(true);
    }
  );

  it('restores cached session, Inspector and draft in the same order for every Workspace', async () => {
    const f = fixture();
    const sessions = [
      { id: 'saved', externalSessionId: 'saved', workspaceId: 'workspace-3' } as Session
    ];
    f.cache.activate('node-2', 'workspace-3');
    f.cache.captureActive(
      {
        sessions,
        selectedSessionId: 'saved',
        fileWorkbench: { fileTabs: { tabs: [] }, dirtyTextDrafts: [] },
        files: {
          root: {
            path: '.',
            name: 'project',
            kind: 'DIRECTORY',
            size: null,
            children: [],
            expanded: true,
            loaded: false,
            loading: false,
            nextCursor: null,
            placeholder: false
          }
        }
      },
      2
    );
    f.cache.deactivate();
    await f.service.select(target('node-2', 'workspace-3'));
    expect(f.events).toEqual([
      'save',
      'stop',
      'activate',
      'fileWorkbench',
      'draft',
      'session',
      'watch'
    ]);
    expect(f.sessions.value).toEqual(sessions);
    expect(f.refreshVisibleTool).toHaveBeenCalledWith('node-2', 'workspace-3');
    expect(f.openSession).toHaveBeenCalledWith('saved', { skipSaveCurrent: true });
  });

  it('restores a cached selected session outside the current Workspace list page', async () => {
    const f = fixture();
    const session: Session = {
      id: 'child',
      workspaceId: 'workspace-3',
      runner: 'codex',
      externalSessionId: 'native-child'
    };
    f.cache.activate('node-2', 'workspace-3');
    f.cache.captureActive(
      {
        sessions: [],
        selectedSessionId: session.id,
        detail: {
          sessionId: session.id,
          session,
          runs: [],
          turns: [],
          nextCursor: null,
          contextUsage: null,
          lastAccessedAt: 1
        }
      },
      5
    );
    f.cache.deactivate();

    await f.service.select(target('node-2', 'workspace-3'));

    expect(f.openSession).toHaveBeenCalledExactlyOnceWith(session.id, { skipSaveCurrent: true });
    expect(f.sessions.value).toEqual([]);
    expect(f.restoreSession).not.toHaveBeenCalled();
  });

  it('activates an uncached target immediately, then starts its Watch after metadata arrives', async () => {
    const f = fixture();
    const pending = deferred<{ workspaces: Workspace[] }>();
    f.request.mockReturnValue(pending.promise);
    await f.service.select(target('node-3', 'uncached'));
    expect(f.workspaceTarget.value).toEqual(target('node-3', 'uncached'));
    expect(f.workspaces.value).toEqual([]);
    expect(f.rememberTarget).toHaveBeenCalledWith(target('node-3', 'uncached'), 'preserve');
    expect(f.startWatch).not.toHaveBeenCalled();
    pending.resolve({ workspaces: [workspace('uncached')] });
    await vi.waitFor(() => expect(f.startWatch).toHaveBeenCalledWith('uncached'));
    expect(f.workspaces.value).toEqual([workspace('uncached')]);
    expect(f.rememberWorkspace).not.toHaveBeenCalled();
    expect(f.service.loading.value).toBe(false);
  });

  it('retains the activated target and reports an ordinary load failure once', async () => {
    const f = fixture();
    const error = new Error('network unavailable');
    f.request.mockRejectedValue(error);
    await f.service.select(target('node-2', 'workspace-3'));
    await vi.waitFor(() =>
      expect(f.notice).toHaveBeenLastCalledWith(
        expect.stringContaining('network unavailable'),
        'error',
        error
      )
    );
    expect(f.workspaceTarget.value).toEqual(target('node-2', 'workspace-3'));
    expect(f.invalidateWorkspace).not.toHaveBeenCalled();
    expect(f.service.loading.value).toBe(false);
    expect(f.notice).toHaveBeenCalledTimes(1);
  });

  it('leaves transport failures to the page offline state without a Message', async () => {
    const f = fixture();
    f.request.mockRejectedValue(new ApiError('NETWORK_UNAVAILABLE', 'The network is unavailable.'));
    await f.service.select(target());
    await vi.waitFor(() => expect(f.service.loading.value).toBe(false));
    expect(f.notice).not.toHaveBeenCalled();
    expect(f.workspaceTarget.value).toEqual(target());
    expect(f.invalidateWorkspace).not.toHaveBeenCalled();
  });

  it('leaves an uncached activation failure to its existing recovery panel', async () => {
    const f = fixture();
    f.request.mockRejectedValue(new Error('Catalog unavailable'));
    await f.service.select(target('node-1', 'uncached'));
    await vi.waitFor(() => expect(f.service.loading.value).toBe(false));
    expect(f.notice).not.toHaveBeenCalled();
    expect(f.workspaces.value.some((workspace) => workspace.id === 'uncached')).toBe(false);
    expect(f.workspaceTarget.value).toEqual(target('node-1', 'uncached'));
  });

  it('reports a failed read when a newer response has already restored reachability', async () => {
    const f = fixture();
    f.isNetworkUnavailable.mockReturnValue(false);
    f.request.mockRejectedValue(new ApiError('NETWORK_UNAVAILABLE', 'The earlier request failed.'));
    await f.service.select(target());
    await vi.waitFor(() => expect(f.service.loading.value).toBe(false));
    expect(f.notice).toHaveBeenCalledTimes(1);
  });

  it.each(['REQUEST_FAILED_404', 'FORBIDDEN'])(
    'does not invalidate a confirmed Workspace when its manifest fails with %s',
    async (code) => {
      const f = fixture();
      f.refreshManifest.mockRejectedValue(new ApiError(code, 'Manifest read failed.'));
      f.request.mockResolvedValue({ workspaces: [workspace('workspace-1')] });
      await f.service.select(target());
      await vi.waitFor(() => expect(f.service.loading.value).toBe(false));
      expect(f.notice).toHaveBeenCalledTimes(1);
      expect(f.invalidateWorkspace).not.toHaveBeenCalled();
      expect(f.workspaceTarget.value).toEqual(target());
    }
  );

  it.each([true, false])(
    'reports one metadata failure when the manifest also fails (catalogFails=%s)',
    async (catalogFails) => {
      const f = fixture();
      f.refreshManifest.mockRejectedValue(new Error('Manifest unavailable'));
      if (catalogFails) f.request.mockRejectedValue(new Error('Workspace unavailable'));
      else f.request.mockResolvedValue({ workspaces: [workspace('workspace-1')] });
      await f.service.select(target());
      await vi.waitFor(() => expect(f.service.loading.value).toBe(false));
      expect(f.notice).toHaveBeenCalledTimes(1);
      expect(f.workspaceTarget.value).toEqual(target());
      expect(f.invalidateWorkspace).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'only suppresses an offline catalog failure when the host state already covers it (available=%s)',
    async (available) => {
      const f = fixture();
      const pending = deferred<{ workspaces: Workspace[] }>();
      f.request.mockReturnValue(pending.promise);
      await f.service.select(target());
      f.host.mockReturnValue({ connected: available, disabled: false });
      const error = new ApiError('NODE_OFFLINE', 'The Node is offline.');
      pending.reject(error);
      await vi.waitFor(() => expect(f.service.loading.value).toBe(false));
      expect(f.workspaceTarget.value).toEqual(target());
      expect(f.invalidateWorkspace).not.toHaveBeenCalled();
      if (available) expect(f.notice).toHaveBeenCalledWith(expect.any(String), 'error', error);
      else expect(f.notice).not.toHaveBeenCalled();
    }
  );

  it.each(['FORBIDDEN', 'WORKSPACE_NOT_FOUND', 'REQUEST_FAILED_403', 'REQUEST_FAILED_404'])(
    'invalidates inaccessible content on %s',
    async (code) => {
      const f = fixture();
      f.request.mockRejectedValue(new ApiError(code, 'Unavailable'));
      await f.service.select(target());
      await vi.waitFor(() => expect(f.invalidateWorkspace).toHaveBeenCalledWith(target()));
      expect(f.workspaceTarget.value).toBeUndefined();
      expect(f.cache.hasActive()).toBe(false);
    }
  );

  it('invalidates a Workspace missing from the authoritative list', async () => {
    const f = fixture();
    f.request.mockResolvedValue({ workspaces: [] });
    await f.service.select(target());
    await vi.waitFor(() => expect(f.invalidateWorkspace).toHaveBeenCalledWith(target()));
  });

  it.each([target('node-1', 'workspace-2'), target('node-2', 'workspace-1')])(
    'ignores stale metadata after selecting $nodeId/$workspaceId',
    async (next) => {
      const f = fixture();
      const old = deferred<{ workspaces: Workspace[] }>();
      const current = deferred<{ workspaces: Workspace[] }>();
      f.request.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
      await f.service.select(target());
      await f.service.select(next);
      expect(f.request).toHaveBeenCalledTimes(2);
      const values = [workspace(next.workspaceId)];
      try {
        current.resolve({ workspaces: values });
        await vi.waitFor(() => expect(f.service.loading.value).toBe(false));
        expect(f.cacheWorkspaces).toHaveBeenCalledWith(next.nodeId, values);
      } finally {
        old.resolve({ workspaces: [] });
        await old.promise;
      }
      expect(f.workspaces.value).toEqual(values);
      expect(f.notice).not.toHaveBeenCalled();
      expect(f.workspaceTarget.value).toEqual(next);
      expect(f.activateCache).toHaveBeenLastCalledWith(next.nodeId, next.workspaceId);
      expect(f.invalidateWorkspace).not.toHaveBeenCalled();
      expect(f.cacheWorkspaces).toHaveBeenCalledExactlyOnceWith(next.nodeId, values);
    }
  );

  it('rejects first-generation A responses after A to B to A', async () => {
    const f = fixture();
    const first = deferred<{ workspaces: Workspace[] }>();
    const middle = deferred<{ workspaces: Workspace[] }>();
    const final = deferred<{ workspaces: Workspace[] }>();
    f.request
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(middle.promise)
      .mockReturnValueOnce(final.promise);
    await f.service.select(target());
    await f.service.select(target('node-1', 'workspace-2'));
    await f.service.select(target());
    const values = [workspace('workspace-1')];
    try {
      first.reject(new ApiError('FORBIDDEN', 'Stale access failure'));
      middle.resolve({ workspaces: [workspace('workspace-2')] });
      await Promise.allSettled([first.promise, middle.promise]);
      expect(f.cacheWorkspaces).not.toHaveBeenCalled();
      expect(f.workspaceTarget.value).toEqual(target());
      expect(f.invalidateWorkspace).not.toHaveBeenCalled();
      expect(f.notice).not.toHaveBeenCalled();
      expect(f.service.loading.value).toBe(true);
    } finally {
      final.resolve({ workspaces: values });
      await vi.waitFor(() => expect(f.service.loading.value).toBe(false));
    }
    expect(f.cacheWorkspaces).toHaveBeenCalledExactlyOnceWith('node-1', values);
  });

  it('invalidates requests when selection clears without retaining a host context', async () => {
    const f = fixture();
    const pending = deferred<{ workspaces: Workspace[] }>();
    f.request.mockReturnValue(pending.promise);
    await f.service.select(target());
    f.service.clear();
    pending.resolve({ workspaces: [workspace('workspace-1')] });
    await Promise.resolve();
    expect(f.workspaceTarget.value).toBeUndefined();
    expect(f.workspaces.value).toEqual([]);
    expect(f.sessions.value).toEqual([]);
    expect(f.cache.hasActive()).toBe(false);
    expect(f.cacheWorkspaces).not.toHaveBeenCalled();
  });

  it('preserves the current session and draft on reactivation', async () => {
    const f = fixture();
    await f.service.select(target());
    f.sessions.value = [{ id: 'session', workspaceId: 'workspace-1' } as Session];
    f.selectedSessionId.value = 'session';
    f.takeRestoredSelection.mockReturnValue({ selectedSessionId: 'session' });
    f.draftOpen.value = false;
    f.openDraft.mockClear();
    f.restoreDraft.mockClear();
    f.activateCache.mockClear();
    await f.service.select(target());
    expect(f.openDraft).not.toHaveBeenCalled();
    expect(f.restoreSession).not.toHaveBeenCalled();
    expect(f.restoreDraft).not.toHaveBeenCalled();
    expect(f.activateCache).not.toHaveBeenCalled();
    expect(f.selectedSessionId.value).toBe('session');
    expect(f.draftOpen.value).toBe(false);
  });

  it('restores persisted session ownership after opening a draft without waiting to activate', async () => {
    const f = fixture();
    f.takeRestoredSelection.mockReturnValue({ selectedSessionId: 'saved' });
    await f.service.select(target());
    expect(f.openDraft).toHaveBeenCalledOnce();
    expect(f.restoreSession).toHaveBeenCalledWith('workspace-1', 'saved');
  });

  it('restores Main behind a cross-Workspace Aside jump without closing mobile Aside or marking Main read', async () => {
    const f = fixture();
    f.takeRestoredSelection.mockReturnValue({ selectedSessionId: 'saved' });
    await f.service.select(target(), 'behind-aside');
    expect(f.restoreSession).toHaveBeenCalledWith('workspace-1', 'saved', {
      preserveMobileWorkspaceSurface: true,
      skipMarkRead: true
    });
  });

  it('shows a draft immediately when the caller owns session restoration', async () => {
    const f = fixture();
    f.takeRestoredSelection.mockReturnValue({ selectedSessionId: 'saved' });
    const activation = f.service.select(target(), false);
    expect(f.draftOpen.value).toBe(true);
    expect(f.restoreSession).not.toHaveBeenCalled();
    expect(f.openSession).not.toHaveBeenCalled();
    await expect(activation).resolves.toBe(true);
  });

  it('restores the cached Workspace offline and starts remote reads only on reconnection', async () => {
    const f = fixture();
    f.host.mockReturnValue({ connected: false, disabled: false });
    const sessions = [
      { id: 'saved', externalSessionId: 'saved', workspaceId: 'workspace-3' } as Session
    ];
    f.cache.activate('node-2', 'workspace-3');
    f.cache.captureActive({ sessions, selectedSessionId: 'saved' }, 2);
    f.cache.deactivate();
    await f.service.select(target('node-2', 'workspace-3'));
    expect(f.workspaceTarget.value).toEqual(target('node-2', 'workspace-3'));
    expect(f.request).not.toHaveBeenCalled();
    expect(f.startWatch).not.toHaveBeenCalled();
    expect(f.refreshManifest).not.toHaveBeenCalled();
    expect(f.refreshTransport).not.toHaveBeenCalled();
    expect(f.loadProfiles).not.toHaveBeenCalled();
    expect(f.sessions.value).toEqual(sessions);
    expect(f.selectedSessionId.value).toBe('saved');
    f.host.mockReturnValue({ connected: true, disabled: false });
    await f.service.select(target('node-2', 'workspace-3'));
    expect(f.sessions.value).toEqual(sessions);
    expect(f.activateCache).toHaveBeenCalledWith('node-2', 'workspace-3');
    expect(f.startWatch).toHaveBeenCalledWith('workspace-3');
  });

  it('defers a persisted session until reconnect when only the catalog is cached', async () => {
    const f = fixture();
    f.host.mockReturnValue({ connected: false, disabled: false });
    f.takeRestoredSelection.mockReturnValueOnce({ selectedSessionId: 'saved' });
    await f.service.select(target());
    expect(f.workspaceTarget.value).toEqual(target());
    expect(f.workspaces.value).toEqual([]);
    expect(f.cache.hasActive()).toBe(false);
    expect(f.restoreSession).not.toHaveBeenCalled();
    f.host.mockReturnValue({ connected: true, disabled: false });
    await f.service.select(target());
    expect(f.restoreSession).toHaveBeenCalledWith('workspace-1', 'saved');
  });

  it('hides cached content when the host is disabled', async () => {
    const f = fixture();
    await f.service.select(target());
    f.selectedSessionId.value = 'saved';
    f.sessions.value = [{ id: 'saved', workspaceId: 'workspace-1' } as Session];
    f.host.mockReturnValue({ connected: false, disabled: true });
    await f.service.select(target());
    expect(f.workspaces.value).toEqual([]);
    expect(f.sessions.value).toEqual([]);
    expect(f.selectedSessionId.value).toBeUndefined();
    expect(f.cache.hasActive()).toBe(false);
  });

  it('removes a target whose execution host is absent', async () => {
    const f = fixture();
    f.host.mockReturnValue(undefined);
    await expect(f.service.select(target())).resolves.toBe(false);
    expect(f.invalidateWorkspace).toHaveBeenCalledWith(target());
    expect(f.request).not.toHaveBeenCalled();
  });
});
