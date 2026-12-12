import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/connector-overrides.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`override writes reload every package source and discard stale reads ${locale}`, async ({
    page
  }) => {
    const initial = {
      overrides: [
        {
          instanceId: 'sibling-imagegen',
          packageId: 'imagegen',
          name: 'connectors.imagegen.name',
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 8 },
          enabled: true,
          mode: 'INHERIT',
          effectiveEnabled: true,
          source: 'DEFAULT',
          revision: null,
          syncStatus: 'READY',
          targetVersion: '1.0.0',
          installedVersion: '1.0.0'
        },
        {
          instanceId: 'org-imagegen',
          packageId: 'imagegen',
          name: 'connectors.imagegen.name',
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 17 },
          enabled: true,
          mode: 'INHERIT',
          effectiveEnabled: true,
          source: 'DEFAULT',
          revision: null,
          syncStatus: 'PENDING',
          targetVersion: '1.0.0',
          shadowed: true
        }
      ]
    };
    let reads = 0;
    let staleReadRelease: (() => void) | undefined;
    let writeBody: unknown;
    await page.route('**/api/connectors/nodes/node-1/overrides', async (route) => {
      reads++;
      if (reads === 2) {
        await new Promise<void>((resolve) => {
          staleReadRelease = resolve;
        });
        try {
          await route.fulfill({ json: initial });
        } catch {
          // The component aborts this older refresh when the write succeeds.
        }
        return;
      }
      await route.fulfill({
        json:
          reads === 1
            ? initial
            : {
                overrides: [
                  {
                    ...initial.overrides[0],
                    mode: 'OFF',
                    effectiveEnabled: false,
                    source: 'NODE',
                    revision: 'r2'
                  },
                  { ...initial.overrides[1], shadowed: undefined }
                ]
              }
      });
    });
    await page.route('**/api/connectors/nodes/node-1/overrides/*', async (route) => {
      writeBody = route.request().postDataJSON();
      await route.fulfill({ json: { override: initial.overrides[0] } });
    });
    await page.goto(`${fixture.url}connector-overrides.html?locale=${locale}`);

    const rows = page
      .getByRole('table')
      .getByRole('row')
      .filter({ has: page.getByRole('combobox') });
    await expect(rows).toHaveCount(2);
    const name = locale === 'zh-CN' ? '图片生成' : 'Image generation';
    const org = locale === 'zh-CN' ? '组织' : 'Organization';
    await expect(page.getByRole('columnheader')).toHaveText(
      locale === 'zh-CN'
        ? ['连接器', '最终状态', '节点同步', '启用设置']
        : ['Connector', 'Effective', 'Node sync', 'Activation']
    );
    for (const [index, id] of [8, 17].entries()) {
      const row = rows.nth(index);
      await expect(row.getByRole('cell').first()).toHaveText(name);
      await expect(row.getByRole('combobox')).toHaveAccessibleName(`${name} · ${org} ${id}`);
      await expect(row.getByRole('combobox')).toHaveText(locale === 'zh-CN' ? '默认' : 'Default');
    }
    await expect(rows.first().getByRole('cell').nth(2)).toHaveText(
      locale === 'zh-CN' ? '已就绪' : 'Ready'
    );
    await expect(rows.nth(1)).toContainText(locale === 'zh-CN' ? '同步中' : 'Syncing');
    const enabled = locale === 'zh-CN' ? '启用' : 'Enabled';
    const shadowed = locale === 'zh-CN' ? '已被覆盖' : 'Shadowed';
    await expect(rows.first().getByRole('cell').nth(1)).toHaveText(enabled);
    await expect(rows.nth(1).getByText(shadowed, { exact: true })).toBeVisible();
    await expect(rows.getByText(enabled, { exact: true })).toHaveCount(1);
    const refresh = page.getByRole('button', { name: locale === 'zh-CN' ? '刷新' : 'Refresh' });
    await refresh.click();
    await expect.poll(() => reads).toBe(2);
    const mode = page.getByRole('combobox').first();
    await mode.click();
    await page
      .getByRole('option', { name: locale === 'zh-CN' ? '关闭' : 'Off', exact: true })
      .click();
    await expect.poll(() => reads).toBe(3);
    await expect.poll(() => writeBody).toEqual({ mode: 'OFF', expectedRevision: null });
    staleReadRelease?.();

    await expect(rows.first().getByRole('cell').nth(1)).toHaveText(
      locale === 'zh-CN' ? '停用' : 'Disabled'
    );
    await expect(rows.nth(1).getByText(enabled, { exact: true })).toBeVisible();
    await expect(rows.getByText(shadowed, { exact: true })).toHaveCount(0);
  });
}

test('distinguishes same-version custom sources without catalog access', async ({ page }) => {
  const names = ['Alpha Logs', 'Beta Tickets'];
  const overrides = names.map((name, index) => ({
    name,
    custom: true,
    sourceId: index ? 'tickets' : 'logs',
    instanceId: `id-${index}`,
    packageId: `custom-${1 - index}`,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 7 },
    enabled: true,
    mode: index === 1 ? 'ON' : 'INHERIT',
    effectiveEnabled: index === 1,
    ...(index === 1 ? { requiresTrust: true } : {}),
    source: index === 1 ? 'NODE' : 'DEFAULT',
    revision: index === 1 ? 'current' : null,
    syncStatus: 'NOT_DISTRIBUTED',
    targetVersion: '1.0.0'
  }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.route('**/api/connectors/nodes/node-1/overrides', (route) =>
    route.fulfill({ json: { overrides } })
  );
  await page.goto(`${fixture.url}connector-overrides.html?locale=en-US`);
  for (const row of overrides) {
    const label = `${row.name} · ${row.sourceId} · Personal`;
    await expect(page.getByRole('combobox', { name: label, exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: row.name, exact: true })).toBeVisible();
    await expect(page.getByText(label, { exact: true })).toHaveCount(0);
    const name = page.getByText(row.name, { exact: true });
    await name.hover();
    await expect(name).toHaveAccessibleDescription(`${row.sourceId} · Personal`);
    await page.keyboard.press('Escape');
    await expect(name).not.toHaveAttribute('aria-describedby');
  }
  await page.getByRole('columnheader', { name: 'Connector' }).getByRole('button').click();
  await expect(page.getByRole('row').nth(1).getByRole('cell').first()).toHaveText(names[0]!);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.getByText(/Not distributed to this target/)).toHaveCount(2);
  await expect(page.getByText(/Syncing/)).toHaveCount(0);
  await expect(page.getByText('Review new version', { exact: true })).toBeVisible();
  await expect(page.getByText('Enabled', { exact: true })).toHaveCount(0);
  await page.route('**/api/connectors/nodes/node-1/overrides', (route) =>
    route.fulfill({ status: 403, json: { error: { message: 'Forbidden' } } })
  );
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByRole('table').getByText('No data')).toBeVisible();
  await expect(page.getByRole('combobox')).toHaveCount(0);
});

test('workspace Default removes only the workspace override and keeps the reviewed version', async ({
  page
}) => {
  const url = '**/api/connectors/nodes/node-1/workspaces/ws-1/overrides';
  const row = {
    instanceId: 'office-1',
    packageId: 'custom-1',
    custom: true,
    name: 'Office',
    sourceId: 'office',
    ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 },
    enabled: true,
    mode: 'ON',
    effectiveEnabled: true,
    source: 'WORKSPACE',
    revision: 'r1',
    syncStatus: 'READY',
    targetVersion: '1.0.5',
    installedVersion: '1.0.5'
  };
  let write: unknown;
  await page.route(url, (route) => route.fulfill({ json: { overrides: [row] } }));
  await page.route(`${url}/office-1`, (route) => {
    write = route.request().postDataJSON();
    Object.assign(row, {
      mode: 'INHERIT',
      source: 'NODE',
      effectiveEnabled: false,
      revision: null,
      syncStatus: 'NOT_DISTRIBUTED'
    });
    return route.fulfill({ json: { override: row } });
  });
  await page.goto(`${fixture.url}connector-overrides.html?workspace&locale=zh-CN`);
  const cells = page.getByRole('cell');
  await expect(cells).toHaveText(['Office', '启用', '已就绪', '开启'], { useInnerText: true });
  await page.getByRole('combobox').click();
  await page.getByRole('option', { name: '默认', exact: true }).click();
  await expect(cells).toHaveText(['Office', '停用', '未分发到此目标', '默认'], {
    useInnerText: true
  });
  expect(write).toEqual({ mode: 'INHERIT', expectedVersion: '1.0.5', expectedRevision: 'r1' });
});

test('empty target keeps column headers and refreshes inside the table', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/connectors/nodes/node-1/overrides', (route) =>
    route.fulfill({ json: { overrides: [] } })
  );
  await page.goto(fixture.url + 'connector-overrides.html?locale=en-US');
  const table = page.getByRole('table');
  await expect(table.getByRole('columnheader', { name: 'Connector', exact: true })).toBeVisible();
  await expect(table.getByRole('cell')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Refresh' }).locator('svg')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
