import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { FileIndexPool } from '../workspace/file-index-pool.js';
import type { FileIndexScan } from '../workspace/file-index.js';
import { regularFileMetadata, withPinnedDirectory } from './conversation-file-identity.js';
import { preferenceFile } from './conversation-file-projection.js';

// Only the user-visible files mount is searchable. Do not follow aliases, read
// workspace configuration or publish file IDs as a side effect of a suggestion.
const scan: FileIndexScan = async (root, append, current) => {
  const pending = [''];
  for (let i = 0; i < pending.length && current(); i++) {
    const parent = pending[i]!;
    const more = await withPinnedDirectory(join(root, parent), async (dir) => {
      for await (const item of await opendir(dir)) {
        if (!current()) return false;
        const name = item.name;
        const path = parent ? parent + '/' + name : name;
        if (
          path === preferenceFile ||
          path.includes('\\') ||
          path.length > 4090 ||
          /^[a-z]:/iu.test(path)
        )
          continue;
        const directory = item.isDirectory();
        if (
          !directory &&
          (!item.isFile() ||
            path.trim() !== path ||
            !(await regularFileMetadata(join(dir, name)).catch(() => undefined)))
        )
          continue;
        if (
          !append({
            path,
            name,
            kind: directory ? 'DIRECTORY' : 'FILE',
            size: null,
            modifiedAt: null
          })
        )
          return false;
        if (directory) pending.push(path);
      }
      return true;
    }).catch((error: unknown) => {
      if (
        parent &&
        error instanceof Error &&
        ['CONVERSATION_FILE_INVALID', 'CONVERSATION_FILE_NOT_FOUND'].includes(error.message)
      )
        return true;
      throw error;
    });
    if (!more) return;
  }
};

export function createConversationFileIndexes() {
  return new FileIndexPool({ indexByteLimit: 8 * 1024 * 1024 }, { scan, idleTtlMs: 60_000 });
}
