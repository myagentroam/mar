import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';
import { expect, test } from '@playwright/test';
import type { RecentRun, ServerNotification } from '../../packages/protocol/src/index.js';
import { json, mockConsoleApi } from './support/web-console-api.js';

test('Activity attention labels stay independent of unread notifications', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1365, height: 900 });
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'zh-CN'));
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const now = Date.now();
  const fixtures = [
    ['发布变更审批', '等待批准应用已审查的配置', 'RUNNING', 'APPROVAL'],
    ['选择目标环境', '请选择预发布或测试环境', 'RUNNING', 'USER_INPUT'],
    ['服务升级核对', '等待审批和环境选择', 'RUNNING', 'BOTH'],
    ['索引刷新', '同步项目索引', 'RUNNING'],
    ['暂停同步任务', '正在结束当前操作', 'CANCELLING'],
    ['构建检查', '运行集成检查', 'FAILED'],
    ['生成周报', '整理本周进展', 'SUCCEEDED'],
    ['导出历史记录', '用户主动停止', 'CANCELLED'],
    ['日志归档', '连接中断', 'INTERRUPTED']
  ] as const;
  const recentRuns: Exclude<RecentRun, { targetType: 'CONVERSATION' }>[] = fixtures.map(
    ([sessionTitle, userMessage, status, attention], index) => ({
      runId: `run-${index}`,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      workspaceName: '工作台示例',
      sessionId: `session-${index + 1}`,
      sessionTitle,
      userMessage,
      runner: 'codex',
      status,
      ...(attention === undefined ? {} : { pendingAttention: attention }),
      createdAt: now - (index < 3 ? 90 + index : index) * 60_000,
      startedAt: now - (index < 3 ? 90 + index : index) * 60_000,
      completedAt: status === 'RUNNING' || status === 'CANCELLING' ? null : now - index * 60_000,
      sortAt: now - index * 60_000,
      updatedAt: now,
      version: 1
    })
  );
  recentRuns.push({
    ...recentRuns[0]!,
    sessionId: 'child-test',
    runId: 'child-test',
    sessionTitle: '独立子会话',
    sessionGroup: 'CHILD'
  });
  const notificationFixtures = [
    ['agent', '生产告警需要关注', '错误率异常升高，请查看会话中的诊断摘要。', 'urgent'],
    ['approval', '工作台示例：发布变更审批', '有一项操作需要你审批。'],
    ['user-input', '工作台示例：选择目标环境', '有一个问题等待你的回答。'],
    ['agent', '请核对发布说明', '请确认变更列表和回滚说明。', 'review_requested'],
    ['run', '工作台示例：生成周报', '运行已完成，点击查看相关会话。'],
    ['run', '工作台示例：导出历史记录', '运行已取消。']
  ] as const;
  const notifications: ServerNotification[] = notificationFixtures.map(
    ([kind, title, message, label], index) => ({
      id: `notification-${index}`,
      kind,
      title,
      message,
      ...(label === undefined ? {} : { label }),
      createdAt: now - (index >= 4 ? 5 - index : index + 4) * 60_000,
      updatedAt: now - (index >= 4 ? 5 - index : index + 4) * 60_000,
      expiresAt: now + 60 * 60_000,
      read: index === 5,
      target: {
        targetType: 'WORKSPACE_SESSION',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: index === 0 ? 'session-1' : `session-${index}`,
        sessionName: '发布跟踪'
      }
    })
  );
  let readAll = false;
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: readAll
        ? notifications.map((item) => ({ ...item, read: true }))
        : notifications,
      recentRuns
    })
  );
  await page.route('**/api/notifications/read-all', (route) => {
    readAll = true;
    return json(route, {});
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const trigger = page.getByRole('button', { name: '会话与通知', exact: true });
  const panel = page.locator('.workbench-activity-panel:visible');
  const recent = panel.getByRole('tab', { name: '最近运行', exact: true });
  const notificationTab = panel.getByRole('tab', { name: '通知', exact: true });
  const unread = panel.locator('.mar-unread-label');
  const tags = panel.locator('.mar-activity-tag');
  const popover = page.locator('.workbench-activity-popover:visible');
  await expect(trigger.locator('.activity-entry-count')).toHaveText('5');
  await trigger.click();
  await expect(panel.getByRole('tab')).toHaveText(['通知5', '最近运行']);
  await expect(unread.locator('.mar-unread-text')).toHaveText([
    '紧急',
    '审批请求',
    '回答请求',
    '请留意',
    '未读'
  ]);
  await expect(unread.first()).toHaveAttribute('data-tone', 'danger');
  await expect(unread.nth(1)).toHaveAttribute('data-tone', 'warning');
  await expect(unread.first()).toHaveCSS(
    'font-size',
    await unread.last().evaluate((element) => getComputedStyle(element).fontSize)
  );
  await expect(unread).toHaveCount(5);
  await expect(panel.locator('.workbench-notification-title strong').last()).toHaveText(
    '工作台示例：导出历史记录'
  );
  await expect(popover).toHaveCSS('opacity', '1');
  await popover.screenshot({
    path: testInfo.outputPath('notification-labels.png'),
    animations: 'disabled',
    scale: 'css'
  });

  await recent.click();
  await expect(tags).toHaveText([
    '待审批',
    '待回答',
    '待处理',
    '运行中',
    '停止中',
    '失败',
    '已完成',
    '已取消',
    '已中断'
  ]);
  await expect(tags.nth(3)).toHaveAttribute('data-type', 'success');
  await expect(tags.nth(4)).toHaveAttribute('data-type', 'info');
  await expect(tags.last()).toHaveAttribute('data-type', 'info');
  await expect(panel.getByText('活动任务：5')).toBeVisible();
  await expect(panel.getByRole('radiogroup')).toHaveCount(0);
  await expect(panel.getByText('独立子会话')).toHaveCount(0);
  const awaitingApproval = panel.getByRole('button', { name: /发布变更审批/ });
  await expect(awaitingApproval.locator('.mar-unread-text')).toHaveText('紧急');
  await expect(
    panel.getByRole('button', { name: /选择目标环境/ }).locator('.mar-unread-label')
  ).toHaveCount(0);
  await popover.screenshot({
    path: testInfo.outputPath('recent-session-labels.png'),
    animations: 'disabled',
    scale: 'css'
  });

  await notificationTab.click();
  await panel.getByRole('button', { name: '全部标记已读' }).click();
  await expect(unread).toHaveCount(0);
  await expect(panel.locator('.workbench-notification-title strong').first()).toHaveText(
    '工作台示例：导出历史记录'
  );
  await expect(panel.getByText('生产告警需要关注')).toBeVisible();
  await popover.screenshot({
    path: testInfo.outputPath('notifications-read.png'),
    animations: 'disabled',
    scale: 'css'
  });
  await recent.click();
  await expect(tags.first()).toHaveText('待审批');
  delete recentRuns[0]!.pendingAttention;
  recentRuns[0]!.version++;
  await page.evaluate((run) => {
    const mock = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          instances: (EventTarget & { url: string; readyState: number })[];
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    const socket = mock.instances.find(
      (item) => item.url.includes('/api/workbench/live') && item.readyState === 1
    );
    if (socket === undefined) throw new Error('Mock workbench connection is not ready');
    socket.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify({ type: 'recent-run.updated', run }) })
    );
  }, recentRuns[0]!);
  await expect(tags).toHaveText([
    '待回答',
    '待处理',
    '运行中',
    '停止中',
    '运行中',
    '失败',
    '已完成',
    '已取消',
    '已中断'
  ]);
  await expect(panel.getByRole('button', { name: /发布变更审批/ })).toContainText('运行中');
  await notificationTab.click();
  await expect(panel.getByText('生产告警需要关注')).toBeVisible();
  await expect(unread).toHaveCount(0);
});
for (const language of [
  { locale: 'zh-CN', login: '进入控制台', work: '工作', history: 'Git 历史', more: '加载更多' },
  {
    locale: 'en-US',
    login: 'Open console',
    work: 'Work',
    history: 'Git History',
    more: 'Load more'
  }
]) {
  test(`Git History graph stays connected across branch tips, pages and expanded files: ${language.locale}`, async ({
    page
  }, testInfo) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'GIT_WORKSPACE');
    await page.addInitScript(
      (locale) => localStorage.setItem('mar.locale.v2', locale),
      language.locale
    );
    const hash = (digit: string) => digit.repeat(40);
    await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
      json(route, {
        branch: 'main',
        changes: [],
        repositories: [
          {
            repositoryPath: '',
            repositoryName: 'project',
            source: 'ROOT',
            current: true,
            branch: 'main',
            status: 'CLEAN',
            changes: []
          }
        ]
      })
    );
    await page.route(/\/api\/workspaces\/workspace-1\/git\/fetch(?:\?.*)?$/, (route) =>
      json(route, { fetchFailed: false, updated: false })
    );
    const commits = [
      { hash: hash('a'), parents: [hash('c')], subject: 'Left selected tip' },
      { hash: hash('b'), parents: [hash('c')], subject: 'Right selected tip' },
      { hash: hash('c'), parents: [hash('d'), hash('e')], subject: 'Shared merge ancestor' },
      { hash: hash('d'), parents: [hash('f')], subject: 'Main branch' },
      { hash: hash('e'), parents: [hash('f')], subject: 'Feature branch' },
      { hash: hash('f'), parents: [], subject: 'Root commit' }
    ].map((commit, index) => ({
      ...commit,
      authorName: 'Graph regression author with a long display name',
      authorEmail: 'graph@example.invalid',
      committedAt: 1_900_000_000_000,
      refs:
        index === 0
          ? ['main', 'origin/main', 'feature/long-selected-branch-name', 'release/graph']
          : index === 1
            ? ['right', 'origin/right']
            : []
    }));
    await page.route(/\/api\/workspaces\/workspace-1\/git\/refs(?:\?.*)?$/, (route) =>
      json(route, {
        refs: [
          {
            name: 'refs/heads/main',
            displayName: 'main',
            kind: 'LOCAL',
            hash: hash('a'),
            current: true
          },
          {
            name: 'refs/heads/right',
            displayName: 'right',
            kind: 'LOCAL',
            hash: hash('b'),
            current: false
          }
        ]
      })
    );
    let releaseNextPage!: () => void;
    let nextPageRequested = false;
    const nextPageGate = new Promise<void>((resolve) => {
      releaseNextPage = resolve;
    });
    await page.route(/\/api\/workspaces\/workspace-1\/git\/history(?:\?.*)?$/, async (route) => {
      const nextPage = new URL(route.request().url()).searchParams.get('cursor') === 'graph-page-2';
      if (nextPage) {
        nextPageRequested = true;
        await nextPageGate;
      }
      return json(route, {
        commits: nextPage ? commits.slice(2) : commits.slice(0, 2),
        nextCursor: nextPage ? null : 'graph-page-2'
      });
    });
    await page.route(
      /\/api\/workspaces\/workspace-1\/git\/commits\/[a-f0-9]+\/files(?:\?.*)?$/,
      (route) =>
        json(route, {
          files: [
            { path: 'README.md', change: 'MODIFIED' },
            { path: 'src/history.ts', change: 'ADDED' },
            { path: 'src/nested/graph.ts', change: 'MODIFIED' }
          ]
        })
    );
    await page.goto('/console');
    await page.getByRole('button', { name: language.login, exact: true }).click();
    await page.getByRole('button', { name: language.work, exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    await page.getByRole('tab', { name: language.history, exact: true }).click();
    await expect(page.locator('.history-commit')).toHaveCount(2);

    const graph = page.locator('.history-graph');
    const mainNode = graph.locator('.history-graph-node.history-graph-color-0').first();
    const mainEdge = graph.locator('.history-graph-edge.history-graph-color-0').first();
    const branchNode = graph.locator('.history-graph-node.history-graph-color-1').first();
    const root = page.locator('html');
    const originalTheme = await root.getAttribute('data-theme');
    await expect(mainEdge).toBeAttached();
    const originalStroke = await mainEdge.evaluate((element) => getComputedStyle(element).stroke);
    try {
      for (const [theme, blue] of [
        ['daylight', 'rgb(39, 103, 173)'],
        ['dark', 'rgb(82, 155, 238)']
      ] as const) {
        await root.evaluate((element, name) => (element.dataset.theme = name), theme);
        await expect(mainNode).toHaveCSS('fill', blue);
        await expect(mainEdge).toHaveCSS('stroke', blue);
        await expect(branchNode).not.toHaveCSS('fill', blue);
      }
      await root.evaluate((element) =>
        element.style.setProperty('--mar-color-git-graph-main', '#9454c0')
      );
      await expect(mainNode).toHaveCSS('fill', 'rgb(148, 84, 192)');
      await expect(mainEdge).toHaveCSS('stroke', 'rgb(148, 84, 192)');
      await expect(branchNode).not.toHaveCSS('fill', 'rgb(148, 84, 192)');
    } finally {
      await root.evaluate((element, name) => {
        element.style.removeProperty('--mar-color-git-graph-main');
        if (name === null) element.removeAttribute('data-theme');
        else element.dataset.theme = name;
      }, originalTheme);
    }

    const measure = () =>
      page.locator('.history-list').evaluate((list) => {
        const rect = (element: Element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        };
        const endpoints = (element: SVGGeometryElement) => {
          const matrix = element.getScreenCTM()!;
          const start = element.getPointAtLength(0).matrixTransform(matrix);
          const end = element.getPointAtLength(element.getTotalLength()).matrixTransform(matrix);
          return { start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y } };
        };
        return {
          width: list.clientWidth,
          scrollWidth: list.scrollWidth,
          rows: Array.from(list.querySelectorAll('.history-commit')).map((row) => {
            const graph = row.querySelector<SVGSVGElement>('.history-graph')!;
            return {
              row: rect(row.querySelector('.history-commit-row')!),
              graph: rect(graph),
              subject: rect(row.querySelector('.history-subject')!),
              svg: graph.outerHTML,
              paths: Array.from(graph.querySelectorAll('path')).map(endpoints),
              continuation: Array.from(
                row.querySelectorAll<SVGLineElement>('.history-graph-continuation line')
              ).map(endpoints)
            };
          })
        };
      });
    // Pending lanes after each commit, including the boundary between pages.
    const outgoingCounts = [1, 1, 2, 2, 1, 0];
    const verify = async (label: string) => {
      const layout = await measure();
      await testInfo.attach(`graph-${label}.json`, {
        body: JSON.stringify(layout, null, 2),
        contentType: 'application/json'
      });
      expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width);
      for (const [index, row] of layout.rows.entries()) {
        expect(row.subject.width).toBeGreaterThan(0);
        expect(row.graph.height).toBe(38);
        expect(row.row.height).toBeCloseTo(row.graph.height, 2);
        const next = layout.rows[index + 1];
        if (!next) continue;
        for (let lane = 0; lane < outgoingCounts[index]!; lane += 1) {
          const x = row.graph.x + lane * 14 + 7;
          const bottom = row.graph.y + row.graph.height;
          expect(
            row.paths.some(({ end }) => Math.abs(end.x - x) < 0.1 && Math.abs(end.y - bottom) < 0.1)
          ).toBe(true);
          const incoming = next.paths.find(
            ({ start }) => Math.abs(start.x - x) < 0.1 && Math.abs(start.y - next.graph.y) < 0.1
          );
          expect(incoming, `lane ${lane} after row ${index} (${label})`).toBeDefined();
          if (row.continuation.length) {
            const line = row.continuation[lane]!;
            expect(line.start.x).toBeCloseTo(x, 2);
            expect(line.start.y).toBeCloseTo(bottom, 2);
            expect(line.end.x).toBeCloseTo(incoming!.start.x, 2);
            expect(line.end.y).toBeCloseTo(incoming!.start.y, 2);
          } else {
            expect(bottom).toBeCloseTo(incoming!.start.y, 2);
          }
        }
      }
      return layout;
    };
    const prefix = await verify('first-page');
    // Both tips fit in the viewport, so paging starts automatically and replaces the sentinel.
    await expect.poll(() => nextPageRequested).toBe(true);
    await expect(page.locator('.git-history .history-load-more[role="status"]')).toBeVisible();
    await expect(page.locator('.history-filter').first()).toContainText('project');
    releaseNextPage();
    await expect(page.locator('.history-commit')).toHaveCount(commits.length);
    const appended = await verify('appended');
    expect(appended.rows.slice(0, 2).map((row) => row.svg)).toEqual(
      prefix.rows.map((row) => row.svg)
    );
    await expect(page.locator('.history-ref')).toHaveCount(6);

    const inspector = page.locator('.workspace-git-panel:visible');
    await inspector.evaluate((element) =>
      Object.assign((element as HTMLElement).style, {
        width: '260px',
        minWidth: '0',
        maxWidth: '260px'
      })
    );
    await verify('narrow-multiple-refs');
    await inspector.screenshot({ path: testInfo.outputPath('graph-narrow.png') });
    await page.getByText('Left selected tip', { exact: true }).click();
    await page.getByRole('button', { name: 'src', exact: true }).click();
    await page.getByRole('button', { name: 'nested', exact: true }).click();
    await expect(page.getByRole('button', { name: /graph\.ts/ })).toBeVisible();
    await expect(page.locator('.history-graph-continuation line')).toHaveCount(1);
    await expect(page.locator('.history-graph-continuation .history-graph-color-0')).toHaveCSS(
      'stroke',
      originalStroke
    );
    await verify('narrow-expanded-files');
    await inspector.screenshot({ path: testInfo.outputPath('graph-narrow-expanded.png') });
    await page.getByText('Shared merge ancestor', { exact: true }).click();
    await expect(page.locator('.history-graph-continuation line')).toHaveCount(3);
    await verify('narrow-expanded-merge');
    await inspector.screenshot({ path: testInfo.outputPath('graph-narrow-expanded-merge.png') });

    await inspector.evaluate((element) => {
      for (const property of ['width', 'min-width', 'max-width'])
        (element as HTMLElement).style.removeProperty(property);
    });
    const historyTab = page.getByRole('tab', { name: language.history, exact: true });
    const openAside = page.getByRole('button', { name: /打开辅助工作面|Open auxiliary workspace/ });
    for (const width of [320, 390, 767, 768, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      if (width === 320) await openAside.click();
      if (width === 768) {
        // A narrow desktop cannot fit both Main and the minimum compact Aside.
        await expect(openAside).toBeDisabled();
        await expect(historyTab).toBeHidden();
        continue;
      }
      await expect(historyTab).toHaveAttribute('aria-selected', 'true');
      const toolbar = page.locator('.history-toolbar');
      await expect(toolbar).toBeVisible();
      const layout = await toolbar.evaluate((element) => {
        const rect = (item: Element) => {
          const { left, right, top, bottom, height } = item.getBoundingClientRect();
          return { left, right, top, bottom, height };
        };
        const filters = element.querySelectorAll('.history-filter');
        return {
          toolbar: rect(element),
          repository: rect(filters[0]!),
          branches: rect(filters[1]!),
          refresh: rect(element.querySelector('.history-refresh')!)
        };
      });
      const center = (item: { top: number; bottom: number }) => (item.top + item.bottom) / 2;
      expect(Math.abs(center(layout.repository) - center(layout.refresh))).toBeLessThanOrEqual(1);
      expect(layout.refresh.left).toBeGreaterThanOrEqual(layout.repository.right);
      expect(layout.refresh.right).toBeLessThanOrEqual(layout.toolbar.right + 1);
      if (width < 768) {
        expect(layout.branches.top).toBeGreaterThanOrEqual(layout.repository.bottom);
        expect(Math.abs(layout.branches.left - layout.repository.left)).toBeLessThanOrEqual(1);
        expect(Math.abs(layout.branches.right - layout.toolbar.right)).toBeLessThanOrEqual(1);
        expect(layout.toolbar.height).toBeLessThanOrEqual(
          layout.repository.height + layout.branches.height + 8
        );
      } else {
        expect(Math.abs(center(layout.repository) - center(layout.branches))).toBeLessThanOrEqual(
          1
        );
      }
      if (width === 390)
        await inspector.screenshot({ path: testInfo.outputPath('history-toolbar-mobile.png') });
    }
  });
}
test('Git History filters all or selected branches, expands commit files, and opens diffs', async ({
  page
}) => {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.6',
    true
  );
  let historyRequests = 0;
  let holdHistoryRefresh = false;
  let releaseHistoryRefresh: (() => void) | undefined;
  let releaseCommitFiles!: () => void;
  const commitFilesResponse = new Promise<void>((resolve) => {
    releaseCommitFiles = resolve;
  });
  let releaseRepositories!: () => void;
  const repositoriesReady = new Promise<void>((resolve) => {
    releaseRepositories = resolve;
  });
  await page.route('**/api/workspaces/workspace-1/git/fetch?**', (route) =>
    json(route, { fetchFailed: false, updated: false })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, { files: { entries: [], nextCursor: null, truncated: false } })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, async (route) => {
    await repositoriesReady;
    await json(route, {
      branch: 'main',
      changes: [],
      repositories: [
        {
          source: 'ROOT',
          repositoryPath: '',
          repositoryName: '根仓库',
          branch: 'main',
          changes: []
        },
        {
          source: 'SUBMODULE',
          repositoryPath: 'modules/child',
          repositoryName: 'modules/child',
          branch: 'main',
          changes: []
        }
      ]
    });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/git\/refs(?:\?.*)?$/, (route) =>
    json(route, {
      refs: [
        {
          name: 'refs/heads/main',
          displayName: 'main',
          kind: 'LOCAL',
          hash: 'a'.repeat(40),
          current: true
        },
        {
          name: 'refs/remotes/origin/main',
          displayName: 'origin/main',
          kind: 'REMOTE',
          hash: 'a'.repeat(40),
          current: false
        }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/git\/history(?:\?.*)?$/, async (route) => {
    historyRequests += 1;
    if (holdHistoryRefresh) {
      await new Promise<void>((resolve) => {
        releaseHistoryRefresh = resolve;
      });
      return json(route, { error: { code: 'HISTORY_REFRESH_FAILED' } }, 503);
    }
    return json(route, {
      commits: [
        {
          hash: 'a'.repeat(40),
          parents: [],
          subject: '初始化 Git History',
          authorName: 'Tester',
          authorEmail: 'test@example.invalid',
          committedAt: 1_900_000_000_000,
          refs: ['main', 'origin/main']
        }
      ],
      nextCursor: null
    });
  });
  await page.route(
    /\/api\/workspaces\/workspace-1\/git\/commits\/[a-f0-9]+\/files(?:\?.*)?$/,
    async (route) => {
      await commitFilesResponse;
      await json(route, {
        files: [
          { path: 'README.md', change: 'MODIFIED' },
          { path: 'src/history.ts', change: 'ADDED' },
          { path: 'src/photo.png', change: 'ADDED' },
          { path: 'src/nested/deeper.ts', change: 'MODIFIED' }
        ]
      });
    }
  );
  await page.route(
    /\/api\/workspaces\/workspace-1\/git\/commits\/[a-f0-9]+\/diff(?:\?.*)?$/,
    (route) =>
      json(route, {
        diff: {
          binary: false,
          text: 'diff --git a/src/history.ts b/src/history.ts\nindex 1111111..2222222 100644\n--- a/src/history.ts\n+++ b/src/history.ts\n@@ -1,3 +1,3 @@\n - Markdown context item\n-legacy\n-\n+history\n+',
          truncated: false
        }
      })
  );

  await page.goto('/console');
  await page.getByLabel('密码').fill('test-password');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: 'Git 历史' }).click();
  const repository = page.getByRole('combobox', { name: '选择 Git 仓库' });
  await expect(repository).toHaveText('请选择 Git 仓库');
  releaseRepositories();
  await expect(repository).toHaveText('根仓库');
  const branches = page.getByRole('combobox', { name: '选择 Git 分支' });
  await expect(branches).toHaveText('全部分支');
  await expect(page.getByText('初始化 Git History')).toBeVisible();
  await expect.poll(() => historyRequests).toBe(1);
  await expect(page.locator('.history-commit-row').first()).toHaveCSS('border-radius', '8px');
  holdHistoryRefresh = true;
  await page.getByRole('tab', { name: 'Git 变更' }).click();
  await page.getByRole('tab', { name: 'Git 历史' }).click();
  await expect.poll(() => historyRequests).toBe(2);
  await expect.poll(() => releaseHistoryRefresh !== undefined).toBe(true);
  await expect(page.getByText('初始化 Git History')).toBeVisible();
  releaseHistoryRefresh?.();
  const historyRefreshButton = page.getByRole('button', { name: '刷新 Git 历史', exact: true });
  await expect(historyRefreshButton).toBeEnabled();
  await expect(historyRefreshButton).toHaveAttribute('type', 'button');
  await expect(historyRefreshButton).toHaveClass(/file-explorer-utility-button/u);
  await expect(historyRefreshButton).toHaveClass(/mar-icon-action/u);
  await expect(historyRefreshButton).not.toHaveClass(/mar-ui-button/u);
  holdHistoryRefresh = false;
  await expect(page.getByText('初始化 Git History')).toBeVisible();
  await expect(page.getByText('aaaaaaaa')).toHaveCount(0);
  for (const [label, path] of [
    ['modules/child', 'modules/child'],
    ['根仓库', null]
  ] as const) {
    await repository.click();
    const request = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return (
        url.pathname.endsWith('/git/history') && url.searchParams.get('repositoryPath') === path
      );
    });
    await page.getByRole('option', { name: label, exact: true }).click();
    await request;
    await expect(repository).toHaveText(label);
  }
  await branches.click();
  await page.getByRole('option', { name: 'main', exact: true }).click();
  await expect(page.getByText('初始化 Git History')).toBeVisible();
  await page.getByText('初始化 Git History').click();
  const commitFilesLoading = page.locator('.history-files [role="status"]');
  await expect(commitFilesLoading.locator('[data-mar-icon="loading-action"]')).toBeVisible();
  await expect(commitFilesLoading.locator('.mar-busy-indicator')).toHaveCount(0);
  releaseCommitFiles();
  await expect(page.getByRole('button', { name: /README\.md/ })).toBeVisible();
  await expect(page.locator('.history-files .mar-ui-button').first()).toHaveCSS(
    'border-radius',
    '8px'
  );
  await expect(page.getByRole('button', { name: 'src', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /src\/history.ts/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'nested', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /src\/nested\/deeper.ts/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'src', exact: true }).click();
  await expect(page.getByRole('button', { name: /history\.ts/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'nested', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /deeper\.ts/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'nested', exact: true }).click();
  await expect(page.getByRole('button', { name: /deeper\.ts/ })).toBeVisible();
  const deeperRequests: string[] = [];
  await page
    .context()
    .route(/\/api\/workspaces\/workspace-1\/git\/commits\/[a-f0-9]+\/diff(?:\?.*)?$/, (route) => {
      const path = new URL(route.request().url()).searchParams.get('path');
      if (path === 'src/photo.png')
        return json(route, { diff: { binary: true, truncated: false } });
      if (path === 'src/nested/deeper.ts') {
        deeperRequests.push(route.request().url());
        if (deeperRequests.length === 2)
          return json(route, {
            diff: { binary: false, text: '@@ -1 +1 @@\n-before\n+recovered', truncated: false }
          });
        return json(
          route,
          {
            error: {
              code: 'GIT_DIFF_UNAVAILABLE',
              message: 'Cannot read the selected Diff.',
              requestId: 'request-popup-1'
            }
          },
          403
        );
      }
      return json(route, {
        diff: { binary: false, text: '@@ -1 +1 @@\n-before\n+history-popup', truncated: false }
      });
    });
  await page
    .context()
    .route(
      /\/api\/workspaces\/workspace-1\/git\/commits\/[a-f0-9]+\/files\/content(?:\?.*)?$/,
      (route) =>
        route.fulfill({
          status: 200,
          contentType: 'image/png',
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            'base64'
          )
        })
    );
  const historyPopupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: /history\.ts/ }).click({ modifiers: ['Control'] });
  const historyPopup = await historyPopupPromise;
  await expect(historyPopup).toHaveURL(/standaloneFile=1.*fileTabKind=HISTORY_DIFF.*commit=/);
  expect(new URL(historyPopup.url()).searchParams.getAll('refs')).toContain('refs/heads/main');
  await expect(historyPopup.getByRole('region', { name: 'src/history.ts Git 差异' })).toBeVisible();
  await expect(historyPopup.getByText('+history-popup')).toBeVisible();
  await historyPopup.locator('.unified-history-diff').click({ button: 'right' });
  await expect(historyPopup.getByRole('menuitem', { name: '复制' })).toBeVisible();
  await expect(historyPopup.getByRole('menuitem', { name: '粘贴' })).toBeDisabled();
  await expect(historyPopup.getByRole('menuitem', { name: '重新加载' })).toBeVisible();
  await historyPopup.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'src/history.ts Git 差异' })).toHaveCount(0);
  await page.getByRole('button', { name: /photo\.png/ }).click({ modifiers: ['Control'] });
  await expect(
    historyPopup.getByRole('tablist', { name: '文件预览标签' }).getByRole('tab')
  ).toHaveCount(2);
  const photo = historyPopup.getByRole('img', { name: 'src/photo.png' });
  await expect(photo).toBeVisible();
  await expect(photo).toHaveJSProperty('naturalWidth', 1);
  expect(
    new URL((await photo.getAttribute('src'))!, historyPopup.url()).searchParams.getAll('refs')
  ).toContain('refs/heads/main');
  await historyPopup.reload();
  await expect(historyPopup).toHaveURL(/standaloneFile=1.*path=src%2Fphoto\.png/);
  await expect(historyPopup.getByRole('img', { name: 'src/photo.png' })).toBeVisible();
  await historyPopup.close();
  const errorPopupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: /deeper\.ts/ }).click({ modifiers: ['Control'] });
  const errorPopup = await errorPopupPromise;
  const failure = errorPopup.locator('.file-preview-state');
  await expect(failure.getByRole('status')).toHaveText('无法读取此文件，请重试');
  await expect(failure).not.toContainText('GIT_DIFF_UNAVAILABLE');
  await expect(failure).not.toContainText('request-popup-1');
  await failure.getByRole('button', { name: '重试' }).click();
  await expect(errorPopup.getByText('+recovered')).toBeVisible();
  expect(deeperRequests).toHaveLength(2);
  expect(deeperRequests[1]).toBe(deeperRequests[0]);
  await errorPopup.close();
  await page.getByRole('button', { name: /history\.ts/ }).click();
  await expect(page.getByRole('dialog', { name: 'src/history.ts Git 差异' })).toBeVisible();
  await expect(page.getByText('当前 节点未返回新文件全文')).toHaveCount(0);
  await expect(page.locator('.unified-history-diff .is-deleted')).toHaveText([
    '--- a/src/history.ts',
    '-legacy',
    '-'
  ]);
  await expect(page.locator('.unified-history-diff .is-added')).toHaveText([
    '+++ b/src/history.ts',
    '+history',
    '+'
  ]);
  await expect(page.locator('.unified-history-diff .is-hunk')).toHaveText('@@ -1,3 +1,3 @@');
  await expect(page.locator('.unified-history-diff .is-meta')).toHaveText([
    'diff --git a/src/history.ts b/src/history.ts',
    'index 1111111..2222222 100644'
  ]);
  const historyDiffColors = await page.locator('.unified-history-diff').evaluate((element) => {
    const color = (selector: string): string =>
      getComputedStyle(element.querySelector<HTMLElement>(selector)!).color;
    return {
      added: color('.is-added'),
      deleted: color('.is-deleted'),
      metadata: color('.is-meta')
    };
  });
  expect(historyDiffColors.added).not.toBe(historyDiffColors.metadata);
  expect(historyDiffColors.deleted).not.toBe(historyDiffColors.metadata);
  await expect(
    page.locator('.unified-history-diff code > span').filter({ hasText: '- Markdown context item' })
  ).not.toHaveClass(/is-(added|deleted|mixed)/u);
});
test('Long-diff minimaps aggregate all changes while content line spacing stays stable', async ({
  page
}) => {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.95',
    true
  );
  const afterLines = Array.from({ length: 1_200 }, (_, index) =>
    index === 1_080
      ? `export const changed = '${'x'.repeat(2_000)}';`
      : `export const line${index} = ${index};`
  );
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, {
      files: {
        entries: [
          { path: 'alpha.ts', name: 'alpha.ts', kind: 'FILE', size: 16 },
          { path: 'beta.ts', name: 'beta.ts', kind: 'FILE', size: 15 }
        ],
        nextCursor: null,
        truncated: false
      }
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
    json(route, {
      branch: 'feature/minimap',
      changes: [
        { path: 'src/long.ts', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true }
      ],
      repositories: [
        {
          repositoryPath: '',
          repositoryName: '根仓库',
          source: 'ROOT',
          branch: 'feature/minimap',
          changes: [
            { path: 'src/long.ts', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true }
          ]
        }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/changes\/diff(?:\?.*)?$/, (route) =>
    json(route, {
      diff: {
        binary: false,
        afterText: `${afterLines.join('\n')}\n`,
        text: [
          'diff --git a/src/long.ts b/src/long.ts',
          '@@ -1081 +1081 @@',
          '-export const changed = "before";',
          `+${afterLines[1080]}`
        ].join('\n')
      }
    })
  );
  await page.route('**/api/workspaces/workspace-1/git/fetch?**', (route) =>
    json(route, { fetchFailed: false, updated: false })
  );
  const contentFor = (path: string) => `export const file = '${path}';\n`;
  await mockWorkspaceFileRelay(page.context(), 'node-1', 'workspace-1', (path) =>
    Buffer.from(contentFor(path))
  );
  await page.context().route('**/api/workspaces/workspace-1/files/read?**', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path')!;
    const content = contentFor(path);
    return json(route, {
      file: {
        path,
        encoding: 'utf-8',
        size: content.length,
        content,
        truncated: false,
        nextOffset: null,
        revision: 'a'.repeat(64)
      }
    });
  });
  await page
    .context()
    .route('**/api/workspaces/*/symbols/prepare?**', (route) =>
      json(route, { preparation: { state: 'UNAVAILABLE' } })
    );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const firstPopupPromise = page.waitForEvent('popup');
  await page
    .getByRole('tree', { name: '文件树' })
    .getByRole('treeitem', { name: /alpha\.ts/ })
    .click({ modifiers: ['Control'] });
  const changesPopup = await firstPopupPromise;
  await expect(changesPopup.getByRole('region', { name: 'alpha.ts 文件预览' })).toBeVisible();
  await expect(changesPopup.locator('.cm-content:visible')).toContainText('alpha.ts');
  await page
    .getByRole('tree', { name: '文件树' })
    .getByRole('treeitem', { name: /beta\.ts/ })
    .click({ modifiers: ['Control'] });
  const popupTabs = changesPopup.getByRole('tablist', { name: '文件预览标签' }).getByRole('tab');
  await expect(popupTabs).toHaveCount(2);
  await expect(changesPopup.getByRole('region', { name: 'beta.ts 文件预览' })).toBeVisible();
  await expect(changesPopup.locator('.cm-content:visible')).toContainText('beta.ts');
  await expect(changesPopup).toHaveURL(/path=beta\.ts/);
  await changesPopup.route(/\/api\/workspaces\/workspace-1\/changes\/diff(?:\?.*)?$/, (route) =>
    json(route, { diff: { binary: false, text: '@@ -1 +1 @@\n-before\n+changes-popup' } })
  );
  await page.getByRole('tab', { name: 'Git 变更' }).click();
  await expect(page.getByRole('tab', { name: 'Git 变更' })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page
    .getByRole('button', { name: '查看 src/long.ts 的 Diff' })
    .click({ modifiers: ['Control'] });
  await expect(popupTabs).toHaveCount(3);
  await expect(changesPopup.getByRole('region', { name: 'src/long.ts Git 差异' })).toBeVisible();
  await expect(changesPopup.getByText('+changes-popup')).toBeVisible();
  await changesPopup.close();
  await page.getByRole('button', { name: '查看 src/long.ts 的 Diff' }).click();

  const diff = page.getByRole('dialog', { name: 'src/long.ts Git 差异' });
  const minimapRows = diff.locator('.diff-minimap-row');
  await expect(minimapRows).toHaveCount(180);
  await expect(diff.locator('.diff-minimap-row.is-mixed')).toHaveCount(1);
  const workingTree = diff.getByLabel('工作树文件全文');
  await expect(workingTree.locator('.unified-diff-line')).toHaveCount(1_201);
  const minimapReservedWidth = await diff.evaluate((dialog) => {
    const code = dialog.querySelector<HTMLElement>('.unified-diff-code');
    const minimap = dialog.querySelector<HTMLElement>('.diff-minimap');
    return {
      paddingRight: Number.parseFloat(code === null ? '0' : getComputedStyle(code).paddingRight),
      minimapWidth: minimap?.offsetWidth ?? 0
    };
  });
  expect(
    Math.abs(minimapReservedWidth.paddingRight - minimapReservedWidth.minimapWidth)
  ).toBeLessThanOrEqual(1);
  const lineHeights = await workingTree
    .locator('.unified-diff-line')
    .evaluateAll((lines) =>
      [lines[0], lines[1], lines[1080]].map((line) => line?.getBoundingClientRect().height)
    );
  expect(lineHeights[0]).toBeCloseTo(lineHeights[1] ?? 0, 2);
  expect(lineHeights[1]).toBeCloseTo(lineHeights[2] ?? 0, 2);
  const minimapBounds = await diff.locator('.diff-minimap').boundingBox();
  expect(minimapBounds).not.toBeNull();
  await workingTree.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.mouse.move(
    (minimapBounds?.x ?? 0) + (minimapBounds?.width ?? 0) / 2,
    (minimapBounds?.y ?? 0) + 8
  );
  await page.mouse.down();
  await page.mouse.move(
    (minimapBounds?.x ?? 0) + (minimapBounds?.width ?? 0) / 2,
    (minimapBounds?.y ?? 0) + (minimapBounds?.height ?? 0) - 8
  );
  await page.mouse.up();
  await expect
    .poll(() =>
      workingTree.evaluate(
        (element) => element.scrollTop / Math.max(1, element.scrollHeight - element.clientHeight)
      )
    )
    .toBeGreaterThan(0.85);
  await workingTree.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event('scroll'));
  });
  const minimapViewportTopRatio = await diff
    .locator('.diff-minimap-viewport')
    .evaluate((element) => {
      const minimap = element.parentElement;
      return minimap === null ? 0 : (element as HTMLElement).offsetTop / minimap.clientHeight;
    });
  expect(minimapViewportTopRatio).toBeGreaterThan(0.85);
});
test('Ctrl-click opens linked-worktree files without diffs in standalone previews', async ({
  page
}) => {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.6',
    true
  );
  await page.context().route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
    json(route, {
      branch: 'main',
      repositories: [
        {
          repositoryPath: '',
          repositoryName: 'project',
          source: 'ROOT',
          branch: 'main',
          changes: []
        },
        {
          repositoryPath: '',
          repositoryName: 'linked-review',
          source: 'WORKTREE',
          worktreePath: '/srv/worktrees/linked-review',
          status: 'DIRTY',
          branch: 'agent/review',
          changes: [
            {
              path: 'notes/linked.txt',
              state: 'UNTRACKED',
              change: 'ADDED',
              diffAvailable: false
            }
          ]
        }
      ]
    })
  );
  let requestedWorktreePath: string | null = null;
  await page.context().route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) => {
    requestedWorktreePath = new URL(route.request().url()).searchParams.get('worktreePath');
    return json(route, {
      file: {
        path: 'notes/linked.txt',
        size: 24,
        encoding: 'utf-8',
        content: 'linked worktree preview\n',
        truncated: false,
        nextOffset: null
      }
    });
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: 'Git 变更' }).click();
  const popupPromise = page.waitForEvent('popup');
  await page
    .getByRole('button', { name: '预览 /srv/worktrees/linked-review/notes/linked.txt' })
    .click({ modifiers: ['Control'] });
  const popup = await popupPromise;
  await expect(popup).toHaveURL(/standaloneFile=1/);
  await expect(popup.getByRole('dialog', { name: 'notes/linked.txt 文件预览' })).toBeVisible();
  await expect(popup.locator('.cm-content')).toContainText('linked worktree preview');
  expect(requestedWorktreePath).toBe('/srv/worktrees/linked-review');
  await expect(page.getByRole('dialog', { name: 'notes/linked.txt 文件预览' })).toHaveCount(0);
  await popup.reload();
  await expect(popup).toHaveURL(/standaloneFile=1.*path=notes%2Flinked\.txt/);
  await expect(popup.getByRole('dialog', { name: 'notes/linked.txt 文件预览' })).toBeVisible();
  await expect(popup.locator('.cm-content')).toContainText('linked worktree preview');
  await popup.close();
});
