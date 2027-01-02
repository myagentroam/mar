import { expect, test, type Locator } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

const addAsideLabel = /^(Add Aside tab|添加辅助面标签页)$/u;

function actionHoverOverlay(action: Locator) {
  return action.evaluate((button) => {
    const swatch = document.createElement('span');
    swatch.style.backgroundColor = 'var(--mar-ui-action-hover-overlay)';
    button.append(swatch);
    const color = getComputedStyle(swatch).backgroundColor;
    swatch.remove();
    return color;
  });
}

for (const [width, theme] of [
  [1280, 'dark'],
  [390, 'daylight']
] as const) {
  test(`Aside add button stays compact and opens Browser at ${width}px`, async ({ page }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
    try {
      await page.setViewportSize({ width, height: 740 });
      await page.goto(
        `${fixture.url}workbench-aside.html?browser&theme=${theme}${width < 768 ? '&mobile' : ''}`
      );
      const add = page.getByRole('button', { name: addAsideLabel });
      const tabs = page.getByRole('tablist', { name: 'Workbench Aside' });
      const browserTab = tabs.getByRole('tab', { name: 'Browser', exact: true });
      const menu = page.getByRole('menu', { name: addAsideLabel });
      const browserCommand = menu.getByRole('menuitem', { name: 'Browser', exact: true });
      const terminalCommand = menu.getByRole('menuitem', { name: 'Terminal', exact: true });
      await expect(add).toBeInViewport();
      const tab = (await tabs.getByRole('tab', { selected: true }).locator('..').boundingBox())!;
      const button = (await add.boundingBox())!;
      expect(button.y).toBeCloseTo(tab.y, 1);
      expect(tab.y + tab.height - button.y - button.height).toBeCloseTo(2, 1);
      expect(button.width).toBe(button.height);
      await expect(add).not.toHaveCSS('border-bottom-left-radius', '0px');
      await expect(add.locator('svg')).toHaveCSS('width', '14px');
      await expect(add).toHaveAttribute('aria-haspopup', 'menu');
      await expect(tabs.getByRole('button', { name: addAsideLabel })).toHaveCount(0);
      await expect(add).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const overlay = await actionHoverOverlay(add);
      if (width === 1280) {
        await add.hover();
        await expect(add).toHaveCSS('background-color', overlay);
      }
      // The outer edge of the original toolbar target must still open the menu.
      await page.mouse.click(button.x + button.width / 2, button.y + button.height + 1);
      await expect(add).toHaveAttribute('aria-expanded', 'true');
      await expect(menu.getByRole('menuitem')).toHaveText(['Terminal', 'Browser']);
      await expect(browserCommand).toBeVisible();
      await expect(browserTab).toHaveCount(0);
      await page.mouse.move(width - 1, 739);
      await expect(add).toHaveCSS('background-color', overlay);
      await page.keyboard.press('Escape');
      await expect(browserCommand).toBeHidden();
      await expect(add).toBeFocused();
      await add.press('ArrowDown');
      await expect(terminalCommand).toBeFocused();
      await terminalCommand.press('ArrowDown');
      await expect(browserCommand).toBeFocused();
      await browserCommand.press('Enter');
      await expect(browserTab).toHaveAttribute('aria-selected', 'true');

      await add.click();
      await terminalCommand.click();
      await expect(tabs.getByRole('tab', { name: /^(Terminal|Browser)$/u })).toHaveText([
        'Terminal',
        'Browser'
      ]);
      await expect(tabs.getByRole('tab', { name: 'Terminal', exact: true })).toHaveAttribute(
        'aria-selected',
        'true'
      );
    } finally {
      await fixture.close();
    }
  });
}

test('Aside back button keeps its hover surface clear of the header edges and tabs', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  try {
    await page.setViewportSize({ width: 640, height: 740 });
    for (const theme of ['dark', 'daylight']) {
      await page.goto(`${fixture.url}workbench-aside.html?mobile&theme=${theme}`);
      await page.mouse.move(639, 739);
      const back = page.getByRole('button', { name: 'Back to Main' });
      const files = page.getByRole('tab', { name: 'Files', exact: true });
      const selectedSurface = files.locator('..');
      await expect(files).toHaveAttribute('aria-selected', 'true');
      const tabBackground = await selectedSurface.evaluate(
        (tab) => getComputedStyle(tab).backgroundColor
      );
      await expect(back).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const idleColor = await back.evaluate((button) => getComputedStyle(button).color);
      const gaps = await back.evaluate((button) => {
        const bounds = button.getBoundingClientRect();
        const header = button.parentElement!.getBoundingClientRect();
        const tabs = button
          .parentElement!.querySelector('[role="tablist"]')!
          .getBoundingClientRect();
        return [
          bounds.left - header.left,
          bounds.top - header.top,
          header.bottom - bounds.bottom,
          tabs.left - bounds.right
        ];
      });
      expect(Math.min(...gaps), `${theme} header gutters`).toBeGreaterThanOrEqual(2);
      const overlay = await actionHoverOverlay(back);
      await back.hover();
      await expect(back).toHaveCSS('background-color', overlay);
      await expect(back).toHaveCSS('outline-style', 'none');
      await expect(back).not.toHaveCSS('color', idleColor);
      await expect(selectedSurface).toHaveCSS('background-color', tabBackground);
      await page.locator('.workbench-aside-header').screenshot({
        path: test.info().outputPath(`aside-back-${theme}.png`)
      });
      await page.mouse.move(639, 739);
      await page.keyboard.press('Tab');
      await expect(back).toBeFocused();
      await expect(back).toHaveCSS('outline-style', 'solid');
      await page.setViewportSize({ width: 800, height: 740 });
      await expect(back).toHaveCSS('height', '26px');
      await expect(back.locator('..')).toHaveCSS('height', '32px');
      await page.setViewportSize({ width: 640, height: 740 });
    }
  } finally {
    await fixture.close();
  }
});

test('Aside close shortcuts stay in the focused layer and preserve the session draft', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  try {
    await page.goto(`${fixture.url}workbench-aside.html?active-child&shortcuts`);
    const tabs = page.getByRole('tablist', { name: 'Workbench Aside' });
    const child = tabs.getByRole('tab', { name: 'Child', exact: true });
    const draft = page.getByRole('textbox', { name: 'Aside draft' });
    const workspaceCloses = page.locator('#workspace-closes');
    await draft.fill('Keep this draft when closing Aside');
    await draft.focus();
    await page.keyboard.press('Alt+w');
    await expect(child).toHaveCount(0);
    await expect(tabs.getByRole('tab', { name: 'Files', exact: true })).toBeFocused();
    await page.keyboard.press('Alt+w');
    await expect(workspaceCloses).toHaveText('0');
    await page.getByRole('button', { name: 'Open Aside session', exact: true }).click();
    await expect(draft).toHaveValue('Keep this draft when closing Aside');

    // Dispatch Control+W explicitly: real browser-reserved keys need not reach the page.
    await draft.dispatchEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, repeat: true });
    await expect(child).toHaveCount(1);
    await draft.dispatchEvent('keydown', {
      key: 'w',
      code: 'KeyW',
      ctrlKey: true,
      isComposing: true
    });
    await expect(child).toHaveCount(1);
    await page.evaluate(() => {
      const dialog = document.createElement('div');
      dialog.id = 'modal';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.innerHTML = '<button>Modal action</button>';
      document.body.append(dialog);
    });
    await draft.dispatchEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true });
    await expect(child).toHaveCount(1);
    await page.getByRole('button', { name: 'Modal action', exact: true }).focus();
    await page.keyboard.press('Alt+w');
    await expect(workspaceCloses).toHaveText('0');
    await page.locator('#modal').evaluate((dialog) => dialog.remove());
    await draft.focus();
    await page.keyboard.press('Alt+Shift+w');
    await expect(child).toHaveCount(1);
    await expect(workspaceCloses).toHaveText('0');
    await draft.dispatchEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true });
    await expect(child).toHaveCount(0);

    await tabs.getByRole('tab', { name: 'Files', exact: true }).focus();
    await page.keyboard.press('Alt+w');
    await page.keyboard.press('Alt+Shift+w');
    await expect(tabs.getByRole('tab', { name: 'Files', exact: true })).toHaveCount(1);
    await expect(workspaceCloses).toHaveText('0');

    await page.getByRole('button', { name: addAsideLabel }).click();
    await page.getByRole('menuitem', { name: 'Terminal', exact: true }).click();
    await page.locator('#terminal').focus();
    expect(
      await page.locator('#terminal').evaluate((element) => {
        const event = new KeyboardEvent('keydown', {
          key: 'w',
          code: 'KeyW',
          altKey: true,
          bubbles: true,
          cancelable: true
        });
        element.dispatchEvent(event);
        return event.defaultPrevented;
      })
    ).toBe(false);
    await expect(workspaceCloses).toHaveText('0');

    await page.locator('#main-focus').focus();
    await page.keyboard.press('Alt+w');
    await expect(workspaceCloses).toHaveText('1');
  } finally {
    await fixture.close();
  }
});

test('Closing an Aside tab by shortcut preserves focus on a surviving control', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  try {
    await page.goto(`${fixture.url}workbench-aside.html?active-child&shortcuts`);
    const tabs = page.getByRole('tablist', { name: 'Workbench Aside' });
    const child = tabs.getByRole('tab', { name: 'Child', exact: true });
    const search = tabs.getByRole('tab', { name: 'Search', exact: true });
    await child.press('Home');
    await page.keyboard.press('ArrowRight');
    await expect(child).toHaveAttribute('aria-selected', 'true');
    await expect(search).toBeFocused();
    await page.keyboard.press('Alt+w');
    await expect(child).toHaveCount(0);
    await expect(search).toBeFocused();
  } finally {
    await fixture.close();
  }
});

for (const [language, theme, width] of [
  ['en', 'light', 1280],
  ['en', 'dark', 1280],
  ['zh', 'light', 1280],
  ['zh', 'dark', 1280],
  ['en', 'custom', 1280],
  ['en', 'light', 390],
  ['en', 'dark', 390],
  ['zh', 'light', 390],
  ['zh', 'dark', 390],
  ['en', 'custom', 390]
] as const) {
  test(`Aside tabs keep compact type and bound long titles (${language}, ${theme}, ${width}px)`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
    try {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto(
        `${fixture.url}workbench-aside.html?active-child&long-title=${language}&theme=${theme}${width < 768 ? '&mobile' : ''}`
      );
      const tabs = page.getByRole('tablist', { name: 'Workbench Aside' });
      const session = tabs.getByRole('tab', {
        name: language === 'zh' ? /需要保持可读/ : /A long readable/
      });
      await expect(session).toHaveCSS('font-size', width < 768 ? '13px' : '12px');
      await expect(session).toHaveCSS('font-weight', '500');
      const geometry = await session.evaluate((element) => {
        const item = element.closest('.mar-tab-strip-item')!;
        const label = element.querySelector('.workbench-aside-label')!;
        const close = item.querySelector('.mar-tab-strip-close')!;
        const strip = item.closest('[role="tablist"]')!;
        return {
          width: item.getBoundingClientRect().width,
          limit: Math.min(
            15 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
            strip.clientWidth
          ),
          truncated: label.scrollWidth > label.clientWidth,
          closeFits: close.getBoundingClientRect().right <= strip.getBoundingClientRect().right + 1,
          headerHeight: item.closest('header')!.getBoundingClientRect().height,
          tabHeight: item.getBoundingClientRect().height,
          activity: (() => {
            const dot = item.querySelector('.workbench-aside-activity')!.getBoundingClientRect();
            const title = label.getBoundingClientRect();
            const button = element.getBoundingClientRect();
            return {
              afterTitle: dot.left >= title.right,
              beforeClose: dot.right <= close.getBoundingClientRect().left,
              centerOffset: Math.abs(dot.top + dot.height / 2 - button.top - button.height / 2)
            };
          })()
        };
      });
      expect(geometry.width).toBeLessThanOrEqual(geometry.limit);
      expect(geometry.truncated).toBe(true);
      expect(geometry.closeFits).toBe(true);
      expect(geometry.headerHeight).toBe(width < 768 ? 34 : 32);
      expect(geometry.tabHeight).toBe(width < 768 ? 30 : 28);
      expect(geometry.activity.afterTitle).toBe(true);
      expect(geometry.activity.beforeClose).toBe(true);
      expect(geometry.activity.centerOffset).toBeLessThan(1);
      const seams = await tabs.evaluate((element) => {
        const items = Array.from(element.querySelectorAll<HTMLElement>('.mar-tab-strip-item'));
        return items.slice(1).flatMap((item, index) => {
          const previous = items[index]!;
          if (previous.nextElementSibling !== item) return [];
          return [previous.getBoundingClientRect().right - item.getBoundingClientRect().left];
        });
      });
      expect(seams.length).toBeGreaterThan(0);
      for (const overlap of seams) expect(overlap).toBeCloseTo(1, 1);
      const borders = await tabs.evaluate((element) => ({
        strip: getComputedStyle(element).borderBottomWidth,
        header: getComputedStyle(element.closest('header')!).borderBottomWidth
      }));
      expect(borders).toEqual({ strip: '0px', header: '1px' });
      const colors = await tabs.evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        const resolve = (token: string) => {
          probe.style.color = `var(${token})`;
          return getComputedStyle(probe).color;
        };
        const result = {
          primary: resolve('--mar-text-primary'),
          secondary: resolve('--mar-text-secondary'),
          panel: resolve('--mar-bg-panel'),
          inactiveTab: 'rgba(0, 0, 0, 0)',
          selectedTab: resolve('--mar-fill-selection'),
          divider: resolve('--mar-border-subtle'),
          workbenchDivider: resolve('--mar-workbench-divider'),
          success: resolve('--mar-control-color-success')
        };
        probe.remove();
        return result;
      });
      if (theme === 'custom') {
        expect(colors.primary).toBe('rgb(244, 238, 252)');
        expect(colors.secondary).toBe('rgb(176, 162, 194)');
        expect(colors.selectedTab).toBe('rgb(67, 52, 79)');
      }
      await expect(session).toHaveCSS('color', colors.primary);
      const aside = page.locator('.workbench-aside');
      await expect(aside).toHaveCSS('border-inline-start-width', '1px');
      await expect(aside).toHaveCSS('border-inline-start-color', colors.workbenchDivider);
      await expect(aside.locator('.workbench-aside-header')).toHaveCSS(
        'border-bottom-color',
        colors.workbenchDivider
      );
      for (const item of await tabs.locator('.mar-tab-strip-item').all()) {
        await expect(item).toHaveCSS('border-top-width', '1px');
        await expect(item).toHaveCSS('border-top-color', colors.inactiveTab);
        await expect(item).toHaveCSS('border-bottom-width', '0px');
        for (const edge of ['left', 'right']) {
          await expect(item).toHaveCSS(`border-top-${edge}-radius`, '8px');
          await expect(item).toHaveCSS(`border-bottom-${edge}-radius`, '0px');
        }
        const inset = await item.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const strip = element.closest('[role="tablist"]')!.getBoundingClientRect();
          return { top: box.top - strip.top, bottom: strip.bottom - box.bottom };
        });
        expect(inset.top).toBe(3);
        expect(inset.bottom).toBe(0);
      }
      await expect(tabs.locator('.mar-tab-strip-separator')).toHaveCSS(
        'background-color',
        colors.divider
      );
      const genericItems = page.locator('#generic-tabs-tablist .mar-tab-strip-item');
      await expect(genericItems).toHaveCount(3);
      await expect(genericItems.first()).toHaveCSS('border-top-color', colors.inactiveTab);
      await expect(genericItems.nth(1)).toHaveCSS('border-top-color', colors.inactiveTab);
      await expect(aside).toHaveCSS('background-color', colors.panel);
      await expect(session.locator('..')).toHaveCSS('background-color', colors.selectedTab);
      await expect(aside.locator('.workbench-aside-header')).toHaveCSS(
        'background-color',
        'rgba(0, 0, 0, 0)'
      );
      await expect(tabs.getByRole('tab', { name: 'Files' }).locator('..')).toHaveCSS(
        'background-color',
        colors.inactiveTab
      );
      await expect(tabs.getByRole('tab', { name: 'Files' })).toHaveCSS('color', colors.secondary);
      const activity = session.locator('.workbench-aside-activity');
      const dot = activity.locator('i');
      await expect(dot).toBeVisible();
      await expect(dot).toHaveCSS('background-color', colors.success);
      await expect(activity).toHaveCSS('overflow', 'visible');
      const marker = await dot.evaluate((element) => {
        const style = getComputedStyle(element);
        return { shadow: style.boxShadow, animation: style.animationName };
      });
      expect(marker).toEqual({ shadow: 'none', animation: 'none' });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(dot).toHaveCSS('animation-name', 'none');
      await expect(dot).toHaveCSS('background-color', colors.success);
      await expect(dot).toHaveCSS('box-shadow', 'none');
      await session.hover();
      await expect(page.locator('.mar-tooltip:visible')).toContainText(await session.innerText());
      await page.locator('.workbench-aside').screenshot({
        path: test.info().outputPath(`aside-tabs-${language}-${theme}-${width}.png`)
      });
      await tabs.getByRole('tab', { name: 'Files', exact: true }).click();
      const files = tabs.getByRole('tab', { name: 'Files', exact: true });
      await expect(files).toHaveAttribute('aria-selected', 'true');
      await expect(files.locator('..')).toHaveCSS('background-color', colors.selectedTab);
      await expect(session.locator('..')).toHaveCSS('background-color', colors.inactiveTab);
      const nestedTab = aside
        .getByTestId('tool-files')
        .locator('[role="tablist"][aria-label="Nested tabs"] .mar-tab-strip-item');
      await expect(nestedTab).toHaveCount(1);
      await expect(nestedTab).toHaveCSS('border-top-color', colors.inactiveTab);
      await page.locator('.workbench-aside').screenshot({
        path: test.info().outputPath(`aside-tools-${language}-${theme}-${width}.png`)
      });
      await tabs.getByRole('button', { name: /^Close / }).click();
      await expect(session).toHaveCount(0);
    } finally {
      await fixture.close();
    }
  });
}

for (const width of [1280, 390]) {
  test(`MarTabs strip overflow stays compact and navigable at ${width}px`, async ({
    browser,
    browserName
  }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      hasTouch: width < 768,
      isMobile: browserName === 'chromium' && width < 768,
      locale: 'en-US',
      reducedMotion: 'reduce'
    });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.addInitScript(() => {
        localStorage.setItem(
          'mar.locale.v2',
          new URLSearchParams(location.search).get('ui-locale') ?? 'en-US'
        );
      });
      for (const theme of ['light', 'dark', 'custom']) {
        await page.goto(
          `${fixture.url}workbench-aside.html?active-child&long-title=en&theme=${theme}${width < 768 ? '&mobile' : ''}${theme === 'custom' ? '&ui-locale=zh-CN' : ''}`
        );
        const tabs = page.getByRole('tablist', { name: 'Workbench Aside' });
        const host = page.locator('.workbench-aside-tabs .mar-ui-tabs__header');
        const selected = tabs.getByRole('tab', { name: /A long readable/ });
        await expect(selected).toHaveAttribute('aria-selected', 'true');
        await expect(tabs).toHaveCSS('scrollbar-width', 'none');
        expect(
          await tabs.evaluate((el) => (el as HTMLElement).offsetHeight - el.clientHeight)
        ).toBe(0);
        await expect(page.locator('.workbench-aside-header')).toHaveJSProperty(
          'offsetHeight',
          width < 768 ? 34 : 32
        );
        await expect(host).toHaveClass(/can-scroll-previous/);
        const controls = host.locator('.mar-tab-scroll');
        await expect(controls).toHaveCount(2);
        const before = await tabs.evaluate((el) => el.scrollLeft);
        if (width >= 768) {
          await expect(controls.first()).toBeVisible();
          // The add button's expanded hit area must not cover the scroll control.
          expect(
            await controls.last().evaluate((button) => {
              const box = button.getBoundingClientRect();
              return button.contains(
                document.elementFromPoint(box.right - 1, box.y + box.height / 2)
              );
            })
          ).toBe(true);
          await expect(controls.first()).toHaveAccessibleName(
            theme === 'custom' ? '向左浏览标签' : 'Browse previous tabs'
          );
          await controls.first().hover();
          const tooltip = page.locator('[role="tooltip"]:visible');
          await expect(tooltip).toHaveText(
            theme === 'custom' ? '向左浏览标签' : 'Browse previous tabs'
          );
          expect(
            await controls.first().evaluate((el) => getComputedStyle(el).backgroundColor)
          ).not.toBe('rgba(0, 0, 0, 0)');
          await page.mouse.move(0, 100);
          await page.keyboard.press('Tab');
          await controls.first().focus();
          await expect(tooltip).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(tooltip).toHaveCount(0);
          await expect(controls.first()).toBeFocused();
          await controls.first().click();
          await expect.poll(() => tabs.evaluate((el) => el.scrollLeft)).toBeLessThan(before);
          await expect(selected).toHaveAttribute('aria-selected', 'true');
          await expect(controls.last()).toBeEnabled();
          await page.mouse.move(0, 100);
          await page.keyboard.press('Tab');
          await controls.last().focus();
          await expect(tooltip).toHaveText(
            theme === 'custom' ? '向右浏览标签' : 'Browse next tabs'
          );
          await controls.last().click();
          await expect.poll(() => tabs.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
        } else {
          await expect(controls.first()).toBeHidden();
          await expect(controls.last()).toBeHidden();
          await expect(tabs).toHaveCSS('mask-image', /linear-gradient/);
          const box = await tabs.boundingBox();
          if (box === null) throw new Error('Tab strip is missing');
          if (browserName === 'chromium') {
            const cdp = await context.newCDPSession(page);
            // TouchEnd starts inertia. Finish the swipe before testing keyboard reveal and resize.
            const swipe = await tabs.evaluateHandle((list) => ({
              finished: new Promise<void>((resolve) =>
                list.addEventListener('scrollend', () => resolve(), { once: true })
              )
            }));
            try {
              const y = box.y + box.height / 2;
              const x = box.x + box.width * 0.2;
              await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchStart',
                touchPoints: [{ x, y }]
              });
              for (let step = 1; step <= 8; step++) {
                await cdp.send('Input.dispatchTouchEvent', {
                  type: 'touchMove',
                  touchPoints: [{ x: x + (box.width * 0.6 * step) / 8, y }]
                });
              }
              await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
              await swipe.evaluate((state) => state.finished);
            } finally {
              await swipe.dispose();
              await cdp.detach();
            }
          } else {
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.wheel(-box.width / 2, 0);
          }
          await expect.poll(() => tabs.evaluate((el) => el.scrollLeft)).toBeLessThan(before);
        }
        await page.locator('.workbench-aside-header').screenshot({
          path: test.info().outputPath(`tab-overflow-idle-${width}-${theme}.png`)
        });
        await selected.focus();
        await page.keyboard.press('Home');
        await expect(tabs.getByRole('tab', { name: 'Files', exact: true })).toBeFocused();
        await page.keyboard.press('End');
        await expect(selected).toBeFocused();
        await expect(selected).toHaveAttribute('aria-selected', 'true');
        if (width >= 768) {
          await page.locator('.workbench-aside').evaluate((el) => (el.style.width = '800px'));
          await expect(controls.first()).toBeHidden();
          await page.locator('.workbench-aside').evaluate((el) => (el.style.width = '240px'));
          await expect(controls.first()).toBeVisible();
        } else await page.setViewportSize({ width: 320, height: 900 });
        await expect
          .poll(() =>
            selected.evaluate((el) => {
              const item = el.closest('.mar-tab-strip-item')!.getBoundingClientRect();
              const viewport = el.closest('[role="tablist"]')!.getBoundingClientRect();
              return item.left >= viewport.left - 1 && item.right <= viewport.right + 1;
            })
          )
          .toBe(true);
        await page.locator('.workbench-aside-header').screenshot({
          path: test.info().outputPath(`tab-overflow-${width}-${theme}.png`)
        });
        if (width < 768) await page.setViewportSize({ width, height: 900 });
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await fixture.close();
    }
  });
}

test('Aside uses shared tabs for tool, session and stable Terminal surfaces', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  try {
    await page.goto(`${fixture.url}workbench-aside.html`);
    const tabs = page.getByRole('tablist', { name: 'Workbench Aside' });
    await expect(tabs.locator('.mar-tab-strip-separator')).toHaveCount(1);
    await expect(tabs.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true');
    const files = page.getByTestId('tool-files');
    const search = page.getByTestId('tool-search');
    await expect(files).toContainText('Tool files');
    await files.getByLabel('Inspector draft').fill('unsaved edit');
    const childIds = await tabs.getByRole('tab', { name: 'Child' }).evaluate((el) => ({
      id: el.id,
      controls: el.getAttribute('aria-controls')
    }));
    await tabs.getByRole('tab', { name: 'Child' }).click();
    await expect(page.locator('#session')).toHaveText('Session child');
    await page.getByRole('button', { name: addAsideLabel }).click();
    await page.getByRole('menuitem', { name: 'Terminal', exact: true }).click();
    await expect(page.locator('#terminal')).toBeVisible();
    await expect(page.locator('#terminal')).toHaveAttribute('data-mounts', '1');
    for (const tab of await tabs.getByRole('tab').all()) {
      expect(
        await tab.evaluate((el) => {
          const panel = document.getElementById(el.getAttribute('aria-controls') ?? '');
          return Boolean(
            el.id &&
            panel?.getAttribute('role') === 'tabpanel' &&
            panel.getAttribute('aria-labelledby') === el.id
          );
        })
      ).toBe(true);
    }
    await tabs.getByRole('tab', { name: 'Search' }).click();
    await expect(search).toHaveAttribute('data-mounts', '1');
    await expect(page.locator('#terminal')).toBeHidden();
    await tabs.getByRole('tab', { name: 'Files' }).click();
    await expect(files.getByLabel('Inspector draft')).toHaveValue('unsaved edit');
    await expect(files).toHaveAttribute('data-mounts', '1');
    expect(
      await tabs.getByRole('tab', { name: 'Child' }).evaluate((el) => ({
        id: el.id,
        controls: el.getAttribute('aria-controls')
      }))
    ).toEqual(childIds);
    await tabs.getByRole('tab', { name: 'Terminal' }).click();
    await expect(page.locator('#terminal')).toHaveAttribute('data-mounts', '1');
    await tabs.getByRole('button', { name: 'Close Child' }).click();
    await expect(tabs.getByRole('tab', { name: 'Child' })).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});

test('MarTabs strip skips disabled tabs and exposes close intent independently', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  try {
    await page.goto(`${fixture.url}workbench-aside.html`);
    const tabs = page.getByRole('tablist', { name: 'Generic tabs' });
    await tabs.getByRole('tab', { name: 'One' }).focus();
    await page.keyboard.press('Alt+ArrowRight');
    await expect(tabs.getByRole('tab', { name: 'One' })).toBeFocused();
    await expect(page.locator('#activations')).toHaveText('0');
    await page.keyboard.press('ArrowRight');
    await expect(tabs.getByRole('tab', { name: 'Last' })).toBeFocused();
    await expect(tabs.getByRole('tab', { name: 'One' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#activations')).toHaveText('0');
    await page.keyboard.press('Enter');
    await expect(tabs.getByRole('tab', { name: 'Last' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#activations')).toHaveText('1');
    await page.keyboard.press('Home');
    await expect(tabs.getByRole('tab', { name: 'One' })).toBeFocused();
    await expect(tabs.getByRole('tab', { name: 'Last' })).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Space');
    await expect(tabs.getByRole('tab', { name: 'One' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#activations')).toHaveText('2');
    await tabs.getByRole('button', { name: 'Close Last' }).click();
    await expect(page.locator('#closed')).toHaveText('c');
    await expect(tabs.getByRole('tab', { name: 'One' })).toHaveAttribute('aria-selected', 'true');
  } finally {
    await fixture.close();
  }
});

test('MarTabs strip links external panels and distinguishes activation from selection', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  try {
    await page.goto(`${fixture.url}workbench-aside.html?unselected`);
    const strip = page.getByRole('tablist', { name: 'Generic tabs' });
    const one = strip.getByRole('tab', { name: 'One' });
    await expect(one).toHaveAttribute('tabindex', '0');
    await expect(strip.getByRole('tab', { selected: true })).toHaveCount(0);
    await expect(page.getByRole('tabpanel', { name: 'One' })).toHaveCount(0);
    await one.click();
    const panel = page.getByRole('tabpanel', { name: 'One' });
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute('id', (await one.getAttribute('aria-controls'))!);
    await expect(panel).toHaveAttribute('aria-labelledby', (await one.getAttribute('id'))!);
    expect(
      await strip.evaluate((node) => node.closest('.mar-ui-tabs')?.nextElementSibling?.role)
    ).toBe('tabpanel');
    await one.click();
    await expect(page.locator('#activations')).toHaveText('2');
    await expect(page.locator('#changes')).toHaveText('1');
  } finally {
    await fixture.close();
  }
});

test('MarTabs strip keeps the focused tab visible during external selection', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  try {
    await page.goto(`${fixture.url}workbench-aside.html?external-selection`);
    const strip = page.getByRole('tablist', { name: 'Generic tabs' });
    const first = strip.getByRole('tab', { name: 'One' });
    const last = strip.getByRole('tab', { name: 'Last' });
    await first.focus();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await expect(last).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);

    const external = page.getByRole('button', { name: 'Select first externally' });
    await external.evaluate((el: HTMLButtonElement) => el.click()); // Select without moving focus.
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 0.99 });

    await external.focus();
    await expect(first).toHaveAttribute('tabindex', '0');
  } finally {
    await fixture.close();
  }
});

test('An unrelated update preserves the manually scrolled Aside tab strip', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  try {
    await page.goto(`${fixture.url}workbench-aside.html?active-child`);
    const tabs = page.getByRole('tablist', { name: 'Workbench Aside' });
    const child = tabs.getByRole('tab', { name: 'Child' });
    await expect(child).toBeInViewport();
    await tabs.evaluate(async (el) => {
      await document.fonts.ready;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      el.scrollLeft = 0;
    });
    await expect(child).not.toBeInViewport();
    await page
      .getByRole('tablist', { name: 'Generic tabs' })
      .getByRole('tab', { name: 'Last' })
      .click();
    await expect(page.locator('#changes')).toHaveText('1');
    await expect(child).toHaveAttribute('aria-selected', 'true');
    expect(await tabs.evaluate((el) => el.scrollLeft)).toBe(0);
  } finally {
    await fixture.close();
  }
});

test('restores an overflowed active tab and returns focus after closing it', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  try {
    await page.goto(`${fixture.url}workbench-aside.html?active-child`);
    const tabs = page.getByRole('tablist', { name: 'Workbench Aside' });
    const child = tabs.getByRole('tab', { name: 'Child' });
    await expect(child).toHaveAttribute('aria-selected', 'true');
    expect(await tabs.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect.poll(() => tabs.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await expect
      .poll(() =>
        child.evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          const parent = el.closest('[role=tablist]')!.getBoundingClientRect();
          // Native nearest scrolling rounds offsets while layout edges can be fractional.
          return bounds.left >= parent.left - 1 && bounds.right <= parent.right + 1;
        })
      )
      .toBe(true);
    const close = tabs.getByRole('button', { name: 'Close Child' });
    await close.focus();
    await page.keyboard.press('Enter');
    await expect(child).toHaveCount(0);
    await expect(tabs.getByRole('tab', { name: 'Files' })).toBeFocused();
  } finally {
    await fixture.close();
  }
});

test('Aside tool tabs keep balanced label spacing on touch screens', async ({ browser }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/workbench-aside.html');
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    for (const language of ['en', 'zh']) {
      for (const theme of ['light', 'dark']) {
        await page.goto(
          `${fixture.url}workbench-aside.html?mobile&lang=${language}&theme=${theme}`
        );
        const tabs = page.getByRole('tablist', { name: 'Workbench Aside' });
        await expect(tabs.getByRole('tab')).toHaveCount(5);
        for (const width of [320, 390, 430]) {
          await page.setViewportSize({ width, height: 844 });
          const back = page.locator('.workbench-aside-back');
          const headerGeometry = await back.evaluate((element) => {
            const button = element.getBoundingClientRect();
            const icon = element.querySelector('svg')!.getBoundingClientRect();
            const tabs = element
              .parentElement!.querySelector('[role="tablist"]')!
              .getBoundingClientRect();
            const x = button.left + button.width / 2;
            const y = button.top + button.height / 2;
            const hits = (offset: number) => [
              element.contains(document.elementFromPoint(x + offset, y)),
              element.contains(document.elementFromPoint(x, y + offset))
            ];
            return {
              button: { width: button.width, height: button.height, right: button.right },
              inside: [...hits(-16), ...hits(15)],
              outside: [...hits(-17), ...hits(16)],
              icon: { left: icon.left, right: icon.right },
              tabsLeft: tabs.left
            };
          });
          expect(headerGeometry.button.width).toBe(28);
          expect(headerGeometry.button.height).toBe(28);
          expect(headerGeometry.inside).toEqual([true, true, true, true]);
          expect(headerGeometry.outside).toEqual([false, false, false, false]);
          expect(headerGeometry.tabsLeft).toBeGreaterThan(headerGeometry.button.right);
          expect(headerGeometry.icon.right).toBeLessThanOrEqual(headerGeometry.button.right);
          await expect(tabs.getByRole('tab').first()).toHaveCSS('font-size', '13px');
          await expect(tabs.getByRole('tab').last()).toHaveCSS('font-size', '13px');
          const spacing = await tabs.getByRole('tab').evaluateAll((elements) =>
            elements.flatMap((element) => {
              const item = element.closest('.mar-tab-strip-item')!;
              if (item.querySelector('.mar-tab-strip-close')) return [];
              const bounds = item.getBoundingClientRect();
              const label = element.lastElementChild!.getBoundingClientRect();
              return [
                {
                  label: element.textContent,
                  left: label.left - bounds.left,
                  right: bounds.right - label.right
                }
              ];
            })
          );
          expect(spacing).toHaveLength(4);
          for (const { label, left, right } of spacing) {
            expect(
              Math.abs(left - right),
              `${label} at ${width}px (${language}, ${theme})`
            ).toBeLessThanOrEqual(0.5);
          }
        }
        const terminalLabel = language === 'zh' ? '终端' : 'Terminal';
        await page.getByRole('button', { name: addAsideLabel }).tap();
        await page.getByRole('menuitem', { name: terminalLabel, exact: true }).tap();
        await expect(tabs.getByRole('tab', { name: terminalLabel, exact: true })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        await expect(page.locator('#terminal')).toBeVisible();
        await tabs.getByRole('button', { name: 'Close Child' }).tap();
        await expect(tabs.getByRole('tab', { name: 'Child', exact: true })).toHaveCount(0);
        await page
          .locator('.workbench-aside-header')
          .screenshot({ path: test.info().outputPath(`aside-spacing-${language}-${theme}.png`) });
      }
    }
  } finally {
    await context.close();
    await fixture.close();
  }
});
