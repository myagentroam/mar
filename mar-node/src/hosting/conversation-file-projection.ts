/** Projects the two public directory trees. The store owns authorization and commits. */
import { regularFileMetadata, withPinnedDirectory } from './conversation-file-identity.js';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import {
  conversationFileProjectionSchema,
  type ConversationFileProjection
} from '@myagentroam/protocol';

// Keep the local change stamp only for the lifetime of its published projection.
// The wire timestamp remains mtime; a rename to the delete staging area changes ctime.
const changeTimes = new WeakMap<ConversationFileProjection, number>();

export function fileProjection(
  input: ConversationFileProjection,
  ctimeMs: number
): ConversationFileProjection {
  const file = conversationFileProjectionSchema.parse(input);
  changeTimes.set(file, ctimeMs);
  return file;
}

export function matchesPublishedFile(
  file: ConversationFileProjection,
  metadata: import('node:fs').Stats
): boolean {
  return (
    file.size === metadata.size &&
    safeFileTimestamp(metadata.mtimeMs) === file.updatedAt &&
    changeTimes.get(file) === metadata.ctimeMs
  );
}

export function projectionId(
  nodeId: string,
  conversationId: string,
  category: ConversationFileProjection['category'],
  relativePath: string
): string {
  return `file_${createHash('sha256')
    .update(`myagentroam-hosted-file\0${nodeId}\0${conversationId}\0${category}\0${relativePath}`)
    .digest('base64url')}`;
}

export async function projectConversationFiles(
  nodeId: string,
  conversationId: string,
  paths: { readonly uploadsDirectory: string; readonly outputDirectory: string },
  existing: ReadonlyMap<string, ConversationFileProjection>
): Promise<readonly ConversationFileProjection[]> {
  const files: ConversationFileProjection[] = [];
  for (const [category, root] of [
    ['UPLOAD', paths.uploadsDirectory],
    ['OUTPUT', paths.outputDirectory]
  ] as const)
    await scanDirectory(category, root, root);
  return files.sort(compareFiles);

  async function scanDirectory(
    category: ConversationFileProjection['category'],
    root: string,
    directory: string
  ): Promise<void> {
    await withPinnedDirectory(directory, async (pinned) => {
      for (const entry of await readdir(pinned, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) throw new Error('CONVERSATION_FILE_INVALID');
        if (entry.isDirectory()) {
          await scanDirectory(category, root, path);
          continue;
        }
        if (!entry.isFile()) throw new Error('CONVERSATION_FILE_INVALID');
        const relativePath = relative(root, path).split(sep).join('/');
        if (relativePath.trim() !== relativePath) throw new Error('CONVERSATION_FILE_INVALID');
        const metadata = await regularFileMetadata(join(pinned, entry.name));
        const key = fileProjectionKey(category, relativePath);
        const previous = existing.get(key);
        const modifiedAt = safeFileTimestamp(metadata.mtimeMs);
        const createdAt = Math.min(
          previous?.createdAt ?? safeFileTimestamp(metadata.birthtimeMs || metadata.ctimeMs),
          modifiedAt
        );
        files.push(
          fileProjection(
            {
              id: projectionId(nodeId, conversationId, category, relativePath),
              conversationId,
              category,
              relativePath,
              displayName: relativePath.split('/').at(-1) ?? relativePath,
              mimeType: previous?.mimeType ?? inferMimeType(relativePath),
              size: metadata.size,
              source: previous?.source ?? (category === 'UPLOAD' ? 'USER' : 'AGENT'),
              ...(previous?.turnId === undefined ? {} : { turnId: previous.turnId }),
              ...(previous?.itemId === undefined ? {} : { itemId: previous.itemId }),
              createdAt,
              updatedAt: modifiedAt
            },
            metadata.ctimeMs
          )
        );
      }
    });
  }
}
export function fileProjectionKey(
  category: ConversationFileProjection['category'],
  relativePath: string
): string {
  return `${category}:${relativePath}`;
}

export function safeFileTimestamp(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
}

function inferMimeType(relativePath: string): string {
  const extension = relativePath.split('.').at(-1)?.toLocaleLowerCase('en-US');
  if (extension === 'txt' || extension === 'log') return 'text/plain';
  if (extension === 'md') return 'text/markdown';
  if (extension === 'json') return 'application/json';
  if (extension === 'csv') return 'text/csv';
  if (extension === 'html' || extension === 'htm') return 'text/html';
  if (extension === 'png') return 'image/png';
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  if (extension === 'webp') return 'image/webp';
  if (extension === 'pdf') return 'application/pdf';
  return 'application/octet-stream';
}

export function compareFiles(a: ConversationFileProjection, b: ConversationFileProjection): number {
  return (
    b.updatedAt - a.updatedAt ||
    Buffer.compare(Buffer.from(a.relativePath), Buffer.from(b.relativePath)) ||
    a.category.localeCompare(b.category)
  );
}
