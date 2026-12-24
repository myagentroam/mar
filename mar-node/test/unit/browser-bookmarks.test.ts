import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conversationBrowserKey } from '@myagentroam/protocol';
import { NodeDatabase } from '../../src/database.js';
import { BrowserBookmarks } from '../../src/browser/browser-bookmarks.js';

it('uses the remote browser scope across attachments, process restarts and stale deletes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-bookmarks-'));
  const path = join(dir, 'node.db');
  let db = new NodeDatabase(path, 'node');
  try {
    const scope = { userId: 1, workspaceId: 'workspace' };
    const list = (owner = scope) => new BrowserBookmarks(db.raw, owner);
    const a = list();
    const left = vi.fn(),
      right = vi.fn();
    const off = a.observe(left);
    a.observe(right);
    const url = 'https://example.test/#one';
    a.add(url, 'Page');
    a.add(url, 'Page');
    expect(left.mock.lastCall).toEqual(right.mock.lastCall);
    expect(right.mock.lastCall![0]).toHaveLength(1);
    const id = right.mock.lastCall![0][0].id;
    off();
    const chat = { ...scope, workspaceId: conversationBrowserKey('chat', 'template') };
    for (const isolated of [{ ...scope, userId: 2 }, { ...scope, workspaceId: 'other' }, chat])
      expect(list(isolated).list()).toEqual([]);
    list(chat).add(url, 'Chat');
    list(chat).remove(id);
    db.close();
    db = new NodeDatabase(path, 'node');
    expect(list(chat).list()[0]?.title).toBe('Chat');
    expect(
      list({ ...scope, workspaceId: conversationBrowserKey('other', 'template') }).list()
    ).toEqual([]);
    const reopened = list();
    expect(reopened.list()).toEqual([{ id, title: 'Page', url }]);
    reopened.remove(id);
    reopened.add(url, 'New');
    reopened.remove(id);
    expect(reopened.list()[0]?.title).toBe('New');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps the last deliverable list intact at capacity and clears it on workspace removal', () => {
  const db = new NodeDatabase(':memory:', 'node');
  try {
    const workspace = db.saveWorkspace({ path: '/bookmarks', kind: 'DIRECTORY', gitSummary: null });
    const store = new BrowserBookmarks(db.raw, { userId: 1, workspaceId: workspace.id });
    const base = 'https://example.test/' + 'x'.repeat(8100);
    for (const suffix of ['a', 'b', 'c']) store.add(base + suffix, suffix);
    expect(() => store.add(base + 'd', 'd')).toThrow('BROWSER_BOOKMARK_LIMIT');
    expect(store.list()).toHaveLength(3);
    db.removeWorkspace(workspace.id);
    expect(store.list()).toEqual([]);
  } finally {
    db.close();
  }
});

it('publishes the same title as SQLite when the tab title limit splits a surrogate pair', () => {
  const db = new NodeDatabase(':memory:', 'node');
  try {
    const store = new BrowserBookmarks(db.raw, { userId: 1, workspaceId: 'scope' });
    const send = vi.fn();
    store.observe(send);
    const prefix = '🙂' + 'x'.repeat(253);
    store.add('https://example.test/', (prefix + '🙂').slice(0, 256));
    expect(send.mock.lastCall![0]).toEqual(store.list());
    expect(store.list()[0]?.title).toBe(prefix);
  } finally {
    db.close();
  }
});

it('keeps deletion and subscribers consistent if reading the list fails, then allows retry', () => {
  const db = new NodeDatabase(':memory:', 'node');
  try {
    const store = new BrowserBookmarks(db.raw, { userId: 1, workspaceId: 'scope' });
    store.add('https://example.test/', 'Page');
    store.add('https://example.test/another', 'Another');
    const [first, second] = store.list();
    const send = vi.fn();
    store.observe(send);
    vi.spyOn(store, 'list').mockImplementationOnce(() => {
      throw new Error('Read failed');
    });
    expect(() => store.remove(first!.id)).toThrow('Read failed');
    expect(store.list()).toEqual([first, second]);
    expect(send).toHaveBeenCalledOnce();
    store.remove(first!.id);
    expect(store.list()).toEqual([second]);
    expect(send).toHaveBeenLastCalledWith([second]);
  } finally {
    db.close();
  }
});
