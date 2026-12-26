import {
  execFile,
  connectorFor,
  operation,
  temporaryDirectory,
  git
} from './support/node-files-changes-fixture.js';
import type { WorkspaceUploadService } from '../../src/workspace/workspace-upload-service.js';
import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile
} from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '@myagentroam/protocol';
import { NodeDatabase } from '../../src/database.js';
import { NodeRequestService } from '../../src/service/node-request-service.js';
import { WorkspaceContentSearchService } from '../../src/workspace/workspace-content-search-service.js';
import { WorkspaceFileService } from '../../src/workspace/workspace-file-service.js';
import { safePublicError } from '../../src/util/safe-error.js';
import { GitCommandError } from '../../src/workspace/git.js';

describe('Node Files and Changes fixed operations', () => {
  it('safely creates, moves, and recursively deletes files while rejecting overwrites and descendant moves', async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, 'source'));
    const database = new NodeDatabase(':memory:', 'node-file-mutations');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = connectorFor(database);

    await operation(connector, 'workspace.files.mutate', {
      workspaceId: workspace.id,
      action: 'CREATE_DIRECTORY',
      path: 'source/nested'
    });
    await operation(connector, 'workspace.files.mutate', {
      workspaceId: workspace.id,
      action: 'CREATE_FILE',
      path: 'source/nested/a.txt'
    });
    await operation(connector, 'workspace.files.mutate', {
      workspaceId: workspace.id,
      action: 'MOVE',
      path: 'source/nested/a.txt',
      destination: 'source/renamed.txt'
    });
    await expect(readFile(join(root, 'source/renamed.txt'), 'utf8')).resolves.toBe('');
    await expect(
      operation(connector, 'workspace.files.mutate', {
        workspaceId: workspace.id,
        action: 'CREATE_FILE',
        path: 'source/renamed.txt'
      })
    ).rejects.toThrow('FILE_ALREADY_EXISTS');
    await expect(
      operation(connector, 'workspace.files.mutate', {
        workspaceId: workspace.id,
        action: 'MOVE',
        path: 'source',
        destination: 'source/nested/moved'
      })
    ).rejects.toThrow('FILE_MOVE_DESCENDANT_INVALID');
    await expect(
      operation(connector, 'workspace.files.mutate', {
        workspaceId: workspace.id,
        action: 'DELETE',
        path: '.'
      })
    ).rejects.toThrow('FILE_ROOT_MUTATION_INVALID');
    await expect(
      operation(connector, 'workspace.files.mutate', {
        workspaceId: workspace.id,
        action: 'CREATE_FILE',
        path: '../escaped.txt'
      })
    ).rejects.toThrow('FILE_PATH_ESCAPE');
    await writeFile(join(root, 'protected.txt'), 'keep');
    await symlink(join(root, 'protected.txt'), join(root, 'protected-link.txt'));
    await expect(
      operation(connector, 'workspace.files.mutate', {
        workspaceId: workspace.id,
        action: 'DELETE',
        path: 'protected-link.txt'
      })
    ).rejects.toThrow('FILE_PATH_ESCAPE');
    await expect(readFile(join(root, 'protected.txt'), 'utf8')).resolves.toBe('keep');
    await mkdir(join(root, 'actual-directory'));
    await symlink(join(root, 'actual-directory'), join(root, 'linked-directory'), 'dir');
    await expect(
      operation(connector, 'workspace.files.mutate', {
        workspaceId: workspace.id,
        action: 'CREATE_FILE',
        path: 'linked-directory/escaped-create.txt'
      })
    ).rejects.toThrow('FILE_PATH_ESCAPE');
    await writeFile(join(root, 'source', 'first.txt'), 'first');
    await writeFile(join(root, 'source', 'second.txt'), 'second');
    const competingMoves = await Promise.allSettled([
      operation(connector, 'workspace.files.mutate', {
        workspaceId: workspace.id,
        action: 'MOVE',
        path: 'source/first.txt',
        destination: 'source/shared.txt'
      }),
      operation(connector, 'workspace.files.mutate', {
        workspaceId: workspace.id,
        action: 'MOVE',
        path: 'source/second.txt',
        destination: 'source/shared.txt'
      })
    ]);
    expect(competingMoves.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(competingMoves.filter((result) => result.status === 'rejected')).toHaveLength(1);
    await operation(connector, 'workspace.files.mutate', {
      workspaceId: workspace.id,
      action: 'DELETE',
      path: 'source'
    });
    await expect(readFile(join(root, 'source/renamed.txt'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT'
    });
    database.close();
  });
  it('returns the Git failure details for a staged diff without an initial commit', async () => {
    const repository = await temporaryDirectory();
    await git(repository, ['init', '-b', 'main']);
    await writeFile(join(repository, 'staged.txt'), 'pending\n');
    await git(repository, ['add', 'staged.txt']);
    const database = new NodeDatabase(':memory:', 'node-unborn-git-diff');
    const workspace = database.saveWorkspace({
      path: repository,
      kind: 'GIT_WORKSPACE',
      gitSummary: null
    });
    const connector = connectorFor(database);
    await expect(
      operation(connector, 'workspace.changes.current', { workspaceId: workspace.id })
    ).resolves.toMatchObject({
      changes: expect.arrayContaining([expect.objectContaining({ path: 'staged.txt' })])
    });
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const failure = await operation(connector, 'workspace.change.diff', {
        workspaceId: workspace.id,
        path: 'staged.txt'
      }).catch((error: unknown) => safePublicError(error, 'INTERNAL_ERROR'));
      expect(failure).toMatchObject({
        code: 'GIT_COMMAND_FAILED',
        parameters: { gitExitCode: 128 },
        details: expect.stringMatching(/fatal: bad revision 'HEAD'/)
      });
      const logged = log.mock.calls.map(([line]) => String(line)).join('');
      expect(logged).toContain('node.command.failed');
      expect(logged).toContain('git diff');
      expect(logged).toContain("bad revision 'HEAD'");
    } finally {
      log.mockRestore();
    }
    database.close();
  });
  it.skipIf(process.platform === 'win32')(
    'does not treat a timed-out untracked Git diff as a successful empty diff',
    async () => {
      const repository = await temporaryDirectory();
      const tools = await temporaryDirectory();
      await git(repository, ['init', '-b', 'main']);
      await writeFile(join(repository, 'untracked.txt'), 'pending\n');
      const realGit = (await execFile('which', ['git'])).stdout.trim();
      const fakeGit = join(tools, 'git');
      await writeFile(
        fakeGit,
        `#!/bin/sh\nif [ "$1" = "diff" ]; then exec sleep 10; fi\nexec '${realGit}' "$@"\n`
      );
      await chmod(fakeGit, 0o755);
      const database = new NodeDatabase(':memory:', 'node-timed-out-git-diff');
      const workspace = database.saveWorkspace({
        path: repository,
        kind: 'GIT_WORKSPACE',
        gitSummary: null
      });
      const connector = connectorFor(database);
      const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      vi.stubEnv('PATH', `${tools}${delimiter}${process.env.PATH ?? ''}`);
      try {
        const failure = await operation(connector, 'workspace.change.diff', {
          workspaceId: workspace.id,
          path: 'untracked.txt'
        }).catch((error: unknown) => safePublicError(error, 'INTERNAL_ERROR'));
        expect(failure).toMatchObject({
          code: 'GIT_COMMAND_FAILED',
          details: expect.stringContaining('timed out')
        });
        const output = log.mock.calls.map(([line]) => String(line)).join('');
        expect(output).toContain('"reason":"TIMEOUT"');
      } finally {
        vi.unstubAllEnvs();
        log.mockRestore();
        database.close();
      }
    },
    12_000
  );
  it('bounds Git stderr and preserves the exit code in a public error', () => {
    const failure = safePublicError(
      new GitCommandError(128, `fatal: ${'x'.repeat(1_100)}`),
      'INTERNAL_ERROR'
    );
    expect(failure).toMatchObject({
      code: 'GIT_COMMAND_FAILED',
      details: expect.stringContaining('fatal:'),
      parameters: { gitExitCode: 128 }
    });
    expect(failure.details?.length).toBeLessThanOrEqual(1_000);
  });
  it('records Git diagnostics with the Node request ID', async () => {
    const stderr = "fatal: bad revision 'HEAD'";
    const authorizationIssuedAt = Date.now();
    const response = vi.fn();
    const request = createEnvelope(
      'node.request',
      {
        operation: 'workspace.change.diff',
        data: {},
        userAuthorization: {
          userId: 1,
          sessionHash: 'a'.repeat(43),
          nodeId: 'node-1',
          operation: 'workspace.change.diff',
          requestId: 'git-diff-test',
          issuedAt: authorizationIssuedAt,
          expiresAt: authorizationIssuedAt + 14_000
        }
      },
      { id: 'git-diff-test' }
    );
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await new NodeRequestService({
        nodeId: () => 'node-1',
        databaseAvailable: () => true,
        execute: async () => {
          throw new GitCommandError(128, stderr);
        },
        send: response
      }).handle(request);
      expect(response).toHaveBeenCalledWith(
        'node.response',
        expect.objectContaining({
          error: 'GIT_COMMAND_FAILED',
          details: stderr,
          parameters: { gitExitCode: 128 }
        }),
        request.id
      );
      const logged = log.mock.calls.map(([line]) => String(line)).join('');
      expect(logged).toContain(stderr);
      expect(logged).toContain(request.id);
    } finally {
      log.mockRestore();
    }
  });
  it('bounds a direct Range by file size without scanning the full file', async () => {
    const root = await temporaryDirectory();
    const content = Buffer.from('0123456789abcdef', 'utf8');
    await writeFile(join(root, 'payload.bin'), content);
    const database = new NodeDatabase(':memory:', 'node-file-direct-range');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = connectorFor(database);

    await mkdir(join(root, 'docs.v1'));
    await expect(
      operation(connector, 'workspace.file.direct.metadata', {
        workspaceId: workspace.id,
        path: 'docs.v1'
      })
    ).rejects.toThrow('FILE_IS_DIRECTORY');
    const metadata = (await operation(connector, 'workspace.file.direct.metadata', {
      workspaceId: workspace.id,
      path: 'payload.bin'
    })) as {
      readonly file: { readonly size: number; readonly revision: string };
    };
    const range = (await operation(connector, 'workspace.file.direct.metadata', {
      workspaceId: workspace.id,
      path: 'payload.bin',
      offset: 4,
      length: 6,
      size: metadata.file.size,
      revision: '1'.repeat(64)
    })) as {
      readonly file: {
        readonly size: number;
        readonly revision: string;
        readonly range: {
          readonly offset: number;
          readonly length: number;
        };
      };
    };

    expect(metadata.file).toEqual({
      size: content.length,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/u)
    });
    expect(range.file).toEqual({
      ...metadata.file,
      range: {
        offset: 4,
        length: 6
      }
    });

    database.close();
  });
  it('rejects a direct Range when its declared size no longer matches the file', async () => {
    const root = await temporaryDirectory();
    const target = join(root, 'payload.bin');
    await writeFile(target, 'first-value');
    const database = new NodeDatabase(':memory:', 'node-file-direct-stale-revision');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = connectorFor(database);
    const metadata = (await operation(connector, 'workspace.file.direct.metadata', {
      workspaceId: workspace.id,
      path: 'payload.bin'
    })) as {
      readonly file: { readonly size: number; readonly revision: string };
    };

    await writeFile(target, 'a different length');

    await expect(
      operation(connector, 'workspace.file.direct.metadata', {
        workspaceId: workspace.id,
        path: 'payload.bin',
        offset: 0,
        length: metadata.file.size,
        size: metadata.file.size,
        revision: metadata.file.revision
      })
    ).rejects.toThrow('DIRECT_FILE_REVISION_CHANGED');

    database.close();
  });
  it('streams a Workspace file without treating timestamp changes as transfer errors', async () => {
    const root = await temporaryDirectory();
    const path = join(root, 'payload.bin');
    const content = Buffer.alloc(640 * 1024, 0xa5);
    await writeFile(path, content);
    const database = new NodeDatabase(':memory:', 'node-file-stream-single-source');
    try {
      const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
      const service = new WorkspaceFileService(() => undefined);
      const metadata = await service.directMetadata(workspace, { path: 'payload.bin' });
      const source = service.readDirect(workspace, { path: 'payload.bin', size: metadata.size });
      const chunks: Uint8Array[] = [];
      for await (const chunk of source) {
        if (chunks.length === 0) {
          const changedTime = new Date(Date.now() + 5_000);
          await utimes(path, changedTime, changedTime);
        }
        chunks.push(chunk);
      }
      expect(chunks.length).toBeGreaterThan(1);
      expect(Buffer.concat(chunks)).toEqual(content);
    } finally {
      database.close();
    }
  });
  it('streams the current Workspace file after an equal-size edit, for full and Range reads', async () => {
    const root = await temporaryDirectory();
    const path = join(root, 'payload.bin');
    await writeFile(path, 'old body');
    const database = new NodeDatabase(':memory:', 'node-file-stream-stale-version');
    try {
      const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
      const service = new WorkspaceFileService(() => undefined);
      const metadata = await service.directMetadata(workspace, { path: 'payload.bin' });
      await writeFile(path, 'new body');
      const changedTime = new Date(Date.now() + 5_000);
      await utimes(path, changedTime, changedTime);

      expect(await service.directMetadata(workspace, { path: 'payload.bin' })).toEqual(metadata);
      for (const [bounds, content] of [
        [{}, 'new body'],
        [{ range: { offset: 0, length: 3 } }, 'new']
      ] as const) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of service.readDirect(workspace, {
          path: 'payload.bin',
          size: metadata.size,
          ...bounds
        }))
          chunks.push(chunk);
        expect(Buffer.concat(chunks)).toEqual(Buffer.from(content));
      }
    } finally {
      database.close();
    }
  });
  it('binds Git commit metadata and direct Range downloads to the immutable blob identity', async () => {
    const repository = await temporaryDirectory();
    const content = Buffer.from('git-blob-direct-range', 'utf8');
    await git(repository, ['init', '-b', 'main']);
    await git(repository, ['config', 'user.email', 'test@example.invalid']);
    await git(repository, ['config', 'user.name', 'Test']);
    await writeFile(join(repository, 'payload.bin'), content);
    await git(repository, ['add', 'payload.bin']);
    await git(repository, ['commit', '-m', 'base']);
    const commit = (await git(repository, ['rev-parse', 'HEAD'])).trim();
    const database = new NodeDatabase(':memory:', 'node-git-direct-range');
    const workspace = database.saveWorkspace({
      path: repository,
      kind: 'GIT_WORKSPACE',
      gitSummary: null
    });
    const connector = connectorFor(database);
    const resource = {
      kind: 'GIT_COMMIT_BLOB' as const,
      workspaceId: workspace.id,
      commit,
      path: 'payload.bin'
    };
    const metadata = (await operation(connector, 'workspace.git.commit.file.direct.metadata', {
      workspaceId: workspace.id,
      commit,
      path: 'payload.bin'
    })) as {
      readonly file: { readonly size: number; readonly revision: string };
    };
    const offset = 4;
    const length = 7;
    const rangeMetadata = (await operation(connector, 'workspace.git.commit.file.direct.metadata', {
      workspaceId: workspace.id,
      commit,
      path: 'payload.bin',
      offset,
      length,
      size: metadata.file.size,
      revision: metadata.file.revision
    })) as {
      readonly file: {
        readonly size: number;
        readonly revision: string;
        readonly range: {
          readonly offset: number;
          readonly length: number;
        };
      };
    };
    const workbench = (
      connector as unknown as {
        readonly workspaceWorkbenchService: {
          directDownload(descriptor: {
            readonly direction: 'DOWNLOAD';
            readonly resource: typeof resource;
            readonly fileName: string;
            readonly size: number;
            readonly revision: string;
            readonly range: {
              readonly offset: number;
              readonly length: number;
            };
          }): Promise<{ readonly chunks: AsyncIterable<Uint8Array> }>;
        };
      }
    ).workspaceWorkbenchService;
    const download = await workbench.directDownload({
      direction: 'DOWNLOAD',
      resource,
      fileName: 'payload.bin',
      size: metadata.file.size,
      revision: metadata.file.revision,
      range: rangeMetadata.file.range
    });

    expect(metadata.file).toEqual({
      size: content.length,
      revision: createHash('sha256').update(commit).update('\0').update('payload.bin').digest('hex')
    });
    expect(rangeMetadata.file).toEqual({
      ...metadata.file,
      range: {
        offset,
        length
      }
    });
    const chunks: Buffer[] = [];
    for await (const chunk of download.chunks) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(content.subarray(offset, offset + length));

    database.close();
  });
  it('allows ordinary file uploads while the Workspace has an active Run', async () => {
    const root = await temporaryDirectory();
    const database = new NodeDatabase(':memory:', 'node-file-upload-active-run');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = connectorFor(database);
    const runtime = (
      connector as unknown as {
        readonly runtime: { hasActiveWorkspaceLease(workspaceId: string): boolean };
      }
    ).runtime;
    vi.spyOn(runtime, 'hasActiveWorkspaceLease').mockReturnValue(true);

    await expect(
      operation(connector, 'workspace.files.upload.create', {
        workspaceId: workspace.id,
        directory: '.',
        name: 'during-run.txt',
        size: 0,
        overwrite: false
      })
    ).resolves.toMatchObject({ upload: { receivedBytes: 0 } });

    database.close();
  });
  it('keeps Composer temporary files outside the Workspace without changing Git excludes', async () => {
    const root = await temporaryDirectory();
    const dataDirectory = await temporaryDirectory();
    await git(root, ['init', '-b', 'main']);
    await writeFile(join(root, '.git', 'info', 'exclude'), '# local\n');
    const database = new NodeDatabase(':memory:', 'node-composer-attachment-git-exclude');
    const localExclude = await readFile(join(root, '.git', 'info', 'exclude'), 'utf8');
    const workspace = database.saveWorkspace({
      path: root,
      kind: 'GIT_WORKSPACE',
      gitSummary: null
    });
    const connector = connectorFor(database, [root], dataDirectory);

    const created = (await operation(connector, 'workspace.files.upload.create', {
      workspaceId: workspace.id,
      name: 'notes.pdf',
      mime: 'application/pdf',
      size: 0,
      overwrite: false,
      composerAttachmentId: '0e6bb0ef-878a-4fc4-ab62-4aedbc5cf678'
    })) as { upload: { uploadId: string } };
    await operation(connector, 'workspace.files.upload.complete', {
      uploadId: created.upload.uploadId
    });
    await expect(
      readFile(
        join(dataDirectory, 'temp-files', '0e6bb0ef-878a-4fc4-ab62-4aedbc5cf678', 'notes.pdf')
      )
    ).resolves.toEqual(Buffer.alloc(0));
    await expect(access(join(root, '.mar'))).rejects.toThrow();
    await expect(readFile(join(root, '.git', 'info', 'exclude'), 'utf8')).resolves.toBe(
      localExclude
    );
    await expect(git(root, ['status', '--porcelain=v1', '--untracked-files=all'])).resolves.toBe(
      ''
    );
    database.close();
  });
  it('saves text using the read revision to prevent overwrites while preserving file permissions', async () => {
    const root = await temporaryDirectory();
    const target = join(root, 'editable.ts');
    await writeFile(target, 'const value = 1;\n');
    if (process.platform !== 'win32') await chmod(target, 0o666);
    const originalMode = (await stat(target)).mode & 0o777;
    const database = new NodeDatabase(':memory:', 'node-file-write');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const connector = connectorFor(database);
    const read = (await operation(connector, 'workspace.file.read', {
      workspaceId: workspace.id,
      path: 'editable.ts'
    })) as { file: { revision: string } };

    const saved = await operation(connector, 'workspace.file.write', {
      workspaceId: workspace.id,
      path: 'editable.ts',
      content: 'const value = 2;\n',
      expectedRevision: read.file.revision
    });
    expect(saved).toMatchObject({ file: { path: 'editable.ts', revision: expect.any(String) } });
    await expect(readFile(target, 'utf8')).resolves.toBe('const value = 2;\n');
    expect((await stat(target)).mode & 0o777).toBe(originalMode);

    const savedRevision = (saved as { file: { revision: string } }).file.revision;
    const concurrent = await Promise.allSettled([
      operation(connector, 'workspace.file.write', {
        workspaceId: workspace.id,
        path: 'editable.ts',
        content: 'first concurrent value\n',
        expectedRevision: savedRevision
      }),
      operation(connector, 'workspace.file.write', {
        workspaceId: workspace.id,
        path: 'editable.ts',
        content: 'second concurrent value\n',
        expectedRevision: savedRevision
      })
    ]);
    expect(concurrent.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(concurrent.filter((result) => result.status === 'rejected')).toHaveLength(1);

    await writeFile(target, 'changed elsewhere\n');
    await expect(
      operation(connector, 'workspace.file.write', {
        workspaceId: workspace.id,
        path: 'editable.ts',
        content: 'stale editor\n',
        expectedRevision: savedRevision
      })
    ).rejects.toThrow('FILE_WRITE_CONFLICT');
    await expect(readFile(target, 'utf8')).resolves.toBe('changed elsewhere\n');
    const changedRevision = createHash('sha256').update('changed elsewhere\n').digest('hex');
    await expect(
      operation(connector, 'workspace.file.write', {
        workspaceId: workspace.id,
        path: 'editable.ts',
        content: 'text with a nul\0byte',
        expectedRevision: changedRevision
      })
    ).rejects.toThrow('FILE_NOT_TEXT');
    await expect(readFile(target, 'utf8')).resolves.toBe('changed elsewhere\n');
    await writeFile(join(root, 'binary.dat'), Buffer.from([0, 1, 2]));
    const binaryRead = (await operation(connector, 'workspace.file.read', {
      workspaceId: workspace.id,
      path: 'binary.dat'
    })) as { file: { revision: string } };
    await expect(
      operation(connector, 'workspace.file.write', {
        workspaceId: workspace.id,
        path: 'binary.dat',
        content: 'text',
        expectedRevision: binaryRead.file.revision
      })
    ).rejects.toThrow('FILE_NOT_TEXT');
    database.close();
  });
  it.each(['workspace.file.read', 'workspace.file.content.read', 'workspace.file.direct.metadata'])(
    'rejects sandbox absolute aliases for explicit repository targets in %s',
    async (name) => {
      const root = await temporaryDirectory();
      const repository = join(root, 'repo');
      await mkdir(repository);
      await git(repository, ['init', '-b', 'main']);
      const outside = join(root, 'outside file.txt');
      await writeFile(outside, 'outside repository');
      await writeFile(join(repository, 'inside.txt'), 'inside repository');
      const database = new NodeDatabase(':memory:', 'node-repository-preview-boundary');
      const workspace = database.saveWorkspace({
        path: repository,
        kind: 'GIT_WORKSPACE',
        gitSummary: null
      });
      const connector = connectorFor(database, [repository]);
      try {
        await expect(
          operation(connector, name, {
            workspaceId: workspace.id,
            repositoryPath: '',
            path: 'inside.txt'
          })
        ).resolves.toMatchObject({ file: { size: 17 } });
        await expect(
          operation(connector, name, {
            workspaceId: workspace.id,
            repositoryPath: '',
            path: `sandbox:${outside.replace(' ', '%20')}`
          })
        ).rejects.toThrow('FILE_PATH_ESCAPE');
      } finally {
        await connector.stop();
      }
    }
  );
  it('supports absolute and sandbox read-only previews outside Node roots without expanding mutations', async () => {
    const temporaryRoot = await temporaryDirectory();
    const workspaceRoot = join(temporaryRoot, 'workspace');
    await mkdir(workspaceRoot);
    const temporaryText = join(temporaryRoot, 'cache note.txt');
    const temporaryImage = join(temporaryRoot, 'cache.png');
    const allowedImage = join(workspaceRoot, 'allowed.png');
    const outsideFile = process.execPath;
    const escapedLink = join(temporaryRoot, 'escaped-link.ts');
    await writeFile(temporaryText, 'temporary preview');
    await writeFile(temporaryImage, Buffer.from([0, 1, 2, 3]));
    await writeFile(allowedImage, Buffer.from([4, 5]));
    await symlink(outsideFile, escapedLink);
    const database = new NodeDatabase(':memory:', 'node-sandbox-file-preview');
    const workspace = database.saveWorkspace({
      path: workspaceRoot,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = connectorFor(database, [workspaceRoot]);

    await expect(
      operation(connector, 'workspace.file.read', {
        workspaceId: workspace.id,
        path: `sandbox:${temporaryText.replace(' ', '%20')}`
      })
    ).resolves.toMatchObject({
      file: {
        path: temporaryText,
        encoding: 'utf-8',
        content: 'temporary preview'
      }
    });
    await expect(
      operation(connector, 'workspace.file.content.read', {
        workspaceId: workspace.id,
        path: `sandbox:${temporaryImage}`
      })
    ).resolves.toMatchObject({
      file: {
        path: temporaryImage,
        size: 4,
        offset: 0,
        bytes: Buffer.of(0, 1, 2, 3),
        nextOffset: null,
        sourceRevision: expect.stringMatching(/^[a-f0-9]{64}$/u)
      }
    });
    await expect(
      operation(connector, 'workspace.file.content.read', {
        workspaceId: workspace.id,
        path: allowedImage
      })
    ).resolves.toMatchObject({ file: { path: allowedImage, size: 2 } });
    await expect(
      operation(connector, 'workspace.file.content.read', {
        workspaceId: workspace.id,
        path: outsideFile,
        limit: 8
      })
    ).resolves.toMatchObject({ file: { path: outsideFile, offset: 0 } });
    await expect(
      operation(connector, 'workspace.file.content.read', {
        workspaceId: workspace.id,
        path: `sandbox:${escapedLink}`,
        limit: 8
      })
    ).resolves.toMatchObject({ file: { path: outsideFile, offset: 0 } });
    await expect(
      operation(connector, 'workspace.file.content.read', {
        workspaceId: workspace.id,
        path: temporaryRoot
      })
    ).rejects.toThrow('FILE_IS_DIRECTORY');
    await expect(
      operation(connector, 'workspace.file.content.read', {
        workspaceId: workspace.id,
        path: join(temporaryRoot, 'missing.png')
      })
    ).rejects.toThrow('FILE_NOT_FOUND');
    await expect(
      operation(connector, 'workspace.files.mutate', {
        workspaceId: workspace.id,
        action: 'DELETE',
        path: temporaryText
      })
    ).rejects.toThrow('FILE_PATH_ESCAPE');
    await expect(readFile(temporaryText, 'utf8')).resolves.toBe('temporary preview');
    if (process.platform !== 'win32') {
      await mkdir(join(workspaceRoot, 'C:'));
      await writeFile(join(workspaceRoot, 'C:', 'foreign.png'), Buffer.from([9]));
      await expect(
        operation(connector, 'workspace.file.content.read', {
          workspaceId: workspace.id,
          path: 'sandbox:C:\\foreign.png'
        })
      ).rejects.toThrow('FILE_PATH_ESCAPE');
    }
    database.close();
  });
  it('writes Admin uploads in chunks, allows only explicit overwrites, and cleans up cancelled temporary files', async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, 'nested'));
    await writeFile(join(root, 'existing.txt'), 'old');
    const database = new NodeDatabase(':memory:', 'node-file-upload');
    const workspace = database.saveWorkspace({
      path: root,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = connectorFor(database);
    const { workspaceUploadService: uploads } = connector as unknown as {
      workspaceUploadService: WorkspaceUploadService;
    };
    await expect(
      operation(connector, 'workspace.files.upload.preflight', {
        workspaceId: workspace.id,
        directory: '.',
        files: [{ name: 'upload.bin' }, { name: 'existing.txt' }, { name: '../escape' }]
      })
    ).resolves.toMatchObject({
      uploads: [
        { name: 'upload.bin', status: 'READY' },
        { name: 'existing.txt', status: 'EXISTS_FILE' },
        { name: '../escape', status: 'INVALID_NAME' }
      ]
    });
    await expect(
      operation(connector, 'workspace.files.upload.create', {
        workspaceId: workspace.id,
        directory: '.',
        name: 'existing.txt',
        size: 3,
        overwrite: false
      })
    ).rejects.toThrow('UPLOAD_TARGET_EXISTS');
    await expect(
      operation(connector, 'workspace.files.search', {
        workspaceId: workspace.id,
        query: 'upload.bin'
      })
    ).resolves.toMatchObject({ files: { entries: [] } });
    const payload = Buffer.alloc(512 * 1024 + 7, 7);
    const created = (await operation(connector, 'workspace.files.upload.create', {
      workspaceId: workspace.id,
      directory: 'nested',
      name: 'upload.bin',
      size: payload.length,
      overwrite: false
    })) as { readonly upload: { readonly uploadId: string } };
    await expect(
      uploads.write({
        uploadId: created.upload.uploadId,
        offset: 1,
        bytes: payload.subarray(0, 1)
      })
    ).rejects.toThrow('UPLOAD_OFFSET_INVALID');
    await uploads.write({
      uploadId: created.upload.uploadId,
      offset: 0,
      bytes: payload.subarray(0, 512 * 1024)
    });
    await uploads.write({
      uploadId: created.upload.uploadId,
      offset: 512 * 1024,
      bytes: payload.subarray(512 * 1024)
    });
    await operation(connector, 'workspace.files.upload.complete', {
      uploadId: created.upload.uploadId
    });
    await expect(readFile(join(root, 'nested', 'upload.bin'))).resolves.toEqual(payload);
    await expect(
      operation(connector, 'workspace.files.search', {
        workspaceId: workspace.id,
        query: 'upload.bin'
      })
    ).resolves.toMatchObject({
      files: { entries: [expect.objectContaining({ path: 'nested/upload.bin' })] }
    });
    const empty = (await operation(connector, 'workspace.files.upload.create', {
      workspaceId: workspace.id,
      name: 'empty.txt',
      size: 0,
      overwrite: false
    })) as { readonly upload: { readonly uploadId: string } };
    await operation(connector, 'workspace.files.upload.complete', {
      uploadId: empty.upload.uploadId
    });
    await expect(readFile(join(root, 'empty.txt'), 'utf8')).resolves.toBe('');
    const replacement = (await operation(connector, 'workspace.files.upload.create', {
      workspaceId: workspace.id,
      name: 'existing.txt',
      size: 3,
      overwrite: true
    })) as { readonly upload: { readonly uploadId: string } };
    await uploads.write({
      uploadId: replacement.upload.uploadId,
      offset: 0,
      bytes: Buffer.from('new')
    });
    await operation(connector, 'workspace.files.upload.complete', {
      uploadId: replacement.upload.uploadId
    });
    await expect(readFile(join(root, 'existing.txt'), 'utf8')).resolves.toBe('new');
    const cancelled = (await operation(connector, 'workspace.files.upload.create', {
      workspaceId: workspace.id,
      name: 'cancelled.txt',
      size: 1,
      overwrite: false
    })) as { readonly upload: { readonly uploadId: string } };
    await operation(connector, 'workspace.files.upload.cancel', {
      uploadId: cancelled.upload.uploadId
    });
    await expect(readFile(join(root, 'cancelled.txt'))).rejects.toThrow();
    database.close();
  });
  it('allows Admin file paging and search only inside registered Workspaces and does not call Git for ordinary directories', async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, 'nested'));
    await writeFile(join(root, 'nested', 'visible.txt'), 'hello');
    await writeFile(
      join(root, 'nested', 'many-matches.txt'),
      Array.from({ length: 25 }, (_, index) => `fallback match ${index}`).join('\n')
    );
    await writeFile(join(root, 'nested', 'invalid-utf8.txt'), Buffer.from([0xff, 0xfe]));
    const database = new NodeDatabase(':memory:', 'node-files');
    const workspace = database.saveWorkspace({
      path: root,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = connectorFor(database, [root]);

    await expect(
      operation(connector, 'workspace.files.list', { workspaceId: workspace.id, limit: 1 })
    ).resolves.toMatchObject({ files: { entries: [expect.any(Object)] } });
    await expect(
      operation(connector, 'workspace.file.read', {
        workspaceId: workspace.id,
        path: 'nested/visible.txt'
      })
    ).resolves.toMatchObject({ file: { content: 'hello', encoding: 'utf-8' } });
    await expect(
      operation(connector, 'workspace.files.search', {
        workspaceId: workspace.id,
        query: 'visible'
      })
    ).resolves.toMatchObject({
      files: { entries: [expect.objectContaining({ path: 'nested/visible.txt' })] }
    });
    await expect(
      operation(connector, 'workspace.files.search', {
        workspaceId: workspace.id,
        query: 'nested',
        includeDirectories: true
      })
    ).resolves.toMatchObject({
      files: {
        entries: expect.arrayContaining([
          expect.objectContaining({ path: 'nested', kind: 'DIRECTORY' })
        ])
      }
    });
    await expect(
      operation(connector, 'workspace.files.search', {
        workspaceId: workspace.id,
        query: 'no-such-file'
      })
    ).resolves.toEqual({ files: { entries: [], nextCursor: null, truncated: false } });
    await expect(
      operation(connector, 'workspace.content.search', {
        workspaceId: workspace.id,
        query: 'HELLO'
      })
    ).resolves.toMatchObject({
      search: {
        matches: [
          expect.objectContaining({
            path: 'nested/visible.txt',
            line: 1,
            column: 1,
            preview: 'hello'
          })
        ],
        engine: expect.stringMatching(/^(RIPGREP|GREP|NODE)$/u),
        truncated: false
      }
    });
    await expect(
      operation(connector, 'workspace.content.search', {
        workspaceId: workspace.id,
        query: 'fallback match'
      })
    ).resolves.toMatchObject({
      search: {
        matches: Array.from({ length: 20 }, (_, index) =>
          expect.objectContaining({
            path: 'nested/many-matches.txt',
            line: index + 1,
            preview: `fallback match ${index}`
          })
        ),
        engine: 'RIPGREP',
        truncated: true
      }
    });
    await expect(
      operation(connector, 'workspace.file.read', {
        workspaceId: workspace.id,
        path: '../outside.txt'
      })
    ).rejects.toThrow('FILE_PATH_ESCAPE');
    await expect(
      operation(connector, 'workspace.changes.current', { workspaceId: workspace.id })
    ).rejects.toThrow('WORKSPACE_NOT_GIT');
    database.close();
  });
  it('updates an initialized Git directory to a Git Workspace on root Files refresh', async () => {
    const root = await temporaryDirectory();
    await writeFile(join(root, 'README.md'), 'workspace');
    const database = new NodeDatabase(':memory:', 'node-files-workspace-kind');
    const workspace = database.saveWorkspace({
      path: root,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = connectorFor(database, [root]);
    await git(root, ['init', '-b', 'main']);
    const initialExclude = await readFile(join(root, '.git', 'info', 'exclude'), 'utf8');

    await expect(
      operation(connector, 'workspace.files.list', { workspaceId: workspace.id })
    ).resolves.toMatchObject({
      files: { entries: expect.any(Array) },
      workspace: {
        id: workspace.id,
        path: root,
        kind: 'GIT_WORKSPACE',
        gitSummary: { head: '', branch: 'main' }
      }
    });
    expect(database.getWorkspace(workspace.id)).toMatchObject({
      kind: 'GIT_WORKSPACE',
      gitSummary: { head: '', branch: 'main' }
    });
    await expect(readFile(join(root, '.git', 'info', 'exclude'), 'utf8')).resolves.toBe(
      initialExclude
    );

    await rm(join(root, '.git'), { recursive: true, force: true });
    await expect(
      operation(connector, 'workspace.files.list', { workspaceId: workspace.id })
    ).resolves.toMatchObject({
      workspace: {
        id: workspace.id,
        path: root,
        kind: 'DIRECTORY',
        gitSummary: null
      }
    });
    expect(database.getWorkspace(workspace.id)).toMatchObject({
      kind: 'DIRECTORY',
      gitSummary: null
    });
    database.close();
  });
  it('rejects a root Files refresh when a symlink redirects the registered path to another Workspace', async () => {
    const root = await temporaryDirectory();
    const firstPath = join(root, 'first');
    const secondPath = join(root, 'second');
    await mkdir(firstPath);
    await mkdir(secondPath);
    await writeFile(join(firstPath, 'a.txt'), 'first');
    await writeFile(join(secondPath, 'b.txt'), 'second');
    const database = new NodeDatabase(':memory:', 'node-files-workspace-path-identity');
    const first = database.saveWorkspace({
      path: firstPath,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const second = database.saveWorkspace({
      path: secondPath,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = connectorFor(database, [root]);
    await rm(firstPath, { recursive: true, force: true });
    await symlink(secondPath, firstPath, 'dir');

    await expect(
      operation(connector, 'workspace.files.list', { workspaceId: first.id })
    ).rejects.toThrow('WORKSPACE_NOT_ALLOWED');
    expect(database.getWorkspace(first.id)).toMatchObject({
      id: first.id,
      path: firstPath
    });
    expect(database.getWorkspace(second.id)).toMatchObject({
      id: second.id,
      path: secondPath
    });
    database.close();
  });
  it('invalidates stale Changes cache after root Files refresh changes the Git type', async () => {
    const repository = await temporaryDirectory();
    await git(repository, ['init', '-b', 'main']);
    await git(repository, ['config', 'user.email', 'test@example.invalid']);
    await git(repository, ['config', 'user.name', 'Test']);
    await writeFile(join(repository, 'old.txt'), 'base');
    await git(repository, ['add', 'old.txt']);
    await git(repository, ['commit', '-m', 'base']);
    await writeFile(join(repository, 'old.txt'), 'old change');
    const database = new NodeDatabase(':memory:', 'node-files-git-cache-invalidation');
    const workspace = database.saveWorkspace({
      path: repository,
      kind: 'GIT_WORKSPACE',
      gitSummary: null
    });
    const connector = connectorFor(database, [repository]);

    await expect(
      operation(connector, 'workspace.changes.current', { workspaceId: workspace.id })
    ).resolves.toMatchObject({
      changes: [expect.objectContaining({ path: 'old.txt' })]
    });

    await rm(join(repository, '.git'), { recursive: true, force: true });
    await rm(join(repository, 'old.txt'));
    await operation(connector, 'workspace.files.list', { workspaceId: workspace.id });
    await git(repository, ['init', '-b', 'main']);
    await writeFile(join(repository, 'new.txt'), 'new repository');
    await operation(connector, 'workspace.files.list', { workspaceId: workspace.id });

    const current = (await operation(connector, 'workspace.changes.current', {
      workspaceId: workspace.id
    })) as { readonly changes: readonly { readonly path: string }[] };
    expect(current.changes.map((change) => change.path)).toContain('new.txt');
    expect(current.changes.map((change) => change.path)).not.toContain('old.txt');
    database.close();
  });
  it('ends the native rg process as soon as streaming content search reaches its result limit', async () => {
    const root = await temporaryDirectory();
    const tools = await temporaryDirectory();
    const paths = Array.from({ length: 201 }, (_, index) => `match-${index}.txt`);
    await Promise.all(paths.map((path) => writeFile(join(root, path), 'bounded match')));
    const output = paths
      .map(
        (path) =>
          JSON.stringify({
            type: 'match',
            data: {
              path: { text: path },
              lines: { text: 'bounded match\n' },
              submatches: [{ match: { text: 'bounded match' }, start: 0, end: 13 }],
              line_number: 1
            }
          }) + '\n'
      )
      .join('');
    const fakeRipgrep = join(tools, 'rg');
    await writeFile(fakeRipgrep, `#!/bin/sh\nprintf '%s' '${output}'\nexec /bin/sleep 30\n`);
    await chmod(fakeRipgrep, 0o755);
    const files = {
      index: () => ({
        contentCandidates: () =>
          Promise.resolve({ entries: paths.map((path) => ({ path })), truncated: false })
      })
    } as unknown as WorkspaceFileService;
    const service = new WorkspaceContentSearchService(files, 'linux', fakeRipgrep);
    const started = Date.now();
    await expect(
      service.search({ id: 'workspace-content-limit', path: root } as never, {
        query: 'bounded match'
      })
    ).resolves.toMatchObject({
      engine: 'RIPGREP',
      truncated: true,
      matches: expect.any(Array)
    });
    expect(Date.now() - started).toBeLessThan(3_000);
  });
  it('logs native search command failures before falling back to Node search', async () => {
    const root = await temporaryDirectory();
    const tools = await temporaryDirectory();
    await writeFile(join(root, 'example.txt'), 'search target');
    const fakeRipgrep = join(tools, 'rg');
    await writeFile(fakeRipgrep, "#!/bin/sh\nprintf 'rg failed' >&2\nexit 3\n");
    await chmod(fakeRipgrep, 0o755);
    const files = {
      index: () => ({
        contentCandidates: () =>
          Promise.resolve({ entries: [{ path: 'example.txt' }], truncated: false })
      })
    } as unknown as WorkspaceFileService;
    const service = new WorkspaceContentSearchService(files, 'linux', fakeRipgrep);
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await expect(
        service.search({ id: 'search-failure', path: root } as never, {
          query: 'search target'
        })
      ).resolves.toMatchObject({ engine: 'NODE' });
      expect(log.mock.calls.map(([line]) => String(line)).join('')).toContain('rg failed');
    } finally {
      log.mockRestore();
    }
  });
  it.skipIf(process.platform === 'win32')(
    'does not treat a native search killed at its deadline as an empty success',
    async () => {
      const root = await temporaryDirectory();
      const tools = await temporaryDirectory();
      await writeFile(join(root, 'example.txt'), 'search target');
      const fakeRipgrep = join(tools, 'rg');
      await writeFile(
        fakeRipgrep,
        '#!/usr/bin/env node\nprocess.on("SIGTERM", () => process.exit(0)); setTimeout(() => {}, 30_000);\n'
      );
      await chmod(fakeRipgrep, 0o755);
      const files = {
        index: () => ({
          contentCandidates: () =>
            Promise.resolve({ entries: [{ path: 'example.txt' }], truncated: false })
        })
      } as unknown as WorkspaceFileService;
      const service = new WorkspaceContentSearchService(files, 'linux', fakeRipgrep);
      const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        await expect(
          service.search({ id: 'search-timed-out', path: root } as never, {
            query: 'search target'
          })
        ).resolves.toMatchObject({ engine: 'NODE' });
        expect(log.mock.calls.map(([line]) => String(line)).join('')).toContain(
          '"reason":"TIMEOUT"'
        );
      } finally {
        log.mockRestore();
      }
    },
    12_000
  );
  it('records invalid regex status without logging the user search expression', async () => {
    const root = await temporaryDirectory();
    const tools = await temporaryDirectory();
    const fakeRipgrep = join(tools, 'rg');
    await writeFile(fakeRipgrep, '#!/bin/sh\nprintf "private-regex" >&2\nexit 2\n');
    await chmod(fakeRipgrep, 0o755);
    const files = {
      index: () => ({
        contentCandidates: () => Promise.resolve({ entries: [], truncated: false })
      })
    } as unknown as WorkspaceFileService;
    const service = new WorkspaceContentSearchService(files, 'linux', fakeRipgrep);
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await expect(
        service.search({ id: 'workspace-regex-invalid', path: root } as never, {
          query: 'private-regex',
          regex: true
        })
      ).rejects.toThrow('FILE_CONTENT_SEARCH_INVALID');
      const output = log.mock.calls.map(([line]) => String(line)).join('');
      expect(output).toContain('"reason":"INVALID_QUERY"');
      expect(output).not.toContain('private-regex');
    } finally {
      log.mockRestore();
    }
  });
});
