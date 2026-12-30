import { it, expect, vi } from 'vitest';
import { createMiniAppLiveClient } from '../../src/service/mini-apps/mini-app-live-client.js';
import { extensionStore } from '../../src/service/mini-apps/mini-app-store-client.js';
it('a stale unsubscribe cannot detach a replacement extension watcher', async () => {
  const live = createMiniAppLiveClient();
  const controller = new AbortController();
  const store = extensionStore(
    { request: vi.fn() },
    live,
    '/data',
    { appId: 'a', snapshotId: 'A', entry: 'a.js' },
    controller.signal
  );
  const old = store.watch('', vi.fn());
  old();
  const listener = vi.fn();
  store.watch('clock/', listener);
  old();
  await Promise.resolve();
  const change = { type: 'change', key: 'clock/a', operation: 'set', revision: 1 } as const;
  live.changed('a', change);
  expect(listener).toHaveBeenLastCalledWith(change);
  controller.abort();
  live.changed('a', change);
  expect(listener).toHaveBeenCalledTimes(2);
});
it('extension batch and projections use the same scoped request endpoint', async () => {
  const request = vi.fn().mockResolvedValue({});
  const store = extensionStore(
    { request },
    createMiniAppLiveClient(),
    '/data',
    { appId: 'a', snapshotId: 'A', entry: 'a.js' },
    new AbortController().signal
  );
  await store.list('docs/', { projection: true });
  expect(request.mock.calls[0]?.[0]).toBe('/data?prefix=docs%2F&projection=true');
  const input = [{ op: 'check', key: 'x', ifRevision: 3 }];
  await store.batch(input);
  expect(request.mock.calls[1]?.[0]).toBe('/data');
  expect(JSON.parse(request.mock.calls[1]?.[1].body)).toEqual({ action: 'batch', input });
  const docs = store.collection('docs');
  await docs.query({ index: 'title' });
  expect(JSON.parse(request.mock.calls[2]?.[1].body)).toEqual({
    action: 'query',
    input: { name: 'docs', index: 'title' }
  });
  await docs.define({ version: 1 });
  expect(JSON.parse(request.mock.calls[3]?.[1].body)).toEqual({
    action: 'define',
    input: { name: 'docs', version: 1 }
  });
});
