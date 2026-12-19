import { expect, test } from '@playwright/test';
import { selectMobileMode } from './support/mobile-mode.js';
import { json, mockConsoleApi } from './support/web-console-api.js';

test('Scheduled task cards replace desktop pages and append mobile pages with retry', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['session.schedule'], []);
  const tasks = Array.from({ length: 25 }, (_, index) => ({
    id: `task-${index + 1}`,
    name: `Schedule ${index + 1}`,
    nodeId: 'node-1',
    nodeName: 'Node A',
    workspaceId: 'workspace-1',
    workspaceName: 'Project',
    sessionId: null,
    targetKind: 'newSession',
    enabled: false,
    nextRunAt: null,
    mine: true
  }));
  const reads: number[] = [];
  let failNext = false;
  await page.route(/\/api\/automations(?:\?.*)?$/, (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.has('cursor')).toBe(false);
    const pageNumber = Number(query.get('page'));
    reads.push(pageNumber);
    if (pageNumber === 2 && failNext) {
      failNext = false;
      return json(
        route,
        { error: { code: 'TEST_READ_FAILED', message: 'Task list unavailable.' } },
        500
      );
    }
    return json(route, {
      items: tasks.slice((pageNumber - 1) * 20, pageNumber * 20),
      page: pageNumber,
      pageSize: 20,
      total: tasks.length,
      hasMore: pageNumber === 1,
      unavailableNodeIds: [],
      nodes: [],
      workspaces: []
    });
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '自动化', exact: true }).click();

  const panel = page.getByRole('region', { name: '我的自动化', exact: true });
  const cards = panel.getByRole('list', { name: '任务', exact: true }).getByRole('listitem');
  const pager = panel.getByRole('navigation', { name: '分页' });
  const first = panel.getByRole('heading', { name: 'Schedule 1', exact: true });
  await expect(cards).toHaveCount(20);
  await expect(pager.getByText(/25/)).toBeVisible();
  await pager.getByRole('button', { name: '下一页' }).click();
  await expect(cards).toHaveCount(5);
  await expect(first).toHaveCount(0);
  expect(reads).toEqual([1, 2]);

  failNext = true;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(pager).toHaveCount(0);
  await expect(cards).toHaveCount(20);
  await panel.locator('.management-pagination').scrollIntoViewIfNeeded();
  const retry = panel.getByRole('button', { name: '加载失败，点击重试' });
  await expect(retry).toBeInViewport();
  await expect(cards).toHaveCount(20);
  expect(reads).toEqual([1, 2, 1, 2]);
  await retry.click();
  await expect(cards).toHaveCount(25);
  await expect(first).toHaveCount(1);
  await expect(retry).toHaveCount(0);
  expect(reads).toEqual([1, 2, 1, 2, 2]);
});

for (const width of [1440, 390]) {
  test(
    'Automation details scope execution records and preserve the draft at ' + width + 'px',
    async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(
        (theme) => localStorage.setItem('mar.theme', theme),
        width === 390 ? 'dark' : 'daylight'
      );
      await mockConsoleApi(page, 'MANAGED', ['session.schedule'], []);
      const scope = {
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        nodeName: 'Linux',
        workspaceName: 'Project'
      };
      const card = {
        ...scope,
        id: 'daily',
        name: '每日构建检查',
        sessionId: 'session-1',
        targetKind: 'existing',
        mine: true,
        ownerName: 'Alex',
        enabled: true,
        nextRunAt: Date.parse('2026-12-16T01:00:00Z')
      };
      const meta = {
        page: 1,
        pageSize: 20,
        hasMore: false,
        unavailableNodeIds: [],
        workspaces: [scope]
      };
      await page.route(/\/api\/automations\?/, (route) =>
        json(route, {
          ...meta,
          items: [card],
          total: 1,
          nodes: [{ id: scope.nodeId, name: scope.nodeName, connected: true, supported: true }]
        })
      );
      await page.route(
        '**/api/agent-sessions/session-1?nodeId=node-1&workspaceId=workspace-1',
        (route) =>
          json(route, {
            session: {
              workspaceId: scope.workspaceId,
              externalSessionId: card.sessionId,
              customTitle: '构建巡检'
            }
          })
      );
      await page.route('**/api/automations/daily?**', (route) =>
        json(route, {
          mine: true,
          proposals: [],
          task: {
            ...card,
            objective: '检查构建状态',
            timezone: 'Asia/Shanghai',
            triggers: [{ kind: 'daily', time: '09:00' }],
            revision: 1,
            graceMinutes: 1,
            notifyOnTerminal: false,
            newSession: null
          }
        })
      );
      await page.route('**/api/automations/preview', (route) =>
        json(route, { timezone: 'Asia/Shanghai', times: [{ dueAt: card.nextRunAt }] })
      );
      const queries: URLSearchParams[] = [];
      const records = Array.from({ length: 21 }, (_, index) => ({
        ...scope,
        name: card.name,
        taskId: card.id,
        occurrenceId: 'entry-' + index,
        dueAt: Date.parse('2026-12-15T01:00:00Z') - index * 86400000,
        state: 'SUCCEEDED',
        reason: null,
        run: null,
        startedAt: null,
        endedAt: null
      }));
      await page.route(/\/api\/automation-runs\?/, (route) => {
        const query = new URL(route.request().url()).searchParams;
        queries.push(query);
        const current = Number(query.get('page'));
        return json(route, {
          ...meta,
          items: records.slice((current - 1) * 20, current * 20),
          page: current,
          total: records.length,
          hasMore: current === 1
        });
      });
      await page.route('**/api/automation-runs/entry-*?**', (route) => {
        const record = records.find((item) =>
          new URL(route.request().url()).pathname.endsWith('/' + item.occurrenceId)
        );
        return json(route, { ...record, snapshot: { objective: '保存时的检查目标' } });
      });
      await page.goto('/console');
      await page.getByRole('button', { name: '进入控制台' }).click();
      if (width === 390) await selectMobileMode(page, '自动化');
      else await page.getByRole('button', { name: '自动化', exact: true }).click();
      await expect(page.getByRole('button', { name: '构建巡检：打开会话' })).toBeVisible();
      await page.getByRole('button', { name: card.name, exact: true }).click();
      const editor = page.getByRole('dialog', { name: card.name, exact: true });
      const name = editor.getByRole('textbox', { name: '任务名称' });
      await name.fill('未保存的草稿');
      expect(queries).toHaveLength(0);
      await editor.getByRole('tab', { name: '执行记录' }).click();
      const table = editor.getByRole('table', { name: '执行记录列表' });
      const trigger = table.locator('[data-history-record-trigger]').first();
      await expect(trigger).toBeVisible();
      expect(Object.fromEntries(queries[0]!)).toMatchObject({
        nodeId: scope.nodeId,
        workspaceId: scope.workspaceId,
        taskId: card.id,
        page: '1'
      });
      await expect(editor.getByRole('button', { name: '删除任务' })).toHaveCount(0);
      await expect(editor.getByRole('button', { name: '保存' })).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('task-records.png'), animations: 'disabled' });
      if (width === 1440) {
        await editor.getByRole('button', { name: '下一页' }).click();
        await expect(table.locator('[data-history-record-trigger]')).toHaveCount(1);
        expect(queries.at(-1)?.get('page')).toBe('2');
      } else {
        await editor.locator('.management-pagination').scrollIntoViewIfNeeded();
        await expect(table.locator('[data-history-record-trigger]')).toHaveCount(21);
      }
      await trigger.press('Enter');
      const record = page.getByRole('dialog', { name: '执行记录详情' });
      await expect(record).toContainText('保存时的检查目标');
      await page.keyboard.press('Escape');
      await expect(record).toHaveCount(0);
      await expect(trigger).toBeFocused();
      if (width === 390) {
        await trigger.click();
        await expect(record).toContainText('保存时的检查目标');
        await page.goBack();
        await expect(record).toHaveCount(0);
        await expect(trigger).toBeFocused();
      }
      await editor.getByRole('tab', { name: '基本设置' }).click();
      await expect(name).toHaveValue('未保存的草稿');
      await name.fill(card.name);
      await editor.getByRole('button', { name: '取消', exact: true }).click();
      await expect(editor).toHaveCount(0);
      if (width === 390) await page.getByRole('button', { name: '展开侧栏' }).click();
      await page
        .getByRole('navigation', { name: '自动化', exact: true })
        .getByRole('button', { name: '执行记录', exact: true })
        .click();
      const history = page.getByRole('region', { name: '执行记录', exact: true });
      const globalTable = history.getByRole('table', { name: '执行记录列表' });
      await expect(globalTable).toBeVisible();
      await expect(globalTable.locator('[data-history-record-trigger]').first()).toHaveText(
        card.name
      );
      expect(queries.at(-1)?.has('taskId')).toBe(false);
      const refresh = history.getByRole('button', { name: '刷新', exact: true });
      await expect(refresh).toBeVisible();
      expect((await refresh.boundingBox())!.x).toBeCloseTo(
        (await history.getByRole('heading').boundingBox())!.x,
        0
      );
      await page.screenshot({
        path: info.outputPath('global-records.png'),
        animations: 'disabled'
      });
    }
  );
}
