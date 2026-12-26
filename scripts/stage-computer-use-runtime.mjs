import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computerRuntimeTarget, computerRuntimeTargets } from './computer-runtime-packages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function stageComputerUseRuntime(input, directory = root) {
  const platform = closed(input.platform, ['win32', 'darwin', 'linux'], 'PLATFORM_INVALID');
  const architecture = closed(input.architecture, ['x64', 'arm64'], 'ARCHITECTURE_INVALID');
  const target = computerRuntimeTarget(platform, architecture);
  if (target === undefined) throw new Error('COMPUTER_RUNTIME_TARGET_INVALID');
  const runtimeVersion = bounded(input.runtimeVersion, 'RUNTIME_VERSION_INVALID');
  const source = resolve(input.source);
  const sourceStat = await stat(source);
  if (!sourceStat.isDirectory()) throw new Error('COMPUTER_RUNTIME_SOURCE_INVALID');
  // The Node adapter imports the fixed SDK entry; staging cannot override it.
  const { entry } = target;
  const entryStat = await stat(resolve(source, entry)).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  });
  if (!entryStat?.isFile()) throw new Error('COMPUTER_RUNTIME_ENTRY_MISSING');
  const output = resolve(directory, target.path, 'runtime');
  await rm(output, { recursive: true, force: true });
  await mkdir(dirname(output), { recursive: true });
  await cp(source, output, {
    recursive: true,
    dereference: true,
    force: false,
    errorOnExist: true
  });
  await rm(resolve(output, 'manifest.json'), { force: true });
  await rm(resolve(output, 'runtime.json'), { force: true });
  // The release proof file belongs to the prepared source tree only; it must
  // not travel inside the published runtime package.
  await rm(resolve(output, '.mar-runtime-source.json'), { force: true });
  // Published runtime packages must not ship source maps: the release gate
  // rejects them. They are removed from the copied tree itself, not just from
  // the manifest, so the bytes that get packed stay clean.
  await removeSourceMaps(output);
  await copyFile(
    resolve(directory, 'scripts/computer-use-runtime-NOTICES.md'),
    resolve(output, 'THIRD_PARTY_NOTICES.md')
  );
  const files = await computerRuntimeFiles(output);
  const manifest = {
    formatVersion: 2,
    runtimeVersion,
    platform,
    architecture,
    entry,
    files
  };
  await writeFile(resolve(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

// Use the same inventory for staging and checking an unpacked benchmark baseline.
export async function computerRuntimeFiles(output) {
  const files = [];
  for (const path of await regularFiles(output)) {
    if (path === resolve(output, 'manifest.json')) continue;
    const bytes = await readFile(path);
    files.push({
      path: relative(output, path).split(sep).join('/'),
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex')
    });
  }
  files.sort((left, right) => left.path.localeCompare(right.path, 'en'));
  return files;
}

export async function stageAllComputerUseRuntimes(input, directory = root) {
  const sourceRoot = resolve(input.sourceRoot);
  const runtimeVersion = bounded(input.runtimeVersion, 'RUNTIME_VERSION_INVALID');
  const manifests = [];
  for (const target of computerRuntimeTargets)
    manifests.push(
      await stageComputerUseRuntime(
        {
          source: resolve(sourceRoot, target.id),
          platform: target.platform,
          architecture: target.architecture,
          runtimeVersion
        },
        directory
      )
    );
  return manifests;
}

async function removeSourceMaps(directory) {
  for (const child of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, child.name);
    if (child.isDirectory()) await removeSourceMaps(path);
    else if (child.isFile() && child.name.endsWith('.map')) await rm(path, { force: true });
  }
}

async function regularFiles(directory) {
  const output = [];
  for (const child of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, child.name);
    if (child.isDirectory()) output.push(...(await regularFiles(path)));
    else if (child.isFile()) output.push(path);
    else throw new Error('COMPUTER_RUNTIME_FILE_TYPE_INVALID');
  }
  return output;
}

function closed(value, options, code) {
  if (!options.includes(value)) throw new Error(code);
  return value;
}

function bounded(value, code) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128)
    throw new Error(code);
  return value.trim();
}

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sourceRoot = argument('source-root');
  if (sourceRoot !== undefined)
    await stageAllComputerUseRuntimes({
      sourceRoot,
      runtimeVersion: argument('runtime-version')
    });
  else
    await stageComputerUseRuntime({
      source: argument('source'),
      platform: argument('platform'),
      architecture: argument('architecture'),
      runtimeVersion: argument('runtime-version')
    });
}
