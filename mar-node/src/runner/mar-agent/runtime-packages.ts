/** Node-owned dependency layout for workspaces and read-only hosted runtimes. */
import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { appendSearchPath } from '../../node-execution-environment.js';
import type { LinuxSandboxRuntime } from '@myagentroam/agent/sandbox/linux';

const exec = promisify(execFile);
const publication = '/opt/mar/packages';
const npm = 'npm/node_modules';

function personalPackages(home: string) {
  return join(home, '.mar', 'packages');
}

// Administrator publications must stay root-owned even when a personal fallback exists.
async function trustedDirectory(path: string, owner = 0) {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() && (info.uid === 0 || info.uid === owner) && (info.mode & 0o022) === 0;
}
export async function publishedPackages(entry = publication): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  const root = await realpath(entry).catch(() => undefined);
  // A release name containing the search delimiter would inject additional lookup roots.
  if (root?.includes(delimiter)) return undefined;
  if (!root || (root !== entry && !root.startsWith(dirname(entry) + '/releases/')))
    return undefined;
  for (let path = root; path !== '/'; path = dirname(path))
    if (!(await trustedDirectory(path))) return undefined;
  return root;
}

// This is the Node default, not a project interpreter. Project overrides take
// precedence at process start; never run Workspace code to infer their version.
// Isolated mode also avoids running user startup hooks during version discovery.
async function pythonVersion(root: string, hosted: boolean) {
  if (!(await lstat(join(root, 'python')).catch(() => undefined))?.isDirectory()) return undefined;
  const path = hosted
    ? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
    : process.env['PATH'];
  const search = path
    ?.split(delimiter)
    .filter((p) => isAbsolute(p))
    .join(delimiter);
  if (!search) return undefined;
  for (const command of process.platform === 'win32' ? ['python', 'python3'] : ['python3']) {
    const result = await exec(
      command,
      ['-I', '-S', '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'],
      {
        cwd: dirname(process.execPath),
        env: {
          PATH: search,
          // A version probe must not provision a runtime through the Windows launcher.
          ...(process.platform === 'win32'
            ? { SystemRoot: process.env['SystemRoot'], PYTHON_MANAGER_AUTOMATIC_INSTALL: 'false' }
            : {})
        },
        timeout: 2000,
        maxBuffer: 1024,
        windowsHide: true
      }
    ).catch(() => undefined);
    const version = result?.stdout.trim();
    if (version && /^3\.\d+$/u.test(version)) return version;
  }
  return undefined;
}

function paths(version: string | undefined) {
  const python = version ? 'python/' + version : undefined;
  return {
    PATH: ['bin', ...(python ? [python + '/bin'] : []), npm + '/.bin'],
    NODE_PATH: [npm],
    PYTHONPATH: python ? [python] : [],
    XDG_DATA_DIRS: ['share']
  };
}

export function packageEnvironment(
  base: NodeJS.ProcessEnv,
  root: string,
  version: string | undefined
) {
  const result: Record<string, string> = { MAR_PACKAGES_HOME: root };
  for (const [name, parts] of Object.entries(paths(version))) {
    if (!parts.length) continue;
    const prior =
      process.platform === 'win32'
        ? Object.entries(base).find(([key]) => key.toUpperCase() === name)?.[1]
        : base[name];
    const defaults =
      name === 'XDG_DATA_DIRS' && process.platform !== 'win32' ? '/usr/local/share:/usr/share' : '';
    result[name] = appendSearchPath(
      prior || defaults,
      parts.map((part) => join(root, part))
    );
  }
  return result;
}
export async function workspacePackages(
  base: NodeJS.ProcessEnv,
  entry = publication,
  home = homedir()
): Promise<Record<string, string>> {
  const root = (await publishedPackages(entry)) ?? personalPackages(home);
  // Even without a publication, login startup may reset PATH and discard the Node CLI
  // and bundled rg. The execution binding merges this value after profile startup.
  if (root.includes(delimiter) || !(await lstat(root).catch(() => undefined))?.isDirectory())
    return { MAR_PACKAGES_HOME: root, ...(base.PATH ? { PATH: base.PATH } : {}) };
  return packageEnvironment(base, root, await pythonVersion(root, false));
}

// Never expose the publication root, package-manager configuration or caches.
export async function publicRuntime(
  root: string,
  version: string | undefined
): Promise<LinuxSandboxRuntime | undefined> {
  const lookup = paths(version);
  const directories: { source: string; path: string }[] = [];
  for (const path of ['bin', 'apps', 'lib', 'share', npm, ...lookup.PYTHONPATH]) {
    const source = join(root, path);
    if ((await realpath(source).catch(() => undefined)) !== source) continue;
    const info = await lstat(source).catch(() => undefined);
    if (info?.isDirectory()) directories.push({ source, path });
  }
  if (!directories.length) return undefined;
  // A package tree need not have console entry points. Never point PATH at a missing
  // or symlinked .bin/bin: an absolute link may resolve into writable sandbox storage.
  const searchPaths: Record<string, string[]> = {};
  for (const [name, parts] of Object.entries(lookup)) {
    const included: string[] = [];
    for (const part of parts) {
      if (directories.some((d) => part === d.path)) included.push(part);
      else if (
        directories.some((d) => dirname(part) === d.path) &&
        (await lstat(join(root, part)).catch(() => undefined))?.isDirectory()
      )
        included.push(part);
    }
    searchPaths[name] = included;
  }
  return { name: 'packages', directories, searchPaths };
}
export async function hostedPackages(entry = publication, home = homedir()) {
  if (process.platform !== 'linux' || !process.geteuid) return undefined;
  // Only absence permits fallback. A broken link or an unsafe publication must not
  // silently switch a shared host to dependencies writable by the service account.
  const absent = await lstat(entry).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
  );
  const owner = absent ? process.geteuid() : 0;
  const root = absent ? personalPackages(home) : await publishedPackages(entry);
  if (!root) return undefined;
  if (absent) {
    if (
      !isAbsolute(home) ||
      root.includes(delimiter) ||
      (await realpath(root).catch(() => undefined)) !== root
    )
      return undefined;
    for (const path of [home, dirname(root), root])
      if (!(await trustedDirectory(path, owner))) return undefined;
  }
  const runtime = await publicRuntime(root, await pythonVersion(root, true));
  if (!runtime) return undefined;
  for (const { source } of runtime.directories) {
    for (let path = source; path !== root; path = dirname(path))
      if (!(await trustedDirectory(path, owner))) return undefined;
  }
  for (const part of runtime.searchPaths.PATH ?? []) {
    if (!(await trustedDirectory(join(root, part), owner))) return undefined;
  }
  return runtime;
}
