import { expect, test, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

const path = 'test/e2e/support/browser-address-history.html';
async function respond(page: Page, text: string, ...urls: string[]): Promise<void> {
  await page.evaluate(
    ({ text, urls }) => {
      const items = urls.map((url, index) => ({ url, title: `Page ${index + 1}`, visitedAt: 1 }));
      document.dispatchEvent(
        new CustomEvent('fixture-history-response', { detail: { text, items } })
      );
    },
    { text, urls }
  );
}

async function expectWorkspaceHistory(page: Page, mode: 'bounded' | 'legacy'): Promise<void> {
  const fixture = await startCustomThemeFixture(path);
  try {
    await page.goto(`${fixture.url}browser-address-history.html?workspace=${mode}`);
    await page.getByRole('combobox', { name: 'Address' }).fill('site.test');
    await expect(page.locator('body')).toHaveAttribute(
      'data-history-query',
      JSON.stringify({
        text: 'site.test',
        startTime: 0,
        ...(mode === 'bounded' ? { suggestions: true } : {})
      })
    );
    await expect(page.getByRole('listbox').getByRole('option')).toHaveCount(6);
  } finally {
    await fixture.close();
  }
}

test('Browser tab close does not overlay the tab background on hover', async ({ page }) => {
  const fixture = await startCustomThemeFixture(path);
  try {
    await page.goto(`${fixture.url}browser-address-history.html?workspace=bounded`);
    const close = page.locator('.browser-web-tab-close');
    await close.hover();
    await expect(close).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  } finally {
    await fixture.close();
  }
});

test('Workspace address history uses the bounded Node query contract', ({ page }) =>
  expectWorkspaceHistory(page, 'bounded'));

test('Workspace address history uses the legacy Node query contract', ({ page }) =>
  expectWorkspaceHistory(page, 'legacy'));

test('External opening is inside the address field and uses the confirmed URL, not the draft', async ({
  context,
  page
}) => {
  const fixture = await startCustomThemeFixture(path);
  try {
    await page.setViewportSize({ width: 320, height: 700 });
    await context.route('https://site.test/**', (route) =>
      route.fulfill({ body: 'External page' })
    );
    await page.goto(`${fixture.url}browser-address-history.html?workspace=bounded`);
    const address = page.getByRole('combobox', { name: 'Address' });
    const field = page.locator('.mar-ui-input').filter({ has: address });
    const external = field.getByRole('link', { name: 'Open in your device’s browser' });
    await address.fill('site.test/draft');
    await address.press('Tab');
    await expect(external).toBeFocused();
    const fieldBounds = (await field.boundingBox())!;
    const linkBounds = (await external.boundingBox())!;
    const endInset = fieldBounds.x + fieldBounds.width - (linkBounds.x + linkBounds.width);
    expect(endInset).toBeGreaterThan(0);
    expect(endInset).toBeLessThanOrEqual(3);
    expect(linkBounds.width).toBeGreaterThanOrEqual(24);
    expect(linkBounds.height).toBeGreaterThanOrEqual(24);
    const popupPromise = page.waitForEvent('popup');
    await external.press('Enter');
    const popup = await popupPromise;
    await expect(popup).toHaveURL('https://site.test/');
    await popup.close();
    await expect(address).toHaveValue('site.test/draft');
  } finally {
    await fixture.close();
  }
});

test('Address history selects with keys or touch and keeps unselected Enter as direct navigation', async ({
  browser
}) => {
  const fixture = await startCustomThemeFixture(path);
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 390, height: 700 }
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}browser-address-history.html`);
    const address = page.getByRole('combobox', { name: 'Address' });
    const requested = page.getByTestId('requested');
    const navigation = page.getByTestId('navigation');
    const list = page.getByRole('listbox', { name: 'Browsing history' });
    await address.fill('site.test');
    await expect(requested).toHaveText('site.test');
    await respond(page, 'site.test', 'https://site.test/page', 'https://site.test/second');
    await expect(list.getByRole('option')).toHaveCount(2);
    await expect(address).toBeFocused();
    await expect(address).toHaveAttribute('aria-expanded', 'true');
    await page.emulateMedia({ forcedColors: 'active' });
    await address.press('ArrowUp');
    const second = list.getByRole('option', { name: /Page 2/u, selected: true });
    await expect(second).toBeVisible();
    await expect(second).toHaveCSS('outline-style', 'solid');
    await expect(list.getByRole('option').first()).toHaveCSS('outline-style', 'none');
    await expect(address).toBeFocused();
    await expect(navigation).toBeEmpty();
    await list.screenshot({ path: test.info().outputPath('history-candidate.png') });
    await page.emulateMedia({ forcedColors: 'none' });
    await expect(address).toHaveAttribute(
      'aria-activedescendant',
      (await second.getAttribute('id'))!
    );
    await expect(address).toHaveValue('site.test');
    await address.press('Enter');
    await expect(navigation).toHaveText('https://site.test/second');
    await expect(list).toBeHidden();

    await address.fill('site.test/page');
    await expect(requested).toHaveText('site.test,site.test/page');
    await respond(page, 'site.test/page', 'https://site.test/page');
    const first = list.getByRole('option');
    await expect(first).toBeVisible();
    const bounds = (await list.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
    await first.tap();
    await expect(navigation).toHaveText('https://site.test/page');

    await address.fill('site.test/direct');
    await expect(requested).toHaveText('site.test,site.test/page,site.test/direct');
    await respond(page, 'site.test/direct', 'https://site.test/direct-match');
    await expect(list).toBeVisible();
    await address.press('Enter');
    await expect(navigation).toHaveText('site.test/direct');
    await expect(list).toBeHidden();
  } finally {
    await context.close();
    await fixture.close();
  }
});

test('Address history drops stale replies on edit, Escape, blur and view change', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture(path);
  try {
    await page.goto(`${fixture.url}browser-address-history.html`);
    const address = page.getByRole('combobox', { name: 'Address' });
    const list = page.getByRole('listbox');
    const requested = page.getByTestId('requested');
    await address.fill('old');
    await expect(requested).toHaveText('old');
    await address.fill('new');
    await expect(requested).toHaveText('old,new');
    await respond(page, 'new', 'https://new.test/');
    await expect(list).toContainText('https://new.test/');
    await respond(page, 'old', 'https://old.test/');
    await expect(list).not.toContainText('https://old.test/');
    await address.press('Escape');
    await expect(list).toBeHidden();
    await expect(address).toBeFocused();
    await expect(address).toHaveValue('new');

    const invalidate = [
      () => address.press('Escape'),
      () => page.getByRole('button', { name: 'Outside' }).click(),
      () => page.evaluate(() => document.dispatchEvent(new Event('fixture-history-context')))
    ];
    for (const [index, action] of invalidate.entries()) {
      const text = `discard${index}`;
      await address.fill(text);
      await expect(requested).toContainText(text);
      await action();
      await respond(page, text, 'https://discard.test/');
      await expect(address).toHaveAttribute('aria-expanded', 'false');
    }
    await address.fill('failure.test');
    await expect(requested).toContainText('failure.test');
    await address.press('Enter');
    await expect(page.getByTestId('navigation')).toHaveText('failure.test');
  } finally {
    await fixture.close();
  }
});

test('Editing the address clears a highlighted suggestion even when the query text is unchanged', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture(path);
  try {
    await page.goto(`${fixture.url}browser-address-history.html`);
    const address = page.getByRole('combobox', { name: 'Address' });
    const requested = page.getByTestId('requested');
    await address.fill('site.test');
    await expect(requested).toHaveText('site.test');
    await respond(page, 'site.test', 'https://site.test/history');
    const suggestion = page.getByRole('option', { name: /site\.test\/history/u });
    await expect(suggestion).toBeVisible();
    await address.press('ArrowDown');
    await expect(suggestion).toHaveAttribute('aria-selected', 'true');
    await address.press('Space');
    await expect(address).toHaveValue('site.test ');
    await expect(suggestion).toHaveAttribute('aria-selected', 'false');
    await expect(requested).toHaveText('site.test');
    await address.press('Enter');
    await expect(page.getByTestId('navigation')).toHaveText('site.test');
  } finally {
    await fixture.close();
  }
});
