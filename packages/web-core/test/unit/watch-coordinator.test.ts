import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import {
  createWorkbenchWatchCoordinator,
  createWorkbenchWatchRecovery
} from '../../src/service/workbench-watch-coordinator.js';

function fixture(withExtension = false, withSecondary = false) {
  const calls: string[] = [];
  const workspace = {
    start: vi.fn(async () => {
      calls.push('workspace.start');
    }),
    restart: vi.fn(async () => {
      calls.push('workspace.restart');
    }),
    pause: vi.fn(() => {
      calls.push('workspace.pause');
    }),
    stop: vi.fn(() => {
      calls.push('workspace.stop');
    }),
    handleEvent: vi.fn(() => false)
  };
  const session = {
    beginSelectedSessionWatch: vi.fn((): Promise<void> | void => {
      calls.push('session.begin');
    }),
    restartSelectedSessionWatch: vi.fn((): Promise<void> | void => {
      calls.push('session.restart');
    }),
    pauseSelectedSessionWatch: vi.fn(() => {
      calls.push('session.pause');
    }),
    stopSelectedSessionWatch: vi.fn(() => {
      calls.push('session.stop');
    }),
    handleSessionWatchVisibility: vi.fn(),
    handleEvent: vi.fn(() => false)
  };
  const extension = {
    begin: vi.fn(async () => {
      calls.push('extension.begin');
    }),
    restart: vi.fn(async () => {
      calls.push('extension.restart');
    }),
    pause: vi.fn(() => {
      calls.push('extension.pause');
    }),
    stop: vi.fn(() => {
      calls.push('extension.stop');
    }),
    handleVisibility: vi.fn(),
    handleEvent: vi.fn(() => true)
  };
  const secondary = {
    beginSelectedSessionWatch: vi.fn(),
    restartSelectedSessionWatch: vi.fn(),
    pauseSelectedSessionWatch: vi.fn(),
    stopSelectedSessionWatch: vi.fn(),
    handleSessionWatchVisibility: vi.fn(),
    handleEvent: vi.fn(() => false)
  };
  const coordinator = createWorkbenchWatchCoordinator({
    workspace,
    session,
    ...(withSecondary ? { secondary } : {}),
    ...(withExtension ? { extension } : {})
  });
  return { coordinator, workspace, session, secondary, extension, calls };
}

describe('shared Workbench Watch coordination', () => {
  it('resumes only suspended Watches immediately, independently of the socket probe', () => {
    const f = fixture();
    const live = { probe: vi.fn(), connected: ref(true) };
    const resumeSuspendedWatches = vi.fn();
    const doc = { visibilityState: 'hidden' };
    vi.stubGlobal('document', doc);
    const recovery = createWorkbenchWatchRecovery({
      view: ref('nodes'),
      workspaceTarget: ref(undefined),
      selectedWorkspace: ref(undefined),
      selectedSessionId: ref(undefined),
      coordinator: () => f.coordinator,
      invalidateManifest: vi.fn(),
      refreshManifest: vi.fn(async () => {}),
      reactivate: () => false,
      discardNodeCache: vi.fn(),
      resetSession: vi.fn(),
      refreshSession: vi.fn(),
      live,
      resumeSuspendedWatches
    });
    try {
      // A background tab may never have received a hidden event.
      doc.visibilityState = 'visible';
      recovery.handleVisibility();
      expect(resumeSuspendedWatches).toHaveBeenCalledOnce();
      resumeSuspendedWatches.mockClear();
      live.probe.mockClear();
      doc.visibilityState = 'hidden';
      recovery.handleVisibility();
      expect(f.workspace.stop).toHaveBeenCalledOnce();
      doc.visibilityState = 'visible';
      recovery.handleVisibility();
      expect(resumeSuspendedWatches).toHaveBeenCalledOnce();
      recovery.handleVisibility();
      expect(live.probe).toHaveBeenCalledTimes(2);
      expect(resumeSuspendedWatches).toHaveBeenCalledOnce();
      doc.visibilityState = 'hidden';
      recovery.handleVisibility();
      live.connected.value = false;
      doc.visibilityState = 'visible';
      recovery.handleVisibility();
      expect(resumeSuspendedWatches).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('requests a fresh initial Session Watch only for the Workspace affected by resync', () => {
    const f = fixture();
    const resetSession = vi.fn();
    const refreshSession = vi.fn();
    const recovery = createWorkbenchWatchRecovery({
      view: ref('nodes'),
      workspaceTarget: ref({ nodeId: 'node-1', workspaceId: 'workspace-1' }),
      selectedWorkspace: ref(undefined),
      selectedSessionId: ref('session-1'),
      coordinator: () => f.coordinator,
      invalidateManifest: vi.fn(),
      refreshManifest: vi.fn(async () => {}),
      reactivate: vi.fn(() => false),
      discardNodeCache: vi.fn(),
      resetSession,
      refreshSession,
      resumeSuspendedWatches: vi.fn(),
      live: { probe: vi.fn(), connected: ref(true) }
    });

    recovery.resync('another-node');
    expect(f.calls).toEqual([]);
    expect(resetSession).not.toHaveBeenCalled();

    recovery.resync('node-1');
    expect(resetSession).toHaveBeenCalledOnce();
    expect(f.workspace.restart).toHaveBeenCalledWith('workspace-1');
    expect(f.session.restartSelectedSessionWatch).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'recovers a failed resync only if the selected session is unchanged (switched=%s)',
    async (switched) => {
      const f = fixture();
      const selectedSessionId = ref('session-1');
      const refreshSession = vi.fn();
      const recovery = createWorkbenchWatchRecovery({
        view: ref('nodes'),
        workspaceTarget: ref({ nodeId: 'node-1', workspaceId: 'workspace-1' }),
        selectedWorkspace: ref(undefined),
        selectedSessionId,
        coordinator: () => f.coordinator,
        invalidateManifest: vi.fn(),
        refreshManifest: vi.fn(async () => {}),
        reactivate: vi.fn(() => false),
        discardNodeCache: vi.fn(),
        resetSession: vi.fn(),
        refreshSession,
        resumeSuspendedWatches: vi.fn(),
        live: { probe: vi.fn(), connected: ref(true) }
      });
      const failed = Promise.reject(new Error('Initial request failed'));
      f.session.restartSelectedSessionWatch.mockReturnValueOnce(failed);

      recovery.resync('node-1');
      if (switched) selectedSessionId.value = 'session-2';
      await failed.catch(() => undefined);
      expect(refreshSession).toHaveBeenCalledTimes(switched ? 0 : 1);
    }
  );

  it('returns each pane’s in-flight initial confirmation to its loader', async () => {
    const f = fixture(false, true);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    f.session.beginSelectedSessionWatch.mockReturnValue(pending);
    f.secondary.beginSelectedSessionWatch.mockReturnValue(pending);
    const main = f.coordinator.beginSession('main');
    const aside = f.coordinator.beginSecondarySession('aside');
    expect(main).toBe(pending);
    expect(aside).toBe(pending);
    finish();
    await Promise.all([main, aside]);
    expect(f.session.restartSelectedSessionWatch).not.toHaveBeenCalled();
    expect(f.secondary.restartSelectedSessionWatch).not.toHaveBeenCalled();
  });
  it('keeps two session slots independent and releases both before the exclusive extension', async () => {
    const f = fixture(true, true);
    let finish!: () => void;
    f.session.restartSelectedSessionWatch.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    const primary = f.coordinator.restartSession('primary');
    f.coordinator.beginSecondarySession('secondary');
    expect(f.secondary.beginSelectedSessionWatch).toHaveBeenCalledWith('secondary', undefined);
    f.secondary.handleEvent.mockReturnValueOnce(true);
    expect(f.coordinator.handleEvent({ type: 'secondary-event' })).toBe(true);
    await f.coordinator.beginExtension();
    expect(f.session.stopSelectedSessionWatch).toHaveBeenCalledOnce();
    expect(f.secondary.stopSelectedSessionWatch).toHaveBeenCalledOnce();
    finish();
    await primary;
  });
  it('supports ordinary Workspace/Session watches without a product extension', async () => {
    const f = fixture();
    await f.coordinator.startWorkspace('workspace-1');
    f.coordinator.beginSession('session-1');
    expect(f.calls).toEqual(['workspace.start', 'session.begin']);
    expect(f.coordinator.handleEvent({ type: 'unknown' })).toBe(false);
    await expect(f.coordinator.beginExtension()).rejects.toThrow('WEB_WATCH_EXTENSION_REQUIRED');
    await expect(f.coordinator.restartExtension()).rejects.toThrow('WEB_WATCH_EXTENSION_REQUIRED');
    expect(f.calls).toEqual(['workspace.start', 'session.begin']);
    f.coordinator.dispose();
    expect(f.calls.slice(-2)).toEqual(['session.stop', 'workspace.stop']);
  });

  it('releases public watches before entering the exclusive extension and stops it before restoring Work', async () => {
    const f = fixture(true);
    await f.coordinator.beginExtension();
    expect(f.calls).toEqual(['workspace.stop', 'session.stop', 'extension.begin']);
    await f.coordinator.restartExtension();
    expect(f.calls.slice(-3)).toEqual(['workspace.stop', 'session.stop', 'extension.restart']);
    f.coordinator.beginSession('session-1');
    expect(f.calls.slice(-2)).toEqual(['extension.stop', 'session.begin']);
    await f.coordinator.startWorkspace('workspace-1');
    expect(f.calls.slice(-2)).toEqual(['extension.stop', 'workspace.start']);
  });

  it('coalesces pending Workspace work and cancels the trailing operation on extension entry', async () => {
    const f = fixture(true);
    let finish!: () => void;
    f.workspace.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const pending = f.coordinator.startWorkspace('first');
    void f.coordinator.startWorkspace('superseded');
    void f.coordinator.startWorkspace('latest');
    await f.coordinator.beginExtension();
    finish();
    await pending;
    expect(f.workspace.start).toHaveBeenCalledOnce();
    expect(f.extension.begin).toHaveBeenCalledOnce();
  });

  it('runs only the latest queued Workspace selection after the active request finishes', async () => {
    const f = fixture();
    let finish!: () => void;
    f.workspace.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const pending = f.coordinator.startWorkspace('first');
    void f.coordinator.startWorkspace('superseded');
    void f.coordinator.startWorkspace('latest');
    finish();
    await pending;
    expect(f.workspace.start).toHaveBeenCalledTimes(2);
    expect(f.workspace.start).toHaveBeenLastCalledWith('latest', undefined);
  });

  it('releases the queue after a failed start and permits a subsequent recovery', async () => {
    const f = fixture();
    f.workspace.start.mockRejectedValueOnce(new Error('WATCH_FAILED'));
    await expect(f.coordinator.startWorkspace('failed')).rejects.toThrow('WATCH_FAILED');
    await f.coordinator.restartWorkspace('recovered');
    expect(f.workspace.restart).toHaveBeenCalledWith('recovered');
  });

  it('dispatches events once and pauses all configured watch lifecycles', () => {
    const f = fixture(true);
    f.session.handleEvent.mockReturnValueOnce(true);
    expect(f.coordinator.handleEvent({ type: 'session' })).toBe(true);
    expect(f.extension.handleEvent).not.toHaveBeenCalled();
    expect(f.coordinator.handleEvent({ type: 'extension' })).toBe(true);
    expect(f.extension.handleEvent).toHaveBeenCalledOnce();
    f.coordinator.pause();
    expect(f.calls).toEqual(['workspace.pause', 'session.pause', 'extension.pause']);
  });
});
