import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  access,
  chmod,
  copyFile,
  cp,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
  mkdir
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { readReleaseVersions, validateVersionGroups } from '../../scripts/product-versions.mjs';
import { productCheckCommands } from '../../scripts/product-ci.mjs';
import { cleanBuildOutput } from '../../scripts/clean-build-output.mjs';
import {
  checkBuildDirectory,
  unexpectedNpmPackageFiles
} from '../../scripts/check-release-artifacts.mjs';
import {
  stageAllComputerUseRuntimes,
  stageComputerUseRuntime
} from '../../scripts/stage-computer-use-runtime.mjs';
import {
  computerUseRuntimeSourceRoot,
  computerUseRuntimeTreeSha256,
  currentComputerRuntimeId,
  defaultComputerUseRuntimeSourceRoot,
  expectedComputerUseRuntimeSource,
  readComputerUseRuntimeLock,
  verifyPreparedComputerUseRuntime
} from '../../scripts/prepare-computer-use-runtime.mjs';
import { computerRuntimeTargets } from '../../scripts/computer-runtime-packages.mjs';
import { binariesTargets } from '../../scripts/binaries-packages.mjs';

const ossRoot = fileURLToPath(new URL('../..', import.meta.url));

test('release build checks reject private repository tooling references without rejecting generic repo URLs', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-release-build-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const entry = join(directory, 'index.js');
  await writeFile(entry, 'export const source = "https://github.com/example/repo/issues";\n');
  await checkBuildDirectory(directory);
  for (const path of [
    'harness/routes.json',
    'repo/routes.json',
    'repo/benchmarks.json',
    'scripts/repo/context.mjs',
    'docs/guides/REPO_ENGINEERING.md'
  ]) {
    await writeFile(entry, `export const source = ${JSON.stringify(path)};\n`);
    await assert.rejects(
      checkBuildDirectory(directory),
      /contains private or enterprise-protected/u
    );
  }
});

test('release build checks reject forbidden files independently of their contents', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-release-build-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'index.js'), 'export {};\n');
  await mkdir(join(directory, 'repo'));
  await writeFile(join(directory, 'repo', 'issues.json'), '{}');
  await checkBuildDirectory(directory);
  const tooling = /private tooling files/u;
  for (const [parent, name, reason] of [
    ['repo', 'routes.json', tooling],
    ['assets/repo', 'benchmarks.json', tooling],
    ['assets/scripts/repo', 'context.mjs', tooling],
    ['docs/guides', 'REPO_ENGINEERING.md', tooling],
    ['assets', 'index.js.map', /source maps/u],
    ['assets', 'private.ts', /TypeScript source/u]
  ]) {
    await mkdir(join(directory, parent), { recursive: true });
    const file = join(directory, parent, name);
    await writeFile(file, '');
    await assert.rejects(checkBuildDirectory(directory), reason);
    await rm(file);
  }
});

test('Node packages allow only the declared public config type and reject other source artifacts', () => {
  assert.deepEqual(
    unexpectedNpmPackageFiles('@myagentroam/node', [
      'package.json',
      'dist/main.js',
      'dist/config.d.ts',
      'scripts/browser-bin/playwright-cli',
      'scripts/browser-bin/playwright-cli.cmd',
      'scripts/browser-bin/playwright-isolated.json',
      'scripts/browser-bin/other-tool',
      'dist/internal.d.ts',
      'dist/config.ts',
      'dist/main.js.map'
    ]),
    ['scripts/browser-bin/other-tool', 'dist/internal.d.ts', 'dist/config.ts', 'dist/main.js.map']
  );
  assert.deepEqual(unexpectedNpmPackageFiles('@myagentroam/server', ['dist/config.d.ts']), [
    'dist/config.d.ts'
  ]);
  for (const name of ['agent', 'agent-extension-subagent', 'protocol', 'code-navigation']) {
    assert.deepEqual(
      unexpectedNpmPackageFiles(`@myagentroam/${name}`, ['dist/index.js', 'dist/index.d.ts']),
      []
    );
  }
});

test('only the Agent distributes a complete, pinned QuickJS runtime without build inputs', async () => {
  const directory = join(ossRoot, 'mar-agent');
  const files = JSON.parse(
    execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
      cwd: directory,
      encoding: 'utf8',
      shell: process.platform === 'win32'
    })
  )[0].files.map(({ path }) => path);
  const runtime = files.filter((name) => name.startsWith('vendor/'));
  const lock = JSON.parse(
    await readFile(join(directory, 'vendor/quickjs/quickjs.lock.json'), 'utf8')
  );
  assert.deepEqual(
    runtime.sort(),
    Object.keys(lock.runtime)
      .map((name) => `vendor/quickjs/runtime/${name}`)
      .sort()
  );
  assert.ok(runtime.includes('vendor/quickjs/runtime/emscripten-module.wasm'));
  assert.deepEqual(unexpectedNpmPackageFiles('@myagentroam/agent', runtime), []);
  for (const pkg of ['agent-extension-subagent', 'node', 'protocol'])
    assert.deepEqual(unexpectedNpmPackageFiles(`@myagentroam/${pkg}`, runtime), runtime);
  const forbidden = ['vendor/quickjs/runtime/other.wasm', 'vendor/quickjs/rebuild.sh'];
  assert.deepEqual(unexpectedNpmPackageFiles('@myagentroam/agent', forbidden), forbidden);
});

test('QuickJS verification rejects missing pins and modified runtime bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mar-quickjs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const recipe = join(root, 'vendor/quickjs');
  await cp(join(ossRoot, 'mar-agent/vendor/quickjs'), recipe, { recursive: true });
  await copyFile(join(ossRoot, 'mar-agent/package.json'), join(root, 'package.json'));
  const linked = join(root, 'linked-recipe');
  await symlink(recipe, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const verify = () =>
    execFileSync(process.execPath, [join(linked, 'verify.mjs')], { stdio: 'pipe' });
  verify();
  const wasm = 'emscripten-module.wasm';
  await writeFile(join(recipe, 'runtime', wasm), 'corrupted');
  assert.throws(verify, /SHA-256 mismatch/u);
  const path = join(recipe, 'quickjs.lock.json');
  const lock = JSON.parse(await readFile(path, 'utf8'));
  delete lock.runtime[wasm];
  await writeFile(path, JSON.stringify(lock));
  assert.throws(verify, /QuickJS runtime pins/u);
  lock.runtime['other.wasm'] = lock.runtime['index.mjs'];
  await writeFile(path, JSON.stringify(lock));
  assert.throws(verify, /QuickJS runtime pins: missing emscripten-module.wasm/u);
});

test('public package inspection accepts the exact runtime browser helpers only in Node', () => {
  const helpers = [
    'cancel-launch.mjs',
    'close-scope.mjs',
    'launch-lock.mjs',
    'playwright-cli',
    'playwright-cli.cmd',
    'playwright-isolated.json',
    'sandbox/playwright-cli',
    'sandbox/package.json',
    'sandbox/index.js',
    'sandbox/index.mjs',
    'sandbox/lib-common.js',
    'sandbox/lib-program.js',
    'sandbox/lib-runner.js',
    'sandbox/lib-transform-babelBundle.js',
    'sandbox/lib-util.js',
    'sandbox/suite.js',
    'sandbox/suite.mjs',
    'sandbox/config.json',
    'shared-resource.mjs'
  ].map((name) => `scripts/browser-bin/${name}`);
  const unknown = 'scripts/browser-bin/unknown.mjs';
  assert.deepEqual(unexpectedNpmPackageFiles('@myagentroam/node', [...helpers, unknown]), [
    unknown
  ]);
  assert.deepEqual(unexpectedNpmPackageFiles('@myagentroam/agent', helpers), helpers);
});

test('the independent subagent peer resolves the unpublished workspace Agent from source', async () => {
  const extension = JSON.parse(
    await readFile(join(ossRoot, 'mar-agent/extensions/subagent/package.json'), 'utf8')
  );
  assert.equal(extension.peerDependencies['@myagentroam/agent'], 'workspace:*');
  assert.equal(extension.devDependencies['@myagentroam/agent'], 'workspace:*');
  const node = JSON.parse(await readFile(join(ossRoot, 'mar-node/package.json'), 'utf8'));
  assert.equal(Object.hasOwn(node.dependencies, extension.name), false);
});

test('public product build and version checks remain separate from release orchestration', async () => {
  const packageJson = JSON.parse(await readFile(join(ossRoot, 'package.json'), 'utf8'));
  const scripts = packageJson.scripts;
  assert.deepEqual(
    Object.keys(scripts).filter((name) => name.startsWith('release:')),
    []
  );
  assert.equal(Object.hasOwn(scripts, 'test:release'), false);
  assert.equal(scripts['check:versions'], 'node scripts/product-versions.mjs');
  assert.equal(scripts['test:build'], 'node --test test/unit/*.test.mjs');
});

test('product build and unit gates include the subagent and internal marctl packages', async () => {
  const { scripts } = JSON.parse(await readFile(join(ossRoot, 'package.json'), 'utf8'));
  assert.match(scripts.build, /--filter @myagentroam\/agent-extension-subagent(?:\.\.\.)?\s/u);
  assert.match(scripts['test:unit'], /--filter @myagentroam\/marctl test:unit(?:\s|$)/u);
  assert.match(scripts['test:unit'], /--filter @myagentroam\/connectors test:unit(?:\s|$)/u);
  assert.match(
    scripts['test:unit'],
    /--filter @myagentroam\/agent-extension-subagent test(?:\s|$)/u
  );
});

test('ESLint ignores staged Web distribution but keeps Server source and tests', async () => {
  const eslint = new ESLint({ cwd: ossRoot });
  assert.equal(await eslint.isPathIgnored('mar-server/web/assets/vendor.js'), true);
  assert.equal(await eslint.isPathIgnored('mar-server/src/main.ts'), false);
  assert.equal(await eslint.isPathIgnored('test/unit/product-build.test.mjs'), false);
});

test('public CI helper lists only product checks and excludes private release commands', () => {
  const commands = productCheckCommands('Nightly-RUN');
  assert.deepEqual(commands, [
    ['frozen-install', 'pnpm', ['install', '--frozen-lockfile']],
    ['lint', 'pnpm', ['lint']],
    ['check:versions', 'pnpm', ['check:versions']],
    ['check:public-boundary', 'pnpm', ['check:public-boundary']],
    ['typecheck', 'pnpm', ['typecheck']],
    ['test:unit', 'pnpm', ['test:unit']],
    ['build', 'pnpm', ['build']],
    ['test:build', 'pnpm', ['test:build']],
    ['check:release-artifacts', 'pnpm', ['check:release-artifacts']],
    ['test:e2e', 'pnpm', ['test:e2e']],
    [
      'server-docker-build',
      'docker',
      ['build', '--target', 'server', '--tag', 'myagentroam-server-ci:nightly-run', '.']
    ]
  ]);
  assert.equal(
    commands.some(
      ([, command, args]) =>
        command === 'pnpm' &&
        args.some((argument) => argument.startsWith('release:') || argument === 'test:smoke')
    ),
    false
  );
});

test('root typecheck builds common declaration prerequisites before recursive checks', async () => {
  const packageJson = JSON.parse(await readFile(join(ossRoot, 'package.json'), 'utf8'));
  assert.equal(
    packageJson.scripts.typecheck,
    'pnpm --filter @myagentroam/protocol build && pnpm --filter @myagentroam/code-navigation build && pnpm --filter @myagentroam/browser-vnc build && pnpm --filter @myagentroam/agent build && pnpm --filter @myagentroam/connectors build && pnpm --filter @myagentroam/server-core build && pnpm -r typecheck && tsc -p tsconfig.tests.json'
  );
});

test('all main packages require one stable release version', () => {
  const commonVersions = ['1.2.0', '1.2.0', '1.2.0'];
  assert.deepEqual(validateVersionGroups(['1.2.0', '1.2.0'], commonVersions), {
    productVersion: '1.2.0',
    commonVersion: '1.2.0'
  });
  assert.throws(
    () => validateVersionGroups(['1.2.1'], commonVersions),
    /RELEASE_VERSION_GROUP_MISMATCH/u
  );
  assert.throws(() => validateVersionGroups(['1.2.0', '1.2.1'], commonVersions));
  assert.throws(() =>
    validateVersionGroups(
      ['1.2.0'],
      commonVersions.map((version, index) => (index === 1 ? '1.1.5' : version))
    )
  );
  assert.throws(() => validateVersionGroups(['1.2.0-rc.1'], commonVersions));
});

test('Node pins binaries while navigation, Web features and CLI remain private workspace modules', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-release-version-lines-'));
  try {
    const packages = [
      ...[
        '.',
        'mar-server',
        'ee/server',
        'ee/web',
        'mar-web-console',
        'packages/server-core',
        'packages/web-core',
        'mar-agent/extensions/subagent'
      ].map((path) => [path, { version: '1.0.0' }]),
      ['packages/protocol', { name: '@myagentroam/protocol', version: '1.0.0' }],
      ['mar-agent', { name: '@myagentroam/agent', version: '1.0.0' }],
      [
        'mar-node',
        {
          name: '@myagentroam/node',
          version: '1.0.0',
          dependencies: {
            '@myagentroam/binaries': 'workspace:0.9.7'
          }
        }
      ],
      [
        'packages/binaries',
        {
          name: '@myagentroam/binaries',
          version: '0.9.7',
          optionalDependencies: Object.fromEntries(
            binariesTargets.map(({ name }) => [name, '0.9.7'])
          )
        }
      ],
      ...binariesTargets.map(({ path, name, id }) => {
        const [platform, architecture] = id.split('-');
        return [path, { name, version: '0.9.7', os: [platform], cpu: [architecture] }];
      }),
      [
        'packages/code-navigation',
        { name: '@myagentroam/code-navigation', version: '0.9.7', private: true }
      ],
      ...['file-preview', 'code-editor', 'markdown-preview', 'streaming-ui'].map((name) => [
        `packages/${name}`,
        { name: `@myagentroam/${name}`, version: '1.0.0', private: true }
      ]),
      ['packages/connectors', { name: '@myagentroam/connectors', version: '1.0.0', private: true }],
      ['packages/marctl', { name: '@myagentroam/marctl', version: '1.0.0', private: true }]
    ];
    for (const [path, pkg] of packages) {
      await mkdir(join(directory, path), { recursive: true });
      await writeFile(join(directory, path, 'package.json'), JSON.stringify(pkg));
    }
    assert.deepEqual(await readReleaseVersions(directory), {
      productVersion: '1.0.0',
      commonVersion: '1.0.0',
      binariesVersion: '0.9.7'
    });
    const marctlFile = join(directory, 'packages/marctl/package.json');
    const marctl = JSON.parse(await readFile(marctlFile, 'utf8'));
    await writeFile(marctlFile, JSON.stringify({ ...marctl, private: false }));
    await assert.rejects(readReleaseVersions(directory), /RELEASE_MARCTL_PACKAGE_PUBLIC/u);
    await writeFile(marctlFile, JSON.stringify({ ...marctl, version: '1.0.1' }));
    await assert.rejects(readReleaseVersions(directory), /RELEASE_VERSION_GROUP_MISMATCH/u);
    const rootFile = join(directory, 'package.json');
    const rootManifest = await readFile(rootFile, 'utf8');
    await writeFile(rootFile, JSON.stringify(marctl));
    await writeFile(marctlFile, JSON.stringify({ ...marctl, name: '@myagentroam/not-marctl' }));
    await assert.rejects(readReleaseVersions(directory), /RELEASE_PACKAGE_NAME_INVALID/u);
    await writeFile(rootFile, rootManifest);
    await writeFile(marctlFile, JSON.stringify(marctl));
    const targetFile = join(directory, binariesTargets[0].path, 'package.json');
    const target = JSON.parse(await readFile(targetFile, 'utf8'));
    target.version = '0.9.8';
    await writeFile(targetFile, JSON.stringify(target));
    await assert.rejects(readReleaseVersions(directory), /RELEASE_BINARIES_PLATFORM_INVALID/u);
    target.version = '0.9.7';
    await writeFile(targetFile, JSON.stringify(target));
    const nodePackage = join(directory, 'mar-node/package.json');
    const node = JSON.parse(await readFile(nodePackage, 'utf8'));
    node.dependencies['@myagentroam/binaries'] = 'workspace:1.0.0';
    await writeFile(nodePackage, JSON.stringify(node));
    await assert.rejects(readReleaseVersions(directory), /RELEASE_BINARIES_DEPENDENCY_INVALID/u);
    node.dependencies['@myagentroam/binaries'] = '0.9.7';
    await writeFile(nodePackage, JSON.stringify(node));
    await assert.rejects(readReleaseVersions(directory), /RELEASE_BINARIES_DEPENDENCY_INVALID/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('product Server Docker runtime removes first-party declarations and source maps', async () => {
  const dockerfile = await readFile(join(ossRoot, 'Dockerfile'), 'utf8');
  const connectorPackage = JSON.parse(
    await readFile(join(ossRoot, 'packages/connectors/package.json'), 'utf8')
  );
  assert.match(dockerfile, /COPY packages\/connectors packages\/connectors/u);
  assert.match(dockerfile, /COPY mar-agent mar-agent/u);
  // The Agent build also compiles the CLI subagent, which imports the workspace Agent.
  const dependencies = dockerfile.split('FROM dependencies AS web-build')[0];
  assert.match(
    dependencies,
    /COPY mar-agent\/extensions\/subagent\/package\.json .*\n[\s\S]*--filter @myagentroam\/agent-extension-subagent(?:\.\.\.)? install/u
  );
  assert.match(dockerfile, /RUN pnpm --filter @myagentroam\/agent\.\.\. build/u);
  assert.equal(connectorPackage.dependencies['@myagentroam/agent'], undefined);
  assert.equal(connectorPackage.devDependencies['@myagentroam/agent'], 'workspace:*');
  assert.match(dockerfile, /find \/runtime\/server -type f -name '\*\.map' -delete/u);
  assert.match(dockerfile, /find \/runtime\/server -type f -name '\*\.d\.ts' -delete/u);
});

test('build output cleanup removes stale artifacts without accepting parent paths', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-clean-build-'));
  try {
    await mkdir(join(directory, 'dist/old'), { recursive: true });
    await writeFile(join(directory, 'dist/old/protected.js'), '/* mar-release-protected */');
    await cleanBuildOutput('dist', directory);
    await assert.rejects(access(join(directory, 'dist')), { code: 'ENOENT' });
    await assert.rejects(cleanBuildOutput('../outside', directory), /BUILD_OUTPUT_PATH_INVALID/u);
    await assert.rejects(cleanBuildOutput(directory, directory), /BUILD_OUTPUT_PATH_INVALID/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('subagent build cleans stale output before compiling', async () => {
  const extension = JSON.parse(
    await readFile(join(ossRoot, 'mar-agent/extensions/subagent/package.json'), 'utf8')
  );
  const [cleanup, compile] = extension.scripts.build.split(' && ');
  assert.equal(cleanup, 'node ../../../scripts/clean-build-output.mjs dist');
  assert.equal(compile, 'tsc -p tsconfig.json');
  const directory = await mkdtemp(join(tmpdir(), 'mar-subagent-build-'));
  try {
    const extensionRoot = join(directory, 'mar-agent/extensions/subagent');
    await mkdir(join(extensionRoot, 'dist'), { recursive: true });
    await mkdir(join(directory, 'scripts'));
    await copyFile(
      join(ossRoot, 'scripts/clean-build-output.mjs'),
      join(directory, 'scripts/clean-build-output.mjs')
    );
    await writeFile(join(extensionRoot, 'dist/stale.js'), 'stale');
    execFileSync(process.execPath, cleanup.split(' ').slice(1), { cwd: extensionRoot });
    await assert.rejects(access(join(extensionRoot, 'dist/stale.js')), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Computer Use release staging copies a locked runtime and writes a hash manifest', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-computer-runtime-stage-'));
  try {
    const source = join(directory, 'source');
    const { entry } = computerRuntimeTargets.find(({ id }) => id === 'linux-x64');
    await mkdir(dirname(join(source, entry)), { recursive: true });
    await mkdir(join(directory, 'scripts'));
    await writeFile(join(directory, 'scripts/computer-use-runtime-NOTICES.md'), 'Cua notices');
    await writeFile(join(source, entry), 'runtime');
    await writeFile(join(source, `${entry}.map`), 'not distributed');
    await writeFile(join(source, '.mar-runtime-source.json'), '{}');
    const input = { source, platform: 'linux', architecture: 'x64', runtimeVersion: '0.10.1' };
    const manifest = await stageComputerUseRuntime(input, directory);
    assert.equal(manifest.formatVersion, 2);
    assert.equal(manifest.entry, entry);
    assert.deepEqual(
      new Set(manifest.files.map(({ path }) => path)),
      new Set([entry, 'THIRD_PARTY_NOTICES.md'])
    );
    assert.ok(manifest.files.every(({ sha256 }) => /^[a-f0-9]{64}$/u.test(sha256)));
    const staged = join(directory, 'packages/computer-runtime-linux-x64/runtime');
    await assert.rejects(access(join(staged, `${entry}.map`)), { code: 'ENOENT' });
    await assert.rejects(access(join(staged, '.mar-runtime-source.json')), { code: 'ENOENT' });
    assert.equal(await readFile(join(staged, 'THIRD_PARTY_NOTICES.md'), 'utf8'), 'Cua notices');
    const persisted = JSON.parse(
      await readFile(
        join(directory, 'packages/computer-runtime-linux-x64/runtime/manifest.json'),
        'utf8'
      )
    );
    assert.deepEqual(persisted, manifest);

    await writeFile(join(source, entry), 'replacement');
    await assert.rejects(stageComputerUseRuntime({ ...input, runtimeVersion: '' }, directory), {
      message: 'RUNTIME_VERSION_INVALID'
    });
    assert.equal(await readFile(join(staged, entry), 'utf8'), 'runtime');

    const foreignEntry = 'node_modules/@trycua/cua-driver/dist/foreign.js';
    await rename(join(source, entry), join(source, foreignEntry));
    await assert.rejects(stageComputerUseRuntime({ ...input, entry: foreignEntry }, directory), {
      message: 'COMPUTER_RUNTIME_ENTRY_MISSING'
    });
    assert.equal(await readFile(join(staged, entry), 'utf8'), 'runtime');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Computer Use release staging populates every platform package from one source root', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-computer-runtime-stage-all-'));
  try {
    const sourceRoot = join(directory, 'sources');
    await mkdir(join(directory, 'scripts'));
    await writeFile(join(directory, 'scripts/computer-use-runtime-NOTICES.md'), 'Cua notices');
    for (const target of computerRuntimeTargets) {
      const entry = join(sourceRoot, target.id, target.entry);
      await mkdir(dirname(entry), { recursive: true });
      await writeFile(entry, target.id);
    }
    const manifests = await stageAllComputerUseRuntimes(
      { sourceRoot, runtimeVersion: '0.10.1' },
      directory
    );
    assert.equal(manifests.length, computerRuntimeTargets.length);
    for (const target of computerRuntimeTargets) {
      const manifest = JSON.parse(
        await readFile(
          join(
            directory,
            `packages/computer-runtime-${target.platform}-${target.architecture}/runtime/manifest.json`
          ),
          'utf8'
        )
      );
      assert.equal(manifest.platform, target.platform);
      assert.equal(manifest.architecture, target.architecture);
      assert.equal(manifest.entry, target.entry);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Computer Use runtime lock covers every native package and has a deterministic default root', async () => {
  const lock = await readComputerUseRuntimeLock();
  assert.deepEqual(
    Object.keys(lock.packages)
      .filter((id) => id !== 'common')
      .sort(),
    computerRuntimeTargets.map(({ id }) => id).sort()
  );
  const directory = join(tmpdir(), 'mar-runtime-default');
  assert.equal(
    defaultComputerUseRuntimeSourceRoot(lock, directory),
    join(directory, 'test/runs/computer-use-runtimes', lock.runtimeId)
  );
  assert.equal(
    computerUseRuntimeSourceRoot(
      lock,
      { MAR_COMPUTER_USE_RUNTIME_SOURCE_ROOT: './prepared-runtimes' },
      directory
    ),
    resolve('./prepared-runtimes')
  );
  assert.equal(currentComputerRuntimeId('linux', 'x64'), 'linux-x64');
  assert.equal(lock.formatVersion, 2);
  const nativePatch = await readFile(
    join(ossRoot, 'scripts/computer-use-runtime/mar-native-script.patch')
  );
  assert.match(lock.nativeSource.commit, /^[0-9a-f]{40}$/u);
  assert.match(lock.nativeSource.archiveSha256, /^[0-9a-f]{64}$/u);
  assert.equal(
    lock.nativeSource.patchSha256,
    createHash('sha256').update(nativePatch).digest('hex')
  );
  assert.ok(computerRuntimeTargets.every(({ entry }) => lock.entry === entry));
  assert.ok(
    lock.packages.common.some(
      ({ name, version }) => name === '@trycua/cua-driver' && version === lock.driverVersion
    )
  );
  assert.ok(
    Object.values(lock.packages)
      .flat()
      .every(({ integrity }) => /^sha512-[\w+/]+={0,2}$/u.test(integrity))
  );
  assert.throws(
    () => currentComputerRuntimeId('freebsd', 'x64'),
    /COMPUTER_RUNTIME_HOST_UNSUPPORTED/u
  );
  for (const [target, suffix] of Object.entries({
    'win32-arm64': '-msvc',
    'linux-arm64': '-gnu',
    'darwin-x64': ''
  }))
    assert.ok(
      lock.packages[target].some(
        ({ name, version }) =>
          name === `@trycua/cua-driver-${target}${suffix}` && version === lock.driverVersion
      )
    );
});

test('Computer Use release accepts only a prepared runtime matching the source lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-runtime-source-identity-'));
  try {
    const lock = await readComputerUseRuntimeLock();
    const source = join(directory, 'linux-x64');
    const entry = join(source, lock.entry);
    const indicator = join(source, 'mar-computer-use-indicator');
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(entry, 'runtime');
    await writeFile(indicator, 'indicator', { mode: 0o755 });
    const identity = await expectedComputerUseRuntimeSource(
      lock,
      'linux-x64',
      await computerUseRuntimeTreeSha256(source)
    );
    await writeFile(
      join(source, '.mar-runtime-source.json'),
      `${JSON.stringify(identity, null, 2)}\n`
    );
    await assert.doesNotReject(verifyPreparedComputerUseRuntime(source, lock, 'linux-x64'));
    if (process.platform !== 'win32') {
      await chmod(indicator, 0o644);
      await assert.rejects(
        verifyPreparedComputerUseRuntime(source, lock, 'linux-x64'),
        /COMPUTER_RUNTIME_INDICATOR_INVALID/u
      );
      await chmod(indicator, 0o755);
    }
    await writeFile(entry, 'tampered');
    await assert.rejects(
      verifyPreparedComputerUseRuntime(source, lock, 'linux-x64'),
      /COMPUTER_RUNTIME_SOURCE_IDENTITY_INVALID/u
    );
    await writeFile(entry, 'runtime');
    await writeFile(
      join(source, '.mar-runtime-source.json'),
      JSON.stringify({ ...identity, runtimeId: 'untrusted-runtime' })
    );
    await assert.rejects(
      verifyPreparedComputerUseRuntime(source, lock, 'linux-x64'),
      /COMPUTER_RUNTIME_SOURCE_IDENTITY_INVALID/u
    );
    await rm(indicator);
    const incompleteIdentity = await expectedComputerUseRuntimeSource(
      lock,
      'linux-x64',
      await computerUseRuntimeTreeSha256(source)
    );
    await writeFile(join(source, '.mar-runtime-source.json'), JSON.stringify(incompleteIdentity));
    await assert.rejects(
      verifyPreparedComputerUseRuntime(source, lock, 'linux-x64'),
      /COMPUTER_RUNTIME_INDICATOR_INVALID/u
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Computer Use timings refer only to compatible successful candidate reports', async () => {
  const { comparePrevious } = await import('../../scripts/computer-runtime-history.mjs');
  const sample = (p50) => ({ n: 80, p50, p95: p50 + 5 });
  const report = (p50) => ({
    target: 'linux-x64',
    status: 'passed',
    candidate: { id: 'runtime-1' },
    benchmark: {
      unit: 'ms',
      blocks: [{ screen: [1024, 768] }],
      metrics: { window: { candidate: sample(p50), baseline: sample(1) } }
    }
  });
  const current = report(15);
  const old = report(10);
  assert.deepEqual(comparePrevious(current, old).metrics.window, { p50: 50, p95: 100 / 3 });
  assert.equal(comparePrevious(current, { ...old, status: 'failed' }), undefined);
  assert.equal(comparePrevious(current, { ...old, target: 'darwin-x64' }), undefined);
  assert.equal(comparePrevious(current, null), undefined);
  for (const bad of [{ n: 1 }, { p95: 4 }, { p50: 0 }]) {
    const incomplete = report(10);
    Object.assign(incomplete.benchmark.metrics.window.candidate, bad);
    assert.equal(comparePrevious(current, incomplete), undefined);
  }
  old.benchmark.blocks[0].screen = [1280, 720];
  assert.equal(comparePrevious(current, old), undefined);
  assert.equal(current.benchmark.metrics.window.candidate.p50, 15);
});
