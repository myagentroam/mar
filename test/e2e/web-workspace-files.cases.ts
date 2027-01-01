import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';
import { emitMockSessionEvent, mockConsoleApi, json } from './support/web-console-api.js';
async function openDirtyFileWindow(page: Page) {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'GIT_WORKSPACE', true);
  await page.addInitScript(() => localStorage.setItem('mar.file-editor.default-mode', 'edit'));
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'UNAVAILABLE' } })
  );
  await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    expect(path).toBe('src/main.ts');
    return Buffer.from('source');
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
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page.locator('.file-tree-row[data-file-path="src/main.ts"]').click();
  const editor = page.locator('.workspace-file-tabs .cm-content');
  await editor.fill('unsaved aside content');
  await expect(editor).toContainText('unsaved aside content');
  return editor;
}
// Files, Git, uploads, and the resource tree

test('Returning from Chat keeps a short selected folder aligned in Files', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'DIRECTORY', true);
  await page.route('**/api/conversation-templates', (route) => json(route, { templates: [] }));
  await page.route('**/api/workspaces/workspace-1/files?*', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path');
    const entries =
      path === 'src'
        ? []
        : [{ path: 'src', name: 'src', kind: 'DIRECTORY', size: 0, modifiedAt: 1 }];
    return json(route, { files: { entries, nextCursor: null, truncated: false } });
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  const tree = page.locator('.workspace-tree');
  await tree.getByRole('button', { name: /node-1/ }).click();
  await tree.getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const files = page.locator('.workspace-aside .workspace-file-tree');
  const folder = files.locator('[data-file-path="src"]');
  await folder.click();
  await expect(folder).toHaveAttribute('aria-selected', 'true');
  const grid = page.locator('.workspace-grid');
  const settledGeometry = async () => {
    await expect.poll(() => grid.evaluate((el) => el.getAnimations().length)).toBe(0);
    expect(await grid.evaluate((el) => el.scrollLeft)).toBe(0);
    return files.evaluate((el) => ({
      width: el.clientWidth,
      content: el.scrollWidth,
      offset: el.scrollLeft
    }));
  };
  const before = await settledGeometry();
  expect(before.width).toBeGreaterThan(0);
  expect(before.content).toBe(before.width);
  expect(before.offset).toBe(0);
  await page.getByRole('radio', { name: '对话', exact: true }).check();
  await page.locator('.conversation-ungrouped-group .conversation-section-add').click();
  await expect(files).toBeHidden();
  await page.locator('.workspace-tab').filter({ hasText: 'project' }).getByRole('tab').click();
  await expect(folder).toHaveAttribute('aria-selected', 'true');
  await expect(folder).toBeInViewport({ ratio: 1 });
  expect(await settledGeometry()).toEqual(before);
});
test('samples first and warm mobile Files opening with a populated directory', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'DIRECTORY', true);
  const entries = Array.from({ length: 180 }, (_, index) => ({
    path: `file-${String(index).padStart(3, '0')}.ts`,
    name: `file-${String(index).padStart(3, '0')}.ts`,
    kind: 'FILE',
    size: 25,
    modifiedAt: 1
  }));
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, { files: { entries, nextCursor: null, truncated: false } })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await selectMobileMode(page, '工作');
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('button', { name: '打开会话列表' }).click();
  await page.locator('.session-link').first().click();
  await expect(page.getByText('正在同步对话', { exact: true })).toBeVisible();
  await page.waitForTimeout(700);
  const open = page.getByRole('button', { name: '打开辅助工作面' });
  const aside = page.locator('.workspace-aside');
  const cdp = process.env.MAR_FILES_TRACE === '1' ? await page.context().newCDPSession(page) : null;
  if (cdp) await cdp.send('Profiler.enable');
  const results: Array<{
    firstFrame: number;
    frames: number[];
    longTasks: number[];
    nodes: number;
  }> = [];
  for (const phase of ['first', 'warm']) {
    const before = await page.evaluate(() => ({
      nodes: document.querySelectorAll('*').length,
      poppers: document.querySelectorAll('.mar-tooltip').length,
      markdown: document.querySelectorAll('.agent-markdown').length
    }));
    await page.evaluate(() => {
      const main = document.querySelector('.conversation-panel');
      if (!main) throw new Error('MAIN_PANEL_MISSING');
      const markdown = [...main.querySelectorAll('.agent-markdown')];
      const state = { added: 0, removed: 0, markdown, observer: new MutationObserver(() => {}) };
      state.observer = new MutationObserver((records) => {
        for (const record of records) {
          state.added += record.addedNodes.length;
          state.removed += record.removedNodes.length;
        }
      });
      state.observer.observe(main, { childList: true, subtree: true });
      (window as unknown as { __mainMutationSample: typeof state }).__mainMutationSample = state;
    });
    if (cdp) {
      await cdp.send('Profiler.start');
      await cdp.send('Tracing.start', {
        categories: 'devtools.timeline,v8,blink.user_timing',
        transferMode: 'ReturnAsStream'
      });
    }
    await open.evaluate((element) => {
      element.addEventListener(
        'click',
        () => {
          const state = {
            firstFrame: 0,
            frames: [] as number[],
            longTasks: [] as number[],
            nodes: 0,
            stop: () => {}
          };
          (window as unknown as { __filesOpenSample: typeof state }).__filesOpenSample = state;
          const started = performance.now();
          let last = 0;
          let running = true;
          const observer = new PerformanceObserver((list) =>
            state.longTasks.push(...list.getEntries().map((entry) => entry.duration))
          );
          observer.observe({ type: 'longtask' });
          const frame = (time: number) => {
            if (!running) return;
            if (!state.firstFrame) state.firstFrame = performance.now() - started;
            if (last) state.frames.push(time - last);
            last = time;
            requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
          state.stop = () => {
            running = false;
            observer.disconnect();
            state.nodes = document.querySelectorAll('*').length;
          };
        },
        { once: true, capture: true }
      );
    });
    await open.click();
    await aside.getByRole('tab', { name: '文件', exact: true }).click();
    // Capture the same frame and long-task window on first and warm opens.
    await page.waitForTimeout(700);
    results.push(
      await page.evaluate(() => {
        const state = (
          window as unknown as {
            __filesOpenSample: {
              firstFrame: number;
              frames: number[];
              longTasks: number[];
              nodes: number;
              stop(): void;
            };
          }
        ).__filesOpenSample;
        state.stop();
        return {
          firstFrame: state.firstFrame,
          frames: state.frames,
          longTasks: state.longTasks,
          nodes: state.nodes
        };
      })
    );
    if (cdp) {
      const profile = await cdp.send('Profiler.stop');
      await test.info().attach(`mobile-files-${phase}-cpu.json`, {
        body: JSON.stringify(profile.profile),
        contentType: 'application/json'
      });
      const tracingComplete = new Promise<{ stream?: string }>((resolve) =>
        cdp.once('Tracing.tracingComplete', resolve)
      );
      await cdp.send('Tracing.end');
      const { stream } = await tracingComplete;
      if (!stream) throw new Error('TRACE_STREAM_MISSING');
      let trace = '';
      for (;;) {
        const chunk = await cdp.send('IO.read', { handle: stream });
        trace += chunk.base64Encoded
          ? Buffer.from(chunk.data, 'base64').toString('utf8')
          : chunk.data;
        if (chunk.eof) break;
      }
      await cdp.send('IO.close', { handle: stream });
      const events = (
        JSON.parse(trace) as {
          traceEvents: Array<{ name: string; ph: string; dur?: number; args?: unknown }>;
        }
      ).traceEvents;
      await test.info().attach(`mobile-files-${phase}-trace.json`, {
        body: trace,
        contentType: 'application/json'
      });
      await test.info().attach(`mobile-files-${phase}-top-events.json`, {
        body: JSON.stringify(
          events
            .filter((event) => event.ph === 'X' && (event.dur ?? 0) >= 10_000)
            .sort((a, b) => (b.dur ?? 0) - (a.dur ?? 0))
            .slice(0, 30)
        ),
        contentType: 'application/json'
      });
    }
    await expect(aside).toBeVisible();
    await expect(aside.getByRole('treeitem', { name: 'file-000.ts' })).toBeVisible();
    await test.info().attach(`mobile-files-${phase}-geometry.json`, {
      body: JSON.stringify(
        await aside.locator('.workspace-file-tree').evaluate((tree) => ({
          clientHeight: tree.clientHeight,
          scrollHeight: tree.scrollHeight,
          renderedRows: tree.querySelectorAll('.file-tree-row').length,
          asideNodes: tree.closest('.workspace-aside')?.querySelectorAll('*').length,
          tooltipNodes: document.querySelectorAll('.mar-tooltip').length,
          markdownNodes: document.querySelectorAll('.agent-markdown').length,
          bounds: tree.getBoundingClientRect().toJSON()
        }))
      ),
      contentType: 'application/json'
    });
    await test.info().attach(`mobile-files-${phase}-before.json`, {
      body: JSON.stringify(before),
      contentType: 'application/json'
    });
    await test.info().attach(`mobile-files-${phase}-main-mutations.json`, {
      body: JSON.stringify(
        await page.evaluate(() => {
          const state = (
            window as unknown as {
              __mainMutationSample: {
                added: number;
                removed: number;
                markdown: Element[];
                observer: MutationObserver;
              };
            }
          ).__mainMutationSample;
          state.observer.disconnect();
          return {
            added: state.added,
            removed: state.removed,
            markdownConnected: state.markdown.map((node) => node.isConnected)
          };
        })
      ),
      contentType: 'application/json'
    });
    expect(
      await aside
        .locator('.file-tree-virtual-space')
        .evaluate((element) => element.getBoundingClientRect().height)
    ).toBeGreaterThan(4000);
    const file = aside.getByRole('treeitem', { name: 'file-000.ts' });
    const more = aside.getByRole('button', { name: 'file-000.ts 更多操作' });
    const copyPath = page.getByRole('menuitem', { name: '复制相对路径' });
    await more.click();
    await expect(copyPath).toBeVisible();
    const openedMenu = await copyPath.evaluateHandle((element) =>
      element.closest('.mar-ui-dropdown__popup')
    );
    await test.info().attach(`mobile-files-${phase}-menu-focus.json`, {
      body: JSON.stringify(
        await page.evaluate(() => ({
          active: document.activeElement?.outerHTML.slice(0, 500),
          inDropdown: document.activeElement?.closest('.mar-ui-dropdown__popup') !== null
        }))
      ),
      contentType: 'application/json'
    });
    await page.keyboard.press('Escape');
    await expect(copyPath).toBeHidden();
    await expect.poll(() => openedMenu.evaluate((element) => element?.isConnected)).toBe(false);
    await expect(more).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(copyPath).toBeVisible();
    await expect(
      page.locator('.mar-ui-dropdown__popup:focus, .mar-ui-dropdown__popup [role="menuitem"]:focus')
    ).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await test.info().attach(`mobile-files-${phase}-keyboard-focus.json`, {
      body: JSON.stringify(
        await page.evaluate(() => ({ active: document.activeElement?.outerHTML.slice(0, 600) }))
      ),
      contentType: 'application/json'
    });
    await expect(page.locator('.mar-ui-dropdown__popup [role="menuitem"]:focus')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(copyPath).toBeHidden();
    await file.locator('.tree-name').click({ button: 'right' });
    await expect(copyPath).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(copyPath).toBeHidden();
    await expect(file).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(aside).toBeHidden();
    await expect(page.getByText('正在同步对话', { exact: true })).toBeVisible();
    await page.waitForTimeout(700);
  }
  await test.info().attach('mobile-files-open-samples.json', {
    body: JSON.stringify(results),
    contentType: 'application/json'
  });
  expect(
    results.every((sample) => sample.firstFrame > 0 && sample.frames.length > 5),
    JSON.stringify(results)
  ).toBe(true);
});
test('Notification previews respect the file draft before navigating and marking the session read', async ({
  page
}) => {
  const editor = await openDirtyFileWindow(page);
  const target = {
    targetType: 'WORKSPACE_SESSION',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    sessionId: 'session-1'
  };
  const reads: string[] = [];
  const notifications: { id: string; read: boolean }[] = [];
  await page.route('**/api/notifications', (route) => json(route, { notifications }));
  await page.route(/\/api\/notifications\/(?:cancel|confirm)-navigation\/read$/, (route) => {
    reads.push('unexpected individual read');
    return json(route, {});
  });
  await page.route('**/api/notifications/session/read', (route) => {
    reads.push(route.request().postDataJSON().sessionId);
    for (const row of notifications) row.read = true;
    return json(route, {});
  });
  for (const id of ['cancel-navigation', 'confirm-navigation']) {
    await editor.focus();
    const now = Date.now();
    const notification = {
      id,
      target,
      kind: 'run',
      title: id,
      message: 'Run completed',
      read: false,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 60_000
    };
    notifications.push(notification);
    await page.evaluate((value) => {
      const mock = (
        window as unknown as { __consoleMockWorkbenchWebSocket: { instances: WebSocket[] } }
      ).__consoleMockWorkbenchWebSocket;
      const socket = mock.instances.find(
        (entry) => entry.url.includes('/api/workbench/live') && entry.readyState === 1
      );
      if (!socket) throw new Error('Mock workbench connection is not ready');
      socket.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ type: 'notification.created', notification: value })
        })
      );
    }, notification);
    const preview = page
      .locator('dialog[open] .activity-preview')
      .getByRole('button', { name: new RegExp('^' + id) });
    await expect(preview).toBeVisible();
    await expect(editor).toBeFocused();
    if (id === 'cancel-navigation')
      await page.screenshot({
        animations: 'disabled',
        path: test.info().outputPath('file-notification.png')
      });
    await preview.click();
    const guard = page.locator('.mar-message-box');
    await expect(guard).toContainText('未保存的修改');
    expect(reads).toEqual([]);
    if (id === 'cancel-navigation') {
      await page.screenshot({
        animations: 'disabled',
        path: test.info().outputPath('file-discard-guard.png')
      });
      await guard.getByRole('button', { name: '取消' }).click();
      await expect(guard).toBeHidden();
      await expect(editor).toContainText('unsaved aside content');
      expect(reads).toEqual([]);
    } else {
      await guard.locator('.mar-ui-button--primary').click();
      await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
      await expect.poll(() => reads).toEqual(['session-1']);
      await expect(page.getByText('正在同步对话', { exact: true })).toBeVisible();
      expect(reads).toEqual(['session-1']);
    }
  }
});
test('Hiding a constrained Aside preserves the dirty file window and its owner', async ({
  page
}) => {
  const editor = await openDirtyFileWindow(page);
  await editor.evaluate((element) => {
    (window as unknown as { asideEditor: Element }).asideEditor = element;
  });
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(page.locator('.workspace-aside')).toBeHidden();
  const main = page.locator('.workspace-grid > .conversation-panel');
  await expect(main).toBeVisible();
  await expect
    .poll(async () => {
      const gridBounds = await page.locator('.workspace-grid').boundingBox();
      const mainBounds = await main.boundingBox();
      return Math.abs((gridBounds?.height ?? 0) - (mainBounds?.height ?? 0));
    })
    .toBeLessThanOrEqual(2);
  await expect(editor).toContainText('unsaved aside content');
  expect(
    await editor.evaluate(
      (element) => element === (window as unknown as { asideEditor: Element }).asideEditor
    )
  ).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('.workspace-aside')).toBeVisible();
  await expect(editor).toContainText('unsaved aside content');
  await page.getByRole('button', { name: '关闭文件窗口', exact: true }).click();
  await expect(page.locator('.mar-message-box')).toContainText('未保存的修改');
  await page.locator('.mar-ui-dialog__footer').getByRole('button', { name: '取消' }).click();
  await expect(editor).toContainText('unsaved aside content');
});
test('Wide session sidebar stays stable when the Aside hides and restores its content width', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 2400, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem(
      'mar.workbench.panel-widths.v1',
      JSON.stringify({ sidebar: 420, content: 760 })
    );
  });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'GIT_WORKSPACE', true);
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  const aside = page.locator('.workspace-aside');
  const grid = page.locator('.workspace-grid');
  const sidebar = page.locator('.conversation-sidebar');
  await grid.evaluate((element) =>
    (element as HTMLElement).style.setProperty('--mar-session-sidebar-width', '420px')
  );
  await aside.getByRole('button', { name: '添加辅助面标签页' }).click();
  await page.getByRole('menuitem', { name: '终端', exact: true }).click();
  await expect(aside.getByRole('tab', { name: '终端', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect
    .poll(() => aside.evaluate((element) => Math.round(element.getBoundingClientRect().width)))
    .toBe(760);
  const terminalDock = page.locator('.terminal-dock');
  await expect(terminalDock).toBeVisible();
  const terminalOwner = await terminalDock.elementHandle();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(aside).toBeHidden();
  await expect(terminalDock).toBeHidden();
  await expect
    .poll(() => sidebar.evaluate((element) => Math.round(element.getBoundingClientRect().width)))
    .toBe(420);
  const stability = await grid.evaluate(async (element) => {
    const samples: number[] = [];
    for (let index = 0; index < 8; index++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      samples.push(element.querySelector('.workspace-aside')!.getBoundingClientRect().width);
    }
    return samples;
  });
  expect(stability).toEqual(Array(8).fill(0));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '打开辅助工作面', exact: true }).click();
  await expect(aside).toBeVisible();
  await expect(terminalDock).toBeVisible();
  expect(await terminalDock.evaluate((element, owner) => element === owner, terminalOwner)).toBe(
    true
  );
  await aside.getByRole('button', { name: '关闭工作区工具', exact: true }).click();
  await expect(aside).toBeHidden();
  await page.setViewportSize({ width: 2400, height: 900 });
  await expect(aside).toBeVisible();
  await expect(terminalDock).toBeVisible();
  expect(await terminalDock.evaluate((element, owner) => element === owner, terminalOwner)).toBe(
    true
  );
  await expect
    .poll(() => aside.evaluate((element) => Math.round(element.getBoundingClientRect().width)))
    .toBe(760);
});
test('Quick Open filters match Workspace Tab selection and tab labels keep their descenders', async ({
  page
}, testInfo) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [{ id: 'workspace-1', path: '/MyAgentRoam-gypqj', kind: 'GIT_WORKSPACE' }]
    })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'MyAgentRoam-gypqj' }).click();

  for (const width of [1365, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => document.fonts.ready);
    const workspaceTab = page.locator('.workspace-tab.active:visible').first();
    const label = workspaceTab.locator('.workspace-tab-content > span');
    await expect(label).toHaveText('MyAgentRoam-gypqj');
    const tabText = workspaceTab.locator(
      '.workspace-tab-content > span, .workspace-tab-node:not(.direct-available-node), .workspace-tab-node-label'
    );
    for (const textElement of await tabText.all()) {
      const labelBounds = await textElement.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        const clip = element.getBoundingClientRect();
        const tab = element.closest('.workspace-tab')!.getBoundingClientRect();
        let clipTop = clip.top;
        let clipBottom = clip.bottom;
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          if (!['hidden', 'auto', 'scroll', 'clip'].includes(getComputedStyle(parent).overflowY))
            continue;
          const bounds = parent.getBoundingClientRect();
          clipTop = Math.max(clipTop, bounds.top);
          clipBottom = Math.min(clipBottom, bounds.bottom);
        }
        return {
          textTop: text.top,
          textBottom: text.bottom,
          clipTop,
          clipBottom,
          tabTop: tab.top,
          tabBottom: tab.bottom
        };
      });
      expect(labelBounds.textTop).toBeGreaterThanOrEqual(labelBounds.clipTop);
      expect(labelBounds.textBottom).toBeLessThanOrEqual(labelBounds.clipBottom);
      expect(labelBounds.clipTop).toBeGreaterThanOrEqual(labelBounds.tabTop);
      expect(labelBounds.clipBottom).toBeLessThanOrEqual(labelBounds.tabBottom);
    }
    await workspaceTab.screenshot({
      path: testInfo.outputPath('workspace-descenders-' + width + '.png')
    });

    for (const scheme of ['daylight', 'dark', 'custom']) {
      await page.evaluate((value) => {
        document.documentElement.setAttribute('data-theme', value === 'custom' ? 'dark' : value);
        document.documentElement.classList.toggle('dark', value !== 'daylight');
        if (value === 'custom') {
          document.documentElement.style.setProperty('--mar-ui-fill-selection', '#294039');
          document.documentElement.style.setProperty('--mar-ui-text-primary', '#d8e9df');
        } else {
          document.documentElement.style.removeProperty('--mar-ui-fill-selection');
          document.documentElement.style.removeProperty('--mar-ui-text-primary');
        }
      }, scheme);
      const reference = await workspaceTab.evaluate((element) => {
        const swatch = document.createElement('span');
        swatch.style.backgroundColor = 'var(--mar-fill-selection)';
        element.append(swatch);
        const background = getComputedStyle(swatch).backgroundColor;
        swatch.remove();
        return {
          background,
          color: getComputedStyle(element.querySelector('button')!).color,
          weight: getComputedStyle(element.querySelector('.workspace-tab-content > span')!)
            .fontWeight,
          radius: getComputedStyle(element).borderRadius
        };
      });
      await page.keyboard.press('Control+Shift+O');
      const dialog = page.getByRole('dialog', { name: '快速打开', exact: true });
      const filters = dialog.getByRole('group', { name: '结果类型', exact: true });
      await expect(filters).toBeVisible();
      const selectedResult = dialog.locator('.quick-open-results li[aria-selected="true"] button');
      await expect(selectedResult).toHaveCount(1);
      await expect(selectedResult).toHaveCSS('background-color', reference.background);
      await expect(selectedResult).toHaveCSS('color', reference.color);
      await expect(selectedResult).toHaveCSS('border-radius', reference.radius);
      await expect(selectedResult).toHaveCSS('box-shadow', 'none');
      await selectedResult.hover();
      await expect(selectedResult).toHaveCSS('background-color', reference.background);
      for (const filter of await filters.getByRole('button').all()) {
        await filter.click();
        await expect(filter).toHaveAttribute('aria-pressed', 'true');
        await expect(filter).toHaveCSS('background-color', reference.background);
        await expect(filter).toHaveCSS('color', reference.color);
        await expect(filter).toHaveCSS('font-weight', reference.weight);
        await expect(filter).toHaveCSS('border-radius', reference.radius);
        await filter.hover();
        await expect(filter).toHaveCSS('background-color', reference.background);
        await filter.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await expect(filter).toBeFocused();
        await expect(filter).toHaveCSS('outline-style', 'solid');
        await expect(filter).toHaveCSS('outline-width', '2px');
      }
      await dialog.screenshot({
        path: testInfo.outputPath('quick-open-tabs-' + scheme + '-' + width + '.png')
      });
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
  }
});
for (const theme of ['daylight', 'dark']) {
  test(`Workbench shell unifies navigation and the inset work surface in ${theme}`, async ({
    page
  }, testInfo) => {
    await mockConsoleApi(
      page,
      'MANAGED',
      ['history.read', 'turn.start'],
      [],
      'GIT_WORKSPACE',
      true
    );
    await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page.getByRole('button', { name: '工作', exact: true }).click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    await page.getByRole('tab', { name: '文件', exact: true }).click();
    await expect(page.getByRole('treeitem', { name: 'src/main.ts', exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveCSS(
      'color-scheme',
      theme === 'daylight' ? 'light' : 'dark'
    );
    const colors = await page.locator('.console-shell').evaluate((element) => {
      const style = getComputedStyle(element);
      const probe = document.createElement('span');
      element.append(probe);
      probe.style.backgroundColor = 'var(--mar-bg-panel)';
      const panel = getComputedStyle(probe).backgroundColor;
      probe.style.backgroundColor = 'var(--mar-conversation-canvas)';
      const canvas = getComputedStyle(probe).backgroundColor;
      probe.style.backgroundColor = 'var(--mar-workbench-divider)';
      const divider = getComputedStyle(probe).backgroundColor;
      probe.style.backgroundColor = 'var(--mar-border-subtle)';
      const secondaryDivider = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const frame = getComputedStyle(element, '::before');
      return {
        body: style.backgroundColor,
        panel,
        canvas,
        divider,
        secondaryDivider,
        frame: {
          background: frame.backgroundColor,
          radius: frame.borderRadius,
          border: frame.borderTopWidth,
          top: frame.top,
          right: frame.right,
          bottom: frame.bottom,
          left: frame.left
        }
      };
    });
    expect(colors.frame).toEqual({
      background: colors.panel,
      radius: '12px',
      border: '1px',
      top: '8px',
      right: '8px',
      bottom: '8px',
      left: '60px'
    });
    if (theme === 'dark') {
      expect(colors.body).toBe('rgb(26, 26, 26)');
      expect(colors.panel).toBe('rgb(30, 30, 30)');
      expect(colors.canvas).toBe('rgb(22, 22, 22)');
      expect(colors.divider).toBe('rgb(50, 50, 50)');
      expect(colors.secondaryDivider).toBe('rgb(52, 52, 52)');
    }
    expect(colors.canvas).not.toBe(colors.panel);
    for (const selector of ['.workbench-brand', '.activity-rail']) {
      await expect(page.locator(selector)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(page.locator(selector)).toHaveCSS('border-right-width', '0px');
    }
    await expect(page.locator('.workbench-brand')).toHaveCSS('border-bottom-width', '0px');
    await expect(page.locator('.workbench-brand img')).toBeVisible();
    await expect(page.locator('.workbench-brand')).not.toContainText('MyAgentRoam');
    await expect(page.locator('.workbench-brand')).toHaveCSS('width', '61px');
    await expect(page.locator('.workspace-tree')).toHaveCSS('border-radius', '11px 0px 0px 11px');
    await expect(page.locator('.workspace-tree')).toHaveCSS('border-right-width', '1px');
    for (const selector of [
      '.workbench',
      '.workspace-tree',
      '.workbench-header',
      '.conversation-sidebar',
      '.workbench-aside'
    ]) {
      await expect(page.locator(selector)).toHaveCSS('background-color', colors.panel);
    }
    await expect(page.locator('.conversation-panel')).toHaveCSS('background-color', colors.canvas);
    for (const selector of ['.workspace-tree', '.conversation-sidebar']) {
      await expect(page.locator(selector)).toHaveCSS('border-right-color', colors.divider);
    }
    await expect(page.locator('.workbench-aside')).toHaveCSS(
      'border-inline-start-color',
      colors.divider
    );
    await expect(page.locator('.workbench')).toHaveCSS('border-radius', '0px 11px 11px 0px');
    await expect(page.locator('.workbench')).toHaveCSS('border-left-width', '0px');
    await expect(page.locator('.workspace-grid > .conversation-panel')).toHaveCSS(
      'padding-bottom',
      '8px'
    );
    await expect(page.locator('.session-layout')).toHaveCSS('padding-left', '0px');
    await expect(page.locator('.session-layout')).toHaveCSS('padding-right', '0px');
    const asideTabs = page.locator('.workbench-aside-header');
    await expect(asideTabs).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(asideTabs).toHaveCSS('border-bottom-width', '1px');
    await expect(asideTabs).toHaveCSS('border-bottom-color', colors.divider);
    await expect(page.locator('.workbench-header')).toHaveCSS(
      'border-bottom-color',
      colors.divider
    );
    await expect(asideTabs.locator('.mar-tab-strip-item.is-active')).toHaveCSS(
      'border-radius',
      '8px 8px 0px 0px'
    );
    for (const width of [1280, 1920]) {
      await page.setViewportSize({ width, height: width === 1280 ? 800 : 1080 });
      const bounds = await page.locator('.workbench').boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.y).toBe(9);
      expect(width - bounds!.x - bounds!.width).toBe(9);
      expect((width === 1280 ? 800 : 1080) - bounds!.y - bounds!.height).toBe(9);
      for (const [height, selectors] of [
        [44, ['.session-heading', '.conversation-panel .conversation-header']],
        [30, ['.session-search .mar-ui-input', '.session-search-button']],
        [
          30,
          [
            '.file-display-filter',
            '.file-display-filter .directory-search-action',
            '.explorer-toolbar > button'
          ]
        ]
      ] as const) {
        const boxes = await Promise.all(
          selectors.map((s) => page.locator(s).first().boundingBox())
        );
        const centers = boxes.map((box) => box!.y + box!.height / 2);
        expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
        for (const box of boxes) expect(box!.height).toBeCloseTo(height, 1);
      }
      const directory = (await page
        .locator('.work-directory-switch .mar-segmented')
        .boundingBox())!;
      const filter = (await page.locator('.workspace-tree-filter .mar-ui-input').boundingBox())!;
      expect(filter.height).toBe(30);
      expect(filter.x).toBeCloseTo(directory.x, 1);
      expect(filter.width).toBeCloseTo(directory.width, 1);
      expect(filter.y).toBeGreaterThanOrEqual(directory.y + directory.height);
      const toggle = (await page.locator('.workbench-tree-toggle').boundingBox())!;
      const strip = (await page.locator('.workspace-tab-strip').boundingBox())!;
      expect(toggle.height).toBe(30);
      expect(toggle.y + toggle.height / 2).toBeCloseTo(strip.y + strip.height / 2, 1);
      const asideHeader = await asideTabs.boundingBox();
      const sessionHeader = await page.locator('.session-heading').boundingBox();
      expect(asideHeader!.y).toBeCloseTo(sessionHeader!.y, 1);
      expect(asideHeader!.height).toBeCloseTo(32, 1);
      await expect(asideTabs.locator('.mar-tab-strip-item.is-active')).toHaveCSS('height', '28px');
      const treeBounds = await page.locator('.workspace-tree').boundingBox();
      expect(treeBounds).not.toBeNull();
      expect(treeBounds!.y).toBe(bounds!.y);
      expect(bounds!.x - treeBounds!.x - treeBounds!.width).toBe(0);
      expect(treeBounds!.y + treeBounds!.height).toBe(bounds!.y + bounds!.height);
      const resizeBounds = await page.locator('.workbench-sidebar-resize').boundingBox();
      expect(resizeBounds).not.toBeNull();
      expect(resizeBounds!.y).toBe(treeBounds!.y);
      expect(resizeBounds!.y + resizeBounds!.height).toBe(treeBounds!.y + treeBounds!.height);
      const asideResizeBounds = await page.locator('.workbench-aside-resize').boundingBox();
      expect(asideResizeBounds).not.toBeNull();
      expect(asideResizeBounds!.y).toBeGreaterThanOrEqual(bounds!.y);
      expect(asideResizeBounds!.y + asideResizeBounds!.height).toBeLessThanOrEqual(
        bounds!.y + bounds!.height
      );
      for (const selector of [
        '.workspace-aside',
        '.workbench-aside-header',
        '.workbench-aside-tabs'
      ]) {
        const tabBounds = await page.locator(selector).boundingBox();
        expect(tabBounds).not.toBeNull();
        expect(
          Math.abs(bounds!.x + bounds!.width - tabBounds!.x - tabBounds!.width)
        ).toBeLessThanOrEqual(1);
      }
      await page.locator('.workbench-header').click({ position: { x: 240, y: 20 } });
      await page.screenshot({ path: testInfo.outputPath(`workbench-shell-${theme}-${width}.png`) });
      await page.locator('.workbench-sidebar-resize').hover();
      await page.screenshot({
        path: testInfo.outputPath(`workbench-resize-hover-${theme}-${width}.png`)
      });
    }
    const tree = page.locator('.workspace-tree');
    const resize = page.locator('.workbench-sidebar-resize');
    const initialTreeWidth = (await tree.boundingBox())!.width;
    const handleBounds = (await resize.boundingBox())!;
    await page.mouse.move(handleBounds.x + 3, handleBounds.y + 80);
    await page.mouse.down();
    await page.mouse.move(handleBounds.x + 43, handleBounds.y + 80);
    await expect.poll(async () => (await tree.boundingBox())!.width).toBe(initialTreeWidth + 40);
    await page.mouse.up();
    await resize.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await tree.boundingBox())!.width).toBe(initialTreeWidth + 50);
    await page.keyboard.press('Home');
    await expect(tree).toHaveCSS('width', '211px');
    await page.keyboard.press('End');
    await expect(tree).toHaveCSS('width', '411px');
    await page.locator('.console-shell').evaluate((element) => {
      (element as HTMLElement).style.setProperty('--mar-radius-surface', '16px');
    });
    expect(
      await page
        .locator('.console-shell')
        .evaluate((element) => getComputedStyle(element, '::before').borderRadius)
    ).toBe('16px');
    await expect(page.locator('.workspace-tree')).toHaveCSS('border-radius', '15px 0px 0px 15px');
    await expect(page.locator('.workbench')).toHaveCSS('border-radius', '0px 15px 15px 0px');
    const toggle = page.locator('.workbench-tree-toggle');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.workbench')).toHaveCSS('margin-left', '61px');
    await expect(page.locator('.workbench')).toHaveCSS('border-radius', '15px');
    await expect(page.locator('.workspace-tree')).toHaveCSS('width', '0px');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await page.locator('.console-shell').evaluate((element) => {
      (element as HTMLElement).style.removeProperty('--mar-radius-surface');
    });
    await expect(page.locator('.workbench')).toHaveCSS('border-radius', '0px 11px 11px 0px');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.workbench')).toHaveCSS('margin-left', '0px');
    await expect(page.locator('.workbench')).toHaveCSS('border-radius', '0px');
    expect(
      await page
        .locator('.console-shell')
        .evaluate((element) => getComputedStyle(element, '::before').content)
    ).toBe('none');
  });
}
test('File navigation uses rounded selection and the editor fills its surface with themed text selection', async ({
  page
}, testInfo) => {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.12'
  );
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'UNAVAILABLE' } })
  );
  await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    expect(path).toBe('src/main.ts');
    return Buffer.from('export const answer = 42;');
  });
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const file = page.getByRole('treeitem', { name: 'src/main.ts', exact: true });
  await expect(file).toContainText('main.ts');
  const nodeName = page.locator('.workspace-tree .tree-node').first();
  await expect(nodeName).toHaveCSS('font-weight', '400');
  await expect(nodeName).toHaveCSS('font-size', '14px');
  const workspaceName = page.locator('.workspace-tree .workspace-branch-button').first();
  await expect(workspaceName).toHaveCSS('font-weight', '400');
  await expect(workspaceName).toHaveCSS('font-size', '14px');
  await expect(page.locator('.workbench-aside-tabs').getByRole('tab').first()).toHaveCSS(
    'font-size',
    '12px'
  );
  await expect(page.locator('.workbench-aside-tabs').getByRole('tab').first()).toHaveCSS(
    'font-weight',
    '500'
  );
  await expect(page.locator('.file-explorer .file-display-filter')).toBeVisible();
  await expect(page.locator('.workspace-tab-content > span').first()).toHaveCSS(
    'font-weight',
    '400'
  );
  await expect(page.locator('.workspace-tab-content > span').first()).toHaveCSS(
    'font-size',
    '13px'
  );
  await expect(page.locator('.workspace-tab small').first()).toHaveCSS('font-size', '11px');
  await expect(page.locator('.workbench-brand')).toHaveCSS('height', '44px');
  const brandFits = await page.locator('.workbench-brand').evaluate((element) => {
    const header = element.getBoundingClientRect();
    const logo = element.querySelector('img')!.getBoundingClientRect();
    return logo.top >= header.top && logo.bottom <= header.bottom;
  });
  expect(brandFits).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('aligned-workbench-header.png') });
  await file.click();
  await expect(page.locator('.file-tree-row-shell.selected').first()).toHaveCSS(
    'border-radius',
    '8px'
  );
  const preview = page.getByRole('dialog', { name: 'src/main.ts 文件预览', exact: true });
  const editor = preview.locator('.cm-content');
  await expect(editor).toBeVisible();
  await expect(editor).toContainText('export const answer = 42;');
  for (const theme of ['daylight', 'dark']) {
    await page.evaluate(
      (value) => document.documentElement.setAttribute('data-theme', value),
      theme
    );
    const tabSelection = await page
      .locator('.workspace-tab.active')
      .first()
      .evaluate((tab) => {
        const reference = document.createElement('span');
        reference.style.backgroundColor = 'var(--mar-fill-selection)';
        tab.append(reference);
        const background = getComputedStyle(reference).backgroundColor;
        reference.remove();
        return {
          background,
          radius: getComputedStyle(tab).borderRadius,
          color: getComputedStyle(tab.querySelector('button')!).color
        };
      });
    const selectedRow = page.locator('.file-tree-row-shell.selected').first();
    await expect(selectedRow).toHaveCSS('background-color', tabSelection.background);
    await expect(selectedRow).toHaveCSS('border-radius', tabSelection.radius);
    await expect(selectedRow.getByRole('treeitem')).toHaveCSS('color', tabSelection.color);
    await editor.click();
    await editor.press('Control+a');
    const selection = preview.locator('.cm-selectionBackground').first();
    await expect(selection).toBeVisible();
    await expect(selection).toHaveCSS('box-shadow', 'none');
    const before = await selection.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(before).not.toBe('rgb(168, 82, 0)');
    await page.evaluate(() =>
      document.documentElement.style.setProperty('--mar-conversation-activity-fg', '#805ad5')
    );
    await expect(selection).toHaveCSS('background-color', before);
    await page.evaluate(() =>
      document.documentElement.style.setProperty('--mar-ui-fill-selection', '#765432')
    );
    await expect(selection).not.toHaveCSS('background-color', before);
    await page.evaluate(() => {
      document.documentElement.style.removeProperty('--mar-conversation-activity-fg');
      document.documentElement.style.removeProperty('--mar-ui-fill-selection');
    });
  }
  for (const width of [1365, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const titleFits = await preview
      .locator('.workspace-file-page-frame-title')
      .evaluate((element) => {
        const header = element.parentElement!.getBoundingClientRect();
        return [element, ...element.children].every((child) => {
          const bounds = child.getBoundingClientRect();
          return bounds.top >= header.top && bounds.bottom <= header.bottom;
        });
      });
    expect(titleFits).toBe(true);
    if (width >= 768) {
      await expect(preview.locator('.workspace-file-page-frame-header')).toHaveCSS(
        'height',
        '44px'
      );
      const controls = preview.locator(
        '.file-preview-desktop-actions .file-toolbar-control:visible'
      );
      expect(await controls.count()).toBeGreaterThan(0);
      for (const button of await controls.all()) {
        const label = await button.getAttribute('aria-label');
        expect(label).toBeTruthy();
        await button.hover();
        await expect(page.getByRole('tooltip').filter({ hasText: label! })).toBeVisible();
        await expect(button).toHaveText(/\S/u);
        await expect(button).toHaveCSS('height', '30px');
        await expect(button).toHaveCSS('border-radius', '6px');
        expect(await button.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
          true
        );
      }
    } else {
      await expect(page.locator('.workbench-navigation-bar')).toHaveCSS('height', '46px');
      await expect(page.locator('.workbench-brand')).toHaveCSS('height', '36px');
      await expect(preview.locator('.file-preview-desktop-actions')).toBeHidden();
      await expect(preview.locator('.workspace-file-mobile-actions')).toBeVisible();
    }
    await expect(preview.locator('.mar-file-preview-content')).toHaveCSS('padding', '0px');
    const edges = await preview.locator('.code-file-editor').evaluate((element) => {
      const editorBounds = element.getBoundingClientRect();
      const parentBounds = element.parentElement!.getBoundingClientRect();
      return (['top', 'right', 'bottom', 'left'] as const).map((edge) =>
        Math.abs(editorBounds[edge] - parentBounds[edge])
      );
    });
    expect(edges.every((distance) => distance < 1)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`editor-${width}.png`) });
  }
});
test('Unknown-extension binaries use bounded detection and offer download without reading the full body', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const entries = [
    { path: 'archive.zip', name: 'archive.zip', kind: 'FILE', size: 450_000, modifiedAt: 1 }
  ];
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, { files: { entries, nextCursor: null, truncated: false } })
  );
  const bodyRequests: string[] = [];
  const readArchive = (path: string) => {
    expect(path).toBe('archive.zip');
    const bytes = Buffer.alloc(450_000);
    Buffer.from('UEsAAA==', 'base64').copy(bytes);
    return bytes;
  };
  const previewRelay = await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', readArchive);
  page.context().on('request', (request) => {
    const url = request.url();
    if (
      url.includes('archive.zip') &&
      (url.includes('/files/read') ||
        url.includes('/files/content') ||
        url.includes('/direct-file'))
    )
      bodyRequests.push(url);
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page.getByRole('treeitem', { name: 'archive.zip', exact: true }).click();

  const preview = page.getByRole('dialog', { name: 'archive.zip 文件预览' });
  await expect(preview).toBeVisible();
  await expect(preview.getByText('此文件类型不支持预览', { exact: true })).toBeVisible();
  await expect(preview.locator('.file-toolbar-control[aria-label="下载文件"]')).toBeVisible();
  await expect(preview.getByRole('button').filter({ hasText: '下载文件' })).toBeVisible();
  await page.waitForTimeout(200);
  expect(bodyRequests).toEqual([]);
  expect(previewRelay().descriptors.map(({ range }) => range)).toEqual([
    { offset: 0, length: 4096 }
  ]);

  const popup = await page.context().newPage();
  await mockConsoleApi(popup, 'MANAGED', ['history.read', 'turn.start'], []);
  const relay = await mockWorkspaceFileRelay(popup, 'node-1', 'workspace-1', readArchive);
  const popupFilesRoute = /\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/;
  await popup.unroute(popupFilesRoute);
  await popup.route(popupFilesRoute, (route) =>
    json(route, {
      files: {
        entries,
        nextCursor: null,
        truncated: false
      }
    })
  );
  await popup.goto('/console');
  await popup.getByLabel('密码').fill('test-password');
  await popup.getByRole('button', { name: '进入控制台' }).click();
  await popup.goto(
    '/console?standaloneFile=1&nodeId=node-1&workspaceId=workspace-1&path=archive.zip&rawContent=1'
  );
  const standalonePreview = popup.getByRole('region', { name: 'archive.zip 文件预览' });
  await expect(standalonePreview).toBeVisible();
  await expect(standalonePreview.getByText('此文件类型不支持预览', { exact: true })).toBeVisible();
  await popup.waitForTimeout(200);
  expect(bodyRequests).toEqual([]);
  expect(previewRelay().descriptors.map(({ range }) => range)).toEqual([
    { offset: 0, length: 4096 }
  ]);
  expect(relay().descriptors.map(({ range }) => range)).toEqual([{ offset: 0, length: 4096 }]);
  await popup.close();
});
test('Supported files open a loading preview shell before asynchronously reading content', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let releaseRead: (() => void) | undefined;
  const readReleased = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'UNAVAILABLE' } })
  );
  await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', async (path) => {
    expect(path).toBe('src/main.ts');
    await readReleased;
    return Buffer.from('export const answer = 42;');
  });

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('treeitem', { name: 'src/main.ts', exact: true }).click();

  const preview = page.getByRole('dialog', { name: 'src/main.ts 文件预览' });
  await expect(preview).toBeVisible();
  await expect(preview.getByRole('status', { name: '正在加载中…' })).toBeVisible();
  releaseRead?.();
  await expect(preview.locator('.cm-content')).toContainText('export const answer = 42;');
});
test('Quick Open and Agent output locations share file, line, and column navigation', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const searchQueries: string[] = [];
  await page.route(/\/api\/workspaces\/workspace-1\/files\/search(?:\?.*)?$/, (route) => {
    searchQueries.push(new URL(route.request().url()).searchParams.get('q') ?? '');
    return json(route, {
      files: {
        entries: [{ path: 'src/a.ts', name: 'a.ts', kind: 'FILE', size: 42, modifiedAt: 1 }],
        nextCursor: null,
        truncated: false
      }
    });
  });
  await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    expect(path).toBe('src/a.ts');
    return Buffer.from('export const alpha = 1;\nalpha();');
  });
  // Opening the text preview still prepares local code navigation.
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'READY' } })
  );
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();

  await page.keyboard.press('Control+Shift+O');
  const quickOpen = page.getByRole('dialog', { name: '快速打开' });
  const quickOpenInput = quickOpen.getByRole('textbox', { name: '快速打开' });
  const filters = quickOpen.getByRole('group', { name: '结果类型', exact: true });
  await expect(filters.getByRole('button', { name: '全部' })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(filters.getByRole('button', { name: '工作区' })).toBeVisible();
  await expect(filters.getByRole('button', { name: '会话' })).toBeVisible();
  await expect(filters.getByRole('button', { name: '对话' })).toBeVisible();
  await expect(filters.getByRole('button', { name: '文件' })).toBeVisible();
  expect(await filters.getByRole('button').allTextContents()).toEqual([
    '全部',
    '工作区',
    '会话',
    '对话',
    '文件'
  ]);
  let releaseSessionOpen: (() => void) | undefined;
  const sessionOpenBlocked = new Promise<void>((resolve) => {
    releaseSessionOpen = resolve;
  });
  await page.route('**/api/agent-sessions/session-1?nodeId=node-1', async (route) => {
    await sessionOpenBlocked;
    await route.fallback();
  });
  await filters.getByRole('button', { name: '会话' }).click();
  const sessionResults = quickOpen.locator('.quick-open-results button');
  await expect(sessionResults).toHaveCount(1);
  await sessionResults.first().click();
  await expect(quickOpen).toBeHidden();
  releaseSessionOpen?.();

  await page.keyboard.press('Control+Shift+O');
  await quickOpen.getByRole('button', { name: /project/ }).click();
  await expect(quickOpen).toBeHidden();

  await page.keyboard.press('Control+Shift+O');
  const preview = page.getByRole('region', { name: 'src/a.ts 文件预览', exact: true });
  const closePreview = () =>
    page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await quickOpenInput.fill('src/a.ts:2:3');
  await expect.poll(() => searchQueries).toEqual(['src/a.ts']);
  await quickOpen.getByRole('button', { name: /a\.ts/ }).click();
  await expect(quickOpen).toBeHidden();

  await expect(preview.locator('.cm-activeLine')).toContainText('alpha();');
  await closePreview();
  await expect(preview).toBeHidden();

  await page.locator('.session-list button').first().click();
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'session-1',
    runId: 'run-1',
    item: {
      itemId: 'agent-file-location',
      kind: 'assistant_message',
      status: 'COMPLETED',
      segmentId: 'turn-1:segment:0',
      segmentIndex: 0,
      payload: {
        text: '请查看 src/a.ts:2:3。也可查看 [行号锚点](src/a.ts#L2)。',
        format: 'markdown',
        model: null
      }
    }
  });
  const agentLocation = page.locator(
    '.agent-markdown a[data-workspace-file="src/a.ts"][data-workspace-line="2"][data-workspace-column="3"]'
  );
  await expect(agentLocation).toHaveText('src/a.ts:2:3');
  await agentLocation.click();
  await expect(preview.locator('.cm-activeLine')).toContainText('alpha();');
  await closePreview();
  await expect(preview).toBeHidden();
  const anchoredLocation = page.locator(
    '.agent-markdown a[data-workspace-file="src/a.ts"][data-workspace-line="2"]:not([data-workspace-column])'
  );
  await expect(anchoredLocation).toHaveText('行号锚点');
  await anchoredLocation.click();
  await expect(preview.locator('.cm-activeLine')).toContainText('alpha();');
  await expect(page).toHaveURL(/\/console(?:[?#]|$)/u);
});
test('Code-navigation Nodes show only the Ctrl-hovered symbol with candidate code and layered jump previews', async ({
  page
}) => {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.95'
  );
  const definitionRequests: URL[] = [];
  const fileReferenceRequests: string[] = [];
  const sourceContent =
    'import { target } from "./definition.js";\nimport { management } from "@myagentroam/web-core/management";\ntarget();';
  await page.route(/\/api\/workspaces\/workspace-1\/symbols\/definition(?:\?.*)?$/, (route) => {
    const request = new URL(route.request().url());
    definitionRequests.push(request);
    const body =
      route.request().method() === 'POST'
        ? (route.request().postDataJSON() as { reference?: { value?: string } })
        : undefined;
    const specifier = body?.reference?.value ?? request.searchParams.get('specifier');
    if (body?.reference?.value !== undefined) fileReferenceRequests.push(body.reference.value);
    return json(route, {
      definition: {
        state: 'READY',
        targets:
          specifier === null
            ? [
                {
                  path: 'src/definition.ts',
                  line: 1,
                  kind: 'f',
                  preview: 'export function target() { return 7; }'
                },
                ...Array.from({ length: 12 }, (_, index) => ({
                  path: `src/generated/navigation-target-${String(index + 1).padStart(2, '0')}.ts`,
                  line: index + 2,
                  kind: 'f',
                  preview: `export function target${index + 1}() { return ${index + 1}; }`
                }))
              ]
            : [],
        references:
          specifier === null
            ? [
                { path: 'src/use.ts', line: 2, column: 1, preview: 'target();' },
                {
                  path: `src/${'a'.repeat(160)}.ts`,
                  line: 3,
                  column: 1,
                  preview: `target(${'.'.repeat(240)});`
                }
              ]
            : [],
        referenceTruncated: false,
        paths:
          specifier === './definition.js'
            ? [{ path: 'src/definition.ts', line: 1, kind: 'file' }]
            : specifier === '@myagentroam/web-core/management'
              ? [{ path: 'packages/web-core/src/management.ts', line: 1, kind: 'file' }]
              : [],
        truncated: false
      }
    });
  });
  const files = new Map([
    ['src/main.ts', sourceContent],
    ['src/definition.ts', 'export function target() { return 7; }'],
    ['packages/web-core/src/management.ts', 'export const management = true;']
  ]);
  await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    const content = files.get(path);
    if (content === undefined) throw new Error(`Unexpected fixture file: ${path}`);
    return Buffer.from(content);
  });
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'READY' } })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page.getByRole('treeitem', { name: 'src/main.ts', exact: true }).click();

  const filePage = (path: string) =>
    page.getByRole('region', { name: `${path} 文件预览`, exact: true });
  const sourcePreview = filePage('src/main.ts');
  await expect(sourcePreview.getByRole('heading')).toHaveAttribute(
    'aria-description',
    'src/main.ts'
  );
  const callSite = sourcePreview.locator('.cm-line').filter({ hasText: 'target();' });
  await expect(callSite).toBeVisible();
  await page.keyboard.down('Control');
  await callSite.hover({ position: { x: 16, y: 10 } });
  await expect(sourcePreview.locator('.cm-code-navigation-target')).toHaveText('target');
  await page.keyboard.up('Control');
  await expect(sourcePreview.locator('.cm-code-navigation-target')).toHaveCount(0);
  await callSite.click({ position: { x: 16, y: 10 }, modifiers: ['Control'] });
  await expect.poll(() => definitionRequests).toHaveLength(1);
  expect(definitionRequests[0]?.searchParams.get('path')).toBe('src/main.ts');
  expect(definitionRequests[0]?.searchParams.get('symbol')).toBe('target');

  const navigation = sourcePreview.locator('.file-navigation-dropdown');
  await expect(navigation).toBeVisible();
  await expect(navigation).toContainText('定义位置');
  await expect(navigation).toContainText('引用');
  await expect(navigation).toContainText('src/use.ts');
  await expect(navigation).toContainText('export function target() { return 7; }');
  expect(await navigation.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
    true
  );
  expect(await navigation.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
    true
  );
  expect(
    await navigation.evaluate((element) => {
      const style = getComputedStyle(element);
      return style.overflowX === 'hidden' && style.overflowY === 'auto';
    })
  ).toBe(true);
  expect(
    await navigation.locator('.file-symbol-list').evaluateAll((lists) =>
      lists.every((list) => {
        const style = getComputedStyle(list);
        return style.overflowX === 'visible' && style.overflowY === 'visible';
      })
    )
  ).toBe(true);
  await callSite.click({ position: { x: 16, y: 10 } });
  await expect(navigation).toBeHidden();

  await callSite.click({ position: { x: 16, y: 10 }, modifiers: ['Control'] });
  await navigation.getByRole('option').filter({ hasText: 'src/definition.ts' }).click();
  const definitionPreview = filePage('src/definition.ts');
  await expect(definitionPreview.locator('.cm-content')).toContainText(
    'export function target() { return 7; }'
  );
  await page.locator('.workspace-file-tab.is-active .workspace-file-tab-close').click();
  await expect(sourcePreview).toBeVisible();

  const controlClickText = async (line: Locator, text: string): Promise<void> => {
    const point = await line.evaluate((element, expected) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const value = node.textContent ?? '';
        const start = value.indexOf(expected);
        if (start < 0) continue;
        const range = document.createRange();
        const middle = start + Math.floor(expected.length / 2);
        range.setStart(node, middle);
        range.setEnd(node, middle + 1);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + 1, y: rect.top + Math.max(1, rect.height / 2) };
      }
      return undefined;
    }, text);
    expect(point).toBeDefined();
    if (point === undefined) throw new Error(`Code text not found: ${text}`);
    await page.keyboard.down('Control');
    try {
      await page.mouse.move(point.x, point.y);
      await expect(sourcePreview.locator('.cm-code-navigation-target')).toHaveText(text);
      await page.mouse.click(point.x, point.y);
    } finally {
      await page.keyboard.up('Control');
    }
  };

  const controlClickImmediatelyAfterText = async (line: Locator, text: string): Promise<void> => {
    const point = await line.evaluate((element, expected) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const value = node.textContent ?? '';
        const start = value.indexOf(expected);
        const end = start + expected.length;
        if (start < 0 || end >= value.length) continue;
        const range = document.createRange();
        range.setStart(node, end);
        range.setEnd(node, end + 1);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + 1, y: rect.top + Math.max(1, rect.height / 2) };
      }
      return undefined;
    }, text);
    expect(point).toBeDefined();
    if (point === undefined) throw new Error(`Code text not found: ${text}`);
    await page.keyboard.down('Control');
    try {
      await page.mouse.click(point.x, point.y);
    } finally {
      await page.keyboard.up('Control');
    }
  };

  const requestsForSpecifier = (specifier: string) =>
    fileReferenceRequests.filter((value) => value === specifier);
  const relativeRequestBaseline = requestsForSpecifier('./definition.js').length;
  await controlClickImmediatelyAfterText(
    sourcePreview.locator('.cm-line').filter({ hasText: './definition.js' }),
    './definition.js'
  );
  await page.waitForTimeout(100);
  expect(requestsForSpecifier('./definition.js')).toHaveLength(relativeRequestBaseline);

  await controlClickText(
    sourcePreview.locator('.cm-line').filter({ hasText: './definition.js' }),
    './definition.js'
  );
  await expect
    .poll(() => requestsForSpecifier('./definition.js'))
    .toHaveLength(relativeRequestBaseline + 1);
  const relativePreview = filePage('src/definition.ts');
  await expect(relativePreview.locator('.cm-content')).toContainText(
    'export function target() { return 7; }'
  );
  await page.locator('.workspace-file-tab.is-active .workspace-file-tab-close').click();

  const packageRequestBaseline = requestsForSpecifier('@myagentroam/web-core/management').length;
  await controlClickText(
    sourcePreview.locator('.cm-line').filter({ hasText: '@myagentroam/web-core/management' }),
    '@myagentroam/web-core/management'
  );
  await expect
    .poll(() => requestsForSpecifier('@myagentroam/web-core/management'))
    .toHaveLength(packageRequestBaseline + 1);
  const packagePreview = filePage('packages/web-core/src/management.ts');
  await expect(packagePreview.getByRole('heading')).toHaveAttribute(
    'aria-description',
    'packages/web-core/src/management.ts'
  );
  await expect(packagePreview.locator('.cm-content')).toContainText(
    'export const management = true;'
  );
  await page.locator('.workspace-file-tab.is-active .workspace-file-tab-close').click();
  await expect(sourcePreview).toBeVisible();
  await controlClickText(
    sourcePreview.locator('.cm-line').filter({ hasText: 'target();' }),
    'target'
  );
  await expect(navigation).toBeVisible();
  await navigation.getByRole('option').filter({ hasText: 'src/definition.ts' }).click();
  await expect(definitionPreview).toBeVisible();
  const visiblePreviewTabs = page.getByRole('tablist', { name: '文件预览标签' });
  await expect(visiblePreviewTabs).toBeVisible();
  expect(
    await visiblePreviewTabs.evaluate((element) => element.getBoundingClientRect().height)
  ).toBeGreaterThan(0);
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(1);
  await expect(definitionPreview.locator('.cm-activeLine')).toContainText(
    'export function target() { return 7; }'
  );
  const previewTabs = visiblePreviewTabs;
  await expect(previewTabs.getByRole('tab', { name: 'main.ts' })).toBeVisible();
  await expect(previewTabs.getByRole('tab', { name: 'definition.ts' })).toBeVisible();
  await definitionPreview.locator('.cm-content').click();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(sourcePreview).toBeVisible();
  await sourcePreview.locator('.cm-content').click();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(definitionPreview).toBeVisible();
  await previewTabs.getByRole('tab', { name: 'main.ts' }).click();
  await expect(sourcePreview).toBeVisible();
  await previewTabs.getByRole('tab', { name: 'main.ts' }).focus();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(definitionPreview).toBeVisible();
  await previewTabs.getByRole('tab', { name: 'definition.ts' }).focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(sourcePreview).toBeVisible();
  await previewTabs.getByRole('tab', { name: 'definition.ts' }).click();
  await expect(definitionPreview).toBeVisible();
  await page.keyboard.press('Alt+w');
  await expect(definitionPreview).toBeHidden();
  await expect(sourcePreview).toBeVisible();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(1);
  await expect(sourcePreview.locator('.cm-content')).toContainText('target();');
});
