import { expect, test, type Locator, type Page } from '@playwright/test';
import { json, mockConsoleApi } from './support/web-console-api.js';

type EnterpriseRole = 'ADMIN' | 'ORG_ADMIN' | 'MEMBER';

type Identity = {
  readonly role: EnterpriseRole;
  readonly licenseState: 'ENTERPRISE_VALID' | 'ENTERPRISE_FROZEN';
  readonly managementWritable: boolean;
};

type Locale = {
  readonly openConsole: string;
  readonly modelTab: string;
  readonly credentialsTab: string;
  readonly connectorsTab: string;
  readonly personalOrderTab: string;
  readonly systemConfiguration: string;
  readonly compactTab: string;
  readonly compactEnabled: string;
  readonly compactModel: string;
  readonly compactEffort: string;
  readonly compactSave: string;
  readonly compactSaved: string;
  readonly compactModelRequired: string;
  readonly compactEffortRequired: string;
};

function locale(english: boolean): Locale {
  return english
    ? {
        openConsole: 'Open console',
        modelTab: 'Models',
        credentialsTab: 'OAuth credentials',
        connectorsTab: 'Connectors',
        personalOrderTab: 'My model order',
        systemConfiguration: 'System Configuration',
        compactTab: 'Advanced',
        compactEnabled: 'Enable dedicated Compact model',
        compactModel: 'Model',
        compactEffort: 'Reasoning effort',
        compactSave: 'Save',
        compactSaved: 'Compact configuration saved.',
        compactModelRequired: 'Choose an enabled model.',
        compactEffortRequired: 'Choose a reasoning effort supported by this model.'
      }
    : {
        openConsole: '进入控制台',
        modelTab: '模型',
        credentialsTab: 'OAuth 凭据',
        connectorsTab: '连接器',
        personalOrderTab: '我的模型顺序',
        systemConfiguration: '系统配置',
        compactTab: '高级',
        compactEnabled: '启用专用 Compact 模型',
        compactModel: '模型',
        compactEffort: '思考强度',
        compactSave: '保存',
        compactSaved: 'Compact 配置已保存。',
        compactModelRequired: '请选择已启用的模型。',
        compactEffortRequired: '请选择该模型支持的思考强度。'
      };
}

function model(
  id: string,
  name: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id,
    name,
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://api.openai.com/v1',
    modelId: id,
    contextWindowTokens: 200_000,
    maxOutputTokens: 16_384,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['medium'],
    defaultReasoningEffort: 'medium',
    titleGeneration: false,
    codeMode: false,
    hostedWebSearch: false,
    responsesPreviousResponseId: false,
    enabled: true,
    sortOrder: 0,
    access: 'RESTRICTED',
    credentialType: 'INLINE_API_KEY',
    credentialConfigured: true,
    lastTestedAt: null,
    lastTestStatus: 'UNVERIFIED',
    lastTestCode: null,
    ...overrides
  };
}

const defaultDisabledConfiguration = { enabled: false, modelId: null, reasoningEffort: null };

async function mockMarAgentConsole(page: Page, english: boolean, identity: Identity) {
  if (english) await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);

  const admin = {
    authenticated: true,
    userId: 1,
    mustChangePassword: false,
    username: 'admin',
    isAdmin: identity.role === 'ADMIN',
    edition: 'ENTERPRISE',
    licenseState: identity.licenseState,
    role: identity.role,
    organizationId: 1,
    managementWritable: identity.managementWritable
  };
  let authenticated = false;
  await page.unroute('**/api/auth/me');
  await page.unroute('**/api/auth/login');
  await page.route('**/api/auth/me', (route) =>
    json(route, authenticated ? admin : { authenticated: false, mustChangePassword: false })
  );
  await page.route('**/api/auth/login', (route) => {
    authenticated = true;
    return json(route, { ...admin, csrfToken: 'csrf-1' });
  });
  await page.route('**/api/license', (route) =>
    json(route, {
      edition: 'ENTERPRISE',
      state: identity.licenseState,
      reason: null,
      licenseId: 'license-1',
      enterpriseName: 'Compact test enterprise',
      expiresAt: null,
      managementWritable: identity.managementWritable
    })
  );
  await page.route('**/api/license/request-code', (route) =>
    json(route, { requestCode: 'MAR1.compact.test' })
  );
  await page.route('**/api/resources*', (route) => json(route, { nodes: [], workspaces: [] }));
  await page.route('**/api/management/nodes', (route) => json(route, { nodes: [] }));
  await page.route('**/api/enterprise/users', (route) => json(route, { users: [] }));
  await page.route('**/api/environment-secrets**', (route) => json(route, { secrets: [] }));
  await page.route('**/api/mar-agent/models', (route) => json(route, { models: [] }));
  await page.route('**/api/admin/mar-agent/prompt-completion', (route) =>
    json(route, { configuration: { enabled: true, modelId: null, reasoningEffort: null } })
  );
}

async function mockOrganizations(page: Page): Promise<void> {
  await page.route('**/api/organizations', (route) =>
    json(route, { organizations: [{ id: 1, name: 'Root', parentOrganizationId: null }] })
  );
}

function compactModels(): Record<string, unknown>[] {
  return [
    model('coding-anthropic', 'coding', {
      protocol: 'ANTHROPIC_MESSAGES',
      baseUrl: 'https://api.anthropic.com',
      reasoningEfforts: ['low', 'high'],
      defaultReasoningEffort: 'high',
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 }
    }),
    model('luna-responses', 'luna'),
    model('minimal-model', 'minimal', {
      reasoningEfforts: [],
      defaultReasoningEffort: 'low'
    }),
    model('retired-model', 'retired', { enabled: false })
  ];
}

type CompactMock = {
  reads: () => number;
  writes: () => readonly Record<string, unknown>[];
  requests: () => number;
  setConfiguration: (configuration: Record<string, unknown>) => void;
};

async function mockCompactEndpoint(
  page: Page,
  initialReadFailure?: { status: number; code: string; message: string; requestId?: string }
): Promise<CompactMock> {
  await page.route('**/api/admin/mar-agent/memory', (route) =>
    json(route, { configuration: defaultDisabledConfiguration })
  );
  const models = compactModels();
  await page.route(/\/api\/admin\/mar-agent\/models$/u, (route) => json(route, { models }));
  await page.route(/\/api\/admin\/mar-agent\/codex-credentials$/u, (route) =>
    json(route, { credentials: [] })
  );
  let configuration: Record<string, unknown> = { ...defaultDisabledConfiguration };
  let readFailure = initialReadFailure;
  let reads = 0;
  let requests = 0;
  const writes: Record<string, unknown>[] = [];
  await page.route(/\/api\/admin\/mar-agent\/compact$/u, (route) => {
    requests += 1;
    if (route.request().method() === 'GET') {
      reads += 1;
      if (readFailure !== undefined) {
        const { status, ...error } = readFailure;
        return json(route, { error }, status);
      }
      return json(route, { configuration });
    }
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      writes.push(body);
      configuration = body;
      readFailure = undefined;
      return json(route, { configuration });
    }
    return json(route, {}, 405);
  });
  return {
    reads: () => reads,
    writes: () => writes,
    requests: () => requests,
    setConfiguration: (next) => {
      configuration = next;
      readFailure = undefined;
    }
  };
}

// Shared hosts occasionally flap network interfaces while Chromium is fetching the dev-server
// module graph, killing in-flight requests with ERR_NETWORK_CHANGED and leaving the SPA shell
// unmounted. A bounded reload recovers that environmental failure; it never retries assertions.
async function gotoConsole(page: Page, management: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    await page.goto(`/console?view=management&management=${management}`);
    try {
      await page.waitForSelector('#app > *', { timeout: 20_000 });
      return;
    } catch (error) {
      if (attempt >= 2) throw error;
    }
  }
}

async function openMarAgentManagement(page: Page, strings: Locale): Promise<void> {
  await gotoConsole(page, 'mar-agent-models');
  await page.getByRole('button', { name: strings.openConsole, exact: true }).click();
}

function compactFormItems(panel: Locator, page: Page, strings: Locale) {
  return {
    enabled: panel.locator('.mar-ui-form-item').filter({
      has: page.getByText(strings.compactEnabled, { exact: true })
    }),
    model: panel.locator('.mar-ui-form-item').filter({
      has: page.getByText(strings.compactModel, { exact: true })
    }),
    effort: panel.locator('.mar-ui-form-item').filter({
      has: page.getByText(strings.compactEffort, { exact: true })
    })
  };
}

async function openCompactTab(
  page: Page,
  strings: Locale,
  writable = true
): Promise<{ readonly panel: Locator; readonly items: ReturnType<typeof compactFormItems> }> {
  await expect(
    page.getByRole('button', { name: strings.connectorsTab, exact: true })
  ).toBeVisible();
  const tab = page.getByRole('tab', { name: strings.compactTab, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  const panel = page
    .getByRole('tabpanel', { name: strings.compactTab, exact: true })
    .locator('.compact-settings')
    .first();
  const items = compactFormItems(panel, page, strings);
  if (writable)
    await expect(items.model.getByRole('combobox')).toBeEnabled({
      timeout: 20_000
    });
  return { panel, items };
}

async function selectModel(page: Page, items: ReturnType<typeof compactFormItems>, name: string) {
  await items.model.getByRole('combobox').click();
  await page.getByRole('option', { name, exact: true }).click();
}

for (const english of [false, true]) {
  const strings = locale(english);
  const language = english ? 'en-US' : 'zh-CN';
  test(`Prompt Tab settings save independently of Compact ${language}`, async ({ page }) => {
    await mockMarAgentConsole(page, english, {
      role: 'ADMIN',
      licenseState: 'ENTERPRISE_VALID',
      managementWritable: true
    });
    await mockOrganizations(page);
    const compact = await mockCompactEndpoint(page);
    const writes: unknown[] = [];
    let configuration = {
      enabled: true,
      modelId: null as string | null,
      reasoningEffort: null as string | null
    };
    await page.route('**/api/admin/mar-agent/prompt-completion', (route) => {
      if (route.request().method() === 'PUT') {
        configuration = route.request().postDataJSON();
        writes.push(configuration);
      }
      return json(route, { configuration });
    });
    await openMarAgentManagement(page, strings);
    await openCompactTab(page, strings);
    const panel = page
      .getByRole('tabpanel', { name: strings.compactTab, exact: true })
      .locator('.compact-settings')
      .nth(1);
    const save = panel.getByRole('button', { name: english ? 'Save' : '保存', exact: true });
    const predictionSwitch = panel.getByRole('switch', {
      name: english ? 'Enable prompt prediction' : '启用输入预测',
      exact: true
    });
    await expect(predictionSwitch).toBeChecked();
    await save.click();
    await expect(panel.getByText(strings.compactModelRequired, { exact: true })).toBeVisible();
    expect(writes).toHaveLength(0);
    await panel.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'luna', exact: true }).click();
    await save.click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({
      enabled: true,
      modelId: 'luna-responses',
      reasoningEffort: 'medium'
    });
    expect(compact.writes()).toHaveLength(0);
    await panel.getByRole('button', { name: english ? 'Refresh' : '刷新', exact: true }).click();
    await expect(panel.getByRole('combobox').first()).toHaveAttribute('placeholder', 'luna');
  });

  test(`Work prompt prediction preference is browser-local in Appearance ${language}`, async ({
    page
  }) => {
    await mockMarAgentConsole(page, english, {
      role: 'ADMIN',
      licenseState: 'ENTERPRISE_VALID',
      managementWritable: true
    });
    await mockOrganizations(page);
    await page.route('**/api/oauth-bindings', (route) => json(route, { bindings: [] }));
    const preferenceRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/prompt-completion/preferences')) {
        preferenceRequests.push(request.method());
      }
    });

    async function openAppearance() {
      await page.getByRole('button', { name: english ? 'Settings' : '设置', exact: true }).click();
      await page
        .getByRole('button', { name: english ? 'Appearance' : '外观', exact: true })
        .click();
    }
    await openMarAgentManagement(page, strings);
    await openAppearance();
    const prediction = page.getByRole('combobox', {
      name: english ? 'Composer Prediction' : '输入预测',
      exact: true
    });
    const row = page.locator('.completion-preferences');
    await expect(row).toContainText(english ? 'On' : '开启');
    expect(
      await page.evaluate(() => localStorage.getItem('mar.prompt-completion.enabled'))
    ).toBeNull();
    await expect(row.getByRole('button')).toHaveCount(0);
    await expect(page.getByRole('switch')).toHaveCount(0);
    await expect(prediction).toBeVisible();
    await prediction.click();
    await expect(page.getByRole('option')).toHaveCount(2);
    await page.getByRole('option', { name: english ? 'Off' : '关闭', exact: true }).click();
    await expect(row).toContainText(english ? 'Off' : '关闭');
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('mar.prompt-completion.enabled')))
      .toBe('false');
    await page.reload();
    await openAppearance();
    await expect(row).toContainText(english ? 'Off' : '关闭');
    await prediction.focus();
    await prediction.press('Enter');
    await page.getByRole('option', { name: english ? 'On' : '开启', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('mar.prompt-completion.enabled')))
      .toBe('true');
    expect(preferenceRequests).toEqual([]);
  });

  test(`MAR Agent Compact settings support complete editing and required-field validation ${language}`, async ({
    page
  }) => {
    test.setTimeout(180_000);
    await mockMarAgentConsole(page, english, {
      role: 'ADMIN',
      licenseState: 'ENTERPRISE_VALID',
      managementWritable: true
    });
    await mockOrganizations(page);
    const mock = await mockCompactEndpoint(page);

    await openMarAgentManagement(page, strings);
    const { panel, items } = await openCompactTab(page, strings);

    await expect.poll(() => mock.reads()).toBe(1);
    const modelSelect = items.model.getByRole('combobox');
    const effortSelect = items.effort.getByRole('combobox');
    const saveButton = panel.getByRole('button', { name: strings.compactSave, exact: true });

    // Only the dedicated model configuration remains, with one switch and two selections.
    await expect(panel.locator('.mar-ui-form-item')).toHaveCount(3);
    await expect(panel.getByRole('switch')).toHaveCount(1);
    await expect(panel.getByRole('combobox')).toHaveCount(2);
    await expect(panel.getByRole('checkbox')).toHaveCount(0);
    await expect(panel.getByRole('radio')).toHaveCount(0);
    await expect(panel.getByText(/标准|高密度|Standard|High-density/u)).toHaveCount(0);

    // Initial authority: disabled configuration without model or effort.
    await expect(items.enabled.getByRole('switch')).not.toBeChecked();
    await expect(modelSelect).not.toHaveAttribute('placeholder', 'coding');
    await expect(effortSelect).toBeDisabled();

    // Enabling without a model is blocked by the form rules before any request.
    await items.enabled.getByRole('switch').click();
    await expect(items.enabled.getByRole('switch')).toBeChecked();
    await saveButton.click();
    await expect(page.getByText(strings.compactModelRequired, { exact: true })).toBeVisible();
    await expect(page.getByText(strings.compactEffortRequired, { exact: true })).toBeVisible();
    expect(mock.writes()).toHaveLength(0);

    // Candidates come from the managed model directory; the preferred organization model is
    // offered first and disabled models cannot be picked.
    await modelSelect.click();
    await expect(page.getByRole('listbox').getByRole('option').first()).toContainText('coding');
    await expect(page.getByRole('option', { name: 'retired', exact: true })).toBeDisabled();
    await page.keyboard.press('Escape');

    // Effort follows each model's public effort list and its declared default.
    await selectModel(page, items, 'coding');
    await expect(modelSelect).toHaveAttribute('placeholder', 'coding');
    await expect(effortSelect).toContainText('high');
    await effortSelect.click();
    await expect(page.getByRole('option', { name: 'low', exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: 'high', exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: 'medium', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');

    await selectModel(page, items, 'luna');
    await expect(effortSelect).toContainText('medium');
    await effortSelect.click();
    await expect(page.getByRole('option', { name: 'medium', exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: 'low', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');

    await selectModel(page, items, 'minimal');
    await expect(effortSelect).toContainText('low');
    await selectModel(page, items, 'coding');
    await expect(effortSelect).toContainText('high');

    await saveButton.click();
    await expect.poll(() => mock.writes().length).toBe(1);
    expect(mock.writes()[0]).toEqual({
      enabled: true,
      modelId: 'coding-anthropic',
      reasoningEffort: 'high'
    });
    await expect(page.getByText(strings.compactSaved, { exact: true }).last()).toBeVisible();
    await expect(items.enabled.getByRole('switch')).toBeChecked();
    await expect(modelSelect).toHaveAttribute('placeholder', 'coding');
    await expect(effortSelect).toContainText('high');

    // Reopening the tab re-reads the server state instead of keeping a local copy.
    await page.getByRole('tab', { name: strings.modelTab, exact: true }).click();
    mock.setConfiguration({
      enabled: true,
      modelId: 'luna-responses',
      reasoningEffort: 'medium'
    });
    const readsAfterSave = mock.reads();
    await openCompactTab(page, strings);
    await expect.poll(() => mock.reads()).toBe(readsAfterSave + 1);
    await expect(items.enabled.getByRole('switch')).toBeChecked();
    await expect(modelSelect).toHaveAttribute('placeholder', 'luna');
    await expect(effortSelect).toContainText('medium');

    // Disabling keeps the selected model but turns the dedicated model off.
    await items.enabled.getByRole('switch').click();
    await expect(items.enabled.getByRole('switch')).not.toBeChecked();
    await saveButton.click();
    await expect.poll(() => mock.writes().length).toBe(2);
    expect(mock.writes()[1]).toEqual({
      enabled: false,
      modelId: 'luna-responses',
      reasoningEffort: 'medium'
    });

    // Switching to the main model tab and back never rewrites the configuration.
    const writesBeforeTabSwitch = mock.writes().length;
    const readsBeforeTabSwitch = mock.reads();
    await page.getByRole('tab', { name: strings.modelTab, exact: true }).click();
    await openCompactTab(page, strings);
    await expect.poll(() => mock.reads()).toBe(readsBeforeTabSwitch + 1);
    await expect(items.enabled.getByRole('switch')).not.toBeChecked();
    await expect(modelSelect).toHaveAttribute('placeholder', 'luna');
    await expect(effortSelect).toContainText('medium');
    expect(mock.writes()).toHaveLength(writesBeforeTabSwitch);

    // Navigating away discards an unsaved change to the dedicated Compact switch.
    await items.enabled.getByRole('switch').click();
    await expect(items.enabled.getByRole('switch')).toBeChecked();
    await page.getByRole('tab', { name: strings.modelTab, exact: true }).click();
    await openCompactTab(page, strings);
    await expect(items.enabled.getByRole('switch')).not.toBeChecked();
    expect(mock.writes()).toHaveLength(writesBeforeTabSwitch);

    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      await page.evaluate(() => window.innerWidth)
    );
    await page.screenshot({ path: test.info().outputPath(`mar-agent-compact-${language}.png`) });

    // The compact configuration has no entry on the system configuration page.
    const compactRequestsBeforeSystemPage = mock.requests();
    await gotoConsole(page, 'configuration');
    await expect(
      page.getByRole('button', { name: strings.systemConfiguration, exact: true })
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/compact/iu)).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(mock.requests()).toBe(compactRequestsBeforeSystemPage);
  });
}

for (const role of ['ORG_ADMIN', 'MEMBER'] as const) {
  test(`MAR Agent Compact settings are hidden from ${role} without API requests zh-CN`, async ({
    page
  }) => {
    test.setTimeout(150_000);
    await mockMarAgentConsole(page, false, {
      role,
      licenseState: 'ENTERPRISE_VALID',
      managementWritable: true
    });
    await mockOrganizations(page);
    const mock = await mockCompactEndpoint(page);
    const zhStrings = locale(false);

    await openMarAgentManagement(page, zhStrings);
    await expect(page.locator('.mar-ui-table__row').filter({ hasText: 'coding' })).toBeVisible();

    await expect(page.getByRole('tab', { name: '高级', exact: true })).toHaveCount(0);
    await page.getByRole('tab', { name: zhStrings.credentialsTab, exact: true }).click();
    await page.getByRole('tab', { name: zhStrings.modelTab, exact: true }).click();
    await page.getByRole('button', { name: zhStrings.personalOrderTab, exact: true }).click();
    await expect(page.getByTestId('personal-model-order')).toBeVisible();
    expect(mock.requests()).toBe(0);
    expect(mock.reads()).toBe(0);
  });
}

test('MAR Agent Compact settings replace an invalid stored configuration only on save', async ({
  page
}) => {
  test.setTimeout(150_000);
  const strings = locale(true);
  await mockMarAgentConsole(page, true, {
    role: 'ADMIN',
    licenseState: 'ENTERPRISE_VALID',
    managementWritable: true
  });
  await mockOrganizations(page);
  const mock = await mockCompactEndpoint(page, {
    status: 400,
    code: 'MAR_AGENT_COMPACT_STORED_CONFIG_INVALID',
    message: 'The stored Compact configuration is invalid.',
    requestId: 'compact-read-1'
  });

  await openMarAgentManagement(page, strings);
  const { panel, items } = await openCompactTab(page, strings);
  const hint = panel.getByText(/The saved Compact configuration is invalid/u);
  await expect(hint).toBeVisible();
  await expect(hint).toContainText('MAR_AGENT_COMPACT_STORED_CONFIG_INVALID');
  await expect(hint).toContainText('compact-read-1');
  await expect(items.enabled.getByRole('switch')).not.toBeChecked();
  expect(mock.writes()).toEqual([]);

  await items.enabled.getByRole('switch').click();
  await selectModel(page, items, 'coding');
  await panel.getByRole('button', { name: strings.compactSave, exact: true }).click();
  await expect(hint).toHaveCount(0);
  expect(mock.writes()).toEqual([
    { enabled: true, modelId: 'coding-anthropic', reasoningEffort: 'high' }
  ]);
});

test('MAR Agent Compact settings cannot overwrite configuration on an unrelated read failure', async ({
  page
}) => {
  test.setTimeout(150_000);
  const strings = locale(true);
  await mockMarAgentConsole(page, true, {
    role: 'ADMIN',
    licenseState: 'ENTERPRISE_VALID',
    managementWritable: true
  });
  await mockOrganizations(page);
  const mock = await mockCompactEndpoint(page, {
    status: 503,
    code: 'INTERNAL_ERROR',
    message: 'Unable to read Compact settings.'
  });

  await openMarAgentManagement(page, strings);
  const { panel } = await openCompactTab(page, strings, false);
  await expect(page.getByText(/Unable to read Compact settings/u)).toBeVisible();
  await expect(
    panel.getByRole('button', { name: strings.compactSave, exact: true })
  ).toBeDisabled();
  expect(mock.writes()).toEqual([]);
  mock.setConfiguration(defaultDisabledConfiguration);
  await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.poll(() => mock.reads()).toBe(2);
  await expect(panel.getByRole('button', { name: strings.compactSave, exact: true })).toBeEnabled();
  expect(mock.writes()).toEqual([]);
});

test('MAR Agent Compact settings stay read-only under a frozen license en-US', async ({ page }) => {
  test.setTimeout(150_000);
  await mockMarAgentConsole(page, true, {
    role: 'ADMIN',
    licenseState: 'ENTERPRISE_FROZEN',
    managementWritable: false
  });
  await mockOrganizations(page);
  const mock = await mockCompactEndpoint(page);
  const enStrings = locale(true);

  await openMarAgentManagement(page, enStrings);
  const { panel, items } = await openCompactTab(page, enStrings, false);

  await expect.poll(() => mock.reads()).toBe(1);
  await expect(panel.getByRole('switch')).toHaveCount(1);
  await expect(panel.getByRole('switch')).toBeDisabled();
  await expect(items.model.getByRole('combobox')).toBeDisabled();
  await expect(items.effort.getByRole('combobox')).toBeDisabled();
  await expect(
    panel.getByRole('button', { name: enStrings.compactSave, exact: true })
  ).toBeDisabled();
  expect(mock.writes()).toHaveLength(0);
  expect(mock.requests()).toBe(1);
  await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.poll(() => mock.reads()).toBe(2);
  await expect(panel.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
  await expect(
    panel.getByRole('button', { name: enStrings.compactSave, exact: true })
  ).toBeDisabled();
  expect(mock.writes()).toHaveLength(0);
});

test('MAR Agent Compact settings fit a 320px viewport without horizontal overflow zh-CN', async ({
  page
}) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 320, height: 720 });
  await mockMarAgentConsole(page, false, {
    role: 'ADMIN',
    licenseState: 'ENTERPRISE_VALID',
    managementWritable: true
  });
  await mockOrganizations(page);
  const mock = await mockCompactEndpoint(page);
  mock.setConfiguration({ enabled: true, modelId: 'coding-anthropic', reasoningEffort: 'high' });
  const zhStrings = locale(false);

  await openMarAgentManagement(page, zhStrings);
  const { items } = await openCompactTab(page, zhStrings);
  await expect.poll(() => mock.reads()).toBe(1);
  await expect(items.enabled.getByRole('switch')).toBeChecked();
  await expect(items.model.getByRole('combobox')).toHaveAttribute('placeholder', 'coding');

  const metrics = await page.evaluate(() => {
    const section = document.querySelector<HTMLElement>('.compact-settings');
    return {
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      sectionOverflow: section ? section.scrollWidth - section.clientWidth : 0
    };
  });
  expect(metrics.documentWidth).toBeLessThanOrEqual(metrics.viewportWidth);
  expect(metrics.sectionOverflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: test.info().outputPath('mar-agent-compact-zh-CN-320px.png') });
});

test('MAR Agent Compact settings fit a 390px mobile viewport en-US', async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await mockMarAgentConsole(page, true, {
    role: 'ADMIN',
    licenseState: 'ENTERPRISE_VALID',
    managementWritable: true
  });
  await mockOrganizations(page);
  const mock = await mockCompactEndpoint(page);
  mock.setConfiguration({ enabled: true, modelId: 'coding-anthropic', reasoningEffort: 'high' });
  const enStrings = locale(true);

  await openMarAgentManagement(page, enStrings);
  const { panel, items } = await openCompactTab(page, enStrings);
  await expect.poll(() => mock.reads()).toBe(1);
  await expect(panel.locator('.mar-ui-form-item')).toHaveCount(3);
  await expect(items.effort.getByRole('combobox')).toContainText('high');

  const metrics = await page.evaluate(() => {
    const section = document.querySelector<HTMLElement>('.compact-settings');
    return {
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      sectionOverflow: section ? section.scrollWidth - section.clientWidth : 0
    };
  });
  expect(metrics.documentWidth).toBeLessThanOrEqual(metrics.viewportWidth);
  expect(metrics.sectionOverflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: test.info().outputPath('mar-agent-compact-en-US-390px.png') });
});

test('Conversation memory settings and model are separate zh-CN', async ({ page }, info) => {
  await page.setViewportSize({ width: 1340, height: 840 });
  await mockMarAgentConsole(page, false, {
    role: 'ADMIN',
    licenseState: 'ENTERPRISE_VALID',
    managementWritable: true
  });
  await mockOrganizations(page);
  await mockCompactEndpoint(page);
  await page.route('**/api/admin/mar-agent/prompt-completion', (r) =>
    json(r, { configuration: defaultDisabledConfiguration })
  );
  let saved = false;
  await page.route('**/api/admin/mar-agent/memory', (r) => {
    if (r.request().method() === 'PUT') {
      expect(r.request().postDataJSON()).toEqual({
        enabled: true,
        modelId: 'luna-responses',
        reasoningEffort: 'medium'
      });
      saved = true;
    }
    return json(r, {
      configuration: { enabled: saved, modelId: 'luna-responses', reasoningEffort: 'medium' }
    });
  });
  const strings = locale(false);
  await openMarAgentManagement(page, strings);
  await openCompactTab(page, strings);
  const modelPanel = page.locator('.memory-model');
  await modelPanel.getByRole('switch').click();
  await modelPanel.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.screenshot({ animations: 'disabled', path: info.outputPath('memory-admin.png') });
  await modelPanel.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => saved).toBe(true);
  let summary =
    '你正在开发一款跨平台的协作工具，最近在梳理对话与项目的关系。\n\n你习惯使用中文交流。讨论架构时，偏好先看结论，再了解不同方案的取舍。';
  let attempts = 0;
  let personalEnabled = true;
  let loseResponse = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/memory', async (r) => {
    if (r.request().method() === 'PUT') {
      personalEnabled = r.request().postDataJSON().enabled;
      if (loseResponse) return r.abort();
    }
    if (r.request().method() === 'POST') {
      if (attempts === 4) {
        expect(r.request().postDataJSON()).toEqual({ revision: 2, request: '改为 Rust 示例。' });
        attempts++;
        summary = summary.replace('TypeScript', 'Rust');
        return r.abort();
      }
      expect(r.request().postDataJSON()).toEqual({
        request: '请记住，我更喜欢 TypeScript 示例。',
        revision: 1
      });
      expect(r.request().headers().accept).toBe('application/x-ndjson');
      if (++attempts === 1) {
        await gate;
        return r.abort();
      }
      if (attempts === 2)
        return r.fulfill({
          contentType: 'application/x-ndjson',
          body: JSON.stringify({ error: { status: 504, code: 'MEMORY_TIMEOUT' } }) + '\n'
        });
      if (attempts === 3)
        return json(r, { error: { code: 'MEMORY_DISABLED', message: 'Memory disabled.' } }, 409);
      summary =
        '# 沟通偏好\r\n- 中文优先。\r\n\r\n# 工作与协作\r\n\r\n## Atlas\r\n- **TypeScript** 示例。\r\n- <b>plain</b>\r\n- ![示意图](https://example.invalid/p.png)';
    }
    return json(r, {
      summary,
      personalEnabled,
      systemEnabled: saved,
      revision: attempts === 5 ? 3 : attempts === 4 ? 2 : 1
    });
  });
  await page.route('**/api/oauth-bindings', (r) => json(r, { bindings: [] }));
  await page.goto('/console?view=settings&settings=account');
  await page.getByRole('button', { name: '记忆', exact: true }).click();
  const box = page.getByRole('textbox', { name: '调整记忆' });
  const toggle = page.getByRole('switch', { name: '使用个人记忆' });
  const title = page.getByRole('heading', { name: '记忆', level: 1, exact: true });
  const heading = page.getByRole('heading', { name: '记忆摘要' });
  const expectCollapsed = async () => {
    await expect(title).toBeVisible();
    await expect(heading).toHaveCount(0);
    await expect(page.locator('.memory-body, .memory-request')).toHaveCount(0);
    await expect(box).toHaveCount(0);
  };
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expectCollapsed();
  await page.screenshot({ animations: 'disabled', path: info.outputPath('memory-off.png') });
  await toggle.press('Space');
  await expect(toggle).toBeChecked();
  await expect(heading).toBeVisible();
  const bodyLeft = (await page.locator('.memory-preference').boundingBox())!.x;
  expect((await heading.boundingBox())!.x).toBe(bodyLeft);
  expect((await page.locator('.memory-request').boundingBox())!.x).toBe(bodyLeft);
  expect((await toggle.boundingBox())!.y).toBeLessThan((await heading.boundingBox())!.y);
  const expectInputSize = async (size: string) => {
    await expect(box).toHaveCSS('font-size', size);
    expect(await box.evaluate((field) => getComputedStyle(field, '::placeholder').fontSize)).toBe(
      size
    );
  };
  await expectInputSize('14px');
  await box.fill('请记住，我更喜欢 TypeScript 示例。');
  await expect(page.locator('.memory-body')).toContainText('跨平台');
  await page.screenshot({ animations: 'disabled', path: info.outputPath('memory-personal.png') });
  const send = page.getByRole('button', { name: '发送', exact: true });
  await expect(send).toHaveCSS('width', '24px');
  expect(
    await page.locator('.memory-actions').evaluate((el) => getComputedStyle(el, '::before').content)
  ).toBe('none');
  const arrow = send.locator('[data-mar-icon="send"]');
  await expect(arrow).toBeVisible();
  expect(
    await arrow.evaluate(
      (el) =>
        parseFloat(getComputedStyle(el).fontSize) /
        parseFloat(getComputedStyle(document.documentElement).fontSize)
    )
  ).toBeCloseTo(0.92, 2);
  await box.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  expect(attempts).toBe(0);
  await box.press('Enter');
  await expect.poll(() => attempts).toBe(1);
  const feedback = page.locator('.memory-actions [role=status]');
  await expect(feedback).toContainText('正在整理');
  await page.getByRole('button', { name: '停止', exact: true }).click();
  release();
  await expect(feedback).toContainText('已停止');
  await expect(box).not.toBeEmpty();
  await send.click();
  await expect(feedback).toContainText('超时');
  await expect(box).not.toBeEmpty();
  await send.click();
  await expect(page.locator('.memory-actions [role=status]')).toContainText('未更新');
  await expect(box).not.toBeEmpty();
  await send.click();
  const preview = page.locator('.memory-body');
  await expect(preview.getByRole('heading', { level: 1 })).toHaveText(['沟通偏好', '工作与协作']);
  await expect(preview.getByRole('heading', { level: 2 })).toHaveText('Atlas');
  await expect(preview.getByRole('listitem')).toHaveText([
    '中文优先。',
    'TypeScript 示例。',
    '<b>plain</b>',
    '示意图'
  ]);
  await expect(feedback).toContainText('新增 4 条');
  await expect(preview.locator('strong')).toHaveText('TypeScript');
  await expect(preview.locator('img,b')).toHaveCount(0);
  await expect(page.locator('.memory-body')).toContainText('TypeScript');
  await expect(box).toBeEmpty();
  await expect(send).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(box).toBeVisible();
  await box.click();
  await expectInputSize('14px');
  await expect(send).toHaveCSS('width', '36px');
  expect(await preview.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ animations: 'disabled', path: info.outputPath('memory-mobile.png') });
  await box.fill('改为 Rust 示例。');
  await send.click();
  await expect(feedback).toContainText('已重新读取摘要');
  await expect(preview).toContainText('Rust');
  await expect(box).toHaveValue('改为 Rust 示例。');
  expect(attempts).toBe(5);
  // The write succeeded but the client must recover the actual switch state via GET.
  loseResponse = true;
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expectCollapsed();
  await expect(page.getByRole('status').filter({ hasText: '未能确认开关变更' })).toBeVisible();
  loseResponse = false;
  await toggle.click();
  await expect(page.locator('.memory-body')).toContainText('Rust');
  saved = false;
  await page.setViewportSize({ width: 1340, height: 840 });
  await page.goto('/console?view=settings&settings=account');
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await page.getByRole('button', { name: '记忆', exact: true }).click();
  await expect(toggle).toBeDisabled();
  await expectCollapsed();
  await expect(page.getByText('管理员已关闭系统记忆。')).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: info.outputPath('memory-system-off.png') });
});
