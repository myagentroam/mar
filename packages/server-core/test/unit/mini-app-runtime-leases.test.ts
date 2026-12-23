import { describe, expect, test } from 'vitest';
import { createMiniAppRuntimeLeases } from '../../src/mini-apps/mini-app-runtime-leases.js';
const target = {
  userId: 1,
  appId: 'app',
  snapshotId: 'v1',
  entry: 'index.html',
  sdk: true,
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
    expect((await runs.resource(run.resourceId, target.entry))?.bridgeId).toBe(run.bridgeId);
    expect((await runs.resource(run.resourceId, 'lazy.js'))?.bridgeId).toBeUndefined();
    time(490000);
    expect(await runs.renew(run.runtimeId, run.credential)).toBe(1090000);
    time(600000);
    expect((await runs.resource(run.resourceId, 'lazy.js'))?.bytes.toString()).toBe('v1:lazy.js');
    expect(await runs.resource(next.resourceId, 'lazy.js')).toBeNull();
    expect(await runs.renew(next.runtimeId, next.credential)).toBeNull();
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
