import { useInitialPalette, rememberExtensionPaint } from './extension-startup.js';
import type { LocalRelease } from './extension-catalog.js';
import {
  computed,
  inject,
  onBeforeUnmount,
  provide,
  shallowRef,
  watch,
  type InjectionKey,
  type Ref
} from 'vue';
import {
  createExtensionHost,
  type ExtensionTarget,
  type WorkbenchState
} from './extension-host.js';
import type { createMiniAppCatalogService, MiniAppSummary } from './mini-app-catalog-service.js';
import { miniAppsRoot } from './mini-app-runtime-client.js';
import { translate as t } from '../locale-preference-service.js';
import { MarMessageBox, useMessageBoxSignal } from '../message-box-service.js';
import { showMessage } from '../message-feedback-service.js';
import { errorMessage } from '../../util/error-presentation.js';

type Preview = ExtensionTarget & {
  instanceId: string;
  name: string;
  source: 'card' | 'agent';
};
const key: InjectionKey<ReturnType<typeof installExtensions>> = Symbol('extensions');
export const useExtensions = () => inject(key, null);
export const extensionsOff =
  typeof location !== 'undefined' &&
  new URLSearchParams(location.search).get('extensions') === 'off';
/** The page owns temporary overrides. They never mutate or serialize the formal list. */
export function installExtensions(
  catalog: ReturnType<typeof createMiniAppCatalogService>,
  account: Ref<string>,
  connection: () => string | undefined,
  state: Ref<WorkbenchState>,
  paletteChanged: () => void,
  identityReady?: Ref<boolean>
) {
  const host = createExtensionHost(state, paletteChanged, catalog, account);
  const active = new Map<string, Preview>(),
    pending = new Map<string, Preview>();
  const updates = new Map<string, LocalRelease>();
  const previews = shallowRef<Preview[]>([]);
  const safe = extensionsOff;
  let scope = '';
  const available = computed(() => !safe && !!account.value && !!connection());
  function publish() {
    previews.value = [...new Map([...active, ...pending]).values()];
  }
  function align() {
    if (!scope || safe) return;
    const wanted = new Map<string, ExtensionTarget>(
      catalog.extensions.targets.value.map((a) => [
        a.appId,
        catalog.extensions.resumed.value.length
          ? { ...a, resumeGeneration: a.releaseGeneration }
          : a
      ])
    );
    updates.forEach((t, id) => {
      if (
        catalog.apps.value.some(
          (a) =>
            a.appId === id &&
            a.publishedSnapshotId === t.snapshotId &&
            a.releaseGeneration === t.releaseGeneration &&
            a.extensionUpdate
        )
      )
        wanted.set(id, t);
      else updates.delete(id);
    });
    active.forEach((p, id) => wanted.set(id, p));
    host.align(scope, wanted);
  }
  const path = (p: Preview) => miniAppsRoot + '/' + p.appId + '/extension-preview/' + p.instanceId;
  function drop(p: Preview) {
    void catalog.http.request(path(p), { method: 'DELETE' }).catch(() => {});
  }
  function remove(test: (p: Preview) => boolean, restore = true) {
    let changed = false;
    for (const [id, p] of pending) if (test(p)) pending.delete(id);
    for (const [id, p] of active)
      if (test(p)) {
        active.delete(id);
        drop(p);
        changed = true;
      }
    publish();
    if (changed && restore) align();
  }
  const currentPreview = (id: string) => pending.get(id) ?? active.get(id);
  function stopPreview(id?: string, instanceId?: string) {
    if (instanceId && (!id || currentPreview(id)?.instanceId !== instanceId))
      throw Error('PREVIEW_CHANGED');
    remove((item) => !id || item.appId === id);
  }
  async function preview(
    appId: string,
    snapshotId: string,
    name: string,
    source: Preview['source'],
    bindingId?: string,
    requestId?: string,
    signal?: AbortSignal
  ) {
    const connectionId = connection();
    if (!connectionId || !available.value) throw Error('PREVIEW_UNAVAILABLE');
    const current = currentPreview(appId);
    if (current?.snapshotId === snapshotId) return tasks.get(current.instanceId) ?? current;
    const target: Preview = {
      appId,
      snapshotId,
      entry: '',
      name,
      instanceId: requestId ?? crypto.randomUUID(),
      source
    };
    // Cancellation owns this candidate only, never the version it was replacing.
    const cancel = () => remove((item) => item === target);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    // Release the command on exit even if admission or a dynamic import is still blocked.
    const retired = Promise.withResolvers<never>();
    const unwatch = watch(
      previews,
      () => {
        if (pending.get(appId) !== target && active.get(appId) !== target)
          retired.reject(new DOMException('PREVIEW_CHANGED', 'AbortError'));
      },
      { flush: 'sync' }
    );
    const ready = load(target, connectionId, retired.promise, bindingId).finally(() => {
      unwatch();
      tasks.delete(target.instanceId);
      signal?.removeEventListener('abort', cancel);
    });
    tasks.set(target.instanceId, ready);
    return ready;
  }
  const tasks = new Map<string, Promise<Preview>>();
  async function load(
    p: Preview,
    connectionId: string,
    retired: Promise<never>,
    bindingId?: string
  ) {
    const id = p.appId;
    pending.set(id, p);
    publish();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const admission = catalog.http
        .request<{ entry: string; name?: string }>(path(p), {
          method: 'POST',
          body: JSON.stringify({ bindingId, snapshotId: p.snapshotId, connectionId })
        })
        .finally(() => {
          if (pending.get(id) !== p) drop(p);
        });
      const data = await Promise.race([admission, retired]);
      if (pending.get(id) !== p) {
        drop(p);
        throw new DOMException('PREVIEW_CHANGED', 'AbortError');
      }
      p.entry = data.entry;
      p.name = data.name ?? p.name;
      const previous = active.get(id);
      pending.delete(id);
      active.set(id, p);
      publish();
      align();
      if (previous) drop(previous);
      const instance = host.instance(id)!;
      await Promise.race([
        instance.ready,
        retired,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('PREVIEW_TIMEOUT')), 30000);
        })
      ]);
      if (active.get(id) !== p) throw new DOMException('PREVIEW_CHANGED', 'AbortError');
      return p;
    } catch (error) {
      if (pending.get(id) === p) {
        pending.delete(id);
        drop(p);
        publish();
      }
      if (active.get(id) === p) remove((item) => item === p);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  const pageSignal = useMessageBoxSignal(account, connection);
  async function previewCard(appId: string, snapshotId: string, name: string) {
    if (!available.value) return showMessage(t('miniApps.previewUnavailable'), 'warning');
    const current = currentPreview(appId);
    if (
      current?.snapshotId === snapshotId ||
      (!current &&
        host.instance(appId)?.target.snapshotId === snapshotId &&
        host.status.value.get(appId) === 'active')
    )
      return showMessage(t('miniApps.alreadyRunning'), 'info');
    // The user confirmed replacing this instance, not a later Agent preview.
    const changed = new AbortController();
    const signal = AbortSignal.any([pageSignal(), changed.signal]);
    const unwatch = watch(
      previews,
      () => {
        if (currentPreview(appId) !== current) changed.abort();
      },
      { flush: 'sync' }
    );
    try {
      await MarMessageBox.confirm(
        t('miniApps.extensionRisk', { name }) + (current ? t('miniApps.replacePreview') : ''),
        t('miniApps.previewExtension'),
        { confirmButtonText: t('miniApps.startPreview'), signal }
      );
    } catch {
      return;
    } finally {
      unwatch();
    }
    if (signal.aborted) return;
    try {
      await preview(appId, snapshotId, name, 'card');
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError'))
        showMessage(errorMessage(e), 'error', e);
    }
  }
  // Mount a candidate in this tab only. Other tabs see it only after successful activation.
  async function update(app: MiniAppSummary, confirm: (signal: AbortSignal) => Promise<boolean>) {
    const id = app.appId;
    let candidate: ExtensionTarget | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await catalog.setExtension(app, true, confirm, async (target, signal) => {
        if (safe || currentPreview(id) || updates.has(id)) throw Error('UNAVAILABLE');
        candidate = target;
        updates.set(id, target);
        align();
        const instance = host.instance(id)!;
        await Promise.race([
          instance.ready,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Error('UPDATE_TIMEOUT')), 30000);
          })
        ]);
        signal.throwIfAborted();
        if (host.instance(id) !== instance) throw Error('RELEASE_CHANGED');
      });
    } finally {
      clearTimeout(timer);
      if (candidate && updates.get(id) === candidate) {
        updates.delete(id);
        align();
      }
    }
  }
  function reset(next: string) {
    scope = next;
    remove(() => true, false);
    updates.clear();
    host.clear();
    catalog.bind(next);
  }
  if (identityReady) {
    // Start the previous browser selection alongside identity restoration. The entry
    // request itself carries the account and generation; no second catalog or host.
    if (!safe && !identityReady.value) {
      try {
        scope = localStorage.getItem('mar.extensionAccount') ?? '';
      } catch {
        /* No continuity hint. */
      }
      if (/^[1-9]\d*$/.test(scope)) catalog.extensions.bind(scope, true);
      else scope = '';
    }
    watch(
      [account, identityReady],
      ([next, ready]) => {
        if (!ready) return;
        if (next && next === scope) catalog.bind(next);
        else reset(next);
        if (!safe) {
          try {
            if (next) localStorage.setItem('mar.extensionAccount', next);
            else localStorage.removeItem('mar.extensionAccount');
          } catch {
            /* Browsers can disable storage. */
          }
        }
      },
      { immediate: true, flush: 'sync' }
    );

    if (!safe)
      rememberExtensionPaint(
        account,
        catalog,
        host,
        () => !!previews.value.length || !!updates.size
      );
    useInitialPalette(account, catalog, host.status, safe, identityReady, true);
  } else watch(account, reset, { immediate: true, flush: 'sync' });
  watch(connection, () => remove(() => true), { flush: 'sync' });
  watch(catalog.extensions.targets, align, { immediate: true });
  watch(catalog.apps, (apps) => {
    if (!account.value || !catalog.synced.value) return;
    if (updates.size) align();
    remove((p) => !apps.some((a) => a.appId === p.appId && a.canManage));
  });
  onBeforeUnmount(() => reset(''));
  const api = {
    safe,
    available,
    state,
    previews,
    preview,
    update,
    previewCard,
    stopPreview,
    status: host.status,
    active: (id: string) => active.get(id),
    pending: (id: string) => pending.get(id),
    describe: () =>
      [...host.status.value].map(([appId, status]) => ({
        appId,
        status,
        ...(host.instance(appId)?.target ?? host.failure(appId)?.target),
        failureStage: host.failure(appId)?.stage,
        source: host.instance(appId)?.target.source ?? 'published'
      }))
  };
  provide(key, api);
  return api;
}
