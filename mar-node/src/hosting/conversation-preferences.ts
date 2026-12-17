import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openRegularFile } from './conversation-file-identity.js';

/** Fork only this pinned regular file. Never traverse or link the source workspace. */
export async function copyConversationPreferences(
  source: string,
  destination: string
): Promise<void> {
  const file = await openRegularFile(join(source, 'AGENTS.md')).catch(() => undefined);
  if (!file) return;
  try {
    await writeFile(
      join(destination, 'AGENTS.md'),
      file.handle.createReadStream({ autoClose: false }),
      { flag: 'wx', mode: 0o600 }
    );
  } finally {
    await file.handle.close();
  }
}

/** Read the complete file once per Run using the same file access as other hosted inputs. */
export async function readConversationPreferences(
  filesDirectory: string
): Promise<string | undefined> {
  try {
    const { handle } = await openRegularFile(join(filesDirectory, 'AGENTS.md'));
    try {
      const content = await handle.readFile('utf8');
      return content.trim() ? content : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}
