import { expect, test } from '@playwright/test';
import { onePixelPreview } from './support/file-preview-media.js';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';
import {
  emitMockSessionEvent,
  emitMockWorkspaceSnapshot,
  fulfillMockWorkspaceWatch,
  mockConsoleApi,
  json,
  write
} from './support/web-console-api.js';

// Git Changes watch, run transition, and diff interactions

for (const language of [
  {
    locale: 'zh-CN',
    login: '进入控制台',
    work: '工作',
    changes: 'Git 变更',
    refresh: '刷新 Git 变更',
    incoming: '待拉取 3 个提交，待推送 2 个提交'
  },
  {
    locale: 'en-US',
    login: 'Open console',
    work: 'Work',
    changes: 'Git Changes',
    refresh: 'Refresh Git changes',
    incoming: '3 incoming commits, 2 outgoing commits'
  }
]) {
  test(`Git Changes upstream counts and two-row headings: ${language.locale}`, async ({
    page
  }, testInfo) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.addInitScript(
      (locale) => localStorage.setItem('mar.locale.v2', locale),
      language.locale
    );
    let tracking: unknown = {
      upstreamHead: 'b'.repeat(40),
      upstream: 'origin/feature/long-branch-name',
      ahead: 2,
      behind: 3
    };
    let repositoryStatus = 'CLEAN';
    let syncSupported = true;
    let changesReads = 0;
    const summary = () => ({
      branch: 'feature/long-branch-name',
      gitSync: syncSupported,
      changes: [],
      repositories: [
        {
          repositoryPath: '',
          repositoryName: 'a-long-project-directory',
          physicalPath: '/tmp/project',
          source: 'ROOT',
          current: true,
          locked: false,
          prunable: false,
          branch: 'feature/long-branch-name',
          head: 'a'.repeat(40),
          status: repositoryStatus,
          tracking,
          changes: []
        },
        {
          repositoryPath: 'child',
          repositoryName: 'child',
          source: 'SUBMODULE',
          branch: 'main',
          status: 'CLEAN',
          head: 'c'.repeat(40),
          tracking: { upstream: 'origin/main', upstreamHead: 'd'.repeat(40), ahead: 4, behind: 0 },
          changes: []
        },
        {
          repositoryPath: '',
          repositoryName: 'linked',
          source: 'WORKTREE',
          worktreePath: '/tmp/linked',
          physicalPath: '/tmp/linked',
          current: false,
          locked: false,
          prunable: false,
          head: 'a'.repeat(40),
          branch: 'review',
          status: 'CLEAN',
          tracking: { upstream: 'origin/review', ahead: 0, behind: 5 },
          changes: []
        }
      ]
    });
    await page.unroute(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/);
    await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) => {
      changesReads += 1;
      return json(route, summary());
    });
    await page.route(/\/api\/workspaces\/workspace-1\/git\/fetch(?:\?.*)?$/, (route) =>
      json(route, { fetchFailed: false, updated: false })
    );
    await page.route(/\/api\/workspaces\/workspace-1\/watch$/, (route) =>
      fulfillMockWorkspaceWatch(
        page,
        route,
        { id: 'session-1', workspaceId: 'workspace-1' },
        'GIT_WORKSPACE',
        undefined,
        summary()
      )
    );
    await page.goto('/console');
    await page.getByRole('button', { name: language.login, exact: true }).click();
    await page.getByRole('button', { name: language.work, exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    await page.getByRole('tab', { name: language.changes, exact: true }).click();
    const heading = page.locator('.change-repository-heading').first();
    const sync = heading.locator('.repository-sync-tag');
    await expect(sync).toHaveText('↓ 3 ↑ 2');
    await expect(sync).toHaveAttribute('aria-label', new RegExp(language.incoming));
    await sync.hover();
    await expect(page.getByRole('tooltip').filter({ hasText: language.incoming })).toBeVisible();
    await expect(page.locator('.repository-sync-tag')).toHaveText([
      '↓ 3 ↑ 2',
      '↓ 0 ↑ 4',
      '↓ 5 ↑ 0'
    ]);
    const refresh = heading.getByRole('button', { name: language.refresh, exact: true });
    const refreshChanges = async () => {
      const previousReads = changesReads;
      await refresh.click();
      await expect.poll(() => changesReads).toBeGreaterThan(previousReads);
      await expect(refresh).toBeEnabled();
    };
    const inspector = page.locator('.workspace-git-panel:visible');
    await inspector.evaluate((element) =>
      Object.assign((element as HTMLElement).style, {
        width: '260px',
        minWidth: '0',
        maxWidth: '260px'
      })
    );
    const boxes = await Promise.all([
      heading.locator('strong').boundingBox(),
      heading.locator('.repository-branch').boundingBox(),
      refresh.boundingBox(),
      heading.locator('.repository-tags-row').boundingBox(),
      inspector.boundingBox()
    ]);
    const [title, branch, button, tags, panel] = boxes;
    expect(title && branch && button && tags && panel).toBeTruthy();
    expect(Math.abs(title!.y + title!.height / 2 - branch!.y - branch!.height / 2)).toBeLessThan(2);
    expect(Math.abs(title!.y + title!.height / 2 - button!.y - button!.height / 2)).toBeLessThan(2);
    expect(tags!.y).toBeGreaterThanOrEqual(button!.y + button!.height);
    expect(button!.x + button!.width).toBeLessThanOrEqual(panel!.x + panel!.width);
    for (const tag of await heading.locator('.repository-tags-row .mar-ui-tag').all()) {
      await expect(tag).toHaveCSS('animation-name', 'none');
    }
    await heading.scrollIntoViewIfNeeded();
    await expect(heading.locator('.repository-title-row')).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(`git-counts-${language.locale}.png`),
      clip: (await inspector.boundingBox())!,
      animations: 'disabled'
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: unknown[] = [];
    await page.route('**/git/sync?*', async (route) => {
      const body = route.request().postDataJSON();
      calls.push(body);
      if (body.repositoryPath === 'child') return json(route, { outcome: 'pushed', count: 4 });
      await gate;
      return json(
        route,
        body.behind === 3 ? { outcome: 'merged' } : { outcome: 'pushed', count: 7 }
      );
    });
    const zh = language.locale === 'zh-CN';
    await expect(sync).toHaveCSS('cursor', 'pointer');
    await page.mouse.move(0, 0);
    const syncTag = sync.locator('.mar-ui-tag');
    await expect(syncTag).not.toHaveCSS(
      'border-color',
      await syncTag.evaluate((el) => getComputedStyle(el).color)
    );
    const bg = await syncTag.evaluate((el) => getComputedStyle(el).backgroundColor);
    await sync.hover();
    await expect(syncTag).not.toHaveCSS('background-color', bg);
    await sync.click();
    const box = page.locator('.mar-message-box:visible');
    await expect(box).toContainText('origin/feature/long-branch-name');
    await expect(box).toContainText('/tmp/project');
    await expect(box.locator('.mar-message-box__message [data-mar-icon]')).toHaveCount(0);
    await expect(box).toContainText(zh ? '合并提交' : 'merge commit');
    await box.getByRole('button', { name: zh ? '取消' : 'Cancel', exact: true }).click();
    expect(calls).toEqual([]);
    await sync.focus();
    await sync.press('Enter');
    await expect(box).toBeFocused();
    await box.getByRole('button', { name: zh ? '取消' : 'Cancel', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(box).toHaveCount(0);
    expect(calls).toHaveLength(0);
    await sync.press('Enter');
    await expect(box).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(sync).toBeDisabled();
    await expect(sync).toHaveAttribute('aria-busy', 'true');
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toMatchObject({
      repositoryPath: '',
      branch: 'feature/long-branch-name',
      head: 'a'.repeat(40),
      upstream: 'origin/feature/long-branch-name',
      upstreamHead: 'b'.repeat(40),
      ahead: 2,
      behind: 3
    });
    const child = page
      .locator('.change-repository-heading')
      .nth(1)
      .locator('button.repository-sync-tag');
    await expect(child).toBeEnabled();
    await expect(child).toHaveAttribute('aria-busy', 'false');
    await child.click();
    await expect(box).toContainText('child');
    await box.getByRole('button', { name: zh ? '同步' : 'Sync', exact: true }).click();
    await expect(
      page.getByText(zh ? 'child · 已推送 4 个提交' : 'child · Pushed 4 commits', { exact: true })
    ).toBeVisible();
    expect(calls[1]).toMatchObject({ repositoryPath: 'child', branch: 'main' });
    await expect(child).toBeEnabled();
    await expect(sync).toBeDisabled();
    await expect(sync).toHaveAttribute('aria-busy', 'true');
    tracking = { upstream: 'origin/feature/long-branch-name', ahead: 0, behind: 0 };
    release();
    await expect(
      page.getByText(
        zh ? '/tmp/project · 已合并远端更新并推送' : '/tmp/project · Merged and pushed changes',
        { exact: true }
      )
    ).toBeVisible();
    await expect(sync).toHaveText('↓ 0 ↑ 0');
    const reads = changesReads;
    await sync.click();
    await expect(
      page.getByText(zh ? '本地记录显示已同步' : 'Already synced according to local records', {
        exact: true
      })
    ).toBeVisible();
    await expect(box).toHaveCount(0);
    expect(calls).toHaveLength(2);
    expect(changesReads).toBe(reads);
    for (const value of [undefined, { upstream: 'origin/main', ahead: -1, behind: 2 }]) {
      tracking = value;
      await refreshChanges();
      await expect(sync).toHaveCount(0);
    }
    tracking = { upstream: 'origin/main', upstreamHead: 'c'.repeat(40), ahead: 7, behind: 0 };
    repositoryStatus = 'UNAVAILABLE';
    await refreshChanges();
    await expect(sync).toHaveCount(0);
    repositoryStatus = 'CLEAN';
    await refreshChanges();
    await expect(sync).toHaveText('↓ 0 ↑ 7');
    await sync.click();
    await expect(box).toContainText(zh ? '未提交的文件' : 'Uncommitted files');
    await box.getByRole('button', { name: zh ? '同步' : 'Sync', exact: true }).click();
    await expect(
      page.getByText(zh ? '/tmp/project · 已推送 7 个提交' : '/tmp/project · Pushed 7 commits', {
        exact: true
      })
    ).toBeVisible();
    syncSupported = false;
    await refreshChanges();
    await expect(heading.locator('button.repository-sync-tag')).toHaveCount(0);
    await expect(sync).toHaveText('↓ 0 ↑ 7');
  });
}

test('Git Changes shortcut refreshes an already visible list from the session composer', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let path = 'shortcut-initial';
  let reads = 0;
  let fetches = 0;
  let holdNextRead = false;
  let failNextRead = false;
  let releaseHeldRead: (() => void) | undefined;
  await page.unroute(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/);
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, async (route) => {
    reads += 1;
    const responsePath = path;
    const shouldFail = failNextRead;
    failNextRead = false;
    if (holdNextRead) {
      holdNextRead = false;
      await new Promise<void>((resolve) => {
        releaseHeldRead = resolve;
      });
    }
    if (shouldFail) return json(route, { error: { code: 'CHANGES_REFRESH_FAILED' } }, 503);
    const changes = Array.from({ length: 120 }, (_, index) => ({
      path: `${responsePath}-${index}.txt`,
      state: 'UNTRACKED',
      change: 'ADDED',
      diffAvailable: false
    }));
    return json(route, {
      branch: 'main',
      changes,
      repositories: [
        {
          repositoryPath: '',
          repositoryName: 'project',
          source: 'ROOT',
          branch: 'main',
          status: 'DIRTY',
          changes
        }
      ]
    });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/git\/fetch(?:\?.*)?$/, (route) => {
    fetches += 1;
    return json(route, { fetchFailed: false, updated: false });
  });

  await page.goto('/console');
  await page.getByLabel('密码').fill('test-password');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list button').first().click();
  await page.getByRole('tab', { name: 'Git 变更', exact: true }).click();
  await expect(page.getByText(`${path}-0.txt`, { exact: true })).toBeVisible();
  await expect.poll(() => fetches).toBe(1);
  await expect(page.getByRole('button', { name: '刷新 Git 变更', exact: true })).toBeEnabled();
  const composer = page.locator('.composer-input').first();
  await composer.fill('Keep this draft');
  const changes = page.locator('.current-changes');
  await expect
    .poll(() => changes.evaluate((element) => element.scrollHeight > element.clientHeight))
    .toBe(true);
  await changes.evaluate((element) => {
    element.scrollTop = 600;
  });
  const headingIntersectsListViewport = () =>
    changes.evaluate((element) => {
      const viewport = element.getBoundingClientRect();
      const heading = element.querySelector('.change-repository-heading')!.getBoundingClientRect();
      return (
        heading.left < viewport.right &&
        heading.right > viewport.left &&
        heading.top < viewport.bottom &&
        heading.bottom > viewport.top
      );
    });
  await expect.poll(headingIntersectsListViewport).toBe(false);
  const scrollTop = await changes.evaluate((element) => element.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);
  const readListViewport = () =>
    changes.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, height: rect.height };
    });

  for (const [key, outcome] of [
    ['Control+Shift+K', 'success'],
    ['Meta+Shift+K', 'failure']
  ] as const) {
    const previousReads = reads;
    path = `shortcut-refresh-${previousReads}`;
    holdNextRead = true;
    failNextRead = outcome === 'failure';
    const listViewportBeforeRefresh = await readListViewport();
    await composer.press(key);
    await expect.poll(() => releaseHeldRead !== undefined).toBe(true);
    await expect.poll(() => reads).toBe(previousReads + 1);
    const retainedRow = await changes.evaluate((element) => {
      const viewport = element.getBoundingClientRect();
      const center = (viewport.top + viewport.bottom) / 2;
      return (
        Array.from(element.querySelectorAll('.change-entry'))
          .map((row) => {
            const bounds = row.getBoundingClientRect();
            const text = row.querySelector('.change-file-name')?.textContent?.trim() ?? '';
            const visibleHeight = Math.max(
              0,
              Math.min(bounds.bottom, viewport.bottom) - Math.max(bounds.top, viewport.top)
            );
            return {
              text,
              visibleHeight,
              distance: Math.abs((bounds.top + bounds.bottom) / 2 - center)
            };
          })
          .filter((row) => row.text && row.visibleHeight > 0)
          .sort((left, right) => left.distance - right.distance)[0]?.text ?? null
      );
    });
    expect(retainedRow).toBeTruthy();
    expect(fetches).toBe(1);
    await expect(composer).toHaveValue('Keep this draft');
    await expect(composer).toBeFocused();
    expect(await headingIntersectsListViewport()).toBe(false);
    await expect(page.getByText(retainedRow!, { exact: true })).toBeVisible();
    expect(await changes.evaluate((element) => element.scrollTop)).toBe(scrollTop);

    const refresh = changes.getByRole('button', { name: '刷新 Git 变更', exact: true });
    await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    expect(await readListViewport()).toEqual(listViewportBeforeRefresh);
    const busyIndicator = refresh.locator('[data-mar-icon="loading-action"]');
    await expect(changes.locator('.changes-read-state')).toHaveCount(0);
    // The action scrolls with its repository. Inspect its geometry in view, then restore the reading position.
    await refresh.scrollIntoViewIfNeeded();
    await expect(busyIndicator).toHaveCount(1);
    const feedbackGeometry = await busyIndicator.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      let left = Math.max(0, rect.left);
      let right = Math.min(window.innerWidth, rect.right);
      let top = Math.max(0, rect.top);
      let bottom = Math.min(window.innerHeight, rect.bottom);
      const workSurface = element.closest('.current-changes')!.getBoundingClientRect();
      left = Math.max(left, workSurface.left);
      right = Math.min(right, workSurface.right);
      top = Math.max(top, workSurface.top);
      bottom = Math.min(bottom, workSurface.bottom);
      const clippedBy: string[] = [];
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        const bounds = ancestor.getBoundingClientRect();
        if (style.overflowX !== 'visible') {
          left = Math.max(left, bounds.left);
          right = Math.min(right, bounds.right);
          clippedBy.push(`${ancestor.tagName.toLowerCase()}.${String(ancestor.className)}`);
        }
        if (style.overflowY !== 'visible') {
          top = Math.max(top, bounds.top);
          bottom = Math.min(bottom, bounds.bottom);
          clippedBy.push(`${ancestor.tagName.toLowerCase()}.${String(ancestor.className)}`);
        }
      }
      const width = Math.max(0, right - left);
      const height = Math.max(0, bottom - top);
      return {
        area: width * height,
        rawRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        intersection: { left, top, right, bottom, width, height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        clippedBy
      };
    });
    expect(
      feedbackGeometry.area,
      `The primary refresh indicator must intersect the visible Changes work surface: ${JSON.stringify(feedbackGeometry)}`
    ).toBeGreaterThan(0);
    await page.screenshot({
      path: testInfo.outputPath(`workbench-changes-refresh-pending-${outcome}.png`)
    });

    await changes.evaluate((element, top) => {
      element.scrollTop = top;
    }, scrollTop);
    releaseHeldRead?.();
    releaseHeldRead = undefined;
    if (outcome === 'success') {
      await expect(page.getByText(`${path}-0.txt`, { exact: true })).toHaveCount(1);
      await expect(changes.locator('[data-mar-icon="loading-action"]')).toHaveCount(0);
      await expect(refresh).toBeEnabled();
      expect(await changes.evaluate((element) => element.scrollTop)).toBe(scrollTop);
      await expect(composer).toBeFocused();
    } else {
      await expect(refresh).toBeEnabled();
      await expect(changes.locator('.changes-read-state')).toHaveCount(0);
      await expect(changes.locator('[data-mar-icon="loading-action"]')).toHaveCount(0);
      await expect(page.getByText(retainedRow!, { exact: true })).toBeVisible();
      expect(await changes.evaluate((element) => element.scrollTop)).toBe(scrollTop);
      await expect(composer).toBeFocused();
    }
  }

  path = 'shortcut-recovered';
  await composer.press('Control+Shift+K');
  await expect(page.getByText(`${path}-0.txt`, { exact: true })).toHaveCount(1);
  await expect(changes.getByRole('button').filter({ hasText: /重试|Retry/u })).toHaveCount(0);
  expect(await changes.evaluate((element) => element.scrollTop)).toBe(scrollTop);
  await expect(composer).toHaveValue('Keep this draft');
});

test('Git Changes progressively renders large result sets without losing repository groups', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  const repository = (repositoryPath: string, source: string, count: number) => ({
    repositoryPath,
    repositoryName: repositoryPath || 'project',
    source,
    ...(source === 'ROOT'
      ? { physicalPath: '/tmp/project', current: true, locked: false, prunable: false }
      : {}),
    branch: 'main',
    status: count === 0 ? 'CLEAN' : 'DIRTY',
    changes: Array.from({ length: count }, (_, index) => ({
      path: `src/file-${index}.txt`,
      state: 'UNTRACKED',
      change: 'ADDED',
      diffAvailable: true
    }))
  });
  const summary = {
    branch: 'main',
    changes: [],
    repositories: [
      repository('', 'ROOT', 300),
      repository('child', 'SUBMODULE', 150),
      repository('empty', 'SUBMODULE', 0)
    ]
  };
  await page.unroute(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/);
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
    json(route, summary)
  );
  await page.route(/\/api\/workspaces\/workspace-1\/git\/fetch(?:\?.*)?$/, (route) =>
    json(route, { fetchFailed: false, updated: false })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/watch$/, (route) =>
    fulfillMockWorkspaceWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      'GIT_WORKSPACE',
      undefined,
      summary
    )
  );
  await page.goto('/console');
  await page.getByRole('button', { name: 'Open console', exact: true }).click();
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: 'Git Changes', exact: true }).click();

  const entries = page.locator('.change-entry:not(.change-tree-folder)');
  const loadMore = page.locator('.change-list > .change-append-state');
  await expect(entries).toHaveCount(99); // The root's src folder occupies one rendered row.
  await expect(page.locator('[data-repository-path="empty"]')).toHaveCount(1);
  await expect(loadMore).not.toBeInViewport();
  for (const count of [199, 299, 398, 450]) {
    await loadMore.scrollIntoViewIfNeeded();
    await expect(entries).toHaveCount(count);
  }
  await expect(loadMore).toHaveCount(0);

  await page.getByRole('button', { name: 'Refresh Git changes', exact: true }).click();
  await expect(entries).toHaveCount(99);
  await expect(loadMore).toHaveCount(1);
  await expect(loadMore).not.toBeInViewport();
});

test('Files Watch snapshots cannot overwrite manually refreshed Git Changes', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/workspaces\/workspace-1\/git\/fetch(?:\?.*)?$/, (route) =>
    json(route, { fetchFailed: false, updated: false })
  );
  await page.unroute(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/);
  let changesReads = 0;
  await page.route(/\/api\/workspaces\/workspace-1\/watch$/, async (route) =>
    fulfillMockWorkspaceWatch(
      page,
      route,
      { id: 'session-1', workspaceId: 'workspace-1' },
      'GIT_WORKSPACE',
      undefined,
      {
        branch: 'stale/branch',
        changes: [
          {
            path: 'stale.txt',
            state: 'UNTRACKED',
            change: 'ADDED',
            diffAvailable: false
          }
        ]
      }
    )
  );
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) => {
    changesReads += 1;
    const fresh = changesReads >= 2;
    return json(route, {
      branch: fresh ? 'fresh/branch' : 'stale/branch',
      changes: [
        {
          path: fresh ? 'fresh.txt' : 'stale.txt',
          state: 'UNTRACKED',
          change: 'ADDED',
          diffAvailable: false
        }
      ],
      repositories: [
        {
          repositoryPath: '',
          repositoryName: '根仓库',
          source: 'ROOT',
          branch: fresh ? 'fresh/branch' : 'stale/branch',
          changes: [
            {
              path: fresh ? 'fresh.txt' : 'stale.txt',
              state: 'UNTRACKED',
              change: 'ADDED',
              diffAvailable: false
            }
          ]
        }
      ]
    });
  });

  await page.goto('/console');
  await page.getByLabel('密码').fill('test-password');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: 'Git 变更' }).click();

  await expect(page.getByText('stale.txt', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '刷新 Git 变更', exact: true }).click();
  await expect(page.getByText('fresh.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('stale.txt', { exact: true })).toHaveCount(0);

  await emitMockWorkspaceSnapshot(page, 'files', {
    files: {
      entries: [{ path: 'README.md', name: 'README.md', kind: 'FILE', size: 12, modifiedAt: 2 }],
      nextCursor: null,
      truncated: false
    }
  });

  await expect(page.getByText('fresh.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('stale.txt', { exact: true })).toHaveCount(0);
  await expect(page.locator('.current-changes .current-branch')).toHaveText('fresh/branch');
});

test('Realtime idle updates only session state without refreshing Git Changes', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.unroute(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/);
  let changesReads = 0;
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) => {
    changesReads += 1;
    return json(route, {
      branch: 'feature/session-refresh',
      changes: [
        {
          path: `after-run-${changesReads}.txt`,
          state: 'UNTRACKED',
          change: 'ADDED',
          diffAvailable: false
        }
      ],
      repositories: [
        {
          repositoryPath: '',
          repositoryName: '根仓库',
          source: 'ROOT',
          branch: 'feature/session-refresh',
          changes: [
            {
              path: `after-run-${changesReads}.txt`,
              state: 'UNTRACKED',
              change: 'ADDED',
              diffAvailable: false
            }
          ]
        }
      ]
    });
  });

  await page.goto('/console');
  await page.getByLabel('密码').fill('test-password');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list button').first().click();
  await page.getByRole('tab', { name: 'Git 变更' }).click();
  await expect.poll(() => changesReads).toBeGreaterThan(0);
  const changesReadsBeforeIdle = changesReads;

  await emitMockSessionEvent(page, 'session', {
    session: {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'vscode-thread-1',
      activity: 'RUNNING',
      control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
    }
  });
  await expect(page.locator('.mar-session-activity.running').first()).toBeVisible();
  await emitMockSessionEvent(page, 'session', {
    session: {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'vscode-thread-1',
      activity: 'IDLE',
      control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
    }
  });

  await expect(page.locator('.mar-session-activity.running')).toHaveCount(0);
  await expect(
    page.getByText(`after-run-${changesReadsBeforeIdle}.txt`, { exact: true })
  ).toBeVisible();
  expect(changesReads).toBe(changesReadsBeforeIdle);
});

for (const section of ['changes', 'files'] as const) {
  for (const selectSession of [true, false]) {
    test(`Completion notifications from any Workspace session refresh ${section}, ${selectSession ? 'another session selected' : 'no session selected'}`, async ({
      page
    }) => {
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      const endpoint = new RegExp(`/api/workspaces/workspace-1/${section}(?:\\?.*)?$`);
      await page.unroute(endpoint);
      let reads = 0;
      await page.route(endpoint, (route) => {
        reads += 1;
        const path = `notification-refresh-${reads}.txt`;
        return json(
          route,
          section === 'changes'
            ? {
                branch: 'feature/notification-refresh',
                repositories: [
                  {
                    repositoryPath: '',
                    repositoryName: 'project',
                    source: 'ROOT',
                    branch: 'feature/notification-refresh',
                    status: 'DIRTY',
                    changes: [{ path, state: 'UNTRACKED', change: 'ADDED', diffAvailable: false }]
                  }
                ]
              }
            : {
                files: {
                  entries: [{ path, name: path, kind: 'FILE', size: 12 }],
                  nextCursor: null
                }
              }
        );
      });
      await page.goto('/console');
      await page.getByLabel('密码').fill('test-password');
      await page.getByRole('button', { name: '进入控制台' }).click();
      await page.getByRole('button', { name: '工作', exact: true }).click();
      await page
        .locator('.workspace-tree')
        .getByRole('button', { name: /node-1/ })
        .click();
      await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
      if (selectSession) await page.locator('.session-list button').first().click();
      if (section === 'changes') await page.getByRole('tab', { name: 'Git 变更' }).click();
      else await page.getByRole('button', { name: '刷新文件', exact: true }).click();
      await expect.poll(() => reads).toBeGreaterThan(0);
      const before = reads;
      await expect(
        page.getByText(`notification-refresh-${before}.txt`, { exact: true })
      ).toBeVisible();

      const now = Date.now();
      const completed = {
        id: 'background-completed',
        kind: 'run',
        title: 'Run complete',
        message: 'Open the session.',
        createdAt: now,
        updatedAt: now,
        expiresAt: now + 60_000,
        read: true,
        target: {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-2'
        }
      };
      const messages = [
        {
          type: 'notification.created',
          notification: {
            ...completed,
            id: 'other-workspace',
            target: { ...completed.target, workspaceId: 'workspace-2' }
          }
        },
        {
          type: 'notification.created',
          notification: {
            ...completed,
            id: 'other-node',
            target: { ...completed.target, nodeId: 'node-2' }
          }
        },
        {
          type: 'notification.created',
          notification: { ...completed, id: 'approval', kind: 'approval' }
        },
        { type: 'notification.updated', notification: completed },
        { type: 'notification.created', notification: completed },
        { type: 'notification.created', notification: completed }
      ];
      await page.evaluate((values) => {
        const mock = (
          window as unknown as {
            __consoleMockWorkbenchWebSocket: { instances: Array<WebSocket & { url: string }> };
          }
        ).__consoleMockWorkbenchWebSocket;
        const socket = mock.instances.find(
          (entry) => entry.url.includes('/api/workbench/live') && entry.readyState === 1
        );
        if (socket === undefined) throw new Error('MOCK_WORKBENCH_SOCKET_NOT_READY');
        for (const message of values)
          socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
      }, messages);
      await expect(
        page.getByText(`notification-refresh-${before + 1}.txt`, { exact: true })
      ).toBeVisible();
      expect(reads).toBe(before + 1);
      const background = {
        id: 'session-2',
        workspaceId: 'workspace-1',
        runner: 'codex',
        activity: 'RUNNING'
      };
      await emitMockWorkspaceSnapshot(page, 'sessions', {
        sessions: [background],
        nextCursor: null
      });
      expect(reads).toBe(before + 1);
      const idleSnapshot = {
        sessions: [{ ...background, activity: 'IDLE' }],
        nextCursor: null
      };
      await emitMockWorkspaceSnapshot(page, 'sessions', idleSnapshot);
      await emitMockWorkspaceSnapshot(page, 'sessions', idleSnapshot);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
      );
      expect(reads).toBe(before + 1);
      await expect(
        page.getByText(`notification-refresh-${before + 1}.txt`, { exact: true })
      ).toBeVisible();
    });
  }
}

test('Realtime and duplicate idle events do not refresh visible Files', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.unroute(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/);
  let filesReads = 0;
  let filesChanged = false;
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) => {
    filesReads += 1;
    return json(route, {
      files: {
        entries: [
          {
            path: filesChanged ? 'after-run.txt' : 'before-run.txt',
            name: filesChanged ? 'after-run.txt' : 'before-run.txt',
            kind: 'FILE',
            size: 12
          }
        ],
        nextCursor: null
      }
    });
  });

  await page.goto('/console');
  await page.getByLabel('密码').fill('test-password');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.locator('.session-list button').first().click();
  await page.getByRole('button', { name: '刷新文件', exact: true }).click();
  await expect(page.getByText('before-run.txt', { exact: true })).toBeVisible();
  const readsBeforeIdle = filesReads;
  filesChanged = true;

  const session = (activity: 'RUNNING' | 'IDLE') => ({
    session: {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'vscode-thread-1',
      activity,
      control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
    }
  });
  await emitMockSessionEvent(page, 'session', session('RUNNING'));
  await expect(page.locator('.mar-session-activity.running').first()).toBeVisible();
  await emitMockSessionEvent(page, 'session', session('IDLE'));
  await expect(page.locator('.mar-session-activity.running')).toHaveCount(0);
  await emitMockSessionEvent(page, 'session', session('IDLE'));
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  await expect(page.getByText('before-run.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('after-run.txt', { exact: true })).toHaveCount(0);
  expect(filesReads).toBe(readsBeforeIdle);
});

test('Git Changes shows branches, file diffs, and confirmed restoration', async ({ page }) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let fileReads = 0;
  let changeReads = 0;
  let holdChangesRefresh = false;
  let failChangesRefresh = false;
  let releaseChangesRefresh: (() => void) | undefined;
  let childDiffRepositoryPath: string | null = null;
  let linkedDiffWorktreePath: string | null = null;
  const binaryDiffRequests: string[] = [];
  let holdFileRefresh = false;
  let releaseFileRefresh: (() => void) | undefined;
  let fileMutation: Record<string, unknown> | undefined;
  let includeLinkedWorktree = true;
  let linkedImageWorktreePath: string | null = null;
  const previewBytes = new Map([
    ['src/main.ts', Buffer.from('export const answer = 42;\n')],
    ['scratch.txt', Buffer.from('未跟踪文件内容\n')],
    ['notes/linked.txt', Buffer.from('linked worktree preview\n')]
  ]);
  const fileRelay = await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    const bytes = previewBytes.get(path);
    if (bytes === undefined) throw new Error(`Unexpected preview path: ${path}`);
    return bytes;
  });
  await page.route('**/api/workspaces/workspace-1/files/content?**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const path = params.get('path');
    if (path === 'assets/linked.png') linkedImageWorktreePath = params.get('worktreePath');
    if (path !== 'assets/logo.png' && path !== 'assets/linked.png')
      return route.fulfill({ status: 404 });
    expect(params.get('maxWidth')).toBe('2560');
    expect(params.get('maxHeight')).toBe('2560');
    return route.fulfill(onePixelPreview);
  });
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'UNAVAILABLE' } })
  );
  await page.route('**/api/workspaces/workspace-1/git/fetch?**', (route) =>
    json(route, { fetchFailed: false, updated: false })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/files\/mutate$/, async (route) => {
    fileMutation = route.request().postDataJSON() as Record<string, unknown>;
    return json(route, { file: { path: 'created-folder' } });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, async (route) => {
    fileReads += 1;
    if (holdFileRefresh) await new Promise<void>((resolve) => (releaseFileRefresh = resolve));
    const path = new URL(route.request().url()).searchParams.get('path');
    return json(route, {
      files: {
        entries:
          path === 'src'
            ? [{ path: 'src/main.ts', name: 'main.ts', kind: 'FILE', size: 25, modifiedAt: 1 }]
            : [
                { path: 'src', name: 'src', kind: 'DIRECTORY', size: null, modifiedAt: 1 },
                ...(fileMutation?.['action'] === 'CREATE_DIRECTORY'
                  ? [
                      {
                        path: 'created-folder',
                        name: 'created-folder',
                        kind: 'DIRECTORY',
                        size: null,
                        modifiedAt: 1
                      }
                    ]
                  : []),
                {
                  path: 'very-long-file-name-that-needs-horizontal-scrolling-in-the-explorer.ts',
                  name: 'very-long-file-name-that-needs-horizontal-scrolling-in-the-explorer.ts',
                  kind: 'FILE',
                  size: 25,
                  modifiedAt: 1
                }
              ],
        nextCursor: null,
        truncated: false
      }
    });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, async (route) => {
    changeReads += 1;
    if (holdChangesRefresh)
      await new Promise<void>((resolve) => {
        releaseChangesRefresh = resolve;
      });
    if (failChangesRefresh) return json(route, { error: { code: 'CHANGES_REFRESH_FAILED' } }, 503);
    return json(route, {
      branch: 'feature/inspector',
      restoreToHead: true,
      changes: [
        {
          path: 'src/main.ts',
          state: 'UNSTAGED',
          change: 'MODIFIED',
          diffAvailable: true
        },
        { path: 'src/staged.ts', state: 'STAGED', change: 'MODIFIED', diffAvailable: true },
        { path: 'assets/logo.png', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true },
        { path: 'scratch.txt', state: 'UNTRACKED', change: 'ADDED', diffAvailable: false },
        {
          path: 'docs/19-工作台通知中心与非阻塞上传方案的超长文件名.md',
          state: 'UNTRACKED',
          change: 'ADDED',
          diffAvailable: false
        },
        {
          path: 'ee/web/src/workbench/notifications/deeply/nested/short.ts',
          state: 'UNTRACKED',
          change: 'ADDED',
          diffAvailable: false
        }
      ],
      worktrees: [
        {
          directoryName: 'actual-project-directory',
          branch: 'feature/inspector',
          head: 'a'.repeat(40),
          current: true,
          status: 'DIRTY',
          locked: false,
          prunable: false
        },
        {
          directoryName: 'clean-agent',
          branch: 'agent/clean',
          head: 'b'.repeat(40),
          current: false,
          status: 'CLEAN',
          locked: false,
          prunable: false
        },
        {
          directoryName: 'detached-agent',
          branch: null,
          head: 'c'.repeat(40),
          current: false,
          status: 'UNAVAILABLE',
          locked: true,
          prunable: true
        }
      ].filter((worktree) => includeLinkedWorktree || worktree.current),
      worktreesTruncated: includeLinkedWorktree,
      repositories: [
        {
          repositoryPath: '',
          repositoryName: 'actual-project-directory',
          source: 'ROOT',
          physicalPath: '/srv/workspaces/actual-project-directory',
          current: true,
          branch: 'feature/inspector',
          head: 'a'.repeat(40),
          status: 'DIRTY',
          locked: false,
          prunable: false,
          changes: [
            { path: 'src/main.ts', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true },
            { path: 'src/staged.ts', state: 'STAGED', change: 'MODIFIED', diffAvailable: true },
            {
              path: 'assets/logo.png',
              state: 'UNSTAGED',
              change: 'MODIFIED',
              diffAvailable: true
            },
            { path: 'scratch.txt', state: 'UNTRACKED', change: 'ADDED', diffAvailable: false },
            {
              path: 'docs/19-工作台通知中心与非阻塞上传方案的超长文件名.md',
              state: 'UNTRACKED',
              change: 'ADDED',
              diffAvailable: false
            },
            {
              path: 'ee/web/src/workbench/notifications/deeply/nested/short.ts',
              state: 'UNTRACKED',
              change: 'ADDED',
              diffAvailable: false
            }
          ]
        },
        {
          repositoryPath: 'packages/child',
          repositoryName: 'child',
          source: 'SUBMODULE',
          branch: 'main',
          changes: [
            { path: 'src/child.ts', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true }
          ]
        },
        {
          repositoryPath: 'packages/empty-child',
          repositoryName: 'empty-child',
          status: includeLinkedWorktree ? 'UNAVAILABLE' : 'CLEAN',
          ...(includeLinkedWorktree
            ? {
                error: {
                  code: 'GIT_SUBMODULE_MAPPING_MISSING',
                  message: 'Submodule mapping is missing.',
                  details: 'Check the parent mapping.'
                }
              }
            : {}),
          source: 'SUBMODULE',
          branch: 'develop',
          changes: []
        },
        {
          repositoryPath: '',
          repositoryName: 'linked-review',
          source: 'WORKTREE',
          worktreePath: '/srv/worktrees/linked-review',
          physicalPath: '/srv/worktrees/linked-review',
          current: false,
          branch: 'agent/review',
          head: 'd'.repeat(40),
          status: 'DIRTY',
          locked: false,
          prunable: false,
          changes: [
            {
              path: 'src/linked.ts',
              state: 'UNSTAGED',
              change: 'MODIFIED',
              diffAvailable: true
            },
            {
              path: 'assets/linked.png',
              state: 'UNSTAGED',
              change: 'MODIFIED',
              diffAvailable: true
            },
            {
              path: 'notes/linked.txt',
              state: 'UNTRACKED',
              change: 'ADDED',
              diffAvailable: false
            }
          ]
        }
      ].filter((repository) => includeLinkedWorktree || repository.source !== 'WORKTREE')
    });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/changes\/diff(?:\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path');
    if (path === 'assets/logo.png' || path === 'assets/linked.png') binaryDiffRequests.push(path);
    if (path === 'src/child.ts') childDiffRepositoryPath = url.searchParams.get('repositoryPath');
    if (path === 'src/linked.ts') {
      linkedDiffWorktreePath = url.searchParams.get('worktreePath');
      return json(route, {
        diff: {
          binary: false,
          afterText: 'export const linked = true;\n',
          text: 'diff --git a/src/linked.ts b/src/linked.ts\n@@ -1 +1 @@\n-export const linked = false;\n+export const linked = true;\n'
        }
      });
    }
    if (path === 'assets/linked.png') {
      linkedDiffWorktreePath = url.searchParams.get('worktreePath');
      return json(route, { diff: { binary: true, truncated: false } });
    }
    if (path === 'src/staged.ts') {
      return json(route, {
        diff: {
          binary: false,
          afterText: 'export const stage = "after";\n',
          text: 'diff --git a/src/staged.ts b/src/staged.ts\n@@ -1 +1 @@\n-export const stage = "before";\n+export const stage = "after";\n'
        }
      });
    }
    if (path === 'assets/logo.png') {
      return json(route, {
        diff: {
          binary: true,
          truncated: false
        }
      });
    }
    return json(route, {
      diff: {
        binary: false,
        afterText: 'export const answer = 42;\nconst stable = true;\nconst tail = "after";\n',
        text: 'diff --git a/src/main.ts b/src/main.ts\n@@ -1 +1 @@\n-export const answer = 41;\n+export const answer = 42;\n@@ -3 +3 @@\n-const tail = "before";\n+const tail = "after";\n'
      }
    });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/changes\/restore(?:\?.*)?$/, (route) =>
    write(route, writes, { restored: true })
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
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await expect(page.locator('.file-explorer .workspace-upload-input')).toBeHidden();
  const toolbarItemRows = await page
    .locator('.file-explorer > .explorer-toolbar')
    .evaluate((toolbar) =>
      [...toolbar.children]
        .filter((element) => getComputedStyle(element).display !== 'none')
        .map((element) => Math.round(element.getBoundingClientRect().top))
    );
  expect(Math.max(...toolbarItemRows) - Math.min(...toolbarItemRows)).toBeLessThan(8);
  const fileToolbarLayout = await page
    .locator('.file-explorer > .explorer-toolbar')
    .evaluate((toolbar) => {
      const toolbarRect = toolbar.getBoundingClientRect();
      const filter = toolbar.querySelector('.file-display-filter')?.getBoundingClientRect();
      const firstButton = toolbar
        .querySelector('.file-explorer-utility-button')
        ?.getBoundingClientRect();
      const style = getComputedStyle(toolbar);
      return {
        height: Math.round(toolbarRect.height),
        filterOffset: Math.round((filter?.left ?? toolbarRect.left) - toolbarRect.left),
        inset: Math.round(Number.parseFloat(style.paddingInlineStart)),
        firstButtonOffset: Math.round((firstButton?.left ?? toolbarRect.left) - toolbarRect.left),
        borderBottomWidth: style.borderBottomWidth
      };
    });
  expect(fileToolbarLayout.height).toBe(43);
  expect(fileToolbarLayout.inset).toBeGreaterThan(0);
  expect(fileToolbarLayout.filterOffset).toBe(fileToolbarLayout.inset);
  expect(fileToolbarLayout.firstButtonOffset).toBeGreaterThan(fileToolbarLayout.filterOffset);
  expect(fileToolbarLayout.borderBottomWidth).toBe('1px');
  expect(
    await page
      .locator('.file-explorer > .explorer-toolbar .file-explorer-utility-button')
      .evaluateAll((buttons) =>
        buttons.slice(0, 2).map((button) => button.getAttribute('aria-label'))
      )
  ).toEqual(['刷新文件', '上传文件']);
  await expect(page.getByPlaceholder('按名称或路径过滤')).toBeVisible();
  const refreshFilesButton = page.getByRole('button', { name: '刷新文件', exact: true });
  await expect(refreshFilesButton).toBeVisible();
  await expect(refreshFilesButton).toBeEnabled();
  const fileReadsBeforeRefresh = fileReads;
  await refreshFilesButton.click();
  await expect.poll(() => fileReads).toBe(fileReadsBeforeRefresh + 1);
  const fileTree = page.getByRole('tree', { name: '文件树' });
  const fileTreeViewport = page.locator('.file-explorer .workspace-file-tree');
  await expect(fileTreeViewport).toHaveCSS('overflow-x', 'auto');
  await expect
    .poll(() => fileTreeViewport.evaluate((element) => element.scrollWidth - element.clientWidth))
    .toBeGreaterThan(0);
  await fileTree.getByRole('treeitem', { name: 'src', exact: true }).locator('.tree-name').click();
  const manuallyOpenedFile = fileTree.getByRole('treeitem', { name: 'src/main.ts', exact: true });
  await expect(manuallyOpenedFile).toHaveCSS('cursor', 'pointer');
  await manuallyOpenedFile.locator('.tree-name').click({ button: 'right' });
  for (const name of [
    '打开',
    '在独立窗口打开',
    '下载',
    '复制相对路径',
    '复制绝对路径',
    '重命名',
    '删除'
  ]) {
    const item = page.getByRole('menuitem', { name, exact: true });
    await expect(item).toBeVisible();
    await expect(item.locator('svg.mar-icon')).toHaveCount(1);
  }
  await page.keyboard.press('Escape');
  const rootDirectory = fileTree.getByRole('treeitem', { name: '/project', exact: true });
  await expect(rootDirectory).toContainText('project');
  await rootDirectory.press('Shift+F10');
  for (const name of ['新建文件', '新建文件夹', '上传文件', '复制相对路径', '复制绝对路径']) {
    const item = page.getByRole('menuitem', { name, exact: true });
    await expect(item).toBeVisible();
    await expect(item.locator('svg.mar-icon')).toHaveCount(1);
  }
  const [rootDirectoryBox, rootMenuBox] = await Promise.all([
    rootDirectory.boundingBox(),
    page.getByRole('menu').boundingBox()
  ]);
  expect(rootDirectoryBox).not.toBeNull();
  expect(rootMenuBox).not.toBeNull();
  expect(rootMenuBox?.y ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
    (rootDirectoryBox?.y ?? 0) + (rootDirectoryBox?.height ?? 0) + 24
  );
  await manuallyOpenedFile.hover();
  await expect(page.getByRole('menuitem', { name: '新建文件夹' })).toBeVisible();
  const menuFlashedAtViewportOrigin = page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const startedAt = performance.now();
        let flashed = false;
        const inspect = () => {
          for (const popper of document.querySelectorAll<HTMLElement>('.mar-ui-dropdown__popup')) {
            const rect = popper.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && rect.x < 20 && rect.y < 20) flashed = true;
          }
          if (performance.now() - startedAt < 400) requestAnimationFrame(inspect);
          else resolve(flashed);
        };
        requestAnimationFrame(inspect);
      })
  );
  await page.getByPlaceholder('按名称或路径过滤').click();
  expect(await menuFlashedAtViewportOrigin).toBe(false);
  await rootDirectory.press('Shift+F10');
  await page.getByRole('menuitem', { name: '新建文件夹' }).click();
  const createDirectoryDialog = page.getByRole('dialog', { name: '新建文件夹' });
  await createDirectoryDialog.getByRole('textbox').fill('created-folder');
  await createDirectoryDialog.getByRole('button', { name: '新建文件夹' }).click();
  await expect
    .poll(() => fileMutation)
    .toMatchObject({
      action: 'CREATE_DIRECTORY',
      path: 'created-folder'
    });
  await expect(createDirectoryDialog).toBeHidden();
  await expect(
    fileTree.getByRole('treeitem', { name: 'created-folder', exact: true })
  ).toHaveAttribute('aria-selected', 'true');
  await manuallyOpenedFile.locator('.tree-name').click();
  await expect(manuallyOpenedFile).toHaveAttribute('aria-selected', 'true');
  await fileTreeViewport.evaluate((tree) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['attachment'], 'notes.txt'));
    tree.dispatchEvent(
      new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer })
    );
  });
  await expect(fileTreeViewport).toHaveClass(/is-root-drop-target/);
  await fileTreeViewport.evaluate((tree) =>
    tree.dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: document.body }))
  );
  await expect(fileTreeViewport).not.toHaveClass(/is-root-drop-target/);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
  const changeReadsBeforeOpen = changeReads;
  await page.getByRole('tab', { name: 'Git 变更' }).click();
  await expect.poll(() => changeReads).toBe(changeReadsBeforeOpen + 1);

  await expect(page.locator('.git-worktrees')).toHaveCount(0);
  await expect(page.getByText('仅显示部分 Git 工作树', { exact: true })).toBeVisible();

  const tabGap = await page.locator('.workbench-aside-tabs').evaluate((element) => {
    const tabs = [...element.querySelectorAll<HTMLElement>('[role="tab"]')];
    return (
      (tabs[1]?.getBoundingClientRect().left ?? 0) - (tabs[0]?.getBoundingClientRect().right ?? 0)
    );
  });
  expect(tabGap).toBeGreaterThanOrEqual(0);
  expect(tabGap).toBeLessThanOrEqual(4);
  const refreshChangesButton = page.getByRole('button', {
    name: '刷新 Git 变更',
    exact: true
  });
  await expect(refreshChangesButton).toBeVisible();
  await expect(refreshChangesButton).toHaveAttribute('type', 'button');
  await expect(refreshChangesButton).toHaveClass(/changes-refresh-button/u);
  await expect(refreshChangesButton).toHaveClass(/mar-icon-action/u);
  await expect(refreshChangesButton).not.toHaveClass(/mar-ui-button/u);
  holdChangesRefresh = true;
  failChangesRefresh = true;
  const changeReadsBeforeRefresh = changeReads;
  await refreshChangesButton.click();
  await expect.poll(() => changeReads).toBe(changeReadsBeforeRefresh + 1);
  await expect.poll(() => releaseChangesRefresh !== undefined).toBe(true);
  await expect(page.getByRole('button', { name: '查看 src/main.ts 的 Diff' })).toBeEnabled();
  releaseChangesRefresh?.();
  await expect(refreshChangesButton).toBeEnabled();
  await expect(page.getByRole('button', { name: '查看 src/main.ts 的 Diff' })).toBeEnabled();
  holdChangesRefresh = false;
  failChangesRefresh = false;
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const changeReadsBeforeReopen = changeReads;
  await page.getByRole('tab', { name: 'Git 变更' }).click();
  await expect.poll(() => changeReads).toBe(changeReadsBeforeReopen + 1);
  await expect(page.locator('.change-repository-heading .current-branch').first()).toHaveText(
    'feature/inspector'
  );
  const branchTag = page.locator('.session-heading-meta .workspace-branch-tag');
  await expect(branchTag.getByRole('img', { name: 'Git' })).toBeVisible();
  await expect(branchTag).toHaveText('feature/inspector');
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await expect(refreshFilesButton).toBeEnabled();
  holdFileRefresh = true;
  await refreshFilesButton.click();
  await expect.poll(() => releaseFileRefresh !== undefined).toBe(true);
  await expect(manuallyOpenedFile).toBeVisible();
  await page.getByRole('tab', { name: 'Git 变更' }).click();
  await expect(page.getByRole('button', { name: '查看 src/main.ts 的 Diff' })).toBeEnabled();
  releaseFileRefresh?.();
  holdFileRefresh = false;
  await expect(page.locator('.current-changes')).toHaveCSS('overflow-y', 'auto');
  await expect(
    page.locator('.change-repository-empty').filter({ hasText: 'GIT_SUBMODULE_MAPPING_MISSING' })
  ).toBeVisible();
  await expect(page.locator('.change-repository-empty')).toContainText('Check the parent mapping.');
  await expect(page.locator('.change-repository-heading strong')).toHaveText([
    'actual-project-directory',
    'child',
    'empty-child',
    'linked-review'
  ]);
  await expect(page.locator('.change-repository-heading .repository-branch')).toHaveText([
    'feature/inspector',
    'main',
    'develop',
    'agent/review'
  ]);
  await expect(page.locator('.change-repository-heading .repository-kind')).toHaveText([
    '根仓库',
    '子模块',
    '子模块',
    '工作树'
  ]);
  await expect(
    page.locator('.change-repository-heading').first().getByText('当前', { exact: true })
  ).toBeVisible();
  await expect(
    page
      .locator('.change-repository-heading')
      .filter({ hasText: 'linked-review' })
      .locator('.repository-physical-path')
  ).toHaveText('/srv/worktrees/linked-review');
  await expect(page.locator('.change-repository-heading .changes-refresh-button')).toHaveCount(1);
  await expect(page.locator('.change-repository-empty')).toContainText(
    'GIT_SUBMODULE_MAPPING_MISSING'
  );
  await page.getByRole('button', { name: '显示方式', exact: true }).click();
  await page.getByRole('menuitemradio', { name: '平铺列表', exact: true }).click();
  const rootChangeList = page.locator('.change-list > li.change-entry');
  await expect(rootChangeList.first()).toContainText('main.ts');
  await expect(
    page.getByRole('button', { name: '查看 packages/child/src/child.ts 的 Diff' })
  ).toBeVisible();
  const mainChange = page.getByRole('button', { name: '查看 src/main.ts 的 Diff' });
  await expect(mainChange.locator('.change-file-name')).toHaveText('main.ts');
  await expect(mainChange.locator('.change-directory')).toHaveText('src');
  await expect(mainChange).not.toHaveAttribute('title');
  await mainChange.hover();
  await expect(page.getByRole('tooltip').filter({ hasText: 'src/main.ts' })).toHaveText(
    'src/main.ts'
  );
  await expect(mainChange.locator('.change-directory')).toHaveCSS('margin-left', '7.92px');
  await expect(mainChange.locator('xpath=..')).toHaveCSS('border-top-width', '0px');
  const longChange = page.getByRole('button', {
    name: '预览 docs/19-工作台通知中心与非阻塞上传方案的超长文件名.md'
  });
  await expect(longChange).not.toHaveAttribute('title');
  await longChange.hover();
  await expect(page.getByRole('tooltip').filter({ hasText: '19-工作台通知中心' })).toHaveText(
    'docs/19-工作台通知中心与非阻塞上传方案的超长文件名.md'
  );
  const longPathContent = longChange.locator('.change-path-content');
  await expect(longPathContent).toHaveCSS('text-overflow', 'ellipsis');
  const shortFileInLongDirectory = page.getByRole('button', {
    name: '预览 ee/web/src/workbench/notifications/deeply/nested/short.ts'
  });
  const deepPathContent = shortFileInLongDirectory.locator('.change-path-content');
  await expect(deepPathContent).toHaveCSS('text-overflow', 'ellipsis');
  const deepFileHeading = shortFileInLongDirectory.locator('.change-file-heading');
  const deepFileName = shortFileInLongDirectory.locator('.change-file-name');
  const deepDirectory = shortFileInLongDirectory.locator('.change-directory');
  await expect(deepFileName).toHaveText('short.ts');
  await expect(deepFileHeading).toHaveCSS('flex-shrink', '0');
  await expect(deepDirectory).toHaveCSS('overflow', 'hidden');
  expect((await deepFileName.boundingBox())?.width ?? 0).toBeGreaterThan(24);
  const modifiedStatus = rootChangeList.first().locator('.mar-file-change-status');
  await expect(modifiedStatus).toHaveText('M');
  await modifiedStatus.hover();
  await expect(page.getByRole('tooltip').filter({ hasText: 'MODIFIED' })).toHaveText('MODIFIED');
  const stagedStatus = page.locator('.change-layer-status').filter({ hasText: /^S$/ });
  await expect(stagedStatus).toHaveText('S');
  await stagedStatus.hover();
  await expect(page.getByRole('tooltip').filter({ hasText: '已暂存' })).toHaveText('已暂存');
  await page.getByRole('button', { name: '预览 scratch.txt' }).click();
  const preview = page.getByRole('dialog', { name: 'scratch.txt 文件预览' });
  await expect(preview.getByLabel('代码编辑器预览')).toContainText('未跟踪文件内容');
  await preview.getByRole('button', { name: '文件内查找' }).click();
  const previewFind = preview.getByRole('search', { name: '文件内查找' });
  await expect(previewFind).toBeVisible();
  await previewFind.getByPlaceholder('查找').fill('文件');
  await expect(previewFind.getByPlaceholder('查找')).toHaveValue('文件');
  await page.keyboard.press('Escape');
  await expect(previewFind).toBeHidden();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await expect(page.getByRole('button', { name: '删除未跟踪文件 scratch.txt' })).toBeVisible();
  await page.getByRole('button', { name: '查看 src/main.ts 的 Diff' }).click();
  const diff = page.getByRole('dialog');
  await expect(diff).toHaveAccessibleName('src/main.ts Git 差异');
  await expect(diff.and(page.locator('dialog:modal'))).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const root = document.scrollingElement!;
        return root.scrollHeight <= root.clientHeight && root.scrollWidth <= root.clientWidth;
      })
    )
    .toBe(true);
  await expect(diff.locator('.mar-file-preview-content')).toHaveCSS('overflow', 'hidden');
  await expect(diff.getByLabel('工作树文件全文')).toHaveCSS('scrollbar-width', /^(none|thin)$/);
  const expectedMinimapColor = await diff.evaluate((surface) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'color-mix(in srgb, var(--mar-text-secondary) 48%, transparent)';
    surface.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  await expect(diff.locator('.diff-minimap-viewport')).toHaveCSS(
    'background-color',
    expectedMinimapColor
  );
  await expect(diff.locator('.diff-minimap')).toHaveCSS('user-select', 'none');
  await expect(diff.locator('.diff-minimap-viewport')).toHaveCSS('cursor', 'grab');
  const diffBounds = await diff.boundingBox();
  const minimapBounds = await diff.locator('.diff-minimap').boundingBox();
  expect(diffBounds).not.toBeNull();
  expect(minimapBounds).not.toBeNull();
  expect((minimapBounds?.y ?? 0) + (minimapBounds?.height ?? 0)).toBeLessThanOrEqual(
    (diffBounds?.y ?? 0) + (diffBounds?.height ?? 0) + 1
  );
  const workingTree = diff.getByLabel('工作树文件全文');
  await expect(workingTree).toContainText('export const answer = 41;');
  await expect(workingTree).toContainText('export const answer = 42;');
  await expect(diff.locator('.workspace-file-page-frame.is-embedded')).toBeFocused();
  await workingTree.click();
  await page.keyboard.press('Control+f');
  const inlineFind = diff.getByRole('search', { name: '文件内查找' });
  await expect(inlineFind.getByPlaceholder('查找')).toBeFocused();
  await inlineFind.getByPlaceholder('查找').fill('answer');
  await expect(inlineFind).toContainText('1 / 2');
  await page.keyboard.press('Enter');
  await expect(inlineFind).toContainText('2 / 2');
  await page.keyboard.press('Shift+Enter');
  await expect(inlineFind).toContainText('1 / 2');
  await workingTree.click();
  await page.keyboard.press('Escape');
  await expect(inlineFind).toBeHidden();
  await expect(diff).toBeVisible();
  await expect(workingTree.locator('.is-deleted')).toHaveCount(2);
  await expect(workingTree.locator('.is-added')).toHaveCount(2);
  await expect(diff.locator('.unified-diff-line.is-active')).toHaveCount(2);
  await expect(diff.getByLabel('Diff 代码缩略图')).toBeVisible();
  await expect(diff.locator('.diff-minimap-row.is-added')).toHaveCount(2);
  await expect(diff.locator('.diff-minimap-row.is-deleted')).toHaveCount(2);
  await expect(diff.locator('.diff-minimap-row.is-context')).toHaveCount(1);
  await expect(diff.locator('.diff-minimap-viewport')).toBeVisible();
  const diffCounter = diff
    .locator('.diff-preview-toolbar .diff-toolbar-count')
    .filter({ hasText: '差异' });
  await expect(diffCounter).toHaveText('差异 1 / 2');
  await diff.getByRole('button', { name: '更多文件操作' }).click();
  await diff.getByRole('menuitem', { name: '下一个差异' }).click();
  await expect(diffCounter).toHaveText('差异 2 / 2');
  await page.keyboard.press('ArrowUp');
  await expect(diffCounter).toHaveText('差异 1 / 2');
  await diff.getByRole('button', { name: '更多文件操作' }).click();
  await diff.getByRole('menuitem', { name: '下一个文件' }).click();
  await expect(diff).toHaveAccessibleName('src/staged.ts Git 差异');
  await diff.getByRole('button', { name: '更多文件操作' }).click();
  await diff.getByRole('menuitem', { name: '上一个文件' }).click();
  await expect(diff).toHaveAccessibleName('src/main.ts Git 差异');
  await page.locator('.workspace-file-tab.is-active .workspace-file-tab-close').click();
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);

  await page.getByRole('button', { name: '预览 assets/logo.png' }).click();
  const binaryFilePreview = page.getByRole('dialog', { name: 'assets/logo.png 文件预览' });
  const binaryImage = binaryFilePreview.locator('img');
  await expect(binaryImage).toBeVisible();
  await expect
    .poll(() => binaryImage.evaluate((image) => (image as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);

  await page.getByRole('button', { name: '将 src/main.ts 还原到 HEAD' }).click();
  await page.getByRole('button', { name: '还原到 HEAD', exact: true }).click();
  await expect
    .poll(() => writes.filter((entry) => entry.url.includes('/changes/restore')).length)
    .toBe(1);
  expect(writes.find((entry) => entry.url.includes('/changes/restore'))).toMatchObject({
    csrf: 'csrf-1',
    body: expect.stringContaining('"restoreToHead":{"paths":["src/main.ts"],"removeAdded":[]}')
  });
  await page.getByRole('button', { name: '查看 packages/child/src/child.ts 的 Diff' }).click();
  const childDiff = page.getByRole('dialog', {
    name: 'src/child.ts Git 差异'
  });
  await expect(childDiff).toBeVisible();
  expect(childDiffRepositoryPath).toBe('packages/child');
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();

  await page
    .getByRole('button', {
      name: '查看 /srv/worktrees/linked-review/src/linked.ts 的 Diff'
    })
    .click();
  const linkedDiff = page.getByRole('dialog', {
    name: 'src/linked.ts Git 差异'
  });
  await expect(linkedDiff).toBeVisible();
  expect(linkedDiffWorktreePath).toBe('/srv/worktrees/linked-review');
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();

  await page
    .getByRole('button', {
      name: '预览 /srv/worktrees/linked-review/notes/linked.txt'
    })
    .click();
  const linkedPreview = page.getByRole('dialog', {
    name: 'notes/linked.txt 文件预览'
  });
  await expect(linkedPreview.getByLabel('代码编辑器预览')).toContainText('linked worktree preview');
  expect(fileRelay().descriptors).toContainEqual(
    expect.objectContaining({
      resource: expect.objectContaining({
        path: 'notes/linked.txt',
        worktreePath: '/srv/worktrees/linked-review'
      })
    })
  );
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();

  await page
    .getByRole('button', {
      name: '预览 /srv/worktrees/linked-review/assets/linked.png'
    })
    .click();
  const linkedBinaryPreview = page.getByRole('dialog', {
    name: 'assets/linked.png 文件预览'
  });
  const linkedImage = linkedBinaryPreview.locator('img');
  await expect(linkedImage).toBeVisible();
  await expect
    .poll(() => linkedImage.evaluate((image) => (image as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  expect(linkedImageWorktreePath).toBe('/srv/worktrees/linked-review');
  expect(binaryDiffRequests).toEqual([]);
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);

  await page
    .getByRole('button', {
      name: '将 /srv/worktrees/linked-review/src/linked.ts 还原到 HEAD'
    })
    .click();
  await page.getByRole('button', { name: '还原到 HEAD', exact: true }).click();
  await expect
    .poll(
      () =>
        writes.filter(
          (entry) =>
            entry.url.includes('/changes/restore') &&
            entry.body.includes('/srv/worktrees/linked-review')
        ).length
    )
    .toBe(1);

  includeLinkedWorktree = false;
  await refreshChangesButton.click();
  await expect(page.locator('.change-repository-heading strong')).toHaveText([
    'actual-project-directory',
    'child',
    'empty-child'
  ]);
  await expect(page.locator('.git-worktrees')).toHaveCount(0);
  await expect(page.locator('.change-repository-empty')).toHaveText('暂无未提交的更改');
});
