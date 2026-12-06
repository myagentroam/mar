import type { FileHandle } from 'node:fs/promises';
import { readBoundedFileBytes } from '../util/bounded-file-read.js';

/** Reads an already authorized regular file. Its initial size can reject early, but not mark EOF. */
export async function readImagePreviewBytes(
  handle: FileHandle,
  initialSize: number,
  maxBytes: number
): Promise<Buffer> {
  if (initialSize > maxBytes) throw new Error('IMAGE_PREVIEW_TOO_LARGE');
  return readBoundedFileBytes(handle, maxBytes, 'IMAGE_PREVIEW_TOO_LARGE');
}
