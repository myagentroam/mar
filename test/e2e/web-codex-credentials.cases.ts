import {
  credentialId,
  currentCatalogHash,
  refreshedAccessTokenExpiresAt,
  credential,
  importedModel,
  catalog,
  mockManagementShell,
  openManagement,
  chooseNamedCatalogModel
} from './support/web-codex-credentials-fixture.js';
import { expect, test, type Page } from '@playwright/test';
import { XAI_SUBSCRIPTION_BASE_URL } from '../../packages/protocol/src/index.js';
import { json, mockConsoleApi } from './support/web-console-api.js';
async function startLogin(
  page: Page,
  name: string,
  english = false
): Promise<ReturnType<Page['getByRole']>> {
  await page
    .getByRole('button', {
      name: english ? 'Add OAuth credential' : '添加 OAuth 凭据',
      exact: true
    })
    .click();
  const dialog = page.getByRole('dialog', {
    name: english ? 'Add OAuth credential' : '添加 OAuth 凭据'
  });
  await dialog.getByRole('textbox').first().fill(name);
  await dialog
    .getByRole('button', {
      name: english ? 'Start device sign-in' : '开始设备登录',
      exact: true
    })
    .click();
  return page.getByRole('dialog', {
    name: english ? 'Codex device sign-in' : 'Codex 设备登录'
  });
}
async function startGrokLogin(page: Page, name: string): Promise<ReturnType<Page['getByRole']>> {
  await page.getByRole('button', { name: '添加 OAuth 凭据', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '添加 OAuth 凭据' });
  await dialog.getByRole('combobox', { name: '凭据类型', exact: true }).click({ force: true });
  await page.getByRole('option', { name: 'X订阅', exact: true }).click();
  await dialog.getByRole('textbox').first().fill(name);
  await dialog.getByRole('combobox', { name: '代理选择' }).click();
  await page.getByRole('option', { name: '自定义 SOCKS5 地址' }).click();
  await dialog
    .getByLabel('SOCKS5 代理', { exact: true })
    .and(page.locator('input'))
    .fill('socks5://grok-user:grok-password@proxy.example.test:1080');
  await expect(dialog.getByText('实验性功能。', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: '开始设备登录', exact: true }).click();
  return page.getByRole('dialog', { name: 'X订阅登录' });
}
test('Enterprise members can manage their own models and Codex credentials', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page, {
    userId: 2,
    username: 'member',
    isAdmin: false,
    edition: 'ENTERPRISE',
    licenseState: 'ENTERPRISE_VALID',
    role: 'MEMBER',
    organizationId: 5,
    managementWritable: true
  });
  let modelReads = 0;
  await page.route(/\/api\/admin\/mar-agent\/models$/, (route) => {
    modelReads += 1;
    return json(route, { models: [] });
  });
  await page.route(/\/api\/mar-agent\/models$/, (route) => json(route, { models: [] }));
  await page.route('**/api/admin/mar-agent/codex-credentials', (route) =>
    json(route, {
      credentials: [
        credential({
          id: 'credential-member',
          name: 'Member Codex',
          ownership: { ownerType: 'PERSONAL', ownerUserId: 42 }
        })
      ]
    })
  );

  await openManagement(page);

  await expect(page.getByRole('tab', { name: '模型', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect.poll(() => modelReads).toBeGreaterThan(0);
  await page.getByRole('tab', { name: 'OAuth 凭据', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'OAuth 凭据', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  const row = page.locator('.mar-ui-table__row').filter({ hasText: 'Member Codex' });
  await expect(row).toContainText('个人');

  await page.getByRole('button', { name: '添加 OAuth 凭据', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '添加 OAuth 凭据' });
  await expect(dialog.getByText('凭据作用域', { exact: true })).toHaveCount(0);
});
test('Codex credentials appear only after device login and support refresh, testing, and reauthentication', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page);
  let models: ReturnType<typeof importedModel>[] = [];
  let credentials: ReturnType<typeof credential>[] = [];
  let loginSequence = 0;
  const modelCreateBodies: unknown[] = [];
  const modelUpdateBodies: unknown[] = [];
  const loginBodies: unknown[] = [];
  const credentialUpdateBodies: unknown[] = [];
  let savedProxy = 'socks5://proxy-user:proxy-password@proxy.example.test:1080';
  let finishCredentialTest!: () => void;
  const credentialTestPending = new Promise<void>((resolve) => {
    finishCredentialTest = resolve;
  });

  await page.route('**/api/admin/mar-agent/models', (route) => {
    if (route.request().method() === 'GET') return json(route, { models });
    const body = route.request().postDataJSON();
    modelCreateBodies.push(body);
    models = [
      {
        ...importedModel(),
        name: body.name,
        modelId: body.modelId,
        contextWindowTokens: body.contextWindowTokens,
        maxOutputTokens: body.maxOutputTokens
      }
    ];
    return json(route, { model: models[0] }, 201);
  });
  await page.route(/\/api\/admin\/mar-agent\/models\/model-codex-imported$/, (route) => {
    const body = route.request().postDataJSON();
    modelUpdateBodies.push(body);
    models = [{ ...models[0]!, modelId: body.modelId }];
    return json(route, { model: models[0] });
  });
  await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/, (route) =>
    json(route, { credentials })
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}$`),
    async (route) => {
      if (route.request().method() === 'GET')
        return json(route, {
          details: {
            credential: {
              ...credentials[0]!,
              proxy: {
                configured: true,
                host: 'proxy.example.test',
                port: Number(new URL(savedProxy).port),
                hasUsername: true
              }
            },
            socks5Url: savedProxy
          }
        });
      const update = route.request().postDataJSON();
      credentialUpdateBodies.push(update);
      savedProxy = update.socks5Url;
      return json(route, { credential: credentials[0] });
    }
  );
  let catalogReads = 0;
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}/models/load$`),
    (route) => {
      catalogReads += 1;
      return json(route, { catalog: catalog(currentCatalogHash, true) });
    }
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}/usage$`),
    (route) =>
      json(route, {
        usage: {
          runner: 'codex',
          windows: [
            {
              id: 'five_hour',
              label: '5-hour limit',
              usedPercentage: 25,
              resetsAt: Date.now() + 30 * 60 * 1000
            }
          ],
          fetchedAt: Date.now(),
          cached: false,
          profile: {
            lifetimeTokens: 420_200_000,
            currentDayTokens: 7_000_000,
            lastSevenDaysTokens: 31_000_000,
            statsAsOf: '2026-09-17',
            dailyUsageBuckets: [
              { startDate: '2026-09-15', tokens: 8_000_000 },
              { startDate: '2026-09-16', tokens: 16_000_000 },
              { startDate: '2026-09-17', tokens: 7_000_000 }
            ]
          }
        }
      })
  );
  await page.route(/\/api\/admin\/mar-agent\/codex-login-attempts$/, async (route) => {
    loginSequence += 1;
    loginBodies.push(route.request().postDataJSON());
    await json(route, {
      attempt: {
        id: `attempt-${loginSequence}`,
        status: 'PENDING',
        userCode: `CODE-${loginSequence}`,
        verificationUri: 'https://auth.example.test/codex/device',
        expiresAt: Date.now() + 10_000,
        pollIntervalMs: loginSequence === 1 ? 10_000 : 200
      }
    });
  });
  await page.route(/\/api\/admin\/mar-agent\/codex-login-attempts\/attempt-\d+$/, (route) => {
    if (loginSequence === 1)
      return json(route, {
        attempt: {
          id: 'attempt-1',
          status: 'FAILED',
          code: 'CODEX_DEVICE_AUTH_UNAVAILABLE',
          message: 'Device authorization unavailable.'
        }
      });
    credentials = [credential({ revision: loginSequence })];
    return json(route, {
      attempt: {
        id: `attempt-${loginSequence}`,
        status: 'SUCCEEDED',
        credentialId
      }
    });
  });
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}/refresh$`),
    (route) => {
      credentials = [
        credential({
          accessTokenExpiresAt: refreshedAccessTokenExpiresAt,
          lastRefreshAt: 2_050_000_000_000,
          revision: 10
        })
      ];
      return json(route, { credential: credentials[0] });
    }
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}/test$`),
    async (route) => {
      await credentialTestPending;
      return json(route, { result: { success: true, code: null } });
    }
  );

  await openManagement(page);
  const modelsTab = page.getByRole('tab', { name: '模型', exact: true });
  await modelsTab.focus();
  await modelsTab.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'OAuth 凭据', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );

  const failedDialog = await startLogin(page, 'Failed Codex');
  await expect(failedDialog).toContainText('CODE-1');
  await failedDialog.getByRole('button', { name: '刷新登录状态', exact: true }).click();
  const failure = failedDialog.getByRole('alert');
  await expect(failure).toBeVisible();
  await expect(failure).toContainText('OAuth 登录失败。');
  await expect(failure).toContainText('Codex 设备登录服务暂时不可用。');
  await expect(failure).toContainText('CODEX_DEVICE_AUTH_UNAVAILABLE');
  await failedDialog.locator('footer').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(failedDialog).toBeHidden();
  await expect(page.getByRole('cell', { name: 'Team Codex', exact: true })).toHaveCount(0);

  const succeededDialog = await startLogin(page, 'Team Codex');
  await expect(succeededDialog.getByRole('status')).toHaveText('OAuth 登录成功。');
  await expect(succeededDialog.getByText('OAuth 登录成功。', { exact: true })).toBeVisible();
  await succeededDialog
    .locator('footer')
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  await expect(succeededDialog).toBeHidden();
  const row = page.locator('.mar-ui-table__row').filter({ hasText: 'Team Codex' });
  await expect(row).toBeVisible();
  await expect(row.getByText('account-secret', { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: '详情', exact: true })).toHaveCount(0);
  await expect(row.getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: '测试', exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: '删除', exact: true })).toBeVisible();

  await row.getByRole('button', { name: '编辑', exact: true }).click();
  const editCredential = page.getByRole('dialog', { name: '编辑 OAuth 凭据' });
  const proxyInput = editCredential
    .getByLabel('SOCKS5 代理', { exact: true })
    .and(page.locator('input'));
  const saveCredential = editCredential.getByRole('button', { name: '保存', exact: true });
  await expect(proxyInput).toHaveValue(
    'socks5://proxy-user:proxy-password@proxy.example.test:1080'
  );
  await proxyInput.fill('socks5://next-user:next-password@proxy.example.test:2080');
  await saveCredential.click();
  await expect(page.getByText('OAuth 凭据已更新。', { exact: true })).toBeVisible();

  await page.getByRole('tab', { name: 'OAuth 凭据', exact: true }).click();

  const editButton = row.getByRole('button', { name: '编辑', exact: true });
  const testButton = row.getByRole('button', { name: '测试', exact: true });
  const removeButton = row.getByRole('button', { name: '删除', exact: true });
  await testButton.click();
  await expect(testButton).toHaveAttribute('aria-busy', 'true');
  await expect(editButton).not.toHaveAttribute('aria-busy', 'true');
  await expect(removeButton).not.toHaveAttribute('aria-busy', 'true');
  await expect(editButton).toBeDisabled();
  await expect(removeButton).toBeDisabled();
  finishCredentialTest();
  await expect(page.getByText('OAuth 凭据测试成功。', { exact: true })).toBeVisible();

  await row.click();
  const credentialDetails = page.getByRole('dialog', { name: 'OAuth 凭据详情' });
  await expect(credentialDetails.getByText('OAuth 凭据 ID', { exact: true })).toBeVisible();
  await expect(credentialDetails.getByText('account-secret', { exact: true })).toBeVisible();
  const detailProxy = credentialDetails.locator('input[readonly]');
  await expect(detailProxy).toHaveAttribute('type', 'password');
  await credentialDetails.getByRole('button', { name: '显示密码' }).click();
  await expect(detailProxy).toHaveAttribute('type', 'text');
  await expect(detailProxy).toHaveValue('socks5://next-user:next-password@proxy.example.test:2080');
  await expect(credentialDetails.getByText('自定义元数据', { exact: true })).toHaveCount(0);
  await expect(credentialDetails.getByText('已导入模型', { exact: true })).toHaveCount(0);
  const expiry = credentialDetails
    .locator('.mar-ui-descriptions__item')
    .filter({ has: page.getByText('访问令牌到期时间', { exact: true }) })
    .getByRole('definition');
  await expect(expiry).toHaveText(/^2033-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
  await credentialDetails.getByRole('button', { name: '刷新凭据', exact: true }).click();
  await expect(page.getByText('OAuth 凭据已刷新。', { exact: true })).toBeVisible();
  await expect(expiry).toHaveText(/^2036-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
  const queryUsage = credentialDetails.getByRole('button', { name: '查询用量', exact: true });
  await expect(queryUsage.locator('[data-mar-icon]')).toBeVisible();
  await queryUsage.click();
  await expect(credentialDetails.getByText('Codex 用量', { exact: true })).toBeVisible();
  await expect(credentialDetails.getByText('5 小时额度', { exact: true })).toBeVisible();
  await expect(credentialDetails.getByText('已用 25%', { exact: true })).toBeVisible();
  await expect(credentialDetails.getByText('总计 Token', { exact: true })).toBeVisible();
  await expect(credentialDetails.getByText('4.2亿', { exact: true })).toBeVisible();
  await expect(credentialDetails.getByText('上一日用量', { exact: true })).toBeVisible();
  await expect(credentialDetails.getByText('7 天用量', { exact: true })).toBeVisible();
  const previousDayMetric = credentialDetails
    .locator('.credential-usage-metric')
    .filter({ hasText: '上一日用量' });
  await expect(previousDayMetric.locator('small')).toHaveText('2026-09-17（UTC-07:00）');
  await expect(credentialDetails.getByText(/上游生成时间（UTC）/u)).toHaveCount(0);
  await expect(credentialDetails.getByText('查询时间', { exact: true })).toBeVisible();

  const reloginButton = credentialDetails.getByRole('button', {
    name: '重新登录',
    exact: true
  });
  await expect(reloginButton.locator('[data-mar-icon]')).toBeVisible();
  await reloginButton.click();
  const relogin = page.getByRole('dialog', { name: '重新登录 OAuth 凭据' });
  await expect(relogin.getByRole('textbox').first()).toHaveValue('Team Codex');
  await relogin.getByRole('button', { name: '开始设备登录', exact: true }).click();
  const reloginAttempt = page.getByRole('dialog', { name: 'Codex 设备登录' });
  await expect(reloginAttempt.getByRole('status')).toHaveText('OAuth 登录成功。');
  await expect(reloginAttempt.getByText('OAuth 登录成功。', { exact: true })).toBeVisible();
  await reloginAttempt.locator('footer').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(reloginAttempt).toBeHidden();

  await page.getByRole('tab', { name: '模型', exact: true }).click();
  await page.getByRole('button', { name: '添加模型', exact: true }).click();
  const addModel = page.getByRole('dialog', { name: '添加模型' });
  const contextTokens = addModel.getByRole('spinbutton', { name: '上下文 Token' });
  const maxOutputTokens = addModel.getByRole('spinbutton', { name: '最大输出 Token' });
  await expect(contextTokens).toHaveValue('256000');
  await expect(maxOutputTokens).toHaveValue('32000');
  const protocolSelect = addModel.getByRole('combobox', { name: /协议/u });
  await protocolSelect.click({ force: true });
  await page.getByRole('option', { name: 'OpenAI Responses', exact: true }).click();
  const transport = addModel.getByRole('combobox', { name: 'Responses 传输', exact: true });
  await expect(transport).toHaveText('HTTP/1.1');
  await expect(addModel.getByRole('combobox', { name: 'OAuth 凭据' })).toHaveCount(0);
  await protocolSelect.click({ force: true });
  await page.getByRole('option', { name: 'Codex (legacy)', exact: true }).click();
  await expect(contextTokens).toHaveValue('256000');
  await expect(maxOutputTokens).toHaveValue('32000');
  await expect(transport).toHaveText('WebSocket');
  const continuation = addModel.getByRole('checkbox', { name: 'Responses 服务端续接' });
  await continuation.check();
  await expect(continuation).toBeChecked();
  await expect(
    addModel.locator('.mar-ui-form-item').filter({ hasText: 'Responses 编码' })
  ).toHaveCount(0);
  const credentialSelect = addModel.getByRole('combobox', {
    name: 'OAuth 凭据',
    exact: true
  });
  const modelIdInput = addModel.getByRole('textbox', { name: /模型 ID$/u });
  await expect(modelIdInput).toBeEnabled();
  await expect(addModel.getByRole('combobox', { name: /模型 ID$/u })).toHaveCount(0);
  await modelIdInput.fill('custom-codex-model');
  await credentialSelect.click({ force: true });
  await expect(page.getByRole('option', { name: 'Team Codex', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Team Codex · 可用', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'Team Codex', exact: true }).click();
  await expect(modelIdInput).toHaveValue('custom-codex-model');
  await addModel.getByRole('textbox', { name: /模型名称$/u }).fill('Custom Codex');
  const enabledField = addModel.locator('.model-enabled');
  await expect(enabledField.getByText('启用', { exact: true })).toBeVisible();
  await expect(enabledField.getByText('停用', { exact: true })).toHaveCount(0);
  await expect(enabledField.getByRole('switch')).toBeChecked();
  expect(catalogReads).toBe(0);
  await expect(addModel.locator('.mar-ui-form-item').filter({ hasText: '基础 URL' })).toHaveCount(
    0
  );
  await addModel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('模型配置已保存。', { exact: true })).toBeVisible();
  const modelRow = page.locator('.mar-ui-table__row').filter({ hasText: 'Custom Codex' });
  await modelRow.getByRole('button', { name: '编辑', exact: true }).click();
  const editModel = page.getByRole('dialog', { name: '编辑' });
  await expect(editModel.getByRole('spinbutton', { name: '上下文 Token' })).toHaveValue('256000');
  await expect(editModel.getByRole('spinbutton', { name: '最大输出 Token' })).toHaveValue('32000');
  const editModelId = editModel.getByRole('textbox', { name: /模型 ID$/u });
  await expect(editModelId).toHaveValue('custom-codex-model');
  await editModelId.fill('another-unlisted-model');
  await editModel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('模型配置已保存。', { exact: true }).last()).toBeVisible();
  expect(catalogReads).toBe(0);
  expect(modelUpdateBodies).toHaveLength(1);
  expect(modelUpdateBodies[0]).toMatchObject({ modelId: 'another-unlisted-model' });

  expect(modelCreateBodies).toEqual([
    {
      name: 'Custom Codex',
      socks5Url: null,
      contextGcMode: 'off',
      conversationModel: true,
      subagentModel: false,
      unifiedCompact: false,
      metadata: { useResourceUrl: false },
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      credential: { type: 'CREDENTIAL_REF', credentialId },
      modelId: 'custom-codex-model',
      contextWindowTokens: 256_000,
      maxOutputTokens: 32_000,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: [],
      defaultReasoningEffort: 'medium',
      titleGeneration: false,
      codeMode: false,
      serviceTier: 'default',
      hostedWebSearch: false,
      responsesTransport: { transport: 'WEBSOCKET' },
      responsesPreviousResponseId: true,
      enabled: true,
      sortOrder: 0
    }
  ]);
  expect(loginBodies).toHaveLength(3);
  expect(loginBodies[0]).toEqual({
    name: 'Failed Codex',
    ownership: { ownerType: 'PERSONAL' }
  });
  expect(loginBodies[1]).toEqual({
    name: 'Team Codex',
    ownership: { ownerType: 'PERSONAL' }
  });
  expect(loginBodies[2]).toMatchObject({
    name: 'Team Codex',
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
    socks5Url: 'socks5://next-user:next-password@proxy.example.test:2080',
    networkProxyId: null,
    targetCredentialId: credentialId
  });
  expect(credentialUpdateBodies).toEqual([
    {
      name: 'Team Codex',
      ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
      networkProxyId: null,
      socks5Url: 'socks5://next-user:next-password@proxy.example.test:2080'
    }
  ]);
});
test('Grok subscription OAuth keeps provider-specific login, usage, proxy, and model settings', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page);
  let models: Record<string, unknown>[] = [];
  let credentials: Record<string, unknown>[] = [];
  let loginSequence = 0;
  const loginBodies: unknown[] = [];
  const modelBodies: unknown[] = [];

  const grokCredential = () =>
    credential({
      id: 'grok-credential',
      name: 'Grok subscription',
      type: 'XAI_OAUTH',
      accountId: 'xai-account',
      proxy: { configured: false }
    });
  const grokModel = () => ({
    id: 'grok-model',
    name: 'Grok model',
    protocol: 'OPENAI_RESPONSES',
    baseUrl: XAI_SUBSCRIPTION_BASE_URL,
    modelId: 'grok-4',
    contextWindowTokens: 256_000,
    maxOutputTokens: 32_000,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: [],
    hostedWebSearch: true,
    responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
    responsesPreviousResponseId: false,
    enabled: true,
    sortOrder: 0,
    access: 'RESTRICTED',
    credentialType: 'CREDENTIAL_REF',
    credentialConfigured: true,
    lastTestedAt: null,
    lastTestStatus: 'UNVERIFIED',
    lastTestCode: null
  });

  await page.route('**/api/admin/mar-agent/models', (route) => {
    if (route.request().method() === 'GET') return json(route, { models });
    const body = route.request().postDataJSON() as Record<string, unknown>;
    modelBodies.push(body);
    models = [{ ...grokModel(), ...body }];
    return json(route, { model: models[0] }, 201);
  });
  await page.route(/\/api\/admin\/mar-agent\/models\/grok-model$/, (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    modelBodies.push(body);
    models = [{ ...models[0]!, ...body }];
    return json(route, { model: models[0] });
  });
  await page.route('**/api/admin/mar-agent/codex-credentials', (route) =>
    json(route, { credentials })
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/grok-credential$`),
    (route) => {
      if (route.request().method() === 'GET')
        return json(route, {
          details: {
            credential: {
              ...grokCredential(),
              proxy: {
                configured: true,
                host: 'proxy.example.test',
                port: 1080,
                hasUsername: true
              }
            },
            socks5Url: 'socks5://grok-user:grok-password@proxy.example.test:1080'
          }
        });
      return json(route, { credential: credentials[0] });
    }
  );
  await page.route(/\/api\/admin\/mar-agent\/codex-login-attempts$/, (route) => {
    loginSequence += 1;
    loginBodies.push(route.request().postDataJSON());
    return json(route, {
      attempt: {
        id: `grok-attempt-${loginSequence}`,
        type: 'XAI_OAUTH',
        status: 'PENDING',
        userCode: 'GROK-CODE',
        verificationUri: 'https://auth.example.test/grok/device',
        expiresAt: Date.now() + 10_000,
        pollIntervalMs: 10_000
      }
    });
  });
  await page.route(/\/api\/admin\/mar-agent\/codex-login-attempts\/grok-attempt-\d+$/, (route) => {
    credentials = [grokCredential()];
    return json(route, {
      attempt: {
        id: `grok-attempt-${loginSequence}`,
        type: 'XAI_OAUTH',
        status: 'SUCCEEDED',
        credentialId: 'grok-credential'
      }
    });
  });
  let usageQueryCount = 0;
  await page.route(
    /\/api\/admin\/mar-agent\/codex-credentials\/grok-credential\/usage$/,
    (route) => {
      usageQueryCount += 1;
      return json(route, {
        usage: {
          runner: 'codex',
          windows: [],
          fetchedAt: Date.now(),
          cached: false,
          profile: {
            lifetimeTokens: null,
            currentDayTokens: null,
            lastSevenDaysTokens: null,
            statsAsOf: null,
            dailyUsageBuckets: []
          },
          subscription: {
            provider: 'XAI',
            period: 'WEEKLY',
            startsAt: null,
            resetsAt: Date.now() + 30 * 60 * 1000,
            usedPercentage: usageQueryCount === 1 ? 37.5 : null,
            prepaidBalanceCents: usageQueryCount === 1 ? 1_234 : null
          }
        }
      });
    }
  );

  await openManagement(page);
  await page.getByRole('tab', { name: 'OAuth 凭据', exact: true }).click();
  const loginDialog = await startGrokLogin(page, 'Grok subscription');
  await expect(loginDialog.getByText('GROK-CODE', { exact: true })).toBeVisible();
  await loginDialog.getByRole('button', { name: '刷新登录状态', exact: true }).click();
  await expect(loginDialog.getByText('OAuth 登录成功。', { exact: true })).toBeVisible();
  await loginDialog.getByRole('button', { name: '关闭', exact: true }).click();

  expect(loginBodies).toEqual([
    {
      type: 'XAI_OAUTH',
      name: 'Grok subscription',
      ownership: { ownerType: 'PERSONAL' },
      socks5Url: 'socks5://grok-user:grok-password@proxy.example.test:1080'
    }
  ]);
  const row = page.locator('.mar-ui-table__row').filter({ hasText: 'Grok subscription' });
  await expect(row).toContainText('X订阅');
  await row.click();
  const details = page.getByRole('dialog', { name: 'OAuth 凭据详情' });
  await details.getByRole('button', { name: '查询用量', exact: true }).click();
  await expect(details.getByText('X订阅额度', { exact: true })).toBeVisible();
  await expect(details.getByText('37.5%', { exact: true })).toBeVisible();
  await expect(details.getByText('62.5%', { exact: true })).toBeVisible();
  await expect(details.getByText('每周', { exact: true })).toBeVisible();
  await expect(details.getByText('$12.34', { exact: true })).toBeVisible();
  await expect(details.getByText('总计 Token', { exact: true })).toHaveCount(0);
  await details.getByRole('button', { name: '关闭', exact: true }).click();
  await row.click();
  const reopenedDetails = page.getByRole('dialog', { name: 'OAuth 凭据详情' });
  await expect(reopenedDetails.getByText('X订阅额度', { exact: true })).toHaveCount(0);
  await reopenedDetails.getByRole('button', { name: '查询用量', exact: true }).click();
  await expect(
    reopenedDetails
      .locator('.credential-usage-metric')
      .filter({ hasText: '剩余比例' })
      .getByText('—', { exact: true })
  ).toBeVisible();
  await reopenedDetails.getByRole('button', { name: '关闭', exact: true }).click();

  await page.getByRole('tab', { name: '模型', exact: true }).click();
  await page.getByRole('button', { name: '添加模型', exact: true }).click();
  const modelDialog = page.getByRole('dialog', { name: '添加模型' });
  await modelDialog.getByRole('combobox', { name: /协议$/u }).click({ force: true });
  await page.getByRole('option', { name: 'X订阅', exact: true }).click();
  await expect(modelDialog.locator('.mar-ui-form-item').filter({ hasText: '速度' })).toHaveCount(0);
  await expect(
    modelDialog.locator('.mar-ui-form-item').filter({ hasText: 'Responses 传输' })
  ).toBeVisible();
  const transportSelect = modelDialog
    .locator('.mar-ui-form-item')
    .filter({ hasText: 'Responses 传输' });
  await expect(transportSelect).toContainText('HTTP/1.1');
  await expect(
    modelDialog.getByRole('checkbox', { name: '支持 Web 搜索', exact: true })
  ).toBeChecked();
  const defaultContinuation = modelDialog.getByRole('checkbox', {
    name: 'Responses 服务端续接',
    exact: true
  });
  await expect(defaultContinuation).not.toBeChecked();
  await expect(defaultContinuation).toBeEnabled();
  await modelDialog
    .getByRole('combobox', { name: 'OAuth 凭据', exact: true })
    .click({ force: true });
  await page.getByRole('option', { name: 'Grok subscription', exact: true }).click();
  await modelDialog.getByRole('textbox', { name: /模型名称$/u }).fill('Grok model');
  await modelDialog.getByRole('textbox', { name: /模型 ID$/u }).fill('grok-4');
  await modelDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('模型配置已保存。', { exact: true })).toBeVisible();
  expect(modelBodies).toEqual([
    expect.objectContaining({
      protocol: 'OPENAI_RESPONSES',
      baseUrl: XAI_SUBSCRIPTION_BASE_URL,
      credential: { type: 'CREDENTIAL_REF', credentialId: 'grok-credential' },
      responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
      responsesPreviousResponseId: false,
      hostedWebSearch: true
    })
  ]);
  const modelRow = page.locator('.mar-ui-table__row').filter({ hasText: 'Grok model' });
  await modelRow.getByRole('button', { name: '编辑', exact: true }).click();
  const editModel = page.getByRole('dialog', { name: '编辑', exact: true });
  const hostedSearch = editModel.getByRole('checkbox', { name: '支持 Web 搜索', exact: true });
  await expect(hostedSearch).toBeChecked();
  await editModel
    .locator('.mar-ui-form-item')
    .filter({ hasText: 'Responses 传输' })
    .getByRole('combobox')
    .click({ force: true });
  await expect(page.getByRole('option', { name: 'HTTP/2', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'WebSocket', exact: true }).click();
  const continuation = editModel.getByRole('checkbox', {
    name: 'Responses 服务端续接',
    exact: true
  });
  await expect(continuation).toBeEnabled();
  await expect(continuation).not.toBeChecked();
  await editModel.getByText('Responses 服务端续接', { exact: true }).click();
  await editModel.getByText('支持 Web 搜索', { exact: true }).click();
  await expect(hostedSearch).not.toBeChecked();
  await editModel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editModel).not.toBeVisible();
  expect(modelBodies[1]).toMatchObject({
    hostedWebSearch: false,
    baseUrl: 'https://cli-chat-proxy.grok.com/v1',
    responsesTransport: { transport: 'WEBSOCKET' },
    responsesPreviousResponseId: true
  });
  await modelRow.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(hostedSearch).not.toBeChecked();
  await expect(
    editModel.locator('.mar-ui-form-item').filter({ hasText: 'Responses 传输' })
  ).toContainText('WebSocket');
  await expect(continuation).toBeChecked();
  await editModel.getByText('Responses 服务端续接', { exact: true }).click();
  await editModel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editModel).not.toBeVisible();
  expect(modelBodies[2]).toMatchObject({
    hostedWebSearch: false,
    responsesTransport: { transport: 'WEBSOCKET' },
    responsesPreviousResponseId: false
  });
  await modelRow.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(continuation).not.toBeChecked();
  await editModel.getByText('Responses 服务端续接', { exact: true }).click();
  await editModel
    .locator('.mar-ui-form-item')
    .filter({ hasText: 'Responses 传输' })
    .getByRole('combobox')
    .click({ force: true });
  await page.getByRole('option', { name: 'HTTP/1.1', exact: true }).click();
  await expect(continuation).toBeEnabled();
  await expect(continuation).toBeChecked();
  await editModel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editModel).not.toBeVisible();
  expect(modelBodies[3]).toMatchObject({
    responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
    responsesPreviousResponseId: true
  });
});
test('Grok subscription catalog and model tests use only compatible Nodes', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page);

  const grokCredential = credential({
    id: 'grok-operation-credential',
    name: 'Grok operation',
    type: 'XAI_OAUTH',
    accountId: 'xai-operation-account',
    proxy: {
      configured: true,
      host: 'proxy.example.test',
      port: 1080,
      hasUsername: true
    }
  });
  let models: Record<string, unknown>[] = [];
  const importBodies: unknown[] = [];
  const modelTestBodies: unknown[] = [];
  let modelTestAttempts = 0;
  let finishLateModelTest!: () => void;
  const lateModelTestReady = new Promise<void>((resolve) => {
    finishLateModelTest = resolve;
  });
  const grokCatalog = {
    catalogHash: 'c'.repeat(64),
    fetchedAt: 1_900_000_000_000,
    models: [
      {
        upstreamModelId: 'grok-reasoning',
        displayName: 'Grok Reasoning',
        description: 'Reasoning-capable Grok model',
        contextWindowTokens: 256_000,
        maxOutputTokens: 32_000,
        reasoningEfforts: ['low', 'high'],
        defaultReasoningEffort: 'high',
        unsupportedReasoningEfforts: [],
        inputCapabilities: ['TEXT'],
        hostedWebSearch: true,
        warnings: [],
        requiredInputs: []
      },
      {
        upstreamModelId: 'grok-basic',
        displayName: 'Grok Basic',
        description: 'Grok model without reasoning choices',
        contextWindowTokens: 256_000,
        maxOutputTokens: 32_000,
        reasoningEfforts: [],
        unsupportedReasoningEfforts: [],
        inputCapabilities: ['TEXT'],
        hostedWebSearch: true,
        warnings: [],
        requiredInputs: []
      }
    ]
  };
  const grokModel = (
    id: string,
    name: string,
    modelId: string,
    reasoningEfforts: string[],
    defaultReasoningEffort?: string
  ) => ({
    id,
    name,
    protocol: 'OPENAI_RESPONSES',
    baseUrl: XAI_SUBSCRIPTION_BASE_URL,
    modelId,
    contextWindowTokens: 256_000,
    maxOutputTokens: 32_000,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts,
    ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
    hostedWebSearch: false,
    responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
    responsesPreviousResponseId: false,
    enabled: true,
    sortOrder: 0,
    access: 'RESTRICTED',
    credentialType: 'CREDENTIAL_REF',
    credentialConfigured: true,
    lastTestedAt: null,
    lastTestStatus: 'UNVERIFIED',
    lastTestCode: null
  });

  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-grok-compatible',
          displayName: 'Grok Compatible Node',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.31',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            marAgentRuntimeCredentials: {
              apiVersion: 1,
              websocket: false,
              httpVersions: ['1.1'],
              responsesOptionalParameters: true
            }
          }
        },
        {
          id: 'node-grok-legacy',
          displayName: 'Grok Legacy Node',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.30',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            marAgentRuntimeCredentials: {
              apiVersion: 1,
              websocket: false,
              httpVersions: ['1.1']
            }
          }
        }
      ]
    })
  );
  await page.route(/\/api\/admin\/mar-agent\/models$/, (route) => {
    if (route.request().method() === 'GET') return json(route, { models });
    const body = route.request().postDataJSON() as Record<string, unknown>;
    models = [
      grokModel(
        'grok-reasoning-model',
        'Grok Reasoning',
        'grok-reasoning',
        ['low', 'high'],
        'high'
      ),
      grokModel('grok-basic-model', 'Grok Basic', 'grok-basic', [])
    ];
    return json(route, { model: { ...models[0], name: body.name, modelId: body.modelId } }, 201);
  });
  await page.route('**/api/admin/mar-agent/codex-credentials', (route) =>
    json(route, { credentials: [grokCredential] })
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${grokCredential.id}$`),
    (route) =>
      json(route, {
        details: {
          credential: grokCredential,
          socks5Url: 'socks5://grok-user:grok-password@proxy.example.test:1080'
        }
      })
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${grokCredential.id}/models/load$`),
    (route) => json(route, { catalog: grokCatalog })
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${grokCredential.id}/models/import$`),
    (route) => {
      importBodies.push(route.request().postDataJSON());
      models = [
        grokModel(
          'grok-reasoning-model',
          'Grok Reasoning',
          'grok-reasoning',
          ['low', 'high'],
          'high'
        ),
        grokModel('grok-basic-model', 'Grok Basic', 'grok-basic', [])
      ];
      return json(route, {
        result: {
          items: [
            {
              upstreamModelId: 'grok-reasoning',
              status: 'CREATED',
              modelId: 'grok-reasoning-model'
            },
            { upstreamModelId: 'grok-basic', status: 'CREATED', modelId: 'grok-basic-model' }
          ]
        }
      });
    }
  );
  await page.route(
    /\/api\/admin\/mar-agent\/models\/grok-reasoning-model\/test$/,
    async (route) => {
      modelTestBodies.push(route.request().postDataJSON());
      modelTestAttempts += 1;
      if (modelTestAttempts === 3) {
        await lateModelTestReady;
        return json(route, {
          success: false,
          code: 'UPSTREAM_HTTP_426',
          message: 'Late test response',
          httpStatus: 426,
          requestId: 'server-late-grok-response'
        });
      }
      return json(
        route,
        modelTestAttempts === 1
          ? {
              success: false,
              code: 'UPSTREAM_HTTP_426',
              message: 'Grok upstream returned a JSON string error.',
              httpStatus: 426,
              requestId: 'server-grok-request-426',
              response: {
                body: '"<b>Upgrade required</b>"',
                bodyTruncated: true,
                contentType: 'application/json',
                requestId: 'grok-upstream-426',
                retryAfter: '15'
              }
            }
          : {
              success: true,
              code: null,
              message: null,
              httpStatus: null,
              requestId: 'server-grok-request-success'
            }
      );
    }
  );

  await openManagement(page);
  await page.getByRole('tab', { name: 'OAuth 凭据', exact: true }).click();
  const credentialRow = page.locator('.mar-ui-table__row').filter({ hasText: 'Grok operation' });
  await credentialRow.click();
  await page
    .getByRole('dialog', { name: 'OAuth 凭据详情' })
    .getByRole('button', { name: '加载模型目录', exact: true })
    .click();

  const catalogDialog = page.getByRole('dialog', { name: 'OAuth 模型目录' });
  const reasoningRow = catalogDialog
    .locator('.mar-ui-table__row')
    .filter({ hasText: 'Grok Reasoning' });
  const basicRow = catalogDialog.locator('.mar-ui-table__row').filter({ hasText: 'Grok Basic' });
  await expect(reasoningRow).toContainText('low, high');
  await expect(reasoningRow).toContainText('high');
  await expect(basicRow).toContainText('—');
  await chooseNamedCatalogModel(page, 'Grok Reasoning', { fillContextWindow: false });
  await chooseNamedCatalogModel(page, 'Grok Basic', { fillContextWindow: false });
  await catalogDialog.getByRole('button', { name: '导入所选模型', exact: true }).click();
  const importResult = page.getByRole('dialog', { name: 'OAuth 模型导入结果' });
  await expect(importResult).toContainText('已创建');
  await importResult.locator('footer').getByRole('button', { name: '关闭', exact: true }).click();

  await page.getByRole('tab', { name: '模型', exact: true }).click();
  const modelRow = page.locator('.mar-ui-table__row').filter({ hasText: 'Grok Reasoning' });
  await expect(modelRow).toContainText('X订阅');
  await modelRow.getByRole('button', { name: '测试', exact: true }).click();
  const modelTest = page.getByRole('dialog', { name: '测试模型传输' });
  await modelTest.getByRole('combobox').click();
  await expect(
    page.getByRole('option', { name: 'Grok Compatible Node', exact: true })
  ).toBeVisible();
  await expect(page.getByRole('option', { name: 'Grok Legacy Node', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'Grok Compatible Node', exact: true }).click();
  await modelTest.getByRole('button', { name: '测试', exact: true }).click();
  await expect(modelTest.getByText('失败', { exact: true })).toBeVisible();
  await expect(modelTest.getByText('UPSTREAM_HTTP_426', { exact: true })).toBeVisible();
  await expect(modelTest.getByText('426', { exact: true })).toBeVisible();
  await expect(modelTest.getByText('server-grok-request-426', { exact: true })).toBeVisible();
  await expect(modelTest.getByText('grok-upstream-426', { exact: true })).toBeVisible();
  await expect(modelTest.getByText('application/json', { exact: true })).toBeVisible();
  await expect(modelTest.getByText('15', { exact: true })).toBeVisible();
  await expect(modelTest.locator('textarea')).toHaveValue('"<b>Upgrade required</b>"');
  await expect(
    modelTest.getByText('响应正文已截断至安全显示上限。', { exact: true })
  ).toBeVisible();
  await expect(modelTest.locator('b')).toHaveCount(0);

  await modelTest.getByRole('button', { name: '测试', exact: true }).click();
  await expect(modelTest.getByText('成功', { exact: true })).toBeVisible();
  await expect(modelTest.locator('.model-test-result-heading')).toHaveText('成功');
  await expect(modelTest.getByText('server-grok-request-success', { exact: true })).toBeVisible();
  await expect(modelTest.locator('textarea')).toHaveCount(0);
  await modelTest.getByRole('button', { name: '测试', exact: true }).click();
  await expect.poll(() => modelTestBodies.length).toBe(3);
  await expect(modelTest.locator('.model-test-result')).toHaveCount(0);
  await modelTest.getByRole('button', { name: '取消', exact: true }).click();
  const otherModelRow = page.locator('.mar-ui-table__row').filter({ hasText: 'Grok Basic' });
  await otherModelRow.getByRole('button', { name: '测试', exact: true }).click();
  const lateResponse = page.waitForResponse(/\/grok-reasoning-model\/test$/);
  finishLateModelTest();
  await lateResponse;
  await expect(modelRow.getByRole('button', { name: '测试', exact: true })).not.toHaveAttribute(
    'aria-busy',
    'true'
  );
  await expect(modelTest.locator('.model-test-result')).toHaveCount(0);
  await modelTest.getByRole('button', { name: '取消', exact: true }).click();

  expect(importBodies).toEqual([
    {
      catalogHash: grokCatalog.catalogHash,
      models: [
        { upstreamModelId: 'grok-reasoning', name: 'Grok Reasoning', enabled: true },
        { upstreamModelId: 'grok-basic', name: 'Grok Basic', enabled: true }
      ]
    }
  ]);
  expect(modelTestBodies).toEqual([
    { nodeId: 'node-grok-compatible' },
    { nodeId: 'node-grok-compatible' },
    { nodeId: 'node-grok-compatible' }
  ]);
});
