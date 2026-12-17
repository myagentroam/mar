/** Projects the persistent file tree. The store owns authorization and commits. */
import { regularFileMetadata, withPinnedDirectory } from './conversation-file-identity.js';
import { createHash, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import {
  conversationFileProjectionSchema,
  type ConversationFileProjection
} from '@myagentroam/protocol';

const preferenceFile = 'AGENTS.md';

function mountedFile(path: string, sourceWorkspacePath?: string) {
  const logical = posix.join(path.startsWith('/') ? '/' : '/workspace', path.replaceAll('\\', '/'));
  for (const workspace of ['/workspace', sourceWorkspacePath]) {
    if (!workspace) continue;
    const prefix = workspace + '/files/';
    if (logical.startsWith(prefix)) return logical.slice(prefix.length);
  }
  return undefined;
}

export function isConversationPreferencePath(path: string, sourceWorkspacePath?: string) {
  return mountedFile(path, sourceWorkspacePath) === preferenceFile;
}

/** Use logical mounts, not the current tree: a deleted deliverable still owns its Diff. */
export function conversationChangePath(
  path: string,
  sourceWorkspacePath?: string
): string | undefined {
  const name = mountedFile(path, sourceWorkspacePath);
  const root = '/workspace/files/';
  if (
    !name ||
    name.split('/', 1)[0] === preferenceFile ||
    name.trim() !== name ||
    /^[A-Za-z]:/u.test(name)
  )
    return undefined;
  // The wire limit applies after expanding a relative or aliased path. Never
  // truncate an identity: it could point at a different deliverable.
  return root.length + name.length <= 4096 ? root + name : undefined;
}

// Keep the local change stamp only for the lifetime of its published projection.
// The wire timestamp remains mtime; a rename to the delete staging area changes ctime.
const changeTimes = new WeakMap<ConversationFileProjection, number>();

export function fileProjection(
  input: ConversationFileProjection,
  ctimeMs: number
): ConversationFileProjection {
  // Unchanged scans reuse this projection; a replacement must invalidate outstanding confirmations.
  const file = conversationFileProjectionSchema.parse({ ...input, deleteRevision: randomUUID() });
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
  paths: { readonly filesDirectory: string },
  existing: ReadonlyMap<string, ConversationFileProjection>
): Promise<readonly ConversationFileProjection[]> {
  const files: ConversationFileProjection[] = [];
  const root = paths.filesDirectory;
  const category = 'FILE';
  await scanDirectory(root);
  return files.sort(compareFiles);

  async function scanDirectory(directory: string): Promise<void> {
    await withPinnedDirectory(directory, async (pinned) => {
      for (const entry of await readdir(pinned, { withFileTypes: true })) {
        if (directory === root && entry.name === preferenceFile) continue;
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) throw new Error('CONVERSATION_FILE_INVALID');
        if (entry.isDirectory()) {
          await scanDirectory(path);
          continue;
        }
        if (!entry.isFile()) throw new Error('CONVERSATION_FILE_INVALID');
        const relativePath = relative(root, path).split(sep).join('/');
        if (relativePath.trim() !== relativePath) throw new Error('CONVERSATION_FILE_INVALID');
        const metadata = await regularFileMetadata(join(pinned, entry.name));
        const previous = existing.get(relativePath);
        if (previous && matchesPublishedFile(previous, metadata)) {
          files.push(previous);
          continue;
        }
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
              displayName: entry.name,
              mimeType: previous?.mimeType ?? inferMimeType(relativePath),
              size: metadata.size,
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
