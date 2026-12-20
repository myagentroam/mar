import { lstat, readFile, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { nodeLog } from '../operational.js';
import { INSTALLATION_ID, STABLE_VERSION } from './supervisor-version.js';

/** Only the Supervisor owns these prefixes. Never follow a version/attempt link or
 * remove an unrecognized prefix just because its name resembles a release. */
async function isManagedInstallation(prefix: string, version: string): Promise<boolean> {
  const files = await readdir(prefix, { withFileTypes: true });
  if (
    !files.some((file) => file.name === 'node_modules' && file.isDirectory()) ||
    !files.some((file) => file.name === 'package.json') ||
    !files.every(
      (file) =>
        file.name === 'node_modules' ||
        ((file.name === 'package.json' || file.name === 'package-lock.json') && file.isFile())
    )
  )
    return false;
  const manifest = JSON.parse(await readFile(join(prefix, 'package.json'), 'utf8'));
  const dependencies = manifest.dependencies;
  return (
    Object.keys(manifest).length === 1 &&
    dependencies != null &&
    Object.keys(dependencies).length === 1 &&
    [version, '^' + version, '~' + version].includes(dependencies['@myagentroam/node'])
  );
}

/** Delete dependencies first. A locked file must leave the manifest for a later
 * attempt, and a concurrent writer must never lose an unrelated sibling file. */
async function removeManagedFiles(prefix: string): Promise<void> {
  await rm(join(prefix, 'node_modules'), { recursive: true, force: true });
  await rm(join(prefix, 'package-lock.json'), { force: true });
  await rm(join(prefix, 'package.json'), { force: true });
  await rmdir(prefix);
}

function older(version: string, active: string): boolean {
  const current = active.split('.').map(Number);
  for (const [index, part] of version.split('.').entries()) {
    const delta = Number(part) - current[index]!;
    if (delta !== 0) return delta < 0;
  }
  return false;
}

/** Run once on successful activation, outside startup and the install deadline.
 * Keep the real source, not the next lower semver (which might be a failed push).
 * Serial removal avoids starting a whole history of recursive deletes at once. */
export async function pruneNodeVersions(
  directory: string,
  entrypoint: string,
  previous: string,
  bootstrap: string | undefined
): Promise<void> {
  const root = join(directory, 'node-versions');
  const versionOf = (path: string) => relative(root, path).split(sep)[0]!;
  const current = versionOf(entrypoint);
  if (!STABLE_VERSION.test(current)) return;
  try {
    if (!(await lstat(root)).isDirectory()) return;
    // A version link is skipped during enumeration, but its target can itself be
    // a normal version directory. Protect both names, including an external alias.
    const canonicalRoot = await realpath(root);
    const keep = new Set<string>();
    for (const entry of [entrypoint, previous, bootstrap]) {
      if (!entry) continue;
      keep.add(versionOf(entry));
      keep.add(relative(canonicalRoot, await realpath(entry)).split(sep)[0]!);
    }
    const activePath = join(directory, 'node-active-entrypoint');
    for (const item of await readdir(root, { withFileTypes: true })) {
      const version = item.name;
      if (
        !item.isDirectory() ||
        !STABLE_VERSION.test(version) ||
        keep.has(version) ||
        !older(version, current)
      )
        continue;
      const path = join(root, version);
      try {
        const children = await readdir(path, { withFileTypes: true });
        const attempts = children.filter(
          (child) => child.isDirectory() && INSTALLATION_ID.test(child.name)
        );
        const prefixes = attempts.map((item) => join(path, item.name));
        // Older Supervisors installed directly into the version directory.
        const legacy = children.some((child) => child.name === 'node_modules');
        if (legacy) prefixes.push(path);
        for (const prefix of prefixes) {
          try {
            if (!(await isManagedInstallation(prefix, version))) continue;
            // An upgrade may have completed while inspecting or deleting a sibling.
            if ((await readFile(activePath, 'utf8')).trim() !== entrypoint) return;
            // Directory entries were enumerated before asynchronous manifest reads.
            if ((await realpath(prefix)) !== join(canonicalRoot, relative(root, prefix))) continue;
            await removeManagedFiles(prefix);
          } catch {
            nodeLog('node.supervisor.version-cleanup-failed', { version });
          }
        }
        if (!legacy && attempts.length && !(await readdir(path)).length) await rmdir(path);
      } catch {
        nodeLog('node.supervisor.version-cleanup-failed', { version });
      }
    }
  } catch {
    nodeLog('node.supervisor.version-cleanup-failed', {});
  }
}
