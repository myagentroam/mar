import {
  miniAppUiColorNames,
  miniAppColorSchema,
  type MiniAppPalette
} from '@myagentroam/protocol';
import { tryResolvedColorToHex } from '../../util/theme-palette.js';
import { UI_THEME_COLORS } from '../../model/custom-theme.js';

// The theme service already applied only deviations from the active UI defaults.
// Read the allowlisted inline colors, not host geometry or derived control styles.
export function miniAppTheme() {
  const root = document.documentElement;
  const properties: Record<string, string> = {};
  for (const { property } of UI_THEME_COLORS) {
    const value = root.style.getPropertyValue(property);
    if (value) properties[property] = value;
  }
  return {
    theme: root.dataset.theme === 'dark' ? 'dark' : 'light',
    locale: root.lang || navigator.language,
    properties
  };
}

/** Custom properties can retain color-mix expressions. Only send their computed color. */
export function miniAppPalette(): MiniAppPalette | undefined {
  if (typeof document === 'undefined') return;
  const css = getComputedStyle(document.documentElement);
  const palette: MiniAppPalette = {};
  let probe: HTMLElement | undefined;
  try {
    for (const key of miniAppUiColorNames) {
      const value = css.getPropertyValue('--mar-' + key).trim();
      if (miniAppColorSchema.safeParse(value).success) {
        palette[key] = value;
        continue;
      }
      if (!value || !globalThis.CSS?.supports('color', value)) continue;
      if (!probe) {
        probe = document.createElement('span');
        probe.hidden = true;
        document.body.append(probe);
      }
      probe.style.color = value;
      const resolved = tryResolvedColorToHex(getComputedStyle(probe).color);
      if (resolved) palette[key] = resolved;
    }
  } finally {
    probe?.remove();
  }
  return Object.keys(palette).length ? palette : undefined;
}
