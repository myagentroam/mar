import { expect, test, type Page } from '@playwright/test';
import type { ConversationSegment } from '../../packages/protocol/src/index.js';
import { json, mockConsoleApi } from './support/web-console-api.js';

// @test-covers packages/web-core/src/view/workbench/WorkspaceSessionPane.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceSessionHistorySearch.vue
// @test-covers packages/web-core/src/service/workbench-anchored-history-service.ts
// @test-covers packages/web-core/src/service/workspace-session-history-search-service.ts
const sessionId = 'session-1';
const needle = 'release checklist';
const latest = 'Latest live message';
const historyText = (index: number) =>
  index === 7 ? `The ${needle} is ready.` : `Archived message ${index}`;

function segments(start: number, end: number): ConversationSegment[] {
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
            text: index === 17 ? latest : historyText(index),
            model: null,
            format: 'markdown'
          }
        }
      ]
    };
  });
}

async function openWorkspace(page: Page, hitReady?: Promise<void>) {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    '0.16.25'
  );
  await page.addInitScript(() => localStorage.setItem('mar.theme', 'daylight'));
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_800_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: false, reasonCode: 'PERMISSION_DENIED' }
      }
    })
  );
  await page.route('**/api/workspaces/workspace-1/session-history/search', (route) => {
    expect(route.request().postDataJSON()).toEqual({ nodeId: 'node-1', query: needle });
    return json(route, {
      matches: [
        {
          sessionId,
          title: 'Release planning',
          segmentId: 'segment-7',
          itemId: 'item-7',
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
      partial: false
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
  await page.route(/\/api\/agent-sessions\/session-1\?[^/]*workspaceId=workspace-1/, (route) =>
    json(route, { session: detail })
  );
  await page.route('**/api/agent-sessions/session-1/turns?**', (route) =>
    json(route, {
      unit: 'SEGMENT',
      segments: segments(17, 17),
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
    expect(params.get('segmentId')).toBe('segment-7');
    expect(params.get('itemId')).toBe('item-7');
    await hitReady;
    return json(route, { segments: segments(1, 13), beforeCursor: 'before', afterCursor: 'after' });
  });
  await page.route('**/api/agent-sessions/stale-session/history/window?**', (route) =>
    json(route, { error: { code: 'SESSION_HISTORY_ANCHOR_NOT_FOUND', message: 'Not found' } }, 404)
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台', exact: true }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project', exact: true }).click();
}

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
  await expect(search).toHaveAttribute('required', '');
  await expect(aside.locator('.mar-ui-form-item__required')).toHaveCount(0);
  await expect(aside.getByText('搜索会话历史', { exact: true })).toHaveCount(0);
  await expect(aside.getByText(/不包含子会话/)).toHaveCount(0);
  const refresh = aside.getByRole('button', { name: '执行会话历史搜索', exact: true });
  await expect(refresh).toHaveAttribute('type', 'submit');
  await expect(refresh).toHaveText('');
  await refresh.click();
  await expect(aside.getByRole('alert')).toContainText('请输入会话历史搜索内容');
  await search.fill(needle);
  await search.press('Enter');
  const result = aside.getByText('Release planning', { exact: true });
  await expect(result).toBeVisible();
  const refreshed = page.waitForResponse('**/api/workspaces/workspace-1/session-history/search');
  await refresh.click();
  await refreshed;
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

  await pane.getByRole('button', { name: '加载更早记录', exact: true }).click();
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

test('Mobile session-history search invalidates a hit when the inspector is dismissed', async ({
  page
}) => {
  let releaseHit!: () => void;
  const hitReady = new Promise<void>((resolve) => {
    releaseHit = resolve;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkspace(page, hitReady);
  await page.setViewportSize({ width: 390, height: 844 });
  const pane = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  const openAside = pane.getByRole('button', { name: '打开辅助工作面', exact: true });
  await openAside.click();
  await aside.getByRole('tab', { name: '搜索', exact: true }).click();
  await aside.getByRole('searchbox', { name: '搜索会话历史', exact: true }).fill(needle);
  await aside.getByRole('button', { name: '执行会话历史搜索', exact: true }).click();

  await aside.getByText('Expired result', { exact: true }).click();
  await expect(aside.getByRole('alert')).toHaveCount(1);
  await expect(aside.getByRole('alert')).toContainText('这条命中消息已无法定位');

  const windowUrl = '**/api/agent-sessions/session-1/history/window?**';
  const hit = aside.getByRole('button', { name: /Release planning/ });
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
});
