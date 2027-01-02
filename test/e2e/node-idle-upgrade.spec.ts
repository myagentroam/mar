import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/management-page.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

// Deployment switch lives in Admin → System Configuration and is persisted one row at a time.
test('admin toggles the deployment-wide idle auto-upgrade switch', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}management-page.html?area=idle-upgrade`);
  const calls = () => page.evaluate(() => window.managementPageFixture.calls());
  await expect.poll(calls).toContain('/api/system-settings');
  await page.evaluate(() => window.managementPageFixture.settlePath('/api/system-settings', true));

  const row = page
    .locator('.mar-management-page .mar-ui-table tbody tr')
    .filter({ has: page.getByRole('cell', { name: 'Idle auto-upgrade', exact: true }) });
  await expect(
    page.getByRole('row').filter({ hasText: 'Node upgrade npm registry' })
  ).toContainText('https://registry.npmjs.org/');
  await expect(row).toContainText('When enabled, nodes restart and upgrade when idle.');
  await row.getByRole('button', { name: 'Edit' }).click();
  await expect(row.getByRole('switch')).not.toBeChecked();
  await row.getByRole('switch').click();
  await row.getByRole('button', { name: 'Save' }).click();
  await expect.poll(calls).toContain('/api/system-settings/node-idle-upgrade');
  await page.evaluate(() =>
    window.managementPageFixture.settlePath('/api/system-settings/node-idle-upgrade', true)
  );
  await expect(row.getByRole('switch')).toBeChecked();
});

test('shows the short Chinese idle auto-upgrade description', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}management-page.html?area=idle-upgrade&locale=zh-CN`);
  await expect
    .poll(() => page.evaluate(() => window.managementPageFixture.calls()))
    .toContain('/api/system-settings');
  await page.evaluate(() => window.managementPageFixture.settlePath('/api/system-settings', true));
  const row = page
    .getByRole('row')
    .filter({ has: page.getByRole('cell', { name: '空闲自动升级', exact: true }) });
  await expect(
    row.getByRole('cell', { name: '开启后，节点会在空闲时重启并升级。', exact: true })
  ).toBeVisible();
});

// Node management exposes the preference control and the read-only history.
test('admin manages the Node preference and reads its upgrade history', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}management-page.html?area=idle-node`);
  const calls = () => page.evaluate(() => window.managementPageFixture.calls());
  const dialog = page.getByRole('dialog', { name: 'Node Details' });
  await expect(dialog.getByRole('tab', { name: 'Overview' })).toBeVisible();
  await expect(dialog.getByRole('tab', { name: 'Upgrade History' })).toBeVisible();
  await expect(dialog).not.toContainText('Deployment switch');
  await expect(dialog).not.toContainText('Not effective:');

  const preference = dialog.getByRole('switch', { name: 'Idle auto-upgrade' });
  await expect(preference).toBeChecked();
  await preference.click();
  await expect.poll(calls).toContain('/api/nodes/node-0/idle-upgrade');
  await page.evaluate(() =>
    window.managementPageFixture.settlePath('/api/nodes/node-0/idle-upgrade', true)
  );
  await expect(preference).not.toBeChecked();

  const path = '/api/nodes/node-0/upgrade-history?offset=0&limit=20';
  expect(await calls()).not.toContain(path);
  await dialog.getByRole('tab', { name: 'Upgrade History' }).click();
  const pane = dialog.getByRole('tabpanel', { name: 'Upgrade History' });
  await expect.poll(calls).toContain(path);
  await page.evaluate((path) => window.managementPageFixture.settlePath(path, false), path);
  await expect(pane.getByRole('alert')).toContainText('List request failed');
  await pane.getByRole('button', { name: 'Retry' }).click();
  await expect.poll(async () => (await calls()).filter((call) => call === path)).toHaveLength(2);
  await page.evaluate((path) => {
    const fixture = window.managementPageFixture;
    return fixture.settle(fixture.calls().lastIndexOf(path), true);
  }, path);
  await expect(pane.getByRole('alert')).toHaveCount(0);
  await expect(dialog.getByText(/^Deployment switch:/u)).not.toBeVisible();
  const historyTable = dialog.locator('.node-upgrade-history-table');
  await expect(historyTable).toContainText('0.10.0');
  await expect(historyTable).toContainText('0.10.1');
  await expect(historyTable).toContainText('Automatic');
  await expect(historyTable).toContainText('NODE_UPGRADE_HANDOFF_UNAVAILABLE');
  await expect(historyTable).toContainText('handoff channel unavailable');

  await page.setViewportSize({ width: 390, height: 844 });
  const viewport = pane.getByRole('region', { name: 'Upgrade History' });
  await expect(viewport).toBeVisible();
  expect(await viewport.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

// The real Node management panel must forward the ADMIN context to the shared details dialog.
test('node management forwards the admin idle-upgrade context into the details dialog', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}management-page.html?area=idle-management`);
  const calls = () => page.evaluate(() => window.managementPageFixture.calls());
  await expect.poll(calls).toEqual([expect.stringMatching(/^\/api\/resources\?/u)]);
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  const panel = page.locator('.resource-management-panel');
  await panel.getByRole('button', { name: 'Node 0', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Node Details' });
  await expect(dialog.getByRole('tab', { name: 'Upgrade History' })).toBeVisible();
  await expect(dialog).not.toContainText('Deployment switch');
  await expect(dialog).not.toContainText('Not effective:');
  const preference = dialog.getByRole('switch', { name: 'Idle auto-upgrade' });
  await expect(preference).toBeChecked();
  await preference.click();
  const preferencePath = '/api/nodes/node-0/idle-upgrade';
  await expect.poll(calls).toContain(preferencePath);
  await page.evaluate(
    (path) => window.managementPageFixture.settlePath(path, true),
    preferencePath
  );
  // A successful write updates the open dialog even without another list response.
  await expect(preference).not.toBeChecked();
  expect((await calls()).filter((path) => path.startsWith('/api/resources?'))).toHaveLength(1);
});

test('admin validates, saves and restores the upgrade npm registry independently', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  await page.goto(`${fixture.url}management-page.html?area=idle-upgrade&locale=zh-CN`);
  const settle = async (path: string) => {
    await expect
      .poll(() => page.evaluate(() => window.managementPageFixture.calls()))
      .toContain(path);
    await page.evaluate((p) => window.managementPageFixture.settlePath(p, true), path);
  };
  await settle('/api/system-settings');
  const row = page.getByRole('row').filter({ hasText: '节点升级 npm 源' });
  const official = 'https://registry.npmjs.org/';
  await expect(row).toContainText(official);
  await page.screenshot({ path: testInfo.outputPath('registry.png') });
  const edit = row.getByRole('button', { name: '编辑' });
  const save = row.getByRole('button', { name: '保存' });
  const field = row.getByRole('textbox', { name: '节点升级 npm 源' });
  await edit.click();
  await field.fill('http://mirror.example/');
  await save.click();
  await expect(row).toContainText('HTTPS');
  await field.fill('https://mirror.example/npm/');
  await expect(row).not.toContainText('HTTPS');
  await page.screenshot({ path: testInfo.outputPath('registry-edit.png') });
  await save.click();
  const path = '/api/system-settings/node-upgrade-registry';
  await settle(path);
  await expect(row).toContainText('https://mirror.example/npm/');
  await edit.click();
  await row.getByRole('button', { name: '恢复默认' }).click();
  await expect(field).toHaveValue(official);
  await save.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.managementPageFixture
            .calls()
            .filter((p) => p === '/api/system-settings/node-upgrade-registry').length
      )
    )
    .toBe(2);
  await page.evaluate(() => window.managementPageFixture.settle(2, true));
  await expect(row).toContainText(official);
  await page.setViewportSize({ width: 390, height: 844 });
  await edit.click();
  await expect(field).toBeVisible();
  await field.fill('https://mirror.example/');
  await row.getByRole('button', { name: '取消' }).click();
  await expect(row).toContainText(official);
});
