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
  test(`ImageGen manifest configuration validates branches, keeps secrets write-only, and clears optional proxy ${locale}`, async ({
    page
  }) => {
    await page.setViewportSize(
      locale === 'zh-CN' ? { width: 390, height: 844 } : { width: 1280, height: 900 }
    );
    let instance: ConnectorInstance | undefined;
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
            provider: 'BYTED_ARK',
            modelId: 'ark-image',
            url: 'https://ark.example.test/images'
          },
          configured: { apiKey: true, proxy: true }
        };
        return route.fulfill({ status: 201, json: { instance } });
      }
      if (url.pathname === '/api/connectors/instances/imagegen-instance/connection')
        return route.fulfill({ json: { socks5Url: 'socks5://proxy.example.test:1080' } });
      if (url.pathname === '/api/connectors/instances/imagegen-instance' && method === 'PATCH') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        writes.push(body);
        instance = { ...instance!, revision: 2 };
        return route.fulfill({ json: { instance } });
      }
      if (url.pathname === '/api/admin/mar-agent/codex-credentials')
        return route.fulfill({ json: { credentials: [] } });
      return route.fulfill({ status: 404, json: { error: { message: 'Not found' } } });
    });

    await page.goto(`${fixture.url}connector-management.html?locale=${locale}`);
    const labels =
      locale === 'zh-CN'
        ? {
            configure: '配置',
            name: '图片生成',
            type: '配置类型',
            model: '模型 ID',
            url: '图片生成接口 URL',
            save: '保存',
            edit: '编辑',
            clear: '清除已保存的秘密'
          }
        : {
            configure: 'Configure',
            name: 'Image generation',
            type: 'Configuration type',
            model: 'Model ID',
            url: 'Image-generation endpoint URL',
            save: 'Save',
            edit: 'Edit',
            clear: 'Clear saved secret'
          };
    const row = page.locator('.mar-ui-table__row').filter({ hasText: labels.name });
    await row.getByRole('button', { name: labels.configure, exact: true }).click();
    const dialog = page.getByRole('dialog');
    const configType = dialog.getByRole('combobox', { name: labels.type, exact: true });
    await configType.click();
    await expect(
      page.getByRole('option', { name: locale === 'zh-CN' ? 'OpenAI API Key' : 'OpenAI API key' })
    ).toBeVisible();
    await expect(
      page.getByRole('option', {
        name: locale === 'zh-CN' ? 'OpenAI Codex OAuth' : 'OpenAI Codex OAuth'
      })
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await dialog
      .getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
      .fill('old-openai-secret');
    await configType.click();
    await page
      .getByRole('option', {
        name: locale === 'zh-CN' ? '火山方舟 Ark' : 'Volcengine Ark',
        exact: true
      })
      .click();
    await expect(
      dialog.getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
    ).toHaveValue('');
    await dialog.getByRole('button', { name: labels.save, exact: true }).click();
    await expect(
      dialog
        .getByRole('alert')
        .filter({ hasText: locale === 'zh-CN' ? '必填' : 'required' })
        .first()
    ).toBeVisible();
    expect(writes).toHaveLength(0);
    await dialog.getByRole('textbox', { name: labels.model, exact: true }).fill('ark-image');
    await dialog
      .getByRole('textbox', { name: labels.url, exact: true })
      .fill('https://ark.example.test/images');
    await dialog
      .getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
      .fill('ark-secret');
    await dialog.getByRole('button', { name: labels.save, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(writes[0]?.['config']).toEqual({
      provider: 'BYTED_ARK',
      modelId: 'ark-image',
      url: 'https://ark.example.test/images',
      apiKey: 'ark-secret'
    });
    await expect(
      page.locator('.mar-ui-table__row').filter({ hasText: labels.name }).getByRole('button', {
        name: labels.configure,
        exact: true
      })
    ).toHaveCount(0);

    const instanceRow = page.locator('.mar-ui-table__row').filter({ hasText: labels.name });
    await instanceRow.getByRole('button', { name: labels.edit, exact: true }).click();
    const editDialog = page.getByRole('dialog');
    await expect(
      editDialog.getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
    ).toHaveValue('');
    const editType = editDialog.getByRole('combobox', { name: labels.type, exact: true });
    await editType.click();
    await page
      .getByRole('option', {
        name: locale === 'zh-CN' ? 'OpenAI API Key' : 'OpenAI API key',
        exact: true
      })
      .click();
    await expect(
      editDialog.getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
    ).toHaveValue('');
    await expect(editDialog.locator('.connector-secret-state')).toHaveCount(0);
    await editDialog.getByRole('button', { name: labels.save, exact: true }).click();
    await expect(
      editDialog
        .getByRole('alert')
        .filter({ hasText: locale === 'zh-CN' ? '必填' : 'required' })
        .first()
    ).toBeVisible();
    expect(writes).toHaveLength(1);
    await editType.click();
    await page
      .getByRole('option', {
        name: locale === 'zh-CN' ? '火山方舟 Ark' : 'Volcengine Ark',
        exact: true
      })
      .click();
    await editDialog.getByRole('textbox', { name: labels.model, exact: true }).fill('ark-image');
    await editDialog
      .getByRole('textbox', { name: labels.url, exact: true })
      .fill('https://ark-next.example.test/images');
    await editDialog.getByRole('button', { name: labels.save, exact: true }).click();
    await expect(
      editDialog
        .getByRole('alert')
        .filter({ hasText: locale === 'zh-CN' ? '必填' : 'required' })
        .first()
    ).toBeVisible();
    expect(writes).toHaveLength(1);
    await editDialog
      .getByRole('textbox', { name: locale === 'zh-CN' ? 'API Key' : 'API key' })
      .fill('rotated-ark-secret');
    await editDialog.getByRole('button', { name: labels.clear, exact: true }).click();
    await editDialog.getByRole('button', { name: labels.save, exact: true }).click();
    await expect(editDialog).toHaveCount(0);
    expect(writes[1]?.['config']).toMatchObject({
      url: 'https://ark-next.example.test/images',
      apiKey: 'rotated-ark-secret',
      socks5Url: null
    });
    expect(writes[1]?.['expectedRevision']).toBe(1);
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
  const entry = page.getByRole('button', { name: 'User API keys' });
  await entry.click();
  const dialog = page.getByRole('dialog');
  const create = dialog.getByRole('button', { name: 'Create key' });
  await create.click();
  await dialog.getByRole('textbox', { name: 'Key name' }).fill('CI');
  const permission = dialog.getByRole('checkbox', { name: 'Connector management' });
  await expect(permission).not.toBeChecked();
  await permission.check();
  await create.click();
  await expect(dialog.getByRole('textbox', { name: 'API key' })).toHaveValue('fixture-once');
  expect(keys).toMatchObject([{ name: 'CI', metadata: { connectors: ['manage'] } }]);
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await entry.click();
  await expect(dialog.getByText('CI', { exact: true })).toBeVisible();
  await expect(page.locator('input[value="fixture-once"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('ZIP upload refreshes the list; update keeps configuration and pins trust to the reviewed version', async ({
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
      required: ['authKey', 'verbose', 'notify'],
      properties: {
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
    configured: { authKey: false },
    requiresTrust: false
  };
  let uploaded = false;
  const writes: unknown[] = [];
  await page.route('**/api/connectors/**', (route) => {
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
        item.version = '1.1.0';
        instance.requiresTrust = true;
      } else expect(req.method()).toBe('POST');
      uploaded = true;
      return route.fulfill({ json: { upload: item } });
    }
    const input = req.postDataJSON();
    writes.push(input);
    Object.assign(instance, {
      config: { verbose: true, notify: false },
      enabled: input.enabled,
      revision: instance.revision + 1,
      pendingConfiguration: false,
      configured: { authKey: true },
      requiresTrust: false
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
  await upload('Upload ZIP');
  await expect(page.getByText('Needs configuration', { exact: true })).toBeVisible();
  await button('Details').click();
  await expect(page.getByRole('dialog').getByText('hello', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await button('Edit').click();
  await page.getByRole('textbox', { name: 'Access key' }).fill('fixture');
  await button('Save').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await upload('Update ZIP');
  await expect(page.getByText('Review new version')).toBeVisible();
  await button('Edit').click();
  await expect(page.getByRole('textbox', { name: 'Access key' })).toHaveValue('');
  await page.getByRole('checkbox', { name: /I reviewed version 1.1.0/ }).check();
  await button('Save').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(writes).toMatchObject([
    { expectedVersion: '1.0.0', config: { authKey: 'fixture', verbose: false, notify: true } },
    { expectedVersion: '1.1.0', trustVersion: true }
  ]);
  expect(writes[1]).toHaveProperty('config', { verbose: true, notify: false });
});
