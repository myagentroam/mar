import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { AgentError } from '../../error.js';
import type { LocalProcessSpawnRequest } from '../../process/contracts.js';
import type {
  BubblewrapSandboxProfile,
  BubblewrapSandboxExecutorOptions,
  LinuxSandboxMount,
  LinuxSandboxRuntime
} from './profile.js';
import { policyInvalid } from './sandbox-error.js';

const GENERATED_IMAGES_SANDBOX_ROOT = '/home/mar/.mar/agent/sessions';

const RESERVED_SANDBOX_ROOTS = [
  '/home/mar',
  '/runtime',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/etc',
  '/proc',
  '/dev',
  '/run',
  '/tmp'
] as const;

export interface SandboxMount {
  readonly source: string;
  readonly destination: string;
  readonly access: LinuxSandboxMount['access'];
}

export async function resolveMounts(
  profile: BubblewrapSandboxProfile
): Promise<readonly SandboxMount[]> {
  for (const { source } of profile.commands ?? []) {
    const file = await lstat(source).catch(() => undefined);
    if (
      !file?.isFile() ||
      !(file.mode & 0o111) ||
      (await realpath(source).catch(() => undefined)) !== source
    )
      throw policyInvalid();
  }
  const mounts: SandboxMount[] = [];
  for (const definition of profile.mounts ?? []) {
    mounts.push({
      source: await secureDirectory(definition.source),
      destination: sandboxDestination(definition.destination, definition.access),
      access: definition.access
    });
  }
  // Keep /runtime reserved for trusted profiles. A writable submount would turn
  // even a read-only module search path into a cross-process injection point.
  for (const directory of profile.runtime?.directories ?? []) {
    const destination = '/runtime/' + profile.runtime!.name + '/' + directory.path;
    const source = await secureDirectory(directory.source);
    // A nested search directory must be real at every component. An absolute
    // symlink may resolve to a different writable location inside the namespace.
    for (const paths of Object.values(profile.runtime!.searchPaths)) {
      for (const path of paths) {
        if (path.startsWith(directory.path + '/'))
          await secureDirectory(join(source, path.slice(directory.path.length + 1)));
      }
    }
    if (source.split('/').length < 4 || mounts.some((m) => m.source === source))
      throw policyInvalid();
    mounts.push({ source, destination, access: 'READ_ONLY' });
  }
  if (profile.persistentHomeDirectory !== undefined) {
    const source = await secureDirectory(profile.persistentHomeDirectory);
    // Never follow a persisted link when masking the reserved image namespace.
    const reserved = await lstat(join(source, '.mar')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw policyInvalid(error);
      return undefined;
    });
    if (reserved && !reserved.isDirectory()) throw policyInvalid();
    mounts.push({ source, destination: '/home/mar', access: 'READ_WRITE' });
  }
  if (profile.temporaryDirectory?.kind === 'MOUNT')
    mounts.push({
      source: await secureDirectory(profile.temporaryDirectory.source),
      destination: '/tmp',
      access: 'READ_WRITE'
    });
  for (const [index, mount] of mounts.entries()) {
    for (const other of mounts.slice(index + 1)) {
      if (mount.destination === other.destination) throw policyInvalid();
      const parent = withinSandboxPath(mount.destination, other.destination)
        ? mount
        : withinSandboxPath(other.destination, mount.destination)
          ? other
          : undefined;
      if (parent !== undefined) {
        const child = parent === mount ? other : mount;
        if (parent.destination === '/home/mar') {
          if (!generatedImagesSandboxPath(child.destination) || child.access !== 'READ_ONLY')
            throw policyInvalid();
        } else if (parent.access !== 'READ_ONLY' || child.access !== 'READ_WRITE')
          throw policyInvalid();
      }
      if (mount.source === other.source) {
        if (
          mount.access !== other.access ||
          mount.destination === '/home/mar' ||
          other.destination === '/home/mar'
        )
          throw policyInvalid();
        continue;
      }
      if (within(mount.source, other.source) || within(other.source, mount.source))
        throw policyInvalid();
    }
  }
  const ordered = [...mounts].sort(compareMountDestinations);
  await prepareNestedMountDestinations(ordered);
  return ordered;
}

async function secureDirectory(path: string): Promise<string> {
  if (!isAbsolute(path)) throw policyInvalid();
  try {
    const metadata = await lstat(path);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw policyInvalid();
    const canonical = await realpath(path);
    if (canonical !== resolve(path)) throw policyInvalid();
    return canonical;
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw policyInvalid(error);
  }
}

export async function workingDirectory(
  request: LocalProcessSpawnRequest,
  mounts: readonly SandboxMount[],
  configuration: BubblewrapSandboxExecutorOptions['profile']['workingDirectory']
): Promise<string> {
  const selected = configuration ?? { kind: 'SANDBOX', path: '/tmp' };
  if (selected.kind === 'REQUEST') return await sandboxPath(request.cwd, mounts);
  const path = normalizedSandboxPath(selected.path);
  if (path === '/tmp' || path === '/home/mar') return path;
  const mount = [...mounts]
    .sort((left, right) => right.destination.length - left.destination.length)
    .find(
      (candidate) =>
        path === candidate.destination || withinSandboxPath(candidate.destination, path)
    );
  if (mount === undefined) throw policyInvalid();
  const suffix = posix.relative(mount.destination, path).split('/').filter(Boolean);
  await secureDirectory(join(mount.source, ...suffix));
  return path;
}

async function sandboxPath(path: string, mounts: readonly SandboxMount[]): Promise<string> {
  const canonical = await secureDirectory(path);
  const mount = [...mounts]
    .sort((left, right) => right.source.length - left.source.length)
    .find((candidate) => canonical === candidate.source || within(candidate.source, canonical));
  if (mount === undefined) throw policyInvalid();
  const suffix = relative(mount.source, canonical).split(sep).filter(Boolean);
  return suffix.length === 0 ? mount.destination : posix.join(mount.destination, ...suffix);
}

function sandboxDestination(path: string, access: LinuxSandboxMount['access']): string {
  const normalized = normalizedSandboxPath(path);
  if (generatedImagesSandboxPath(normalized)) {
    if (access !== 'READ_ONLY') throw policyInvalid();
    return normalized;
  }
  if (
    normalized === '/' ||
    RESERVED_SANDBOX_ROOTS.some(
      (root) =>
        normalized === root ||
        withinSandboxPath(root, normalized) ||
        withinSandboxPath(normalized, root)
    )
  )
    throw policyInvalid();
  return normalized;
}

function normalizedSandboxPath(path: string): string {
  if (
    !path.startsWith('/') ||
    path.includes('\0') ||
    path.includes('\\') ||
    posix.normalize(path) !== path ||
    posix.resolve(path) !== path
  )
    throw policyInvalid();
  return path;
}

function generatedImagesSandboxPath(path: string): boolean {
  const segments = posix.relative(GENERATED_IMAGES_SANDBOX_ROOT, path).split('/').filter(Boolean);
  return (
    withinSandboxPath(GENERATED_IMAGES_SANDBOX_ROOT, path) &&
    segments.length === 2 &&
    safePathSegment(segments[0]!) &&
    segments[1] === 'generated_images'
  );
}

function safePathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 255 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\')
  );
}

function compareMountDestinations(left: SandboxMount, right: SandboxMount): number {
  const depth =
    left.destination.split('/').filter(Boolean).length -
    right.destination.split('/').filter(Boolean).length;
  return depth === 0 ? left.destination.localeCompare(right.destination, 'en-US') : depth;
}

async function prepareNestedMountDestinations(mounts: readonly SandboxMount[]): Promise<void> {
  for (const [index, mount] of mounts.entries()) {
    const parent = mounts
      .slice(0, index)
      .filter((candidate) => withinSandboxPath(candidate.destination, mount.destination))
      .sort((left, right) => right.destination.length - left.destination.length)[0];
    // Image destinations are created on a fresh tmpfs, never in persisted user data.
    if (parent === undefined || parent.destination === '/home/mar') continue;
    const suffix = relative(parent.destination, mount.destination).split(sep).filter(Boolean);
    const target = join(parent.source, ...suffix);
    try {
      const metadata = await lstat(target);
      if (
        !metadata.isDirectory() ||
        metadata.isSymbolicLink() ||
        (await realpath(target)) !== resolve(target)
      )
        throw policyInvalid();
    } catch (error) {
      if (error instanceof AgentError) throw error;
      throw policyInvalid(error);
    }
  }
}

export function sandboxDirectoryArguments(mounts: readonly SandboxMount[]): string[] {
  const directories = new Set<string>(['/home', '/home/mar']);
  for (const mount of mounts) {
    const segments = mount.destination.split('/').filter(Boolean);
    let current = '';
    for (const segment of segments) {
      current = `${current}/${segment}`;
      directories.add(current);
    }
  }
  return [...directories]
    .sort((left, right) => {
      const depth =
        left.split('/').filter(Boolean).length - right.split('/').filter(Boolean).length;
      return depth === 0 ? left.localeCompare(right, 'en-US') : depth;
    })
    .flatMap((directory) => ['--dir', directory]);
}

/** Only relative descendants of explicitly mounted, non-overlapping trees are searchable. */
export function snapshotRuntime(input: LinuxSandboxRuntime): LinuxSandboxRuntime {
  if (
    !input ||
    typeof input.name !== 'string' ||
    !/^[a-z][a-z0-9_]{0,47}$/u.test(input.name) ||
    input.name === 'node' ||
    !Array.isArray(input.directories) ||
    !input.directories.length ||
    input.directories.length > 16 ||
    !input.searchPaths ||
    typeof input.searchPaths !== 'object' ||
    Array.isArray(input.searchPaths)
  )
    throw policyInvalid();
  const relativePath = (path: string) =>
    typeof path === 'string' &&
    path.length <= 512 &&
    path
      .split('/')
      .every((part) => /^[a-zA-Z0-9._-]+$/u.test(part) && part !== '.' && part !== '..');
  const directories = input.directories.map((dir) => {
    if (
      !dir ||
      typeof dir.source !== 'string' ||
      dir.source.length > 4096 ||
      !isAbsolute(dir.source) ||
      resolve(dir.source) !== dir.source ||
      !relativePath(dir.path)
    )
      throw policyInvalid();
    return { source: dir.source, path: dir.path };
  });
  const searchPaths = Object.fromEntries(
    Object.entries(input.searchPaths).map(([key, paths]) => {
      if (
        !['PATH', 'PYTHONPATH', 'NODE_PATH', 'XDG_DATA_DIRS'].includes(key) ||
        !Array.isArray(paths) ||
        paths.length > 16 ||
        paths.some(
          (path) =>
            !relativePath(path) ||
            !directories.some((dir) => path === dir.path || path.startsWith(dir.path + '/'))
        )
      )
        throw policyInvalid();
      return [key, [...paths]];
    })
  );
  return { name: input.name, directories, searchPaths };
}

/** Only Host-selected executable leaves can enter the sealed command directory. */
export function snapshotCommands(commands: NonNullable<BubblewrapSandboxProfile['commands']>) {
  if (!Array.isArray(commands) || commands.length > 64) throw policyInvalid();
  const names = new Set<string>();
  for (const command of commands) {
    if (
      typeof command?.name !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u.test(command.name) ||
      names.has(command.name) ||
      typeof command.source !== 'string' ||
      !isAbsolute(command.source)
    )
      throw policyInvalid();
    names.add(command.name);
  }
  return commands.map(({ name, source }) => ({ name, source }));
}

/** Host assets retain absolute module URLs, but cannot overlay or widen profile mounts. */
export async function trustedRuntimeMounts(
  directories: readonly string[],
  mounts: readonly SandboxMount[]
): Promise<readonly SandboxMount[]> {
  if (!Array.isArray(directories) || directories.length > 16) throw policyInvalid();
  const result: SandboxMount[] = [];
  for (const path of directories) {
    if (typeof path !== 'string' || path.length > 4096) throw policyInvalid();
    const source = await secureDirectory(path);
    if (source.split('/').filter(Boolean).length < 3) throw policyInvalid();
    const overlaps = (left: string, right: string) =>
      left === right || within(left, right) || within(right, left);
    if (
      mounts.some(
        (mount) => overlaps(source, mount.source) || overlaps(source, mount.destination)
      ) ||
      ['/home/mar', '/runtime', '/etc', '/proc', '/dev', '/run', '/tmp'].some((root) =>
        overlaps(source, root)
      )
    )
      throw policyInvalid();
    // These trees are already exposed read-only by the fixed runtime policy.
    if (['/usr', '/bin', '/sbin', '/lib', '/lib64'].some((root) => within(root, source))) continue;
    if (result.some((mount) => overlaps(source, mount.source))) throw policyInvalid();
    result.push({ source, destination: source, access: 'READ_ONLY' });
  }
  return result;
}

export function within(parent: string, candidate: string): boolean {
  const relation = relative(parent, candidate);
  return relation.length > 0 && relation !== '..' && !relation.startsWith(`..${sep}`);
}

function withinSandboxPath(parent: string, candidate: string): boolean {
  const relation = posix.relative(parent, candidate);
  return relation.length > 0 && relation !== '..' && !relation.startsWith('../');
}
