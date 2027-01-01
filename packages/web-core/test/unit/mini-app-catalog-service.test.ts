import { shallowRef } from 'vue';
import { createExtensionHost } from '../../src/service/mini-apps/extension-host.js';
import { apiErrorFromResponse } from '../../src/util/api-error.js';
import { createExtensionCatalog } from '../../src/service/mini-apps/extension-catalog.js';
import { vi } from 'vitest';
import { expect, it } from 'vitest';
import {
  createMiniAppCatalogService,
  type MiniAppSummary
} from '../../src/service/mini-apps/mini-app-catalog-service.js';
const app = {
  appId: 'report',
  draft: { app: { entry: 'index.html' } },
  published: { app: { entry: 'index.html' } },
  draftSnapshotId: 'draft',
  publishedSnapshotId: null,
  enabled: true,
  pinOrder: null
} as MiniAppSummary;
it('settles a confirmed management write without waiting for a silent directory read', async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const request = vi
    .fn()
    .mockResolvedValueOnce({ items: [app] })
    .mockResolvedValueOnce({})
    .mockReturnValueOnce(pending);
  const catalog = createMiniAppCatalogService({ request });
  await catalog.refresh();
  const operation = catalog.remove(app);
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    expect(request).toHaveBeenCalledTimes(3);
    expect(catalog.busy.value).toBe(false);
    expect(catalog.loading.value).toBe(false);
    expect(catalog.apps.value).toHaveLength(0);
  } finally {
    finish({ items: [] });
    await operation;
  }
});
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
    return { items: [{ ...app, appId: 'pinned', pinOrder: 4 }, app] } as T;
  };
  const catalog = createMiniAppCatalogService({ request });
  await catalog.refresh();
  const { togglePin } = catalog;
  await togglePin(app);
  expect(preference).toEqual({ pinOrder: 5 });
});
it('only offers managed destinations still present in the directory, in management order', async () => {
  const catalog = createMiniAppCatalogService({
    request: async <T>(url: string) =>
      (url.endsWith('/organizations')
        ? {
            managed: [7, 9, 8],
            directory: [
              { id: 8, name: 'Team', parentOrganizationId: null },
              { id: 9, name: 'Project', parentOrganizationId: 8 },
              { id: 10, name: 'Guest', parentOrganizationId: null }
            ]
          }
        : { items: [] }) as T
  });
  await catalog.refreshManagement();
  expect(catalog.managed.value).toEqual([9, 8]);
  expect(catalog.managedOptions.value).toEqual([
    { value: 8, label: 'Team', children: [{ value: 9, label: 'Project', children: [] }] }
  ]);
  expect(catalog.ownerLabel(10)).toBe('Guest');
});
it('drops stale destinations after a directory failure and recovers on the next refresh', async () => {
  let attempt = 0;
  const request = async <T>(url: string) => {
    if (!url.endsWith('/organizations')) return { items: [] } as T;
    if (++attempt === 2) throw Error('offline');
    return {
      managed: [attempt],
      directory: [{ id: attempt, name: 'Team', parentOrganizationId: null }]
    } as T;
  };
  const catalog = createMiniAppCatalogService({ request });
  expect(catalog.destinationsReady.value).toBe(false);
  await catalog.refreshManagement();
  expect(catalog.managed.value).toEqual([1]);
  const refreshing = catalog.refreshManagement();
  expect(catalog.destinationsReady.value).toBe(true);
  await refreshing;
  expect(catalog.destinationsReady.value).toBe(false);
  expect(catalog.error.value).toBeTruthy();
  expect(catalog.managed.value).toEqual([]);
  await catalog.refresh();
  expect(catalog.managed.value).toEqual([3]);
  expect(catalog.destinationsReady.value).toBe(true);
  expect(catalog.error.value).toBeUndefined();
});

it('isolates browser consent and revokes it after an unseen A to B to A release', () => {
  const store = new Map<string, string>();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, v: string) => store.set(key, v),
    removeItem: (key: string) => store.delete(key)
  });
  try {
    const refresh = vi.fn(),
      local = createExtensionCatalog(refresh);
    const a = {
      ...app,
      publishedSnapshotId: 'A',
      releaseGeneration: 1,
      published: { ...app.published!, extension: { entry: 'a.css' } }
    };
    local.bind('one');
    local.set(a, true);
    local.bind('two');
    expect(local.enabled(a)).toBe(false);
    local.bind('one');
    expect(local.enabled(a)).toBe(true);
    const old = local.baseline();
    // Safe launch can change the selection without a running paint observer.
    store.set('mar.extensionPaint.one', 'dark:#123456:#aaccee');
    store.set('mar.extensionPaint.two', 'dark:#332211:#cccccc');
    local.set(a, false);
    expect(store.has('mar.extensionPaint.one')).toBe(false);
    expect(store.has('mar.extensionPaint.two')).toBe(true);
    local.sync([a], old);
    expect(refresh).toHaveBeenCalledOnce();
    expect(local.enabled(a)).toBe(false);
    local.set(a, true);
    const newer = {
      ...a,
      publishedSnapshotId: 'B',
      releaseGeneration: 2,
      retainedExtension: { snapshotId: 'A', entry: 'a.css', releaseGeneration: 1 }
    };
    local.sync([newer], local.baseline());
    expect(local.enabled(newer)).toBe(true);
    expect(local.targets.value[0]?.snapshotId).toBe('A');
    const removed = { ...newer, retainedExtension: null };
    local.sync([removed], local.baseline());
    expect(local.enabled(removed)).toBe(true);
    expect(local.updateFor(removed)?.status).toBe('unavailable');
    expect(local.targets.value).toEqual([]);
    local.sync([{ ...a, releaseGeneration: 3 }], local.baseline());
    expect(local.targets.value).toEqual([]);
    expect(local.baseline()).toBeNull();
    local.bind('');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('does not transfer a pending confirmation across account changes or newer releases', async () => {
  const store = new Map<string, string>();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, v: string) => store.set(key, v),
    removeItem: (key: string) => store.delete(key)
  });
  const release = {
    ...app,
    publishedSnapshotId: 'A',
    releaseGeneration: 1,
    published: { ...app.published!, extension: { entry: 'a.css' } }
  };
  let live = release;
  const started = Promise.withResolvers<void>();
  let hold: Promise<void> | undefined;
  const catalog = createMiniAppCatalogService({
    request: async <T>() => {
      const result = { items: [live] };
      if (hold) started.resolve();
      await hold;
      return result as T;
    }
  });
  try {
    catalog.bind('one');
    await catalog.refresh();
    const confirm = Promise.withResolvers<boolean>();
    const stale = catalog.setExtension(release, true, () => confirm.promise);
    catalog.bind('two');
    await catalog.refresh();
    confirm.resolve(true);
    expect(await stale).toBeUndefined();
    expect(store.size).toBe(0);
    const reply = Promise.withResolvers<void>();
    const late = catalog.setExtension(release, true, async () => true);
    hold = reply.promise;
    await started.promise;
    hold = undefined;
    live = { ...release, releaseGeneration: 3 };
    await catalog.refresh();
    reply.resolve();
    expect(await late).toBe(false);
    expect(store.size).toBe(0);
    expect(await catalog.setExtension(live, true, async () => true)).toBe(true);
    expect(catalog.extensions.enabled(live)).toBe(true);
  } finally {
    catalog.bind('');
    vi.unstubAllGlobals();
  }
});

it('applies revocation even when a different retained release lookup fails and recovers on retry', async () => {
  const store = new Map<string, string>();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k)
  });
  const first = {
    ...app,
    publishedSnapshotId: 'a',
    releaseGeneration: 1,
    published: { ...app.published!, extension: { entry: 'a.css' } }
  };
  const second = { ...first, appId: 'other' };
  const republished = { ...first, appId: 'republished' };
  let items = [first, second, republished];
  let offline = true;
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const catalog = createMiniAppCatalogService({
    request: async <T>(url: string) => {
      if (url.includes('/extension-releases/')) {
        started.resolve();
        await resume.promise;
        if (offline) throw Error('offline');
        return { release: { snapshotId: 'a', releaseGeneration: 1, entry: 'a.css' } } as T;
      }
      return { items } as T;
    }
  });
  try {
    catalog.bind('one');
    await catalog.refresh();
    catalog.extensions.set(first, true);
    catalog.extensions.set(second, true);
    catalog.extensions.set(republished, true);
    items = [
      { ...second, publishedSnapshotId: 'b', releaseGeneration: 2 },
      { ...republished, releaseGeneration: 3 }
    ];
    const pending = catalog.refresh();
    await started.promise;
    try {
      expect(catalog.extensions.targets.value.some((t) => t.appId === first.appId)).toBe(false);
      expect(catalog.apps.value.some((a) => a.appId === first.appId)).toBe(false);
      expect(catalog.apps.value.find((a) => a.appId === second.appId)?.publishedSnapshotId).toBe(
        'b'
      );
      expect(catalog.extensions.targets.value.map((t) => t.appId)).toEqual(['other']);
    } finally {
      resume.resolve();
      await pending;
    }
    expect(catalog.extensions.selected.value.map((t) => t.appId)).toEqual(['other']);
    expect(catalog.extensions.targets.value).toEqual([]);
    expect(catalog.apps.value[0]?.extensionEnabled).toBe(true);
    expect(catalog.apps.value[0]?.extensionUpdate?.status).toBe('pending');
    offline = false;
    await catalog.refresh();
    expect(catalog.extensions.targets.value.map((t) => t.snapshotId)).toEqual(['a']);
    offline = true;
    items = [{ ...second, publishedSnapshotId: 'c', releaseGeneration: 3 }];
    await catalog.refresh();
    await catalog.setExtension(catalog.apps.value[0]!, false, async () => false);
    offline = false;
    await catalog.refresh();
    expect(catalog.extensions.targets.value).toEqual([]);
    expect(catalog.extensions.baseline()).toBeNull();
  } finally {
    catalog.bind('');
    vi.unstubAllGlobals();
  }
});

it('does not carry a pending preference or its refresh into another account', async () => {
  vi.stubGlobal('window', new EventTarget());
  let resolve!: () => void;
  const gate = new Promise<void>((done) => {
    resolve = done;
  });
  let reads = 0;
  const catalog = createMiniAppCatalogService({
    request: async <T>(_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') await gate;
      else reads++;
      return { items: [] } as T;
    }
  });
  try {
    catalog.bind('a');
    const first = catalog.prefer(app, { enabled: false });
    expect(catalog.busy.value).toBe(true);
    catalog.bind('b');
    const busyAfterSwitch = catalog.busy.value;
    const second = catalog.prefer(app, { enabled: true });
    resolve();
    await Promise.all([first, second]);
    expect(reads).toBe(3);
    expect(busyAfterSwitch).toBe(false);
    expect(catalog.busy.value).toBe(false);
  } finally {
    resolve();
    catalog.bind('');
    vi.unstubAllGlobals();
  }
});

it('updates import destinations when a manager retains a grant through demotion', async () => {
  let canManage = true;
  const request = async <T>(url: string) =>
    (url.endsWith('/organizations')
      ? {
          managed: canManage ? [7] : [],
          directory: [{ id: 7, name: 'Team', parentOrganizationId: null }]
        }
      : { items: [{ ...app, organizationId: 7, canManage }] }) as T;
  const catalog = createMiniAppCatalogService({ request });
  await catalog.refreshManagement();
  expect(catalog.managed.value).toEqual([7]);
  canManage = false;
  await catalog.refresh();
  expect(catalog.apps.value[0]?.canManage).toBe(false);
  expect(catalog.managed.value).toEqual([]);
  canManage = true;
  await catalog.refresh();
  expect(catalog.managed.value).toEqual([7]);
});
it('keeps a verified empty snapshot silent during background reconciliation', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ items: [] })
    .mockRejectedValueOnce(new Error('offline'));
  const catalog = createMiniAppCatalogService({ request });
  await catalog.refresh();
  await catalog.reconcile();
  expect(catalog.synced.value).toBe(true);
  expect(catalog.error.value).toBeUndefined();
});
it('restores import destinations after background denial even with no visible apps', async () => {
  const scope = { managed: [7], directory: [{ id: 7, name: 'Team', parentOrganizationId: null }] };
  const request = vi
    .fn()
    .mockResolvedValueOnce({ items: [] })
    .mockResolvedValueOnce(scope)
    .mockRejectedValueOnce(apiErrorFromResponse({}, 403))
    .mockResolvedValueOnce({ items: [] })
    .mockResolvedValueOnce(scope);
  const catalog = createMiniAppCatalogService({ request });
  await catalog.refreshManagement();
  expect(catalog.managed.value).toEqual([7]);
  await catalog.reconcile();
  expect(catalog.destinationsReady.value).toBe(false);
  expect(catalog.synced.value).toBe(false);
  await catalog.reconcile();
  expect(catalog.synced.value).toBe(true);
  expect(catalog.error.value).toBeUndefined();
  expect(catalog.destinationsReady.value).toBe(true);
  expect(catalog.managed.value).toEqual([7]);
});

it('reuses only the starting selection and drops resumed entries on revocation, storage changes and account changes', () => {
  const store = new Map<string, string>();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', { getItem: (key: string) => store.get(key) ?? null });
  try {
    const local = createExtensionCatalog(vi.fn());
    const target = {
      appId: 'app',
      entry: 'theme.js',
      snapshotId: 'snapshot',
      releaseGeneration: 2
    };
    store.set(
      'mar.extensions.1',
      JSON.stringify([target, { ...target, entry: '../bad.js', appId: 'bad' }])
    );
    local.bind('1', true);
    expect(local.targets.value).toEqual([target]);
    local.bind('1');
    expect(local.targets.value).toEqual([target]);
    local.restrict(new Map());
    expect(local.targets.value).toEqual([]);
    local.bind('1', true);
    store.set('mar.extensions.1', JSON.stringify([{ ...target, snapshotId: 'replacement' }]));
    window.dispatchEvent(Object.assign(new Event('storage'), { key: 'mar.extensions.1' }));
    expect(local.targets.value).toEqual([]);
    local.bind('1', true);
    local.bind('2');
    expect(local.targets.value).toEqual([]);
    local.bind('1');
    expect(local.targets.value).toEqual([]);
    local.bind('');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('retries a late resume failure once for the confirmed release but never after withdrawal', async () => {
  const links: HTMLLinkElement[] = [];
  vi.stubGlobal('document', {
    createElement: () => ({ remove: vi.fn() }),
    head: { insertBefore: (link: HTMLLinkElement) => links.push(link) }
  });
  const catalog = createMiniAppCatalogService({ request: vi.fn() });
  const host = createExtensionHost(shallowRef({}), vi.fn(), catalog);
  const release = { appId: 'paint', snapshotId: 'snapshot', entry: 'theme.css' };
  const resume = new Map([['paint', { ...release, resumeGeneration: 1 }]]);
  const verified = new Map([['paint', release]]);
  try {
    host.align('1', resume);
    const early = host.instance('paint')!;
    host.align('1', verified);
    expect(links).toHaveLength(1);
    links[0]!.onerror!(new Event('error'));
    await expect(early.ready).rejects.toThrow('STYLESHEET_LOAD_FAILED');
    expect(links).toHaveLength(2);
    expect(links[1]!.href).toMatch(/published\/theme.css$/);
    links[1]!.onload!(new Event('load'));
    await host.instance('paint')!.ready;
    expect(host.status.value.get('paint')).toBe('active');
    host.clear();
    host.align('1', resume);
    const pending = host.instance('paint')!;
    host.align('1', verified);
    host.align('1', new Map());
    await expect(pending.ready).rejects.toMatchObject({ name: 'AbortError' });
    expect(links).toHaveLength(3);
    expect(host.instance('paint')).toBeUndefined();
  } finally {
    host.clear();
    vi.unstubAllGlobals();
  }
});
