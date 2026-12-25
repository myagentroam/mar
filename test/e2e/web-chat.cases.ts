import { checkBrowserAsideBudget } from './support/browser-aside.js';
import { conversationBrowserKey } from '../../packages/protocol/src/browser-control.js';
import { previewFiles } from './support/conversation-preview.js';
import { selectMobileMode } from './support/mobile-mode.js';
import { NodeStreamMux } from '../../packages/protocol/src/node-stream-mux.js';
import { encodeNodeRelayHandshake } from '../../packages/protocol/src/node-stream-wire.js';
import { encodeUploadOffset } from '../../packages/protocol/src/file-upload-stream.js';
import { expect, test, type Page } from '@playwright/test';
import {
  conversationSnapshotSchema,
  serializeComposerTag
} from '../../packages/protocol/src/index.js';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import { verifyConversationThemes } from './support/conversation-visual.js';
import {
  emitMockConversationEvent,
  fulfillMockConversationWatch,
  fulfillMockSessionWatch,
  json,
  mockConsoleApi,
  write
} from './support/web-console-api.js';
import { replaceActiveConversationMessage } from './support/conversation-composer.js';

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

const longConversationMessage = Array.from(
  { length: 40 },
  (_, index) => `审查明细 ${index + 1}：确认独立对话滚动区域能够容纳长内容。`
).join('\n\n');

const conversation = {
  id: 'conversation-1',
  nodeId: 'node-1',
  sessionId: 'session-hosted-1',
  templateId: 'template-1',
  templateName: '代码审查',
  activeVersionId: 'version-1',
  title: '审查发布变更',
  titleSource: 'AUTO',
  pinnedAt: Date.UTC(2026, 8, 1, 2),
  status: 'ACTIVE',
  modelId: 'model-1',
  createdAt: Date.UTC(2026, 8, 1, 1),
  updatedAt: Date.UTC(2026, 8, 1, 2),
  lastActivityAt: Date.UTC(2026, 8, 1, 2),
  projectId: null,
  directoryVersion: 1
} as const;

const secondConversation = {
  ...conversation,
  id: 'conversation-2',
  nodeId: 'node-2',
  sessionId: 'session-hosted-2',
  templateId: 'template-2',
  templateName: '战略调研',
  activeVersionId: 'version-2',
  title: 'New conversation',
  titleSource: 'DEFAULT',
  createdAt: Date.UTC(2026, 8, 1, 0),
  updatedAt: Date.UTC(2026, 8, 1, 0),
  lastActivityAt: Date.UTC(2026, 8, 1, 0)
} as const;

const snapshot = {
  conversation,
  template: {
    id: 'template-1',
    nodeId: 'node-1',
    name: '代码审查',
    description: '在隔离环境中审查发布变更。',
    status: 'ACTIVE',
    currentVersionId: 'version-1',
    available: true,
    createdAt: Date.UTC(2026, 8, 1, 1),
    updatedAt: Date.UTC(2026, 8, 1, 1)
  },
  run: null,
  turns: [
    {
      id: 'turn-1',
      sessionId: 'session-hosted-1',
      runId: 'run-1',
      userItemId: null,
      status: 'SUCCEEDED',
      model: 'model-1',
      effort: 'high',
      access: 'full-access',
      items: [
        {
          id: 'steer-user',
          sessionId: 'session-hosted-1',
          turnId: 'turn-1',
          runId: 'run-1',
          parentItemId: null,
          sourceSequence: null,
          revision: 1,
          status: 'COMPLETED',
          startedAt: Date.UTC(2026, 8, 1, 1, 29),
          completedAt: Date.UTC(2026, 8, 1, 1, 29),
          kind: 'user_message',
          payload: {
            clientMessageId: 'steer-message',
            delivery: 'ACCEPTED',
            text: serializeComposerTag('mar_steer', { message: 'Review the resume path.' })
          }
        },
        {
          id: 'assistant-1',
          sessionId: 'session-hosted-1',
          turnId: 'turn-1',
          runId: 'run-1',
          parentItemId: null,
          sourceSequence: 1,
          revision: 1,
          status: 'COMPLETED',
          startedAt: Date.UTC(2026, 8, 1, 1, 30),
          completedAt: Date.UTC(2026, 8, 1, 1, 31),
          kind: 'assistant_message',
          payload: {
            text: '已完成隔离环境中的审查。',
            format: 'markdown',
            model: 'model-1'
          }
        },
        {
          id: 'assistant-long',
          sessionId: 'session-hosted-1',
          turnId: 'turn-1',
          runId: 'run-1',
          parentItemId: null,
          sourceSequence: 2,
          revision: 1,
          status: 'COMPLETED',
          startedAt: Date.UTC(2026, 8, 1, 1, 31),
          completedAt: Date.UTC(2026, 8, 1, 1, 32),
          kind: 'assistant_message',
          payload: {
            text: `[查看结果文件](/workspace/files/result.txt)\n\n${longConversationMessage}`,
            format: 'markdown',
            model: 'model-1'
          }
        }
      ],
      startedAt: Date.UTC(2026, 8, 1, 1, 30),
      completedAt: Date.UTC(2026, 8, 1, 1, 31)
    }
  ],
  historyNextCursor: 'hosted-history-older',
  files: [
    {
      id: 'file-1',
      deleteRevision: 'rev-1',
      conversationId: 'conversation-1',
      category: 'FILE',
      relativePath: 'result.txt',
      displayName: 'result.txt',
      mimeType: 'text/plain',
      size: 6,
      source: 'AGENT',
      turnId: 'turn-1',
      itemId: 'assistant-1',
      createdAt: Date.UTC(2026, 8, 1, 1, 31),
      updatedAt: Date.UTC(2026, 8, 1, 1, 31)
    },
    {
      id: 'file-output-summary',
      conversationId: 'conversation-1',
      category: 'FILE',
      relativePath: 'reports/summary.txt',
      displayName: 'summary.txt',
      mimeType: 'text/plain',
      size: 7,
      source: 'AGENT',
      createdAt: Date.UTC(2026, 8, 1, 1, 32),
      updatedAt: Date.UTC(2026, 8, 1, 1, 32)
    },
    {
      id: 'file-output-q1',
      conversationId: 'conversation-1',
      category: 'FILE',
      relativePath: 'reports/2026/q1.txt',
      displayName: 'q1.txt',
      mimeType: 'text/plain',
      size: 2,
      source: 'AGENT',
      createdAt: Date.UTC(2026, 8, 1, 1, 33),
      updatedAt: Date.UTC(2026, 8, 1, 1, 33)
    },
    {
      id: 'file-upload-source',
      conversationId: 'conversation-1',
      category: 'FILE',
      relativePath: 'references/source.txt',
      displayName: 'source.txt',
      mimeType: 'text/plain',
      size: 6,
      source: 'USER',
      createdAt: Date.UTC(2026, 8, 1, 1, 34),
      updatedAt: Date.UTC(2026, 8, 1, 1, 34)
    }
  ],
  nodeAppVersion: '0.9.65',
  models: [
    {
      id: 'model-1',
      name: 'Model One',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://models.example.test/v1',
      modelId: 'model-one',
      contextWindowTokens: 100_000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true,
      sortOrder: 0
    }
  ],
  error: null,
  snapshotSequence: 1
} as const;
conversationSnapshotSchema.parse(snapshot);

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
    await expect(img).toHaveAttribute(
      'src',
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

test('Standalone chat reuses scrolling, Composer, and mobile history through one Hosted Watch', async ({
  page,
  browserName
}) => {
  test.setTimeout(60_000);
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  const watchRequests: Array<Record<string, unknown>> = [];
  const fileRequests: Array<{
    readonly method: string;
    readonly url: string;
    readonly body: string;
  }> = [];
  const temporaryUploads = new Set<string>();
  const activeUploads = new Map<
    string,
    {
      readonly uploadId: string;
      readonly name: string;
      readonly mimeType: string;
      readonly size: number;
      receivedBytes: number;
    }
  >();
  const uploadedFiles: Array<{
    readonly id: string;
    readonly conversationId: string;
    readonly category: 'FILE';
    readonly relativePath: string;
    readonly displayName: string;
    readonly mimeType: string;
    readonly size: number;
    readonly source: 'USER';
    readonly createdAt: number;
    readonly updatedAt: number;
  }> = [];
  let directoryConversations: Array<typeof conversation | typeof secondConversation> = [
    conversation,
    secondConversation
  ];
  const deletedConversationRequests: Array<{
    readonly method: string;
    readonly url: string;
    readonly body: string;
  }> = [];
  let uploadSequence = 0;
  let templateDirectoryRequests = 0;
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    writes,
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.27'
  );
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: 'Linux Node',
          registeredAddress: 'https://node.example',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.27',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            marAgent: { available: true, version: '0.9.27' },
            conversationHosting: {
              state: 'AVAILABLE',
              apiVersion: 1,
              sandboxBackend: 'BUBBLEWRAP',
              sandboxPolicyVersion: 1,
              acceptsNewConversations: true,
              supportsExistingConversations: true,
              capacity: 'AVAILABLE'
            }
          }
        },
        {
          id: 'node-2',
          displayName: 'Office Node',
          registeredAddress: 'https://office-node.example',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.27',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          capabilities: {
            marAgent: { available: true, version: '0.9.27' },
            conversationHosting: {
              state: 'AVAILABLE',
              apiVersion: 1,
              sandboxBackend: 'BUBBLEWRAP',
              sandboxPolicyVersion: 1,
              acceptsNewConversations: true,
              supportsExistingConversations: true,
              capacity: 'AVAILABLE'
            }
          }
        }
      ]
    })
  );
  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(
      route,
      makeConversationDirectoryPage(
        new URL(route.request().url()).searchParams.get('scope') === 'latest'
          ? directoryConversations.slice(0, 1)
          : directoryConversations
      )
    )
  );
  await page.route('**/api/conversation-templates', (route) => {
    templateDirectoryRequests += 1;
    return json(route, {
      templates: [
        snapshot.template,
        {
          ...snapshot.template,
          id: 'template-2',
          nodeId: 'node-2',
          name: '战略调研',
          description: '使用 Office Skills 生成战略调研文档。',
          currentVersionId: 'version-2'
        }
      ]
    });
  });
  await page.route(
    /\/api\/nodes\/node-[12]\/conversation-templates\/template-[12]\/model-options$/,
    (route) => json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/watch$/, async (route) => {
    watchRequests.push(JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>);
    await fulfillMockConversationWatch(page, route, conversation.id, snapshot);
  });
  let olderHistoryReads = 0;
  let releaseOlder!: () => void;
  const olderGate = new Promise<void>((resolve) => {
    releaseOlder = resolve;
  });
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/history\?limit=3&cursor=hosted-history-older$/,
    async (route) => {
      olderHistoryReads += 1;
      if (olderHistoryReads === 1)
        return json(
          route,
          { code: 'HISTORY_UNAVAILABLE', message: 'Fixture history failure' },
          503
        );
      await olderGate;
      return json(route, {
        turns: [
          {
            id: 'turn-older',
            sessionId: 'session-hosted-1',
            runId: null,
            userItemId: null,
            status: 'SUCCEEDED',
            model: 'model-1',
            effort: 'high',
            access: 'full-access',
            items: [
              {
                id: 'assistant-older',
                sessionId: 'session-hosted-1',
                turnId: 'turn-older',
                runId: null,
                parentItemId: null,
                sourceSequence: 1,
                revision: 1,
                status: 'COMPLETED',
                startedAt: Date.UTC(2026, 8, 1, 1),
                completedAt: Date.UTC(2026, 8, 1, 1, 1),
                kind: 'assistant_message',
                payload: {
                  text: '这是按需加载的更早托管消息。',
                  format: 'markdown',
                  model: 'model-1'
                }
              }
            ],
            startedAt: Date.UTC(2026, 8, 1, 1),
            completedAt: Date.UTC(2026, 8, 1, 1, 1)
          }
        ],
        nextCursor: null
      });
    }
  );
  const hostedReadTickets = new Map<string, { offset: number; length: number }>();
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/files\/(?:file-1\/metadata|metadata\?path=.*)$/u,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const logicalPath = new URL(route.request().url()).searchParams.get('path');
      if (logicalPath) expect(logicalPath).toBe('/workspace/files/result.txt');
      await json(
        route,
        logicalPath
          ? {
              ...snapshot.files[0],
              deleteRevision: undefined,
              logicalPath,
              sitePath: 'result.txt'
            }
          : snapshot.files[0]
      );
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/files\/(?:file-1\/)?stream-ticket$/u,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const { range } = route.request().postDataJSON() as {
        range?: { offset: number; length: number };
      };
      const ticket = `read-${hostedReadTickets.size}`;
      hostedReadTickets.set(ticket, range ?? { offset: 0, length: 6 });
      await json(route, { ticket });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads\/preflight$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const input = JSON.parse(route.request().postData() ?? '{}') as {
        files: Array<{ name: string }>;
      };
      await json(route, {
        files: input.files.map((file) => ({ name: file.name, status: 'READY' }))
      });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const input = JSON.parse(route.request().postData() ?? '{}') as {
        name: string;
        mimeType: string;
        size: number;
      };
      const uploadId = `drop-upload-${++uploadSequence}`;
      if ('purpose' in input && input.purpose === 'MESSAGE_ATTACHMENT')
        temporaryUploads.add(uploadId);
      const upload = {
        uploadId,
        name: input.name === 'pasted-image.png' ? 'pasted-image-1.png' : input.name,
        mimeType: input.mimeType,
        size: input.size,
        receivedBytes: 0
      };
      activeUploads.set(uploadId, upload);
      await json(route, {
        upload: {
          ...upload,
          conversationId: conversation.id,
          status: 'UPLOADING'
        }
      });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads\/[^/]+\/stream-ticket$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const uploadId = decodeURIComponent(
        new URL(route.request().url()).pathname.split('/').at(-2)!
      );
      await json(route, { ticket: uploadId });
    }
  );
  await page.routeWebSocket(/\/api\/relay\/node-1(?:\?|$)/u, (socket) => {
    const mux = new NodeStreamMux({
      maxStreams: 8,
      async send(bytes) {
        socket.send(Buffer.from(bytes));
      },
      async accept({ kind, grant }) {
        if (kind === 'conversation-file-download') {
          const range = hostedReadTickets.get(grant);
          if (range === undefined) return undefined;
          return async (stream) => {
            await stream.write(
              Buffer.from('result').subarray(range.offset, range.offset + range.length)
            );
            await stream.endWrite();
            for await (const chunk of stream)
              throw new Error(`Unexpected reverse DATA (${chunk.byteLength} bytes)`);
          };
        }
        expect(kind).toBe('conversation-file-upload');
        const upload = activeUploads.get(grant);
        if (upload === undefined) return undefined;
        return async (stream) => {
          await stream.write(encodeUploadOffset(upload.receivedBytes));
          for await (const bytes of stream) {
            upload.receivedBytes += bytes.byteLength;
            await stream.write(encodeUploadOffset(upload.receivedBytes));
          }
          expect(upload.receivedBytes).toBe(upload.size);
          await stream.endWrite();
        };
      }
    });
    socket.onMessage((message) => mux.receive(message));
    socket.onClose(() => mux.disconnect());
    socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
  });
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/uploads\/[^/]+\/complete$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      const uploadId = decodeURIComponent(
        new URL(route.request().url()).pathname.split('/').at(-2)!
      );
      const upload = activeUploads.get(uploadId)!;
      const createdAt = Date.UTC(2026, 8, 1, 2, 10, uploadedFiles.length);
      const file = {
        id: `file-${uploadId}`,
        conversationId: conversation.id,
        category: 'FILE' as const,
        relativePath: upload.name,
        displayName: upload.name,
        mimeType: upload.mimeType,
        size: upload.size,
        source: 'USER' as const,
        createdAt,
        updatedAt: createdAt
      };
      if (!temporaryUploads.has(uploadId)) uploadedFiles.push(file);
      await json(route, {
        upload: {
          ...upload,
          conversationId: conversation.id,
          status: 'COMPLETED',
          file: temporaryUploads.has(uploadId) ? { ...file, category: 'ATTACHMENT' } : file
        }
      });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/files\/file-1$/,
    async (route) => {
      fileRequests.push({
        method: route.request().method(),
        url: route.request().url(),
        body: route.request().postData() ?? ''
      });
      await json(route, { deletedFileId: 'file-1', files: uploadedFiles });
    }
  );
  await page.route(
    /\/api\/nodes\/node-1\/conversations\/conversation-1\/messages$/,
    async (route) => {
      const run = {
        id: 'run-2',
        status: 'RUNNING',
        startedAt: Date.UTC(2026, 8, 1, 3),
        completedAt: null
      };
      await write(route, writes, {
        conversation: {
          ...conversation,
          updatedAt: Date.UTC(2026, 8, 1, 3),
          lastActivityAt: Date.UTC(2026, 8, 1, 3)
        },
        run
      });
      await emitMockConversationEvent(page, {
        kind: 'run',
        conversationId: conversation.id,
        run
      });
    }
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/interrupt$/, (route) =>
    write(route, writes, { interrupted: true })
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1$/, async (route) => {
    if (route.request().method() !== 'DELETE') {
      await route.fallback();
      return;
    }
    deletedConversationRequests.push({
      method: route.request().method(),
      url: route.request().url(),
      body: route.request().postData() ?? ''
    });
    directoryConversations = directoryConversations.filter(
      (candidate) => candidate.id !== conversation.id
    );
    await json(route, { deletedConversationId: conversation.id });
  });

  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();

  await expect(page.getByRole('radio', { name: '对话' })).toBeChecked();
  await expect(
    page.locator('.conversation-history .history-list').getByText('新建对话', { exact: true })
  ).toBeVisible();
  const workbenchHeader = page.locator('.workbench-header');
  const breadcrumb = workbenchHeader.locator('[data-type=chat].active');
  await expect(breadcrumb).toContainText('对话');
  await expect(breadcrumb).toContainText('审查发布变更');
  await expect(workbenchHeader.locator('.conversation-heading')).toHaveCount(0);
  await expect(workbenchHeader.locator('.conversation-heading-subtitle')).toHaveCount(0);
  const historyHeader = page.locator('.work-directory-switch');
  const filesHeader = page.locator('#conversation-aside .workbench-aside-header');
  const historySearch = page.locator('.history-search-row');
  const historyCreateButton = page
    .locator('.conversation-ungrouped-group > header')
    .getByRole('button', { name: '新建对话', exact: true });
  const [
    headerBox,
    breadcrumbBox,
    historyHeaderBox,
    historyTitleBox,
    historySearchBox,
    projectHeaderBox,
    workbenchBox,
    headerToggleBox
  ] = await Promise.all([
    workbenchHeader.boundingBox(),
    breadcrumb.boundingBox(),
    historyHeader.boundingBox(),
    historyHeader.getByRole('radio', { name: '对话', exact: true }).boundingBox(),
    historySearch.boundingBox(),
    page.locator('.conversation-project-directory-heading').boundingBox(),
    page.locator('.workbench').boundingBox(),
    workbenchHeader.locator('.workbench-tree-toggle').boundingBox()
  ]);
  expect(breadcrumbBox?.x ?? 0).toBeGreaterThan(
    (headerToggleBox?.x ?? 0) + (headerToggleBox?.width ?? 0)
  );
  expect(breadcrumbBox!.height).toBeLessThanOrEqual(headerBox!.height);
  expect(historyHeaderBox!.height).toBeGreaterThanOrEqual(24);
  expect(headerBox?.height).toBeCloseTo(
    await workbenchHeader.evaluate(() =>
      parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--mar-workbench-header-height')
      )
    ),
    0
  );
  expect(historyHeaderBox!.y).toBeCloseTo(workbenchBox!.y + 10, 0);
  const historyBox = (await page.locator('.conversation-history').boundingBox())!;
  expect(historyBox.y + historyBox.height).toBeCloseTo(
    (workbenchBox?.y ?? 0) + (workbenchBox?.height ?? 0),
    0
  );
  const historyTitleTopSpace = (historyTitleBox?.y ?? 0) - (historyHeaderBox?.y ?? 0);
  const historyTitleBottomSpace =
    (historyHeaderBox?.y ?? 0) +
    (historyHeaderBox?.height ?? 0) -
    ((historyTitleBox?.y ?? 0) + (historyTitleBox?.height ?? 0));
  expect(Math.abs(historyTitleTopSpace - historyTitleBottomSpace)).toBeLessThanOrEqual(1);
  expect(historySearchBox!.y - (historyHeaderBox!.y + historyHeaderBox!.height)).toBeCloseTo(8, 1);
  const controlsBox = (await page.locator('.history-controls').boundingBox())!;
  expect(
    controlsBox.y + controlsBox.height - historySearchBox!.y - historySearchBox!.height
  ).toBeCloseTo(0, 0);
  expect(projectHeaderBox!.y - (controlsBox.y + controlsBox.height)).toBeCloseTo(8, 0);
  expect(historyTitleBox!.width).toBeCloseTo(historyHeaderBox!.width / 2, -1);
  await expect(historyHeader.getByRole('radio')).toHaveCount(2);
  const chatsToggle = page.locator('.conversation-ungrouped-toggle');
  const centerY = async (button: typeof historyCreateButton) =>
    button.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.top + box.height / 2;
    });
  expect(await centerY(historyCreateButton)).toBeCloseTo(await centerY(chatsToggle), 0);
  await expect(page.locator('.history-controls')).toHaveCSS('padding-top', '8px');
  await expect(historyHeader).toHaveCSS('border-bottom-width', '0px');
  await expect(filesHeader.getByRole('tab', { name: '相关文件' })).toBeVisible();
  await expect(filesHeader.getByRole('button', { name: '刷新文件' })).toHaveCount(0);
  await expect(
    page
      .locator('.conversation-files')
      .getByRole('button', { name: '刷新文件' })
      .locator('[data-mar-icon="refresh"]')
  ).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('.workbench')).toHaveCSS('transition-duration', '0s');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(workbenchHeader.locator('.mar-ui-tag')).toHaveCount(0);
  const collapseSidebarButton = page.getByRole('button', { name: '收起侧栏' });
  await expect(collapseSidebarButton).toBeVisible();
  const conversationLayout = () =>
    page.evaluate(() => {
      const box = (selector: string) =>
        document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
      const brand = box('.workbench-brand');
      const rail = box('.activity-rail');
      const workbench = box('.workbench');
      const history = box('.mar-workbench-sidebar');
      const main = box('.conversation-main');
      const files = box('.conversation-files');
      const toggle = box('.workbench-tree-toggle');
      const currentBreadcrumb = box('[data-type=chat].active');
      return {
        brandWidth: brand.width,
        railWidth: rail.width,
        workbenchLeft: workbench.left,
        historyLeft: history.left,
        historyRight: history.right,
        historyWidth: history.width,
        mainLeft: main.left,
        filesRight: files.right,
        toggleLeft: toggle.left,
        toggleRight: toggle.right,
        breadcrumbLeft: currentBreadcrumb.left
      };
    });
  const expandedHostedLayout = await conversationLayout();
  expect(expandedHostedLayout.brandWidth).toBeCloseTo(expandedHostedLayout.railWidth, 0);
  expect(expandedHostedLayout.historyLeft).toBeCloseTo(expandedHostedLayout.railWidth, 0);
  expect(expandedHostedLayout.historyRight).toBeCloseTo(expandedHostedLayout.workbenchLeft, 0);
  expect(expandedHostedLayout.mainLeft).toBeCloseTo(expandedHostedLayout.workbenchLeft, 0);
  expect(expandedHostedLayout.toggleLeft).toBeGreaterThanOrEqual(
    expandedHostedLayout.workbenchLeft
  );
  expect(expandedHostedLayout.breadcrumbLeft).toBeGreaterThan(expandedHostedLayout.toggleRight);
  await collapseSidebarButton.click();
  const expandSidebarButton = page.getByRole('button', { name: '展开侧栏' });
  await expect(expandSidebarButton).toBeVisible();
  // A collapsed partition may retain its one-pixel divider, but no readable history surface.
  await expect.poll(async () => (await conversationLayout()).historyWidth).toBeLessThanOrEqual(1);
  const collapsedHostedLayout = await conversationLayout();
  expect(collapsedHostedLayout.workbenchLeft).toBeCloseTo(collapsedHostedLayout.railWidth, 0);
  expect(collapsedHostedLayout.historyWidth).toBeLessThanOrEqual(1);
  await expect(page.locator('.conversation-history .history-open').first()).not.toBeInViewport();
  expect(collapsedHostedLayout.mainLeft).toBeCloseTo(collapsedHostedLayout.workbenchLeft, 0);
  expect(collapsedHostedLayout.mainLeft).toBeLessThan(expandedHostedLayout.mainLeft);
  expect(collapsedHostedLayout.filesRight).toBeCloseTo(expandedHostedLayout.filesRight, 0);
  expect(collapsedHostedLayout.toggleLeft - collapsedHostedLayout.workbenchLeft).toBeCloseTo(
    expandedHostedLayout.toggleLeft - expandedHostedLayout.workbenchLeft,
    0
  );
  expect(collapsedHostedLayout.breadcrumbLeft).toBeGreaterThan(collapsedHostedLayout.toggleRight);
  await expandSidebarButton.click();
  await expect(collapseSidebarButton).toBeVisible();
  await expect
    .poll(async () => {
      const layout = await conversationLayout();
      return {
        brandWidth: layout.brandWidth,
        historyWidth: layout.historyWidth,
        workbenchLeft: layout.workbenchLeft
      };
    })
    .toEqual({
      brandWidth: expandedHostedLayout.brandWidth,
      historyWidth: expandedHostedLayout.historyWidth,
      workbenchLeft: expandedHostedLayout.workbenchLeft
    });
  await expect(
    page.locator('#conversation-pane-conversation .conversation-title-button')
  ).toBeVisible();
  const history = page.getByRole('region', { name: '对话历史列表' });
  const historyRows = [
    history.getByRole('button', { name: conversation.title, exact: true }),
    history.locator('article').getByRole('button', { name: '新建对话', exact: true })
  ] as const;
  const moreActionButtons = history.getByRole('button', { name: /的更多操作$/u });
  const captureHostedThemes = async (layout: 'desktop' | 'mobile') => {
    const originalTheme = await page.locator('html').getAttribute('data-theme');
    for (const theme of ['daylight', 'dark']) {
      await page.locator('html').evaluate((element, value) => {
        element.dataset.theme = value;
      }, theme);
      await page.screenshot({
        path: test.info().outputPath(`hosted-shell-${layout}-${theme}.png`),
        animations: 'disabled'
      });
    }
    await page.locator('html').evaluate((element, value) => {
      if (value === null) delete element.dataset.theme;
      else element.dataset.theme = value;
    }, originalTheme);
  };
  await captureHostedThemes('desktop');
  await expect(moreActionButtons).toHaveCount(0);
  await historyRows[0].hover();
  await expect(moreActionButtons).toHaveCount(1);
  await expect(historyRows[0].getByRole('img', { name: '已置顶', exact: true })).toBeVisible();
  const historyRefresh = page.locator('.history-controls .directory-refresh-button');
  await expect(historyRefresh.locator('svg[data-mar-icon="refresh"]')).toHaveCount(1);
  let releaseHistoryRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseHistoryRefresh = resolve;
  });
  const directoryUrl = /\/api\/conversations(?:\?.*)?$/;
  const delayRefresh = async (route: import('@playwright/test').Route) => {
    await refreshGate;
    await route.fallback();
  };
  await page.route(directoryUrl, delayRefresh);
  await historyRefresh.click();
  await expect(historyRefresh).toHaveAttribute('aria-busy', 'true');
  await expect(historyRefresh).toBeDisabled();
  await expect(historyRefresh.locator('svg[data-mar-icon="loading-action"]')).toHaveCount(1);
  await expect(historyRefresh.locator('svg')).toHaveCount(1);
  releaseHistoryRefresh();
  await expect(historyRefresh).toBeEnabled();
  await expect(historyRefresh.locator('svg[data-mar-icon="refresh"]')).toHaveCount(1);
  await page.unroute(directoryUrl, delayRefresh);
  const diagnostics = page.locator('.web-performance-indicator');
  await diagnostics.hover();
  const utilityHoverColor = await diagnostics.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--mar-text-primary)';
    element.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(diagnostics).toHaveCSS('color', utilityHoverColor);
  await historyRefresh.hover();
  await expect(historyRefresh).toHaveCSS('color', utilityHoverColor);
  await page.mouse.move(600, 5);
  await historyRefresh.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(historyRefresh).toBeFocused();
  await expect(historyRefresh).toHaveCSS('color', utilityHoverColor);
  const selectedHistoryRow = historyRows[0];
  await expect(selectedHistoryRow).toHaveAttribute('aria-current', 'page');
  const selectionFill = await history.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.background = 'var(--mar-fill-selection)';
    element.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  const rowUsesSelectionFill = (row: typeof selectedHistoryRow) =>
    row.evaluate((button, color) => {
      const region = button.closest('[role="region"]');
      let current: Element | null = button;
      while (current !== null && current !== region) {
        if (getComputedStyle(current).backgroundColor === color) return true;
        current = current.parentElement;
      }
      return false;
    }, selectionFill);
  expect(await rowUsesSelectionFill(historyRows[0])).toBe(true);
  expect(await rowUsesSelectionFill(historyRows[1])).toBe(false);
  await selectedHistoryRow.hover();
  const selectedHistoryMore = history.getByRole('button', {
    name: `“${conversation.title}”的更多操作`,
    exact: true
  });
  await selectedHistoryMore.focus();
  await expect(selectedHistoryMore).toBeFocused();
  await expect(selectedHistoryMore).toHaveCSS('color', utilityHoverColor);
  await expect(selectedHistoryMore).toHaveCSS('outline-style', 'solid');
  await expect(selectedHistoryMore).toHaveCSS('outline-width', '2px');
  await expect(selectedHistoryMore).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await selectedHistoryMore.hover();
  await expect(selectedHistoryMore).toHaveCSS('color', utilityHoverColor);
  await expect(selectedHistoryMore).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(selectedHistoryMore.locator('svg')).toHaveCSS('transform', 'none');
  await selectedHistoryMore.click();
  await expect(selectedHistoryMore).toHaveAttribute('aria-expanded', 'true');
  const historyMenu = page.getByRole('menu').last();
  const deleteHistory = historyMenu.getByRole('menuitem', { name: '删除', exact: true });
  await expect(historyMenu.locator('.mar-ui-dropdown-item--divided')).toHaveText([
    '对话自动化',
    '移动到项目',
    '删除'
  ]);
  await expect(deleteHistory).toHaveClass(/\bmar-ui-dropdown-item--divided\b/u);
  expect(
    await deleteHistory.evaluate((element) => {
      const line = getComputedStyle(element, '::before');
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-ui-border-subtle)';
      element.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return { height: line.height, usesSubtleBorder: line.backgroundColor === color };
    })
  ).toEqual({ height: '1px', usesSubtleBorder: true });
  await historyMenu.getByRole('menuitem').first().focus();
  await page.mouse.move(600, 5);
  const dangerColor = await deleteHistory.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--mar-ui-color-danger-text)';
    element.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(deleteHistory).toHaveCSS('color', dangerColor);
  await expect(selectedHistoryMore).not.toBeFocused();
  expect(await selectedHistoryMore.evaluate((element) => element.matches(':hover'))).toBe(false);
  await expect(selectedHistoryMore).toHaveCSS('color', utilityHoverColor);
  await expect(selectedHistoryMore).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.keyboard.press('Escape');
  await expect(historyMenu).toHaveCount(0);
  await selectedHistoryRow.dispatchEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2
  });
  await expect(selectedHistoryMore).toHaveAttribute('aria-expanded', 'true');
  await expect(historyMenu).toBeVisible();
  await historyMenu.getByRole('menuitem').first().focus();
  await page.keyboard.press('Escape');
  await expect(historyMenu).toHaveCount(0);
  await historyRefresh.focus();
  await historyRows[1].hover();
  await expect(moreActionButtons).toHaveCount(1);
  await expect(page.getByRole('combobox', { name: '承载 Node' })).toHaveCount(0);
  await expect(page.getByText('已完成隔离环境中的审查。', { exact: true })).toBeVisible();
  await expect(page.getByText('Review the resume path.', { exact: true })).toHaveCount(1);
  await expect(page.locator('.conversation-main')).not.toContainText('<mar_steer>');
  await expect(page.locator('.conversation-main')).not.toContainText(
    'Additional information received while you were working.'
  );
  await expect(page.getByText('MAR Agent · Full Access', { exact: true })).toHaveCount(0);
  const firstFileOpen = page.locator('.file-open').first();
  const [fileNameBox, fileSizeBox] = await Promise.all([
    firstFileOpen.locator('.file-name').boundingBox(),
    firstFileOpen.locator('small').boundingBox()
  ]);
  expect(
    Math.abs(
      (fileNameBox?.y ?? 0) +
        (fileNameBox?.height ?? 0) / 2 -
        ((fileSizeBox?.y ?? 0) + (fileSizeBox?.height ?? 0) / 2)
    )
  ).toBeLessThanOrEqual(1);
  await expect(page.getByRole('combobox', { name: '模型与思考强度' })).toBeVisible();
  await expect(page.locator('.conversation-history time').first()).toHaveAttribute(
    'datetime',
    '2026-09-01T02:00:00.000Z'
  );
  const conversationScroll = page.locator('.conversation-main .conversation-scroll');
  await expect
    .poll(() =>
      conversationScroll.evaluate((element) => element.scrollHeight > element.clientHeight + 28)
    )
    .toBe(true);
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  const loadEarlier = page.getByRole('button', { name: '加载更早记录' });
  await expect(loadEarlier).toHaveCount(0);
  await conversationScroll.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll'));
  });
  const retryOlder = conversationScroll.locator('[data-history-action="retry"]');
  await expect(retryOlder).toBeVisible();
  await expect(retryOlder).toHaveText('加载失败，点击重试');
  await conversationScroll.evaluate((element) => element.dispatchEvent(new Event('scroll')));
  await expect(retryOlder).toBeEnabled();
  expect(olderHistoryReads).toBe(1);
  const reading = conversationScroll.getByRole('link', { name: '查看结果文件' }).first();
  const readingTop = () => reading.evaluate((element) => element.getBoundingClientRect().top);
  let beforePrepend: number;
  try {
    await retryOlder.click();
    await expect.poll(() => olderHistoryReads).toBe(2);
    await conversationScroll.evaluate((element) => {
      element.scrollTop = 90;
    });
    beforePrepend = await readingTop();
  } finally {
    releaseOlder();
  }
  await expect(page.getByText('这是按需加载的更早托管消息。', { exact: true })).toBeVisible();
  await expect.poll(async () => Math.abs((await readingTop()) - beforePrepend)).toBeLessThan(1);
  expect(olderHistoryReads).toBe(2);
  await expect(loadEarlier).toHaveCount(0);
  await expect
    .poll(() => conversationScroll.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();
  await page.getByRole('button', { name: '回到最新' }).click();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await emitMockConversationEvent(page, {
    conversationId: conversation.id,
    kind: 'runtime',
    runtimeEvent: {
      kind: 'ITEM',
      executionId: 'run-1',
      turnId: 'turn-1',
      sequence: 3,
      createdAt: Date.UTC(2026, 8, 1, 1, 33),
      payload: {
        item: {
          itemId: 'assistant-following',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: {
            text: '实时新增内容保持底部跟随。',
            format: 'markdown',
            model: 'model-1'
          }
        }
      }
    }
  });
  await expect(page.getByText('实时新增内容保持底部跟随。', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await conversationScroll.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll'));
  });
  const latestButton = page.locator('.conversation-latest');
  await expect(latestButton).toBeVisible();
  await emitMockConversationEvent(page, {
    conversationId: conversation.id,
    kind: 'runtime',
    runtimeEvent: {
      kind: 'ITEM',
      executionId: 'run-1',
      turnId: 'turn-1',
      sequence: 4,
      createdAt: Date.UTC(2026, 8, 1, 1, 34),
      payload: {
        item: {
          itemId: 'assistant-paused',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: {
            text: '用户上滚后不应被新内容强制拉回。',
            format: 'markdown',
            model: 'model-1'
          }
        }
      }
    }
  });
  await expect(page.getByText('用户上滚后不应被新内容强制拉回。', { exact: true })).toBeVisible();
  await expect
    .poll(() => conversationScroll.evaluate((element) => element.scrollTop))
    .toBeLessThan(28);
  await expect(latestButton).toBeVisible();
  await latestButton.click();
  await expect(latestButton).toBeHidden();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  const filesPane = page.locator('.conversation-files');
  const projectedFile = filesPane.getByRole('button', { name: /^result\.txt/u });
  await expect(projectedFile).toBeVisible();
  await expect(
    filesPane.getByRole('button', { name: 'references/source.txt', exact: true })
  ).toHaveCount(0);
  await filesPane.getByRole('button', { name: '展开目录“references”' }).click();
  await expect(
    filesPane.getByRole('button', { name: 'references/source.txt', exact: true })
  ).toBeVisible();
  await expect(filesPane.getByRole('button', { name: '收起目录“references”' })).toBeVisible();
  await expect(
    filesPane.getByRole('button', { name: 'reports/summary.txt', exact: true })
  ).toHaveCount(0);
  await filesPane.getByRole('button', { name: '展开目录“reports”' }).click();
  await expect(
    filesPane.getByRole('button', { name: 'reports/summary.txt', exact: true })
  ).toBeVisible();
  await expect(
    filesPane.getByRole('button', { name: 'reports/2026/q1.txt', exact: true })
  ).toHaveCount(0);
  await filesPane.getByRole('button', { name: '展开目录“reports/2026”' }).click();
  await expect(
    filesPane.getByRole('button', { name: 'reports/2026/q1.txt', exact: true })
  ).toBeVisible();
  await expect(page.locator('.composer-command-picker')).toHaveCount(0);
  await expect(page.locator('.composer-file-reference-picker')).toHaveCount(0);
  await expect(page.locator('.composer-skill-picker')).toHaveCount(0);
  await expect(page.getByText(/受控投影|Controlled projection/u)).toHaveCount(0);

  const fileChooserEvent = page.waitForEvent('filechooser');
  await page.locator('.files-drop-target').click();
  const fileChooser = await fileChooserEvent;
  await fileChooser.setFiles([
    {
      name: 'picked-one.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('picked')
    },
    {
      name: 'picked-two.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{}')
    }
  ]);
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^picked-one\.txt/u })
  ).toBeVisible();
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^picked-two\.json/u })
  ).toBeVisible();

  await page.locator('.files-drop-target').evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['alpha'], 'drop-one.txt', { type: 'text/plain' }));
    transfer.items.add(new File(['{}'], 'drop-two.json', { type: 'application/json' }));
    element.dispatchEvent(
      new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer
      })
    );
  });
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^drop-one\.txt/u })
  ).toBeVisible();
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^drop-two\.json/u })
  ).toBeVisible();
  await expect(page.locator('.conversation-attachments')).toHaveCount(0);
  expect(
    fileRequests
      .filter((request) => new URL(request.url).pathname.endsWith('/uploads'))
      .map((request) => (JSON.parse(request.body) as { name: string }).name)
  ).toEqual(['picked-one.txt', 'picked-two.json', 'drop-one.txt', 'drop-two.json']);

  const conversationComposerShell = page.locator('.composer-shell');
  const conversationComposer = page.getByRole('textbox', { name: '输入消息' });
  await conversationComposer.fill('请检查附件。');
  await conversationComposerShell.evaluate((shell) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['composer'], 'composer-drop.txt', { type: 'text/plain' }));
    shell.dispatchEvent(
      new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: transfer })
    );
  });
  await expect(conversationComposerShell).toHaveClass(/composer-drop-target/);
  await conversationComposerShell.evaluate((shell) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['composer'], 'composer-drop.txt', { type: 'text/plain' }));
    shell.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer })
    );
  });
  await expect(conversationComposerShell).not.toHaveClass(/composer-drop-target/);
  const droppedAttachmentConfirmation = page.getByRole('dialog', {
    name: '上传拖放的文件？'
  });
  await expect(droppedAttachmentConfirmation).toContainText(
    '将上传 1 个文件并附加到当前消息，不会自动发送。'
  );
  await expect(page.locator('.conversation-attachments')).toHaveCount(0);
  await droppedAttachmentConfirmation.getByRole('button', { name: '上传', exact: true }).click();
  await expect(page.locator('.conversation-attachments')).toContainText('composer-drop.txt');
  await expect.poll(() => temporaryUploads.size).toBe(1);
  await expect(filesPane).not.toContainText('composer-drop.txt');
  if (browserName !== 'firefox') {
    await conversationComposer.evaluate((editor) => {
      const clipboardData = new DataTransfer();
      const canvas = document.createElement('canvas');
      const png = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]!), (ch) =>
        ch.charCodeAt(0)
      );
      clipboardData.items.add(new File([png], 'pasted-image.png', { type: 'image/png' }));
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData
      });
      editor.dispatchEvent(event);
      if (!event.defaultPrevented) throw new Error('Composer did not take clipboard image');
    });
    await expect(page.locator('.conversation-attachments')).toContainText('pasted-image-1.png');
    const thumbnail = page.locator('.conversation-attachments .composer-attachment-preview');
    await expect(thumbnail.locator('img')).toHaveCSS('width', '30px');
    await thumbnail.focus();
    await thumbnail.press('Enter');
    const preview = page.getByRole('dialog', { name: 'pasted-image-1.png' });
    await expect(preview).toBeVisible();
    const download = page.waitForEvent('download');
    await preview.getByRole('button', { name: '下载文件' }).click();
    expect((await download).suggestedFilename()).toBe('pasted-image-1.png');
    await page.keyboard.press('Escape');
    await expect(preview).toBeHidden();
    await expect(thumbnail).toBeFocused();
  }
  await page.getByRole('button', { name: '移除附件“composer-drop.txt”' }).click();
  if (browserName !== 'firefox')
    await page.getByRole('button', { name: '移除附件“pasted-image-1.png”' }).click();
  await expect(page.locator('.conversation-attachments')).toHaveCount(0);
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await projectedFile.click();
  await expect
    .poll(
      () =>
        fileRequests.filter(
          (request) =>
            request.method === 'POST' &&
            new URL(request.url).pathname.endsWith('/files/file-1/stream-ticket')
        ).length
    )
    .toBe(1);
  expect([...hostedReadTickets.values()]).toEqual([{ offset: 0, length: 6 }]);
  const filePreview = page.getByRole('dialog', { name: 'files/result.txt 文件预览' });
  await expect(filePreview.locator('.cm-content')).toContainText('result');
  const downloadEvent = page.waitForEvent('download');
  await filePreview.getByRole('button', { name: '下载文件' }).click();
  expect((await downloadEvent).suggestedFilename()).toBe('result.txt');
  await filePreview.getByRole('button', { name: '关闭此对话框', exact: true }).click();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await page.getByRole('link', { name: '查看结果文件' }).click();
  const linkedPreview = page.getByRole('dialog', { name: '/workspace/files/result.txt 文件预览' });
  await expect(linkedPreview.locator('.cm-content')).toContainText('result');
  await linkedPreview.getByRole('button', { name: '关闭此对话框', exact: true }).click();
  await expect(linkedPreview).toBeHidden();
  await expect(latestButton).toBeVisible();
  await latestButton.click();
  await expect(latestButton).toBeHidden();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);
  await page.getByRole('button', { name: '删除文件“result.txt”' }).click();
  const deleteDialog = page.locator('.mar-message-box');
  await expect(deleteDialog).toContainText('文件“result.txt”将被永久删除，无法恢复。');
  await deleteDialog.getByRole('button', { name: '删除文件', exact: true }).click();
  await expect(deleteDialog).toBeHidden();
  await expect(projectedFile).toHaveCount(0);
  const deletionFeedback = page
    .locator('.mar-feedback-stack')
    .getByRole('status')
    .filter({ hasText: '已删除“result.txt”。' });
  await deletionFeedback.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(deletionFeedback).toBeHidden();
  await expect(
    page.locator('.conversation-files').getByRole('button', { name: /^drop-one\.txt/u })
  ).toBeVisible();
  expect(
    fileRequests.find(
      (request) =>
        request.method === 'DELETE' && new URL(request.url).pathname.endsWith('/files/file-1')
    )?.body
  ).toBe(JSON.stringify({ expectedRevision: 'rev-1' }));
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await page
    .getByPlaceholder('输入 @ 提及文件或文件夹、$ 引用密钥，向 MAR Agent 提问…')
    .fill('继续检查测试结果。');
  await expect(page.getByRole('button', { name: '选择环境', exact: true })).toContainText(
    '代码审查'
  );
  await page
    .getByPlaceholder('输入 @ 提及文件或文件夹、$ 引用密钥，向 MAR Agent 提问…')
    .press('Control+Enter');

  await expect
    .poll(() => writes.find((entry) => entry.url.endsWith('/messages'))?.body)
    .toBeTruthy();
  const message = JSON.parse(
    writes.find((entry) => entry.url.endsWith('/messages'))?.body ?? '{}'
  ) as Record<string, unknown>;
  expect(message).toMatchObject({
    prompt: '继续检查测试结果。',
    attachmentIds: [],
    modelId: 'model-1',
    deliveryIntent: 'REPLACE_CURRENT'
  });
  expect(message).not.toHaveProperty('runner');
  expect(message).not.toHaveProperty('access');
  expect(message).not.toHaveProperty('command');
  await replaceActiveConversationMessage(page, writes);
  expect(watchRequests).toHaveLength(1);
  expect(watchRequests[0]).toMatchObject({
    mode: 'initial',
    workbenchConnectionId: 'mock-workbench-connection'
  });
  const activeWorkbenchSockets = await page.evaluate(() =>
    (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          instances: readonly { readonly readyState: number; readonly url: string }[];
        };
      }
    ).__consoleMockWorkbenchWebSocket.instances.filter(
      (socket) => socket.readyState === WebSocket.OPEN && socket.url.includes('/api/workbench/live')
    )
  );
  expect(activeWorkbenchSockets).toHaveLength(1);
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.mouse.move(389, 843);
  await expect(page.getByRole('alert')).toHaveCount(0);
  const mobileStrip = page.locator('.workspace-tab-strip-body');
  const [mobileHeaderBox, mobileBreadcrumbBox] = await Promise.all([
    mobileStrip.boundingBox(),
    mobileStrip.locator('[data-type=chat].active').boundingBox()
  ]);
  const hostedMobileHeaderHeight = mobileHeaderBox?.height;
  const mobileComposer = page.locator('textarea.composer-input');
  await expect(mobileComposer).toHaveCSS('font-size', '14px');
  expect(
    await mobileComposer.evaluate((field) => getComputedStyle(field, '::placeholder').fontSize)
  ).toBe('14px');
  expect(mobileBreadcrumbBox!.height).toBeLessThanOrEqual(hostedMobileHeaderHeight!);
  await expect(mobileStrip.locator('.workbench-tree-toggle')).toHaveAttribute(
    'aria-expanded',
    'false'
  );
  await selectMobileMode(page, '设置');
  await expect(page.locator('.workspace-tree')).toBeVisible();
  await expect(workbenchHeader.locator('.breadcrumb')).toBeVisible();
  await selectMobileMode(page, '工作');
  await expect(history).toBeHidden();
  await mobileStrip.locator('[data-type=chat] [role=tab]').click();
  await selectMobileMode(page, '工作');
  await expect(history).toBeVisible();
  await expect(page.locator('.history-search-row .directory-refresh-button')).toBeEnabled();
  await expect(history).toBeVisible();
  await selectMobileMode(page, '工作');
  const standardDrawer = page.locator('.workspace-tree');
  const standardScrim = page.locator('.sidebar-scrim');
  await expect(standardDrawer).toBeHidden();
  await selectMobileMode(page, '工作');
  await expect(standardDrawer).toBeVisible();
  await page.getByRole('radio', { name: '工作区', exact: true }).check();
  await standardDrawer.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  await expect(standardDrawer).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  await expect(standardScrim).toBeVisible();
  const standardDrawerStyle = await standardDrawer.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      width: bounds.width,
      top: bounds.top,
      bottom: bounds.bottom,
      borderRightWidth: style.borderRightWidth,
      borderRightColor: style.borderRightColor,
      boxShadow: style.boxShadow,
      transform: style.transform,
      transitionDuration: style.transitionDuration.split(',')[0]?.trim()
    };
  });
  const standardScrimStyle = await standardScrim.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      position: style.position,
      top: bounds.top,
      bottom: bounds.bottom,
      backgroundColor: style.backgroundColor
    };
  });
  await selectMobileMode(page, '工作');
  await expect(history).toBeHidden();
  await selectMobileMode(page, '工作');
  await page.getByRole('radio', { name: '对话', exact: true }).check();
  await expect(history).toBeVisible();
  const chatDrawer = page.locator('.workspace-tree');
  await chatDrawer.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  await expect(chatDrawer).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  const hostedScrim = page.locator('.sidebar-scrim');
  await expect(hostedScrim).toBeVisible();
  const hostedDrawerStyle = await chatDrawer.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      width: bounds.width,
      top: bounds.top,
      bottom: bounds.bottom,
      borderRightWidth: style.borderRightWidth,
      borderRightColor: style.borderRightColor,
      boxShadow: style.boxShadow,
      transform: style.transform,
      transitionDuration: style.transitionDuration.split(',')[0]?.trim()
    };
  });
  const hostedScrimStyle = await hostedScrim.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      position: style.position,
      top: bounds.top,
      bottom: bounds.bottom,
      backgroundColor: style.backgroundColor
    };
  });
  expect(hostedDrawerStyle).toEqual(standardDrawerStyle);
  expect(hostedScrimStyle).toEqual(standardScrimStyle);
  await captureHostedThemes('mobile');
  const initialHostedScrimBox = await hostedScrim.boundingBox();
  expect(initialHostedScrimBox).not.toBeNull();
  await page.mouse.click(
    initialHostedScrimBox!.x + initialHostedScrimBox!.width - 8,
    initialHostedScrimBox!.y + 100
  );
  await expect(history).toBeHidden();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);
  await emitMockConversationEvent(page, {
    conversationId: conversation.id,
    kind: 'runtime',
    runtimeEvent: {
      kind: 'ITEM',
      executionId: 'run-1',
      turnId: 'turn-1',
      sequence: 5,
      createdAt: Date.UTC(2026, 8, 1, 1, 35),
      payload: {
        item: {
          itemId: 'assistant-mobile-following',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: {
            text: '移动端实时新增内容同样保持底部跟随。',
            format: 'markdown',
            model: 'model-1'
          }
        }
      }
    }
  });
  await expect(
    page.getByText('移动端实时新增内容同样保持底部跟随。', { exact: true })
  ).toBeVisible();
  await expect
    .poll(() =>
      conversationScroll.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight
      )
    )
    .toBeLessThanOrEqual(28);
  await expect(history).toBeHidden();
  await expect(chatDrawer).toBeHidden();
  await expect(page.locator('.conversation-main')).toHaveCSS('width', '390px');
  await page.mouse.move(389, 843);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await selectMobileMode(page, '工作');
  await expect(history).toBeVisible();
  await expect
    .poll(() => chatDrawer.evaluate((element) => Math.abs(element.getBoundingClientRect().left)))
    .toBeLessThanOrEqual(1);
  await expect(chatDrawer).toHaveCSS('pointer-events', 'auto');
  await expect(hostedScrim).toBeVisible();
  const historyScrimBox = await hostedScrim.boundingBox();
  expect(historyScrimBox).not.toBeNull();
  await page.mouse.click(historyScrimBox!.x + historyScrimBox!.width - 8, historyScrimBox!.y + 100);
  await expect(history).toBeHidden();
  await expect
    .poll(() => chatDrawer.evaluate((element) => element.getBoundingClientRect().right))
    .toBeLessThanOrEqual(0);
  await expect(page.locator('.conversation-main')).toHaveCSS('width', '390px');

  await selectMobileMode(page, '工作');
  await expect(history).toBeVisible();
  await historyRows[0].click();
  await expect(history).toBeHidden();

  const mobileFilesButton = page.locator('.chat-main-title [aria-controls="conversation-aside"]');
  await expect(mobileFilesButton).toHaveCSS('box-shadow', 'none');
  await mobileFilesButton.click();
  await expect(mobileFilesButton).toHaveAttribute('aria-expanded', 'true');
  const mobileFiles = page.locator('#conversation-aside');
  await expect(mobileFiles).toBeVisible();
  await expect(mobileFiles).toHaveCSS('width', '390px');
  await expect(mobileFiles).toHaveCSS('pointer-events', 'auto');
  await expect(hostedScrim).toBeHidden();
  await mobileFiles.locator('.workbench-aside-back').click();
  await expect(mobileFiles).toBeHidden();
  await expect(mobileFilesButton).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('combobox', { name: '模型与思考强度' })).toBeVisible();
  await expect(page.getByText('MAR Agent · Full Access', { exact: true })).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: '展开侧栏' }).click();
  await historyCreateButton.click();
  await expect(breadcrumb).toContainText('新建对话');
  await expect(page.getByRole('dialog', { name: '新建对话' })).toHaveCount(0);
  const templateSelect = page.locator('.conversation-template-trigger');
  await expect(templateSelect).toBeVisible();
  await expect(page.getByRole('button', { name: '选择环境', exact: true })).toBeVisible();
  await expect(page.locator('.create-conversation-button')).toHaveCount(0);
  await expect(page.locator('.conversation-send-button')).toBeDisabled();
  await expect(page.locator('.files-draft-empty')).toBeVisible();
  await expect(page.locator('.files-drop-target')).toHaveCount(0);
  await templateSelect.click();
  await expect.poll(() => templateDirectoryRequests).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole('menuitem', { name: '战略调研', exact: true })).toBeVisible();
  await page.getByRole('menuitem', { name: '战略调研', exact: true }).click();
  await expect(templateSelect).toContainText('战略调研');
  await expect(page.locator('.conversation-model-slot .mar-ui-select__trigger')).toContainText(
    'Model One'
  );

  const selectedConversationRow = history.getByRole('button', {
    name: '审查发布变更',
    exact: true
  });
  await selectedConversationRow.click();
  await expect(breadcrumb).toContainText('审查发布变更');
  await selectedConversationRow.hover();
  await history.getByRole('button', { name: '“审查发布变更”的更多操作', exact: true }).click();
  await page.getByRole('menu').last().getByRole('menuitem', { name: '删除', exact: true }).click();
  const deleteConversationDialog = page.locator('.mar-message-box');
  await expect(deleteConversationDialog).toContainText(
    '对话“审查发布变更”将被永久删除，无法恢复。'
  );
  await deleteConversationDialog.getByRole('button', { name: '删除', exact: true }).click();
  const conversationDeletionFeedback = page
    .locator('.mar-feedback-stack')
    .getByRole('status')
    .filter({ hasText: '对话已永久删除。' });
  await expect(conversationDeletionFeedback).toBeVisible();
  await conversationDeletionFeedback
    .getByRole('button', { name: '关闭', exact: true })
    .press('Enter');
  await expect(conversationDeletionFeedback).toBeHidden();
  await expect(selectedConversationRow).toHaveCount(0);
  await expect(historyRows[1]).toBeVisible();
  await expect(history.locator('[aria-current="page"]')).toHaveCount(0);
  await expect(workbenchHeader.locator('[data-type=chat].active')).toContainText('新建对话');
  await expect(page.getByRole('menuitem', { name: '恢复', exact: true })).toHaveCount(0);
  expect(deletedConversationRequests).toEqual([
    {
      method: 'DELETE',
      url: expect.stringMatching(/\/api\/nodes\/node-1\/conversations\/conversation-1$/u),
      body: '{}'
    }
  ]);
  directoryConversations = [];
  await page.route(/\/api\/resources(?:\?.*)?$/u, (route) =>
    json(route, {
      nodes: [],
      workspaces: [],
      ...(new URL(route.request().url()).searchParams.has('page')
        ? { page: 1, pageSize: 20, total: 0, hasMore: false }
        : {})
    })
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.mouse.move(389, 843);
  await expect(page.getByRole('alert')).toHaveCount(0);
  for (const menu of ['工作', '管理', '设置']) {
    await selectMobileMode(page, menu);
    await expect(page.locator('.workspace-tree')).toBeVisible();
    await selectMobileMode(page, '工作');
    await expect(history).toBeHidden();
    await selectMobileMode(page, '工作');
    await page.getByRole('radio', { name: '对话' }).check();
    await expect(history.getByText('暂无项目', { exact: true })).toBeVisible();
    await page.locator('.history-search-row .directory-refresh-button').click();
    await expect(history.getByText('暂无对话', { exact: true })).toBeVisible();
    await expect(history).toBeVisible();
    await expect(page.locator('.sidebar-scrim')).toBeVisible();
  }
});

async function publishChatActivity(
  page: Page,
  activity: { status: string; version: number; updatedAt: number }
) {
  await page.evaluate(
    (message) => {
      const { instances, OPEN } = (
        window as unknown as {
          __consoleMockWorkbenchWebSocket: { instances: WebSocket[]; OPEN: number };
        }
      ).__consoleMockWorkbenchWebSocket;
      const socket = instances.find(
        (instance) => instance.url.includes('/api/workbench/live') && instance.readyState === OPEN
      );
      if (!socket) throw new Error('Mock Workbench socket is not active');
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    },
    {
      type: 'conversation.activity',
      nodeId: conversation.nodeId,
      conversationId: conversation.id,
      activity
    }
  );
}

test('Running hosted chats synchronize automatic titles before interruption and use Rollback to restore input', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    writes,
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.55'
  );
  const retainedTurn = {
    id: 'turn-retained',
    sessionId: conversation.sessionId,
    runId: 'run-retained',
    userItemId: null,
    status: 'SUCCEEDED',
    model: 'model-1',
    effort: 'high',
    access: 'full-access',
    rewind: { before: null, after: 'turn-retained' },
    items: [
      {
        id: 'retained-assistant',
        sessionId: conversation.sessionId,
        turnId: 'turn-retained',
        runId: 'run-retained',
        parentItemId: null,
        sourceSequence: 1,
        revision: 1,
        status: 'COMPLETED',
        startedAt: 1,
        completedAt: 2,
        kind: 'assistant_message',
        payload: {
          text: '这段历史会被保留。',
          format: 'markdown',
          model: 'model-1'
        }
      }
    ],
    startedAt: 1,
    completedAt: 2
  } as const;
  const targetTurn = {
    id: 'turn-rollback',
    sessionId: conversation.sessionId,
    runId: 'run-rollback',
    userItemId: 'rollback-user',
    status: 'SUCCEEDED',
    model: 'model-1',
    effort: 'high',
    access: 'full-access',
    rewind: { before: 'turn-retained', after: 'turn-rollback' },
    items: [
      {
        id: 'rollback-user',
        sessionId: conversation.sessionId,
        turnId: 'turn-rollback',
        runId: 'run-rollback',
        parentItemId: null,
        sourceSequence: 2,
        revision: 1,
        status: 'COMPLETED',
        startedAt: 3,
        completedAt: 3,
        kind: 'user_message',
        payload: {
          clientMessageId: 'message-rollback',
          text: '请重新执行托管检查',
          contexts: [],
          delivery: 'ACCEPTED'
        }
      },
      {
        id: 'rollback-assistant',
        sessionId: conversation.sessionId,
        turnId: 'turn-rollback',
        runId: 'run-rollback',
        parentItemId: null,
        sourceSequence: 3,
        revision: 1,
        status: 'COMPLETED',
        startedAt: 3,
        completedAt: 4,
        kind: 'assistant_message',
        payload: {
          text: '这段回复会被回滚。',
          format: 'markdown',
          model: 'model-1'
        }
      }
    ],
    startedAt: 3,
    completedAt: 4
  } as const;
  const activeRun = {
    id: targetTurn.runId,
    status: 'RUNNING',
    startedAt: targetTurn.startedAt,
    completedAt: null
  } as const;
  const generatedTitle = {
    ...conversation,
    title: '托管检查的自动标题',
    updatedAt: conversation.updatedAt + 1
  } as const;
  const idleConversation = {
    ...generatedTitle,
    activity: { status: 'IDLE', version: 2, updatedAt: 4 }
  } as const;
  const initialSnapshot = {
    ...snapshot,
    conversation: {
      ...conversation,
      title: '首轮用户输入的临时标题',
      activity: { status: 'RUNNING' as const, version: 1, updatedAt: 3 }
    },
    run: activeRun,
    nodeAppVersion: '0.9.55',
    turns: [retainedTurn, targetTurn],
    historyNextCursor: null,
    snapshotSequence: 1
  };
  const rolledBackSnapshot = {
    ...initialSnapshot,
    conversation: idleConversation,
    run: null,
    turns: [retainedTurn],
    snapshotSequence: 2
  };
  let rollbackBody: Record<string, unknown> | undefined;
  const watchRequests: Array<Record<string, unknown>> = [];

  await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
    json(route, makeConversationDirectoryPage([initialSnapshot.conversation]))
  );
  await page.route('**/api/conversation-templates', (route) =>
    json(route, { templates: [snapshot.template] })
  );
  await page.route('**/api/nodes/node-1/conversation-templates/template-1/model-options', (route) =>
    json(route, { models: snapshot.models, defaultModelId: 'model-1' })
  );
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/watch$/, (route) => {
    watchRequests.push(route.request().postDataJSON() as Record<string, unknown>);
    return fulfillMockConversationWatch(page, route, conversation.id, initialSnapshot);
  });
  await page.route(/\/api\/nodes\/node-1\/conversations\/conversation-1\/rollback$/, (route) => {
    rollbackBody = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
    return json(route, rolledBackSnapshot);
  });

  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();

  const breadcrumb = page.locator('[data-type=chat].active');
  const history = page.locator('.conversation-history .history-list');
  await expect(breadcrumb).toContainText('首轮用户输入的临时标题');
  const historyRow = history.locator('button[aria-current="page"]');
  await expect(historyRow).toContainText('首轮用户输入的临时标题');
  const userMessage = page.locator('.conversation-item.user_message', {
    hasText: '请重新执行托管检查'
  });
  await expect(userMessage).toBeVisible();
  await expect(userMessage.getByRole('button', { name: '从此消息之前创建会话分支' })).toHaveCount(
    0
  );
  const rollbackButton = userMessage.getByRole('button', {
    name: '永久删除此用户消息及其后的对话记录'
  });
  await expect(rollbackButton).toHaveCount(0);
  expect(rollbackBody).toBeUndefined();
  await emitMockConversationEvent(page, {
    kind: 'conversation',
    conversationId: conversation.id,
    conversation: { ...generatedTitle, activity: initialSnapshot.conversation.activity }
  });
  await expect(breadcrumb).toContainText(generatedTitle.title);
  await expect(historyRow).toContainText(generatedTitle.title);
  await expect(historyRow).toHaveAccessibleDescription('运行中');
  await expect(breadcrumb.locator('.workspace-tab-running')).toBeVisible();
  await expect(rollbackButton).toHaveCount(0);
  await emitMockConversationEvent(page, {
    kind: 'run',
    conversationId: conversation.id,
    run: { ...activeRun, status: 'INTERRUPTED', completedAt: 4 }
  });
  await publishChatActivity(page, idleConversation.activity);
  await expect(breadcrumb.locator('.workspace-tab-running')).toHaveCount(0);
  expect(watchRequests.filter((request) => request['mode'] === 'initial')).toHaveLength(1);
  await expect(rollbackButton).toBeVisible();
  const composer = page.getByPlaceholder('输入 @ 提及文件或文件夹、$ 引用密钥，向 MAR Agent 提问…');
  await composer.fill('未发送草稿');

  await rollbackButton.click();
  const cancelled = page.locator('.mar-message-box');
  await expect(cancelled).toContainText('这条消息及之后的全部对话记录将被永久删除，无法恢复。');
  await cancelled.getByRole('button', { name: '取消', exact: true }).click();
  await expect(userMessage).toBeVisible();
  await expect(composer).toHaveValue('未发送草稿');
  expect(rollbackBody).toBeUndefined();

  await rollbackButton.click();
  const confirmed = page.locator('.mar-message-box');
  await confirmed.getByRole('button', { name: '回滚', exact: true }).click();

  await expect(page.getByText('请重新执行托管检查', { exact: true })).toHaveCount(0);
  await expect(page.getByText('这段回复会被回滚。', { exact: true })).toHaveCount(0);
  await expect(page.getByText('这段历史会被保留。', { exact: true })).toBeVisible();
  await expect(composer).toHaveValue('请重新执行托管检查');
  await expect(composer).toBeFocused();
  await expect(breadcrumb).toContainText(generatedTitle.title);
  await expect(historyRow).toContainText(generatedTitle.title);
  expect(rollbackBody).toEqual({
    turnId: 'turn-rollback',
    boundary: 'turn-retained',
    itemId: 'rollback-user'
  });

  const branch = {
    ...rolledBackSnapshot,
    files: [],
    conversation: {
      ...idleConversation,
      id: 'branch-1',
      sessionId: 'session-branch',
      title: '托管检查的自动标题 (Copy 1)',
      pinnedAt: null
    },
    turns: [
      {
        ...retainedTurn,
        sessionId: 'session-branch',
        userItemId: 'retained-user',
        completedAt: 20003,
        items: [
          {
            ...targetTurn.items[0],
            id: 'retained-user',
            sessionId: 'session-branch',
            turnId: retainedTurn.id,
            runId: retainedTurn.runId,
            payload: { ...targetTurn.items[0].payload, text: '请检查第一份报告' }
          },
          ...retainedTurn.items.map((item) => ({
            ...item,
            startedAt: conversation.createdAt,
            completedAt: conversation.createdAt,
            sessionId: 'session-branch'
          })),
          {
            ...retainedTurn.items[0],
            sessionId: 'session-branch',
            id: 'fork-marker',
            kind: 'fork_boundary',
            payload: {}
          }
        ]
      }
    ]
  };
  let body: unknown;
  await page.route('**/api/nodes/node-1/conversations', (route) => {
    body = route.request().postDataJSON();
    return json(route, branch);
  });
  await page.route('**/api/nodes/node-1/conversations/branch-1/watch', (route) =>
    fulfillMockConversationWatch(page, route, 'branch-1', branch)
  );
  const fork = page.getByRole('button', { name: '从此轮结束处创建会话分支' });
  await composer.fill('保留我的草稿');
  await fork.click();
  await page
    .locator('.mar-message-box')
    .getByRole('button', { name: '创建分支', exact: true })
    .click();
  await expect(page.getByText('已从原对话创建分支', { exact: true })).toBeVisible();
  await expect(page.locator('.conversation-run-duration, .conversation-fork-marker')).toHaveText([
    /20s/u,
    '已从原对话创建分支'
  ]);
  await expect(breadcrumb).toContainText(branch.conversation.title);
  expect(body).toMatchObject({
    templateId: 'template-1',
    modelId: 'model-1',
    fork: { conversationId: conversation.id, turnId: retainedTurn.id, itemId: 'retained-assistant' }
  });
  await expect(composer).toHaveValue('');
  await page.screenshot({
    animations: 'disabled',
    path: test.info().outputPath('fork-desktop.png')
  });
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.getByText('已从原对话创建分支', { exact: true })).toBeInViewport();
  await expect(page.locator('.sidebar-scrim')).not.toBeVisible();
  await page.screenshot({
    animations: 'disabled',
    path: test.info().outputPath('fork-mobile.png')
  });

  // A branch before the very first input has a boundary but no inherited message.
  const empty = {
    ...branch,
    conversation: {
      ...branch.conversation,
      id: 'branch-2',
      sessionId: 'session-blank',
      title: '托管检查的自动标题 (Copy 2)'
    },
    turns: [
      {
        id: 'fork-origin',
        sessionId: 'session-blank',
        runId: null,
        userItemId: null,
        status: 'SUCCEEDED',
        startedAt: null,
        completedAt: null,
        model: null,
        effort: null,
        access: null,
        items: [
          {
            ...branch.turns[0]!.items.at(-1)!,
            turnId: 'fork-origin',
            sessionId: 'session-blank',
            runId: null,
            startedAt: null,
            completedAt: null
          }
        ]
      }
    ]
  };
  await page.route('**/api/nodes/node-1/conversations', (route) => {
    body = route.request().postDataJSON();
    return json(route, empty);
  });
  await page.route('**/api/nodes/node-1/conversations/branch-2/watch', (route) =>
    fulfillMockConversationWatch(page, route, 'branch-2', empty)
  );
  await page.getByRole('button', { name: '从此消息之前创建会话分支' }).click();
  await expect(page.locator('.mar-message-box')).not.toContainText('放入输入框');
  await page
    .locator('.mar-message-box')
    .getByRole('button', { name: '创建分支', exact: true })
    .click();
  await expect(composer).toHaveValue('');
  expect(body).toMatchObject({
    fork: { conversationId: 'branch-1', turnId: retainedTurn.id, itemId: 'retained-user' }
  });
  await expect(page.getByText('已从原对话创建分支', { exact: true })).toBeVisible();
  await expect(page.getByText('这段历史会被保留。', { exact: true })).toHaveCount(0);
  await page.locator('[data-tab-id="chat/node-1/conversation-1"] [role=tab]').click();
  await expect(composer).toHaveValue('保留我的草稿');
});
for (const mobile of [false, true])
  test(`Mixed Chat tabs with independent drafts and files (${mobile ? 'phone' : 'desktop'})`, async ({
    page
  }) => {
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    const errors: Error[] = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.route('**/api/oauth/providers', (route) => json(route, { providers: [] }));
    const shot = async (name: string) => {
      if (process.env.SHOTS) {
        await page.mouse.move(1, 1);
        await page.screenshot({
          path: process.env.SHOTS + '/' + (mobile ? 'phone' : 'desktop') + '-' + name + '.png',
          animations: 'disabled'
        });
      }
    };
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    const source = mobile ? undefined : await previewFiles(page);
    const chatSnapshot = {
      ...snapshot,
      browser: { apiVersion: 1, nodeGeneration: 'hosted-browser', ice: false },
      files: [...snapshot.files, ...(source?.projections ?? [])],
      turns: snapshot.turns.map((turn) => ({
        ...turn,
        items: turn.items.map((item) =>
          source && item.id === 'assistant-long'
            ? {
                ...item,
                payload: {
                  ...item.payload,
                  text: '[Report](/workspace/files/two.htm)\n\n' + item.payload.text
                }
              }
            : item
        )
      }))
    };
    const second = {
      ...conversation,
      id: 'conversation-2',
      sessionId: 'session-2',
      title: '需求讨论',
      pinnedAt: null
    };
    await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
      json(route, makeConversationDirectoryPage([conversation, second]))
    );
    await page.route('**/api/conversation-templates', (route) =>
      json(route, { templates: [snapshot.template] })
    );
    await page.route(
      '**/api/nodes/node-1/conversation-templates/template-1/model-options',
      (route) => json(route, { models: snapshot.models, defaultModelId: 'model-1' })
    );
    // Exceed the initial tail budget on desktop and the virtual window threshold on mobile.
    const older = {
      ...snapshot.turns[0],
      id: 'older',
      items: Array.from({ length: mobile ? 120 : 50 }, (_, i) => ({
        ...snapshot.turns[0]!.items[1],
        id: 'older-' + i,
        turnId: 'older',
        sourceSequence: i + 1,
        payload: { model: 'model-1', text: 'Earlier reply #' + i, format: 'markdown' }
      }))
    };
    await page.route(
      '**/api/nodes/node-1/conversations/conversation-1/history?limit=3&cursor=hosted-history-older',
      (route) => json(route, { turns: [older], nextCursor: null })
    );
    for (const item of makeConversationDirectoryPage([conversation, second]).items)
      await page.route('**/api/conversations/node-1/' + item.id, (route) =>
        json(route, { conversation: item, project: null })
      );
    const stops: string[] = [];
    const starts: string[] = [];
    for (const item of [conversation, second])
      await page.route('**/api/nodes/node-1/conversations/' + item.id + '/watch', async (route) => {
        if (route.request().method() === 'DELETE') {
          stops.push(item.id);
          return json(route, {});
        }
        starts.push(item.id);
        await fulfillMockConversationWatch(
          page,
          route,
          item.id,
          item === conversation
            ? chatSnapshot
            : { ...snapshot, conversation: item, turns: [], files: [] }
        );
      });
    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    const menu = async () => {
      if (mobile) await selectMobileMode(page, '工作');
      else if (!(await page.locator('.work-directory-switch').isVisible()))
        await page.getByRole('button', { name: '工作', exact: true }).click();
    };
    await menu();
    const tree = page.locator('.workspace-tree');
    await tree.getByRole('button', { name: /node-1/ }).click();
    await expect(tree.getByRole('button', { name: 'project' })).toBeVisible();
    const filterAppearance = (selector: string) =>
      page.locator(selector).evaluate((control) => {
        const input = control.querySelector('input')!;
        const placeholder = getComputedStyle(input, '::placeholder');
        const origin = document.querySelector('.work-directory-switch')!.getBoundingClientRect();
        const box = control.getBoundingClientRect();
        return {
          width: box.width,
          left: box.left - origin.left,
          top: box.top - origin.bottom,
          height: box.height,
          font: getComputedStyle(input).font,
          placeholderFont: placeholder.font,
          color: placeholder.color,
          opacity: placeholder.opacity,
          spacing: placeholder.letterSpacing
        };
      });
    for (const icon of ['workspace', 'conversation']) {
      await expect(page.locator(`.work-directory-switch [data-mar-icon=${icon}]`)).toBeVisible();
    }
    const treeFilter = await filterAppearance('.workspace-tree-filter .mar-ui-input');
    await shot('workspace');
    await tree.getByRole('button', { name: 'project' }).click();
    const workspace = page.locator('.workspace-tab').filter({ hasText: 'project' });
    await expect(workspace).toBeVisible();
    await menu();
    await page.locator('.work-directory-switch').getByRole('radio', { name: '对话' }).check();
    const history = page.locator('#conversation-pane-history');
    const row = (title: string) => history.getByRole('button', { name: title, exact: true });
    await expect(row(conversation.title)).toBeVisible();
    expect(await filterAppearance('.history-search-row .mar-ui-input')).toEqual(treeFilter);
    await shot('directory');
    expect(starts).toEqual([]);
    if (mobile) await row(conversation.title).focus();
    else await row(conversation.title).hover();
    const more = history.getByRole('button', {
      name: `“${conversation.title}”的更多操作`,
      exact: true
    });
    await more.click();
    const historyActions = page.getByRole('menu');
    for (const name of ['取消置顶', '上移', '下移', '移动到项目', '删除']) {
      await expect(historyActions.getByRole('menuitem', { name, exact: true })).toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(historyActions).toHaveCount(0);
    await expect(more).toBeFocused();
    await row(conversation.title).click();
    const tab = page.locator('[data-type=chat]').filter({ hasText: conversation.title });
    await expect(page.locator('.workspace-tab').first()).toContainText(conversation.title);
    await expect(page.locator('.workspace-tab').last()).toContainText('project');
    await expect(
      tab.locator('.workspace-tab-content > span [data-mar-icon=conversation]')
    ).toBeVisible();
    await expect(tab.locator('.workspace-tab-node svg')).toHaveCount(0);
    await expect(tab.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await expect(tab).toContainText(conversation.title);
    await expect(page.locator('.conversation-timeline-scroll')).toBeVisible();
    const text = page
      .locator('.conversation-main')
      .getByPlaceholder('输入 @ 提及文件或文件夹、$ 引用密钥，向 MAR Agent 提问…');
    await expect(text).toBeEnabled();
    const header = page.locator('.chat-main-title');
    const titleButton = header.locator('.conversation-title-button');
    await expect(header).toHaveCSS('border-bottom-width', '0px');
    await expect(titleButton).toHaveAccessibleName(conversation.title);
    await expect(titleButton.locator('svg')).toHaveCount(2);
    await titleButton.click();
    const actions = page.getByRole('menu');
    await expect(actions.getByRole('menuitem')).toHaveText([
      '设为个人助理',
      '对话自动化',
      '编辑标题',
      '允许调试工作台'
    ]);
    await shot('title-menu');
    await page.keyboard.press('Escape');
    await expect(actions).toHaveCount(0);
    await expect(titleButton).toBeFocused();
    await page.route('**/api/auth/preferences/browser-use', (r) => json(r, { enabled: true }));
    await page.route('**/api/auth/preferences/browser-settings', (r) =>
      json(r, { cacheCleanupDays: 30 })
    );
    const contextBack = page.getByRole('button', { name: '返回来源', exact: true });
    await page.route(/\/api\/automations(?:\?.*)?$/, (route) =>
      json(route, { items: [], nodes: [], unavailableNodeIds: [], page: 1, pageSize: 20, total: 0 })
    );
    await text.fill('临时检查前的草稿');
    await titleButton.click();
    await actions.getByRole('menuitem', { name: '对话自动化', exact: true }).click();
    await expect(page).toHaveURL(/view=automations/);
    await expect(contextBack).toBeVisible();
    await expect(page.locator('.workbench-header h1')).toHaveText('对话自动化');
    await expect.poll(() => stops).toEqual([conversation.id]);
    expect(starts).toEqual([conversation.id]);
    if (mobile) await page.goBack();
    else await contextBack.click();
    await expect(tab.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await expect(text).toHaveValue('临时检查前的草稿');
    await expect.poll(() => starts).toEqual([conversation.id, conversation.id]);
    await text.fill('');
    await titleButton.press('Enter');
    await actions.getByRole('menuitem', { name: '编辑标题', exact: true }).click();
    const prompt = page.locator('.mar-message-box');
    await expect(prompt.locator('input')).toHaveValue(conversation.title);
    await prompt.getByRole('button', { name: '取消' }).click();
    await expect(header.getByRole('button', { name: /更多操作/ })).toHaveCount(0);
    const toggle = page.locator('.chat-main-title [aria-controls="conversation-aside"]');
    if (mobile) await toggle.click();
    const aside = page.locator('#conversation-aside');
    const browserMenu = aside.getByRole('button', { name: '添加辅助面标签页' });
    if (mobile) await aside.locator('.workbench-aside-back').click();
    else await toggle.click();
    await expect(aside).toHaveCount(0);
    await emitMockConversationEvent(page, {
      kind: 'browser-present',
      conversationId: conversation.id,
      userId: 1
    });
    await expect(aside.locator('.node-browser')).toBeVisible();
    if (!mobile) await expect(aside).toHaveCSS('width', '640px');
    if (!mobile) await checkBrowserAsideBudget(page, aside, page.locator('.conversation-main'));
    await aside.getByRole('tab', { name: /文件/ }).click();
    await expect(aside.locator('.node-browser')).toHaveCount(0);
    await emitMockConversationEvent(page, {
      kind: 'browser-present',
      conversationId: conversation.id,
      userId: 1
    });
    await expect(aside.locator('.node-browser')).toBeVisible();
    if (!mobile) {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect.poll(() => aside.evaluate((el) => el.getAnimations().length)).toBe(0);
      await aside.evaluate((el) => {
        el.addEventListener('transitionrun', (event) => {
          if (event.target === el && (event as TransitionEvent).propertyName === 'width')
            el.setAttribute('data-width-motion', 'running');
        });
      });
    }
    const browserWidth = await aside.evaluate((el) => el.clientWidth);
    await aside
      .getByRole('button', { name: /^关闭\s*浏览器$/u })
      .first()
      .click();
    if (!mobile) {
      await expect(aside).toHaveAttribute('data-width-motion', 'running');
      await expect.poll(() => aside.evaluate((el) => el.getAnimations().length)).toBe(0);
      expect(await aside.evaluate((el) => el.clientWidth)).toBeLessThan(browserWidth);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(aside).toHaveCSS('transition-duration', '0s');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const chat = page.locator('.conversation-workspace');
      const contentWidth = () => chat.evaluate((element) => element.clientWidth);
      const viewport = page.viewportSize()!;
      const chromeWidth = viewport.width - (await contentWidth());
      const resizeChat = async (width: number) => {
        await page.setViewportSize({ ...viewport, width: chromeWidth + width });
        await expect.poll(contentWidth).toBe(width);
      };
      await resizeChat(635);
      await expect(browserMenu).toBeVisible();
      const back = aside.locator('.workbench-aside-back');
      await expect(back).toHaveCount(0);
      await resizeChat(634);
      await expect(aside).toHaveCount(0);
      await expect(toggle).toBeVisible();
      await toggle.press('Enter');
      await expect(aside).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(back).toBeFocused();
      await expect(back).toBeInViewport();
      await expect(aside).toHaveCSS('width', '634px');
      await expect(aside.locator('.workbench-aside-resize')).toBeHidden();
      await expect(page.locator('.conversation-main')).toHaveAttribute('inert', '');
      await back.click();
      await expect(aside).toHaveCount(0);
      await expect(toggle).toBeFocused();
      await toggle.click();
      await browserMenu.click();
      await page.getByRole('menuitem', { name: '浏览器', exact: true }).click();
      await expect(aside.locator('.node-browser')).toBeVisible();
      await aside.getByRole('tab', { name: /文件/ }).click();
      await back.click();
      await expect(aside).toHaveCount(0);
      await toggle.click();
      const browserTab = aside.getByRole('tab', { name: /浏览器/ });
      await expect(browserTab).toBeVisible();
      await browserTab.click();
      await expect(aside.locator('.node-browser')).toBeVisible();
      await back.click();
      await expect(aside).toHaveCount(0);
      await expect(toggle).toBeFocused();
      await toggle.press('Enter');
      await expect(browserTab).toHaveAttribute('aria-selected', 'true');
      await expect(aside.locator('.node-browser')).toBeVisible();
      await back.click();
      await expect(aside).toHaveCount(0);
      await resizeChat(635);
      await expect(browserMenu).toBeVisible();
      await expect(browserTab).toHaveAttribute('aria-selected', 'true');
      await expect(back).toHaveCount(0);
      // Opening the temporary overlay must not expand a previously collapsed split pane.
      await toggle.click();
      await expect(aside).toHaveCount(0);
      await resizeChat(634);
      await toggle.click();
      await expect(back).toBeVisible();
      await resizeChat(635);
      await expect(aside).toHaveCount(0);
      await toggle.click();
      await page.setViewportSize(viewport);
    }
    await browserMenu.click();
    const openBrowser = page.getByRole('menuitem', { name: '浏览器', exact: true });
    await expect(page.getByRole('menuitem')).toHaveText(['浏览器']);
    await page.keyboard.press('Escape');
    await expect(browserMenu).toBeFocused();
    await browserMenu.click();
    await openBrowser.click();
    await expect(aside.locator('.node-browser')).toBeVisible();
    await aside.getByRole('button', { name: '浏览器命令' }).click();
    await page.getByRole('menuitem', { name: '浏览器设置' }).click();
    await expect(page.getByRole('heading', { name: '浏览器设置' })).toBeVisible();
    await expect.poll(() => stops).toEqual([conversation.id, conversation.id]);
    expect(starts).toEqual([conversation.id, conversation.id]);
    if (mobile) await page.goBack();
    else await contextBack.click();
    await expect(aside.locator('.node-browser')).toBeVisible();
    await expect(tab.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await aside.getByRole('tab', { name: /文件/ }).click();
    await expect(aside.locator('.node-browser')).toHaveCount(0);
    await browserMenu.click();
    await openBrowser.click();
    await expect(aside.getByRole('tab', { name: /浏览器/ })).toHaveCount(1);
    await expect(aside.locator('.node-browser')).toBeVisible();
    await aside.getByRole('tab', { name: /文件/ }).click();
    if (mobile) await aside.locator('.workbench-aside-back').click();
    await text.fill('再核对一下变更清单');
    const files = page.locator('#conversation-pane-files');
    if (mobile) {
      await shot('chat');
      await toggle.click();
    }
    await expect(files).toBeVisible();
    await expect(files.getByText('result.txt', { exact: true })).toBeVisible();
    await shot('files');
    if (mobile) await page.locator('#conversation-aside .workbench-aside-back').click();
    else await toggle.click();
    await expect(files).toBeHidden();
    await shot('collapsed');
    const timeline = page.locator('.conversation-main .conversation-scroll');
    // Finish paging before measuring: removing the exhausted marker shifts the content.
    // Signal reader intent before scrolling so the Aside resize cannot restore bottom-following.
    await timeline.dispatchEvent('wheel', { deltaY: -100 });
    await timeline.evaluate((element) => {
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(timeline.locator('.conversation-history-control')).toHaveCount(0);
    await timeline.dispatchEvent('wheel', { deltaY: -100 });
    await timeline.evaluate((el) => {
      el.scrollTop = 50;
    });
    await expect.poll(() => timeline.evaluate((el) => el.scrollTop)).toBe(50);
    const reply = timeline.getByText('Earlier reply #3', { exact: true });
    const replyTop = () => reply.evaluate((el) => el.getBoundingClientRect().top);
    await expect(reply).toBeInViewport();
    const savedTop = await replyTop();
    const opens: string[] = [];
    const scope = conversationBrowserKey(conversation.id, conversation.templateId);
    await page.exposeFunction('recordChatBrowserOpen', (key: string) => opens.push(key));
    await page.evaluate(() => {
      const { __consoleMockWorkbenchWebSocket: Socket, recordChatBrowserOpen } =
        window as unknown as {
          __consoleMockWorkbenchWebSocket: typeof WebSocket;
          recordChatBrowserOpen: (key: string) => Promise<void>;
        };
      const send = Socket.prototype.send;
      Socket.prototype.send = function (data) {
        if (typeof data === 'string') {
          const frame = JSON.parse(data);
          if (frame.type === 'browser.request' && frame.request.command?.action === 'open')
            void recordChatBrowserOpen(frame.request.workspaceId);
        }
        send.call(this, data);
      };
    });
    await menu();
    await row(second.title).click();
    const other = page.locator('[data-type=chat]').filter({ hasText: second.title });
    await expect(other.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await expect(text).toHaveValue('');
    await expect(text).toBeEnabled();
    if (mobile) await toggle.click();
    await expect(aside).toBeVisible();
    await expect(browserMenu).toHaveCount(0);
    if (mobile) await aside.locator('.workbench-aside-back').click();
    await text.fill('第二个对话');
    await expect(page.locator('.workspace-tab')).toHaveCount(3);
    if (!mobile) await expect(files).toBeVisible();
    await expect(titleButton).toHaveAccessibleName(second.title);
    const actionsMenu = async (target: typeof tab) => {
      if (mobile) await page.locator('.workspace-tab-mobile-more').click();
      else await target.click({ button: 'right' });
      return page.getByRole('menu').last();
    };
    const pin = await actionsMenu(other);
    await pin.getByRole('menuitem', { name: '固定', exact: true }).click();
    await expect(page.locator('.workspace-tab').first()).toContainText(second.title);
    await expect(other.locator('.tab-pin')).toBeVisible();
    await publishChatActivity(page, { status: 'RUNNING', version: 10, updatedAt: 10 });
    await expect(tab.locator('.workspace-tab-running')).toBeVisible();
    await expect(other.locator('.workspace-tab-running')).toHaveCount(0);
    await expect(other.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    expect(starts).toEqual([conversation.id, conversation.id, conversation.id, second.id]);
    await expect.poll(() => stops).toEqual([conversation.id, conversation.id, conversation.id]);
    await expect(other).toBeInViewport({ ratio: 0.99 });
    await shot('second');
    await publishChatActivity(page, { status: 'IDLE', version: 11, updatedAt: 11 });
    await expect(tab.locator('.workspace-tab-running')).toHaveCount(0);
    await tab.getByRole('tab').click();
    await expect(page.getByRole('tablist', { name: '已打开标签' })).toBeVisible();
    await expect(tab).toContainText(conversation.title);
    await expect(files).toBeHidden();
    await expect(text).toHaveValue('再核对一下变更清单');
    await expect.poll(() => timeline.evaluate((el) => el.scrollTop)).toBe(50);
    await expect(reply).toBeInViewport();
    await expect.poll(async () => Math.abs((await replyTop()) - savedTop)).toBeLessThan(1);
    await shot('restored');
    if (mobile) {
      // Restore a second time with both ends outside the mounted window.
      await timeline.evaluate((el) => {
        el.scrollTop = el.scrollHeight / 2;
      });
      const replies = timeline.getByText(/^Earlier reply #\d+$/);
      let label = '';
      await expect
        .poll(async () => {
          label = await replies.evaluateAll((rows) => {
            const mid = innerHeight / 2;
            return (
              rows.find((row) => Math.abs(row.getBoundingClientRect().top - mid) < 60)
                ?.textContent ?? ''
            );
          });
          return label;
        })
        .toMatch(/^Earlier reply #\d+$/);
      const target = timeline.getByText(label, { exact: true });
      const offset = () => target.evaluate((el) => el.getBoundingClientRect().top);
      const before = await offset();
      await other.getByRole('tab').click();
      await expect(text).toHaveValue('第二个对话');
      await tab.getByRole('tab').click();
      await expect(target).toBeInViewport();
      await timeline.hover();
      await expect.poll(async () => Math.abs((await offset()) - before)).toBeLessThan(1);
      for (const delta of [-80, 80]) {
        await page.mouse.wheel(0, delta);
        const expected = delta < 0 ? before + 80 : before;
        await expect.poll(async () => Math.abs((await offset()) - expected)).toBeLessThan(1);
      }
    }
    // A parked browser stays available without stealing focus from Files.
    const browserTab = aside.getByRole('tab', { name: /浏览器/ });
    await toggle.click();
    await expect(browserTab).toHaveAttribute('aria-selected', 'false');
    await expect(files).toBeVisible();
    expect(opens).toEqual([]);
    await browserTab.click();
    await expect(aside.locator('.node-browser')).toBeVisible();
    await expect.poll(() => opens).toEqual([scope]);
    if (mobile) await aside.locator('.workbench-aside-back').click();
    await other.getByRole('tab').click();
    await expect(text).toHaveValue('第二个对话');
    if (mobile) await toggle.click();
    await expect(files).toBeVisible();
    await expect(browserTab).toHaveCount(0);
    if (mobile) await aside.locator('.workbench-aside-back').click();
    await tab.getByRole('tab').click();
    await expect(text).toHaveValue('再核对一下变更清单');
    if (mobile) await toggle.click();
    await expect(browserTab).toHaveAttribute('aria-selected', 'true');
    await expect(aside.locator('.node-browser')).toBeVisible();
    await expect.poll(() => opens).toEqual([scope, scope]);
    if (mobile) await aside.locator('.workbench-aside-back').click();
    await workspace.getByRole('tab').click();
    await expect(page.locator('.conversation-main')).toBeHidden();
    await tab.getByRole('tab').click();
    await expect(text).toHaveValue('再核对一下变更清单');
    if (mobile) await toggle.click();
    await expect(aside.locator('.node-browser')).toBeVisible();
    await expect.poll(() => opens).toEqual([scope, scope, scope]);
    await aside
      .getByRole('button', { name: /^关闭\s*浏览器$/u })
      .first()
      .click();
    await expect(browserTab).toHaveCount(0);
    if (mobile) await aside.locator('.workbench-aside-back').click();
    if (!mobile) {
      await timeline.getByText('Report', { exact: true }).click();
      await expect(aside.getByRole('tab', { name: /Ready: two.htm/ })).toBeVisible();
      const toolbar = aside.locator('.html-browser header');
      await expect(toolbar.getByRole('button', { name: '下载文件' })).toBeEnabled();
      await expect(toolbar.getByRole('button', { name: '在浏览器中打开' })).toBeEnabled();
      await expect(toolbar.getByRole('button', { name: /全屏/ })).toHaveCount(0);
      await shot('html-actions');
    }
    await workspace.getByRole('tab').click();
    await expect(page.locator('.conversation-main')).toBeHidden();
    await shot('return');
    await tab.getByRole('tab').click();
    await expect(text).toHaveValue('再核对一下变更清单');
    if (mobile) await toggle.click();
    await expect(browserTab).toHaveCount(0);
    expect(opens).toEqual([scope, scope, scope]);
    if (!mobile) {
      const report = aside.getByRole('tab', { name: /Ready: two.htm/ });
      const heading = aside
        .frameLocator('iframe:not([inert])')
        .frameLocator('iframe')
        .getByRole('heading', { name: 'Second' });
      await expect(report).toHaveAttribute('aria-selected', 'true');
      await expect(heading).toBeVisible();
      await other.getByRole('tab').click();
      await expect(text).toHaveValue('第二个对话');
      await expect(aside.getByRole('tab')).toHaveCount(1);
      await expect(aside.locator('iframe')).toHaveCount(0);
      await tab.getByRole('tab').click();
      await expect(report).toHaveAttribute('aria-selected', 'true');
      await expect(heading).toBeVisible();
      await aside.getByRole('tab', { name: /文件/ }).click();
      await workspace.getByRole('tab').click();
      await expect(page.locator('.conversation-main')).toBeHidden();
      await tab.getByRole('tab').click();
      await expect(files).toBeVisible();
      await expect(report).toHaveAttribute('aria-selected', 'false');
      await expect(aside.locator('iframe')).toHaveCount(0);
      await report.click();
      await expect(heading).toBeVisible();
      await aside.getByRole('button', { name: /关闭.*two.htm/ }).click();
      await expect(aside.getByRole('tab')).toHaveCount(1);
      await workspace.getByRole('tab').click();
      await expect(page.locator('.conversation-main')).toBeHidden();
      await tab.getByRole('tab').click();
      await expect(aside.getByRole('tab')).toHaveCount(1);
    }
    await expect(files).toBeVisible();
    if (mobile) await aside.locator('.workbench-aside-back').click();
    await tab.locator('.tab-close').click();
    await expect(page.locator('.workspace-tab')).toHaveCount(2);
    await expect(workspace.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await menu();
    await page.locator('.work-directory-switch').getByRole('radio', { name: '对话' }).check();
    await row('新建对话').click();
    const draft = page.locator('[data-tab-id=chat]');
    await expect(draft).toContainText('新建对话');
    await expect(text).toHaveValue('');
    await text.fill('新建草稿');
    await menu();
    await row('新建对话').click();
    await expect(draft).toHaveCount(1);
    await expect(page.locator('.workspace-tab')).toHaveCount(3);
    await expect(text).toHaveValue('新建草稿');
    await expect(titleButton).toHaveCount(0);
    await expect(header.locator('svg').first()).toBeVisible();
    await shot('new');
    const draftActions = await actionsMenu(draft);
    await expect(draftActions.getByRole('menuitem', { name: '前移' })).toBeVisible();
    await expect(draftActions.getByRole('menuitem', { name: '固定', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await other.getByRole('tab').click();
    await expect(titleButton).toHaveAccessibleName(second.title);
    await expect(text).toHaveValue('第二个对话');
    await draft.getByRole('tab').click();
    await expect(text).toHaveValue('新建草稿');
    if (mobile) {
      await (
        await actionsMenu(draft)
      )
        .getByRole('menuitem', { name: '关闭全部', exact: true })
        .click();
      await expect(workspace).toHaveCount(0);
      await expect(draft.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
      await expect(text).toHaveValue('新建草稿');
    }
    await draft.locator('.tab-close').click();
    await expect(other.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    if (!mobile) {
      await workspace.getByRole('tab').click();
      await workspace.locator('.tab-close').click();
    }
    await expect(other.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.workspace-tab')).toHaveCount(1);
    await page.reload();
    await expect(other.locator('.tab-pin')).toBeVisible();
    await expect(text).toHaveValue('第二个对话');
    await expect(other.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.workspace-tab')).toHaveCount(1);
    await menu();
    await row(conversation.title).click();
    await expect(text).toHaveValue('再核对一下变更清单');
    await other.locator('.tab-pin').click();
    await expect(other.locator('.tab-pin')).toHaveCount(0);
    await expect(tab.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    if (mobile) {
      const actions = await actionsMenu(tab);
      await actions.getByRole('menuitem', { name: '关闭全部', exact: true }).click();
    } else {
      await text.press('Alt+Shift+w');
    }
    await expect(other).toHaveCount(0);
    await expect(tab.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
    await expect(text).toHaveValue('再核对一下变更清单');
    expect(errors.map((error) => error.stack ?? error.message)).toEqual([]);
  });
