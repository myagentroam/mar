import { computed, shallowRef } from 'vue';
import type { ExtensionTarget } from './extension-host.js';
import type { MiniAppSummary } from './mini-app-catalog-service.js';

export type LocalRelease = Pick<ExtensionTarget, 'appId' | 'snapshotId' | 'entry'> & {
  releaseGeneration: number;
};
export const extensionPaintKey = (account: string) => 'mar.extensionPaint.' + account;
function matches(t: LocalRelease, a: MiniAppSummary) {
  if (t.appId !== a.appId || !a.published?.extension) return false;
  if (t.snapshotId === a.publishedSnapshotId)
    return t.releaseGeneration === a.releaseGeneration && t.entry === a.published.extension.entry;
  const old = a.retainedExtension;
  return (
    !!old &&
    t.snapshotId === old.snapshotId &&
    t.releaseGeneration === old.releaseGeneration &&
    t.entry === old.entry
  );
}
export function publishedExtension(app: MiniAppSummary): LocalRelease {
  if (!app.publishedSnapshotId || !app.published?.extension || app.releaseGeneration === undefined)
    throw Error('UNAVAILABLE');
  return {
    appId: app.appId,
    snapshotId: app.publishedSnapshotId,
    entry: app.published.extension.entry,
    releaseGeneration: app.releaseGeneration
  };
}
/** Browser-local consent is the only activation source. Directory synchronization
 * can remove stale consent, never grant it or overwrite a newer tab's decision. */
export function createExtensionCatalog(refresh: () => void) {
  const selected = shallowRef<LocalRelease[]>([]);
  const directory = shallowRef<MiniAppSummary[]>([]);
  const resumed = shallowRef<LocalRelease[]>([]);
  const targets = computed(() =>
    selected.value.filter(
      (t) =>
        directory.value.some((a) => matches(t, a)) ||
        resumed.value.some(
          (r) =>
            r.appId === t.appId &&
            r.snapshotId === t.snapshotId &&
            r.releaseGeneration === t.releaseGeneration &&
            r.entry === t.entry
        )
    )
  );
  let key = '',
    paintKey = '';
  function baseline() {
    try {
      return key ? localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  }
  function read() {
    try {
      const raw: unknown = JSON.parse(baseline() ?? '[]');
      if (Array.isArray(raw))
        return raw
          .filter(
            (t) =>
              t &&
              typeof t.entry === 'string' &&
              typeof t.appId === 'string' &&
              typeof t.snapshotId === 'string' &&
              Number.isSafeInteger(t.releaseGeneration)
          )
          .map(({ appId, snapshotId, entry, releaseGeneration }): LocalRelease => ({
            appId,
            snapshotId,
            entry,
            releaseGeneration
          }));
    } catch {
      /* Ignore invalid or obsolete records. */
    }
    return [];
  }
  function write(next: LocalRelease[]) {
    if (!key) throw Error('NO_ACCOUNT');
    if (next.length) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
    // Safe launch has no palette observer to retire the previous selection's colors.
    try {
      localStorage.removeItem(paintKey);
    } catch {
      /* A missing color hint must not affect the saved selection. */
    }
  }
  function changed(e: StorageEvent) {
    if (e.key === key || e.key === null) {
      selected.value = read();
      refresh();
    }
  }
  function bind(account: string, resume = false) {
    window.removeEventListener('storage', changed);
    directory.value = [];
    const next = account ? 'mar.extensions.' + account : '';
    if (key !== next) resumed.value = [];
    key = next;
    paintKey = extensionPaintKey(account);
    selected.value = read();
    // Resumed paths have not yet been compared with the live directory. Keep
    // them inside the account's published resource route even for damaged storage.
    if (resume)
      resumed.value = selected.value.filter(
        (t) =>
          /^[a-z0-9-]+$/i.test(t.appId) &&
          /^[a-z0-9-]+$/i.test(t.snapshotId) &&
          t.entry.split('/').every((part) => part && part !== '.' && part !== '..')
      );
    if (key) window.addEventListener('storage', changed);
  }
  function sync(items: MiniAppSummary[], start: string | null) {
    if (!key) return;
    if (start !== baseline()) {
      refresh();
      return;
    }
    resumed.value = [];
    directory.value = items;
    const stored = read();
    const next = stored.filter((t) =>
      items.some(
        (a) =>
          matches(t, a) ||
          (a.appId === t.appId &&
            a.published?.extension &&
            a.publishedSnapshotId !== t.snapshotId &&
            // A missing or unverified release may be retried, but is not a runnable target.
            !a.retainedExtension)
      )
    );
    if (next.length !== stored.length) {
      try {
        write(next);
      } catch {
        /* Storage failure must not keep revoked code running. */
      }
    }
    selected.value = next;
  }
  function set(app: MiniAppSummary, enabled: boolean) {
    const next = read().filter((t) => t.appId !== app.appId);
    if (enabled) next.push(publishedExtension(app));
    write(next);
    selected.value = next;
  }
  return {
    bind,
    baseline,
    resumed,
    targets,
    restrict(visible: ReadonlyMap<string, MiniAppSummary>) {
      const revoked = targets.value.filter((target) => {
        const next = visible.get(target.appId);
        return (
          !next?.published?.extension ||
          (next.publishedSnapshotId === target.snapshotId && !matches(target, next))
        );
      });
      if (revoked.length) {
        const keep = (a: { appId: string }) => !revoked.some((t) => t.appId === a.appId);
        directory.value = directory.value.filter(keep);
        resumed.value = resumed.value.filter(keep);
      }
    },
    selected,
    sync,
    set,
    updateFor(app: MiniAppSummary): MiniAppSummary['extensionUpdate'] {
      const local = selected.value.find((t) => t.appId === app.appId);
      if (!local || !app.published?.extension || local.snapshotId === app.publishedSnapshotId)
        return;
      return {
        current: local.releaseGeneration,
        status:
          app.retainedExtension === undefined
            ? 'pending'
            : app.retainedExtension === null
              ? 'unavailable'
              : 'available'
      };
    },
    // The switch controls local consent. Only verified entries in targets can run.
    enabled: (app: MiniAppSummary) => selected.value.some((t) => t.appId === app.appId)
  };
}
