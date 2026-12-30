import './support/web-workspace-state-fixture.js';
import { expect, test } from '@playwright/test';
import { mockConsoleApi, mockEmptyWorkspaceFiles, json } from './support/web-console-api.js';

test('Offline Nodes preserve their offline state and consistently degrade to read-only', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    writes,
    'GIT_WORKSPACE',
    false
  );

  await page.addInitScript(() => {
    localStorage.setItem(
      'mar.account.v1.1.mar.workbench.selection.v1',
      JSON.stringify({ workspace: { nodeId: 'node-1', workspaceId: 'workspace-1' } })
    );
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await expect(page.locator('.workspace-tree .state-dot.offline')).toBeVisible();
  const placeholder = page.locator('.workspace-offline-placeholder');
  await expect(placeholder).toBeVisible();
  await expect(placeholder).toHaveText('节点离线，点击重试');
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(page.locator('.workspace-selection-panel')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '登记工作区', exact: true })).toHaveCount(0);
  await expect(page.locator('.mar-message')).toHaveCount(0);

  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.reload();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await expect(placeholder).toHaveText('Node offline. Retry');
  await expect(page.locator('.mar-message')).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath('offline-node-desktop.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(placeholder).toBeVisible();
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  const bounds = await placeholder.boundingBox();
  const messageBounds = await placeholder.locator('.workspace-offline-message').boundingBox();
  expect(bounds!.width).toBeLessThanOrEqual(390);
  expect(
    Math.abs(messageBounds!.x + messageBounds!.width / 2 - bounds!.x - bounds!.width / 2)
  ).toBeLessThan(2);
  expect(
    Math.abs(messageBounds!.y + messageBounds!.height / 2 - bounds!.y - bounds!.height / 2)
  ).toBeLessThan(2);
  await page.screenshot({
    path: test.info().outputPath('offline-node-mobile.png'),
    animations: 'disabled'
  });
  expect(writes).toHaveLength(0);
});
test('Refreshing online Node capabilities does not briefly show unknown-capability degradation', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let releaseCapability!: () => void;
  const capabilityReady = new Promise<void>((resolve) => {
    releaseCapability = resolve;
  });
  await page.route('**/api/nodes/node-1/workbench-capabilities', async (route) => {
    await capabilityReady;
    await json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        terminal: {
          available: true,
          reasonCode: null,
          supportsReplay: true,
          supportsTakeover: true,
          profiles: []
        }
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

  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  releaseCapability();
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
});
test('Node reconnection and page realtime recovery resynchronize Node facts and Workbench capabilities', async ({
  page
}) => {
  // Leave room for the desktop Aside's wider Terminal mode before testing reconnection.
  await page.setViewportSize({ width: 1440, height: 900 });
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  let capabilityRequests = 0;
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) => {
    capabilityRequests += 1;
    return json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        terminal: {
          available: true,
          reasonCode: null,
          supportsReplay: true,
          supportsTakeover: true,
          profiles: []
        }
      }
    });
  });
  let nodeConnected = true;
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.9.6',
          nodeVersion: 'v24.15.0',
          connected: nodeConnected,
          disabled: false,
          capabilities: {
            codex: { available: true, version: '0.146' },
            claudeCode: { available: true, version: '2.1' }
          }
        }
      ]
    })
  );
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
  await expect.poll(() => capabilityRequests).toBeGreaterThan(0);
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  const terminalDock = page.locator('.terminal-dock');
  await expect(terminalDock).toHaveCount(0);
  await page.locator('.workspace-aside').getByRole('button', { name: '添加辅助面标签页' }).click();
  await page.getByRole('menuitem', { name: '终端', exact: true }).click();
  await expect(terminalDock).toBeVisible();
  const grid = page.locator('.workspace-grid');
  await grid.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  const mainBounds = await grid.locator('> .conversation-panel').boundingBox();

  const initialCapabilityRequests = capabilityRequests;
  await page.evaluate(() => {
    const mock = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(nodeId: string, connected: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    mock.emitNodeConnection('node-1', false);
  });
  const placeholder = page.locator('.workspace-offline-placeholder');
  await expect(placeholder).toBeVisible();
  const offlineMainBounds = await placeholder.boundingBox();
  expect(offlineMainBounds?.x).toEqual(mainBounds!.x);
  expect(offlineMainBounds?.width).toEqual(mainBounds!.width);
  await expect(placeholder).toHaveText('节点离线，点击重试');
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(page.locator('.workspace-grid')).toHaveCount(1);
  await expect(grid.locator('> .conversation-panel')).toBeHidden();
  await expect(grid.locator('.workspace-aside')).toHaveAttribute('inert', '');
  await expect(terminalDock).toHaveCount(1);
  await expect(terminalDock).toBeVisible();
  await expect(terminalDock).toHaveAttribute('inert', '');

  // A wide Terminal must yield space when the offline desktop is narrowed.
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect.poll(() => placeholder.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(360);
  await expect(placeholder).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(() => placeholder.evaluate((el) => el.clientWidth)).toBe(mainBounds!.width);

  await page.evaluate(() => {
    const mock = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(nodeId: string, connected: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    mock.emitNodeConnection('node-1', true);
  });
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(placeholder).toHaveCount(0);
  await expect(page.locator('.workspace-grid')).toBeVisible();
  await expect(terminalDock).toBeVisible();

  expect(capabilityRequests).toBe(initialCapabilityRequests + 1);
  nodeConnected = false;
  await page.evaluate(() => {
    const mock = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          resumeAsResumed: boolean;
          closeActive(): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    mock.resumeAsResumed = true;
    mock.closeActive();
  });
  await expect(placeholder).toBeVisible();
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(terminalDock).toHaveCount(1);
  await expect(terminalDock).toBeVisible();
  await expect(terminalDock).toHaveAttribute('inert', '');
  await expect(page.locator('.workspace-grid')).toHaveCount(1);
  await expect(grid.locator('> .conversation-panel')).toBeHidden();
  await expect(grid.locator('.workspace-aside')).toHaveAttribute('inert', '');

  // Simulate an offline tab whose Workspace metadata is no longer loaded.
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    nodeConnected ? route.fallback() : json(route, { workspaces: [] })
  );
  await page.reload();
  await page.getByRole('tab', { name: 'project', exact: true }).click();
  await expect(placeholder).toBeVisible();
  await expect(placeholder).toHaveText('节点离线，点击重试');
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await expect(terminalDock).toBeHidden();
  await expect(page.locator('.workspace-selection-panel')).toHaveCount(0);

  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.reload();
  await page.getByRole('tab', { name: 'project', exact: true }).click();
  await expect(placeholder).toHaveText('Node offline. Retry');
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath('offline-workspace-desktop.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(placeholder).toBeVisible();
  const placeholderBounds = await placeholder.boundingBox();
  expect(placeholderBounds!.width).toBeLessThanOrEqual(390);
  const retry = placeholder.getByRole('button', { name: 'Node offline. Retry' });
  const messageBounds = await retry.boundingBox();
  expect(messageBounds!.width).toBeLessThanOrEqual(placeholderBounds!.width);
  await page.screenshot({
    path: test.info().outputPath('offline-workspace-mobile.png'),
    animations: 'disabled'
  });

  const inventory = page.waitForResponse('**/api/nodes');
  await retry.click();
  await inventory;
  await expect(retry).toBeEnabled();
  await expect(placeholder).toHaveText('Node offline. Retry');

  nodeConnected = true;
  await page.evaluate(() => {
    const mock = (
      window as unknown as {
        __consoleMockWorkbenchWebSocket: {
          emitNodeConnection(nodeId: string, connected: boolean): void;
        };
      }
    ).__consoleMockWorkbenchWebSocket;
    mock.emitNodeConnection('node-1', true);
  });
  await expect(placeholder).toHaveCount(0);
  await expect(page.locator('.workspace-grid')).toBeVisible();
});
test('Switching Git Workspaces immediately uses the target current branch without manual refresh', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockEmptyWorkspaceFiles(page, ['workspace-1', 'workspace-2']);
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        {
          id: 'workspace-1',
          path: '/master-project',
          kind: 'GIT_WORKSPACE',
          gitSummary: { branch: 'master' }
        },
        {
          id: 'workspace-2',
          path: '/develop-project',
          kind: 'GIT_WORKSPACE',
          gitSummary: { branch: 'master' }
        }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
    json(route, { branch: 'master', changes: [] })
  );
  await page.route(/\/api\/workspaces\/workspace-2\/changes(?:\?.*)?$/, (route) =>
    json(route, { branch: 'develop', changes: [] })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await expect(tree.locator('.tree-node-row.selected')).toHaveCount(0);
  expect(
    await tree
      .locator('.tree-node-row')
      .evaluate((element) => getComputedStyle(element, '::before').content)
  ).toBe('none');
  await tree.getByRole('button', { name: 'master-project' }).click();
  const selectedWorkspace = tree.locator('.workspace-branches > li.selected');
  await expect(selectedWorkspace).toHaveCSS('box-shadow', 'none');
  expect(
    await selectedWorkspace.evaluate((element) => getComputedStyle(element, '::before').content)
  ).toBe('none');
  await expect(page.locator('.workspace-branch-tag')).toHaveText('master');

  const search = page.locator('.session-search input');
  await search.fill('unsubmitted master query');
  await tree.getByRole('button', { name: 'develop-project' }).click();

  const branch = page.locator('.workspace-branch-tag');
  await expect(branch).toHaveText('develop');
  await expect(search).toHaveValue('');
  await expect(branch.getByRole('img', { name: 'Git' })).toBeVisible();
  const sidebar = page.locator('.conversation-sidebar');
  await sidebar.screenshot({
    path: testInfo.outputPath('git-branch-desktop.png'),
    animations: 'disabled'
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '打开会话列表' }).click();
  await expect(branch).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    path: testInfo.outputPath('git-branch-mobile.png'),
    animations: 'disabled'
  });
});
test('Workspace Tabs support Alt switching and Alt+W closure while bulk close preserves pinned tabs', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockEmptyWorkspaceFiles(page, ['workspace-2', 'workspace-3']);
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [1, 2, 3].map((index) => ({
        id: `workspace-${index}`,
        path: `/project-${index}`,
        kind: 'DIRECTORY'
      }))
    })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  for (const index of [3, 2, 1])
    await tree.getByRole('button', { name: `project-${index}` }).click();

  await page.getByRole('tab', { name: /project-1/ }).click();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(page.getByRole('tab', { name: /project-3/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.keyboard.press('Alt+ArrowRight');
  await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.keyboard.press('Control+2');
  await expect(page.getByRole('tab', { name: /project-2/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );

  const composer = page.getByRole('textbox', { name: '输入消息' });
  const dispatchCtrlClose = (shiftKey: boolean) =>
    page.evaluate((shift) => {
      const event = new KeyboardEvent('keydown', {
        key: 'w',
        code: 'KeyW',
        ctrlKey: true,
        shiftKey: shift,
        bubbles: true,
        cancelable: true
      });
      document.activeElement?.dispatchEvent(event);
      return event.defaultPrevented;
    }, shiftKey);
  for (const [key, index] of [
    ['Control+Tab', 3],
    ['Control+Shift+Tab', 2],
    ['Alt+ArrowRight', 3],
    ['Alt+ArrowLeft', 2],
    ['Control+1', 1],
    ['Control+2', 2]
  ] as const) {
    await composer.focus();
    await page.keyboard.press(key);
    await expect(page.getByRole('tab', { name: new RegExp(`project-${index}`) })).toHaveAttribute(
      'aria-selected',
      'true'
    );
  }
  await composer.focus();
  expect(
    await page.evaluate(() => {
      const event = new KeyboardEvent('keydown', {
        key: '2',
        code: 'Digit2',
        ctrlKey: true,
        repeat: true,
        bubbles: true,
        cancelable: true
      });
      document.activeElement?.dispatchEvent(event);
      return event.defaultPrevented;
    })
  ).toBe(true);
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('tab', { name: /project-2/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(composer).not.toBeFocused();

  await page.getByRole('tab', { name: /project-1/ }).click();
  const existingSession = page.locator('.session-link').first();
  for (const modifier of ['Alt', 'Control']) {
    await existingSession.click();
    await expect(page.locator('.session-link.selected')).toHaveCount(1);
    await composer.focus();
    await page.keyboard.press(`${modifier}+n`);
    await expect(page.locator('.session-link.selected')).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(composer).toBeFocused();
  }
  await page.getByRole('tab', { name: /project-2/ }).click();

  await page.getByRole('tab', { name: /project-1/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '固定', exact: true }).click();
  await page.getByRole('tab', { name: /project-1/ }).click();
  await composer.focus();
  expect(await dispatchCtrlClose(false)).toBe(true);
  await page.keyboard.press('Alt+w');
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(3);
  await page.getByRole('tab', { name: /project-2/ }).click();
  await composer.focus();
  expect(await dispatchCtrlClose(false)).toBe(true);
  await expect(page.getByRole('tab', { name: /project-2/ })).toHaveCount(0);
  await tree.getByRole('button', { name: 'project-2' }).click();
  await page.getByRole('tab', { name: /project-2/ }).focus();
  await page.getByRole('tab', { name: /project-3/ }).click();
  await page.getByRole('tab', { name: /project-2/ }).click();
  await composer.focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tab', { name: /project-2/ })).toBeVisible();
  await page.keyboard.press('Alt+w');
  await expect(page.getByRole('tab', { name: /project-2/ })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /project-3/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.getByRole('tab', { name: /project-1/ }).click();
  await composer.focus();
  expect(await dispatchCtrlClose(false)).toBe(true);
  await page.keyboard.press('Alt+w');
  await expect(page.getByRole('tab', { name: /project-1/ })).toBeVisible();
  await page.keyboard.press('Alt+Shift+w');
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(1);
  for (const index of [2, 3]) await tree.getByRole('button', { name: `project-${index}` }).click();
  await composer.fill('Unsent workspace draft');
  expect(await dispatchCtrlClose(true)).toBe(true);
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(2);
  await expect(page.getByRole('tab', { name: /project-3/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(composer).toHaveValue('Unsent workspace draft');
  await expect(composer).toBeFocused();
  expect(await dispatchCtrlClose(false)).toBe(true);
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(1);
  await composer.focus();
  const singleTabActivity = await page.evaluate(
    () =>
      JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]')[0]
        ?.lastActiveAt
  );
  expect(singleTabActivity).toBeGreaterThan(0);
  for (const key of ['ArrowLeft', 'ArrowRight', 'Tab']) {
    for (const repeat of [false, true]) {
      expect(
        await page.evaluate(
          ({ key, repeat }) => {
            const event = new KeyboardEvent('keydown', {
              key,
              code: key,
              altKey: key !== 'Tab',
              ctrlKey: key === 'Tab',
              repeat,
              bubbles: true,
              cancelable: true
            });
            document.activeElement?.dispatchEvent(event);
            return event.defaultPrevented;
          },
          { key, repeat }
        )
      ).toBe(true);
    }
  }
  expect(
    await page.evaluate(
      () =>
        JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]')[0]
          ?.lastActiveAt
    )
  ).toBe(singleTabActivity);
  await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.getByRole('button', { name: '取消固定 project-1', exact: true }).click();
  await composer.focus();
  expect(await dispatchCtrlClose(true)).toBe(true);
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(1);
  expect(await dispatchCtrlClose(false)).toBe(true);
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(0);

  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByText('快捷键', { exact: true }).last().click();
  expect(await dispatchCtrlClose(false)).toBe(true);
  expect(await dispatchCtrlClose(true)).toBe(false);
  await expect(page.getByText('工作区：切换到前一个或后一个标签（首尾循环）')).toBeVisible();
  await expect(page.getByText('工作区：切换到下一个或前一个标签（首尾循环）')).toBeVisible();
  await expect(page.getByText('工作区：按序号切换标签')).toBeVisible();
  await expect(
    page.locator('.shortcut-list > div').filter({ hasText: '工作区：按序号切换标签' }).locator('dt')
  ).toHaveText('Ctrl+1…9');
  await expect(page.getByText('工作区：新建会话')).toBeVisible();
  await expect(
    page.locator('.shortcut-list > div').filter({ hasText: '工作区：新建会话' }).locator('dt')
  ).toHaveText('Alt+N / Ctrl+N');
  await expect(
    page.getByText(
      '标签：优先关闭焦点所在 Aside 的会话/Browser，否则关闭当前非固定工作区（Composer 内也生效；其他输入框、终端或弹窗除外）'
    )
  ).toBeVisible();
  await expect(
    page.getByText(
      '工作区：关闭除当前标签外的所有非固定标签（Aside 内不执行；Main Composer 内也生效；其他输入框、终端或弹窗除外）'
    )
  ).toBeVisible();
  await expect(page.getByText('文本文件或 Diff：切换编辑/只读，或打开文本标签')).toBeVisible();
});
for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`Workspace Tab pinning, cross-region drag unpinning, and context menus: ${locale}`, async ({
    page
  }) => {
    const labels =
      locale === 'zh-CN'
        ? {
            enter: '进入控制台',
            work: '工作',
            previous: '前移',
            next: '后移',
            close: '关闭',
            pin: '固定',
            unpin: '取消固定'
          }
        : {
            enter: 'Open console',
            work: 'Work',
            previous: 'Move left',
            next: 'Move right',
            close: 'Close',
            pin: 'Pin',
            unpin: 'Unpin'
          };
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await mockEmptyWorkspaceFiles(page, ['workspace-2', 'workspace-3']);
    await page.route('**/api/workspaces?nodeId=node-1', (route) =>
      json(route, {
        workspaces: [1, 2, 3].map((index) => ({
          id: `workspace-${index}`,
          path: `/project-${index}`,
          kind: 'DIRECTORY'
        }))
      })
    );
    await page.goto('/console');
    await page.getByRole('button', { name: labels.enter, exact: true }).click();
    await page.getByRole('button', { name: labels.work, exact: true }).click();
    const tree = page.locator('.workspace-tree');
    await tree.getByRole('button', { name: /node-1/ }).click();
    for (const index of [3, 2, 1])
      await tree.getByRole('button', { name: `project-${index}`, exact: true }).click();

    const tab = (index: number) => page.getByRole('tab', { name: new RegExp(`project-${index}`) });
    const order = () => page.locator('.workspace-tab-content > span').allTextContents();
    const previous = page.getByRole('menuitem', { name: labels.previous, exact: true });
    const next = page.getByRole('menuitem', { name: labels.next, exact: true });
    const close = page.getByRole('menuitem', { name: labels.close, exact: true });
    const activity = () =>
      page.evaluate(() => {
        const tabs = JSON.parse(
          localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]'
        ) as {
          id: string;
          lastActiveAt: number;
        }[];
        return Object.fromEntries(tabs.map((item) => [item.id, item.lastActiveAt]));
      });
    await tab(3).click();
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(order).toEqual(['project-1', 'project-2', 'project-3']);
    await expect(tab(3)).toBeFocused();
    await tree.getByRole('button', { name: 'project-2', exact: true }).click();
    await expect.poll(order).toEqual(['project-2', 'project-1', 'project-3']);
    await tree.getByRole('button', { name: 'project-1', exact: true }).click();
    await expect.poll(order).toEqual(['project-1', 'project-2', 'project-3']);
    await page.keyboard.press('Control+3');
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');
    const originalActivity = await activity();
    await tab(1).click({ button: 'right' });
    await expect(previous).toHaveAttribute('aria-disabled', 'true');
    await expect(next).toBeEnabled();
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');
    await next.click();
    await expect.poll(order).toEqual(['project-2', 'project-1', 'project-3']);
    expect(await activity()).toEqual(originalActivity);
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');
    await tab(1).click({ button: 'right' });
    await previous.click();
    await expect.poll(order).toEqual(['project-1', 'project-2', 'project-3']);

    await tab(3).click({ button: 'right' });
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    await expect(close).toBeHidden();
    await expect(tab(3)).toBeVisible();
    await tab(1).click({ button: 'right' });
    await page.locator('.workspace-tree').click({ position: { x: 5, y: 5 } });
    await expect(close).toBeHidden();

    await tab(1).click({ button: 'right' });
    await tab(2).click({ button: 'right' });
    await previous.click();
    await expect.poll(order).toEqual(['project-2', 'project-1', 'project-3']);
    await page.reload();
    await expect.poll(order).toEqual(['project-2', 'project-1', 'project-3']);
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');

    const dragTab = async (source: number, target: number, after: boolean) => {
      const sourceBox = await tab(source).locator('..').boundingBox();
      const targetBox = await tab(target).locator('..').boundingBox();
      if (sourceBox === null || targetBox === null) throw new Error('Workspace Tab bounds missing');
      await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        targetBox.x + (after ? targetBox.width - 2 : 2),
        targetBox.y + targetBox.height / 2,
        { steps: 5 }
      );
      await page.mouse.up();
    };
    const beforePinActivity = await activity();
    await tab(2).click({ button: 'right' });
    const pinMenuIcon = page
      .getByRole('menuitem', { name: labels.pin, exact: true })
      .locator('svg');
    await expect(pinMenuIcon).toBeVisible();
    const pinIconMarkup = await pinMenuIcon.innerHTML();
    await page.getByRole('menuitem', { name: labels.pin, exact: true }).click();
    await tab(3).click({ button: 'right' });
    await page.getByRole('menuitem', { name: labels.pin, exact: true }).click();
    await expect.poll(order).toEqual(['project-2', 'project-3', 'project-1']);
    await expect(tab(2).locator('..').locator('.tab-close')).toHaveCount(0);
    await expect(tab(2).locator('..').locator('.tab-pin')).toBeVisible();
    expect(await tab(2).locator('..').locator('.tab-pin svg').innerHTML()).toBe(pinIconMarkup);
    await tab(2).click({ button: 'right' });
    const unpinMenuIcon = page
      .getByRole('menuitem', { name: labels.unpin, exact: true })
      .locator('svg');
    await expect(unpinMenuIcon).toBeVisible();
    await expect(
      page
        .getByRole('menuitem', { name: labels.unpin, exact: true })
        .locator('[data-mar-icon="pin-off"]')
    ).toBeVisible();
    await expect(close).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    await dragTab(2, 3, true);
    await expect.poll(order).toEqual(['project-3', 'project-2', 'project-1']);
    await expect(tab(2).locator('..')).toHaveClass(/pinned/);
    await dragTab(1, 3, false);
    await expect.poll(order).toEqual(['project-1', 'project-3', 'project-2']);
    await expect(tab(1).locator('..').locator('.tab-pin')).toBeVisible();
    await tab(1).locator('..').locator('.tab-pin').click();
    await expect.poll(order).toEqual(['project-3', 'project-2', 'project-1']);
    await tab(1).click({ button: 'right' });
    await expect(previous).not.toHaveAttribute('aria-disabled', 'true');
    await previous.click();
    await expect.poll(order).toEqual(['project-3', 'project-1', 'project-2']);
    await expect(tab(1).locator('..').locator('.tab-pin')).toBeVisible();
    await tab(1).locator('..').locator('.tab-pin').click();
    await expect.poll(order).toEqual(['project-3', 'project-2', 'project-1']);
    await dragTab(2, 1, true);
    await expect.poll(order).toEqual(['project-3', 'project-1', 'project-2']);
    await expect(tab(2).locator('..').locator('.tab-close')).toBeVisible();
    await expect(tab(2).locator('..').locator('.tab-pin')).toHaveCount(0);
    expect(await activity()).toEqual(beforePinActivity);
    await page.reload();
    await expect.poll(order).toEqual(['project-3', 'project-1', 'project-2']);
    await expect(tab(3).locator('..').locator('.tab-pin')).toBeVisible();
    await tab(3).click({ button: 'right' });
    await page.getByRole('menuitem', { name: labels.unpin, exact: true }).click();
    await tab(2).click({ button: 'right' });
    await page.getByRole('menuitem', { name: labels.pin, exact: true }).click();
    await tab(2).locator('..').locator('.tab-pin').click();
    await expect(tab(2).locator('..').locator('.tab-close')).toBeVisible();
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');

    await tab(1).click({ button: 'right' });
    await close.click();
    await expect(tab(1)).toHaveCount(0);
    await expect(tab(3)).toHaveAttribute('aria-selected', 'true');
    await tab(3).click({ button: 'right' });
    await close.click();
    await expect(tab(3)).toHaveCount(0);
    await expect(tab(2)).toHaveAttribute('aria-selected', 'true');
    await tab(2).click({ button: 'right' });
    await expect(previous).toHaveAttribute('aria-disabled', 'true');
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await close.click();
    await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(0);
    await expect(close).toBeHidden();
  });
}
for (const theme of ['daylight', 'dark'] as const) {
  test(`Pinned Workspace Tabs use ordinary colors without dividers: ${theme}`, async ({ page }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'DIRECTORY');
    await mockEmptyWorkspaceFiles(page, ['workspace-2', 'workspace-3']);
    await page.route('**/api/workspaces?nodeId=node-1', (route) =>
      json(route, {
        workspaces: [1, 2, 3].map((index) => ({
          id: `workspace-${index}`,
          path: `/project-${index}`,
          kind: 'DIRECTORY'
        }))
      })
    );
    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    const tree = page.locator('.workspace-tree');
    await tree.getByRole('button', { name: /node-1/ }).click();
    for (let index = 1; index <= 3; index++)
      await tree.getByRole('button', { name: `project-${index}`, exact: true }).click();
    const tab = (index: number) => page.getByRole('tab', { name: `project-${index}`, exact: true });
    const colors = (index: number) =>
      tab(index)
        .locator('..')
        .evaluate((element) => ({
          background: getComputedStyle(element).backgroundColor,
          image: getComputedStyle(element).backgroundImage,
          text: getComputedStyle(element.querySelector('button')!).color
        }));
    await expect(tab(1).locator('.workspace-tab-node')).toHaveText('node-1');
    await tab(1).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '固定', exact: true }).click();
    const pin = tab(1).locator('..');
    await expect(pin.locator('.tab-pin')).toBeVisible();
    await page.mouse.move(0, 0);
    expect(await colors(1)).toEqual(await colors(2));
    const separatorWidths = await pin.evaluate((element) =>
      [null, '::before', '::after'].map(
        (pseudo) => getComputedStyle(element, pseudo).borderRightWidth
      )
    );
    expect(separatorWidths).toEqual(['0px', '0px', '0px']);
    await tab(1).hover();
    const hoverColors = await colors(1);
    await tab(2).hover();
    expect(await colors(2)).toEqual(hoverColors);
    await tab(1).click();
    await page.mouse.move(0, 0);
    const activeColors = await colors(1);
    await pin.locator('.tab-pin').click();
    await page.mouse.move(0, 0);
    expect(await colors(1)).toEqual(activeColors);
    await expect(tab(1)).toHaveAttribute('aria-selected', 'true');
    await tab(1).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '固定', exact: true }).click();
    await page.mouse.move(0, 0);
    const tabList = page.locator('.workspace-tabs');
    await page.screenshot({
      path: test.info().outputPath(`workspace-shell-${theme}.png`),
      animations: 'disabled'
    });
    await expect(tabList).toHaveCSS('padding-left', '2px');
    await expect(page.locator('.workbench-tree-toggle')).toHaveCSS('width', '30px');
    await tabList.evaluate((element) => {
      element.style.maxWidth = '340px';
      element.scrollLeft = 40;
    });
    await expect.poll(() => tabList.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    await tab(2).hover();
    await page.locator('.workspace-tabs').screenshot({
      path: test.info().outputPath(`uniform-pinned-tabs-${theme}.png`),
      animations: 'disabled'
    });
  });
}
test('Pinned Workspace Tabs do not consume the eight-tab LRU quota and survive reload and bulk closure', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockEmptyWorkspaceFiles(
    page,
    Array.from({ length: 9 }, (_, index) => `workspace-${index + 2}`)
  );
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: Array.from({ length: 10 }, (_, index) => ({
        id: `workspace-${index + 1}`,
        path: `/project-${index + 1}`,
        kind: 'DIRECTORY'
      }))
    })
  );
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();

  const tree = page.locator('.workspace-tree');
  for (let index = 1; index <= 10; index += 1) {
    await tree.getByRole('button', { name: `project-${index}`, exact: true }).click();
    if (index === 1) {
      await page.getByRole('tab', { name: /^project-1(?:\s|$)/ }).click({ button: 'right' });
      await page.getByRole('menuitem', { name: '固定', exact: true }).click();
    }
  }

  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(9);
  await expect(page.getByRole('tab', { name: /^project-1(?:\s|$)/ }).locator('..')).toHaveClass(
    /pinned/
  );
  await expect(page.getByRole('tab', { name: /^project-2(?:\s|$)/ })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /^project-10(?:\s|$)/ })).toBeVisible();
  await page.reload();
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(9);
  await expect(
    page
      .getByRole('tab', { name: /^project-1(?:\s|$)/ })
      .locator('..')
      .locator('.tab-pin')
  ).toBeVisible();
  await page.setViewportSize({ width: 1000, height: 900 });
  const first = page.getByRole('tab', { name: 'project-1', exact: true });
  const last = page.getByRole('tab', { name: 'project-10', exact: true });
  const allTabs = page.getByRole('button', { name: '全部已打开工作区', exact: true });
  const oldest = page.getByRole('tab', { name: 'project-3', exact: true });
  await expect(page.locator('.workspace-tab-content > span').nth(1)).toHaveText('project-10');
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(oldest).not.toBeInViewport();
  await allTabs.click();
  await page.getByRole('menuitem', { name: /^project-3(?:\s|$)/ }).click();
  await expect(oldest).toHaveAttribute('aria-selected', 'true');
  await expect(oldest).toBeInViewport({ ratio: 0.99 });
  await expect(first).not.toBeInViewport();
  await expect(page.locator('.workspace-tab-content > span').last()).toHaveText('project-3');
  await allTabs.click();
  await page.getByRole('menuitem', { name: /^project-10(?:\s|$)/ }).click();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator('.workspace-tab-content > span').nth(1)).toHaveText('project-10');
  await expect(page.locator('.workspace-tab-content > span').last()).toHaveText('project-3');
  await expect(oldest).not.toBeInViewport();
  await page.screenshot({
    path: test.info().outputPath('scrolled-workspace-tabs.png'),
    animations: 'disabled'
  });
  await page.evaluate(() => {
    const tabs = JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]');
    localStorage.setItem(
      'mar.account.v1.1.mar.workbench.tabs.v1',
      JSON.stringify(
        tabs.map((tab: { label: string }) => ({ ...tab, pinned: tab.label !== 'project-10' }))
      )
    );
  });
  await page.reload();
  await expect(page.locator('.workspace-tab.pinned')).toHaveCount(8);
  await expect(allTabs).toBeVisible();
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(first).not.toBeInViewport();
  const labels = page.locator('.workspace-tab-content > span');
  const restoredOrder = await labels.allTextContents();
  await allTabs.click();
  await page.getByRole('menuitem', { name: /^project-1(?:\s|$)/ }).click();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(first).toBeInViewport({ ratio: 0.99 });
  await expect(last).not.toBeInViewport();
  await expect(labels).toHaveText(restoredOrder);
  await allTabs.click();
  await page.getByRole('menuitem', { name: /^project-10(?:\s|$)/ }).click();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(labels).toHaveText(restoredOrder);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(allTabs).toBeHidden();
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await expect(first).not.toBeInViewport();
  await page.screenshot({
    path: test.info().outputPath('mobile-workspace-tabs.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.evaluate(() => {
    const tabs = JSON.parse(localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]');
    localStorage.setItem(
      'mar.account.v1.1.mar.workbench.tabs.v1',
      JSON.stringify(
        tabs.map((tab: { label: string }) => ({ ...tab, pinned: tab.label === 'project-1' }))
      )
    );
  });
  await page.reload();
  await expect(page.locator('.workspace-tab.pinned')).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(last).toHaveAttribute('aria-selected', 'true');
  const more = page.locator('.workspace-tab-mobile-more');
  const closeAll = page.getByRole('menuitem', { name: '关闭全部', exact: true });
  await more.click();
  await closeAll.click();
  await expect(closeAll).toBeHidden();
  await expect(page.locator('.workspace-tab[data-tab-id]')).toHaveCount(2);
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(first.locator('..')).toHaveClass(/pinned/);
  await more.click();
  await expect(closeAll).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await last.focus();
  await page.keyboard.press('Alt+Shift+w');
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Alt+w');
  await expect(first).toHaveAttribute('aria-selected', 'true');
});
test('Admin Workbench retains at most eight ordinary Workspace Tabs with stable positions and LRU eviction', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await mockEmptyWorkspaceFiles(
    page,
    Array.from({ length: 8 }, (_, index) => `workspace-${index + 2}`)
  );
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: Array.from({ length: 9 }, (_, index) => ({
        id: `workspace-${index + 1}`,
        path: `/project-${index + 1}`,
        kind: 'DIRECTORY'
      }))
    })
  );
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();

  const tree = page.locator('.workspace-tree');
  for (let index = 1; index <= 8; index += 1) {
    await tree.getByRole('button', { name: `project-${index}` }).click();
  }

  await expect(page.locator('.workspace-tab')).toHaveCount(8);
  const desktopTabSizing = await page
    .locator('.workspace-tab')
    .first()
    .evaluate((element) => {
      const label = element.querySelector<HTMLElement>('.workspace-tab-content > span');
      if (label === null) throw new Error('Workspace tab label is missing');
      const originalLabel = label.textContent ?? '';
      const minimumWidth = element.getBoundingClientRect().width;
      label.textContent = 'adaptive-workspace-label';
      const adaptiveWidth = element.getBoundingClientRect().width;
      label.textContent = 'workspace-'.repeat(40);
      const cappedWidth = element.getBoundingClientRect().width;
      label.textContent = originalLabel;
      return {
        minimumWidth,
        adaptiveWidth,
        cappedWidth,
        maximumWidth: Number.parseFloat(getComputedStyle(element).maxWidth)
      };
    });
  expect(desktopTabSizing.minimumWidth).toBeGreaterThanOrEqual(124);
  expect(desktopTabSizing.adaptiveWidth).toBeGreaterThan(desktopTabSizing.minimumWidth);
  expect(desktopTabSizing.cappedWidth).toBeLessThanOrEqual(desktopTabSizing.maximumWidth + 1);
  const tabLabels = await page.locator('.workspace-tab-content > span').allTextContents();
  const previousLastActiveAt = await page.evaluate(() => {
    const tabs = JSON.parse(
      localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]'
    ) as {
      readonly label: string;
      readonly lastActiveAt: number;
    }[];
    return tabs.find((tab) => tab.label === 'project-1')?.lastActiveAt;
  });
  await page.getByRole('tab', { name: /project-1/ }).click();
  await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(page.locator('.workspace-tab-content > span')).toHaveText(tabLabels);
  const draggedTab = page.getByRole('tab', { name: /project-6/ }).locator('..');
  const targetTab = page.getByRole('tab', { name: /project-1/ }).locator('..');
  const draggedBox = await draggedTab.boundingBox();
  const targetBox = await targetTab.boundingBox();
  if (draggedBox === null || targetBox === null) throw new Error('Workspace Tab bounds missing');
  await page.mouse.move(draggedBox.x + draggedBox.width / 2, draggedBox.y + draggedBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + 2, targetBox.y + targetBox.height / 2, { steps: 5 });
  await page.mouse.up();
  const expectedTabLabels = [...tabLabels];
  expectedTabLabels.splice(expectedTabLabels.indexOf('project-6'), 1);
  expectedTabLabels.splice(expectedTabLabels.indexOf('project-1'), 0, 'project-6');
  await expect(page.getByRole('tab', { name: /project-1/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect
    .poll(() => page.locator('.workspace-tab-content > span').allTextContents())
    .toEqual(expectedTabLabels);
  await page.reload();
  await expect
    .poll(() => page.locator('.workspace-tab-content > span').allTextContents())
    .toEqual(expectedTabLabels);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const tabs = JSON.parse(
          localStorage.getItem('mar.account.v1.1.mar.workbench.tabs.v1') ?? '[]'
        ) as {
          readonly label: string;
          readonly lastActiveAt: number;
        }[];
        return tabs.find((tab) => tab.label === 'project-1')?.lastActiveAt;
      })
    )
    .toBeGreaterThan(previousLastActiveAt ?? 0);

  await page.getByRole('tab', { name: 'project-1', exact: true }).click();
  await expect(page.locator('.workspace-tab-content > span')).toHaveText(expectedTabLabels);
  const tabTrigger = page.getByRole('tab', { name: /project-6/ });
  const inactiveTab = tabTrigger.locator('..');
  const closeTab = inactiveTab.locator('.tab-close');
  const tabBackground = () =>
    inactiveTab.evaluate((element) => getComputedStyle(element).background);
  await page.mouse.move(0, 0);
  const restingBackground = await tabBackground();
  await tabTrigger.hover();
  const hoverBackground = await tabBackground();
  expect(hoverBackground).not.toBe(restingBackground);
  await closeTab.hover();
  expect(await tabBackground()).toBe(hoverBackground);
  await expect(closeTab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  await tree.getByRole('button', { name: 'project-9' }).click();
  await expect(page.locator('.workspace-tab')).toHaveCount(8);
  await expect(page.locator('.workspace-tabs')).toContainText('project-1');
  await expect(page.locator('.workspace-tabs')).not.toContainText('project-2');
  await expect(page.locator('.workspace-tabs')).toContainText('project-9');

  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(page.getByRole('button', { name: '向右浏览工作区标签' })).toBeVisible();
  await page.getByRole('button', { name: '全部已打开工作区' }).click();
  await expect(page.locator('.workspace-tab-menu-list')).toContainText('project-9');
  await page.locator('.workspace-tab-menu-list').getByText('project-1', { exact: true }).click();
  await expect(page.getByRole('tab', { name: 'project-1', exact: true })).toBeInViewport({
    ratio: 0.99
  });
  await expect(page.locator('.workspace-tab').first()).toContainText('project-9');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: '向右浏览工作区标签' })).toBeHidden();
  await expect(page.locator('.workspace-tab').first()).toHaveCSS('touch-action', 'pan-x');
  const mobileTabSizing = await page
    .locator('.workspace-tab')
    .first()
    .evaluate((element) => {
      const label = element.querySelector<HTMLElement>('.workspace-tab-content > span');
      if (label === null) throw new Error('Workspace tab label is missing');
      const originalLabel = label.textContent ?? '';
      const minimumWidth = element.getBoundingClientRect().width;
      label.textContent = 'adaptive-workspace-label';
      const adaptiveWidth = element.getBoundingClientRect().width;
      label.textContent = 'workspace-'.repeat(40);
      const cappedWidth = element.getBoundingClientRect().width;
      label.textContent = originalLabel;
      return {
        minimumWidth,
        adaptiveWidth,
        cappedWidth,
        maximumWidth: Number.parseFloat(getComputedStyle(element).maxWidth)
      };
    });
  expect(mobileTabSizing.minimumWidth).toBeGreaterThanOrEqual(104);
  expect(mobileTabSizing.adaptiveWidth).toBeGreaterThan(mobileTabSizing.minimumWidth);
  expect(mobileTabSizing.cappedWidth).toBeLessThanOrEqual(mobileTabSizing.maximumWidth + 1);
  const mobileTabBounds = await page
    .locator('.workspace-tab')
    .first()
    .evaluate((element) => {
      const tab = element.getBoundingClientRect();
      const trigger = element.querySelector('button[role="tab"]')?.getBoundingClientRect();
      if (trigger === undefined) throw new Error('Workspace tab trigger is missing');
      return {
        tabLeft: tab.left,
        tabWidth: tab.width,
        triggerLeft: trigger.left,
        triggerWidth: trigger.width
      };
    });
  expect(Math.abs(mobileTabBounds.tabLeft - mobileTabBounds.triggerLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(mobileTabBounds.tabWidth - mobileTabBounds.triggerWidth)).toBeLessThanOrEqual(1);
});
