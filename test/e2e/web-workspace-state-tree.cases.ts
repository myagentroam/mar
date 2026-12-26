import { sessionWatchSnapshot } from './support/web-workspace-state-fixture.js';
import { selectMobileMode } from './support/mobile-mode.js';
import { mockWorkspaceUploadRelay } from './support/mock-workspace-upload-relay.js';
import { expect, test, type Locator } from '@playwright/test';
import {
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  mockConsoleApi,
  mockEmptyWorkspaceFiles,
  json
} from './support/web-console-api.js';

test('Automations, Settings and Admin resize the shared desktop sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/automations(?:\?.*)?$/, (route) =>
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
  await page.route('**/api/oauth-bindings', (route) => json(route, { bindings: [] }));
  await page.route(/\/api\/resources(?:\?.*)?$/, (route) =>
    json(route, { nodes: [], workspaces: [], page: 1, pageSize: 20, total: 0, hasMore: false })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();

  const rail = page.locator('.activity-rail');
  const sidebar = page.locator('#workbench-secondary-sidebar');
  const handle = page.getByRole('separator', { name: '调整侧栏宽度' });
  const surface = page.locator('.workbench');
  await expect(sidebar).toBeVisible();
  let expectedWidth = (await sidebar.boundingBox())!.width;
  for (const [name, delta] of [
    ['自动化', 35],
    ['设置', 40],
    ['管理', -25]
  ] as const) {
    const entry = rail.getByRole('button', { name, exact: true });
    await entry.click();
    await expect(entry).toHaveAttribute('aria-current', 'page');
    await expect(handle).toBeVisible();
    await expect
      .poll(async () => (await sidebar.boundingBox())!.width)
      .toBeCloseTo(expectedWidth, 0);
    await expect(handle).toHaveAttribute('aria-controls', 'workbench-secondary-sidebar');

    const { x, y, width } = (await handle.boundingBox())!;
    await page.mouse.move(x + width / 2, y + 100);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + delta, y + 100, { steps: 5 });
    expectedWidth += delta;
    await expect
      .poll(async () => (await sidebar.boundingBox())?.width, {
        message: `${name} resizes the shared sidebar`
      })
      .toBeCloseTo(expectedWidth, 0);
    await expect
      .poll(async () => {
        const box = (await sidebar.boundingBox())!;
        return (await surface.boundingBox())!.x - (box.x + box.width);
      })
      .toBeCloseTo(0, 0);
    await page.mouse.up();
    await expect(entry).toHaveAttribute('aria-current', 'page');
  }

  await page.getByRole('button', { name: '收起侧栏' }).click();
  await expect(handle).toBeHidden();
  await page.getByRole('button', { name: '展开侧栏' }).click();
  await expect(handle).toBeVisible();
  await handle.press('ArrowRight');
  expectedWidth += 10;
  await expect(handle).toHaveAttribute('aria-valuenow', String(expectedWidth));
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeCloseTo(expectedWidth, 0);
  await expect(rail.getByRole('button', { name: '管理', exact: true })).toHaveAttribute(
    'aria-current',
    'page'
  );
  await rail.getByRole('button', { name: '工作', exact: true }).click();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeCloseTo(expectedWidth, 0);
  await page.reload();
  await expect(handle).toBeVisible();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeCloseTo(expectedWidth, 0);
});
for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`Workspace sidebar resizing respects boundaries and restores after reload: ${locale}`, async ({
    page
  }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/console');
    await page
      .getByRole('button', { name: locale === 'zh-CN' ? '进入控制台' : 'Open console' })
      .click();
    const tree = page.locator('aside.workspace-tree');
    await tree.getByRole('button', { name: /node-1/ }).click();
    await tree.getByRole('button', { name: 'project', exact: true }).click();
    const treeHandle = page.getByRole('separator', {
      name: locale === 'zh-CN' ? '调整侧栏宽度' : 'Resize sidebar'
    });
    const asideHandle = page.getByRole('separator', {
      name: locale === 'zh-CN' ? '调整工作区侧栏宽度' : 'Resize workspace aside'
    });
    const aside = page.locator('.workbench-aside');
    await expect(asideHandle).toBeVisible();
    await expect(aside).toHaveCSS('width', '320px');
    const initialTree = (await tree.boundingBox())!.width;
    const initialAside = (await aside.boundingBox())!.width;
    await treeHandle.evaluate((element) => {
      element.addEventListener('pointermove', () => {
        requestAnimationFrame(() => {
          const treeBox = document.querySelector('aside.workspace-tree')!.getBoundingClientRect();
          const treeRight = treeBox.right;
          const box = element.getBoundingClientRect();
          const line = box.left + parseFloat(getComputedStyle(element, '::before').left);
          const sample = {
            headerGap:
              document.querySelector('.workbench-header')!.getBoundingClientRect().left - treeRight,
            surfaceGap:
              document.querySelector('.workbench')!.getBoundingClientRect().left - treeRight,
            lineGap: line - (treeRight - 1),
            topGap: box.top - treeBox.top,
            bottomGap: box.bottom - treeBox.bottom
          };
          const samples = JSON.parse(
            element.getAttribute('data-test-alignment') ?? '[]'
          ) as (typeof sample)[];
          element.setAttribute(
            'data-test-alignment',
            JSON.stringify([...samples, sample].slice(-32))
          );
        });
      });
    });
    for (const [handle, delta] of [
      [treeHandle, 65],
      [asideHandle, -100]
    ] as const) {
      const box = (await handle.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + delta, box.y + 100, { steps: 8 });
      if (handle === treeHandle) {
        const x = box.x + box.width / 2 + delta;
        await page.mouse.move(x, 20, { steps: 4 });
        await page.mouse.move(x, 1040, { steps: 4 });
        const samples = await handle.evaluate(async (element) => {
          await new Promise(requestAnimationFrame);
          return JSON.parse(element.getAttribute('data-test-alignment') ?? '[]') as {
            headerGap: number;
            surfaceGap: number;
            lineGap: number;
            topGap: number;
            bottomGap: number;
          }[];
        });
        expect(samples.length).toBeGreaterThan(0);
        expect(
          Math.max(...samples.map((sample) => Math.abs(sample.headerGap)))
        ).toBeLessThanOrEqual(0.5);
        for (const sample of samples) {
          expect(Math.abs(sample.headerGap)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(sample.surfaceGap)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(sample.lineGap)).toBeLessThanOrEqual(0.5);
          expect(sample.topGap).toBe(0);
          expect(sample.bottomGap).toBe(0);
        }
        if (locale === 'zh-CN') {
          await page.screenshot({ path: test.info().outputPath('sidebar-divider.png') });
        }
      }
      await page.mouse.up();
    }
    await expect
      .poll(async () => (await tree.boundingBox())!.width)
      .toBeCloseTo(initialTree + 65, 0);
    await expect
      .poll(async () => (await aside.boundingBox())!.width)
      .toBeCloseTo(initialAside + 100, 0);
    const saved = await page.evaluate(() => localStorage.getItem('mar.workbench.panel-widths.v1'));
    await page.reload();
    await expect(asideHandle).toBeVisible();
    await expect
      .poll(async () => (await tree.boundingBox())!.width)
      .toBeCloseTo(initialTree + 65, 0);
    await expect
      .poll(async () => (await aside.boundingBox())!.width)
      .toBeCloseTo(initialAside + 100, 0);
    for (const [handle, target, initial] of [
      [treeHandle, tree, initialTree + 65],
      [asideHandle, aside, initialAside + 100]
    ] as const) {
      await expect(handle).toHaveAttribute('tabindex', '0');
      await handle.evaluate((element) => {
        element.addEventListener(
          'pointerdown',
          (event) => {
            element.setAttribute('data-test-pointer', String((event as PointerEvent).pointerId));
          },
          { once: true }
        );
      });
      const box = (await handle.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 100);
      await page.mouse.down();
      await expect(handle).toHaveClass(/dragging/);
      await page.mouse.move(box.x + box.width / 2, box.y + 101);
      await handle.evaluate((element) => {
        element.releasePointerCapture(Number(element.getAttribute('data-test-pointer')));
        element.removeAttribute('data-test-pointer');
      });
      await page.mouse.move(box.x + 70, box.y + 100);
      await expect(handle).not.toHaveClass(/dragging/);
      await page.mouse.up();
      await expect.poll(async () => (await target.boundingBox())!.width).toBeCloseTo(initial, 0);
    }
    for (const [handle, target, min, max, direction] of [
      [treeHandle, tree, 211, 411, 1],
      [asideHandle, aside, 275, 600, -1]
    ] as const) {
      const dragTo = async (x: number) => {
        const box = (await handle.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + 100);
        await page.mouse.down();
        await page.mouse.move(x, box.y + 100, { steps: 8 });
        await page.mouse.up();
      };
      await dragTo(direction === 1 ? 0 : 1919);
      await expect.poll(async () => (await target.boundingBox())!.width).toBe(min);
      await dragTo(direction === 1 ? 1919 : 0);
      await expect.poll(async () => (await target.boundingBox())!.width).toBe(max);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect
      .poll(async () => (await page.locator('.conversation-panel').boundingBox())!.width)
      .toBeGreaterThanOrEqual(359);
    await page.setViewportSize({ width: 1000, height: 900 });
    await expect(asideHandle).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(treeHandle).toBeHidden();
    await expect(page.locator('.workbench')).toHaveClass(/compact/);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page
      .getByRole('button', { name: locale === 'zh-CN' ? '展开侧栏' : 'Expand sidebar' })
      .click();
    await expect.poll(async () => (await tree.boundingBox())!.width).toBe(411);
    await expect.poll(async () => (await aside.boundingBox())!.width).toBe(600);
    expect(saved).not.toBeNull();
    await page.evaluate(() => localStorage.setItem('mar.workbench.panel-widths.v1', '{'));
    await page.reload();
    await expect(asideHandle).toBeVisible();
    await expect.poll(async () => (await tree.boundingBox())!.width).toBe(initialTree);
    await expect.poll(async () => (await aside.boundingBox())!.width).toBe(initialAside);
  });
}
test('Resource-tree whitespace and Node context menus refresh Workspaces added by other users', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let nodesRequestCount = 0;
  let workspacesRequestCount = 0;
  await page.route('**/api/nodes', (route) => {
    nodesRequestCount += 1;
    return json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '共享节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {}
        }
      ]
    });
  });
  await page.route('**/api/workspaces?nodeId=node-1', (route) => {
    workspacesRequestCount += 1;
    return json(route, {
      workspaces: [
        { id: 'workspace-1', displayName: '原有工作区', path: '/project', kind: 'DIRECTORY' },
        ...(workspacesRequestCount > 1
          ? [{ id: 'workspace-2', displayName: '新增工作区', path: '/new', kind: 'DIRECTORY' }]
          : [])
      ]
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const tree = page.locator('aside.workspace-tree');
  await tree.getByRole('button', { name: '共享节点', exact: true }).click();
  await expect(tree.getByRole('button', { name: '原有工作区', exact: true })).toBeVisible();

  await tree.getByRole('button', { name: '共享节点', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '刷新工作区' }).click();
  await expect(tree.getByRole('button', { name: '新增工作区', exact: true })).toBeVisible();
  expect(nodesRequestCount).toBe(1);

  const bounds = (await tree.boundingBox())!;
  const refresh = page.getByRole('menuitem', { name: '刷新工作区' });
  const menu = page.getByRole('menu').filter({ has: refresh });
  for (const point of [
    { x: bounds.x + 30, y: bounds.y + 350 },
    { x: bounds.x + 60, y: bounds.y + 450 }
  ]) {
    await page.mouse.click(point.x, point.y, { button: 'right' });
    await expect(menu).toBeVisible();
    await expect(async () => {
      const menuBounds = (await menu.boundingBox())!;
      expect(Math.abs(menuBounds.x - point.x)).toBeLessThan(12);
      expect(Math.abs(menuBounds.y - point.y)).toBeLessThan(12);
    }).toPass({ timeout: 3_000 });
  }
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(tree).toBeFocused();

  await page.mouse.click(bounds.x + 60, bounds.y + 450, { button: 'right' });
  await expect(menu).toBeVisible();
  await tree.getByRole('button', { name: '共享节点', exact: true }).click({ button: 'right' });
  await expect(menu).toHaveCount(1);
  await expect(menu.getByRole('menuitem', { name: '节点详情', exact: true })).toBeVisible();
  await page.mouse.click(bounds.x + 60, bounds.y + 450);

  const bottom = bounds.y + bounds.height - 5;
  await page.mouse.click(bounds.x + 60, bottom, { button: 'right' });
  await expect(async () => {
    const menuBounds = (await menu.boundingBox())!;
    expect(Math.abs(menuBounds.y + menuBounds.height - bottom)).toBeLessThan(12);
  }).toPass({ timeout: 3_000 });
  await refresh.click();
  await expect.poll(() => nodesRequestCount).toBe(2);
  await expect.poll(() => workspacesRequestCount).toBe(3);
});
test('Work resource trees support local filtering and desktop and mobile sidebar scrolling', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/nodes$/, (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '前端节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: { codex: { available: true, version: '0.146' } }
        },
        {
          id: 'node-2',
          displayName: '运维节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: { codex: { available: true, version: '0.146' } }
        },
        {
          id: 'node-3',
          displayName: '127.0.0.1',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: { codex: { available: true, version: '0.146' } }
        }
      ]
    })
  );
  await page.route('**/api/nodes/node-2/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        git: { available: true, reasonCode: null, supportsHistory: true },
        terminal: {
          available: true,
          reasonCode: null,
          supportsReplay: true,
          supportsTakeover: true,
          profiles: [{ id: 'default', label: 'Default shell', isDefault: true }]
        }
      }
    })
  );
  await page.route(/\/api\/runner-profiles\?.*\bnodeId=node-2(?:&|$)/, (route) =>
    json(route, { profiles: [] })
  );
  let workspaceRequests = 0;
  await page.route('**/api/workspaces?nodeId=node-1', (route) => {
    workspaceRequests += 1;
    return json(route, {
      workspaces: [
        {
          id: 'workspace-console',
          displayName: '控制台',
          path: '/srv/frontend/console',
          kind: 'DIRECTORY',
          groupName: '产品'
        },
        {
          id: 'workspace-assets',
          displayName: '素材',
          path: '/srv/frontend/assets',
          kind: 'DIRECTORY',
          groupName: null
        }
      ]
    });
  });
  await page.route('**/api/workspaces?nodeId=node-2', (route) => {
    workspaceRequests += 1;
    return json(route, {
      workspaces: [
        {
          id: 'workspace-runbooks',
          displayName: '运行手册',
          path: '/srv/operations/runbooks',
          kind: 'DIRECTORY',
          groupName: '运维'
        }
      ]
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const tree = page.locator('.workspace-tree');
  await expect(tree.getByRole('button', { name: '127.0.0.1', exact: true })).toBeVisible();
  await tree.getByRole('button', { name: '前端节点', exact: true }).click();
  await expect(tree.getByRole('button', { name: '素材', exact: true })).toBeVisible();
  await expect(
    tree.getByRole('button', { name: '展开工作区分组 产品', exact: true })
  ).toBeVisible();
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toHaveCount(0);
  const frontendTreeItem = tree.locator('.node-tree > li').filter({
    has: page.getByRole('button', { name: '前端节点', exact: true })
  });
  const firstLevelEntries = frontendTreeItem.locator(':scope > .workspace-branches > li');
  await expect(firstLevelEntries).toHaveCount(2);
  await expect(firstLevelEntries.nth(0)).toHaveClass(/workspace-group/);
  await expect(
    firstLevelEntries.nth(1).getByRole('button', { name: '素材', exact: true })
  ).toBeVisible();
  const productGroup = firstLevelEntries.nth(0);
  await expect(productGroup).toHaveCSS('display', 'block');
  await productGroup.getByRole('button', { name: '展开工作区分组 产品', exact: true }).click();
  const consoleWorkspace = productGroup.getByRole('button', { name: '控制台', exact: true });
  await expect(consoleWorkspace).toBeVisible();
  const [groupBox, workspaceBox, workspaceRowBox, groupIconBox, workspaceLabelBox, assetsBox] =
    await Promise.all([
      productGroup.getByRole('button', { name: /工作区分组 产品$/ }).boundingBox(),
      consoleWorkspace.boundingBox(),
      productGroup.locator('.workspace-group-branches > li').boundingBox(),
      productGroup.locator('.workspace-group-toggle .tree-type-icon').boundingBox(),
      consoleWorkspace.locator('.workspace-branch-content > span').boundingBox(),
      firstLevelEntries.nth(1).locator('.workspace-branch-content > span').boundingBox()
    ]);
  if (
    groupBox === null ||
    workspaceBox === null ||
    workspaceRowBox === null ||
    groupIconBox === null ||
    workspaceLabelBox === null ||
    assetsBox === null
  )
    throw new Error('WORKSPACE_GROUP_LAYOUT_MISSING');
  expect(workspaceBox.y).toBeGreaterThan(groupBox.y);
  expect(workspaceRowBox.x).toBe(groupBox.x);
  expect(workspaceRowBox.width).toBe(groupBox.width);
  expect(workspaceBox.x).toBe(workspaceRowBox.x + 36);
  expect(Math.abs(assetsBox.x - groupIconBox.x)).toBeLessThanOrEqual(1);
  expect(workspaceLabelBox.x - assetsBox.x).toBe(16);
  await expect(frontendTreeItem.locator('.tree-node-icon .tree-type-icon')).toBeVisible();
  await expect(productGroup.locator('.workspace-group-toggle .tree-type-icon')).toBeVisible();
  await expect(tree.locator('.workspace-branch-button .tree-type-icon')).toHaveCount(0);
  await expect(productGroup.locator('.workspace-group-toggle')).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await page.mouse.move(800, 500);
  for (const theme of ['daylight', 'dark']) {
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    await tree.screenshot({ path: test.info().outputPath(`workspace-tree-${theme}.png`) });
  }
  await page.evaluate(() => (document.documentElement.dataset.theme = 'daylight'));
  await tree.getByRole('button', { name: '运维节点', exact: true }).click();
  await expect(
    tree.getByRole('button', { name: '展开工作区分组 运维', exact: true })
  ).toBeVisible();
  await tree.getByRole('button', { name: '展开工作区分组 运维', exact: true }).click();
  await expect(tree.getByRole('button', { name: '运行手册', exact: true })).toBeVisible();
  expect(workspaceRequests).toBe(2);

  const filter = tree.getByRole('textbox', { name: '搜索节点和工作区' });
  await filter.fill('console');
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '运维节点', exact: true })).toHaveCount(0);

  await filter.fill('运维');
  await expect(tree.getByRole('button', { name: '运维节点', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '运行手册', exact: true })).toBeVisible();

  await filter.fill('前端');
  await expect(tree.getByRole('button', { name: '前端节点', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toHaveCount(0);
  await expect(tree.getByRole('button', { name: '素材', exact: true })).toHaveCount(0);

  await filter.fill('127');
  await expect(tree.getByRole('button', { name: '127.0.0.1', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toHaveCount(0);
  await expect(tree.getByRole('button', { name: '运行手册', exact: true })).toHaveCount(0);

  await filter.fill('/srv/frontend');
  await expect(tree.getByRole('button', { name: '前端节点', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '控制台', exact: true })).toBeVisible();

  await filter.fill('not-found');
  await expect(tree.getByText('没有匹配的节点或工作区。', { exact: true })).toBeVisible();
  await filter.fill('');
  await expect(tree.getByRole('button', { name: '前端节点', exact: true })).toBeVisible();
  await expect(tree.getByRole('button', { name: '运维节点', exact: true })).toBeVisible();
  expect(workspaceRequests).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await selectMobileMode(page, '工作');
  await expect(tree).toBeVisible();
  const mobileGroupToggle = productGroup.locator('.workspace-group-toggle');
  if ((await mobileGroupToggle.getAttribute('aria-expanded')) === 'false')
    await mobileGroupToggle.click();
  for (const control of [
    frontendTreeItem.locator('.node-expand-button'),
    mobileGroupToggle,
    consoleWorkspace
  ]) {
    await expect(control).toBeVisible();
    const bounds = await control.boundingBox();
    expect(bounds?.height).toBeGreaterThanOrEqual(30);
  }
  const mobileOffsets = await frontendTreeItem.evaluate((element) => {
    const left = element.getBoundingClientRect().left;
    const offset = (selector: string) => {
      const target = element.querySelector(selector);
      if (!target) throw new Error(`WORKSPACE_TREE_LAYOUT_MISSING: ${selector}`);
      return target.getBoundingClientRect().left - left;
    };
    return {
      nodeIcon: offset('.tree-node-icon'),
      groupIcon: offset('.workspace-group-toggle .tree-type-icon'),
      workspace: offset(
        ':scope > .workspace-branches > li:not(.workspace-group) .workspace-branch-content'
      ),
      groupedWorkspace: offset('.workspace-group-branches .workspace-branch-content')
    };
  });
  expect(mobileOffsets).toEqual({
    nodeIcon: 26,
    groupIcon: 42,
    workspace: 42,
    groupedWorkspace: 58
  });
  await expect
    .poll(() =>
      frontendTreeItem.evaluate((element) => {
        const gap = (arrowSelector: string, iconSelector: string) => {
          const arrow = element.querySelector(arrowSelector)?.getBoundingClientRect();
          const icon = element.querySelector(iconSelector)?.getBoundingClientRect();
          if (!arrow || !icon) throw new Error('WORKSPACE_TREE_ICON_LAYOUT_MISSING');
          return icon.left - arrow.right;
        };
        return {
          node: gap('.node-expand-button .tree-chevron', '.tree-node-icon'),
          group: gap(
            '.workspace-group-toggle .tree-chevron',
            '.workspace-group-toggle .tree-type-icon'
          )
        };
      })
    )
    .toEqual({ node: 4, group: 4 });
  await tree.screenshot({ path: test.info().outputPath('workspace-tree-mobile.png') });

  for (const viewport of [
    { width: 390, height: 240 },
    { width: 1280, height: 240 }
  ]) {
    await page.setViewportSize(viewport);
    if (viewport.width > 767) {
      await page.getByRole('button', { name: '展开侧栏' }).click();
    }
    const scroller = tree.locator('.work-tree-scroll');
    await expect(scroller).toHaveCSS('overflow-y', 'auto');
    await expect
      .poll(() => scroller.evaluate((element) => element.getBoundingClientRect().width))
      .toBeGreaterThan(200);
    expect(
      await scroller.evaluate((element) => element.scrollHeight - element.clientHeight)
    ).toBeGreaterThan(0);
    await scroller.evaluate((element) => (element.scrollTop = 0));
    const bounds = await scroller.boundingBox();
    if (!bounds) throw new Error('WORKSPACE_TREE_SCROLL_TARGET_MISSING');
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    if (viewport.width <= 767 && page.context().browser()?.browserType().name() === 'chromium') {
      await scroller.evaluate((element) => (element.scrollTop = 0));
      const client = await page.context().newCDPSession(page);
      try {
        await client.send('Emulation.setTouchEmulationEnabled', { enabled: true });
        const x = Math.round(bounds.x + bounds.width / 2);
        const y = Math.round(bounds.y + bounds.height * 0.75);
        await client.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x, y }]
        });
        for (let step = 1; step <= 5; step++) {
          await client.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x, y: y - step * 18 }]
          });
          await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          );
        }
        await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await expect
          .poll(() => scroller.evaluate((element) => element.scrollTop))
          .toBeGreaterThan(0);
      } finally {
        await client.send('Emulation.setTouchEmulationEnabled', { enabled: false });
        await client.detach();
      }
    }
  }
});
test('Workspace group moves and drags use Workspace-registration permission', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/nodes$/, (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '可分组节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          manageable: false,
          workspaceCreatable: true,
          capabilities: { codex: { available: true, version: '0.146' } }
        }
      ]
    })
  );
  const groupNames = new Map<string, string | null>([
    ['workspace-new', null],
    ['workspace-ungrouped', null],
    ['workspace-ungrouped-target', null],
    ['workspace-existing', '已有分组']
  ]);
  const updates: Array<{ readonly workspaceId: string; readonly groupName: string | null }> = [];
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        {
          id: 'workspace-new',
          displayName: '待分组工作区',
          path: '/srv/new',
          kind: 'DIRECTORY',
          groupName: groupNames.get('workspace-new')
        },
        {
          id: 'workspace-ungrouped',
          displayName: '未分组工作区',
          path: '/srv/ungrouped',
          kind: 'DIRECTORY',
          manageable: false,
          groupName: groupNames.get('workspace-ungrouped')
        },
        {
          id: 'workspace-ungrouped-target',
          displayName: '未分组目标工作区',
          path: '/srv/ungrouped-target',
          kind: 'DIRECTORY',
          manageable: true,
          groupName: groupNames.get('workspace-ungrouped-target')
        },
        {
          id: 'workspace-existing',
          displayName: '已有分组工作区',
          path: '/srv/existing',
          kind: 'DIRECTORY',
          groupName: groupNames.get('workspace-existing')
        }
      ]
    })
  );
  const removals: string[] = [];
  await page.route(
    /\/api\/workspaces\/(workspace-new|workspace-ungrouped|workspace-ungrouped-target|workspace-existing)\?nodeId=node-1$/,
    (route) => {
      const workspaceId = new URL(route.request().url()).pathname.split('/').at(-1)!;
      if (route.request().method() === 'DELETE') {
        removals.push(workspaceId);
        return json(route, {});
      }
      if (route.request().method() !== 'PATCH') return route.fulfill({ status: 405 });
      const body = JSON.parse(route.request().postData() ?? '{}') as {
        readonly groupName?: string | null;
      };
      if (!('groupName' in body)) return route.fulfill({ status: 400 });
      const groupName = body.groupName ?? null;
      groupNames.set(workspaceId, groupName);
      updates.push({ workspaceId, groupName });
      return json(route, { groupName });
    }
  );

  const drag = async (source: Locator, target: Locator) => {
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    await source.dispatchEvent('dragstart', { dataTransfer });
    await target.dispatchEvent('drop', { dataTransfer });
    await source.dispatchEvent('dragend', { dataTransfer });
  };

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: '可分组节点', exact: true }).click();
  const newWorkspaceRow = tree
    .getByRole('button', { name: '待分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await newWorkspaceRow.hover();
  await newWorkspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await page.getByRole('menuitem', { name: '移动到分组' }).click();
  const moveGroupDialog = page.getByRole('dialog', { name: '移动到分组' });
  await moveGroupDialog.getByRole('combobox', { name: '工作区分组' }).click();
  await page.getByRole('listbox').getByRole('option', { name: '已有分组', exact: true }).click();
  await moveGroupDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect
    .poll(() => updates)
    .toEqual([{ workspaceId: 'workspace-new', groupName: '已有分组' }]);

  const ungroupedWorkspaceRow = tree
    .getByRole('button', { name: '未分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await ungroupedWorkspaceRow.hover();
  await ungroupedWorkspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await expect(page.getByRole('menuitem', { name: '移除工作区' })).toBeDisabled();
  await page.getByRole('menuitem', { name: '移动到分组' }).click();
  const groupInput = moveGroupDialog.getByRole('combobox', { name: '工作区分组' });
  await groupInput.fill('a'.repeat(129));
  await groupInput.press('Enter');
  const groupError = moveGroupDialog.getByRole('alert');
  await expect(groupError).toBeVisible();
  await expect(groupError).toHaveCSS('margin-top', '6px');
  await expect(groupInput).toHaveAttribute('aria-invalid', 'true');
  await expect(moveGroupDialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await page.screenshot({
    path: testInfo.outputPath('group-validation.png'),
    animations: 'disabled'
  });
  await groupInput.fill('新分组');
  await moveGroupDialog.getByRole('combobox', { name: '工作区分组' }).press('Enter');
  await moveGroupDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect
    .poll(() => updates)
    .toContainEqual({
      workspaceId: 'workspace-ungrouped',
      groupName: '新分组'
    });
  await expect(
    tree.getByRole('button', { name: '展开工作区分组 新分组', exact: true })
  ).toBeVisible();

  await tree.getByRole('button', { name: '展开工作区分组 已有分组', exact: true }).click();
  const existingWorkspaceRow = tree
    .getByRole('button', { name: '已有分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await existingWorkspaceRow.hover();
  await existingWorkspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await page.getByRole('menuitem', { name: '移动到分组' }).click();
  const clearGroup = moveGroupDialog.getByRole('button', { name: '清空', exact: true });
  await groupInput.hover();
  await expect(clearGroup).toBeVisible();
  await expect(clearGroup).toHaveCSS('opacity', '1');
  await clearGroup.click();
  await moveGroupDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect
    .poll(() => updates)
    .toContainEqual({
      workspaceId: 'workspace-existing',
      groupName: null
    });

  const existingGroup = tree.getByRole('button', {
    name: '收起工作区分组 已有分组',
    exact: true
  });
  const groupedNewWorkspaceRow = tree
    .getByRole('button', { name: '待分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await tree.getByRole('button', { name: '展开工作区分组 新分组', exact: true }).click();
  const newlyGroupedWorkspaceRow = tree
    .getByRole('button', { name: '未分组工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  const ungroupedTargetWorkspaceRow = tree
    .getByRole('button', { name: '未分组目标工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  await drag(newlyGroupedWorkspaceRow, existingGroup);
  await expect
    .poll(() => updates)
    .toContainEqual({
      workspaceId: 'workspace-ungrouped',
      groupName: '已有分组'
    });

  await drag(groupedNewWorkspaceRow, ungroupedTargetWorkspaceRow);
  await expect
    .poll(() => updates)
    .toContainEqual({
      workspaceId: 'workspace-new',
      groupName: null
    });

  await ungroupedTargetWorkspaceRow.hover();
  await ungroupedTargetWorkspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await expect(page.getByRole('menuitem', { name: '移除工作区' })).toBeEnabled();
  await page.getByRole('menuitem', { name: '移除工作区' }).click();
  const removeDialog = page.getByRole('dialog', { name: '移除工作区' });
  await removeDialog.getByRole('button', { name: '移除工作区', exact: true }).click();
  await expect.poll(() => removals).toEqual(['workspace-ungrouped-target']);

  await tree.getByRole('button', { name: '未分组工作区', exact: true }).click();
  await page.getByRole('button', { name: '更多工作区操作' }).click();
  const menu = page.getByRole('menu', { name: '更多工作区操作' });
  await expect(menu.getByRole('menuitem', { name: '重命名' })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: /上移|下移|移除工作区/ })).toHaveCount(0);
  await menu.getByRole('menuitem', { name: '移动到分组' }).click();
  await groupInput.hover();
  await clearGroup.click();
  await moveGroupDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect
    .poll(() => updates.at(-1))
    .toEqual({ workspaceId: 'workspace-ungrouped', groupName: null });
});
test('Work resource trees do not substitute Workspace-management permission for grouping permission', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/nodes$/, (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '只可管理节点',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          manageable: true,
          workspaceCreatable: false,
          capabilities: { codex: { available: true, version: '0.146' } }
        }
      ]
    })
  );
  await page.route('**/api/connectors/nodes/node-1/workspaces/workspace-1/overrides', (route) =>
    json(route, { overrides: [] })
  );
  await page.route('**/api/workspaces/workspace-1/git-policy?nodeId=node-1', (route) =>
    json(route, { preserveGitConfig: false })
  );
  const changes: string[] = [];
  await page.route('**/api/workspaces/workspace-1?nodeId=node-1', (route) => {
    changes.push(route.request().method());
    return route.fulfill({ status: 403 });
  });
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        {
          id: 'workspace-1',
          displayName: '受限工作区',
          path: '/srv/restricted',
          manageable: true,
          kind: 'DIRECTORY'
        },
        {
          id: 'workspace-2',
          displayName: 'Target',
          path: '/srv/target',
          kind: 'DIRECTORY',
          groupName: 'Restricted'
        }
      ]
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: '只可管理节点', exact: true }).click();
  const workspaceRow = tree
    .getByRole('button', { name: '受限工作区', exact: true })
    .locator('xpath=ancestor::li[1]');
  // Local reordering remains available, but cannot move a workspace across groups.
  const group = tree.getByRole('button', { name: '展开工作区分组 Restricted', exact: true });
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await workspaceRow.dispatchEvent('dragstart', { dataTransfer });
  await group.dispatchEvent('dragover', { dataTransfer });
  await expect(group.locator('..')).not.toHaveClass(/drop-target/);
  await group.dispatchEvent('drop', { dataTransfer });
  await workspaceRow.dispatchEvent('dragend', { dataTransfer });
  await workspaceRow.hover();
  await workspaceRow.getByRole('button', { name: '工作区操作' }).click();
  await expect(page.getByRole('menuitem', { name: '移动到分组' })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: '移除工作区' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await workspaceRow.getByRole('button', { name: '受限工作区', exact: true }).click();
  const more = page.getByRole('button', { name: '更多工作区操作' });
  await more.click();
  await expect(page.getByRole('menuitem', { name: '移动到分组' })).toBeDisabled();
  await page.getByRole('menuitem', { name: '重命名' }).click();
  const rename = page.getByRole('dialog', { name: '重命名工作区' });
  await expect(rename.getByRole('textbox')).toHaveValue('受限工作区');
  await rename.getByRole('button', { name: '取消' }).click();
  await more.click();
  await page.getByRole('menuitem', { name: '工作区详情' }).click();
  await expect(page.getByRole('dialog', { name: '工作区详情' })).toContainText('/srv/restricted');
  expect(changes).toEqual([]);
});
test('Reload restores Workspace Tabs and valid sessions, and defaults to a new draft otherwise', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockEmptyWorkspaceFiles(page, ['workspace-1', 'workspace-2']);
  await page.route(/\/api\/workspaces\/workspace-2\/changes(?:\?.*)?$/, (route) =>
    json(route, { changes: [] })
  );
  const sessions = [1, 2].map((index) => ({
    id: `session-${index}`,
    workspaceId: `workspace-${index}`,
    runner: 'codex',
    externalSessionId: `native-${index}`,
    customTitle: `持久化会话 ${index}`,
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  }));
  let empty = false;
  let holdSessionOne = false;
  let heldRequests = 0;
  let sessionTwoReads = 0;
  let releaseSessionOne!: () => void;
  const delayedSessionOne = new Promise<void>((resolve) => {
    releaseSessionOne = resolve;
  });
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'DIRECTORY' },
        { id: 'workspace-2', path: '/another-project', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) => {
    const workspaceId = new URL(route.request().url()).searchParams.get('workspaceId');
    return json(route, {
      sessions: empty ? [] : sessions.filter((session) => session.workspaceId === workspaceId),
      nextCursor: null
    });
  });
  await page.route(/\/api\/workspaces\/workspace-[12]\/watch$/, (route) => {
    const workspaceId = route
      .request()
      .url()
      .match(/workspaces\/(workspace-\d+)\/watch$/)?.[1];
    return fulfillMockWorkspaceWatch(
      page,
      route,
      empty ? undefined : sessions.find((session) => session.workspaceId === workspaceId),
      'DIRECTORY'
    );
  });
  await page.route(/\/api\/agent-sessions\/[^/?]+\?nodeId=node-1$/, async (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/').at(-1);
    if (sessionId === 'session-2') sessionTwoReads++;
    if (holdSessionOne && sessionId === 'session-1') {
      heldRequests += 1;
      await delayedSessionOne;
    }
    const session = empty ? undefined : sessions.find((session) => session.id === sessionId);
    return session === undefined
      ? route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'SESSION_NOT_FOUND' })
        })
      : json(route, { session });
  });
  await page.route(/\/api\/agent-sessions\/session-[12]\/watch(?:\?.*)?$/, (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/').at(-2);
    const session = sessions.find((session) => session.id === sessionId)!;
    return fulfillMockSessionWatch(
      page,
      route,
      session,
      sessionWatchSnapshot(session, `恢复内容 ${session.id}`)
    );
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await page.locator('.session-link').filter({ hasText: '持久化会话 1' }).click();
  await expect(page.getByText('恢复内容 session-1', { exact: true })).toBeVisible();
  await page.locator('.workspace-tree').getByRole('button', { name: 'another-project' }).click();
  await page.locator('.session-link').filter({ hasText: '持久化会话 2' }).click();
  await expect(page.getByText('恢复内容 session-2', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]').map(
          (tab: { workspaceId: string; selectedSessionId?: string }) => [
            tab.workspaceId,
            tab.selectedSessionId
          ]
        )
      )
    )
    .toEqual([
      ['workspace-2', 'session-2'],
      ['workspace-1', 'session-1']
    ]);

  sessionTwoReads = 0;
  await test.step('Hold and fail the first Node read without showing the welcome page or losing saved tabs', async () => {
    let releaseNodes!: () => void;
    const delayedNodes = new Promise<void>((resolve) => {
      releaseNodes = resolve;
    });
    await page.route(
      '**/api/nodes',
      async (route) => {
        await delayedNodes;
        await route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } });
      },
      { times: 1 }
    );
    try {
      await page.reload();
      await expect(page.getByRole('progressbar', { name: '正在恢复工作台' })).toBeVisible();
      await expect(page.getByRole('heading', { name: '选择一个工作区' })).toHaveCount(0);
      await expect(page.locator('.workspace-tab')).toHaveCount(0);
      await page.keyboard.press('Alt+Shift+W');
      await page.screenshot({ path: testInfo.outputPath('workspace-restoring.png') });
      await page.route('**/api/conversation-templates', (route) => json(route, { templates: [] }));
      await page.route(/\/api\/conversations\?limit=20$/, (route) =>
        json(route, { items: [], nextCursor: null })
      );
      await page.getByRole('radio', { name: '对话', exact: true }).check();
      await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
      await expect(page).toHaveURL(/view=conversations/);
      await page.locator('[data-tab-id=chat] .tab-close').click();
      await expect(page.getByRole('progressbar', { name: '正在恢复工作台' })).toBeVisible();
    } finally {
      releaseNodes();
    }
    await expect(
      page.getByText('暂时无法加载节点列表，已打开的工作区标签仍会保留。')
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: '选择一个工作区' })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('workspace-retry.png') });
    await page.getByRole('button', { name: '重试', exact: true }).click();
  });
  await expect(page.locator('.workspace-tab')).toHaveCount(2);
  await expect(page.getByText('恢复内容 session-2', { exact: true })).toBeVisible();
  expect(sessionTwoReads).toBe(1);
  await expect(page.getByRole('tab', { name: /^another-project\b/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.screenshot({ path: testInfo.outputPath('workspace-restored.png') });
  holdSessionOne = true;
  try {
    await page.getByRole('tab', { name: /^project\b/ }).click();
    await expect.poll(() => heldRequests).toBe(1);
    await expect(page.locator('.conversation-panel textarea')).toBeEditable();
    await expect(page.locator('.conversation-panel textarea')).not.toBeFocused();
    await page.getByRole('tab', { name: /^another-project\b/ }).click();
    await expect(page.getByText('恢复内容 session-2', { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
              .sessionId
        )
      )
      .toBe('session-2');
    await page.getByRole('tab', { name: /^project\b/ }).click();
    await expect.poll(() => heldRequests).toBe(2);
  } finally {
    holdSessionOne = false;
    releaseSessionOne();
  }
  await expect(page.getByText('恢复内容 session-1', { exact: true })).toBeVisible();

  const composer = page.locator('.conversation-panel textarea');
  async function useDraftDuringRestore(useDraft: () => Promise<void>) {
    let releaseLookup!: () => void;
    const delayedLookup = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    await page.route(
      '**/api/agent-sessions/session-1?nodeId=node-1',
      async (route) => {
        await delayedLookup;
        await json(route, { session: sessions[0] });
      },
      { times: 1 }
    );
    try {
      const lookup = page.waitForRequest('**/api/agent-sessions/session-1?nodeId=node-1');
      const response = page.waitForResponse('**/api/agent-sessions/session-1?nodeId=node-1');
      await page.reload();
      await lookup;
      await useDraft();
      releaseLookup();
      await response;
    } finally {
      releaseLookup();
    }
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
              .sessionId
        )
      )
      .toBeUndefined();
    await expect(page.locator('.session-link.selected')).toHaveCount(0);
  }

  await test.step('Editing the draft takes priority over a pending restore', async () => {
    await useDraftDuringRestore(() => composer.fill('Start here, not in history'));
    await expect(composer).toHaveValue('Start here, not in history');
    await composer.clear();
    await page.locator('.session-link').filter({ hasText: '持久化会话 1' }).click();
    await expect(page.getByText('恢复内容 session-1', { exact: true })).toBeVisible();
  });

  await test.step('An attachment-only draft survives a pending restore and starts a new session', async () => {
    let attachmentId: string | undefined;
    let finishUpload!: () => void;
    const pendingUpload = new Promise<void>((resolve) => (finishUpload = resolve));
    await mockWorkspaceUploadRelay(page, {
      beforeBody: () => pendingUpload,
      received: (upload, body) => {
        attachmentId = upload.composerAttachment?.id;
        expect(body).toEqual(Buffer.from('draft'));
      }
    });
    const created = {
      ...sessions[0]!,
      id: 'attachment-session',
      externalSessionId: 'attachment-session',
      customTitle: 'Attachment draft'
    };
    await page.route('**/api/agent-sessions/start', (route) =>
      json(route, {
        session: created,
        run: {
          id: 'attachment-run',
          sessionId: created.id,
          workspaceId: created.workspaceId,
          status: 'COMPLETED',
          startedAt: 1,
          completedAt: 2
        },
        delivery: 'STARTED'
      })
    );
    await page.route('**/api/agent-sessions/attachment-session/watch*', (route) =>
      fulfillMockSessionWatch(
        page,
        route,
        created,
        sessionWatchSnapshot(created, 'Attachment sent')
      )
    );
    const send = page.getByRole('button', { name: '发送', exact: true });
    try {
      await useDraftDuringRestore(async () => {
        await page.locator('.conversation-panel .attachment-file-input').setInputFiles({
          name: 'draft.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('draft')
        });
        await expect(page.locator('.conversation-panel .attachment-list')).toContainText(
          'draft.txt'
        );
        await expect(composer).toHaveValue('');
      });
      await expect(send).toBeDisabled();
    } finally {
      finishUpload();
    }
    await expect(send).toBeEnabled();
    const [submission] = await Promise.all([
      page.waitForRequest((request) =>
        /\/api\/agent-sessions\/(?:start|[^/]+\/messages)$/.test(new URL(request.url()).pathname)
      ),
      send.click()
    ]);
    expect(new URL(submission.url()).pathname).toBe('/api/agent-sessions/start');
    expect(attachmentId).toBeTruthy();
    expect(submission.postDataJSON()).toMatchObject({
      workspaceId: 'workspace-1',
      attachmentIds: [attachmentId]
    });
    await expect(page.getByText('Attachment sent', { exact: true })).toBeVisible();
    await page.locator('.session-link').filter({ hasText: '持久化会话 1' }).click();
    await expect(page.getByText('恢复内容 session-1', { exact: true })).toBeVisible();
  });

  await test.step('Explicit New Session takes priority over a pending restore', async () => {
    await useDraftDuringRestore(async () => {
      await page.getByRole('button', { name: '新建会话', exact: true }).click();
      await expect(composer).toBeFocused();
    });
  });

  await page.evaluate(() =>
    localStorage.setItem(
      'mar.account.v1.1.mar.workbench.selection.v1',
      JSON.stringify({
        workspace: { nodeId: 'node-1', workspaceId: 'workspace-1' },
        sessionId: 'missing'
      })
    )
  );
  await page.reload();
  await expect(composer).toBeEditable();
  await expect(page.locator('.session-link').filter({ hasText: '持久化会话 1' })).toBeVisible();
  await expect(page.locator('.session-link.selected')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
            .sessionId
      )
    )
    .toBeUndefined();

  await composer.fill('Unsent workspace draft');
  await page.reload();
  await expect(composer).toHaveValue('Unsent workspace draft');
  await expect(page.locator('.session-link').filter({ hasText: '持久化会话 1' })).toBeVisible();
  await expect(page.locator('.session-link.selected')).toHaveCount(0);

  empty = true;
  await page.reload();
  await expect(page.locator('.workspace-tab')).toHaveCount(2);
  await expect(page.locator('.session-link')).toHaveCount(0);
  await expect(composer).toHaveValue('Unsent workspace draft');
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
            .sessionId
      )
    )
    .toBeUndefined();
});
