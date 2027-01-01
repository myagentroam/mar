import { expect, test } from '@playwright/test';
import { selectMobileMode } from './support/mobile-mode.js';
import { json, mockConsoleApi } from './support/web-console-api.js';

// @test-covers packages/web-core/src/view/workbench/WorkbenchNavigation.vue
// @test-covers ee/web/src/composition/enterprise-management.ts

const menus = [
  {
    id: 'management',
    entry: '管理',
    label: '管理菜单',
    current: '系统信息',
    items: [
      ['节点', 'node'],
      ['工作区', 'folder'],
      ['模型', 'model'],
      ['对话模板', 'collection'],
      ['连接器', 'link'],
      ['技能与 MCP', 'skill'],
      ['技能源', 'skill-source'],
      ['MCP 源', 'connection'],
      ['MAR 应用', 'mini-apps'],
      ['环境密钥', 'secret'],
      ['网络代理', 'web'],
      ['组织', 'organization'],
      ['用户', 'users'],
      ['OAuth 登录来源', 'oauth'],
      ['操作审计', 'audit'],
      ['系统配置', 'adjustments'],
      ['系统信息', 'system']
    ]
  },
  {
    id: 'settings',
    entry: '设置',
    label: '设置菜单',
    current: '外观',
    items: [
      ['外观', 'sun'],
      ['我的应用', 'mini-apps'],
      ['通知偏好', 'notification'],
      ['快捷键', 'keyboard'],
      ['我的模型顺序', 'model'],
      ['个性化提示词', 'document'],
      ['快捷提示词', 'quick-prompt'],
      ['记忆', 'document'],
      ['Git 配置', 'branch'],
      ['浏览器设置', 'web'],
      ['账户安全', 'user'],
      ['用量统计', 'bar-chart'],
      ['个人 API Key', 'key'],
      ['开发者模式', 'settings'],
      ['关于', 'info']
    ]
  },
  {
    id: 'automations',
    entry: '自动化',
    label: '自动化',
    current: '我的自动化',
    items: [
      ['我的自动化', 'automation'],
      ['执行记录', 'clock']
    ]
  }
] as const;

for (const theme of ['dark', 'daylight']) {
  for (const mobile of [false, true]) {
    test.describe(`${theme}, ${mobile ? 'mobile' : 'desktop'}`, () => {
      test.use({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 830 },
        hasTouch: mobile
      });

      test('Workbench secondary menu icons share the row color and keep the text label', async ({
        page
      }, testInfo) => {
        await mockConsoleApi(page, 'MANAGED', ['session.schedule'], []);
        await page.route('**/api/auth/me', (route) =>
          json(route, {
            authenticated: true,
            userId: 1,
            mustChangePassword: false,
            username: 'admin',
            isAdmin: true,
            edition: 'ENTERPRISE',
            licenseState: 'ENTERPRISE_VALID',
            role: 'ADMIN',
            organizationId: 1,
            managementWritable: true
          })
        );
        await page.route('**/api/resources*', (route) =>
          json(route, {
            nodes: [],
            workspaces: [],
            page: 1,
            pageSize: 20,
            total: 0,
            hasMore: false
          })
        );
        await page.route('**/api/management/nodes', (route) => json(route, { nodes: [] }));
        await page.route('**/api/organizations', (route) => json(route, { organizations: [] }));
        await page.route(/\/api\/enterprise\/users(?:\?.*)?$/u, (route) =>
          json(route, { users: [], page: 1, pageSize: 20, total: 0, hasMore: false })
        );
        await page.route('**/api/oauth-bindings', (route) => json(route, { bindings: [] }));
        await page.route('**/api/license', (route) =>
          json(route, {
            edition: 'ENTERPRISE',
            state: 'ENTERPRISE_VALID',
            reason: null,
            licenseId: 'fixture',
            enterpriseName: 'Demo',
            expiresAt: 253_402_300_799_000,
            managementWritable: true,
            activationAvailable: false
          })
        );
        await page.route(/\/api\/automations(?:\?.*)?$/u, (route) =>
          json(route, {
            items: [],
            nodes: [],
            unavailableNodeIds: [],
            page: 1,
            pageSize: 20,
            total: 0,
            hasMore: false
          })
        );
        await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
        await page.goto('/console');
        if (theme === 'daylight') await expect(page.locator('html')).not.toHaveClass(/\bdark\b/u);
        else await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const rail = page.getByRole('navigation', { name: '主导航' });
        for (const { id, entry, label, current, items } of menus) {
          const trigger = rail.getByRole('button', { name: entry, exact: true });
          if (mobile) {
            await selectMobileMode(page, entry);
            // Automation opens its content first, unlike Management and Settings.
            if (id === 'automations') await page.getByRole('button', { name: '展开侧栏' }).tap();
          } else await trigger.click();
          const menu = page.getByRole('navigation', { name: label, exact: true });
          await expect(menu).toBeInViewport();
          const headings = menu.locator('.section-label');
          await expect(headings).toHaveText(
            id === 'management'
              ? ['工作资源', 'MAR Agent', '能力与应用', '运行环境', '组织与权限', '系统']
              : id === 'settings'
                ? ['工作台', 'Agent 偏好', '工作环境', '账户', '其他']
                : []
          );
          if (id === 'management')
            await expect(
              menu.getByRole('group', { name: 'MAR Agent', exact: true }).getByRole('button')
            ).toHaveText(['模型', '对话模板', '连接器']);
          const rows = menu.getByRole('button');
          await expect(rows).toHaveCount(items.length);
          const currentRow = menu.getByRole('button', { name: current, exact: true });
          if ((await currentRow.getAttribute('aria-current')) !== 'page') {
            await currentRow.click();
            if (mobile) await page.getByRole('button', { name: '展开侧栏' }).tap();
          }
          await expect(menu).toBeInViewport();
          await expect(currentRow).toHaveAttribute('aria-current', 'page');

          for (const [index, [label, iconName]] of items.entries()) {
            const row = rows.nth(index);
            await expect(row).toHaveAccessibleName(label);
            const icon = row.locator('svg.mar-icon');
            await expect(icon).toBeVisible();
            await expect(icon).toHaveAttribute('data-mar-icon', iconName);
            await expect(icon).toHaveAttribute('aria-hidden', 'true');
            const style = await icon.evaluate((element) => ({
              stroke: getComputedStyle(element).stroke,
              rowColor: getComputedStyle(element.parentElement!).color,
              width: parseFloat(getComputedStyle(element).width),
              height: parseFloat(getComputedStyle(element).height),
              rootFontSize: parseFloat(getComputedStyle(document.documentElement).fontSize)
            }));
            expect(style.stroke).toBe(style.rowColor);
            // A fractional rem is rounded to the browser's layout precision.
            expect(style.width).toBeCloseTo(style.rootFontSize, 1);
            expect(style.height).toBeCloseTo(style.rootFontSize, 1);
          }

          await page.mouse.move(1, 1);
          await page.screenshot({
            path: testInfo.outputPath(`${id}-${theme}-${mobile ? 'mobile' : 'desktop'}.png`),
            animations: 'disabled'
          });
        }
      });
    });
  }
}

// @test-covers packages/web-core/src/view/settings/PersonalModelOrder.vue
// @test-covers packages/web-core/src/view/mini-apps/MiniAppPersonal.vue
// @test-covers packages/web-core/src/view/mini-apps/MiniAppOperation.vue
for (const mobile of [false, true])
  test.describe(() => {
    test.use({ hasTouch: mobile });
    test(`Personal order and app navigation on ${mobile ? 'mobile' : 'desktop'}`, async ({
      page
    }, info) => {
      test.setTimeout(75000);
      const device = mobile ? 'mobile' : 'desktop';
      await page.setViewportSize(
        mobile ? { width: 390, height: 844 } : { width: 1360, height: 872 }
      );
      await page.addInitScript(
        (theme) => localStorage.setItem('mar.theme', theme),
        mobile ? 'daylight' : 'dark'
      );
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      await page.route('**/api/auth/me', (route) =>
        json(route, {
          authenticated: true,
          userId: 1,
          username: 'admin',
          isAdmin: true,
          edition: 'COMMUNITY',
          role: null,
          managementWritable: true
        })
      );
      await page.route('**/api/resources*', (r) =>
        json(r, { nodes: [], workspaces: [], page: 1, pageSize: 20, total: 0, hasMore: false })
      );
      await page.route('**/api/connectors/instances', (r) => json(r, { instances: [] }));
      await page.route('**/api/connectors/catalog', (r) => json(r, { catalog: [] }));
      const forbidden: string[] = [];
      page.on('request', (req) => {
        const path = new URL(req.url()).pathname;
        if (
          /^\/api\/(admin\/mar-agent|connectors|experimental\/apps\/organizations|auth\/sessions)/.test(
            path
          )
        )
          forbidden.push(path);
      });
      let models = ['Orion', 'Atlas（个人）', 'Atlas（研发中心）', 'Meridian'].map(
        (name, index) => ({
          name,
          id: String(index),
          modelId: ['orion', 'atlas', 'atlas', 'meridian'][index] + '-2026',
          reasoningEfforts: ['medium'],
          defaultReasoningEffort: 'medium',
          protocol: index === 1 ? 'ANTHROPIC_MESSAGES' : 'OPENAI_RESPONSES'
        })
      );
      await page.route('**/api/mar-agent/models', (r) => json(r, { models }));
      const writes: string[][] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route('**/api/mar-agent/models/order', async (r) => {
        expect(r.request().method()).toBe('PUT');
        const ids: string[] = r.request().postDataJSON().modelIds;
        writes.push(ids);
        await gate;
        models = ids.map((id) => models.find((m) => m.id === id)!);
        return r.fulfill({ status: 204 });
      });
      const now = Date.now();
      await page.route('**/api/notifications', (r) =>
        json(r, {
          notifications: [],
          recentRuns: [
            {
              nodeId: 'node-1',
              workspaceId: 'workspace-1',
              sessionId: 'session-1',
              sessionTitle: 'Review run',
              runId: 'run-1',
              runner: 'codex',
              status: 'RUNNING',
              createdAt: now,
              startedAt: now,
              completedAt: null,
              sortAt: now,
              updatedAt: now,
              version: 1
            }
          ]
        })
      );
      const apps = ['MAR Theme', '工作笔记', '每周报告'].map((name, n) => {
        const published = {
          name,
          version: ['1.0.0', '2.1.0', '1.4.2'][n],
          description: [
            '晴空漫游与星夜漫游，随明暗模式切换。',
            '整理项目笔记与待办事项。',
            '查看本周工作摘要。'
          ][n],
          ...(n !== 0 ? { app: { entry: 'index.html' } } : {}),
          ...(n !== 1 ? { extension: { entry: 'theme.css' } } : {})
        };
        return {
          appId: crypto.randomUUID(),
          draft: published,
          published,
          enabled: n === 1,
          organizationId: null,
          canManage: true,
          draftSnapshotId: crypto.randomUUID(),
          activeShares: 0,
          releaseGeneration: 1,
          publishedSnapshotId: crypto.randomUUID()
        };
      });
      await page.route('**/api/experimental/apps', (r) => json(r, { items: apps }));
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const capture = async (name: string) => {
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await page.screenshot({
          path: info.outputPath(device + '-' + name + '.png'),
          animations: 'disabled'
        });
      };
      const menu = page.getByRole('navigation', { name: '设置菜单' });
      const choose = async (name: string) => {
        if (mobile) await page.locator('.workbench-header .workbench-tree-toggle').click();
        await menu.getByRole('button', { name, exact: true }).click();
      };
      await page.goto('/console?view=settings');
      await expect(page.getByRole('heading', { name: '外观', exact: true })).toBeVisible();
      const openRecent = async () => {
        await page.locator('.activity-center-trigger').click();
        await page.getByRole('tab', { name: '最近运行' }).click();
        await page
          .locator('.recent-sessions-list button')
          .filter({ hasText: 'Review run' })
          .click();
      };
      const back = button('返回来源');
      await expect(back).toHaveCount(0);
      const appearanceHeader = page.locator('.workbench-header .breadcrumb').filter({
        has: page.getByRole('heading', { name: '外观', exact: true })
      });
      await expect(appearanceHeader).toBeVisible();
      await expect(appearanceHeader.locator('button, a')).toHaveCount(0);
      await capture('appearance');
      await choose('快捷键');
      await expect(page.getByRole('heading', { name: '快捷键', exact: true })).toBeVisible();
      await expect(back).toHaveCount(0);
      await choose('我的应用');
      await expect(back).toHaveCount(0);
      const list = page.getByTestId('personal-apps');
      await expect(list.getByRole('listitem')).toHaveCount(3);
      async function checkAppToolbar() {
        const search = await list.locator('.tools > :first-child').boundingBox();
        const sort = await list.locator('.tools > :nth-child(2)').boundingBox();
        const refresh = await list.getByRole('button', { name: '刷新', exact: true }).boundingBox();
        expect(Math.abs(search!.y - sort!.y)).toBeLessThanOrEqual(1);
        expect(refresh!.y).toBeGreaterThanOrEqual(
          Math.max(search!.y + search!.height, sort!.y + sort!.height) + 8
        );
        expect(
          Math.abs(refresh!.x - (await list.getByRole('list').boundingBox())!.x)
        ).toBeLessThanOrEqual(1);
      }
      await checkAppToolbar();
      await capture('apps');
      if (mobile) {
        await page.setViewportSize({ width: 320, height: 720 });
        await checkAppToolbar();
        await capture('apps-320');
        expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await page.setViewportSize({ width: 390, height: 844 });
      }
      await list.getByRole('switch', { name: /MAR Theme/ }).click();
      await expect(button('启用扩展')).toBeVisible();
      await capture('trust');
      await page
        .locator('.mar-message-box')
        .getByRole('button', { name: '取消', exact: true })
        .click();
      await choose('我的模型顺序');
      const editor = page.getByTestId('personal-model-order');
      if (!mobile) {
        const adjust = editor.getByRole('button', { name: '调整我的顺序' });
        await adjust.press('Enter');
        await expect(button('向下移动 Orion')).toBeFocused();
        await editor.getByRole('button', { name: '取消' }).press('Enter');
        await expect(adjust).toBeFocused();
      }
      await expect(editor.getByRole('listitem').nth(2)).toContainText('Atlas（研发中心）');
      const personalRead = Promise.withResolvers<void>();
      const personalRefresh = editor.getByRole('button', { name: '刷新', exact: true });
      await expect(editor.getByRole('listitem')).toHaveCount(models.length);
      await page.route(
        '**/api/mar-agent/models',
        async (route) => {
          await personalRead.promise;
          await json(route, { models: [] });
        },
        { times: 1 }
      );
      try {
        await personalRefresh.click();
        await expect(personalRefresh).toBeDisabled();
        await expect(editor.getByRole('listitem')).toHaveCount(models.length);
        await editor.getByRole('button', { name: '调整我的顺序' }).click();
      } finally {
        personalRead.resolve();
      }
      const saveOrder = editor.getByRole('button', { name: '保存排序', exact: true });
      const cancelOrder = editor.getByRole('button', { name: '取消', exact: true });
      await expect(saveOrder.locator('svg.mar-icon')).toHaveAttribute('data-mar-icon', 'check');
      await expect(cancelOrder.locator('svg.mar-icon')).toHaveAttribute('data-mar-icon', 'close');
      if (mobile) await button('向上移动 Atlas（个人）').tap();
      else await button('向上移动 Atlas（个人）').press('Enter');
      await expect(editor.getByRole('listitem').first()).toContainText('Atlas（个人）');
      const moves = editor
        .getByRole('group', { name: 'Atlas（个人）', exact: true })
        .getByRole('button');
      await expect(moves).toHaveCount(2);
      await expect(moves).toHaveText(['向上', '向下']);
      await expect(moves.locator('.mar-ui-button__icon')).toHaveCount(2);
      await expect(moves.first()).toHaveClass(/mar-ui-button--inline/);
      await expect(moves.last()).toHaveClass(/mar-ui-button--inline/);
      const [up, down] = await moves.evaluateAll((items) =>
        items.map((el) => {
          const box = el.getBoundingClientRect();
          return {
            left: box.left,
            right: box.right,
            height: box.height,
            width: box.width,
            cssWidth: getComputedStyle(el).width,
            top: box.top
          };
        })
      );
      expect(up!.top).toBe(down!.top);
      // Firefox rounds the two edges independently when computing a DOMRect.
      expect(up!.cssWidth).toBe(down!.cssWidth);
      expect(up!.width).toBeCloseTo(down!.width, 3);
      expect(up!.height).toBe(down!.height);
      expect(down!.left - up!.right).toBeCloseTo(12, 3);
      await expect(moves.first()).toBeDisabled();
      await expect(moves.last()).toBeEnabled();
      await capture('order');
      if (mobile) {
        await page.setViewportSize({ width: 320, height: 720 });
        await expect(moves.last()).toBeInViewport({ ratio: 1 });
        expect(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await capture('order-320');
        await page.setViewportSize({ width: 390, height: 844 });
      }
      if (mobile) await page.goBack();
      else await choose('外观');
      await expect(button('放弃修改')).toBeVisible();
      await capture('discard');
      await page
        .locator('.mar-message-box')
        .getByRole('button', { name: '取消', exact: true })
        .click();
      if (mobile && (await menu.isVisible())) await page.keyboard.press('Escape');
      await expect(editor.getByRole('listitem').first()).toContainText('Atlas（个人）');
      expect(writes).toEqual([]);
      if (!mobile) {
        await openRecent();
        await expect(button('放弃修改')).toBeVisible();
        await page
          .locator('.mar-message-box')
          .getByRole('button', { name: '取消', exact: true })
          .click();
        await expect(editor.getByRole('listitem').first()).toContainText('Atlas（个人）');
      }
      const beforeSave = await saveOrder.boundingBox();
      await saveOrder.click();
      try {
        await expect.poll(() => writes).toEqual([['1', '0', '2', '3']]);
        await expect(saveOrder).toBeDisabled();
        await expect(cancelOrder).toBeDisabled();
        await expect(saveOrder.locator('svg.mar-icon')).toHaveAttribute(
          'data-mar-icon',
          'loading-action'
        );
        expect((await saveOrder.boundingBox())!.width).toBe(beforeSave!.width);
        await capture('saving');
        if (!mobile) {
          await openRecent();
          await expect(page.locator('.mar-message-box')).toHaveCount(0);
          await expect(saveOrder).toBeDisabled();
        }
        await choose('外观');
        await expect(editor).toBeAttached();
      } finally {
        release();
      }
      await expect(editor.getByRole('button', { name: '调整我的顺序' })).toBeAttached();
      if (mobile && (await menu.isVisible())) await page.keyboard.press('Escape');
      await editor.getByRole('button', { name: '调整我的顺序' }).click();
      await button('向上移动 Orion').click();
      if (mobile) await selectMobileMode(page, '管理');
      else
        await page
          .locator('.activity-rail')
          .getByRole('button', { name: '管理', exact: true })
          .click();
      await button('放弃修改').click();
      await expect(editor).not.toBeAttached();
      expect(writes).toHaveLength(1);
      expect(forbidden).toEqual([]);
      if (mobile && (await menu.isVisible())) await page.keyboard.press('Escape');
      await page.goto('/console?view=management&management=connectors');
      await expect(page.locator('.connector-management')).toBeVisible();
      await capture('connectors');
      const actions = page.locator('.connector-management .mar-table-actions');
      await expect(actions.getByRole('button')).toHaveText(['刷新', '添加连接器']);
      await expect(actions.getByRole('button').first()).toHaveCSS(
        'height',
        mobile ? '32px' : '30px'
      );
      await actions.getByRole('button', { name: '添加连接器', exact: true }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await capture('connector-edit');
      await page.route('**/api/admin/mar-agent/models', (r) => json(r, { models: [] }));
      await page.goto('/console?view=management&management=mar-agent-models');
      await expect(button('我的模型顺序')).toBeVisible();
      await expect(button('我的模型顺序').locator('[data-mar-icon="external-link"]')).toBeVisible();
      await expect(page.locator('.workbench-header .breadcrumb strong')).toHaveText('模型');
      await capture('models');
      const modelRead = Promise.withResolvers<void>();
      await page.route(
        '**/api/admin/mar-agent/models',
        async (route) => {
          await modelRead.promise;
          await json(route, { models: [] });
        },
        { times: 1 }
      );
      try {
        await button('刷新').click();
        await expect(button('刷新')).toBeDisabled();
        await expect(button('调整排序')).toBeEnabled();
        await expect(button('添加模型')).toBeEnabled();
        await button('调整排序').click();
        await expect(button('保存排序')).toBeVisible();
      } finally {
        modelRead.resolve();
      }
      await button('取消').click();
      await expect(button('刷新')).toBeEnabled();
      await button('我的模型顺序').click();
      await expect(editor).toBeVisible();
      await editor.getByRole('button', { name: '调整我的顺序' }).click();
      await editor.locator('li').nth(1).getByRole('button').first().click();
      await expect(back).toHaveText('返回');
      await expect(back).toHaveCSS('height', mobile ? '32px' : '26px');
      await expect(back.locator('[data-mar-icon="chevron-left"]')).toBeVisible();
      if (mobile) await page.goBack();
      else {
        const background = await back.evaluate((el) => getComputedStyle(el).backgroundColor);
        await back.hover();
        await expect(back).not.toHaveCSS('background-color', background);
        await back.click();
      }
      await page
        .locator('.mar-message-box')
        .getByRole('button', { name: '取消', exact: true })
        .click();
      await expect(editor).toBeVisible();
      await back.click();
      await button('放弃修改').click();
      await expect(page).toHaveURL(/management=mar-agent-models/);
      await expect(back).toHaveCount(0);
      await page.route('**/api/experimental/apps/organizations', (r) =>
        json(r, {
          managed: [7, 8, 9],
          directory: [
            { id: 8, name: '研发中心', parentOrganizationId: null },
            { id: 9, name: '平台组', parentOrganizationId: 8 },
            { id: 10, name: '外部团队', parentOrganizationId: null }
          ]
        })
      );
      await page.goto('/console?view=management&management=mini-apps');
      await expect(
        page.getByTestId('mini-app-management').getByRole('row').filter({ hasText: 'MAR Theme' })
      ).toBeVisible();
      const appManager = page.getByTestId('mini-app-management');
      const appFilters = appManager.locator('.mar-filter-field > span:first-child');
      const appScope = appManager.getByRole('radiogroup', { name: '管理范围' });
      await expect(appScope.getByRole('radio', { name: '我的应用' })).toBeChecked();
      await expect(appScope.getByRole('radio', { name: '组织应用' })).toBeVisible();
      await expect(appFilters).toHaveText(['应用：', '发布状态：']);
      await expect(
        appManager
          .getByRole('button', { name: '我的应用' })
          .locator('[data-mar-icon="external-link"]')
      ).toBeVisible();
      await capture('manage-apps');
      await appManager.getByRole('button', { name: 'MAR Theme', exact: true }).click();
      const details = page.getByRole('dialog', { name: '应用详情', exact: true });
      await details.getByRole('button', { name: '复制为组织应用' }).click();
      const copy = page.getByRole('dialog', { name: '复制为组织应用' });
      const copyTarget = copy.getByRole('combobox', { name: '归属' });
      await expect(copyTarget).toHaveValue('研发中心');
      await copyTarget.click();
      const picker = page.getByRole('dialog', { name: '归属', exact: true });
      await expect(picker.getByRole('button', { name: '平台组' })).toBeVisible();
      await expect(picker.getByText('个人', { exact: true })).toHaveCount(0);
      await copyTarget.fill('平台');
      await copyTarget.press('Enter');
      await expect(copyTarget).toHaveValue('研发中心 / 平台组');
      await copy.getByRole('button', { name: '取消' }).click();
      await expect(copy).toBeHidden();
      await details.getByText('关闭', { exact: true }).click();
      const destinations = Promise.withResolvers<void>();
      await page.route(
        '**/api/experimental/apps/organizations',
        async (route) => {
          await destinations.promise;
          await json(route, { managed: [], directory: [] });
        },
        { times: 1 }
      );
      const refreshApps = appManager.getByRole('button', { name: '刷新', exact: true });
      const importZip = appManager.getByRole('button', { name: '导入 ZIP', exact: true });
      const importDialog = page.getByRole('dialog', { name: '导入 ZIP' });
      const destination = importDialog.getByRole('combobox', { name: '归属' });
      const submitZip = importDialog.getByRole('button', { name: '导入 ZIP' });
      try {
        await refreshApps.click();
        await expect(refreshApps).toBeDisabled();
        await expect(importZip).toBeEnabled();
        await importZip.click();
        await expect(destination).toHaveValue('个人');
        await destination.click();
        await picker.getByRole('button', { name: '研发中心', expanded: false }).click();
        await expect(picker.getByText('外部团队')).toHaveCount(0);
        await expect(picker.getByRole('button', { name: '平台组' })).toBeVisible();
        await expect(destination).toHaveValue('个人');
        await capture('app-import-browse');
        await picker.getByText('研发中心', { exact: true }).click();
        await expect(destination).toHaveValue('研发中心');
        await destination.click();
        await expect(picker.getByRole('button', { name: '研发中心', pressed: true })).toBeVisible();
        await expect(picker.getByRole('button', { name: '平台组' })).toBeVisible();
        await capture('app-import-parent');
        await destination.fill('平台');
        await picker.getByRole('button', { name: '研发中心 / 平台组' }).click();
        await expect(destination).toHaveValue('研发中心 / 平台组');
        await importDialog.locator('input[type=file]').setInputFiles({
          name: 'draft.zip',
          mimeType: 'application/zip',
          buffer: Buffer.from('draft')
        });
      } finally {
        destinations.resolve();
      }
      await expect(refreshApps).toBeEnabled();
      await expect(appManager.locator('.management-scope')).toHaveCount(0);
      await expect(appFilters).toHaveText(['应用：', '发布状态：']);
      await expect(importDialog.getByText('draft.zip')).toBeVisible();
      await expect(submitZip).toBeDisabled();
      await destination.click();
      await page
        .getByRole('dialog', { name: '归属' })
        .getByRole('button', { name: '个人', exact: true })
        .click();
      await expect(submitZip).toBeEnabled();
      await importDialog.getByRole('button', { name: '取消' }).click();
      const openMyApps = appManager.getByRole('button', { name: '我的应用', exact: true });
      await openMyApps.click();
      await expect(list).toBeVisible();
      await back.click();
      await expect(appManager).toBeVisible();
      await expect(back).toHaveCount(0);
      await openMyApps.click();
      await expect(list).toBeVisible();
      await expect(back).toBeVisible();
      const refreshButton = list.getByRole('button', { name: '刷新', exact: true });
      const padding = await refreshButton.evaluate((el) => getComputedStyle(el).paddingInline);
      await expect(back).toHaveCSS('padding-inline', padding);
      await capture('apps-back');
      if (mobile) {
        await page.setViewportSize({ width: 280, height: 720 });
        const header = page.locator('.workbench-header');
        await expect(back).toBeInViewport();
        expect(await header.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await page.setViewportSize({ width: 390, height: 844 });
      } else {
        await back.hover();
        await page.screenshot({
          path: info.outputPath('desktop-apps-back-hover.png'),
          animations: 'disabled'
        });
      }
      await choose('外观');
      await expect(page.getByRole('heading', { name: '外观', exact: true })).toBeVisible();
      await expect(back).toBeVisible();
      if (mobile) await page.goBack();
      else await back.click();
      await expect(page.getByTestId('mini-app-management')).toBeVisible();
      await expect(back).toHaveCount(0);
      if (!mobile) {
        await openMyApps.click();
        await choose('我的模型顺序');
        await editor.getByRole('button', { name: '调整我的顺序' }).click();
        await editor.locator('li').nth(1).getByRole('button').first().click();
        await openRecent();
        const watchStarted = page.waitForRequest(
          (r) => r.url().includes('/agent-sessions/session-1/watch') && r.method() === 'POST',
          { timeout: 8000 }
        );
        await button('放弃修改').click();
        await watchStarted;
        await expect(page.locator('.conversation-header')).toBeVisible();
        await expect(page).not.toHaveURL(/view=settings/);
        await expect(editor).not.toBeAttached();
        await expect(back).toHaveCount(0);
      }
    });
  });
