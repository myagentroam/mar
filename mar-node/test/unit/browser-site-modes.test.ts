import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { it, expect, vi } from 'vitest';
import { BrowserTabs } from '../../src/browser/browser-tabs.js';
import { BrowserSiteModes } from '../../src/browser/browser-site-modes.js';

it('shares a live page and applies the saved host mode to user and Agent navigations without replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mar-modes-'));
  const platforms = new Map<string, string | undefined>();
  let posts = 0;
  const hits = new Map<string, number>();
  const cookies: string[] = [];
  const server = createServer((request, response) => {
    if (request.method === 'POST') posts++;
    hits.set(request.url!, (hits.get(request.url!) ?? 0) + 1);
    if (request.url === '/redirect')
      return response.writeHead(302, { Location: base + '/end' }).end();
    platforms.set(request.url!, request.headers['sec-ch-ua-platform']?.toString());
    cookies.push(request.headers.cookie ?? '');
    response.setHeader('Content-Type', 'text/html');
    response.end(
      `<meta name="viewport" content="width=device-width">
       <script>
         ${request.url === '/debugger' ? `debugger; eval('debugger;');` : ''}
         document.title = JSON.stringify([innerWidth, navigator.maxTouchPoints > 0, navigator.userAgent.includes('Mobile')]);
       </script>
       <form method="post" action="/result"><input><button>Submit</button></form>
       <p>${request.headers['user-agent']}</p>`
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No local server');
  const base = `http://127.0.0.1:${address.port}`;
  const other = base.replace('127.0.0.1', 'localhost');
  const context = await chromium.launchPersistentContext(dir, {
    deviceScaleFactor: 2,
    channel: 'chromium',
    headless: true,
    chromiumSandbox: false
  });
  try {
    const page = context.pages()[0]!;
    const failed = vi.fn();
    const tabs = new BrowserTabs(context, {
      limit: 4,
      failed,
      modes: await BrowserSiteModes.open(dir)
    });
    await page.goto(base);
    const desktopPlatform = platforms.get('/');
    await context.addCookies([{ name: 'fixture', value: 'signed-in', url: base }]);
    const { activeId, viewVersion } = tabs.snapshot();
    const session = vi
      .spyOn(context.browser()!, 'newBrowserCDPSession')
      .mockRejectedValueOnce(new Error('setup failed'));
    await expect(tabs.setPageMode(viewVersion, 'mobile')).rejects.toThrow('setup failed');
    session.mockRestore();
    expect(
      await page.evaluate(() => [navigator.maxTouchPoints, navigator.userAgent.includes('Mobile')])
    ).toEqual([0, false]);
    expect((await BrowserSiteModes.open(dir)).get(base)).toBe('desktop');
    expect(tabs.tabControls(true).pageMode).toBe('desktop');
    const resize = vi
      .spyOn(page, 'setViewportSize')
      .mockRejectedValueOnce(new Error('resize failed'));
    await expect(tabs.setPageMode(tabs.snapshot().viewVersion, 'mobile')).rejects.toThrow(
      'resize failed'
    );
    resize.mockRestore();
    expect((await BrowserSiteModes.open(dir)).get(base)).toBe('desktop');
    expect(tabs.viewport.width).not.toBe(390);
    expect(tabs.tabControls(true).pageMode).toBe('desktop');
    await tabs.setPageMode(tabs.snapshot().viewVersion, 'mobile');
    await page.waitForLoadState();
    expect(await page.locator('p').textContent()).toContain('Mobile');
    expect(
      await page.evaluate(() => [
        innerWidth,
        navigator.maxTouchPoints > 0,
        navigator.userAgent.includes('Mobile')
      ])
    ).toEqual([390, true, true]);
    expect(cookies).toContain('fixture=signed-in');
    expect(tabs.tabControls(true).pageMode).toBe('mobile');
    expect(tabs.tabControls().pageMode).toBeUndefined();
    expect((await BrowserSiteModes.open(dir)).get(base + '/next')).toBe('mobile');
    expect(new BrowserSiteModes().get(base)).toBe('desktop');
    await page.locator('input').focus();
    await tabs.activeView!.input({
      type: 'text',
      text: 'shared',
      viewVersion: tabs.snapshot().viewVersion
    });
    expect(await page.locator('input').inputValue()).toBe('shared');
    tabs.resize({ width: 1100, height: 720 });
    expect(tabs.viewport.width).toBe(390);
    await page.goto(other + '/desktop');
    expect(desktopPlatform).toBeTruthy();
    expect.soft(platforms.get('/desktop')).toBe(desktopPlatform);
    expect.soft(await page.title()).toBe('[1100,false,false]');
    await vi.waitFor(async () => expect(await page.evaluate(() => innerWidth)).toBe(1100));
    expect(await page.locator('p').textContent()).not.toContain('Mobile');
    await page.goto(other + '/redirect');
    expect.soft(await page.title()).toBe('[390,true,true]');
    await vi.waitFor(async () => expect(await page.evaluate(() => innerWidth)).toBe(390));
    expect(await page.locator('p').textContent()).toContain('Mobile');
    await page.goBack();
    await vi.waitFor(async () => expect(await page.evaluate(() => innerWidth)).toBe(1100));
    await page.goForward();
    await vi.waitFor(async () => expect(await page.evaluate(() => innerWidth)).toBe(390));
    const agentPage = await context.newPage();
    await agentPage.goto(base + '/agent');
    expect.soft(await agentPage.title()).toBe('[390,true,true]');
    expect(hits.get('/agent')).toBe(1);
    expect.soft(platforms.get('/agent')).toBe('"Android"');
    expect(await agentPage.locator('p').textContent()).toContain('Mobile');
    await Promise.all(
      [0, 1].map(async (i) => {
        const next = await context.newPage();
        try {
          await next.goto(base + '/parallel' + i);
          expect.soft(await next.title()).toBe('[390,true,true]');
          expect(hits.get('/parallel' + i)).toBe(1);
        } finally {
          await next.close();
        }
      })
    );
    // An independent debugging client owns its own breakpoints.
    const debug = await context.newCDPSession(agentPage);
    await debug.send('Debugger.enable');
    await debug.send('Debugger.setBreakpointByUrl', {
      url: 'fixture://independent',
      lineNumber: 0
    });
    const paused = new Promise<void>((resolve) => debug.once('Debugger.paused', () => resolve()));
    const result = agentPage.evaluate('1+2\n//# sourceURL=fixture://independent');
    await paused;
    await debug.send('Runtime.getIsolateId');
    try {
      await debug.send('Debugger.resume');
    } finally {
      await debug.detach();
    }
    expect(await result).toBe(3);
    await agentPage.goto(base + '/debugger', { timeout: 3000 });
    expect(await agentPage.title()).toBe('[390,true,true]');
    await tabs.open(base + '/new');
    await context.pages().at(-1)!.waitForLoadState();
    expect.soft(await context.pages().at(-1)!.title()).toBe('[390,true,true]');
    expect(await context.pages().at(-1)!.locator('p').textContent()).toContain('Mobile');
    tabs.select(activeId!);
    await expect(tabs.setPageMode(viewVersion, 'desktop')).rejects.toThrow();
    // A slow reload must not stall input or detach on the other shared tabs.
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const reload = page.reload.bind(page);
    vi.spyOn(page, 'reload').mockImplementationOnce(async (options) => {
      started.resolve();
      await gate.promise;
      return reload(options);
    });
    const switching = tabs.setPageMode(activeId!, 'desktop');
    await started.promise;
    let inputRan = false;
    const input = tabs.orderInput(async () => {
      inputRan = true;
    });
    try {
      await vi.waitFor(() => expect(inputRan).toBe(true));
    } finally {
      gate.resolve();
      await Promise.all([input, switching]);
    }
    await page.waitForLoadState();
    expect(
      await page.evaluate(() => [
        innerWidth,
        navigator.maxTouchPoints,
        navigator.userAgent.includes('Mobile')
      ])
    ).toEqual([1100, 0, false]);
    expect((await BrowserSiteModes.open(dir)).get(base)).toBe('desktop');
    await page.getByRole('button').click();
    await page.waitForURL(base + '/result');
    expect(posts).toBe(1);
    await tabs.setPageMode(activeId!, 'mobile');
    await page.waitForLoadState();
    expect(posts).toBe(1);
    await page.evaluate(() => history.replaceState({}, '', '/receipt'));
    await tabs.setPageMode(activeId!, 'desktop');
    expect(posts).toBe(1);
    expect(hits.has('/receipt')).toBe(false);
    await tabs.setPageMode(activeId!, 'mobile');
    expect((await BrowserSiteModes.open(dir)).get(base)).toBe('mobile');
    expect(await page.evaluate(() => innerWidth)).toBe(390);
    expect(failed).not.toHaveBeenCalled();
  } finally {
    await context.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
