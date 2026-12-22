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

/** Open once. Only the authorized range and the current handle determine the transfer. */
export async function withConversationFileRange(
  path: string,
  range: { offset: number; length: number } | undefined,
  send: (chunks: AsyncIterable<Uint8Array>, length: number) => Promise<void>
): Promise<void> {
  const { handle, metadata } = await openRegularFile(path);
  try {
    const offset = range?.offset ?? 0;
    const length = range?.length ?? metadata.size;
    if (offset > metadata.size || length > metadata.size - offset)
      throw new Error('CONVERSATION_FILE_RANGE_INVALID');
    await send(readRange(handle, offset, length), length);
  } finally {
    await handle.close();
  }
}

async function* readRange(handle: FileHandle, offset: number, length: number) {
  for (let remaining = length; remaining > 0;) {
    const bytes = await readExactly(handle, offset, Math.min(remaining, NODE_STREAM_CHUNK_BYTES));
    offset += bytes.byteLength;
    remaining -= bytes.byteLength;
    yield bytes;
  }
}

/** Reads the HTTP preview from the same regular-file handle that supplies its metadata. */
export async function withConversationFileSource<T>(
  path: string,
  file: ConversationFileProjection | ((metadata: Stats) => ConversationFileProjection),
  use: (source: ConversationFileSource) => Promise<T>
): Promise<T> {
  const { handle, metadata } = await openRegularFile(path);
  try {
    return await use({
      file: typeof file === 'function' ? file(metadata) : projectFile(file, metadata),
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
