import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import test from 'node:test';
import { readReleaseVersions } from '../../scripts/product-versions.mjs';
import { computerRuntimeTargets } from '../../scripts/computer-runtime-packages.mjs';

const root = resolve(import.meta.dirname, '../..');
const json = async (path) => JSON.parse(await readFile(resolve(root, path), 'utf8'));
const manifest = (path) => json(`${path}/package.json`);

test('published entry points match the release line and expose only consumer files', async () => {
  const { commonVersion } = await readReleaseVersions();
  const protocol = await manifest('packages/protocol');
  const agent = await manifest('mar-agent');
  const node = await manifest('mar-node');
  for (const [name, pkg] of Object.entries({ protocol, agent, node })) {
    assert.equal(pkg.name, `@myagentroam/${name}`);
    assert.equal(pkg.version, commonVersion);
    assert.notEqual(pkg.private, true);
    assert.equal(pkg.publishConfig.access, 'public');
    if (name !== 'protocol') assert.equal(pkg.engines.node, '>=22.13');
  }
  assert.equal(protocol.exports['./package.json'], './package.json');
  assert.equal(protocol.exports['.'].import, './dist/index.js');
  assert.equal(agent.exports['.'].default, './dist/index.js');
  for (const pkg of [agent, protocol]) assert.equal(pkg.exports['.'].types, './dist/index.d.ts');
  assert.equal(agent.bin.maragent, './dist/cli/main.js');
  assert.equal(node.bin['mar-node'], './dist/main.js');
  for (const name of [protocol.name, agent.name])
    assert.equal(node.dependencies[name], 'workspace:*');
  assert.deepEqual(protocol.files.toSorted(), ['dist/**/*.d.ts', 'dist/**/*.js']);
  assert.deepEqual(
    agent.files.toSorted(),
    [
      'dist/**/*.js',
      'dist/**/*.d.ts',
      'dist/sandbox/linux/session-worker.cjs',
      'dist/sandbox/linux/session-worker.d.cts',
      ...['NOTICE', 'index.mjs', 'ffi.mjs', 'emscripten-module.mjs', 'emscripten-module.wasm'].map(
        (name) => `vendor/quickjs/runtime/${name}`
      )
    ].sort()
  );
  assert.deepEqual(
    node.files.toSorted(),
    [
      'dist/**/*.js',
      'dist/mar-help/**',
      'dist/mini-app-help/**/*.md',
      'mar-workbench/mar-workbench',
      'mar-workbench/mar-workbench.cmd',
      'marapp/marapp',
      'marapp/preview.cjs',
      'dist/marctl/src/collaboration.md',
      'dist/marctl-sandbox.mjs',
      'dist/terminal-pty-host.mjs',
      'dist/terminal-pty-tree.mjs',
      'dist/marctl/**/*.mjs',
      'dist/marctl/**/*.cjs',
      'dist/marctl/package.json',
      'scripts/install-web-browser.mjs',
      'scripts/browser-bin/',
      'dist/config.d.ts'
    ].sort()
  );
  const server = await manifest('mar-server');
  assert.equal(server.private, true);
  assert.deepEqual(server.files.toSorted(), ['dist', 'web']);
});

test('computer runtime packages restrict installation to the matching platform and CPU', async () => {
  const versions = new Set();
  for (const { platform, architecture } of computerRuntimeTargets) {
    const name = `computer-runtime-${platform}-${architecture}`;
    const pkg = await manifest(`packages/${name}`);
    assert.equal(pkg.name, `@myagentroam/${name}`);
    assert.deepEqual(pkg.os, [platform]);
    assert.deepEqual(pkg.cpu, [architecture]);
    assert.equal(pkg.license, 'Apache-2.0');
    assert.equal(pkg.publishConfig.access, 'public');
    assert.deepEqual(pkg.files.toSorted(), ['LICENSE', 'NOTICE', 'runtime/**/*']);
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/u);
    versions.add(pkg.version);
  }
  assert.equal(versions.size, 1);
});

test('release inventories include Node runtime dependencies without local paths', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-inventory-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const generate = async (script, file) => {
    const path = join(directory, file);
    execFileSync(process.execPath, [`scripts/${script}.mjs`, path], { cwd: root, timeout: 30000 });
    return readFile(path, 'utf8');
  };
  const sbom = await generate('create-sbom', 'sbom.json');
  const notices = await generate('create-third-party-notices', 'THIRD_PARTY_NOTICES.txt');
  const names = new Set(JSON.parse(sbom).components.map((component) => component.name));
  for (const name of ['node-pty', '@opencode/client', '@anthropic-ai/claude-agent-sdk']) {
    assert.ok(names.has(name), name);
    assert.ok(notices.includes(`${name}@`), name);
  }
  for (const output of [sbom, notices]) assert.ok(!output.includes(root));
});
