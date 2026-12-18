import { computed, ref, shallowRef, watch } from 'vue';
import type { ConversationFileProjection } from '@myagentroam/protocol';
import { isHtmlFile } from '../../util/file-preview.js';

import type { HtmlPresentation } from '../workspace/html-preview-document.js';

/** The Aside owns just one slot. Document history belongs to the mounted preview. */
export function useConversationHtmlPreview(options: {
  conversation: () => string | undefined;
  selection: () => string;
  reveal: () => void;
}) {
  const browser = shallowRef<{ activateEntry(): void }>();
  const target = shallowRef<ConversationFileProjection>();
  const active = ref(false);
  const key = computed(() =>
    JSON.stringify([target.value?.id, target.value?.updatedAt, target.value?.size])
  );
  const label = shallowRef<HtmlPresentation>({ label: '', loading: false });
  function close() {
    target.value = undefined;
    active.value = false;
  }
  watch([options.selection, options.conversation], close, { flush: 'sync' });
  function open(file: ConversationFileProjection) {
    if (!isHtmlFile(file.relativePath) || file.conversationId !== options.conversation())
      return false;
    const before = key.value;
    target.value = file;
    if (before !== key.value) label.value = { label: file.displayName, loading: true };
    else browser.value?.activateEntry();
    active.value = true;
    options.reveal();
    return true;
  }
  return {
    browser,
    active,
    key,
    target,
    label,
    open,
    close,
    present: (value: HtmlPresentation) => {
      label.value = value;
    }
  };
}
