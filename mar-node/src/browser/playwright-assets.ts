import { accessSync, constants, lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

export const sdkAssets = fileURLToPath(
  new URL('../../scripts/browser-bin/sandbox', import.meta.url)
);

/** Resolve the installed files while preparing the existing command scope.
 * Never launch a probe browser or download a missing revision. */
export function playwrightAssets(from = import.meta.url) {
  const manifest = createRequire(from).resolve('playwright/package.json');
  const playwright = dirname(manifest);
  const executable = chromium.executablePath();
  if (!lstatSync(executable).isFile()) throw new Error('BROWSER_UNAVAILABLE');
  accessSync(executable, constants.X_OK);
  accessSync(join(playwright, 'cli.js'), constants.R_OK);
  return { manifest, playwright, executable };
}
