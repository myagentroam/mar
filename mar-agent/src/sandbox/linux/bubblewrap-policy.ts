import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { AgentError } from '../../error.js';
import type { LocalProcessSpawnRequest } from '../../process/contracts.js';
import { prepareLocalShellProcess } from '../../host/local-shell.js';
import { seccompFilter } from './bubblewrap-seccomp.js';
import { policyInvalid, unavailable } from './sandbox-error.js';
import {
  resolveMounts,
  snapshotRuntime,
  snapshotCommands,
  workingDirectory,
  trustedRuntimeMounts,
  sandboxDirectoryArguments,
  within,
  type SandboxMount
} from './sandbox-mounts.js';
import {
  LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION,
  type BubblewrapSandboxProfile,
  type BubblewrapSandboxExecutorOptions
} from './profile.js';

// A dot-prefixed leaf cannot collide with the named public runtime.
const commandRoot = '/runtime/.commands';
const SANDBOX_PATH =
  '/runtime/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const CURSOR_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
// Linux counts threads against RLIMIT_NPROC, including multi-process browser workers.
const SANDBOX_PROCESS_LIMIT = 1024;
const SANDBOX_OPEN_FILE_LIMIT = 1024;
const SANDBOX_FILE_SIZE_BYTES = 1024 * 1024 * 1024;
// Leave space for the Host's namespace around a bounded extension identifier.
const SAFE_ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/u;
// Fontconfig and LibreOffice resolve required host configuration through absolute /etc paths
// and /usr symlinks. Keep this allowlist read-only and never broaden it to the full /etc tree.
const READ_ONLY_SYSTEM_CONFIGURATION_DIRECTORIES = ['/etc/fonts', '/etc/libreoffice'] as const;
const FORBIDDEN_ENVIRONMENT_NAMES = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'XDG_DATA_DIRS',
  'PYTHONPATH',
  'PYTHONHOME',
  'BASH_ENV',
  'ENV',
  'SSH_AUTH_SOCK',
  // Only the trusted process owner supplies these, including after shell startup.
  'MAR_AGENT_SESSION_ID',
  'MAR_AGENT_EXECUTION_ID'
]);

export async function compileBubblewrapPolicy(
  options: BubblewrapSandboxExecutorOptions,
  bubblewrapPath: string,
  request: LocalProcessSpawnRequest
) {
  request.signal?.throwIfAborted();
  if (process.platform !== 'linux') throw unavailable();
  const profile = snapshotSandboxProfile(options.profile);
  request = snapshotRequest(request);
  await validateBackend(bubblewrapPath);
  const mounts = await resolveMounts(profile);
  const runtimeMounts = await trustedRuntimeMounts(request.runtimeDirectories ?? [], mounts);
  const { cwd, command, env } = await prepareSandboxCommand(
    profile,
    mounts,
    runtimeMounts,
    request
  );
  return {
    profile,
    mounts,
    runtimeMounts,
    ...(profile.maxMemoryBytes === undefined ? {} : { maxMemoryBytes: profile.maxMemoryBytes }),
    ...(profile.memoryLimitMode === undefined ? {} : { memoryLimitMode: profile.memoryLimitMode }),
    executable: bubblewrapPath,
    arguments: compileArguments(profile, mounts, cwd, env, runtimeMounts),
    command,
    seccomp: seccompFilter(process.arch),
    detached: request.detached,
    ...(request.signal === undefined ? {} : { signal: request.signal })
  };
}

export function snapshotRequest(request: LocalProcessSpawnRequest): LocalProcessSpawnRequest {
  return {
    ...request,
    environment: { ...request.environment },
    ...(request.environmentKeys ? { environmentKeys: [...request.environmentKeys] } : {}),
    ...(request.environmentOverrides
      ? { environmentOverrides: { ...request.environmentOverrides } }
      : {}),
    ...(request.args === undefined ? {} : { args: [...request.args] }),
    ...(request.runtimeDirectories === undefined || !Array.isArray(request.runtimeDirectories)
      ? {}
      : { runtimeDirectories: [...request.runtimeDirectories] }),
    ...(request.owner === undefined ? {} : { owner: { ...request.owner } })
  };
}

export async function prepareSandboxCommand(
  profile: BubblewrapSandboxProfile,
  mounts: readonly SandboxMount[],
  runtimeMounts: readonly SandboxMount[],
  request: LocalProcessSpawnRequest
) {
  // Apply the sandbox policy before creating private startup-override variables.
  const protectedPaths = runtimeEnvironment(profile);
  const environment = { ...Object.fromEntries(explicitEnvironment(request)), ...protectedPaths };
  const shellRequest = prepareLocalShellProcess({
    ...request,
    environment,
    loginSearchBase: {},
    environmentKeys: Object.keys(environment),
    environmentOverrides: {
      ...Object.fromEntries(
        Object.entries(request.environmentOverrides ?? {})
          .filter(
            ([name, value]) =>
              SAFE_ENVIRONMENT_NAME.test(name) &&
              !FORBIDDEN_ENVIRONMENT_NAMES.has(name) &&
              (value === undefined || Object.hasOwn(environment, name))
          )
          .map(([name, value]) => [name, value === undefined ? undefined : environment[name]])
      ),
      ...protectedPaths
    }
  });
  const cwd = await workingDirectory(request, mounts, profile.workingDirectory);
  const command = sandboxCommand(shellRequest, [...mounts, ...runtimeMounts]);
  return { cwd, command, env: commandEnvironment(profile, shellRequest) };
}

export function snapshotSandboxProfile(
  inputProfile: BubblewrapSandboxProfile
): BubblewrapSandboxProfile {
  validateProfile(inputProfile);
  return {
    ...inputProfile,
    ...(inputProfile.commands !== undefined
      ? { commands: snapshotCommands(inputProfile.commands) }
      : {}),
    ...(inputProfile.runtime === undefined
      ? {}
      : { runtime: snapshotRuntime(inputProfile.runtime) }),
    ...(inputProfile.mounts === undefined
      ? {}
      : { mounts: inputProfile.mounts.map((mount) => ({ ...mount })) }),
    ...(inputProfile.temporaryDirectory === undefined
      ? {}
      : { temporaryDirectory: { ...inputProfile.temporaryDirectory } }),
    ...(inputProfile.workingDirectory === undefined
      ? {}
      : { workingDirectory: { ...inputProfile.workingDirectory } })
  };
}

function compileArguments(
  profile: BubblewrapSandboxProfile,
  mounts: readonly SandboxMount[],
  cwd: string,
  env: Record<string, string>,
  runtimeMounts: readonly SandboxMount[]
): string[] {
  const networkMode = profile.networkMode ?? 'NONE';
  const temporaryDirectory = profile.temporaryDirectory ?? { kind: 'EPHEMERAL' };
  const args = [
    '--unshare-user',
    '--unshare-pid',
    ...(networkMode === 'UNRESTRICTED' ? [] : ['--unshare-net']),
    '--unshare-uts',
    '--unshare-ipc',
    '--unshare-cgroup-try',
    '--disable-userns',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
    '--hostname',
    'mar-hosted',
    '--clearenv',
    '--setenv',
    'PATH',
    SANDBOX_PATH,
    '--setenv',
    'HOME',
    '/home/mar',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--setenv',
    'LC_ALL',
    'C.UTF-8',
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--tmpfs',
    '/',
    ...runtimeMountArguments(),
    // Seal the directory too: a writable PATH entry would allow command injection.
    ...(profile.commands?.length
      ? [
          '--tmpfs',
          commandRoot,
          ...profile.commands.flatMap(({ name, source }) => [
            '--ro-bind',
            source,
            commandRoot + '/' + name
          ]),
          '--remount-ro',
          commandRoot
        ]
      : []),
    // A read-only leaf bind alone leaves its tmpfs parents writable. Isolate and
    // seal this runtime tree without remounting the workspace or HOME.
    ...(profile.runtime ? ['--tmpfs', '/runtime/' + profile.runtime.name] : []),
    ...sandboxDirectoryArguments(runtimeMounts),
    ...runtimeMounts.flatMap((mount) => ['--ro-bind', mount.source, mount.destination]),
    ...sandboxDirectoryArguments(mounts),
    ...(temporaryDirectory.kind === 'EPHEMERAL' ? ['--tmpfs', '/tmp'] : []),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/run'
  ];
  for (const mount of mounts) {
    args.push(
      mount.access === 'READ_WRITE' ? '--bind' : '--ro-bind',
      mount.source,
      mount.destination
    );
    if (mount.destination === '/home/mar') args.push('--tmpfs', '/home/mar/.mar');
  }
  if (profile.runtime) args.push('--remount-ro', '/runtime/' + profile.runtime.name);
  for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value);
  args.push('--seccomp', '4', '--chdir', cwd);
  return args;
}

function commandEnvironment(profile: BubblewrapSandboxProfile, request: LocalProcessSpawnRequest) {
  const env: Record<string, string> = {};
  if (request.owner !== undefined) {
    if (
      !CURSOR_SAFE_ID.test(request.owner.sessionId) ||
      (request.owner.executionId !== undefined && !CURSOR_SAFE_ID.test(request.owner.executionId))
    )
      throw policyInvalid();
    env.MAR_AGENT_SESSION_ID = request.owner.sessionId;
    if (request.owner.executionId !== undefined)
      env.MAR_AGENT_EXECUTION_ID = request.owner.executionId;
  }
  return {
    ...env,
    ...Object.fromEntries(explicitEnvironment(request)),
    ...runtimeEnvironment(profile)
  };
}

// Apply to direct spawns and restore after login. Never copy these values from request.env.
function runtimeEnvironment(profile: BubblewrapSandboxProfile): Record<string, string> {
  const runtime = profile.runtime;
  const path = profile.commands?.length ? commandRoot + ':' + SANDBOX_PATH : SANDBOX_PATH;
  const env: Record<string, string> = profile.commands?.length ? { PATH: path } : {};
  if (!runtime) return env;
  const root = '/runtime/' + runtime.name;
  env['MAR_' + runtime.name.toUpperCase() + '_HOME'] = root;
  for (const [name, paths] of Object.entries(runtime.searchPaths)) {
    if (!paths.length) continue;
    const defaults =
      name === 'PATH' ? [path] : name === 'XDG_DATA_DIRS' ? ['/usr/local/share', '/usr/share'] : [];
    env[name] = [...defaults, ...paths.map((path) => root + '/' + path)].join(':');
  }
  return env;
}

async function validateBackend(path: string): Promise<void> {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o111) === 0)
      throw unavailable();
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw unavailable(error);
  }
}

function validateProfile(profile: BubblewrapSandboxExecutorOptions['profile']): void {
  if (
    profile === null ||
    typeof profile !== 'object' ||
    profile.policyVersion !== LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION ||
    (profile.maxMemoryBytes !== undefined &&
      (!Number.isSafeInteger(profile.maxMemoryBytes) || profile.maxMemoryBytes <= 0)) ||
    (profile.memoryLimitMode !== undefined &&
      profile.memoryLimitMode !== 'REQUIRED' &&
      profile.memoryLimitMode !== 'BEST_EFFORT') ||
    (profile.networkMode !== undefined &&
      profile.networkMode !== 'NONE' &&
      profile.networkMode !== 'UNRESTRICTED') ||
    (profile.persistentHomeDirectory !== undefined &&
      typeof profile.persistentHomeDirectory !== 'string') ||
    (profile.mounts !== undefined && !Array.isArray(profile.mounts))
  )
    throw policyInvalid();
  for (const mount of profile.mounts ?? []) {
    if (
      mount === null ||
      typeof mount !== 'object' ||
      typeof mount.source !== 'string' ||
      typeof mount.destination !== 'string' ||
      (mount.access !== 'READ_ONLY' && mount.access !== 'READ_WRITE')
    )
      throw policyInvalid();
  }
  const temporaryDirectory = profile.temporaryDirectory;
  if (
    temporaryDirectory !== undefined &&
    (temporaryDirectory === null ||
      typeof temporaryDirectory !== 'object' ||
      (temporaryDirectory.kind !== 'EPHEMERAL' &&
        (temporaryDirectory.kind !== 'MOUNT' || typeof temporaryDirectory.source !== 'string')))
  )
    throw policyInvalid();
  const workingDirectory = profile.workingDirectory;
  if (
    workingDirectory !== undefined &&
    (workingDirectory === null ||
      typeof workingDirectory !== 'object' ||
      (workingDirectory.kind !== 'REQUEST' &&
        (workingDirectory.kind !== 'SANDBOX' || typeof workingDirectory.path !== 'string')))
  )
    throw policyInvalid();
}

function sandboxCommand(
  request: LocalProcessSpawnRequest,
  mounts: readonly SandboxMount[]
): readonly string[] {
  const command =
    request.shell === undefined || request.shell === false
      ? [sandboxExecutable(request.command, mounts), ...(request.args ?? [])]
      : [
          sandboxExecutable(typeof request.shell === 'string' ? request.shell : '/bin/sh', mounts),
          '-c',
          request.command,
          ...(request.args ?? [])
        ];
  return [
    '/usr/bin/prlimit',
    `--nproc=${SANDBOX_PROCESS_LIMIT}:${SANDBOX_PROCESS_LIMIT}`,
    `--nofile=${SANDBOX_OPEN_FILE_LIMIT}:${SANDBOX_OPEN_FILE_LIMIT}`,
    `--fsize=${SANDBOX_FILE_SIZE_BYTES}:${SANDBOX_FILE_SIZE_BYTES}`,
    '--',
    ...command
  ];
}

function sandboxExecutable(command: string, mounts: readonly SandboxMount[]): string {
  if (!isAbsolute(command)) return command;
  const canonical = resolve(command);
  const nodeRuntimeDirectory = resolve(process.execPath, '..', '..');
  if (
    nodeRuntimeDirectory !== '/usr' &&
    (canonical === nodeRuntimeDirectory || within(nodeRuntimeDirectory, canonical))
  ) {
    const suffix = relative(nodeRuntimeDirectory, canonical).split(sep).filter(Boolean);
    return suffix.length === 0 ? '/runtime/node' : posix.join('/runtime/node', ...suffix);
  }
  const mount = [...mounts]
    .sort((left, right) => right.source.length - left.source.length)
    .find((candidate) => canonical === candidate.source || within(candidate.source, canonical));
  if (mount !== undefined) {
    const suffix = relative(mount.source, canonical).split(sep).filter(Boolean);
    return suffix.length === 0 ? mount.destination : posix.join(mount.destination, ...suffix);
  }
  if (
    ['/usr', '/bin', '/sbin', '/lib', '/lib64'].some(
      (root) => canonical === root || within(root, canonical)
    )
  )
    return canonical;
  throw policyInvalid();
}

function explicitEnvironment(
  request: LocalProcessSpawnRequest
): readonly (readonly [string, string])[] {
  const entries: Array<readonly [string, string]> = [];
  const seen = new Set<string>();
  for (const name of request.environmentKeys ?? []) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (!SAFE_ENVIRONMENT_NAME.test(name)) throw policyInvalid();
    if (FORBIDDEN_ENVIRONMENT_NAMES.has(name)) continue;
    const value = request.environment[name];
    if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > 32_768)
      throw policyInvalid();
    entries.push([name, value]);
  }
  return entries;
}

function runtimeMountArguments(): string[] {
  const args: string[] = [];
  const nodeRuntimeDirectory = resolve(process.execPath, '..', '..');
  if (nodeRuntimeDirectory !== '/usr')
    args.push(
      '--dir',
      '/runtime',
      '--dir',
      '/runtime/node',
      '--ro-bind',
      nodeRuntimeDirectory,
      '/runtime/node'
    );
  for (const path of ['/usr', '/bin', '/sbin', '/lib', '/lib64']) {
    if (!existsSync(path)) continue;
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink()) args.push('--symlink', readlinkSync(path), path);
    else if (metadata.isDirectory()) args.push('--ro-bind', path, path);
  }
  for (const path of READ_ONLY_SYSTEM_CONFIGURATION_DIRECTORIES) {
    if (!existsSync(path) || !lstatSync(path).isDirectory()) continue;
    args.push('--ro-bind', path, path);
  }
  for (const path of [
    '/etc/host.conf',
    '/etc/hosts',
    '/etc/ld.so.cache',
    '/etc/resolv.conf',
    '/etc/passwd',
    '/etc/group',
    '/etc/nsswitch.conf',
    '/etc/localtime',
    '/etc/ssl/certs'
  ]) {
    if (existsSync(path)) args.push('--ro-bind', path, path);
  }
  return args;
}
