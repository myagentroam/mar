import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { fulfillMockConversationWatch, json, mockConsoleApi } from './support/web-console-api.js';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import { conversationSnapshotSchema } from '../../packages/protocol/src/index.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function expectTopCenteredInNodeSidebar(state: Locator): Promise<void> {
  await expect
    .poll(() =>
      state.evaluate((element) => {
        const sidebar = element.closest('.workspace-tree');
        if (!sidebar) throw new Error('NODE_SIDEBAR_MISSING');
        const panel = sidebar.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(element);
        const content = range.getBoundingClientRect();
        return (
          content.top >= panel.top &&
          content.top - panel.top < 24 &&
          Math.abs(content.x + content.width / 2 - (panel.x + panel.width / 2)) <= 3
        );
      })
    )
    .toBe(true);
}

async function openWorkspace(page: Page, mobile: boolean): Promise<void> {
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const work = page.getByRole('button', { name: '工作', exact: true });
  await work.click();
  await page.locator('.workspace-tree .tree-node').first().click();
  if (!(await page.locator('.workspace-tree').isVisible())) await work.click();
  await page.locator('.workspace-branch-button').first().click();
  if (mobile) {
    await expect(page.locator('.conversation-sidebar')).toBeHidden();
    await page.getByRole('button', { name: '打开会话列表' }).click();
  }
  await expect(page.locator('.conversation-sidebar')).toBeVisible();
}

function sessions(start: number, count: number) {
  return Array.from({ length: count }, (_, offset) => ({
    id: `session-${start + offset}`,
    workspaceId: 'workspace-1',
    runner: 'codex',
    externalSessionId: `native-${start + offset}`,
    runnerTitle: `Session ${start + offset}`,
    activity: 'IDLE',
    lastActivityAt: 100_000 - start - offset,
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  }));
}

for (const { theme, mobile } of [
  { theme: 'dark', mobile: false },
  { theme: 'daylight', mobile: true }
] as const) {
  test.describe(`Work startup: ${theme}`, () => {
    test.use(
      mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}
    );

    test('uses the page ring and a keyboard-accessible neutral retry', async ({
      page,
      browserName
    }, testInfo) => {
      test.skip(mobile && browserName !== 'chromium', 'Mobile pointer emulation requires Chromium');
      await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
      await mockConsoleApi(page, 'MANAGED', ['history.read'], []);
      await page.route('**/api/notifications', (route) => json(route, { notifications: [] }));
      const response = gate();
      const retryResponse = gate();
      const retryAfterMoving = gate();
      const recovery = gate();
      let reads = 0;
      await page.route('**/api/nodes', async (route) => {
        const read = ++reads;
        if (read === 1) await response.promise;
        if (read === 2) await retryResponse.promise;
        if (read === 3) await retryAfterMoving.promise;
        if (read <= 3)
          return route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } });
        if (read === 4) await recovery.promise;
        return json(route, { nodes: [] });
      });
      try {
        await page.goto('/console');
        await page.getByRole('button', { name: '进入控制台' }).click();
        const work = page.getByRole('button', { name: '工作', exact: true });
        const ring = page.getByRole('progressbar', { name: '正在恢复工作台' });
        const treeStatus = page.locator('.workspace-tree').getByRole('status');
        const readingNodes = treeStatus.filter({ hasText: /^正在读取节点…$/ });
        const unavailableNodes = treeStatus.filter({ hasText: /^节点列表暂不可用$/ });
        const noNodes = treeStatus.filter({ hasText: /^尚无节点$/ });
        await expect(work).toBeVisible();
        await expect(ring).toBeVisible();
        if (mobile) {
          await work.click();
          await expect(readingNodes).toBeHidden();
          await expect(page.locator('.sidebar-scrim')).toHaveCount(0);
        } else {
          await expect(readingNodes).toBeVisible();
          await expect(readingNodes.locator('[data-mar-icon="loading-action"]')).toBeVisible();
          await expectTopCenteredInNodeSidebar(readingNodes);
        }
        await expect(noNodes).toBeHidden();
        await expect(page.getByRole('button', { name: '收起侧栏' })).toHaveCount(0);
        const indicator = ring.locator('.mar-busy-indicator');
        const primary = await ring.evaluate((element) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--mar-ui-control-primary-bg)';
          element.append(probe);
          const color = getComputedStyle(probe).color;
          probe.remove();
          return color;
        });
        await expect(indicator).toHaveCSS('color', primary);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await expect(indicator).toHaveCSS('animation-name', 'none');
        await page.screenshot({ path: testInfo.outputPath('work-startup-loading.png') });
        response.release();

        const retry = page.getByRole('button', { name: '重试', exact: true });
        await expect(retry).toBeVisible();
        if (mobile) {
          await work.click();
          await expect(unavailableNodes).toBeHidden();
          await expect(page.locator('.sidebar-scrim')).toHaveCount(0);
        } else {
          await expect(unavailableNodes).toBeVisible();
          await expectTopCenteredInNodeSidebar(unavailableNodes);
        }
        await expect(noNodes).toBeHidden();
        await expect(retry).not.toHaveClass(/mar-ui-button--inline|mar-ui-button--primary/);
        await retry.focus();
        await expect(retry).toBeFocused();
        await page.screenshot({ path: testInfo.outputPath('work-startup-retry.png') });
        await page.keyboard.press('Enter');
        await expect(ring).toBeVisible();
        retryResponse.release();
        await expect(retry).toBeFocused();
        await page.keyboard.press('Space');
        await expect(ring).toBeVisible();
        await work.focus();
        retryAfterMoving.release();
        await expect(retry).toBeVisible();
        await expect(work).toBeFocused();
        await retry.focus();
        await page.keyboard.press('Enter');
        await expect(ring).toBeVisible();
        await work.focus();
        recovery.release();
        await expect(page.getByRole('heading', { name: '选择一个工作区' })).toBeVisible();
        await expect(work).toBeFocused();
        await expect(readingNodes).toHaveCount(0);
        await expect(unavailableNodes).toHaveCount(0);
        if (mobile) {
          await expect(noNodes).toBeHidden();
          await work.click();
        } else {
          await expect(noNodes).toBeVisible();
          await page.getByRole('button', { name: '收起侧栏' }).click();
          await expect(noNodes).toBeHidden();
          await page.getByRole('button', { name: '展开侧栏' }).click();
        }
        await expect(noNodes).toBeVisible();
        await expect(noNodes).toBeInViewport({ ratio: 1 });
        await expectTopCenteredInNodeSidebar(noNodes);
        await page.screenshot({ path: testInfo.outputPath('work-startup-empty.png') });
        expect(reads).toBe(4);
      } finally {
        response.release();
        retryResponse.release();
        retryAfterMoving.release();
        recovery.release();
      }
    });
  });
}

for (const theme of ['dark', 'daylight']) {
  test(`Unified loading: authentication ring consumes the actual theme: ${theme}`, async ({
    page
  }, testInfo) => {
    await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
    await mockConsoleApi(page, 'MANAGED', ['history.read'], []);
    const response = gate();
    await page.route('**/api/auth/me', async (route) => {
      await response.promise;
      await json(route, { authenticated: false, mustChangePassword: false });
    });
    await page.goto('/console');
    const ring = page.locator('.console-shell > .mar-page-loading-state > .mar-busy-indicator');
    await expect(ring).toBeVisible();
    await expect(page.locator('#mar-bootstrap')).toHaveCount(0);
    const actual = await ring.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-text-secondary)';
      element.parentElement!.append(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      const style = getComputedStyle(element);
      return {
        color: style.color,
        expected,
        width: parseFloat(style.width),
        rootSize: parseFloat(getComputedStyle(document.documentElement).fontSize),
        animation: style.animationName
      };
    });
    expect(actual.color).toBe(actual.expected);
    expect(actual.width / actual.rootSize).toBeCloseTo(1.25);
    expect(actual.animation).toBe('mar-loading-ring-spin');
    await page.screenshot({ path: testInfo.outputPath(`page-loading-${theme}.png`) });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(ring).toHaveCSS('animation-name', 'none');
    response.release();
    await expect(page.getByRole('button', { name: '进入控制台' })).toBeVisible();
    await expect(ring).toHaveCount(0);
  });
}

for (const mobile of [false, true]) {
  for (const search of [false, true]) {
    test(`Unified loading: ${search ? 'searched' : 'ordinary'} session directory appends and retries without losing focus (${mobile ? 'mobile' : 'desktop'})`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: mobile ? 390 : 1280, height: 844 });
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      let attempts = 0;
      const retryResponse = gate();
      await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, async (route) => {
        const query = new URL(route.request().url()).searchParams;
        if (!query.has('cursor')) {
          await json(route, {
            sessions: sessions(1, 30),
            nextCursor: search && !query.has('query') ? null : 'next-page'
          });
          return;
        }
        attempts += 1;
        if (attempts === 1) {
          await json(
            route,
            { code: 'INTERNAL_ERROR', message: 'Unable to read the next page.' },
            503
          );
          return;
        }
        await retryResponse.promise;
        await json(route, { sessions: sessions(31, 30), nextCursor: null });
      });
      await openWorkspace(page, mobile);
      const list = page.locator('.session-list');
      await expect(list.locator('.session-row')).toHaveCount(30);
      const input = page.locator('.session-search input');
      if (search) {
        await input.fill('Session');
        await input.press('Enter');
        await expect(page.locator('.session-search-button')).toBeEnabled();
      }
      await input.focus();
      await list.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      const retry = list.locator('.mar-list-append-state button');
      await expect(retry).toBeVisible();
      await expect(retry).toHaveText('加载失败，点击重试');
      await expect(list.locator('.mar-list-append-state')).not.toContainText('Unable to read');
      await expect(input).toBeFocused();
      await expect(list.locator('.session-row')).toHaveCount(30);
      await list.evaluate((element) => {
        element.dispatchEvent(new Event('scroll'));
        element.dispatchEvent(new Event('scroll'));
      });
      expect(attempts).toBe(1);
      await retry.click();
      await expect(retry).toBeFocused();
      await expect(retry).toHaveAttribute('aria-disabled', 'true');
      await expect(retry).toHaveAttribute('aria-busy', 'true');
      await expect(retry).toHaveText('');
      await expect(retry).toHaveAccessibleName('正在加载');
      const appendRing = list.locator('.mar-list-append-state .mar-busy-indicator');
      await expect(appendRing).toHaveCount(1);
      await expect(appendRing).toBeVisible();
      expect(
        await appendRing.evaluate(
          (element) =>
            parseFloat(getComputedStyle(element).width) /
            parseFloat(getComputedStyle(document.documentElement).fontSize)
        )
      ).toBeCloseTo(0.875);
      await page.locator('html').evaluate((root) => {
        root.style.setProperty('--mar-conversation-activity-fg', '#ff00ff');
      });
      await expect(appendRing).toHaveCSS('color', 'rgb(194, 194, 194)');
      if (mobile && !search)
        await page.screenshot({ path: testInfo.outputPath('mobile-pagination-loading.png') });
      await expect(list.locator('.mar-list-append-state').getByRole('status')).toHaveCount(0);
      await expect(list.locator('.session-row')).toHaveCount(30);
      retryResponse.release();
      await expect(list.locator('.session-row')).toHaveCount(60);
      await expect(retry).toHaveCount(0);
      await expect(list.locator('.mar-list-append-state')).toHaveCount(0);
      expect(attempts).toBe(2);
    });
  }
}

test('Unified loading: a hidden mobile list waits, then fills only the visible directory', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const cursors: string[] = [];
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (cursor) cursors.push(cursor);
    const start = cursor === null ? 1 : cursor === 'second' ? 3 : cursor === 'third' ? 5 : 35;
    await json(route, {
      sessions: sessions(start, start < 5 ? 2 : 30),
      nextCursor:
        cursor === null
          ? 'second'
          : cursor === 'second'
            ? 'third'
            : cursor === 'third'
              ? 'fourth'
              : null
    });
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await selectMobileMode(page, '工作');
  await page.locator('.workspace-tree .tree-node').first().click();
  if (!(await page.locator('.workspace-tree').isVisible())) await selectMobileMode(page, '工作');
  await page.locator('.workspace-branch-button').first().click();
  await expect(page.locator('.conversation-sidebar')).toBeHidden();
  expect(cursors).toEqual([]);
  await page.getByRole('button', { name: '打开会话列表' }).click();
  await expect(page.locator('.session-list .session-row')).toHaveCount(34);
  expect(cursors).toEqual(['second', 'third']);
  await page.locator('.session-list').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(page.locator('.session-list .session-row')).toHaveCount(64);
  expect(cursors).toEqual(['second', 'third', 'fourth']);
});

test('Unified loading: a successful empty settings page stays ready during refresh', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read'], []);
  const first = gate();
  const second = gate();
  let reads = 0;
  await page.route('**/api/me/usage/overview?*', async (route) => {
    reads += 1;
    await (reads === 1 ? first.promise : second.promise);
    const totals = {
      inputTokens: '0',
      outputTokens: '0',
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalTokens: '0',
      requests: '0',
      completeRequests: '0',
      partialRequests: '0',
      unknownRequests: '0'
    };
    await json(route, {
      asOf: Date.now(),
      availableFrom: 0,
      firstRecordedAt: null,
      lastReceivedAt: null,
      last24Hours: totals,
      last7Days: totals,
      selected: totals,
      buckets: [],
      runners: [],
      models: [],
      coverage: 'observed-only'
    });
  });
  await page.route('**/api/me/usage/records?*', (route) =>
    json(route, { records: [], total: '0', page: 1, pageSize: 20 })
  );
  await page.goto('/console?view=settings&settings=usage');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page
    .getByRole('navigation', { name: '设置菜单' })
    .getByRole('button', { name: '用量统计', exact: true })
    .click();
  const mask = page.locator('.mar-ui-loading[data-variant=page]:visible').last();
  await expect.poll(() => reads).toBe(1);
  await expect(mask).toBeVisible();
  const ring = mask.locator('.mar-ui-loading__indicator');
  expect(
    await ring.evaluate(
      (element) =>
        parseFloat(getComputedStyle(element).width) /
        parseFloat(getComputedStyle(document.documentElement).fontSize)
    )
  ).toBeCloseTo(1.25);
  await expect(ring).toHaveCSS('border-top-style', 'solid');
  await page.screenshot({ path: testInfo.outputPath('settings-page-loading.png') });
  first.release();
  await expect(mask).toHaveCount(0);
  const refresh = page
    .getByTestId('usage-statistics')
    .getByRole('button', { name: '刷新', exact: true });
  await refresh.click();
  await expect.poll(() => reads).toBe(2);
  await expect(page.locator('.mar-ui-loading[data-variant=page]:visible')).toHaveCount(0);
  await expect(refresh).toHaveAttribute('aria-busy', 'true');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(refresh.locator('[data-mar-icon="loading-action"]')).toHaveCSS(
    'animation-name',
    'none'
  );
  second.release();
  await expect(refresh).not.toHaveAttribute('aria-busy', 'true');
});

test('Unified loading: hosted history isolates a title search and retains retry focus', async ({
  page
}) => {
  await page.setViewportSize({ width: 1200, height: 600 });
  await mockConsoleApi(page, 'MANAGED', ['history.read'], []);
  await page.route('**/api/conversation-templates', (route) => json(route, { templates: [] }));
  const conversation = (index: number) => ({
    id: `conversation-${index}`,
    nodeId: 'node-1',
    sessionId: `hosted-session-${index}`,
    templateId: 'template-1',
    templateName: 'Loading test',
    activeVersionId: 'version-1',
    title: `History ${index}`,
    titleSource: 'CUSTOM' as const,
    pinnedAt: null,
    status: 'ACTIVE',
    modelId: 'model-1',
    createdAt: index,
    updatedAt: index,
    lastActivityAt: index,
    projectId: null,
    directoryVersion: 1
  });
  const first = Array.from({ length: 20 }, (_, index) => conversation(index + 1));
  const next = Array.from({ length: 20 }, (_, index) => conversation(index + 21));
  const retryResponse = gate();
  let appends = 0;
  await page.route(/\/api\/conversations(?:\?.*)?$/, async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('query') === 'History 5') {
      const more = params.get('cursor') === 'search-next';
      return json(
        route,
        makeConversationDirectoryPage([conversation(more ? 51 : 50)], more ? null : 'search-next')
      );
    }
    if (params.has('query')) return json(route, makeConversationDirectoryPage([]));
    if (!params.has('cursor')) {
      await json(route, makeConversationDirectoryPage(first, 'second'));
      return;
    }
    appends += 1;
    if (appends === 1) {
      await json(route, { code: 'INTERNAL_ERROR', message: 'Page unavailable.' }, 503);
      return;
    }
    await retryResponse.promise;
    await json(route, makeConversationDirectoryPage(next));
  });
  const snapshot = conversationSnapshotSchema.parse({
    snapshotSequence: 1,
    conversation: first[0],
    template: {
      id: 'template-1',
      nodeId: 'node-1',
      name: 'Loading test',
      description: '',
      status: 'ACTIVE',
      currentVersionId: 'version-1',
      available: true,
      createdAt: 1,
      updatedAt: 1
    },
    run: null,
    turns: [],
    historyNextCursor: null,
    files: [],
    models: [],
    error: null
  });
  await page.route('**/api/nodes/node-1/conversations/*/watch', (route) =>
    route.request().method() === 'DELETE'
      ? json(route, { released: true })
      : fulfillMockConversationWatch(
          page,
          route,
          new URL(route.request().url()).pathname.split('/').at(-2)!,
          {
            ...snapshot,
            conversation: {
              ...snapshot.conversation,
              ...conversation(
                Number(new URL(route.request().url()).pathname.split('/').at(-2)!.split('-').at(-1))
              )
            }
          }
        )
  );
  await page.goto('/console?view=conversations');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const history = page.getByRole('region', { name: '对话历史列表' });
  const list = history;
  const rows = history.getByRole('button', { name: /^History \d+$/u });
  await expect(rows).toHaveCount(20);
  const filter = page.locator('.history-search-row input');
  await filter.fill('not in the loaded directory');
  await expect(rows).toHaveCount(0);
  await expect(list).toContainText('没有匹配的对话。');
  await expect(list).not.toContainText('仅搜索已加载的对话');
  expect(appends).toBe(0);
  await filter.clear();
  await expect(rows).toHaveCount(20);
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const retry = list.locator('.mar-list-append-state button');
  await expect(retry).toBeVisible();
  await expect(retry).toHaveText('加载失败，点击重试');
  expect(appends).toBe(1);
  await retry.click();
  await expect(retry).toBeFocused();
  await expect(retry).toHaveAttribute('aria-disabled', 'true');
  await expect(retry).toHaveText('');
  await expect(retry).toHaveAccessibleName('正在加载');
  await expect(list.locator('.mar-list-append-state .mar-busy-indicator')).toHaveCount(1);
  await expect(list.locator('.mar-list-append-state .mar-busy-indicator')).toBeVisible();
  // A pending ordinary page must not hold the search waterfall's loading lock.
  try {
    await filter.fill('History 5');
    await expect(rows.locator('.history-title-row')).toHaveText(['History 50', 'History 51']);
    expect(appends).toBe(2);
  } finally {
    retryResponse.release();
  }
  await filter.clear();
  await expect(list.locator('article')).toHaveCount(40);
  await expect(retry).toHaveCount(0);
  expect(appends).toBe(2);
});

test('Unified loading: installed Skill inspection uses one local mask and retains its rows', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read'], []);
  await page.route('**/api/resources', (route) =>
    json(route, {
      nodes: [{ id: 'node-1', displayName: 'Node 1', connected: true, disabled: false }],
      workspaces: []
    })
  );
  await page.route('**/api/skill-sources', (route) => json(route, { sources: [] }));
  await page.route('**/api/skill-favorites?*', (route) =>
    json(route, { favorites: [], page: 1, pageSize: 20, total: 0, hasMore: false })
  );
  const response = gate();
  let inspections = 0;
  await page.route('**/api/nodes/node-1/skills', async (route) => {
    inspections += 1;
    if (inspections > 1) await response.promise;
    await json(route, {
      targetKind: 'NODE',
      compatibilityMode: 'SYMLINK',
      skills: [{ name: 'target-skill', description: 'Installed', localStatus: 'VALID' }]
    });
  });
  await page.goto('/console?view=management&management=skill-config');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('tab', { name: '当前目标中的技能' }).click();
  const installed = page.locator('.skill-table-section:has(.installed-skill-table)');
  await expect(installed).toContainText('target-skill');
  await expect(installed.locator('.mar-ui-loading')).toHaveCount(0);
  const check = page.getByRole('button', { name: '检查环境', exact: true });
  await check.click();
  await expect.poll(() => inspections).toBe(2);
  await expect(installed.locator('.mar-ui-loading')).toBeVisible();
  await expect(installed).toContainText('target-skill');
  await expect(check).toBeDisabled();
  await expect(check).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.mar-ui-loading[data-variant=page]:visible')).toHaveCount(0);
  response.release();
  await expect(check).toBeEnabled();
  await expect(installed.locator('.mar-ui-loading')).toHaveCount(0);
});

test('Unified loading: shared access keeps the password form visible during submission', async ({
  page
}) => {
  const response = gate();
  await page.route('**/api/session-shares/loading-test/auth', async (route) => {
    await response.promise;
    await json(
      route,
      { error: { code: 'SESSION_SHARE_CREDENTIAL_INVALID', message: 'Invalid share credential.' } },
      401
    );
  });
  await page.goto('/share/loading-test');
  const password = page.getByLabel('密码', { exact: true });
  await expect(password).toBeVisible();
  await password.fill('123456');
  const submit = page.getByRole('button', { name: '进入对话', exact: true });
  await submit.click();
  await expect(submit).toHaveAttribute('aria-busy', 'true');
  await expect(password).toBeVisible();
  await expect(password).not.toBeEditable();
  await expect(password).toHaveValue('123456');
  await expect(page.locator('.mar-page-loading-state')).toHaveCount(0);
  response.release();
  await expect(submit).not.toHaveAttribute('aria-busy', 'true');
  await expect(password).toBeEditable();
  await expect(password).toHaveValue('123456');
});
