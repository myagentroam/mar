import { createStoreClient } from './mini-app-store-client.js';
import {
  connectStandaloneMiniAppEvents,
  type createMiniAppLiveClient
} from './mini-app-live-client.js';
import { localizedMiniApp, type MiniAppManifest } from '@myagentroam/protocol';
import { currentLocale } from '../locale-preference-service.js';
import type { WorkbenchHttpService } from '../workbench-http-service.js';
import { ApiError } from '../../util/api-error.js';
import { createMiniAppLocalStorage } from './mini-app-local-storage.js';
import { mountMiniAppFrame } from './mini-app-frame-host.js';

interface MiniAppAdmission {
  storeRevision?: number;
  icon?: string;
  surface: 'standalone' | 'widget';
  runtimeId: string;
  credential: string;
  expiresAt: number;
  bridgeId: string;
  entry: string;
  userId: string;
  appId: string;
  snapshotId: string;
  manifest: MiniAppManifest;
  mode: 'published' | 'preview' | 'share';
}
export const miniAppsRoot = '/api/experimental/apps';
const storage = createMiniAppLocalStorage({
  preferences: () => localStorage,
  drafts: () => sessionStorage,
  maxDraftKeys: 4,
  maxValueBytes: 2 * 1024 * 1024
});
export async function requestMiniAppPreview(
  http: Pick<WorkbenchHttpService, 'request'>,
  appId: string,
  snapshotId: string,
  surface?: 'widget' | 'standalone'
) {
  const result = await http.request<{ url: string }>(miniAppsRoot + '/' + appId + '/preview', {
    method: 'POST',
    body: JSON.stringify({ snapshotId, surface })
  });
  return result.url;
}
export function consumeMiniAppPreviewToken() {
  if (!location.hash.startsWith('#preview=')) return;
  const token = location.hash.slice(9);
  history.replaceState(history.state, '', location.pathname + location.search);
  return token;
}

/** Only the trusted host sees the runtime credential. The SDK supplies method
 * arguments, never a path, identity, HTTP verb or arbitrary headers. */
export async function openMiniAppRuntime(
  http: Pick<WorkbenchHttpService, 'request'>,
  container: HTMLElement,
  options: {
    appId: string;
    share?: { shareId: string; password: string | undefined } | undefined;
    preview?: string | undefined;
    surface: 'standalone' | 'widget';
    title: string;
    hash?: string;
    embedded?: boolean;
    focusFrom: Element | null;
    dismiss?: () => void;
    onReady?: () => void;
    live?: ReturnType<typeof createMiniAppLiveClient>;
    onFailure: (code: string) => void;
  }
) {
  const run = await http.request<MiniAppAdmission>(`${miniAppsRoot}/${options.appId}/runtime`, {
    method: 'POST',
    body: JSON.stringify(
      options.share ?? (options.preview ? { token: options.preview } : { surface: options.surface })
    )
  });
  run.manifest = localizedMiniApp(run.manifest, currentLocale());
  const base = `/api/experimental/app-runtime/${run.runtimeId}`;
  const lifetime = new AbortController();
  let timer: number | undefined,
    expiresAt = run.expiresAt;
  function request<T>(path: string, init: RequestInit = {}) {
    return http.request<T>(base + path, {
      ...init,
      headers: { 'x-mar-app-runtime': run.credential },
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)])
    });
  }
  const store = createStoreClient((suffix, init) => request('/data' + suffix, init));
  function expire() {
    if (lifetime.signal.aborted) return;
    dispose();
    options.onFailure('APP_RUNTIME_EXPIRED');
  }
  async function remote(method: string, key: string, args: Record<string, unknown>) {
    if (typeof key !== 'string') throw Error('INVALID_KEY');
    try {
      switch (method) {
        case 'agent.send':
          return await request('/agent', { method: 'POST', body: JSON.stringify(args) });
        case 'agent.get':
          return await request('/agent?requestId=' + encodeURIComponent(key));
        case 'config.get':
          return (await request<{ value: unknown }>('/config?key=' + encodeURIComponent(key)))
            .value;
        case 'store.define':
          return await store.collection(key).define(args.input as Record<string, unknown>);
        case 'store.query':
          return await store.collection(key).query(args.input as Record<string, unknown>);
        case 'store.usage':
          return await store.usage();
        case 'store.batch':
          return await store.batch(args.input);
        case 'store.changes':
          return await store.changes(args.input);
        case 'store.getMany':
          return await store.getMany(args.input);
        case 'store.get':
          return await store.get(key);
        case 'store.list':
          return await store.list(key, args);
        case 'store.set':
          return await store.set(key, args.value, args);
        case 'store.delete':
          return await store.delete(key, args);
        default:
          throw Error('UNSUPPORTED_OPERATION');
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === 'APP_RUNTIME_EXPIRED') expire();
      throw error;
    }
  }
  const local = storage.open({
    userId: run.userId,
    appId: run.appId,
    ...(options.share
      ? { source: 'share' as const, shareId: options.share.shareId }
      : run.mode === 'preview'
        ? ({ source: 'preview', snapshotId: run.snapshotId } as const)
        : ({ source: 'published' } as const))
  });
  const title = run.manifest.name ?? run.manifest.shortName ?? options.title;
  const standalone = !options.embedded && run.surface === 'standalone';
  const frame = mountMiniAppFrame(container, {
    focusFrom: options.focusFrom,
    dismiss: options.dismiss,
    onReady: options.onReady,
    feedback: async (kind, value, signal) => {
      const { presentMiniAppFeedback } = await import('../../mini-apps/mini-app-feedback.js');
      return presentMiniAppFeedback(
        kind,
        value as Parameters<typeof presentMiniAppFeedback>[1],
        title,
        signal,
        container
      );
    },
    open(value) {
      if (
        !value ||
        typeof value !== 'object' ||
        Object.keys(value).length !== 1 ||
        !('path' in value) ||
        typeof value.path !== 'string' ||
        !/^#\/[^\s#]*$/u.test(value.path)
      )
        throw Error('INVALID_PATH');
      if (!run.manifest.app) throw Error('APP_ENTRY_UNAVAILABLE');
      if (standalone) {
        if (location.hash !== value.path) location.hash = value.path;
        return { status: 'navigated' };
      }
      if (run.mode === 'preview' && !options.embedded) throw Error('PREVIEW_REOPEN_REQUIRED');
      const path =
        '/apps/' +
        run.appId +
        '/' +
        (run.mode === 'preview' ? 'snapshots/' + run.snapshotId + '/' : '') +
        value.path;
      if (navigator.userActivation.isActive) {
        const popup = window.open('about:blank', '_blank');
        if (popup) {
          popup.opener = null;
          popup.location.replace(path);
          return { status: 'requested' };
        }
      }
      let link = container.querySelector<HTMLAnchorElement>('a[data-mini-app-target]');
      if (!link) {
        link = document.createElement('a');
        link.dataset.miniAppTarget = '';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        container.prepend(link);
      }
      link.href = path;
      link.textContent = title + ' ↗';
      return { status: 'linkShown' };
    },
    title,
    entry:
      run.entry +
      (run.surface === 'standalone' && options.hash?.startsWith('#/') ? options.hash : ''),
    bridgeId: run.bridgeId,
    context: {
      surface: run.surface,
      mode: run.mode === 'preview' ? 'preview' : 'published',
      apiRevision: run.manifest.apiRevision,
      storeRevision: run.storeRevision ?? 1,
      canDefineCollections: run.mode === 'published'
    },
    local,
    onFailure: options.onFailure,
    remote
  });
  if (standalone)
    window.addEventListener(
      'hashchange',
      () => {
        if (!location.hash || location.hash.startsWith('#/')) frame.navigate(location.hash);
      },
      { signal: lifetime.signal }
    );
  let visible = true;
  let needsSync = false;
  const unsubscribe = options.live
    ? options.live.subscribe(run.appId, (event) => {
        if (event.type === 'receipt' && !run.manifest.chat) return;
        if (visible) frame.notify(event);
        else needsSync = true;
      })
    : connectStandaloneMiniAppEvents(base + '/live', run.credential, frame.notify, expire);
  function schedule(delay: number) {
    clearTimeout(timer);
    timer = window.setTimeout(renew, Math.max(0, delay));
  }
  function scheduleRenewal() {
    const remaining = expiresAt - Date.now();
    // The final two minutes of a share cannot be extended beyond the grant.
    schedule(visible && remaining > 120000 ? remaining - 120000 : remaining);
  }
  async function renew() {
    if (lifetime.signal.aborted) return;
    if (Date.now() >= expiresAt) {
      expire();
      return;
    }
    if (!visible) {
      scheduleRenewal();
      return;
    }
    try {
      const result = await request<{ expiresAt: number }>('/renew', { method: 'POST' });
      if (lifetime.signal.aborted) return;
      expiresAt = result.expiresAt;
      scheduleRenewal();
    } catch (error) {
      if (lifetime.signal.aborted) return;
      if (error instanceof ApiError && error.code === 'APP_RUNTIME_EXPIRED') expire();
      else schedule(Math.min(15000, expiresAt - Date.now()));
    }
  }
  function dispose() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    unsubscribe();
    clearTimeout(timer);
    container.querySelector('a[data-mini-app-target]')?.remove();
    frame.revoke();
    void http
      .request(base, {
        method: 'DELETE',
        headers: { 'x-mar-app-runtime': run.credential },
        keepalive: true
      })
      .catch(() => {
        /* Expiry bounds the lease if the page has already gone away. */
      });
  }
  scheduleRenewal();
  return {
    userId: run.userId,
    surface: run.surface,
    manifest: run.manifest,
    icon: run.icon,
    snapshotId: run.snapshotId,
    reusable: () => expiresAt > Date.now() && frame.reusable(),
    setVisible(value: boolean, focusFrom: Element | null = null) {
      if (lifetime.signal.aborted || visible === value) return;
      visible = value;
      frame.setVisible(visible, focusFrom);
      if (visible && needsSync) {
        needsSync = false;
        frame.notify({ type: 'resync' });
      }
      // Hidden widgets expire naturally. Resume renewal if reopened near expiry.
      if (visible && expiresAt - Date.now() <= 120000) schedule(0);
      else scheduleRenewal();
    },
    revoke: dispose,
    async close() {
      await frame.close();
      dispose();
    }
  };
}
