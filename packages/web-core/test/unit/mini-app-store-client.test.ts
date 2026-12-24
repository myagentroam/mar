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
