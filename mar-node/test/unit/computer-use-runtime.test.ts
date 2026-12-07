import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { NodeConfig } from '../../src/config.js';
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
  const config: NodeConfig = {
    serverUrl: 'https://server.example',
    allowedRoots: [root],
    dataDirectory: 'data',
    computerUse: { enabled: true }
  };
  const configPath = join(root, 'node.json');
  let installCount = 0;
  const createRuntime = () =>
    new ManagedComputerUseRuntime(
      () => config,
      configPath,
      'linux',
      'x64',
      async (runtimePackage) => {
        installCount += 1;
        expect(runtimePackage).toEqual({
          name: '@myagentroam/computer-runtime-linux-x64',
          version: computerUseRuntimeVersion
        });
        return packageRoot;
      }
    );
  return {
    root,
    source,
    packageRoot,
    entryPath,
    runtime: createRuntime(),
    createRuntime,
    installCount: () => installCount
  };
}

describe('ManagedComputerUseRuntime', () => {
  it('verifies and atomically installs the bundled runtime into Node private data', async () => {
    const { runtime } = await fixture();
    const [runtimeDirectory, concurrentDirectory] = await Promise.all([
      runtime.ensure(),
      runtime.ensure()
    ]);
    // The activated artifact is a directory; the adapter resolves the pinned
    // SDK entry inside it, so a file path here would break loading.
    expect(concurrentDirectory).toBe(runtimeDirectory);
    expect(
      runtimeDirectory.endsWith(
        join('computer-use', 'runtime', `${computerUseRuntimeVersion}-linux-x64`)
      )
    ).toBe(true);
    // The activated package layout carries the manifest verified at installation.
    await expect(readFile(join(runtimeDirectory, 'manifest.json'), 'utf8')).resolves.toContain(
      computerUseRuntimeVersion
    );
    await expect(runtime.ensure()).resolves.toBe(runtimeDirectory);
  });

  it('serializes installation across runtime instances and reuses the installed version', async () => {
    const fixtureValue = await fixture();
    const [first, second] = await Promise.all([
      fixtureValue.runtime.ensure(),
      fixtureValue.createRuntime().ensure()
    ]);
    expect(second).toBe(first);
    expect(fixtureValue.installCount()).toBe(1);
  });

  it('replaces a damaged installed version from the verified package', async () => {
    const fixtureValue = await fixture();
    const runtimeDirectory = await fixtureValue.runtime.ensure();
    const entry = join(runtimeDirectory, fixtureValue.entryPath);
    await writeFile(entry, 'damaged');
    await expect(fixtureValue.createRuntime().ensure()).resolves.toBe(runtimeDirectory);
    await expect(readFile(entry, 'utf8')).resolves.toContain('CuaDriver');
    expect(fixtureValue.installCount()).toBe(2);
  });

  it('rejects a damaged platform runtime instead of falling back to a host package', async () => {
    const { runtime, source, entryPath } = await fixture();
    await writeFile(join(source, entryPath), 'damaged');
    await expect(runtime.ensure()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_INTEGRITY_FAILED'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it('rejects a runtime whose native library was modified', async () => {
    const { runtime, source } = await fixture();
    await writeFile(
      join(source, 'node_modules/@trycua/cua-driver-linux-x64-gnu/index.node'),
      'tampered'
    );
    await expect(runtime.ensure()).rejects.toMatchObject({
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

    await expect(runtime.ensure()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_MANIFEST_INVALID'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it('rejects symbolic links in a downloaded runtime', async () => {
    const { runtime, source, root, entryPath } = await fixture();
    const outside = join(root, 'outside-sdk.js');
    await writeFile(outside, 'export const CuaDriver = {};\n');
    await rm(join(source, entryPath));
    await symlink(outside, join(source, entryPath));
    await expect(runtime.ensure()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_MANIFEST_INVALID'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it('rejects a downloaded runtime root that is a symbolic link', async () => {
    const { runtime, source, root } = await fixture();
    const linkedSource = join(root, 'linked-runtime');
    await rename(source, linkedSource);
    await symlink(linkedSource, source, 'dir');
    await expect(runtime.ensure()).rejects.toMatchObject({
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
    await expect(runtime.ensure()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_PACKAGE_INVALID'
    } satisfies Partial<ComputerUseRuntimeError>);
  });

  it('reports an unavailable package installation without probing another target', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-computer-runtime-missing-'));
    roots.push(root);
    const requested: string[] = [];
    const config: NodeConfig = {
      serverUrl: 'https://server.example',
      allowedRoots: [root],
      dataDirectory: 'data',
      computerUse: { enabled: true }
    };
    const runtime = new ManagedComputerUseRuntime(
      () => config,
      join(root, 'node.json'),
      'linux',
      'x64',
      async (runtimePackage) => {
        requested.push(runtimePackage.name);
        throw new Error('registry unavailable');
      }
    );
    await expect(runtime.ensure()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_INSTALL_FAILED'
    } satisfies Partial<ComputerUseRuntimeError>);
    expect(requested).toEqual(['@myagentroam/computer-runtime-linux-x64']);
  });

  it.each([
    ['win32', 'x64', '@myagentroam/computer-runtime-win32-x64'],
    ['win32', 'arm64', '@myagentroam/computer-runtime-win32-arm64'],
    ['darwin', 'x64', '@myagentroam/computer-runtime-darwin-x64'],
    ['darwin', 'arm64', '@myagentroam/computer-runtime-darwin-arm64'],
    ['linux', 'arm64', '@myagentroam/computer-runtime-linux-arm64'],
    ['linux', 'x64', '@myagentroam/computer-runtime-linux-x64']
  ] as const)('resolves the managed runtime for %s %s', async (platform, architecture, name) => {
    const root = await mkdtemp(join(tmpdir(), 'mar-computer-runtime-platform-'));
    roots.push(root);
    const config: NodeConfig = {
      serverUrl: 'https://server.example',
      allowedRoots: [root],
      dataDirectory: 'data',
      computerUse: { enabled: true }
    };
    const requested: string[] = [];
    const runtime = new ManagedComputerUseRuntime(
      () => config,
      join(root, 'node.json'),
      platform,
      architecture,
      async (runtimePackage) => {
        requested.push(runtimePackage.name);
        expect(runtimePackage.version).toBe(computerUseRuntimeVersion);
        throw new Error('registry unavailable');
      }
    );
    await expect(runtime.ensure()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_INSTALL_FAILED'
    } satisfies Partial<ComputerUseRuntimeError>);
    expect(requested).toEqual([name]);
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
    const root = await mkdtemp(join(tmpdir(), 'mar-computer-runtime-unsupported-'));
    roots.push(root);
    const config: NodeConfig = {
      serverUrl: 'https://server.example',
      allowedRoots: [root],
      dataDirectory: 'data',
      computerUse: { enabled: true }
    };
    let resolved = false;
    const runtime = new ManagedComputerUseRuntime(
      () => config,
      join(root, 'node.json'),
      'freebsd',
      'x64',
      async () => {
        resolved = true;
        return root;
      }
    );
    await expect(runtime.ensure()).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_PLATFORM_UNSUPPORTED'
    } satisfies Partial<ComputerUseRuntimeError>);
    expect(resolved).toBe(false);
  });
});
