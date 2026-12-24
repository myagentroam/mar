import { test, expect, type BrowserContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createEnterpriseTestServer } from './support/enterprise-test-server.js';
import { createPlaywrightTestLicenseDocument } from './support/playwright-test-license.js';

// @test-covers ee/web/src/composition/enterprise-management.ts
// @test-covers packages/web-core/src/service/workbench-navigation-service.ts
test('Real workbench roles isolate navigation and personal reads', async ({ browser, baseURL }) => {
  test.setTimeout(90000);
  const server = await createEnterpriseTestServer('role-nav');
  const contexts: BrowserContext[] = [];
  try {
    async function login(username: string, initial: string) {
      const ctx = await browser.newContext({
        baseURL: server.baseURL,
        locale: 'zh-CN',
        viewport: { width: 1360, height: 872 }
      });
      contexts.push(ctx);
      const login = await ctx.request.post('/api/auth/login', {
        data: { username, password: initial }
      });
      expect(login.status()).toBe(200);
      const change = await ctx.request.post('/api/auth/change-password', {
        headers: { 'x-csrf-token': (await login.json()).csrfToken },
        data: { currentPassword: initial, password: randomUUID() + 'Aa1!' }
      });
      expect(change.status()).toBe(200);
      return {
        ctx,
        headers: { 'x-csrf-token': (await change.json()).csrfToken, origin: server.baseURL }
      };
    }
    async function check(ctx: BrowserContext, role: string, total: number) {
      const page = await ctx.newPage();
      // Serve the built UI under the isolated server's origin; all API calls and sessions stay real.
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.startsWith('/api/')) return route.continue();
        const response = await route.fetch({
          url: new URL(url.pathname + url.search, baseURL!).href
        });
        return route.fulfill({ response });
      });
      await page.goto('/console?view=management');
      const nav = page.getByRole('navigation', { name: '管理菜单' });
      await expect(nav.getByRole('button')).toHaveCount(total);
      await expect(
        nav.getByRole('group', { name: 'MAR Agent', exact: true }).getByRole('button')
      ).toHaveText(
        ['ORG_ADMIN', 'MEMBER'].includes(role)
          ? ['MAR Agent 模型', '连接器']
          : ['MAR Agent 模型', '对话模板', '连接器']
      );
      await expect(nav.getByRole('button', { name: '节点', exact: true })).toHaveAttribute(
        'aria-current',
        'page'
      );
      await expect(nav.getByRole('button', { name: '组织', exact: true })).toHaveCount(
        ['ADMIN', 'ORG_ADMIN'].includes(role) ? 1 : 0
      );
      await expect(nav.getByRole('button', { name: 'OAuth 登录来源' })).toHaveCount(
        role === 'ADMIN' ? 1 : 0
      );
      await nav.getByRole('button', { name: '连接器', exact: true }).click();
      await expect(page.locator('.connector-management')).toBeVisible();
      const paths: string[] = [];
      page.on('request', (r) => paths.push(new URL(r.url()).pathname));
      await page
        .locator('.activity-rail')
        .getByRole('button', { name: '设置', exact: true })
        .click();
      const settings = page.getByRole('navigation', { name: '设置菜单' });
      await expect(settings.getByRole('button')).toHaveCount(15);
      await expect(settings.getByRole('button', { name: '外观' })).toHaveAttribute(
        'aria-current',
        'page'
      );
      await settings.getByRole('button', { name: '我的模型顺序' }).click();
      await expect(page.getByText('暂无可用的对话模型')).toBeVisible();
      await settings.getByRole('button', { name: '我的应用' }).click();
      await expect(page.getByTestId('personal-apps')).toBeVisible();
      expect(paths).toContain('/api/mar-agent/models');
      expect(
        paths.filter((path) =>
          /^\/api\/(admin\/mar-agent|experimental\/apps\/organizations|auth\/sessions)/.test(path)
        )
      ).toEqual([]);
      await page.close();
    }
    const admin = await login('admin', server.initialPassword);
    await check(admin.ctx, 'COMMUNITY', 13);
    async function csrf() {
      const result = await admin.ctx.request.post('/api/auth/csrf', {
        headers: { origin: server.baseURL }
      });
      expect(result.status()).toBe(200);
      admin.headers['x-csrf-token'] = (await result.json()).csrfToken;
    }
    await csrf();
    const license = await admin.ctx.request.post('/api/license/import', {
      headers: admin.headers,
      data: { document: createPlaywrightTestLicenseDocument() }
    });
    expect(license.status()).toBe(200);
    await check(admin.ctx, 'ADMIN', 17);
    await csrf();
    const team = await admin.ctx.request.post('/api/organizations', {
      headers: admin.headers,
      data: { name: 'Team', parentOrganizationId: 1 }
    });
    expect(team.status()).toBe(201);
    const organizationId = (await team.json()).organization.id;
    for (const role of ['ORG_ADMIN', 'MEMBER']) {
      const username = role === 'MEMBER' ? 'member-a' : 'manager-a';
      const user = await admin.ctx.request.post('/api/enterprise/users', {
        headers: admin.headers,
        data: { username, role, organizationId }
      });
      expect(user.status()).toBe(201);
      const member = await login(username, (await user.json()).temporaryPassword);
      await check(member.ctx, role, role === 'MEMBER' ? 11 : 14);
    }
  } finally {
    await Promise.all(contexts.map((ctx) => ctx.close()));
    await server.close();
  }
});
