import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/session-*.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

test('collaboration network active indicator stays static with normal motion preferences', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(`${fixture.url}session-header.html?locale=en-US&activity=1`);
  const trigger = page.getByRole('button', { name: 'View collaboration network' });
  const indicator = trigger.locator('.collaboration-active-indicator');
  await expect(indicator).toBeVisible();
  await expect(indicator).toHaveCSS('animation-name', 'none');
  expect(await indicator.evaluate((element) => element.getAnimations().length)).toBe(0);

  await page.goto(`${fixture.url}session-header.html?locale=en-US`);
  await expect(trigger).toBeVisible();
  await expect(indicator).toHaveCount(0);
});

for (const width of [390, 1280]) {
  test(`active indicator slightly overlaps the network icon at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    for (const theme of ['dark', 'daylight']) {
      await page.goto(`${fixture.url}session-header.html?locale=en-US&activity=1&theme=${theme}`);
      const trigger = page.getByRole('button', { name: 'View collaboration network' });
      const indicator = trigger.locator('.collaboration-active-indicator');
      await expect(indicator).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const geometry = await trigger.evaluate((button) => {
        const svg = button.querySelector('svg')!;
        const artwork = svg.getBBox();
        const corner = new DOMPoint(
          artwork.x + artwork.width,
          artwork.y + artwork.height
        ).matrixTransform(svg.getScreenCTM()!);
        const dot = button
          .querySelector('.collaboration-active-indicator')!
          .getBoundingClientRect();
        return {
          artworkRight: corner.x,
          artworkBottom: corner.y,
          dot: {
            left: dot.left,
            right: dot.right,
            top: dot.top,
            bottom: dot.bottom,
            width: dot.width,
            height: dot.height
          }
        };
      });
      expect(geometry.dot.width).toBe(4);
      expect(geometry.dot.height).toBe(4);
      expect(geometry.dot.left).toBeLessThan(geometry.artworkRight);
      expect(geometry.dot.top).toBeLessThan(geometry.artworkBottom);
      expect(geometry.dot.right).toBeGreaterThan(geometry.artworkRight);
      expect(geometry.dot.bottom).toBeGreaterThan(geometry.artworkBottom);
      await page.locator('.conversation-header').screenshot({
        path: testInfo.outputPath(`network-badge-${theme}.png`),
        animations: 'disabled'
      });
      const dot = (await indicator.boundingBox())!;
      await page.mouse.click(dot.x + dot.width / 2, dot.y + dot.height / 2);
      await expect(page.getByTestId('selected')).not.toHaveText('');
    }
  });
}

for (const width of [390, 1280]) {
  test(`the title does not clip glyphs vertically at ${width}px`, async ({ page }, testInfo) => {
    const text = 'UAT会话 Compacting 回显';
    await page.setViewportSize({ width, height: 850 });
    await page.goto(
      `${fixture.url}session-header.html?theme=dark&title=${encodeURIComponent(text)}`
    );
    const button = page.getByRole('button', { name: text });
    const title = button.locator('.conversation-title-text');
    await expect(title).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const rendered = await button.screenshot({
      path: testInfo.outputPath('conversation-title.png')
    });
    // Remove clipping without resizing the button or shifting fractional text baselines.
    await title.evaluate((el) => {
      el.style.paddingBlock = `calc(${getComputedStyle(el).paddingBlockStart} + 4px)`;
      el.style.marginBlock = '-4px';
    });
    const unclipped = await button.screenshot({ path: testInfo.outputPath('unclipped-title.png') });
    expect(rendered.equals(unclipped), 'the clipping box must not cut off glyphs').toBe(true);
  });

  test(`the title stays on one line and leaves room for session tools at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(`${fixture.url}session-header.html?locale=en-US&long-id=1&long-title=1`);
    const header = page.locator('.conversation-header');
    const title = header.locator('.conversation-title-text');
    const trigger = page.getByRole('button', { name: 'View collaboration network' });
    await expect(trigger).toBeVisible();
    await expect(header).not.toContainText('session-'.repeat(40));
    await expect(title).toHaveCSS('white-space', 'nowrap');
    await expect(title).toHaveCSS('text-overflow', 'ellipsis');
    expect(await title.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    const [titleBox, triggerBox, headerBox] = await Promise.all([
      header.locator('.conversation-title-button').boundingBox(),
      trigger.boundingBox(),
      header.boundingBox()
    ]);
    expect(titleBox!.width).toBeLessThan(headerBox!.width * 0.7);
    expect(triggerBox!.x).toBeGreaterThanOrEqual(titleBox!.x + titleBox!.width);
    expect(triggerBox!.x + triggerBox!.width).toBeLessThanOrEqual(headerBox!.x + headerBox!.width);
    await trigger.click();
    await expect(page.getByTestId('selected')).not.toHaveText('');
  });
}
test('the title menu copies the session ID', async ({ page }) => {
  const copies: string[] = [];
  await page.exposeFunction('recordClipboardWrite', (value: string) => {
    copies.push(value);
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (value: string) =>
          (
            window as unknown as { recordClipboardWrite(text: string): Promise<void> }
          ).recordClipboardWrite(value)
      }
    });
  });
  await page.goto(`${fixture.url}session-header.html?locale=en-US`);
  const title = page.locator('.conversation-title-button');
  const titleMenu = page.getByRole('menu').filter({ visible: true });
  await title.getByText(/Review BMP compatibility/).click();
  await expect(title).toHaveAttribute('aria-expanded', 'true');
  await expect(titleMenu.getByRole('menuitem')).toHaveText(['Copy session ID']);
  await titleMenu.getByRole('menuitem', { name: 'Copy session ID' }).click();
  await expect.poll(() => copies.slice()).toEqual(['child']);
  await expect(title).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('selected')).toHaveText('');
  await title.press('Enter');
  await expect(titleMenu.getByRole('menuitem', { name: 'Copy session ID' })).toBeVisible();
  await titleMenu.getByRole('menuitem', { name: 'Copy session ID' }).press('Enter');
  await expect.poll(() => copies.slice()).toEqual(['child', 'child']);
  await expect(title).toHaveAttribute('aria-expanded', 'false');
});
test('standard MessageBox respects reduced motion on desktop and mobile', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(`${fixture.url}session-header.html?locale=en-US&confirmation=1`);
    const durations = await page.getByTestId('show-confirmation').evaluate(async (button) => {
      if (!(button instanceof HTMLElement))
        throw new Error('Confirmation trigger is not an HTML element');
      button.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      return [getComputedStyle(dialog), getComputedStyle(dialog, '::backdrop')].map((style) => {
        return Math.max(
          Number.parseFloat(style.animationDuration),
          Number.parseFloat(style.transitionDuration)
        );
      });
    });
    expect(durations, `${width}px`).toEqual([0, 0]);
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
});
for (const width of [390, 1280]) {
  for (const theme of ['dark', 'daylight']) {
    test(`collaboration network controls at ${width}px in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 850 });
      const locale = theme === 'dark' ? 'en-US' : 'zh-CN';
      await page.goto(
        `${fixture.url}session-header.html?theme=${theme}&locale=${locale}&activity=1`
      );
      const trigger = page.getByRole('button', {
        name: locale === 'en-US' ? 'View collaboration network' : '查看协作网络'
      });
      const networkIcon = trigger.locator('[data-mar-icon="collaboration-network"]');
      const header = page.locator('.conversation-header');
      const title = header.locator('.conversation-title-button');
      await expect(header.locator('.conversation-collaboration-button')).toBeVisible();
      await expect(header).toHaveCSS('border-bottom-width', '0px');
      await expect(title.locator('[data-mar-icon="chevron-down"]')).toBeVisible();
      const [titleBox, triggerBox] = await Promise.all([
        title.boundingBox(),
        trigger.boundingBox()
      ]);
      const buttonSize =
        width < 768
          ? 36
          : await page.evaluate(
              () => 2 * parseFloat(getComputedStyle(document.documentElement).fontSize)
            );
      expect(triggerBox!.width).toBeCloseTo(buttonSize, 1);
      expect(triggerBox!.height).toBeCloseTo(buttonSize, 1);
      expect(triggerBox!.x).toBeGreaterThanOrEqual(titleBox!.x + titleBox!.width);
      if (width >= 768) {
        const rightEdge = await header.evaluate(
          (element) =>
            element.getBoundingClientRect().right -
            parseFloat(getComputedStyle(element).paddingRight)
        );
        expect(Math.abs(rightEdge - (triggerBox!.x + triggerBox!.width))).toBeLessThan(1);
      }
      expect(
        Math.abs(triggerBox!.y + triggerBox!.height / 2 - (titleBox!.y + titleBox!.height / 2))
      ).toBeLessThan(1);
      await expect(networkIcon).toBeVisible();
      await expect(networkIcon).toHaveCSS('width', '18px');
      await expect(networkIcon).toHaveCSS('height', '18px');
      await expect(trigger.locator('svg')).toHaveCount(1);
      await expect(networkIcon).toHaveAttribute('aria-hidden', 'true');
      await expect(networkIcon).toHaveCSS('animation-name', 'none');
      await expect(networkIcon).toHaveCSS(
        'stroke',
        await trigger.evaluate((el) => getComputedStyle(el).color)
      );
      await page
        .locator('.conversation-header')
        .screenshot({ path: testInfo.outputPath(`session-header-${width}-${theme}.png`) });
      await trigger.screenshot({
        path: testInfo.outputPath(`network-trigger-${width}-${theme}.png`)
      });
      await expect(trigger).toHaveCSS('border-top-width', '0px');
      const triggerHoverBackground = await trigger.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'var(--mar-action-hover-overlay)';
        element.append(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      });
      await trigger.hover();
      await expect(trigger).toHaveCSS('background-color', triggerHoverBackground);
      await page.keyboard.press('Tab');
      await trigger.focus();
      await expect(trigger).toHaveCSS('outline-width', '2px');
      await trigger.press('Enter');
      await expect(page.getByTestId('selected')).toHaveText('child');
    });
  }
}
