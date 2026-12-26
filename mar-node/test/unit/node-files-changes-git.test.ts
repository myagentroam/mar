import {
  execFile,
  connectorFor,
  operation,
  temporaryDirectory,
  git
} from './support/node-files-changes-fixture.js';
import { chmod, mkdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NodeDatabase } from '../../src/database.js';
import { WorkspaceContentSearchService } from '../../src/workspace/workspace-content-search-service.js';
import { WorkspaceFileService } from '../../src/workspace/workspace-file-service.js';
import { readGitSummary } from '../../src/workspace/git.js';
async function createGitCommandRecorder(
  options: { readonly rejectWorktreeListNull?: boolean } = {}
): Promise<{
  read(): Promise<readonly { optionalLocks: string; arguments: string }[]>;
  clear(): Promise<void>;
  restore(): void;
}> {
  const directory = await temporaryDirectory();
  const logPath = join(directory, 'commands.log');
  const executablePath = join(directory, process.platform === 'win32' ? 'git.cmd' : 'git');
  const lookup = await execFile(process.platform === 'win32' ? 'where.exe' : 'which', ['git']);
  const realGit = lookup.stdout
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0)
    ?.trim();
  if (realGit === undefined) throw new Error('GIT_NOT_FOUND');
  await writeFile(logPath, '');
  await writeFile(
    executablePath,
    process.platform === 'win32'
      ? [
          '@echo off',
          'if not "%MAR_GIT_RECORDING%"=="1" (',
          '  >>"%MAR_GIT_RECORD_LOG%" echo %GIT_OPTIONAL_LOCKS%\t%*',
          '  set MAR_GIT_RECORDING=1',
          ')',
          'if "%MAR_GIT_REJECT_WORKTREE_LIST_NULL%"=="1" if "%~1"=="worktree" if "%~2"=="list" if "%~3"=="--porcelain" if "%~4"=="-z" (',
          '  >&2 echo error: unsupported flag z',
          '  exit /b 129',
          ')',
          '"%MAR_REAL_GIT%" %*'
        ].join('\r\n')
      : [
          '#!/bin/sh',
          'if [ "${MAR_GIT_RECORDING:-}" != "1" ]; then',
          '  printf "%s\\t%s\\n" "${GIT_OPTIONAL_LOCKS:-}" "$*" >> "$MAR_GIT_RECORD_LOG"',
          '  export MAR_GIT_RECORDING=1',
          'fi',
          'if [ "${MAR_GIT_REJECT_WORKTREE_LIST_NULL:-}" = "1" ] && [ "$1" = "worktree" ] && [ "$2" = "list" ] && [ "$3" = "--porcelain" ] && [ "$4" = "-z" ]; then',
          '  printf "%s\\n" "error: unsupported flag z" >&2',
          '  exit 129',
          'fi',
          'exec "$MAR_REAL_GIT" "$@"'
        ].join('\n')
  );
  if (process.platform !== 'win32') await chmod(executablePath, 0o755);
  const previous = {
    PATH: process.env['PATH'],
    MAR_REAL_GIT: process.env['MAR_REAL_GIT'],
    MAR_GIT_RECORD_LOG: process.env['MAR_GIT_RECORD_LOG'],
    MAR_GIT_REJECT_WORKTREE_LIST_NULL: process.env['MAR_GIT_REJECT_WORKTREE_LIST_NULL']
  };
  process.env['PATH'] = [directory, previous.PATH].filter(Boolean).join(delimiter);
  process.env['MAR_REAL_GIT'] = realGit;
  process.env['MAR_GIT_RECORD_LOG'] = logPath;
  if (options.rejectWorktreeListNull === true)
    process.env['MAR_GIT_REJECT_WORKTREE_LIST_NULL'] = '1';
  else delete process.env['MAR_GIT_REJECT_WORKTREE_LIST_NULL'];
  const restoreValue = (name: keyof typeof previous): void => {
    const value = previous[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  return {
    async read() {
      return (await readFile(logPath, 'utf8'))
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => {
          const separator = line.indexOf('\t');
          return {
            optionalLocks: separator < 0 ? '' : line.slice(0, separator),
            arguments: separator < 0 ? line : line.slice(separator + 1)
          };
        });
    },
    async clear() {
      await writeFile(logPath, '');
    },
    restore() {
      restoreValue('PATH');
      restoreValue('MAR_REAL_GIT');
      restoreValue('MAR_GIT_RECORD_LOG');
    }
  };
}

describe('Node Files and Changes fixed operations', () => {
  it('caps one on-demand content search at 64 MiB before scanning candidate bodies', async () => {
    const root = await temporaryDirectory();
    const tools = await temporaryDirectory();
    const paths = Array.from({ length: 33 }, (_, index) => `large-${index}.txt`);
    await Promise.all(
      paths.map(async (path) => {
        await writeFile(join(root, path), '');
        await truncate(join(root, path), 2 * 1024 * 1024);
      })
    );
    const fakeRipgrep = join(tools, 'rg');
    await writeFile(fakeRipgrep, '#!/bin/sh\nexit 0\n');
    await chmod(fakeRipgrep, 0o755);
    const files = {
      index: () => ({
        contentCandidates: () =>
          Promise.resolve({ entries: paths.map((path) => ({ path })), truncated: false })
      })
    } as unknown as WorkspaceFileService;
    const service = new WorkspaceContentSearchService(files, 'linux', fakeRipgrep);

    await expect(
      service.search({ id: 'workspace-content-byte-limit', path: root } as never, {
        query: 'not-present'
      })
    ).resolves.toMatchObject({
      engine: 'RIPGREP',
      matches: [],
      truncated: true,
      skippedFiles: 0
    });
  });
  it('returns Git Workspace Current Changes with restricted per-file Diff and restore operations', async () => {
    const repository = await temporaryDirectory();
    await git(repository, ['init', '-b', 'main']);
    await git(repository, ['config', 'user.email', 'test@example.invalid']);
    await git(repository, ['config', 'user.name', 'Test']);
    await writeFile(join(repository, 'tracked.txt'), 'base');
    await writeFile(join(repository, 'image.png'), Buffer.from([0, 1, 2]));
    await git(repository, ['add', 'tracked.txt', 'image.png']);
    await git(repository, ['commit', '-m', 'base']);
    await writeFile(join(repository, 'tracked.txt'), 'changed');
    await writeFile(join(repository, 'image.png'), Buffer.from([0, 3, 4]));
    await writeFile(join(repository, 'staged.txt'), 'staged');
    await writeFile(join(repository, 'untracked.txt'), 'untracked');
    await git(repository, ['add', 'staged.txt']);

    const database = new NodeDatabase(':memory:', 'node-git-files');
    const workspace = database.saveWorkspace({
      path: repository,
      kind: 'GIT_WORKSPACE',
      gitSummary: null
    });
    const connector = connectorFor(database);

    await expect(
      operation(connector, 'workspace.changes.current', { workspaceId: workspace.id })
    ).resolves.toMatchObject({
      branch: 'main',
      changes: expect.arrayContaining([
        expect.objectContaining({ path: 'tracked.txt', state: 'UNSTAGED' }),
        expect.objectContaining({ path: 'staged.txt', state: 'STAGED' }),
        expect.objectContaining({
          path: 'untracked.txt',
          state: 'UNTRACKED',
          diffAvailable: true
        })
      ])
    });
    const trackedDiff = await operation(connector, 'workspace.change.diff', {
      workspaceId: workspace.id,
      path: 'tracked.txt'
    });
    expect(trackedDiff).toMatchObject({
      diff: {
        text: expect.stringContaining('-base'),
        afterText: 'changed'
      }
    });
    expect((trackedDiff as { readonly diff: object }).diff).not.toHaveProperty('beforeText');
    await expect(
      operation(connector, 'workspace.change.diff', {
        workspaceId: workspace.id,
        path: 'image.png'
      })
    ).resolves.toMatchObject({
      diff: {
        binary: true
      }
    });
    await expect(
      operation(connector, 'workspace.change.diff', {
        workspaceId: workspace.id,
        path: 'staged.txt'
      })
    ).resolves.toMatchObject({ diff: { binary: false, afterText: 'staged' } });
    await expect(
      operation(connector, 'workspace.change.diff', {
        workspaceId: workspace.id,
        path: 'untracked.txt'
      })
    ).resolves.toMatchObject({
      diff: { binary: false, text: expect.stringContaining('+untracked'), afterText: 'untracked' }
    });
    const runtime = (
      connector as unknown as {
        readonly runtime: { hasActiveWorkspaceLease(workspaceId: string): boolean };
      }
    ).runtime;
    vi.spyOn(runtime, 'hasActiveWorkspaceLease').mockReturnValue(true);
    await expect(
      operation(connector, 'workspace.change.restore', {
        workspaceId: workspace.id,
        path: 'tracked.txt',
        state: 'UNSTAGED'
      })
    ).resolves.toEqual({ restored: true });
    await expect(readFile(join(repository, 'tracked.txt'), 'utf8')).resolves.toBe('base');
    await writeFile(join(repository, 'tracked.txt'), 'staged edit');
    await git(repository, ['add', 'tracked.txt']);
    await writeFile(join(repository, 'tracked.txt'), 'additional unstaged edit');
    await expect(
      operation(connector, 'workspace.change.restore', {
        workspaceId: workspace.id,
        path: 'tracked.txt',
        state: 'STAGED'
      })
    ).resolves.toEqual({ restored: true });
    await expect(readFile(join(repository, 'tracked.txt'), 'utf8')).resolves.toBe('base');
    expect(await git(repository, ['show', ':tracked.txt'])).toBe('base');
    await expect(
      operation(connector, 'workspace.files.search', {
        workspaceId: workspace.id,
        query: 'untracked.txt'
      })
    ).resolves.toMatchObject({
      files: { entries: [expect.objectContaining({ path: 'untracked.txt' })] }
    });
    await expect(
      operation(connector, 'workspace.change.restore', {
        workspaceId: workspace.id,
        path: '../outside.txt',
        state: 'UNSTAGED'
      })
    ).rejects.toThrow('FILE_PATH_ESCAPE');
    await expect(
      operation(connector, 'workspace.change.restore', {
        workspaceId: workspace.id,
        path: 'untracked.txt',
        state: 'UNTRACKED'
      })
    ).resolves.toEqual({ restored: true });
    await expect(readFile(join(repository, 'untracked.txt'), 'utf8')).rejects.toThrow();
    await expect(
      operation(connector, 'workspace.files.search', {
        workspaceId: workspace.id,
        query: 'untracked.txt'
      })
    ).resolves.toMatchObject({ files: { entries: [] } });
    await writeFile(join(repository, '.gitignore'), 'ignored.txt\n');
    await writeFile(join(repository, 'ignored.txt'), 'keep');
    await expect(
      operation(connector, 'workspace.change.restore', {
        workspaceId: workspace.id,
        path: 'ignored.txt',
        state: 'UNTRACKED'
      })
    ).rejects.toThrow('GIT_CHANGE_RESTORE_UNAVAILABLE');
    await expect(readFile(join(repository, 'ignored.txt'), 'utf8')).resolves.toBe('keep');
    database.close();
  }, 30_000);
  it('flattens all worktree file changes and supports Diff, preview, and restore after revalidating the target', async () => {
    const repository = await temporaryDirectory();
    const worktreeParent = await temporaryDirectory();
    const cleanWorktree = join(worktreeParent, 'clean-agent');
    const dirtyWorktree = join(worktreeParent, 'dirty-agent');
    const detachedWorktree = join(worktreeParent, 'detached-agent');
    const prunableWorktree = join(worktreeParent, 'prunable-agent');
    await git(repository, ['init', '-b', 'main']);
    await git(repository, ['config', 'user.email', 'test@example.invalid']);
    await git(repository, ['config', 'user.name', 'Test']);
    await writeFile(join(repository, 'tracked.txt'), 'base\n');
    await git(repository, ['add', 'tracked.txt']);
    await git(repository, ['commit', '-m', 'base']);
    await git(repository, ['worktree', 'add', '-b', 'agent/clean', cleanWorktree]);
    await git(repository, ['worktree', 'add', '-b', 'agent/dirty', dirtyWorktree]);
    await git(repository, ['worktree', 'add', '--detach', detachedWorktree, 'HEAD']);
    await git(repository, ['worktree', 'add', '-b', 'agent/prunable', prunableWorktree]);
    await writeFile(join(dirtyWorktree, 'tracked.txt'), 'changed in linked worktree\n');
    await writeFile(join(dirtyWorktree, 'uncommitted.txt'), 'pending\n');
    await git(repository, ['worktree', 'lock', '--reason', 'active-agent', dirtyWorktree]);
    await rm(prunableWorktree, { recursive: true, force: true });

    const database = new NodeDatabase(':memory:', 'node-worktree-summary');
    const workspace = database.saveWorkspace({
      path: repository,
      kind: 'GIT_WORKSPACE',
      gitSummary: null
    });
    const connector = connectorFor(database);
    const recorder = await createGitCommandRecorder();
    try {
      const current = (await operation(connector, 'workspace.changes.current', {
        workspaceId: workspace.id
      })) as {
        readonly repositories: readonly {
          readonly repositoryPath: string;
          readonly repositoryName: string;
          readonly source?: 'ROOT' | 'SUBMODULE' | 'WORKTREE';
          readonly worktreePath?: string;
          readonly physicalPath?: string;
          readonly current?: boolean;
          readonly status?: 'CLEAN' | 'DIRTY' | 'UNAVAILABLE';
          readonly locked?: boolean;
          readonly prunable?: boolean;
          readonly changes: readonly { readonly path: string; readonly state: string }[];
        }[];
        readonly worktrees: readonly {
          readonly directoryName: string;
          readonly branch: string | null;
          readonly head: string;
          readonly current: boolean;
          readonly status: 'CLEAN' | 'DIRTY' | 'UNAVAILABLE';
          readonly locked: boolean;
          readonly prunable: boolean;
        }[];
        readonly worktreesTruncated: boolean;
      };

      expect(current.worktreesTruncated).toBe(false);
      expect(current.repositories).toHaveLength(5);
      expect(current.repositories).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            repositoryPath: '',
            repositoryName: repository.split(/[/\\]/).at(-1),
            source: 'ROOT',
            physicalPath: repository,
            current: true,
            status: 'CLEAN',
            changes: []
          }),
          expect.objectContaining({
            repositoryPath: '',
            repositoryName: 'clean-agent',
            source: 'WORKTREE',
            worktreePath: cleanWorktree,
            physicalPath: cleanWorktree,
            current: false,
            status: 'CLEAN',
            changes: []
          }),
          expect.objectContaining({
            repositoryPath: '',
            repositoryName: 'dirty-agent',
            source: 'WORKTREE',
            worktreePath: dirtyWorktree,
            physicalPath: dirtyWorktree,
            current: false,
            status: 'DIRTY',
            locked: true,
            changes: expect.arrayContaining([
              expect.objectContaining({ path: 'tracked.txt', state: 'UNSTAGED' }),
              expect.objectContaining({ path: 'uncommitted.txt', state: 'UNTRACKED' })
            ])
          }),
          expect.objectContaining({
            repositoryPath: '',
            repositoryName: 'detached-agent',
            source: 'WORKTREE',
            worktreePath: detachedWorktree,
            physicalPath: detachedWorktree,
            current: false,
            status: 'CLEAN'
          }),
          expect.objectContaining({
            repositoryPath: '',
            repositoryName: 'prunable-agent',
            source: 'WORKTREE',
            worktreePath: prunableWorktree,
            physicalPath: prunableWorktree,
            current: false,
            status: 'UNAVAILABLE',
            prunable: true,
            changes: []
          })
        ])
      );
      expect(current.worktrees).toHaveLength(5);
      expect(current.worktrees).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            directoryName: repository.split(/[/\\]/).at(-1),
            branch: 'main',
            current: true,
            status: 'CLEAN',
            locked: false,
            prunable: false
          }),
          expect.objectContaining({
            directoryName: 'clean-agent',
            branch: 'agent/clean',
            current: false,
            status: 'CLEAN'
          }),
          expect.objectContaining({
            directoryName: 'dirty-agent',
            branch: 'agent/dirty',
            current: false,
            status: 'DIRTY',
            locked: true
          }),
          expect.objectContaining({
            directoryName: 'detached-agent',
            branch: null,
            head: expect.stringMatching(/^[0-9a-f]{40,64}$/),
            current: false,
            status: 'CLEAN'
          }),
          expect.objectContaining({
            directoryName: 'prunable-agent',
            branch: 'agent/prunable',
            current: false,
            status: 'UNAVAILABLE',
            prunable: true
          })
        ])
      );
      expect(JSON.stringify(current)).toContain(cleanWorktree);
      expect(JSON.stringify(current)).toContain(dirtyWorktree);
      expect(JSON.stringify(current)).toContain(prunableWorktree);

      const commands = await recorder.read();
      expect(
        commands.filter((command) => command.arguments === 'worktree list --porcelain -z')
      ).toHaveLength(1);
      expect(
        commands.filter(
          (command) =>
            command.arguments ===
            'status --porcelain=v1 -z --branch --ahead-behind --renames --untracked-files=all'
        )
      ).toHaveLength(4);
      expect(commands.every((command) => command.optionalLocks === '0')).toBe(true);

      await recorder.clear();
      await expect(
        operation(connector, 'workspace.change.diff', {
          workspaceId: workspace.id,
          worktreePath: dirtyWorktree,
          path: 'tracked.txt'
        })
      ).resolves.toMatchObject({
        diff: {
          afterText: 'changed in linked worktree\n',
          text: expect.stringContaining('+changed in linked worktree')
        }
      });
      await expect(
        operation(connector, 'workspace.file.read', {
          workspaceId: workspace.id,
          worktreePath: dirtyWorktree,
          path: 'uncommitted.txt',
          offset: 0,
          limit: 512
        })
      ).resolves.toMatchObject({
        file: { path: 'uncommitted.txt', encoding: 'utf-8', content: 'pending\n' }
      });
      await expect(
        operation(connector, 'workspace.file.content.read', {
          workspaceId: workspace.id,
          worktreePath: dirtyWorktree,
          path: 'uncommitted.txt',
          offset: 0,
          limit: 512
        })
      ).resolves.toMatchObject({
        file: {
          path: 'uncommitted.txt',
          bytes: Buffer.from('pending\n')
        }
      });
      await expect(
        operation(connector, 'workspace.file.read', {
          workspaceId: workspace.id,
          worktreePath: dirtyWorktree,
          path: join(dirtyWorktree, 'tracked.txt')
        })
      ).rejects.toThrow('FILE_PATH_ESCAPE');
      await expect(
        operation(connector, 'workspace.change.restore', {
          workspaceId: workspace.id,
          worktreePath: dirtyWorktree,
          path: 'tracked.txt',
          state: 'UNSTAGED'
        })
      ).resolves.toEqual({ restored: true });
      await expect(readFile(join(dirtyWorktree, 'tracked.txt'), 'utf8')).resolves.toBe('base\n');
      await expect(
        operation(connector, 'workspace.change.restore', {
          workspaceId: workspace.id,
          worktreePath: dirtyWorktree,
          path: 'uncommitted.txt',
          state: 'UNTRACKED'
        })
      ).resolves.toEqual({ restored: true });
      await expect(readFile(join(dirtyWorktree, 'uncommitted.txt'), 'utf8')).rejects.toThrow();

      const unregisteredWorktree = join(worktreeParent, 'not-registered');
      await expect(
        operation(connector, 'workspace.change.diff', {
          workspaceId: workspace.id,
          worktreePath: unregisteredWorktree,
          path: 'tracked.txt'
        })
      ).rejects.toThrow('GIT_REPOSITORY_INVALID');
      await expect(
        operation(connector, 'workspace.file.read', {
          workspaceId: workspace.id,
          worktreePath: unregisteredWorktree,
          path: 'tracked.txt'
        })
      ).rejects.toThrow('GIT_REPOSITORY_INVALID');
      const operationCommands = await recorder.read();
      // Absolute file paths fail before Git lookup; the seven relative targets still revalidate membership.
      expect(
        operationCommands.filter((command) => command.arguments === 'worktree list --porcelain -z')
          .length
      ).toBeGreaterThanOrEqual(7);
    } finally {
      recorder.restore();
      database.close();
    }
  }, 30_000);
  it('falls back to newline worktree porcelain when an old Git rejects -z with a language-independent usage error', async () => {
    const repository = await temporaryDirectory();
    const worktreeParent = await temporaryDirectory();
    const linkedWorktree = join(worktreeParent, 'linked-agent');
    await git(repository, ['init', '-b', 'main']);
    await git(repository, ['config', 'user.email', 'test@example.invalid']);
    await git(repository, ['config', 'user.name', 'Test']);
    await writeFile(join(repository, 'tracked.txt'), 'base\n');
    await git(repository, ['add', 'tracked.txt']);
    await git(repository, ['commit', '-m', 'base']);
    await git(repository, ['worktree', 'add', '-b', 'agent/linked', linkedWorktree]);
    await writeFile(join(linkedWorktree, 'tracked.txt'), 'changed in linked worktree\n');

    const database = new NodeDatabase(':memory:', 'node-worktree-legacy-porcelain');
    const workspace = database.saveWorkspace({
      path: repository,
      kind: 'GIT_WORKSPACE',
      gitSummary: null
    });
    const connector = connectorFor(database);
    const recorder = await createGitCommandRecorder({ rejectWorktreeListNull: true });
    try {
      await expect(
        operation(connector, 'workspace.changes.current', { workspaceId: workspace.id })
      ).resolves.toMatchObject({
        repositories: expect.arrayContaining([
          expect.objectContaining({ source: 'ROOT', physicalPath: repository }),
          expect.objectContaining({
            source: 'WORKTREE',
            physicalPath: linkedWorktree,
            status: 'DIRTY',
            changes: [expect.objectContaining({ path: 'tracked.txt', state: 'UNSTAGED' })]
          })
        ])
      });
      const commands = await recorder.read();
      expect(
        commands.filter((command) => command.arguments === 'worktree list --porcelain -z')
      ).toHaveLength(1);
      expect(
        commands.filter((command) => command.arguments === 'worktree list --porcelain')
      ).toHaveLength(1);
    } finally {
      recorder.restore();
      database.close();
    }
  });
  it('restores only the confirmed paths to HEAD and verifies both Git layers', async () => {
    const repository = await temporaryDirectory();
    await git(repository, ['init', '-b', 'main']);
    await mkdir(join(repository, 'docs'));
    const first = 'docs/ [draft] file.md';
    const deleted = 'docs/deleted.md';
    const other = 'docs/other.md';
    const added = 'docs/staged-new.md';
    const intentToAdd = 'docs/intent-to-add.md';
    const untracked = 'docs/untracked.md';
    await Promise.all(
      [first, deleted, other].map((path) => writeFile(join(repository, path), 'head'))
    );
    await git(repository, ['add', 'docs']);
    const database = new NodeDatabase(':memory:', 'node-git-head-restore');
    try {
      const workspace = database.saveWorkspace({
        path: repository,
        kind: 'GIT_WORKSPACE',
        gitSummary: null
      });
      const connector = connectorFor(database);
      const restore = (paths: readonly string[], removeAdded: readonly string[] = []) =>
        operation(connector, 'workspace.change.restore', {
          workspaceId: workspace.id,
          restoreToHead: { paths, removeAdded }
        });
      await expect(restore([first], [first])).rejects.toThrow('GIT_CHANGE_RESTORE_UNAVAILABLE');
      await git(repository, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'base'
      ]);
      await writeFile(join(repository, first), 'index');
      await writeFile(join(repository, added), 'added');
      await git(repository, ['add', '--', first, added]);
      await writeFile(join(repository, intentToAdd), 'intent to add');
      await git(repository, ['add', '-N', '--', intentToAdd]);
      // HEAD and the working file are equal even though the index still differs.
      await writeFile(join(repository, first), 'head');
      await expect(
        operation(connector, 'workspace.change.diff', { workspaceId: workspace.id, path: first })
      ).resolves.toMatchObject({ diff: { text: '', stagedOutsideDiff: true } });
      await writeFile(join(repository, first), 'working');
      await writeFile(join(repository, other), 'not selected');
      await writeFile(join(repository, untracked), 'keep');
      await rm(join(repository, deleted));
      await expect(
        operation(connector, 'workspace.changes.current', { workspaceId: workspace.id })
      ).resolves.toMatchObject({ restoreToHead: true });
      for (const stale of [
        untracked,
        'docs',
        '../outside',
        'docs/missing.md',
        added,
        intentToAdd
      ]) {
        await expect(restore([first, stale])).rejects.toThrow('GIT_CHANGE_RESTORE_UNAVAILABLE');
        await expect(readFile(join(repository, first), 'utf8')).resolves.toBe('working');
      }
      await mkdir(join(repository, deleted));
      const obstructing = join(repository, deleted, 'keep.txt');
      await writeFile(obstructing, 'untracked inside obstruction');
      await expect(restore([first, deleted])).rejects.toThrow('GIT_CHANGE_RESTORE_UNAVAILABLE');
      await expect(readFile(obstructing, 'utf8')).resolves.toBe('untracked inside obstruction');
      await rm(join(repository, deleted), { recursive: true });
      await git(repository, ['add', '-u', '--', deleted]);
      await writeFile(join(repository, deleted), 'recreated untracked file');
      await expect(restore([first, deleted])).rejects.toThrow('GIT_CHANGE_RESTORE_UNAVAILABLE');
      await expect(readFile(join(repository, deleted), 'utf8')).resolves.toBe(
        'recreated untracked file'
      );
      await git(repository, ['add', '-N', '--', deleted]);
      expect(await git(repository, ['status', '--short', '--', deleted])).toContain('DA ');
      await expect(restore([deleted], [deleted])).rejects.toThrow('GIT_CHANGE_RESTORE_UNAVAILABLE');
      const head = await git(repository, ['rev-parse', 'HEAD']);
      await expect(
        restore([first, deleted, added, intentToAdd], [added, intentToAdd])
      ).resolves.toEqual({
        restored: true
      });
      expect(await git(repository, ['rev-parse', 'HEAD'])).toBe(head);
      expect(await git(repository, ['diff', '--cached', '--name-only'])).toBe('');
      await expect(readFile(join(repository, first), 'utf8')).resolves.toBe('head');
      await expect(readFile(join(repository, deleted), 'utf8')).resolves.toBe('head');
      await expect(readFile(join(repository, added), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT'
      });
      await expect(readFile(join(repository, intentToAdd), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT'
      });
      await expect(readFile(join(repository, other), 'utf8')).resolves.toBe('not selected');
      await expect(readFile(join(repository, untracked), 'utf8')).resolves.toBe('keep');
      await git(repository, ['mv', deleted, 'docs/renamed.md']);
      for (const paths of [[deleted], ['docs/renamed.md'], [deleted, 'docs/renamed.md']])
        await expect(restore(paths)).rejects.toThrow('GIT_CHANGE_RESTORE_UNAVAILABLE');
      expect(await git(repository, ['diff', '--cached', '--name-status', '-M'])).toContain('R100');
    } finally {
      database.close();
    }
  });
  it('deletes only explicitly selected untracked files after preflighting the entire batch', async () => {
    const repository = await temporaryDirectory();
    await git(repository, ['init', '-b', 'main']);
    await mkdir(join(repository, 'docs'));
    await mkdir(join(repository, 'docs/nested'));
    await git(join(repository, 'docs/nested'), ['init']);
    await writeFile(join(repository, '.gitignore'), 'ignored.md\n');
    await git(repository, ['add', '.gitignore']);
    for (const path of ['keep.md', 'first.md', '[draft].md', 'ignored.md', 'nested/local.md']) {
      await writeFile(join(repository, 'docs', path), path);
    }
    if (process.platform !== 'win32') await symlink('keep.md', join(repository, 'docs/link.md'));
    const database = new NodeDatabase(':memory:', 'node-git-delete-untracked');
    try {
      const workspace = database.saveWorkspace({
        path: repository,
        kind: 'GIT_WORKSPACE',
        gitSummary: null
      });
      const connector = connectorFor(database);
      const remove = (paths: string[]) =>
        operation(connector, 'workspace.change.restore', {
          workspaceId: workspace.id,
          deleteUntracked: { paths }
        });
      await expect(
        operation(connector, 'workspace.changes.current', { workspaceId: workspace.id })
      ).resolves.toMatchObject({
        deleteUntrackedBatch: true,
        changes: expect.arrayContaining([
          expect.objectContaining({ path: 'docs/first.md', state: 'UNTRACKED' }),
          ...(process.platform === 'win32'
            ? []
            : [
                expect.objectContaining({
                  path: 'docs/link.md',
                  state: 'UNTRACKED',
                  deleteUntrackedUnavailable: true
                })
              ])
        ])
      });
      await git(repository, ['add', 'docs/keep.md']);
      await git(repository, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'base'
      ]);
      await git(repository, ['rm', '--cached', 'docs/keep.md']);
      await git(repository, ['add', '--', 'docs/[draft].md']);
      for (const blocked of [
        'docs/[draft].md',
        'docs/keep.md',
        'docs/ignored.md',
        'docs/nested',
        'docs/nested/local.md',
        'docs/missing.md',
        ...(process.platform === 'win32' ? [] : ['docs/link.md'])
      ]) {
        await expect(remove(['docs/first.md', blocked])).rejects.toThrow(
          'GIT_CHANGE_RESTORE_UNAVAILABLE'
        );
        await expect(readFile(join(repository, 'docs/first.md'), 'utf8')).resolves.toBe('first.md');
      }
      await git(repository, ['rm', '--cached', '--', 'docs/[draft].md']);
      await expect(remove(['docs/first.md', 'docs/[draft].md'])).resolves.toEqual({
        restored: true
      });
      for (const path of ['first.md', '[draft].md']) {
        await expect(readFile(join(repository, 'docs', path), 'utf8')).rejects.toMatchObject({
          code: 'ENOENT'
        });
      }
      for (const path of ['keep.md', 'ignored.md', 'nested/local.md']) {
        await expect(readFile(join(repository, 'docs', path), 'utf8')).resolves.toBe(path);
      }
      if (process.platform !== 'win32')
        await expect(readFile(join(repository, 'docs/link.md'), 'utf8')).resolves.toBe('keep.md');
    } finally {
      database.close();
    }
  }, 15000);
  it('keeps Git Changes readable when a file replaces a directory containing tracked files', async () => {
    const repository = await temporaryDirectory();
    await git(repository, ['init', '-b', 'main']);
    await mkdir(join(repository, 'docs'));
    await writeFile(join(repository, 'docs/note.md'), 'head');
    await git(repository, ['add', 'docs']);
    await git(repository, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-m',
      'base'
    ]);
    await rm(join(repository, 'docs'), { recursive: true });
    await writeFile(join(repository, 'docs'), 'untracked replacement');
    const database = new NodeDatabase(':memory:', 'node-git-ancestor-file');
    try {
      const workspace = database.saveWorkspace({
        path: repository,
        kind: 'GIT_WORKSPACE',
        gitSummary: null
      });
      const connector = connectorFor(database);
      await expect(
        operation(connector, 'workspace.changes.current', { workspaceId: workspace.id })
      ).resolves.toMatchObject({
        changes: expect.arrayContaining([
          expect.objectContaining({ path: 'docs', state: 'UNTRACKED' }),
          expect.objectContaining({ path: 'docs/note.md', change: 'DELETED' })
        ])
      });
      await expect(
        operation(connector, 'workspace.change.diff', {
          workspaceId: workspace.id,
          path: 'docs/note.md'
        })
      ).resolves.toMatchObject({ diff: { text: expect.stringContaining('deleted file mode') } });
      await expect(
        operation(connector, 'workspace.change.restore', {
          workspaceId: workspace.id,
          restoreToHead: { paths: ['docs/note.md'], removeAdded: [] }
        })
      ).rejects.toThrow('GIT_CHANGE_RESTORE_UNAVAILABLE');
      await expect(readFile(join(repository, 'docs'), 'utf8')).resolves.toBe(
        'untracked replacement'
      );
    } finally {
      database.close();
    }
  });
  it('does not report a successful HEAD restore if Git leaves a selected file modified', async () => {
    const repository = await temporaryDirectory();
    await git(repository, ['init', '-b', 'main']);
    const path = 'changed.txt';
    await writeFile(join(repository, path), 'head');
    await git(repository, ['add', '--', path]);
    await git(repository, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-m',
      'base'
    ]);
    await writeFile(join(repository, path), 'before restore');
    const hooks = await temporaryDirectory();
    await git(repository, ['config', 'core.hooksPath', hooks]);
    const hook = join(hooks, 'post-index-change');
    await writeFile(hook, `#!/bin/sh\nprintf 'hook changed the file' > ${path}\n`);
    await chmod(hook, 0o755);
    const database = new NodeDatabase(':memory:', 'node-git-head-restore-verification');
    try {
      const workspace = database.saveWorkspace({
        path: repository,
        kind: 'GIT_WORKSPACE',
        gitSummary: null
      });
      await expect(
        operation(connectorFor(database), 'workspace.change.restore', {
          workspaceId: workspace.id,
          restoreToHead: { paths: [path], removeAdded: [] }
        })
      ).rejects.toThrow('GIT_CHANGE_RESTORE_UNVERIFIED');
      await expect(readFile(join(repository, path), 'utf8')).resolves.toBe('hook changed the file');
    } finally {
      database.close();
    }
  });
  it('discovers recursive submodules once and does not repeat status for child-repository Changes and History', async () => {
    const commit = (cwd: string, ...args: string[]) =>
      git(cwd, [
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'user.name=Test',
        'commit',
        ...args
      ]);
    const repository = await temporaryDirectory();
    const submoduleSource = await temporaryDirectory();
    const nestedSubmoduleSource = await temporaryDirectory();
    await git(nestedSubmoduleSource, ['init', '-b', 'main']);
    await writeFile(join(nestedSubmoduleSource, 'nested.txt'), 'nested-base');
    await git(nestedSubmoduleSource, ['add', 'nested.txt']);
    await commit(nestedSubmoduleSource, '-m', 'nested base');

    await git(submoduleSource, ['init', '-b', 'main']);
    await writeFile(join(submoduleSource, 'child.txt'), 'child-base');
    await git(submoduleSource, ['add', 'child.txt']);
    await commit(submoduleSource, '-m', 'child base');
    await git(submoduleSource, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      nestedSubmoduleSource,
      'deps/nested'
    ]);
    await commit(submoduleSource, '-am', 'add nested');

    await git(repository, ['init', '-b', 'main']);
    await writeFile(join(repository, 'root.txt'), 'root-base');
    await git(repository, ['add', 'root.txt']);
    await commit(repository, '-m', 'root base');
    await git(repository, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      submoduleSource,
      'modules/child'
    ]);
    await commit(repository, '-am', 'add child');
    await git(repository, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
      '--recursive'
    ]);

    await writeFile(join(repository, 'root.txt'), 'root-changed');
    await writeFile(join(repository, 'modules', 'child', 'child.txt'), 'child-changed');
    await writeFile(join(repository, 'modules', 'child', 'untracked.txt'), 'untracked');
    await writeFile(
      join(repository, 'modules', 'child', 'deps', 'nested', 'nested.txt'),
      'nested-changed'
    );

    const database = new NodeDatabase(':memory:', 'node-multi-repo-changes');
    const workspace = database.saveWorkspace({
      path: repository,
      kind: 'GIT_WORKSPACE',
      gitSummary: null
    });
    const connector = connectorFor(database);
    const recorder = await createGitCommandRecorder();
    let current: {
      readonly repositories: readonly {
        readonly repositoryPath: string;
        readonly repositoryName: string;
        readonly changes: readonly { readonly path: string }[];
      }[];
    };
    try {
      current = (await operation(connector, 'workspace.changes.current', {
        workspaceId: workspace.id
      })) as typeof current;
      const changeCommands = await recorder.read();
      expect(
        changeCommands.filter((command) => command.arguments === 'ls-files --stage -z')
      ).toHaveLength(3);
      expect(
        changeCommands.filter(
          (command) =>
            command.arguments ===
            'status --porcelain=v1 -z --branch --ahead-behind --renames --untracked-files=all'
        )
      ).toHaveLength(3);
      expect(changeCommands.every((command) => command.optionalLocks === '0')).toBe(true);
      expect(
        changeCommands.some((command) => command.arguments === 'rev-parse --git-common-dir')
      ).toBe(false);

      await recorder.clear();
      await expect(
        operation(connector, 'workspace.git.refs.list', {
          workspaceId: workspace.id,
          repositoryPath: 'modules/child/deps/nested'
        })
      ).resolves.toMatchObject({
        refs: expect.arrayContaining([expect.objectContaining({ name: 'refs/heads/main' })])
      });
      await expect(
        operation(connector, 'workspace.git.history.list', {
          workspaceId: workspace.id,
          repositoryPath: 'modules/child/deps/nested',
          limit: 1
        })
      ).resolves.toMatchObject({ commits: [expect.objectContaining({ subject: 'nested base' })] });
      const historyCommands = await recorder.read();
      expect(historyCommands.every((command) => command.optionalLocks === '0')).toBe(true);
      expect(historyCommands.some((command) => command.arguments.startsWith('status '))).toBe(
        false
      );
      expect(
        historyCommands.some((command) => command.arguments === 'submodule status --recursive')
      ).toBe(false);
      expect(
        historyCommands.filter(
          (command) =>
            command.arguments === 'rev-parse --show-toplevel --show-superproject-working-tree'
        )
      ).toHaveLength(4);
      expect(
        historyCommands.some(
          (command) =>
            command.arguments.includes('log --topo-order') &&
            command.arguments.includes(' --branches --remotes --')
        )
      ).toBe(true);

      await recorder.clear();
      await expect(readGitSummary(repository)).resolves.toMatchObject({ branch: 'main' });
      const summaryCommands = await recorder.read();
      expect(
        summaryCommands.filter((command) => command.arguments.startsWith('status '))
      ).toHaveLength(1);
      expect(summaryCommands.every((command) => command.optionalLocks === '0')).toBe(true);
    } finally {
      recorder.restore();
    }

    expect(current.repositories.map((item) => item.repositoryPath)).toEqual([
      '',
      'modules/child',
      'modules/child/deps/nested'
    ]);
    expect(current.repositories.map((item) => item.repositoryName)).toEqual([
      repository.split('/').at(-1),
      'child',
      'nested'
    ]);
    expect(current.repositories[0]?.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'root.txt' }),
        expect.objectContaining({ path: 'modules/child' })
      ])
    );
    expect(current.repositories[1]?.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'child.txt', state: 'UNSTAGED' }),
        expect.objectContaining({ path: 'untracked.txt', state: 'UNTRACKED' })
      ])
    );
    expect(current.repositories[2]?.changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'nested.txt', state: 'UNSTAGED' })])
    );

    await expect(
      operation(connector, 'workspace.change.diff', {
        workspaceId: workspace.id,
        repositoryPath: 'modules/child',
        path: 'child.txt'
      })
    ).resolves.toMatchObject({ diff: { afterText: 'child-changed' } });
    await expect(
      operation(connector, 'workspace.change.restore', {
        workspaceId: workspace.id,
        repositoryPath: 'modules/child',
        path: 'child.txt',
        state: 'UNSTAGED'
      })
    ).resolves.toEqual({ restored: true });
    await expect(readFile(join(repository, 'modules', 'child', 'child.txt'), 'utf8')).resolves.toBe(
      'child-base'
    );
    await expect(
      operation(connector, 'workspace.change.restore', {
        workspaceId: workspace.id,
        repositoryPath: 'modules/child',
        path: 'untracked.txt',
        state: 'UNTRACKED'
      })
    ).resolves.toEqual({ restored: true });
    await expect(
      operation(connector, 'workspace.change.diff', {
        workspaceId: workspace.id,
        repositoryPath: 'not-a-submodule',
        path: 'root.txt'
      })
    ).rejects.toThrow('GIT_REPOSITORY_INVALID');
    if (process.platform !== 'win32') {
      await symlink('modules/child', join(repository, 'child-alias'), 'dir');
      await expect(
        operation(connector, 'workspace.git.refs.list', {
          workspaceId: workspace.id,
          repositoryPath: 'child-alias'
        })
      ).rejects.toThrow('GIT_REPOSITORY_INVALID');
    }
    database.close();
  }, 30_000);
});
