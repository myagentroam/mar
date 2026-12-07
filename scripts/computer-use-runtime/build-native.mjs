import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const platforms = {
  linux: ['unknown-linux-gnu', 'libcua_driver_sdk.so'],
  darwin: ['apple-darwin', 'libcua_driver_sdk.dylib'],
  win32: ['pc-windows-msvc', 'cua_driver_sdk.dll']
};

/** Build-time only: change the Cua library, not its Node SDK, native loader or script engine. */
export async function buildCuaScriptExtension({ directory, lock, target, staging }) {
  if (target.platform !== process.platform || target.architecture !== process.arch)
    throw new Error(
      'COMPUTER_RUNTIME_BUILD_HOST_MISMATCH: prepare the runtime on its target platform'
    );
  const source = lock.nativeSource;
  const patch = resolve(directory, 'scripts/computer-use-runtime/mar-native-script.patch');
  if (
    createHash('sha256')
      .update(await readFile(patch))
      .digest('hex') !== source.patchSha256
  )
    throw new Error('COMPUTER_RUNTIME_PATCH_INTEGRITY_FAILED');

  const buildDirectory = resolve(staging, '.native-build');
  const checkout = resolve(buildDirectory, 'source');
  await mkdir(checkout, { recursive: true });
  const archive = resolve(buildDirectory, 'cua.tar.gz');
  const response = await fetch(`https://codeload.github.com/trycua/cua/tar.gz/${source.commit}`);
  if (!response.ok || response.body === null)
    throw new Error('COMPUTER_RUNTIME_SOURCE_DOWNLOAD_FAILED');
  await pipeline(response.body, createWriteStream(archive));
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(archive)) digest.update(chunk);
  if (digest.digest('hex') !== source.archiveSha256)
    throw new Error('COMPUTER_RUNTIME_SOURCE_INTEGRITY_FAILED');
  // Use a relative archive path so tar cannot mistake a Windows drive for a host.
  await exec(
    'tar',
    [
      '-xzf',
      'cua.tar.gz',
      '-C',
      'source',
      '--strip-components=1',
      // This Linux image-test symlink is not used by the SDK build and cannot
      // be extracted by the Windows runner's tar.
      '--exclude=*/libs/images/linux/fixtures/tone'
    ],
    { cwd: buildDirectory, timeout: 120_000 }
  );
  await applyNativeScriptPatch(checkout, patch);

  const [suffix, filename] = platforms[target.platform];
  const triple = `${target.architecture === 'x64' ? 'x86_64' : 'aarch64'}-${suffix}`;
  const cargoTarget = resolve(buildDirectory, 'target');
  const args = [
    'build',
    '--locked',
    '--release',
    '-p',
    'cua-driver-sdk',
    '--target',
    triple,
    '--target-dir',
    cargoTarget
  ];
  if (target.platform === 'linux') args.push('--features', 'portal-input');
  const env =
    target.platform === 'darwin'
      ? { ...process.env, MACOSX_DEPLOYMENT_TARGET: '13.0' }
      : process.env;
  await new Promise((resolveBuild, reject) => {
    const child = spawn('cargo', args, {
      cwd: resolve(checkout, 'libs/cua-driver/rust'),
      env,
      stdio: 'inherit'
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolveBuild();
      else reject(new Error('COMPUTER_RUNTIME_NATIVE_BUILD_FAILED'));
    });
  });
  const path = resolve(cargoTarget, triple, 'release', filename);
  if (!(await stat(path)).isFile()) throw new Error('COMPUTER_RUNTIME_NATIVE_BUILD_FAILED');
  return { path, filename, buildDirectory };
}

export async function applyNativeScriptPatch(checkout, patch) {
  // The tarball is not a Git worktree. Discovering the enclosing product repo
  // makes git apply treat the patch paths as outside cwd and silently skip them.
  const cwd = await realpath(checkout);
  await exec('git', ['apply', '--whitespace=nowarn', patch], {
    cwd,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(cwd) }
  });
}
