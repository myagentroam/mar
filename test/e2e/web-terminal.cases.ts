import { expect, test } from '@playwright/test';
import { mockConsoleApi, mockEmptyWorkspaceFiles, json, write } from './support/web-console-api.js';

import { mockTerminalRelay } from './support/mock-terminal-relay.js';

// Terminal

for (const locale of ['zh-CN', 'en-US'] as const) {
  for (const method of ['POST', 'DELETE'] as const) {
    test(`Terminal ${method} transport failure shows one uncertain-result warning in ${locale}`, async ({
      page
    }) => {
      await page.addInitScript((locale) => {
        localStorage.setItem('mar.locale.v2', locale);
        const BrowserWebSocket = window.WebSocket;
        class MockWebSocket extends EventTarget {
          static readonly OPEN = 1;
          static readonly CLOSED = 3;
          static readonly instances: MockWebSocket[] = [];
          readyState = MockWebSocket.OPEN;
          constructor(
            readonly url: string,
            protocols?: string | string[]
          ) {
            super();
            // Only fake product traffic; the dev server must retain its native reload channel.
            if (!new URL(url, location.href).pathname.startsWith('/api/'))
              return new BrowserWebSocket(url, protocols);
            MockWebSocket.instances.push(this);
            queueMicrotask(() =>
              this.dispatchEvent(
                new MessageEvent('message', {
                  data: JSON.stringify({
                    type: 'attach',
                    terminalId: 'terminal-unknown',
                    afterSequence: 0
                  })
                })
              )
            );
          }
          send(_data: string | ArrayBufferLike | ArrayBufferView | Blob): void {}
          close(): void {
            this.readyState = MockWebSocket.CLOSED;
          }
        }
        Object.defineProperty(window, 'WebSocket', { configurable: true, value: MockWebSocket });
      }, locale);
      await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
      await mockEmptyWorkspaceFiles(page, ['workspace-1']);
      const terminal = {
        id: 'terminal-unknown',
        workspaceId: 'workspace-1',
        profileId: 'default',
        state: 'RUNNING',
        latestSequence: 0
      };
      const writes: string[] = [];
      // A later successful HTTP read would legitimately end the offline state.
      let offline = false;
      await page.route('**/api/**', (route) =>
        offline ? route.abort('failed') : route.fallback()
      );
      await page.route('**/api/terminals**', (route) => {
        const path = new URL(route.request().url()).pathname;
        const requestMethod = route.request().method();
        if (path.endsWith('/attach-ticket')) return json(route, { ticket: 'fixture-ticket' });
        if (requestMethod === 'POST' || requestMethod === 'DELETE') {
          writes.push(requestMethod);
          if (requestMethod === method) {
            offline = true;
            return route.abort('failed');
          }
          return json(route, { terminal });
        }
        if (offline) return route.abort('failed');
        return json(route, { terminals: [terminal] });
      });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto('/console');
      await page
        .getByRole('button', {
          name: locale === 'zh-CN' ? '进入控制台' : 'Open console',
          exact: true
        })
        .click();
      await page
        .getByRole('button', { name: locale === 'zh-CN' ? '工作' : 'Work', exact: true })
        .click();
      const tree = page.locator('.workspace-tree');
      await tree.getByRole('button', { name: /node-1/ }).click();
      await tree.getByRole('button', { name: 'project', exact: true }).click();
      await expect(
        page.locator('.workspace-aside').getByRole('tab', {
          name: locale === 'zh-CN' ? '终端' : 'Terminal',
          exact: true
        })
      ).toHaveCount(0);
      await page.keyboard.press('Control+Shift+Backquote');
      if (method === 'DELETE') {
        await expect(page.locator('.terminal-tab-close')).toBeVisible();
        await page.locator('.terminal-tab-close').click();
      }
      const warning = page.locator('.mar-message--warning');
      await expect(warning).toHaveCount(1);
      await expect(warning).toContainText(
        locale === 'zh-CN'
          ? method === 'POST'
            ? '终端创建结果未知，终端可能已经创建'
            : '终端关闭结果未知，终端可能已经关闭'
          : method === 'POST'
            ? 'The terminal creation result is unknown. A terminal may have been created.'
            : 'The terminal closure result is unknown. The terminal may have been closed.'
      );
      await expect(warning).toContainText('NETWORK_UNAVAILABLE');
      await expect(page.locator('.mar-message--error, .mar-message--success')).toHaveCount(0);
      await expect(page.locator('.workspace-offline-placeholder')).toBeVisible();
      expect(writes.filter((write) => write === method)).toHaveLength(1);
      // Dismissing feedback must not replay the uncertain write.
      await warning.locator('.mar-message-close').click();
      await expect(page.locator('.mar-message')).toHaveCount(0);
      expect(writes.filter((write) => write === method)).toHaveLength(1);
    });
  }
}

for (const scenario of [
  'cached',
  'evicted',
  'navigation',
  'close-terminal-tab',
  'evict-during-terminal-close'
] as const) {
  const evicted = scenario === 'evicted';
  test(`Terminal pending creation ${scenario === 'evict-during-terminal-close' ? 'does not send duplicate closes when evicted during Aside close' : scenario === 'close-terminal-tab' ? 'closes with its outer Aside tab' : scenario === 'navigation' ? 'survives temporary settings and conversation navigation' : evicted ? 'closes after Workspace Tab eviction' : 'stays with its cached Workspace Tab without stealing focus'}`, async ({
    page
  }) => {
    let resolveOpen!: () => void;
    const openGate = new Promise<void>((resolve) => (resolveOpen = resolve));
    let resolveClose!: () => void;
    const closeGate = new Promise<void>((resolve) => (resolveClose = resolve));
    let opens = 0;
    const closes: { terminalId: string; nodeId: string }[] = [];
    const terminals = new Map<
      string,
      {
        id: string;
        workspaceId: string;
        profileId: string;
        state: 'RUNNING';
        latestSequence: number;
      }
    >();
    await page.addInitScript(() => {
      class MockWebSocket extends EventTarget {
        static readonly OPEN = 1;
        static readonly CLOSED = 3;
        static readonly instances: MockWebSocket[] = [];
        readyState = MockWebSocket.OPEN;
        constructor(readonly url: string) {
          super();
          MockWebSocket.instances.push(this);
          queueMicrotask(() =>
            this.dispatchEvent(
              new MessageEvent('message', {
                data: JSON.stringify({
                  type: 'attach',
                  terminalId: 'terminal-pending',
                  afterSequence: 0
                })
              })
            )
          );
        }
        send(): void {}
        close(): void {
          this.readyState = MockWebSocket.CLOSED;
          this.dispatchEvent(new CloseEvent('close'));
        }
      }
      Object.defineProperty(window, 'WebSocket', { configurable: true, value: MockWebSocket });
    });
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
    if (scenario === 'navigation') {
      await page.route(/\/api\/conversations(?:\?.*)?$/, (route) =>
        json(route, { items: [], nextCursor: null })
      );
      await page.route('**/api/conversation-templates', (route) => json(route, { templates: [] }));
    }
    await mockEmptyWorkspaceFiles(page, ['workspace-1', 'workspace-2']);
    await page.route('**/api/workspaces?nodeId=node-1', (route) =>
      json(route, {
        workspaces: [1, 2].map((id) => ({
          id: `workspace-${id}`,
          path: `/project-${id}`,
          kind: 'DIRECTORY'
        }))
      })
    );
    await page.route('**/api/terminals**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/terminals' && route.request().method() === 'POST') {
        opens++;
        const body = route.request().postDataJSON() as { nodeId: string; workspaceId: string };
        expect(body).toMatchObject({ nodeId: 'node-1', workspaceId: 'workspace-1' });
        await openGate;
        const terminal = {
          id: 'terminal-pending',
          workspaceId: body.workspaceId,
          profileId: 'default',
          state: 'RUNNING' as const,
          latestSequence: 0
        };
        terminals.set(terminal.id, terminal);
        return json(route, { terminal });
      }
      if (route.request().method() === 'DELETE') {
        const terminalId = path.split('/').at(-1)!;
        closes.push({ terminalId, ...(route.request().postDataJSON() as { nodeId: string }) });
        if (scenario === 'evict-during-terminal-close') await closeGate;
        terminals.delete(terminalId);
        return json(route, {});
      }
      if (path.endsWith('/attach-ticket')) return json(route, { ticket: 'pending-ticket' });
      return json(route, { terminals: [...terminals.values()] });
    });
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto('/console');
      await page.getByRole('button', { name: '进入控制台' }).click();
      await page.getByRole('button', { name: '工作', exact: true }).click();
      const tree = page.locator('.workspace-tree');
      await tree.getByRole('button', { name: /node-1/ }).click();
      await tree.getByRole('button', { name: 'project-1', exact: true }).click();
      await expect(page.getByRole('button', { name: '添加辅助面标签页' })).toBeVisible();
      await expect(page.getByRole('tab', { name: '终端', exact: true })).toHaveCount(0);
      await page.keyboard.press('Control+Shift+Backquote');
      await expect.poll(() => opens).toBe(1);
      const first = page.locator('.workspace-tab[data-tab-id="node-1:workspace-1"]');
      if (scenario === 'close-terminal-tab' || scenario === 'evict-during-terminal-close') {
        const aside = page.locator('.workspace-aside');
        await aside.getByRole('button', { name: '关闭 终端', exact: true }).click();
        resolveOpen();
        if (scenario === 'evict-during-terminal-close') {
          await expect.poll(() => closes.length).toBe(1);
          await first.hover();
          await first.locator('.tab-close').click();
          await expect(first).toHaveCount(0);
          resolveClose();
          await expect.poll(() => terminals.size).toBe(0);
        }
        await expect(aside.getByRole('tab', { name: '终端', exact: true })).toHaveCount(0);
        expect(closes).toEqual([{ terminalId: 'terminal-pending', nodeId: 'node-1' }]);
        expect(terminals.size).toBe(0);
        return;
      }
      if (scenario === 'navigation') {
        for (const name of ['设置', '对话']) {
          if (name === '设置') await page.getByRole('button', { name, exact: true }).click();
          else {
            await page.getByRole('button', { name: '工作', exact: true }).click();
            await page.getByRole('radio', { name: '对话' }).check();
            await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
          }
          await expect(page.locator('.terminal-dock')).toHaveCount(1);
          await expect(page.locator('.terminal-dock')).toBeHidden();
          expect(closes).toEqual([]);
        }
        const conversationNavigation = page.locator('[data-tab-id=chat] [role=tab]');
        await conversationNavigation.focus();
        resolveOpen();
        await expect(page.locator('.xterm-host')).toHaveCount(1);
        await expect(page.locator('.xterm-host')).toBeHidden();
        await expect(conversationNavigation).toBeFocused();
        expect(closes).toEqual([]);
        await first.getByRole('tab').click();
        await expect(page.locator('.xterm-host')).toBeVisible();
        for (const name of ['设置', '对话']) {
          if (name === '设置') await page.getByRole('button', { name, exact: true }).click();
          else await conversationNavigation.click();
          await expect(page.locator('.xterm-host')).toBeHidden();
          expect(closes).toEqual([]);
          if (name === '设置')
            await page.getByRole('button', { name: '工作', exact: true }).click();
          else await first.getByRole('tab').click();
          await expect(page.locator('.xterm-host')).toBeVisible();
          await expect(page.locator('.terminal-tab-select')).toHaveCount(1);
        }
        expect(opens).toBe(1);
        await first.locator('.tab-close').click();
        await expect
          .poll(() => closes)
          .toEqual([{ terminalId: 'terminal-pending', nodeId: 'node-1' }]);
        expect(terminals.size).toBe(0);
        return;
      }
      await tree.getByRole('button', { name: 'project-2', exact: true }).click();
      const second = page.locator('.workspace-tab[data-tab-id="node-1:workspace-2"]');
      await expect(second.getByRole('tab')).toHaveAttribute('aria-selected', 'true');
      if (evicted) {
        await first.hover();
        await first.locator('.tab-close').click();
        await expect(first).toHaveCount(0);
      }
      await second.getByRole('tab').focus();
      resolveOpen();
      if (evicted) {
        await expect
          .poll(() => closes)
          .toEqual([{ terminalId: 'terminal-pending', nodeId: 'node-1' }]);
        expect(terminals.size).toBe(0);
        await expect(page.locator('.xterm-host')).toHaveCount(0);
      } else {
        await expect(page.locator('.xterm-host')).toHaveCount(1);
        await expect(page.locator('.xterm-host')).toBeHidden();
        await expect(second.getByRole('tab')).toBeFocused();
        expect(closes).toEqual([]);
        await first.getByRole('tab').click();
        await expect(page.locator('.xterm-host')).toBeVisible();
        await expect(page.locator('.terminal-tab-select')).toHaveCount(1);
        expect(opens).toBe(1);
        await page.locator('.terminal-tab-close').click();
        await expect
          .poll(() => closes)
          .toEqual([{ terminalId: 'terminal-pending', nodeId: 'node-1' }]);
        expect(terminals.size).toBe(0);
      }
      await expect(second.getByRole('tab')).toHaveAttribute(
        'aria-selected',
        evicted ? 'true' : 'false'
      );
    } finally {
      resolveOpen();
      resolveClose();
    }
  });
}

test('Terminal creation, attachment, resizing, and closure require explicit Node capability', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  let terminalModuleRequested = false;
  let releaseTerminalModule!: () => void;
  const pendingTerminalModule = new Promise<void>((resolve) => (releaseTerminalModule = resolve));
  page.once('close', releaseTerminalModule);
  await page.route(/\/TerminalTabView(?:\.vue|-[^/]+\.js)(?:\?.*)?$/, async (route) => {
    terminalModuleRequested = true;
    await pendingTerminalModule;
    await route.continue();
  });
  const writes: {
    readonly url: string;
    readonly csrf: string | undefined;
    readonly body: string;
  }[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('mar.theme', 'daylight');
    const clipboardWrites: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => 'clipboard paste',
        writeText: async (value: string) => {
          clipboardWrites.push(value);
        }
      }
    });
    Object.defineProperty(window, '__terminalClipboardWrites', {
      configurable: true,
      value: clipboardWrites
    });
  });
  const relay = await mockTerminalRelay(page);
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], writes);
  await page.route('**/api/nodes', (route) =>
    json(route, {
      nodes: [
        {
          id: 'node-1',
          platform: 'windows',
          architecture: 'x64',
          nodeAppVersion: '0.9.36',
          nodeVersion: 'v24.15.0',
          metadata: { osRelease: '10.0.19041' },
          connected: true,
          disabled: false,
          capabilities: {}
        }
      ]
    })
  );
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        revision: 1,
        observedAt: 1_900_000_000_000,
        platform: 'windows',
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        git: { available: true, reasonCode: null, supportsHistory: true },
        terminal: {
          available: true,
          reasonCode: null,
          supportsPty: true,
          supportsConPty: true,
          supportsReplay: true,
          supportsReadonlyAttach: true,
          supportsTakeover: true,
          maxTerminals: 10,
          maxReplayBytes: 1_048_576,
          reconnectWindowMs: 60_000,
          profiles: [{ id: 'default', label: 'Default shell', isDefault: true }]
        },
        runners: []
      }
    })
  );
  let csrfRenewals = 0;
  await page.route('**/api/auth/csrf', (route) => {
    csrfRenewals += 1;
    expect(route.request().postData()).toBe('{}');
    return json(route, { csrfToken: 'csrf-2' });
  });
  let terminalSequence = 0;
  const terminals = new Map<
    string,
    {
      readonly id: string;
      readonly workspaceId: string | null;
      readonly profileId: string;
      readonly state: 'RUNNING';
      readonly latestSequence: number;
    }
  >();
  let rejectStaleAttachTicket = true;
  await page.route('**/api/terminals**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/terminals' && route.request().method() === 'POST') {
      const request = JSON.parse(route.request().postData() ?? '{}') as { workspaceId?: string };
      const terminal = {
        id: `terminal-${++terminalSequence}`,
        workspaceId: request.workspaceId ?? null,
        profileId: 'default',
        state: 'RUNNING' as const,
        latestSequence: 0
      };
      terminals.set(terminal.id, terminal);
      return write(route, writes, { terminal });
    }
    if (path.endsWith('/attach-ticket')) {
      if (rejectStaleAttachTicket) {
        rejectStaleAttachTicket = false;
        writes.push({
          url: route.request().url(),
          csrf: route.request().headers()['x-csrf-token'],
          body: route.request().postData() ?? ''
        });
        return json(route, { error: { code: 'CSRF_INVALID' } }, 403);
      }
      const terminalId = path.split('/').at(-2)!;
      const { afterSequence } = JSON.parse(route.request().postData() ?? '{}') as {
        afterSequence: number;
      };
      return write(route, writes, { ticket: relay.ticket(terminalId, afterSequence) });
    }
    if (path.startsWith('/api/terminals/')) {
      terminals.delete(path.split('/').at(-1) ?? '');
      return write(route, writes, {
        terminal: { id: path.split('/').at(-1), state: 'CLOSED', latestSequence: 1 }
      });
    }
    if (path !== '/api/terminals') return route.fallback();
    return json(route, { terminals: [...terminals.values()] });
  });
  async function toggleTerminalShortcut(focusedTerminal = false): Promise<void> {
    if (focusedTerminal) {
      await page.locator('.xterm-host').evaluate((host) => {
        host.addEventListener('keydown', (event) => event.stopPropagation(), { once: true });
        return host.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            code: 'Backquote',
            ctrlKey: true,
            key: '~',
            shiftKey: true
          })
        );
      });
      return;
    }
    await page.evaluate(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          code: 'Backquote',
          ctrlKey: true,
          key: '~',
          shiftKey: true
        })
      )
    );
  }
  async function terminalGeometry(): Promise<{
    readonly cols: number;
    readonly rows: number;
    readonly cursorColumn: number;
    readonly cursorRow: number;
    readonly hostWidth: number;
    readonly hostHeight: number;
    readonly screenWidth: number;
    readonly screenHeight: number;
    readonly lines: readonly string[];
  } | null> {
    return page.locator('.xterm-host').evaluate((host) => {
      const screen = host.querySelector<HTMLElement>('.xterm-screen');
      const cursor = host.querySelector<HTMLElement>('.xterm-cursor');
      const rows = [...host.querySelectorAll<HTMLElement>('.xterm-rows > div')];
      if (screen === null || cursor === null || rows.length === 0) return null;
      const cursorBounds = cursor.getBoundingClientRect();
      const screenBounds = screen.getBoundingClientRect();
      const hostBounds = host.getBoundingClientRect();
      const cursorRow = rows.findIndex((row) => row.contains(cursor));
      if (cursorBounds.width <= 0 || cursorRow < 0) return null;
      return {
        cols: Math.round(screenBounds.width / cursorBounds.width),
        rows: rows.length,
        cursorColumn: Math.round(
          (cursorBounds.left - rows[cursorRow]!.getBoundingClientRect().left) / cursorBounds.width
        ),
        cursorRow,
        hostWidth: hostBounds.width,
        hostHeight: hostBounds.height,
        screenWidth: screenBounds.width,
        screenHeight: screenBounds.height,
        lines: rows.map((row) => (row.textContent ?? '').replaceAll('\u00a0', ' ').trimEnd())
      };
    });
  }

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.getByRole('button', { name: '节点操作' }).click();
  await page.getByRole('menuitem', { name: '添加工作区' }).click();
  const registration = page.getByRole('dialog', { name: '登记工作区', exact: true });
  await expect(registration).toBeVisible();
  await registration.getByRole('button', { name: '关闭此对话框' }).click();
  await expect(registration).toBeHidden();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: /project/ }).click();
  expect(terminals.size).toBe(0);
  await expect(page.locator('.xterm-host')).toHaveCount(0);
  expect(terminalModuleRequested).toBe(false);
  const aside = page.locator('.workspace-aside');
  const terminalTab = aside.getByRole('tab', { name: '终端', exact: true });
  const addAsideTab = aside.getByRole('button', { name: '添加辅助面标签页' });
  async function openTerminalFromAside(): Promise<void> {
    await addAsideTab.click();
    await page.getByRole('menuitem', { name: '终端', exact: true }).click();
    await expect(terminalTab).toHaveAttribute('aria-selected', 'true');
  }
  await expect(terminalTab).toHaveCount(0);
  await expect(addAsideTab).toBeVisible();
  await addAsideTab.click();
  await expect(page.getByRole('menuitem', { name: '终端', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Shift+Backquote');
  await expect(terminalTab).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => terminalModuleRequested).toBe(true);
  releaseTerminalModule();
  await expect(page.locator('.xterm-helper-textarea')).toBeAttached();
  await expect
    .poll(() =>
      page.locator('.xterm-host').evaluate((host) => host.contains(document.activeElement))
    )
    .toBe(true);
  await expect(page.locator('.terminal-tab-add')).toBeEnabled();
  await toggleTerminalShortcut(true);
  await expect(page.locator('.xterm-host')).toBeHidden();
  await expect(terminalTab).toHaveAttribute('aria-selected', 'false');
  expect(terminals.size).toBe(1);
  await toggleTerminalShortcut();
  await expect(terminalTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.admin-terminal-header')).toHaveCSS('min-height', '32px');
  await expect(page.getByRole('button', { name: '重新连接' })).toHaveCount(0);
  await expect(page.locator('.xterm-host')).toBeVisible();
  await expect
    .poll(() =>
      page.locator('.xterm-host').evaluate((host) => host.contains(document.activeElement))
    )
    .toBe(true);
  await expect(page.locator('.admin-terminal-status')).toHaveCount(0);
  const backgrounds = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--mar-bg-chrome)';
    probe.style.backgroundColor = 'var(--mar-terminal-background)';
    document.body.append(probe);
    const style = getComputedStyle(probe);
    const colors = { chrome: style.color, terminal: style.backgroundColor };
    probe.remove();
    return colors;
  });
  await expect(page.locator('.admin-terminal')).toHaveCSS('background-color', backgrounds.chrome);
  await expect(page.locator('.admin-terminal-body')).toHaveCSS(
    'box-shadow',
    `${backgrounds.terminal} 0px 0px 0px 4px inset`
  );
  await expect(page.locator('.admin-terminal-body .xterm-scrollable-element')).toHaveCSS(
    'background-color',
    backgrounds.terminal
  );
  await expect(page.locator('.xterm-host')).toBeVisible();
  await expect(page.locator('.xterm-host')).toHaveJSProperty(
    'clientWidth',
    await page.locator('.admin-terminal-body').evaluate((element) => element.clientWidth - 8)
  );
  await expect(page.locator('.xterm-host')).toHaveJSProperty(
    'clientHeight',
    await page.locator('.admin-terminal-body').evaluate((element) => element.clientHeight - 8)
  );
  await expect
    .poll(() =>
      page.locator('.xterm-host').evaluate((host) => {
        const screen = host.querySelector<HTMLElement>('.xterm-screen');
        if (screen === null) return Number.NEGATIVE_INFINITY;
        return host.getBoundingClientRect().height - screen.getBoundingClientRect().height;
      })
    )
    .toBeGreaterThanOrEqual(0);
  await expect
    .poll(() =>
      page.locator('.xterm-host').evaluate((host) => {
        const screen = host.querySelector<HTMLElement>('.xterm-screen');
        const row = host.querySelector<HTMLElement>('.xterm-rows > div');
        if (screen === null || row === null) return Number.POSITIVE_INFINITY;
        return (
          host.getBoundingClientRect().height -
          screen.getBoundingClientRect().height -
          row.getBoundingClientRect().height
        );
      })
    )
    .toBeLessThan(0);
  await expect
    .poll(() =>
      page.locator('.xterm-host').evaluate((host) => {
        const lastRow = host.querySelector<HTMLElement>('.xterm-rows > div:last-child');
        return lastRow === null
          ? Number.POSITIVE_INFINITY
          : lastRow.getBoundingClientRect().bottom - host.getBoundingClientRect().bottom;
      })
    )
    .toBeLessThanOrEqual(0);
  await expect(page.locator('.terminal-tab-select')).toHaveCSS('cursor', 'pointer');
  await expect(page.locator('.terminal-tab-select')).toHaveCSS('font-size', '13px');
  await expect(page.locator('.terminal-tab-select')).toHaveCSS('font-weight', '500');
  await expect(page.locator('.terminal-tab-close')).toHaveCSS('cursor', 'pointer');
  await expect(page.locator('.terminal-tab-close')).toHaveCount(1);
  await expect(page.locator('.terminal-tab-close')).toHaveCSS('width', '24px');
  await expect(page.locator('.terminal-tab-close svg')).toHaveCount(1);
  await expect(page.locator('.terminal-tab:not(.terminal-tab-add)')).toHaveCount(1);
  await expect(
    page.locator('.admin-terminal-actions').getByRole('button', { name: '新建终端' })
  ).toHaveCount(0);
  await expect(page.locator('.terminal-tab-add')).toBeVisible();
  const terminalTabPlacement = await page.locator('.terminal-tabs').evaluate((element) => {
    const tabs = [...element.querySelectorAll<HTMLElement>('.terminal-tab:not(.terminal-tab-add)')];
    const add = element.querySelector<HTMLElement>('.terminal-tab-add');
    return {
      lastRight: tabs.at(-1)?.getBoundingClientRect().right,
      addLeft: add?.getBoundingClientRect().left
    };
  });
  if (terminalTabPlacement.addLeft === undefined) throw new Error('TERMINAL_ADD_TAB_MISSING');
  expect(terminalTabPlacement.addLeft - (terminalTabPlacement.lastRight ?? 0)).toBeCloseTo(3, 0);
  expect(csrfRenewals).toBe(1);
  const terminalRow = page.locator('.xterm-rows > div').filter({ hasText: 'replayed output' });
  await expect(terminalRow).toBeVisible();
  await page.locator('.xterm-screen').dblclick({ position: { x: 35, y: 8 } });
  const clipboardWrites = () =>
    page.evaluate(
      () => (window as unknown as { __terminalClipboardWrites: string[] }).__terminalClipboardWrites
    );
  expect(await clipboardWrites()).toEqual([]);
  await page.locator('.xterm-screen').click({ button: 'right' });
  const terminalMenu = page
    .getByRole('menu')
    .filter({ has: page.getByRole('menuitem', { name: '清屏' }) });
  await expect(terminalMenu).toBeVisible();
  await expect(terminalMenu.getByRole('menuitem', { name: '复制' })).toBeEnabled();
  await terminalMenu.getByRole('menuitem', { name: '复制' }).click();
  await expect.poll(async () => (await clipboardWrites()).at(-1)).toContain('replayed');
  const touchMenuOpened = await page.locator('.xterm-screen').evaluate((screen) => {
    const bounds = screen.getBoundingClientRect();
    const event = new PointerEvent('contextmenu', {
      pointerType: 'touch',
      bubbles: true,
      cancelable: true,
      clientX: bounds.left + 16,
      clientY: bounds.top + 16
    });
    return !screen.dispatchEvent(event);
  });
  expect(touchMenuOpened).toBe(true);
  await expect(terminalMenu).toBeVisible();
  expect(relay.frames().filter((frame) => frame.type === 'input')).toHaveLength(0);
  await terminalMenu.getByRole('menuitem', { name: '粘贴' }).click();
  await expect
    .poll(() =>
      relay
        .frames()
        .filter((frame) => frame.type === 'input')
        .map((frame) => new TextDecoder().decode(frame.data))
    )
    .toEqual(['clipboard paste']);
  await expect(terminalMenu).toHaveCount(0);
  await relay.output('terminal-1', '\r\nabc\nX', 2);
  await expect
    .poll(async () => (await terminalGeometry())?.lines.find((line) => line.endsWith('X')))
    .toBe('   X');

  const resizeFrames = () => relay.frames().filter((frame) => frame.type === 'resize');
  await expect.poll(() => resizeFrames().length).toBeGreaterThan(0);
  const resizeCountBeforeHostChange = resizeFrames().length;
  await page.locator('.admin-terminal-body').evaluate((element) => {
    element.style.width = '620px';
  });
  await expect.poll(() => resizeFrames().length).toBeGreaterThan(resizeCountBeforeHostChange);
  const resized = resizeFrames().at(-1);
  const resizedGeometry = await terminalGeometry();
  expect(resizedGeometry).not.toBeNull();
  expect(resized).toMatchObject({
    type: 'resize',
    rows: resizedGeometry?.rows,
    cols: resizedGeometry?.cols
  });
  expect(resizedGeometry!.screenWidth).toBeLessThanOrEqual(resizedGeometry!.hostWidth + 0.5);
  expect(resizedGeometry!.screenHeight).toBeLessThanOrEqual(resizedGeometry!.hostHeight + 0.5);

  const prompt = 'PS C:\\work> ';
  const previousCommand = prompt + 'o'.repeat(resizedGeometry!.cols + 8 - prompt.length);
  const recalledFirstLine =
    `${prompt}中文😀` + 'n'.repeat(resizedGeometry!.cols - prompt.length - 6);
  const recalledSecondLine = 'n'.repeat(5);
  const recalledCommand = recalledFirstLine + recalledSecondLine;
  await relay.output(
    'terminal-1',
    `\x1bc${previousCommand}\r\x1b[2K\x1b[1A\r\x1b[2K${recalledCommand}`,
    3
  );
  await expect
    .poll(async () => {
      const geometry = await terminalGeometry();
      return geometry === null
        ? null
        : {
            firstLine: geometry.lines[0],
            secondLine: geometry.lines[1],
            cursorColumn: geometry.cursorColumn,
            cursorRow: geometry.cursorRow
          };
    })
    .toEqual({
      firstLine: recalledFirstLine,
      secondLine: recalledSecondLine,
      cursorColumn: 5,
      cursorRow: 1
    });
  const legacyWrappedLine = 'w'.repeat(resizedGeometry!.cols + 8);
  await relay.output('terminal-1', `\x1bc${legacyWrappedLine}\r\n`, 4);
  await expect
    .poll(async () => {
      const geometry = await terminalGeometry();
      return geometry === null ? null : geometry.lines.slice(0, 2);
    })
    .toEqual([
      legacyWrappedLine.slice(0, resizedGeometry!.cols),
      legacyWrappedLine.slice(resizedGeometry!.cols)
    ]);
  const resizeCountBeforeConPtyWiden = resizeFrames().length;
  await page.locator('.admin-terminal-body').evaluate((element) => {
    element.style.width = '900px';
  });
  await expect.poll(() => resizeFrames().length).toBeGreaterThan(resizeCountBeforeConPtyWiden);
  await expect
    .poll(async () => {
      const geometry = await terminalGeometry();
      return geometry === null ? null : geometry.lines.slice(0, 2);
    })
    .toEqual([
      legacyWrappedLine.slice(0, resizedGeometry!.cols),
      legacyWrappedLine.slice(resizedGeometry!.cols)
    ]);
  const widenedCols = resizeFrames().at(-1)!.cols;
  // Restore the actual pane before pointer input. A 900px test body overflows
  // its clipped parent; browsers can scroll it when opening the context menu.
  await page
    .locator('.admin-terminal-body')
    .evaluate((element) => element.style.removeProperty('width'));
  await expect.poll(() => resizeFrames().at(-1)?.cols).toBeLessThan(widenedCols);
  await page.locator('.xterm-screen').click({ button: 'right' });
  await expect(terminalMenu).toBeVisible();
  const framesBeforeClear = relay.frames().length;
  await terminalMenu.getByRole('menuitem', { name: '清屏' }).click();
  await expect(page.locator('.xterm-rows')).not.toContainText(legacyWrappedLine.slice(0, 32));
  expect(relay.frames()).toHaveLength(framesBeforeClear);
  await relay.output('terminal-1', '\x1b[?1000h\x1b[?1006h\r\nvim select 12345', 5);
  const vimTextRow = page.locator('.xterm-rows > div').filter({ hasText: 'vim select 12345' });
  await expect(vimTextRow).toBeVisible();
  const vimRowBounds = await vimTextRow.boundingBox();
  const cursorBounds = await page.locator('.xterm-cursor').boundingBox();
  expect(vimRowBounds).not.toBeNull();
  expect(cursorBounds).not.toBeNull();
  await page.keyboard.down('Shift');
  await page.mouse.move(vimRowBounds!.x + cursorBounds!.width * 4 + 2, vimRowBounds!.y + 7);
  await page.mouse.down();
  await page.mouse.move(vimRowBounds!.x + cursorBounds!.width * 10 + 2, vimRowBounds!.y + 7, {
    steps: 3
  });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  const framesBeforeVimRightClick = relay.frames().length;
  await page.locator('.xterm-screen').click({ button: 'right' });
  await expect(terminalMenu).toBeVisible();
  expect(relay.frames()).toHaveLength(framesBeforeVimRightClick);
  await expect(terminalMenu.getByRole('menuitem', { name: '复制' })).toBeEnabled();
  await terminalMenu.getByRole('menuitem', { name: '复制' }).click();
  await expect.poll(async () => (await clipboardWrites()).at(-1)).toBe('select');
  await page.locator('.xterm-screen').click({ button: 'right' });
  await expect(terminalMenu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(terminalMenu).toHaveCount(0);
  await relay.output('terminal-1', '\x1b[?1000l\x1b[?1006l', 6);
  const socketCountBeforeNetworkDrop = relay.count();
  relay.drop();
  await expect(page.locator('.admin-terminal-status')).toContainText(
    /终端连接中断，\d+ 秒后自动重连/
  );
  await expect.poll(relay.count).toBe(socketCountBeforeNetworkDrop + 1);
  await expect(page.locator('.admin-terminal-status')).toHaveCount(0);
  const socketCountBeforeHiddenReconnect = relay.count();
  await toggleTerminalShortcut(true);
  await expect(terminalTab).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('.xterm-host')).toBeHidden();
  relay.drop();
  await expect.poll(relay.count).toBe(socketCountBeforeHiddenReconnect + 1);
  await expect(page.locator('.admin-terminal-status')).toHaveCount(0);
  expect(resizeFrames()).toHaveLength(0);
  await toggleTerminalShortcut();
  await expect(page.locator('.xterm-host')).toBeVisible();
  await expect.poll(() => resizeFrames().length).toBeGreaterThan(0);
  await expect
    .poll(() =>
      page.locator('.xterm-host').evaluate((host) => host.contains(document.activeElement))
    )
    .toBe(true);
  await page.locator('.terminal-tab-add').click();
  await expect(page.locator('.terminal-tab:not(.terminal-tab-add)')).toHaveCount(2);
  await page.getByRole('button', { name: '关闭终端 2' }).click();
  await expect(page.locator('.terminal-tab:not(.terminal-tab-add)')).toHaveCount(1);
  await expect(terminalTab).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: '关闭终端 1' }).click();
  await expect(terminalTab).toHaveCount(0);
  await expect(page.locator('.xterm-host')).toBeHidden();
  await openTerminalFromAside();
  await expect(page.locator('.terminal-tab:not(.terminal-tab-add)')).toHaveCount(1);
  await expect(page.locator('.admin-terminal-status')).toHaveCount(0);
  await page.locator('.terminal-tab-add').click();
  await expect(page.locator('.terminal-tab:not(.terminal-tab-add)')).toHaveCount(2);
  await aside.getByRole('button', { name: '关闭 终端', exact: true }).click();
  await expect(terminalTab).toHaveCount(0);
  expect(terminals.size).toBe(0);
  await openTerminalFromAside();
  await expect(page.locator('.terminal-tab:not(.terminal-tab-add)')).toHaveCount(1);
  const previousTerminalId = [...terminals.keys()][0];
  await page.reload();
  await expect(addAsideTab).toBeVisible();
  await expect(terminalTab).toHaveCount(0);
  await expect(page.locator('.xterm-host')).toHaveCount(0);
  expect([...terminals.keys()]).toEqual([previousTerminalId]);
  await openTerminalFromAside();
  await expect(page.locator('.terminal-tab:not(.terminal-tab-add)')).toHaveCount(1);
  expect(terminals.size).toBe(2);
  expect(terminals.has(previousTerminalId!)).toBe(true);
  expect(writes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        url: expect.stringContaining('/api/terminals'),
        body: expect.stringContaining('"workspaceId":"workspace-1"')
      }),
      expect.objectContaining({
        url: expect.stringContaining('/attach-ticket'),
        csrf: 'csrf-1'
      }),
      expect.objectContaining({
        url: expect.stringContaining('/attach-ticket'),
        csrf: 'csrf-2'
      }),
      expect.objectContaining({
        url: expect.stringMatching(/\/api\/terminals\/terminal-\d+$/)
      })
    ])
  );
});

test('Terminal retains command output across Automations navigation', async ({ page }) => {
  await page.setViewportSize({ width: 1563, height: 1041 });
  const relay = await mockTerminalRelay(page);
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await mockEmptyWorkspaceFiles(page, ['workspace-1']);
  const terminal = {
    id: 'terminal-1',
    workspaceId: 'workspace-1',
    profileId: 'default',
    state: 'RUNNING',
    latestSequence: 0
  };
  let opens = 0;
  let attachments = 0;
  await page.route('**/api/terminals**', (route) => {
    const request = route.request();
    if (request.url().endsWith('/attach-ticket')) {
      attachments++;
      return json(route, {
        ticket: relay.ticket(terminal.id, request.postDataJSON().afterSequence)
      });
    }
    if (request.method() === 'POST') {
      opens++;
      return json(route, { terminal });
    }
    return json(route, { terminals: opens ? [terminal] : [] });
  });
  await page.route(/\/api\/automations(?:\?.*)?$/, (route) =>
    json(route, {
      items: [],
      nodes: [],
      unavailableNodeIds: [],
      page: 1,
      pageSize: 20,
      total: 0,
      hasMore: false
    })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const rail = page.locator('.activity-rail');
  const work = rail.getByRole('button', { name: '工作', exact: true });
  await work.click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project', exact: true }).click();
  await expect(page.getByRole('button', { name: '添加辅助面标签页' })).toBeVisible();
  await page.keyboard.press('Control+Shift+Backquote');
  const rows = page.locator('.xterm-rows');
  await expect(rows).toContainText('replayed output');
  const attached = relay.count();
  const originalRows = await rows.elementHandle();

  const lines = Array.from({ length: 40 }, (_, i) => `upload [${i}] ` + 'x'.repeat(50));
  await relay.output(terminal.id, lines.slice(0, 15).join('\r\n') + '\r\n', 2);
  await expect(rows).toContainText(lines[14]!);
  const automations = rail.getByRole('button', { name: '自动化', exact: true });
  const aside = page.locator('.workspace-aside');
  const resizes = () => relay.frames().filter((frame) => frame.type === 'resize');
  await expect.poll(() => resizes().length).toBeGreaterThan(0);
  const initialSize = resizes().at(-1)!;
  const initialCount = resizes().length;
  // Keep the same terminal across navigation. A restored grid can lag for more than
  // one paint without a CSS animation, including when reduced motion is enabled.
  const tail = Array.from({ length: 80 }, (_, i) => `background output ${i}`);
  for (const frames of [1, 6]) {
    await automations.click();
    await expect(page.locator('.schedule-filters')).toBeVisible();
    await expect(rows).toBeHidden();
    if (frames === 1)
      await relay.output(terminal.id, lines.slice(15).join('\r\n') + '\r\ndone\r\n', 3);
    else await relay.output(terminal.id, tail.join('\r\n') + '\r\n', 4);
    await page.evaluate((frames) => {
      const observer = new MutationObserver(() => {
        const aside = document.querySelector<HTMLElement>('.workspace-aside');
        if (!aside) return;
        observer.disconnect();
        aside.dataset.restoring = 'true';
        aside.style.minWidth = '0';
        aside.style.width = '24px';
        const layout = new ResizeObserver(() => {
          layout.disconnect();
          const restore = () => {
            if (--frames > 0) return void requestAnimationFrame(restore);
            aside.style.removeProperty('width');
            aside.style.removeProperty('min-width');
            aside.dataset.restoring = 'false';
          };
          requestAnimationFrame(restore);
        });
        layout.observe(aside);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }, frames);
    await work.click();
    await expect(aside).toHaveAttribute('data-restoring', 'false');
    await expect(rows).toBeVisible();
    expect(await rows.evaluate((element, original) => element === original, originalRows)).toBe(
      true
    );
    if (frames === 6) {
      await expect(rows).toContainText(tail.at(-1)!);
      await relay.output(terminal.id, 'still live\r\n', 5);
      await expect(rows).toContainText('still live');
      // Page through xterm's buffer rather than assuming a wheel delta maps to pixels.
      const input = page.locator('.xterm-helper-textarea');
      const pages = Math.ceil((lines.length + tail.length + 4) / (initialSize.rows - 1));
      for (let i = 0; i < pages; i++) await input.press('Shift+PageUp');
    }
    await expect(rows.locator(':scope > div')).toContainText(['replayed output', ...lines, 'done']);
    expect(resizes()).toHaveLength(initialCount);
  }
  // A real panel resize must still fit and synchronize with the PTY.
  const grip = page.locator('.workbench-aside-resize');
  await grip.hover();
  const bounds = (await grip.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(bounds.x + 48, bounds.y + bounds.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => resizes().at(-1)?.cols).toBeLessThan(initialSize.cols);
  await expect(rows.locator(':scope > div')).toContainText(['replayed output', ...lines, 'done']);
  expect(attachments).toBe(1);
  expect(opens).toBe(1);
  expect(relay.count()).toBe(attached);
});
