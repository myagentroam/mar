// Shared release presentation and consent flow. Only the extension host activates updates;
// the catalog owns the approved selection for this account and browser.
import { ref } from 'vue';
import { miniAppSurface } from '@myagentroam/protocol';
import { useMiniAppCatalog, type MiniAppSummary } from './mini-app-catalog-service.js';
import { useExtensions } from './workbench-extensions.js';
import { translate as t } from '../locale-preference-service.js';
import { MarMessageBox } from '../message-box-service.js';
import { showMessage } from '../message-feedback-service.js';

export function useExtensionActions() {
  const catalog = useMiniAppCatalog();
  const extensions = useExtensions();
  const changing = ref(new Set<string>());
  async function toggleExtension(app: MiniAppSummary, enabled: boolean, update = false) {
    if (
      changing.value.has(app.appId) ||
      (update && (!app.extensionUpdate || updateDisabled(app.appId)))
    )
      return;
    changing.value.add(app.appId);
    try {
      const action = t(update ? 'miniApps.updateExtension' : 'miniApps.enableExtension');
      const confirm = (signal: AbortSignal) =>
        MarMessageBox.confirm(
          t('miniApps.enableRisk', {
            name: [app.published?.name ?? app.appId, app.published?.version]
              .filter(Boolean)
              .join(' ')
          }),
          action,
          { signal, confirmButtonText: action }
        ).then(
          () => true,
          () => false
        );
      const changed =
        update && extensions
          ? await extensions.update(app, confirm)
          : await catalog.setExtension(app, enabled, confirm);
      if (changed === false) showMessage(t('miniApps.releaseChanged'), 'warning');
    } catch (e) {
      showMessage(
        t(update ? 'miniApps.updateFailed' : 'miniApps.extensionStorageFailed'),
        'error',
        e
      );
    } finally {
      changing.value.delete(app.appId);
    }
  }
  function stateOf(id: string) {
    return extensions?.safe
      ? 'skipped'
      : extensions?.previews.value.some((p) => p.appId === id)
        ? 'previewing'
        : (extensions?.status.value.get(id) ?? 'loading');
  }
  function updateDisabled(id: string) {
    return !extensions || extensions.safe || stateOf(id) === 'previewing' || changing.value.has(id);
  }
  return { extensions, changing, toggleExtension, stateOf, updateDisabled };
}

export function releaseNotice(app: MiniAppSummary) {
  switch (app.extensionUpdate?.status) {
    case 'pending':
      return t('miniApps.versionPending');
    case 'unavailable':
      return t('miniApps.versionUnavailable');
  }
}
export function versions(app: MiniAppSummary) {
  const update = app.extensionUpdate;
  const latest = app.published?.version;
  const old = app.retainedExtension?.version;
  const same = !!update && old === latest;
  const label = (version: string | undefined, release: number | undefined) =>
    version && !same
      ? version
      : [version, release === undefined ? '—' : `#${release}`].filter(Boolean).join(' ');
  return {
    latest: label(latest, app.releaseGeneration),
    current: update ? label(old, update.current) : label(latest, app.releaseGeneration),
    caption:
      update && app.published && miniAppSurface(app.published)
        ? t('miniApps.appEntry') +
          ' ' +
          label(latest, app.releaseGeneration) +
          ' · ' +
          t('miniApps.currentExtension', { version: label(old, update.current) })
        : update
          ? t('miniApps.currentExtension', { version: label(old, update.current) })
          : label(latest, app.releaseGeneration)
  };
}
