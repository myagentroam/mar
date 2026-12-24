import { execFile } from 'node:child_process';
import { cp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { playwrightAssets, sdkAssets } from './playwright-assets.js';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cleanup = fileURLToPath(
  new URL('../../scripts/browser-bin/close-scope.mjs', import.meta.url)
);
const execute = promisify(execFile);

export function browserCliRoot(scope: string): string {
  if (!/^[a-f0-9]{32}$/u.test(scope)) throw new Error('BROWSER_CLI_SCOPE_INVALID');
  return join(tmpdir(), `mpw-${scope}`);
}

export function browserCliModules(scope: string): string {
  return join(browserCliRoot(scope), 'modules');
}

/** Owns the CLI registry and sockets for one authorized Run, not its shared browser. */
export async function openBrowserCliScope(scope: string): Promise<{ close(): Promise<void> }> {
  const root = browserCliRoot(scope);
  const { playwright } = playwrightAssets();
  await mkdir(root, { mode: 0o700 });
  try {
    // Expose only Playwright, not every sibling in the Node installation.
    const modules = browserCliModules(scope);
    await mkdir(modules);
    // Mirror Chat's SDK entry without changing the project or the CLI's own
    // Playwright singleton. The launcher and file-access policy are Chat-only.
    await symlink(playwright, join(modules, '.mar-playwright'), 'junction');
    await cp(sdkAssets, join(modules, 'playwright'), {
      recursive: true,
      filter: (path) => !['playwright-cli', 'config.json'].includes(basename(path))
    });
    await writeFile(join(root, 'active'), '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    close: () => (closing ??= close())
  };

  async function close() {
    await rm(join(root, 'active'), { force: true });
    // An unused scope needs no cleanup process. Launchers publish a marker before
    // rechecking active; a failed close must preserve any live registry.
    if ((await readdir(root)).some((entry) => entry !== 'modules'))
      await execute(process.execPath, [cleanup, root], { timeout: 40_000, windowsHide: true });
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
