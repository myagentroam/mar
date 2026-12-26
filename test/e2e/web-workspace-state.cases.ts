import {
  sessionWatchSnapshot,
  prepareNetwork,
  networkDialog,
  chooseNetworkSession
} from './support/web-workspace-state-fixture.js';
import { mockWorkspaceSite } from './support/workspace-html-site.js';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  emitMockSessionEvent,
  mockConsoleApi,
  mockEmptyWorkspaceFiles,
  json
} from './support/web-console-api.js';
function setNodeConnection(page: Page, online: boolean) {
  return page.evaluate((value) => {
    (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(id: string, online: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket.emitNodeConnection('node-1', value);
  }, online);
}
const listOnlySessionActions = /^(在侧栏打开|在主工作面打开|置顶|取消置顶|上移|下移|删除)$/u;
async function expectFullAsideCue(cue: Locator): Promise<void> {
  const outline = await cue.evaluate((element) => {
    const panel = element.closest('[role="tabpanel"]')!;
    const composer = panel.querySelector('.composer')!;
    const probe = document.createElement('span');
    probe.style.color = 'var(--mar-conversation-activity-fg)';
    composer.append(probe);
    const activityColor = getComputedStyle(probe).color;
    probe.remove();
    const rect = element.getBoundingClientRect();
    return {
      fillsPanel:
        rect.height === panel.getBoundingClientRect().height &&
        rect.width === panel.getBoundingClientRect().width,
      includesComposer: rect.bottom >= composer.getBoundingClientRect().bottom,
      leavesTabsOutside:
        rect.top >=
        panel.closest('aside')!.querySelector('[role="tablist"]')!.getBoundingClientRect().bottom,
      usesComposerColor: getComputedStyle(element).borderTopColor === activityColor
    };
  });
  expect(outline).toEqual({
    fillsPanel: true,
    includesComposer: true,
    leavesTabsOutside: true,
    usesComposerColor: true
  });
}
async function clickBrowserNotification(page: Page, id: string): Promise<void> {
  await page.evaluate((notificationId) => {
    navigator.serviceWorker.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'mar.workbench.notification.click', account: 'admin', id: notificationId }
      })
    );
  }, id);
}
// Workspace tabs, cache, LRU, and read-only fallback

test('modal blocks the activity shortcut without stealing focus and restores it after close', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    '0.11.69'
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const activity = page.locator('.activity-center-trigger').first();
  await expect(activity).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Control+Shift+O');
  const input = page.locator('.quick-open-dialog').getByRole('textbox');
  await expect(input).toBeVisible();
  await input.focus();
  await page.keyboard.press('Control+Shift+E');
  await expect(activity).toHaveAttribute('aria-expanded', 'false');
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(input).not.toBeVisible();
  await page.keyboard.press('Control+Shift+E');
  await expect(activity).toHaveAttribute('aria-expanded', 'true');
});
test('Quick Open keyboard selection navigates to a session through the shared shortcut dispatcher', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    '0.11.69'
  );
  await mockEmptyWorkspaceFiles(page, ['workspace-1']);
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await expect(page.locator('.session-row').first()).toBeVisible();
  await page.keyboard.press('Control+Shift+O');
  const input = page.locator('.quick-open-dialog').getByRole('textbox');
  await expect(input).toBeFocused();
  await page
    .locator('.quick-open-dialog')
    .getByRole('button', { name: '会话', exact: true })
    .click();
  await expect(page.locator('.quick-open-results [role="option"]').first()).toBeVisible();
  await input.focus();
  await page.keyboard.press('Enter');
  await expect(input).not.toBeVisible();
  await expect(page.locator('.session-row.selected')).toBeVisible();
});
test('Quick Open refreshes workspaces on disconnect and reconnect without reopening', async ({
  page
}) => {
  await prepareNetwork(page);
  await page.keyboard.press('Control+Shift+O');
  const dialog = page.getByRole('dialog', { name: '快速打开' });
  await dialog.getByRole('button', { name: '工作区', exact: true }).click();
  const project = dialog.getByRole('option').filter({ hasText: 'project' });
  await expect(project).toBeVisible();
  await setNodeConnection(page, false);
  await expect(project).toHaveCount(0);
  await setNodeConnection(page, true);
  await expect(project).toBeVisible();
});
for (const [surface, opener] of [
  ['sessions', '打开会话列表'],
  ['inspector', '打开辅助工作面']
] as const) {
  test(`Mobile Workspace releases the ${surface} scrim during reconnect`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const gate = Promise.withResolvers<void>();
    let reconnecting = false;
    await prepareNetwork(page, true, undefined, {
      beforeSessionWatch: () => (reconnecting ? gate.promise : undefined)
    });
    const main = page.locator('.workspace-grid > .conversation-panel');
    const input = main.locator('.composer-input');
    const scrim = page.locator('.workspace-surface-scrim');
    const open = page.getByRole('button', { name: opener, exact: true });
    await input.fill('保留草稿');
    await open.click();
    await expect(scrim).toBeVisible();
    reconnecting = true;
    try {
      await page.evaluate(() => {
        (
          window as unknown as { __consoleMockWorkbenchWebSocket: { closeActive(): void } }
        ).__consoleMockWorkbenchWebSocket.closeActive();
      });
      await expect(main.locator('.composer-working')).toHaveText('正在重新连接');
      await expect(scrim).toHaveCount(0);
      await expect(main.getByText('正文 tree-1', { exact: true })).toBeInViewport();
      await expect(input).not.toBeEditable();
      await page.screenshot({
        path: testInfo.outputPath('reconnecting.png'),
        animations: 'disabled'
      });
    } finally {
      gate.resolve();
    }
    await expect(input).toBeEditable();
    await expect(input).toHaveValue('保留草稿');
    await expect(scrim).toHaveCount(0);
    await open.click();
    await expect(scrim).toBeVisible();
  });
}
test('Offline Workspace restores Main and Aside without renewing navigation or session watches', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page);
  const main = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  const input = main.locator('.composer-input');
  await input.fill('project draft');
  const other = {
    id: 'other-session',
    workspaceId: 'workspace-2',
    runner: 'codex',
    externalSessionId: 'native-other',
    customTitle: 'Other session',
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  };
  await mockEmptyWorkspaceFiles(page, ['workspace-2']);
  await page.route('**/api/agent-sessions/other-session?**', (route) =>
    json(route, { session: other })
  );
  await page.route('**/api/agent-sessions/other-session/watch', (route) =>
    fulfillMockSessionWatch(page, route, other, sessionWatchSnapshot(other, 'Other history'))
  );
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'DIRECTORY' },
        { id: 'workspace-2', path: '/other', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route('**/api/workspaces/workspace-2/watch', (route) =>
    fulfillMockWorkspaceWatch(page, route, other, 'DIRECTORY')
  );
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '刷新工作区' }).click();
  await tree.getByRole('button', { name: 'other', exact: true }).click();
  await page.locator('.session-link').filter({ hasText: 'Other session' }).click();
  await expect(main.getByText('Other history', { exact: true })).toBeVisible();
  await input.fill('other draft');
  await setNodeConnection(page, false);
  await expect(main.locator('.composer-working')).toHaveText('节点离线');
  const reads: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'DELETE' && /^\/api\/(agent-sessions|workspaces)\b/.test(path))
      reads.push(path);
  });
  await page.getByRole('tab', { name: /^project/ }).click();
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(aside).toHaveAttribute('inert', '');
  await expect(input).toHaveValue('project draft');
  await expect(input).not.toBeEditable();
  await expect(page.locator('.session-link').filter({ hasText: '树会话 1' })).toBeVisible();
  await page.getByRole('tab', { name: /^other/ }).click();
  await expect(main.getByText('Other history', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('other draft');
  await expect(input).not.toBeEditable();
  await page.getByRole('tab', { name: /^project/ }).click();
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  expect(reads).toEqual([]);
  await setNodeConnection(page, true);
  await expect
    .poll(() => reads)
    .toEqual(
      expect.arrayContaining([
        '/api/workspaces/workspace-1/watch',
        '/api/agent-sessions/tree-1/watch',
        '/api/agent-sessions/tree-2/watch'
      ])
    );
  await expect(aside.locator('.composer-input')).toBeEditable();
  await expect(main.locator('.composer-input')).toBeEditable();
});
test('Offline Workspace retains the open session and draft until the Node returns', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await prepareNetwork(page, true, undefined, { queued: true, paged: true });
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const main = page.locator('.workspace-grid > .conversation-panel');
  const input = main.locator('.composer-input');
  const status = main.locator('.composer-working');
  const connect = (online: boolean) => setNodeConnection(page, online);
  const draft = '保留这段草稿 /plan';
  await input.fill(draft);
  await expect(main.locator('.command-picker').getByRole('option', { name: /plan/ })).toBeVisible();
  const queue = main.locator('.queue-item');
  await queue.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = queue.locator('textarea');
  await editor.fill('尚未保存的编辑');
  const aside = page.locator('.workspace-aside');
  const mainBounds = () =>
    main.evaluate(({ offsetLeft, offsetWidth }: HTMLElement) => [offsetLeft, offsetWidth] as const);
  await expect(aside).toBeVisible();
  const list = page.locator('.workspace-grid > .conversation-sidebar');
  const session = list.locator('[data-session-id="tree-1"]');
  const file = aside.locator('[data-file-path="src/main.ts"]');
  await expect(session).toBeVisible();
  await expect(file).toBeVisible();
  const expanded = await mainBounds();
  await connect(false);
  await expect(editor).not.toBeEditable();
  await expect(queue.locator('.queue-item-actions button:enabled')).toHaveCount(0);
  await expect(status).toHaveText('节点离线');
  await expect(status.locator('[data-mar-icon="connection-off"]')).toBeVisible();
  await expect(page.locator('.workspace-offline-placeholder, .readonly-banner')).toHaveCount(0);
  await expect(session).toBeVisible();
  await expect(file).toBeVisible();
  await expect(file).toBeDisabled();
  await expect(list).toHaveAttribute('inert', '');
  await expect(aside).toHaveAttribute('inert', '');
  expect(await mainBounds()).toEqual(expanded);
  await expect(input).not.toBeEditable();
  await expect(main.locator('.conversation-header-tools')).toHaveCount(0);
  await expect(main.locator('.conversation-title-text')).toHaveText('树会话 1');
  await expect(main.locator('.command-picker')).toHaveCount(0);
  await input.press('End');
  await input.press('Enter');
  await input.press('Control+Enter');
  await expect(input).toHaveValue(draft);
  await input.press('Home');
  await expect.poll(() => input.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(0);
  const reads: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/tree-1/turns?')) reads.push(request.url());
  });
  const scroll = main.locator('.conversation-scroll');
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(48);
  await scroll.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(main.getByText('Earlier message.', { exact: true }).first()).toBeInViewport();
  await expect(main.locator('.conversation-history-control')).toHaveCount(0);
  await scroll.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(main.getByText('正文 tree-1', { exact: true })).toBeInViewport();
    await expect(status).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath(`workspace-offline-${width}.png`),
      animations: 'disabled'
    });
  }
  expect(reads).toEqual([]);
  await page.setViewportSize({ width: 1440, height: 800 });
  let manifestReads = 0;
  let releaseManifest!: () => void;
  const manifestGate = new Promise<void>((resolve) => (releaseManifest = resolve));
  await page.route('**/api/nodes/node-1/workbench-capabilities', async (route) => {
    manifestReads++;
    await manifestGate;
    await route.fallback();
  });
  const manifestRead = page.waitForRequest('**/api/nodes/node-1/workbench-capabilities');
  try {
    await connect(true);
    await manifestRead;
    await expect(status).toHaveText('正在重新连接');
    await expect(file).toBeVisible();
    await expect(file).toBeDisabled();
    await expect(list).toHaveAttribute('inert', '');
    await expect(editor).not.toBeEditable();
    await expect(input).toHaveValue(draft);
  } finally {
    releaseManifest();
  }
  await expect(editor).toBeEditable();
  await expect(editor).toHaveValue('尚未保存的编辑');
  await expect(status).toHaveCount(0);
  await expect(input).toBeEditable();
  await expect(input).toHaveValue(draft);
  await expect(main.locator('.command-picker')).toHaveCount(0);
  await expect(aside).toBeVisible();
  await expect(file).toBeEnabled();
  await expect(list).not.toHaveAttribute('inert');
  await expect(aside).not.toHaveAttribute('inert');
  const expandResources = page.getByRole('button', { name: '展开侧栏', exact: true });
  if (await expandResources.isVisible()) await expandResources.click();
  await expect.poll(mainBounds).toEqual(expanded);
  // A ready socket is not a confirmed session. Hold the replacement Watch open.
  let releaseSession!: () => void;
  const sessionGate = new Promise<void>((resolve) => (releaseSession = resolve));
  await page.route('**/api/agent-sessions/tree-1/watch', async (route) => {
    if (route.request().method() === 'POST') await sessionGate;
    await route.fallback();
  });
  const watchRead = page.waitForRequest(
    (request) =>
      request.method() === 'POST' && request.url().endsWith('/agent-sessions/tree-1/watch')
  );
  try {
    await page.evaluate(() => {
      (
        window as unknown as { __consoleMockWorkbenchWebSocket: { closeActive(): void } }
      ).__consoleMockWorkbenchWebSocket.closeActive();
    });
    await expect(status).toHaveText('正在重新连接');
    await watchRead;
    await expect(status).toHaveText('正在重新连接');
    await expect(input).not.toBeEditable();
    await expect(editor).not.toBeEditable();
    await expect(file).toBeVisible();
    await expect(aside).toHaveAttribute('inert', '');
    await expect(list).toHaveAttribute('inert', '');
    expect(await mainBounds()).toEqual(expanded);
  } finally {
    releaseSession();
  }
  await expect(input).toBeEditable();
  await expect(input).toHaveValue(draft);
  expect(manifestReads).toBe(1);
  await expect(file).toBeEnabled();
  await page.keyboard.press('Control+Shift+F');
  const search = aside.locator('.content-search input[type="text"]');
  await search.fill('unfinished search');
  await connect(false);
  await expect(status).toHaveText('节点离线');
  await expect(search).toBeVisible();
  await expect(search).toHaveValue('unfinished search');
  await connect(true);
  await expect(input).toBeEditable();
  await expect(search).toBeVisible();
  await expect(search).toHaveValue('unfinished search');
  await main.getByRole('button', { name: '收起辅助工作面' }).click();
  await expect(aside).toBeHidden();
  await page.locator('.workspace-grid').evaluate(async (grid) => {
    await Promise.all(grid.getAnimations().map((animation) => animation.finished));
  });
  await session.hover();
  await session.locator('.session-more-button').click();
  const menu = page.locator('.session-action-menu');
  await expect(menu).toBeVisible();
  const collapsed = await mainBounds();
  expect(collapsed[1]).toBeGreaterThan(expanded[1]);
  await connect(false);
  await expect(status).toHaveText('节点离线');
  await expect(menu).toBeHidden();
  expect(await mainBounds()).toEqual(collapsed);
  await connect(true);
  await expect(input).toBeEditable();
  await expect(aside).toBeHidden();
  await session.hover();
  await session.locator('.session-more-button').click();
  await expect(menu).toBeVisible();
});
test('Nodes without collaboration retain Aside actions without a fallback viewer', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { queries } = await prepareNetwork(page, true, undefined, { unsupported: true });
  const main = page.locator('.workspace-grid > .conversation-panel');
  await expect(
    main.locator('.conversation-header-tools').getByRole('button', { name: /协作网络|会话树/ })
  ).toHaveCount(0);
  await main.locator('.conversation-title-button').click();
  await expect(page.getByRole('menuitem', { name: '复制会话 ID' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /协作网络|会话树/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  const row = page.locator('[data-session-id="tree-1"]');
  await row.hover();
  await row.locator('.session-more-button').click();
  await expect(page.getByRole('menuitem', { name: '在侧栏打开' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /协作网络|会话树/ })).toHaveCount(0);
  expect(queries).toHaveLength(0);
  await page.getByRole('menuitem', { name: '在侧栏打开' }).click();
  await expect(
    page.locator('.workspace-aside').getByText('正文 tree-1', { exact: true })
  ).toBeVisible();
  await expect
    .poll(() => queries.at(-1))
    .toMatchObject({ sessionIds: ['tree-1'], summaryAnchors: [] });
});
test('collaboration and node icon badges retain surface isolation on desktop and mobile', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page, true, undefined, { activityRunning: true });
  const networkButton = page.getByRole('button', { name: '查看协作网络' }).first();
  const networkDot = networkButton.locator('.collaboration-active-indicator');
  const nodeButton = page.locator('.workspace-tree').getByRole('button', { name: /node-1/ });
  const nodeDot = nodeButton.locator('.state-dot');
  const activityButton = page.locator('.activity-center-trigger').first();
  const activityDot = activityButton.locator('.activity-entry-running');
  await expect(activityDot).toBeVisible();
  await expect(networkDot).toBeVisible();
  await expect(nodeDot).toHaveClass(/ready/);
  let onlineColor = '';
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width < 768) await expect(page.locator('.workspace-aside')).toBeHidden();
    for (const theme of ['daylight', 'dark']) {
      await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
      await page.mouse.move(width - 10, 850);
      const colors: string[] = [];
      for (const button of [networkButton, nodeButton, activityButton]) {
        if (width < 768 && button === nodeButton)
          await page.getByRole('button', { name: '工作', exact: true }).click();
        const geometry = await button.evaluate(
          (element, dotSelector) => {
            const icon = element.querySelector('svg')!.getBoundingClientRect();
            const dot = element.querySelector(dotSelector)!;
            const bounds = dot.getBoundingClientRect();
            return {
              icon: { x: icon.x, y: icon.y, width: icon.width, height: icon.height },
              dot: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
              shadow: getComputedStyle(dot).boxShadow,
              animation: getComputedStyle(dot).animationName,
              color: getComputedStyle(dot).backgroundColor,
              hitElement: document
                .elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
                ?.outerHTML.slice(0, 300),
              hit: element.contains(
                document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
              )
            };
          },
          button === networkButton
            ? '.collaboration-active-indicator'
            : button === nodeButton
              ? '.state-dot'
              : '.activity-entry-running'
        );
        const dotSize = button === networkButton ? 4 : 6;
        expect(geometry.dot.width).toBe(dotSize);
        expect(geometry.dot.height).toBe(dotSize);
        expect(geometry.dot.x + dotSize / 2).toBeGreaterThan(
          geometry.icon.x + geometry.icon.width / 2
        );
        expect(geometry.dot.y + dotSize / 2).toBeGreaterThan(
          geometry.icon.y + geometry.icon.height / 2
        );
        expect(geometry.shadow).toContain('0px 0px 0px 1.5px');
        if (button === networkButton)
          expect(geometry.hit, `${width}/${theme}: ${geometry.hitElement}`).toBe(true);
        expect(geometry.animation).toBe('none');
        colors.push(geometry.color);
      }
      const successColor = await page.evaluate(() => {
        const probe = document.createElement('span');
        document.body.append(probe);
        probe.style.color = 'var(--mar-control-color-success)';
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      expect(colors).toEqual([successColor, successColor, successColor]);
      onlineColor = successColor;
      if (width >= 768) {
        await networkButton.hover();
        const networkHover = await networkDot.evaluate((element) => ({
          shadow: getComputedStyle(element).boxShadow,
          buttonBackground: getComputedStyle(element.parentElement!).backgroundColor,
          surface: getComputedStyle(element.closest('.conversation-panel')!).backgroundColor
        }));
        expect(networkHover.buttonBackground).toBe('rgba(0, 0, 0, 0)');
        expect(networkHover.shadow).toContain(networkHover.surface);
      }
      await nodeButton.hover();
      const row = nodeButton.locator('..');
      const hover = await nodeDot.evaluate((element) => ({
        shadow: getComputedStyle(element).boxShadow,
        background: getComputedStyle(element.closest('.tree-node-row')!).backgroundColor
      }));
      expect(hover.shadow).toContain(hover.background);
      await row.evaluate((element) => element.classList.add('selected'));
      const selected = await nodeDot.evaluate((element) => ({
        shadow: getComputedStyle(element).boxShadow,
        background: getComputedStyle(element.closest('.tree-node-row')!).backgroundColor
      }));
      expect(selected.shadow).toContain(selected.background);
      await row.evaluate((element) => element.classList.remove('selected'));
      const spacing = await nodeButton.evaluate((element) => {
        const badge = element.querySelector('.state-dot')!.getBoundingClientRect();
        const label = element
          .querySelector('.tree-node-content > span:last-child')!
          .getBoundingClientRect();
        return label.left - badge.right;
      });
      expect(spacing).toBeGreaterThanOrEqual(1.5);
      await nodeButton.screenshot({
        path: test.info().outputPath(`node-badge-${width}-${theme}.png`)
      });
      if (width < 768) {
        await page.getByRole('button', { name: '工作', exact: true }).click();
        await expect(page.locator('.sidebar-scrim')).toHaveCount(0);
        await expect(page.locator('.workspace-aside')).toBeHidden();
      }
      await networkButton.screenshot({
        path: test.info().outputPath(`tree-badge-${width}-${theme}.png`)
      });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const expandSidebar = page.getByRole('button', { name: '展开侧栏' });
  if (await expandSidebar.isVisible()) await expandSidebar.click();
  await page.evaluate(() => {
    (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(id: string, connected: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket.emitNodeConnection('node-1', false);
  });
  if (!(await nodeButton.isVisible())) await expandSidebar.click();
  await expect(nodeDot).toHaveClass(/offline/);
  await expect(nodeDot).toHaveCSS('animation-name', 'none');
  expect(await nodeDot.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(
    onlineColor
  );
  await expect(nodeButton).toHaveAttribute('aria-label', /node-1/);
});
test('Workspace HTML links from Aside sessions open the shared site', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page, true, undefined, { browser: true });
  const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  const aside = page.locator('.workspace-aside');
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'tree-2',
    runId: 'tree-run-2',
    item: {
      itemId: 'aside-html',
      kind: 'assistant_message',
      status: 'COMPLETED',
      segmentId: 'turn-tree-2:segment:0',
      segmentIndex: 0,
      payload: { text: '[Aside HTML](aside.html)', format: 'markdown', model: null }
    }
  });
  const link = aside.locator('.agent-markdown').getByRole('link', { name: 'Aside HTML' });
  await mockWorkspaceSite(page);
  const [preview] = await Promise.all([
    page.waitForEvent('popup'),
    link.click({ modifiers: ['Control'] })
  ]);
  await expect(
    preview
      .frameLocator('.html-preview-frame')
      .frameLocator('iframe[title]')
      .getByText('saved workspace-1')
  ).toBeVisible();
  await preview.close();
  await link.click();
  await expect(aside.getByRole('tab', { name: 'aside.html', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(aside.locator('.node-browser')).toHaveCount(0);
  await expect(
    aside.frameLocator('.html-preview-frame').frameLocator('iframe').getByText('saved workspace-1')
  ).toBeVisible();
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 880, height: 900 });
  await expect(aside.locator('.workbench-aside-back')).toBeInViewport();
  const sessionTab = aside.getByRole('tab', { name: /树会话 2/ });
  await expect(sessionTab).toBeVisible();
  await sessionTab.click();
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(aside.locator('.workbench-aside-back')).toBeInViewport();
});
test('Session list and Quick Open open in Main even when the session is in Aside', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page);
  const main = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  const cue = page.locator('.workbench-aside-session-location');
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  const row = page.locator('[data-session-id="tree-2"] .session-link');
  await row.click();
  await expect(main.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(row).toBeFocused();
  await expect(cue).toHaveCount(0);
  await page.locator('[data-session-id="tree-1"] .session-link').click();
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  await page.keyboard.press('Control+Shift+O');
  const quickOpen = page.locator('.quick-open-dialog');
  await quickOpen.getByRole('button', { name: '会话', exact: true }).click();
  await quickOpen.getByRole('button', { name: /^树会话 2 / }).click();
  await expect(main.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(cue).toHaveCount(0);
});
test('Explicit New keeps the Main group when a pending Aside notification finishes', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const childWatch = Promise.withResolvers<void>();
  await prepareNetwork(page, true, undefined, {
    sessionGroups: true,
    beforeSessionWatch: (id) => (id === 'tree-2' ? childWatch.promise : undefined)
  });
  const main = page.locator('.workspace-grid > .conversation-panel');
  const mainGroup = page.locator('.conversation-sidebar input[value="MAIN"]');
  const aside = page.locator('.workspace-aside');
  const now = Date.now();
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [
        {
          id: 'pending-child',
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            sessionId: 'tree-2'
          },
          kind: 'run',
          title: 'Child finished',
          message: 'Run completed',
          read: false,
          createdAt: now,
          updatedAt: now,
          expiresAt: now + 60_000
        }
      ]
    })
  );
  try {
    await expect(mainGroup).toBeChecked();
    await main.getByRole('button', { name: '查看协作网络' }).click();
    await chooseNetworkSession(page);
    await clickBrowserNotification(page, 'pending-child');
    await expect(aside.getByRole('tabpanel', { name: '树会话 2' })).toBeFocused();
    await expect(aside.locator('.conversation-loading-initial')).toBeVisible();
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(main.locator('.conversation-empty')).toBeVisible();
    await expect(mainGroup).toBeChecked();
  } finally {
    childWatch.resolve();
  }

  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(aside.locator('.conversation-loading-initial')).toHaveCount(0);
  await expect(mainGroup).toBeChecked();
  await expect(main.locator('.conversation-empty')).toBeVisible();
});
for (const mobile of [false, true]) {
  test(`Notification clicks and unread Workspace tabs locate the existing Aside on ${mobile ? 'mobile' : 'desktop'}`, async ({
    page
  }) => {
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    await prepareNetwork(page);
    const main = page.locator('.workspace-grid > .conversation-panel');
    const aside = page.locator('.workspace-aside');
    const cue = aside.locator('.workbench-aside-session-location');
    const asidePanel = aside.getByRole('tabpanel', { name: '树会话 2', exact: true });
    const mainText = main.getByText('正文 tree-1', { exact: true });
    const asideText = aside.getByText('正文 tree-2', { exact: true });
    await main.getByRole('button', { name: '查看协作网络' }).click();
    await chooseNetworkSession(page);
    await expect(asideText).toBeVisible();
    await expect(cue).toHaveCount(0);
    const hideAside = async () => {
      if (mobile) await page.goBack();
      else await main.getByRole('button', { name: '收起辅助工作面' }).click();
      await expect(asideText).toBeHidden();
      await expect(mainText).toBeVisible();
    };
    await hideAside();

    const now = Date.now();
    const target = {
      targetType: 'WORKSPACE_SESSION',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'tree-2'
    };
    const entry = (id: string) => ({
      id,
      target,
      kind: 'run',
      title: id,
      message: 'Run completed',
      read: false,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 60_000
    });
    let notifications = [entry('aside-click'), entry('same-session')];
    const reads: string[] = [];
    await page.route('**/api/notifications', (route) => json(route, { notifications }));
    await page.route(/\/api\/notifications\/aside-(click|panel)\/read$/, (route) => {
      reads.push('unexpected single read');
      return json(route, {});
    });
    await page.route('**/api/notifications/session/read', (route) => {
      reads.push(route.request().postDataJSON().sessionId);
      notifications = notifications.map((item) => ({ ...item, read: true }));
      return json(route, {});
    });
    await clickBrowserNotification(page, 'aside-click');
    await expect(asideText).toBeVisible();
    if (!mobile) {
      await expect(asidePanel).toBeFocused();
      await expectFullAsideCue(cue);
    }
    await expect(cue).toHaveCount(0);
    const tab = page.getByRole('tab', { name: /project/ });
    await expect.poll(() => reads).toEqual(['tree-2']);
    await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
    await hideAside();

    const center = page.getByRole('button', { name: '会话与通知', exact: true });
    if (!mobile) {
      notifications.push(entry('aside-panel'), entry('panel-sibling'));
      await center.click();
      const activity = page.locator('.workbench-activity-panel:visible');
      await expect(center.locator('.activity-entry-count')).toHaveText('2');
      await activity.getByRole('tab', { name: /通知/ }).click();
      await activity.getByRole('button', { name: /^aside-panel/ }).click();
      await expect(asidePanel).toBeFocused();
      await expect(cue).toBeVisible();
      await expect(cue).toHaveCount(0);
      await expect.poll(() => reads).toEqual(['tree-2', 'tree-2']);
      await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
      await hideAside();
      await page.emulateMedia({ reducedMotion: 'reduce' });
    }
    notifications.push(entry('aside-unread'));
    await center.click();
    await expect(center.locator('.activity-entry-count')).toHaveText('1');
    await center.click();
    await expect(tab.locator('.workspace-tab-unread')).toBeVisible();
    await tab.click();
    await expect(asideText).toBeVisible();
    if (!mobile) {
      await expect(asidePanel).toBeFocused();
      await expect(cue).toHaveCSS('animation-name', /aside-session-location-static/);
      await expect(cue).toHaveCount(0);
    }
    await expect
      .poll(() => reads)
      .toEqual(mobile ? ['tree-2', 'tree-2'] : ['tree-2', 'tree-2', 'tree-2']);
    await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
    await hideAside();
  });
}
test('A notification opens in Main without a cue when the desktop cannot show Aside', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareNetwork(page);
  const main = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  const childText = '正文 tree-2';
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(aside.getByText(childText, { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(aside).toBeHidden();
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  const now = Date.now();
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [
        {
          id: 'narrow',
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            sessionId: 'tree-2'
          },
          kind: 'run',
          title: 'Run completed',
          message: '',
          read: false,
          createdAt: now,
          updatedAt: now,
          expiresAt: now + 60_000
        }
      ]
    })
  );
  const reads: string[] = [];
  await page.route('**/api/notifications/session/read', (route) => {
    reads.push(route.request().postDataJSON().sessionId);
    return json(route, {});
  });
  await clickBrowserNotification(page, 'narrow');
  await expect.poll(() => reads).toEqual(['tree-2']);
  await expect(main.getByText(childText, { exact: true })).toBeVisible();
  const cue = aside.locator('.workbench-aside-session-location');
  await expect(cue).toHaveCount(0);

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(aside.getByText(childText, { exact: true })).toBeVisible();
  await expect(cue).toHaveCount(0);
});
test('live collaboration network uses Workspace Watch and routes nodes to Aside or Main', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { queries, legacyTreeReads } = await prepareNetwork(page);
  const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
  const header = main.locator('.conversation-header');
  const title = header.locator('.conversation-title-button');
  const networkButton = main.getByRole('button', { name: '查看协作网络' });
  const tools = header.locator('.conversation-header-tools');
  const asideToggle = tools.getByRole('button', { name: '收起辅助工作面' });
  const aside = page.locator('.workspace-aside');
  const buttons = tools.getByRole('button');
  await expect(buttons).toHaveCount(3);
  await expect(buttons.nth(0)).toHaveAccessibleName('在当前会话中查找');
  await expect(buttons.nth(1)).toHaveAccessibleName('查看协作网络');
  await expect(buttons.nth(2)).toHaveAccessibleName('收起辅助工作面');
  await expect(asideToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(asideToggle).toHaveAttribute('aria-controls', (await aside.getAttribute('id'))!);
  await expect(header).not.toContainText('tree-1');
  await expect(header).toHaveCSS('border-bottom-width', '0px');
  const scroll = main.locator('.conversation-scroll');
  await expect(scroll).toHaveCSS(
    'padding-top',
    await page
      .locator('html')
      .evaluate((el) => `${parseFloat(getComputedStyle(el).fontSize) / 2}px`)
  );
  // The transparent title overlays the scroll area so the native scrollbar stays reachable.
  await expect(header).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(main).toHaveCSS(
    'background-color',
    await scroll.evaluate((el) => getComputedStyle(el).backgroundColor)
  );
  const [headerBox, titleBox, networkBox] = await Promise.all([
    header.boundingBox(),
    title.boundingBox(),
    networkButton.boundingBox()
  ]);
  if (!headerBox || !titleBox || !networkBox) throw new Error('Missing header geometry');
  expect(headerBox.height).toBeLessThanOrEqual(52);
  expect(networkBox.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width);
  expect(networkBox.y + networkBox.height / 2).toBeCloseTo(titleBox.y + titleBox.height / 2, 0);
  expect(networkBox.y + networkBox.height).toBeLessThan(headerBox.y + headerBox.height);
  await main.screenshot({
    path: test.info().outputPath('conversation-header-desktop.png'),
    animations: 'disabled'
  });
  await asideToggle.click();
  await expect(aside).toBeHidden();
  await expect(networkButton.locator('.collaboration-active-indicator')).toBeVisible();
  await networkButton.click();
  const network = networkDialog(page);
  await expect(network.locator('.network-node-title')).toHaveText([
    '树会话 1',
    '树会话 2',
    '树会话 3'
  ]);
  await expect.poll(() => queries.some((query) => query.treeAnchor === 'tree-1')).toBe(true);
  const child = network.locator('[data-network-node="tree-2"]');
  await child.locator('.network-node').hover();
  const actions = child.locator('.network-node-more');
  await expect(actions).toHaveClass(/mar-icon-action/);
  await actions.click();
  await expect(
    page.getByRole('menuitem', { name: '在侧栏打开' }).locator('[data-mar-icon="split"]')
  ).toHaveCount(1);
  await page.getByRole('menuitem', { name: '在侧栏打开' }).click();
  await expect(
    page.locator('.workspace-aside').getByText('正文 tree-2', { exact: true })
  ).toBeVisible();
  await expect(network).toHaveCount(0);
  await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
  await page.locator('.workspace-aside').getByRole('button', { name: '查看协作网络' }).click();
  await expect(network.locator('[data-network-node="tree-1"]')).toContainText('树会话 1');
  await network.locator('[data-network-node="tree-3"] .network-node').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '在主工作面打开' }).click();
  await expect(page.getByText('正文 tree-3', { exact: true })).toBeVisible();
  await expect(network).toHaveCount(0);
  await page.locator('.workspace-aside .conversation-title-button').click();
  const asideTitleMenu = page.locator('.conversation-title-menu:visible');
  await expect(asideTitleMenu.getByRole('menuitem', { name: '复制会话 ID' })).toBeVisible();
  await expect(asideTitleMenu.getByRole('menuitem', { name: listOnlySessionActions })).toHaveCount(
    0
  );
  await page.keyboard.press('Escape');
  await expect(page.locator('.workspace-grid > .conversation-panel')).toContainText('正文 tree-3');
  await expect(page.locator('.workspace-aside')).toContainText('正文 tree-2');
  const mainHeader = page.locator('.workspace-grid > .conversation-panel .conversation-header');
  const collapse = mainHeader.getByRole('button', { name: '收起辅助工作面' });
  await collapse.press('Space');
  const expand = mainHeader.getByRole('button', { name: '打开辅助工作面' });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(expand).toBeFocused();
  await expect(aside).toBeHidden();
  await expand.press('Enter');
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect(collapse).toHaveAttribute('aria-expanded', 'true');
  await expect(
    aside.locator('.conversation-header').getByRole('button', { name: '收起辅助工作面' })
  ).toHaveCount(0);
  await collapse.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expand.click();
  const filesTab = aside.getByRole('tab', { name: '文件', exact: true });
  await filesTab.click();
  await expect(filesTab).toHaveAttribute('aria-selected', 'true');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(aside).toBeHidden();
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expand.click();
  await expect(filesTab).toHaveAttribute('aria-selected', 'true');
  expect(legacyTreeReads()).toBe(0);
});
test('Mobile session title opens its actions without overlapping the collaboration network', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await prepareNetwork(page);
  const header = page.locator('.conversation-header');
  const title = header.locator('.conversation-title-button');
  const entry = header.getByRole('button', { name: '查看协作网络' });
  const tools = header.locator('.conversation-header-tools');
  await expect(tools.getByRole('button')).toHaveCount(4);
  await expect(tools.locator('[data-mar-icon]')).toHaveCount(4);
  const icons = await tools
    .locator('[data-mar-icon]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-mar-icon')));
  expect(icons).toEqual(['queue', 'search', 'collaboration-network', 'panel-right']);
  const [titleBounds, networkBounds, listBounds, searchBounds, asideBounds, headerBounds] =
    await Promise.all([
      title.boundingBox(),
      entry.boundingBox(),
      tools.getByRole('button', { name: '打开会话列表' }).boundingBox(),
      tools.getByRole('button', { name: '在当前会话中查找' }).boundingBox(),
      tools.getByRole('button', { name: '打开辅助工作面' }).boundingBox(),
      header.boundingBox()
    ]);
  const titleGap = listBounds!.x - (titleBounds!.x + titleBounds!.width);
  const searchGap = searchBounds!.x - (listBounds!.x + listBounds!.width);
  const networkGap = networkBounds!.x - (searchBounds!.x + searchBounds!.width);
  const toolsGap = asideBounds!.x - (networkBounds!.x + networkBounds!.width);
  const rightInset = headerBounds!.x + headerBounds!.width - (asideBounds!.x + asideBounds!.width);
  // Compact header tools have adjacent, non-overlapping touch targets.
  expect(searchGap).toBe(0);
  expect(networkGap).toBe(0);
  expect(networkGap).toBeCloseTo(toolsGap, 1);
  expect(titleGap).toBeGreaterThan(networkGap);
  expect(rightInset).toBeCloseTo(titleBounds!.x - headerBounds!.x, 1);
  const scroll = page.locator(
    '.conversation-header + .conversation-scroll-region .conversation-scroll'
  );
  await expect(scroll.getByText('正文 tree-1', { exact: true })).toBeVisible();
  const topInset = await scroll.evaluate(
    (element) =>
      parseFloat(getComputedStyle(element).paddingBlockStart) /
      parseFloat(getComputedStyle(document.documentElement).fontSize)
  );
  expect(topInset).toBeCloseTo(0.5);
  await page.screenshot({
    path: testInfo.outputPath('conversation-header-mobile.png'),
    animations: 'disabled'
  });
  await title.click();
  const titleMenu = page.locator('.conversation-title-menu');
  const actions = titleMenu.getByRole('menuitem');
  await expect(actions).toHaveText(['分享对话', '重命名', '查看协作网络', '复制会话 ID']);
  await expect(entry).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('conversation-title-menu-mobile.png'),
    animations: 'disabled'
  });
  await titleMenu.getByRole('menuitem', { name: '查看协作网络' }).click();
  const networkPopup = networkDialog(page);
  await expect(networkPopup).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(networkPopup).toHaveCount(0);
  await title.click();
  await expect(titleMenu).toBeVisible();
  await expect(networkPopup).toHaveCount(0);
  await titleMenu.getByRole('menuitem', { name: '查看协作网络' }).click();
  await expect(networkPopup).toBeVisible();
  await page.keyboard.press('Escape');
  await header.getByRole('button', { name: '打开会话列表' }).click();
  const listRow = page.locator('[data-session-id="tree-1"]');
  await listRow.hover();
  await listRow.locator('.session-more-button').click();
  const rowMenu = page.locator('.session-action-menu:visible');
  await expect(rowMenu.getByRole('menuitem')).toHaveText([
    '在侧栏打开',
    '在主工作面打开',
    '置顶',
    '分享对话',
    '重命名',
    '查看协作网络',
    '复制会话 ID',
    '删除'
  ]);
  await rowMenu.getByRole('menuitem', { name: '在主工作面打开' }).click();
  await expect(title).toBeVisible();
  await title.click();
  await titleMenu.getByRole('menuitem', { name: '重命名', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '重命名会话' }).getByRole('textbox')).toHaveValue(
    '树会话 1'
  );
  await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
  await header.getByRole('button', { name: '打开会话列表' }).click();
  await listRow.hover();
  await listRow.locator('.session-more-button').click();
  await rowMenu.getByRole('menuitem', { name: '在侧栏打开' }).click();
  await expect(page.locator('.workspace-aside')).toContainText('正文 tree-1');
  await expect(page.locator('.workspace-aside .conversation-title-button')).toBeVisible();
});
