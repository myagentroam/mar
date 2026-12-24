import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { useConversationAside } from '../../src/view/conversation/conversation-aside.js';

function fixture() {
  const selection = ref('node-a/chat');
  const conversation = ref<string | undefined>('chat');
  const reveal = vi.fn();
  const aside = useConversationAside({
    selection: () => selection.value,
    conversation: () => conversation.value,
    browserId: () => conversation.value && 'browser',
    reveal
  });
  const file = {
    id: 'file',
    conversationId: 'chat',
    category: 'FILE' as const,
    relativePath: 'index.html',
    displayName: 'index.html',
    mimeType: 'text/html',
    size: 1,
    createdAt: 1,
    updatedAt: 1
  };
  return { aside, selection, conversation, reveal, file };
}

describe('Chat Aside tabs', () => {
  it('isolates identical file and conversation IDs by node and forgets evicted tabs', () => {
    const { aside, selection, conversation, file, reveal } = fixture();
    aside.select('node-browser');
    aside.html.open(file);
    aside.html.setTitle('Report');
    const key = aside.html.entry.value?.key;
    aside.collapsed.value = true;
    selection.value = 'node-b/chat';
    expect(aside.active.value).toBe('files');
    expect(aside.browserOpen.value).toBe(false);
    expect(aside.html.entry.value).toBeUndefined();
    expect(aside.collapsed.value).toBe(false);
    aside.html.open(file);
    expect(aside.html.entry.value?.key).not.toBe(key);
    aside.select('files');
    conversation.value = undefined;
    selection.value = 'node-a/chat';
    expect(aside.html.entry.value).toBeUndefined();
    conversation.value = 'chat';
    expect(aside.active.value).toBe('html');
    expect(aside.html.entry.value?.title).toBe('Report');
    expect(aside.browserOpen.value).toBe(true);
    expect(aside.collapsed.value).toBe(true);
    expect(reveal).toHaveBeenCalledTimes(2);
    aside.retain(new Set(['node-b/chat']));
    expect(aside.active.value).toBe('files');
    expect(aside.browserOpen.value).toBe(false);
    expect(aside.collapsed.value).toBe(false);
    expect(aside.html.entry.value).toBeUndefined();
    selection.value = 'node-b/chat';
    expect(aside.active.value).toBe('files');
    expect(aside.html.entry.value?.file).toEqual(file);
  });

  it('keeps the selected tool when closing a background tab or losing browser capability', () => {
    const { aside, selection, file } = fixture();
    aside.html.open(file);
    aside.select('node-browser');
    aside.close('html');
    expect(aside.active.value).toBe('node-browser');
    aside.html.open(file);
    aside.reconcileBrowser(selection.value, undefined);
    expect(aside.browserOpen.value).toBe(false);
    expect(aside.active.value).toBe('html');
    aside.close('html');
    aside.select('html');
    expect(aside.active.value).toBe('files');
    expect(aside.html.open({ ...file, conversationId: 'other' })).toBe(false);
    expect(aside.html.entry.value).toBeUndefined();
  });
});
