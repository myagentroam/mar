import { computed, reactive, shallowRef } from 'vue';
import type { ConversationFileProjection } from '@myagentroam/protocol';
import { isHtmlFile } from '../../util/file-preview.js';
import type { HtmlPresentation } from '../workspace/html-preview-document.js';

interface ChatAside {
  active: 'files' | 'node-browser' | 'html';
  collapsed: boolean;
  browserId?: string;
  html?: { key: string; file: ConversationFileProjection; title: string };
}

/** Keep only tab metadata per open chat. Mounted tools own live attachments and Watch grants. */
export function useConversationAside(options: {
  selection: () => string;
  conversation: () => string | undefined;
  browserId: () => string | undefined;
  reveal: () => void;
}) {
  const tabs = reactive(new Map<string, ChatAside>());
  const current = computed(() => tabs.get(options.selection()));
  function ensure(): ChatAside {
    if (current.value) return current.value;
    const state = reactive<ChatAside>({ active: 'files', collapsed: false });
    tabs.set(options.selection(), state);
    return state;
  }
  const collapsed = computed({
    get: () => current.value?.collapsed ?? false,
    set: (value: boolean) => {
      ensure().collapsed = value;
    }
  });
  const browserOpen = computed(
    () => !!current.value?.browserId && current.value.browserId === options.browserId()
  );
  const html = computed(() => {
    const entry = current.value?.html;
    return entry?.file.conversationId === options.conversation() ? entry : undefined;
  });
  const active = computed(() => {
    const tool = current.value?.active;
    if (tool === 'node-browser' && browserOpen.value) return tool;
    if (tool === 'html' && html.value) return tool;
    return 'files';
  });
  function select(tool: string) {
    if (tool === 'node-browser') {
      const id = options.browserId();
      if (!id) return;
      ensure().browserId = id;
    } else if (tool !== 'files' && !(tool === 'html' && html.value)) return;
    ensure().active = tool;
  }
  function close(tool: 'html' | 'node-browser', key = options.selection()) {
    const state = tabs.get(key);
    if (!state) return;
    if (tool === 'html') delete state.html;
    else delete state.browserId;
    if (state.active === tool) state.active = 'files';
  }
  const browser = shallowRef<{
    activateEntry(): void;
    readonly presentation: HtmlPresentation | undefined;
  }>();
  function open(file: ConversationFileProjection) {
    if (!isHtmlFile(file.relativePath) || file.conversationId !== options.conversation())
      return false;
    const key = JSON.stringify([options.selection(), file.id, file.updatedAt, file.size]);
    if (html.value?.key === key) {
      html.value.file = file;
      browser.value?.activateEntry();
    } else {
      ensure().html = { key, file, title: file.displayName };
    }
    select('html');
    options.reveal();
    return true;
  }
  return {
    active,
    collapsed,
    browserOpen,
    select,
    close,
    reconcileBrowser(key: string, id: string | undefined) {
      if (tabs.get(key)?.browserId !== id) close('node-browser', key);
    },
    retain(keys: ReadonlySet<string>) {
      for (const key of tabs.keys()) if (!keys.has(key)) tabs.delete(key);
    },
    html: {
      browser,
      entry: html,
      open,
      setTitle(title: string) {
        if (html.value) html.value.title = title;
      }
    }
  };
}
