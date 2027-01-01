import {
  credentialId,
  modelId,
  currentCatalogHash,
  initialAccessTokenExpiresAt,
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
const firstCatalogHash = 'a'.repeat(64);
function inlineResponsesModel() {
  return {
    id: 'model-openai-responses',
    name: 'OpenAI Responses',
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-responses',
    contextWindowTokens: 200_000,
    maxOutputTokens: 16_384,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    hostedWebSearch: false,
    responsesTransport: { transport: 'WEBSOCKET' },
    responsesPreviousResponseId: false,
    enabled: true,
    sortOrder: 0,
    access: 'RESTRICTED',
    credentialType: 'INLINE_API_KEY',
    credentialConfigured: true,
    lastTestedAt: null,
    lastTestStatus: 'UNVERIFIED',
    lastTestCode: null
  };
}
async function chooseCatalogModel(
  page: Page,
  options: { fillContextWindow: boolean }
): Promise<void> {
  await chooseNamedCatalogModel(page, 'GPT Codex Catalog', options);
}
test('Grok connection failures are shown as network errors instead of device authorization errors', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page);
  const grokCredential = credential({
    id: 'grok-network-error-credential',
    name: 'Grok network error',
    type: 'XAI_OAUTH',
    accountId: 'xai-network-error-account'
  });

  await page.route(/\/api\/admin\/mar-agent\/models$/, (route) => json(route, { models: [] }));
  await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/, (route) =>
    json(route, { credentials: [grokCredential] })
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${grokCredential.id}$`),
    (route) =>
      json(route, {
        details: {
          credential: grokCredential,
          socks5Url: null
        }
      })
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${grokCredential.id}/usage$`),
    (route) =>
      json(
        route,
        {
          error: {
            code: 'XAI_REQUEST_FAILED',
            message:
              'The X subscription service could not be reached. Check the connection and SOCKS5 proxy.'
          }
        },
        502
      )
  );

  await openManagement(page);
  await page.getByRole('tab', { name: 'OAuth 凭据', exact: true }).click();
  await page.locator('.mar-ui-table__row').filter({ hasText: 'Grok network error' }).click();
  const details = page.getByRole('dialog', { name: 'OAuth 凭据详情' });
  await details.getByRole('button', { name: '查询用量', exact: true }).click();
  const alert = page.getByRole('alert').filter({ hasText: 'XAI_REQUEST_FAILED' });
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('无法连接 X订阅服务，请检查网络连接和 SOCKS5 代理。');
  await expect(page.getByText('X订阅设备授权服务暂时不可用。')).toHaveCount(0);
});
test('Model tabs support saving and cancelling drag ordering', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page);
  let models = [
    importedModel(),
    { ...importedModel(), id: 'second-model', name: 'Second model', sortOrder: 1 }
  ];
  const writes: string[][] = [];
  await page.route('**/api/admin/mar-agent/models', (route) => json(route, { models }));
  await page.route('**/api/admin/mar-agent/codex-credentials', (route) =>
    json(route, { credentials: [] })
  );
  await page.route('**/api/admin/mar-agent/models/order', (route) => {
    const { modelIds } = route.request().postDataJSON() as { modelIds: string[] };
    writes.push(modelIds);
    models = modelIds.map((id, sortOrder) => ({
      ...models.find((model) => model.id === id)!,
      sortOrder
    }));
    return route.fulfill({ status: 204 });
  });
  await openManagement(page);
  const rows = page.locator('.mar-ui-table__row');
  for (const save of [false, true]) {
    await page.getByRole('button', { name: '调整排序', exact: true }).click();
    await rows
      .filter({ hasText: 'Second model' })
      .locator('.order-handle')
      .dragTo(rows.filter({ hasText: 'GPT Codex Catalog' }).locator('.order-handle'));
    await expect(rows.first()).toContainText('Second model');
    await page.getByRole('button', { name: save ? '保存排序' : '取消', exact: true }).click();
    await expect(page.getByRole('button', { name: '调整排序', exact: true })).toBeVisible();
    await expect(rows.first()).toContainText(save ? 'Second model' : 'GPT Codex Catalog');
  }
  expect(writes).toEqual([['second-model', modelId]]);
});
for (const provider of ['CODEX_OAUTH', 'CHATGPT_OAUTH', 'XAI_OAUTH'] as const) {
  test(`${provider} Responses continuation supports HTTP and WebSocket and persists across edits`, async ({
    page
  }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await mockManagementShell(page);
    let model = {
      ...importedModel(),
      baseUrl:
        provider === 'CODEX_OAUTH'
          ? 'https://chatgpt.com/backend-api/codex'
          : provider === 'XAI_OAUTH'
            ? XAI_SUBSCRIPTION_BASE_URL
            : 'https://api.openai.com/v1'
    };
    const updates: Record<string, unknown>[] = [];
    await page.route(/\/api\/admin\/mar-agent\/models$/, (route) =>
      json(route, { models: [model] })
    );
    await page.route(/\/api\/admin\/mar-agent\/models\/model-codex-imported$/, (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      updates.push(body);
      model = { ...model, ...body };
      return json(route, { model });
    });
    await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/, (route) =>
      json(route, { credentials: [credential({ type: provider })] })
    );
    await openManagement(page);
    const row = page.locator('.mar-ui-table__row').filter({ hasText: model.name });
    const dialog = page.getByRole('dialog', { name: '编辑', exact: true });
    const continuation = dialog.getByRole('checkbox', {
      name: 'Responses 服务端续接',
      exact: true
    });
    const transport = dialog.locator('.mar-ui-form-item').filter({ hasText: 'Responses 传输' });
    for (const version of provider === 'XAI_OAUTH' ? ['HTTP/1.1'] : ['HTTP/1.1', 'HTTP/2']) {
      await row.getByRole('button', { name: '编辑', exact: true }).click();
      await expect(continuation).toBeEnabled();
      await expect(continuation).toBeChecked();
      await transport.getByRole('combobox').click({ force: true });
      await page.getByRole('option', { name: version, exact: true }).click();
      await expect(continuation).toBeEnabled();
      await expect(continuation).toBeChecked();
      await dialog.getByRole('button', { name: '保存', exact: true }).click();
      await expect(dialog).not.toBeVisible();
      expect(updates.at(-1)).toMatchObject({
        responsesTransport: { transport: 'HTTP', httpVersion: version.slice(5) },
        responsesPreviousResponseId: true
      });

      await row.getByRole('button', { name: '编辑', exact: true }).click();
      await expect(transport).toContainText(version);
      await expect(continuation).toBeEnabled();
      await expect(continuation).toBeChecked();
      await transport.getByRole('combobox').click({ force: true });
      await page.getByRole('option', { name: 'WebSocket', exact: true }).click();
      await expect(continuation).toBeEnabled();
      await expect(continuation).toBeChecked();
      await dialog.getByRole('button', { name: '保存', exact: true }).click();
      await expect(dialog).not.toBeVisible();
      expect(updates.at(-1)).toMatchObject({
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true
      });
    }
    await row.getByRole('button', { name: '编辑', exact: true }).click();
    await expect(continuation).toBeEnabled();
    await expect(continuation).toBeChecked();
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    expect(updates).toHaveLength(provider === 'XAI_OAUTH' ? 2 : 4);
  });
}
test('Standard OpenAI Responses edits retain transport and HTTP continuation', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page);
  const model = {
    ...inlineResponsesModel(),
    responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
    responsesPreviousResponseId: true
  };
  const updateBodies: unknown[] = [];

  await page.route(/\/api\/admin\/mar-agent\/models$/, (route) => json(route, { models: [model] }));
  await page.route(/\/api\/admin\/mar-agent\/models\/model-openai-responses$/, (route) => {
    updateBodies.push(route.request().postDataJSON());
    return json(route, { model });
  });
  await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/, (route) =>
    json(route, { credentials: [] })
  );

  await openManagement(page);
  await page
    .locator('.mar-ui-table__row')
    .filter({ hasText: 'OpenAI Responses' })
    .getByRole('button', { name: '编辑', exact: true })
    .click();
  const editModel = page.getByRole('dialog', { name: '编辑' });
  await expect(
    editModel.locator('.mar-ui-form-item').filter({ hasText: 'Responses 传输' })
  ).toBeVisible();
  const continuation = editModel.getByRole('checkbox', {
    name: 'Responses 服务端续接',
    exact: true
  });
  await expect(continuation).toBeEnabled();
  await expect(continuation).toBeChecked();
  await editModel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('模型配置已保存。', { exact: true })).toBeVisible();

  expect(updateBodies).toHaveLength(1);
  expect(updateBodies[0]).toMatchObject({
    responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
    responsesPreviousResponseId: true
  });
  expect(updateBodies[0]).not.toHaveProperty('responsesEncoding');
});
for (const english of [false, true]) {
  test(`Codex Responses transport persists without an encoding field after reopening edits ${english ? 'en-US' : 'zh-CN'}`, async ({
    page
  }) => {
    if (english) await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await mockManagementShell(page);
    let model = importedModel();
    const updates: Record<string, unknown>[] = [];
    await page.route(/\/api\/admin\/mar-agent\/models$/, (route) =>
      json(route, { models: [model] })
    );
    await page.route(/\/api\/admin\/mar-agent\/models\/model-codex-imported$/, (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      updates.push(body);
      model = { ...model, ...body };
      return json(route, { model });
    });
    await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/, (route) =>
      json(route, { credentials: [credential()] })
    );
    await openManagement(page, english);
    for (const [before, after] of [
      ['WebSocket', 'HTTP/2'],
      ['HTTP/2', 'WebSocket']
    ] as const) {
      await page
        .locator('.mar-ui-table__row')
        .filter({ hasText: model.name })
        .getByRole('button', { name: english ? 'Edit' : '编辑', exact: true })
        .click();
      const dialog = page.getByRole('dialog', { name: english ? 'Edit' : '编辑', exact: true });
      await expect(
        dialog.getByText(english ? 'Responses encoding' : 'Responses 编码', { exact: true })
      ).toHaveCount(0);
      const field = dialog.getByRole('combobox', {
        name: english ? 'Responses transport' : 'Responses 传输'
      });
      await expect(field).toHaveText(before);
      await field.click();
      await page.getByRole('option', { name: after, exact: true }).click();
      await dialog.getByRole('button', { name: english ? 'Save' : '保存', exact: true }).click();
      await expect(dialog).not.toBeVisible();
      expect(updates.at(-1)).not.toHaveProperty('responsesEncoding');
      expect(updates.at(-1)?.responsesTransport).toEqual(
        after === 'WebSocket' ? { transport: 'WEBSOCKET' } : { transport: 'HTTP', httpVersion: '2' }
      );
    }
    expect(updates).toHaveLength(2);
  });
}
test('Codex catalog conflicts require reconfirmation and model tests target compatible Nodes only', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page);
  let models: ReturnType<typeof importedModel>[] = [];
  let credentialValue = credential();
  let catalogReads = 0;
  const importBodies: unknown[] = [];
  const modelTestBodies: unknown[] = [];
  let modelTestAttempts = 0;

  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-current',
          displayName: 'Runtime Node',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.31',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            codex: { available: true, version: '0.146' },
            claudeCode: { available: false },
            marAgentRuntimeCredentials: {
              apiVersion: 1,
              websocket: true,
              httpVersions: ['1.1', '2']
            }
          }
        },
        {
          id: 'node-old',
          displayName: 'Old Node',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.30',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            codex: { available: true, version: '0.146' },
            claudeCode: { available: false }
          }
        }
      ]
    })
  );
  await page.route(/\/api\/admin\/mar-agent\/models$/, (route) => json(route, { models }));
  await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/, (route) =>
    json(route, { credentials: [credentialValue] })
  );
  await page.route(new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}$`), (route) =>
    json(route, {
      details: {
        credential: credentialValue,
        socks5Url: null
      }
    })
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}/models/load$`),
    (route) => {
      catalogReads += 1;
      return json(route, {
        catalog:
          catalogReads === 1 ? catalog(firstCatalogHash, false) : catalog(currentCatalogHash, true)
      });
    }
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}/models/import$`),
    async (route) => {
      importBodies.push(route.request().postDataJSON());
      if (importBodies.length === 1)
        return json(
          route,
          { error: { code: 'CODEX_CATALOG_CHANGED', message: 'Catalog changed.' } },
          409
        );
      models = [importedModel()];
      credentialValue = credential({ revision: 2 });
      return json(route, {
        result: {
          items: [
            {
              upstreamModelId: 'gpt-codex-catalog',
              status: importBodies.length === 2 ? 'CREATED' : 'UNCHANGED',
              modelId
            }
          ]
        }
      });
    }
  );
  await page.route(new RegExp(`/api/admin/mar-agent/models/${modelId}/test$`), (route) => {
    modelTestBodies.push(route.request().postDataJSON());
    modelTestAttempts += 1;
    return json(
      route,
      modelTestAttempts === 1
        ? {
            success: false,
            code: 'invalid_request_error',
            message: 'Store must be set to false',
            httpStatus: 400
          }
        : { success: true, code: null, message: null, httpStatus: null }
    );
  });

  await openManagement(page);
  await page.getByRole('tab', { name: 'OAuth 凭据', exact: true }).click();
  const credentialRow = page.locator('.mar-ui-table__row').filter({ hasText: 'Team Codex' });
  await credentialRow.click();
  await page
    .getByRole('dialog', { name: 'OAuth 凭据详情' })
    .getByRole('button', { name: '加载模型目录', exact: true })
    .click();
  await expect(page.getByText('支持的思考强度', { exact: true })).toBeVisible();
  await expect(page.getByText('当前系统未支持的思考强度', { exact: true })).toBeVisible();
  await expect(page.getByText('high, ultra', { exact: true })).toBeVisible();
  await expect(page.getByText('extreme', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('dialog', { name: 'OAuth 模型目录' }).getByText('可用状态', { exact: true })
  ).toHaveCount(0);
  await chooseCatalogModel(page, { fillContextWindow: true });
  await page
    .getByRole('dialog', { name: 'OAuth 模型目录' })
    .getByRole('button', { name: '导入所选模型', exact: true })
    .click();

  await expect(
    page.getByText('OAuth 模型目录已变化，已重新加载，请再次确认。', { exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole('dialog', { name: 'OAuth 模型目录' }).getByText('已选择 0 个模型')
  ).toBeVisible();
  await chooseCatalogModel(page, { fillContextWindow: false });
  await page
    .getByRole('dialog', { name: 'OAuth 模型目录' })
    .getByRole('button', { name: '导入所选模型', exact: true })
    .click();
  const importResult = page.getByRole('dialog', { name: 'OAuth 模型导入结果' });
  await expect(importResult.getByText('已创建', { exact: true })).toBeVisible();
  await importResult.locator('footer').getByRole('button', { name: '关闭', exact: true }).click();

  await page.getByRole('tab', { name: '模型', exact: true }).click();
  const modelRow = page.locator('.mar-ui-table__row').filter({ hasText: 'GPT Codex Catalog' });
  await expect(modelRow).not.toContainText('Codex OAuth 凭据');
  await expect(modelRow).not.toContainText('WebSocket');
  await modelRow.getByRole('button', { name: '测试', exact: true }).click();
  const modelTest = page.getByRole('dialog', { name: '测试模型传输' });
  await modelTest.getByRole('combobox').click();
  await expect(page.getByRole('option', { name: 'Runtime Node', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Old Node', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'Runtime Node', exact: true }).click();
  await modelTest.getByRole('button', { name: '测试', exact: true }).click();
  await expect(modelTest.getByText('Store must be set to false', { exact: true })).toBeVisible();
  await expect(modelTest.getByText('400', { exact: true })).toBeVisible();
  await expect(modelTest.getByText('响应正文', { exact: true })).toHaveCount(0);
  await modelTest.getByRole('button', { name: '取消', exact: true }).click();

  await modelRow.getByRole('button', { name: '测试', exact: true }).click();
  const successfulModelTest = page.getByRole('dialog', { name: '测试模型传输' });
  await successfulModelTest.getByRole('combobox').click();
  await page.getByRole('option', { name: 'Runtime Node', exact: true }).click();
  await successfulModelTest.getByRole('button', { name: '测试', exact: true }).click();
  await expect(successfulModelTest.locator('.model-test-result-heading')).toHaveText('成功');
  await expect(successfulModelTest).toBeVisible();
  await expect(successfulModelTest.getByText('响应正文', { exact: true })).toHaveCount(0);
  await successfulModelTest.getByRole('button', { name: '取消', exact: true }).click();

  await page.getByRole('tab', { name: 'OAuth 凭据', exact: true }).click();
  await page.locator('.mar-ui-table__row').filter({ hasText: 'Team Codex' }).click();
  await page
    .getByRole('dialog', { name: 'OAuth 凭据详情' })
    .getByRole('button', { name: '加载模型目录', exact: true })
    .click();
  await chooseCatalogModel(page, { fillContextWindow: false });
  await page
    .getByRole('dialog', { name: 'OAuth 模型目录' })
    .getByRole('button', { name: '导入所选模型', exact: true })
    .click();
  await expect(
    page.getByRole('dialog', { name: 'OAuth 模型导入结果' }).getByText('未变化', {
      exact: true
    })
  ).toBeVisible();

  expect(importBodies).toHaveLength(3);
  expect(importBodies[0]).toMatchObject({
    catalogHash: firstCatalogHash,
    models: [
      {
        upstreamModelId: 'gpt-codex-catalog',
        contextWindowTokens: 200_000
      }
    ]
  });
  expect(importBodies[1]).toMatchObject({ catalogHash: currentCatalogHash });
  expect(importBodies[2]).toMatchObject({ catalogHash: currentCatalogHash });
  expect(modelTestBodies).toEqual([{ nodeId: 'node-current' }, { nodeId: 'node-current' }]);
});
for (const english of [false, true]) {
  test(`ChatGPT credentials show both refresh times and distinguish extension from token rotation ${english ? 'en-US' : 'zh-CN'}`, async ({
    page
  }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await mockManagementShell(page);
    await page.addInitScript(
      (locale) => localStorage.setItem('mar.locale.v2', locale),
      english ? 'en-US' : 'zh-CN'
    );
    let current = credential({
      name: 'New ChatGPT',
      type: 'CHATGPT_OAUTH',
      authorization: 'AUTHORIZED',
      earliestRefreshAt: initialAccessTokenExpiresAt - 1_800_000
    });
    let refreshCalls = 0;
    let credentialUpdates = 0;
    await page.route('**/api/admin/mar-agent/models', (route) =>
      json(route, {
        models: [
          {
            ...importedModel(),
            id: 'chatgpt-model',
            name: 'ChatGPT model',
            baseUrl: 'https://api.openai.com/v1'
          },
          { ...importedModel(), id: 'legacy-model', name: 'Legacy model' }
        ]
      })
    );
    await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/, (route) =>
      json(route, { credentials: [current] })
    );
    await page.route(
      new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}$`),
      (route) => {
        if (route.request().method() === 'PATCH') credentialUpdates += 1;
        return json(route, { details: { credential: current, socks5Url: null } });
      }
    );
    await page.route(
      new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}/models/load$`),
      (route) => json(route, { catalog: catalog(currentCatalogHash, true) })
    );
    await page.route(
      new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}/refresh$`),
      (route) => {
        if (++refreshCalls > 1)
          current = credential({
            ...current,
            accessTokenExpiresAt: refreshedAccessTokenExpiresAt,
            earliestRefreshAt: refreshedAccessTokenExpiresAt - 1_800_000,
            lastRefreshAt: initialAccessTokenExpiresAt,
            revision: 2
          });
        return json(route, { credential: current });
      }
    );

    await openManagement(page, english);
    await expect(
      page
        .locator('.mar-ui-table__row')
        .filter({ hasText: 'ChatGPT model' })
        .getByRole('cell', { name: 'ChatGPT', exact: true })
    ).toBeVisible();
    await expect(
      page
        .locator('.mar-ui-table__row')
        .filter({ hasText: 'Legacy model' })
        .getByRole('cell', { name: 'Codex (legacy)', exact: true })
    ).toBeVisible();
    await page
      .getByRole('tab', { name: english ? 'OAuth credentials' : 'OAuth 凭据', exact: true })
      .click();
    await expect(
      page.getByRole('columnheader', {
        name: english ? 'Earliest token refresh' : '最早可刷新时间',
        exact: true
      })
    ).toBeVisible();
    const row = page.locator('.mar-ui-table__row').filter({ hasText: 'New ChatGPT' });
    await expect(
      page.getByRole('columnheader', {
        name: english ? 'Credential name' : '凭据名称',
        exact: true
      })
    ).toBeVisible();
    await expect(row.getByText(/2033/u)).toHaveCount(2);
    await row.getByRole('cell', { name: 'New ChatGPT', exact: true }).click();
    const details = page.getByRole('dialog', {
      name: english ? 'OAuth credential details' : 'OAuth 凭据详情'
    });
    await expect(
      details.getByText(english ? 'Earliest token refresh' : '最早可刷新时间', {
        exact: true
      })
    ).toBeVisible();
    await expect(details.getByText(/2033/u)).toHaveCount(2);
    await expect(
      details.getByText(english ? 'OAuth credential ID' : 'OAuth 凭据 ID', {
        exact: true
      })
    ).toBeVisible();
    await expect(
      details.getByText(english ? 'Credential name' : '凭据名称', {
        exact: true
      })
    ).toBeVisible();
    const refresh = details.getByRole('button', {
      name: english ? 'Refresh credential' : '刷新凭据',
      exact: true
    });
    await refresh.click();
    await expect(
      page.getByText(english ? /^Refresh is not available before /u : /^尚未到可刷新时间/u)
    ).toBeVisible();
    await expect(
      page.getByText(english ? 'OAuth credential refreshed.' : 'OAuth 凭据已刷新。', {
        exact: true
      })
    ).toHaveCount(0);
    await expect(details.getByText(/2033/u)).toHaveCount(2);
    await refresh.click();
    await expect(
      page.getByText(english ? 'OAuth credential refreshed.' : 'OAuth 凭据已刷新。', {
        exact: true
      })
    ).toBeVisible();
    await expect(details.getByText(/2036/u)).toHaveCount(2);
    expect(refreshCalls).toBe(2);
    await details
      .locator('footer')
      .getByRole('button', { name: english ? 'Close' : '关闭', exact: true })
      .click();
    await row.getByRole('button', { name: english ? 'Edit' : '编辑', exact: true }).click();
    const edit = page.getByRole('dialog', {
      name: english ? 'Edit OAuth credential' : '编辑 OAuth 凭据'
    });
    const credentialName = edit.getByRole('textbox', {
      name: english ? /Credential name$/u : /凭据名称$/u
    });
    await expect(credentialName).toHaveValue('New ChatGPT');
    await expect(
      edit.getByRole('combobox', {
        name: english ? 'Credential type' : '凭据类型',
        exact: true
      })
    ).toBeDisabled();
    await expect(
      edit.locator('.mar-ui-form-item').filter({
        hasText: english ? 'Credential type' : '凭据类型'
      })
    ).toContainText('ChatGPT');
    await credentialName.fill('');
    await edit.getByRole('button', { name: english ? 'Save' : '保存', exact: true }).click();
    await expect(
      edit.getByText(english ? 'Enter a credential name.' : '请输入凭据名称。', {
        exact: true
      })
    ).toBeVisible();
    expect(credentialUpdates).toBe(0);
    await edit.getByRole('button', { name: english ? 'Cancel' : '取消', exact: true }).click();
    await row.getByRole('cell', { name: 'New ChatGPT', exact: true }).click();
    await details
      .getByRole('button', {
        name: english ? 'Sign in again' : '重新登录',
        exact: true
      })
      .click();
    const relogin = page.getByRole('dialog', {
      name: english ? 'Sign in again with OAuth' : '重新登录 OAuth 凭据'
    });
    await expect(
      relogin.getByRole('textbox', {
        name: english ? /Credential name$/u : /凭据名称$/u
      })
    ).toHaveValue('New ChatGPT');
    await relogin.getByRole('button', { name: english ? 'Cancel' : '取消', exact: true }).click();
    await row.getByRole('cell', { name: 'New ChatGPT', exact: true }).click();
    await details
      .getByRole('button', {
        name: english ? 'Load model catalog' : '加载模型目录',
        exact: true
      })
      .click();
    await expect(
      page.getByRole('dialog', {
        name: english ? 'OAuth model catalog' : 'OAuth 模型目录'
      })
    ).toBeVisible();
  });
}
test('English Codex credentials preserve keyboard tab semantics and stable reauthentication error codes', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page);
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.route('**/api/admin/mar-agent/models', (route) => json(route, { models: [] }));
  await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/, (route) =>
    json(route, { credentials: [credential()] })
  );
  await page.route(new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}$`), (route) =>
    json(route, {
      details: {
        credential: credential(),
        socks5Url: null
      }
    })
  );
  await page.route(
    new RegExp(`/api/admin/mar-agent/codex-credentials/${credentialId}/refresh$`),
    (route) =>
      json(
        route,
        {
          error: {
            code: 'CODEX_CREDENTIAL_REAUTH_REQUIRED',
            message: 'The credential requires reauthentication.'
          }
        },
        409
      )
  );

  await openManagement(page, true);
  const modelsTab = page.getByRole('tab', { name: 'Models', exact: true });
  await modelsTab.focus();
  await modelsTab.press('ArrowRight');
  const credentialsTab = page.getByRole('tab', { name: 'OAuth credentials', exact: true });
  await expect(credentialsTab).toHaveAttribute('aria-selected', 'true');

  const row = page.locator('.mar-ui-table__row').filter({ hasText: 'Team Codex' });
  await row.getByRole('cell', { name: 'Team Codex', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'OAuth credential details' })
    .getByRole('button', { name: 'Refresh credential', exact: true })
    .click();
  await expect(
    page.getByText(
      'The OAuth credential is no longer valid. Sign in again. Code: CODEX_CREDENTIAL_REAUTH_REQUIRED',
      { exact: true }
    )
  ).toBeVisible();
});
test('Enterprise model grants preserve existing credentials and new subscriptions are personal', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page, {
    userId: 1,
    username: 'admin',
    isAdmin: true,
    edition: 'ENTERPRISE',
    licenseState: 'ENTERPRISE_VALID',
    role: 'ADMIN',
    organizationId: 1,
    managementWritable: true
  });
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  let grant: { id: string; targetType: string; targetOrganizationId: number } | undefined;
  const writes: unknown[] = [];
  const loginWrites: unknown[] = [];
  await page.route('**/api/organizations', (route) =>
    json(route, {
      organizations: [
        { id: 1, name: 'Root', parentOrganizationId: null },
        { id: 7, name: 'Platform', parentOrganizationId: 1 }
      ]
    })
  );
  await page.route('**/api/enterprise/users', (route) => json(route, { users: [] }));
  await page.route('**/api/admin/mar-agent/models', (route) =>
    json(route, { models: [{ ...importedModel(), access: grant ? 'PUBLIC' : 'RESTRICTED' }] })
  );
  const shared = credential({ ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 7 } });
  const proxy = {
    id: 'proxy-root',
    name: 'PROXY',
    ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 }
  };
  await page.route('**/api/network-proxies/options**', (route) => json(route, { items: [proxy] }));
  await page.route(`**/api/admin/mar-agent/codex-credentials/${credentialId}`, (route) =>
    json(route, {
      details: {
        credential: shared,
        socks5Url: null,
        networkProxy: { id: proxy.id, name: proxy.name, status: 'AVAILABLE' }
      }
    })
  );
  await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/, (route) =>
    json(route, {
      credentials: [
        shared,
        credential({
          id: 'personal-codex',
          name: 'My subscription',
          ownership: { ownerType: 'PERSONAL', ownerUserId: 1 }
        })
      ]
    })
  );
  await page.route('**/api/resource-grants**', (route) => {
    if (route.request().method() === 'POST') {
      writes.push(route.request().postDataJSON());
      grant = { id: 'grant-1', targetType: 'ORGANIZATION', targetOrganizationId: 7 };
      return json(route, { grant }, 201);
    }
    if (route.request().method() === 'DELETE') {
      grant = undefined;
      return json(route, { success: true });
    }
    return json(route, { grants: grant ? [grant] : [] });
  });
  await page.route('**/api/admin/mar-agent/codex-login-attempts', (route) => {
    loginWrites.push(route.request().postDataJSON());
    return json(route, {
      attempt: {
        id: 'scope-attempt',
        status: 'FAILED',
        code: 'CODEX_DEVICE_AUTH_UNAVAILABLE',
        message: 'Device authorization unavailable.'
      }
    });
  });
  await openManagement(page);
  await page.getByRole('button', { name: '添加模型', exact: true }).click();
  const addModel = page.getByRole('dialog', { name: '添加模型' });
  await addModel.getByRole('combobox', { name: '模型归属' }).click();
  await page.getByRole('option', { name: '组织', exact: true }).click();
  await addModel.locator('.mar-ui-cascader input').fill('Platform');
  await page.getByRole('button', { name: 'Root / Platform', exact: true }).click();
  await addModel.getByRole('combobox', { name: '协议' }).click();
  await page.getByRole('option', { name: 'Codex (legacy)', exact: true }).click();
  await addModel.getByRole('combobox', { name: 'OAuth 凭据' }).click();
  await page.getByRole('option', { name: 'My subscription', exact: true }).click();
  await expect(addModel.getByText(/执行节点会收到运行凭据/u)).toBeVisible();
  await addModel.getByRole('button', { name: '取消', exact: true }).click();
  const row = page.locator('.mar-ui-table__row').filter({ hasText: 'GPT Codex Catalog' });
  await row.getByRole('button', { name: '授权', exact: true }).click();
  const grantDialog = page.getByRole('dialog');
  await expect(grantDialog.getByText(/执行节点会收到运行凭据/u)).toBeVisible();
  const grantAction = grantDialog.getByRole('button', { name: '授权', exact: true });
  await expect(grantAction).toBeVisible();
  await expect(grantAction.locator('[data-mar-icon]')).toHaveCount(0);
  await grantDialog.getByRole('combobox').first().click();
  await page.getByRole('option', { name: '组织', exact: true }).click();
  await grantDialog.locator('.mar-ui-cascader input').fill('Platform');
  await page.getByRole('button', { name: 'Root / Platform', exact: true }).click();
  await grantAction.click();
  await expect(grantDialog.getByRole('button', { name: '撤销', exact: true })).toBeVisible();
  expect(writes).toEqual([
    { resourceType: 'MODEL', modelId, targetType: 'ORGANIZATION', targetOrganizationId: 7 }
  ]);
  await grantDialog.locator('footer').getByRole('button', { name: '关闭', exact: true }).click();
  await expect(row).toContainText('公共');
  const managementScope = page.getByRole('radiogroup', { name: '管理范围', exact: true });
  await managementScope.getByRole('radio', { name: '组织模型' }).check();
  await page.getByRole('tab', { name: 'OAuth 凭据', exact: true }).click();
  await expect(
    page.locator('.mar-ui-table__row').filter({ hasText: 'My subscription' })
  ).toBeVisible();
  await expect(managementScope).toHaveCount(0);
  await page
    .locator('.mar-ui-table__row')
    .filter({ hasText: shared.name })
    .getByRole('button', { name: '编辑', exact: true })
    .click();
  const edit = page.getByRole('dialog', { name: '编辑 OAuth 凭据' });
  const picker = edit.locator('.network-proxy-field').getByRole('combobox').last();
  await expect(picker).toHaveAttribute('placeholder', 'PROXY · 组织Root');
  await picker.click();
  await expect(page.getByRole('option', { name: 'PROXY · 组织Root', exact: true })).toBeVisible();
  await picker.press('Escape');
  await edit.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '添加 OAuth 凭据', exact: true }).click();
  const credentialDialog = page.getByRole('dialog', { name: '添加 OAuth 凭据', exact: true });
  await credentialDialog.getByRole('button', { name: '开始设备登录', exact: true }).click();
  await expect(credentialDialog.locator('.mar-ui-form-item__error')).toBeVisible();
  expect(loginWrites).toHaveLength(0);
  await expect(credentialDialog.getByText('凭据作用域', { exact: true })).toHaveCount(0);
  await credentialDialog.getByRole('textbox').first().fill('Personal Codex');
  await credentialDialog.getByRole('button', { name: '开始设备登录', exact: true }).click();
  await expect.poll(() => loginWrites.length).toBe(1);
  expect(loginWrites).toEqual([{ name: 'Personal Codex', ownership: { ownerType: 'PERSONAL' } }]);
  expect(pageErrors).toEqual([]);
});
test('organization proxy administration opens scoped access without disclosing the saved URL', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockManagementShell(page, {
    userId: 1,
    username: 'admin',
    isAdmin: true,
    edition: 'ENTERPRISE',
    licenseState: 'ENTERPRISE_VALID',
    role: 'ADMIN',
    organizationId: 1,
    managementWritable: true
  });
  const org = { id: 1, name: '研发中心', parentOrganizationId: null, enabled: true };
  await page.route('**/api/enterprise/users', (route) => json(route, { users: [] }));
  await page.route('**/api/organizations', (route) => json(route, { organizations: [org] }));
  await page.route('**/api/network-proxies', (route) =>
    json(route, {
      items: ['研发出口 · 东京', '模型服务 · 新加坡', '多媒体 · 法兰克福'].map((name, i) => ({
        name,
        id: 'p' + i,
        enabled: i !== 2,
        ownership:
          i === 1
            ? { ownerType: 'PERSONAL', ownerUserId: 1 }
            : { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 },
        revision: 1,
        createdAt: 1797762800000,
        updatedAt: 1797762800000 - i * 3600000
      }))
    })
  );
  await page.route('**/api/resource-grants**', (route) => {
    expect(new URL(route.request().url()).searchParams.get('networkProxyId')).toBe('p0');
    return json(route, {
      grants: [{ id: 'g1', targetType: 'ORGANIZATION', targetOrganizationId: 1 }]
    });
  });
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.goto('/console?view=management&management=network-proxies');
  await page.getByRole('button', { name: '进入控制台', exact: true }).click();
  await expect(page.getByRole('radio', { name: '我的代理' })).toBeChecked();
  await page.getByRole('radio', { name: '组织代理' }).check();
  const row = page.locator('.mar-ui-table__row').filter({ hasText: '研发出口' });
  await expect(row).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('console.png'), animations: 'disabled' });
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('input[type=password]')).toHaveValue('');
  await page.screenshot({ path: testInfo.outputPath('edit.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await row.getByRole('button', { name: '授权', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('研发出口 · 东京', { exact: true })).toBeVisible();
  await expect(dialog.getByText(/研发中心/).first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('grant.png'), animations: 'disabled' });
});
