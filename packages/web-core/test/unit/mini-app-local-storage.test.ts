import { describe, expect, test } from 'vitest';
import {
  createMiniAppLocalStorage,
  type MiniAppLocalScope
} from '../../src/service/mini-apps/mini-app-local-storage.js';

const personal: MiniAppLocalScope = { userId: 'u', appId: 'a', source: 'published' };
const key = 'draft/notes';
function fixture() {
  const data = new Map<string, string>();
  let full = false;
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem(k: string, v: string) {
      if (full) throw Error('quota');
      data.set(k, v);
    },
    removeItem(k: string) {
      if (full) throw Error('quota');
      data.delete(k);
    }
  };
  const host = createMiniAppLocalStorage({
    preferences: () => storage,
    drafts: () => storage,
    maxDraftKeys: 2,
    maxValueBytes: 80
  });
  return {
    host,
    full: (value: boolean) => {
      full = value;
    }
  };
}

describe('Mini App local storage', () => {
  test('separates identities, links, previews and apps without partitioning preferences by preview snapshot', () => {
    const { host } = fixture();
    const page = host.open(personal);
    page.set(key, null);
    page.close();
    expect(host.open(personal).get(key)).toEqual({ value: null });
    for (const scope of [
      { ...personal, userId: 'other' },
      { ...personal, appId: 'other' },
      { ...personal, source: 'share', shareId: 'a' },
      { ...personal, source: 'preview', snapshotId: 's' }
    ] as const) {
      const app = host.open(scope);
      expect(app.get(key)).toBeNull();
      app.close();
    }
    const preview = host.open({ ...personal, source: 'preview', snapshotId: 's' });
    preview.set(key, 1);
    preview.set('selected', 'x');
    preview.close();
    const other = host.open({ ...personal, source: 'preview', snapshotId: 't' });
    expect(other.get('selected')).toEqual({ value: 'x' });
    expect(other.get(key)).toBeNull();
    other.close();
    const link = host.open({ ...personal, source: 'share', shareId: 'one' });
    link.set(key, 1);
    link.close();
    expect(host.open({ ...personal, source: 'share', shareId: 'two' }).get(key)).toBeNull();
  });
  test('retains only the last failed edit, prevents stale handles and masks failed deletion until retry', () => {
    const { host, full } = fixture();
    let page = host.open(personal);
    page.set(key, 'A');
    full(true);
    for (const v of ['B', 'C']) expect(() => page.set(key, v)).toThrow('LOCAL_WRITE_FAILED');
    const old = page;
    old.close();
    page = host.open(personal);
    expect(() => old.set(key, 'late')).toThrow('RUNTIME_CLOSED');
    expect(page.get(key)).toEqual({ value: 'C' });
    expect(() => page.delete(key)).toThrow('LOCAL_WRITE_FAILED');
    page.close();
    full(false);
    page = host.open(personal);
    expect(page.get(key)).toBeNull();
    page.set(key, 'D');
    page.close();
    expect(host.open(personal).get(key)).toEqual({ value: 'D' });
  });
  test('refuses a new reservation without evicting pending drafts and releases unused space', () => {
    const { host, full } = fixture();
    const page = host.open(personal);
    full(true);
    expect(() => page.set(key, 'held')).toThrow();
    page.get('draft/second');
    expect(() => page.get('draft/third')).toThrow('LOCAL_CAPACITY_EXCEEDED');
    page.close();
    const next = host.open(personal);
    expect(next.get('draft/third')).toBeNull();
    expect(next.get(key)).toEqual({ value: 'held' });
  });
  test('rejects lossy JSON and oversized updates without displacing an edit', () => {
    const page = fixture().host.open(personal);
    page.set(key, { text: 'ok' });
    for (const value of [
      NaN,
      undefined,
      { x: undefined },
      new Date(),
      [Infinity],
      BigInt(2),
      new Array(3)
    ])
      expect(() => page.set(key, value)).toThrow('INVALID_LOCAL_VALUE');
    expect(() => page.set(key, '🍋'.repeat(25))).toThrow('LOCAL_CAPACITY_EXCEEDED');
    expect(page.get(key)).toEqual({ value: { text: 'ok' } });
  });
});
