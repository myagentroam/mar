import { randomUUID } from 'node:crypto';
import { test as base, expect, type Page } from '@playwright/test';
import { playwrightAdminPassword } from '../../support/initial-admin-password.js';

// Scope account recovery to the fixture so even a failed journey releases the login.
export const test = base.extend<{
  owner: { password: string; origin: string; headers: () => Promise<Record<string, string>> };
}>({
  owner: async ({ page, baseURL }, use) => {
    const request = page.request;
    const origin = new URL(baseURL!).origin;

    const password = randomUUID() + 'aA1!';
    const initial = playwrightAdminPassword();
    const login = await request.post('/api/auth/login', {
      data: { username: 'admin', password: initial }
    });
    expect(login.ok()).toBe(true);
    const changed = await request.post('/api/auth/change-password', {
      headers: { origin, 'x-csrf-token': (await login.json()).csrfToken },
      data: { currentPassword: initial, password }
    });
    expect(changed.ok()).toBe(true);
    async function headers() {
      const csrf = await request.post('/api/auth/csrf', { headers: { origin } });
      return { origin, 'x-csrf-token': (await csrf.json()).csrfToken };
    }
    try {
      await use({ password, origin, headers });
    } finally {
      const restored = await request.post('/api/auth/change-password', {
        headers: await headers(),
        data: { currentPassword: password, password: initial }
      });
      expect(restored.ok()).toBe(true);
    }
  }
});

export async function installOfficialApp(
  page: Page,
  origin: string,
  file: string,
  name: 'Notes' | 'TodoList'
) {
  const label = name === 'Notes' ? '便签' : '待办清单';
  await page.goto(new URL('/console?view=management&management=mini-apps', origin).href);
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await expect(manager).toBeVisible();
  const dialog = page.getByRole('dialog');
  const launcher = page
    .locator('.activity-rail')
    .getByRole('button', { name: 'MAR 应用', exact: true });
  await manager.getByRole('button', { name: '导入 ZIP', exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(file);
  await dialog.getByRole('button', { name: '导入 ZIP', exact: true }).click();
  const notes = manager.getByRole('row').filter({ hasText: label });
  await notes.getByRole('button', { name: '发布', exact: true }).click();
  await dialog.getByRole('button', { name: '发布', exact: true }).click();
  await expect(notes.getByText('已发布', { exact: true })).toBeVisible();
  const appId = (await (await page.request.get('/api/experimental/apps')).json()).items.find(
    (item: { published?: { name: string } }) => item.published?.name === name
  ).appId;
  for (const [language, expected] of [
    ['zh-CN', label],
    ['zh,en;q=0.9', label],
    ['zh;q=0,en-US', name],
    ['en;q=0.2,zh-CN;q=1', label],
    ['fr,zh;q=0.8,en;q=0.5', label],
    ['en-US', name],
    ['fr-FR', name]
  ] as const) {
    const manifest = await page.request.get(`/apps/${appId}/manifest.webmanifest`, {
      headers: { 'accept-language': language }
    });
    expect(await manifest.json()).toMatchObject({
      name: expected,
      short_name: expected,
      theme_color: name === 'Notes' ? '#05469E' : '#1C202E'
    });
  }
  await page.evaluate(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.reload();
  await expect(manager.getByText(name, { exact: true })).toBeVisible();
  await page.evaluate(() => localStorage.setItem('mar.locale.v2', 'zh-CN'));
  await page.reload();
  await expect(notes).toBeVisible();
  await notes.getByRole('button', { name: '配置', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('此应用无需配置');
  await expect(dialog.getByRole('textbox')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '保存' })).toHaveCount(0);
  await dialog.getByText('关闭', { exact: true }).click();
  const openNotebook = async () => {
    await launcher.click();
    const tile = page.locator('.mini-app-grid').getByRole('link', { name: label, exact: true });
    await expect
      .poll(() =>
        tile
          .locator(name === 'Notes' ? 'img.template' : 'img:not(.template)')
          .evaluate((img: HTMLImageElement) => img.naturalWidth)
      )
      .toBeGreaterThan(0);
    const dir = process.env['MAR_NOTES_SHOTS'];
    if (dir && name === 'Notes')
      await page
        .locator('.mini-app-launcher')
        .screenshot({ path: dir + '/apps.png', animations: 'disabled' });
    await tile.click();
  };
  return { appId, notes, dialog, launcher, openNotebook };
}
