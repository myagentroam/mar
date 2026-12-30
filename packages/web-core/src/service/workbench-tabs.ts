import { computed, ref, watch, type Ref } from 'vue';
import type { WorkspaceTab } from '../model/workbench.js';
import type { WorkbenchView } from '../util/workbench-route.js';
import {
  chatTab,
  draftTab,
  type TabPlacement,
  type ConversationTab,
  type WorkbenchTab,
  type createWorkbenchTabCollection
} from './workbench-tab-collection.js';
import type { createConversationWorkspaceService } from './conversation-workspace-service.js';
import { conversationUnavailable } from './conversation-selection-service.js';
import { conversationTitle } from '../util/conversation-title.js';
import { translate } from './locale-preference-service.js';
export type { WorkbenchTab } from './workbench-tab-collection.js';

type ChatTarget = Pick<ConversationTab, 'id' | 'nodeId' | 'conversationId'>;

/** Routes mixed tab intents. The collection owns membership; domain services own live resources. */
export function createWorkbenchTabs(input: {
  view: Ref<WorkbenchView>;
  collection: ReturnType<typeof createWorkbenchTabCollection>;
  workspaceId: Readonly<Ref<string | undefined>>;
  chats: ReturnType<typeof createConversationWorkspaceService>;
  openWorkspace: (tab: WorkspaceTab, placement: TabPlacement) => Promise<void>;
  closeWorkspace: (tab: WorkspaceTab) => void;
  closeWorkspaces: (keepId: string | undefined) => void;
  activateMostRecentTab: () => Promise<void>;
  chatRevision: () => number;
  selectChat: (nodeId: string, id: string, placement: TabPlacement) => Promise<void>;
  clearChat: () => void;
  show: (view: 'conversations' | 'nodes') => void;
}) {
  const { chats, view, collection } = input;
  const directory = ref<'nodes' | 'conversations'>('nodes');
  const draft = ref(false);
  const selected = computed(() => {
    const node = chats.selectedNodeId.value,
      id = chats.selectedConversationId.value;
    return node && id ? chatTab(node, id) : undefined;
  });
  const activeId = computed(() =>
    view.value === 'conversations'
      ? draft.value
        ? draftTab.id
        : selected.value?.id
      : input.workspaceId.value
  );
  const tabs = computed(() =>
    collection.all.value.map((tab) => {
      if ('workspaceId' in tab) return tab;
      const item = chats.findConversation(tab.nodeId, tab.conversationId);
      const label = !tab.conversationId
        ? translate('conversations.create')
        : item
          ? conversationTitle(item)
          : tab.label || translate('conversations.temporaryTitle');
      return { ...tab, label };
    })
  );
  // Keep persisted titles current without promoting background edits in the LRU.
  watch(tabs, (display) => {
    display.forEach((tab, index) => {
      if (
        'conversationId' in tab &&
        tab.conversationId &&
        collection.all.value[index]?.label !== tab.label &&
        chats.findConversation(tab.nodeId, tab.conversationId)
      )
        collection.update(tab);
    });
  });
  // The draft owns no Conversation identity until its first send is acknowledged.
  function startDraft(placement: TabPlacement = 'preserve') {
    draft.value = true;
    collection.open(draftTab, placement);
  }
  function newChat(placement: TabPlacement = 'front') {
    // Reopening a draft must not detach the Watch already bound for its first upload.
    if (!draft.value) input.clearChat();
    startDraft(placement);
    input.show('conversations');
  }
  function conversationTab(nodeId: string, id: string) {
    const item = chats.findConversation(nodeId, id);
    const target = chatTab(nodeId, id);
    const existing = collection.all.value.find((t) => t.id === target.id);
    return { ...target, label: item ? conversationTitle(item) : (existing?.label ?? '') };
  }
  function rememberChat(nodeId: string, id: string, placement?: TabPlacement) {
    draft.value = false;
    collection.open(conversationTab(nodeId, id), placement);
  }
  // A send can finish after navigation. Only closing the originating tab revokes promotion.
  let draftGeneration = 0;
  function capturePromotion(nodeId: string, id: string) {
    const generation = draftGeneration;
    return () => {
      if (generation !== draftGeneration) return;
      const tab = collection.promoteDraft(conversationTab(nodeId, id));
      if (!tab || !draft.value) return;
      draft.value = false;
      if (selected.value?.id !== tab.id && view.value === 'conversations')
        void activate(tab, 'preserve');
    };
  }
  async function activate(tab: WorkspaceTab | ChatTarget, placement: TabPlacement = 'front') {
    if ('workspaceId' in tab) {
      const opening = input.openWorkspace(tab, placement);
      if (view.value === 'conversations') input.show('nodes');
      await opening;
      return;
    }
    if (!tab.conversationId) {
      newChat(placement);
      return;
    }
    if (!draft.value && selected.value?.id === tab.id) {
      collection.touch(tab.id, placement);
      input.show('conversations');
      return;
    }
    input.show('conversations');
    const opening = input.selectChat(tab.nodeId, tab.conversationId, placement);
    const revision = input.chatRevision();
    try {
      await opening;
    } catch (error) {
      // Transient Watch errors stay on the selected page for retry. Never navigate on a stale failure.
      if (
        !conversationUnavailable(error) ||
        revision !== input.chatRevision() ||
        selected.value?.id !== tab.id
      )
        return;
      const active = activeId.value === tab.id;
      forget(tab.nodeId, tab.conversationId);
      release(tab);
      if (active) void input.activateMostRecentTab();
    }
  }
  function release(tab: ChatTarget) {
    if (!tab.conversationId) {
      draftGeneration += 1;
      if (draft.value) {
        draft.value = false;
        input.clearChat();
      }
      return;
    }
    if (selected.value?.id === tab.id && !draft.value) input.clearChat();
    chats.releaseWindow(tab.nodeId, tab.conversationId);
  }
  function close(tab: WorkbenchTab) {
    const current = collection.all.value.find((t) => t.id === tab.id);
    if (!current || current.pinned) return;
    if ('workspaceId' in current) {
      input.closeWorkspace(current);
      return;
    }
    const active = current.id === activeId.value;
    collection.remove(current);
    release(current);
    if (active) void input.activateMostRecentTab();
  }
  function closeAll() {
    const active = activeId.value;
    // The selected Workspace may be in the background behind a chat or draft.
    collection.removeWhere((t) => 'conversationId' in t && !t.pinned && t.id !== active);
    input.closeWorkspaces(active);
  }
  function forget(nodeId: string, id: string) {
    const key = chatTab(nodeId, id).id;
    const tab = collection.all.value.find((t) => t.id === key);
    if (tab) collection.remove(tab);
  }
  return {
    tabs,
    activeId,
    directory,
    draft,
    startDraft,
    newChat,
    capturePromotion,
    rememberChat,
    activate,
    close,
    closeAll,
    forget,
    release,
    move: collection.move,
    pin: collection.setPinned
  };
}
export type WorkbenchStrip = import('vue').ShallowUnwrapRef<ReturnType<typeof createWorkbenchTabs>>;
