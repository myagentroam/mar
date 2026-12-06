import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bundledRipgrepPath } from '../../src/ripgrep-binary.js';
import type { NodeWorkspace } from '../../src/workspace/contracts.js';
import { WorkspaceContentSearchService } from '../../src/workspace/workspace-content-search-service.js';
import type { WorkspaceFileService } from '../../src/workspace/workspace-file-service.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(
  engine: 'NODE' | 'RIPGREP',
  sources: Record<string, string>,
  truncated = false
) {
  const path = await mkdtemp(join(tmpdir(), 'mar-content-search-'));
  roots.push(path);
  await Promise.all(
    Object.entries(sources).map(([name, text]) => writeFile(join(path, name), text))
  );
  const entries = Object.keys(sources).map((path) => ({ path }));
  const files = {
    index: () => ({ contentCandidates: async () => ({ entries, truncated }) })
  } as unknown as WorkspaceFileService;
  return {
    workspace: { id: `content-search-${path}`, path } as NodeWorkspace,
    service: new WorkspaceContentSearchService(
      files,
      process.platform,
      engine === 'RIPGREP' ? bundledRipgrepPath() : null
    )
  };
}

it('preserves complete native regex matches when JSON output reaches its byte budget', async () => {
  const source = ('needle ' + '"'.repeat(60_000) + '\n').repeat(20);
  const { service, workspace } = await fixture('RIPGREP', { 'wide.txt': source });
  const result = await service.search(workspace, { query: '^needle', regex: true });
  expect(result).toMatchObject({ engine: 'RIPGREP', truncated: true, skippedFiles: 0 });
  expect(result.matches[0]).toMatchObject({ path: 'wide.txt', line: 1, column: 1 });
  expect(result.matches.length).toBeLessThan(20);
});

describe.each(['NODE', 'RIPGREP'] as const)('Workspace content search (%s)', (engine) => {
  it('searches a workspace file named dash rather than standard input', async () => {
    const { service, workspace } = await fixture(engine, { '-': 'needle\n' });
    await expect(service.search(workspace, { query: 'needle' })).resolves.toMatchObject({
      engine,
      truncated: false,
      matches: [{ path: '-', line: 1, column: 1, preview: 'needle' }]
    });
  });

  it.each(['SOO', 'ſOO'])('uses the original UTF-16 column for a literal %s', async (match) => {
    const preview = `🧭 İ ${match}`;
    const { service, workspace } = await fixture(engine, { 'unicode.txt': `${preview}\n` });
    await expect(service.search(workspace, { query: 'soo' })).resolves.toMatchObject({
      engine,
      matches: [{ path: 'unicode.txt', line: 1, column: 6, preview }]
    });
  });

  it('searches later usable entries even when the underlying candidate snapshot is partial', async () => {
    const sources = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `file-${index}.ts`,
        index === 39 ? 'findMe();' : 'miss'
      ])
    );
    const { service, workspace } = await fixture(engine, sources, true);
    await expect(service.search(workspace, { query: 'findMe' })).resolves.toEqual({
      engine,
      matches: [{ path: 'file-39.ts', line: 1, column: 1, preview: 'findMe();' }],
      truncated: true,
      skippedFiles: 0
    });
  });

  it.each([20, 21])(
    'reports per-file clipping only if %i matching lines actually overflow',
    async (count) => {
      const { service, workspace } = await fixture(engine, {
        'busy.ts': 'needle\n'.repeat(count),
        'other.ts': 'needle'
      });
      const result = await service.search(workspace, { query: 'needle' });
      expect(result.engine).toBe(engine);
      expect(result.truncated).toBe(count > 20);
      expect(
        result.matches.filter(({ path }) => path === 'busy.ts').map(({ line }) => line)
      ).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
      expect(result.matches).toContainEqual({
        path: 'other.ts',
        line: 1,
        column: 1,
        preview: 'needle'
      });
    }
  );

  it.each([200, 201])(
    'reports global clipping only if %i matching lines actually overflow',
    async (count) => {
      const sources = Object.fromEntries(
        Array.from({ length: 11 }, (_, index) => [
          `file-${index}.ts`,
          'needle\n'.repeat(index < 10 ? 20 : count - 200)
        ])
      );
      const { service, workspace } = await fixture(engine, sources);
      const result = await service.search(workspace, { query: 'needle' });
      expect(result.engine).toBe(engine);
      expect(result.matches).toHaveLength(200);
      expect(result.truncated).toBe(count > 200);
    }
  );

  it('preserves the original source column with a bounded UTF-16 preview', async () => {
    const prefix = '😀'.repeat(4200) + ' ';
    const { service, workspace } = await fixture(engine, { 'main.ts': `${prefix}foo();\r\n` });
    const result = await service.search(workspace, { query: 'foo' });
    expect(result).toMatchObject({
      engine,
      truncated: false,
      matches: [{ path: 'main.ts', line: 1, column: prefix.length + 1, preview: '😀'.repeat(4096) }]
    });
  });
});
