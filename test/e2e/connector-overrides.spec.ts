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
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 8 },
          enabled: true,
          mode: 'INHERIT',
          effectiveEnabled: true,
          source: 'DEFAULT',
          revision: null,
          syncStatus: 'READY',
          targetVersion: '1.0.0',
          installedVersion: '1.0.0',
          conflictCode: 'CONNECTOR_SOURCE_CONFLICT'
        },
        {
          instanceId: 'org-imagegen',
          packageId: 'imagegen',
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 17 },
          enabled: true,
          mode: 'INHERIT',
          effectiveEnabled: true,
          source: 'DEFAULT',
          revision: null,
          syncStatus: 'PENDING',
          targetVersion: '1.0.0',
          conflictCode: 'CONNECTOR_SOURCE_CONFLICT'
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
                    revision: 'r2',
                    conflictCode: undefined
                  },
                  { ...initial.overrides[1], conflictCode: undefined }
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
    await expect(rows.nth(0)).toContainText('imagegen');
    await expect(rows.nth(0)).toContainText(locale === 'zh-CN' ? '组织 8' : 'Organization 8');
    await expect(rows.nth(1)).toContainText('17');
    await expect(rows.nth(1)).toContainText(locale === 'zh-CN' ? '同步中' : 'Syncing');
    await expect(rows.first()).toContainText(
      locale === 'zh-CN' ? '多个开启来源' : 'Multiple enabled sources'
    );

    await expect(
      rows.first().getByText(locale === 'zh-CN' ? '来源冲突' : 'Source conflict', { exact: true })
    ).toBeVisible();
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

    await expect(rows.first()).toContainText(locale === 'zh-CN' ? '停用' : 'Disabled');
    await expect(rows.first()).not.toContainText(
      locale === 'zh-CN' ? '多个开启来源' : 'Multiple enabled sources'
    );
    await expect(rows.nth(1)).not.toContainText(
      locale === 'zh-CN' ? '多个开启来源' : 'Multiple enabled sources'
    );
  });
}

test('distinguishes same-version custom sources without catalog access', async ({ page }) => {
  const names = ['Alpha Logs', 'Beta Tickets'];
  const overrides = names.map((name, index) => ({
    name,
    custom: true,
    sourceId: index ? 'tickets' : 'logs',
    instanceId: `id-${index}`,
    packageId: `custom-${index}`,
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
    await expect(page.getByText(label, { exact: true })).toBeVisible();
  }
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
