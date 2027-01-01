import { showMessage } from '../message-feedback-service.js';
import { isAccessDenied } from '../../util/api-error.js';
import { downloadResource } from '../file-download-action.js';
import { createMiniAppLiveClient } from './mini-app-live-client.js';
import { computed, ref, shallowRef, inject, type InjectionKey } from 'vue';
import {
  createExtensionCatalog,
  publishedExtension,
  type LocalRelease
} from './extension-catalog.js';
import { localizedMiniApp, miniAppSurface, type MiniAppManifest } from '@myagentroam/protocol';
import {
  organizationCascaderOptions,
  organizationPath,
  type OrganizationSummary
} from '../organization-label.js';
import { currentLocale, translate as t } from '../locale-preference-service.js';
import type { WorkbenchHttpService } from '../workbench-http-service.js';
import { miniAppsRoot as root, requestMiniAppPreview } from './mini-app-runtime-client.js';
type RetainedExtension = Omit<LocalRelease, 'appId'> & { version?: string };
export interface MiniAppSummary {
  appId: string;
  activeShares: number;
  indicator: { text?: string; status?: string; title?: string } | null;
  organizationId: number | null;
  canManage: boolean;
  canShare: boolean;
  personalEnabled: boolean | null;
  draftSnapshotId: string;
  publishedSnapshotId: string | null;
  draft: MiniAppManifest;
  published: MiniAppManifest | null;
  enabled: boolean;
  releaseGeneration?: number;
  extensionEnabled?: boolean;
  retainedExtension?: RetainedExtension | null;
  extensionUpdate?:
    { current: number; status: 'pending' | 'unavailable' | 'available' } | undefined;
  pinOrder: number | null;
}
export function miniAppUrl(app: MiniAppSummary) {
  return `/apps/${app.appId}/`;
}
/** One list for the launcher, pinned entries and management. A mutation never
 * patches an older list response into a newer view. */
export function createMiniAppCatalogService(http: Pick<WorkbenchHttpService, 'request'>) {
  const directory = shallowRef<OrganizationSummary[]>([]);
  // An empty verified directory permits personal imports; an unknown one does not.
  const destinations = shallowRef<OrganizationSummary[]>();
  const managed = computed(() => destinations.value?.map(({ id }) => id) ?? []);
  const managedOptions = computed(() => organizationCascaderOptions(destinations.value ?? []));
  const destinationsReady = computed(() => destinations.value !== undefined);
  const enterprise = computed(
    () => directory.value.length > 0 || records.value.some((a) => a.organizationId !== null)
  );
  const ownerLabel = (id: number | null) =>
    id === null
      ? t('miniApps.personal')
      : organizationPath(directory.value, id) || t('miniApps.organization');
  const previewGeneration = ref(0);
  const records = shallowRef<MiniAppSummary[]>([]);
  const apps = computed(() => {
    const locale = currentLocale();
    return records.value.map((app) => ({
      ...app,
      extensionEnabled: extensions.enabled(app),
      extensionUpdate: extensions.updateFor(app),
      draft: localizedMiniApp(app.draft, locale),
      published: app.published && localizedMiniApp(app.published, locale)
    }));
  });
  const loading = ref(false),
    error = shallowRef<unknown>(),
    pendingWrites = ref(0);
  const busy = computed(() => pendingWrites.value > 0);
  // Account preferences can outlive the settings pane that submitted them.
  const pendingPreferences = ref(new Set<string>());
  let generation = 0;
  const extensions = createExtensionCatalog(reconcile);
  const synced = ref(false);
  // A retained list can render offline, but cannot reactivate native shortcuts.
  const fresh = ref(false);
  let transport = 0;
  let account = '';
  let consent = new AbortController();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  function bind(accountId: string) {
    ++generation;
    clearTimeout(retry);
    consent.abort();
    consent = new AbortController();
    account = accountId;
    needsDirectory = false;
    pendingWrites.value = 0;
    pendingPreferences.value = new Set();
    fresh.value = false;
    synced.value = false;
    records.value = [];
    directory.value = [];
    destinations.value = undefined;
    loading.value = false;
    error.value = undefined;
    extensions.bind(accountId);
    if (accountId) void refresh();
  }
  // Import destinations are also needed when management opens with an empty catalog.
  let needsDirectory = false;
  async function refreshManagement(manual = false) {
    needsDirectory = true;
    await readDirectory(manual ? 'manual' : 'initial');
  }
  async function refreshPersonal() {
    // Refresh visible organization names, never fetch import destinations for a personal-only list.
    if (records.value.some((app) => app.published && app.organizationId != null))
      needsDirectory = true;
    await readDirectory('manual');
  }
  function reconcile() {
    return readDirectory('background');
  }
  function refresh() {
    return readDirectory('initial');
  }
  async function readDirectory(mode: 'initial' | 'manual' | 'background') {
    clearTimeout(retry);
    const start = extensions.baseline();
    const current = ++generation;
    const connection = transport;
    loading.value = mode !== 'background';
    let listReceived = false;
    try {
      const response = await http.request<{ items: MiniAppSummary[] }>(root);
      if (current !== generation) return;
      // Revoke removed entries before waiting on historical metadata. Keep previously
      // verified targets mounted during refresh; a partial directory never grants access.
      const visible = new Map(response.items.map((app) => [app.appId, app]));
      // The app can stay visible through a use grant after management is lost.
      // Invalidate destinations before waiting for retained extension metadata.
      if (
        destinations.value &&
        (records.value.some(
          (app) => app.organizationId != null && app.canManage && !visible.get(app.appId)?.canManage
        ) ||
          response.items.some(
            (app) =>
              app.organizationId != null &&
              app.canManage !== managed.value.includes(app.organizationId)
          ))
      ) {
        destinations.value = undefined;
        needsDirectory = true;
      }
      listReceived = true;
      records.value = response.items;
      synced.value = true;
      fresh.value = connection === transport;
      extensions.restrict(visible);
      const lookups = await Promise.allSettled(
        extensions.selected.value.map(async (target) => {
          const app = visible.get(target.appId);
          if (!app?.published?.extension || app.publishedSnapshotId === target.snapshotId) return;
          const { release } = await http.request<{ release: RetainedExtension | null }>(
            `${root}/${encodeURIComponent(target.appId)}/extension-releases/${encodeURIComponent(target.snapshotId)}`,
            { signal: AbortSignal.timeout(10000) }
          );
          if (current === generation) app.retainedExtension = release;
        })
      );
      if (current === generation) {
        extensions.sync(response.items, start);
        const failed = lookups.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
        delay = 1000;
        if (
          needsDirectory ||
          response.items.some(
            (app) =>
              app.organizationId != null &&
              !directory.value.some((org) => org.id === app.organizationId)
          )
        ) {
          needsDirectory = true;
          const scope = await http.request<{ managed: number[]; directory: OrganizationSummary[] }>(
            root + '/organizations'
          );
          if (current !== generation) return;
          needsDirectory = false;
          directory.value = scope.directory;
          // Scope and directory are read separately. Never default to a missing organization
          // or offer a label visible only through a grant.
          const byId = new Map(scope.directory.map((org) => [org.id, org]));
          destinations.value = scope.managed.flatMap((id) => byId.get(id) ?? []);
        }
        error.value = undefined;
      }
    } catch (e) {
      if (current !== generation) return;
      if (isAccessDenied(e) && !listReceived) {
        records.value = [];
        synced.value = false;
        extensions.restrict(new Map());
        // Recovery must revalidate previously loaded destinations even for an empty app list.
        if (destinations.value !== undefined) needsDirectory = true;
      }
      // A failed scope refresh cannot authorize a destination from an older response.
      if (needsDirectory) {
        destinations.value = undefined;
        directory.value = [];
      }
      // A dependency failure still needs local recovery, even when the app list is valid.
      if (!synced.value || listReceived) error.value = e;
      else if (mode === 'manual' && !error.value)
        showMessage(t('common.refreshFailed'), 'error', e);
      if (account && !(e instanceof Error && e.name === 'AbortError')) {
        retry = setTimeout(reconcile, delay);
        delay = Math.min(delay * 2, 60000);
      }
    } finally {
      if (current === generation) loading.value = false;
    }
  }
  async function change(path: string, init: RequestInit, removedId?: string) {
    // Busy is a UI projection, not a successful response. Each submitted
    // operation must observe its own server result, including conflicts.
    // A refresh changes generation, but only rebinding invalidates the account lifetime.
    const { signal } = consent;
    pendingWrites.value++;
    try {
      await http.request(root + path, init);
      if (removedId && !signal.aborted) {
        records.value = records.value.filter((app) => app.appId !== removedId);
        extensions.restrict(new Map(records.value.map((app) => [app.appId, app])));
      }
    } finally {
      if (!signal.aborted) {
        // Preference switches need the confirmed projection; explicit writes report their own result.
        if (init.method === 'PATCH') await refresh();
        else void reconcile();
        if (!signal.aborted) pendingWrites.value--;
      }
    }
  }
  function prefer(
    app: MiniAppSummary,
    patch: { enabled?: boolean | null; pinOrder?: number | null }
  ) {
    return change('/' + app.appId + '/preferences', {
      method: 'PATCH',
      body: JSON.stringify(patch)
    });
  }
  const launchable = computed(() =>
    apps.value.filter((a) => a.enabled && a.published && miniAppSurface(a.published))
  );
  const pins = computed(() =>
    launchable.value.filter((a) => a.pinOrder !== null).sort((a, b) => a.pinOrder! - b.pinOrder!)
  );
  const draftSource = (app: MiniAppSummary) =>
    root + '/' + app.appId + '/snapshots/' + app.draftSnapshotId + '/source';
  return {
    bind,
    extensions,
    synced,
    fresh,
    disconnected() {
      transport++;
      fresh.value = false;
    },
    live: createMiniAppLiveClient(reconcile),
    previewGeneration,
    apps,
    loading,
    error,
    busy,
    refresh,
    reconcile,
    launchable,
    pins,
    http,
    managed,
    managedOptions,
    destinationsReady,
    enterprise,
    ownerLabel,
    refreshManagement: () => refreshManagement(),
    reloadManagement: () => refreshManagement(true),
    refreshPersonal,
    pendingPreferences,
    importZip(
      file: File,
      app?: MiniAppSummary,
      organizationId?: number,
      creationId = crypto.randomUUID()
    ) {
      return change(
        app
          ? `/${app.appId}/snapshots?expectedDraftSnapshotId=${app.draftSnapshotId}`
          : `?creationId=${creationId}${organizationId ? '&organizationId=' + organizationId : ''}`,
        { method: 'POST', headers: { 'content-type': 'application/zip' }, body: file }
      );
    },
    release(app: MiniAppSummary, action: 'publish' | 'unpublish' | 'discard-draft') {
      return change(`/${app.appId}/${action}`, {
        method: 'POST',
        body: JSON.stringify({
          snapshotId: app.draftSnapshotId,
          expectedPublishedSnapshotId: app.publishedSnapshotId
        })
      });
    },
    togglePin(app: MiniAppSummary) {
      return prefer(app, {
        pinOrder: app.pinOrder === null ? (pins.value.at(-1)?.pinOrder ?? -1) + 1 : null
      });
    },
    prefer,
    // Bind the decision before opening the dialog, not after the user answers it.
    async setExtension(
      app: MiniAppSummary,
      enabled: boolean,
      confirm: (signal: AbortSignal) => Promise<boolean>,
      activate?: (target: LocalRelease, signal: AbortSignal) => Promise<void>
    ) {
      if (!enabled) {
        extensions.set(app, false);
        return true;
      }
      const { signal } = consent;
      const before = extensions.baseline();
      if (!account || !(await confirm(signal)) || signal.aborted) return;
      const reviewed = (a: MiniAppSummary) =>
        a.appId === app.appId &&
        a.publishedSnapshotId === app.publishedSnapshotId &&
        a.releaseGeneration === app.releaseGeneration &&
        !!a.published?.extension;
      const { items } = await http.request<{ items: MiniAppSummary[] }>(root);
      if (signal.aborted) return;
      const current = items.find(reviewed);
      // A later directory refresh can win the race with this request.
      if (!current || !records.value.some(reviewed) || extensions.baseline() !== before) {
        void refresh();
        return false;
      }
      if (activate) {
        await activate(publishedExtension(current), signal);
        if (signal.aborted || before !== extensions.baseline() || !records.value.some(reviewed))
          return false;
      }
      extensions.set(current, true);
      return true;
    },
    remove(app: MiniAppSummary) {
      return change('/' + app.appId, { method: 'DELETE' }, app.appId);
    },
    async preview(app: MiniAppSummary, surface?: 'standalone' | 'widget') {
      return requestMiniAppPreview(http, app.appId, app.draftSnapshotId, surface);
    },
    download(app: MiniAppSummary, scope: 'draft' | 'published') {
      let url: string;
      let filename = 'mini-app.zip';
      if (scope === 'published') {
        if (!app.published || !app.publishedSnapshotId) return;
        url = root + '/' + app.appId + '/published/' + app.publishedSnapshotId + '/source';
        const { name, shortName, version } = app.published;
        const stem = [name || shortName || app.appId, version]
          .filter(Boolean)
          .join('-')
          .replace(/[\\/:*?"<>|\p{Cc}]/gu, '_');
        filename = stem + '.zip';
      } else url = draftSource(app);
      return downloadResource(['mini-app', url], filename, { url, accept: 'application/zip' });
    },
    async draftFile(app: MiniAppSummary) {
      const bytes = await http.request<ArrayBuffer>(draftSource(app), {
        responseType: 'arrayBuffer'
      });
      return new File([bytes], (app.draft.name ?? app.appId) + '.zip', { type: 'application/zip' });
    }
  };
}
export const MINI_APP_CATALOG: InjectionKey<ReturnType<typeof createMiniAppCatalogService>> =
  Symbol('mini-app-catalog');
export function useMiniAppCatalog() {
  return inject(MINI_APP_CATALOG)!;
}
