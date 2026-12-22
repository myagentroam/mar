import { mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { sendFileDownload } from '../../src/connection/file-download-stream.js';
import {
  describeFileContent,
  readAbsoluteTextFile,
  readWorkspaceTextFile,
  streamFileContent,
  writeWorkspaceTextFile
} from '../../src/workspace/files.js';

const filename = 'no-filesystem-revision.txt';
const textLimit = 8 * 1024 * 1024;
const { inspectPath, beforeRename } = vi.hoisted(() => ({
  inspectPath: vi.fn<(path: string) => void | Promise<void>>(),
  beforeRename: vi.fn<() => void>()
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async rename(...args: Parameters<typeof fs.rename>) {
      beforeRename();
      return fs.rename(...args);
    },
    async lstat(...args: Parameters<typeof fs.lstat>) {
      const metadata = await fs.lstat(...args);
      const [path] = args;
      if (typeof path === 'string' && basename(path) === filename) {
        await inspectPath(path);
        for (const key of ['dev', 'ino', 'mtimeMs', 'ctimeMs']) {
          Object.defineProperty(metadata, key, {
            get: () => {
              throw new Error(`Workspace transfers must not inspect ${key}`);
            }
          });
        }
      }
      return metadata;
    },
    async open(...args: Parameters<typeof fs.open>) {
      const handle = await fs.open(...args);
      const [path] = args;
      if (typeof path === 'string' && basename(path) === filename) {
        vi.spyOn(handle, 'stat').mockRejectedValue(new Error('Unexpected file handle stat'));
      }
      return handle;
    }
  };
});

it('streams Workspace bytes without using filesystem version metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-file-revision-'));
  const content = 'workspace text';
  try {
    await writeFile(join(root, filename), content);
    const metadata = await describeFileContent(filename, root);
    expect(metadata.size).toBe(content.length);

    for (const [range, expected] of [
      [undefined, content],
      [{ offset: 2, length: 6 }, content.slice(2, 8)]
    ] as const) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of streamFileContent(filename, root, metadata.size, range))
        chunks.push(chunk);
      expect(Buffer.concat(chunks).toString('utf8')).toBe(expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reuses the regular-file check for opening Workspace text in the editor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-file-revision-'));
  try {
    const content = 'workspace text';
    await writeFile(join(root, filename), content);
    inspectPath.mockClear();
    await expect(readWorkspaceTextFile(root, filename)).resolves.toMatchObject({
      content,
      size: Buffer.byteLength(content),
      revision: expect.stringMatching(/^[a-f0-9]{64}$/u)
    });
    expect(inspectPath).toHaveBeenCalledTimes(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('cleans up the staged edit when replacement fails and leaves the original intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-editor-replace-'));
  try {
    const target = join(root, filename);
    await writeFile(target, 'original');
    const { revision } = await readWorkspaceTextFile(root, filename);
    beforeRename.mockImplementationOnce(() => {
      throw new Error('replacement failed');
    });

    await expect(writeWorkspaceTextFile(root, filename, 'new', revision)).rejects.toThrow(
      'replacement failed'
    );
    await expect(readdir(root)).resolves.toEqual([filename]);
    await expect(readFile(target, 'utf8')).resolves.toBe('original');
  } finally {
    beforeRename.mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['workspace', 'absolute', 'save'] as const)(
  'enforces the text limit for %s when the file grows after the path check',
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'mar-editor-limit-'));
    const target = join(root, filename);
    const content = Buffer.alloc(textLimit + 1, 'a');
    try {
      await writeFile(target, content.subarray(0, textLimit));
      // Delay growth until the final path metadata has already been obtained. Saving also
      // checks each path component for symlinks before resolving the final file.
      if (kind === 'save') {
        inspectPath.mockImplementationOnce(() => {});
        content[textLimit] = 0;
      }
      inspectPath.mockImplementationOnce(() => writeFile(target, content));
      if (kind === 'save') {
        const revision = createHash('sha256').update(content.subarray(0, textLimit)).digest('hex');
        await expect(writeWorkspaceTextFile(root, filename, 'new', revision)).rejects.toThrow(
          'FILE_WRITE_CONFLICT'
        );
        expect((await stat(target)).size).toBe(textLimit + 1);
      } else {
        await expect(
          kind === 'workspace'
            ? readWorkspaceTextFile(root, filename, 0, 1)
            : readAbsoluteTextFile(target, 0, 1)
        ).rejects.toThrow('FILE_TOO_LARGE');
      }
      await truncate(target, textLimit);
      await expect(readWorkspaceTextFile(root, filename, 0, 1)).resolves.toMatchObject({
        size: textLimit,
        content: 'a',
        truncated: true
      });
    } finally {
      inspectPath.mockReset();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each(['', 'ab', 'abcdef'])(
  'streams the current file to EOF after replacement with %j',
  async (content) => {
    const root = await mkdtemp(join(tmpdir(), 'mar-live-'));
    try {
      const target = join(root, filename);
      await writeFile(target, 'abc');
      const chunks = streamFileContent(filename, root, null);
      await writeFile(target, content);
      inspectPath.mockClear();
      const received: Uint8Array[] = [];
      const size = await sendFileDownload(
        {
          async write(chunk) {
            received.push(chunk);
          },
          async endWrite() {},
          async *[Symbol.asyncIterator]() {}
        },
        chunks,
        null,
        new AbortController().signal
      );
      expect(Buffer.concat(received).toString()).toBe(content);
      expect(size).toBe(Buffer.byteLength(content));
      expect(inspectPath).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each(['shorter', 'longer'])(
  'rejects a length-bound Workspace download if the file becomes %s',
  async (change) => {
    const root = await mkdtemp(join(tmpdir(), 'mar-file-revision-'));
    try {
      const target = join(root, filename);
      await writeFile(target, 'abc');
      const { size } = await describeFileContent(filename, root);
      await writeFile(target, change === 'shorter' ? 'ab' : 'abcd');

      const write = vi.fn(async (_chunk: Uint8Array) => {});
      const endWrite = vi.fn(async () => {});
      await expect(
        sendFileDownload(
          { write, endWrite, async *[Symbol.asyncIterator]() {} },
          streamFileContent(filename, root, size),
          size,
          new AbortController().signal
        )
      ).rejects.toThrow('DIRECT_INTEGRITY_FAILED');
      expect(Buffer.concat(write.mock.calls.map(([bytes]) => bytes))).toEqual(
        Buffer.from(change === 'shorter' ? 'ab' : 'abc')
      );
      expect(endWrite).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
