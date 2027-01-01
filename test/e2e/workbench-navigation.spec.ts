import { devices, expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/workbench-navigation.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

test('An unsubmitted session search belongs to its Node and Workspace', async ({ page }) => {
  await page.goto(`${fixture.url}workbench-navigation.html`);
  const field = page.locator('.session-search input');
  const exit = page.getByRole('button', { name: 'Exit search' });
  await field.fill('private draft');
  await expect(exit).toBeHidden();
  await page.getByRole('tab', { name: 'Protocol', exact: true }).click();
  await expect(field).toHaveValue('');
  await field.press('Enter');
  await expect(page.locator('.session-row')).toHaveCount(5);
  await field.fill('keyboard');
  await field.press('Enter');
  await expect(page.locator('.session-row')).toHaveCount(1);
  await expect(exit).toBeVisible();
  await page.locator('.session-link').click();
  await field.fill('different draft');
  await expect(exit).toBeVisible();
  await page.getByRole('tab', { name: 'Documentation', exact: true }).click();
  await expect(field).toHaveValue('keyboard');
  await field.fill('no matching title');
  await field.press('Enter');
  await expect(page.locator('.session-row')).toHaveCount(0);
  await exit.press('Enter');
  await expect(exit).toBeHidden();
  await expect(field).toHaveValue('');
  await expect(page.locator('.session-row')).toHaveCount(5);
  const selected = page.locator('.session-link.selected');
  await expect(selected).toContainText(/keyboard/i);
  await expect(selected).toBeFocused();
  await field.fill('keyboard');
  await field.press('Enter');
  await exit.click();
  await expect(exit).toBeHidden();
  await expect(selected).not.toBeFocused();
});

test('A primary click activates the target workspace and dismisses its context menu', async ({
  page
}) => {
  await page.setViewportSize({ width: 1600, height: 800 });
  await page.goto(`${fixture.url}workbench-navigation.html`);
  const tabs = page.getByRole('tablist', { name: 'Open workspaces', exact: true });
  const initial = page.getByRole('tab', { name: 'MyAgentRoam', exact: true });
  const protocol = page.getByRole('tab', { name: 'Protocol', exact: true });
  const menu = page.getByRole('menu');
  await expect(initial).toHaveAttribute('aria-selected', 'true');
  // A scroll-to-active would also dismiss the point menu, masking a broken outside click.
  await expect.poll(() => tabs.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await protocol.click({ button: 'right', position: { x: 20, y: 12 } });
  await expect(menu).toBeVisible();
  await expect(protocol).toHaveAttribute('aria-selected', 'false');

  // Click the same tab above the menu surface.
  await protocol.click({ position: { x: 20, y: 12 } });
  await expect(protocol).toHaveAttribute('aria-selected', 'true');
  await expect(menu).toBeHidden();

  await protocol.click({ button: 'right', position: { x: 20, y: 12 } });
  await expect(menu).toBeVisible();
  await initial.click();
  await expect(initial).toHaveAttribute('aria-selected', 'true');
  await expect(menu).toBeHidden();
});

for (const theme of ['dark', 'daylight']) {
  test(`Navigation hierarchy preserves selection, focus and actions in ${theme}`, async ({
    page
  }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${fixture.url}workbench-navigation.html?theme=${theme}`);
    const runnerIcons = [
      page.locator('.session-row [data-runner="mar-agent"]').first(),
      page.locator('.conversation-header [data-runner="mar-agent"]')
    ];
    for (const icon of runnerIcons) {
      await expect(icon).toBeVisible();
      await expect(icon).toHaveCSS('filter', 'none');
    }
    const active = page.locator('[data-tab-id="workbench"]');
    const inactive = page.locator('[data-tab-id="protocol"]');
    const button = inactive.getByRole('tab');
    const close = inactive.locator('.tab-close');
    await expect(active.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await expect(active.locator('.tab-close')).toHaveCSS('opacity', '1');
    await expect(close).toHaveCSS('opacity', '0');
    const initial = await inactive.boundingBox();
    await button.hover();
    await expect(close).toHaveCSS('opacity', '1');
    await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await close.hover();
    await expect(close).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    expect(await inactive.boundingBox()).toEqual(initial);
    await button.click({ button: 'right', position: { x: 20, y: 12 } });
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(menu).not.toHaveAttribute('data-arrow');
    expect(
      Math.abs((await menu.boundingBox())!.x - (await button.boundingBox())!.x - 20)
    ).toBeLessThan(2);
    await page.mouse.move(1100, 700);
    await expect(close).toHaveCSS('opacity', '1');
    await page.mouse.click(1100, 700);
    await button.click();
    const selectedColor = await inactive.evaluate(
      (element) => getComputedStyle(element).backgroundImage
    );
    await active.getByRole('tab').hover();
    expect(await inactive.evaluate((element) => getComputedStyle(element).backgroundImage)).toBe(
      selectedColor
    );
    await active.getByRole('tab').click();
    await page.mouse.move(1100, 700);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    await expect(close).toHaveCSS('opacity', '1');
    await expect(button).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await expect(close).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(close).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Enter');
    await expect(inactive).toHaveCount(0);
    await expect(active.getByRole('tab')).toHaveAttribute('aria-selected', 'true');

    const sessionList = page.locator('.session-list');
    await expect(sessionList).toHaveCSS('border-top-width', '0px');
    await expect(page.locator('.conversation-sidebar').getByRole('radiogroup')).toHaveCount(0);
    const otherSession = page.locator('[data-session-id="session-2"]');
    const link = otherSession.locator('.session-link');
    await link.click({ button: 'right', position: { x: 30, y: 12 } });
    await expect(menu).toBeVisible();
    await expect(menu).not.toHaveAttribute('data-arrow');
    expect(
      Math.abs((await menu.boundingBox())!.x - (await link.boundingBox())!.x - 30)
    ).toBeLessThan(2);
    await expect(otherSession).not.toHaveClass(/selected/);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(link).toBeFocused();
    await otherSession.locator('.session-link').click();
    await expect(otherSession).toHaveClass(/selected/);
    await expect(page.locator('[data-session-id="session-1"] .mar-session-activity')).toBeVisible();
    await expect(page.locator('[data-session-id="session-3"] .session-unread-label')).toBeVisible();
    await expect(page.locator('[data-tab-id="docs"] .workspace-tab-unread')).toBeVisible();
    await expect(inactive.locator('.workspace-tab-unread')).toHaveCount(0);
    const urgent = page.locator('[data-tab-id="docs"] .workspace-tab-unread');
    const request = page.locator('[data-session-id="session-3"] .session-unread-label');
    const plain = page.locator('[data-session-id="session-4"] .session-unread-label');
    await expect(urgent.locator('.mar-unread-text')).toHaveText('Urgent');
    await expect(request.locator('.mar-unread-text')).toHaveText('Attention');
    await expect(plain.locator('.mar-unread-text')).toHaveText('Unread');
    await expect(urgent).toHaveAttribute('data-tone', 'danger');
    await expect(request).toHaveAttribute('data-tone', 'warning');
    for (const badge of [urgent, request])
      await expect(badge).toHaveCSS(
        'font-size',
        await plain.evaluate((element) => getComputedStyle(element).fontSize)
      );
    await expect(page.locator('[data-tab-id="workbench"] .workspace-tab-running')).toBeVisible();
    await page.locator('.session-search input').fill('keyboard');
    await page.locator('.session-search input').press('Enter');
    await expect(page.locator('.session-row')).toHaveCount(1);
    await page.locator('.session-search input').fill('');
    await page.locator('.session-search input').press('Enter');
    await expect(page.locator('.session-row')).toHaveCount(5);
    await page.mouse.move(1100, 700);
    await page.screenshot({ path: testInfo.outputPath(`navigation-${theme}.png`) });
    expect(errors).toEqual([]);
  });
}

test('Custom translucent selection and hover are painted once across the whole tab', async ({
  page
}) => {
  await page.goto(`${fixture.url}workbench-navigation.html`);
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--mar-ui-fill-selection', '#34567880');
    document.documentElement.style.setProperty('--mar-ui-fill-row-hover', '#98765440');
  });
  const inactive = page.locator('[data-tab-id="protocol"]');
  const button = inactive.getByRole('tab');
  await button.hover();
  await expect(inactive).toHaveCSS(
    'background-image',
    'linear-gradient(rgba(152, 118, 84, 0.25), rgba(152, 118, 84, 0.25)), none'
  );
  await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const close = inactive.locator('.tab-close');
  await close.hover();
  await expect(close).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await button.click();
  await expect(inactive).toHaveCSS(
    'background-image',
    'linear-gradient(rgba(52, 86, 120, 0.5), rgba(52, 86, 120, 0.5)), none'
  );
  await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await close.hover();
  await expect(close).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('Touch navigation keeps close controls available and long titles bounded', async ({
  browser
}, testInfo) => {
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}workbench-navigation.html?mobile&locale=zh-CN`);
    const close = page.locator('[data-tab-id="protocol"] .tab-close');
    await expect(close).toHaveCSS('opacity', '1');
    await close.tap();
    await expect(page.locator('[data-tab-id="protocol"]')).toHaveCount(0);
    await expect(page.locator('[data-tab-id="workbench"] .tab-close')).toHaveCSS('opacity', '1');
    const last = page.locator('.session-row').last();
    const bounds = await last.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await expect(last.locator('strong')).toHaveCSS('text-overflow', 'ellipsis');
    const attention = page.locator('[data-session-id="session-3"] .session-unread-label');
    await expect(attention).toBeInViewport({ ratio: 1 });
    await expect(attention.locator('.mar-unread-text')).toHaveText('请留意');
    await page.screenshot({ path: testInfo.outputPath('navigation-mobile.png') });
    const field = page.locator('.session-search input');
    await field.fill('keyboard');
    await field.press('Enter');
    const label = page.getByText('搜索结果', { exact: true });
    const exit = page.getByRole('button', { name: '退出搜索' });
    await expect(exit).toBeVisible();
    await expect(label).toHaveCSS(
      'font-size',
      await exit.evaluate((el) => getComputedStyle(el).fontSize)
    );
    const titleBox = (await label.boundingBox())!;
    const exitBox = (await exit.boundingBox())!;
    expect(
      Math.abs(titleBox.y + titleBox.height / 2 - exitBox.y - exitBox.height / 2)
    ).toBeLessThan(1);
    await exit.tap();
    await expect(field).toHaveValue('');
    await expect(label).toBeHidden();
  } finally {
    await context.close();
  }
});

for (const [width, theme] of [
  [1280, 'dark'],
  [390, 'daylight']
] as const) {
  test(`Wide conversation content stays readable without widening the work surface at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${fixture.url}workbench-navigation.html?wide-content&theme=${theme}`);
    const markdown = page.locator('.agent-markdown');
    await expect(markdown.getByRole('heading', { name: 'Content layout review' })).toBeVisible();
    const code = markdown.locator('pre');
    const table = markdown.locator('table');
    for (const name of [
      'Unchanged',
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    ]) {
      const cell = table.getByRole('cell', { name, exact: true });
      const lines = await cell.evaluate((element) => {
        const range = document.createRange();
        // Measure text lines, not the surrounding inline-block's border box.
        const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
        if (!text || text.textContent !== element.textContent)
          throw new Error('Expected a plain text cell');
        range.selectNodeContents(text);
        return new Set(
          [...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => rect.top)
        ).size;
      });
      expect(lines, `Keep the table value intact: ${name}`).toBe(1);
    }
    for (const content of [code, table]) {
      const bounds = (await content.boundingBox())!;
      const pane = (await page.locator('.reading-pane').boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(pane.x);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(pane.x + pane.width);
    }
    for (const content of [code, table]) {
      expect(await content.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
        true
      );
      await content.evaluate((element) => {
        element.scrollLeft = 200;
      });
      expect(await content.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
      await content.evaluate((element) => {
        element.scrollLeft = 0;
      });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width
    );
    await expect(markdown).toContainText('preserveReadingPosition: true');
    await page.screenshot({ path: testInfo.outputPath(`wide-content-${width}.png`) });
  });
}
