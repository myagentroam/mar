import { isBrowserWorkspacePreview } from '@myagentroam/protocol';
import { shallowRef } from 'vue';
import { createUuid } from '../util/uuid.js';
import type { AccountStorage } from './account-storage-service.js';
import { browserAddress } from './browser-link-routing.js';

type Bookmark = { id?: string; url: string; title: string };
const key = 'browser.bookmarks.v1';

// Keep the same navigation boundary for live tabs and untrusted persisted data.
export function bookmarkAddress(url: string | undefined) {
  if (!url || !/^https?:\/\//iu.test(url) || isBrowserWorkspacePreview(url)) return;
  const address = browserAddress(url);
  return address && address.length <= 8192 ? address : undefined;
}

/** Bookmarks outlive the remote browser and belong to the local signed-in account. */
export function createBrowserBookmarks(storage: AccountStorage) {
  const items = shallowRef<Bookmark[]>([]);
  function read(): Bookmark[] {
    // A failed read must block writes; malformed JSON can be replaced on the next add.
    const raw = storage.getItem(key);
    if (!raw) return [];
    let stored: unknown;
    try {
      stored = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(stored)) return [];
    return stored.filter(
      (item) =>
        typeof item?.title === 'string' &&
        (item.id === undefined || typeof item.id === 'string') &&
        typeof item.url === 'string' &&
        bookmarkAddress(item.url) === item.url
    );
  }
  function refresh(event?: StorageEvent) {
    if (event?.key && event.key !== storage.physicalKey(key)) return;
    try {
      items.value = read();
    } catch {
      items.value = [];
    }
  }
  function save(url: string, title?: string) {
    try {
      // Merge with the latest list if another window changed it before this click.
      const next = read();
      const current = next.find((item) => item.url === url);
      if (title === undefined) {
        // Storage events may still be queued after a delete and re-add of the same URL.
        const confirmed = items.value.find((item) => item.url === url);
        if (
          !current ||
          !confirmed ||
          current.id !== confirmed.id ||
          current.title !== confirmed.title
        ) {
          items.value = next;
          return true;
        }
        next.splice(next.indexOf(current), 1);
      } else if (!current) {
        next.push({ id: createUuid(), url, title: title.trim() || new URL(url).host });
      } else {
        items.value = next;
        return true;
      }
      if (next.length) storage.setItem(key, JSON.stringify(next));
      else storage.removeItem(key);
      items.value = next;
      return true;
    } catch {
      return false;
    }
  }
  refresh();
  return { items, refresh, save };
}
