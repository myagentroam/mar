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
import type { createMiniAppCatalogService } from './mini-app-catalog-service.js';
import { miniAppsRoot } from './mini-app-runtime-client.js';
import { translate as t } from '../locale-preference-service.js';
import { MarMessageBox } from '../message-box-service.js';
import { showMessage } from '../message-feedback-service.js';
import { errorMessage } from '../../util/error-presentation.js';

type Preview = ExtensionTarget & {
  instanceId: string;
  name: string;
  source: 'card' | 'agent';
  bindingId?: string | undefined;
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
  paletteChanged: () => void
) {
  const host = createExtensionHost(state, paletteChanged);
  const active = new Map<string, Preview>(),
    pending = new Map<string, Preview>();
  const previews = shallowRef<Preview[]>([]);
  const safe = extensionsOff;
  const available = computed(() => !safe && !!account.value && !!connection());
  function publish() {
    previews.value = [...new Map([...active, ...pending]).values()];
  }
  function align() {
    const scope = account.value;
    if (!scope || safe) return;
    const wanted = new Map<string, ExtensionTarget>(
      catalog.extensions.targets.value.map((a) => [a.appId, a])
    );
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
  function stopCard(id?: string) {
    remove((p) => p.source === 'card' && (!id || id === p.appId));
  }
  function stopAgent(id?: string, instance?: string) {
    const p = id && (active.get(id) ?? pending.get(id));
    if (p && (p.source !== 'agent' || p.instanceId !== instance)) throw Error('PREVIEW_CHANGED');
    remove((item) => item.source === 'agent' && (!id || item.instanceId === instance));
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
    const current = pending.get(appId) ?? active.get(appId);
    if (current && current.source !== source) throw Error('PREVIEW_BUSY');
    if (current?.snapshotId === snapshotId) return tasks.get(current.instanceId) ?? current;
    const target: Preview = {
      bindingId,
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
    const ready = load(target, connectionId).finally(() =>
      signal?.removeEventListener('abort', cancel)
    );
    tasks.set(target.instanceId, ready);
    return ready;
  }
  const tasks = new Map<string, Promise<Preview>>();
  async function load(p: Preview, connectionId: string) {
    const id = p.appId;
    pending.set(id, p);
    publish();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const data = await catalog.http.request<{ entry: string; name?: string }>(path(p), {
        method: 'POST',
        body: JSON.stringify({ bindingId: p.bindingId, snapshotId: p.snapshotId, connectionId })
      });
      if (pending.get(id) !== p) {
        drop(p);
        throw new DOMException('Cancelled', 'AbortError');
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
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('PREVIEW_TIMEOUT')), 30000);
        })
      ]);
      if (active.get(id) !== p) throw new DOMException('Cancelled', 'AbortError');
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
      tasks.delete(p.instanceId);
    }
  }
  async function previewCard(appId: string, snapshotId: string, name: string) {
    if (!available.value) return showMessage(t('miniApps.previewUnavailable'), 'warning');
    const current = pending.get(appId) ?? active.get(appId);
    if (current?.source === 'agent') return showMessage(t('miniApps.previewBusy'), 'warning');
    if (
      current?.snapshotId === snapshotId ||
      (!current &&
        host.instance(appId)?.target.snapshotId === snapshotId &&
        host.status.value.get(appId) === 'active')
    )
      return showMessage(t('miniApps.alreadyRunning'), 'info');
    const scope = account.value,
      connectionId = connection();
    try {
      await MarMessageBox.confirm(
        t('miniApps.extensionRisk', { name }) + (current ? t('miniApps.replacePreview') : ''),
        t('miniApps.previewExtension'),
        { confirmButtonText: t('miniApps.startPreview') }
      );
    } catch {
      return;
    }
    if (scope !== account.value || connectionId !== connection()) return;
    try {
      await preview(appId, snapshotId, name, 'card');
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError'))
        showMessage(errorMessage(e), 'error', e);
    }
  }
  function reset(scope: string) {
    remove(() => true, false);
    host.clear();
    catalog.bind(scope);
  }
  watch(account, reset, { immediate: true, flush: 'sync' });
  watch(connection, () => remove(() => true), { flush: 'sync' });
  watch(catalog.extensions.targets, align, { immediate: true });
  watch(catalog.apps, (apps) => {
    if (!account.value || !catalog.synced.value) return;
    remove((p) => !apps.some((a) => a.appId === p.appId && a.canManage));
  });
  onBeforeUnmount(() => reset(''));
  const api = {
    safe,
    available,
    state,
    previews,
    preview,
    previewCard,
    stopCard,
    stopAgent,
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
