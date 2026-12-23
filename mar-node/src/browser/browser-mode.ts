import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserPageMode } from '@myagentroam/protocol';
import type { BrowserContext, CDPSession, Page } from 'playwright';
import { BROWSER_DEVICE_SCALE_FACTOR, type BrowserSize } from './browser-capture-config.js';

// Chrome's reduced UA exposes the major version only, including on Android.
export function browserUserAgent(version: string, mobile: boolean) {
  const platform = mobile
    ? 'Linux; Android 10; K'
    : process.platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : process.platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version.split('.')[0]}.0.0.0${mobile ? ' Mobile' : ''} Safari/537.36`;
}
export const mobileViewport = { width: 390, height: 844 } as const;

/** One owner per browser profile. Temporary instances never touch disk. */
export class BrowserProfileMode {
  private session: CDPSession | undefined;
  private readonly documents = new Map<string, () => Promise<void>>();
  registerDocument(page: Page, targetId: string, ready: () => Promise<void>) {
    if (page.isClosed()) return;
    this.documents.set(targetId, ready);
    page.once('close', () => this.documents.delete(targetId));
  }
  private current: BrowserPageMode = 'desktop';
  constructor(private readonly file?: string) {}
  static async open(directory: string | undefined, failed?: (error: unknown) => void) {
    if (!directory) return new BrowserProfileMode();
    // Do not promote a previously saved per-host choice to a browser-wide default.
    const file = join(directory, 'mar-browser-mode.json');
    const modes = new BrowserProfileMode(file);
    try {
      if (JSON.parse(await readFile(file, 'utf8')) === 'mobile') modes.current = 'mobile';
    } catch (error) {
      // Fall back to desktop, not to a temporary profile: the next explicit
      // switch must still repair the file or surface a write failure.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed?.(error);
    }
    return modes;
  }
  get mode() {
    return this.current;
  }
  // A shared browser owns a single context. Page-level listeners arrive too late for
  // an Agent's newPage().goto() or a popup's first navigation. Never replay a POST.
  async observe(context: BrowserContext) {
    if (this.current === 'desktop') {
      await this.session?.detach();
      this.session = undefined;
      return;
    }
    await this.start(context);
  }
  private async start(context: BrowserContext) {
    if (this.session) return;
    const browser = context.browser()!;
    const session = await browser.newBrowserCDPSession();
    try {
      const mobile = browserUserAgent(browser.version(), true);
      session.on('Fetch.requestPaused', async ({ requestId, request }) => {
        // Use one device identity for the entire browser. Re-evaluating hostnames
        // between redirects can bounce forever between mobile and desktop sites.
        const headers =
          this.current === 'mobile' &&
          Object.entries(request.headers).map(([name, value]) => {
            switch (name.toLowerCase()) {
              case 'user-agent':
                value = mobile;
                break;
              case 'sec-ch-ua-platform':
                value = JSON.stringify('Android');
                break;
              case 'sec-ch-ua-mobile':
                value = '?1';
                break;
            }
            return { name, value };
          });
        await session
          .send('Fetch.continueRequest', { requestId, ...(headers && { headers }) })
          .catch(() => undefined);
      });
      installDocumentGate(session, (id) => this.documents.get(id)?.());
      await session.send('Target.setDiscoverTargets', {
        discover: true,
        filter: [{ type: 'page' }]
      });
      await session.send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] });
    } catch (error) {
      await session.detach().catch(() => undefined);
      throw error;
    }
    this.session = session;
  }
  // BrowserTabs serializes writes with user input and Agent commands.
  async set(context: BrowserContext, mode: BrowserPageMode) {
    if (mode === 'mobile') await this.start(context);
    try {
      if (this.file) {
        const temp = `${this.file}.${randomUUID()}`;
        try {
          await writeFile(temp, JSON.stringify(mode), { mode: 0o600, flag: 'wx' });
          await rename(temp, this.file);
        } finally {
          await rm(temp, { force: true });
        }
      }
      this.current = mode;
    } finally {
      if (this.current === 'desktop') await this.observe(context);
    }
  }
}

// Page events are too late for immediate newPage().goto(). Arm the target at creation.
// Waiting for emulation inside Fetch.requestPaused deadlocks Chromium until commit.
function installDocumentGate(
  session: CDPSession,
  ready: (targetId: string) => Promise<void> | undefined
) {
  const targets = new Map<string, string>();
  const gateName = 'marDocumentStart_' + randomUUID().replaceAll('-', '_');
  let id = 0;
  function send(sessionId: string, method: string, params?: object) {
    return session.send('Target.sendMessageToTarget', {
      sessionId,
      message: JSON.stringify({ id: ++id, method, params })
    });
  }
  session.on('Target.targetCreated', ({ targetInfo }) => {
    if (targetInfo.type !== 'page') return;
    void session
      .send('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: false })
      .then(async ({ sessionId }) => {
        targets.set(sessionId, targetInfo.targetId);
        await Promise.all([
          send(sessionId, 'Page.enable'),
          send(sessionId, 'Debugger.enable'),
          // Ignore page-authored debugger statements; only our isolated start script may pause.
          send(sessionId, 'Debugger.setBlackboxPatterns', {
            skipAnonymous: true,
            patterns: [`^(?!mar-mode://${gateName}$).*`]
          }),
          send(sessionId, 'Page.addScriptToEvaluateOnNewDocument', {
            worldName: 'mar-document-mode',
            source: `if (self === top && /^https?:$/.test(location.protocol)) (function ${gateName}(){ debugger; })();\n//# sourceURL=mar-mode://${gateName}`
          })
        ]);
      })
      .catch(() => undefined);
  });
  session.on('Target.detachedFromTarget', ({ sessionId }) => targets.delete(sessionId));
  session.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
    const target = targets.get(sessionId);
    if (!target || !message.includes(gateName)) return;
    // Never resume an independent DevTools client's breakpoint.
    const event = JSON.parse(message) as {
      method: string;
      params?: { callFrames?: { functionName: string }[] };
    };
    if (
      event.method !== 'Debugger.paused' ||
      event.params?.callFrames?.[0]?.functionName !== gateName
    )
      return;
    void Promise.resolve(ready(target))
      .finally(() => send(sessionId, 'Debugger.resume'))
      .catch(() => undefined);
  });
}

/** Page-local emulation: no new context, no cookie copying and no automatic reload on redirect. */
export class BrowserDevice {
  private mobile: boolean | undefined = false;
  constructor(
    private readonly page: Page,
    private readonly session: () => Promise<CDPSession>
  ) {}

  async apply(size: BrowserSize, mobile: boolean) {
    const current = this.page.viewportSize();
    const changed = current?.width !== size.width || current.height !== size.height;
    if (changed) await this.page.setViewportSize(size);
    if (mobile === this.mobile && !(mobile && changed)) return;
    // A partial CDP failure must not let rollback skip the previous device settings.
    this.mobile = undefined;
    const cdp = await this.session();
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      ...size,
      screenWidth: size.width,
      screenHeight: size.height,
      mobile,
      deviceScaleFactor: BROWSER_DEVICE_SCALE_FACTOR
    });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: mobile ? browserUserAgent(this.page.context().browser()!.version(), true) : '',
      ...(mobile && {
        platform: 'Linux armv8l',
        userAgentMetadata: {
          mobile: true,
          platform: 'Android',
          platformVersion: '10.0.0',
          architecture: '',
          model: 'K'
        }
      })
    });
    this.mobile = mobile;
  }
}
