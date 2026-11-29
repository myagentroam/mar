import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeCustomTheme,
  createThemeSource,
  themeColorScheme
} from '../../src/util/custom-theme.js';
import {
  createThemePreferenceService as createService,
  CUSTOM_THEMES_STORAGE_KEY,
  THEME_STORAGE_KEY
} from '../../src/service/theme-preference-service.js';

const source = (colors: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, name: 'Ocean', colors, ...extra });
const darkPalette = {
  '--mar-bg-page': '#141619',
  '--mar-bg-panel': '#1e2836',
  '--mar-fill-selection': '#293545',
  '--mar-bg-chrome': '#18263b',
  '--mar-conversation-activity-fg': '#3071d1',
  '--mar-conversation-activity-fill': '#2472d4',
  '--mar-control-primary-bg': '#dedede',
  '--mar-control-primary-fg': '#181818',
  '--mar-button-primary-bg': '#0075d1',
  '--mar-button-primary-fg': '#ffffff',
  '--mar-control-focus': '#a0a0a0',
  '--mar-text-primary': '#e7eaf0',
  '--mar-text-muted': '#a6aeb9'
};
const lightPalette = {
  '--mar-bg-page': '#f3f6f9',
  '--mar-bg-panel': '#ffffff',
  '--mar-fill-selection': '#dfe5ed',
  '--mar-bg-chrome': '#f5f6f8',
  '--mar-conversation-activity-fg': '#0a6fd8',
  '--mar-conversation-activity-fill': '#0a6fd8',
  '--mar-text-primary': '#1c2733'
};
const createThemePreferenceService = () =>
  createService((theme) => (theme === 'daylight' ? lightPalette : darkPalette));
const storage = new Map<string, string>();
const styles = new Map<string, string>();
const attributes = new Map<string, string>();
const classes = new Set<string>();
beforeEach(() => {
  storage.clear();
  styles.clear();
  attributes.clear();
  classes.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value)
  });
  vi.stubGlobal('document', {
    documentElement: {
      style: {
        setProperty: (key: string, value: string) => styles.set(key, value),
        removeProperty: (key: string) => styles.delete(key)
      },
      setAttribute: (key: string, value: string) => attributes.set(key, value),
      removeAttribute: (key: string) => attributes.delete(key),
      classList: {
        add: (key: string) => classes.add(key),
        remove: (key: string) => classes.delete(key)
      }
    }
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('Custom theme validation', () => {
  it('resolves and copies button colors independently of shared Primary colors', () => {
    const service = createThemePreferenceService();
    const partial = source({ '--mar-control-primary-fg': '#17243a' });
    expect(service.resolveColors(partial)).toMatchObject({
      '--mar-control-primary-fg': '#17243a',
      '--mar-button-primary-bg': '#0075d1',
      '--mar-button-primary-fg': '#ffffff'
    });
    const builtin = service.builtinSource('dark', 'Dark');
    const copy = service.duplicateSource(builtin, 'Copy');
    expect(analyzeCustomTheme(copy).colors).toMatchObject({
      '--mar-button-primary-bg': '#0075d1',
      '--mar-button-primary-fg': '#ffffff',
      '--mar-control-primary-fg': '#181818'
    });
    const item = service.saveCustomTheme(copy);
    service.setTheme(item.id);
    expect(styles.get('--mar-button-primary-fg')).toBe('#ffffff');
    expect(styles.get('--mar-control-primary-fg')).toBe('#181818');
    service.setTheme('dark');
    expect(styles.has('--mar-button-primary-fg')).toBe(false);
  });

  it('round-trips navigation selection independently and defaults missing or invalid values', () => {
    const service = createThemePreferenceService();
    const input = source({
      '--mar-fill-selection': '#dfe5ed',
      '--mar-color-brand-selected': '#dce8f7'
    });
    const colors = analyzeCustomTheme(input).colors;
    expect(colors['--mar-fill-selection']).toBe('#dfe5ed');
    expect(colors).not.toHaveProperty('--mar-color-brand-selected');
    expect(analyzeCustomTheme(input).warnings).toContainEqual({
      code: 'unknown',
      field: '--mar-color-brand-selected'
    });
    expect(analyzeCustomTheme(createThemeSource('Navigation palette', colors)).colors).toEqual(
      colors
    );
    expect(service.resolveColors(input)['--mar-fill-selection']).toBe('#dfe5ed');
    for (const colors of [{}, { '--mar-fill-selection': 'invalid' }]) {
      expect(service.resolveColors(source(colors))['--mar-fill-selection']).toBe(
        darkPalette['--mar-fill-selection']
      );
    }
  });

  it('keeps conversation activity and primary colors independent of removed theme keys', () => {
    const service = createThemePreferenceService();
    const removed = { '--mar-color-brand': '#a623ad', '--mar-color-on-accent': '#e9ecaa' };
    const old = source(removed);
    const analysis = analyzeCustomTheme(old);
    expect(analysis.colors).toEqual({});
    for (const field of Object.keys(removed))
      expect(analysis.warnings).toContainEqual({ code: 'unknown', field });
    expect(service.resolveColors(old)).toMatchObject({
      '--mar-conversation-activity-fg': darkPalette['--mar-conversation-activity-fg'],
      '--mar-control-primary-bg': darkPalette['--mar-control-primary-bg'],
      '--mar-control-primary-fg': darkPalette['--mar-control-primary-fg'],
      '--mar-control-focus': darkPalette['--mar-control-focus']
    });
    const activity = source({ ...removed, '--mar-conversation-activity-fg': '#a623ad' });
    expect(service.resolveColors(activity)).toMatchObject({
      '--mar-conversation-activity-fg': '#a623ad',
      '--mar-control-primary-bg': darkPalette['--mar-control-primary-bg'],
      '--mar-control-primary-fg': darkPalette['--mar-control-primary-fg'],
      '--mar-control-focus': darkPalette['--mar-control-focus']
    });
    const override = source({
      '--mar-control-primary-bg': '#cedecc',
      '--mar-control-focus': '#9b9b9b'
    });
    expect(service.resolveColors(override)).toMatchObject({
      '--mar-conversation-activity-fg': darkPalette['--mar-conversation-activity-fg'],
      '--mar-control-primary-bg': '#cedecc',
      '--mar-control-focus': '#9b9b9b'
    });
  });

  it('uses the explicit activity fill before the legacy color and derives its contrast on apply', () => {
    const service = createThemePreferenceService();
    const empty = source();
    expect(service.resolveColors(empty)['--mar-conversation-activity-fill']).toBe('#2472d4');
    const legacy = { '--mar-conversation-activity-fg': '#8acf' };
    expect(service.resolveColors(source(legacy))).toMatchObject({
      ...legacy,
      '--mar-conversation-activity-fill': '#8ac',
      '--mar-conversation-activity-on-fill': '#000000',
      '--mar-conversation-activity-fill-state-tint': '#ffffff'
    });
    const explicit = source({ ...legacy, '--mar-conversation-activity-fill': '#1565c080' });
    const item = service.saveCustomTheme(explicit);
    service.setTheme(item.id);
    expect(styles.get('--mar-conversation-activity-fg')).toBe('#8acf');
    expect(styles.get('--mar-conversation-activity-fill')).toBe('#1565c0');
    expect(styles.get('--mar-conversation-activity-on-fill')).toBe('#ffffff');
    expect(styles.get('--mar-conversation-activity-fill-state-tint')).toBe('#000000');
    expect(item.source).toBe(explicit);
    const copy = JSON.parse(service.duplicateSource(explicit, 'Copy'));
    expect(copy.colors['--mar-conversation-activity-fill']).toBe('#1565c0');
    expect(copy.colors).not.toHaveProperty('--mar-conversation-activity-on-fill');
    expect(copy.colors).not.toHaveProperty('--mar-conversation-activity-fill-state-tint');
    service.setTheme('daylight');
    expect(styles.has('--mar-conversation-activity-fill')).toBe(false);
    expect(styles.has('--mar-conversation-activity-on-fill')).toBe(false);
    expect(styles.has('--mar-conversation-activity-fill-state-tint')).toBe(false);
  });

  it.each([
    ['#0000', '#000', '#ffffff'],
    ['#ffffff', '#ffffff', '#000000']
  ])(
    'retains interaction feedback with a pure black or white activity fill (%s)',
    (hex, fill, ink) => {
      const service = createThemePreferenceService();
      expect(
        service.resolveColors(source({ '--mar-conversation-activity-fill': hex }))
      ).toMatchObject({
        '--mar-conversation-activity-fill': fill,
        '--mar-conversation-activity-on-fill': ink,
        '--mar-conversation-activity-fill-state-tint': ink
      });
    }
  );

  it('resolves chrome independently and defaults missing or invalid chrome colors', () => {
    const service = createThemePreferenceService();
    expect(service.resolveColors(source())['--mar-bg-chrome']).toBe(darkPalette['--mar-bg-chrome']);
    expect(service.resolveColors(source({ '--mar-bg-panel': '#28312b' }))['--mar-bg-chrome']).toBe(
      darkPalette['--mar-bg-chrome']
    );
    expect(
      service.resolveColors(source({ '--mar-bg-panel': '#28312b', '--mar-bg-chrome': '#202428' }))[
        '--mar-bg-chrome'
      ]
    ).toBe('#202428');
    expect(
      service.resolveColors(source({ '--mar-bg-panel': '#28312b', '--mar-bg-chrome': 'invalid' }))[
        '--mar-bg-chrome'
      ]
    ).toBe(darkPalette['--mar-bg-chrome']);
  });

  it('warns about low-contrast chrome text without rejecting a custom theme', () => {
    const result = analyzeCustomTheme(
      source({ '--mar-bg-chrome': '#777777', '--mar-text-primary': '#777777' })
    );
    expect(result.validJson).toBe(true);
    expect(result.warnings).toContainEqual({
      code: 'contrast',
      field: '--mar-text-primary / --mar-bg-chrome'
    });
  });

  it('warns about low-contrast selection titles and metadata without blocking save or apply', () => {
    const service = createThemePreferenceService();
    for (const foreground of ['--mar-text-primary', '--mar-text-secondary', '--mar-text-muted']) {
      const input = source({ '--mar-fill-selection': '#777777', [foreground]: '#777777' });
      const result = analyzeCustomTheme(input);
      expect(result.validJson).toBe(true);
      expect(result.warnings).toContainEqual({
        code: 'contrast',
        field: `${foreground} / --mar-fill-selection`
      });
      const item = service.saveCustomTheme(input);
      service.setTheme(item.id);
      expect(item.source).toBe(input);
      expect(styles.get('--mar-fill-selection')).toBe('#777777');
      expect(styles.get(foreground)).toBe('#777777');
    }
  });

  it('falls back for omitted or invalid auxiliary text without overriding an explicit color', () => {
    const service = createThemePreferenceService();
    for (const colors of [{}, { '--mar-text-muted': 'invalid' }]) {
      expect(service.resolveColors(source(colors))['--mar-text-muted']).toBe('#a6aeb9');
    }
    const colors = { '--mar-text-muted': '#abcdef' };
    expect(analyzeCustomTheme(createThemeSource('Text palette', colors)).colors).toEqual(colors);
    expect(service.resolveColors(source(colors))['--mar-text-muted']).toBe('#abcdef');
  });

  it.each([
    ['--mar-color-success-text', '--mar-color-success-bg'],
    ['--mar-color-warning-text', '--mar-color-warning-bg'],
    ['--mar-color-danger-text', '--mar-color-danger-bg'],
    ['--mar-color-accent', '--mar-color-accent-bg'],
    ['--mar-color-git-graph-main', '--mar-bg-panel'],
    ['--mar-color-git-graph-main', '--mar-fill-soft'],
    ['--mar-control-primary-fg', '--mar-control-primary-bg'],
    ['--mar-control-primary-fg', '--mar-control-primary-hover'],
    ['--mar-control-primary-fg', '--mar-control-primary-active'],
    ['--mar-conversation-activity-fg', '--mar-conversation-process'],
    ['--mar-conversation-activity-fg', '--mar-bg-panel'],
    ['--mar-conversation-activity-fg', '--mar-conversation-surface'],
    ['--mar-conversation-activity-fg', '--mar-fill-subtle'],
    ['--mar-text-primary', '--mar-fill-row-hover'],
    ['--mar-text-secondary', '--mar-fill-row-hover'],
    ['--mar-text-muted', '--mar-fill-row-hover'],
    ['--mar-text-muted', '--mar-bg-panel'],
    ['--mar-text-muted', '--mar-bg-chrome'],
    ['--mar-text-muted', '--mar-bg-subtle'],
    ['--mar-text-primary', '--mar-bg-page'],
    ['--mar-text-secondary', '--mar-bg-page'],
    ['--mar-text-primary', '--mar-conversation-code'],
    ['--mar-link-text', '--mar-bg-panel'],
    ['--mar-link-text', '--mar-conversation-canvas'],
    ['--mar-link-text', '--mar-conversation-surface'],
    ['--mar-link-text', '--mar-conversation-process'],
    ['--mar-link-text', '--mar-conversation-code'],
    ['--mar-link-hover', '--mar-bg-panel'],
    ['--mar-link-hover', '--mar-conversation-canvas'],
    ['--mar-link-hover', '--mar-conversation-surface'],
    ['--mar-link-hover', '--mar-conversation-process'],
    ['--mar-link-hover', '--mar-conversation-code']
  ])(
    'warns about explicit low-contrast %s on %s without rewriting colors',
    (foreground, background) => {
      const input = source({ [foreground]: '#777', [background]: '#777f' });
      const result = analyzeCustomTheme(input);
      expect(result.validJson).toBe(true);
      expect(result.warnings).toContainEqual({
        code: 'contrast',
        field: `${foreground} / ${background}`
      });
      const service = createThemePreferenceService();
      const saved = service.saveCustomTheme(input);
      service.setTheme(saved.id);
      expect(saved.source).toBe(input);
      expect(styles.get(foreground)).toBe('#777');
      expect(styles.get(background)).toBe('#777f');

      for (const colors of [
        { [foreground]: '#fff', [background]: '#000' },
        { [foreground]: '#777' },
        { [background]: '#777' },
        { [foreground]: '#7777', [background]: '#777' },
        { [foreground]: '#777', [background]: '#77777780' }
      ]) {
        expect(
          analyzeCustomTheme(source(colors)).warnings.filter(
            (warning) => warning.code === 'contrast'
          )
        ).toEqual([]);
      }
    }
  );

  it('checks Git branch text against its tinted fill rather than the neutral base', () => {
    const warnings = (foreground: string) =>
      analyzeCustomTheme(
        source({ '--mar-color-git-graph-main': foreground, '--mar-fill-soft': '#fff' })
      ).warnings;
    expect(warnings('#767676')).toContainEqual({
      code: 'contrast',
      field: '--mar-color-git-graph-main / --mar-fill-soft'
    });
    expect(warnings('#686868')).toEqual([]);
  });

  it('uses the graphic contrast threshold for usage bars on their tracks', () => {
    const warnings = (color: string) =>
      analyzeCustomTheme(
        source({ '--mar-conversation-activity-fg': color, '--mar-fill-subtle': '#fff' })
      ).warnings;
    expect(warnings('#999')).toContainEqual({
      code: 'contrast',
      field: '--mar-conversation-activity-fg / --mar-fill-subtle'
    });
    expect(warnings('#777')).toEqual([]);
  });

  it('distinguishes Primary marks from text on solid Primary fills', () => {
    const { warnings } = analyzeCustomTheme(
      source({
        '--mar-control-primary-bg': '#1789fc',
        '--mar-control-primary-hover': '#2f96ff',
        '--mar-control-primary-active': '#1782f8',
        '--mar-control-primary-fg': '#fff',
        '--mar-button-primary-bg': '#1789fc',
        '--mar-button-primary-fg': '#fff'
      })
    );
    expect(warnings).toEqual([
      { code: 'contrast', field: '--mar-button-primary-fg / --mar-button-primary-bg' }
    ]);
  });

  it('blocks syntax errors but accepts every syntactically valid JSON value with advisory warnings', () => {
    expect(analyzeCustomTheme('{').validJson).toBe(false);
    for (const text of ['null', 'true', '42', '[]', '{}']) {
      const result = analyzeCustomTheme(text);
      expect(result.validJson).toBe(true);
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.colors).toEqual({});
    }
    expect(analyzeCustomTheme(createThemeSource('Ocean')).warnings).toEqual([]);
  });
  it('applies only registered hexadecimal colors, never CSS, external URLs or layout tokens', () => {
    const result = analyzeCustomTheme(
      source({
        '--mar-bg-panel': '#1234',
        '--mar-text-primary': '#abcdef88',
        '--mar-conversation-activity-fg': '#abc',
        '--el-color-primary': '#123456',
        '--mar-terminal-font-size': '#fff',
        '--mar-font-size-body': '100px',
        '--mar-bg-page': 'url(https://example.test/track)',
        '--mar-text-secondary': 'var(--missing)',
        '--mar-text-tertiary': '#555',
        '--mar-conversation-text': '#444',
        '--mar-fill-muted': '#12345',
        '--unknown': '#fff'
      })
    );
    expect(result.colors).toEqual({
      '--mar-bg-panel': '#1234',
      '--mar-text-primary': '#abcdef88',
      '--mar-conversation-activity-fg': '#abc'
    });
    expect(
      result.warnings.filter((item) => item.code === 'unknown').map((item) => item.field)
    ).toEqual([
      '--el-color-primary',
      '--mar-terminal-font-size',
      '--mar-font-size-body',
      '--mar-text-tertiary',
      '--mar-conversation-text',
      '--unknown'
    ]);
    expect(result.warnings.filter((item) => item.code === 'color')).toHaveLength(3);
  });
  it('accepts all 22 terminal colors and warns on low contrast without rewriting values', () => {
    const ansi = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
    const colors = {
      '--mar-terminal-background': '#fff',
      '--mar-terminal-foreground': '#eee',
      '--mar-terminal-cursor': '#1969ac',
      '--mar-terminal-cursor-accent': '#ffff',
      '--mar-terminal-selection-background': '#1234',
      '--mar-terminal-selection-inactive-background': '#12345678',
      ...Object.fromEntries(
        ansi.flatMap((name) => [
          [`--mar-terminal-ansi-${name}`, '#123456'],
          [`--mar-terminal-ansi-bright-${name}`, '#456789']
        ])
      )
    };
    expect(analyzeCustomTheme(source(colors))).toMatchObject({
      colors,
      warnings: [
        { code: 'contrast', field: '--mar-terminal-foreground / --mar-terminal-background' }
      ]
    });
    expect(
      analyzeCustomTheme(source({ '--mar-terminal-ansi-red': 'var(--mar-text-primary)' }))
    ).toMatchObject({
      colors: {},
      warnings: [{ code: 'color', field: '--mar-terminal-ansi-red' }]
    });
  });
  it('reports unknown metadata, invalid structure and low contrast without rejecting the document', () => {
    const result = analyzeCustomTheme(
      source(
        { '--mar-bg-panel': '#fff', '--mar-text-primary': '#eee' },
        { version: 99, name: '', base: 'unknown', extension: true }
      )
    );
    expect(result.validJson).toBe(true);
    expect(result.warnings.map((item) => item.code)).toEqual(
      expect.arrayContaining(['name', 'version', 'unknown', 'contrast'])
    );
    expect(analyzeCustomTheme(source({}, { colors: [] })).warnings).toContainEqual({
      code: 'colors',
      field: 'colors'
    });
    expect(
      analyzeCustomTheme(source({ '--mar-bg-panel': '#fff', '--mar-text-primary': '#111' }))
        .warnings
    ).toEqual([]);
  });
});

describe('Custom theme persistence and application', () => {
  it('copies complete palettes without a base and fills missing custom colors from dark defaults', () => {
    const service = createThemePreferenceService();
    const builtin = JSON.parse(service.builtinSource('daylight', 'Light'));
    expect(builtin).toEqual({ version: 1, name: 'Light', colors: lightPalette });
    expect(storage.size).toBe(0);
    const partial = source({ '--mar-bg-panel': '#aabbcc' }, { base: 'daylight', extension: true });
    expect(service.resolveColors(partial)).toEqual({
      ...darkPalette,
      '--mar-bg-panel': '#aabbcc'
    });
    const copy = JSON.parse(service.duplicateSource(partial, 'Copy'));
    expect(copy).toEqual({
      version: 1,
      name: 'Copy',
      extension: true,
      colors: { ...darkPalette, '--mar-bg-panel': '#aabbcc' }
    });
    expect(storage.size).toBe(0);
    expect(analyzeCustomTheme(partial).warnings).toContainEqual({ code: 'unknown', field: 'base' });
    expect(themeColorScheme(lightPalette)).toBe('daylight');
    expect(themeColorScheme({ '--mar-bg-page': '#ffff' })).toBe('daylight');
    expect(themeColorScheme({ '--mar-bg-page': '#FFFFFFFF' })).toBe('daylight');
    expect(themeColorScheme(darkPalette)).toBe('dark');
    expect(themeColorScheme({ '--mar-bg-page': '#fff0' })).toBe('dark');
  });

  it('never overwrites or deletes built-in identities', () => {
    const service = createThemePreferenceService();
    const builtinId = 'daylight' as `custom:${string}`;
    expect(() => service.saveCustomTheme(source(), builtinId)).toThrow('BUILTIN_THEME_READ_ONLY');
    expect(() => service.deleteCustomTheme(builtinId)).toThrow('BUILTIN_THEME_READ_ONLY');
    expect(storage.size).toBe(0);
  });

  it('creates distinct themes when secure-context randomUUID is unavailable', () => {
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    vi.stubGlobal('crypto', { getRandomValues });
    const service = createThemePreferenceService();
    const first = service.saveCustomTheme(source());
    const second = service.saveCustomTheme(source());
    expect(first.id).toMatch(/^custom:[0-9a-f]{32}$/u);
    expect(first.id).not.toBe(second.id);
  });

  it('preserves source including advisory fields, creates separate identities and restores selection', () => {
    const service = createThemePreferenceService();
    const text = source(
      { '--mar-bg-panel': '#ff00ff', '--mar-bg-page': '#ffffff' },
      { extension: { untouched: true } }
    );
    const first = service.saveCustomTheme(text);
    const second = service.saveCustomTheme(text);
    expect(first.id).not.toBe(second.id);
    expect(service.theme.value).toBe('dark');
    service.setTheme(first.id);
    expect(service.baseTheme.value).toBe('daylight');
    expect(classes.has('dark')).toBe(false);
    expect(styles.get('--mar-bg-panel')).toBe('#ff00ff');
    const restored = createThemePreferenceService();
    expect(restored.theme.value).toBe(first.id);
    expect(restored.customThemes.value[0]?.source).toBe(text);
    expect(storage.get(THEME_STORAGE_KEY)).toBe(first.id);
  });
  it('updates active colors immediately, removes stale overrides and resets on deletion or built-in selection', () => {
    const service = createThemePreferenceService();
    const item = service.saveCustomTheme(
      source({ '--mar-bg-panel': '#123', '--mar-text-primary': '#fff' })
    );
    service.setTheme(item.id);
    service.saveCustomTheme(source({ '--mar-bg-panel': '#456' }, { base: 'dark' }), item.id);
    expect(styles.get('--mar-bg-panel')).toBe('#456');
    expect(styles.get('--mar-text-primary')).toBe(darkPalette['--mar-text-primary']);
    expect(classes.has('dark')).toBe(true);
    service.setTheme('daylight');
    expect(styles.size).toBe(0);
    service.setTheme(item.id);
    service.deleteCustomTheme(item.id);
    expect(service.theme.value).toBe('dark');
    expect(styles.size).toBe(0);
    expect(createThemePreferenceService().theme.value).toBe('dark');
  });
  it('rejects only invalid JSON and saves warning-only documents', () => {
    const service = createThemePreferenceService();
    expect(() => service.saveCustomTheme('{')).toThrow('INVALID_THEME_JSON');
    expect(storage.has(CUSTOM_THEMES_STORAGE_KEY)).toBe(false);
    const item = service.saveCustomTheme('null');
    service.setTheme(item.id);
    expect(service.customThemes.value[0]?.source).toBe('null');
    expect(service.baseTheme.value).toBe('dark');
  });
  it('recovers from corrupt storage and missing custom selections', () => {
    storage.set(CUSTOM_THEMES_STORAGE_KEY, '{');
    storage.set(THEME_STORAGE_KEY, 'custom:missing');
    const service = createThemePreferenceService();
    expect(service.theme.value).toBe('dark');
    expect(service.customThemes.value).toEqual([]);
  });
  it('does not change saved state or applied colors when storage fails', () => {
    const service = createThemePreferenceService();
    const item = service.saveCustomTheme(source({ '--mar-bg-panel': '#123' }));
    service.setTheme(item.id);
    vi.stubGlobal('localStorage', {
      setItem: () => {
        throw new Error('quota');
      }
    });
    expect(() => service.saveCustomTheme('null', item.id)).toThrow('quota');
    expect(() => service.deleteCustomTheme(item.id)).toThrow('quota');
    expect(() => service.setTheme('daylight')).toThrow('quota');
    expect(service.customThemes.value[0]?.source).toBe(item.source);
    expect(service.theme.value).toBe(item.id);
    expect(styles.get('--mar-bg-panel')).toBe('#123');
  });
});

describe('Canonical theme tokens', () => {
  it('ignores unregistered library keys and copies only current canonical colors', () => {
    const analysis = analyzeCustomTheme(source({ '--el-color-primary': '#123456' }));
    expect(analysis.colors).toEqual({});
    expect(analysis.warnings).toContainEqual({ code: 'unknown', field: '--el-color-primary' });
    for (const colors of [
      { '--el-color-primary': '#123456', '--mar-conversation-activity-fg': '#abcdef' },
      { '--mar-conversation-activity-fg': '#abcdef', '--el-color-primary': '#123456' }
    ]) {
      expect(analyzeCustomTheme(source(colors)).colors).toEqual({
        '--mar-conversation-activity-fg': '#abcdef'
      });
    }
    expect(
      analyzeCustomTheme(source({ '--el-color-primary': 'url(https://invalid.test)' })).colors
    ).toEqual({});
    const service = createThemePreferenceService();
    const legacy = source({ '--el-color-primary': '#123456' });
    const item = service.saveCustomTheme(legacy);
    service.setTheme(item.id);
    expect(styles.get('--mar-conversation-activity-fg')).toBe(
      darkPalette['--mar-conversation-activity-fg']
    );
    expect(styles.has('--el-color-primary')).toBe(false);
    expect(item.source).toBe(legacy);
    const copy = JSON.parse(service.duplicateSource(legacy, 'Copy'));
    expect(copy.colors['--mar-conversation-activity-fg']).toBe(
      darkPalette['--mar-conversation-activity-fg']
    );
    expect(copy.colors).not.toHaveProperty('--el-color-primary');
  });
});
