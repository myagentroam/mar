import { expect, test, type Page } from '@playwright/test';
import { selectMobileMode } from './support/mobile-mode.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/mar-ui/components/check-tag/MarCheckTag.vue
// @test-covers packages/mar-ui/components/segmented/MarSegmented.vue
// @test-covers packages/web-core/src/view/composer/ComposerToolbar.vue
// @test-covers packages/web-core/src/view/skill/skill-management-filters.css
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/visual-alignment.html',
    'test/e2e/support/settings-layout.html',
    'test/e2e/support/workbench-mobile-drawer.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});

async function colors(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement('span');
    document.body.append(probe);
    const color = (name: string) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    };
    const result = {
      primary: color('--mar-text-primary'),
      secondary: color('--mar-text-secondary'),
      success: color('--mar-color-success-text'),
      link: color('--mar-control-link-text'),
      selected: color('--mar-fill-selection'),
      hover: color('--mar-fill-row-hover'),
      actionHover: color('--mar-action-hover-overlay'),
      overlayHover: color('--mar-overlay-row-hover, var(--mar-fill-row-hover)'),
      match: color('--mar-link-text')
    };
    probe.remove();
    return result;
  });
}

// @test-covers packages/web-core/src/view/skill/SkillSourceManagementPage.vue
// @test-covers packages/web-core/src/view/skill/McpSourceManagementPage.vue
for (const [view, sourcePath, catalogPath] of [
  ['sources', '/api/skill-sources', '/api/skill-favorites'],
  ['mcp-sources', '/api/mcp-sources', '/api/mcp-catalog']
] as const) {
  const skill = view === 'sources';
  const url = () =>
    `${fixture.url}visual-alignment.html?list-hierarchy=${view}&controlled-reads&locale=en-US`;
  const source = {
    id: 'source',
    name: 'Public source',
    kind: 'REPOSITORY',
    scope: 'PERSONAL',
    locator: 'https://example.test/source',
    enabled: true,
    manageable: true,
    builtIn: false
  };
  const entry = {
    id: 'sample',
    sourceId: source.id,
    name: 'Sample',
    normalizedName: 'Sample',
    source: 'source',
    skillPath: 'skills/sample',
    commitSha: 'a'.repeat(40),
    installs: null,
    displayName: 'Sample',
    serverName: 'sample',
    version: '1.0.0',
    description: '',
    runtime: { transport: 'STDIO' },
    manageable: true,
    scope: 'PERSONAL',
    tags: [],
    featured: false,
    updatedAt: 1
  };

  test(`${view} retries discovery in its own table without a duplicate notification`, async ({
    page
  }) => {
    let reads = 0;
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === sourcePath) return route.fulfill({ json: { sources: [source] } });
      if (path.startsWith(sourcePath + '/'))
        return ++reads === 1
          ? route.fulfill({ status: 503 })
          : route.fulfill({ json: { skills: [entry], servers: [entry] } });
      return route.fulfill({
        json: { entries: [], favorites: [], page: 1, pageSize: 20, total: 0, hasMore: false }
      });
    });
    await page.goto(url());
    if (!skill) await page.getByRole('button', { name: 'Search', exact: true }).click();
    const table = page.locator(skill ? '.source-skill-table' : '.source-mcp-table');
    await table.getByRole('button', { name: 'Retry', exact: true }).click({ timeout: 5000 });
    await expect(table.getByText('Sample', { exact: true }).first()).toBeVisible();
    await expect(page.locator('.mar-message--error')).toHaveCount(0);
    expect(reads).toBe(2);
  });

  test(`${view} keeps the empty source hint compact and unboxed`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 680 });
    await page.goto(`${fixture.url}visual-alignment.html?list-hierarchy=${view}&locale=en-US`);
    const hint = page.getByText(
      skill ? 'Select an enabled skill source.' : 'Select an enabled MCP source.',
      { exact: true }
    );
    await expect(hint).toBeVisible();
    await expect(hint).toHaveCSS('border-top-width', '0px');
    await expect(hint).toHaveCSS('padding-block-start', '8px');
    await expect(hint).toHaveCSS('text-align', 'center');
    expect(await hint.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  });

  test(`${view} source dialogs keep the draft after failure and lock retries`, async ({ page }) => {
    const retry = Promise.withResolvers<void>();
    let writes = 0;
    await page.route('**/api/**', async (route) => {
      if (new URL(route.request().url()).pathname !== sourcePath)
        return route.fulfill({
          json: { entries: [], favorites: [], page: 1, pageSize: 20, total: 0, hasMore: false }
        });
      if (route.request().method() === 'POST') {
        if (++writes === 1) return route.fulfill({ status: 503 });
        await retry.promise;
      }
      if (writes === 2 && route.request().method() === 'GET') return route.fulfill({ status: 502 });
      return route.fulfill({ json: { sources: [] } });
    });
    try {
      await page.goto(url());
      await page
        .getByRole('button', { name: skill ? 'Add Skill Source' : 'Add MCP Source' })
        .click();
      const dialog = page.getByRole('dialog');
      const name = dialog.getByRole('textbox').first();
      const submit = dialog.getByRole('button', { name: skill ? 'Add' : 'Confirm', exact: true });
      await submit.click();
      await expect(name).toBeFocused();
      await expect(name).toHaveAttribute('aria-invalid', 'true');
      expect(writes).toBe(0);
      await name.fill('Example');
      await dialog.getByRole('textbox').nth(1).fill(source.locator);
      await submit.click();
      await expect(page.locator('.mar-message--error')).toBeVisible();
      await page.locator('.mar-message--error .mar-message-close').click();
      await expect(name).toHaveValue('Example');
      await submit.click();
      await expect.poll(() => writes).toBe(2);
      await expect(submit).toBeDisabled();
      await expect(name).toBeDisabled();
      await expect(dialog.getByRole('combobox')).toBeDisabled();
      await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeVisible();
      retry.resolve();
      await expect(page.locator('.mar-message--success')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
      await expect(page.locator('.mar-message--error')).toHaveCount(0);
      await expect(dialog).toHaveCount(0);
      await page
        .getByRole('button', { name: skill ? 'Add Skill Source' : 'Add MCP Source' })
        .click();
      await expect(name).toHaveValue('');
      await expect(name).toBeEnabled();
      expect(writes).toBe(2);
    } finally {
      retry.resolve();
    }
  });

  test(`${view} source changes lock conflicting actions and recover after failure`, async ({
    page
  }) => {
    const pending = Promise.withResolvers<void>();
    const writes: string[] = [];
    let enabled = true;
    await page.route('**/api/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === sourcePath)
        return route.fulfill({ json: { sources: [{ ...source, enabled }] } });
      if (pathname === sourcePath + '/source') {
        writes.push(route.request().method());
        if (writes.length === 1) {
          await pending.promise;
          return route.fulfill({ status: 503 });
        }
        enabled = route.request().postDataJSON().enabled;
        return route.fulfill({ json: {} });
      }
      if (pathname === catalogPath)
        return route.fulfill({
          json: { entries: [], favorites: [], page: 1, pageSize: 20, total: 0, hasMore: false }
        });
      return route.fulfill({ json: { skills: [] } });
    });
    const dialog = page.getByRole('dialog');
    const action = (name: string) =>
      page
        .locator(skill ? '.skill-source-table' : '.mcp-source-table')
        .getByRole('button', { name, exact: true });
    const confirm = dialog.getByRole('button', { name: 'Disable', exact: true });
    try {
      await page.goto(url());
      await action('Disable').click();
      await confirm.click();
      await expect.poll(() => writes.length).toBe(1);
      // Native modality blocks the table actions even when their buttons stay enabled.
      await expect(dialog).toHaveAttribute('aria-busy', 'true');
      await expect(confirm).toBeDisabled();
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(page.locator('dialog:modal')).toBeVisible();
      expect(writes).toEqual(['PATCH']);
      pending.resolve();
      await expect(dialog.getByRole('alert')).toContainText('503');
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(dialog).toHaveCount(0);
      await expect(action('Enable')).toBeEnabled();
      await action('Delete').click();
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(dialog).toHaveCount(0);
      expect(writes).toEqual(['PATCH', 'PATCH']);
    } finally {
      pending.resolve();
    }
  });

  test(`${view} catalog version checks cannot offer an upgrade for a replaced version`, async ({
    page
  }) => {
    const pending = Promise.withResolvers<void>();
    let checks = 0;
    await page.route('**/api/**', async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === sourcePath) return route.fulfill({ json: { sources: [] } });
      if (pathname === catalogPath + '/sample/check-update') {
        checks++;
        await pending.promise;
        return route.fulfill({
          json: { updateAvailable: true, latestCommitSha: 'b'.repeat(40), latestVersion: '2.0.0' }
        });
      }
      const refreshed = searchParams.has('keyword');
      const row = refreshed
        ? { ...entry, description: 'New version', version: '2.0.0', commitSha: 'b'.repeat(40) }
        : entry;
      return route.fulfill({
        json: {
          [skill ? 'favorites' : 'entries']: [row],
          page: 1,
          pageSize: 20,
          total: 1,
          hasMore: false
        }
      });
    });
    try {
      await page.goto(url());
      await page
        .getByRole('tab', { name: skill ? 'Catalog Skills' : 'Catalog MCP Servers' })
        .click();
      const check = page.getByRole('button', { name: 'Check for updates' });
      await check.click();
      await expect.poll(() => checks).toBe(1);
      await page.locator('.mar-management-filter:visible').getByRole('textbox').fill('Sample');
      await expect(page.getByText('New version', { exact: true })).toBeVisible();
      pending.resolve();
      await expect(check).toBeEnabled();
      await expect(page.getByRole('button', { name: /Update to/ })).toHaveCount(0);
    } finally {
      pending.resolve();
    }
  });

  test(`${view} catalog upgrade retries a failed write and removal requires confirmation`, async ({
    page
  }) => {
    let upgrades = 0;
    let removed = false;
    const writes: string[] = [];
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname === sourcePath) return route.fulfill({ json: { sources: [] } });
      if (pathname === catalogPath) {
        const updated = {
          ...entry,
          version: '2.0.0',
          commitSha: 'b'.repeat(40),
          description: 'New catalog version'
        };
        return route.fulfill({
          json: {
            [skill ? 'favorites' : 'entries']: removed ? [] : [upgrades === 2 ? updated : entry],
            page: 1,
            pageSize: 20,
            total: removed ? 0 : 1,
            hasMore: false
          }
        });
      }
      writes.push(`${request.method()} ${pathname}`);
      if (pathname.endsWith('/check-update'))
        return route.fulfill({
          json: { updateAvailable: true, latestCommitSha: 'b'.repeat(40), latestVersion: '2.0.0' }
        });
      if (pathname.endsWith('/upgrade')) {
        if (++upgrades === 1) return route.fulfill({ status: 503 });
      } else if (request.method() === 'DELETE') removed = true;
      return route.fulfill({ json: {} });
    });
    await page.goto(url());
    await page.getByRole('tab', { name: skill ? 'Catalog Skills' : 'Catalog MCP Servers' }).click();
    const table = page.locator(skill ? '.catalog-skill-table' : '.catalog-mcp-table');
    const check = table.getByRole('button', { name: 'Check for updates' });
    await check.click();
    const upgrade = table.getByRole('button', {
      name: skill ? 'Update to bbbbbbbb' : 'Update to 2.0.0'
    });
    await upgrade.click();
    await expect(page.locator('.mar-message--error')).toBeVisible();
    await upgrade.click();
    await expect(table).toContainText('New catalog version');
    await expect(check).toBeEnabled();
    const remove = table.getByRole('button', { name: 'Remove' });
    const dialog = page.getByRole('dialog');
    await remove.click();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(writes).toHaveLength(3);
    await remove.click();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(table).not.toContainText('New catalog version');
    await expect(table).toHaveAttribute('aria-busy', 'false');
    const id = `${catalogPath}/sample`;
    expect(writes).toEqual([
      `POST ${id}/check-update`,
      `POST ${id}/upgrade`,
      `POST ${id}/upgrade`,
      `DELETE ${id}`
    ]);
  });

  test(`${view} catalog dialogs lock tags and featured during import and edit`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 375, height: 510 });
    const imported = Promise.withResolvers<void>();
    const updated = Promise.withResolvers<void>();
    const writes: string[] = [];
    let saved: { featured: boolean; tags: string[] } | undefined;
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === sourcePath) return route.fulfill({ json: { sources: [source] } });
      if (path.startsWith(`${sourcePath}/`))
        return route.fulfill({ json: { skills: [entry], servers: [entry] } });
      if (route.request().method() !== 'GET') {
        writes.push(`${route.request().method()} ${path}`);
        if (writes.length === 1 || writes.length === 3) return route.fulfill({ status: 503 });
        await (saved ? updated.promise : imported.promise);
        const { featured, tags } = route.request().postDataJSON();
        saved = { featured, tags };
        return route.fulfill({ json: {} });
      }
      return route.fulfill({
        json: {
          [skill ? 'favorites' : 'entries']: saved ? [{ ...entry, ...saved }] : [],
          page: 1,
          pageSize: 20,
          total: saved ? 1 : 0,
          hasMore: false
        }
      });
    });
    try {
      await page.goto(url());
      if (!skill) await page.getByRole('button', { name: 'Search', exact: true }).click();
      await page.getByRole('button', { name: 'Add to catalog', exact: true }).click();
      const dialog = page.getByRole('dialog');
      for (const [step, gate] of [imported, updated].entries()) {
        if (step === 1) {
          await page
            .getByRole('tab', { name: skill ? 'Catalog Skills' : 'Catalog MCP Servers' })
            .click();
          await page.getByRole('button', { name: 'Edit', exact: true }).click();
        }
        const featured = dialog.getByRole('switch');
        const tags = dialog.getByRole('combobox').last();
        const submit = dialog.locator('footer').getByRole('button').last();
        if (step === 0) {
          await tags.fill('a'.repeat(33));
          await tags.press('Enter');
          await submit.click();
          await expect(tags).toHaveAttribute('aria-invalid', 'true');
          await expect(tags).toBeFocused();
          expect(writes).toHaveLength(0);
          await tags.press('Backspace');
          await tags.fill('tools');
          await tags.press('Enter');
          await tags.press('Tab');
        } else {
          await expect(featured).toBeChecked();
          await expect(dialog.getByText('tools', { exact: true })).toBeVisible();
        }
        await featured.click();
        await submit.click();
        await expect(page.locator('.mar-message--error')).toBeVisible();
        await page.locator('.mar-message--error .mar-message-close').click();
        await expect(featured).toBeChecked({ checked: step === 0 });
        await expect(tags).toBeEnabled();
        await submit.click();
        await expect.poll(() => writes.length).toBe(2 * (step + 1));
        await expect(submit).toBeDisabled();
        await expect(featured).toBeDisabled();
        await expect(tags).toBeDisabled();
        gate.resolve();
        await expect(dialog).toHaveCount(0);
        expect(saved).toEqual({ featured: step === 0, tags: ['tools'] });
      }
      expect(writes).toEqual([
        `POST ${catalogPath}`,
        `POST ${catalogPath}`,
        `PATCH ${catalogPath}/sample`,
        `PATCH ${catalogPath}/sample`
      ]);
      const edit = page.getByRole('button', { name: 'Edit', exact: true });
      await edit.click();
      await dialog.getByRole('switch').click();
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await edit.click();
      await expect(dialog.getByRole('switch')).not.toBeChecked();
    } finally {
      imported.resolve();
      updated.resolve();
    }
  });
}

test('Creating the first skill repository discovers candidates without the previous query', async ({
  page
}) => {
  let created = false;
  const reads: string[] = [];
  await page.route('**/api/**', async (route) => {
    const { pathname, search } = new URL(route.request().url());
    if (pathname === '/api/skill-sources') {
      if (route.request().method() === 'POST') created = true;
      return route.fulfill({
        json: {
          sources: created
            ? [
                {
                  id: 'first',
                  name: 'First',
                  scope: 'PERSONAL',
                  enabled: true,
                  manageable: true,
                  kind: 'REPOSITORY',
                  locator: 'https://example.test/repo'
                }
              ]
            : []
        }
      });
    }
    if (pathname === '/api/skill-sources/first/skills') {
      reads.push(search);
      return route.fulfill({
        json: {
          skills: [
            {
              id: 'tool',
              name: 'First tool',
              description: 'Example',
              skillPath: null,
              installs: null,
              source: 'first'
            }
          ]
        }
      });
    }
    return route.fulfill({
      json: { favorites: [], page: 1, pageSize: 20, total: 0, hasMore: false }
    });
  });
  await page.goto(
    `${fixture.url}visual-alignment.html?list-hierarchy=sources&controlled-reads&locale=en-US`
  );
  const query = page.locator('.mar-management-filter:visible').getByRole('textbox');
  await query.fill('previous');
  await page.getByRole('button', { name: 'Add Skill Source' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').first().fill('First');
  await dialog.getByRole('textbox').nth(1).fill('https://example.test/repo');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByText('First tool', { exact: true })).toBeVisible();
  await expect(query).toHaveValue('');
  expect(reads).toEqual(['']);
});

test('MCP source search discards old results when switching sources', async ({ page }) => {
  const old = Promise.withResolvers<void>();
  const oldStarted = Promise.withResolvers<void>();
  const newest = Promise.withResolvers<void>();
  const source = (id: string, name: string) => ({
    id,
    name,
    enabled: true,
    builtIn: false,
    scope: 'PERSONAL',
    locator: 'https://example.com/registry',
    manageable: true
  });
  const candidate = (id: string, displayName: string) => ({
    id,
    displayName,
    serverName: id,
    version: '1.0.0',
    description: '',
    runtime: { transport: 'STDIO' },
    tlsVerified: true
  });
  let firstSearches = 0;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/mcp-sources')
      return route.fulfill({
        json: { sources: [source('old', 'Old source'), source('new', 'New source')] }
      });
    if (path === '/api/mcp-sources/old/servers') {
      if (++firstSearches === 1)
        return route.fulfill({
          json: { servers: [candidate('current', 'Current old candidate')] }
        });
      oldStarted.resolve();
      await old.promise;
      return route.fulfill({ json: { servers: [candidate('stale', 'Stale candidate')] } });
    }
    if (path === '/api/mcp-sources/new/servers') {
      await newest.promise;
      return route.fulfill({ json: { servers: [candidate('fresh', 'Fresh candidate')] } });
    }
    if (path === '/api/mcp-catalog')
      return route.fulfill({
        json: { entries: [], page: 1, pageSize: 20, total: 0, hasMore: false }
      });
    return route.fulfill({ status: 404 });
  });
  try {
    await page.goto(
      `${fixture.url}visual-alignment.html?list-hierarchy=mcp-sources&controlled-reads&locale=en-US`
    );
    const search = page.getByRole('button', { name: 'Search', exact: true });
    const table = page.locator('.source-mcp-table');
    const picker = page.locator('.mar-management-filter:visible').getByRole('combobox');
    await search.click();
    await expect(table.getByText('Current old candidate')).toBeVisible();
    await picker.click();
    await page.getByRole('option', { name: 'New source' }).click();
    await expect(page.getByText('Current old candidate')).toHaveCount(0);
    await picker.click();
    await page.getByRole('option', { name: 'Old source' }).click();
    await search.click();
    await oldStarted.promise;
    await expect(table.getByRole('progressbar')).toBeVisible();
    await picker.click();
    await page.getByRole('option', { name: 'New source' }).click();
    await search.click();
    await expect(table.getByRole('progressbar')).toBeVisible();
    await expect(page.locator('.mar-ui-loading')).toHaveCount(0);
    const oldResponse = page.waitForResponse('**/api/mcp-sources/old/servers?*');
    old.resolve();
    await oldResponse;
    await expect(table.getByRole('progressbar')).toBeVisible();
    newest.resolve();
    await expect(table.getByText('Fresh candidate')).toBeVisible();
    await expect(table.getByText('Stale candidate')).toHaveCount(0);
    await expect(table.getByRole('progressbar')).toHaveCount(0);
  } finally {
    old.resolve();
    newest.resolve();
  }
});

test('MCP removal keeps its confirmed target and blocks duplicate writes without a mask', async ({
  page
}) => {
  const removed = Promise.withResolvers<void>();
  const removeStarted = Promise.withResolvers<void>();
  let removals = 0;
  const installation = {
    catalogEntryId: 'local-mcp',
    serverName: 'local-mcp',
    displayName: 'Local MCP',
    version: '1.0.0',
    origin: 'NODE',
    enabled: true,
    status: 'CURRENT',
    installedAt: 1
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/resources')
      return route.fulfill({ json: { nodes: [{ id: 'node' }], workspaces: [] } });
    if (path === '/api/nodes/node/mcps')
      return route.fulfill({ json: { targetKind: 'NODE', installations: [installation] } });
    if (path === '/api/nodes/node/mcps/local-mcp' && request.method() === 'DELETE') {
      removals++;
      removeStarted.resolve();
      await removed.promise;
      return route.fulfill({ json: { targetKind: 'NODE', installations: [] } });
    }
    if (path === '/api/mcp-catalog')
      return route.fulfill({
        json: { entries: [], page: 1, pageSize: 20, total: 0, hasMore: false }
      });
    return route.fulfill({ status: 404 });
  });
  try {
    await page.goto(
      `${fixture.url}visual-alignment.html?list-hierarchy=mcp&controlled-reads&inspect-target&locale=en-US`
    );
    await page.getByRole('tab', { name: 'Installed MCP Servers' }).click();
    const table = page.locator('.mcp-config-table');
    const remove = table.getByRole('button', { name: 'Delete', exact: true });
    await remove.click();
    const confirmation = page.locator('.mar-message-box');
    await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(confirmation.getByRole('button', { name: 'Remove' })).toHaveClass(
      /mar-ui-button--danger/
    );
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(removals).toBe(0);
    await remove.click();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await removeStarted.promise;
    await expect(remove).toBeDisabled();
    await expect(table.getByText('Local MCP', { exact: true })).toBeVisible();
    await expect(page.locator('.mar-ui-loading')).toHaveCount(0);
    removed.resolve();
    await expect(table.getByText('No data', { exact: true })).toBeVisible();
    expect(removals).toBe(1);
  } finally {
    removed.resolve();
  }
});

test('Workspace Git retries in the same status slot without a mask', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const retryRead = Promise.withResolvers<void>();
  let requests = 0;
  await page.route('**/api/workspaces/workspace/git-policy?*', async (route) => {
    if (++requests === 1) return route.fulfill({ status: 503 });
    if (requests === 2) {
      await retryRead.promise;
      return route.fulfill({ status: 503 });
    }
    return route.fulfill({ json: { preserveGitConfig: true, includeParentRepository: false } });
  });
  try {
    await page.goto(
      `${fixture.url}visual-alignment.html?list-hierarchy=workspace-git&controlled-reads&locale=en-US`
    );
    const panel = page.locator('.workspace-git-settings');
    const retry = panel.getByRole('button', { name: 'Retry', exact: true });
    await expect(panel.getByText('Failed to load', { exact: true })).toBeVisible();
    const status = panel.locator('.mar-region-status');
    await expect(retry).toBeVisible();
    const previous = await status.boundingBox();
    await retry.focus();
    await retry.click();
    const busyRetry = status.getByRole('button', { name: /^Loading…?$/ });
    await expect(busyRetry).toBeFocused();
    await expect(busyRetry).toHaveAttribute('aria-busy', 'true');
    await expect(busyRetry.locator('.mar-read-loading-indicator')).toBeVisible();
    await page.keyboard.press('Enter');
    expect(requests).toBe(2);
    expect((await status.boundingBox())?.y).toBe(previous?.y);
    await expect(panel.locator('.mar-ui-loading')).toHaveCount(0);
    retryRead.resolve();
    await expect(retry).toBeFocused();
    await retry.click();
    await expect(panel.getByRole('checkbox').first()).toBeChecked();
    await expect(status).toHaveCount(0);
  } finally {
    retryRead.resolve();
  }
});

for (const [view, field, selector, searchPlaceholder] of [
  ['skills', 'favorites', '.available-skill-table', 'Search skill names or descriptions'],
  ['mcp', 'entries', '.mcp-config-table', 'Search MCP servers']
] as const) {
  test(`${view} catalog keeps its header through loading, failure, and empty results`, async ({
    page
  }, info) => {
    const mobile = view === 'mcp';
    await page.setViewportSize({ width: mobile ? 390 : 1280, height: 844 });
    const first = Promise.withResolvers<void>();
    const filtered = Promise.withResolvers<void>();
    let reads = 0;
    await page.route('**/api/**', async (route) => {
      if (new URL(route.request().url()).pathname === '/api/resources')
        return route.fulfill({ json: { nodes: [], workspaces: [] } });
      if (++reads === 1) {
        await first.promise;
        return route.fulfill({ status: 503 });
      }
      await filtered.promise;
      return route.fulfill({
        json: { [field]: [], page: 1, pageSize: 20, total: 0, hasMore: false }
      });
    });
    const snapshot = (name: string) =>
      page.screenshot({ path: info.outputPath(`${view}-${name}.png`), animations: 'disabled' });
    try {
      await page.goto(
        `${fixture.url}visual-alignment.html?list-hierarchy=${view}&controlled-reads&locale=en-US&theme=${mobile ? 'daylight' : 'dark'}`
      );
      const table = page.locator(selector);
      const ring = table.getByRole('progressbar');
      const empty = table.getByText('No data', { exact: true });
      const message = page.locator('.mar-message--error');
      const statusRow = table.locator('tbody tr');
      await expect(table.getByRole('columnheader', { name: 'Name', exact: true })).toBeVisible();
      await expect(ring).toBeVisible();
      const loadingHeight = (await statusRow.boundingBox())!.height;
      await expect(empty).toHaveCount(0);
      await expect(page.locator('.mar-ui-loading')).toHaveCount(0);
      await snapshot('loading');
      first.resolve();
      await expect(table.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
      await expect(empty).toHaveCount(0);
      await expect(message).toHaveCount(0);
      await expect(ring).toHaveCount(0);
      await snapshot('failed');
      await page.getByPlaceholder(searchPlaceholder).fill('no match');
      await expect(ring).toBeVisible();
      await expect(empty).toHaveCount(0);
      filtered.resolve();
      await expect(empty).toBeVisible();
      await expect(empty).toHaveCSS('font-size', mobile ? '11px' : '12px');
      expect((await statusRow.boundingBox())!.height).toBeCloseTo(loadingHeight, 1);
      await expect(message).toHaveCount(0);
      await expect(ring).toHaveCount(0);
      await snapshot('empty');
    } finally {
      first.resolve();
      filtered.resolve();
    }
  });
}

test('Skill and MCP configuration search fields are compact and fit narrow panels', async ({
  page
}, testInfo) => {
  for (const width of [1920, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}visual-alignment.html?list-hierarchy=skills&scope-columns&theme=dark`
    );
    for (const [tab, placeholder] of [
      ['Skill', 'Search skill names or descriptions'],
      ['MCP', 'Search MCP servers']
    ] as const) {
      await page.getByRole('tab', { name: tab, exact: true }).click();
      const input = page.getByPlaceholder(placeholder);
      await expect(input).toBeVisible();
      const filters = page.locator('.mar-management-filter').filter({ has: input });
      const field = filters.locator('.mar-ui-input');
      const bounds = (await filters.boundingBox())!;
      const search = (await field.boundingBox())!;
      const target = page.locator('.target-panel:visible, .mcp-target-panel:visible');
      const segmented = target.getByRole('radiogroup');
      const select = target.getByRole('combobox').first();
      const selectBounds = (await select.boundingBox())!;
      expect((await segmented.boundingBox())!.height).toBeCloseTo(selectBounds.height, 0);
      const size = await select.evaluate((element) => getComputedStyle(element).fontSize);
      await expect(segmented).toHaveCSS('font-size', size);
      await expect(input).toHaveCSS('font-size', size);
      expect(
        await input.evaluate((element) => getComputedStyle(element, '::placeholder').fontSize)
      ).toBe(size);
      await expect(input).toHaveCSS('font-weight', '400');
      const selectedRadio = segmented.getByRole('radio', { checked: true });
      await expect(selectedRadio).toHaveCount(1);

      const all = filters.getByRole('button', { name: 'All', exact: true });
      const engineering = filters.getByRole('button', { name: 'Engineering', exact: true });
      await expect(all).toHaveAttribute('aria-pressed', 'true');
      await expect(engineering).toHaveAttribute('aria-pressed', 'false');
      expect((await all.boundingBox())!.height).toBeCloseTo(selectBounds.height, 0);
      await expect(all).toHaveCSS('font-size', size);
      const table = page.locator('table:visible');
      const row = table.locator('tbody tr').first();
      await expect(row).toBeVisible();
      await expect(row.getByRole('cell').first()).toHaveCSS('padding-block-start', '3px');
      await expect(row.getByRole('cell').first()).toHaveCSS('padding-block-end', '3px');
      await expect(table.getByRole('columnheader').first()).toHaveCSS(
        'font-size',
        width >= 768 ? '12px' : '11px'
      );
      await expect(table).toHaveCSS('font-size', '13px');
      await engineering.press('Enter');
      await expect(engineering).toHaveAttribute('aria-pressed', 'true');
      await expect(all).toHaveAttribute('aria-pressed', 'false');
      await all.click();
      await expect(all).toHaveAttribute('aria-pressed', 'true');
      expect(search.x).toBeCloseTo(bounds.x, 0);
      expect(search.width).toBeCloseTo(width === 1920 ? 260 : bounds.width, 0);
      expect(search.x + search.width).toBeLessThanOrEqual(width);
      await filters.screenshot({ path: testInfo.outputPath(`${tab}-filters-${width}.png`) });
      await page.screenshot({ path: testInfo.outputPath(`${tab}-configuration-${width}.png`) });
    }
  }
});

for (const [view, tab, tableSelector, entry] of [
  ['skills', 'Installed Skills', '.installed-skill-table', 'Local skill'],
  ['mcp', 'Installed MCP Servers', '.mcp-config-table', 'Local MCP']
] as const) {
  test(`${tab} keeps the target snapshot if catalog metadata fails`, async ({ page }) => {
    const inspection = Promise.withResolvers<void>();
    let targetReads = 0;
    await page.route('**/api/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/resources')
        return route.fulfill({ json: { nodes: [{ id: 'node' }], workspaces: [] } });
      if (url.pathname.startsWith('/api/nodes/node/')) {
        targetReads++;
        await inspection.promise;
        return route.fulfill({
          json: {
            targetKind: 'NODE',
            compatibilityMode: 'SYMLINK',
            skills: [{ name: 'Local skill', description: '', localStatus: 'VALID' }],
            installations: [
              {
                catalogEntryId: 'local-mcp',
                serverName: 'local-mcp',
                displayName: 'Local MCP',
                version: '1.0.0',
                origin: 'NODE',
                enabled: true,
                status: 'CURRENT',
                installedAt: 1
              }
            ]
          }
        });
      }
      if (url.searchParams.has('ids')) return route.fulfill({ status: 503 });
      return route.fulfill({
        json: { entries: [], favorites: [], page: 1, pageSize: 20, total: 0, hasMore: false }
      });
    });
    try {
      await page.goto(
        `${fixture.url}visual-alignment.html?list-hierarchy=${view}&controlled-reads&inspect-target&locale=en-US`
      );
      await page.getByRole('tab', { name: tab }).click();
      const table = page.locator(tableSelector);
      await expect(table.getByRole('columnheader', { name: 'Name', exact: true })).toBeVisible();
      await expect(table.getByRole('progressbar')).toBeVisible();
      await expect(page.locator('.mar-ui-loading')).toHaveCount(0);
      inspection.resolve();
      await expect(table.getByText(entry, { exact: true })).toBeVisible();
      await expect(table.getByRole('progressbar')).toHaveCount(0);
      await expect(page.locator('.mar-message--error')).toHaveCount(1);
      expect(targetReads).toBe(1);
    } finally {
      inspection.resolve();
    }
  });
}

test('Quick Open prefers contiguous file hits before falling back to fuzzy fragments', async ({
  page
}) => {
  const entries = ['docs/references/dnsd_logo.png', 'src/dns/resolver.ts', 'd-n-s.ts'].map(
    (path) => ({ kind: 'FILE', path, name: path.split('/').pop() })
  );
  await page.route('**/api/workspaces/workspace/files/search?*', (route) =>
    route.fulfill({ json: { files: { entries, nextCursor: null, truncated: false } } })
  );
  await page.goto(fixture.url + 'visual-alignment.html?list-hierarchy=quick&controlled-reads');
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('textbox', { name: 'Quick Open', exact: true }).fill('DNS');
  const rows = page.locator('.quick-open-results li');
  await expect(rows.locator('.entry-path .quick-open-match')).toHaveText([
    'dns',
    'dns',
    'd',
    'n',
    's'
  ]);
  const match = rows.first().locator('.entry-name .quick-open-match');
  await expect(match).toHaveCSS('text-decoration-line', 'none');
  await expect(match).toHaveCSS('font-weight', '600');
  await expect(rows.first().locator('.entry-path .quick-open-match')).toHaveCSS(
    'color',
    (await colors(page)).primary
  );
});

for (const theme of ['daylight', 'dark']) {
  test(`Skill and MCP source management search fields stay compact in ${theme}`, async ({
    page
  }, testInfo) => {
    const locale = theme === 'dark' ? 'zh-CN' : 'en-US';
    for (const width of [1620, 1280, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      for (const view of ['sources', 'mcp-sources']) {
        await page.goto(
          `${fixture.url}visual-alignment.html?list-hierarchy=${view}&scope-columns&theme=${theme}&locale=${locale}`
        );
        if (width === 1280) {
          await page.addStyleTag({
            content: '.list-hierarchy-fixture { max-inline-size: 460px; }'
          });
        }
        const toolbar = page.locator('.mar-management-filter:visible');
        const group = toolbar.locator('.mar-ui-input');
        const source = toolbar.locator('.mar-ui-select');
        const button = group.getByRole('button', { name: /^(Search|搜索)$/u });
        await expect(button).toBeEnabled();
        const filterSize = await source
          .getByRole('combobox')
          .evaluate((control) => getComputedStyle(control).fontSize);
        await expect(group.getByRole('textbox')).toHaveCSS('font-size', filterSize);
        const frame = (await toolbar.boundingBox())!;
        const search = (await group.boundingBox())!;
        const select = (await source.boundingBox())!;
        expect(search.x + search.width).toBeLessThanOrEqual(width);
        if (width === 1620) {
          expect(search.width).toBeCloseTo(260, 0);
          expect(select.width).toBeCloseTo(220, 0);
          expect(search.x - (select.x + select.width)).toBeCloseTo(12, 0);
          expect(search.y + search.height / 2).toBeCloseTo(select.y + select.height / 2, 0);
        } else {
          expect(search.width).toBeCloseTo(frame.width, 0);
          expect(select.width).toBeCloseTo(frame.width, 0);
          expect(search.x).toBeCloseTo(select.x, 0);
          expect(search.y).toBeGreaterThan(select.y + select.height);
        }
        await toolbar.screenshot({ path: testInfo.outputPath(`${view}-search-${width}.png`) });

        await page.getByRole('tab').last().click();
        const filters = page.locator('.mar-management-filter:visible');
        const catalogSearch = filters.locator('.mar-ui-input');
        await expect(catalogSearch.getByRole('textbox')).toBeVisible();
        await expect(catalogSearch.getByRole('textbox')).toHaveCSS('font-size', filterSize);
        if (view === 'mcp-sources') {
          await expect(filters.getByRole('combobox')).toHaveCSS('font-size', filterSize);
        }
        const filtersBounds = (await filters.boundingBox())!;
        const field = (await catalogSearch.boundingBox())!;
        expect(field.width).toBeCloseTo(width === 1620 ? 260 : filtersBounds.width, 0);
        expect(field.x).toBeCloseTo(filtersBounds.x, 0);
        expect(field.x + field.width, `${view} catalog at ${width}px`).toBeLessThanOrEqual(width);
      }
    }
  });

  test(`Source management only lays out the selected tab in ${theme}`, async ({ page }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const view of ['sources', 'mcp-sources']) {
        await page.goto(
          `${fixture.url}visual-alignment.html?list-hierarchy=${view}&scope-columns&theme=${theme}`
        );
        const tabs = page.getByRole('tab');
        await expect(tabs).toHaveCount(2);
        const sourceTab = tabs.nth(0);
        const catalogTab = tabs.nth(1);
        const panels = page.locator('.mar-ui-tab-pane');
        await expect(sourceTab).toHaveAttribute('aria-selected', 'true');
        await expect(panels.nth(0)).toBeVisible();
        await expect(panels.nth(1)).toHaveCSS('display', 'none');
        await catalogTab.click();
        await expect(panels.nth(0)).toHaveCSS('display', 'none');
        await expect(panels.nth(1)).toBeVisible();
        if (view === 'mcp-sources') {
          const filters = panels.nth(1).locator('.mar-management-filter');
          const search = await filters.locator('.mar-ui-input').boundingBox();
          const category = await filters.locator('.mar-ui-select').boundingBox();
          expect(search).not.toBeNull();
          expect(category).not.toBeNull();
          if (width === 1280) {
            expect(category!.width).toBeCloseTo(160, 0);
            expect(Math.abs(category!.y - search!.y)).toBeLessThan(2);
            expect(category!.x).toBeGreaterThan(search!.x + search!.width);
          } else {
            expect(category!.width).toBeCloseTo(search!.width, 0);
            expect(category!.y).toBeGreaterThan(search!.y + search!.height);
            expect(Math.abs(category!.x - search!.x)).toBeLessThan(2);
          }
        }
        await sourceTab.click();
        await expect(panels.nth(0)).toBeVisible();
        await expect(panels.nth(1)).toHaveCSS('display', 'none');
      }
    }
  });

  test(`Skills source search has one control frame in ${theme}`, async ({ page }, testInfo) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}visual-alignment.html?list-hierarchy=sources&scope-columns&theme=${theme}`
      );
      const bar = page.locator('.mar-management-filter:visible');
      const group = bar.locator('.mar-ui-input');
      const search = group.getByRole('button', { name: 'Search', exact: true });
      await expect(search).toBeEnabled();
      const idleFrame = await group.evaluate((el) => getComputedStyle(el).boxShadow);
      const idleBackground = await search.evaluate((el) => getComputedStyle(el).backgroundColor);
      await search.hover();
      await expect(search).not.toHaveCSS('background-color', idleBackground);
      await expect(search).toHaveCSS('border-top-width', '0px');
      await expect(group).toHaveCSS('box-shadow', idleFrame);
      const unusedHeight = await bar.evaluate((el) => {
        const frame = el.getBoundingClientRect();
        const input = el.querySelector('.mar-ui-input')!.getBoundingClientRect();
        return frame.bottom - input.bottom;
      });
      expect(unusedHeight).toBeLessThanOrEqual(4);
      await bar.screenshot({
        path: testInfo.outputPath(`source-search-hover-${width}.png`)
      });
    }
  });

  test(`Source and catalog scope labels stay readable on one line in ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const view of ['sources', 'mcp-sources']) {
        await page.goto(
          `${fixture.url}visual-alignment.html?list-hierarchy=${view}&scope-columns&theme=${theme}`
        );
        for (const scope of ['Personal', 'Organization', 'Catalog']) {
          const catalog = scope === 'Catalog';
          if (scope === 'Organization')
            await page.getByRole('radio', { name: /Organization/ }).check();
          if (catalog) await page.getByRole('tab').last().click();
          const table = catalog
            ? '.catalog-skill-table, .catalog-mcp-table'
            : '.skill-source-table, .mcp-source-table';
          const labels = page
            .locator(table)
            .locator('.mar-ui-table__value')
            .filter({ hasText: /^(Enterprise|Organization|Personal)$/u });
          await expect(labels).toHaveText(
            catalog ? ['Enterprise', 'Organization', 'Personal'] : ['Enterprise', scope]
          );
          for (const label of await labels.all()) {
            await label.scrollIntoViewIfNeeded();
            await expect(label).toBeInViewport();
            const metrics = await label.evaluate((element) => {
              const textNodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              const range = document.createRange();
              const lines = new Set<number>();
              for (let text = textNodes.nextNode(); text; text = textNodes.nextNode()) {
                if (!text.textContent?.trim()) continue;
                range.selectNodeContents(text);
                for (const rect of range.getClientRects()) {
                  if (rect.width > 0) lines.add(rect.top);
                }
              }
              const bounds = element.getBoundingClientRect();
              return {
                textLines: lines.size,
                fits: element.scrollWidth <= element.clientWidth,
                left: bounds.left,
                right: bounds.right,
                viewportWidth: innerWidth
              };
            });
            expect(metrics.textLines).toBe(1);
            expect(metrics.fits).toBe(true);
            expect(metrics.left).toBeGreaterThanOrEqual(0);
            expect(metrics.right).toBeLessThanOrEqual(metrics.viewportWidth);
          }
          await page.screenshot({
            path: testInfo.outputPath(`${view}-${scope}-${width}.png`)
          });
        }
      }
    }
  });

  test(`Notification titles match recent session typography in ${theme}`, async ({ page }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}visual-alignment.html?list-hierarchy=recent&theme=${theme}`);
      const recent = page.locator('.recent-session-title').first();
      await expect(recent).toBeVisible();
      await expect(recent).toHaveCSS('font-size', '13px');
      const typography = await recent.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          fontSize: style.fontSize,
          fontWeight: style.fontWeight,
          lineHeight: style.lineHeight
        };
      });
      await page.goto(
        `${fixture.url}visual-alignment.html?long-notification=1&theme=${theme}${width < 768 ? '&mobile=1' : ''}`
      );
      await page.locator('.activity-center-trigger').click();
      await page.getByRole('tab', { name: /^Notifications/ }).click();
      const title = page.locator('.workbench-notification-title strong').first();
      await expect(title).toBeVisible();
      await expect(title).toHaveCSS('font-size', typography.fontSize);
      await expect(title).toHaveCSS('font-weight', typography.fontWeight);
      await expect(title).toHaveCSS('line-height', typography.lineHeight);
      const row = page.locator('.workbench-notification-list li').first();
      expect(
        await row.locator('time').evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
      ).toBeLessThan(parseFloat(typography.fontSize));
    }
  });

  test(`Appearance selects exactly one theme using the keyboard in ${theme}`, async ({ page }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(
        `${fixture.url}settings-layout.html?section=appearance&locale=en-US&theme=${theme}`
      );
      const selector = page.locator('.appearance-options').getByRole('combobox').first();
      const active = page.getByRole('option', { selected: true });
      const next = theme === 'dark' ? 'daylight' : 'dark';
      await selector.focus();
      await selector.press('Enter');
      await expect(active).toHaveCount(1);
      await expect(selector).toHaveText(await active.innerText());
      const other = page.getByRole('option', { selected: false });
      await expect(other).toHaveCount(1);
      const label = await other.innerText();
      await page.keyboard.press(theme === 'dark' ? 'ArrowUp' : 'ArrowDown');
      await page.keyboard.press('Enter');
      await expect(selector).toHaveText(label);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.theme ?? 'daylight'))
        .toBe(next);
      await selector.press('Enter');
      await expect(active).toHaveText([label]);
      await expect(active).toBeInViewport();
      await page.keyboard.press('Escape');
      await expect(selector).toBeFocused();
    }
  });

  test(`Quick Open and recent sessions keep regular names and distinct semantics in ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}visual-alignment.html?list-hierarchy=quick&theme=${theme}`);
      const palette = await colors(page);
      const input = page.getByRole('textbox', { name: 'Quick Open', exact: true });
      const rows = page.locator('.quick-open-results li');
      const filters = page.getByRole('group', { name: 'Result types', exact: true });
      const all = filters.getByRole('button', { name: 'All', exact: true });
      const files = filters.getByRole('button', { name: 'File', exact: true });
      await expect(all).toHaveAttribute('aria-pressed', 'true');
      await expect(all).toHaveCSS('background-color', palette.selected);
      await expect(rows).toHaveCount(2);
      await expect(rows.locator('[data-mar-icon="recent-sessions"]')).toHaveCount(2);
      await expect(rows.first().locator('button')).toHaveCSS('background-color', palette.selected);
      await files.click();
      await expect(files).toHaveAttribute('aria-pressed', 'true');
      await expect(files).toHaveCSS('background-color', palette.selected);
      await expect(all).toHaveAttribute('aria-pressed', 'false');
      await expect(rows).toHaveCount(0);
      await expect(input).not.toHaveAttribute('aria-controls');
      await expect(input).not.toHaveAttribute('aria-activedescendant');
      await all.click();
      // The dialog recenters as results change; keep the pointer off the rows during keyboard checks.
      await page.mouse.move(0, 0);
      await expect(rows).toHaveCount(2);
      await expect(rows.first().locator('.entry-name')).toHaveCSS('font-weight', '400');
      await expect(rows.first().locator('.entry-name')).toHaveCSS('color', palette.primary);
      await expect(rows.last().locator('.entry-name')).toHaveCSS('color', palette.primary);
      await expect(rows.last().locator('.entry-kind')).toHaveCSS('color', palette.secondary);
      await expect(rows.last().locator('button')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(page.locator('.quick-open-input [data-mar-icon="search"]')).toBeVisible();
      await expect(page.locator('.quick-open-input')).toHaveCSS(
        'height',
        width === 390 ? '32px' : '30px'
      );
      const font = '13px';
      await expect(input).toHaveCSS('font-size', font);
      expect(await input.evaluate((el) => getComputedStyle(el, '::placeholder').fontSize)).toBe(
        font
      );
      await page.locator('.quick-open-input').screenshot({
        path: testInfo.outputPath(`quick-open-search-${width}.png`)
      });
      await input.fill('Review');
      await expect(rows).toHaveCount(2);
      await expect(rows.first().locator('.quick-open-match').first()).toHaveCSS(
        'color',
        palette.match
      );
      const results = page.getByRole('listbox', { name: 'Search results' });
      await expect(results).toHaveAttribute('id', /.+/);
      await expect(input).toHaveAttribute('aria-controls', (await results.getAttribute('id'))!);
      await expect(rows.first()).toHaveAttribute('id', /.+/);
      await expect(input).toHaveAttribute(
        'aria-activedescendant',
        (await rows.first().getAttribute('id'))!
      );
      await input.press('ArrowDown');
      await expect(input).toBeFocused();
      await expect(input).toHaveAttribute(
        'aria-activedescendant',
        (await rows.last().getAttribute('id'))!
      );
      await expect(rows.last()).toHaveAttribute('aria-selected', 'true');
      await expect(rows.last().locator('button')).toHaveCSS('background-color', palette.selected);
      await expect(rows.last().locator('.entry-name')).toHaveCSS('font-weight', '400');
      await expect(rows.last().locator('.entry-name')).toHaveCSS('color', palette.primary);
      await expect(rows.first().locator('.entry-name')).toHaveCSS('color', palette.primary);
      await expect(rows.first().locator('.entry-kind')).toHaveCSS('color', palette.secondary);
      await expect(rows.first().locator('button')).toHaveCSS(
        'background-color',
        'rgba(0, 0, 0, 0)'
      );
      const firstResult = rows.first().locator('button');
      await firstResult.hover();
      await expect(firstResult).toHaveCSS('background-color', palette.overlayHover);
      await expect(rows.last()).toHaveAttribute('aria-selected', 'true');
      await expect(rows.last().locator('button')).toHaveCSS('background-color', palette.selected);
      await rows.last().locator('button').hover();
      await expect(rows.last().locator('button')).toHaveCSS('background-color', palette.selected);
      await firstResult.hover();
      await expect(input).toBeFocused();
      await input.press('Enter');
      await expect(page.getByTestId('opened')).toHaveText('Review second');

      await page.goto(`${fixture.url}visual-alignment.html?list-hierarchy=recent&theme=${theme}`);
      for (const title of await page.locator('.recent-session-title').all()) {
        await expect(title).toHaveCSS('font-weight', '400');
        await expect(title).toHaveCSS('color', (await colors(page)).primary);
      }
      const statuses = page.locator('.recent-sessions-list .mar-activity-tag');
      await expect(statuses).toHaveCount(2);
      const recentPalette = await colors(page);
      await expect(statuses.first()).toHaveText('Running');
      await expect(statuses.first()).toHaveCSS('color', recentPalette.success);
      await expect(statuses.last()).toHaveAttribute('data-type', 'info');
      await expect(statuses.last()).toHaveCSS('color', recentPalette.secondary);
      await page.locator('.recent-sessions-list button').last().click();
      await expect(page.getByTestId('opened')).toHaveText('Review second');
    }
  });

  test(`Skill and MCP categories select without bold text or brand fill in ${theme}`, async ({
    page
  }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const [view, group] of [
        ['skills', 'Skill Categories'],
        ['mcp', 'MCP Categories'],
        ['sources', 'Catalog Skill Categories']
      ] as const) {
        await page.goto(
          `${fixture.url}visual-alignment.html?list-hierarchy=${view}&theme=${theme}`
        );
        if (view === 'sources') await page.getByRole('tab').last().click();
        const strip = page.getByRole('group', { name: group, exact: true });
        const engineering = strip.getByRole('button', { name: 'Engineering', exact: true });
        await expect(engineering).toBeVisible();
        const palette = await colors(page);
        const before = await engineering.boundingBox();
        await expect(engineering).toHaveCSS('font-weight', '400');
        await engineering.click();
        await expect(engineering).toHaveAttribute('aria-pressed', 'true');
        await expect(engineering).toHaveCSS('font-weight', '400');
        await expect(engineering).toHaveCSS('color', palette.primary);
        await expect(engineering).toHaveCSS('background-color', palette.selected);
        expect((await engineering.boundingBox())!.width).toBe(before!.width);
        await engineering.hover();
        await expect(engineering).toHaveCSS('background-color', palette.selected);
        const writing = strip.getByRole('button', { name: 'Writing', exact: true });
        await writing.hover();
        await expect(writing).toHaveCSS('background-color', palette.hover);
        await expect(writing).toHaveCSS('font-weight', '400');
        await writing.press('Enter');
        await expect(writing).toHaveAttribute('aria-pressed', 'true');
        await expect(engineering).toHaveAttribute('aria-pressed', 'false');
        // Catalog facets can be replaced after selection; verify keyboard focus on the new buttons.
        await engineering.focus();
        await page.keyboard.press('Tab');
        await expect(writing).toBeFocused();
        await expect(writing).toHaveCSS('outline-style', 'solid');
      }
    }
  });

  for (const width of [1280, 390]) {
    test(`Composer selectors separate neutral hover from keyboard focus in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}visual-alignment.html?select-states&model-options&theme=${theme}${width < 768 ? '&mobile' : ''}`
      );
      for (const custom of [false, true]) {
        if (custom)
          await page.locator('html').evaluate((element) => {
            for (const [token, value] of Object.entries({
              '--mar-conversation-activity-fg': '#bf6ac9',
              '--mar-ui-control-focus': '#8899aa',
              '--mar-ui-input-border-focus': '#a7b3bd',
              '--mar-ui-text-primary': '#dae5cf',
              '--mar-ui-action-hover-overlay': 'rgba(91, 112, 120, 0.24)',
              '--mar-ui-fill-row-hover': '#334455',
              '--mar-ui-fill-selection': '#445566',
              '--mar-ui-border-medium': '#718293'
            }))
              element.style.setProperty(token, value);
          });
        const palette = await colors(page);
        const focus = await page.locator('html').evaluate((element) => {
          const probe = document.createElement('span');
          element.append(probe);
          probe.style.color = 'var(--mar-control-focus)';
          const color = getComputedStyle(probe).color;
          probe.remove();
          return color;
        });
        for (const kind of ['runner', 'access', 'model-effort']) {
          const select = page.locator(`.composer-${kind}-select`);
          const input = select.getByRole('combobox');
          const wrapper = select.locator('.mar-ui-select__field');
          await page.getByRole('button', { name: 'Open hint dialog', exact: true }).focus();
          await page.mouse.move(0, 0);
          await expect(wrapper).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
          await expect(wrapper).toHaveCSS('box-shadow', 'none');
          await expect(wrapper.locator('.mar-ui-select__label')).toHaveCSS(
            'color',
            palette.primary
          );
          await expect(wrapper.locator('[data-mar-icon="chevron-down"]')).toHaveCSS(
            'color',
            palette.secondary
          );
          await wrapper.hover();
          await expect(wrapper).toHaveCSS('background-color', palette.actionHover);
          await expect(wrapper).toHaveCSS('box-shadow', 'none');
          await input.click();
          await page.mouse.move(0, 0);
          await expect(input).toHaveAttribute('aria-expanded', 'true');
          await expect(wrapper).toHaveCSS('background-color', palette.actionHover);
          await expect(wrapper).toHaveCSS('outline-style', 'none');
          await input.press('Escape');
          await expect(input).toHaveAttribute('aria-expanded', 'false');
          await expect(input).toBeFocused();
          // Start at a known adjacent control; the first and last stops border browser chrome.
          const sibling = kind === 'model-effort' ? 'runner' : 'model-effort';
          const neighbor = page.locator(`.composer-${sibling}-select`).getByRole('combobox');
          await neighbor.focus();
          await expect(neighbor).toBeFocused();
          await page.keyboard.press(kind === 'runner' ? 'Shift+Tab' : 'Tab');
          await expect(input).toBeFocused();
          await expect(wrapper).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
          await expect(wrapper).toHaveCSS('outline-style', 'solid');
          await expect(wrapper).toHaveCSS('outline-color', focus);
          await input.press('ArrowDown');
          const dropdown = page.locator(`[role="listbox"].composer-${kind}-popper:visible`);
          const selected = dropdown.locator(
            '[role="option"][aria-selected="true"], .composer-model-effort-option-selected'
          );
          await expect(selected).toHaveCount(kind === 'model-effort' ? 2 : 1);
          for (const option of await selected.all()) {
            await expect(option).toHaveCSS('color', palette.primary);
            await expect(option).toHaveCSS('font-weight', '400');
            await option.hover();
            await expect(option).toHaveCSS('background-color', palette.selected);
          }
          const other = dropdown.getByRole('option', {
            name: kind === 'runner' ? 'Codex' : kind === 'access' ? 'Ask' : 'Model Two',
            exact: true
          });
          await other.hover();
          await expect(other).toHaveCSS('background-color', palette.overlayHover);
          if (!custom)
            await dropdown.screenshot({ path: testInfo.outputPath(`${kind}-${width}.png`) });
          await input.press('Escape');
          await expect(dropdown).toBeHidden();
        }
      }
    });
  }

  test(`Disabled Composer model keeps its separate foreground in ${theme}`, async ({ page }) => {
    await page.goto(
      `${fixture.url}visual-alignment.html?model-options&disabled-model&theme=${theme}`
    );
    const select = page.locator('.composer-model-effort-select');
    await expect(select.getByRole('combobox')).toBeDisabled();
    const disabled = await select.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-text-disabled)';
      element.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    await expect(select.locator('.mar-ui-select__label')).toHaveCSS('color', disabled);
    await expect(select.locator('[data-mar-icon="chevron-down"]')).toHaveCSS('color', disabled);
    const field = select.locator('.mar-ui-select__field');
    await field.hover();
    await expect(field).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(field).toHaveCSS('box-shadow', 'none');
  });

  test(`Settings navigation and model choices keep regular selected text in ${theme}`, async ({
    page
  }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}workbench-mobile-drawer.html?theme=${theme}&locale=en-US&sidebar-scroll`
      );
      for (const [name, entry] of [
        ['Settings', 'Account'],
        ['Admin', 'System']
      ] as const) {
        if (width < 768) await selectMobileMode(page, name);
        else await page.getByRole('button', { name, exact: true }).click();
        const current = page.locator('.settings-nav button[aria-current="page"]');
        await expect(current).toHaveText(entry);
        if (name === 'Settings') {
          const next = page.locator('.settings-nav button').nth(1);
          if (width >= 768) await next.hover();
          await expect(current).toHaveCSS('background-color', (await colors(page)).selected);
          expect(
            await current.evaluate(
              (el) =>
                el.nextElementSibling!.getBoundingClientRect().top -
                el.getBoundingClientRect().bottom
            )
          ).toBeCloseTo(3, 0);
        }
        await expect(current).toHaveCSS('font-weight', '400');
      }
      await page.goto(
        `${fixture.url}visual-alignment.html?model-options&theme=${theme}${width < 768 ? '&mobile' : ''}`
      );
      const select = page.locator('.composer-model-effort-select');
      await select.click();
      const dropdown = page.locator('[role="listbox"].composer-model-effort-popper:visible');
      const selected = dropdown.locator('.composer-model-effort-option-selected');
      await expect(selected).toHaveCount(2);
      for (const option of await selected.all()) {
        await expect(option).toHaveCSS('font-weight', '400');
        await expect(option).toHaveCSS('background-color', (await colors(page)).selected);
      }
      await dropdown.getByRole('option', { name: 'high', exact: true }).click();
      await select.click();
      await expect(selected.filter({ hasText: 'high' })).toHaveCount(1);
      await expect(selected.filter({ hasText: 'Model One' })).toHaveCount(1);
      await dropdown.getByRole('option', { name: 'Model Two', exact: true }).click();
      await select.click();
      await expect(selected.filter({ hasText: 'high' })).toHaveCount(1);
      await expect(selected.filter({ hasText: 'Model Two' })).toHaveCount(1);
      await expect(selected.filter({ hasText: 'Model Two' })).toHaveCSS('font-weight', '400');
    }
  });

  test(`Mail and model catalogs use regular readable names in ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}visual-alignment.html?theme=${theme}`);
      await page.getByRole('button', { name: 'View email templates', exact: true }).click();
      const choices = page.locator('.template-choice');
      const palette = await colors(page);
      for (const name of await choices.locator('.template-choice__name').all()) {
        await expect(name).toHaveCSS('font-weight', '400');
      }
      await expect(choices.first().locator('.template-choice__name')).toHaveCSS(
        'color',
        palette.primary
      );
      await expect(choices.last().locator('.template-choice__name')).toHaveCSS(
        'color',
        palette.secondary
      );
      await expect(choices.first().locator('.template-choice__meta')).toHaveCSS(
        'font-weight',
        '400'
      );
      await expect(choices.first().locator('.template-choice__meta')).toHaveCSS(
        'color',
        palette.secondary
      );
      await choices.last().click();
      await expect(choices.last().locator('.template-choice__name')).toHaveCSS(
        'color',
        palette.primary
      );
      await expect(choices.first().locator('.template-choice__name')).toHaveCSS(
        'color',
        palette.secondary
      );

      await page.goto(`${fixture.url}visual-alignment.html?list-hierarchy=models&theme=${theme}`);
      await page.getByRole('tab', { name: 'OAuth credentials', exact: true }).click();
      await page.locator('.mar-ui-table__row').filter({ hasText: 'Catalog credential' }).click();
      await page.getByRole('button', { name: 'Load model catalog', exact: true }).click();
      const name = page.locator('.catalog-model-name');
      await expect(name).toHaveText('Catalog model');
      await expect(name).toHaveCSS('font-weight', '400');
      await expect(name).toHaveCSS('color', (await colors(page)).primary);
      await page.locator('.catalog-table-wrap tbody').getByRole('checkbox').check();
      await expect(name).toHaveCSS('font-weight', '400');
      await page.screenshot({
        path: testInfo.outputPath(`catalog-${width}.png`),
        animations: 'disabled'
      });
    }
  });
}
