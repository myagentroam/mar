import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ComputerUseRuntimeError,
  ManagedComputerUseRuntime
} from '../../src/computer-use-runtime.js';
import { computerUseRuntimeVersion } from '../../src/computer-use-runtime-version.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mar-computer-runtime-'));
  roots.push(root);
  const packageRoot = join(root, 'package');
  const source = join(packageRoot, 'runtime');
  const entry = Buffer.from(
    'export const CuaDriver = { create() { throw new Error("test fixture"); } };\n'
  );
  const nativeLibrary = Buffer.from('fixture native library');
  const entryPath = 'node_modules/@trycua/cua-driver/dist/index.js';
  const nativePath = 'node_modules/@trycua/cua-driver-linux-x64-gnu/index.node';
  await mkdir(join(source, 'node_modules/@trycua/cua-driver/dist'), { recursive: true });
  await mkdir(join(source, 'node_modules/@trycua/cua-driver-linux-x64-gnu'), { recursive: true });
  await writeFile(join(source, entryPath), entry);
  await writeFile(join(source, nativePath), nativeLibrary);
  await writeFile(
    join(source, 'manifest.json'),
    JSON.stringify({
      formatVersion: 2,
      runtimeVersion: computerUseRuntimeVersion,
      platform: 'linux',
      architecture: 'x64',
      entry: entryPath,
      files: [
        {
          path: entryPath,
          size: entry.byteLength,
          sha256: createHash('sha256').update(entry).digest('hex')
        },
        {
          path: nativePath,
          size: nativeLibrary.byteLength,
          sha256: createHash('sha256').update(nativeLibrary).digest('hex')
        }
      ]
    })
  );
  await writeFile(
    join(packageRoot, 'package.json'),
    JSON.stringify({
      name: '@myagentroam/computer-runtime-linux-x64',
      version: computerUseRuntimeVersion
    })
  );
  const runtime = new ManagedComputerUseRuntime('linux', 'x64', (specifier) => {
    expect(specifier).toBe('@myagentroam/computer-runtime-linux-x64/package.json');
    return join(packageRoot, 'package.json');
  });
  return { root, source, packageRoot, entryPath, runtime };
}

describe('ManagedComputerUseRuntime', () => {
  it('reuses a successfully verified execution directory without repeating the package lookup', async () => {
    const { runtime, source } = await fixture();
    const verify = vi.spyOn(runtime, 'verifyInstalled');
    expect(verify).not.toHaveBeenCalled();
    await expect(runtime.directoryForExecution()).resolves.toBe(source);
    await expect(runtime.directoryForExecution()).resolves.toBe(source);
    expect(verify).toHaveBeenCalledOnce();
  });

  it('reports a missing package to the tool without exposing its lookup diagnostics', async () => {
    const lookupFailure = new Error('Could not resolve package from a private installation path');
    const runtime = new ManagedComputerUseRuntime('linux', 'x64', () => {
      throw lookupFailure;
    });
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({ cause: lookupFailure });
    const execution = runtime.directoryForExecution();
    await expect(execution).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_MISSING',
      message: expect.stringContaining('Reinstall Node')
    });
    await expect(execution).rejects.not.toHaveProperty('cause');
  });

  it('uses the original installed runtime directory without copying or writing it', async () => {
    const { runtime, source, entryPath } = await fixture();
    await expect(runtime.verifyInstalled()).resolves.toBe(source);
    const file = join(source, entryPath);
    await writeFile(file, 'damaged');
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_INTEGRITY_FAILED'
    });
    await expect(readFile(file, 'utf8')).resolves.toBe('damaged');
  });

  it('reports a platform dependency whose files were not installed', async () => {
    const { runtime, source } = await fixture();
    await rm(source, { recursive: true });
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_MISSING'
    });
  });

  it('rejects a damaged platform runtime instead of falling back to a host package', async () => {
    const { runtime, source, entryPath } = await fixture();
    await writeFile(join(source, entryPath), 'damaged');
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_INTEGRITY_FAILED'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it('rejects a runtime whose native library was modified', async () => {
    const { runtime, source } = await fixture();
    await writeFile(
      join(source, 'node_modules/@trycua/cua-driver-linux-x64-gnu/index.node'),
      'tampered'
    );
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_INTEGRITY_FAILED'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it('rejects a manifest that names a different bundled entry than the Cua loader uses', async () => {
    const { runtime, source, entryPath } = await fixture();
    const otherEntry = 'node_modules/@trycua/cua-driver/dist/other.js';
    const manifestPath = join(source, 'manifest.json');
    const manifest = await readFile(manifestPath, 'utf8');
    await rename(join(source, entryPath), join(source, otherEntry));
    await writeFile(manifestPath, manifest.replaceAll(entryPath, otherEntry));

    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_MANIFEST_INVALID'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it('rejects symbolic links in an installed runtime', async () => {
    const { runtime, source, root, entryPath } = await fixture();
    const outside = join(root, 'outside-sdk.js');
    await writeFile(outside, 'export const CuaDriver = {};\n');
    await rm(join(source, entryPath));
    await symlink(outside, join(source, entryPath));
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_MANIFEST_INVALID'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it('rejects an installed runtime root that is a symbolic link', async () => {
    const { runtime, source, root } = await fixture();
    const linkedSource = join(root, 'linked-runtime');
    await rename(source, linkedSource);
    await symlink(linkedSource, source, 'dir');
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_MANIFEST_INVALID'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it('reports a stable package identity error', async () => {
    const { runtime, packageRoot } = await fixture();
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: '@myagentroam/computer-runtime-linux-x64',
        version: '0.9.94'
      })
    );
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_PACKAGE_INVALID'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it.each([
    ['win32', 'x64', '@myagentroam/computer-runtime-win32-x64'],
    ['win32', 'arm64', '@myagentroam/computer-runtime-win32-arm64'],
    ['darwin', 'x64', '@myagentroam/computer-runtime-darwin-x64'],
    ['darwin', 'arm64', '@myagentroam/computer-runtime-darwin-arm64'],
    ['linux', 'arm64', '@myagentroam/computer-runtime-linux-arm64'],
    ['linux', 'x64', '@myagentroam/computer-runtime-linux-x64']
  ] as const)('resolves the managed runtime for %s %s', async (platform, architecture, name) => {
    const requested: string[] = [];
    const runtime = new ManagedComputerUseRuntime(platform, architecture, (specifier) => {
      requested.push(specifier);
      throw new Error('package omitted');
    });
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_MISSING'
    });
    expect(requested).toEqual([`${name}/package.json`]);
    const nodePackage = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8')
    );
    expect(nodePackage.optionalDependencies[name]).toBe(`workspace:${computerUseRuntimeVersion}`);
    const packagePath = fileURLToPath(
      new URL(
        `../../../packages/computer-runtime-${platform}-${architecture}/package.json`,
        import.meta.url
      )
    );
    const metadata = JSON.parse(await readFile(packagePath, 'utf8')) as {
      name: string;
      version: string;
      os: string[];
      cpu: string[];
    };
    expect(metadata).toMatchObject({
      name,
      version: computerUseRuntimeVersion,
      os: [platform],
      cpu: [architecture]
    });
  });

  it('rejects unsupported platform pairs before resolving a package', async () => {
    let resolved = false;
    const runtime = new ManagedComputerUseRuntime('freebsd', 'x64', () => {
      resolved = true;
      throw new Error('unexpected lookup');
    });
    await expect(runtime.verifyInstalled()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_PLATFORM_UNSUPPORTED'
    } satisfies Partial<ComputerUseRuntimeError>);
    expect(resolved).toBe(false);
  });
});
