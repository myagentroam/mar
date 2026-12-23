import { expect, it } from 'vitest';
import {
  createMiniAppCatalogService,
  type MiniAppSummary
} from '../../src/service/mini-apps/mini-app-catalog-service.js';
const app = {
  appId: 'report',
  published: {},
  draftSnapshotId: 'draft',
  publishedSnapshotId: null,
  enabled: true,
  pinOrder: null
} as MiniAppSummary;
it('does not acknowledge a concurrent publish without sending it and keeps busy until the last write settles', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const request = async <T>(url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') await pending;
    if (url.endsWith('/publish')) throw Error('APP_CONFLICT');
    return { items: [] } as T;
  };
  const catalog = createMiniAppCatalogService({ request });
  const pin = catalog.togglePin(app);
  try {
    await expect(catalog.release(app, 'publish')).rejects.toThrow('APP_CONFLICT');
    expect(catalog.busy.value).toBe(true);
  } finally {
    finish();
    await pin;
  }
  expect(catalog.busy.value).toBe(false);
});
it('appends after the highest visible position even when earlier pins are hidden', async () => {
  let preference: unknown;
  const request = async <T>(_url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') preference = JSON.parse(String(init.body));
    return { items: [] } as T;
  };
  const catalog = createMiniAppCatalogService({ request });
  catalog.apps.value = [{ ...app, appId: 'pinned', pinOrder: 4 }, app];
  const { togglePin } = catalog;
  await togglePin(app);
  expect(preference).toEqual({ pinOrder: 5 });
});
