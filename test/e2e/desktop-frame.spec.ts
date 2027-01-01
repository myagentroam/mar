import { mockConsoleApi, json } from './support/web-console-api.js';
import { test, expect } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
// @test-covers packages/web-core/src/service/desktop-host.ts
// @test-covers packages/web-core/src/view/workbench/WorkbenchPage.vue
test('Desktop separates its toolbar from workspace tabs and updates its frame without changing browser layout', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/new-session-group.html');
  try {
    const url = fixture.url + 'new-session-group.html?docs';
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.goto(url);
    const shell = page.locator('.console-shell');
    await expect(shell).toBeVisible();
    await expect(shell).not.toHaveClass(/desktop-frame/);
    const toolbar = page.locator('.desktop-titlebar');
    await expect(toolbar).toHaveCount(0);
    await page.route('**/api/auth/me', (route) =>
      json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
    );
    await page.route('**/api/workbench-capabilities', (route) =>
      json(route, { serverVersion: '0.20.10' })
    );
    await page.addInitScript(() =>
      Object.assign(window, {
        marDesktop: {
          version: 1,
          desktopVersion: '0.20.0',
          platform: 'win32',
          showMenu: (keyboard: boolean) => {
            document.documentElement.dataset.action = keyboard ? 'keyboard-menu' : 'menu';
          },
          watchDownloads: (notify: (status: unknown) => void) => {
            Object.assign(window, { notify });
            return () => Reflect.deleteProperty(window, 'notify');
          },
          showDownloads: () => {
            document.documentElement.dataset.action = 'downloads';
          },
          overlay: (ready: boolean) => (document.documentElement.dataset.fused = String(ready)),
          appearance: (value: { page: string } | null) => {
            document.documentElement.dataset.pageColor = value?.page ?? '';
            Object.assign(window, { publishedPalette: value });
          }
        }
      })
    );
    await page.route('**/new-session-group.html?docs', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body: (await response.text()).replace('<html ', '<html data-mar-palette="pending" ')
      });
    });
    await page.goto(url);
    await expect(page.locator('html')).toHaveAttribute('data-mar-palette', 'ready');
    await expect(shell).toHaveClass(/desktop-frame/);
    await expect(page.locator('html')).toHaveAttribute('data-fused', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-page-color', /^#[a-f0-9]{6}$/i);
    await expect(page.locator('.desktop-frame .workbench-header')).toHaveCount(1);
    await expect(toolbar).toBeVisible();
    await expect(toolbar).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(toolbar).toHaveCSS('background-image', 'none');
    await expect(page.locator('.workbench-brand')).toBeHidden();
    await expect(toolbar.locator('.desktop-brand img')).toBeVisible();
    await expect(toolbar.locator('.desktop-brand strong')).toHaveText('MyAgentRoam');
    await expect(toolbar.locator('.desktop-brand span')).toHaveText(
      'Desktop 0.20.0 · Server 0.11.19'
    );
    const bottom = await toolbar.evaluate((el) => el.getBoundingClientRect().bottom);
    expect(bottom).toBeGreaterThanOrEqual(32);
    for (const part of [
      '.workbench-header',
      '.activity-rail',
      '.workspace-tree',
      '.workbench-sidebar-resize'
    ]) {
      expect(
        await page
          .locator(part)
          .first()
          .evaluate((el) => el.getBoundingClientRect().top)
      ).toBeGreaterThanOrEqual(bottom);
    }
    const menu = toolbar.getByRole('button', { name: '更多' });
    const downloads = toolbar.getByRole('button', { name: '下载管理' });
    await menu.click({ timeout: 3000 });
    await expect(page.locator('html')).toHaveAttribute('data-action', 'menu');
    await menu.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-action', 'keyboard-menu');
    await downloads.click();
    await expect(page.locator('html')).toHaveAttribute('data-action', 'downloads');
    const quick = toolbar.getByRole('button', { name: '快速打开' });
    for (const width of [1280, 901, 768]) {
      await page.setViewportSize({ width, height: 800 });
      const offset = await quick.locator('.desktop-quick-label').evaluate((label) => {
        const rect = label.getBoundingClientRect();
        return Math.abs(rect.x + rect.width / 2 - innerWidth / 2);
      });
      expect(offset).toBeLessThan(1);
      const frameTop = await shell.evaluate((el) =>
        parseFloat(getComputedStyle(el, '::before').top)
      );
      const box = await quick.evaluate((el) => el.getBoundingClientRect().toJSON());
      expect(box.top).toBeCloseTo(frameTop - box.bottom);
      expect(bottom).toBe(frameTop);
      expect(
        await toolbar
          .locator('.desktop-brand span')
          .evaluate((el) => el.scrollWidth <= el.clientWidth)
      ).toBe(true);
      const dl = await downloads.evaluate((el) => el.getBoundingClientRect().toJSON());
      const more = await menu.evaluate((el) => el.getBoundingClientRect().toJSON());
      expect(dl.left).toBeGreaterThan(box.right);
      expect(more.left).toBeGreaterThanOrEqual(dl.right);
      expect(width - more.right).toBeGreaterThanOrEqual(138);
      expect(more.top + more.height / 2).toBeCloseTo(frameTop / 2);
      expect(dl.top).toBeCloseTo(more.top);
    }
    const report = (active: number, failed = false, event?: string) =>
      page.evaluate(
        (status) => (window as unknown as { notify: (status: unknown) => void }).notify(status),
        { active: active > 0, failed, event }
      );
    const badge = downloads.locator('.mar-icon-status-badge');
    const origin = await downloads.boundingBox();
    const glyph = downloads.locator('svg');
    const iconColor = await glyph.evaluate((el) => getComputedStyle(el).color);
    const ink = await glyph.locator('path').evaluate((el) => el.getBoundingClientRect().toJSON());
    await report(0, false, 'completed');
    await expect(downloads.locator('.download-complete')).toBeVisible();
    await expect(glyph).toHaveCSS('color', iconColor);
    await report(3, false, 'start');
    await expect(badge).toBeVisible({ timeout: 1500 });
    await expect(badge).toHaveCSS('width', '6px');
    await expect(downloads).toHaveText('');
    await expect(downloads).toHaveAccessibleName('下载管理 · 下载中');
    const dot = (await badge.boundingBox())!;
    expect(dot.x).toBeGreaterThan(origin!.x + origin!.width / 2);
    expect(dot.y).toBeGreaterThan(origin!.y + origin!.height / 2);
    expect(dot.x).toBeLessThan(ink.right);
    expect(dot.y).toBeLessThan(ink.bottom);
    const ring = await badge.evaluate((el) => getComputedStyle(el).boxShadow);
    expect(ring).toMatch(/0px 0px 0px 1px$/);
    const runningColor = await badge.evaluate((el) => getComputedStyle(el).backgroundColor);
    await expect(downloads.locator('.download-start')).not.toHaveCSS('animation-name', 'none');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await report(120, true, 'start');
    await expect(badge).toHaveCount(1);
    await expect(downloads).toHaveText('');
    await expect(badge).not.toHaveCSS('background-color', runningColor);
    await expect(badge).toHaveCSS('box-shadow', ring);
    expect(await badge.boundingBox()).toEqual(dot);
    await expect(downloads.locator('.download-start')).toHaveCSS('animation-name', 'none');
    await expect(downloads.locator('.download-failed')).toBeVisible();
    expect(await downloads.boundingBox()).toEqual(origin);
    await report(0, true);
    await expect(badge).toHaveCount(1);
    await expect(downloads.locator('.download-failed')).toBeVisible();
    await report(0, false, 'completed');
    await expect(downloads.locator('.download-complete')).toBeVisible();
    await expect(downloads.locator('.download-complete')).toHaveCount(0);
    await expect(downloads.locator('.download-start')).toHaveCount(0);
    await expect(badge).toHaveCount(0);
    await quick.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(
      bottom
    );
    await expect(dialog.locator('[data-mar-dialog-panel]')).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(quick).toBeFocused();
    await page.evaluate(async () => {
      document.documentElement.style.setProperty(
        '--mar-bg-page',
        'color-mix(in srgb, #204060 50%, black)'
      );
      const root = document.documentElement.style;
      root.setProperty('--mar-ui-control-primary-bg', '#123ABCFF');
      root.setProperty('--mar-text-primary', '#EEF0FFFF');
      root.setProperty('--mar-ui-primary-button-bg', '#ffab91');
      root.setProperty('--mar-ui-primary-button-fg', '#241008');
      root.setProperty('--mar-ui-primary-button-hover', '#ffcabb');
      root.setProperty('--mar-ui-primary-button-active', '#ed9273');
      root.setProperty('--mar-ui-primary-button-border', 'transparent');
      const src = '/packages/web-core/src/service/theme-preference-service.ts';
      (await import(src)).notifyPaletteChange();
    });
    await expect(page.locator('html')).toHaveAttribute('data-page-color', '#102030');
    expect(await page.evaluate(() => Reflect.get(window, 'publishedPalette'))).toMatchObject({
      accent: '#123abc',
      ui: {
        '--mar-ui-primary-button-bg': '#ffab91',
        '--mar-ui-primary-button-fg': '#241008',
        '--mar-ui-primary-button-hover': '#ffcabb',
        '--mar-ui-primary-button-active': '#ed9273',
        '--mar-ui-primary-button-border': '#00000000'
      }
    });
    await page.setViewportSize({ width: 490, height: 800 });
    await expect(page.locator('html')).toHaveAttribute('data-fused', 'false');
    await expect(toolbar).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => Reflect.has(window, 'notify'))).toBe(false);
    // Sign-in keeps its own palette even when the native toolbar is not fused.
    await page.route('**/api/auth/me', (route) =>
      json(route, { authenticated: false, mustChangePassword: false })
    );
    await page.reload();
    await expect(page.locator('input[type=password]')).toBeVisible();
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await page.addInitScript(() => {
      const host = Reflect.get(window, 'marDesktop');
      Object.assign(host, {
        savedLogin: {
          fill: async () => {
            if (!sessionStorage.getItem('savedUser')) return false;
            for (const [name, value] of [
              ['username', 'demo'],
              ['password', 'fixture-password']
            ] as const) {
              const input = document.querySelector<HTMLInputElement>(`[name=${name}]`)!;
              input.value = value;
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
            return true;
          },
          forget: async () => {
            sessionStorage.removeItem('savedUser');
            return true;
          },
          save: async () => {
            sessionStorage.setItem('savedUser', 'demo');
            return true;
          }
        }
      });
    });
    for (const theme of ['dark', 'daylight']) {
      await page.emulateMedia({ colorScheme: theme === 'dark' ? 'light' : 'dark' });
      await page.evaluate((value) => localStorage.setItem('mar.theme', value), theme);
      await page.reload();
      await expect(page.locator('input[type=password]')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-fused', 'false');
      const pageColor = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--mar-bg-page').trim()
      );
      await expect(page.locator('html')).toHaveAttribute('data-page-color', pageColor, {
        timeout: 2000
      });
    }
    const remember = page.getByRole('checkbox');
    await expect(remember).toBeVisible();
    await expect(remember).not.toBeChecked();
    await page.evaluate(() => sessionStorage.setItem('savedUser', 'demo'));
    await page.reload();
    await expect(remember).toBeChecked();
    await expect(page.locator('[name=username]')).toHaveValue('demo');
    await expect(page.locator('[name=password]')).toHaveValue('fixture-password');
    let submitted: unknown;
    await page.route('**/api/auth/login', (route) => {
      submitted = route.request().postDataJSON();
      return route.fulfill({ status: 401, json: { error: { code: 'INVALID_CREDENTIALS' } } });
    });
    expect(submitted).toBeUndefined();
    await page.locator('button[type=submit]').click();
    await expect
      .poll(() => submitted)
      .toEqual({ username: 'demo', password: 'fixture-password', locale: expect.any(String) });
    await expect(page.locator('[name=password]')).toHaveValue('');
    await page.reload();
    await expect(remember).toBeChecked();
    await page.locator('[name=username]').fill('another');
    await expect(remember).not.toBeChecked();
    await expect(page.locator('[name=password]')).toHaveValue('');
    await page.reload();
    await expect(remember).toBeChecked();
    await remember.uncheck();
    await expect(page.locator('[name=password]')).toHaveValue('');
    await page.reload();
    await expect(remember).not.toBeChecked();
    await expect(page.locator('[name=username]')).toHaveValue('');
  } finally {
    await fixture.close();
  }
});
