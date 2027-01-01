import { expect, test } from '@playwright/test';
import { commonMessages } from '../../packages/web-core/src/i18n/messages.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/custom-theme.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

for (const locale of ['en-US', 'zh-CN'] as const) {
  test(`appearance uses MAR File Icons without a selector or stored preference: ${locale}`, async ({
    page
  }, testInfo) => {
    const messages = commonMessages[locale];
    const pageErrors: string[] = [];
    const apiRequests: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/')) apiRequests.push(request.url());
    });
    await page.goto(`${fixture.url}custom-theme.html?locale=${locale}&appearance-only`);
    await page.evaluate(() => localStorage.setItem('mar.icon-theme', 'material'));
    await page.reload();
    const openAppearance = () =>
      page.getByRole('button', { name: messages.settings.appearance, exact: true }).click();
    const select = page.locator('#appearance-icon-theme');
    const preview = page.getByTestId('icon-theme-preview');
    await openAppearance();
    await expect(page.locator('#appearance-theme')).toBeVisible();
    await expect(select).toHaveCount(0);
    await expect(page.getByText(/图标主题|icon theme/i)).toHaveCount(0);
    const marIcon = preview.locator('.mar-file-icon svg');
    await expect(marIcon).toBeVisible();
    // A visible wrapper is not enough: the bundled external symbol must resolve and draw.
    await expect
      .poll(() =>
        marIcon
          .locator('use')
          .first()
          .evaluate((el: SVGUseElement) => el.getBBox().width)
      )
      .toBeGreaterThan(0);
    expect(await page.evaluate(() => localStorage.getItem('mar.icon-theme.v2'))).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('mar.icon-theme'))).toBe('material');
    await preview.screenshot({ path: testInfo.outputPath(`mar-file-icons-${locale}.png`) });

    // A removed theme on the current key is also ignored, without rewriting the stored value.
    await page.evaluate(() => localStorage.setItem('mar.icon-theme.v2', 'seti'));
    await page.reload();
    await openAppearance();
    await expect(select).toHaveCount(0);
    await expect(marIcon).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('mar.icon-theme.v2'))).toBe('seti');
    expect(pageErrors).toEqual([]);
    expect(apiRequests).toEqual([]);
    expect(await page.evaluate(() => localStorage.getItem('mar.icon-theme'))).toBe('material');
  });
}
