import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/management-page.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

// @test-covers packages/web-core/src/view/settings/ResourceManagementPanel.vue
test('Node name validation on blur does not move Save out from under the pointer', async ({
  page
}) => {
  await page.goto(`${fixture.url}management-page.html?area=idle-management`);
  await expect
    .poll(() => page.evaluate(() => window.managementPageFixture.calls()))
    .toHaveLength(1);
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByRole('textbox').first();
  await name.fill('');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(name).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => window.managementPageFixture.calls()))
    .toHaveLength(1);
});

// @test-covers packages/web-core/src/view/settings/EnvironmentSecretManager.vue
for (const area of ['secrets', 'node-secrets'] as const) {
  test(`Environment secret values stay out of ${area} lists and require explicit reveal`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1120, height: 790 });
    const demoValue = 'demo-token-not-a-real-secret';
    await page.goto(`${fixture.url}management-page.html?area=${area}`);
    const calls = () => page.evaluate(() => window.managementPageFixture.calls());
    await expect
      .poll(calls)
      .toEqual([
        area === 'secrets'
          ? expect.stringMatching(/^\/api\/environment-secrets\?page=1&/u)
          : '/api/environment-secrets?nodeId=demo-node'
      ]);
    await page.evaluate(() => window.managementPageFixture.settle(0, true));
    const list = page.locator('.secret-table').getByRole('table');
    const name = list.getByRole('button', { name: 'DEMO_API_TOKEN', exact: true });
    await expect(name).toBeVisible();
    await expect(list.getByRole('columnheader', { name: '密钥值' })).toHaveCount(0);
    await expect(list).not.toContainText(demoValue);
    const screenshot = (state: string) =>
      page.screenshot({
        path: testInfo.outputPath(`${area}-${state}.png`),
        animations: 'disabled'
      });
    await screenshot('list');
    await name.press('Enter');
    const detail = page.getByRole('dialog', { name: 'DEMO_API_TOKEN' });
    const eye = detail.getByRole('button', { name: '显示密钥值' });
    await expect(eye).toHaveAttribute('aria-pressed', 'false');
    await expect(detail).not.toContainText(demoValue);
    expect(await calls()).toHaveLength(1);
    await screenshot('masked');
    await eye.click();
    await expect
      .poll(calls)
      .toEqual([expect.any(String), '/api/environment-secrets/fixture-secret/value']);
    await page.evaluate(() => window.managementPageFixture.settle(1, true));
    await expect(detail).toContainText(demoValue);
    await expect(eye).toHaveAttribute('aria-pressed', 'true');
    await page.mouse.move(0, 0);
    await screenshot('revealed');
    await eye.click();
    await expect(detail).not.toContainText(demoValue);
    await detail.getByRole('button', { name: '关闭', exact: true }).click();
    await name.click();
    await expect(detail).not.toContainText(demoValue);
    expect(await calls()).toHaveLength(2);
  });
}

// @test-covers packages/web-core/src/view/settings/EnvironmentSecretManager.vue
test('Environment secret deletion defaults to cancel and locks the row until retry completes', async ({
  page
}) => {
  await page.goto(`${fixture.url}management-page.html?area=secrets`);
  const calls = () => page.evaluate(() => window.managementPageFixture.calls());
  await expect.poll(calls).toHaveLength(1);
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  const remove = page.locator('.secret-table').getByRole('button', { name: '删除', exact: true });
  const dialog = page.getByRole('dialog');
  await remove.click();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(await calls()).toHaveLength(1);
  for (const attempt of [1, 2]) {
    await remove.click();
    await dialog.getByRole('button', { name: '删除', exact: true }).click();
    await expect.poll(calls).toHaveLength(attempt + 1);
    expect((await calls())[attempt]).toBe('/api/environment-secrets/fixture-secret');
    await expect(remove).toBeDisabled();
    await expect(
      page.locator('.secret-table').getByRole('button', { name: '更新', exact: true })
    ).toBeDisabled();
    await page.evaluate(
      (index) => window.managementPageFixture.settle(index, index === 2),
      attempt
    );
    if (attempt === 1) await expect(remove).toBeEnabled();
  }
  await expect.poll(calls).toHaveLength(4);
  expect((await calls())[3]).toBe((await calls())[0]);
  await page.evaluate(() => window.managementPageFixture.settle(3, true));
  await expect(remove).toBeEnabled();
});

test('Environment secret creation locks both fields until the write completes', async ({
  page
}) => {
  await page.goto(`${fixture.url}management-page.html?area=secrets`);
  const calls = () => page.evaluate(() => window.managementPageFixture.calls());
  await expect.poll(calls).toHaveLength(1);
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  await page.getByRole('button', { name: '新增环境密钥' }).click();
  const dialog = page.getByRole('dialog');
  const name = dialog.getByLabel('环境变量名');
  const value = dialog.getByLabel('密钥值');
  await name.fill('EXAMPLE_KEY');
  await value.fill('fixture-only');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect.poll(calls).toEqual([expect.any(String), '/api/environment-secrets']);
  await expect(name).toBeDisabled();
  await expect(value).toBeDisabled();
  await page.evaluate(() => window.managementPageFixture.settle(1, true));
  await expect(dialog).toBeHidden();
  await expect.poll(calls).toHaveLength(3);
  await page.evaluate(() => window.managementPageFixture.settle(2, true));
});

// @test-covers packages/web-core/src/view/settings/SystemConfigurationPage.vue
test('SMTP validation brings the first error into view without saving on a short screen', async ({
  page
}) => {
  await page.setViewportSize({ width: 375, height: 510 });
  await page.goto(`${fixture.url}management-page.html?area=idle-upgrade&locale=zh-CN`);
  const calls = () => page.evaluate(() => window.managementPageFixture.calls());
  await expect.poll(calls).toEqual(['/api/system-settings']);
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  const row = page.getByRole('row').filter({ hasText: '邮件SMTP配置' });
  await row.getByRole('button', { name: '编辑' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('switch').click();
  await dialog.locator('.mar-ui-dialog__body').evaluate((body) => {
    body.scrollTop = body.scrollHeight;
  });
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(dialog.getByLabel('SMTP 主机')).toBeFocused();
  await expect(dialog.getByRole('alert').first()).toBeInViewport({ ratio: 1 });
  expect(await calls()).toEqual(['/api/system-settings']);
});

// @test-covers ee/web/src/view/settings/OAuthManagementPage.vue
// @test-covers ee/web/src/view/settings/OrganizationManagementPage.vue
for (const [area, section, endpoint] of [
  ['oauth', '.oauth-management', '/api/oauth-providers'],
  ['organization', '.organization-management', '/api/organizations']
] as const) {
  test(`${area} cold entry loads the shared table spinner styles`, async ({ page }) => {
    await page.goto(`${fixture.url}management-page.html?area=${area}`);
    await expect
      .poll(() => page.evaluate(() => window.managementPageFixture.calls()))
      .toEqual([endpoint]);
    const table = page.locator(section).locator('.mar-ui-table');
    const progress = table.getByRole('progressbar', { name: 'Loading' });
    const ring = progress.locator('.mar-busy-indicator');
    await expect(ring).toHaveCSS('display', 'inline-block');
    await expect(ring).toHaveCSS('border-top-width', '2px');
    await expect(ring).toHaveCSS('animation-duration', '1.2s');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(ring).toHaveCSS('animation-name', 'none');
    await page.evaluate(() => window.managementPageFixture.settle(0, true));
    await expect(progress).toHaveCount(0);
    await expect(table.getByText('No data', { exact: true })).toBeVisible();
  });
}

test('Audit initial failure reports an error and recovers through refresh on mobile', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}management-page.html?area=audit`);
  const section = page.locator('.audit-management');
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(1);
  const table = section.locator('.mar-ui-table');
  const refresh = section.getByRole('button', { name: 'Refresh', exact: true });
  const indicator = table.getByRole('progressbar', { name: 'Loading' });
  await expect(indicator).toBeVisible();
  await expect(table.getByText('No data', { exact: true })).toHaveCount(0);
  await expect(refresh).toBeDisabled();
  await expect(refresh).not.toHaveAttribute('aria-busy', 'true');
  await page.evaluate(() => window.managementPageFixture.settle(0, false));
  const errors = page.locator('.mar-message--error');
  await expect(errors).toHaveCount(1);
  await expect(errors).toContainText('List request failed');
  await expect(table.getByText('No data', { exact: true })).toBeVisible();
  await expect(indicator).toHaveCount(0);
  await expect(section.locator('.management-mobile-status button')).toHaveCount(0);
  await refresh.click();
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(2);
  await expect(indicator).toBeVisible();
  await expect(table.getByText('No data', { exact: true })).toHaveCount(0);
  await page.evaluate(() => window.managementPageFixture.settle(1, true));
  await expect(table.getByText('No data', { exact: true })).toBeVisible();
  await expect(indicator).toHaveCount(0);
  await expect(page.locator('.mar-message--success')).toHaveCount(0);
  await expect(section.locator('.management-mobile-status button')).toHaveCount(0);
});

for (const [theme, warning, danger] of [
  ['daylight', 'rgb(133, 74, 0)', 'rgb(180, 35, 50)'],
  ['dark', 'rgb(248, 203, 114)', 'rgb(255, 128, 135)']
] as const) {
  test(`Audit results use the shared warning and danger palette in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`${fixture.url}management-page.html?area=audit&pages=1&result-colors=1`);
    await page.locator('html').evaluate((root, value) => (root.dataset.theme = value), theme);
    await expect
      .poll(() => page.evaluate(() => window.managementPageFixture.calls().length))
      .toBe(1);
    await page.evaluate(() => window.managementPageFixture.settle(0, true));
    const audit = page.locator('.audit-management');
    const table = audit.locator('.mar-ui-table');
    const warningTag = table.locator('.mar-ui-tag[data-type="warning"]').first();
    const dangerTag = table.locator('.mar-ui-tag[data-type="danger"]').first();
    await expect(warningTag).toHaveCSS('color', warning);
    await expect(dangerTag).toHaveCSS('color', danger);
    const actorHeader = table.getByRole('columnheader', { name: 'Actor', exact: true });
    const resultHeader = table.getByRole('columnheader', { name: 'Result', exact: true });
    await expect(actorHeader).toBeInViewport();
    await expect(resultHeader).toBeInViewport();
    await expect(dangerTag).toBeInViewport();
    const actor = (await actorHeader.boundingBox())!;
    const header = (await resultHeader.boundingBox())!;
    const lastTag = (await dangerTag.boundingBox())!;
    const left = Math.floor(actor.x);
    await page.screenshot({
      path: testInfo.outputPath('audit-status-palette.png'),
      clip: {
        x: left,
        y: Math.floor(header.y),
        width: Math.ceil(header.x + header.width) - left,
        height: Math.ceil(lastTag.y + lastTag.height - header.y + 9)
      }
    });
    await page.locator('html').evaluate((root) => {
      root.style.setProperty('--mar-color-warning-text', '#9460da');
    });
    await expect(warningTag).toHaveCSS('color', 'rgb(148, 96, 218)');
    await expect(dangerTag).toHaveCSS('color', danger);
  });
}

test('Audit desktop page changes show one table loading indicator', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}management-page.html?area=audit&pages=1`);
  const section = page.locator('.audit-management');
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(1);
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  await section.locator('.mar-ui-pagination__page').filter({ hasText: /^2$/ }).click();
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(2);
  await expect(section.locator('.mar-ui-table').getByRole('progressbar')).toBeVisible();
  await expect(section.locator(':scope > .mar-ui-loading')).toBeHidden();
  await expect(section.getByRole('button', { name: 'Refresh', exact: true })).not.toHaveAttribute(
    'aria-busy',
    'true'
  );
  await page.evaluate(() => window.managementPageFixture.settle(1, true));
  await expect(section.locator('.mar-ui-table').getByRole('progressbar')).toHaveCount(0);
  await expect(section.locator('[aria-current="page"]')).toHaveText('2');
  await section.locator('.mar-ui-pagination__previous').click();
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(3);
  await page.evaluate(() => window.managementPageFixture.settle(2, false));
  await expect(page.locator('.mar-message--error')).toContainText('List request failed');
  await expect(section.getByRole('button', { name: 'Failed to load. Retry' })).toHaveCount(0);
  await expect(section.locator('[aria-current="page"]')).toHaveText('2');
  await section.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(4);
  await page.evaluate(() => window.managementPageFixture.settle(3, true));
  await expect(section.locator('[aria-current="page"]')).toHaveText('1');
});

test('Audit retains rows during a full refresh but clears them after a failed read', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}management-page.html?area=audit&pages=1`);
  const section = page.locator('.audit-management');
  const table = section.locator('.mar-ui-table');
  const rows = table.locator('tbody tr.mar-ui-table__row');
  const refresh = section.getByRole('button', { name: 'Refresh', exact: true });
  const indicator = table.getByRole('progressbar', { name: 'Loading' });
  await expect(indicator).toBeVisible();
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  await expect(rows).toHaveCount(20);
  await refresh.click();
  await expect(indicator).toBeVisible();
  await expect(rows).toHaveCount(20);
  await expect(refresh).toBeDisabled();
  await page.evaluate(() => window.managementPageFixture.settle(1, false));
  await expect(rows).toHaveCount(0);
  await expect(table.getByText('No data', { exact: true })).toBeVisible();
  await expect(page.locator('.mar-message--error')).toHaveCount(1);
  await expect(indicator).toHaveCount(0);
  await expect(refresh).toBeEnabled();
});

test('Usage totals only offer keyboard tooltips for additional information', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1200 });
  await page.goto(`${fixture.url}management-page.html?area=usage&precision=1&tall=1`);
  const panel = page.getByTestId('usage-statistics');
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(2);
  await page.evaluate(() =>
    Promise.all([
      window.managementPageFixture.settle(0, true),
      window.managementPageFixture.settle(1, true)
    ])
  );
  const firstRow = panel.locator('.records tbody tr.mar-ui-table__row').first();
  const complete = firstRow.getByText('10', { exact: true });
  await expect(complete).toBeVisible();
  const expand = firstRow.getByRole('button', { name: 'Expand row' });
  const cache = firstRow.getByText('5 (50%)', { exact: true });
  const compact = firstRow.getByText('1.2K', { exact: true });
  await expand.scrollIntoViewIfNeeded();
  await expand.focus();
  await page.keyboard.press('Tab');
  await expect(cache).toBeFocused();
  await expect(page.getByRole('tooltip')).toContainText('Cache write tokens: 2');
  await page.keyboard.press('Tab');
  await expect(compact).toBeFocused();
  await expect(page.getByRole('tooltip')).toContainText('1,249');
});

test('Usage details retain rows and retry a failed automatic page in place', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}management-page.html?area=usage`);
  const panel = page.getByTestId('usage-statistics');
  const count = () => page.evaluate(() => window.managementPageFixture.calls().length);
  await expect.poll(count).toBe(2);
  await page.evaluate(() =>
    Promise.all([
      window.managementPageFixture.settle(0, true),
      window.managementPageFixture.settle(1, true)
    ])
  );
  const rows = panel.locator('.records tbody tr.mar-ui-table__row');
  const boundary = panel.locator('.management-mobile-status');
  await expect(rows).toHaveCount(20);
  await boundary.scrollIntoViewIfNeeded();
  await expect.poll(count).toBe(3);
  await page.evaluate(() => window.managementPageFixture.settle(2, false));
  const retry = boundary.locator('button');
  await expect(retry).toBeVisible();
  await expect(retry).toHaveClass(/mar-ui-button--inline/);
  await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await retry.hover();
  await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(retry).toHaveAccessibleName('Failed to load. Retry');
  await expect(rows).toHaveCount(20);
  await retry.focus();
  await retry.press('Enter');
  await expect.poll(count).toBe(4);
  await expect(retry).toBeFocused();
  await expect(retry).toHaveAccessibleName('Loading');
  await expect(retry).toHaveAttribute('aria-busy', 'true');
  await page.evaluate(() => window.managementPageFixture.settle(3, true));
  await expect(rows).toHaveCount(40);
  await expect(boundary.getByRole('button')).toHaveCount(0);
  const calls = await page.evaluate(() => window.managementPageFixture.calls());
  expect(new URL(calls[2]!, 'http://fixture').searchParams.get('page')).toBe('2');
  expect(new URL(calls[3]!, 'http://fixture').searchParams.get('page')).toBe('2');
});

// @test-covers packages/web-core/src/view/settings/UsageStatisticsSettings.vue
test('Usage distribution follows the theme activity color and preserves radio typography', async ({
  page
}, testInfo) => {
  await page.goto(`${fixture.url}management-page.html?area=usage`);
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(2);
  await page.evaluate(() =>
    Promise.all([
      window.managementPageFixture.settle(0, true),
      window.managementPageFixture.settle(1, true)
    ])
  );
  const labels = page
    .getByTestId('usage-statistics')
    .locator('.section-heading .mar-ui-radio--button');
  const tracks = page.getByTestId('usage-statistics').locator('.distributions .bar-track');
  await expect(labels).toHaveCount(2);
  await expect(tracks).toHaveCount(3);
  await page.evaluate(() => {
    const sentinel = document.createElement('div');
    sentinel.className = 'section-heading';
    sentinel.dataset.testid = 'outside-usage-heading';
    sentinel.innerHTML = '<span>Outside usage</span>';
    document.body.append(sentinel);
  });
  for (const [theme, color] of [
    ['daylight', 'rgb(0, 95, 214)'],
    ['dark', 'rgb(77, 163, 255)']
  ] as const) {
    await page.locator('html').evaluate((root, value) => (root.dataset.theme = value), theme);
    const outside = await page
      .getByTestId('outside-usage-heading')
      .locator('span')
      .evaluate((span) => {
        const actual = getComputedStyle(span);
        const body = getComputedStyle(document.body);
        return [actual.color, actual.fontSize, body.color, body.fontSize];
      });
    expect(outside.slice(0, 2)).toEqual(outside.slice(2));
    for (const selected of [0, 1]) {
      await labels.nth(selected).locator('label').click();
      await expect(labels.nth(selected).getByRole('radio')).toBeChecked();
      for (const track of await tracks.all()) {
        const fill = track.locator('span');
        await expect(fill).toBeVisible();
        await expect(fill).toHaveCSS('background-color', color);
      }
      const smallerModelShare = await tracks.last().evaluate((track) => {
        const fill = track.querySelector('span')!;
        return fill.getBoundingClientRect().width / track.getBoundingClientRect().width;
      });
      expect(smallerModelShare).toBeCloseTo(selected === 0 ? 1 / 3 : 1 / 2);
      if (selected === 0) {
        await page.locator('.distributions').screenshot({
          path: testInfo.outputPath(`usage-distribution-${theme}.png`)
        });
      }
      for (const label of await labels.all()) {
        await expect
          .poll(() =>
            label.locator('label').evaluate((span) => {
              const style = getComputedStyle(span);
              const probe = document.createElement('span');
              probe.style.color = span.matches('input:checked + label')
                ? 'var(--mar-text-primary)'
                : 'var(--mar-text-secondary)';
              probe.style.fontSize = 'var(--mar-font-size-meta)';
              span.append(probe);
              const expected = getComputedStyle(probe);
              const result = [style.color, style.fontSize, expected.color, expected.fontSize];
              probe.remove();
              return result.slice(0, 2).join('/') === result.slice(2).join('/');
            })
          )
          .toBe(true);
      }
    }
  }
  await page.locator('html').evaluate((root) => {
    root.style.setProperty('--mar-conversation-activity-fg', '#3167cc');
    root.style.setProperty('--mar-control-primary-bg', '#df7820');
  });
  for (const track of await tracks.all()) {
    await expect(track.locator('span')).toHaveCSS('background-color', 'rgb(49, 103, 204)');
  }
});

test('Resource append failure stops, refresh uses one indicator, and a new context rearms once', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}management-page.html`);
  const section = page.locator('.resource-management-panel');
  const rows = section.locator('tbody tr.mar-ui-table__row');
  const boundary = section.locator('.management-mobile-status');
  const table = section.locator('.mar-ui-table');
  const indicator = table.getByRole('progressbar', { name: 'Loading' });
  const refresh = section.getByRole('button', { name: 'Refresh', exact: true });
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(1);
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  await expect(rows).toHaveCount(20);
  await boundary.scrollIntoViewIfNeeded();
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(2);
  await page.evaluate(() => window.managementPageFixture.settle(1, false));
  await expect(boundary.getByRole('button', { name: 'Failed to load. Retry' })).toBeVisible();
  await expect(rows).toHaveCount(20);
  await refresh.click();
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(3);
  await expect(boundary.locator('button')).toHaveCount(0);
  await expect(refresh).toBeDisabled();
  await expect(refresh).not.toHaveAttribute('aria-busy', 'true');
  await expect(indicator).toBeVisible();
  await expect(rows).toHaveCount(20);
  await expect(section.locator('.mar-ui-loading')).toBeHidden();
  await page.evaluate(() => window.managementPageFixture.settle(2, true));
  await expect(rows).toHaveCount(20);
  const input = section.locator('.mar-resource-filters input').first();
  await input.fill('Node');
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(4);
  await expect(indicator).toBeVisible();
  await expect(rows).toHaveCount(0);
  await expect(table.getByText('No data', { exact: true })).toHaveCount(0);
  await page.evaluate(() => window.managementPageFixture.settle(3, true));
  await boundary.scrollIntoViewIfNeeded();
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(5);
  const calls = await page.evaluate(() => window.managementPageFixture.calls());
  expect(new URL(calls[4]!, 'http://fixture').searchParams.get('page')).toBe('2');
  await page.evaluate(() => window.managementPageFixture.settle(4, true));
  await expect(rows).toHaveCount(40);
  expect(await page.evaluate(() => window.managementPageFixture.calls().length)).toBe(5);
});

test('Mobile tables preserve the reading position and append every page by continuing downward', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}management-page.html?many=1`);
  const section = page.locator('.resource-management-panel');
  const rows = section.locator('tbody tr.mar-ui-table__row');
  const boundary = section.locator('.management-mobile-status');
  const count = () => page.evaluate(() => window.managementPageFixture.calls().length);
  await expect.poll(count).toBe(1);
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  await expect(rows).toHaveCount(20);
  const geometry = await section.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight
  }));
  expect(geometry.scrollHeight).toBeGreaterThan(geometry.clientHeight);
  await section.hover({ position: { x: 150, y: 400 } });
  const scrollDown = async () => {
    for (let step = 0; step < 12; step++) {
      const position = await section.evaluate((element) => ({
        top: element.scrollTop,
        bottom: element.scrollHeight - element.clientHeight
      }));
      if (position.top >= position.bottom - 1) return;
      await page.mouse.wheel(0, 5000);
      await expect
        .poll(() => section.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(position.top);
    }
    throw new Error('The management container did not reach its next page boundary');
  };

  for (let nextPage = 2; nextPage <= 5; nextPage++) {
    await expect(boundary).not.toBeInViewport();
    await scrollDown();
    await expect.poll(count).toBe(nextPage);
    const previousTop = await section.evaluate((element) => element.scrollTop);
    await page.evaluate((index) => window.managementPageFixture.settle(index, true), nextPage - 1);
    await expect(rows).toHaveCount(Math.min(nextPage * 20, 85));
    const currentTop = await section.evaluate((element) => element.scrollTop);
    expect(Math.abs(currentTop - previousTop)).toBeLessThanOrEqual(2);
    await expect(boundary).not.toBeInViewport();
    expect(await count()).toBe(nextPage);
  }

  await scrollDown();
  await expect(boundary).toBeInViewport();
  expect(await count()).toBe(5);
  const calls = await page.evaluate(() => window.managementPageFixture.calls());
  expect(calls.map((path) => new URL(path, 'http://fixture').searchParams.get('page'))).toEqual([
    '1',
    '2',
    '3',
    '4',
    '5'
  ]);
});

test('A continuously visible boundary loads only once per new query context', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 3600 });
  await page.goto(`${fixture.url}management-page.html?tall=1`);
  const section = page.locator('.resource-management-panel');
  const boundary = section.locator('.management-mobile-status');
  const count = () => page.evaluate(() => window.managementPageFixture.calls().length);
  const settle = (index: number) =>
    page.evaluate((value) => window.managementPageFixture.settle(value, true), index);
  const drainObservers = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 250)))
        )
    );
  await expect.poll(count).toBe(1);
  await settle(0);
  await expect(boundary).toBeInViewport();
  await expect.poll(count).toBe(2);
  await settle(1);
  await expect(section.locator('tbody tr.mar-ui-table__row')).toHaveCount(40);
  await expect(boundary).toBeInViewport();
  await drainObservers();
  expect(await count()).toBe(2);

  await section.locator('.mar-resource-filters input').first().fill('Node');
  await expect.poll(count).toBe(3);
  await settle(2);
  await expect(boundary).toBeInViewport();
  await expect.poll(count).toBe(4);
  const calls = await page.evaluate(() => window.managementPageFixture.calls());
  expect(new URL(calls[3]!, 'http://fixture').searchParams.get('page')).toBe('2');
  await settle(3);
  await expect(section.locator('tbody tr.mar-ui-table__row')).toHaveCount(40);
  await expect(boundary).toBeInViewport();
  await drainObservers();
  expect(await count()).toBe(4);
});
