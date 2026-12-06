import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readBoundedFileBytes } from '../../src/util/bounded-file-read.js';

it('fills a buffer across short reads instead of retaining a new chunk for each read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-bounded-read-'));
  try {
    const path = join(root, 'short-reads');
    const expected = Buffer.from('some bytes across several reads');
    await writeFile(path, expected);
    const handle = await open(path, 'r');
    try {
      const buffers = new Set<Uint8Array>();
      const reader = {
        read(buffer: Buffer, offset: number, length: number, position: number) {
          buffers.add(buffer);
          return handle.read(buffer, offset, Math.min(length, 4), position);
        }
      };

      await expect(readBoundedFileBytes(reader, expected.length, 'TOO_LARGE')).resolves.toEqual(
        expected
      );
      expect(buffers.size).toBe(1);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
