import { expect, test } from '@playwright/test';
import { json, mockConsoleApi } from './support/web-console-api.js';
import { selectMobileMode } from './support/mobile-mode.js';

test('account security shows the returned identity after logout and an autofilled login', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const accounts = [
    { submitted: 'Account-1', userId: 1, username: 'account-1' },
    { submitted: 'ACCOUNT-2', userId: 2, username: 'Account-2' }
  ];
  let current: (typeof accounts)[number] | undefined;
  const identity = () => ({
    authenticated: current !== undefined,
    userId: current?.userId,
    username: current?.username,
    isAdmin: current !== undefined,
    mustChangePassword: false
  });
  await page.route('**/api/auth/me', (route) => json(route, identity()));
  await page.route('**/api/auth/login', (route) => {
    const { username } = route.request().postDataJSON() as { username: string };
    current = accounts.find((account) => account.submitted === username);
    if (!current) return json(route, { error: { code: 'INVALID_CREDENTIALS' } }, 401);
    return json(route, { ...identity(), csrfToken: `csrf-${current.userId}` });
  });
  await page.route('**/api/auth/csrf', (route) =>
    json(route, { csrfToken: `csrf-${current?.userId}` })
  );
  await page.route('**/api/auth/logout', (route) => {
    current = undefined;
    return route.fulfill({ status: 204 });
  });

  await page.goto('/console');
  const username = page.locator('.auth-form input[autocomplete="username"]');
  await username.fill('Account-1');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const security = page.getByRole('button', { name: '账户安全', exact: true });
  const summary = page.locator('.account-summary');
  await security.click();
  await expect(summary).toContainText('当前账号：account-1。');

  await page.getByRole('button', { name: '退出登录' }).click();
  await page
    .getByRole('dialog', { name: '退出登录' })
    .getByRole('button', { name: '退出登录', exact: true })
    .click();
  await expect(page.getByRole('button', { name: '进入控制台' })).toBeVisible();

  // Password managers can replace the native value without dispatching input events.
  await username.fill('Account-1');
  await username.evaluate((input: HTMLInputElement) => {
    input.value = 'ACCOUNT-2';
  });
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await security.click();
  await expect(summary).toContainText('当前账号：Account-2。');
  await expect(summary).not.toContainText('account-1');
});

test('account security wraps a long username at a narrow viewport', async ({ page }) => {
  const username = 'a'.repeat(80);
  await page.setViewportSize({ width: 390, height: 844 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      username,
      isAdmin: true,
      mustChangePassword: false
    })
  );

  await page.goto('/console');
  await selectMobileMode(page, '设置');
  await page.getByRole('button', { name: '账户安全', exact: true }).click();
  const summary = page.locator('.account-summary');
  await expect(summary).toContainText(`当前账号：${username}。`);
  const fits = (element: HTMLElement) => element.scrollWidth <= element.clientWidth;
  expect(await summary.evaluate(fits)).toBe(true);
  expect(await page.locator('.settings-content').evaluate(fits)).toBe(true);
});
