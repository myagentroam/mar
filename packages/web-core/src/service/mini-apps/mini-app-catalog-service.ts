import { createMiniAppLiveClient } from './mini-app-live-client.js';
import { computed, ref, shallowRef, inject, type InjectionKey } from 'vue';
import { localizedMiniApp, type MiniAppManifest } from '@myagentroam/protocol';
import { organizationPath, type OrganizationSummary } from '../organization-label.js';
import { currentLocale, translate as t } from '../locale-preference-service.js';
import type { WorkbenchHttpService } from '../workbench-http-service.js';
import { miniAppsRoot as root, requestMiniAppPreview } from './mini-app-runtime-client.js';
export interface MiniAppSummary {
  appId: string;
  activeShares: number;
  indicator: { text?: string; status?: string; title?: string } | null;
  organizationId: number | null;
  canManage: boolean;
  canShare: boolean;
  members: boolean;
  personalEnabled: boolean | null;
  draftSnapshotId: string;
  publishedSnapshotId: string | null;
  draft: MiniAppManifest;
  published: MiniAppManifest | null;
  enabled: boolean;
  pinOrder: number | null;
}
export function miniAppUrl(app: MiniAppSummary) {
  return `/apps/${app.appId}/`;
}
/** One list for the launcher, pinned entries and management. A mutation never
 * patches an older list response into a newer view. */
export function createMiniAppCatalogService(http: Pick<WorkbenchHttpService, 'request'>) {
  const directory = shallowRef<OrganizationSummary[]>([]);
  const managed = shallowRef<number[]>([]);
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
      draft: localizedMiniApp(app.draft, locale),
      published: app.published && localizedMiniApp(app.published, locale)
    }));
  });
  const loading = ref(false),
    error = shallowRef<unknown>(),
    pendingWrites = ref(0);
  const busy = computed(() => pendingWrites.value > 0);
  let generation = 0;
  // Import destinations are also needed when management opens with an empty catalog.
  let needsDirectory = false;
  async function refreshManagement() {
    needsDirectory = true;
    await refresh();
  }
  async function refresh() {
    const current = ++generation;
    loading.value = true;
    try {
      const response = await http.request<{ items: MiniAppSummary[] }>(root);
      if (current === generation) {
        records.value = response.items;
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
          managed.value = scope.managed;
        }
        error.value = undefined;
      }
    } catch (e) {
      if (current !== generation) return;
      // A failed scope refresh cannot authorize a destination from an older response.
      if (needsDirectory) {
        managed.value = [];
        directory.value = [];
      }
      error.value = e;
    } finally {
      if (current === generation) loading.value = false;
    }
  }
  async function change(path: string, init: RequestInit) {
    // Busy is a UI projection, not a successful response. Each submitted
    // operation must observe its own server result, including conflicts.
    pendingWrites.value++;
    try {
      await http.request(root + path, init);
    } finally {
      await refresh();
      pendingWrites.value--;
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
  const launchable = computed(() => apps.value.filter((a) => a.enabled && a.published));
  const pins = computed(() =>
    launchable.value.filter((a) => a.pinOrder !== null).sort((a, b) => a.pinOrder! - b.pinOrder!)
  );
  const source = (app: MiniAppSummary) =>
    root + '/' + app.appId + '/snapshots/' + app.draftSnapshotId + '/source';
  return {
    live: createMiniAppLiveClient(refresh),
    previewGeneration,
    apps,
    loading,
    error,
    busy,
    refresh,
    launchable,
    pins,
    http,
    managed,
    enterprise,
    ownerLabel,
    refreshManagement,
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
    release(
      app: MiniAppSummary,
      action: 'publish' | 'unpublish' | 'discard-draft',
      audience?: 'members' | 'managers'
    ) {
      return change(`/${app.appId}/${action}`, {
        method: 'POST',
        body: JSON.stringify({
          snapshotId: app.draftSnapshotId,
          expectedPublishedSnapshotId: app.publishedSnapshotId,
          audience,
          expectedAudience:
            audience && app.organizationId && app.publishedSnapshotId
              ? app.members
                ? 'members'
                : 'managers'
              : undefined
        })
      });
    },
    togglePin(app: MiniAppSummary) {
      return prefer(app, {
        pinOrder: app.pinOrder === null ? (pins.value.at(-1)?.pinOrder ?? -1) + 1 : null
      });
    },
    prefer,
    remove(app: MiniAppSummary) {
      return change('/' + app.appId, { method: 'DELETE' });
    },
    async preview(app: MiniAppSummary, surface: 'standalone' | 'widget' = 'standalone') {
      return requestMiniAppPreview(http, app.appId, app.draftSnapshotId, surface);
    },
    source,
    async draftFile(app: MiniAppSummary) {
      const bytes = await http.request<ArrayBuffer>(source(app), { responseType: 'arrayBuffer' });
      return new File([bytes], (app.draft.name ?? app.appId) + '.zip', { type: 'application/zip' });
    }
  };
}
export const MINI_APP_CATALOG: InjectionKey<ReturnType<typeof createMiniAppCatalogService>> =
  Symbol('mini-app-catalog');
export function useMiniAppCatalog() {
  return inject(MINI_APP_CATALOG)!;
}
