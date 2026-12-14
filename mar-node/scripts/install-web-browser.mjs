import { access, stat } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';

/** Download browser binaries only; operating-system package installation is never implicit. */
export async function installWebBrowser(options = {}) {
  const environment = options.environment ?? process.env;
  if (['1', 'true'].includes(environment.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD)) return 'skipped';
  const exists =
    options.exists ??
    (async (path) => {
      if (!(await stat(path)).isFile()) throw new Error('Browser executable is not a regular file');
      await access(path, constants.X_OK);
    });
  let cached = false;
  try {
    await exists(chromium.executablePath());
    cached = true;
  } catch {
    // The exact browser revision is absent or unusable.
  }
  const require = createRequire(import.meta.url);
  const cli = resolve(dirname(require.resolve('playwright/package.json')), 'cli.js');
  const run = options.run ?? spawnSync;
  const result = run(process.execPath, [cli, 'install', 'chromium', '--no-shell'], {
    stdio: 'inherit',
    env: environment,
    timeout: 12 * 60_000
  });
  if (result.error || result.signal || result.status !== 0)
    throw new Error(
      'NODE_WEB_BROWSER_INSTALL_FAILED: Chromium download failed. Check network access or preinstall the matching Playwright Chromium runtime.'
    );
  // Register this package with Playwright's cache GC even when binaries already exist.
  try {
    await exists(chromium.executablePath());
  } catch {
    throw new Error(
      'NODE_WEB_BROWSER_INSTALL_FAILED: Chromium executable is unavailable or not executable after preparation.'
    );
  }
  return cached ? 'cached' : 'installed';
}

// Supervisors call this published entry without arguments after npm --ignore-scripts.
// Resolve from the staged SDK so a hoisted or nested dependency is prepared in place.
function prepareManagedMedia() {
  const require = createRequire(import.meta.url);
  const sdk = createRequire(require.resolve('@myagentroam/agent'));
  const executable = sdk('ffmpeg-static');
  if (typeof executable !== 'string' || !isAbsolute(executable))
    throw new Error('NODE_FFMPEG_UNAVAILABLE: Unsupported platform or invalid executable path.');
  // An explicit path belongs to the operator, never download into it.
  if (!process.env.FFMPEG_BIN && !existsSync(executable)) {
    const install = sdk.resolve('ffmpeg-static/install.js');
    const result = spawnSync(process.execPath, [install], {
      cwd: dirname(install),
      stdio: 'ignore',
      timeout: 8 * 60_000
    });
    if (result.status !== 0)
      throw new Error('NODE_FFMPEG_INSTALL_FAILED: Check network access and file permissions.');
  }
  const probe = spawnSync(executable, ['-version'], { stdio: 'ignore', timeout: 10_000 });
  if (probe.status !== 0)
    throw new Error('NODE_FFMPEG_UNAVAILABLE: Cannot run the configured FFmpeg executable.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (!process.argv.includes('--browser-only')) prepareManagedMedia();
    const outcome = await installWebBrowser();
    process.stdout.write(`Node Chromium preparation: ${outcome}.\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'NODE_WEB_BROWSER_INSTALL_FAILED'}\n`
    );
    process.exitCode = 1;
  }
}
