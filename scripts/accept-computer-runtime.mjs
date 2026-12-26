// Opt-in migration gate. Stage only in this run, verify through the production
// loader, then delegate desktop ownership to the platform journey.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { recentComparison } from './computer-runtime-history.mjs';
import { computerRuntimeTarget } from './computer-runtime-packages.mjs';
import {
  computerUseRuntimeSourceRoot,
  verifyPreparedComputerUseRuntime,
  readComputerUseRuntimeLock
} from './prepare-computer-use-runtime.mjs';
import { stageComputerUseRuntime } from './stage-computer-use-runtime.mjs';

assert(
  process.argv.slice(2).every((arg) => arg === '--'),
  'This command benchmarks the candidate only; no arguments are required.'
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
      MAR_CUA_BENCHMARK: output
    }
  });
  report.phase = 'benchmark';
  report.benchmark = await json(join(output, 'benchmark.json'));
  report.previous = await recentComparison(
    report,
    process.env.GITHUB_ACTIONS === 'true' ? resolve('test/runs/history') : runs
  ).catch(() => undefined);
  console.table(
    Object.entries(report.benchmark.metrics).map(([scenario, { candidate }]) => ({
      scenario,
      p50: candidate.p50.toFixed(2),
      p95: candidate.p95.toFixed(2),
      'vs previous p50 %': report.previous?.metrics[scenario]?.p50.toFixed(1),
      'vs previous p95 %': report.previous?.metrics[scenario]?.p95.toFixed(1)
    }))
  );
  if (!report.previous) console.log('No comparable previous report; showing current timings only.');
  report.status = 'passed';
  report.phase = 'complete';
} finally {
  if (report.phase === 'desktop' && existsSync(join(output, 'benchmark.started')))
    report.phase = 'benchmark';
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
