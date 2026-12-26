import { constants, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { lstat, open, realpath, readdir } from 'node:fs/promises';

// On the Linux hosting Node, pin the directory across lookup and use. O_NOFOLLOW
// on the file alone cannot stop an output ancestor from redirecting a cached path.
export async function withPinnedDirectory<T>(
  directory: string,
  use: (path: string) => Promise<T>
): Promise<T> {
  if (process.platform !== 'linux') return use(directory);
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  ).catch(fileOpenError);
  try {
    const pinned = `/proc/self/fd/${handle.fd}`;
    if ((await realpath(pinned)) !== resolve(directory))
      throw new Error('CONVERSATION_FILE_INVALID');
    return await use(pinned);
  } finally {
    await handle.close();
  }
}

export async function assertRegularFile(path: string, expectedSize: number): Promise<void> {
  const metadata = await withPinnedDirectory(dirname(path), (dir) =>
    regularFileMetadata(join(dir, basename(path)))
  );
  if (metadata.size !== expectedSize) throw new Error('CONVERSATION_FILE_INVALID');
}

function fileOpenError(error: NodeJS.ErrnoException): never {
  throw new Error(
    error.code === 'ENOENT' ? 'CONVERSATION_FILE_NOT_FOUND' : 'CONVERSATION_FILE_INVALID'
  );
}

export async function openRegularFile(path: string) {
  // Windows cannot reject a final symlink at open through Node's O_NOFOLLOW.
  if (process.platform === 'win32') await regularFileMetadata(path);
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await withPinnedDirectory(dirname(path), (dir) =>
    open(join(dir, basename(path)), flags).catch(fileOpenError)
  );
  try {
    // Hosted output can come from a sandbox; enforce its existing regular-file and link policy.
    const metadata = await handle.stat();
    // Classify the opened handle, not a second path lookup that can race a replacement.
    if (metadata.isDirectory()) throw new Error('FILE_IS_DIRECTORY');
    assertRegularFileMetadata(metadata);
    return { handle, metadata };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function regularFileMetadata(path: string) {
  const metadata = await lstat(path).catch(() => {
    throw new Error('CONVERSATION_FILE_INVALID');
  });
  assertRegularFileMetadata(metadata);
  return metadata;
}

export function assertRegularFileMetadata(metadata: Stats): void {
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1 ||
    !Number.isSafeInteger(metadata.size) ||
    metadata.size < 0
  )
    throw new Error('CONVERSATION_FILE_INVALID');
}

export async function linkedFileMetadata(root: string, path: string) {
  const parent = dirname(join(root, path));
  if (!(await lstat(parent).catch(missing))) return;
  return withPinnedDirectory(parent, async (dir) => {
    const metadata = await lstat(join(dir, basename(path))).catch(missing);
    if (!metadata || metadata.isDirectory()) return;
    assertRegularFileMetadata(metadata);
    return metadata;
  });
}

// An old output link must not silently resolve to an input with the same name.
export async function hasPreservedOutput(root: string, path: string) {
  const names = await withPinnedDirectory(root, (dir) => readdir(dir));
  for (const name of names)
    if (
      /^previous-output(?:-\d+)?$/u.test(name) &&
      (await linkedFileMetadata(root, name + '/' + path))
    )
      return true;
  return false;
}
function missing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  return undefined;
}
