import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { browserUserAgent } from './browser-mode.js';
import { audioExtensionId } from './browser-audio.js';
import { chromium } from 'playwright';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { installBrowserContextMenu } from './browser-context-menu.js';
import { installBrowserTouchSelection } from './browser-touch-selection.js';
import {
  attachBrowserProfileData,
  browserExtensionRevision,
  writeBrowserDataExtension
} from './browser-profile-data.js';
import { BROWSER_DEVICE_SCALE_FACTOR, BROWSER_VIEWPORT } from './browser-capture-config.js';
import { recordBrowserRun, retireBrowserRun, sweepBrowserRuns } from './browser-run-directories.js';

const HTTP_CACHE_BYTES = 128 * 1024 * 1024;

export function browserLaunchOptions(extension: string, downloadsPath: string) {
  // Use the same pinned Chromium revision on the host and in the Chat sandbox.
  const requireCore = createRequire(
    createRequire(import.meta.url).resolve('playwright/package.json')
  );
  const { browsers } = requireCore(
    join(dirname(requireCore.resolve('playwright-core/package.json')), 'browsers.json')
  ) as { browsers: { name: string; browserVersion: string }[] };
  const version = browsers.find((browser) => browser.name === 'chromium')!.browserVersion;
  return {
    channel: 'chromium',
    headless: true,
    chromiumSandbox: false,
    viewport: BROWSER_VIEWPORT,
    deviceScaleFactor: BROWSER_DEVICE_SCALE_FACTOR,
    acceptDownloads: true,
    downloadsPath,
    // Keep native scrollbars in the interactive screencast.
    ignoreDefaultArgs: ['--disable-extensions', '--hide-scrollbars', '--mute-audio'],
    args: [
      `--user-agent=${browserUserAgent(version, false)}`,
      '--disable-blink-features=AutomationControlled',
      // Silence only the physical device, not the tab's capture graph.
      '--disable-audio-output',
      // The receiving display has no fixed subpixel order. Keep antialiasing
      // neutral so monochrome glyphs also fit a lossless Tight palette.
      '--disable-lcd-text',
      `--allowlisted-extension-id=${audioExtensionId(extension)}`,
      // Screencast uses the native scale; deviceScaleFactor alone only changes emulation.
      `--force-device-scale-factor=${BROWSER_DEVICE_SCALE_FACTOR}`,
      `--disk-cache-size=${HTTP_CACHE_BYTES}`,
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`
    ]
  };
}

export async function initializeBrowserContext(
  context: import('playwright').BrowserContext,
  extension: string
) {
  await installBrowserContextMenu(context);
  await installBrowserTouchSelection(context);
  return attachBrowserProfileData(context, audioExtensionId(extension));
}

/** Owns one managed Chromium process and its run directory. The session registry
 * supplies the optional durable profile path and owns all scope/capacity rules. */
export function createBrowserLauncher(
  runRoot: string,
  profileRoot: string,
  failed: (error: unknown) => void
) {
  const extensionDirectory = join(runRoot, 'profile-data-extension', browserExtensionRevision);
  let sweeping: Promise<void> | undefined;
  const sweepOrphans = () =>
    (sweeping ??= sweepBrowserRuns(runRoot, profileRoot, failed).catch((error: unknown) => {
      sweeping = undefined;
      failed(error);
    }));
  let prepared: Promise<string> | undefined;
  const launch = async (profilePath?: string) => {
    const extension = await (prepared ??= mkdir(runRoot, { recursive: true, mode: 0o700 })
      .then(sweepOrphans)
      .then(() => writeBrowserDataExtension(extensionDirectory))
      // Chromium derives the unpacked extension ID from the resolved path, not the symlink.
      .then(() => realpath(extensionDirectory))
      .catch((error: unknown) => {
        prepared = undefined;
        throw error;
      }));
    const run = await mkdtemp(join(runRoot, 'browser-'));
    const downloadsPath = join(run, 'downloads');
    let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
    try {
      context = await chromium.launchPersistentContext(
        profilePath ?? join(run, 'profile'),
        browserLaunchOptions(extension, downloadsPath)
      );
      const owned = context;
      await recordBrowserRun(run, profileRoot, profilePath).catch(failed);
      const data = await initializeBrowserContext(owned, extension);
      const downloads = await (async () => {
        const session = await owned.browser()?.newBrowserCDPSession();
        if (!session) return;
        try {
          // Retain Playwright's managed artifact names while enabling native progress.
          await session.send('Browser.setDownloadBehavior', {
            behavior: 'allowAndName',
            downloadPath: downloadsPath,
            eventsEnabled: true
          });
          return { session, directory: downloadsPath };
        } catch (error) {
          await session.detach().catch(() => undefined);
          throw error;
        }
      })().catch((error: unknown) => {
        failed(error);
        return undefined;
      });
      let closing: Promise<void> | undefined;
      return {
        context: owned,
        directory: run,
        data,
        ...(downloads && { downloads }),
        close: () => (closing ??= owned.close().then(() => retireBrowserRun(run).catch(failed)))
      };
    } catch (error) {
      await context?.close();
      await retireBrowserRun(run);
      throw error;
    }
  };
  return { launch, sweepOrphans };
}
