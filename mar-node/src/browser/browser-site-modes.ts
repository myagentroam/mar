import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserPageMode } from '@myagentroam/protocol';
import type { BrowserContext, CDPSession, Page } from 'playwright';
import { BROWSER_DEVICE_SCALE_FACTOR, type BrowserSize } from './browser-capture-config.js';

const desktopPlatform =
  process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';

function mobileUA(version: string) {
  return `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Mobile Safari/537.36`;
}
export const mobileViewport = { width: 390, height: 844 } as const;

function key(address: string) {
  const url = URL.parse(address);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return;
  return createHash('sha256').update(url.hostname).digest('hex');
}

/** One owner per browser profile. Temporary instances never touch disk. */
export class BrowserSiteModes {
  private session: CDPSession | undefined;
  private readonly documents = new Map<string, () => Promise<void>>();
  registerDocument(page: Page, targetId: string, ready: () => Promise<void>) {
    if (page.isClosed()) return;
    this.documents.set(targetId, ready);
    page.once('close', () => this.documents.delete(targetId));
  }
  private hosts = new Set<string>();
  constructor(private readonly file?: string) {}
  static async open(directory: string | undefined) {
    if (!directory) return new BrowserSiteModes();
    const file = join(directory, 'mar-mobile-sites.json');
    const modes = new BrowserSiteModes(file);
    try {
      const hosts: unknown = JSON.parse(await readFile(file, 'utf8'));
      if (Array.isArray(hosts))
        for (const host of hosts)
          if (typeof host === 'string' && /^[a-f0-9]{64}$/u.test(host)) modes.hosts.add(host);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return modes;
  }
  get enabled() {
    return this.hosts.size > 0;
  }
  get(address: string): BrowserPageMode | undefined {
    const host = key(address);
    if (host) return this.hosts.has(host) ? 'mobile' : 'desktop';
  }
  // A shared browser owns a single context. Page-level listeners arrive too late for
  // an Agent's newPage().goto() or a popup's first navigation. Never replay a POST.
  async observe(context: BrowserContext) {
    if (!this.enabled) {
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
      const desktop = (await session.send('Browser.getVersion')).userAgent;
      const mobile = mobileUA(browser.version());
      session.on('Fetch.requestPaused', async ({ requestId, frameId, request }) => {
        const mode = this.get(request.url);
        // Only top-level page targets can inherit a host override, not embedded login frames.
        const target =
          mode &&
          (await session
            .send('Target.getTargetInfo', { targetId: frameId })
            .catch(() => undefined));
        const headers =
          target &&
          target.targetInfo.type === 'page' &&
          Object.entries(request.headers).map(([name, value]) => {
            switch (name.toLowerCase()) {
              case 'user-agent':
                value = mode === 'mobile' ? mobile : desktop;
                break;
              case 'sec-ch-ua-platform':
                value = JSON.stringify(mode === 'mobile' ? 'Android' : desktopPlatform);
                break;
              case 'sec-ch-ua-mobile':
                value = mode === 'mobile' ? '?1' : '?0';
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
  async set(context: BrowserContext, address: string, mode: BrowserPageMode) {
    const host = key(address);
    if (!host) throw new Error('BROWSER_INVALID_ADDRESS');
    const hosts = new Set(this.hosts);
    if (mode === 'mobile') hosts.add(host);
    else hosts.delete(host);
    // Prepare the first-document hook before publishing a preference to disk or other tabs.
    if (hosts.size) await this.start(context);
    try {
      if (this.file) {
        const temp = `${this.file}.${randomUUID()}`;
        try {
          await writeFile(temp, JSON.stringify([...hosts]), { mode: 0o600, flag: 'wx' });
          await rename(temp, this.file);
        } finally {
          await rm(temp, { force: true });
        }
      }
      this.hosts = hosts;
    } finally {
      if (!this.enabled) await this.observe(context);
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
      userAgent: mobile ? mobileUA(this.page.context().browser()!.version()) : '',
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
