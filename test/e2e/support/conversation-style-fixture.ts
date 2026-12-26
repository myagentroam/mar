import { test, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './custom-theme-vite.js';

export let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/conversation-style.html',
    'test/e2e/support/visual-alignment.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});

export async function wheelToTop(page: Page) {
  const region = page.locator('.conversation-scroll');
  await region.hover();
  await page.mouse.wheel(0, -(await region.evaluate((e) => e.scrollHeight)));
}
