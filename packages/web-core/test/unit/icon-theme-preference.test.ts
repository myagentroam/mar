import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { marIconTheme as mar } from '../../src/icon-themes/index.js';
import illustrations from '../../src/icon-themes/mar/illustrations.svg?raw';
import mapping from '../../src/icon-themes/mar/mapping.json';
describe('Bundled MAR file icons', () => {
  it('Matches MAR icons by exact name, longest suffix, ordinary suffix and fallback', () => {
    for (const [name, icon] of [
      ['AGENTS.MD', 'agent'],
      ['nested.dir/AGENTS.MD', 'agent'],
      ['nested.dir/Dockerfile', 'docker'],
      ['tools/Containerfile', 'docker'],
      ['build.Dockerfile', 'docker'],
      ['.dockerignore', 'docker'],
      ['build.Dockerfile.dockerignore', 'docker'],
      ['compose.yaml', 'docker'],
      ['compose.yml', 'docker'],
      ['docker-compose.yaml', 'docker'],
      ['nested.dir/DOCKER-COMPOSE.YML', 'docker'],
      ['compose.override.yaml', 'docker'],
      ['compose.override.yml', 'docker'],
      ['docker-compose.override.yaml', 'docker'],
      ['docker-compose.override.yml', 'docker'],
      ['service.compose.yaml', 'yaml'],
      ['compose.prod.yaml', 'yaml'],
      ['settings.yaml', 'yaml'],
      ['project.npmignore', 'ignore'],
      ['nested.dir/.py', 'fallback'],
      ['CLAUDE.local.md', 'agent'],
      ['.mcp.json', 'bridge'],
      ['foo.instructions.md', 'agent'],
      ['foo.ts', 'ts'],
      ['foo.d.MTS', 'decl'],
      ['foo.spec.ts', 'test'],
      ['pasted-text.TXT', 'txt'],
      ['notes.rst', 'text'],
      ['illustrations.svg', 'vector'],
      ['illustrations.SVGZ', 'vector'],
      ['screenshot.png', 'image'],
      ['latest.tar.zst', 'archive'],
      ['firmware.BIN', 'binary'],
      ['payload.blob', 'binary'],
      ['data.dat', 'binary'],
      ['places.geojson', 'geo'],
      ['schedule.ics', 'mail'],
      ['script.PY', 'python'],
      ['script.pyi', 'decl'],
      ['module.pyx', 'cython'],
      ['legacy.vhd', 'fallback'],
      ['asset.obj', 'fallback'],
      ['.md', 'fallback'],
      ['README', 'readme'],
      ['constructor', 'fallback'],
      ['asset.toString', 'fallback']
    ] as const) {
      expect(mar.resolveFile(name, true)).toMatchObject({
        kind: 'sprite',
        href: expect.stringMatching(new RegExp(`#mar-file-${icon}$`, 'u'))
      });
    }
  });

  it('Shares a stylesheet icon across CSS and its preprocessor formats', () => {
    const css = mar.resolveFile('theme.css', true);
    expect(css).toMatchObject({ kind: 'sprite', href: expect.stringMatching(/#mar-file-style$/u) });
    for (const extension of ['SCSS', 'sass', 'less', 'styl', 'stylus', 'sss', 'pcss']) {
      expect(mar.resolveFile(`theme.${extension}`, true)).toEqual(css);
    }
  });

  it('Shares the C icon with generic headers and reserves C++ for its own suffixes', () => {
    for (const [name, id] of [
      ['main.c', 'c'],
      ['main.cpp', 'cpp'],
      ['main.cxx', 'cpp'],
      ['main.cc', 'cpp'],
      ['main.c++', 'cpp'],
      ['include/widget.hpp', 'cpp'],
      ['include/widget.hxx', 'cpp'],
      ['include/widget.hh', 'cpp'],
      ['include/widget.h++', 'cpp'],
      ['include/shared.h', 'c'],
      ['include/shared.H', 'c'],
      ['include/kernel.cuh', 'cuda']
    ] as const) {
      expect(mar.resolveFile(name, true)).toMatchObject({
        kind: 'sprite',
        href: expect.stringMatching(new RegExp(`#mar-file-${id}$`, 'u'))
      });
    }
  });

  it('Ships a symbol and a complete palette for every mapped MAR icon', () => {
    const ids = [
      ...illustrations.matchAll(/<symbol id="mar-file-([a-z-]+)" viewBox="0 0 24 24">/gu)
    ].map((match) => match[1]);
    const referenced = new Set([
      ...Object.values(mapping.fileNames),
      ...Object.values(mapping.fileExtensions),
      ...Object.values(mapping.folderNames),
      ...Object.values(mapping.fallback)
    ]);
    expect(Object.keys(mapping.artwork).toSorted()).toEqual([...referenced].toSorted());
    const usedSymbols = new Set(
      Object.entries(mapping.artwork).map(([id, artwork]) =>
        'symbol' in artwork ? artwork.symbol : id
      )
    );
    expect(ids.toSorted()).toEqual([...usedSymbols].toSorted());
    for (const { accent } of Object.values(mapping.artwork)) {
      expect(mapping.colors[accent as keyof typeof mapping.colors]).toEqual({
        light: expect.stringMatching(/^#[0-9a-f]{6}$/iu),
        dark: expect.stringMatching(/^#[0-9a-f]{6}$/iu)
      });
    }
  });

  it.each([true, false])('Uses blue only for AGENTS.md among robot icons (light=%s)', (light) => {
    const agents = mar.resolveFile('docs/AGENTS.md', light);
    const claude = mar.resolveFile('CLAUDE.md', light);
    expect(agents).toMatchObject({ kind: 'sprite', color: light ? '#0069e8' : '#59a9ff' });
    expect(claude).toMatchObject({ kind: 'sprite', color: light ? '#8039e8' : '#bd96ff' });
    if (agents.kind !== 'sprite' || claude.kind !== 'sprite')
      throw new Error('Expected SVG sprite');
    expect(agents.href).toBe(claude.href);
  });

  it('Keeps the offline icon preview synchronized with the product resources', () => {
    const generator = fileURLToPath(
      new URL('../../src/icon-themes/mar/generate-preview.mjs', import.meta.url)
    );
    execFileSync(process.execPath, [generator, '--check'], { stdio: 'pipe' });
  });

  it('Resolves folders independently and reuses geometry across light and dark colors', () => {
    const light = mar.resolveFolder(true, 'SRC');
    const dark = mar.resolveFolder(false, 'src');
    expect(light).toMatchObject({ kind: 'sprite', href: expect.stringMatching(/#mar-file-src$/u) });
    expect(dark).toMatchObject({ kind: 'sprite', href: expect.stringMatching(/#mar-file-src$/u) });
    expect(dark.color).not.toBe(light.color);
    expect(mar.resolveFolder(true, 'packages/web-core/SRC')).toEqual(light);
    expect(mar.resolveFolder(true, 'AGENTS.md')).toEqual(mar.resolveFolder(true));
  });

  it('Marks only source and conventional test directories in MAR', () => {
    for (const name of ['test', 'tests', 'nested/__TESTS__']) {
      expect(mar.resolveFolder(true, name)).toMatchObject({
        kind: 'sprite',
        href: expect.stringMatching(/#mar-file-tests$/u)
      });
    }
    for (const name of ['.agents', '.git', 'data', 'docs', 'dist', 'node_modules', 'assets']) {
      expect(mar.resolveFolder(true, name)).toEqual(mar.resolveFolder(true));
    }
  });
});
