import { readFileSync } from 'node:fs';
import { resolve, matchesGlob } from 'node:path';
import ts from 'typescript';
import config from '../../vitest.config.js';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const manifest = (path: string) => JSON.parse(read(`${path}/package.json`));

describe('unified Server entry and EE implementation boundary', () => {
  it('keeps the public application entrypoint separate from the EE implementation', () => {
    const app = manifest('mar-server');
    const implementation = manifest('ee/server');
    expect(app.dependencies['@myagentroam-enterprise/server-implementation']).toBe('workspace:*');
    expect(implementation.private).toBe(true);
    expect(implementation.version).toBe(app.version);
    expect(implementation.exports['.'].import).toBe('./dist/app.js');
    expect(implementation.exports['.'].development).toBe('./src/app.ts');
    expect(app.scripts.dev).toContain('--conditions=development');
    expect(implementation.files).toEqual(['dist']);
    expect(app.dependencies).not.toHaveProperty('@myagentroam/node');
    const imports = ts
      .preProcessFile(read('mar-server/src/main.ts'))
      .importedFiles.map((item) => item.fileName);
    expect(imports).toContain('@myagentroam-enterprise/server-implementation');
  });

  it('declares the EE implementation as an input to the Server image build', () => {
    expect(read('Dockerfile')).toContain('COPY ee/server/package.json ee/server/package.json');
    expect(read('Dockerfile')).toContain('COPY ee/server ee/server');
    const stage = read('Dockerfile')
      .split('FROM dependencies AS server-build')[1]
      .split('\nFROM ')[0];
    // Connectors consume Agent types, so the Server build must not clean them again.
    const builds = stage.split('\n').filter((line) => line.startsWith('RUN pnpm --filter'));
    expect(builds).toEqual([
      'RUN pnpm --filter @myagentroam/agent... build',
      "RUN pnpm --filter-prod @myagentroam/server... --filter '!@myagentroam/agent' build"
    ]);
  });

  it('includes EE package unit tests in product discovery and type checking', () => {
    const typecheck = JSON.parse(read('tsconfig.tests.json'));
    for (const area of ['web', 'server']) {
      const path = `ee/${area}/test/unit/example.test.ts`;
      expect(
        config.test?.include?.some((pattern) => matchesGlob(path, pattern)),
        path
      ).toBe(true);
      expect(
        typecheck.include.some((pattern: string) => matchesGlob(path, pattern)),
        path
      ).toBe(true);
    }
  });
});
