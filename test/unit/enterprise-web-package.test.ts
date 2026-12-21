import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const defaultBackground = JSON.parse(
  read('mar-web-console/public/manifest.webmanifest')
).background_color;

describe('enterprise Web package boundary', () => {
  it.each(['mar-web-console/index.html'] as const)(
    'initializes the default dark Console theme before mounting: %s',
    (entry) => {
      const script = read(entry).match(/<script>([\s\S]*?)<\/script>/u)?.[1];
      expect(script).toBeDefined();

      for (const pathname of ['/', '/index.html', '/console', '/console/']) {
        for (const stored of [null, '', 'unknown-theme', 'daylight', 'dark']) {
          const attributes = new Map<string, string>();
          const classes = new Set<string>();
          const themeColor = {
            content: read(entry).match(/name="theme-color" content="([^"]+)"/u)![1]
          };
          runInNewContext(script!, {
            location: { pathname },
            localStorage: { getItem: () => stored },
            document: {
              documentElement: {
                setAttribute: (name: string, value: string) => attributes.set(name, value),
                classList: { add: (name: string) => classes.add(name) }
              },
              querySelector: () => themeColor
            }
          });

          const dark = stored !== 'daylight';
          expect(attributes.get('data-theme')).toBe(dark ? 'dark' : undefined);
          expect(classes.has('dark')).toBe(dark);
          expect(themeColor.content).toBe(dark ? defaultBackground : '#f8fbff');
        }
      }
    }
  );

  it('keeps the PWA launch and browser theme colors aligned', () => {
    const manifest = JSON.parse(read('mar-web-console/public/manifest.webmanifest'));
    expect(manifest.theme_color).toBe('#1a1a1a');
    expect(manifest.background_color).toBe(manifest.theme_color);
  });

  it('uses a private workspace implementation with a thin application entry', () => {
    const app = JSON.parse(read('mar-web-console/package.json'));
    const implementation = JSON.parse(read('ee/web/package.json'));
    expect(app.dependencies['@myagentroam-enterprise/web-implementation']).toBe('workspace:*');
    expect(implementation.private).toBe(true);
    expect(implementation.version).toBe(app.version);
    expect(implementation.exports['.']).toBe('./src/bootstrap.ts');
    const entry = ts.preProcessFile(read('mar-web-console/src/main.ts'));
    expect(entry.importedFiles.map(({ fileName }) => fileName)).toEqual([
      '@myagentroam-enterprise/web-implementation'
    ]);
  });
});
