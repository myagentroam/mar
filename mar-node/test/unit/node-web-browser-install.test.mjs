import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile, readFile, symlink } from 'node:fs/promises';
import { test } from 'node:test';
import { bundledFfmpegPath } from '@myagentroam/agent/host';
import { installWebBrowser } from '../../scripts/install-web-browser.mjs';

function assertPinnedChromiumInstall(command, args, options, environment) {
  assert.equal(command, process.execPath);
  assert.match(args[0], /playwright[/\\]cli\.js$/u);
  assert.deepEqual(args.slice(1), ['install', 'chromium', '--no-shell']);
  assert.equal(options.timeout, 12 * 60_000);
  assert.deepEqual(options.env, environment);
}

function runInstallerEntry(entry, args, environment) {
  return spawnSync(process.execPath, [entry, ...args], {
    env: environment,
    encoding: 'utf8',
    timeout: 30_000
  });
}

test('matching Chromium cache is registered with the pinned CLI and reused', async () => {
  let calls = 0;
  const result = await installWebBrowser({
    environment: {},
    exists: async (path) => assert.match(path, /chromium/u),
    run: (command, args, options) => {
      calls += 1;
      assertPinnedChromiumInstall(command, args, options, {});
      return { status: 0 };
    }
  });
  assert.equal(result, 'cached');
  assert.equal(calls, 1);
});

test('explicit offline skip avoids cache checks and downloads', async () => {
  for (const value of ['1', 'true']) {
    assert.equal(
      await installWebBrowser({
        environment: { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: value },
        exists: () => assert.fail('Skip must not check the cache'),
        run: () => assert.fail('Skip must not download')
      }),
      'skipped'
    );
  }
});

test('cold installation uses the pinned dependency CLI without installing OS packages', async () => {
  let called = false;
  assert.equal(
    await installWebBrowser({
      environment: {},
      exists: async () => {
        if (!called) throw new Error('absent');
      },
      run: (command, args, options) => {
        called = true;
        assert.equal(command, process.execPath);
        assert.match(args[0], /playwright[/\\]cli\.js$/u);
        assert.deepEqual(args.slice(1), ['install', 'chromium', '--no-shell']);
        assert.equal(options.timeout, 12 * 60_000);
        assert.deepEqual(options.env, {});
        return { status: 0 };
      }
    }),
    'installed'
  );
  assert.equal(called, true);
});

test('failed or interrupted downloads fail installation with a safe actionable diagnosis', async () => {
  for (const result of [
    { status: 1 },
    { status: null, signal: 'SIGTERM' },
    { error: Object.assign(new Error('deadline exceeded'), { code: 'ETIMEDOUT' }) },
    { error: new Error('https://private-proxy.invalid/token') }
  ]) {
    await assert.rejects(
      installWebBrowser({
        environment: {},
        exists: async () => {
          throw new Error('absent');
        },
        run: () => result
      }),
      (error) => {
        assert.match(error.message, /NODE_WEB_BROWSER_INSTALL_FAILED: Chromium download failed/u);
        assert.doesNotMatch(error.message, /private-proxy\.invalid|https?:\/\//u);
        return true;
      }
    );
  }
});

test('the published Node package includes its postinstall entrypoint and exactly pins Playwright', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8')
  );
  assert.equal(manifest.scripts.postinstall, 'node scripts/install-web-browser.mjs --browser-only');
  assert.ok(manifest.files.includes('scripts/install-web-browser.mjs'));
  assert.match(manifest.dependencies.playwright, /^\d+\.\d+\.\d+$/u);
});

test('preparation rejects unusable executables even when the CLI reports success', async () => {
  await assert.rejects(
    installWebBrowser({
      environment: {},
      exists: async () => {
        throw new Error('not executable');
      },
      run: () => ({ status: 0 })
    }),
    /Chromium executable is unavailable/u
  );
});

test('the no-argument Supervisor entry prepares the staged SDK even when Chromium is skipped', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'node-upgrade-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'install-web-browser.mjs');
  await copyFile(new URL('../../scripts/install-web-browser.mjs', import.meta.url), entry);
  const modules = join(root, 'node_modules');
  const sdk = join(modules, '@myagentroam', 'agent');
  const media = join(sdk, 'node_modules', 'ffmpeg-static');
  await mkdir(media, { recursive: true });
  await mkdir(join(modules, 'playwright'));
  await writeFile(join(modules, 'playwright', 'index.js'), 'exports.chromium = {};');
  await writeFile(join(sdk, 'index.js'), '');
  await writeFile(
    join(media, 'index.js'),
    "module.exports = process.env.FFMPEG_BIN || require('node:path').join(__dirname,'ffmpeg.exe');"
  );
  const install = join(media, 'install.js');
  const binary = bundledFfmpegPath();
  const run = (override = '', ...args) =>
    runInstallerEntry(entry, args, {
      ...process.env,
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
      FFMPEG_BIN: override,
      TEST_FFMPEG: binary
    });
  await writeFile(install, 'process.exit(1)');
  assert.equal(run('', '--browser-only').status, 0);
  assert.equal(run().status, 1);
  // A working external decoder must not mask a missing bundled command.
  assert.equal(run(binary).status, 1);
  await writeFile(install, '');
  assert.equal(run().status, 1);
  await writeFile(install, "require('node:fs').writeFileSync(require('.'), 'not an executable');");
  assert.equal(run().status, 1);
  await rm(join(media, 'ffmpeg.exe'));
  await writeFile(
    install,
    "require('node:fs').copyFileSync(process.env.TEST_FFMPEG, require('.'));"
  );
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  await writeFile(install, 'process.exit(1)');
  assert.equal(run().status, 0);
  assert.equal(run(join(root, 'missing-override')).status, 1);
  await rm(join(media, 'ffmpeg.exe'));
  await writeFile(
    install,
    `
    if (process.env.FFMPEG_BIN) process.exit(1);
    require('node:fs').copyFileSync(process.env.TEST_FFMPEG, require('.'));
  `
  );
  if (process.platform !== 'win32') {
    const target = join(root, 'absent-target');
    await symlink(target, join(media, 'ffmpeg.exe'));
    assert.equal(run(binary).status, 1);
    await assert.rejects(readFile(target), { code: 'ENOENT' });
    await rm(join(media, 'ffmpeg.exe'));
  }
  const upgraded = run(binary);
  assert.equal(upgraded.status, 0, upgraded.stderr);
  await writeFile(install, 'process.exit(1)');
  assert.equal(run().status, 0);
});

test('managed upgrades reuse a matching FFmpeg install without running the downloader', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'node-media-upgrade-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = bundledFfmpegPath();
  const environment = {
    ...process.env,
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    FFMPEG_BIN: '',
    FFMPEG_BINARY_RELEASE: '',
    FFMPEG_BINARIES_URL: 'https://example.invalid/media',
    TEST_FFMPEG: binary,
    MAR_NODE_PREVIOUS_ENTRYPOINT: ''
  };
  async function stage(name, nested = false) {
    const dir = join(root, name);
    const modules = join(dir, 'node_modules');
    const sdk = join(modules, '@myagentroam', 'agent');
    const media = join(nested ? join(sdk, 'node_modules') : modules, 'ffmpeg-static');
    const entry = join(dir, 'install-web-browser.mjs');
    await mkdir(sdk, { recursive: true });
    await writeFile(join(sdk, 'index.js'), '');
    await mkdir(join(modules, 'playwright'));
    await writeFile(join(modules, 'playwright', 'index.js'), 'exports.chromium = {};');
    await mkdir(media, { recursive: true });
    await copyFile(new URL('../../scripts/install-web-browser.mjs', import.meta.url), entry);
    await writeFile(
      join(media, 'index.js'),
      "module.exports = require('node:path').join(__dirname,'ffmpeg.exe');"
    );
    const manifest = join(media, 'package.json');
    await writeFile(
      manifest,
      JSON.stringify({
        name: 'ffmpeg-static',
        version: '5.3.0',
        'ffmpeg-static': { 'binary-release-tag': 'b6.1.1' }
      })
    );
    return {
      entry,
      manifest,
      file: join(media, 'ffmpeg.exe'),
      installer: join(media, 'install.js'),
      run: (env = {}) => runInstallerEntry(entry, [], { ...environment, ...env })
    };
  }
  const old = await stage('old');
  const next = await stage('next', true);
  const download = `const fs = require('node:fs'); const file = require('.');
    fs.copyFileSync(process.env.TEST_FFMPEG, file);
    fs.writeFileSync(file+'.LICENSE','license'); fs.writeFileSync(file+'.README','readme');`;
  await writeFile(old.installer, download);
  assert.equal(old.run().status, 0);
  environment.MAR_NODE_PREVIOUS_ENTRYPOINT = old.entry;
  await writeFile(next.installer, 'process.exit(1)');
  const marker = old.file + '.mar-source';
  const source = await readFile(marker, 'utf8');
  assert.doesNotMatch(source, /https?:\/\/|example\.invalid/u);
  await rm(marker);
  assert.equal(next.run().status, 1);
  await writeFile(marker, source);
  assert.equal(next.run({ npm_config_arch: 'other' }).status, 1);
  assert.equal(next.run({ npm_config_platform: 'other' }).status, 1);
  assert.equal(next.run({ FFMPEG_BINARY_RELEASE: 'other' }).status, 1);
  assert.equal(next.run({ FFMPEG_BINARIES_URL: 'https://other.invalid' }).status, 1);
  const manifest = await readFile(next.manifest, 'utf8');
  await writeFile(next.manifest, manifest.replace('5.3.0', '5.4.0'));
  assert.equal(next.run().status, 1);
  await writeFile(next.manifest, manifest);
  const reused = next.run();
  assert.equal(reused.status, 0, reused.stderr);
  assert.equal(await readFile(next.file + '.LICENSE', 'utf8'), 'license');
  assert.equal(await readFile(next.file + '.README', 'utf8'), 'readme');
  // A reused installation must itself remain a source across npm layout changes.
  const third = await stage('third');
  await writeFile(third.installer, 'process.exit(1)');
  const chained = third.run({ MAR_NODE_PREVIOUS_ENTRYPOINT: next.entry });
  assert.equal(chained.status, 0, chained.stderr);
  // The probe still succeeds after content changes; provenance alone is insufficient.
  const changed = await stage('changed');
  await writeFile(changed.installer, 'process.exit(1)');
  await rm(old.file + '.LICENSE');
  assert.equal(changed.run().status, 1);
  await writeFile(old.file + '.LICENSE', 'license');
  if (process.platform !== 'win32') {
    const unsafe = await stage('unsafe');
    await writeFile(unsafe.installer, download);
    const outside = join(root, 'outside');
    await symlink(outside, unsafe.file + '.LICENSE');
    assert.equal(unsafe.run().status, 1);
    await assert.rejects(readFile(outside), { code: 'ENOENT' });
    await writeFile(old.file, '#!/bin/sh\nexit 0\n');
    assert.equal(changed.run().status, 1);
  }
  await writeFile(old.file, 'broken');
  assert.equal(next.run().status, 0);
  const retry = await stage('retry');
  await writeFile(
    retry.installer,
    `if (require('node:fs').existsSync(require('.'))) process.exit(1);\n${download}`
  );
  assert.equal(retry.run().status, 0);
  assert.equal(await readFile(old.file, 'utf8'), 'broken');
  if (process.platform !== 'win32') {
    await rm(old.file);
    await symlink(binary, old.file);
    const linked = await stage('linked');
    await writeFile(linked.installer, 'process.exit(1)');
    assert.equal(linked.run().status, 1);
  }
});
