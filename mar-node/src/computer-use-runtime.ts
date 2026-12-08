import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { computerUseRuntimeVersion } from './computer-use-runtime-version.js';
import { ComputerUseError } from './computer-use/contracts.js';
import { CUA_DRIVER_ENTRY } from './computer-use/cua-adapter.js';

const manifestSchema = z
  .object({
    formatVersion: z.literal(2),
    runtimeVersion: z.string().trim().min(1).max(128),
    platform: z.enum(['win32', 'darwin', 'linux']),
    architecture: z.enum(['x64', 'arm64']),
    // The managed manifest must describe the same entry the adapter will import.
    entry: z.literal(CUA_DRIVER_ENTRY),
    files: z
      .array(
        z
          .object({
            path: z.string().trim().min(1).max(512),
            size: z.number().int().nonnegative(),
            sha256: z.string().regex(/^[a-f0-9]{64}$/u)
          })
          .strict()
      )
      .min(1)
  })
  .strict();

type ManagedRuntimeManifest = z.infer<typeof manifestSchema>;
const supportedTargets = new Set([
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64'
]);
const resolveDependency = createRequire(import.meta.url).resolve;

export class ComputerUseRuntimeError extends ComputerUseError {
  constructor(code: string, options: { cause?: unknown } = {}) {
    super(
      code,
      code === 'COMPUTER_RUNTIME_MISSING'
        ? 'The bundled Cua Runtime is missing. Reinstall Node with its platform dependencies.'
        : 'The bundled Cua Runtime could not be prepared.',
      options
    );
    this.name = 'ComputerUseRuntimeError';
  }
}

/** Resolves and verifies the preinstalled platform dependency without writing or installing anything. */
export class ManagedComputerUseRuntime {
  #directory: string | undefined;

  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly architecture: string = process.arch,
    private readonly resolvePackage: (specifier: string) => string = resolveDependency
  ) {}

  /** Resolve the fixed dependency on first use, not when the feature switch changes. */
  async directoryForExecution(): Promise<string> {
    try {
      return (this.#directory ??= await this.verifyInstalled());
    } catch (error) {
      // Package and filesystem diagnostics can include private installation paths.
      throw new ComputerUseRuntimeError(
        error instanceof ComputerUseRuntimeError ? error.code : 'COMPUTER_RUNTIME_UNAVAILABLE'
      );
    }
  }

  async verifyInstalled(): Promise<string> {
    const target = `${this.platform}-${this.architecture}`;
    if (!supportedTargets.has(target))
      throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_PLATFORM_UNSUPPORTED');
    const name = `@myagentroam/computer-runtime-${target}`;
    let manifestPath: string;
    try {
      manifestPath = this.resolvePackage(`${name}/package.json`);
    } catch (cause) {
      throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MISSING', { cause });
    }
    await this.#verifyPackageMetadata(manifestPath, name);
    const directory = resolve(dirname(manifestPath), 'runtime');
    const manifest = await this.#readManifest(directory);
    if (
      manifest.runtimeVersion !== computerUseRuntimeVersion ||
      manifest.platform !== this.platform ||
      manifest.architecture !== this.architecture
    )
      throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MANIFEST_INVALID');
    await this.#verify(directory, manifest);
    return directory;
  }

  async #readManifest(directory: string): Promise<ManagedRuntimeManifest> {
    try {
      const path = resolve(directory, 'manifest.json');
      if (!(await lstat(path)).isFile())
        throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MANIFEST_INVALID');
      return manifestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    } catch (cause) {
      if (cause instanceof ComputerUseRuntimeError) throw cause;
      const missing = (cause as NodeJS.ErrnoException)?.code === 'ENOENT';
      throw new ComputerUseRuntimeError(
        missing ? 'COMPUTER_RUNTIME_MISSING' : 'COMPUTER_RUNTIME_MANIFEST_INVALID',
        { cause }
      );
    }
  }

  async #verify(directory: string, manifest: ManagedRuntimeManifest): Promise<void> {
    if (!(await lstat(directory)).isDirectory())
      throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MANIFEST_INVALID');
    const root = await realpath(directory);
    const paths = new Set<string>();
    for (const file of manifest.files) {
      const path = safeRuntimePath(directory, file.path);
      if (paths.has(path)) throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MANIFEST_INVALID');
      paths.add(path);
      const fileStat = await lstat(path).catch((cause) => {
        throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MISSING', { cause });
      });
      if (!fileStat.isFile() || !isWithin(root, await realpath(path)))
        throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MANIFEST_INVALID');
      const bytes = await readFile(path).catch((cause) => {
        throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MISSING', { cause });
      });
      if (
        bytes.byteLength !== file.size ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      )
        throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_INTEGRITY_FAILED');
    }
    const actualPaths = new Set(
      (await regularRuntimeFiles(directory))
        .filter((path) => relative(directory, path).split(sep).join('/') !== 'manifest.json')
        .map((path) => resolve(path))
    );
    if (actualPaths.size !== paths.size || [...actualPaths].some((path) => !paths.has(path)))
      throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MANIFEST_INVALID');
    const entry = safeRuntimePath(directory, manifest.entry);
    if (!paths.has(entry)) throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MANIFEST_INVALID');
  }

  async #verifyPackageMetadata(path: string, name: string): Promise<void> {
    try {
      if (!(await lstat(path)).isFile())
        throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_PACKAGE_INVALID');
      const metadata = z
        .object({ name: z.string(), version: z.string() })
        .passthrough()
        .parse(JSON.parse(await readFile(path, 'utf8')));
      if (metadata.name !== name || metadata.version !== computerUseRuntimeVersion)
        throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_PACKAGE_INVALID');
    } catch (cause) {
      if (cause instanceof ComputerUseRuntimeError) throw cause;
      throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_PACKAGE_INVALID', { cause });
    }
  }
}

function safeRuntimePath(root: string, path: string): string {
  const target = resolve(root, path);
  const suffix = relative(root, target);
  if (
    suffix.length === 0 ||
    suffix === '..' ||
    suffix.startsWith(`..${sep}`) ||
    resolve(root, suffix) !== target
  )
    throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MANIFEST_INVALID');
  return target;
}

function isWithin(root: string, target: string): boolean {
  const suffix = relative(root, target);
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`));
}

async function regularRuntimeFiles(directory: string): Promise<string[]> {
  const output: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) output.push(...(await regularRuntimeFiles(path)));
    else if (entry.isFile()) output.push(path);
    else throw new ComputerUseRuntimeError('COMPUTER_RUNTIME_MANIFEST_INVALID');
  }
  return output;
}
