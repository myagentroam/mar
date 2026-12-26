import { expect, test, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/web-core/src/view/settings/ConversationTemplateManagementPage.vue
// @test-covers ee/web/src/view/settings/ConversationTemplateManagementPage.vue
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/management-page.html');
});
test.afterAll(async () => {
  await fixture?.close();
});
const path = '/api/admin/conversation-templates';
const summary = {
  id: 'review',
  name: 'Review template',
  nodeId: 'node-0',
  description: '',
  currentVersionId: 'version-1',
  available: true,
  status: 'ACTIVE',
  createdAt: 1,
  updatedAt: 2
};
const template = { ...summary, draftRevision: 3, publishedVersion: 1 };
const draft = {
  name: summary.name,
  description: '',
  nodeId: summary.nodeId,
  workspaceId: 'workspace',
  templateId: summary.id,
  revision: 3,
  updatedAt: 2,
  allowedModels: [{ modelId: 'coding', name: 'Coding' }],
  defaultModelId: 'coding',
  connectorIds: [],
  networkMode: 'NONE',
  quotas: { maxStorageBytes: 10485760, maxUploadBytes: 1048576 }
};
const apiRequestsByPage = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const apiRequests: string[] = [];
  apiRequestsByPage.set(page, apiRequests);
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    const method = route.request().method();
    apiRequests.push(`${method} ${pathname}`);
    if (method !== 'GET') return route.fulfill({ status: 405 });
    switch (pathname) {
      case path:
        return route.fulfill({
          json: { templates: [template], page: 1, pageSize: 20, total: 2, hasMore: false }
        });
      case `${path}/review`:
        return route.fulfill({ json: { template, draft, versions: [] } });
      case `${path}/model-options`:
        return route.fulfill({ json: { models: draft.allowedModels } });
      case `${path}/connector-options`:
        return route.fulfill({ json: { connectors: [] } });
      case '/api/workspaces':
        return route.fulfill({
          json: { workspaces: [{ id: 'workspace', displayName: 'Workspace' }] }
        });
      case '/api/organizations':
        return route.fulfill({
          json: {
            organizations: [
              { id: 7, name: 'Platform', parentOrganizationId: null },
              { id: 8, name: 'Reviewers', parentOrganizationId: 7 }
            ]
          }
        });
      default:
        return route.fulfill({ status: 404 });
    }
  });
  await page.goto(`${fixture.url}management-page.html?area=templates&locale=en-US`);
});

test('The development guide opens from the toolbar after New template, not from either form', async ({
  page,
  context
}) => {
  const name = 'Conversation Template Development Guide';
  const path = '/docs/en-US/administration/template-workspace-maintenance';
  await context.route(`**${path}`, (route) =>
    route.fulfill({ contentType: 'text/html', body: `<h1>${name}</h1>` })
  );
  const create = page.getByRole('button', { name: 'New template', exact: true });
  const link = page.getByRole('link', { name });
  await expect(link).toHaveAttribute('href', path);
  await create.focus();
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  const [manual] = await Promise.all([page.waitForEvent('popup'), page.keyboard.press('Enter')]);
  await expect(manual.getByRole('heading', { name })).toBeVisible();
  await manual.close();
  await create.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('link', { name })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('link', { name })).toHaveCount(0);
});

test('Administrators reorder the full active directory, cancel or save', async ({ page }) => {
  const second = { ...template, id: 'second', name: 'Another' };
  const rows = [
    template,
    second,
    { ...template, id: 'old', name: 'Old', status: 'ARCHIVED', available: false }
  ];
  const writes: unknown[] = [];
  await page.route('**/api/admin/conversation-templates', (route) =>
    route.fulfill({ json: { templates: rows } })
  );
  await page.route('**/api/admin/conversation-templates/order', (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await expect(page.getByRole('button', { name: 'Adjust order' })).toBeEnabled();
  const pending = Promise.withResolvers<void>();
  await page.route(
    '**/api/admin/conversation-templates?*',
    async (route) => {
      await pending.promise;
      await route.fallback();
    },
    { times: 1 }
  );
  try {
    await click('Refresh');
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Adjust order' })).toBeEnabled();
    await click('Adjust order');
    await expect(page.getByRole('button', { name: 'Move Another up' })).toBeVisible();
  } finally {
    pending.resolve();
  }
  await expect(page.getByText('Old', { exact: true })).toHaveCount(0);
  await click('Move Another up');
  await click('Cancel');
  expect(writes).toEqual([]);
  await click('Adjust order');
  await click('Move Another up');
  await click('Save order');
  await expect(page.getByRole('button', { name: 'Adjust order' })).toBeVisible();
  expect(writes).toEqual([{ templateIds: ['second', 'review'] }]);
});

test('Default model can be selected directly outside the old recommendations', async ({ page }) => {
  const writes: unknown[] = [];
  const replacement = { modelId: 'other', name: 'Other model' };
  await page.route(`**${path}/model-options**`, (route) =>
    route.fulfill({ json: { models: [...draft.allowedModels, replacement] } })
  );
  await page.route(`**${path}/review`, (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { template, draft, versions: [] } });
    writes.push(route.request().postDataJSON());
    return route.fulfill({
      json: { template, draft: { ...draft, allowedModels: [replacement], defaultModelId: 'other' } }
    });
  });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/Recommended models/i)).toHaveCount(0);
  await dialog.getByRole('combobox', { name: /Default model/i }).click();
  await page.getByRole('option', { name: 'Other model' }).click();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ defaultModelId: 'other' });
  expect(writes[0]).not.toHaveProperty('allowedModels');
});

test('A model directory failure is not a stale default and retry restores the saved selection', async ({
  page
}) => {
  let reads = 0;
  await page.route(`**${path}/model-options**`, (route) =>
    ++reads === 1
      ? route.fulfill({
          status: 503,
          json: { error: 'SERVICE_UNAVAILABLE', message: 'Unavailable' }
        })
      : route.fulfill({ json: { models: draft.allowedModels } })
  );
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  const model = dialog.getByRole('combobox', { name: /Default model/i });
  await expect(save).toBeDisabled();
  await model.focus();
  await model.press('Tab');
  const retry = dialog.getByRole('button', { name: /retry/i });
  await expect(retry).toBeVisible();
  await expect(dialog.getByText(/This default model is unavailable/)).toHaveCount(0);
  await retry.click();
  await expect(save).toBeEnabled();
  await expect(dialog.getByText(/This default model is unavailable/)).toHaveCount(0);
  await expect(model).toHaveAttribute('placeholder', 'Coding');
  await model.click();
  await expect(page.getByRole('option', { name: 'Coding', selected: true })).toBeVisible();
});

test('A stale default blocks saving until cleared, even when the catalog has another model', async ({
  page
}) => {
  const writes: unknown[] = [];
  await page.route(`**${path}/model-options**`, (route) =>
    route.fulfill({ json: { models: [{ modelId: 'another', name: 'Another' }] } })
  );
  await page.route(`**${path}/review`, (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { template, draft, versions: [] } });
    writes.push(route.request().postDataJSON());
    return route.fulfill({
      json: { template, draft: { ...draft, allowedModels: [], defaultModelId: undefined } }
    });
  });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  await expect(dialog.getByText(/This default model is unavailable/)).toBeVisible();
  await expect(save).toBeDisabled();
  await dialog.getByRole('button', { name: 'Remove unavailable' }).click();
  await save.click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).not.toHaveProperty('defaultModelId');
  expect(writes[0]).not.toHaveProperty('allowedModels');
});

test('An empty model directory permits a template without a default', async ({ page }) => {
  const empty = { ...draft, allowedModels: [], defaultModelId: undefined };
  const writes: unknown[] = [];
  await page.route(`**${path}/model-options**`, (route) => route.fulfill({ json: { models: [] } }));
  await page.route(`**${path}/review`, (route) => {
    if (route.request().method() !== 'GET') writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { template, draft: empty, versions: [] } });
  });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ draftRevision: 3 });
  expect(writes[0]).not.toHaveProperty('allowedModels');
  expect(writes[0]).not.toHaveProperty('defaultModelId');
});

test('Draft testing and saving lock the current inputs and preserve edits on retry', async ({
  page
}) => {
  await page.setViewportSize({ width: 375, height: 640 });
  const tested = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  const submitted: unknown[] = [];
  await page.route(`**${path}/review**`, async (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fallback();
    submitted.push(request.postDataJSON());
    if (request.method() === 'POST') {
      await tested.promise;
      return route.fulfill({
        json: { inspection: { valid: true, code: null, message: 'Valid', checkedAt: 5 } }
      });
    }
    if (submitted.length === 2) return route.fulfill({ status: 503 });
    await saved.promise;
    return route.fulfill({ json: { template: summary, draft: { ...draft, revision: 4 } } });
  });
  try {
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const input = dialog.getByRole('textbox', { name: 'Name', exact: true });
    const save = dialog.getByRole('button', { name: 'Save', exact: true });
    const inspect = dialog.getByRole('button', { name: 'Test draft' });
    await input.fill('');
    await save.click();
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(submitted).toEqual([]);
    await input.fill('Revised name');
    const memory = dialog.getByLabel('Sandbox memory limit (MiB)', { exact: true });
    await expect(memory).toHaveValue('1024');
    await memory.fill('1536');
    await memory.blur();
    await inspect.click();
    await expect.poll(() => submitted.length).toBe(1);
    await expect(save).toBeDisabled();
    await expect(input).toBeDisabled();
    tested.resolve();
    await save.click();
    await expect(page.locator('.mar-message--error')).toBeVisible();
    await expect(input).toHaveValue('Revised name');
    await save.click();
    await expect.poll(() => submitted.length).toBe(3);
    await expect(inspect).toBeDisabled();
    await expect(
      dialog.locator(
        'input:enabled,textarea:enabled,[role="combobox"]:not([disabled]):not([aria-disabled="true"])'
      )
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    saved.resolve();
    await expect(dialog).toHaveCount(0);
    expect(submitted[0]).toMatchObject({
      draftRevision: 3,
      name: 'Revised name',
      quotas: { ...draft.quotas, maxMemoryBytes: 1536 * 1024 * 1024 },
      nodeId: summary.nodeId,
      workspaceId: 'workspace'
    });
    expect(submitted).toEqual(Array(3).fill(submitted[0]));
  } finally {
    tested.resolve();
    saved.resolve();
  }
});

test('Canceling publication returns keyboard focus to the preflight trigger', async ({ page }) => {
  const publish = page.getByRole('row').getByRole('button', { name: 'Publish', exact: true });
  await publish.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Publish template', exact: true });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(publish).toBeFocused();
});

test('Deleting a template refreshes the directory and removes its grant action', async ({
  page
}) => {
  const row = page.getByRole('row').filter({ hasText: template.name });
  await expect(row.getByRole('button', { name: 'Grant' })).toBeVisible();
  await page.route(`**${path}/review`, (route) =>
    route.request().method() === 'DELETE' ? route.fulfill({ status: 204 }) : route.fallback()
  );
  const remaining = { ...template, id: 'remaining', name: 'Other template' };
  await page.route(`**${path}?*`, (route) =>
    route.fulfill({
      json: { templates: [remaining], page: 1, pageSize: 20, total: 1, hasMore: false }
    })
  );
  await row.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(row).toHaveCount(0);
  await expect(
    page.getByRole('row').filter({ hasText: remaining.name }).getByRole('button', { name: 'Grant' })
  ).toBeVisible();
});

test('Template deletion defaults to Cancel and a pending delete prevents competing row actions', async ({
  page
}) => {
  const gate = Promise.withResolvers<void>();
  let writes = 0;
  await page.route(`**${path}/review`, async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    writes++;
    await gate.promise;
    return route.fulfill({ status: 503 });
  });
  const remove = page.getByRole('row').getByRole('button', { name: 'Delete' });
  try {
    await remove.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    expect(writes).toBe(0);
    await expect(remove).toBeFocused();
    await remove.click();
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect.poll(() => writes).toBe(1);
    await expect(dialog).toHaveAttribute('aria-busy', 'true');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.mouse.click(2, 2);
    await expect(dialog).toBeVisible();
    await expect(remove).toBeDisabled();
    for (const name of ['Edit', 'Publish', 'Disable', 'Archive', 'Grant']) {
      await expect(page.getByRole('button', { name, exact: true })).toBeDisabled();
    }
    gate.resolve();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Delete' })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(remove).toBeEnabled();
    expect(writes).toBe(1);
  } finally {
    gate.resolve();
  }
});

const grant = {
  id: 'existing',
  resourceType: 'TEMPLATE',
  templateId: 'review',
  targetType: 'ORGANIZATION',
  targetOrganizationId: 8,
  grantScopeOrganizationId: 7,
  createdByUserId: 1,
  createdAt: 1
};

test('A grant write can be retried on failure but not after a failed refresh', async ({ page }) => {
  const calls: string[] = [];
  await page.route('**/api/resource-grants**', (route) => {
    const method = route.request().method();
    calls.push(method);
    if (method === 'POST')
      return calls.length === 2
        ? route.fulfill({ status: 409 })
        : route.fulfill({ json: { id: grant.id } });
    if (calls.length === 4) return route.fulfill({ status: 503 });
    return route.fulfill({
      json: { grants: calls.length === 1 ? [] : [{ ...grant, targetOrganizationId: 7 }] }
    });
  });
  const open = page.getByRole('row').getByRole('button', { name: 'Grant', exact: true });
  await open.click();
  const dialog = page.getByRole('dialog', { name: /Access for/ });
  const add = dialog.getByRole('button', { name: 'Grant', exact: true });
  await add.click();
  await expect(page.locator('.mar-message--error')).toContainText('409');
  await expect(add).toBeEnabled();
  await add.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.mar-message--error').filter({ hasText: '503' })).toBeVisible();
  await open.click();
  await expect(dialog.getByRole('button', { name: 'Revoke' })).toBeVisible();
  expect(calls).toEqual(['GET', 'POST', 'POST', 'GET', 'GET']);
});

test('Freezing the template page dismisses a pending revoke without removing access', async ({
  page
}) => {
  const writes: string[] = [];
  await page.route('**/api/resource-grants**', (route) => {
    if (route.request().method() !== 'GET') writes.push(route.request().method());
    return route.fulfill({ json: { grants: [grant] } });
  });
  await page.getByRole('button', { name: 'Grant', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /Access for/ });
  const revoke = dialog.getByRole('button', { name: 'Revoke' });
  await revoke.click();
  const confirm = page.getByRole('dialog', { name: 'Revoke template access', exact: true });
  await expect(confirm).toBeVisible();
  await page.evaluate(() => window.managementPageFixture.setWritable(false));
  await expect(confirm).toHaveCount(0);
  await expect(revoke).toHaveCount(0);
  await expect(dialog).toContainText('Reviewers');
  await page.evaluate(() => window.managementPageFixture.setWritable(true));
  await expect(revoke).toBeEnabled();
  expect(writes).toEqual([]);
});

test('Template grants serialize creation and revocation through the list refresh', async ({
  page
}) => {
  const created = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<void>();
  const writes: string[] = [];
  const grantBodies: unknown[] = [];
  await page.route('**/api/resource-grants**', async (route) => {
    const method = route.request().method();
    if (method !== 'GET') {
      writes.push(method);
      if (method === 'POST') {
        grantBodies.push(route.request().postDataJSON());
        await created.promise;
      }
      return route.fulfill({ json: { id: 'new-grant' } });
    }
    if (writes.length === 2) await refreshed.promise;
    return route.fulfill({
      json: {
        grants: [
          ...(writes.length === 2 ? [] : [grant]),
          ...(writes.length ? [{ ...grant, id: 'new-grant', targetOrganizationId: 7 }] : [])
        ]
      }
    });
  });
  try {
    await page.getByRole('button', { name: 'Grant', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /Access for/ });
    const add = dialog.getByRole('button', { name: 'Grant', exact: true });
    const revoke = dialog.getByRole('button', { name: 'Revoke' });
    await expect(revoke).toHaveCount(1);
    await add.click();
    await expect.poll(() => writes).toEqual(['POST']);
    await expect(revoke).toBeDisabled();
    await expect(dialog.locator('.mar-ui-cascader input')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    created.resolve();
    await expect(revoke).toHaveCount(2);
    await revoke.first().click();
    const confirm = page.getByRole('dialog', { name: 'Revoke template access', exact: true });
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await confirm.getByRole('button', { name: 'Revoke' }).click();
    await expect.poll(() => writes).toEqual(['POST', 'DELETE']);
    await expect(add).toBeDisabled();
    await expect(revoke.last()).toBeDisabled();
    refreshed.resolve();
    await expect(revoke).toHaveCount(1);
    await expect(add).toBeEnabled();
    expect(grantBodies).toHaveLength(1);
    expect(grantBodies).toEqual([
      {
        resourceType: 'TEMPLATE',
        templateId: 'review',
        targetType: 'ORGANIZATION',
        targetOrganizationId: 7
      }
    ]);
    const apiRequests = apiRequestsByPage.get(page) ?? [];
    expect(apiRequests).toContain(`GET ${path}`);
    expect(apiRequests.some((request) => request.endsWith(' /api/enterprise/users'))).toBe(false);
  } finally {
    created.resolve();
    refreshed.resolve();
  }
});
