import {
  open,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileSpecifierParser } from '@myagentroam/code-navigation';
import * as operational from '../../src/operational.js';
import * as indexStorage from '../../src/service/code-navigation/ctags-index-storage.js';
import type { WorkspaceFileEntry } from '../../src/workspace/contracts.js';
import { WorkspaceCodeNavigationService } from '../../src/workspace/workspace-code-navigation-service.js';
import {
  buildIncrementalTags,
  runCtags
} from '../../src/service/code-navigation/ctags-index-storage.js';
import { TagReader } from '../../src/service/code-navigation/ctags-query.js';
import { CtagsDeclarationIndex } from '../../src/service/code-navigation/ctags-declaration-index.js';
import type { WorkspaceFileService } from '../../src/workspace/workspace-file-service.js';

const temporaryDirectories: string[] = [];
const fixtureCleanups: Array<() => Promise<void>> = [];

async function settleBackgroundOperations(services: readonly WorkspaceCodeNavigationService[]) {
  // Background work now belongs to the declaration-index owner.
  const states = services.map(
    (service) =>
      (
        service as unknown as {
          options: {
            declarations: {
              preparations: Map<string, Promise<void>>;
              candidateRefreshes: Map<string, Promise<void>>;
              builds: Map<string, Promise<void>>;
            };
          };
        }
      ).options.declarations
  );
  const errors: unknown[] = [];
  // Refresh completion can enqueue a build; drain all owners before deleting their files.
  for (;;) {
    const pending = states.flatMap((state) => [
      ...state.preparations.values(),
      ...state.candidateRefreshes.values(),
      ...state.builds.values()
    ]);
    if (pending.length === 0) break;
    for (const result of await Promise.allSettled(pending))
      if (result.status === 'rejected') errors.push(result.reason);
  }
  expect(errors).toEqual([]);
}

it('locates complete UTF-8 rows across binary probes and long runs of identical names', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-tag-window-'));
  temporaryDirectories.push(directory);
  const file = join(directory, 'tags');
  const names = ['Alpha', ...Array<string>(1500).fill('Ωmega'), '符号'];
  const rows = names.map((name, i) => `${name}\t路径${i}.ts\t1;"\tfunction`);
  const contents = rows.join('\r\n') + '\r\n';
  await writeFile(file, contents);
  const handle = await open(file, 'r');
  try {
    const size = Buffer.byteLength(contents);
    const reader = new TagReader(handle, size);
    expect(await reader.firstOffset('Alpha')).toBe(0);
    let offset = await reader.firstOffset('Ωmega');
    expect(offset).toBe(Buffer.byteLength(rows[0]!) + 2);
    for (const row of rows.slice(1)) {
      const line = await reader.lineAt(offset);
      expect(line?.text).toBe(row);
      offset = line!.nextOffset;
    }
    expect(offset).toBe(size);
    expect(await reader.firstOffset('龍')).toBe(size);
    expect(await reader.lineAt(await reader.firstOffset('符号'))).toMatchObject({
      text: rows.at(-1)
    });
  } finally {
    await handle.close();
  }
});

it('records ctags failure diagnostics without logging tags output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-ctags-failure-'));
  temporaryDirectories.push(directory);
  const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    await expect(
      runCtags(process.execPath, directory, join(directory, 'files'), join(directory, 'tags'))
    ).rejects.toThrow('SYMBOL_INDEX_BUILD_FAILED');
    const logged = log.mock.calls.map(([line]) => String(line)).join('');
    expect(logged).toContain('node.command.failed');
    expect(logged).toContain('ctags');
    expect(logged).toContain('errorDetails');
  } finally {
    log.mockRestore();
  }
});

it('merges a deletion-only delta without writing a record for an exhausted iterator', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-ctags-merge-'));
  temporaryDirectories.push(directory);
  const oldTags = join(directory, 'old.tags');
  const newTags = join(directory, 'tags');
  const retained = 'alpha\tsrc/kept.c\t1;"\tmacro\n';
  await writeFile(oldTags, `${retained}omega\tsrc/deleted.c\t1;"\tmacro\textras:reference\n`);

  await buildIncrementalTags(
    process.execPath,
    directory,
    oldTags,
    { changed: [], removed: ['src/deleted.c'] },
    directory,
    newTags
  );

  await expect(readFile(newTags, 'utf8')).resolves.toBe(retained);
});

afterEach(async () => {
  try {
    for (const cleanup of fixtureCleanups.splice(0)) await cleanup();
  } finally {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true }))
    );
    vi.restoreAllMocks();
  }
});

interface Fixture {
  readonly root: string;
  readonly service: WorkspaceCodeNavigationService;
  readonly entries: WorkspaceFileEntry[];
  readonly candidateRequests: boolean[];
  readonly refreshRequests: boolean[];
  readonly createService: (options?: {
    readonly waitForRefresh?: boolean;
  }) => WorkspaceCodeNavigationService;
  readonly refreshes: () => number;
  readonly releaseRefresh: () => void;
  readonly releaseCandidates: () => void;
  /** Republishes the same entries with a different scan-truncation flag. */
  readonly setSnapshotTruncated: (truncated: boolean) => void;
}

async function fixture(
  initialOptions: {
    readonly waitForRefresh?: boolean;
    readonly waitForCandidates?: boolean;
    readonly tagLineEnding?: '\n' | '\r\n';
  } = {}
): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), 'mar-code-navigation-'));
  temporaryDirectories.push(directory);
  const root = resolve(directory, 'workspace');
  const home = resolve(directory, 'home');
  const executable = resolve(directory, 'fake-ctags.mjs');
  await writeFile(resolve(executable), fakeCtagsSource(initialOptions.tagLineEnding), {
    mode: 0o700
  });
  await chmod(executable, 0o700);
  await writeFile(resolve(root, 'src/foo.ts'), 'export function foo() { return 1; }\\n', {
    encoding: 'utf8',
    flag: 'w'
  }).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    const { mkdir } = await import('node:fs/promises');
    await mkdir(resolve(root, 'src'), { recursive: true });
    await writeFile(resolve(root, 'src/foo.ts'), 'export function foo() { return 1; }\\n');
  });
  const fooMetadata = await stat(resolve(root, 'src/foo.ts'));
  const entries: WorkspaceFileEntry[] = [
    {
      path: 'src/foo.ts',
      name: 'foo.ts',
      kind: 'FILE',
      size: fooMetadata.size,
      modifiedAt: fooMetadata.mtimeMs
    }
  ];
  const candidateRequests: boolean[] = [];
  const refreshRequests: boolean[] = [];
  const services: WorkspaceCodeNavigationService[] = [];
  const pendingRefreshReleases = new Set<() => void>();
  const log = vi.spyOn(operational, 'nodeLog');
  let closing = false;
  let refreshes = 0;
  let releaseRefresh: () => void = () => undefined;
  let releaseCandidates: () => void = () => undefined;
  const candidateBarrier = new Promise<void>((resolvePromise) => {
    releaseCandidates = resolvePromise;
  });
  fixtureCleanups.push(async () => {
    closing = true;
    releaseCandidates();
    for (const release of pendingRefreshReleases) release();
    await settleBackgroundOperations(services);
    expect(
      log.mock.calls.filter(
        ([event]) =>
          event === 'node.command.failed' || event === 'workspace.code_navigation.index.failed'
      )
    ).toEqual([]);
  });
  let snapshotTruncated = false;
  const resetSnapshots = new Set<() => void>();
  const createService = (options: { readonly waitForRefresh?: boolean } = {}) => {
    let loaded = false;
    // The real `WorkspaceFileIndex` publishes a new readonly array for every
    // rebuilt snapshot and only replaces it as a whole; the fixture keeps the
    // same invariant by copying on publish instead of handing out `entries`.
    let snapshot: readonly WorkspaceFileEntry[] | undefined;
    let publishedSignature = '';
    resetSnapshots.add(() => {
      snapshot = undefined;
    });
    const publish = () => {
      snapshot = [...entries];
      publishedSignature = entries
        .map((entry) => `${entry.path}:${entry.size}:${entry.modifiedAt}`)
        .join('|');
      return snapshot;
    };
    // Mirrors the real index: a rebuilt snapshot is a new readonly array, while
    // an unchanged snapshot is stable and can be reused by derived projections.
    const current = () => {
      const signature = entries
        .map((entry) => `${entry.path}:${entry.size}:${entry.modifiedAt}`)
        .join('|');
      return signature === publishedSignature ? (snapshot ?? publish()) : publish();
    };
    const files = {
      index: () => ({
        contentCandidates: async (input: { readonly requireFresh?: boolean } = {}) => {
          candidateRequests.push(input.requireFresh === true);
          if (initialOptions.waitForCandidates) await candidateBarrier;
          loaded = true;
          return { entries: current(), truncated: snapshotTruncated };
        },
        peekContentCandidates: () =>
          loaded ? { entries: current(), truncated: snapshotTruncated } : undefined,
        refreshContentCandidates: (requireFresh = false) => {
          refreshRequests.push(requireFresh);
          refreshes += 1;
          loaded = true;
          // A refresh is a new snapshot, exactly like a rebuilt file index.
          snapshot = undefined;
          if (!options.waitForRefresh || closing) return Promise.resolve();
          return new Promise<void>((resolvePromise) => {
            const release = () => {
              pendingRefreshReleases.delete(release);
              resolvePromise();
            };
            pendingRefreshReleases.add(release);
            releaseRefresh = release;
          });
        }
      })
    } as unknown as WorkspaceFileService;
    const service = new WorkspaceCodeNavigationService({
      files,
      declarations: new CtagsDeclarationIndex({
        nodeId: () => 'node_test',
        ctagsExecutable: () => executable,
        indexHome: () => home,
        files: {
          contentCandidates: (workspace, requireFresh) =>
            files.index(workspace).contentCandidates({ requireFresh }),
          peekContentCandidates: (workspace) => files.index(workspace).peekContentCandidates(),
          refreshContentCandidates: (workspace, requireFresh) =>
            files.index(workspace).refreshContentCandidates(requireFresh)
        }
      })
    });
    services.push(service);
    return service;
  };
  return {
    root,
    entries,
    candidateRequests,
    refreshRequests,
    service: createService(initialOptions),
    createService,
    refreshes: () => refreshes,
    releaseRefresh: () => releaseRefresh(),
    releaseCandidates: () => releaseCandidates(),
    setSnapshotTruncated: (truncated) => {
      snapshotTruncated = truncated;
      for (const reset of resetSnapshots) reset();
    }
  };
}

async function eventuallyReady(
  service: WorkspaceCodeNavigationService,
  root: string,
  symbol = 'foo',
  path = 'src/current.ts'
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await settleBackgroundOperations([service]);
    const result = await service.definition({ id: 'workspace-1', path: root } as never, {
      path,
      symbol
    });
    if (result.state === 'READY') {
      await settleBackgroundOperations([service]);
      return result;
    }
  }
  throw new Error('index did not become ready');
}

function fileReference(value: string, text = sourceText(value), click = value) {
  const from = text.indexOf(click);
  // The submitted range is whatever the shared parser reports for this click:
  // inline Markdown widens `to` to cover a `#anchor`, and reference-style
  // links report the whole occurrence. The fixture must submit that same span
  // or Node correctly rejects the mismatch.
  const path =
    text.includes('](../') || text.includes('][') ? 'docs/notes/current.md' : 'src/current.ts';
  const parsed = fileSpecifierParser(path, text)?.find(text, from);
  const range = parsed?.outcome === 'reference' ? parsed.reference : undefined;
  return {
    languageId: 'fixture',
    extractorId: 'fixture.reference',
    kind: 'module' as const,
    value,
    from,
    to: range?.value === value ? range.to : from + value.length,
    ...(range?.value === value && range.anchor !== undefined ? { anchor: range.anchor } : {}),
    sourceContext: { text, position: from }
  };
}

function sourceText(value: string): string {
  if (value === 'child' || value.endsWith('.rs')) return `#[path = "${value}"] mod child;`;
  if (value === 'hal/ZOSHalMisc.h') return `#include "${value}"`;
  if (value === '.' || value === '..' || (/^\.+[A-Za-z_]/u.test(value) && !value.includes('/')))
    return `from ${value} import value`;
  if (value.startsWith('package.')) return `import ${value}`;
  if (value.startsWith('com.example.')) return `import static ${value};`;
  return `import "${value}";`;
}

// Exercise the real capacity check without producing 512 MiB of tags.
async function oversizedTags(destination: string): Promise<number> {
  const handle = await open(destination, 'w');
  try {
    await handle.truncate(512 * 1024 * 1024 + 1);
  } finally {
    await handle.close();
  }
  return 1;
}

describe('WorkspaceCodeNavigationService', () => {
  it.each([false, true])(
    'does not rebuild oversized tags until inputs change (previous generation: %s)',
    async (previous) => {
      const { root, service, entries, setSnapshotTruncated } = await fixture();
      const workspace = { id: 'workspace-1', path: root } as never;
      const lookup = () => service.definition(workspace, { path: '.', symbol: 'foo' });
      const prepare = () => service.prepare(workspace, { path: 'src/foo.ts' });
      if (previous) await eventuallyReady(service, root);
      const file = 'src/extra.ts';
      await writeFile(resolve(root, file), 'export function extra() {}');
      const info = await stat(resolve(root, file));
      entries.push({
        kind: 'FILE',
        name: 'extra.ts',
        path: file,
        modifiedAt: info.mtimeMs,
        size: info.size
      });
      const full = vi
        .spyOn(indexStorage, 'runCtags')
        .mockImplementationOnce((_exe, _cwd, _list, dest) => oversizedTags(dest));
      const delta = vi
        .spyOn(indexStorage, 'buildIncrementalTags')
        .mockImplementationOnce((_exe, _root, _prev, _delta, _dir, dest) => oversizedTags(dest));
      const failed = { state: 'FAILED', failureCode: 'SYMBOL_INDEX_LIMIT_EXCEEDED' };
      expect((await lookup()).state).toBe(previous ? 'STALE' : 'BUILDING');
      const log = vi.mocked(operational.nodeLog);
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          'workspace.code_navigation.index.failed',
          expect.objectContaining({ failureCode: failed.failureCode })
        )
      );
      expect(log.mock.calls.filter(([name]) => name.endsWith('.failed'))).toHaveLength(1);
      log.mockClear();
      const home = resolve(dirname(root), 'home', 'node_test');
      const [directory] = await readdir(home);
      const generations = resolve(home, directory!, 'generations');
      expect(await readdir(generations)).toHaveLength(previous ? 1 : 0);
      await expect(lookup()).resolves.toMatchObject(failed);
      setSnapshotTruncated(true);
      await expect(prepare()).resolves.toMatchObject(failed);
      await expect(lookup()).resolves.toMatchObject({
        ...failed,
        truncated: previous,
        targets: previous ? [expect.objectContaining({ path: 'src/foo.ts' })] : []
      });
      expect(full.mock.calls.length + delta.mock.calls.length).toBe(1);
      if (previous) {
        await rm(resolve(root, 'src/foo.ts'));
        await expect(lookup()).resolves.toMatchObject({ ...failed, targets: [] });
        entries.shift();
      } else entries.pop();
      full.mockRestore();
      delta.mockRestore();
      await expect(prepare()).resolves.toEqual({ state: previous ? 'STALE' : 'BUILDING' });
      await settleBackgroundOperations([service]);
      expect(log).toHaveBeenCalledWith(
        'workspace.code_navigation.index.completed',
        expect.anything()
      );
      await expect(
        eventuallyReady(service, root, previous ? 'extra' : 'foo')
      ).resolves.toMatchObject({ state: 'READY', targets: [expect.anything()] });
    }
  );

  it('does not carry an in-flight capacity failure into a new registration of the same path', async () => {
    const { service, root } = await fixture();
    const release = Promise.withResolvers<void>();
    const run = vi
      .spyOn(indexStorage, 'runCtags')
      .mockImplementationOnce(async (_, _cwd, _list, dest) => {
        await release.promise;
        return oversizedTags(dest);
      });
    const lookup = (id: string) =>
      service.definition({ id, path: root } as never, { path: '.', symbol: 'foo' });
    try {
      await expect(lookup('old')).resolves.toMatchObject({ state: 'BUILDING' });
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      service.forget('old');
      await expect(lookup('workspace-1')).resolves.toMatchObject({ state: 'BUILDING' });
    } finally {
      release.resolve();
    }
    await settleBackgroundOperations([service]);
    await expect(lookup('workspace-1')).resolves.toMatchObject({ state: 'BUILDING' });
    await expect(eventuallyReady(service, root)).resolves.toMatchObject({ state: 'READY' });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('allows an unchanged source to retry after a transient Ctags failure', async () => {
    const { service, root } = await fixture();
    const workspace = { id: 'workspace-1', path: root } as never;
    const run = vi.spyOn(indexStorage, 'runCtags').mockRejectedValueOnce(new Error('temporary'));
    const log = vi.mocked(operational.nodeLog);
    await expect(service.prepare(workspace, { path: 'src/foo.ts' })).resolves.toEqual({
      state: 'BUILDING'
    });
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(
        'workspace.code_navigation.index.failed',
        expect.objectContaining({ failureCode: 'SYMBOL_INDEX_BUILD_FAILED', sourceFiles: 1 })
      )
    );
    log.mockClear();
    await expect(
      service.definition(workspace, { path: '.', symbol: 'foo' })
    ).resolves.toMatchObject({
      state: 'FAILED',
      failureCode: 'SYMBOL_INDEX_BUILD_FAILED'
    });
    await expect(eventuallyReady(service, root)).resolves.toMatchObject({ state: 'READY' });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not recreate a forgotten index when an outstanding refresh completes', async () => {
    const { service, root, createService, releaseRefresh } = await fixture();
    await eventuallyReady(service, root);
    const restarted = createService({ waitForRefresh: true });
    const workspace = { id: 'workspace-1', path: root } as never;
    await expect(
      restarted.definition(workspace, { path: '.', symbol: 'foo' })
    ).resolves.toMatchObject({
      state: 'STALE'
    });
    const run = vi.spyOn(indexStorage, 'runCtags');
    restarted.forget('workspace-1');
    const home = resolve(dirname(root), 'home', 'node_test');
    await vi.waitFor(async () => expect(await readdir(home)).toEqual([]));
    releaseRefresh();
    await settleBackgroundOperations([restarted]);
    expect(run).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual([]);
  });

  it('queries declarations workspace-wide while rejecting unregistered symbol sources', async () => {
    const { service, root } = await fixture();
    await eventuallyReady(service, root);

    // Explicit workspace-wide symbol search (`path: '.'`) is not a file
    // classification and stays available from any surface.
    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: '.',
        symbol: 'foo',
        includeReferences: false
      })
    ).resolves.toMatchObject({
      state: 'READY',
      targets: [expect.objectContaining({ path: 'src/foo.ts', line: 1 })],
      references: [],
      referenceTruncated: false
    });

    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: '.',
        symbol: '-bookworm',
        includeReferences: false
      })
    ).resolves.toMatchObject({
      state: 'READY',
      targets: [],
      references: [],
      referenceTruncated: false
    });

    // A plain file surface has no symbol source, so it never reaches the
    // declaration index for a body click.
    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'Dockerfile',
        symbol: 'foo'
      })
    ).rejects.toThrow('SYMBOL_DEFINITION_INVALID');
  });

  it('returns BUILDING before a cold candidate scan finishes and joins one preparation', async () => {
    const { service, root, releaseCandidates, candidateRequests } = await fixture({
      waitForCandidates: true
    });
    const workspace = { id: 'workspace-1', path: root } as never;
    try {
      const first = await Promise.race([
        service.definition(workspace, { path: '.', symbol: 'foo', includeReferences: false }),
        new Promise<undefined>((resolvePromise) => setTimeout(() => resolvePromise(undefined), 200))
      ]);
      expect(first?.state).toBe('BUILDING');
      await expect(
        service.definition(workspace, { path: '.', symbol: 'foo', includeReferences: false })
      ).resolves.toMatchObject({ state: 'BUILDING' });
      expect(candidateRequests).toHaveLength(1);
    } finally {
      releaseCandidates();
      await eventuallyReady(service, root);
    }
  });

  it('prewarms the first Ctags generation once for a text preview before navigation queries', async () => {
    const { service, root } = await fixture();
    const workspace = { id: 'workspace-1', path: root } as never;

    await expect(service.prepare(workspace, { path: 'src/foo.ts' })).resolves.toEqual({
      state: 'BUILDING'
    });
    await expect(eventuallyReady(service, root)).resolves.toMatchObject({
      state: 'READY',
      targets: [expect.objectContaining({ path: 'src/foo.ts', line: 1 })]
    });
    await expect(
      readFile(resolve(dirname(root), 'fake-ctags-invocations.log'), 'utf8')
    ).resolves.toBe('src/foo.ts\n');
  });

  it('indexes bundled-Ctags language maps independently from file-reference parsers', async () => {
    const { service, root, entries } = await fixture();
    const sourceFiles = [
      ['src/feature.go', 'package feature\n'],
      ['src/Feature.cs', 'class Feature {}\n'],
      ['styles/theme.css', '.button { color: red; }\n'],
      ['styles/theme.scss', '$accent: red;\n'],
      ['pages/index.html', '<main id="app">Hello</main>\n'],
      ['server/index.php', '<?php function entry() {} ?>\n'],
      ['Makefile', 'build:\n'],
      ['components/App.vue', '<template />\n'],
      ['styles/theme.sass', '$accent: red\n'],
      ['styles/theme.less', '@accent: red;\n'],
      ['docs/notes.txt', 'preview only\n']
    ] as const;
    await Promise.all(
      sourceFiles.map(async ([path, content]) => {
        await mkdir(dirname(resolve(root, path)), { recursive: true });
        await writeFile(resolve(root, path), content);
        const metadata = await stat(resolve(root, path));
        entries.push({
          path,
          name: path.slice(path.lastIndexOf('/') + 1),
          kind: 'FILE',
          size: metadata.size,
          modifiedAt: metadata.mtimeMs
        });
      })
    );

    await expect(
      service.prepare({ id: 'workspace-1', path: root } as never, { path: 'src/feature.go' })
    ).resolves.toEqual({ state: 'BUILDING' });
    await eventuallyReady(service, root);
    await expect(
      readFile(resolve(dirname(root), 'fake-ctags-invocations.log'), 'utf8')
    ).resolves.toBe(
      'Makefile,pages/index.html,server/index.php,src/Feature.cs,src/feature.go,src/foo.ts,styles/theme.css,styles/theme.scss\n'
    );
  });

  it('admits Ctags inputs from generated language maps, not browser symbol-source rules', async () => {
    const { service, root, entries } = await fixture();
    for (const [path, content] of [
      ['src/component.tsx', 'export function tsxOnly() { return 1; }\n'],
      ['src/module.mts', 'export function mtsOnly() { return 1; }\n'],
      ['src/common.cts', 'export function ctsOnly() { return 1; }\n'],
      ['docs/guide.md', '# tsxOnly\n']
    ] as const) {
      await mkdir(dirname(resolve(root, path)), { recursive: true });
      await writeFile(resolve(root, path), content);
      const metadata = await stat(resolve(root, path));
      entries.push({
        path,
        name: path.slice(path.lastIndexOf('/') + 1),
        kind: 'FILE',
        size: metadata.size,
        modifiedAt: metadata.mtimeMs
      });
    }

    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/component.tsx',
        symbol: 'tsxOnly'
      })
    ).resolves.toMatchObject({ state: 'BUILDING' });
    await expect(eventuallyReady(service, root)).resolves.toMatchObject({ state: 'READY' });

    const invocation = await readFile(resolve(dirname(root), 'fake-ctags-invocations.log'), 'utf8');
    expect(invocation.trim().split(',')).toEqual(['src/foo.ts']);
  });

  it('builds a HOME-scoped standard tags generation then binary-queries and revalidates targets', async () => {
    const { service, root, entries } = await fixture();
    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({ state: 'BUILDING', targets: [] });

    await expect(eventuallyReady(service, root)).resolves.toMatchObject({
      state: 'READY',
      targets: [
        {
          path: 'src/foo.ts',
          line: 1,
          kind: 'f',
          preview: 'export function foo() { return 1; }\\n'
        }
      ]
    });

    await rm(resolve(root, 'src/foo.ts'));
    entries.splice(0, 1);
    await expect(eventuallyReady(service, root)).resolves.toMatchObject({
      state: 'READY',
      targets: []
    });
  });

  it('returns stale, independently verified old candidates while a changed file list rebuilds', async () => {
    const { service, root, entries } = await fixture();
    await eventuallyReady(service, root);
    await writeFile(resolve(root, 'src/near.ts'), 'export function foo() { return 2; }\\n');
    const nearMetadata = await stat(resolve(root, 'src/near.ts'));
    entries.push({
      path: 'src/near.ts',
      name: 'near.ts',
      kind: 'FILE',
      size: nearMetadata.size,
      modifiedAt: nearMetadata.mtimeMs
    });

    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/near.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({
      state: 'STALE',
      targets: [{ path: 'src/foo.ts', line: 1 }]
    });

    const rebuilt = await eventuallyReady(service, root);
    expect(rebuilt.state).toBe('READY');
    expect(rebuilt.targets).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'src/near.ts', line: 1 })])
    );
  });

  it('does not treat a comment on the old declaration line as a definition while candidates are warm', async () => {
    const { service, root } = await fixture();
    const query = () =>
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/other.ts',
        symbol: 'foo',
        includeReferences: false
      });
    await expect(eventuallyReady(service, root)).resolves.toMatchObject({
      targets: [{ path: 'src/foo.ts', line: 1 }]
    });

    // An external edit can leave the word on its old line while the shared
    // metadata snapshot has not reached its scheduled refresh yet.
    await writeFile(resolve(root, 'src/foo.ts'), '// foo is no longer declared here\n');
    await expect(query()).resolves.toMatchObject({ targets: [] });
  });

  it('reports the lookup cap even when all inspected declarations are outdated', async () => {
    const { service, root, entries } = await fixture();
    const path = 'src/a-many.ts';
    await writeFile(resolve(root, path), 'function foo() {}\n'.repeat(100));
    const metadata = await stat(resolve(root, path));
    entries.push({
      path,
      name: 'a-many.ts',
      kind: 'FILE',
      size: metadata.size,
      modifiedAt: metadata.mtimeMs
    });
    await expect(eventuallyReady(service, root)).resolves.toMatchObject({ truncated: true });

    // The later src/foo.ts hit is still valid but is beyond the inspected page.
    await writeFile(resolve(root, path), '// no longer declares foo\n');
    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo',
        includeReferences: false
      })
    ).resolves.toMatchObject({ state: 'READY', targets: [], truncated: true });
  });

  it('keeps a later definition when native references exceed the verification budget', async () => {
    const { service, root, entries } = await fixture();
    const path = 'src/a-macros.c';
    await writeFile(resolve(root, path), '#undef foo\n'.repeat(100));
    const metadata = await stat(resolve(root, path));
    entries.push({
      path,
      name: 'a-macros.c',
      kind: 'FILE',
      size: metadata.size,
      modifiedAt: metadata.mtimeMs
    });

    const result = await eventuallyReady(service, root);
    expect(result.targets).toEqual([expect.objectContaining({ path: 'src/foo.ts', line: 1 })]);
    expect(result.references).toHaveLength(99);
    expect(result.references.every((reference) => reference.path === path)).toBe(true);
    expect(result.referenceTruncated).toBe(true);
    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo',
        includeReferences: false
      })
    ).resolves.toMatchObject({
      state: 'READY',
      targets: result.targets,
      references: [],
      truncated: false
    });
  });

  it('bounds tag scanning even when the caller does not request references', async () => {
    const { service, root, entries } = await fixture();
    const path = 'src/a-macros.c';
    await writeFile(resolve(root, path), '#undef foo\n'.repeat(2048));
    const metadata = await stat(resolve(root, path));
    entries.push({
      path,
      name: 'a-macros.c',
      kind: 'FILE',
      size: metadata.size,
      modifiedAt: metadata.mtimeMs
    });
    await eventuallyReady(service, root);

    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo',
        includeReferences: false
      })
    ).resolves.toMatchObject({
      state: 'READY',
      targets: [],
      references: [],
      referenceTruncated: false,
      truncated: true
    });
  });

  it.each(['\n', '\r\n'] as const)(
    'deduplicates indexed references in %j tags',
    async (tagLineEnding) => {
      const { service, root, entries } = await fixture({ tagLineEnding });
      const path = 'src/a-imports.py';
      await writeFile(resolve(root, path), 'from foo import foo\n'.repeat(99));
      const metadata = await stat(resolve(root, path));
      entries.push({
        path,
        name: 'a-imports.py',
        kind: 'FILE',
        size: metadata.size,
        modifiedAt: metadata.mtimeMs
      });

      await eventuallyReady(service, root);
      const result = await service.definition({ id: 'workspace-1', path: root } as never, {
        path: '.',
        symbol: 'foo',
        indexedReferences: true
      });
      // Published 0.17 servers can supply both fields. Indexed mode must still return references.
      const published = await service.definition({ id: 'workspace-1', path: root } as never, {
        path: '.',
        symbol: 'foo',
        includeReferences: false,
        indexedReferences: true
      });
      expect(published.references).toEqual(result.references);
      expect(result.targets).toHaveLength(1);
      expect(result.references.map(({ line }) => line)).toEqual(
        Array.from({ length: 99 }, (_, index) => index + 1)
      );
      expect(result.truncated).toBe(false);
      expect(result.referenceTruncated).toBe(false);
    }
  );

  it('does not force a fresh workspace scan when a complete tags generation already exists', async () => {
    const { service, root, candidateRequests } = await fixture();
    await eventuallyReady(service, root);
    candidateRequests.splice(0);

    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({
      state: 'READY',
      targets: [expect.objectContaining({ path: 'src/foo.ts', line: 1 })]
    });
    expect(candidateRequests).toEqual([false]);
  });

  it('drops the READY truncation flag when the same source snapshot becomes complete', async () => {
    const { service, root, setSnapshotTruncated } = await fixture();
    setSnapshotTruncated(true);
    await expect(eventuallyReady(service, root)).resolves.toMatchObject({
      state: 'READY',
      truncated: true
    });
    setSnapshotTruncated(false);
    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({
      state: 'READY',
      targets: [expect.objectContaining({ path: 'src/foo.ts', line: 1 })],
      truncated: false
    });
  });

  it('reuses a persisted generation after a Node restart before the file index refresh completes', async () => {
    const { service, root, candidateRequests, createService, refreshes, releaseRefresh } =
      await fixture();
    await eventuallyReady(service, root);
    candidateRequests.splice(0);

    const restarted = createService({ waitForRefresh: true });
    await expect(
      restarted.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({
      state: 'STALE',
      targets: [expect.objectContaining({ path: 'src/foo.ts', line: 1 })],
      references: []
    });
    expect(candidateRequests).toEqual([]);
    expect(refreshes()).toBe(1);
    releaseRefresh();
  });

  it('rechecks nested .gitignore rules on persisted hits before the shared snapshot is available', async () => {
    const { service, root, candidateRequests, createService, releaseRefresh } = await fixture();
    await eventuallyReady(service, root);
    await writeFile(join(root, 'src/.gitignore'), '/foo.ts\n');
    candidateRequests.splice(0);
    const restarted = createService({ waitForRefresh: true });
    await expect(
      restarted.definition({ id: 'workspace-1', path: root } as never, {
        path: '.',
        symbol: 'foo',
        indexedReferences: true
      })
    ).resolves.toMatchObject({ state: 'STALE', targets: [], references: [] });
    expect(candidateRequests).toEqual([]);
    releaseRefresh();
  });

  it('returns verified stale candidates and refreshes in the background after a Node-originated invalidation', async () => {
    const { service, root, candidateRequests, refreshRequests, releaseRefresh } = await fixture({
      waitForRefresh: true
    });
    await eventuallyReady(service, root);
    candidateRequests.splice(0);
    refreshRequests.splice(0);
    service.invalidate('workspace-1');

    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({
      state: 'STALE',
      targets: [expect.objectContaining({ path: 'src/foo.ts', line: 1 })],
      references: []
    });
    expect(candidateRequests).toEqual([]);
    expect(refreshRequests).toEqual([true]);
    releaseRefresh();
    await expect(eventuallyReady(service, root)).resolves.toMatchObject({ state: 'READY' });
  });

  it.each(['in-place', 'replacement'])(
    'uses an incompatible persisted generation immediately then rebuilds it after an %s manifest change',
    async (change) => {
      const { service, root, candidateRequests, refreshRequests, releaseRefresh } = await fixture({
        waitForRefresh: true
      });
      await eventuallyReady(service, root);
      const [pathHash] = await readdir(resolve(root, '..', 'home', 'node_test'));
      const manifestPath = resolve(root, '..', 'home', 'node_test', pathHash!, 'manifest.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
      const updated = JSON.stringify({ ...manifest, schemaVersion: 0 });
      if (change === 'replacement') {
        await writeFile(`${manifestPath}.next`, updated);
        await rename(`${manifestPath}.next`, manifestPath);
      } else await writeFile(manifestPath, updated);
      candidateRequests.splice(0);
      refreshRequests.splice(0);

      await expect(
        service.definition({ id: 'workspace-1', path: root } as never, {
          path: 'src/current.ts',
          symbol: 'foo'
        })
      ).resolves.toMatchObject({
        state: 'STALE',
        targets: [expect.objectContaining({ path: 'src/foo.ts', line: 1 })],
        references: []
      });
      expect(candidateRequests).toEqual([]);
      expect(refreshRequests).toEqual([false]);
      releaseRefresh();
      await expect(eventuallyReady(service, root)).resolves.toMatchObject({ state: 'READY' });
    }
  );

  it('does not return a changed or deleted stale target from a persisted generation', async () => {
    const { service, root, createService, releaseRefresh } = await fixture();
    await eventuallyReady(service, root);
    await writeFile(resolve(root, 'src/foo.ts'), 'export function bar() { return 1; }\n');
    const restarted = createService({ waitForRefresh: true });

    await expect(
      restarted.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({ state: 'STALE', targets: [] });
    releaseRefresh();

    const deleted = createService({ waitForRefresh: true });
    await rm(resolve(root, 'src/foo.ts'));
    await expect(
      deleted.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/current.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({ state: 'STALE', targets: [] });
    releaseRefresh();
  });

  it('updates changed and removed paths without rerunning Ctags for unchanged files', async () => {
    const { service, root, entries } = await fixture();
    const stable = 'export function stable() { return 1; }\n';
    await writeFile(resolve(root, 'src/stable.ts'), stable);
    const stableMetadata = await stat(resolve(root, 'src/stable.ts'));
    entries.push({
      path: 'src/stable.ts',
      name: 'stable.ts',
      kind: 'FILE',
      size: stableMetadata.size,
      modifiedAt: stableMetadata.mtimeMs
    });

    await eventuallyReady(service, root);
    const updated = 'export function bar() { return 2; }\n';
    await writeFile(resolve(root, 'src/foo.ts'), updated);
    const updatedMetadata = await stat(resolve(root, 'src/foo.ts'));
    entries[0] = {
      ...entries[0]!,
      size: updatedMetadata.size,
      modifiedAt: updatedMetadata.mtimeMs
    };
    await expect(eventuallyReady(service, root, 'bar')).resolves.toMatchObject({
      state: 'READY',
      targets: [expect.objectContaining({ path: 'src/foo.ts', line: 1 })]
    });

    const log = resolve(dirname(root), 'fake-ctags-invocations.log');
    const expectOnlyChangedFileReindexed = async () => {
      const [initial, ...updates] = (await readFile(log, 'utf8')).trim().split('\n');
      expect(initial).toBe('src/foo.ts,src/stable.ts');
      expect(updates.length).toBeGreaterThan(0);
      expect(new Set(updates)).toEqual(new Set(['src/foo.ts']));
    };
    await expectOnlyChangedFileReindexed();

    await rm(resolve(root, 'src/foo.ts'));
    entries.splice(
      entries.findIndex((entry) => entry.path === 'src/foo.ts'),
      1
    );
    await expect(eventuallyReady(service, root, 'stable')).resolves.toMatchObject({
      state: 'READY',
      targets: [expect.objectContaining({ path: 'src/stable.ts', line: 1 })]
    });
    await expect(eventuallyReady(service, root, 'bar')).resolves.toMatchObject({
      state: 'READY',
      targets: []
    });
    await expectOnlyChangedFileReindexed();
  });

  it.each([
    { count: 21, mixedTags: false },
    { count: 100, mixedTags: false },
    { count: 101, mixedTags: false },
    { count: 100, mixedTags: true },
    { count: 101, mixedTags: true }
  ])(
    'applies the lookup cap to $count definitions (mixed tags: $mixedTags) without reporting text matches',
    async ({ count, mixedTags }) => {
      const symbol = mixedTags ? '$accent' : 'foo';
      const content = `export function ${symbol}() {}`;
      const definitions = Array.from(
        { length: mixedTags ? count : count - 1 },
        (_, index) => `src/definition-${index}.${mixedTags && index === 0 ? 'scss' : 'ts'}`
      );
      const usage = { path: 'src/use.ts', line: 1, column: 1, preview: `${symbol}();` };
      const { service, root, entries } = await fixture();
      for (const path of [...definitions, usage.path]) {
        const absolute = resolve(root, path);
        const line =
          path === usage.path
            ? usage.preview
            : path.endsWith('.scss')
              ? `${symbol}: red;`
              : content;
        await writeFile(absolute, `${line}\n`);
        const metadata = await stat(absolute);
        entries.push({
          path,
          name: path.slice('src/'.length),
          kind: 'FILE',
          size: metadata.size,
          modifiedAt: metadata.mtimeMs
        });
      }

      const result = await eventuallyReady(service, root, symbol, mixedTags ? '.' : undefined);
      expect(result.targets).toHaveLength(20);
      expect(result.truncated).toBe(true);
      expect(result.references).toEqual([]);
      expect(result.referenceTruncated).toBe(count > 100);
    }
  );

  it.each(['Button.jsx', 'Button/index.jsx'])(
    'resolves an extensionless JSX import to %s without scanning the workspace',
    async (file) => {
      const { service, root, candidateRequests } = await fixture();
      const path = 'src/App.jsx';
      const target = `src/${file}`;
      await mkdir(dirname(resolve(root, target)), { recursive: true });
      await writeFile(resolve(root, target), 'export default function Button() {}\n');
      const workspace = { id: 'workspace-1', path: root } as never;
      for (const value of [`./${file}`, './Button']) {
        await expect(
          service.definition(workspace, {
            path,
            reference: fileReference(value, `import Button from '${value}';`)
          })
        ).resolves.toMatchObject({
          state: 'READY',
          paths: [expect.objectContaining({ path: target, line: 1 })],
          truncated: false
        });
      }
      expect(candidateRequests).toEqual([]);
    }
  );

  it('resolves file specifiers through the current language handler without escaping the workspace', async () => {
    const { service, root, entries, candidateRequests } = await fixture();
    const sourceFiles = [
      ['src/model/workbench.ts', 'export const workbench = true;\n'],
      ['src/model/module.mts', 'export const module = true;\n'],
      ['src/model/common.cts', 'export const common = true;\n'],
      ['src/features/account/Profile.ts', 'export const profile = true;\n'],
      ['src/legacy/Profile.ts', 'export const legacyProfile = true;\n'],
      ['com/example/Service.java', 'package com.example;\nclass Service {}\n'],
      ['package/module.py', 'value = 1\n'],
      ['package/sub/sibling.py', 'value = 1\n'],
      ['package/sub/__init__.py', 'value = 1\n'],
      ['package/__init__.py', 'value = 1\n'],
      ['package/parent.py', 'value = 1\n'],
      ['packages/web-core/src/management.ts', 'export const management = true;\n'],
      ['src/hal/ZOSHalMisc.h', '#pragma once\n'],
      ['src/generated/config.inc', '#define ENABLED 1\n'],
      ['docs/guides/setup.md', '# Setup\n\n## Install Now\n\nUse the installer.\n'],
      ['docs/images/diagram.png', 'PNG fixture\n'],
      ['src/rust/child.rs', 'pub fn child() {}\n'],
      ['internal/feature/feature.go', 'package feature\n'],
      ['Company/Project/Models/Widget.cs', 'namespace Company.Project.Models;\nclass Widget {}\n'],
      ['styles/theme.css', '.theme { color: red; }\n'],
      ['styles/_palette.scss', '$accent: red;\n'],
      ['assets/logo.svg', '<svg />\n'],
      ['components/Child.vue', '<template />\n']
    ] as const;
    await Promise.all(
      sourceFiles.map(async ([path, content], index) => {
        await mkdir(dirname(resolve(root, path)), { recursive: true });
        await writeFile(resolve(root, path), content);
        entries.push({
          path,
          name: path.slice(path.lastIndexOf('/') + 1),
          kind: 'FILE',
          size: Buffer.byteLength(content),
          modifiedAt: index + 2
        });
      })
    );
    const workspace = { id: 'workspace-1', path: root } as never;

    await expect(
      service.definition(workspace, {
        path: 'src/view/current.ts',
        reference: fileReference('../model/workbench.js')
      })
    ).resolves.toMatchObject({
      state: 'READY',
      paths: [expect.objectContaining({ path: 'src/model/workbench.ts', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'src/view/current.ts',
        reference: fileReference('../model/module.mjs')
      })
    ).resolves.toMatchObject({
      state: 'READY',
      paths: [expect.objectContaining({ path: 'src/model/module.mts', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'src/view/current.ts',
        reference: {
          ...fileReference('../model/workbench.js'),
          sourceContext: { text: 'import "../model/workbench.js";', position: 100_000 }
        }
      })
    ).resolves.toMatchObject({
      // The submitted position must be the clicked reference itself. An
      // out-of-window position is not re-guessed by scanning for another
      // occurrence of the same text.
      paths: []
    });
    await expect(
      service.definition(workspace, {
        path: 'src/view/current.ts',
        reference: fileReference('../model/module.mjs')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'src/model/module.mts', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'src/view/current.ts',
        reference: fileReference('../model/common.cjs')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'src/model/common.cts', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'src/view/current.ts',
        reference: fileReference('@/features/account/Profile')
      })
    ).resolves.toMatchObject({
      paths: [
        expect.objectContaining({ path: 'src/features/account/Profile.ts', line: 1 }),
        expect.objectContaining({ path: 'src/legacy/Profile.ts', line: 1 })
      ]
    });
    await expect(
      service.definition(workspace, {
        path: 'com/example/Current.java',
        reference: fileReference('com.example.Service')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'com/example/Service.java', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'com/example/Current.java',
        reference: fileReference('com.example.Service.member')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'com/example/Service.java', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'package/current.py',
        reference: fileReference('package.module')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'package/module.py', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'package/sub/current.py',
        reference: fileReference('.sibling')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'package/sub/sibling.py', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'package/sub/current.py',
        reference: fileReference('.')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'package/sub/__init__.py', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'package/sub/current.py',
        reference: fileReference('..')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'package/__init__.py', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'package/sub/current.py',
        reference: fileReference('..parent')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'package/parent.py', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'src/view/current.ts',
        reference: fileReference('@myagentroam/web-core/management')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'packages/web-core/src/management.ts', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'src/main.cpp',
        reference: fileReference('hal/ZOSHalMisc.h')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'src/hal/ZOSHalMisc.h', line: 1 })]
    });
    const includeSource = '#include "generated/config.inc"';
    await expect(
      service.definition(workspace, {
        path: 'src/main.c',
        reference: fileReference('generated/config.inc', includeSource)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'src/generated/config.inc', line: 1 })]
    });

    const beforeAngleInclude = candidateRequests.length;
    await expect(
      service.definition(workspace, {
        path: 'src/main.c',
        reference: fileReference('generated/config.inc', '#include <generated/config.inc>')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'src/generated/config.inc', line: 1 })]
    });
    expect(candidateRequests).toHaveLength(beforeAngleInclude);
    const markdownInline = 'See [setup](../guides/setup.md#Install%20Now).';
    await expect(
      service.definition(workspace, {
        path: 'docs/notes/current.md',
        // The parser owns anchor extraction from the submitted window, so the
        // request only carries the click coordinates.
        reference: fileReference('../guides/setup.md', markdownInline)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'docs/guides/setup.md', line: 3 })]
    });
    const markdownImage = '![diagram](../images/diagram.png)';
    await expect(
      service.definition(workspace, {
        path: 'docs/notes/current.md',
        reference: fileReference('../images/diagram.png', markdownImage)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'docs/images/diagram.png', line: 1 })]
    });
    const markdownReference = '[Setup][guide]\n\n[guide]: ../guides/setup.md#install-now';
    await expect(
      service.definition(workspace, {
        path: 'docs/notes/current.md',
        reference: fileReference('../guides/setup.md', markdownReference, '[Setup]')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'docs/guides/setup.md', line: 3 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'src/rust/parent.rs',
        reference: fileReference('child')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'src/rust/child.rs', line: 1 })]
    });
    const goImport = 'import (\n  _ `example.test/project/internal/feature` // package\n)';
    await expect(
      service.definition(workspace, {
        path: 'cmd/main.go',
        reference: fileReference('example.test/project/internal/feature', goImport)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'internal/feature/feature.go', line: 1 })]
    });
    const csharpUsing = 'using Company.Project.Models;';
    await expect(
      service.definition(workspace, {
        path: 'src/Program.cs',
        reference: fileReference('Company.Project.Models', csharpUsing)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'Company/Project/Models/Widget.cs', line: 1 })]
    });
    const cssImport = '@import "./theme.css";';
    await expect(
      service.definition(workspace, {
        path: 'styles/main.css',
        reference: fileReference('./theme.css', cssImport)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'styles/theme.css', line: 1 })]
    });
    const scssUse = '@use "palette";';
    await expect(
      service.definition(workspace, {
        path: 'styles/main.scss',
        reference: fileReference('palette', scssUse)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'styles/_palette.scss', line: 1 })]
    });
    const aliasedScssUse = '@use "@/styles/palette";';
    await expect(
      service.definition(workspace, {
        path: 'styles/main.scss',
        reference: fileReference('@/styles/palette', aliasedScssUse)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'styles/_palette.scss', line: 1 })]
    });
    const vueAsset = '<template><img src="../assets/logo.svg"></template>';
    await expect(
      service.definition(workspace, {
        path: 'components/App.vue',
        reference: fileReference('../assets/logo.svg', vueAsset)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'assets/logo.svg', line: 1 })]
    });
    const vueScss = '<style lang="scss">@use "../styles/palette";</style>';
    await expect(
      service.definition(workspace, {
        path: 'components/App.vue',
        reference: fileReference('../styles/palette', vueScss)
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'styles/_palette.scss', line: 1 })]
    });
    const boundedVueScss =
      '.root { color: red; }\n@use "../styles/palette";\n.tail { color: blue; }';
    await expect(
      service.definition(workspace, {
        path: 'components/App.vue',
        reference: {
          ...fileReference('../styles/palette', boundedVueScss)
        }
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'styles/_palette.scss', line: 1 })]
    });
    await expect(
      service.definition(workspace, {
        path: 'src/rust/parent.rs',
        reference: fileReference('child.rs')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'src/rust/child.rs', line: 1 })]
    });
    // A broken or escaping direct specifier resolves without a shared scan.
    const beforeEscape = candidateRequests.length;
    await expect(
      service.definition(workspace, {
        path: 'src/view/current.ts',
        reference: fileReference('../../outside')
      })
    ).resolves.toMatchObject({ paths: [] });
    expect(candidateRequests).toHaveLength(beforeEscape);
    expect(candidateRequests.every((requested) => requested === false)).toBe(true);
  });

  it('keeps relative Python modules and static markup targets tied to their exact paths', async () => {
    const { service, root, entries, candidateRequests } = await fixture();
    const files = [
      'package/sub/current.py',
      'vendor/package/sub/missing.py',
      'package/sub.py',
      'pages/site.html',
      'pages/LICENSE',
      'pages/LICENSE.html',
      'components/App.vue'
    ];
    for (const path of files) {
      await mkdir(dirname(resolve(root, path)), { recursive: true });
      await writeFile(resolve(root, path), 'workspace file\n');
      const info = await stat(resolve(root, path));
      entries.push({
        path,
        name: path.split('/').at(-1)!,
        kind: 'FILE',
        size: info.size,
        modifiedAt: info.mtimeMs
      });
    }
    const workspace = { id: 'workspace-1', path: root } as never;
    for (const value of ['.missing', '.']) {
      await expect(
        service.definition(workspace, {
          path: 'package/sub/current.py',
          reference: fileReference(value, `from ${value} import name`)
        })
      ).resolves.toMatchObject({ paths: [], truncated: false });
    }
    await writeFile(resolve(root, 'package/sub/__init__.py'), '# package\n');
    await expect(
      service.definition(workspace, {
        path: 'package/sub/current.py',
        reference: fileReference('.', 'from . import name')
      })
    ).resolves.toMatchObject({
      paths: [expect.objectContaining({ path: 'package/sub/__init__.py' })],
      truncated: false
    });
    for (const path of ['pages/site.html', 'components/App.vue']) {
      const value = path.endsWith('.vue') ? '../pages/LICENSE' : 'LICENSE';
      await expect(
        service.definition(workspace, {
          path,
          reference: fileReference(value, `<a href="${value}">License</a>`)
        })
      ).resolves.toMatchObject({
        paths: [expect.objectContaining({ path: 'pages/LICENSE' })],
        truncated: false
      });
    }
    expect(candidateRequests).toEqual([]);
  });

  it('orders equal-score candidates by path so a reversed cold scan cannot change the page', async () => {
    const { service, root, entries } = await fixture();
    const source = '#pragma once\n';
    const shared = [
      ...Array.from(
        { length: 24 },
        (_, index) => `vendor/board-${String(index).padStart(2, '0')}\u200c/config.h`
      ),
      'vendor/board-19\u200d/config.h'
    ];
    for (const path of [...shared].reverse()) {
      await mkdir(dirname(resolve(root, path)), { recursive: true });
      await writeFile(resolve(root, path), source);
      entries.push({
        path,
        name: 'config.h',
        kind: 'FILE',
        size: Buffer.byteLength(source),
        modifiedAt: 1
      });
    }
    const workspace = { id: 'workspace-1', path: root } as never;
    const resolveInclude = () =>
      service.definition(workspace, {
        path: 'src/main.c',
        reference: fileReference('config.h', '#include "config.h"')
      });

    // Every candidate shares the same suffix score; only the explicit path
    // tie-break may decide which 20 survive the page.
    const forward = await resolveInclude();
    expect(forward).toMatchObject({ state: 'READY', truncated: true });
    expect(forward.paths.map((target) => target.path)).toEqual(shared.slice(0, 20));

    entries.reverse();
    await expect(resolveInclude()).resolves.toMatchObject({
      paths: forward.paths.map((target) => expect.objectContaining({ path: target.path }))
    });
  });

  it.each([20, 100])(
    'does not spend result slots on %i deleted ranked include candidates',
    async (count) => {
      const { service, root, entries } = await fixture();
      const paths = Array.from(
        { length: count + 1 },
        (_, index) => `vendor/board-${String(index).padStart(3, '0')}/config.h`
      );
      const existing = paths.at(-1)!;
      await mkdir(dirname(resolve(root, existing)), { recursive: true });
      await writeFile(resolve(root, existing), '#pragma once\n');
      entries.push(
        ...paths.map((path) => ({
          path,
          name: 'config.h',
          kind: 'FILE' as const,
          size: 13,
          modifiedAt: 1
        }))
      );
      const result = await service.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/main.c',
        reference: fileReference('config.h', '#include "config.h"')
      });
      if (count === 20) {
        expect(result.paths).toEqual([expect.objectContaining({ path: existing, line: 1 })]);
        expect(result.truncated).toBe(false);
      } else {
        expect(result.paths).toEqual([]);
        expect(result.truncated).toBe(true);
      }
    }
  );

  it('resolves a space-delimited Markdown destination and skips sample headings', async () => {
    const { service, root, candidateRequests } = await fixture();
    const path = 'docs/current.md';
    const target = 'docs/安装 指南.md';
    const text = '[Guide](<./安装 指南.md#setup>)';
    const position = text.indexOf('./');
    const parsed = fileSpecifierParser(path)?.find(text, position);
    expect(parsed?.outcome).toBe('reference');
    if (parsed?.outcome !== 'reference') throw Error('Missing Markdown reference');
    await mkdir(resolve(root, 'docs'));
    await writeFile(resolve(root, target), '```md\n## Setup\n```\n\n## Setup\n');

    await expect(
      service.definition({ id: 'workspace-1', path: root } as never, {
        path,
        reference: { ...parsed.reference, sourceContext: { text, position } }
      })
    ).resolves.toMatchObject({
      state: 'READY',
      paths: [{ path: target, line: 5 }]
    });
    expect(candidateRequests).toEqual([]);
  });

  it('rebuilds an incompatible persisted generation in the background after a restart', async () => {
    const {
      service,
      root,
      entries,
      candidateRequests,
      refreshRequests,
      createService,
      releaseRefresh
    } = await fixture();
    const content = 'export const workbench = true;\n';
    await mkdir(resolve(root, 'src/model'), { recursive: true });
    await writeFile(resolve(root, 'src/foo.ts'), content);
    const metadata = await stat(resolve(root, 'src/foo.ts'));
    entries.push({
      path: 'src/foo.ts',
      name: 'workbench.ts',
      kind: 'FILE',
      size: metadata.size,
      modifiedAt: metadata.mtimeMs
    });
    await eventuallyReady(service, root);
    const [pathHash] = await readdir(resolve(root, '..', 'home', 'node_test'));
    const manifestPath = resolve(root, '..', 'home', 'node_test', pathHash!, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    await writeFile(manifestPath, JSON.stringify({ ...manifest, optionsVersion: 0 }));
    candidateRequests.splice(0);
    refreshRequests.splice(0);
    const restarted = createService({ waitForRefresh: true });

    await expect(
      restarted.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/view/current.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({ state: 'STALE', targets: [] });
    expect(candidateRequests).toEqual([]);
    expect(refreshRequests).toEqual([false]);
    await writeFile(resolve(root, 'src/foo.ts'), 'export const changed = true;\n');
    await expect(
      restarted.definition({ id: 'workspace-1', path: root } as never, {
        path: 'src/view/current.ts',
        symbol: 'foo'
      })
    ).resolves.toMatchObject({ state: 'STALE', targets: [] });
    releaseRefresh();
    await expect(eventuallyReady(restarted, root)).resolves.toMatchObject({ state: 'READY' });
  });

  it('does not start a process when the fixed Ctags resource is unavailable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-code-navigation-unavailable-'));
    temporaryDirectories.push(directory);
    const files = {
      index: () => ({
        contentCandidates: async () => ({ entries: [], truncated: false })
      })
    } as unknown as WorkspaceFileService;
    const service = new WorkspaceCodeNavigationService({
      files,
      declarations: new CtagsDeclarationIndex({
        nodeId: () => 'node_test',
        ctagsExecutable: () => resolve(directory, 'missing-ctags'),
        indexHome: () => resolve(directory, 'home'),
        files: {
          contentCandidates: (workspace) => files.index(workspace).contentCandidates(),
          peekContentCandidates: (workspace) => files.index(workspace).peekContentCandidates(),
          refreshContentCandidates: () => Promise.resolve()
        }
      })
    });
    await expect(
      service.definition({ id: 'workspace-1', path: directory } as never, {
        path: 'main.ts',
        symbol: 'foo'
      })
    ).resolves.toEqual({
      state: 'UNAVAILABLE',
      targets: [],
      references: [],
      referenceTruncated: false,
      paths: [],
      truncated: false
    });
  });

  it.runIf(process.platform === 'linux' && process.arch === 'x64')(
    'indexes the declared language set with the bundled Linux Ctags resource',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'mar-code-navigation-real-'));
      temporaryDirectories.push(directory);
      const source = {
        'sample.ts': 'export function typeScriptDefinition() {}\ntypeScriptDefinition();\n',
        'sample.js': 'export function javaScriptDefinition() {}\n',
        'sample.py':
          'from collections import Counter\nCounter()\ndef pythonDefinition():\n    pass\n',
        'Sample.java': 'class Sample { void javaDefinition() {} }\n',
        'Sample.kt': 'class Sample { fun kotlinDefinition() {} }\n',
        'sample.go': 'package sample\nfunc goDefinition() {}\n',
        'sample.rs': 'fn rustDefinition() {}\n',
        'sample.c': 'void cDefinition(void) {}\n',
        'sample.cpp': 'void cppDefinition() {}\n',
        'Sample.cs': 'class Sample { void csharpDefinition() {} }\n',
        'style.scss': '$accent: red;\n.accent { color: $accent; }\n',
        'palette.js': 'export function $accent() {}\nexport var accent = $accent;\n',
        'page.html': '<main id="app">Hello</main>\n',
        // Browser symbol sources without a generated Ctags map, plus the
        // Markdown product exception, must stay out of the indexed inputs.
        'component.tsx': 'export const tsxDefinition = 1;\n',
        'docs/guide.md': '# Markdown heading\n'
      };
      await mkdir(resolve(directory, 'docs'), { recursive: true });
      await Promise.all(
        Object.entries(source).map(([path, content]) =>
          writeFile(resolve(directory, path), content)
        )
      );
      let loaded = false;
      const entries = await Promise.all(
        Object.keys(source).map(async (path) => {
          const metadata = await stat(resolve(directory, path));
          return {
            path,
            name: path.slice(path.lastIndexOf('/') + 1),
            kind: 'FILE' as const,
            size: metadata.size,
            modifiedAt: metadata.mtimeMs
          };
        })
      );
      const files = {
        index: () => ({
          contentCandidates: async () => {
            loaded = true;
            return { entries, truncated: false };
          },
          peekContentCandidates: () => (loaded ? { entries, truncated: false } : undefined),
          refreshContentCandidates: () => Promise.resolve()
        })
      } as unknown as WorkspaceFileService;
      const service = new WorkspaceCodeNavigationService({
        files,
        declarations: new CtagsDeclarationIndex({
          nodeId: () => 'node_test',
          indexHome: () => resolve(directory, 'home'),
          platform: 'linux',
          architecture: 'x64',
          files: {
            contentCandidates: (workspace) => files.index(workspace).contentCandidates(),
            peekContentCandidates: (workspace) => files.index(workspace).peekContentCandidates(),
            refreshContentCandidates: (workspace) =>
              files.index(workspace).refreshContentCandidates()
          }
        })
      });
      const workspace = { id: 'workspace-1', path: directory } as never;
      expect(
        (
          await service.definition(workspace, {
            path: 'sample.ts',
            symbol: 'typeScriptDefinition'
          })
        ).state
      ).toBe('BUILDING');
      for (const [symbol, path] of [
        ['typeScriptDefinition', 'sample.ts'],
        ['javaScriptDefinition', 'sample.js'],
        ['pythonDefinition', 'sample.py'],
        ['javaDefinition', 'Sample.java'],
        ['kotlinDefinition', 'Sample.kt'],
        ['goDefinition', 'sample.go'],
        ['rustDefinition', 'sample.rs'],
        ['cDefinition', 'sample.c'],
        ['cppDefinition', 'sample.cpp'],
        ['csharpDefinition', 'Sample.cs'],
        ['app', 'page.html']
      ] as const) {
        const definition = await eventuallyReady(service, directory, symbol);
        expect(definition.targets).toEqual(
          expect.arrayContaining([expect.objectContaining({ path, line: expect.any(Number) })])
        );
      }
      await expect(
        service.definition(workspace, { path: '.', symbol: 'Counter' })
      ).resolves.toMatchObject({
        state: 'READY',
        targets: [],
        references: [
          { path: 'sample.py', line: 1, column: 25, preview: 'from collections import Counter' }
        ],
        referenceTruncated: false
      });
      await expect(
        service.definition(workspace, { path: '.', symbol: 'Counter', includeReferences: false })
      ).resolves.toMatchObject({ state: 'READY', targets: [], references: [], truncated: false });
      await expect(
        service.definition(workspace, { path: '.', symbol: 'typeScriptDefinition' })
      ).resolves.toMatchObject({ state: 'READY', references: [], truncated: false });
      await expect(
        service.definition(workspace, { path: '.', symbol: 'DefinitelyAbsent' })
      ).resolves.toMatchObject({ state: 'READY', targets: [], references: [], truncated: false });
      // The editor sends the complete SCSS token; the bundled parser omits `$` in tags.
      await expect(
        service.definition(workspace, { path: 'style.scss', symbol: '$accent' })
      ).resolves.toMatchObject({
        state: 'READY',
        targets: [{ path: 'style.scss', line: 1, kind: 'variable' }]
      });
      const workspaceTargets = [
        { path: 'palette.js', line: 1, kind: 'function' },
        { path: 'style.scss', line: 1, kind: 'variable' }
      ];
      await expect(
        service.definition(workspace, { path: '.', symbol: '$accent', includeReferences: false })
      ).resolves.toMatchObject({ state: 'READY', targets: workspaceTargets, references: [] });
      await expect(
        service.definition(workspace, { path: '.', symbol: '$accent' })
      ).resolves.toMatchObject({
        state: 'READY',
        targets: workspaceTargets,
        references: [],
        referenceTruncated: false,
        truncated: false
      });
      await expect(
        service.definition(workspace, { path: 'style.scss', symbol: 'accent' })
      ).resolves.toMatchObject({
        state: 'READY',
        targets: [
          { path: 'style.scss', line: 2, kind: 'class' },
          { path: 'palette.js', line: 2, kind: 'variable' }
        ]
      });
      const [pathHash] = await readdir(resolve(directory, 'home', 'node_test'));
      const manifest = JSON.parse(
        await readFile(resolve(directory, 'home', 'node_test', pathHash!, 'manifest.json'), 'utf8')
      ) as { generation: string; sourceFiles: Readonly<Record<string, string>> };
      expect(Object.keys(manifest.sourceFiles).sort()).toEqual(
        expect.arrayContaining(['sample.ts', 'page.html'])
      );
      expect(Object.keys(manifest.sourceFiles)).not.toEqual(
        expect.arrayContaining(['component.tsx', 'docs/guide.md'])
      );
      await expect(
        readFile(
          resolve(
            directory,
            'home',
            'node_test',
            pathHash!,
            'generations',
            manifest.generation,
            'tags'
          ),
          'utf8'
        )
      ).resolves.not.toContain(directory);
    },
    30_000
  );
});

const fakeCtagsSource = (lineEnding = '\n') => `#!/usr/bin/env node
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
const args = process.argv.slice(2);
const list = args[args.indexOf('-L') + 1];
const output = args[args.indexOf('-f') + 1];
const newline = String.fromCharCode(10);
const tab = String.fromCharCode(9);
const files = (await readFile(list, 'utf8')).split(newline).filter(Boolean).sort();
await appendFile(resolve(dirname(process.argv[1]), 'fake-ctags-invocations.log'), files.join(',') + newline);
const tags = ['!_TAG_FILE_FORMAT' + tab + '2' + tab + '/extended format/'];
for (const file of files) {
  const content = await readFile(file, 'utf8');
  const tagPath = file.split('\\\\').join('/');
  for (const [index, line] of content.split(newline).entries()) {
    const variable = file.endsWith('.scss') ? /^\\$([\\w-]+):/.exec(line) : null;
    const match = /function +([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
    const undef = file.endsWith('.c') ? /^#undef ([A-Za-z_][A-Za-z0-9_]*)/.exec(line) : null;
    const doubleImport = file.endsWith('.py') ? /^from ([A-Za-z_]\\w*) import \\1$/.exec(line) : null;
    if (variable) tags.push(variable[1] + tab + tagPath + tab + (index + 1) + ';"' + tab + 'variable');
    else if (match) tags.push(match[1] + tab + tagPath + tab + (index + 1) + ';"' + tab + 'f');
    else if (undef) tags.push(undef[1] + tab + tagPath + tab + (index + 1) + ';"' + tab + 'macro' + tab + 'extras:fileScope,reference');
    else if (doubleImport) {
      const row = doubleImport[1] + tab + tagPath + tab + (index + 1) + ';"' + tab;
      tags.push(row + 'module' + tab + 'extras:reference', row + 'unknown' + tab + 'extras:reference');
    }
  }
}
const outputNewline = ${JSON.stringify(lineEnding)};
await writeFile(output, [tags[0], ...tags.slice(1).sort()].join(outputNewline) + outputNewline);
`;
