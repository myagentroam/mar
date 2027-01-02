import { conversation, snapshot } from './support/web-chat-fixture.js';
import { checkBrowserAsideBudget } from './support/browser-aside.js';
import { conversationBrowserKey } from '../../packages/protocol/src/browser-control.js';
import { previewFiles } from './support/conversation-preview.js';
import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test, type Page } from '@playwright/test';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import {
  emitMockConversationEvent,
  fulfillMockConversationWatch,
  json,
  mockConsoleApi
} from './support/web-console-api.js';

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
  const composer = page.getByPlaceholder(
    '输入 @ 提及文件或文件夹、$ 引用密钥，向 MAR Agent 提问...'
  );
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
    for (const name of ['取消置顶', '上移', '下移', '允许调试工作台', '移动到项目', '删除']) {
      await expect(historyActions.getByRole('menuitem', { name, exact: true })).toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(historyActions).toHaveCount(0);
    await expect(more).toBeFocused();
    await more.click();
    await historyActions.getByRole('menuitem', { name: '允许调试工作台' }).click();
    const grant = page.getByRole('dialog').filter({ hasText: '允许调试工作台' });
    await expect(grant).toContainText(conversation.title);
    await grant.getByRole('button', { name: '取消' }).click();
    expect(starts).toEqual([]);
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
      .getByPlaceholder('输入 @ 提及文件或文件夹、$ 引用密钥，向 MAR Agent 提问...');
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
      // The restored history position can leave the latest reply outside the virtual window.
      await timeline.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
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
