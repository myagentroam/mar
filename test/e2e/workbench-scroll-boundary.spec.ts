import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { encodeTerminalMessage } from '../../packages/protocol/src/index.js';
import { writeTerminalRecord } from '../../packages/protocol/src/terminal-stream.js';
import {
  decodeNodeStreamFrame,
  encodeNodeRelayHandshake,
  encodeNodeStreamFrame
} from '../../packages/protocol/src/node-stream-wire.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import { json, mockConsoleApi } from './support/web-console-api.js';

// @test-covers packages/web-core/src/styles.css
// @test-covers packages/web-core/src/service/workbench-tabs.ts
// @test-covers packages/web-core/src/view/LoginPage.vue
// @test-covers packages/web-core/src/view/workbench/notes/WorkbenchNotes.vue
// @test-covers packages/web-core/src/view/workbench/WorkbenchPage.vue
// @test-covers packages/web-core/src/view/workbench/WorkbenchSurface.vue
// @test-covers packages/web-core/src/view/workbench/WorkbenchSidebarPanel.vue
// @test-covers packages/web-core/src/view/conversation/ConversationScroll.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceSessionList.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceFileTree.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceGitChanges.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceGitHistory.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceTabs.vue
// @test-covers packages/web-core/src/view/workbench/WorkbenchNavigation.vue
// @test-covers packages/web-core/src/view/terminal/TerminalTabView.vue
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/new-session-group.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

for (const { width, theme } of [
  { width: 1280, theme: 'dark' },
  { width: 1280, theme: 'daylight' },
  { width: 390, theme: 'dark' },
  { width: 390, theme: 'daylight' }
]) {
  test(`Workbench inbox leads navigation at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    const mobile = width < 768;
    await page.setViewportSize({ width, height: 640 });
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.route('**/api/auth/me', (route) =>
      json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
    );
    await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
    await page.route('**/api/notifications', (route) => {
      const now = Date.now();
      return json(route, {
        notifications: [
          {
            id: 'finished-run',
            kind: 'run',
            title: '工作区任务已完成',
            message: '检查结果',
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
          }
        ]
      });
    });
    await page.goto(`${fixture.url}new-session-group.html`);
    const rail = page.locator('.activity-rail');
    const navigation = rail.getByRole('navigation', { name: '主导航', exact: true });
    const inbox = navigation.getByRole('button', { name: '会话与通知', exact: true });
    const work = mobile
      ? page.getByTestId('workbench-brand').getByRole('button')
      : navigation.getByRole('button', { name: '工作', exact: true });
    const dividers = navigation.locator('.activity-rail-divider');
    await expect(navigation.getByRole('button').first()).toHaveAccessibleName('会话与通知');
    const root = page.locator('html');
    if (theme === 'dark') await expect(root).toHaveAttribute('data-theme', 'dark');
    else await expect(root).not.toHaveAttribute('data-theme', 'dark');
    if (mobile) await expect(work).toHaveText('工作');
    else await expect(work).toHaveAttribute('aria-current', 'page');
    await expect(inbox).toHaveAttribute('aria-expanded', 'false');
    await expect(inbox.locator('.activity-entry-count')).toHaveText('1');
    await expect(inbox).toBeInViewport({ ratio: 1 });
    const inboxBox = (await inbox.boundingBox())!;
    const workBox = (await work.boundingBox())!;
    const automation = navigation.getByRole('button', { name: '自动化', exact: true });
    const conversations = navigation.getByRole('button', { name: '对话', exact: true });
    if (mobile) {
      await expect(dividers).toHaveCount(0);
      await expect(navigation.getByRole('button')).toHaveCount(1);
      const notes = rail.getByRole('button', { name: '便签', exact: true });
      await expect(notes).toBeInViewport({ ratio: 1 });
      const notesBox = (await notes.boundingBox())!;
      expect(notesBox.x).toBeGreaterThan(workBox.x + workBox.width);
      expect(inboxBox.x).toBeGreaterThan(notesBox.x + notesBox.width);
      expect(inboxBox.x - notesBox.x - notesBox.width).toBeLessThanOrEqual(10);
      await page.screenshot({
        path: testInfo.outputPath('idle-' + theme + '.png'),
        animations: 'disabled',
        clip: { x: 0, y: 0, width, height: 100 }
      });
      await work.click();
      await expect(page.getByRole('menuitemradio')).toHaveText(['工作', '自动化', '管理', '设置']);
      await page.screenshot({
        path: testInfo.outputPath('mode-' + theme + '.png'),
        animations: 'disabled',
        clip: { x: 0, y: 0, width, height: 402 }
      });
      await page.getByRole('menuitemradio', { name: '工作' }).click();
      await page.getByRole('radio', { name: '对话', exact: true }).check();
      await expect(work).toHaveText('工作');
      await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
      const files = page.locator('.chat-main-title [aria-controls="conversation-aside"]');
      await expect(files).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath('chat-' + theme + '.png'),
        animations: 'disabled',
        clip: { x: 0, y: 0, width, height: 150 }
      });
      await files.click();
      await expect(files).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('#conversation-aside')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(files).toHaveAttribute('aria-expanded', 'false');
      expect(Math.abs(inboxBox.y - workBox.y)).toBeLessThanOrEqual(1);
    } else {
      const automationBox = (await automation.boundingBox())!;
      await expect(dividers).toHaveCount(1);
      const line = (await dividers.boundingBox())!;
      await expect(conversations).toHaveCount(0);
      expect(workBox.y).toBeLessThan(automationBox.y);
      expect(line.height).toBe(1);
      expect(line.width).toBeLessThan(inboxBox.width);
      expect(line.x + line.width / 2).toBeCloseTo(inboxBox.x + inboxBox.width / 2, 0);
      const gapAbove = line.y - (inboxBox.y + inboxBox.height);
      const gapBelow = workBox.y - (line.y + line.height);
      expect(gapAbove).toBeGreaterThan(0);
      expect(gapBelow - gapAbove).toBeCloseTo(3, 0);
    }
    await page.screenshot({
      path: testInfo.outputPath(mobile ? `mobile-menu-${theme}.png` : `inbox-desktop-${theme}.png`),
      clip: { x: 0, y: 0, width: mobile ? width : 540, height: mobile ? 132 : 630 }
    });
    await inbox.click();
    await expect(page.getByRole('tab', { name: '通知', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    if (mobile) await expect(work).toHaveText('工作');
    else await expect(work).toHaveAttribute('aria-current', 'page');
    await inbox.click();
    await expect(inbox).toHaveAttribute('aria-expanded', 'false');
  });
}

test('Chat resizes the shared desktop sidebar by dragging and keyboard', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto(fixture.url + 'new-session-group.html');
  await page.getByRole('radio', { name: '对话', exact: true }).check();
  const history = page.locator('#conversation-pane-history');
  const handle = page.locator('.workbench-sidebar-resize');
  await expect(handle).toHaveAttribute('aria-controls', 'workbench-secondary-sidebar');
  await expect(history).toBeVisible();
  const sidebar = page.locator('#workbench-secondary-sidebar');
  const surface = page.locator('.console-shell > .workbench');
  const before = (await sidebar.boundingBox())!;
  const grip = (await handle.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + 100);
  await page.mouse.down();
  // Both edges must track the pointer without easing, then animate normally again.
  await expect(sidebar).toHaveCSS('transition-property', 'none');
  await expect(surface).toHaveCSS('transition-property', 'none');
  await page.mouse.move(grip.x + grip.width / 2 + 42, grip.y + 100, { steps: 5 });
  await expect
    .poll(async () => (await sidebar.boundingBox())?.width)
    .toBeCloseTo(before.width + 42, 0);
  await page.mouse.up();
  await expect(sidebar).toHaveCSS('transition-property', /\bwidth\b/);
  await expect(surface).toHaveCSS('transition-property', 'margin-left');
  await handle.press('ArrowLeft');
  await expect
    .poll(async () => (await sidebar.boundingBox())?.width)
    .toBeCloseTo(before.width + 32, 0);
  const toggle = page.locator('.workbench-header .workbench-tree-toggle');
  await toggle.click();
  await expect(handle).toBeHidden();
  await toggle.click();
  await page.locator('.activity-rail').getByRole('button', { name: '工作', exact: true }).click();
  await expect(handle).toHaveAttribute('aria-controls', 'workbench-secondary-sidebar');
  await expect
    .poll(async () => (await sidebar.boundingBox())?.width)
    .toBeCloseTo(before.width + 32, 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(handle).toHaveCount(0);
});

test('Directory search refreshes loaded workspaces without losing the search', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  const tree = page.locator('.workspace-tree');
  const input = tree.getByRole('textbox', { name: '搜索节点和工作区' });
  const refresh = tree.getByRole('button', { name: '刷新节点和工作区' });
  await tree.getByRole('button', { name: /node-1/ }).click();
  await expect(tree.getByRole('button', { name: 'project' })).toBeVisible();
  await refresh.hover();
  await expect(refresh).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.screenshot({ path: testInfo.outputPath('workspace-search.png') });
  await input.fill('示例');
  await expect(tree.getByText('没有匹配的节点或工作区。')).toBeVisible();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/workspaces?nodeId=*', async (route) => {
    await gate;
    await route.fallback();
  });
  const nodes = page.waitForResponse('**/api/nodes');
  try {
    await refresh.click();
    await nodes;
    await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
  } finally {
    release();
  }
  await expect(refresh).toBeEnabled();
  await expect(input).toHaveValue('示例');
  await page.mouse.move(700, 300);
  await page.screenshot({ path: testInfo.outputPath('workspace-empty.png') });
  await tree.getByRole('radio', { name: '对话', exact: true }).check();
  const chat = tree.getByRole('textbox', { name: '搜索对话标题' });
  await tree.getByRole('button', { name: '刷新对话历史' }).hover();
  await page.screenshot({ path: testInfo.outputPath('chat-search.png') });
  await chat.click();
  await page.mouse.move(700, 300);
  const searches: string[] = [];
  await page.route('**/api/conversations?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const query = params.get('query');
    if (!query) return route.fallback();
    searches.push(query);
    if (query === '示例') return json(route, makeConversationDirectoryPage([]));
    if (searches.length === 2 || searches.length === 5)
      return route.fulfill({ status: 503, json: { code: 'INTERNAL_ERROR' } });
    const next = params.get('cursor') === 'more';
    const item = {
      nodeId: 'node-1',
      id: next ? 'older' : 'archive',
      projectId: 'archived',
      templateId: 'template',
      templateName: 'Assistant',
      titleSource: 'CUSTOM' as const,
      title: next ? '设备巡检记录' : '设备巡检报告',
      pinnedAt: null,
      createdAt: Date.now() - (next ? 3600000 : 300000),
      updatedAt: Date.now() - (next ? 3600000 : 300000),
      lastActivityAt: Date.now() - (next ? 3600000 : 300000)
    };
    return json(route, {
      ...makeConversationDirectoryPage([item], next ? null : 'more'),
      projects: [{ id: 'archived', name: '巡检项目', createdAt: 1, pinnedAt: null }]
    });
  });
  await chat.fill('示例');
  await expect(tree.getByText('没有匹配的对话。')).toBeVisible();
  await page.mouse.move(700, 300);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('chat-empty.png') });
  await chat.fill('巡检');
  await tree.locator('.mar-list-append-state button').click();
  await expect(tree.getByText('设备巡检记录', { exact: true })).toBeVisible();
  await expect(tree.getByText('设备巡检报告', { exact: true })).toBeVisible();
  await expect(tree.getByText('巡检项目', { exact: true })).toBeVisible();
  expect(searches).toEqual(['示例', '巡检', '巡检', '巡检']);
  await page.screenshot({ path: testInfo.outputPath('chat-result.png') });
  await tree.getByRole('button', { name: '刷新对话历史' }).click();
  const retry = tree.locator('.mar-list-append-state button');
  await expect(retry).toBeVisible();
  await expect(tree.getByText('设备巡检记录', { exact: true })).toBeVisible();
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect.poll(() => searches.length).toBe(7);
  await chat.clear();
  await expect(tree.getByText('巡检项目', { exact: true })).toHaveCount(0);
});

test('Desktop mixed tabs keep the directory chosen in the sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.goto(fixture.url + 'new-session-group.html');
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project' }).click();
  const chats = tree.getByRole('radio', { name: '对话', exact: true });
  const workspaces = tree.getByRole('radio', { name: '工作区', exact: true });
  await chats.check();
  await tree.getByRole('button', { name: '新建对话', exact: true }).click();
  const workspace = page.locator('.workspace-tab[data-type=workspace] [role=tab]');
  const draft = page.locator('.workspace-tab[data-type=chat] [role=tab]');
  await expect(draft).toBeVisible();
  await workspace.click();
  await expect(workspace).toHaveAttribute('aria-selected', 'true');
  await expect(chats).toBeChecked();
  await workspaces.check();
  await draft.click();
  await expect(draft).toHaveAttribute('aria-selected', 'true');
  const rail = page.locator('.activity-rail');
  const returnFromSettings = async () => {
    await rail.getByRole('button', { name: '设置', exact: true }).click();
    await expect(page).toHaveURL(/view=settings/);
    await rail.getByRole('button', { name: '工作', exact: true }).click();
  };
  await returnFromSettings();
  await expect(draft).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/view=conversations/);
  await expect(workspaces).toBeChecked();
  await expect(tree.getByRole('button', { name: 'project' })).toBeVisible();
  await workspace.click();
  await returnFromSettings();
  await expect(workspace).toHaveAttribute('aria-selected', 'true');
});

test('Mobile mixed tabs keep their height when switching to a tall conversation', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  await page.locator('.workbench-header .workbench-tree-toggle').click();
  const resources = page.locator('.workspace-tree');
  await resources.getByRole('button', { name: /node-1/ }).click();
  await resources.getByRole('button', { name: 'project' }).click();
  const strip = page.locator('.workspace-tab-strip-body');
  await strip.locator('.workbench-tree-toggle').click();
  await page.getByRole('radio', { name: '对话', exact: true }).check();
  await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
  const chat = strip.locator('[data-type=chat] [role=tab]');
  const workspace = strip.locator('[data-type=workspace] [role=tab]');
  await expect(chat).toBeVisible();
  // Model an intrinsically tall transcript without relying on a specific message fixture.
  await page.addStyleTag({
    content: '.conversation-main::before { content: ""; flex: none; height: 1800px; }'
  });
  const geometry = () =>
    strip.evaluate((el) => [
      el.clientHeight,
      el.querySelector('.active')!.clientHeight,
      el.getBoundingClientRect().bottom
    ]);
  await workspace.click();
  await expect(workspace).toHaveAttribute('aria-selected', 'true');
  const baseline = await geometry();
  await chat.click();
  await expect(chat).toHaveAttribute('aria-selected', 'true');
  expect(await geometry()).toEqual(baseline);
  const brand = page.getByTestId('workbench-brand').getByRole('button');
  await brand.click();
  await page.getByRole('menuitemradio', { name: '设置' }).click();
  await expect(page).toHaveURL(/view=settings/);
  await brand.click();
  await page.getByRole('menuitemradio', { name: '工作' }).click();
  await expect(chat).toHaveAttribute('aria-selected', 'true');
  await workspace.click();
  await expect(workspace).toHaveAttribute('aria-selected', 'true');
  expect(await geometry()).toEqual(baseline);
  await strip.locator('.workbench-tree-toggle').click();
  await expect(page.getByRole('radio', { name: '对话', exact: true })).toBeChecked();
  await expect(page.locator('#conversation-pane-history')).toBeVisible();
});

test('Workspace directory after a chat reload shows confirmed nodes without leaving chat', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  await page.getByRole('radio', { name: '对话', exact: true }).check();
  await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
  await expect(page).toHaveURL(/view=conversations/);
  await expect(page.locator('.conversation-draft')).toBeVisible();
  await page.reload();
  await expect(page.locator('.conversation-workspace')).toBeVisible();
  await expect(page.getByRole('radio', { name: '对话', exact: true })).toBeChecked();
  await page.getByRole('radio', { name: '工作区', exact: true }).check();
  const tree = page.locator('.workspace-tree');
  const node = tree.getByRole('button', { name: /node-1/ });
  await expect(node).toBeVisible();
  await expect(page).toHaveURL(/view=conversations/);
  await node.click();
  await tree.getByRole('button', { name: 'project' }).click();
  await expect(page.locator('.workspace-tab[data-type=workspace].active')).toBeVisible();
});

test('Mobile chat directory follows a delayed Node inventory without another request', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  await page.route('**/api/nodes', async (route) => {
    reads++;
    await gate;
    await route.fallback();
  });
  try {
    await page.goto(`${fixture.url}new-session-group.html?view=conversations`);
    await expect(page.locator('.conversation-workspace')).toBeVisible();
    await page.locator('.workbench-tree-toggle:visible').first().click();
    await page.getByRole('radio', { name: '工作区', exact: true }).check();
    await expect(page.getByText('正在读取节点…', { exact: true })).toBeVisible();
  } finally {
    release();
  }
  await expect(
    page.locator('.workspace-tree').getByRole('button', { name: /node-1/ })
  ).toBeVisible();
  await expect(page).toHaveURL(/view=conversations/);
  expect(reads).toBe(1);
});

test('Workbench restores the last mode per account across mobile and desktop', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let userId = 1;
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId, username: 'admin', isAdmin: true })
  );
  const home = fixture.url + 'new-session-group.html';
  const brand = page.getByTestId('workbench-brand').getByRole('button');
  const rail = page.locator('.activity-rail');
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(home);
  await expect(brand).toHaveText('工作');
  await brand.click();
  await page.getByRole('menuitemradio', { name: '工作' }).click();
  await page.getByRole('radio', { name: '对话' }).check();
  await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
  await expect(brand).toHaveText('工作');
  await brand.click();
  await page.getByRole('menuitemradio', { name: '设置' }).click();
  await expect(page).toHaveURL(/view=settings/);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(home);
  await expect(rail.getByRole('button', { name: '工作', exact: true })).toHaveAttribute(
    'aria-current',
    'page'
  );
  await page.goto(`${home}?view=settings`);
  await expect(rail.getByRole('button', { name: '设置', exact: true })).toHaveAttribute(
    'aria-current',
    'page'
  );
  await rail.getByRole('button', { name: '工作', exact: true }).click();
  await expect(page).toHaveURL(/view=conversations/);
  await expect(page.getByRole('radio', { name: '对话', exact: true })).toBeChecked();
  userId = 2;
  await page.goto(home);
  const work = rail.getByRole('button', { name: '工作', exact: true });
  await expect(work).toHaveAttribute('aria-current', 'page');
  userId = 1;
  await page.goto(home);
  await expect(page).toHaveURL(/view=conversations/);
  await page.locator('[data-tab-id=chat] .tab-close').click();
  await expect(page).toHaveURL(home);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(home);
  await expect(brand).toHaveText('工作');
});

test('Returning from Settings records the latest mode across two tabs', async ({
  page,
  context
}) => {
  const other = await context.newPage();
  const home = fixture.url + 'new-session-group.html';
  for (const tab of [page, other]) {
    await tab.setViewportSize({ width: 1280, height: 800 });
    await mockConsoleApi(tab, 'MANAGED', ['history.read', 'turn.start'], []);
    await tab.route('**/api/auth/me', (route) =>
      json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
    );
  }
  const button = (tab: Page, name: string) =>
    tab.locator('.activity-rail').getByRole('button', { name, exact: true });
  await page.goto(home);
  await page.getByRole('radio', { name: '对话' }).check();
  await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
  await expect(page).toHaveURL(/view=conversations/);
  await other.goto(home);
  await expect(other).toHaveURL(/view=conversations/);
  await button(page, '设置').click();
  await expect(page).toHaveURL(/view=settings/);
  await other.locator('[data-tab-id=chat] .tab-close').click();
  await expect(other).toHaveURL(home);
  await button(page, '工作').click();
  await expect(page.locator('[data-tab-id=chat] [role=tab]')).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(page).toHaveURL(/view=conversations/);
  await other.reload();
  await expect(other.getByRole('radio', { name: '对话' })).toBeChecked();
  await expect(button(other, '工作')).toHaveAttribute('aria-current', 'page');
});

test('Workbench mobile navigation reaches Settings without horizontal scrolling', async ({
  page
}) => {
  await page.setViewportSize({ width: 280, height: 640 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  const navigation = page.getByRole('navigation', { name: '主导航', exact: true });
  const inbox = navigation.getByRole('button', { name: '会话与通知', exact: true });
  const work = page.getByTestId('workbench-brand').getByRole('button');
  await expect(work).toHaveText('工作');
  await expect(inbox).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.activity-rail-notes button')).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(280);
  await work.click();
  const settings = page.getByRole('menuitemradio', { name: '设置' });
  await expect(settings).toBeInViewport({ ratio: 1 });
  await settings.click();
  await expect(work).toHaveText('设置');
  await expect(page.locator('.workbench-header .breadcrumb')).toHaveCSS('font-size', '14px');
  await expect(page.getByRole('heading', { name: '账户安全', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(280);
});

for (const width of [1440, 390]) {
  test(`Aside Files, Search and Git content share a leading edge at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.route('**/api/auth/me', (route) =>
      json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
    );
    await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
      json(route, {
        changes: [],
        repositories: [
          {
            repositoryPath: '',
            repositoryName: 'project',
            source: 'ROOT',
            current: true,
            changes: []
          }
        ]
      })
    );
    await page.route(/\/api\/workspaces\/workspace-1\/git\/refs(?:\?.*)?$/, (route) =>
      json(route, { refs: [] })
    );
    await page.route(/\/api\/workspaces\/workspace-1\/git\/history(?:\?.*)?$/, (route) =>
      json(route, { commits: [], nextCursor: null })
    );
    await page.goto(`${fixture.url}new-session-group.html`);
    const resources = page.locator('.workspace-tree');
    if (width < 768) {
      await page.locator('.workbench-header .workbench-tree-toggle').click();
    }
    await resources.getByRole('button', { name: /node-1/ }).click();
    await resources.getByRole('button', { name: 'project' }).click();
    if (width < 768) {
      const toggle = page.locator('.workspace-tab-strip-body .workbench-tree-toggle');
      await expect(toggle).toBeVisible();
      await expect(resources).toBeHidden();
      await page.screenshot({
        path: test.info().outputPath('work-tabs.png'),
        animations: 'disabled',
        clip: { x: 0, y: 0, width, height: 170 }
      });
      await toggle.click();
      await expect(resources).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(resources).toBeHidden();
      await page.getByRole('button', { name: /Open auxiliary workspace|打开辅助工作面/ }).click();
    }

    const aside = page.locator('.workspace-aside');
    const leadingEdges: number[] = [];
    for (const [name, selector] of [
      [/^(Files|文件)$/, '.file-display-filter'],
      [/^(Search|搜索)$/, '.content-search-toolbar form'],
      [/^Git (Changes|变更)$/, '.repository-title-row strong'],
      [/^Git (History|历史)$/, '.history-toolbar .mar-ui-select:first-child']
    ] as const) {
      await aside.getByRole('tab', { name }).click();
      const content = aside.getByRole('tabpanel').locator(selector);
      await expect(content).toBeVisible();
      leadingEdges.push((await content.boundingBox())!.x);
    }
    expect(leadingEdges).toEqual(leadingEdges.map(() => leadingEdges[0]));
  });
}

test('Narrow desktop keeps the reading column usable beside the session list', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 768, height: 900 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  const resources = page.locator('.workspace-tree');
  await resources.getByRole('button', { name: /node-1/ }).click();
  await resources.getByRole('button', { name: 'project' }).click();
  const sessions = page.locator('.conversation-sidebar');
  await sessions.locator('.session-link').first().click();
  const main = page.locator('.workspace-grid > .conversation-panel');
  const reply = main.locator('.assistant_message .agent-markdown').first();
  await expect(reply).toBeVisible();
  const readingWidth = () => reply.evaluate((element) => element.clientWidth);
  // Keep room for a line of CJK text as well as status and copy controls in nested rows.
  await expect.poll(readingWidth).toBeGreaterThanOrEqual(240);
  await expect(resources).toBeVisible();
  const create = sessions.locator('.new-session-button');
  await expect(create).toBeInViewport({ ratio: 1 });
  const label = create.locator('.mar-ui-button__label');
  await expect(label).toBeVisible();
  expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const field = (await sessions.locator('.session-search .mar-ui-input').boundingBox())!;
  expect((await create.boundingBox())!.width).toBeCloseTo(field.width, 1);
  const compactWidth = (await sessions.boundingBox())!.width;
  const aside = page.locator('.workspace-aside');
  await expect(aside).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(aside).toBeVisible();
  await expect.poll(readingWidth).toBeGreaterThanOrEqual(320);
  expect((await sessions.boundingBox())!.width).toBeGreaterThan(compactWidth);
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(aside).toBeHidden();
  await expect.poll(readingWidth).toBeGreaterThanOrEqual(240);
  await expect(main.locator('.composer-input')).toBeInViewport({ ratio: 1 });
});

test('Narrow desktop keeps a pinned title readable with attention, time and actions', async ({
  page
}) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  const now = Date.now();
  const session = {
    id: 'review',
    runner: 'codex',
    customTitle: 'Release notes and recovery checklist',
    externalSessionId: 'native:review',
    workspaceId: 'workspace-1',
    pinOrder: 0,
    activity: 'RUNNING',
    lastActivityAt: now - 365 * 86_400_000,
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  };
  await page.route('**/api/agent-sessions?*', (route) =>
    json(route, { sessions: [session], nextCursor: null })
  );
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [
        {
          id: 'review-request',
          kind: 'agent',
          label: 'review_requested',
          title: 'Review requested',
          message: 'Check the draft',
          createdAt: now,
          updatedAt: now,
          expiresAt: now + 60_000,
          read: false,
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: session.workspaceId,
            sessionId: session.id
          }
        }
      ]
    })
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project' }).click();
  const row = page
    .locator('.conversation-sidebar .session-row')
    .filter({ hasText: session.customTitle });
  await expect(row.getByText('Attention', { exact: true })).toBeVisible();
  await expect(row.locator('.mar-session-activity')).toBeVisible();
  await expect(row.locator('time')).toHaveText('>365d');
  await row.locator('.session-link').focus();
  await page.keyboard.press('Tab');
  await expect(row.locator('.session-more-button')).toBeFocused();
  const title = row.locator('strong');
  // Leave at least two characters plus the ellipsis, even when all markers are present.
  expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(42);
  expect((await row.boundingBox())!.height).toBe(32);
  expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test('Desktop Files scrolls independently without moving the workbench frame', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'DIRECTORY', true);
  const entries = Array.from({ length: 80 }, (_, index) => {
    const name = `file-${String(index).padStart(2, '0')}.ts`;
    return { path: name, name, kind: 'FILE', size: 25, modifiedAt: 1 };
  });
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, { files: { entries, nextCursor: null, truncated: false } })
  );
  const lastEntry = entries.at(-1)!;
  await page.route(/\/api\/workspaces\/workspace-1\/files\/search(?:\?.*)?$/, (route) =>
    json(route, { files: { entries: [lastEntry], nextCursor: null, truncated: false } })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) =>
    json(route, {
      file: {
        path: lastEntry.path,
        encoding: 'utf-8',
        size: lastEntry.size,
        content: 'export const answer = 42;',
        truncated: false,
        nextOffset: null
      }
    })
  );
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  const resources = page.locator('.workspace-tree');
  await resources.getByRole('button', { name: /node-1/ }).click();
  await resources.getByRole('button', { name: 'project' }).click();

  const tree = page.locator('.workspace-aside .workspace-file-tree');
  const shell = page.locator('.console-shell');
  const workbench = shell.locator('.workbench');
  const header = workbench.locator('.workbench-header');
  const firstFile = tree.getByRole('treeitem', { name: 'file-00.ts', exact: true });
  await expect(firstFile).toBeVisible();
  const headerTop = (await header.boundingBox())!.y;
  const panelTop = (await workbench.boundingBox())!.y;
  expect(panelTop).toBeGreaterThan(0);
  const treeTop = () => tree.evaluate((element) => element.scrollTop);
  await tree.hover();
  await page.mouse.wheel(0, 320);
  await expect.poll(treeTop).toBeGreaterThan(0);
  await page.mouse.wheel(0, -1000);
  await expect.poll(treeTop).toBe(0);
  await page.mouse.wheel(0, -1000);
  await expect(tree).toHaveCSS('overscroll-behavior-x', 'contain');
  await expect(tree).toHaveCSS('overscroll-behavior-y', 'contain');
  expect((await header.boundingBox())!.y).toBe(headerTop);
  expect((await workbench.boundingBox())!.y).toBe(panelTop);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  await firstFile.focus();
  for (let index = 0; index < 30; index++) await page.keyboard.press('ArrowDown');
  const keyboardFile = tree.getByRole('treeitem', { name: 'file-30.ts', exact: true });
  await expect(keyboardFile).toBeFocused();
  await expect(keyboardFile).toBeInViewport({ ratio: 0.98 });
  await expect.poll(treeTop).toBeGreaterThan(0);

  await page.keyboard.press('Control+Shift+O');
  const quickOpen = page.getByRole('dialog', { name: /Quick Open|快速打开/i });
  await quickOpen.getByRole('textbox').fill(lastEntry.name);
  await quickOpen.getByText(lastEntry.name, { exact: true }).first().click();
  const revealedFile = tree.getByRole('treeitem', { name: lastEntry.name, exact: true });
  await expect(revealedFile).toHaveAttribute('aria-selected', 'true');
  await expect(revealedFile).toBeInViewport({ ratio: 0.98 });

  // Focus and scroll APIs can move a hidden-overflow frame whenever a child overflows.
  for (const frame of [shell, workbench]) {
    expect(
      await frame.evaluate((element) => {
        const overflow = document.createElement('div');
        overflow.style.minHeight = '200vh';
        element.append(overflow);
        element.scrollTop = 64;
        const offset = element.scrollTop;
        overflow.remove();
        return offset;
      })
    ).toBe(0);
  }
  expect((await header.boundingBox())!.y).toBe(headerTop);
  expect((await workbench.boundingBox())!.y).toBe(panelTop);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('login uses the autofilled username when only the password is edited', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', [], []);
  await page.goto(`${fixture.url}new-session-group.html`);
  const username = page.locator('input[autocomplete="username"]');
  const password = page.locator('input[autocomplete="current-password"]');
  // No username input event or prior submit to synchronize the form model.
  await username.evaluate((input: HTMLInputElement) => {
    input.value = 'admin';
  });
  await password.fill('updated');
  const login = page.waitForRequest('**/api/auth/login');
  await password.press('Enter');
  const body = (await login).postDataJSON();
  expect(body.username).toBe('admin');
  expect(body.password === 'updated').toBe(true);
  await expect(username).toBeHidden();
});

test('login prefers autofill over stale input and clears only the password on failure', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', [], []);
  await page.route(
    '**/api/auth/login',
    (route) => json(route, { code: 'INVALID_CREDENTIALS' }, 401),
    { times: 1 }
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  const username = page.locator('input[autocomplete="username"]');
  const password = page.locator('input[autocomplete="current-password"]');
  // Simulate a password manager filling fields without input events.
  await username.fill('previous-user');
  await username.evaluate((input: HTMLInputElement) => {
    input.value = 'admin';
  });
  await password.evaluate((input: HTMLInputElement) => {
    input.value = 'saved';
  });
  const first = page.waitForRequest('**/api/auth/login');
  await page.locator('.auth-form button[type="submit"]').click();
  const initial = (await first).postDataJSON();
  expect(initial.username).toBe('admin');
  expect(initial.password === 'saved').toBe(true);
  await expect(page.locator('.auth-form button[type="submit"]')).toBeEnabled();
  await expect(username).toHaveValue('admin');
  await expect(password).toHaveValue('');
  await password.fill(' updated ');
  const retry = page.waitForRequest('**/api/auth/login');
  await password.press('Enter');
  const body = (await retry).postDataJSON();
  expect(body.username).toBe('admin');
  expect(body.password === ' updated ').toBe(true);
  await expect(username).toBeHidden();
});

test('Desktop Notes resize across the rounded corner and its adjoining borders', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(page, 'MANAGED', [], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.route('**/api/workbench/notes', (route) =>
    json(route, { revision: 1, scratchpad: '', notes: [] })
  );
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.goto(`${fixture.url}new-session-group.html`);
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Notes', exact: true });
  const grip = panel.getByRole('button', { name: /Resize notes/ });
  await grip.hover();
  const bounds = async () => (await panel.boundingBox())!;
  async function drag(right: number, top: number, dx: number, dy: number) {
    const box = await bounds();
    const x = box.x + box.width - right;
    const y = box.y + top;
    await page.mouse.move(x, y);
    expect(await grip.evaluate((el) => el.matches(':hover'))).toBe(true);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 4 });
    await page.mouse.up();
  }
  const initial = await bounds();
  // Stay inside the viewport and wait for the popover to re-anchor after each resize.
  await drag(10, 10, 600, -450);
  await expect(panel).toHaveCSS('width', '960px');
  await expect(panel).toHaveCSS('height', '720px');
  await expect
    .poll(async () => (await bounds()).y)
    .toBeCloseTo(initial.y + initial.height - 720, 0);
  for (const [right, top] of [
    [1, 1],
    [12, -2],
    [-2, 12]
  ] as const) {
    const box = await bounds();
    await drag(right, top, -40, 30);
    await expect.poll(async () => (await bounds()).width).toBe(box.width - 40);
    await expect.poll(async () => (await bounds()).y).toBeCloseTo(box.y + 30, 0);
    const resized = await bounds();
    expect(resized.x).toBe(box.x);
    await expect(panel).toHaveCSS('height', Math.round(box.height - 30) + 'px');
  }
  await panel.getByRole('tab', { name: 'Scratchpad' }).click();
  await panel.getByRole('textbox').click();
  await expect(panel.getByRole('textbox')).toBeFocused();
  const final = await bounds();
  await page.mouse.click(final.x + final.width + 10, final.y + 5);
  await expect(panel).toBeHidden();
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  await expect.poll(bounds).toEqual(final);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Notes' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Resize notes/ })).toHaveCount(0);
});

test('Desktop login keeps both ends of the form reachable in a short window', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 180 });
  await mockConsoleApi(page, 'MANAGED', [], []);
  await page.route('**/api/auth/me', (route) => json(route, { authenticated: false }));
  await page.goto(`${fixture.url}new-session-group.html`);
  const form = page.locator('.auth-form');
  const submit = form.locator('button[type="submit"]');
  await submit.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await expect(submit).toBeInViewport({ ratio: 1 });
  const username = page.locator('input[autocomplete="username"]');
  const row = form.locator('label').filter({ has: username });
  await row.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await expect(row).toBeInViewport({ ratio: 1 });
  await expect(username).toBeInViewport({ ratio: 1 });
});

test('Desktop Git Changes contains both axes without disabling ordinary scrolling', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const changes = Array.from({ length: 80 }, (_, index) => ({
    repositoryPath: '',
    repositoryName: 'project',
    source: 'ROOT',
    path: `src/change-${String(index).padStart(2, '0')}.ts`,
    state: 'UNSTAGED',
    change: 'MODIFIED',
    diffAvailable: true
  }));
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
    json(route, {
      workspace: { id: 'workspace-1', kind: 'GIT_WORKSPACE', path: '/project' },
      changes,
      worktrees: [],
      repositories: [
        { repositoryPath: '', repositoryName: 'project', source: 'ROOT', current: true, changes }
      ]
    })
  );
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  const resources = page.locator('.workspace-tree');
  await resources.getByRole('button', { name: /node-1/ }).click();
  await resources.getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: /Git Changes|Git 变更/i }).click();

  const list = page.locator('.workspace-aside .current-changes');
  await expect(list.getByText('change-00.ts', { exact: true })).toBeVisible();
  const header = page.locator('.workbench-header');
  const frame = await header.boundingBox();
  // An off-screen host outside the shell must not give the document a second scroll range.
  const documentBounds = await page.evaluate(() => {
    const host = document.createElement('div');
    host.style.cssText = 'visibility: hidden; width: 1px; height: 150px; top: 100vh';
    const measure = () => {
      window.scrollTo(0, 150);
      return { excess: document.documentElement.scrollHeight - innerHeight, offset: scrollY };
    };
    const initial = measure();
    document.body.append(host);
    const flow = measure();
    host.style.position = 'absolute';
    const positioned = measure();
    host.remove();
    return { initial, flow, positioned };
  });
  expect(documentBounds).toEqual({
    initial: { excess: 0, offset: 0 },
    flow: { excess: 0, offset: 0 },
    positioned: { excess: 0, offset: 0 }
  });
  const listScrollTop = () => list.evaluate((element) => element.scrollTop);
  await list.hover();
  await page.mouse.wheel(0, 320);
  await expect.poll(listScrollTop).toBeGreaterThan(0);
  await page.mouse.wheel(0, -1000);
  await expect.poll(listScrollTop).toBe(0);
  await page.mouse.wheel(-700, 0);
  await page.mouse.wheel(0, -700);
  // Headless Chromium does not guarantee visual elasticity. Check the mounted scroll policy.
  await expect(list).toHaveCSS('overscroll-behavior-x', 'contain');
  await expect(list).toHaveCSS('overscroll-behavior-y', 'contain');
  await expect(header.locator('.workspace-tabs')).toHaveCSS('overscroll-behavior', 'contain');
  await expect(page.locator('.activity-rail nav')).toHaveCSS('overscroll-behavior', 'contain');
  await expect(page.locator('html')).toHaveCSS('overscroll-behavior', 'auto');
  expect(await header.boundingBox()).toEqual(frame);
});

async function openWorkbenchTerminal(page: Page, width: number, height: number, sample?: string) {
  await page.setViewportSize({ width, height });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
  );
  let output: (data: string) => void;
  const connections: WebSocketRoute[] = [];
  await page.routeWebSocket('**/api/relay/node-1', (socket) => {
    socket.onMessage((message) => {
      const frame = decodeNodeStreamFrame(message);
      if (frame.type !== 'OPEN') return;
      expect(frame.kind).toBe('terminal');
      socket.send(Buffer.from(encodeNodeStreamFrame({ type: 'OPENED', streamId: frame.streamId })));
      socket.send(
        Buffer.from(
          encodeNodeStreamFrame({
            type: 'DATA',
            streamId: frame.streamId,
            bytes: writeTerminalRecord(
              encodeTerminalMessage({ type: 'attach', terminalId: 'terminal-1', afterSequence: 0 })
            )
          })
        )
      );
      connections.push(socket);
      let sequence = 0;
      output = (data) => {
        socket.send(
          Buffer.from(
            encodeNodeStreamFrame({
              type: 'DATA',
              streamId: frame.streamId,
              bytes: writeTerminalRecord(
                encodeTerminalMessage({
                  type: 'output',
                  terminalId: 'terminal-1',
                  sequence: ++sequence,
                  data: new TextEncoder().encode(data)
                })
              )
            })
          )
        );
      };
      if (sample && connections.length === 1) output(sample);
    });
    socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
  });
  await page.goto(`${fixture.url}new-session-group.html`);
  const resources = page.locator('.workspace-tree');
  if (width < 768) {
    await page.getByTestId('workbench-brand').getByRole('button').click();
    await page.getByRole('menuitemradio', { name: /^(Work|工作)$/u }).click();
  }
  await resources.getByRole('button', { name: /node-1/ }).click();
  await resources.getByRole('button', { name: 'project' }).click();
  if (width < 768)
    await page.getByRole('button', { name: /Open auxiliary workspace|打开辅助工作面/u }).click();
  await page.getByRole('button', { name: /^(Add Aside tab|添加辅助面标签页)$/u }).click();
  await page.getByRole('menuitem', { name: /^(Terminal|终端)$/u }).click();
  const body = page.locator('.terminal-dock .admin-terminal-body:visible');
  await expect(body.locator('.xterm')).toBeVisible();
  await expect.poll(() => connections.length).toBe(1);
  return { body, connections, output: (data: string) => output(data) };
}

test('Returning to Work restores the Aside without replaying its expand transition', async ({
  page
}) => {
  const { body } = await openWorkbenchTerminal(page, 1440, 760);
  const grid = page.locator('.workspace-grid');
  const aside = grid.locator('.workspace-aside');
  await expect(aside).toBeVisible();
  const width = (await aside.boundingBox())!.width;
  await page.getByRole('radio', { name: '对话', exact: true }).check();
  await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
  await expect(body).toBeHidden();
  await page.evaluate(() => {
    const observer = new MutationObserver((records) => {
      const grid = document.querySelector<HTMLElement>('.workspace-grid');
      if (!grid) return;
      document.body.dataset.initialAsideWidth =
        records.find((record) => record.target === grid && record.attributeName === 'style')
          ?.oldValue ?? grid.style.cssText;
      observer.disconnect();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ['style'],
      attributeOldValue: true
    });
    document.addEventListener('transitionrun', (event) => {
      if (
        event.propertyName === 'grid-template-columns' &&
        (event.target as Element).matches('.workspace-grid')
      )
        document.body.dataset.gridTransition = 'true';
    });
  });
  await page.locator('.workspace-tab[data-type=workspace] [role=tab]').click();
  await expect(body).toBeVisible();
  expect(await page.locator('body').getAttribute('data-initial-aside-width')).toContain(
    `--aside-width: ${width}px`
  );
  await expect(aside).toHaveCSS('width', `${width}px`);
  await grid.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished));
  });
  await expect(page.locator('body')).not.toHaveAttribute('data-grid-transition', 'true');
  await grid
    .getByRole('button', { name: /Collapse auxiliary workspace|收起辅助工作面/ })
    .first()
    .click();
  await expect(aside).toBeHidden();
  await expect(page.locator('body')).toHaveAttribute('data-grid-transition', 'true');
});

test('Terminal preserves the prompt cursor across workspace and chat switches', async ({
  page
}) => {
  const prompt = 'user@pc:~/projects/workbench/terminal-example-app$ ';
  const { body, connections, output } = await openWorkbenchTerminal(page, 1440, 660, 'ready$ ');
  const column = () =>
    body.evaluate((el) => {
      const cursor = el.querySelector('.xterm-cursor')?.getBoundingClientRect();
      const screen = el.querySelector('.xterm-screen')?.getBoundingClientRect();
      return cursor && screen ? Math.round((cursor.x - screen.x) / cursor.width) : undefined;
    });
  await expect.poll(column).toBe('ready$ '.length);
  const input = body.locator('.xterm-helper-textarea');
  await expect(input).toBeFocused();
  await page.getByRole('radio', { name: '对话', exact: true }).check();
  await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
  await expect(body).toBeHidden();
  output('git status\r\n' + ('x'.repeat(82) + '\r\n').repeat(30) + prompt);

  const workspace = page.locator('.workspace-tab[data-tab-id="node-1:workspace-1"] [role=tab]');
  // Hold a compact Aside width during reveal, then restore the original content width.
  await page.addStyleTag({
    content:
      '.workspace-aside { animation: restore-width 450ms step-end; } @keyframes restore-width { from { width: 320px; min-width: 0; } }'
  });
  await workspace.click();
  await expect(body).toBeVisible();
  const aside = page.locator('.workspace-aside');
  await expect.poll(() => aside.evaluate((el) => el.getAnimations().length)).toBe(0);
  await expect(body.locator('.xterm-rows')).toContainText(prompt.trim());
  await expect.poll(column).toBe(prompt.length);
  const screen = body.locator('.xterm-screen');
  const fullWidth = (await screen.boundingBox())!.width;
  const grip = page.locator('.workbench-aside-resize');
  await grip.hover();
  const bounds = (await grip.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(bounds.x + 64, bounds.y + bounds.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await screen.boundingBox())!.width).toBeLessThan(fullWidth);
  expect(connections).toHaveLength(1);
});

test('Desktop Terminal contains gestures and overlays reconnect status without resizing', async ({
  page
}) => {
  const { body, connections } = await openWorkbenchTerminal(page, 1440, 800);
  await expect(body).toHaveCSS('overscroll-behavior', 'contain');
  await expect(page.locator('html')).toHaveCSS('overscroll-behavior', 'auto');

  const host = body.locator('.xterm-host');
  const status = body.getByRole('status');
  const outputPosition = () =>
    host.evaluate(({ offsetTop, offsetHeight }: HTMLElement) => [offsetTop, offsetHeight]);
  const original = await outputPosition();
  await connections[0]!.close({ code: 1011 });
  await expect(status).toBeVisible();
  expect(await outputPosition()).toEqual(original);
  const banner = (await status.boundingBox())!;
  const output = (await host.boundingBox())!;
  expect(banner.y).toBeGreaterThanOrEqual(output.y);
  expect(banner.y + banner.height).toBeLessThan(output.y + output.height);
  await expect(status).toHaveCSS('pointer-events', 'none');
  await expect.poll(() => connections.length).toBe(2);
  await expect(status).toHaveCount(0);
  expect(await outputPosition()).toEqual(original);
});

test('Terminal composites the same background in the output and gutter', async ({ page }) => {
  const { body } = await openWorkbenchTerminal(page, 1440, 800, 'Terminal color sample');
  await expect(body.locator('.xterm-rows')).toContainText('Terminal color sample');
  await body.evaluate((element) => (element.parentElement!.style.backgroundColor = '#fff'));
  const points = await body.evaluate((element) => {
    const body = element.getBoundingClientRect();
    const host = element.querySelector('.xterm-host')!.getBoundingClientRect();
    const screen = element.querySelector('.xterm-screen')!.getBoundingClientRect();
    const y = Math.floor(screen.top - body.top + screen.height / 2);
    const outputX = Math.floor(screen.left - body.left + 24);
    return [
      { x: Math.floor((screen.left - body.left) / 2), y },
      { x: outputX, y },
      { x: outputX, y: Math.floor(host.bottom - body.top - 1) },
      { x: outputX, y: Math.floor((host.bottom + body.bottom) / 2 - body.top) }
    ];
  });
  let themeId: string | undefined;
  for (const [background, channel] of [
    ['#404040', 64],
    ['#00000080', 127],
    ['#00000000', 255]
  ] as const) {
    themeId = await page.evaluate(
      async ({ modulePath, id, background }) => {
        const { themePreferenceService } = await import(modulePath);
        const service = themePreferenceService();
        const saved = service.saveCustomTheme(
          JSON.stringify({
            name: 'Terminal background',
            version: 1,
            colors: { '--mar-terminal-background': background }
          }),
          id
        );
        service.setTheme(saved.id);
        return saved.id;
      },
      {
        modulePath: '/packages/web-core/src/service/theme-preference-service.ts',
        id: themeId,
        background
      }
    );
    const png = await body.screenshot({ scale: 'css' });
    const pixels = await page.evaluate(
      async ({ png, points }) => {
        const image = await createImageBitmap(new Blob([Uint8Array.from(png)]));
        const context = document.createElement('canvas').getContext('2d')!;
        return points.map(({ x, y }) => {
          context.drawImage(image, x, y, 1, 1, 0, 0, 1, 1);
          return [...context.getImageData(0, 0, 1, 1).data];
        });
      },
      { png: [...png], points }
    );
    const expected = [channel, channel, channel, 255];
    expect(pixels, background).toEqual(points.map(() => expected));
  }
});

const terminalSample = [
  '\x1b[36m~/project\x1b[0m $ git status --short',
  '\x1b[32mA \x1b[0m src/terminal.ts',
  '\x1b[33m M\x1b[0m README.md',
  '\x1b[31m??\x1b[0m notes.txt',
  '',
  '\x1b[36m~/project\x1b[0m $ pnpm test',
  '\x1b[34m RUN \x1b[0m  Terminal theme checks',
  '\x1b[92m ✓ \x1b[0m Keeps output when the theme changes',
  '\x1b[93m ! \x1b[0m Color sample: bright yellow',
  '\x1b[95m › \x1b[0m Color sample: bright magenta',
  '\x1b[90m Test Files \x1b[0m 1 passed',
  '',
  '\x1b[36m~/project\x1b[0m $ '
].join('\r\n');

for (const width of [1440, 390]) {
  test(`Terminal switches its palette in place at ${width}px`, async ({ page }, testInfo) => {
    const { body, connections } = await openWorkbenchTerminal(page, width, 580, terminalSample);
    const xterm = body.locator('.xterm');
    const instance = (await xterm.elementHandle())!;
    const rows = xterm.locator('.xterm-rows');
    const viewport = xterm.locator('.xterm-scrollable-element');
    const brightYellow = rows.getByText('!', { exact: true });
    await expect(brightYellow).toBeVisible();
    const darkYellow = 'rgb(252, 233, 79)';
    const darkBackground = 'rgb(23, 24, 25)';
    await expect(brightYellow).toHaveCSS('color', darkYellow);
    await expect(viewport).toHaveCSS('background-color', darkBackground);
    await expect(rows).toHaveCSS('color', 'rgb(234, 234, 234)');
    const capture = async (name: string) => {
      if (width >= 768)
        await page.locator('.workspace-aside').screenshot({ path: testInfo.outputPath(name) });
    };
    await capture('terminal-dark.png');
    const aside = page.locator('.workspace-aside');
    await expect(aside.locator('.workbench-aside-header')).toHaveCSS('border-bottom-width', '1px');
    await expect(aside.locator('.admin-terminal:visible')).toHaveCSS('border-top-width', '0px');
    await expect(body).toHaveCSS('border-top-width', '1px');
    if (width >= 768) {
      const line = rows.getByText('Keeps output when the theme changes');
      const { left, right, y } = await line.evaluate((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        const { left, right, top, height } = text.getBoundingClientRect();
        return { left, right, y: top + height / 2 };
      });
      await page.mouse.move(left + 2, y);
      await page.mouse.down();
      await page.mouse.move(right - 2, y, { steps: 8 });
      await page.mouse.up();
      const selection = xterm.locator('.xterm-selection div');
      await expect(selection.first()).toHaveCSS('background-color', 'rgb(42, 56, 71)');
      await capture('terminal-dark-selection.png');
      await xterm.locator('.xterm-helper-textarea').evaluate((element) => element.blur());
      await expect(selection.first()).toHaveCSS('background-color', 'rgb(35, 44, 54)');
      await page.mouse.click(left + 2, y);
      await expect(selection).toHaveCount(0);
    }

    // Use the same preference entry point as Appearance without navigating away from xterm.
    const themeModule = '/packages/web-core/src/service/theme-preference-service.ts';
    await page.evaluate(async (modulePath) => {
      const { themePreferenceService } = await import(modulePath);
      themePreferenceService().setTheme('daylight');
    }, themeModule);
    await expect(viewport).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(rows).toHaveCSS('color', 'rgb(23, 36, 58)');
    await expect(brightYellow).not.toHaveCSS('color', darkYellow);
    await expect(rows).toContainText('1 passed');
    await capture('terminal-light.png');

    const customId = await page.evaluate(async (modulePath) => {
      const { themePreferenceService } = await import(modulePath);
      const service = themePreferenceService();
      const daylight = JSON.parse(service.builtinSource('daylight', 'Terminal color sample'));
      const { id } = service.saveCustomTheme(
        JSON.stringify({
          ...daylight,
          colors: {
            ...daylight.colors,
            '--mar-bg-page': '#eff2dd',
            '--mar-bg-panel': '#fbf9e3',
            '--mar-terminal-background': '#fff4db',
            '--mar-terminal-foreground': '#3d2c23',
            '--mar-terminal-cursor': '#7a2053',
            '--mar-terminal-ansi-bright-yellow': '#802c62'
          }
        })
      );
      service.setTheme(id);
      return id;
    }, themeModule);
    await expect(page.locator('html')).toHaveCSS('--mar-bg-panel', '#fbf9e3');
    await expect(viewport).toHaveCSS('background-color', 'rgb(255, 244, 219)');
    await expect(rows).toHaveCSS('color', 'rgb(61, 44, 35)');
    await expect(brightYellow).toHaveCSS('color', 'rgb(128, 44, 98)');
    await capture('terminal-custom.png');
    await page.evaluate(
      async ({ modulePath, id }) => {
        const { themePreferenceService } = await import(modulePath);
        themePreferenceService().saveCustomTheme(
          JSON.stringify({
            name: 'Light test edited',
            version: 1,
            colors: {
              '--mar-bg-page': '#eff2dd',
              '--mar-terminal-background': '#e2f2ee',
              '--mar-terminal-foreground': '#17463a'
            }
          }),
          id
        );
      },
      { modulePath: themeModule, id: customId }
    );
    await expect(viewport).toHaveCSS('background-color', 'rgb(226, 242, 238)');
    await expect(rows).toHaveCSS('color', 'rgb(23, 70, 58)');
    await expect(brightYellow).toHaveCSS('color', darkYellow);
    await page.evaluate(async (modulePath) => {
      const { themePreferenceService } = await import(modulePath);
      themePreferenceService().setTheme('dark');
    }, themeModule);
    await expect(viewport).toHaveCSS('background-color', darkBackground);
    await expect(rows).toContainText('1 passed');
    expect(await instance.evaluate((element) => element.isConnected)).toBe(true);
    expect(connections).toHaveLength(1);
  });
}
