import { selectMobileMode } from './support/mobile-mode.js';
import { startLiveReply, watchedConversation } from './support/web-conversation-fixture.js';
import {
  stationReport,
  inspectionReport,
  panelStart,
  panelEnd
} from './support/streaming-conversation.js';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  emitMockSessionEvent,
  fulfillMockSessionWatch,
  mockConsoleApi,
  json
} from './support/web-console-api.js';

for (const mobile of [false, true]) {
  test.describe(`History action recovery ${mobile ? 'mobile' : 'desktop'}`, () => {
    test.use({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile,
      hasTouch: mobile
    });

    test('Keeps retries focused and shows only rings while history loads across locales', async ({
      page
    }, testInfo) => {
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      let initialAttempts = 0;
      let releaseRetry!: () => void;
      const retryReady = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      await page.route('**/api/agent-sessions/session-1/watch*', async (route) => {
        initialAttempts += 1;
        if (initialAttempts <= 2) {
          if (initialAttempts === 2) await retryReady;
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              error: { code: 'TEMPORARILY_UNAVAILABLE', message: 'History unavailable' }
            })
          });
          return;
        }
        await fulfillMockSessionWatch(
          page,
          route,
          { id: 'session-1', workspaceId: 'workspace-1' },
          watchedConversation(
            [
              {
                id: 'short:segment:0',
                turnId: 'short',
                index: 0,
                status: 'SUCCEEDED',
                items: [
                  {
                    id: 'short-answer',
                    kind: 'assistant_message',
                    status: 'COMPLETED',
                    payload: { text: 'Short history' }
                  }
                ]
              }
            ],
            'older-page'
          )
        );
      });
      await page.goto('/console');
      await page.getByRole('button', { name: '进入控制台' }).click();
      if (mobile) await selectMobileMode(page, '工作');
      else await page.getByRole('button', { name: '工作', exact: true }).click();
      await page
        .locator('.workspace-tree')
        .getByRole('button', { name: /node-1/ })
        .click();
      const project = page
        .locator('.workspace-tree')
        .getByRole('button', { name: 'project', exact: true });
      await project.click();
      if (mobile) await page.getByRole('button', { name: '打开会话列表' }).click();
      await page.locator('.session-list .session-link').first().click();
      const retry = page.locator('button.conversation-reload');
      await expect(retry).toBeVisible();
      await retry.focus();
      await retry.press('Enter');
      await expect(retry).toBeFocused();
      await expect(retry).toHaveAttribute('aria-busy', 'true');
      await expect(retry).toHaveText('');
      await expect(retry.locator('.mar-busy-indicator')).toHaveCount(1);
      await expect(page.locator('.conversation-loading-initial .mar-busy-indicator')).toHaveCount(
        0
      );
      await expect.poll(() => initialAttempts).toBe(2);
      await retry.press('Enter');
      expect(initialAttempts).toBe(2);
      releaseRetry();
      await expect(retry).toHaveAttribute('aria-busy', 'false');
      await expect(retry).toBeFocused();
      let olderAttempts = 0;
      let releaseOlder!: () => void;
      const olderReady = new Promise<void>((resolve) => {
        releaseOlder = resolve;
      });
      await page.route('**/api/agent-sessions/session-1/turns*', async (route) => {
        olderAttempts += 1;
        if (olderAttempts === 1) {
          await json(route, { segments: [], nextCursor: 'manual-older-page', snapshotSequence: 2 });
          return;
        }
        await olderReady;
        await json(route, { segments: [], nextCursor: null, snapshotSequence: 2 });
      });
      await retry.press('Enter');
      await expect(page.getByText('Short history', { exact: true })).toBeVisible();
      await expect(page.locator('.mar-message')).toHaveCount(0, { timeout: 15_000 });
      await expect.poll(() => olderAttempts).toBe(1);
      const scroll = page.locator('.conversation-scroll');
      const history = scroll.locator('.conversation-history-control');
      await expect(history).toHaveText('');
      await expect(history.locator('button')).toHaveCount(0);
      expect(await scroll.evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(
        true
      );
      await scroll.focus();
      await scroll.press('PageUp');
      await expect(history).toHaveAttribute('aria-busy', 'true');
      // Reproduce the supported cross-tab locale update without reloading the pending request.
      await page.evaluate(() =>
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: 'mar.locale.v2',
            newValue: 'en-US'
          })
        )
      );
      await expect(history).toHaveText('');
      await expect(scroll.getByRole('status', { name: 'Loading earlier messages…' })).toBeVisible();
      await expect(scroll).toBeFocused();
      await expect(history.locator('.mar-busy-indicator')).toHaveCount(1);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect(history.locator('.mar-busy-indicator')).toHaveCSS(
        'animation-name',
        'mar-loading-ring-spin'
      );
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(history.locator('.mar-busy-indicator')).toHaveCSS('animation-name', 'none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect.poll(() => olderAttempts).toBe(2);
      await page.screenshot({ path: testInfo.outputPath('history-pending.png') });
      await scroll.press('PageUp');
      expect(olderAttempts).toBe(2);
      releaseOlder();
      await expect(history).toHaveCount(0);
      await expect(page.locator('.conversation-history-start')).toHaveCount(0);
      await expect(page.locator('.conversation-history-control .mar-busy-indicator')).toHaveCount(
        0
      );
    });
  });
}
test('Opening a session loads only the latest window without initial scroll backfill', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const turnRequests: string[] = [];
  let watchReads = 0;
  let releaseInitialTurns!: () => void;
  const initialTurnsReady = new Promise<void>((resolve) => {
    releaseInitialTurns = resolve;
  });
  page.on('request', (request) => {
    if (request.url().includes('/api/agent-sessions/session-1/turns'))
      turnRequests.push(request.url());
  });
  await page.route('**/api/agent-sessions/session-1/watch*', async (route) => {
    watchReads += 1;
    const segments = Array.from({ length: 10 }, (_, index) => ({
      id: `turn-${index + 1}:segment:0`,
      turnId: `turn-${index + 1}`,
      index: 0,
      status: 'SUCCEEDED',
      items: [
        {
          id: `item-${index + 1}`,
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: `第 ${index + 1} 条最新窗口记录：${'内容 '.repeat(40)}` }
        }
      ]
    }));
    if (watchReads > 1) {
      segments.push({
        id: 'turn-11:segment:0',
        turnId: 'turn-11',
        index: 0,
        status: 'SUCCEEDED',
        items: [
          {
            id: 'item-11',
            kind: 'assistant_message',
            status: 'COMPLETED',
            payload: { text: '重新打开后读取的最新消息' }
          }
        ]
      });
    }
    await initialTurnsReady;
    await fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation(segments, 'older-page')
    );
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  await expect.poll(() => watchReads).toBe(1);
  releaseInitialTurns();
  await expect(page.getByText(/第 10 条最新窗口记录/)).toBeVisible();
  await expect(page.getByRole('status', { name: '正在加载会话记录…' })).toHaveCount(0);
  await expect
    .poll(() =>
      page
        .locator('.conversation-scroll')
        .evaluate((element) =>
          Math.abs(element.scrollHeight - element.scrollTop - element.clientHeight)
        )
    )
    .toBeLessThanOrEqual(1);

  await page.reload();
  await expect(page.getByText(/第 10 条最新窗口记录/)).toBeVisible();
  await expect(page.locator('.session-list .session-link.selected')).toHaveCount(1);
  const reopenedWatchReads = watchReads;

  expect(turnRequests.filter((url) => url.includes('&cursor=older-page'))).toHaveLength(0);
  const conversationScroll = page.locator('.conversation-scroll');
  let scrollTop = 0;
  await expect
    .poll(async () => {
      scrollTop = await conversationScroll.evaluate((element) => {
        element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 120);
        element.dispatchEvent(new Event('scroll'));
        return element.scrollTop;
      });
      return page.getByRole('button', { name: '回到最新' }).count();
    })
    .toBe(1);
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();
  const latestButtonBounds = await page
    .getByRole('button', { name: '回到最新' })
    .evaluate((button) => {
      const scroll = button.closest<HTMLElement>('.conversation-scroll-region');
      if (scroll === null) throw new Error('conversation scroll region is missing');
      const buttonRect = button.getBoundingClientRect();
      const scrollRect = scroll.getBoundingClientRect();
      return {
        buttonTop: buttonRect.top,
        buttonBottom: buttonRect.bottom,
        buttonWidth: buttonRect.width,
        buttonHeight: buttonRect.height,
        scrollTop: scrollRect.top,
        scrollBottom: scrollRect.bottom
      };
    });
  expect(latestButtonBounds.buttonTop).toBeGreaterThanOrEqual(latestButtonBounds.scrollTop);
  expect(latestButtonBounds.buttonBottom).toBeLessThanOrEqual(latestButtonBounds.scrollBottom);
  expect(latestButtonBounds.scrollBottom - latestButtonBounds.buttonBottom).toBeLessThanOrEqual(16);
  expect(latestButtonBounds.buttonWidth).toBeLessThan(120);
  expect(latestButtonBounds.buttonHeight).toBeLessThanOrEqual(36);
  await page.waitForTimeout(250);
  expect(watchReads).toBe(reopenedWatchReads);
  await expect(page.getByText('重新打开后读取的最新消息')).toBeVisible();
  expect(scrollTop).toBeGreaterThanOrEqual(0);
  let olderAttempts = 0;
  let releaseOlder!: () => void;
  const olderReady = new Promise<void>((resolve) => {
    releaseOlder = resolve;
  });
  await page.route('**/api/agent-sessions/session-1/turns*', async (route) => {
    olderAttempts += 1;
    if (olderAttempts === 1) {
      await olderReady;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'TEMPORARILY_UNAVAILABLE', message: 'History unavailable' }
        })
      });
    } else {
      await json(route, { segments: [], nextCursor: null, snapshotSequence: 2 });
    }
  });
  await expect(page.getByRole('button', { name: '加载更早记录' })).toHaveCount(0);
  await conversationScroll.focus();
  await conversationScroll.press('Home');
  const historyLoading = page.locator('.conversation-history-control .mar-busy-indicator');
  await expect(historyLoading).toBeVisible();
  await expect(page.locator('.conversation-history-control')).toHaveText('');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(historyLoading).not.toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(historyLoading).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(page.locator('.conversation-history-control .mar-busy-indicator')).toHaveCount(1);
  expect(
    await historyLoading.evaluate((element) => {
      const reference = document.createElement('span');
      reference.style.color = 'var(--mar-ui-control-primary-bg)';
      element.append(reference);
      const expected = getComputedStyle(reference).color;
      reference.remove();
      return getComputedStyle(element).color === expected;
    })
  ).toBe(true);
  await expect(conversationScroll).toBeFocused();
  await expect(page.locator('.conversation-history-control')).toHaveAttribute('aria-busy', 'true');
  await conversationScroll.press('Home');
  expect(olderAttempts).toBe(1);
  releaseOlder();
  await expect(page.locator('.conversation-history-error')).toHaveText('加载失败，点击重试');
  await conversationScroll.evaluate((element) => element.dispatchEvent(new Event('scroll')));
  const retryOlder = page.locator('.conversation-history-control button');
  await expect(retryOlder).toBeVisible();
  expect(olderAttempts).toBe(1);
  await retryOlder.click();
  await expect(page.locator('.conversation-history-control')).toHaveCount(0);
  await expect(page.getByText('已到最早消息', { exact: true })).toHaveCount(0);
  await expect(conversationScroll).toBeFocused();
  expect(olderAttempts).toBe(2);
  await expect(page.locator('.conversation-history-error')).toHaveCount(0);
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    await page.emulateMedia({ reducedMotion });
    await conversationScroll.evaluate((element) => {
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
    });
    const latest = page.locator('.conversation-latest');
    await expect(latest).toBeVisible();
    const leave = await latest.evaluate(async (button: HTMLButtonElement) => {
      // Normal motion follows only after the smooth scroll reaches the bottom. Capture
      // the leave frame in the page so even the reduced-motion transition is observed.
      button.click();
      while (button.isConnected && !button.classList.contains('conversation-latest-leave-active'))
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      return { className: button.className, duration: getComputedStyle(button).transitionDuration };
    });
    expect(leave.className).toContain('conversation-latest-leave-active');
    expect(leave.duration).toBe(reducedMotion === 'reduce' ? '0s' : '0.16s, 0.16s');
    await expect(latest).toHaveCount(0);
    expect(
      await conversationScroll.evaluate((element) =>
        Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop)
      )
    ).toBeLessThanOrEqual(1);
  }
});
test('Switching from a paginated session to a new draft hides history backfill', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/agent-sessions/session-1/turns*', (route) =>
    json(route, { segments: [], nextCursor: 'older-page', snapshotSequence: 2 })
  );
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation(
        [
          {
            id: 'current:segment:0',
            turnId: 'current',
            index: 0,
            status: 'SUCCEEDED',
            items: [
              {
                id: 'current-message',
                kind: 'assistant_message',
                status: 'COMPLETED',
                payload: { text: '当前页会话内容' }
              }
            ]
          }
        ],
        'older-page'
      )
    )
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  const historyTrigger = page.locator('.conversation-history-control');
  await expect(historyTrigger).toBeVisible();
  await expect(historyTrigger.locator('button')).toHaveCount(0);

  await page
    .getByLabel('工作区会话', { exact: true })
    .getByRole('button', { name: '新建会话', exact: true })
    .click();

  await expect(page.getByRole('heading', { name: '新建会话' })).toBeVisible();
  await expect(historyTrigger).toHaveCount(0);
  await expect(page.getByRole('button', { name: '加载更早记录' })).toHaveCount(0);
});
test('New session drafts ignore late history pagination responses from the previous session', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let receivedWatchRequest = false;
  let releaseWatchRequest: (() => void) | undefined;
  const watchRequest = new Promise<void>((resolve) => {
    releaseWatchRequest = resolve;
  });
  await page.route('**/api/agent-sessions/session-1/watch*', async (route) => {
    receivedWatchRequest = true;
    await watchRequest;
    await fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation([], 'older-page')
    );
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  await expect.poll(() => receivedWatchRequest).toBe(true);

  await page
    .getByLabel('工作区会话', { exact: true })
    .getByRole('button', { name: '新建会话', exact: true })
    .click();
  releaseWatchRequest?.();

  await expect(page.getByRole('heading', { name: '新建会话' })).toBeVisible();
  await expect(page.getByRole('button', { name: '加载更早记录' })).toHaveCount(0);
});
test('Reselecting the active session does not recreate its Session Watch', async ({ page }) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let watchReads = 0;
  await page.route('**/api/agent-sessions/session-1/watch*', async (route) => {
    watchReads += 1;
    await fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation([
        {
          id: 'turn-1:segment:0',
          turnId: 'turn-1',
          index: 0,
          status: 'SUCCEEDED',
          items: [
            {
              id: 'reply-1',
              kind: 'assistant_message',
              status: 'COMPLETED',
              payload: { text: '当前快照回复' }
            }
          ]
        }
      ])
    );
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  const session = page.locator('.session-list .session-link').first();
  await session.click();
  await expect(page.getByText('当前快照回复', { exact: true })).toBeVisible();
  await session.click();

  await expect.poll(() => watchReads).toBe(1);
  await expect(page.getByText('当前快照回复', { exact: true })).toBeVisible();
});
test('Live history backfill inserts old Segments in Node order rather than after the current reply', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const current = {
    id: 'current:segment:0',
    turnId: 'current',
    index: 0,
    runId: 'run-1',
    status: 'RUNNING',
    items: [
      {
        id: 'current-reply',
        kind: 'assistant_message',
        status: 'IN_PROGRESS',
        payload: { text: '当前实时回复' }
      }
    ]
  };
  const earlier = {
    id: 'earlier:segment:0',
    turnId: 'earlier',
    index: 0,
    runId: null,
    status: 'SUCCEEDED',
    items: [
      {
        id: 'earlier-reply',
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: '上一轮历史回复' }
      }
    ]
  };
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      watchedConversation([current])
    )
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  await expect(page.getByText('当前实时回复', { exact: true })).toBeVisible();

  const hydrated = watchedConversation([earlier, current]);
  (hydrated.conversation as Record<string, unknown>).snapshotSequence = 2;
  await page.evaluate((snapshot) => {
    const socket = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket?: {
          activeWatch?: Record<string, unknown>;
          acceptSessionWatch(watch: Record<string, unknown>, payload: unknown): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    if (socket?.activeWatch === undefined) throw new Error('Session Watch is not active');
    socket.acceptSessionWatch(socket.activeWatch, snapshot);
  }, hydrated);
  const messages = page.locator('.conversation-item.assistant_message');
  await expect(messages).toHaveCount(2);
  await expect(messages.nth(0)).toContainText('上一轮历史回复');
  await expect(messages.nth(1)).toContainText('当前实时回复');
});
test('Initial session snapshots do not overwrite realtime Turns received in flight', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'events.live', 'turn.start'], []);
  const session = { id: 'session-1', workspaceId: 'workspace-1' };
  const conversation = (text: string, revision: number) =>
    watchedConversation([
      {
        id: 'turn-1:segment:0',
        turnId: 'turn-1',
        runId: 'run-1',
        index: 0,
        status: 'RUNNING',
        items: [
          {
            id: 'reply-1',
            kind: 'assistant_message',
            status: 'IN_PROGRESS',
            revision,
            payload: { text }
          }
        ]
      }
    ]);
  let releaseSnapshot!: () => void;
  const snapshotReady = new Promise<void>((resolve) => {
    releaseSnapshot = resolve;
  });
  let watchRequests = 0;
  let watchId: string | undefined;
  await page.route('**/api/agent-sessions/session-1/watch*', async (route) => {
    watchRequests += 1;
    watchId = route.request().postDataJSON().watchId;
    await snapshotReady;
    return fulfillMockSessionWatch(page, route, session, conversation('旧快照回复', 1));
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list .session-link').first().click();
  await expect.poll(() => watchRequests).toBe(1);
  expect(watchId).toBeTruthy();
  // The Watch is pending, so send on the requested lease before the mock accepts its snapshot.
  const segments = conversation('实时回复', 2).conversation.segments;
  await page.evaluate(
    (frame) => {
      const socket = (
        window as unknown as {
          __consoleMockWorkbenchWebSocket: { dispatch(frame: unknown): void };
        }
      ).__consoleMockWorkbenchWebSocket;
      socket.dispatch(frame);
    },
    {
      type: 'watch.session.event',
      workbenchConnectionId: 'mock-workbench-connection',
      watchId,
      nodeGeneration: 'mock-node-generation',
      nodeId: 'node-1',
      workspaceId: session.workspaceId,
      sessionId: session.id,
      event: {
        sequence: 2,
        category: 'conversation',
        payload: { turn: { ...segments[0], segmentIndex: 0 }, segments }
      }
    }
  );
  await expect(page.getByText('实时回复', { exact: true })).toHaveCount(0);
  releaseSnapshot();
  await expect(page.getByText('实时回复', { exact: true })).toBeVisible();
  await expect(page.getByText('旧快照回复', { exact: true })).toHaveCount(0);
});
test('Session lists initially show thirty entries and load more in descending activity order', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const now = Date.now();
  const activityOffsets = [10_000, 5 * 60_000, 2 * 60 * 60_000, 3 * 24 * 60 * 60_000];
  const sessions = Array.from({ length: 32 }, (_, index) => ({
    id: `session-${index + 1}`,
    workspaceId: 'workspace-1',
    runner: 'codex' as const,
    externalSessionId: `thread-${index + 1}`,
    runnerTitle: `会话 ${index + 1}`,
    lastActivityAt: now - (activityOffsets[index] ?? (index + 1) * 4 * 24 * 60 * 60_000),
    activity: 'IDLE' as const,
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  }));
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'GIT_WORKSPACE' },
        { id: 'workspace-2', path: '/project-2', kind: 'DIRECTORY' }
      ]
    })
  );
  const sessionPageRequests: { readonly url: string; readonly watchSnapshot: boolean }[] = [];
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get('cursor');
    const workspaceId = url.searchParams.get('workspaceId');
    sessionPageRequests.push({
      url: route.request().url(),
      watchSnapshot: route.request().headers()['x-mar-e2e-workspace-watch-snapshot'] === '1'
    });
    if (workspaceId === 'workspace-2') return json(route, { sessions: [], nextCursor: null });
    return json(route, {
      sessions: cursor === null ? sessions.slice(0, 30) : sessions.slice(30),
      nextCursor: cursor === null ? 'page-2' : null
    });
  });
  const initialAdminRead = page.waitForResponse('**/api/auth/me');
  await page.goto('/console');
  await initialAdminRead;
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.locator('.workspace-tree')).toBeVisible();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();

  const rows = page.locator('.session-list .session-link');
  await expect(rows).toHaveCount(30);
  await expect
    .poll(() =>
      page
        .locator('.session-title-row strong')
        .evaluateAll((items) => items.map((item) => item.textContent?.trim()))
    )
    .toEqual(Array.from({ length: 30 }, (_, index) => `会话 ${index + 1}`));
  await expect(
    page
      .locator('.session-relative-time')
      .evaluateAll((items) => items.slice(0, 4).map((item) => item.textContent?.trim()))
  ).resolves.toEqual(['<1m', '>5m', '>2h', '>3d']);
  await expect(page.getByRole('button', { name: '加载更多会话' })).toHaveText('加载更多');
  await page.getByRole('button', { name: '加载更多会话' }).click();
  await expect(rows).toHaveCount(32);
  await expect(page.getByRole('button', { name: '加载更多会话' })).toHaveCount(0);
  expect(sessionPageRequests).toHaveLength(2);
  expect(sessionPageRequests[0]).toMatchObject({ watchSnapshot: true });
  expect(sessionPageRequests[0]?.url).toContain('workspaceId=workspace-1&limit=30');
  expect(sessionPageRequests[1]).toMatchObject({ watchSnapshot: false });
  expect(sessionPageRequests[1]?.url).toContain('cursor=page-2');

  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project-2', exact: true })
    .click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await expect(rows).toHaveCount(32);
  expect(
    sessionPageRequests.some(
      (request) => request.watchSnapshot && request.url.includes('workspace-2')
    )
  ).toBe(true);
  expect(
    sessionPageRequests.filter((request) => request.url.includes('cursor=page-2'))
  ).toHaveLength(1);

  await page.getByRole('button', { name: '关闭 project', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await expect(rows).toHaveCount(30);
  expect(
    sessionPageRequests.filter((request) => request.url.includes('cursor=page-2'))
  ).toHaveLength(1);
  expect(sessionPageRequests.at(-1)).toEqual(
    expect.objectContaining({ watchSnapshot: true, url: expect.stringContaining('workspace-1') })
  );
});
for (const recovery of ['切换会话', '断线重连', '可见性恢复'] as const) {
  test(`Consecutive Runs continue streaming after message insertion and ${recovery}`, async ({
    page
  }, testInfo) => {
    const writes: { url: string; csrf: string | undefined; body: string }[] = [];
    const capabilities = [
      'history.read',
      'events.live',
      'turn.start',
      'turn.steer',
      'turn.interrupt'
    ];
    await mockConsoleApi(page, 'MANAGED', capabilities, writes, 'GIT_WORKSPACE', true, 'RUNNING');
    const active = {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'codex',
      runnerTitle: '流式回归会话',
      externalSessionId: 'realtime-thread-1',
      activity: 'RUNNING',
      control: { level: 'MANAGED', capabilities }
    };
    const other = {
      ...active,
      id: 'session-2',
      runnerTitle: '另一会话',
      externalSessionId: 'realtime-thread-2',
      activity: 'IDLE'
    };
    const run = {
      id: 'run-1',
      sessionId: active.id,
      workspaceId: active.workspaceId,
      status: 'RUNNING',
      recoveryState: 'ACTIVE',
      version: 1,
      clientMessageId: 'initial-message'
    };
    let inserted = false;
    let messageId = 'inserted-message';
    let reply = '';
    let initialCount = 0;
    const segments = () => [
      {
        id: 'older-turn:segment:3',
        turnId: 'older-turn',
        index: 3,
        runId: run.id,
        status: 'SUCCEEDED',
        items: [
          {
            id: 'older-reply',
            kind: 'assistant_message',
            status: 'COMPLETED',
            payload: { text: '先前 Agent 回复' }
          }
        ]
      },
      ...(inserted
        ? [
            {
              id: 'current-turn:segment:0',
              turnId: 'current-turn',
              index: 0,
              runId: run.id,
              status: 'RUNNING',
              items: [
                {
                  id: 'inserted-user',
                  kind: 'user_message',
                  status: 'COMPLETED',
                  payload: { text: '插入的新约束', clientMessageId: messageId }
                },
                ...(reply
                  ? [
                      {
                        id: 'current-reply',
                        kind: 'assistant_message',
                        status: 'IN_PROGRESS',
                        payload: { text: reply }
                      }
                    ]
                  : [])
              ]
            }
          ]
        : [])
    ];
    await page.route('**/api/agent-sessions?nodeId=node-1*', (route) =>
      json(route, { sessions: [active, other], nextCursor: null })
    );
    for (const session of [active, other]) {
      await page.route(`**/api/agent-sessions/${session.id}?nodeId=node-1`, (route) =>
        json(route, { session })
      );
      await page.route(`**/api/agent-sessions/${session.id}/watch*`, async (route) => {
        const request = route.request().postDataJSON() as { mode: string; watchId: string };
        if (request.mode === 'renew') {
          await json(route, {
            accepted: true,
            watchId: request.watchId,
            nodeGeneration: 'mock-node-generation',
            expiresAt: Date.now() + 30_000
          });
          return;
        }
        if (session.id === active.id) initialCount += 1;
        const sequence = await page.evaluate(
          () =>
            (window as unknown as { __consoleMockWorkbenchWebSocket: { sequence: number } })
              .__consoleMockWorkbenchWebSocket.sequence
        );
        const snapshot = watchedConversation(session.id === active.id ? segments() : []);
        const conversation = snapshot.conversation as Record<string, unknown>;
        await fulfillMockSessionWatch(page, route, session, {
          ...snapshot,
          sequence,
          session,
          runs: session.id === active.id ? [run] : [],
          conversation: { ...conversation, source: 'runtime', snapshotSequence: sequence }
        });
      });
    }
    await page.route('**/api/agent-sessions/session-1/messages', async (route) => {
      const body = route.request().postDataJSON() as {
        clientMessageId: string;
        deliveryIntent: string;
      };
      expect(body.deliveryIntent).toBe('REPLACE_CURRENT');
      messageId = body.clientMessageId;
      inserted = true;
      await json(route, { session: active, run, delivery: 'RESTARTING' });
    });
    await page.goto('/console');
    const documentTimeOrigin = await page.evaluate(() => performance.timeOrigin);
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page.getByRole('button', { name: '工作', exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: 'project', exact: true })
      .click();
    await page.locator('.session-link').filter({ hasText: active.runnerTitle }).click();
    await expect(page.getByText('先前 Agent 回复', { exact: true })).toBeVisible();
    const input = page.getByRole('textbox', { name: '输入消息' });
    await input.fill('插入的新约束');
    const sent = page.waitForResponse((response) => response.url().endsWith('/session-1/messages'));
    await input.press('Control+Enter');
    await sent;
    const projected = (watchedConversation(segments()).conversation as { segments: unknown[] })
      .segments;
    await emitMockSessionEvent(page, 'conversation', {
      sessionId: active.id,
      turn: {
        id: 'current-turn',
        sessionId: active.id,
        runId: run.id,
        status: 'RUNNING',
        items: []
      },
      segments: projected
    });
    await expect(
      page.locator('.conversation-message').filter({ hasText: '插入的新约束' })
    ).toBeVisible();
    const emitText = async (text: string) => {
      reply += text;
      await emitMockSessionEvent(page, 'conversation', {
        sessionId: active.id,
        delta: {
          runId: run.id,
          turnId: 'current-turn',
          segmentId: 'current-turn:segment:0',
          segmentIndex: 0,
          itemId: 'current-reply',
          text,
          createdAt: Date.now()
        }
      });
      await expect(
        page.locator('.conversation-item.assistant_message').filter({ hasText: reply })
      ).toBeVisible();
    };
    await emitText('新回复第一段');
    const streaming = await page.evaluate(
      async ({ runId }) => {
        const socket = (
          window as unknown as {
            __consoleMockWorkbenchWebSocket: {
              emitSessionEvent(category: string, payload: unknown): boolean;
            };
          }
        ).__consoleMockWorkbenchWebSocket;
        const message = [...document.querySelectorAll('.assistant_message .agent-markdown')].at(
          -1
        )!;
        const latencies: number[] = [];
        let batchStarted = performance.now();
        const observer = new MutationObserver(() =>
          latencies.push(performance.now() - batchStarted)
        );
        observer.observe(message, { childList: true, subtree: true, characterData: true });
        const chunk = ' Smooth frame-batched streaming.';
        for (let batch = 0; batch < 8; batch++) {
          batchStarted = performance.now();
          for (let index = 0; index < 5; index++) {
            if (
              !socket.emitSessionEvent('conversation', {
                sessionId: 'session-1',
                delta: {
                  runId,
                  turnId: 'current-turn',
                  segmentId: 'current-turn:segment:0',
                  segmentIndex: 0,
                  itemId: 'current-reply',
                  text: chunk,
                  createdAt: Date.now()
                }
              })
            )
              throw new Error('Mock Session Watch is not active');
          }
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
        }
        observer.disconnect();
        return { appended: chunk.repeat(40), latencies };
      },
      { runId: run.id }
    );
    reply += streaming.appended;
    await expect(page.locator('.assistant_message .agent-markdown').last()).toContainText(reply);
    expect(streaming.latencies.length).toBeGreaterThan(0);
    expect(streaming.latencies.length).toBeLessThanOrEqual(8);
    await testInfo.attach('streaming-frame-batching', {
      body: JSON.stringify({ deltas: 40, ...streaming, appended: undefined }),
      contentType: 'application/json'
    });
    const order = async () => {
      const texts = await page.locator('.conversation-item').allTextContents();
      const before = texts.findIndex((value) => value.includes('先前 Agent 回复'));
      const user = texts.findIndex((value) => value.includes('插入的新约束'));
      const agent = texts.findIndex((value) => value.includes(reply));
      expect(before).toBeGreaterThanOrEqual(0);
      expect(user).toBeGreaterThan(before);
      expect(agent).toBeGreaterThan(user);
      expect(texts.filter((value) => value.includes(reply))).toHaveLength(1);
    };
    await order();
    expect(initialCount).toBe(1);
    for (let round = 0; round < 3; round += 1) {
      const previousInitialCount = initialCount;
      if (recovery === '切换会话') {
        await page.locator('.session-link').filter({ hasText: other.runnerTitle }).click();
        await expect(
          page.getByRole('heading', { name: other.runnerTitle, exact: true })
        ).toBeVisible();
        await page.locator('.session-link').filter({ hasText: active.runnerTitle }).click();
      } else if (recovery === '断线重连') {
        await page.evaluate(() =>
          (
            window as unknown as {
              __consoleMockWorkbenchWebSocket: { closeActive(): void };
            }
          ).__consoleMockWorkbenchWebSocket.closeActive()
        );
      } else {
        // Exercise the browser visibility handler with controlled lifecycle events.
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => 'hidden'
          });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => 'visible'
          });
          document.dispatchEvent(new Event('visibilitychange'));
        });
      }
      await expect.poll(() => initialCount).toBeGreaterThan(previousInitialCount);
      await expect(
        page.locator('.conversation-item.assistant_message').filter({ hasText: reply })
      ).toBeVisible();
      await emitText(`，恢复后第${round + 1}段`);
      await order();
    }
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentTimeOrigin);
    await expect(page.locator('.composer-working')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('realtime-recovery.png'), fullPage: true });
  });
}
test.describe('Streaming UI replay', () => {
  const replay = test.extend({ video: { mode: 'on', size: { width: 1440, height: 900 } } });
  async function startReport(page: Page, releaseImages?: Promise<void>) {
    test.setTimeout(90000);
    const { scroll, gap, run, session, user, publish, finish } = await startLiveReply(
      page,
      '生成城市观测站巡检报告。'
    );
    await page.route('https://example.org/station*.svg', async (route) => {
      const url = route.request().url();
      if (url.endsWith('offline.svg')) return route.fulfill({ status: 404 });
      await releaseImages;
      const square = url.endsWith('2.svg');
      const portrait = url.endsWith('1.svg');
      await new Promise((resolve) => setTimeout(resolve, portrait ? 600 : 1300));
      await route.fulfill({
        contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${square || portrait ? 240 : 360}" height="${portrait ? 360 : 240}" viewBox="0 0 360 240" preserveAspectRatio="xMidYMid slice"><rect width="360" height="240" fill="#cde8ef"/><circle cx="250" cy="80" r="40" fill="white"/><path d="M0 160L120 100L240 180L300 120L360 160V240H0Z" fill="#598779"/></svg>`
      });
    });
    let text = '';
    const message = (status: string) => ({
      id: 'final',
      kind: 'assistant_message',
      status,
      payload: { text }
    });
    await publish([user, message('IN_PROGRESS')]);
    const reply = scroll.locator('[data-quote-message-id="final"]');
    const append = async (batch: string) => {
      text += batch;
      await emitMockSessionEvent(page, 'conversation', {
        sessionId: session.id,
        delta: {
          runId: run.id,
          turnId: 'answer',
          segmentId: 'answer:segment:0',
          segmentIndex: 0,
          itemId: 'final',
          text: batch,
          createdAt: Date.now()
        }
      });
    };
    const complete = async (counter: Locator) => {
      await append('巡检结束。');
      await publish([user, message('COMPLETED')]);
      await finish();
      await expect(page.locator('.composer-working')).toHaveCount(0);
      await expect(counter).toBeVisible();
      await expect(reply.getByText('巡检结束。')).toBeInViewport();
      await expect.poll(gap).toBeLessThanOrEqual(1);
    };
    return { scroll, gap, append, reply, complete };
  }
  replay(
    'Mixed streaming report keeps previews, interaction and reading position stable',
    async ({ page }) => {
      const { reply, append, complete } = await startReport(page);
      for (const batch of stationReport) {
        const started = Date.now();
        await append(batch);
        if (batch.endsWith('交互面板\n\n~~~')) {
          await expect(reply.getByText('04 · 交互面板')).toBeVisible();
          await expect(reply.locator('pre:visible')).toHaveCount(1);
        }
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, started + 200 - Date.now()))
        );
      }
      await expect(reply.locator('tbody tr')).toHaveCount(3);
      await expect(reply.locator('.markdown-math')).toBeVisible();
      await expect(reply.locator('.markdown-mermaid svg').first()).toBeVisible();
      await expect(reply.locator('img[data-image-state="ready"]')).toHaveCount(2);
      for (const image of await reply.locator('img').all()) {
        await expect(image.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(image).toHaveCSS('border-top-width', '0px');
      }
      await reply.getByRole('button', { name: '复核下一站' }).click();
      const counter = reply.getByText('已复核 1 个站点');
      await expect(counter).toBeVisible();
      await append('\n备用相机：![离线](https://example.org/stationoffline.svg)\n\n');
      await expect(reply.locator('img[data-image-state="failed"]')).toHaveCount(1);
      await complete(counter);
    }
  );
  replay(
    'Long inspection preserves an unfinished panel and manual scroll through burst updates',
    async ({ page }) => {
      const images = Promise.withResolvers<void>();
      const { scroll, gap, reply, append, complete } = await startReport(page, images.promise);
      // Three placeholders can wrap into two lines, then fit on one once
      // thumbnails shrink to their natural aspect ratios. Only that reflow may
      // change the caption's document offset; following must keep it on screen.
      const caption = reply.getByText('依次为河岸、林荫、城区。');
      const position = () =>
        caption.evaluate((el) => {
          const top = el.getBoundingClientRect().top;
          const images = el.previousElementSibling!;
          return {
            top,
            offset:
              top +
              el.closest('.conversation-scroll')!.scrollTop -
              images.getBoundingClientRect().height
          };
        });
      let baseline: Awaited<ReturnType<typeof position>>;
      try {
        for (const batch of inspectionReport) {
          await append(batch);
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        await expect(reply.locator('tbody tr')).toHaveCount(12);
        await expect(reply.locator('input[type=checkbox]')).toHaveCount(3);
        await expect(reply.locator('.markdown-math')).toBeVisible();
        await expect(reply.locator('.markdown-mermaid')).toContainText('生成报告');
        await expect(caption).toBeVisible();
        await expect(reply.locator('img:not([data-image-state])')).toHaveCount(3);
        await expect.poll(gap).toBeLessThanOrEqual(1);
        baseline = await position();
      } finally {
        images.resolve();
      }
      await expect(reply.locator('img[data-image-state="ready"]')).toHaveCount(3);
      await expect.poll(gap).toBeLessThanOrEqual(1);
      const loaded = await position();
      expect(loaded.offset).toBeCloseTo(baseline.offset, 0);
      expect(loaded.top).toBeCloseTo(baseline.top, 0);
      await append(panelStart);
      const button = reply.getByRole('button', { name: '复核下一站' });
      await button.click();
      await button.click();
      const counter = reply.getByText('已复核 2 个站点');
      await expect(counter).toBeVisible();
      for (const batch of panelEnd) {
        await append(batch);
        await expect(counter).toBeVisible();
      }
      await expect(reply.locator('progress')).toHaveAttribute('value', '2');
      await append('### 08 · 逐站记录\n\n');
      for (let i = 1; i <= 20; i++) {
        await append(`**记录 ${i}** · 每 15 分钟更新一次。\n\n`);
        await new Promise((resolve) => setTimeout(resolve, 65));
      }
      await expect(reply.getByText('记录 20', { exact: true })).toBeAttached();
      await expect.poll(gap).toBeLessThanOrEqual(1);
      await scroll.hover();
      await page.mouse.wheel(0, -500);
      await expect.poll(gap).toBeGreaterThan(300);
      const top = () => scroll.evaluate((el) => el.scrollTop);
      const anchor = await top();
      for (let i = 1; i <= 10; i++) await append(`**观察 ${i}** · 复核站点记录。\n\n`);
      await expect(reply.getByText('观察 10', { exact: true })).toBeAttached();
      expect(await top()).toBeCloseTo(anchor, 0);
      await page.mouse.wheel(0, 6000);
      await expect.poll(gap).toBeLessThanOrEqual(1);
      await append('### 09 · 总结\n\n');
      await complete(counter);
    }
  );
});
