import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { checkNodeDeploySource } from '../../scripts/check-node-deploy-source.mjs';

test('Node deploy source verifies binaries and embedded navigation and CLI against the build', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mar-node-deploy-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const stage = join(root, 'stage');
  const put = async (path, value) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
  };
  for (const [name, original, content] of [
    ['agent', 'mar-agent', 'dist/index.js'],
    ['protocol', 'packages/protocol', 'dist/index.js'],
    ['binaries', 'packages/binaries', 'vendor/ripgrep/manifest.json']
  ]) {
    const target = `node_modules/@myagentroam/${name}`;
    await put(join(source, original, 'package.json'), '{"version":"1.0.0"}');
    await put(join(stage, target, 'package.json'), '{"version":"1.0.0"}');
    await put(join(source, original, content), 'fixture');
    await put(join(stage, target, content), 'fixture');
  }
  const wasm = 'vendor/quickjs/runtime/emscripten-module.wasm';
  await put(join(source, 'mar-agent', wasm), 'fixture');
  await put(join(stage, 'node_modules/@myagentroam/agent', wasm), 'fixture');
  const platform = `${process.platform}-${process.arch}`;
  const platformPackage = `binaries-${platform}`;
  for (const root of [
    join(source, 'packages', platformPackage),
    join(stage, 'node_modules/@myagentroam', platformPackage)
  ]) {
    await put(join(root, 'package.json'), '{"version":"1.0.0"}');
    await put(join(root, `vendor/ripgrep/${platform}/rg`), 'fixture');
  }
  for (const [original, target] of [
    ['packages/browser-vnc/dist/index.js', 'dist/browser-vnc/index.js'],
    ['packages/code-navigation/dist/index.js', 'dist/code-navigation/index.js'],
    ['packages/marctl/bin/marctl.mjs', 'dist/marctl/bin/marctl.mjs'],
    ['packages/marctl/src/collaboration.md', 'dist/marctl/src/collaboration.md'],
    ['packages/marctl/src/scp-worker.cjs', 'dist/marctl/src/scp-worker.cjs']
  ]) {
    await put(join(source, original), 'fixture');
    await put(join(stage, target), 'fixture');
  }
  const runtimeName = `@myagentroam/computer-runtime-${platform}`;
  const runtimePath = 'runtime/node_modules/@trycua/cua-driver/dist/index.js';
  for (const root of [
    join(source, 'packages', `computer-runtime-${platform}`),
    join(stage, 'node_modules', runtimeName)
  ]) {
    await put(join(root, 'package.json'), JSON.stringify({ name: runtimeName, version: '0.16.3' }));
    await put(join(root, runtimePath), 'fixture');
  }
  await put(
    join(source, 'mar-node/package.json'),
    JSON.stringify({
      version: '1.0.0',
      optionalDependencies: { [runtimeName]: 'workspace:0.16.3' }
    })
  );
  await put(join(stage, 'dist/marctl/package.json'), '{"version":"1.0.0"}');
  await checkNodeDeploySource(source, stage);
  for (const path of [
    `node_modules/@myagentroam/agent/${wasm}`,
    `node_modules/${runtimeName}/${runtimePath}`,
    `node_modules/@myagentroam/${platformPackage}/vendor/ripgrep/${platform}/rg`,
    'dist/browser-vnc/index.js',
    'dist/code-navigation/index.js',
    'dist/marctl/src/collaboration.md',
    'dist/marctl/src/scp-worker.cjs'
  ]) {
    await put(join(stage, path), 'mismatch');
    await assert.rejects(checkNodeDeploySource(source, stage), /NODE_DEPLOY_CONTENT_MISMATCH/u);
    await put(join(stage, path), 'fixture');
  }
  const leaked = join(stage, 'node_modules/@myagentroam/binaries/vendor/ripgrep/linux-x64/rg');
  await put(leaked, 'unexpected');
  await assert.rejects(checkNodeDeploySource(source, stage), /NODE_DEPLOY_FILES_MISMATCH/u);
  await rm(leaked);
  await put(join(stage, 'dist/marctl/package.json'), '{"version":"2.0.0"}');
  await assert.rejects(checkNodeDeploySource(source, stage), /NODE_DEPLOY_VERSION_MISMATCH/u);
  await put(join(stage, 'dist/marctl/package.json'), '{"version":"1.0.0"}');

  await t.test('resolves platform packages beside the real pnpm entry package', async () => {
    const scope = join(stage, 'node_modules/.pnpm/binaries/node_modules/@myagentroam');
    await mkdir(scope, { recursive: true });
    for (const name of ['binaries', platformPackage])
      await rename(join(stage, 'node_modules/@myagentroam', name), join(scope, name));
    await symlink(
      join(scope, 'binaries'),
      join(stage, 'node_modules/@myagentroam/binaries'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    await checkNodeDeploySource(source, stage);
    await put(join(scope, platformPackage, 'package.json'), '{"version":"2.0.0"}');
    await assert.rejects(checkNodeDeploySource(source, stage), /NODE_DEPLOY_VERSION_MISMATCH/u);
    await put(join(scope, platformPackage, 'package.json'), '{"version":"1.0.0"}');
    await put(join(scope, platformPackage, `vendor/ripgrep/${platform}/rg`), 'mismatch');
    await assert.rejects(checkNodeDeploySource(source, stage), /NODE_DEPLOY_CONTENT_MISMATCH/u);
  });
});
