import { shallowRef } from 'vue';
import type { WorkspaceTab } from '../model/workbench.js';

export interface ConversationTab {
  readonly id: string;
  readonly nodeId: string;
  readonly conversationId: string;
  readonly label: string;
  readonly lastActiveAt: number;
  readonly pinned?: boolean;
}
export type TabPlacement = 'front' | 'preserve';
export type WorkbenchTab = WorkspaceTab | ConversationTab;
export const draftTab = { id: 'chat', nodeId: '', conversationId: '', label: '' } as const;
export function chatTab(nodeId: string, conversationId: string, label = '') {
  return { id: 'chat/' + nodeId + '/' + conversationId, nodeId, conversationId, label };
}
export function restoreTabs(stored: readonly WorkbenchTab[], limit: number) {
  const unique = [...new Map(stored.map((tab) => [tab.id, tab])).values()];
  return [
    ...unique.filter((tab) => tab.pinned),
    ...unique.filter((tab) => !tab.pinned).slice(0, limit)
  ];
}
/** Single ordering and recency owner. Resource cleanup belongs to the removed tab's domain. */
export function createWorkbenchTabCollection(options: {
  maxTabs: number;
  onChange: () => void;
  onEvict: (tab: WorkbenchTab) => void;
}) {
  const all = shallowRef<readonly WorkbenchTab[]>([]);
  let clock = 0;
  function restore(stored: readonly WorkbenchTab[]) {
    all.value = restoreTabs(stored, options.maxTabs);
    clock = all.value.reduce((n, t) => Math.max(n, t.lastActiveAt), 0);
  }
  function publish(next: WorkbenchTab[], retain?: string) {
    const ordinary = next.filter((t) => !t.pinned);
    let victim: WorkbenchTab | undefined;
    if (ordinary.length > options.maxTabs) {
      victim = ordinary
        .filter((t) => t.id !== retain)
        .reduce((a, b) => (a.lastActiveAt <= b.lastActiveAt ? a : b));
      next.splice(next.indexOf(victim), 1);
    }
    all.value = next;
    if (victim) options.onEvict(victim);
    options.onChange();
  }
  function open(
    item: Omit<WorkspaceTab, 'lastActiveAt'> | Omit<ConversationTab, 'lastActiveAt'>,
    placement: TabPlacement = 'front'
  ) {
    const existing = all.value.find((t) => t.id === item.id);
    clock = Math.max(Date.now(), clock + 1);
    const tab = { ...existing, ...item, lastActiveAt: clock };
    const index =
      existing && (existing.pinned || placement === 'preserve')
        ? all.value.indexOf(existing)
        : all.value.filter((t) => t.pinned).length;
    place(tab, index, !!tab.pinned);
  }
  // An acknowledgement changes identity, not recency or the user's selection.
  function promoteDraft(item: Omit<ConversationTab, 'lastActiveAt'>) {
    const next = [...all.value];
    const index = next.findIndex((tab) => tab.id === draftTab.id);
    if (index < 0) return;
    const existing = next.find((tab) => tab.id === item.id);
    const promoted = existing ?? { ...item, lastActiveAt: next[index]!.lastActiveAt };
    if (existing) next.splice(index, 1);
    else next[index] = promoted;
    publish(next);
    return promoted;
  }
  function touch(id: string, placement?: TabPlacement) {
    const tab = all.value.find((t) => t.id === id);
    if (tab) open(tab, placement);
  }
  function update(tab: WorkbenchTab) {
    const i = all.value.findIndex((t) => t.id === tab.id);
    if (i < 0) return;
    const next = [...all.value];
    next[i] = tab;
    publish(next);
  }
  function remove(tab: WorkbenchTab) {
    publish(all.value.filter((t) => t.id !== tab.id));
  }
  function removeWhere(predicate: (tab: WorkbenchTab) => boolean) {
    const removed = all.value.filter(predicate);
    if (!removed.length) return;
    const ids = new Set(removed.map((t) => t.id));
    publish(all.value.filter((t) => !ids.has(t.id)));
    removed.forEach(options.onEvict);
  }
  function place(tab: WorkbenchTab, index: number, pinned: boolean) {
    if (tab.id === draftTab.id && pinned) return;
    const next = all.value.filter((t) => t.id !== tab.id);
    next.splice(index, 0, !!tab.pinned === pinned ? tab : { ...tab, pinned });
    publish(next, tab.id);
  }
  function setPinned(id: string, pinned: boolean) {
    const tab = all.value.find((t) => t.id === id);
    if (!tab || !!tab.pinned === pinned) return;
    place(tab, all.value.filter((t) => t !== tab && t.pinned).length, pinned);
  }
  function move(id: string, index: number) {
    const tab = all.value.find((t) => t.id === id);
    if (!tab) return;
    const count = all.value.filter((t) => t.pinned).length;
    const target = Math.max(id === draftTab.id ? count : 0, Math.min(index, all.value.length - 1));
    if (all.value[target] !== tab) place(tab, target, target < count);
  }
  function mostRecent(excluded: ReadonlySet<string> = new Set()) {
    return all.value.reduce<WorkbenchTab | undefined>(
      (best, t) =>
        !excluded.has(t.id) && (!best || t.lastActiveAt > best.lastActiveAt) ? t : best,
      undefined
    );
  }
  return {
    all,
    restore,
    open,
    promoteDraft,
    touch,
    update,
    remove,
    removeWhere,
    move,
    setPinned,
    mostRecent
  };
}
