import { access, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  constants,
  createReadStream,
  lstatSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  unlinkSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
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

// Only managed installs have known provenance. Never persist a private mirror URL.
function mediaSource(sdk) {
  try {
    const pkg = sdk('ffmpeg-static/package.json');
    const release = process.env.FFMPEG_BINARY_RELEASE || pkg['ffmpeg-static']['binary-release-tag'];
    if (!pkg.version || !release) return;
    return createHash('sha256')
      .update(
        JSON.stringify([
          pkg.version,
          release,
          process.env.npm_config_platform || process.platform,
          process.env.npm_config_arch || process.arch,
          process.env.FFMPEG_BINARIES_URL || ''
        ])
      )
      .digest('hex');
  } catch {
    return undefined;
  }
}

const mediaSuffixes = ['', '.LICENSE', '.README'];

// A successful -version probe alone cannot detect a replaced binary or lost license.
// Hash the staged copy before running it, including the original optional file set.
async function mediaRecord(executable, source) {
  const hash = createHash('sha256');
  for (const suffix of mediaSuffixes) {
    const path = executable + suffix;
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file && suffix) continue;
    if (!file?.isFile()) throw new Error('Invalid media file');
    hash.update(`${suffix}:${file.size}:`);
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  }
  return source + ':' + hash.digest('hex');
}

// Resolve the active SDK without executing old package code. Never hard-link versions.
async function reuseMedia(executable, source, entry) {
  if (!entry || !isAbsolute(entry) || !source) return;
  const copied = [];
  try {
    const sdk = createRequire(createRequire(entry).resolve('@myagentroam/agent'));
    const previous = resolve(
      dirname(sdk.resolve('ffmpeg-static/package.json')),
      basename(executable)
    );
    const marker = previous + '.mar-source';
    const info = lstatSync(marker);
    if (!info.isFile() || info.size !== source.length * 2 + 1) return;
    const record = readFileSync(marker, 'utf8');
    if (!record.startsWith(source + ':')) return;
    for (const suffix of mediaSuffixes) {
      const from = previous + suffix;
      const file = lstatSync(from, { throwIfNoEntry: false });
      if (!file && suffix) continue;
      if (!file?.isFile()) throw new Error('Invalid media file');
      copyFileSync(from, executable + suffix, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      copied.push(executable + suffix);
    }
    if ((await mediaRecord(executable, source)) !== record) throw new Error('Media changed');
    verifyMedia(executable);
    return record;
  } catch {
    // The upstream installer skips existing binaries, including broken copies.
    for (const path of copied) unlinkSync(path);
    return undefined;
  }
}

// Supervisors call this published entry without arguments after npm --ignore-scripts.
// Resolve from the staged SDK so a hoisted or nested dependency is prepared in place.
async function prepareManagedMedia() {
  const require = createRequire(import.meta.url);
  const sdk = createRequire(require.resolve('@myagentroam/agent'));
  // The decoder override is not the command mounted by hosted conversations.
  // Resolve and install the package's own binary without redirecting the installer.
  const previous = process.env.MAR_NODE_PREVIOUS_ENTRYPOINT;
  delete process.env.MAR_NODE_PREVIOUS_ENTRYPOINT;
  const override = process.env.FFMPEG_BIN;
  if (override) verifyMedia(override);
  try {
    delete process.env.FFMPEG_BIN;
    const executable = sdk('ffmpeg-static');
    if (typeof executable !== 'string' || !isAbsolute(executable))
      throw new Error('NODE_FFMPEG_UNAVAILABLE: Unsupported platform or invalid executable path.');
    // Never follow an existing link, including a dangling installer destination.
    let file = lstatSync(executable, { throwIfNoEntry: false });
    const source = !file && mediaSource(sdk);
    const reused = !file && (await reuseMedia(executable, source, previous));
    if (!file && !reused) {
      // The downloader also writes sidecars. Never let fallback follow a link or
      // silently accept a partial executable left behind by a failed copy.
      for (const suffix of mediaSuffixes) {
        const existing = lstatSync(executable + suffix, { throwIfNoEntry: false });
        if (existing && (!suffix || !existing.isFile() || existing.nlink !== 1))
          throw new Error('NODE_FFMPEG_UNAVAILABLE: Unsafe FFmpeg installation target.');
      }
      const install = sdk.resolve('ffmpeg-static/install.js');
      const result = spawnSync(process.execPath, [install], {
        cwd: dirname(install),
        stdio: 'ignore',
        timeout: 8 * 60_000
      });
      if (result.status !== 0)
        throw new Error('NODE_FFMPEG_INSTALL_FAILED: Check network access and file permissions.');
    }
    file ??= lstatSync(executable, { throwIfNoEntry: false });
    if (!file?.isFile())
      throw new Error('NODE_FFMPEG_UNAVAILABLE: Expected a regular bundled FFmpeg file.');
    if (!reused && executable !== override) verifyMedia(executable);
    if (source) {
      try {
        const record = reused || (await mediaRecord(executable, source));
        writeFileSync(executable + '.mar-source', record, { flag: 'wx', mode: 0o600 });
      } catch {
        // Missing provenance only disables reuse on the next upgrade.
      }
    }
  } finally {
    if (override !== undefined) process.env.FFMPEG_BIN = override;
  }
}

function verifyMedia(executable) {
  if (!isAbsolute(executable))
    throw new Error('NODE_FFMPEG_UNAVAILABLE: Expected an absolute FFmpeg path.');
  const probe = spawnSync(executable, ['-version'], { stdio: 'ignore', timeout: 10_000 });
  if (probe.status !== 0)
    throw new Error('NODE_FFMPEG_UNAVAILABLE: Cannot run the configured FFmpeg executable.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (!process.argv.includes('--browser-only')) await prepareManagedMedia();
    const outcome = await installWebBrowser();
    process.stdout.write(`Node Chromium preparation: ${outcome}.\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'NODE_WEB_BROWSER_INSTALL_FAILED'}\n`
    );
    process.exitCode = 1;
  }
}
