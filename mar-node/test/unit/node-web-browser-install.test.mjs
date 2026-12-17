import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile, readFile, symlink } from 'node:fs/promises';
import { test } from 'node:test';
import { installWebBrowser } from '../../scripts/install-web-browser.mjs';

test('matching Chromium cache is registered with the pinned CLI and reused', async () => {
  const result = await installWebBrowser({
    environment: {},
    exists: async (path) => assert.match(path, /chromium/u),
    run: () => ({ status: 0 })
  });
  assert.equal(result, 'cached');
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
    { error: new Error('private proxy URL') }
  ]) {
    await assert.rejects(
      installWebBrowser({
        environment: {},
        exists: async () => {
          throw new Error('absent');
        },
        run: () => result
      }),
      { message: /NODE_WEB_BROWSER_INSTALL_FAILED: Chromium download failed/u }
    );
  }
});

test('the published Node package includes its postinstall entrypoint and pins Playwright', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8')
  );
  assert.equal(manifest.scripts.postinstall, 'node scripts/install-web-browser.mjs --browser-only');
  assert.ok(manifest.files.includes('scripts/install-web-browser.mjs'));
  assert.equal(manifest.dependencies.playwright, '1.65.1');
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
  const require = createRequire(import.meta.url);
  const binary = createRequire(require.resolve('@myagentroam/agent'))('ffmpeg-static');
  const run = (override = '', ...args) =>
    spawnSync(process.execPath, [entry, ...args], {
      env: {
        ...process.env,
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
        FFMPEG_BIN: override,
        TEST_FFMPEG: binary
      },
      encoding: 'utf8'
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
