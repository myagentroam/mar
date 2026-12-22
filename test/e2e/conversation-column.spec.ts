import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/web-core/src/view/composer/ConversationComposer.vue
// @test-covers packages/web-core/src/view/composer/ComposerQueue.vue
// @test-covers packages/web-core/src/view/conversation/ConversationScroll.vue
// Exercise classic scrollbars without changing the browser defaults of other visual tests.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/conversation-style.html',
    'test/e2e/support/visual-alignment.html'
  ]);
});
test.afterAll(async () => {
  await fixture.close();
});

for (const width of [1280, 390]) {
  test(`Covered timeline actions cannot be clicked through the header at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(
      `${fixture.url}conversation-style.html?empty-layout&kind=workspace&state=nonempty&working`
    );
    const scroll = page.locator('.conversation-scroll');
    const action = scroll.getByRole('button', { name: 'Test action' });
    await scroll.locator('.conversation-scroll-content').evaluate((el) => {
      el.style.minHeight = '2000px';
      const button = document.createElement('button');
      button.textContent = 'Test action';
      button.style.cssText = 'display:block; margin: 100px auto; height: 16px; padding:0';
      button.onclick = () => (button.dataset.clicked = 'yes');
      el.append(button);
    });
    const viewport = (await scroll.boundingBox())!;
    const initial = (await action.boundingBox())!;
    const x = initial.x + initial.width / 2;
    const top = initial.y - viewport.y - 1;
    await scroll.evaluate((el, offset) => (el.scrollTop = offset), top);
    await expect(scroll.locator('..')).toHaveClass(/fade-top/);
    await page.mouse.click(x, viewport.y + 9);
    await expect(action).not.toHaveAttribute('data-clicked', 'yes');
    await expect(action).not.toBeFocused();
    await page.mouse.wheel(0, -100);
    await expect.poll(async () => (await action.boundingBox())!.y).toBeGreaterThan(viewport.y + 48);
    await action.click();
    await expect(action).toHaveAttribute('data-clicked', 'yes');
    await action.evaluate((button) => {
      button.removeAttribute('data-clicked');
      button.style.marginTop = '1100px';
    });
    const bottom = viewport.y + viewport.height - 10;
    await scroll.evaluate((el, y) => {
      const button = el.querySelector('button')!;
      el.scrollTop += button.getBoundingClientRect().top + 8 - y;
    }, bottom);
    expect(Math.abs((await action.boundingBox())!.y + 8 - bottom)).toBeLessThan(1);
    await page.mouse.click(x, bottom);
    await expect(action).not.toHaveAttribute('data-clicked', 'yes');
  });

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
            style.visibility === 'visible' &&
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

test('queue divider matches the rows with and without overflow', async ({ page }) => {
  for (const count of [2, 8]) {
    await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=${count}`);
    const list = page.locator('.composer-work-list');
    await expect(list.locator('.queue-item')).toHaveCount(count);
    const widths = await list.evaluate((el) => {
      const bottom = getComputedStyle(el, '::after');
      const row = getComputedStyle(el.querySelectorAll('.queue-item')[1]!, '::before');
      return { bottom: bottom.width, row: row.width };
    });
    expect(widths.bottom).toBe(widths.row);
  }
});
