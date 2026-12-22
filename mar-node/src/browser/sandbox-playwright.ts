import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const browsers = '/node_modules/.browsers';
const assets = fileURLToPath(new URL('../../scripts/browser-bin/sandbox', import.meta.url));

/** Mount only the pinned packages and Linux browser revision. Node resolves
 * /node_modules from any workspace without inheriting a host search path.
 * Only this sandbox config permits file: URLs: Bubblewrap enforces file access. */
export function sandboxPlaywright(
  sourceWorkspacePath?: string,
  from = import.meta.url,
  includeCli = true
) {
  if (
    process.platform !== 'linux' ||
    sourceWorkspacePath === '/node_modules' ||
    sourceWorkspacePath?.startsWith('/node_modules/')
  )
    return;
  try {
    const manifest = createRequire(from).resolve('playwright/package.json');
    const playwright = dirname(manifest);
    const core = dirname(createRequire(manifest).resolve('playwright-core/package.json'));
    const executable = chromium.executablePath();
    // Node installs the full Linux browser (<revision>/chrome-linux*/chrome), not the shell.
    const revision = dirname(dirname(executable));
    const launcher = join(assets, 'playwright-cli');
    if (
      (includeCli && !lstatSync(launcher).isFile()) ||
      !lstatSync(revision).isDirectory() ||
      !lstatSync(executable).isFile()
    )
      return;
    accessSync(executable, constants.X_OK);
    if (includeCli) {
      accessSync(launcher, constants.X_OK);
      for (const file of ['config.json', 'package.json', 'index.js', 'index.mjs'])
        accessSync(join(assets, file), constants.R_OK);
      accessSync(join(playwright, 'cli.js'), constants.R_OK);
    }
    // npm can nest core inside Playwright. PLAYWRIGHT_BROWSERS_PATH=0 also
    // nests the browser in core. The SDK rejects overlapping source mounts.
    const mounts = !includeCli
      ? [{ source: playwright, destination: '/node_modules/playwright' }]
      : [
          { source: assets, destination: '/node_modules/playwright' },
          { source: playwright, destination: '/node_modules/.mar-playwright' }
        ];
    if (!core.startsWith(playwright + '/'))
      mounts.push({ source: core, destination: '/node_modules/playwright-core' });
    const source = realpathSync(revision);
    const parent = mounts.find((mount) => source.startsWith(mount.source + '/'));
    if (!parent) mounts.push({ source, destination: join(browsers, basename(revision)) });
    const cache = parent
      ? join(parent.destination, relative(parent.source, dirname(source)))
      : browsers;
    return {
      name: 'playwright-cli',
      source: launcher,
      version: 'bundled',
      environment: { PLAYWRIGHT_BROWSERS_PATH: cache },
      mounts
    };
  } catch {
    // Installation can skip Chromium. Do not make it a prerequisite for Chat.
    return;
  }
}
