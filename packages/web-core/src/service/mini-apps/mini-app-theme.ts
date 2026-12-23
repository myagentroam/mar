import {
  miniAppColorNames,
  miniAppUiColorNames,
  miniAppColorSchema,
  type MiniAppPalette
} from '@myagentroam/protocol';
import { tryResolvedColorToHex } from '../../util/theme-palette.js';

const properties = {
  bg: 'bg-page',
  surface: 'bg-panel',
  'fill-selection': 'fill-selection',
  'fill-row-hover': 'fill-row-hover',
  text: 'text-primary',
  muted: 'text-secondary',
  border: 'border-default',
  accent: 'color-accent',
  'on-accent': 'bg-panel',
  danger: 'color-danger-text',
  focus: 'color-accent',
  radius: 'radius-surface',
  font: 'font-sans'
};
// Project the same public palette into the iframe and the optional message snapshot.
function colors(css: CSSStyleDeclaration) {
  const result: MiniAppPalette = {};
  for (const key of miniAppColorNames)
    result[key] = css.getPropertyValue('--mar-' + properties[key]).trim();
  for (const key of miniAppUiColorNames) result[key] = css.getPropertyValue('--mar-' + key).trim();
  return result;
}

export function miniAppTheme() {
  const root = document.documentElement,
    css = getComputedStyle(root);
  const theme = root.dataset.theme === 'dark' ? 'dark' : 'light';
  return {
    theme,
    locale: root.lang || navigator.language,
    properties: {
      ...Object.fromEntries(
        Object.entries(colors(css)).map(([name, value]) => ['--mar-' + name, value])
      ),
      '--mar-radius': css.getPropertyValue('--mar-' + properties.radius).trim(),
      '--mar-font': css.getPropertyValue('--mar-' + properties.font).trim()
    }
  };
}

/** Custom properties can retain color-mix expressions. Only send their computed color. */
export function miniAppPalette(): MiniAppPalette | undefined {
  if (typeof document === 'undefined') return;
  const palette = colors(getComputedStyle(document.documentElement));
  let probe: HTMLElement | undefined;
  try {
    for (const key of Object.keys(palette) as (keyof MiniAppPalette)[]) {
      const value = palette[key];
      if (value && miniAppColorSchema.safeParse(value).success) continue;
      delete palette[key];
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
