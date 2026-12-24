import { shallowRef } from 'vue';
import type { ExtensionTarget } from './extension-host.js';
import type { MiniAppSummary } from './mini-app-catalog-service.js';

type LocalRelease = Pick<ExtensionTarget, 'appId' | 'snapshotId' | 'entry'> & {
  releaseGeneration: number;
};
function matches(t: LocalRelease, a: MiniAppSummary) {
  return (
    t.appId === a.appId &&
    t.snapshotId === a.publishedSnapshotId &&
    t.releaseGeneration === a.releaseGeneration &&
    t.entry === a.published?.extension?.entry
  );
}
/** Browser-local consent is the only activation source. Directory synchronization
 * can remove stale consent, never grant it or overwrite a newer tab's decision. */
export function createExtensionCatalog(refresh: () => void) {
  const targets = shallowRef<LocalRelease[]>([]);
  let key = '';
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
    targets.value = next;
  }
  function changed(e: StorageEvent) {
    if (e.key === key || e.key === null) {
      targets.value = read();
      refresh();
    }
  }
  function bind(account: string) {
    window.removeEventListener('storage', changed);
    key = account ? 'mar.extensions.' + account : '';
    targets.value = read();
    if (key) window.addEventListener('storage', changed);
  }
  function sync(items: MiniAppSummary[], start: string | null) {
    if (!key) return;
    if (start !== baseline()) {
      refresh();
      return;
    }
    const stored = read();
    const next = stored.filter((t) => items.some((a) => matches(t, a)));
    if (next.length !== stored.length) {
      try {
        write(next);
      } catch {
        targets.value = next;
      }
    } else targets.value = next;
  }
  function set(app: MiniAppSummary, enabled: boolean) {
    const next = read().filter((t) => t.appId !== app.appId);
    if (enabled) {
      if (
        !app.publishedSnapshotId ||
        !app.published?.extension ||
        app.releaseGeneration === undefined
      )
        throw Error('UNAVAILABLE');
      next.push({
        appId: app.appId,
        snapshotId: app.publishedSnapshotId,
        entry: app.published.extension.entry,
        releaseGeneration: app.releaseGeneration
      });
    }
    write(next);
  }
  return {
    bind,
    baseline,
    targets,
    sync,
    set,
    enabled: (app: MiniAppSummary) => targets.value.some((t) => matches(t, app))
  };
}
