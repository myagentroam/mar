import type { TabPlacement } from './workbench-tab-collection.js';
import { useMessageBoxSignal } from './message-box-lifetime.js';
import type { MessageFeedback } from '../model/message-feedback.js';
import type {
  WorkspaceTarget,
  NodeSummary,
  Session,
  Workspace,
  WorkspaceTab
} from '../model/workbench.js';
import { MarMessageBox } from './message-box-service.js';
import { ref, readonly, type Ref } from 'vue';
import type { WorkspaceSessionCleanupResult } from '@myagentroam/protocol';
import type { createWorkspaceTabService } from './workspace-tab-service.js';
import type { createWorkspaceTreeService } from './workspace-tree-service.js';
import { translate } from './locale-preference-service.js';
import { errorCode } from '../util/api-error.js';

export interface WorkbenchWorkspaceTreeControllerOptions {
  readonly nodes: Readonly<Ref<readonly NodeSummary[]>>;
  readonly nodeListConfirmed: Readonly<Ref<boolean>>;
  readonly workspaces: Readonly<Ref<readonly Workspace[]>>;
  readonly replaceWorkspaces: (workspaces: readonly Workspace[]) => void;
  readonly sessions: Readonly<Ref<readonly Session[]>>;
  readonly removeWorkspaceSessions: (workspaceId: string) => void;
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly selectedSessionId: Readonly<Ref<string | undefined>>;
  readonly activeTabId: Ref<string | undefined>;
  readonly allowTabFallback?: () => boolean;
  readonly activateChat?: (tab: import('./workbench-tab-collection.js').ConversationTab) => void;
  readonly showWorkbench: () => void;
  readonly notice: MessageFeedback;
  readonly isNetworkUnavailable: () => boolean;
  readonly workspacesByNode: Ref<Record<string, readonly Workspace[]>>;
  readonly tabs: ReturnType<typeof createWorkspaceTabService>;
  readonly tree: ReturnType<typeof createWorkspaceTreeService>;
  readonly releaseTerminalDock: (tabId: string) => void;
  readonly deleteTerminalDock: (tabId: string) => void;
  readonly request: <T = unknown>(path: string, init?: RequestInit) => Promise<T>;
  readonly saveCurrent: () => void;
  readonly discardCache: (nodeId: string, workspaceId: string) => void;
  readonly releaseRemovedWorkspaceDrafts: (nodeId: string, workspaceId: string) => void;
  readonly activateWorkspace: (
    target: WorkspaceTarget,
    restoreSession?: import('./workbench-workspace-selection-service.js').WorkspaceSessionRestoration,
    placement?: TabPlacement
  ) => Promise<boolean>;
  readonly workspaceTabSession: (nodeId: string, workspaceId: string) => string | undefined;
  readonly hasAsideSession: (workspace: WorkspaceTarget, sessionId: string) => boolean;
  readonly openWorkspaceTabSession: (sessionId: string) => Promise<void>;
  readonly clearWorkspace: () => void;
  readonly currentSelectionRevision: () => number;
  readonly cleanupSessionsEnabled: (nodeId: string) => boolean;
  readonly refreshWorkspaceSessions: (workspaceId: string) => Promise<void>;
  readonly refreshNodes: () => Promise<void>;
  readonly closeMobileSidebar: () => void;
  readonly closeMobileWorkspaceSurface: () => void;
  readonly errorMessage: (error: unknown) => string;
  readonly tabLabel: (workspace: Workspace) => string;
}

/** Owns Workspace tree caching, tabs, ordering and registration removal actions. */
export function createWorkbenchWorkspaceTreeController(
  options: WorkbenchWorkspaceTreeControllerOptions
) {
  const dialogSignal = useMessageBoxSignal();
  const loading = ref(false);
  const refreshingTree = ref(false);
  const workspaceRequestIds = new Map<string, number>();
  let fallbackRevision = 0;
  let pendingFallbackTabId: string | undefined;
  let pendingFallbackSelectionRevision = 0;
  const cacheNodeWorkspaces = (nodeId: string, values: readonly Workspace[]) =>
    options.tree.cacheWorkspaces(nodeId, values);
  const workspacesForNode = (nodeId: string) => options.tree.workspacesForNode(nodeId);
  const orderedWorkspaces = (nodeId: string) => options.tree.orderedWorkspaces(nodeId);

  function updateWorkspaceBranch(nodeId: string, workspaceId: string, branch: string | null): void {
    const updated = workspacesForNode(nodeId).map((workspace) =>
      workspace.id === workspaceId
        ? { ...workspace, gitSummary: { ...(workspace.gitSummary ?? {}), branch } }
        : workspace
    );
    if (nodeId === options.workspaceTarget.value?.nodeId) options.replaceWorkspaces([...updated]);
    cacheNodeWorkspaces(nodeId, updated);
  }

  function updateWorkspaceMetadata(nodeId: string, value: Workspace): void {
    const updated = workspacesForNode(nodeId).map((workspace) => {
      if (workspace.id !== value.id) return workspace;
      const workspaceWithoutGitSummary = { ...workspace };
      Reflect.deleteProperty(workspaceWithoutGitSummary, 'gitSummary');
      return {
        ...workspaceWithoutGitSummary,
        path: value.path,
        kind: value.kind,
        ...(value.gitSummary === undefined ? {} : { gitSummary: value.gitSummary })
      };
    });
    if (nodeId === options.workspaceTarget.value?.nodeId) options.replaceWorkspaces([...updated]);
    cacheNodeWorkspaces(nodeId, updated);
  }

  function rememberWorkspace(nodeId: string, workspace: Workspace, placement: TabPlacement): void {
    const node = options.nodes.value.find((candidate) => candidate.id === nodeId);
    options.tabs.remember(nodeId, node, workspace, placement);
  }

  function closeWorkspaceTab(tab: WorkspaceTab, force = false): void {
    const current = options.tabs.tabs.value.find((candidate) => candidate.id === tab.id);
    if (current === undefined || (!force && current.pinned === true)) return;
    closeWorkspaceTabs([current], !force);
  }

  function closeWorkspaceTabs(closing: readonly WorkspaceTab[], restartPending = true): void {
    const wasActive = closing.some((tab) => options.activeTabId.value === tab.id);
    const wasPending =
      restartPending &&
      pendingFallbackSelectionRevision === options.currentSelectionRevision() &&
      closing.some((tab) => pendingFallbackTabId === tab.id);
    if (wasActive) options.saveCurrent();
    for (const tab of closing) {
      options.releaseTerminalDock(tab.id);
      options.deleteTerminalDock(tab.id);
      options.tabs.remove(tab);
      options.discardCache(tab.nodeId, tab.workspaceId);
    }
    if (!wasActive && !wasPending) return;
    options.clearWorkspace();
    if (options.allowTabFallback?.() !== false) void activateMostRecentTab();
  }

  async function activateMostRecentTab(): Promise<void> {
    const revision = ++fallbackRevision;
    const attempted = new Set<string>();
    pendingFallbackTabId = undefined;
    for (;;) {
      const replacement = options.tabs.collection.mostRecent(attempted);
      if (replacement === undefined) {
        if (options.allowTabFallback?.() === false) options.showWorkbench();
        return;
      }
      if ('conversationId' in replacement) {
        options.activateChat?.(replacement);
        return;
      }
      // Reject removed Nodes synchronously before a cleared chat can trigger auto-selection.
      if (!resolveTabNode(replacement)) {
        if (options.nodeListConfirmed.value) continue;
        if (options.allowTabFallback?.() === false) options.showWorkbench();
        return;
      }
      attempted.add(replacement.id);
      pendingFallbackTabId = replacement.id;
      const activation = activateWorkspaceTarget(replacement);
      // Activation changes the Workspace identity synchronously before background requests.
      const selectionRevision = options.currentSelectionRevision();
      pendingFallbackSelectionRevision = selectionRevision;
      const activated = await activation;
      if (revision !== fallbackRevision) return;
      pendingFallbackTabId = undefined;
      if (
        activated ||
        selectionRevision !== options.currentSelectionRevision() ||
        options.allowTabFallback?.() === false
      )
        return;
    }
  }

  function closeUnpinnedWorkspaceTabs(keepId?: string): void {
    const activeId = options.activeTabId.value;
    const closing = options.tabs.tabs.value.filter((tab) => !tab.pinned && tab.id !== keepId);
    const active = closing.find((tab) => tab.id === activeId);
    closeWorkspaceTabs([
      ...closing.filter((tab) => tab.id !== activeId),
      ...(active === undefined ? [] : [active])
    ]);
  }

  function resolveTabNode(tab: WorkspaceTab): NodeSummary | undefined {
    const node = options.nodes.value.find((candidate) => candidate.id === tab.nodeId);
    if (node === undefined && options.nodeListConfirmed.value) closeWorkspaceTab(tab, true);
    return node;
  }

  async function activateWorkspaceTab(
    tab: WorkspaceTab,
    placement: TabPlacement = 'preserve'
  ): Promise<boolean> {
    if (resolveTabNode(tab) === undefined) return false;
    return activateWorkspaceTarget(tab, true, placement);
  }

  async function openWorkspaceTab(
    tab: WorkspaceTab,
    placement: TabPlacement = 'preserve'
  ): Promise<void> {
    const node = resolveTabNode(tab);
    if (node === undefined) return;
    const sessionId = options.workspaceTabSession(tab.nodeId, tab.workspaceId);
    const activation = activateWorkspaceTarget(
      tab,
      sessionId === undefined ? true : options.hasAsideSession(tab, sessionId) && 'behind-aside',
      placement
    );
    const revision = options.currentSelectionRevision();
    if (!(await activation) || revision !== options.currentSelectionRevision()) return;
    const selected = options.workspaceTarget.value;
    if (
      selected?.nodeId !== tab.nodeId ||
      selected.workspaceId !== tab.workspaceId ||
      !node.connected ||
      node.disabled
    )
      return;
    if (sessionId !== undefined) await options.openWorkspaceTabSession(sessionId);
  }

  function activateWorkspaceTarget(
    target: WorkspaceTarget,
    restoreSession: import('./workbench-workspace-selection-service.js').WorkspaceSessionRestoration = true,
    placement: TabPlacement = 'preserve'
  ): Promise<boolean> {
    const current = options.workspaceTarget.value;
    const same = current?.nodeId === target.nodeId && current.workspaceId === target.workspaceId;
    if (same && options.activeTabId.value)
      options.tabs.collection.touch(options.activeTabId.value, placement);
    const activation = same
      ? Promise.resolve(true)
      : options.activateWorkspace(target, restoreSession, placement);

    options.tree.revealWorkspace(target);
    options.closeMobileSidebar();
    options.showWorkbench();
    return activation;
  }

  async function toggleNodeExpansion(nodeId: string): Promise<void> {
    if (!options.tree.toggleNode(nodeId)) return;
    if (
      nodeId === options.workspaceTarget.value?.nodeId ||
      nodeId in options.workspacesByNode.value
    )
      return;
    await refreshNodeWorkspaces(nodeId);
  }

  async function refreshNodeWorkspaces(nodeId: string): Promise<void> {
    const selection = options.workspaceTarget.value;
    const selectionRevision = options.currentSelectionRevision();
    const currentSelection = () =>
      options.workspaceTarget.value === selection &&
      options.currentSelectionRevision() === selectionRevision;
    const requestId = (workspaceRequestIds.get(nodeId) ?? 0) + 1;
    workspaceRequestIds.set(nodeId, requestId);
    try {
      const result = await options.request<{ workspaces: Workspace[] }>(
        `/api/workspaces?nodeId=${encodeURIComponent(nodeId)}`
      );
      if (workspaceRequestIds.get(nodeId) !== requestId) return;
      cacheNodeWorkspaces(nodeId, result.workspaces);
      if (currentSelection() && options.workspaceTarget.value?.nodeId === nodeId)
        options.replaceWorkspaces(result.workspaces);
    } catch (error) {
      if (workspaceRequestIds.get(nodeId) !== requestId || !currentSelection()) return;
      if (errorCode(error) === 'NETWORK_UNAVAILABLE' && options.isNetworkUnavailable()) return;
      options.notice(
        translate('generated.workbenchWorkspaceTreeController.unableToLoadNodeWorkspaces', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
    }
  }

  async function refreshWorkspaceTree(): Promise<void> {
    if (refreshingTree.value) return;
    refreshingTree.value = true;
    try {
      await options.refreshNodes();
      const nodeIds = new Set([
        ...options.tree.expandedNodeIds.value,
        ...Object.keys(options.workspacesByNode.value),
        ...(options.workspaceTarget.value?.nodeId === undefined
          ? []
          : [options.workspaceTarget.value?.nodeId])
      ]);
      await Promise.all(
        options.nodes.value
          .filter((node) => nodeIds.has(node.id))
          .map((node) => refreshNodeWorkspaces(node.id))
      );
    } finally {
      refreshingTree.value = false;
    }
  }

  async function openWorkspaceFromTree(nodeId: string, workspaceId: string): Promise<void> {
    options.closeMobileWorkspaceSurface();
    await activateWorkspaceTarget({ nodeId, workspaceId }, true, 'front');
  }

  const startWorkspaceDrag = (event: DragEvent, nodeId: string, workspaceId: string) =>
    options.tree.startDrag(event, nodeId, workspaceId);

  function canOrganizeWorkspaceGroups(nodeId: string): boolean {
    const node = options.nodes.value.find((candidate) => candidate.id === nodeId);
    return node?.workspaceCreatable === true;
  }

  async function updateWorkspaceGroup(
    nodeId: string,
    workspace: Workspace,
    groupName: string | null
  ): Promise<void> {
    if (!canOrganizeWorkspaceGroups(nodeId) || workspace.groupName === groupName) return;
    loading.value = true;
    try {
      await options.request(
        `/api/workspaces/${encodeURIComponent(workspace.id)}?nodeId=${encodeURIComponent(nodeId)}`,
        { method: 'PATCH', body: JSON.stringify({ groupName }) }
      );
      const updatedWorkspace = { ...workspace, groupName };
      const updated = workspacesForNode(nodeId).map((candidate) =>
        candidate.id === workspace.id ? updatedWorkspace : candidate
      );
      cacheNodeWorkspaces(nodeId, updated);
      if (options.workspaceTarget.value?.nodeId === nodeId) options.replaceWorkspaces([...updated]);
    } catch (error) {
      options.notice(options.errorMessage(error), 'error', error);
    } finally {
      loading.value = false;
    }
  }

  async function moveWorkspaceGroup(
    nodeId: string,
    workspace: Workspace,
    groupName: string | null
  ): Promise<void> {
    await updateWorkspaceGroup(nodeId, workspace, groupName);
  }

  function reorderWorkspace(
    nodeId: string,
    target: Workspace,
    position?: 'before' | 'after'
  ): void {
    const dragging = options.tree.draggingWorkspace.value;
    if (dragging === undefined || dragging.nodeId !== nodeId) return;
    const source = workspacesForNode(nodeId).find(
      (workspace) => workspace.id === dragging.workspaceId
    );
    if (source === undefined) {
      options.tree.endDrag();
      return;
    }
    const sourceGroupName = source.groupName?.trim() || null;
    const targetGroupName = target.groupName?.trim() || null;
    if (sourceGroupName === targetGroupName) {
      options.tree.reorder(nodeId, target.id, position);
      return;
    }
    options.tree.endDrag();
    void updateWorkspaceGroup(nodeId, source, targetGroupName);
  }

  function moveWorkspaceToGroup(nodeId: string, groupName: string | null): void {
    const dragging = options.tree.draggingWorkspace.value;
    if (dragging === undefined || dragging.nodeId !== nodeId) return;
    options.tree.endDrag();
    const source = workspacesForNode(nodeId).find(
      (workspace) => workspace.id === dragging.workspaceId
    );
    if (source === undefined) return;
    void updateWorkspaceGroup(nodeId, source, groupName);
  }

  async function renameWorkspace(nodeId: string, workspace: Workspace): Promise<void> {
    if (workspace.manageable === false) return;
    let displayName: string;
    try {
      displayName = (
        await MarMessageBox.prompt(
          translate('generated.workspaceTree.enterWorkspaceName'),
          translate('generated.workspaceTree.renameWorkspace'),
          {
            inputValue: options.tabLabel(workspace),
            inputValidator: (value) => {
              const length = value.trim().length;
              if (length === 0) return translate('generated.workspaceTree.workspaceNameRequired');
              return length <= 255 || translate('generated.workspaceTree.workspaceNameTooLong');
            },
            signal: dialogSignal(),
            confirmButtonText: translate('generated.workspaceTree.save'),
            cancelButtonText: translate('generated.workspaceTree.cancel')
          }
        )
      ).value.trim();
    } catch {
      return;
    }
    loading.value = true;
    try {
      await options.request(
        `/api/workspaces/${encodeURIComponent(workspace.id)}?nodeId=${encodeURIComponent(nodeId)}`,
        { method: 'PATCH', body: JSON.stringify({ displayName }) }
      );
      const updatedWorkspace = { ...workspace, displayName };
      const updated = workspacesForNode(nodeId).map((candidate) =>
        candidate.id === workspace.id ? updatedWorkspace : candidate
      );
      cacheNodeWorkspaces(nodeId, updated);
      if (options.workspaceTarget.value?.nodeId === nodeId) options.replaceWorkspaces([...updated]);
      options.tabs.updateLabel(nodeId, workspace.id, options.tabLabel(updatedWorkspace));
    } catch (error) {
      options.notice(options.errorMessage(error), 'error', error);
    } finally {
      loading.value = false;
    }
  }

  async function removeWorkspace(nodeId: string, workspace: Workspace): Promise<void> {
    if (workspace.manageable !== true) return;
    try {
      await MarMessageBox.confirm(
        translate(
          'generated.resourceSharingPage.unregisteringTheWorkspaceRemovesOnlyItsRegistration',
          { name: options.tabLabel(workspace) }
        ),
        translate('generated.workbenchWorkspaceTreeController.unregisterWorkspace'),
        {
          submit: async () => {
            if (!workspace.manageable) throw 'cancel';
            loading.value = true;
            try {
              await options.request(
                `/api/workspaces/${encodeURIComponent(workspace.id)}?nodeId=${encodeURIComponent(nodeId)}`,
                { method: 'DELETE' }
              );
            } finally {
              loading.value = false;
            }
          },
          submitError: (error) =>
            translate('generated.workbenchWorkspaceTreeController.unableToUnregisterTheWorkspace', {
              value0: options.errorMessage(error)
            }),
          signal: dialogSignal(),
          confirmButtonText: translate('generated.workbenchWorkspaceTreeController.unregister'),
          cancelButtonText: translate('generated.workbenchWorkspaceTreeController.cancel')
        }
      );
    } catch {
      return;
    }
    loading.value = true;
    try {
      options.releaseRemovedWorkspaceDrafts(nodeId, workspace.id);
      const remaining = workspacesForNode(nodeId).filter((item) => item.id !== workspace.id);
      cacheNodeWorkspaces(nodeId, remaining);
      if (options.workspaceTarget.value?.nodeId === nodeId) {
        options.replaceWorkspaces(remaining);
        options.removeWorkspaceSessions(workspace.id);
        if (options.workspaceTarget.value?.workspaceId === workspace.id) {
          options.clearWorkspace();
        }
      }
      options.tabs.removeWhere((tab) => tab.nodeId === nodeId && tab.workspaceId === workspace.id);
      options.notice(
        translate(
          'generated.workbenchWorkspaceTreeController.theWorkspaceWasUnregisteredItsLocalDirectory'
        ),
        'success'
      );
    } catch (error) {
      options.notice(
        translate('generated.workbenchWorkspaceTreeController.unableToUnregisterTheWorkspace', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
    } finally {
      loading.value = false;
    }
  }

  async function cleanupWorkspaceSessions(
    nodeId: string,
    workspace: Workspace,
    inactiveDays: number
  ): Promise<WorkspaceSessionCleanupResult | undefined> {
    if (workspace.manageable === false || !options.cleanupSessionsEnabled(nodeId)) return undefined;
    loading.value = true;
    try {
      const result = await options.request<WorkspaceSessionCleanupResult>(
        `/api/workspaces/${encodeURIComponent(workspace.id)}/sessions/cleanup`,
        {
          method: 'POST',
          body: JSON.stringify({ nodeId, inactiveDays })
        }
      );
      if (
        options.workspaceTarget.value?.nodeId === nodeId &&
        options.workspaceTarget.value?.workspaceId === workspace.id
      )
        await options.refreshWorkspaceSessions(workspace.id);
      return result;
    } catch (error) {
      throw new Error(options.errorMessage(error));
    } finally {
      loading.value = false;
    }
  }

  return {
    loading: readonly(loading),
    updateWorkspaceBranch,
    updateWorkspaceMetadata,
    rememberWorkspace,
    closeWorkspaceTab,
    closeUnpinnedWorkspaceTabs,
    activateWorkspaceTab,
    activateMostRecentTab,
    openWorkspaceTab,
    cacheNodeWorkspaces,
    workspacesForNode,
    orderedWorkspaces,
    toggleNodeExpansion,
    refreshNodeWorkspaces,
    refreshingTree: readonly(refreshingTree),
    refreshWorkspaceTree,
    openWorkspaceFromTree,
    startWorkspaceDrag,
    reorderWorkspace,
    moveWorkspaceToGroup,
    moveWorkspaceGroup,
    renameWorkspace,
    cleanupWorkspaceSessions,
    removeWorkspace
  };
}

export interface WorkbenchTreeView {
  readonly startupStatus: 'loading' | 'failed' | 'ready';
  draggingWorkspace: { readonly nodeId: string; readonly workspaceId: string } | undefined;
  expandedNodeIds: string[];
  workspaceTreeRevealTarget: WorkspaceTarget | undefined;
  moveTreeWorkspace: (nodeId: string, workspaceId: string, direction: -1 | 1) => void;
  endWorkspaceDrag: () => void;
  orderedNodes: readonly NodeSummary[];
  moveNode: (nodeId: string, targetIndex: number) => void;
  refreshNodeWorkspaces: (nodeId: string) => Promise<void>;
  refreshingTree: boolean;
  refreshWorkspaceTree: () => Promise<void>;
  orderedWorkspaces: (nodeId: string) => readonly Workspace[];
  toggleNodeExpansion: (nodeId: string) => Promise<void>;
  addWorkspaceForNode: (nodeId: string) => Promise<void>;
  openWorkspaceFromTree: (nodeId: string, workspaceId: string) => Promise<void>;
  reorderWorkspace: (nodeId: string, target: Workspace, position?: 'before' | 'after') => void;
  moveWorkspaceToGroup: (nodeId: string, groupName: string | null) => void;
  moveWorkspaceGroup: (
    nodeId: string,
    workspace: Workspace,
    groupName: string | null
  ) => Promise<void>;
  renameWorkspace: (nodeId: string, workspace: Workspace) => Promise<void>;
  removeWorkspace: (nodeId: string, workspace: Workspace) => Promise<void>;
  startWorkspaceDrag: (event: DragEvent, nodeId: string, workspaceId: string) => void;
}
