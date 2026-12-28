import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/web-core/src/view/workbench/WorkbenchNavigation.vue
// @test-covers packages/web-core/src/view/workbench/WebPerformanceIndicator.vue

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/workbench-mobile-drawer.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

for (const theme of ['daylight', 'dark']) {
  test(`Mobile brand menu keeps version, diagnostics and documentation in order in ${theme}`, async ({
    browser
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true
    });
    try {
      await context.route('**/docs/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<title>Help</title>' })
      );
      const page = await context.newPage();
      const url = `${fixture.url}workbench-mobile-drawer.html?locale=zh-CN&theme=${theme}&tree-reveal=&view=nodes`;
      await page.goto(url);
      const brand = page.getByRole('button', { name: 'MyAgentRoam 菜单' });
      const menu = page.getByRole('menu', { name: 'MyAgentRoam 菜单' });
      await expect(page.locator('.documentation-link')).toHaveCount(0);
      await expect(brand.locator('img')).toBeVisible();
      await expect(brand.locator('img')).toHaveCSS('width', '24px');
      await expect(brand.locator('img')).toHaveCSS('height', '24px');
      await expect(brand).toHaveText('工作');
      await expect(brand.locator('[data-mar-icon=chevron-down]')).toBeVisible();
      await expect(brand).toHaveAttribute('aria-expanded', 'false');
      await brand.tap();
      await expect(brand).toHaveAttribute('aria-expanded', 'true');
      await expect(menu.getByRole('menuitem')).toHaveText(['版本 v0.10.1', '性能诊断', '帮助']);
      await expect(menu.getByRole('menuitemradio')).toHaveText(['工作', '自动化', '管理', '设置']);
      const current = menu.getByRole('menuitemradio', { checked: true });
      await expect(current).toHaveText('工作');
      await expect(menu.locator('[data-mar-icon=check]:visible')).toHaveCount(0);
      await expect(current).toHaveCSS('font-weight', '600');
      await expect(brand).toHaveCSS('font-size', '15px');
      const items = menu.getByRole('menuitem').or(menu.getByRole('menuitemradio'));
      for (const column of ['svg.mar-icon:visible', '.mar-ui-dropdown-item__label']) {
        const starts = await items
          .locator(column)
          .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().left));
        expect(starts).toHaveLength(7);
        expect(new Set(starts).size).toBe(1);
      }
      for (const item of await items.all()) {
        await expect(item).toHaveCSS('font-size', '13px');
      }
      const version = menu.getByRole('menuitem', { name: '版本 v0.10.1，刷新当前页面' });
      const icons = menu.getByRole('menuitem').locator('svg.mar-icon');
      for (const [index, icon] of ['tag', 'info', 'help'].entries()) {
        await expect(icons.nth(index)).toBeVisible();
        await expect(icons.nth(index)).toHaveAttribute('data-mar-icon', icon);
        await expect(icons.nth(index)).toHaveAttribute('aria-hidden', 'true');
      }
      await expect(icons).toHaveCount(3);
      await expect(version).not.toHaveAttribute('title');
      const divider = await version.evaluate((item) => {
        const style = getComputedStyle(item, '::before');
        return [style.height, style.insetInlineStart, style.insetInlineEnd];
      });
      expect(divider).toEqual(['1px', '10px', '10px']);
      await expect(menu).toHaveCSS('border-radius', '16px');
      await expect(menu).toHaveCSS('padding', '0px');
      await expect(menu).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath(`mobile-brand-${theme}.png`),
        animations: 'disabled',
        clip: { x: 0, y: 0, width: 390, height: 400 }
      });

      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(brand).toBeFocused();
      await page.keyboard.press('ArrowDown');
      for (const name of ['工作', '自动化', '管理', '设置']) {
        await expect(menu.getByRole('menuitemradio', { name })).toBeFocused();
        await page.keyboard.press('ArrowDown');
      }
      await expect(version).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(menu.getByRole('menuitem', { name: '性能诊断' })).toBeFocused();
      await page.keyboard.press('Enter');
      const details = page.getByRole('dialog', { name: '性能诊断' });
      await expect(menu).toBeHidden();
      await expect(details).toBeVisible();
      await expect(details.locator('dl')).toBeVisible();
      await expect(details.getByRole('button', { name: /复制/u })).toBeVisible();
      await page.goBack();
      await expect(details).toHaveCount(0);
      await expect(brand).toBeFocused();

      await brand.tap();
      const helpTab = context.waitForEvent('page');
      await menu.getByRole('menuitem', { name: '帮助' }).tap();
      const help = await helpTab;
      await expect(help).toHaveURL(/\/docs\/getting-started\/overview$/u);
      expect(await help.evaluate(() => window.opener)).toBeNull();
      await help.close();
      await expect(menu).toBeHidden();
      await expect(page).toHaveURL(url);

      await brand.tap();
      await Promise.all([page.waitForEvent('load'), version.tap()]);
      await expect(page).toHaveURL(url);
      expect(
        await page.evaluate(() =>
          performance
            .getEntriesByType('navigation')
            .map((entry) => (entry as PerformanceNavigationTiming).type)
        )
      ).toEqual(['reload']);
      await expect(menu).toBeHidden();
    } finally {
      await context.close();
    }
  });
}

test('Mobile brand menu dismisses over the resource drawer and omits unavailable docs', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 690 });
  await page.goto(
    `${fixture.url}workbench-mobile-drawer.html?locale=en-US&tree-reveal&without-docs`
  );
  const brand = page.getByRole('button', { name: 'MyAgentRoam menu' });
  const menu = page.getByRole('menu', { name: 'MyAgentRoam menu' });
  const work = page.getByRole('menuitemradio', { name: 'Work', exact: true });
  const drawer = page.locator('.workspace-tree.mobile-open');
  await expect(brand).toHaveText('Work');
  await page.screenshot({
    path: test.info().outputPath('brand-narrow.png'),
    animations: 'disabled',
    clip: { x: 0, y: 0, width: 320, height: 96 }
  });
  await brand.click();
  await work.click();
  await expect(drawer).toBeVisible();
  const historyLength = await page.evaluate(() => history.length);
  const hitArea = (await brand.boundingBox())!;
  const workArea = (await page.locator('.activity-rail button').first().boundingBox())!;
  expect(hitArea.width).toBeGreaterThan(36);
  expect(hitArea.height).toBe(workArea.height);
  expect(hitArea.y).toBeCloseTo(workArea.y, 0);
  await expect(brand).toHaveCSS('border-radius', '8px');
  await expect(brand).toHaveCSS('border-top-width', '0px');
  const resting = await brand.evaluate((button) => getComputedStyle(button).backgroundColor);
  expect(resting).toBe('rgba(0, 0, 0, 0)');
  await brand.hover();
  const highlight = await brand.evaluate((button) => getComputedStyle(button).backgroundColor);
  expect(highlight).not.toBe('rgba(0, 0, 0, 0)');
  expect(highlight).not.toBe(resting);
  expect(await brand.boundingBox()).toEqual(hitArea);
  await brand.click({ position: { x: 5, y: 5 } });
  await page.mouse.move(0, 0);
  await expect(menu.getByRole('menuitem')).toHaveText([
    'version v0.10.1',
    'Performance diagnostics'
  ]);
  await expect(
    menu.getByRole('menuitem', { name: 'version v0.10.1, reload current page' })
  ).toBeVisible();
  await expect(brand).toHaveCSS('background-color', highlight);
  await expect(menu).toBeInViewport();
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(brand).toBeFocused();
  await expect(drawer).toBeVisible();

  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US`);
  await brand.click();
  await expect(menu.getByRole('menuitem')).toHaveText([
    'version v0.10.1',
    'Performance diagnostics',
    'Help'
  ]);
});

test('Desktop sidebar separator reports its responsive width before focus', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&view=settings`);
  const handle = page.getByRole('separator', { name: 'Resize sidebar' });
  const sidebar = page.locator('#workbench-secondary-sidebar');
  await expect(sidebar).toHaveCSS('width', '235px');
  await expect(handle).toHaveAttribute('aria-valuenow', '235');
  await expect(handle).not.toBeFocused();

  await page.setViewportSize({ width: 800, height: 800 });
  await expect(sidebar).toHaveCSS('width', '211px');
  await expect(handle).toHaveAttribute('aria-valuenow', '211');
  await expect(handle).not.toBeFocused();
});

test('Desktop activity panels cover resize handles without disabling uncovered dragging', async ({
  page
}) => {
  await page.setViewportSize({ width: 800, height: 800 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
  await page.locator('html').evaluate((element) => {
    element.style.setProperty('--mar-workbench-sidebar-width', '400px');
    element.style.setProperty('--mar-workbench-sidebar-total-width', '448px');
  });
  const handle = page.getByRole('separator', { name: 'Resize sidebar' });
  await expect(handle).toBeVisible();
  await page.getByRole('button', { name: 'Sessions & notifications', exact: true }).click();
  const panel = page.locator('.workbench-activity-panel');
  await expect(panel).toBeVisible();
  await expect(panel).toHaveCSS('transform', 'none');
  const handleBounds = (await handle.boundingBox())!;
  const panelBounds = (await panel.boundingBox())!;
  // Hit the overlapping area rather than the shared edge of the two surfaces.
  const x =
    (Math.max(handleBounds.x, panelBounds.x) +
      Math.min(handleBounds.x + handleBounds.width, panelBounds.x + panelBounds.width)) /
    2;
  expect(x).toBeGreaterThan(handleBounds.x);
  expect(x).toBeLessThan(handleBounds.x + handleBounds.width);
  const y = panelBounds.y + 20;
  expect(x).toBeGreaterThan(panelBounds.x);
  expect(x).toBeLessThan(panelBounds.x + panelBounds.width);
  await page.mouse.move(x, y);
  expect(
    await panel.evaluate(
      (element, point) => element.contains(document.elementFromPoint(point.x, point.y)),
      { x, y }
    )
  ).toBe(true);
  await expect
    .poll(() => handle.evaluate((element) => getComputedStyle(element, '::before').backgroundColor))
    .toBe('rgba(0, 0, 0, 0)');
  await page.mouse.down();
  await expect(handle).not.toHaveClass(/dragging/);
  await page.mouse.up();
  await expect(panel).toBeVisible();

  // The panel may reach the viewport bottom; use the exposed handle above it.
  const uncoveredY = handleBounds.y + (panelBounds.y - handleBounds.y) / 2;
  expect(uncoveredY).toBeGreaterThan(handleBounds.y);
  expect(uncoveredY).toBeLessThan(panelBounds.y);
  expect(uncoveredY).toBeLessThan(handleBounds.y + handleBounds.height);
  await page.mouse.move(x, uncoveredY);
  await page.mouse.down();
  await expect(handle).toHaveClass(/dragging/);
  await page.mouse.move(x + 10, uncoveredY);
  await page.mouse.up();
  await expect(handle).not.toHaveClass(/dragging/);
  await expect(panel).toHaveCount(0);
});

test('Touch highlights stay transparent on menus, scrims and preview overlays', async ({
  browser
}) => {
  const context = await browser.newContext({
    isMobile: true,
    hasTouch: true,
    viewport: { width: 390, height: 844 }
  });
  try {
    const page = await context.newPage();
    // This WebKit-specific property is absent in browsers that do not implement it.
    const supportsTapHighlight = await page.evaluate(() =>
      CSS.supports('-webkit-tap-highlight-color', 'transparent')
    );
    for (const theme of ['daylight', 'dark']) {
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}`);
      const activity = page.getByRole('button', {
        name: 'Sessions & notifications',
        exact: true
      });
      if (supportsTapHighlight)
        for (const control of [
          page.locator('html'),
          activity,
          page.getByRole('button', { name: 'MyAgentRoam menu', exact: true })
        ])
          await expect(control).toHaveCSS('-webkit-tap-highlight-color', 'rgba(0, 0, 0, 0)');
      await activity.tap();
      const menu = page.locator('.workspace-tree.mobile-open');
      await expect(menu).toBeVisible();
      const scrim = page.locator('.sidebar-scrim');
      if (supportsTapHighlight)
        await expect(scrim).toHaveCSS('-webkit-tap-highlight-color', 'rgba(0, 0, 0, 0)');
      await scrim.tap({ position: { x: 380, y: 10 } });
      await expect(menu).toHaveCount(0);
      await expect(page.getByLabel('Opened target')).toHaveText('');

      await activity.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(activity).toBeFocused();
      await expect(activity).toHaveCSS('outline-style', 'solid');
      await expect(activity).toHaveCSS('outline-width', '2px');

      await page.getByRole('button', { name: 'Open image preview', exact: true }).tap();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      if (supportsTapHighlight)
        await expect(dialog).toHaveCSS('-webkit-tap-highlight-color', 'rgba(0, 0, 0, 0)');
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
  } finally {
    await context.close();
  }
});

for (const theme of ['daylight', 'midnight']) {
  test(`Read-all and expanded navigation stay neutral in ${theme}`, async ({ page }, testInfo) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}`);
      const colors = await page.locator('html').evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        const color = (token: string) => {
          probe.style.color = `var(${token})`;
          return getComputedStyle(probe).color;
        };
        const result = {
          normal: color('--mar-text-secondary'),
          hover: color('--mar-text-primary'),
          focus: color('--mar-control-focus')
        };
        probe.style.fontSize = 'var(--mar-font-size-meta)';
        const meta = getComputedStyle(probe).fontSize;
        probe.remove();
        return { ...result, meta };
      });
      const activity = page.getByRole('button', {
        name: 'Sessions & notifications',
        exact: true
      });
      await activity.click();
      const panel = page.locator('.workbench-activity-panel');
      await expect(panel).toBeVisible();
      await expect(panel.getByRole('tab', { name: 'Notifications', exact: true })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await expect(activity).toHaveAttribute('aria-expanded', 'true');
      await expect(activity).toHaveCSS('color', colors.hover);
      const markAll = page.getByRole('button', { name: 'Mark all as read', exact: true });
      await page.mouse.move(0, 0);
      await expect(markAll).toHaveCSS('color', colors.normal);
      await expect(markAll).toHaveCSS('font-size', colors.meta);
      await markAll.hover();
      await expect(markAll).toHaveCSS('color', colors.hover);
      await expect(markAll).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await markAll.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(markAll).toHaveCSS('outline-color', colors.focus);
      await expect(markAll).toHaveCSS('outline-style', 'solid');
      await page.screenshot({ path: testInfo.outputPath(`read-all-${width}.png`) });
      await markAll.click();
      const notificationList = page.locator(
        '.workbench-activity-panel .workbench-notification-content .workbench-notification-list'
      );
      await expect(notificationList.locator('.mar-ui-tag')).toHaveCount(0);
      await expect(notificationList.locator('> li')).toHaveCount(30);
    }
  });

  test(`Desktop Help and notifications retain themed toolbar feedback in ${theme}`, async ({
    browser
  }, testInfo) => {
    const width = 1280;
    const context = await browser.newContext({
      viewport: { width, height: 844 }
    });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}`);
      await page.getByRole('link', { name: 'Back to MyAgentRoam home' }).hover();
      await expect(page.getByRole('tooltip')).toHaveText('MyAgentRoam v0.10.1');
      const help = page.getByRole('link', { name: 'Help', exact: true });
      const activity = page.getByRole('button', {
        name: 'Sessions & notifications',
        exact: true
      });
      await expect(help).toHaveAttribute('href', /getting-started\/overview/);
      await expect(help).toHaveAttribute('target', '_blank');
      await expect(help).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(help).toHaveText('');
      await expect(help.locator('svg')).toBeVisible();
      const iconBounds = (await help.locator('svg').boundingBox())!;
      expect(iconBounds.width).toBe(16);
      expect(iconBounds.height).toBe(16);
      await expect(help).toHaveCSS('width', '30px');
      await expect(help).toHaveCSS('height', '30px');
      await expect(help).toHaveCSS('border-radius', '8px');
      const bounds = (await help.boundingBox())!;
      expect(bounds.width).toBe(bounds.height);
      expect(iconBounds.x + iconBounds.width / 2).toBe(bounds.x + bounds.width / 2);
      expect(iconBounds.y + iconBounds.height / 2).toBe(bounds.y + bounds.height / 2);
      expect(width - bounds.x - bounds.width).toBe(16);
      await help.screenshot({ path: testInfo.outputPath(`help-density-${width}.png`) });
      for (const custom of [false, true]) {
        if (custom)
          await page.locator('html').evaluate((element) => {
            element.style.setProperty('--mar-ui-text-primary', '#d6dfc9');
            element.style.setProperty('--mar-ui-text-secondary', '#8295a4');
            element.style.setProperty('--mar-conversation-activity-fg', '#9672d1');
            element.style.setProperty('--mar-ui-control-focus', '#af79d0');
            element.style.setProperty('--mar-ui-fill-row-hover', '#25334280');
            element.style.setProperty('--mar-ui-action-hover-overlay', '#38445c80');
          });
        const colors = await help.evaluate((element) => {
          const probe = document.createElement('span');
          element.append(probe);
          const color = (token: string) => {
            probe.style.color = `var(${token})`;
            return getComputedStyle(probe).color;
          };
          const result = {
            normal: color('--mar-text-secondary'),
            hover: color('--mar-text-primary'),
            actionBackground: color('--mar-action-hover-overlay'),
            rowBackground: color('--mar-fill-row-hover'),
            focus: color('--mar-control-focus')
          };
          probe.remove();
          return result;
        });
        for (const [control, hoverBackground] of [
          [help, colors.actionBackground],
          [activity, colors.rowBackground]
        ] as const) {
          await page.mouse.move(0, 0);
          await expect(control).toHaveCSS('color', colors.normal);
          await control.hover();
          await expect(control).toHaveCSS('color', colors.hover);
          await expect(control).toHaveCSS('background-color', hoverBackground);
          if (control === help) {
            await expect(help).toHaveCSS('border-radius', '8px');
            await expect(help.boundingBox()).resolves.toEqual(bounds);
          }
          await control.focus();
          await page.keyboard.press('Tab');
          await page.keyboard.press('Shift+Tab');
          await expect(control).toBeFocused();
          await expect(control).toHaveCSS('color', colors.hover);
          await expect(control).toHaveCSS('outline-color', colors.focus);
          await expect(control).toHaveCSS('outline-width', '2px');
        }
        if (!custom)
          await page.screenshot({ path: testInfo.outputPath(`help-${theme}-${width}.png`) });
      }
    } finally {
      await context.close();
    }
  });
}

for (const scenario of [
  { width: 1280, height: 900, locale: 'en-US', theme: 'daylight' },
  { width: 1440, height: 900, locale: 'zh-CN', theme: 'midnight' },
  { width: 1280, height: 320, locale: 'en-US', theme: 'daylight' },
  { width: 1280, height: 160, locale: 'en-US', theme: 'midnight' }
] as const) {
  test(`Desktop notifications show more entries without clipping at ${scenario.width}x${scenario.height} (${scenario.locale})`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize(scenario);
    await page.goto(
      `${fixture.url}workbench-mobile-drawer.html?locale=${scenario.locale}&theme=${scenario.theme}`
    );
    await page
      .getByRole('button', {
        name: scenario.locale === 'zh-CN' ? '会话与通知' : 'Sessions & notifications',
        exact: true
      })
      .click();
    const panel = page.locator('.workbench-activity-panel');
    const content = panel.locator('.workbench-notification-content');
    const section = content.locator('.workbench-notification-section');
    const entries = section.locator('.workbench-notification-list > li');
    const toolbar = content.locator(':scope > header');
    await expect(entries).toHaveCount(30);
    await expect(page.locator('.workbench-activity-popover')).toHaveCSS('translate', '0px');
    const bounds = (await panel.boundingBox())!;
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(scenario.height - 4);
    await expect(section).toHaveCSS('overflow-y', 'auto');
    await expect(toolbar).toBeVisible();
    const toolbarBounds = (await toolbar.boundingBox())!;
    if (scenario.height === 900) {
      const visibleEntries = await section.evaluate((element) => {
        const viewport = element.getBoundingClientRect();
        return [...element.querySelectorAll('.workbench-notification-list > li')].filter(
          (entry) => {
            const bounds = entry.getBoundingClientRect();
            return bounds.top >= viewport.top - 1 && bounds.bottom <= viewport.bottom + 1;
          }
        ).length;
      });
      expect(visibleEntries).toBeGreaterThanOrEqual(5);
      await panel.screenshot({ path: testInfo.outputPath('notification-height.png') });
    }
    await section.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const last = (await entries.last().boundingBox())!;
    const viewport = (await section.boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual(viewport.y + viewport.height + 1);
    const toolbarAfterScroll = (await toolbar.boundingBox())!;
    expect(toolbarAfterScroll.y).toBeCloseTo(toolbarBounds.y, 1);
    expect(toolbarAfterScroll.y).toBeGreaterThanOrEqual(bounds.y);
    expect(toolbarAfterScroll.y + toolbarAfterScroll.height).toBeLessThanOrEqual(
      bounds.y + bounds.height
    );
  });
}

for (const theme of ['daylight', 'midnight']) {
  test(`Notification delete controls share themed hover and keyboard feedback in ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}`);
      await page.getByRole('button', { name: 'Sessions & notifications', exact: true }).click();
      const notificationContent = page.locator(
        '.workbench-activity-panel .workbench-notification-content'
      );
      const remove = notificationContent.locator('.workbench-notification-delete').first();
      await expect(remove).toBeVisible();
      if (width > 767) {
        await expect(page.locator('.workbench-activity-popover')).toHaveCSS('translate', '0px');
      }
      await remove.evaluate(async (element) => {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
        const panel = element.closest('.workbench-activity-panel')!;
        await Promise.all(
          [
            ...(panel.closest('.workspace-tree')?.getAnimations() ?? []),
            ...panel.getAnimations()
          ].map((animation) => animation.finished)
        );
      });
      const tokens = await remove.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.cssText =
          'position:absolute;color:var(--mar-text-primary);border-color:var(--mar-control-focus)';
        element.append(probe);
        const style = getComputedStyle(probe);
        const colors = {
          foreground: style.color,
          focus: style.borderTopColor
        };
        probe.remove();
        return colors;
      });
      const normal = await remove.evaluate((element) => ({
        color: getComputedStyle(element).color,
        transform: getComputedStyle(element).transform,
        iconTransform: getComputedStyle(element.querySelector('svg')!).transform
      }));
      const bounds = await remove.boundingBox();
      await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      expect(normal.color).not.toBe(tokens.foreground);
      await remove.hover();
      await expect(remove).toHaveCSS('color', tokens.foreground);
      // Row-owned hover surface keeps the inline delete transparent; only the icon brightens.
      await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(remove).toHaveCSS('transform', normal.transform);
      await expect(remove.locator('svg')).toHaveCSS('transform', normal.iconTransform);
      expect(await remove.boundingBox()).toEqual(bounds);
      await page.screenshot({
        path: testInfo.outputPath(`notification-delete-${theme}-${width}.png`)
      });

      await page.mouse.move(0, 0);
      await page.keyboard.press('Tab');
      await remove.focus();
      await expect(remove).toHaveCSS('outline-style', 'solid');
      await expect(remove).toHaveCSS('outline-width', '2px');
      await expect(remove).toHaveCSS('outline-color', tokens.focus);
      await expect(remove).toHaveCSS('outline-offset', '2px');
      await expect(remove).toHaveCSS('color', tokens.foreground);
      await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

      await remove.evaluate((element: HTMLButtonElement) => {
        element.disabled = true;
        element.blur();
      });
      await remove.hover();
      await expect(remove).toHaveCSS('color', normal.color);
      await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(remove).toHaveCSS('opacity', '0.55');
      await expect(remove).toHaveCSS('cursor', 'not-allowed');
    }
  });
}

for (const scenario of [
  { width: 320, height: 700, locale: 'en-US', theme: 'daylight' },
  { width: 390, height: 844, locale: 'zh-CN', theme: 'midnight' },
  { width: 430, height: 430, locale: 'en-US', theme: 'midnight' }
] as const) {
  test(`Existing mobile menus share panels, browser Back and repeated-click dismissal at ${scenario.width}px (${scenario.locale})`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize(scenario);
    await page.goto(
      `${fixture.url}workbench-mobile-drawer.html?locale=${scenario.locale}&theme=${scenario.theme}`
    );
    const activity = page.getByRole('button', {
      name: scenario.locale === 'zh-CN' ? '会话与通知' : 'Sessions & notifications',
      exact: true
    });
    const drawer = page.locator('.workspace-tree.mobile-open');
    const panel = drawer.locator('.workbench-activity-panel');
    const route = page.url();
    await activity.click();
    await expect(drawer).toBeVisible();
    await expect(panel).toBeVisible();
    const tabs = panel.getByRole('tab');
    await expect(tabs).toHaveCount(2);
    const notificationLabel = scenario.locale === 'zh-CN' ? '通知' : 'Notifications';
    await expect(tabs.first()).toHaveAccessibleName(notificationLabel);
    const recentTab = panel.getByRole('tab', {
      name: scenario.locale === 'zh-CN' ? '最近运行' : 'Recent Runs',
      exact: true
    });
    const notificationTab = panel.getByRole('tab', { name: notificationLabel, exact: true });
    const notificationContent = panel.locator('.workbench-notification-content');
    const notificationSection = notificationContent.locator('.workbench-notification-section');
    await expect(notificationTab).toHaveAttribute('aria-selected', 'true');
    await expect(notificationContent.locator('.workbench-notification-list > li')).toHaveCount(30);
    await expect(activity.locator('.activity-entry-count')).toHaveText('30');
    await expect(activity.locator('.activity-entry-running')).toBeVisible();
    const firstTabHistoryLength = await page.evaluate(() => history.length);
    await recentTab.click();
    await expect(recentTab).toHaveAttribute('aria-selected', 'true');
    await expect(panel.locator('.recent-sessions-list > li')).toHaveCount(30);
    expect(await page.evaluate(() => history.length)).toBe(firstTabHistoryLength);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect
      .poll(() => drawer.evaluate((element) => element.getBoundingClientRect().x))
      .toBeCloseTo(0, 0);
    const bounds = (await drawer.boundingBox())!;
    const railBounds = (await page.locator('.workbench-navigation-bar').boundingBox())!;
    expect(bounds.width).toBeCloseTo(Math.min(300, scenario.width - 48), 3);
    expect(bounds.y).toBeCloseTo(railBounds.y + railBounds.height, 1);
    expect(bounds.y + bounds.height).toBeCloseTo(scenario.height, 1);
    await page.screenshot({ path: testInfo.outputPath('recent-menu.png') });
    await activity.click();
    await expect(drawer).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => history.state?.__marTemporaryLayer))
      .toBeUndefined();

    await activity.click();
    await expect(drawer).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => Boolean(history.state?.__marTemporaryLayer)))
      .toBe(true);
    const length = await page.evaluate(() => history.length);
    await notificationTab.click();
    await expect(notificationTab).toHaveAttribute('aria-selected', 'true');
    await expect(notificationContent.locator('.workbench-notification-list > li')).toHaveCount(30);
    const markAllRead = panel.getByRole('button', {
      name: scenario.locale === 'zh-CN' ? '全部标记已读' : 'Mark all as read',
      exact: true
    });
    await expect(markAllRead).toBeVisible();
    await markAllRead.click();
    await expect(markAllRead).toHaveCount(0);
    await expect(activity.locator('.activity-entry-count')).toHaveCount(0);
    await expect(notificationTab).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => history.length)).toBe(length);
    await notificationSection.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect(await notificationSection.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    expect(await drawer.evaluate((element) => element.scrollTop)).toBe(0);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await page.screenshot({ path: testInfo.outputPath('notification-menu.png') });

    await activity.click();
    await expect(drawer).toHaveCount(0);
    await activity.click();
    await expect(drawer).toBeVisible();
    await expect(recentTab).toHaveAttribute('aria-selected', 'true');
    const reopenedLength = await page.evaluate(() => history.length);
    await notificationTab.click();
    expect(await page.evaluate(() => history.length)).toBe(reopenedLength);
    await page.goBack();
    await expect(drawer).toHaveCount(0);
    await expect(page).toHaveURL(route);
    await expect(activity).toHaveAttribute('aria-expanded', 'false');

    for (const view of ['nodes', 'management', 'settings']) {
      const toggle = async () => {
        await page.locator('.brand-menu-trigger').click();
        const icon =
          view === 'nodes' ? 'workspace' : view === 'management' ? 'administration' : 'settings';
        await page
          .getByRole('menuitemradio')
          .filter({ has: page.locator(`[data-mar-icon="${icon}"]`) })
          .click();
      };
      await toggle();
      await expect(drawer).toBeVisible();
      await toggle();
      await expect(drawer).toHaveCount(0);
    }
    await activity.click();
    await expect(drawer).toBeVisible();
    await page.locator('.sidebar-scrim').click({ position: { x: scenario.width - 10, y: 10 } });
    await expect(drawer).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
  });
}

test('Mobile menus preserve shared tokens, reduced motion, focus and transient previews', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--mar-ui-bg-panel', '#243247');
    document.documentElement.style.setProperty('--mar-workbench-divider', '#43546b');
  });
  const trigger = page.getByRole('button', {
    name: 'Sessions & notifications',
    exact: true
  });
  const drawer = page.locator('.workspace-tree.mobile-open');
  const panel = page.locator('.workbench-activity-panel');
  await trigger.click();
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveCSS('background-color', 'rgb(36, 50, 71)');
  await expect(drawer).toHaveCSS('border-right-color', 'rgb(67, 84, 107)');
  await expect(drawer).toHaveCSS('transition-duration', '0s');
  await page.keyboard.press('Tab');
  expect(await panel.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.getByRole('button', { name: 'Preview notification' }).click();
  await expect(page.locator('.workbench-activity-popover .activity-preview')).toBeVisible();
  await expect(drawer).toHaveCount(0);
  await trigger.click();
  const notificationContent = panel.locator('.workbench-notification-content');
  await expect(panel.getByRole('tab', { name: 'Notifications', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(notificationContent.locator('.workbench-notification-list > li')).toHaveCount(31);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(drawer).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state?.__marTemporaryLayer)).toBeUndefined();
  await trigger.click();
  await expect(panel).toBeVisible();
  await panel.getByRole('tab', { name: 'Recent Runs', exact: true }).click();
  await expect(panel.locator('.recent-sessions-list > li')).toHaveCount(30);
});

test('Mobile menu history coalesces rapid reopening and preserves the selected route on browser Back', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
  await page.evaluate(() => history.replaceState({ foreign: 'keep' }, ''));
  const activity = page.getByRole('button', {
    name: 'Sessions & notifications',
    exact: true
  });
  const panel = page.locator('.workspace-tree.mobile-open');
  await activity.click();
  await expect(panel).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Boolean(history.state?.__marTemporaryLayer)))
    .toBe(true);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        window.addEventListener('popstate', () => resolve(), { once: true });
        const trigger = document.querySelector<HTMLButtonElement>('.activity-center-trigger')!;
        trigger.click();
        queueMicrotask(() => trigger.click());
      })
  );
  await expect(panel).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Boolean(history.state?.__marTemporaryLayer)))
    .toBe(true);
  expect(await page.evaluate(() => history.state.foreign)).toBe('keep');
  const length = await page.evaluate(() => history.length);
  const settings = () => selectMobileMode(page, 'Settings');
  await settings();
  await expect(panel.locator('.settings-nav')).toBeVisible();
  expect(await page.evaluate(() => history.length)).toBe(length);
  await page.goBack();
  await expect(panel).toHaveCount(0);
  await expect(page.locator('.brand-menu-trigger')).toHaveText('Settings');
  await expect(page).toHaveURL(/view=settings/);
  expect(await page.evaluate(() => history.state.foreign)).toBe('keep');
  await settings();
  await expect(panel).toBeVisible();
  await expect(panel.locator('.mobile-menu-header')).toHaveCount(0);
  await settings();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state?.__marTemporaryLayer)).toBeUndefined();
});

test('Reload at a fixed time keeps the previous mobile menu entry separate from the new one', async ({
  page
}) => {
  await page.clock.setFixedTime(new Date('2026-01-01T00:00:00Z'));
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
  const activity = page.getByRole('button', { name: 'Sessions & notifications', exact: true });
  const panel = page.locator('.workspace-tree.mobile-open');
  const marker = () => page.evaluate(() => history.state?.__marTemporaryLayer);
  await activity.click();
  await expect(panel).toBeVisible();
  await expect.poll(marker).toBeTruthy();
  const previous = await marker();

  await page.reload();
  await expect(activity).toBeVisible();
  await expect(panel).toHaveCount(0);
  expect(await marker()).toBe(previous);
  await activity.click();
  await expect(panel).toBeVisible();
  // Check ownership before Back: a reused ID used to hang the page on popstate.
  await expect.poll(marker).not.toBe(previous);
  expect(await marker()).toBeTruthy();
  await page.goBack();
  await expect(panel).toHaveCount(0);
  await expect.poll(marker).toBe(previous);
});

test('Forward does not revive a menu and reopening owns a new temporary entry', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
  const activity = page.getByRole('button', {
    name: 'Sessions & notifications',
    exact: true
  });
  const panel = page.locator('.workspace-tree.mobile-open');
  const route = page.url();
  await activity.click();
  await expect(panel).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Boolean(history.state?.__marTemporaryLayer)))
    .toBe(true);
  const length = await page.evaluate(() => history.length);
  await page.goBack();
  await expect(panel).toHaveCount(0);
  await page.goForward();
  await expect(panel).toHaveCount(0);
  await activity.click();
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => history.length)).toBe(length + 1);
  await page.goBack();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(route);
});

test.describe('Touch resource tree', () => {
  test.use({ hasTouch: true });

  for (const kind of ['Node', 'Workspace']) {
    test(`Escape closes the ${kind} dropdown before the mobile resource drawer`, async ({
      page
    }) => {
      await page.setViewportSize({ width: 390, height: 700 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?tree-reveal&locale=en-US`);
      const work = page.getByRole('menuitemradio', { name: 'Work', exact: true });
      const drawer = page.locator('.workspace-tree.mobile-open');
      await page.getByTestId('workbench-brand').getByRole('button').tap();
      await work.tap();
      await expect(drawer).toBeVisible();
      await drawer.getByRole('button', { name: 'node', exact: true }).tap();
      const row =
        kind === 'Node'
          ? drawer.locator('.tree-node-row').first()
          : drawer.getByRole('button', { name: '/plain', exact: true }).locator('..');
      const trigger = row.getByRole('button', { name: `${kind} actions`, exact: true });
      await trigger.tap();
      const details = page.getByRole('menuitem', { name: `${kind} details`, exact: true });
      await expect(details).toBeVisible();

      await page.keyboard.press('Escape');
      await expect(details).toBeHidden();
      await expect(drawer).toBeVisible();
      await expect(trigger).toBeFocused();

      await page.keyboard.press('Escape');
      await expect(drawer).toHaveCount(0);
      await expect(page.getByTestId('workbench-brand').getByRole('button')).toBeFocused();
    });
  }

  for (const scenario of [
    { kind: 'Node', close: 'browser Back' },
    { kind: 'Workspace', close: 'browser Back' },
    { kind: 'Workspace', close: 'scrim' },
    { kind: 'Workspace', close: 'header' }
  ]) {
    test(`${scenario.close} dismisses the ${scenario.kind} popup and preserves resource tree state`, async ({
      page
    }) => {
      await page.setViewportSize({ width: 390, height: 700 });
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?tree-reveal&locale=en-US`);
      const work = page.getByRole('menuitemradio', { name: 'Work', exact: true });
      const drawer = page.locator('.workspace-tree.mobile-open');
      await page.getByTestId('workbench-brand').getByRole('button').tap();
      await work.tap();
      await drawer.getByRole('button', { name: 'node', exact: true }).tap();
      const group = drawer.locator('.workspace-group-toggle').filter({ hasText: /^Team$/ });
      await group.tap();
      const filter = drawer.getByRole('textbox', { name: 'Search Nodes and Workspaces' });
      await filter.fill('plain');
      const row =
        scenario.kind === 'Node'
          ? drawer.locator('.tree-node-row').first()
          : drawer.getByRole('button', { name: '/plain', exact: true }).locator('..');
      await row.getByRole('button', { name: `${scenario.kind} actions`, exact: true }).tap();
      const details = page.getByRole('menuitem', {
        name: `${scenario.kind} details`,
        exact: true
      });
      await expect(details).toBeVisible();

      if (scenario.close === 'browser Back') await page.goBack();
      else if (scenario.close === 'scrim')
        await page.locator('.sidebar-scrim').tap({ position: { x: 385, y: 620 } });
      else {
        await page.getByTestId('workbench-brand').getByRole('button').tap();
        await work.tap();
      }
      await expect(drawer).toHaveCount(0);
      await expect(details).toBeHidden();

      await page.getByTestId('workbench-brand').getByRole('button').tap();
      await work.tap();
      await expect(filter).toHaveValue('plain');
      await filter.fill('');
      await expect(group).toHaveAttribute('aria-expanded', 'true');
      await expect(drawer.getByRole('button', { name: '/target', exact: true })).toBeVisible();
      await expect(details).toBeHidden();
    });
  }

  for (const scenario of [
    { width: 320, group: 'productioncommunityoperationsteamwithaverylongunbrokengroupname' },
    { width: 390, group: '生产环境社区运营团队共享工作区与自动化任务分组名称完整读取验证' }
  ]) {
    test(`Long resource group names remain readable and tappable at ${scenario.width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: scenario.width, height: 700 });
      await page.goto(
        `${fixture.url}workbench-mobile-drawer.html?tree-reveal&locale=en-US&tree-group-name=${encodeURIComponent(scenario.group)}`
      );
      await page.getByTestId('workbench-brand').getByRole('button').tap();
      await page.getByRole('menuitemradio', { name: 'Work', exact: true }).tap();
      const drawer = page.locator('.workspace-tree.mobile-open');
      await drawer.getByRole('button', { name: 'node', exact: true }).tap();
      const group = page
        .locator('.workspace-tree .workspace-group-toggle')
        .filter({ hasText: scenario.group });
      const label = group.locator(':scope > span');
      await expect(label).toHaveText(scenario.group);
      const text = await label.evaluate((element) => ({
        width: element.clientWidth,
        contentWidth: element.scrollWidth,
        height: element.clientHeight,
        contentHeight: element.scrollHeight
      }));
      expect(text.contentWidth).toBeLessThanOrEqual(text.width + 1);
      expect(text.contentHeight).toBeLessThanOrEqual(text.height + 1);
      expect((await group.boundingBox())!.height).toBeGreaterThan(30);
      await expect(group).toHaveAttribute('aria-expanded', 'false');
      await group.tap();
      await expect(drawer.getByRole('button', { name: '/target', exact: true })).toBeVisible();
      await group.tap();
      await expect(drawer.getByRole('button', { name: '/target', exact: true })).toBeHidden();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
        .toBe(scenario.width);
      await drawer.screenshot({ path: testInfo.outputPath('long-resource-group.png') });

      await page.setViewportSize({ width: 1280, height: 700 });
      await page.getByRole('button', { name: 'Toggle resource sidebar', exact: true }).click();
      await expect(label).toHaveCSS('white-space', 'nowrap');
      expect((await group.boundingBox())!.height).toBeCloseTo(30, 0);
    });
  }
});

for (const dismissal of ['Escape', 'the backdrop', 'browser Back'] as const) {
  test(`Quick Open completes its exit animation when dismissed with ${dismissal}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
    const pause = await page.addStyleTag({
      content: `dialog.mar-ui-dialog-overlay[open][data-closing] {
        animation-play-state: paused !important;
      }`
    });
    const trigger = page.getByRole('button', { name: 'Open quick open', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Quick Open' });
    await trigger.click();
    await expect(dialog.getByRole('textbox')).toBeFocused();
    await expect(dialog).toHaveCSS('opacity', '1');

    if (dismissal === 'Escape') await page.keyboard.press('Escape');
    else if (dismissal === 'browser Back') await page.goBack();
    else await dialog.click({ position: { x: 4, y: 4 } });

    await expect(dialog).toHaveAttribute('data-closing', 'true');
    await expect(dialog).toHaveCSS('animation-play-state', 'paused');
    await expect(dialog).toBeVisible();
    await pause.evaluate((style) => style.parentNode?.removeChild(style));
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(dialog.getByRole('textbox')).toBeFocused();
  });
}

test('Escape closes only the visible layer after Quick Open has been closed', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
  const quickOpen = page.getByRole('button', { name: 'Open quick open', exact: true });
  await quickOpen.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('.mar-ui-dialog-overlay[open]')).toHaveCount(0);
  await expect(page.locator('.mar-ui-dialog-overlay[open]')).not.toBeVisible();
  const activity = page.getByRole('button', {
    name: 'Sessions & notifications',
    exact: true
  });
  const menu = page.locator('.workspace-tree.mobile-open');
  await activity.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await activity.click();
  await expect(menu).toBeVisible();
  await page.mouse.move(380, 690);
  // Exercise the dialog intent while the menu scrim owns pointer interaction.
  await quickOpen.evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('.mar-ui-dialog-overlay[open]')).not.toBeVisible();
  await expect(menu).toBeVisible();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
});

test('Mobile menus animate in Chat, preserve their leaving content and isolate scroll and focus', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
  const brand = page.getByTestId('workbench-brand').getByRole('button');
  await brand.click();
  await page.getByRole('menuitemradio', { name: 'Work', exact: true }).click();
  await page.getByRole('radio', { name: 'Chat' }).check();
  await page.keyboard.press('Escape');
  await expect(brand).toHaveText('Work');
  const activity = page.getByRole('button', {
    name: 'Sessions & notifications',
    exact: true
  });
  await page.evaluate(() => {
    (window as Window & { menuTransitions?: string[] }).menuTransitions = [];
    document.addEventListener('transitionrun', (event) => {
      if ((event.target as Element).matches('.workspace-tree'))
        (window as Window & { menuTransitions?: string[] }).menuTransitions!.push(
          event.propertyName
        );
    });
  });
  await activity.click();
  const drawer = page.locator('.workspace-tree');
  const panel = drawer.locator('.workbench-activity-panel');
  const notificationContent = panel.locator('.workbench-notification-content');
  const notificationSection = notificationContent.locator('.workbench-notification-section');
  await expect(drawer).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as Window & { menuTransitions?: string[] }).menuTransitions!.includes('transform')
      )
    )
    .toBe(true);
  await drawer.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  await notificationSection.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  expect(await notificationSection.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await drawer.evaluate((element) => element.scrollTop)).toBe(0);
  const recentTab = panel.getByRole('tab', { name: 'Recent Runs', exact: true });
  const historyLength = await page.evaluate(() => history.length);
  await recentTab.click();
  await expect(recentTab).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('.recent-sessions-list > li')).toHaveCount(30);
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  expect(await drawer.evaluate((element) => element.scrollTop)).toBe(0);
  let visitedBrand = false;
  for (let index = 0; index < 45; index++) {
    await page.keyboard.press('Tab');
    const focusedRegion = await page.evaluate(() => {
      const region = document.activeElement?.closest(
        '.workspace-tree, .activity-rail, .workbench-brand'
      );
      if (!region) return 'outside';
      return region.matches('.workbench-brand') ? 'brand' : 'drawer-or-rail';
    });
    expect(focusedRegion, `focus stays in the drawer or header after Tab ${index + 1}`).not.toBe(
      'outside'
    );
    visitedBrand ||= focusedRegion === 'brand';
  }
  expect(visitedBrand).toBe(true);
  // Closing and observing in one browser task proves the content is retained
  // before the leave transition ends, rather than testing only the final state.
  const leaving = await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('.activity-center-trigger')!.click();
    return new Promise<{
      retained: boolean;
      activeTab: string | null;
      entries: number;
      scrim: boolean;
    }>((resolve) => {
      requestAnimationFrame(() =>
        resolve({
          retained: document.querySelector('.workbench-activity-panel') !== null,
          activeTab:
            document
              .querySelector('.workbench-activity-panel [role="tab"][aria-selected="true"]')
              ?.textContent?.trim() ?? null,
          entries: document.querySelectorAll('.recent-sessions-list > li').length,
          scrim: document.querySelector('.sidebar-scrim') !== null
        })
      );
    });
  });
  expect(leaving.retained).toBe(true);
  expect(leaving.activeTab).toContain('Recent Runs');
  expect(leaving.entries).toBe(30);
  expect(leaving.scrim).toBe(true);
  await expect(drawer).not.toBeVisible();

  for (const [label, entry] of [
    ['Settings', 'Account'],
    ['Admin', 'System']
  ] as const) {
    await selectMobileMode(page, label);
    await expect(drawer.getByRole('button', { name: entry, exact: true })).toBeVisible();
    await brand.click();
    const leavingNavigation = await page
      .getByRole('menuitemradio', { name: label, exact: true })
      .evaluate((trigger) => {
        (trigger as HTMLElement).click();
        return new Promise<{ active: boolean; entries: string[] }>((resolve) => {
          requestAnimationFrame(() =>
            resolve({
              active: document
                .querySelector('.workspace-tree')!
                .classList.contains('mobile-menu-leave-active'),
              entries: [...document.querySelectorAll('.settings-nav button')].map(
                (button) => button.textContent?.trim() ?? ''
              )
            })
          );
        });
      });
    expect(leavingNavigation.active).toBe(true);
    expect(leavingNavigation.entries).toContain(entry);
    await expect(drawer).not.toBeVisible();
  }
});

test('Closing a mobile menu does not refocus a background editor', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
  const input = page.getByRole('textbox', { name: 'Background input', exact: true });
  await input.focus();
  await page
    .getByRole('button', { name: 'Sessions & notifications', exact: true })
    .evaluate((element) => {
      // A touch activation or shortcut need not focus the menu trigger first.
      (element as HTMLButtonElement).click();
    });
  const drawer = page.locator('.workspace-tree.mobile-open');
  await expect(drawer).toBeFocused();
  await page.goBack();
  await expect(drawer).toHaveCount(0);
  await expect(input).not.toBeFocused();
  await expect(
    page.getByRole('button', { name: 'Sessions & notifications', exact: true })
  ).toBeFocused();
});

test('Mobile image, guarded details, prompt and alert return through only the top layer', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html`);
  const initialState = await page.evaluate(() => history.state);
  await page.getByRole('button', { name: 'Open image preview', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state)).toEqual(initialState);

  await page.getByRole('button', { name: 'Open guarded details', exact: true }).click();
  await page.getByRole('textbox', { name: 'Draft', exact: true }).fill('Keep edited draft');
  await page.goBack();
  const confirmation = page.getByRole('dialog', { name: 'Confirm discard', exact: true });
  await expect(confirmation).toBeVisible();
  await page.goBack();
  await expect(confirmation).not.toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Draft', exact: true })).toHaveValue(
    'Keep edited draft'
  );
  await page.goBack();
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Draft', exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state)).toEqual(initialState);

  for (const type of ['prompt', 'alert']) {
    await page.getByRole('button', { name: `Open ${type}`, exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Notice', exact: true })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('dialog', { name: 'Notice', exact: true })).not.toBeVisible();
    await expect(page.getByLabel('Opened target')).toHaveText('cancelled');
    await expect.poll(() => page.evaluate(() => history.state)).toEqual(initialState);
  }
});

test.describe('Touch image preview', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('Pans a zoomed conversation image using taps instead of dragging', async ({ page }) => {
    await page.goto(`${fixture.url}workbench-mobile-drawer.html?image=landscape`);
    await page.getByRole('button', { name: 'Open image preview', exact: true }).tap();
    const dialog = page.getByRole('dialog', { name: 'Sample image', exact: true });
    const image = dialog.getByRole('img', { name: 'Sample image', exact: true });
    const pan = dialog.getByRole('button', { name: 'Pan image', exact: true });
    await expect(pan).toBeDisabled();
    await dialog.getByRole('button', { name: 'Zoom in', exact: true }).tap();
    await expect(pan).toBeEnabled();
    const before = (await image.boundingBox())!;
    const toolbarGap = (await pan.boundingBox())!.y - (before.y + before.height);
    expect(toolbarGap).toBeGreaterThanOrEqual(0);
    const dock = (await dialog.locator('.workspace-file-mobile-actions').boundingBox())!;
    expect(dock.x + dock.width).toBeCloseTo(390 - 12, 1);
    expect(dock.y + dock.height).toBeCloseTo(844 - 12, 1);
    const toggle = dialog.getByRole('button', { name: /file toolbar$/u });
    await toggle.tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await pan.tap();
    const menu = page.getByRole('menu', { name: 'Pan image', exact: true });
    await expect(menu.getByRole('menuitem', { name: 'Pan up', exact: true })).toBeDisabled();
    await menu.getByRole('menuitem', { name: 'Pan left', exact: true }).tap();
    await expect(menu).not.toBeVisible();
    await expect(dialog).toBeVisible();
    const after = (await image.boundingBox())!;
    const viewport = (await image.locator('..').boundingBox())!;
    expect(after.x).toBeGreaterThan(before.x);
    expect(after.x).toBeCloseTo(viewport.x, 0);
    expect(after.y).toBe(before.y);
  });

  test('Pinch zooms the conversation image without zooming the page, and one finger pans it', async ({
    page,
    browserName
  }) => {
    test.skip(browserName !== 'chromium', 'Multi-touch input is dispatched through Chromium CDP.');
    await page.goto(`${fixture.url}workbench-mobile-drawer.html?image=landscape`);
    const opener = page.getByRole('button', { name: 'Open image preview', exact: true });
    await opener.tap();
    const dialog = page.getByRole('dialog', { name: 'Sample image', exact: true });
    const image = dialog.getByRole('img', { name: 'Sample image', exact: true });
    const fit = dialog.getByRole('button', { name: 'Fit image', exact: true });
    await expect(fit).toBeDisabled();
    const initial = (await image.boundingBox())!;
    const x = Math.round(initial.x + initial.width / 2);
    const y = Math.round(initial.y + initial.height / 2);
    const initialPageScale = await page.evaluate(() => visualViewport?.scale);
    const client = await page.context().newCDPSession(page);
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { x: x - 25, y, id: 0 },
        { x: x + 25, y, id: 1 }
      ]
    });
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: x - 75, y, id: 0 },
        { x: x + 75, y, id: 1 }
      ]
    });
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect
      .poll(async () => (await image.boundingBox())!.width)
      .toBeGreaterThan(initial.width * 2);
    const enlarged = (await image.boundingBox())!;
    expect(await page.evaluate(() => visualViewport?.scale)).toBe(initialPageScale);

    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x + 65, y }]
    });
    await client.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await expect.poll(async () => Math.round((await image.boundingBox())!.x - enlarged.x)).toBe(65);
    await fit.tap();
    await expect.poll(() => image.boundingBox()).toEqual(initial);
    await dialog.getByRole('button', { name: 'Zoom in', exact: true }).tap();
    await expect(fit).toBeEnabled();
    await page.goBack();
    await expect(dialog).toHaveCount(0);
    await opener.tap();
    await expect(fit).toBeDisabled();
    await expect.poll(() => image.boundingBox()).toEqual(initial);
  });
});

for (const source of ['conversation', 'attachment']) {
  for (const shape of ['small', 'landscape', 'portrait']) {
    test(`Image previews fit without upscaling ${source} ${shape} and preserve mobile return`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.goto(
        `${fixture.url}workbench-mobile-drawer.html?image=${shape}${source === 'attachment' ? '&attachment=1' : ''}`
      );
      const initialState = await page.evaluate(() => history.state);
      await page.getByRole('button', { name: 'Open image preview', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Sample image', exact: true });
      const surface = dialog.locator('.file-preview-surface');
      await surface.evaluate((el: HTMLElement) =>
        el.style.setProperty('--mar-ui-message-surface', '#173b4a')
      );
      await expect(surface).toHaveCSS('background-color', 'rgb(23, 59, 74)');
      const image = dialog.getByRole('img', { name: 'Sample image', exact: true });
      await expect(image).toBeVisible();
      await expect
        .poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth))
        .toBeGreaterThan(0);
      await expect(surface).toHaveCSS('width', '1440px');
      await expect(surface).toHaveCSS('height', '960px');
      await expect.poll(async () => Math.round((await surface.boundingBox())!.y)).toBe(60);
      const bounds = (await surface.boundingBox())!;
      expect(bounds.x).toBeCloseTo(240, 0);
      expect(bounds.y).toBeCloseTo(60, 0);

      const assertImageFits = async () => {
        const sizes = await image.evaluate((el) => {
          const img = el as HTMLImageElement;
          const body = img.closest('.decoded-preview-image')!;
          const css = getComputedStyle(body);
          const width =
            body.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
          const height =
            body.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
          const bounds = img.getBoundingClientRect();
          return {
            width,
            height,
            displayedWidth: bounds.width,
            displayedHeight: bounds.height,
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight
          };
        });
        const scale = Math.min(
          1,
          sizes.width / sizes.naturalWidth,
          sizes.height / sizes.naturalHeight
        );
        expect(sizes.displayedWidth).toBeCloseTo(sizes.naturalWidth * scale, 0);
        expect(sizes.displayedHeight).toBeCloseTo(sizes.naturalHeight * scale, 0);
      };
      await assertImageFits();
      const handle = await image.elementHandle();
      await page.setViewportSize({ width: 390, height: 760 });
      await expect(surface).toHaveCSS('width', '390px');
      await expect(surface).toHaveCSS('height', '760px');
      await expect(surface).toHaveCSS('border-radius', '0px');
      expect(await handle!.evaluate((el) => el.isConnected)).toBe(true);
      await assertImageFits();
      // Resizing an open desktop dialog registers its mobile history entry asynchronously.
      await expect
        .poll(() => page.evaluate(() => history.state?.__marTemporaryLayer))
        .toEqual(expect.any(String));
      if (source === 'conversation' && shape === 'portrait') {
        await page.screenshot({ path: testInfo.outputPath('mobile-image-preview.png') });
      }
      await page.goBack();
      await expect(dialog).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => history.state)).toEqual(initialState);
      await page.getByRole('button', { name: 'Open image preview', exact: true }).click();
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => history.state)).toEqual(initialState);
      if (shape === 'small') {
        await page.setViewportSize({ width: 1920, height: 1080 });
        await page.getByRole('button', { name: 'Open image preview', exact: true }).click();
        await expect(dialog).toBeVisible();
        await image.click();
        await expect(dialog).toBeVisible();
        const imageBounds = (await image.boundingBox())!;
        await page.mouse.move(
          imageBounds.x + imageBounds.width / 2,
          imageBounds.y + imageBounds.height / 2
        );
        await page.mouse.down();
        await page.mouse.move(8, 8);
        await page.mouse.up();
        await expect(dialog).toBeVisible();
        await dialog.click({ position: { x: 8, y: 8 } });
        await expect(dialog).toHaveCount(0);
        await page.getByRole('button', { name: 'Open image preview', exact: true }).click();
        await expect(image).toBeVisible();
      }
    });
  }
}

// @test-covers packages/web-core/src/service/mobile-file-transfer.ts
// @test-covers packages/web-core/src/view/workbench/MobileTransferProgress.vue
test('Mobile file transfers open without unread notifications and cancel the active stream', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(
    `${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=daylight&read&empty-activity&file-transfers`
  );
  await expect(page.locator('.activity-center-trigger')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('start-transfer')));
  const progress = page.locator('.mobile-transfer-progress progress');
  await expect(progress).toHaveCount(0);
  await page.getByRole('button', { name: 'Sessions & notifications', exact: true }).click();
  const rows = page.locator('.workbench-notification-upload');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('50%');
  await rows
    .filter({ hasText: 'report.docx' })
    .getByRole('button', { name: 'Cancel', exact: true })
    .click();
  await expect(rows).toHaveCount(0);
  await expect(progress).toHaveCount(0);
  await expect(page.locator('.mar-feedback-stack')).toHaveCount(0);
});
for (const width of [390, 1280])
  test('File download stays in local notifications after refresh at ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      fixture.url +
        'workbench-mobile-drawer.html?locale=en-US&theme=dark&read&empty-activity&file-transfers'
    );
    const trigger = page.locator('.activity-center-trigger');
    await expect(trigger).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('start-transfer')));
    const preview = page.locator('.activity-preview:visible');
    await expect(preview).toContainText('50%');
    await page.evaluate(() => window.dispatchEvent(new Event('finish-transfer')));
    const row = page.locator('[data-notification-id^="download:"]:visible');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('report.docx');
    await expect(page.locator('.mar-feedback-stack')).toHaveCount(0);
    await page.reload();
    await trigger.click();
    await page.getByRole('tab', { name: 'Notifications', exact: true }).click();
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('report.docx');
    await expect(row).not.toHaveClass(/unread/);
    await row.locator('.workbench-notification-delete').click();
    await expect(row).toHaveCount(0);
  });
test('A failed desktop download retries in the same notification without a second toast', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(
    fixture.url +
      'workbench-mobile-drawer.html?locale=en-US&read&empty-activity&file-transfers&fail-once'
  );
  const trigger = page.locator('.activity-center-trigger');
  await expect(trigger).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('start-transfer')));
  await expect(page.locator('.activity-preview:visible')).toContainText('50%');
  await trigger.click();
  const task = page.locator('.workbench-notification-upload:visible');
  await expect(task).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new Event('finish-transfer')));
  await task.getByRole('button', { name: 'Retry' }).click();
  await expect(task).toContainText('50%');
  await page.evaluate(() => window.dispatchEvent(new Event('finish-transfer')));
  await expect(task).toHaveCount(0);
  const result = page.locator('[data-notification-id^="download:"]:visible');
  await expect(result).toHaveCount(1);
  await expect(result).toContainText('Transfer complete');
  await expect(page.locator('.mar-feedback-stack')).toHaveCount(0);
});
test('Desktop uploads do not display a mobile strip', async ({ page }) => {
  const progress = page.locator('.mobile-transfer-progress progress');
  await page.setViewportSize({ width: 768, height: 680 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?uploads&read`);
  await expect(page.locator('.activity-center-trigger')).toBeVisible();
  await expect(progress).toHaveCount(0);
});

test('Mobile file sharing stays modal, can cancel and resumes without downloading again', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'canShare', { value: () => true });
    Object.defineProperty(navigator, 'userActivation', { value: { isActive: false } });
    Object.defineProperty(navigator, 'share', {
      value: async ({ files }: ShareData) => {
        const file = files![0]!;
        const bytes = new Uint8Array(await file.arrayBuffer());
        document.title = [
          file.name,
          file.type,
          bytes.length,
          bytes[0],
          bytes[bytes.length - 1]
        ].join(':');
      }
    });
  });
  await page.goto(
    fixture.url +
      'workbench-mobile-drawer.html?locale=en-US&theme=dark&read&empty-activity&share-preview'
  );
  const share = page
    .locator('.workspace-file-mobile-actions')
    .getByRole('button', { name: 'Share', exact: true });
  const dialog = page.locator('.preview-share-dialog');
  await share.click();
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('value', '64');
  await expect(page.locator('.mobile-transfer-progress')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await share.click();
  await expect(dialog).toContainText('64%');
  await page.evaluate(() => window.dispatchEvent(new Event('finish-transfer')));
  await expect(dialog).toContainText('100%');
  await dialog.getByRole('button', { name: 'Share' }).click();
  await expect(page).toHaveTitle('Workshop.mp4:video/mp4:5775360:0:0');
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => {
    Object.assign(navigator.userActivation, { isActive: true });
    document.title = 'Automatic share';
  });
  await share.click();
  await expect(dialog).toContainText('64%');
  await page.evaluate(() => window.dispatchEvent(new Event('finish-transfer')));
  await expect(page).toHaveTitle('Workshop.mp4:video/mp4:5775360:0:0');
  await expect(dialog).toHaveCount(0);
  await page.locator('.file-preview-surface [data-file-close]:visible').first().click();
  await page.getByRole('button', { name: 'Sessions & notifications', exact: true }).click();
  await expect(page.locator('.workbench-notification-upload')).toHaveCount(0);
});
