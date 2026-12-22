import { errorCode } from '../util/api-error.js';

export interface WorkbenchWatchCoordinatorOptions {
  readonly workspace: {
    start(workspaceId: string, directory?: string): Promise<void>;
    restart(workspaceId: string): Promise<void>;
    pause(): void;
    stop(): void;
    handleEvent(event: unknown): boolean;
  };
  readonly session: {
    beginSelectedSessionWatch(
      sessionId: string,
      options?: { readonly skipImmediateRenew?: boolean }
    ): Promise<void> | void;
    restartSelectedSessionWatch(sessionId: string): Promise<void> | void;
    pauseSelectedSessionWatch(): void;
    stopSelectedSessionWatch(): void;
    handleSessionWatchVisibility(): void;
    handleEvent(event: unknown): boolean;
  };
  readonly secondary?: WorkbenchWatchCoordinatorOptions['session'];
  readonly extension?: {
    begin(): Promise<void>;
    restart(): Promise<void>;
    pause(): void;
    stop(): void;
    handleVisibility(): void;
    handleEvent(event: unknown): boolean;
  };
}

/** Owns Workspace/Session watches and one mutually exclusive product surface. */
export function createWorkbenchWatchCoordinator(options: WorkbenchWatchCoordinatorOptions) {
  let reconcile: Promise<void> | undefined;
  let trailing: (() => Promise<void>) | undefined;

  function enqueue(task: () => Promise<void>): Promise<void> {
    if (reconcile !== undefined) {
      trailing = task;
      return reconcile;
    }
    reconcile = task().finally(async () => {
      reconcile = undefined;
      const next = trailing;
      trailing = undefined;
      if (next !== undefined) await enqueue(next);
    });
    return reconcile;
  }

  function stopWorkspace(): void {
    trailing = undefined;
    options.workspace.stop();
  }

  return {
    startWorkspace: (workspaceId: string, directory?: string) => {
      options.extension?.stop();
      return enqueue(() => options.workspace.start(workspaceId, directory));
    },
    restartWorkspace: (workspaceId: string) => {
      options.extension?.stop();
      return enqueue(() => options.workspace.restart(workspaceId));
    },
    stopWorkspace,
    beginSession(
      sessionId: string,
      input?: { readonly skipImmediateRenew?: boolean }
    ): Promise<void> | void {
      options.extension?.stop();
      return options.session.beginSelectedSessionWatch(sessionId, input);
    },
    restartSession(sessionId: string): Promise<void> | void {
      options.extension?.stop();
      return options.session.restartSelectedSessionWatch(sessionId);
    },
    beginSecondarySession(
      sessionId: string,
      input?: { readonly skipImmediateRenew?: boolean }
    ): Promise<void> | void {
      options.extension?.stop();
      return options.secondary?.beginSelectedSessionWatch(sessionId, input);
    },
    restartSecondarySession(sessionId: string): Promise<void> | void {
      options.extension?.stop();
      return options.secondary?.restartSelectedSessionWatch(sessionId);
    },
    stopSecondarySession(): void {
      options.secondary?.stopSelectedSessionWatch();
    },
    async beginExtension(): Promise<void> {
      if (options.extension === undefined) throw new Error('WEB_WATCH_EXTENSION_REQUIRED');
      stopWorkspace();
      options.session.stopSelectedSessionWatch();
      options.secondary?.stopSelectedSessionWatch();
      return options.extension.begin();
    },
    async restartExtension(): Promise<void> {
      if (options.extension === undefined) throw new Error('WEB_WATCH_EXTENSION_REQUIRED');
      stopWorkspace();
      options.session.stopSelectedSessionWatch();
      options.secondary?.stopSelectedSessionWatch();
      return options.extension.restart();
    },
    pause(): void {
      trailing = undefined;
      options.workspace.pause();
      options.session.pauseSelectedSessionWatch();
      options.secondary?.pauseSelectedSessionWatch();
      options.extension?.pause();
    },
    stopSession: options.session.stopSelectedSessionWatch,
    stopExtension: () => options.extension?.stop(),
    handleVisibility(): void {
      stopWorkspace();
      options.session.handleSessionWatchVisibility();
      options.secondary?.handleSessionWatchVisibility();
      options.extension?.handleVisibility();
    },
    handleEvent(event: unknown): boolean {
      return (
        options.workspace.handleEvent(event) ||
        options.session.handleEvent(event) ||
        (options.secondary?.handleEvent(event) ?? false) ||
        (options.extension?.handleEvent(event) ?? false)
      );
    },
    dispose(): void {
      trailing = undefined;
      options.extension?.stop();
      options.session.stopSelectedSessionWatch();
      options.secondary?.stopSelectedSessionWatch();
      options.workspace.stop();
    }
  };
}

/** Reconcile ordinary Workbench Watch gaps through domain commands, never writable page state. */
export function createWorkbenchWatchRecovery(input: {
  readonly view: Readonly<import('vue').Ref<string>>;
  readonly workspaceTarget: Readonly<
    import('vue').Ref<import('../model/workbench.js').WorkspaceTarget | undefined>
  >;
  readonly selectedWorkspace: Readonly<
    import('vue').Ref<import('../model/workbench.js').Workspace | undefined>
  >;
  readonly selectedSessionId: Readonly<import('vue').Ref<string | undefined>>;
  readonly coordinator: () =>
    | Pick<
        ReturnType<typeof createWorkbenchWatchCoordinator>,
        'restartWorkspace' | 'restartSession' | 'handleVisibility'
      >
    | undefined;
  readonly invalidateManifest: (nodeId: string) => void;
  readonly refreshManifest: (nodeId: string) => Promise<unknown>;
  readonly reactivate: (nodeId: string) => boolean;
  readonly discardNodeCache: (nodeId: string) => void;
  readonly resetSession: () => void;
  readonly refreshSession: () => void;
  readonly resumeSuspendedWatches: () => void;
  readonly live: { probe(): void; readonly connected: { readonly value: boolean } };
}) {
  const view = input.view;
  const selectedWorkspace = input.selectedWorkspace;
  const selectedSessionId = input.selectedSessionId;
  const workspaceNodeId = {
    get value() {
      return input.workspaceTarget.value?.nodeId;
    }
  };
  const activeWorkspaceId = {
    get value() {
      return input.workspaceTarget.value?.workspaceId;
    }
  };
  const watchCoordinator = {
    get current() {
      return input.coordinator();
    }
  };
  const invalidateNodeManifest = input.invalidateManifest;
  const refreshNodeManifest = input.refreshManifest;
  const reactivateConnectedWorkspace = input.reactivate;
  const discardNodeViewCaches = input.discardNodeCache;
  const refreshSelectedSessionSnapshot = input.refreshSession;
  function refreshActiveNode(nodeId: string, resync: boolean): boolean {
    invalidateNodeManifest(nodeId);
    if (view.value !== 'nodes') return false;
    if (resync) discardNodeViewCaches(nodeId);
    if (workspaceNodeId.value !== nodeId) return false;
    if (
      activeWorkspaceId.value !== undefined &&
      selectedWorkspace.value === undefined &&
      reactivateConnectedWorkspace(nodeId)
    )
      return false;
    void refreshNodeManifest(nodeId);
    return true;
  }

  function handleNodeConnected(nodeId: string, restartWatch = true): void {
    if (!refreshActiveNode(nodeId, false) || !restartWatch) return;
    if (activeWorkspaceId.value !== undefined)
      void watchCoordinator.current?.restartWorkspace(activeWorkspaceId.value);
    if (selectedSessionId.value !== undefined) refreshSelectedSessionSnapshot();
  }

  function handleWorkbenchResync(nodeId: string): void {
    if (!refreshActiveNode(nodeId, true)) return;
    const target = input.workspaceTarget.value;
    if (!target) return;
    input.resetSession();
    const coordinator = watchCoordinator.current;
    void coordinator?.restartWorkspace(target.workspaceId);
    const sessionId = selectedSessionId.value;
    // The page connection can outlive the Node Watch lease. Reopening the same
    // session can reuse that lease, so explicitly request a new initial snapshot.
    if (sessionId !== undefined)
      void Promise.resolve(coordinator?.restartSession(sessionId)).catch((error: unknown) => {
        // An initial failure pauses the lease. Let the normal loader retry and surface failure.
        if (
          errorCode(error) !== 'WATCH_CANCELLED' &&
          view.value === 'nodes' &&
          input.workspaceTarget.value === target &&
          selectedSessionId.value === sessionId
        )
          refreshSelectedSessionSnapshot();
      });
  }

  let suspended = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  function handleVisibility(): void {
    if (document.visibilityState !== 'visible') {
      suspended = true;
      input.coordinator()?.handleVisibility();
      return;
    }
    // Only a real suspension needs Watch recovery. A pong is not a new connection.
    input.live.probe();
    const resume = suspended && input.live.connected.value;
    suspended = false;
    if (resume) input.resumeSuspendedWatches();
  }
  return { connected: handleNodeConnected, resync: handleWorkbenchResync, handleVisibility };
}
