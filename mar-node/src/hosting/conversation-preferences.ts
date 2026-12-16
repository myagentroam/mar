import { join } from 'node:path';
import { openRegularFile } from './conversation-file-identity.js';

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
