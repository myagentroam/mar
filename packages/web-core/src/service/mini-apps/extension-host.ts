import { shallowRef, watch, type Ref } from 'vue';
import { extensionStore } from './mini-app-store-client.js';
import type { createMiniAppCatalogService } from './mini-app-catalog-service.js';
import { miniAppsRoot } from './mini-app-runtime-client.js';

export interface ExtensionTarget {
  appId: string;
  snapshotId: string;
  entry: string;
  resumeGeneration?: number;
  instanceId?: string;
  source?: 'card' | 'agent';
}
export type WorkbenchState = Readonly<Record<string, string | number | boolean | null>>;
interface Instance {
  target: ExtensionTarget;
  confirmed?: ExtensionTarget;
  stage: 'stylesheet' | 'import' | 'activate';
  abort: AbortController;
  link?: HTMLLinkElement;
  dispose?: () => void;
  ready: Promise<void>;
}
export function sameTarget(a: ExtensionTarget, b: ExtensionTarget) {
  return a.appId === b.appId && a.snapshotId === b.snapshotId && a.instanceId === b.instanceId;
}

/** One owner for the mounted styles and module lifetimes. Reconciliation never
 * touches account settings or makes a decision about which releases are trusted. */
export function createExtensionHost(
  state: Ref<WorkbenchState>,
  paletteChanged: () => void,
  catalog: Pick<ReturnType<typeof createMiniAppCatalogService>, 'http' | 'live'>,
  serviceAccount?: Readonly<Ref<string>>
) {
  const failures = new Map<string, Pick<Instance, 'target' | 'stage'>>();
  const running = new Map<string, Instance>();
  const status = shallowRef(new Map<string, 'loading' | 'active' | 'failed'>());
  const update = (id: string, value?: 'loading' | 'active' | 'failed') => {
    const next = new Map(status.value);
    if (value) next.set(id, value);
    else next.delete(id);
    status.value = next;
  };
  function dispose(callback?: () => void) {
    try {
      Promise.resolve(callback?.()).catch(() => {});
    } catch {
      /* An extension cannot block teardown of its peers. */
    }
  }
  function release(i: Instance) {
    const id = i.target.appId;
    running.delete(id);
    update(id);
    i.abort.abort();
    dispose(i.dispose);
    i.link?.remove();
    if (i.link || i.target.resumeGeneration !== undefined) paletteChanged();
  }
  async function mount(i: Instance, accountScope: string) {
    const { entry, appId, snapshotId, instanceId } = i.target;
    const signal = i.abort.signal;
    const path = entry.split('/').map(encodeURIComponent).join('/');
    const url =
      [
        miniAppsRoot,
        appId,
        'extensions',
        accountScope,
        snapshotId,
        instanceId ?? 'published',
        path
      ].join('/') +
      (i.target.resumeGeneration === undefined ? '' : '?resume=' + i.target.resumeGeneration);
    if (/\.css$/i.test(entry)) {
      const link = document.createElement('link');
      i.link = link;
      link.rel = 'stylesheet';
      link.href = url;
      const later = [...running.values()]
        .filter((x) => x.link && x.target.appId > appId)
        .sort((a, b) => a.target.appId.localeCompare(b.target.appId))[0];
      await new Promise<void>((resolve, reject) => {
        link.onload = () => resolve();
        link.onerror = () => reject(Error('STYLESHEET_LOAD_FAILED'));
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        document.head.insertBefore(link, later?.link ?? null);
      });
      if (!signal.aborted) paletteChanged();
      return;
    }
    const module = await import(/* @vite-ignore */ url);
    signal.throwIfAborted();
    // Import in parallel with authentication, but activate only when the same
    // account exposes its service directory. Reconciliation aborts stale mounts.
    if (serviceAccount && serviceAccount.value !== accountScope) {
      await new Promise<void>((resolve, reject) => {
        const stop = watch(serviceAccount, (current) => {
          if (current !== accountScope) return;
          stop();
          signal.removeEventListener('abort', cancel);
          resolve();
        });
        function cancel() {
          stop();
          reject(signal.reason);
        }
        signal.addEventListener('abort', cancel, { once: true });
      });
      signal.throwIfAborted();
    }
    const getState = () => Object.freeze({ ...state.value });
    const workbench = {
      getState,
      subscribe(listener: (s: WorkbenchState) => void, options?: { signal?: AbortSignal }) {
        if (signal.aborted || options?.signal?.aborted) return () => {};
        const stop = watch(state, () => listener(getState()));
        signal.addEventListener('abort', stop, { once: true });
        options?.signal?.addEventListener('abort', stop, { once: true });
        return stop;
      }
    };
    i.stage = 'activate';
    const cleanup = await module.default({
      signal,
      appId,
      snapshotId,
      accountScope,
      preview: !!instanceId,
      store: extensionStore(
        catalog.http,
        catalog.live,
        `${miniAppsRoot}/${appId}/extension-data/${accountScope}/${snapshotId}/${instanceId ?? 'published'}`,
        i.target,
        signal
      ),
      workbench
    });
    if (typeof cleanup === 'function') {
      if (signal.aborted) dispose(cleanup);
      else i.dispose = cleanup;
    }
  }
  function start(account: string, target: ExtensionTarget) {
    const id = target.appId;
    failures.delete(id);
    const i: Instance = {
      target,
      stage: target.entry.toLowerCase().endsWith('.css') ? 'stylesheet' : 'import',
      abort: new AbortController(),
      ready: Promise.resolve()
    };
    running.set(id, i);
    update(id, 'loading');
    i.ready = mount(i, account).then(
      () => {
        if (running.get(id) === i) {
          update(id, 'active');
          // Script-owned styles can change the palette without adding a host link.
          if (!i.link && target.resumeGeneration !== undefined) paletteChanged();
        } else throw new DOMException('Cancelled', 'AbortError');
      },
      (e) => {
        if (running.get(id) === i) {
          failures.set(id, { target, stage: i.stage });
          release(i);
          // The directory can confirm this target before its early request settles.
          // A replacement or withdrawal has already removed the instance above.
          if (i.confirmed) start(account, i.confirmed);
          else update(id, 'failed');
        }
        throw e;
      }
    );
    void i.ready.catch(() => {});
  }
  function align(account: string, targets: Map<string, ExtensionTarget>) {
    for (const [id, i] of running) {
      const next = targets.get(id);
      if (!next || !sameTarget(i.target, next)) release(i);
      else if (i.target.resumeGeneration !== undefined && next.resumeGeneration === undefined)
        i.confirmed = next;
    }
    for (const [id, target] of targets) {
      if (running.has(id)) continue;
      // Identity restoration rebinds the same local selection. Only retry a failed
      // early mount once the directory has confirmed it, not on each rebind.
      const failed = failures.get(id)?.target;
      if (target.resumeGeneration !== undefined && failed && sameTarget(failed, target)) continue;
      start(account, target);
    }
    for (const id of status.value.keys())
      if (!targets.has(id)) {
        failures.delete(id);
        update(id);
      }
  }
  function clear() {
    for (const i of running.values()) release(i);
    failures.clear();
    status.value = new Map();
  }
  return {
    align,
    clear,
    status,
    failure: (id: string) => failures.get(id),
    instance: (id: string) => running.get(id)
  };
}
