import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import { execFileSync } from 'node:child_process';
import { parseComposerTags, composerVisibleText } from '@myagentroam/protocol';
import { ConversationFileView } from '../../src/hosting/conversation-file-page.js';
import { ConversationWatch } from '../../src/hosting/conversation-watch.js';
import { readConversationPreferences } from '../../src/hosting/conversation-preferences.js';
import { createHash } from 'node:crypto';
import {
  chmod,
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
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  openConversationFileStream,
  openConversationUploadBody,
  sendConversationUploadBody
} from '../support/conversation-upload-stream.js';
import type { ConversationRuntime } from '../../src/hosting/conversation-node-service.js';
import { ConversationNodeService } from '../../src/hosting/conversation-node-service.js';
import { ConversationStore } from '../../src/hosting/conversation-store.js';
import { NodeDatabase } from '../../src/database.js';
import type {
  ConversationTemplateDraft,
  MarAgentRuntimeModelConfiguration
} from '../../../packages/protocol/src/index.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map(async (path) => {
      await makeWritable(path).catch(() => undefined);
      await rm(path, { recursive: true, force: true });
    })
  );
});

describe('Node hosted conversation files', () => {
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

const model: MarAgentRuntimeModelConfiguration = {
  ...runtimeModelDefaults,
  id: 'model-1',
  name: 'Model',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  credential: { type: 'INLINE_API_KEY', value: 'secret' },
  modelId: 'model',
  contextWindowTokens: 100_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

async function fileFixture(
  quota: { maxStorageBytes: number; maxUploadBytes: number } = {
    maxStorageBytes: 1_000_000,
    maxUploadBytes: 100_000
  }
) {
  const directory = await temporaryDirectory();
  const dataDirectory = join(directory, 'data');
  const temporaryRootDirectory = join(directory, 'host-tmp');
  const database = new NodeDatabase(join(directory, 'node-runtime.sqlite'), 'node-1');
  const store = new ConversationStore({
    dataDirectory,
    rootDirectory: join(dataDirectory, 'hosted'),
    temporaryRootDirectory,
    nodeId: 'node-1',
    database
  });
  await store.initialize();
  const pending = deferredRun();
  const runtime = {
    createSession: vi.fn<ConversationRuntime['createSession']>(async () => ({
      sessionId: 'session-1'
    })),
    history: vi.fn<ConversationRuntime['history']>(async () => ({
      turns: [],
      nextCursor: null
    })),
    pruneSessionHistory: vi.fn<ConversationRuntime['pruneSessionHistory']>(async () => ({
      pruned: false,
      previousBytes: 0,
      retainedBytes: 0,
      removedResourceCount: 0,
      reason: 'below_threshold'
    })),
    rollback: vi.fn<ConversationRuntime['rollback']>(async () => ({
      lastActivityAt: 2_000
    })),
    startRun: vi.fn<ConversationRuntime['startRun']>(async () => pending.handle),
    releaseSession: vi.fn<ConversationRuntime['releaseSession']>(async () => {
      await pending.handle.completion;
    })
  } satisfies ConversationRuntime;
  let id = 0;
  let currentNow: number | undefined;
  const readImage = vi.fn(async (): Promise<unknown | undefined> => undefined);
  const events: unknown[] = [];
  const service = new ConversationNodeService({
    database,
    store,
    runtime,
    emitWatchEvent: (event) => events.push(event),
    nodeId: () => 'node-1',
    now: () => currentNow ?? 2_000 + id,
    id: () => `id-${++id}`,
    processExecutorFactory: vi.fn(() => ({ spawn: vi.fn() }) as never),
    readImage
  });
  const templateDraft: ConversationTemplateDraft = {
    templateId: 'template-1',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    revision: 1,
    name: 'Files',
    description: 'Files template',
    allowedModels: [{ modelId: model.id, name: model.name }],
    defaultModelId: model.id,
    connectorIds: [],
    networkMode: 'NONE',
    quotas: {
      maxStorageBytes: quota.maxStorageBytes,
      maxUploadBytes: quota.maxUploadBytes
    },
    updatedAt: 1_000
  };
  const storageKey = 'template_version_files';
  const templateDirectory = store.templateVersionDirectory(storageKey);
  await import('node:fs/promises').then(({ mkdir }) =>
    Promise.all(
      ['content', 'content/files', 'content/scratch'].map((relativePath) =>
        mkdir(join(templateDirectory, relativePath), { recursive: true })
      )
    )
  );
  const directories: string[] = [];
  const entries: Record<string, unknown>[] = [];
  const contentHash = createHash('sha256').update('').digest('hex');
  const manifest = {
    schemaVersion: 3,
    sourceWorkspacePath: '/projects/files-template',
    templateId: 'template-1',
    versionId: 'version-1',
    versionNumber: 1,
    draftRevision: 1,
    hostPolicyVersion: 1,
    publishedByUserId: 1,
    publishedAt: 1_000,
    draft: templateDraft,
    directories,
    entries,
    contentHash
  };
  const manifestJson = JSON.stringify(manifest);
  const manifestHash = createHash('sha256').update(manifestJson).digest('hex');
  await writeFile(join(templateDirectory, 'manifest.json'), manifestJson);
  await sealTemplateFixture(templateDirectory);
  database.raw
    .prepare(
      `INSERT INTO conversation_template_versions
       (id,template_id,version_number,draft_revision,status,storage_key,manifest,content_hash,
        mcp_config_hash,manifest_hash,file_count,total_bytes,host_policy_version,published_by_user_id,
        published_at,reference_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`
    )
    .run(
      'version-1',
      'template-1',
      1,
      1,
      'AVAILABLE',
      storageKey,
      manifestJson,
      contentHash,
      EMPTY_MCP_CONFIG_HASH,
      manifestHash,
      0,
      0,
      1,
      1,
      1_000
    );
  return {
    directory,
    database,
    store,
    runtime,
    pending,
    service,
    events,
    readImage,
    setNow(value: number) {
      currentNow = value;
    }
  };
}

const EMPTY_MCP_CONFIG_HASH = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';

async function createConversation(
  fixture: Awaited<ReturnType<typeof fileFixture>>,
  clientRequestId = 'create-files'
): Promise<string> {
  const result = (await fixture.service.operations()['conversation.runtime.create']!({
    templateId: 'template-1',
    clientRequestId,
    __requestUserId: 7,
    __template: {
      id: 'template-1',
      nodeId: 'node-1',
      name: 'Files',
      description: 'Files template',
      status: 'ACTIVE',
      currentVersionId: 'version-1',
      available: true,
      createdAt: 1_000,
      updatedAt: 1_000
    },
    __marAgentModels: [model]
  })) as { conversation: { id: string } };
  return result.conversation.id;
}

function deferredRun() {
  let complete!: (value: {
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    completedAt: number;
  }) => void;
  const completion = new Promise<{
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    completedAt: number;
  }>((resolve) => (complete = resolve));
  return {
    complete,
    handle: {
      run: { id: 'run-1', status: 'RUNNING' as const, startedAt: 2_000, completedAt: null },
      completion,
      cancel: vi.fn(() => true)
    }
  };
}

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'mar-node-hosted-files-'));
  directories.push(path);
  return path;
}

async function sealTemplateFixture(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isDirectory()) {
    for (const entry of await readdir(path)) await sealTemplateFixture(join(path, entry));
    await chmod(path, 0o555);
    return;
  }
  await chmod(path, 0o444);
}

async function makeWritable(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) return;
  if (metadata.isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path)) await makeWritable(join(path, entry));
    return;
  }
  await chmod(path, 0o600);
}

async function rootFiles(store: ConversationStore, conversationId: string, refresh = false) {
  return (await store.filePage(7, { conversationId, path: '', refresh })).files;
}
