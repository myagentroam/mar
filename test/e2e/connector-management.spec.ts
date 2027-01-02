import { expect, test } from '@playwright/test';
import imagegenManifest from '../../packages/connectors/src/imagegen/connector.json' with { type: 'json' };
import type { ConnectorInstance } from '../../packages/protocol/src/connectors.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
const template = {
  id: imagegenManifest.id,
  name: imagegenManifest.name,
  version: imagegenManifest.version,
  configVersion: imagegenManifest.configVersion,
  scenes: imagegenManifest.scenes,
  capabilities: ['SKILL', 'TOOL'] as const,
  configSchema: imagegenManifest.configSchema
};

test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/connector-management.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`ImageGen manifest configuration validates branches, keeps API keys write-only, and edits a masked proxy ${locale}`, async ({
    page
  }) => {
    await page.setViewportSize(
      locale === 'zh-CN' ? { width: 390, height: 844 } : { width: 1280, height: 900 }
    );
    let instance: ConnectorInstance | undefined;
    let reads = 0;
    const savedProxy = 'socks5://proxy.example.test:1080';
    const writes: Array<Record<string, unknown>> = [];
    await page.route('**/api/**', async (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (url.pathname === '/api/connectors/catalog')
        return route.fulfill({ json: { catalog: [template] } });
      if (url.pathname === '/api/connectors/instances' && method === 'GET')
        return route.fulfill({ json: { instances: instance === undefined ? [] : [instance] } });
      if (url.pathname === '/api/connectors/instances' && method === 'POST') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        writes.push(body);
        instance = {
          id: 'imagegen-instance',
          packageId: 'imagegen',
          configVersion: 1,
          ownership: { ownerType: 'PERSONAL', ownerUserId: 7 },
          revision: 1,
          enabled: true,
          defaultEnabled: true,
          config: {
            provider: 'OPENAI',
            authType: 'API_KEY',
            modelId: 'gpt-image-2'
          },
          configured: { apiKey: true, proxy: true }
        };
        return route.fulfill({ status: 201, json: { instance } });
      }
      if (url.pathname === '/api/connectors/instances/imagegen-instance/connection') {
        reads++;
        if (reads === 1)
          return route.fulfill({
            status: 403,
            json: { error: { message: 'Proxy access denied' } }
          });
        return route.fulfill({
          json: {
            revision: reads === 2 ? 99 : instance!.revision,
            proxies: { socks5Url: savedProxy }
          }
        });
      }
      if (url.pathname === '/api/connectors/instances/imagegen-instance' && method === 'PATCH') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        writes.push(body);
        instance = { ...instance!, revision: instance!.revision + 1 };
        return route.fulfill({ json: { instance } });
      }
      if (url.pathname === '/api/admin/mar-agent/codex-credentials')
        return route.fulfill({ json: { credentials: [] } });
      return route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
    });

    await page.goto(`${fixture.url}connector-management.html?locale=${locale}`);
    if (locale === 'zh-CN')
      await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
    const labels =
      locale === 'zh-CN'
        ? {
            add: '添加连接器',
            kind: '连接器类型',
            create: '创建',
            name: '图片生成',
            type: '配置类型',
            model: '模型 ID',
            enabled: '启用',
            save: '保存',
            edit: '编辑',
            reveal: '显示密码',
            proxy: 'SOCKS5 代理'
          }
        : {
            add: 'Add connector',
            kind: 'Connector type',
            create: 'Create',
            name: 'Image generation',
            type: 'Configuration type',
            model: 'Model ID',
            enabled: 'Enabled',
            save: 'Save',
            edit: 'Edit',
            reveal: 'Show password',
            proxy: 'SOCKS5 proxy'
          };
    const row = page.locator('.mar-ui-table__row').filter({ hasText: labels.name });
    const add = page.getByRole('button', { name: labels.add, exact: true });
    await expect(add).toBeEnabled();
    await expect(row).toHaveCount(0);
    await add.click();
    const dialog = page.getByRole('dialog');
    const kind = dialog.getByRole('combobox', { name: labels.kind });
    await kind.click();
    await page.getByRole('option', { name: labels.name, exact: true }).click();
    await expect(dialog.getByRole('link')).toHaveCount(0);
    await expect(dialog.getByText(labels.enabled, { exact: true })).toBeVisible();
    await expect(dialog).not.toContainText(/允许使用|Disallowing use/);
    const configType = dialog.getByRole('combobox', { name: labels.type, exact: true });
    const proxy = dialog.getByLabel(labels.proxy, { exact: true }).and(page.locator('input'));
    await configType.click();
    await expect(
      page.getByRole('option', { name: locale === 'zh-CN' ? 'OpenAI API Key' : 'OpenAI API key' })
    ).toBeVisible();
    await expect(
      page.getByRole('option', {
        name: locale === 'zh-CN' ? 'OpenAI Codex OAuth' : 'OpenAI Codex OAuth'
      })
    ).toBeVisible();
    await expect(page.getByRole('option')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await dialog
      .getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
      .fill('old-openai-secret');
    await configType.click();
    await page.getByRole('option', { name: 'OpenAI Codex OAuth' }).click();
    await configType.click();
    await page.getByRole('option', { name: /OpenAI API key/i }).click();
    await expect(
      dialog.getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
    ).toHaveValue('');
    await dialog.getByRole('button', { name: labels.create, exact: true }).click();
    await expect(
      dialog
        .getByRole('alert')
        .filter({ hasText: locale === 'zh-CN' ? '必填' : 'required' })
        .first()
    ).toBeVisible();
    expect(writes).toHaveLength(0);
    await dialog.getByRole('textbox', { name: labels.model, exact: true }).fill('gpt-image-2');
    const apiKey = dialog.getByLabel(locale === 'zh-CN' ? 'API Key' : 'API key', { exact: true });
    await apiKey.fill('image-secret');
    await expect(apiKey).toHaveAttribute('type', 'password');
    await dialog.getByRole('button', { name: labels.reveal }).click();
    await expect(apiKey).toHaveAttribute('type', 'text');
    await expect(apiKey).toHaveValue('image-secret');
    await dialog.getByRole('combobox', { name: /代理选择|Proxy selection/ }).click();
    await page.getByRole('option', { name: /自定义 SOCKS5|Custom SOCKS5/ }).click();
    await proxy.fill(savedProxy);
    await dialog.getByRole('button', { name: labels.create, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(writes[0]?.['config']).toEqual({
      provider: 'OPENAI',
      authType: 'API_KEY',
      modelId: 'gpt-image-2',
      apiKey: 'image-secret',
      socks5Url: savedProxy
    });
    await expect(row).toHaveCount(1);
    await expect(
      page.getByRole('columnheader', { name: locale === 'zh-CN' ? '版本' : 'Version', exact: true })
    ).toBeVisible();
    await expect(row.getByRole('cell', { name: template.version, exact: true })).toBeVisible();
    await expect(row).not.toContainText('SKILL');
    await expect(page.getByRole('columnheader', { name: labels.type, exact: true })).toHaveCount(0);
    await expect(
      page.getByRole('columnheader', { name: labels.enabled, exact: true })
    ).toBeVisible();
    await expect(row).toHaveCSS('cursor', 'pointer');
    const name = row.getByRole('button', { name: labels.name, exact: true });
    const color = await name.evaluate((node) => getComputedStyle(node).color);
    await name.hover();
    await expect(name).toHaveCSS('color', color);
    await row.getByRole('cell', { name: template.version, exact: true }).click();
    await expect(dialog.locator('dl.is-bordered')).toBeVisible();
    await expect(dialog).toContainText('SKILL · TOOL');
    await expect(dialog).not.toContainText(/proxy.example.test|image-secret/);
    expect(reads).toBe(0);
    await page.keyboard.press('Escape');
    await expect(row).toContainText(locale === 'zh-CN' ? '个人' : 'Personal');
    await add.click();
    await kind.click();
    await page.getByRole('option', { name: labels.name, exact: true }).click();
    await expect(dialog.getByRole('button', { name: labels.create, exact: true })).toBeDisabled();
    await page.keyboard.press('Escape');
    const instanceRow = page.locator('.mar-ui-table__row').filter({ hasText: labels.name });
    await instanceRow.getByRole('button', { name: labels.edit, exact: true }).click();
    await expect(page.locator('.mar-message--error')).toHaveText([
      /^Proxy access denied\s+.*REQUEST_FAILED_403$/u
    ]);
    await expect(dialog).toHaveCount(0);
    await instanceRow.getByRole('button', { name: labels.edit, exact: true }).click();
    await expect(
      page.getByText(/连接器配置已变更|The connector configuration changed/).first()
    ).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await instanceRow.getByRole('button', { name: labels.edit, exact: true }).click();
    await expect(proxy).toHaveValue(savedProxy);
    await expect(apiKey).toHaveValue('');
    await dialog.getByRole('button', { name: labels.save, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(writes[1]?.['config']).toEqual({
      provider: 'OPENAI',
      authType: 'API_KEY',
      modelId: 'gpt-image-2'
    });
    await instanceRow.getByRole('button', { name: labels.edit, exact: true }).click();
    const editDialog = page.getByRole('dialog');
    await expect(proxy).toHaveValue(savedProxy);
    await expect(proxy).toHaveAttribute('type', 'password');
    await proxy.focus();
    const proxyField = editDialog
      .locator('.mar-ui-form-item')
      .filter({ has: page.getByLabel(labels.proxy, { exact: true }).and(page.locator('input')) });
    await expect(proxyField).toHaveCount(1);
    await expect(proxyField.locator('.mar-form-hint')).toHaveCount(0);
    await expect(proxy).toHaveAttribute(
      'placeholder',
      locale === 'zh-CN' ? 'socks5://主机:端口' : 'socks5://host:port'
    );
    await proxyField.getByRole('button', { name: labels.reveal }).click();
    await expect(proxy).toHaveAttribute('type', 'text');
    await expect(proxy).toHaveValue(savedProxy);
    await expect(proxy).toHaveAccessibleDescription('');
    await proxy.fill('socks5://unsaved.test:1080');
    await expect(
      editDialog.getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
    ).toHaveValue('');
    const editType = editDialog.getByRole('combobox', { name: labels.type, exact: true });
    await editType.click();
    await page.getByRole('option', { name: 'OpenAI Codex OAuth' }).click();
    await expect(proxy).toHaveCount(0);
    await editDialog.getByRole('button', { name: labels.save, exact: true }).click();
    await expect(
      editDialog
        .getByRole('alert')
        .filter({ hasText: locale === 'zh-CN' ? '必填' : 'required' })
        .first()
    ).toBeVisible();
    expect(writes).toHaveLength(2);
    await editType.click();
    await page.getByRole('option', { name: /OpenAI API key/i }).click();
    await editDialog.getByRole('textbox', { name: labels.model, exact: true }).fill('gpt-image-2');
    await editDialog
      .getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
      .fill('rotated-image-secret');
    await expect(proxy).toHaveValue(savedProxy);
    await expect(proxy).toHaveAttribute('type', 'password');
    await proxy.fill('   ');
    await editDialog.getByRole('button', { name: labels.save, exact: true }).click();
    await expect(proxy).toHaveAttribute('aria-invalid', 'true');
    expect(writes).toHaveLength(2);
    await editDialog.locator('.network-proxy-field').getByRole('combobox').first().click();
    await page
      .getByRole('option', { name: locale === 'zh-CN' ? '不使用代理' : 'No proxy', exact: true })
      .click();
    await editDialog.getByRole('button', { name: labels.save, exact: true }).click();
    await expect(editDialog).toHaveCount(0);
    expect(writes[2]?.['config']).toMatchObject({
      authType: 'API_KEY',
      apiKey: 'rotated-image-secret',
      socks5Url: null
    });
    expect(writes[2]?.['expectedRevision']).toBe(2);
  });
}

test('a user key grants one unchecked-by-default connector management permission and reveals a value once', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const keys: unknown[] = [];
  await page.route('**/api/user-api-keys', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { keys } });
    const key = {
      ...route.request().postDataJSON(),
      id: '4b6e29c8-4000-45c4-aef2-6a87aa000000',
      createdAt: Date.now(),
      revokedAt: null
    };
    keys.push(key);
    return route.fulfill({ json: { key, secret: 'fixture-once' } });
  });
  await page.goto(`${fixture.url}connector-management.html?locale=en-US&keys`);
  const entry = page.getByRole('button', { name: 'Create key' });
  await expect(page.getByRole('heading', { name: 'API key management' })).toBeVisible();
  await entry.click();
  const dialog = page.getByRole('dialog');
  const create = dialog.getByRole('button', { name: 'Create key' });
  await dialog.getByRole('textbox', { name: 'Key name' }).fill('CI');
  const permission = dialog.getByRole('checkbox', { name: 'Connector management' });
  await expect(permission).not.toBeChecked();
  await permission.check();
  await create.click();
  await expect(dialog.getByRole('textbox', { name: 'API key' })).toHaveValue('fixture-once');
  expect(keys).toMatchObject([{ name: 'CI', metadata: { connectors: ['manage'] } }]);
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('listitem').getByText('CI', { exact: true })).toBeVisible();
  await entry.click();
  await expect(permission).not.toBeChecked();
  await expect(page.locator('input[value="fixture-once"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('key issuance survives Escape and failed refresh does not leave stale key actions', async ({
  page
}) => {
  const key = {
    id: '4b6e29c8-4000-45c4-aef2-6a87aa000000',
    createdAt: Date.now(),
    name: 'Worker',
    expiresAt: null,
    revokedAt: null,
    metadata: {}
  };
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let issued = false;
  await page.route('**/api/user-api-keys', async (route) => {
    if (route.request().method() === 'GET')
      return issued ? route.fulfill({ status: 503 }) : route.fulfill({ json: { keys: [] } });
    await wait;
    issued = true;
    return route.fulfill({ json: { key, secret: 'fixture-once' } });
  });
  await page.goto(fixture.url + 'connector-management.html?locale=en-US&keys');
  await page.getByRole('button', { name: 'Create key' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Key name' }).fill(key.name);
  const posted = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().endsWith('/api/user-api-keys')
  );
  await dialog.getByRole('button', { name: 'Create key' }).click();
  await posted;
  try {
    await page.keyboard.press('Escape');
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('textbox', { name: 'Key name' })).toBeDisabled();
  } finally {
    release();
  }
  await expect(dialog.getByRole('textbox', { name: 'API key' })).toHaveValue('fixture-once');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Rotate' })).toBeVisible();
  await expect(page.locator('.mar-message--error')).toHaveCount(0);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.locator('.mar-message--error')).toHaveText(['Refresh failed']);
  await expect(page.getByRole('button', { name: 'Rotate' })).toBeVisible();
  await page.route('**/api/user-api-keys', (route) =>
    route.fulfill({ status: 403, json: { error: 'RESOURCE_ACCESS_DENIED' } })
  );
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByText('Unable to load API keys', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Rotate' })).toHaveCount(0);
});

test('a denied readback retires an open one-time API key', async ({ page }) => {
  const key = {
    id: '4b6e29c8-4000-45c4-aef2-6a87aa000000',
    createdAt: Date.now(),
    name: 'Worker',
    expiresAt: null,
    revokedAt: null,
    metadata: {}
  };
  let issued = false;
  const denied = Promise.withResolvers<void>();
  await page.route('**/api/user-api-keys', async (route) => {
    if (route.request().method() === 'POST') {
      issued = true;
      return route.fulfill({ json: { key, secret: 'fixture-once' } });
    }
    if (!issued) return route.fulfill({ json: { keys: [] } });
    await denied.promise;
    return route.fulfill({ status: 403, json: { error: { message: 'Denied' } } });
  });
  await page.goto(fixture.url + 'connector-management.html?locale=en-US&keys');
  await page.getByRole('button', { name: 'Create key' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Key name' }).fill(key.name);
  await dialog.getByRole('button', { name: 'Create key' }).click();
  try {
    await expect(dialog.getByRole('textbox', { name: 'API key' })).toHaveValue('fixture-once');
  } finally {
    denied.resolve();
  }
  await expect(page.locator('.user-api-keys')).toContainText('Unable to load API keys');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.user-api-keys .mar-settings-credential-meta')).toHaveCount(0);
});

test('installation never opens a replacement version for credential entry', async ({ page }) => {
  const upload = {
    instanceId: 'custom-instance',
    sourceId: 'hello',
    packageId: 'custom-hello',
    name: 'Hello',
    version: '1.0.0',
    enabled: false,
    pendingConfiguration: true,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 }
  };
  const replacement = {
    custom: { instanceId: upload.instanceId, sourceId: upload.sourceId },
    id: upload.packageId,
    name: upload.name,
    version: '2.0.0',
    configVersion: 1,
    scenes: ['RUN'],
    capabilities: ['SCRIPT']
  };
  const instance = {
    ...upload,
    id: upload.instanceId,
    configVersion: 1,
    revision: 1,
    defaultEnabled: false,
    config: {},
    configured: {}
  };
  let published = false;
  await page.route('**/api/connectors/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/uploads')) {
      published = true;
      return route.fulfill({ json: { upload } });
    }
    return route.fulfill({
      json: path.endsWith('/catalog')
        ? { catalog: published ? [replacement] : [] }
        : { instances: published ? [instance] : [] }
    });
  });
  await page.goto(fixture.url + 'connector-management.html?locale=en-US');
  await page.getByRole('button', { name: 'Add connector', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Connector type' }).click();
  await page.getByRole('option', { name: 'Custom connector' }).click();
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  const choose = dialog.getByRole('button', { name: 'Choose file' });
  await expect(choose).toBeFocused();
  await expect(choose).toHaveAccessibleDescription(/This field is required/);
  expect(published).toBe(false);
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'hello.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('fixture')
  });
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('table').getByText('2.0.0')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeEnabled();
});

test('saving prevents dismissal and the next masked editor loads independently', async ({
  page
}) => {
  const saved = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const proxy = 'socks5://second.example:1080';
  const first = {
    id: 'first',
    packageId: 'imagegen',
    configVersion: 1,
    revision: 1,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 7 },
    enabled: true,
    defaultEnabled: false,
    config: { provider: 'OPENAI', authType: 'API_KEY', modelId: 'gpt-image-2' },
    configured: { apiKey: true }
  };
  const second = {
    ...first,
    id: 'second',
    revision: 3,
    ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 8 },
    configured: { apiKey: true, proxy: true }
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/catalog')) return route.fulfill({ json: { catalog: [template] } });
    if (path.endsWith('/instances')) return route.fulfill({ json: { instances: [first, second] } });
    if (path.endsWith('/codex-credentials')) return route.fulfill({ json: { credentials: [] } });
    if (path.endsWith('/first') && route.request().method() === 'PATCH') {
      await saved.promise;
      first.revision++;
      first.defaultEnabled = route.request().postDataJSON().defaultEnabled;
      return route.fulfill({ json: { instance: first } });
    }
    if (path.endsWith('/second/connection')) {
      await read.promise;
      return route.fulfill({ json: { revision: 3, proxies: { socks5Url: proxy } } });
    }
    return route.abort();
  });
  await page.goto(`${fixture.url}connector-management.html?locale=en-US&organization`);
  const personal = page.getByRole('row').filter({ hasText: 'Personal' });
  const dialog = page.getByRole('dialog');
  await personal.getByRole('button', { name: 'Edit', exact: true }).click();
  await dialog.getByText('Enabled by default', { exact: true }).click();
  const saving = page.waitForRequest('**/instances/first');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await saving;
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  saved.resolve();
  await expect(dialog).toHaveCount(0);
  await expect(personal.getByRole('cell').nth(-2)).toHaveText('Enabled');
  await page.getByRole('radio', { name: 'Organization connectors' }).check();
  const opening = page.waitForRequest('**/second/connection');
  await page
    .getByRole('row')
    .filter({ hasText: 'Organization' })
    .getByRole('button', { name: 'Edit', exact: true })
    .click();
  await opening;
  read.resolve();
  const input = dialog.getByLabel('SOCKS5 proxy', { exact: true }).and(page.locator('input'));
  await expect(input).toHaveAttribute('type', 'password');
  await expect(input).toHaveValue(proxy);
  await expect(dialog).toHaveCount(1);
});

test('custom proxy choices stay masked and late reads cannot replace connector details', async ({
  page
}) => {
  const proxy = 'socks5://outbound.example:1080';
  const instance = {
    id: 'custom-instance',
    packageId: 'custom-hello',
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
    revision: 2,
    configVersion: 1,
    enabled: true,
    defaultEnabled: false,
    config: {},
    configured: { outbound: true, route: true }
  };
  const custom = {
    custom: { sourceId: 'hello', instanceId: instance.id },
    id: instance.packageId,
    name: 'Hello',
    version: '1.0.0',
    configVersion: 1,
    scenes: ['RUN'],
    capabilities: ['SCRIPT'],
    configSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        outbound: {
          type: 'string',
          format: 'socks5-url',
          writeOnly: true,
          enum: [proxy],
          'x-labelKey': 'Outbound proxy'
        }
      }
    }
  };
  const delayed = Promise.withResolvers<void>();
  await page.route('**/api/connectors/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/catalog')) return route.fulfill({ json: { catalog: [custom] } });
    if (path.endsWith('/instances')) return route.fulfill({ json: { instances: [instance] } });
    if (!path.endsWith('/connection')) return route.abort();
    await delayed.promise;
    return route.fulfill({ json: { revision: 2, proxies: { outbound: proxy } } });
  });
  await page.goto(`${fixture.url}connector-management.html?locale=en-US`);
  const edit = page.getByRole('button', { name: 'Edit', exact: true });
  const dialog = page.getByRole('dialog');
  const pending = page.waitForRequest('**/connection');
  await edit.click();
  await pending;
  await page.getByRole('button', { name: 'Hello' }).press('Enter');
  await expect(dialog.locator('dl')).toBeVisible();
  const loaded = page.waitForResponse('**/connection');
  delayed.resolve();
  await (await loaded).finished();
  await expect(dialog.locator('dl')).toBeVisible();
  await expect(dialog).not.toContainText(proxy);
  await page.keyboard.press('Escape');
  await edit.click();
  await expect(
    dialog.getByLabel('Outbound proxy', { exact: true }).and(page.locator('input'))
  ).toHaveAttribute('type', 'password');
  await expect(
    dialog.getByLabel('Outbound proxy', { exact: true }).and(page.locator('input'))
  ).toHaveValue(proxy);
  await expect(dialog).not.toContainText(proxy);
  await page.keyboard.press('Escape');
  const denied = Promise.withResolvers<void>();
  await page.route(
    '**/api/connectors/instances',
    async (route) => {
      await denied.promise;
      await route.fulfill({ status: 403, json: { error: { message: 'Denied' } } });
    },
    { times: 1 }
  );
  const started = page.waitForRequest('**/api/connectors/instances');
  await page.getByRole('button', { name: 'Refresh' }).click();
  await started;
  try {
    await edit.click();
    await expect(
      dialog.getByLabel('Outbound proxy', { exact: true }).and(page.locator('input'))
    ).toHaveValue(proxy);
  } finally {
    denied.resolve();
  }
  await expect(edit).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(edit).toBeVisible();
});

test('ZIP upload refreshes the list; updates immediately retain the configuration and pin subsequent edits to the new version', async ({
  page
}) => {
  const item = {
    instanceId: 'custom-instance',
    sourceId: 'hello',
    packageId: 'custom-hello',
    name: 'Hello',
    version: '1.0.0',
    enabled: false,
    pendingConfiguration: true,
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 }
  };
  const custom = {
    custom: { sourceId: item.sourceId, instanceId: item.instanceId },
    id: item.packageId,
    name: item.name,
    configVersion: 1,
    scenes: ['RUN'],
    capabilities: ['SCRIPT'],
    configSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['authKey', 'verbose', 'notify', 'proxy'],
      properties: {
        proxy: { type: 'string', 'x-labelKey': 'Profile' },
        socks5Url: {
          type: 'string',
          format: 'socks5-url',
          writeOnly: true,
          'x-labelKey': 'Optional proxy'
        },
        verbose: { type: 'boolean', 'x-labelKey': 'Verbose' },
        notify: { type: 'boolean', default: true, 'x-labelKey': 'Notify' },
        authKey: { type: 'string', writeOnly: true, 'x-labelKey': 'Access key' }
      }
    }
  };
  const instance = {
    id: item.instanceId,
    ...item,
    configVersion: 1,
    revision: 1,
    defaultEnabled: false,
    config: {},
    configured: { authKey: false, proxy: false, socks5Url: false }
  };
  let uploaded = false;
  const releaseUpdate = Promise.withResolvers<void>();
  const writes: unknown[] = [];
  await page.route('**/api/connectors/**', async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path.endsWith('/catalog'))
      return route.fulfill({
        json: { catalog: uploaded ? [{ ...custom, version: item.version }] : [] }
      });
    if (path.endsWith('/instances'))
      return route.fulfill({ json: { instances: uploaded ? [instance] : [] } });
    if (path.includes('/uploads')) {
      expect(req.headers()['content-type']).toBe('application/zip');
      if (uploaded) {
        expect(path).toBe('/api/connectors/uploads/custom-instance');
        expect(req.method()).toBe('PUT');
        await releaseUpdate.promise;
        item.version = '1.1.0';
      } else expect(req.method()).toBe('POST');
      uploaded = true;
      return route.fulfill({ json: { upload: item } });
    }
    const input = req.postDataJSON();
    writes.push(input);
    Object.assign(instance, {
      config: { verbose: true, notify: false, proxy: 'production' },
      enabled: input.enabled,
      defaultEnabled: input.defaultEnabled,
      revision: instance.revision + 1,
      pendingConfiguration: false,
      // The credential named proxy binds authKey, not the public proxy field or socks5Url.
      configured: { authKey: true, proxy: true, socks5Url: false }
    });
    return route.fulfill({ json: { instance } });
  });
  await page.goto(`${fixture.url}connector-management.html?locale=en-US`);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const upload = async (name: string) => {
    const chooser = page.waitForEvent('filechooser');
    await button(name).click();
    await (
      await chooser
    ).setFiles({ name: 'hello.zip', mimeType: 'application/zip', buffer: Buffer.from('fixture') });
  };
  await expect(page.getByRole('link')).toHaveCount(0);
  await button('Add connector').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Connector type' }).click();
  await page.getByRole('option', { name: 'Custom connector' }).click();
  await expect(
    dialog.getByRole('link', { name: 'Custom connector development guide' })
  ).toHaveAttribute('href', '/docs/en-US/runners/mar-agent#custom-connector-development');
  await button('Create').click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  expect(uploaded).toBe(false);
  await upload('Choose file');
  expect(uploaded).toBe(false);
  await button('Create').click();
  await expect(dialog.getByRole('textbox', { name: 'Access key' })).toBeVisible();
  const defaultSwitch = dialog.getByRole('switch', { name: 'Enabled by default' });
  await expect(defaultSwitch).toBeVisible();
  await expect(defaultSwitch).not.toBeChecked();
  await expect(dialog).not.toContainText('Only enable trusted scripts');
  await button('Cancel').click();
  await expect(page.getByText('Needs configuration', { exact: true })).toBeVisible();
  await button('Hello').click();
  await expect(page.getByRole('dialog').getByText('hello', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await button('Edit').click();
  await defaultSwitch.press('Space');
  await expect(defaultSwitch).toBeChecked();
  await page.getByRole('textbox', { name: 'Access key' }).fill('fixture');
  await page.getByRole('textbox', { name: 'Profile' }).fill('production');
  await button('Save').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await button('Hello').click();
  await expect(dialog.getByText('Configured', { exact: true })).toHaveCount(1);
  await expect(dialog.getByText('production')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('cell', { name: 'Hello', exact: true })).toBeVisible();
  const refreshCatalog = Promise.withResolvers<void>();
  await page.route(
    '**/api/connectors/catalog',
    async (route) => {
      await refreshCatalog.promise;
      await route.fallback();
    },
    { times: 1 }
  );
  try {
    await button('Refresh').click();
    await expect(button('Refresh')).toBeDisabled();
    await expect(button('Edit')).toBeEnabled();
    await expect(button('Update version')).toBeEnabled();
    await button('Update version').click();
  } finally {
    refreshCatalog.resolve();
  }
  await expect(dialog).not.toContainText('Hello');
  await expect(dialog).not.toContainText('1.0.0');
  const chooseFile = dialog.getByRole('button', { name: 'Choose file' });
  const hint = 'ZIP files only, up to 10 MiB.';
  await expect(chooseFile).toHaveAccessibleDescription(hint);
  const hintSize = await dialog
    .getByText(hint)
    .evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
  expect(hintSize).toBeLessThan(
    await dialog
      .getByText('Connector package', { exact: true })
      .evaluate((node) => parseFloat(getComputedStyle(node).fontSize))
  );
  const submitUpdate = dialog.getByRole('button', { name: 'Update version', exact: true });
  await submitUpdate.click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await upload('Choose file');
  await expect(dialog).toContainText('hello.zip');
  await button('Cancel').click();
  expect(item.version).toBe('1.0.0');
  await button('Update version').click();
  await expect(dialog).not.toContainText('hello.zip');
  await upload('Choose file');
  expect(item.version).toBe('1.0.0');
  const publishing = page.waitForRequest('**/uploads/custom-instance');
  await submitUpdate.click();
  await publishing;
  try {
    await expect(button('Cancel')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(submitUpdate).toBeDisabled();
  } finally {
    releaseUpdate.resolve();
  }
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('cell', { name: '1.1.0', exact: true })).toBeVisible();
  await expect(
    page.getByText('Version published. Existing settings and enabled targets are unchanged.')
  ).toBeVisible();
  await expect(page.getByText('Review new version')).toHaveCount(0);
  await button('Edit').click();
  await expect(defaultSwitch).toBeChecked();
  await defaultSwitch.uncheck();
  await expect(page.getByRole('textbox', { name: 'Access key' })).toHaveValue('');
  await expect(dialog.getByRole('button', { name: 'Clear saved secret' })).toHaveCount(0);
  const savedKey = page.getByRole('textbox', { name: 'Access key' });
  await savedKey.fill('discarded-replacement');
  await savedKey.clear();
  const profile = dialog.getByRole('textbox', { name: 'Profile' });
  await profile.fill('');
  await button('Save').click();
  await expect(dialog.getByRole('alert').filter({ hasText: /required/i })).toBeVisible();
  expect(writes).toHaveLength(1);
  await profile.fill('production');
  await expect(page.getByRole('checkbox', { name: /I reviewed version/ })).toHaveCount(0);
  await button('Save').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(writes).toMatchObject([
    {
      expectedVersion: '1.0.0',
      defaultEnabled: true,
      config: { authKey: 'fixture', verbose: false, notify: true }
    },
    { expectedVersion: '1.1.0', defaultEnabled: false }
  ]);
  expect(writes[1]).not.toHaveProperty('trustVersion');
  expect(writes[1]).toHaveProperty('config', { verbose: true, notify: false, proxy: 'production' });
  await page.route('**/api/connectors/instances', (route) =>
    route.fulfill({ status: 403, json: { error: { message: 'Forbidden' } } })
  );
  await button('Refresh').click();
  await expect(page.getByRole('table').getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(button('Add connector')).toBeDisabled();
  await expect(button('Edit')).toHaveCount(0);
  await page.unroute('**/api/connectors/instances');
  await button('Refresh').click();
  await expect(button('Add connector')).toBeEnabled();
  await expect(button('Edit')).toBeVisible();
});

test('an uploaded schema selects dependent options without carrying secrets between branches', async ({
  page
}) => {
  const proxy = 'socks5://outbound.example:1080';
  const instance = {
    id: 'custom-instance',
    packageId: 'custom-demo',
    ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
    revision: 2,
    configVersion: 1,
    enabled: true,
    defaultEnabled: false,
    config: { engine: 'Alpha', preset: 'A' },
    configured: { key: true, route: true }
  };
  const custom = {
    custom: { sourceId: 'demo', instanceId: instance.id },
    id: instance.packageId,
    name: 'Example',
    version: '1.0.0',
    configVersion: 1,
    capabilities: ['SCRIPT'],
    configSchema: {
      type: 'object',
      additionalProperties: false,
      oneOf: ['Alpha', 'Beta'].map((engine) => ({
        required: ['engine', 'preset'],
        properties: {
          engine: { type: 'string', const: engine, 'x-labelKey': 'Engine' },
          preset: {
            type: 'string',
            enum: [engine[0], engine + ' custom'],
            default: engine[0],
            'x-labelKey': 'Preset'
          },
          key: { type: 'string', writeOnly: true, 'x-labelKey': 'Access key' },
          route: { type: 'string', writeOnly: true, format: 'socks5-url', 'x-labelKey': 'Route' }
        }
      }))
    }
  };
  await page.route('**/api/connectors/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/catalog')) return route.fulfill({ json: { catalog: [custom] } });
    if (path.endsWith('/instances')) return route.fulfill({ json: { instances: [instance] } });
    if (path.endsWith('/connection'))
      return route.fulfill({ json: { revision: 2, proxies: { route: proxy } } });
    if (route.request().method() === 'PATCH') return route.fulfill({ json: { instance } });
    return route.abort();
  });
  await page.goto(`${fixture.url}connector-management.html?locale=en-US`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const key = page.getByLabel('Access key', { exact: true });
  await expect(page.getByRole('button', { name: 'Clear saved secret' })).toHaveCount(0);
  await expect(key).toHaveAttribute(
    'placeholder',
    'Leave blank while editing to keep the current key.'
  );
  await expect(key).toHaveAttribute('type', 'password');
  const form = page.getByRole('dialog');
  await expect(form.getByLabel('Route', { exact: true }).and(page.locator('input'))).toHaveValue(
    proxy
  );
  await form.getByLabel('Access key', { exact: true }).fill('discard');
  await form.getByRole('combobox', { name: 'Engine' }).click();
  await page.getByRole('option', { name: 'Beta' }).click();
  await expect(form.getByLabel('Route', { exact: true }).and(page.locator('input'))).toHaveCount(0);
  await form.getByRole('combobox', { name: 'Proxy selection' }).click();
  await page.getByRole('option', { name: /Custom SOCKS5/ }).click();
  await expect(form.getByLabel('Route', { exact: true }).and(page.locator('input'))).toHaveValue(
    ''
  );
  await expect(form.getByLabel('Access key', { exact: true })).toHaveValue('');
  await form.getByRole('combobox', { name: 'Preset' }).click();
  await expect(key).not.toHaveAttribute('placeholder', /Leave blank/);
  await expect(page.getByRole('option', { name: 'Alpha custom', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'Beta custom' }).click();
  await form.getByLabel('Route', { exact: true }).and(page.locator('input')).fill(proxy);
  const save = page.waitForRequest((request) => request.method() === 'PATCH');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await save).postDataJSON().config).toEqual({
    engine: 'Beta',
    preset: 'Beta custom',
    route: proxy
  });
});

test('switching connector templates discards inactive proxy drafts with the same field name', async ({
  page
}) => {
  const other = { ...template, id: 'other-image', name: 'connectors.mediaTools.name' };
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({
      json: path.endsWith('/catalog')
        ? { catalog: [template, other] }
        : path.endsWith('/instances')
          ? { instances: [] }
          : { credentials: [] }
    });
  });
  await page.goto(fixture.url + 'connector-management.html?locale=en-US');
  await page.getByText('Add connector', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  const kind = dialog.getByRole('combobox').first();
  const field = dialog.locator('.network-proxy-field');
  const choose = async (control: typeof kind, name: string) => {
    await control.click();
    await page.getByRole('option', { name, exact: true }).click();
  };
  await choose(kind, 'Image generation');
  const mode = field.getByRole('combobox').first();
  await choose(mode, 'Custom SOCKS5 URL');
  const input = field.locator('input[type=password]');
  await input.fill('socks5://first.invalid:1080');
  await choose(mode, 'No proxy');
  await choose(kind, 'Media Tools');
  await choose(mode, 'Custom SOCKS5 URL');
  await expect(input).toHaveValue('');
});

test('ImageGen submits a resource binding instead of the proxy URL', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1100, height: 860 });
  let posted: unknown;
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/catalog')) return route.fulfill({ json: { catalog: [template] } });
    if (path.endsWith('/options'))
      return route.fulfill({
        json: {
          items: [
            {
              id: 'east',
              name: '研发出口 · 东京',
              ownership: { ownerType: 'PERSONAL', ownerUserId: 7 }
            }
          ]
        }
      });
    if (path.endsWith('/instances') && route.request().method() === 'POST') {
      posted = route.request().postDataJSON();
      return route.fulfill({ status: 201, json: { instance: { id: 'img' } } });
    }
    return route.fulfill({
      json: path.endsWith('/instances') ? { instances: [] } : { credentials: [] }
    });
  });
  await page.goto(fixture.url + 'connector-management.html?locale=zh-CN');
  await page.getByText('添加连接器', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: '连接器类型' }).click();
  await page.getByRole('option', { name: '图片生成' }).click();
  await dialog.getByLabel('模型 ID', { exact: true }).fill('gpt-image-2');
  await dialog.getByRole('textbox', { name: 'API Key' }).fill('example-key');
  const field = dialog.locator('.network-proxy-field');
  await field.getByRole('combobox').first().click();
  await page.getByRole('option', { name: '使用网络代理' }).click();
  await dialog.getByText('创建', { exact: true }).click();
  await expect(dialog.getByRole('alert').filter({ hasText: '请选择网络代理' })).toBeVisible();
  expect(posted).toBeUndefined();
  await field.getByRole('combobox').first().click();
  await page.getByRole('option', { name: '不使用代理', exact: true }).click();
  await expect(dialog.getByRole('alert').filter({ hasText: '请选择网络代理' })).toHaveCount(0);
  await field.getByRole('combobox').first().click();
  await page.getByRole('option', { name: '使用网络代理' }).click();
  await field.getByRole('combobox').last().click();
  await page.getByRole('option', { name: /研发出口/ }).click();
  await expect(dialog.getByText('请选择网络代理', { exact: true })).toHaveCount(0);
  await expect(page.getByText('CODEX_CREDENTIAL_RESPONSE_INVALID')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('imagegen.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await field.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('mobile.png'), animations: 'disabled' });
  await dialog.getByText('创建', { exact: true }).click();
  await expect.poll(() => posted).toMatchObject({ networkProxyIds: { socks5Url: 'east' } });
  expect(posted).not.toHaveProperty('config.socks5Url');
});
