import { expect, test, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/management-page.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

// @test-covers packages/web-core/src/view/settings/ResourceManagementPanel.vue
test('Node version tags show available targets only for online nodes despite upgrade history', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1520, height: 600 });
  const now = Date.now();
  const history = {
    attemptId: 'previous',
    targetVersion: '0.16.61',
    state: 'SUCCEEDED',
    installed: true,
    targetOnline: true,
    createdAt: now - 120_000,
    updatedAt: now - 60_000
  };
  const nodes = [
    {
      id: 'current',
      nodeAppVersion: '0.16.62',
      upgradeAvailability: { state: 'CURRENT', targetVersion: '0.16.62' }
    },
    { id: 'disabled', disabled: true },
    { id: 'offline', connected: false, upgradeProgress: history },
    { id: 'completed', upgradeProgress: history },
    {
      id: 'failed',
      nodeAppVersion: '0.16.60',
      upgradeProgress: {
        ...history,
        state: 'FAILED',
        installed: false,
        targetOnline: false,
        operationEnded: true,
        failure: { step: 'INSTALLING', code: 'INSTALL_FAILED', message: 'Installation failed.' }
      }
    },
    { id: 'read-only', manageable: false },
    { id: 'no-history' }
  ].map((node) => ({
    displayName: node.id,
    connected: true,
    disabled: false,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
    ownerUsername: 'admin',
    lastHeartbeatAt: now,
    nodeAppVersion: '0.16.61',
    upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.16.62' },
    upgradeProgress: null,
    ...node
  }));
  const requests: string[] = [];
  const pushed = Promise.withResolvers<void>();
  await page.route('**/api/nodes', (route) => route.fulfill({ json: { nodes } }));
  await page.route('**/api/runner-usage/status?*', (route) =>
    route.fulfill({ json: { statuses: [] } })
  );
  await page.route('**/api/nodes/*/upgrade', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ targetVersion: '0.16.62' });
    requests.push(route.request().method() + ' ' + new URL(route.request().url()).pathname);
    await pushed.promise;
    return route.fulfill({ json: {} });
  });
  await page.route('**/api/resources?*', (route) => {
    const rows = nodes.map((node) =>
      node.id === 'completed' && requests.length
        ? {
            ...node,
            upgradeProgress: {
              ...history,
              state: 'WAITING_FOR_RUNS',
              targetVersion: '0.16.62',
              installed: false,
              targetOnline: false,
              requestAccepted: true
            }
          }
        : node
    );
    return route.fulfill({
      json: {
        nodes: rows,
        workspaces: [],
        page: 1,
        pageSize: 20,
        total: rows.length,
        hasMore: false
      }
    });
  });
  await page.goto(`${fixture.url}management-page.html?area=node-versions&locale=zh-CN`);
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  const row = (name: string) =>
    page.getByRole('row').filter({ has: page.getByRole('button', { name, exact: true }) });
  for (const name of ['current', 'disabled', 'offline']) {
    await expect(row(name)).toBeVisible();
    await expect(row(name)).not.toContainText('升级 0.16.62');
  }
  for (const name of ['completed', 'failed', 'no-history']) {
    const version = row(name).getByRole('cell').filter({ hasText: '升级 0.16.62' });
    await expect(version).toBeVisible();
    await expect(version).toContainText(name === 'failed' ? '0.16.60' : '0.16.61');
  }
  await expect(row('completed')).toContainText('升级完成 · 0.16.61');
  await expect(row('failed')).toContainText('INSTALL_FAILED');
  await page
    .locator('.resource-management-panel')
    .screenshot({ path: testInfo.outputPath('versions.png') });
  const upgrade = (name: string) => row(name).getByRole('button', { name: '升级 0.16.62' });
  await upgrade('read-only').click();
  await expect(page.locator('.mar-message--warning')).toContainText('权限');
  await expect(page.locator('.mar-message-box')).toHaveCount(0);
  await upgrade('completed').click();
  const confirmation = page.locator('.mar-message-box');
  await expect(confirmation).toContainText('completed');
  await expect(confirmation).toContainText('0.16.62');
  await confirmation.getByRole('button', { name: '取消' }).click();
  await expect(confirmation).toBeHidden();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toEqual([]);
  await upgrade('completed').press('Enter');
  await confirmation.getByRole('button', { name: '推送升级' }).click();
  try {
    await expect.poll(() => requests).toEqual(['POST /api/nodes/completed/upgrade']);
    await expect(upgrade('completed')).toBeDisabled();
    await expect(page.getByRole('button', { name: '推送全部' })).toBeDisabled();
    await row('completed').getByRole('button', { name: 'completed', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('升级完成');
  } finally {
    pushed.resolve();
  }
  await expect(page.getByRole('dialog')).toContainText('等待运行中的任务结束');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(row('completed')).toContainText('等待');
  await upgrade('completed').click();
  await expect(page.locator('.mar-message--warning').filter({ hasText: '重复推送' })).toBeVisible();
  await expect(page.locator('.mar-message-box')).toHaveCount(0);
  expect(requests).toEqual(['POST /api/nodes/completed/upgrade']);

  await page.route('**/api/nodes/no-history/upgrade', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ targetVersion: '0.16.62' });
    await route.fulfill({ status: 409, json: { error: { code: 'NODE_UPGRADE_TARGET_CHANGED' } } });
  });
  await upgrade('no-history').click();
  await confirmation.getByRole('button', { name: '推送升级' }).click();
  await expect(
    page.locator('.mar-message--warning').filter({ hasText: '目标版本已变化' })
  ).toBeVisible();
  await expect(upgrade('no-history')).toBeEnabled();
  await page.getByRole('button', { name: '推送全部', exact: true }).click();
  await confirmation.getByRole('button', { name: '推送全部', exact: true }).click();
  await expect(page.locator('.bulk-upgrade-result-list')).toContainText(
    'no-history: 节点状态或目标版本已变化'
  );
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
for (const area of ['secrets', 'node-secrets', 'workspace-secrets'] as const) {
  test(`English secret filter stays inside ${area} on narrow screens`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(`${fixture.url}management-page.html?area=${area}&locale=en-US&long-name`);
    await expect
      .poll(() => page.evaluate(() => window.managementPageFixture.calls().length))
      .toBe(1);
    await page.evaluate(() => window.managementPageFixture.settle(0, true));
    const heading = page.locator('.secret-manager .mar-filter-field');
    if (area === 'secrets') {
      await expect(heading).toHaveCSS('font-weight', '400');
      const row = page.locator('.secret-manager .mar-filter-row');
      expect((await heading.boundingBox())!.width).toBeCloseTo((await row.boundingBox())!.width, 0);
    }
    await heading.scrollIntoViewIfNeeded();
    await expect(heading.getByRole('textbox')).toBeVisible();
    expect(await heading.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await expect(heading.locator('.mar-ui-input')).toBeInViewport({ ratio: 0.99 });
    const trigger = page.locator('.secret-table').getByRole('button', { name: /^DEMO_API_TOKEN_/ });
    await trigger.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath('long-name.png') });
    if (area !== 'secrets') {
      const refresh = page
        .locator('.connector-overrides header')
        .getByRole('button', { name: 'Refresh' });
      await expect(refresh).toBeVisible();
      const lines = await refresh.evaluate((button) => {
        const range = document.createRange();
        const text = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
        while (text.nextNode()) {
          if (text.currentNode.textContent?.trim() !== 'Refresh') continue;
          range.selectNodeContents(text.currentNode);
          return range.getClientRects().length;
        }
        return 0;
      });
      expect(lines).toBe(1);
      expect(await refresh.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    }
    await expect(trigger).toHaveCSS('text-align', 'start');
    await trigger.press('Enter');
    const detail = page.getByRole('dialog', { name: /^DEMO_API_TOKEN_/ });
    await expect(detail).toBeVisible();
    await page.setViewportSize({ width: 320, height: 300 });
    await expect(detail.locator('footer button')).toBeInViewport({ ratio: 0.99 });
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(page.getByRole('dialog')).toHaveCount(area === 'secrets' ? 0 : 1);
  });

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
          : area === 'node-secrets'
            ? '/api/environment-secrets?nodeId=demo-node'
            : '/api/environment-secrets?nodeId=demo-node&workspaceId=demo-workspace'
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
  await remove.click();
  for (const attempt of [1, 2]) {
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
    if (attempt === 1) {
      await expect(dialog.getByRole('alert')).toBeVisible();
      await expect(remove).toBeEnabled();
    }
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

// @test-covers packages/web-core/src/view/settings/MailTemplateManagement.vue
// @test-covers packages/web-core/src/service/mail-template-management-service.ts
// @test-covers packages/mar-ui/components/dialog/MarDialog.vue
async function openMailSettings(page: Page) {
  const writes: unknown[] = [];
  const snapshot = {
    smtpConfiguration: JSON.stringify({
      host: 'smtp.example.com',
      port: 587,
      tls: 'STARTTLS',
      from: 'sender@example.com'
    })
  };
  await page.route('**/api/system-settings**', (route) => {
    if (route.request().method() === 'PATCH') writes.push(route.request().postDataJSON());
    return route.fulfill({ json: snapshot });
  });
  await page.route('**/api/mail/templates', (route) =>
    route.fulfill({
      json: [
        {
          id: 'mail-test',
          kind: 'TEST',
          locale: 'en-US',
          name: 'English test',
          subject: 'Check email',
          body: 'Message',
          revision: 1,
          isDefault: true
        }
      ]
    })
  );
  await page.route('**/api/mail/templates/preview', (route) =>
    route.fulfill({ json: { subject: 'Preview', text: 'Preview message', html: '' } })
  );
  await page.goto(`${fixture.url}management-page.html?area=mail&locale=en-US`);
  await page
    .getByRole('row')
    .filter({ hasText: 'Email SMTP configuration' })
    .getByRole('button', { name: 'Edit' })
    .click();
  const smtp = page.getByRole('dialog', { name: 'Email SMTP configuration' });
  await expect(smtp.getByRole('switch')).toBeChecked();
  return { smtp, writes };
}

test('SMTP disable defaults to Cancel and cannot survive a write freeze', async ({ page }) => {
  const { smtp, writes } = await openMailSettings(page);
  const save = smtp.getByRole('button', { name: 'Save' });
  await smtp.getByRole('switch').click();
  await save.focus();
  await page.keyboard.press('Enter');
  const confirm = page.getByRole('dialog', { name: 'Disable email sending' });
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(save).toBeFocused();
  await save.click();
  await expect(confirm).toBeVisible();
  await page.evaluate(() => window.managementPageFixture.setWritable(false));
  await expect(confirm).toHaveCount(0);
  await expect(save).toBeDisabled();
  await expect(smtp.getByRole('switch')).toBeDisabled();
  await page.evaluate(() => window.managementPageFixture.setWritable(true));
  await expect(save).toBeEnabled();
  expect(writes).toEqual([]);
});

test('SMTP save retains edits on failure and submits one retry while the dialog is locked', async ({
  page
}) => {
  const { smtp } = await openMailSettings(page);
  const writes: string[] = [];
  const reply = Promise.withResolvers<void>();
  await page.route('**/api/system-settings/mail-smtp', async (route) => {
    const { config } = route.request().postDataJSON() as { config: string };
    writes.push(config);
    if (writes.length === 1) return route.fulfill({ status: 503 });
    await reply.promise;
    return route.fulfill({ json: { smtpConfiguration: config } });
  });
  const host = smtp.locator('.smtp-form input').first();
  const save = smtp.getByRole('button', { name: 'Save' });
  try {
    await host.fill('retry.example.com');
    await save.click();
    await expect(page.locator('.mar-message--error')).toBeVisible();
    await expect(host).toHaveValue('retry.example.com');
    await save.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect.poll(() => writes.length).toBe(2);
    await expect(host).toBeDisabled();
    await expect(smtp.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(smtp).toBeVisible();
    reply.resolve();
    await expect(smtp).toHaveCount(0);
    expect(writes).toEqual([writes[0], writes[0]]);
    expect(JSON.parse(writes[0]!)).toMatchObject({ host: 'retry.example.com' });
  } finally {
    reply.resolve();
  }
});

test('Test email keeps its recipient after failure and locks the active dialog through retry', async ({
  page
}) => {
  await page.setViewportSize({ width: 375, height: 540 });
  const { smtp } = await openMailSettings(page);
  const sent: unknown[] = [];
  const reply = Promise.withResolvers<void>();
  await page.route('**/api/mail/test', async (route) => {
    sent.push(route.request().postDataJSON());
    if (sent.length === 1) return route.fulfill({ status: 503 });
    await reply.promise;
    return route.fulfill({ json: { accepted: true } });
  });
  try {
    await smtp.getByRole('button', { name: 'View email templates' }).click();
    const viewer = page.getByRole('dialog', { name: 'Email templates', exact: true });
    await viewer.getByRole('button', { name: 'Send test email' }).click();
    const dialog = page.getByRole('dialog', { name: 'Send test email', exact: true });
    const recipient = dialog.getByRole('textbox', { name: 'Recipient email' });
    const send = dialog.getByRole('button', { name: 'Send test', exact: true });
    await send.click();
    await expect(recipient).toBeFocused();
    await expect(recipient).toHaveAttribute('aria-invalid', 'true');
    expect(sent).toHaveLength(0);
    await recipient.fill('review@example.com');
    await send.click();
    await expect(page.locator('.mar-message--error')).toBeVisible();
    await expect(recipient).toHaveValue('review@example.com');
    await page.evaluate(() => window.managementPageFixture.setWritable(false));
    await expect(send).toBeDisabled();
    await expect(recipient).toBeDisabled();
    await page.evaluate(() => window.managementPageFixture.setWritable(true));
    await send.click();
    await expect.poll(() => sent.length).toBe(2);
    await expect(recipient).toBeDisabled();
    await expect(dialog.getByRole('combobox')).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await expect(dialog.locator('.mar-ui-dialog__close')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.mouse.click(4, 4);
    await expect(dialog).toBeVisible();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          // The mobile history coordinator restores its entry before requesting dismissal.
          addEventListener(
            'popstate',
            () => addEventListener('popstate', () => resolve(), { once: true }),
            { once: true }
          );
          history.back();
        })
    );
    await expect(dialog).toBeVisible();
    await expect(recipient).toHaveValue('review@example.com');
    reply.resolve();
    await expect(dialog).toHaveCount(0);
    await expect(viewer).toBeVisible();
    expect(sent).toEqual(Array(2).fill({ email: 'review@example.com', templateId: 'mail-test' }));
  } finally {
    reply.resolve();
  }
});

test('An email catalog failure is not an empty catalog and reopening retries the read', async ({
  page
}) => {
  const { smtp } = await openMailSettings(page);
  let reads = 0;
  await page.route('**/api/mail/templates', (route) =>
    ++reads <= 2 ? route.fulfill({ status: 503 }) : route.fulfill({ json: [] })
  );
  const open = smtp.getByRole('button', { name: 'View email templates' });
  const viewer = page.getByRole('dialog', { name: 'Email templates', exact: true });
  await open.click();
  const retry = viewer.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeVisible();
  await expect(page.locator('.mar-message--error')).toHaveCount(0);
  await retry.click();
  await expect.poll(() => reads).toBe(2);
  await expect(retry).toBeVisible();
  await expect(viewer.getByText(/Check the Server database migration/)).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: 'Send test email' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await open.click();
  await expect(viewer.getByText(/Check the Server database migration/)).toBeVisible();
  expect(reads).toBe(3);
});

test('Forced colors mark only the chosen email template after focus leaves', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  const { smtp } = await openMailSettings(page);
  await page.route('**/api/mail/templates', (route) =>
    route.fulfill({
      json: ['en-US', 'zh-CN'].map((locale) => ({
        id: locale,
        locale,
        name: locale,
        kind: 'TEST',
        subject: 'Check email',
        body: 'Message',
        revision: 1,
        isDefault: true
      }))
    })
  );
  await smtp.getByRole('button', { name: 'View email templates' }).click();
  const choices = page.locator('.template-choice');
  await expect(choices).toHaveCount(2);
  for (const index of [1, 0]) {
    const selected = choices.nth(index);
    await selected.click();
    await page.mouse.move(0, 0);
    await selected.blur();
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    await expect(selected.locator('.template-choice__name')).toHaveCSS(
      'text-decoration-line',
      'underline'
    );
    await expect(choices.nth(1 - index).locator('.template-choice__name')).toHaveCSS(
      'text-decoration-line',
      'none'
    );
  }
});

test('Selecting the same email template retries a failed preview without reopening', async ({
  page
}) => {
  const { smtp } = await openMailSettings(page);
  let previews = 0;
  await page.route('**/api/mail/templates/preview', (route) =>
    ++previews === 1 ? route.fulfill({ status: 503 }) : route.fallback()
  );
  await smtp.getByRole('button', { name: 'View email templates' }).click();
  const viewer = page.getByRole('dialog', { name: 'Email templates', exact: true });
  await expect(page.locator('.mar-message--error')).toBeVisible();
  await viewer.getByRole('button', { name: /English test/ }).click();
  await expect(viewer.getByText('Preview message')).toBeVisible();
  expect(previews).toBe(2);
});

test('Reopening the email viewer starts a fresh read and ignores the previous response', async ({
  page
}) => {
  // Simulate a transport that delivers an obsolete response even after cancellation.
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (url, init) =>
      url === '/api/mail/templates' ? fetch(url, { ...init, signal: null }) : fetch(url, init);
  });
  const { smtp } = await openMailSettings(page);
  const old = Promise.withResolvers<void>();
  let loads = 0;
  await page.route('**/api/mail/templates', async (route) => {
    if (++loads > 1) return route.fallback();
    await old.promise;
    return route.fulfill({ status: 503 });
  });
  const open = smtp.getByRole('button', { name: 'View email templates' });
  const viewer = page.getByRole('dialog', { name: 'Email templates', exact: true });
  try {
    await open.click();
    await expect.poll(() => loads).toBe(1);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await open.click();
    await expect(viewer.getByText('English test')).toBeVisible();
    const delivered = page.waitForResponse(
      (response) => response.url().endsWith('/api/mail/templates') && response.status() === 503
    );
    old.resolve();
    await delivered;
    await expect(viewer.getByText('Preview message')).toBeVisible();
    await expect(page.locator('.mar-message--error')).toHaveCount(0);
  } finally {
    old.resolve();
  }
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

test('Audit initial failure retries inline without duplicate feedback on mobile', async ({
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
  await expect(errors).toHaveCount(0);
  const retry = table.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  await expect(table.getByText('No data', { exact: true })).toHaveCount(0);
  const offset = await retry.evaluate((button) => {
    const textBox = (element: Element) => {
      const r = document.createRange();
      r.selectNodeContents(element);
      return r.getBoundingClientRect();
    };
    const label = textBox(button.querySelector('.mar-ui-button__label')!);
    const reason = textBox(button.previousElementSibling!);
    return Math.abs(label.bottom - reason.bottom);
  });
  expect(offset).toBeLessThan(1);
  await expect(indicator).toHaveCount(0);
  await expect(section.locator('.management-mobile-status button')).toHaveCount(0);
  await retry.click();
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
      root.style.setProperty('--mar-ui-color-warning-text', '#9460da');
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

test('Audit retains rows during and after a failed refresh', async ({ page }) => {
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
  const centerOffset = async () => {
    const body = (await table.locator('tbody').boundingBox())!;
    const panel = (await section.boundingBox())!;
    const ring = (await indicator.boundingBox())!;
    const top = Math.max(body.y, panel.y);
    const bottom = Math.min(body.y + body.height, panel.y + panel.height);
    return Math.abs(ring.y + ring.height / 2 - (top + bottom) / 2);
  };
  await expect.poll(centerOffset).toBeLessThan(1);
  await section.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  expect(await section.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect.poll(centerOffset).toBeLessThan(1);
  await page.evaluate(() => window.managementPageFixture.settle(1, false));
  await expect(page.locator('.mar-message--error')).toHaveText(['Refresh failed']);
  await expect(rows).toHaveCount(20);
  await expect(table.getByText('No data', { exact: true })).toHaveCount(0);
  expect(await section.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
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
    root.style.setProperty('--mar-ui-control-primary-bg', '#df7820');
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

// @test-covers packages/web-core/src/view/settings/SearxngPreferences.vue
test('SearXNG global preferences save, reopen and reset on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  const writes: unknown[] = [];
  let config = '{}';
  await page.route('**/api/system-settings**', (route) => {
    const req = route.request();
    if (req.url().endsWith('/options'))
      return route.fulfill({
        json: { engines: ['example', 'engine two'], languages: ['auto', 'en'] }
      });
    if (req.method() === 'PATCH') {
      config = req.postDataJSON().config;
      writes.push(JSON.parse(config));
    }
    return route.fulfill({ json: { searxngConfiguration: config } });
  });
  await page.goto(`${fixture.url}management-page.html?area=mail&locale=en-US`);
  const open = page
    .getByRole('row')
    .filter({ hasText: 'SearXNG settings' })
    .getByRole('button', { name: 'Configure' });
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'SearXNG settings' });
  await expect(dialog).toBeInViewport();
  const fields = dialog.getByRole('combobox');
  await fields.nth(0).click();
  await page.getByRole('option', { name: 'engine two' }).click();
  await page.keyboard.press('Escape');
  await fields.nth(1).click();
  await page.getByRole('option', { name: 'English (en)', exact: true }).click();
  await fields.nth(2).click();
  await page.getByRole('option', { name: 'Strict' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([{ engines: ['engine two'], language: 'en', safesearch: 2 }]);
  await open.click();
  await expect(dialog.getByText('engine two', { exact: true }).first()).toBeVisible();
  await dialog.getByRole('button', { name: 'Restore defaults' }).click();
  expect(writes).toHaveLength(1);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes[1]).toEqual({});
});
