import { mockManagementLicense, mockResourcePage } from './support/web-node-management-fixture.js';
import { expect, test } from '@playwright/test';
import { json, mockConsoleApi } from './support/web-console-api.js';
import { mockPersonalResources } from './support/web-auth-settings-fixture.js';

// Node, workspace, and enterprise management scenarios.

for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`Fixed admin edits only profile fields and respects read-only management (${locale})`, async ({
    page
  }) => {
    const text =
      locale === 'zh-CN'
        ? {
            admin: '管理',
            users: '用户',
            edit: '编辑',
            reset: '重置密码',
            remove: '删除',
            dialog: '编辑用户',
            username: '用户名',
            email: '邮箱',
            nickname: '显示名称',
            role: '角色',
            organization: '组织',
            save: '保存',
            cancel: '取消'
          }
        : {
            admin: 'Admin',
            users: 'Users',
            edit: 'Edit',
            reset: 'Reset password',
            remove: 'Delete',
            dialog: 'Edit User',
            username: 'Username',
            email: 'Email',
            nickname: 'Display Name',
            role: 'Role',
            organization: 'Organization',
            save: 'Save',
            cancel: 'Cancel'
          };
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await mockPersonalResources(page);
    let writable = true;
    await page.route('**/api/auth/me', (route) =>
      json(route, {
        authenticated: true,
        userId: 1,
        mustChangePassword: false,
        username: 'admin',
        isAdmin: true,
        edition: 'ENTERPRISE',
        licenseState: writable ? 'ENTERPRISE_VALID' : 'ENTERPRISE_FROZEN',
        role: 'ADMIN',
        organizationId: 1,
        managementWritable: writable
      })
    );
    await page.route('**/api/organizations', (route) =>
      json(route, {
        organizations: [
          { id: 1, name: 'Root', parentOrganizationId: null, createdAt: 1, updatedAt: 1 }
        ]
      })
    );
    let user = {
      id: 1,
      username: 'admin',
      email: '',
      nickname: '',
      role: 'ADMIN',
      organizationId: 1,
      fixedAdmin: true,
      enabled: true
    };
    const updates: unknown[] = [];
    await page.route(/\/api\/enterprise\/users(?:\?.*)?$/, (route) =>
      json(route, { users: [user], page: 1, pageSize: 20, total: 1, hasMore: false })
    );
    await page.route('**/api/enterprise/users/1', (route) => {
      const body = route.request().postDataJSON();
      updates.push(body);
      user = { ...user, ...body };
      return json(route, { user });
    });
    await page.goto('/console');
    await page.getByRole('button', { name: text.admin, exact: true }).click();
    await page.getByRole('group').getByRole('button', { name: text.users, exact: true }).click();
    const row = page.locator('.mar-ui-table__row').filter({ hasText: 'admin' });
    await expect(row.getByRole('button', { name: text.edit, exact: true })).toBeEnabled();
    await expect(row.getByRole('button', { name: text.reset, exact: true })).toBeDisabled();
    await expect(row.getByRole('button', { name: text.remove, exact: true })).toHaveCount(0);
    await row.getByRole('button', { name: text.edit, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: text.dialog });
    await expect(dialog.getByLabel(text.username, { exact: true })).toBeDisabled();
    await expect(dialog.getByRole('combobox', { name: text.role, exact: true })).toBeDisabled();
    await expect(dialog.getByLabel(text.organization, { exact: true })).toBeDisabled();
    await dialog.getByLabel(text.email, { exact: true }).fill('invalid-email');
    await dialog.getByRole('button', { name: text.save, exact: true }).click();
    await expect(dialog.locator('.mar-ui-form-item__error')).toBeVisible();
    expect(updates).toHaveLength(0);
    await dialog.getByLabel(text.email, { exact: true }).fill('admin@example.com');
    await dialog.getByLabel(text.nickname, { exact: true }).fill('恢复管理员');
    await dialog.getByRole('button', { name: text.save, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(updates).toEqual([
      { email: 'admin@example.com', nickname: '恢复管理员', role: 'ADMIN', organizationId: 1 }
    ]);
    await expect(row).toContainText('admin@example.com');
    await expect(row).toContainText('恢复管理员');
    await row.getByRole('button', { name: text.edit, exact: true }).click();
    await expect(dialog.getByLabel(text.nickname, { exact: true })).toHaveValue('恢复管理员');
    await dialog.getByLabel(text.nickname, { exact: true }).fill('Discarded');
    await dialog.getByRole('button', { name: text.cancel, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(updates).toHaveLength(1);
    const desktopViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileUrl = page.url();
    await row.getByRole('button', { name: text.edit, exact: true }).click();
    await dialog.getByLabel(text.nickname, { exact: true }).fill('Discarded on Back');
    await page.goBack();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(mobileUrl);
    expect(updates).toHaveLength(1);
    await row.getByRole('button', { name: text.edit, exact: true }).click();
    await expect(dialog.getByLabel(text.nickname, { exact: true })).toHaveValue('恢复管理员');
    await dialog.getByRole('button', { name: text.cancel, exact: true }).click();
    if (desktopViewport !== null) await page.setViewportSize(desktopViewport);
    writable = false;
    await page.reload();
    await page.getByRole('button', { name: text.admin, exact: true }).click();
    await page.getByRole('group').getByRole('button', { name: text.users, exact: true }).click();
    await expect(row.getByRole('button', { name: text.edit, exact: true })).toBeDisabled();
  });
}
for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`Node registration confirms the new key separately and supports retries and reopening (${locale})`, async ({
    page
  }, testInfo) => {
    const text =
      locale === 'zh-CN'
        ? {
            login: '进入控制台',
            work: '工作',
            admin: '管理',
            nodes: '节点',
            refresh: '刷新工作区',
            register: '注册节点',
            name: '节点名称',
            create: '创建注册密钥',
            close: '关闭',
            success: '注册密钥已创建',
            help: '查看节点部署与自启动说明',
            required: '请输入节点名称',
            instructions: '设备连接成功后会显示在节点列表中。'
          }
        : {
            login: 'Open console',
            work: 'Work',
            admin: 'Admin',
            nodes: 'Nodes',
            refresh: 'Refresh workspaces',
            register: 'Register Node',
            name: 'Node Name',
            create: 'Create registration key',
            close: 'Close',
            success: 'Registration key created',
            help: 'View Node deployment and autostart guide',
            required: 'Enter a node name',
            instructions: 'The device will appear in the node list once it connects.'
          };
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await mockPersonalResources(page);
    await page.route('**/api/nodes', (route) => json(route, { nodes: [] }));
    await page.route('**/api/management/nodes', (route) => json(route, { nodes: [] }));
    await page.route('**/api/organizations', (route) => json(route, { organizations: [] }));
    await page.route('**/api/enterprise/users', (route) => json(route, { users: [] }));
    const admin = {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true,
      role: 'ADMIN',
      edition: locale === 'zh-CN' ? 'ENTERPRISE' : 'COMMUNITY',
      licenseState: locale === 'zh-CN' ? 'ENTERPRISE_VALID' : 'COMMUNITY',
      organizationId: null,
      managementWritable: true,
      csrfToken: 'csrf-1'
    };
    let authenticated = false;
    let managementWritable = true;
    await page.route('**/api/auth/me', (route) =>
      json(
        route,
        authenticated
          ? { ...admin, managementWritable }
          : { authenticated: false, mustChangePassword: false }
      )
    );
    await page.route('**/api/auth/login', (route) => {
      authenticated = true;
      return json(route, admin);
    });
    const writes: { csrf: string | undefined; body: unknown }[] = [];
    let completeCreation: (() => void) | undefined;
    const creation = new Promise<void>((resolve) => {
      completeCreation = resolve;
    });
    const token = `test-registration-key-${'a'.repeat(96)}`;
    await page.route('**/api/node-registration-tokens', async (route) => {
      writes.push({
        csrf: route.request().headers()['x-csrf-token'],
        body: route.request().postDataJSON()
      });
      if (writes.length === 1) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'REGISTRATION_UNAVAILABLE',
              message: 'Registration unavailable',
              requestId: 'registration-test-1'
            }
          })
        });
        return;
      }
      if (writes.length === 2) await creation;
      await json(route, { token: writes.length === 2 ? token : 'test-registration-key-new' });
    });
    await page.goto('/console');
    await page.getByRole('button', { name: text.login }).click();
    const tree = page.locator('aside.workspace-tree');
    await tree.click({ button: 'right', position: { x: 24, y: 300 } });
    await page.getByRole('menuitem', { name: text.register, exact: true }).click();
    const form = page.getByRole('dialog', { name: text.register, exact: true });
    const receipt = page.getByRole('dialog', { name: text.success, exact: true });
    await expect(form).toBeVisible();
    expect(writes).toHaveLength(0);
    await expect(form.getByRole('link', { name: text.help })).toHaveCount(0);
    await form.getByRole('button', { name: text.create, exact: true }).click();
    await expect(form.locator('.mar-ui-form-item__error')).toHaveText(text.required);
    expect(writes).toHaveLength(0);
    await form.getByRole('textbox', { name: text.name }).fill('  test-node  ');
    await form.getByRole('button', { name: text.create, exact: true }).click();
    await expect(page.locator('.mar-message--error')).toContainText('REGISTRATION_UNAVAILABLE');
    await expect(form).toBeVisible();
    await expect(receipt).toHaveCount(0);
    await expect(form.getByRole('textbox', { name: text.name })).toHaveValue('  test-node  ');
    await form.getByRole('button', { name: text.create, exact: true }).click();
    await expect.poll(() => writes.length).toBe(2);
    await expect(form.getByRole('button', { name: text.create, exact: true })).toBeDisabled();
    await expect(
      form.locator('footer').getByRole('button', { name: text.close, exact: true })
    ).toBeDisabled();
    await expect(
      form.locator('header').getByRole('button', { name: text.close, exact: true })
    ).toHaveCount(0);
    await expect(form.getByRole('textbox', { name: text.name })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(form).toBeVisible();
    completeCreation!();
    await expect(form).toHaveCount(0);
    await expect(receipt).toBeVisible();
    await expect(receipt.locator('.registration-token')).toHaveText(token);
    await expect(receipt).toContainText(text.instructions);
    await expect(receipt.getByRole('link', { name: text.help })).toHaveAttribute(
      'href',
      locale === 'zh-CN'
        ? '/docs/deployment/node-installation'
        : '/docs/en-US/deployment/node-installation'
    );
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({ csrf: 'csrf-1', body: { displayName: 'test-node' } });
    await page.setViewportSize({ width: 390, height: 720 });
    expect(
      await receipt.evaluate((element) => element.scrollWidth <= Math.ceil(element.clientWidth))
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`registration-receipt-${locale}.png`),
      animations: 'disabled'
    });
    await receipt.locator('footer').getByRole('button', { name: text.close, exact: true }).click();
    await expect(receipt).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole('button', { name: text.work, exact: true }).click();
    await page.getByRole('button', { name: text.admin, exact: true }).click();
    await page.getByRole('button', { name: text.nodes, exact: true }).click();
    await expect(page.getByRole('button', { name: text.register, exact: true })).toBeVisible();
    await expect(form).toHaveCount(0);
    await page.getByRole('button', { name: text.register, exact: true }).click();
    await expect(form.getByRole('textbox', { name: text.name })).toHaveValue('');
    await expect(page.getByText(token, { exact: true })).toHaveCount(0);
    await form.getByRole('textbox', { name: text.name }).fill('another-node');
    await form.getByRole('button', { name: text.create, exact: true }).click();
    await expect(receipt.locator('.registration-token')).toHaveText('test-registration-key-new');
    await page.keyboard.press('Escape');
    await expect(receipt).toHaveCount(0);

    managementWritable = false;
    await page.reload();
    await page.getByRole('button', { name: text.work, exact: true }).click();
    await tree.click({ button: 'right', position: { x: 24, y: 300 } });
    await expect(page.getByRole('menuitem', { name: text.refresh, exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: text.register, exact: true })).toHaveCount(0);
    expect(writes).toHaveLength(3);
  });
}
test('Administrators configure SMTP, view built-in templates, and test email through isolated APIs', async ({
  page
}) => {
  test.setTimeout(60_000);
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockPersonalResources(page);
  let authenticated = false;
  const admin = {
    authenticated: true,
    userId: 1,
    mustChangePassword: false,
    username: 'admin',
    isAdmin: true,
    edition: 'COMMUNITY',
    licenseState: 'COMMUNITY',
    role: 'ADMIN',
    organizationId: null,
    managementWritable: true,
    csrfToken: 'csrf-1'
  };
  await page.unroute('**/api/auth/me');
  await page.route('**/api/auth/me', (route) =>
    json(route, authenticated ? admin : { authenticated: false, mustChangePassword: false })
  );
  await page.unroute('**/api/auth/login');
  await page.route('**/api/auth/login', (route) => {
    authenticated = true;
    return json(route, admin);
  });
  let smtpConfiguration = '{}';
  const smtpWrites: Record<string, unknown>[] = [];
  await page.route('**/api/system-settings', (route) =>
    json(route, {
      smtpConfiguration,
      auditRetentionDays: 180
    })
  );
  await page.route('**/api/system-settings/mail-smtp', (route) => {
    const body = route.request().postDataJSON() as { config: string };
    const config = JSON.parse(body.config) as Record<string, unknown>;
    smtpWrites.push(config);
    smtpConfiguration =
      Object.keys(config).length === 0 ? '{}' : JSON.stringify({ ...config, password: '' });
    return json(route, {
      smtpConfiguration,
      auditRetentionDays: 180
    });
  });
  await page.route('**/api/mail/templates', (route) =>
    json(route, [
      {
        id: 'test-en-US',
        kind: 'TEST',
        locale: 'en-US',
        name: 'Test email',
        subject: 'SMTP test',
        body: 'Sent to {{email}}',
        revision: 1,
        isDefault: true
      },
      {
        id: 'test-zh-CN',
        kind: 'TEST',
        locale: 'zh-CN',
        name: '测试邮件',
        subject: 'SMTP 测试',
        body: '发送至 {{email}}',
        revision: 1,
        isDefault: true
      },
      {
        id: 'notification-en-US',
        kind: 'NOTIFICATION',
        locale: 'en-US',
        name: 'Run notification',
        subject: 'Run status',
        body: '{{message}}',
        revision: 1,
        isDefault: true
      },
      {
        id: 'notification-zh-CN',
        kind: 'NOTIFICATION',
        locale: 'zh-CN',
        name: '运行通知',
        subject: '运行状态',
        body: '{{message}}',
        revision: 1,
        isDefault: true
      }
    ])
  );
  await page.route('**/api/mail/templates/preview', (route) => {
    const body = route.request().postDataJSON() as { templateId: string };
    expect(['test-en-US', 'notification-en-US']).toContain(body.templateId);
    const isTest = body.templateId === 'test-en-US';
    const subject = isTest ? 'SMTP test' : 'Run status';
    const text = isTest ? 'Sent to user@example.com' : 'Example notification message';
    return json(route, {
      subject,
      text,
      html: `<!doctype html><html><body><h1>${subject}</h1><p>${text}</p></body></html>`
    });
  });
  const tests: unknown[] = [];
  await page.route('**/api/mail/test', (route) => {
    tests.push(route.request().postDataJSON());
    return json(route, { accepted: true });
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '系统配置' }).click();
  const row = page.locator('.mar-ui-table__row').filter({ hasText: '邮件SMTP配置' });
  await expect(row).toContainText('配置部署级 SMTP 发信服务。');
  await expect(row.locator('td').nth(2)).toHaveText('-');
  await row.getByRole('button', { name: '编辑' }).click();
  const smtpDialog = page.getByRole('dialog', { name: '邮件SMTP配置' });
  await expect(row.locator('textarea')).toHaveCount(0);
  await expect(smtpDialog.getByRole('switch', { name: '启用邮件发送' })).not.toBeChecked();
  await expect(smtpDialog.locator('.smtp-template-row + .smtp-dialog-hint')).toHaveCount(1);
  await smtpDialog.getByRole('button', { name: '查看邮件模板' }).click();
  const viewer = page.getByRole('dialog', { name: '邮件模板' });
  await expect(viewer).toContainText('Run notification');
  await expect(viewer).toContainText('测试邮件');
  await expect(viewer.getByRole('button', { name: '新增模板' })).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: '编辑' })).toHaveCount(0);
  await expect(viewer.locator('.template-preview__postmark')).toHaveCount(0);
  await expect(viewer.getByText('可用变量：message、userName、workspaceName、email。')).toHaveCount(
    0
  );
  await expect(viewer.getByRole('button', { name: '预览', exact: true })).toHaveCount(0);
  await expect(viewer.locator('iframe')).toHaveAttribute('sandbox', '');
  await expect(viewer.frameLocator('iframe').getByText('Sent to user@example.com')).toBeVisible();
  await viewer.getByRole('button', { name: /Test email/ }).click();
  await expect(viewer.frameLocator('iframe').getByText('Sent to user@example.com')).toBeVisible();
  await viewer.getByRole('button', { name: /Run notification/ }).click();
  await expect(
    viewer.frameLocator('iframe').getByText('Example notification message')
  ).toBeVisible();
  await viewer.locator('footer').getByRole('button', { name: '关闭', exact: true }).click();
  await smtpDialog.locator('.smtp-toggle').getByRole('switch').click();
  await expect(smtpDialog.locator('.smtp-form__pair .mar-ui-input-number input')).toHaveCSS(
    'text-align',
    'left'
  );
  await smtpDialog.getByRole('textbox', { name: 'SMTP 主机' }).fill('smtp.example.test');
  await smtpDialog.getByRole('textbox', { name: '发件地址' }).fill('agent@example.test');
  await smtpDialog.getByRole('textbox', { name: '发件人名称' }).fill('MAR Test');
  await smtpDialog.getByRole('textbox', { name: '认证账号（可选）' }).fill('agent@example.test');
  await smtpDialog.getByRole('button', { name: '保存' }).click();
  await expect(smtpDialog).toContainText('填写认证账号时请输入密码');
  expect(smtpWrites).toHaveLength(0);
  await smtpDialog.getByLabel('认证密码（可选）').fill('app-password');
  await smtpDialog.getByRole('button', { name: '保存' }).click();
  await expect(smtpDialog).toHaveCount(0);
  expect(smtpWrites).toEqual([
    {
      host: 'smtp.example.test',
      port: 587,
      tls: 'STARTTLS',
      from: 'agent@example.test',
      fromName: 'MAR Test',
      username: 'agent@example.test',
      password: 'app-password'
    }
  ]);
  await expect(row.locator('td').nth(2)).toHaveText('-');
  await row.getByRole('button', { name: '编辑' }).click();
  await expect(smtpDialog.getByRole('textbox', { name: 'SMTP 主机' })).toHaveValue(
    'smtp.example.test'
  );
  await expect(smtpDialog.getByLabel('认证密码（可选）')).toBeEmpty();
  await smtpDialog.getByRole('button', { name: '保存' }).click();
  expect(smtpWrites[1]).toMatchObject({ username: 'agent@example.test', password: '' });
  await row.getByRole('button', { name: '编辑' }).click();
  await smtpDialog.getByRole('button', { name: '查看邮件模板' }).click();
  const reopenedViewer = page.getByRole('dialog', { name: '邮件模板' });
  await reopenedViewer.getByRole('button', { name: '发送测试邮件' }).click();
  const dialog = page.getByRole('dialog', { name: '发送测试邮件' });
  await dialog.getByRole('textbox', { name: '收件邮箱' }).fill('admin@example.test');
  await dialog.getByRole('button', { name: '发送测试' }).click();
  await expect(dialog).toHaveCount(0);
  expect(tests).toEqual([{ email: 'admin@example.test', templateId: 'test-en-US' }]);
  await reopenedViewer.locator('footer').getByRole('button', { name: '关闭', exact: true }).click();
  await smtpDialog.locator('.smtp-toggle').getByRole('switch').click();
  await smtpDialog.getByRole('button', { name: '保存' }).click();
  await expect(
    page.getByText('已保存的 SMTP 配置和密码将被删除。重新启用时需要再次填写。')
  ).toBeVisible();
  await page.getByRole('button', { name: '取消' }).last().click();
  expect(smtpWrites).toHaveLength(2);
  await smtpDialog.getByRole('button', { name: '保存' }).click();
  await page.getByRole('button', { name: '停用邮件发送' }).click();
  expect(smtpWrites[2]).toEqual({});
  await expect(row.locator('td').nth(2)).toHaveText('-');
});
for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`Loaded MCP distinguishes persistent installation from MAR runtime capabilities and supports older Nodes (${locale})`, async ({
    page
  }) => {
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    const labels =
      locale === 'zh-CN'
        ? {
            enter: '进入控制台',
            work: '工作',
            more: '更多工作区操作',
            loadedMcp: '已加载 MCP',
            schedule: 'MAR 自动化',
            scheduleDescription: '查看、创建和更新当前会话的自动化。',
            notification: 'MAR 通知',
            notificationDescription: '按已支持能力向发起账号推送，或向获授权邮箱发信。',
            injected: '执行时注入',
            loaded: '已加载',
            noDescription: '暂无描述'
          }
        : {
            enter: 'Open console',
            work: 'Work',
            more: 'More workspace actions',
            loadedMcp: 'Loaded MCP',
            schedule: 'MAR automations',
            scheduleDescription: 'View, create, and update automations for the current session.',
            notification: 'MAR notifications',
            notificationDescription:
              'Send Push to the initiating account or email to an authorized recipient, when supported.',
            injected: 'Injected during execution',
            loaded: 'Loaded',
            noDescription: 'No description'
          };

    await mockConsoleApi(
      page,
      'MANAGED',
      ['history.read', 'turn.start'],
      [],
      'GIT_WORKSPACE',
      true,
      undefined,
      undefined,
      '0.9.73'
    );
    let reportBuiltIns = true;
    let catalogVersion = '1.0.0';
    await page.route(
      (url) => url.pathname === '/api/mcp-catalog',
      (route) =>
        json(route, {
          entries: [
            {
              id: 'browser',
              sourceId: 'registry',
              scope: 'PERSONAL',
              serverName: 'browser',
              displayName: 'Browser tools',
              description: 'Browser automation tools',
              version: catalogVersion,
              featured: false,
              tags: [],
              runtime: { transport: 'STDIO' }
            }
          ]
        })
    );
    await page.route(/\/api\/workspaces\/workspace-1\/mcps\?nodeId=node-1$/, (route) =>
      json(route, {
        targetKind: 'WORKSPACE',
        installations: [
          {
            catalogEntryId: 'browser',
            serverName: 'browser',
            displayName: 'Browser tools',
            version: '1.0.0',
            origin: 'NODE',
            enabled: true,
            status: 'CURRENT',
            installedAt: 1
          }
        ],
        ...(reportBuiltIns ? { executionBuiltIns: ['mar_schedule', 'mar_notification'] } : {})
      })
    );
    await page.goto('/console');
    await page.getByRole('button', { name: labels.enter }).click();
    await page.getByRole('button', { name: labels.work, exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    async function openLoadedMcps(): Promise<void> {
      await page.getByRole('button', { name: labels.more }).click();
      await page.getByRole('menuitem', { name: labels.loadedMcp }).click();
    }
    await openLoadedMcps();
    const dialog = page.getByRole('dialog', { name: labels.loadedMcp });
    await expect(dialog).toContainText('Browser tools');
    await expect(dialog).toContainText('Browser automation tools');
    await expect(dialog).toContainText(labels.schedule);
    await expect(dialog).toContainText('mar_schedule');
    await expect(dialog).toContainText(labels.scheduleDescription);
    await expect(dialog).toContainText(labels.notification);
    await expect(dialog).toContainText('mar_notification');
    await expect(dialog).toContainText(labels.notificationDescription);
    const meta = dialog.locator('.effective-mcp-meta').first();
    await expect(meta).toHaveText('browser · 1.0.0');
    expect(
      await meta.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))
    ).toBeLessThan(
      await dialog
        .locator('.effective-skill-row p')
        .first()
        .evaluate((element) => parseFloat(getComputedStyle(element).fontSize))
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    );
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(dialog.getByText(labels.injected, { exact: true })).toHaveCount(2);
    await expect(dialog.getByText(labels.loaded, { exact: true })).toHaveCount(1);
    await expect(dialog).not.toContainText('以下内建 MCP 仅在普通工作区执行时注入');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    reportBuiltIns = false;
    catalogVersion = '2.0.0';
    await openLoadedMcps();
    await expect(dialog).toContainText('Browser tools');
    await expect(dialog).toContainText(labels.noDescription);
    await expect(dialog).not.toContainText('Browser automation tools');
    await expect(dialog).not.toContainText('mar_schedule');
    await expect(dialog).not.toContainText('mar_notification');
  });
}
test('Node and workspace management show resource names and use default controls', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockPersonalResources(page);
  await page.route('**/api/connectors/nodes/node-1/overrides', (route) =>
    json(route, { overrides: [] })
  );
  await page.route('**/api/runner-usage/status?nodeId=node-1', (route) =>
    json(route, { statuses: [] })
  );
  const deletes: { readonly csrf: string | undefined }[] = [];
  await page.route('**/api/nodes/node-1', (route) => {
    if (route.request().method() !== 'DELETE') return route.fulfill({ status: 405 });
    deletes.push({ csrf: route.request().headers()['x-csrf-token'] });
    return route.fulfill({ status: 204 });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.getByText(/还没有绑定节点？前往节点管理创建注册密钥/)).toBeVisible();
  await page.getByRole('button', { name: '前往节点管理' }).click();
  await expect(page.getByRole('cell', { name: '研发节点', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '注册节点', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '工作区', exact: true }).click();
  await expect(page.getByRole('cell', { name: '研发节点', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '节点', exact: true }).click();
  const node = page
    .locator('.resource-management-panel')
    .getByRole('button', { name: '研发节点', exact: true });
  await node.press('Enter');
  const details = page.getByRole('dialog', { name: '节点详情' });
  await expect(details).toContainText('node-1');
  await page.keyboard.press('Escape');
  await expect(node).toBeFocused();
  await page.locator('.resource-management-panel .mar-ui-table__row').first().click();

  await expect(details).toContainText('node-1');
  await details.getByRole('button', { name: '关闭', exact: true }).click();
  const deleteButtons = page
    .locator('.resource-management-panel')
    .getByRole('button', { name: '删除', exact: true });
  await expect(deleteButtons).not.toHaveCount(0);
  for (const button of await deleteButtons.all()) {
    await expect(button).toHaveCSS('height', '26px');
    await expect(button).toBeDisabled();
  }
  expect(deletes).toEqual([]);
});
test('Bulk Node upgrades span filters and pages, skip ineligible Nodes, and summarize partial failures', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let authenticated = false;
  const admin = {
    authenticated: true,
    userId: 1,
    mustChangePassword: false,
    username: 'admin',
    isAdmin: true,
    role: 'ADMIN',
    managementWritable: true,
    csrfToken: 'csrf-1'
  };
  await page.route('**/api/auth/me', (route) =>
    json(route, authenticated ? admin : { authenticated: false, mustChangePassword: false })
  );
  await page.route('**/api/auth/login', (route) => {
    authenticated = true;
    return json(route, admin);
  });
  const nodes = [
    {
      id: 'node-a',
      displayName: '可升级甲',
      connected: true,
      upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.9.131' }
    },
    {
      id: 'node-b',
      displayName: '可升级乙',
      connected: true,
      upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.9.131' }
    },
    ...Array.from({ length: 20 }, (_, index) => ({
      id: `current-${index}`,
      displayName: `当前版本-${index}`,
      connected: true,
      upgradeAvailability: { state: 'CURRENT', targetVersion: '0.9.131' }
    })),
    {
      id: 'node-c',
      displayName: '可升级丙',
      connected: true,
      upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.9.131' }
    },
    {
      id: 'offline',
      displayName: '离线节点',
      connected: false,
      upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.9.131' }
    }
  ];
  await page.route('**/api/resources*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    const rows = nodes
      .filter((node) => node.displayName.includes(query.get('keyword') ?? ''))
      .map((node) => ({
        ...node,
        ownership: { ownerType: 'PERSONAL', ownerUserId: node.id === 'node-c' ? 2 : 1 }
      }));
    if (!query.has('page')) return json(route, { nodes: rows, workspaces: [] });
    return json(route, {
      nodes: rows.slice(0, 20),
      workspaces: [],
      page: 1,
      pageSize: 20,
      total: rows.length,
      hasMore: rows.length > 20
    });
  });
  let upgradeable = true;
  let canManageNodeC = true;
  let pendingNodeA = false;
  await page.route(/\/api\/(?:management\/)?nodes$/u, (route) =>
    json(route, {
      nodes: nodes.map((node) => ({
        ...node,
        disabled: false,
        manageable: node.id !== 'node-c' || canManageNodeC,
        ...(node.id === 'node-a' && pendingNodeA
          ? { metadata: { upgrade: { state: 'WAITING_FOR_RUNS' } } }
          : {}),
        upgradeAvailability:
          !upgradeable && node.upgradeAvailability.state === 'AVAILABLE'
            ? { state: 'CURRENT', targetVersion: '0.9.131' }
            : node.upgradeAvailability
      }))
    })
  );
  const pushed: string[] = [];
  let failNodeB = true;
  const detached = Promise.withResolvers<void>();
  let leaving = false;
  await page.route(/\/api\/nodes\/[^/]+\/upgrade$/, async (route) => {
    const id = route.request().url().split('/').at(-2)!;
    pushed.push(id);
    if (leaving) {
      await detached.promise;
      if (id === 'node-a') return json(route, { status: 'PENDING_CONFIRMATION' });
    }
    if (id === 'node-b' && failNodeB)
      return route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'NODE_OFFLINE', message: 'Node offline', requestId: 'bulk-mock-1' }
        })
      });
    return json(route, {});
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '节点', exact: true }).click();
  const panel = page.locator('.resource-management-panel');
  await expect(panel.getByRole('cell', { name: '可升级乙' })).toBeVisible();
  await expect(panel.getByRole('cell', { name: '可升级丙' })).toHaveCount(0);
  await panel.getByPlaceholder('请输入名称或 ID').fill('可升级甲');
  await expect(panel.getByRole('cell', { name: '可升级乙' })).toHaveCount(0);
  await panel.getByRole('button', { name: '推送全部' }).click();
  const confirmation = page.getByRole('dialog', { name: '推送全部升级' });
  await expect(confirmation).toContainText('3 台可升级节点');
  await confirmation.getByRole('button', { name: '取消' }).click();
  expect(pushed).toEqual([]);
  await panel.getByRole('button', { name: '推送全部' }).click();
  await confirmation.getByRole('button', { name: '推送全部' }).click();
  const report = page.locator('.bulk-upgrade-result');
  await expect(report).toContainText(/已推送 2 台，失败 1 台：可升级乙/);
  await expect(report).toContainText('NODE_OFFLINE');
  await report.getByRole('button', { name: '关闭', exact: true }).click();
  expect(pushed).toEqual(['node-a', 'node-b', 'node-c']);
  failNodeB = false;
  await panel.getByRole('button', { name: '推送全部' }).click();
  await confirmation.getByRole('button', { name: '推送全部' }).click();
  await expect(page.getByText('已向 3 台节点推送升级。')).toBeVisible();
  expect(pushed).toEqual(['node-a', 'node-b', 'node-c', 'node-a', 'node-b', 'node-c']);
  upgradeable = false;
  await panel.getByRole('button', { name: '刷新' }).click();
  const noCandidates = page.waitForResponse((r) => /\/api\/(?:management\/)?nodes$/u.test(r.url()));
  await panel.getByRole('button', { name: '推送全部' }).click();
  await noCandidates;
  await expect(panel.getByRole('button', { name: '推送全部' })).toBeEnabled();
  await expect(confirmation).toHaveCount(0);
  expect(pushed).toHaveLength(6);
  upgradeable = true;
  canManageNodeC = false;
  pendingNodeA = true;
  await panel.getByRole('button', { name: '刷新' }).click();
  await panel.getByRole('button', { name: '推送全部' }).click();
  await expect(confirmation).toContainText('1 台可升级节点');
  await confirmation.getByRole('button', { name: '取消' }).click();
  expect(pushed).toHaveLength(6);
  leaving = true;
  pendingNodeA = false;
  failNodeB = true;
  await panel.getByRole('button', { name: '推送全部' }).click();
  try {
    await confirmation.getByRole('button', { name: '推送全部' }).click();
    await expect.poll(() => pushed.slice(6)).toEqual(['node-a']);
    await page.getByRole('button', { name: '工作区', exact: true }).click();
    await expect(panel.getByRole('button', { name: '推送全部' })).toHaveCount(0);
  } finally {
    detached.resolve();
  }
  await expect(report).toHaveCount(1);
  await expect(report).toContainText('已推送 0 台，失败 1 台：可升级乙');
  await expect(report).toContainText('NODE_OFFLINE');
  await report.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(
    page
      .locator('.mar-message--warning')
      .filter({ hasText: '请求结果待确认，请勿立即重试：可升级甲' })
  ).toHaveCount(1);
  expect(pushed.slice(6)).toEqual(['node-a', 'node-b']);
});
test('Workspace management neither displays nor requests workspace groups', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let groupRequests = 0;
  const resources = {
    nodes: [
      {
        id: 'node-1',
        displayName: '研发节点',
        connected: true,
        disabled: false,
        ownership: { ownerType: 'PERSONAL', ownerUserId: 1 }
      }
    ],
    workspaces: [
      {
        nodeId: 'node-1',
        nodeDisplayName: '研发节点',
        workspaceId: 'workspace-1',
        displayName: '研发工作区',
        groupName: 'Platform',
        ownership: { ownerType: 'PERSONAL', ownerUserId: 1 }
      }
    ]
  };
  await mockResourcePage(page, resources);
  await page.route(/\/api\/nodes$/, (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '研发节点',
          connected: true,
          disabled: false,
          registeredAddress: '127.0.0.1',
          nodeAppVersion: '0.9.63',
          upgradeAvailability: { state: 'CURRENT', targetVersion: '0.9.63' }
        }
      ]
    })
  );
  await page.route('**/api/workspace-groups', (route) => {
    groupRequests += 1;
    return route.fulfill({ status: 500 });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '工作区', exact: true }).click();
  await expect(page.getByRole('cell', { name: '研发工作区', exact: true })).toBeVisible();
  await expect(page.getByText('Platform', { exact: true })).toHaveCount(0);
  expect(groupRequests).toBe(0);
});
test('ADMIN can inspect other users personal resources in management while business trees stay isolated', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.unroute('**/api/auth/me');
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
  await mockManagementLicense(page);
  await mockResourcePage(page, {
    nodes: [
      {
        id: 'other-node',
        displayName: '其他用户节点',
        connected: false,
        disabled: false,
        registrationOnly: true,
        ownerUsername: 'member',
        ownership: { ownerType: 'PERSONAL', ownerUserId: 2 }
      }
    ],
    workspaces: [
      {
        nodeId: 'other-node',
        nodeDisplayName: '其他用户节点',
        workspaceId: 'other-workspace',
        displayName: '其他用户工作区',
        registrationOnly: true,
        ownerUsername: 'member',
        ownership: { ownerType: 'PERSONAL', ownerUserId: 2 }
      }
    ]
  });
  await page.route('**/api/management/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'other-node',
          displayName: '其他用户节点',
          connected: false,
          disabled: false,
          ownerUserId: 2,
          ownerUsername: 'member',
          nodeAppVersion: '0.9.1',
          upgradeAvailability: { state: 'CURRENT', targetVersion: '0.9.1' }
        }
      ]
    })
  );
  await page.route('**/api/organizations', (route) => json(route, { organizations: [] }));
  // Entering management loads the user page; the owner filter reads the full snapshot.
  await page.route('**/api/enterprise/users*', (route) =>
    json(
      route,
      new URL(route.request().url()).searchParams.has('page')
        ? { users: [], page: 1, pageSize: 20, total: 0, hasMore: false }
        : { users: [] }
    )
  );
  let pathReads = 0;
  await page.route('**/api/workspaces?nodeId=other-node', (route) => {
    pathReads++;
    return json(route, { workspaces: [{ id: 'other-workspace', path: '/workspace' }] });
  });
  await page.route('**/api/environment-secrets**', (route) => json(route, { secrets: [] }));

  await page.route(
    '**/api/connectors/nodes/other-node/workspaces/other-workspace/overrides',
    (route) => json(route, { overrides: [] })
  );
  await page.route('**/api/workspaces/other-workspace/git-policy?nodeId=other-node', (route) =>
    json(route, { preserveGitConfig: false })
  );
  await page.goto('/console');
  await expect(page.getByRole('button', { name: '管理', exact: true })).toBeVisible();
  await expect(page.getByText('其他用户节点', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '节点', exact: true }).click();
  await expect(page.locator('.workbench-header .breadcrumb strong')).toHaveText('节点');
  await expect(page.getByRole('cell', { name: '其他用户节点', exact: true })).toBeVisible();

  await page.getByRole('button', { name: '工作区', exact: true }).click();
  await expect(page.locator('.workbench-header .breadcrumb strong')).toHaveText('工作区');
  await expect(page.getByRole('cell', { name: '其他用户工作区', exact: true })).toBeVisible();
  await page.locator('.resource-management-panel .mar-ui-table__row').first().click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(pathReads).toBe(0);
  await expect(page.locator('.resource-management-panel .mar-row-actions button')).toHaveText([
    '删除'
  ]);
  await expect(page.getByRole('radio', { name: '全部工作区' })).toBeChecked();
});
test('ADMIN enables hosting only on organization Nodes and can disable existing hosting', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.unroute('**/api/auth/me');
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
      nodes: [
        {
          id: 'personal-node',
          displayName: '个人托管节点',
          connected: true,
          disabled: false,
          ownership: { ownerType: 'PERSONAL', ownerUserId: 1 }
        },
        {
          id: 'node-1',
          displayName: '托管节点',
          connected: true,
          disabled: false,
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 }
        }
      ],
      page: 1,
      pageSize: 20,
      total: 2,
      hasMore: false,
      workspaces: []
    })
  );
  await page.route('**/api/management/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'personal-node',
          displayName: '个人托管节点',
          connected: true,
          disabled: false,
          ownerUserId: 1,
          ownerUsername: 'admin',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.37',
          nodeVersion: process.version,
          capabilities: {
            marAgent: { available: true, version: '0.9.37' },
            conversationHosting: {
              state: 'DISABLED',
              apiVersion: 1,
              acceptsNewConversations: false,
              supportsExistingConversations: false,
              capacity: 'AVAILABLE'
            },
            computerUse: {
              apiVersion: 1,
              enabled: false,
              state: 'DISABLED',
              backend: 'PYAUTOGUI',
              supportsScreenshot: false,
              supportsInput: false,
              supportsUnicodePaste: false,
              supportsPrimaryDisplay: false,
              measuredAt: 1_788_304_800_000
            }
          },
          upgradeAvailability: { state: 'CURRENT', targetVersion: '0.9.37' }
        },
        {
          id: 'node-1',
          displayName: '托管节点',
          connected: true,
          disabled: false,
          ownerUserId: 1,
          ownerUsername: 'admin',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.37',
          nodeVersion: process.version,
          capabilities: {
            marAgent: { available: true, version: '0.9.37' },
            conversationHosting: {
              state: 'DISABLED',
              apiVersion: 1,
              acceptsNewConversations: false,
              supportsExistingConversations: false,
              capacity: 'AVAILABLE'
            },
            computerUse: {
              apiVersion: 1,
              enabled: false,
              state: 'DISABLED',
              backend: 'PYAUTOGUI',
              supportsScreenshot: false,
              supportsInput: false,
              supportsUnicodePaste: false,
              supportsPrimaryDisplay: false,
              measuredAt: 1_788_304_800_000
            }
          },
          upgradeAvailability: { state: 'CURRENT', targetVersion: '0.9.37' }
        }
      ]
    })
  );
  await page.route('**/api/organizations', (route) =>
    json(route, {
      organizations: [{ id: 1, name: '根组织', parentOrganizationId: null, depth: 0, path: [1] }]
    })
  );
  await page.route(/\/api\/enterprise\/users(?:\?.*)?$/, (route) =>
    json(route, { users: [], page: 1, pageSize: 20, total: 0, hasMore: false })
  );
  await page.route('**/api/runner-usage/status?nodeId=node-1', (route) =>
    json(route, { statuses: [] })
  );
  await page.route('**/api/runner-usage/status?nodeId=personal-node', (route) =>
    json(route, { statuses: [] })
  );
  await page.route('**/api/connectors/nodes/*/overrides', (route) =>
    json(route, { overrides: [] })
  );
  await page.route('**/api/environment-secrets**', (route) => json(route, { secrets: [] }));
  let hostingCapability:
    | {
        readonly state: 'DISABLED';
        readonly apiVersion: 1;
        readonly acceptsNewConversations: false;
        readonly supportsExistingConversations: false;
        readonly capacity: 'AVAILABLE';
      }
    | {
        readonly state: 'AVAILABLE';
        readonly apiVersion: 1;
        readonly sandboxBackend: 'BUBBLEWRAP';
        readonly sandboxPolicyVersion: 1;
        readonly acceptsNewConversations: true;
        readonly supportsExistingConversations: true;
        readonly capacity: 'AVAILABLE';
      } = {
    state: 'DISABLED',
    apiVersion: 1,
    acceptsNewConversations: false,
    supportsExistingConversations: false,
    capacity: 'AVAILABLE'
  };
  let computerUseCapability = { apiVersion: 3, enabled: false };
  let nodeDirectoryRequests = 0;
  await page.route('**/api/nodes', (route) => {
    nodeDirectoryRequests += 1;
    return json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '托管节点',
          registeredAddress: '127.0.0.1',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.37',
          nodeVersion: process.version,
          connected: true,
          disabled: false,
          manageable: true,
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 },
          capabilities: {
            marAgent: { available: true, version: '0.9.37' },
            conversationHosting: hostingCapability,
            computerUse: computerUseCapability
          }
        }
      ]
    });
  });
  const enableRequests: Array<{ readonly csrf: string | undefined; readonly body: string }> = [];
  await page.route('**/api/management/nodes/node-1/conversation-hosting/enable', (route) => {
    enableRequests.push({
      csrf: route.request().headers()['x-csrf-token'],
      body: route.request().postData() ?? ''
    });
    hostingCapability = {
      state: 'AVAILABLE',
      apiVersion: 1,
      sandboxBackend: 'BUBBLEWRAP',
      sandboxPolicyVersion: 1,
      acceptsNewConversations: true,
      supportsExistingConversations: true,
      capacity: 'AVAILABLE'
    };
    return json(route, {
      capability: hostingCapability
    });
  });
  const disableRequests: Array<{ readonly csrf: string | undefined; readonly body: string }> = [];
  await page.route('**/api/management/nodes/node-1/conversation-hosting/disable', (route) => {
    disableRequests.push({
      csrf: route.request().headers()['x-csrf-token'],
      body: route.request().postData() ?? ''
    });
    hostingCapability = {
      state: 'DISABLED',
      apiVersion: 1,
      acceptsNewConversations: false,
      supportsExistingConversations: false,
      capacity: 'AVAILABLE'
    };
    return json(route, {
      capability: hostingCapability
    });
  });
  const computerUseEnableRequests: Array<{
    readonly csrf: string | undefined;
    readonly body: string;
  }> = [];
  await page.route('**/api/management/nodes/node-1/computer-use/enable', (route) => {
    computerUseEnableRequests.push({
      csrf: route.request().headers()['x-csrf-token'],
      body: route.request().postData() ?? ''
    });
    computerUseCapability = { ...computerUseCapability, enabled: true };
    return json(route, { capability: computerUseCapability });
  });
  await page.route('**/api/management/nodes/node-1/conversation-hosting/storage', (route) =>
    json(route, {
      storage: {
        hostedStorageUsedBytes: 0,
        filesystemTotalBytes: 100_000,
        filesystemAvailableBytes: 100_000,
        filesystemUsageBasisPoints: 0,
        capacity: 'AVAILABLE',
        acceptsNewConversations: true,
        automaticCleanupInactiveDays: 60,
        measuredAt: 1_788_304_800_000
      }
    })
  );

  await page.goto('/console');
  await expect.poll(() => nodeDirectoryRequests).toBeGreaterThanOrEqual(1);
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '节点', exact: true }).click();
  await page.getByRole('button', { name: '个人托管节点', exact: true }).click();
  const personalDetails = page.getByRole('dialog', { name: '节点详情' });
  await expect(personalDetails).toBeVisible();
  await expect(
    personalDetails.getByRole('button', { name: '启用对话承载', exact: true })
  ).toHaveCount(0);
  await expect(personalDetails.getByText('对话', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(personalDetails).toHaveCount(0);

  await page.getByRole('button', { name: '托管节点', exact: true }).click();
  const details = page.getByRole('dialog', { name: '节点详情' });
  const enable = details.getByRole('button', { name: '启用对话承载', exact: true });
  await expect(enable).toBeEnabled();
  await expect(enable).toHaveClass(/mar-ui-button--primary/);
  await expect(enable.locator('[data-mar-icon]')).toHaveCount(1);
  await expect(
    details.locator('.mar-detail-descriptions').getByRole('button', { name: '启用对话承载' })
  ).toHaveCount(1);
  const computerUseSwitch = details.getByRole('switch', { name: 'Computer Use', exact: true });
  await expect(computerUseSwitch).not.toBeChecked();
  await expect(computerUseSwitch.locator('xpath=ancestor::dd')).toHaveText('');
  await computerUseSwitch.click();
  await expect.poll(() => computerUseEnableRequests.length).toBe(1);
  expect(computerUseEnableRequests).toEqual([
    { csrf: 'csrf-1', body: JSON.stringify({ enabled: true }) }
  ]);
  await expect(computerUseSwitch).toBeChecked();
  await expect(computerUseSwitch.locator('xpath=ancestor::dd')).toHaveText('');
  await expect(details.locator('.hosting-maintenance-card')).toHaveCount(0);

  await enable.click();
  const confirmation = page.getByRole('dialog').filter({ hasText: '启用对话承载？' });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  expect(enableRequests).toHaveLength(0);

  await enable.click();
  await confirmation.getByRole('button', { name: '启用对话承载', exact: true }).click();

  await expect.poll(() => enableRequests.length).toBe(1);
  expect(enableRequests).toEqual([
    {
      csrf: 'csrf-1',
      body: JSON.stringify({ enabled: true })
    }
  ]);
  await expect.poll(() => nodeDirectoryRequests).toBeGreaterThanOrEqual(2);
  const disable = details.getByRole('button', { name: '禁用对话承载', exact: true });
  await expect(disable).toBeEnabled();
  await expect(disable).toHaveClass(/mar-ui-button--warning/);
  await expect(
    details.locator('.mar-detail-descriptions').getByRole('button', { name: '禁用对话承载' })
  ).toHaveCount(1);
  await expect(disable).not.toHaveClass(/mar-ui-button--primary/);
  await expect(disable.locator('.mar-icon')).toHaveCount(1);
  await expect(page.getByText('对话承载已启用。', { exact: true })).toBeVisible();
  const maintenanceCard = details.locator('.hosting-maintenance-card');
  await expect(maintenanceCard.getByRole('heading', { name: '对话存储维护' })).toBeVisible();
  const baseRadius = await details.evaluate((element) =>
    getComputedStyle(element).getPropertyValue('--mar-radius-control').trim()
  );
  expect(baseRadius).not.toBe('');
  await expect(maintenanceCard).toHaveCSS('border-radius', baseRadius);
  await expect(maintenanceCard.locator('.capacity-readout')).toHaveCSS('border-radius', baseRadius);
  await expect(maintenanceCard.locator('.storage-facts')).toHaveCSS('border-radius', baseRadius);

  await disable.click();
  const disableConfirmation = page.getByRole('dialog').filter({ hasText: '禁用对话承载？' });
  await expect(disableConfirmation).toBeVisible();
  await disableConfirmation.getByRole('button', { name: '取消', exact: true }).click();
  expect(disableRequests).toHaveLength(0);

  await disable.click();
  await disableConfirmation.getByRole('button', { name: '禁用对话承载', exact: true }).click();
  await expect.poll(() => disableRequests.length).toBe(1);
  expect(disableRequests).toEqual([{ csrf: 'csrf-1', body: '{}' }]);
  await expect.poll(() => nodeDirectoryRequests).toBeGreaterThanOrEqual(3);
  await expect(details.getByRole('button', { name: '启用对话承载', exact: true })).toBeEnabled();
  await expect(maintenanceCard).toHaveCount(0);
});
