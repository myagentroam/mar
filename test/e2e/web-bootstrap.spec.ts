import { readFile } from 'node:fs/promises';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import { mockConsoleApi, json } from './support/web-console-api.js';
// @test-covers mar-web-console/index.html
import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const bootstrapUrl = 'http://console-bootstrap.test/console';
const bootstrapFile = fileURLToPath(new URL('../../mar-web-console/index.html', import.meta.url));

for (const theme of ['daylight', 'dark']) {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 }
  ]) {
    test(`bootstrap stays centered and respects reduced motion in ${theme} at ${viewport.width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
      // Serve the real entry HTML without loading the application or starting a backend.
      await page.route('**/*', (route) =>
        route.request().url() === bootstrapUrl
          ? route.fulfill({ path: bootstrapFile, contentType: 'text/html' })
          : route.abort()
      );
      await page.goto(bootstrapUrl);
      const root = page.locator('html');
      const bootstrap = page.locator('#mar-bootstrap');
      const graphic = bootstrap.locator('.mar-bootstrap__trace');
      const dark = theme === 'dark';
      if (dark) await expect(root).toHaveAttribute('data-theme', 'dark');
      else await expect(root).not.toHaveAttribute('data-theme');
      await expect(bootstrap).toBeVisible();
      await expect(bootstrap).toHaveCSS(
        'background-color',
        dark ? 'rgb(26, 26, 26)' : 'rgb(248, 251, 255)'
      );
      await expect(graphic).toHaveCSS(
        'border-top-color',
        dark ? 'rgb(23, 137, 252)' : 'rgb(0, 87, 219)'
      );
      await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
        'content',
        dark ? '#1a1a1a' : '#f8fbff'
      );
      const bounds = await graphic.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x + bounds!.width / 2).toBeCloseTo(viewport.width / 2, 0);
      expect(bounds!.y + bounds!.height / 2).toBeCloseTo(viewport.height / 2, 0);
      await expect(graphic).toHaveCSS('width', '20px');
      await expect(graphic).toHaveCSS('height', '20px');
      expect(bounds!.height).toBeCloseTo(bounds!.width, 1);
      await expect(graphic).toHaveCSS('border-top-width', '2px');
      await expect(graphic).toHaveCSS('border-inline-end-color', 'rgba(0, 0, 0, 0)');
      expect(
        await graphic.evaluate((element) => element.getAnimations({ subtree: true }).length)
      ).toBe(1);
      expect(
        await graphic.evaluate(async (element) => {
          const animation = element.getAnimations({ subtree: true })[0]!;
          await animation.ready;
          const before = Number(animation.currentTime);
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          return Number(animation.currentTime) > before;
        })
      ).toBe(true);
      await graphic.evaluate((element) => {
        for (const animation of element.getAnimations({ subtree: true })) {
          animation.pause();
          animation.currentTime = 350;
        }
      });
      await page.screenshot({
        path: testInfo.outputPath('bootstrap.png'),
        clip: { x: viewport.width / 2 - 80, y: viewport.height / 2 - 80, width: 160, height: 160 }
      });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect
        .poll(() => graphic.evaluate((element) => element.getAnimations({ subtree: true }).length))
        .toBe(0);
      await expect(graphic).toBeVisible();
      await expect(bootstrap).toHaveCSS('transition-duration', '0s');
      await expect(bootstrap).toHaveCSS('opacity', '1');
    });
  }
}

test('cached loading color covers the initial canvas as well as the spinner surface', async ({
  page
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('mar.extensionAccount', '1');
    localStorage.setItem(
      'mar.extensions.1',
      JSON.stringify([
        { appId: 'paint', snapshotId: 'published1', entry: 'extension.js', releaseGeneration: 1 }
      ])
    );
    localStorage.setItem('mar.extensionPaint.1', 'dark:#123456:#aaccee');
  });
  await page.route('**/*', (route) =>
    route.request().isNavigationRequest()
      ? route.fulfill({ path: bootstrapFile, contentType: 'text/html' })
      : route.abort()
  );
  await page.goto(bootstrapUrl);
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(18, 52, 86)', {
    timeout: 1000
  });
  await page.goto(bootstrapUrl + '?extensions=off');
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(26, 26, 26)');
});

// @test-covers packages/web-core/src/service/mini-apps/extension-host.ts
// @test-covers packages/web-core/src/App.vue
test('Workbench preloads scripts before identity and activates once with workbench services', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/new-session-group.html');
  const url = new URL('/console', fixture.url).href;
  const html = (await readFile(bootstrapFile, 'utf8')).replace(
    '/src/main.ts',
    '/packages/web-core/test/e2e/new-session-group-app.ts'
  );
  const release = {
    appId: 'paint',
    snapshotId: 'published1',
    entry: 'extension.js',
    releaseGeneration: 1
  };
  const manifest = { name: 'Paint', version: '1.0.0', extension: { entry: release.entry } };
  let unblock!: () => void;
  let gate = Promise.resolve();
  let requests = 0;
  let confirm: (() => void) | undefined;
  let releaseCatalog!: () => void;
  try {
    await mockConsoleApi(page, 'MANAGED', ['history.read'], []);
    await page.route('**/api/auth/me', (route) =>
      json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
    );
    await page.route('**/console*', (route) =>
      route.request().isNavigationRequest()
        ? route.fulfill({ body: html, contentType: 'text/html' })
        : route.fallback()
    );
    await page.addInitScript(
      (r) => localStorage.setItem('mar.extensions.1', JSON.stringify([r])),
      release
    );
    await page.route('**/api/experimental/apps', (route) =>
      json(route, {
        items: [
          {
            ...release,
            organizationId: null,
            publishedSnapshotId: release.snapshotId,
            draft: manifest,
            published: manifest
          }
        ]
      })
    );
    await page.route('**/extensions/1/published1/published/extension.js*', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `window.imported = true;
      export default async function({ signal }){
      const host = window.marServices;
      window.subscriptions = [];
      if (host) {
        for (const [key, source] of Object.entries({
          runs: host.notifications.recentRuns, live: host.live.connected, activity: [host.notifications.notifications, host.notifications.notificationRevision]
        })) {
          if (![source].flat().every(Boolean)) throw Error('Missing service: ' + key);
          const stop = host.watch(source, () => window.subscriptions.push(key), { immediate: true });
          signal.addEventListener('abort', stop, { once: true });
        }
      }
      await fetch('/paint-settings');
      const node = document.createElement('style');
      node.textContent='html.console-ui:root { --mar-ui-bg-page: #123456; --mar-ui-control-primary-bg: #aaccee; }';
      document.head.append(node);
      return () => node.remove();
    }`
      })
    );
    await page.route('**/paint-settings', async (route) => {
      requests++;
      await gate;
      await route.fulfill({ body: 'ok' });
    });
    const root = page.locator('html');
    const splash = page.locator('#mar-bootstrap');
    await page.goto(url);
    await expect.poll(() => requests).toBe(1);
    await expect(root).toHaveAttribute('data-mar-palette', 'ready');
    await expect(splash).toHaveCount(0);
    gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });

    const identity = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    await page.route('**/api/auth/me', async (route) => {
      await identity;
      await route.fallback();
    });
    async function holdCatalog() {
      const gate = Promise.withResolvers<void>();
      releaseCatalog = gate.resolve;
      await page.route(
        '**/api/experimental/apps',
        async (route) => {
          await gate.promise;
          await route.fallback();
        },
        { times: 1 }
      );
    }
    await holdCatalog();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'imported'))).toBe(true);
    expect(
      await page.evaluate(() => 'subscriptions' in window || !!Reflect.get(window, 'marServices'))
    ).toBe(false);
    expect(requests).toBe(1);
    await expect(root).toHaveAttribute('data-mar-palette', 'pending', { timeout: 1000 });
    await expect(splash).toHaveCSS('background-color', 'rgb(18, 52, 86)');
    await expect(page.locator('.mar-bootstrap__trace')).toHaveCSS('color', 'rgb(170, 204, 238)');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#123456');
    confirm!();
    await expect.poll(() => requests).toBe(2);
    expect(await page.evaluate(() => Reflect.get(window, 'subscriptions'))).toEqual(
      expect.arrayContaining(['runs', 'live', 'activity'])
    );
    releaseCatalog();
    unblock();
    await expect(root).toHaveAttribute('data-mar-palette', 'ready');
    await expect(splash).toHaveCount(0);
    expect(requests).toBe(2);
    await expect(root).toHaveCSS('background-color', 'rgb(18, 52, 86)');
    await page.route('**/api/experimental/apps', (route) => json(route, { items: [] }), {
      times: 1
    });
    await page.reload();
    await expect(root).toHaveAttribute('data-mar-palette', 'ready');
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('mar.extensions.1')))
      .toBeNull();
    await expect(root).not.toHaveCSS('background-color', 'rgb(18, 52, 86)');
    const beforeSafe = requests;
    await page.goto(url + '?extensions=off');
    await expect(root).toHaveAttribute('data-mar-palette', 'ready');
    await expect(splash).toHaveCount(0);
    expect(requests).toBe(beforeSafe);
    // An early module imported for the previous account must never run for the next one.
    const switchIdentity = Promise.withResolvers<void>();
    confirm = switchIdentity.resolve;
    await page.evaluate(() => localStorage.setItem('mar.extensionAccount', '1'));
    await page.route(
      '**/api/auth/me',
      async (route) => {
        await switchIdentity.promise;
        await json(route, { authenticated: true, userId: 2, username: 'other', isAdmin: true });
      },
      { times: 1 }
    );
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'imported'))).toBe(true);
    switchIdentity.resolve();
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('mar.extensionAccount')))
      .toBe('2');
    await expect(root).toHaveAttribute('data-mar-palette', 'ready');
    expect(await page.evaluate(() => 'subscriptions' in window)).toBe(false);
    expect(requests).toBe(beforeSafe);
    await page.evaluate(() => localStorage.setItem('mar.extensionAccount', '1'));
    // A failed speculative activation can retry after directory verification, not on identity alone.
    await holdCatalog();
    let attempts = 0;
    let allowIdentity!: () => void;
    const blocked = new Promise<void>((resolve) => {
      allowIdentity = resolve;
    });
    confirm = allowIdentity;
    await page.route('**/api/auth/me', async (r) => {
      await blocked;
      await r.fallback();
    });
    await page.route('**/extensions/1/published1/published/extension.js*', (r) =>
      r.fulfill({
        contentType: 'text/javascript',
        body: `window.failureImported = true; export default function({signal}){
          window.attempts = (window.attempts ?? 0) + 1;
          signal.addEventListener('abort',()=>{void fetch('/failed-activation')});
          throw Error('failed');
        }`
      })
    );
    await page.route('**/failed-activation', (r) => {
      attempts++;
      return r.fulfill({ body: 'failed' });
    });
    await page.goto(url);
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'failureImported'))).toBe(true);
    expect(attempts).toBe(0);
    allowIdentity();
    await expect.poll(() => attempts).toBe(1);
    expect(await page.evaluate(() => Reflect.get(window, 'attempts'))).toBe(1);
    releaseCatalog();
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('mar.extensionPaint.1')))
      .toBeNull();
    await expect(root).toHaveAttribute('data-mar-palette', 'ready');
    await expect(splash).toHaveCount(0);
    await expect(root).not.toHaveCSS('background-color', 'rgb(18, 52, 86)');
    await expect.poll(() => attempts).toBe(2);
    expect(await page.evaluate(() => Reflect.get(window, 'attempts'))).toBe(2);
    await page.route('**/extensions/1/published1/published/extension.js*', (r) => r.abort());
    await page.goto(url);
    await expect(root).toHaveAttribute('data-mar-palette', 'ready');
    await expect(splash).toHaveCount(0);
    await expect(root).not.toHaveCSS('background-color', 'rgb(18, 52, 86)');
  } finally {
    releaseCatalog?.();
    confirm?.();
    unblock?.();
    await fixture.close();
  }
});
