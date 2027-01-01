import { describe, expect, test } from 'vitest';
import { zip } from '../support/connector-zip.js';
import {
  prepareMiniAppPackage,
  exportMiniAppPackage
} from '../../src/mini-apps/mini-app-package.js';
const entry: [string, string] = ['index.html', '<h1>Test</h1>'];
const from = (manifest: object) =>
  prepareMiniAppPackage(zip([entry, ['app.json', JSON.stringify(manifest)]]));
describe('Mini App website package', () => {
  test('accepts standalone HTML and preserves a normalized API revision through ZIP export', () => {
    const app = prepareMiniAppPackage(zip([entry]));
    expect(app.manifest).toMatchObject({ app: { entry: 'index.html' }, apiRevision: 1 });
    expect(app.files.get('index.html')?.toString()).toBe(entry[1]);
    const next = prepareMiniAppPackage(exportMiniAppPackage(app));
    expect(next.manifest).toEqual(app.manifest);
    expect(next.files).toEqual(app.files);
  });
  test('preserves exactly the declared surfaces across all seven combinations', () => {
    for (let bits = 1; bits < 8; bits++) {
      const manifest = {
        ...(bits & 1 && { app: { entry: 'index.html' } }),
        ...(bits & 2 && { widget: { entry: 'index.html' } }),
        ...(bits & 4 && { extension: { entry: 'app.mjs' } })
      };
      const app = prepareMiniAppPackage(
        zip([
          entry,
          ['app.mjs', 'export default function(){}'],
          ['app.json', JSON.stringify(manifest)]
        ])
      );
      expect(prepareMiniAppPackage(exportMiniAppPackage(app)).manifest).toEqual({
        apiRevision: 1,
        ...manifest
      });
    }
    expect(from({ entry: 'index.html', widget: { width: 400 } }).manifest).toMatchObject({
      app: { entry: 'index.html' },
      widget: { entry: 'index.html', width: 400 }
    });
    for (const m of [
      { entry: 'index.html', app: { entry: 'index.html' } },
      { app: { entry: 'index.html' }, widget: {} },
      { extension: { entry: 'missing.css' } },
      { extension: { entry: 'index.html' } }
    ])
      expect(() => from(m)).toThrow('APP_PACKAGE_INVALID');
  });
  test('round trips a normalized ZIP with separate widget and icon assets', () => {
    const files: [string, string][] = [
      entry,
      ['widget.html', '<b>widget</b>'],
      ['img/icon.svg', '<svg/>'],
      [
        'app.json',
        JSON.stringify({
          name: 'Demo',
          widget: { entry: 'widget.html' },
          icon: 'img/icon.svg',
          settings: {
            visible: { type: 'boolean', default: false },
            limit: { type: 'number', default: 0 }
          }
        })
      ]
    ];
    const app = prepareMiniAppPackage(zip(files));
    expect(prepareMiniAppPackage(exportMiniAppPackage(app))).toEqual(app);
    expect(app.manifest.widget?.entry).toBe('widget.html');
  });
  test('records the revision, rejects null and requires explicit adaptation', () => {
    expect(() => from({ apiRevision: null })).toThrow('APP_PACKAGE_INVALID');
    expect(from({ apiRevision: 2 }).needsAdaptation).toBe(true);
    const legacy = zip([entry, ['app.json', JSON.stringify({ apiRevision: 2 })]]);
    expect(prepareMiniAppPackage(legacy, 2, true).manifest.apiRevision).toBe(1);
    expect(prepareMiniAppPackage(zip([entry]), 2).needsAdaptation).toBe(true);
    const invalid = zip([entry, ['app.json', JSON.stringify({ apiRevision: null })]]);
    expect(() => prepareMiniAppPackage(invalid, 2, true)).toThrow('APP_PACKAGE_INVALID');
  });
  test('rejects metadata that could impersonate a binding, expose a secret or target a missing entry', () => {
    for (const schema of [
      { settings: { token: { type: 'secret', default: 'value' } } },
      { apiRevision: null, settings: { n: { type: 'number' } } },
      { settings: { type: { type: 'select', options: ['a'], default: 'b' } } },
      { chatId: 'chat' },
      { widget: { entry: 'missing.html' } },
      { icon: 'missing.png' },
      { entry: '../other.html' }
    ])
      expect(() => from(schema)).toThrow('APP_PACKAGE_INVALID');
  });
  test('reserves the mar:ui mapping without replacing unrelated import maps', () => {
    const bundle = (name: string) =>
      zip([['index.html', `<script type="importmap">{"imports":{"${name}":"./dep.js"}}</script>`]]);
    expect(() => prepareMiniAppPackage(bundle('mar:ui'))).toThrow('APP_PACKAGE_INVALID');
    expect(() => prepareMiniAppPackage(bundle('example'))).not.toThrow();
  });
  test('rejects traversal, colliding paths and duplicate files in ZIP packages', () => {
    for (const bad of [['../x'], ['x', 'x/y'], ['a', 'A'], ['x', 'x'], ['app.json/x'], ['a\\b']]) {
      const files: [string, string][] = [entry, ...bad.map((s): [string, string] => [s, ''])];
      expect(() => prepareMiniAppPackage(zip(files))).toThrow('APP_PACKAGE_INVALID');
    }
  });
  test('enforces entry and aggregate limits before accepting a package', () => {
    expect(() =>
      prepareMiniAppPackage(zip([['index.html', 'a'.repeat(8 * 1024 * 1024 + 1)]]))
    ).toThrow('APP_PACKAGE_LIMIT');
    expect(() => prepareMiniAppPackage(Buffer.alloc(16 * 1024 * 1024 + 1))).toThrow(
      'APP_PACKAGE_LIMIT'
    );
    expect(() => prepareMiniAppPackage(zip([['a', '']]))).toThrow('APP_PACKAGE_INVALID');
  });
});

test('preserves labels for arbitrary declared option strings through ZIP normalization', () => {
  const optionLabels = { ['__proto__']: 'First', constructor: 'Second' };
  const kind = {
    type: 'select',
    options: Object.keys(optionLabels),
    locales: { 'en-US': { optionLabels } }
  };
  const app = from({ settings: { kind } });
  const copy = prepareMiniAppPackage(exportMiniAppPackage(app));
  expect(copy.manifest.settings?.kind).toEqual(kind);
});

test('drops extra fields from both the snapshot and its exported manifest', () => {
  const original = { name: 'Example', settings: { enabled: { type: 'boolean', default: false } } };
  const expected = from(original);
  const imported = from({
    ...original,
    future: 'omit',
    settings: { enabled: { ...original.settings.enabled, hint: 'omit' } }
  });
  expect(imported).toEqual(expected);
  expect(prepareMiniAppPackage(exportMiniAppPackage(imported))).toEqual(expected);
});
