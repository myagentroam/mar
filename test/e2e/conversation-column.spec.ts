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

for (const width of [1280, 390]) {
  test(`Timeline fades only edges with hidden messages at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(
      `${fixture.url}conversation-style.html?empty-layout&kind=workspace&state=nonempty&working`
    );
    const scroll = page.locator('.conversation-scroll');
    const content = scroll.locator('.conversation-scroll-content');
    const edges = () =>
      scroll.evaluate((el) =>
        ['::before', '::after'].map((pseudo) => {
          const style = getComputedStyle(el.parentElement!, pseudo);
          return (
            style.content !== 'none' &&
            parseFloat(style.height) > 0 &&
            style.backdropFilter === 'none' &&
            style.backgroundImage.includes('linear-gradient') &&
            style.pointerEvents === 'none'
          );
        })
      );
    await expect.poll(edges).toEqual([false, false]);
    await content.evaluate((el) => (el.style.minHeight = '2000px'));
    const badge = (await page.locator('.composer-working').boundingBox())!;
    const viewport = (await scroll.boundingBox())!;
    expect(viewport.y + viewport.height).toBeGreaterThan(badge.y + badge.height / 2);
    expect(viewport.y + viewport.height).toBeLessThanOrEqual(badge.y + badge.height + 1);
    await expect.poll(edges).toEqual([false, true]);
    const hit = await scroll.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return document.elementFromPoint(box.right - 2, box.bottom - 4) === el;
    });
    expect(hit).toBe(true);
    await page.keyboard.press('Tab');
    await expect(scroll).toBeFocused();
    expect(await edges()).toEqual([false, true]);
    await scroll.evaluate((el) => (el.scrollTop = 400));
    await expect.poll(edges).toEqual([true, true]);
    await expect(page.locator('.conversation-latest')).toBeVisible();
    await scroll.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect.poll(edges).toEqual([true, false]);
    await page.getByRole('textbox').click();
    await expect(page.getByRole('textbox')).toBeFocused();
    await content.evaluate((el) => el.style.removeProperty('min-height'));
    await expect.poll(edges).toEqual([false, false]);
  });
}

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
