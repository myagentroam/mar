import {
  createWorkbenchTabCollection,
  type TabPlacement,
  type WorkbenchTab,
  type ConversationTab
} from './workbench-tab-collection.js';
import { computed } from 'vue';
import type { NodeSummary, Workspace, WorkspaceTab, WorkspaceTarget } from '../model/workbench.js';

export interface WorkspaceTabControllerOptions {
  readonly maxTabs: number;
  readonly tabId: (nodeId: string, workspaceId: string) => string;
  readonly workspaceLabel: (workspace: Workspace) => string;
  readonly nodeLabel: (node: NodeSummary) => string;
  readonly onEvict: (tab: WorkspaceTab) => void;
  readonly onChatEvict?: (tab: ConversationTab) => void;
  readonly onChange: () => void;
}

/** Workspace-only projection: session metadata must never be attached to conversation tabs. */
export function createWorkspaceTabService(options: WorkspaceTabControllerOptions) {
  const pendingRestores = new Set<string>();
  const collection = createWorkbenchTabCollection({
    ...options,
    onEvict(tab) {
      pendingRestores.delete(tab.id);
      if ('workspaceId' in tab) options.onEvict(tab);
      else options.onChatEvict?.(tab);
    }
  });
  const tabs = computed(() =>
    collection.all.value.filter((tab): tab is WorkspaceTab => 'workspaceId' in tab)
  );
  function restore(stored: readonly WorkbenchTab[]) {
    collection.restore(stored);
    pendingRestores.clear();
    for (const tab of tabs.value) pendingRestores.add(tab.id);
  }
  function remember(
    nodeId: string,
    node: NodeSummary | undefined,
    workspace: Workspace,
    placement?: TabPlacement
  ) {
    collection.open(
      {
        id: options.tabId(nodeId, workspace.id),
        nodeId,
        workspaceId: workspace.id,
        label: options.workspaceLabel(workspace),
        ...(node ? { nodeLabel: options.nodeLabel(node) } : {})
      },
      placement
    );
  }
  function rememberTarget(
    target: WorkspaceTarget,
    node: NodeSummary | undefined,
    placement?: TabPlacement
  ) {
    const id = options.tabId(target.nodeId, target.workspaceId);
    if (tabs.value.some((t) => t.id === id)) return collection.touch(id, placement);
    collection.open({
      id,
      nodeId: target.nodeId,
      workspaceId: target.workspaceId,
      label: target.workspaceId,
      ...(node ? { nodeLabel: options.nodeLabel(node) } : {})
    });
  }
  function remove(tab: WorkspaceTab) {
    pendingRestores.delete(tab.id);
    collection.remove(tab);
  }
  function removeWhere(predicate: (tab: WorkspaceTab) => boolean) {
    collection.removeWhere((tab) => 'workspaceId' in tab && predicate(tab));
  }
  function updateLabel(nodeId: string, workspaceId: string, label: string) {
    const tab = tabs.value.find((t) => t.id === options.tabId(nodeId, workspaceId));
    if (tab && tab.label !== label) collection.update({ ...tab, label });
  }
  function rememberSession(nodeId: string, workspaceId: string, sessionId?: string) {
    const tab = tabs.value.find((t) => t.id === options.tabId(nodeId, workspaceId));
    if (!tab || tab.selectedSessionId === sessionId) return;
    const next = { ...tab };
    delete next.selectedSessionId;
    collection.update(sessionId === undefined ? next : { ...next, selectedSessionId: sessionId });
  }
  function takeRestoredSelection(nodeId: string, workspaceId: string): WorkspaceTab | undefined {
    const id = options.tabId(nodeId, workspaceId);
    const tab = tabs.value.find((tab) => tab.id === id);
    if (pendingRestores.delete(id) || tab?.selectedSessionId !== undefined) return tab;
    return undefined;
  }

  return {
    tabs,
    collection,
    restore,
    remember,
    rememberTarget,
    rememberSession,
    takeRestoredSelection,
    remove,
    removeWhere,
    updateLabel
  };
}
