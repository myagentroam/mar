import type { FileHandle } from 'node:fs/promises';

const IMAGE_READ_CHUNK_BYTES = 512 * 1024;

/** Reads an already authorized regular file. Its initial size can reject early, but not mark EOF. */
export async function readImagePreviewBytes(
  handle: FileHandle,
  initialSize: number,
  maxBytes: number
): Promise<Buffer> {
  if (initialSize > maxBytes) throw new Error('IMAGE_PREVIEW_TOO_LARGE');
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(IMAGE_READ_CHUNK_BYTES, maxBytes - total + 1));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
    if (bytesRead === 0) return Buffer.concat(chunks, total);
    total += bytesRead;
    if (total > maxBytes) throw new Error('IMAGE_PREVIEW_TOO_LARGE');
    chunks.push(chunk.subarray(0, bytesRead));
  }
}
