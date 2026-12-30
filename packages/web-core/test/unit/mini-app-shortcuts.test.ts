import { expect, it, vi } from 'vitest';
import { chord, parseChord, conflict } from '../../src/service/mini-apps/shortcut-keys.js';
it('uses a reversible chord and refuses repeats, composition and ambiguous keys', () => {
  const e = {
    key: 'n',
    ctrlKey: true,
    altKey: true,
    getModifierState: () => false
  } as unknown as KeyboardEvent;
  expect(chord(e)).toBe('Ctrl+Alt+N');
  expect(parseChord('Ctrl+Alt+N')).toMatchObject({ key: 'n', ctrl: true, alt: true });
  for (const extra of [
    { repeat: true },
    { isComposing: true },
    { altKey: false },
    { getModifierState: () => true }
  ])
    expect(chord({ ...e, ...extra } as KeyboardEvent)).toBeUndefined();
  expect(parseChord('Ctrl+Ctrl+A')).toBeUndefined();
  expect(conflict('Ctrl+Shift+F')).toBeTruthy();
  expect(conflict('Ctrl+Shift+T')).toBe('');
  expect(
    chord({ ...e, altKey: false, shiftKey: true, key: '%', code: 'Digit5' } as KeyboardEvent)
  ).toBe('Ctrl+Shift+5');
  expect(parseChord('Ctrl+Shift+5')).toMatchObject({ key: '5', code: 'Digit5' });
  expect(conflict('Ctrl+Alt+V')).toBeTruthy();
});
import { createMiniAppCatalogService } from '../../src/service/mini-apps/mini-app-catalog-service.js';
it('a directory response from before disconnect cannot resume native registrations', async () => {
  let complete!: () => void;
  const catalog = createMiniAppCatalogService({
    request: async <T>() => {
      await new Promise<void>((resolve) => {
        complete = resolve;
      });
      return { items: [] } as T;
    }
  });
  const earlier = catalog.refresh();
  catalog.disconnected();
  complete();
  await earlier;
  expect(catalog.synced.value).toBe(true);
  expect(catalog.fresh.value).toBe(false);
  const restored = catalog.reconcile();
  complete();
  await restored;
  expect(catalog.fresh.value).toBe(true);
});

import { defineComponent, ref, shallowRef, nextTick } from 'vue';
import { renderComponent, flushComponent } from './support/component-renderer.js';
import { unboundAccountStorage } from '../../src/service/account-storage-service.js';
import { installAppShortcuts } from '../../src/service/mini-apps/app-shortcuts.js';
import type { AppShortcutSnapshot, AppShortcutRequest } from '../../src/service/desktop-host.js';

it('rejects a stale clear even before the storage event arrives', async () => {
  vi.stubGlobal('window', new EventTarget());
  const catalog = createMiniAppCatalogService({ request: async <T>() => ({ items: [] }) as T });
  let key = 'Ctrl+Shift+T';
  const setItem = vi.fn();
  const storage = shallowRef({
    ...unboundAccountStorage,
    getItem: () => JSON.stringify({ sample: { key, separate: false } }),
    setItem
  });
  let model!: ReturnType<typeof installAppShortcuts>;
  const ui = renderComponent(
    defineComponent({
      setup() {
        model = installAppShortcuts(
          catalog,
          ref('7'),
          storage,
          () => 'ready',
          () => false
        );
        return () => null;
      }
    })
  );
  try {
    const app = { appId: 'sample' } as Parameters<typeof model.save>[0];
    const failRead = vi.spyOn(storage.value, 'getItem').mockImplementationOnce(() => {
      throw new Error('Storage unavailable');
    });
    expect(await model.save(app, null)).toBeTruthy();
    expect(setItem).not.toHaveBeenCalled();
    failRead.mockRestore();
    key = 'Ctrl+Shift+5';
    expect(await model.save(app, null)).toBeTruthy();
    expect(setItem).not.toHaveBeenCalled();
    expect(await model.save(app, null)).toBe('');
    expect(setItem).toHaveBeenCalledExactlyOnceWith('mini-app.shortcuts.v1', '{}');
    storage.value.getItem = () => '{';
    const replacement = { key: 'Ctrl+Alt+N', separate: false };
    expect(
      await model.save(
        {
          ...app,
          enabled: true,
          published: { apiRevision: 1, name: 'Sample', widget: { entry: 'index.html' } }
        },
        replacement
      )
    ).toBe('');
    expect(setItem).toHaveBeenLastCalledWith(
      'mini-app.shortcuts.v1',
      JSON.stringify({ sample: replacement })
    );
  } finally {
    ui.unmount();
    vi.unstubAllGlobals();
  }
});
it('suspends unresolved identity and ignores a previous session of the same account', async () => {
  const account = ref(''),
    suspended = ref(true),
    requests: AppShortcutRequest[] = [];
  const snapshot = (owner: string): AppShortcutSnapshot => ({
    owner,
    active: [],
    windows: [],
    paused: false,
    bindings: {}
  });
  let rejectRecord!: () => void;
  let failRecord = false;
  let resolveRetry!: (result: string) => void;
  let push!: (value: unknown) => void,
    generation = 0,
    model!: ReturnType<typeof installAppShortcuts>;
  vi.stubGlobal('marDesktop', {
    version: 1,
    platform: 'win32',
    overlay() {},
    appearance() {},
    appShortcuts: {
      version: 1,
      watch(fn: typeof push) {
        push = fn;
        return () => {};
      },
      async send(r: AppShortcutRequest) {
        requests.push(r);
        if (r.action === 'record' && r.session && failRecord) {
          failRecord = false;
          return new Promise<string>((_, reject) => {
            rejectRecord = () => reject(new Error('late'));
          });
        }
        if (r.action === 'show' && r.id === 'missing') return 'failed';
        if (r.action === 'retry')
          return new Promise<string>((resolve) => {
            resolveRetry = resolve;
          });
        return r.action === 'bind' && r.account ? snapshot(r.account + ':' + ++generation) : 'ok';
      }
    }
  });
  const catalog = createMiniAppCatalogService({ request: async <T>() => ({ items: [] }) as T });
  const ui = renderComponent(
    defineComponent({
      setup() {
        model = installAppShortcuts(
          catalog,
          account,
          shallowRef(unboundAccountStorage),
          () => 'ready',
          () => suspended.value
        );
        return () => null;
      }
    })
  );
  try {
    expect(requests[0]).toMatchObject({ action: 'bind', account: '', locked: true });
    suspended.value = false;
    account.value = '7';
    await flushComponent();
    account.value = '8';
    await flushComponent();
    account.value = '7';
    await flushComponent();
    push(snapshot('7:1'));
    await nextTick();
    model.show('sample');
    expect(requests.at(-1)).toMatchObject({ action: 'show', owner: '7:3' });
    const retry = model.retry('sample');
    expect(requests.at(-1)).toEqual({ action: 'retry', id: 'sample', owner: '7:3' });
    await model.save(
      { appId: 'sample', published: null } as Parameters<typeof model.save>[0],
      null
    );
    resolveRetry('failed');
    await retry;
    expect(model.failure.value).toBe('');
    const failedRetry = model.retry('sample');
    resolveRetry('busy');
    await failedRetry;
    push({
      ...snapshot('7:3'),
      bindings: { sample: { key: 'Ctrl+Alt+N', separate: true } },
      active: ['sample']
    });
    expect(model.failure.value).toBe('');
    model.editing.value = 'sample';
    failRecord = true;
    const receive = vi.fn();
    model.record(receive);
    const prior = requests.at(-1);
    model.record();
    model.record(receive);
    rejectRecord();
    await flushComponent();
    expect(model.failure.value).toBe('');
    push({ ...prior, key: 'Ctrl+Alt+Q' });
    expect(receive).not.toHaveBeenCalled();
    push({ ...requests.at(-1), key: 'Ctrl+Alt+N' });
    expect(receive).toHaveBeenCalledWith('Ctrl+Alt+N');
    model.record();
    model.editing.value = 'missing';
    const lateShow = model.show('missing');
    model.editing.value = 'other';
    await lateShow;
    expect(model.failure.value).toBe('');
  } finally {
    ui.unmount();
    vi.unstubAllGlobals();
  }
  expect(requests.at(-1)).toMatchObject({ action: 'bind', account: '', locked: true });
});
it('recovers a lost desktop projection without replaying stale availability or user actions', async () => {
  vi.useFakeTimers();
  const account = ref('7'),
    connected = ref<string | undefined>('live');
  const syncs: Extract<AppShortcutRequest, { action: 'sync' }>[] = [];
  let binds = 0;
  const sessions: string[] = [];
  vi.stubGlobal('marDesktop', {
    version: 1,
    platform: 'win32',
    appearance() {},
    overlay() {},
    appShortcuts: {
      version: 1,
      watch: () => () => {},
      async send(r: AppShortcutRequest) {
        if (r.action === 'bind' && r.account)
          return {
            owner: r.account + ':' + ++binds,
            active: [],
            bindings: {},
            windows: [],
            paused: true
          };
        if (r.action === 'record' && r.session) sessions.push(r.owner);
        if (r.action === 'sync') {
          syncs.push(r);
          if (syncs.length === 5) return 'stale';
          if (syncs.length === 1 || !r.ready) throw Error('transport unavailable');
          if (syncs.length === 2) return 'failed';
        }
        return 'ok';
      }
    }
  });
  const catalog = createMiniAppCatalogService({ request: async <T>() => ({ items: [] }) as T });
  await catalog.refresh();
  let model!: ReturnType<typeof installAppShortcuts>;
  const ui = renderComponent(
    defineComponent({
      setup() {
        model = installAppShortcuts(
          catalog,
          account,
          shallowRef(unboundAccountStorage),
          () => connected.value,
          () => false
        );
        return () => null;
      }
    })
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(syncs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(syncs).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(syncs).toHaveLength(3);
    model.record(() => {});
    expect(model.failure.value).toBe('');
    connected.value = undefined;
    await vi.advanceTimersByTimeAsync(0);
    connected.value = 'restored';
    await vi.advanceTimersByTimeAsync(2000);
    expect(syncs.at(-1)).toMatchObject({ owner: '7:2', ready: true });
    expect(sessions).toEqual(['7:1', '7:2']);
    connected.value = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(syncs.at(-1)?.ready).toBe(false);
    account.value = '8';
    connected.value = 'new';
    await vi.advanceTimersByTimeAsync(0);
    const count = syncs.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(syncs).toHaveLength(count);
    expect(syncs.at(-1)).toMatchObject({ owner: expect.stringMatching(/^8:/), ready: true });
    connected.value = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(model.failure.value).toBeTruthy();
  } finally {
    ui.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
