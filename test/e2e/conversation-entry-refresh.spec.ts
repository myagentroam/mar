import { grantClipboardPermissions, readCopiedText } from './support/clipboard.js';
import { downloadTest } from './support/file-download-test.js';
import { previewFiles } from './support/conversation-preview.js';
import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import {
  conversationSummarySchema,
  conversationSnapshotSchema,
  type ConversationSnapshot
} from '../../packages/protocol/src/index.js';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { encodeUploadOffset } from '../../packages/protocol/src/file-upload-stream.js';
import { NodeStreamMux } from '../../packages/protocol/src/node-stream-mux.js';

test.beforeEach(async ({ page }) => {
  await page.route(/\/api\/conversation-projects(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } })
  );
});
import { encodeNodeRelayHandshake } from '../../packages/protocol/src/node-stream-wire.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/web-core/src/view/conversation/ConversationMessageComposer.vue
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;

async function expectHostedReadRing(ring: ReturnType<Page['locator']>, sizeRem = 0.875) {
  await expect(ring).toBeVisible();
  const [width, height] = await ring.evaluate((element) => {
    const { width, height } = getComputedStyle(element);
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    return [parseFloat(width) / rem, parseFloat(height) / rem];
  });
  expect(width).toBeCloseTo(sizeRem);
  expect(height).toBeCloseTo(sizeRem);
}
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/conversation-entry.html',
    'test/e2e/support/visual-alignment.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});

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

const template = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'First template',
  description: '',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1,
  updatedAt: 1
};
const alternate = { ...template, id: 'template-2', name: 'Second template' };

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
    const row = page.getByRole('button', { name: new RegExp(`Conversation ${index + 1}`) });
    await expect(row).toBeVisible();
    const marker = row.locator('.history-run-indicator');
    if (state.color) {
      await expect(marker.locator('i')).toHaveCSS('background-color', state.color);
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

const entryModel = (id: string) => ({
  id,
  name: id === 'model-1' ? 'Model One' : 'Model Two',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  modelId: id,
  contextWindowTokens: 100000,
  maxOutputTokens: 8192,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  defaultReasoningEffort: 'high',
  titleGeneration: false,
  codeMode: false,
  conversationModel: true,
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true,
  sortOrder: 0
});
const models = [entryModel('model-1'), entryModel('model-2')] as const;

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

async function openEntry(
  page: Page,
  templateName = template.name,
  theme = 'dark',
  availableModels = models
) {
  const state = { failCatalog: false, modelAvailable: true, alternateAvailable: false };
  const creations: Array<{
    templateId: string;
    modelId: string;
    clientRequestId: string;
    secretDraftId: string;
  }> = [];
  let catalogReads = 0;
  let modelReads = 0;
  await page.route('**/api/conversation-templates', async (route) => {
    catalogReads += 1;
    await route.fulfill({
      status: state.failCatalog ? 503 : 200,
      json: state.failCatalog
        ? { error: 'CATALOG_UNAVAILABLE' }
        : {
            templates: state.alternateAvailable
              ? [{ ...template, name: templateName }, alternate]
              : [{ ...template, name: templateName }]
          }
    });
  });
  await page.route('**/conversation-templates/*/model-options', async (route) => {
    modelReads += 1;
    await route.fulfill({
      json: {
        models: state.modelAvailable ? availableModels : [availableModels[0]],
        defaultModelId: 'model-1'
      }
    });
  });
  await page.route('**/api/nodes/node-1/conversations', async (route) => {
    creations.push(route.request().postDataJSON() as (typeof creations)[number]);
    // Unknown create result deliberately stops before Watch/upload/send; no backend is started.
    await route.abort('failed');
  });
  await page.goto(`${fixture.url}conversation-entry.html?theme=${theme}`);
  const modelControl = page.locator('.conversation-model-slot .mar-ui-select__trigger');
  await expect(modelControl).toHaveText(availableModels[0].name + ' High');
  await modelControl.click();
  await page.getByRole('option', { name: availableModels[1].name, exact: true }).click();
  await expect(modelControl).toHaveText(availableModels[1].name + ' High');
  return {
    state,
    creations,
    modelControl,
    catalogReads: () => catalogReads,
    modelReads: () => modelReads
  };
}

async function refreshCatalog(page: Page, f: Awaited<ReturnType<typeof openEntry>>) {
  const reads = f.catalogReads();
  const modelReads = f.modelReads();
  const trigger = page.locator('.conversation-template-trigger');
  await trigger.click();
  await expect.poll(f.catalogReads).toBe(reads + 1);
  await expect(trigger).not.toHaveAttribute('aria-busy', 'true');
  if (!f.state.failCatalog) await expect.poll(f.modelReads).toBe(modelReads + 1);
  await expect(f.modelControl).not.toHaveAttribute('aria-busy', 'true');
}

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

async function sendDraft(page: Page, f: Awaited<ReturnType<typeof openEntry>>) {
  await page.keyboard.press('Escape');
  await page.locator('.conversation-create-panel textarea').fill('Use the selected model');
  const count = f.creations.length;
  await page.locator('.conversation-send-button').click();
  await expect.poll(() => f.creations.length).toBe(count + 1);
  await expect(page.locator('.conversation-send-button')).toBeEnabled();
}

function conversationHistoryTurn(
  sessionId: string,
  message: string
): ConversationSnapshot['turns'][number] {
  return {
    id: 'turn-1',
    sessionId,
    runId: null,
    userItemId: 'user-1',
    status: 'SUCCEEDED',
    model: null,
    effort: null,
    access: null,
    startedAt: 1,
    completedAt: 1,
    items: [
      {
        id: 'user-1',
        sessionId,
        turnId: 'turn-1',
        runId: null,
        parentItemId: null,
        sourceSequence: null,
        revision: 1,
        status: 'COMPLETED',
        startedAt: 1,
        completedAt: 1,
        kind: 'user_message',
        payload: { clientMessageId: null, text: message, delivery: 'ACCEPTED', contexts: [] }
      }
    ]
  };
}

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
    expect(external.url()).toBe(address);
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
        toggleSize: getComputedStyle(button).fontSize,
        timeSize: getComputedStyle(item.querySelector('.conversation-message-time')!).fontSize,
        smaller:
          parseFloat(getComputedStyle(button).fontSize) <
          parseFloat(getComputedStyle(text).fontSize)
      };
    });
    expect(Math.abs(layout.offset)).toBeLessThan(1);
    expect(layout.smaller).toBe(true);
    expect(layout.toggleSize).toBe(layout.timeSize);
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

test('Cached chat keeps expanded files and local recall until Watch and replacement pages arrive', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route('**/api/conversation-templates', (route) =>
    route.fulfill({ json: { templates: [template] } })
  );
  await page.route('**/conversation-templates/*/model-options', (route) =>
    route.fulfill({ json: { models, defaultModelId: 'model-1' } })
  );
  let resumeWatch!: () => void;
  let resumeFiles!: () => void;
  const pendingWatch = new Promise<void>((resolve) => {
    resumeWatch = resolve;
  });
  const pendingFiles = new Promise<void>((resolve) => {
    resumeFiles = resolve;
  });
  const reads: string[] = [];
  await page.route('**/conversations/conversation-1/files?*', async (route) => {
    const path = new URL(route.request().url()).searchParams.get('path')!;
    reads.push(path);
    const replacing = reads.length > 2;
    if (replacing && path) await pendingFiles;
    await route.fulfill({
      json: {
        directories: path
          ? [replacing ? 'reports/new' : 'reports/old']
          : replacing
            ? ['reports', 'added']
            : ['reports'],
        files: []
      }
    });
  });
  const chat = await openHostedSend(page, { paged: true });
  const panel = page.locator('.files-list');
  await panel.getByText('reports', { exact: true }).click();
  await expect(panel.getByText('old', { exact: true })).toBeVisible();
  await chat.input.fill('local history');
  await chat.send.click();
  await expect.poll(() => chat.requests.length).toBe(1);
  chat.reply();
  await expect(chat.input).toHaveValue('');
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(page.locator('.conversation-entry-page textarea')).toBeVisible();
  await expect(panel.getByText('old', { exact: true })).toHaveCount(0);
  await page.route('**/conversations/conversation-1/watch', async (route) => {
    if (route.request().method() === 'POST') await pendingWatch;
    await route.fallback();
  });
  try {
    await page.getByRole('button', { name: /Existing conversation/ }).click();
    await expect(chat.input).toBeEditable();
    await chat.input.press('Alt+ArrowUp');
    await expect(chat.input).toHaveValue('local history');
    await expect(chat.send).toBeDisabled();
    await expect(panel.getByText('old', { exact: true })).toBeVisible();
    expect(reads).toEqual(['', 'reports']);
    resumeWatch();
    await expect.poll(() => reads).toEqual(['', 'reports', '', 'reports']);
    await expect(panel.getByText('old', { exact: true })).toBeVisible();
    await expect(panel.getByText('added', { exact: true })).toHaveCount(0);
    await expect(panel.locator('[data-mar-icon="loading-action"]')).toHaveCount(0);
  } finally {
    resumeWatch();
    resumeFiles();
  }
  await expect(panel.getByText('new', { exact: true })).toBeVisible();
  await expect(panel.getByText('added', { exact: true })).toBeVisible();
  await expect(panel.getByText('old', { exact: true })).toHaveCount(0);
  expect(chat.requests).toHaveLength(1);
});

for (const conflict of [false, true]) {
  test(`Related files keep foreground pagination while an expanded branch refreshes${conflict ? ' with an expired cursor' : ''}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let roots = 0;
    let branches = 0;
    const cursors: string[] = [];
    await page.route('**/conversations/conversation-1/files?*', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const cursor = query.get('cursor');
      if (cursor) {
        cursors.push(cursor);
        if (conflict && (cursor === 'old' || cursor === 'later'))
          return route.fulfill({
            status: 409,
            json: { error: { code: 'CONVERSATION_FILE_CONFLICT' } }
          });
        return route.fulfill({
          json: {
            directories: ['extra-' + cursor],
            files: [],
            nextCursor: cursor === 'retry' ? 'final' : cursor === 'new' ? 'later' : undefined
          }
        });
      }
      if (!query.get('path'))
        return route.fulfill({
          json: {
            directories: ['reports'],
            files: [],
            nextCursor: ++roots === 1 ? 'old' : roots === 2 ? 'new' : 'retry'
          }
        });
      if (++branches === 2) await waiting;
      await route.fulfill({ json: { directories: ['reports/child-' + branches], files: [] } });
    });
    const chat = await openHostedSend(page, { paged: true });
    const panel = page.locator('.files-list');
    await panel.getByText('reports', { exact: true }).click();
    await expect(panel.getByText('child-1')).toBeVisible();
    try {
      await chat.emit({ kind: 'files', files: [], error: null });
      await expect.poll(() => branches).toBe(2);
      const oldPage = page.waitForResponse(
        (response) => new URL(response.url()).searchParams.get('cursor') === 'old'
      );
      await panel.getByRole('button', { name: 'Load more' }).click();
      expect((await oldPage).status()).toBe(conflict ? 409 : 200);
      if (!conflict) await expect(panel.getByText('extra-old')).toBeVisible();
    } finally {
      release();
    }
    await expect(panel.getByText('child-2')).toBeVisible();
    await expect(panel.getByText('extra-new')).toBeVisible();
    await expect(panel.getByText('extra-old')).toHaveCount(0);
    expect(cursors).toEqual(['old', 'new']);
    expect(roots).toBe(2);
    expect(branches).toBe(2);
    if (conflict) {
      // Once publication finishes, a conflict still needs an actionable inline retry.
      await panel.getByRole('button', { name: 'Load more' }).click();
      await expect(panel.getByRole('button', { name: /retry/i })).toBeVisible();
      await expect(panel.getByText('extra-new')).toBeVisible();
      expect(cursors).toEqual(['old', 'new', 'later']);
      await panel.getByRole('button', { name: /retry/i }).click();
      await expect(panel.getByText('extra-final')).toBeVisible();
      expect(cursors).toEqual(['old', 'new', 'later', 'retry', 'final']);
    }
  });
}

test('Related files retry a stale folder cursor without reloading the root', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let roots = 0;
  let folders = 0;
  const cursors: string[] = [];
  await page.route('**/conversations/conversation-1/files?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (!query.get('path')) {
      roots++;
      return route.fulfill({ json: { directories: ['reports'], files: [] } });
    }
    const cursor = query.get('cursor');
    if (!cursor)
      return route.fulfill({
        json: {
          directories: ['reports/first'],
          files: [],
          nextCursor: ++folders === 1 ? 'old' : 'new'
        }
      });
    cursors.push(cursor);
    if (cursor === 'old')
      return route.fulfill({
        status: 409,
        json: { error: { code: 'CONVERSATION_FILE_CONFLICT' } }
      });
    return route.fulfill({ json: { directories: ['reports/second'], files: [] } });
  });
  await openHostedSend(page, { paged: true });
  const panel = page.locator('.files-list');
  await panel.getByText('reports', { exact: true }).click();
  await panel.getByRole('button', { name: 'Load more' }).click();
  await panel.getByRole('button', { name: /retry/i }).click();
  await expect(panel.getByText('second')).toBeVisible();
  await expect(panel.getByText('first')).toBeVisible();
  expect(cursors).toEqual(['old', 'new']);
  expect(roots).toBe(1);
});

for (const retry of [false, true]) {
  test(`Related files replay interrupted pagination with the new publication cursor${retry ? ' after a failed replay' : ''}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cursors: string[] = [];
    let roots = 0;
    await page.route('**/conversations/conversation-1/files?*', async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      if (!cursor) {
        const initial = ++roots === 1;
        return route.fulfill({
          json: {
            directories: initial ? ['original'] : ['original', 'added'],
            files: [],
            nextCursor: initial ? 'old' : retry && roots === 2 ? 'failed' : 'new'
          }
        });
      }
      cursors.push(cursor);
      if (cursor === 'old') await pending;
      if (cursor === 'failed') return route.fulfill({ status: 500, json: {} });
      await route.fulfill({
        json: {
          directories: ['extra-' + cursor],
          files: [],
          nextCursor: cursor === 'new' ? 'later' : undefined
        }
      });
    });
    const chat = await openHostedSend(page, { paged: true });
    const panel = page.locator('.files-list');
    const more = panel.getByRole('button', { name: 'Load more' });
    try {
      await more.click();
      await expect.poll(() => cursors).toEqual(['old']);
      await chat.emit({ kind: 'files', files: [], error: null });
      if (retry) {
        const retryButton = panel.getByRole('button', { name: /retry/i });
        await expect(retryButton).toBeVisible();
        await expect(panel.getByText('original')).toBeVisible();
        await expect(panel.getByText('added')).toHaveCount(0);
        await retryButton.click();
      }
      await expect(panel.getByText('extra-new')).toBeVisible();
      await expect(panel.getByText('added')).toBeVisible();
      expect(cursors).toEqual(retry ? ['old', 'failed', 'new'] : ['old', 'new']);
    } finally {
      release();
    }
    await more.click();
    await expect(panel.getByText('extra-later')).toBeVisible();
    await expect(panel.getByText('extra-old')).toHaveCount(0);
    expect(cursors).toEqual(retry ? ['old', 'failed', 'new', 'later'] : ['old', 'new', 'later']);
  });
}

test('Related files do not turn automatic range recovery into a new pagination request', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const cursors: string[] = [];
  let publication = 0;
  await page.route('**/conversations/conversation-1/files?*', (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (cursor) {
      cursors.push(cursor);
      return route.fulfill({ json: { directories: ['extra-' + cursor], files: [] } });
    }
    publication++;
    return route.fulfill({
      json: {
        directories: publication === 2 ? ['short'] : ['first', 'second'],
        files: [],
        nextCursor: 'page-' + publication
      }
    });
  });
  const chat = await openHostedSend(page, { paged: true });
  const panel = page.locator('.files-list');
  await expect(panel.getByText('second')).toBeVisible();
  await chat.emit({ kind: 'files', files: [], error: null });
  await expect(panel.getByText('extra-page-2')).toBeVisible();
  await chat.emit({ kind: 'files', files: [], error: null });
  await expect(panel.getByText('second')).toBeVisible();
  expect(cursors).toEqual(['page-2']);
  await expect(panel.getByRole('button', { name: 'Load more' })).toBeVisible();
});

test('Related files fetch one visible directory page, retry inline and refresh expanded paths', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const reads: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let removed = false;
  const deletes: unknown[] = [];
  await page.route('**/conversations/conversation-1/directories', async (route) => {
    expect(route.request().method()).toBe('DELETE');
    deletes.push(route.request().postDataJSON());
    removed = true;
    await route.fulfill({ json: { deletedPath: 'reports' } });
  });
  let failRefresh = true;
  let finishRefresh!: () => void;
  const refreshing = new Promise<void>((resolve) => {
    finishRefresh = resolve;
  });
  const file = (name: string) => ({
    id: name.replaceAll('/', '-'),
    deleteRevision: 'rev-1',
    conversationId: 'conversation-1',
    category: 'FILE',
    relativePath: 'reports/' + name,
    displayName: name.split('/').at(-1),
    mimeType: 'text/plain',
    size: 1,
    createdAt: 1,
    updatedAt: 1
  });
  await page.route('**/conversations/conversation-1/files?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const path = params.get('path')!;
    if (params.get('view') === 'branch') throw new Error('Unexpected folder enumeration');
    reads.push(path);
    if (params.get('refresh') === '1') {
      await refreshing;
      if (failRefresh) {
        failRefresh = false;
        return route.fulfill({ status: 500, json: {} });
      }
    }
    if (!path)
      return route.fulfill({
        json: {
          directoryRevision: 'dir-rev',
          directories: removed ? ['closed'] : ['reports', 'closed'],
          files: []
        }
      });
    if (path === 'closed')
      return route.fulfill({ json: { directories: ['closed/legacy'], files: [] } });
    if (reads.length === 2) {
      await pending;
      return route.fulfill({ status: 500, json: {} });
    }
    if (params.get('cursor') === 'more')
      return route.fulfill({ json: { files: [file('last.txt')] } });
    return route.fulfill({ json: { files: [file('first.txt')], nextCursor: 'more' } });
  });
  const chat = await openHostedSend(page, { paged: true });
  const panel = page.locator('.files-list');
  const folder = panel.locator('.file-directory').filter({ hasText: 'reports' });
  await expect(folder).toBeVisible();
  expect(reads).toEqual(['']);
  await panel.getByRole('button', { name: 'Delete folder “reports”' }).click();
  const dialog = page.locator('.mar-message-box');
  await expect(dialog).toContainText('“reports”');
  await expect(dialog).not.toContainText('Files to delete');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(deletes).toEqual([]);
  expect(reads).toEqual(['']);
  await folder.click();
  try {
    const spinner = folder.locator('[data-mar-icon="loading-action"]');
    await expect(spinner).toBeVisible();
    await expect
      .poll(() => spinner.evaluate((el) => el.getAnimations({ subtree: true }).length))
      .toBeGreaterThan(0);
    expect(reads).toEqual(['', 'reports']);
  } finally {
    release();
  }
  await panel.getByRole('button', { name: /retry/i }).click();
  await expect(panel.getByText('first.txt')).toBeVisible();
  await panel.getByRole('button', { name: 'Load more' }).click();
  await expect(panel.getByText('last.txt')).toBeVisible();
  await folder.click();
  await folder.click();
  await expect(panel.getByText('first.txt')).toBeVisible();
  expect(reads).toEqual(['', 'reports', 'reports', 'reports']);
  await chat.emit({ kind: 'files', files: [], error: null });
  await expect.poll(() => reads.slice(4)).toEqual(['', 'reports', 'reports']);
  await expect(panel.getByText('last.txt')).toBeVisible();
  await expect(panel.getByText('first.txt')).toBeVisible();
  const refresh = page.getByRole('button', { name: 'Refresh files' });
  await refresh.click();
  try {
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    await expect(
      panel.locator('[role=status], .mar-busy-indicator, [data-mar-icon=loading-action]')
    ).toHaveCount(0);
    await expect(panel.getByText('first.txt')).toBeVisible();
  } finally {
    finishRefresh();
  }
  const retry = panel.getByRole('button', { name: /retry/i });
  await expect(retry).toBeVisible();
  await expect(panel.getByText('first.txt')).toBeVisible();
  await retry.click();
  await expect.poll(() => reads.slice(7)).toEqual(['', '', 'reports', 'reports']);
  await expect(panel.getByText('last.txt')).toBeVisible();
  await expect(panel.getByText('first.txt')).toBeVisible();
  await panel.getByRole('button', { name: 'Delete folder “reports”' }).click();
  await dialog.getByRole('button', { name: 'Delete folder', exact: true }).click();
  await expect(folder).toHaveCount(0);
  expect(deletes).toEqual([{ path: 'reports', expectedRevision: 'dir-rev' }]);
  await panel.getByRole('button', { name: 'Expand folder “closed”' }).click();
  await expect(panel.getByRole('button', { name: 'Delete folder “closed/legacy”' })).toBeDisabled();
});

async function openHostedSend(
  page: Page,
  {
    theme = 'dark',
    paged = false,
    previewFiles,
    historyVersion,
    historyTurns = []
  }: {
    theme?: string;
    paged?: boolean;
    previewFiles?: ConversationSnapshot['files'];
    historyVersion?: string;
    historyTurns?: ConversationSnapshot['turns'];
  } = {}
) {
  const snapshot = conversationSnapshotSchema.parse({
    conversation: {
      id: 'conversation-1',
      nodeId: 'node-1',
      sessionId: 'session-1',
      templateId: template.id,
      templateName: template.name,
      activeVersionId: 'version-1',
      title: 'Existing conversation',
      titleSource: 'CUSTOM' as const,
      pinnedAt: null,
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
      projectId: null,
      directoryVersion: 1
    },
    template,
    run: null,
    turns: historyTurns,
    historyVersion,
    ...(paged ? { fileListing: 'paged' } : {}),
    historyNextCursor: null,
    files: previewFiles ?? [],
    models,
    error: null,
    snapshotSequence: 1
  });
  const requests: { prompt: string; clientMessageId: string }[] = [];
  const replies: ((failure: boolean | 'cancelled') => void)[] = [];
  const run = {
    id: 'run-1',
    status: 'RUNNING',
    startedAt: Date.now() - 5_000,
    completedAt: null
  } as const;
  let watchId: string;
  let sequence = 1;
  await page.route('**/api/hosted-template-fixture/current', (route) =>
    route.fulfill({ json: snapshot })
  );
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    route.fulfill({ json: makeConversationDirectoryPage([snapshot.conversation]) })
  );
  await page.route('**/conversations/conversation-1/watch', (route) => {
    if (route.request().method() === 'DELETE') return route.fulfill({ json: {} });
    watchId = route.request().postDataJSON().watchId;
    return route.fulfill({
      json: {
        accepted: true,
        watchId,
        nodeGeneration: 'fixture-generation',
        expiresAt: Date.now() + 30_000
      }
    });
  });
  await page.route('**/conversations/conversation-1/messages', async (route) => {
    requests.push(route.request().postDataJSON());
    const failure = await new Promise<boolean | 'cancelled'>((resolve) => replies.push(resolve));
    if (failure) {
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code:
              failure === 'cancelled' ? 'CONVERSATION_START_CANCELLED' : 'CONVERSATION_RUN_ACTIVE'
          }
        }
      });
    }
    return route.fulfill({ json: { conversation: snapshot.conversation, run } });
  });

  await page.goto(
    `${fixture.url}conversation-entry.html?existing=1&workspace-page=1&watch-events=1&theme=${theme}`
  );
  const composer = page.locator('form.composer-host');
  const input = composer.locator('textarea');
  const send = composer.locator('.conversation-send-button');
  const working = composer.locator('.composer-working');
  const sending = working.getByText('Sending…', { exact: true });
  const elapsed = composer.locator('.composer-elapsed');
  const prompt = 'Display this only from Hosted Watch.';
  const message = page.locator('.conversation-timeline-scroll').getByText(prompt, { exact: true });

  async function emit(payload: object) {
    await page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('fixture-hosted-watch', { detail })),
      {
        type: 'watch.conversation.event',
        workbenchConnectionId: 'fixture-connection',
        watchId,
        nodeGeneration: 'fixture-generation',
        nodeId: snapshot.conversation.nodeId,
        conversationId: snapshot.conversation.id,
        event: {
          sequence: ++sequence,
          category: 'conversation',
          payload: { conversationId: snapshot.conversation.id, ...payload }
        }
      }
    );
  }

  async function emitRun(status: 'RUNNING' | 'CANCELLING' | 'SUCCEEDED' = 'RUNNING') {
    const { clientMessageId } = requests.at(-1)!;
    await emit({
      kind: 'run',
      run: { ...run, status, completedAt: status === 'SUCCEEDED' ? Date.now() : null }
    });
    if (status === 'RUNNING')
      await emit({
        kind: 'runtime',
        runtimeEvent: {
          kind: 'ITEM',
          executionId: run.id,
          turnId: 'turn-1',
          sequence: 1,
          createdAt: run.startedAt,
          payload: {
            item: {
              itemId: 'user-1',
              kind: 'user_message',
              status: 'COMPLETED',
              payload: { clientMessageId, text: prompt, contexts: [], delivery: 'ACCEPTED' }
            }
          }
        }
      });
  }
  const emitActivity = (status: 'RUNNING' | 'CANCELLING' | 'IDLE', version: number) =>
    page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('fixture-hosted-watch', { detail })),
      {
        type: 'conversation.activity',
        nodeId: snapshot.conversation.nodeId,
        conversationId: snapshot.conversation.id,
        activity: { status, version, updatedAt: version }
      }
    );
  return {
    composer,
    input,
    send,
    sending,
    working,
    elapsed,
    prompt,
    message,
    requests,
    emit,
    snapshot,
    run,
    settle(
      turns: ConversationSnapshot['turns'],
      update: Pick<ConversationSnapshot, 'historyVersion' | 'pruned'> = {}
    ) {
      return page.evaluate(
        (detail) => window.dispatchEvent(new CustomEvent('fixture-hosted-watch', { detail })),
        {
          type: 'watch.conversation.snapshot',
          workbenchConnectionId: 'fixture-connection',
          watchId,
          nodeGeneration: 'fixture-generation',
          nodeId: snapshot.conversation.nodeId,
          conversationId: snapshot.conversation.id,
          snapshotSequence: 2,
          expiresAt: Date.now() + 30_000,
          payload: { ...snapshot, ...update, turns, snapshotSequence: sequence }
        }
      );
    },
    emitRun,
    emitActivity,
    reply(failure: boolean | 'cancelled' = false) {
      const resolve = replies.shift();
      if (resolve === undefined) throw new Error('No pending Hosted message POST');
      resolve(failure);
    },
    release() {
      for (const resolve of replies.splice(0)) resolve(false);
    }
  };
}

// @test-covers packages/web-core/src/service/conversation-file-service.ts
test('Hosted completion retains inline files through overlapping file publications', async ({
  page
}) => {
  const reads: string[] = [];
  const lookups: string[] = [];
  await page.route('**/conversations/conversation-1/files?*', (route) => {
    if (new URL(route.request().url()).searchParams.get('view') === 'lookup')
      lookups.push(route.request().url());
    return route.fulfill({ json: { files: [], directories: [] } });
  });
  await page.route('**/conversations/conversation-1/files/content?*', (route) => {
    reads.push(route.request().url());
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>'
    });
  });
  const f = await openHostedSend(page, { paged: true });
  try {
    await f.input.fill(f.prompt);
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    await f.emitRun();
    f.reply();
    const payload = {
      text: 'Report\n\n![](files/chart.svg)',
      format: 'markdown' as const,
      model: null
    };
    await f.emit({
      kind: 'runtime',
      runtimeEvent: {
        kind: 'ITEM',
        executionId: f.run.id,
        turnId: 'turn-1',
        sequence: 2,
        createdAt: Date.now(),
        payload: {
          item: { itemId: 'final-1', kind: 'assistant_message', status: 'IN_PROGRESS', payload }
        }
      }
    });
    const image = page.locator('.agent-markdown img');
    await expect(image).toHaveAttribute('data-image-state', 'ready');
    const original = await image.evaluateHandle((node) => node);
    const publish = () => f.emit({ kind: 'files', files: [], error: null });
    await publish();
    await f.emitRun('SUCCEEDED');
    expect(await original.evaluate((node) => node.isConnected)).toBe(true);
    const turn = conversationHistoryTurn('session-1', f.prompt);
    await f.settle([
      {
        ...turn,
        items: [
          ...turn.items,
          {
            ...turn.items[0]!,
            id: 'final-1',
            kind: 'assistant_message',
            payload: { ...payload, text: payload.text + '\n\nSettled' }
          }
        ]
      }
    ]);
    await expect(page.locator('.agent-markdown')).toContainText('Settled');
    await publish();
    await expect(image).toHaveAttribute('data-image-state', 'ready');
    expect(await original.evaluate((node) => node.isConnected)).toBe(true);
    expect(lookups).toEqual([]);
    expect(reads).toHaveLength(1);
    expect(new URL(reads[0]!).searchParams.get('path')).toBe('files/chart.svg');
  } finally {
    f.release();
  }
});

test('Hosted Composer opens models and recalls only accepted text with right Alt', async ({
  page
}) => {
  const f = await openHostedSend(page);
  await f.input.press('Alt+m');
  await expect(f.composer.locator('.conversation-model-slot [role=combobox]')).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await page.keyboard.press('Escape');
  for (const text of ['first $TOKEN', 'second @report', 'failed']) {
    await f.input.fill(text);
    await f.send.click();
    await expect.poll(() => f.requests.at(-1)?.prompt).toBe(text);
    f.reply(text === 'failed');
    await expect(f.input).toBeEditable();
    await expect(f.input).toHaveValue(text === 'failed' ? text : '');
  }
  await f.input.focus();
  // IME processing can be signaled by the native flag or by the process key alone.
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    await f.input.dispatchEvent('keydown', { key: 'ArrowUp', altKey: true, ...ime });
    await expect(f.input).toHaveValue('failed');
  }
  await page.keyboard.down('AltRight');
  for (const [key, text] of [
    ['ArrowUp', 'second @report'],
    ['ArrowUp', 'first $TOKEN'],
    ['ArrowDown', 'second @report'],
    ['ArrowDown', 'second @report']
  ] as const) {
    await page.keyboard.press(key);
    await expect(f.input).toHaveValue(text);
    await expect(f.composer.getByRole('listbox')).toHaveCount(0);
  }
  await page.keyboard.up('AltRight');
  await f.input.fill('edited');
  await f.input.press('Alt+ArrowUp');
  await expect(f.input).toHaveValue('second @report');
  await f.input.press('Alt+ArrowUp');
  await expect(f.input).toHaveValue('first $TOKEN');
  await f.input.press('End');
  await expect(f.composer.getByRole('listbox')).toBeVisible();
  await f.input.press('Alt+ArrowUp');
  await expect(f.composer.getByRole('listbox')).toBeVisible();
  expect(f.requests).toHaveLength(3);
});

test('Hosted chat drafts survive navigation and reload independently', async ({ page }) => {
  await page.route('**/api/conversation-templates', (route) =>
    route.fulfill({ json: { templates: [template] } })
  );
  await page.route('**/conversation-templates/*/model-options', (route) =>
    route.fulfill({ json: { models, defaultModelId: 'model-1' } })
  );
  const f = await openHostedSend(page);
  const text = '  Notes\nSecond line  ';
  await f.input.fill(text);
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const draft = page.locator('.conversation-entry-page textarea');
  await expect(draft).toHaveValue('');
  await draft.fill(text + 'edited');
  await page.getByRole('button', { name: /Existing conversation/ }).click();
  await expect(f.input).toHaveValue(text);
  await page.reload();
  await expect(f.input).toHaveValue(text);
  await f.send.click();
  await expect.poll(() => f.requests.length).toBe(1);
  f.reply();
  await expect(f.input).toHaveValue('');
  await page.reload();
  await expect(f.input).toHaveValue('');
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(draft).toHaveValue(text + 'edited');
});

test('Hosted timeline shows Running and recovers the final reply without reloading', async ({
  page
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const f = await openHostedSend(page);
  try {
    await f.input.fill(f.prompt);
    const hint = f.composer.locator('.composer-keyboard-hint');
    await expect(hint).toHaveText('Enter to send · Shift/Alt + Enter for a new line');
    await expect(hint).toBeVisible();
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    await f.emitRun();
    f.reply();
    await expect(f.message).toBeVisible();
    await expect(hint).toHaveText('Enter to send · Ctrl + Enter to steer');
    const turn = conversationHistoryTurn('session-1', f.prompt);
    const work = {
      ...turn.items[0]!,
      id: 'reasoning-1',
      kind: 'reasoning' as const,
      processGroup: { id: 'work-1', isStart: true as const },
      payload: { representation: 'summary' as const, sections: [{ index: 0, text: 'Checking' }] }
    };
    await f.emit({
      kind: 'runtime',
      performance: { runId: 'run-1', lastVisibleResponseAt: Date.now() },
      runtimeEvent: {
        kind: 'ITEM',
        executionId: 'run-1',
        turnId: turn.id,
        sequence: 2,
        createdAt: Date.now(),
        payload: {
          item: {
            itemId: work.id,
            kind: work.kind,
            processGroup: work.processGroup,
            payload: work.payload,
            status: 'IN_PROGRESS'
          }
        }
      }
    });
    const heading = page.locator('[data-process-id="work-1"] .process-heading-row');
    await expect(heading.locator('.process-activity-indicator')).toBeVisible();
    await expect(heading.locator('.process-activity-label')).toHaveText('Reasoning');
    const info = heading.locator('.session-performance-info');
    await f.emit({ kind: 'performance', performance: { runId: 'other', latencyMs: 999 } });
    await expect(info).toHaveAttribute('aria-label', /Last Visible Response/u);
    await expect(heading).not.toContainText('999 ms');
    // Hosted searches can remain inside one request until the provider reports final usage.
    await f.emit({ kind: 'performance', performance: { runId: 'run-1', latencyMs: 6460 } });
    await expect(heading).toContainText('Latency: 6.46 s');
    await expect(info).not.toHaveAttribute('aria-label', /TPS:|Input:|Output:|Cache Hit Rate:/u);
    await info.click();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toContainText('Latency: 6.46 s');
    await f.emit({
      kind: 'performance',
      performance: {
        runId: 'run-1',
        usage: { inputTokens: '100', outputTokens: '420', cacheReadTokens: '80' }
      }
    });
    const firstUsage = 'Input: 100 · Output: 420 · Cache Hit Rate: 80.0%';
    await expect(tooltip).toContainText(firstUsage);
    await f.emit({ kind: 'performance', performance: { runId: 'run-1', tokensPerSecond: 42 } });
    await expect(tooltip).toContainText('Latency: 6.46 s · TPS: 42.0');
    await f.emit({ kind: 'performance', performance: { runId: 'run-1', latencyMs: 420 } });
    await expect(heading).toContainText('Latency: 420 ms · TPS: 42.0');
    await expect(info).toHaveAttribute('aria-label', /Last Visible Response/u);
    await expect(tooltip).toContainText(firstUsage);
    await f.emit({
      kind: 'performance',
      performance: {
        runId: 'run-1',
        latencyMs: 420,
        tokensPerSecond: 50,
        usage: { inputTokens: '200', outputTokens: '50', cacheReadTokens: '120' }
      }
    });
    const finalUsage = 'Input: 200 · Output: 50 · Cache Hit Rate: 60.0%';
    await expect(heading).toContainText('Latency: 420 ms · TPS: 50.0');
    await expect(tooltip).toContainText(finalUsage);
    await expect(tooltip).not.toContainText(firstUsage);
    await page.keyboard.press('Escape');
    await f.emitRun('SUCCEEDED');
    await f.settle([
      {
        ...turn,
        items: [
          ...turn.items,
          work,
          {
            ...turn.items[0]!,
            id: 'final-1',
            kind: 'assistant_message',
            payload: { text: 'Recovered reply.', format: 'markdown', model: null }
          }
        ]
      }
    ]);
    await expect(
      page.locator('.conversation-timeline-scroll').getByText('Recovered reply.', { exact: true })
    ).toBeVisible();
    await expect(heading).toBeVisible();
    await expect(heading.locator('.process-activity-indicator')).toHaveCount(0);
    await expect(heading.locator('.process-activity-label')).toHaveText('Completed');
    await expect(heading).toContainText('Latency: 420 ms · TPS: 50.0');
    await expect(info).not.toHaveAttribute('aria-label', /Last Visible Response/u);
    expect(await info.getAttribute('aria-label')).toContain(finalUsage);
    await expect(f.message).toHaveCount(1);
  } finally {
    f.release();
  }
});

for (const reducedMotion of ['reduce', 'no-preference'] as const) {
  test(`Hosted streaming Markdown keeps a pending native scroll through an equal-height tail edit: ${reducedMotion}`, async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion });
    const f = await openHostedSend(page);
    await f.input.fill(f.prompt);
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    await f.emitRun();
    f.reply();
    await expect(f.message).toBeVisible();
    const update = (sequence: number, tail: string) =>
      f.emit({
        kind: 'runtime',
        runtimeEvent: {
          kind: 'ITEM',
          executionId: f.run.id,
          turnId: 'turn-1',
          sequence,
          createdAt: Date.now(),
          payload: {
            item: {
              itemId: 'final-1',
              kind: 'assistant_message',
              status: 'IN_PROGRESS',
              payload: {
                text: 'Opening.\n\n' + 'Long reply. '.repeat(500) + '\n\n' + tail,
                format: 'markdown',
                model: null,
                phase: 'final_answer'
              }
            }
          }
        }
      });
    await update(2, 'Tail');
    const region = page.locator('.conversation-timeline-scroll .conversation-scroll');
    await expect(region.getByText('Tail', { exact: true })).toBeInViewport();
    const gap = () => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    const pending = await region.evaluateHandle((el) => {
      // Move the native viewport in the same task as the update, before scroll delivery.
      const position = { height: el.scrollHeight, top: 0 };
      window.addEventListener(
        'fixture-hosted-watch',
        () => {
          el.scrollTop -= 120;
          position.top = el.scrollTop;
        },
        { once: true, capture: true }
      );
      return position;
    });
    await update(3, 'Tail grows');
    await expect(region.getByText('Tail grows', { exact: true })).toBeVisible();
    await expect(page.locator('.conversation-timeline-scroll .conversation-latest')).toBeVisible();
    const before = await pending.jsonValue();
    await pending.dispose();
    expect(await region.evaluate((el) => el.scrollHeight)).toBe(before.height);
    if (reducedMotion === 'reduce') expect(Math.abs((await gap()) - 120)).toBeLessThanOrEqual(1);
    const top = await region.evaluate((el) => el.scrollTop);
    expect(top).toBe(before.top);
    await update(4, 'Tail grows\n\nMore output');
    await expect(region.getByText('More output', { exact: true })).toBeVisible();
    await expect.poll(gap).toBeGreaterThan(120);
    expect(await region.evaluate((el) => el.scrollTop)).toBe(top);
  });
}

test('Hosted live steer keeps streaming into the same interactive reply before completion', async ({
  page
}) => {
  const f = await openHostedSend(page);
  let sequence = 1;
  const emit = (kind: 'ITEM' | 'DELTA', payload: object) =>
    f.emit({
      kind: 'runtime',
      runtimeEvent: {
        kind,
        executionId: f.run.id,
        turnId: 'turn-1',
        sequence: ++sequence,
        createdAt: Date.now(),
        payload
      }
    });
  const itemId = 'live-reply';
  const reply = page.locator('[data-quote-message-id="live-reply"]');
  const prefix = [
    '```ui/tsx',
    'import { useState } from "react";',
    'export default function App() { const [n,setN] = useState(0); return <button onClick={() => setN(n+1)}>Orbit {n}</button>; }',
    '```',
    '',
    ''
  ].join('\n');
  const assistant = (status: string, text: string) =>
    emit('ITEM', {
      item: {
        itemId,
        kind: 'assistant_message',
        status,
        payload: { text, format: 'markdown', model: null, phase: 'final_answer' }
      }
    });
  try {
    await f.input.fill(f.prompt);
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    await f.emitRun();
    f.reply();
    await expect(f.message).toBeVisible();
    await assistant('IN_PROGRESS', '');
    await emit('DELTA', { itemId, text: prefix });
    await reply.getByRole('button', { name: 'Orbit 0' }).click();
    const counter = reply.getByRole('button', { name: 'Orbit 1' });
    await expect(counter).toBeVisible();
    const text = 'Add another orbit';
    await f.input.fill(text);
    await f.input.press('Control+Enter');
    await expect
      .poll(() => f.requests[1])
      .toMatchObject({ prompt: text, deliveryIntent: 'REPLACE_CURRENT' });
    await emit('ITEM', {
      item: {
        itemId: 'steer',
        kind: 'user_message',
        status: 'COMPLETED',
        payload: {
          text,
          clientMessageId: f.requests[1]!.clientMessageId,
          contexts: [],
          delivery: 'ACCEPTED'
        }
      }
    });
    f.reply();
    await expect(
      page.locator('.conversation-timeline-scroll').getByText(text, { exact: true })
    ).toBeVisible();
    await emit('DELTA', { itemId, text: 'Still streaming.' });
    await expect(reply).toContainText('Still streaming.');
    await expect(reply).toHaveAttribute('data-quote-streaming', 'true');
    await expect(counter).toBeVisible();
    await assistant('COMPLETED', prefix + 'Still streaming. Done.');
    await expect(reply).toContainText('Still streaming. Done.');
    await expect(reply).toHaveAttribute('data-quote-streaming', 'false');
    await expect(counter).toBeVisible();
  } finally {
    f.release();
  }
});

test('Hosted long replies keep their prefix across reloads and continue exactly once after steer', async ({
  page
}) => {
  const f = await openHostedSend(page);
  const turn = conversationHistoryTurn('session-1', 'Original question');
  const user = { ...turn.items[0]!, runId: f.run.id };
  const steer = { ...user, id: 'steer', payload: { ...user.payload, text: 'Add a table' } };
  const prefix = 'Opening paragraph.\n\n' + '长回复测试。'.repeat(4000) + '\n\n';
  const table = '|Layer|Result|\n|---|---|\n|Service|Strong|';
  const reply = page.locator('[data-quote-message-id="final-1"]');
  const emit = (kind: 'ITEM' | 'DELTA', sequence: number, payload: object) =>
    f.emit({
      kind: 'runtime',
      runtimeEvent: {
        kind,
        executionId: f.run.id,
        turnId: turn.id,
        sequence,
        createdAt: Date.now(),
        payload
      }
    });
  const final = (text: string) => ({
    text,
    format: 'markdown',
    model: null,
    phase: 'final_answer'
  });
  let text = prefix;
  let watermark = 2;
  await page.route('**/api/hosted-template-fixture/current', (route) =>
    route.fulfill({
      json: conversationSnapshotSchema.parse({
        ...f.snapshot,
        snapshotSequence: watermark,
        run: f.run,
        turns: [
          {
            ...turn,
            runId: f.run.id,
            status: 'RUNNING',
            completedAt: null,
            items: [
              user,
              steer,
              {
                ...user,
                id: 'final-1',
                kind: 'assistant_message',
                status: 'IN_PROGRESS',
                completedAt: null,
                payload: final(text)
              }
            ]
          }
        ]
      })
    })
  );
  await page.reload();
  await expect(reply).toContainText('Opening paragraph.');
  // Watch buffers events while loading the template. The snapshot already covers event 2.
  await emit('DELTA', 2, { itemId: 'final-1', text: prefix });
  await emit('DELTA', 3, { itemId: 'final-1', text: table });
  await expect(reply.locator('tbody tr')).toHaveCount(1);
  const opening = reply.getByText('Opening paragraph.', { exact: true });
  await expect(opening).toHaveCount(1);
  text += table;
  watermark = 4;
  await page.reload();
  await expect(reply.locator('tbody tr')).toHaveCount(1);
  await emit('DELTA', 4, { itemId: 'final-1', text: '|Service|Strong|' });
  await emit('DELTA', 5, { itemId: 'final-1', text: '\n|History|Consistent|' });
  await expect(reply.locator('tbody tr')).toHaveCount(2);
  await expect(opening).toHaveCount(1);
  await expect(reply.getByText('Strong', { exact: true })).toHaveCount(1);
  await emit('ITEM', 6, {
    item: {
      itemId: 'final-1',
      kind: 'assistant_message',
      status: 'COMPLETED',
      payload: final(text + '\n|History|Consistent|\n\nDone.')
    }
  });
  await expect(reply).toHaveCount(1);
  await expect(reply).toContainText('Done.');
  await expect(reply.locator('tbody tr')).toHaveCount(2);
});

for (const failed of [false, true]) {
  test(`Hosted timeline returns to latest on send but not on a delayed ${failed ? 'failure' : 'receipt'}`, async ({
    page
  }) => {
    const turn = conversationHistoryTurn('session-1', 'Earlier');
    const f = await openHostedSend(page, {
      historyTurns: [
        {
          ...turn,
          id: 'previous',
          userItemId: 'earlier',
          items: [
            { ...turn.items[0]!, id: 'earlier', turnId: 'previous' },
            {
              ...turn.items[0]!,
              id: 'prior-answer',
              turnId: 'previous',
              kind: 'assistant_message',
              payload: { text: 'Previous content. '.repeat(1200), format: 'markdown', model: null }
            }
          ]
        }
      ]
    });
    const region = page.locator('.conversation-timeline-scroll .conversation-scroll');
    const latest = page.locator('.conversation-timeline-scroll .conversation-latest');
    const gap = () => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await region.hover();
    await page.mouse.wheel(0, -620);
    await expect(latest).toBeVisible();
    await expect.poll(gap).toBeGreaterThan(300);
    try {
      await f.input.fill(f.prompt);
      if (failed) await f.input.press('Enter');
      else await f.send.click();
      await expect.poll(() => f.requests.length).toBe(1);
      await expect.poll(gap).toBeLessThanOrEqual(1);
      if (!failed) {
        await f.emitRun();
        await expect(f.message).toBeInViewport();
      }
      await region.hover();
      await page.mouse.wheel(0, -620);
      await expect(latest).toBeVisible();
      await expect.poll(gap).toBeGreaterThan(300);
      f.reply(failed);
      await expect(f.input).toBeEditable();
      await expect(f.input).toHaveValue(failed ? f.prompt : '');
      await expect(latest).toBeVisible();
      expect(await gap()).toBeGreaterThan(300);
    } finally {
      f.release();
    }
  });
}

test('Hosted timeline keeps following a growing tail across mobile history pruning', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const turn = conversationHistoryTurn('session-1', 'Question');
  const reply = (last: string) => ({
    ...turn,
    items: [
      ...turn.items,
      {
        ...turn.items[0]!,
        id: 'answer',
        kind: 'assistant_message' as const,
        payload: {
          text: 'Paragraph. '.repeat(500) + '\n\n' + last,
          format: 'markdown' as const,
          model: null
        }
      }
    ]
  });
  const f = await openHostedSend(page, {
    historyVersion: 'before',
    historyTurns: [reply('Initial tail.')]
  });
  const region = page.locator('.conversation-timeline-scroll .conversation-scroll');
  await expect(region.getByText('Initial tail.', { exact: true })).toBeInViewport();
  await f.settle([reply('More text. '.repeat(300) + '\n\nLatest tail.')], {
    historyVersion: 'after',
    pruned: true
  });
  await expect(region.getByText('Latest tail.', { exact: true })).toBeInViewport();
  await expect(page.locator('.conversation-timeline-scroll .conversation-latest')).toHaveCount(0);
});

for (const prune of [false, true]) {
  test(`Hosted timeline keeps the reader on stream completion${prune ? ' with history pruning' : ''}`, async ({
    page
  }) => {
    const older = conversationHistoryTurn('session-1', 'Previous turn removed at settlement');
    const f = await openHostedSend(page, {
      historyVersion: 'initial',
      historyTurns: prune
        ? [
            {
              ...older,
              id: 'previous',
              userItemId: 'earlier',
              items: [{ ...older.items[0]!, id: 'earlier', turnId: 'previous' }]
            }
          ]
        : []
    });
    await f.input.fill(f.prompt);
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    f.reply();
    await f.emitRun();
    const turn = conversationHistoryTurn('session-1', f.prompt);
    const text = Array.from({ length: 110 }, (_, i) => 'Reading line ' + i + '.').join('\n\n');
    const final = (text: string) => ({
      text,
      format: 'markdown' as const,
      model: null,
      phase: 'final_answer' as const
    });
    const stream = (status: string, sequence: number, content: string) =>
      f.emit({
        kind: 'runtime',
        runtimeEvent: {
          kind: 'ITEM',
          executionId: f.run.id,
          turnId: turn.id,
          sequence,
          createdAt: Date.now(),
          payload: {
            item: { itemId: 'final-1', kind: 'assistant_message', status, payload: final(content) }
          }
        }
      });
    await stream('IN_PROGRESS', 2, text);
    const region = page.locator('.conversation-timeline-scroll .conversation-scroll');
    const latest = page.locator('.conversation-timeline-scroll .conversation-latest');
    await expect(region.getByText('Reading line 109.', { exact: true })).toBeInViewport();
    await region.hover();
    await page.mouse.wheel(0, -1000);
    await expect(latest).toBeVisible();
    // Firefox can finish the synthetic wheel without scrollend. Wait for the
    // reading position to settle before measuring text across history pruning.
    await expect
      .poll(() =>
        region.evaluate(async (el) => {
          const top = el.scrollTop;
          await new Promise(requestAnimationFrame);
          return top === el.scrollTop ? el.scrollHeight - el.clientHeight - top : 0;
        })
      )
      .toBeGreaterThan(800);
    const reading = await region.evaluate((el) => {
      const middle = el.getBoundingClientRect().top + el.clientHeight / 2;
      return Array.from(el.querySelectorAll('p')).find(
        (p) => p.getBoundingClientRect().top >= middle
      )?.textContent;
    });
    expect(reading).toMatch(/^Reading line /);
    const line = region.getByText(reading!, { exact: true });
    await expect(line).toBeInViewport();
    const lineTop = () => line.evaluate((el) => el.getBoundingClientRect().top);
    const top = await lineTop();
    await f.emit({
      kind: 'runtime',
      runtimeEvent: {
        kind: 'DELTA',
        executionId: f.run.id,
        turnId: turn.id,
        sequence: 3,
        createdAt: Date.now(),
        payload: { itemId: 'final-1', text: '\n\nContinuing.' }
      }
    });
    await expect(region.getByText('Continuing.', { exact: true })).toHaveCount(1);
    await stream('COMPLETED', 4, text + '\n\nDone.');
    await f.emitRun('SUCCEEDED');
    await f.settle(
      [
        {
          ...turn,
          items: [
            ...turn.items,
            {
              ...turn.items[0]!,
              id: 'final-1',
              kind: 'assistant_message',
              payload: final(text + '\n\nSettled.')
            }
          ]
        }
      ],
      prune ? { historyVersion: 'after-prune', pruned: true } : {}
    );
    await expect(region.getByText('Settled.', { exact: true })).toHaveCount(1);
    if (prune) await expect(region.getByText('Previous turn removed at settlement')).toHaveCount(0);
    await expect(latest).toBeVisible();
    await expect.poll(lineTop).toBeCloseTo(top, 0);
    await latest.click();
    await expect(region.getByText('Settled.', { exact: true })).toBeInViewport();
  });
}

test('Hosted timeline recycles distant messages and restores both ends of a long segment', async ({
  page
}) => {
  const history = conversationHistoryTurn('session-1', 'First message');
  await openHostedSend(page, {
    historyTurns: [
      {
        ...history,
        items: [
          ...history.items,
          ...Array.from({ length: 600 }, (_, index) => ({
            ...history.items[0]!,
            id: 'reply-' + index,
            kind: 'assistant_message' as const,
            payload: { text: 'Reply ' + index, format: 'markdown' as const, model: 'model-1' }
          }))
        ]
      }
    ]
  });
  const region = page.locator('.conversation-timeline-scroll .conversation-scroll');
  const first = region.getByText('First message', { exact: true });
  const last = region.getByText('Reply 599', { exact: true });
  await expect(last).toBeInViewport();
  await region.hover();
  await page.mouse.wheel(0, -(await region.evaluate((e) => e.scrollHeight)));
  await expect(first).toBeInViewport();
  await expect(last).toHaveCount(0);
  expect(await region.locator('[data-entry-key]').count()).toBeLessThan(150);
  await page.locator('.conversation-timeline-scroll .conversation-latest').click();
  await expect(last).toBeInViewport();
  await expect(first).toHaveCount(0);
});

test('Hosted timeline copies process text without treating it as a reply quote', async ({
  page
}) => {
  const text = 'Hosted process output';
  const history = conversationHistoryTurn('session-1', 'Initial user message');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.body.dataset.copiedTimelineText = text;
        }
      }
    });
  });
  await openHostedSend(page, {
    historyTurns: [
      {
        ...history,
        items: [
          ...history.items,
          {
            ...history.items[0]!,
            id: 'reasoning-1',
            kind: 'reasoning',
            payload: { representation: 'summary', sections: [{ index: 0, text }] }
          }
        ]
      }
    ]
  });
  const process = page.locator('.conversation-timeline-scroll .reasoning-group');
  await process.locator('summary').click();
  const content = process.locator('.mar-conversation-detail-text');
  await expect(content).toHaveText(text);
  await content.scrollIntoViewIfNeeded();
  const point = await content.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const rect = range.getBoundingClientRect();
    return { x: rect.left + 4, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: /^(Copy|复制)$/u });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveCount(1);
  await menu.getByRole('menuitem').click();
  await expect(page.locator('body')).toHaveAttribute('data-copied-timeline-text', text);
});

test('Hosted Composer stops a pending startup before a Run exists and keeps the draft', async ({
  page
}) => {
  const interrupt = Promise.withResolvers<void>();
  let stops = 0;
  await page.route('**/conversations/conversation-1/interrupt', async (route) => {
    stops++;
    await interrupt.promise;
    await route.fulfill({ json: { interrupted: true } });
  });
  const f = await openHostedSend(page);
  const stop = f.composer.locator('.conversation-stop-button');
  try {
    await f.input.fill(f.prompt);
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    await expect(stop).toHaveCount(0);
    await f.emitActivity('RUNNING', 1);
    await expect(f.sending).toBeVisible();
    await expect(stop).toBeEnabled();
    await stop.click();
    await expect.poll(() => stops).toBe(1);
    await expect(stop).toBeDisabled();
    await f.emitActivity('CANCELLING', 2);
    interrupt.resolve();
    await expect(stop).toBeDisabled();
    f.reply('cancelled');
    await f.emitActivity('IDLE', 3);
    await expect(f.send).toBeEnabled();
    await expect(f.input).toHaveValue(f.prompt);
    await expect(f.message).toHaveCount(0);
    await expect(page.locator('.mar-message')).toHaveCount(0);
  } finally {
    interrupt.resolve();
    f.release();
  }
});

test('Hosted Composer stops offering insertion while a Run is cancelling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await openHostedSend(page);
  const stop = f.composer.locator('.conversation-stop-button');
  try {
    await f.input.fill(f.prompt);
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    await f.emitRun();
    f.reply();
    await expect(f.input).toHaveValue('');
    await f.input.fill('Keep this follow-up draft.');
    await expect(f.send).toBeEnabled();
    // The activity update can arrive while Watch still reports the Run as RUNNING.
    await f.emitActivity('CANCELLING', 1);
    await expect(stop).toBeDisabled();
    await expect(f.send).toHaveCount(0);
    await expect(f.input).toHaveAttribute('readonly', '');
    await f.emitRun('SUCCEEDED');
    await f.emitActivity('IDLE', 2);
    await expect(f.send).toBeEnabled();
    await expect(f.input).toHaveValue('Keep this follow-up draft.');
    expect(f.requests).toHaveLength(1);
  } finally {
    f.release();
  }
});

async function installConversationFileRelay(page: Page) {
  const uploads = new Map<
    string,
    { name: string; size: number; mimeType: string; purpose: string; parts: Buffer[] }
  >();
  const order: string[] = [];
  let carriers = 0;
  let oldRequests = 0;
  await page.route(
    '**/api/nodes/node-1/conversations/conversation-1/files/file-upload-2/content**',
    (route) => {
      oldRequests++;
      return route.abort();
    }
  );
  const rangeReads: Array<{ offset: number; length: number } | undefined> = [];
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads(?:\/|$)/u,
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/preflight')) {
        const { files } = route.request().postDataJSON() as { files: { name: string }[] };
        return route.fulfill({
          json: { files: files.map(({ name }) => ({ name, status: 'READY' })) }
        });
      }
      if (path.endsWith('/uploads')) {
        const { name, size, mimeType, purpose } = route.request().postDataJSON() as {
          purpose: string;
          name: string;
          size: number;
          mimeType: string;
        };
        const uploadId = `upload-${uploads.size + 1}`;
        uploads.set(uploadId, { name, size, mimeType, purpose, parts: [] });
        return route.fulfill({
          json: {
            upload: {
              uploadId,
              conversationId: 'conversation-1',
              name,
              size,
              mimeType,
              receivedBytes: 0,
              status: 'UPLOADING'
            }
          }
        });
      }
      const uploadId = path.split('/').at(-2)!;
      if (path.endsWith('/stream-ticket')) return route.fulfill({ json: { ticket: uploadId } });
      if (path.endsWith('/complete')) {
        order.push(`complete:${uploadId}`);
        const { name, size, mimeType, parts } = uploads.get(uploadId)!;
        const receivedBytes = Buffer.concat(parts).byteLength;
        return route.fulfill({
          json: {
            upload: {
              uploadId,
              conversationId: 'conversation-1',
              name,
              size,
              mimeType,
              receivedBytes,
              status: 'COMPLETED',
              file: {
                id: `file-${uploadId}`,
                deleteRevision: `rev-${uploadId}`,
                conversationId: 'conversation-1',
                category:
                  uploads.get(uploadId)!.purpose === 'MESSAGE_ATTACHMENT' ? 'ATTACHMENT' : 'UPLOAD',
                relativePath: name,
                displayName: name,
                mimeType,
                size,
                source: 'USER',
                createdAt: 2,
                updatedAt: 2
              }
            }
          }
        });
      }
      oldRequests++;
      return route.abort();
    }
  );
  await page.routeWebSocket(/\/api\/relay\/node-1\?conversationId=conversation-1$/u, (socket) => {
    carriers++;
    const mux = new NodeStreamMux({
      maxStreams: 2,
      async send(bytes) {
        socket.send(Buffer.from(bytes));
      },
      async accept({ kind, grant }) {
        if (kind === 'conversation-file-download') {
          return async (stream) => {
            const bytes = Buffer.concat(uploads.get('upload-2')!.parts);
            const range = rangeReads[Number(grant)] ?? { offset: 0, length: bytes.byteLength };
            await stream.write(bytes.subarray(range.offset, range.offset + range.length));
            await stream.endWrite();
            for await (const chunk of stream)
              throw new Error(`Unexpected reverse DATA (${chunk.byteLength} bytes)`);
          };
        }
        const target = uploads.get(grant);
        if (kind !== 'conversation-file-upload' || target === undefined) return undefined;
        return async (stream) => {
          let offset = 0;
          await stream.write(encodeUploadOffset(offset));
          for await (const bytes of stream) {
            target.parts.push(Buffer.from(bytes));
            offset += bytes.byteLength;
            await stream.write(encodeUploadOffset(offset));
          }
          order.push(`fin:${grant}`);
          await stream.endWrite();
        };
      }
    });
    socket.onMessage((message) => mux.receive(message));
    socket.onClose(() => mux.disconnect());
    socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
  });
  return { uploads, order, rangeReads, carriers: () => carriers, oldRequests: () => oldRequests };
}

downloadTest(
  'Hosted inline images download their original path without a directory lookup',
  async ({ page }) => {
    const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"/>');
    const name = 'chart #a?b+ 1.svg';
    const path = '/tmp/' + name;
    const { uploads, rangeReads } = await installConversationFileRelay(page);
    uploads.set('upload-2', {
      name,
      parts: [bytes],
      purpose: 'CONVERSATION_FILE',
      size: bytes.length,
      mimeType: 'image/svg+xml'
    });
    const requests: string[] = [];
    const root = '**/conversations/conversation-1/files';
    await page.route(root + '/content?*', (route) => {
      const query = new URL(route.request().url()).searchParams;
      expect(query.get('path')).toBe(path);
      query.delete('path');
      requests.push(query.toString());
      return route.fulfill({
        contentType: 'image/svg+xml',
        headers: { 'x-mar-image-resized': '1' },
        body:
          query.size === 0
            ? bytes
            : '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>'
      });
    });
    let descriptions = 0;
    await page.route(root + '/metadata?*', (route) => {
      descriptions++;
      return route.abort();
    });
    await page.route(root + '/stream-ticket', (route) => {
      expect(route.request().postDataJSON()).toEqual({ path });
      rangeReads.push(undefined);
      return route.fulfill({ json: { ticket: '0' } });
    });
    const turn = conversationHistoryTurn('session-1', 'Plot');
    turn.items.push({
      ...turn.items[0]!,
      id: 'linked',
      kind: 'assistant_message',
      payload: { text: '![Plot](/tmp/chart%20%23a%3Fb+%201.svg)', format: 'markdown', model: null }
    });
    await openHostedSend(page, { paged: true, historyTurns: [turn] });
    await page.locator('.agent-markdown img').click();
    const dialog = page.getByRole('dialog', { name: /Plot/u });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 20);
    const action = dialog.getByRole('button', { name: 'Download file' });
    await expect(action).toBeEnabled();
    const event = page.waitForEvent('download');
    await action.click();
    const result = await event;
    // The native save dialog may sanitize '?' even though the Relay path is exact.
    expect(result.suggestedFilename()).toMatch(/^chart #a[?_]b\+ 1\.svg$/u);
    expect(await readFile(await result.path())).toEqual(bytes);
    expect(descriptions).toBe(0);
    expect(requests).toEqual(['maxWidth=320&maxHeight=240', 'maxWidth=2560&maxHeight=2560']);
    const original = dialog.getByRole('button', { name: 'View original' });
    await original.click();
    await expect(original).toHaveCount(0);
    await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 48);
    expect(requests.at(-1)).toBe('');
  }
);

test('Hosted Markdown renders sibling images relative to its temporary directory', async ({
  page
}) => {
  const turn = conversationHistoryTurn('session-1', 'Summary');
  turn.items.push({
    ...turn.items[0]!,
    id: 'report-link',
    kind: 'assistant_message',
    payload: { text: '[Report](/tmp/report.md)', format: 'markdown', model: null }
  });
  const { uploads } = await installConversationFileRelay(page);
  const bytes = Buffer.from('![Chart](chart%20%231.svg)');
  const name = 'report.md';
  const mimeType = 'text/markdown';
  const size = bytes.length;
  uploads.set('upload-2', { name, mimeType, size, parts: [bytes], purpose: 'CONVERSATION_FILE' });
  const root = '**/conversations/conversation-1/files';
  await page.route(root + '/metadata?*', (route) =>
    route.fulfill({
      json: {
        id: 'report',
        conversationId: 'conversation-1',
        category: 'FILE',
        logicalPath: '/tmp/report.md',
        relativePath: name,
        displayName: name,
        mimeType,
        size,
        createdAt: 1,
        updatedAt: 2
      }
    })
  );
  await page.route(root + '/stream-ticket', (route) => route.fulfill({ json: { ticket: '0' } }));
  await page.route(root + '/content?*', (route) => {
    expect(new URL(route.request().url()).searchParams.get('path')).toBe('/tmp/chart #1.svg');
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="33" height="20"/>'
    });
  });
  await openHostedSend(page, { paged: true, historyTurns: [turn] });
  await page.getByRole('link', { name: 'Report', exact: true }).click();
  await expect(page.getByRole('dialog').locator('img')).toHaveJSProperty('naturalWidth', 33);
  await page.addInitScript(() => sessionStorage.setItem('mar.user.csrf-token', 'fixture-csrf'));
  await page.goto(
    `${fixture.url}standalone-preview.html?standaloneFile=1&source=conversation&nodeId=node-1&workspaceId=conversation-1&conversationId=conversation-1&logicalPath=/tmp/report.md&path=/tmp/report.md&markdownPreview=1`
  );
  await expect(page.locator('.markdown-preview-page img')).toHaveJSProperty('naturalWidth', 33);
});

async function installLinkedOutput(
  page: import('@playwright/test').Page,
  name: string,
  mimeType: string,
  bytes: Buffer
) {
  const { uploads } = await installConversationFileRelay(page);
  const size = bytes.length;
  uploads.set('upload-2', { name, mimeType, size, parts: [bytes], purpose: 'CONVERSATION_FILE' });
  const root = '**/conversations/conversation-1/files';
  await page.route(root + '/metadata?*', (route) =>
    route.fulfill({
      json: {
        id: 'report',
        conversationId: 'conversation-1',
        category: 'FILE',
        logicalPath: '/tmp/' + name,
        relativePath: name,
        displayName: name,
        mimeType,
        size,
        createdAt: 1,
        updatedAt: 2
      }
    })
  );
  await page.route(root + '/stream-ticket', (route) => route.fulfill({ json: { ticket: '0' } }));
}

downloadTest(
  'Chat ZIP links download the original archive without a delivery card',
  async ({ page }, testInfo) => {
    const bytes = Buffer.concat([Buffer.from('504b0506', 'hex'), Buffer.alloc(18)]);
    await installLinkedOutput(page, 'assets.zip', 'application/zip', bytes);
    const turn = conversationHistoryTurn('session-1', 'Archive');
    turn.items.push({
      ...turn.items[0]!,
      id: 'archive',
      kind: 'assistant_message',
      payload: { text: '[Archive](/tmp/assets.zip)', format: 'markdown', model: null }
    });
    await openHostedSend(page, { paged: true, historyTurns: [turn] });
    await page.getByRole('link', { name: 'Archive', exact: true }).click();
    await expect(page.locator('.file-delivery')).toHaveCount(0);
    const dialog = page.getByRole('dialog');
    const action = dialog
      .getByRole('button', { name: 'Download file' })
      .filter({ hasText: 'Download file' });
    await expect(action).toBeEnabled();
    await dialog.screenshot({ path: testInfo.outputPath('zip.png'), animations: 'disabled' });
    const event = page.waitForEvent('download');
    await action.click();
    const file = await event;
    expect(file.suggestedFilename()).toBe('assets.zip');
    expect(await readFile(await file.path())).toEqual(bytes);
  }
);

test('Detached Chat HTML executes the authorized file in the sandbox instead of showing source', async ({
  page
}) => {
  const bytes = Buffer.from(
    '<h1>Initial</h1><script>document.querySelector("h1").textContent="Rendered report"</script>'
  );
  await installLinkedOutput(page, 'report.html', 'text/html', bytes);
  await page.addInitScript(() => sessionStorage.setItem('mar.user.csrf-token', 'fixture-csrf'));
  await page.goto(
    `${fixture.url}standalone-preview.html?standaloneFile=1&source=conversation&nodeId=node-1&workspaceId=conversation-1&conversationId=conversation-1&logicalPath=/tmp/report.html&path=/tmp/report.html&htmlPreview=1`
  );
  await expect(
    page.frameLocator('.html-preview-frame').frameLocator('iframe').getByText('Rendered report')
  ).toBeVisible();
});

for (const stage of ['document', 'bundle', 'reload'] as const) {
  test(`Hosted Chat preserves Ctrl-clicks while the first popup ${stage} is pending`, async ({
    page,
    context
  }) => {
    const names = stage === 'reload' ? ['first', 'second', 'third'] : ['first', 'second'];
    const turn = conversationHistoryTurn(
      'session-1',
      [
        'Files',
        '<mar_attachments>',
        ...names.map(
          (id) =>
            `  <file name="${id}.mp4" mime="video/mp4" path="mar-attachment://conversation/${id}" />`
        ),
        '</mar_attachments>'
      ].join('\n')
    );
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const navigations: string[] = [];
    await context.route('**/api/auth/me', (route) =>
      route.fulfill({ json: { authenticated: true, userId: 1 } })
    );
    await context.route('**/console?standaloneFile=1**', async (route) => {
      navigations.push(new URL(route.request().url()).searchParams.get('fileId')!);
      if (stage === 'document' && navigations.length === 1) {
        started.resolve();
        await release.promise;
      }
      return route.fulfill({
        response: await route.fetch({ url: fixture.url + 'standalone-preview.html' })
      });
    });
    if (stage !== 'document')
      await context.route('**/standalone-preview-app.ts*', async (route) => {
        if (navigations.length > 1) return route.continue();
        started.resolve();
        await release.promise;
        await route.continue();
      });
    await context.route('**/conversations/*/files/*/metadata', (route) => {
      const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
      return route.fulfill({
        json: {
          id,
          category: 'ATTACHMENT',
          conversationId: 'conversation-1',
          relativePath: id + '.mp4',
          displayName: id + '.mp4',
          mimeType: 'video/mp4',
          size: 100,
          createdAt: 1,
          updatedAt: 1
        }
      });
    });
    await context.route('**/conversations/*/files/*/content*', (route) => route.abort());
    await openHostedSend(page, { historyTurns: [turn] });
    // Keep the WindowProxy, not a listener on the short-lived initial document.
    await page.evaluate(() => {
      const open = window.open.bind(window);
      window.open = (...args) => Object.assign(window, { chatPopup: open(...args) }).chatPopup;
    });
    const chips = page.locator('.conversation-file-chip');
    const popup = page.waitForEvent('popup');
    try {
      await chips.first().click({ modifiers: ['Control'] });
      await started.promise;
      await page.evaluate(() => {
        const child = (window as Window & { chatPopup?: Window | null }).chatPopup;
        if (!child) throw new Error('Expected the first Chat popup to be open');
        const focus = child.focus.bind(child);
        child.focus = () => {
          document.body.dataset.popupFocus = 'yes';
          focus();
        };
      });
      await chips.nth(1).click({ modifiers: ['Meta'] });
      await expect(page.locator('body')).toHaveAttribute('data-popup-focus', 'yes');
      if (stage === 'reload') {
        const external = await popup;
        await external.reload({ waitUntil: 'commit' });
        await expect(external.getByRole('heading', { name: 'first.mp4' })).toBeVisible();
        await chips.last().click({ modifiers: ['Control'] });
      }
    } finally {
      release.resolve();
    }
    const external = await popup;
    await expect(external.getByRole('tab')).toHaveText([
      'first.mp4',
      stage === 'reload' ? 'third.mp4' : 'second.mp4'
    ]);
    await expect(external.getByRole('tab').last()).toHaveAttribute('aria-selected', 'true');
    expect(navigations).toEqual(stage === 'reload' ? ['first', 'first'] : ['first']);
    await external.close();
  });
}

test('Hosted independent file window retains same-name attachments and isolates account restoration', async ({
  page,
  context
}) => {
  const turn = conversationHistoryTurn(
    'session-1',
    'Files\n<mar_attachments>\n  <file name="same.mp4" mime="video/mp4" path="mar-attachment://conversation/first" />\n  <file name="same.mp4" mime="video/mp4" path="mar-attachment://conversation/second" />\n</mar_attachments>'
  );
  let userId = 1;
  let denied = false;
  await context.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { authenticated: true, userId } })
  );
  await context.route('**/console?standaloneFile=1**', async (route) =>
    route.fulfill({ response: await route.fetch({ url: fixture.url + 'standalone-preview.html' }) })
  );
  await context.route('**/conversations/*/files/*/metadata', (route) => {
    const parts = new URL(route.request().url()).pathname.split('/');
    const id = parts.at(-2)!;
    if (denied && parts.at(-4) === 'conversation-1' && id === 'first')
      return route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } });
    return route.fulfill({
      json: {
        id,
        category: 'ATTACHMENT',
        conversationId: parts.at(-4),
        relativePath: id + '/same.mp4',
        displayName: 'same.mp4',
        mimeType: 'video/mp4',
        size: 100,
        createdAt: 1,
        updatedAt: 1
      }
    });
  });
  const release = Promise.withResolvers<void>();
  await context.route('**/conversations/*/files/*/content*', async (route) => {
    await release.promise;
    await route.abort();
  });
  try {
    await openHostedSend(page, { historyTurns: [turn] });
    const chips = page.locator('.conversation-file-chip');
    await expect(chips).toHaveCount(2);
    await chips.first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('video')).toHaveAttribute('src', /first\/content/);
    await dialog.getByRole('button', { name: 'Minimize file window' }).click();
    const popup = page.waitForEvent('popup');
    await chips.first().click({ modifiers: ['Control'] });
    const external = await popup;
    const video = external.locator('video:visible');
    await chips.last().click({ modifiers: ['Meta'] });
    await expect(external.getByRole('tab')).toHaveCount(2);
    await expect(video).toHaveAttribute('src', /second\/content/);
    await chips.first().click({ modifiers: ['Control'] });
    await expect(video).toHaveAttribute('src', /first\/content/);
    await expect(external.getByRole('tab')).toHaveCount(2);
    await external.reload();
    await expect(external.getByRole('tab')).toHaveCount(2);
    await expect(video).toHaveAttribute('src', /first\/content/);
    await external.getByRole('tab').last().click();
    await expect(video).toHaveAttribute('src', /second\/content/);
    await chips.last().click();
    await expect(dialog.getByRole('tab')).toHaveCount(2);
    await dialog.getByRole('tab').first().click();
    await expect(dialog.locator('video:visible')).toHaveAttribute('src', /first\/content/);
    await expect(video).toHaveAttribute('src', /second\/content/);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(external.getByRole('tab')).toHaveCount(2);
    // A different chat may deliver an attachment with the same id and display path.
    await external.evaluate(() => {
      const url = new URL(location.href);
      url.searchParams.set('nodeId', 'node-2');
      url.searchParams.set('workspaceId', 'another-chat');
      url.searchParams.set('conversationId', 'another-chat');
      window.dispatchEvent(
        new CustomEvent('mar-open-standalone-file', { cancelable: true, detail: { url: url.href } })
      );
    });
    await expect(external.getByRole('tab')).toHaveCount(3);
    await expect(video).toHaveAttribute(
      'src',
      /nodes\/node-2\/conversations\/another-chat\/files\/second\/content/
    );
    await external.reload();
    await expect(external.getByRole('tab')).toHaveCount(3);
    await expect(video).toHaveAttribute('src', /another-chat\/files\/second\/content/);
    await external.getByRole('tab').first().click();
    await expect(video).toHaveAttribute('src', /conversation-1\/files\/first\/content/);
    denied = true;
    await external.reload();
    await expect(external.getByRole('tab')).toHaveCount(2);
    await expect(video).toHaveAttribute('src', /another-chat\/files\/second\/content/);
    await expect(external.locator('video[src*="first"]')).toHaveCount(0);
    userId = 2;
    await external.reload();
    await expect(external.getByRole('tab')).toHaveCount(0);
    await expect(external.locator('video')).toHaveCount(0);
    await expect(external.locator('.file-preview-state')).toBeVisible();
    // A fresh, explicitly opened target belongs to the new account, never to the snapshot.
    await chips.last().click({ modifiers: ['Control'] });
    await expect(video).toHaveAttribute('src', /conversation-1\/files\/second\/content/);
    await expect(external.getByRole('tab')).toHaveCount(0);
    userId = 3;
    denied = false;
    await external.route(
      '**/conversations/conversation-1/files/first/metadata',
      (route) => route.fulfill({ status: 503, json: { code: 'NODE_UNAVAILABLE' } }),
      { times: 1 }
    );
    await chips.first().click({ modifiers: ['Control'] });
    await expect(external.locator('.file-preview-state')).toBeVisible();
    await expect(external.locator('video')).toHaveCount(0);
    await page.bringToFront();
    await external.bringToFront();
    await external.locator('.file-preview-state button').click();
    await expect(video).toHaveAttribute('src', /conversation-1\/files\/first\/content/);
    await expect(external.locator('video')).toHaveCount(1);
    await external.reload();
    await expect(video).toHaveAttribute('src', /conversation-1\/files\/first\/content/);
    await expect(external.locator('video')).toHaveCount(1);
    await external.close();
  } finally {
    release.resolve();
  }
});

for (const webpage of [false, true]) {
  test(`Hosted late file does not interrupt the newer ${webpage ? 'webpage' : 'file tab'}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 850 });
    if (webpage) await previewFiles(page);
    const turn = conversationHistoryTurn('session-1', 'Files');
    const next = webpage ? '/workspace/files/two.htm' : '/tmp/fast.png';
    turn.items.push({
      ...turn.items[0]!,
      id: 'file-links',
      kind: 'assistant_message',
      payload: { text: `[Slow](/tmp/slow.png) [Next](${next})`, format: 'markdown', model: null }
    });
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route('**/conversations/conversation-1/files/metadata?*', async (route) => {
      const path = new URL(route.request().url()).searchParams.get('path')!;
      if (!path.endsWith('.png')) return route.fallback();
      const name = path.split('/').at(-1)!;
      if (name === 'slow.png') {
        pending.resolve();
        await release.promise;
      }
      await route.fulfill({
        json: {
          id: name,
          conversationId: 'conversation-1',
          category: 'FILE',
          logicalPath: path,
          relativePath: name,
          displayName: name,
          mimeType: 'image/png',
          size: 100,
          createdAt: 1,
          updatedAt: 2
        }
      });
    });
    await page.route('**/conversations/conversation-1/files/content?*', (route) =>
      route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="20"/>'
      })
    );
    await openHostedSend(page, { historyTurns: [turn] });
    const dialog = page.getByRole('dialog');
    const heading = dialog.locator('.file-preview-header:visible h2');
    try {
      await page.getByRole('link', { name: 'Slow' }).click();
      await pending.promise;
      await page.getByRole('link', { name: 'Next', exact: true }).click();
      if (webpage)
        await expect(
          page.locator('#conversation-aside').getByRole('tab', { name: /Ready: two.htm/ })
        ).toBeVisible();
      else await expect(heading).toHaveText('fast.png');
    } finally {
      release.resolve();
    }
    if (webpage) {
      const restore = page.getByRole('button', { name: 'Restore file window' });
      await expect(restore).toBeVisible();
      await expect(dialog).toBeHidden();
      await restore.click();
    } else {
      await expect(dialog.getByRole('tab')).toHaveCount(2);
      await expect(dialog.getByRole('tab', { name: 'fast.png' })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await dialog.getByRole('tab', { name: 'slow.png' }).click();
    }
    await expect(heading).toHaveText('slow.png');
  });
}

test('Hosted image links request bounded previews and expose only resized originals', async ({
  page
}) => {
  const turn = conversationHistoryTurn('session-1', 'Pictures');
  turn.items.push({
    ...turn.items[0]!,
    id: 'file-link',
    kind: 'assistant_message',
    payload: {
      text: '[Large](/workspace/scratch/big.png) [Small](/tmp/small.png)',
      format: 'markdown',
      model: null
    }
  });
  const root = '**/conversations/conversation-1/files';
  const requests: string[] = [];
  await page.route(root + '/metadata?*', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path')!;
    const name = path.split('/').at(-1)!;
    return route.fulfill({
      json: {
        id: name,
        conversationId: 'conversation-1',
        category: 'FILE',
        logicalPath: path,
        relativePath: name,
        displayName: name,
        mimeType: 'image/png',
        size: 333,
        createdAt: 1,
        updatedAt: 2
      }
    });
  });
  await page.route(root + '/content?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    const path = query.get('path')!;
    query.delete('path');
    requests.push(path + '?' + query.toString());
    const resized = path.endsWith('big.png') && query.has('maxWidth');
    const width = resized ? 24 : 48;
    return route.fulfill({
      contentType: 'image/svg+xml',
      headers: { 'x-mar-image-resized': resized ? '1' : '0' },
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20"/>`
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openHostedSend(page, { paged: true, historyTurns: [turn] });
  const dialog = page.getByRole('dialog');
  const original = dialog.getByRole('button', { name: 'View original' });
  await page.getByRole('link', { name: 'Large' }).click();
  await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 24);
  await original.click();
  await expect(original).toHaveCount(0);
  await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 48);
  await expect(dialog.getByRole('tab')).toHaveCount(0);
  const minimize = dialog.getByRole('button', { name: 'Minimize file window' });
  await minimize.click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Restore file window' }).click();
  await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 48);
  await minimize.click();
  await page.getByRole('link', { name: 'Small' }).click();
  await expect(dialog.getByRole('tab')).toHaveCount(2);
  await dialog.getByRole('tab', { name: 'big.png' }).click();
  await expect(dialog.locator('img:visible')).toHaveJSProperty('naturalWidth', 48);
  await minimize.click();
  await page.getByRole('link', { name: 'Small' }).click();
  await expect(dialog.getByRole('tab')).toHaveCount(2);
  await expect(dialog.getByRole('tab', { name: 'small.png' })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.keyboard.press('Alt+w');
  await expect(dialog.getByRole('tab')).toHaveCount(0);
  await expect(dialog.locator('.file-preview-header h2')).toHaveText('big.png');
  await expect(original).toHaveCount(0);
  await expect(dialog.locator('img')).toHaveJSProperty('naturalWidth', 48);
  await page.goBack();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('link', { name: 'Small' })).toBeVisible();
  expect(requests).toEqual([
    '/workspace/scratch/big.png?maxWidth=2560&maxHeight=2560',
    '/workspace/scratch/big.png?',
    '/tmp/small.png?maxWidth=2560&maxHeight=2560'
  ]);
});

async function openConversationFileThroughRelay(page: Page, format: 'text' | 'markdown') {
  const markdown = format === 'markdown';
  const bodies = [
    Buffer.of(0, 0x80, 0xff),
    Buffer.from(markdown ? '# second body' : 'second body')
  ];
  const { uploads, order, rangeReads, carriers, oldRequests } =
    await installConversationFileRelay(page);
  const textFile = markdown ? 'browser-1.md' : 'browser-1.txt';
  const mimeType = markdown ? 'text/markdown' : 'text/plain';
  const filePath = '**/api/nodes/node-1/conversations/conversation-1/files/file-upload-2';
  await page.route(`${filePath}/metadata`, (route) =>
    route.fulfill({
      json: {
        id: 'file-upload-2',
        conversationId: 'conversation-1',
        category: 'UPLOAD',
        relativePath: textFile,
        displayName: textFile,
        mimeType,
        size: bodies[1]!.byteLength,
        source: 'USER',
        createdAt: 2,
        updatedAt: 2
      }
    })
  );
  await page.route(`${filePath}/stream-ticket`, (route) => {
    const { range } = route.request().postDataJSON() as {
      range?: { offset: number; length: number };
    };
    expect(route.request().postDataJSON()).not.toHaveProperty('revision');
    rangeReads.push(range);
    return route.fulfill({ json: { ticket: String(rangeReads.length - 1) } });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => {
          document.body.dataset.copiedFileText = text;
        }
      }
    });
  });
  await openHostedSend(page);
  const fileInput = page.locator('.related-files-input');
  await expect(fileInput).toBeEnabled();
  await fileInput.setInputFiles(
    bodies.map((buffer, index) => ({
      name: index === 0 ? 'browser-0.bin' : textFile,
      mimeType: index === 0 ? 'application/octet-stream' : mimeType,
      buffer
    }))
  );
  await expect(page.locator('.file-open').filter({ hasText: 'browser-0.bin' })).toBeVisible();
  await page.locator('.file-open').filter({ hasText: textFile }).click();
  const preview = page.getByRole('dialog');
  const source = markdown
    ? preview.locator('.markdown-file-preview').getByRole('heading', { name: 'second body' })
    : preview.locator('.cm-content');
  await expect(source).toHaveText('second body');
  await expect(
    preview.getByRole('button', { name: 'Close file window', exact: true })
  ).toBeFocused();
  await expect(preview.locator('.file-preview-header [data-mar-icon="close"]')).toHaveCount(0);

  return {
    source,
    async verifyDownload() {
      const downloadEvent = page.waitForEvent('download');
      await preview.getByRole('button', { name: /^(Download file|下载文件)$/iu }).click();
      const downloaded = await downloadEvent;
      expect(downloaded.suggestedFilename()).toBe(textFile);
      expect(await readFile(await downloaded.path())).toEqual(bodies[1]);
      expect(rangeReads).toEqual([{ offset: 0, length: bodies[1]!.byteLength }, undefined]);
      expect([...uploads.values()].map(({ parts }) => Buffer.concat(parts))).toEqual(bodies);
      expect(order).toEqual([
        'fin:upload-1',
        'complete:upload-1',
        'fin:upload-2',
        'complete:upload-2'
      ]);
      expect(carriers()).toBe(1);
      expect(oldRequests()).toBe(0);
    }
  };
}

test('Hosted Files blocks another selection until the upload settles', async ({ page }) => {
  await installConversationFileRelay(page);
  await openHostedSend(page);
  const gate = Promise.withResolvers<void>();
  await page.route('**/uploads/preflight', async (route) => {
    await gate.promise;
    await route.fallback();
  });
  const button = page.locator('.files-drop-target');
  const input = page.locator('.related-files-input');
  try {
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
    await picker.setFiles({
      name: 'held.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('held')
    });
    await expect(input).toBeDisabled();
    await expect(button).toBeDisabled();
    await expect(button).not.toHaveAttribute('aria-disabled', 'false');
    await expect(button).toHaveCSS('cursor', 'not-allowed');
  } finally {
    gate.resolve();
  }
  await expect(page.locator('.file-open').filter({ hasText: 'held.txt' })).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(input).toBeEnabled();
});

downloadTest(
  'Hosted Files uploads, previews, and downloads through one browser Relay socket',
  async ({ page }) => {
    const { verifyDownload } = await openConversationFileThroughRelay(page, 'text');
    await verifyDownload();
    await page.keyboard.press('Escape');
    let deletes = 0;
    await page.route(
      '**/api/nodes/node-1/conversations/conversation-1/files/file-upload-1',
      (route) => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        deletes++;
        return route.fulfill({ json: { deletedFileId: 'file-upload-1', files: [] } });
      }
    );
    const remove = page.getByRole('button', { name: 'Delete file “browser-0.bin”' });
    await remove.click();
    const confirmation = page.getByRole('dialog');
    const confirm = confirmation.getByRole('button', { name: 'Delete file', exact: true });
    await expect(confirm).toHaveClass(/mar-ui-button--danger/);
    await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(confirmation).toHaveCount(0);
    await expect(remove).toBeVisible();
    expect(deletes).toBe(0);
    await remove.click();
    await confirm.click();
    await expect(remove).toHaveCount(0);
    expect(deletes).toBe(1);
  }
);

async function verifyConversationFileContextMenu(page: Page, format: 'text' | 'markdown') {
  const { source } = await openConversationFileThroughRelay(page, format);
  const markdown = format === 'markdown';
  const body = page.locator('body');
  if (markdown) {
    await source.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
  } else {
    await source.focus();
    await source.press('Home');
    await source.press('Shift+End');
    await expect(
      page.locator('[data-workspace-preview-quote-actions]').getByRole('button', { name: 'Quote' })
    ).toBeVisible();
  }
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('second body');
  const point = await page.evaluate(() => {
    document.addEventListener(
      'contextmenu',
      (event) =>
        window.setTimeout(() => {
          document.body.dataset.fileContext = `${event.isTrusted}:${event.defaultPrevented}`;
        }, 0),
      { capture: true, once: true }
    );
    const rect = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
    return { x: rect.left + 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: 'right' });
  const copy = page.getByRole('menuitem', { name: 'Copy', exact: true });
  await expect(body).toHaveAttribute('data-file-context', `true:${!markdown}`);
  if (markdown) {
    await expect(copy).toHaveCount(0);
    await expect(page.locator('[data-workspace-preview-quote-actions]:visible')).toHaveCount(0);
  } else {
    const quote = page.getByRole('menuitem', { name: 'Quote', exact: true });
    await expect(quote).toBeEnabled();
    await expect(page.getByRole('menuitem', { name: 'Paste', exact: true })).toBeDisabled();
    await copy.click();
    await expect(body).toHaveAttribute('data-copied-file-text', 'second body');
    await source.focus();
    await source.press('Home');
    await source.press('Shift+End');
    await page.mouse.click(point.x, point.y, { button: 'right' });
    await quote.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.composer-quote-tag')).toContainText('second body');
  }
}

// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue
test('Hosted Files offers Copy and Quote without Paste in plain-text previews', async ({
  page
}) => {
  await verifyConversationFileContextMenu(page, 'text');
});

// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue
test('Hosted Files keeps native context menus in rendered Markdown', async ({ page }) => {
  await verifyConversationFileContextMenu(page, 'markdown');
});

for (const theme of ['daylight', 'dark']) {
  test(`Hosted draft keeps its canvas and controls steady after history in ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    const refreshStarted = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const switchModels = Promise.withResolvers<void>();
    let catalogReads = 0;
    let firstTemplateModelReads = 0;
    await page.route('**/api/conversation-templates', (route) =>
      route.fulfill({
        json: { templates: ++catalogReads === 1 ? [template] : [template, alternate] }
      })
    );
    await page.route('**/conversation-templates/*/model-options', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith(`/${alternate.id}/model-options`)) {
        await switchModels.promise;
        return route.fulfill({ json: { models: [models[1]], defaultModelId: 'model-2' } });
      }
      if (++firstTemplateModelReads > 1) {
        refreshStarted.resolve();
        await refresh.promise;
      }
      return route.fulfill({ json: { models: [models[0]], defaultModelId: 'model-1' } });
    });

    const historyMessage = 'Previously sent message';
    await openHostedSend(page, {
      theme,
      historyTurns: [conversationHistoryTurn('session-1', historyMessage)]
    });
    const main = page.locator('#conversation-pane-conversation');
    const history = main.locator('.conversation-scroll');
    await expect(history.getByText(historyMessage)).toBeVisible();
    const historyCanvas = await history.evaluate(
      (element) => getComputedStyle(element).backgroundColor
    );
    const newChat = page.getByRole('button', { name: 'New chat', exact: true });
    const draft = main.locator('.conversation-entry-page');
    const input = draft.locator('textarea');
    const templateControl = draft.locator('.conversation-template-trigger');
    const modelControl = draft.locator('.conversation-model-slot .mar-ui-select__trigger');

    await newChat.click();
    await expect(modelControl).toHaveText('Model One High');
    await input.fill('Keep this draft while switching templates');
    await page.getByRole('button', { name: /Existing conversation/ }).click();
    await expect(history.getByText(historyMessage)).toBeVisible();
    await newChat.click();
    await expect(modelControl).toHaveText('Model One High');
    const draftCanvas = await draft.evaluate((element) => {
      for (let parent: Element | null = element; parent; parent = parent.parentElement) {
        const color = getComputedStyle(parent).backgroundColor;
        if (color !== 'rgba(0, 0, 0, 0)') return color;
      }
    });
    expect.soft(draftCanvas).toBe(historyCanvas);

    try {
      await templateControl.click();
      await refreshStarted.promise;
      const alternateItem = page.getByRole('menuitem', { name: alternate.name, exact: true });
      await expect(alternateItem).toBeVisible();
      await expect.soft(modelControl).toBeEnabled({ timeout: 1000 });
      await expect
        .soft(draft.locator('.conversation-model-slot [data-mar-icon="chevron-down"]'))
        .toBeVisible({ timeout: 1000 });
      await expect(modelControl).toHaveText('Model One High');

      await alternateItem.click();
      await expect(templateControl).toHaveText(alternate.name);
      await expect(modelControl).toBeDisabled();
      await expect(draft.locator('.mar-ui-select__suffix .mar-ui-select__loading')).toBeVisible();
      switchModels.resolve();
      await expect(modelControl).toHaveText('Model Two High');
      const refreshed = page.waitForResponse('**/conversation-templates/template-1/model-options');
      refresh.resolve();
      await refreshed;
      await expect(modelControl).toHaveText('Model Two High');
      await expect(modelControl).toBeEnabled();

      await templateControl.click();
      await page.getByRole('menuitem', { name: template.name, exact: true }).click();
      await expect(templateControl).toHaveText(template.name);
      await expect(modelControl).toHaveText('Model One High');
      await expect(input).toHaveValue('Keep this draft while switching templates');
      await expect(history).toHaveCount(0);
    } finally {
      refresh.resolve();
      switchModels.resolve();
    }
  });
}

test('A model refresh failure remains retryable after returning from history', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  const refreshStarted = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let modelReads = 0;
  await page.route('**/api/conversation-templates', (route) =>
    route.fulfill({ json: { templates: [template] } })
  );
  await page.route('**/conversation-templates/*/model-options', async (route) => {
    if (++modelReads === 2) {
      refreshStarted.resolve();
      await refresh.promise;
      return route.fulfill({ status: 503, json: { error: 'MODELS_UNAVAILABLE' } });
    }
    return route.fulfill({ json: { models, defaultModelId: 'model-1' } });
  });
  await openHostedSend(page);
  const newChat = page.getByRole('button', { name: 'New chat', exact: true });
  const draft = page.locator('.conversation-entry-page');
  const model = draft.locator('.conversation-model-slot .mar-ui-select__trigger');
  const retry = draft.getByRole('button', { name: 'Could not load models. Retry' });

  try {
    await newChat.click();
    await expect(model).toHaveText('Model One High');
    await draft.locator('.conversation-template-trigger').click();
    await refreshStarted.promise;
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /Existing conversation/ }).click();
    await expect(draft).toHaveCount(0);
    await newChat.click();
    await expect(model).toBeEnabled();
    refresh.resolve();
    await expect(retry).toBeVisible();
    await expect(model).toHaveText('Model One High');
    await retry.click();
    await expect.poll(() => modelReads).toBe(3);
    await expect(
      draft.locator('.conversation-model-slot [data-mar-icon="chevron-down"]')
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
  } finally {
    refresh.resolve();
  }
});

test('A late catalog refresh loads the replacement template models after returning from history', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  const refreshStarted = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let catalogReads = 0;
  await page.route('**/api/conversation-templates', async (route) => {
    if (++catalogReads === 1) return route.fulfill({ json: { templates: [template] } });
    refreshStarted.resolve();
    await refresh.promise;
    return route.fulfill({ json: { templates: [alternate] } });
  });
  await page.route('**/conversation-templates/*/model-options', (route) => {
    const index = route.request().url().endsWith(`/${alternate.id}/model-options`) ? 1 : 0;
    return route.fulfill({ json: { models: [models[index]], defaultModelId: models[index]!.id } });
  });
  await openHostedSend(page);
  const newChat = page.getByRole('button', { name: 'New chat', exact: true });
  const draft = page.locator('.conversation-entry-page');
  const templateControl = draft.locator('.conversation-template-trigger');
  const model = draft.locator('.conversation-model-slot .mar-ui-select__trigger');
  try {
    await newChat.click();
    await expect(model).toHaveText('Model One High');
    await templateControl.click();
    await refreshStarted.promise;
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /Existing conversation/ }).click();
    await expect(draft).toHaveCount(0);
    await newChat.click();
    await expect(model).toHaveText('Model One High');
    refresh.resolve();
    await expect(templateControl).toHaveText(alternate.name);
    await expect(model).toHaveText('Model Two High');
    await expect(model).toBeEnabled();
  } finally {
    refresh.resolve();
  }
});

for (const theme of ['daylight', 'dark']) {
  test(`Hosted Composer keeps its focus border through keyboard and mouse send in ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    const f = await openHostedSend(page, { theme });
    const shell = f.composer.locator('.composer-shell');
    try {
      await expect(f.input).toBeEditable();
      const idleBorder = await shell.evaluate(
        (element) => getComputedStyle(element).borderTopColor
      );
      await f.input.fill(f.prompt);
      const focusedBorder = await shell.evaluate(
        (element) => getComputedStyle(element).borderTopColor
      );
      expect(focusedBorder).not.toBe(idleBorder);

      await f.input.press('Enter');
      await expect.poll(() => f.requests.length).toBe(1);
      await expect(f.input).toHaveAttribute('readonly', '');
      await expect(f.input).toBeFocused();
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);
      f.reply(true);
      await expect(f.input).toBeEditable();
      await expect(f.input).toHaveValue(f.prompt);
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);

      await f.send.hover();
      await page.mouse.down();
      await expect(f.input).toBeFocused();
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);
      await page.mouse.up();
      await expect.poll(() => f.requests.length).toBe(2);
      await expect(f.input).toHaveAttribute('readonly', '');
      await expect(f.input).toBeFocused();
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);
      f.reply();
      await expect(f.input).toHaveValue('');
      await expect(f.input).toBeEditable();
      await expect(shell).toHaveCSS('border-top-color', focusedBorder);
      await f.input.blur();
      await expect(shell).toHaveCSS('border-top-color', idleBorder);
    } finally {
      f.release();
    }
  });
}

test('Hosted send displays only request feedback before Watch, including after HTTP settlement', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const f = await openHostedSend(page);
  try {
    await f.input.fill(f.prompt);
    await f.input.blur();
    await expect(f.send).toHaveCSS('background-color', 'rgb(36, 114, 212)');
    await expect(f.send).toHaveCSS('color', 'rgb(255, 255, 255)');
    const sendIconWidth = await f.send
      .locator('[data-mar-icon="send"]')
      .evaluate((icon) => parseFloat(getComputedStyle(icon).width));
    await page.screenshot({ path: testInfo.outputPath('chat-ready-dark.png') });
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    await expect(f.sending).toBeVisible();
    await expect(f.sending).toHaveCSS('color', 'rgb(77, 163, 255)');
    await expect(f.send).toBeDisabled();
    const spinner = f.send.locator('[data-mar-icon="loading-action"]');
    const spinnerWidth = await spinner.evaluate((icon) => parseFloat(getComputedStyle(icon).width));
    expect(spinnerWidth / sendIconWidth).toBeCloseTo(0.8, 1);
    await expect(spinner).toHaveCSS('animation-name', 'none');
    await f.composer.screenshot({ path: testInfo.outputPath('chat-sending-dark.png') });
    await expect(f.input).toHaveValue(f.prompt);
    await expect(f.message).toHaveCount(0);
    await expect(f.working.getByRole('status')).toHaveText('Sending…');
    await expect(f.working.locator('.mar-busy-indicator')).toHaveCSS('color', 'rgb(77, 163, 255)');
    await expect(f.elapsed).toHaveCount(0);
    await f.composer.evaluate((form: HTMLFormElement) => form.requestSubmit());

    f.reply(true);
    const error = page.locator('.mar-message--error');
    await expect(error).toBeVisible();
    await expect(f.sending).toHaveCount(0);
    await expect(f.input).toHaveValue(f.prompt);
    await expect(f.message).toHaveCount(0);
    await expect(f.working).toHaveCount(0);
    await expect(f.elapsed).toHaveCount(0);
    expect(f.requests).toHaveLength(1);
    await error.locator('.mar-ui-message__close').click();
    await expect(error).toHaveCount(0);

    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(2);
    expect(f.requests[1]?.clientMessageId).not.toBe(f.requests[0]?.clientMessageId);
    f.reply();
    await expect(f.sending).toHaveCount(0);
    await expect(f.input).toHaveValue('');
    await expect(f.message).toHaveCount(0);
    await expect(f.working).toHaveCount(0);
    await expect(f.elapsed).toHaveCount(0);

    await f.emitRun();
    await expect(f.message).toBeVisible();
    await expect(f.working).toBeVisible();
    await expect(f.working).toHaveCSS('color', 'rgb(77, 163, 255)');
    await expect(f.working.locator('.mar-busy-indicator')).toHaveCSS('color', 'rgb(77, 163, 255)');
    const stop = page.locator('.mar-composer-stop-action');
    await expect(stop).toHaveCSS('color', 'rgb(255, 98, 107)');
    const stopColors = await stop.evaluate((button) => {
      const style = getComputedStyle(button);
      return [style.backgroundColor, style.borderTopColor];
    });
    expect(stopColors.map(resolvedColorToHex)).toEqual(['#582c31', '#582c31']);
    await expect(f.elapsed).toBeVisible();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: testInfo.outputPath('chat-running-dark.png') });

    await f.emitRun('CANCELLING');
    await expect(f.working.getByRole('status')).toHaveText('Stopping');
    await expect(f.working.locator('.mar-busy-indicator')).toHaveCSS('color', 'rgb(77, 163, 255)');
    await expect(f.elapsed).toBeVisible();
  } finally {
    f.release();
  }
});

test('Hosted send shows Watch messages immediately but gives sending status priority over Run activity', async ({
  page
}) => {
  const f = await openHostedSend(page);
  try {
    await f.input.fill(f.prompt);
    await f.send.click();
    await expect.poll(() => f.requests.length).toBe(1);
    const ring = f.working.locator('.mar-busy-indicator');
    await f.emitRun();
    await expect(f.message).toBeVisible();
    await expect(f.working.getByRole('status')).toHaveText('Sending…');
    await expect(ring).toHaveCount(1);
    await expect(f.elapsed).toHaveCount(0);

    await f.emitRun('CANCELLING');
    await expect(f.working.getByRole('status')).toHaveText('Sending…');
    await expect(ring).toHaveCount(1);
    await expect(f.elapsed).toHaveCount(0);

    await f.emitRun('SUCCEEDED');
    await expect(f.working.getByRole('status')).toHaveText('Sending…');
    await expect(f.elapsed).toHaveCount(0);
    await expect(f.sending).toBeVisible();
    f.reply();
    await expect(f.sending).toHaveCount(0);
    await expect(f.input).toHaveValue('');
    await expect(f.message).toHaveCount(1);
    await expect(f.working).toHaveCount(0);
    await expect(f.elapsed).toHaveCount(0);
  } finally {
    f.release();
  }
});

for (const theme of ['daylight', 'dark']) {
  test(`Restored conversation stays editable during background refresh in ${theme}`, async ({
    page
  }, testInfo) => {
    const cachedMessage = 'Retained message';
    const snapshot = conversationSnapshotSchema.parse({
      nodeAppVersion: '0.11.31',
      conversation: {
        id: 'conversation-1',
        nodeId: 'node-1',
        sessionId: 'session-1',
        templateId: template.id,
        templateName: template.name,
        activeVersionId: 'version-1',
        title: 'A retained conversation',
        titleSource: 'CUSTOM',
        pinnedAt: null,
        status: 'ACTIVE',
        modelId: 'model-1',
        createdAt: 1,
        updatedAt: 1,
        lastActivityAt: 1,
        projectId: null,
        directoryVersion: 1,
        activity: { status: 'IDLE', version: 0, updatedAt: 0 }
      },
      template,
      run: null,
      turns: [conversationHistoryTurn('session-1', cachedMessage)],
      historyNextCursor: null,
      files: [],
      models,
      error: null,
      snapshotSequence: 1
    });
    let initialWatches = 0;
    const sent: string[] = [];
    let releaseWatch!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseWatch = resolve;
    });
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/hosted-template-fixture/current') return route.fulfill({ json: snapshot });
      if (path === '/api/conversations')
        return route.fulfill({ json: makeConversationDirectoryPage([snapshot.conversation]) });
      if (path === '/api/conversation-projects')
        return route.fulfill({ json: { items: [], nextCursor: null } });
      if (path.endsWith('/messages')) {
        sent.push(route.request().postDataJSON().prompt);
        return route.fulfill({
          json: { conversation: snapshot.conversation, queueItemId: 'queued' }
        });
      }
      if (path.endsWith('/watch')) {
        if (route.request().method() === 'DELETE') return route.fulfill({ json: {} });
        const body = route.request().postDataJSON();
        if (body.mode === 'initial') initialWatches++;
        await pending;
        return route.fulfill({
          json: {
            accepted: true,
            watchId: body.watchId,
            nodeGeneration: 'fixture-generation',
            expiresAt: Date.now() + 30_000
          }
        });
      }
      return route.fulfill({ status: 404, json: {} });
    });
    await page.goto(
      `${fixture.url}conversation-entry.html?existing=1&workspace-page=1&watch-pending=1&theme=${theme}`
    );
    const message = page.locator('.conversation-scroll').getByText(cachedMessage, { exact: true });
    const shell = page.locator('.composer-shell');
    const input = page.locator('.composer-input');
    const activity = page.locator('.composer-working');
    const activityColor = theme === 'daylight' ? 'rgb(0, 95, 214)' : 'rgb(77, 163, 255)';
    const send = page.locator('.conversation-send-button');
    let before: { backgroundColor: string; borderColor: string };
    try {
      await expect(message).toBeInViewport();
      await expect(
        page.locator('.conversation-loading-initial, .conversation-reload, .readonly-alert')
      ).toHaveCount(0);
      await expect(input).toBeEditable();
      await expect(activity).toHaveCount(0);
      before = await shell.evaluate((element) => {
        const { backgroundColor, borderColor } = getComputedStyle(element);
        return { backgroundColor, borderColor };
      });
      await input.fill('Keep this draft');
      await expect(send).toBeDisabled();
      const clipboardReads = await page.evaluateHandle(() => {
        let count = 0;
        navigator.clipboard.readText = async () => {
          count++;
          return 'Do not upload while waiting';
        };
        return () => count;
      });
      await input.press('Control+Alt+KeyV');
      expect(await clipboardReads.evaluate((reads) => reads())).toBe(0);
      await page.locator('.conversation-file-input').setInputFiles({
        name: 'late.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('late picker result')
      });
      await expect(page.locator('.conversation-attachments')).toHaveCount(0);
      await input.press('Enter');
      await expect(input).toHaveValue('Keep this draft');
      expect(sent).toEqual([]);
      await expect(input).toBeFocused();
      await expect(shell).toHaveCSS('border-top-color', activityColor);
      await page.locator('.composer').screenshot({
        path: testInfo.outputPath('composer-refresh.png'),
        animations: 'disabled'
      });
    } finally {
      releaseWatch();
    }
    await expect(send).toBeEnabled();
    await expect(message).toBeInViewport();
    expect(initialWatches).toBe(1);
    await expect(input).toHaveValue('Keep this draft');
    expect(sent).toEqual([]);
    await expect(input).not.toHaveAttribute('readonly', '');
    await expect(input).toBeFocused();
    await expect(shell).toHaveCSS('border-top-color', activityColor);
    await input.blur();
    await expect(shell).toHaveCSS('background-color', before.backgroundColor);
    await expect(shell).toHaveCSS('border-color', before.borderColor);
    await send.click();
    await expect(input).toHaveValue('');
    expect(sent).toEqual(['Keep this draft']);
  });
}

test('Hosted retry follows the Watch error even when inventory still reports an offline Node', async ({
  page
}) => {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/hosted-template-fixture/current')
      return route.fulfill({ json: { conversation: { id: 'conversation-1', nodeId: 'node-1' } } });
    if (path.endsWith('/watch') && route.request().method() === 'POST')
      return route.fulfill({
        status: 503,
        json: {
          error: {
            code: 'CONVERSATION_WATCH_FAILED',
            message: 'Watch failed.',
            requestId: 'watch-failure'
          }
        }
      });
    if (path === '/api/conversations')
      return route.fulfill({ json: makeConversationDirectoryPage([]) });
    return route.fulfill({ json: { items: [], nextCursor: null } });
  });
  await page.goto(
    `${fixture.url}conversation-entry.html?existing=1&workspace-page=1&watch-pending=1&initial-empty=1&node-offline=1`
  );
  const retry = page.locator('.conversation-reload');
  await expect(retry).toHaveAttribute('aria-description', /watch-failure/);
  await expect(retry).toHaveText('Failed to load. Retry');
});

for (const [width, theme, cached, failure] of [
  [1280, 'daylight', false, 'NODE_OFFLINE'],
  [390, 'dark', true, 'NODE_OFFLINE'],
  [1440, 'dark', true, 'CONVERSATION_WATCH_FAILED']
] as const) {
  test(`Hosted Watch centers the first load and retries inline at ${width} in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const conversation = {
      id: 'conversation-1',
      nodeId: 'node-1',
      sessionId: 'session-1',
      templateId: template.id,
      templateName: template.name,
      activeVersionId: 'version-1',
      title: 'Recoverable conversation',
      titleSource: 'CUSTOM' as const,
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
      pinnedAt: null,
      projectId: null,
      directoryVersion: 1,
      activity: { status: 'IDLE' as const, version: 0, updatedAt: 0 }
    };
    const snapshot = {
      nodeAppVersion: '0.11.31',
      conversation,
      template,
      turns: [],
      run: null,
      historyNextCursor: null,
      files: [],
      models,
      error: null,
      snapshotSequence: 1
    };
    const message = 'The latest message remains visible';
    const recovered = conversationSnapshotSchema.parse({
      ...snapshot,
      historyNextCursor: 'older-page',
      turns: [conversationHistoryTurn(conversation.sessionId, message)]
    });
    let initialRequests = 0;
    let releaseInitial!: () => void;
    const pendingInitial = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    let releaseRetry!: () => void;
    const retrying = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let releaseHistory!: () => void;
    const pendingHistory = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/hosted-template-fixture/current')
        return route.fulfill({ json: initialRequests > 1 ? recovered : snapshot });
      if (path === '/api/conversations')
        return route.fulfill({ json: makeConversationDirectoryPage([conversation]) });
      if (path === '/api/conversation-projects')
        return route.fulfill({ json: { items: [], nextCursor: null } });
      if (path.endsWith('/watch')) {
        if (route.request().method() === 'DELETE') return route.fulfill({ json: {} });
        const body = route.request().postDataJSON();
        if (body.mode === 'initial' && ++initialRequests === 1) {
          await pendingInitial;
          return route.fulfill({
            status: 503,
            json: {
              error: {
                code: failure,
                message: failure === 'NODE_OFFLINE' ? 'Node is offline.' : 'Watch failed.',
                details: 'Try again later.',
                requestId: 'hosted-watch-request'
              }
            }
          });
        }
        await retrying;
        return route.fulfill({
          json: {
            accepted: true,
            watchId: body.watchId,
            nodeGeneration: 'fixture-generation',
            expiresAt: Date.now() + 30_000
          }
        });
      }
      if (path.endsWith('/history')) {
        await pendingHistory;
        return route.fulfill({ json: { turns: [], nextCursor: null } });
      }
      return route.fulfill({ json: {} });
    });
    const scroll = page.locator('.conversation-main .conversation-scroll');
    const aside = page.locator('#conversation-aside');
    const asideBounds = () =>
      aside.evaluate(({ offsetLeft, offsetWidth }: HTMLElement) => [offsetLeft, offsetWidth]);
    let initialBounds: number[] | undefined;
    try {
      await page.goto(
        `${fixture.url}conversation-entry.html?existing=1&workspace-page=1&watch-pending=1&theme=${theme}${cached ? '' : '&initial-empty=1'}`
      );
      const loading = scroll.getByRole('status', { name: 'Loading conversation history…' });
      const indicator = loading.locator('.mar-busy-indicator');
      if (cached) {
        await expect(page.locator('.composer-input')).toBeEditable();
        if (width < 768) await page.locator('[aria-controls="conversation-aside"]').click();
        await expect(page.locator('.files-drop-target')).toBeDisabled();
        if (width < 768) await page.locator('#conversation-aside .workbench-aside-back').click();
        await expect(loading).toHaveCount(0);
        await expect(page.locator('.composer-working')).toHaveCount(0);
      } else {
        await expect(loading).toHaveClass(/mar-page-loading-state/);
        await expectHostedReadRing(indicator, 1.25);
        const viewport = (await scroll.boundingBox())!;
        const spinner = (await indicator.boundingBox())!;
        expect(
          Math.abs(spinner.x + spinner.width / 2 - viewport.x - viewport.width / 2)
        ).toBeLessThan(1);
        expect(
          Math.abs(spinner.y + spinner.height / 2 - viewport.y - viewport.height / 2)
        ).toBeLessThan(1);
      }
      if (width >= 768) {
        await expect(aside).toBeVisible();
        initialBounds = await asideBounds();
      }
    } finally {
      releaseInitial();
    }
    const retry = page.locator('.conversation-reload');
    const retryLabel = failure === 'NODE_OFFLINE' ? 'Node offline. Retry' : 'Failed to load. Retry';
    await expect(retry).toHaveText(retryLabel);
    if (initialBounds) expect(await asideBounds()).toEqual(initialBounds);
    await expect(retry).toHaveAttribute('aria-description', /hosted-watch-request/);
    await expect(page.locator('.readonly-alert')).toHaveCount(0);
    const status = page.locator('.composer-working');
    if (cached) {
      await expect(page.locator('.composer-input')).not.toBeEditable();
      await expect(page.locator('.composer-input')).toHaveAttribute('placeholder', '');
    }
    if (cached && failure === 'NODE_OFFLINE') {
      await expect(status).toHaveText('Node offline');
      const secondary = await status.evaluate((el) =>
        getComputedStyle(el).getPropertyValue('--mar-text-secondary').trim()
      );
      expect(
        resolvedColorToHex(
          await status.getByRole('status').evaluate((el) => getComputedStyle(el).color)
        )
      ).toBe(secondary.startsWith('#') ? secondary.toLowerCase() : resolvedColorToHex(secondary));
      await expect(status.locator('[data-mar-icon="connection-off"]')).toBeVisible();
      await expect(status.locator('.mar-busy-indicator')).toHaveCount(0);
    } else await expect(status).toHaveCount(0);
    await expect(page.locator('.mar-message')).toHaveCount(0);
    async function expectRetryCentered() {
      await expect
        .poll(() =>
          retry.evaluate((button) => {
            const { x, y, width, height } = button.getBoundingClientRect();
            const viewport = button.closest('.conversation-scroll')!.getBoundingClientRect();
            return Math.max(
              Math.abs(x + width / 2 - (viewport.x + viewport.width / 2)),
              Math.abs(y + height / 2 - (viewport.y + viewport.height / 2))
            );
          })
        )
        .toBeLessThan(2);
    }
    await expectRetryCentered();
    if (!cached) {
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await expect(retry).toHaveCount(0);
      const progress = scroll.getByRole('status').filter({ hasText: 'Connection interrupted' });
      await expect(progress).toBeInViewport();
      await expect(scroll.locator('.mar-busy-indicator')).toHaveCount(0);
      await expect(status).toHaveCount(0);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(progress).toHaveCount(0);
      await expectRetryCentered();
    }
    await page.screenshot({
      path: testInfo.outputPath(`hosted-watch-failed-${width}-${theme}.png`),
      animations: 'disabled'
    });
    try {
      await retry.click();
      await expect(retry).toHaveAttribute('aria-busy', 'true');
      await expect(retry).toBeDisabled();
      if (failure === 'NODE_OFFLINE') {
        await expect(retry).toHaveText(retryLabel);
        await expect(retry.locator('.mar-busy-indicator')).toHaveCount(0);
      } else await expectHostedReadRing(retry.locator('.mar-busy-indicator'));
      await expect(status).toHaveCount(0);
      await expectRetryCentered();
      await page.screenshot({
        path: testInfo.outputPath(`hosted-watch-retrying-${width}-${theme}.png`),
        animations: 'disabled'
      });
      expect(initialRequests).toBe(2);
    } finally {
      releaseRetry();
    }
    await expect(retry).toHaveCount(0);
    if (initialBounds) expect(await asideBounds()).toEqual(initialBounds);
    await expect(status).toHaveCount(0);
    if (width < 768) await page.locator('[aria-controls="conversation-aside"]').click();
    await expect(page.locator('.files-drop-target')).toBeEnabled();
    if (width < 768) await page.locator('#conversation-aside .workbench-aside-back').click();
    await expect(page.locator('.composer-input')).not.toHaveAttribute('readonly', '');
    await expect(page.locator('.mar-message')).toHaveCount(0);
    const earlier = scroll.getByRole('status', { name: 'Loading earlier messages…' });
    try {
      await expect(earlier).toBeVisible();
      await expect(scroll.getByText(message)).toBeInViewport();
      const topGap = await earlier.evaluate((row) => {
        const content = row.closest('.conversation-scroll-content')!;
        return row.getBoundingClientRect().top - content.getBoundingClientRect().top;
      });
      expect(topGap).toBeGreaterThanOrEqual(8);
    } finally {
      releaseHistory();
    }
    await expect(earlier).toHaveCount(0);
    const inset = await scroll.evaluate((element) => {
      // Resolve the shared gutter in the same containing block, including CSS subpixel rounding.
      const probe = document.createElement('div');
      probe.style.paddingInline = window.matchMedia('(min-width: 768px)').matches
        ? 'clamp(0.8rem, 4%, 2.5rem)'
        : 'clamp(1rem, 4vw, 2.5rem)';
      element.after(probe);
      const workspace = parseFloat(getComputedStyle(probe).paddingInlineStart);
      probe.remove();
      const style = getComputedStyle(element);
      return {
        start: parseFloat(style.paddingInlineStart),
        end: parseFloat(style.paddingInlineEnd),
        workspace
      };
    });
    expect(inset.start).toBeCloseTo(inset.workspace);
    expect(inset.end).toBeCloseTo(inset.workspace);
  });
}

for (const [width, theme] of [
  [1280, 'daylight'],
  [1280, 'dark'],
  [390, 'dark']
] as const) {
  test(`Hosted model and template share neutral dropdown triggers at ${width} in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const availableModels =
      width < 768
        ? ([
            models[0],
            { ...models[1], name: 'Model Two — Extended configuration for research and analysis' }
          ] as const)
        : models;
    const currentModelName = availableModels[1].name;
    const { modelControl } = await openEntry(page, template.name, theme, availableModels);
    const templateControl = page.locator('.conversation-template-trigger');
    await page.mouse.move(0, 0);
    const colors = await modelControl.evaluate((element) => {
      const probe = document.createElement('span');
      element.append(probe);
      const color = (token: string) => {
        probe.style.color = `var(${token})`;
        return getComputedStyle(probe).color;
      };
      const values = {
        hover: color('--mar-action-hover-overlay'),
        focus: color('--mar-control-focus'),
        label: color('--mar-text-primary'),
        arrow: color('--mar-text-secondary'),
        selected: color('--mar-fill-selection')
      };
      probe.remove();
      return values;
    });
    const modelSurface = page.locator('.conversation-model-slot .mar-ui-select__field');
    for (const trigger of [templateControl, modelSurface]) {
      await page.mouse.move(0, 0);
      await expect(trigger).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(trigger).toHaveCSS('color', colors.label);
      await expect(trigger.locator('[data-mar-icon="chevron-down"]')).toHaveCSS(
        'color',
        colors.arrow
      );
      await trigger.hover();
      await expect(trigger).toHaveCSS('background-color', colors.hover);
      await expect(trigger).toHaveCSS('box-shadow', 'none');
    }
    await modelControl.click();
    await page.mouse.move(0, 0);
    await expect(modelControl).toHaveAttribute('aria-expanded', 'true');
    await expect(modelSurface).toHaveCSS('background-color', colors.hover);
    const current = page.getByRole('option', { name: currentModelName, exact: true });
    await expect(current).toHaveClass(/composer-model-effort-option-selected/);
    await expect(current).toHaveCSS('background-color', colors.selected);
    if (width < 768) {
      const triggerLabel = modelControl.locator(':scope > span');
      expect(await triggerLabel.evaluate((label) => label.scrollWidth > label.clientWidth)).toBe(
        true
      );
      expect(
        await current.getByText(currentModelName, { exact: true }).evaluate((label) => {
          const menu = label.closest('[role="listbox"]')!.getBoundingClientRect();
          const rect = label.getBoundingClientRect();
          return (
            label.scrollWidth <= label.clientWidth &&
            rect.left >= menu.left &&
            rect.right <= menu.right &&
            menu.right <= innerWidth
          );
        })
      ).toBe(true);
    }
    await page.screenshot({
      path: testInfo.outputPath('hosted-model-expanded.png'),
      animations: 'disabled'
    });
    await page.keyboard.press('Escape');
    await expect(modelControl).toHaveAttribute('aria-expanded', 'false');
    await expect(modelControl).toBeFocused();
    await expect(modelControl).toHaveText(currentModelName + ' High');
    await templateControl.click();
    await page.mouse.move(0, 0);
    await expect(templateControl).toHaveAttribute('aria-expanded', 'true');
    await expect(templateControl).toHaveCSS('background-color', colors.hover);
    await expect(templateControl).toHaveCSS('box-shadow', 'none');
    await expect(page.getByRole('menuitem', { name: template.name, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(templateControl).toHaveAttribute('aria-expanded', 'false');
    await expect(templateControl).toBeFocused();
    // Escape returns focus after a pointer click without necessarily switching input modality.
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    for (const trigger of [modelControl, templateControl]) {
      const surface = trigger === modelControl ? modelSurface : trigger;
      await page.keyboard.press('Tab');
      await expect(trigger).toBeFocused();
      await expect(surface).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(surface).toHaveCSS('outline-style', 'solid');
      await expect(surface).toHaveCSS('outline-color', colors.focus);
      await page.keyboard.press('Enter');
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await page.keyboard.press('Escape');
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await expect(trigger).toBeFocused();
      await expect(surface).toHaveCSS('outline-color', colors.focus);
    }
    await expect(modelControl).toHaveText(currentModelName + ' High');
  });
}

for (const width of [1280, 390]) {
  for (const theme of ['daylight', 'dark']) {
    test(`Existing template switch preserves drafts and uses the same Node at ${width} in ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      const target = { ...alternate, currentVersionId: 'version-2' };
      let current = {
        nodeAppVersion: '0.11.31',
        conversation: {
          id: 'conversation-1',
          nodeId: 'node-1',
          sessionId: 'session-1',
          templateId: template.id,
          templateName: template.name,
          activeVersionId: 'version-1',
          title: 'A retained conversation',
          titleSource: 'CUSTOM',
          pinnedAt: null,
          status: 'ACTIVE',
          modelId: 'model-1',
          createdAt: 1,
          updatedAt: 1,
          lastActivityAt: 1,
          projectId: null,
          directoryVersion: 1,
          activity: { status: 'IDLE', version: 0, updatedAt: 0 }
        },
        template,
        run: null,
        turns: [],
        historyNextCursor: null,
        files: [],
        models,
        error: null,
        snapshotSequence: 1
      };
      const writes: unknown[] = [];
      let watchCount = 0;
      let rejectSwitch = false;
      await page.route('**/api/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/api/hosted-template-fixture/current')
          return route.fulfill({ json: current });
        if (path === '/api/conversation-templates')
          return route.fulfill({
            json: {
              templates: [
                template,
                target,
                {
                  ...target,
                  id: 'foreign-template',
                  nodeId: 'node-other',
                  name: 'Other host template'
                }
              ]
            }
          });
        if (path.endsWith('/watch')) {
          const body = route.request().postDataJSON();
          if (route.request().method() === 'POST' && body.mode === 'initial') watchCount += 1;
          return route.fulfill({
            json: {
              accepted: true,
              watchId: body.watchId,
              nodeGeneration: 'fixture-generation',
              expiresAt: Date.now() + 30_000
            }
          });
        }
        if (path.endsWith('/template')) {
          writes.push(route.request().postDataJSON());
          if (rejectSwitch)
            return route.fulfill({
              status: 409,
              json: {
                error: {
                  code: 'CONVERSATION_QUOTA_EXCEEDED',
                  message: 'The target quota is too small.'
                }
              }
            });
          current = {
            ...current,
            template: target,
            snapshotSequence: 2,
            conversation: {
              ...current.conversation,
              templateId: target.id,
              templateName: target.name,
              activeVersionId: 'version-2',
              modelId: 'model-2',
              updatedAt: 2
            }
          };
          return route.fulfill({
            json: { conversation: current.conversation, template: target, models }
          });
        }
        return route.fulfill({
          status: 404,
          json: { error: { code: 'ROUTE_NOT_FOUND', message: 'Unexpected fixture route.' } }
        });
      });
      await page.goto(`${fixture.url}conversation-entry.html?existing=1&theme=${theme}`);
      const textarea = page.getByPlaceholder(
        'Type @ to mention files or folders, or $ to reference secrets and ask MAR Agent…'
      );
      await expect(textarea).toBeEnabled();
      await textarea.fill('Keep this unsent draft');
      const selector = page.locator('.conversation-template-trigger');
      await expect(selector.locator('[data-mar-icon="environment-link"]')).toHaveCSS(
        'width',
        '14px'
      );
      await expect(selector.locator('[data-mar-icon="environment-link"]')).toHaveCSS(
        'height',
        '14px'
      );
      await selector.click();
      await expect(page.getByRole('menuitem', { name: 'Other host template' })).toHaveCount(0);
      await page.getByRole('menuitem', { name: target.name, exact: true }).click();
      await expect(page.locator('.mar-message-box')).toContainText(
        'Existing history and files will be kept'
      );
      await expect(page.locator('.mar-message-box')).toContainText('apply to the next run');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page.locator('.mar-message-box')).toBeHidden();
      expect(writes).toEqual([]);
      await expect(textarea).toHaveValue('Keep this unsent draft');
      await selector.click();
      await page.getByRole('menuitem', { name: target.name, exact: true }).click();
      await page.getByRole('button', { name: 'Switch environment', exact: true }).click();
      await expect(selector).toContainText(target.name);
      await expect(textarea).toBeEnabled();
      await expect(textarea).toHaveValue('Keep this unsent draft');
      await expect(page.locator('.conversation-model-slot .mar-ui-select__trigger')).toContainText(
        'Model Two'
      );
      expect(writes).toEqual([{ expectedTemplateId: template.id, templateId: target.id }]);
      expect(watchCount).toBe(2);
      await expect(page.locator('.mar-message--success')).toHaveCount(0);
      await expect(page.locator('.mar-message-box')).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width
      );
      await page
        .locator('.composer-host > .composer')
        .screenshot({ path: testInfo.outputPath('template-switched.png') });
      rejectSwitch = true;
      await selector.click();
      await page.getByRole('menuitem', { name: template.name, exact: true }).click();
      await page.getByRole('button', { name: 'Switch environment', exact: true }).click();
      await expect(page.locator('.mar-message--error')).toBeVisible();
      await expect(selector).toContainText(target.name);
      await expect(textarea).toHaveValue('Keep this unsent draft');
      expect(watchCount).toBe(2);
    });
  }
}

test('Opening the real template menu preserves the selected model and submits it after refresh', async ({
  page
}) => {
  const f = await openEntry(page);
  await refreshCatalog(page, f);
  expect(f.modelReads()).toBe(2);
  await expect(f.modelControl).toHaveText('Model Two High');
  await sendDraft(page, f);
  expect(f.creations[0]).toMatchObject({ templateId: template.id, modelId: 'model-2' });
});

test('A failed menu catalog refresh preserves the model and unknown create identity', async ({
  page
}) => {
  const f = await openEntry(page);
  await sendDraft(page, f);
  f.state.failCatalog = true;
  await refreshCatalog(page, f);
  expect(f.modelReads()).toBe(1);
  await expect(f.modelControl).toHaveText('Model Two High');
  await expect(page.locator('.mar-message--error').last()).toContainText(
    'Hosted entry fixture request failed'
  );
  await sendDraft(page, f);
  expect(f.creations[1]).toEqual(f.creations[0]);
});

test('Menu refresh falls back for an unavailable model and a real template switch loads the default', async ({
  page
}) => {
  const f = await openEntry(page);
  await sendDraft(page, f);
  f.state.modelAvailable = false;
  await refreshCatalog(page, f);
  await expect(f.modelControl).toHaveText('Model One High');
  await sendDraft(page, f);
  expect(f.creations[1]?.modelId).toBe('model-1');
  expect(f.creations[1]?.clientRequestId).not.toBe(f.creations[0]?.clientRequestId);

  f.state.modelAvailable = true;
  f.state.alternateAvailable = true;
  await refreshCatalog(page, f);
  await page.keyboard.press('Escape');
  await f.modelControl.click();
  await page.getByRole('option', { name: 'Model Two', exact: true }).click();
  await expect(f.modelControl).toHaveText('Model Two High');
  await refreshCatalog(page, f);
  await page.getByRole('menuitem', { name: alternate.name, exact: true }).click();
  await expect(page.locator('.conversation-template-trigger')).toHaveText(alternate.name);
  await expect(f.modelControl).toHaveText('Model One High');
  await sendDraft(page, f);
  expect(f.creations[2]).toMatchObject({ templateId: alternate.id, modelId: 'model-1' });
  expect(f.creations[0]?.secretDraftId).toBeTruthy();
  expect(new Set(f.creations.map((body) => body.secretDraftId)).size).toBe(1);
});

for (const width of [1280, 390]) {
  for (const theme of ['daylight', 'dark']) {
    test(`Template menu does not overlap its name tooltip at ${width} in ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      const name = 'Office documents and research with a long template name';
      await openEntry(page, name, theme);
      await page.clock.install();
      const trigger = page.locator('.conversation-template-trigger');
      const tooltip = page.locator('.mar-tooltip:visible');
      await trigger.hover();
      await page.clock.fastForward(1000);
      await expect(tooltip).toContainText(name);
      await trigger.click();
      await expect(page.getByRole('menuitem', { name, exact: true })).toBeVisible();
      await page.mouse.move(0, 0);
      await trigger.hover();
      await page.clock.fastForward(1000);
      await expect(tooltip).toHaveCount(0);
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await page.screenshot({ path: testInfo.outputPath('template-menu-open.png') });
      await page.keyboard.press('Escape');
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await page.mouse.move(0, 0);
      await trigger.hover();
      await page.clock.fastForward(1000);
      await expect(tooltip).toContainText(name);
      await trigger.press('Enter');
      await expect(page.getByRole('menuitem', { name, exact: true })).toBeVisible();
      await page.clock.fastForward(1000);
      await expect(tooltip).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    });

    test(`Hosted template presentation stays aligned before and after creation at ${width} in ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      const name = '日常办公 Office documents and research with a long template name';
      await openEntry(page, name, theme);
      const draftTemplate = page.locator('.conversation-template-trigger');
      await expect(draftTemplate.locator('[data-mar-icon="environment-link"]')).toBeVisible();
      await expect(draftTemplate.locator('[data-mar-icon="environment-link"]')).toHaveCSS(
        'width',
        '14px'
      );
      await expect(draftTemplate.locator('[data-mar-icon="environment-link"]')).toHaveCSS(
        'height',
        '14px'
      );
      await expect(draftTemplate.locator('[data-mar-icon="chevron-down"]')).toBeVisible();
      await expect(draftTemplate).toHaveAccessibleName('Choose environment');
      await expect(draftTemplate).toBeEnabled();
      const draftStyle = await draftTemplate.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          background: style.backgroundColor,
          fontSize: style.fontSize,
          height: element.getBoundingClientRect().height
        };
      });

      async function assertToolbar(templateSelector: string) {
        const templateControl = page.locator(templateSelector);
        const toolbar = page.locator('.conversation-composer-toolbar');
        const attachment = (await toolbar.locator('.conversation-icon-button').boundingBox())!;
        if (width < 768) {
          const icon = toolbar.locator('.conversation-icon-button [data-mar-icon="plus"]');
          await expect(icon).toHaveCSS('width', '16px');
          await expect(icon).toHaveCSS('height', '16px');
        }
        const templateBox = (await templateControl.boundingBox())!;
        const model = (await toolbar
          .locator('.conversation-model-slot .mar-ui-select__trigger')
          .boundingBox())!;
        const send = (await toolbar.locator('.conversation-send-button').boundingBox())!;
        expect(attachment.x + attachment.width).toBeLessThanOrEqual(model.x);
        expect(templateBox.x + templateBox.width).toBeLessThanOrEqual(send.x);
        expect(model.x + model.width).toBeLessThanOrEqual(templateBox.x);
        expect(
          Math.abs(templateBox.y + templateBox.height / 2 - model.y - model.height / 2)
        ).toBeLessThan(1);
        expect(send.x + send.width).toBeLessThanOrEqual(width);
        const label = templateControl.locator(':scope > span');
        expect((await label.boundingBox())!.width).toBeGreaterThan(20);
        await expect(label).toHaveText(name);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width
        );
      }

      await page.mouse.move(0, 0);
      await assertToolbar('.conversation-template-trigger');
      await page
        .locator('.composer-host > .composer')
        .screenshot({ path: testInfo.outputPath('new.png') });
      await draftTemplate.click();
      await expect(page.getByRole('menuitem', { name, exact: true })).toBeVisible();
      await page.keyboard.press('Escape');

      const query = new URLSearchParams({ hosted: '1', theme, 'template-name': name });
      if (width < 768) query.set('mobile', '1');
      await page.goto(`${fixture.url}visual-alignment.html?${query}`);
      const savedTemplate = page.locator('.conversation-template-trigger');
      await expect(savedTemplate).toBeVisible();
      await expect(savedTemplate).toBeDisabled();
      await expect(savedTemplate).toHaveAccessibleName('Choose environment');
      await expect(savedTemplate).toHaveAccessibleDescription(name);
      const disabledColor = await savedTemplate.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-text-disabled)';
        element.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(savedTemplate).toHaveCSS('color', disabledColor);
      await expect(savedTemplate).toHaveCSS('background-color', draftStyle.background);
      await expect(savedTemplate).toHaveCSS('font-size', draftStyle.fontSize);
      expect((await savedTemplate.boundingBox())!.height).toBe(draftStyle.height);
      await expect(savedTemplate.locator('[data-mar-icon="environment-link"]')).toBeVisible();
      await expect(savedTemplate.locator('[data-mar-icon="environment-link"]')).toHaveCSS(
        'width',
        '14px'
      );
      await expect(savedTemplate.locator('[data-mar-icon="environment-link"]')).toHaveCSS(
        'height',
        '14px'
      );
      await expect(savedTemplate.locator('[data-mar-icon="chevron-down"]')).toBeVisible();
      for (const iconName of ['environment-link', 'chevron-down']) {
        await expect(savedTemplate.locator(`[data-mar-icon="${iconName}"]`)).toHaveCSS(
          'color',
          disabledColor
        );
      }
      await assertToolbar('.conversation-template-trigger');
      await page
        .locator('.composer-host > .composer')
        .screenshot({ path: testInfo.outputPath('existing.png') });
      await savedTemplate.hover();
      await expect(page.locator('.mar-tooltip:visible')).toContainText(name);
      await expect(savedTemplate).toHaveCSS('background-color', draftStyle.background);
      await expect(savedTemplate).toHaveCSS('box-shadow', 'none');
      const savedBox = (await savedTemplate.boundingBox())!;
      await page.mouse.click(savedBox.x + savedBox.width / 2, savedBox.y + savedBox.height / 2);
      await expect(page.getByRole('menu')).toHaveCount(0);
    });
  }
}

for (const [width, decision] of [
  [1280, 'APPROVED'],
  [390, 'REJECTED']
] as const) {
  test(`Hosted approval binds its decision to the current Run at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const f = await openHostedSend(page, { theme: width === 390 ? 'dark' : 'daylight' });
    const decisions: unknown[] = [];
    await page.route('**/conversations/conversation-1/approval', (route) => {
      decisions.push(route.request().postDataJSON());
      return route.fulfill({ json: { decided: true } });
    });
    try {
      await f.input.fill(f.prompt);
      await f.send.click();
      await expect.poll(() => f.requests.length).toBe(1);
      await f.emitRun();
      f.reply();
      await expect(f.message).toBeVisible();
      const approvalId = 'mar-agent:review';
      const publish = (pending: boolean) =>
        f.emit({
          kind: 'runtime',
          runtimeEvent: {
            kind: 'ITEM',
            executionId: f.run.id,
            turnId: 'turn-1',
            sequence: 2,
            createdAt: Date.now(),
            payload: {
              item: {
                itemId: 'approval:' + approvalId,
                kind: 'approval_request',
                status: pending ? 'PENDING' : 'COMPLETED',
                merge: true,
                payload: pending
                  ? {
                      approvalId,
                      approvalStatus: 'PENDING',
                      approval: {
                        toolName: 'mar_send_notification',
                        reason: 'Check this report.',
                        input: { message: 'Summary' }
                      },
                      expiresAt: Date.now() + 600000
                    }
                  : { approvalId, approvalStatus: decision }
              }
            }
          }
        });
      await publish(true);
      const card = page.locator('.approval-item-card');
      await expect(card).toContainText('Check this report.');
      await card
        .getByRole('button')
        .nth(decision === 'APPROVED' ? 0 : 1)
        .click();
      await expect.poll(() => decisions).toEqual([{ runId: f.run.id, approvalId, decision }]);
      await publish(false);
      await expect(card.getByRole('button')).toHaveCount(0);
      await expect(card).toContainText('Check this report.');
    } finally {
      f.release();
    }
  });
}

for (const theme of ['dark', 'daylight'])
  test(`Conversation HTML preserves document colors in ${theme} during initial load and reload`, async ({
    page
  }) => {
    await page.emulateMedia({ colorScheme: null });
    await page.setViewportSize({ width: 1280, height: 850 });
    const source = await previewFiles(page);
    const turn = conversationHistoryTurn('session-1', 'Preview');
    turn.items.push({
      ...turn.items[0]!,
      id: 'site',
      kind: 'assistant_message',
      payload: { text: '[Site](/workspace/files/two.htm)', format: 'markdown', model: null }
    });
    await openHostedSend(page, { theme, historyTurns: [turn], previewFiles: source.projections });
    const aside = page.locator('#conversation-aside');
    const body = aside.locator('.html-preview-body');
    const frame = body.frameLocator('iframe:not([inert])').frameLocator('iframe');
    async function pixel() {
      const image = await body.screenshot();
      return page.evaluate(async (base64) => {
        const img = new Image();
        img.src = 'data:image/png;base64,' + base64;
        await img.decode();
        const ctx = document.createElement('canvas').getContext('2d')!;
        ctx.drawImage(img, -Math.floor(img.width / 2), -Math.floor(img.height / 2));
        const [r, g, b] = ctx.getImageData(30, 0, 1, 1).data;
        return 'rgb(' + r + ', ' + g + ', ' + b + ')';
      }, image.toString('base64'));
    }
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let count = 0;
    await page.route('**/files/two.htm', async (route) => {
      await gates[count++]?.promise;
      await route.fallback();
    });
    try {
      await page.getByText('Site', { exact: true }).click();
      await expect.poll(() => count).toBe(1);
      const surface = await aside
        .locator('.html-browser')
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      await expect(page.locator('html')).toHaveCSS(
        'color-scheme',
        theme === 'dark' ? 'dark' : 'light'
      );
      expect(await pixel()).toBe(surface);
      gates[0]!.resolve();
      await expect(frame.getByText('Second')).toBeVisible();
      const black = 'rgb(0, 0, 0)';
      const white = 'rgb(255, 255, 255)';
      expect.soft(await pixel()).toBe(white);
      expect
        .soft(await frame.locator('body').evaluate((el) => getComputedStyle(el).color))
        .toBe(black);
      await source.update(
        'two.htm',
        '<body style="background:rgb(13, 58, 90);color:white">Styled</body>'
      );
      await aside.getByRole('button', { name: 'Reload', exact: true }).click();
      await expect.poll(() => count).toBe(2);
      expect.soft(await pixel()).toBe(white);
      gates[1]!.resolve();
      await expect(frame.getByText('Styled')).toBeVisible();
      expect(await pixel()).toBe('rgb(13, 58, 90)');
      const cases = [
        ['Dark text', '<body style="color:#222">Dark text</body>', 'rgb(34, 34, 34)', white],
        // Keep the canvas sample inside the card without styling html or body.
        ['Card', '<article style="background:white;min-height:80vh">Card</article>', black, white],
        ['White body', '<body style="background:white">White body</body>', black, white],
        [
          'Dark page',
          '<style>:root{color-scheme:dark;background:#222}</style><p>Dark page</p>',
          white,
          'rgb(34, 34, 34)'
        ]
      ] as const;
      for (const [label, html, text, canvas] of cases) {
        await source.update('two.htm', html);
        await aside.getByRole('button', { name: 'Reload', exact: true }).click();
        const element = frame.getByText(label, { exact: true });
        await expect(element).toBeVisible();
        expect.soft(await element.evaluate((el) => getComputedStyle(el).color), label).toBe(text);
        expect.soft(await pixel(), label).toBe(canvas);
      }
    } finally {
      for (const gate of gates) gate.resolve();
    }
  });

test('Conversation HTML serves a nested site over HTTP and coalesces burst edits', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const source = await previewFiles(page);
  const turn = conversationHistoryTurn('session-1', 'Build a site');
  turn.items.push({
    ...turn.items[0]!,
    id: 'nested',
    kind: 'assistant_message',
    payload: { text: '[Site](/workspace/files/demo/start.html)', format: 'markdown', model: null }
  });
  await openHostedSend(page, {
    previewFiles: source.projections,
    historyTurns: [turn]
  });
  const changes: number[] = [];
  source.onChange(async () => {
    changes.push(performance.now());
  });
  await page.getByText('Site', { exact: true }).click();
  const frame = page
    .locator('#conversation-aside')
    .frameLocator('iframe:not([inert])')
    .frameLocator('iframe');
  await expect(frame.locator('output')).toHaveText('总计 52');
  await expect(frame.getByAltText('sample')).toHaveJSProperty('naturalWidth', 23);
  await frame.getByLabel('Draft').fill('unsaved');
  await source.update('two.htm', 'unrelated');
  await source.update('demo/数据.json', '{"value":11}');
  await source.update('demo/数据.json', '{"value":12}');
  const start = performance.now();
  await source.update('dynamic.mjs', 'export const value=50');
  await expect(frame.locator('output')).toHaveText('总计 62');
  expect(changes).toHaveLength(1);
  expect(changes[0]! - start).toBeGreaterThanOrEqual(980);
  await expect(frame.getByLabel('Draft')).toHaveValue('');
  await frame.getByText('Show detail').click();
  await expect(frame.locator('#result')).toHaveText('7:中文');
  const aside = page.locator('#conversation-aside');
  await aside.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(frame.locator('#result')).toHaveText('');
  await aside.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(frame.locator('#result')).toHaveText('7:中文');
  await frame.getByLabel('Draft').fill('retain on anchor');
  await frame.getByText('Note', { exact: true }).click();
  await expect(frame.getByLabel('Draft')).toHaveValue('retain on anchor');
  await source.update('demo/数据.json', '{"value":20}');
  await expect(frame.locator('output')).toHaveText('总计 70');
  await expect(frame.locator('#result')).toHaveText('7:中文');
  expect(changes).toHaveLength(2);
  const popup = page.waitForEvent('popup');
  await aside.getByRole('button', { name: 'Open in browser' }).click();
  const external = await popup;
  const url = new URL(external.url());
  expect(url.pathname).toBe(
    '/api/nodes/node-1/conversations/conversation-1/html-preview/demo/start.html'
  );
  expect(url.searchParams.get('name')).toBe('中文');
  expect(url.hash).toBe('#note');
  const content = external.frameLocator('iframe');
  await expect(content.locator('#result')).toHaveText('7:中文');
  await expect(content.locator('output')).toHaveText('总计 70');
  await expect(content.getByAltText('sample')).toHaveJSProperty('naturalWidth', 23);
  await source.update('demo/数据.json', '{"value":21}');
  await expect(content.locator('output')).toHaveText('总计 71');
  await expect(frame.locator('output')).toHaveText('总计 71');
  await external.close();
});

test('Conversation HTML streams resources and reloads changes without resetting unchanged pages or navigation', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.clock.install();
  const source = await previewFiles(page);
  const turn = conversationHistoryTurn('session-1', 'Generate HTML');
  turn.items.push({
    ...turn.items[0]!,
    id: 'report',
    kind: 'assistant_message',
    payload: { text: '[Report](/workspace/files/one.html)', format: 'markdown', model: null }
  });
  const checks: string[] = [];
  await page.route('**/conversations/conversation-1/files/metadata?*', (route) => {
    checks.push(new URL(route.request().url()).searchParams.get('path')!);
    return route.fallback();
  });
  await openHostedSend(page, { paged: true, historyTurns: [turn] });
  const notifications: string[] = [];
  source.onChange(async (previewId) => {
    notifications.push(previewId);
  });
  const aside = page.locator('#conversation-aside');
  await page.getByText('Report', { exact: true }).click();
  const frame = aside.frameLocator('iframe:not([inert])').frameLocator('iframe');
  await frame.getByRole('button', { name: 'Change' }).click();
  const tab = aside.getByRole('tab', { name: /Clicked/ });
  await expect(tab).toBeVisible();
  expect(checks).toEqual(['/workspace/files/one.html']);
  checks.length = 0;
  await page.clock.fastForward(5100);
  expect(checks).toHaveLength(0);
  await expect(aside.locator('iframe:not([inert])')).toHaveAttribute(
    'src',
    /conversations\/conversation-1\/html-preview\/one.html/u
  );
  await expect(aside.locator('iframe:not([inert])')).not.toHaveAttribute('srcdoc');
  await expect(tab).toBeVisible();
  expect(source.reads.filter((id) => id === 'one.html')).toHaveLength(1);
  await aside.getByRole('tab', { name: 'Related files' }).click();
  await source.update(
    'one.html',
    `<title>Updated</title><a href="two.htm">Next</a><script type="module">const m=await import('./dynamic.mjs'); const json=await (await fetch('./data.json')).json();document.body.append('Total '+(m.value+json.value));</script>`
  );
  await expect.poll(() => notifications.length).toBe(1);
  await page.clock.fastForward(11000);
  expect(source.reads.filter((id) => id === 'one.html')).toHaveLength(1);
  await tab.click();
  await page.clock.fastForward(5100);
  await expect(aside.getByRole('tab', { name: /Updated/ })).toBeVisible();
  await expect(frame.getByText('Total 49')).toBeVisible();
  await frame.getByText('Next').click();
  await expect(frame.getByText('Second')).toBeVisible();
  await source.update('two.htm', '<link rel="stylesheet" href="theme.css"><h1>Edited</h1>');
  await page.clock.fastForward(5100);
  await expect(frame.getByText('Edited')).toBeVisible();
  await source.update('theme.css', 'h1{color:rgb(7, 8, 9)}');
  await expect(frame.getByText('Edited')).toHaveCSS('color', 'rgb(7, 8, 9)');
  await aside.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(frame.getByText('Next')).toBeVisible();
});

test('Conversation HTML ignores a previous frame reloading during navigation', async ({ page }) => {
  await previewFiles(page);
  const turn = conversationHistoryTurn('session-1', 'Preview');
  turn.items.push({
    ...turn.items[0]!,
    id: 'preview',
    kind: 'assistant_message',
    payload: { text: '[Report](/workspace/files/one.html)', format: 'markdown', model: null }
  });
  await openHostedSend(page, { paged: true, historyTurns: [turn] });
  const preview = page.locator('#conversation-aside .html-browser');
  const shell = preview.locator('.html-preview-frame:not([inert])');
  const content = shell.contentFrame().frameLocator('iframe');
  const ready = Promise.withResolvers<void>();
  await page.route('**/files/two.htm', async (route) => {
    await ready.promise;
    await route.fallback();
  });
  await page.getByText('Report', { exact: true }).click();
  try {
    await content.getByText('Next').click();
    await expect(preview.locator('.html-preview-frame[inert]')).toHaveCount(1);
    await shell.evaluate(async (element) => {
      const frame = element as HTMLIFrameElement;
      const loaded = new Promise<void>((resolve) =>
        frame.addEventListener('load', () => resolve(), { once: true })
      );
      frame.contentWindow!.location.reload();
      await loaded;
    });
    await expect(preview.getByRole('button', { name: 'Download file' })).toBeDisabled({
      timeout: 1500
    });
    await expect(preview.getByRole('button', { name: 'Open in browser' })).toBeDisabled();
  } finally {
    ready.resolve();
  }
  await expect(content.getByText('Second')).toBeVisible();
  await expect(preview.getByRole('button', { name: 'Download file' })).toBeEnabled();
});

test('Closing a conversation HTML tab cancels a pending replacement lookup', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await previewFiles(page);
  const turn = conversationHistoryTurn('session-1', 'Generate HTML');
  turn.items.push({
    ...turn.items[0]!,
    id: 'final-html',
    kind: 'assistant_message',
    payload: {
      text: '[Current](/workspace/files/two.htm) [Replacement](/workspace/files/one.html)',
      format: 'markdown',
      model: null
    }
  });
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/conversations/conversation-1/files/metadata?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('path') === '/workspace/files/one.html') {
      pending.resolve();
      await release.promise;
    }
    await route.fallback();
  });
  await openHostedSend(page, { paged: true, historyTurns: [turn] });
  const aside = page.locator('#conversation-aside');
  await page.getByText('Current', { exact: true }).click();
  await expect(aside.getByRole('tab', { name: /Ready: two.htm/ })).toBeVisible();
  const replacement = page.getByText('Replacement', { exact: true });
  await replacement.click();
  await pending.promise;
  try {
    await aside.getByRole('button', { name: /Close.*two.htm/i }).click();
    await expect(aside.getByRole('tab')).toHaveCount(1);
  } finally {
    release.resolve();
  }
  // Opening the same link externally resolves the path without changing the Aside.
  const popup = page.waitForEvent('popup');
  await replacement.click({ modifiers: ['Control'] });
  const external = await popup;
  await expect(external).toHaveURL(/standaloneFile=1.*logicalPath=/u);
  expect(new URL(external.url()).searchParams.get('logicalPath')).toBe('/workspace/files/one.html');
  await external.close();
  await expect(aside.getByRole('tab')).toHaveCount(1);
  await expect(aside.locator('iframe')).toHaveCount(0);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  await page.route(
    '**/conversations/conversation-1/html-preview/one.html',
    async (route) => {
      started.resolve();
      await finish.promise;
      await route.abort();
    },
    { times: 1 }
  );
  const toggle = page.locator('[aria-controls="conversation-aside"]');
  await replacement.click();
  try {
    await started.promise;
    const loading = aside.locator('.browser-tab-icon .mar-busy-indicator');
    await expect(loading).toBeVisible();
    await aside.getByRole('tab', { name: 'Related files' }).click();
    await toggle.click();
    await expect(aside).toBeHidden();
    await toggle.click();
    const parked = aside.getByRole('tab', { name: /one.html/ });
    await expect(parked).toHaveAttribute('aria-selected', 'false');
    await expect(loading).toHaveCount(0);
    await expect(aside.locator('iframe')).toHaveCount(0);
    await parked.click();
  } finally {
    finish.resolve();
  }
  await expect(aside.getByRole('tab', { name: /Ready: one.html/ })).toBeVisible();
});

for (const name of ['shrink.html', 'over.html', 'repeat.html', 'repeat-css.html', 'fits.html'])
  test('Conversation HTML enforces preview budgets: ' + name, async ({ page }) => {
    const source = await previewFiles(page);
    const turn = conversationHistoryTurn('session-1', 'Generate HTML');
    turn.items.push({
      ...turn.items[0]!,
      id: 'limit-html',
      kind: 'assistant_message',
      payload: { text: '[Report](/workspace/files/' + name + ')', format: 'markdown', model: null }
    });
    await openHostedSend(page, { historyTurns: [turn], previewFiles: source.projections });
    await page.getByText('Report', { exact: true }).click();
    const aside = page.locator('#conversation-aside');
    const frame = aside.frameLocator('iframe').frameLocator('iframe');
    if (name === 'shrink.html') {
      await expect(aside.getByRole('alert')).toContainText('Cannot load the HTML preview');
      expect(source.reads).toEqual([]);
      source.shrink(name);
      await aside.getByRole('button', { name: 'Reload', exact: true }).click();
      await expect(frame.getByText('Small again')).toBeVisible();
    } else if (name === 'over.html') {
      await expect(frame.locator('img')).toHaveAttribute('src', 'large.png');
      expect(source.reads).toEqual([name]);
      source.shrink('large.png');
      await aside.getByRole('button', { name: 'Reload', exact: true }).click();
      await expect.poll(() => source.reads).toEqual([name, name, 'large.png']);
    } else if (name === 'fits.html') {
      await expect(frame.getByText('Fits')).toHaveCSS('color', 'rgb(10, 20, 30)');
      expect(source.reads).toEqual([name, 'fits.css', 'picture.png']);
    } else {
      await expect.poll(() => source.reads).toContain('after.js');
      if (name === 'repeat.html') await expect(frame.locator('img')).toHaveCount(16);
      else expect(source.reads).toContain('repeat.css');
      expect(source.reads.filter((id) => id === 'picture.png').length).toBeLessThanOrEqual(1);
    }
  });

test('Conversation mobile Aside animates both directions unless motion is reduced', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openHostedSend(page, {});
  const toggle = page.locator('[aria-controls="conversation-aside"]');
  const aside = page.locator('#conversation-aside');
  await toggle.evaluate((button) => {
    document.addEventListener('transitionrun', (event) => {
      const panel = event.target;
      if (!(panel instanceof HTMLElement) || panel.id !== 'conversation-aside') return;
      if (event.propertyName !== 'transform') return;
      if (panel.inert) {
        const { x, y, width, height } = panel.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        button.setAttribute('data-background-blocked', String(hit === panel.parentElement));
      }
      button.setAttribute('data-motion', panel.inert ? 'closing' : 'opening');
    });
  });
  await toggle.click();
  await expect(toggle).toHaveAttribute('data-motion', 'opening');
  await expect(aside).toBeFocused();
  await expect.poll(() => aside.evaluate((panel) => panel.getAnimations().length)).toBe(0);
  await aside.locator('.workbench-aside-back').click();
  await expect(toggle).toHaveAttribute('data-motion', 'closing');
  await expect(toggle).toHaveAttribute('data-background-blocked', 'true');
  await expect(toggle).toBeFocused();
  await expect(aside).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await toggle.evaluate((button) => button.removeAttribute('data-motion'));
  await toggle.click();
  await expect(aside).toBeVisible();
  await aside.locator('.workbench-aside-back').click();
  await expect(aside).toHaveCount(0);
  await expect(toggle).not.toHaveAttribute('data-motion');
});

for (const width of [1280, 800, 390])
  test(`Conversation HTML replaces the single preview at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const source = await previewFiles(page);
    await grantClipboardPermissions(page.context());
    const outside: string[] = [];
    await page.route('https://outside.invalid/**', (route) => {
      outside.push(route.request().url());
      return route.abort();
    });
    const turn = conversationHistoryTurn('session-1', 'Generate HTML');
    turn.items.push({
      ...turn.items[0]!,
      id: 'final-html',
      kind: 'assistant_message',
      payload: {
        text: '[First report](/workspace/files/one.html) [Second report](/workspace/files/two.htm) [Oversize](/workspace/files/over.html)',
        format: 'markdown',
        model: null
      }
    });
    await openHostedSend(page, {
      historyTurns: [turn],
      previewFiles: source.projections
    });
    const aside = page.locator('#conversation-aside');
    if (width === 1280) {
      const popup = page.waitForEvent('popup');
      await page.getByText('First report', { exact: true }).click({ modifiers: ['Control'] });
      const external = await popup;
      await expect(external).toHaveURL(/standaloneFile=1.*source=conversation.*logicalPath=/u);
      expect(new URL(external.url()).searchParams.get('htmlPreview')).toBe('1');
      expect(new URL(external.url()).searchParams.get('logicalPath')).toBe(
        '/workspace/files/one.html'
      );
      await external.close();
      expect(source.reads).toEqual([]);
    }
    await page.getByText('First report', { exact: true }).click();
    await expect(aside.getByRole('tab', { name: /Ready: one.html/ })).toBeVisible({
      timeout: 15000
    });
    await expect(aside.getByRole('tab')).toHaveCount(2);
    await expect(
      aside.locator(
        '.node-browser-tabs,.node-browser-address input,.node-browser-download,.workbench-aside-header [aria-haspopup=menu]'
      )
    ).toHaveCount(0);
    await expect(aside.locator('.browser-tab-icon img')).toBeVisible();
    await expect(aside.locator('.html-browser-file-name')).toHaveText('one.html');
    const frame = aside.frameLocator('iframe:not([inert])').frameLocator('iframe');
    const change = frame.getByRole('button', { name: 'Change' });
    await expect(change).toHaveCSS('color', 'rgb(10, 20, 30)');
    await expect(change).toHaveCSS('background-image', /tile.*svg#first/);
    await expect(frame.locator('input')).toHaveCSS('background-image', /tile.*svg#second/);
    // The inline URL uses literal parentheses; the stylesheet uses percent escapes.
    expect(source.reads.filter((name) => name === 'tile.svg')).toHaveLength(2);
    await expect(aside.getByRole('button', { name: 'Back', exact: true })).toBeDisabled();
    expect(
      await change.evaluate(() => {
        try {
          return !!window.top?.document;
        } catch {
          return false;
        }
      })
    ).toBe(false);
    await expect(aside.frameLocator('iframe:not([inert])').locator('iframe')).toHaveAttribute(
      'sandbox',
      'allow-scripts'
    );
    expect(await frame.locator('body').getAttribute('data-foreign-channel')).toBeNull();
    await frame.getByText('External').click();
    await expect(change).toBeVisible();
    expect(outside).toEqual([]);
    await aside.getByRole('tab', { name: 'Related files' }).click();
    await expect(aside.locator('.html-browser')).toBeHidden();
    await aside.getByRole('tab', { name: /Ready: one.html/ }).click();
    expect(source.reads.filter((name) => name === 'one.html')).toHaveLength(1);
    await change.click();
    await expect(aside.getByRole('tab', { name: /Clicked/ })).toBeVisible();
    await aside.getByRole('button', { name: 'Reload', exact: true }).click();
    await expect(aside.getByRole('tab', { name: /Ready: one.html/ })).toBeVisible();
    await frame.getByText('Next').click();
    const second = frame.getByRole('heading', { name: 'Second' });
    await expect(second).toBeVisible();
    await expect(aside.getByRole('tab')).toHaveCount(2);
    await aside.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(change).toBeVisible();
    await change.click({ button: 'right' });
    const items = page.getByRole('menuitem');
    await expect(items).toHaveCount(5);
    await expect(page.locator('.browser-context-menu')).not.toHaveAttribute('data-arrow');
    expect(
      await items
        .locator('svg.mar-icon')
        .evaluateAll((icons) => icons.map((icon) => icon.getAttribute('data-mar-icon')))
    ).toEqual(['copy', 'paste', 'chevron-left', 'chevron-right', 'refresh']);
    await expect(page.getByRole('menuitem', { name: 'Back' })).toBeDisabled();
    await page.getByRole('menuitem', { name: 'Forward' }).click();
    await second.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Back' }).click();
    await expect(change).toBeVisible();
    if (width === 1280) {
      const input = frame.locator('input');
      await input.selectText();
      await input.click({ button: 'right' });
      await page.getByRole('menuitem', { name: /Copy/ }).click();
      await expect.poll(() => readCopiedText(page)).toBe('Copy me');
      if (page.context().browser()?.browserType().name() === 'webkit') {
        // WebKit cannot pregrant clipboard reads. Supply the native paste result as the
        // permission response and keep exercising the preview's actual menu and frame routing.
        const copied = await readCopiedText(page);
        await page.evaluate((value) => {
          Object.defineProperty(navigator.clipboard, 'readText', {
            configurable: true,
            value: async () => value
          });
        }, copied);
      }
      const area = frame.locator('textarea').first();
      await area.click({ button: 'right' });
      await page.getByRole('menuitem', { name: /Paste/ }).click();
      await expect(area).toHaveValue('Copy me');
      await area.click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Reload' }).click();
      await expect(area).toHaveValue('');
      // A permission prompt may finish after a second context menu has opened.
      await page.evaluate(() => {
        Object.defineProperty(navigator.clipboard, 'readText', {
          value: () =>
            new Promise<string>((resolve) => {
              window.addEventListener('complete-read', () => resolve('old selection'), {
                once: true
              });
            })
        });
      });
      await area.click({ button: 'right' });
      await page.getByRole('menuitem', { name: /Paste/ }).click();
      const other = frame.getByLabel('Other editor');
      await other.click({ button: 'right' });
      await expect(page.getByRole('menuitem', { name: /Paste/ })).toBeVisible();
      await page.evaluate(() => window.dispatchEvent(new Event('complete-read')));
      await page.keyboard.press('Escape');
      await change.click();
      await expect(aside.getByRole('tab', { name: /Clicked/ })).toBeVisible();
      await expect(other).toHaveValue('');
      await area.click({ button: 'right' });
      await page.getByRole('menuitem', { name: /Paste/ }).click();
      await aside.getByRole('tab', { name: 'Related files' }).click();
      await page.evaluate(() => window.dispatchEvent(new Event('complete-read')));
      await aside.getByRole('tab', { name: /Clicked/ }).click();
      await expect(area).toHaveValue('');
    }
    const temporary = await aside.locator('.workbench-aside-back').isVisible();
    if (temporary) {
      await aside.locator('.workbench-aside-back').click();
      await expect(aside).toBeHidden();
      await page.locator('[aria-controls="conversation-aside"]').click();
      await expect(change).toBeVisible();
      await expect(aside.getByRole('tab', { name: /Ready: one.html/ })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await aside.locator('.workbench-aside-back').click();
      await expect(aside).toBeHidden();
    }
    await page.getByText('Second report', { exact: true }).click();
    await expect(aside.getByRole('tab', { name: /Ready: two.htm/ })).toBeVisible({
      timeout: 15000
    });
    await expect(aside.getByRole('tab')).toHaveCount(2);
    await aside.getByRole('button', { name: /Close.*two.htm/i }).click();
    if (temporary && width >= 768) await expect(aside).toBeHidden();
    else await expect(aside.getByRole('tab')).toHaveCount(1);
    await expect(aside.locator('iframe')).toHaveCount(0);

    if (width === 1280) {
      const related = aside.locator('.file-open').filter({ hasText: 'one.html' });
      const sourcePopup = page.waitForEvent('popup');
      await related.click({ modifiers: ['Meta'] });
      const sourcePage = await sourcePopup;
      await expect(sourcePage).toHaveURL(/standaloneFile=1.*source=conversation/);
      const sourceParams = new URL(sourcePage.url()).searchParams;
      expect(sourceParams.get('fileId')).toBe('one.html');
      expect(sourceParams.has('htmlPreview')).toBe(false);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await sourcePage.close();
      await related.click();
      await expect(page.getByRole('dialog').locator('.cm-content')).toContainText('Preview source');
      await page.getByRole('dialog').getByRole('button', { name: 'Run HTML preview' }).click();
      await expect(aside.getByRole('tab', { name: /Ready: one.html/ })).toBeVisible();
      await aside.getByRole('button', { name: /Close.*one.html/i }).click();
      await expect(aside.locator('iframe')).toHaveCount(0);
      await aside.locator('.file-open').filter({ hasText: 'one.html' }).click();
      await page.getByRole('dialog').locator('.cm-content').press('Control+Shift+v');
      await expect(aside.getByRole('tab', { name: /Ready: one.html/ })).toBeVisible();
      await expect(aside.getByRole('tab')).toHaveCount(2);
      // A refresh keeps the loaded frame visible until a replacement is ready.
      const pending = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route(
        '**/conversations/conversation-1/html-preview/one.html',
        async (route) => {
          {
            pending.resolve();
            await release.promise;
          }
          await route.fallback();
        },
        { times: 2 }
      );
      await aside.getByRole('button', { name: 'Reload', exact: true }).click();
      await pending.promise;
      try {
        await expect(change).toBeVisible();
        await page.getByText('Second report', { exact: true }).click();
        await expect(second).toBeVisible();
      } finally {
        release.resolve();
      }
      await expect(aside.getByRole('tab', { name: /Ready: two.htm/ })).toBeVisible();
      await expect(aside.locator('iframe')).toHaveCount(1);
      await page.getByText('Oversize', { exact: true }).click();
      await expect(frame.locator('img')).toHaveAttribute('src', 'large.png');
      expect(source.reads).not.toContain('large.png');
      await page.getByText('Second report', { exact: true }).click();
      await expect(second).toBeVisible();
    }
  });

async function openIdleVirtualChat(page: Page) {
  await page.setViewportSize({ width: 1920, height: 1032 });
  // Collapsed work enables windowing even with just a few long replies.
  const historyTurns = [8, 280, 30, 48].map((lines, n) => {
    const turn = conversationHistoryTurn('session-1', 'Question ' + n);
    const id = 'previous-' + n;
    const user = { ...turn.items[0]!, id: 'prompt-' + n, turnId: id };
    const work = Array.from({ length: n === 0 ? 82 : 1 }, (_, i) => ({
      ...user,
      id: `work-${n}-${i}`,
      kind: 'reasoning' as const,
      processGroup: { id: 'process-' + n, ...(i === 0 ? { isStart: true as const } : {}) },
      payload: { representation: 'summary' as const, sections: [{ index: 0, text: 'Checking' }] }
    }));
    const text = Array.from({ length: lines }, (_, i) => `Answer ${n}, paragraph ${i}.`).join(
      '\n\n'
    );
    return {
      ...turn,
      id,
      userItemId: user.id,
      items: [
        user,
        ...work,
        {
          ...user,
          id: 'reply-' + n,
          kind: 'assistant_message' as const,
          payload: { text, format: 'markdown' as const, model: null }
        }
      ]
    };
  });
  await openHostedSend(page, { historyTurns });
  const region = page.locator('.conversation-timeline-scroll .conversation-scroll');
  await expect(region.getByText('Answer 3, paragraph 47.', { exact: true })).toBeInViewport();
  await expect(region.locator('[data-windowed]')).toHaveCount(1);
  await region.hover();
  return region;
}

for (const [edit, distance] of [
  ['insertion', 120],
  ['unrelated removal', 120],
  ['unrelated removal', 1],
  ['comment removal', 120],
  ['fragment removal', 120],
  ['fragment insertion', 120]
] as const) {
  test(`Idle hosted timeline respects a native ${distance}px scroll before a layout-neutral ${edit}`, async ({
    page
  }) => {
    const region = await openIdleVirtualChat(page);
    const travel = await region.evaluate(
      async (el, { edit, distance }) => {
        // Let the initial positioning finish before simulating native thumb movement.
        for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
        const last = el.querySelector('[data-entry-key$=":reply-3"]')!;
        // A separate update can also remove a placeholder in another row.
        const marker =
          edit === 'comment removal'
            ? document.createComment('placeholder')
            : edit === 'fragment removal'
              ? document.createTextNode('')
              : document.createElement('span');
        if (edit === 'unrelated removal') last.parentElement!.append(marker);
        else if (edit !== 'insertion') last.append(marker);
        await Promise.resolve();
        const before = el.scrollTop;
        el.scrollTop -= distance;
        marker.remove();
        last.append(
          edit === 'fragment insertion'
            ? document.createTextNode('')
            : document.createElement('span')
        );
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        const moved = before - el.scrollTop;
        if (distance === 1) el.scrollTop -= 119;
        return moved;
      },
      { edit, distance }
    );
    expect(Math.abs(travel - distance)).toBeLessThan(1);
    await expect(page.locator('.conversation-timeline-scroll .conversation-latest')).toBeVisible();
  });
}

for (const step of [80, 1900, 2600, 4000, 6500, 6900, 10000]) {
  test(`Idle hosted timeline preserves upward travel past a shorter remount: ${step}px`, async ({
    page
  }) => {
    const region = await openIdleVirtualChat(page);
    await region.evaluate((el) => {
      el.style.overflowAnchor = 'none';
    });
    const tall = region.locator('[data-entry-key$=":reply-1"]');
    await expect(tall).toHaveCount(1);
    await page.mouse.wheel(0, -100);
    await expect(tall).toHaveCount(0);
    // The tall reply reflows while detached. A fast scroll can put the viewport
    // center in its spacer, with only the next reply visible at the lower edge.
    await page.addStyleTag({
      content: `[data-entry-key$=":reply-1"] {height: ${step >= 6900 ? 4000 : 200}px; overflow:hidden}`
    });
    const selection = step === 1900;
    if (selection)
      await region
        .locator('[data-entry-key$=":reply-3"] p')
        .last()
        .evaluate((el) => getSelection()!.selectAllChildren(el));
    const result = await region.evaluate(async (el, step) => {
      const gap = () => el.scrollHeight - el.clientHeight - el.scrollTop;
      const initial = gap();
      const height = el.scrollHeight;
      const count = step === 80 ? 15 : 1;
      let error = 0;
      for (let i = 1; i <= count; i++) {
        el.scrollTop -= step;
        for (let j = 0; j < 4; j++) await new Promise(requestAnimationFrame);
        error = Math.max(error, Math.abs(gap() - initial - step * i));
      }
      return { error, shrink: height - el.scrollHeight, travel: gap() - initial };
    }, step);
    expect(result.shrink).toBeGreaterThan(5000);
    // The old offset can disappear or survive but point past the requested reply.
    // If it still lands inside the reply, do not snap to the start of the row.
    if (step >= 6900) expect(result.shrink).toBeLessThan(step);
    if (step === 10000)
      expect(Math.abs(result.travel + result.shrink - step)).toBeLessThanOrEqual(1);
    if (step >= 4000) await expect(tall).toBeInViewport();
    else expect(result.error).toBeLessThanOrEqual(1);
    if (selection)
      expect(await page.evaluate(() => getSelection()?.toString())).toBe('Answer 3, paragraph 47.');
    await expect(page.locator('.conversation-timeline-scroll .conversation-latest')).toBeVisible();
  });
}

test('Idle hosted timeline keeps rapid wheel travel and lets the reader reverse direction', async ({
  page
}) => {
  const region = await openIdleVirtualChat(page);
  const gap = () => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -1400);
  await expect.poll(gap).toBeGreaterThan(5000);
  await expect(region.locator('[data-entry-key$=":reply-1"]')).toBeInViewport();
  await page.mouse.wheel(0, 1800);
  await expect.poll(gap).toBeLessThan(4400);
  await expect(page.locator('.conversation-timeline-scroll .conversation-latest')).toBeVisible();
  await page.mouse.wheel(0, -1800);
  await expect.poll(gap).toBeGreaterThan(5000);
});

test('Hosted Composer keeps draft mentions local and supports secrets before creation', async ({
  page
}) => {
  const f = await openEntry(page);
  const input = page.getByPlaceholder(
    'Type @ to mention files or folders, or $ to reference secrets and ask MAR Agent…'
  );
  await input.fill('@notes');
  await expect(
    page.getByText('Send your first message before referencing chat files.')
  ).toBeVisible();
  await input.press('Escape');
  await expect(input).toHaveValue('@notes');
  await page.route('**/api/composer-secrets', (route) => {
    expect(route.request().postDataJSON().target.draftId).toBeTruthy();
    return route.fulfill({ json: [{ name: 'DRAFT_TOKEN' }] });
  });
  await input.fill('Use $DRAFT');
  await page.getByRole('option', { name: 'DRAFT_TOKEN' }).click();
  await expect(input).toHaveValue('Use ');
  expect(f.creations).toHaveLength(0);
});

test('Hosted Composer searches related paths and sends file, directory and secret tags together', async ({
  page
}) => {
  const f = await openHostedSend(page);
  await page.route('**/api/nodes/node-1/conversations/conversation-1/files?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get('view')).toBe('search');
    expect(params.get('query')).toBe('notes');
    return route.fulfill({
      json: {
        files: [],
        matches: {
          entries: [
            { kind: 'DIRECTORY', path: 'notes', name: 'notes' },
            { kind: 'FILE', path: 'notes/report.txt', name: 'report.txt' }
          ],
          truncated: false
        }
      }
    });
  });
  await page.route('**/api/composer-secrets', (route) =>
    route.fulfill({ json: [{ name: 'CHAT_TOKEN' }] })
  );
  await f.input.fill('Read @notes');
  const list = page.getByRole('listbox', { name: 'Reference a file or folder' });
  await expect(list.getByRole('option')).toHaveCount(2);
  await f.input.selectText();
  await expect(list).toBeHidden();
  await f.input.fill('Read @notes');
  await expect(list.getByRole('option')).toHaveCount(2);
  await f.input.press('ArrowDown');
  await f.input.press('Enter');
  await expect(f.input).toHaveValue('Read ');
  await f.input.fill('Read @notes');
  await list.getByRole('option').first().click();
  await f.input.fill('Read $CHAT');
  const secret = page.getByRole('option', { name: 'CHAT_TOKEN' });
  await expect(secret).toBeVisible();
  await f.input.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
  await expect(secret).toBeVisible();
  await expect(f.input).toHaveValue('Read $CHAT');
  await secret.click();
  await expect(f.composer.locator('.composer-reference-label')).toHaveText([
    'report.txt',
    'notes',
    'CHAT_TOKEN'
  ]);
  await f.send.click();
  await expect.poll(() => f.requests.length).toBe(1);
  const { prompt } = f.requests[0]!;
  expect(prompt).toContain('type="file" path="files/notes/report.txt"');
  expect(prompt).toContain('type="directory" path="files/notes"');
  expect(prompt).toContain('type="secret" name="CHAT_TOKEN"');
  f.reply();
  await expect(f.input).toHaveValue('');
});

test('Hosted Composer references environment and temporary secrets by name', async ({ page }) => {
  await page.setViewportSize({ width: 1350, height: 760 });
  const f = await openHostedSend(page);
  const item = {
    name: 'TEST_API_KEY',
    temporaryId: 'c0030ed3-0742-454b-9aed-0567c07d8574',
    expiresAt: Date.now() + 86400000
  };
  await page.route('**/api/composer-secrets', async (route) => {
    const body = route.request().postDataJSON();
    expect(body.target).toEqual({ nodeId: 'node-1', conversationId: 'conversation-1' });
    return route.fulfill({
      json: body.create
        ? item
        : [
            { ...item, name: 'TMPKEY_79b02e48b31ad6ce', temporaryId: crypto.randomUUID() },
            { name: 'DEPLOY_TOKEN' },
            { name: 'GITHUB_TOKEN' }
          ]
    });
  });
  await expect(f.input).toBeEditable();
  await f.input.fill('Check the test endpoint $');
  await expect(page.getByRole('option', { name: 'GITHUB_TOKEN' })).toBeVisible();

  await page.getByRole('option', { name: 'New temporary secret' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=password]').fill('fixture-only-value');
  await dialog.locator('input').last().fill(item.name);

  await dialog.getByRole('button', { name: 'Add to message' }).click();
  await expect(f.input).toBeFocused();
  await expect(f.input).toHaveValue('Check the test endpoint ');
  await expect(f.composer.locator('.composer-reference-label')).toHaveText('TEST_API_KEY');
  await f.send.click();
  await expect.poll(() => f.requests.length).toBe(1);
  const { prompt, clientMessageId } = f.requests[0]!;
  expect(prompt).toContain('<reference type="secret" name="TEST_API_KEY"');
  expect(prompt).not.toContain('fixture-only-value');
  f.reply();
  await expect(f.input).toHaveValue('');
  await f.emit({ kind: 'run', run: f.run });
  await f.emit({
    kind: 'runtime',
    runtimeEvent: {
      kind: 'ITEM',
      executionId: f.run.id,
      turnId: 'turn-1',
      sequence: 1,
      createdAt: f.run.startedAt,
      payload: {
        item: {
          itemId: 'user-1',
          kind: 'user_message',
          status: 'COMPLETED',
          payload: { clientMessageId, text: prompt, contexts: [], delivery: 'ACCEPTED' }
        }
      }
    }
  });
  await expect(page.locator('.message-reference-tag')).toHaveText('TEST_API_KEY');
});
