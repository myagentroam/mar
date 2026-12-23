import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

test('File tree anchors context menus to the pointer or the focused row', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.goto(`${fixture.url}file-tree.html`);
    const tree = page.getByRole('tree');
    const file = tree.getByRole('treeitem', { name: 'notes.txt', exact: true });
    const menu = page.getByRole('menu');
    const box = (await file.boundingBox())!;
    for (const x of [32, 87]) {
      const y = Math.floor(box.y + box.height / 2);
      await page.mouse.click(Math.floor(box.x) + x, y, { button: 'right' });
      await expect(menu).toBeVisible();
      await expect(menu).toHaveAttribute('data-point');
      await expect(menu).not.toHaveAttribute('data-arrow');
      await expect
        .poll(async () => Math.abs((await menu.boundingBox())!.x - box.x - x))
        .toBeLessThan(2);
      expect((await menu.boundingBox())!.y - y).toBeCloseTo(4, 0);
      expect(
        await menu.evaluate((panel) =>
          panel
            .getAnimations()
            .some(
              (animation) =>
                animation instanceof CSSTransition && animation.transitionProperty === 'translate'
            )
        )
      ).toBe(false);
    }
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(file).toBeFocused();

    await file.press('Shift+F10');
    await expect(menu).toBeVisible();
    await expect(menu).not.toHaveAttribute('data-point');
    await expect(menu).not.toHaveAttribute('data-arrow');
    await page.keyboard.press('Escape');
    await expect(file).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(tree.getByRole('treeitem', { name: '.agents', exact: true })).toBeFocused();
    await expect(menu).toBeHidden();

    const more = file.locator('..').getByRole('button', { name: 'More actions for notes.txt' });
    await file.hover();
    await expect(more).toBeVisible();
    await expect(more).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await more.click();
    await expect(menu).toBeVisible();
    await expect(menu).not.toHaveAttribute('data-point');
    await expect(menu).not.toHaveAttribute('data-arrow');
    await expect(more).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const menuItem = menu.getByRole('menuitem', { name: 'Copy relative path' });
    await menuItem.hover();
    await expect(menuItem).toBeVisible();
    await expect(more).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await expect(more).toHaveCSS('opacity', '1');

    // Closing with a second pointer click leaves focus on the trigger, not the row.
    await more.click();
    await expect(menu).toBeVisible();
    await more.click();
    await expect(menu).toBeHidden();
    await tree.locator('[data-file-path="dist"]').hover();
    await expect(more).toHaveCSS('opacity', '0');
  } finally {
    await fixture.close();
  }
});

test('File tree context menu flips at both viewport edges without losing actions', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.setViewportSize({ width: 360, height: 720 });
    await page.goto(`${fixture.url}file-tree.html`);
    const row = page.getByRole('treeitem', { name: 'notes.txt' }).locator('..');
    const box = (await row.boundingBox())!;
    const scroller = (await page.locator('.workspace-file-tree').boundingBox())!;
    const x = Math.floor(scroller.x + scroller.width - 12);
    const y = Math.floor(box.y + box.height / 2);
    await page.setViewportSize({ width: 360, height: y + 55 });
    await page.mouse.click(x, y, { button: 'right' });
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    const area = (await menu.boundingBox())!;
    expect(area.x).toBeGreaterThanOrEqual(8);
    expect(area.x + area.width).toBeCloseTo(x, 0);
    expect(area.y).toBeGreaterThanOrEqual(4);
    expect(area.y + area.height).toBeLessThanOrEqual(y);
    await expect(menu.getByRole('menuitem', { name: 'Download', exact: true })).toBeEnabled();
    const commands = menu.locator('.mar-ui-popup__content');
    const scrollTop = await commands.evaluate(async (element) => {
      const scrolled = new Promise<void>((resolve) =>
        element.addEventListener('scroll', () => resolve(), { once: true })
      );
      element.scrollTop = element.scrollHeight;
      await scrolled;
      return element.scrollTop;
    });
    expect(scrollTop).toBeGreaterThan(0);
    await expect(menu).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test('File tree dismisses a point menu when scrolling moves its source row', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${fixture.url}file-tree.html`);
    const file = page.getByRole('treeitem', { name: 'notes.txt', exact: true });
    const scroller = page.locator('.workspace-file-tree');
    const menu = page.getByRole('menu');
    await file.locator('.tree-name').click({ button: 'right' });
    await expect(menu).toBeVisible();
    await scroller.evaluate((element) => (element.scrollTop += 12));
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(12);
    await expect(file).toBeInViewport();
    await expect(menu).toBeHidden();

    await file.press('Shift+F10');
    await expect(menu).toBeVisible();
    await expect(menu).not.toHaveAttribute('data-point');
    await expect(menu).not.toHaveAttribute('data-arrow');
    const before = (await menu.boundingBox())!.y;
    await scroller.evaluate((element) => (element.scrollTop += 12));
    await expect.poll(async () => (await menu.boundingBox())?.y).toBeCloseTo(before - 12, 0);
    await page.keyboard.press('Escape');
    await expect(file).toBeFocused();
  } finally {
    await fixture.close();
  }
});

test('File tree distinguishes upload regions from internal move targets', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.goto(`${fixture.url}file-tree.html?drop-targets`);
    const tree = page.locator('.workspace-file-tree');
    const file = tree.locator('[data-file-path="notes.txt"]');
    const folder = tree.locator('[data-file-path="src"]').locator('..');
    await expect(file).toBeVisible();
    const files = await page.evaluateHandle(() => {
      const data = new DataTransfer();
      data.items.add(new File(['attachment'], 'upload.txt'));
      return data;
    });
    const other = await page.evaluateHandle(() => {
      const data = new DataTransfer();
      data.setData('text/plain', 'not a file');
      return data;
    });
    const dropColor = await tree.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-drop-indicator)';
      element.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    async function expectOutline(target: typeof tree, style: string, width: string) {
      await expect(target).toHaveCSS('outline-color', dropColor);
      await expect(target).toHaveCSS('outline-style', style);
      await expect(target).toHaveCSS('outline-width', width);
    }
    await tree.dispatchEvent('dragenter', { dataTransfer: other });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);
    const treeSpace = tree.getByRole('tree');
    await treeSpace.dispatchEvent('dragenter', { dataTransfer: files });
    await expectOutline(tree, 'dashed', '2px');
    await treeSpace.dispatchEvent('dragleave', {
      dataTransfer: files,
      relatedTarget: await page.locator('body').elementHandle()
    });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);
    await tree.dispatchEvent('dragenter', { dataTransfer: files });
    await expectOutline(tree, 'dashed', '2px');
    await folder.dispatchEvent('dragenter', { dataTransfer: files });
    await tree.dispatchEvent('dragleave', {
      dataTransfer: files,
      relatedTarget: await folder.elementHandle()
    });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);
    await expectOutline(folder, 'dashed', '2px');
    await file.dispatchEvent('dragenter', { dataTransfer: files });
    await folder.dispatchEvent('dragleave', { dataTransfer: files });
    await expect(folder).not.toHaveClass(/drop-target/);
    await expectOutline(tree, 'dashed', '2px');
    await file.dispatchEvent('dragleave', { dataTransfer: files });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);

    await file.dispatchEvent('dragstart', { dataTransfer: other });
    await tree.dispatchEvent('dragenter', { dataTransfer: other });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);
    await file.dispatchEvent('dragenter', { dataTransfer: other });
    await expect(file.locator('..')).not.toHaveClass(/drop-target/);
    await folder.dispatchEvent('dragenter', { dataTransfer: other });
    await expectOutline(folder, 'solid', '1px');
    await file.dispatchEvent('dragend', { dataTransfer: other });
    await expect(folder).not.toHaveClass(/drop-target/);

    const folderSource = tree.locator('[data-file-path="src"]');
    const nested = tree.locator('[data-file-path="src/nested"]').locator('..');
    const outcome = page.getByRole('status', { name: 'Drop outcome' });
    await folderSource.dispatchEvent('dragstart', { dataTransfer: other });
    await nested.dispatchEvent('dragenter', { dataTransfer: other });
    await expect(nested).not.toHaveClass(/drop-target/);
    await nested.dispatchEvent('drop', { dataTransfer: other });
    await expect(outcome).toHaveText('invalid-move-target');

    await file.dispatchEvent('dragstart', { dataTransfer: other });
    await folder.dispatchEvent('dragenter', { dataTransfer: other });
    await folder.dispatchEvent('drop', { dataTransfer: other });
    await expect(outcome).toHaveText('notes.txt → src');
    await Promise.all([files.dispose(), other.dispose()]);
  } finally {
    await fixture.close();
  }
});

test('File tree separates folder selection from expansion in both views', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    for (const compact of [false, true]) {
      await page.goto(fixture.url + 'file-tree.html' + (compact ? '?compact-folders' : ''));
      const tree = page.getByRole('tree');
      const other = tree.locator('[data-file-path="dist"]');
      if (compact) {
        // Opening the last segment folds its only child into the same row.
        await tree.locator('[data-segment-path="src/nested"]').click();
        await expect(tree.locator('[data-segment-path="src/nested"]')).toHaveClass(/is-selected/u);
      }
      const path = compact ? 'src/nested/deeper' : 'src';
      const row = tree.locator(`[data-file-path="${path}"]`);
      const name = row.locator(compact ? `[data-segment-path="${path}"]` : '.tree-name');
      await other.locator('.tree-name').click();
      await row.locator('.tree-chevron').click();
      await expect(row).toHaveAttribute('aria-expanded', 'true');
      await expect(other).toHaveAttribute('aria-selected', 'true');
      await row.press('Enter');
      await expect(row).toHaveAttribute('aria-expanded', 'false');
      await expect(other).toHaveAttribute('aria-selected', 'true');
      await row.press('Space');
      await expect(row).toHaveAttribute('aria-selected', 'true');
      await expect(row).toHaveAttribute('aria-expanded', 'false');
      await other.click();
      await name.click();
      await expect(row).toHaveAttribute('aria-selected', 'true');
      await expect(row).toHaveAttribute('aria-expanded', 'true');
      if (compact) await expect(name).toHaveClass(/is-selected/u);
    }
  } finally {
    await fixture.close();
  }
});

test('File tree keeps keyboard focus on the same folder when a compact row splits', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.goto(`${fixture.url}file-tree.html?compact-folders`);
    const tree = page.getByRole('tree');
    const nested = tree.getByRole('treeitem', { name: 'src/nested', exact: true });
    await expect(nested).toHaveText('src/nested');
    await tree.getByRole('treeitem', { name: 'dist', exact: true }).press('ArrowDown');
    await expect(nested).toBeFocused();
    await page.evaluate(() => document.dispatchEvent(new Event('fixture:add-sibling')));
    await expect(nested).toHaveText('nested');
    await expect(nested).toBeFocused();
    await expect(nested).toHaveAttribute('tabindex', '0');
    await page.keyboard.press('ArrowRight');
    const deeper = tree.locator('[data-file-path="src/nested/deeper"]');
    await expect(deeper).toHaveText('nested/deeper');
    await expect(deeper).toHaveAccessibleName('src/nested');
    await expect(deeper).toBeFocused();
    await expect(deeper).toHaveAttribute('tabindex', '0');
  } finally {
    await fixture.close();
  }
});

test('File tree returns focus to the original folder when its compact row splits with the menu open', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.goto(`${fixture.url}file-tree.html?compact-folders`);
    const tree = page.getByRole('tree');
    const nested = tree.getByRole('treeitem', { name: 'src/nested', exact: true });
    const menu = tree.getByRole('menu');
    await expect(nested).toHaveText('src/nested');
    await nested.press('Shift+F10');
    await expect(menu.getByRole('menuitem', { name: 'New file' })).toBeFocused();
    await page.evaluate(() => document.dispatchEvent(new Event('fixture:add-sibling')));
    await expect(nested).toHaveText('nested');
    await expect(menu).toBeHidden();
    await expect(nested).toBeFocused();
  } finally {
    await fixture.close();
  }
});

test('File tree keeps a compact drag target stable while it expands', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.goto(`${fixture.url}file-tree.html?compact-folders&drop-targets`);
    const tree = page.getByRole('tree');
    const file = tree.getByRole('treeitem', { name: 'notes.txt', exact: true });
    const nested = tree.getByRole('treeitem', { name: 'src/nested', exact: true });
    const target = nested.locator('..');
    const outcome = page.getByRole('status', { name: 'Drop outcome' });
    await expect(nested).toHaveText('src/nested');
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    await file.dispatchEvent('dragstart', { dataTransfer });
    await target.dispatchEvent('dragenter', { dataTransfer });
    const deeper = tree.getByRole('treeitem', { name: 'src/nested/deeper', exact: true });
    await expect(deeper).toBeVisible();
    await expect(nested).toHaveAttribute('aria-expanded', 'true');
    await target.dispatchEvent('drop', { dataTransfer });
    await expect(outcome).toHaveText('notes.txt → src/nested');
    await expect(deeper).toHaveText('src/nested/deeper');

    await file.dispatchEvent('dragstart', { dataTransfer });
    await deeper.locator('..').dispatchEvent('dragenter', { dataTransfer });
    const otherFolder = tree.getByRole('treeitem', { name: 'test', exact: true });
    await otherFolder.locator('..').dispatchEvent('drop', { dataTransfer });
    await expect(outcome).toHaveText('target-changed');

    await otherFolder.dispatchEvent('dragstart', { dataTransfer });
    await otherFolder.locator('..').dispatchEvent('dragenter', { dataTransfer });
    await otherFolder.locator('..').dispatchEvent('drop', { dataTransfer });
    await expect(outcome).toHaveText('invalid-move-target');

    const text = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.setData('text/plain', 'Plain text');
      return transfer;
    });
    await page.locator('.workspace-file-tree').dispatchEvent('drop', { dataTransfer: text });
    expect(await outcome.textContent()).toBe('invalid-move-target');
    await Promise.all([dataTransfer.dispose(), text.dispose()]);
  } finally {
    await fixture.close();
  }
});

test('File tree selects, moves, uploads and opens menus on individual compact segments', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.goto(`${fixture.url}file-tree.html?compact-folders&drop-targets`);
    const tree = page.getByRole('tree');
    const row = tree.locator('[data-file-path="src/nested"]');
    const parent = row.locator('[data-segment-path="src"]');
    const last = row.locator('[data-segment-path="src/nested"]');
    const menu = tree.getByRole('menu');
    const file = tree.getByRole('treeitem', { name: 'notes.txt', exact: true });
    const outcome = page.getByRole('status', { name: 'Drop outcome' });
    const files = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['x'], 'upload.txt'));
      return transfer;
    });
    const move = await page.evaluateHandle(() => new DataTransfer());

    await parent.click();
    await expect(parent).toHaveClass(/is-selected/u);
    await expect(parent).toHaveCSS('text-decoration-line', 'none');
    const selection = await parent.evaluate((el) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--mar-fill-selection)';
      el.append(probe);
      const result = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return result;
    });
    await expect(row.locator('..')).toHaveCSS('background-color', selection);
    await expect(parent).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(parent).toHaveCSS(
      'color',
      await row.locator('.tree-name').evaluate((el) => getComputedStyle(el).color)
    );
    await expect(last).not.toHaveCSS(
      'color',
      await parent.evaluate((el) => getComputedStyle(el).color)
    );
    await expect(last).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await file.hover();
    await expect(row.locator('..').locator('button.file-tree-more')).toHaveCSS('opacity', '0');
    await expect(file.locator('..').locator('button.file-tree-more')).toHaveCSS('opacity', '1');
    await expect(row).toHaveAttribute('aria-selected', 'true');
    await expect(file).toHaveAttribute('aria-selected', 'false');
    await expect(last).not.toHaveClass(/is-selected/u);
    await expect(last).toHaveCSS('text-decoration-line', 'none');
    await expect(row.locator('..')).toHaveClass(/\bselected\b/u);
    await expect(row).toHaveAttribute('aria-expanded', 'false');
    await expect(row).toHaveAccessibleName('src');
    // Enter keyboard focus mode before checking the segment's focus-visible outline.
    await page.keyboard.press('Tab');
    await expect(row.locator('..').locator('button.file-tree-more')).toHaveCSS('opacity', '1');
    await page.keyboard.press('Shift+Tab');
    await expect(row).toBeFocused();
    await row.press('ArrowRight');
    await expect(last).toHaveClass(/is-selected/u);
    await expect(last).toHaveCSS('outline-style', 'solid');
    await row.press('ArrowLeft');
    await row.press('Shift+F10');
    await menu.getByRole('menuitem', { name: 'New folder' }).click();
    await expect(page.getByRole('status', { name: 'Menu outcome' })).toHaveText(
      'CREATE_DIRECTORY: src'
    );
    await parent.click({ button: 'right' });
    await menu.getByRole('menuitem', { name: 'Copy relative path' }).click();
    await expect(page.getByRole('status', { name: 'Menu outcome' })).toHaveText('COPY_PATH: src');
    await last.click({ button: 'right' });
    await expect(parent).toHaveClass(/is-selected/u);
    await expect(last).not.toHaveClass(/is-selected/u);
    await menu.getByRole('menuitem', { name: 'Copy relative path' }).click();
    await expect(page.getByRole('status', { name: 'Menu outcome' })).toHaveText(
      'COPY_PATH: src/nested'
    );

    await file.dispatchEvent('dragstart', { dataTransfer: move });
    await parent.dispatchEvent('dragover', { dataTransfer: move });
    await expect(parent).toHaveClass(/\bdrop-target\b/u);
    await expect(parent).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(last).not.toHaveClass(/\bdrop-target\b/u);
    await expect(row.locator('..')).not.toHaveClass(/\bdrop-target\b/u);
    await parent.dispatchEvent('drop', { dataTransfer: move });
    await expect(outcome).toHaveText('notes.txt → src');

    await parent.dispatchEvent('dragover', { dataTransfer: files });
    await expect(parent).toHaveClass(/is-upload-drop-target/u);
    await parent.dispatchEvent('drop', { dataTransfer: files });
    await expect(outcome).toHaveText('upload.txt ⇢ src');

    await parent.dispatchEvent('pointerdown');
    await row.dispatchEvent('dragstart', { dataTransfer: move });
    const other = tree.getByRole('treeitem', { name: 'test', exact: true }).locator('..');
    await other.dispatchEvent('dragenter', { dataTransfer: move });
    await other.dispatchEvent('drop', { dataTransfer: move });
    await expect(outcome).toHaveText('src → test');

    await file.dispatchEvent('dragstart', { dataTransfer: move });
    await parent.dispatchEvent('dragover', { dataTransfer: move, clientX: 30, clientY: 80 });
    await page.evaluate(() => document.dispatchEvent(new Event('fixture:refresh-tree')));
    const refreshedTarget = tree.locator('[data-file-path="src/nested"]');
    await refreshedTarget.dispatchEvent('dragover', {
      dataTransfer: move,
      clientX: 30,
      clientY: 80
    });
    await refreshedTarget.dispatchEvent('drop', { dataTransfer: move, clientX: 30, clientY: 80 });
    await expect(outcome).toHaveText('target-changed');
    await expect(tree.locator('[data-file-path="src"]')).toHaveAttribute('aria-selected', 'true');
    await Promise.all([move.dispose(), files.dispose()]);
  } finally {
    await fixture.close();
  }
});

test.describe('Compact paths on touch', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test.skip(({ browserName }) => browserName !== 'chromium', 'Uses Chromium native touch input.');

  test('File tree pans all rows together and reveals keyboard selection', async ({ page }) => {
    const fixture = await startCustomThemeFixture();
    try {
      await page.goto(`${fixture.url}file-tree.html?compact-folders&long-compact-path`);
      const tree = page.getByRole('tree');
      const scroller = page.locator('.workspace-file-tree');
      const row = tree.locator('[data-file-path$="/service"]');
      const path = row.locator('.tree-name');
      const first = path.locator('[data-segment-path="src"]');
      const last = path.locator('[data-segment-path$="/service"]');
      const chevron = row.locator('.tree-chevron');
      const other = tree.locator('[data-file-path="notes.txt"] .tree-name');
      const toolbarControl = page.getByRole('button', { name: 'Change locale' });
      await expect(path).toHaveCSS('text-overflow', 'clip');
      await expect(path).toHaveCSS('overflow-x', 'visible');
      const more = row.locator('..').locator('button.file-tree-more');
      await expect(more).toBeVisible();
      await expect(more).not.toBeInViewport();
      const moreBounds = (await more.boundingBox())!;
      const chevronBounds = (await chevron.boundingBox())!;
      const otherBounds = (await other.boundingBox())!;
      const toolbarBounds = await toolbarControl.boundingBox();
      const bounds = await scroller.boundingBox();
      if (!bounds) throw new Error('Missing compact path bounds');
      const treeTop = await scroller.evaluate((element) => element.scrollTop);
      const lastVisible = () =>
        last.evaluate((element) => {
          const scroller = element.closest('.workspace-file-tree')!;
          const left = scroller.getBoundingClientRect().left + scroller.clientLeft;
          const label = element.getBoundingClientRect();
          return label.left >= left - 1 && label.right <= left + scroller.clientWidth + 1;
        });
      expect(await lastVisible()).toBe(false);
      const cdp = await page.context().newCDPSession(page);
      // Begin on a different row; the long path should still move with the entire tree.
      const y = otherBounds.y + otherBounds.height / 2;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: bounds.x + bounds.width - 32, y }]
      });
      for (const remaining of [60, 120, 180, 240]) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: Math.max(bounds.x + 8, bounds.x + bounds.width - remaining), y }]
        });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
      await expect.poll(lastVisible).toBe(true);
      await expect(row).toHaveAttribute('aria-selected', 'false');
      await expect(row).toHaveAttribute('aria-expanded', 'true');
      // Read the scroll offset and geometry in the same frame while the touch can coast.
      const { horizontalOffset, chevronX, otherX, moreX } = await scroller.evaluate((element) => ({
        horizontalOffset: element.scrollLeft,
        chevronX: element
          .querySelector('[data-file-path$="/service"] .tree-chevron')!
          .getBoundingClientRect().x,
        otherX: element
          .querySelector('[data-file-path="notes.txt"] .tree-name')!
          .getBoundingClientRect().x,
        moreX: element
          .querySelector('[data-file-path$="/service"] + .file-tree-context-menu .file-tree-more')!
          .getBoundingClientRect().x
      }));
      expect(horizontalOffset).toBeGreaterThan(0);
      expect(chevronX).toBeCloseTo(chevronBounds.x - horizontalOffset, 0);
      expect(otherX).toBeCloseTo(otherBounds.x - horizontalOffset, 0);
      expect(moreX).toBeCloseTo(moreBounds.x - horizontalOffset, 0);
      expect(await toolbarControl.boundingBox()).toEqual(toolbarBounds);
      expect(await scroller.evaluate((element) => element.scrollTop)).toBe(treeTop);
      await expect(page.getByRole('menu')).toBeHidden();

      await scroller.evaluate((element) => (element.scrollLeft = 0));
      await first.tap();
      await expect(first).toHaveClass(/is-selected/u);
      for (let index = 0; index < 5; index++) await row.press('ArrowRight');
      await expect(last).toHaveClass(/is-selected/u);
      await expect.poll(lastVisible).toBe(true);
      expect(await scroller.evaluate((element) => element.scrollTop)).toBe(treeTop);
      const middle = path.locator('[data-segment-path$="/application-services"]');
      await expect(middle).toBeInViewport({ ratio: 1 });
      const middleBounds = (await middle.boundingBox())!;
      // Test the delivered event; desktop touch emulation does not generate the native gesture.
      await middle.evaluate(
        (element, { x, y }) => {
          element.dispatchEvent(
            new PointerEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              pointerType: 'touch',
              clientX: x,
              clientY: y
            })
          );
        },
        { x: middleBounds.x + middleBounds.width / 2, y: middleBounds.y + middleBounds.height / 2 }
      );
      // The contextual action targets the touched segment without moving the selection.
      await expect(last).toHaveClass(/is-selected/u);
      await expect(tree.getByRole('menu')).toBeVisible();
      await expect(tree.getByRole('menu')).toHaveAttribute('data-point');
      await expect(tree.getByRole('menu')).not.toHaveAttribute('data-arrow');
      await tree.getByRole('menuitem', { name: 'Copy relative path' }).tap();
      await expect(page.getByRole('status', { name: 'Menu outcome' })).toHaveText(
        'COPY_PATH: src/main/enterprise-workspace/common-infrastructure/application-services'
      );
      await scroller.evaluate((element) => (element.scrollLeft = element.scrollWidth));
      await expect(more).toBeInViewport({ ratio: 1 });
      await expect.poll(lastVisible).toBe(true);
      await expect(more).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await more.tap();
      await expect(tree.getByRole('menu')).toBeVisible();
      await expect(tree.getByRole('menu')).not.toHaveAttribute('data-point');
      await expect(tree.getByRole('menu')).not.toHaveAttribute('data-arrow');
      await tree.getByRole('menuitem', { name: 'New folder' }).tap();
      await expect(page.getByRole('status', { name: 'Menu outcome' })).toHaveText(
        'CREATE_DIRECTORY: src/main/enterprise-workspace/common-infrastructure/application-services/service'
      );

      const beforeVerticalScroll = await scroller.evaluate((element) => element.scrollLeft);
      await scroller.evaluate((element) => (element.scrollTop = element.scrollHeight));
      await expect(row).toHaveCount(0);
      expect(await scroller.evaluate((element) => element.scrollLeft)).toBe(beforeVerticalScroll);
    } finally {
      await fixture.close();
    }
  });
});

test('File tree does not redirect a compact root upload after refresh', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.goto(`${fixture.url}file-tree.html?compact-folders&drop-targets`);
    const tree = page.locator('.workspace-file-tree');
    const files = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['x'], 'upload.txt'));
      return transfer;
    });
    const outcome = page.getByRole('status', { name: 'Drop outcome' });
    const stationary = { dataTransfer: files, clientX: 30, clientY: 80 };
    await tree.dispatchEvent('dragenter', stationary);
    await expect(tree).toHaveClass(/is-root-drop-target/u);
    await page.evaluate(() => document.dispatchEvent(new Event('fixture:refresh-tree')));
    const target = tree.locator('[data-file-path="src/nested"]');
    await target.dispatchEvent('dragover', stationary);
    await target.dispatchEvent('drop', stationary);
    await expect(outcome).toHaveText('target-changed');

    await tree.dispatchEvent('dragenter', stationary);
    await expect(tree).toHaveClass(/is-root-drop-target/u);
    await page.evaluate(() => document.dispatchEvent(new Event('fixture:refresh-tree')));
    await target.dispatchEvent('dragover', stationary);
    await expect(tree).toHaveClass(/is-root-drop-target/u);
    const moved = { ...stationary, clientY: 90 };
    await target.dispatchEvent('dragover', moved);
    await expect(tree).not.toHaveClass(/is-root-drop-target/u);
    await target.dispatchEvent('drop', moved);
    await expect(outcome).toHaveText('upload.txt ⇢ src/nested');
    await files.dispose();
  } finally {
    await fixture.close();
  }
});

test('File tree renders bundled MAR file and folder icons by default in both color themes', async ({
  page
}, testInfo) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.goto(`${fixture.url}file-tree.html`);
    for (const [theme, expectedFolderColor] of [
      ['dark', 'rgb(117, 195, 255)'],
      ['daylight', 'rgb(0, 118, 229)']
    ] as const) {
      await page.evaluate((value) => localStorage.setItem('mar.theme', value), theme);
      await page.reload();
      const tree = page.getByRole('tree');
      const folder = tree.locator('[data-file-path="."] .mar-file-icon');
      const file = tree.locator('[data-file-path="notes.txt"] .mar-file-icon');
      await expect(folder).toHaveCSS('color', expectedFolderColor);
      await expect(folder.locator('use')).toHaveAttribute('href', /#mar-file-dir$/u);
      await expect(file.locator('use')).toHaveAttribute('href', /#mar-file-txt$/u);
      await expect
        .poll(() => file.locator('use').evaluate((node: SVGUseElement) => node.getBBox().width))
        .toBeGreaterThan(0);
      for (const [path, id] of [
        ['.agents', 'dir'],
        ['dist', 'dir'],
        ['src', 'src'],
        ['test', 'tests'],
        ['button.spec.ts', 'test'],
        ['.gitignore', 'git'],
        ['.gitmodules', 'git'],
        ['firmware.bin', 'binary'],
        ['app.exe', 'exec'],
        ['codec.dll', 'library'],
        ['notes.ipynb', 'notebook'],
        ['module.wasm', 'wasm'],
        ['Dockerfile', 'docker'],
        ['main.cpp', 'cpp'],
        ['widget.hpp', 'cpp'],
        ['shared.h', 'c']
      ]) {
        const symbol = tree.locator(`[data-file-path="${path}"] .mar-file-icon use`);
        await expect(symbol).toHaveAttribute('href', new RegExp(`#mar-file-${id}$`));
        await expect
          .poll(() => symbol.evaluate((node: SVGUseElement) => node.getBBox().width))
          .toBeGreaterThan(0);
      }
      await page.getByRole('button', { name: 'Rename', exact: true }).click();
      const symbol = file.locator('use');
      await expect(symbol).toHaveAttribute('href', /#mar-file-ts$/u);
      await expect
        .poll(() => symbol.evaluate((node: SVGUseElement) => node.getBBox().width))
        .toBeGreaterThan(0);
      expect(await page.evaluate(() => localStorage.getItem('mar.icon-theme.v2'))).toBeNull();
      await page.locator('.workspace-file-tree').screenshot({
        path: testInfo.outputPath(`mar-file-tree-${theme}.png`)
      });
    }
  } finally {
    await fixture.close();
  }
});

test('File tree updates rendered rows, permissions and locale while keeping its virtual layout bounded', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.goto(`${fixture.url}file-tree.html`);
    const tree = page.getByRole('tree');
    const scroll = page.locator('.workspace-file-tree');
    const row = page.locator('[data-file-path="notes.txt"]');
    await expect(row).toBeVisible();
    expect(await tree.getByRole('treeitem').count()).toBeLessThan(42);
    expect(
      await scroll.evaluate((element) => element.scrollWidth - element.clientWidth)
    ).toBeGreaterThan(1);
    const rootName = await page.locator('[data-file-path="."] .tree-name').boundingBox();
    const childName = await row.locator('.tree-name').boundingBox();
    expect(childName!.x - rootName!.x).toBeCloseTo(8, 0);
    await expect(row).toHaveAttribute('draggable', 'true');
    await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(row).toContainText('Renamed.ts');
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await expect(row).toHaveAttribute('aria-selected', 'true');
    const rowShell = row.locator('..');
    const more = rowShell.getByRole('button', { name: 'More actions for Renamed.ts' });
    await row.hover();
    await more.click();
    const menu = page.getByRole('menu', { name: 'More actions for Renamed.ts' });
    await expect(menu).toBeVisible();
    await expect(more).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const rowBox = await rowShell.boundingBox();
    await expect
      .poll(async () => {
        const menuBox = await menu.boundingBox();
        return menuBox!.y - rowBox!.y - rowBox!.height;
      })
      .toBeGreaterThanOrEqual(0);
    await page.screenshot({
      path: test.info().outputPath('file-tree-menu-below-row.png'),
      animations: 'disabled'
    });
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Change locale' }).click();
    const localizedMore = rowShell.getByRole('button', { name: 'Renamed.ts 更多操作' });
    await row.hover();
    await localizedMore.click();
    await expect(page.getByRole('menu', { name: 'Renamed.ts 更多操作' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Toggle loading' }).click();
    await scroll.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(tree.locator('.file-tree-load-more [role="status"]')).toBeVisible();
    await page.getByRole('button', { name: 'Toggle loading' }).click();
    await expect(tree.locator('.file-tree-load-more [role="status"]')).toHaveCount(0);
    await scroll.evaluate((element) => {
      element.scrollTop = 0;
    });
    await page.getByRole('button', { name: 'Toggle mutations' }).click();
    await expect(row).toHaveAttribute('draggable', 'false');
    await page.getByRole('button', { name: 'Toggle mutations' }).click();
    await page.getByRole('button', { name: 'Toggle mobile' }).click();
    await expect(row).toHaveAttribute('draggable', 'false');
    await localizedMore.click();
    const openMenu = page.getByRole('menu');
    await expect(openMenu).toBeVisible();
    await page
      .getByRole('button', { name: 'Toggle disabled' })
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(row).toBeDisabled();
    await expect(openMenu).toBeHidden();
    await page.getByRole('button', { name: 'Toggle directory' }).click();
    await expect(row).toHaveCount(0);
    await expect(page.locator('[data-file-path="."]')).toHaveAttribute('aria-expanded', 'false');
  } finally {
    await fixture.close();
  }
});
