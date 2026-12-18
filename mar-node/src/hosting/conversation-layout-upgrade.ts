/** Startup-only filesystem upgrades. Only move owned entries, never follow links or overwrite data. */
import { mkdir, chmod, lstat, readdir, rename, rmdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

async function inspect(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

export async function upgradeConversationFiles(data: string, files: string): Promise<void> {
  const inbox = join(data, 'inbox');
  const output = join(data, 'output');
  const oldInbox = await inspect(inbox);
  const oldOutput = await inspect(output);
  if (!oldInbox && !oldOutput) return;
  if (
    (await realpath(data)) !== data ||
    (oldInbox && !oldInbox.isDirectory()) ||
    !oldOutput?.isDirectory()
  )
    throw new Error('CONVERSATION_STORAGE_INVALID');
  // The inbox owns preferences. An interruption after any rename leaves the next pass resumable.
  if (oldInbox) {
    if (await inspect(files)) throw new Error('CONVERSATION_STORAGE_INVALID');
    await rename(inbox, files);
  } else if (!(await inspect(files))?.isDirectory())
    throw new Error('CONVERSATION_STORAGE_INVALID');
  let conflicts: string | undefined;
  for (const name of await readdir(output)) {
    let destination = join(files, name);
    // Never promote an output to a preference or a legacy upload staging file.
    if (name === 'AGENTS.md' || name.endsWith('.upload') || (await inspect(destination))) {
      conflicts ??= await createConflictDirectory(files);
      destination = join(conflicts, name);
    }
    await rename(join(output, name), destination);
  }
  await rmdir(output);
}

async function createConflictDirectory(files: string): Promise<string> {
  for (let suffix = 0; ; suffix++) {
    const path = join(files, suffix === 0 ? 'previous-output' : `previous-output-${suffix}`);
    try {
      await mkdir(path, { mode: 0o700 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

// Old empty mount points aren't snapshot entries. Never modify published source files.
export async function upgradeTemplateMounts(
  root: string,
  publishedPaths: () => ReadonlySet<string> | undefined
): Promise<void> {
  const content = join(root, 'content');
  if (!(await inspect(content))?.isDirectory() || (await realpath(content)) !== content) return;
  const moves = [
    ['inbox', 'files'],
    ['output', 'scratch'],
    ['work', 'scratch']
  ] as const;
  let published: ReadonlySet<string> | undefined;
  const pending: { source: string; target: string }[] = [];
  for (const [from, to] of moves) {
    const source = join(content, from),
      target = join(content, to);
    const old = await inspect(source);
    if (!old || (await inspect(target))) continue;
    // Legacy mount names can also be published files or directories, even empty ones.
    published ??= publishedPaths();
    if (!published) return;
    if (published.has(from)) continue;
    if (
      !old.isDirectory() ||
      (await readdir(source)).length ||
      published.has(to) ||
      pending.some((move) => move.target === target)
    )
      return;
    pending.push({ source, target });
  }
  if (!pending.length) return;
  await chmod(content, 0o755);
  try {
    for (const { source, target } of pending) await rename(source, target);
  } finally {
    await chmod(content, 0o555);
  }
}
