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
    expect(app.manifest).toMatchObject({ entry: 'index.html', apiRevision: 1 });
    expect(app.files.get('index.html')?.toString()).toBe(entry[1]);
    const next = prepareMiniAppPackage(exportMiniAppPackage(app));
    expect(next.manifest).toEqual(app.manifest);
    expect(next.files).toEqual(app.files);
  });
  test('uses the same normalized package for a Chat bundle and ZIP, including separate widget and binary assets', () => {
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
    const app = prepareMiniAppPackage(
      files.map(([path, data]) => ({ path, bytes: Buffer.from(data) }))
    );
    expect(app).toEqual(prepareMiniAppPackage(zip(files)));
    expect(app.manifest.widget?.entry).toBe('widget.html');
  });
  test('keeps unsupported revisions readable, preserves no-SDK and requires explicit adaptation', () => {
    expect(from({ apiRevision: null }).manifest.apiRevision).toBeNull();
    expect(from({ apiRevision: 2 }).needsAdaptation).toBe(true);
    const legacy = zip([entry, ['app.json', JSON.stringify({ apiRevision: 2 })]]);
    expect(prepareMiniAppPackage(legacy, 2, true).manifest.apiRevision).toBe(1);
    expect(prepareMiniAppPackage(zip([entry]), 2).needsAdaptation).toBe(true);
    expect(prepareMiniAppPackage(zip([entry]), null).manifest.apiRevision).toBeNull();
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
  test('rejects traversal, colliding paths and duplicate files from both sources', () => {
    for (const bad of [['../x'], ['x', 'x/y'], ['a', 'A'], ['x', 'x'], ['app.json/x'], ['a\\b']]) {
      const files: [string, string][] = [entry, ...bad.map((s): [string, string] => [s, ''])];
      expect(() => prepareMiniAppPackage(zip(files))).toThrow('APP_PACKAGE_INVALID');
      expect(() =>
        prepareMiniAppPackage(files.map(([path, s]) => ({ path, bytes: Buffer.from(s) })))
      ).toThrow('APP_PACKAGE_INVALID');
    }
  });
  test('enforces entry and aggregate limits before accepting a package', () => {
    expect(() =>
      prepareMiniAppPackage([{ path: 'index.html', bytes: Buffer.alloc(8 * 1024 * 1024 + 1) }])
    ).toThrow('APP_PACKAGE_LIMIT');
    expect(() => prepareMiniAppPackage(Buffer.alloc(16 * 1024 * 1024 + 1))).toThrow(
      'APP_PACKAGE_LIMIT'
    );
    expect(() => prepareMiniAppPackage(zip([['a', '']]))).toThrow('APP_PACKAGE_INVALID');
  });
});
