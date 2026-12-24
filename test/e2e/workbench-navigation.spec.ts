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
  await field.fill('private draft');
  await page.getByRole('tab', { name: 'Protocol', exact: true }).click();
  await expect(field).toHaveValue('');
  await field.press('Enter');
  await expect(page.locator('.session-row')).toHaveCount(5);
  await field.fill('keyboard');
  await field.press('Enter');
  await expect(page.locator('.session-row')).toHaveCount(1);
  await field.fill('different draft');
  await page.getByRole('tab', { name: 'Documentation', exact: true }).click();
  await expect(field).toHaveValue('keyboard');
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
    const groups = page.locator('.session-group-tabs');
    await expect(sessionList).toHaveCSS('border-top-width', '0px');
    await expect(groups).toHaveCSS('border-top-width', '0px');
    const categories = groups.getByRole('radiogroup');
    await expect(categories).toHaveCSS('box-shadow', 'none');
    const groupBounds = (await categories.boundingBox())!;
    const newSessionBounds = (await page.locator('.new-session-button').boundingBox())!;
    expect(groupBounds.y - (newSessionBounds.y + newSessionBounds.height)).toBeCloseTo(10, 0);
    const childCategory = categories.locator('input[value="CHILD"]');
    await childCategory.click();
    await expect(childCategory).toBeChecked();
    await categories.locator('input[value="MAIN"]').click();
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

for (const [theme, mobile] of [
  ['dark', false],
  ['daylight', true]
] as const) {
  test(`Session group indicator stays one pixel inside the border in ${theme}`, async ({
    browser
  }, testInfo) => {
    const context = await browser.newContext({
      ...(mobile ? devices['Pixel 7'] : { viewport: { width: 1280, height: 800 } }),
      deviceScaleFactor: 2,
      reducedMotion: 'reduce'
    });
    try {
      const page = await context.newPage();
      await page.goto(
        `${fixture.url}workbench-navigation.html?theme=${theme}&locale=zh-CN${mobile ? '&mobile' : ''}`
      );
      const groups = page.locator('.session-group-tabs').getByRole('radiogroup');
      const indicator = groups.locator('.is-selected .mar-segmented-indicator');
      await expect(groups).toHaveCSS('height', mobile ? '32px' : '30px');

      for (const selection of ['MAIN', 'CHILD']) {
        const radio = groups.locator(`input[value="${selection}"]`);
        if (selection === 'CHILD') {
          if (mobile) {
            await radio.tap();
          } else {
            await groups.locator('input[value="MAIN"]').press('ArrowRight');
            await expect(radio).toBeFocused();
            await expect(radio.locator('..')).toHaveCSS('outline-style', 'solid');
          }
        }
        await expect(radio).toBeChecked();
        await expect(indicator).toBeVisible();
        const { insets, cornerInset } = await indicator.evaluate((element, selection) => {
          const group = element.closest('[role="radiogroup"]')!;
          const bounds = group.getBoundingClientRect();
          const fill = element.getBoundingClientRect();
          const border = getComputedStyle(group);
          const fillStyle = getComputedStyle(element);
          const start = selection === 'MAIN';
          const corner = start ? 'borderTopLeftRadius' : 'borderTopRightRadius';
          const edge = parseFloat(start ? border.borderLeftWidth : border.borderRightWidth);
          return {
            insets: [
              fill.top - bounds.top - parseFloat(border.borderTopWidth),
              bounds.bottom - fill.bottom - parseFloat(border.borderBottomWidth),
              (start ? fill.left - bounds.left : bounds.right - fill.right) - edge
            ],
            cornerInset: parseFloat(border[corner]) - edge - parseFloat(fillStyle[corner])
          };
        }, selection);
        for (const inset of insets) expect(inset).toBeCloseTo(1, 1);
        expect(cornerInset).toBeCloseTo(1, 1);

        if (selection === 'MAIN') {
          const sidebar = (await page.locator('.conversation-sidebar').boundingBox())!;
          const track = (await groups.boundingBox())!;
          await page.screenshot({
            clip: { ...sidebar, height: track.y + track.height - sidebar.y + 36 },
            path: testInfo.outputPath(`segmented-${theme}.png`)
          });
        }
      }
    } finally {
      await context.close();
    }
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
        range.selectNodeContents(element);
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
