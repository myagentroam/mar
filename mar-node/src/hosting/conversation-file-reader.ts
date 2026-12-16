import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { ConversationFileProjection } from '@myagentroam/protocol';
import { NODE_STREAM_CHUNK_BYTES } from '@myagentroam/protocol/node-stream-wire';
import { readImagePreviewBytes } from '../service/image-preview-file.js';
import { openRegularFile } from './conversation-file-identity.js';

interface ConversationFileSource {
  readonly file: ConversationFileProjection;
  read(offset: number, length: number): Promise<Buffer>;
  readImage(maxBytes: number): Promise<Buffer>;
}

/** Reads the authorized logical range without revalidating filesystem identity at stream FIN. */
export async function* readConversationFileRange(
  path: string,
  offset: number,
  length: number
): AsyncIterable<Uint8Array> {
  const { handle } = await openRegularFile(path);
  try {
    for (let remaining = length; remaining > 0;) {
      const bytes = await readExactly(handle, offset, Math.min(remaining, NODE_STREAM_CHUNK_BYTES));
      offset += bytes.byteLength;
      remaining -= bytes.byteLength;
      yield bytes;
    }
  } finally {
    await handle.close();
  }
}

/** Reads the HTTP preview from the same regular-file handle that supplies its metadata. */
export async function withConversationFileSource<T>(
  path: string,
  file: ConversationFileProjection,
  use: (source: ConversationFileSource) => Promise<T>
): Promise<T> {
  const { handle, metadata } = await openRegularFile(path);
  try {
    return await use({
      file: projectFile(file, metadata),
      read: (offset, length) => readExactly(handle, offset, length),
      readImage: (maxBytes) => readImagePreviewBytes(handle, metadata.size, maxBytes)
    });
  } finally {
    await handle.close();
  }
}

async function readExactly(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const next = await handle.read(bytes, read, length - read, offset + read);
    if (next.bytesRead === 0) throw new Error('CONVERSATION_FILE_INVALID');
    read += next.bytesRead;
  }
  return bytes;
}

function projectFile(file: ConversationFileProjection, stat: Stats): ConversationFileProjection {
  return {
    ...file,
    size: stat.size,
    updatedAt: Math.max(file.createdAt, fileTimestamp(stat.mtimeMs), fileTimestamp(stat.ctimeMs))
  };
}

function fileTimestamp(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
}
