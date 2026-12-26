import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test } from '@playwright/test';
import { json, mockConsoleApi } from './support/web-console-api.js';
import { selectAppearanceOption } from './support/web-auth-settings-fixture.js';

// Authentication and account/settings scenarios.

test('Only real foreground Console input renews sign-in, and explicit expiry returns to login', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, mustChangePassword: false, isAdmin: true })
  );
  await page.addInitScript(() => {
    let activityRequests = 0;
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url, location.href).pathname === '/api/auth/activity') activityRequests += 1;
      return fetch(input, init);
    };
    Object.defineProperty(window, '__loginActivityRequests', { get: () => activityRequests });
  });

  const reports: string[] = [];
  let expired = false;
  await page.route('**/api/auth/activity', (route) => {
    reports.push(route.request().headers()['x-csrf-token'] ?? '');
    return expired
      ? json(route, { error: { code: 'UNAUTHENTICATED', message: 'Expired' } }, 401)
      : route.fulfill({ status: 204 });
  });
  await page.goto('/console?view=settings&settings=account');
  await expect(page.getByRole('heading', { name: '账户安全' })).toBeVisible();
  expect(
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
      document.body.click();
      return Reflect.get(window, '__loginActivityRequests');
    })
  ).toBe(0);
  const activity = page.waitForResponse('**/api/auth/activity');
  await page.keyboard.press('Shift');
  expect((await activity).status()).toBe(204);
  await page.keyboard.press('Shift');
  expect(reports).toEqual(['csrf-1']);

  await page.reload();
  await expect(page.getByRole('heading', { name: '账户安全' })).toBeVisible();
  expect(reports).toHaveLength(1);
  expired = true;
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: false, mustChangePassword: false })
  );
  await page.keyboard.press('Shift');
  await expect(page.locator('.auth-form input[autocomplete="username"]')).toBeVisible();
  expect(reports).toHaveLength(2);
});
test('Authentication recovery preserves CSRF after network failure and resumes the page on reload', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.addInitScript(() => sessionStorage.setItem('mar.user.csrf-token', 'saved-csrf'));
  let authenticationChecks = 0;
  await page.route('**/api/auth/me', (route) => {
    authenticationChecks += 1;
    if (authenticationChecks === 1) return route.abort('connectionfailed');
    return json(route, {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true
    });
  });
  const businessRequests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/') && !path.startsWith('/api/auth/')) businessRequests.push(path);
  });
  await page.goto('/console?view=settings&settings=account');
  await expect(page.locator('.mar-message')).toContainText('无法确认登录状态，请重试');
  await expect(page.locator('.mar-message')).toContainText('NETWORK_UNAVAILABLE');
  await expect(page.getByRole('textbox', { name: '账户', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('workbench-brand')).toHaveCount(0);
  expect(businessRequests).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem('mar.user.csrf-token'))).toBe(
    'saved-csrf'
  );
  await page.reload();
  await expect(page.getByRole('heading', { name: '账户安全' })).toBeVisible();
  expect(authenticationChecks).toBe(2);
  expect(new URL(page.url()).searchParams.get('settings')).toBe('account');
});
test('CSRF renewal failure hides protected content and recovers after reload', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true
    })
  );
  let renewals = 0;
  await page.route('**/api/auth/csrf', (route) => {
    renewals += 1;
    if (renewals === 1) return route.abort('connectionfailed');
    return json(route, { csrfToken: 'recovered-csrf' });
  });
  let nodeReads = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/nodes') nodeReads += 1;
  });
  await page.goto('/console?view=settings&settings=account');
  await expect(page.locator('.mar-message')).toContainText('无法确认登录状态，请刷新重试');
  await expect(page.getByRole('textbox', { name: '账户', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('workbench-brand')).toHaveCount(0);
  expect(nodeReads).toBe(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: '账户安全' })).toBeVisible();
  expect(renewals).toBe(2);
  expect(await page.evaluate(() => sessionStorage.getItem('mar.user.csrf-token'))).toBe(
    'recovered-csrf'
  );
});
test('Explicit unauthenticated recovery clears CSRF and shows login', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.addInitScript(() => sessionStorage.setItem('mar.user.csrf-token', 'expired-csrf'));
  await page.route('**/api/auth/me', (route) =>
    json(route, { error: { code: 'UNAUTHENTICATED', message: 'Sign-in required' } }, 401)
  );
  await page.goto('/console');
  await expect(page.getByRole('textbox', { name: '账户', exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('mar.user.csrf-token'))).toBeNull();
  await expect(page.locator('.mar-message')).toHaveCount(0);
});
test('Enterprise account identity keeps OAuth unlinking without passing roles to shared settings', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 2,
      mustChangePassword: false,
      username: 'member',
      isAdmin: false,
      edition: 'ENTERPRISE',
      licenseState: 'ENTERPRISE_VALID',
      role: 'MEMBER',
      organizationId: 7,
      managementWritable: true
    })
  );
  let bound = true;
  let deletes = 0;
  await page.route('**/api/oauth-bindings', (route) =>
    json(route, {
      bindings: [
        {
          providerKey: 'company',
          name: 'Company SSO',
          bound,
          externalUserId: bound ? 'external-user' : null
        }
      ]
    })
  );
  await page.route('**/api/oauth-bindings/company', (route) => {
    expect(route.request().method()).toBe('DELETE');
    deletes += 1;
    bound = false;
    return json(route, {});
  });
  await page.goto('/console?view=settings&settings=account');
  await expect(page.getByRole('heading', { name: '账户安全' })).toBeVisible();
  await expect(page.locator('.settings-content')).not.toHaveAttribute('role');
  await expect(page.locator('.settings-content')).not.toHaveAttribute('edition');
  const bindings = page.locator('.oauth-bindings');
  await expect(bindings.getByText('Company SSO')).toBeVisible();
  await expect(page.locator('.account-actions')).toHaveCSS('border-top-width', '0px');
  await bindings.getByRole('button', { name: '解绑', exact: true }).click();
  await page
    .getByRole('dialog', { name: '解除 OAuth 绑定' })
    .getByRole('button', { name: '取消', exact: true })
    .click();
  expect(deletes).toBe(0);
  await bindings.getByRole('button', { name: '解绑', exact: true }).click();
  const unlink = page.getByRole('dialog', { name: '解除 OAuth 绑定' });
  await expect(unlink.getByRole('button', { name: '取消' })).toBeFocused();
  // Simulate navigation initiated outside the modal, not a pointer click through it.
  await page
    .locator('button')
    .filter({ hasText: /^外观$/u })
    .dispatchEvent('click');
  await expect(page.getByRole('heading', { name: '外观' })).toBeVisible();
  await expect(unlink).toHaveCount(0);
  expect(deletes).toBe(0);
  await page.getByRole('button', { name: '账户安全', exact: true }).click();
  await bindings.getByRole('button', { name: '解绑', exact: true }).click();
  await page
    .getByRole('dialog', { name: '解除 OAuth 绑定' })
    .getByRole('button', { name: '解绑', exact: true })
    .click();
  await expect(bindings.getByRole('button', { name: '绑定', exact: true })).toBeVisible();
  expect(deletes).toBe(1);
});
test('Hidden management URLs fall back safely without requesting enterprise page APIs', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 2,
      mustChangePassword: false,
      username: 'member',
      isAdmin: false,
      edition: 'ENTERPRISE',
      licenseState: 'ENTERPRISE_VALID',
      role: 'MEMBER',
      organizationId: 7,
      managementWritable: true
    })
  );
  const forbiddenRequests: string[] = [];
  for (const endpoint of [
    'organizations',
    'enterprise/users',
    'oauth-providers',
    'license',
    'admin/system-status'
  ]) {
    await page.route(`**/api/${endpoint}**`, (route) => {
      forbiddenRequests.push(route.request().url());
      return json(route, {});
    });
  }
  for (const section of ['users', 'oauth']) {
    await page.goto(`/console?view=management&management=${section}`);
    await expect(page.locator('.system-information')).toBeVisible();
    const menu = page.getByRole('navigation', { name: '管理菜单' });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('button', { name: '用户', exact: true })).toHaveCount(0);
    await expect(page.locator('.license-management')).toHaveCount(0);
  }
  expect(forbiddenRequests).toEqual([]);
});
test('Linux Quick Start shows Community status without requesting or displaying activation', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true,
      edition: 'COMMUNITY',
      licenseState: 'COMMUNITY',
      role: 'ADMIN',
      organizationId: 1,
      managementWritable: true
    })
  );
  await page.route('**/api/license', (route) =>
    json(route, {
      edition: 'COMMUNITY',
      state: 'COMMUNITY',
      reason: null,
      licenseId: null,
      enterpriseName: null,
      expiresAt: null,
      managementWritable: true,
      activationAvailable: true,
      activationVisible: false
    })
  );
  const activationRequests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/license/')) activationRequests.push(path);
  });
  await page.goto('/console?view=management&management=system');
  await page.getByRole('tab', { name: '版本与授权' }).click();
  await expect(page.locator('.license-version')).toContainText('社区版');
  await expect(page.locator('.license-request')).toHaveCount(0);
  await expect(page.locator('.license-import')).toHaveCount(0);
  expect(activationRequests).toEqual([]);
});
test('Importing a License refreshes product capabilities and enterprise menus', async ({
  page
}) => {
  const enterpriseName = `Composition Enterprise ${'NorthwindEngineering'.repeat(4)}`;
  const licenseId = 'composition-license-'.repeat(4);
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let imported = false;
  let capabilityReads = 0;
  const status = () => ({
    edition: imported ? 'ENTERPRISE' : 'COMMUNITY',
    state: imported ? 'ENTERPRISE_VALID' : 'COMMUNITY',
    reason: null,
    licenseId: imported ? licenseId : null,
    enterpriseName: imported ? enterpriseName : null,
    expiresAt: null,
    managementWritable: true
  });
  await page.route('**/api/auth/me', (route) => {
    capabilityReads += 1;
    return json(route, {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true,
      edition: status().edition,
      licenseState: status().state,
      role: imported ? 'ADMIN' : null,
      organizationId: imported ? 1 : null,
      managementWritable: true
    });
  });
  await page.route('**/api/license', (route) => json(route, status()));
  await page.route('**/api/license/request-code', (route) =>
    json(route, { requestCode: 'MAR1.composition.checksum' })
  );
  await page.route('**/api/license/import', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ document: 'composition-license-fixture' });
    imported = true;
    return json(route, status());
  });
  await page.goto('/console?view=management&management=system');
  const menu = page.getByRole('navigation', { name: '管理菜单' });
  await page.getByRole('tab', { name: '版本与授权' }).click();
  await expect(page.locator('.license-management')).toBeVisible();
  await expect(menu.getByRole('button', { name: '用户', exact: true })).toHaveCount(0);
  const beforeImportReads = capabilityReads;
  await page.locator('#license-document').fill('composition-license-fixture');
  await page.getByRole('button', { name: '导入 License', exact: true }).click();
  await expect(menu.getByRole('button', { name: '用户', exact: true })).toBeVisible();
  await expect(page.locator('.license-management')).toContainText(enterpriseName);
  expect(capabilityReads).toBeGreaterThan(beforeImportReads);
  await page.setViewportSize({ width: 320, height: 640 });
  const ledger = page.locator('.license-ledger');
  for (const value of [enterpriseName, licenseId]) {
    const field = ledger.getByText(value, { exact: true });
    await expect(field).toBeVisible();
    expect(await field.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  }
  expect(await ledger.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
});
test('System Information keeps License import reachable in a short mobile viewport', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true,
      edition: 'COMMUNITY',
      licenseState: 'COMMUNITY',
      managementWritable: true
    })
  );
  await page.route('**/api/license', (route) =>
    json(route, {
      edition: 'COMMUNITY',
      state: 'COMMUNITY',
      reason: null,
      licenseId: null,
      enterpriseName: null,
      expiresAt: null,
      managementWritable: true
    })
  );
  await page.route('**/api/license/request-code', (route) =>
    json(route, { requestCode: 'MAR1.mobile-layout.checksum' })
  );

  await page.goto('/console?view=management&management=system');
  await expect(page.getByRole('heading', { name: '运行状态' })).toBeInViewport();
  await page.getByRole('tab', { name: '版本与授权' }).click();

  const importLicense = page.getByRole('button', { name: '导入 License', exact: true });
  await importLicense.scrollIntoViewIfNeeded();
  await expect(importLicense).toBeInViewport({ ratio: 1 });
});
test('Login shows multiple OAuth 2.0 SSO entries by provider identity', async ({ page }) => {
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: false, mustChangePassword: false })
  );
  await page.route('**/api/oauth/providers', (route) =>
    json(route, {
      providers: [
        { providerKey: 'feishu', name: '飞书企业' },
        { providerKey: 'corp-sso', name: '公司统一认证' }
      ]
    })
  );
  await page.goto('/console');
  await expect(page.locator('.auth-form input[autocomplete="username"]')).toHaveValue('');
  const loginPanel = page.locator('.gate-panel');
  await expect(loginPanel).toHaveCSS('border-width', '0px');
  await expect(loginPanel).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(loginPanel).toHaveCSS('box-shadow', 'none');
  await expect(loginPanel.locator('.mar-ui-input').first()).toHaveCSS('min-height', '42px');
  await expect(page.getByRole('button', { name: '进入控制台' })).toHaveCSS('min-height', '42px');
  const gateLayout = await loginPanel.evaluate((panel) => {
    const rect = panel.getBoundingClientRect();
    return {
      centerX: rect.left + rect.width / 2,
      centerY: rect.top + rect.height / 2,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      documentHeight: document.documentElement.scrollHeight
    };
  });
  expect(Math.abs(gateLayout.centerX - gateLayout.viewportWidth / 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(gateLayout.centerY - gateLayout.viewportHeight / 2)).toBeLessThanOrEqual(1);
  expect(gateLayout.documentHeight).toBeLessThanOrEqual(gateLayout.viewportHeight);
  await expect(page.getByRole('link', { name: '使用 飞书企业 登录' })).toHaveAttribute(
    'href',
    '/api/oauth/feishu/login?locale=zh-CN'
  );
  await expect(page.getByRole('link', { name: '使用 公司统一认证 登录' })).toHaveAttribute(
    'href',
    '/api/oauth/corp-sso/login?locale=zh-CN'
  );
});
test('OAuth callback errors show Chinese messages in account security and login', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (r) =>
    json(r, { authenticated: true, userId: 1, isAdmin: true, mustChangePassword: false })
  );
  await page.goto(
    '/console?view=settings&settings=account&oauthError=OAUTH_IDENTITY_ALREADY_BOUND'
  );
  await expect(page.getByRole('heading', { name: '账户安全' })).toBeVisible();
  await expect(page.locator('.settings-content')).not.toHaveAttribute('edition');
  await expect(page.locator('.settings-content')).not.toHaveAttribute('role');
  await expect(page.locator('.settings-content')).not.toHaveAttribute('management-writable');
  await expect(page.getByRole('alert')).toContainText('此 OAuth 身份已绑定到其他账号');
  await page
    .getByRole('navigation', { name: '设置菜单' })
    .getByRole('button', { name: '快捷键' })
    .click();
  await expect(page).not.toHaveURL(/settings=account/);
  await page.reload();
  await expect(page.getByRole('heading', { name: '外观', exact: true })).toBeVisible();

  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: false, mustChangePassword: false })
  );
  await page.route('**/api/oauth/providers', (route) => json(route, { providers: [] }));
  await page.goto('/console?oauthError=OAUTH_CALLBACK_INVALID');
  await expect(page.getByRole('heading', { name: '继续你的 Agent 工作。' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('OAuth 授权未完成');
});
test('Required password change shows minimum length and rejects short passwords', async ({
  page
}) => {
  let changeRequests = 0;
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, mustChangePassword: true, csrfToken: 'csrf-1' })
  );
  await page.route('**/api/auth/change-password', (route) => {
    changeRequests += 1;
    json(route, { authenticated: true, userId: 1, mustChangePassword: false, csrfToken: 'csrf-2' });
  });
  await page.route('**/api/auth/csrf', (route) => json(route, { csrfToken: 'csrf-1' }));

  await page.goto('/console');
  await expect(page.getByText('新密码至少需要 8 个字符。')).toBeVisible();
  await expect(page.locator('.gate-panel')).toHaveCSS('border-width', '0px');
  await expect(page.locator('.auth-form .mar-ui-input').first()).toHaveCSS('height', '42px');
  const input = page.getByRole('textbox', { name: '新密码', exact: true });
  await input.fill('short');
  await expect(page.getByRole('button', { name: '保存并继续' })).toBeDisabled();
  expect(changeRequests).toBe(0);
});
test('UNAUTHENTICATED from Admin APIs clears authentication and returns to login', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
    json(route, { error: { code: 'UNAUTHENTICATED' } }, 401)
  );
  await page.addInitScript(() => sessionStorage.setItem('mar.user.csrf-token', 'csrf-1'));

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();

  await expect(page.getByRole('heading', { name: '继续你的 Agent 工作。' })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('mar.user.csrf-token')))
    .toBeNull();
});
test('Legacy CSRF storage keys cannot restore Admin authentication', async ({ page }) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.getByRole('button', { name: '工作', exact: true })).toBeVisible();
  await page.evaluate(() => {
    sessionStorage.removeItem('mar.user.csrf-token');
    sessionStorage.setItem('mar.owner.csrf-token', 'legacy-csrf');
  });
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('mar.user.csrf-token')))
    .not.toBeNull();
});
test('Account security shows at most five redacted login sessions', async ({ page }) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  let sessionReads = 0;
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/auth/sessions', (route) => {
    sessionReads += 1;
    return json(route, {
      sessions: [
        {
          current: true,
          id: 'session-1',
          createdAt: 1_785_000_000_000,
          expiresAt: 1_785_604_800_000,
          ipAddress: '192.0.2.8',
          userAgent: 'MyAgentRoam Test Browser'
        }
      ]
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '账户安全', exact: true }).click();

  await expect(page.getByRole('heading', { name: '账户安全' })).toBeVisible();
  await expect(page.locator('.settings-panel').first()).toHaveCSS('border-top-width', '0px');
  const settings = page.locator('.settings-content');
  expect((await settings.locator('.settings-panel').boundingBox())!.width).toBeCloseTo(
    await settings.evaluate((el) => el.clientWidth),
    0
  );
  await expect(page.locator('.account-summary')).toHaveCSS(
    'font-size',
    await settings.evaluate((el) =>
      getComputedStyle(el).getPropertyValue('--mar-font-size-body').trim()
    )
  );
  await expect(page.getByRole('heading', { name: '登录会话（1/5）' })).toBeVisible();
  await expect(page.getByText('当前设备')).toBeVisible();
  const userAgent = page.getByText('MyAgentRoam Test Browser');
  await expect(userAgent).toBeVisible();
  await expect(userAgent).not.toHaveAttribute('title');
  await userAgent.hover();
  await expect(page.getByRole('tooltip')).toHaveText('MyAgentRoam Test Browser');
  await expect(page.getByText(/192\.0\.2\.8/)).toBeVisible();
  await expect(page.locator('.admin-sessions li')).toHaveCSS('display', 'grid');
  await expect(page.getByRole('button', { name: '注销' })).toHaveClass(/mar-ui-button--danger/);
  await page.getByRole('button', { name: '注销' }).click();
  const confirmation = page.locator('.mar-message-box');
  await expect(confirmation.getByRole('button', { name: '取消' })).toBeFocused();
  await expect(confirmation).toContainText('192.0.2.8');
  await expect(confirmation).toContainText('当前设备');
  await expect(confirmation.getByRole('button', { name: '注销' })).toHaveClass(
    /mar-ui-button--danger/
  );
  await page.keyboard.press('Enter');
  await expect(confirmation).toHaveCount(0);
  await expect(page.getByText('当前设备')).toBeVisible();

  const updatePassword = page.getByRole('button', { name: '修改密码' });
  await expect(updatePassword).toBeEnabled();
  const logout = page.getByRole('button', { name: '退出登录' });
  await expect(updatePassword).toHaveCSS('min-block-size', '30px');
  await expect(logout).toHaveCSS('min-block-size', '30px');
  await logout.click();
  await expect(confirmation.locator('.mar-message-box__message [data-mar-icon]')).toHaveCount(0);
  await expect(confirmation.getByRole('button', { name: '退出登录', exact: true })).toHaveClass(
    /mar-ui-button--danger/
  );
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  await expect(page.locator('.admin-sessions')).toHaveCSS('border-bottom-width', '0px');
  await expect(page.locator('.account-actions')).toHaveCSS('border-top-width', '1px');
  await updatePassword.click();
  await expect(page.getByRole('dialog', { name: '修改密码' })).toBeVisible();
  await page.getByRole('textbox', { name: '当前密码' }).fill('fixture-current-password');
  await page.getByRole('textbox', { name: '新密码', exact: true }).fill('short');
  await page.getByRole('textbox', { name: '再次输入新密码' }).fill('short');
  await page.getByRole('button', { name: '确认修改' }).click();
  await expect(page.getByRole('alert')).toHaveText('新密码至少需要 8 个字符。');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '修改密码' })).toHaveCount(0);
  await page.getByRole('button', { name: '刷新登录会话', exact: true }).click();
  await expect.poll(() => sessionReads).toBeGreaterThanOrEqual(2);
});
test('Personal password dialog closes only after success and reopens without sensitive fields or errors', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let requests = 0;
  let finish!: () => Promise<void>;
  await page.route('**/api/auth/change-password', async (route) => {
    requests += 1;
    expect(route.request().headers()['x-csrf-token']).toBe('csrf-1');
    expect(route.request().postDataJSON()).toEqual({
      currentPassword: 'old-password',
      password: 'updated-password'
    });
    if (requests === 1)
      return json(
        route,
        { error: { code: 'INVALID_PASSWORD', message: 'Fixture password rejected' } },
        400
      );
    await new Promise<void>((resolve) => {
      finish = async () => {
        await json(route, {
          authenticated: true,
          userId: 1,
          mustChangePassword: false,
          csrfToken: 'updated-csrf'
        });
        resolve();
      };
    });
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '账户安全', exact: true }).click();
  const open = page.getByRole('button', { name: '修改密码', exact: true });
  const dialog = page.getByRole('dialog', { name: '修改密码', exact: true });
  const current = dialog.getByRole('textbox', { name: '当前密码', exact: true });
  const next = dialog.getByRole('textbox', { name: '新密码', exact: true });
  const confirmation = dialog.getByRole('textbox', { name: '再次输入新密码', exact: true });
  const submit = dialog.getByRole('button', { name: '确认修改' });
  await open.click();
  await submit.click();
  await expect(dialog.getByRole('alert')).toContainText('8');
  expect(requests).toBe(0);
  await current.fill('old-password');
  await next.fill('short');
  await confirmation.fill('short');
  await submit.click();
  await expect(dialog.getByRole('alert')).toContainText('8');
  expect(requests).toBe(0);
  await next.fill('updated-password');
  await confirmation.fill('different-password');
  await submit.click();
  await expect(dialog.getByRole('alert')).toHaveText('两次输入的新密码不一致。');
  await dialog.screenshot({
    path: test.info().outputPath('password-validation.png'),
    animations: 'disabled',
    maskColor: '#484848',
    mask: [current, next, confirmation]
  });
  expect(requests).toBe(0);
  await confirmation.fill('updated-password');
  await submit.click();
  await expect(
    page.locator('.mar-message').filter({ hasText: 'Fixture password rejected' })
  ).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(current).toHaveValue('old-password');
  await expect(next).toHaveValue('updated-password');
  await expect(submit).not.toHaveAttribute('aria-busy', 'true');
  await submit.click();
  await expect.poll(() => requests).toBe(2);
  await expect(dialog).toBeVisible();
  await expect(submit).toHaveAttribute('aria-busy', 'true');
  await finish();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.mar-message').filter({ hasText: '密码已更新' })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('mar.user.csrf-token'))).toBe(
    'updated-csrf'
  );
  await open.click();
  for (const input of [current, next, confirmation]) await expect(input).toHaveValue('');
  await expect(dialog.locator('.mar-ui-form-item').getByRole('alert')).toHaveCount(0);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
});
test('Personal password dialog clears drafts and validation on every manual close path', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '账户安全', exact: true }).click();
  const open = page.getByRole('button', { name: '修改密码', exact: true });
  const dialog = page.getByRole('dialog', { name: '修改密码', exact: true });
  for (const method of ['cancel', 'header', 'escape', 'backdrop'] as const) {
    await open.click();
    await dialog.getByRole('textbox', { name: '当前密码', exact: true }).fill('draft-password');
    await dialog.getByRole('textbox', { name: '新密码', exact: true }).fill('short');
    await dialog.getByRole('textbox', { name: '再次输入新密码', exact: true }).fill('short');
    await dialog.getByRole('button', { name: '确认修改' }).click();
    await expect(dialog.getByRole('alert')).toContainText('8');
    if (method === 'cancel')
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
    else if (method === 'header') await dialog.locator('.mar-ui-dialog__close').click();
    else if (method === 'escape') await page.keyboard.press('Escape');
    else await dialog.click({ position: { x: 5, y: 5 } });
    await expect(dialog).toHaveCount(0);
    await open.click();
    for (const name of ['当前密码', '新密码', '再次输入新密码']) {
      await expect(dialog.getByRole('textbox', { name, exact: true })).toHaveValue('');
    }
    await expect(dialog.locator('.mar-ui-form-item').getByRole('alert')).toHaveCount(0);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
  }
});
test('Mobile password dialog returns without submitting and reopens without the old draft', async ({
  page
}) => {
  const writes: { url: string; csrf: string | undefined; body: string }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await selectMobileMode(page, '设置');
  await page.getByRole('button', { name: '账户安全', exact: true }).click();
  const open = page.getByRole('button', { name: '修改密码', exact: true });
  const dialog = page.getByRole('dialog', { name: '修改密码', exact: true });
  const url = page.url();
  await open.click();
  await dialog.getByRole('textbox', { name: '当前密码', exact: true }).fill('draft-password');
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(url);
  expect(writes.filter((item) => item.url.includes('/change-password'))).toHaveLength(0);
  await open.click();
  await expect(dialog.getByRole('textbox', { name: '当前密码', exact: true })).toHaveValue('');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
});
test('Personal password dialog locks dismissal during password submission and clears the next draft', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let finish!: () => Promise<void>;
  await page.route('**/api/auth/change-password', async (route) => {
    await new Promise<void>((resolve) => {
      finish = async () => {
        await json(route, {
          authenticated: true,
          userId: 1,
          mustChangePassword: false,
          csrfToken: 'updated-csrf'
        });
        resolve();
      };
    });
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '账户安全', exact: true }).click();
  const open = page.getByRole('button', { name: '修改密码', exact: true });
  const dialog = page.getByRole('dialog', { name: '修改密码', exact: true });
  await open.click();
  await dialog.getByRole('textbox', { name: '当前密码', exact: true }).fill('old-password');
  await dialog.getByRole('textbox', { name: '新密码', exact: true }).fill('updated-password');
  await dialog
    .getByRole('textbox', { name: '再次输入新密码', exact: true })
    .fill('updated-password');
  await dialog.getByRole('button', { name: '确认修改' }).click();
  await expect.poll(() => typeof finish).toBe('function');
  const current = dialog.getByRole('textbox', { name: '当前密码', exact: true });
  try {
    await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeDisabled();
    await expect(current).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
  } finally {
    await finish();
  }
  await expect(dialog).toHaveCount(0);
  await open.click();
  await expect(current).toHaveValue('');
  await current.fill('new-draft-password');
  await expect(current).toHaveValue('new-draft-password');
});
for (const delayedStep of ['workbench recovery', 'session refresh'] as const) {
  test('Personal password dialog closes while ' + delayedStep + ' is pending', async ({ page }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    let confirmed = false;
    let blocked = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const recoveryPath =
      delayedStep === 'workbench recovery' ? '**/api/nodes' : '**/api/auth/sessions';
    await page.route(recoveryPath, async (route) => {
      if (!confirmed) return route.fallback();
      blocked = true;
      await gate;
      await route.fallback();
    });
    await page.route('**/api/auth/change-password', (route) => {
      expect(route.request().headers()['x-csrf-token']).toBe('csrf-1');
      confirmed = true;
      return json(route, {
        authenticated: true,
        userId: 1,
        mustChangePassword: false,
        csrfToken: 'confirmed-csrf'
      });
    });
    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '账户安全', exact: true }).click();
    await expect(page.getByRole('heading', { name: '登录会话（0/5）' })).toBeVisible();
    const open = page.getByRole('button', { name: '修改密码', exact: true });
    const dialog = page.getByRole('dialog', { name: '修改密码', exact: true });
    const submit = dialog.getByRole('button', { name: '确认修改' });
    await open.click();
    await dialog.getByRole('textbox', { name: '当前密码', exact: true }).fill('old-password');
    await dialog.getByRole('textbox', { name: '新密码', exact: true }).fill('updated-password');
    await dialog
      .getByRole('textbox', { name: '再次输入新密码', exact: true })
      .fill('updated-password');
    try {
      await submit.click();
      await expect.poll(() => blocked).toBe(true);
      await expect(dialog).toHaveCount(0);
      await expect(page.locator('.mar-message').filter({ hasText: '密码已更新' })).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem('mar.user.csrf-token'))).toBe(
        'confirmed-csrf'
      );
      await open.click();
      for (const name of ['当前密码', '新密码', '再次输入新密码']) {
        await expect(dialog.getByRole('textbox', { name, exact: true })).toHaveValue('');
      }
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      await expect(submit).toHaveAttribute('aria-busy', 'true');
    } finally {
      release();
      await expect(submit).not.toHaveAttribute('aria-busy', 'true');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
    }
  });
}
test('Quick prompts save on Enter without reloading the page', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const prompts: {
    readonly id: string;
    readonly phrase: string;
    readonly prompt: string;
    readonly updatedAt: number;
  }[] = [];
  let createRequests = 0;
  let holdRead = false;
  let finishRead!: () => void;
  const pendingRead = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  await page.route('**/api/quick-prompts', async (route) => {
    if (route.request().method() === 'GET') {
      if (holdRead) await pendingRead;
      return json(route, { prompts });
    }
    createRequests += 1;
    prompts.push({ id: 'prompt-1', phrase: 'review', prompt: '请审查当前改动', updatedAt: 1 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    return json(route, {
      prompt: { id: 'prompt-1', phrase: 'review', prompt: '请审查当前改动', updatedAt: 1 }
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  holdRead = true;
  await page.getByRole('button', { name: '快捷提示词', exact: true }).click();
  const panel = page.locator('.quick-prompts');
  await expect(panel).toHaveAttribute('aria-busy', 'true');
  await expect(panel.locator(':scope > .mar-ui-loading')).toBeVisible();
  await expect(panel.locator('.prompt-empty')).toHaveCount(0);
  finishRead();
  await expect(panel).toHaveAttribute('aria-busy', 'false');
  await expect(panel.locator(':scope > .mar-ui-loading')).toBeHidden();
  await page.getByRole('button', { name: '新增提示词' }).click();

  const phrase = page.getByRole('textbox', { name: '短语' });
  await phrase.fill('review');
  await page.getByRole('textbox', { name: '提示词（Prompt）' }).fill('请审查当前改动');
  const saved = page.waitForResponse(
    (response) =>
      response.url().includes('/api/quick-prompts') && response.request().method() === 'POST'
  );
  await phrase.press('Enter');
  await expect.poll(() => createRequests).toBe(1);
  await phrase.press('Enter');
  await saved;

  expect(createRequests).toBe(1);
  await expect(page.getByRole('dialog', { name: '新增提示词' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '快捷提示词' })).toBeVisible();
  await expect(page.getByText('#review', { exact: true })).toBeVisible();
});
test('Personalized prompts put the common option first and select it by default', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let finishRead!: () => void;
  const pendingRead = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  await page.route('**/api/personal-instructions', async (route) => {
    await pendingRead;
    return json(route, {
      instructions: {
        common: '公共规则',
        codex: 'Codex 规则',
        claudeCode: 'Claude Code 规则',
        openCode: 'OpenCode 规则',
        marAgent: 'MAR Agent 规则',
        conversation: '对话规则'
      }
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '个性化提示词', exact: true }).click();

  const panel = page.locator('.personal-instructions');
  await expect(panel).toHaveAttribute('aria-busy', 'true');
  await expect(panel.locator(':scope > .mar-ui-loading')).toBeVisible();
  await expect(panel.getByRole('textbox', { name: '个性化提示词' })).toBeDisabled();
  finishRead();
  await expect(panel).toHaveAttribute('aria-busy', 'false');
  await expect(panel.locator(':scope > .mar-ui-loading')).toBeHidden();

  const scopes = page.locator('.instruction-scopes [role="tab"]');
  await expect(scopes).toHaveText([
    '公共',
    'MAR Agent',
    'Codex',
    'Claude Code',
    'OpenCode',
    '对话'
  ]);
  await expect(scopes.first()).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('textbox', { name: '个性化提示词' })).toHaveValue('公共规则');
});
test('Appearance changes UI and file preferences independently of the MAR icon theme', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await expect(page.getByRole('heading', { name: '外观' })).toBeVisible();

  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(root).toHaveClass(/dark/);
  await selectAppearanceOption(page, '主题', '暗色');
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(root).toHaveClass(/dark/);
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(26, 26, 26)');

  await page.reload();
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(26, 26, 26)');

  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await selectAppearanceOption(page, '主题', '浅色');
  await expect(root).not.toHaveAttribute('data-theme', /.*/);
  await expect(root).not.toHaveClass(/dark/);

  await selectAppearanceOption(page, '图标主题', 'MAR File Icons');
  expect(await page.evaluate(() => localStorage.getItem('mar.icon-theme.v2'))).toBeNull();
  await expect(root).not.toHaveAttribute('data-theme', /.*/);
  await expect(root).not.toHaveClass(/dark/);
  const fileMode = page.getByRole('combobox', { name: '文件默认打开方式', exact: true });
  await expect(fileMode).toHaveText('只读');
  await selectAppearanceOption(page, '文件默认打开方式', '编辑');
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('mar.file-editor.default-mode')))
    .toBe('edit');

  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await expect(page.getByRole('combobox', { name: '图标主题', exact: true })).toContainText(
    'MAR File Icons'
  );
  await expect(fileMode).toHaveText('编辑');
});
