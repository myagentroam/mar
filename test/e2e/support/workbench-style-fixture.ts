import { test } from '@playwright/test';
import { startCustomThemeFixture } from './custom-theme-vite.js';

export let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/workbench-style.html',
    'test/e2e/support/conversation-entry.html',
    'test/e2e/support/visual-alignment.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});
test.beforeEach(async ({ page }) => {
  await page.route(/\/api\/conversation-projects(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } })
  );
});
