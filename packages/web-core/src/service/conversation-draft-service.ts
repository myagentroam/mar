import { computed, shallowReactive } from 'vue';
import type { AccountStorage } from './account-storage-service.js';

const prefix = 'mar.conversations.prompt.v2.';
const newChatKey = prefix + 'new';
const chatKey = (nodeId: string, id: string) => prefix + JSON.stringify([nodeId, id]);

/** Owns text beyond tab eviction. Attachments, quotes and Watch state have separate lifetimes. */
export function createConversationDraftService() {
  const drafts = shallowReactive(new Map<string, { text: string }>());
  let storage: AccountStorage | undefined;

  function restore(key: string) {
    if (drafts.has(key)) return;
    try {
      const text = storage?.getItem(key);
      if (text) drafts.set(key, { text });
    } catch {
      // Editing still works in memory when browser storage is unavailable.
    }
  }

  function removeStored(key: string) {
    try {
      storage?.removeItem(key);
    } catch {
      // Storage failures must not block other drafts or account teardown.
    }
  }

  function write(key: string, text: string) {
    if (!text) {
      drafts.delete(key);
      removeStored(key);
      return;
    }
    drafts.set(key, { text });
    try {
      storage?.setItem(key, text);
    } catch {
      // Do not restore an older version after a quota failure.
      removeStored(key);
    }
  }

  function handle(key: string) {
    const text = computed({
      get: () => drafts.get(key)?.text ?? '',
      set: (value: string) => write(key, value)
    });
    function captureSubmission() {
      // Object identity distinguishes later edits even when the text is identical.
      const submitted = drafts.get(key);
      return () => {
        if (submitted && drafts.get(key) === submitted) write(key, '');
      };
    }
    return { text, captureSubmission };
  }

  function bindStorage(session: AccountStorage) {
    drafts.clear();
    storage = session;
    restore(newChatKey);
  }

  function clear() {
    // Snapshot before removal: storage order can change after each deletion.
    const keys = new Set(drafts.keys());
    try {
      for (const key of storage?.logicalKeys() ?? []) {
        if (key.startsWith(prefix)) keys.add(key);
      }
    } catch {
      // Still clear known drafts when storage cannot be enumerated.
    }
    for (const key of keys) removeStored(key);
    storage = undefined;
    drafts.clear();
  }

  return {
    bindStorage,
    clear,
    newChat: handle(newChatKey),
    forConversation(nodeId: string, id: string) {
      const key = chatKey(nodeId, id);
      restore(key);
      return handle(key);
    },
    remove: (nodeId: string, id: string) => write(chatKey(nodeId, id), '')
  };
}
