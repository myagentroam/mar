import { ref, watch } from 'vue';

const key = 'mar.conversations.prompt.v1';
type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** One text draft per signed-in tab. Attachments and quotes belong to their original target. */
export function createConversationDraftService() {
  const text = ref('');
  let storage: DraftStorage | undefined;
  let revision = 0;

  watch(
    text,
    (value) => {
      revision++;
      try {
        if (value === '') storage?.removeItem(key);
        else storage?.setItem(key, value);
      } catch {
        // Keep editing in memory, but don't restore an older draft after a quota failure.
        try {
          storage?.removeItem(key);
        } catch {
          // Browser storage is unavailable.
        }
      }
    },
    { flush: 'sync' }
  );

  function bindStorage(session: DraftStorage): void {
    storage = undefined;
    revision++;
    try {
      text.value = session.getItem(key) ?? '';
    } catch {
      text.value = '';
    }
    storage = session;
  }

  function clear(): void {
    text.value = '';
    storage = undefined;
    revision++;
  }

  // A response may arrive after switching chats, editing back to identical text, or signing out.
  function captureSubmission() {
    const submitted = revision;
    return () => {
      if (revision === submitted) text.value = '';
    };
  }

  return { text, bindStorage, clear, captureSubmission };
}
