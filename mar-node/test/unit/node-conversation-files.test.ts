import {
  directories,
  model,
  fileFixture,
  createConversation,
  rootFiles
} from './support/node-conversation-files-fixture.js';
import * as help from '../../src/hosting/conversation-help.js';
import { execFileSync } from 'node:child_process';
import { parseComposerTags, composerVisibleText } from '@myagentroam/protocol';
import { ConversationWatch } from '../../src/hosting/conversation-watch.js';
import { readConversationPreferences } from '../../src/hosting/conversation-preferences.js';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  openConversationFileStream,
  openConversationUploadBody,
  sendConversationUploadBody
} from '../support/conversation-upload-stream.js';

describe('Node hosted conversation files', () => {
  it.each([true, false])(
    'projects the current Chat environment outside user content, with Help=%s',
    async (available) => {
      const fixture = await fileFixture();
      const conversationId = await createConversation(fixture);
      const mount = {
        physicalPath: join(
          fixture.store.pathsForConversation(7, conversationId).homeDirectory,
          'help-fixture'
        ),
        logicalPath: '/mar-help',
        writable: false
      };
      const resolveHelp = vi
        .spyOn(help, 'conversationHelp')
        .mockResolvedValueOnce(available ? mount : undefined);
      try {
        await fixture.service.operations()['conversation.runtime.message']!({
          conversationId,
          clientMessageId: 'with-environment',
          prompt: 'Hello',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModel: model,
          __marAgentModels: [model],
          __conversationWeb: { locale: 'zh-CN', origin: 'https://mar.example:4433' }
        });
        const input = fixture.runtime.startRun.mock.calls[0]![0];
        expect(resolveHelp).toHaveBeenCalledWith('zh-CN');
        expect(input.systemInstruction).toContain('https://mar.example:4433');
        expect(input.systemInstruction).toContain('MyAgentRoam (MAR) interface mode: Chat');
        expect(input.userPrompt).toBe('Hello');
        expect(input.helpDirectory).toBe(available ? mount.physicalPath : undefined);
        expect(input.pathMounts.filter((item) => item.logicalPath === '/mar-help')).toEqual(
          available ? [mount] : []
        );
        expect(await rootFiles(fixture.store, conversationId)).toEqual([]);
      } finally {
        resolveHelp.mockRestore();
      }
    }
  );
  it('indexes only safe files in this conversation and retires search snapshots independently of directory pages', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    try {
      const root = fixture.store.pathsForConversation(7, conversationId).filesDirectory;
      await mkdir(join(root, 'notes'));
      await writeFile(join(root, 'notes', 'report.txt'), 'ok');
      await writeFile(join(root, 'AGENTS.md'), 'private');
      await symlink(root, join(root, 'notes-link'));
      await writeFile(join(root, 'original'), 'ok');
      await link(join(root, 'original'), join(root, 'notes-hard'));
      const search = (query: string, user = 7) =>
        fixture.store.filePage(user, { conversationId, view: 'search', query });
      await expect(search('notes', 8)).rejects.toThrow();
      expect(await search('notes')).toEqual({
        files: [],
        matches: {
          entries: [
            { path: 'notes', name: 'notes', kind: 'DIRECTORY' },
            { path: 'notes/report.txt', name: 'report.txt', kind: 'FILE' }
          ],
          truncated: false
        }
      });
      expect((await search('AGENTS')).matches?.entries).toEqual([]);
      await writeFile(join(root, 'later.txt'), 'ok');
      expect((await search('later')).matches?.entries).toEqual([]);
      await fixture.store.invalidateFilePages(7, conversationId);
      expect((await search('later')).matches?.entries).toHaveLength(1);
      for (let i = 0; i < 12; i++) await writeFile(join(root, 'sample' + i), '');
      await fixture.store.invalidateFilePages(7, conversationId);
      const result = await search('sample');
      expect(result.matches?.entries).toHaveLength(10);
      expect(result.matches?.truncated).toBe(true);
    } finally {
      await fixture.service.dispose();
      fixture.database.close();
    }
  });
  it('reads a standalone conversation site without a Watch and resolves the current file', async () => {
    const fixture = await fileFixture();
    try {
      const conversationId = await createConversation(fixture);
      const root = fixture.store.pathsForConversation(7, conversationId).filesDirectory;
      const op = fixture.service.operations()['conversation.runtime.html.read']!;
      const read = (path: string, userId = 7) =>
        op({
          previewId: 'site-preview',
          conversationId,
          __requestUserId: userId,
          path,
          offset: 0,
          limit: 128
        });
      await expect(read('app.js')).rejects.toThrow('CONVERSATION_FILE_NOT_FOUND');
      await writeFile(join(root, 'app.js'), 'restored');
      await expect(read('app.js')).resolves.toMatchObject({ bytes: Buffer.from('restored') });
      await expect(read('app.js', 8)).rejects.toThrow();
      await expect(read('AGENTS.md')).rejects.toThrow();
      await expect(read('../private')).rejects.toThrow();
    } finally {
      fixture.database.close();
    }
  });
  it('serves granted HTML, observes shell writes and atomic replacement, then releases the preview', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const root = fixture.store.pathsForConversation(7, conversationId).filesDirectory;
    await writeFile(join(root, 'index.html'), '<title>Test</title>');
    await writeFile(join(root, 'app.js'), 'initial');
    const operations = fixture.service.operations();
    const preview = { conversationId, previewId: 'preview-123', __requestUserId: 7 };
    const changes = () => operations['conversation.runtime.html.preview']!(preview);
    const read = (path: string, offset = 0) =>
      operations['conversation.runtime.html.read']!({
        ...preview,
        path,
        offset,
        limit: 1024,
        extra: true
      }) as Promise<{ bytes: Uint8Array; size: number }>;
    try {
      const first = await read('index.html');
      const parts = [first.bytes];
      for (let offset = first.bytes.length; offset < first.size; offset += 1024)
        parts.push((await read('index.html', offset)).bytes);
      const html = Buffer.concat(parts).toString();
      expect(html).toContain('mar-html-preview');
      expect(html).toContain('<title>Test</title>');
      expect(Buffer.from((await read('app.js')).bytes).toString()).toBe('initial');
      // Repeat references do not spend the combined site budget twice.
      await writeFile(join(root, 'big.bin'), 'x');
      await truncate(join(root, 'big.bin'), 9 * 1024 * 1024);
      await read('big.bin');
      await read('big.bin');
      await writeFile(join(root, 'over.bin'), 'x');
      await truncate(join(root, 'over.bin'), 8 * 1024 * 1024);
      await expect(read('over.bin')).rejects.toThrow('CONVERSATION_FILE_TOO_LARGE');
      await expect(read('../secret')).rejects.toThrow();
      await expect(read('AGENTS.md')).rejects.toThrow();
      await expect(read('missing.html')).rejects.toThrow('CONVERSATION_FILE_NOT_FOUND');
      const waiting = changes();
      await writeFile(join(root, 'unrelated.txt'), 'ignored');
      execFileSync(
        process.execPath,
        ['-e', "require('node:fs').writeFileSync('app.js','generated')"],
        { cwd: root }
      );
      await expect(waiting).resolves.toEqual({ changed: true });
      const second = { ...preview, previewId: 'preview-456' };
      await operations['conversation.runtime.html.read']!({
        ...second,
        path: 'app.js',
        offset: 0,
        limit: 100
      });
      await writeFile(join(root, 'new.tmp'), 'replacement');
      await rename(join(root, 'new.tmp'), join(root, 'app.js'));
      await expect(operations['conversation.runtime.html.preview']!(second)).resolves.toEqual({
        changed: true
      });
      expect(Buffer.from((await read('app.js')).bytes).toString()).toBe('replacement');
    } finally {
      fixture.database.close();
    }
  });
  it('loads the complete UTF-8 preference file on each run and clears deleted rules', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'conversation-preferences-'));
    directories.push(dir);
    const file = join(dir, 'AGENTS.md');
    const read = () => readConversationPreferences(dir);
    expect(await read()).toBeUndefined();
    const long = '使用简体中文。'.repeat(2000) + 'Final rule';
    await writeFile(file, long);
    expect((await read()) === long).toBe(true);
    await writeFile(file, 'Use examples');
    expect(await read()).toBe('Use examples');
    await writeFile(file, '   ');
    expect(await read()).toBeUndefined();
    await rm(file);
    expect(await read()).toBeUndefined();
    const target = join(dir, 'untrusted');
    await writeFile(target, 'Not preferences');
    await link(target, file);
    expect(await read()).toBeUndefined();
    await rm(file);
    await symlink(target, file);
    expect(await read()).toBeUndefined();
  });
  it('closes write admission and waits for an accepted file delete on repeated disposal', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const remove = vi.spyOn(fixture.store, 'deleteFile').mockImplementation(async () => {
      await gate;
      return [];
    });
    const operations = fixture.service.operations();
    const write = operations['conversation.runtime.file.delete']!({
      conversationId,
      fileId: 'file',
      expectedRevision: 'revision',
      __requestUserId: 7
    });
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
    const closing = fixture.service.dispose();
    expect(fixture.service.dispose()).toBe(closing);
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    try {
      await expect(
        operations['conversation.runtime.files.upload.create']!({
          conversationId,
          clientRequestId: 'late-create',
          name: 'late.txt',
          size: 1,
          mimeType: 'text/plain',
          __requestUserId: 7
        })
      ).rejects.toThrow('CONVERSATION_HOSTING_UNAVAILABLE');
      expect(closed).toBe(false);
    } finally {
      finish();
      await Promise.all([write, closing]);
    }
    expect(closed).toBe(true);
  });
  it('accounts for an upload creation before its first asynchronous preparation completes', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const request = Promise.resolve(
      fixture.service.operations()['conversation.runtime.files.upload.create']!({
        conversationId,
        clientRequestId: 'pending-create',
        name: 'pending.txt',
        size: 1,
        mimeType: 'text/plain',
        __requestUserId: 7
      })
    );
    try {
      expect(fixture.service.isConversationInUse(conversationId)).toBe(true);
      expect(fixture.service.beginConversationCleanup(conversationId)).toBeUndefined();
      await request;
    } finally {
      await request.catch(() => undefined);
      await fixture.service.dispose();
    }
  });
  it('waits for all accepted file writes even when one fails, before deleting a conversation', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    fixture.runtime.releaseSession.mockResolvedValue(undefined);
    let fail!: (error: Error) => void;
    let finish!: () => void;
    const first = new Promise<never>((_, reject) => {
      fail = reject;
    });
    const second = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const removeFile = vi
      .spyOn(fixture.store, 'deleteFile')
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(async () => {
        await second;
        return [];
      });
    const permanent = vi.spyOn(fixture.store, 'permanentDeleteConversation');
    const operations = fixture.service.operations();
    const a = Promise.resolve(
      operations['conversation.runtime.file.delete']!({
        conversationId,
        fileId: 'file-a',
        expectedRevision: 'revision',
        __requestUserId: 7
      })
    ).catch(() => undefined);
    const b = Promise.resolve(
      operations['conversation.runtime.file.delete']!({
        conversationId,
        fileId: 'file-b',
        expectedRevision: 'revision',
        __requestUserId: 7
      })
    );
    await vi.waitFor(() => expect(removeFile).toHaveBeenCalledTimes(2));
    const deletion = Promise.resolve(
      operations['conversation.runtime.delete']!({
        conversationId,
        __requestUserId: 7
      })
    );
    try {
      fail(new Error('WRITE_FAILED'));
      await a;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(permanent).not.toHaveBeenCalled();
      finish();
      await Promise.all([b, deletion]);
      expect(permanent).toHaveBeenCalledOnce();
    } finally {
      finish();
      await Promise.allSettled([a, b, deletion]);
      await fixture.service.dispose();
    }
  });
  it('rejects overlapping upload mutations and preserves a completion accepted before disposal', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    const created = (await operations['conversation.runtime.files.upload.create']!({
      conversationId,
      clientRequestId: 'overlap',
      name: 'overlap.txt',
      size: 3,
      mimeType: 'text/plain',
      __requestUserId: 7
    })) as { upload: { uploadId: string } };
    const input = { conversationId, uploadId: created.upload.uploadId, __requestUserId: 7 };
    const upload = await openConversationUploadBody(fixture.service, input);
    expect((await upload.offsets.next()).value).toBe(0);
    await expect(operations['conversation.runtime.files.upload.cancel']!(input)).rejects.toThrow(
      'CONVERSATION_FILE_CONFLICT'
    );
    await expect(operations['conversation.runtime.files.upload.complete']!(input)).rejects.toThrow(
      'CONVERSATION_FILE_CONFLICT'
    );
    await upload.body.write(Buffer.from('abc'));
    await upload.body.endWrite();
    expect((await upload.offsets.next()).value).toBe(3);
    expect((await upload.offsets.next()).done).toBe(true);
    await upload.done;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const registerFile = fixture.store.registerFile.bind(fixture.store);
    const registration = vi
      .spyOn(fixture.store, 'registerFile')
      .mockImplementation(async (...args) => {
        await gate;
        return registerFile(...args);
      });
    const complete = Promise.resolve(
      operations['conversation.runtime.files.upload.complete']!(input)
    );
    await vi.waitFor(() => expect(registration).toHaveBeenCalledOnce());
    await expect(
      operations['conversation.runtime.files.list']!({ conversationId, __requestUserId: 7 })
    ).resolves.toEqual({ files: [] });
    const closing = fixture.service.dispose();
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    try {
      expect(closed).toBe(false);
    } finally {
      finish();
      await Promise.all([complete, closing]);
    }
    const [file] = fixture.store.publishedFiles(7, conversationId);
    expect(file?.relativePath).toBe('overlap.txt');
    expect(await readFile(fixture.store.filePath(7, file!), 'utf8')).toBe('abc');
    const paths = fixture.store.pathsForConversation(7, conversationId);
    expect(await readdir(paths.filesDirectory)).toEqual(['overlap.txt']);
  });
  it('reopens write admission after a failed permanent deletion and allows a later retry', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    fixture.runtime.releaseSession.mockResolvedValue(undefined);
    vi.spyOn(fixture.store, 'permanentDeleteConversation').mockRejectedValueOnce(
      new Error('DELETE_FAILED')
    );
    const operations = fixture.service.operations();
    const input = { conversationId, __requestUserId: 7 };
    await expect(operations['conversation.runtime.delete']!(input)).rejects.toThrow(
      'DELETE_FAILED'
    );
    await expect(
      operations['conversation.runtime.files.upload.create']!({
        ...input,
        clientRequestId: 'after-failure',
        name: 'retry.txt',
        size: 1,
        mimeType: 'text/plain'
      })
    ).resolves.toMatchObject({ upload: { status: 'UPLOADING' } });
    await expect(operations['conversation.runtime.delete']!(input)).resolves.toEqual({
      deletedConversationId: conversationId
    });
    await fixture.service.dispose();
  });
  it('expires only idle staging after a disconnect, never a writer or a committed upload', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    const { filesDirectory } = fixture.store.pathsForConversation(7, conversationId);
    const create = async (name: string) => {
      const { upload } = (await operations['conversation.runtime.files.upload.create']!({
        conversationId,
        __requestUserId: 7,
        clientRequestId: name,
        name,
        size: 2,
        mimeType: 'text/plain'
      })) as { upload: { uploadId: string } };
      return { conversationId, __requestUserId: 7, uploadId: upload.uploadId };
    };
    const hour = 60 * 60_000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const target = await create('saved.txt');
      const first = await openConversationUploadBody(fixture.service, target);
      expect((await first.offsets.next()).value).toBe(0);
      await first.body.write(Buffer.from('a'));
      expect((await first.offsets.next()).value).toBe(1);
      await vi.advanceTimersByTimeAsync(hour + 1);
      first.receiver.disconnect();
      first.client.disconnect();
      await first.done;
      await vi.advanceTimersByTimeAsync(hour - 1);
      const retry = await openConversationUploadBody(fixture.service, target);
      expect((await retry.offsets.next()).value).toBe(1);
      await vi.advanceTimersByTimeAsync(hour);
      await retry.body.write(Buffer.from('b'));
      await retry.body.endWrite();
      expect((await retry.offsets.next()).value).toBe(2);
      expect((await retry.offsets.next()).done).toBe(true);
      await retry.done;
      await operations['conversation.runtime.files.upload.complete']!(target);

      const abandoned = await create('abandoned.txt');
      await sendConversationUploadBody(fixture.service, abandoned, Buffer.from('cd'));
      await vi.advanceTimersByTimeAsync(hour);
      await vi.waitFor(() =>
        expect(fixture.service.isConversationInUse(conversationId)).toBe(false)
      );
      await expect(
        operations['conversation.runtime.files.upload.complete']!(abandoned)
      ).rejects.toThrow('CONVERSATION_UPLOAD_NOT_FOUND');
      expect(await readdir(filesDirectory)).toEqual(['saved.txt']);
      expect(await readFile(join(filesDirectory, 'saved.txt'), 'utf8')).toBe('ab');
      expect(operations['conversation.runtime.files.upload.status']!(target)).toMatchObject({
        upload: { status: 'COMPLETED' }
      });
    } finally {
      await fixture.service.dispose();
      vi.useRealTimers();
    }
  });
  it.each(['registration', 'file event'] as const)(
    'settles expiry at the commit boundary when %s fails',
    async (failure) => {
      const fixture = await fileFixture();
      const conversationId = await createConversation(fixture);
      const operations = fixture.service.operations();
      const { filesDirectory } = fixture.store.pathsForConversation(7, conversationId);
      const gate = Promise.withResolvers<void>();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { upload } = (await operations['conversation.runtime.files.upload.create']!({
          conversationId,
          __requestUserId: 7,
          clientRequestId: 'commit-boundary',
          name: 'note.txt',
          size: 2,
          mimeType: 'text/plain'
        })) as { upload: { uploadId: string } };
        const target = { conversationId, __requestUserId: 7, uploadId: upload.uploadId };
        await sendConversationUploadBody(fixture.service, target, Buffer.from('ok'));
        const register = fixture.store.registerFile.bind(fixture.store);
        const registration = vi
          .spyOn(fixture.store, 'registerFile')
          .mockImplementationOnce(async (...args) => {
            await gate.promise;
            if (failure === 'registration') throw new Error('REGISTRATION_FAILED');
            const file = await register(...args);
            vi.spyOn(ConversationWatch.prototype, 'publishEvent').mockImplementationOnce(() => {
              throw new Error('EVENT_UNAVAILABLE');
            });
            return file;
          });
        const complete = () => operations['conversation.runtime.files.upload.complete']!(target);
        const result = Promise.resolve(complete());
        await vi.waitFor(() => expect(registration).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(fixture.service.isConversationInUse(conversationId)).toBe(true);
        gate.resolve();
        if (failure === 'registration') {
          await expect(result).rejects.toThrow('REGISTRATION_FAILED');
          await vi.waitFor(() =>
            expect(fixture.service.isConversationInUse(conversationId)).toBe(false)
          );
          expect(await readdir(filesDirectory)).toEqual([]);
          expect(fixture.store.publishedFiles(7, conversationId)).toEqual([]);
        } else {
          const receipt = await result;
          expect(receipt).toMatchObject({ upload: { status: 'COMPLETED' } });
          await expect(complete()).resolves.toEqual(receipt);
          expect(fixture.store.publishedFiles(7, conversationId)).toHaveLength(1);
          expect(await readFile(join(filesDirectory, 'note.txt'), 'utf8')).toBe('ok');
        }
      } finally {
        gate.resolve();
        vi.useRealTimers();
        await fixture.service.dispose();
      }
    }
  );
  it('stages a streamed upload, releases the writer on disconnect and resumes at the Node offset', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    const authorized = { conversationId, __requestUserId: 7 };
    const created = (await operations['conversation.runtime.files.upload.create']!({
      ...authorized,
      clientRequestId: 'stream-upload',
      name: 'stream.bin',
      size: 7,
      mimeType: 'application/octet-stream'
    })) as { upload: { uploadId: string } };
    const target = { ...authorized, uploadId: created.upload.uploadId };

    const prepare = operations['conversation.runtime.files.upload.stream.prepare']!;
    await expect(
      Promise.resolve().then(() => prepare({ ...target, __requestUserId: 8 }))
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    await expect(
      Promise.resolve().then(() => prepare({ ...target, __sourceTemplateId: 'another-template' }))
    ).rejects.toThrow('CONVERSATION_TEMPLATE_CONFLICT');
    const { grant: stale } = (await prepare(target)) as { grant: string };
    expect(fixture.service.consumeFileStream('file-upload', stale)).toBeUndefined();
    fixture.service.clearFileStreamGrants();
    expect(fixture.service.consumeFileStream('conversation-file-upload', stale)).toBeUndefined();

    const first = await openConversationUploadBody(fixture.service, target);
    expect(
      fixture.service.consumeFileStream('conversation-file-upload', first.grant)
    ).toBeUndefined();
    expect((await first.offsets.next()).value).toBe(0);
    await first.body.write(Uint8Array.of(0, 0xff, 10));
    expect((await first.offsets.next()).value).toBe(3);
    await expect(operations['conversation.runtime.files.upload.complete']!(target)).rejects.toThrow(
      'CONVERSATION_FILE_CONFLICT'
    );
    first.receiver.disconnect();
    first.client.disconnect();
    await first.done;
    expect(operations['conversation.runtime.files.upload.status']!(target)).toMatchObject({
      upload: { status: 'UPLOADING', receivedBytes: 3 }
    });
    await expect(operations['conversation.runtime.files.upload.complete']!(target)).rejects.toThrow(
      'CONVERSATION_UPLOAD_INCOMPLETE'
    );
    expect(fixture.store.publishedFiles(7, conversationId)).toEqual([]);

    const retry = await openConversationUploadBody(fixture.service, target);
    expect((await retry.offsets.next()).value).toBe(3);
    await retry.body.write(Uint8Array.of(13, 0, 0x80, 42));
    await retry.body.endWrite();
    expect((await retry.offsets.next()).value).toBe(7);
    expect((await retry.offsets.next()).done).toBe(true);
    expect(await retry.done).toBeUndefined();
    expect(operations['conversation.runtime.files.upload.status']!(target)).toMatchObject({
      upload: { status: 'UPLOADING', receivedBytes: 7 }
    });
    await operations['conversation.runtime.files.upload.complete']!(target);
    const [file] = fixture.store.publishedFiles(7, conversationId);
    expect(await readFile(fixture.store.filePath(7, file!))).toEqual(
      Buffer.from([0, 0xff, 10, 13, 0, 0x80, 42])
    );
    const another = (await operations['conversation.runtime.files.upload.create']!({
      ...authorized,
      clientRequestId: 'stalled-upload',
      name: 'stalled.bin',
      size: 7,
      mimeType: 'application/octet-stream'
    })) as { upload: { uploadId: string } };
    const stalled = await openConversationUploadBody(fixture.service, {
      ...authorized,
      uploadId: another.upload.uploadId
    });
    expect((await stalled.offsets.next()).value).toBe(0);
    await fixture.service.dispose();
    await expect(stalled.offsets.next()).rejects.toThrow('CONVERSATION_HOSTING_UNAVAILABLE');
    await stalled.done;
  });
  it('uploads strict contiguous chunks, projects a stable attachment and reads bounded content', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    await fixture.store.advanceLastActivity(conversationId, 6_000);
    fixture.setNow(1_000);
    const operations = fixture.service.operations();

    await expect(
      operations['conversation.runtime.files.upload.preflight']!({
        conversationId,
        files: [{ name: 'input.txt', size: 6, mimeType: 'text/plain' }],
        __requestUserId: 7
      })
    ).resolves.toEqual({ files: [{ name: 'input.txt', status: 'READY' }] });
    const created = (await operations['conversation.runtime.files.upload.create']!({
      conversationId,
      clientRequestId: 'upload-request-1',
      name: 'input.txt',
      size: 6,
      mimeType: 'text/plain',
      __requestUserId: 7
    })) as { upload: { uploadId: string } };
    const uploadId = created.upload.uploadId;
    const target = { conversationId, uploadId, __requestUserId: 7 };
    const oversized = await openConversationUploadBody(fixture.service, target);
    expect((await oversized.offsets.next()).value).toBe(0);
    await oversized.body.write(Buffer.from('invalid'));
    await expect(oversized.offsets.next()).rejects.toThrow('DIRECT_INTEGRITY_FAILED');
    await oversized.done;
    const stream = await openConversationUploadBody(fixture.service, target);
    expect((await stream.offsets.next()).value).toBe(0);
    await stream.body.write(Buffer.from('abc'));
    expect((await stream.offsets.next()).value).toBe(3);
    await stream.body.write(Buffer.from('def'));
    await stream.body.endWrite();
    expect((await stream.offsets.next()).value).toBe(6);
    expect((await stream.offsets.next()).done).toBe(true);
    await stream.done;
    const completed = (await operations['conversation.runtime.files.upload.complete']!({
      conversationId,
      uploadId,
      __requestUserId: 7
    })) as { upload: { file: { id: string; relativePath: string } } };
    expect(completed.upload.file).toMatchObject({ relativePath: 'input.txt', category: 'FILE' });
    expect(
      fixture.database.raw
        .prepare('SELECT updated_at,last_activity_at FROM hosted_conversations WHERE id=?')
        .get(conversationId)
    ).toEqual({ updated_at: 6_000, last_activity_at: 6_000 });
    const files = await operations['conversation.runtime.files.list']!({
      conversationId,
      __requestUserId: 7
    });
    expect(files).toEqual({ files: [completed.upload.file] });
    expect(
      fixture.database.raw
        .prepare("SELECT name FROM sqlite_master WHERE name='conversation_files'")
        .get()
    ).toBeUndefined();
    await fixture.store.rebuildConversationIndex();
    expect(fixture.store.publishedFiles(7, conversationId)).toEqual([]);
    expect(await rootFiles(fixture.store, conversationId)).toEqual([
      expect.objectContaining({
        id: completed.upload.file.id,
        category: 'FILE',
        relativePath: 'input.txt',
        size: 6
      })
    ]);
    await expect(
      operations['conversation.runtime.file.read']!({
        conversationId,
        fileId: completed.upload.file.id,
        offset: 1,
        limit: 3,
        __requestUserId: 7
      })
    ).resolves.toMatchObject({
      bytes: Buffer.from('bcd'),
      offset: 1,
      nextOffset: 4,
      eof: false
    });

    await operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-with-file',
      prompt: 'Read the attachment.',
      attachmentIds: [completed.upload.file.id],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    expect(fixture.runtime.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        userPrompt: expect.stringContaining('<mar_attachments>'),
        prompt: expect.stringContaining('/workspace/files/input.txt'),
        attachmentIds: [completed.upload.file.id]
      })
    );
  });
  it.each([true, false])(
    'preserves temporary attachment order with image capability=%s',
    async (images) => {
      const fixture = await fileFixture();
      const conversationId = await createConversation(fixture);
      const operations = fixture.service.operations();
      const attachmentIds: string[] = [];
      for (const [name, mimeType] of [
        ['a.wav', 'audio/wav'],
        ['x.txt', 'text/plain'],
        ['i.png', 'image/png'],
        ['v.mp4', 'video/mp4'],
        ['b.wav', 'audio/wav'],
        ['a & b.txt', 'text/plain']
      ] as const) {
        const context = { conversationId, __requestUserId: 7 };
        const {
          upload: { uploadId }
        } = (await operations['conversation.runtime.files.upload.create']!({
          ...context,
          purpose: 'MESSAGE_ATTACHMENT',
          clientRequestId: 'upload-' + attachmentIds.length,
          name,
          mimeType,
          size: 1
        })) as { upload: { uploadId: string } };
        await sendConversationUploadBody(
          fixture.service,
          { ...context, uploadId },
          Buffer.from('x')
        );
        const {
          upload: { file }
        } = (await operations['conversation.runtime.files.upload.complete']!({
          ...context,
          uploadId
        })) as { upload: { file: { id: string } } };
        attachmentIds.push(file.id);
      }
      expect(await rootFiles(fixture.store, conversationId, true)).toEqual([]);
      const selected = {
        ...model,
        inputCapabilities: ['TEXT', 'AUDIO', 'VIDEO', ...(images ? ['IMAGE'] : [])]
      };
      const steer = vi.fn(async (message: { prompt: string; modelText: string }) => ({
        status: 'accepted' as const,
        entry: {
          kind: 'user' as const,
          sequence: 2,
          timestamp: new Date(2000).toISOString(),
          sessionId: 'session-1',
          executionId: 'run-1',
          turnId: 'turn-1',
          text: message.prompt
        }
      }));
      fixture.runtime.startRun.mockResolvedValueOnce({
        ...fixture.pending.handle,
        acceptsImages: images,
        steer
      });
      await operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'mixed',
        prompt: 'inspect',
        attachmentIds,
        __requestUserId: 7,
        __marAgentModel: selected,
        __marAgentModels: [selected]
      });
      const run = fixture.runtime.startRun.mock.calls[0]![0];
      expect(run).not.toHaveProperty('media');
      const names = ['a.wav', 'x.txt', 'i.png', 'v.mp4', 'b.wav', 'a & b.txt'];
      const files = (text: string) =>
        parseComposerTags(text).flatMap((part) =>
          part.kind === 'mar_attachments' ? part.payload.files : []
        );
      expect(composerVisibleText(run.userPrompt)).toBe('inspect');
      expect(files(run.userPrompt).map((file) => file.name)).toEqual(names);
      expect(run.userPrompt).not.toContain('/tmp/');
      expect(files(run.prompt).map((file) => file.path)).toEqual(
        names.map((name, i) => '/tmp/attachments/' + attachmentIds[i] + '/' + name)
      );
      expect(files(run.prompt).map((file) => file.workspacePath)).toEqual(
        files(run.userPrompt).map((file) => file.path)
      );
      await operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'steer-mixed',
        prompt: 'inspect again',
        attachmentIds,
        deliveryIntent: 'REPLACE_CURRENT',
        __requestUserId: 7,
        __marAgentModel: selected,
        __marAgentModels: [selected]
      });
      const appended = steer.mock.calls[0]![0];
      expect(files(appended.prompt)).toEqual(files(run.userPrompt));
      expect(files(appended.modelText)).toEqual(files(run.prompt));
      expect(appended.modelText).toContain('<mar_steer>');
      expect(fixture.runtime.startRun).toHaveBeenCalledOnce();
      const target = { conversationId, fileId: attachmentIds[3], __requestUserId: 7 };
      await expect(
        operations['conversation.runtime.file.describe']!(target)
      ).resolves.toMatchObject({ displayName: 'v.mp4' });
      await expect(operations['conversation.runtime.file.read']!(target)).resolves.toMatchObject({
        bytes: Buffer.from('x')
      });
      await expect(
        operations['conversation.runtime.file.read']!({ ...target, __requestUserId: 8 })
      ).rejects.toThrow();
      await expect(
        operations['conversation.runtime.file.read']!({ ...target, conversationId: 'other' })
      ).rejects.toThrow();
      const tmp = await fixture.store.prepareConversationTemporaryDirectory(7, conversationId);
      expect(await readFile(join(tmp, 'attachments', attachmentIds[0]!, 'a.wav'), 'utf8')).toBe(
        'x'
      );
      await rm(join(tmp, 'attachments', target.fileId!), { recursive: true });
      await expect(operations['conversation.runtime.file.describe']!(target)).rejects.toThrow(
        'CONVERSATION_FILE_NOT_FOUND'
      );
      expect(run.images ?? []).toEqual(
        images ? [{ name: 'i.png', mimeType: 'image/png', dataBase64: 'eA==' }] : []
      );
    }
  );
  it.each([
    ['reports', 'reports (1)'],
    ['a.' + 'x'.repeat(253), 'a.' + 'x'.repeat(249) + ' (1)'],
    ['界'.repeat(83) + '.png', '界'.repeat(82) + ' (1).png'],
    ['notes (0).txt', 'notes (0) (1).txt'],
    ['notes (9007199254740991).txt', 'notes (9007199254740991) (1).txt']
  ] as const)(
    'keeps both entries when a persistent upload collides with %s',
    async (name, expected) => {
      const fixture = await fileFixture();
      const conversationId = await createConversation(fixture);
      const { filesDirectory } = fixture.store.pathsForConversation(7, conversationId);
      const original = join(filesDirectory, name);
      if (name === 'reports') await mkdir(original);
      else await writeFile(original, 'original');
      const operations = fixture.service.operations();
      const context = { conversationId, __requestUserId: 7 };
      const { upload } = (await operations['conversation.runtime.files.upload.create']!({
        ...context,
        clientRequestId: 'collision',
        purpose: 'CONVERSATION_FILE',
        name,
        size: 1,
        mimeType: 'text/plain'
      })) as { upload: { name: string; uploadId: string } };
      expect(upload.name).toBe(expected);
      const control = { ...context, uploadId: upload.uploadId };
      await sendConversationUploadBody(fixture.service, control, Buffer.from('x'));
      await operations['conversation.runtime.files.upload.complete']!(control);
      expect(await readFile(join(filesDirectory, expected), 'utf8')).toBe('x');
      if (name === 'reports') expect(await readdir(original)).toEqual([]);
      else expect(await readFile(original, 'utf8')).toBe('original');
    }
  );
  it('allocates stable suffixes for repeated upload names without overwriting attachments', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    const create = async (clientRequestId: string, name = 'image.png') =>
      (await operations['conversation.runtime.files.upload.create']!({
        conversationId,
        clientRequestId,
        name,
        size: 1,
        mimeType: 'image/png',
        __requestUserId: 7
      })) as {
        readonly upload: {
          readonly uploadId: string;
          readonly name: string;
        };
      };
    const complete = async (uploadId: string) => {
      await sendConversationUploadBody(
        fixture.service,
        { conversationId, uploadId, __requestUserId: 7 },
        Buffer.from('x')
      );
      return (await operations['conversation.runtime.files.upload.complete']!({
        conversationId,
        uploadId,
        __requestUserId: 7
      })) as {
        readonly upload: {
          readonly file: { readonly id: string; readonly relativePath: string };
        };
      };
    };

    const initial = await create('image-initial');
    expect(initial.upload.name).toBe('image.png');
    await complete(initial.upload.uploadId);
    await expect(
      operations['conversation.runtime.files.upload.preflight']!({
        conversationId,
        files: [
          { name: 'image.png', size: 1, mimeType: 'image/png' },
          { name: 'image.png', size: 1, mimeType: 'image/png' }
        ],
        __requestUserId: 7
      })
    ).resolves.toEqual({
      files: [
        { name: 'image.png', status: 'READY' },
        { name: 'image.png', status: 'READY' }
      ]
    });
    await expect(
      operations['conversation.runtime.files.upload.preflight']!({
        conversationId,
        files: [{ name: 'x'.repeat(256), size: 1, mimeType: 'text/plain' }],
        __requestUserId: 7
      })
    ).resolves.toEqual({
      files: [{ name: 'x'.repeat(256), status: 'INVALID_NAME' }]
    });
    const [concurrentRetry, concurrentDuplicate] = await Promise.all([
      create('duplicate-client-request', 'retry.png'),
      create('duplicate-client-request', 'retry.png')
    ]);
    expect(concurrentDuplicate).toEqual(concurrentRetry);

    const [firstDuplicate, secondDuplicate] = await Promise.all([
      create('image-duplicate-1'),
      create('image-duplicate-2')
    ]);
    expect([firstDuplicate.upload.name, secondDuplicate.upload.name].sort()).toEqual([
      'image (1).png',
      'image (2).png'
    ]);
    await expect(create('image-duplicate-1')).resolves.toEqual(firstDuplicate);
    const preferenceUpload = await create('preference-upload', 'AGENTS.md');
    expect(preferenceUpload.upload.name).toBe('AGENTS (1).md');
    const suffixCollision = await create('image-suffix-collision', 'image (1).png');
    expect(suffixCollision.upload.name).toBe('image (3).png');

    const suffixed = [firstDuplicate, secondDuplicate].find(
      (created) => created.upload.name === 'image (1).png'
    );
    expect(suffixed).toBeDefined();
    const completed = await complete(suffixed!.upload.uploadId);
    await operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-with-renamed-file',
      prompt: 'Read the renamed attachment.',
      attachmentIds: [completed.upload.file.id],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    expect(fixture.runtime.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('/workspace/files/image (1).png')
      })
    );
  });
  it('streams the requested range, rejects a short read, and follows the current file at open', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const path = join(paths.filesDirectory, 'download.bin');
    const bytes = Buffer.alloc(640 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    await writeFile(path, bytes);
    const [file] = await rootFiles(fixture.store, conversationId, true);
    const operations = fixture.service.operations();
    const target = { conversationId, fileId: file!.id, __requestUserId: 7 };
    const prepare = operations['conversation.runtime.file.stream.prepare']!;
    const direct = (await prepare({ ...target, __transportId: 'transport-one' })) as {
      grant: string;
    };
    const consume = (binding?: string) =>
      fixture.service.consumeFileStream(
        'conversation-file-download',
        direct.grant,
        binding ? { binding, signal: new AbortController().signal } : undefined
      );
    expect(consume()).toBeUndefined();
    expect(consume('transport-two')).toBeUndefined();
    const accepted = consume('transport-one')!;
    await operations['conversation.runtime.file.stream.revoke']!({
      __requestUserId: 7,
      grant: direct.grant
    });
    const resets: string[] = [];
    await accepted(
      { reset: (code: string) => resets.push(code) } as unknown as Parameters<typeof accepted>[0],
      new AbortController().signal
    );
    expect(resets).toEqual(['RESOURCE_DENIED']);
    expect(consume('transport-one')).toBeUndefined();
    const open = async (extra: Record<string, unknown> = {}) => {
      const { grant } = (await prepare({ ...target, ...extra })) as { grant: string };
      expect(fixture.service.consumeFileStream('file-download', grant)).toBeUndefined();
      const stream = await openConversationFileStream(
        fixture.service,
        'conversation-file-download',
        grant
      );
      expect(
        fixture.service.consumeFileStream('conversation-file-download', grant)
      ).toBeUndefined();
      return stream;
    };
    await expect(
      Promise.resolve().then(() => prepare({ ...target, __requestUserId: 8 }))
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    const bounded = await open({ range: { offset: 15, length: 300_017 } });
    const chunks: Uint8Array[] = [];
    for await (const chunk of bounded.body) chunks.push(chunk);
    await bounded.body.endWrite();
    await bounded.done;
    expect(Buffer.concat(chunks)).toEqual(bytes.subarray(15, 300_032));

    const invalid = await open({ range: { offset: bytes.length, length: 1 } });
    await expect(invalid.body[Symbol.asyncIterator]().next()).rejects.toThrow(
      'CONVERSATION_FILE_RANGE_INVALID'
    );
    await invalid.done;

    const interrupted = await open();
    const iterator = interrupted.body[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    await truncate(path, 400_000);
    await expect(
      (async () => {
        for (;;) if ((await iterator.next()).done) return;
      })()
    ).rejects.toThrow('CONVERSATION_FILE_INVALID');
    await interrupted.done;

    // A range that fits still transfers; the stream does not use filesystem changes as a revision.
    const prefix = await open({ range: { offset: 0, length: 1 } });
    const prefixChunks: Uint8Array[] = [];
    for await (const chunk of prefix.body) prefixChunks.push(chunk);
    await prefix.body.endWrite();
    await prefix.done;
    expect(Buffer.concat(prefixChunks)).toEqual(bytes.subarray(0, 1));

    await rootFiles(fixture.store, conversationId, true);
    const refreshed = await open();
    const current: Uint8Array[] = [];
    for await (const chunk of refreshed.body) current.push(chunk);
    await refreshed.body.endWrite();
    await refreshed.done;
    expect(Buffer.concat(current).equals(bytes.subarray(0, 400_000))).toBe(true);
  });
  it('distinguishes linked folders from extensionless files and unsafe links', async () => {
    const fixture = await fileFixture();
    try {
      const conversationId = await createConversation(fixture);
      const { filesDirectory } = fixture.store.pathsForConversation(7, conversationId);
      await mkdir(join(filesDirectory, 'project.v1'));
      await writeFile(join(filesDirectory, 'Makefile'), 'all:');
      await symlink('project.v1', join(filesDirectory, 'alias'));
      const describe = (path: string) =>
        fixture.service.operations()['conversation.runtime.file.describe']!({
          conversationId,
          path: '/workspace/files/' + path,
          __requestUserId: 7
        });
      await expect(describe('project.v1')).rejects.toThrow('FILE_IS_DIRECTORY');
      await expect(describe('Makefile')).resolves.toMatchObject({ displayName: 'Makefile' });
      await expect(describe('alias')).rejects.toThrow('CONVERSATION_FILE_INVALID');
    } finally {
      await fixture.service.dispose();
    }
  });
  it('reads the current regular file when its size changes after projection', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const target = join(paths.filesDirectory, 'changing.txt');
    await writeFile(target, 'old');
    const [projected] = await rootFiles(fixture.store, conversationId, true);
    expect(projected).toBeDefined();

    await writeFile(target, 'current content');
    await utimes(
      target,
      new Date(projected!.updatedAt + 10_000),
      new Date(projected!.updatedAt + 10_000)
    );
    await expect(
      fixture.service.operations()['conversation.runtime.file.describe']!({
        conversationId,
        fileId: projected!.id,
        __requestUserId: 7
      })
    ).resolves.toMatchObject({ size: Buffer.byteLength('current content') });
    const first = (await fixture.service.operations()['conversation.runtime.file.read']!({
      conversationId,
      fileId: projected!.id,
      offset: 0,
      limit: 7,
      __requestUserId: 7
    })) as {
      readonly file: { readonly size: number; readonly updatedAt: number };
      readonly bytes: Uint8Array;
      readonly nextOffset: number | null;
      readonly eof: boolean;
    };

    expect(first.file).toMatchObject({
      ...projected,
      size: Buffer.byteLength('current content'),
      updatedAt: expect.any(Number)
    });
    expect(first.file.updatedAt).toBeGreaterThan(projected!.updatedAt);
    expect(Buffer.from(first.bytes).toString('utf8')).toBe('current');
    expect(first.nextOffset).toBe(7);
    expect(first.eof).toBe(false);

    await writeFile(target, 'newer');
    await utimes(
      target,
      new Date(first.file.updatedAt + 10_000),
      new Date(first.file.updatedAt + 10_000)
    );
    const second = (await fixture.service.operations()['conversation.runtime.file.read']!({
      conversationId,
      fileId: projected!.id,
      offset: 0,
      limit: 5,
      __requestUserId: 7
    })) as {
      readonly file: { readonly size: number; readonly updatedAt: number };
      readonly bytes: Uint8Array;
      readonly eof: boolean;
    };
    expect(second.file).toMatchObject({
      ...projected,
      size: Buffer.byteLength('newer'),
      updatedAt: expect.any(Number)
    });
    expect(second.file.updatedAt).toBeGreaterThan(first.file.updatedAt);
    expect(second.file).not.toEqual(first.file);
    expect(Buffer.from(second.bytes).toString('utf8')).toBe('newer');
    expect(second.eof).toBe(true);
  });
  it('changes the read projection when same-size content is overwritten with preserved mtime', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const target = join(paths.filesDirectory, 'same-size.txt');
    await writeFile(target, 'before');
    const [projected] = await rootFiles(fixture.store, conversationId, true);
    expect(projected).toBeDefined();

    const first = (await fixture.service.operations()['conversation.runtime.file.read']!({
      conversationId,
      fileId: projected!.id,
      __requestUserId: 7
    })) as {
      readonly file: { readonly size: number; readonly updatedAt: number };
      readonly bytes: Uint8Array;
    };
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(target, 'after!');
    await utimes(target, new Date(projected!.updatedAt), new Date(projected!.updatedAt));

    const second = (await fixture.service.operations()['conversation.runtime.file.read']!({
      conversationId,
      fileId: projected!.id,
      __requestUserId: 7
    })) as {
      readonly file: { readonly size: number; readonly updatedAt: number };
      readonly bytes: Uint8Array;
    };

    expect(Buffer.from(first.bytes).toString('utf8')).toBe('before');
    expect(Buffer.from(second.bytes).toString('utf8')).toBe('after!');
    expect(second.file.size).toBe(first.file.size);
    expect(second.file.updatedAt).toBeGreaterThan(first.file.updatedAt);
    await expect(
      fixture.store.deleteFile(
        7,
        conversationId,
        projected!.id,
        projected!.deleteRevision!,
        Date.now()
      )
    ).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    expect(await readFile(target, 'utf8')).toBe('after!');
    const [refreshed] = await rootFiles(fixture.store, conversationId, true);
    await expect(
      fixture.store.deleteFile(
        7,
        conversationId,
        projected!.id,
        projected!.deleteRevision!,
        Date.now()
      )
    ).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    await expect(
      fixture.store.deleteFile(
        7,
        conversationId,
        projected!.id,
        refreshed!.deleteRevision!,
        Date.now()
      )
    ).resolves.toEqual([]);
  });
  it('deletes owned upload and output files by stable ID and returns the authoritative projection', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const otherConversationId = await createConversation(fixture, 'create-files-other');
    const operations = fixture.service.operations();
    const created = (await operations['conversation.runtime.files.upload.create']!({
      conversationId,
      clientRequestId: 'delete-upload',
      name: 'delete-me.txt',
      size: 6,
      mimeType: 'text/plain',
      __requestUserId: 7
    })) as { upload: { uploadId: string } };
    await sendConversationUploadBody(
      fixture.service,
      {
        conversationId,
        uploadId: created.upload.uploadId,
        __requestUserId: 7
      },
      Buffer.from('upload')
    );
    await operations['conversation.runtime.files.upload.complete']!({
      conversationId,
      uploadId: created.upload.uploadId,
      __requestUserId: 7
    });
    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'result.txt'), 'output');
    await rootFiles(fixture.store, conversationId, true);
    const projected = fixture.store.publishedFiles(7, conversationId);
    const upload = projected.find((file) => file.relativePath === 'delete-me.txt');
    const output = projected.find((file) => file.relativePath === 'result.txt');
    expect(upload).toBeDefined();
    expect(output).toBeDefined();

    await expect(
      operations['conversation.runtime.file.delete']!({
        conversationId,
        fileId: upload!.id,
        expectedRevision: upload!.deleteRevision,
        __requestUserId: 8
      })
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    await expect(
      operations['conversation.runtime.file.delete']!({
        conversationId: otherConversationId,
        fileId: upload!.id,
        expectedRevision: upload!.deleteRevision,
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_FILE_NOT_FOUND');

    const before = fixture.database.raw
      .prepare('SELECT last_activity_at FROM hosted_conversations WHERE id=?')
      .get(conversationId) as { last_activity_at: number };
    const deletedAt = before.last_activity_at + 1_000;
    fixture.setNow(deletedAt);
    await expect(
      operations['conversation.runtime.file.delete']!({
        conversationId,
        fileId: output!.id,
        expectedRevision: output!.deleteRevision,
        __requestUserId: 7
      })
    ).resolves.toEqual({
      deletedFileId: output!.id,
      files: []
    });
    expect(fixture.store.publishedFiles(7, conversationId)).toEqual([upload]);
    await expect(lstat(join(paths.filesDirectory, 'result.txt'))).rejects.toMatchObject({
      code: 'ENOENT'
    });

    await expect(
      operations['conversation.runtime.file.delete']!({
        conversationId,
        fileId: upload!.id,
        expectedRevision: upload!.deleteRevision,
        __requestUserId: 7
      })
    ).resolves.toEqual({
      deletedFileId: upload!.id,
      files: []
    });
    await expect(lstat(join(paths.filesDirectory, 'delete-me.txt'))).rejects.toMatchObject({
      code: 'ENOENT'
    });
    expect(fixture.store.publishedFiles(7, conversationId)).toEqual([]);
    expect(
      fixture.database.raw
        .prepare('SELECT used_bytes,last_activity_at FROM hosted_conversations WHERE id=?')
        .get(conversationId)
    ).toEqual({ used_bytes: 0, last_activity_at: deletedAt });
  });
  it('does not gate deletion on an active Run and rejects a late delete after the file changes', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'busy.txt'), 'busy');
    const [file] = await rootFiles(fixture.store, conversationId, true);
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'busy-file-run',
      prompt: 'Use the output.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });

    await writeFile(join(paths.filesDirectory, 'busy.txt'), 'late');
    await utimes(
      join(paths.filesDirectory, 'busy.txt'),
      new Date(file!.updatedAt + 10_000),
      new Date(file!.updatedAt + 10_000)
    );
    await expect(
      fixture.service.operations()['conversation.runtime.file.delete']!({
        conversationId,
        fileId: file!.id,
        expectedRevision: file!.deleteRevision,
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_FILE_CONFLICT');
    await rootFiles(fixture.store, conversationId, true);
    const [current] = fixture.store.publishedFiles(7, conversationId);
    await expect(
      fixture.service.operations()['conversation.runtime.file.delete']!({
        conversationId,
        fileId: current!.id,
        expectedRevision: current!.deleteRevision,
        __requestUserId: 7
      })
    ).resolves.toMatchObject({ deletedFileId: current!.id, files: [] });
    fixture.pending.complete({ status: 'SUCCEEDED', completedAt: 3_000 });
    await vi.waitFor(() => expect(fixture.service.isConversationInUse(conversationId)).toBe(false));
  });
  it('allows deletes for different files to proceed independently', async () => {
    const fixture = await fileFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'first.txt'), 'first');
    await writeFile(join(paths.filesDirectory, 'second.txt'), 'second');
    const files = await rootFiles(fixture.store, conversationId, true);
    const first = files.find((file) => file.relativePath === 'first.txt');
    const second = files.find((file) => file.relativePath === 'second.txt');
    expect(first).toBeDefined();
    expect(second).toBeDefined();

    const originalDelete = fixture.store.deleteFile.bind(fixture.store);
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      vi.spyOn(fixture.store, 'deleteFile').mockImplementation(
        async (userId, currentConversationId, fileId, expectedRevision, deletedAt) => {
          if (fileId === first!.id) {
            resolve();
            await new Promise<void>((release) => {
              releaseFirst = release;
            });
          }
          return originalDelete(userId, currentConversationId, fileId, expectedRevision, deletedAt);
        }
      );
    });
    const operations = fixture.service.operations();
    const firstDelete = operations['conversation.runtime.file.delete']!({
      conversationId,
      fileId: first!.id,
      expectedRevision: first!.deleteRevision,
      __requestUserId: 7
    });
    await firstStarted;

    await expect(
      operations['conversation.runtime.file.delete']!({
        conversationId,
        fileId: second!.id,
        expectedRevision: second!.deleteRevision,
        __requestUserId: 7
      })
    ).resolves.toMatchObject({ deletedFileId: second!.id });
    releaseFirst();
    await expect(firstDelete).resolves.toMatchObject({ deletedFileId: first!.id, files: [] });
  });
});
