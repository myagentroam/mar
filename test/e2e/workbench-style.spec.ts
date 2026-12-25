import { grantClipboardPermissions } from './support/clipboard.js';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { conversationSnapshotSchema } from '../../packages/protocol/src/index.js';
import {
  makeConversation,
  makeConversationDirectoryPage
} from './support/conversation-directory-fixture.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import {
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  json,
  mockConsoleApi
} from './support/web-console-api.js';
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/workbench-style.html',
    'test/e2e/support/conversation-entry.html',
    'test/e2e/support/visual-alignment.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});
test.beforeEach(async ({ page }) => {
  await page.route(/\/api\/conversation-projects(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } })
  );
});

test('Git Changes combines file states and confirms restore to HEAD', async ({
  page
}, testInfo) => {
  const changes = [
    { path: 'docs/design/SCHEDULED_SESSIONS.md', state: 'UNSTAGED', change: 'MODIFIED' },
    { path: 'docs/design/SCHEDULED_SESSIONS.md', state: 'STAGED', change: 'MODIFIED' },
    { path: 'docs/design/WEB_WORKBENCH.md', state: 'UNSTAGED', change: 'MODIFIED' },
    { path: 'docs/design/new-staged.md', state: 'STAGED', change: 'ADDED' },
    { path: 'docs/design/notes.md', state: 'UNTRACKED', change: 'ADDED' },
    { path: 'docs/design/guides/authoring.md', state: 'UNTRACKED', change: 'ADDED' },
    { path: 'src/workspace/git.ts', state: 'UNSTAGED', change: 'MODIFIED' },
    { path: 'properties/local.md', state: 'UNTRACKED', change: 'ADDED' },
    { path: 'properties/other.md', state: 'UNTRACKED', change: 'ADDED' },
    { path: 'draft.md', state: 'UNSTAGED', change: 'ADDED' }
  ].map((entry) => ({ ...entry, diffAvailable: true }));
  const restoreRequests: unknown[] = [];
  let remaining: ((typeof changes)[number] & { deleteUntrackedUnavailable?: true })[] = changes;
  let truncated = false;
  let restoreToHead = true;
  let deleteUntrackedBatch = true;
  let branch = 'develop';
  await page.route('**/api/workspaces/workspace/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('/git/fetch'))
      return route.fulfill({ json: { fetchFailed: false, updated: false } });
    if (pathname.endsWith('/changes/restore')) {
      const body = route.request().postDataJSON();
      restoreRequests.push(body);
      remaining =
        body.restoreToHead !== undefined
          ? remaining.filter(
              (entry) =>
                entry.state === 'UNTRACKED' || !body.restoreToHead.paths.includes(entry.path)
            )
          : body.deleteUntracked !== undefined
            ? remaining.filter(
                (entry) =>
                  entry.state !== 'UNTRACKED' || !body.deleteUntracked.paths.includes(entry.path)
              )
            : remaining.filter((entry) => entry.path !== body.path);
      return route.fulfill({ json: { restored: true } });
    }
    return route.fulfill({
      json: pathname.endsWith('/changes')
        ? {
            restoreToHead,
            deleteUntrackedBatch,
            changes: remaining,
            repositories: [
              {
                repositoryPath: '',
                repositoryName: 'my-agent-roam',
                physicalPath: '/home/example/my-agent-roam',
                source: 'ROOT',
                current: true,
                branch,
                status: 'DIRTY',
                changes: remaining,
                changesTruncated: truncated,
                tracking: { upstream: 'origin/develop', ahead: 1, behind: 0 }
              },
              {
                repositoryPath: '.agents/skills/mar-forge',
                repositoryName: 'mar-forge',
                source: 'SUBMODULE',
                branch: 'develop',
                status: 'CLEAN',
                changes: []
              }
            ]
          }
        : { files: { entries: [], nextCursor: null } }
    });
  });
  await page.setViewportSize({ width: 1280, height: 1080 });
  const open = async () => {
    await page.goto(`${fixture.url}workbench-style.html?theme=dark&git-previews=1&locale=zh-CN`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector.evaluate((element) => {
      (element as HTMLElement).style.width = '520px';
    });
    await inspector.getByRole('tab', { name: 'Git 变更', exact: true }).click();
    return inspector;
  };
  let inspector = await open();
  const directory = () => inspector.getByRole('button', { name: 'docs/design', exact: true });
  const action = () => inspector.getByRole('button', { name: '将 docs/design 还原到 HEAD' });
  const view = () => inspector.getByRole('button', { name: '显示方式', exact: true });
  const treeOption = page.getByRole('menuitemradio', { name: '目录树', exact: true });
  const flatOption = page.getByRole('menuitemradio', { name: '平铺列表', exact: true });
  await expect(directory()).toHaveAttribute('aria-expanded', 'true');
  const deleteFolder = (path: string) =>
    inspector.getByRole('button', { name: `批量删除 ${path} 下的未跟踪文件`, exact: true });
  await expect(deleteFolder('properties')).toBeVisible();
  await expect(deleteFolder('docs/design')).toBeVisible();
  await expect(inspector.getByRole('button', { name: '将 properties 还原到 HEAD' })).toHaveCount(0);
  await expect(
    inspector.getByRole('button', { name: '删除未跟踪文件 properties/local.md' })
  ).toBeVisible();
  await expect(
    inspector
      .locator('.change-tree-folder')
      .filter({ has: page.getByRole('button', { name: 'docs/design', exact: true }) })
  ).toHaveText('docs/design');
  await expect(inspector.getByText('SCHEDULED_SESSIONS.md', { exact: true })).toHaveCount(1);
  await expect(
    inspector.getByRole('button', { name: '将 docs/design/SCHEDULED_SESSIONS.md 还原到 HEAD' })
  ).toHaveCount(1);
  const dualState = inspector.locator('.change-entry').filter({ hasText: 'SCHEDULED_SESSIONS.md' });
  const singleState = inspector.locator('.change-entry').filter({ hasText: 'WEB_WORKBENCH.md' });
  const treeLayout = (path: Locator) =>
    path.evaluate((element) => {
      const icon = element.querySelector('.file-type-icon')!.getBoundingClientRect();
      const name = element
        .querySelector('.change-tree-name, .change-file-name')!
        .getBoundingClientRect();
      const arrow = element.querySelector('.mar-icon')?.getBoundingClientRect();
      return {
        iconX: icon.left,
        nameX: name.left,
        labelHeightDelta: name.height - icon.height,
        arrowGap: arrow ? icon.left - arrow.right : null
      };
    });
  const rootFolder = await treeLayout(directory());
  const rootFile = await treeLayout(
    inspector.locator('.change-path').filter({ has: page.getByText('draft.md', { exact: true }) })
  );
  const nestedFolder = await treeLayout(
    inspector.getByRole('button', { name: 'guides', exact: true })
  );
  const nestedFile = await treeLayout(singleState.locator('.change-path'));
  for (const [folder, file] of [
    [rootFolder, rootFile],
    [nestedFolder, nestedFile]
  ] as const) {
    expect(folder.iconX).toBeCloseTo(file.iconX, 1);
    expect(folder.nameX).toBeCloseTo(file.nameX, 1);
    // Use the icon's existing height for descenders without expanding compact rows.
    expect(folder.labelHeightDelta).toBeCloseTo(0, 1);
    expect(file.labelHeightDelta).toBeCloseTo(0, 1);
    expect(folder.arrowGap).toBeGreaterThan(0);
    expect(folder.arrowGap).toBeLessThanOrEqual(4);
  }
  expect(nestedFolder.iconX - rootFolder.iconX).toBeCloseTo(8, 1);
  await expect(dualState.locator('.change-layer-status')).toHaveText('S W');
  await expect(singleState.locator('.change-layer-status')).toHaveText('W');
  const statusLayout = (row: typeof singleState) =>
    row.evaluate((element) => {
      const rect = (selector: string) => element.querySelector(selector)!.getBoundingClientRect();
      const center = (box: DOMRect) => box.top + box.height / 2;
      const kind = rect('.mar-file-change-status');
      const layer = rect('.change-layer-status');
      const icon = rect('.change-restore svg');
      return {
        gap: layer.left - kind.right,
        kindOffset: Math.abs(center(kind) - center(icon)),
        layerOffset: Math.abs(center(layer) - center(icon)),
        iconX: icon.left
      };
    });
  const single = await statusLayout(singleState);
  const dual = await statusLayout(dualState);
  expect(single.gap).toBeLessThan(6);
  expect(single.gap).toBeCloseTo(dual.gap, 1);
  expect(single.iconX).toBeCloseTo(dual.iconX, 1);
  for (const layout of [single, dual]) {
    expect(layout.kindOffset).toBeLessThanOrEqual(1);
    expect(layout.layerOffset).toBeLessThanOrEqual(1);
  }
  await expect(inspector.locator('.change-directory')).toHaveCount(0);
  await directory().click();
  await expect(directory()).toHaveAttribute('aria-expanded', 'false');
  await expect(inspector.getByText('WEB_WORKBENCH.md')).toHaveCount(0);
  await directory().click();
  await page.mouse.move(0, 0);
  await expect(action()).toHaveCSS('opacity', '1');
  await expect(deleteFolder('properties')).toHaveCSS('opacity', '1');
  const screenshot = async (name: string) => {
    const box = (await inspector.boundingBox())!;
    const last = (await inspector.locator('.change-repository-empty').last().boundingBox())!;
    await page.screenshot({
      path: testInfo.outputPath(name),
      animations: 'disabled',
      scale: 'device',
      clip: { x: box.x, y: box.y, width: box.width, height: last.y + last.height - box.y + 12 }
    });
  };
  await screenshot('git-changes-tree.png');
  await view().click();
  await expect(treeOption).toBeChecked();
  await expect(flatOption).not.toBeChecked();
  await screenshot('git-changes-view-menu.png');
  await flatOption.click();
  await expect(view()).toHaveAttribute('aria-expanded', 'false');
  await expect(inspector.locator('.change-directory').first()).toHaveText('docs/design');
  await expect(directory()).toHaveCount(0);
  await page.mouse.move(0, 0);
  await screenshot('git-changes-flat.png');
  inspector = await open();
  await view().press('ArrowDown');
  await expect(flatOption).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(view()).toBeFocused();
  await expect(view()).toHaveAttribute('aria-expanded', 'false');
  await view().press('ArrowDown');
  await expect(treeOption).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(directory()).toBeVisible();
  await action().click();
  const dialog = page.getByRole('dialog');
  const screenshotDialog = (name: string) =>
    dialog.locator('.mar-ui-dialog').screenshot({
      path: testInfo.outputPath(name),
      animations: 'disabled'
    });
  const cancel = dialog.getByRole('button', { name: '取消', exact: true });
  const confirm = dialog.getByRole('button', { name: '还原到 HEAD', exact: true });
  await expect(dialog).toContainText('3 个文件还原到 HEAD');
  await expect(dialog).toContainText('暂存和未暂存的改动都会丢弃，未跟踪文件将保留');
  await expect(dialog).toContainText('移除 1 个不在 HEAD 中的新增文件');
  await expect(cancel).toBeFocused();
  await screenshotDialog('git-confirm-folder.png');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(restoreRequests).toEqual([]);
  const restoreFile = inspector.getByRole('button', {
    name: '将 docs/design/SCHEDULED_SESSIONS.md 还原到 HEAD'
  });
  await restoreFile.click();
  await expect(dialog).toContainText('暂存和未暂存的改动都会丢弃');
  await screenshotDialog('git-confirm-file.png');
  await cancel.click();
  await action().click();
  await confirm.click();
  await expect(inspector.getByText('WEB_WORKBENCH.md')).toHaveCount(0);
  await expect(inspector.getByText('SCHEDULED_SESSIONS.md')).toHaveCount(0);
  await expect(inspector.getByText('new-staged.md')).toHaveCount(0);
  await expect(inspector.getByText('notes.md')).toHaveCount(1);
  await screenshot('git-changes-after.png');
  expect(restoreRequests).toEqual([
    {
      nodeId: 'node',
      restoreToHead: {
        paths: [
          'docs/design/SCHEDULED_SESSIONS.md',
          'docs/design/WEB_WORKBENCH.md',
          'docs/design/new-staged.md'
        ],
        removeAdded: ['docs/design/new-staged.md']
      }
    }
  ]);
  await inspector.getByRole('button', { name: '将 src/workspace/git.ts 还原到 HEAD' }).click();
  await confirm.click();
  await expect(inspector.getByText('git.ts', { exact: true })).toHaveCount(0);
  expect(restoreRequests[1]).toEqual({
    nodeId: 'node',
    restoreToHead: { paths: ['src/workspace/git.ts'], removeAdded: [] }
  });
  await inspector.getByRole('button', { name: '删除未跟踪文件 docs/design/notes.md' }).click();
  await expect(dialog).toContainText('永久删除未跟踪文件「docs/design/notes.md」');
  await screenshotDialog('git-confirm-untracked.png');
  await cancel.click();
  expect(restoreRequests).toHaveLength(2);
  await inspector.getByRole('button', { name: '删除未跟踪文件 docs/design/notes.md' }).click();
  branch = 'review-branch';
  const refresh = inspector.getByRole('button', { name: '刷新 Git 变更', exact: true });
  await refresh.dispatchEvent('click');
  await expect(inspector.getByText('review-branch', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByText('待删除范围已更新，未执行删除。请检查后重新确认。')).toBeVisible();
  await expect(inspector.getByText('notes.md', { exact: true })).toBeVisible();
  expect(restoreRequests).toHaveLength(2);
  branch = 'develop';
  await refresh.click();
  await expect(inspector.getByText('review-branch', { exact: true })).toHaveCount(0);
  await inspector.getByRole('button', { name: '删除未跟踪文件 docs/design/notes.md' }).click();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(inspector.getByText('notes.md', { exact: true })).toHaveCount(0);
  expect(restoreRequests[2]).toEqual({
    nodeId: 'node',
    path: 'docs/design/notes.md',
    state: 'UNTRACKED'
  });
  await inspector.getByRole('button', { name: '将 draft.md 还原到 HEAD' }).click();
  await expect(dialog).toContainText('移除 1 个不在 HEAD 中的新增文件');
  await confirm.click();
  await expect(inspector.getByText('draft.md', { exact: true })).toHaveCount(0);
  expect(restoreRequests[3]).toEqual({
    nodeId: 'node',
    restoreToHead: { paths: ['draft.md'], removeAdded: ['draft.md'] }
  });
  await deleteFolder('properties').click();
  await expect(dialog).toContainText('2 个未跟踪文件');
  await expect(dialog.getByRole('listitem')).toHaveText(['local.md', 'other.md']);
  await expect(cancel).toBeFocused();
  await screenshotDialog('git-confirm-folder-delete.png');
  await cancel.click();
  expect(restoreRequests).toHaveLength(4);
  await deleteFolder('properties').click();
  const previous = remaining;
  remaining = [
    ...previous,
    { path: 'properties/late.md', state: 'UNTRACKED', change: 'ADDED', diffAvailable: true }
  ];
  // Refresh the underlying snapshot while the modal is open, as a Watch update would.
  await refresh.dispatchEvent('click');
  await expect(inspector.getByText('late.md', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('listitem')).toHaveText(['local.md', 'other.md']);
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByText('待删除范围已更新，未执行删除。请检查后重新确认。')).toBeVisible();
  expect(restoreRequests).toHaveLength(4);
  remaining = previous;
  await refresh.click();
  await expect(inspector.getByText('late.md', { exact: true })).toHaveCount(0);
  await deleteFolder('properties').click();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(deleteFolder('properties')).toHaveCount(0);
  expect(restoreRequests[4]).toEqual({
    nodeId: 'node',
    deleteUntracked: { paths: ['properties/local.md', 'properties/other.md'] }
  });
  remaining = [
    ...changes,
    {
      path: 'properties/link.md',
      state: 'UNTRACKED',
      change: 'ADDED',
      diffAvailable: true,
      deleteUntrackedUnavailable: true
    }
  ];
  await refresh.click();
  await expect(inspector.getByText('link.md', { exact: true })).toBeVisible();
  const deleteLink = inspector.getByRole('button', { name: '删除未跟踪文件 properties/link.md' });
  await expect(deleteLink).toHaveCount(0);
  await deleteFolder('properties').click();
  await expect(dialog.getByRole('listitem')).toHaveText(['local.md', 'other.md']);
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(deleteFolder('properties')).toHaveCount(0);
  await expect(inspector.getByText('link.md', { exact: true })).toBeVisible();
  expect(restoreRequests[5]).toEqual(restoreRequests[4]);
  remaining = changes;
  truncated = true;
  inspector = await open();
  await expect(directory()).toBeVisible();
  await expect(action()).toHaveCount(0);
  await expect(deleteFolder('docs/design')).toHaveCount(0);
  await expect(inspector.getByText('部分变更未显示，暂不能还原或批量删除。')).toHaveCount(1);
  await expect(inspector.locator('.change-restore-blocked')).toHaveCount(0);
  truncated = false;
  restoreToHead = false;
  inspector = await open();
  await expect(directory()).toBeVisible();
  await expect(action()).toHaveCount(0);
  await expect(directory()).toHaveAccessibleDescription('当前 Node 不支持还原到 HEAD。');
  deleteUntrackedBatch = false;
  inspector = await open();
  await expect(deleteFolder('properties')).toHaveCount(0);
  await expect(
    inspector.getByRole('button', { name: '删除未跟踪文件 properties/local.md' })
  ).toBeVisible();

  // A file at each ancestor prevents the fixture from collapsing into one compact directory.
  const segments = Array.from({ length: 12 }, (_, index) => `level-${index + 1}`);
  const deepPath = segments.join('/');
  remaining = [
    ...segments.slice(1).map((_, index) => `${segments.slice(0, index + 1).join('/')}/change.md`),
    `${deepPath}/peer.md`,
    `${deepPath}/examples/sample.ts`
  ].map((path) => ({ path, state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true }));
  restoreToHead = true;
  inspector = await open();
  const deepFolderPath = inspector.getByRole('button', { name: 'examples', exact: true });
  const peerFilePath = inspector
    .locator('.change-path')
    .filter({ has: page.getByText('peer.md', { exact: true }) });
  const deepFilePath = inspector
    .locator('.change-path')
    .filter({ has: page.getByText('sample.ts', { exact: true }) });
  for (const width of [280, 340]) {
    await inspector.evaluate((element, size) => {
      (element as HTMLElement).style.width = `${size}px`;
    }, width);
    const folder = await treeLayout(deepFolderPath);
    // At the cap, both a sibling file and a deeper file use the same indentation.
    for (const path of [peerFilePath, deepFilePath]) {
      const file = await treeLayout(path);
      expect(file.iconX).toBeCloseTo(folder.iconX, 1);
      expect(file.nameX).toBeCloseTo(folder.nameX, 1);
    }
  }
});

test('Moving through session rows leaves unrelated activity labels untouched', async ({ page }) => {
  await page.goto(`${fixture.url}workbench-style.html?session-hover`);
  const list = page.getByRole('region', { name: 'Session fixture' });
  const rows = list.locator('.session-row');
  await expect(rows).toHaveCount(100);
  const first = rows.nth(0);
  const second = rows.nth(1);
  const more = list.locator('.session-more-button');
  await first.hover();
  await expect(first.locator('.session-more-button')).toBeVisible();
  await page.evaluate(() => performance.clearMarks());
  await second.hover();
  await expect(second.locator('.session-more-button')).toBeVisible();
  await expect(more).toHaveCount(1);
  await first.locator('.session-link').focus();
  await page.keyboard.press('Tab');
  await expect(first.locator('.session-more-button')).toBeFocused();
  await expect(more).toHaveCount(2);
  const unrelated = await page.evaluate(
    () =>
      performance
        .getEntriesByType('mark')
        .filter(
          ({ name }) =>
            name.startsWith('activity:') &&
            name !== 'activity:session-0' &&
            name !== 'activity:session-1'
        ).length
  );
  expect(unrelated).toBe(0);
});

test('Busy session list blocks its context menu through every trigger', async ({ page }) => {
  await page.goto(
    `${fixture.url}workbench-style.html?session-markers&list-state=busy&locale=en-US`
  );
  const sidebar = page.getByRole('region', { name: 'Session fixture' });
  const row = sidebar.getByRole('button', { name: /^Normal\b/ });
  const menu = sidebar.getByRole('menu');
  await row.hover();
  const more = sidebar.getByRole('button', { name: /more.*Normal/i });
  await expect(more).toBeDisabled();
  expect(
    await row.evaluate((element) => {
      const event = new PointerEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        pointerType: 'mouse'
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    })
  ).toBe(false);
  await row.click({ button: 'right' });
  await expect(menu).toBeHidden();
  await row.press('Shift+F10');
  await expect(menu).toBeHidden();

  const listState = sidebar.getByRole('combobox', { name: 'Set fixture list state' });
  await listState.selectOption('ready');
  await row.press('Shift+F10');
  await expect(menu).toBeVisible();
  await listState.evaluate((select: HTMLSelectElement) => {
    select.value = 'busy';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect(menu).toBeHidden();
});

for (const supported of [true, false]) {
  test(`Session row ${supported ? 'opens its menu' : 'only cancels'} while preserving the active session`, async ({
    page
  }, info) => {
    if (!supported) {
      await page.addInitScript(() =>
        Object.defineProperty(navigator, 'userAgent', { value: 'Unknown/1.0' })
      );
    }
    // The fixture stacks several independent regions above the target list.
    await page.setViewportSize({ width: 1280, height: 1050 });
    await page.goto(`${fixture.url}workbench-style.html?session-markers&locale=en-US`);
    const sidebar = page.getByRole('region', { name: 'Session fixture' });
    const row = sidebar.getByRole('button', { name: /^Normal\b/ });
    const search = sidebar.locator('.session-search input');
    const menu = sidebar.getByRole('menu');
    const contextMenu = (target: Locator) =>
      target.evaluate((element) => {
        const { left, top } = element.getBoundingClientRect();
        const event = new PointerEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse',
          clientX: left + 8,
          clientY: top + 8
        });
        element.dispatchEvent(event);
        return event.defaultPrevented;
      });
    const active = await sidebar.locator('[aria-current="page"]').allTextContents();
    await search.evaluate((input) => (input as HTMLInputElement).focus({ preventScroll: true }));
    expect(await contextMenu(search)).toBe(false);
    if (supported) {
      // A point-anchored menu dismisses on scroll. Use a real click so Playwright settles the
      // scroll position and hit-tests the row before sending the mouse event.
      await page.evaluate(() => {
        document.addEventListener(
          'contextmenu',
          (event) =>
            (document.documentElement.dataset.rowMenuPrevented = `${event.defaultPrevented}`),
          { once: true }
        );
      });
      await row.click({ button: 'right', position: { x: 39, y: 12 } });
      await expect(page.locator('html')).toHaveAttribute('data-row-menu-prevented', 'true');
      await expect(menu).toBeVisible();
      await sidebar.screenshot({
        path: info.outputPath('session-row-context-menu.png'),
        animations: 'disabled'
      });
    } else {
      expect(await contextMenu(row)).toBe(true);
      await expect(menu).toHaveCount(0);
      await expect(search).toBeFocused();
      await row.hover();
      await sidebar.getByRole('button', { name: /more.*Normal/i }).click();
      await expect(menu).toBeVisible();
    }
    expect(await sidebar.locator('[aria-current="page"]').allTextContents()).toEqual(active);
  });
}

test('Plain clipboard text uses native paste in workspace and hosted Composer', async ({
  page,
  context
}) => {
  await grantClipboardPermissions(context, { origin: new URL(fixture.url).origin });
  for (const query of ['send-gesture=1', 'hosted-gesture=1']) {
    const text = `${query.split('-')[0]} clipboard text`;
    await page.goto(`${fixture.url}workbench-style.html?${query}`);
    const draft = page.locator('textarea.composer-input');
    await draft.fill('Draft: ');
    await draft.press('End');
    await page.evaluate(async (value) => {
      await navigator.clipboard.writeText(value);
      document.addEventListener(
        'paste',
        (event) => {
          document.documentElement.dataset.nativePaste = `${event.isTrusted && !event.defaultPrevented}`;
        },
        { once: true }
      );
    }, text);
    await draft.press('ControlOrMeta+V');
    await expect(draft).toHaveValue(`Draft: ${text}`);
    await expect(page.locator('html')).toHaveAttribute('data-native-paste', 'true');
  }
});

for (const [theme, locale, width, titles] of [
  ['dark', 'zh-CN', 1280, { history: '执行记录', mine: '我的自动化', all: '我的自动化' }],
  [
    'daylight',
    'en-US',
    390,
    { history: 'Execution records', mine: 'My automations', all: 'My automations' }
  ]
] as const) {
  test(`Schedule sections use the same title and summary layout at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    let summarySpacing: number | undefined;
    for (const scope of ['history', 'mine', 'all'] as const) {
      const name = titles[scope];
      await page.goto(
        `${fixture.url}workbench-style.html?schedule=${scope}&theme=${theme}&locale=${locale}`
      );
      const section = page.getByRole('region', { name, exact: true });
      const title = section.getByRole('heading', { level: 2, name, exact: true });
      await expect(title).toBeVisible();
      const size = await title.evaluate((element) =>
        getComputedStyle(element).getPropertyValue('--mar-font-size-title').trim()
      );
      await expect(title).toHaveCSS('font-size', width < 768 ? '14px' : size);
      await expect(title).toHaveCSS('font-weight', '600');
      const header = title.locator('..');
      const summary = header.locator('p');
      await expect(summary).toBeVisible();
      const titleBox = (await title.boundingBox())!;
      const summaryBox = (await summary.boundingBox())!;
      const gap = summaryBox.y - (titleBox.y + titleBox.height);
      expect(gap).toBeGreaterThan(0);
      expect(summaryBox.x).toBeCloseTo(titleBox.x, 1);
      summarySpacing ??= gap;
      expect(gap).toBeCloseTo(summarySpacing, 1);
      if (scope !== 'history') {
        const ownership = section.getByRole('radiogroup', {
          name: locale === 'zh-CN' ? '任务范围' : 'Task scope'
        });
        await expect(ownership).toBeInViewport();
        const options = ownership.getByRole('radio');
        await expect(options).toHaveCount(2);
        await expect(options.nth(scope === 'mine' ? 0 : 1)).toBeChecked();
      }
      await header.screenshot({ path: testInfo.outputPath(`schedule-header-${scope}.png`) });
    }
  });
}

async function expectCompactRowAction(link: Locator, more: Locator) {
  await expect(more).toBeVisible();
  const time = (await link.locator('time').boundingBox())!;
  const button = (await more.boundingBox())!;
  expect(button.width).toBeGreaterThanOrEqual(24);
  expect(button.height).toBeGreaterThanOrEqual(24);
  const gap = button.x - time.x - time.width;
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(3);
}

function sessionListColors(list: Locator) {
  return list.evaluate((element) => {
    const probe = document.createElement('span');
    element.append(probe);
    probe.style.fontSize = 'var(--mar-font-size-body)';
    probe.style.color = 'var(--mar-text-secondary)';
    const secondary = getComputedStyle(probe).color;
    probe.style.color = 'var(--mar-text-muted)';
    const meta = getComputedStyle(probe).color;
    probe.style.color = 'var(--mar-text-primary)';
    const { color: primary, fontSize } = getComputedStyle(probe);
    probe.remove();
    return { primary, secondary, meta, fontSize };
  });
}

for (const theme of ['daylight', 'dark']) {
  test(`Content search checkbox uses the shared control appearance in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&content-search=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector
      .locator('.workbench-aside-tabs button')
      .filter({ hasText: /^Search$/ })
      .click();
    const checkbox = inspector.getByRole('checkbox', { name: 'Use regular expression' });
    const option = inspector.locator('.content-search-options');
    const label = option.getByText('Use regular expression', { exact: true });
    const input = inspector.locator('.content-search-toolbar .mar-ui-input');
    const search = inspector.getByRole('button', { name: 'Run content search', exact: true });
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toHaveCSS('appearance', 'none');
    await expect(checkbox).toHaveCSS(
      'background-color',
      await input.evaluate((el) => {
        const panel = document.createElement('span');
        panel.style.backgroundColor = 'var(--mar-bg-panel)';
        el.append(panel);
        const color = getComputedStyle(panel).backgroundColor;
        panel.remove();
        return color;
      })
    );
    await expect(label).toHaveCSS('font-weight', '400');
    await expect(label).toHaveCSS(
      'font-size',
      await option.locator('.mar-ui-checkbox').evaluate((el) => getComputedStyle(el).fontSize)
    );
    await option.screenshot({ path: testInfo.outputPath('regex-unchecked.png') });
    await label.click();
    await expect(checkbox).toBeChecked();
    await expect(checkbox).toHaveCSS(
      'background-color',
      theme === 'daylight' ? 'rgb(0, 87, 219)' : 'rgb(23, 137, 252)'
    );
    const check = option.locator('.mar-ui-checkbox__check');
    await expect(check).toBeVisible();
    await expect(check).toHaveCSS('color', 'rgb(255, 255, 255)');
    await option.screenshot({ path: testInfo.outputPath('regex-checked.png') });
    await input.getByRole('textbox').press('Tab');
    await expect(search).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(checkbox).toBeFocused();
    await expect(checkbox).toHaveCSS('outline-style', 'solid');
    const form = inspector.locator('.content-search form');
    await form.evaluate((element) => {
      element.addEventListener('submit', () => element.setAttribute('data-submitted', 'true'), {
        once: true
      });
    });
    await page.keyboard.press('Enter');
    expect(await form.getAttribute('data-submitted')).toBeNull();
    await expect(checkbox).toBeChecked();
    await page.keyboard.press('Space');
    await expect(checkbox).not.toBeChecked();
  });
}

for (const width of [390, 1024]) {
  test.describe(`Touch row actions at ${width}px`, () => {
    test.use({ hasTouch: true, viewport: { width, height: 768 } });

    test('Work exposes node, workspace and session menus before any row is opened', async ({
      page
    }) => {
      await page.goto(`${fixture.url}workbench-style.html?locale=en-US`);
      const node = page.locator('.tree-node-row .tree-more-button').first();
      const workspace = page.getByRole('button', { name: 'plain', exact: true }).locator('..');
      const session = page.locator('.session-row:not(.selected)').first();
      await expect(node).toBeVisible();
      await expect(workspace.locator('.tree-more-button')).toBeVisible();
      const more = session.locator('.session-more-button');
      await expect(more).toBeVisible();
      await more.tap();
      await expect(page.locator('.session-action-menu:visible')).toBeVisible();
      await expect(page.locator('.session-row.selected')).toContainText('active');
      await page.keyboard.press('Escape');
      await page.locator('.workspace-group-toggle').click();
      const grouped = page.getByRole('button', { name: 'grouped', exact: true }).locator('..');
      await grouped.locator('.tree-more-button').tap();
      await expect(page.getByRole('menu')).toBeVisible();
      await expect(workspace).toHaveClass(/selected/);
    });

    test('Chat opens the history menu on the first tap without selecting the chat', async ({
      page
    }) => {
      const current = makeConversation({
        id: 'current',
        nodeId: 'node',
        templateId: 'template',
        templateName: 'General',
        title: 'Current',
        titleSource: 'CUSTOM',
        pinnedAt: null,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2
      });
      const other = makeConversation(current, {
        id: 'other',
        title: 'Research',
        lastActivityAt: 1
      });
      await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
        json(
          route,
          makeConversationDirectoryPage(
            new URL(route.request().url()).searchParams.get('scope') === 'latest'
              ? [current]
              : [current, other]
          )
        )
      );
      await page.route('**/api/conversation-templates', (route) => json(route, { templates: [] }));
      await page.goto(`${fixture.url}conversation-entry.html?workspace-page=1&history-open=1`);
      const row = page.locator('.conversation-history-row').filter({ hasText: 'Research' });
      const active = page.locator('.history-open[aria-current="page"]');
      await expect(active).toHaveText(/Current/);
      await expect(row).toBeVisible();
      const more = row.locator('.history-more-button');
      await expect(more).toBeVisible();
      await more.tap();
      await expect(page.locator('.session-action-menu:visible')).toBeVisible();
      await expect(active).toHaveText(/Current/);
    });
  });
}

test('Row menus follow changes in touch capability without changing the desktop layout', async ({
  page
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.addInitScript(() => {
    const match = window.matchMedia.bind(window);
    // Keep the primary mouse and expose a secondary touch pointer on demand.
    window.matchMedia = (query) =>
      match(query.replace('(any-pointer: coarse)', '(max-width: 1023px)'));
  });
  await page.goto(`${fixture.url}workbench-style.html?locale=en-US`);
  const session = page.locator('.session-row').first();
  const more = session.locator('.session-more-button');
  await expect(session).toBeVisible();
  await expect(more).toHaveCount(0);
  await page.setViewportSize({ width: 1023, height: 768 });
  await expect(more).toBeVisible();
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(more).toHaveCount(0);
  await session.locator('.session-link').focus();
  await expect(more).toBeVisible();
});

test('Workspace tree rows reserve their background for hover and selection', async ({ page }) => {
  await page.goto(`${fixture.url}workbench-style.html?list-state=unselected&locale=en-US`);
  const tree = page.getByRole('region', { name: 'Workspace tree fixture' });
  const { meta, secondary } = await sessionListColors(tree);
  await expect(tree.locator('.tree-foot')).toHaveCSS('color', meta);
  const node = tree.getByRole('button', { name: 'Node', exact: true });
  await expect(node.locator('.tree-type-icon')).toHaveCSS('color', secondary);
  const row = tree.locator('.tree-node-row');
  const idleColor = await row.evaluate((element) => getComputedStyle(element).backgroundColor);
  await node.hover();
  const hoverColor = await row.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(hoverColor).not.toBe(idleColor);

  await node.click();
  await page.mouse.move(0, 0);
  await expect(node).toBeFocused();
  await expect(row).toHaveCSS('background-color', idleColor);

  await page.keyboard.press('Shift');
  await expect(node).toBeFocused();
  await expect(row).toHaveCSS('background-color', idleColor);

  // Traverse the whole row by keyboard, including its trailing action.
  await page.keyboard.press('Tab');
  await expect(row.locator('.tree-more-button')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(node).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  const expand = row.locator('.node-expand-button');
  await expect(expand).toBeFocused();
  await expect(expand).toHaveCSS('outline-style', 'solid');
  await expect(row).toHaveCSS('background-color', idleColor);
});

for (const { theme, width } of [
  { theme: 'daylight', width: 1280 },
  { theme: 'dark', width: 1280 },
  { theme: 'daylight', width: 390 },
  { theme: 'dark', width: 390 }
]) {
  test(`Session list shows any bound automation before pin in ${theme} at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}workbench-style.html?session-markers&unread=1&theme=${theme}&locale=en-US`
    );
    const sidebar = page
      .getByRole('region', { name: 'Session fixture' })
      .locator('.conversation-sidebar');
    const search = sidebar.locator('.session-search .mar-ui-input');
    const create = sidebar.locator('.new-session-button');
    const groups = sidebar.getByRole('radiogroup');
    for (const control of [
      search,
      create,
      groups,
      sidebar.locator('.session-search-button'),
      sidebar.locator('.workspace-more-button')
    ]) {
      await expect(control).toHaveCSS('height', width < 768 ? '32px' : '30px');
      await expect(control).toHaveCSS('border-radius', '8px');
    }
    await expect(search.getByRole('textbox')).toHaveCSS('font-size', '13px');
    await expect(create).toHaveCSS('font-size', '13px');
    await expect(groups).toHaveCSS('font-size', '13px');
    const field = (await search.boundingBox())!;
    const action = (await create.boundingBox())!;
    expect(action.x).toBeCloseTo(field.x, 1);
    expect(action.width).toBeCloseTo(field.width, 1);
    expect(action.y - field.y - field.height).toBeCloseTo(8, 1);
    const options = groups.getByRole('radio');
    await expect(options).toHaveCount(2);
    for (const option of await options.all()) {
      await expect(option).toHaveCSS('height', width < 768 ? '28px' : '26px');
    }
    const list = sidebar.locator('.session-list');
    await expect(list.locator('strong')).toHaveText([
      'Scheduled',
      'Pinned',
      'Paused, still pinned',
      'Paused, not pinned',
      'Normal'
    ]);
    const { primary, secondary, meta, fontSize } = await sessionListColors(list);
    expect(meta).toBe(theme === 'daylight' ? 'rgb(82, 100, 124)' : 'rgb(160, 160, 160)');
    expect(primary).not.toBe(secondary);
    expect(secondary).not.toBe(meta);
    const tree = page.getByRole('region', { name: 'Workspace tree fixture' });
    const plain = tree.getByRole('button', { name: 'plain', exact: true });
    const group = tree.locator('.workspace-group-toggle').filter({ hasText: 'Team' });
    await expect(tree.getByRole('button', { name: 'Node', exact: true })).toHaveCSS(
      'color',
      secondary
    );
    await expect(group).toHaveCSS('color', secondary);
    await expect(group.locator('.tree-type-icon')).toHaveCSS('color', secondary);
    await expect(plain).toHaveCSS('color', primary);
    if ((await group.getAttribute('aria-expanded')) === 'false') await group.click();
    const grouped = tree.getByRole('button', { name: 'grouped', exact: true });
    await expect(grouped).toHaveCSS('color', secondary);
    if (width >= 768) {
      // Opening the branch can still scroll its contents during the enter transition.
      await expect(tree.locator('.workspace-branch-enter-active')).toHaveCount(0);
      for (const workspace of [plain, grouped]) {
        await workspace.click({ button: 'right', position: { x: 26, y: 10 } });
        const menu = page.getByRole('menu', { name: 'Workspace actions' });
        await expect(menu.getByRole('menuitem', { name: 'Rename', exact: true })).toBeEnabled();
        const remove = menu.getByRole('menuitem', { name: 'Remove workspace' });
        await expect(remove).toHaveClass(/mar-ui-dropdown-item--danger/);
        await expect(remove).toBeDisabled();
        const disabledColor = await remove.evaluate((element) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--mar-ui-text-disabled)';
          element.append(probe);
          const color = getComputedStyle(probe).color;
          probe.remove();
          return color;
        });
        await expect(remove).toHaveCSS('color', disabledColor);
        await expect(menu).not.toHaveAttribute('data-arrow');
        expect(
          Math.abs((await menu.boundingBox())!.x - (await workspace.boundingBox())!.x - 26)
        ).toBeLessThan(2);
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
      }
      await grouped.hover();
      await expect(grouped).toHaveCSS('color', secondary);
    }
    await grouped.click();
    await expect(grouped).toHaveCSS('color', primary);
    await expect(plain).toHaveCSS('color', secondary);
    const row = (title: string) =>
      list.locator('.session-link').filter({ has: page.getByText(title, { exact: true }) });
    for (const [title, icon, name] of [
      ['Scheduled', 'automation', 'Has automation'],
      ['Pinned', 'pin', 'Pinned'],
      ['Paused, still pinned', 'automation', 'Has automation'],
      ['Paused, not pinned', 'automation', 'Has automation']
    ] as const) {
      await expect(row(title).locator('svg[data-mar-icon]')).toHaveCount(1);
      const marker = row(title).getByRole('img', { name, exact: true });
      await expect(marker).toHaveAttribute('data-mar-icon', icon);
      await expect(marker).toHaveCSS('color', secondary);
    }
    for (const entry of await list.locator('.session-link').all()) {
      const title = entry.locator('strong');
      await expect(title).toHaveCSS(
        'color',
        (await entry.getAttribute('aria-current')) === 'page' ? primary : secondary
      );
      await expect(entry.locator('time')).toHaveCSS('color', meta);
      await expect(entry.locator('time')).toHaveText('>1m');
      await expect(title).toHaveCSS('font-size', fontSize);
      await expect(title).toHaveCSS('font-weight', '400');
    }
    await expect(row('Normal').locator('svg[data-mar-icon]')).toHaveCount(0);
    const scheduled = row('Scheduled');
    const pinned = row('Paused, still pinned');
    for (const [session, canUnpin] of [
      [scheduled, false],
      [pinned, true]
    ] as const) {
      // This fixture uses a mouse even at narrow viewport widths.
      await session.hover();
      const more = session.locator('..').locator('.session-more-button');
      await expectCompactRowAction(session, more);
      await more.click();
      const unpin = page.locator('.session-action-menu:visible').getByRole('menuitem', {
        name: 'Unpin',
        exact: true
      });
      await expect(unpin.locator('[data-mar-icon="pin-off"]')).toBeVisible();
      if (canUnpin) await expect(unpin).toBeEnabled();
      else await expect(unpin).toBeDisabled();
      await page.keyboard.press('Escape');
      await expect(unpin).toBeHidden();
    }
    if (width >= 768) {
      await scheduled.hover();
      await expect(scheduled.locator('strong')).toHaveCSS('color', secondary);
      await expect(scheduled.locator('..')).toHaveCSS(
        'background-color',
        theme === 'daylight' ? 'rgb(232, 241, 255)' : 'rgb(46, 46, 46)'
      );
    }
    for (const active of [scheduled, pinned]) {
      await active.click();
      await page.mouse.move(0, 0);
      await expect(active).toHaveAttribute('aria-current', 'page');
      await expect(active.locator('..')).toHaveCSS(
        'background-color',
        theme === 'daylight' ? 'rgb(220, 233, 255)' : 'rgb(55, 55, 55)'
      );
      await expect(active.locator('strong')).toHaveCSS('color', primary);
      await expect(active.locator('.session-relative-time')).toHaveCSS('color', meta);
      await expect(active.locator('strong')).toHaveCSS('font-weight', '400');
      await expect(active.getByRole('img', { name: /Pinned|Has automation/ })).toHaveCSS(
        'color',
        primary
      );
    }
    await expect(scheduled).not.toHaveAttribute('aria-current', 'page');
    await expect(scheduled.locator('strong')).toHaveCSS('color', secondary);
    await expect(scheduled.getByRole('img', { name: 'Has automation' })).toHaveCSS(
      'color',
      secondary
    );
    if (width >= 768)
      await tree.screenshot({ path: testInfo.outputPath('resource-tree-colors.png') });
    await list.screenshot({ path: testInfo.outputPath('session-list-markers.png') });
    await sidebar.screenshot({ path: testInfo.outputPath('workspace-sessions-compact.png') });
  });
}

for (const theme of ['daylight', 'dark']) {
  // @test-covers packages/web-core/src/view/workspace/WorkspaceSessionList.vue
  test(`Workspace session rows use Console keyboard focus in ${theme}`, async ({ page }) => {
    await page.goto(
      `${fixture.url}workbench-style.html?session-markers&theme=${theme}&locale=en-US`
    );
    const row = page
      .locator('.session-link')
      .filter({ has: page.getByText('Scheduled', { exact: true }) });
    await row.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(row).toBeFocused();
    await expect(row).toHaveCSS('outline-style', 'solid');
    await expect(row).toHaveCSS(
      'outline-color',
      theme === 'daylight' ? 'rgb(23, 78, 158)' : 'rgb(117, 183, 255)'
    );
    await expect(row).toHaveCSS('outline-offset', '-2px');
  });
}

for (const [theme, width] of [
  ['daylight', 1280],
  ['dark', 1280],
  ['daylight', 390],
  ['dark', 390]
] as const) {
  test(`Hosted history follows session title, pin and time colors in ${theme} at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const at = Date.now();
    const conversation = {
      id: 'current',
      nodeId: 'node',
      sessionId: 'session',
      templateId: 'template',
      templateName: 'General',
      activeVersionId: 'version',
      title: 'Current conversation',
      titleSource: 'CUSTOM',
      pinnedAt: at,
      status: 'ACTIVE',
      modelId: 'model',
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
      projectId: null,
      directoryVersion: 1
    };
    const snapshot = conversationSnapshotSchema.parse({
      conversation,
      template: {
        id: 'template',
        nodeId: 'node',
        name: 'General',
        description: '',
        status: 'ACTIVE',
        currentVersionId: 'version',
        available: true,
        createdAt: at,
        updatedAt: at
      },
      run: null,
      turns: [],
      historyNextCursor: null,
      files: [],
      models: [],
      error: null,
      snapshotSequence: 1
    });
    await page.route('**/api/hosted-template-fixture/current', (route) =>
      route.fulfill({ json: snapshot })
    );
    let other = makeConversation(snapshot.conversation, {
      id: 'other',
      title: 'Other conversation'
    });
    await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
      route.fulfill({ json: makeConversationDirectoryPage([snapshot.conversation, other]) })
    );
    await page.route('**/conversations/current/watch', (route) => {
      if (route.request().method() === 'DELETE') return route.fulfill({ json: {} });
      return route.fulfill({
        json: {
          accepted: true,
          watchId: route.request().postDataJSON().watchId,
          nodeGeneration: 'fixture-generation',
          expiresAt: Date.now() + 30_000
        }
      });
    });
    await page.goto(
      `${fixture.url}conversation-entry.html?existing=1&workspace-page=1&history-open=1&theme=${theme}`
    );
    const historyFilter = page.locator('.history-search-row .mar-ui-input');
    await historyFilter.screenshot({ path: testInfo.outputPath('hosted-history-filter.png') });
    const textbox = historyFilter.getByRole('textbox');
    const font = '13px';
    await expect(historyFilter).toHaveCSS('height', width < 768 ? '32px' : '30px');
    await expect(page.locator('.history-search-row .directory-refresh-button')).toHaveCSS(
      'height',
      width < 768 ? '32px' : '30px'
    );
    await expect(page.locator('.conversation-ungrouped-group .conversation-section-add')).toHaveCSS(
      'height',
      (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) ? '40px' : '32px'
    );
    await expect(textbox).toHaveCSS('font-size', font);
    expect(await textbox.evaluate((el) => getComputedStyle(el, '::placeholder').fontSize)).toBe(
      font
    );
    const list = page.getByRole('region', { name: 'Chat history list', exact: true });
    const selected = list.getByRole('button', { name: 'Current conversation', exact: true });
    const idle = list.getByRole('button', { name: 'Other conversation', exact: true });
    await expect(selected).toHaveAttribute('aria-current', 'page');
    await expect(selected.getByText('Current conversation', { exact: true })).toBeVisible();
    await expect(idle.getByText('Other conversation', { exact: true })).toBeVisible();
    await selected.focus();
    await expectCompactRowAction(selected, selected.locator('..').locator('.history-more-button'));
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(selected).toBeFocused();
    await expect(selected).toHaveAttribute('aria-current', 'page');
    await expect(selected).toHaveCSS('outline-style', 'solid');
    await expect(selected).toHaveCSS(
      'outline-color',
      theme === 'daylight' ? 'rgb(23, 78, 158)' : 'rgb(117, 183, 255)'
    );
    await expect(selected).toHaveCSS('outline-offset', '-2px');
    await selected.blur();
    const { primary, secondary, meta, fontSize } = await sessionListColors(list);
    for (const [row, title, color] of [
      [selected, 'Current conversation', primary],
      [idle, 'Other conversation', secondary]
    ] as const) {
      const rowTitle = row.getByText(title, { exact: true });
      await expect(rowTitle).toHaveCSS('color', color);
      await expect(rowTitle).toHaveCSS('font-size', fontSize);
      await expect(rowTitle).toHaveCSS('font-weight', '400');
      await expect(row.getByRole('img', { name: 'Pinned', exact: true })).toHaveCSS('color', color);
      await expect(row.locator('time')).toHaveCSS('color', meta);
    }
    if (width >= 768) {
      await idle.click({ button: 'right', position: { x: 32, y: 10 } });
      const menu = page.getByRole('menu');
      await expect(menu).toBeVisible();
      await expect(menu).not.toHaveAttribute('data-arrow');
      expect(
        Math.abs((await menu.boundingBox())!.x - (await idle.boundingBox())!.x - 32)
      ).toBeLessThan(2);
      await expect(selected.getByText('Current conversation', { exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(idle).toBeFocused();
      await idle.hover();
      await expect(idle.getByRole('img', { name: 'Pinned', exact: true })).toHaveCSS(
        'color',
        secondary
      );
      await page.mouse.move(0, 0);
    }
    await list.screenshot({ path: testInfo.outputPath('hosted-history-colors.png') });
    await page.locator('.conversation-history').screenshot({
      path: testInfo.outputPath('hosted-history-compact.png')
    });
    if (theme === 'daylight' && width === 1280) {
      const mutation = Promise.withResolvers<void>();
      await page.route('**/api/nodes/node/conversations/other', async (route) => {
        await mutation.promise;
        other = { ...other, pinnedAt: null, directoryVersion: 2 };
        await route.fulfill({ json: other });
      });
      const menu = page.getByRole('menu');
      try {
        await idle.click({ button: 'right' });
        const unpin = menu.getByRole('menuitem', { name: 'Unpin', exact: true });
        await expect(unpin.locator('[data-mar-icon="pin-off"]')).toBeVisible();
        await unpin.click();
        await selected.hover();
        const more = list.getByRole('button', { name: /more.*Current conversation/i });
        await expect(more).toBeDisabled();
        await selected.click({ button: 'right' });
        await expect(menu).toBeHidden();
        await selected.press('Shift+F10');
        await expect(menu).toBeHidden();
        mutation.resolve();
        await expect(more).toBeEnabled();
        await expect(idle).toBeVisible();
        await expect(idle.getByRole('img', { name: 'Pinned' })).toHaveCount(0);
      } finally {
        mutation.resolve();
      }
    }
  });
}

for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`Workbench filters use standard controls in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/workspaces/workspace/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/git/refs')) await route.fulfill({ json: { refs: [] } });
        else if (path.endsWith('/git/fetch'))
          await route.fulfill({ json: { fetchFailed: false, updated: false } });
        else if (path.endsWith('/git/history'))
          await route.fulfill({ json: { commits: [], nextCursor: null } });
        else if (path.endsWith('/changes'))
          await route.fulfill({
            json: {
              changes: [],
              repositories: [
                {
                  repositoryPath: '',
                  repositoryName: 'my-agent-roam',
                  source: 'ROOT',
                  current: true,
                  branch: 'main',
                  status: 'CLEAN',
                  locked: false,
                  prunable: false,
                  changes: []
                }
              ]
            }
          });
        else await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
      });
      const inspector = page.getByRole('region', { name: 'Inspector fixture' });
      const files = inspector.locator('.file-display-filter');
      if (theme === 'dark' && width === 1280) {
        await page.goto(
          `${fixture.url}workbench-style.html?theme=${theme}&content-search=1&locale=zh-CN`
        );
        await files.screenshot({ path: testInfo.outputPath('files-filter.png') });
        await page.locator('.workspace-tree-filter .mar-ui-input').screenshot({
          path: testInfo.outputPath('resources-filter.png')
        });
        await page.locator('.session-search .mar-ui-input').screenshot({
          path: testInfo.outputPath('sessions-filter.png')
        });
      }
      await page.goto(
        `${fixture.url}workbench-style.html?theme=${theme}&content-search=1&locale=en-US`
      );
      await page.getByRole('button', { name: 'Open directory picker' }).click();
      const picker = page.getByRole('dialog', { name: 'Register Workspace' });
      const standard = picker.locator('.workspace-picker-filter');
      const appearance = (input: Locator) =>
        input.evaluate(async (wrapper) => {
          await Promise.all(wrapper.getAnimations().map((animation) => animation.finished));
          const style = getComputedStyle(wrapper);
          return {
            // A borderless input inherits the text color, which differs on dialog surfaces.
            border: style.borderTopWidth === '0px' ? 'none' : style.border,
            radius: style.borderRadius,
            background: style.backgroundColor,
            shadow: style.boxShadow,
            height: style.height,
            padding: getComputedStyle(wrapper.querySelector('.mar-ui-input__body')!).padding,
            font: getComputedStyle(wrapper.querySelector('input')!).fontSize,
            placeholderFont: getComputedStyle(wrapper.querySelector('input')!, '::placeholder')
              .fontSize
          };
        });
      await page.mouse.move(0, 0);
      const normal = await appearance(standard);
      expect(normal.font).toBe('13px');
      expect(normal.height).toBe(width < 768 ? '32px' : '30px');
      expect(normal.radius).toBe('8px');
      expect(normal.shadow).toBe('rgba(0, 0, 0, 0) 0px 0px 0px 1px inset');
      expect(normal.placeholderFont).toBe(normal.font);
      expect(normal.background).not.toBe('rgba(0, 0, 0, 0)');
      await standard.hover();
      const hover = await appearance(standard);
      expect(hover.shadow).not.toBe(normal.shadow);
      await standard.locator('input').focus();
      const focused = await appearance(standard);
      expect(focused.border).toBe(normal.border);
      const focusColor = theme === 'dark' ? 'rgb(117, 183, 255)' : 'rgb(23, 78, 158)';
      expect(focused.shadow).toBe(focusColor + ' 0px 0px 0px 1px inset');
      expect(focused.background).toBe(normal.background);
      await picker.getByRole('button', { name: 'Cancel', exact: true }).click();

      for (const [name, input] of [
        ['files', files],
        ['resources', page.locator('.workspace-tree-filter .mar-ui-input')],
        ['sessions', page.locator('.session-search .mar-ui-input')],
        ['content', inspector.locator('.content-search .mar-ui-input')]
      ] as const) {
        if (name === 'content')
          await inspector.getByRole('tab', { name: 'Search', exact: true }).click();
        await input.scrollIntoViewIfNeeded();
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.mouse.move(0, 0);
        // A trailing inline command replaces the normal text inset.
        const expected = (base: typeof normal) =>
          name === 'resources' || name === 'sessions'
            ? { ...base, padding: '0px 1px 0px 7px' }
            : base;
        expect(await appearance(input)).toEqual(expected(normal));
        await input.hover();
        expect(await appearance(input)).toEqual(expected(hover));
        const textbox = input.locator('input');
        await textbox.focus();
        await expect(textbox).toBeFocused();
        await expect.poll(() => appearance(input)).toEqual(expected(focused));
        await textbox.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await expect(textbox).toBeFocused();
        await input.screenshot({ path: testInfo.outputPath(`${name}-filter-focused.png`) });
      }
      const query = inspector.getByRole('textbox', { name: 'Search file contents', exact: true });
      await query.fill('kept search draft');
      await expect(query).toHaveValue('kept search draft');
      await inspector.getByRole('tab', { name: 'Git Changes', exact: true }).click();
      await inspector.getByRole('tab', { name: 'Git History', exact: true }).click();
      await expect(inspector.getByText('No Git commit history.', { exact: true })).toBeVisible();
      await expect(inspector.locator('.git-history .git-fetch-notice')).toHaveCount(0);
      await expect(inspector.locator('.history-filter').first()).toContainText('my-agent-roam');
      const historyFilters = inspector.locator('.history-filter .mar-ui-select__field');
      await expect(historyFilters).toHaveCount(2);
      for (const filter of await historyFilters.all()) {
        await expect(filter).toHaveCSS('height', normal.height);
        await expect(filter).toHaveCSS(
          'background-color',
          theme === 'dark' ? 'rgb(30, 30, 30)' : 'rgb(255, 255, 255)'
        );
        await expect(filter).toHaveCSS('border-radius', normal.radius);
        await expect(filter).toHaveCSS(
          'box-shadow',
          (theme === 'dark' ? 'rgb(61, 61, 61)' : 'rgb(185, 202, 223)') + ' 0px 0px 0px 1px inset'
        );
        await filter.getByRole('combobox').focus();
        await expect(filter).toHaveCSS('box-shadow', focused.shadow);
      }
      await inspector.screenshot({ path: testInfo.outputPath('history-standard-filters.png') });
      await inspector.getByRole('tab', { name: 'Search', exact: true }).click();
      await expect(query).toHaveValue('kept search draft');
    });
  }
}

for (const width of [1280, 390]) {
  test(`late-mounted Files uses compact rows and reveals the selected file without taking focus at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${fixture.url}workbench-style.html?late-tree=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    const files = inspector.getByRole('tab', { name: 'Files', exact: true });
    await files.click();
    const selected = inspector.getByRole('treeitem', { name: /file-450\.ts/ });
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    await expect(selected.locator('.tree-name')).toHaveCSS('font-size', '13px');
    await expect(selected.locator('..')).toHaveCSS('height', width < 768 ? '26px' : '24px');
    await expect(inspector.getByRole('tree')).toHaveCSS(
      'height',
      `${501 * (width < 768 ? 26 : 24)}px`
    );
    await expect
      .poll(() =>
        selected.evaluate((row) => {
          const tree = row.closest('.workspace-file-tree')!;
          const visible = tree.getBoundingClientRect();
          const bounds = row.getBoundingClientRect();
          return bounds.top >= visible.top && bounds.bottom <= visible.bottom;
        })
      )
      .toBe(true);
    await expect(files).toBeFocused();
  });
}

for (const width of [1280, 390]) {
  test(`Closing the last embedded terminal preserves the new-terminal action at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    let opens = 0;
    const closes: string[] = [];
    await page.route('**/api/terminals**', (route) => {
      if (route.request().method() === 'DELETE') {
        closes.push(new URL(route.request().url()).pathname);
        return route.fulfill({ json: {} });
      }
      if (route.request().method() === 'POST')
        return route.fulfill({
          json: {
            terminal: {
              id: `terminal-${++opens}`,
              workspaceId: 'workspace',
              profileId: 'bash',
              state: 'RUNNING',
              latestSequence: 0
            }
          }
        });
      return route.fulfill({ json: { terminals: [] } });
    });
    await page.goto(`${fixture.url}workbench-style.html?embedded-terminal`);
    const terminal = page.getByRole('region', { name: 'Terminal fixture' });
    const add = terminal.getByRole('button', { name: 'New terminal', exact: true });
    await expect(terminal.getByRole('tab', { name: 'Terminal 1', exact: true })).toBeVisible();
    await expect(terminal.getByRole('heading', { name: 'Terminal', exact: true })).toHaveCount(0);
    await expect(terminal.getByRole('region', { name: 'Terminal', exact: true })).toBeVisible();
    await expect(terminal.getByRole('tablist', { name: 'Terminal list' })).toBeVisible();
    for (const count of [1, 2]) {
      await terminal.getByRole('button', { name: 'Close terminal 1', exact: true }).click();
      await expect(terminal.getByRole('tab')).toHaveCount(0);
      await expect(add).toBeVisible();
      await expect(add).toHaveText('New terminal');
      await expect(add).toBeEnabled();
      expect(opens).toBe(count);
      expect(closes).toHaveLength(count);
      await terminal.screenshot({ path: test.info().outputPath(`terminal-empty-${width}.png`) });
      await add.click();
      await expect(terminal.getByRole('tab', { name: 'Terminal 1', exact: true })).toBeVisible();
      expect(opens).toBe(count + 1);
    }
    await expect(terminal.locator('.admin-terminal-content')).toBeVisible();
  });
}

for (const theme of ['daylight', 'dark']) {
  test(`Terminal capability is not confused with temporary unavailability in ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.route('**/api/terminals**', (route) =>
      route.fulfill({
        json:
          route.request().method() === 'POST'
            ? {
                terminal: {
                  id: 'terminal-one',
                  workspaceId: 'workspace',
                  profileId: 'bash',
                  state: 'RUNNING',
                  latestSequence: 0
                }
              }
            : { terminals: [] }
      })
    );
    await page.goto(
      `${fixture.url}workbench-style.html?embedded-terminal&terminal-capability&theme=${theme}`
    );
    const add = page.getByRole('button', { name: 'New terminal', exact: true });
    await expect(add).toBeEnabled();
    for (const mode of ['unknown', 'disabled', 'unsupported'] as const) {
      await page.mouse.move(0, 0);
      await page.evaluate(
        (mode) =>
          (
            window as unknown as Window & {
              setFixtureTerminalAvailability(mode: 'unknown' | 'unsupported' | 'disabled'): void;
            }
          ).setFixtureTerminalAvailability(mode),
        mode
      );
      await expect(add).toBeDisabled();
      await add.scrollIntoViewIfNeeded();
      await add.hover();
      await expect(page.getByRole('tooltip')).toHaveText(
        mode === 'unsupported'
          ? 'You do not have permission to access this resource.'
          : 'New terminal'
      );
      await expect(page.getByRole('tooltip')).not.toContainText('PERMISSION_DENIED');
    }
  });
}

test('Pane model shortcut uses the focused Composer and preserves the draft', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}workbench-style.html?composer=1`);
  const composer = page.locator('.composer textarea');
  await composer.fill('kept draft');
  await composer.press('Alt+m');
  await expect(page.locator('.composer-model-effort-select [role=combobox]')).toBeFocused();
  await expect(composer).toHaveValue('kept draft');
});

test('Browser is available in the Aside menu without a conversation header shortcut', async ({
  page
}) => {
  const shortcut = page.getByRole('button', {
    name: 'Open a website in MAR',
    exact: true,
    includeHidden: true
  });
  for (const width of [1600, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture.url}workbench-style.html?composer=1&browser=1`);
    const tools = page.getByRole('group', { name: 'Workspace tools', exact: true });
    const add = page.getByRole('button', { name: 'Add Aside tab' });
    const toggle = tools.getByRole('button', { name: 'Open auxiliary workspace' });
    await expect(tools).toBeVisible();
    await expect(tools.getByRole('button', { name: 'Open session list', exact: true })).toHaveCount(
      width === 390 ? 1 : 0
    );
    await expect(add.or(toggle).first()).toBeVisible();
    if (width === 1600 && (await add.isVisible())) {
      await tools.getByRole('button', { name: 'Collapse auxiliary workspace' }).click();
      await expect(add).toBeHidden();
    }
    await toggle.click();
    await expect(add).toBeVisible();
    await expect(shortcut).toHaveCount(0);
    await add.click();
    await page.getByRole('menuitem', { name: 'Browser', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Browser', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
  }
});

for (const mobile of [false, true]) {
  test.describe(mobile ? 'Mobile' : 'Desktop', () => {
    test.use({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1600, height: 900 },
      isMobile: async ({ browserName }, use) => use(mobile && browserName !== 'firefox'),
      hasTouch: mobile
    });

    test('Aside session header keeps session actions but not workspace navigation', async ({
      page
    }) => {
      await mockConsoleApi(page, 'MANAGED', ['history.read'], [], 'DIRECTORY');
      const session = {
        id: 'aside-session',
        workspaceId: 'plain',
        runner: 'mar-agent',
        externalSessionId: 'native-aside-session',
        customTitle: 'Aside session'
      };
      const historyText = 'Aside conversation history';
      await page.route('**/api/agent-sessions/aside-session?nodeId=node', (route) =>
        json(route, { session })
      );
      await page.route(/\/api\/workspaces\/plain\/watch(?:\?.*)?$/u, (route) =>
        fulfillMockWorkspaceWatch(page, route, session, 'DIRECTORY', [])
      );
      await page.route(/\/api\/agent-sessions\/aside-session\/watch(?:\?.*)?$/u, (route) =>
        route.request().method() === 'DELETE'
          ? json(route, { released: true })
          : fulfillMockSessionWatch(page, route, session, {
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
                segments: [
                  {
                    id: 'aside-turn:segment:0',
                    sessionId: session.id,
                    turnId: 'aside-turn',
                    runId: null,
                    index: 0,
                    status: 'SUCCEEDED',
                    startedAt: 1,
                    completedAt: 1,
                    items: [
                      {
                        id: 'aside-message',
                        sessionId: session.id,
                        turnId: 'aside-turn',
                        runId: null,
                        parentItemId: null,
                        sourceSequence: null,
                        revision: 1,
                        kind: 'assistant_message',
                        status: 'COMPLETED',
                        startedAt: 1,
                        completedAt: 1,
                        payload: { text: historyText, format: 'markdown', model: null }
                      }
                    ]
                  }
                ]
              }
            })
      );
      await page.goto(`${fixture.url}workbench-style.html?composer&aside-session&locale=en-US`);
      const aside = page.locator('.workspace-aside');
      const asideHeader = aside.locator('.conversation-header');
      const mainHeader = page.locator('.conversation-header').filter({
        has: page.getByRole('heading', { name: 'New session', exact: true })
      });
      const listName = 'Open session list';
      const toggleName = /^(Open|Collapse) auxiliary workspace$/u;
      const mainToggle = mainHeader.getByRole('button', { name: toggleName });
      const back = aside.getByRole('button', { name: 'Close workspace tools' });

      // Opening the fixture session also opens the mobile Aside. Main is only tappable after Back.
      await expect(aside.getByRole('tab', { selected: true })).toBeVisible();
      await expect(
        asideHeader.getByRole('button', { name: 'Aside session', exact: true })
      ).toBeVisible();
      await expect(aside.getByText(historyText, { exact: true })).toBeVisible();
      await expect(
        asideHeader.getByRole('button', { name: 'View collaboration network' })
      ).toBeVisible();
      await expect(
        asideHeader.getByRole('button', { name: listName, includeHidden: true })
      ).toHaveCount(0);
      await expect(
        asideHeader.getByRole('button', { name: toggleName, includeHidden: true })
      ).toHaveCount(0);

      if (mobile) {
        await back.tap();
        await expect(aside).toBeHidden();
        await mainToggle.tap();
        await expect(
          asideHeader.getByRole('button', { name: 'Aside session', exact: true })
        ).toBeVisible();
        await back.tap();
        await expect(aside).toBeHidden();
        await mainHeader.getByRole('button', { name: listName }).tap();
        await expect(page.getByRole('complementary', { name: 'Workspace sessions' })).toBeVisible();
      } else {
        await expect(mainHeader.getByRole('button', { name: listName })).toHaveCount(0);
        await mainToggle.click();
        await expect(aside).toBeHidden();
        await mainToggle.click();
        await expect(asideHeader).toBeVisible();
      }
    });
  });
}

test('Manual session dragging immediately takes over activity reorder motion', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    let moves = 0;
    Element.prototype.animate = function (keyframes, options) {
      const animation = animate.call(this, keyframes, options);
      if (this.classList.contains('mar-session-reorder-item')) {
        animation.pause();
        document.documentElement.dataset.sessionMoves = String(++moves);
      }
      return animation;
    };
  });
  await page.goto(`${fixture.url}workbench-style.html?session-reorder=1`);
  const list = page.getByRole('region', { name: 'Session fixture' });
  const titles = list.locator('.session-link strong');
  await expect(titles).toHaveText(['pinned-one', 'pinned-two', 'pinned-three', 'active', 'idle']);
  await list.getByRole('button', { name: 'Advance session activity' }).click();
  await expect(titles).toHaveText(['pinned-one', 'pinned-two', 'pinned-three', 'idle', 'active']);
  await expect(page.locator('html')).toHaveAttribute('data-session-moves', '2');
  await list.locator('.session-list').evaluate((element) => {
    element.addEventListener('pointerdown', () => {
      element.setAttribute(
        'data-animations-at-pointerdown',
        String(Array.from(element.children).flatMap((row) => row.getAnimations()).length)
      );
    });
  });
  const source = list.locator('li').filter({ hasText: 'pinned-one' });
  const target = list.locator('li').filter({ hasText: 'pinned-two' });
  await source.dragTo(target, {
    targetPosition: { x: 30, y: (await target.boundingBox())!.height - 3 }
  });
  await expect(list.locator('.session-list')).toHaveAttribute(
    'data-animations-at-pointerdown',
    '0'
  );
  await expect(titles).toHaveText(['pinned-two', 'pinned-one', 'pinned-three', 'idle', 'active']);
  await expect(page.locator('html')).toHaveAttribute('data-session-moves', '2');
  expect(
    await list
      .locator('.session-list')
      .evaluate(
        (element) => Array.from(element.children).flatMap((row) => row.getAnimations()).length
      )
  ).toBe(0);

  await list.getByRole('button', { name: 'Advance session activity' }).click();
  await expect(titles).toHaveText(['pinned-two', 'pinned-one', 'pinned-three', 'active', 'idle']);
  await expect(page.locator('html')).toHaveAttribute('data-session-moves', '4');
});

test('Resource tree distinguishes inserting a workspace from moving it into a group', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}workbench-style.html?resource-drop=1&theme=daylight`);
  const tree = page.getByRole('region', { name: 'Workspace tree fixture' });
  const source = tree.getByRole('button', { name: 'plain', exact: true });
  const row = tree.getByRole('button', { name: 'other', exact: true }).locator('..');
  const group = tree.getByRole('button', { name: /Team/ });
  await source.dispatchEvent('dragstart');
  const bounds = (await row.boundingBox())!;
  await row.dispatchEvent('dragover', { clientY: bounds.y + 2 });
  const marker = (target: typeof row, edge: 'top' | 'bottom') =>
    target.evaluate((element, side) => {
      const style = getComputedStyle(element, '::after');
      return {
        width: style.getPropertyValue(`border-${side}-width`),
        style: style.getPropertyValue(`border-${side}-style`),
        color: style.getPropertyValue(`border-${side}-color`)
      };
    }, edge);
  const inactive = { width: '0px', style: 'none' };
  const active = { style: 'solid', color: 'rgb(23, 78, 158)' };
  expect(await marker(row, 'top')).toEqual({ ...active, width: '2px' });
  expect(await marker(row, 'bottom')).toMatchObject(inactive);
  await group.dispatchEvent('dragenter');
  await row.dispatchEvent('dragleave', { relatedTarget: await group.elementHandle() });
  expect(await marker(group, 'top')).toEqual({ ...active, width: '1px' });
  expect(await marker(group, 'bottom')).toEqual({ ...active, width: '1px' });
  expect(await marker(row, 'top')).toMatchObject(inactive);
  await group.dispatchEvent('dragleave');
  expect(await marker(group, 'top')).toMatchObject(inactive);
});

for (const { sourceId, targetId, after, expected } of [
  { sourceId: 'one', targetId: 'three', after: false, expected: ['two', 'one', 'three'] },
  { sourceId: 'one', targetId: 'three', after: true, expected: ['two', 'three', 'one'] },
  { sourceId: 'three', targetId: 'one', after: false, expected: ['three', 'one', 'two'] },
  { sourceId: 'three', targetId: 'one', after: true, expected: ['one', 'three', 'two'] },
  { sourceId: 'one', targetId: 'two', after: false, expected: ['one', 'two', 'three'] },
  { sourceId: 'two', targetId: 'one', after: true, expected: ['one', 'two', 'three'] }
]) {
  test(`Pinned session drop matches the ${after ? 'bottom' : 'top'} line: ${sourceId} to ${targetId}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const theme = after ? 'dark' : 'daylight';
    await page.goto(`${fixture.url}workbench-style.html?session-reorder=1&theme=${theme}`);
    const list = page.getByRole('region', { name: 'Session fixture' });
    const source = list.locator('li').filter({ hasText: `pinned-${sourceId}` });
    const target = list.locator('li').filter({ hasText: `pinned-${targetId}` });
    const bounds = (await target.boundingBox())!;
    await source.hover();
    await page.mouse.down();
    await page.mouse.move(bounds.x + 30, bounds.y + (after ? bounds.height - 3 : 3), { steps: 5 });
    // Chromium needs a second move to deliver native dragover after dragstart.
    await page.mouse.move(bounds.x + 31, bounds.y + (after ? bounds.height - 3 : 3));
    await expect(target).toHaveClass(/drag-over-pinned/);
    const marker = (side: string) =>
      target.evaluate(
        (row, edge) => getComputedStyle(row, '::after').getPropertyValue(`border-${edge}`),
        side
      );
    expect(await marker(after ? 'bottom' : 'top')).toBe(
      after ? '2px solid rgb(117, 183, 255)' : '2px solid rgb(23, 78, 158)'
    );
    expect(await marker(after ? 'top' : 'bottom')).toMatch(/^0px none /u);
    expect(await target.evaluate((row) => row.classList.contains('drag-over-pinned-after'))).toBe(
      after
    );
    await page.mouse.up();
    await expect(list.locator('.session-link strong')).toHaveText([
      ...expected.map((id) => `pinned-${id}`),
      'active',
      'idle'
    ]);
    await expect(list.locator('.drag-over-pinned')).toHaveCount(0);
  });
}

test('Pinned session markers clear outside a valid row without canceling the drag', async ({
  page
}) => {
  await page.goto(`${fixture.url}workbench-style.html?session-reorder=1&theme=dark`);
  const list = page.getByRole('region', { name: 'Session fixture' });
  const source = list.locator('li').filter({ hasText: 'pinned-one' });
  const target = list.locator('li').filter({ hasText: 'pinned-three' });
  const unpinned = list.locator('li').filter({ hasText: 'idle' });
  const marker = list.locator('.drag-over-pinned');
  const bounds = (await target.boundingBox())!;
  const overTarget = () => target.dispatchEvent('dragover', { clientY: bounds.y + 2 });

  await source.dispatchEvent('dragstart');
  await overTarget();
  await expect(marker).toHaveCount(1);
  await target.locator('.session-link').dispatchEvent('dragleave', {
    relatedTarget: await target.locator('.session-row').elementHandle()
  });
  await expect(marker).toHaveCount(1);
  await target.dispatchEvent('dragleave');
  await expect(marker).toHaveCount(0);
  await overTarget();
  await expect(marker).toHaveCount(1);
  await source.dispatchEvent('dragover');
  await expect(marker).toHaveCount(0);
  await overTarget();
  await expect(marker).toHaveCount(1);
  await unpinned.dispatchEvent('dragover');
  await expect(marker).toHaveCount(0);
  await overTarget();
  await expect(marker).toHaveCount(1);
  await source.dispatchEvent('dragend');
  await expect(marker).toHaveCount(0);
});

for (const scenario of [
  {
    width: 1280,
    locale: 'en-US',
    theme: 'daylight',
    copy: 'Copy absolute path',
    relative: 'Copy relative path',
    refresh: 'Refresh files'
  },
  {
    width: 390,
    locale: 'zh-CN',
    theme: 'dark',
    copy: '复制绝对路径',
    relative: '复制相对路径',
    refresh: '刷新文件'
  }
]) {
  test(`File tree copies absolute paths for files, folders and the root at ${scenario.width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: scenario.width, height: 900 });
    await grantClipboardPermissions(page.context());
    await page.route('**/api/workspaces/workspace/**', (route) =>
      route.fulfill({
        json: {
          files: {
            entries: [
              { path: 'notes.txt', name: 'notes.txt', kind: 'FILE', size: 24 },
              { path: 'src', name: 'src', kind: 'DIRECTORY', size: null }
            ],
            nextCursor: null
          }
        }
      })
    );
    await page.goto(
      `${fixture.url}workbench-style.html?file-root=1&locale=${scenario.locale}&theme=${scenario.theme}`
    );
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    const feedback = inspector.getByLabel('File operation feedback');
    await inspector.getByRole('button', { name: scenario.refresh, exact: true }).click();
    await test.step('Keep the file action focus outline clear of row clipping', async () => {
      await page.mouse.move(0, 0);
      await inspector.locator('[data-file-path="."]').press('ArrowDown');
      const folder = inspector.locator('[data-file-path="src"]');
      await expect(folder).toBeFocused();
      await page.keyboard.press('Tab');
      const shell = folder.locator('..');
      const more = shell.locator('button.file-tree-more');
      await expect(more).toBeFocused();
      await expect(more).toHaveCSS('outline-style', 'solid');
      await expect(shell).toHaveCSS('overflow', 'visible');
    });
    const menu = async (path: string) => {
      await expect(page.getByRole('menuitem', { name: scenario.copy, exact: true })).toBeHidden();
      const row = inspector.locator(`[data-file-path="${path}"]`);
      if (scenario.width === 390) {
        await row
          .locator('..')
          .getByRole('button', { name: /更多操作/u })
          .click();
      } else {
        await row.click({ button: 'right' });
      }
    };
    for (const [path, absolute] of [
      ['.', '/home/example/my-agent-roam'],
      ['src', '/home/example/my-agent-roam/src'],
      ['notes.txt', '/home/example/my-agent-roam/notes.txt']
    ]) {
      await test.step(`Copy ${path}`, async () => {
        await menu(path!);
        const relativeAction = page.getByRole('menuitem', { name: scenario.relative, exact: true });
        const absoluteAction = page.getByRole('menuitem', { name: scenario.copy, exact: true });
        await expect(relativeAction.locator('[data-mar-icon="path-relative"]')).toBeVisible();
        await expect(absoluteAction.locator('[data-mar-icon="path-absolute"]')).toBeVisible();
        if (path === '.') {
          const relativeGlyph = relativeAction.locator('svg');
          const iconSize = scenario.width < 768 ? '17px' : '16px';
          await expect(relativeGlyph).toHaveCSS('width', iconSize);
          await expect(absoluteAction.locator('svg')).toHaveCSS('width', iconSize);
          await expect(relativeGlyph.locator('circle')).toHaveCount(1);
          await expect(absoluteAction.locator('circle')).toHaveCount(0);
          const geometry = await relativeGlyph.evaluate((element) => {
            const svg = element as SVGSVGElement;
            const dot = svg.querySelector('circle')!.getBBox();
            const slash = svg.querySelectorAll('path')[1]!;
            const halfStroke = parseFloat(getComputedStyle(slash).strokeWidth) / 2;
            const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
            return {
              dotDiameter: dot.width * scale,
              gap: (slash.getBBox().x - halfStroke - dot.x - dot.width) * scale,
              stroke: getComputedStyle(slash).stroke,
              foreground: getComputedStyle(svg).color
            };
          });
          expect(geometry.dotDiameter).toBeGreaterThanOrEqual(1.2);
          expect(geometry.gap).toBeGreaterThanOrEqual(0.5);
          expect(geometry.stroke).toBe(geometry.foreground);
          await absoluteAction.locator('..').screenshot({
            path: testInfo.outputPath('copy-path-icons.png')
          });
        }
        await page.getByRole('menuitem', { name: scenario.copy, exact: true }).click();
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(absolute);
        await expect(feedback).toHaveAttribute('data-type', 'info');
      });
    }
    await menu('notes.txt');
    await page.getByRole('menuitem', { name: scenario.relative, exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('notes.txt');
    await inspector.getByRole('button', { name: 'Switch root path', exact: true }).click();
    await menu('.');
    await page.getByRole('menuitem', { name: scenario.copy, exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('/home/other/my-agent-roam');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new DOMException('Clipboard access denied', 'NotAllowedError');
          }
        }
      });
    });
    await menu('.');
    await page.getByRole('menuitem', { name: scenario.copy, exact: true }).click();
    await expect(feedback).toHaveAttribute('data-type', 'error');
    await inspector.getByRole('button', { name: 'Clear root path', exact: true }).click();
    await menu('notes.txt');
    await expect(page.getByRole('menuitem', { name: scenario.copy, exact: true })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    await expect(
      page
        .getByRole('menuitem', { name: scenario.copy, exact: true })
        .locator('[data-mar-icon="path-absolute"]')
    ).toBeVisible();
    await expect(
      page.getByRole('menuitem', { name: scenario.relative, exact: true })
    ).not.toHaveAttribute('aria-disabled', 'true');
  });
}

for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`List empty and initial loading states are centered in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/terminals**', (route) => route.fulfill({ json: { terminals: [] } }));
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&list-state=main`);
      // Give the standalone sidebar a bounded pane like the product grid.
      await page.addStyleTag({
        content: `
          [aria-label="Session fixture"] > .conversation-sidebar,
          [aria-label="Workspace tree fixture"] { height: 360px; }
        `
      });
      const sessions = page.getByRole('region', { name: 'Session fixture' });
      const state = sessions.getByRole('combobox', { name: 'Set fixture list state' });
      const empty = sessions.locator('.sidebar-empty');
      for (const group of ['main', 'child']) {
        await state.selectOption(group);
        await expect(empty).toBeVisible();
        await expect(empty).toHaveCSS('text-align', 'center');
        await expect(empty).toContainText(group === 'main' ? 'main' : 'child');
      }
      await sessions.getByRole('textbox', { name: 'Set fixture search' }).fill('unmatched');
      await expect(empty).toContainText('No matching');
      await expect(empty).toHaveCSS('text-align', 'center');
      await state.selectOption('searching');
      await expect(sessions.locator('.watch-status.is-centered .mar-busy-indicator')).toBeVisible();
      await expect(sessions.locator('button [data-mar-icon="loading-action"]')).toHaveCount(0);
      await expect(empty).toHaveCount(0);
      await state.selectOption('search-failed');
      await expect(sessions.locator('.watch-status')).toHaveCount(0);
      await expect(empty).toHaveCount(0);
      await state.selectOption('loading');
      const loading = sessions.locator('.watch-status:not(.failed)');
      await expect(loading).toBeVisible();
      await sessions
        .locator('.conversation-sidebar')
        .screenshot({ path: testInfo.outputPath('sessions-initial.png') });
      const centerOffset = await loading.evaluate((status) => {
        const sidebar = status.closest<HTMLElement>('.conversation-sidebar')!;
        const controls = status.previousElementSibling!;
        const controlsBottom =
          controls.getBoundingClientRect().bottom +
          parseFloat(getComputedStyle(controls).marginBottom);
        const pane = sidebar.getBoundingClientRect();
        const paddingBottom = parseFloat(getComputedStyle(sidebar).paddingBottom);
        const indicator = status.querySelector('.mar-busy-indicator')!.getBoundingClientRect();
        return {
          x: indicator.x + indicator.width / 2 - (pane.x + pane.width / 2),
          y: indicator.y + indicator.height / 2 - (controlsBottom + pane.bottom - paddingBottom) / 2
        };
      });
      expect(Math.abs(centerOffset.x)).toBeLessThan(1);
      expect(Math.abs(centerOffset.y)).toBeLessThan(1);
      await expect(empty).toHaveCount(0);
      await state.selectOption('failed');
      await expect(sessions.locator('.watch-status.failed')).toBeVisible();
      await expect(sessions.locator('.watch-status.failed')).toHaveCSS('text-align', 'center');
      await expect(sessions.locator('.watch-status.failed')).toHaveClass(/is-centered/);
      await sessions
        .locator('.conversation-sidebar')
        .screenshot({ path: testInfo.outputPath('sessions-failed.png') });
      await expect(empty).toHaveCount(0);

      const tree = page.getByRole('region', { name: 'Workspace tree fixture' });
      await state.selectOption('main');
      await tree.locator('.workspace-tree-filter input').fill('unmatched');
      await expect(tree.locator('.tree-filter-empty')).toBeVisible();
      await expect(tree.locator('.tree-filter-empty')).toHaveCSS('text-align', 'center');
      await tree.screenshot({ path: testInfo.outputPath('tree-filter-empty.png') });
      const treeStatus = tree.getByRole('status');
      for (const [fixtureState, text] of [
        ['loading', 'Loading Nodes…'],
        ['failed', 'Node list unavailable'],
        ['no-nodes', 'No nodes']
      ] as const) {
        await state.selectOption(fixtureState);
        await expect(treeStatus).toHaveText(text);
        await expect(tree.locator('.tree-filter-empty')).toHaveCount(0);
        await expect(treeStatus.locator('[data-mar-icon="loading-action"]')).toHaveCount(
          fixtureState === 'loading' ? 1 : 0
        );
        const position = await treeStatus.evaluate((element) => {
          const panel = element.parentElement!.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(element);
          const content = range.getBoundingClientRect();
          return {
            top: content.top - panel.top,
            centerOffset: content.x + content.width / 2 - (panel.x + panel.width / 2)
          };
        });
        expect(position.top).toBeGreaterThanOrEqual(0);
        expect(position.top).toBeLessThan(24);
        expect(Math.abs(position.centerOffset)).toBeLessThanOrEqual(2);
        await tree.screenshot({ path: testInfo.outputPath(`tree-${fixtureState}.png`) });
      }
      await tree.screenshot({ path: testInfo.outputPath('tree-empty.png') });
      await state.selectOption('unselected');
      await expect(treeStatus).toHaveCount(0);
      await tree.locator('.workspace-tree-filter input').fill('');
      await expect(tree.getByRole('button', { name: 'Node', exact: true })).toBeVisible();
      await expect(tree.locator('.tree-foot')).toBeVisible();
      await state.selectOption('main');
      await expect(tree.locator('.tree-foot')).toHaveCount(0);
      await sessions.getByRole('textbox', { name: 'Set fixture search' }).fill('');
      await expect(empty).toBeVisible();
      const alignment = await empty.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        const panel = element.closest('.conversation-sidebar')!.getBoundingClientRect();
        return Math.abs(text.x + text.width / 2 - (panel.x + panel.width / 2));
      });
      expect(alignment).toBeLessThanOrEqual(1);
      await sessions.screenshot({ path: testInfo.outputPath('session-empty.png') });
    });
  }
}

for (const theme of ['daylight', 'dark']) {
  test(`Unread labels share typography, color and geometry in ${theme}`, async ({ page }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&unread=1`);
      const properties = [
        'color',
        'background-color',
        'border-top-color',
        'border-top-width',
        'border-radius',
        'font-size',
        'font-weight',
        'line-height',
        'padding',
        'height'
      ];
      const reference = page.locator('.session-unread-label').first();
      await expect(reference).toBeVisible();
      const expected = await reference.evaluate(
        (element, properties) =>
          Object.fromEntries(
            properties.map((name) => [name, getComputedStyle(element).getPropertyValue(name)])
          ),
        properties
      );
      for (const selector of ['.workspace-tab-unread', '.session-unread-label']) {
        const badges = page.locator(`${selector}:visible`);
        expect(await badges.count()).toBeGreaterThan(0);
        for (const badge of await badges.all())
          for (const [property, value] of Object.entries(expected))
            await expect(badge).toHaveCSS(property, value);
      }
      await expect(page.locator('.session-state-unread:visible')).toHaveCount(0);
      await page.goto(`${fixture.url}visual-alignment.html?theme=${theme}`);
      await page.locator('.activity-center-trigger').click();
      await page.getByRole('tab', { name: 'Notifications', exact: true }).click();
      const notification = page.locator('.notification-unread-label').first();
      await expect(notification).toBeVisible();
      for (const [property, value] of Object.entries(expected))
        await expect(notification).toHaveCSS(property, value);
    }
  });

  test(`File tree roots use the actual directory instead of the Workspace alias in ${theme}`, async ({
    page
  }) => {
    await page.route('**/api/workspaces/workspace/**', (route) =>
      route.fulfill({
        json: {
          files: {
            entries: [{ path: 'README.md', name: 'README.md', kind: 'FILE', size: 1 }],
            nextCursor: null
          }
        }
      })
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&file-root=1`);
      const inspector = page.getByRole('region', { name: 'Inspector fixture' });
      const root = inspector.locator('[role="treeitem"][data-file-path="."]');
      await expect(root.locator('.tree-name')).toHaveText('my-agent-roam');
      await expect(root).toHaveAccessibleName('/home/example/my-agent-roam');
      if (width >= 768) {
        await root.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        await root.hover();
        await expect(page.getByRole('tooltip')).toHaveText('/home/example/my-agent-roam');
      }
      await root.click();
      await expect(root).toHaveAttribute('aria-expanded', 'false');
      await root.click();
      await expect(root).toHaveAttribute('aria-expanded', 'true');
      const child = inspector.getByRole('treeitem', { name: 'README.md', exact: true });
      await expect(child).toBeVisible();
      await inspector.getByRole('button', { name: 'Clear root path', exact: true }).click();
      await expect(root.locator('.tree-name')).toHaveText('.');
      await expect(root).toHaveAccessibleName('.');
      await expect(child).toBeVisible();
      await inspector.getByRole('button', { name: 'Switch root path', exact: true }).click();
      await expect(root.locator('.tree-name')).toHaveText('my-agent-roam');
      await expect(root).toHaveAccessibleName('/home/other/my-agent-roam');
    }
  });

  test(`Git repository headers keep tags subordinate to file content in ${theme}`, async ({
    page
  }, testInfo) => {
    const change = {
      repositoryPath: '',
      repositoryName: 'my-agent-roam',
      source: 'ROOT',
      path: 'src/main.ts',
      state: 'UNSTAGED',
      change: 'MODIFIED',
      diffAvailable: true
    };
    await page.route('**/api/workspaces/workspace/**', (route) =>
      route.fulfill({
        json: new URL(route.request().url()).pathname.endsWith('/changes')
          ? {
              changes: [change],
              repositories: [
                {
                  repositoryPath: '',
                  repositoryName: 'my-agent-roam',
                  physicalPath: '/home/example/project',
                  source: 'ROOT',
                  current: true,
                  branch: 'develop',
                  status: 'DIRTY',
                  tracking: { upstream: 'origin/develop', ahead: 25, behind: 0 },
                  changes: [change]
                },
                {
                  repositoryPath: 'packages/agent',
                  repositoryName: 'agent',
                  source: 'SUBMODULE',
                  current: false,
                  branch: 'develop',
                  tracking: { upstream: 'origin/develop', ahead: 0, behind: 0 },
                  status: 'CLEAN',
                  changes: []
                },
                {
                  repositoryPath: '',
                  repositoryName: 'review',
                  worktreePath: '/home/example/project/.worktrees/review',
                  physicalPath: '/home/example/project/.worktrees/review',
                  source: 'WORKTREE',
                  current: false,
                  branch: 'feature/long-branch-name',
                  status: 'UNAVAILABLE',
                  locked: true,
                  changes: []
                }
              ]
            }
          : { files: { entries: [], nextCursor: null } }
      })
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
      const inspector = page.getByRole('region', { name: 'Inspector fixture' });
      if (width >= 768) {
        await inspector.evaluate((element) => {
          (element as HTMLElement).style.width = '360px';
        });
      }
      await inspector.getByRole('tab', { name: 'Git Changes', exact: true }).click();
      const headings = inspector.locator('.change-repository-heading');
      await expect(headings).toHaveCount(3);
      const root = headings.first();
      const sessionHeading = page
        .getByRole('region', { name: 'Session fixture' })
        .locator('.session-heading');
      const branchTag = sessionHeading.locator('.workspace-branch-tag');
      const repositoryTag = headings.nth(1).locator('.repository-kind');
      await expect(branchTag).toHaveText('develop');
      await expect(branchTag).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(branchTag).toHaveCSS('padding-inline', '0px');
      await expect(branchTag).toHaveCSS('border-width', '0px');
      await expect(repositoryTag).toHaveCSS('border-top-width', '1px');
      if (width === 1280) {
        await sessionHeading.screenshot({
          path: testInfo.outputPath('session-branch.png'),
          animations: 'disabled'
        });
      }
      const titleRows = headings.locator('.repository-title-row');
      await page.evaluate(() => document.fonts.ready);
      for (const name of await titleRows.locator('strong').all()) {
        const inkClearance = await name.evaluate((element) => {
          const style = getComputedStyle(element);
          const canvas = document.createElement('canvas').getContext('2d')!;
          canvas.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(
            ' '
          );
          const ink = canvas.measureText(element.textContent ?? '');
          const clip = element.getBoundingClientRect();
          const baselineMarker = document.createElement('span');
          baselineMarker.style.cssText =
            'display:inline-block;width:0;height:0;margin:0;padding:0;border:0;' +
            'vertical-align:baseline';
          element.append(baselineMarker);
          const baseline = baselineMarker.getBoundingClientRect().top;
          baselineMarker.remove();
          return {
            top: baseline - ink.actualBoundingBoxAscent - clip.top,
            bottom: clip.bottom - baseline - ink.actualBoundingBoxDescent
          };
        });
        expect(inkClearance.top).toBeGreaterThanOrEqual(0);
        expect(inkClearance.bottom).toBeGreaterThanOrEqual(0);
      }
      const compactSize = width < 768 ? 32 : 30;
      for (const row of await titleRows.all()) {
        expect((await row.boundingBox())!.height).toBeCloseTo(compactSize, 1);
      }
      const refresh = root.getByRole('button', { name: 'Refresh Git changes', exact: true });
      const toggle = root.getByRole('button', { name: 'Changes view', exact: true });
      await expect(root.locator('.repository-title-row .changes-refresh-button')).toHaveCount(1);
      const refreshBounds = (await refresh.boundingBox())!;
      const toggleBounds = (await toggle.boundingBox())!;
      const titleBounds = (await root.locator('.repository-title-row').boundingBox())!;
      expect(refreshBounds.y + refreshBounds.height / 2).toBeCloseTo(
        titleBounds.y + titleBounds.height / 2,
        1
      );
      expect(refreshBounds.x + refreshBounds.width).toBeLessThan(toggleBounds.x);
      expect(toggleBounds.x + toggleBounds.width).toBeCloseTo(titleBounds.x + titleBounds.width, 1);
      expect(refreshBounds.height).toBeCloseTo(compactSize, 1);
      expect(refreshBounds.width).toBeCloseTo(compactSize, 1);
      expect(toggleBounds.width).toBeCloseTo(compactSize, 1);
      await expect(root.locator('.repository-title-row strong')).toHaveCSS('font-weight', '500');
      await expect(root.locator('.repository-title-row strong')).toHaveCSS('font-size', '14px');
      for (const tag of await inspector.locator('.repository-tags-row .mar-ui-tag').all()) {
        await expect(tag).toHaveCSS('height', '18px');
        await expect(tag).toHaveCSS('padding-inline-start', '4px');
        await expect(tag).toHaveCSS('border-radius', '4px');
        await expect(tag).toHaveCSS('font-weight', '400');
        await expect(tag).toHaveCSS('font-size', width < 768 ? '11px' : '12px');
      }
      const colors = await root.evaluate((element, scheme) => {
        const probe = document.createElement('span');
        element.append(probe);
        probe.style.color = 'var(--mar-border-default)';
        const syncBorder = getComputedStyle(probe).color;
        if (scheme !== 'daylight') probe.style.color = 'var(--mar-border-medium)';
        const kindBorder = getComputedStyle(probe).color;
        probe.style.color = 'var(--mar-text-secondary)';
        const secondary = getComputedStyle(probe).color;
        probe.style.color = 'var(--mar-color-git-graph-main)';
        const gitBlue = getComputedStyle(probe).color;
        probe.remove();
        return { kindBorder, syncBorder, secondary, gitBlue };
      }, theme);
      await expect(root.locator('.repository-current')).toHaveCSS('color', colors.secondary);
      for (const selector of ['.repository-kind', '.repository-current']) {
        await expect(root.locator(selector)).toHaveCSS('border-color', colors.kindBorder);
      }
      await expect(root.locator('.repository-sync-tag')).toHaveCSS(
        'border-color',
        colors.syncBorder
      );
      const syncTag = root.locator('.repository-sync-tag');
      const action = headings.nth(1).locator('button.repository-sync-tag');
      await expect(action).toHaveText('↓ 0 ↑ 0');
      expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(24);
      const badge = action.locator('.mar-ui-tag');
      await expect(badge).toHaveCSS('height', '18px');
      await expect(badge).toHaveCSS('color', colors.gitBlue);
      await expect(action).toHaveAccessibleName(/origin\/develop/);
      await action.scrollIntoViewIfNeeded();
      expect(
        await action.evaluate((button) => {
          const box = button.getBoundingClientRect();
          return [box.top + 1, box.bottom - 1].every((y) =>
            button.contains(document.elementFromPoint(box.left + box.width / 2, y))
          );
        })
      ).toBe(true);
      if (width >= 768) {
        await page.keyboard.press('Tab');
        await action.focus();
        await expect(action).toHaveCSS('outline-style', 'solid');
        await action.blur();
        await action.hover();
        await expect(badge).toHaveCSS('border-color', colors.gitBlue);
        await page.mouse.move(0, 0);
        await expect(badge).toHaveCSS('border-color', colors.syncBorder);
      }
      await expect(syncTag).toHaveText('↓ 0 ↑ 25');
      await expect(syncTag).toHaveCSS('color', colors.gitBlue);
      await expect(syncTag).not.toHaveAttribute('title');
      const description = await syncTag.getAttribute('aria-label');
      expect(description).toContain('origin/develop');
      expect(description).toContain('25');
      if (width >= 768) {
        await syncTag.scrollIntoViewIfNeeded();
        // Flush the queued scroll event before hover; scrolling intentionally closes hints.
        await page.evaluate(
          () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        );
        await syncTag.hover();
        const hint = page.locator('.mar-tooltip:visible');
        await expect(hint).toHaveText(description!);
        await expect
          .poll(() => hint.evaluate((element) => getComputedStyle(element, '::before').content))
          .toBe('""');
        await page.screenshot({ path: testInfo.outputPath('git-sync-tooltip.png') });
        await page.mouse.move(0, 0);
        await expect(hint).toHaveCount(0);
        await page.evaluate(() => {
          document.documentElement.style.setProperty('--mar-ui-control-primary-fg', '#c94b71');
        });
        await expect(syncTag).toHaveCSS('color', colors.gitBlue);
        await page.evaluate(() => {
          document.documentElement.style.setProperty('--mar-color-git-graph-main', '#9454c0');
        });
        await expect(syncTag).toHaveCSS('color', 'rgb(148, 84, 192)');
        await expect(root.locator('.repository-current')).toHaveCSS('color', colors.secondary);
        await page.evaluate(() => {
          document.documentElement.style.removeProperty('--mar-ui-control-primary-fg');
          document.documentElement.style.removeProperty('--mar-color-git-graph-main');
        });
      }
      await expect(root.locator('.mar-ui-tag[data-type="warning"]')).toBeVisible();
      await expect(headings.nth(1).locator('.mar-ui-tag[data-type="success"]')).toBeVisible();
      await expect(headings.nth(2).locator('.mar-ui-tag[data-type="warning"]')).toBeVisible();
      await expect(inspector.locator('.change-file-name')).toHaveCSS(
        'font-size',
        width < 768 ? '11px' : '12px'
      );
      const changeEntry = inspector.locator('.change-entry').filter({ hasText: 'main.ts' });
      const changePath = changeEntry.locator('.change-path');
      await expect(
        changeEntry.locator('.mar-file-change-status[data-file-change="MODIFIED"]')
      ).toHaveCSS('color', theme === 'daylight' ? 'rgb(133, 74, 0)' : 'rgb(248, 203, 114)');
      await expect(changeEntry.locator('.change-layer-status')).toHaveCSS(
        'color',
        colors.secondary
      );
      if (width >= 768) {
        const rowHover = await changeEntry.evaluate((row) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--mar-fill-row-hover)';
          row.append(probe);
          const color = getComputedStyle(probe).color;
          probe.remove();
          return color;
        });
        await changePath.hover();
        await expect(changeEntry).toHaveCSS('background-color', rowHover);
        await expect(changePath).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await page.mouse.move(0, 0);
        await page.keyboard.press('Tab');
        await changePath.focus();
        await expect(changePath).toHaveCSS('outline-style', 'solid');
        await expect(changePath).toHaveCSS('outline-width', '2px');
        await changePath.blur();
      }
      // Keep the gap compact without assuming a specific font's inline box metrics.
      await expect(root).toHaveCSS('padding-bottom', '0px');
      const { rowGap, pathToFileGap } = await root.evaluate((heading) => {
        const path = heading.querySelector('.repository-physical-path')!.getBoundingClientRect();
        const row = heading.nextElementSibling!;
        const firstLabel = row.querySelector('.change-tree-name')!.getBoundingClientRect();
        return {
          rowGap: row.getBoundingClientRect().top - path.bottom,
          pathToFileGap: firstLabel.top - path.bottom
        };
      });
      expect(rowGap).toBeCloseTo(0, 1);
      expect(pathToFileGap).toBeGreaterThan(0);
      expect(pathToFileGap).toBeLessThanOrEqual(6);
      expect(
        await headings.nth(1).evaluate((heading) => parseFloat(getComputedStyle(heading).marginTop))
      ).toBeGreaterThan(6);
      for (const heading of await headings.all()) {
        expect(
          await heading.evaluate((element) => element.scrollWidth <= element.clientWidth)
        ).toBe(true);
      }
      await inspector.screenshot({
        path: testInfo.outputPath(`git-headers-${width}.png`),
        animations: 'disabled'
      });
      for (const row of await titleRows.all()) {
        await row.evaluate((element) => {
          (element as HTMLElement).style.fontSize = '2em';
        });
        const rowHeight = (await row.boundingBox())!.height;
        expect(rowHeight).toBeGreaterThan(compactSize);
        expect(rowHeight).toBeGreaterThanOrEqual(
          (await row.locator('strong').boundingBox())!.height
        );
      }
    }
  });

  test(`Git Changes retry and local automatic batches in ${theme}`, async ({ page }) => {
    let reads = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseFetch: (() => void) | undefined;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const entries = Array.from({ length: 205 }, (_, index) => ({
      repositoryPath: '',
      repositoryName: 'root',
      source: 'ROOT',
      path: `file-${index}.ts`,
      state: 'UNSTAGED',
      change: 'MODIFIED',
      diffAvailable: true
    }));
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/changes')) {
        if (++reads === 1)
          await route.fulfill({
            status: 503,
            json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
          });
        else {
          await gate;
          await route.fulfill({
            json: {
              changes: entries,
              repositories: [
                {
                  repositoryPath: '',
                  repositoryName: 'root',
                  source: 'ROOT',
                  current: true,
                  status: 'DIRTY',
                  changes: entries
                }
              ]
            }
          });
        }
      } else if (path.endsWith('/git/fetch')) {
        await fetchGate;
        await route.fulfill({ json: { fetchFailed: false, updated: true } });
      } else await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector.evaluate((element) => {
      (element as HTMLElement).style.height = '360px';
    });
    await inspector.getByRole('tab', { name: 'Git Changes', exact: true }).click();
    const retry = inspector.locator('.changes-read-state button');
    await expect(retry).toHaveAttribute('aria-description', /NODE_OFFLINE/);
    await expect(inspector.locator('.current-changes .mar-empty')).toHaveCount(0);
    await expect(inspector.getByLabel('File operation feedback')).toHaveText('');
    await retry.click();
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    release?.();
    const list = inspector.locator('.change-list');
    await expect(list.locator('.change-path')).toHaveCount(100);
    expect(reads).toBe(2);
    releaseFetch?.();
    await expect.poll(() => reads).toBe(3);
    await expect(
      inspector.getByRole('button', { name: 'Refresh Git changes', exact: true })
    ).toBeEnabled();
    for (const count of [200, 205]) {
      await list.locator('.change-append-state').scrollIntoViewIfNeeded();
      await expect(list.locator('.change-path')).toHaveCount(count);
    }
    expect(reads).toBe(3);
    await expect(inspector.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  });

  test(`Content search uses neutral row feedback without losing match emphasis in ${theme}`, async ({
    page
  }, testInfo) => {
    const directory = 'src/a-very-long-parent-directory/with-another-nested-folder';
    const path = `${directory}/main.ts`;
    const longFileName = `${'long-file-name-'.repeat(12)}main.ts`;
    const longPath = `${directory}/${longFileName}`;
    await page.route('**/api/workspaces/workspace/**', (route) =>
      route.fulfill({
        json: route.request().url().includes('/content/search')
          ? {
              search: {
                matches: [
                  { path, line: 2, column: 7, preview: 'const needle = true;' },
                  { path: longPath, line: 3, column: 7, preview: 'const needle = false;' }
                ],
                truncated: false
              }
            }
          : { files: { entries: [], nextCursor: null } }
      })
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&content-search=1`);
      const inspector = page.getByRole('region', { name: 'Inspector fixture' });
      await inspector
        .locator('.workbench-aside-tabs button')
        .filter({ hasText: /^Search$/ })
        .click();
      const input = inspector.getByRole('textbox', { name: 'Search file contents', exact: true });
      await input.fill('needle');
      await input.press('Enter');
      const result = inspector.getByRole('button', { name: path, exact: true });
      const fileName = result.getByText('main.ts', { exact: true });
      const folder = result.getByText(directory, { exact: true });
      const line = result.locator('small');
      const preview = result.locator('code');
      await expect(fileName).toBeVisible();
      await expect(folder).toBeVisible();
      await expect(line).toHaveText('Line 2');
      await expect(inspector.getByRole('alert')).toHaveCount(0);
      await expect(result.locator('mark')).toHaveText('needle');
      const style = await result.evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        const color = (token: string) => {
          probe.style.color = `var(${token})`;
          return getComputedStyle(probe).color;
        };
        const resolved = {
          primary: color('--mar-text-primary'),
          hover: color('--mar-fill-row-hover'),
          focus: color('--mar-control-focus'),
          match: getComputedStyle(element.querySelector('mark')!).backgroundColor,
          meta: getComputedStyle(probe).getPropertyValue('--mar-font-size-meta').trim(),
          nano: getComputedStyle(probe).getPropertyValue('--mar-font-size-nano').trim()
        };
        probe.remove();
        return resolved;
      });
      await expect(fileName).toHaveCSS('font-size', width < 768 ? '11px' : style.meta);
      await expect(fileName).toHaveCSS('font-weight', '400');
      await expect(preview).toHaveCSS('font-size', width < 768 ? '11px' : style.meta);
      await expect(folder).toHaveCSS('font-size', width < 768 ? '10px' : style.nano);
      await expect(line).toHaveCSS('font-size', width < 768 ? '10px' : style.nano);
      expect((await preview.boundingBox())!.x).toBeCloseTo((await fileName.boundingBox())!.x);
      const longResult = inspector.getByRole('button', { name: longPath, exact: true });
      const longResultFolder = longResult.getByText(directory, { exact: true });
      expect((await longResultFolder.boundingBox())!.width).toBeGreaterThan(24);
      await result.hover();
      await expect(result).toHaveCSS('background-color', style.hover);
      await expect(result).toHaveCSS('color', style.primary);
      await expect(result.locator('mark')).toHaveCSS('background-color', style.match);
      await result.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(result).toBeFocused();
      await expect(result).toHaveCSS('outline-color', style.focus);
      await expect(result).toHaveCSS('outline-style', 'solid');
      await page.screenshot({ path: testInfo.outputPath(`content-search-${width}.png`) });
    }
  });

  for (const locale of ['en-US', 'zh-CN']) {
    for (const viewportWidth of [1280, 390]) {
      test(`Inspector tabs fit panel widths in ${theme} (${locale}) at ${viewportWidth}px`, async ({
        page
      }, testInfo) => {
        await page.setViewportSize({ width: viewportWidth, height: 900 });
        await page.route('**/api/terminals**', (route) =>
          route.fulfill({ json: { terminals: [] } })
        );
        await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&locale=${locale}`);
        const inspector = page.getByRole('region', { name: 'Inspector fixture' });
        const strip = inspector.getByRole('tablist');
        const tabs = strip.getByRole('tab');
        await expect(tabs).toHaveCount(4);
        // Aside uses the shared compact Tab token, including its mobile size.
        await expect(tabs.first()).toHaveCSS('font-size', viewportWidth < 768 ? '13px' : '12px');
        for (const width of viewportWidth >= 768 ? [341, 275] : [366, 320]) {
          await inspector.evaluate((element, width) => {
            (element as HTMLElement).style.width = `${width}px`;
          }, width);
          expect(
            await strip.evaluate((element) => element.scrollWidth <= element.clientWidth)
          ).toBe(true);
          const bounds = (await strip.boundingBox())!;
          for (const tab of await tabs.all()) {
            const tabBounds = (await tab.boundingBox())!;
            expect(tabBounds.x).toBeGreaterThanOrEqual(bounds.x);
            expect(tabBounds.x + tabBounds.width).toBeLessThanOrEqual(bounds.x + bounds.width);
          }
          const items = await strip.locator('.mar-tab-strip-item').evaluateAll((elements) =>
            elements.map((element) => {
              const bounds = element.getBoundingClientRect();
              return {
                left: bounds.left,
                right: bounds.right,
                bottom: bounds.bottom,
                border: parseFloat(getComputedStyle(element).borderLeftWidth)
              };
            })
          );
          for (let index = 1; index < items.length; index += 1) {
            expect(items[index]!.left).toBeCloseTo(
              items[index - 1]!.right - items[index]!.border,
              1
            );
            expect(items[index]!.bottom).toBeCloseTo(bounds.y + bounds.height, 1);
          }
        }
        await inspector.screenshot({ path: testInfo.outputPath('inspector-tabs.png') });
        await inspector.evaluate((element) => {
          (element as HTMLElement).style.width = '200px';
        });
        await expect(strip).toHaveCSS('overflow-x', 'auto');
        expect(await strip.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
          true
        );
        await tabs.last().scrollIntoViewIfNeeded();
        await tabs.last().click();
        await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
      });
    }
  }
}

function setFixtureWorkspaceConnection(page: Page, connected: boolean) {
  return page.evaluate((online) => {
    (
      window as typeof window & { setWorkspaceConnection: (connected: boolean) => void }
    ).setWorkspaceConnection(online);
  }, connected);
}

test('Desktop Workspace overflow hides and restores unread while the menu stays open', async ({
  page
}) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(
    `${fixture.url}workbench-style.html?locale=en-US&offline=1&unread=1&tab-overflow=1`
  );
  const offline = page.locator('.workspace-offline-placeholder');
  await expect(offline).toBeVisible();
  await setFixtureWorkspaceConnection(page, true);
  const tab = page.locator('.workspace-tab[data-tab-id="node:offline"]');
  const tabUnread = tab.locator('.workspace-tab-unread');
  await expect(tabUnread).toBeVisible();
  await page.getByRole('button', { name: 'All open workspaces', exact: true }).click();
  const item = page
    .getByRole('menuitem')
    .filter({ has: page.getByText('Workspace', { exact: true }) });
  const menuUnread = item.locator('.workspace-tab-unread');
  await expect(menuUnread).toBeVisible();

  await setFixtureWorkspaceConnection(page, false);
  await expect(offline).toBeVisible();
  await expect(item).toBeVisible();
  await expect(menuUnread).toHaveCount(0);
  await expect(tabUnread).toHaveCount(0);

  await setFixtureWorkspaceConnection(page, true);
  await expect(menuUnread).toBeVisible();
  await expect(tabUnread).toBeVisible();
});

for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`Workspace connection feedback is singular and restrictions stay neutral in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `${fixture.url}workbench-style.html?theme=${theme}&offline=1&network-offline=1&unread=1`
      );
      const offline = page.locator('.workspace-offline-placeholder');
      await expect(offline).toBeVisible();
      await expect(offline).toContainText('Offline. Waiting for reconnection.');
      const tab = page.locator('.workspace-tab[data-tab-id="node:offline"]');
      await expect(tab).toBeVisible();
      await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
      await expect(
        page.locator('.readonly-banner, .workspace-recovery-panel, .mar-message')
      ).toHaveCount(0);
      await offline.screenshot({ path: testInfo.outputPath('network-offline.png') });
      await setFixtureWorkspaceConnection(page, true);
      await expect(offline).toHaveCount(0);
      await expect(tab.locator('.workspace-tab-unread')).toBeVisible();
      await expect(page.locator('.workspace-recovery-panel')).toBeVisible();
      await expect(page.locator('.mar-message')).toHaveCount(0);

      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&offline=1&restriction=1`);
      const notice = page.locator('.readonly-banner');
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute('role', 'status');
      await expect(notice).toContainText('disabled');
      await expect(notice.locator('[data-mar-icon="info"]')).toBeVisible();
      await expect(notice).toHaveCSS('border-radius', width < 768 ? '8px' : '6px');
      const surface = (await page.locator('.session-layout').boundingBox())!;
      const box = (await notice.boundingBox())!;
      expect(box.x - surface.x).toBeGreaterThanOrEqual(8);
      expect(surface.x + surface.width - box.x - box.width).toBeGreaterThanOrEqual(8);
      await notice.screenshot({ path: testInfo.outputPath('workspace-restriction.png') });
    });

    test(`Workspace recovery stays compact and centered in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&workspace-recovery=1`);
      const panel = page.locator('.workspace-selection-panel');
      const failure = panel.locator('[role="status"]');
      const retry = panel.getByRole('button');
      await expect(failure).toBeVisible();
      await expect(panel.locator('.mar-ui-empty')).toHaveCount(0);
      await expect(retry).toHaveClass(/mar-ui-button--inline/);
      await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(retry).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
      await expect(retry).toHaveCSS('border-bottom-color', 'rgba(0, 0, 0, 0)');
      const outer = (await panel.boundingBox())!;
      const content = (await panel.locator('.workspace-recovery-state').boundingBox())!;
      expect(Math.abs(content.x + content.width / 2 - outer.x - outer.width / 2)).toBeLessThan(2);
      expect(Math.abs(content.y + content.height / 2 - outer.y - outer.height / 2)).toBeLessThan(2);
      const retryBounds = await retry.boundingBox();
      expect(retryBounds).not.toBeNull();
      await page.screenshot({ path: testInfo.outputPath('workspace-recovery.png') });
      await retry.click();
      const busyRetry = panel.getByRole('button', { name: 'Loading', exact: true });
      const ring = busyRetry.locator('.mar-read-loading-indicator');
      await expect(busyRetry).toBeFocused();
      await expect(busyRetry).toHaveAttribute('aria-busy', 'true');
      await expect(ring).toBeVisible();
      await expect.poll(() => busyRetry.boundingBox()).toEqual(retryBounds);
      const ringBounds = (await ring.boundingBox())!;
      expect(
        Math.abs(ringBounds.x + ringBounds.width / 2 - (retryBounds!.x + retryBounds!.width / 2))
      ).toBeLessThan(1);
      expect(
        Math.abs(ringBounds.y + ringBounds.height / 2 - (retryBounds!.y + retryBounds!.height / 2))
      ).toBeLessThan(1);
      await expect(failure).toBeHidden();
      await expect(panel.locator('.mar-busy-indicator')).toHaveCount(1);
      await expect(panel.locator('.mar-page-loading-state')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('workspace-recovery-retrying.png') });
      await page.keyboard.press('Enter');
      expect(
        await page.evaluate(() =>
          (
            window as typeof window & { failWorkspaceRecoveryRead: () => number }
          ).failWorkspaceRecoveryRead()
        )
      ).toBe(1);
      await expect(failure).toBeVisible();
      await expect(retry).toBeFocused();
      await expect(retry).not.toHaveAttribute('aria-busy', 'true');
    });

    test(`Offline Workspace uses a static disconnected icon in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/terminals**', (route) => route.fulfill({ json: { terminals: [] } }));
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&offline=1&unread=1`);
      const offline = page.locator('.workspace-offline-placeholder');
      await expect(offline).toBeVisible();
      const tab = page.locator('.workspace-tab[data-tab-id="node:offline"]');
      await expect(tab).toBeVisible();
      await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
      await expect(offline).toHaveAttribute('role', 'status');
      const offlineIcon = offline.locator('[data-mar-icon="connection-off"]');
      await expect(offlineIcon).toBeVisible();
      await expect(offlineIcon).toBeInViewport({ ratio: 1 });
      await expect(offline.locator('svg')).toHaveCount(1);
      await expect(offlineIcon).toHaveAttribute('aria-hidden', 'true');
      await expect(offlineIcon).toHaveCSS('animation-name', 'none');
      const geometry = await offlineIcon.evaluate((element) => {
        const bounds = (element as SVGSVGElement).getBBox();
        const viewportBounds = element.getBoundingClientRect();
        const hitTarget = document.elementFromPoint(
          viewportBounds.x + viewportBounds.width / 2,
          viewportBounds.y + viewportBounds.height / 2
        );
        const style = getComputedStyle(element);
        const stroke = parseFloat(style.strokeWidth);
        return {
          color: style.color,
          stroke: style.stroke,
          width: parseFloat(style.width),
          height: parseFloat(style.height),
          rootFontSize: parseFloat(getComputedStyle(document.documentElement).fontSize),
          min: Math.min(bounds.x, bounds.y) - stroke / 2,
          max: Math.max(bounds.x + bounds.width, bounds.y + bounds.height) + stroke / 2,
          unobscured: hitTarget === element || element.contains(hitTarget),
          pseudoContent: getComputedStyle(element, '::after').content
        };
      });
      const expectedSize = geometry.rootFontSize * (width < 768 ? 1.5 : 1.75);
      expect(geometry.width).toBeCloseTo(expectedSize, 1);
      expect(geometry.height).toBeCloseTo(expectedSize, 1);
      expect(geometry.stroke).toBe(geometry.color);
      expect(geometry.min).toBeGreaterThan(0);
      expect(geometry.max).toBeLessThan(24);
      expect(geometry.unobscured).toBe(true);
      expect(['none', 'normal']).toContain(geometry.pseudoContent);
      await offline.screenshot({ path: testInfo.outputPath('offline-connection-icon.png') });
      await setFixtureWorkspaceConnection(page, true);
      await expect(offline).toHaveCount(0);
      await expect(tab.locator('.workspace-tab-unread')).toBeVisible();
    });

    test(`Session row feedback stays immediate in ${theme} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/terminals**', (route) => route.fulfill({ json: { terminals: [] } }));
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}`);
      const sessions = page.getByRole('region', { name: 'Session fixture' });
      const selected = sessions.locator('.session-row.selected');
      const idle = sessions.locator('.session-row').filter({ hasText: 'idle' });
      await expect(selected).toHaveCSS('transition-duration', '0s');
      await expect(idle).toHaveCSS('transition-duration', '0s');
      const selectionColor = await selected.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      expect(selectionColor).not.toBe('rgba(0, 0, 0, 0)');
      await selected.hover();
      await expect(selected).toHaveCSS('background-color', selectionColor);
      await page.mouse.move(0, 0);
      await expect(idle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await idle.hover();
      const hoverColor = await idle.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      expect(hoverColor).not.toBe('rgba(0, 0, 0, 0)');
      expect(hoverColor).not.toBe(selectionColor);
      await page.mouse.move(0, 0);
      const link = idle.locator('.session-link');
      await page.keyboard.press('Tab');
      await link.focus();
      await expect(link).toBeFocused();
      expect(await link.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
      await expect(link).not.toHaveCSS('outline-style', 'none');
      expect(
        await link.evaluate((element) => parseFloat(getComputedStyle(element).outlineWidth))
      ).toBeGreaterThan(0);
      await expect(idle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await link.click();
      await expect(idle).toHaveClass(/selected/u);
      await expect(idle).toHaveCSS('background-color', selectionColor);
      await expect(sessions.locator('.mar-session-activity')).toHaveCount(1);
    });
  }
  for (const width of [768, 1280, 1440, 390]) {
    test(`Workbench controls preserve selection, spacing and scrolling in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      let terminalCount = 0;
      await page.route('**/api/terminals**', (route) =>
        route.fulfill({
          json:
            route.request().method() === 'POST'
              ? {
                  terminal: {
                    id: `terminal-${++terminalCount}`,
                    nodeId: 'node',
                    workspaceId: 'workspace',
                    profileId: 'bash',
                    state: 'RUNNING',
                    latestSequence: 0
                  }
                }
              : { terminals: [] }
        })
      );
      await page.goto(
        `${fixture.url}workbench-style.html?theme=${theme}${width === 768 ? '&multipleProfiles=1' : ''}`
      );
      const offline = page.locator('.workspace-offline-placeholder');
      await expect(offline).toBeVisible();
      const message = page.locator('.workspace-offline-message');
      expect((await message.boundingBox())!.width).toBeLessThanOrEqual(380);
      const outer = (await offline.boundingBox())!;
      const inner = (await message.boundingBox())!;
      expect(Math.abs(inner.y + inner.height / 2 - outer.y - outer.height / 2)).toBeLessThan(2);
      const tabs = page.getByRole('region', { name: 'Workspace tab fixture' }).getByRole('tab');
      await tabs.nth(1).click();
      await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
      const activeTab = page
        .getByRole('region', { name: 'Workspace tab fixture' })
        .locator('.workspace-tab.active');
      const selectionRadius = width < 768 ? '10px' : '8px';
      await expect(activeTab).toHaveCSS('border-radius', selectionRadius);
      await expect(activeTab).toHaveCSS('box-shadow', 'none');
      const selected = await activeTab.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      expect(selected).not.toBe('rgba(0, 0, 0, 0)');
      await page.locator('.workspace-group-toggle').click();
      const plain = page.getByRole('button', { name: 'plain', exact: true });
      const grouped = page.getByRole('button', { name: 'grouped', exact: true });
      for (const row of [
        page.locator('.tree-node-row').first(),
        plain.locator('..'),
        page.locator('.session-row').first()
      ]) {
        await row.hover();
        const rowBackground = await row.evaluate(
          (element) => getComputedStyle(element).backgroundColor
        );
        expect(rowBackground).not.toBe('rgba(0, 0, 0, 0)');
        const action = row.locator('.tree-more-button, .session-more-button');
        await action.hover();
        await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(row).toHaveCSS('background-color', rowBackground);
      }
      const indent = (await grouped.boundingBox())!.x - (await plain.boundingBox())!.x;
      expect(indent).toBeCloseTo(16, 0);
      const sessions = page.locator('.session-list');
      await expect(sessions.locator('.mar-session-activity')).toHaveCount(1);
      await expect(sessions.locator('.session-row.selected')).toHaveCSS(
        'border-radius',
        selectionRadius
      );
      await expect(sessions.locator('.session-row.selected')).toHaveCSS('box-shadow', 'none');
      const search = page.locator('.session-search-button');
      await search.click();
      await expect(page.getByLabel('Session action', { exact: true })).toHaveText('refresh');
      await page.getByLabel('Set fixture search').fill('review');
      await search.click();
      await expect(page.getByLabel('Session action', { exact: true })).toHaveText('search:review');
      await expect(search).toHaveAccessibleName(/search/iu);
      await page.getByRole('button', { name: 'Open directory picker' }).click();
      const picker = page.getByRole('dialog', { name: 'Register Workspace' });
      await expect(picker.locator('.workspace-picker-toolbar-actions button')).toHaveCount(3);
      for (const button of await picker.locator('.workspace-picker-toolbar-actions button').all()) {
        const bounds = (await button.boundingBox())!;
        expect(bounds.width).toBeGreaterThanOrEqual(28);
        expect(bounds.height).toBeCloseTo(width < 768 ? 32 : 30, 2);
        await expect(button.locator('svg')).toHaveCount(1);
      }
      const rowColors = await picker.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-text-primary)';
        element.append(probe);
        const style = getComputedStyle(probe);
        probe.style.backgroundColor = 'var(--mar-fill-row-hover)';
        const hover = style.backgroundColor;
        probe.style.backgroundColor = 'var(--mar-fill-selection)';
        const colors = { hover, selected: style.backgroundColor, color: style.color };
        probe.remove();
        return colors;
      });
      const transparent = 'rgba(0, 0, 0, 0)';
      expect(rowColors.hover).not.toBe(transparent);
      expect(rowColors.selected).not.toBe(transparent);
      const rows = picker.locator('.workspace-directory-list > li');
      const pendingRow = rows.filter({ hasText: 'new-workspace' });
      const directoryRow = rows.filter({
        has: page.getByRole('button', { name: 'example', exact: true })
      });
      const selectDirectory = directoryRow.getByRole('button', { name: 'example', exact: true });
      await selectDirectory.hover();
      await expect(directoryRow).toHaveCSS('background-color', rowColors.hover);
      await expect(selectDirectory).toHaveCSS('background-color', transparent);
      await directoryRow.getByRole('button', { name: 'Open example' }).hover();
      await expect(directoryRow).toHaveCSS('background-color', rowColors.hover);
      for (const [row, name, select] of [
        [pendingRow, 'Cancel new directory', undefined],
        [directoryRow, 'Open example', selectDirectory]
      ] as const) {
        await select?.click();
        const button = row.getByRole('button', { name });
        await button.hover();
        await expect(row).toHaveCSS('background-color', rowColors.selected);
        await expect(button).toHaveCSS('background-color', transparent);
        await expect(button).toHaveCSS('color', rowColors.color);
        await page.mouse.move(0, 0);
        await page.keyboard.press('Tab');
        await button.focus();
        await expect(button).toHaveCSS('background-color', transparent);
        await expect(button).toHaveCSS('outline-width', '2px');
      }
      await expect(pendingRow).toHaveCount(0);
      await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
      const strip = page.locator('.workbench-aside-tabs .mar-tab-strip');
      await expect(strip.getByRole('tab')).toHaveCount(4);
      expect(await strip.evaluate((element) => element.scrollWidth >= element.clientWidth)).toBe(
        true
      );
      expect((await strip.boundingBox())!.height).toBeGreaterThan(24);
      await expect(strip).toHaveCSS('overflow-x', 'auto');
      const terminal = page.getByRole('region', { name: 'Terminal fixture' });
      await expect(terminal.getByRole('heading', { name: 'Terminal', exact: true })).toBeVisible();
      await expect(terminal.locator('.admin-terminal')).toHaveCSS('border-top-width', '1px');
      await expect(terminal.getByRole('combobox')).toHaveCount(0);
      await terminal.getByRole('button', { name: 'Expand terminal', exact: true }).click();
      await terminal.locator('.terminal-tab-add').click();
      await expect(terminal.getByRole('tab', { name: 'Terminal 1', exact: true })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await expect(terminal.locator('.terminal-tab.active')).toHaveCSS(
        'border-radius',
        selectionRadius
      );
      await expect(terminal.locator('.terminal-tab.active')).toHaveCSS('box-shadow', 'none');
      const terminalSelection = await terminal
        .locator('.terminal-tab.active')
        .evaluate((element) => getComputedStyle(element).backgroundColor);
      const terminalClose = terminal.locator('.terminal-tab.active .terminal-tab-close');
      await terminalClose.hover();
      await expect(terminalClose).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(terminal.locator('.terminal-tab.active')).toHaveCSS(
        'background-color',
        terminalSelection
      );
      const add = terminal.locator('.terminal-tab-add');
      await add.hover();
      const hoverBackground = await add.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'var(--mar-action-hover-overlay)';
        element.append(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      });
      await expect(add).toHaveCSS('background-color', hoverBackground);
      await expect(add).toHaveCSS('border-radius', selectionRadius);
      await expect(terminal.locator('.admin-terminal-body')).toBeVisible();
      if (width >= 768) {
        const chrome = await terminal.evaluate((element) => {
          const bounds = (selector: string) =>
            element.querySelector(selector)!.getBoundingClientRect();
          const header = bounds('.admin-terminal-header');
          const tab = bounds('.terminal-tab.active');
          const title = bounds('h2');
          const actions = bounds('.admin-terminal-actions');
          return {
            height: bounds('.admin-terminal-body').top - header.top,
            tabHeight: tab.height,
            titleCenter: title.y + title.height / 2,
            tabCenter: tab.y + tab.height / 2,
            actionsCenter: actions.y + actions.height / 2,
            titleGap: tab.left - title.right,
            actionsGap: actions.left - bounds('.terminal-tabs').right
          };
        });
        expect(chrome.height).toBeLessThanOrEqual(36);
        expect(chrome.tabHeight).toBeGreaterThanOrEqual(26);
        expect(chrome.tabHeight).toBeLessThanOrEqual(28);
        expect(Math.abs(chrome.titleCenter - chrome.tabCenter)).toBeLessThan(1);
        expect(Math.abs(chrome.actionsCenter - chrome.tabCenter)).toBeLessThan(1);
        expect(chrome.titleGap).toBeGreaterThanOrEqual(6);
        expect(chrome.actionsGap).toBeGreaterThanOrEqual(6);
      }
      const background = await page.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-terminal-background)';
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(terminal.locator('.xterm-scrollable-element')).toHaveCSS(
        'background-color',
        background
      );
      await terminal.screenshot({ path: testInfo.outputPath('terminal.png') });
      await terminal.locator('.terminal-tab-add').click();
      await expect(terminal.getByRole('tab', { name: 'Terminal 2', exact: true })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      const firstTerminal = terminal.getByRole('tab', { name: 'Terminal 1', exact: true });
      await firstTerminal.focus();
      await page.keyboard.press('Enter');
      await expect(firstTerminal).toHaveAttribute('aria-selected', 'true');
      await terminal.getByRole('button', { name: 'Close terminal 2', exact: true }).click();
      await expect(terminal.getByRole('tab')).toHaveCount(1);
      if (width === 768) {
        for (let index = 0; index < 8; index += 1) {
          await terminal.locator('.terminal-tab-add').click();
        }
        const terminalTabs = terminal.locator('.terminal-tabs');
        expect(
          await terminalTabs.evaluate((element) => element.scrollWidth > element.clientWidth)
        ).toBe(true);
        await terminal.getByRole('tab').last().scrollIntoViewIfNeeded();
        const bounds = (await terminalTabs.boundingBox())!;
        const actions = (await terminal.locator('.admin-terminal-actions').boundingBox())!;
        expect(bounds.x + bounds.width).toBeLessThan(actions.x);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true
        );
        await terminal.evaluate((element: HTMLElement) => {
          element.style.width = 'calc(100vw - var(--mar-workbench-sidebar-total-width))';
        });
        const narrowTabs = (await terminalTabs.boundingBox())!;
        expect(narrowTabs.width).toBeGreaterThanOrEqual(120);
        const narrowTerminal = (await terminal.boundingBox())!;
        const narrowActions = (await terminal.locator('.admin-terminal-actions').boundingBox())!;
        expect(narrowActions.x + narrowActions.width).toBeLessThanOrEqual(
          narrowTerminal.x + narrowTerminal.width
        );
        const title = (await terminal.locator('h2').boundingBox())!;
        expect(narrowTabs.y).toBeGreaterThanOrEqual(title.y + title.height);
        expect(
          (await terminal.locator('.admin-terminal-header').boundingBox())!.height
        ).toBeLessThanOrEqual(76);
        await terminal.getByRole('tab').last().scrollIntoViewIfNeeded();
        await terminal.getByRole('tab').last().click();
        await expect(terminal.getByRole('tab').last()).toHaveAttribute('aria-selected', 'true');
        await terminal.locator('.terminal-tab.active .terminal-tab-close').click();
        await expect(terminal.getByRole('tab')).toHaveCount(8);
        await terminal.locator('.terminal-tab-add').click();
        await expect(terminal.getByRole('tab')).toHaveCount(9);
        await terminal.screenshot({ path: testInfo.outputPath('terminal-narrow.png') });
      }
      await terminal.getByRole('button', { name: 'Collapse terminal', exact: true }).click();
      await expect(terminal.getByRole('tab').first()).toBeHidden();
    });
  }
}

for (const theme of ['daylight', 'dark']) {
  test(`Files Watch and refresh share one visible loading feedback in ${theme}`, async ({
    page
  }, testInfo) => {
    let reads = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      if (new URL(route.request().url()).pathname.endsWith('/files') && ++reads === 1) await gate;
      await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&overlapping-watch=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    const watchStatus = inspector.locator('.watch-status [role="status"]');
    await expect(watchStatus).toContainText('Loading…');
    await expect(watchStatus).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(watchStatus).toHaveCSS('border-top-width', '0px');
    await expect(watchStatus).toHaveCSS('cursor', 'default');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const [statusBox, inspectorBox] = await Promise.all([
        watchStatus.boundingBox(),
        inspector.locator('.workbench-aside').boundingBox()
      ]);
      expect(statusBox!.width).toBeLessThan(inspectorBox!.width / 2);
      await inspector
        .locator('.workbench-aside')
        .screenshot({ path: testInfo.outputPath(`files-initial-${width}.png`) });
    }
    await page.setViewportSize({ width: 1280, height: 844 });
    await inspector.getByRole('button', { name: 'Refresh files', exact: true }).click();
    await expect.poll(() => reads).toBe(1);
    await expect(inspector.locator('.watch-status')).toHaveCount(1);
    await expect(inspector.locator('.watch-status [data-mar-icon="loading-action"]')).toHaveCount(
      1
    );
    await expect(
      inspector
        .getByRole('button', { name: 'Refresh files', exact: true })
        .locator('[data-mar-icon="loading-action"]')
    ).toHaveCount(0);
    release?.();
    await expect(inspector.locator('.watch-status')).toHaveCount(1);
  });

  test(`Files retry uses a muted busy state and retains focus in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let reads = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      if (new URL(route.request().url()).pathname.endsWith('/files')) {
        if (++reads === 1)
          return route.fulfill({
            status: 503,
            json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
          });
        await gate;
      }
      await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&file-root=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector.getByRole('button', { name: 'Refresh files', exact: true }).click();
    const retry = inspector.locator('button.files-read-retry');
    await expect(retry).toHaveClass(/failed/);
    await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(retry).toHaveCSS('border-top-width', '0px');
    await expect(retry).toHaveCSS('cursor', 'pointer');
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('files-failed.png') });
    await retry.focus();
    await retry.press('Enter');
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry).not.toHaveClass(/failed/);
    const filesLoadingIcon = retry.locator('[data-mar-icon="loading-action"]');
    const filesFeedbackFontSize = await retry.evaluate((el) => getComputedStyle(el).fontSize);
    await expect(filesLoadingIcon).toHaveCSS('width', filesFeedbackFontSize);
    await expect(filesLoadingIcon).toHaveCSS('height', filesFeedbackFontSize);
    await expect(retry.locator('.mar-inline-loading')).toHaveCSS('column-gap', '4px');
    const mutedColor = await page.locator('body').evaluate((body) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-text-secondary)';
      probe.style.position = 'fixed';
      probe.style.visibility = 'hidden';
      body.append(probe);
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value;
    });
    await expect(retry).toHaveCSS('color', mutedColor);
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('files-retrying.png') });
    release?.();
    await expect(retry).toHaveCount(0);
    await inspector.locator('.file-display-filter input').fill('unmatched-file');
    await expect(inspector.locator('.file-tree-empty')).toBeVisible();
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('files-empty.png') });
    await expect(retry).toHaveCount(0);
  });

  test(`Git History classifies branches and file changes in ${theme}`, async ({
    page
  }, testInfo) => {
    const parents = ['main', 'green', 'cyan', 'amber', 'neutral', 'red'];
    const commit = (hash: string, incoming: string[] = [], refs: string[] = []) => ({
      hash,
      parents: incoming,
      subject: hash === 'merge' ? 'Merge worktree branches' : `Update ${hash} worktree`,
      authorName: 'Author',
      authorEmail: 'a@example.test',
      committedAt: 1,
      refs
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/git/history')) {
        await route.fulfill({
          json: {
            commits: [
              commit('merge', parents, ['main']),
              ...parents.map((hash) => commit(hash, [], hash === 'green' ? ['origin/feature'] : []))
            ]
          }
        });
      } else if (path.includes('/git/commits/') && path.endsWith('/files')) {
        await route.fulfill({
          json: {
            files: [
              { path: 'src/added.ts', change: 'ADDED' },
              { path: 'src/modified.ts', change: 'MODIFIED' },
              { path: 'src/removed.ts', change: 'DELETED' }
            ]
          }
        });
      } else if (path.endsWith('/git/refs')) await route.fulfill({ json: { refs: [] } });
      else if (path.endsWith('/git/fetch')) await route.fulfill({ json: { fetchFailed: false } });
      else if (path.endsWith('/changes')) await route.fulfill({ json: { changes: [] } });
      else await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector.getByRole('tab', { name: 'Git History', exact: true }).click();
    const history = inspector.locator('.git-history');
    const merge = history
      .locator('.history-commit-row')
      .filter({ hasText: 'Merge worktree branches' });
    const green = merge.locator('path.history-graph-color-1');
    const greenStroke = theme === 'daylight' ? 'rgb(0, 107, 52)' : 'rgb(113, 228, 154)';
    await expect(green).toHaveCSS('stroke', greenStroke);
    const mainLane = merge.locator('path.history-graph-color-0');
    const branchRefs = history.locator('.history-ref');
    const blue = theme === 'daylight' ? 'rgb(39, 103, 173)' : 'rgb(82, 155, 238)';
    await expect(mainLane).toHaveCSS('stroke', blue);
    await expect(branchRefs).toHaveText(['main', 'origin/feature']);
    await expect(branchRefs.nth(0)).toHaveCSS('color', blue);
    await expect(branchRefs.nth(1)).toHaveCSS('color', blue);
    const refAppearance = () =>
      branchRefs.first().evaluate((element) => {
        const style = getComputedStyle(element);
        const row = element.closest('.history-commit-header')!;
        const ancestry: string[] = [];
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          ancestry.unshift(getComputedStyle(parent).backgroundColor);
        }
        const canvas = document.createElement('canvas').getContext('2d')!;
        const luminance = (...layers: string[]) => {
          canvas.clearRect(0, 0, 1, 1);
          for (const layer of layers) {
            canvas.fillStyle = layer;
            canvas.fillRect(0, 0, 1, 1);
          }
          const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
          const linear = (channel: number) => {
            const v = channel / 255;
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          };
          return 0.2126 * linear(r!) + 0.7152 * linear(g!) + 0.0722 * linear(b!);
        };
        const contrast = (a: number, b: number) =>
          (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const surface = luminance(...ancestry);
        const fill = luminance(...ancestry, style.backgroundColor);
        const hasOutline =
          style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0;
        const outline = luminance(...ancestry, style.backgroundColor, style.outlineColor);
        return {
          background: style.backgroundColor,
          outline: style.outlineColor,
          rowBackground: getComputedStyle(row).backgroundColor,
          textContrast: contrast(luminance(style.color), fill),
          fillContrast: contrast(fill, surface),
          boundaryContrast: hasOutline ? contrast(outline, surface) : 1
        };
      });
    const normalRef = await refAppearance();
    expect(normalRef.fillContrast).toBeGreaterThan(1.06);
    expect(normalRef.textContrast).toBeGreaterThanOrEqual(4.5);
    expect(normalRef.boundaryContrast).toBeGreaterThanOrEqual(1.5);
    await merge.hover();
    const hoveredRef = await refAppearance();
    expect(hoveredRef.rowBackground).not.toBe(normalRef.rowBackground);
    expect(hoveredRef.textContrast).toBeGreaterThanOrEqual(4.5);
    expect(hoveredRef.boundaryContrast).toBeGreaterThanOrEqual(1.5);
    const lanes = await merge
      .locator('path.history-graph-edge')
      .evaluateAll((paths) => paths.map((path) => getComputedStyle(path).stroke));
    expect(new Set(lanes).size).toBe(6);
    await merge.click();
    await history.getByRole('button', { name: 'src', exact: true }).click();
    const modified = history.locator('.history-file-status[data-file-change="MODIFIED"]');
    const warning = theme === 'daylight' ? 'rgb(133, 74, 0)' : 'rgb(248, 203, 114)';
    await expect(modified).toHaveCSS('color', warning);
    await page.mouse.move(0, 0);
    await history.screenshot({ path: testInfo.outputPath('git-branches-and-files.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(branchRefs.nth(1)).toBeVisible();
    const mobileRef = await refAppearance();
    expect(mobileRef.textContrast).toBeGreaterThanOrEqual(4.5);
    expect(mobileRef.boundaryContrast).toBeGreaterThanOrEqual(1.5);
    await history.screenshot({ path: testInfo.outputPath('git-branch-labels-mobile.png') });
    await page.locator('html').evaluate((root) => {
      root.style.setProperty('--mar-color-git-graph-main', '#9454c0');
      root.style.setProperty('--mar-ui-color-success-text', '#aabbcc');
    });
    await expect(mainLane).toHaveCSS('stroke', 'rgb(148, 84, 192)');
    await expect(branchRefs.nth(0)).toHaveCSS('color', 'rgb(148, 84, 192)');
    await expect(branchRefs.nth(1)).toHaveCSS('color', 'rgb(148, 84, 192)');
    const customRef = await refAppearance();
    expect(customRef.background).not.toBe(mobileRef.background);
    expect(customRef.outline).not.toBe(mobileRef.outline);
    await expect(green).toHaveCSS('stroke', greenStroke);
    await expect(history.locator('.history-file-status[data-file-change="ADDED"]')).toHaveCSS(
      'color',
      'rgb(170, 187, 204)'
    );
  });

  test(`Git History auto-append and in-place failures in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let historyReads = 0;
    let fileReads = 0;
    let releaseHistory: (() => void) | undefined;
    let releaseAppend!: () => void;
    let releaseFiles: (() => void) | undefined;
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    const filesGate = new Promise<void>((resolve) => {
      releaseFiles = resolve;
    });
    const appendGate = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    const commit = (hash: string) => ({
      hash,
      parents: [],
      subject: `subject ${hash}`,
      authorName: 'Author',
      authorEmail: 'a@example.test',
      committedAt: 1,
      refs: []
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/git/history')) {
        historyReads += 1;
        if (historyReads === 3) await appendGate;
        if (historyReads === 1 || historyReads === 3)
          await route.fulfill({
            status: 503,
            json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
          });
        else {
          if (historyReads === 2) await historyGate;
          await route.fulfill({
            json: {
              commits: [commit(historyReads === 2 ? 'first' : 'second')],
              nextCursor: historyReads === 2 ? 'cursor' : null
            }
          });
        }
      } else if (path.includes('/git/commits/') && path.endsWith('/files')) {
        if (++fileReads === 1)
          await route.fulfill({
            status: 503,
            json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
          });
        else {
          await filesGate;
          await route.fulfill({ json: { files: [{ path: 'src/main.ts', change: 'MODIFIED' }] } });
        }
      } else if (path.endsWith('/git/refs')) await route.fulfill({ json: { refs: [] } });
      else if (path.endsWith('/git/fetch')) await route.fulfill({ json: { fetchFailed: false } });
      else if (path.endsWith('/changes')) await route.fulfill({ json: { changes: [] } });
      else await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector.evaluate((element) => {
      (element as HTMLElement).style.height = '360px';
    });
    await inspector.getByRole('tab', { name: 'Git History', exact: true }).click();
    let retry = inspector.locator('button.history-load-more');
    await expect(retry).toHaveAttribute('aria-description', /NODE_OFFLINE/);
    await retry.click();
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    releaseHistory?.();
    await expect(inspector.locator('.history-list')).toContainText('subject first');
    await expect(inspector.locator(':scope .git-history > [role="status"]')).toHaveText('Loading…');
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('history-append-loading.png') });
    releaseAppend();
    await expect(retry).toBeVisible();
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('history-append-failed.png') });
    await page.waitForTimeout(150);
    expect(historyReads).toBe(3);
    await retry.click();
    await expect(inspector.locator('.history-list')).toContainText('subject second');
    expect(historyReads).toBe(4);
    await inspector.locator('.history-commit').filter({ hasText: 'subject first' }).click();
    retry = inspector.locator('.history-files button');
    await expect(retry).toHaveAttribute('aria-description', /NODE_OFFLINE/);
    await retry.click();
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry.locator('[data-mar-icon="loading-action"]')).toHaveCSS(
      'width',
      await retry.evaluate((el) => getComputedStyle(el).fontSize)
    );
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('history-commit-retrying.png') });
    releaseFiles?.();
    await expect(inspector.locator('.history-files')).toContainText('src');
    await expect(inspector.getByLabel('File operation feedback')).toHaveText('');
    expect(fileReads).toBe(2);
    await inspector
      .locator('.workbench-aside-tabs button')
      .filter({ hasText: /^Search$/ })
      .click();
    await page.waitForTimeout(150);
    expect(historyReads).toBe(4);
    expect(fileReads).toBe(2);
  });

  for (const operation of ['refresh', 'branch'] as const) {
    test(`History ${operation} failure preserves pending commit files in ${theme}`, async ({
      page
    }, testInfo) => {
      let historyReads = 0;
      let filesStarted = false;
      let releaseHistory!: () => void;
      const historyGate = new Promise<void>((resolve) => {
        releaseHistory = resolve;
      });
      let releaseFiles: (() => void) | undefined;
      const filesGate = new Promise<void>((resolve) => {
        releaseFiles = resolve;
      });
      await page.route('**/api/workspaces/workspace/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/git/history')) {
          if (++historyReads !== 2)
            await route.fulfill({
              json: {
                commits: [
                  {
                    hash: historyReads === 1 ? 'old' : 'new',
                    parents: [],
                    subject: historyReads === 1 ? 'old subject' : 'new subject',
                    authorName: 'Author',
                    authorEmail: 'a@example.test',
                    committedAt: 1,
                    refs: []
                  }
                ],
                nextCursor: null
              }
            });
          else {
            await historyGate;
            await route.fulfill({
              status: 503,
              json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
            });
          }
        } else if (path.includes('/git/commits/') && path.endsWith('/files')) {
          filesStarted = true;
          await filesGate;
          await route.fulfill({
            json: { files: [{ path: 'still-readable.txt', change: 'MODIFIED' }] }
          });
        } else if (path.endsWith('/git/refs'))
          await route.fulfill({
            json: {
              refs: ['develop', 'feature/compact-workbench-controls', 'next'].map((name) => ({
                name: `refs/heads/${name}`,
                kind: 'LOCAL',
                displayName: name,
                hash: 'a'.repeat(40),
                current: false
              }))
            }
          });
        else if (path.endsWith('/git/fetch')) await route.fulfill({ json: { fetchFailed: false } });
        else if (path.endsWith('/changes')) await route.fulfill({ json: { changes: [] } });
        else await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
      });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
      const inspector = page.getByRole('region', { name: 'Inspector fixture' });
      await inspector.getByRole('tab', { name: 'Git History', exact: true }).click();
      await inspector.locator('.history-commit-row').filter({ hasText: 'old subject' }).click();
      await expect.poll(() => filesStarted).toBe(true);
      const files = inspector.locator('.history-files');
      await expect(files.getByRole('status')).toContainText('Loading…');
      if (operation === 'refresh') {
        const refresh = inspector.getByRole('button', { name: 'Refresh Git history', exact: true });
        await refresh.click();
        await expect(refresh).toHaveAttribute('aria-busy', 'true');
      } else {
        const branch = inspector.getByRole('combobox', { name: 'Select Git branch' });
        await branch.click();
        const options = page.getByRole('listbox', { name: 'Select Git branch' });
        const next = options.getByRole('option', { name: 'next', exact: true });
        await options.screenshot({ path: testInfo.outputPath('git-branch-options.png') });
        await expect(branch).toHaveCSS('font-size', '13px');
        await expect(next).toHaveCSS('font-size', '13px');
        await next.click();
        await expect(inspector.locator('.git-history > .mar-region-status')).toHaveText('Loading…');
        await expect(inspector.locator('.git-history > .mar-region-status')).not.toHaveClass(
          /mar-region-status--center/
        );
      }
      await expect(files.getByRole('status')).toBeVisible();
      releaseHistory();
      await expect(inspector.locator('.history-load-more')).toContainText('Failed to load. Retry');
      await expect(files.getByRole('button', { name: 'Failed to load. Retry' })).toHaveCount(0);
      await expect(files.getByRole('status')).toContainText('Loading…');
      releaseFiles?.();
      await expect(files.getByRole('button', { name: 'still-readable.txt' })).toBeVisible();
      await expect(files.getByRole('button', { name: 'Failed to load. Retry' })).toHaveCount(0);
      await inspector.getByRole('button', { name: 'Failed to load. Retry', exact: true }).click();
      await expect(inspector.locator('.history-commit-row')).toContainText('new subject');
      await expect(files).toHaveCount(0);
      expect(historyReads).toBe(3);
    });
  }

  test(`Content search failures retry without duplicate notices in ${theme}`, async ({
    page
  }, testInfo) => {
    let searches = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      if (!route.request().url().includes('/content/search')) {
        await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
      } else if (++searches === 2) {
        await route.fulfill({
          status: 503,
          json: {
            error: { code: 'NODE_OFFLINE', message: 'Node unavailable', requestId: 'test-request' }
          }
        });
      } else {
        if (searches === 1) await initialGate;
        if (searches === 3) await gate;
        await route.fulfill({
          json: {
            search: {
              matches:
                searches === 4
                  ? []
                  : [{ path: 'src/main.ts', line: 2, column: 7, preview: 'const needle = true;' }],
              truncated: false
            }
          }
        });
      }
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&content-search=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    async function captureSearchState(name: string): Promise<void> {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await inspector
          .locator('.workbench-aside')
          .screenshot({ path: testInfo.outputPath(`search-${name}-${width}.png`) });
      }
      await page.setViewportSize({ width: 1280, height: 844 });
    }
    await inspector
      .locator('.workbench-aside-tabs button')
      .filter({ hasText: /^Search$/ })
      .click();
    const input = inspector.getByRole('textbox', { name: 'Search file contents', exact: true });
    await input.fill('needle');
    await input.press('Enter');
    const first = inspector.locator('.content-search-state.mar-region-status--center');
    await expect(first).toHaveText('Loading…');
    await expect(inspector.locator('[data-mar-icon="loading-action"]')).toHaveCount(1);
    await captureSearchState('initial');
    releaseInitial();
    await expect(inspector.locator('.content-search-results button')).toHaveCount(1);
    await input.press('Enter');
    const retry = inspector.locator('button.watch-status');
    await expect(retry).toBeVisible();
    await expect(retry).toHaveClass(/mar-ui-button--inline/);
    await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await retry.hover();
    await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(retry).toHaveAttribute('aria-description', /NODE_OFFLINE/);
    await expect(inspector.locator('.content-search-results button')).toHaveCount(1);
    await expect(inspector.getByLabel('File operation feedback')).toHaveText('');
    await expect(inspector.locator('.content-search-state')).toHaveCSS('padding-top', '8px');
    await captureSearchState('failed');
    await retry.click();
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry).not.toHaveClass(/failed/);
    await expect(inspector.locator('[data-mar-icon="loading-action"]')).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 844 });
    const searchFeedbackFontSize = await retry.evaluate((el) => getComputedStyle(el).fontSize);
    await expect(retry.locator('[data-mar-icon="loading-action"]')).toHaveCSS(
      'width',
      searchFeedbackFontSize
    );
    await expect(inspector.locator('.content-search-state')).toHaveCSS('padding-top', '8px');
    await captureSearchState('retrying');
    release?.();
    await expect(retry).toHaveCount(0);
    await expect(inspector.locator('.content-search-results button')).toHaveCount(1);
    expect(searches).toBe(3);
    await input.fill('not-found');
    await input.press('Enter');
    await expect(inspector.locator('.file-search-empty')).toBeVisible();
    await captureSearchState('empty');
  });
}
