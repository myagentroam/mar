import { expect, test } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  // Scan only the fixtures used here so unrelated imports cannot trigger a mid-test Vite reload.
  fixture = await startCustomThemeFixture([
    'test/e2e/support/icon-system.html',
    'test/e2e/support/file-tree.html',
    'test/e2e/support/workspace-tabs.html',
    'test/e2e/support/file-tabs.html',
    'test/e2e/support/visual-alignment.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});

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

for (const width of [390, 1280]) {
  for (const theme of ['dark', 'light']) {
    test(`Navigation group keeps dedicated themed icons and matched outer strokes: ${theme} ${width}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `${fixture.url}icon-system.html?navigation=full&theme=${theme}${width === 390 ? '&mobile=1' : ''}`
      );
      const rail = page.locator('.activity-rail');
      if (width === 390) await page.getByTestId('workbench-brand').getByRole('button').click();
      const role = width === 390 ? 'menuitemradio' : 'button';
      const chat = page.getByRole(role, { name: 'Conversations', exact: true });
      const icon = chat.locator('svg[data-mar-icon="conversation"]');
      const work = page.getByRole(role, { name: 'Work', exact: true });
      // Conversations share the Work navigation entry, even in the expanded icon fixture.
      if (width === 390) {
        await expect(work).toBeChecked();
        await expect(chat).not.toBeChecked();
      } else {
        await expect(work).toHaveAttribute('aria-current', 'page');
        await expect(chat).not.toHaveAttribute('aria-current', 'page');
      }
      await expect(icon).toBeVisible();
      await expect(icon).toHaveAttribute('aria-hidden', 'true');
      const workIcon = work.locator('[data-mar-icon=workspace]');
      await expect(workIcon).toHaveCSS(
        'stroke',
        await work.evaluate((el) => getComputedStyle(el).color)
      );
      await expect(icon).toHaveCSS(
        'width',
        await workIcon.evaluate((el) => getComputedStyle(el).width)
      );
      const expectedStroke = await chat.evaluate((item, mobile) => {
        if (!mobile) return getComputedStyle(item).color;
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-ui-text-secondary)';
        item.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      }, width === 390);
      await expect(icon).toHaveCSS('stroke', expectedStroke);
      // The sparkle keeps its own stroke width outside the navigation menu too.
      await expect(page.locator('[data-mar-icon="automation"] path').last()).toHaveAttribute(
        'stroke-width',
        '1.55'
      );
      if (width === 390) await page.keyboard.press('Escape');
      const appsEntry = rail.getByRole('button', { name: 'MAR Mini Apps', exact: true });
      const diagnostics = rail.getByRole('button', { name: 'Web performance diagnostics' });
      const help = rail.getByRole('link', { name: 'Help', exact: true });
      const appsIcon = appsEntry.locator('[data-mar-icon="mini-apps"]');
      await expect(appsIcon).toBeVisible();
      if (width === 390) {
        // Compare the drawn outlines, not the differently sized SVG canvases.
        const outlineHeight = (svg: SVGSVGElement) =>
          (svg.getBBox().height + parseFloat(getComputedStyle(svg).strokeWidth)) *
          svg.getScreenCTM()!.d;
        const appsHeight = await appsIcon.evaluate(outlineHeight);
        const inboxHeight = await rail
          .locator('[data-mar-icon="activity-inbox"]')
          .evaluate(outlineHeight);
        expect(Math.abs(appsHeight - inboxHeight)).toBeLessThan(1);
        await expect(diagnostics).toHaveCount(0);
        await expect(help).toHaveCount(0);
      } else {
        await expect(diagnostics.locator('[data-mar-icon="info"]')).toBeVisible();
        const helpIcon = help.locator('[data-mar-icon="help"]');
        await expect(helpIcon).toBeVisible();
        await expect(helpIcon).toHaveCSS('stroke-width', '1.75px');
      }
      const group = rail.locator(
        'button.nav-menu-button > svg.mar-icon, button.nav-menu-button .nav-item-content > svg.mar-icon, .activity-center-trigger > svg.mar-icon'
      );
      await expect(group).toHaveCount(width === 390 ? 2 : 8);
      const strokes = await group.evaluateAll((icons) =>
        icons.map((icon) => ({
          name: icon.getAttribute('data-mar-icon'),
          width: icon.getBoundingClientRect().width,
          strokes: [...icon.querySelectorAll<SVGGraphicsElement>('path, rect, circle')]
            .filter((part) => getComputedStyle(part).stroke !== 'none')
            .map((part) => {
              const matrix = part.getScreenCTM()!;
              return (
                parseFloat(getComputedStyle(part).strokeWidth) * Math.hypot(matrix.a, matrix.b)
              );
            })
        }))
      );
      for (const { name, width: iconWidth, strokes: parts } of strokes) {
        if (name !== 'mini-apps' && name !== 'info') expect(iconWidth, name ?? '').toBe(22);
        else expect(iconWidth, name ?? '').toBeGreaterThan(0);
        expect(parts.length, name ?? '').toBeGreaterThan(0);
        if (name === 'automation') expect(parts).toHaveLength(2);
        for (const stroke of parts) {
          expect(stroke, name ?? '').toBeCloseTo((1.55 * iconWidth) / 24, 2);
        }
      }
      await rail.screenshot({ path: testInfo.outputPath('navigation-group.png') });
    });
  }
}

for (const [theme, width] of [
  ['dark', 390],
  ['light', 1280]
] as const) {
  test(`Shared icon catalog inherits color and stays inside its canvas: ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture.url}icon-system.html?theme=${theme}`);
    const gallery = page.locator('.icon-review-grid');
    await expect(gallery).toBeVisible();
    await expect(gallery.locator('[data-mar-icon="automation"] path').first()).toHaveCSS(
      'stroke-width',
      '1.75px'
    );
    const graphics = await gallery.locator('svg[data-mar-icon]').evaluateAll(async (elements) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 90;
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      const results = [];
      for (const element of elements) {
        const svg = element as SVGSVGElement;
        const viewBox = svg.viewBox.baseVal;
        const style = getComputedStyle(svg);
        const sample = svg.cloneNode(true) as SVGSVGElement;
        // A padded canvas exposes clipped paint without overestimating rotated path bounds.
        sample.setAttribute('viewBox', '-3 -3 30 30');
        sample.setAttribute('width', '90');
        sample.setAttribute('height', '90');
        sample.style.color = style.color;
        const image = new Image();
        image.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(sample))}`;
        await image.decode();
        context.clearRect(0, 0, 90, 90);
        context.drawImage(image, 0, 0);
        const { data } = context.getImageData(0, 0, 90, 90);
        let visible = false;
        let fits = true;
        for (let y = 0; y < 90; y++) {
          for (let x = 0; x < 90; x++) {
            if (data[(y * 90 + x) * 4 + 3]! < 128) continue;
            visible = true;
            if (x < 9 || x >= 81 || y < 9 || y >= 81) fits = false;
          }
        }
        results.push({
          name: svg.dataset.marIcon!,
          themed: style.stroke === style.color,
          canvas: [viewBox.x, viewBox.y, viewBox.width, viewBox.height],
          visible,
          fits
        });
      }
      return results;
    });
    expect(graphics.length).toBeGreaterThan(0);
    for (const graphic of graphics) {
      expect(graphic, graphic.name).toMatchObject({
        themed: true,
        canvas: [0, 0, 24, 24],
        visible: true,
        fits: true
      });
    }
  });

  test(`Visibility controls share the eye family without changing their behavior: ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(`${fixture.url}icon-system.html?visibility-controls=1&theme=${theme}`);
    const passwordToggle = page.getByRole('button', { name: 'Show password', exact: true });
    const secretShow = page.getByRole('button', { name: 'Show Secret', exact: true });
    const secretHide = page.getByRole('button', { name: 'Hide Secret', exact: true });
    const password = page.getByPlaceholder('Example password');

    await expect(password).toHaveAttribute('type', 'password');
    await expect(passwordToggle.locator('svg')).toHaveAttribute('data-mar-icon', 'view-off');
    await expect(secretShow.locator('svg')).toHaveAttribute('data-mar-icon', 'view');
    await passwordToggle.click();
    await secretShow.click();
    await expect(password).toHaveAttribute('type', 'text');
    await expect(passwordToggle.locator('svg')).toHaveAttribute('data-mar-icon', 'view');
    await expect(secretHide.locator('svg')).toHaveAttribute('data-mar-icon', 'view-off');
    await expect(page.getByText('fixture-secret', { exact: true })).toBeVisible();
    await page.getByTestId('visibility-controls').screenshot({
      path: testInfo.outputPath('visibility-controls.png')
    });
    await secretHide.click();
    await expect(page.getByText('fixture-secret', { exact: true })).toHaveCount(0);
  });
}

test('Activity rail keeps separate hover surfaces for icon actions and navigation', async ({
  page
}) => {
  for (const [theme, hoverOverlay, rowHover, selection] of [
    ['dark', 'rgba(255, 255, 255, 0.1)', 'rgb(46, 46, 46)', 'rgb(55, 55, 55)'],
    ['light', 'rgba(0, 95, 214, 0.08)', 'rgb(232, 241, 255)', 'rgb(220, 233, 255)']
  ] as const) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${fixture.url}icon-system.html?navigation=1&theme=${theme}`);
    const rail = page.locator('.activity-rail');
    const diagnostics = rail.getByRole('button', { name: 'Web performance diagnostics' });
    const work = rail.getByRole('button', { name: 'Work', exact: true });
    await diagnostics.hover();
    await expect(diagnostics).toHaveCSS('background-color', hoverOverlay);
    await expect(diagnostics).toHaveAttribute('aria-expanded', 'false');
    await expect(work).toHaveAttribute('aria-current', 'page');
    await expect(work).toHaveCSS('background-color', selection);
    await work.hover();
    await expect(work).toHaveCSS('background-color', selection);
    const inactive = rail.getByRole('button', { name: 'Conversations', exact: true });
    await inactive.hover();
    await expect(inactive).toHaveCSS('background-color', rowHover);

    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(`${fixture.url}icon-system.html?navigation=1&theme=${theme}&mobile=1`);
    await expect(rail.getByRole('link', { name: 'Help', exact: true })).toHaveCount(0);
    const logo = page.getByRole('button', { name: 'MyAgentRoam menu' });
    await logo.hover();
    await expect(logo).toHaveCSS('background-color', hoverOverlay);
  }
});

for (const { theme, locale } of [
  { theme: 'dark', locale: 'zh-CN' },
  { theme: 'light', locale: 'en-US' }
]) {
  for (const width of [320, 390, 430, 1024, 1280]) {
    test(`Activity badges do not move or cover navigation icons: ${theme} ${locale} ${width}`, async ({
      page
    }, testInfo) => {
      const mobile = width < 768;
      await page.setViewportSize({ width, height: 900 });
      const url = `${fixture.url}icon-system.html?navigation=1&theme=${theme}&locale=${locale}${mobile ? '&mobile=1' : ''}`;
      await page.goto(`${url}&count=0`);
      const buttons = page.locator('.activity-rail nav button');
      const trigger = page.locator('.activity-center-trigger');
      await expect(trigger).toBeVisible();
      const baseline = await buttons.evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().toJSON())
      );
      await page.goto(`${url}&count=99&unread=1&unreadCount=120`);
      const badge = trigger.locator('.activity-entry-count');
      const running = trigger.locator('.activity-entry-running');
      await expect(badge).toHaveText('99+');
      await expect(running).toBeVisible();
      await expect(trigger).toHaveAttribute('aria-description', /99|120/);
      await expect(badge).toHaveCSS('pointer-events', 'none');
      const positions = await buttons.evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().toJSON())
      );
      expect(positions).toEqual(baseline);
      const bounds = (await badge.boundingBox())!;
      const navigation = (await page.locator('.activity-rail nav').boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(navigation.x);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(navigation.x + navigation.width);
      const otherIcons = await buttons
        .locator('.mar-icon:not([data-mar-icon="activity-inbox"])')
        .evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().toJSON())
        );
      for (const icon of otherIcons) {
        const overlaps =
          bounds.x < icon.right &&
          bounds.x + bounds.width > icon.left &&
          bounds.y < icon.bottom &&
          bounds.y + bounds.height > icon.top;
        expect(overlaps).toBe(false);
      }
      if (mobile) await expect(trigger).toHaveCSS('width', '36px');
      await trigger.click();
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await expect(running).toBeVisible();
      await expect(badge).toBeVisible();
      const selectedBackground = await trigger.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      expect(await badge.evaluate((element) => getComputedStyle(element).boxShadow)).toContain(
        selectedBackground
      );
      if (mobile) await trigger.click();
      else await trigger.press('Escape');
      if (mobile)
        await page.screenshot({
          path: testInfo.outputPath(`activity-${width}.png`),
          clip: { x: 0, y: 0, width, height: 84 }
        });
    });
  }
  test(`Mobile activity unread-only and running indicators: ${theme} ${locale}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 900 });
    const url = `${fixture.url}icon-system.html?navigation=1&mobile=1&theme=${theme}&locale=${locale}`;
    await page.goto(`${url}&count=1&unread=1`);
    const trigger = page.locator('.activity-center-trigger');
    await expect(trigger.locator('.activity-entry-count')).toHaveText('1');
    await expect(trigger.locator('.activity-entry-running')).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('activity-one-unread.png'),
      clip: { x: 0, y: 0, width: 390, height: 84 }
    });
    await page.goto(`${url}&count=0&unread=1`);
    const badge = trigger.locator('.activity-entry-count');
    await expect(badge).toHaveText('1');
    await expect(trigger.locator('.activity-entry-running')).toHaveCount(0);
    const icon = (await trigger.locator('[data-mar-icon="activity-inbox"]').boundingBox())!;
    const marker = (await badge.boundingBox())!;
    expect(marker.x).toBeLessThan(icon.x + icon.width);
    expect(marker.x + marker.width).toBeGreaterThan(icon.x + icon.width);
    expect(marker.y).toBeLessThan(icon.y + icon.height / 2);
    await page.screenshot({
      path: testInfo.outputPath('activity-unread-only.png'),
      clip: { x: 0, y: 0, width: 390, height: 84 }
    });
    await trigger.click();
    await page.getByRole('tab', { name: locale === 'zh-CN' ? /^通知/ : /^Notifications/ }).click();
    await page.locator('.workbench-notification-mark-all').click();
    await expect(badge).toHaveCount(0);
  });
}

for (const theme of ['dark', 'light']) {
  for (const count of [0, 1, 99, 120]) {
    test(`Desktop activity badge preserves unread count and centered rail: ${theme}, ${count}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.goto(
        `${fixture.url}icon-system.html?navigation=1&theme=${theme}&locale=en-US&count=${count}&unread=1&unreadCount=${count || 1}`
      );
      const trigger = page.locator('.activity-center-trigger');
      const badge = trigger.locator('.activity-entry-count');
      await expect(badge).toHaveText(count > 99 ? '99+' : String(count || 1));
      await expect(trigger).toHaveAttribute('aria-description', new RegExp(`${count || 1} unread`));
      const geometry = await badge.evaluate((element) => {
        const nav = element.closest('nav')!;
        const rect = element.getBoundingClientRect();
        const navRect = nav.getBoundingClientRect();
        return {
          scrollWidth: nav.scrollWidth,
          clientWidth: nav.clientWidth,
          left: rect.left,
          right: rect.right,
          navLeft: navRect.left,
          navRight: navRect.right
        };
      });
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
      expect(geometry.left).toBeGreaterThanOrEqual(geometry.navLeft);
      expect(geometry.right).toBeLessThanOrEqual(geometry.navRight);
      const rail = (await page.locator('.activity-rail').boundingBox())!;
      for (const icon of [
        trigger.locator('[data-mar-icon="activity-inbox"]'),
        page.locator('.nav-menu-button [data-mar-icon="workspace"]')
      ]) {
        const bounds = (await icon.boundingBox())!;
        expect(Math.abs(bounds.x + bounds.width / 2 - rail.x - rail.width / 2)).toBeLessThanOrEqual(
          1
        );
      }
      if (count === 1)
        await page.locator('.activity-rail').screenshot({ path: testInfo.outputPath('rail.png') });
    });
  }
}

test('Narrow desktop sidebar width includes the activity rail', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await page.goto(`${fixture.url}icon-system.html?navigation=1&locale=en-US&count=99&unread=1`);
  const badge = page.locator('.activity-center-trigger .activity-entry-count');
  await expect(badge).toHaveText('1');
  const widths = await badge.evaluate((element) => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    const probe = document.createElement('div');
    probe.style.width = 'var(--mar-workbench-sidebar-total-width)';
    root.append(probe);
    const total = probe.getBoundingClientRect().width;
    probe.remove();
    return {
      total,
      rail: Number.parseFloat(style.getPropertyValue('--mar-activity-rail-width')),
      sidebar: Number.parseFloat(style.getPropertyValue('--mar-workbench-sidebar-width')),
      width: element.clientWidth,
      contentWidth: element.scrollWidth
    };
  });
  expect(widths.total).toBe(widths.rail + widths.sidebar);
  expect(widths.rail).toBe(52);
  expect(widths.contentWidth).toBeLessThanOrEqual(widths.width);
});

test('Current navigation marker survives the keyboard focus ring in forced colors', async ({
  page
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}icon-system.html?navigation=full&theme=dark`);
  const work = page.getByRole('button', { name: 'Work', exact: true });
  await expect(work).toHaveAttribute('aria-current', 'page');
  await work.focus();
  await work.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(work).toBeFocused();
  await expect(work).toHaveCSS('outline-style', 'solid');
  const marker = () => work.evaluate((el) => getComputedStyle(el, '::after').borderTopStyle);
  expect(await marker()).toBe('dashed');
  await work.press('Tab');
  await expect(work).not.toBeFocused();
  expect(await marker()).toBe('dashed');
});

test('Desktop badge overflow does not intercept adjacent content and navigation can scroll', async ({
  page
}) => {
  await page.setViewportSize({ width: 800, height: 320 });
  await page.goto(`${fixture.url}icon-system.html?navigation=1&locale=en-US&count=99&unread=1`);
  const nav = page.locator('.activity-rail nav');
  const badge = page.locator('.activity-center-trigger .activity-entry-count');
  await expect(badge).toBeVisible();
  const railBounds = (await page.locator('.activity-rail').boundingBox())!;
  const workspaceIcon = (await page
    .locator('.nav-menu-button [data-mar-icon="workspace"]')
    .boundingBox())!;
  expect(
    Math.abs(workspaceIcon.x + workspaceIcon.width / 2 - railBounds.x - railBounds.width / 2)
  ).toBeLessThanOrEqual(1);
  const point = await badge.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const rail = element.closest('.activity-rail')!.getBoundingClientRect();
    const target = document.createElement('button');
    target.id = 'badge-adjacent-target';
    Object.assign(target.style, {
      position: 'fixed',
      left: `${rail.right}px`,
      top: `${rect.top}px`,
      width: '18px',
      height: `${rect.height}px`
    });
    document.body.append(target);
    return { x: rail.right + 5, y: rect.top + rect.height / 2 };
  });
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, point)).toBe(
    'badge-adjacent-target'
  );
  await page.mouse.move(
    workspaceIcon.x + workspaceIcon.width / 2,
    workspaceIcon.y + workspaceIcon.height / 2
  );
  await page.mouse.wheel(0, 300);
  await expect.poll(() => nav.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const scroll = await nav.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    height: element.clientHeight,
    scrollWidth: element.scrollWidth,
    width: element.clientWidth
  }));
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.height);
  expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.width);
});

test('Conversation disclosure arrows share MAR geometry and retain nested keyboard toggles', async ({
  page
}) => {
  await page.goto(`${fixture.url}icon-system.html?disclosure=1`);
  const details = page.locator('.conversation-record-group').first();
  const summary = details.locator(':scope > summary');
  const icon = summary.locator(':scope > svg[data-mar-icon="chevron-right"]');
  await expect(icon).toBeVisible();
  await expect(icon).toHaveAttribute('aria-hidden', 'true');
  expect(await summary.evaluate((el) => getComputedStyle(el, '::before').content)).toBe('none');
  await icon.click();
  await expect(details).toHaveAttribute('open', '');
  await expect
    .poll(() => icon.evaluate((el) => getComputedStyle(el).transform))
    .toBe('matrix(0, 1, -1, 0, 0, 0)');
  const nested = details.locator(':scope > details').first();
  const nestedSummary = nested.locator(':scope > summary');
  await expect(nestedSummary.locator('svg[data-mar-icon="chevron-right"]')).toBeVisible();
  await nestedSummary.focus();
  await page.keyboard.press('Enter');
  await expect(nested).toHaveAttribute('open', '');
  await summary.focus();
  await page.keyboard.press('Space');
  await expect(details).not.toHaveAttribute('open');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await icon.evaluate((el) => getComputedStyle(el).transitionDuration)).toBe('0s');
});

test('Usage records are directly accessible in newest-first order without column sorting', async ({
  page
}) => {
  await page.goto(`${fixture.url}icon-system.html?usage=1`);
  await expect(page.getByRole('heading', { name: 'Usage records', exact: true })).toBeVisible();
  const table = page
    .getByRole('table')
    .filter({ has: page.getByRole('columnheader', { name: 'Time', exact: true }) });
  const timeHeader = table.getByRole('columnheader', { name: 'Time', exact: true });
  await expect(timeHeader).toBeVisible();
  await expect(table.getByRole('columnheader').getByRole('button')).toHaveCount(0);
  await expect(
    table
      .locator('tbody')
      .getByRole('row')
      .getByRole('cell', { name: /model$/ })
  ).toHaveText(['Z - Latest model', 'A - Earlier model']);
});

test('Quick-open disclosures replace browser markers without losing keyboard access', async ({
  page
}) => {
  await page.route('**/api/**', (route) =>
    route.fulfill({
      status: 503,
      json: { code: 'FIXTURE_QUERY_FAILED', message: 'Fixture query unavailable' }
    })
  );
  await page.goto(`${fixture.url}icon-system.html?quick-open=1`);
  await page.getByRole('textbox', { name: 'Quick Open', exact: true }).fill('missing');
  const details = page.locator('details').first();
  const summary = details.locator(':scope > summary');
  const icon = summary.locator('svg[data-mar-icon="chevron-right"]');
  await expect(icon).toBeVisible();
  expect(await summary.evaluate((el) => getComputedStyle(el).listStyleType)).toBe('none');
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(details).toHaveAttribute('open', '');
  await expect
    .poll(() => icon.evaluate((el) => getComputedStyle(el).transform))
    .toBe('matrix(0, 1, -1, 0, 0, 0)');
  await page.keyboard.press('Space');
  await expect(details).not.toHaveAttribute('open');
});

for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`Terminal and workspace session close controls match in ${theme} at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.route('**/api/terminals**', (route) =>
        route.fulfill({
          json:
            route.request().method() === 'POST'
              ? {
                  terminal: {
                    id: 'fixture-terminal',
                    workspaceId: 'project',
                    profileId: 'shell',
                    state: 'RUNNING',
                    latestSequence: 0
                  }
                }
              : { terminals: [] }
        })
      );
      await page.goto(
        `${fixture.url}icon-system.html?terminal=1&compare-tabs=1${theme === 'daylight' ? '&theme=light' : ''}`
      );
      if (width > 767) await page.getByRole('button', { name: 'Expand terminal' }).click();
      const session = page.getByRole('button', { name: 'Close Session', exact: true });
      const terminal = page.getByRole('button', { name: 'Close terminal 1', exact: true });
      await expect(session).toBeVisible();
      await expect(terminal).toBeVisible();
      await expect(session).toHaveClass(/\bmar-tab-close\b/u);
      await expect(terminal).toHaveClass(/\bmar-tab-close\b/u);
      const metrics = (element: HTMLElement) => {
        const style = getComputedStyle(element);
        const icon = getComputedStyle(element.querySelector('svg')!);
        return [
          style.width,
          style.height,
          style.borderRadius,
          style.color,
          icon.width,
          icon.height
        ];
      };
      expect(await terminal.evaluate(metrics)).toEqual(await session.evaluate(metrics));
      await session.hover();
      const sessionHover = await session.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.color, style.backgroundColor];
      });
      // Check each hover from outside the targets so pending tooltip handoffs cannot race.
      await page.mouse.move(0, 0);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      await terminal.hover();
      expect(
        await terminal.evaluate((element) => {
          const style = getComputedStyle(element);
          return [style.color, style.backgroundColor];
        })
      ).toEqual(sessionHover);
      if (width > 767) await expect(page.getByRole('tooltip')).toHaveText('Close terminal 1');
      await page.mouse.move(0, 0);
      await page.getByRole('tab', { name: 'Session', exact: true }).press('Tab');
      await expect(session).toBeFocused();
      await expect(session).toHaveCSS('outline-style', 'solid');
      const sessionOutline = await session.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.outlineWidth, style.outlineColor];
      });
      await expect(session).toHaveCSS('outline-offset', '-2px');
      await page.getByRole('tab', { name: 'Terminal 1', exact: true }).press('Tab');
      await expect(terminal).toBeFocused();
      await expect(terminal).toHaveCSS('outline-style', 'solid');
      await expect(terminal).toHaveCSS('outline-offset', '-2px');
      expect(
        await terminal.evaluate((element) => {
          const style = getComputedStyle(element);
          return [style.outlineWidth, style.outlineColor];
        })
      ).toEqual(sessionOutline);
    });
  }
}

test('Aside add menu lists Terminal before Browser', async ({ page }) => {
  await page.route('**/api/terminals**', (route) => route.fulfill({ json: { terminals: [] } }));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}icon-system.html?terminal=1&compare-tabs=1&aside-tools=1`);
    await page.getByRole('button', { name: 'Add Aside tab' }).click();
    await expect(
      page.getByRole('menu', { name: 'Add Aside tab' }).getByRole('menuitem')
    ).toHaveText(['Terminal', 'Browser']);
  }
});

test('Terminal close icons preserve accessible names and close only the selected terminal', async ({
  page
}) => {
  const closed: string[] = [];
  await page.route('**/api/terminals**', async (route) => {
    if (route.request().method() === 'DELETE') {
      closed.push(new URL(route.request().url()).pathname);
      await route.fulfill({ status: 204 });
    } else if (route.request().method() === 'POST') {
      await route.fulfill({
        json: {
          terminal: {
            id: 'fixture-terminal',
            workspaceId: 'project',
            profileId: 'shell',
            state: 'RUNNING',
            latestSequence: 0
          }
        }
      });
    } else {
      await route.fulfill({ json: { terminals: [] } });
    }
  });
  await page.goto(`${fixture.url}icon-system.html?terminal=1`);
  const close = page.getByRole('button', { name: 'Close terminal 1', exact: true });
  await expect(close).toBeVisible();
  await expect(close.locator('svg[data-mar-icon="close"][aria-hidden="true"]')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(close.locator('svg')).toHaveCSS('width', '14px');
  await expect(page.locator('.terminal-tab-add svg')).toHaveCSS('width', '18px');
  await close.focus();
  await page.keyboard.press('Enter');
  await expect(close).toHaveCount(0);
  expect(closed).toEqual(['/api/terminals/fixture-terminal']);
});

test('Terminal creation leaves shell selection to the Node even with multiple profiles', async ({
  page
}) => {
  const opens: unknown[] = [];
  await page.route('**/api/terminals**', async (route) => {
    if (route.request().method() === 'POST') {
      opens.push(route.request().postDataJSON());
      await route.fulfill({
        json: {
          terminal: {
            id: `fixture-terminal-${opens.length}`,
            workspaceId: 'project',
            profileId: 'shell',
            state: 'RUNNING',
            latestSequence: 0
          }
        }
      });
    } else {
      await route.fulfill({ json: { terminals: [] } });
    }
  });
  for (const theme of ['light', 'dark']) {
    for (const width of [320, 390, 430]) {
      const start = opens.length;
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}icon-system.html?terminal=1&multipleProfiles=1&theme=${theme}`
      );
      await expect(page.getByRole('tab', { name: 'Terminal 1', exact: true })).toBeVisible();
      const header = page.locator('.admin-terminal-header');
      await expect(header.getByRole('combobox')).toHaveCount(0);
      await expect(header.locator('.admin-terminal-actions')).toHaveCount(0);
      const add = header.getByRole('button', { name: 'New terminal', exact: true });
      await expect(add).toBeInViewport({ ratio: 1 });
      expect(await header.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await add.click();
      await expect(page.getByRole('tab', { name: 'Terminal 2', exact: true })).toBeVisible();
      expect(opens).toHaveLength(start + 2);
      for (const request of opens.slice(start)) expect(request).not.toHaveProperty('profileId');
    }
  }
});

test('Touch usage counts reveal exact values and cache details without requiring focus', async ({
  browser
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}icon-system.html?usage=1&touch-details=1`);
    const overview = page.locator('.overview-cell').first();
    const input = overview.locator('.usage-count').nth(0);
    const cache = overview.locator('.usage-count').nth(1);
    const hint = page.locator('[role="tooltip"]:visible');
    await expect(input).not.toContainText('1,234,567');
    await input.tap();
    await expect(hint).toHaveText('1,234,567');
    await cache.tap();
    await expect(hint).toContainText('Cache read tokens: 345,678');
    await expect(hint).toContainText('Cache write tokens: 2,345');
    await expect(hint).toHaveCount(1);
    await overview.locator('h3').tap();
    await expect(hint).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('Usage chart hover details do not create a focus outline', async ({ page }) => {
  for (const theme of ['light', 'dark']) {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}icon-system.html?usage=1&theme=${theme}`);
      await expect(
        page.getByRole('heading', { name: 'Usage statistics', exact: true })
      ).toBeVisible();
      await expect(
        page.getByText('Agent usage for the current account', { exact: true })
      ).toBeVisible();
      const bucket = page.locator('.trend-bucket').first();
      const hint = page.locator('[role="tooltip"]:visible');
      await bucket.hover();
      await expect(hint).toContainText('Input tokens:');
      await expect(bucket).not.toBeFocused();
      await expect(bucket.locator('.bucket-hit-area')).toHaveCSS('stroke', 'none');
      await page.getByRole('heading', { name: 'Usage statistics', exact: true }).hover();
      await expect(hint).toHaveCount(0);
    }
  }
});

test('Usage chart dimensions do not leak into calendar icons', async ({ page }) => {
  await page.goto(`${fixture.url}icon-system.html?usage=1`);
  const chart = page.locator('[data-testid="usage-statistics"] svg.usage-trend-chart');
  await expect(chart).toBeVisible();
  const chartSize = await chart.evaluate((svg) => ({
    height: svg.getBoundingClientRect().height,
    expected: 8 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
  }));
  expect(chartSize.height).toBeCloseTo(chartSize.expected, 0);
  await expect(page.locator('.mar-ui-loading[data-variant=page]')).toBeHidden();
  await page.getByRole('combobox', { name: 'Time range', exact: true }).click();
  await page.getByRole('option', { name: 'Custom range', exact: true }).click();
  await page.getByPlaceholder('Start time', { exact: true }).click();
  const arrow = page
    .locator('.mar-ui-date-picker__popup:visible [data-mar-icon="chevron-left"]:visible')
    .first();
  await expect(arrow).toBeVisible();
  const height = await arrow.evaluate((svg) => Number.parseFloat(getComputedStyle(svg).height));
  expect(height).toBeGreaterThan(0);
  expect(height).toBeLessThanOrEqual(24);
});

test('Management errors render a MAR service icon outside the component tree', async ({ page }) => {
  await page.goto(`${fixture.url}icon-system.html?failure=1`);
  await page
    .getByTestId('management')
    .getByRole('button', { name: 'View email templates', exact: true })
    .click();
  const message = page.locator('.mar-message');
  await expect(message).toContainText('Template request failed');
  await expect(message.locator('[data-mar-icon="error"]')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Email templates', exact: true })).toBeVisible();
});

test('Session search clear and busy guards preserve their behavior', async ({ page }) => {
  await page.goto(`${fixture.url}icon-system.html`);
  const search = page.locator('.session-search input');
  const action = page.locator('.session-search .mar-ui-input .session-search-button');
  const bounds = await action.boundingBox();
  const magnifier = page.locator(
    '.session-search .mar-ui-input [data-mar-icon="search"]:not(button *)'
  );
  const refresh = action.locator('[data-mar-icon="refresh"]');
  await expect(magnifier).toBeVisible();
  await expect(refresh).toBeVisible();
  await expect(action).toHaveAccessibleName('Refresh workspace sessions');
  await action.click();
  await expect(page.getByTestId('searched')).toHaveText('refreshed');
  await search.fill('review');
  await expect(magnifier).toBeVisible();
  await expect(action.locator('[data-mar-icon="search"]')).toBeVisible();
  await expect(action).toHaveAccessibleName('Search sessions');
  await search.press('Enter');
  await expect(page.getByTestId('searched')).toHaveText('review');
  await expect(refresh).toBeVisible();
  await expect(action).toHaveAccessibleName('Refresh search results');
  await search.fill('updated');
  await expect(action).toHaveAccessibleName('Search sessions');
  await action.click();
  await expect(page.getByTestId('searched')).toHaveText('updated');
  await search.hover();
  expect(await action.boundingBox()).toEqual(bounds);
  await page.locator('.session-search [data-mar-icon="clear-input"]').click();
  await expect(search).toHaveValue('');
  await expect(magnifier).toBeVisible();
  await expect(refresh).toBeVisible();
  await expect(action).toHaveAccessibleName('Refresh workspace sessions');
  expect(await action.boundingBox()).toEqual(bounds);
  await expect(page.getByTestId('searched')).toHaveText('');
  const limitQuery = 'a'.repeat(160);
  await search.fill(limitQuery);
  await search.press('Enter');
  await expect(page.getByTestId('searched')).toHaveText(limitQuery);
  await search.press('End');
  await search.press('b');
  await expect(search).toHaveValue(limitQuery);
  await expect(action).toHaveAccessibleName('Refresh search results');
  await page.goto(`${fixture.url}icon-system.html?busy=1`);
  await expect(page.locator('.session-search button[type="submit"]')).toBeDisabled();
  await expect(magnifier).toBeVisible();
  await expect(refresh).toHaveCount(0);
  await expect(action.locator('[data-mar-icon="loading-action"]')).toBeVisible();
  await search.fill('busy');
  await search.press('Enter');
  await expect(page.getByTestId('searched')).toHaveText('');
  await search.fill('');
  await search.press('Enter');
  await expect(page.getByTestId('searched')).toHaveText('');

  await page.goto(`${fixture.url}icon-system.html?offline=1`);
  const create = page.locator('.new-session-button');
  await expect(create).toBeDisabled();
  const disabled = await create.evaluate((el) => getComputedStyle(el).color);
  await create.hover();
  await expect(create.locator('[data-mar-icon="session-add"]')).toHaveCSS('color', disabled);
  await expect(action).toBeDisabled();
});

for (const theme of ['dark', 'light']) {
  test(`Node connection markers follow the state color in ${theme}`, async ({ page }, info) => {
    for (const state of ['offline', 'ready']) {
      const url = `${fixture.url}icon-system.html?remote-desktop-icons=1&theme=${theme}`;
      await page.mouse.move(0, 0);
      await page.goto(state === 'offline' ? `${url}&offline` : url);
      const tree = page.getByTestId('resource-tree');
      const dot = tree.locator(`.state-dot.${state}`);
      await expect(dot).toBeVisible();
      await expect(dot).toHaveCSS('outline-style', 'none');
      await expect(dot).not.toHaveCSS('background-image', 'none');
      await expect(dot).not.toHaveCSS('box-shadow', 'none');
      const token =
        state === 'offline' ? '--mar-color-warning-text' : '--mar-control-color-success';
      const colors = await dot.evaluate((el, key) => {
        const style = getComputedStyle(el);
        return {
          base: style.backgroundColor,
          edge: style.boxShadow,
          expected: style.getPropertyValue(key).trim()
        };
      }, token);
      expect(resolvedColorToHex(colors.base)).toBe(colors.expected);
      const panel = await tree.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(colors.edge).toBe(`${panel} 0px 0px 0px 1.5px`);
      const row = tree.locator('.tree-node-row');
      await row.hover();
      const hover = await row.evaluate((el) => getComputedStyle(el).backgroundColor);
      await expect(dot).toHaveCSS('box-shadow', `${hover} 0px 0px 0px 1.5px`);
      await tree.locator('.tree-node').screenshot({ path: info.outputPath(`${state}.png`) });
    }
  });

  for (const width of [390, 1280]) {
    test(`Node and remote desktop icons keep distinct monitor semantics in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const url = `${fixture.url}icon-system.html?remote-desktop-icons=1&theme=${theme}`;
      await page.goto(url);
      const tree = page.getByTestId('resource-tree');
      const node = tree.locator('.tree-node-icon [data-mar-icon="node"]');
      await expect(node.locator('rect')).toHaveCount(1);
      await expect(node.locator('path')).toHaveCount(1);
      await expect(node).toHaveCSS('width', '16px');
      await expect(tree.locator('.tree-node-icon .state-dot.ready')).toBeVisible();
      await tree.screenshot({ path: testInfo.outputPath('node-monitor.png') });

      await tree.locator('.tree-node').focus();
      await tree.locator('.node-tree-actions .tree-more-button').click();
      const remote = page.getByRole('menuitem', { name: 'Remote Desktop', exact: true });
      await expect(remote).toBeVisible();
      await expect(remote).not.toHaveAttribute('aria-disabled', 'true');
      const icon = remote.locator('[data-mar-icon="desktop"]');
      await expect(icon.locator('rect')).toHaveCount(1);
      await expect(icon.locator('path')).toHaveCount(2);
      const geometry = await icon.evaluate((svg) => {
        const frame = svg.querySelector('rect')!;
        const pointer = svg.querySelectorAll('path')[1]!;
        const f = frame.getBBox();
        const p = pointer.getBBox();
        const style = getComputedStyle(pointer);
        return {
          frame: [f.x, f.y, f.width, f.height],
          pointer: [p.x, p.y, p.width, p.height],
          frameStroke: Number.parseFloat(getComputedStyle(frame).strokeWidth),
          pointerStroke: Number.parseFloat(style.strokeWidth),
          stroke: style.stroke,
          color: getComputedStyle(svg).color
        };
      });
      const [fx, fy, fw, fh] = geometry.frame as [number, number, number, number];
      const [px, py, pw, ph] = geometry.pointer as [number, number, number, number];
      expect(geometry.pointerStroke).toBe(1);
      expect(geometry.pointerStroke).toBeLessThan(geometry.frameStroke);
      expect(geometry.stroke).toBe(geometry.color);
      const clearance = (geometry.frameStroke + geometry.pointerStroke) / 2;
      expect(px - fx).toBeGreaterThan(clearance);
      expect(py - fy).toBeGreaterThan(clearance);
      expect(fx + fw - px - pw).toBeGreaterThan(clearance);
      expect(fy + fh - py - ph).toBeGreaterThan(clearance);
      expect(px + pw / 2).toBeLessThan(fx + fw / 2);
      expect(py + ph / 2).toBeLessThan(fy + fh / 2);
      await remote
        .locator('..')
        .screenshot({ path: testInfo.outputPath('remote-desktop-menu.png') });

      await page.goto(`${url}&desktop-unavailable=1`);
      await tree.locator('.tree-node').focus();
      await tree.locator('.node-tree-actions .tree-more-button').click();
      await expect(remote).toHaveAttribute('aria-disabled', 'true');
      await expect(remote.locator('[data-mar-icon="desktop"]')).toBeVisible();
    });
  }
}

for (const theme of ['dark', 'light']) {
  for (const width of [390, 767, 768, 1280]) {
    test(`Resource tree density preserves navigation in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}icon-system.html?theme=${theme}`);
      const tree = page.getByTestId('resource-tree');
      const group = tree.locator('.workspace-group-toggle');
      const plain = tree.getByRole('button', { name: 'MyAgentRoam', exact: true });
      const grouped = tree.getByRole('button', { name: 'Service', exact: true });
      await group.click();
      await expect(grouped).toBeVisible();
      const expand = tree.locator('.node-expand-button');
      const hit = (await expand.boundingBox())!;
      expect(hit.width).toBeGreaterThanOrEqual(24);
      expect(hit.x + hit.width).toBeLessThanOrEqual(
        (await tree.locator('.tree-node').boundingBox())!.x
      );
      await expect(expand.locator('svg')).toHaveCSS('width', '12px');
      const rowHeight = 30;
      const rowMargin = width >= 768 ? '1px' : '2px';
      for (const row of [
        tree.locator('.tree-node-row'),
        tree.locator('.node-expand-button'),
        group,
        plain.locator('..'),
        grouped.locator('..')
      ]) {
        expect((await row.boundingBox())!.height).toBeCloseTo(rowHeight, 0);
      }
      await expect(plain.locator('..')).toHaveCSS('margin-top', rowMargin);
      await expect(plain.locator('..')).toHaveCSS('margin-bottom', rowMargin);
      if (width >= 768) await expect(plain).toHaveCSS('font-size', '13px');
      await expect(tree.locator('.tree-node-icon')).toHaveCSS('height', '16px');
      expect((await grouped.boundingBox())!.x - (await plain.boundingBox())!.x).toBeCloseTo(16, 0);
      const selected = plain.locator('..');
      const selection = await selected.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      await expect(selected).toHaveClass(/selected/u);
      expect(selection).not.toBe('rgba(0, 0, 0, 0)');
      await plain.hover();
      await expect(selected).toHaveCSS('background-color', selection);
      await page.keyboard.press('Tab');
      await plain.focus();
      await expect(plain).toBeFocused();
      await expect(plain).toHaveCSS('outline-style', 'solid');
      expect((await selected.boundingBox())!.height).toBeCloseTo(rowHeight, 0);
      await tree.screenshot({ path: testInfo.outputPath('workspace-tree-density.png') });
      await group.focus();
      await group.press('Enter');
      await expect(grouped).toBeHidden();
      await group.press('Enter');
      await expect(grouped).toBeVisible();
      const filter = tree.getByRole('textbox');
      await filter.fill('MyAgentRoam');
      await expect(group).toHaveCount(0);
      expect((await tree.locator('.tree-node-row').boundingBox())!.height).toBeCloseTo(
        rowHeight,
        0
      );
      await expect(plain).toBeVisible();
    });
  }
}

for (const theme of ['dark', 'light'])
  for (const mobile of [false, true]) {
    test(`Shared SVGs preserve component behavior in ${theme}, ${mobile ? 'mobile' : 'desktop'}`, async ({
      page
    }, testInfo) => {
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.setViewportSize({ width: mobile ? 390 : 1440, height: 1000 });
      await page.goto(`${fixture.url}icon-system.html?theme=${theme}&more-icons`);
      const tree = page.getByTestId('resource-tree');
      await expect(tree.locator('[data-mar-icon="node"]')).toBeVisible();
      await expect(tree.locator('[data-mar-icon="workspace"]')).toBeVisible();
      await expect(tree.locator('[data-mar-icon="folder"]')).toBeVisible();
      const folder = tree.locator('.workspace-group-toggle');
      await folder.click();
      await expect(folder.locator('[data-mar-icon="folder-open"]')).toBeVisible();
      const create = page.locator('.new-session-button');
      await expect(create.locator('[data-mar-icon="session-add"]')).toBeVisible();
      const { gap, centerOffset } = await create.evaluate((button) => {
        const icon = button.querySelector('[data-mar-icon="session-add"]')!.getBoundingClientRect();
        const label = button.querySelector('.mar-ui-button__label')!.getBoundingClientRect();
        return {
          gap: label.left - icon.right,
          centerOffset: label.top + label.height / 2 - (icon.top + icon.height / 2)
        };
      });
      expect(gap).toBeGreaterThanOrEqual(5);
      expect(centerOffset).toBeCloseTo(0, 0);
      await expect(create).toHaveCSS('border-top-width', '1px');
      await expect(create).toHaveCSS('height', mobile ? '32px' : '30px');
      await expect(create).toHaveCSS('justify-content', 'center');
      await expect(create.locator('[data-mar-icon="session-add"]')).toHaveCSS(
        'color',
        theme === 'dark' ? 'rgb(117, 183, 255)' : 'rgb(23, 78, 158)'
      );
      const layout = await create.evaluate((button) => {
        const row = button.parentElement!;
        const heading = row.parentElement!.querySelector('.session-heading')!;
        const more = heading.querySelector('.workspace-more-button')!.getBoundingClientRect();
        const branch = heading.querySelector('.workspace-branch-name')!;
        const rowBounds = row.getBoundingClientRect();
        const createBounds = button.getBoundingClientRect();
        return {
          left: createBounds.left - rowBounds.left,
          right: rowBounds.right - createBounds.right,
          moreRight: rowBounds.right - more.right,
          truncated: branch.scrollWidth > branch.clientWidth && branch.clientWidth > 0,
          gap:
            more.left -
            heading.querySelector('.session-heading-meta')!.getBoundingClientRect().right,
          expectedGap: parseFloat(getComputedStyle(heading).columnGap)
        };
      });
      expect(layout.left).toBeCloseTo(0, 0);
      expect(layout.right).toBeCloseTo(0, 0);
      expect(layout.moreRight).toBeCloseTo(0, 0);
      expect(layout.truncated).toBe(true);
      // Layout can round a fractional rem gap down to a subpixel boundary.
      expect(Math.max(0, layout.expectedGap - layout.gap)).toBeCloseTo(0, 1);
      expect(layout.gap).toBeGreaterThan(0);
      const [fill, foreground, border, hover, active] =
        theme === 'dark'
          ? (['#272d34', '#eaeaea', '#334354', '#30373e', '#3a4047'] as const)
          : (['#e8edf5', '#17243a', '#c7d5e8', '#dde3ec', '#d3d9e3'] as const);
      const expectCreateColors = async (background: string) => {
        const colors = await create.evaluate((button) => {
          const style = getComputedStyle(button);
          return [style.backgroundColor, style.color, style.borderTopColor];
        });
        expect(colors.map(resolvedColorToHex)).toEqual([background, foreground, border]);
      };
      await expect(create).not.toHaveClass(/\bmar-ui-button--primary\b/);
      await expectCreateColors(fill);
      const searchSurface = await page
        .locator('.session-search .mar-ui-input')
        .evaluate((input) => getComputedStyle(input).backgroundColor);
      expect(resolvedColorToHex(searchSurface)).not.toBe(fill);
      if (!mobile) {
        await create.hover();
        await expectCreateColors(hover);
        await page.mouse.down();
        try {
          await expectCreateColors(active);
        } finally {
          await page.mouse.move(0, 0);
          await page.mouse.up();
        }
        await page.keyboard.press('Tab');
        await create.focus();
        await expect(create).toHaveCSS('outline-style', 'solid');
        await create.blur();
      }
      await page
        .locator('.conversation-sidebar')
        .first()
        .screenshot({
          path: testInfo.outputPath(`session-create-${theme}-${mobile ? 'mobile' : 'desktop'}.png`),
          animations: 'disabled'
        });
      await create.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(create).toBeFocused();
      await expect(create).toHaveCSS('outline-style', 'solid');
      await create.press('Enter');
      await expect(page.getByTestId('created')).toHaveText('1');
      const more = page.locator('.workspace-more-button');
      await more.click();
      const menu = page.locator('.workspace-tool-menu:visible');
      await expect(menu.getByRole('menuitem', { name: 'Loaded skills' })).toBeVisible();
      for (const item of await menu.getByRole('menuitem').all()) {
        await expect(item).toHaveCSS('font-size', mobile ? '13px' : '12px');
      }
      await expect(menu).toBeVisible();
      await expect(menu).not.toHaveAttribute('data-point');
      await expect(menu).not.toHaveAttribute('data-arrow');
      await expect(menu).toHaveCSS('border-radius', mobile ? '16px' : '12px');
      await expect(menu).toHaveCSS('opacity', '1');
      const menuBounds = (await menu.boundingBox())!;
      const moreBounds = (await more.boundingBox())!;
      const top = Math.min(menuBounds.y, moreBounds.y);
      await page.screenshot({
        path: testInfo.outputPath('session-more-menu.png'),
        animations: 'disabled',
        clip: {
          x: menuBounds.x,
          y: top,
          width: menuBounds.width,
          height: Math.max(
            menuBounds.y + menuBounds.height - top,
            moreBounds.y + moreBounds.height - top
          )
        }
      });
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(more).toBeFocused();
      const search = page.locator('.session-search input');
      await search.fill('review');
      await search.press('Enter');
      await expect(page.getByTestId('searched')).toHaveText('review');
      await search.fill('');
      await search.press('Enter');
      await expect(page.getByTestId('searched')).toHaveText('refreshed');
      await expect(page.locator('.agent-markdown-code-copy [data-mar-icon="copy"]')).toHaveCount(1);
      const codeCopy = page.locator('.agent-markdown-code-copy');
      await codeCopy.hover();
      await expect(codeCopy).toHaveCSS('width', mobile ? '28px' : '24px');
      await expect(codeCopy).toHaveCSS('height', mobile ? '28px' : '24px');
      await codeCopy.locator('..').screenshot({
        path: testInfo.outputPath(
          `code-action-density-${theme}-${mobile ? 'mobile' : 'desktop'}.png`
        )
      });
      const quantity = page
        .locator('.mar-ui-input-number')
        .filter({ has: page.getByTestId('quantity') });
      await page.getByPlaceholder('Review date').click();
      const calendar = page.locator('.mar-ui-date-picker__popup:visible');
      await expect(calendar.locator('[data-mar-icon="chevrons-left"]')).toBeVisible();
      const month = calendar.locator('strong[aria-live="polite"]').first();
      const before = await month.innerText();
      const next = calendar.locator('button:has([data-mar-icon="chevron-right"])');
      await expect(next.locator('svg')).toBeVisible();
      await next.click();
      await expect(month).not.toHaveText(before);
      await expect(calendar.locator('[data-mar-icon="chevrons-right"]')).toBeVisible();
      await page.getByPlaceholder('Review date').press('Escape');
      await expect(quantity.getByRole('button', { name: 'Decrease' })).toBeDisabled();
      await quantity.locator('[data-mar-icon="plus"]').click();
      await expect(quantity.locator('input')).toHaveValue('2');
      await quantity.locator('[data-mar-icon="subtract"]').click();
      await expect(quantity.locator('input')).toHaveValue('1');
      await page
        .getByTestId('management')
        .getByRole('button', { name: 'View email templates', exact: true })
        .click();
      const dialog = page.getByRole('dialog', { name: 'Email templates', exact: true });
      await expect(dialog).toBeVisible();
      const close = dialog.locator('.mar-ui-dialog__close');
      await expect(close.locator('[data-mar-icon="close"]')).toBeVisible();
      await close.click();
      await expect(dialog).toHaveCount(0);
      const icon = tree.locator('[data-mar-icon="node"]');
      const geometry = await icon.evaluate((el) => ({
        width: el.getBoundingClientRect().width,
        stroke: getComputedStyle(el).stroke,
        color: getComputedStyle(el).color
      }));
      expect(geometry.width).toBeGreaterThanOrEqual(14);
      expect(geometry.width).toBeLessThanOrEqual(24);
      expect(geometry.stroke).toEqual(geometry.color);
      const check = page.locator('.icon-review-grid [data-mar-icon="check"]');
      await expect(check).toBeVisible();
      await expect(check).toHaveAttribute('stroke-width', '1.75');
      const checkBounds = await check.locator('path').evaluate((path) => {
        const bounds = (path as SVGPathElement).getBBox();
        return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
      });
      // The check should fill its canvas without thicker strokes or clipped endpoints.
      expect(checkBounds.width).toBeGreaterThanOrEqual(16);
      expect(checkBounds.height).toBeGreaterThanOrEqual(11);
      expect(checkBounds.x).toBeGreaterThanOrEqual(1);
      expect(checkBounds.y).toBeGreaterThanOrEqual(1);
      expect(checkBounds.x + checkBounds.width).toBeLessThanOrEqual(23);
      expect(checkBounds.y + checkBounds.height).toBeLessThanOrEqual(23);
      const reasoning = page.locator('.icon-review-grid [data-mar-icon="reasoning"]');
      await expect(reasoning).toBeVisible();
      await expect(reasoning).toHaveCSS('animation-name', 'none');
      await expect(reasoning).toHaveAttribute('fill', 'none');
      const stars = await reasoning.locator('path').evaluateAll((paths) =>
        paths.map((path) => {
          const bounds = (path as SVGPathElement).getBBox();
          return { width: bounds.width, height: bounds.height };
        })
      );
      expect(stars).toHaveLength(2);
      expect(stars[0]!.width).toBeGreaterThan(stars[1]!.width);
      expect(stars[0]!.height).toBeGreaterThan(stars[1]!.height);
      const administration = page.locator('.icon-review-grid [data-mar-icon="administration"]');
      await expect(administration).toBeVisible();
      await expect(administration).toHaveAttribute('fill', 'none');
      const controls = await administration.locator('circle').evaluateAll((circles) =>
        circles.map((circle) => ({
          x: (circle as SVGCircleElement).cx.baseVal.value,
          y: (circle as SVGCircleElement).cy.baseVal.value
        }))
      );
      expect(controls).toHaveLength(2);
      expect(controls[0]!.x).toBeLessThan(controls[1]!.x);
      expect(controls[0]!.y).toBeLessThan(controls[1]!.y);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(page.locator('.icon-review-grid [data-mar-icon="loading-action"]')).toHaveCSS(
        'animation-name',
        'none'
      );
      expect(errors).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(`icons-${theme}-${mobile ? 'mobile' : 'desktop'}.png`),
        fullPage: true
      });
    });
  }
