import { fixture } from './support/visual-alignment-fixture.js';
import { expect, test } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

test('Workspace dropdown reveals only the clipped part of a composite menu item', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const longName = `Workspace two — ${'long workspace name '.repeat(12).trimEnd()}`;
  const query = new URLSearchParams({
    locale: 'en-US',
    placement: 'header',
    layout: 'dynamic',
    'long-menu-label': longName
  });
  await page.goto(`${fixture.url}workspace-tabs.html?${query}`);
  const trigger = page.getByRole('button', { name: 'All open workspaces', exact: true });
  await trigger.click();
  const menu = page.getByRole('menu');
  const longItem = menu.getByRole('menuitem', { name: /^Workspace two/u });
  const shortItem = menu.getByRole('menuitem', { name: /^Workspace three/u });
  const tooltip = page.getByRole('tooltip');
  await expect(longItem).toHaveAccessibleName(`${longName} Medium Node display`);
  await expect
    .poll(() =>
      longItem
        .getByText(longName, { exact: true })
        .evaluate((label) => label.scrollWidth > label.clientWidth)
    )
    .toBe(true);
  await longItem.hover();
  await expect(tooltip).toHaveText(longName);
  await shortItem.hover();
  await expect(tooltip).toBeHidden();

  await page.mouse.move(0, 0);
  await page.keyboard.press('Escape');
  await trigger.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(longItem).toBeFocused();
  await expect(tooltip).toHaveText(longName);
  await longItem.press('Enter');
  await expect(menu).toBeHidden();
  await expect(tooltip).toBeHidden();
  await expect(page.getByRole('tab', { name: longName, exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
});
test('Workspace dropdown reveals nested clipped node labels', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const nodeName = `Node — ${'long node name '.repeat(20).trimEnd()}`;
  const query = new URLSearchParams({
    locale: 'en-US',
    placement: 'header',
    layout: 'dynamic',
    'long-menu-node': nodeName
  });
  await page.goto(`${fixture.url}workspace-tabs.html?${query}`);
  const trigger = page.getByRole('button', { name: 'All open workspaces', exact: true });
  const menu = page.getByRole('menu');
  const tooltip = page.getByRole('tooltip');
  await trigger.press('ArrowDown');

  for (const name of ['Workspace one', 'Workspace two']) {
    const item = menu.getByRole('menuitem', { name: `${name} ${nodeName}`, exact: true });
    await expect(item).toBeFocused();
    await expect
      .poll(() =>
        item
          .getByText(nodeName, { exact: true })
          .evaluate((label) => label.scrollWidth > label.clientWidth)
      )
      .toBe(true);
    await expect(tooltip).toHaveText(nodeName);
    await expect(item).not.toHaveAttribute('aria-describedby');
    await page.keyboard.press('ArrowDown');
  }

  const direct = menu.getByRole('menuitem', { name: /^Workspace one/u });
  await direct.getByText(nodeName, { exact: true }).hover();
  await expect(tooltip).toHaveText('Peer-to-peer connection available (Private network IPv4 UDP)');
});
test('Workspace Tab context menu fits its short commands without an anchor arrow', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto(
    `${fixture.url}workspace-tabs.html?locale=zh-CN&placement=header&layout=dynamic&theme=dark`
  );
  const tab = page.getByRole('tab', { name: 'Workspace one', exact: true });
  await tab.click({ button: 'right' });
  const menu = page.getByRole('menu');
  const unpin = menu.getByRole('menuitem', { name: '取消固定', exact: true });
  await expect(unpin).toBeVisible();
  await expect(unpin.locator('[data-mar-icon="pin-off"]')).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '关闭' })).toBeDisabled();
  await expect(menu).not.toHaveAttribute('data-arrow');
  const { width, rootFontSize, rowsFit } = await menu.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return {
      width: bounds.width,
      rootFontSize: parseFloat(getComputedStyle(document.documentElement).fontSize),
      rowsFit: [...element.querySelectorAll('[role=menuitem]')].every((item) => {
        const row = item.getBoundingClientRect();
        return (
          Math.abs(row.left - bounds.left - 6) < 0.5 && Math.abs(bounds.right - row.right - 6) < 0.5
        );
      })
    };
  });
  expect(width).toBeLessThan(10 * rootFontSize);
  expect(rowsFit).toBe(true);
  await menu.screenshot({ path: testInfo.outputPath('workspace-tab-context-menu.png') });
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  const ordinary = page.getByRole('tab', { name: 'Workspace three', exact: true });
  await ordinary.scrollIntoViewIfNeeded();
  await expect(ordinary).toBeInViewport({ ratio: 0.99 });
  await ordinary.click({ button: 'right' });
  const pin = menu.getByRole('menuitem', { name: '固定', exact: true });
  await expect(pin.locator('[data-mar-icon="pin"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
});
for (const theme of ['daylight', 'dark']) {
  test(`Workspace pinned and ordinary tabs scroll together and preserve keyboard focus: ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 850 });
    for (const placement of ['header', 'body']) {
      await page.goto(
        `${fixture.url}workspace-tabs.html?locale=en-US&layout=boundary&placement=${placement}&theme=${theme}`
      );
      if (theme === 'dark') await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      else await expect(page.locator('html')).not.toHaveAttribute('data-theme');
      const list = page.getByRole('tablist');
      const previous = page.getByRole('button', { name: 'Browse previous workspace tabs' });
      const next = page.getByRole('button', { name: 'Browse next workspace tabs' });
      const pin = list.getByRole('button', { name: 'Unpin Workspace two' });
      const tab = list.getByRole('tab', { name: 'Workspace three', exact: true });
      const positions = () =>
        list.evaluate((element) => ({
          scrollLeft: element.scrollLeft,
          left: [...element.querySelectorAll('[role="tab"]')].map(
            (tab) => tab.getBoundingClientRect().left
          )
        }));
      await expect(next).toBeEnabled();
      await expect(previous).toBeDisabled();
      const start = await positions();
      await list.hover();
      await page.mouse.wheel(52, 0);
      await expect.poll(() => list.evaluate((element) => element.scrollLeft)).toBeGreaterThan(20);
      const scrolled = await positions();
      for (const [index, left] of scrolled.left.entries()) {
        expect(start.left[index]! - left).toBeCloseTo(scrolled.scrollLeft - start.scrollLeft, 0);
      }
      await expect(pin).toHaveCSS('opacity', '1');
      await list.screenshot({ path: testInfo.outputPath(`${placement}-scrolled.png`) });
      await previous.click();
      await expect(previous).toBeDisabled();

      await page.locator('main').evaluate((element) => {
        element.style.maxWidth = '440px';
      });
      await expect(tab).not.toBeInViewport({ ratio: 0.99 });
      await pin.focus();
      await page.keyboard.press('Tab');
      await expect(tab).toBeFocused();
      await expect(tab).toBeInViewport({ ratio: 0.99 });
      await expect(tab).toHaveAttribute('aria-selected', 'false');
      await page.keyboard.press('Tab');
      await expect(list.getByRole('button', { name: 'Close Workspace three' })).toBeFocused();
      await expect(tab).toHaveAttribute('aria-selected', 'false');
      await page.keyboard.press('Shift+Tab');
      await expect(tab).toBeFocused();
      await tab.press('Enter');
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      const focus = await tab.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          visible: element.matches(':focus-visible'),
          width: parseFloat(style.outlineWidth),
          offset: parseFloat(style.outlineOffset),
          color: style.outlineColor
        };
      });
      expect(focus.visible).toBe(true);
      expect(focus.color).toBe(theme === 'daylight' ? 'rgb(23, 78, 158)' : 'rgb(117, 183, 255)');
      expect(focus.width).toBeGreaterThan(0);
      expect(focus.offset + focus.width).toBeLessThanOrEqual(0);
      await list.screenshot({
        path: testInfo.outputPath(`${placement}-focus.png`),
        animations: 'disabled'
      });
    }
  });
}
for (const [placement, width] of [
  ['header', 1280],
  ['body', 390]
] as const) {
  test(`Workspace tab actions keep the same icon, padding and transparent hover: ${placement}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}workspace-tabs.html?layout=boundary&placement=${placement}`);
    for (const [id, selector] of [
      ['workspace-3', '.tab-close'],
      ['workspace-2', '.tab-pin']
    ] as const) {
      const tab = page.locator(`[data-tab-id="node-1:${id}"]`);
      const action = tab.locator(selector);
      // Fine pointers reveal the inactive close button by hovering its parent tab first.
      await tab.hover();
      await action.hover();
      await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(action).toHaveCSS('width', '24px');
      await expect(action).toHaveCSS('height', '24px');
      await expect(action).toHaveCSS('padding', '2px');
      await expect(action.locator('svg')).toHaveCSS('width', '14px');
      await expect(action.locator('svg')).toHaveCSS('height', '14px');
      await page.keyboard.press('Tab');
      await action.focus();
      await expect(action).toHaveCSS('outline-style', 'solid');
      await expect(action).toHaveCSS('outline-offset', '-2px');
      // Hit the padding, outside the glyph, without activating the tab beneath it.
      await action.click({ position: { x: 1, y: 12 } });
      if (selector === '.tab-close') await expect(tab).toHaveCount(0);
      else await expect(tab.locator('.tab-close')).toHaveCount(1);
      await expect(page.getByRole('tab', { selected: true })).toHaveText(/Workspace one/);
    }
  });

  test(`Workspace tab selection stays distinct from keyboard focus: ${placement}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ forcedColors: 'active' });
    await page.goto(`${fixture.url}workspace-tabs.html?layout=boundary&placement=${placement}`);
    const list = page.getByRole('tablist');
    const first = list.getByRole('tab', { name: 'Workspace one', exact: true });
    const second = list.getByRole('tab', { name: 'Workspace two', exact: true });
    await second.focus();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect(second).toHaveAttribute('aria-selected', 'false');
    await expect(second).toBeFocused();
    await expect(second).not.toHaveCSS('outline-style', 'none');
    const active = list.locator('.workspace-tab.active');
    const forced = await page.evaluate(() => matchMedia('(forced-colors: active)').matches);
    if (forced) await expect(active).toHaveCSS('outline-style', 'solid');
    await list.screenshot({ path: test.info().outputPath('focused-neighbor.png') });
    await second.press('Enter');
    await expect(second).toHaveAttribute('aria-selected', 'true');
    await expect(first).toHaveAttribute('aria-selected', 'false');
    await first.focus();
    await expect(active).toContainText('Workspace two');
    if (forced) await expect(active).toHaveCSS('outline-style', 'solid');
    await list.screenshot({ path: test.info().outputPath('committed-tab.png') });
  });

  test(`Workspace tabs fade only at scrollable edges: ${placement}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}workspace-tabs.html?layout=boundary&placement=${placement}`);
    const list = page.getByRole('tablist');
    const edges = () =>
      list.evaluate((el) => {
        const style = getComputedStyle(el);
        return ['left', 'right'].map(
          (side) =>
            style.maskImage !== 'none' && parseFloat(style.getPropertyValue(`--fade-${side}`)) > 0
        );
      });
    await expect.poll(edges).toEqual([false, true]);
    await list.evaluate((el) => {
      el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
    });
    await expect.poll(edges).toEqual([true, true]);
    // A fully visible tab can still sit underneath the fade. Focus must reveal its outline.
    const third = list.getByRole('tab').nth(2);
    await third.evaluate((tab) => {
      const strip = tab.closest('[role="tablist"]')!;
      strip.scrollLeft += tab.getBoundingClientRect().left - strip.getBoundingClientRect().left - 3;
      tab.focus({ preventScroll: true });
    });
    await expect
      .poll(() =>
        third.evaluate((tab) => {
          const strip = tab.closest('[role="tablist"]')!;
          return tab.getBoundingClientRect().left - strip.getBoundingClientRect().left;
        })
      )
      .toBeGreaterThanOrEqual(15);
    await list.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    await expect.poll(edges).toEqual([true, false]);
    await page.goto(`${fixture.url}workspace-tabs.html?tab-count=1&placement=${placement}`);
    await expect(list).toHaveCSS('mask-image', 'none');
  });

  test(`Workspace background updates do not scroll back to an offscreen active tab: ${placement}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&layout=boundary&placement=${placement}`
    );
    const list = page.getByRole('tablist');
    const active = list.getByRole('tab', { name: 'Workspace one', exact: true });
    await expect(active).toBeInViewport({ ratio: 0.99 });
    const tabWidth = () => active.evaluate((element) => element.getBoundingClientRect().width);
    const initialWidth = await tabWidth();
    const browsingOffset = await list.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
      return element.scrollLeft;
    });
    await expect(active).not.toBeInViewport();
    const offsetAfterLayout = () =>
      list.evaluate(async (element) => {
        // Let resize notifications and any resulting scroll render before checking the offset.
        for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
        return element.scrollLeft;
      });
    await page.getByRole('button', { name: 'Toggle status', exact: true }).click();
    await expect.poll(tabWidth).toBeGreaterThan(initialWidth);
    expect(await offsetAfterLayout()).toBeCloseTo(browsingOffset, 0);

    await page.getByRole('button', { name: 'Remember session', exact: true }).click();
    expect(await offsetAfterLayout()).toBeCloseTo(browsingOffset, 0);
    await expect(active).not.toBeInViewport();
    await expect(active).toHaveAttribute('aria-selected', 'true');
    if (placement === 'header') {
      await page.getByRole('button', { name: 'All open workspaces' }).click();
      await page.getByRole('menuitem', { name: /^Workspace one\b/u }).click();
      await expect(active).toBeInViewport({ ratio: 0.99 });
    }
  });
}
test('Compact Workspace tab More uses the shared icon hover treatment without a divider', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 560, height: 844 });
  for (const theme of ['dark', 'daylight']) {
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&layout=boundary&theme=${theme}`
    );
    const more = page.getByRole('button', { name: 'More workspace tab actions' });
    const strip = page.locator('.workspace-tab-strip');
    await expect(more).toHaveCSS('width', '32px');
    await expect(more).toHaveCSS('border-left-width', '0px');
    const overlay = await more.evaluate((button) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--mar-ui-action-hover-overlay)';
      button.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    await more.hover();
    await expect(more).toHaveCSS('background-color', overlay);
    await expect(more).not.toHaveCSS('border-radius', '0px');
    await more.click();
    const menu = page.getByRole('menu', { name: 'Workspace one' });
    await expect(menu).toHaveCSS('opacity', '1');
    await expect(menu.locator('.mar-ui-dropdown-item--divided')).toHaveCount(0);
    const bounds = (await strip.boundingBox())!;
    const menuBounds = (await menu.boundingBox())!;
    const y = Math.floor(bounds.y);
    await page.screenshot({
      path: testInfo.outputPath(`workspace-tabs-more-${theme}.png`),
      clip: { x: 0, y, width: 560, height: Math.ceil(menuBounds.y + menuBounds.height + 12) - y }
    });
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();
  }
});
test.describe('Mobile Workspace tabs', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('The shared More menu manages a single tab without overflow or activation', async ({
    page
  }, testInfo) => {
    await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&placement=header&tab-count=1`);
    const list = page.getByRole('tablist');
    const tab = list.getByRole('tab', { name: 'Workspace one', exact: true });
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(await list.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

    const more = page.getByRole('button', { name: 'More workspace tab actions', exact: true });
    await expect(more).toBeVisible();
    await more.tap();
    const actions = page.getByRole('menu', { name: 'Workspace one' });
    await expect(actions.getByRole('menuitem')).toHaveText([
      'Pin',
      'Move left',
      'Move right',
      'Close'
    ]);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(actions).toHaveCSS('opacity', '1');
    await page.screenshot({
      path: testInfo.outputPath('workspace-tabs-mobile-more-menu.png'),
      clip: { x: 0, y: 24, width: 390, height: 205 }
    });
    await actions.getByRole('menuitem', { name: 'Pin', exact: true }).click();
    await expect(list.locator('.workspace-tab')).toHaveClass(/pinned/u);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  });

  test('The shared More menu follows the current tab and reorders only that tab', async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&placement=header&layout=dynamic&tab-count=3`
    );
    const list = page.getByRole('tablist');
    const first = list.getByRole('tab', { name: 'Workspace one', exact: true });
    const third = list.getByRole('tab', { name: 'Workspace three', exact: true });
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await third.click();

    await page.getByRole('button', { name: 'More workspace tab actions', exact: true }).click();
    const actions = page.getByRole('menu', { name: 'Workspace three' });
    await expect(actions.getByRole('menuitem', { name: 'Move right', exact: true })).toBeDisabled();
    await actions.getByRole('menuitem', { name: 'Move left', exact: true }).click();
    await expect
      .poll(() =>
        list
          .locator('.workspace-tab')
          .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-tab-id')))
      )
      .toEqual(['node-1:workspace-1', 'node-1:workspace-3', 'node-1:workspace-2']);
    await expect(first).toHaveAttribute('aria-selected', 'false');
    await expect(third).toHaveAttribute('aria-selected', 'true');
  });

  test('Mobile Back dismisses selected tab actions without switching or reordering tabs', async ({
    page
  }) => {
    await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&layout=dynamic&tab-count=3`);
    const list = page.getByRole('tablist');
    const active = list.getByRole('tab', { name: 'Workspace one', exact: true });
    const target = list.getByRole('tab', { name: 'Workspace three', exact: true });
    const initialOrder = await list
      .locator('.workspace-tab')
      .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-tab-id')));
    const initialHistoryLength = await page.evaluate(() => history.length);
    await page.getByRole('button', { name: 'More workspace tab actions', exact: true }).click();
    const actions = page.getByRole('menu', { name: 'Workspace one' });
    await expect(actions).toBeVisible();
    await expect.poll(() => page.evaluate(() => history.length)).toBe(initialHistoryLength + 1);

    await page.evaluate(() => history.back());

    await expect(actions).toBeHidden();
    await expect(active).toHaveAttribute('aria-selected', 'true');
    await expect(target).toHaveAttribute('aria-selected', 'false');
    expect(
      await list
        .locator('.workspace-tab')
        .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-tab-id')))
    ).toEqual(initialOrder);
  });

  test('Right-clicking a mobile tab cancels the native menu and opens its actions without activating it', async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&placement=header&layout=dynamic&tab-count=3`
    );
    await page.evaluate(() => {
      document.addEventListener(
        'contextmenu',
        (event) => {
          (window as unknown as { lastContextMenuEvent: Event }).lastContextMenuEvent = event;
        },
        true
      );
    });
    const active = page.getByRole('tab', { name: 'Workspace one', exact: true });
    const target = page.getByRole('tab', { name: 'Workspace three', exact: true });
    await expect(active).toHaveAttribute('aria-selected', 'true');
    // Finish browsing the strip before opening a point menu that closes on scroll.
    await page.getByRole('tablist').evaluate((list) => {
      list.scrollTo({ left: list.scrollWidth, behavior: 'instant' });
    });
    await expect(target).toBeInViewport({ ratio: 0.99 });
    await target.click({ button: 'right' });
    const actions = page.getByRole('menu', { name: 'Workspace three' });
    await expect(actions).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { lastContextMenuEvent: Event }).lastContextMenuEvent
            .defaultPrevented
      )
    ).toBe(true);
    await expect(active).toHaveAttribute('aria-selected', 'true');
    await expect(target).toHaveAttribute('aria-selected', 'false');
    await page.getByRole('button', { name: 'More workspace tab actions' }).tap();
    await expect(page.getByRole('menu', { name: 'Workspace one' })).toBeVisible();
    await expect(page.getByRole('menu', { name: 'Workspace three' })).toBeHidden();
  });

  test('Scroll pinned and ordinary tabs in the same strip', async ({ page, browserName }) => {
    await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&layout=boundary`);
    const list = page.getByRole('tablist');
    const first = list.getByRole('tab', { name: 'Workspace one', exact: true });
    const last = list.getByRole('tab', { name: 'Workspace 6', exact: true });
    await expect(first).toBeInViewport({ ratio: 0.99 });
    await expect(page.getByRole('button', { name: 'All open workspaces' })).toBeHidden();
    await expect(page.getByRole('button', { name: 'More workspace tab actions' })).toBeVisible();
    const box = (await list.boundingBox())!;
    const x = box.x + box.width * 0.8;
    const y = box.y + box.height / 2;
    if (browserName === 'chromium') {
      const touch = await page.context().newCDPSession(page);
      try {
        await touch.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x, y }]
        });
        for (let step = 1; step <= 8; step++) {
          await touch.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: x - (box.width * 0.6 * step) / 8, y }]
          });
        }
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } finally {
        await touch.detach();
      }
    } else {
      await page.mouse.move(x, y);
      await page.mouse.wheel(box.width * 0.6, 0);
    }
    await expect(first).not.toBeInViewport();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await list.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
    });
    await expect(last).toBeInViewport({ ratio: 0.99 });
    await last.tap();
    await expect(last).toHaveAttribute('aria-selected', 'true');
  });
});
test('Performance details toggle on click without a tooltip or arrow', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  const panel = page.locator('.web-performance-panel');
  const popover = page.locator('.mar-ui-popover').filter({ has: panel });
  await expect(trigger).toHaveCSS('border-top-width', '0px');
  await expect(trigger).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.clock.install();
  await trigger.hover();
  await trigger.focus();
  await page.clock.runFor(1000);
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(trigger).not.toHaveAttribute('title', /.+/);
  await expect(panel).toBeHidden();
  await expect(page.getByRole('tooltip')).toHaveCount(0);

  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(panel).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-controls', (await panel.getAttribute('id'))!);
  await expect(popover).toHaveCSS('border-top-width', '1px');
  await expect(popover).toHaveCSS('box-shadow', / 0px 10px 24px 0px$/);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  expect(await popover.evaluate((element) => getComputedStyle(element, '::before').content)).toBe(
    'none'
  );

  await page.mouse.move(1, 1);
  await page.clock.runFor(400);
  await expect(panel).toBeVisible();
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toBeHidden();
});
test('Performance metrics keep readable values and separate groups rather than cells', async ({
  page
}) => {
  await page.goto(fixture.url + 'visual-alignment.html?performance=1&locale=en-US');
  await page.locator('.web-performance-indicator').click();
  const panel = page.locator('.web-performance-panel');
  await expect(panel).toBeVisible();
  await expect(panel.locator('dd').filter({ hasText: 'P95' })).toHaveText(/ms P95 .* ms max /);
  const groups = panel.locator('dl');
  await expect(groups).toHaveCount(4);
  for (const group of (await groups.all()).slice(1)) {
    await expect(group).toHaveCSS('border-top-width', '1px');
  }
  expect(
    await panel
      .locator('dt, dd')
      .evaluateAll((cells) =>
        cells.every(
          (cell) =>
            getComputedStyle(cell).borderBottomWidth === '0px' &&
            cell.scrollWidth <= cell.clientWidth
        )
      )
  ).toBe(true);
});

test('Performance diagnostics copy uses a compact independent hover surface', async ({
  page
}, testInfo) => {
  await page.addInitScript(() => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        readText: async () => copied,
        writeText: async (text: string) => {
          copied = text;
        }
      }
    });
  });
  for (const [theme, locale, copyName, hoverOverlay] of [
    ['dark', 'zh-CN', '复制详细诊断信息', 'rgba(255, 255, 255, 0.1)'],
    ['daylight', 'en-US', 'Copy detailed diagnostics', 'rgba(0, 95, 214, 0.08)']
  ] as const) {
    await page.goto(
      `${fixture.url}visual-alignment.html?performance=1&theme=${theme}&locale=${locale}`
    );
    const trigger = page.locator('.web-performance-indicator');
    const panel = page.locator('.web-performance-panel');
    const copy = panel.getByRole('button', { name: copyName, exact: true });
    const icon = copy.locator('[data-mar-icon="copy"]');
    // An editable row fill may match the popup background and must not drive icon feedback.
    await page.evaluate(() => {
      const root = document.documentElement;
      root.style.setProperty(
        '--mar-fill-row-hover',
        getComputedStyle(root).getPropertyValue('--mar-control-bg-color-overlay').trim()
      );
    });
    await trigger.hover();
    await expect(trigger).toHaveCSS('background-color', hoverOverlay);
    await trigger.click();
    await expect(copy).toBeVisible();
    const box = (await copy.boundingBox())!;
    const compactSize = await copy.evaluate((element) =>
      parseFloat(getComputedStyle(element).getPropertyValue('--mar-compact-control-size'))
    );
    expect(box.width).toBeCloseTo(compactSize);
    expect(box.height).toBeCloseTo(compactSize);

    const idleColor = await icon.evaluate((element) => getComputedStyle(element).color);
    const transparent = 'rgba(0, 0, 0, 0)';
    await expect(copy).toHaveCSS('background-color', transparent);
    await copy.hover();
    await expect(copy).toHaveCSS('background-color', hoverOverlay);
    await expect(icon).not.toHaveCSS('color', idleColor);
    await expect(icon).toHaveCSS('color', await copy.evaluate((el) => getComputedStyle(el).color));
    await expect(page.getByRole('tooltip')).toHaveText(copyName);
    await panel.screenshot({ path: testInfo.outputPath(`performance-copy-hover-${theme}.png`) });

    await page.mouse.move(box.x - 1, box.y + box.height / 2);
    await expect(copy).toHaveCSS('background-color', transparent);
    await trigger.press('Tab');
    await expect(copy).toBeFocused();
    await expect(copy).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Enter');
    const clipboardText = () => page.evaluate(() => navigator.clipboard.readText());
    await expect.poll(clipboardText).not.toBe('');
    expect(JSON.parse(await clipboardText())).toMatchObject({
      snapshot: expect.any(Object),
      longTasks: expect.any(Array)
    });
  }
});
test('Diagnostic copy delegates once and falls back to a single web report if the host fails', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  await page.evaluate(() => {
    const record = (key: string, text: string) => sessionStorage.setItem(key, text);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => record('pageReport', text) }
    });
    Object.defineProperty(window, 'marDesktop', {
      value: {
        version: 1,
        platform: 'win32',
        overlay() {},
        appearance() {},
        copyPerformanceReport: async (text: string) => {
          if (sessionStorage.getItem('hostReport')) throw new Error('unavailable');
          record('hostReport', text);
          return true;
        }
      }
    });
  });
  await page.locator('.web-performance-indicator').click();
  const copy = page.locator('.web-performance-panel [data-performance-copy]');
  await copy.click();
  await expect.poll(() => page.evaluate(() => !!sessionStorage.getItem('hostReport'))).toBe(true);
  expect(await page.evaluate(() => sessionStorage.getItem('pageReport'))).toBeNull();
  await copy.press('Enter');
  await expect.poll(() => page.evaluate(() => !!sessionStorage.getItem('pageReport'))).toBe(true);
  for (const key of ['hostReport', 'pageReport']) {
    const data = await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)!), key);
    expect(data.snapshot).toBeDefined();
    expect(data.desktop).toBeUndefined();
  }
});
test('Performance popup stays beside the trigger near the viewport edge', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1000, height: 750 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  await trigger.evaluate((element) => {
    element.style.cssText = 'position: fixed; left: 12px; bottom: 8px; width: 32px; height: 24px';
  });
  const popup = page
    .locator('.mar-ui-popover')
    .filter({ has: page.locator('.web-performance-panel') });
  await trigger.click();
  await expect(popup).toHaveAttribute('data-side', 'right');
  const target = (await trigger.boundingBox())!;
  const panel = (await popup.boundingBox())!;
  expect(panel.x).toBeGreaterThan(target.x + target.width);
  expect(Math.abs(panel.y + panel.height - target.y - target.height)).toBeLessThan(1);
  await expect(popup).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    clip: { ...panel, x: panel.x - 12, width: panel.width + 12 },
    path: testInfo.outputPath('performance-popup-corner.png')
  });
});
test('Escape from the performance details returns focus without reopening the panel', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  const panel = page.locator('.web-performance-panel');
  await trigger.press('Enter');
  await expect(panel).toBeVisible();
  await trigger.press('Tab');
  await expect(panel.getByRole('button')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.press('Space');
  await expect(panel).toBeVisible();
  await trigger.press('Escape');
  await expect(panel).toBeHidden();
});
test('Escape from pointer-opened performance details returns quietly to its trigger', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  const panel = page.locator('.web-performance-panel');
  for (const enterPanel of [false, true]) {
    await trigger.click();
    await expect(panel).toBeVisible();
    if (enterPanel) {
      // Move focus with a real pointer without activating the copy action.
      await panel.getByRole('button').hover();
      await page.mouse.down();
      await page.mouse.move(0, 0);
      await page.mouse.up();
      await expect(panel.getByRole('button')).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveCSS('outline-style', 'none');
  }
  await page.keyboard.press('Space');
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Enter');
  await expect(panel).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button')).toBeFocused();
  await expect(panel.getByRole('button')).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveCSS('outline-style', 'solid');
});
test('An outside click dismisses performance details without stealing focus', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  const panel = page.locator('.web-performance-panel');
  const outside = page.locator('.activity-center-trigger');
  await trigger.click();
  await expect(panel).toBeVisible();
  await outside.focus();
  await expect(panel).toBeVisible();
  await outside.click();
  await expect(panel).toBeHidden();
  await expect(outside).toHaveAttribute('aria-expanded', 'true');
  await expect(outside).toBeFocused();
});
for (const theme of ['daylight', 'dark']) {
  for (const width of [390, 767, 768, 1280]) {
    test(`Session performance clears the final row and keeps compact bottom spacing: ${theme}, ${width}px`, async ({
      browser
    }, testInfo) => {
      const context = await browser.newContext({
        viewport: { width, height: 700 },
        isMobile: width < 768,
        hasTouch: width < 768
      });
      try {
        const page = await context.newPage();
        await page.goto(`${fixture.url}visual-alignment.html?session-performance=1&theme=${theme}`);
        const info = page.locator('.session-performance-info');
        await expect(info).toBeVisible();
        await page.locator('.conversation-scroll').evaluate(async (element) => {
          const scroll = element as HTMLElement;
          const maxScroll = scroll.scrollHeight - scroll.clientHeight;
          if (scroll.scrollTop === maxScroll) return;
          await new Promise<void>((resolve) => {
            scroll.addEventListener('scroll', () => resolve(), { once: true });
            scroll.scrollTop = maxScroll;
          });
        });
        const geometry = await page.evaluate(() => {
          const region = document.querySelector('.conversation-scroll-region')!;
          const status = document.querySelector('.conversation-status')!;
          const info = document.querySelector('.session-performance-info')!;
          const lastRow = document.querySelector('[data-testid="last-row"]')!;
          const regionBox = region.getBoundingClientRect();
          const statusBox = status.getBoundingClientRect();
          const infoBox = info.getBoundingClientRect();
          return {
            bottomGap: regionBox.bottom - statusBox.bottom,
            infoTopGap: infoBox.top - statusBox.top,
            infoBottomGap: statusBox.bottom - infoBox.bottom,
            infoTop: infoBox.top,
            lastRowBottom: lastRow.getBoundingClientRect().bottom,
            rootFontSize: Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
          };
        });
        expect(geometry.bottomGap).toBeGreaterThanOrEqual(0);
        expect(geometry.bottomGap).toBeCloseTo(geometry.rootFontSize * 0.25, 1);
        expect(geometry.infoTopGap).toBeGreaterThanOrEqual(0);
        expect(geometry.infoBottomGap).toBeGreaterThanOrEqual(0);
        if (width < 768) expect(geometry.lastRowBottom).toBeLessThanOrEqual(geometry.infoTop);
        if (width < 768) await info.tap();
        else await info.focus();
        await expect(page.locator('.mar-tooltip:visible')).toContainText('420 ms');
        await expect(page.locator('.mar-tooltip:visible')).toContainText('42.0');
        const hintBox = (await page.locator('.mar-tooltip:visible').boundingBox())!;
        expect(hintBox.x).toBeGreaterThanOrEqual(0);
        expect(hintBox.x + hintBox.width).toBeLessThanOrEqual(width);
        expect(hintBox.y).toBeGreaterThanOrEqual(0);
        expect(hintBox.y + hintBox.height).toBeLessThanOrEqual(700);
        await page.screenshot({ path: testInfo.outputPath('session-performance-hint.png') });
        if (width >= 768) {
          const hint = page.locator('.mar-tooltip:visible');
          for (const key of ['Enter', 'Space']) {
            await page.keyboard.press('Escape');
            await expect(hint).toBeHidden();
            await expect(info).toBeFocused();
            await page.keyboard.press(key);
            await expect(hint).toContainText('420 ms');
            await expect(info).toBeFocused();
          }
          await page.keyboard.press('Tab');
          await expect(info).not.toBeFocused();
          await expect(hint).toBeHidden();
          await info.hover();
          await expect(hint).toContainText('420 ms');
          await page.mouse.down();
          expect(await hint.isVisible()).toBe(true);
          await page.mouse.up();
          await info.click();
          await expect(hint).toContainText('420 ms');
          await page.mouse.move(0, 0);
          await expect(hint).toBeHidden();
          await info.click();
          await expect(hint).toContainText('42.0');
          await page.keyboard.press('Escape');
          await expect(hint).toBeHidden();
        }
        await page.getByTestId('leave-latest').click();
        // Pausing follow alone doesn't create any distance from the end.
        await page.locator('.conversation-scroll').evaluate((element) => (element.scrollTop = 0));
        const latest = page.locator('.conversation-latest');
        await expect(latest).toBeVisible();
        const latestBox = (await latest.boundingBox())!;
        const raisedInfo = (await info.boundingBox())!;
        expect(raisedInfo.y + raisedInfo.height).toBeLessThanOrEqual(latestBox.y);
        await latest.click();
        await expect(latest).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath('session-performance-position.png') });
        await page.getByTestId('hide-performance').click();
        await expect(info).toHaveCount(0);
        const padding = await page.locator('.conversation-scroll').evaluate((element) => ({
          bottom: Number.parseFloat(getComputedStyle(element).paddingBottom),
          root: Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
        }));
        expect(padding.bottom).toBeCloseTo(padding.root * 0.5, 1);
      } finally {
        await context.close();
      }
    });
  }
}
for (const theme of ['daylight', 'dark']) {
  test(`Notification and template surfaces consume semantic fields without nested glass or horizontal motion: ${theme}`, async ({
    page
  }, testInfo) => {
    await page.goto(`${fixture.url}visual-alignment.html?theme=${theme}`);
    const trigger = page.locator('.activity-center-trigger');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await trigger.click();
    await page.getByRole('tab', { name: 'Recent Runs', exact: true }).click();
    const popover = page.locator('.workbench-activity-popover');
    expect(
      await popover.evaluate((element) => {
        const { right, top } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(right - 2, top + 2));
      })
    ).toBe(false);
    await popover.screenshot({
      path: testInfo.outputPath('recent-sessions.png'),
      animations: 'disabled'
    });
    await page.getByRole('tab', { name: 'Notifications', exact: true }).click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const panel = page.locator('.workbench-activity-panel:visible');
    await expect(panel).toBeVisible();
    await expect(panel).toHaveCSS('backdrop-filter', 'none');
    await page.evaluate(() => {
      document.documentElement.style.setProperty(
        '--mar-control-bg-color-overlay',
        'rgb(30, 45, 60)'
      );
      document.documentElement.style.setProperty('--mar-radius-surface', '13px');
      document.documentElement.style.setProperty('--mar-radius-marker', '2px');
    });
    await expect
      .poll(async () =>
        resolvedColorToHex(
          await popover.evaluate((element) => getComputedStyle(element).backgroundColor)
        )
      )
      .toBe('#1e2d3ceb');
    await expect(page.locator('.workbench-activity-popover')).toHaveCSS('border-radius', '13px');
    await expect(panel).toHaveCSS('border-radius', '13px');
    await expect(panel).toHaveCSS('overflow', 'clip');
    await expect(page.locator('.notification-unread-label')).toHaveCSS('border-radius', '2px');
    await expect(panel).toHaveCSS('opacity', '1');
    await page.screenshot({
      path: testInfo.outputPath('notification-desktop.png'),
      animations: 'disabled'
    });
    await trigger.click();
    await page.getByRole('button', { name: 'View email templates', exact: true }).click();
    const first = page.locator('.template-choice').first();
    const second = page.locator('.template-choice').nth(1);
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    const before = await second.boundingBox();
    await second.hover();
    await expect(second).toHaveCSS('transform', 'none');
    expect((await second.boundingBox())?.x).toBe(before?.x);
    await page.evaluate(() =>
      document.documentElement.style.setProperty('--mar-ui-fill-selection', 'rgb(61, 66, 71)')
    );
    await second.click();
    await expect(second).toHaveCSS('background-color', 'rgb(61, 66, 71)');
    await second.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(second).toHaveCSS('outline-style', 'solid');
  });
}
for (const mobile of [false, true]) {
  test(`Notification long content wraps completely and remains scrollable: mobile=${mobile}`, async ({
    browser
  }, testInfo) => {
    const viewport = mobile ? { width: 320, height: 480 } : { width: 1280, height: 720 };
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
    try {
      const page = await context.newPage();
      await page.goto(
        `${fixture.url}visual-alignment.html?long-notification=1${mobile ? '&mobile=1&theme=daylight' : ''}`
      );
      await page.locator('.activity-center-trigger').click();
      await page.getByRole('tab', { name: 'Notifications', exact: true }).click();
      const panel = page.locator('.workbench-activity-panel:visible');
      const item = panel.locator('.workbench-notification-list > li').first();
      const title = item.locator('strong');
      const message = item.locator('small');
      await expect(message).toContainText('End of notification.');
      const expand = item.locator('.workbench-notification-expand');
      await expect(expand).toHaveAttribute('aria-expanded', 'false');
      await expand.click();
      await expect(expand).toHaveAttribute('aria-expanded', 'true');
      for (const text of [title, message]) {
        const metrics = await text.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const box = element.getBoundingClientRect();
          const lines = [...range.getClientRects()];
          return {
            lines: lines.length,
            width: box.width,
            contentWidth: range.getBoundingClientRect().width,
            allLinesInside: lines.every((line) => {
              const center = line.top + line.height / 2;
              return center >= box.top && center <= box.bottom;
            })
          };
        });
        expect(metrics.lines).toBeGreaterThan(1);
        expect(metrics.contentWidth).toBeLessThanOrEqual(metrics.width + 1);
        expect(metrics.allLinesInside).toBe(true);
      }
      const font = await message.evaluate((element) => ({
        actual: getComputedStyle(element).fontSize,
        expected: getComputedStyle(document.documentElement)
          .getPropertyValue('--mar-font-size-detail')
          .trim()
      }));
      expect(font.actual).toBe(mobile ? '12px' : font.expected);
      const messageBox = (await message.boundingBox())!;
      const time = item.locator('time');
      const timeBox = (await time.boundingBox())!;
      expect(timeBox.y).toBeGreaterThanOrEqual(messageBox.y + messageBox.height);
      const section = panel.locator('.workbench-notification-section');
      await section.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect(time).toBeInViewport();
      const box = (await (mobile ? section : panel).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      await page.screenshot({
        path: testInfo.outputPath('notification-long.png'),
        animations: 'disabled'
      });
      const remove = item.locator('.workbench-notification-delete');
      await remove.scrollIntoViewIfNeeded();
      await expect(remove).toBeInViewport({ ratio: 1 });
      if (mobile) await remove.tap();
      else await remove.click();
      await expect(item).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
}
test('Mobile first touch executes the action and the notification stays within the viewport', async ({
  browser
}, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 700 },
    isMobile: true,
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}visual-alignment.html?mobile=1`);
    await page.locator('.composer-context-button').tap();
    await expect(page.getByTestId('compact-count')).toHaveText('1');
    await page.locator('.activity-center-trigger').tap();
    const panel = page.locator('.workbench-activity-panel:visible');
    await expect(panel).toBeVisible();
    const box = await page.locator('.notification-fixture-drawer').boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(box!.y + box!.height).toBeLessThanOrEqual(700);
    await expect(panel).toHaveCSS('opacity', '1');
    await page.screenshot({
      path: testInfo.outputPath('notification-mobile.png'),
      animations: 'disabled'
    });
  } finally {
    await context.close();
  }
});
