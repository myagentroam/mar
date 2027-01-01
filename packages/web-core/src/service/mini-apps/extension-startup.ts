import { onScopeDispose, watchPostEffect, type Ref } from 'vue';
import { tryResolvedColorToHex } from '../../util/theme-palette.js';
import { paletteRevision, notifyPaletteChange } from '../theme-preference-service.js';
import type { createMiniAppCatalogService } from './mini-app-catalog-service.js';
import { extensionPaintKey } from './extension-catalog.js';
import type { createExtensionHost } from './extension-host.js';

type Catalog = ReturnType<typeof createMiniAppCatalogService>;
type Host = ReturnType<typeof createExtensionHost>;

/** A module may install its own stylesheet during async activation. File windows only mount CSS. */
export function useInitialPalette(
  account: Ref<string>,
  catalog: Catalog,
  status: Host['status'],
  disabled: boolean,
  identityReady?: Ref<boolean>,
  scripts = false
) {
  const root = document.documentElement;
  if (root.dataset.marPalette !== 'pending') return;
  const splash = document.getElementById('mar-bootstrap');
  let timer: ReturnType<typeof setTimeout> | undefined;
  function hold() {
    if (timer !== undefined) return;
    if (splash) {
      splash.setAttribute('data-await-palette', '');
      if (!splash.isConnected) document.body.prepend(splash);
    }
    // Never make an unresponsive extension a prerequisite for using the console.
    timer = setTimeout(reveal, 2500);
  }
  function reveal() {
    stop();
    clearTimeout(timer);
    root.dataset.marPalette = 'ready';
    if (timer !== undefined) {
      splash?.remove();
      root.style.removeProperty('--mar-start-page');
      root.style.removeProperty('--mar-start-accent');
      notifyPaletteChange();
    }
  }
  if (
    !disabled &&
    scripts &&
    (catalog.extensions.resumed.value.length || root.style.getPropertyValue('--mar-start-page'))
  )
    hold();
  onScopeDispose(() => clearTimeout(timer));
  const stop = watchPostEffect(() => {
    if (!account.value && !identityReady?.value) return;
    if (
      !disabled &&
      account.value &&
      catalog.extensions.selected.value.some((t) => {
        if (!scripts && !/\.css$/i.test(t.entry)) return false;
        const stage = status.value.get(t.appId);
        return stage === 'loading' || (stage !== 'active' && catalog.loading.value);
      })
    ) {
      hold();
      return;
    }
    reveal();
  });
}

/** Store only the two opaque colors used by the document's spinner, not extension styles. */
function loadingColors() {
  void paletteRevision.value;
  const probe = document.createElement('span');
  probe.hidden = true;
  probe.style.backgroundColor = 'var(--mar-bg-page)';
  probe.style.color = 'var(--mar-control-primary-bg)';
  document.body.append(probe);
  const style = getComputedStyle(probe);
  const page = tryResolvedColorToHex(style.backgroundColor);
  const accent = tryResolvedColorToHex(style.color);
  probe.remove();
  if (page?.length === 7 && accent?.length === 7)
    return [document.documentElement.dataset.theme ?? 'daylight', page, accent].join(':');
}

/** Only a settled, published selection may seed the next loading surface. */
export function rememberExtensionPaint(
  account: Ref<string>,
  catalog: Catalog,
  host: Host,
  temporary: () => boolean
) {
  watchPostEffect(() => {
    if (!account.value || !catalog.synced.value || catalog.loading.value || temporary()) return;
    const targets = catalog.extensions.targets.value;
    if (targets.some((t) => host.status.value.get(t.appId) === 'loading')) return;
    const key = extensionPaintKey(account.value);
    const active = targets.some((t) => host.status.value.get(t.appId) === 'active');
    const hint = active ? loadingColors() : undefined;
    try {
      if (hint) localStorage.setItem(key, hint);
      else localStorage.removeItem(key);
    } catch {
      /* The loading surface also works without persistence. */
    }
  });
}
