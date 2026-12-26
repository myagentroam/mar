// Opt-in migration gate. Stage only in this run, verify through the production
// loader, then delegate desktop ownership to the platform journey.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { computerRuntimeTarget } from './computer-runtime-packages.mjs';
import {
  computerUseRuntimeTreeSha256,
  computerUseRuntimeSourceRoot,
  verifyPreparedComputerUseRuntime,
  readComputerUseRuntimeLock
} from './prepare-computer-use-runtime.mjs';
import { createHash } from 'node:crypto';
import { computerRuntimeFiles, stageComputerUseRuntime } from './stage-computer-use-runtime.mjs';

const { values } = parseArgs({
  args: process.argv.slice(process.argv[2] === '--' ? 3 : 2),
  options: { baseline: { type: 'string' }, 'candidate-only': { type: 'boolean' } }
});
assert(
  Boolean(values.baseline) !== Boolean(values['candidate-only']),
  'Supply --baseline <trusted prepared or unpacked runtime directory> or explicitly request --candidate-only'
);
const { platform, arch: architecture } = process;
const target = computerRuntimeTarget(platform, architecture);
assert(target, 'Unsupported Computer Use target');
if (platform !== 'linux')
  assert.equal(
    process.env.MAR_TEST_DESKTOP_EXCLUSIVE,
    '1',
    'Reserve an exclusive interactive desktop before testing'
  );
const runs = resolve('mar-node/test/runs');
await mkdir(runs, { recursive: true });
const output = await mkdtemp(join(runs, 'cua-accept-'));
console.log('Computer Use acceptance:', output);
const report = {
  target: target.id,
  node: process.version,
  status: 'failed',
  phase: 'identity',
  sourceCommit: process.env.GITHUB_SHA,
  buildRun: process.env.MAR_CUA_BUILD_RUN
};
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

const dist = resolve(process.env.MAR_TEST_NODE_DIST ?? 'mar-node/dist');
const runtimeVersion = (await json(join(target.path, 'package.json'))).version;
const runtime = join(output, target.path, 'runtime');
try {
  const lock = await readComputerUseRuntimeLock();
  const source = join(computerUseRuntimeSourceRoot(lock), target.id);
  const identity = await verifyPreparedComputerUseRuntime(source, lock, target.id);
  report.candidate = {
    runtimeVersion,
    id: lock.runtimeId,
    commit: lock.nativeSource.commit,
    sha256: identity.runtimeTreeSha256
  };
  let baseline;
  if (values.baseline) {
    baseline = resolve(values.baseline);
    const old = await json(join(baseline, '.mar-runtime-source.json')).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (old) {
      const sha256 = await computerUseRuntimeTreeSha256(baseline);
      assert.equal(old.target, target.id);
      assert.equal(old.entry, target.entry);
      assert.equal(old.runtimeTreeSha256, sha256, 'Baseline bytes changed');
      assert.notEqual(sha256, identity.runtimeTreeSha256, 'Identical baseline and candidate');
      report.baseline = { id: old.runtimeId, commit: old.nativeSource.commit, sha256 };
    } else {
      const bytes = await readFile(join(baseline, 'manifest.json'));
      const published = JSON.parse(bytes);
      assert.equal(published.formatVersion, 2);
      assert.equal(published.platform, platform);
      assert.equal(published.architecture, architecture);
      assert.equal(published.entry, target.entry);
      assert.match(published.runtimeVersion, /^\d+\.\d+\.\d+$/u);
      assert.notEqual(
        published.runtimeVersion,
        runtimeVersion,
        'Baseline must be a previous version'
      );
      const files = await computerRuntimeFiles(baseline);
      assert(
        files.some((file) => file.path === target.entry),
        'Missing baseline SDK'
      );
      assert.deepEqual(files, published.files, 'Published baseline does not match its manifest');
      report.baseline = {
        runtimeVersion: published.runtimeVersion,
        manifestSha256: createHash('sha256').update(bytes).digest('hex')
      };
    }
  }
  report.phase = 'staging';
  await mkdir(join(output, 'scripts'));
  const notices = 'scripts/computer-use-runtime-NOTICES.md';
  await copyFile(notices, join(output, notices));
  await stageComputerUseRuntime({ platform, architecture, source, runtimeVersion }, output);
  const metadata = join(target.path, 'package.json');
  await copyFile(metadata, join(output, metadata));
  const { ManagedComputerUseRuntime } = await import(
    pathToFileURL(join(dist, 'computer-use-runtime.js')).href
  );
  const managed = new ManagedComputerUseRuntime(platform, architecture, () =>
    join(output, metadata)
  );
  assert.equal(await managed.verifyInstalled(), runtime);
  report.phase = 'desktop';
  const suite = { linux: 'linux', win32: 'windows', darwin: 'macos' }[platform];
  execFileSync(process.execPath, ['--test', `mar-node/test/e2e/computer-use-${suite}.test.mjs`], {
    stdio: 'inherit',
    timeout: 420000,
    env: {
      ...process.env,
      MAR_TEST_ARTIFACT_DIR: output,
      MAR_TEST_NODE_DIST: dist,
      MAR_TEST_COMPUTER_USE_RUNTIME: runtime,
      MAR_TEST_COMPUTER_USE_RUNTIME_VERSION: runtimeVersion,
      MAR_TEST_WINDOWS_DESKTOP_EXCLUSIVE: platform === 'win32' ? '1' : '',
      MAR_CUA_BENCHMARK: output,
      MAR_CUA_BASELINE: baseline ?? ''
    }
  });
  report.phase = 'benchmark';
  report.benchmark = await json(join(output, 'benchmark.json'));
  report.status = 'passed';
  report.phase = 'complete';
} finally {
  if (platform === 'darwin') {
    report.permissions = await json(join(output, 'permissions.json')).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (
      report.permissions &&
      (!report.permissions.accessibility || !report.permissions.screen_recording)
    )
      report.status = 'blocked';
  }
  const path = join(output, 'summary.json');
  await writeFile(path, JSON.stringify(report, null, 2) + '\n');
  console.log('Report:', path);
  await rm(join(output, 'packages'), { recursive: true, force: true });
}
