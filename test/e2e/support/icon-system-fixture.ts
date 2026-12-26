import { test } from '@playwright/test';
import { startCustomThemeFixture } from './custom-theme-vite.js';

export let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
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
