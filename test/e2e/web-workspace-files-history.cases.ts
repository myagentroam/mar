import { readFile } from 'node:fs/promises';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';
import { mockWorkspaceUploadRelay } from './support/mock-workspace-upload-relay.js';
import { expect, test, type Page } from '@playwright/test';
import type { RecentRun, ServerNotification } from '../../packages/protocol/src/index.js';
import {
  onePagePdf,
  onePixelPreview,
  recordWebm,
  silentWave
} from './support/file-preview-media.js';
import { json, mockConsoleApi, write } from './support/web-console-api.js';

// Git history, binary previews, uploads, notifications, and the resource tree

async function openNotifications(page: Page) {
  const trigger = page.getByRole('button', { name: '会话与通知', exact: true });
  await trigger.click();
  const activity = page.locator('.workbench-activity-panel:visible');
  const notificationsTab = activity.getByRole('tab', { name: '通知', exact: true });
  await notificationsTab.click();
  await expect(notificationsTab).toHaveAttribute('aria-selected', 'true');
  return activity.locator('.workbench-notification-content');
}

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

test('Supported binary files render in bounded preview windows and unknown types offer download only', async ({
  page
}) => {
  const fixtures = new Map([
    ['photo.png', onePixelPreview.body],
    ['manual.pdf', onePagePdf()],
    ['broken.pdf', Buffer.from('invalid')],
    ['letter.docx', await readFile(new URL('./support/fixtures/preview.docx', import.meta.url))],
    ['sheet.xlsx', await readFile(new URL('./support/fixtures/preview.xlsx', import.meta.url))],
    [
      'image.xlsx',
      await readFile(new URL('./support/fixtures/preview-image.xlsx', import.meta.url))
    ],
    ['broken.xlsx', Buffer.from('invalid')],
    ['truncated.xlsx', Buffer.from('504b0304', 'hex')],
    ['deck.pptx', await readFile(new URL('./support/fixtures/preview.pptx', import.meta.url))],
    [
      'chart.pptx',
      await readFile(new URL('./support/fixtures/preview-chart.pptx', import.meta.url))
    ],
    ['legacy.ppt', Buffer.from('d0cf11e0a1b11ae1', 'hex')],
    ['archive.bin', Buffer.alloc(8192)]
  ]);
  const externalRequests: string[] = [];
  await page.route('https://office-preview.example.invalid/**', (route) => {
    externalRequests.push(route.request().url());
    return route.abort();
  });
  const officeHttpReads: string[] = [];
  await page.route(/\/files\/content\?.*\bpath=[^&]*\.(docx|xlsx|pptx)(?:&|$)/, (route) => {
    officeHttpReads.push(route.request().url());
    return route.abort();
  });
  // The virtual grid paints cells on canvas; observe its actual text draw calls.
  await page.addInitScript(() => {
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth?) {
      const root = this.canvas.getRootNode();
      if (root instanceof ShadowRoot && root.host.classList.contains('file-spreadsheet-renderer')) {
        this.canvas.dataset.previewCellText = `${this.canvas.dataset.previewCellText ?? ''}|${text}`;
      }
      return original.call(this, text, x, y, maxWidth);
    };
  });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, {
      files: {
        entries: [...fixtures].map(([name, bytes]) => ({
          path: name,
          name,
          kind: 'FILE',
          size: bytes.byteLength,
          modifiedAt: 1
        })),
        nextCursor: null,
        truncated: false
      }
    })
  );
  const relay = await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    const bytes = fixtures.get(path);
    if (bytes === undefined) throw new Error(`Unexpected binary preview fixture: ${path}`);
    return bytes;
  });

  const photoRequests: URLSearchParams[] = [];
  await page.route(
    /\/api\/workspaces\/workspace-1\/files\/content\?.*\bpath=photo\.png(?:&|$)/,
    (route) => {
      photoRequests.push(new URL(route.request().url()).searchParams);
      return route.fulfill(onePixelPreview);
    }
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
  await page.getByRole('treeitem', { name: 'archive.bin' }).click();
  const archivePreview = page.getByRole('dialog', { name: 'archive.bin 文件预览' });
  await expect(archivePreview).toBeVisible();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'photo.png' }).click();
  const photoPreview = page.getByRole('dialog', { name: 'photo.png 文件预览' });
  const photo = photoPreview.locator('img.file-binary-preview');
  await expect(photo).toBeVisible();
  await expect(photo).toHaveJSProperty('naturalWidth', 1);
  expect(photoRequests.map((params) => Object.fromEntries(params))).toEqual([
    { nodeId: 'node-1', path: 'photo.png', maxWidth: '2560', maxHeight: '2560' }
  ]);
  expect(relay().descriptors.filter(({ resource }) => resource.path === 'photo.png')).toEqual([]);
  expect(
    relay()
      .descriptors.filter(({ resource }) => resource.path === 'archive.bin')
      .map(({ range }) => range)
  ).toEqual([{ offset: 0, length: 4096 }]);
  await expect(photoPreview).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(photoPreview).toBeHidden();
  await page.getByRole('treeitem', { name: 'archive.bin' }).click();
  await expect(archivePreview.getByRole('status')).toHaveText('此文件类型不支持预览');
  await expect(archivePreview.getByRole('button', { name: '下载文件' }).first()).toBeVisible();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'manual.pdf' }).click();
  const pdfPreview = page.getByRole('dialog', { name: 'manual.pdf 文件预览' });
  await expect(pdfPreview).toBeVisible();
  const originalViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.setViewportSize({ width: 980, height: 720 });
  const pdfCanvas = pdfPreview.locator('canvas.pdf-file-preview-page');
  await expect(pdfCanvas).toBeVisible();
  await expect(pdfPreview.getByText('无法预览此文件')).toHaveCount(0);
  await expect(pdfPreview.getByText('正在加载中…')).toHaveCount(0);
  await expect
    .poll(() =>
      pdfCanvas.evaluate(
        (canvas) =>
          (canvas as HTMLCanvasElement).width > 300 && (canvas as HTMLCanvasElement).height > 150
      )
    )
    .toBe(true);
  await expect(pdfPreview.locator('iframe')).toHaveCount(0);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.setViewportSize(originalViewport);
  await page.getByRole('treeitem', { name: 'broken.pdf' }).click();
  const brokenPreview = page.getByRole('dialog', { name: 'broken.pdf 文件预览' });
  await expect(brokenPreview.getByText('无法预览此文件', { exact: true })).toBeVisible();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'letter.docx' }).click();
  const word = page.frameLocator('.file-document-renderer');
  await expect(word.getByText('MAR Word preview fixture')).toBeVisible();
  await expect(word.getByText('Read on without pagination')).toBeInViewport();
  await expect(word.locator('section.docx')).toHaveCount(1);
  await expect(word.getByText('Imported HTML must not render')).toHaveCount(0);
  await expect(word.locator('a[href]')).toHaveCount(0);
  await word.getByText('External reference').click();
  expect(externalRequests).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(page.locator('.file-document-renderer')).toHaveCount(0);
  for (const filename of ['broken.xlsx', 'truncated.xlsx']) {
    await page.getByRole('treeitem', { name: filename }).click();
    const badWorkbook = page.getByRole('dialog', { name: `${filename} 文件预览` });
    await expect(badWorkbook.getByText('无法预览此文件', { exact: true })).toBeVisible();
    await expect(badWorkbook.getByRole('button', { name: '下载文件' }).first()).toBeVisible();
    await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  }
  await page.getByRole('treeitem', { name: 'image.xlsx' }).click();
  const workbookWithImage = page.getByRole('dialog', { name: 'image.xlsx 文件预览' });
  const lightbox = workbookWithImage.locator('.excel-image-lightbox');
  const focusedGrid = workbookWithImage.locator('.e-virt-table-container:focus-within');
  // Images are painted above the grid with pointer-events disabled; the grid
  // handles real double clicks at the image's location.
  const openImage = () =>
    workbookWithImage.locator('.excel-image').first().dblclick({ force: true });
  await openImage();
  await expect(lightbox).toBeVisible();
  const closeImage = lightbox.getByRole('button');
  await expect(closeImage).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(closeImage).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(closeImage).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(lightbox).toBeHidden();
  await expect(workbookWithImage).toBeVisible();
  await expect(focusedGrid).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(workbookWithImage).toBeHidden();

  await page.getByRole('treeitem', { name: 'image.xlsx' }).click();
  const desktopState = await page.evaluate(() => history.state);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => history.state)).not.toEqual(desktopState);
  const workbookState = await page.evaluate(() => history.state);
  await openImage();
  await expect(lightbox).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.state)).not.toEqual(workbookState);
  await page.evaluate(() => history.back());
  await expect(lightbox).toBeHidden();
  await expect(workbookWithImage).toBeVisible();
  await expect(focusedGrid).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.state)).toEqual(workbookState);
  await page.evaluate(() => history.back());
  await expect(workbookWithImage).toBeHidden();
  await page.setViewportSize(originalViewport);

  await page.getByRole('treeitem', { name: 'sheet.xlsx' }).click();
  const spreadsheetPreview = page.getByRole('dialog', { name: 'sheet.xlsx 文件预览' });
  await expect(spreadsheetPreview.locator('.excel-wrapper')).toHaveAttribute(
    'data-spreadsheet-theme',
    'light'
  );
  await expect(
    spreadsheetPreview.locator('canvas[data-preview-cell-text*="MAR Excel fixture"]')
  ).toBeVisible();
  await expect(
    spreadsheetPreview.locator('canvas[data-preview-cell-text*="|42|"]').first()
  ).toBeVisible();
  await spreadsheetPreview.getByRole('button', { name: 'Second Sheet' }).click();
  await expect(
    spreadsheetPreview.locator('canvas[data-preview-cell-text*="Second sheet fixture"]')
  ).toBeVisible();
  const [contentHeight, officeHeight, excelHeight] = await Promise.all([
    spreadsheetPreview
      .locator('.mar-file-preview-content')
      .evaluate((element) => element.getBoundingClientRect().height),
    spreadsheetPreview
      .locator('.file-office-preview')
      .evaluate((element) => element.getBoundingClientRect().height),
    spreadsheetPreview
      .locator('.excel-wrapper')
      .evaluate((element) => element.getBoundingClientRect().height)
  ]);
  const spreadsheetLayout = { contentHeight, officeHeight, excelHeight };
  expect(spreadsheetLayout.officeHeight).toBeGreaterThan(spreadsheetLayout.contentHeight - 40);
  expect(spreadsheetLayout.excelHeight).toBeGreaterThan(spreadsheetLayout.officeHeight - 4);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.setViewportSize({ width: 1600, height: 600 });
  await page.getByRole('treeitem', { name: 'deck.pptx' }).click();
  const presentationPreview = page.getByRole('dialog', { name: 'deck.pptx 文件预览' });
  await expect(presentationPreview.getByText('MAR preview fixture', { exact: true })).toBeVisible();
  const presentationLayout = await presentationPreview
    .locator('.file-presentation-renderer')
    .evaluate((element) => {
      const renderer = element.getBoundingClientRect();
      const office = element.parentElement!.getBoundingClientRect();
      return {
        rendererWidth: renderer.width,
        rendererHeight: renderer.height,
        officeWidth: office.width,
        officeHeight: office.height
      };
    });
  expect(presentationLayout.rendererHeight).toBeGreaterThan(presentationLayout.officeHeight - 4);
  expect(presentationLayout.rendererWidth).toBeLessThanOrEqual(
    (presentationLayout.officeHeight * 16) / 9 + 2
  );
  expect(presentationLayout.rendererWidth).toBeLessThan(presentationLayout.officeWidth - 100);
  await presentationPreview.locator('.file-presentation-renderer').hover();
  await page.mouse.wheel(0, 10_000);
  await expect(presentationPreview.getByText('MAR slide 8', { exact: true })).toBeInViewport();
  await page.mouse.wheel(0, -10_000);
  await expect(
    presentationPreview.getByText('MAR preview fixture', { exact: true })
  ).toBeInViewport();
  await expect(presentationPreview.locator('.bb-bar')).toHaveCount(0);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'chart.pptx' }).click();
  const chartPreview = page.getByRole('dialog', { name: 'chart.pptx 文件预览' });
  await expect(chartPreview.getByText('Revenue by region', { exact: true })).toBeVisible();
  // Both data bars must be rendered, not just the chart frame and axes.
  await expect(chartPreview.locator('.bb-bar')).toHaveCount(2);
  // Preview does not create an HTML tooltip from document-provided labels.
  await chartPreview.locator('.bb-bar').first().hover({ force: true });
  await expect(chartPreview.locator('.bb-tooltip')).toHaveCount(0);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await page.getByRole('treeitem', { name: 'legacy.ppt' }).click();
  const legacyPreview = page.getByRole('dialog', { name: 'legacy.ppt 文件预览' });
  await expect(legacyPreview.getByRole('status')).toHaveText('此文件类型不支持预览');
  await expect(legacyPreview.getByRole('button', { name: '下载文件' }).first()).toBeVisible();
  for (const path of ['letter.docx', 'sheet.xlsx', 'image.xlsx', 'deck.pptx', 'chart.pptx']) {
    expect(relay().descriptors.some(({ resource }) => resource.path === path)).toBe(true);
  }
  expect(officeHttpReads).toEqual([]);
});

test('Audio and video previews use HTTP Range and support playback and audio seeking', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const audio = silentWave();
  const files = new Map<string, Buffer>([['sound.wav', audio]]);
  const ranges: { path: string; range: string | undefined }[] = [];
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, {
      files: {
        entries: [...files].map(([path, bytes]) => ({
          path,
          name: path,
          kind: 'FILE',
          size: bytes.length,
          modifiedAt: 1
        })),
        nextCursor: null,
        truncated: false
      }
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/files\/content(?:\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).searchParams.get('path') ?? '';
    const bytes = files.get(path)!;
    const range = route.request().headers()['range'];
    ranges.push({ path, range });
    const match = /^bytes=(\d+)-(\d*)$/u.exec(range ?? '');
    const start = match === null ? 0 : Number(match[1]);
    const requestedEnd = match?.[2]
      ? Math.min(Number(match[2]), bytes.length - 1)
      : bytes.length - 1;
    const end = path.endsWith('.wav')
      ? Math.min(requestedEnd, start + 512 * 1024 - 1)
      : requestedEnd;
    return route.fulfill({
      status: match === null ? 200 : 206,
      contentType: path.endsWith('.wav') ? 'audio/wav' : 'video/webm',
      headers: {
        'accept-ranges': 'bytes',
        'content-length': String(end - start + 1),
        ...(match === null ? {} : { 'content-range': `bytes ${start}-${end}/${bytes.length}` })
      },
      body: bytes.subarray(start, end + 1)
    });
  });
  await page.goto('/console');
  files.set('clip.webm', await recordWebm(page));
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  for (const [path, tag] of [
    ['sound.wav', 'audio'],
    ['clip.webm', 'video']
  ] as const) {
    await page.getByRole('treeitem', { name: path }).click();
    const preview = page.getByRole('dialog', { name: `${path} 文件预览` });
    const player = preview.locator(tag);
    await expect(player).toBeVisible();
    await expect(player).toHaveAttribute('src', /\/files\/content\?/u);
    await expect
      .poll(() => player.evaluate((element: HTMLMediaElement) => element.readyState))
      .toBeGreaterThanOrEqual(2);
    expect(
      ranges.some((request) => request.path === path && request.range?.startsWith('bytes='))
    ).toBe(true);
    await player.evaluate(async (element: HTMLMediaElement) => {
      element.muted = true;
      await element.play();
    });
    await expect
      .poll(() => player.evaluate((element: HTMLMediaElement) => element.currentTime))
      .toBeGreaterThan(0);
    await player.evaluate((element: HTMLMediaElement) => element.pause());
    if (tag === 'audio') {
      const requestsBeforeSeek = ranges.length;
      await player.evaluate((element: HTMLMediaElement) => {
        element.currentTime = 120;
      });
      await expect
        .poll(() =>
          ranges
            .slice(requestsBeforeSeek)
            .some(
              (request) =>
                request.path === path &&
                Number(/^bytes=(\d+)-/u.exec(request.range ?? '')?.[1]) > 100 * 88200
            )
        )
        .toBe(true);
      await expect
        .poll(() => player.evaluate((element: HTMLMediaElement) => element.seeking))
        .toBe(false);
      expect(await player.evaluate((element: HTMLMediaElement) => element.currentTime)).toBeCloseTo(
        120
      );
    }
    expect(await player.evaluate((element: HTMLMediaElement) => element.error)).toBeNull();
    await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  }
});

test('Reload marks uploads interrupted in notifications, permits resume or deletion, and collapses completed entries', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.addInitScript(() => {
    const now = Date.now();
    window.localStorage.setItem(
      'mar.workbench.notifications.v1.admin',
      JSON.stringify([
        {
          id: 'run:node-1:previous',
          kind: 'run',
          title: '历史通知',
          message: '不应出现在新通知预览中。',
          createdAt: now - 1_000,
          updatedAt: now - 1_000,
          expiresAt: now + 60_000,
          read: true
        }
      ])
    );
    window.sessionStorage.setItem(
      'mar.account.v1.1.mar.workspace-upload-tasks',
      JSON.stringify([
        {
          id: 'resume-task',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          directory: 'src',
          name: 'paused.txt',
          size: 2,
          overwrite: false,
          uploadId: 'upload-resume',
          receivedBytes: 1,
          status: 'UPLOADING'
        },
        {
          id: 'delete-task',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          directory: '',
          name: 'remove.txt',
          size: 1,
          overwrite: false,
          uploadId: 'upload-delete',
          receivedBytes: 0,
          status: 'UPLOADING'
        }
      ])
    );
  });
  await page.route('**/api/workspaces/workspace-1/uploads/upload-resume?nodeId=node-1', (route) =>
    json(route, {
      upload: { uploadId: 'upload-resume', path: 'src/paused.txt', receivedBytes: 1, size: 2 }
    })
  );
  await mockWorkspaceUploadRelay(page, {
    offset: () => 1,
    received: (upload, body) => {
      expect(upload.uploadId).toBe('upload-resume');
      expect(body).toEqual(Buffer.from('b'));
    }
  });
  await page.route('**/api/workspaces/workspace-1/uploads/upload-resume/complete', (route) =>
    json(route, { upload: { receivedBytes: 2 } })
  );
  await page.route('**/api/workspaces/workspace-1/uploads/upload-delete/cancel', (route) =>
    write(route, writes, { cancelled: true })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.locator('.workbench-activity-center')).not.toHaveClass(/mobile-mode/);
  const transfer = await openNotifications(page);
  const interruptedUploads = transfer.locator('.workbench-notification-upload');
  await expect(interruptedUploads).toHaveCount(2);
  await expect(interruptedUploads).toContainText(['已中断', '已中断']);
  await expect(transfer.getByRole('button', { name: '恢复', exact: true })).toHaveCount(2);
  await page.getByRole('heading', { name: '选择一个工作区' }).click();
  await expect(transfer).toBeHidden();
  await openNotifications(page);
  await transfer.getByRole('button', { name: '删除 remove.txt' }).click();
  await expect(transfer.getByText('remove.txt', { exact: true })).toHaveCount(0);

  const chooser = page.waitForEvent('filechooser');
  await transfer.getByRole('button', { name: '恢复', exact: true }).click();
  await (
    await chooser
  ).setFiles({ name: 'paused.txt', mimeType: 'text/plain', buffer: Buffer.from('ab') });
  await expect(transfer.getByText('文件上传完成', { exact: true })).toBeVisible();
  await expect(transfer.locator('.workbench-notification-list > li')).toHaveCount(1);
  await expect(transfer.getByText('历史通知', { exact: true })).toHaveCount(0);
  await expect(transfer.locator('time')).toHaveCount(1);
  await expect(transfer.locator('.workbench-notification-list > li')).not.toHaveClass(/unread/);
  await expect(transfer.getByRole('button', { name: '全部标记已读' })).toHaveCount(0);
  const completedDelete = transfer.getByRole('button', {
    name: '删除通知 文件上传完成',
    exact: true
  });
  await expect(completedDelete).toBeVisible();
  await expect(completedDelete).toBeEnabled();
  await expect(transfer).toBeVisible();
  expect(writes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ url: expect.stringContaining('/uploads/upload-delete/cancel') })
    ])
  );
});

test('An unread Work notification opens from Conversations despite a failed list refresh', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/conversation-templates', (route) => json(route, { templates: [] }));
  const now = Date.now();
  const row: ServerNotification = {
    id: 'work-run',
    kind: 'run',
    title: '工作区：对话模式',
    message: '运行已完成，点击查看相关会话。',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + 60_000,
    read: false,
    target: {
      targetType: 'WORKSPACE_SESSION',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1'
    }
  };
  let failRefresh = false;
  await page.route('**/api/notifications', (route) =>
    failRefresh ? route.fulfill({ status: 503 }) : json(route, { notifications: [row] })
  );
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await expect(page.locator('.activity-entry-count')).toHaveText('1');
  await expect(page).toHaveURL(/view=conversations/);
  failRefresh = true;
  const failed = page.waitForResponse(
    (r) => r.url().endsWith('/api/notifications') && r.status() === 503
  );
  const panel = await openNotifications(page);
  await failed;
  await panel.getByText(row.title).click();
  await expect(page).not.toHaveURL(/view=conversations/);
  await expect(page.getByText('正在同步对话', { exact: true })).toBeVisible();
});

test('Notifications use full timestamps even within the same calendar day', async ({ page }) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const today = new Date();
  today.setHours(7, 43, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(19, 1, 0, 0);
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [
        {
          id: 'run:node-1:today',
          kind: 'run',
          title: '今天通知',
          message: '今天的通知。',
          createdAt: today.valueOf(),
          updatedAt: today.valueOf(),
          expiresAt: Date.now() + 60_000,
          read: true,
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            sessionId: 'session-today'
          }
        },
        {
          id: 'run:node-1:yesterday',
          kind: 'run',
          title: '昨天通知',
          message: '昨天的通知。',
          createdAt: yesterday.valueOf(),
          updatedAt: yesterday.valueOf(),
          expiresAt: Date.now() + 60_000,
          read: true,
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            sessionId: 'session-yesterday'
          }
        }
      ],
      recentRuns: []
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const center = await openNotifications(page);
  const notificationItems = center.locator('.workbench-notification-list > li');
  const expectedTimes = await page.evaluate(
    (values) =>
      values.map((value) =>
        new Date(value - new Date(value).getTimezoneOffset() * 60_000)
          .toISOString()
          .slice(0, 19)
          .replace('T', ' ')
      ),
    [today.valueOf(), yesterday.valueOf()]
  );
  await expect(notificationItems.filter({ hasText: '今天通知' }).locator('time')).toHaveText(
    expectedTimes[0]!
  );
  await expect(notificationItems.filter({ hasText: '昨天通知' }).locator('time')).toHaveText(
    expectedTimes[1]!
  );
});

test('Recent runs show their own count, status tags and cumulative duration', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 740 });
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const now = Date.now();
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [],
      recentRuns: [
        {
          nodeId: 'node-1',
          runId: 'run-recent',
          workspaceId: 'workspace-1',
          workspaceName: 'my-agent-roam',
          sessionId: 'session-1',
          sessionTitle: '状态展示与长标题可读性覆盖',
          userMessage: '继续完成当前任务',
          runner: 'codex',
          status: 'RUNNING',
          createdAt: now - 2_000,
          startedAt: now - 3 * 60_000 - 1_000,
          completedAt: null,
          sortAt: now - 3 * 60_000 - 1_000,
          updatedAt: now,
          version: 1
        }
      ]
    })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const activity = page.getByRole('button', { name: '会话与通知', exact: true });
  await expect(activity.locator('.activity-entry-running')).toBeVisible();
  await expect(activity.locator('.activity-entry-count')).toHaveCount(0);
  await expect(activity).toHaveAccessibleDescription('活动任务：1, 0 条未读通知');
  const recentSessionsIcon = page
    .getByRole('button', { name: '会话与通知', exact: true })
    .locator('svg');
  await expect(recentSessionsIcon).toBeVisible();
  await expect(recentSessionsIcon).toHaveAttribute('aria-hidden', 'true');
  const task = page
    .getByRole('region', { name: '最近运行', exact: true })
    .locator('.recent-sessions-list > li');
  const rail = page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button');
  for (const [index, label] of ['会话与通知', '工作', '对话', '自动化'].entries()) {
    await expect(rail.nth(index)).toHaveAccessibleName(label);
  }
  await activity.click();
  await task.locator('.recent-session-title').hover();
  await expect(page.getByRole('tooltip')).toHaveText('my-agent-roam: 状态展示与长标题可读性覆盖');
  await activity.click();
  await expect(task).toBeHidden();
  await page.setViewportSize({ width: 320, height: 740 });
  await expect(page.locator('.workbench-activity-center')).toHaveClass(/mobile-mode/);
  await activity.click();
  await page
    .locator('.workbench-activity-panel:visible')
    .getByRole('tab', { name: '最近运行', exact: true })
    .click();
  await expect(task.locator('.recent-run-source')).toHaveText('工作');
  await expect(task.locator('.recent-session-title')).toHaveText('状态展示与长标题可读性覆盖');
  await expect(task.locator('.recent-run-workspace')).toHaveText('my-agent-roam');
  await expect(task).toContainText('继续完成当前任务');
  const textGeometry = await task.evaluate((element) => {
    const row = element.getBoundingClientRect();
    const title = element.querySelector('.recent-session-title')!.getBoundingClientRect();
    const status = element.querySelector('.mar-activity-tag')!.getBoundingClientRect();
    const summary = element.querySelector('small')!.getBoundingClientRect();
    return {
      rowWidth: row.width,
      titleWidth: title.width,
      titleRight: title.right,
      statusLeft: status.left,
      summaryWidth: summary.width
    };
  });
  expect(textGeometry.titleWidth).toBeGreaterThan(textGeometry.rowWidth / 2);
  expect(textGeometry.titleRight).toBeLessThanOrEqual(textGeometry.statusLeft);
  expect(textGeometry.summaryWidth).toBeGreaterThan(textGeometry.rowWidth * 0.75);
  await expect(task.locator('.mar-activity-tag')).toHaveText('运行中');
  await expect(task.locator('.mar-activity-tag')).toHaveAttribute('data-type', 'success');
  const runningColors = await task.locator('.mar-activity-tag').evaluate((element) => {
    const reference = document.createElement('span');
    reference.style.color = 'var(--mar-color-success-text)';
    element.append(reference);
    const colors = {
      actual: getComputedStyle(element).color,
      expected: getComputedStyle(reference).color
    };
    reference.remove();
    return colors;
  });
  expect(runningColors.actual).toBe(runningColors.expected);
  await expect(task.locator('time')).toHaveText(
    /^已运行 3m · (?:[0-9]{4}-[0-9]{2}-[0-9]{2} )?[0-9]{2}:[0-9]{2}:[0-9]{2} 启动$/
  );
  await task.getByRole('button').click();
  await expect(page.getByRole('region', { name: '最近运行', exact: true })).toBeHidden();
  await page.getByRole('button', { name: '打开会话列表', exact: true }).click();
  await expect(page.locator('.session-link.selected')).toHaveCount(1);
});

for (const mobile of [false, true]) {
  for (const notificationCount of [0, 30]) {
    test(`Recent runs remain separate from notifications and fit the viewport: ${mobile ? 'mobile' : 'desktop'}-${notificationCount} notifications`, async ({
      page
    }, testInfo) => {
      const viewport = { width: mobile ? 390 : 1365, height: mobile ? 844 : 900 };
      await page.setViewportSize(viewport);
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      const now = Date.now();
      let taskCount = 30;
      let activeStatus = 'RUNNING';
      await page.route('**/api/notifications', (route) =>
        json(route, {
          notifications: Array.from({ length: notificationCount }, (_, index) => ({
            id: `notification-${index}`,
            kind: 'run',
            title: `Notification ${index}`,
            message: 'Open the related session.',
            target: {
              targetType: 'WORKSPACE_SESSION',
              nodeId: 'node-1',
              workspaceId: 'workspace-1',
              sessionId: `session-${index}`
            },
            read: true,
            createdAt: now,
            updatedAt: now,
            expiresAt: now + 60_000
          })),
          recentRuns: Array.from({ length: taskCount }, (_, index) => ({
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            workspaceName: 'Workspace',
            sessionId: `session-${index}`,
            sessionTitle: `Task ${index}`,
            userMessage: `Message ${index}`,
            runId: `run-${index}`,
            runner: 'codex',
            status: index === taskCount - 1 ? activeStatus : 'SUCCEEDED',
            createdAt: now - index * 1000,
            startedAt: now - index * 1000,
            sortAt: now - index * 1000,
            completedAt: index === taskCount - 1 ? null : now - (taskCount - index) * 100,
            updatedAt: now,
            version: 1
          }))
        })
      );
      await page.goto('/console');
      await page.getByRole('button', { name: '进入控制台' }).click();
      const trigger = page.getByRole('button', { name: '会话与通知', exact: true });
      await expect(trigger.locator('.activity-entry-running')).toBeVisible();
      await expect(trigger.locator('.activity-entry-count')).toHaveCount(0);
      await expect(trigger).toHaveAccessibleDescription('活动任务：1, 0 条未读通知');
      await trigger.click();
      const panel = page.getByRole('region', { name: '最近运行', exact: true });
      const tasks = panel.locator('.recent-sessions-list > li');
      await expect(tasks).toHaveCount(30);
      await expect(tasks.first().locator('.mar-activity-tag')).toHaveAttribute(
        'data-type',
        'success'
      );
      await expect(tasks.nth(1).locator('.mar-activity-tag')).toHaveAttribute('data-type', 'info');
      if (mobile) await expect(page.locator('.workbench-activity-panel.mobile-mode')).toBeVisible();
      else
        await expect(page.locator('.workbench-activity-popover:visible')).toHaveCSS('opacity', '1');
      await expect(tasks.nth(0).locator('.recent-session-title')).toHaveText('Task 29');
      await expect(tasks.nth(0).locator('.recent-run-workspace')).toHaveText('Workspace');
      await expect(tasks.nth(1).locator('.recent-session-title')).toHaveText('Task 28');
      await expect(tasks.nth(1).locator('.recent-run-workspace')).toHaveText('Workspace');
      await expect(tasks.nth(29).locator('.recent-session-title')).toHaveText('Task 0');
      await expect(tasks.nth(29).locator('.recent-run-workspace')).toHaveText('Workspace');
      const checkBounds = async () => {
        await expect
          .poll(() =>
            panel.evaluate((element, isMobile) => {
              const bounds = element.getBoundingClientRect();
              if (isMobile) {
                const drawer = element.closest('.workspace-tree')?.getBoundingClientRect();
                return (
                  drawer !== undefined &&
                  bounds.top >= drawer.top &&
                  bounds.bottom <= drawer.bottom &&
                  bounds.left >= drawer.left &&
                  bounds.right <= drawer.right &&
                  bounds.top >= 0 &&
                  bounds.bottom <= window.innerHeight &&
                  bounds.left >= 0 &&
                  bounds.right <= window.innerWidth
                );
              }
              return (
                bounds.top >= 8 &&
                bounds.bottom <= window.innerHeight - 8 &&
                bounds.left >= 8 &&
                bounds.right <= window.innerWidth - 8
              );
            }, mobile)
          )
          .toBe(true);
      };
      await checkBounds();
      const list = panel.locator('.recent-sessions-list');
      expect(await list.evaluate((element) => element.clientHeight)).toBeGreaterThan(264);
      await tasks.last().scrollIntoViewIfNeeded();
      await expect(tasks.last()).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath('recent-sessions.png'),
        animations: 'disabled'
      });
      await page.setViewportSize({ ...viewport, height: 300 });
      await checkBounds();
      await tasks.first().scrollIntoViewIfNeeded();
      await expect(tasks.first()).toBeInViewport();
      await tasks.last().scrollIntoViewIfNeeded();
      await expect(tasks.last()).toBeInViewport();
      await trigger.click();
      const notificationsPanel = await openNotifications(page);
      const activityPanel = page.locator('.workbench-activity-panel:visible');
      await expect(activityPanel.locator('.activity-recent-content[role="tabpanel"]')).toBeHidden();
      await expect(activityPanel.locator('.recent-sessions-list')).toHaveCount(0);
      await expect(notificationsPanel.locator('.workbench-notification-list > li')).toHaveCount(
        notificationCount
      );
      if (notificationCount > 0) {
        const notifications = notificationsPanel.locator('.workbench-notification-list > li');
        await notifications.last().scrollIntoViewIfNeeded();
        await expect(notifications.last()).toBeInViewport();
      }
      await trigger.click();
      await expect(notificationsPanel).toBeHidden();
      await expect(panel).toBeHidden();
      taskCount = 1;
      await page.setViewportSize(viewport);
      await trigger.click();
      await expect(tasks).toHaveCount(1);
      await expect(trigger.locator('.activity-entry-running')).toBeVisible();
      await expect(trigger.locator('.activity-entry-count')).toHaveCount(0);
      expect(
        await panel.evaluate((element) => element.getBoundingClientRect().bottom)
      ).toBeLessThan(viewport.height - 50);
      await trigger.click();
      await expect(panel).toBeHidden();
      for (const [status, label] of [
        ['RUNNING', '运行中'],
        ['CANCELLING', '停止中'],
        ['SUCCEEDED', '已完成'],
        ['FAILED', '失败'],
        ['CANCELLED', '已取消'],
        ['INTERRUPTED', '已中断']
      ] as const) {
        activeStatus = status;
        await trigger.click();
        await expect(tasks).toHaveCount(1);
        await expect(tasks.first().locator('.mar-activity-tag')).toHaveText(label);
        const active = status === 'RUNNING' || status === 'CANCELLING';
        await expect(trigger).toHaveAccessibleDescription(
          `活动任务：${active ? 1 : 0}, 0 条未读通知`
        );
        await expect(trigger.locator('.activity-entry-running')).toHaveCount(active ? 1 : 0);
        await expect(trigger.locator('.activity-entry-count')).toHaveCount(0);
        if (status === 'SUCCEEDED') {
          await expect(tasks.first().locator('.mar-activity-tag')).toHaveText('已完成');
          await expect(tasks.first().locator('.mar-activity-tag')).toHaveAttribute(
            'data-type',
            'info'
          );
        }
        await trigger.click();
        await expect(panel).toBeHidden();
      }
      taskCount = 0;
      await trigger.click();
      await expect(tasks).toHaveCount(0);
      await expect(panel).toContainText('暂无最近运行');
      await expect(trigger.locator('.activity-entry-running')).toHaveCount(0);
      await expect(trigger.locator('.activity-entry-count')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(panel).toBeHidden();
    });
  }
}

test('Resource trees support expansion, Workspace drag ordering, Element icons, and safe unregistration', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.unroute('**/api/nodes');
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: true,
          disabled: false,
          workspaceCreatable: true,
          capabilities: {
            codex: { available: true, version: '0.146' },
            claudeCode: { available: true, version: '2.1' }
          }
        }
      ]
    })
  );
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'GIT_WORKSPACE' },
        { id: 'workspace-2', path: '/second', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-2\?nodeId=node-1$/, (route) =>
    write(route, writes, { workspace: { id: 'workspace-2' } })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();

  await expect(page.getByRole('button', { name: '收起工作区' })).toBeVisible();
  await expect(page.locator('.activity-rail .nav-menu-button').first()).toHaveCSS(
    'cursor',
    'pointer'
  );
  await expect(page.locator('.tree-node').first()).toHaveCSS('cursor', 'pointer');
  await expect(page.locator('.workspace-branch-button').first()).toHaveCSS('cursor', 'grab');
  await expect(page.locator('.node-tree-actions [data-mar-icon]')).toHaveCount(1);

  await page.getByRole('button', { name: 'project', exact: true }).click();
  const selectedWorkspace = page.locator('.workspace-branches > li.selected');
  await expect(selectedWorkspace).toBeVisible();
  await expect(selectedWorkspace).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  const workspaces = page.locator('.workspace-branches > li');
  const sourceWorkspace = workspaces.filter({ hasText: 'project' });
  const targetWorkspace = workspaces.filter({ hasText: 'second' });
  await sourceWorkspace.dragTo(targetWorkspace);
  await expect(
    page
      .locator('.workspace-branches > li')
      .evaluateAll((items) => items.map((item) => item.textContent?.trim()))
  ).resolves.toEqual(['second', 'project']);

  const secondWorkspace = page.locator('.workspace-branches > li').filter({ hasText: 'second' });
  await secondWorkspace.hover();
  await secondWorkspace.getByRole('button', { name: '工作区操作' }).click();
  await page.getByRole('menu', { name: '工作区操作' }).getByRole('menuitem').last().click();
  await page.getByRole('button', { name: '移除工作区' }).click();
  await expect(page.locator('.workspace-branches > li').filter({ hasText: 'second' })).toHaveCount(
    0
  );
  expect(writes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        url: expect.stringContaining('/api/workspaces/workspace-2?nodeId=node-1'),
        csrf: 'csrf-1'
      })
    ])
  );
});
