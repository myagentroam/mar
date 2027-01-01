import { onBeforeUnmount, shallowRef, watch, type Ref } from 'vue';
import { notifyPaletteChange, themePreferenceService } from '../theme-preference-service.js';
import type { ScopedHttpService } from '../scoped-http-service.js';
import { createMiniAppCatalogService } from './mini-app-catalog-service.js';
import { createExtensionHost } from './extension-host.js';
import { useInitialPalette } from './extension-startup.js';
import { extensionsOff } from './workbench-extensions.js';

/** File windows share verified published styles, never workbench scripts or tab-local previews. */
export function useStandaloneFileTheme(
  http: ScopedHttpService,
  account: Ref<string>,
  identityReady?: Ref<boolean>
) {
  onBeforeUnmount(themePreferenceService().followStoredTheme());

  const catalog = createMiniAppCatalogService(http);
  const host = createExtensionHost(shallowRef({}), notifyPaletteChange, catalog);
  useInitialPalette(account, catalog, host.status, extensionsOff, identityReady);
  if (extensionsOff) return;
  function bind(scope: string) {
    host.clear();
    catalog.bind(scope);
  }
  watch(account, bind, { immediate: true, flush: 'sync' });
  watch(catalog.extensions.targets, (targets) => {
    const styles = targets.filter((t) => /\.css$/i.test(t.entry));
    host.align(account.value, new Map(styles.map((t) => [t.appId, t])));
  });
  onBeforeUnmount(() => bind(''));
}
