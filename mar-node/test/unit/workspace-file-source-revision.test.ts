import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { sendFileDownload } from '../../src/connection/file-download-stream.js';
import {
  describeFileContent,
  readWorkspaceTextFile,
  streamFileContent
} from '../../src/workspace/files.js';

const filename = 'no-filesystem-revision.txt';
const { inspectPath } = vi.hoisted(() => ({ inspectPath: vi.fn() }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async lstat(...args: Parameters<typeof fs.lstat>) {
      const metadata = await fs.lstat(...args);
      const [path] = args;
      if (typeof path === 'string' && basename(path) === filename) {
        inspectPath();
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

it.each(['shorter', 'longer'])(
  'fails a full Workspace download if the file becomes %s',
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
