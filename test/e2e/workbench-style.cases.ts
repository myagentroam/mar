import { fixture } from './support/workbench-style-fixture.js';
import { grantClipboardPermissions } from './support/clipboard.js';
import { expect, test, type Locator } from '@playwright/test';
import { conversationSnapshotSchema } from '../../packages/protocol/src/index.js';
import {
  makeConversation,
  makeConversationDirectoryPage
} from './support/conversation-directory-fixture.js';
import { json } from './support/web-console-api.js';
async function expectCompactRowAction(trailing: Locator, more: Locator) {
  await expect(more).toBeVisible();
  const content = (await trailing.boundingBox())!;
  const button = (await more.boundingBox())!;
  expect(button.width).toBeGreaterThanOrEqual(24);
  expect(button.height).toBeGreaterThanOrEqual(24);
  const gap = button.x - content.x - content.width;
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
    await expect(sidebar.getByRole('radiogroup')).toHaveCount(0);
    for (const control of [
      search,
      create,
      sidebar.locator('.session-search-button'),
      sidebar.locator('.workspace-more-button')
    ]) {
      await expect(control).toHaveCSS('height', width < 768 ? '32px' : '30px');
      await expect(control).toHaveCSS('border-radius', '8px');
    }
    await expect(search.getByRole('textbox')).toHaveCSS('font-size', '13px');
    await expect(create).toHaveCSS('font-size', '13px');
    const field = (await search.boundingBox())!;
    const action = (await create.boundingBox())!;
    expect(action.x).toBeCloseTo(field.x, 1);
    expect(action.width).toBeCloseTo(field.width, 1);
    expect(action.y - field.y - field.height).toBeCloseTo(8, 1);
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
    await expect(list.locator('.session-row').last()).toHaveCSS(
      'height',
      width < 768 ? '32px' : '30px'
    );
    for (const row of [tree.locator('.tree-node-row').first(), group, plain]) {
      await expect(row).toHaveCSS('height', width < 768 ? '30px' : '28px');
    }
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
      await expectCompactRowAction(session.locator('time'), more);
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
  test(`Hosted history keeps title and pin colors and shows activity on demand in ${theme} at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const [at, currentActivity, otherActivity] = await page.evaluate(
      () =>
        [
          new Date(2026, 0, 10, 9, 0, 0).getTime(),
          new Date(2026, 0, 12, 12, 34, 56).getTime(),
          new Date(2026, 0, 11, 10, 5, 3).getTime()
        ] as const
    );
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
      lastActivityAt: currentActivity,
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
      title: 'Other conversation',
      lastActivityAt: otherActivity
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
      (await page.evaluate(() => matchMedia('(pointer: coarse)').matches))
        ? '40px'
        : width < 768
          ? '32px'
          : '30px'
    );
    await expect(textbox).toHaveCSS('font-size', font);
    expect(await textbox.evaluate((el) => getComputedStyle(el, '::placeholder').fontSize)).toBe(
      font
    );
    const list = page.getByRole('region', { name: 'Chat history list', exact: true });
    const selected = list.getByRole('button', { name: 'Current conversation', exact: true });
    const idle = list.getByRole('button', { name: 'Other conversation', exact: true });
    await expect(selected).toHaveAttribute('aria-current', 'page');
    await expect(list.locator('article').first()).toHaveCSS(
      'height',
      width < 768 ? '32px' : '30px'
    );
    await expect(selected.getByText('Current conversation', { exact: true })).toBeVisible();
    await expect(idle.getByText('Other conversation', { exact: true })).toBeVisible();
    await selected.focus();
    await expectCompactRowAction(
      selected.locator('.history-title-row'),
      selected.locator('..').locator('.history-more-button')
    );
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
    await expect(page.getByRole('tooltip')).toHaveText(
      'Current conversation · Last activity: 2026-01-12 12:34:56'
    );
    await page.keyboard.press('Escape');
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await expect(selected).toBeFocused();
    await selected.blur();
    const { primary, secondary, fontSize } = await sessionListColors(list);
    for (const [row, title, color] of [
      [selected, 'Current conversation', primary],
      [idle, 'Other conversation', secondary]
    ] as const) {
      const rowTitle = row.getByText(title, { exact: true });
      await expect(rowTitle).toHaveCSS('color', color);
      await expect(rowTitle).toHaveCSS('font-size', fontSize);
      await expect(rowTitle).toHaveCSS('font-weight', '400');
      await expect(row.getByRole('img', { name: 'Pinned', exact: true })).toHaveCSS('color', color);
      await expect(row.locator('time')).toHaveCount(0);
      await expect(row).toHaveText(title);
    }
    if (width >= 768) {
      await idle.locator('strong').hover();
      await expect(page.getByRole('tooltip')).toHaveText(
        'Other conversation · Last activity: 2026-01-11 10:05:03'
      );
      await idle.click({ button: 'right', position: { x: 32, y: 10 } });
      const menu = page.getByRole('menu');
      await expect(menu).toBeVisible();
      await expect(menu).not.toContainText('Last activity:');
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
