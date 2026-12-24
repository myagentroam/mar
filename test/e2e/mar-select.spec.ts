import { expect, type Locator, test } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture(['test/e2e/support/mar-select.html']);
});
test.afterAll(async () => {
  await fixture?.close();
});

test('Forced colors separate a single selection from the keyboard candidate', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto(`${fixture.url}mar-select.html`);
  await page.getByRole('button', { name: 'Open at zero' }).click();
  const list = page.getByRole('listbox', { name: 'Record state' });
  const selected = list.getByRole('option', { selected: true });
  await page.keyboard.press('ArrowDown');
  await expect(selected.locator('.mar-ui-option__content')).toHaveCSS(
    'text-decoration-line',
    'underline'
  );
  await expect(
    list.getByRole('option', { selected: false }).first().locator('.mar-ui-option__content')
  ).toHaveCSS('text-decoration-line', 'none');
});

test('Dark Select hover is distinct from its popup and does not replace selection', async ({
  page
}, testInfo) => {
  await page.goto(`${fixture.url}mar-select.html`);
  await page.locator('html').evaluate((element) => (element.dataset.theme = 'dark'));
  await page.getByRole('button', { name: 'Open at zero' }).click();
  const list = page.getByRole('listbox', { name: 'Record state' });
  const selected = list.getByRole('option', { selected: true });
  const option = list.getByRole('option', { selected: false }).first();
  const background = (element: Element) => getComputedStyle(element).backgroundColor;
  const swatch = await selected.evaluate(background);
  const surface = resolvedColorToHex(await list.evaluate(background));
  await option.hover();
  const hover = resolvedColorToHex(await option.evaluate(background));
  expect(hover).toMatch(/^#([\da-f]{2})\1\1$/u);
  expect(
    parseInt(hover.slice(1, 3), 16) - parseInt(surface.slice(1, 3), 16)
  ).toBeGreaterThanOrEqual(20);
  expect(hover).not.toBe(resolvedColorToHex(swatch));
  // Separate the two fills without leaving a dead strip between pointer targets.
  for (const row of [selected, option]) {
    await expect(row).toHaveCSS('background-clip', 'padding-box');
    const edges = await row.evaluate((element) => {
      const style = getComputedStyle(element);
      return [style.borderBlockStartWidth, style.borderBlockEndWidth];
    });
    expect(edges).toEqual(['1px', '1px']);
  }
  const first = (await selected.boundingBox())!;
  const second = (await option.boundingBox())!;
  expect(first.y + first.height).toBeCloseTo(second.y, 1);
  await expect(selected).toHaveCSS('background-color', swatch);
  await selected.hover();
  await expect(selected).toHaveCSS('background-color', swatch);
  await option.hover();
  await list.screenshot({ path: testInfo.outputPath('select-dark-hover.png') });
  await page.mouse.click(second.x + second.width / 2, second.y);
  await expect(page.getByRole('combobox', { name: 'Record state' })).toHaveText('0');
});

test('a filterable multiple select creates tags without crossing the selection limit', async ({
  page
}) => {
  await page.goto(`${fixture.url}mar-select.html`);
  const tags = page.getByRole('combobox', { name: 'Catalog tags' });
  const list = page.getByRole('listbox', { name: 'Catalog tags' });
  await tags.click();
  await expect(list).toHaveClass(/test-tags-popup/u);
  await expect(list).toHaveAttribute('aria-multiselectable', 'true');
  await expect(list.getByRole('option', { name: 'Pinned tag' })).toBeDisabled();
  await tags.fill('Alpha');
  await expect(list.getByRole('group', { name: 'Pinned' })).toHaveCount(0);
  await expect(list.getByRole('option')).toHaveCount(1);
  const field = page.locator('.mar-ui-select__field').filter({ has: tags });
  expect((await list.boundingBox())!.width).toBeCloseTo((await field.boundingBox())!.width, 0);
  await tags.press('Enter');
  await expect(page.getByTestId('tags')).toHaveText('["pinned","alpha"]');
  await tags.fill('新标记');
  await tags.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(page.getByTestId('tags')).toHaveText('["pinned","alpha"]');
  await tags.press('Enter');
  await expect(page.getByTestId('tags')).toHaveText('["pinned","alpha","新标记"]');
  await expect(list.getByRole('option', { name: 'Bravo' })).toBeDisabled();
  await tags.fill('Another tag');
  await tags.press('Enter');
  await expect(page.getByTestId('tags')).toHaveText('["pinned","alpha","新标记"]');
  await tags.press('Escape');
  await expect(list).toBeHidden();
  await expect(tags).toHaveValue('');
  await tags.press('Backspace');
  await expect(page.getByTestId('tags')).toHaveText('["pinned","alpha"]');
  await page
    .locator('.mar-ui-select')
    .filter({ has: tags })
    .getByRole('button', { name: 'Clear', exact: true })
    .click();
  await expect(page.getByTestId('tags')).toHaveText('["pinned"]');
  await expect(tags).toBeFocused();
  await tags.press('ArrowDown');
  await page.screenshot({ path: test.info().outputPath('filterable-tags.png') });
});

test('the open tag menu stays anchored when the selected tags wrap', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}mar-select.html`);
  const tags = page.getByRole('combobox', { name: 'Catalog tags' });
  const select = page.locator('.mar-ui-select').filter({ has: tags });
  const field = select.locator('.mar-ui-select__field');
  await expect(tags).toHaveCSS('font-size', '13px');
  await expect(field.locator('.mar-ui-select__tag').first()).toHaveCSS('font-size', '13px');
  await select.evaluate((element) => element.style.setProperty('width', '200px'));
  const list = page.getByRole('listbox', { name: 'Catalog tags' });
  await tags.click();
  const initialField = (await field.boundingBox())!;
  const initialList = (await list.boundingBox())!;
  const gap = initialList.y - initialField.y - initialField.height;
  expect(gap).toBeGreaterThan(0);

  await tags.press('Enter');
  await expect(page.getByTestId('tags')).toHaveText('["pinned","alpha"]');
  const wrappedField = (await field.boundingBox())!;
  expect(wrappedField.height).toBeGreaterThan(initialField.height);
  await expect
    .poll(async () => (await list.boundingBox())!.y)
    .toBeCloseTo(wrappedField.y + wrappedField.height + gap, 0);
  await expect(tags).toBeFocused();
  await page.screenshot({ path: info.outputPath('wrapped-tags-popup.png') });

  await tags.press('Backspace');
  await expect(page.getByTestId('tags')).toHaveText('["pinned"]');
  await expect.poll(async () => (await list.boundingBox())!.y).toBeCloseTo(initialList.y, 0);
  await select.evaluate((element) => element.style.setProperty('width', '230px'));
  await expect.poll(async () => (await list.boundingBox())!.width).toBe(230);
  expect(errors).toEqual([]);
});

test('data options preserve falsy values when loading, choosing and clearing', async ({ page }) => {
  await page.goto(`${fixture.url}mar-select.html`);
  const state = page.getByRole('combobox', { name: 'Record state' });
  const list = page.getByRole('listbox', { name: 'Record state' });
  const select = page.locator('.mar-ui-select').filter({ has: state });
  const clear = select.getByRole('button', { name: 'Clear', exact: true });
  await expect(state).toHaveText('No');
  await state.click();
  await expect(state).toHaveAttribute('aria-busy', 'true');
  await expect(list.getByRole('option')).toHaveCount(0);
  await state.press('Escape');
  await page.getByRole('button', { name: 'Open at zero' }).click();
  await expect(state).toBeFocused();
  await expect(list.getByRole('option', { name: 'No' })).toHaveAttribute('aria-selected', 'true');
  await state.press('Enter');
  await expect(state).toHaveText('0');
  const suffix = select.locator('.mar-ui-select__suffix');
  const beforeClear = (await suffix.boundingBox())!.width;
  expect((await clear.boundingBox())!.width).toBeGreaterThanOrEqual(24);
  await clear.click();
  await expect(clear).toHaveCount(0);
  expect((await suffix.boundingBox())!.width).toBeCloseTo(beforeClear, 1);
  await expect(page.getByTestId('events')).toHaveText(
    '["update:0","change:0","update:undefined","change:undefined","clear"]'
  );
  await expect(state).toBeFocused();
});

test('branch tag actions distinguish a cancelled key press from activation', async ({ page }) => {
  await page.goto(`${fixture.url}mar-select.html`);
  await page.mouse.move(0, 0);
  const branches = page.getByRole('combobox', { name: 'Git branches' });
  const primary = await branches.evaluate((el) => getComputedStyle(el).color);
  await branches.focus();
  for (const name of ['Clear Main', '+2']) {
    await page.keyboard.press('Tab');
    const action = page.getByRole('button', { name, exact: true });
    await expect(action).toBeFocused();
    await expect(action).toHaveCSS('outline-style', 'solid');
    const idle = await action.evaluate((el) => getComputedStyle(el).color);
    expect(idle).not.toBe(primary);
    await page.keyboard.down('Space');
    expect(await action.evaluate((el) => getComputedStyle(el).color)).toBe(primary);
    await expect(page.getByTestId('branches')).toHaveText('["main","release","topic"]');
    await page.keyboard.press('Tab');
    await page.keyboard.up('Space');
    await expect(action).toHaveCSS('color', idle);
    await page.keyboard.press('Shift+Tab');
    await expect(action).toBeFocused();
    await expect(action).toHaveCSS('color', idle);
    await expect(page.getByTestId('branches')).toHaveText('["main","release","topic"]');
  }
  const summary = page.getByRole('button', { name: '+2' });
  await summary.press('Escape');
  await expect(summary).toHaveAttribute('aria-expanded', 'false');
  await summary.press('Space');
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('branches')).toHaveText('["release","topic"]');
  await expect(branches).toBeFocused();
});

test('narrow compact tags keep text and independent action targets', async ({ page }) => {
  await page.goto(`${fixture.url}mar-select.html`);
  const branches = page.getByRole('combobox', { name: 'Git branches' });
  const select = page.locator('.mar-ui-select').filter({ has: branches });
  await branches.focus();
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const height = (await select.boundingBox())!.height;
    let previousWidth = 0;
    for (const size of [96, 112, 119, 120, 128, 144, 220]) {
      await select.evaluate((el, size) => (el.style.width = `${size}px`), size);
      const field = (await select.boundingBox())!;
      expect(field.height).toBe(height);
      const label = select.locator('.mar-ui-select__tag .mar-ui-select__label');
      const text = (await label.boundingBox())!;
      expect(text.width).toBeGreaterThanOrEqual(10);
      expect(text.width).toBeGreaterThanOrEqual(previousWidth);
      previousWidth = text.width;
      let right = text.x + text.width;
      for (const name of ['Clear Main', '+2', 'Clear']) {
        const action = select.getByRole('button', { name, exact: true });
        const box = (await action.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(right);
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
        right = box.x + box.width;
      }
      expect(right).toBeLessThanOrEqual(field.x + field.width);
    }
  }
});

test('a three-digit summary keeps its own target in a narrow branch field', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto(`${fixture.url}mar-select.html?many-branches`);
  const branches = page.getByRole('combobox', { name: 'Git branches' });
  const select = page.locator('.mar-ui-select').filter({ has: branches });
  await select.evaluate((el) => (el.style.width = '96px'));
  await branches.focus();
  const remove = select.getByRole('button', { name: 'Clear Main' });
  const summary = select.getByRole('button', { name: '+100' });
  const box = (await remove.boundingBox())!;
  const preview = (await summary.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(preview.x);
  expect(
    (await select.locator('.mar-ui-select__tag .mar-ui-select__label').boundingBox())!.width
  ).toBeGreaterThanOrEqual(10);
  await summary.click({ position: { x: 1, y: 12 } });
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  await remove.click({ position: { x: box.width - 1, y: 12 } });
  await expect(select.getByRole('button', { name: '+99' })).toBeVisible();
  await expect(branches).toBeFocused();
});

test('compact branch tags stay on one line and separate tag removal from clearing', async ({
  page
}, info) => {
  await page.goto(`${fixture.url}mar-select.html`);
  const branches = page.getByRole('combobox', { name: 'Git branches' });
  const select = page.locator('.mar-ui-select').filter({ has: branches });
  const field = select.locator('.mar-ui-select__field');
  const clear = select.getByRole('button', { name: 'Clear', exact: true });
  const list = page.getByRole('listbox', { name: 'Git branches' });
  const caret = field.locator('.mar-ui-select__suffix > .mar-ui-select__icon');

  for (const action of [
    select.getByRole('button', { name: 'Clear Main' }),
    select.getByRole('button', { name: '+2' })
  ]) {
    const target = (await action.boundingBox())!;
    expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(24);
  }
  await expect(clear).toHaveCSS('opacity', '0');
  await expect(caret).toBeVisible();
  await branches.focus();
  await expect(clear).toHaveCSS('opacity', '1');
  await expect(caret).toBeHidden();
  await clear.click();
  const emptyHeight = (await field.boundingBox())!.height;
  await branches.click();
  const long = list.getByRole('option', { name: /^feature\//u });
  await long.click();
  await branches.press('Escape');
  await expect(page.getByTestId('branches')).toHaveText('["long"]');
  await expect(branches).toHaveAccessibleDescription(/^feature\//u);
  const tag = select.locator('.mar-ui-select__tag').filter({ hasText: /^feature\//u });
  await expect(tag).toBeVisible();
  const remove = tag.getByRole('button', { name: /^Clear feature\//u });
  await expect(remove).toBeVisible();
  await expect(tag).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  expect((await field.boundingBox())!.height).toBe(emptyHeight);

  await branches.click();
  await list.getByRole('option', { name: 'Main' }).click();
  await expect(select.getByRole('button', { name: '+1' })).toBeVisible();
  expect((await field.boundingBox())!.height).toBe(emptyHeight);
  await field.screenshot({ path: info.outputPath('compact-branch-tags.png') });
  await remove.click({ position: { x: 2, y: 2 } });
  await expect(page.getByTestId('branches')).toHaveText('["main"]');
  await expect(list).toBeVisible();
  await clear.click();
  await expect(page.getByTestId('branches')).toHaveText('[]');
  await expect(branches).toBeFocused();
});

test('Select and Dropdown limit long menus and show hints only for clipped labels', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}mar-select.html`);
  const branches = page.getByRole('combobox', { name: 'Git branches' });
  const list = page.getByRole('listbox', { name: 'Git branches' });
  const tooltip = page.getByRole('tooltip');
  const cap = await page
    .locator('html')
    .evaluate((html) => 24 * parseFloat(getComputedStyle(html).fontSize));
  // The overlaid tag actions have their own hit targets in the center of this field.
  const openBranches = () => branches.click({ position: { x: 1, y: 1 } });
  await openBranches();
  expect((await list.boundingBox())!.width).toBeLessThanOrEqual(cap + 0.5);
  expect((await list.boundingBox())!.width).toBeGreaterThan(220);
  const long = list.getByRole('option', { name: /^feature\//u });
  const short = list.getByRole('option', { name: 'Main' });
  const selectedBackground = await list.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--mar-ui-fill-selection)';
    element.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  await expect(short).toHaveAttribute('aria-selected', 'true');
  await expect(short).toHaveCSS('background-color', selectedBackground);
  await long.hover();
  await expect(tooltip).toHaveText((await long.innerText()).trim());
  await branches.press('Escape');
  await expect(tooltip).toBeHidden();
  await expect(list).toBeHidden();
  await expect(branches).toBeFocused();

  await openBranches();
  await long.hover();
  await expect(tooltip).toBeVisible();
  await short.hover();
  await expect(tooltip).toBeHidden();
  await page.mouse.move(0, 0);
  await branches.press('End');
  await branches.press('ArrowUp');
  await expect(branches).toHaveAttribute('aria-activedescendant', (await long.getAttribute('id'))!);
  expect((await long.boundingBox())!.height).toBeGreaterThan((await short.boundingBox())!.height);
  await branches.press('Escape');

  await page.getByRole('button', { name: 'Open commands' }).click();
  const menu = page.getByRole('menu');
  expect((await menu.boundingBox())!.width).toBeLessThanOrEqual(cap + 0.5);
  const command = menu.getByRole('menuitem', { name: /^feature\//u });
  await command.hover();
  await expect(tooltip).toHaveText((await command.innerText()).trim());
  await page.mouse.move(0, 0);
  await expect(tooltip).toBeHidden();
  await page.keyboard.press('ArrowDown');
  await expect(command).toBeFocused();
  await expect(tooltip).toBeVisible();
  await command.press('Enter');
  await expect(page.getByTestId('command')).toHaveText('"long"');
  await expect(tooltip).toBeHidden();
});

async function expectSummaryHint(preview: Locator, radius: string) {
  await expect(preview).toHaveCSS('border-radius', radius);
  await expect(preview).toHaveRole('tooltip');
  await expect(preview).not.toHaveAttribute('data-arrow');
  await expect(preview).toHaveCSS('padding', '0px');
  await expect(preview.locator('.mar-ui-popup__content')).toHaveCSS('padding', '6px 10px');
}

test('the collapsed tag preview is readable on hover and dismisses with Escape', async ({
  page
}) => {
  await page.goto(`${fixture.url}mar-select.html`);
  const branches = page.getByRole('combobox', { name: 'Git branches' });
  const summary = page.getByRole('button', { name: '+2' });
  const preview = page.locator('.mar-ui-select__summary-content');
  await branches.focus();
  await summary.hover();
  await expect(preview).toBeVisible();
  await expectSummaryHint(preview, '8px');
  await preview.hover();
  await expect(preview).toBeVisible();
  await branches.press('Escape');
  await expect(preview).toBeHidden();
  await expect(branches).toBeFocused();
  await summary.focus();
  await expect(preview).toBeVisible();
  await summary.press('Escape');
  await expect(preview).toBeHidden();
  await expect(summary).toBeFocused();
  await expect(summary).toHaveCSS(
    'border-radius',
    await summary.locator('..').evaluate((el) => getComputedStyle(el).borderRadius)
  );
  await summary.hover();
  await expect(preview).toBeVisible();
  await summary.click();
  await expect(preview).toBeVisible();
});

test('collapsed tags remain readable and the grouped list stays reachable on touch', async ({
  browser
}, info) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}mar-select.html`);
    const summary = page.getByRole('button', { name: '+2' });
    const branches = page.getByRole('combobox', { name: 'Git branches' });
    await expect(
      page
        .locator('.mar-ui-select__field')
        .filter({ has: branches })
        .getByRole('button', { name: 'Clear', exact: true })
    ).toHaveCSS('opacity', '1');
    await expect(summary).toHaveAccessibleDescription('Release Topic');
    await branches.evaluate((element) => {
      const field = element.closest<HTMLElement>('.mar-ui-select__field')!;
      field.style.overflow = 'hidden';
    });
    for (const action of [summary, page.getByRole('button', { name: 'Clear Main' })]) {
      const box = (await action.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
    }
    await summary.tap({ position: { x: 2, y: 2 } });
    await expect(summary).toHaveAttribute('aria-expanded', 'true');
    const preview = page.locator('.mar-ui-select__summary-content');
    await expect(preview).toBeInViewport({ ratio: 1 });
    await expectSummaryHint(preview, '10px');
    await expect(preview).toHaveText(/Release\s+Topic/u);
    await summary.tap();
    await expect(preview).toBeHidden();
    await expect(summary).toHaveAttribute('aria-expanded', 'false');
    await summary.tap();
    await expect(preview).toBeVisible();
    // The center of the field can belong to the separate +N preview button.
    const fieldTap = { position: { x: 6, y: 10 } };
    await branches.tap(fieldTap);
    await expect(preview).toBeHidden();
    const list = page.getByRole('listbox', { name: 'Git branches' });
    await expect(list).toBeInViewport();
    const long = list.getByRole('option', { name: /^feature\//u });
    expect((await long.boundingBox())!.height).toBeGreaterThan(
      (await list.getByRole('option', { name: 'Main' }).boundingBox())!.height
    );
    await expect(list.getByRole('group', { name: 'Remote' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('grouped-branches-touch.png') });
    await list.getByRole('option', { name: 'Release' }).tap();
    await expect(page.getByTestId('branches')).toHaveText('["main","topic"]');
    await expect(list).toBeVisible();
    await branches.tap(fieldTap);
    await expect(list).toBeHidden();
    await page.getByRole('button', { name: 'Open commands' }).tap();
    const menu = page.getByRole('menu');
    const shortCommand = menu.getByRole('menuitem', { name: 'Short action' });
    const longCommand = menu.getByRole('menuitem', { name: /^feature\//u });
    await expect(menu).toBeInViewport({ ratio: 1 });
    expect((await longCommand.boundingBox())!.height).toBeGreaterThan(
      (await shortCommand.boundingBox())!.height
    );
    await longCommand.tap();
    await expect(page.getByTestId('command')).toHaveText('"long"');
  } finally {
    await context.close();
  }
});
