import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

test('File tree uses the pointer for its context menu and the button for More', async ({
  page
}) => {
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
      await expect(menu).not.toHaveAttribute('data-arrow');
      await expect
        .poll(async () => Math.abs((await menu.boundingBox())!.x - box.x - x))
        .toBeLessThan(2);
      await expect.poll(async () => Math.abs((await menu.boundingBox())!.y - y)).toBeLessThan(6);
    }
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(file).toBeFocused();

    await file.press('Shift+F10');
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute('data-arrow');
    await page.keyboard.press('Escape');
    await expect(file).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(tree.getByRole('treeitem', { name: '.agents', exact: true })).toBeFocused();
    await expect(menu).toBeHidden();

    const more = tree.getByRole('button', { name: 'More actions for notes.txt' });
    await file.hover();
    await more.click();
    await expect(menu).toHaveAttribute('data-arrow');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();

    await file.press('Shift+F10');
    await expect(menu).toBeVisible();
    await more.click();
    await expect(menu).toBeHidden();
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
    const x = Math.floor(box.x + box.width - 8);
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
    await file.click({ button: 'right' });
    await expect(menu).toBeVisible();
    await scroller.evaluate((element) => (element.scrollTop += 12));
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(12);
    await expect(file).toBeInViewport();
    await expect(menu).toBeHidden();

    await file.press('Shift+F10');
    await expect(menu).toHaveAttribute('data-arrow');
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
    await tree.dispatchEvent('dragenter', { dataTransfer: other });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);
    const treeSpace = tree.getByRole('tree');
    await treeSpace.dispatchEvent('dragenter', { dataTransfer: files });
    await expect(tree).toHaveCSS('outline', `${dropColor} dashed 2px`);
    await treeSpace.dispatchEvent('dragleave', {
      dataTransfer: files,
      relatedTarget: await page.locator('body').elementHandle()
    });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);
    await tree.dispatchEvent('dragenter', { dataTransfer: files });
    await expect(tree).toHaveCSS('outline', `${dropColor} dashed 2px`);
    await folder.dispatchEvent('dragenter', { dataTransfer: files });
    await tree.dispatchEvent('dragleave', {
      dataTransfer: files,
      relatedTarget: await folder.elementHandle()
    });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);
    await expect(folder).toHaveCSS('outline', `${dropColor} dashed 2px`);
    await file.dispatchEvent('dragenter', { dataTransfer: files });
    await folder.dispatchEvent('dragleave', { dataTransfer: files });
    await expect(folder).not.toHaveClass(/drop-target/);
    await expect(tree).toHaveCSS('outline', `${dropColor} dashed 2px`);
    await file.dispatchEvent('dragleave', { dataTransfer: files });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);

    await file.dispatchEvent('dragstart', { dataTransfer: other });
    await tree.dispatchEvent('dragenter', { dataTransfer: other });
    await expect(tree).not.toHaveClass(/is-root-drop-target/);
    await file.dispatchEvent('dragenter', { dataTransfer: other });
    await expect(file.locator('..')).not.toHaveClass(/drop-target/);
    await folder.dispatchEvent('dragenter', { dataTransfer: other });
    await expect(folder).toHaveCSS('outline', `${dropColor} solid 1px`);
    await file.dispatchEvent('dragend', { dataTransfer: other });
    await expect(folder).not.toHaveClass(/drop-target/);

    const folderSource = tree.locator('[data-file-path="src"]');
    const nested = tree.locator('[data-file-path="src/nested"]').locator('..');
    const outcome = page.getByRole('status', { name: 'Drop outcome' });
    await folderSource.dispatchEvent('dragstart', { dataTransfer: other });
    await nested.dispatchEvent('dragenter', { dataTransfer: other });
    await expect(nested).not.toHaveClass(/drop-target/);
    await nested.dispatchEvent('drop', { dataTransfer: other });
    await expect(outcome).toHaveText('Invalid drop');

    await file.dispatchEvent('dragstart', { dataTransfer: other });
    await folder.dispatchEvent('dragenter', { dataTransfer: other });
    await folder.dispatchEvent('drop', { dataTransfer: other });
    await expect(outcome).toHaveText('notes.txt → src');
    await Promise.all([files.dispose(), other.dispose()]);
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
    ).toBeLessThanOrEqual(1);
    const rootName = await page.locator('[data-file-path="."] .tree-name').boundingBox();
    const childName = await row.locator('.tree-name').boundingBox();
    expect(childName!.x - rootName!.x).toBeCloseTo(8, 0);
    await expect(row).toHaveAttribute('draggable', 'true');
    await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(row).toContainText('Renamed.ts');
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await expect(row).toHaveAttribute('aria-selected', 'true');
    await row.hover();
    const actions = row.locator('..').locator('.file-tree-more');
    await expect(actions).toBeVisible();
    const englishLabel = await actions.getAttribute('aria-label');
    await actions.click();
    const menu = page.getByRole('menu', { name: englishLabel! });
    await expect(menu).toBeVisible();
    const rowBox = await row.locator('..').boundingBox();
    await expect
      .poll(async () => {
        const menuBox = await menu.boundingBox();
        return menuBox!.y - rowBox!.y - rowBox!.height;
      })
      .toBeGreaterThanOrEqual(8);
    await page.screenshot({
      path: test.info().outputPath('file-tree-menu-below-row.png'),
      animations: 'disabled'
    });
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Change locale' }).click();
    await row.hover();
    await expect(actions).not.toHaveAttribute('aria-label', englishLabel!);
    await expect(actions).toHaveAttribute('aria-label', /Renamed.ts/);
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
    await row.press('Shift+F10');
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
