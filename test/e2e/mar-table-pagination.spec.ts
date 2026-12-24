import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

const entry = 'test/e2e/support/mar-table-pagination.html';
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture(entry);
});
test.afterAll(async () => {
  await fixture?.close();
});
test.beforeEach(async ({ page }) => {
  await page.goto(`${fixture.url}mar-table-pagination.html`);
});

test('Forced colors preserve sort direction and both directional targets', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  const name = page
    .getByRole('table', { name: 'Records' })
    .getByRole('columnheader', { name: 'Name', exact: true });
  for (const direction of ['ascending', 'descending']) {
    const target = name.locator(`[data-sort-order="${direction}"]`);
    await target.click();
    await page.mouse.move(0, 0);
    await page.getByRole('button', { name: 'Accept page' }).focus();
    await expect(name).toHaveAttribute('aria-sort', direction);
    const active = await target.evaluate((el) => getComputedStyle(el, '::before').clipPath);
    expect(active).toContain('polygon');
    const other = name.locator(`[data-sort-order]:not([data-sort-order="${direction}"])`);
    expect(await other.evaluate((el) => getComputedStyle(el, '::before').visibility)).toBe(
      'hidden'
    );
  }
});

test('Forced colors mark only the accepted page after focus leaves', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  const pager = page.locator('.mar-ui-pagination');
  for (const n of [2, 3]) {
    const current = pager.getByRole('button', { name: `Page ${n}`, exact: true });
    await current.click();
    await page.getByRole('button', { name: 'Accept page' }).click();
    await page.mouse.move(0, 0);
    await expect(current).toHaveAttribute('aria-current', 'page');
    await expect(current).toHaveCSS('text-decoration-line', 'underline');
    await expect(pager.getByRole('button', { name: `Page ${n - 1}`, exact: true })).toHaveCSS(
      'text-decoration-line',
      'none'
    );
  }
});
test('Table updates conditional status slots without replacing the data', async ({ page }) => {
  const table = page.getByRole('table', { name: 'Empty table' });
  const empty = table.getByText('Nothing here', { exact: true });
  const loading = page.getByRole('progressbar', { name: 'Loading records' });
  const retry = table.getByRole('button', { name: 'Retry loading records' });
  await expect(empty).toBeVisible();
  const emptyBody = (await table.locator('tbody').boundingBox())!;

  await page.getByRole('button', { name: 'Show table loading' }).click();
  await expect(loading).toBeVisible();
  await expect(empty).toHaveCount(0);
  await expect(page.locator('.mar-ui-table__loading').filter({ has: loading })).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)'
  );
  const loadingBody = (await table.locator('tbody').boundingBox())!;
  expect(loadingBody.height).toBe(emptyBody.height);
  const ring = (await loading.boundingBox())!;
  expect(ring.y + ring.height / 2).toBeCloseTo(loadingBody.y + loadingBody.height / 2, 0);

  await page.getByRole('button', { name: 'Show custom empty state' }).click();
  await expect(retry).toBeVisible();
  await expect(loading).toHaveCount(0);

  await page.getByRole('button', { name: 'Show default empty state' }).click();
  await expect(empty).toBeVisible();
  await expect(retry).toHaveCount(0);
});

test('Table refresh preserves rows and centers feedback in the scrolled body', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(fixture.url + 'mar-table-pagination.html?limited');
  const table = page.getByRole('table', { name: 'Records' });
  const viewport = page.locator('.mar-ui-table__viewport').filter({ has: table });
  const loading = page.getByRole('progressbar', { name: 'Refreshing records' });
  const layout = () =>
    viewport.evaluate((el) => [el.scrollLeft, el.scrollTop, el.scrollHeight, el.clientHeight]);
  await viewport.evaluate((el) => el.scrollTo(el.scrollWidth, el.scrollHeight));
  const before = await layout();
  expect(before[0]).toBeGreaterThan(0);
  expect(before[1]).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Show table loading' }).click();
  await expect(loading).toBeVisible();
  await expect(table.locator('tbody tr')).toHaveCount(2);
  expect(await layout()).toEqual(before);
  const center = await viewport.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const top = el.querySelector('th')!.getBoundingClientRect().bottom;
    return { x: box.left + el.clientWidth / 2, y: (top + box.top + el.clientHeight) / 2 };
  });
  const ring = (await loading.boundingBox())!;
  expect(Math.abs(ring.x + ring.width / 2 - center.x)).toBeLessThan(1);
  expect(Math.abs(ring.y + ring.height / 2 - center.y)).toBeLessThan(1);
  await page.getByRole('button', { name: 'Show default empty state' }).click();
  await expect(loading).toHaveCount(0);
  expect(await layout()).toEqual(before);
});

for (const [width, compact, headerFont, bodyFont] of [
  [1280, 26, '12px', '13px'],
  [390, 32, '11px', '13px']
] as const) {
  test(`Table keeps a compact header and readable rows at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    const records = page.getByRole('table', { name: 'Records' });
    const header = records.getByRole('columnheader', { name: 'Name', exact: true });
    const label = records.getByRole('columnheader', { name: 'Note', exact: true });
    const sort = header.getByRole('button');
    for (const cell of [header, label]) {
      await expect(cell).toHaveCSS('font-size', headerFont);
      await expect(cell).toHaveCSS('font-weight', '500');
      expect((await cell.boundingBox())!.height).toBeCloseTo(compact + 5, 1);
    }
    await expect(sort).toHaveCSS('font-size', headerFont);
    expect((await sort.boundingBox())!.height).toBeGreaterThanOrEqual(compact);

    const organization = page.getByRole('table', { name: 'Organizations' });
    const value = organization.getByRole('cell', { name: 'Child', exact: true });
    await expect(value).not.toHaveCSS('cursor', 'pointer');
    await expect(records.getByRole('cell').first()).toHaveCSS('cursor', 'pointer');
    await expect(value).toHaveCSS('font-size', bodyFont);
    await expect(value).toHaveCSS('padding-inline-start', width < 768 ? '6px' : '10px');
    expect((await value.boundingBox())!.height).toBeCloseTo(compact + 7, 1);
    const act = records.getByRole('button', { name: 'Act 0' });
    expect((await act.boundingBox())!.height).toBeGreaterThanOrEqual(compact);
    await records.locator('..').screenshot({ path: testInfo.outputPath('compact-table.png') });

    // The trailing part of the header must belong to the same button as its label.
    const edge = { x: (await header.boundingBox())!.width - 3, y: 4 };
    await header.hover({ position: edge });
    await page.mouse.down();
    const pressed = await sort.evaluate((button) => button.matches(':active'));
    await page.mouse.up();
    await expect(header).toHaveAttribute('aria-sort', 'ascending');
    expect(pressed).toBe(true);
  });
}

test('Long headers in narrow columns wrap without covering adjacent columns', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 850 });
  const table = page.getByRole('table', { name: 'Narrow columns' });
  const sortable = table.getByRole('columnheader', { name: 'Configuration', exact: true });
  const plain = table.getByRole('columnheader', { name: 'Synchronization', exact: true });
  for (const header of [sortable, plain]) {
    const fits = await header.evaluate((cell) => {
      const content = cell.firstElementChild!;
      return content.scrollWidth === content.clientWidth && cell.scrollWidth === cell.clientWidth;
    });
    expect(fits).toBe(true);
    expect((await header.boundingBox())!.height).toBeGreaterThan(25);
  }
  const sort = sortable.getByRole('button');
  await sort.press('Enter');
  await expect(sortable).toHaveAttribute('aria-sort', 'ascending');
  await expect(sort).toBeFocused();
  await table
    .locator('thead')
    .screenshot({ path: testInfo.outputPath('wrapped-table-header.png') });
});

test('Table sorts stable rows locally, delegates custom sorting, and preserves slots', async ({
  page
}) => {
  const table = page.getByRole('table', { name: 'Records' });
  const body = table.locator('tbody');
  const zulu = body.getByRole('row').filter({ hasText: 'Zulu' });
  const original = await zulu.elementHandle();
  const name = table.getByRole('columnheader', { name: 'Name' });
  const sort = name.getByRole('button');
  await expect(body.getByRole('row').first()).toContainText('Zulu');
  await sort.press('Enter');
  await expect(name).toHaveAttribute('aria-sort', 'ascending');
  await expect(body.getByRole('row').first()).toContainText('Alpha');
  expect(await zulu.evaluate((row, previous) => row.isSameNode(previous), original)).toBe(true);
  await expect(sort).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(name).toHaveAttribute('aria-sort', 'descending');
  await expect(body.getByRole('row').first()).toContainText('Zulu');
  await page.keyboard.press('Enter');
  await expect(name).not.toHaveAttribute('aria-sort');
  await expect(sort).toBeFocused();

  const remote = table.getByRole('columnheader', { name: 'Remote' });
  await remote.getByRole('button').click();
  await expect(page.getByRole('status', { name: 'Sort' })).toHaveText('details.value:ascending');
  await expect(name).not.toHaveAttribute('aria-sort');
  await expect(remote).toHaveAttribute('aria-sort', 'ascending');
  await expect(body.getByRole('row').first()).toContainText('Zulu');
  await page.getByRole('button', { name: 'Toggle column' }).click();
  await expect(table.getByRole('columnheader', { name: 'Extra' })).toBeVisible();
  await zulu.getByText('Keep Zulu').click();
  await expect(zulu.getByRole('checkbox', { name: 'Keep Zulu' })).toBeChecked();
  await expect(page.getByRole('status', { name: 'Click' })).toBeEmpty();
  await zulu.getByRole('button', { name: 'Act 0' }).click();
  await expect(page.getByRole('status', { name: 'Click' })).toHaveText('action:Zulu');
  await zulu.getByRole('cell', { name: 'Zulu', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Click' })).toHaveText('Zulu');
});

test('Table uses solid neutral sort indicators and a low-contrast dark header surface', async ({
  page
}) => {
  const table = page.getByRole('table', { name: 'Records' });
  const name = table.getByRole('columnheader', { name: 'Name' });
  const button = name.getByRole('button');
  const ascending = button.locator('[data-sort-order="ascending"]');
  const descending = button.locator('[data-sort-order="descending"]');
  const [muted, primary] = await table.evaluate((element) => {
    const probe = document.createElement('span');
    element.before(probe);
    const colors = ['--mar-text-muted', '--mar-text-primary'].map((token) => {
      probe.style.color = `var(${token})`;
      return getComputedStyle(probe).color;
    });
    probe.remove();
    return colors;
  });

  await expect(name).toHaveCSS('background-color', 'rgb(34, 34, 34)');
  await expect(ascending).toHaveCSS('color', muted!);
  await expect(descending).toHaveCSS('color', muted!);
  expect(
    await ascending.evaluate((node) => getComputedStyle(node, '::before').borderBottomWidth)
  ).toBe('5px');
  expect(
    await descending.evaluate((node) => getComputedStyle(node, '::before').borderTopWidth)
  ).toBe('5px');

  await button.press('Enter');
  await expect(name).toHaveAttribute('aria-sort', 'ascending');
  await expect(ascending).toHaveCSS('color', primary!);
  await expect(descending).toHaveCSS('color', muted!);
  await expect(ascending).toHaveCSS('outline-style', 'none');
  await expect(button).toBeFocused();
  await descending.click();
  await expect(name).toHaveAttribute('aria-sort', 'descending');
  await expect(ascending).toHaveCSS('color', muted!);
  await expect(descending).toHaveCSS('color', primary!);
  await descending.click();
  await expect(name).not.toHaveAttribute('aria-sort');
  await expect(descending).toHaveCSS('color', muted!);

  await page.locator('html').evaluate((root) => root.removeAttribute('data-theme'));
  await expect(name).toHaveCSS('background-color', 'rgb(241, 246, 252)');
  await page.locator('html').evaluate((root) => {
    root.style.setProperty('--mar-ui-table-header-bg', '#324951');
  });
  await expect(name).toHaveCSS('background-color', 'rgb(50, 73, 81)');
});

test('Table expands controlled details and tree branches without opening row actions', async ({
  page
}) => {
  const table = page.getByRole('table', { name: 'Records' });
  const disclosure = table.getByRole('button', { name: 'Expand row' }).first();
  await disclosure.press('Space');
  await expect(table.getByText('Details for Zulu')).toBeVisible();
  await expect(table.getByRole('button', { name: 'Collapse row' })).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await expect(page.getByRole('status', { name: 'Click' })).toBeEmpty();
  await table.getByRole('button', { name: 'Collapse row' }).click();
  await expect(table.getByText('Details for Zulu')).toHaveCount(0);

  const zulu = table.getByRole('row').filter({ hasText: 'Zulu' });
  const alpha = table.getByRole('row').filter({ hasText: 'Alpha' });
  await alpha.getByRole('button', { name: 'Expand row' }).click();
  await zulu.getByRole('button', { name: 'Expand row' }).click();
  await expect(page.getByRole('status', { name: 'Expanded rows' })).toHaveText('b,a');
  await table.getByRole('columnheader', { name: 'Name' }).getByRole('button').press('Enter');
  await expect(page.getByRole('status', { name: 'Expanded rows' })).toHaveText('b,a');
  await zulu.getByRole('button', { name: 'Collapse row' }).click();
  await expect(page.getByRole('status', { name: 'Expanded rows' })).toHaveText('b');

  const tree = page.getByRole('table', { name: 'Organizations' });
  await expect(tree.getByRole('cell', { name: 'Child' })).toBeVisible();
  await tree.getByRole('button', { name: 'Collapse row' }).click();
  await expect(tree.getByRole('cell', { name: 'Child' })).toHaveCount(0);
  await tree.getByRole('button', { name: 'Expand row' }).click();
  await expect(tree.getByRole('cell', { name: 'Child' })).toBeVisible();
  await expect(page.getByRole('table', { name: 'Empty table' })).toContainText('Nothing here');
});

test('Table reapplies default expansion to a filtered tree without resetting on unrelated updates', async ({
  page
}) => {
  const tree = page.getByRole('table', { name: 'Organizations' });
  const match = tree.getByRole('cell', { name: 'Matching organization' });
  await expect(match).toBeVisible();
  await tree.getByRole('button', { name: 'Collapse row' }).click();
  await expect(match).toBeHidden();
  await page.getByRole('button', { name: 'Toggle column' }).click();
  await expect(match).toBeHidden();

  await page.getByRole('button', { name: 'Filter organizations' }).click();
  await expect(match).toBeVisible();
  await expect(tree.getByRole('cell', { name: 'Child', exact: true })).toHaveCount(0);
  await tree.getByRole('button', { name: 'Collapse row' }).click();
  await expect(match).toBeHidden();
});

test('Table keeps narrow overflow local and offers one enterable full-value hint', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 740 });
  const table = page.getByRole('table', { name: 'Records' });
  const viewport = page.getByRole('region', { name: 'Records' });
  expect(await viewport.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const longCell = table.getByRole('cell', { name: /^Long unbroken/ });
  await longCell.scrollIntoViewIfNeeded();
  expect(
    await longCell
      .locator('[data-mar-table-overflow]')
      .evaluate((el) => el.scrollWidth > el.clientWidth)
  ).toBe(true);
  await longCell.hover();
  const hint = page.getByRole('tooltip');
  await expect(hint).toHaveText(/^Long unbroken value/);
  await hint.hover();
  await expect(hint).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(hint).toHaveCount(0);
});

test('Plain pagination wraps the total before separating adjacent controls', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 820 });
  await page.goto(`${fixture.url}mar-table-pagination.html?plain`);
  const pager = page.getByRole('navigation', { name: 'Pagination' });
  await pager.evaluate((el) => (el.style.width = '288px'));
  const current = pager.locator('[aria-current="page"]');
  await expect(current).toBeVisible();
  const rows = await pager
    .getByRole('button')
    .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top));
  expect(rows).toHaveLength(7);
  expect(new Set(rows).size).toBe(1);
  expect(await pager.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  const fill = await current.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(fill).not.toBe('rgba(0, 0, 0, 0)');
  await current.hover();
  await expect(current).toHaveCSS('background-color', fill);
  await pager.evaluate((el) => {
    el.style.width = '200px';
  });
  const [prev, next] = await pager
    .locator('.mar-ui-pagination__previous, .mar-ui-pagination__next')
    .evaluateAll((items) => items.map((el) => el.getBoundingClientRect().y));
  expect(next).toBe(prev);
  expect(await pager.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
});

test('Pagination keeps confirmed page, supports jumps and emits once when the range shrinks', async ({
  page
}) => {
  const pager = page.getByRole('navigation', { name: 'Pagination' });
  const requestLog = page.getByRole('status', { name: 'Requests' });
  const compactSize = await pager.evaluate((element) =>
    parseFloat(getComputedStyle(element).getPropertyValue('--mar-ui-compact-control-size'))
  );
  for (const button of await pager.getByRole('button').all()) {
    const box = (await button.boundingBox())!;
    expect(box.height).toBeCloseTo(compactSize, 0);
    expect(box.width).toBeGreaterThanOrEqual(compactSize);
  }
  await expect(pager.getByRole('button', { name: 'Go to previous page' })).toBeDisabled();
  await pager.getByRole('button', { name: 'Jump forward 3 pages' }).press('Space');
  await expect(requestLog).toHaveText('4');
  await expect(pager.getByRole('button', { name: 'Page 1', exact: true })).toHaveAttribute(
    'aria-current',
    'page'
  );
  await page.getByRole('button', { name: 'Accept page' }).click();
  await expect(pager.getByRole('button', { name: 'Page 4', exact: true })).toHaveAttribute(
    'aria-current',
    'page'
  );
  await page.getByRole('button', { name: 'Toggle disabled' }).click();
  await expect(pager.getByRole('button', { name: 'Go to next page' })).toBeDisabled();
  await page.getByRole('button', { name: 'Shrink total' }).click();
  await expect(requestLog).toHaveText('4,1');
  await expect(pager.getByRole('button', { name: 'Page 1', exact: true })).toHaveAttribute(
    'aria-current',
    'page'
  );
  await expect(pager.getByRole('button', { name: 'Go to next page' })).toBeDisabled();
});

test('Table refreshes the hint for the focused link and removes only its own description', async ({
  page
}) => {
  const note = page.getByRole('link', { name: /^Long unbroken value/ });
  await note.focus();
  const hint = page.getByRole('tooltip');
  await expect(hint).toHaveText(/^Long unbroken value/);
  const hintId = await hint.getAttribute('id');
  await expect(note).toHaveAttribute('aria-describedby', `note-context ${hintId}`);
  await page
    .getByRole('button', { name: 'Refresh note' })
    .evaluate((button: HTMLButtonElement) => button.click());
  const updated = page.getByRole('link', { name: /^Updated Long unbroken value/ });
  await expect(updated).toBeFocused();
  await expect(hint).toHaveText(/^Updated Long unbroken value/);
  await page.keyboard.press('Escape');
  await expect(updated).toBeFocused();
  await expect(updated).toHaveAttribute('aria-describedby', 'note-context');
  await expect(hint).toHaveCount(0);
});

test('Pagination keeps existing focus during loading but skips disabled controls on Tab', async ({
  page
}) => {
  const pager = page.getByRole('navigation', { name: 'Pagination' });
  const pageTwo = pager.getByRole('button', { name: 'Page 2', exact: true });
  await pageTwo.press('Enter');
  await expect(page.getByRole('status', { name: 'Requests' })).toHaveText('2');
  await page
    .getByRole('button', { name: 'Toggle disabled' })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(pageTwo).toBeFocused();
  await expect(pageTwo).toBeDisabled();
  await page.keyboard.press('Space');
  await expect(page.getByRole('status', { name: 'Requests' })).toHaveText('2');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Accept page' })).toBeFocused();
});

test('Click does not reopen a cell hint from pointer focus, and scrolling dismisses it', async ({
  page
}) => {
  const link = page.getByRole('link', { name: /^Long unbroken value/ });
  const hint = page.getByRole('tooltip');
  // The inline link extends past the clipped cell. Target its visible text in WebKit.
  const position = { x: 8, y: 8 };
  await link.hover({ position });
  await expect(hint).toBeVisible();
  await link.click({ position });
  await expect(link).toBeFocused();
  await page.mouse.move(5, 5);
  await expect(hint).toHaveCount(0);
  await link.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(link).toBeFocused();
  await expect(hint).toBeVisible();
  await page.evaluate(() => {
    document.body.style.minHeight = '1500px';
    window.scrollBy(0, 120);
  });
  await expect(hint).toHaveCount(0);
  await expect(link).toBeFocused();
  await expect(link).toHaveAttribute('aria-describedby', 'note-context');
});

for (const moveFocus of [false, true]) {
  test(`Pagination ${moveFocus ? 'does not steal focus after the user moves on' : 'focuses the confirmed page when the focused jump disappears'}`, async ({
    page
  }) => {
    const pager = page.getByRole('navigation', { name: 'Pagination' });
    const confirm = page.getByRole('button', { name: 'Accept page' });
    await page.getByRole('button', { name: 'Use six pages' }).click();
    const jump = pager.getByRole('button', { name: 'Jump forward 3 pages' });
    await jump.press('Enter');
    await expect(jump).toBeFocused();
    if (moveFocus) await confirm.focus();
    await confirm.evaluate((button: HTMLButtonElement) => button.click());
    const current = pager.getByRole('button', { name: 'Page 4', exact: true });
    await expect(jump).toHaveCount(0);
    await expect(moveFocus ? confirm : current).toBeFocused();
    await expect(current).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('status', { name: 'Requests' })).toHaveText('4');
  });
}

for (const [width, font, height] of [
  [1280, '12px', 52],
  [390, '11px', 64]
] as const) {
  test(`Table empty text uses compact typography at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    const table = page.getByRole('table', { name: 'Empty table' });
    const text = table.getByText('Nothing here', { exact: true });
    await expect(text).toHaveCSS('font-size', font);
    await expect(page.locator('.mar-ui-pagination__total')).toHaveCSS('font-size', font);
    const row = table
      .getByRole('row')
      .filter({ has: page.getByText('Nothing here', { exact: true }) });
    expect((await row.boundingBox())!.height).toBeCloseTo(height, 1);
    await table.screenshot({ path: testInfo.outputPath('compact-empty-table.png') });
  });
}
