import {
  template,
  models,
  conversationHistoryTurn,
  openHostedSend
} from './support/conversation-entry-refresh-fixture.js';
import { expect, test } from '@playwright/test';
import { conversationSnapshotSchema } from '../../packages/protocol/src/index.js';

// @test-covers packages/web-core/src/view/conversation/ConversationMessageComposer.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceTextFilePage.vue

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
for (const history of [
  'none',
  'short',
  'long',
  'virtual',
  'retained',
  'same-turn',
  'replacement',
  'gesture'
] as const) {
  const sameTurn = history === 'same-turn' || history === 'replacement';
  const gesture = history === 'gesture';
  const prune = history !== 'none' && history !== 'replacement' && !gesture;
  test(`Hosted timeline keeps the reader on stream completion${gesture ? ' during upward travel' : history === 'none' ? '' : ' with ' + history + ' history'}`, async ({
    page
  }) => {
    const older = conversationHistoryTurn('session-1', 'Previous turn removed at settlement');
    const count = {
      none: 0,
      short: 0,
      long: 1,
      virtual: 100,
      retained: 200,
      'same-turn': 0,
      replacement: 0,
      gesture: 0
    }[history];
    const previous = {
      ...older,
      id: 'previous',
      userItemId: 'earlier',
      items: [
        { ...older.items[0]!, id: 'earlier', turnId: 'previous' },
        ...Array.from({ length: count }, (_, i) => ({
          ...older.items[0]!,
          id: 'previous-' + i,
          turnId: 'previous',
          kind: 'assistant_message' as const,
          payload: {
            text: history === 'long' ? 'Earlier reply.\n\n'.repeat(80) : 'Earlier reply ' + i,
            format: 'markdown' as const,
            model: null
          }
        }))
      ]
    };
    const f = await openHostedSend(page, {
      historyVersion: 'initial',
      historyTurns: prune && !sameTurn ? [previous] : []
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
    const stream = (status: string, sequence: number, content: string, itemId = 'final-1') =>
      f.emit({
        kind: 'runtime',
        runtimeEvent: {
          kind: 'ITEM',
          executionId: f.run.id,
          turnId: turn.id,
          sequence,
          createdAt: Date.now(),
          payload: {
            item: { itemId, kind: 'assistant_message', status, payload: final(content) }
          }
        }
      });
    let sequence = 1;
    if (sameTurn) await stream('COMPLETED', ++sequence, 'Earlier reply.\n\n'.repeat(80), 'earlier');
    await stream('IN_PROGRESS', ++sequence, text);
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
        sequence: ++sequence,
        createdAt: Date.now(),
        payload: { itemId: 'final-1', text: '\n\nContinuing.' }
      }
    });
    await expect(region.getByText('Continuing.', { exact: true })).toHaveCount(1);
    const expectedTop = top + (gesture ? 80 : 0);
    if (gesture) {
      await region.evaluate((el) => {
        // Native travel can arrive after the patch but before Vue's nextTick correction.
        const observer = new MutationObserver(() => {
          if (!el.textContent?.includes('Done.')) return;
          observer.disconnect();
          el.scrollTop -= 80;
        });
        observer.observe(el, { subtree: true, childList: true, characterData: true });
      });
    }
    await stream('COMPLETED', ++sequence, text + (gesture ? '\n\nMore text.' : '') + '\n\nDone.');
    await expect(region.getByText('Done.', { exact: true })).toHaveCount(1);
    expect(await lineTop()).toBeCloseTo(expectedTop, 0);
    await f.emitRun('SUCCEEDED');
    expect(await lineTop()).toBeCloseTo(expectedTop, 0);
    await f.settle(
      [
        ...(history === 'retained'
          ? [{ ...previous, items: [previous.items[0]!, ...previous.items.slice(-100)] }]
          : []),
        {
          ...turn,
          items: [
            ...turn.items,
            ...(history === 'replacement'
              ? [
                  {
                    ...turn.items[0]!,
                    id: 'earlier',
                    kind: 'assistant_message' as const,
                    payload: final('Shorter reply.')
                  }
                ]
              : []),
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
    if (history === 'retained') await expect(region.locator('[data-windowed]')).toHaveCount(1);
    else if (prune)
      await expect(region.getByText('Previous turn removed at settlement')).toHaveCount(0);
    await expect(latest).toBeVisible();
    await expect
      .poll(() => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeGreaterThan(800);
    await expect.poll(lineTop).toBeCloseTo(expectedTop, 0);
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
