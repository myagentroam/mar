import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** A resident bind mount pins its directory inode. Remove Run files and sockets, not that inode.
 * The conversation store removes the empty mount points on deletion or restart. */
export async function sandboxCommandDirectory(
  root: string | { conversationRoot: string },
  name: string
) {
  if (typeof root === 'string') {
    const directory = await mkdtemp(join(root, name + '-'));
    return { directory, close: () => rm(directory, { recursive: true, force: true }) };
  }
  const directory = join(root.conversationRoot, name);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return {
    directory,
    async close() {
      await Promise.all(
        (await readdir(directory)).map((file) =>
          rm(join(directory, file), { recursive: true, force: true })
        )
      );
    }
  };
}
