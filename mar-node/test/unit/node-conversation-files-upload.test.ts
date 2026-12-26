import {
  model,
  fileFixture,
  createConversation,
  rootFiles
} from './support/node-conversation-files-fixture.js';
import { ConversationFileView } from '../../src/hosting/conversation-file-page.js';
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile
} from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import {
  openConversationFileStream,
  sendConversationUploadBody
} from '../support/conversation-upload-stream.js';
import { ConversationStore } from '../../src/hosting/conversation-store.js';

describe('Node hosted conversation files', () => {
  it('preserves a file that appears after upload name allocation', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    const auth = { conversationId, __requestUserId: 7 };
    const { upload } = (await operations['conversation.runtime.files.upload.create']!({
      ...auth,
      clientRequestId: 'late-target',
      name: 'late.txt',
      size: 2,
      mimeType: 'text/plain'
    })) as { upload: { uploadId: string } };
    const input = { ...auth, uploadId: upload.uploadId };
    await sendConversationUploadBody(fixture.service, input, Buffer.from('ok'));
    const path = join(
      fixture.store.pathsForConversation(7, conversationId).filesDirectory,
      'late.txt'
    );
    await writeFile(path, 'existing');
    await expect(operations['conversation.runtime.files.upload.complete']!(input)).rejects.toThrow(
      'CONVERSATION_FILE_INVALID'
    );
    expect(await readFile(path, 'utf8')).toBe('existing');
    await fixture.service.dispose();
  });
  it('never opens collapsed dependency trees, even on refresh, lookup, settlement or deletion', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const { filesDirectory: root } = fixture.store.pathsForConversation(7, conversationId);
    const deps = join(root, 'node_modules');
    await mkdir(join(deps, 'package'), { recursive: true });
    await mkdir(join(root, 'docs'));
    await writeFile(join(root, 'docs', 'index.md'), 'ok');
    await writeFile(join(root, 'root.txt'), 'text');
    // A forbidden entry is a tripwire: only the request for its own directory may see it.
    await symlink(root, join(deps, 'package', 'loop'));
    const list = (path: string, options: Record<string, unknown> = {}) =>
      fixture.service.operations()['conversation.runtime.files.list']!({
        conversationId,
        __requestUserId: 7,
        path,
        ...options
      });
    for (const refresh of [false, true])
      await expect(list('', { refresh })).resolves.toMatchObject({
        directories: ['docs', 'node_modules'],
        files: [{ relativePath: 'root.txt' }]
      });
    await expect(list('node_modules')).resolves.toEqual({
      directoryRevision: expect.any(String),
      files: [],
      directories: ['node_modules/package']
    });
    await expect(list('node_modules/package')).rejects.toThrow('CONVERSATION_FILE_INVALID');
    await expect(
      fixture.service.operations()['conversation.runtime.file.describe']!({
        conversationId,
        __requestUserId: 7,
        path: 'files/docs/index.md'
      })
    ).resolves.toMatchObject({ relativePath: 'docs/index.md' });
    await fixture.store.invalidateFilePages(7, conversationId);
    const file = fixture.store
      .publishedFiles(7, conversationId)
      .find((f) => f.relativePath === 'root.txt')!;
    await fixture.store.deleteFile(7, conversationId, file.id, file.deleteRevision!, Date.now());
    await expect(list('')).resolves.toMatchObject({ files: [] });
    await fixture.service.dispose();
  });
  it('pages package names without opening packages or publishing their files', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const { filesDirectory } = fixture.store.pathsForConversation(7, conversationId);
    const path = 'node_modules';
    const packages = Array.from(
      { length: 205 },
      (_, i) => path + '/package-' + String(i).padStart(3, '0')
    );
    for (const name of packages) {
      const dir = join(filesDirectory, name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'index.js'), 'module');
    }
    const root = await fixture.store.filePage(7, { conversationId, path: '' });
    expect(root).toEqual({ directoryRevision: expect.any(String), files: [], directories: [path] });
    const first = await fixture.store.filePage(7, { conversationId, path });
    expect(first.directories).toEqual(packages.slice(0, 100));
    const second = await fixture.store.filePage(7, {
      conversationId,
      path,
      cursor: first.nextCursor
    });
    expect(second.directories).toEqual(packages.slice(100, 200));
    const last = await fixture.store.filePage(7, {
      conversationId,
      path,
      cursor: second.nextCursor
    });
    expect(last).toEqual({
      directoryRevision: expect.any(String),
      files: [],
      directories: packages.slice(200)
    });
    expect(fixture.store.publishedFiles(7, conversationId)).toEqual([]);
    await fixture.store.filePage(7, { conversationId, path: packages[204]! });
    expect(fixture.store.publishedFiles(7, conversationId).map((f) => f.relativePath)).toEqual([
      packages[204] + '/index.js'
    ]);
    await mkdir(join(filesDirectory, path, 'new-package'));
    await expect(
      fixture.store.filePage(7, { conversationId, path, cursor: first.nextCursor })
    ).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    await fixture.service.dispose();
  });
  it('restores a directory swapped after the parent revision check', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const { filesDirectory: root } = fixture.store.pathsForConversation(7, conversationId);
    const target = join(root, 'assets');
    await mkdir(target);
    const page = await fixture.store.filePage(7, { conversationId, path: '' });
    const check = ConversationFileView.prototype.assertDirectoryRevision;
    const swap = vi
      .spyOn(ConversationFileView.prototype, 'assertDirectoryRevision')
      .mockImplementationOnce(async function (this: ConversationFileView, ...args) {
        await check.apply(this, args);
        await rename(target, join(root, 'original'));
        await mkdir(target);
        await writeFile(join(target, 'keep'), 'new');
      });
    try {
      await expect(
        fixture.store.deleteDirectory(
          7,
          conversationId,
          'assets',
          page.directoryRevision!,
          Date.now()
        )
      ).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
      expect(await readFile(join(target, 'keep'), 'utf8')).toBe('new');
      expect((await lstat(join(root, 'original'))).isDirectory()).toBe(true);
    } finally {
      swap.mockRestore();
      await fixture.service.dispose();
    }
  });
  it('keeps both directories when a writer recreates the name before rollback', async () => {
    const fixture = await fileFixture();
    try {
      const conversationId = await createConversation(fixture);
      const { filesDirectory: root, temporaryRootDirectory: tmp } =
        fixture.store.pathsForConversation(7, conversationId);
      const target = join(root, 'assets');
      await mkdir(target);
      await writeFile(join(target, 'old.txt'), 'old');
      const page = await fixture.store.filePage(7, { conversationId, path: '' });
      const internals = fixture.store as unknown as { commitFileChange(): Promise<void> };
      vi.spyOn(internals, 'commitFileChange').mockImplementationOnce(async () => {
        await mkdir(target);
        await writeFile(join(target, 'new.txt'), 'new');
        throw new Error('STORAGE_FAILED');
      });
      await expect(
        fixture.store.deleteDirectory(
          7,
          conversationId,
          'assets',
          page.directoryRevision!,
          Date.now()
        )
      ).rejects.toThrow();
      expect(await readFile(join(target, 'new.txt'), 'utf8')).toBe('new');
      const refreshed = await fixture.store.filePage(7, { conversationId, path: '' });
      const recovered = refreshed.directories?.find((name) => name.startsWith('recovered-'));
      expect(recovered).toBeDefined();
      expect(await readFile(join(root, recovered!, 'old.txt'), 'utf8')).toBe('old');
      expect((await readdir(tmp)).filter((name) => name.startsWith('.deleted-'))).toEqual([]);
    } finally {
      await fixture.service.dispose();
    }
  });
  it('deletes a listed directory in one operation, including empty folders, without following links', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const { filesDirectory: root } = fixture.store.pathsForConversation(7, conversationId);
    const path = 'assets';
    await mkdir(join(root, path, 'deep'), { recursive: true });
    await mkdir(join(root, 'assets-old'));
    await writeFile(join(root, path, 'deep', 'data'), 'test');
    await writeFile(join(root, 'assets-old', 'keep'), 'keep');
    await symlink(join(root, 'assets-old'), join(root, path, 'link'));
    const ops = fixture.service.operations();
    const list = () => fixture.store.filePage(7, { conversationId, path: '' });
    const remove = (expectedRevision: string, userId = 7, target = path) =>
      ops['conversation.runtime.directory.delete']!({
        conversationId,
        __requestUserId: userId,
        path: target,
        expectedRevision
      });
    const file = (await fixture.store.filePage(7, { conversationId, path: 'assets/deep' }))
      .files[0]!;
    const revision = (await list()).directoryRevision!;
    expect(revision).toBeTruthy();
    await expect(remove(revision, 7, 'assets/deep')).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    await expect(remove(revision, 7, 'AGENTS.md')).rejects.toThrow();
    await expect(remove(revision, 8)).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    await fixture.store.invalidateFilePages(7, conversationId);
    await expect(remove(revision)).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    await symlink(join(root, 'assets-old'), join(root, 'redirect'));
    await expect(remove(revision, 7, 'redirect')).rejects.toThrow('CONVERSATION_FILE_INVALID');
    await rm(join(root, 'redirect'));
    const internals = fixture.store as unknown as { commitFileChange(): Promise<void> };
    vi.spyOn(internals, 'commitFileChange').mockRejectedValueOnce(new Error('STORAGE_FAILED'));
    await expect(remove((await list()).directoryRevision!)).rejects.toThrow('STORAGE_FAILED');
    expect(await readFile(join(root, path, 'deep', 'data'), 'utf8')).toBe('test');
    await expect(fixture.store.requireFile(7, conversationId, file.id)).resolves.toMatchObject({
      deleteRevision: file.deleteRevision
    });
    const read = vi.spyOn(fixture.store, 'filePage');
    const current = (await list()).directoryRevision!;
    read.mockClear();
    await expect(remove(current)).resolves.toEqual({ deletedPath: path });
    expect(read).not.toHaveBeenCalled();
    await expect(lstat(join(root, path))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fixture.store.requireFile(7, conversationId, file.id)).rejects.toThrow(
      'CONVERSATION_FILE_NOT_FOUND'
    );
    expect(await readFile(join(root, 'assets-old', 'keep'), 'utf8')).toBe('keep');
    await mkdir(join(root, path));
    await expect(remove(current)).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    await remove((await list()).directoryRevision!);
    await expect(lstat(join(root, path))).rejects.toMatchObject({ code: 'ENOENT' });
    await fixture.service.dispose();
  });
  it('ends a full file-only preview without an empty continuation and rejects retired cursors', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const { filesDirectory } = fixture.store.pathsForConversation(7, conversationId);
    const path = 'preview';
    const dir = join(filesDirectory, path);
    await mkdir(dir);
    await Promise.all(Array.from({ length: 100 }, (_, i) => writeFile(join(dir, i + '.txt'), 'x')));
    const list = (cursor?: string) =>
      fixture.store.filePage(7, { conversationId, path, view: 'branch', cursor });
    const full = await list();
    expect(full.files).toHaveLength(100);
    expect(full.nextCursor).toBeUndefined();
    await writeFile(join(dir, 'last.txt'), 'last');
    const first = await list();
    expect(first.nextCursor).toBeTruthy();
    await fixture.store.invalidateFilePages(7, conversationId);
    await expect(list(first.nextCursor)).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    await fixture.service.dispose();
  });
  it('bounds folder previews even across empty directories and stops before opening the next page', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const { filesDirectory } = fixture.store.pathsForConversation(7, conversationId);
    const path = 'preview';
    const names = Array.from({ length: 102 }, (_, i) => path + '/' + String(i).padStart(3, '0'));
    await Promise.all(names.map((name) => mkdir(join(filesDirectory, name), { recursive: true })));
    const list = (cursor?: string) =>
      fixture.store.filePage(7, { conversationId, path, view: 'branch', cursor });
    const first = await list();
    expect(first.files).toEqual([]);
    expect(first.directories).toHaveLength(100);
    expect(first.nextCursor).toBeTruthy();
    // The final directory on page one has not been entered yet.
    const boundary = first.directories!.at(-1)!;
    await writeFile(join(filesDirectory, boundary, 'late.txt'), 'late');
    const rest = await list(first.nextCursor);
    expect(rest.files.map((file) => file.relativePath)).toEqual([boundary + '/late.txt']);
    expect(rest.nextCursor).toBeUndefined();
    expect([...(first.directories ?? []), ...(rest.directories ?? [])].sort()).toEqual(names);
    await fixture.service.dispose();
  });
  it('stats only the requested page of a wide directory', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const { filesDirectory: root } = fixture.store.pathsForConversation(7, conversationId);
    await Promise.all(
      Array.from({ length: 100 }, (_, i) => writeFile(join(root, i + '.txt'), 'text'))
    );
    await writeFile(join(fixture.directory, 'outside-link'), 'private');
    await link(join(fixture.directory, 'outside-link'), join(root, 'z.txt'));
    await symlink(root, join(root, 'zz-link'));
    const list = (cursor?: string) =>
      fixture.service.operations()['conversation.runtime.files.list']!({
        conversationId,
        __requestUserId: 7,
        path: '',
        cursor
      });
    const page = (await list()) as { files: unknown[]; nextCursor: string };
    expect(page.files).toHaveLength(100);
    expect(page.nextCursor).toBeTruthy();
    await expect(list(page.nextCursor)).rejects.toThrow('CONVERSATION_FILE_INVALID');
    await fixture.service.dispose();
  });
  it('pages only direct children and rejects stale or cross-folder continuations', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const { filesDirectory } = fixture.store.pathsForConversation(7, conversationId);
    await mkdir(join(filesDirectory, 'reports', 'nested'), { recursive: true });
    await writeFile(join(filesDirectory, 'reports', 'nested', 'private.txt'), 'nested');
    await Promise.all(
      Array.from({ length: 105 }, (_, i) =>
        writeFile(join(filesDirectory, 'reports', String(i) + '.txt'), '1')
      )
    );
    await mkdir(join(filesDirectory, 'previous-output-2', 'reports'), { recursive: true });
    await writeFile(join(filesDirectory, 'previous-output-2', 'reports', '1.txt'), 'old');
    const list = async (path: string, cursor?: string, view?: string) =>
      (await fixture.service.operations()['conversation.runtime.files.list']!({
        conversationId,
        __requestUserId: 7,
        path,
        cursor,
        view
      })) as { files: { relativePath: string }[]; directories: string[]; nextCursor: string };
    const root = await list('');
    expect(root.files).toEqual([]);
    expect(root.directories).toEqual(['previous-output-2', 'reports']);
    const describeLink = (path: string) =>
      fixture.service.operations()['conversation.runtime.file.describe']!({
        conversationId,
        __requestUserId: 7,
        path
      });
    await expect(describeLink('output/reports/1.txt')).rejects.toThrow(
      'CONVERSATION_FILE_NOT_FOUND'
    );
    await expect(describeLink('inbox/reports/1.txt')).resolves.toMatchObject({
      relativePath: 'reports/1.txt'
    });
    await expect(
      describeLink('/workspace/files/previous-output-2/reports/1.txt')
    ).resolves.toMatchObject({ relativePath: 'previous-output-2/reports/1.txt' });
    const branch = await list('reports', undefined, 'branch');
    const remaining = await list('reports', branch.nextCursor, 'branch');
    const paths = [...branch.files, ...remaining.files].map((item) => item.relativePath);
    expect(new Set(paths).size).toBe(106);
    expect(paths).toContain('reports/nested/private.txt');
    expect(paths.every((path) => path.startsWith('reports/'))).toBe(true);
    await expect(list('reports', branch.nextCursor)).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    const page = await list('reports');
    expect(page.directories).toEqual(['reports/nested']);
    expect(page.files).toHaveLength(99);
    expect(JSON.stringify(page)).not.toContain('private.txt');
    const rest = await list('reports', page.nextCursor);
    expect(rest.nextCursor).toBeUndefined();
    expect(new Set([...page.files, ...rest.files].map((file) => file.relativePath)).size).toBe(105);
    await expect(list('', page.nextCursor)).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    const other = await createConversation(fixture, 'other-pages');
    await expect(
      fixture.service.operations()['conversation.runtime.files.list']!({
        conversationId: other,
        __requestUserId: 7,
        path: 'reports',
        cursor: page.nextCursor
      })
    ).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    await writeFile(join(filesDirectory, 'reports', 'added.txt'), '2');
    await rootFiles(fixture.store, conversationId, true);
    await expect(list('reports', page.nextCursor)).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    await fixture.service.dispose();
  });
  it('refreshes disk changes on explicit list without rewriting unchanged projections', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const target = join(paths.filesDirectory, 'draft.txt');
    const list = () =>
      fixture.service.operations()['conversation.runtime.files.list']!({
        conversationId,
        __requestUserId: 7
      });
    await writeFile(target, 'draft');
    const first = (await list()) as { files: { id: string }[] };
    expect(first.files).toMatchObject([{ relativePath: 'draft.txt', size: 5 }]);
    const changes = () => fixture.database.raw.prepare('SELECT total_changes() AS n').get();
    const before = changes();
    const original = fixture.store.publishedFiles(7, conversationId)[0];
    await expect(list()).resolves.toEqual(first);
    expect(fixture.store.publishedFiles(7, conversationId)[0]).toBe(original);
    expect(changes()).toEqual(before);
    await writeFile(target, 'revised');
    await expect(list()).resolves.toMatchObject({ files: [{ id: first.files[0]!.id, size: 7 }] });
    await expect(
      fixture.service.operations()['conversation.runtime.file.delete']!({
        conversationId,
        fileId: original!.id,
        expectedRevision: original!.deleteRevision,
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    expect(await readFile(target, 'utf8')).toBe('revised');
    await rm(target);
    await expect(list()).resolves.toEqual({ files: [] });
    await fixture.service.dispose();
  });
  it('enforces the single upload limit without deleting existing files', async () => {
    const fixture = await fileFixture({ maxStorageBytes: 8, maxUploadBytes: 4 });
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    await expect(
      operations['conversation.runtime.files.upload.create']!({
        conversationId,
        clientRequestId: 'too-large',
        name: 'large.bin',
        size: 5,
        mimeType: 'application/octet-stream',
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_QUOTA_EXCEEDED');

    const created = (await operations['conversation.runtime.files.upload.create']!({
      conversationId,
      clientRequestId: 'fits',
      name: 'small.bin',
      size: 4,
      mimeType: 'application/octet-stream',
      __requestUserId: 7
    })) as { upload: { uploadId: string } };
    await sendConversationUploadBody(
      fixture.service,
      {
        conversationId,
        uploadId: created.upload.uploadId,
        __requestUserId: 7
      },
      Buffer.from('1234')
    );
    await operations['conversation.runtime.files.upload.complete']!({
      conversationId,
      uploadId: created.upload.uploadId,
      __requestUserId: 7
    });
    await expect(
      operations['conversation.runtime.files.upload.create']!({
        conversationId,
        clientRequestId: 'over-total',
        name: 'other.bin',
        size: 5,
        mimeType: 'application/octet-stream',
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_QUOTA_EXCEEDED');
    const paths = fixture.store.pathsForConversation(7, conversationId);
    await expect(readFile(join(paths.filesDirectory, 'small.bin'), 'utf8')).resolves.toBe('1234');
  });
  it('refuses a cached nested output after its parent is replaced by a directory link', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const nested = join(paths.filesDirectory, 'reports');
    await mkdir(nested);
    const original = join(nested, 'result.txt');
    await writeFile(original, 'inside');
    const {
      files: [file]
    } = await fixture.store.filePage(7, { conversationId, path: 'reports' });
    const other = join(fixture.directory, 'result.txt');
    await writeFile(other, 'secret');
    const stamp = (await lstat(original)).mtime;
    await utimes(other, stamp, stamp);
    await rm(nested, { recursive: true });
    await symlink(fixture.directory, nested, 'dir');
    await expect(
      fixture.service.operations()['conversation.runtime.file.read']!({
        conversationId,
        fileId: file!.id,
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_FILE_INVALID');
    await expect(
      fixture.store.deleteFile(7, conversationId, file!.id, file!.deleteRevision!, Date.now())
    ).rejects.toThrow('CONVERSATION_FILE_INVALID');
    expect(await readFile(other, 'utf8')).toBe('secret');
    await fixture.service.dispose();
  });
  it('rejects symlink targets and cross-user file access', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const outside = join(fixture.directory, 'outside.txt');
    await writeFile(outside, 'outside');
    await symlink(outside, join(paths.filesDirectory, 'escape.txt'));

    await expect(
      fixture.service.operations()['conversation.runtime.files.upload.create']!({
        conversationId,
        clientRequestId: 'escape',
        name: 'escape.txt',
        size: 1,
        mimeType: 'text/plain',
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_FILE_INVALID');
    await expect(
      fixture.service.operations()['conversation.runtime.files.list']!({
        conversationId,
        __requestUserId: 8
      })
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');

    const hardlinkSource = join(fixture.directory, 'hardlink-source.txt');
    await writeFile(hardlinkSource, 'shared inode');
    const projectedPath = join(paths.filesDirectory, 'projected.txt');
    await rm(join(paths.filesDirectory, 'escape.txt'));
    await writeFile(projectedPath, 'projected');
    const [projected] = await rootFiles(fixture.store, conversationId, true);
    await rm(projectedPath);
    await symlink(outside, projectedPath);
    await expect(
      fixture.service.operations()['conversation.runtime.file.read']!({
        conversationId,
        fileId: projected!.id,
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_FILE_INVALID');
    await rm(projectedPath);
    await link(hardlinkSource, projectedPath);
    await expect(
      fixture.service.operations()['conversation.runtime.file.read']!({
        conversationId,
        fileId: projected!.id,
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_FILE_INVALID');

    await link(hardlinkSource, join(paths.filesDirectory, 'hardlink.txt'));
    await expect(rootFiles(fixture.store, conversationId, true)).rejects.toThrow(
      'CONVERSATION_FILE_INVALID'
    );
  });
  it('skips total storage accounting and starts with a lazy file view without project quotas', async () => {
    const fixture = await fileFixture({
      maxStorageBytes: 4,
      maxUploadBytes: 4
    });
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'too-large.txt'), '12345');

    const scan = vi.spyOn(ConversationFileView.prototype, 'page');
    try {
      await fixture.store.rebuildConversationIndex();
      expect(scan).not.toHaveBeenCalled();
      const [first, second] = await Promise.all([
        rootFiles(fixture.store, conversationId),
        rootFiles(fixture.store, conversationId)
      ]);
      expect(first).toMatchObject([{ relativePath: 'too-large.txt', size: 5 }]);
      expect(second).toEqual(first);
      expect(scan).toHaveBeenCalledOnce();
      const operations = fixture.service.operations();
      const context = { conversationId, __requestUserId: 7 };
      const file = { name: 'more.txt', size: 1, mimeType: 'text/plain' };
      await expect(
        operations['conversation.runtime.files.upload.preflight']!({ ...context, files: [file] })
      ).resolves.toMatchObject({ files: [{ status: 'READY' }] });
      const { upload } = (await operations['conversation.runtime.files.upload.create']!({
        ...context,
        ...file,
        clientRequestId: 'over-storage'
      })) as { upload: { uploadId: string } };
      const control = { ...context, uploadId: upload.uploadId };
      await sendConversationUploadBody(fixture.service, control, Buffer.from('x'));
      await operations['conversation.runtime.files.upload.complete']!(control);
      expect(await readFile(join(paths.filesDirectory, file.name), 'utf8')).toBe('x');
      expect(fixture.store.requireConversation(7, conversationId).quota.usedBytes).toBe(0);
      expect(scan).toHaveBeenCalledTimes(1);
    } finally {
      scan.mockRestore();
    }
  });
  it('projects generated files and rebuilds active conversations without stale Run or upload state', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);

    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-restart',
      prompt: 'Create files.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    await mkdir(join(paths.filesDirectory, 'nested'), { recursive: true });
    await mkdir(join(paths.filesDirectory, 'tmp'), { recursive: true });
    await writeFile(join(paths.filesDirectory, 'notes.md'), 'notes');
    await writeFile(join(paths.filesDirectory, 'nested', 'data.json'), '{}');
    await writeFile(join(paths.filesDirectory, 'report.txt'), 'report');
    await writeFile(join(paths.filesDirectory, 'tmp', 'progress.txt'), 'persistent progress');
    fixture.pending.complete({ status: 'SUCCEEDED', completedAt: 3_000 });

    await vi.waitFor(async () => {
      const projected = (await fixture.service.operations()['conversation.runtime.files.list']!({
        conversationId,
        __requestUserId: 7
      })) as { files: Array<{ id: string; category: string; relativePath: string }> };
      expect(projected.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ category: 'FILE', relativePath: 'notes.md' }),

          expect.objectContaining({ category: 'FILE', relativePath: 'report.txt' })
        ])
      );
    });
    for (const relativePath of ['nested/data.json', 'tmp/progress.txt'])
      await expect(
        fixture.service.operations()['conversation.runtime.files.list']!({
          conversationId,
          path: relativePath.split('/')[0],
          __requestUserId: 7
        })
      ).resolves.toMatchObject({ files: [{ category: 'FILE', relativePath }] });
    const beforeRestart = fixture.store.publishedFiles(7, conversationId);
    const stableIds = new Map(
      beforeRestart.map((file) => [`${file.category}:${file.relativePath}`, file.id])
    );
    await writeFile(join(paths.temporaryRootDirectory, '.abandoned-upload.upload'), 'partial');
    await mkdir(join(paths.temporaryRootDirectory, 'run-abandoned'), { recursive: true });
    await writeFile(join(paths.temporaryRootDirectory, 'run-abandoned', 'partial.txt'), 'partial');

    const restarted = new ConversationStore({
      dataDirectory: join(fixture.directory, 'data'),
      rootDirectory: join(fixture.directory, 'data', 'hosted'),
      nodeId: 'node-1',
      database: fixture.database
    });
    await restarted.initialize();
    await restarted.rebuildConversationIndex();

    expect(restarted.requireConversation(7, conversationId).status).toBe('ACTIVE');
    expect(restarted.findMessage(7, conversationId, 'message-restart')).toMatchObject({
      status: 'SUCCEEDED'
    });
    expect(restarted.publishedFiles(7, conversationId)).toEqual([]);
    await rootFiles(restarted, conversationId);
    for (const path of ['nested', 'tmp']) await restarted.filePage(7, { conversationId, path });
    const afterRestart = restarted.publishedFiles(7, conversationId);
    expect(afterRestart).toHaveLength(4);
    for (const file of afterRestart)
      expect(file.id).toBe(stableIds.get(`${file.category}:${file.relativePath}`));
    await expect(
      lstat(join(paths.temporaryRootDirectory, '.abandoned-upload.upload'))
    ).rejects.toMatchObject({
      code: 'ENOENT'
    });
    await expect(lstat(join(paths.temporaryRootDirectory, 'run-abandoned'))).rejects.toMatchObject({
      code: 'ENOENT'
    });
    await expect(readFile(join(paths.filesDirectory, 'report.txt'), 'utf8')).resolves.toBe(
      'report'
    );
    await expect(readFile(join(paths.filesDirectory, 'tmp', 'progress.txt'), 'utf8')).resolves.toBe(
      'persistent progress'
    );
  });
  it('waits for terminal file reconciliation before permanently deleting an active conversation', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'delete-running',
      prompt: 'Finish before deletion.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    let releaseReconciliation!: () => void;
    const reconciliationGate = new Promise<void>((resolve) => {
      releaseReconciliation = resolve;
    });
    const reconcile = vi
      .spyOn(fixture.store, 'invalidateFilePages')
      .mockImplementation(async () => {
        await reconciliationGate;
      });
    const permanentDelete = vi.spyOn(fixture.store, 'permanentDeleteConversation');
    const deletion = fixture.service.operations()['conversation.runtime.delete']!({
      conversationId,
      __requestUserId: 7
    });
    fixture.pending.complete({ status: 'INTERRUPTED', completedAt: 3_000 });

    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledOnce());
    expect(permanentDelete).not.toHaveBeenCalled();
    releaseReconciliation();
    await expect(deletion).resolves.toMatchObject({
      deletedConversationId: conversationId
    });
    expect(permanentDelete).toHaveBeenCalledWith(conversationId);
  });
  it('waits for a pending message start and cancels its Run before permanent deletion', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    let reportRunStart!: () => void;
    let releaseRunStart!: () => void;
    const runStartEntered = new Promise<void>((resolve) => {
      reportRunStart = resolve;
    });
    const runStartReleased = new Promise<void>((resolve) => {
      releaseRunStart = resolve;
    });
    fixture.runtime.startRun.mockImplementationOnce(async () => {
      reportRunStart();
      await runStartReleased;
      return fixture.pending.handle;
    });

    const message = fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'delete-pending-start',
      prompt: 'Start before deletion.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    await runStartEntered;
    const deletion = fixture.service.operations()['conversation.runtime.delete']!({
      conversationId,
      __requestUserId: 7
    });
    releaseRunStart();
    await expect(message).resolves.toMatchObject({
      run: { id: 'run-1', status: 'RUNNING' }
    });

    await vi.waitFor(() => expect(fixture.pending.handle.cancel).toHaveBeenCalledOnce());
    fixture.pending.complete({ status: 'INTERRUPTED', completedAt: 3_000 });
    await expect(deletion).resolves.toEqual({ deletedConversationId: conversationId });
  });
  it('excludes conversations from maintenance cleanup while user deletion releases runtime state', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    fixture.pending.complete({ status: 'SUCCEEDED', completedAt: 2_500 });
    let enterRelease!: () => void;
    let releaseRuntime!: () => void;
    const releaseEntered = new Promise<void>((resolve) => {
      enterRelease = resolve;
    });
    const releaseGate = new Promise<void>((resolve) => {
      releaseRuntime = resolve;
    });
    fixture.runtime.releaseSession.mockImplementation(async () => {
      enterRelease();
      await releaseGate;
    });
    const deletion = fixture.service.operations()['conversation.runtime.delete']!({
      conversationId,
      __requestUserId: 7
    });
    await releaseEntered;
    const cleanupDuringDelete = fixture.service.beginConversationCleanup(conversationId);
    cleanupDuringDelete?.();
    releaseRuntime();
    await deletion;
    expect(cleanupDuringDelete).toBeUndefined();
  });
  it('permanently deletes the entire environment and exposes no restore operation', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'keep.txt'), 'keep');

    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'tmp-run',
      prompt: 'Run.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    const runInput = fixture.runtime.startRun.mock.calls[0]![0];
    await writeFile(join(runInput.temporaryDirectory, 'temporary.txt'), 'temporary');
    fixture.pending.complete({ status: 'FAILED', completedAt: 3_000 });
    let releaseDisable: (() => void) | undefined;
    await vi.waitFor(async () => {
      await expect(
        readFile(join(runInput.temporaryDirectory, 'temporary.txt'), 'utf8')
      ).resolves.toBe('temporary');
      releaseDisable = fixture.service.prepareForDisable();
      expect(releaseDisable).toBeTypeOf('function');
    });
    releaseDisable!();

    const deleted = await fixture.service.operations()['conversation.runtime.delete']!({
      conversationId,
      __requestUserId: 7
    });
    expect(deleted).toEqual({ deletedConversationId: conversationId });
    await expect(lstat(paths.conversationDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(runInput.temporaryDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      fixture.database.raw
        .prepare('SELECT id FROM hosted_conversations WHERE id=?')
        .get(conversationId)
    ).toBeUndefined();
    expect(fixture.service.operations()).not.toHaveProperty('conversation.runtime.restore');
    expect(() =>
      fixture.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'blocked',
        prompt: 'Blocked.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      })
    ).toThrow('CONVERSATION_NOT_AUTHORIZED');
    await expect(readFile(join(paths.filesDirectory, 'keep.txt'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT'
    });
  });
  it('authorizes Hosted image reads before returning a cached preview', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const runId = `native-history:conversation:${conversationId}`;
    const sourceBytes = await sharp({
      create: { width: 640, height: 480, channels: 3, background: { r: 30, g: 80, b: 130 } }
    })
      .png()
      .toBuffer();
    const source = {
      name: 'generated.png',
      mime: 'image/png',
      dataBase64: sourceBytes.toString('base64')
    };
    const original = { ...source };
    fixture.readImage.mockResolvedValue(source);
    const operation = fixture.service.operations()['conversation.runtime.image.read']!;
    const request = {
      conversationId,
      runId,
      imageRef: 'file:session%3Agenerated.png',
      __requestUserId: 7
    };
    const preview = { maxWidth: 320, maxHeight: 240 };

    const detail = (await operation(request)) as { image: typeof source };
    expect(detail.image).toBe(source);
    expect(source).toEqual(original);

    const resized = (await operation({ ...request, preview })) as {
      image: { mime: string; dataBase64: string; resized: boolean };
    };
    expect(resized.image.mime).toBe('image/webp');
    expect(resized.image.resized).toBe(true);
    expect(await sharp(Buffer.from(resized.image.dataBase64, 'base64')).metadata()).toMatchObject({
      format: 'webp',
      width: 320,
      height: 240
    });
    expect(fixture.readImage).toHaveBeenCalledTimes(2);
    expect(source).toEqual(original);

    fixture.readImage.mockResolvedValueOnce(undefined);
    await expect(operation({ ...request, preview })).rejects.toThrow('RUN_IMAGE_NOT_FOUND');
    expect(fixture.readImage).toHaveBeenCalledTimes(3);
    await expect(
      operation({ ...request, runId: 'native-history:conversation:other', preview })
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    expect(fixture.readImage).toHaveBeenCalledTimes(3);
    await fixture.service.dispose();
  });
  it('reads linked files from current conversation mounts without a directory publication', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const manifest = fixture.store.requireConversation(7, conversationId);
    const paths = fixture.store.pathsForManifest(manifest);
    const scratch = await fixture.store.prepareScratch(manifest);
    const images = '.mar/agent/sessions/' + manifest.sessionId + '/generated_images';
    await mkdir(join(paths.homeDirectory, images), { recursive: true });
    const operations = fixture.service.operations();
    const read = operations['conversation.runtime.file.read']!;
    const base = { conversationId, __requestUserId: 7 };
    try {
      for (const [path, dir] of [
        ['/workspace/files/a.txt', paths.filesDirectory],
        ['/tmp/a.txt', scratch.temporaryDirectory],
        ['/workspace/scratch/a.txt', scratch.scratchDirectory],
        ['/home/mar/' + images + '/a.txt', join(paths.homeDirectory, images)],
        ['/home/mar/a.txt', paths.sandboxHomeDirectory]
      ] as const) {
        await writeFile(join(dir, 'a.txt'), path);
        await expect(read({ ...base, path })).resolves.toMatchObject({
          bytes: Buffer.from(path),
          file: { logicalPath: path }
        });
        await expect(
          operations['conversation.runtime.file.describe']!({ ...base, path })
        ).resolves.toMatchObject({ logicalPath: path, displayName: 'a.txt' });
      }
      for (const path of [
        '/workspace',
        '/workspace/files',
        '/workspace/scratch',
        '/workspace/output',
        '/workspace/inbox',
        '/tmp',
        '/home/mar',
        '/home/mar/' + images
      ])
        await expect(
          operations['conversation.runtime.file.describe']!({ ...base, path })
        ).rejects.toThrow('FILE_IS_DIRECTORY');
      await expect(
        read({ ...base, path: '/home/mar/.mar/agent/sessions/other/generated_images' })
      ).rejects.toThrow('CONVERSATION_FILE_NOT_FOUND');
      for (const path of ['a.txt', 'files/a.txt', 'output/a.txt', 'inbox/a.txt'])
        await expect(read({ ...base, path })).resolves.toMatchObject({
          bytes: Buffer.from('/workspace/files/a.txt')
        });
      expect(fixture.store.publishedFiles(7, conversationId)).toEqual([]);
      await writeFile(join(scratch.temporaryDirectory, 'a.txt'), 'changed');
      await expect(read({ ...base, path: '/tmp/a.txt' })).resolves.toMatchObject({
        bytes: Buffer.from('changed')
      });
      const target = { ...base, path: '/tmp/a.txt' };
      const { grant } = (await operations['conversation.runtime.file.stream.prepare']!({
        ...target,
        range: { offset: 1, length: 3 }
      })) as { grant: string };
      const stream = await openConversationFileStream(
        fixture.service,
        'conversation-file-download',
        grant
      );
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream.body) chunks.push(chunk);
      await stream.body.endWrite();
      await stream.done;
      expect(Buffer.concat(chunks).toString()).toBe('han');
      await symlink(paths.filesDirectory, join(scratch.temporaryDirectory, 'redirect'));
      await link(join(paths.filesDirectory, 'a.txt'), join(scratch.temporaryDirectory, 'hard'));
      for (const path of [
        '/tmp/redirect/a.txt',
        '/tmp/hard',
        '/etc/passwd',
        '/workspace/files/AGENTS.md',
        '/home/mar/.mar/agent/sessions/other/generated_images/a.txt',
        '/home/mar/.mar/private',
        '/workspace/private',
        '/tmp/../private'
      ])
        await expect(read({ ...base, path })).rejects.toThrow();
      await expect(read({ ...base, path: '/tmp/a.txt', __requestUserId: 8 })).rejects.toThrow();
      await rm(scratch.temporaryDirectory, { recursive: true });
      await expect(read({ ...base, path: '/tmp/a.txt' })).rejects.toThrow(
        'CONVERSATION_FILE_NOT_FOUND'
      );
      await expect(lstat(scratch.temporaryDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fixture.service.dispose();
    }
  });
  it('binds a grant to the path, not the existence, size or timestamps of the file at issue', async () => {
    const fixture = await fileFixture();
    try {
      const conversationId = await createConversation(fixture);
      const { filesDirectory } = fixture.store.pathsForConversation(7, conversationId);
      const path = join(filesDirectory, 'current.txt');
      const ops = fixture.service.operations();
      const target = { conversationId, __requestUserId: 7, path: 'files/current.txt' };
      const future = new Date(Date.now() + 60000);
      for (const content of ['first', 'other', 'different length', '']) {
        const { grant } = (await ops['conversation.runtime.file.stream.prepare']!(target)) as {
          grant: string;
        };
        const next = path + '.tmp';
        await writeFile(next, content);
        await utimes(next, future, future);
        await rename(next, path);
        const stream = await openConversationFileStream(
          fixture.service,
          'conversation-file-download',
          grant
        );
        const chunks: Uint8Array[] = [];
        for await (const chunk of stream.body) chunks.push(chunk);
        await stream.body.endWrite();
        await stream.done;
        expect(Buffer.concat(chunks).toString()).toBe(content);
      }
    } finally {
      await fixture.service.dispose();
    }
  });
  it('keeps literal filename whitespace and distinguishes temporary, persistent and legacy paths', async () => {
    const fixture = await fileFixture();
    try {
      const conversationId = await createConversation(fixture);
      const manifest = fixture.store.requireConversation(7, conversationId);
      const { filesDirectory } = fixture.store.pathsForManifest(manifest);
      const { scratchDirectory } = await fixture.store.prepareScratch(manifest);
      const name = ' chart + 1.png';
      await writeFile(join(filesDirectory, name), 'persist');
      await writeFile(join(scratchDirectory, name), 'scratch');
      await mkdir(join(filesDirectory, 'previous-output-2'));
      await writeFile(join(filesDirectory, 'previous-output-2', name), 'old');
      const read = fixture.service.operations()['conversation.runtime.file.read']!;
      const target = { conversationId, __requestUserId: 7 };
      await expect(read({ ...target, path: 'output/' + name })).rejects.toThrow(
        'CONVERSATION_FILE_NOT_FOUND'
      );
      for (const [path, content] of [
        ['/projects/files-template/scratch/' + name, 'scratch'],
        ['/projects/files-template/files/' + name, 'persist'],
        ['files/' + name, 'persist']
      ] as const) {
        await expect(read({ ...target, path })).resolves.toMatchObject({
          bytes: Buffer.from(content),
          file: { logicalPath: path, displayName: name, relativePath: name }
        });
      }
    } finally {
      await fixture.service.dispose();
    }
  });
  it('reads previews and the original from the same current ImageGen path without publishing it', async () => {
    const fixture = await fileFixture();
    try {
      const conversationId = await createConversation(fixture);
      const manifest = fixture.store.requireConversation(7, conversationId);
      const paths = fixture.store.pathsForManifest(manifest);
      const directory = '.mar/agent/sessions/' + manifest.sessionId + '/generated_images';
      const name = 'plot #1+2.png';
      const image = join(paths.homeDirectory, directory, name);
      await mkdir(join(paths.homeDirectory, directory), { recursive: true });
      const bytes = await sharp({
        create: { width: 3200, height: 800, channels: 3, background: 'blue' }
      })
        .png()
        .toBuffer();
      await writeFile(image, bytes);
      const request = {
        conversationId,
        __requestUserId: 7,
        path: '/home/mar/' + directory + '/' + name
      };
      const read = fixture.service.operations()['conversation.runtime.file.read']!;
      for (const [maxWidth, maxHeight] of [
        [320, 240],
        [2560, 2560]
      ] as const) {
        const { image: preview } = (await read({
          ...request,
          preview: { maxWidth, maxHeight }
        })) as { image: { dataBase64: string; resized: boolean } };
        expect(preview.resized).toBe(true);
        expect(await sharp(Buffer.from(preview.dataBase64, 'base64')).metadata()).toMatchObject({
          width: maxWidth,
          height: maxWidth / 4
        });
      }
      await expect(read(request)).resolves.toMatchObject({ bytes });
      const small = await sharp(bytes).resize(48).png().toBuffer();
      await writeFile(image, small);
      await expect(
        read({ ...request, preview: { maxWidth: 2560, maxHeight: 2560 } })
      ).resolves.toMatchObject({ image: { resized: false } });
      await expect(read(request)).resolves.toMatchObject({ bytes: small });
      expect(fixture.store.publishedFiles(7, conversationId)).toEqual([]);
    } finally {
      await fixture.service.dispose();
    }
  });
  it('revalidates a Hosted file projection before returning a cached preview', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const target = join(paths.filesDirectory, 'preview.png');
    const source = await sharp({
      create: { width: 640, height: 480, channels: 3, background: { r: 195, g: 70, b: 40 } }
    })
      .png()
      .toBuffer();
    await writeFile(target, source);
    const [projected] = await rootFiles(fixture.store, conversationId, true);
    expect(projected).toBeDefined();

    const operation = fixture.service.operations()['conversation.runtime.file.read']!;
    const input = {
      conversationId,
      fileId: projected!.id,
      preview: { maxWidth: 320, maxHeight: 240 },
      __requestUserId: 7
    };
    const result = (await operation(input)) as {
      image: { mime: string; dataBase64: string; resized: boolean };
    };

    expect(result.image.mime).toBe('image/webp');
    expect(result.image.resized).toBe(true);
    expect(await sharp(Buffer.from(result.image.dataBase64, 'base64')).metadata()).toMatchObject({
      width: 320,
      height: 240
    });
    expect(await readFile(target)).toEqual(source);

    await rm(target);
    await rootFiles(fixture.store, conversationId, true);
    await expect(operation(input)).rejects.toThrow('CONVERSATION_FILE_NOT_FOUND');
    await fixture.service.dispose();
  });
  it('applies the GIF preview limit to the actual Hosted file size without blocking original reads', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const target = join(paths.filesDirectory, 'animation.gif');
    const bytes = Buffer.from('GIF89a');
    await writeFile(target, bytes);
    const [projected] = await rootFiles(fixture.store, conversationId, true);
    const read = fixture.service.operations()['conversation.runtime.file.read']!;
    const input = { conversationId, fileId: projected!.id, __requestUserId: 7 };
    const preview = { originalGif: true };
    // Image previews read the complete image regardless of the optional Range fields.
    await expect(read({ ...input, preview, offset: bytes.length + 1, limit: 1 })).resolves.toEqual({
      image: { mime: 'image/gif', dataBase64: bytes.toString('base64'), resized: false }
    });
    await truncate(target, 5 * 1024 * 1024 + 1);
    await expect(read({ ...input, preview })).rejects.toThrow('IMAGE_PREVIEW_TOO_LARGE');
    await expect(read({ ...input, limit: bytes.length })).resolves.toMatchObject({
      bytes: bytes
    });
    await fixture.service.dispose();
  });
});
