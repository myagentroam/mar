import { UI_THEME_COLORS } from '../../src/model/theme-colors.js';
import { miniAppUiColorNames } from '@myagentroam/protocol';
import { miniAppTheme, miniAppPalette } from '../../src/service/mini-apps/mini-app-theme.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createThemePreferenceService,
  notifyPaletteChange,
  paletteRevision,
  parseStoredThemePreference,
  THEME_STORAGE_KEY
} from '../../src/service/theme-preference-service';

function sharedStyles(): string {
  return [
    'styles.css',
    'styles/theme.css',
    '../../mar-ui/styles/theme.css',
    'styles/product-primitives.css'
  ]
    .map((path) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8'))
    .join('\n');
}

it('defines every shared font role and MAR status token consumed by components', () => {
  const css = sharedStyles();
  const defined = new Set([...css.matchAll(/(--mar-font-[\w-]+)\s*:/gu)].map((match) => match[1]));
  const root = fileURLToPath(new URL('../../src/view/', import.meta.url));
  for (const file of readdirSync(root, {
    recursive: true,
    encoding: 'utf8',
    withFileTypes: false
  })) {
    if (!file.endsWith('.vue')) continue;
    const source = readFileSync(join(root, file), 'utf8');
    for (const match of source.matchAll(/var\((--mar-font-[\w-]+)/gu)) {
      expect(defined.has(match[1]!), `${file}: ${match[1]}`).toBe(true);
    }
  }
  for (const type of ['success', 'warning', 'danger']) {
    for (const suffix of ['text', 'bg']) {
      expect(css).toContain(`--mar-color-${type}-${suffix}:`);
      expect(css).toContain(`--mar-color-${type}-${suffix}: var(--mar-ui-color-${type}-${suffix})`);
    }
  }
});

function stubBrowserEnvironment(pageColors = { dark: '#14181e', daylight: '#f8fbff' }) {
  const storage = new Map<string, string>();
  const classes = new Set<string>();
  const attributes = new Map<string, string>();
  const themeColorAttributes = new Map<string, string>();
  const styles = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key)
  });
  vi.stubGlobal('document', {
    documentElement: {
      style: {
        setProperty: (name: string, value: string) => styles.set(name, value),
        removeProperty: (name: string) => styles.delete(name)
      },
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        contains: (name: string) => classes.has(name)
      },
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
      getAttribute: (name: string) => attributes.get(name) ?? null
    },
    querySelector: (selector: string) =>
      selector === 'meta[name="theme-color"]'
        ? {
            setAttribute: (name: string, value: string) => themeColorAttributes.set(name, value)
          }
        : null
  });
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: (name: string) =>
      styles.get(name) ??
      (name === '--mar-bg-page'
        ? pageColors[attributes.has('data-theme') ? 'dark' : 'daylight']
        : '')
  }));
  return { storage, classes, attributes, themeColorAttributes };
}

afterEach(() => vi.unstubAllGlobals());

describe('Web theme preference', () => {
  it('loads the production stylesheet stack in the theme browser fixture', () => {
    const cssImports = (path: string) => {
      const file = new URL(path, import.meta.url);
      return [...readFileSync(file, 'utf8').matchAll(/import '([^']+\.css)'/gu)].map(
        ([, specifier]) => (specifier!.startsWith('.') ? new URL(specifier!, file).href : specifier)
      );
    };
    const production = cssImports('../../src/bootstrap.ts');
    expect(production).toEqual([new URL('../../src/styles.css', import.meta.url).href]);
    expect(cssImports('../e2e/custom-theme-app.ts')).toEqual(production);
  });

  it('keeps private headers and file actions in their owning components', () => {
    const global = sharedStyles();
    for (const selector of [
      '.file-preview-header',
      '.workspace-file-mobile-actions',
      '.conversation-header'
    ])
      expect(global).not.toContain(selector);
  });

  it('accepts registered theme identifiers and falls back to the default dark theme for others', () => {
    expect(parseStoredThemePreference('dark')).toBe('dark');
    expect(parseStoredThemePreference('daylight')).toBe('daylight');
    expect(parseStoredThemePreference(null)).toBe('dark');
    expect(parseStoredThemePreference('')).toBe('dark');
  });

  it.each([null, '', 'unknown-theme', 'custom:retired', 'dark'])(
    'initializes the dark theme without overwriting stored value %s',
    async (stored) => {
      const { storage, classes, attributes, themeColorAttributes } = stubBrowserEnvironment();
      if (stored !== null) storage.set(THEME_STORAGE_KEY, stored);

      const service = createThemePreferenceService();

      expect(service.theme.value).toBe('dark');
      expect(attributes.get('data-theme')).toBe('dark');
      expect(classes.has('dark')).toBe(true);
      await Promise.resolve();
      expect(themeColorAttributes.get('content')).toBe('#14181e');
      expect(storage.get(THEME_STORAGE_KEY)).toBe(stored ?? undefined);
    }
  );

  it('preserves the saved light theme during initialization', async () => {
    const { storage, classes, attributes, themeColorAttributes } = stubBrowserEnvironment();
    storage.set(THEME_STORAGE_KEY, 'daylight');

    const service = createThemePreferenceService();

    expect(service.theme.value).toBe('daylight');
    expect(attributes.has('data-theme')).toBe(false);
    expect(classes.has('dark')).toBe(false);
    await Promise.resolve();
    expect(themeColorAttributes.get('content')).toBe('#f8fbff');
    expect(storage.get(THEME_STORAGE_KEY)).toBe('daylight');
  });

  it('synchronizes the root marker and local persistence when switching themes', async () => {
    const { storage, classes, attributes, themeColorAttributes } = stubBrowserEnvironment();
    const service = createThemePreferenceService();

    service.setTheme('dark');
    expect(service.theme.value).toBe('dark');
    expect(storage.get(THEME_STORAGE_KEY)).toBe('dark');
    expect(attributes.get('data-theme')).toBe('dark');
    expect(classes.has('dark')).toBe(true);
    await Promise.resolve();
    expect(themeColorAttributes.get('content')).toBe('#14181e');

    service.setTheme('daylight');
    expect(service.theme.value).toBe('daylight');
    expect(storage.get(THEME_STORAGE_KEY)).toBe('daylight');
    expect(attributes.has('data-theme')).toBe(false);
    expect(classes.has('dark')).toBe(false);
    await Promise.resolve();
    expect(themeColorAttributes.get('content')).toBe('#f8fbff');
  });

  it('coalesces linked stylesheet changes and restores the base page color', async () => {
    const { storage, themeColorAttributes } = stubBrowserEnvironment();
    storage.set('mar.customThemes', 'unchanged');
    storage.set('mar.themeBootstrap', 'unused');
    createThemePreferenceService();
    await Promise.resolve();
    const before = paletteRevision.value;
    document.documentElement.style.setProperty('--mar-bg-page', '#321234');
    notifyPaletteChange();
    notifyPaletteChange();
    await Promise.resolve();
    expect(paletteRevision.value).toBe(before + 1);
    expect(themeColorAttributes.get('content')).toBe('#321234');
    document.documentElement.style.removeProperty('--mar-bg-page');
    notifyPaletteChange();
    await Promise.resolve();
    expect(themeColorAttributes.get('content')).toBe('#14181e');
    expect(storage.get('mar.customThemes')).toBe('unchanged');
    expect(storage.get('mar.themeBootstrap')).toBe('unused');
  });
});
it('exposes only shared UI colors', () => {
  const css = sharedStyles();
  for (const { token: field, property: name } of UI_THEME_COLORS) {
    expect(css.includes(field + ': var(' + name + ')'), field).toBe(true);
    expect(css.includes(name + ':'), name).toBe(true);
  }
});

it('separates the live theme overrides from the message snapshot', () => {
  const values = new Map(miniAppUiColorNames.map((name) => ['--mar-' + name, '#345678']));
  const inline = new Map<string, string>();
  vi.stubGlobal('document', {
    documentElement: {
      lang: 'en',
      dataset: { theme: 'dark' },
      style: { getPropertyValue: (key: string) => inline.get(key) ?? '' }
    }
  });
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: (key: string) => values.get(key) ?? ''
  }));
  expect(Object.keys(miniAppPalette() ?? {})).toEqual([...miniAppUiColorNames]);
  for (const name of values.keys()) expect(sharedStyles()).toContain(name + ':');
  values.set('--mar-ui-primary-button-bg', '#123456');
  values.set('--mar-terminal-background', '#111111');
  values.set('--mar-ui-radius-surface', '12px');
  const colors = miniAppTheme().properties;
  expect(colors['--mar-ui-primary-button-bg']).toBe('#123456');
  expect(colors).not.toHaveProperty('--mar-terminal-background');
  expect(colors).not.toHaveProperty('--mar-ui-radius-surface');
});

it('omits an unconvertible control color without blocking other message colors', () => {
  const probe = { style: {}, remove: vi.fn() };
  vi.stubGlobal('document', {
    documentElement: {},
    createElement: () => probe,
    body: { append: vi.fn() }
  });
  vi.stubGlobal('CSS', { supports: () => true });
  vi.stubGlobal('getComputedStyle', (el: unknown) =>
    el === probe
      ? { color: 'color(srgb 0.1 none 0.5)' }
      : {
          getPropertyValue: (key: string) =>
            key === '--mar-ui-color-accent'
              ? '#123456'
              : key === '--mar-ui-text-secondary'
                ? 'color(srgb 0.1 none 0.5)'
                : ''
        }
  );
  try {
    expect(miniAppPalette()).toEqual({ 'ui-color-accent': '#123456' });
    expect(probe.remove).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
