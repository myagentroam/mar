import {
  fixture,
  expectHostedReadRing,
  template,
  alternate,
  models,
  openEntry,
  refreshCatalog,
  conversationHistoryTurn,
  openHostedSend
} from './support/conversation-entry-refresh-fixture.js';
import { grantClipboardPermissions, readCopiedText } from './support/clipboard.js';
import { previewFiles } from './support/conversation-preview.js';
import { expect, test, type Page } from '@playwright/test';
import { conversationSnapshotSchema } from '../../packages/protocol/src/index.js';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

// @test-covers packages/web-core/src/view/conversation/ConversationMessageComposer.vue
// @test-covers packages/web-core/src/service/conversation-file-service.ts
// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue
async function sendDraft(page: Page, f: Awaited<ReturnType<typeof openEntry>>) {
  await page.keyboard.press('Escape');
  await page.locator('.conversation-create-panel textarea').fill('Use the selected model');
  const count = f.creations.length;
  await page.locator('.conversation-send-button').click();
  await expect.poll(() => f.creations.length).toBe(count + 1);
  await expect(page.locator('.conversation-send-button')).toBeEnabled();
}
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
        'Type @ to mention files or folders, or $ to reference secrets and ask MAR Agent...'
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
  await expect(page.locator('.mar-message--error').last()).toHaveText('Refresh failed');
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
        // Mounting a new prefix can rebase the native rail. Measure the text
        // the reader sees, not the thumb's position on that changing rail.
        const before = last.getBoundingClientRect().top;
        el.scrollTop -= distance;
        marker.remove();
        last.append(
          edit === 'fragment insertion'
            ? document.createTextNode('')
            : document.createElement('span')
        );
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        const moved = last.getBoundingClientRect().top - before;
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
    // Visit the tall row to measure it; the initial tail need not mount it.
    await region.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(tall).toHaveCount(1);
    await region.evaluate((el) => {
      el.scrollTop = el.scrollHeight - el.clientHeight - 100;
    });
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
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, -1400);
    await region.evaluate(() => new Promise(requestAnimationFrame));
  }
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
    'Type @ to mention files or folders, or $ to reference secrets and ask MAR Agent...'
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
