import { expect, test } from '@playwright/test';
import { fulfillMockSessionWatch, json, mockConsoleApi } from './support/web-console-api.js';

test('Session automations identify an empty scope, lock creation, and exit for activity panel session links', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const scope = { nodeId: 'node-1', workspaceId: 'workspace-1' };
  const title = '构建巡检会话';
  const session = {
    id: 'session-1',
    externalSessionId: 'vscode-thread-1',
    workspaceId: scope.workspaceId,
    runner: 'codex',
    runnerTitle: title,
    activity: 'IDLE',
    nativeControl: 'EXTERNAL',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  };
  await page.route('**/api/agent-sessions/session-1?nodeId=node-1', (route) =>
    json(route, { session })
  );
  await page.route('**/api/agent-sessions/session-1/watch*', (route) =>
    fulfillMockSessionWatch(page, route, session, {
      kind: 'session-watch-snapshot',
      sequence: 1,
      session,
      runs: [],
      queue: { version: 0, paused: false, items: [] },
      context: null,
      conversation: {
        unit: 'SEGMENT',
        source: 'official',
        readAt: 1,
        latestVisibleAt: 1,
        nextCursor: null,
        snapshotSequence: 1,
        segments: []
      }
    })
  );
  const other = {
    ...session,
    id: 'session-2',
    externalSessionId: 'other-thread',
    runnerTitle: '另一个会话'
  };
  let candidateSessionReads = 0;
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) => {
    if (new URL(route.request().url()).searchParams.get('limit') === '50') candidateSessionReads++;
    return json(route, { sessions: [session, other], nextCursor: null });
  });
  const reads: Record<string, string>[] = [];
  await page.route('**/api/automations/session-indicators', (route) =>
    json(route, { sessionIds: [] })
  );
  const writes: unknown[] = [];
  await page.route(/\/api\/automations(?:\?.*)?$/, (route) => {
    if (route.request().method() === 'POST') {
      writes.push(route.request().postDataJSON());
      return json(route, { task: { id: 'created' } });
    }
    const query = new URL(route.request().url()).searchParams;
    reads.push(Object.fromEntries(query));
    return json(route, {
      items: [],
      nodes: [{ id: scope.nodeId, name: '开发节点', connected: true, supported: true }],
      page: 1,
      pageSize: 20,
      total: 0,
      hasMore: false,
      unavailableNodeIds: [],
      workspaces: [{ ...scope, nodeName: '开发节点', workspaceName: 'project' }]
    });
  });
  await page.route('**/api/automations/preview', (route) =>
    json(route, {
      timezone: 'Asia/Shanghai',
      times: [],
      ...(route.request().postDataJSON()?.suggestTime ? { suggestedDate: '2028-02-29' } : {})
    })
  );
  const now = Date.now();
  const occurrence = {
    ...scope,
    nodeName: '开发节点',
    workspaceName: 'project',
    taskId: 'created',
    occurrenceId: 'finished',
    name: '每日巡检',
    dueAt: now,
    state: 'SUCCEEDED',
    reason: null,
    startedAt: now,
    endedAt: now,
    run: { sessionId: session.id, runId: 'historical-run' }
  };
  await page.route(/\/api\/automation-runs\?/, (route) =>
    json(route, {
      items: [occurrence],
      unavailableNodeIds: [],
      page: 1,
      pageSize: 20,
      total: 1,
      hasMore: false
    })
  );
  await page.route('**/api/automation-runs/finished?**', (route) =>
    json(route, { ...occurrence, snapshot: { objective: '汇总构建结果。' } })
  );
  await page.route('**/api/agent-runs/historical-run?**', (route) =>
    json(route, {
      run: {
        id: occurrence.run.runId,
        workspaceId: scope.workspaceId,
        sessionId: session.id,
        status: 'SUCCEEDED'
      }
    })
  );
  const entry = {
    id: 'schedule-session-notification',
    kind: 'run',
    title: '巡检已完成',
    message: '返回原会话查看结果。',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + 300_000,
    read: false,
    target: { ...scope, targetType: 'WORKSPACE_SESSION', sessionId: session.id }
  };
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [entry],
      recentRuns: [
        {
          ...scope,
          workspaceName: 'project',
          sessionId: session.id,
          sessionTitle: title,
          userMessage: '汇总构建结果。',
          runId: 'run-1',
          runner: 'codex',
          status: 'RUNNING',
          createdAt: now,
          startedAt: now,
          sortAt: now,
          completedAt: null,
          updatedAt: now,
          version: 1
        }
      ]
    })
  );
  await page.route('**/api/notifications/*/read', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    entry.read = true;
    return json(route, {});
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project', exact: true }).click();
  await page.locator('.session-list').getByText(title, { exact: true }).click();
  const conversation = page.locator('.conversation-header').getByRole('button', { name: title });
  const openFromSession = async () => {
    await conversation.click();
    await page.getByRole('menuitem', { name: '自动化', exact: true }).click();
  };
  const back = page.getByRole('button', { name: '返回来源', exact: true });
  await expect(back).toHaveCount(0);
  await expect(conversation).toBeVisible();
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('未发送的工作草稿', { timeout: 4000 });
  const row = page.locator('.session-row').filter({ hasText: other.runnerTitle });
  await row.click({ button: 'right', timeout: 4000 });
  await page.getByRole('menuitem', { name: '自动化', exact: true }).click();
  await expect(page.getByText('当前会话：' + other.runnerTitle, { exact: true })).toBeVisible();
  await expect.poll(() => reads.at(-1)?.['sessionId']).toBe(other.externalSessionId);
  await back.click();
  await expect(conversation).toBeVisible();
  await expect(composer).toHaveValue('未发送的工作草稿');
  await openFromSession();
  await back.click();
  await expect(conversation).toBeVisible();
  await expect(back).toHaveCount(0);
  await openFromSession();

  const scoped = page.getByRole('region', { name: '会话自动化', exact: true });
  await expect(scoped.getByText(`当前会话：${title}`, { exact: true })).toBeVisible();
  await expect(scoped.getByText('此会话暂无自动化。', { exact: true })).toBeVisible();
  expect(reads.at(-1)).toMatchObject({ ...scope, sessionId: session.externalSessionId, page: '1' });
  await page.screenshot({
    path: info.outputPath('session-schedules-empty-desktop.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(scoped.getByRole('button', { name: '查看全部自动化' })).toBeInViewport();
  await expect(scoped.getByText(`当前会话：${title}`, { exact: true })).toBeInViewport();
  await page.screenshot({
    path: info.outputPath('session-schedules-empty-mobile.png'),
    animations: 'disabled'
  });
  await page.locator('.workbench-header .workbench-tree-toggle').click();
  await page.goBack();
  await expect(page.locator('.settings-nav:visible')).toHaveCount(0);
  await expect(scoped).toBeVisible();
  await page.goBack();
  await expect(conversation).toBeVisible();
  await expect(composer).toHaveValue('未发送的工作草稿');
  await page.setViewportSize({ width: 1280, height: 860 });
  await openFromSession();

  const priorReads = candidateSessionReads;
  await scoped.getByRole('button', { name: '新建自动化', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '新建自动化', exact: true });
  for (const name of ['执行节点', '工作区', '运行目标', '运行会话']) {
    await expect(editor.getByRole('combobox', { name, exact: true })).toBeDisabled();
  }
  await expect(editor.getByRole('combobox', { name: '运行会话' })).toHaveText(title);
  await expect(editor.getByRole('combobox', { name: '工作区' })).toHaveText('/project');
  expect(candidateSessionReads).toBe(priorReads);
  await page.screenshot({
    path: info.outputPath('session-schedules-create-locked.png'),
    animations: 'disabled'
  });
  await editor.getByRole('textbox', { name: '任务名称' }).fill('每日巡检');
  await editor.getByRole('textbox', { name: '任务提示词' }).fill('汇总构建结果。');
  await editor.getByRole('tab', { name: /^(时间组合|定时触发)$/ }).click();
  await editor.getByRole('button', { name: '添加执行时间', exact: true }).click();
  const time = editor.getByRole('textbox', { name: '时刻 1', exact: true });
  await time.fill('10:00');
  await time.press('Enter');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    ...scope,
    target: { kind: 'existing', sessionId: session.externalSessionId }
  });

  await scoped.getByRole('button', { name: '查看全部自动化' }).click();
  const mine = page.getByRole('region', { name: '我的自动化', exact: true });
  await expect(mine.getByRole('radio', { name: '全部可见', exact: true })).toBeChecked();
  await expect.poll(() => reads.at(-1)).toEqual({ mine: 'false', page: '1' });
  await expect(back).toBeVisible();
  await expect(mine.getByRole('combobox', { name: '工作区' })).toHaveCount(0);
  await mine.getByRole('radio', { name: '工作', exact: true }).click();
  await expect(mine.getByRole('combobox', { name: '工作区' })).toBeVisible();
  await mine.getByRole('radio', { name: '全部', exact: true }).click();

  await page.getByRole('button', { name: '会话与通知', exact: true }).click();
  const activity = page.locator('.workbench-activity-panel:visible');
  await activity.getByRole('tab', { name: '通知', exact: true }).click();
  const sessionUrl = '**/api/agent-sessions/session-1?nodeId=node-1';
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  await page.route(
    sessionUrl,
    async (route) => {
      started.resolve();
      await pending.promise;
      await json(route, { session });
    },
    { times: 1 }
  );
  const categories = page.getByRole('navigation', { name: '自动化', exact: true });
  const response = page.waitForResponse((r) =>
    r.url().endsWith('/agent-sessions/session-1?nodeId=node-1')
  );
  try {
    await activity.getByRole('button', { name: /^巡检已完成/ }).click();
    await started.promise;
    await categories.getByRole('button', { name: '执行记录' }).click();
  } finally {
    pending.resolve();
  }
  await (await response).finished();
  await expect(page.locator('.workbench-header h1')).toHaveText('执行记录');
  await expect(back).toBeVisible();
  await categories.getByRole('button', { name: '我的自动化' }).click();
  await expect(mine).toBeVisible();
  await page.getByRole('button', { name: '会话与通知', exact: true }).click();
  await activity.getByRole('tab', { name: '通知', exact: true }).click();
  await activity.getByRole('button', { name: /^巡检已完成/ }).click();
  await expect(mine).toHaveCount(0);
  await expect(back).toHaveCount(0);
  await expect(conversation).toBeVisible();

  await openFromSession();
  await page.getByRole('button', { name: '自动化', exact: true }).click();
  await page
    .getByRole('navigation', { name: '自动化', exact: true })
    .getByRole('button', { name: '我的自动化', exact: true })
    .click();
  await expect(mine.getByRole('radio', { name: '仅我的', exact: true })).toBeChecked();
  await expect.poll(() => reads.at(-1)).toEqual({ mine: 'true', page: '1' });

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await openFromSession();
    await expect(page).toHaveURL(/\bview=automations\b/);
    await page.getByRole('button', { name: '会话与通知', exact: true }).click();
    await activity.getByRole('tab', { name: '最近运行', exact: true }).click();
    const run = activity.locator('.recent-sessions-list button').filter({ hasText: title });
    await expect(run.locator('.recent-run-workspace')).toHaveText('project');
    await run.click();
    if (width === 390)
      await expect(page.getByTestId('workbench-brand').getByRole('button')).toHaveText('工作');
    else
      await expect(page.getByRole('button', { name: '工作', exact: true })).toHaveAttribute(
        'aria-current',
        'page'
      );
    await expect(page).not.toHaveURL(/\bview=automations\b/);
    await expect(mine.or(scoped)).toHaveCount(0);
    await expect(activity).toBeHidden();
    await expect(conversation).toBeVisible();
  }

  await page.setViewportSize({ width: 1280, height: 860 });
  const schedules = page.getByRole('button', { name: '自动化', exact: true });
  await schedules.click();
  await expect(back).toHaveCount(0);
  await schedules.click();
  await page
    .getByRole('navigation', { name: '自动化', exact: true })
    .getByRole('button', { name: '执行记录', exact: true })
    .click();
  await page.getByRole('button', { name: occurrence.name, exact: true }).click();
  await expect(page.getByText(occurrence.run.runId, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '打开运行所在会话', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).not.toHaveURL(/\bview=automations\b/);
  await expect(conversation).toBeVisible();
});
