import type { WorkspaceTab, Workspace, WorkspaceTarget, Session } from '../model/workbench.js';
import type { AsideSession, createWorkbenchAsideService } from './workbench-aside-service.js';
import type { createWorkbenchAnchoredHistory } from './workbench-anchored-history-service.js';
import type { WorkspacePaneOpenOptions } from './workspace-session-pane-controller.js';
import { ApiError } from '../util/api-error.js';
import { computed, getCurrentScope, nextTick, ref, type Ref } from 'vue';

export interface WorkbenchSessionOpenOptions extends WorkspacePaneOpenOptions {
  readonly pane?: 'main' | 'aside';
}

export function createWorkbenchSessionSelectionState(
  workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>
) {
  const sessionId = ref<string>();
  const draftOpen = ref(false);
  const draftTarget = computed(() => {
    const workspace = workspaceTarget.value;
    if (workspace === undefined) return undefined;
    const id = sessionId.value;
    return draftOpen.value || id === undefined || id.startsWith('draft:')
      ? { kind: 'workspace' as const, ...workspace }
      : { kind: 'session' as const, ...workspace, sessionId: id };
  });
  return {
    sessionId: computed(() => sessionId.value),
    draftOpen: computed(() => draftOpen.value),
    draftTarget,
    setSession: (id: string | undefined) => {
      sessionId.value = id;
    },
    setDraftOpen: (open: boolean) => {
      draftOpen.value = open;
    }
  };
}

export interface WorkbenchSessionSelectionOptions {
  readonly secondaryPane: {
    readonly target: Readonly<Ref<AsideSession | undefined>>;
    readonly reloadChecked: () => Promise<void>;
    readonly completeOpening: () => Promise<Session | undefined>;
    readonly anchoredHistory?: Pick<ReturnType<typeof createWorkbenchAnchoredHistory>, 'prepare'>;
  };
  readonly aside: Pick<
    ReturnType<typeof createWorkbenchAsideService>,
    'current' | 'openSession' | 'closeSession' | 'removeMissing' | 'replaceSession'
  >;
  readonly canOpenAside: () => boolean;
  readonly canRevealAside: () => boolean;
  readonly saveAside: () => void;
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly selectedSessionId: Readonly<Ref<string | undefined>>;
  readonly setSelectedSessionId: (id: string | undefined) => void;
  readonly sessions: Readonly<Ref<readonly Session[]>>;
  readonly draftOpen: Readonly<Ref<boolean>>;
  readonly setDraftOpen: (open: boolean) => void;
  readonly revealMobileAside: () => void;
  readonly workspaceTabId: (nodeId: string, workspaceId: string) => string;
  readonly ensureSessionVisible: (tabId: string, index: number) => void;
  readonly markSessionRead: (
    nodeId: string,
    workspaceId: string,
    sessionId: string
  ) => void | Promise<void>;
  readonly saveCurrent: () => void;
  readonly selectWorkspace: (target: WorkspaceTarget, restoreSession?: boolean) => Promise<boolean>;
  readonly pane: {
    readonly open: (sessionId: string, options?: WorkspacePaneOpenOptions) => Promise<void>;
    readonly openTab: (
      sessionId: string,
      onSessionResolved?: (session: Session) => void
    ) => Promise<void>;
  };
}

/** Routes session selection to a pane; the panes own their loads and Aside owns its tab state. */
export function createWorkbenchSessionSelectionService(options: WorkbenchSessionSelectionOptions) {
  let navigationRevision = 0;
  let asideMessageRevision = 0;
  const scope = getCurrentScope();

  function invalidateNavigation(): void {
    navigationRevision += 1;
  }

  function hasAsideSession(workspace: WorkspaceTarget, sessionId: string): boolean {
    return options.aside.current(workspace).sessions.includes(sessionId);
  }

  async function openNavigatedSession(
    sessionId: string,
    onSessionResolved?: (session: Session) => void,
    onAsideRevealed?: (target: AsideSession) => void,
    isNavigationCurrent?: () => boolean
  ): Promise<void> {
    const revision = ++navigationRevision;
    const workspace = options.workspaceTarget.value;
    if (workspace === undefined) return;
    const current = () =>
      revision === navigationRevision &&
      options.workspaceTarget.value === workspace &&
      isNavigationCurrent?.() !== false;
    const resolved =
      onSessionResolved &&
      ((session: Session) => {
        if (current()) onSessionResolved(session);
      });
    const alreadyInMain = () =>
      options.selectedSessionId.value === sessionId && !options.draftOpen.value;
    if (alreadyInMain() || !hasAsideSession(workspace, sessionId))
      return options.pane.openTab(sessionId, resolved);

    // A Workspace change can mount a different grid; wait for its layout measurement.
    await nextTick();
    if (!current()) return;
    // Main can finish restoring, or the Aside tab can change, during the layout update.
    if (
      alreadyInMain() ||
      !hasAsideSession(workspace, sessionId) ||
      !options.canRevealAside() ||
      !revealAsideSession({ ...workspace, sessionId })
    )
      return options.pane.openTab(sessionId, resolved);

    // The surface publishes visibility after the layout switches; reuse its in-flight read.
    await nextTick();
    const target = options.secondaryPane.target.value;
    if (
      !current() ||
      target?.nodeId !== workspace.nodeId ||
      target.workspaceId !== workspace.workspaceId ||
      target.sessionId !== sessionId
    )
      return;
    onAsideRevealed?.(target);
    const session = await options.secondaryPane.completeOpening();
    if (session !== undefined) resolved?.(session);
  }

  async function openAsideTarget(sessionId: string): Promise<void> {
    const target = options.secondaryPane.target.value;
    if (target === undefined) return;
    if (target.sessionId !== sessionId && !openAsideSession({ ...target, sessionId })) return;
    await options.secondaryPane.reloadChecked();
  }
  function openAsideSession(target: AsideSession): boolean {
    const workspace = options.workspaceTarget.value;
    if (workspace?.nodeId !== target.nodeId || workspace.workspaceId !== target.workspaceId)
      return false;
    const { sessionId } = target;
    if (!options.canOpenAside()) return false;
    const active = options.aside.current(workspace).active;
    if (active?.kind !== 'session' || active.sessionId !== sessionId) options.saveAside();
    options.aside.openSession(target);
    return true;
  }

  function revealAsideSession(target: AsideSession): boolean {
    if (!openAsideSession(target)) return false;
    options.revealMobileAside();
    return true;
  }

  async function openSession(
    sessionId: string,
    { pane, ...openOptions }: WorkbenchSessionOpenOptions = {}
  ): Promise<void> {
    if (pane !== 'aside') return options.pane.open(sessionId, openOptions);

    const workspace = options.workspaceTarget.value;
    if (workspace === undefined || !revealAsideSession({ ...workspace, sessionId }))
      throw new ApiError(
        'CAPABILITY_UNAVAILABLE',
        'Session Aside is unavailable in this workspace.'
      );
    const message = openOptions.message;
    const history = options.secondaryPane.anchoredHistory;
    if (message === undefined || history === undefined) return;

    // Reuse the normal Aside opening; a reference only adds a one-time message position.
    const revision = ++asideMessageRevision;
    const active = options.aside.current(workspace).active;
    const current = () =>
      scope?.active !== false &&
      revision === asideMessageRevision &&
      options.workspaceTarget.value === workspace &&
      options.aside.current(workspace).active === active &&
      message.isCurrent?.() !== false;
    await nextTick();
    if (!current()) return;
    try {
      const session = await options.secondaryPane.completeOpening();
      if (!current() || session?.id !== sessionId || session.workspaceId !== workspace.workspaceId)
        return;
      const reveal = await history.prepare(workspace, sessionId, message.anchor, message.match);
      if (current()) await reveal(current);
    } catch (failure) {
      if (current()) throw failure;
    }
  }

  function closeAsideSession(target: AsideSession): void {
    const workspace = options.workspaceTarget.value;
    if (workspace?.nodeId !== target.nodeId || workspace.workspaceId !== target.workspaceId) return;
    const { sessionId } = target;
    if (!options.aside.current(workspace).sessions.includes(sessionId)) return;
    const active = options.aside.current(workspace).active;
    if (active?.kind === 'session' && active.sessionId === sessionId) options.saveAside();
    options.aside.closeSession(target);
  }

  function replaceAsideSession(target: AsideSession, nextSessionId: string): boolean {
    const workspace = options.workspaceTarget.value;
    if (
      workspace?.nodeId !== target.nodeId ||
      workspace.workspaceId !== target.workspaceId ||
      !options.aside.current(workspace).sessions.includes(target.sessionId)
    )
      return false;
    if (nextSessionId === target.sessionId) return true;
    const active = options.aside.current(workspace).active;
    if (active?.kind === 'session' && active.sessionId === target.sessionId) options.saveAside();
    return options.aside.replaceSession(target, nextSessionId);
  }

  function removeMissingAside(workspace: WorkspaceTarget, sessionIds: readonly string[]): void {
    const current = options.workspaceTarget.value;
    const active = options.aside.current(workspace).active;
    if (
      current?.nodeId === workspace.nodeId &&
      current.workspaceId === workspace.workspaceId &&
      active?.kind === 'session' &&
      sessionIds.includes(active.sessionId)
    )
      options.saveAside();
    options.aside.removeMissing(workspace, sessionIds);
  }
  function prepareTarget(
    sessionId: string,
    nodeId: string,
    openOptions: WorkspacePaneOpenOptions
  ): { switching: boolean; session: Session | undefined } {
    const switching = options.selectedSessionId.value !== sessionId;
    const session = options.sessions.value.find(
      (item) =>
        item.id === sessionId &&
        (!openOptions.markReadAfterOpen ||
          item.workspaceId === options.workspaceTarget.value?.workspaceId)
    );
    if (
      switching &&
      session !== undefined &&
      !openOptions.markReadAfterOpen &&
      !openOptions.skipMarkRead
    )
      options.markSessionRead(nodeId, session.workspaceId, sessionId);
    if (session !== undefined) {
      const tabId = options.workspaceTabId(nodeId, session.workspaceId);
      const index = options.sessions.value
        .filter((candidate) => candidate.workspaceId === session.workspaceId)
        .findIndex((candidate) => candidate.id === session.id);
      options.ensureSessionVisible(tabId, index);
    }
    if (!openOptions.skipSaveCurrent) options.saveCurrent();
    if (session !== undefined && options.workspaceTarget.value?.workspaceId !== session.workspaceId)
      void options.selectWorkspace({ nodeId, workspaceId: session.workspaceId }, false);
    options.setDraftOpen(false);
    return { switching, session };
  }

  return {
    currentNavigationRevision: () => navigationRevision,
    invalidateNavigation,
    restoreDraftSelection: () => {
      options.setDraftOpen(true);
      options.setSelectedSessionId(undefined);
    },
    prepareTarget,
    openSession,
    selectSession: (sessionId: string, onSessionResolved?: (session: Session) => void) => {
      invalidateNavigation();
      return options.pane.openTab(sessionId, onSessionResolved);
    },
    hasAsideSession,
    openNavigatedSession,
    openAsideSession: revealAsideSession,
    openAsideTarget,
    closeAsideSession,
    replaceAsideSession,
    removeMissingAside
  };
}

/** The session selection owns its target and connects navigation after Pane assembly. */
export function createWorkbenchSessionSelection(
  workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>
) {
  const state = createWorkbenchSessionSelectionState(workspaceTarget);
  return {
    ...state,
    connect(
      options: Omit<
        WorkbenchSessionSelectionOptions,
        | 'workspaceTarget'
        | 'selectedSessionId'
        | 'setSelectedSessionId'
        | 'draftOpen'
        | 'setDraftOpen'
      >
    ) {
      return createWorkbenchSessionSelectionService({
        ...options,
        workspaceTarget,
        selectedSessionId: state.sessionId,
        setSelectedSessionId: state.setSession,
        draftOpen: state.draftOpen,
        setDraftOpen: state.setDraftOpen
      });
    }
  };
}

export interface WorkbenchSelectionView {
  workspaceStartupStatus: 'loading' | 'failed' | 'ready';
  retryWorkspaceStartup: () => void;
  activateWorkspaceTab: (tab: WorkspaceTab) => Promise<void>;
  activeWorkspaceTabId: string | undefined;
  closeWorkspaceTab: (tab: WorkspaceTab, force?: boolean) => void;
  workspaceTarget: WorkspaceTarget | undefined;
  workspaceTabs: {
    readonly id: string;
    readonly nodeId: string;
    readonly nodeLabel?: string;
    readonly workspaceId: string;
    readonly label: string;
    readonly lastActiveAt: number;
    readonly selectedSessionId?: string;
    readonly pinned?: boolean;
  }[];
  workspaceTabLabel: (workspace: Workspace) => string;
  workspaceTabNodeLabel: (tab: WorkspaceTab) => string;
  moveWorkspaceTab: (tabId: string, targetIndex: number) => void;
  pinWorkspaceTab: (tabId: string, pinned: boolean) => void;
  workspaceSelectionLoading: boolean;
  retryWorkspaceSelection: () => void;
  selectedSessionId: string | undefined;
  openSessionFromList: (sessionId: string) => Promise<void>;
  openSession: (sessionId: string, options?: WorkbenchSessionOpenOptions) => Promise<void>;
  openSessionGroupTarget: (target: {
    nodeId: string;
    workspaceId: string;
    sessionId: string;
  }) => Promise<void>;
  openNewSessionComposer: () => void;
  draftSessionOpen: boolean;
}
