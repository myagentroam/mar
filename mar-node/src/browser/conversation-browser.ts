import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import { chromium } from 'playwright';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { sandboxCommands } from '../bundled-commands.js';
import { conversationSandboxProfile } from '../hosting/conversation-sandbox-profile.js';
import { browserLaunchOptions, initializeBrowserContext } from './browser-launcher.js';
import { browserExtensionRevision, writeBrowserDataExtension } from './browser-profile-data.js';

export interface ConversationBrowserLocation {
  dataDirectory: string;
  temporaryRootDirectory: string;
  maxMemoryBytes: number;
}

// Both Chromium and the native Playwright server must be inside the isolation
// boundary: a Playwright client can ask the server to operate on local files.
// Only the profile outlives this process. No template code runs in this worker.
export async function launchConversationBrowser(
  location: ConversationBrowserLocation,
  failed: (error: unknown) => void
) {
  const bundled = sandboxCommands(undefined, 'worker');
  if (!bundled.mounts.length) throw new Error('BROWSER_UNAVAILABLE');
  const home = join(location.dataDirectory, 'browser');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const run = await mkdtemp(join(location.temporaryRootDirectory, 'browser-'));
  const workspace = join(run, 'workspace');
  const downloads = join(run, 'downloads');
  const scratch = join(run, 'scratch');
  const tmp = join(run, 'tmp');
  let stop: (() => Promise<void>) | undefined;
  try {
    await Promise.all(
      [join(workspace, 'files'), join(workspace, 'scratch'), downloads, scratch, tmp].map((path) =>
        mkdir(path, { recursive: true, mode: 0o700 })
      )
    );
    await writeBrowserDataExtension(join(workspace, 'extension', browserExtensionRevision));
    const executor = new BubblewrapSandboxExecutor({
      profile: conversationSandboxProfile({
        workspaceDirectory: workspace,
        sandboxHomeDirectory: home,
        filesDirectory: downloads,
        scratchDirectory: scratch,
        temporaryDirectory: tmp,
        bundled,
        networkMode: 'UNRESTRICTED',
        maxMemoryBytes: location.maxMemoryBytes
      })
    });
    const extension = `/workspace/extension/${browserExtensionRevision}`;
    const launch = browserLaunchOptions(extension, '/workspace/files');
    const child = await executor.spawn({
      command: `exec node --input-type=commonjs -e '
      (async () => {
        process.env.PWTEST_SERVER_REGISTRY="/tmp/registry";
        const context=await require("playwright").chromium.launchPersistentContext("/home/mar/profile",${JSON.stringify(launch)});
        context.once("close",()=>process.exit(0));
        process.stdin.once("end",()=>context.close());
        process.stdin.resume();
        const {endpoint}=await context.browser().bind("conversation",{host:"127.0.0.1",port:0});
        console.log(endpoint);
      })().catch(()=>process.exit(1));'`,
      cwd: workspace,
      environment: bundled.environment,
      environmentKeys: Object.keys(bundled.environment),
      shell: '/bin/bash',
      shellLogin: false,
      detached: true
    });
    child.stderr.resume();
    const ended = new Promise<void>((resolve) => child.once('close', () => resolve()));
    stop = async () => {
      child.stdin.end();
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
      try {
        await ended;
      } finally {
        clearTimeout(timeout);
      }
    };
    const lines = createInterface({ input: child.stdout });
    const controller = new AbortController();
    const ready = once(lines, 'line', { signal: controller.signal });
    const timer = setTimeout(() => controller.abort(), 20000);
    void ended.then(() => controller.abort());
    const endpoint = await ready
      .then(([line]) => String(line))
      .finally(() => {
        clearTimeout(timer);
        lines.close();
      });
    const browser = await chromium.connect(endpoint, { timeout: 5000 });
    const context = browser.contexts()[0];
    if (!context) throw new Error('BROWSER_UNAVAILABLE');
    const data = await initializeBrowserContext(context, extension);
    return {
      context,
      data,
      endpoint,
      modeDirectory: home,
      directory: run,
      close: async () => {
        await stop?.();
        // stop confirms child exit. Post-exit cleanup must not retain the
        // session slot or prevent a future launch from using this profile.
        await browser.close().catch(failed);
        await rm(run, { recursive: true, force: true }).catch(failed);
      }
    };
  } catch (error) {
    await stop?.();
    await rm(run, { recursive: true, force: true }).catch(failed);
    throw error;
  }
}
