import type { MiniAppFrame } from './support/mini-app-runtime.js';
import { test, expect } from '@playwright/test';
import { startMiniAppFixture } from './support/mini-app-runtime.js';
test('Mini App runs relative modules in an opaque frame and releases the last offline edit before remount', async ({
  page,
  context
}) => {
  const fixture = await startMiniAppFixture();
  try {
    await page.goto(fixture.url);
    const open = page.getByRole('button', { name: 'Open' });
    await open.click();
    const input = page.frameLocator('iframe').getByRole('textbox');
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue('empty');
    expect(await input.evaluate(() => self.origin)).toBe('null');
    await input.focus();
    await input.evaluate((el) => {
      window.addEventListener('mar:themechange', () => {
        el.dataset.accent = getComputedStyle(document.documentElement)
          .getPropertyValue('--mar-ui-color-accent')
          .trim();
      });
    });
    for (const [mode, color] of [
      ['light', '#f02233'],
      ['dark', '#5aeeaa'],
      ['dark', '#132456']
    ] as const) {
      await page.evaluate(
        ([mode, color]) => {
          document.documentElement.dataset.theme = mode;
          document.documentElement.style.setProperty('--mar-ui-color-accent', color!);
          window.dispatchEvent(new Event('fixture-palette'));
        },
        [mode, color]
      );
      await expect(input).toHaveAttribute('data-accent', color);
      expect(
        await input.evaluate(
          async () => (await (window as MiniAppFrame).mar.app.context.get()).theme
        )
      ).toBe(mode);
      await expect(input).toBeFocused();
    }
    await page.evaluate(() => {
      document.documentElement.style.removeProperty('--mar-ui-color-accent');
      window.dispatchEvent(new Event('fixture-palette'));
    });
    await expect(input).toHaveAttribute('data-accent', '#59d5ea');
    expect(
      await input.evaluate(() => {
        const root = document.documentElement;
        const css = getComputedStyle(root);
        return [
          css.getPropertyValue('--mar-ui-bg-panel').trim(),
          css.getPropertyValue('--mar-ui-font-sans').includes('Inter'),
          css.getPropertyValue('--mar-terminal-background'),
          css.getPropertyValue('--mar-bg-panel'),
          root.style.getPropertyValue('--mar-ui-color-accent')
        ];
      })
    ).toEqual(['#1e1e1e', true, '', '', '']);
    await context.setOffline(true);
    await input.fill('A');
    await input.fill('B');
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('iframe')).toHaveCount(0);
    await context.setOffline(false);
    await open.click();
    await expect(input).toHaveValue('B');
    await input.focus();
    await input.evaluate((el) => {
      for (const init of [{ repeat: true }, { isComposing: true }])
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, ...init }));
      el.addEventListener('keydown', (e) => e.preventDefault(), { once: true });
    });
    await input.press('Escape');
    await expect(input).toHaveValue('B');
    await input.press('Escape');
    await expect(page.locator('iframe')).toHaveCount(0, { timeout: 2000 });
    expect(await page.locator('body').getAttribute('data-error')).toBeNull();
  } finally {
    await fixture.close();
  }
});
test('Mini App static resources deny direct authority, missing files and requests after revocation', async ({
  page
}) => {
  const fixture = await startMiniAppFixture();
  try {
    await page.goto(fixture.url);
    await page.getByRole('button', { name: 'Open' }).click();
    const input = page.frameLocator('iframe').getByRole('textbox');
    await expect(input).toBeEnabled();
    const { base } = fixture;
    await fixture.renew();
    const doc = await page.request.get(base + 'index.html');
    expect(doc.headers()['content-security-policy']).toContain('sandbox allow-scripts');
    expect(doc.headers()['cache-control']).toContain('no-store');
    expect((await page.request.get(base + 'absent.js')).status()).toBe(404);
    expect(
      await input.evaluate(async () => {
        const path = './lazy.js';
        return (await import(path)).default;
      })
    ).toBe('V1');
    fixture.revoke();
    expect((await page.request.get(base + 'data.json')).status()).toBe(403);
  } finally {
    await fixture.close();
  }
});
test('A failed write is reported and the in-page draft survives a frame replacement', async ({
  page
}) => {
  const fixture = await startMiniAppFixture();
  try {
    await page.goto(fixture.url);
    const open = page.getByRole('button', { name: 'Open' });
    await open.click();
    const input = page.frameLocator('iframe').getByRole('textbox');
    await expect(input).toBeEnabled();
    await page.evaluate(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException('Full', 'QuotaExceededError');
      };
    });
    await input.fill('unconfirmed');
    await expect(input).toHaveAttribute('data-failure', 'LOCAL_WRITE_FAILED');
    await expect(page.locator('body')).toHaveAttribute('data-error', 'LOCAL_WRITE_FAILED');
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('iframe')).toHaveCount(0);
    await open.click();
    await expect(input).toHaveValue('unconfirmed');
  } finally {
    await fixture.close();
  }
});

import { devices } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { startMiniAppInstallation } from './support/mini-app-installation.js';

test('Mini App installation identity and launch isolation', async ({ browser, browserName }) => {
  const server = await startMiniAppInstallation();
  try {
    const profiles =
      browserName === 'chromium'
        ? ['Desktop Chrome', 'Pixel 7']
        : browserName === 'webkit'
          ? ['iPhone 13']
          : ['Desktop Firefox'];
    for (const profile of profiles)
      await test.step(profile, async () => {
        const context = await browser.newContext({
          ...devices[profile]!,
          locale: 'en-US',
          baseURL: server.origin,
          serviceWorkers: 'block'
        });
        try {
          const a = randomUUID(),
            b = randomUUID();
          const label = 'A & <Test> "</title><script>bad()</script>"';
          server.releases.set(a, { name: label, color: '#224466' });
          server.releases.set(b, { name: 'Calendar', color: '#cc4422' });
          let version = 1,
            signedOut = false,
            revoked = false;
          await context.route('**/api/experimental/apps/*/runtime', async (route) => {
            const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
            if (signedOut)
              return route.fulfill({ status: 401, json: { error: { code: 'UNAUTHENTICATED' } } });
            if (revoked && id === a)
              return route.fulfill({ status: 403, json: { error: { code: 'APP_NOT_FOUND' } } });
            const snapshotId = randomUUID();
            await route.fulfill({
              json: {
                appId: id,
                userId: '1',
                runtimeId: randomUUID(),
                credential: 'test-only',
                bridgeId: 'test',
                snapshotId,
                manifest: { name: server.releases.get(id)!.name, apiRevision: 1 },
                surface: 'standalone',
                mode: 'published',
                entry: `/api/experimental/app-resources/${id}/${id === a ? version : 1}.html`,
                expiresAt: Date.now() + 600000
              }
            });
          });
          const page = await context.newPage();
          await page.goto('/console', { waitUntil: 'domcontentloaded' });
          const manifest = async () => {
            const link = page.locator('link[rel=manifest]');
            await expect(link).toHaveCount(1);
            const url = await link.evaluate((el: HTMLLinkElement) => el.href);
            const response = await context.request.get(url);
            expect(response.ok()).toBe(true);
            if (new URL(url).pathname.startsWith('/apps/'))
              expect(response.headers()['cache-control']).toContain('no-store');
            return response.json();
          };
          const main = await manifest();
          async function check(id: string, revision: number) {
            const path = '/apps/' + id + '/';
            const shell = await page.goto(path + '#/detail');
            const html = await shell!.text();
            expect(html).not.toContain('<script>bad()</script>');
            if (id === a) expect(html).toContain('A &amp; &lt;Test&gt;');
            else expect(html).toContain('<title>Calendar</title>');
            expect(html).not.toContain('Private');
            await expect(page).toHaveTitle(server.releases.get(id)!.name);
            await expect(page.locator('iframe')).toHaveAttribute('src', /#\/detail$/);
            await expect(page.frameLocator('iframe').locator('body')).toHaveText(
              '/fixture/' + id + '/' + revision
            );
            await expect(page.frameLocator('iframe').locator('html')).toHaveAttribute(
              'data-theme',
              /^(light|dark)$/
            );
            const m = await manifest();
            expect(m).toMatchObject({
              name: server.releases.get(id)!.name,
              short_name: 'App ' + id.slice(0, 6),
              theme_color: '#123456',
              scope: path,
              start_url: path,
              id: path,
              display: 'standalone'
            });
            expect(m.id).not.toBe(main.id);
            expect(JSON.stringify(m)).not.toContain('Private');
            for (const [rel, size] of [
              ['apple-touch-icon', 180],
              ['icon', 32]
            ] as const) {
              const href = await page.locator(`link[rel=${rel}]`).getAttribute('href');
              expect(href).toContain(path + 'icons/' + size + '.png?v=');
              const bytes = await (await context.request.get(href!)).body();
              expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([size, size]);
            }
            for (const size of [192, 512]) {
              const icon = m.icons.find(
                (item: { sizes: string }) => item.sizes === size + 'x' + size
              );
              const bytes = await (await context.request.get(icon.src)).body();
              expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([size, size]);
            }
            await expect(page.locator('.mini-app-page details')).toHaveCount(0);
            expect(
              await page.evaluate(() =>
                window.dispatchEvent(new Event('beforeinstallprompt', { cancelable: true }))
              )
            ).toBe(true);
            await expect
              .poll(() =>
                page.locator('iframe').evaluate((frame) => {
                  const { top, left, width, height } = frame.getBoundingClientRect();
                  return top === 0 && left === 0 && width === innerWidth && height === innerHeight;
                })
              )
              .toBe(true);
            return m;
          }
          const first = await check(a, 1),
            other = await check(b, 1);
          expect(other.id).not.toBe(first.id);
          server.releases.set(a, { name: 'Updated', color: '#118822' });
          version++;
          await page.goto(first.start_url);
          await page.reload();
          await expect(page.frameLocator('iframe').locator('body')).toHaveText(
            '/fixture/' + a + '/2'
          );
          const updated = await manifest();
          expect(updated).toMatchObject({
            id: first.id,
            start_url: first.start_url,
            scope: first.scope,
            name: 'Updated'
          });
          expect(updated.icons[0].src).not.toEqual(first.icons[0].src);
          signedOut = true;
          await page.goto('about:blank');
          await page.goto(first.start_url + '#/detail');
          await expect(page).toHaveURL(server.origin + '/console?miniApp=' + a + '#/detail');
          await expect(page.locator('iframe')).toHaveCount(0);
          signedOut = false;
          await page.goto(first.start_url);
          await expect(page.frameLocator('iframe').locator('body')).toHaveText(
            '/fixture/' + a + '/2'
          );
          revoked = true;
          await page.reload();
          await expect(page.getByRole('alert')).toBeVisible();
          await expect(page.locator('iframe')).toHaveCount(0);
          await page.goto(other.start_url);
          await expect(page.frameLocator('iframe').locator('body')).toHaveText(
            '/fixture/' + b + '/1'
          );
        } finally {
          await context.close();
        }
      });
  } finally {
    await server.close();
  }
});

test('receipt reads retry only transient uncertainty and keep the original ID usable', async ({
  page
}) => {
  const fixture = await startMiniAppFixture();
  try {
    await page.goto(fixture.url);
    await page.getByRole('button', { name: 'Open' }).click();
    const input = page.frameLocator('iframe').getByRole('textbox');
    await expect(input).toBeEnabled();
    const get = (id: string) =>
      input.evaluate(async (_, key) => {
        try {
          return await (window as MiniAppFrame).mar.app.agent.get(key);
        } catch (e) {
          if (!e || typeof e !== 'object' || !('code' in e) || !('permanent' in e)) throw e;
          return { code: e.code, permanent: e.permanent };
        }
      }, id);
    for (const id of ['race', 'lost']) expect(await get(id)).toEqual({ requestId: id, count: 2 });
    expect(await get('late')).toEqual({ code: 'APP_REQUEST_NOT_FOUND', permanent: false });
    await expect(page.locator('body')).toHaveAttribute('data-queries', '3');
    expect(await get('late')).toEqual({ requestId: 'late', count: 4 });
    expect(await get('expired')).toEqual({ code: 'APP_RECEIPT_EXPIRED', permanent: true });
    await expect(page.locator('body')).toHaveAttribute('data-queries', '1');
  } finally {
    await fixture.close();
  }
});

test('Closing a widget before SDK connection does not report a lost draft', async ({ page }) => {
  const fixture = await startMiniAppFixture();
  const sdk = Promise.withResolvers<void>();
  try {
    await page.route('**/mini-app-sdk.js', async (route) => {
      await sdk.promise;
      await route.abort();
    });
    await page.goto(fixture.url + '?widget');
    const requested = page.waitForRequest('**/mini-app-sdk.js');
    await page.getByRole('button', { name: 'Open' }).click();
    await requested;
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('iframe')).toHaveCount(0);
    expect(await page.locator('body').getAttribute('data-error')).toBeNull();
  } finally {
    sdk.resolve();
    await fixture.close();
  }
});

test('A themed widget accepts edits while an image still blocks load', async ({ page }) => {
  const fixture = await startMiniAppFixture({ image: true });
  const image = Promise.withResolvers<void>();
  try {
    await page.route('**/slow.png', async (route) => {
      await image.promise;
      await route.abort();
    });
    await page.goto(fixture.url + '?widget');
    const requested = page.waitForRequest('**/slow.png');
    await page.getByRole('button', { name: 'Open' }).click();
    await requested;
    const close = page.getByRole('button', { name: 'Close' });
    await close.focus();
    const frame = page.frameLocator('iframe');
    await expect(frame.locator('textarea')).toBeEnabled();
    await expect(page.locator('body')).toHaveAttribute('data-ready', 'true');
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    );
    await expect(close).toBeFocused();
    await frame.getByRole('textbox').fill('editing');
    expect(await frame.locator('html').evaluate(() => document.readyState)).toBe('interactive');
  } finally {
    image.resolve();
    await fixture.close();
  }
});

test('An SDK without the appearance acknowledgement does not leave a loaded frame hidden', async ({
  page
}) => {
  const fixture = await startMiniAppFixture();
  try {
    await page.route('**/mini-app-sdk.js', async (route) => {
      const response = await route.fetch();
      const source = await response.text();
      expect(source).toContain('appearance-applied');
      await route.fulfill({ response, body: source.replace('appearance-applied', 'legacy-event') });
    });
    await page.goto(fixture.url);
    await page.getByRole('button', { name: 'Open' }).click();
    const field = page.frameLocator('iframe').getByRole('textbox');
    await expect(field).toBeVisible();
    await expect(field).toHaveValue('empty');
  } finally {
    await fixture.close();
  }
});

test('Mini App initial canvas follows the stored theme before external assets load', async ({
  page
}) => {
  const server = await startMiniAppInstallation();
  try {
    const id = randomUUID();
    server.releases.set(id, { name: 'Calendar', color: '#224466' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route('**/assets/**', (route) => route.abort());
    await page.goto(server.origin + '/apps/' + id + '/');
    const root = page.locator('html');
    await expect(root).toHaveAttribute('data-theme', 'dark');
    await expect(root).toHaveCSS('color-scheme', 'dark');
    await expect(root).toHaveCSS('background-color', 'rgb(26, 26, 26)');
    await page.unroute('**/assets/**');
    await page.route('**/assets/*.js', (route) => route.abort());
    await page.reload();
    await expect(page.locator('#mar-bootstrap')).toHaveCSS('background-color', 'rgb(26, 26, 26)');
    await page.evaluate(() => localStorage.setItem('mar.theme', 'daylight'));
    await page.reload();
    await expect(root).toHaveCSS('color-scheme', 'light');
    await expect(root).toHaveCSS('background-color', 'rgb(248, 251, 255)');
  } finally {
    await server.close();
  }
});
