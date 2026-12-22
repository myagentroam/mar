import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import {
  emitMockSessionEvent,
  fulfillMockSessionWatch,
  mockConsoleApi,
  json,
  write
} from './support/web-console-api.js';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';
import { createWorkbenchNotificationProxy } from './support/workbench-notification-proxy.js';

const systemNotificationTest = test.extend<{
  notificationProxy: Awaited<ReturnType<typeof createWorkbenchNotificationProxy>>;
}>({
  notificationProxy: async ({ baseURL }, use) => {
    if (baseURL === undefined) throw new Error('PLAYWRIGHT_BASE_URL_REQUIRED');
    const proxy = await createWorkbenchNotificationProxy(baseURL);
    try {
      await use(proxy);
    } finally {
      await proxy.close();
    }
  }
});

for (const language of [
  {
    locale: 'zh-CN',
    login: '进入控制台',
    settings: '设置',
    preferences: '通知偏好',
    system: '系统通知',
    work: '工作',
    center: '会话与通知',
    notifications: '通知'
  },
  {
    locale: 'en-US',
    login: 'Open console',
    settings: 'Settings',
    preferences: 'Notification preferences',
    system: 'System notifications',
    work: 'Work',
    center: 'Sessions & notifications',
    notifications: 'Notifications'
  }
]) {
  systemNotificationTest(
    `Opted-in desktop Agent notifications appear in the system without marking read: ${language.locale}`,
    async ({ page, notificationProxy }) => {
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      await page.route('**/api/notifications/preferences', (route) =>
        json(route, { email: false, push: false })
      );
      const initializeNotifications = (locale: string) => {
        localStorage.setItem('mar.locale.v2', locale);
        const state = {
          focused: true,
          permission: 'default' as NotificationPermission,
          permissionRequests: 0,
          records: [] as { title: string; options: NotificationOptions }[]
        };
        Object.assign(window, { __systemNotificationTest: state });
        Object.defineProperty(document, 'hasFocus', {
          configurable: true,
          value: () => state.focused
        });
        // Mock only the OS permission and display boundaries in headless Chromium.
        Object.defineProperty(Notification, 'permission', { get: () => state.permission });
        Object.defineProperty(Notification, 'requestPermission', {
          value: async () => {
            state.permissionRequests++;
            state.permission = 'granted';
            return state.permission;
          }
        });
        navigator.serviceWorker.addEventListener('message', (event) => {
          if (event.data?.type === 'test.system-notification.shown')
            state.records.push(event.data.record);
        });
      };
      await page.addInitScript(initializeNotifications, language.locale);
      const now = Date.now();
      const entry = (id: string) => ({
        id,
        kind: 'agent',
        title: `Agent: ${id}`,
        message: 'Agent notification body',
        createdAt: now,
        updatedAt: now,
        expiresAt: now + 60_000,
        read: false,
        target: {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          sessionName: 'Fixture session'
        }
      });
      let notifications: ReturnType<typeof entry>[] = [entry('initial-unread')];
      const reads: string[] = [];
      const sessionReadTargets: { nodeId: string; workspaceId: string; sessionId: string }[] = [];
      await page.route('**/api/notifications', (route) => json(route, { notifications }));
      await page.route(/\/api\/notifications\/[^/]+\/read$/, (route) => {
        const path = new URL(route.request().url()).pathname;
        reads.push(path);
        const id = path.split('/')[3];
        notifications = notifications.map((value) =>
          value.id === id ? { ...value, read: true } : value
        );
        return json(route, {});
      });
      await page.route('**/api/notifications/session/read', (route) => {
        reads.push('/api/notifications/session/read');
        const target = route.request().postDataJSON() as (typeof sessionReadTargets)[number];
        sessionReadTargets.push(target);
        notifications = notifications.map((value) => ({
          ...value,
          read:
            value.read ||
            (value.target.targetType === 'WORKSPACE_SESSION' &&
              value.target.nodeId === target.nodeId &&
              value.target.workspaceId === target.workspaceId &&
              value.target.sessionId === target.sessionId)
        }));
        return json(route, {});
      });
      await page.goto(`${notificationProxy.origin}/console`);
      await page.getByRole('button', { name: language.login, exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(
            async () => !!(await navigator.serviceWorker.getRegistration('/console'))?.active
          )
        )
        .toBe(true);
      const testState = () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __systemNotificationTest: {
                  focused: boolean;
                  permissionRequests: number;
                  records: { title: string; options: NotificationOptions }[];
                };
              }
            ).__systemNotificationTest
        );
      await page.getByRole('button', { name: language.settings, exact: true }).click();
      await page.getByRole('button', { name: language.preferences, exact: true }).click();
      expect((await testState()).permissionRequests).toBe(0);
      const system = page.getByRole('checkbox', { name: language.system, exact: true });
      await expect(system).not.toBeChecked();
      await system.click();
      await expect(system).toBeChecked();
      expect((await testState()).permissionRequests).toBe(1);
      await page.getByRole('button', { name: language.work, exact: true }).click();
      await page
        .locator('.workspace-tree')
        .getByRole('button', { name: /node-1/ })
        .click();
      await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
      const initialSession = page.locator('.session-row[data-session-id="session-1"]');
      await expect(initialSession.locator('.session-unread-label')).toBeVisible();
      await initialSession.locator('.session-link').click();
      await expect.poll(() => reads.includes('/api/notifications/session/read')).toBe(true);
      expect(sessionReadTargets).toEqual([
        { nodeId: 'node-1', workspaceId: 'workspace-1', sessionId: 'session-1' }
      ]);
      expect(notifications.find((value) => value.id === 'initial-unread')?.read).toBe(true);
      notifications = [entry('unfocused'), entry('same-session')];
      await page.evaluate((value) => {
        const w = window as unknown as {
          __systemNotificationTest: { focused: boolean };
          __consoleMockWorkbenchWebSocket: {
            instances: { url: string; readyState: number; dispatchEvent(event: Event): void }[];
          };
        };
        w.__systemNotificationTest.focused = false;
        const socket = w.__consoleMockWorkbenchWebSocket.instances.find(
          (item) => item.url.includes('/api/workbench/live') && item.readyState === 1
        );
        if (socket === undefined) throw new Error('Mock workbench connection is not ready');
        socket.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ type: 'notification.created', notification: value })
          })
        );
      }, notifications[0]);
      await page.getByRole('button', { name: language.center, exact: true }).click();
      const notificationPanel = page.locator('.workbench-activity-panel:visible');
      await notificationPanel
        .getByRole('tab', { name: language.notifications, exact: true })
        .click();
      const item = notificationPanel.getByRole('listitem').filter({ hasText: 'Agent: unfocused' });
      await expect(item).toContainText('Agent notification body');
      await expect(item).toContainText('Fixture session');
      await expect(item).toHaveClass(/unread/u);
      await expect
        .poll(async () => (await testState()).records.map(({ title }) => title))
        .toEqual(['Agent: unfocused']);
      const readsBeforeClick = reads.length;
      await page.evaluate(() => {
        const w = window as unknown as {
          __systemNotificationTest: { focused: boolean };
          __consoleMockWorkbenchWebSocket: { dispatch(frame: unknown): void };
        };
        w.__systemNotificationTest.focused = true;
        navigator.serviceWorker.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'mar.workbench.notification.click', account: 'admin', id: 'unfocused' }
          })
        );
      });
      await expect
        .poll(() => reads.slice(readsBeforeClick))
        .toEqual(['/api/notifications/session/read']);
      expect(notifications.find((value) => value.id === 'same-session')?.read).toBe(true);
    }
  );
}

// Workbench Live and the capability baseline

test('Workbench controls preserve selection, neutral action feedback, focus, and compact mobile controls', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '展开工作区' }).click();
  await page.locator('.workspace-branch-button').first().click();
  const navigation = page.getByRole('button', { name: '工作', exact: true });
  const expectSelectedNavigation = async () => {
    const colors = await navigation.evaluate((button) => {
      const reference = document.createElement('span');
      reference.style.cssText =
        'background-color: var(--mar-fill-selection); color: var(--mar-text-primary);';
      button.append(reference);
      const actual = getComputedStyle(button);
      const expected = getComputedStyle(reference);
      const result = {
        background: expected.backgroundColor,
        text: expected.color,
        radii: [
          actual.borderTopLeftRadius,
          actual.borderTopRightRadius,
          actual.borderBottomRightRadius,
          actual.borderBottomLeftRadius
        ].map(Number.parseFloat),
        leftBorder: actual.borderLeftWidth,
        bottomBorder: actual.borderBottomWidth,
        shadow: actual.boxShadow
      };
      reference.remove();
      return result;
    });
    await expect(navigation).toHaveCSS('background-color', colors.background);
    await expect(navigation).toHaveCSS('color', colors.text);
    for (const radius of colors.radii) expect(radius).toBeGreaterThan(0);
    expect(colors.leftBorder).toBe('0px');
    expect(colors.bottomBorder).toBe('0px');
    expect(colors.shadow).not.toContain('inset');
  };
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const refresh = page.getByRole('button', { name: '刷新文件', exact: true });
  await expect(refresh).toBeEnabled();
  for (const theme of ['daylight', 'dark']) {
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await page.mouse.move(0, 0);
    await expectSelectedNavigation();
    const selection = await page.locator('html').evaluate((root) => {
      const reference = document.createElement('span');
      reference.style.cssText =
        'background: var(--mar-fill-selection); color: var(--mar-text-primary);';
      root.append(reference);
      const style = getComputedStyle(reference);
      const colors = { background: style.backgroundColor, text: style.color };
      reference.remove();
      return colors;
    });
    const workspace = page.locator('.workspace-tab.active').first();
    await expect(workspace.locator('.workspace-tab-content > span')).toHaveCSS(
      'color',
      selection.text
    );
    await expect
      .poll(() => workspace.evaluate((element) => getComputedStyle(element).backgroundImage))
      .toContain(selection.background);
    const treeWorkspace = page.locator('.workspace-branches > li.selected').first();
    await expect(treeWorkspace).toHaveCSS('background-color', selection.background);
    await expect(treeWorkspace.locator('.workspace-branch-button')).toHaveCSS(
      'color',
      selection.text
    );
    await treeWorkspace.hover();
    await expect(treeWorkspace).toHaveCSS('background-color', selection.background);
    const action = await refresh.evaluate((button) => {
      const reference = document.createElement('span');
      reference.style.cssText =
        'background-color: var(--mar-action-hover-overlay); color: var(--mar-text-primary); outline-color: var(--mar-control-focus);';
      button.append(reference);
      const style = getComputedStyle(reference);
      const palette = {
        background: style.backgroundColor,
        color: style.color,
        outline: style.outlineColor
      };
      reference.remove();
      return palette;
    });
    await expect(refresh).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(refresh).not.toHaveCSS('color', action.color);
    await refresh.hover();
    await expect(refresh).toHaveCSS('background-color', action.background);
    await expect(refresh).toHaveCSS('color', action.color);
    await page.mouse.move(0, 0);
    await page.keyboard.press('Tab');
    await refresh.focus();
    await expect(refresh).toBeFocused();
    await expect
      .poll(() => refresh.evaluate((button) => button.matches(':focus-visible')))
      .toBe(true);
    await expect
      .poll(() => refresh.evaluate((button) => getComputedStyle(button).outlineStyle))
      .not.toBe('none');
    await expect(refresh).toHaveCSS('outline-color', action.outline);
    await expect(refresh).toHaveCSS('background-color', action.background);
    await refresh.evaluate((button) => (button as HTMLElement).blur());
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const mode = page.getByTestId('workbench-brand').getByRole('button');
  await expect(mode).toHaveText('工作');
  await mode.click();
  await expect(page.getByRole('menuitemradio', { name: '工作', exact: true })).toBeChecked();
  await page.keyboard.press('Escape');
  const navigationBox = await mode.boundingBox();
  expect(navigationBox).not.toBeNull();
  expect(navigationBox!.width).toBeGreaterThanOrEqual(36);
  expect(navigationBox!.height).toBeGreaterThanOrEqual(36);
  expect(navigationBox!.x).toBeGreaterThanOrEqual(0);
  expect(navigationBox!.x + navigationBox!.width).toBeLessThanOrEqual(390);
  for (const [opener, control, size] of [
    ['打开辅助工作面', refresh, 32],
    ['打开会话列表', page.getByRole('button', { name: '刷新当前工作区会话' }), 32]
  ] as const) {
    await page.getByRole('button', { name: opener, exact: true }).click();
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    expect(box?.width).toBe(size);
    expect(box?.height).toBe(size);
    const scrim = page.locator('.workspace-surface-scrim');
    await expect(scrim).toBeVisible();
    if (opener === '打开辅助工作面') {
      await page
        .locator('.workspace-aside')
        .getByRole('button', { name: '关闭工作区工具', exact: true })
        .click();
    } else {
      const bounds = await scrim.boundingBox();
      expect(bounds).not.toBeNull();
      await page.mouse.click(bounds!.x + bounds!.width - 12, bounds!.y + 64);
    }
    await expect(scrim).toHaveCount(0);
    await expect(control).toBeHidden();
  }
});

for (const recovery of [
  { label: 'Fresh connection', resumed: false, action: 'reconnect' },
  { label: 'Resumed connection', resumed: true, action: 'reconnect' },
  { label: 'Returning from background', resumed: false, action: 'visibility' },
  { label: 'Window focus restoration', resumed: false, action: 'focus' },
  { label: 'Reconnection before focus', resumed: false, action: 'late-focus' },
  { label: 'Returning to work', resumed: false, action: 'navigation' },
  { label: 'Notification center click', resumed: false, action: 'notification' }
]) {
  test(`${recovery.label} reconciles notification reads while preserving unrelated unread counts`, async ({
    page
  }) => {
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    await page.addInitScript(() => {
      Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true });
    });
    const now = Date.now();
    const target = (sessionId: string) => ({
      targetType: 'WORKSPACE_SESSION',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId
    });
    const entries = ['current-1', 'current-2', 'other'].map((id) => ({
      id,
      kind: 'run',
      title: `Completed ${id}`,
      message: 'Run completed',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 60_000,
      read: false,
      target: target(id === 'other' ? 'session-other' : 'session-1')
    }));
    let notifications: typeof entries = [];
    const readTargets: { nodeId: string; workspaceId: string; sessionId: string }[] = [];
    let listReads = 0;
    await page.route('**/api/notifications', (route) => {
      listReads += 1;
      return json(route, { notifications });
    });
    const singleReads: string[] = [];
    await page.route(/\/api\/notifications\/current-[12]\/read$/, (route) => {
      const id = new URL(route.request().url()).pathname.split('/')[3]!;
      singleReads.push(id);
      notifications = notifications.map((entry) => ({
        ...entry,
        read: entry.read || entry.id === id
      }));
      return json(route, {});
    });
    await page.route('**/api/notifications/session/read', (route) => {
      const reading = route.request().postDataJSON() as (typeof readTargets)[number];
      readTargets.push(reading);
      notifications = notifications.map((entry) => ({
        ...entry,
        read:
          entry.read ||
          (entry.target.nodeId === reading.nodeId &&
            entry.target.workspaceId === reading.workspaceId &&
            entry.target.sessionId === reading.sessionId)
      }));
      return json(route, {});
    });
    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page.getByRole('button', { name: '工作', exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    const selectedSession = page.locator('.session-row[data-session-id="session-1"] .session-link');
    const listsBeforeSelection = listReads;
    await selectedSession.click();
    await expect(selectedSession).toHaveClass(/selected/);
    await expect(page.getByRole('status', { name: '正在加载会话记录…' })).toHaveCount(0);
    expect(readTargets).toHaveLength(0);
    expect(listReads).toBe(listsBeforeSelection);
    if (recovery.action === 'notification')
      await page
        .getByRole('complementary', { name: '工作区会话' })
        .getByRole('button', { name: '新建会话', exact: true })
        .click();
    if (recovery.action === 'focus' || recovery.action === 'late-focus') {
      await page.evaluate(() =>
        Object.defineProperty(document, 'hasFocus', {
          configurable: true,
          value: () => false
        })
      );
    }
    notifications = entries;
    const center = page.getByRole('button', { name: '会话与通知', exact: true });
    await center.click();
    const activity = page.locator('.workbench-activity-panel:visible');
    await activity.getByRole('tab', { name: '通知', exact: true }).click();
    await expect(activity.getByRole('tab', { name: '通知', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(center.locator('.activity-entry-count')).toHaveText('3');
    await expect(selectedSession.locator('.session-unread-label')).toBeVisible();
    const readsBeforeRecovery = readTargets.length;
    const connectionCount = () =>
      page.evaluate(
        () =>
          (window as unknown as { __consoleMockWorkbenchWebSocket: { instances: unknown[] } })
            .__consoleMockWorkbenchWebSocket.instances.length
      );
    const connectionsBefore = await connectionCount();
    if (recovery.action === 'notification') {
      await page.getByRole('button', { name: /^Completed current-1/ }).click();
    } else if (recovery.action === 'navigation') {
      await center.click();
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await page.getByRole('button', { name: '工作', exact: true }).click();
    } else {
      if (recovery.action === 'late-focus')
        notifications = [
          ...notifications,
          { ...entries[2]!, id: 'recovery-snapshot', title: 'Recovered snapshot' }
        ];
      await page.evaluate(({ resumed, action }) => {
        const mock = (
          window as unknown as {
            __consoleMockWorkbenchWebSocket: { resumeAsResumed: boolean; closeActive(): void };
          }
        ).__consoleMockWorkbenchWebSocket;
        mock.resumeAsResumed = resumed;
        if (action === 'visibility') {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'hidden'
          });
          document.dispatchEvent(new Event('visibilitychange'));
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible'
          });
          document.dispatchEvent(new Event('visibilitychange'));
        } else if (action === 'focus') {
          Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true });
          window.dispatchEvent(new Event('focus'));
        } else mock.closeActive();
      }, recovery);
      if (recovery.action === 'late-focus') {
        await expect(center.locator('.activity-entry-count')).toHaveText('4');
        expect(readTargets).toHaveLength(readsBeforeRecovery);
        await page.evaluate(() => {
          Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true });
          window.dispatchEvent(new Event('focus'));
        });
      }
    }
    // Activation reads the entire target, including when entered via one notification.
    await expect(center.locator('.activity-entry-count')).toHaveText(
      recovery.action === 'late-focus' ? '2' : '1'
    );
    await expect(selectedSession.locator('.session-unread-label')).toHaveCount(0);
    expect(readTargets.slice(readsBeforeRecovery)).toEqual([
      { nodeId: 'node-1', workspaceId: 'workspace-1', sessionId: 'session-1' }
    ]);
    expect(singleReads).toEqual([]);
    if (recovery.action === 'focus') expect(await connectionCount()).toBe(connectionsBefore);
    expect(notifications.find((entry) => entry.id === 'other')?.read).toBe(false);
    if (recovery.action === 'late-focus')
      expect(notifications.find((entry) => entry.id === 'recovery-snapshot')?.read).toBe(false);
  });
}

test('Desktop Console uses 110% density and a continuous workspace layout', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  const notificationNow = Date.now();
  await page.route('**/api/notifications', (route) =>
    json(route, {
      notifications: [
        {
          id: 'desktop-notification',
          kind: 'run',
          title: 'Run complete',
          message: 'Open the run.',
          createdAt: notificationNow,
          updatedAt: notificationNow,
          expiresAt: notificationNow + 60_000,
          read: false,
          target: {
            targetType: 'WORKSPACE_SESSION',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            sessionId: 'session-1'
          }
        }
      ]
    })
  );

  await page.goto('/console');
  const enterConsole = page.getByRole('button', { name: '进入控制台' });
  await expect(page.locator('.auth-form .mar-ui-input').first()).toHaveCSS('height', '42px');
  await expect(enterConsole).toHaveCSS('height', '42px');
  await enterConsole.click();
  const notificationButton = page.getByRole('button', { name: '会话与通知', exact: true });
  await expect(notificationButton.locator('.activity-entry-count')).toHaveText('1');
  const badgePosition = await notificationButton.evaluate((button) => {
    const icon = button.querySelector('.mar-icon')!.getBoundingClientRect();
    const badge = button.querySelector('.activity-entry-count')!.getBoundingClientRect();
    return {
      horizontalOverlap: icon.right - badge.left,
      verticalOverlap: badge.bottom - icon.top
    };
  });
  expect(badgePosition.horizontalOverlap).toBeGreaterThanOrEqual(6);
  expect(badgePosition.verticalOverlap).toBeGreaterThanOrEqual(6);
  await expect(page.locator('html')).toHaveClass(/console-ui/);
  await expect(page.locator('html')).toHaveCSS('font-size', '17.6px');
  await expect(page.locator('html')).toHaveCSS('--mar-ui-font-size-body', '14px');
  await expect(page.getByTestId('workbench-brand')).toHaveCSS('width', '61px');
  await expect(page.locator('.activity-rail')).toHaveCSS('width', '61px');
  const navigationBounds = await page
    .getByRole('button', { name: '工作', exact: true })
    .evaluate((button) => {
      const buttonBounds = button.getBoundingClientRect();
      const railBounds = button.closest('.activity-rail')!.getBoundingClientRect();
      const contentBounds = button.querySelector('.nav-item-content')!.getBoundingClientRect();
      return {
        buttonLeft: buttonBounds.left,
        buttonRight: buttonBounds.right,
        contentCenter: contentBounds.left + contentBounds.width / 2,
        railLeft: railBounds.left,
        railRight: railBounds.right,
        railCenter: railBounds.left + railBounds.width / 2
      };
    });
  const leftInset = navigationBounds.buttonLeft - navigationBounds.railLeft;
  const rightInset = navigationBounds.railRight - navigationBounds.buttonRight;
  expect(leftInset).toBeGreaterThanOrEqual(1);
  expect(rightInset).toBeGreaterThanOrEqual(1);
  expect(Math.abs(leftInset - rightInset)).toBeLessThanOrEqual(1);
  expect(
    Math.abs(navigationBounds.contentCenter - navigationBounds.railCenter)
  ).toBeLessThanOrEqual(1);
  await expect(page.locator('.workspace-tree')).toHaveCSS('width', '235px');
  await expect(page.locator('.workbench-header')).toHaveCSS('height', '44px');
  const helpLink = page.getByRole('link', { name: '帮助' });
  await expect(helpLink).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const helpStyle = await helpLink.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--mar-action-hover-overlay)';
    document.body.append(probe);
    const result = {
      hoverBackground: getComputedStyle(probe).backgroundColor,
      color: getComputedStyle(element).color
    };
    probe.remove();
    return result;
  });
  await helpLink.hover();
  await expect(helpLink).toHaveCSS('background-color', helpStyle.hoverBackground);
  await expect
    .poll(() => helpLink.evaluate((element) => getComputedStyle(element).color))
    .not.toBe(helpStyle.color);
  const headerUtilityGeometry = await page.evaluate(() => {
    const header = document
      .querySelector<HTMLElement>('.workbench-header')!
      .getBoundingClientRect();
    const help = document
      .querySelector<HTMLElement>('.documentation-link')!
      .getBoundingClientRect();
    const notification = document
      .querySelector<HTMLElement>('.activity-center-trigger')!
      .getBoundingClientRect();
    const treeToggle = document
      .querySelector<HTMLElement>('.workbench-tree-toggle')!
      .getBoundingClientRect();
    const rail = document.querySelector<HTMLElement>('.activity-rail')!.getBoundingClientRect();
    const headerCenter = header.top + header.height / 2;
    return {
      helpCenterOffset: Math.abs(help.top + help.height / 2 - headerCenter),
      activityRailCenterOffset: Math.abs(
        notification.left + notification.width / 2 - (rail.left + rail.width / 2)
      ),
      treeToggleCenterOffset: Math.abs(treeToggle.top + treeToggle.height / 2 - headerCenter)
    };
  });
  expect(headerUtilityGeometry.helpCenterOffset).toBeLessThanOrEqual(1);
  expect(headerUtilityGeometry.activityRailCenterOffset).toBeLessThanOrEqual(1);
  expect(headerUtilityGeometry.treeToggleCenterOffset).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: '展开工作区' }).click();
  await page.locator('.workspace-branch-button').first().click();
  await expect(page.locator('.workbench-header .workspace-tab-strip-header')).toHaveCount(1);
  await expect(page.locator('.session-layout > .workspace-tab-strip')).toHaveCount(0);
  const headerWorkspaceTabs = page.locator('.workbench-header .workspace-tab');
  await expect(headerWorkspaceTabs).toHaveCount(1);
  await expect(headerWorkspaceTabs.first()).toContainText('project');
  await expect(headerWorkspaceTabs.first()).toContainText('node-1');
  const headerStartGeometry = await page.evaluate(() => {
    const toggle = document.querySelector<HTMLElement>('.workbench-tree-toggle')!;
    const tabs = document.querySelector<HTMLElement>('.workspace-tabs-slot')!;
    return {
      gap: tabs.getBoundingClientRect().left - toggle.getBoundingClientRect().right,
      previousScrollButtonCount: document.querySelectorAll(
        '.workspace-tab-strip-header [aria-label="向左浏览工作区标签"]'
      ).length
    };
  });
  expect(headerStartGeometry.gap).toBeLessThanOrEqual(1);
  expect(headerStartGeometry.previousScrollButtonCount).toBe(0);
  const headerTabGeometry = await page
    .locator('.workbench-header .workspace-tab-strip-header')
    .evaluate((strip) => {
      const header = strip.closest('.workbench-header')!.getBoundingClientRect();
      const tab = strip.querySelector('.workspace-tab')!.getBoundingClientRect();
      return { headerCenter: header.top + header.height / 2, tabCenter: tab.top + tab.height / 2 };
    });
  expect(
    Math.abs(headerTabGeometry.headerCenter - headerTabGeometry.tabCenter)
  ).toBeLessThanOrEqual(1);
  const [headerTabsBounds, helpBounds] = await Promise.all([
    page.locator('.workbench-header .workspace-tabs-slot').boundingBox(),
    page.getByRole('link', { name: '帮助' }).boundingBox()
  ]);
  expect(headerTabsBounds).not.toBeNull();
  expect(helpBounds).not.toBeNull();
  expect(headerTabsBounds!.x + headerTabsBounds!.width).toBeLessThanOrEqual(helpBounds!.x);

  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settingsPanel = page.locator('.settings-panel').first();
  await expect(settingsPanel).toHaveCSS('border-top-width', '0px');
  await expect(settingsPanel).toHaveCSS('max-width', 'none');
  const settingsWidth = await settingsPanel.evaluate((element) => ({
    panel: element.getBoundingClientRect().width,
    content: element.closest('.settings-content')!.getBoundingClientRect().width
  }));
  expect(settingsWidth.panel).toBe(settingsWidth.content);
  await expect(page.locator('.account-summary')).toHaveCSS('font-size', '14px');
  await page.getByRole('button', { name: '快捷键', exact: true }).click();
  await expect(page.locator('.shortcut-list dd').first()).toHaveCSS('font-size', '14px');
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 }
  ]) {
    await page.setViewportSize(viewport);
    const bounds = await page.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      documentHeight: document.documentElement.scrollHeight,
      viewportHeight: window.innerHeight
    }));
    expect(bounds.documentWidth).toBeLessThanOrEqual(bounds.viewportWidth);
    expect(bounds.documentHeight).toBeLessThanOrEqual(bounds.viewportHeight);
  }
});

test('Mobile Work mode mounts Workspace Tabs only above the main content', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await expect(page.locator('.workspace-tab-strip-header')).toHaveCount(0);
  const strip = page.locator('.workspace-tab-strip-body');
  await expect(strip).toHaveCount(0);
  await page.getByRole('button', { name: '展开工作区' }).click();
  await page.locator('.workspace-branch-button').first().click();

  await expect(page.locator('.workbench-header')).toHaveCount(0);
  await expect(strip).toHaveCount(1);
  await expect(page.locator('.workspace-tab-strip-body ~ .session-layout')).toBeVisible();
  const workspaceTabs = strip.locator('.workspace-tab');
  await expect(workspaceTabs).toHaveCount(1);
  await expect(workspaceTabs.first()).toContainText('project');
  await expect(workspaceTabs.first()).toContainText('node-1');
  await expect(page.locator('.workspace-tab-strip-header')).toHaveCount(0);
  const toggle = page.locator('.workspace-tab-strip-body .workbench-tree-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.screenshot({
    path: test.info().outputPath('mobile-work-tabs.png'),
    animations: 'disabled',
    clip: { x: 0, y: 0, width: 390, height: 230 }
  });
  await toggle.click();
  await expect(page.locator('.workspace-tree')).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('Admin Console renders controlled Sessions, Runs, approvals, and text events from Node capabilities', async ({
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
    ['history.read', 'events.live', 'turn.start', 'turn.steer', 'turn.interrupt'],
    writes
  );
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'UNAVAILABLE' } })
  );
  await page.addInitScript(() => {
    // This case explicitly verifies the Daylight palette, independent of the default theme.
    localStorage.setItem('mar.theme', 'daylight');
  });
  const source = 'export const answer = 42;';
  const relay = await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    expect(path).toBe('src/main.ts');
    return Buffer.from(source);
  });
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          displayName: '开发节点',
          registeredAddress: '127.0.0.1',
          platform: 'linux',
          architecture: 'x64',
          connected: true,
          disabled: false,
          capabilities: {
            codex: { available: true, version: '0.146' },
            claudeCode: { available: true, version: '2.1' }
          }
        }
      ]
    })
  );
  await page.route('**/api/agent-runs/run-1/interrupt', (route) =>
    write(route, writes, {
      run: {
        id: 'run-1',
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        status: 'INTERRUPTED',
        recoveryState: 'ACTIVE',
        clientMessageId: 'message-1'
      }
    })
  );
  await page.route(
    /\/api\/workspaces\/workspace-1\/queue\?nodeId=node-1&sessionId=session-1$/,
    (route) =>
      json(route, {
        queue: {
          version: 1,
          paused: false,
          items: [
            {
              queueItemId: 'queue-item-1',
              sessionId: 'session-1',
              workspaceId: 'workspace-1',
              runner: 'codex',
              clientMessageId: 'queued-message-1',
              sessionTitle: '现有会话',
              content: '稍后发送的消息',
              createdAt: 2
            }
          ]
        }
      })
  );

  await page.goto('/console');
  await expect(page.locator('html')).toHaveCSS('--mar-conversation-activity-fg', '#005fd6');
  await expect(page.locator('html')).toHaveCSS('--mar-ui-control-primary-bg', '#0057db');
  await expect(page.locator('html')).toHaveCSS('--mar-border-default', '#b9cadf');
  await expect(page.locator('html')).toHaveCSS('--mar-border-subtle', '#d6e1ef');
  await expect(page.getByRole('button', { name: '进入控制台' })).toHaveClass(/mar-ui-button/);
  await expect(page.locator('.gate-panel')).toHaveCSS('border-width', '0px');
  await expect(page.locator('.gate-panel')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(page.locator('.gate-panel')).toHaveCSS('box-shadow', 'none');
  await expect(page.locator('.auth-form .mar-ui-input').first()).toHaveCSS('min-height', '42px');
  await expect(page.getByRole('button', { name: '进入控制台' })).toHaveCSS('min-height', '42px');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  const placeholderTab = page.locator('.workbench-header .workspace-tab-placeholder');
  await expect(placeholderTab).toHaveCount(1);
  await expect(placeholderTab).toContainText('新标签页');
  await expect(placeholderTab).toContainText('选择一个工作区开始');
  await expect(placeholderTab.locator('.tab-close')).toHaveCount(0);
  const workNavigation = page.getByRole('button', { name: '工作', exact: true });
  await expect(workNavigation).toHaveCSS('border-left-width', '0px');
  await expect(workNavigation).toHaveCSS('background-color', 'rgb(220, 233, 255)');
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /开发节点/ })
    .click();
  await expect(page.locator('.tree-node-content > small')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0);
  await expect(page.getByText('节点在线', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Node 在线，操作仍以 Node 返回的会话能力为准。')).toHaveCount(0);
  await expect(page.locator('.workspace-tabs')).toHaveCount(1);
  // Expanding a Node does not create a separate current-Node selection.
  await expect(placeholderTab).not.toContainText('开发节点');
  await expect(placeholderTab).toContainText('新标签页');
  await expect(placeholderTab).toContainText('选择一个工作区开始');
  const placeholderBackground = await placeholderTab.evaluate((tab) => {
    const style = getComputedStyle(tab);
    return [style.backgroundColor, style.backgroundImage].join(' ');
  });
  expect(placeholderBackground).toContain('rgb(220, 233, 255)');
  await expect(placeholderTab).toHaveCSS('color', 'rgb(23, 36, 58)');
  await expect(placeholderTab).toHaveCSS('min-height', '32px');
  const placeholderGeometry = await placeholderTab.evaluate((tab) => {
    const header = tab.closest('.workbench-header')!.getBoundingClientRect();
    const bounds = tab.getBoundingClientRect();
    return {
      centerOffset: Math.abs(bounds.top + bounds.height / 2 - (header.top + header.height / 2)),
      height: bounds.height
    };
  });
  expect(placeholderGeometry.centerOffset).toBeLessThanOrEqual(1);
  expect(placeholderGeometry.height).toBeGreaterThanOrEqual(32);
  await expect(page.getByText('最多打开六个工作区；从左侧资源管理器选择一个工作区。')).toHaveCount(
    0
  );
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'project', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: '新建会话' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '新建会话' })).toHaveCSS('font-weight', '500');
  await expect(page.getByRole('heading', { name: '工作区', exact: true })).toHaveCSS(
    'font-weight',
    '500'
  );
  const filesTab = page
    .getByRole('tablist', { name: '工作区工具和会话' })
    .getByRole('tab', { name: '文件', exact: true });
  await expect(filesTab).toHaveCSS('font-weight', '500');
  await expect(filesTab).toHaveCSS('font-size', '12px');
  await expect(page.getByRole('heading', { name: '选择一个会话' })).toHaveCount(0);

  const branchTag = page.locator('.session-heading-meta .workspace-branch-tag');
  await expect(branchTag.getByRole('img', { name: 'Git' })).toBeVisible();
  await expect(branchTag).toHaveText('master');
  await expect(page.locator('.session-count-tag')).toHaveCount(0);
  await expect(page.locator('.workspace-grid')).toHaveCSS('border-radius', '0px');
  await expect(page.locator('.workbench-header .workspace-tabs')).toHaveCSS('min-height', '0px');
  await expect(page.locator('.workspace-grid')).toHaveCSS('border-top-width', '0px');
  await expect(page.locator('.workspace-grid')).toHaveCSS('border-bottom-width', '0px');
  await expect(page.locator('.workspace-tab.active small')).toHaveText('开发节点');
  await expect(page.locator('.workspace-tab.active > button').first()).toHaveCSS(
    'cursor',
    'pointer'
  );
  await expect(page.locator('.workspace-tab.active .tab-close')).toHaveCSS('cursor', 'pointer');
  await expect(page.locator('.new-session-button')).toHaveCSS('justify-content', 'center');
  await expect(page.locator('.new-session-button')).toHaveCSS('height', '30px');
  await expect(page.locator('.session-link').first()).toHaveCSS('min-height', '32px');
  const searchSessionsButton = page.getByRole('button', { name: '刷新当前工作区会话' });
  await expect(searchSessionsButton).toHaveCSS('height', '30px');
  await expect(searchSessionsButton).toHaveAttribute('type', 'submit');
  await expect(searchSessionsButton).toHaveClass(/mar-icon-action/u);
  const workspaceMoreButton = page.locator('.session-heading .workspace-more-button');
  await expect(workspaceMoreButton).toHaveAttribute('type', 'button');
  await expect(workspaceMoreButton).toHaveClass(/mar-icon-action/u);
  const workspaceGridGeometry = await page.locator('.session-layout').evaluate((layout) => {
    const grid = layout.querySelector<HTMLElement>('.workspace-grid');
    if (grid === null) throw new Error('workspace grid is missing');
    const layoutRect = layout.getBoundingClientRect();
    const gridRect = grid.getBoundingClientRect();
    return {
      leftInset: gridRect.left - layoutRect.left,
      rightInset: layoutRect.right - gridRect.right,
      topInset: gridRect.top - layoutRect.top
    };
  });
  expect(workspaceGridGeometry.leftInset).toBeLessThanOrEqual(1);
  expect(workspaceGridGeometry.rightInset).toBeLessThanOrEqual(1);
  expect(workspaceGridGeometry.topInset).toBeLessThanOrEqual(1);
  await expect(page.locator('.session-list')).toHaveCSS('overflow-y', 'auto');
  const workspaceBounds = await page.locator('.workspace-grid').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { height: rect.height, bottom: rect.bottom, viewportHeight: window.innerHeight };
  });
  expect(workspaceBounds.height).toBeGreaterThan(0);
  expect(workspaceBounds.bottom).toBeLessThanOrEqual(workspaceBounds.viewportHeight);
  const documentBounds = await page.evaluate(() => ({
    bodyHeight: document.body.scrollHeight,
    documentHeight: document.documentElement.scrollHeight,
    viewportHeight: window.innerHeight
  }));
  expect(documentBounds.bodyHeight).toBeLessThanOrEqual(documentBounds.viewportHeight);
  expect(documentBounds.documentHeight).toBeLessThanOrEqual(documentBounds.viewportHeight);
  await expect(page.getByLabel('选择中断上传的原文件')).toBeHidden();
  expect(
    await page.locator('.workbench').evaluate((element) => element.getBoundingClientRect().top)
  ).toBe(9);
  await expect(filesTab).toBeVisible();
  await filesTab.click();
  await expect(page.getByRole('button', { name: '返回上级', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '返回根目录' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '搜索文件' })).toHaveCount(0);
  const refreshFilesButton = page
    .locator('.file-display-filter')
    .getByRole('button', { name: '刷新文件', exact: true });
  await expect(refreshFilesButton).toBeVisible();
  await expect(page.getByRole('button', { name: '上传文件' })).toBeVisible();
  await expect(refreshFilesButton).toHaveAttribute('type', 'button');
  await expect(refreshFilesButton).toHaveClass(/file-explorer-utility-button/u);
  await expect(refreshFilesButton).toHaveClass(/mar-icon-action/u);
  await refreshFilesButton.hover();
  await expect(refreshFilesButton).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(page.getByRole('button', { name: '.. 返回上级目录' })).toHaveCount(0);
  await expect(page.getByRole('treeitem', { name: 'project' })).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  expect(
    await page.getByRole('tree', { name: '文件树' }).evaluate((element) => element.scrollHeight)
  ).toBeGreaterThan(0);
  const openedExplorerEntry = page
    .getByRole('tree', { name: '文件树' })
    .getByRole('treeitem', { name: 'main.ts' })
    .first();
  await expect(openedExplorerEntry).toBeVisible();
  await openedExplorerEntry.click();
  await expect(openedExplorerEntry).toHaveAttribute('aria-selected', 'true');
  const preview = page.getByRole('dialog', { name: 'src/main.ts 文件预览' });
  await expect(preview).toBeVisible();
  await expect(preview).toHaveCSS('position', 'fixed');
  await expect(page.getByText('export const answer = 42;')).toBeVisible();
  await expect(preview.locator('.cm-gutterElement').filter({ hasText: '1' })).toBeVisible();
  await expect(preview.locator('.cm-content')).toContainText('export const answer = 42;');
  const saved = page.waitForEvent('download');
  await preview.getByRole('button', { name: '下载文件' }).click();
  const download = await saved;
  expect(download.suggestedFilename()).toBe('main.ts');
  expect(await readFile((await download.path())!, 'utf8')).toBe(source);
  expect(relay().carriers).toBe(1);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  const managedStatus = page.locator('.session-list .mar-session-activity.running');
  await expect(managedStatus).toHaveCount(1);
  await expect(managedStatus).toHaveAttribute('role', 'img');
  await expect(managedStatus).toHaveAttribute('aria-label', '运行中');
  await expect(managedStatus).not.toHaveAttribute('title');
  await expect(managedStatus).toHaveText('');
  await expect(managedStatus.locator('i')).toHaveCSS('background-color', 'rgb(0, 132, 61)');
  const existingSession = page.locator('.session-list .session-link').first();
  const existingSessionTitle =
    (await existingSession.locator('strong').textContent())?.trim() ?? '';
  const tooltip = page.getByRole('tooltip');
  await existingSession.locator('strong').hover();
  await expect(tooltip).toHaveText(existingSessionTitle);
  await existingSession.click();
  await expect(tooltip).toBeHidden();
  const conversationHeader = page.locator('.conversation-header');
  await expect(
    conversationHeader.getByRole('heading', { name: existingSessionTitle, exact: true })
  ).toBeVisible();
  await expect(page.locator('.conversation-title-runner-icon')).toHaveAttribute(
    'data-runner',
    'codex'
  );
  await expect(conversationHeader).not.toContainText('session-1');
  await expect(conversationHeader).toHaveCSS('border-bottom-width', '0px');
  const conversationTitle = conversationHeader.getByRole('button', { name: existingSessionTitle });
  await expect(managedStatus).toHaveCount(1);
  await expect(conversationHeader.locator('.mar-session-activity')).toHaveCount(0);
  const composerActivity = page.locator('.composer-working');
  await expect(composerActivity).toHaveCSS('color', 'rgb(0, 95, 214)');
  await expect(composerActivity.getByRole('status')).toHaveText('等待你的确认');
  await expect(composerActivity.locator('.composer-busy-indicator')).toHaveCount(0);
  await expect(composerActivity.locator('.composer-elapsed')).toHaveCount(0);
  await expect(page.locator('.session-link-content').first()).toHaveCSS('display', 'grid');
  await expect(page.locator('.session-link').first()).toHaveCSS('min-height', '32px');
  await expect(page.locator('.session-list .session-link').first()).toHaveCSS('cursor', 'pointer');
  const firstSessionTitle = page.locator('.session-link-content strong').first();
  await expect(firstSessionTitle).toHaveText(existingSessionTitle);
  await expect(firstSessionTitle).toHaveCSS('text-overflow', 'ellipsis');
  await expect(page.locator('.session-title-row .mar-runner-brand-icon')).toHaveAttribute(
    'data-runner',
    'codex'
  );
  await expect(page.locator('.conversation-title-row .mar-runner-brand-icon')).toHaveAttribute(
    'data-runner',
    'codex'
  );
  await expect(page.locator('.session-runner')).toHaveCount(0);
  await expect(page.locator('.conversation-runner')).toHaveCount(0);
  await expect(page.getByText('运行记录', { exact: true })).toHaveCount(0);
  await expect(page.locator('.conversation-timeline ol')).toHaveCount(0);
  await expect(page.getByText('本轮快照', { exact: true })).toHaveCount(0);
  await expect(page.getByText('运行更新', { exact: true })).toHaveCount(0);
  await expect(page.getByText('此项由目标 Runner 提供。', { exact: true })).toHaveCount(0);
  await expect(
    page
      .locator('.conversation-message')
      .evaluateAll((items) => items.map((item) => item.textContent?.trim()))
  ).resolves.toEqual([]);
  await expect(page.locator('.agent-markdown').filter({ hasText: '正在同步对话' })).toHaveCount(1);
  await expect(page.locator('.conversation-item.assistant_message').first()).toHaveCSS(
    'border-radius',
    '12px'
  );
  await expect(page.locator('.conversation-item.assistant_message').first()).toHaveCSS(
    'box-shadow',
    'none'
  );
  await expect
    .poll(() =>
      page
        .locator('.conversation-scroll')
        .evaluate((element) => element.scrollWidth <= element.clientWidth)
    )
    .toBe(true);
  await expect(page.locator('.conversation-item.tool_call').first()).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)'
  );
  // Hover only after timeline restoration has stopped scrolling: a scroll dismisses any tooltip.
  const timeline = page.locator('.conversation-scroll');
  await expect
    .poll(() =>
      timeline.evaluate(async (el) => {
        let moved = false;
        const onScroll = () => {
          moved = true;
        };
        el.addEventListener('scroll', onScroll);
        try {
          for (let frame = 0; frame < 6; frame++) await new Promise(requestAnimationFrame);
          return !moved && el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
        } finally {
          el.removeEventListener('scroll', onScroll);
        }
      })
    )
    .toBe(true);
  await conversationTitle.locator('.conversation-title-text').hover();
  await expect(tooltip).toHaveText(existingSessionTitle);
  await conversationTitle.click();
  await expect(page.getByRole('menuitem', { name: '复制会话 ID' })).toBeVisible();
  await conversationTitle.click();
  await expect(page.getByRole('combobox', { name: '模型与思考强度' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: '权限' })).toBeVisible();
  await expect(page.locator('.composer-shell')).toHaveCSS('border-radius', '16px');
  await expect(page.locator('.composer-shell .composer-input')).toHaveCSS('min-height', '96px');
  await expect(page.getByRole('button', { name: '停止运行' })).toBeVisible();
  await expect(page.getByRole('button', { name: '停止运行' })).toHaveCSS('cursor', 'pointer');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
  // Narrow composers intentionally hide the shortcut hint.
  await page.setViewportSize({ width: 1920, height: 1000 });
  await expect(page.getByText('Enter 发送 · Ctrl + Enter 插入消息', { exact: true })).toBeVisible();
  await expect(page.getByText('<img src=x onerror=alert(1)>')).toHaveCount(0);
  await expect(page.locator('.conversation-scroll img')).toHaveCount(0);
  await expect(page.locator('.conversation-item.approval_request')).toHaveCount(2);
  await expect(
    page.locator('.conversation-item.approval_request').filter({ hasText: 'pwd' })
  ).toBeVisible();
  await expect(page.getByText('git status', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '允许' })).toBeVisible();

  const decisionResponse = page.waitForResponse((response) => response.url().includes('/decision'));
  await page.getByRole('button', { name: '允许' }).click();
  await decisionResponse;
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'session-1',
    runId: 'run-1',
    item: {
      itemId: 'run-1:approval:approval-1',
      kind: 'approval_request',
      status: 'COMPLETED',
      startedAt: 1,
      completedAt: 1_900_000_002_000,
      segmentId: 'turn-1:segment:0',
      segmentIndex: 0,
      payload: {
        approvalId: 'approval-1',
        approvalStatus: 'APPROVED',
        approval: { toolName: 'Bash', input: { command: 'pwd' } },
        expiresAt: 1_900_000_000_000
      }
    }
  });
  await expect(
    page.locator('.conversation-item.approval_request').filter({ hasText: 'pwd' })
  ).toContainText('已允许');
  await expect(page.getByRole('button', { name: '允许' })).toHaveCount(0);

  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill('insert safely');
  const queuedResponse = page.waitForResponse((response) => response.url().includes('/messages'));
  await composer.press('Enter');
  await queuedResponse;

  await composer.focus();
  const interruptResponse = page.waitForResponse((response) =>
    response.url().includes('/interrupt')
  );
  await page.keyboard.press('Escape');
  await interruptResponse;
  await expect(page.getByRole('button', { name: '停止运行' })).toBeVisible();
  await expect(page.getByRole('button', { name: '暂停消息队列' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发送', exact: true })).toHaveCount(0);
  expect(writes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ url: expect.stringContaining('/messages'), csrf: 'csrf-1' }),
      expect.objectContaining({ url: expect.stringContaining('/interrupt'), csrf: 'csrf-1' }),
      expect.objectContaining({ url: expect.stringContaining('/decision'), csrf: 'csrf-1' })
    ])
  );
});

// Only the existing socket loses its pongs; the replacement still completes its handshake.
function returnWithSilentSocket(resumed: boolean) {
  const mock = (
    window as unknown as {
      __consoleMockWorkbenchWebSocket: { instances: WebSocket[]; resumeAsResumed: boolean };
    }
  ).__consoleMockWorkbenchWebSocket;
  mock.resumeAsResumed = resumed;
  const current = mock.instances.findLast(
    (socket) => socket.url.includes('/api/workbench/live') && socket.readyState === WebSocket.OPEN
  )!;
  const send = current.send.bind(current);
  current.send = (data) => {
    if (typeof data !== 'string' || JSON.parse(data).type !== 'ping') send(data);
  };
  document.dispatchEvent(new Event('visibilitychange'));
}

test('Same-connection recovery shows the committed user message after a send timeout without resending', async ({
  page
}) => {
  const session = {
    id: 'session-1',
    workspaceId: 'workspace-1',
    runner: 'codex',
    externalSessionId: 'vscode-thread-1',
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  };
  const text = 'Message committed despite a lost receipt';
  let clientMessageId: string | undefined;
  let sends = 0;
  const watchIds: string[] = [];
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    'IDLE'
  );
  await page.route('**/api/agent-sessions/session-1/messages', (route) => {
    sends++;
    clientMessageId = route.request().postDataJSON().clientMessageId;
    return json(
      route,
      { error: 'NODE_REQUEST_TIMEOUT', message: 'The Node request timed out.' },
      504
    );
  });
  await page.route('**/api/agent-sessions/session-1/watch*', (route) => {
    if (route.request().method() === 'DELETE') return json(route, { unwatched: true });
    const { mode, watchId } = route.request().postDataJSON();
    if (mode === 'renew') return route.fulfill({ status: 204 });
    watchIds.push(watchId);
    const sequence = clientMessageId === undefined ? 1 : 2;
    const turn = {
      sessionId: session.id,
      turnId: 'turn-timeout',
      runId: null,
      startedAt: 2,
      completedAt: 3
    };
    return fulfillMockSessionWatch(page, route, session, {
      kind: 'session-watch-snapshot',
      sequence,
      session,
      runs: [],
      queue: { version: 0, paused: false, items: [] },
      context: null,
      conversation: {
        unit: 'SEGMENT',
        source: 'official',
        nextCursor: null,
        snapshotSequence: sequence,
        segments:
          clientMessageId === undefined
            ? []
            : [
                {
                  ...turn,
                  id: 'turn-timeout:segment:0',
                  index: 0,
                  status: 'SUCCEEDED',
                  items: [
                    {
                      ...turn,
                      id: 'user-timeout',
                      parentItemId: null,
                      sourceSequence: null,
                      revision: 1,
                      kind: 'user_message',
                      status: 'COMPLETED',
                      payload: { clientMessageId, text, contexts: [], delivery: 'ACCEPTED' }
                    }
                  ]
                }
              ]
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
  await page.locator('.session-row[data-session-id="session-1"] .session-link').click();
  await expect.poll(() => watchIds.length).toBe(1);
  const composer = page.getByRole('textbox', { name: '输入消息' });
  await composer.fill(text);
  await composer.press('Enter');
  await expect(
    page.getByText('未能确认消息是否已保存。请先检查会话记录，再决定是否重发。')
  ).toBeVisible();
  await expect(composer).toHaveValue(text);
  const bubble = page.locator('.conversation-item.user_message').filter({ hasText: text });
  await expect(bubble).toHaveCount(0);

  // Replacing a still-open socket also leaves a gap, e.g. when the browser no longer gets pongs.
  await page.evaluate(returnWithSilentSocket, true);
  await expect(bubble).toHaveCount(1, { timeout: 15000 });
  expect(sends).toBe(1);
  expect(watchIds).toHaveLength(2);
  expect(watchIds[1]).not.toBe(watchIds[0]);
});

test('Page-level Workbench WebSocket coalesces high-frequency events without turn backfill', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  let turnRequests = 0;
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'events.live', 'turn.start', 'turn.steer', 'turn.interrupt'],
    writes
  );
  await page.route(
    /\/api\/agent-sessions\/session-1\/turns\?nodeId=node-1&limit=10(?:&unit=SEGMENT)?$/,
    async (route) => {
      turnRequests += 1;
      await json(route, {
        turns: [
          {
            id: 'turn-1',
            sessionId: 'session-1',
            runId: 'run-1',
            userItemId: null,
            status: 'RUNNING',
            model: null,
            effort: null,
            access: null,
            items: [
              {
                id: 'official-input',
                kind: 'user_input_request',
                status: 'PENDING',
                payload: {
                  requestId: 'same-live-request',
                  questions: [
                    {
                      id: 'scope',
                      prompt: '实时问答不能重复',
                      input: 'SINGLE_SELECT',
                      options: [{ value: 'continue', label: '继续', description: null }],
                      allowOther: false
                    }
                  ]
                }
              }
            ],
            startedAt: 1,
            completedAt: null
          }
        ],
        nextCursor: null
      });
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
  await page.locator('.session-list button').first().click();
  for (let index = 1; index <= 24; index += 1)
    await emitMockSessionEvent(page, 'conversation', {
      sessionId: 'session-1',
      runId: 'run-1',
      item: {
        itemId: `run-1:tool-${index}`,
        kind: 'tool_call',
        status: 'IN_PROGRESS',
        segmentId: 'turn-1:segment:0',
        segmentIndex: 0,
        payload: { title: `读取文件 ${index}` }
      }
    });
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'session-1',
    runId: 'run-1',
    item: {
      itemId: 'run-1:runtime-input',
      kind: 'user_input_request',
      status: 'PENDING',
      segmentId: 'turn-1:segment:0',
      segmentIndex: 0,
      payload: {
        requestId: 'same-live-request',
        questions: [
          {
            id: 'scope',
            prompt: '实时问答不能重复',
            input: 'SINGLE_SELECT',
            options: [{ value: 'continue', label: '继续', description: null }],
            allowOther: false
          }
        ]
      }
    }
  });
  await emitMockSessionEvent(page, 'session', {
    session: {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'vscode-thread-1',
      runnerTitle: '推送后的会话标题',
      activity: 'RUNNING',
      control: {
        level: 'MANAGED',
        capabilities: ['history.read', 'events.live', 'turn.start', 'turn.steer', 'turn.interrupt']
      }
    }
  });
  await expect(page.locator('.session-list')).toContainText('推送后的会话标题');
  await expect(page.locator('.conversation-title-text')).toHaveText('推送后的会话标题');
  await page.waitForTimeout(400);
  expect(turnRequests).toBe(0);
  await page.locator('[data-entry-key="session-1:run-1:tool-24"] summary').click();
  await expect(page.getByText('读取文件 24', { exact: true })).toHaveCount(1);
  await expect(page.locator('.user-input-card')).toHaveCount(1);
  await expect(page.getByText('实时问答不能重复')).toHaveCount(1);
  expect(
    await page.evaluate(
      () =>
        (
          window as unknown as { __consoleMockWorkbenchWebSocket: { instances: unknown[] } }
        ).__consoleMockWorkbenchWebSocket.instances.filter(
          (socket) =>
            typeof socket === 'object' &&
            socket !== null &&
            'url' in socket &&
            typeof (socket as { url?: unknown }).url === 'string' &&
            (socket as { url: string }).url.includes('/api/workbench/live')
        ).length
    )
  ).toBe(1);
});

test('Workbench direct discovery waits for ready and follows visible-page connection replacement', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'events.live'], []);
  let discoveries = 0;
  await page.route('**/api/nodes/node-1/workbench-capabilities', async (route) => {
    discoveries++;
    await json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        nodeGeneration: 'mock-node-generation',
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        git: { available: true, reasonCode: null, supportsHistory: true },
        terminal: { available: false, reasonCode: 'UNAVAILABLE' },
        directTransfer: { apiVersion: 3, transport: true }
      }
    });
  });
  await page.goto('/console');
  await page.evaluate(() => {
    const socketClass = (window as unknown as { __consoleMockWorkbenchWebSocket: typeof WebSocket })
      .__consoleMockWorkbenchWebSocket;
    const original = socketClass.prototype.send;
    // A probe can retry on the old socket while the foreground ping is pending.
    // The replacement must issue no prepare of its own until it receives ready.
    const prepares = new WeakMap<WebSocket, number>();
    Object.assign(window, { directLifecycle: { prepares } });
    socketClass.prototype.send = function (data) {
      const message = JSON.parse(String(data)) as { type: string };
      if (message.type === 'direct.prepare') prepares.set(this, (prepares.get(this) ?? 0) + 1);
      // Ready is delivered explicitly, including after reconnect removes the old socket.
      if (message.type !== 'resume') original.call(this, data);
    };
  });
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  const prepares = () =>
    page.evaluate(() => {
      const { directLifecycle, __consoleMockWorkbenchWebSocket } = window as unknown as {
        directLifecycle: { prepares: WeakMap<WebSocket, number> };
        __consoleMockWorkbenchWebSocket: { instances: WebSocket[] };
      };
      const socket = __consoleMockWorkbenchWebSocket.instances.findLast((item) =>
        item.url.includes('/api/workbench/live')
      )!;
      return directLifecycle.prepares.get(socket) ?? 0;
    });
  const ready = () =>
    page.evaluate(() => {
      const sockets = (
        window as unknown as { __consoleMockWorkbenchWebSocket: { instances: WebSocket[] } }
      ).__consoleMockWorkbenchWebSocket.instances;
      sockets.at(-1)!.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'workbench.ready',
            workbenchConnectionId: 'mock-workbench-connection',
            workbenchResumeToken: 'mock-workbench-token',
            resumed: true
          })
        })
      );
    });
  expect(await prepares()).toBe(0);
  await ready();
  await expect.poll(prepares).toBe(1);
  const socketCount = () =>
    page.evaluate(
      () =>
        (
          window as unknown as { __consoleMockWorkbenchWebSocket: { instances: WebSocket[] } }
        ).__consoleMockWorkbenchWebSocket.instances.filter((socket) =>
          socket.url.includes('/api/workbench/live')
        ).length
    );
  const beforeReplacement = await socketCount();
  await page.evaluate(returnWithSilentSocket, false);
  await expect.poll(socketCount, { timeout: 15000 }).toBe(beforeReplacement + 1);
  expect(
    await page.evaluate(
      () =>
        (
          window as unknown as { __consoleMockWorkbenchWebSocket: { instances: WebSocket[] } }
        ).__consoleMockWorkbenchWebSocket.instances.filter(
          (socket) =>
            socket.url.includes('/api/workbench/live') && socket.readyState === WebSocket.OPEN
        ).length
    )
  ).toBe(1);
  const beforeReady = discoveries;
  // A real event-loop turn must not discover using the replaced connection identity.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  expect(discoveries).toBe(beforeReady);
  expect(await prepares()).toBe(0);
  await ready();
  await expect.poll(prepares).toBe(1);
});

test('Explicit session searches query only the list without restarting Workspace Watch', async ({
  page
}) => {
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  const workspaceWatchRequests: string[] = [];
  const sessionListRequests: {
    readonly url: string;
    readonly workspaceWatchSnapshot: boolean;
  }[] = [];
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname === '/api/workspaces/workspace-1/watch')
      workspaceWatchRequests.push(request.url());
    if (
      url.pathname === '/api/agent-sessions' &&
      url.searchParams.get('workspaceId') === 'workspace-1'
    )
      sessionListRequests.push({
        url: request.url(),
        workspaceWatchSnapshot: request.headers()['x-mar-e2e-workspace-watch-snapshot'] === '1'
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
  await expect(page.getByRole('heading', { name: '工作区', exact: true })).toBeVisible();
  await expect.poll(() => workspaceWatchRequests.length).toBeGreaterThan(0);
  await expect.poll(() => sessionListRequests.length).toBeGreaterThan(0);
  const watchRequestsBeforeRefresh = workspaceWatchRequests.length;
  const sessionListRequestsBeforeRefresh = sessionListRequests.length;

  await page.getByRole('textbox', { name: '搜索工作区会话' }).fill('现有会话');
  await page.getByRole('button', { name: '搜索会话' }).click();

  await expect.poll(() => sessionListRequests.length).toBe(sessionListRequestsBeforeRefresh + 1);
  expect(new URL(sessionListRequests.at(-1)!.url).searchParams.get('query')).toBe('现有会话');
  expect(sessionListRequests.at(-1)).toMatchObject({ workspaceWatchSnapshot: false });
  expect(workspaceWatchRequests).toHaveLength(watchRequestsBeforeRefresh);
});
