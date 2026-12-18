import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/web-core/src/view/composer/ConversationComposer.vue
// @test-covers packages/web-core/src/view/conversation/ConversationScroll.vue
// Exercise classic scrollbars without changing the browser defaults of other visual tests.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/conversation-style.html');
});
test.afterAll(async () => {
  await fixture.close();
});

test('Desktop Composer follows the reading column as the pane narrows', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1920, height: 1080 });
  for (const kind of ['workspace', 'hosted']) {
    await page.goto(
      `${fixture.url}conversation-style.html?empty-layout&kind=${kind}&state=nonempty`
    );
    const pane = page.locator('.fixture-conversation');
    for (const [width, height] of [
      [1500, 2000],
      [640, 2000],
      [640, 100]
    ] as const) {
      await pane.locator('.conversation-scroll-content').evaluate((el, size) => {
        el.style.minHeight = size + 'px';
      }, height);
      await pane.evaluate((el, size) => (el.style.inlineSize = size + 'px'), width);
      await expect(async () => {
        const content = (await pane.locator('.conversation-scroll-content').boundingBox())!;
        const shell = (await pane.locator('.composer-shell').boundingBox())!;
        const expectedWidth = Math.min(900, width * 0.92);
        expect(shell.width).toBeCloseTo(expectedWidth, 0);
        expect(Math.min(900, content.width)).toBeCloseTo(expectedWidth, 0);
        expect(shell.x + shell.width / 2).toBeCloseTo(content.x + content.width / 2, 0);
      }).toPass({ timeout: 3000 });
      expect(errors).toEqual([]);
    }
  }
});
