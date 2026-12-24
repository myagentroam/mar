import { describe, expect, test } from 'vitest';
import {
  createMiniAppLocalStorage,
  type MiniAppLocalScope
} from '../../src/service/mini-apps/mini-app-local-storage.js';

const personal: MiniAppLocalScope = { userId: 'u', appId: 'a', source: 'published' };
const key = 'draft/notes';
function fixture(maxDraftKeys = 2) {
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
    maxDraftKeys,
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
  test('three live widgets share four recovery slots without retaining clean keys', () => {
    const { host, full } = fixture(4);
    const notes = { ...personal, appId: 'notes' };
    const previous = host.open(notes);
    previous.set(key, 'saved');
    previous.close();
    const a = host.open(personal);
    const b = host.open({ ...personal, appId: 'b' });
    for (const widget of [a, b]) {
      expect(widget.get(key)).toBeNull();
      expect(widget.get('draft/empty')).toBeNull();
    }
    const c = host.open(notes);
    expect(c.get(key)).toEqual({ value: 'saved' });
    c.set(key, 'edited');
    for (const widget of [a, b]) {
      widget.set(key, 'clean');
      widget.delete('draft/empty');
    }
    full(true);
    for (const widget of [a, b]) {
      expect(() => widget.set(key, 'latest')).toThrow('LOCAL_WRITE_FAILED');
      expect(() => widget.set('draft/empty', 1)).toThrow('LOCAL_WRITE_FAILED');
    }
    expect(c.get(key)).toEqual({ value: 'edited' });
  });
  test('allows durable writes and deletes even when another widget fills recovery space', () => {
    const { host, full } = fixture(1);
    const a = host.open(personal);
    const b = host.open({ ...personal, appId: 'b' });
    full(true);
    expect(() => a.set(key, 'pending')).toThrow('LOCAL_WRITE_FAILED');
    full(false);
    b.set(key, 'saved');
    expect(b.get(key)).toEqual({ value: 'saved' });
    b.delete(key);
    expect(b.get(key)).toBeNull();
    full(true);
    expect(() => b.set(key, 'unsaved')).toThrow('LOCAL_CAPACITY_EXCEEDED');
    expect(a.get(key)).toEqual({ value: 'pending' });
    full(false);
    expect(a.get(key)).toEqual({ value: 'pending' });
    full(true);
    expect(() => b.set(key, 'retry')).toThrow('LOCAL_WRITE_FAILED');
  });
  test('protects pending writes and deletes at capacity and frees slots on recovery', () => {
    const { host, full } = fixture();
    const page = host.open(personal);
    const second = 'draft/second',
      third = 'draft/third';
    page.set(second, 'stale');
    full(true);
    expect(() => page.set(key, 'held')).toThrow('LOCAL_WRITE_FAILED');
    expect(() => page.delete(second)).toThrow('LOCAL_WRITE_FAILED');
    expect(() => page.set(third, 1)).toThrow('LOCAL_CAPACITY_EXCEEDED');
    expect(() => page.set(key, 'latest')).toThrow('LOCAL_WRITE_FAILED');
    page.close();
    const next = host.open(personal);
    expect(next.get(third)).toBeNull();
    expect(next.get(key)).toEqual({ value: 'latest' });
    expect(next.get(second)).toBeNull();
    full(false);
    expect(next.get(second)).toBeNull();
    next.set(key, 'persisted');
    full(true);
    expect(() => next.set(third, 1)).toThrow('LOCAL_WRITE_FAILED');
    expect(() => next.set('draft/fourth', 2)).toThrow('LOCAL_WRITE_FAILED');
    expect(next.get(second)).toBeNull();
    expect(next.get(key)).toEqual({ value: 'persisted' });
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
