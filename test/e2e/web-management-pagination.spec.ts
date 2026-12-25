import { expect, test, type Page } from '@playwright/test';
import { json, mockConsoleApi } from './support/web-console-api.js';

const personalNodeIds = Array.from(
  { length: 45 },
  (_, index) => `node-${String(index).padStart(2, '0')}`
);

async function captureUpgrades(page: Page) {
  const upgraded: string[] = [];
  await page.route('**/api/nodes/*/upgrade', (route) => {
    upgraded.push(new URL(route.request().url()).pathname.split('/')[3]!);
    return json(route, { accepted: true });
  });
  return upgraded;
}

async function setupNodes(page: Page, failSecond = false, role = 'ADMIN') {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true,
      edition: 'ENTERPRISE',
      licenseState: 'ENTERPRISE_VALID',
      role,
      organizationId: 1,
      managementWritable: true
    })
  );
  const nodes = personalNodeIds.map((id, index) => ({
    id,
    displayName: `Fixture Node ${String(index).padStart(2, '0')}`,
    connected: true,
    disabled: false,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
    nodeAppVersion: '0.9.1',
    metadata: { supervisedUpgrade: true },
    upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.10.1' }
  }));
  const queries: URLSearchParams[] = [];
  let fail = failSecond;
  await page.route('**/api/resources*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    queries.push(query);
    if (!query.has('page'))
      return json(route, {
        nodes: [
          ...nodes,
          {
            ...nodes[0],
            id: 'organization',
            ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 }
          },
          {
            ...nodes[0],
            id: 'private',
            registrationOnly: true,
            ownership: { ownerType: 'PERSONAL', ownerUserId: 2 }
          }
        ],
        workspaces: []
      });
    const requested = Number(query.get('page'));
    if (requested === 2 && fail) {
      fail = false;
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'LIST_TEMPORARILY_UNAVAILABLE', message: 'Try again.' }
        })
      });
    }
    let rows = nodes.filter((node) => node.displayName.includes(query.get('keyword') ?? ''));
    if (query.get('sortOrder') === 'desc') rows = [...rows].reverse();
    const current = Math.min(requested, Math.max(1, Math.ceil(rows.length / 20)));
    return json(route, {
      nodes: rows.slice((current - 1) * 20, current * 20),
      workspaces: [],
      page: current,
      pageSize: 20,
      total: rows.length,
      hasMore: current * 20 < rows.length
    });
  });
  await page.route('**/api/management/nodes', (route) => json(route, { nodes }));
  await page.route(/\/api\/(?:enterprise|management)\/users(?:\?.*)?$/u, (route) => {
    const query = new URL(route.request().url()).searchParams;
    return json(
      route,
      query.has('page')
        ? { users: [], page: 1, pageSize: 20, total: 0, hasMore: false }
        : { users: [] }
    );
  });
  await page.route('**/api/admin/users', (route) => json(route, { users: [] }));
  await page.route('**/api/organizations', (route) => json(route, { organizations: [] }));
  await page.goto('/console');
  if (await page.evaluate(() => matchMedia('(max-width: 767px)').matches)) {
    await page.getByRole('button', { name: '前往节点管理', exact: true }).click();
  } else {
    await page.getByRole('button', { name: '管理', exact: true }).click();
    await page.getByRole('button', { name: '节点', exact: true }).click();
  }
  return queries;
}

test('Desktop management requests backend pages and push-all ignores the current page and filter', async ({
  page
}) => {
  const queries = await setupNodes(page);
  await page.getByRole('radio', { name: '全部节点' }).check();
  await expect.poll(() => queries.at(-1)?.get('management')).toBe('all');
  const table = page.locator('.resource-management-panel .mar-ui-table');
  await expect(table.locator('tbody tr.mar-ui-table__row')).toHaveCount(20);
  expect(
    queries
      .filter((query) => query.has('page'))
      .every((query) => query.get('limit') === '20' && query.get('resourceType') === 'NODE')
  ).toBe(true);
  await page.locator('.mar-ui-pagination__page').filter({ hasText: /^2$/ }).click();
  await expect(table.getByText('Fixture Node 20', { exact: true })).toBeVisible();
  await expect(table.getByText('Fixture Node 00', { exact: true })).toHaveCount(0);
  await table.locator('thead [data-sort-order="descending"]').first().click();
  await expect(table.getByText('Fixture Node 44', { exact: true })).toBeVisible();
  expect(queries.at(-1)?.get('sortBy')).toBe('label');
  expect(queries.at(-1)?.get('sortOrder')).toBe('desc');
  await page.locator('.mar-resource-filters input').first().fill('Fixture Node 44');
  await expect(table.locator('tbody tr.mar-ui-table__row')).toHaveCount(1);
  const upgraded = await captureUpgrades(page);
  await page.getByRole('button', { name: '推送全部', exact: true }).click();
  const confirmation = page.locator('.mar-message-box');
  await expect(confirmation).toContainText('46');
  await confirmation.getByRole('button', { name: '推送全部', exact: true }).click();
  await expect.poll(() => upgraded.length).toBe(46);
  expect(upgraded.sort()).toEqual([...personalNodeIds, 'organization']);
  expect(
    queries.filter((query) => !query.has('page') && query.get('management') === 'all')
  ).toHaveLength(1);
});

test('Mobile append pauses on a failed backend page and retries the same page manually', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const queries = await setupNodes(page, true);
  const table = page.locator('.resource-management-panel .mar-ui-table');
  await expect(table.locator('tbody tr.mar-ui-table__row')).toHaveCount(20);
  const container = page.locator('.resource-management-panel');
  const body = table.locator('.mar-ui-table__viewport');
  const geometry = await container.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    scrollTop: element.scrollTop
  }));
  const bodyGeometry = await body.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight
  }));
  console.log('Mobile pagination geometry:', { container: geometry, tableBody: bodyGeometry });
  expect(geometry.scrollHeight).toBeGreaterThan(geometry.clientHeight);
  expect(geometry.scrollTop).toBe(0);
  expect(bodyGeometry.scrollHeight).toBeLessThanOrEqual(bodyGeometry.clientHeight + 1);
  await page.waitForTimeout(300);
  expect(queries.filter((query) => query.get('page') === '2')).toHaveLength(0);
  const boundary = page.locator('.resource-management-panel .management-mobile-status');
  await boundary.scrollIntoViewIfNeeded();
  await expect.poll(() => queries.filter((query) => query.get('page') === '2').length).toBe(1);
  const retry = boundary.getByRole('button', { name: '加载失败，点击重试' });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect.poll(() => queries.filter((query) => query.get('page') === '2').length).toBe(2);
  await expect(table.getByText('Fixture Node 20', { exact: true })).toBeVisible();
  await expect(table.locator('tbody tr.mar-ui-table__row')).toHaveCount(40);
  await page.waitForTimeout(300);
  expect(queries.filter((query) => query.get('page') === '3')).toHaveLength(0);
  await container.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(boundary).not.toBeInViewport();
  await page.waitForTimeout(300);
  // A new boundary entry, not a retry or observer recreation, advances the page.
  await boundary.scrollIntoViewIfNeeded();
  await expect(table.locator('tbody tr.mar-ui-table__row')).toHaveCount(45);
});

test('Registry scope separates personal, organization and foreign deletion-only rows', async ({
  page
}) => {
  const queries = await setupNodes(page);
  const panel = page.locator('.resource-management-panel');
  await expect(panel.getByRole('radio', { name: '我的节点' })).toBeChecked();
  await expect.poll(() => queries.at(-1)?.get('ownerType')).toBe('PERSONAL');
  expect(queries.at(-1)?.has('management')).toBe(false);
  await expect(panel.getByRole('columnheader', { name: '归属' })).toHaveCount(0);
  await panel.locator('label').filter({ hasText: '组织节点' }).click();
  await expect.poll(() => queries.at(-1)?.get('ownerType')).toBe('ORGANIZATION');
  await page.reload();
  await expect(panel.getByRole('radio', { name: '组织节点' })).toBeChecked();
  const deleted: string[] = [];
  await page.route('**/api/management/nodes/private', (route) => {
    deleted.push(route.request().method());
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/resources*', (route) =>
    json(route, {
      nodes: [
        {
          id: 'private',
          displayName: 'Other machine',
          ownerUsername: 'pat',
          registrationOnly: true,
          ownership: { ownerType: 'PERSONAL', ownerUserId: 2 }
        }
      ],
      workspaces: [],
      page: 1,
      pageSize: 20,
      total: 1,
      hasMore: false
    })
  );
  await panel.locator('label').filter({ hasText: '全部节点' }).click();
  await expect(page).toHaveURL(/nodes[.]scope=ALL/);
  await page.reload();
  await expect(panel.getByRole('radio', { name: '全部节点' })).toBeChecked();
  const row = panel.getByRole('row').filter({ hasText: 'Other machine' });
  await expect(row).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(1);
  await row.getByText('Other machine').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await row.getByText('删除').click();
  const box = page.locator('.mar-message-box');
  await expect(box).toContainText('pat');
  await box.getByRole('button', { name: /删除/ }).click();
  await expect.poll(() => deleted).toEqual(['DELETE']);
});
test('Switching ownership scope discards a pending push-all preview', async ({ page }) => {
  await setupNodes(page);
  const panel = page.locator('.resource-management-panel');
  await expect(panel.getByText('Fixture Node 00', { exact: true })).toBeVisible();
  await panel.getByRole('radio', { name: '全部节点' }).check();
  await expect(panel.getByRole('columnheader', { name: '归属', exact: true })).toBeVisible();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/management/nodes', async (route) => {
    started.resolve();
    await release.promise;
    await route.fallback();
  });
  const push = panel.getByRole('button', { name: '推送全部', exact: true });
  await push.click();
  await started.promise;
  await panel.getByRole('radio', { name: '我的节点' }).check();
  release.resolve();
  await expect(push).toBeEnabled();
  await expect(page.locator('.mar-message-box')).toHaveCount(0);
  await push.click();
  const preview = page.locator('.mar-message-box');
  await expect(preview).toContainText('45');
  const upgraded = await captureUpgrades(page);
  await preview.getByRole('button', { name: '取消' }).click();
  await expect(push).toBeEnabled();
  expect(upgraded).toEqual([]);
  await push.click();
  await preview.getByRole('button', { name: '推送全部', exact: true }).click();
  await expect.poll(() => upgraded.length).toBe(45);
  expect(upgraded.sort()).toEqual(personalNodeIds);
});

test('An empty personal workspace list stays personal even after viewing all nodes', async ({
  page
}) => {
  await setupNodes(page);
  const panel = page.locator('.resource-management-panel');
  await panel.getByRole('radio', { name: '全部节点' }).check();
  await expect(page).toHaveURL(/nodes[.]scope=ALL/);
  const requests: URLSearchParams[] = [];
  await page.route('**/api/resources*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get('resourceType') !== 'WORKSPACE') return route.fallback();
    requests.push(query);
    return json(route, {
      nodes: [],
      workspaces: [],
      page: 1,
      pageSize: 20,
      total: 0,
      hasMore: false
    });
  });
  await page.getByRole('button', { name: '工作区', exact: true }).click();
  await expect.poll(() => requests.length).toBeGreaterThan(0);
  await expect(panel.getByRole('radio', { name: '我的工作区' })).toBeChecked();
  await expect(panel.locator('.mar-ui-table__row')).toHaveCount(0);
  expect(requests.every((q) => q.get('ownerType') === 'PERSONAL' && !q.has('management'))).toBe(
    true
  );
});

test('Organization managers start with personal nodes and can switch to their subtree', async ({
  page
}) => {
  const queries = await setupNodes(page, false, 'ORG_ADMIN');
  const panel = page.locator('.resource-management-panel');
  await expect(panel.getByRole('radio', { name: '我的节点' })).toBeChecked();
  await expect.poll(() => queries.at(-1)?.get('ownerType')).toBe('PERSONAL');
  await expect(panel.getByRole('radio')).toHaveCount(2);
  const link = new URL(page.url());
  link.searchParams.set('nodes.scope', 'ALL');
  link.searchParams.set('nodes.ownerType', 'PERSONAL');
  link.searchParams.set('nodes.ownerUser', '2');
  await page.goto(link.href);
  await expect(panel.getByRole('radio', { name: '我的节点' })).toBeChecked();
  await expect(page).not.toHaveURL(/nodes[.](scope|ownerType|ownerUser)=/);
  await panel.getByRole('radio', { name: '组织节点' }).check();
  await expect.poll(() => queries.at(-1)?.get('ownerType')).toBe('ORGANIZATION');
  expect(queries.at(-1)?.has('management')).toBe(false);
});
