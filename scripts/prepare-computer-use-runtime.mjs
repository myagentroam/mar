import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { computerRuntimeTargets } from './computer-runtime-packages.mjs';
import {
  buildCuaScriptExtension,
  computerUseIndicatorExecutable
} from './computer-use-runtime/build-native.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lockPath = resolve(root, 'scripts/computer-use-runtime.lock.json');
const execFileAsync = promisify(execFile);
const REGISTRY = 'https://registry.npmjs.org';

/**
 * Builds a managed Cua runtime tree from the locked npm tarballs and native scripts patch.
 *
 * The tree keeps the exact `node_modules/<scope>/<name>/...` layout the Cua SDK
 * resolves its platform `.node` and native library from, so activation only has
 * to verify and copy files. Lifecycle scripts are never executed: the tarballs
 * are unpacked with the system `tar`, not installed by a package manager.
 */
export async function prepareComputerUseRuntime(input, directory = root) {
  const lock =
    input.lock ??
    (await readComputerUseRuntimeLock(
      resolve(directory, 'scripts/computer-use-runtime.lock.json')
    ));
  const targetId = input.targetId;
  const target = computerRuntimeTargets.find(({ id }) => id === targetId);
  if (target === undefined) throw new Error('COMPUTER_RUNTIME_TARGET_INVALID');
  const packages = [...lock.packages.common, ...(lock.packages[targetId] ?? [])];
  if (packages.length === 0) throw new Error('COMPUTER_RUNTIME_TARGET_INVALID');
  // One layout only: the same helper the release sealer uses for its default.
  const outputRoot = resolve(
    input.sourceRoot ?? computerUseRuntimeSourceRoot(lock, input.environment, directory)
  );
  const output = resolve(outputRoot, target.id);
  if (!input.force && (await stat(output).catch(() => undefined)) !== undefined) {
    // Reuse only a tree that already carries the release proof; a half-written
    // or foreign directory must not be accepted as "prepared".
    await verifyPreparedComputerUseRuntime(output, lock, target.id);
    return output;
  }
  // A named output root may not exist yet; mkdtemp requires its parent.
  await mkdir(outputRoot, { recursive: true });
  const staging = await mkdtemp(resolve(outputRoot, `.staging-${target.id}-`));
  try {
    for (const runtimePackage of packages) {
      const tarball = await download(runtimePackage, staging);
      const unpacked = resolve(staging, `.unpack-${runtimePackage.name.replaceAll('/', '-')}`);
      await mkdir(unpacked, { recursive: true });
      // Some tar implementations read `C:\...` as `host:path`. Extract relative to the
      // staging directory so the same invocation works on every platform.
      await execFileAsync(
        'tar',
        ['-xzf', relative(staging, tarball), '-C', relative(staging, unpacked)],
        {
          cwd: staging,
          maxBuffer: 1024 * 1024,
          timeout: 120_000
        }
      );
      const destination = resolve(staging, 'node_modules', ...runtimePackage.name.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      await rm(destination, { recursive: true, force: true });
      await rename(resolve(unpacked, 'package'), destination);
      await rm(unpacked, { recursive: true, force: true });
      await rm(tarball, { force: true });
    }
    const native = await buildCuaScriptExtension({ directory, lock, target, staging });
    const platformPackage = packages.find(({ name }) => name.startsWith('@trycua/cua-driver-'));
    if (platformPackage === undefined) throw new Error('COMPUTER_RUNTIME_TARGET_INVALID');
    await copyFile(
      native.path,
      resolve(staging, 'node_modules', platformPackage.name, native.filename)
    );
    await rm(native.buildDirectory, { recursive: true, force: true });
    const entry = resolve(staging, lock.entry);
    if (!(await stat(entry)).isFile()) throw new Error('COMPUTER_RUNTIME_ENTRY_MISSING');
    const manifest = {
      formatVersion: 2,
      runtimeId: lock.runtimeId,
      driverVersion: lock.driverVersion,
      contractVersion: lock.contractVersion,
      target: targetId,
      entry: lock.entry
    };
    await writeFile(resolve(staging, 'runtime.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    // Release sealer proof: the staged tree is bound to the locked packages.
    await writeFile(
      resolve(staging, '.mar-runtime-source.json'),
      `${JSON.stringify(
        await expectedComputerUseRuntimeSource(
          lock,
          targetId,
          await computerUseRuntimeTreeSha256(staging)
        ),
        null,
        2
      )}\n`
    );
    await verifyPreparedComputerUseRuntime(staging, lock, targetId);
    await rm(output, { recursive: true, force: true });
    await mkdir(dirname(output), { recursive: true });
    await rename(staging, output);
    return output;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function download(runtimePackage, directory) {
  const url = `${REGISTRY}/${runtimePackage.name.replace('/', '%2f')}/-/${runtimePackage.name.split('/')[1]}-${runtimePackage.version}.tgz`;
  const response = await fetch(url);
  if (!response.ok) throw new Error('COMPUTER_RUNTIME_DOWNLOAD_FAILED');
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (actual !== runtimePackage.integrity) throw new Error('COMPUTER_RUNTIME_INTEGRITY_FAILED');
  const path = resolve(directory, `${runtimePackage.name.replaceAll('/', '-')}.tgz`);
  await writeFile(path, bytes);
  return path;
}

export async function readComputerUseRuntimeLock(path = lockPath) {
  // Release callers pass the lock file itself; the CLI passes a repository or
  // output directory. Both resolve to the same single lock, never a second one.
  const file = path.endsWith('.json')
    ? resolve(path)
    : resolve(path, 'scripts/computer-use-runtime.lock.json');
  return JSON.parse(await readFile(file, 'utf8'));
}

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = await prepareComputerUseRuntime({
    targetId: argument('target'),
    sourceRoot: argument('output-root'),
    force: process.argv.includes('--force')
  });
  console.log(output);
}

/**
 * Source-identity chain kept from the previous release line.
 *
 * The release sealer stages a prepared tree only after proving that the tree
 * still matches the locked inputs. The proof is a content digest of the whole
 * tree plus the locked package identities, written into the tree as
 * `.mar-runtime-source.json` by `prepareComputerUseRuntime` and re-derived by
 * `verifyPreparedComputerUseRuntime`. Names and argument order are part of the
 * release contract, so they stay as they were.
 */
export function defaultComputerUseRuntimeSourceRoot(lock, directory = root) {
  return resolve(directory, 'test/runs/computer-use-runtimes', lock.runtimeId);
}

export function computerUseRuntimeSourceRoot(lock, environment = process.env, directory = root) {
  const configured = environment['MAR_COMPUTER_USE_RUNTIME_SOURCE_ROOT']?.trim();
  return configured ? resolve(configured) : defaultComputerUseRuntimeSourceRoot(lock, directory);
}

export function currentComputerRuntimeId(platform = process.platform, architecture = process.arch) {
  const target = computerRuntimeTargets.find(
    (candidate) => candidate.platform === platform && candidate.architecture === architecture
  );
  if (target === undefined) throw new Error('COMPUTER_RUNTIME_HOST_UNSUPPORTED');
  return target.id;
}

export async function computerUseRuntimeTreeSha256(directory) {
  const hash = createHash('sha256');
  const files = [];
  const walk = async (current) => {
    for (const child of (await readdir(current, { withFileTypes: true })).sort((left, right) =>
      left.name.localeCompare(right.name, 'en')
    )) {
      const path = resolve(current, child.name);
      if (child.isDirectory()) await walk(path);
      else if (!child.isFile()) throw new Error('COMPUTER_RUNTIME_FILE_TYPE_INVALID');
      // The identity file describes this tree; hashing it into the tree would
      // make the digest impossible to reproduce after it is written.
      else if (child.name !== '.mar-runtime-source.json') files.push(path);
    }
  };
  await walk(directory);
  for (const path of files) {
    hash.update(relative(directory, path).split(sep).join('/'));
    hash.update('\0');
    hash.update(await readFile(path));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export async function expectedComputerUseRuntimeSource(lock, targetId, runtimeTreeSha256) {
  const target = computerRuntimeTargets.find(({ id }) => id === targetId);
  if (target === undefined) throw new Error('COMPUTER_RUNTIME_TARGET_INVALID');
  const packages = [...lock.packages.common, ...(lock.packages[targetId] ?? [])];
  if (packages.length === 0) throw new Error('COMPUTER_RUNTIME_TARGET_INVALID');
  return {
    formatVersion: 2,
    runtimeId: lock.runtimeId,
    driverVersion: lock.driverVersion,
    contractVersion: lock.contractVersion,
    target: targetId,
    entry: lock.entry,
    runtimeTreeSha256,
    nativeSource: lock.nativeSource,
    packages: packages.map(({ name, version, integrity }) => ({ name, version, integrity }))
  };
}

export async function verifyPreparedComputerUseRuntime(source, lock, targetId) {
  let actual;
  try {
    actual = JSON.parse(await readFile(resolve(source, '.mar-runtime-source.json'), 'utf8'));
  } catch {
    throw new Error('COMPUTER_RUNTIME_SOURCE_IDENTITY_INVALID');
  }
  const expected = await expectedComputerUseRuntimeSource(
    lock,
    targetId,
    await computerUseRuntimeTreeSha256(source)
  );
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    // Report the differing identity fields: the digest alone cannot say whether
    // the tree or the recorded lock inputs changed.
    const keys = [...new Set([...Object.keys(actual), ...Object.keys(expected)])];
    const diff = keys
      .filter((key) => JSON.stringify(actual[key]) !== JSON.stringify(expected[key]))
      .map((key) => `${key}=${JSON.stringify(actual[key])}!=${JSON.stringify(expected[key])}`);
    throw new Error(`COMPUTER_RUNTIME_SOURCE_IDENTITY_INVALID: ${diff.join(' ')}`);
  }
  if (targetId.startsWith('linux-') || targetId.startsWith('darwin-')) {
    // The tree digest covers bytes, not mode. Reject a candidate that would fail before dispatch.
    const indicator = await stat(resolve(source, computerUseIndicatorExecutable)).catch(
      () => undefined
    );
    if (!indicator?.isFile() || (process.platform !== 'win32' && (indicator.mode & 0o100) === 0))
      throw new Error('COMPUTER_RUNTIME_INDICATOR_INVALID');
  }
  return actual;
}
