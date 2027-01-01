import {
  fixture,
  expectHostedReadRing,
  template,
  alternate,
  models,
  openEntry,
  refreshCatalog,
  conversationHistoryTurn,
  openHostedSend,
  installConversationFileRelay
} from './support/conversation-entry-refresh-fixture.js';
import { grantClipboardPermissions, readCopiedText } from './support/clipboard.js';
import { downloadTest } from './support/file-download-test.js';
import { previewFiles } from './support/conversation-preview.js';
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { conversationSummarySchema } from '../../packages/protocol/src/index.js';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

// @test-covers packages/web-core/src/view/conversation/ConversationMessageComposer.vue
// @test-covers packages/web-core/src/service/conversation-file-service.ts
// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue

for (const [width, theme, createColor] of [
  [1280, 'daylight', '#43536b'],
  [390, 'dark', '#c2c2c2']
] as const) {
  test(`Personal agent binds and clears a chat at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const chat = {
      nodeId: 'node',
      id: 'chat',
      title: 'Research and development · Quarterly planning and project milestones',
      templateId: 'tpl',
      templateName: 'Template',
      titleSource: 'CUSTOM',
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
      agentCollaboration: false,
      pinnedAt: 8,
      projectId: null,
      directoryVersion: 1,
      activity: { status: 'IDLE', version: 0, updatedAt: 0 }
    };
    let revision = 0;
    let bound = false;
    let autoHandle = false;
    let autoRevision = 0;
    let rejectSave = true;
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/nodes/node/conversations/chat' && route.request().method() === 'PATCH') {
        expect(route.request().postDataJSON()).toEqual({
          agentCollaboration: !chat.agentCollaboration
        });
        chat.agentCollaboration = !chat.agentCollaboration;
        chat.directoryVersion++;
        return route.fulfill({ json: chat });
      }
      if (path === '/api/personal-agent') {
        if (route.request().method() === 'PUT') {
          const body = route.request().postDataJSON();
          if (Object.hasOwn(body, 'autoHandle')) {
            expect(body).toEqual({
              revision,
              target: { nodeId: 'node', conversationId: 'chat' },
              autoHandle: !autoHandle,
              autoRevision
            });
            if (rejectSave) {
              rejectSave = false;
              return route.fulfill({
                status: 503,
                json: {
                  error: { code: 'SERVICE_UNAVAILABLE', message: 'Temporarily unavailable.' }
                }
              });
            }
            autoHandle = body.autoHandle;
            autoRevision++;
          } else {
            expect(body).toEqual({
              revision,
              target: bound ? null : { nodeId: 'node', conversationId: 'chat' }
            });
            const nextBound = body.target !== null;
            if (bound && !nextBound && autoHandle) {
              autoHandle = false;
              autoRevision++;
            }
            bound = nextBound;
            revision++;
          }
        }
        return route.fulfill({
          json: { revision, autoHandle, autoRevision, bound, item: bound ? chat : null }
        });
      }
      if (path === '/api/conversations' || path === '/api/conversation-projects')
        return route.fulfill({
          json: { items: path === '/api/conversations' ? [chat] : [], nextCursor: null }
        });
      if (path === '/api/conversation-templates') return route.fulfill({ json: { templates: [] } });
      return route.abort();
    });
    await page.goto(
      `${fixture.url}conversation-entry.html?workspace-page=1&history-open=1&theme=${theme}`
    );
    const history = page.locator('#conversation-pane-history');
    for (const label of ['Set as Personal Agent', 'Remove Personal Agent']) {
      const row = history
        .locator('.conversation-history-row')
        .filter({ hasText: 'Research' })
        .first();
      await row.hover();
      const more = row.locator('.history-more-button');
      await expect(more).toBeVisible();
      const text = await row.locator('strong').boundingBox();
      expect(text!.x + text!.width).toBeLessThanOrEqual((await more.boundingBox())!.x);
      await more.click();
      const collaboration = page.getByRole('menuitem', { name: 'Agent Collaboration' });
      if (!bound) {
        for (const enabled of [false, true]) {
          await collaboration.click();
          const dialog = page.getByRole('dialog', { name: 'Agent Collaboration' });
          const toggle = dialog.getByRole('switch', { name: 'Agent Collaboration' });
          await expect(toggle).toBeChecked({ checked: enabled });
          await expect(toggle).toHaveAccessibleDescription(/does not stop delegated work/);
          await toggle.press('Space');
          await dialog.getByRole('button', { name: 'Save', exact: true }).click();
          await expect(dialog).toHaveCount(0);
          expect(chat.agentCollaboration).toBe(!enabled);
          expect(revision).toBe(0);
          await row.hover();
          await more.click();
        }
      } else await expect(collaboration).toHaveCount(0);
      const action = page.getByRole('menuitem', { name: label, exact: true });
      const icon = label.startsWith('Set') ? 'agent-session' : 'agent-session-off';
      await expect(action.locator('[data-mar-icon="' + icon + '"]')).toBeVisible({ timeout: 2500 });
      await action.click();
      await expect(page.locator('.mar-message-box')).not.toContainText(/memory/i);
      await expect(page.locator('.mar-message-box__message [data-mar-icon]')).toHaveCount(0);
      await expect(page.locator('.mar-message-box .mar-ui-button--primary')).toBeVisible();
      await expect(
        page.getByText(
          label.startsWith('Set') ? 'run commands and transfer files' : 'delegated work continues',
          { exact: false }
        )
      ).toBeVisible();
      await page.getByRole('button', { name: label, exact: true }).click();
      await expect(history.locator('.personal-agent-row')).toHaveCount(
        label.startsWith('Set') ? 1 : 0
      );
      if (label.startsWith('Set')) {
        const title = history.locator('.personal-agent-row .history-title-row');
        await expect(title).toHaveText(chat.title);
        await expect(title.locator('[data-mar-icon="agent-session"]')).toBeVisible();
        await expect(
          history.getByRole('button', { name: 'Personal Agent · ' + chat.title, exact: true })
        ).toBeVisible();

        await row.hover();
        await more.click();
        const settings = page.getByRole('menuitem', {
          name: 'Personal Agent settings',
          exact: true
        });
        await expect(settings.locator('[data-mar-icon="agent-settings"]')).toBeVisible();
        const box = await settings.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        await settings.click();
        const dialog = page.getByRole('dialog', { name: 'Personal Agent settings' });
        const toggle = dialog.getByRole('switch', { name: 'Automatic handling' });
        const save = dialog.getByRole('button', { name: 'Save', exact: true });
        await expect(dialog).toContainText(
          'work approvals, questions, urgent alerts, and review requests'
        );
        await expect(toggle).toHaveAccessibleDescription(/according to your rules/);
        await expect(save).toBeDisabled();
        await toggle.click();
        await expect(save).toBeEnabled();
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        expect(autoRevision).toBe(0);
        await row.hover();
        await more.click();
        await settings.click();
        await expect(toggle).not.toBeChecked();
        await toggle.click();
        await save.click();
        await expect(dialog.getByRole('alert')).toBeVisible();
        expect(autoRevision).toBe(0);
        await expect(toggle).toBeChecked();
        await expect(save).toBeEnabled();
        await save.click();
        await expect(dialog).toHaveCount(0);
        expect({ revision, autoHandle, autoRevision }).toEqual({
          revision: 1,
          autoHandle: true,
          autoRevision: 1
        });

        await row.hover();
        await more.click();
        await expect(settings.locator('[data-mar-icon="agent-settings"]')).toBeVisible();
        await settings.click();
        await expect(toggle).toBeChecked();
        await toggle.click();
        await save.click();
        await expect(dialog).toHaveCount(0);
        expect({ revision, autoHandle, autoRevision }).toEqual({
          revision: 1,
          autoHandle: false,
          autoRevision: 2
        });
      }
      await expect(history.locator('.history-open').filter({ hasText: 'Research' })).toHaveCount(1);
    }
    expect(revision).toBe(2);
    expect(autoRevision).toBe(2);
  });
  test(`An unavailable Personal Agent can be removed without exposing its previous title at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 850 });
    let accessible = true;
    let rejectRefresh = false;
    let removed = false;
    const chat = {
      nodeId: 'node',
      id: 'private',
      title: 'Private budget',
      templateId: 'tpl',
      templateName: 'Template',
      titleSource: 'CUSTOM',
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
      pinnedAt: null,
      projectId: null,
      directoryVersion: 1,
      activity: { status: 'IDLE', version: 0, updatedAt: 0 }
    };
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/personal-agent') {
        if (route.request().method() === 'PUT') {
          expect(route.request().postDataJSON()).toEqual({ revision: 2, target: null });
          removed = true;
        }
        if (rejectRefresh) return route.abort();
        return route.fulfill({
          json: {
            revision: removed ? 3 : 2,
            bound: !removed,
            item: accessible ? chat : null,
            ...(width === 1280 ? { autoHandle: false, autoRevision: 0 } : {})
          }
        });
      }
      if (path === '/api/conversations' || path === '/api/conversation-projects')
        return route.fulfill({ json: { items: [], nextCursor: null } });
      if (path === '/api/conversation-templates') return route.fulfill({ json: { templates: [] } });
      return route.abort();
    });
    await page.goto(
      `${fixture.url}conversation-entry.html?workspace-page=1&history-open=1&watch-events=1&theme=${theme}`
    );
    const history = page.locator('#conversation-pane-history');
    const row = history.locator('.personal-agent-row');
    await expect(row).toContainText(chat.title);
    await row.hover();
    await row.locator('.history-more-button').click();
    const settings = page.getByRole('menuitem', { name: 'Personal Agent settings' });
    accessible = false;
    if (width === 1280) {
      await settings.click();
      const dialog = page.getByRole('dialog', { name: 'Personal Agent settings' });
      await dialog.getByRole('switch').click();
      // Directory removal must invalidate the draft even if the binding refresh fails.
      rejectRefresh = true;
      const failed = page.waitForEvent('requestfailed', (request) =>
        request.url().endsWith('/api/personal-agent')
      );
      await page.evaluate(
        (detail) => window.dispatchEvent(new CustomEvent('fixture-hosted-watch', { detail })),
        {
          type: 'conversation.directory',
          nodeId: chat.nodeId,
          conversationId: chat.id,
          directoryVersion: 2,
          item: null
        }
      );
      await failed;
      await expect(dialog).toHaveCount(0, { timeout: 2000 });
      rejectRefresh = false;
    } else {
      // A legacy server can expose the binding without supporting preferences.
      await expect(page.getByRole('menuitem', { name: 'Remove Personal Agent' })).toBeVisible();
      await expect(settings).toHaveCount(0);
      await page.keyboard.press('Escape');
    }
    await history.getByRole('button', { name: 'Refresh chat history' }).click();
    await expect(row.locator('.history-title-row')).toHaveText('Unavailable');
    await expect(row.locator('[data-mar-icon="agent-session"]')).toBeVisible();
    await expect(history).not.toContainText(chat.title);
    await expect(row.locator('.history-open')).toBeDisabled();
    await row.hover();
    const more = row.locator('.history-more-button');
    const box = await row.boundingBox();
    const action = await more.boundingBox();
    expect(Math.abs(box!.y + box!.height / 2 - action!.y - action!.height / 2)).toBeLessThan(1);
    await more.click({ timeout: 3000 });
    await expect(
      page.getByRole('menuitem', { name: 'Personal Agent settings', exact: true })
    ).toHaveCount(0);
    const remove = page.getByRole('menuitem', { name: 'Remove Personal Agent' });
    await expect(remove.locator('[data-mar-icon="agent-session-off"]')).toBeVisible();
    await remove.click();
    await page.getByRole('button', { name: 'Remove Personal Agent', exact: true }).click();
    await expect(row).toHaveCount(0);
    expect(removed).toBe(true);
  });
  test(`Hosted directory centers its first load at ${width}px in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    let releaseDirectory!: () => void;
    const pendingDirectory = new Promise<void>((resolve) => {
      releaseDirectory = resolve;
    });
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/conversation-projects') {
        await pendingDirectory;
        return route.fulfill({ json: { items: [], nextCursor: null } });
      }
      if (path === '/api/conversations')
        return route.fulfill({ json: { items: [], nextCursor: null } });
      if (path === '/api/conversation-templates') return route.fulfill({ json: { templates: [] } });
      return route.abort('failed');
    });
    const list = page.locator('#conversation-pane-history .history-list');
    const ring = list.locator('.mar-read-loading-indicator');
    try {
      await page.goto(
        `${fixture.url}conversation-entry.html?workspace-page=1&history-open=1&theme=${theme}`
      );
      await expect(list).toHaveAttribute('aria-busy', 'true');
      await expectHostedReadRing(ring);
      await expect(list.locator('.mar-ui-loading__indicator')).toHaveCount(0);
      const listBounds = (await list.boundingBox())!;
      const ringBounds = (await ring.boundingBox())!;
      expect(listBounds.height).toBeGreaterThan(200);
      expect(
        Math.abs(ringBounds.x + ringBounds.width / 2 - listBounds.x - listBounds.width / 2)
      ).toBeLessThan(1);
      expect(
        Math.abs(ringBounds.y + ringBounds.height / 2 - listBounds.y - listBounds.height / 2)
      ).toBeLessThan(1);
      const search = page.getByRole('textbox', { name: 'Search chat titles' });
      await expect(search).toBeVisible();
      await search.focus();
      const searchControl = page.locator('.history-search-row .mar-ui-input');
      const focusColor = await searchControl.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-ui-input-border-focus)';
        element.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(searchControl).toHaveCSS('box-shadow', `${focusColor} 0px 0px 0px 1px inset`);
      await search.blur();
      await expect(list.getByRole('button', { name: 'New project', exact: true })).toBeEnabled();
      await expect(list.getByText('No chats yet')).toHaveCount(0);
      await list.screenshot({ path: testInfo.outputPath('conversation-directory-loading.png') });
    } finally {
      releaseDirectory();
    }
    await expect(ring).toHaveCount(0);
    await expect(list.getByText('No chats yet')).toBeVisible();
    const newChat = list
      .locator('.conversation-ungrouped-group > .conversation-directory-heading')
      .getByRole('button', { name: 'New chat', exact: true });
    await expect(newChat).toBeEnabled();
    await expect(newChat).not.toHaveClass(/\bmar-ui-button--primary\b/);
    const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
    await expect(newChat).toHaveCSS('height', coarse ? '40px' : '32px');
    await expect(newChat).toHaveCSS('border-top-width', '0px');
    const colors = await newChat.evaluate((button) => [
      getComputedStyle(button).backgroundColor,
      getComputedStyle(button.querySelector('[data-mar-icon="session-add"]')!).color
    ]);
    expect(colors.map(resolvedColorToHex)).toEqual(['#00000000', createColor]);
    await list.screenshot({ path: testInfo.outputPath('conversation-directory-empty.png') });
  });
}
test('Hosted create action stays readable with a bright custom tool hover color', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } })
  );
  await page.route('**/api/conversation-templates', (route) =>
    route.fulfill({ json: { templates: [] } })
  );
  await page.goto(`${fixture.url}conversation-entry.html?workspace-page=1&theme=dark`);
  const create = page.getByRole('button', { name: 'New chat', exact: true });
  await expect(create).toBeEnabled();
  await page.evaluate(async (modulePath) => {
    const { themePreferenceService } = await import(modulePath);
    const service = themePreferenceService();
    for (const [key, value] of Object.entries({
      '--mar-fill-row-hover': '#242424',
      '--mar-fill-selection': '#353535',
      '--mar-fill-muted': '#dadada',
      '--mar-text-primary': '#eeeeee',
      '--mar-control-focus': '#80dcb8',
      '--mar-control-primary-bg': '#ff2090'
    }))
      document.documentElement.style.setProperty(key, value);
    service.paletteRevision.value++;
  }, '/packages/web-core/src/service/theme-preference-service.ts');
  await create.hover();
  const colors = await create.evaluate((button) => {
    const style = getComputedStyle(button);
    const icon = button.querySelector('[data-mar-icon="session-add"]')!;
    return [
      getComputedStyle(button.closest('.conversation-directory-heading')!).backgroundColor,
      style.backgroundColor,
      style.color,
      getComputedStyle(icon).color
    ];
  });
  expect(colors.map(resolvedColorToHex)).toEqual(['#242424', '#00000000', '#eeeeee', '#eeeeee']);
});
test('Hosted history uses green dots for running and stopping, with no idle dot', async ({
  page
}) => {
  const states = [
    { status: 'RUNNING', label: 'Running', color: 'rgb(53, 213, 110)' },
    { status: 'CANCELLING', label: 'Stopping', color: 'rgb(53, 213, 110)' },
    { status: 'IDLE', label: undefined, color: undefined }
  ] as const;
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        items: makeConversationDirectoryPage(
          states.map(({ status }, index) =>
            conversationSummarySchema.parse({
              id: `conversation-${index}`,
              nodeId: template.nodeId,
              sessionId: `session-${index}`,
              templateId: template.id,
              templateName: template.name,
              activeVersionId: template.currentVersionId,
              title: `Conversation ${index + 1}`,
              titleSource: 'CUSTOM',
              pinnedAt: null,
              status: 'ACTIVE',
              modelId: 'model-1',
              createdAt: 1,
              updatedAt: 1,
              lastActivityAt: 1,
              projectId: null,
              directoryVersion: 1,
              activity: { status, version: 1, updatedAt: 1 }
            })
          )
        ).items,
        nextCursor: null
      }
    })
  );
  await page.route('**/api/conversation-templates', (route) =>
    route.fulfill({ json: { templates: [] } })
  );
  await page.goto(`${fixture.url}conversation-entry.html?workspace-page=1&theme=dark`);
  for (const [index, state] of states.entries()) {
    const row = page.getByRole('button', { name: `Conversation ${index + 1}`, exact: true });
    await expect(row).toBeVisible();
    const marker = row.locator('.history-run-indicator');
    if (state.color) {
      await expect(marker.locator('i')).toHaveCSS('background-color', state.color);
      await expect(row).toHaveAccessibleDescription(state.label);
      await row.locator('strong').hover();
      await expect(page.getByRole('tooltip')).toContainText('Last activity:');
      await expect(row).toHaveAccessibleDescription(new RegExp(state.label));
      await page.keyboard.press('Escape');
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      await expect(row).toHaveAccessibleDescription(state.label);
      await marker.hover();
      await expect(page.getByRole('tooltip')).toHaveText(state.label);
    } else {
      await expect(marker).toHaveCount(0);
    }
  }
});
test('Draft template and model reads display local failure and loading states', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 390, height: 860 });
  const catalog = Promise.withResolvers<void>();
  const model = Promise.withResolvers<void>();
  const modelRetry = Promise.withResolvers<void>();
  let templates = 0;
  let models = 0;
  await page.route('**/api/conversation-templates', async (route) => {
    if (++templates === 1) {
      await catalog.promise;
      return route.fulfill({ status: 503, json: { error: 'CATALOG_UNAVAILABLE' } });
    }
    return route.fulfill({ json: { templates: [template] } });
  });
  await page.route('**/conversation-templates/*/model-options', async (route) => {
    if (++models === 1) {
      await model.promise;
      return route.fulfill({ status: 503, json: { error: 'MODELS_UNAVAILABLE' } });
    }
    await modelRetry.promise;
    return route.fulfill({ json: { models: [], defaultModelId: null } });
  });
  const capture = (name: string) =>
    page.screenshot({ path: info.outputPath(`hosted-${name}.png`), animations: 'disabled' });
  await page.goto(`${fixture.url}conversation-entry.html?theme=daylight`);
  const trigger = page.locator('.conversation-template-trigger');
  await expect(trigger.locator('[data-mar-icon="loading-action"]')).toBeVisible();
  await expect(page.locator('.conversation-entry-page .mar-ui-loading')).toHaveCount(0);
  await capture('templates-loading');
  await trigger.click();
  catalog.resolve();
  await expect(page.getByText(/Unable to load environments/)).toBeVisible();
  await expect(page.getByText(/No environments/)).toHaveCount(0);
  await capture('templates-failed');
  await page.keyboard.press('Escape');
  await trigger.click();
  await expect.poll(() => models).toBe(1);
  await page.keyboard.press('Escape');
  await expect(
    page.locator('.conversation-model-slot .mar-ui-select__suffix .mar-ui-select__loading')
  ).toBeVisible();
  await capture('models-loading');
  model.resolve();
  const retry = page.getByRole('button', { name: 'Could not load models. Retry' });
  await expect(retry).toBeVisible();
  await capture('models-failed');
  await retry.click();
  await expect.poll(() => models).toBe(2);
  await expect(
    page.locator('.conversation-model-slot .mar-ui-select__suffix .mar-ui-select__loading')
  ).toBeVisible();
  await capture('models-retrying');
  modelRetry.resolve();
  await expect(
    page.locator('.conversation-model-slot .mar-ui-select__suffix .mar-ui-select__loading')
  ).toHaveCount(0);
});
test('Draft model menu separates personal models and restores effort after reload', async ({
  page
}) => {
  await page.route('**/api/conversation-templates', (route) =>
    route.fulfill({ json: { templates: [template] } })
  );
  await page.route('**/conversation-templates/*/model-options', (route) =>
    route.fulfill({
      json: {
        models: [
          models[0],
          { ...models[1], hostedPersonal: true, reasoningEfforts: ['low', 'high'] }
        ],
        defaultModelId: models[0].id
      }
    })
  );
  await page.goto(`${fixture.url}conversation-entry.html`);
  const picker = page.locator('.conversation-model-slot [role="combobox"]');
  await expect(picker).toHaveText('Model One High');
  await page.locator('form.composer-host textarea').press('Alt+m');
  await expect(page.getByText('Organization models', { exact: true })).toBeVisible();
  await expect(page.getByText('Personal models', { exact: true })).toBeVisible();
  await page.getByRole('option', { name: 'Model Two', exact: true }).click();
  await picker.click();
  await page.getByRole('option', { name: 'Low', exact: true }).click();
  await expect(picker).toContainText('Model Two');
  await page.reload();
  await expect(picker).toContainText('Model Two');
  await expect(picker).toContainText('Low');
});
test('Model menu uses the protocol default when effort is not specified', async ({ page }) => {
  await page.route('**/api/conversation-templates', (route) =>
    route.fulfill({ json: { templates: [template] } })
  );
  const model = {
    ...models[0],
    reasoningEfforts: ['low', 'medium'],
    defaultReasoningEffort: undefined
  };
  await page.route('**/conversation-templates/*/model-options', (route) =>
    route.fulfill({ json: { models: [model], defaultModelId: model.id } })
  );
  await page.goto(`${fixture.url}conversation-entry.html`);
  await expect(page.locator('.conversation-model-slot [role="combobox"]')).toHaveText(
    'Model One Medium'
  );
});
test.describe('Mobile hosted draft', () => {
  test.use({
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
    deviceScaleFactor: 3
  });

  // @test-covers packages/web-core/src/service/conversation-entry-service.ts
  test('preselects the first environment and restores a manual choice after reload', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 860 });
    await page.route('**/api/conversation-templates', (route) =>
      route.fulfill({ json: { templates: [alternate, template] } })
    );
    await page.route('**/conversation-templates/*/model-options', (route) =>
      route.fulfill({ json: { models, defaultModelId: 'model-1' } })
    );
    await page.goto(`${fixture.url}conversation-entry.html`);
    const trigger = page.locator('.conversation-template-trigger');
    await expect(trigger).toHaveText(alternate.name);
    await trigger.tap();
    await page.getByRole('menuitem', { name: template.name, exact: true }).tap();
    await expect(trigger).toHaveText(template.name);
    await page.reload();
    await expect(trigger).toHaveText(template.name);
  });

  // @test-covers packages/web-core/src/view/conversation/ConversationEntryPage.vue
  test('centers the new conversation guidance and Composer when space allows', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 860 });
    await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
      route.fulfill({ json: { items: [], nextCursor: null } })
    );
    await page.route('**/api/conversation-templates', (route) =>
      route.fulfill({ json: { templates: [{ ...template, name: 'Daily work' }] } })
    );
    await page.route('**/conversation-templates/*/model-options', (route) =>
      route.fulfill({ json: { models, defaultModelId: 'model-1' } })
    );
    await page.goto(`${fixture.url}conversation-entry.html?workspace-page=1&theme=daylight`);

    const draft = page.locator('.conversation-entry-page');
    const heading = draft.getByRole('heading', { name: 'New chat' });
    const hint = draft.getByText(
      'Check the environment, then send a message or attachment to start the conversation.'
    );
    await expect(heading).toBeVisible();
    await expect(hint).toBeVisible();
    await expect(draft.locator('.conversation-template-trigger')).toHaveText('Daily work');
    await expect(draft.locator('.conversation-model-slot .mar-ui-select__trigger')).toHaveText(
      'Model One High'
    );
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 860 });
      const area = (await draft.boundingBox())!;
      const title = (await heading.boundingBox())!;
      const hintBox = (await hint.boundingBox())!;
      const composer = (await draft.locator('.composer').boundingBox())!;
      expect(hintBox.x).toBeGreaterThanOrEqual(0);
      expect(hintBox.x + hintBox.width).toBeLessThanOrEqual(width);
      const gap = composer.y - (hintBox.y + hintBox.height);
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThanOrEqual(24);
      expect(
        Math.abs((title.y + composer.y + composer.height) / 2 - area.y - area.height / 2)
      ).toBeLessThan(8);
    }
    await page.screenshot({
      path: testInfo.outputPath('mobile-hosted-welcome.png'),
      animations: 'disabled'
    });

    await page.setViewportSize({ width: 320, height: 240 });
    const guidance = draft.locator('.conversation-create-heading');
    const guidanceBox = (await guidance.boundingBox())!;
    const composer = (await draft.locator('.composer').boundingBox())!;
    expect(guidanceBox.y + guidanceBox.height).toBeLessThanOrEqual(composer.y);
    await hint.scrollIntoViewIfNeeded();
    const hintBox = (await hint.boundingBox())!;
    expect(hintBox.y).toBeGreaterThanOrEqual(guidanceBox.y);
    expect(hintBox.y + hintBox.height).toBeLessThanOrEqual(guidanceBox.y + guidanceBox.height + 1);
    await heading.scrollIntoViewIfNeeded();
    const headingBox = (await heading.boundingBox())!;
    expect(headingBox.y).toBeGreaterThanOrEqual(guidanceBox.y);
    expect(headingBox.y + headingBox.height).toBeLessThanOrEqual(
      guidanceBox.y + guidanceBox.height
    );
    expect(composer.y + composer.height).toBe(240);

    await draft.locator('.conversation-file-input').setInputFiles(
      Array.from({ length: 4 }, (_, index) => ({
        name: `draft-${index}-${'workspace-release-notes-'.repeat(4)}.txt`,
        mimeType: 'text/plain',
        buffer: index === 1 ? Buffer.alloc(1536 * 1024) : Buffer.from('draft attachment')
      }))
    );
    await expect(draft.locator('.conversation-attachments li')).toHaveCount(4);
    const row = draft.locator('.conversation-attachments li').first();
    await expect(row.locator('.attachment-name')).toContainText('draft-0-');
    await expect(row.getByText('16 B')).toBeVisible();
    await expect(draft.locator('.conversation-attachments li').nth(1)).toContainText('1.5 MB');
    await expect(row.locator('[data-mar-icon=delete]')).toBeVisible();
    const status = row.getByRole('status');
    await expect(status).toHaveText('Ready to upload');
    const statusBox = (await status.boundingBox())!;
    const removeBox = (await row.getByRole('button').boundingBox())!;
    expect(statusBox.width).toBeGreaterThanOrEqual(
      (await status.evaluate((el) => el.scrollWidth)) - 1
    );
    // In a narrow draft, progress occupies its own row below the file controls.
    const nameBox = (await row.locator('.attachment-name').boundingBox())!;
    const sizeBox = (await row.getByText('16 B').boundingBox())!;
    expect(nameBox.width).toBeGreaterThan(0);
    expect(nameBox.x + nameBox.width).toBeLessThanOrEqual(removeBox.x);
    for (const box of [nameBox, sizeBox, removeBox]) {
      expect(box.y + box.height).toBeLessThanOrEqual(statusBox.y);
    }
    expect(statusBox.x).toBe(nameBox.x);
    expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(removeBox.x + removeBox.width);
    await page.screenshot({
      path: testInfo.outputPath('mobile-hosted-attachments.png'),
      animations: 'disabled'
    });
    expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const rows = draft.locator('.conversation-attachments li');
    const nextBox = (await rows.nth(1).boundingBox())!;
    expect(statusBox.y + statusBox.height).toBeLessThanOrEqual(nextBox.y);
    const lastRemove = rows.last().getByRole('button');
    await lastRemove.scrollIntoViewIfNeeded();
    await expect(lastRemove).toBeInViewport({ ratio: 1 });
    await expect(rows.last().getByRole('status')).toBeInViewport({ ratio: 1 });
    const scrollArea = page.locator('.conversation-draft');
    await expect(scrollArea).toHaveCSS('overflow-y', 'auto');
    await scrollArea.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await expect(draft.locator('.conversation-send-button')).toBeInViewport({ ratio: 1 });
    await expect(row.locator('.file-type-icon')).toBeVisible();
    await row.locator('.attachment-name').tap();
    await expect(page.getByRole('tooltip')).toHaveText(
      `draft-0-${'workspace-release-notes-'.repeat(4)}.txt`
    );
  });
});
test('Hosted attachment paste discards a late clipboard read after switching templates', async ({
  page
}) => {
  const f = await openEntry(page);
  const editor = page.locator('.conversation-create-panel textarea');
  const attachment = page.getByText(/^pasted-text-.*\.txt$/);
  const read = await page.evaluateHandle(() => {
    let resolve!: (text: string) => void;
    navigator.clipboard.readText = () => new Promise<string>((done) => (resolve = done));
    return () => resolve('short text');
  });
  await editor.fill('Keep this draft');
  await editor.press('Control+Alt+KeyV');
  f.state.alternateAvailable = true;
  await refreshCatalog(page, f);
  await page.getByRole('menuitem', { name: alternate.name, exact: true }).click();
  await expect(page.locator('.conversation-template-trigger')).toHaveText(alternate.name);
  await read.evaluate((resolve) => resolve());
  await expect(attachment).toHaveCount(0);

  await editor.press('Control+Alt+KeyV');
  await read.evaluate((resolve) => resolve());
  await expect(attachment).toBeVisible();
  await expect(editor).toHaveValue('Keep this draft');
  expect(f.creations).toHaveLength(0);
});
downloadTest(
  'Conversation HTML downloads and opens the current page, not the original link',
  async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 850 });
    await previewFiles(page);
    const turn = conversationHistoryTurn('session-1', 'Generate HTML');
    turn.items.push({
      ...turn.items[0]!,
      id: 'download-html',
      kind: 'assistant_message',
      payload: { text: '[Report](/workspace/files/one.html)', format: 'markdown', model: null }
    });
    await page.route('**/conversations/conversation-1/files/stream-ticket', (route) => {
      expect(route.request().postDataJSON().path).toBe('/workspace/files/two.htm');
      return route.fulfill({ json: { ticket: 'two.htm' } });
    });
    await openHostedSend(page, { paged: true, historyTurns: [turn] });
    await page.getByText('Report', { exact: true }).click();
    const preview = page.locator('#conversation-aside .html-browser');
    const frame = preview.frameLocator('iframe:not([inert])').frameLocator('iframe');
    await frame.getByText('Next').click();
    await expect(frame.getByText('Second')).toBeVisible();
    const pending = page.waitForEvent('download');
    await preview.getByRole('button', { name: 'Download file' }).click();
    const downloaded = await pending;
    expect(downloaded.suggestedFilename()).toBe('two.htm');
    expect(await readFile(await downloaded.path(), 'utf8')).toBe(
      '<title>Ready: two.htm</title><h1>Second</h1>'
    );
    const address = await preview.locator('.html-preview-frame:not([inert])').getAttribute('src');
    const popup = page.waitForEvent('popup');
    await preview.getByRole('button', { name: 'Open in browser' }).click();
    const external = await popup;
    await external.waitForURL((url) => url.searchParams.has('__mar_preview'));
    const opened = new URL(external.url());
    expect(opened.searchParams.get('__mar_preview')).toMatch(/^[a-f0-9]{64}$/u);
    opened.searchParams.delete('__mar_preview');
    expect(opened.href).toBe(address);
    expect(new URL(external.url()).pathname).toBe(
      '/api/nodes/node-1/conversations/conversation-1/html-preview/two.htm'
    );
    expect(await external.evaluate(() => window.opener === null)).toBe(true);
    await expect(external.frameLocator('iframe').getByText('Second')).toBeVisible();

    // Session access can be lost between navigations.
    await page.route(
      '**/html-preview/two.htm',
      (route) => route.fulfill({ status: 403, json: { code: 'FILE_PREVIEW_UNAVAILABLE' } }),
      {
        times: 1
      }
    );
    const reload = preview.getByRole('button', { name: 'Reload', exact: true });
    const open = preview.getByRole('button', { name: 'Open in browser' });
    const download = preview.getByRole('button', { name: 'Download file' });
    await reload.click();
    await expect(preview.getByRole('alert')).toBeVisible();
    await expect(download).toBeDisabled();
    await expect(open).toHaveCount(0);
    await reload.click();
    await expect(frame.getByText('Second')).toBeVisible();
    await expect(download).toBeEnabled();
    await expect(open).toBeEnabled();
    await external.reload();
    await expect(external.frameLocator('iframe').getByText('Second')).toBeVisible();
    await external.goto(address!.replace('two.htm', 'one.html'));
    await external.frameLocator('iframe').getByText('Next').click();
    await expect(external.frameLocator('iframe').getByText('Second')).toBeVisible();
    await expect(external).toHaveURL(address!);
    await external.close();
  }
);
test('Hosted HTML attachment opens without reading unrelated conversation assets', async ({
  page
}) => {
  const source = await previewFiles(page);
  const html = source.projections.find((item) => item.id === 'one.html')!;
  await page.route('**/files/one.html/metadata', (route) =>
    route.fulfill({ json: { ...html, category: 'ATTACHMENT', relativePath: 'one.html/one.html' } })
  );
  const turn = conversationHistoryTurn(
    'session-1',
    'Check\n<mar_attachments>\n  <file name="one.html" mime="text/html" path="mar-attachment://conversation/one.html" />\n</mar_attachments>'
  );
  await openHostedSend(page, {
    historyTurns: [turn],
    previewFiles: source.projections.filter((item) => item.id !== html.id)
  });
  await page.getByRole('button', { name: 'Preview file: one.html' }).click();
  await expect(
    page.locator('#conversation-aside').getByRole('tab', { name: /Preview source/ })
  ).toBeVisible();
  expect(source.reads).toEqual(['one.html']);
  const aside = page.locator('#conversation-aside');
  await expect(aside.getByRole('button', { name: 'Open in browser' })).toHaveCount(0);
  await expect(aside.getByRole('button', { name: 'Download file' })).toBeEnabled();
  const toggle = page.locator('[aria-controls="conversation-aside"]');
  await aside.getByRole('tab', { name: 'Related files' }).click();
  await toggle.click();
  await expect(aside).toBeHidden();
  await toggle.click();
  const preview = aside.getByRole('tab', { name: /Preview source/ });
  await expect(preview).toHaveAttribute('aria-selected', 'false');
  await expect(aside.locator('iframe')).toHaveCount(0);
  await preview.click();
  await expect(aside.locator('iframe')).toBeVisible();
  expect(source.reads).toEqual(['one.html', 'one.html']);
});
test('reversing a user preview before it overflows keeps following the next reply', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const turn = conversationHistoryTurn('session-1', 'Context\n'.repeat(11) + 'Question');
  const chat = await openHostedSend(page, { historyTurns: [turn] });
  const toggle = page.getByRole('button', { name: 'Show more', exact: true });
  await expect(toggle).toBeInViewport();
  await toggle.evaluate(async (button: HTMLButtonElement) => {
    button.click();
    await new Promise(requestAnimationFrame);
    button.click();
  });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await chat.settle([
    {
      ...turn,
      items: [
        ...turn.items,
        {
          ...turn.items[0]!,
          id: 'answer',
          kind: 'assistant_message',
          payload: {
            text: 'Paragraph. '.repeat(500) + '\n\nLatest reply.',
            format: 'markdown',
            model: null
          }
        }
      ]
    }
  ]);
  await expect(page.getByText('Latest reply.', { exact: true })).toBeInViewport();
});
test('expanding a long user message at the live tail keeps its first lines in view', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const text = 'Review this report\n'.repeat(80) + 'End of report';
  await openHostedSend(page, { historyTurns: [conversationHistoryTurn('session-1', text)] });
  const message = page.locator('.conversation-item.user_message');
  const toggle = message.getByRole('button', { name: 'Show more' });
  await expect(toggle).toBeInViewport();
  const body = message.locator('.conversation-message');
  const top = (await body.boundingBox())!.y;
  await toggle.click();
  const preview = message.locator('.detail-preview-window');
  await expect(preview).toHaveCSS('max-height', 'none');
  await expect(preview).toBeInViewport();
  expect(Math.abs((await body.boundingBox())!.y - top)).toBeLessThan(2);
  const latest = page.locator('.conversation-timeline-scroll .conversation-latest');
  await expect(latest).toBeVisible();
  await message.getByRole('button', { name: 'Show less' }).click();
  await expect(toggle).toBeInViewport();
  await expect(latest).toHaveCount(0);
});
test('folds user text after ten rendered lines and copies the entire message', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await grantClipboardPermissions(page.context());
  const text = [
    'Check the following paths before applying this change.',
    ...Array.from({ length: 9 }, (_, i) => `Path ${i}`)
  ].join('\n');
  await openHostedSend(page, { historyTurns: [conversationHistoryTurn('session-1', text)] });
  const message = page.locator('.conversation-item.user_message');
  const body = message.locator('.conversation-message');
  const lines = () =>
    body.evaluate((el) =>
      Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))
    );
  const toggle = message.locator('.detail-preview-toggle');
  await expect.poll(lines).toBeGreaterThan(10);
  await expect(toggle).toHaveText('Show more');
  await expect(toggle).toBeInViewport();
  const checkToggle = async () => {
    const layout = await toggle.evaluate((button) => {
      const item = button.closest('.user_message')!;
      const text = item.querySelector('.conversation-message')!;
      const preview = item.querySelector('.detail-preview-window')!.getBoundingClientRect();
      const actions = item.querySelector('.conversation-message-actions')!.getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      return {
        above: rect.top - preview.bottom,
        below: actions.top - rect.bottom,
        offset: rect.left - text.getBoundingClientRect().left,
        toggleSize: getComputedStyle(button.querySelector('.detail-preview-toggle-text')!).fontSize,
        bodySize: getComputedStyle(text).fontSize,
        timeSize: getComputedStyle(item.querySelector('.conversation-message-time')!).fontSize
      };
    });
    expect(Math.abs(layout.offset)).toBeLessThan(1);
    expect(layout.toggleSize).toBe(layout.bodySize);
    expect(parseFloat(layout.toggleSize)).toBeGreaterThan(parseFloat(layout.timeSize));
    expect(layout.above).toBeCloseTo(0, 0);
    expect(layout.below).toBeCloseTo(0, 0);
  };
  await checkToggle();
  const visibleLines = () =>
    message
      .locator('.detail-preview-window')
      .evaluate((el) =>
        Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))
      );
  await expect.poll(visibleLines).toBe(8);
  await message.getByRole('button', { name: /Copy/ }).click();
  await expect.poll(() => readCopiedText(page)).toBe(text);
  await toggle.press('Enter');
  await expect(toggle).toHaveText('Show less');
  await expect.poll(visibleLines).toBe(await lines());
  await checkToggle();
  await toggle.click();
  await expect.poll(visibleLines).toBe(8);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(toggle).toHaveCount(0);
  await expect.poll(lines).toBe(10);
  await expect(message.locator('.conversation-message-actions')).toHaveCSS('margin-top', '4px');
});
test('Hosted messages render video and image attachments in live and restored turns', async ({
  page
}) => {
  const text =
    'Context line\n'.repeat(10) +
    'Inspect\n<mar_attachments>\n  <file name="clip.mp4" mime="video/mp4" path="mar-attachment://conversation/clip" />\n  <file name="frame.png" mime="image/png" path="mar-attachment://conversation/frame" />\n</mar_attachments>';
  const chat = await openHostedSend(page);
  await page.route('**/conversations/conversation-1/files/frame/content*', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        'base64'
      )
    })
  );
  const turn = conversationHistoryTurn('session-1', text);
  await expect(chat.input).toBeVisible();
  await chat.emit({ kind: 'run', run: chat.run });
  await chat.emit({
    kind: 'runtime',
    runtimeEvent: {
      kind: 'ITEM',
      executionId: chat.run.id,
      turnId: 'turn-1',
      sequence: 1,
      createdAt: chat.run.startedAt,
      payload: {
        item: {
          itemId: 'user-1',
          kind: 'user_message',
          status: 'COMPLETED',
          payload: turn.items[0]!.payload
        }
      }
    }
  });
  const body = page.locator('.conversation-user-message-body');
  const check = async () => {
    await expect(body.locator('.detail-preview-toggle')).toHaveText('Show more');
    await expect(
      page.locator('.conversation-user-message-body + .conversation-message-actions')
    ).toHaveCSS('margin-top', '4px');
    await expect(body.locator('.conversation-file-chip')).toHaveText('clip.mp4');
    await expect(body.locator('img')).toHaveJSProperty('naturalWidth', 1);
    await expect(body).not.toContainText('mar_attachments');
  };
  await check();
  await chat.settle([turn]);
  await check();
  const chip = body.locator('.conversation-file-chip');
  await page.route('**/conversations/conversation-1/files/clip/metadata', (route) =>
    route.fulfill({
      json: {
        id: 'clip',
        category: 'ATTACHMENT',
        conversationId: 'conversation-1',
        relativePath: 'clip/clip.mp4',
        displayName: 'clip.mp4',
        mimeType: 'video/mp4',
        size: 128,
        createdAt: 1,
        updatedAt: 1
      }
    })
  );
  // Keep the media request pending while checking the player. An empty MP4
  // response would race the browser's decode-error fallback.
  const release = Promise.withResolvers<void>();
  await page.route('**/conversations/conversation-1/files/clip/content*', async (route) => {
    await release.promise;
    await route.abort();
  });
  try {
    await chip.click();
    const dialog = page.getByRole('dialog', { name: 'clip.mp4 file preview' });
    await expect(dialog.locator('video')).toHaveAttribute('src', /files\/clip\/content/);
    const close = dialog.getByRole('button', { name: 'Close file window', exact: true });
    await expect(close).toBeFocused();
    await expect(close).toHaveText('');
    await expect(dialog.getByRole('button', { name: 'Close preview' })).toHaveCount(0);
    const download = dialog.getByRole('button', { name: 'Download file' });
    const action = (await download.boundingBox())!;
    expect(action.x + action.width).toBeLessThan((await close.boundingBox())!.x);
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(dialog.locator('.file-preview-mobile-header-actions')).toHaveCount(0);
    await close.click();
    await expect(dialog).toBeHidden();
    await page.setViewportSize(desktop);
  } finally {
    release.resolve();
  }
  await page.route('**/conversations/conversation-1/files/clip/metadata', (route) =>
    route.fulfill({ status: 404, json: { error: { code: 'CONVERSATION_FILE_NOT_FOUND' } } })
  );
  await chip.click();
  await expect(page.getByText('File has expired', { exact: true })).toBeVisible();
});
for (const [timing, panel] of [
  ['before', false],
  ['after', false],
  ['before', true]
] as const) {
  test(`Hosted native photo picker in ${panel ? 'files' : 'composer'} returns ${timing} foreground Watch recovery`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 420, height: 900 });
    const { uploads, order } = await installConversationFileRelay(page);
    const photo = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const cancelCamera = !panel && timing === 'after';
    if (cancelCamera) {
      await page.addInitScript(() => {
        Object.defineProperty(HTMLInputElement.prototype, 'capture', {
          configurable: true,
          value: ''
        });
      });
    }
    await openHostedSend(page);
    if (panel) await page.locator('[aria-controls="conversation-aside"]').click();
    const button = page.locator(panel ? '.files-drop-target' : '.mar-composer-attachment');
    if (cancelCamera) {
      await button.click();
      const opened = page.waitForEvent('filechooser');
      await page.getByRole('menuitem', { name: 'Take photo' }).click();
      const camera = await opened;
      expect(camera.isMultiple()).toBe(false);
      expect(await camera.element().getAttribute('capture')).toBe('environment');
      await camera.element().dispatchEvent('cancel', { bubbles: true });
      await expect(page.locator('.conversation-attachments')).toHaveCount(0);
      expect(uploads.size).toBe(0);
    }
    if (!panel) await button.click();
    const [picker] = await Promise.all([
      page.waitForEvent('filechooser'),
      panel ? button.click() : page.getByRole('menuitem', { name: 'Photos' }).click()
    ]);
    if (!panel) {
      expect(picker.isMultiple()).toBe(true);
      expect(await picker.element().getAttribute('capture')).toBeNull();
      expect(await picker.element().getAttribute('accept')).toBe('image/*');
    }
    const choose = () =>
      picker.setFiles({ name: 'photo.png', mimeType: 'image/png', buffer: photo });
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(button).toBeDisabled();
    if (timing === 'before') await choose();
    expect(uploads.size).toBe(0);
    await page.evaluate(() => {
      Reflect.deleteProperty(document, 'visibilityState');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(button).toBeEnabled();
    if (timing === 'after') await choose();
    if (panel)
      await expect(page.locator('.file-open').filter({ hasText: 'photo.png' })).toBeVisible();
    else await expect(page.locator('.conversation-attachments')).toContainText('Uploaded');
    expect(order).toEqual(['fin:upload-1', 'complete:upload-1']);
    expect(uploads.size).toBe(1);
    const receipt = uploads.get('upload-1')!;
    expect(receipt.name).toBe('photo.png');
    expect(receipt.purpose).toBe(panel ? 'CONVERSATION_FILE' : 'MESSAGE_ATTACHMENT');
    expect(Buffer.concat(receipt.parts)).toEqual(photo);
  });
}
for (const [width, theme] of [
  [1280, 'dark'],
  [320, 'daylight']
] as const) {
  test(`Hosted offline attachment keeps both actions aligned at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await openHostedSend(page, { theme });
    await page.evaluate(async (path) => {
      const { localePreferenceService } = await import(path);
      localePreferenceService().setLocale('zh-CN');
    }, '/packages/web-core/src/service/locale-preference-service.ts');
    await page.route('**/uploads/preflight', (route) =>
      route.fulfill({
        status: 503,
        json: {
          error: {
            code: 'NODE_OFFLINE',
            message: 'Node is offline.',
            requestId: 'attachment-offline'
          }
        }
      })
    );
    await page.locator('.conversation-file-input').setInputFiles({
      name: 'image.png',
      mimeType: 'image/png',
      buffer: await readFile('packages/web-core/src/assets/logo-icon.png')
    });
    const row = page.locator('.conversation-attachments li');
    const error = row.getByRole('alert');
    await expect(error).toHaveText('上传失败');
    await expect(error).toHaveAccessibleDescription('节点离线');
    const retry = row.getByRole('button', { name: '重新上传附件“image.png”' });
    const remove = row.locator('.composer-attachment-remove');
    const name = (await row.locator('.attachment-name').boundingBox())!;
    const status = (await error.boundingBox())!;
    const retryBox = (await retry.boundingBox())!;
    const removeBox = (await remove.boundingBox())!;
    expect(status.x).toBe(name.x);
    expect(status.y).toBeGreaterThanOrEqual(name.y + name.height);
    expect(retryBox.y).toBe(removeBox.y);
    expect(retryBox.width).toBe(removeBox.width);
    expect(retryBox.height).toBe(removeBox.height);
    expect(retryBox.x + retryBox.width).toBeLessThanOrEqual(removeBox.x);
    for (const action of [retry, remove]) {
      await expect(action).toHaveCSS('width', '24px');
      await expect(action.locator('svg')).toHaveCSS('width', '14px');
    }
    expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page
      .locator('.composer')
      .screenshot({ path: testInfo.outputPath('offline-attachment.png') });
    const detail = 'Upload rejected: ' + 'X'.repeat(400);
    await page.route('**/uploads/preflight', (route) =>
      route.fulfill({
        status: 400,
        json: {
          error: { code: 'UPLOAD_REJECTED', message: detail, requestId: 'attachment-rejected' }
        }
      })
    );
    await retry.click();
    await expect(error).toHaveAccessibleDescription(detail);
    await expect(error).toHaveText('上传失败');
    await expect(retry).toBeInViewport({ ratio: 1 });
    await expect(remove).toBeInViewport({ ratio: 1 });
    await remove.click();
    await expect(row).toHaveCount(0);
  });
}
test('Hosted cancelled attachment keeps text unsent until explicit retry succeeds', async ({
  page
}) => {
  const relay = await installConversationFileRelay(page);
  const f = await openHostedSend(page);
  const ids: string[] = [];
  await page.route('**/conversations/conversation-1/uploads', async (route) => {
    const { name, size, mimeType, clientRequestId } = route.request().postDataJSON();
    ids.push(clientRequestId);
    if (ids.length > 1) return route.fallback();
    return route.fulfill({
      json: {
        upload: {
          uploadId: 'cancelled',
          conversationId: 'conversation-1',
          name,
          size,
          mimeType,
          receivedBytes: 0,
          status: 'CANCELLED'
        }
      }
    });
  });
  await f.input.fill('Read the attachment');
  await page
    .locator('.conversation-file-input')
    .setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') });
  const row = page.locator('.conversation-attachments li');
  await expect(row.getByRole('alert')).toHaveText('Upload failed');
  await expect(row.getByRole('alert')).toHaveAccessibleDescription('The upload was cancelled.');
  await expect(f.send).toBeDisabled();
  await f.input.press('Enter');
  await expect(f.input).toHaveValue('Read the attachment');
  await row.getByRole('button', { name: /Upload attachment .*draft.txt.* again/ }).click();
  await expect(row).toContainText('Uploaded');
  await expect(f.send).toBeEnabled();
  expect(new Set(ids).size).toBe(2);
  expect(relay.order).toEqual(['fin:upload-1', 'complete:upload-1']);
  expect(f.requests).toHaveLength(0);
});
test('Hosted BMP preview follows conversion during preflight and is released on removal', async ({
  page
}) => {
  await openHostedSend(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  await page.route('**/uploads/preflight', async (route) => {
    started.push(route.request().postDataJSON().files[0].name);
    await gate;
    await route.fulfill({ json: { files: [{ name: 'pixel.png', status: 'READY' }] } });
  });
  const row = page.locator('.conversation-attachments li');
  try {
    // One green pixel, 24-bit BMP without a recognized MIME type.
    await page.locator('.conversation-file-input').setInputFiles({
      name: 'pixel.bmp',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from(
        'Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAP8AAA==',
        'base64'
      )
    });
    await expect.poll(() => started).toEqual(['pixel.png']);
    await expect(row.locator('.attachment-name')).toHaveText('pixel.png');
    const preview = row.locator('.composer-attachment-preview img');
    await expect(preview).toBeVisible();
    const url = await preview.evaluate((image: HTMLImageElement) => image.src);
    expect(await page.evaluate(async (src) => (await (await fetch(src)).blob()).type, url)).toBe(
      'image/png'
    );
    await row.locator('.composer-attachment-remove').click();
    await expect(row).toHaveCount(0);
    expect(
      await page.evaluate(
        (src) =>
          fetch(src).then(
            () => false,
            () => true
          ),
        url
      )
    ).toBe(true);
  } finally {
    release();
  }
});
test('Related files center first read and retry, then refresh an empty result in place', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  let reads = 0;
  await page.route('**/conversations/conversation-1/files?*', async (route) => {
    const index = reads++;
    await gates[index]?.promise;
    if (index < 2) return route.fulfill({ status: 500, json: {} });
    await route.fulfill({ json: { directories: index === 2 ? [] : ['reports'], files: [] } });
  });
  try {
    await openHostedSend(page, { paged: true });
    const panel = page.locator('.files-list');
    const ring = panel.locator('.mar-read-loading-indicator');
    async function centered(item: typeof ring) {
      await expect(item).toBeVisible();
      await expect
        .poll(() =>
          item.evaluate((el) => {
            const box = el.getBoundingClientRect();
            const area = el.closest('.files-list')!.getBoundingClientRect();
            return Math.max(
              Math.abs(box.x + box.width / 2 - area.x - area.width / 2),
              Math.abs(box.y + box.height / 2 - area.y - area.height / 2)
            );
          })
        )
        .toBeLessThan(2);
    }
    await centered(ring);
    await expect(panel).toHaveText('');
    gates[0]!.resolve();
    const retry = panel.getByRole('button', { name: /retry/i });
    await centered(retry);
    const refresh = page.getByRole('button', { name: 'Refresh files' });
    await refresh.click();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    await expect(panel).toHaveText('');
    await expect(ring).toHaveCount(0);
    gates[1]!.resolve();
    await centered(retry);
    await retry.click();
    await centered(ring);
    await expect(panel.locator('button[aria-busy=true]')).toBeFocused();
    gates[2]!.resolve();
    await expect(panel).toHaveText('No files');
    await refresh.click();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    await expect(panel).toHaveText('No files');
    await expect(ring).toHaveCount(0);
    gates[3]!.resolve();
    await expect(panel.getByText('reports')).toBeVisible();
  } finally {
    for (const gate of gates) gate.resolve();
  }
});
test('Related files fetch the mobile root only when the panel opens', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const reads: string[] = [];
  await page.route('**/conversations/conversation-1/files?*', (route) => {
    reads.push(new URL(route.request().url()).searchParams.get('path')!);
    return route.fulfill({ json: { directories: ['reports'], files: [] } });
  });
  const chat = await openHostedSend(page, { paged: true });
  await expect(chat.input).toBeVisible();
  expect(reads).toEqual([]);
  await page.goto(page.url() + '&files-open=1');
  await expect(page.locator('.files-list .file-directory')).toBeVisible();
  expect(reads).toEqual(['']);
});
