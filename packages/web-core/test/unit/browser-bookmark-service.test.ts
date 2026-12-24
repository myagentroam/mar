import { expect, it } from 'vitest';
import { unboundAccountStorage } from '../../src/service/account-storage-service.js';
import {
  bookmarkAddress,
  createBrowserBookmarks
} from '../../src/service/browser-bookmark-service.js';

it('keeps complete web URLs but rejects blank, credentialed, preview and non-web pages', () => {
  const url = 'http://localhost:3000/preview?mode=full#result';
  expect(bookmarkAddress(url)).toBe(url);
  for (const value of [
    'about:blank',
    'https://user:pass@example.test/',
    'https://site.mar-workspace-preview.invalid/',
    'file:///test',
    'javascript:void(0)'
  ])
    expect(bookmarkAddress(value)).toBeUndefined();
});

it('restores only valid bookmarks and does not report a failed write as saved', () => {
  const url = 'https://example.test/';
  let data = JSON.stringify([
    { url: 'javascript:void(0)', title: 'Invalid' },
    { url, title: 'Example' }
  ]);
  let blocked = true;
  const storage = {
    ...unboundAccountStorage,
    getItem: () => data,
    setItem: (_key: string, value: string) => {
      if (blocked) throw new Error('Storage unavailable');
      data = value;
    }
  };
  const service = createBrowserBookmarks(storage);
  expect(service.items.value).toEqual([{ url, title: 'Example' }]);
  const second = 'https://other.test/';
  expect(service.save(second, '')).toBe(false);
  expect(service.items.value).toHaveLength(1);
  blocked = false;
  expect(service.save(second, '')).toBe(true);
  expect(service.save(second, '')).toBe(true);
  expect(createBrowserBookmarks(storage).items.value).toEqual([
    { url, title: 'Example' },
    { id: expect.any(String), url: second, title: 'other.test' }
  ]);
});

it('can bookmark again after malformed local data without overwriting unreadable storage', () => {
  let data = '{';
  let denied = false;
  const storage = {
    ...unboundAccountStorage,
    getItem: () => {
      if (denied) throw new Error('Denied');
      return data;
    },
    setItem: (_key: string, value: string) => {
      data = value;
    }
  };
  const service = createBrowserBookmarks(storage);
  expect(service.save('https://example.test/', 'Page')).toBe(true);
  denied = true;
  expect(service.save('https://other.test/', 'Other')).toBe(false);
  expect(JSON.parse(data)).toEqual([
    { id: expect.any(String), url: 'https://example.test/', title: 'Page' }
  ]);
});

it('does not delete a replacement before queued storage events reach the confirming window', () => {
  let data: string | null = null;
  const storage = {
    ...unboundAccountStorage,
    getItem: () => data,
    setItem: (_key: string, value: string) => {
      data = value;
    },
    removeItem: () => {
      data = null;
    }
  };
  const url = 'https://example.test/';
  const first = createBrowserBookmarks(storage);
  first.save(url, 'Example');
  const other = createBrowserBookmarks(storage);
  other.save(url);
  other.save(url, 'Example');
  first.save(url);
  expect(createBrowserBookmarks(storage).items.value.map((item) => item.url)).toEqual([url]);
  expect(first.items.value).toHaveLength(1);

  const second = 'https://other.test/';
  other.save(second, 'Other');
  other.save(url, 'Example');
  expect(other.items.value.map((item) => item.url)).toEqual([url, second]);
  // A fresh confirmation still works when another window adds an unrelated page.
  first.save(url);
  expect(createBrowserBookmarks(storage).items.value.map((item) => item.url)).toEqual([second]);
});
