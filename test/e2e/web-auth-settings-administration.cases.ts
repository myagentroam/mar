import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test } from '@playwright/test';
import { json, mockConsoleApi } from './support/web-console-api.js';
import { selectAppearanceOption } from './support/web-auth-settings-fixture.js';

test('About shows versions, documentation, and third-party notices without duplicating system information', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '关于', exact: true }).click();

  await expect(page.getByLabel('关于').getByText('MyAgentRoam', { exact: true })).toBeVisible();
  await expect(page.getByText('运行方式', { exact: true })).toBeVisible();
  await expect(page.getByText('浏览器标签页', { exact: true })).toBeVisible();
  await expect(page.getByText('Tabler Icons', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '打开文档中心' })).toHaveAttribute(
    'href',
    '/docs/getting-started/overview'
  );
  await expect(page.getByText('系统运行情况')).toHaveCount(0);
});
test('Switching appearance to English keeps navigation and settings actions accessible', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/auth/preferences/locale', (route) => json(route, { locale: 'en-US' }));

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await selectAppearanceOption(page, '语言', 'English');

  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Account Security' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Keyboard Shortcuts' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
  await page.getByRole('button', { name: 'About', exact: true }).click();
  await expect(page.getByText('Display mode', { exact: true })).toBeVisible();
  await expect(page.getByText('Browser tab', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open documentation' })).toHaveAttribute(
    'href',
    '/docs/en-US/getting-started/overview'
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => window.innerWidth)
  );

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
});
test('English mobile navigation stays on one line without hiding notifications', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await page.setViewportSize({ width: 320, height: 720 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/auth/preferences/locale', (route) => json(route, { locale: 'en-US' }));

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await selectMobileMode(page, '设置');
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await selectAppearanceOption(page, '语言', 'English');

  const bar = page.locator('.workbench-navigation-bar');
  const brand = bar.locator('.brand-menu-trigger');
  await expect(brand).toHaveText('Settings');
  await brand.click();
  await expect(page.getByRole('menuitemradio')).toHaveText([
    'Work',
    'Automations',
    'Admin',
    'Settings'
  ]);
  await page.keyboard.press('Escape');
  const activity = bar.getByRole('button', { name: 'Sessions & notifications', exact: true });
  await expect(activity).toBeInViewport({ ratio: 1 });
  await expect(bar.getByRole('button', { name: 'MAR Mini Apps', exact: true })).toBeInViewport({
    ratio: 1
  });
  const row = await bar.getByRole('button').evaluateAll((buttons) =>
    buttons.map((button) => {
      const bounds = button.getBoundingClientRect();
      return Math.round(bounds.top + bounds.height / 2);
    })
  );
  expect(row).toHaveLength(3);
  expect(new Set(row).size).toBe(1);
  expect(
    await bar.evaluate(
      (el) => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth
    )
  ).toBe(true);
  await activity.click();
  await expect(page.getByRole('tab', { name: 'Notifications', exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});
test('Branding stays on the rail while settings panels switch on the right', async ({ page }) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await page.addInitScript(() => {
    class PassiveWorkbenchSocket extends EventTarget {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = PassiveWorkbenchSocket.OPEN;

      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }

      send(): void {}

      close(): void {
        if (this.readyState === PassiveWorkbenchSocket.CLOSED) return;
        this.readyState = PassiveWorkbenchSocket.CLOSED;
        this.dispatchEvent(new CloseEvent('close'));
      }
    }
    Object.defineProperty(window, 'WebSocket', {
      configurable: true,
      value: PassiveWorkbenchSocket
    });
  });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const node = {
    id: 'node-1',
    platform: 'linux',
    architecture: 'x64',
    nodeAppVersion: '0.1.6',
    nodeVersion: 'v24.15.0',
    connected: true,
    disabled: false,
    capabilities: { codex: { available: true, version: '0.146' } },
    upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.1.7' }
  };
  await page.route('**/api/nodes', (route) => {
    if (route.request().method() !== 'GET') {
      writes.push({
        url: route.request().url(),
        csrf: route.request().headers()['x-csrf-token'],
        body: route.request().postData() ?? ''
      });
      return json(route, {});
    }
    return json(route, { nodes: [node] });
  });
  await page.route('**/api/connectors/nodes/node-1/overrides', (route) =>
    json(route, { overrides: [] })
  );
  await page.route('**/api/runner-usage/status?nodeId=node-1', (route) =>
    json(route, { statuses: [] })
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

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const brand = page.getByTestId('workbench-brand');
  await expect(brand).toBeVisible();
  await expect(brand.getByRole('link', { name: '返回 MyAgentRoam 首页' })).toHaveAttribute(
    'href',
    '/'
  );
  await expect(brand).not.toContainText('MyAgentRoam');
  await expect(brand).not.toContainText('管理你的 Agent 工作空间');
  await expect(brand.getByRole('img', { name: 'MyAgentRoam' })).toHaveAttribute(
    'src',
    /(?:src\/assets\/logo-icon|assets\/logo-icon-[\w-]+)\.png$/
  );
  const documentationLink = page.getByRole('link', { name: '帮助' });
  const notificationsButton = page.getByRole('button', { name: '会话与通知' });
  await expect(documentationLink.locator('.documentation-icon')).toBeVisible();
  await expect(documentationLink).toHaveAttribute('target', '_blank');
  await expect(notificationsButton).toBeInViewport();
  const [documentationBounds, header, rail, notificationBounds] = await Promise.all([
    documentationLink.boundingBox(),
    page.locator('.workbench-header').boundingBox(),
    page.locator('.activity-rail').boundingBox(),
    notificationsButton.boundingBox()
  ]);
  expect(notificationBounds!.x + notificationBounds!.width).toBeLessThanOrEqual(
    rail!.x + rail!.width
  );
  expect(documentationBounds!.x).toBeGreaterThan(header!.x + header!.width / 2);
  expect(
    Math.abs(
      documentationBounds!.y + documentationBounds!.height / 2 - (header!.y + header!.height / 2)
    )
  ).toBeLessThanOrEqual(1);
  await documentationLink.hover();
  await expect(documentationLink).toHaveCSS('text-decoration-line', 'none');
  const brandBounds = await brand.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, right: rect.right };
  });
  expect(brandBounds).toEqual({ left: 0, right: 61 });
  await expect(brand).toHaveCSS('border-right-width', '0px');
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await expect(page.getByText('资源管理器', { exact: true })).toHaveCount(0);
  await expect(page.locator('.activity-rail .rail-meta')).toHaveCount(0);
  await expect(page.locator('.workbench-header .breadcrumb')).toHaveCount(0);
  await expect(page.locator('.workbench-header .workspace-tabs-slot')).toBeVisible();
  await expect(page.getByRole('button', { name: '收起侧栏' })).toBeVisible();
  const headerAlignment = await page.locator('.workbench-header').evaluate((header) => {
    const toggle = header.querySelector<HTMLElement>('.workbench-tree-toggle');
    const workspaceTabs = header.querySelector<HTMLElement>('.workspace-tabs-slot');
    if (toggle === null || workspaceTabs === null) return null;
    const toggleRect = toggle.getBoundingClientRect();
    const workspaceTabsRect = workspaceTabs.getBoundingClientRect();
    return Math.abs(
      toggleRect.top +
        toggleRect.height / 2 -
        (workspaceTabsRect.top + workspaceTabsRect.height / 2)
    );
  });
  expect(headerAlignment).not.toBeNull();
  expect(headerAlignment).toBeLessThanOrEqual(1);
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  const nodeRow = page
    .locator('.tree-node-row')
    .filter({ has: page.getByRole('button', { name: 'node-1', exact: true }) });
  await expect(nodeRow.getByRole('button', { name: '收起工作区' })).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await expect(nodeRow).not.toHaveClass(/selected/);
  await expect(nodeRow).toHaveCSS('border-radius', '8px');
  const nodeActions = nodeRow.locator('.node-tree-actions');
  const nodeActionsButton = nodeRow.getByRole('button', { name: '节点操作' });
  await nodeActionsButton.focus();
  await expect(nodeActions).toHaveCSS('opacity', '1');
  await nodeActionsButton.click();
  await expect(page.getByRole('menuitem', { name: '添加工作区' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  const newSessionButton = page.getByRole('button', { name: '新建会话', exact: true });
  const refreshSessionsButton = page.getByRole('button', { name: '刷新当前工作区会话' });
  await expect(newSessionButton.locator('[data-mar-icon]')).toHaveCount(1);
  await expect(newSessionButton).toHaveCSS('height', '30px');
  await expect(refreshSessionsButton).toHaveCSS('height', '30px');
  await expect(refreshSessionsButton.locator('[data-mar-icon="refresh"]')).toBeVisible();
  const selectedWorkspace = page.locator('.workspace-branches > li.selected');
  await expect(selectedWorkspace).toHaveCSS('box-shadow', 'none');
  await expect(selectedWorkspace).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  expect(
    await selectedWorkspace.evaluate((element) => getComputedStyle(element, '::before').content)
  ).toBe('none');
  const workspaceTreeLine = await page
    .locator('.workspace-branches')
    .evaluate((element) => getComputedStyle(element, '::before').getPropertyValue('content'));
  expect(workspaceTreeLine).toBe('none');
  const nodeTreeFilterGap = await page.locator('.workspace-tree').evaluate((tree) => {
    const filter = tree.querySelector<HTMLElement>('.workspace-tree-filter');
    const nodeTree = tree.querySelector<HTMLElement>('.node-tree');
    if (filter === null || nodeTree === null) throw new Error('workspace tree layout is missing');
    return nodeTree.getBoundingClientRect().top - filter.getBoundingClientRect().bottom;
  });
  expect(nodeTreeFilterGap).toBeGreaterThanOrEqual(-1);
  expect(nodeTreeFilterGap).toBeLessThanOrEqual(1);
  const sidebarMenuIcon = await page
    .getByRole('button', { name: '收起侧栏' })
    .locator('[data-mar-icon]')
    .evaluate((element) => element.outerHTML);
  await page.getByRole('button', { name: '收起侧栏' }).click();
  const expandSidebarButton = page.getByRole('button', { name: '展开侧栏' });
  await expect(expandSidebarButton).toHaveAttribute('aria-expanded', 'false');
  await expect
    .poll(() =>
      expandSidebarButton.locator('[data-mar-icon]').evaluate((element) => element.outerHTML)
    )
    .not.toBe(sidebarMenuIcon);
  await expect(brand.getByText('MyAgentRoam', { exact: true })).toBeHidden();
  await expect(brand.getByText('管理你的 Agent 工作空间', { exact: true })).toBeHidden();
  const expectCollapsed = (selector: string) =>
    expect
      .poll(() =>
        page.locator(selector).evaluate((element) => ({
          left: element.getBoundingClientRect().left,
          treeWidth: document.querySelector('.workspace-tree')?.getBoundingClientRect().width
        }))
      )
      .toEqual({ left: 61, treeWidth: 0 });
  await expectCollapsed('.workbench.compact');
  await page.getByRole('button', { name: '设置' }).click();
  await expect(page.getByRole('navigation', { name: '设置菜单' })).toBeVisible();
  await expect(page.getByRole('button', { name: '账户安全' })).toHaveCSS('border-radius', '8px');
  await expect(page.getByRole('button', { name: '收起侧栏' })).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await expect
    .poll(() =>
      page
        .getByRole('button', { name: '收起侧栏' })
        .locator('[data-mar-icon]')
        .evaluate((element) => element.outerHTML)
    )
    .toBe(sidebarMenuIcon);
  await expect(page.locator('.workspace-tree').getByText('设置', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '外观' })).toBeVisible();
  await page.getByRole('button', { name: '收起侧栏' }).click();
  await expect(page.getByRole('navigation', { name: '设置菜单' })).toHaveCount(0);
  await expectCollapsed('.workbench.settings.compact');
  await page.getByRole('button', { name: '展开侧栏' }).click();
  await expect(page.getByRole('navigation', { name: '设置菜单' })).toBeVisible();
  await expect
    .poll(() =>
      page.locator('.workbench.settings').evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, rightInset: window.innerWidth - rect.right };
      })
    )
    .toEqual({ left: 296, top: 9, rightInset: 9 });
  await page.route('**/api/resources*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    const nodes =
      query.get('status') === 'offline'
        ? []
        : [
            {
              ...node,
              displayName: '研发节点',
              ownership: { ownerType: 'PERSONAL', ownerUserId: 1 }
            }
          ];
    return json(route, {
      nodes,
      workspaces: [],
      page: 1,
      pageSize: 20,
      total: nodes.length,
      hasMore: false
    });
  });
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page
    .getByRole('navigation', { name: '管理菜单' })
    .getByRole('button', { name: '节点', exact: true })
    .click();
  await expect(page).toHaveURL(/view=management/);
  await expect(page).toHaveURL(/management=resource-nodes/);
  await expect(page.getByRole('button', { name: '刷新' })).toBeVisible();
  await expect(page.locator('.mar-ui-tag').getByText('在线', { exact: true })).toBeVisible();
  await expect(page.getByText('可升级到 0.1.7', { exact: true })).toBeVisible();
  await page.getByRole('cell', { name: '研发节点', exact: true }).click();
  const nodeDetails = page.getByRole('dialog', { name: '节点详情' });
  await expect(nodeDetails.getByText('可升级到 0.1.7', { exact: true })).toBeVisible();
  await nodeDetails.getByRole('button', { name: '关闭', exact: true }).click();
  const nodeStatusTrigger = page
    .locator('.mar-resource-filters .mar-filter-field')
    .filter({ hasText: '状态：' })
    .getByRole('combobox');
  await nodeStatusTrigger.click();
  await page.getByRole('option', { name: '离线', exact: true }).click();
  await expect(page).toHaveURL(/nodes.status=offline/);
  await expect(page.locator('.mar-ui-tag').getByText('在线', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.workbench-header .breadcrumb strong')).toHaveText('节点');
  await expect(
    page
      .locator('.mar-resource-filters .mar-filter-field')
      .filter({ hasText: '状态：' })
      .getByRole('combobox')
  ).toContainText('离线');
  const registrationButton = page.getByRole('button', { name: '注册节点' });
  await expect(registrationButton).toBeVisible();
  await page.setViewportSize({ width: 700, height: 720 });
  await expect(brand.getByText('MyAgentRoam', { exact: true })).toBeHidden();
  await expect(brand.locator('.brand-version')).toBeHidden();
  await expect(brand.getByText('管理你的 Agent 工作空间', { exact: true })).toBeHidden();
  await expect(
    brand.getByRole('button', { name: 'MyAgentRoam 菜单' }).locator('img')
  ).toBeVisible();
  await expect(page.locator('.workbench-navigation-bar')).toHaveCSS('flex-shrink', '0');
  await expect(page.getByRole('button', { name: '收起侧栏' })).toHaveCount(0);
  await selectMobileMode(page, '设置');
  const [settingsBrandBounds, settingsRailBounds] = await Promise.all([
    brand.boundingBox(),
    page.locator('.activity-center-trigger').boundingBox()
  ]);
  expect(settingsBrandBounds?.height).toBe(settingsRailBounds?.height);
  const mobileSettingsMenu = page.getByRole('navigation', { name: '设置菜单' });
  await expect(mobileSettingsMenu).toBeVisible();
  // Measure the resting inset, not the drawer content's entrance translation.
  const menuTopInset = (menu: Element) => {
    const drawer = menu.closest('.workspace-tree');
    const firstItem = menu.querySelector('.section-label');
    return drawer === null || firstItem === null
      ? Number.NaN
      : Math.round(firstItem.getBoundingClientRect().top - drawer.getBoundingClientRect().top);
  };
  await expect.poll(() => mobileSettingsMenu.evaluate(menuTopInset)).toBe(8);
  await mobileSettingsMenu.getByRole('button', { name: '账户安全', exact: true }).click();
  const changePassword = page.getByRole('button', { name: '修改密码', exact: true });
  await expect(changePassword).toBeVisible();
  await expect(changePassword).toHaveCSS('min-block-size', '32px');
  await selectMobileMode(page, '管理');
  const managementMenu = page.getByRole('navigation', { name: '管理菜单' });
  await expect(managementMenu).toBeVisible();
  await expect.poll(() => managementMenu.evaluate(menuTopInset)).toBe(8);
  await selectMobileMode(page, '设置');
  await expect(page.locator('.workbench.settings.compact')).toHaveCSS('margin-left', '0px');
  const mobileSettingsBounds = await page
    .locator('.workbench.settings.compact')
    .evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, viewportWidth: window.innerWidth };
    });
  expect(mobileSettingsBounds).toEqual({
    left: 0,
    right: mobileSettingsBounds.viewportWidth,
    viewportWidth: mobileSettingsBounds.viewportWidth
  });
  await page.getByRole('button', { name: '关闭侧滑菜单' }).click();
  await expect(page.getByRole('navigation', { name: '设置菜单' })).toHaveCount(0);
  await selectMobileMode(page, '管理');
  await page.getByRole('button', { name: '系统信息' }).click();
  await expect(page.locator('.workbench')).toHaveClass(/settings/);
  await page.getByRole('tab', { name: '版本与授权' }).click();
  await expect(page.locator('.license-management')).toBeVisible();
  const importLicenseButton = page.getByRole('button', { name: '导入 License' });
  await importLicenseButton.scrollIntoViewIfNeeded();
  await expect(importLicenseButton).toBeInViewport();
  expect(writes).toEqual([]);
});
test('Organization administrators see their node overview without deployment diagnostics', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 2,
      username: 'org',
      isAdmin: false,
      mustChangePassword: false,
      role: 'ORG_ADMIN',
      organizationId: 1,
      edition: 'ENTERPRISE',
      licenseState: 'ENTERPRISE_VALID',
      managementWritable: true
    })
  );
  const requests: string[] = [];
  await page.route('**/api/admin/system-status**', (route) => {
    requests.push(route.request().url());
    return json(route, {});
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/console?view=management&management=system');
  await expect(page.locator('.system-information__legacy-status')).toBeVisible();
  await expect(page.getByRole('tab', { name: '用量统计' })).toHaveCount(0);
  const panel = page.locator('.system-information__panel:visible');
  const tabs = page.locator('.system-information').getByRole('tablist');
  await expect(panel).toHaveCSS('width', '780px');
  const tabBounds = (await tabs.boundingBox())!;
  expect(tabBounds.width).toBeGreaterThan(780);
  expect((await panel.boundingBox())!.x).toBeCloseTo(tabBounds.x, 0);
  await page.getByRole('tab', { name: '版本与授权' }).click();
  await expect(panel).toHaveCSS('width', '780px');
  expect((await panel.boundingBox())!.x).toBeCloseTo(tabBounds.x, 0);
  await expect(page.locator('.license-management')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 800 });
  const narrowTabs = (await tabs.boundingBox())!;
  expect(narrowTabs.width).toBeLessThanOrEqual(390);
  expect((await panel.boundingBox())!.width).toBeCloseTo(narrowTabs.width, 0);
  await page.getByRole('tab', { name: '运行状态' }).click();
  await expect(page.locator('.system-status')).toHaveCount(0);
  expect((await panel.boundingBox())!.width).toBeCloseTo(narrowTabs.width, 0);
  expect(requests).toEqual([]);
});
test('System status reads a window once and loads daily evidence only on activation', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      username: 'admin',
      mustChangePassword: false,
      isAdmin: true,
      csrfToken: 'csrf',
      role: 'ADMIN',
      edition: 'COMMUNITY',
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
    json(route, { requestCode: 'MAR1.status.checksum' })
  );
  const asOf = Date.UTC(2026, 11, 17, 4, 30);
  const timeZone = 'America/New_York';
  const calls: string[] = [];
  let loginAttempts = 0;
  const firstSummary = Promise.withResolvers<void>();
  const nextWindow = Promise.withResolvers<void>();
  let holdSummary = false;
  let scenario = 'quiet';
  const refreshGate = Promise.withResolvers<void>();
  const { statusKeys } = await import('../../packages/protocol/src/system-status.js');
  await page.route('**/api/admin/system-status**', async (route) => {
    const url = new URL(route.request().url());
    calls.push(url.pathname);
    if (calls.length === 1) await firstSummary.promise;
    if (url.searchParams.get('days') === '90') await nextWindow.promise;
    if (holdSummary && url.pathname === '/api/admin/system-status') await refreshGate.promise;
    const days = Number(url.searchParams.get('days'));
    const dates = Array.from({ length: days }, (_, i) =>
      new Date(Date.UTC(2026, 11, 16 - days + i + 1)).toISOString().slice(0, 10)
    );
    const totals = {
      success: 99,
      failure: 1,
      timed: 100,
      totalMs: 1500,
      maxMs: 25,
      partial: 0,
      skip: 0,
      unknown: 0
    };
    if (url.pathname.endsWith('/nodes'))
      return json(route, {
        asOf,
        total: 1,
        page: 1,
        items: [
          {
            id: 'n',
            name: 'Builder',
            online: true,
            changedAt: asOf,
            days: [
              {
                day: '2026-11-01',
                onlineMs: 90000000,
                observedMs: 90000000,
                disconnects: 0,
                gap: false
              }
            ]
          }
        ]
      });
    if (url.searchParams.get('key') === 'login' && ++loginAttempts === 1)
      return route.fulfill({ status: 503, json: { code: 'INTERNAL_ERROR' } });
    if (url.pathname.endsWith('/detail'))
      return json(route, {
        asOf,
        key: url.searchParams.get('key'),
        incidents: [
          {
            key: 'api',
            reason: 'http5xx',
            count: 1,
            start: asOf - 60000,
            last: asOf,
            peak: 'degraded'
          }
        ],
        gauges: {},
        days: dates.map((day) => ({
          ...totals,
          day,
          state: 'degraded',
          gap: day === dates.at(-1),
          reasons: { http5xx: 1 }
        }))
      });
    // Include exact cutoffs and one millisecond below each, all with the same worst state.
    const measured = [240000, 300000, 297000, 285000, 270000, 0, 299070, 296999, 284999, 269999];
    const history = dates.map((_, i) => {
      const healthyMs = measured[i] ?? 300000;
      const observedMs = i === 5 ? 0 : 300000;
      const state = healthyMs === observedMs ? 'normal' : 'failed';
      return {
        state: !observedMs ? 'disabled' : i === 0 ? 'degraded' : state,
        observedMs,
        healthyMs,
        gap: true
      };
    });
    return json(route, {
      asOf,
      days,
      timeZone,
      startDay: dates[0],
      online: 1,
      nodes: 1,
      reporting: 1,
      enabled: true,
      historyAvailable: true,
      availability: Object.fromEntries(
        ['overall', 'server', 'storage', 'hosting', 'memory', 'automation'].map((key) => [
          key,
          {
            healthySince: asOf - 2 * 86400000,
            observedMs: 300000,
            healthyMs: 240000,
            days: history
          }
        ])
      ),
      coreEvents: [
        {
          key: 'hosting',
          peak: 'failed',
          start: asOf - 600000,
          last: asOf - 580000,
          end: asOf - 300000,
          interrupted: true
        },
        {
          key: 'hosting',
          peak: 'failed',
          start: asOf - 1800000,
          end: asOf - 1620000,
          last: asOf - 1620000
        }
      ],
      checks:
        scenario === 'missing'
          ? undefined
          : {
              server: 'normal',
              storage: 'normal',
              hosting: scenario === 'offline' ? 'failed' : 'normal',
              memory: 'normal',
              automation: 'normal'
            },
      hosting: {
        total: 1,
        online: scenario === 'offline' ? 0 : 1,
        available: scenario === 'offline' ? 0 : 1,
        accepting: scenario === 'offline' ? 0 : 1
      },
      incidents: [],
      rows: statusKeys.map((key, i) => ({
        ...totals,
        key,
        state:
          scenario !== 'issues'
            ? 'unknown'
            : i === 0
              ? 'degraded'
              : key === 'memoryCommit'
                ? 'failed'
                : 'normal',
        states: dates.map((_, j) => (j === i ? 'degraded' : 'normal')),
        gaps: dates.map((day) => day === dates.at(-1))
      }))
    });
  });
  await page.goto('/console?view=management&management=system');
  const tab = page.getByRole('tab', { name: '运行状态' });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.system-status .mar-page-loading-state')).toBeVisible();
  const ring = page.locator('.system-status [role=progressbar] .mar-busy-indicator');
  const firstSize = await ring.evaluate((el) => [el.clientWidth, el.clientHeight]);
  await page.screenshot({ path: testInfo.outputPath('system-first.png') });
  firstSummary.resolve();
  const heading = page.locator('.system-status__conclusion');
  await expect(heading).toHaveText('系统正常');
  await expect(page.locator('.system-status__header')).toContainText('5/5 项核心检查通过');
  await expect(page.locator('.system-status__days')).toHaveCount(6);
  await expect(page.locator('.system-status__header')).toContainText('已连续健康运行 2 天 0 小时');
  await expect(page.locator('.availability .rate')).toContainText('80.00%');
  await expect(page.locator('.events')).toContainText('已恢复');
  await expect(page.locator('.events')).toContainText('持续 3 分钟');
  const recovered = page.locator('.events li').first();
  await expect(recovered).toContainText('已恢复');
  await expect(recovered).not.toContainText('中断');
  await expect(recovered).toContainText('已观测 不足 1 分钟');
  await page.locator('.events').screenshot({ path: testInfo.outputPath('restored.png') });
  const refreshHealth = page.getByRole('button', { name: '刷新', exact: true });
  scenario = 'offline';
  await refreshHealth.click();
  await expect(page.getByText('对话不可用：所有对话节点均已离线。')).toBeVisible();
  await expect(heading).toHaveText('系统存在异常');
  scenario = 'missing';
  await refreshHealth.click();
  await expect(heading).toHaveText('系统状态待确认');
  await expect(page.locator('.system-status__header')).not.toContainText('已连续健康运行');
  scenario = 'issues';
  await refreshHealth.click();
  await expect(heading).toHaveText('系统存在异常');
  await expect(page.locator('.system-status__header')).toContainText(
    '核心系统已连续健康运行 2 天 0 小时'
  );
  expect(calls).toHaveLength(4);
  await page.getByRole('button', { name: '业务统计' }).click();
  await expect(page.locator('.system-status__group .system-status__days')).toHaveCount(0);
  const bars = page.locator('.system-status__days').first().getByRole('button');
  await expect(bars).toHaveCount(30);
  await expect(page.locator('.system-status__history')).toContainText(
    '每日历史（30 天 · America/New_York）'
  );
  await expect(
    page.getByRole('button', { name: '刷新', exact: true }).locator('[data-mar-icon="refresh"]')
  ).toBeVisible();
  const memory = page.getByRole('region', { name: '个人记忆', exact: true });
  const toggle = memory.getByRole('button', { name: '查看其余 5 项' });
  await expect(memory.getByRole('button', { name: /记忆提交.*持续失败/ }).first()).toBeVisible();
  const hiddenRow = memory.locator('.system-status__row-name').filter({ hasText: '记忆摘要' });
  await expect(hiddenRow).toHaveCount(0);
  await toggle.press('Enter');
  await expect(hiddenRow).toBeVisible();
  await memory.getByRole('button', { name: '收起', exact: true }).click();
  await expect(hiddenRow).toHaveCount(0);
  expect(calls).toHaveLength(4);
  await page.getByRole('button', { name: '90 天', exact: true }).click();
  await expect(page.locator('.system-status [role=progressbar]')).toBeVisible();
  await expect(heading).toHaveText('系统存在异常');
  await expect(page.locator('.availability .rate')).toBeHidden();
  expect(await ring.evaluate((el) => [el.clientWidth, el.clientHeight])).toEqual(firstSize);
  await page.screenshot({ path: testInfo.outputPath('system-window.png') });
  nextWindow.resolve();
  await expect(bars).toHaveCount(90);
  await expect(page.locator('.system-status__history')).toContainText(
    '每日历史（90 天 · America/New_York）'
  );
  await expect(page.locator('.system-status__header')).toContainText('23:30');
  await bars.last().hover();
  await bars.first().focus();
  await expect(bars.first()).toBeFocused();
  const colors = await bars.evaluateAll((items) =>
    items.slice(0, 10).map((item) => getComputedStyle(item, '::before').backgroundColor)
  );
  expect(new Set(colors.slice(0, 6)).size).toBe(6);
  expect(colors.slice(6)).toEqual([colors[2], colors[3], colors[4], colors[0]]);
  for (const [offset, rate] of ['98.99%', '94.99%', '89.99%'].entries()) {
    await expect(bars.nth(7 + offset)).toHaveAttribute(
      'title',
      new RegExp(rate.replace('.', '[.]') + '$')
    );
  }
  const greens = await bars.evaluateAll((items) => {
    const root = document.documentElement;
    const original = root.dataset.theme;
    const context = document.createElement('canvas').getContext('2d')!;
    try {
      return ['light', 'dark'].map((theme) => {
        root.dataset.theme = theme;
        return items.slice(1, 3).map((el) => {
          context.fillStyle = getComputedStyle(el, '::before').backgroundColor;
          context.fillRect(0, 0, 1, 1);
          return context.getImageData(0, 0, 1, 1).data[1]!;
        });
      });
    } finally {
      if (original === undefined) delete root.dataset.theme;
      else root.dataset.theme = original;
    }
  });
  for (const [full, high] of greens) expect(high).toBeGreaterThan(full!);
  const briefOutage = page.locator('[data-status-row=hosting] button').nth(6);
  await expect(briefOutage).toHaveAccessibleName(/当天最差状态：不可用.*99\.69%/);
  expect(await briefOutage.evaluate((el) => getComputedStyle(el, '::before').backgroundColor)).toBe(
    colors[2]
  );
  await bars.first().press('ArrowRight');
  await expect(bars.nth(1)).toBeFocused();
  await bars.nth(1).press('Home');
  await expect(bars.first()).toBeFocused();
  expect(calls).toHaveLength(5);
  await bars.first().press('Enter');
  await expect(page.locator('.availability [role=status]')).toContainText('观测缺口');
  await page.locator('[data-status-row=hosting] button').first().click();
  await expect(page.locator('.availability [role=status]')).toContainText('对话服务');
  await bars.first().press('Enter');
  expect(calls).toHaveLength(5);
  const api = page.locator('[data-metric=api]');
  await api.click();
  await expect(page.getByText(/服务器错误响应/).first()).toBeVisible();
  await bars.first().press('ArrowRight');
  await expect(bars.nth(1)).toBeFocused();
  await expect(bars.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(bars.nth(1)).toHaveAttribute('aria-pressed', 'false');
  const days = page.locator('.system-status__days').first();
  const dashboard = page.locator('.system-status');
  await dashboard.evaluate((el) => (el.style.maxWidth = '801px'));
  expect(
    await bars.evaluateAll((items) =>
      Math.min(...items.map((item) => item.getBoundingClientRect().width))
    )
  ).toBeGreaterThanOrEqual(3);
  await dashboard.evaluate((el) => el.style.removeProperty('max-width'));
  await days.screenshot({ path: test.info().outputPath('selected-and-focused.png') });
  await expect(bars.nth(1)).toHaveCSS('outline-style', 'solid');
  await expect(bars.first()).toHaveCSS('outline-style', 'none');
  await expect(bars.first()).toHaveCSS('border-bottom-style', 'solid');
  await expect(bars.nth(1)).toHaveCSS('border-bottom-style', 'none');
  await page.emulateMedia({ forcedColors: 'active' });
  if (await page.evaluate(() => matchMedia('(forced-colors: active)').matches)) {
    await expect(page.locator('.system-status__windows [aria-pressed="true"]')).toHaveCSS(
      'text-decoration-line',
      'underline'
    );
    await days.screenshot({ path: test.info().outputPath('forced-days.png') });
    const shapes = await bars.evaluateAll((items) =>
      items.slice(0, 2).map((el) => getComputedStyle(el, '::before').borderStyle)
    );
    expect(shapes[0]).not.toBe(shapes[1]);
    expect(shapes).not.toContain('none');
  }
  await page.emulateMedia({ forcedColors: 'none' });
  await bars.last().click();
  await expect(page.getByText(/所选日期.*16/)).toBeVisible();
  await expect(page.locator('.system-status__detail .system-status__incidents')).toContainText(
    '23:29'
  );
  await bars.nth(35).click();
  await page.setViewportSize({ width: 360, height: 760 });
  await expect(bars).toHaveCount(30);
  await expect(bars.nth(5)).toHaveAttribute('data-day-index', '35');
  await expect(bars.nth(5)).toHaveAttribute('aria-pressed', 'true');
  await expect(bars.nth(5)).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(bars).toHaveCount(90);
  await expect(bars.nth(35)).toBeFocused();
  expect(calls).toHaveLength(6);
  const login = page.locator('[data-metric=login]');
  await login.hover();
  expect(calls).toHaveLength(6);
  await login.click();
  await page.getByRole('button', { name: '重试' }).click();
  await expect(page.getByText(/服务器错误响应/).first()).toBeVisible();
  await api.click();
  await expect(page.getByText(/所选日期.*16/)).toBeVisible();
  expect(calls).toHaveLength(8);
  await page.locator('.system-status__row--nodes button').click();
  const history = page.getByRole('table', { name: '在线历史' });
  await expect(history).toContainText('Builder');
  await expect(history).toContainText('23:30');
  const disclosure = history.locator('summary');
  await disclosure.press('Enter');
  await expect(disclosure).toBeFocused();
  await expect(disclosure.locator('.mar-disclosure-icon')).toBeVisible();
  await expect(history.locator('li')).toContainText('25 h 0 min');
  await expect(history.locator('li')).toBeVisible();
  await history.screenshot({
    path: test.info().outputPath('node-history.png'),
    animations: 'disabled'
  });
  await disclosure.click();
  await expect(history.locator('li')).toBeHidden();
  await page.getByRole('button', { name: '7 天', exact: true }).click();
  await expect(bars).toHaveCount(7);
  await expect(bars.first()).toHaveAttribute('tabindex', '0');
  await expect(page.locator('.system-status__days').first().locator('[tabindex="0"]')).toHaveCount(
    1
  );
  expect(calls).toHaveLength(10);
  await page.setViewportSize({ width: 360, height: 760 });
  await page.getByRole('button', { name: '90 天', exact: true }).click();
  await expect(bars).toHaveCount(30);
  await bars.first().click();
  await expect(page.locator('.availability [role=status]')).toBeVisible();
  await bars.first().press('ArrowLeft');
  await expect(page.locator('.availability [role=status]')).toHaveCount(0);
  await expect(bars.last()).toBeFocused();
  await expect(bars.last()).toHaveAttribute('data-day-index', '59');
  expect(calls).toHaveLength(11);
  await expect(page.locator('.system-status')).toBeInViewport();
  expect(
    await page.locator('.system-status').evaluate((el) => el.scrollWidth - el.clientWidth)
  ).toBeLessThanOrEqual(1);

  holdSummary = true;
  const refresh = page.getByRole('button', { name: '刷新', exact: true });
  const pending = page.waitForRequest('**/api/admin/system-status?days=90');
  await refresh.click();
  await pending;
  try {
    await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    await expect(heading).toBeVisible();
    await expect(page.locator('.availability .rate')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('system-refresh.png') });
    const oldDay = page.locator('.system-status__day').first();
    await oldDay.click({ force: true });
    await expect(page.locator('.system-status__detail')).toHaveCount(0);
  } finally {
    refreshGate.resolve();
  }
  await expect(refresh).toBeEnabled();
  await expect(bars.first()).toHaveAttribute('data-day-index', '60');
  expect(calls).toHaveLength(12);
  await api.click();
  await expect(page.getByText(/所选日期.*16/)).toBeVisible();
  await expect(page.locator('.system-status__detail .system-status__gauges')).toBeVisible();
  await expect(page.getByText(/所选日期.*降级.*观测缺口/)).toBeVisible();
  await page.getByRole('button', { name: '前一天', exact: true }).click();
  await expect(page.getByText(/所选日期.*降级/)).not.toContainText('观测缺口');
  expect(calls).toHaveLength(13);
  const handshake = page.locator('[data-metric=workbench]');
  await expect(handshake).not.toHaveAccessibleName(/正常|降级|未知/);
  await handshake.click();
  const evidence = page.locator('.system-status__detail');
  await expect(evidence).toContainText('99 次握手');
  await expect(evidence).toContainText('观测缺口');
  await expect(evidence).not.toContainText('失败');
});
