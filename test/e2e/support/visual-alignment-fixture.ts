import { test } from '@playwright/test';
import { startCustomThemeFixture } from './custom-theme-vite.js';

export let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/visual-alignment.html', {
    protocolSource: true
  });
});
test.afterAll(async () => {
  await fixture?.close();
});
