import Fastify from 'fastify';
import { registerMiniAppResourceRoutes } from '../../src/mini-apps/mini-app-resource-routes.js';
import { describe, expect, test } from 'vitest';
import { createMiniAppRuntimeLeases } from '../../src/mini-apps/mini-app-runtime-leases.js';
const target = {
  userId: 1,
  appId: 'app',
  snapshotId: 'v1',
  entry: 'index.html',
  chat: false,
  source: 'published',
  sessionHash: 'user-session'
} as const;
function fixture() {
  let now = 0;
  let allowed = true;
  const runs = createMiniAppRuntimeLeases({
    now: () => now,
    authorize: async () => allowed,
    read: async (t, path) => Buffer.from(t.snapshotId + ':' + path)
  });
  return {
    runs,
    time: (n: number) => {
      now = n;
    },
    deny: () => {
      allowed = false;
    }
  };
}
describe('Mini App resource leases', () => {
  test('pins a snapshot across renewal and separates entry, read and host capabilities', async () => {
    const { runs, time } = fixture();
    const run = runs.open(target);
    const next = runs.open({ ...target, snapshotId: 'v2' });
    expect(await runs.resource(run.runtimeId, target.entry)).toBeNull();
    expect(await runs.renew(run.resourceId, run.credential)).toBeNull();
    expect(await runs.renew(run.runtimeId, run.resourceId)).toBeNull();
    expect(await runs.resource(run.resourceId, target.entry)).toMatchObject({
      entry: true,
      bridgeId: run.bridgeId
    });
    const lazy = await runs.resource(run.resourceId, 'lazy.js');
    expect(lazy).toMatchObject({ entry: false });
    expect(lazy).not.toHaveProperty('bridgeId');
    time(490000);
    expect(await runs.renew(run.runtimeId, run.credential)).toBe(1090000);
    time(600000);
    expect(await runs.resource(run.resourceId, 'lazy.js')).toMatchObject({
      bytes: Buffer.from('v1:lazy.js')
    });
    expect(await runs.resource(next.resourceId, 'lazy.js')).toBeNull();
    expect(await runs.renew(next.runtimeId, next.credential)).toBeNull();
  });
  test('revalidates widget assets only under a live admission for this session and snapshot', async () => {
    const { runs, deny, time } = fixture();
    const app = Fastify();
    registerMiniAppResourceRoutes(app, runs.resource);
    const open = () => runs.open(target, 'widget');
    try {
      const first = open();
      expect(first.resourceId).toBeTruthy();
      const base = '/api/experimental/app-resources/' + first.resourceId + '/';
      const entry = base + 'index.html';
      const html = await app.inject(entry);
      expect(html.body).toContain(first.bridgeId);
      expect(html.headers['cache-control']).toContain('no-store');
      const url = base + 'lazy.js';
      const asset = await app.inject(url);
      expect(asset.body).toBe('v1:lazy.js');
      expect(asset.headers['cache-control']).toContain('private, no-cache');
      const revalidate = () =>
        app.inject({ url, headers: { 'if-none-match': asset.headers.etag! } });
      runs.close(first.runtimeId, first.credential);
      expect((await revalidate()).statusCode).toBe(403);
      expect((await app.inject(entry)).statusCode).toBe(403);
      const next = open();
      expect(next.resourceId).toBe(first.resourceId);
      expect(next.runtimeId).not.toBe(first.runtimeId);
      expect(next.credential).not.toBe(first.credential);
      expect(await runs.resolve(first.runtimeId, first.credential)).toBeNull();
      expect(await runs.resolve(next.runtimeId, first.credential)).toBeNull();
      expect((await app.inject(entry)).body).toBe(html.body);
      expect((await app.inject(entry + '?lease=old')).statusCode).toBe(403);
      expect((await revalidate()).statusCode).toBe(304);
      for (const validator of [`W/${asset.headers.etag}`, `"stale", ${asset.headers.etag}`, '*']) {
        const hit = await app.inject({ url, headers: { 'if-none-match': validator } });
        expect(hit.statusCode).toBe(304);
        expect(hit.body).toBe('');
      }
      expect((await app.inject(url + '?lease=custom')).body).toBe('v1:lazy.js');
      expect(
        (
          await app.inject({
            url: base + 'other.js',
            headers: { 'if-none-match': asset.headers.etag! }
          })
        ).statusCode
      ).toBe(200);
      time(300000);
      const other = open();
      time(600001);
      expect((await revalidate()).statusCode).toBe(304);
      runs.close(other.runtimeId, other.credential);
      expect((await revalidate()).statusCode).toBe(403);
      for (const change of [
        { sessionHash: 'other' },
        { userId: 2 },
        { appId: 'other' },
        { snapshotId: 'v2' },
        { entry: 'other.html' }
      ])
        expect(runs.open({ ...target, ...change }, 'widget').resourceId).not.toBe(first.resourceId);
      const preview = () => runs.open({ ...target, source: 'preview' }, 'widget').resourceId;
      expect(preview()).not.toBe(preview());
      expect(runs.open(target, 'standalone').resourceId).not.toBe(
        runs.open(target, 'standalone').resourceId
      );
      open();
      deny();
      expect((await revalidate()).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
  test('reuses only snapshot bytes on unconditional widget reloads, never runtime authority', async () => {
    let reads = 0,
      checks = 0,
      allowed = true;
    const runs = createMiniAppRuntimeLeases({
      now: () => 0,
      authorize: async () => {
        checks++;
        return allowed;
      },
      read: async (t, path) => {
        reads++;
        return Buffer.from(t.snapshotId + ':' + path);
      }
    });
    const app = Fastify();
    registerMiniAppResourceRoutes(app, runs.resource);
    try {
      const first = runs.open(target, 'widget');
      const base = '/api/experimental/app-resources/' + first.resourceId + '/';
      const entry = base + 'index.html';
      expect((await app.inject(entry)).body).toContain(first.bridgeId);
      expect((await app.inject(base + 'lazy.js')).body).toBe('v1:lazy.js');
      runs.close(first.runtimeId, first.credential);
      expect((await app.inject(base + 'lazy.js')).statusCode).toBe(403);
      const next = runs.open(target, 'widget');
      expect(next.resourceId).toBe(first.resourceId);
      const html = await app.inject(entry);
      expect(html.body).toContain(next.bridgeId);
      expect(html.body).not.toContain(first.credential);
      expect(html.headers['cache-control']).toContain('no-store');
      expect((await app.inject(base + 'lazy.js')).body).toBe('v1:lazy.js');
      expect(checks).toBe(4);
      expect(reads).toBe(2);
      const other = runs.open({ ...target, sessionHash: 'other' }, 'widget');
      await runs.resource(other.resourceId, 'lazy.js');
      expect(reads).toBe(3);
      allowed = false;
      expect((await app.inject(base + 'lazy.js')).statusCode).toBe(403);
      expect(reads).toBe(3);
    } finally {
      await app.close();
    }
  });
  test('bounds the widget working set and skips missing and oversized files', async () => {
    let reads = 0;
    const runs = createMiniAppRuntimeLeases({
      now: () => 0,
      authorize: async () => true,
      read: async (_, path) => {
        reads++;
        if (path === 'missing') return undefined;
        return path === 'large' ? Buffer.alloc(65537) : Buffer.from(path);
      }
    });
    const { resourceId } = runs.open(target, 'widget');
    const get = (path: string) => runs.resource(resourceId, path);
    for (let i = 0; i < 128; i++) await get(String(i));
    await get('0');
    await get('128');
    await get('0');
    expect(reads).toBe(129);
    await get('1');
    expect(reads).toBe(130);
    for (const path of ['missing', 'large']) {
      await get(path);
      await get(path);
    }
    expect(reads).toBe(134);
  });
  test('concurrent fills of one widget file evict only one older file', async () => {
    let reads = 0;
    const runs = createMiniAppRuntimeLeases({
      now: () => 0,
      authorize: async () => true,
      read: async (_, path) => {
        reads++;
        return Buffer.from(path);
      }
    });
    const { resourceId } = runs.open(target, 'widget');
    const get = (path: string) => runs.resource(resourceId, path);
    for (let i = 0; i < 128; i++) await get(String(i));
    await Promise.all([get('new'), get('new')]);
    const filled = reads;
    await get('1');
    expect(reads).toBe(filled);
  });
  test('a denied asset request cannot retry through another window or drop a closed run twice', async () => {
    const gate = Promise.withResolvers<boolean>();
    const dropped: string[] = [];
    let checks = 0;
    const runs = createMiniAppRuntimeLeases({
      now: () => 0,
      authorize: async () => (++checks === 1 ? gate.promise : true),
      onDrop: (id) => dropped.push(id),
      read: async () => Buffer.from('module')
    });
    const first = runs.open(target, 'widget');
    const second = runs.open(target, 'widget');
    const pending = runs.resource(first.resourceId, 'lazy.js');
    runs.close(first.runtimeId, first.credential);
    const fresh = runs.open(target, 'widget');
    gate.resolve(false);
    expect(await pending).toBeNull();
    expect(checks).toBe(1);
    expect(dropped).toEqual([first.runtimeId, second.runtimeId]);
    expect(await runs.resolve(second.runtimeId, second.credential)).toBeNull();
    expect(await runs.resolve(fresh.runtimeId, fresh.credential)).toEqual(target);
  });
  test('shares one read across surviving siblings and checks wildcard existence', async () => {
    let reads = 0;
    const started = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const runs = createMiniAppRuntimeLeases({
      now: () => 0,
      authorize: async () => true,
      read: async (_, path) => {
        reads++;
        started.resolve();
        await done.promise;
        return path === 'lazy.js' ? Buffer.from('module') : undefined;
      }
    });
    const first = runs.open(target, 'widget');
    const second = runs.open(target, 'widget');
    const pending = runs.resource(first.resourceId, 'lazy.js');
    await started.promise;
    runs.close(first.runtimeId, first.credential);
    done.resolve();
    expect(await pending).toMatchObject({ bytes: Buffer.from('module') });
    expect(reads).toBe(1);
    expect(await runs.resource(second.resourceId, 'missing.js', '*')).toBeUndefined();
    runs.close(second.runtimeId, second.credential);
    expect(await runs.resource(second.resourceId, 'lazy.js', '*')).toBeNull();
  });
  test('invalidates a revoked run even after authorization is restored', async () => {
    const { runs, deny } = fixture();
    const run = runs.open(target);
    deny();
    expect(await runs.resource(run.resourceId, 'x')).toBeNull();
    expect(runs.pins('v1')).toBe(false);
  });
  test('does not deliver bytes or resurrect a run after concurrent close', async () => {
    const gate = Promise.withResolvers<boolean>();
    const runs = createMiniAppRuntimeLeases({
      now: () => 0,
      authorize: () => gate.promise,
      read: async () => Buffer.from('x')
    });
    const run = runs.open(target);
    const read = runs.resource(run.resourceId, 'x'),
      renew = runs.renew(run.runtimeId, run.credential);
    runs.close(run.runtimeId, run.credential);
    gate.resolve(true);
    expect(await read).toBeNull();
    expect(await renew).toBeNull();
    expect(runs.pins('v1')).toBe(false);
  });
});
