import { conversation, snapshot } from './support/web-chat-fixture.js';
import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test, type Page } from '@playwright/test';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import { verifyConversationThemes } from './support/conversation-visual.js';
import {
  emitMockConversationEvent,
  fulfillMockConversationWatch,
  fulfillMockSessionWatch,
  json,
  mockConsoleApi
} from './support/web-console-api.js';

async function checkHostedReplyImages(page: Page, paged: boolean) {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const turn = snapshot.turns[0]!;
  const reply = {
    ...turn.items[1]!,
    payload: {
      text: [
        '![Output chart](/workspace/files/plots/chart.svg)',
        '![Relative chart](plots/chart.svg)',
        '![Template chart](/workspace/chart.svg)',
        '![Private chart](/tmp/private.svg)'
      ].join('\n\n'),
      format: 'markdown',
      model: 'model-1'
    }
  };
  const chart = {
    ...snapshot.files[0]!,
    id: 'file-chart',
    relativePath: 'plots/chart.svg',
    displayName: 'chart.svg',
    mimeType: 'image/svg+xml'
  };
  const contentPath = '/api/nodes/node-1/conversations/conversation-1/files/content';
  let imageWidth = 16;
  const lookups: string[] = [];
  const requests: string[] = [];
  await page.route('**/conversations/conversation-1/files?*', (route) => {
    if (new URL(route.request().url()).searchParams.get('view') === 'lookup')
      lookups.push(route.request().url());
    return json(route, { files: [], directories: [] });
  });
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, makeConversationDirectoryPage([conversation]))
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  await page.route('**/api/nodes/node-1/conversations/conversation-1/watch', (route) =>
    fulfillMockConversationWatch(page, route, conversation.id, {
      ...snapshot,
      historyNextCursor: null,
      turns: [{ ...turn, items: [reply] }],
      ...(paged ? { fileListing: 'paged' } : {}),
      files: []
    })
  );
  await page.route(`**${contentPath}*`, (route) => {
    const query = new URL(route.request().url()).searchParams;
    const path = query.get('path')!;
    requests.push(path);
    if (path === '/workspace/chart.svg') return route.fulfill({ status: 404 });
    return route.fulfill({
      contentType: 'image/svg+xml',
      headers: { 'x-mar-image-resized': '0' },
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${imageWidth}" height="8"/>`
    });
  });
  const rawRequests: string[] = [];
  await page.route(/\/(?:workspace\/(?:output\/)?chart|tmp\/private)\.svg$/u, (route) => {
    rawRequests.push(route.request().url());
    return route.abort();
  });

  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const markdown = page
    .locator('.agent-markdown')
    .filter({ has: page.locator('img[alt="Output chart"]') });
  const thumbnail = markdown.getByRole('img', { name: 'Output chart' });
  for (const [alt, path] of [
    ['Output chart', '/workspace/files/plots/chart.svg'],
    ['Relative chart', 'plots/chart.svg'],
    ['Private chart', '/tmp/private.svg']
  ] as const) {
    const img = markdown.locator(`img[alt="${alt}"]`);
    await expect(img).toHaveAttribute('src', /&ts=\d+$/u);
    expect((await img.getAttribute('src'))?.split('&ts=')[0]).toBe(
      `${contentPath}?path=${encodeURIComponent(path)}&maxWidth=320&maxHeight=240`
    );
    await expect(img).toHaveAttribute('data-image-state', 'ready');
  }
  await expect(markdown.locator('img[alt="Template chart"]')).toHaveAttribute(
    'data-image-state',
    'failed'
  );
  await expect
    .poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(16);
  const previewResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === contentPath &&
      new URL(response.url()).searchParams.get('maxWidth') === '2560' &&
      response.ok()
  );
  await thumbnail.click();
  const preview = page.getByRole('dialog', { name: 'Output chart', exact: true });
  await expect(preview).toBeVisible();
  await previewResponse;
  await expect
    .poll(() => preview.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(16);
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();

  imageWidth = 32;
  await emitMockConversationEvent(page, {
    conversationId: conversation.id,
    kind: 'files',
    files: paged ? [] : [{ ...chart, updatedAt: chart.updatedAt + 1 }],
    error: null
  });
  await expect(thumbnail).toHaveJSProperty('naturalWidth', 16);
  expect(lookups).toEqual([]);
  expect(requests.filter((path) => path === '/workspace/files/plots/chart.svg')).toHaveLength(2);
  await thumbnail.click();
  await expect(preview.locator('img')).toHaveJSProperty('naturalWidth', 32);
  expect(rawRequests).toEqual([]);
}
for (const destination of ['conversations', 'settings'] as const) {
  test(`Late draft creation respects ${destination} navigation and resumes one ordinary Watch`, async ({
    page
  }) => {
    await page.addInitScript(() => {
      let copied = '';
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          readText: async () => copied,
          writeText: async (text: string) => {
            copied = text;
          }
        }
      });
    });
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.route(
      '**/api/nodes/node-1/conversation-templates/template-1/model-options',
      (route) => json(route, { models: snapshot.models, defaultModelId: 'model-1' })
    );
    const created = {
      id: 'session-created-late',
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'native-created-late',
      activity: 'IDLE',
      control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    let published = false;
    const ordinaryWatches: Record<string, unknown>[] = [];
    const conversationWatches: string[] = [];
    await page.route('**/api/agent-sessions/start', async (route) => {
      started = true;
      await gate;
      published = true;
      await json(route, {
        session: created,
        run: { id: 'run-created-late', sessionId: created.id, status: 'SUCCEEDED' }
      });
    });
    await page.route('**/api/agent-sessions?nodeId=node-1*', (route) =>
      json(route, { sessions: published ? [created] : [], nextCursor: null })
    );
    await page.route('**/api/agent-sessions/session-created-late?nodeId=node-1', (route) =>
      json(route, { session: created })
    );
    await page.route('**/api/agent-sessions/session-created-late/watch', async (route) => {
      if (route.request().method() === 'POST') {
        ordinaryWatches.push(route.request().postDataJSON() as Record<string, unknown>);
        await fulfillMockSessionWatch(page, route, created, {
          kind: 'session-watch-snapshot',
          sequence: 1,
          session: created,
          runs: [],
          queue: { version: 0, paused: false, items: [] },
          context: null,
          conversation: { unit: 'SEGMENT', segments: [], nextCursor: null }
        });
      } else await json(route, {});
    });
    await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
      json(route, makeConversationDirectoryPage([conversation]))
    );
    await page.route('**/api/conversation-templates', (route) =>
      json(route, { templates: [snapshot.template] })
    );
    await page.route('**/api/nodes/node-1/conversations/conversation-1/watch', async (route) => {
      conversationWatches.push(route.request().method());
      if (route.request().method() === 'POST')
        await fulfillMockConversationWatch(page, route, conversation.id, snapshot);
      else await json(route, {});
    });

    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page.getByRole('button', { name: '工作', exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    await page
      .getByRole('textbox', { name: '输入消息', exact: true })
      .fill('Late draft Watch admission');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => started).toBe(true);
    if (destination === 'conversations') {
      await page.locator('.work-directory-switch').getByRole('radio', { name: '对话' }).check();
      await page.locator('.history-open').first().click();
    } else await page.getByRole('button', { name: '设置', exact: true }).click();
    if (destination === 'conversations') {
      await expect(page.locator('.conversation-timeline-scroll')).toBeVisible();
      await expect
        .poll(() => conversationWatches.filter((method) => method === 'POST').length)
        .toBe(1);
    }
    const hostedBefore = [...conversationWatches];
    release();
    // Persistence is a completion barrier for the real page's response handling, not a timer.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.selection.v1') ?? '{}')
              .sessionId
        )
      )
      .toBe(created.id);
    expect(ordinaryWatches).toHaveLength(0);
    expect(conversationWatches).toEqual(hostedBefore);
    if (destination === 'conversations')
      await page.locator('.workspace-tab[data-tab-id="node-1:workspace-1"] [role=tab]').click();
    else await page.getByRole('button', { name: '工作', exact: true }).click();
    await page.locator('.workspace-grid > .conversation-panel .conversation-title-button').click();
    await page
      .locator('.conversation-title-menu:visible')
      .getByRole('menuitem', { name: '复制会话 ID', exact: true })
      .click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(created.id);
    await expect
      .poll(() => ordinaryWatches.filter((watch) => watch['mode'] === 'initial').length)
      .toBe(1);
    await expect(page.getByRole('textbox', { name: '输入消息', exact: true })).toHaveValue('');
    expect(ordinaryWatches.filter((watch) => watch['mode'] === 'initial')).toHaveLength(1);
  });
}
for (const lateOutcome of ['snapshot', 'failure'] as const) {
  test(`Hosted history replaces a pending initial Watch and ignores late A ${lateOutcome}`, async ({
    page
  }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.route('**/api/notifications', (route) =>
      json(route, { notifications: [], recentRuns: [] })
    );
    const second = {
      ...conversation,
      id: 'conversation-2',
      sessionId: 'session-2',
      title: 'History B'
    };
    const secondSnapshot = { ...snapshot, conversation: second, turns: [], files: [] };
    await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
      json(
        route,
        makeConversationDirectoryPage(
          route.request().url().includes('scope=latest') ? [conversation] : [conversation, second]
        )
      )
    );
    await page.route('**/api/conversation-templates', (route) =>
      json(route, { templates: [snapshot.template] })
    );
    await page.route(
      '**/api/nodes/node-1/conversation-templates/template-1/model-options',
      (route) => json(route, { models: snapshot.models, defaultModelId: 'model-1' })
    );
    let releaseA!: () => void;
    const pendingA = new Promise<void>((resolve) => (releaseA = resolve));
    let releaseB!: () => void;
    const pendingB = new Promise<void>((resolve) => (releaseB = resolve));
    let completedA!: () => void;
    const aCompleted = new Promise<void>((resolve) => (completedA = resolve));
    let watchA: Record<string, unknown> | undefined;
    const starts = { a: 0, b: 0 };
    await page.route('**/api/nodes/node-1/conversations/conversation-1/watch', async (route) => {
      if (route.request().method() === 'DELETE') return json(route, { unwatched: true });
      starts.a += 1;
      const request = route.request().postDataJSON() as { watchId: string };
      watchA = {
        nodeGeneration: 'mock-node-generation',
        nodeId: 'node-1',
        watchId: request.watchId,
        conversationId: conversation.id
      };
      if (lateOutcome === 'snapshot') {
        await json(route, {
          accepted: true,
          watchId: request.watchId,
          nodeGeneration: 'mock-node-generation',
          expiresAt: 1_900_000_030_000
        });
      } else {
        await pendingA;
        await json(
          route,
          { error: { code: 'STALE_A_FAILED', message: 'Old opening failed' } },
          500
        );
      }
      completedA();
    });
    await page.route('**/api/nodes/node-1/conversations/conversation-2/watch', async (route) => {
      if (route.request().method() === 'DELETE') return json(route, { unwatched: true });
      starts.b += 1;
      await pendingB;
      await fulfillMockConversationWatch(page, route, second.id, secondSnapshot);
    });
    try {
      await page.goto('/console?view=conversations');
      await page.getByRole('button', { name: '进入控制台' }).click();
      const history = page.getByRole('region', { name: '对话历史列表' });
      const rowA = history.getByRole('button', { name: conversation.title, exact: true });
      const rowB = history.getByRole('button', { name: second.title, exact: true });
      const loadingHistory = page.getByRole('status', { name: '正在加载会话记录…' });
      await expect.poll(() => starts.a).toBe(1);
      await expect(loadingHistory).toBeVisible();
      await rowA.click();
      expect(starts.a).toBe(1);
      await rowB.click();
      await expect.poll(() => starts.b).toBe(1);
      await expect(rowB).toHaveAttribute('aria-current', 'page');
      await expect(rowA).not.toHaveAttribute('aria-current', 'page');
      if (lateOutcome === 'snapshot') {
        await aCompleted;
        await page.evaluate(
          ({ watch, payload }) => {
            const socket = (
              window as unknown as {
                __consoleMockWorkbenchWebSocket: {
                  acceptConversationWatch(watch: Record<string, unknown>, payload: unknown): void;
                };
              }
            ).__consoleMockWorkbenchWebSocket;
            socket.acceptConversationWatch(watch, payload);
          },
          { watch: watchA!, payload: snapshot }
        );
      } else {
        releaseA();
        await aCompleted;
      }
      await expect(rowB).toHaveAttribute('aria-current', 'page');
      await expect(loadingHistory).toBeVisible();
      await rowB.click();
      expect(starts.b).toBe(1);
      releaseB();
      await expect(loadingHistory).toHaveCount(0);
      await expect(
        page.locator('.conversation-workspace .conversation-timeline-scroll')
      ).toBeVisible();
      await expect(rowB).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('.mar-message--error')).toHaveCount(0);
      expect(starts).toEqual({ a: 1, b: 1 });
    } finally {
      releaseA();
      releaseB();
    }
  });
}
test('Conversation menus require a text selection on desktop and touch devices', async ({
  browser,
  browserName,
  page
}) => {
  test.skip(browserName !== 'chromium', 'Mobile pointer emulation requires Chromium');

  async function verifyConversationMenus(target: Page, mobileLayout: boolean): Promise<void> {
    await mockConsoleApi(target, 'MANAGED', ['history.read', 'turn.start'], []);
    await target.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
      json(route, makeConversationDirectoryPage([conversation]))
    );
    await target.route('**/api/conversation-templates', (route) =>
      json(route, { templates: [snapshot.template] })
    );
    await target.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/watch$/, (route) =>
      fulfillMockConversationWatch(target, route, conversation.id, snapshot)
    );
    await target.goto('/console');
    await target.getByRole('button', { name: '进入控制台' }).click();
    if (mobileLayout) await selectMobileMode(target, '工作');
    else await target.getByRole('button', { name: '工作', exact: true }).click();
    await target
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    if (mobileLayout) await expect(target.locator('.workspace-tree')).toBeVisible();
    await target.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    if (mobileLayout) await target.getByRole('button', { name: '打开会话列表' }).click();
    await target.locator('.session-list .session-link').first().click();

    const verifyMessage = async (surface: string) => {
      const message = target
        .locator(surface + ' .conversation-item.assistant_message .agent-markdown')
        .first();
      await expect(message).toBeVisible();
      const prevented = await message.evaluate((element) => {
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        const dispatch = (pointerType: string) => {
          const event = new PointerEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            button: 2,
            pointerType
          });
          element.dispatchEvent(event);
          return event.defaultPrevented;
        };
        const unselected = [dispatch('mouse'), dispatch('touch')];
        selection.selectAllChildren(element);
        return { unselected, selected: [dispatch('mouse'), dispatch('touch')] };
      });
      expect(prevented).toEqual({ unselected: [false, false], selected: [true, true] });
      await target.keyboard.press('Escape');
    };
    await verifyMessage('.conversation-panel');
    if (mobileLayout) await selectMobileMode(target, '工作');
    await target.locator('.work-directory-switch').getByRole('radio', { name: '对话' }).check();
    await target.locator('.history-open').first().click();
    await verifyMessage('.conversation-workspace');
    if (!mobileLayout) {
      await target.setViewportSize({ width: 390, height: 844 });
      await verifyMessage('.conversation-workspace');
    }
  }

  await verifyConversationMenus(page, false);
  const mobile = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  try {
    const mobilePage = await mobile.newPage();
    await verifyConversationMenus(mobilePage, true);
  } finally {
    await mobile.close();
  }
});
test('Hosted assistant replies keep Workspace session references as Markdown code', async ({
  page
}) => {
  const reference = {
    title: 'Workspace planning notes',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    sessionId: 'session-1'
  };
  const turn = snapshot.turns[0]!;
  const reply = turn.items.find((item) => item.kind === 'assistant_message')!;
  const conversationSnapshot = {
    ...snapshot,
    historyNextCursor: null,
    turns: [
      {
        ...turn,
        items: [
          {
            ...reply,
            payload: {
              ...reply.payload,
              text: `\`\`\`mar-session\n${JSON.stringify(reference)}\n\`\`\``
            }
          }
        ]
      }
    ]
  };
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, makeConversationDirectoryPage([conversation]))
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/watch$/, (route) =>
    fulfillMockConversationWatch(page, route, conversation.id, conversationSnapshot)
  );

  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();

  const hosted = page.locator('.conversation-timeline-scroll');
  await expect(hosted.locator('pre code')).toContainText(JSON.stringify(reference));
  await expect(hosted.getByRole('button', { name: reference.title, exact: true })).toHaveCount(0);
});
test('Recent Runs opens Chat from Work before the directory has been visited', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const now = Date.now();
  const target = {
    nodeId: conversation.nodeId,
    conversationId: conversation.id,
    targetType: 'CONVERSATION'
  };
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [],
      recentRuns: [
        {
          ...target,
          runner: 'mar-agent',
          sessionTitle: conversation.title,
          userMessage: 'Check the draft',
          runId: 'r',
          status: 'RUNNING',
          createdAt: now,
          startedAt: now,
          updatedAt: now,
          completedAt: null,
          sortAt: now,
          version: 1
        }
      ]
    })
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  const directory = makeConversationDirectoryPage([conversation]);
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) => json(route, directory));
  await page.route('**/api/conversations/node-1/conversation-1', (route) =>
    json(route, { conversation: directory.items[0], project: null })
  );
  await page.route('**/api/nodes/node-1/conversations/conversation-1/watch', (route) =>
    fulfillMockConversationWatch(page, route, conversation.id, snapshot)
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const center = page.getByRole('button', { name: '会话与通知', exact: true });
  await expect(center.locator('.activity-entry-running')).toBeVisible();
  await center.click();
  await expect(page.locator('.activity-running-count')).toContainText('1');
  const recent = page.locator('.recent-sessions-list');
  await expect(recent.locator('.recent-run-source')).toHaveText('对话');
  await expect(recent.locator('.recent-run-workspace')).toHaveCount(0);
  await recent.getByText(conversation.title, { exact: true }).click();
  await expect(page).toHaveURL(/view=conversations/);
  await expect(page.locator('.conversation-timeline-scroll')).toBeVisible();
});
test('Returning to a selected conversation reconciles only its unread notifications', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, makeConversationDirectoryPage([conversation]))
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/watch$/, (route) =>
    fulfillMockConversationWatch(page, route, conversation.id, snapshot)
  );
  const now = Date.now();
  let notifications: {
    id: string;
    kind: string;
    title: string;
    message: string;
    createdAt: number;
    updatedAt: number;
    expiresAt: number;
    read: boolean;
    target: {
      targetType: string;
      nodeId: string;
      conversationId: string;
      conversationName: string;
    };
  }[] = [];
  const reads: unknown[] = [];
  await page.route('**/api/notifications', (route) => json(route, { notifications }));
  await page.route('**/api/notifications/conversation/read', (route) => {
    const target = route.request().postDataJSON();
    reads.push(target);
    notifications = notifications.map((entry) => ({
      ...entry,
      read:
        entry.read ||
        (entry.target.nodeId === target.nodeId &&
          entry.target.conversationId === target.conversationId)
    }));
    return json(route, {});
  });
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.locator('.conversation-timeline-scroll')).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  expect(reads).toEqual([]);
  notifications = [conversation.id, 'conversation-other'].map((conversationId) => ({
    id: conversationId,
    kind: 'run',
    title: 'Completed',
    message: 'Run completed',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + 60_000,
    read: false,
    target: {
      targetType: 'CONVERSATION',
      nodeId: 'node-1',
      conversationId,
      conversationName: 'Review'
    }
  }));
  const center = page.getByRole('button', { name: '会话与通知', exact: true });
  await center.click();
  await expect(center.locator('.activity-entry-count')).toHaveText('2');
  await center.click();
  const beforeReturn = reads.length;
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page.locator('[data-type=chat] [role=tab]').click();
  await expect(page.locator('.conversation-timeline-scroll')).toBeVisible();
  await expect(center.locator('.activity-entry-count')).toHaveText('1');
  expect(reads.slice(beforeReturn)).toEqual([
    { nodeId: 'node-1', conversationId: conversation.id }
  ]);
  expect(notifications.find((entry) => entry.id === 'conversation-other')?.read).toBe(false);
  await center.click();
  const rows = page.locator('.workbench-notification-list > li');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'Run completed' }).last()).not.toHaveClass(/unread/);
});
test('Hosted queue restores paused items and saves edits before immediate execution', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, makeConversationDirectoryPage([conversation]))
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  const queue = {
    version: 1,
    paused: true,
    items: [
      {
        queueItemId: 'first',
        content: 'First item',
        source: { kind: 'webhook', provider: 'gitlab', number: 128, sha: 'a831bd2' },
        createdAt: Date.UTC(2026, 8, 10, 12)
      },
      { queueItemId: 'second', content: 'Retry item', failed: true }
    ]
  };
  const commands: unknown[] = [];
  await page.route('**/api/nodes/node-1/conversations/conversation-1/watch', (route) =>
    fulfillMockConversationWatch(page, route, conversation.id, { ...snapshot, run: null, queue })
  );
  await page.route('**/api/nodes/node-1/conversations/conversation-1/queue', async (route) => {
    commands.push(route.request().postDataJSON());
    await json(route, { accepted: true });
  });
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.locator('.composer-queue-paused')).toBeVisible();
  const first = page.locator('[data-queue-item-id="first"]');
  await expect(first).not.toContainText('GitLab');
  await first.locator('.work-item-content').hover();
  const tip = page.getByRole('tooltip').filter({ hasText: 'GitLab' });
  await expect(tip).toContainText('!128');
  await expect(tip).toContainText('a831bd2');
  await expect(tip).toContainText('2026');
  await expect(tip).toContainText('First item');
  const row = page.locator('[data-queue-item-id="second"]');
  await expect(row).toContainText('启动失败');
  await row.getByRole('button', { name: '编辑' }).click();
  const editor = row.locator('textarea');
  await editor.fill('Changed');
  await editor.press('Control+Enter');
  await expect
    .poll(() => commands)
    .toEqual([
      { action: 'edit', queueItemId: 'second', content: 'Changed' },
      { action: 'execute', queueItemId: 'second' }
    ]);
  await emitMockConversationEvent(page, {
    kind: 'queue',
    conversationId: conversation.id,
    queue: { ...queue, version: 2, paused: false, items: queue.items.slice(0, 1) }
  });
  await expect(row).toHaveCount(0);
  await expect(page.locator('.composer-queue-paused')).toHaveCount(0);
});
test('Hosted process activity stops on disconnect and resumes after synchronization', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  const startedAt = Date.now();
  const activeSnapshot = {
    ...snapshot,
    historyNextCursor: null,
    run: { id: 'run-1', status: 'RUNNING', startedAt, completedAt: null },
    turns: [
      {
        ...snapshot.turns[0],
        status: 'RUNNING',
        completedAt: null,
        items: [
          {
            ...snapshot.turns[0].items[0],
            kind: 'reasoning',
            startedAt,
            completedAt: startedAt,
            processGroup: { id: 'active-hosted-process', isStart: true },
            payload: {
              representation: 'summary',
              sections: [{ index: 0, text: 'Checking changes' }]
            }
          }
        ]
      }
    ]
  };
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, makeConversationDirectoryPage([conversation]))
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/watch$/, (route) =>
    fulfillMockConversationWatch(page, route, conversation.id, activeSnapshot)
  );
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const indicator = page.locator('.process-activity-indicator');
  const composerStatus = page.locator('.composer-working');
  await expect(indicator).toBeVisible();
  await expect(indicator).toHaveCSS('color', 'rgb(77, 163, 255)');
  await expect(composerStatus).toHaveCSS('color', 'rgb(77, 163, 255)');
  await page.screenshot({
    path: testInfo.outputPath('dark-conversation-activity.png'),
    animations: 'disabled'
  });
  await page.locator('html').evaluate((root) => {
    root.style.setProperty('--mar-conversation-activity-fg', '#ff00ff');
  });
  await expect(indicator).toHaveCSS('color', 'rgb(255, 0, 255)');
  await page.clock.pauseAt(new Date());
  const disconnect = () =>
    page.evaluate(() => {
      const socket = (
        window as unknown as {
          __consoleMockWorkbenchWebSocket: {
            instances: Array<{ readyState: number; close(): void }>;
          };
        }
      ).__consoleMockWorkbenchWebSocket.instances.find((instance) => instance.readyState === 1);
      if (!socket) throw new Error('Expected an active Workbench connection');
      socket.close();
    });
  await disconnect();
  await expect(indicator).toHaveCount(0);
  await expect(composerStatus.getByRole('status')).toHaveText('正在重新连接');
  await expect(composerStatus).toHaveCSS('color', 'rgb(255, 0, 255)');
  await expect(composerStatus.locator('.composer-busy-indicator')).toHaveCSS(
    'color',
    'rgb(255, 0, 255)'
  );
  await expect(page.locator('.readonly-alert')).toHaveCount(0);
  await expect(page.locator('.composer-input')).not.toBeEditable();
  await expect(page.locator('.composer-input')).toHaveAttribute('placeholder', '');
  await page
    .locator('html')
    .evaluate((root) => root.style.removeProperty('--mar-conversation-activity-fg'));
  await page.screenshot({
    path: testInfo.outputPath('chat-reconnect.png'),
    animations: 'disabled'
  });
  await page
    .locator('html')
    .evaluate((root) => root.style.setProperty('--mar-conversation-activity-fg', '#ff00ff'));
  await expect(page.locator('.conversation-composer-actions .composer-keyboard-hint')).toHaveCount(
    0
  );
  let releaseWatch!: () => void;
  const watchGate = new Promise<void>((resolve) => (releaseWatch = resolve));
  await page.route('**/conversations/conversation-1/watch', async (route) => {
    if (route.request().method() === 'POST') await watchGate;
    await route.fallback();
  });
  const replacement = page.waitForRequest(
    (request) =>
      request.method() === 'POST' && request.url().endsWith('/conversations/conversation-1/watch')
  );
  try {
    await page.clock.resume();
    await replacement;
    await expect(composerStatus.getByRole('status')).toHaveText('正在重新连接');
    await expect(page.locator('.composer-input')).not.toBeEditable();
    await expect(
      page.locator('.conversation-files .file-open[aria-label="result.txt"]')
    ).toBeVisible();
    await expect(page.locator('.conversation-files .files-list')).toHaveAttribute('inert', '');
  } finally {
    releaseWatch();
  }
  await expect(page.locator('.conversation-files .files-list')).not.toHaveAttribute('inert');
  await expect(indicator).toBeVisible();
  await expect(indicator).toHaveCSS('color', 'rgb(255, 0, 255)');
  await page
    .locator('html')
    .evaluate((root) => root.style.removeProperty('--mar-conversation-activity-fg'));
  const historyEntry = page
    .locator('.conversation-history .history-open')
    .filter({ hasText: conversation.title });
  const file = page.locator('.conversation-files .file-open[aria-label="result.txt"]');
  await expect(historyEntry).toBeVisible();
  await expect(file).toBeVisible();
  const failWatch = (code: string) =>
    page.evaluate((code) => {
      const socket = (
        window as unknown as {
          __consoleMockWorkbenchWebSocket: {
            activeConversationWatch: Record<string, unknown>;
            dispatch(frame: unknown): void;
          };
        }
      ).__consoleMockWorkbenchWebSocket;
      socket.dispatch({
        ...socket.activeConversationWatch,
        type: 'watch.failed',
        watchType: 'conversation',
        workbenchConnectionId: 'mock-workbench-connection',
        templateId: 'template-1',
        code,
        message: code === 'NODE_OFFLINE' ? 'Node is offline.' : 'Watch failed.'
      });
    }, code);
  for (const code of ['NODE_OFFLINE', 'CONVERSATION_WATCH_FAILED'] as const) {
    await failWatch(code);
    if (code === 'NODE_OFFLINE') {
      await expect(historyEntry).toBeEnabled();
      await expect(file).toBeVisible();
      await expect(page.locator('.conversation-files .files-list')).toHaveAttribute('inert', '');
      await expect(composerStatus.getByRole('status')).toHaveText('节点离线');
      const expected = await composerStatus.evaluate((element, variable) => {
        const probe = document.createElement('span');
        probe.style.color = `var(${variable})`;
        element.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      }, '--mar-text-secondary');
      await expect(composerStatus.getByRole('status')).toHaveCSS('color', expected);
      await expect(composerStatus.locator('[data-mar-icon="connection-off"]')).toHaveCSS(
        'color',
        expected
      );
      await expect(composerStatus.locator('.composer-busy-indicator')).toHaveCount(0);
    } else await expect(composerStatus).toHaveCount(0);
    await expect(page.locator('.conversation-reload')).toBeVisible();
    await expect(page.locator('.composer-input')).not.toBeEditable();
    await expect(
      page.locator('.conversation-composer-actions .composer-keyboard-hint')
    ).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath(
        code === 'NODE_OFFLINE' ? 'chat-node-offline.png' : 'chat-retry.png'
      ),
      animations: 'disabled'
    });
    await page.locator('.conversation-reload').click();
    await expect(indicator).toBeVisible();
    await expect(page.locator('.conversation-reload')).toHaveCount(0);
  }
  await failWatch('CONVERSATION_WATCH_FAILED');
  await expect(page.locator('.conversation-reload')).toBeVisible();
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
  await disconnect();
  await expect(composerStatus.getByRole('status')).toHaveText('正在重新连接');
  await expect(page.locator('.conversation-reload')).toHaveCount(0);
  await page.clock.resume();
  await expect(indicator).toBeVisible();
  await expect(page.locator('.conversation-reload')).toHaveCount(0);
});
test('Conversation cards share visual hierarchy across themes and viewport sizes', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.addInitScript(() => {
    let clipboardText = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => clipboardText,
        writeText: async (text: string) => {
          clipboardText = text;
        }
      }
    });
  });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  const visualTurn = snapshot.turns[0];
  const visualMessage = visualTurn.items.find((item) => item.kind === 'assistant_message')!;
  const visualSnapshot = {
    ...snapshot,
    historyNextCursor: null,
    turns: [
      {
        ...visualTurn,
        items: [
          {
            ...visualMessage,
            id: 'hosted-visual-reasoning',
            kind: 'reasoning',
            processGroup: { id: 'hosted-visual-process', isStart: true },
            payload: {
              representation: 'summary',
              sections: [{ index: 0, text: '检查托管会话的阅读层级。' }]
            }
          },
          {
            ...visualMessage,
            payload: {
              ...visualMessage.payload,
              text: '## 审查结果 / Review results\n\n已完成 `theme tokens` 检查。\n\n- 正文与画布分层\n- 已完成的过程保持紧凑\n\n```ts\nconst result = "complete";\n```'
            }
          }
        ]
      }
    ]
  };
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, makeConversationDirectoryPage([conversation]))
  );
  await page.route('**/api/conversations/node-1/conversation-1', (route) =>
    json(route, {
      conversation: makeConversationDirectoryPage([conversation]).items[0],
      project: null
    })
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/watch$/, (route) =>
    fulfillMockConversationWatch(page, route, conversation.id, visualSnapshot)
  );
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const newChat = page.locator('.conversation-ungrouped-group .conversation-section-add');
  await expect(newChat).toBeVisible();
  await expect(newChat).not.toHaveClass(/\bmar-ui-button--primary\b/);
  await expect(newChat).toHaveAccessibleName('新建对话');
  await expect(newChat.locator('svg')).toBeVisible();
  await expect(newChat).toHaveCSS(
    'height',
    (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) ? '40px' : '32px'
  );
  await verifyConversationThemes(page, testInfo, 'hosted-desktop');
  const codeCopy = page.locator('.agent-markdown-code-copy').first();
  await codeCopy.click();
  await expect(codeCopy).toHaveAttribute('aria-label', '代码已复制');
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain('const result = "complete";');
  await expect(codeCopy).toHaveAttribute('aria-label', '复制代码', { timeout: 2000 });
  const messageCopy = page
    .locator('.conversation-item.assistant_message .conversation-message-action')
    .first();
  await messageCopy.click();
  await expect(messageCopy).toHaveAttribute('aria-label', '消息已复制');
  await expect(messageCopy).toHaveAttribute('aria-label', /复制.*消息/u, { timeout: 2000 });
  await page.setViewportSize({ width: 390, height: 844 });
  await verifyConversationThemes(page, testInfo, 'hosted-mobile');
  await selectMobileMode(page, '工作');
  await expect(newChat).toBeVisible();
  await expect(newChat).toHaveCSS(
    'height',
    (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) ? '40px' : '32px'
  );
  await page.evaluate(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
  await expect(page.getByTestId('workbench-brand').getByRole('button')).toHaveText('Work');
  await verifyConversationThemes(page, testInfo, 'hosted-mobile-en');
  await page.locator('.brand-menu-trigger').click();
  await expect(page.getByRole('menuitemradio', { checked: true })).toHaveText('Work');
  await page.screenshot({ path: testInfo.outputPath('chat-menu.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 320, height: 720 });
  await page.route(/\/api\/automations(?:\?.*)?$/, (route) =>
    json(route, {
      items: [],
      nodes: [],
      unavailableNodeIds: [],
      page: 1,
      pageSize: 20,
      total: 0,
      hasMore: false
    })
  );
  await selectMobileMode(page, 'Automations');
  await expect(page.locator('.brand-menu-trigger')).toHaveText('Automations');
  await expect(page.locator('.activity-rail-mini-apps button')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.conversation-mobile-files-button')).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('narrow-automation.png'),
    animations: 'disabled'
  });
});
test('Conversation entry aligns compact controls across languages and viewport sizes', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const entryModels = [
    snapshot.models[0],
    {
      ...snapshot.models[0],
      id: 'model-2',
      name: 'Model Two',
      modelId: 'model-two',
      sortOrder: 1
    }
  ];
  const createdSnapshot = {
    ...snapshot,
    files: [],
    turns: [],
    models: entryModels,
    conversation: {
      ...conversation,
      id: 'conversation-created',
      sessionId: 'session-created',
      title: 'New conversation',
      titleSource: 'DEFAULT' as const,
      modelId: 'model-2'
    }
  };
  let created = false;
  const createBodies: Array<Record<string, unknown>> = [];
  const messageBodies: Array<Record<string, unknown>> = [];
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, {
      items: makeConversationDirectoryPage(created ? [createdSnapshot.conversation] : []).items,
      nextCursor: null
    })
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: entryModels, defaultModelId: 'model-1' })
  );
  await page.route('**/api/nodes/node-1/conversations', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    createBodies.push(route.request().postDataJSON() as Record<string, unknown>);
    created = true;
    await json(route, createdSnapshot);
  });
  await page.route(
    '**/api/nodes/node-1/conversations/conversation-created/messages',
    async (route) => {
      messageBodies.push(route.request().postDataJSON() as Record<string, unknown>);
      await json(route, {
        conversation: createdSnapshot.conversation,
        run: { id: 'run-created', status: 'RUNNING', startedAt: 3, completedAt: null }
      });
    }
  );
  await page.route(
    '**/api/nodes/node-1/conversations/conversation-created/watch',
    async (route) => {
      if (route.request().method() === 'POST')
        await fulfillMockConversationWatch(
          page,
          route,
          createdSnapshot.conversation.id,
          createdSnapshot
        );
      else await json(route, {});
    }
  );
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();

  const expectCenteredFilesHint = async (selector: string) => {
    const hint = page.locator(selector);
    await expect(hint).toBeVisible();
    const offset = await hint.evaluate((element) => {
      const panel = element.closest('.files-list, .conversation-files')!.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(element);
      const rect = text.getBoundingClientRect();
      return {
        x: (rect.left + rect.right - panel.left - panel.right) / 2,
        y: (rect.top + rect.bottom - panel.top - panel.bottom) / 2
      };
    });
    expect(Math.abs(offset.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(offset.y)).toBeLessThanOrEqual(2);
  };
  for (const locale of ['zh-CN', 'en-US']) {
    await page.evaluate((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    const templateControl = page.locator('.conversation-template-trigger');
    const modelControl = page.locator('.conversation-model-slot .mar-ui-select__trigger');
    const composer = page.locator('.conversation-create-panel');
    const sendButton = page.locator('.conversation-send-button');
    await expect(templateControl).toBeVisible();
    await expect(templateControl).toContainText(snapshot.template.name);
    await expect(modelControl).toContainText(locale === 'zh-CN' ? 'Model One' : 'Model Two');
    await expect(modelControl).toBeEnabled();
    await expect(sendButton).toBeDisabled();
    await expect(page.locator('.create-conversation-button')).toHaveCount(0);
    await expect(page.locator('.template-selection-row')).toHaveCount(0);
    await templateControl.click();
    await page.getByRole('menuitem', { name: snapshot.template.name, exact: true }).click();
    await modelControl.click();
    await expect(page.getByRole('option', { name: 'Model Two', exact: true })).toBeVisible();
    await expect(page.locator('[role="tooltip"]:visible')).toHaveCount(0);
    await page.getByRole('option', { name: 'Model Two', exact: true }).click();
    await expect(modelControl).toContainText('Model Two');

    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      if (width < 768) {
        await expect(page.locator('.conversation-history')).toBeHidden();
        await expect(page.locator('.conversation-files')).toBeHidden();
      }
      const [templateBox, modelBox, sendBox, composerBox, mainBox] = await Promise.all([
        templateControl.boundingBox(),
        modelControl.boundingBox(),
        sendButton.boundingBox(),
        composer.boundingBox(),
        page.locator('#conversation-pane-conversation').boundingBox()
      ]);
      expect(templateBox).not.toBeNull();
      expect(modelBox).not.toBeNull();
      expect(sendBox).not.toBeNull();
      expect(composerBox).not.toBeNull();
      expect(mainBox).not.toBeNull();
      const templateLabelBox = await templateControl.locator(':scope > span').boundingBox();
      expect(templateLabelBox!.width).toBeGreaterThan(10);
      expect(templateBox!.x + templateBox!.width).toBeLessThanOrEqual(width);
      expect(modelBox!.x + modelBox!.width).toBeLessThanOrEqual(width);
      expect(sendBox!.x + sendBox!.width).toBeLessThanOrEqual(width);
      expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(
        mainBox!.y + mainBox!.height + 1
      );
      if (width >= 768) {
        expect(composerBox!.width).toBeLessThanOrEqual(800);
        await expectCenteredFilesHint('.files-draft-empty p');
        await expect(page.locator('.files-draft-empty .mar-icon')).toHaveCount(0);
        await expect(page.locator('.files-drop-target')).toHaveCount(0);
      }
      await page.screenshot({
        path: testInfo.outputPath(`entry-${locale}-${width}.png`),
        animations: 'disabled'
      });
      if (locale === 'zh-CN' && width === 1280) {
        await page.evaluate(() => {
          document.documentElement.classList.add('dark');
          document.documentElement.dataset.theme = 'dark';
        });
        await page.screenshot({
          path: testInfo.outputPath('entry-zh-CN-1280-dark.png'),
          animations: 'disabled'
        });
        await page.evaluate(() => {
          document.documentElement.classList.remove('dark');
          delete document.documentElement.dataset.theme;
        });
      }
    }
  }

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('.conversation-create-panel textarea').fill('First message');
  await page.locator('.conversation-send-button').click();
  await expect.poll(() => messageBodies.length).toBe(1);
  await emitMockConversationEvent(page, {
    conversationId: createdSnapshot.conversation.id,
    kind: 'runtime',
    runtimeEvent: {
      kind: 'ITEM',
      executionId: 'run-created',
      turnId: 'turn-created',
      sequence: 4,
      createdAt: 4,
      payload: {
        item: {
          itemId: 'message-created',
          kind: 'user_message',
          status: 'COMPLETED',
          payload: { text: messageBodies[0]!.prompt, delivery: 'ACCEPTED' }
        }
      }
    }
  });
  await expect(page.getByText('First message', { exact: true })).toBeVisible();
  await expect(page.locator('.files-drop-target')).toBeVisible();
  await expect(page.locator('.files-draft-empty')).toHaveCount(0);
  await expect(page.locator('.files-list')).toHaveText('No files');
  await expectCenteredFilesHint('.files-list p');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.chat-main-title [aria-controls="conversation-aside"]').click();
  await expectCenteredFilesHint('.files-list p');
  expect(createBodies).toHaveLength(1);
  expect(createBodies[0]).toMatchObject({ templateId: snapshot.template.id, modelId: 'model-2' });
  expect(messageBodies).toHaveLength(1);
  expect(messageBodies[0]).toMatchObject({
    prompt: 'First message',
    attachmentIds: [],
    modelId: 'model-2'
  });
});
for (const paged of [false, true]) {
  test(
    'Hosted reply images use stable paths independently of the files panel' +
      (paged ? ' (paged)' : ''),
    async ({ page }) => checkHostedReplyImages(page, paged)
  );
}
test('Hosted file deletion preserves files published by Watch before the HTTP response', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const target = snapshot.files[0];
  const existing = {
    ...target,
    id: 'file-existing',
    relativePath: 'existing.txt',
    displayName: 'existing.txt'
  };
  const added = {
    ...target,
    id: 'file-added',
    relativePath: 'watch-added.txt',
    displayName: 'watch-added.txt'
  };
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, makeConversationDirectoryPage([conversation]))
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  await page.route('**/api/nodes/node-1/conversations/conversation-1/watch', (route) =>
    fulfillMockConversationWatch(page, route, conversation.id, {
      ...snapshot,
      files: [target, existing]
    })
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let deleting = false;
  await page.route(
    '**/api/nodes/node-1/conversations/conversation-1/files/file-1',
    async (route) => {
      expect(route.request().method()).toBe('DELETE');
      expect(route.request().postDataJSON()).toEqual({ expectedRevision: 'rev-1' });
      deleting = true;
      await gate;
      await json(route, { deletedFileId: target.id, files: [existing] });
    }
  );
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const files = page.locator('.conversation-files');
  const targetButton = files.getByRole('button', { name: /^result\.txt/u });
  const addedButton = files.getByRole('button', { name: /^watch-added\.txt/u });
  await expect(targetButton).toBeVisible();
  await page.getByRole('button', { name: '删除文件“result.txt”' }).click();
  await page
    .locator('.mar-message-box')
    .getByRole('button', { name: '删除文件', exact: true })
    .click();
  try {
    await expect.poll(() => deleting).toBe(true);
    await emitMockConversationEvent(page, {
      conversationId: conversation.id,
      kind: 'files',
      files: [target, existing, added],
      error: null
    });
    await expect(addedButton).toBeVisible();
    await expect(targetButton).toBeVisible();
  } finally {
    release();
  }
  await expect(targetButton).toHaveCount(0);
  await expect(addedButton).toBeVisible();
  await expect(files.getByRole('button', { name: /^existing\.txt/u })).toBeVisible();
});
