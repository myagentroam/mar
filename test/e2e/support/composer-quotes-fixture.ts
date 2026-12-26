import { expect, test, type Locator, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './custom-theme-vite.js';
test.use({ locale: 'en-US' });

export let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/composer-quotes.html');
});
test.afterAll(async () => {
  await fixture?.close();
});
test.beforeEach(async ({ page }) => {
  page.on('pageerror', (error) => {
    throw error;
  });
  await page.goto(`${fixture.url}composer-quotes.html`);
  await expect(page.locator('textarea.composer-input')).toHaveValue('Keep my opinion unchanged.');
});

export async function selectReply(page: Page) {
  await page
    .locator('[data-quote-message-id] p')
    .first()
    .evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
}

export async function rightClickSelection(page: Page) {
  const point = await page.evaluate(() => {
    const rect = window.getSelection()!.getRangeAt(0).getClientRects()[0]!;
    return { x: rect.left + 5, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: 'right' });
}

export async function rightClickFileBody(editor: Locator) {
  await editor
    .locator('.cm-line')
    .first()
    .click({ button: 'right', position: { x: 8, y: 8 } });
}

export async function result(page: Page, name: 'references' | 'payload' | 'copied') {
  return page.evaluate(
    (name) =>
      (window as unknown as { quoteFixture: Record<string, () => unknown> }).quoteFixture[name]!(),
    name
  );
}

export async function action(page: Page, name: 'changeTarget' | 'lock') {
  await page.evaluate(
    (name) =>
      (window as unknown as { quoteFixture: Record<string, () => void> }).quoteFixture[name]!(),
    name
  );
}
