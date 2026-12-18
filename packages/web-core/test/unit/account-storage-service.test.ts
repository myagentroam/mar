import { createConversationDraftService } from '../../src/service/conversation-draft-service.js';
import { describe, expect, it } from 'vitest';
import { createAccountStorage } from '../../src/service/account-storage-service.js';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, String(value));
  }
}

describe('account-scoped browser storage', () => {
  it('restores only this account’s chat text and forgets it on logout', () => {
    const tab = new MemoryStorage();
    const alice = createAccountStorage(tab, 17);
    const bob = createAccountStorage(tab, 29);
    const draft = createConversationDraftService();
    draft.bindStorage(alice);
    draft.newChat.text.value = 'unsent';
    const restored = createConversationDraftService();
    restored.bindStorage(bob);
    expect(restored.newChat.text.value).toBe('');
    restored.bindStorage(alice);
    expect(restored.newChat.text.value).toBe('unsent');
    const accepted = restored.newChat.captureSubmission();
    restored.clear();
    restored.bindStorage(bob);
    restored.newChat.text.value = 'unsent';
    accepted();
    expect(restored.newChat.text.value).toBe('unsent');
    restored.bindStorage(alice);
    expect(restored.newChat.text.value).toBe('');
  });

  it('restores drafts by node and chat and clears unopened drafts on deletion or logout', () => {
    const tab = new MemoryStorage();
    const drafts = createConversationDraftService();
    const account = createAccountStorage(tab, 17);
    drafts.bindStorage(account);
    drafts.forConversation('a', '1').text.value = 'first';
    drafts.forConversation('b', '1').text.value = 'second';
    const restored = createConversationDraftService();
    restored.bindStorage(account);
    restored.remove('a', '1');
    drafts.bindStorage(account);
    expect(drafts.forConversation('a', '1').text.value).toBe('');
    expect(drafts.forConversation('b', '1').text.value).toBe('second');
    restored.clear();
    expect(tab.length).toBe(0);
  });

  it('clears all chat drafts on logout even when removing a key reorders storage', () => {
    const tab = new MemoryStorage();
    const alice = createAccountStorage(tab, 17);
    const bob = createAccountStorage(tab, 29);
    const drafts = createConversationDraftService();
    drafts.bindStorage(alice);
    drafts.newChat.text.value = 'new';
    alice.setItem('layout', 'keep');
    bob.setItem('layout', 'other');
    drafts.forConversation('node', 'chat').text.value = 'existing';
    alice.setItem('theme', 'light');
    bob.setItem('theme', 'dark');
    const key = tab.key.bind(tab);
    tab.key = (index) => key(tab.length % 2 ? tab.length - 1 - index : index);
    drafts.clear();
    drafts.bindStorage(alice);
    expect(drafts.newChat.text.value).toBe('');
    expect(drafts.forConversation('node', 'chat').text.value).toBe('');
    expect(alice.getItem('layout')).toBe('keep');
    expect(bob.getItem('layout')).toBe('other');
    expect(alice.getItem('theme')).toBe('light');
    expect(bob.getItem('theme')).toBe('dark');
  });

  it('keeps chat text in memory without restoring stale text after a failed write', () => {
    const tab = new MemoryStorage();
    const draft = createConversationDraftService();
    draft.bindStorage(createAccountStorage(tab, 17));
    draft.newChat.text.value = 'before';
    tab.setItem = () => {
      throw new Error('quota');
    };
    draft.newChat.text.value = 'after';
    expect(draft.newChat.text.value).toBe('after');
    expect(tab.length).toBe(0);
  });

  it('keeps each handle bound to its user and exposes only logical keys', () => {
    const browserStorage = new MemoryStorage();
    const alice = createAccountStorage(browserStorage, 17);
    const bob = createAccountStorage(browserStorage, 29);

    alice.setItem('composer', 'alice-draft');
    alice.setItem('selection', 'alice-workspace');
    bob.setItem('composer', 'bob-draft');

    expect(alice.physicalKey('composer')).toBe('mar.account.v1.17.composer');
    expect(bob.physicalKey('composer')).toBe('mar.account.v1.29.composer');
    expect(alice.getItem('composer')).toBe('alice-draft');
    expect(bob.getItem('composer')).toBe('bob-draft');
    expect(alice.length).toBe(2);
    expect([alice.key(0), alice.key(1), alice.key(2)]).toEqual(['composer', 'selection', null]);
  });

  it('clears only the selected user prefix and preserves unrelated storage', () => {
    const browserStorage = new MemoryStorage();
    const alice = createAccountStorage(browserStorage, 17);
    const bob = createAccountStorage(browserStorage, 29);
    browserStorage.setItem('unrelated.preference', 'keep');
    alice.setItem('composer', 'alice-draft');
    bob.setItem('composer', 'bob-draft');

    alice.clear();

    expect(alice.length).toBe(0);
    expect(bob.getItem('composer')).toBe('bob-draft');
    expect(browserStorage.getItem('unrelated.preference')).toBe('keep');
  });
});
