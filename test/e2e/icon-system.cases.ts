import { fixture } from './support/icon-system-fixture.js';
import { expect, test } from '@playwright/test';

test('Resource navigation opens a context menu only on the blank surface', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${fixture.url}icon-system.html?navigation=1&resources=1&locale=en-US`);
  const sidebar = page.locator('aside.workspace-tree');
  const emptyStatus = sidebar.getByRole('status');
  await expect(emptyStatus).toBeVisible();
  const childCanceled = await emptyStatus.evaluate((target) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(childCanceled).toBe(false);
  await expect(sidebar.getByRole('menu')).toBeHidden();
  await sidebar.click({ button: 'right', position: { x: 28, y: 145 } });
  await expect(sidebar.getByRole('menuitem', { name: /refresh workspaces/i })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sidebar.getByRole('menu')).toBeHidden();
  await expect(sidebar).toBeFocused();
  await sidebar.click({ button: 'right', position: { x: 28, y: 145 } });
  await expect(sidebar.getByRole('menuitem').first()).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('ArrowDown');
  await expect(sidebar.locator('[role="menuitem"]:focus')).toHaveCSS('outline-style', 'solid');
});
for (const dpr of [1, 2, 3]) {
  test.describe(`Action stars DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const theme of ['dark', 'light']) {
      test(`Action star keeps equal brightness and a single linear rotation: ${theme}`, async ({
        page
      }, testInfo) => {
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 900 });
          for (const consumer of ['composer', 'mar-button']) {
            await page.emulateMedia({ reducedMotion: 'no-preference' });
            const composer = consumer === 'composer';
            await page.goto(
              `${fixture.url}icon-system.html?${composer ? 'composer-icons' : 'information-icons'}=1&theme=${theme}`
            );
            const button = composer
              ? page.locator('.composer-send-button')
              : page.getByRole('button', { name: 'Query usage', exact: true });
            await button.click();
            const graphic = button.locator('[data-mar-icon="loading-action"]');
            const owner = graphic;
            await expect(graphic).toBeVisible();
            await expect(button).toBeDisabled();
            await expect(owner).not.toHaveCSS('animation-name', 'none');
            await expect(owner).toHaveCSS('animation-timing-function', 'linear');
            await expect(owner).toHaveCSS('animation-duration', composer ? '1s' : '2s');
            const rotation = await owner.evaluate((element) => {
              const style = getComputedStyle(element);
              return {
                count: element
                  .getAnimations()
                  .filter(
                    (animation) =>
                      animation instanceof CSSAnimation && animation.playState === 'running'
                  ).length,
                origin: style.transformOrigin.split(' ').slice(0, 2).map(Number.parseFloat),
                size: [style.width, style.height].map(Number.parseFloat)
              };
            });
            expect(rotation.count).toBe(1);
            for (const axis of [0, 1]) {
              expect(rotation.origin[axis]).toBeCloseTo(rotation.size[axis]! / 2, 1);
            }
            const star = await graphic.evaluate((element) => {
              const svg = element as SVGSVGElement;
              const bounds = svg.getBBox();
              const style = getComputedStyle(svg);
              const stroke = parseFloat(style.strokeWidth);
              return {
                color: style.color,
                min: Math.min(bounds.x, bounds.y) - stroke / 2,
                max: Math.max(bounds.x + bounds.width, bounds.y + bounds.height) + stroke / 2,
                rays: Array.from(svg.querySelectorAll('path'), (path) => {
                  const ray = getComputedStyle(path);
                  return {
                    opacity: ray.opacity,
                    stroke: ray.stroke,
                    cap: ray.strokeLinecap,
                    animation: ray.animationName,
                    length: path.getTotalLength()
                  };
                })
              };
            });
            expect(star.rays).toHaveLength(8);
            expect(star.min).toBeGreaterThan(0);
            expect(star.max).toBeLessThan(24);
            for (const ray of star.rays) {
              expect(ray.opacity).toBe('1');
              expect(ray.stroke).toBe(star.color);
              expect(ray.cap).toBe('round');
              expect(ray.animation).toBe('none');
              expect(ray.length).toBeGreaterThanOrEqual(4);
              expect(ray.length).toBeLessThanOrEqual(5);
            }
            await button.screenshot({
              path: testInfo.outputPath(`action-star-${consumer}-${theme}-${width}.png`)
            });
            await page.emulateMedia({ reducedMotion: 'reduce' });
            await expect(owner).toHaveCSS('animation-name', 'none');
            await expect(graphic).toBeVisible();
            await expect(button).toBeDisabled();
          }
        }
      });
    }
  });
}
test('Git changes append at the repository boundary and refresh in place', async ({
  page
}, testInfo) => {
  for (const theme of ['light', 'dark']) {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}icon-system.html?git-change-icons=1&many-changes=1&theme=${theme}`
      );
      const changes = page.locator('.current-changes');
      const list = changes.locator('.change-list');
      const entries = changes.locator('.change-entry');
      const marker = list.locator(':scope > .change-append-state');
      const refresh = changes.getByRole('button', { name: 'Refresh Git changes', exact: true });
      await expect(refresh).toHaveCSS('width', width < 768 ? '32px' : '30px');
      await expect(refresh).toHaveCSS('height', width < 768 ? '32px' : '30px');
      await expect(entries).toHaveCount(100);
      await expect(marker).not.toBeInViewport();
      const emptyRepository = changes.locator('[data-repository-path="empty"]');
      await expect(emptyRepository).toHaveCount(1);
      const submoduleTag = emptyRepository
        .locator('.mar-ui-tag')
        .filter({ hasText: /^Submodule$/ });
      await expect(submoduleTag).toHaveCSS(
        'border-top-color',
        theme === 'dark' ? 'rgb(71, 71, 71)' : 'rgb(185, 202, 223)'
      );
      await expect(changes.locator('[data-repository-path="child"]')).toHaveCount(0);
      expect(await changes.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
        true
      );
      for (const count of [200, 300, 400]) {
        await marker.scrollIntoViewIfNeeded();
        await expect(entries).toHaveCount(count);
      }
      await expect(changes.locator('[data-repository-path="child"]')).toHaveCount(1);
      expect(await changes.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await changes.evaluate((element) => {
        element.scrollTop = 0;
      });
      expect(await changes.evaluate((element) => element.scrollTop)).toBe(0);
      await refresh.click();
      await page.getByRole('button', { name: 'Finish Changes refresh', exact: true }).click();
      await expect(entries).toHaveCount(100);
      await expect(marker).not.toBeInViewport();
      for (const count of [200, 300, 400, 450]) {
        await marker.scrollIntoViewIfNeeded();
        await expect(entries).toHaveCount(count);
      }
      await expect(marker).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Load more', exact: true })).toHaveCount(0);

      await changes.evaluate((element) => {
        element.scrollTop = 0;
      });
      expect(await changes.evaluate((element) => element.scrollTop)).toBe(0);
      await refresh.click();
      await expect(refresh).toBeDisabled();
      await expect(refresh).toHaveAttribute('aria-busy', 'true');
      await expect(refresh).toHaveCSS('cursor', 'not-allowed');
      await expect(refresh).toHaveCSS('opacity', '0.55');
      const busyIndicator = refresh.locator('[data-mar-icon="loading-action"]');
      await expect(busyIndicator).toBeVisible();
      await expect(changes.locator('[data-mar-icon="loading-action"]')).toHaveCount(1);
      await expect(changes.locator('.changes-read-state')).toHaveCount(0);
      const indicatorGeometry = await busyIndicator.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        let left = Math.max(0, rect.left);
        let right = Math.min(window.innerWidth, rect.right);
        let top = Math.max(0, rect.top);
        let bottom = Math.min(window.innerHeight, rect.bottom);
        for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
          const style = getComputedStyle(ancestor);
          const bounds = ancestor.getBoundingClientRect();
          if (style.overflowX !== 'visible') {
            left = Math.max(left, bounds.left);
            right = Math.min(right, bounds.right);
          }
          if (style.overflowY !== 'visible') {
            top = Math.max(top, bounds.top);
            bottom = Math.min(bottom, bounds.bottom);
          }
        }
        return Math.max(0, right - left) * Math.max(0, bottom - top);
      });
      expect(indicatorGeometry).toBeGreaterThan(0);
      await expect(entries).toHaveCount(450);
      await changes.screenshot({
        path: testInfo.outputPath(`git-changes-refresh-${theme}-${width}.png`)
      });
      await page.getByRole('button', { name: 'Finish Changes refresh', exact: true }).click();
      await expect(refresh).toBeEnabled();
      await expect(refresh.locator('[data-mar-icon="refresh"]')).toBeVisible();
      await expect(entries).toHaveCount(100);
      await expect(marker).not.toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
    }
  }
});
test('Git Changes keeps the Watch retry control focused until recovery', async ({ page }) => {
  await page.goto(`${fixture.url}icon-system.html?git-change-icons=1&watch-retry=1`);
  const changes = page.locator('.current-changes');
  const retry = changes.locator('.changes-read-state button');
  await expect(retry).toBeVisible();
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(retry).toBeFocused();
  await expect(retry).toHaveAttribute('aria-busy', 'true');
  await expect(retry).toHaveAttribute('aria-disabled', 'true');
  await expect(changes.locator('[data-mar-icon="loading-action"]')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(retry).toBeFocused();
  await page.getByRole('button', { name: 'Finish Watch retry', exact: true }).click();
  await expect(retry).toHaveCount(0);
  await expect(changes.locator('[data-mar-icon="loading-action"]')).toHaveCount(0);
  await expect(
    changes.getByRole('button', { name: 'Refresh Git changes', exact: true })
  ).toBeEnabled();
});
for (const theme of ['dark', 'light']) {
  test(`Git History refresh stays compact on desktop and mobile in ${theme}`, async ({
    page
  }, testInfo) => {
    let holdHistory = false;
    let releaseHistory: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    await page.route('**/api/workspaces/project/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/git/history')) {
        if (holdHistory) await gate;
        return route.fulfill({ json: { commits: [], nextCursor: null } });
      }
      if (path.endsWith('/git/refs')) return route.fulfill({ json: { refs: [] } });
      if (path.endsWith('/git/fetch'))
        return route.fulfill({ json: { fetchFailed: false, updated: false } });
      return route.fulfill({ json: { changes: [], repositories: [] } });
    });
    await page.goto(`${fixture.url}icon-system.html?git-history-icons=1&theme=${theme}`);
    const refresh = page.getByRole('button', { name: 'Refresh Git history', exact: true });
    const glyph = refresh.locator('[data-mar-icon="refresh"]');
    await expect(refresh).toBeEnabled();
    for (const width of [1280, 320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(glyph).toHaveCSS('width', '14px');
      await expect(glyph).toHaveCSS('height', '14px');
      const button = (await refresh.boundingBox())!;
      const graphic = (await glyph.boundingBox())!;
      expect(button.width).toBe(width < 768 ? 32 : 30);
      expect(button.height).toBe(width < 768 ? 32 : 30);
      expect(graphic.x + graphic.width / 2).toBeCloseTo(button.x + button.width / 2, 1);
      expect(graphic.y + graphic.height / 2).toBeCloseTo(button.y + button.height / 2, 1);
      await refresh.focus();
      await expect(refresh).toBeFocused();
      await refresh.hover();
      await expect(glyph).toHaveCSS('width', '14px');
      await page.locator('.git-history').screenshot({
        path: testInfo.outputPath(`git-history-icons-${theme}-${width}.png`)
      });
    }
    holdHistory = true;
    try {
      await refresh.click();
      await expect(refresh).toBeDisabled();
      await expect(refresh).toHaveAttribute('aria-busy', 'true');
      const progress = refresh.locator('[data-mar-icon="loading-action"]');
      await expect(progress).toHaveCSS('width', '14px');
      await expect(progress).toHaveCSS('height', '14px');
    } finally {
      releaseHistory?.();
    }
    await expect(refresh).toBeEnabled();
    await expect(refresh).not.toHaveAttribute('aria-busy');
  });

  test(`Git change status columns and restore icons stay aligned in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto(`${fixture.url}icon-system.html?git-change-icons=1&theme=${theme}`);
    const restore = page.locator('.change-restore').first();
    const glyph = restore.locator('[data-mar-icon="undo"]');
    const rowIconSize = '12px';
    await expect(glyph).toBeVisible();
    await expect(glyph).toHaveCSS('width', rowIconSize);
    await expect(glyph).toHaveCSS('animation-name', 'none');
    const bodyFont = await page.locator('body').evaluate((el) => getComputedStyle(el).fontFamily);
    const desktopBounds = await glyph.boundingBox();
    await expect(page.locator('.change-status-group > *')).toHaveText([
      'M',
      'W',
      'M',
      'S W',
      'A',
      '?',
      'D',
      'S'
    ]);

    for (const width of [1280, 320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(glyph).toHaveCSS('width', rowIconSize);
      await expect(glyph).toHaveCSS('height', rowIconSize);
      const refresh = page.getByRole('button', { name: 'Refresh Git changes', exact: true });
      const refreshGlyph = refresh.locator('[data-mar-icon="refresh"]');
      const metadataBorder = theme === 'dark' ? 'rgb(71, 71, 71)' : 'rgb(185, 202, 223)';
      for (const label of [/^Root$/, /^Current$/]) {
        const tag = page.locator('.repository-tags-row .mar-ui-tag').filter({ hasText: label });
        await expect(tag).toHaveCSS('border-top-color', metadataBorder);
        await expect(tag).toHaveCSS('padding-inline-start', '4px');
      }
      await expect(refreshGlyph).toHaveCSS('width', '14px');
      await expect(refreshGlyph).toHaveCSS('height', '14px');
      const refreshBounds = (await refresh.boundingBox())!;
      expect(refreshBounds.width).toBeCloseTo(width < 768 ? 32 : 30, 2);
      expect(refreshBounds.height).toBeCloseTo(width < 768 ? 32 : 30, 2);
      const refreshGlyphBounds = (await refreshGlyph.boundingBox())!;
      expect(refreshGlyphBounds.x + refreshGlyphBounds.width / 2).toBeCloseTo(
        refreshBounds.x + refreshBounds.width / 2,
        1
      );
      expect(refreshGlyphBounds.y + refreshGlyphBounds.height / 2).toBeCloseTo(
        refreshBounds.y + refreshBounds.height / 2,
        1
      );
      await refresh.focus();
      await expect(refresh).toBeFocused();
      await refresh.hover();
      await expect(refreshGlyph).toHaveCSS('width', '14px');
      const bounds = (await restore.boundingBox())!;
      expect(bounds.width).toBe(20);
      expect(bounds.height).toBeGreaterThanOrEqual(18);
      await expect(page.locator('.change-file-name').first()).toHaveCSS('font-family', bodyFont);
      const columns = await page.locator('.change-entry').evaluateAll((rows) =>
        rows.map((row) => {
          const cells = Array.from(row.querySelectorAll<HTMLElement>('.change-status-group > *'));
          const status = cells.map((cell) => {
            const box = cell.getBoundingClientRect();
            return {
              x: box.x,
              width: box.width,
              fits: cell.scrollWidth <= cell.clientWidth,
              font: getComputedStyle(cell).fontFamily
            };
          });
          const control = row.querySelector('.change-restore')!.getBoundingClientRect();
          const graphic = row.querySelector('.change-restore svg')!.getBoundingClientRect();
          const state = cells[1]!.getBoundingClientRect();
          return {
            status,
            gap: control.left - state.right,
            centerOffset: graphic.left + graphic.width / 2 - (control.left + control.width / 2)
          };
        })
      );
      for (const column of columns) {
        expect(column.gap).toBeCloseTo(3, 1);
        expect(column.centerOffset).toBeCloseTo(0, 1);
        for (const [index, cell] of column.status.entries()) {
          expect(cell.font).toBe(bodyFont);
          expect(cell.fits).toBe(true);
          expect(cell.width).toBeCloseTo(columns[0]!.status[index]!.width, 1);
          expect(cell.x).toBeCloseTo(columns[0]!.status[index]!.x, 1);
        }
      }
      await restore.focus();
      await expect(restore).toBeFocused();
      await restore.hover();
      await expect(glyph).toHaveCSS('width', rowIconSize);
      await page.locator('.current-changes').screenshot({
        path: testInfo.outputPath(`git-change-icons-${theme}-${width}.png`)
      });
    }

    const view = page.getByRole('button', { name: 'Changes view', exact: true });
    await view.click();
    await page.getByText('Directory tree', { exact: true }).click();
    const directory = page.locator('.change-tree-name').filter({ hasText: /^src$/u });
    await expect(directory).toBeVisible();
    await expect(directory).toHaveCSS('font-family', bodyFont);
    await expect(page.locator('.change-file-name').first()).toHaveCSS('font-family', bodyFont);
    await view.click();
    await page.getByText('Flat list', { exact: true }).click();
    await expect(directory).toHaveCount(0);

    const beforeLoading = (await glyph.boundingBox())!;
    const controlBeforeLoading = (await restore.boundingBox())!;
    await page.getByRole('button', { name: 'Show restore loading', exact: true }).click();
    await expect(restore).toBeDisabled();
    await expect(restore.locator('[data-mar-icon="loading-action"]')).toHaveCSS(
      'width',
      rowIconSize
    );
    await expect(restore.locator('[data-mar-icon="undo"]')).toHaveCount(0);
    await expect(page.locator('.change-restore').nth(1)).toBeDisabled();
    await expect(page.locator('.change-restore').nth(1).locator('svg')).toHaveCSS(
      'width',
      rowIconSize
    );
    const loadingBounds = (await restore.locator('svg').boundingBox())!;
    // Rotation changes the bounding box, but must not move the icon's center or button layout.
    expect(loadingBounds.x + loadingBounds.width / 2).toBeCloseTo(
      beforeLoading.x + beforeLoading.width / 2,
      1
    );
    expect(loadingBounds.y + loadingBounds.height / 2).toBeCloseTo(
      beforeLoading.y + beforeLoading.height / 2,
      1
    );
    const controlDuringLoading = (await restore.boundingBox())!;
    expect(controlDuringLoading.width).toBeCloseTo(controlBeforeLoading.width, 1);
    expect(controlDuringLoading.height).toBeCloseTo(controlBeforeLoading.height, 1);

    await page.setViewportSize({ width: 1280, height: 844 });
    await expect(restore.locator('svg')).toHaveCSS('width', `${desktopBounds!.width}px`);
  });
}
for (const theme of ['dark', 'light']) {
  test(`Composer attachment file icon uses MAR and fits the row: ${theme}`, async ({ page }) => {
    await page.goto(`${fixture.url}icon-system.html?attachment-icons=1&theme=${theme}`);
    await expect(page.locator('.composer-attachments .attachment-name')).toHaveText('notes.txt');
    const row = page.locator('.composer-attachments li');
    const icon = row.locator('.mar-file-icon');
    const name = row.locator('.attachment-name');
    const remove = row.locator('.composer-attachment-remove');
    await expect(icon).toBeVisible();
    await expect(name).toHaveText('notes.txt');
    await expect(icon.locator('use')).toHaveAttribute('href', /#mar-file-txt$/u);
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      const [rowBox, iconBox, nameBox, removeBox] = await Promise.all([
        row.boundingBox(),
        icon.boundingBox(),
        name.boundingBox(),
        remove.boundingBox()
      ]);
      expect(iconBox!.x).toBeGreaterThanOrEqual(rowBox!.x);
      expect(iconBox!.x + iconBox!.width).toBeLessThanOrEqual(nameBox!.x);
      expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(removeBox!.x);
      expect(removeBox!.x + removeBox!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width);
    }
  });

  for (const [name, path, selector] of [
    ['resource tree', 'icon-system.html', '.tree-more-button'],
    ['session rows', 'icon-system.html?session-icons=1', '.session-more-button'],
    ['file tree', 'file-tree.html', 'button.file-tree-more'],
    ['workspace tabs', 'workspace-tabs.html?locale=en-US&layout=dynamic', '.tab-close, .tab-pin'],
    ['file tabs', 'file-tabs.html', '.workspace-file-tab-close'],
    ['attachments', 'icon-system.html?attachment-icons=1', '.composer-attachment-remove'],
    ['notifications', 'visual-alignment.html?mobile=1', '.workbench-notification-delete']
  ] as const) {
    test(`Compact secondary icons in ${name} preserve mobile controls in ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${fixture.url}${path}`);
      if (name === 'file tree') {
        await page.getByRole('button', { name: 'Toggle mobile', exact: true }).click();
      }
      if (name === 'resource tree' || name === 'session rows') {
        const row = page.locator(name === 'resource tree' ? '.tree-node' : '.session-link').first();
        await expect(row).toBeVisible();
        // A narrow mouse viewport still reveals row actions on focus, not on width alone.
        await expect(page.locator(selector)).toHaveCount(0);
        await row.focus();
      }
      if (name === 'notifications') {
        await page.locator('.activity-center-trigger').click();
        await page.getByRole('tab', { name: /Notifications/ }).click();
      }
      const controls = page.locator(selector);
      await expect(controls.first()).toBeVisible();
      await page.locator('html').evaluate((element, selectedTheme) => {
        element.dataset.theme = selectedTheme === 'light' ? 'daylight' : 'dark';
        element.classList.toggle('dark', selectedTheme === 'dark');
      }, theme);
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        for (const control of await controls.all()) {
          await expect(control.locator('svg')).toHaveCSS('width', '14px');
          await expect(control.locator('svg')).toHaveCSS('height', '14px');
          const bounds = (await control.boundingBox())!;
          expect(bounds.width).toBeGreaterThanOrEqual(20);
          expect(bounds.height).toBeGreaterThanOrEqual(18);
        }
        await controls.first().focus();
        await expect(controls.first()).toBeFocused();
        await controls.first().hover();
        await expect(controls.first().locator('svg')).toHaveCSS('width', '14px');
      }
      if (name === 'resource tree') {
        await expect(page.locator('.session-search-button svg')).toHaveCSS('width', '18px');
        await expect(page.locator('.node-expand-button svg')).toHaveCSS('width', '12px');
        await expect(page.locator('.tree-node [data-mar-icon="node"]')).toHaveCSS('width', '16px');
      }
      if (name === 'workspace tabs') {
        const pin = page.locator('.tab-pin').first();
        const glyph = pin.locator('svg[data-mar-icon="pin"]');
        await expect(glyph).toBeVisible();
        const needle = await glyph
          .locator('path')
          .last()
          .evaluate((path: SVGPathElement) => {
            const end = path.getTotalLength();
            const matrix = path.getCTM()!;
            const base = path.getPointAtLength(end - 1).matrixTransform(matrix);
            const tip = path.getPointAtLength(end).matrixTransform(matrix);
            return { dx: tip.x - base.x, dy: tip.y - base.y };
          });
        expect(needle.dx).toBeLessThan(0);
        expect(needle.dy).toBeGreaterThan(0);
        expect(-needle.dx).toBeCloseTo(needle.dy, 2);
        await pin.screenshot({ path: testInfo.outputPath(`workspace-pin-${theme}.png`) });
      }
      if (name === 'file tabs') {
        await expect(page.locator('.workspace-file-window-close svg')).toHaveCSS('width', '18px');
        await expect(controls.first()).toHaveClass(/mar-tab-action/u);
        await expect(controls.first()).toHaveCSS('width', '24px');
        await expect(controls.first()).toHaveCSS('height', '24px');
      }
      await page.screenshot({ path: testInfo.outputPath(`compact-${name}-${theme}.png`) });
      if (name === 'attachments' || name === 'notifications') {
        await controls.first().click();
        await expect(controls).toHaveCount(0);
      }
    });
  }
}
for (const dpr of [1, 2, 3]) {
  test.describe(`More action dots DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const theme of ['dark', 'light']) {
      test(`remain legible without enlarging controls in ${theme}`, async ({ page }, testInfo) => {
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await page.goto(`${fixture.url}icon-system.html?more-icons=1&theme=${theme}`);
          const trigger = page.locator('.workspace-more-button');
          const graphic = trigger.locator('[data-mar-icon="more"]');
          const sample = page.locator('.icon-review-cell [data-mar-icon="more"]');
          await expect(graphic).toBeVisible();
          await trigger.hover();
          await page.locator('.session-heading').screenshot({
            path: testInfo.outputPath(`more-${theme}-${width}.png`)
          });
          for (const icon of [graphic, sample]) {
            const dots = await icon.evaluate((element) => {
              const svg = element as SVGSVGElement;
              return Array.from(svg.querySelectorAll('circle'), (circle) => ({
                x: circle.cx.baseVal.value,
                y: circle.cy.baseVal.value,
                diameter: (circle.r.baseVal.value * 2) / svg.viewBox.baseVal.width,
                fill: getComputedStyle(circle).fill,
                color: getComputedStyle(svg).color
              }));
            });
            expect(dots).toHaveLength(3);
            for (const dot of dots) {
              // Preserve visible dot weight at small sizes, rather than scaling the control.
              expect(dot.diameter).toBeGreaterThanOrEqual(0.15);
              expect(dot.diameter).toBeLessThanOrEqual(0.2);
              expect(dot.y).toBe(12);
              expect(dot.fill).toBe(dot.color);
            }
            expect(dots[0]!.diameter).toBe(dots[1]!.diameter);
            expect(dots[1]!.diameter).toBe(dots[2]!.diameter);
            expect(dots[1]!.x).toBe(12);
            expect(dots[1]!.x - dots[0]!.x).toBe(dots[2]!.x - dots[1]!.x);
            expect(dots[1]!.x - dots[0]!.x - dots[0]!.diameter * 24).toBeGreaterThan(2);
          }
          const before = await trigger.boundingBox();
          await trigger.focus();
          await expect(trigger).toBeFocused();
          await trigger.hover();
          expect((await trigger.boundingBox())!.width).toBe(before!.width);
          expect((await trigger.boundingBox())!.height).toBe(before!.height);
          await trigger.press('Enter');
          await expect(page.getByRole('menu')).toBeVisible();
          await expect(page.getByRole('menuitem')).toBeFocused();
          await page.keyboard.press('Escape');
          await expect(page.getByRole('menu')).toBeHidden();
        }
      });
    }
  });
}
for (const dpr of [1, 2, 3]) {
  test.describe(`Information symbols DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const theme of ['dark', 'light']) {
      test(`share optically balanced geometry in ${theme}`, async ({ page }, testInfo) => {
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 600 });
          await page.goto(`${fixture.url}icon-system.html?information-icons=1&theme=${theme}`);
          const actions = page.getByTestId('information-actions');
          const query = actions.getByRole('button', { name: 'Query usage', exact: true });
          const help = actions.getByRole('button', { name: 'Help', exact: true });
          const samples = page.getByTestId('information-samples');
          await expect(query.locator('[data-mar-icon="info"]')).toBeVisible();
          await expect(help.locator('[data-mar-icon="help"]')).toBeVisible();
          await page.screenshot({
            path: testInfo.outputPath(`information-${theme}-${width}.png`)
          });
          for (const name of ['info', 'help']) {
            const graphics = samples.locator(`[data-mar-icon="${name}"]`);
            await expect(graphics).toHaveCount(4);
            for (const graphic of await graphics.all()) {
              const geometry = await graphic.evaluate((element) => {
                const svg = element as SVGSVGElement;
                const circle = svg.querySelector('circle')!;
                const stroke = parseFloat(getComputedStyle(circle).strokeWidth);
                const diameter = circle.r.baseVal.value * 2 + stroke;
                const bounds = svg.getBBox();
                return {
                  diameter,
                  cx: circle.cx.baseVal.value,
                  cy: circle.cy.baseVal.value,
                  min: Math.min(bounds.x - stroke / 2, bounds.y - stroke / 2),
                  max: Math.max(bounds.x + bounds.width, bounds.y + bounds.height) + stroke / 2,
                  stroke: getComputedStyle(svg).stroke,
                  color: getComputedStyle(svg).color,
                  markup: svg.innerHTML
                };
              });
              // Sparse circular symbols need optical overshoot, not a larger CSS box.
              expect(geometry.diameter).toBeGreaterThanOrEqual(20);
              expect(geometry.diameter).toBeLessThanOrEqual(21.5);
              expect(geometry.cx).toBe(12);
              expect(geometry.cy).toBe(12);
              expect(geometry.min).toBeGreaterThan(0);
              expect(geometry.max).toBeLessThan(24);
              expect(geometry.stroke).toBe(geometry.color);
              const adapter = actions.locator(`[data-mar-icon="${name}"]`);
              expect(await adapter.evaluate((svg) => svg.innerHTML)).toBe(geometry.markup);
              await expect(graphic).toHaveAttribute('aria-hidden', 'true');
            }
          }
          const before = await query.boundingBox();
          await query.focus();
          await query.press('Enter');
          await expect(query).toBeDisabled();
          await expect(query.locator('[data-mar-icon="loading-action"]')).toBeVisible();
          expect((await query.boundingBox())!.width).toBeCloseTo(before!.width, 1);
        }
      });
    }
  });
}
for (const theme of ['dark', 'light']) {
  test(`Process disclosure uses a transparent SVG instead of an unmasked square: ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}icon-system.html?process-icons=1&theme=${theme}`);
      for (const active of [false, true]) {
        const process = page.locator(`[data-process-id="process-${active}"]`);
        const heading = process.locator('.process-heading');
        const icon = heading.locator('.process-chevron');
        await expect(icon).toHaveAttribute('data-mar-icon', 'chevron-right');
        await expect(icon).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(icon).toHaveAttribute('fill', 'none');
        await expect(icon).toHaveAttribute('aria-hidden', 'true');
        await expect(heading).toHaveAttribute('aria-expanded', String(active));
        await icon.click();
        await expect(heading).toHaveAttribute('aria-expanded', String(!active));
        await expect(process.locator('.process-body')).toHaveAttribute(
          'aria-hidden',
          String(active)
        );
        await expect
          .poll(() => icon.evaluate((el) => getComputedStyle(el).transform))
          .toBe(active ? 'none' : 'matrix(0, 1, -1, 0, 0, 0)');
        await heading.focus();
        await heading.press('Enter');
        await expect(heading).toHaveAttribute('aria-expanded', String(active));
        await heading.press('Space');
        await expect(heading).toHaveAttribute('aria-expanded', String(!active));
      }
      if (width === 390)
        await page.screenshot({ path: testInfo.outputPath(`process-icons-${theme}.png`) });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(page.locator('.process-chevron').first()).toHaveCSS('transition-duration', '0s');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
  });
}
for (const theme of ['dark', 'light']) {
  test(`Workspace unread badges stay legible across viewports: ${theme}`, async ({
    page
  }, testInfo) => {
    for (const locale of ['en-US', 'zh-CN']) {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(`${fixture.url}workspace-tabs.html?locale=${locale}`);
        await page.evaluate(
          (value) => document.documentElement.setAttribute('data-theme', value),
          theme === 'light' ? 'daylight' : 'dark'
        );
        const tabs = page.locator('.workspace-tab');
        const badge = tabs.first().locator('.workspace-tab-unread');
        await expect(badge).toHaveText(locale === 'en-US' ? 'Unread' : '未读');
        for (const tab of [tabs.first(), tabs.nth(1)]) {
          await tab.getByRole('tab').click();
          await expect(badge).toHaveCSS('border-top-width', '1px');
          const visible = await badge.evaluate((element) => {
            const style = getComputedStyle(element);
            const parent = element.closest('.workspace-tab')!;
            const surface = getComputedStyle(parent).backgroundColor;
            return { fill: style.backgroundColor, surface };
          });
          expect(visible.fill).not.toBe('rgba(0, 0, 0, 0)');
          expect(visible.fill).not.toBe(visible.surface);
        }
        if (locale === 'en-US') {
          await tabs.first().screenshot({
            path: testInfo.outputPath(`unread-${theme}-${width}.png`)
          });
        }
      }
    }
  });

  test(`Mobile action icons keep their visual hierarchy without scaling text or status: ${theme}`, async ({
    page
  }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    for (const width of [390, 320, 360, 420, 1280]) {
      const mobile = width < 768;
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}icon-system.html?composer-icons=1&theme=${theme}`);
      const attachment = page.locator('.composer-attachment-button .mar-icon');
      const attachmentButton = page.locator('.composer-attachment-button');
      const copy = page.locator('.conversation-message-action .mar-icon').first();
      const edit = page.getByRole('button', { name: 'Edit', exact: true });
      const send = page.locator('.composer-send-button');
      const stop = page.locator('.composer-stop-button');
      const rootFontSize = await page.evaluate(() =>
        parseFloat(getComputedStyle(document.documentElement).fontSize)
      );
      const expectedPrimary = mobile ? 18 : 0.92 * rootFontSize;
      for (const action of [send, stop]) {
        const graphic = action.locator('.mar-icon');
        await expect(graphic).toBeVisible();
        expect((await graphic.boundingBox())!.width).toBeCloseTo(expectedPrimary, 1);
        expect((await action.boundingBox())!.width).toBe(mobile ? 36 : 24);
      }
      const arrow = await send.locator('[data-mar-icon="send"]').evaluate((element) => {
        const svg = element as SVGSVGElement;
        const paths = svg.querySelectorAll('path');
        const shaft = paths[0]!;
        const start = shaft.getPointAtLength(0);
        const tip = shaft.getPointAtLength(start.y - svg.getBBox().y);
        const bounds = svg.getBBox();
        const stroke = parseFloat(getComputedStyle(shaft).strokeWidth);
        const radius =
          Math.max(
            ...Array.from(paths).flatMap((path) =>
              Array.from({ length: 65 }, (_, index) => {
                const point = path.getPointAtLength((path.getTotalLength() * index) / 64);
                return Math.hypot(point.x - 12, point.y - 12);
              })
            )
          ) +
          stroke / 2;
        return {
          dx: tip.x - start.x,
          dy: tip.y - start.y,
          center: bounds.x + bounds.width / 2,
          radius,
          min: Math.min(bounds.x, bounds.y) - stroke / 2,
          max: Math.max(bounds.x + bounds.width, bounds.y + bounds.height) + stroke / 2
        };
      });
      expect(arrow.dx).toBeCloseTo(0, 1);
      expect(arrow.dy).toBeLessThan(-5);
      expect(arrow.center).toBeCloseTo(12, 1);
      // Keep the glyph inside the circular keyline as well as the square viewBox.
      expect(arrow.radius).toBeLessThanOrEqual(11.25);
      expect(arrow.min).toBeGreaterThan(0);
      expect(arrow.max).toBeLessThan(24);
      if (mobile) {
        await expect(attachment).toHaveCSS('width', '16px');
        await expect(attachment).toHaveCSS('height', '16px');
        // Message footer glyphs are compact beside the timestamp, with a full-size touch target.
        await expect(copy).toHaveCSS('width', '14px');
        await expect(copy).toHaveCSS('height', '14px');
        await expect(copy.locator('..')).toHaveCSS('width', '36px');
        await expect(copy.locator('..')).toHaveCSS('height', '36px');
        await expect(edit.locator('.mar-icon')).toHaveCSS('width', '13px');
        await expect(edit.locator('.mar-icon')).toHaveCSS('height', '13px');
        await expect(edit.locator('.mar-ui-button__icon')).toHaveCSS('width', '13px');
        await expect(edit).toHaveCSS('font-size', '13px');
        await expect(page.locator('.composer-access-select .mar-icon')).not.toHaveCSS(
          'width',
          '18px'
        );
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width
        );
      }
      const attachmentBox = (await attachmentButton.boundingBox())!;
      const attachmentGraphic = (await attachment.boundingBox())!;
      const sendBox = (await send.boundingBox())!;
      expect(attachmentBox.width).toBeCloseTo(mobile ? 36 : 26, 2);
      expect(attachmentBox.height).toBeCloseTo(attachmentBox.width, 2);
      const modelBox = (await page.locator('.composer-model-slot').boundingBox())!;
      expect(modelBox.width).toBeGreaterThan(0);
      expect(attachmentBox.x + attachmentBox.width).toBeLessThanOrEqual(modelBox.x);
      expect(modelBox.x + modelBox.width).toBeLessThanOrEqual(sendBox.x);
      expect(attachmentGraphic.x + attachmentGraphic.width / 2).toBeCloseTo(
        attachmentBox.x + attachmentBox.width / 2,
        1
      );
      expect(attachmentGraphic.y + attachmentGraphic.height / 2).toBeCloseTo(
        sendBox.y + sendBox.height / 2,
        1
      );
      await expect(attachmentButton).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await attachmentButton.focus();
      await expect(attachmentButton).toBeFocused();
      await expect(attachmentButton).toHaveCSS('outline-style', 'solid');
      await expect(attachment).toHaveAttribute('data-mar-icon', 'plus');
      await attachmentButton.press('Enter');
      const files = page.getByRole('menuitem', { name: 'Files', exact: true });
      await expect(files).toBeVisible();
      const chooserOpened = page.waitForEvent('filechooser');
      await page.keyboard.press('End');
      await expect(files).toBeFocused();
      await page.keyboard.press('Enter');
      const fileChooser = await chooserOpened;
      expect(fileChooser.isMultiple()).toBe(true);
      await fileChooser.setFiles([]);
      await attachmentButton.evaluate((button) => button.blur());
      await expect(page.getByTestId('status-icon').locator('.mar-icon')).toHaveCSS('width', '11px');
      await expect(
        page.getByRole('button', { name: 'Explicit icon size' }).locator('.mar-icon')
      ).toHaveCSS('width', '24px');
      if (width === 390) {
        await page.screenshot({ path: testInfo.outputPath(`mobile-icons-${theme}.png`) });
      }
      if (width === 1280) {
        await page.screenshot({
          path: testInfo.outputPath(`send-ready-${theme}-desktop.png`)
        });
      }
      await stop.click();
      await expect(page.getByTestId('stops')).toHaveText('1');
      const extraSendSurface = () =>
        send.evaluate((button) => getComputedStyle(button, '::before').content);
      await expect.poll(extraSendSurface).toBe('none');
      const pendingColors = await send.evaluate((button) => {
        const probe = document.createElement('span');
        button.append(probe);
        const color = (token: string) => {
          probe.style.color = `var(--mar-${token})`;
          return getComputedStyle(probe).color;
        };
        const colors = {
          foreground: color('text-secondary'),
          background: color('fill-soft'),
          border: color('border-default'),
          disabled: color('text-disabled')
        };
        probe.remove();
        return colors;
      });
      await send.focus();
      await send.press('Enter');
      await expect(page.getByTestId('sends')).toHaveText('1');
      await expect(send).toBeDisabled();
      await expect(send).toHaveAttribute('aria-busy', 'true');
      const pending = send.locator('[data-mar-icon="loading-action"]');
      await expect(pending).toHaveCSS('animation-duration', '1s');
      await expect(send).toHaveCSS('color', pendingColors.foreground);
      await expect(send).toHaveCSS('background-color', pendingColors.background);
      if (mobile)
        await expect(send).toHaveCSS('box-shadow', pendingColors.border + ' 0px 0px 0px 1px inset');
      else await expect(send).toHaveCSS('border-top-color', pendingColors.border);
      await expect(send).toHaveCSS('cursor', 'progress');
      await expect.poll(extraSendSurface).toBe('none');
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('sends')).toHaveText('1');
      // The rotating pending star is intentionally smaller than the resting arrow.
      const pendingSize = await pending.evaluate((graphic) => {
        const style = getComputedStyle(graphic);
        return { width: parseFloat(style.width), height: parseFloat(style.height) };
      });
      expect(pendingSize.width).toBeCloseTo(expectedPrimary * 0.8, 1);
      expect(pendingSize.height).toBeCloseTo(expectedPrimary * 0.8, 1);
      const pendingButton = (await send.boundingBox())!;
      expect(pendingButton.width).toBeCloseTo(sendBox.width, 1);
      expect(pendingButton.height).toBeCloseTo(sendBox.height, 1);
      if (width !== 360) {
        await page.screenshot({
          path: testInfo.outputPath(`sending-${theme}-${mobile ? 'mobile' : 'desktop'}.png`)
        });
      }
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(pending).toHaveCSS('animation-name', 'none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto(
        `${fixture.url}icon-system.html?composer-icons=1&empty-draft=1&theme=${theme}`
      );
      await expect(send).toBeDisabled();
      await expect(send).not.toHaveAttribute('aria-busy', 'true');
      await expect(send.locator('[data-mar-icon="send"]')).toBeVisible();
      await expect(send).toHaveCSS('cursor', 'not-allowed');
      await expect(send).toHaveCSS('color', pendingColors.disabled);
    }
    expect(errors).toEqual([]);
  });

  for (const photos of [true, false]) {
    test(`Attachment menu detects image filtering (${photos}) and capture independently: ${theme}`, async ({
      page
    }, info) => {
      const capture = theme === 'dark';
      await page.addInitScript(
        ({ capture, photos }) => {
          if (capture)
            Object.defineProperty(HTMLInputElement.prototype, 'capture', {
              configurable: true,
              value: ''
            });
          else Reflect.deleteProperty(HTMLInputElement.prototype, 'capture');
          if (!photos) Reflect.deleteProperty(HTMLInputElement.prototype, 'accept');
        },
        { capture, photos }
      );
      await page.setViewportSize({ width: 390, height: 720 });
      await page.goto(
        `${fixture.url}icon-system.html?composer-icons=1&locale=zh-CN&theme=${theme}`
      );
      const trigger = page.getByRole('button', { name: '添加附件' });
      await trigger.click();
      const menu = page.getByRole('menu', { name: '添加附件' });
      const labels = [...(capture ? ['拍照'] : []), ...(photos ? ['照片'] : []), '文件'];
      await expect(menu.getByRole('menuitem')).toHaveText(labels);
      const clip = menu
        .getByRole('menuitem', { name: '文件' })
        .locator('svg[data-mar-icon="attachment"]');
      await expect(clip).toBeVisible();
      await expect(clip).toHaveAttribute('aria-hidden', 'true');
      const aspect = await clip.evaluate((svg: SVGSVGElement) => {
        const { width, height } = svg.getBBox();
        return height / width;
      });
      expect(aspect).toBeGreaterThan(1.8);
      await menu.screenshot({ path: info.outputPath('attachment-menu.png') });
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      for (const label of labels) {
        await trigger.click();
        const [picker] = await Promise.all([
          page.waitForEvent('filechooser'),
          menu.getByRole('menuitem', { name: label }).click()
        ]);
        expect(picker.isMultiple()).toBe(label !== '拍照');
        expect(await picker.element().getAttribute('capture')).toBe(
          label === '拍照' ? 'environment' : null
        );
        expect(await picker.element().getAttribute('accept')).toBe(
          label === '文件' ? null : 'image/*'
        );
        await picker.setFiles([]);
        await expect(menu).toBeHidden();
      }
      await expect(page.getByTestId('sends')).toHaveText('0');
    });
  }

  test(`Mobile draft attachment stays reachable beside long configuration: ${theme}`, async ({
    browser
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 360 },
      ...(browser.browserType().name() === 'chromium' ? { isMobile: true } : {}),
      hasTouch: true
    });
    try {
      const page = await context.newPage();
      for (const width of [320, 390, 420]) {
        await page.setViewportSize({ width, height: 360 });
        await page.goto(
          `${fixture.url}icon-system.html?composer-icons=1&draft-session=1&empty-draft=1&theme=${theme}`
        );
        const attachment = page.locator('.composer-attachment-button');
        const runner = page.locator('.composer-runner-slot');
        const model = page.locator('.composer-model-slot');
        const access = page.locator('.composer-access-slot');
        const send = page.locator('.composer-send-button');
        await expect(runner).toBeVisible();
        await expect(send).toBeDisabled();
        let rightEdge = 0;
        let rowBottom = 0;
        for (const control of [attachment, runner, model, access]) {
          const box = (await control.boundingBox())!;
          expect(box.width).toBeGreaterThan(0);
          expect(box.x).toBeGreaterThanOrEqual(rightEdge);
          expect(box.y).toBeGreaterThanOrEqual(0);
          expect(box.y + box.height).toBeLessThanOrEqual(360);
          rightEdge = box.x + box.width;
          rowBottom = Math.max(rowBottom, box.y + box.height);
        }
        expect(rightEdge).toBeLessThanOrEqual(width);
        const action = (await send.boundingBox())!;
        expect(action.y).toBeGreaterThanOrEqual(rowBottom);
        expect(action.y + action.height).toBeLessThanOrEqual(360);
        expect(action.x).toBeGreaterThanOrEqual(0);
        expect(action.x + action.width).toBeLessThanOrEqual(width);
        expect(action.width).toBeGreaterThanOrEqual(36);
        expect(action.height).toBeGreaterThanOrEqual(36);
        await attachment.tap();
        const [fileChooser] = await Promise.all([
          page.waitForEvent('filechooser'),
          page.getByRole('menuitem', { name: 'Photos' }).tap()
        ]);
        expect(fileChooser.isMultiple()).toBe(true);
        await fileChooser.setFiles([]);
        await expect(page.getByTestId('sends')).toHaveText('0');
        await model.tap();
        const modelOption = page.getByRole('option', { name: 'GPT-6-Luna Xhigh', exact: true });
        await expect(modelOption).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(modelOption).toBeHidden();
        await attachment.focus();
        await attachment.evaluate((button) => button.blur());
        await page.screenshot({ path: testInfo.outputPath(`draft-attachment-${width}.png`) });
      }
    } finally {
      await context.close();
    }
  });
}
for (const theme of ['dark', 'light']) {
  test(`Navigation hints show themed arrows without capturing adjacent actions: ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${fixture.url}icon-system.html?navigation=1&count=6&theme=${theme}`);
    await page.getByRole('button', { name: 'Work', exact: true }).hover();
    const hint = page.locator('.mar-tooltip:visible');
    await expect(hint).toHaveText('Work');
    await expect(hint).toHaveAttribute('data-arrow', '');
    await expect(hint).toHaveCSS('pointer-events', 'none');
    const colors = await hint.evaluate((el) => {
      const surface = getComputedStyle(el);
      const arrow = getComputedStyle(el, '::before');
      return {
        surface: surface.backgroundColor,
        arrow: arrow.backgroundColor,
        border: surface.borderTopColor,
        arrowBorders: ['top', 'right', 'bottom', 'left'].map((side) => ({
          width: arrow.getPropertyValue(`border-${side}-width`),
          color: arrow.getPropertyValue(`border-${side}-color`)
        }))
      };
    });
    expect(colors.arrow).toBe(colors.surface);
    expect(colors.arrowBorders.map(({ width }) => width)).toEqual(['1px', '0px', '0px', '1px']);
    for (const edge of colors.arrowBorders.filter(({ width }) => width !== '0px')) {
      expect(edge.color).toBe(colors.border);
    }
    const next = page.getByRole('button', { name: 'Conversations', exact: true });
    const nextBounds = (await next.boundingBox())!;
    const hintBounds = (await hint.boundingBox())!;
    expect(hintBounds.x).toBeGreaterThanOrEqual(nextBounds.x + nextBounds.width);
    await next.click();
    await expect(next).toBeFocused();
    await expect(hint.filter({ hasText: /^Work$/u })).toHaveCount(0);
  });
}
for (const mobile of [false, true]) {
  test(`Activity shortcut owns Ctrl and Cmd Shift E outside Terminal: ${mobile ? 'mobile' : 'desktop'}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: mobile ? 390 : 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(
      `${fixture.url}icon-system.html?navigation=1&terminal-boundary=1${mobile ? '&mobile=1' : ''}`
    );
    const recent = page.locator('.activity-center-trigger');
    await expect(recent).toHaveAttribute('aria-expanded', 'false');
    const work = page.getByRole('button', { name: 'Work', exact: true });
    if (!mobile) await work.focus();
    for (const modifier of ['Control', 'Meta']) {
      await page.keyboard.press(`${modifier}+Shift+E`);
      await expect(recent).toHaveAttribute('aria-expanded', 'true');
      if (!mobile) await expect(work).toBeFocused();
      const repeated = await page.evaluate(() => {
        const event = new KeyboardEvent('keydown', {
          key: 'E',
          ctrlKey: true,
          shiftKey: true,
          repeat: true,
          cancelable: true,
          bubbles: true
        });
        document.body.dispatchEvent(event);
        return event.defaultPrevented;
      });
      expect(repeated).toBe(true);
      await expect(recent).toHaveAttribute('aria-expanded', 'true');
      await page.keyboard.press(`${modifier}+Shift+E`);
      await expect(recent).toHaveAttribute('aria-expanded', 'false');
    }
    for (const extra of [{ isComposing: true }, { altKey: true }, { shiftKey: false }]) {
      expect(
        await page.evaluate((extra) => {
          const event = new KeyboardEvent('keydown', {
            key: 'E',
            ctrlKey: true,
            shiftKey: true,
            cancelable: true,
            bubbles: true,
            ...extra
          });
          document.body.dispatchEvent(event);
          return event.defaultPrevented;
        }, extra)
      ).toBe(false);
      await expect(recent).toHaveAttribute('aria-expanded', 'false');
    }
    await page.evaluate(() => {
      const terminal = document.querySelector('.admin-terminal')!;
      const input = document.createElement('input');
      input.setAttribute('aria-label', 'Terminal shortcut boundary');
      terminal.append(input);
    });
    // Dispatch at the terminal target: the navigation-only mobile fixture keeps its drawer focus trap active.
    expect(
      await page.getByLabel('Terminal shortcut boundary').evaluate((input) => {
        const event = new KeyboardEvent('keydown', {
          key: 'E',
          ctrlKey: true,
          shiftKey: true,
          cancelable: true,
          bubbles: true
        });
        input.dispatchEvent(event);
        return event.defaultPrevented;
      })
    ).toBe(false);
    await expect(recent).toHaveAttribute('aria-expanded', 'false');
    await recent.click();
    await expect(recent).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Control+Shift+E');
    await expect(recent).toHaveAttribute('aria-expanded', 'false');
    // Removing the owning view must also remove its global shortcut listener.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { unmount(): void };
      };
      app.__vue_app__.unmount();
    });
    expect(
      await page.evaluate(() => {
        const event = new KeyboardEvent('keydown', {
          key: 'E',
          ctrlKey: true,
          shiftKey: true,
          cancelable: true,
          bubbles: true
        });
        document.body.dispatchEvent(event);
        return event.defaultPrevented;
      })
    ).toBe(false);
  });

  test(`Navigation icons stay centered with recent-session badges: ${mobile ? 'mobile' : 'desktop'}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: mobile ? 390 : 1280, height: 900 });
    for (const count of [0, 6, 12, 120]) {
      await page.goto(
        `${fixture.url}icon-system.html?navigation=full&count=${count}${mobile ? '&mobile=1' : ''}`
      );
      const trigger = page.locator('.activity-center-trigger');
      const icon = trigger.locator('[data-mar-icon="activity-inbox"]');
      await expect(icon).toBeVisible();
      const bounds = await trigger.boundingBox();
      const entry = await page.locator('.activity-reference').boundingBox();
      const graphic = await icon.boundingBox();
      expect(graphic!.width).toBe(22);
      await expect(
        page.locator(
          mobile
            ? '.activity-rail-mini-apps [data-mar-icon="mini-apps"]'
            : '.nav-menu-button [data-mar-icon="workspace"]'
        )
      ).toHaveCSS('width', mobile ? '20px' : '22px');
      expect(bounds!.width).toBeGreaterThanOrEqual(entry!.width - 4);
      expect(
        Math.abs(graphic!.x + graphic!.width / 2 - entry!.x - entry!.width / 2)
      ).toBeLessThanOrEqual(1);
      if (count) {
        const badge = trigger.locator('.activity-entry-running');
        await expect(badge).toBeVisible();
        const badgeBounds = await badge.boundingBox();
        expect(badgeBounds!.x + badgeBounds!.width).toBeLessThanOrEqual(
          bounds!.x + bounds!.width + (mobile ? 9 : 0)
        );
      } else await expect(trigger.locator('.activity-entry-running')).toHaveCount(0);
      await expect(trigger).toHaveAccessibleDescription(
        `Active tasks: ${count}, 0 unread notifications`
      );
      await trigger.click();
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      if (mobile) await trigger.click();
      else await trigger.press('Escape');
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      const focusableTags = await page.locator('.activity-reference').evaluate((el) =>
        Array.from(el.querySelectorAll<HTMLElement>('*'))
          .filter((child) => child.tabIndex >= 0)
          .map((child) => child.tagName)
      );
      expect(focusableTags).toEqual(['BUTTON']);
      for (const key of ['Enter', 'Space']) {
        await trigger.press(key);
        await expect(trigger).toHaveAttribute('aria-expanded', 'true');
        if (mobile) await trigger.press(key);
        else await trigger.press('Escape');
        await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      }
    }
  });
}
