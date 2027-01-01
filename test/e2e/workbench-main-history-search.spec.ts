import { expect, test, type Page } from '@playwright/test';
import type { ConversationSegment } from '../../packages/protocol/src/index.js';
import { fulfillMockSessionWatch, json, mockConsoleApi } from './support/web-console-api.js';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';

// @test-covers packages/web-core/src/view/workbench/WorkspaceSessionPane.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceSearchPanel.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceSessionHistorySearch.vue
// @test-covers packages/web-core/src/service/workbench-anchored-history-service.ts
// @test-covers packages/web-core/src/service/workspace-session-history-search-service.ts
// @test-covers packages/web-core/src/service/conversation-history-highlight-service.ts
// @test-covers packages/web-core/src/view/conversation/ConversationTimeline.vue
// @test-covers packages/web-core/src/view/conversation/SessionReferenceCard.vue
const sessionId = 'session-1';
const needle = 'release checklist';
const latest = 'Latest live message';
const historyText = (index: number) =>
  index === 7 ? `The ${needle} is ready.` : `Archived message ${index}`;

function segments(
  start: number,
  end: number,
  textAt?: (index: number) => string
): ConversationSegment[] {
  return Array.from({ length: end - start + 1 }, (_, offset) => {
    const index = start + offset;
    const turnId = `turn-${index}`;
    const startedAt = 1_800_000_000_000 + index * 1000;
    return {
      id: `segment-${index}`,
      index: 0,
      sessionId,
      turnId,
      runId: null,
      status: 'SUCCEEDED',
      startedAt,
      completedAt: startedAt,
      items: [
        {
          id: `item-${index}`,
          kind: 'assistant_message',
          sessionId,
          turnId,
          runId: null,
          parentItemId: null,
          sourceSequence: null,
          status: 'COMPLETED',
          revision: 1,
          ...(index === 7 ? { processGroup: { id: 'completed-process', isStart: true } } : {}),
          startedAt,
          completedAt: startedAt,
          payload: {
            text: textAt?.(index) ?? (index === 17 ? latest : historyText(index)),
            model: null,
            format: 'markdown'
          }
        }
      ]
    };
  });
}

async function openWorkspace(
  page: Page,
  {
    hitReady,
    retryReady,
    twoSessions,
    sessionAside = false,
    sessionCollaboration = false,
    filesAvailable = false,
    theme = 'daylight',
    nodeVersion = '0.17.0',
    latestReply = latest,
    linkedText
  }: {
    hitReady?: Promise<void>;
    retryReady?: Promise<void>;
    twoSessions?: boolean;
    sessionAside?: boolean;
    sessionCollaboration?: boolean;
    filesAvailable?: boolean;
    theme?: 'daylight' | 'dark';
    nodeVersion?: string;
    latestReply?: string;
    linkedText?: string;
  } = {}
) {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    nodeVersion
  );
  await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_800_000_000_000,
        conversation: { available: true, reasonCode: null },
        ...(sessionAside ? { sessionAside: { apiVersion: 1 } } : {}),
        ...(sessionCollaboration ? { sessionCollaboration: true } : {}),
        files: filesAvailable
          ? { available: true, reasonCode: null }
          : { available: false, reasonCode: 'PERMISSION_DENIED' }
      }
    })
  );
  let appendAttempts = 0;
  await page.route('**/api/workspaces/workspace-1/session-history/search', async (route) => {
    const request = route.request().postDataJSON();
    if (retryReady && request.cursor === undefined) {
      expect(request).toEqual({
        nodeId: 'node-1',
        query: needle,
        scan: { id: expect.any(String) }
      });
      return json(route, { matches: [], nextCursor: 'more-history', partial: true });
    }
    if (retryReady && request.cursor === 'more-history') {
      if (++appendAttempts === 1)
        return json(
          route,
          { error: { code: 'SESSION_HISTORY_UNAVAILABLE', message: 'Try again.' } },
          503
        );
      await retryReady;
      return json(route, { matches: [], nextCursor: 'after-retry', partial: true });
    }
    expect(request).toEqual({
      nodeId: 'node-1',
      query: needle,
      ...(retryReady ? { cursor: 'after-retry' } : { scan: { id: expect.any(String) } })
    });
    return json(route, {
      matches: [
        {
          sessionId,
          title: 'Release planning',
          messageRef: 'persisted-message-ref',
          timestamp: 1_800_000_007_000,
          snippet: { before: 'The ', match: needle, after: ' is ready.' }
        },
        {
          sessionId: 'stale-session',
          title: 'Expired result',
          segmentId: 'stale-segment',
          itemId: 'stale-item',
          timestamp: null,
          snippet: { before: '', match: needle, after: '' }
        }
      ],
      nextCursor: null,
      partial: retryReady !== undefined
    });
  });
  const detail = {
    id: sessionId,
    workspaceId: 'workspace-1',
    runner: 'codex',
    runnerTitle: 'Release planning',
    externalSessionId: 'vscode-thread-1',
    nativeControl: 'EXTERNAL',
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  };
  if (twoSessions) {
    const second = {
      ...detail,
      id: 'session-2',
      runnerTitle: 'Second conversation',
      externalSessionId: 'native-session-2'
    };
    await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) =>
      json(route, { sessions: [detail, second], nextCursor: null })
    );
    await page.route(/\/api\/agent-sessions\/session-[12]\?nodeId=node-1$/, (route) =>
      json(route, { session: route.request().url().includes('/session-2?') ? second : detail })
    );
    await page.route(/\/api\/agent-sessions\/session-[12]\/watch(?:\?.*)?$/, (route) => {
      if (route.request().method() === 'DELETE') return json(route, { released: true });
      const session = route.request().url().includes('/session-2/') ? second : detail;
      return fulfillMockSessionWatch(page, route, session, {
        kind: 'session-watch-snapshot',
        sequence: 1,
        session,
        runs: [],
        queue: { version: 0, paused: false, items: [] },
        context: null,
        conversation: {
          unit: 'SEGMENT',
          snapshotSequence: 1,
          nextCursor: null,
          segments: session.id === sessionId ? segments(17, 17, () => latestReply) : []
        }
      });
    });
  }
  await page.route(/\/api\/agent-sessions\/session-1\?[^/]*workspaceId=workspace-1/, (route) =>
    json(route, { session: detail })
  );
  await page.route('**/api/agent-sessions/session-1/turns?**', (route) =>
    json(route, {
      unit: 'SEGMENT',
      segments: segments(17, 17, () => latestReply),
      nextCursor: null,
      snapshotSequence: 2,
      source: 'runtime',
      readAt: 1_800_000_018_000,
      latestVisibleAt: 1_800_000_017_000
    })
  );
  let olderTemporarilyUnavailable = true;
  await page.route('**/api/agent-sessions/session-1/history/window?**', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get('nodeId')).toBe('node-1');
    expect(params.get('workspaceId')).toBe('workspace-1');
    if (params.get('cursor') === 'before') {
      if (olderTemporarilyUnavailable) {
        olderTemporarilyUnavailable = false;
        return json(
          route,
          { error: { code: 'SESSION_HISTORY_UNAVAILABLE', message: 'Try again.' } },
          503
        );
      }
      return json(route, { segments: segments(0, 0), beforeCursor: null, afterCursor: null });
    }
    if (params.get('cursor') === 'after')
      return json(route, { segments: segments(14, 16), beforeCursor: null, afterCursor: null });
    expect(params.get('messageRef')).toBe('persisted-message-ref');
    await hitReady;
    return json(route, {
      segments: segments(1, 13, (index) =>
        index === 7 && linkedText !== undefined ? linkedText : historyText(index)
      ),
      anchor: { segmentId: 'segment-7', itemId: 'item-7' },
      beforeCursor: 'before',
      afterCursor: 'after'
    });
  });
  await page.route('**/api/agent-sessions/stale-session/history/window?**', (route) =>
    json(route, { error: { code: 'SESSION_HISTORY_ANCHOR_NOT_FOUND', message: 'Not found' } }, 404)
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台', exact: true }).click();
  const entry = page.viewportSize()!.width <= 767 ? '展开侧栏' : '工作';
  await page.getByRole('button', { name: entry, exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project', exact: true }).click();
}

for (const mobile of [false, true]) {
  test(`Find in the current session on ${mobile ? 'mobile' : 'desktop'}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    if (!mobile) {
      await mockWorkspaceFileRelay(page.context(), 'node-1', 'workspace-1', () =>
        Buffer.from('export const answer = 42;')
      );
      await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
        json(route, { preparation: { state: 'UNAVAILABLE' } })
      );
    }
    await openWorkspace(page, {
      twoSessions: true,
      sessionAside: true,
      sessionCollaboration: true,
      nodeVersion: '0.17.0',
      theme: 'dark',
      filesAvailable: !mobile
    });
    if (mobile) await page.getByRole('button', { name: '打开会话列表', exact: true }).click();
    await page.locator('.session-row').filter({ hasText: 'Release planning' }).click();
    await expect(page.getByText(latest, { exact: true })).toBeVisible();
    const find = page.getByRole('button', { name: '在当前会话中查找', exact: true });
    await expect(find).toBeVisible();
    if (mobile) {
      const tools = find.locator('..');
      await expect(tools.getByRole('button')).toHaveCount(4);
      expect((await tools.boundingBox())?.width).toBeLessThanOrEqual(148);
    } else {
      // A desktop layout too narrow for Aside must leave the browser's find shortcut alone.
      await page.setViewportSize({ width: 800, height: 900 });
      await expect(find).toBeHidden();
      expect(
        await page.locator('.conversation-header').evaluate((element) =>
          element.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'f',
              ctrlKey: true,
              bubbles: true,
              cancelable: true
            })
          )
        )
      ).toBe(true);
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(find).toBeVisible();
    }
    const capture = (name: string) =>
      page.screenshot({ path: testInfo.outputPath(`${name}.png`), animations: 'disabled' });
    await capture('conversation-header');
    let scopedSearches = 0;
    let workspaceSearches = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/session-history/search')) workspaceSearches++;
    });
    await page.route('**/api/workspaces/workspace-1/session-history/session-1/search', (route) => {
      scopedSearches++;
      expect(route.request().postDataJSON()).toEqual({
        nodeId: 'node-1',
        query: needle,
        scan: { id: expect.any(String) }
      });
      return json(route, {
        matches: [
          {
            sessionId,
            title: 'Release planning',
            messageRef: 'persisted-message-ref',
            timestamp: 1_800_000_007_000,
            snippet: { before: 'The ', match: needle, after: ' is ready.' }
          }
        ],
        nextCursor: null,
        partial: false,
        scan: { offset: 1, done: true }
      });
    });
    if (mobile) await find.click();
    else await page.keyboard.press('Control+f');
    const aside = page.locator('.workspace-aside');
    const scope = aside.getByRole('radiogroup', { name: '搜索范围', exact: true });
    const currentScope = scope.getByRole('radio', { name: '当前会话', exact: true });
    const workspaceScope = scope.getByRole('radio', { name: '整个工作区', exact: true });
    await expect(aside.getByText('搜索范围', { exact: true })).toBeVisible();
    await expect(scope.getByRole('radio')).toHaveCount(2);
    await expect(scope).not.toContainText('Release planning');
    await expect(currentScope).toBeChecked();
    await expect(workspaceScope).not.toBeChecked();
    const search = aside.getByRole('searchbox', { name: '搜索会话历史' });
    await expect(search).toBeFocused();
    await expect(aside.locator('.session-history-search__landmark')).toHaveCSS(
      'border-bottom-color',
      await aside
        .locator('.workbench-aside-header')
        .evaluate((el) => getComputedStyle(el).borderBottomColor)
    );
    if (!mobile) {
      await expect(find).not.toHaveAttribute('aria-expanded', /.+/u);
      await expect(find).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    await search.fill(needle);
    expect(scopedSearches).toBe(0);
    await search.press('Enter');
    const results = aside.locator('[data-session-history-result]');
    await expect(results).toHaveCount(1);
    expect(scopedSearches).toBe(1);
    await capture('session-search');
    if (mobile) await scope.getByText('整个工作区', { exact: true }).click();
    else await currentScope.press('ArrowRight');
    await expect(workspaceScope).toBeChecked();
    await expect(results).toHaveCount(0);
    if (mobile) await scope.getByText('当前会话', { exact: true }).click();
    else await workspaceScope.press('ArrowLeft');
    await expect(currentScope).toBeChecked();
    await expect(results).toHaveCount(1);
    expect(scopedSearches).toBe(1);
    expect(workspaceSearches).toBe(0);

    await search.focus();
    const clearSearch = aside.getByRole('button', { name: '清空', exact: true });
    await expect(clearSearch).toBeVisible();
    await clearSearch.click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('');
    await expect(clearSearch).toBeHidden();
    await expect(results).toHaveCount(0);
    await search.press('Enter');
    expect(scopedSearches).toBe(1);
    expect(workspaceSearches).toBe(0);

    await search.fill(needle);
    await search.press('Enter');
    await expect(results).toHaveCount(1);
    expect(scopedSearches).toBe(2);
    await results.first().click();
    await expect(page.locator('[data-history-item="item-7"]')).toBeInViewport();
    if (mobile) {
      await expect(search).toBeHidden();
      await capture('located-message');
    } else {
      await expect(results.first()).toBeVisible();
      await capture('located-message');
      await page.keyboard.press('Control+Shift+H');
      await expect(workspaceScope).toBeChecked();
      await expect(results).toHaveCount(0);
      await currentScope.check();
      await expect(results).toHaveCount(1);
      await page.locator('.session-row').filter({ hasText: 'Second conversation' }).click();
      await expect(results).toHaveCount(0);
      await expect(search).toHaveValue(needle);

      await aside.getByRole('tab', { name: '文件', exact: true }).click();
      await expect(scope).toBeHidden();
      await aside.getByRole('treeitem', { name: 'src/main.ts', exact: true }).click();
      const file = page.getByRole('tabpanel', { name: 'main.ts', exact: true });
      const editor = file.locator('.cm-content');
      await expect(editor).toContainText('export const answer = 42;');
      await editor.click();
      await page.keyboard.press('Control+f');
      await expect(file.locator('.cm-search')).toBeVisible();
      await expect(search).toBeHidden();
    }
  });
}

for (const viewport of ['mobile', 'narrow desktop', 'desktop'] as const) {
  test(`A Markdown session reference opens Aside directly on ${viewport}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({
      width: viewport === 'mobile' ? 390 : viewport === 'narrow desktop' ? 850 : 1440,
      height: 900
    });
    const excerpt =
      '让桌面和手机共用同一套文件夹图标。<folder> 在两端保持同样的尺寸，不需要为窄屏另外缩放。\n只调整图标尺寸，不改变文件列表的行高。';
    const anchor = {
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId,
      messageRef: 'persisted-message-ref'
    };
    const reference = {
      ...anchor,
      title: '修正移动端文件夹图标尺寸不一致问题',
      excerpt,
      timestamp: 1_800_000_007_000
    };
    const legacyTitle = 'web#ui#1';
    const outsideTitle = 'Reference in another workspace';
    const fence = (payload: object) => `\`\`\`mar-session\n${JSON.stringify(payload)}\n\`\`\``;
    await openWorkspace(page, {
      twoSessions: true,
      sessionAside: true,
      theme: viewport === 'desktop' ? 'dark' : 'daylight',
      linkedText: excerpt,
      latestReply: [
        '找到一条与这次调整直接相关的消息：',
        fence(reference),
        '也可以打开这条较早的引用：',
        fence({ ...anchor, title: legacyTitle }),
        ...(viewport === 'desktop'
          ? [fence({ ...anchor, title: outsideTitle, workspaceId: 'other-workspace' })]
          : [])
      ].join('\n\n')
    });
    const searchRequests: string[] = [];
    const historyRequests: string[] = [];
    page.on('request', (request) => {
      if (/\/session-history\/search(?:[/?]|$)/.test(request.url()))
        searchRequests.push(request.url());
      if (new URL(request.url()).pathname.endsWith('/history/window'))
        historyRequests.push(request.url());
    });
    if (viewport === 'mobile')
      await page.getByRole('button', { name: '打开会话列表', exact: true }).click();
    await page.locator('.session-row').filter({ hasText: 'Release planning' }).click();
    const main = page.locator('.workspace-grid > .conversation-panel');
    const aside = page.locator('.workspace-aside');
    const name = `${reference.title}：在侧栏打开原消息`;
    const card = main.getByRole('button', { name, exact: true });
    const cards = main.locator('[data-session-reference-card]');
    const block = cards.filter({ has: page.getByRole('button', { name, exact: true }) });
    const excerptText = block.getByText(excerpt, { exact: true });
    const actions = `${reference.title}：引用操作`;
    const more = block.getByRole('button', { name: actions, exact: true });
    const menu = page.getByRole('menu', { name: actions, exact: true });
    const commands = ['在侧栏打开', '在主工作面打开', '复制摘录'] as const;
    const openAside = menu.getByRole('menuitem', { name: commands[0], exact: true });
    const openMain = menu.getByRole('menuitem', { name: commands[1], exact: true });
    const copy = menu.getByRole('menuitem', { name: commands[2], exact: true });
    const expectReferenceCommands = async () => {
      await expect(menu.getByRole('menuitem')).toHaveText([...commands]);
      for (const [item, icon] of [
        [openAside, 'split'],
        [openMain, 'conversation'],
        [copy, 'copy']
      ] as const) {
        await expect(
          item.locator(`svg[data-mar-icon="${icon}"][aria-hidden="true"]`)
        ).toBeVisible();
      }
    };
    const legacy = cards.filter({
      has: page.getByRole('button', { name: `${legacyTitle}：在侧栏打开原消息`, exact: true })
    });
    const hit = '[data-history-item="item-7"]';

    await expect(excerptText).toBeVisible();
    const timestamp = block.locator('time');
    const textBox = (await excerptText.boundingBox())!;
    const timeBox = (await timestamp.boundingBox())!;
    expect(timeBox.y).toBeGreaterThanOrEqual(textBox.y + textBox.height - 1);
    expect(timeBox.x + timeBox.width / 2).toBeLessThan(textBox.x + textBox.width / 2);
    await excerptText.click();
    await timestamp.click();
    await legacy.locator('header').click();
    await legacy.getByText('这条引用未附摘录，可打开原消息查看。').click();
    // A narrow layout can register a tab without loading its history or showing the pane.
    const sessionTab = aside
      .locator('[role="tab"]')
      .filter({ hasText: /^(?:Release planning|session-1)$/ });
    await expect(sessionTab).toHaveCount(0);
    await expect(aside.locator(hit)).toHaveCount(0);
    await expect(card).toBeVisible();
    await expect(block.locator('folder')).toHaveCount(0);
    await expect(timestamp).toHaveAttribute(
      'datetime',
      new Date(reference.timestamp).toISOString()
    );
    await expect(legacy.getByText('这条引用未附摘录，可打开原消息查看。')).toBeVisible();
    await expect(legacy.locator('time')).toHaveCount(0);
    expect(await block.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    );
    expect(historyRequests).toEqual([]);
    const reply = main.locator('.agent-markdown').filter({
      has: page.getByRole('button', { name, exact: true })
    });
    if (viewport !== 'narrow desktop') {
      await reply.screenshot({ path: testInfo.outputPath('session-reference-preview.png') });
    }
    if (viewport === 'desktop') {
      await excerptText.click({ button: 'right' });
      await expectReferenceCommands();
      await reply.screenshot({
        path: testInfo.outputPath('session-reference-menu.png'),
        animations: 'disabled'
      });
      await openAside.press('Escape');
      await expect(card).toBeFocused();

      const selected = await excerptText.evaluate((element) => {
        const selection = window.getSelection()!;
        selection.selectAllChildren(element);
        element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        return selection.toString().trim();
      });
      expect(selected).toBe(excerpt);
      await expect(menu).toBeHidden();
      expect(historyRequests).toEqual([]);
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      await card.press('Enter');
    } else if (viewport === 'mobile') {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      const legacyActions = `${legacyTitle}：引用操作`;
      await legacy.getByRole('button', { name: legacyActions, exact: true }).click();
      const legacyMenu = page.getByRole('menu', { name: legacyActions, exact: true });
      await expect(legacyMenu.getByRole('menuitem')).toHaveText([...commands]);
      await expect(
        legacyMenu.getByRole('menuitem', { name: commands[2], exact: true })
      ).toBeDisabled();
      await more.click();
      await expectReferenceCommands();
      expect(historyRequests).toEqual([]);
      await reply.screenshot({
        path: testInfo.outputPath('session-reference-menu.png'),
        animations: 'disabled'
      });
      await copy.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(excerpt);
      await expect(menu).toBeHidden();
      expect(historyRequests).toEqual([]);
      // Exercise the longer English label in the same mobile menu.
      const syncLocale = (locale: 'zh-CN' | 'en-US') =>
        page.evaluate((newValue) => {
          const key = 'mar.locale.v2';
          localStorage.setItem(key, newValue);
          window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
        }, locale);
      await syncLocale('en-US');
      const englishActions = `${reference.title}: Reference actions`;
      await main.getByRole('button', { name: englishActions, exact: true }).click();
      const englishMenu = page.getByRole('menu', { name: englishActions, exact: true });
      await expect(englishMenu.getByRole('menuitem')).toHaveText([
        'Open Aside',
        'Open Main',
        'Copy excerpt'
      ]);
      await englishMenu.screenshot({
        path: testInfo.outputPath('session-reference-menu-en-US.png'),
        animations: 'disabled'
      });
      await englishMenu.getByRole('menuitem', { name: 'Open Aside', exact: true }).press('Escape');
      await syncLocale('zh-CN');
      await more.click();
      await openAside.click();
    } else {
      await card.click();
    }
    if (viewport === 'narrow desktop') {
      // Hidden tabs may use the session ID until their detail is loaded.
      await expect(sessionTab).toHaveAttribute('aria-selected', 'true');
      await expect(aside).toBeHidden();
      await expect(card).toBeVisible();
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(aside.getByRole('button', { name, exact: true })).toBeVisible();
      await expect(aside.locator(hit)).toHaveCount(0);
      await card.click();
    }
    await expect(aside.locator(hit)).toBeInViewport();
    await expect(main.locator(hit)).toHaveCount(0);
    await expect(aside.getByRole('searchbox')).toBeHidden();
    if (viewport === 'desktop') {
      const outsideActions = `${outsideTitle}：引用操作`;
      const initialRequests = historyRequests.length;
      await main.getByRole('button', { name: outsideActions, exact: true }).click();
      await page
        .getByRole('menu', { name: outsideActions, exact: true })
        .getByRole('menuitem', { name: commands[1], exact: true })
        .click();
      await expect(page.getByText('此会话不在当前工作区内。')).toBeVisible();
      expect(historyRequests).toHaveLength(initialRequests);
      await expect(main.locator(hit)).toHaveCount(0);
      await more.click();
      await openMain.click();
      await expect(main.locator(hit)).toBeInViewport();
      await expect(aside.locator(hit)).toBeVisible();
    }
    expect(searchRequests).toEqual([]);
  });
}

test('A remote reference switches to the verified workspace and opens the exact Aside message', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const remote = {
    id: 'remote-session',
    workspaceId: 'workspace-2',
    runner: 'codex',
    runnerTitle: 'Remote evidence',
    externalSessionId: 'remote-session',
    nativeControl: 'EXTERNAL',
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['history.read'] }
  };
  const card = {
    nodeId: 'node-1',
    workspaceId: remote.workspaceId,
    sessionId: remote.id,
    title: 'Remote evidence',
    messageRef: 'remote-ref'
  };
  await openWorkspace(page, {
    twoSessions: true,
    sessionAside: true,
    latestReply: '```mar-session\n' + JSON.stringify(card) + '\n```'
  });
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'DIRECTORY' },
        { id: 'workspace-2', path: '/remote', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route(/\/api\/agent-sessions\/remote-session\?.*$/, (route) =>
    json(route, { session: remote })
  );
  await page.route(/\/api\/agent-sessions\?nodeId=node-1&.*workspaceId=workspace-2.*/, (route) =>
    json(route, { sessions: [remote], nextCursor: null })
  );
  const rows = (index: number) =>
    segments(index, index).map((segment) => ({ ...segment, sessionId: remote.id }));
  await page.route('**/api/agent-sessions/remote-session/watch**', (route) =>
    route.request().method() === 'DELETE'
      ? json(route, { released: true })
      : fulfillMockSessionWatch(page, route, remote, {
          kind: 'session-watch-snapshot',
          sequence: 1,
          session: remote,
          runs: [],
          queue: { version: 0, paused: false, items: [] },
          context: null,
          conversation: {
            unit: 'SEGMENT',
            snapshotSequence: 1,
            nextCursor: null,
            segments: rows(17)
          }
        })
  );
  await page.route('**/api/agent-sessions/remote-session/history/window?**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get('workspaceId')).toBe('workspace-2');
    expect(params.get('messageRef')).toBe('remote-ref');
    return json(route, {
      segments: rows(7),
      anchor: { segmentId: 'segment-7', itemId: 'item-7' },
      beforeCursor: null,
      afterCursor: null
    });
  });
  await page.locator('.session-row').filter({ hasText: 'Release planning' }).click();
  await page.getByRole('button', { name: 'Remote evidence：在侧栏打开原消息' }).click();
  await expect(
    page.locator('.workspace-aside').getByText(historyText(7), { exact: true })
  ).toBeInViewport();
});

test('Interrupted history search keeps early hits and retries from the start after reconnect', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkspace(page);
  const hit = {
    sessionId,
    title: 'Release planning',
    messageRef: 'first',
    timestamp: 1_800_000_007_000,
    snippet: { before: 'The ', match: needle, after: ' is ready.' }
  };
  const early = Array.from({ length: 30 }, (_, index) => ({
    ...hit,
    messageRef: `early-${index}`
  }));
  const pending = Promise.withResolvers<void>();
  let searches = 0;
  await page.route('**/api/workspaces/workspace-1/session-history/search', async (route) => {
    const { scan } = route.request().postDataJSON();
    if (scan.cancel) return json(route, { matches: [], nextCursor: null, partial: false });
    if (scan.offset !== undefined) {
      await pending.promise;
      return route.abort();
    }
    const done = ++searches > 1;
    const matches = done ? [...early, hit] : early;
    return json(route, {
      matches,
      nextCursor: null,
      partial: false,
      scan: { offset: matches.length, done }
    });
  });
  const connect = (online: boolean) =>
    page.evaluate((value) => {
      (
        window as unknown as {
          __consoleMockWorkbenchWebSocket: {
            emitNodeConnection(id: string, online: boolean): void;
          };
        }
      ).__consoleMockWorkbenchWebSocket.emitNodeConnection('node-1', value);
    }, online);
  try {
    await page.keyboard.press('Control+Shift+H');
    const aside = page.locator('.workspace-aside');
    const input = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
    await input.fill(needle);
    await input.press('Enter');
    const results = aside.locator('[data-session-history-result]');
    await expect(results).toHaveCount(early.length);
    await results.last().scrollIntoViewIfNeeded();
    await expect(results.first()).not.toBeInViewport();
    await connect(false);
    await expect(aside.getByText('搜索中断，点击重试')).toBeVisible();
    await connect(true);
    const retry = aside.getByRole('button', { name: '搜索中断，点击重试' });
    await expect(retry).toBeInViewport();
    await expect(results.first()).not.toBeInViewport();
    await expect(results).toHaveCount(early.length);
    expect(searches).toBe(1);
    await retry.click();
    await expect(results).toHaveCount(early.length + 1);
    await expect(retry).toHaveCount(0);
    expect(searches).toBe(2);
  } finally {
    pending.resolve();
  }
});

test('Search displays an actionable hit before the scan completes and inserts a newer late hit', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkspace(page);
  const first = Promise.withResolvers<void>();
  const later = Promise.withResolvers<void>();
  let scanId: string | undefined;
  const older = {
    sessionId,
    title: 'Release planning',
    messageRef: 'persisted-message-ref',
    timestamp: 1_800_000_007_000,
    snippet: { before: 'The ', match: needle, after: ' is ready.' }
  };
  await page.route('**/api/workspaces/workspace-1/session-history/search', async (route) => {
    const { scan } = route.request().postDataJSON();
    if (scan.offset === undefined) {
      scanId = scan.id;
      await first.promise;
      return json(route, {
        matches: [older],
        nextCursor: null,
        partial: false,
        scan: { offset: 1, done: false }
      });
    }
    expect(scan).toEqual({ id: scanId, offset: 1 });
    await later.promise;
    return json(route, {
      matches: [
        {
          ...older,
          title: 'Newer late result',
          timestamp: older.timestamp + 10,
          messageRef: 'late-result'
        },
        ...Array.from({ length: 99 }, (_, index) => ({
          ...older,
          title: `Earlier result ${index + 1}`,
          timestamp: older.timestamp - index - 1,
          messageRef: `earlier-result-${index + 1}`
        }))
      ],
      nextCursor: null,
      partial: true,
      scan: { offset: 101, done: true }
    });
  });
  try {
    await page.keyboard.press('Control+Shift+H');
    const aside = page.locator('.workspace-aside');
    const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
    await search.fill(needle);
    await search.press('Enter');
    const loading = aside.getByRole('status').filter({ hasText: '加载中…' });
    await expect(loading).toBeVisible();
    await expect(loading.locator('[data-mar-icon="loading-action"]')).toBeVisible();
    expect(await loading.evaluate((status) => status.closest('[aria-busy="true"]'))).toBeNull();
    first.resolve();
    const results = aside.locator('[data-session-history-result]');
    await expect(results).toHaveCount(1);
    const tailLoading = aside.locator('.session-history-search__append').getByRole('status');
    await expect(tailLoading).toHaveText('加载中…');
    await expect(tailLoading.locator('[data-mar-icon="loading-action"]')).toBeVisible();
    const coverage = aside.getByText('部分会话历史暂不可用，以下结果可能不完整。');
    await expect(coverage).toHaveCount(0);
    await results.first().click();
    await expect(page.locator('[data-history-item="item-7"]')).toBeInViewport();
    later.resolve();
    await expect(results).toHaveCount(100);
    await expect(loading).toHaveCount(0);
    await expect(results.first()).toContainText('Newer late result');
    await expect(results.nth(1)).toContainText('Release planning');
    await expect(results.last()).toContainText('Earlier result 98');
    await expect(coverage).toHaveCount(0);
    await expect(aside.getByText('仅显示 100 条匹配。', { exact: false })).toBeAttached();
  } finally {
    first.resolve();
    later.resolve();
  }
});

function highlightedText(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(CSS.highlights.get('mar-history-match') ?? [], (range) => range.toString())
  );
}

test('Search restores the history viewport after switching sessions without following live output', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 710 });
  await openWorkspace(page, { twoSessions: true });
  await page.keyboard.press('Control+Shift+H');
  const aside = page.locator('.workspace-aside');
  const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
  await search.fill(needle);
  await search.press('Enter');
  const result = aside.getByText('Release planning', { exact: true });
  await result.click();

  const pane = page.locator('.workspace-grid > .conversation-panel');
  const hit = pane.locator('[data-history-item="item-7"]');
  await expect(hit).toBeFocused();
  expect(await highlightedText(page)).toEqual([needle]);
  const scroll = pane.locator('.conversation-scroll');
  const newer = pane.getByRole('button', { name: '加载更新消息', exact: true });
  await newer.click();
  await expect(pane.getByText(historyText(16), { exact: true })).toBeAttached();
  const reading = pane.getByText(historyText(13), { exact: true });
  await reading.scrollIntoViewIfNeeded();
  const offset = async () => (await reading.boundingBox())!.y - (await scroll.boundingBox())!.y;
  const previousOffset = await offset();
  const firstSession = page.locator('.session-row').filter({ hasText: 'Release planning' });
  const secondSession = page.locator('.session-row').filter({ hasText: 'Second conversation' });
  await secondSession.click();
  await expect(hit).toHaveCount(0);
  expect(await highlightedText(page)).toEqual([]);
  await firstSession.click();
  await expect(reading).toBeInViewport();
  expect(await highlightedText(page)).toEqual([needle]);
  await expect.poll(async () => Math.abs((await offset()) - previousOffset)).toBeLessThan(3);
  await expect(hit).not.toBeFocused();

  const liveText = historyText(18);
  await expect
    .poll(() =>
      page.evaluate(
        (liveSegments) => {
          const socket = (
            window as unknown as {
              __consoleMockWorkbenchWebSocket: {
                activeWatch?: { sessionId: string };
                emitSessionEvent(category: string, payload: unknown): boolean;
              };
            }
          ).__consoleMockWorkbenchWebSocket;
          return (
            socket.activeWatch?.sessionId === liveSegments[0]?.sessionId &&
            socket.emitSessionEvent('conversation', {
              snapshot: { unit: 'SEGMENT', segments: liveSegments, nextCursor: null }
            })
          );
        },
        segments(18, 18)
      )
    )
    .toBe(true);
  await expect(pane.getByText(liveText, { exact: true })).toHaveCount(0);
  expect(Math.abs((await offset()) - previousOffset)).toBeLessThan(3);
  await pane.getByRole('button', { name: '回到最新', exact: true }).click();
  await expect(pane.getByText(liveText, { exact: true })).toBeInViewport();
  await expect(hit).toHaveCount(0);
  expect(await highlightedText(page)).toEqual([]);

  // A restored window must not be able to resurrect an authoritatively rejected boundary.
  await result.click();
  await expect(hit).toBeInViewport();
  await secondSession.click();
  await firstSession.click();
  await expect(hit).toBeInViewport();
  await page.route('**/api/agent-sessions/session-1/history/window?**', (route) =>
    json(route, { error: { code: 'EVENT_CURSOR_INVALID', message: 'History changed.' } }, 409)
  );
  await newer.click();
  await expect(hit).toHaveCount(0);
  await expect(pane.getByText(latest, { exact: true })).toBeInViewport();
  await secondSession.click();
  await firstSession.click();
  await expect(pane.getByText(latest, { exact: true })).toBeInViewport();
  await expect(hit).toHaveCount(0);
});

test('Search opens the main-session hit, pages in both directions and returns to latest', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkspace(page);
  const aside = page.locator('.workspace-aside');
  const searchTab = aside.getByRole('tab', { name: '搜索', exact: true });
  await expect(searchTab).toBeEnabled();
  await page.keyboard.press('Control+Shift+H');
  await expect(searchTab).toHaveAttribute('aria-selected', 'true');
  const files = aside.getByRole('radio', { name: '文件内容', exact: true });
  const history = aside.getByRole('radio', { name: '会话内容', exact: true });
  await expect(files).toBeVisible();
  await expect(history).toBeChecked();
  const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
  await expect(search).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(history).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(files).toBeFocused();
  await expect(files).toBeChecked();
  await expect(search).toBeHidden();
  await page.keyboard.press('ArrowRight');
  await expect(history).toBeFocused();
  await expect(history).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(search).toBeFocused();
  await expect(search).not.toHaveAttribute('required');
  await expect(aside.getByText('搜索会话历史', { exact: true })).toHaveCount(0);
  await expect(aside.getByText(/不包含子会话/)).toHaveCount(0);
  const refresh = aside
    .locator('.session-history-search .mar-ui-input')
    .getByRole('button', { name: '执行会话历史搜索', exact: true });
  await expect(refresh).toHaveAttribute('type', 'submit');
  await expect(refresh).toHaveText('');
  await expect(refresh.locator('[data-mar-icon="refresh"]')).toBeVisible();
  await expect(
    aside.locator('.session-history-search .mar-ui-input [data-mar-icon="search"]')
  ).toBeVisible();
  const searchPath = '**/api/workspaces/workspace-1/session-history/search';
  const queries: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/session-history/search'))
      queries.push(request.postDataJSON().query);
  });
  await refresh.click();
  await search.fill('   ');
  await search.press('Enter');
  await expect(aside.getByRole('alert')).toHaveCount(0);
  await expect(search).not.toHaveAttribute('aria-invalid', 'true');
  await search.fill(needle);
  await search.press('Enter');
  const result = aside.getByText('Release planning', { exact: true });
  await expect(result).toBeVisible();
  const refreshed = page.waitForResponse(searchPath);
  await refresh.click();
  await refreshed;
  expect(queries).toEqual([needle, needle]);
  await result.click();

  const pane = page.locator('.workspace-grid > .conversation-panel');
  const hit = pane.locator('[data-history-item="item-7"]');
  await expect(hit).toContainText(historyText(7));
  await expect(hit).toBeInViewport();
  await expect(pane.getByText(latest, { exact: true })).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('history-search-hit.png'),
    animations: 'disabled'
  });
  await aside.getByText('Expired result', { exact: true }).click();
  await expect(aside.getByRole('alert')).toContainText('这条命中消息已无法定位');
  await expect(hit).toBeInViewport();
  await expect(pane.getByText(latest, { exact: true })).toHaveCount(0);

  // Scrolling the offscreen control into view can itself request the older page
  // before the click. Activate it without moving the history viewport first.
  const older = pane.getByRole('button', { name: '加载更早记录', exact: true });
  await older.evaluate((button: HTMLElement) => button.focus({ preventScroll: true }));
  await page.keyboard.press('Enter');
  const retry = pane.getByRole('button', { name: '加载失败，点击重试', exact: true });
  await expect(retry).toHaveAttribute(
    'aria-description',
    '部分历史暂时不可读取，请重试。\n错误码：SESSION_HISTORY_UNAVAILABLE'
  );
  await expect(hit).toBeAttached();
  await retry.click();
  await expect(pane.getByText(historyText(0), { exact: true })).toBeAttached();
  await pane.getByRole('button', { name: '加载更新消息', exact: true }).click();
  await expect(pane.getByText(historyText(16), { exact: true })).toBeAttached();
  await expect(hit).toBeAttached();
  await pane.getByRole('button', { name: '回到最新', exact: true }).click();
  await expect(pane.getByText(latest, { exact: true })).toBeInViewport();
  await expect(hit).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('history-return-to-latest.png'),
    animations: 'disabled'
  });
});

for (const [theme, color, background] of [
  ['daylight', 'rgb(133, 74, 0)', 'rgb(255, 243, 222)'],
  ['dark', 'rgb(248, 203, 114)', 'rgb(48, 38, 25)']
] as const) {
  test(`Search highlights only rendered words and reveals the first match in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 740 });
    await openWorkspace(page, { theme });
    await page.route('**/api/agent-sessions/session-1/history/window?**', (route) => {
      const paragraphs = Array.from({ length: 32 }, (_, i) => `Introduction paragraph ${i + 1}.`);
      const text = [
        ...paragraphs,
        'UAT 检查：RELEASE **checklist** 已就绪。',
        `请在发布前确认 \`${needle}\`，再继续。`
      ].join('\n\n');
      return json(route, {
        segments: segments(7, 8, (index) => (index === 7 ? text : `Different message: ${needle}`)),
        anchor: { segmentId: 'segment-7', itemId: 'item-7' },
        beforeCursor: null,
        afterCursor: null
      });
    });
    await page.keyboard.press('Control+Shift+H');
    const aside = page.locator('.workspace-aside');
    const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
    await search.fill(needle);
    await search.press('Enter');
    await aside.getByText('Release planning', { exact: true }).click();

    const pane = page.locator('.workspace-grid > .conversation-panel');
    const hit = pane.locator('[data-history-item="item-7"]');
    await expect(hit).toBeFocused();
    await expect(hit).toHaveCSS('outline-style', 'none');
    await expect(hit.getByText('Introduction paragraph 1.', { exact: true })).not.toBeInViewport();
    await expect(
      hit.getByText('UAT 检查：RELEASE checklist 已就绪。', { exact: true })
    ).toBeInViewport();
    expect(await highlightedText(page)).toEqual(['RELEASE checklist', needle]);
    const rendering = await hit
      .locator('.agent-markdown p')
      .filter({ hasText: 'UAT 检查' })
      .evaluate((p) => {
        const name = 'mar-history-match';
        const style = getComputedStyle(p, `::highlight(${name})`);
        const colors = [style.color, style.backgroundColor];
        const highlight = CSS.highlights.get(name)!;
        const measure = () => [
          p.getBoundingClientRect().toJSON(),
          ...Array.from(highlight).flatMap((range) =>
            range instanceof Range
              ? Array.from(range.getClientRects(), (rect) => rect.toJSON())
              : []
          )
        ];
        const marked = measure();
        CSS.highlights.delete(name);
        const unmarked = measure();
        CSS.highlights.set(name, highlight);
        return { colors, marked, unmarked };
      });
    expect(rendering.colors).toEqual([color, background]);
    expect(rendering.marked.length).toBeGreaterThan(1);
    expect(rendering.marked).toEqual(rendering.unmarked);
    await pane.screenshot({
      path: testInfo.outputPath(`history-keyword-${theme}.png`),
      animations: 'disabled'
    });
  });
}

test('Search reveals the message without highlighting a hidden Markdown match or a neighboring reply', async ({
  page
}) => {
  await openWorkspace(page);
  await page.route('https://example.test/image.png', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfV0AAAAASUVORK5CYII=',
        'base64'
      )
    })
  );
  await page.route('**/api/agent-sessions/session-1/history/window?**', (route) =>
    json(route, {
      segments: segments(7, 8, (index) =>
        index === 7
          ? `[Read more](https://example.test/ "${needle}")\n\nrelease ![Diagram](https://example.test/image.png)checklist`
          : historyText(7)
      ),
      anchor: { segmentId: 'segment-7', itemId: 'item-7' },
      beforeCursor: null,
      afterCursor: null
    })
  );
  await page.keyboard.press('Control+Shift+H');
  const aside = page.locator('.workspace-aside');
  const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
  await search.fill(needle);
  await search.press('Enter');
  await aside.getByText('Release planning', { exact: true }).click();

  const hit = page.locator('[data-history-item="item-7"]');
  await expect(hit).toBeFocused();
  await expect(hit.getByRole('link', { name: 'Read more' })).toBeInViewport();
  await expect(hit.getByRole('img', { name: 'Diagram' })).toHaveCount(1);
  expect(await highlightedText(page)).toEqual([]);
});

for (const [label, tag, text, count] of [
  ['code block', 'pre', `\`\`\`text\n${'x'.repeat(250)} ${needle}\n\`\`\``, 1],
  [
    'table',
    'table',
    `| Context | Match |\n| --- | --- |\n| ${'x'.repeat(250)} | release **checklist** |\n\n${needle}`,
    2
  ]
] as const) {
  test(`Search brings the first match inside a horizontally scrollable ${label} into view`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openWorkspace(page);
    await page.route('**/api/agent-sessions/session-1/history/window?**', (route) =>
      json(route, {
        segments: segments(7, 7, () => text),
        anchor: { segmentId: 'segment-7', itemId: 'item-7' },
        beforeCursor: null,
        afterCursor: null
      })
    );
    await page.keyboard.press('Control+Shift+H');
    const aside = page.locator('.workspace-aside');
    const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
    await search.fill(needle);
    await search.press('Enter');
    await aside.getByText('Release planning', { exact: true }).click();

    const scroller = page.locator(`[data-history-item="item-7"] ${tag}`);
    await expect(scroller).toBeInViewport();
    expect(await highlightedText(page)).toEqual(Array<string>(count).fill(needle));
    const geometry = await scroller.evaluate((element) => {
      const range = [...CSS.highlights.get('mar-history-match')!][0] as Range;
      const { left, right } = range.getBoundingClientRect();
      const start = element.getBoundingClientRect().left + element.clientLeft;
      return { left, right, start, width: element.clientWidth, scrolled: element.scrollLeft };
    });
    expect(geometry.scrolled).toBeGreaterThan(0);
    expect(geometry.left).toBeGreaterThanOrEqual(geometry.start - 1);
    expect(geometry.right).toBeLessThanOrEqual(geometry.start + geometry.width + 1);
  });
}

test('Long search window pages down twice and back up without following the live tail', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 750 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openWorkspace(page);
  const older = Promise.withResolvers<void>();
  const requests: (string | null)[] = [];
  function batch(start: number) {
    return segments(start, start + 2).map((segment) => {
      const reply = segment.items[0]!;
      return {
        ...segment,
        items: Array.from({ length: 70 }, (_, i) =>
          segment.id === 'segment-7' && i === 35
            ? reply
            : {
                ...reply,
                id: segment.id + '-' + i,
                payload: {
                  ...reply.payload,
                  text: segment.id + ' reply ' + i + (i % 5 === 1 ? ' extra'.repeat(100) : '')
                }
              }
        )
      };
    });
  }
  await page.route('**/api/agent-sessions/session-1/history/window?**', async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    requests.push(cursor);
    if (cursor === 'after-8')
      return json(route, { segments: batch(9), beforeCursor: null, afterCursor: 'after-11' });
    if (cursor === 'after-11')
      return json(route, { segments: batch(12), beforeCursor: null, afterCursor: null });
    if (cursor === 'before-6') {
      await older.promise;
      return json(route, { segments: batch(3), beforeCursor: null, afterCursor: null });
    }
    return json(route, {
      segments: batch(6),
      anchor: { segmentId: 'segment-7', itemId: 'item-7' },
      beforeCursor: 'before-6',
      afterCursor: 'after-8'
    });
  });
  await page.keyboard.press('Control+Shift+H');
  const aside = page.locator('.workspace-aside');
  const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
  await search.fill(needle);
  await search.press('Enter');
  await aside.getByText('Release planning', { exact: true }).click();
  const pane = page.locator('.workspace-grid > .conversation-panel');
  const scroll = pane.locator('.conversation-scroll');
  const hit = scroll.locator('[data-history-item="item-7"]');
  const row = (id: number, i: number) =>
    scroll.getByText('segment-' + id + ' reply ' + i, { exact: true });
  const latestButton = pane.getByRole('button', { name: '回到最新', exact: true });
  await expect(hit).toBeInViewport();
  await expect(hit).toBeFocused();
  expect(requests).toEqual([null]);
  await scroll.hover();
  for (const [id, i, direction] of [
    [8, 69, 1],
    [11, 69, 1],
    [6, 0, -1]
  ] as const) {
    await page.mouse.wheel(0, direction * (await scroll.evaluate((e) => e.scrollHeight)));
    const retained = row(id, i);
    await expect(retained).toBeInViewport();
    const before = (await retained.boundingBox())!.y;
    // Hold the prepend until we have measured its anchor. At the other edge,
    // the same native wheel that requests a page must not scroll into it.
    if (direction > 0) await page.mouse.wheel(0, 150);
    else older.resolve();
    await expect(direction > 0 ? row(id + 1, 0) : row(id - 1, 69)).toBeAttached();
    await expect(retained).toBeInViewport();
    await expect
      .poll(async () => Math.abs((await retained.boundingBox())!.y - before))
      .toBeLessThan(2);
    await expect(latestButton).toBeVisible();
    await expect(scroll.getByText(latest, { exact: true })).toHaveCount(0);
    expect(await scroll.locator('[data-entry-key]').count()).toBeLessThan(120);
  }
  expect(requests).toEqual([null, 'after-8', 'after-11', 'before-6']);
  await page.mouse.wheel(0, await scroll.evaluate((e) => e.scrollHeight));
  await expect(row(14, 69)).toBeInViewport();
  await expect(latestButton).toBeVisible();
  await latestButton.click();
  await expect(scroll.getByText(latest, { exact: true })).toBeInViewport();
  await expect(hit).toHaveCount(0);
});

test('Search reveals a distant hit in long history without mounting the intervening records', async ({
  page
}) => {
  await openWorkspace(page, { twoSessions: true });
  await page.route('**/api/agent-sessions/session-1/history/window?**', (route) => {
    const [segment] = segments(7, 7);
    const reply = segment!.items[0]!;
    const items = Array.from({ length: 500 }, (_, i) =>
      i === 240
        ? reply
        : {
            ...reply,
            id: 'archived-' + i,
            payload: { ...reply.payload, text: historyText(i + 100) }
          }
    );
    return json(route, {
      segments: [{ ...segment, items }],
      anchor: { segmentId: 'segment-7', itemId: 'item-7' },
      beforeCursor: null,
      afterCursor: null
    });
  });
  await page.keyboard.press('Control+Shift+H');
  const aside = page.locator('.workspace-aside');
  const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
  await search.fill(needle);
  await search.press('Enter');
  await aside.getByText('Release planning', { exact: true }).click();
  const hit = page.locator('[data-history-item="item-7"]');
  await expect(hit).toBeFocused();
  await expect(hit).toBeInViewport();
  await expect(page.getByText(historyText(339), { exact: true })).toBeAttached();
  await expect(page.getByText(historyText(341), { exact: true })).toBeAttached();
  await expect(hit).toBeInViewport();
  expect(await highlightedText(page)).toEqual([needle]);
  expect(await page.locator('[data-entry-key]').count()).toBeLessThan(150);
  const scroll = page.locator('.workspace-grid > .conversation-panel .conversation-scroll');
  await scroll.focus();
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight * 0.2;
  });
  await expect(hit).not.toBeInViewport();
  const visible = scroll.locator('[data-entry-key*="archived-"]:visible');
  await expect
    .poll(() =>
      visible.evaluateAll((rows) =>
        rows.some((row) => {
          const rect = row.getBoundingClientRect();
          return rect.top > 0 && rect.bottom < innerHeight;
        })
      )
    )
    .toBe(true);
  const reading = await scroll.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const center = rect.top + rect.height / 2;
    const row = [...element.querySelectorAll<HTMLElement>('[data-entry-key]')].find(
      (row) =>
        row.getBoundingClientRect().top >= center - 60 &&
        row.getBoundingClientRect().top < center + 60
    )!;
    element.scrollTop += row.getBoundingClientRect().top + row.clientHeight / 2 - center;
    return { key: row.dataset.entryKey, offset: row.getBoundingClientRect().top - rect.top };
  });
  expect(reading.key).toContain('archived-');
  await page.locator('.session-row').filter({ hasText: 'Second conversation' }).click();
  await expect(hit).toHaveCount(0);
  await page.locator('.session-row').filter({ hasText: 'Release planning' }).click();
  const restored = scroll.locator('[data-entry-key="' + reading.key + '"]');
  await expect(restored).toBeInViewport();
  await expect
    .poll(async () =>
      Math.abs((await restored.boundingBox())!.y - (await scroll.boundingBox())!.y - reading.offset)
    )
    .toBeLessThan(3);
  await expect(hit).not.toBeFocused();
});

test('Search opens and focuses only the matching message in a folded Agent collaboration group', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkspace(page);
  await page.route('**/api/agent-sessions/session-1/history/window?**', (route) => {
    const [segment] = segments(7, 7);
    const group = (id: string, text: string, isStart: boolean) => ({
      ...segment!.items[0]!,
      id,
      kind: 'user_message' as const,
      processGroup: { id: 'completed-process', ...(isStart ? { isStart: true as const } : {}) },
      payload: { text, clientMessageId: null, contexts: [], delivery: 'ACCEPTED' as const }
    });
    return json(route, {
      segments: [
        {
          ...segment,
          items: [
            group('item-7', 'Context\n'.repeat(11) + historyText(7), true),
            group('sibling', 'A different message', false)
          ]
        }
      ],
      anchor: { segmentId: 'segment-7', itemId: 'item-7' },
      beforeCursor: null,
      afterCursor: null
    });
  });
  await page.keyboard.press('Control+Shift+H');
  const aside = page.locator('.workspace-aside');
  const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
  await search.fill(needle);
  await search.press('Enter');
  await aside.getByText('Release planning', { exact: true }).click();

  const pane = page.locator('.workspace-grid > .conversation-panel');
  const hit = pane.locator('[data-history-item="item-7"]');
  await expect(hit).toBeFocused();
  await expect(hit.locator('.collaboration-message-content')).toContainText(historyText(7));
  await expect(hit.locator('.detail-preview-toggle')).toHaveAttribute('aria-expanded', 'true');
  expect(await highlightedText(page)).toEqual([needle]);
  const sibling = pane.locator('details.agent-collaboration-message:not([data-history-item])');
  await expect(sibling.locator('summary')).toHaveText('receive');
  await expect(sibling).not.toContainText('A different message');
  await expect(sibling).toBeVisible();
  await expect(sibling.locator('.collaboration-message-content')).toHaveCount(0);
});

test('Desktop session-history search requests the next slice only at the visible tail', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await openWorkspace(page);
  const cursors: (string | undefined)[] = [];
  await page.route('**/api/workspaces/workspace-1/session-history/search', (route) => {
    const { cursor } = route.request().postDataJSON();
    cursors.push(cursor);
    const matches = Array.from({ length: cursor === undefined ? 20 : 1 }, (_, index) => ({
      sessionId,
      title: cursor === undefined ? `Match ${index + 1}` : 'Older match',
      segmentId: `segment-${index}`,
      itemId: cursor === undefined ? `item-${index}` : 'older-item',
      timestamp: null,
      snippet: { before: '', match: needle, after: '' }
    }));
    return json(route, {
      matches,
      nextCursor: cursor === undefined ? 'older' : null,
      partial: false
    });
  });
  await page.keyboard.press('Control+Shift+H');
  const aside = page.locator('.workspace-aside');
  const search = aside.getByRole('searchbox', { name: '搜索会话历史', exact: true });
  await search.fill(needle);
  await search.press('Enter');
  await expect(aside.getByText('Match 1', { exact: true })).toBeInViewport();
  const append = aside.locator('.session-history-search__append');
  await expect(append).toBeAttached();
  await expect(append).not.toBeInViewport();
  expect(cursors).toEqual([undefined]);
  await append.scrollIntoViewIfNeeded();
  await expect(aside.getByText('Older match', { exact: true })).toBeVisible();
  expect(cursors).toEqual([undefined, 'older']);
});

test('Mobile session-history search retries automatic continuation and invalidates a dismissed hit', async ({
  page
}) => {
  let releaseHit!: () => void;
  const hitReady = new Promise<void>((resolve) => {
    releaseHit = resolve;
  });
  let releaseRetry!: () => void;
  const retryReady = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkspace(page, { hitReady, retryReady });
  await page.setViewportSize({ width: 390, height: 844 });
  const pane = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  const openAside = pane.getByRole('button', { name: '打开辅助工作面', exact: true });
  await openAside.click();
  await aside.getByRole('tab', { name: '搜索', exact: true }).click();
  await aside.getByRole('searchbox', { name: '搜索会话历史', exact: true }).fill(needle);
  await aside.getByRole('button', { name: '执行会话历史搜索', exact: true }).click();

  await expect(aside.getByRole('button', { name: '加载更多结果', exact: true })).toHaveCount(0);
  const append = aside.locator('.session-history-search__append');
  const retry = append.getByRole('button', { name: '加载失败，点击重试', exact: true });
  await expect(retry).toBeVisible();
  await expect(retry).toHaveAttribute('aria-description', /SESSION_HISTORY_UNAVAILABLE/);
  await expect(append.getByRole('alert')).toHaveCount(0);
  try {
    await retry.click();
    const busy = append.getByRole('button', { name: '加载中…', exact: true });
    await expect(busy).toHaveAttribute('aria-busy', 'true');
    await expect(busy).toBeFocused();
    await expect(busy).toHaveText('加载中…');
    await expect(busy.locator('[data-mar-icon="loading-action"]')).toBeVisible();
    await expect(append.getByRole('status')).toHaveCount(0);
  } finally {
    releaseRetry();
  }
  await expect(aside.getByText('Expired result', { exact: true })).toBeVisible();
  await expect(aside.getByRole('alert')).toHaveCount(0);
  await aside.getByText('Expired result', { exact: true }).click();
  await expect(aside.getByRole('alert')).toHaveCount(1);
  await expect(aside.getByRole('alert')).toHaveClass(/mar-ui-alert/);
  await expect(aside.getByRole('alert')).toContainText('这条命中消息已无法定位');

  const windowUrl = '**/api/agent-sessions/session-1/history/window?**';
  const hit = aside
    .locator('[data-session-history-result]')
    .filter({ hasText: 'Release planning' });
  try {
    const requested = page.waitForRequest(windowUrl);
    await hit.click();
    await requested;
    await expect(hit).toBeDisabled();
    await aside.getByRole('button', { name: '关闭工作区工具' }).click();
    await expect(aside).toBeHidden();
    await openAside.click();
    // The previously submitted search survives, but its pending navigation does not.
    await expect(hit).toBeEnabled();
    const delivered = page.waitForResponse(windowUrl);
    releaseHit();
    await delivered;
  } finally {
    releaseHit();
  }
  await expect(aside).toBeVisible();
  await expect(pane.locator('[data-history-item="item-7"]')).toHaveCount(0);
  await hit.click();
  await expect(aside).toBeHidden();
  await expect(pane.locator('[data-history-item="item-7"]')).toBeInViewport();
  expect(await highlightedText(page)).toEqual([needle]);
});
