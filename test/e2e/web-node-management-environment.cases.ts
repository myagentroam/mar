import { mockManagementLicense, mockResourcePage } from './support/web-node-management-fixture.js';
import { expect, test } from '@playwright/test';
import { json, mockConsoleApi, write } from './support/web-console-api.js';
import { mockPersonalResources } from './support/web-auth-settings-fixture.js';

test('Node environment secrets use compact metadata lists and reveal values only in details', async ({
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
  await page.route('**/api/resources?*', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '研发节点',
          connected: true,
          disabled: false,
          ownership: { ownerType: 'PERSONAL', ownerUserId: 1 }
        }
      ],
      workspaces: [],
      page: 1,
      pageSize: 20,
      total: 1,
      hasMore: false
    })
  );
  await page.route('**/api/runner-usage/status?nodeId=node-1', (route) =>
    json(route, { statuses: [] })
  );
  await page.route('**/api/environment-secrets**', (route) =>
    json(route, {
      secrets: [
        {
          id: 'secret-1',
          scope: 'NODE',
          name: 'API_TOKEN',
          nodeId: 'node-1',
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
  );
  await page.route('**/api/environment-secrets/secret-1/value', (route) =>
    json(route, { value: 'visible-secret' })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台', exact: true }).click();
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '节点', exact: true }).click();
  await page.getByRole('cell', { name: '研发节点', exact: true }).click();
  const details = page.getByRole('dialog', { name: '节点详情' });
  const spacing = await details.evaluate((element) => {
    const connectors = element.querySelector('.connector-overrides')!.getBoundingClientRect();
    const secrets = element.querySelector('.node-secret-manager')!;
    const section = secrets.parentElement!;
    const divider = section.getBoundingClientRect().top;
    return {
      border: getComputedStyle(section).borderTopWidth,
      above: Math.round(divider - connectors.bottom),
      below: Math.round(secrets.getBoundingClientRect().top - divider - section.clientTop),
      expected: Math.round(parseFloat(getComputedStyle(document.documentElement).fontSize) * 0.75)
    };
  });
  expect(spacing.border).toBe('1px');
  for (const gap of [spacing.above, spacing.below]) {
    expect(gap).toBe(spacing.expected);
    expect(gap).toBeGreaterThanOrEqual(10);
    expect(gap).toBeLessThanOrEqual(16);
  }
  const secretTable = details.locator('.secret-table');
  await expect(secretTable).toBeVisible();
  await expect(secretTable.getByRole('table')).toHaveCSS('font-size', '13px');
  await expect(secretTable.locator('thead th')).toHaveText(['环境变量名', '范围', '操作']);
  await expect(secretTable.getByRole('columnheader').getByRole('button')).toHaveCount(0);
  await expect(details).not.toContainText('visible-secret');
  await expect(details.getByRole('button', { name: '删除', exact: true })).toBeDisabled();
  await expect(details.getByRole('button', { name: '更新' })).toBeDisabled();
  await secretTable.getByRole('button', { name: 'API_TOKEN', exact: true }).click();
  const secret = page.getByRole('dialog', { name: 'API_TOKEN', exact: true });
  await expect(secret).not.toContainText('visible-secret');
  await secret.getByRole('button', { name: '显示密钥值' }).click();
  await expect(secret).toContainText('visible-secret');
  expect(writes.some((entry) => entry.url.includes('/api/environment-secrets/'))).toBe(false);
});
test('Enterprise management exposes role-based sections and disables writes when frozen', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockPersonalResources(page);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true,
      edition: 'ENTERPRISE',
      licenseState: 'ENTERPRISE_FROZEN',
      role: 'ADMIN',
      organizationId: 1,
      managementWritable: false
    })
  );
  await page.route('**/api/license', (route) =>
    json(route, {
      edition: 'ENTERPRISE',
      state: 'ENTERPRISE_FROZEN',
      reason: 'LICENSE_EXPIRED',
      licenseId: 'license-1',
      enterpriseName: '示例企业',
      expiresAt: 253_402_300_799_000,
      managementWritable: false
    })
  );
  await page.route('**/api/license/request-code', (route) =>
    json(route, { requestCode: 'MAR1.random-license-request.checksum' })
  );
  await page.route('**/api/organizations', (route) =>
    json(route, {
      organizations: [
        { id: 1, name: '企业根', parentOrganizationId: null, createdAt: 1, updatedAt: 1 }
      ]
    })
  );
  await page.route(/\/api\/enterprise\/users(?:\?.*)?$/, (route) =>
    json(route, {
      users: [
        {
          id: 2,
          username: 'member',
          email: null,
          nickname: null,
          role: 'MEMBER',
          organizationId: 1,
          fixedAdmin: false,
          enabled: true
        }
      ],
      page: 1,
      pageSize: 20,
      total: 1,
      hasMore: false
    })
  );
  await page.route('**/api/oauth-providers', (route) => json(route, { providers: [] }));
  const auditFixture: { events: Record<string, unknown>[] } = {
    events: [
      {
        id: 'audit-1',
        eventType: 'organization.deleted',
        occurredAt: 1_787_300_000_000,
        result: 'DENIED',
        errorCode: 'RBAC_DENIED',
        actorUserId: 1,
        actorUsername: 'admin',
        authenticationMethod: 'PASSWORD',
        providerId: null,
        requestId: 'request-1',
        operationId: 'operation-1',
        targetType: 'ORGANIZATION',
        targetId: '2',
        organizationId: 2,
        nodeId: null,
        workspaceId: null,
        agentSessionId: null,
        runId: null,
        clientMessageId: null,
        inputMode: null,
        targetName: 'Audit target team',
        metadata: { action: 'DELETE', before: { name: 'Audit target team' } }
      },
      {
        id: 'audit-2',
        eventType: 'session.command.execute',
        occurredAt: 1_787_299_000_000,
        result: 'SUCCESS',
        errorCode: null,
        actorUserId: 1,
        actorUsername: 'admin',
        authenticationMethod: 'PASSWORD',
        providerId: null,
        requestId: 'request-2',
        operationId: 'operation-2',
        targetType: null,
        targetId: null,
        organizationId: null,
        nodeId: 'node-1',
        workspaceId: null,
        agentSessionId: null,
        runId: null,
        clientMessageId: null,
        inputMode: null,
        metadata: { action: 'session.command.execute' }
      },
      {
        id: 'audit-3',
        eventType: 'operation',
        occurredAt: 1_787_298_000_000,
        result: 'SUCCESS',
        errorCode: null,
        actorUserId: 1,
        actorUsername: 'admin',
        authenticationMethod: 'PASSWORD',
        providerId: null,
        requestId: 'request-3',
        operationId: 'operation-3',
        targetType: null,
        targetId: null,
        organizationId: null,
        nodeId: null,
        workspaceId: null,
        agentSessionId: null,
        runId: null,
        clientMessageId: null,
        inputMode: null,
        metadata: { action: 'PATCH /api/future-domain/:id' }
      }
    ]
  };
  auditFixture.events.push(
    {
      ...auditFixture.events[0],
      id: 'audit-4',
      eventType: 'image_model.created',
      result: 'SUCCESS',
      errorCode: null,
      targetType: 'IMAGE_MODEL',
      targetName: 'Team image model',
      metadata: {}
    },
    {
      ...auditFixture.events[0],
      id: 'audit-5',
      eventType: 'system_setting.updated',
      result: 'SUCCESS',
      errorCode: null,
      targetType: 'SYSTEM_SETTING',
      targetName: 'SMTP settings',
      metadata: {}
    },
    {
      ...auditFixture.events[0],
      id: 'audit-6',
      eventType: 'user.updated',
      result: 'SUCCESS',
      errorCode: null,
      targetType: 'USER',
      targetName: 'Membership change',
      metadata: { before: { role: 'MEMBER' }, after: { role: 'ORG_ADMIN' } }
    }
  );
  const namedTime = await page.evaluate(() => new Date(2026, 9, 11, 19, 41, 4).getTime());
  const midnight = await page.evaluate(() => new Date(2026, 9, 11, 0, 0, 0).getTime());
  auditFixture.events.push(
    {
      ...auditFixture.events[0],
      id: 'audit-7',
      eventType: 'shared_conversation_input_accepted',
      occurredAt: namedTime,
      result: 'SUCCESS',
      errorCode: null,
      targetType: 'SESSION',
      targetId: 'session-named',
      targetName: 'Named audit session',
      nodeId: 'node-named',
      workspaceId: 'workspace-named',
      agentSessionId: 'session-named',
      metadata: {
        nodeName: 'Build host',
        workspaceName: 'Document project',
        sessionName: 'Named audit session',
        organizationName: 'Audit team'
      }
    },
    {
      ...auditFixture.events[0],
      id: 'audit-8',
      eventType: 'node_display_name_updated',
      occurredAt: midnight,
      result: 'SUCCESS',
      errorCode: null,
      targetType: 'NODE',
      targetId: 'node-renamed',
      nodeId: 'node-renamed',
      targetName: 'Historical Node',
      metadata: { nodeName: 'Historical Node', organizationName: 'Audit team' }
    }
  );
  await page.route('**/api/audit-events/audit-7', (route) => json(route, auditFixture.events[6]));
  await page.route('**/api/audit-events?*', (route) =>
    json(route, {
      ...auditFixture,
      page: 1,
      pageSize: 20,
      total: auditFixture.events.length,
      hasMore: false
    })
  );
  await page.route('**/api/audit-events/audit-1', (route) => json(route, auditFixture.events[0]));
  await page.route('**/api/audit-events/audit-6', (route) => json(route, auditFixture.events[5]));
  await page.route('**/api/system-settings', (route) => json(route, { auditRetentionDays: 180 }));
  await mockResourcePage(page, { nodes: [], workspaces: [] });
  await page.route('**/api/management/nodes', (route) => json(route, { nodes: [] }));
  await page.route('**/api/environment-secrets*', (route) =>
    json(route, { secrets: [], page: 1, pageSize: 20, total: 0, hasMore: false })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await expect(page.getByText(/企业 License 已冻结/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'License', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '系统信息' }).click();
  await expect(page.getByRole('tab', { name: '运行状态' })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.getByRole('tab', { name: '版本与授权' }).click();
  await expect(page.getByLabel('MyAgentRoam 版本')).toContainText('MyAgentRoam');
  await expect(page.locator('.system-brand img')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'License 授权' })).toBeVisible();
  await expect(page.getByText('企业版', { exact: true })).toBeVisible();
  await expect(page.locator('.license-version .mar-ui-tag')).toHaveText('过期');
  await expect(page.getByText('主机指纹')).toHaveCount(0);
  await expect(page.locator('.license-code-input input')).toHaveValue(
    'MAR1.random-license-request.checksum'
  );
  await expect(page.getByText('永久有效')).toBeVisible();
  await expect(page.getByRole('button', { name: '复制 License 申请码' })).toBeEnabled();
  await expect(
    page.locator('.license-code-input .mar-ui-input__append').getByRole('button')
  ).toBeVisible();
  await expect(page.getByRole('button', { name: '组织', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '用户', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '节点', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '工作区', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'OAuth 登录来源', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '操作审计' })).toBeVisible();
  await expect(page.getByRole('button', { name: '系统配置' })).toBeVisible();
  await expect(page.getByRole('button', { name: '环境密钥', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '环境密钥', exact: true }).click();
  await expect(page.locator('.workbench-header .breadcrumb strong')).toHaveText('环境密钥');
  await expect(page.getByRole('button', { name: '新增环境密钥' })).toHaveCount(0);

  await page.getByRole('button', { name: 'OAuth 登录来源', exact: true }).click();
  await expect(page.getByRole('button', { name: '添加来源' })).toBeDisabled();
  expect(
    await page
      .locator('.oauth-management')
      .getByRole('columnheader', { name: '操作' })
      .evaluate((element) => Math.round(element.getBoundingClientRect().width))
  ).toBeGreaterThanOrEqual(300);

  await page.getByRole('button', { name: '组织', exact: true }).click();
  await expect(page.getByRole('columnheader', { name: '组织名称' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '组织 ID' })).toBeVisible();
  await expect(page.getByRole('button', { name: '编辑', exact: true }).first()).toBeDisabled();
  await expect(page.getByRole('button', { name: '新增下级' }).first()).toBeDisabled();
  await page.getByRole('button', { name: '用户', exact: true }).click();
  await expect(page.getByRole('button', { name: '用户', exact: true })).toHaveCSS(
    'border-radius',
    '8px'
  );
  await expect(page.getByRole('button', { name: '创建用户' })).toBeDisabled();
  await expect(page.locator('.mar-ui-table').getByText('成员', { exact: true })).toBeVisible();
  await expect(page.locator('.mar-management-page .mar-ui-table')).toHaveCSS('font-size', '13px');
  await expect(page.locator('.mar-row-actions').first()).toHaveCSS('white-space', 'nowrap');
  await expect(page.getByRole('button', { name: '重置密码' })).toHaveCSS('font-size', '12px');
  const filters = page.locator('.mar-management-page .mar-filter-row');
  await expect(filters.getByRole('combobox')).toHaveCount(3);
  await expect(
    page
      .locator('.mar-ui-input')
      .filter({ has: page.getByPlaceholder('请输入用户、邮箱或显示名称') })
  ).toHaveCSS('min-height', '30px');
  const organizationFilter = filters.getByPlaceholder('请选择组织');
  await expect(organizationFilter).toBeVisible();
  await expect(organizationFilter).toHaveCSS('font-size', '13px');
  expect(
    await organizationFilter.evaluate(
      (element) => getComputedStyle(element, '::placeholder').fontSize
    )
  ).toBe('13px');
  await expect(page.getByRole('button', { name: '重置密码' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '删除', exact: true })).toBeDisabled();

  await page.getByRole('button', { name: '节点', exact: true }).click();
  await expect(page.getByPlaceholder('请输入名称或 ID')).toBeVisible();
  await expect(page.locator('.mar-resource-filters').getByRole('combobox')).toHaveCount(2);
  await expect(page.getByRole('combobox', { name: /状态/ })).toBeVisible();
  await expect(page.getByRole('cell', { name: '无数据', exact: true })).toBeVisible();

  await page.getByRole('button', { name: '操作审计' }).click();
  await expect(page.getByText('组织: 删除', { exact: true })).toBeVisible();
  await expect(page.getByText('Session: 执行命令', { exact: true })).toBeVisible();
  await expect(page.getByText('其他: 历史操作', { exact: true })).toBeVisible();
  await expect(page.getByText('图片模型: 创建', { exact: true })).toBeVisible();
  await expect(page.getByText('系统配置: 修改', { exact: true })).toBeVisible();
  await expect(page.getByText('POST /api/runner-commands', { exact: true })).toHaveCount(0);
  await expect(page.getByText('PATCH /api/future-domain/:id', { exact: true })).toHaveCount(0);
  await expect(page.getByText('已拒绝', { exact: true })).toBeVisible();
  const auditTable = page.locator('.audit-management .mar-ui-table');
  await expect(auditTable.getByRole('columnheader', { name: '错误' })).toHaveCount(0);
  await expect(auditTable.getByRole('columnheader', { name: '操作', exact: true })).toHaveCount(0);
  const auditRow = auditTable.locator('.mar-ui-table__row').filter({ hasText: '已拒绝' });
  await expect(auditRow.getByRole('button', { name: '查看', exact: true })).toHaveCount(0);
  await auditRow.click();
  const auditDetails = page.getByRole('dialog', { name: /^(审计详情|Audit Details)$/ });
  await expect(auditDetails).toContainText('权限不足');
  await expect(auditDetails.getByText('请求 ID', { exact: true })).toBeVisible();
  await expect(
    auditDetails.locator('.mar-ui-descriptions__label').getByText('组织', { exact: true })
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(auditDetails).toBeHidden();
  await auditTable.locator('.mar-ui-table__row').filter({ hasText: 'Membership change' }).click();
  await expect(auditDetails).toContainText('角色');
  await expect(auditDetails).toContainText('成员');
  await expect(auditDetails).toContainText('组织管理员');
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent('storage', { key: 'mar.locale.v2', newValue: 'en-US' }))
  );
  await expect(page.getByText('Image model: Create', { exact: true })).toBeVisible();
  await expect(page.getByText('System setting: Update', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('Organization administrator');
  await expect(page.getByRole('dialog')).toContainText('Member');
  expect(
    await page
      .getByRole('dialog')
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1)
  ).toBe(true);
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent('storage', { key: 'mar.locale.v2', newValue: 'zh-CN' }))
  );
  await expect(auditDetails).toContainText('组织管理员');
  await page.keyboard.press('Escape');
  await expect(auditDetails).toBeHidden();

  await auditTable.locator('.mar-ui-table__row').filter({ hasText: 'Named audit session' }).click();
  await expect(auditDetails).toContainText('Session: 发送消息');
  await expect(auditDetails).toContainText('19:41:04');
  for (const text of [
    'Build host / node-named',
    'Document project / workspace-named',
    'Named audit session / session-named',
    'Audit team / 2',
    'admin / 1'
  ])
    await expect(auditDetails.getByText(text, { exact: true }).first()).toBeVisible();
  await expect(
    auditDetails.locator('.mar-ui-descriptions__label').getByText('Node', { exact: true })
  ).toBeVisible();
  await expect(
    auditDetails.locator('.mar-ui-descriptions__label').getByText('Workspace', { exact: true })
  ).toBeVisible();
  await expect(
    auditDetails.locator('.mar-ui-descriptions__label').getByText('Session', { exact: true })
  ).toBeVisible();
  await expect(auditDetails.getByText('节点 ID', { exact: true })).toHaveCount(0);
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent('storage', { key: 'mar.locale.v2', newValue: 'en-US' }))
  );
  await expect(auditDetails).toContainText('Session: Send message');
  await expect(auditDetails).toContainText('19:41:04');
  await expect(auditDetails).not.toContainText(/\b(?:AM|PM)\b/);
  await expect(
    auditTable.locator('.mar-ui-table__row').filter({ hasText: 'Historical Node' })
  ).toContainText('Node: Rename');
  await expect(
    auditTable.locator('.mar-ui-table__row').filter({ hasText: 'Historical Node' })
  ).toContainText('00:00:00');
  await page.keyboard.press('Escape');
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent('storage', { key: 'mar.locale.v2', newValue: 'zh-CN' }))
  );

  await page.getByRole('button', { name: '系统配置' }).click();
  const frozenSettingNames = [
    '审计保留天数',
    '空闲自动升级',
    '使用资源 URL',
    '邮件SMTP配置',
    'Web Push 离线推送',
    'HTML 预览域名'
  ];
  await expect(page.getByRole('button', { name: '编辑' })).toHaveCount(frozenSettingNames.length);
  for (const name of frozenSettingNames) {
    const row = page
      .getByRole('row')
      .filter({ has: page.getByRole('cell', { name, exact: true }) });
    await expect(row.getByRole('button', { name: '编辑', exact: true })).toBeDisabled();
  }
  await expect(page.getByRole('button', { name: '保存' })).toHaveCount(0);
});
for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`System configuration omits deployment keys and never requests the retired API (${locale})`, async ({
    page
  }) => {
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await mockPersonalResources(page);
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
    let authenticated = false;
    await page.route('**/api/auth/me', (route) =>
      json(route, authenticated ? admin : { authenticated: false, mustChangePassword: false })
    );
    await page.route('**/api/auth/login', (route) => {
      authenticated = true;
      return json(route, admin);
    });
    let settingsRequests = 0;
    await page.route('**/api/system-settings', (route) => {
      settingsRequests += 1;
      return json(route, {
        htmlPreviewOrigin: '',
        smtpConfiguration: '{}'
      });
    });
    const retiredRequests: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (
        path === '/api/system-settings/management-key' ||
        path === '/api/system-settings/skill-tls'
      )
        retiredRequests.push(request.method());
    });
    const text =
      locale === 'zh-CN'
        ? {
            login: '进入控制台',
            admin: '管理',
            settings: '系统配置',
            refresh: '刷新',
            smtp: '邮件SMTP配置',
            key: '运维管理密钥'
          }
        : {
            login: 'Open console',
            admin: 'Admin',
            settings: 'System Configuration',
            refresh: 'Refresh',
            smtp: 'Email SMTP configuration',
            key: 'Operations management key'
          };
    await page.goto('/console');
    await page.getByRole('button', { name: text.login }).click();
    await page.getByRole('button', { name: text.admin, exact: true }).click();
    await page.getByRole('button', { name: text.settings }).click();
    await expect(page.locator('.mar-ui-table__row').filter({ hasText: text.smtp })).toBeVisible();
    await expect(page.getByText(text.key, { exact: true })).toHaveCount(0);
    await expect(page.locator('.mar-ui-table__row').filter({ hasText: 'skills.sh' })).toHaveCount(
      0
    );
    await page.getByRole('button', { name: text.refresh, exact: true }).click();
    await expect.poll(() => settingsRequests).toBe(2);
    await expect(page.locator('.mar-ui-loading')).toHaveCount(0);
    expect(retiredRequests).toEqual([]);
  });
}
test('System settings consistently edit before saving and reuse snapshot APIs and feedback', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  const settings = { auditRetentionDays: 180, useResourceUrl: true };
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockPersonalResources(page);
  let authenticated = false;
  const admin = {
    authenticated: true,
    userId: 1,
    mustChangePassword: false,
    username: 'admin',
    isAdmin: true,
    edition: 'COMMUNITY' as const,
    licenseState: 'COMMUNITY' as const,
    role: 'ADMIN' as const,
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
  await page.route('**/api/system-settings', (route) => json(route, { ...settings }));
  await page.route('**/api/system-settings/*', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (path.endsWith('/audit-retention')) settings.auditRetentionDays = Number(body.days);
    if (path.endsWith('/mar-agent-resource-input'))
      settings.useResourceUrl = Boolean(body.useResourceUrl);
    await write(route, writes, { ...settings });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '系统配置' }).click();

  const auditRow = page.locator('.mar-ui-table__row').filter({ hasText: '审计保留天数' });
  const resourceUrlRow = page.locator('.mar-ui-table__row').filter({ hasText: '使用资源 URL' });
  const resourceUrlSwitch = resourceUrlRow.getByRole('switch');
  // Deployment settings are a complete configuration catalog, not a paged query.
  await expect(page.locator('.management-pagination .mar-ui-pagination')).toHaveCount(0);
  await expect(auditRow.getByRole('spinbutton')).toHaveCount(0);
  await expect(resourceUrlSwitch).toBeDisabled();

  await auditRow.getByRole('button', { name: '编辑' }).click();
  await expect(auditRow.getByRole('spinbutton')).toBeVisible();
  await auditRow.getByRole('spinbutton').fill('365');
  await auditRow.getByRole('button', { name: '取消' }).click();
  await expect(auditRow.getByRole('spinbutton')).toHaveCount(0);
  await expect(auditRow.getByText('180', { exact: true })).toBeVisible();

  await auditRow.getByRole('button', { name: '编辑' }).click();
  await auditRow.getByRole('spinbutton').fill('365');
  await auditRow.getByRole('button', { name: '保存' }).click();
  await expect(page.getByText('系统配置已保存')).toBeVisible();
  await expect(auditRow.getByText('365', { exact: true })).toBeVisible();

  await resourceUrlRow.getByRole('button', { name: '编辑' }).click();
  await expect(resourceUrlSwitch).toBeEnabled();
  await resourceUrlSwitch.click();
  await resourceUrlRow.getByRole('button', { name: '取消' }).click();
  await expect(resourceUrlSwitch).toBeDisabled();
  await expect(resourceUrlSwitch).toBeChecked();

  await resourceUrlRow.getByRole('button', { name: '编辑' }).click();
  await resourceUrlSwitch.click();
  await resourceUrlRow.getByRole('button', { name: '保存' }).click();
  await expect(page.getByText('系统配置已保存').last()).toBeVisible();
  await expect(resourceUrlSwitch).toBeDisabled();
  await expect(resourceUrlSwitch).not.toBeChecked();

  expect(writes.filter((entry) => entry.url.includes('/api/system-settings/'))).toEqual([
    expect.objectContaining({
      url: expect.stringContaining('/api/system-settings/audit-retention'),
      body: JSON.stringify({ days: 365 })
    }),
    expect.objectContaining({
      url: expect.stringContaining('/api/system-settings/mar-agent-resource-input'),
      body: JSON.stringify({ useResourceUrl: false })
    })
  ]);
});
test('Node details enable Usage only for official OAuth Runners and show normalized quota windows', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockPersonalResources(page);
  await page.route('**/api/runner-usage/status?nodeId=node-1', (route) =>
    json(route, {
      statuses: [
        { runner: 'codex', available: true, reasonCode: null },
        { runner: 'claude-code', available: false, reasonCode: 'OFFICIAL_OAUTH_REQUIRED' }
      ]
    })
  );
  await page.route('**/api/runner-usage?nodeId=node-1&runner=codex', (route) =>
    json(route, {
      usage: {
        runner: 'codex',
        windows: [
          { id: 'primary_window', label: '5 小时额度', usedPercentage: 42, resetsAt: null },
          { id: 'secondary_window', label: '7 天额度', usedPercentage: 71, resetsAt: null }
        ],
        fetchedAt: 1_785_000_000_000,
        cached: false
      }
    })
  );
  await page.route('**/api/connectors/nodes/node-1/overrides', (route) =>
    json(route, {
      overrides: [
        {
          instanceId: 'imagegen-personal',
          name: 'connectors.imagegen.name',
          shadowed: true,
          packageId: 'imagegen',
          ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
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
          instanceId: 'imagegen-organization',
          name: 'connectors.imagegen.name',
          packageId: 'imagegen',
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 17 },
          enabled: true,
          mode: 'ON',
          effectiveEnabled: true,
          source: 'NODE',
          revision: 'r1',
          syncStatus: 'PENDING',
          targetVersion: '1.0.0',
          installedVersion: '0.9.0'
        }
      ]
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '节点', exact: true }).click();
  await page.locator('.resource-management-panel .mar-ui-table__row').first().click();
  const details = page.getByRole('dialog', { name: '节点详情' });
  await expect(details.getByRole('heading', { name: '连接器目标设置' })).toBeVisible();
  const connectorRows = details
    .getByRole('region', { name: '连接器目标设置' })
    .getByRole('row')
    .filter({ has: page.getByRole('combobox') });
  await expect(connectorRows).toHaveCount(2);
  await expect(connectorRows.nth(0).getByRole('cell')).toHaveText(
    ['图片生成', '已被覆盖', '已就绪', '默认'],
    { useInnerText: true }
  );
  await expect(connectorRows.nth(1).getByRole('cell')).toHaveText(
    ['图片生成', '启用', '同步中', '开启'],
    { useInnerText: true }
  );
  await expect(connectorRows.nth(1).getByRole('combobox')).toHaveAccessibleName(
    '图片生成 · 组织 17'
  );
  await expect(connectorRows.nth(1)).not.toContainText('多个开启来源');
  const usageButtons = details.getByRole('button', { name: '用量' });
  await expect(usageButtons).toHaveCount(2);
  await expect(usageButtons.nth(0)).toBeEnabled();
  await expect(usageButtons.nth(1)).toBeDisabled();
  await usageButtons.nth(0).click();
  const usage = page.getByRole('dialog', { name: 'Codex 用量' });
  await expect(usage.getByText('5 小时额度', { exact: true })).toBeVisible();
  await expect(usage.getByText('7 天额度', { exact: true })).toBeVisible();
  await expect(usage).toContainText('42%');
  await expect(usage).toContainText('71%');
  await expect(usage).not.toContainText('缓存');
  await usage.getByRole('button', { name: '关闭', exact: true }).click();
});
test('Mobile detail lists use shared layout and constrain long content overflow', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockPersonalResources(page);
  const claudeAgentTitle =
    'Claude Code · 2.1.150 (Claude Code desktop integration build 2026.08.30)';
  await page.route('**/api/connectors/nodes/node-1/overrides', (route) =>
    json(route, { overrides: [] })
  );
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.22',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            codex: { available: true, version: '0.146' },
            claudeCode: {
              available: true,
              version: '2.1.150 (Claude Code desktop integration build 2026.08.30)'
            }
          }
        }
      ]
    })
  );
  await page.route('**/api/runner-usage/status?nodeId=node-1', (route) =>
    json(route, { statuses: [] })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '节点', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 720 });
  await page.locator('.resource-management-panel .mar-ui-table__row').first().click();

  const details = page.getByRole('dialog', { name: '节点详情' });
  const descriptions = details.locator('.mar-detail-descriptions');
  const claudeAgent = details.locator('.supported-agent-label').filter({ hasText: 'Claude Code' });
  await expect(descriptions).toBeVisible();
  await expect(claudeAgent).toHaveCSS('white-space', 'nowrap');
  await expect
    .poll(() => claudeAgent.evaluate((element) => element.scrollWidth > element.clientWidth))
    .toBe(true);
  await claudeAgent.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await claudeAgent.hover();
  await expect(page.getByRole('tooltip')).toHaveText(claudeAgentTitle);
  const overflow = await descriptions.evaluate((element) => {
    return element.scrollWidth > Math.ceil(element.clientWidth + 1);
  });
  expect(overflow).toBe(false);
});
test('Resource filters align left on desktop and keep actions accessible after mobile reflow', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockPersonalResources(page);

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '节点', exact: true }).click();

  const header = page.locator('.workbench-header');
  const breadcrumb = header.locator('.breadcrumb');
  await expect(breadcrumb).toHaveCSS('align-items', 'baseline');
  await expect(breadcrumb.locator('[data-mar-icon="chevron-right"]')).toHaveCount(1);

  const filters = page.locator('.mar-resource-filters');
  await expect(filters).toBeVisible();
  const nodeDesktopLayout = await filters
    .locator(':scope > .mar-filter-field')
    .evaluateAll((fields) => {
      const container = fields[0]?.parentElement?.getBoundingClientRect();
      const rects = fields.map((field) => field.getBoundingClientRect());
      return {
        count: rects.length,
        topSpread:
          Math.max(...rects.map((rect) => rect.top)) - Math.min(...rects.map((rect) => rect.top)),
        widthSpread:
          Math.max(...rects.map((rect) => rect.width)) -
          Math.min(...rects.map((rect) => rect.width)),
        leftGap: container === undefined ? Number.NaN : rects[0]!.left - container.left,
        rightGap:
          container === undefined
            ? Number.NaN
            : container.right - Math.max(...rects.map((rect) => rect.right))
      };
    });
  expect(nodeDesktopLayout.count).toBe(3);
  expect(nodeDesktopLayout.topSpread).toBeLessThanOrEqual(1);
  expect(nodeDesktopLayout.widthSpread).toBeLessThanOrEqual(1);
  expect(nodeDesktopLayout.leftGap).toBeLessThanOrEqual(1);
  expect(nodeDesktopLayout.rightGap).toBeGreaterThan(100);

  await page.getByRole('button', { name: '工作区', exact: true }).click();
  await expect(page.locator('.workbench-header .breadcrumb strong')).toHaveText('工作区');
  await expect(filters.locator(':scope > .mar-filter-field')).toHaveCount(2);
  const workspaceDesktopLayout = await filters
    .locator(':scope > .mar-filter-field')
    .evaluateAll((fields) => {
      const container = fields[0]?.parentElement?.getBoundingClientRect();
      const rects = fields.map((field) => field.getBoundingClientRect());
      return {
        count: rects.length,
        topSpread:
          Math.max(...rects.map((rect) => rect.top)) - Math.min(...rects.map((rect) => rect.top)),
        widthSpread:
          Math.max(...rects.map((rect) => rect.width)) -
          Math.min(...rects.map((rect) => rect.width)),
        rightGap:
          container === undefined
            ? Number.NaN
            : container.right - Math.max(...rects.map((rect) => rect.right))
      };
    });
  expect(workspaceDesktopLayout.count).toBe(2);
  expect(workspaceDesktopLayout.topSpread).toBeLessThanOrEqual(1);
  expect(workspaceDesktopLayout.widthSpread).toBeLessThanOrEqual(1);
  expect(workspaceDesktopLayout.rightGap).toBeGreaterThan(100);

  await page.getByRole('button', { name: '节点', exact: true }).click();
  await expect(page.locator('.workbench-header .breadcrumb strong')).toHaveText('节点');
  await expect(filters.locator(':scope > .mar-filter-field')).toHaveCount(3);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(header).toHaveCSS('min-block-size', '42px');
  await expect(header).toHaveCSS('padding-inline-start', '0px');
  await expect(header.getByRole('button').first()).toBeInViewport({ ratio: 1 });
  await expect(header).toHaveCSS('padding-inline-end', '14px');
  await expect(breadcrumb).toHaveCSS('align-items', 'baseline');
  const layout = await filters.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      filterLeft: rect.left,
      filterRight: rect.right,
      filterClientWidth: element.clientWidth,
      filterScrollWidth: element.scrollWidth,
      viewportWidth: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth
    };
  });
  expect(layout.filterLeft).toBeGreaterThanOrEqual(0);
  expect(layout.filterRight).toBeLessThanOrEqual(layout.viewportWidth);
  expect(layout.filterScrollWidth).toBeLessThanOrEqual(layout.filterClientWidth);
  expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth);
  await expect(page.getByRole('columnheader', { name: '操作', exact: true })).not.toHaveCSS(
    'position',
    'sticky'
  );
  const tableScroll = page.locator('.mar-management-page .mar-ui-table__viewport');
  const tableLayout = await tableScroll.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
    return {
      clientWidth: element.clientWidth,
      scrollLeft: element.scrollLeft,
      scrollWidth: element.scrollWidth
    };
  });
  expect(tableLayout.scrollWidth).toBeGreaterThan(tableLayout.clientWidth);
  expect(tableLayout.scrollLeft).toBeGreaterThan(0);
  await expect(page.getByRole('columnheader', { name: '操作', exact: true })).toBeInViewport();
  const rowActions = page.locator('.mar-management-page .mar-row-actions').first();
  const actionLayout = await rowActions.evaluate((element) => {
    const actions = element.getBoundingClientRect();
    const scrollViewport = element.closest('.mar-ui-table__viewport')?.getBoundingClientRect();
    return {
      actionsLeft: actions.left,
      actionsRight: actions.right,
      scrollLeft: scrollViewport?.left ?? 0,
      scrollRight: scrollViewport?.right ?? 0
    };
  });
  expect(actionLayout.actionsLeft).toBeGreaterThanOrEqual(actionLayout.scrollLeft - 1);
  expect(actionLayout.actionsRight).toBeLessThanOrEqual(actionLayout.scrollRight + 1);
  await expect(rowActions.getByRole('button', { name: '编辑', exact: true })).toBeInViewport();
});
test('Enterprise user creation and password reset expose directly copyable temporary credentials', async ({
  page
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          (window as typeof window & { copiedCredential?: string }).copiedCredential = value;
        }
      }
    });
  });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockPersonalResources(page);
  await mockManagementLicense(page);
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
  await page.route('**/api/organizations', (route) =>
    json(route, {
      organizations: [
        { id: 1, name: '企业根', parentOrganizationId: null, createdAt: 1, updatedAt: 1 }
      ]
    })
  );
  await page.route('**/api/enterprise/users*', (route) => {
    if (route.request().method() === 'POST')
      return json(route, {
        user: { id: 3, username: 'new-member' },
        temporaryPassword: 'create-pass'
      });
    return json(route, {
      page: 1,
      pageSize: 20,
      total: 1,
      hasMore: false,
      users: [
        {
          id: 2,
          username: 'member',
          email: null,
          nickname: null,
          role: 'MEMBER',
          organizationId: 1,
          fixedAdmin: false,
          enabled: true
        }
      ]
    });
  });
  await page.route('**/api/management/users/2/reset-password', (route) =>
    json(route, { temporaryPassword: 'reset-pass' })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await page.getByRole('button', { name: '用户', exact: true }).click();
  await page.getByRole('button', { name: '创建用户' }).click();
  const createDialog = page.getByRole('dialog', { name: '创建用户' });
  await createDialog.getByLabel('用户名').fill('new-member');
  await createDialog.getByRole('button', { name: '创建用户', exact: true }).click();
  const credentialDialog = page.getByRole('dialog', { name: '用户已创建' });
  await credentialDialog.getByRole('button', { name: '复制用户名和密码' }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as typeof window & { copiedCredential?: string }).copiedCredential
      )
    )
    .toBe('用户名：new-member\n密码：create-pass');
  await credentialDialog.getByRole('button', { name: '我已保存' }).click();

  await page.getByRole('button', { name: '重置密码', exact: true }).click();
  await page.getByRole('button', { name: '重置密码', exact: true }).last().click();
  const resetDialog = page.getByRole('dialog', { name: '密码已重置' });
  await resetDialog.getByRole('button', { name: '复制用户名和密码' }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as typeof window & { copiedCredential?: string }).copiedCredential
      )
    )
    .toBe('用户名：member\n密码：reset-pass');
});
test('Reload restores CSRF and temporary directories and Workspaces are created only after confirmation', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/workspaces?nodeId=node-1', (route) => {
    if (!writes.some((write) => /\/api\/workspaces$/u.test(write.url))) return route.fallback();
    return json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'DIRECTORY' },
        { id: 'workspace-created', path: '/another-project', kind: 'DIRECTORY' }
      ]
    });
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.reload();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.getByRole('button', { name: '节点操作' }).click();
  await page.getByRole('menuitem', { name: '添加工作区' }).click();
  const selectionPanel = page.locator('.workspace-selection-panel');
  await expect(selectionPanel).toHaveCSS('overflow-y', 'auto');
  await expect(selectionPanel.getByLabel('终端')).toHaveCount(0);
  const upwardButton = selectionPanel.getByLabel('返回上一级');
  await expect(upwardButton).toBeVisible();
  await expect(upwardButton).toContainText('返回上一级');
  await expect(upwardButton).toHaveClass(/mar-ui-button--ghost/);
  const createDirectoryButton = selectionPanel.getByRole('button', { name: '新建目录' });
  await expect(createDirectoryButton.locator('[data-mar-icon]')).toBeVisible();
  const selectCurrentButton = selectionPanel.getByRole('button', { name: '选择当前目录' });
  await expect(selectCurrentButton).toHaveClass(/mar-ui-button/);
  await expect(selectCurrentButton).not.toHaveClass(/mar-ui-button--ghost/);
  await expect(selectionPanel.getByText('从当前 节点的允许根目录开始')).toHaveCount(0);
  const directoryFilter = selectionPanel.getByRole('textbox', { name: '显示过滤' });
  await directoryFilter.fill('missing');
  await expect(selectionPanel.getByText('没有匹配的文件或目录。')).toBeVisible();
  await directoryFilter.clear();
  await expect(selectionPanel.getByText('another-project', { exact: true })).toBeVisible();
  await createDirectoryButton.click();
  const createDirectory = page.getByRole('dialog', { name: '新建目录' });
  await createDirectory.getByPlaceholder('请输入目录名称').fill('nested/project');
  await createDirectory.getByRole('button', { name: '确定', exact: true }).click();
  await expect(createDirectory.getByText('请输入不含路径分隔符的单级目录名称')).toBeVisible();
  await createDirectory.getByPlaceholder('请输入目录名称').fill('temporary-project');
  await createDirectory.getByPlaceholder('请输入目录名称').press('Enter');
  await expect(createDirectory).toHaveCount(0);
  await expect(selectionPanel.getByText('待创建', { exact: true })).toBeVisible();
  await expect(selectionPanel.locator('code')).toContainText('已选择：');
  await expect(selectionPanel.locator('code')).toContainText('/home/node/temporary-project');
  expect(writes).toHaveLength(0);
  await selectionPanel.getByLabel('刷新目录').click();
  await expect(selectionPanel.getByText('待创建', { exact: true })).toHaveCount(0);
  await selectionPanel.getByRole('button', { name: '新建目录' }).click();
  await page
    .getByRole('dialog', { name: '新建目录' })
    .getByPlaceholder('请输入目录名称')
    .fill('temporary-project');
  await page
    .getByRole('dialog', { name: '新建目录' })
    .getByRole('button', { name: '确定', exact: true })
    .click();
  await selectionPanel.getByRole('button', { name: '创建并登记', exact: true }).click();

  const registration = writes.find((write) => /\/api\/workspaces$/u.test(write.url));
  expect(registration).toMatchObject({ csrf: 'csrf-1' });
  expect(JSON.parse(registration!.body)).toMatchObject({
    path: '/home/node',
    createDirectoryName: 'temporary-project'
  });
  await expect(page.getByRole('tab', { name: /another-project/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
});
