const READ_CHUNK_BYTES = 512 * 1024;

type FileByteReader = {
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number
  ): Promise<{ bytesRead: number }>;
};

/** Reads an already authorized file from offset zero, consuming at most one byte past the limit. */
export async function readBoundedFileBytes(
  handle: FileByteReader,
  maxBytes: number,
  oversizedCode: string
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes - total + 1));
    let filled = 0;
    // A short read is not EOF. Fill this chunk before allocating another one.
    while (filled < chunk.length) {
      const { bytesRead } = await handle.read(chunk, filled, chunk.length - filled, total + filled);
      if (bytesRead === 0) {
        if (filled > 0) chunks.push(chunk.subarray(0, filled));
        return Buffer.concat(chunks, total + filled);
      }
      filled += bytesRead;
    }
    total += filled;
    if (total > maxBytes) throw new Error(oversizedCode);
    chunks.push(chunk);
  }
}
