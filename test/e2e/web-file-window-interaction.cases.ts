import { mockWorkspaceSite, mockSiteShell } from './support/workspace-html-site.js';
import { expect, test, type Page, type Route } from '@playwright/test';
import {
  emitMockSessionEvent,
  fulfillMockWorkspaceWatch,
  json,
  mockConsoleApi
} from './support/web-console-api.js';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';

async function prepareFiles(
  page: Page,
  extraFiles: string[] = [],
  contentFor: (path: string, workspaceId: string) => string = (path: string) =>
    path.endsWith('.md') ? '# Preview\n' : `export const value = '${path}';\n`,
  htmlAvailable = false,
  workspaces: string | readonly string[] = 'workspace-1',
  reloadBeforeLogin = false
) {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.95',
    true
  );
  if (htmlAvailable) {
    await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
      json(route, {
        manifest: {
          manifestVersion: 1,
          observedAt: 1_900_000_000_000,
          conversation: { available: true, reasonCode: null },
          files: { available: true, reasonCode: null, htmlPreview: true },
          git: { available: false, reasonCode: null },
          terminal: { available: false, reasonCode: null }
        }
      })
    );
  }
  const files = ['first.ts', 'second.ts', 'README.md', ...extraFiles];
  const reads = await mockWorkspaceFileRelay(page.context(), 'node-1', workspaces, (path, id) =>
    Buffer.from(contentFor(path, id))
  );
  await page
    .context()
    .route('**/api/workspaces/*/symbols/prepare?**', (route) =>
      json(route, { preparation: { state: 'UNAVAILABLE' } })
    );
  await page.context().route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, {
      files: {
        entries: files.map((path) => ({ path, name: path, kind: 'FILE', size: 32, modifiedAt: 1 })),
        nextCursor: null,
        truncated: false
      }
    })
  );
  await page.context().route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).searchParams.get('path') ?? 'first.ts';
    const content = contentFor(path, 'workspace-1');
    return json(route, {
      file: {
        path,
        encoding: 'utf-8',
        size: content.length,
        content,
        truncated: false,
        nextOffset: null,
        revision: 'a'.repeat(64)
      }
    });
  });
  await page.goto('/console');
  if (reloadBeforeLogin) await page.reload();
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
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  return reads;
}

test('Workspace HTML conversation links and Files preview use a single site without a Node Browser', async ({
  page
}, testInfo) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  page.on('pageerror', (error) => console.error('Browser error:', error.message));
  await prepareFiles(page, ['index.html', 'second.htm'], undefined, true);
  const sites = await mockWorkspaceSite(page);
  await page.locator('.session-list button').first().click();
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'session-1',
    runId: 'run-1',
    item: {
      itemId: 'html-links',
      kind: 'assistant_message',
      status: 'COMPLETED',
      segmentId: 'turn-1:segment:0',
      segmentIndex: 0,
      payload: {
        text: '[First HTML](index.html)\n\n[Second HTML](second.htm)\n\n[Literal escape](sales%2520report.html)',
        format: 'markdown',
        model: null
      }
    }
  });
  const first = page.locator('.agent-markdown').getByRole('link', { name: 'First HTML' });
  const aside = page.locator('.workspace-aside');
  const browserTab = aside.getByRole('tab', { name: /^(index.html|second.htm)$/u });
  const browser = aside.locator('.html-browser');
  const second = page.locator('.agent-markdown').getByRole('link', { name: 'Second HTML' });
  async function expectSharedSite(path = 'index.html') {
    await expect(browserTab).toHaveAttribute('aria-selected', 'true');
    await expect(browserTab).toHaveText(path);
    await expect(browser).toBeVisible();
    await expect(
      aside
        .frameLocator('.html-preview-frame:not([inert])')
        .frameLocator('iframe')
        .getByText('saved workspace-1')
    ).toBeVisible();
    await expect(aside.locator('.node-browser')).toHaveCount(0);
  }
  await expect(browserTab).toHaveCount(0);
  await first.click();
  await expectSharedSite();
  await expect(browser.getByRole('button', { name: '下载文件' })).toBeEnabled();
  await expect(browser.getByRole('button', { name: '在浏览器中打开' })).toHaveCount(1);
  await expect(browser.getByRole('button', { name: /全屏|打开源码/ })).toHaveCount(0);
  const address = await browser.locator('.html-preview-frame:not([inert])').getAttribute('src');
  const opened = page.waitForEvent('popup');
  await browser.getByRole('button', { name: '在浏览器中打开' }).click();
  const site = await opened;
  await site.waitForURL((url) => url.searchParams.has('__mar_preview'));
  const original = new URL(site.url());
  expect(original.searchParams.get('__mar_preview')).toBe('a'.repeat(64));
  original.searchParams.delete('__mar_preview');
  expect(original.href).toBe(address);
  await expect(site.frameLocator('iframe').getByText('saved workspace-1')).toBeVisible();
  await site.close();
  await page.screenshot({
    path: testInfo.outputPath('html-aside-desktop.png'),
    animations: 'disabled'
  });
  await first.click();
  await expectSharedSite();
  expect(sites).toHaveLength(1);
  await aside
    .frameLocator('.html-preview-frame:not([inert])')
    .frameLocator('iframe')
    .getByRole('link', { name: 'Details' })
    .click();
  const details = aside.getByRole('tab', { name: 'details.html', exact: true });
  await expect(details).toBeVisible();
  await aside.getByRole('tab', { name: '文件', exact: true }).click();
  await details.click();
  await expect(details).toHaveAttribute('aria-selected', 'true');
  await first.click();
  await expectSharedSite();
  await second.click();
  await expectSharedSite('second.htm');
  // Each external preview resolves its own path independently.
  for (const [link, path] of [
    [first, 'index.html'],
    [first, 'index.html'],
    [second, 'second.htm'],
    [page.getByRole('link', { name: 'Literal escape' }), 'sales%20report.html']
  ] as const) {
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      link.click({ modifiers: ['Control'] })
    ]);
    await expect(
      popup
        .frameLocator('.html-preview-frame')
        .frameLocator('iframe[title]')
        .getByText('saved workspace-1')
    ).toBeVisible();
    const src = await popup.locator('.html-preview-frame').getAttribute('src');
    expect(new URL(src!).searchParams.get('__mar_preview')).toBe('a'.repeat(64));
    expect(decodeURIComponent(new URL(src!).pathname.split('/html-preview/')[1]!)).toBe(path);
    await popup.close();
    await expectSharedSite('second.htm');
  }
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const row = page.locator('.file-tree-row[data-file-path="index.html"]');
  await row.hover();
  await row.locator('..').locator('.file-tree-more').click();
  await page.getByRole('menuitem', { name: '预览', exact: true }).click();
  await expectSharedSite();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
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
  await expect(first).toBeVisible();
  await expect(aside).toHaveAttribute('inert', '');
  await expect(aside.getByText('浏览器连接已中断。')).toBeVisible();
  await expect(browser).toHaveCount(0);
  await expect(aside.locator('iframe')).toHaveCount(0);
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
  await expect(aside).not.toHaveAttribute('inert');
  await expectSharedSite();
  await page
    .locator('.workbench-aside')
    .getByRole('button', { name: '关闭 index.html', exact: true })
    .click();
  await expect(browserTab).toHaveCount(0);
  await expect(page.locator('iframe')).toHaveCount(0);
  await first.click();
  await expectSharedSite();
});

test('Workspace HTML conversation preview opens on mobile', async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  await prepareFiles(page, ['mobile.html'], undefined, true);
  await mockWorkspaceSite(page);
  await page.locator('.session-list button').first().click();
  await page.setViewportSize({ width: 390, height: 844 });
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'session-1',
    runId: 'run-1',
    item: {
      itemId: 'mobile-html',
      kind: 'assistant_message',
      status: 'COMPLETED',
      segmentId: 'turn-1:segment:0',
      segmentIndex: 0,
      payload: { text: '[Mobile HTML](mobile.html)', format: 'markdown', model: null }
    }
  });
  await page.locator('.agent-markdown').getByRole('link', { name: 'Mobile HTML' }).click();
  await expect(
    page
      .frameLocator('iframe[title="mobile.html"]')
      .frameLocator('iframe')
      .getByText('saved workspace-1')
  ).toBeVisible();
  const browser = page.locator('.html-browser');
  expect(
    await browser.evaluate((element) => element.scrollWidth - element.clientWidth)
  ).toBeLessThanOrEqual(1);
  await page.screenshot({
    path: testInfo.outputPath('html-aside-mobile.png'),
    animations: 'disabled'
  });
});

test('Workspace HTML source drafts and previews stay isolated across real Workspace switches', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const fileEntries = [{ path: 'index.html', name: 'index.html', kind: 'FILE', size: 32 }];
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    json(route, {
      workspaces: [
        { id: 'workspace-1', path: '/project', kind: 'GIT_WORKSPACE' },
        { id: 'workspace-2', path: '/other-project', kind: 'DIRECTORY' }
      ]
    })
  );
  await page.route(/\/api\/workspaces\/workspace-2\/files(?:\?.*)?$/, (route) =>
    json(route, { files: { entries: fileEntries, nextCursor: null, truncated: false } })
  );
  await page.route(/\/api\/workspaces\/workspace-2\/watch$/, (route) =>
    fulfillMockWorkspaceWatch(
      page,
      route,
      {
        id: 'session-2',
        workspaceId: 'workspace-2',
        runner: 'codex',
        externalSessionId: 'thread-2',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      },
      'DIRECTORY',
      fileEntries
    )
  );
  await page.route(/\/api\/workspaces\/(workspace-[12])\/files\/read(?:\?.*)?$/, (route) => {
    const workspaceId = new URL(route.request().url()).pathname.split('/')[3]!;
    const content = `<h1>saved ${workspaceId}</h1>`;
    return json(route, {
      file: {
        path: 'index.html',
        encoding: 'utf-8',
        size: content.length,
        content,
        truncated: false,
        nextOffset: null,
        revision: 'a'.repeat(64)
      }
    });
  });
  await prepareFiles(page, ['index.html'], (_, id) => `<h1>saved ${id}</h1>`, true, [
    'workspace-1',
    'workspace-2'
  ]);
  const grants = await mockWorkspaceSite(page);
  const writes: string[] = [];
  page.on('request', (request) => {
    if (/\/files\/write$/.test(new URL(request.url()).pathname)) writes.push(request.url());
  });
  const editor = page
    .getByRole('region', { name: 'index.html 文件预览', exact: true })
    .locator('.cm-content');
  const browser = page.locator('.html-browser');
  async function editAndPreview(workspaceId: string, draft: string) {
    await page.getByRole('tab', { name: '文件', exact: true }).click();
    await page.locator('.file-tree-row[data-file-path="index.html"]').click();
    await expect(editor).toContainText(`saved ${workspaceId}`);
    if ((await editor.getAttribute('contenteditable')) !== 'true')
      await page.getByRole('button', { name: '编辑文件', exact: true }).click();
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(` ${draft}`);
    await expect(editor).toContainText(draft);
    await page.getByRole('button', { name: '运行 HTML 预览', exact: true }).click();
    await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
    await expect(
      page
        .frameLocator('iframe[title="index.html"]')
        .frameLocator('iframe')
        .getByText(`saved ${workspaceId}`)
    ).toBeVisible();
    await expect(
      page.frameLocator('iframe[title="index.html"]').frameLocator('iframe').locator('body')
    ).not.toContainText(draft);
  }

  await editAndPreview('workspace-1', 'workspace-one-draft');
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: 'other-project', exact: true })
    .click();
  await expect(page.getByRole('tab', { name: '浏览器', exact: true })).toHaveCount(0);
  await expect(page.locator('iframe[title="index.html"]')).toHaveCount(0);
  await editAndPreview('workspace-2', 'workspace-two-draft');

  for (const [workspaceId, draft, otherDraft] of [
    ['workspace-1', 'workspace-one-draft', 'workspace-two-draft'],
    ['workspace-2', 'workspace-two-draft', 'workspace-one-draft']
  ] as const) {
    await page.locator(`.workspace-tab[data-tab-id="node-1:${workspaceId}"]`).click();
    if (workspaceId === 'workspace-1') {
      // Restoring a background tab must not execute its scripts until the user selects it.
      await expect(page.locator('.file-tree-row[data-file-path="index.html"]')).toBeVisible();
      const hidden = page.getByRole('tab', { name: 'index.html', exact: true });
      await expect(hidden).toHaveAttribute('aria-selected', 'false');
      await expect(page.locator('.workspace-aside')).not.toHaveAttribute('inert', '');
      await expect(page.locator('.workspace-aside .html-browser')).toHaveCount(0);
      await expect(page.locator('.html-preview-frame')).toHaveCount(0);
      expect(grants.filter((id) => id === workspaceId)).toHaveLength(1);
      await hidden.click();
    }
    await expect(
      page
        .frameLocator('iframe[title="index.html"]')
        .frameLocator('iframe')
        .getByText(`saved ${workspaceId}`)
    ).toBeVisible();
    await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
    await expect(browser.getByRole('button', { name: '打开源码' })).toHaveCount(0);
    await page.getByRole('tab', { name: '文件', exact: true }).click();
    await page.locator('.file-tree-row[data-file-path="index.html"]').click();
    await expect(editor).toContainText(draft);
    await expect(editor).not.toContainText(otherDraft);
    await expect(page.locator('.workspace-file-tab-panel')).toHaveCount(1);
    await expect(page.getByRole('tablist', { name: '文件预览标签' })).toHaveCount(0);
    await page.getByRole('button', { name: '运行 HTML 预览', exact: true }).click();
    await page
      .locator('.workbench-aside')
      .getByRole('button', { name: '关闭 index.html', exact: true })
      .click();
    await expect(page.getByRole('tab', { name: '浏览器', exact: true })).toHaveCount(0);
    await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
    await page.getByRole('tab', { name: '文件', exact: true }).click();
    await page.locator('.file-tree-row[data-file-path="index.html"]').click();
    await expect(editor).toContainText(draft);
    await expect(editor).not.toContainText(otherDraft);
    await page.getByRole('button', { name: '运行 HTML 预览', exact: true }).click();
  }
  expect(grants).toContain('workspace-1');
  expect(grants).toContain('workspace-2');
  expect(writes).toEqual([]);
});

async function openFile(page: Page, path: string): Promise<void> {
  // Exercise the existing tree intent without requiring access through the file overlay.
  await page
    .locator(`.file-tree-row[data-file-path="${path}"]`)
    .evaluate((element: HTMLElement) => element.click());
  await expect(page.locator('.file-preview-header:visible h2')).toHaveText(path);
  await expect(
    page
      .locator('.workspace-file-tab-panel:visible')
      .locator(path.endsWith('.md') ? '.markdown-file-preview' : '.cm-content')
  ).toBeVisible();
}

test('Workspace Markdown and source reload retain separate reading positions', async ({ page }) => {
  await prepareFiles(page, [], () => 'A line of text.\n\n'.repeat(400));
  for (const [name, offset] of [
    ['README.md', 860],
    ['first.ts', 1120]
  ] as const) {
    await openFile(page, name);
    const panel = page.locator('.workspace-file-tab-panel:visible');
    const markdown = name.endsWith('.md');
    const viewport = panel.locator(markdown ? '.mar-file-preview-content' : '.cm-scroller');
    const old = await panel
      .locator(markdown ? '.markdown-file-preview' : '.cm-scroller')
      .elementHandle();
    await expect
      .poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(offset);
    await viewport.evaluate((el, y) => (el.scrollTop = y), offset);
    await panel
      .getByRole('button', { name: /^(重新加载|Reload)$/ })
      .first()
      .click();
    await expect.poll(() => old!.evaluate((el) => el.isConnected)).toBe(false);
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBe(offset);
  }
});

test('Workspace Markdown restores as soon as a pending image makes the saved offset reachable', async ({
  page
}) => {
  await prepareFiles(page, [], () => '![Chart](chart.svg)\n\n![Footer](footer.svg)');
  const path = '**/api/workspaces/workspace-1/files/content?**';
  const image = {
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="2400"/>'
  };
  await page.route(path, (route) => route.fulfill(image));
  await openFile(page, 'README.md');
  const panel = page.locator('.workspace-file-tab-panel:visible');
  const viewport = panel.locator('.mar-file-preview-content');
  const chart = panel.locator('.markdown-file-preview img').first();
  await expect(chart).toHaveJSProperty('naturalHeight', 2400);
  await viewport.evaluate((el) => (el.scrollTop = 1200));
  const pending = new Map<string, Route>();
  await page.route(path, (route) => {
    pending.set(new URL(route.request().url()).searchParams.get('path')!, route);
  });
  await panel
    .getByRole('button', { name: /^(重新加载|Reload)$/ })
    .first()
    .click();
  await expect.poll(() => pending.size).toBe(2);
  await expect(chart).toHaveJSProperty('complete', false);
  await viewport.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  await pending.get('chart.svg')!.fulfill(image);
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBe(1200);
  await viewport.evaluate((el) => (el.scrollTop = 300));
  await pending.get('footer.svg')!.fulfill(image);
  await expect(panel.locator('.markdown-file-preview img').last()).toHaveJSProperty(
    'complete',
    true
  );
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBe(300);
});

test('Markdown preserves both reading positions when switching the same file between render and source', async ({
  page
}) => {
  await prepareFiles(page, [], () => 'A line of text.\n\n'.repeat(400));
  await openFile(page, 'README.md');
  const panel = page.locator('.workspace-file-tab-panel:visible');
  const body = panel.locator('.mar-file-preview-content');
  const source = panel.locator('.cm-scroller');
  await body.evaluate((el) => (el.scrollTop = 860));
  await page.keyboard.press('Control+e');
  await expect(source).toBeVisible();
  await source.evaluate((el) => (el.scrollTop = 1120));
  await page.keyboard.press('Control+e');
  await expect(panel.locator('.markdown-file-preview')).toBeVisible();
  await expect.poll(() => body.evaluate((el) => el.scrollTop), { timeout: 2000 }).toBe(860);
  const old = await panel.locator('.markdown-file-preview').elementHandle();
  await panel
    .getByRole('button', { name: /^(重新加载|Reload)$/ })
    .first()
    .click();
  await expect.poll(() => old!.evaluate((el) => el.isConnected)).toBe(false);
  await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBe(860);
  await expect(panel.getByRole('button', { name: '编辑文件', exact: true })).toBeEnabled();
  await page.keyboard.press('Control+e');
  await expect(source).toBeVisible();
  await expect.poll(() => source.evaluate((el) => el.scrollTop)).toBe(1120);
});

test('A Markdown line link overrides the previous source viewport', async ({ page }) => {
  await prepareFiles(
    page,
    [],
    () => 'Body\n\n'.repeat(150) + 'Destination\n\n' + 'Body\n\n'.repeat(120)
  );
  await page.locator('.session-list button').first().click();
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'session-1',
    runId: 'run-1',
    item: {
      itemId: 'markdown-line',
      kind: 'assistant_message',
      status: 'COMPLETED',
      segmentId: 'turn-1:segment:0',
      segmentIndex: 0,
      payload: { text: '[Read](README.md) [Jump](README.md#L301)', format: 'markdown', model: null }
    }
  });
  const message = page.locator('.agent-markdown').filter({ hasText: 'Jump' });
  await message.getByRole('link', { name: 'Read', exact: true }).click();
  const panel = page.locator('.workspace-file-tab-panel:visible');
  await expect(panel.locator('.markdown-file-preview')).toBeVisible();
  await page.keyboard.press('Control+e');
  await panel.locator('.cm-scroller').evaluate((el) => (el.scrollTop = 640));
  await page.keyboard.press('Control+e');
  await expect(panel.locator('.markdown-file-preview')).toBeVisible();
  await message
    .locator('a')
    .filter({ hasText: 'Jump' })
    .evaluate((el: HTMLElement) => el.click());
  await expect(panel.locator('.cm-activeLine')).toHaveText('Destination', { timeout: 3000 });
  await expect(panel.locator('.cm-activeLine')).toBeInViewport();
});

test('Cancelled reload cannot restore a closed file when reopened in the same document', async ({
  page
}) => {
  await prepareFiles(page, [], () => 'A line of text.\n\n'.repeat(400), false, 'workspace-1', true);
  await openFile(page, 'first.ts');
  const source = page.locator('.workspace-file-tab-panel:visible .cm-scroller');
  await expect
    .poll(() => source.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(1120);
  await source.evaluate((el) => (el.scrollTop = 1120));
  await expect.poll(() => source.evaluate((el) => el.scrollTop)).toBe(1120);
  const before = await page.evaluate(() => sessionStorage.getItem('mar:file-position'));
  await page.evaluate(() => {
    window.addEventListener('beforeunload', (event) => event.preventDefault(), { once: true });
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  });
  expect(await page.evaluate(() => sessionStorage.getItem('mar:file-position'))).toBe(before);
  await page.keyboard.press('Escape');
  await expect(source).toHaveCount(0);
  await openFile(page, 'first.ts');
  await source.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  expect(await source.evaluate((el) => el.scrollTop)).toBe(0);
  expect(await page.evaluate(() => sessionStorage.getItem('mar:file-position'))).toBe(before);
});

test('Markdown Find keeps the selected match across file tabs and releases inactive highlights', async ({
  page
}) => {
  await prepareFiles(page, [], (path) =>
    path === 'README.md' ? 'First result\n\nSecond result' : 'export const value = 1;'
  );
  await openFile(page, 'README.md');
  const panel = page
    .locator('.workspace-file-tab-panel')
    .filter({ has: page.getByRole('heading', { name: 'README.md', exact: true }) });
  await panel.locator('.markdown-file-preview').click();
  await page.keyboard.press('ControlOrMeta+f');
  const query = panel.locator('.inline-find-bar input');
  await query.fill('result');
  const count = panel.locator('.inline-find-count');
  await expect(count).toHaveText('1 / 2');
  await query.press('Enter');
  await expect(count).toHaveText('2 / 2');
  await openFile(page, 'first.ts');
  await expect.poll(() => page.evaluate(() => CSS.highlights.has('mar-file-find'))).toBe(false);
  await openFile(page, 'README.md');
  await expect(count).toHaveText('2 / 2');
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(CSS.highlights.get('mar-file-find') ?? [], (r) => r.startContainer.textContent)
      )
    )
    .toEqual(['Second result']);
  await query.fill('First');
  await expect(count).toHaveText('1 / 1');
});

test('Workspace Markdown resolves local images and opens linked files in tabs or a companion window', async ({
  page
}) => {
  await prepareFiles(page, [], (path) =>
    path === 'README.md'
      ? '# Preview\n\n![Logo](assets/logo.png)\n\n[Source](first.ts)\n\n[Second](second.ts)\n\n[Notes](工作%20记录.md)'
      : 'export const value = 1;'
  );
  await page.context().route('**/files/content?**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('path') !== 'assets/logo.png') return route.fallback();
    return route.fulfill({ status: 204 });
  });
  await openFile(page, 'README.md');
  const article = page.locator('.markdown-file-preview');
  await expect(article.getByRole('link', { name: 'Notes' })).toHaveAttribute(
    'data-workspace-file',
    '工作 记录.md'
  );
  await expect(article.locator('img')).toHaveAttribute(
    'src',
    '/api/workspaces/workspace-1/files/content?nodeId=node-1&path=assets%2Flogo.png'
  );
  const popup = page.waitForEvent('popup');
  await article.getByRole('link', { name: 'Second' }).click({ modifiers: ['ControlOrMeta'] });
  const companion = await popup;
  try {
    await expect(companion.locator('.file-preview-header h2')).toContainText('second.ts');
  } finally {
    await companion.close();
  }
  await article.getByRole('link', { name: 'Source' }).click();
  await expect(page.locator('.workspace-file-tab.is-active')).toContainText('first.ts');
  await expect(page.locator('.cm-content')).toHaveText('export const value = 1;');
});

test('Agent Markdown opens absolute files and Chinese headings without browser fallback', async ({
  page
}) => {
  const path = '/reports/report.md';
  const heading = '固定 1 秒窗口与最新 100 条复测';
  const fragment = '固定-1-秒窗口与最新-100-条复测';
  const report = `# Report\n\n${'Body\n\n'.repeat(90)}## ${heading}\n\nVerified.\n`;
  const reads = await prepareFiles(page, [], (requested) => {
    expect(requested).toBe(path);
    return report;
  });
  await page.context().route('**/api/workspaces/workspace-1/files/direct-metadata?**', (route) => {
    const target = new URL(route.request().url()).searchParams.get('path');
    if (target === '/reports')
      return json(route, { error: { code: 'FILE_IS_DIRECTORY', message: 'Not a file.' } }, 400);
    if (target !== '/reports/missing.md') return route.fallback();
    return json(route, { error: { code: 'FILE_NOT_FOUND', message: 'File not found.' } }, 404);
  });
  await page.locator('.session-list button').first().click();
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'session-1',
    runId: 'run-1',
    item: {
      itemId: 'report-heading-links',
      kind: 'assistant_message',
      status: 'COMPLETED',
      segmentId: 'turn-1:segment:0',
      segmentIndex: 0,
      payload: {
        text: `[Plain](${path}) [Section](${path}#${fragment}) [Encoded](${path}#${encodeURIComponent(fragment)}) [Unknown heading](${path}#not-found) [Folder](/reports) [Missing](/reports/missing.md#missing) [Invalid](${path}?raw=1#${fragment}) [No destination]() [Jump within message](#local-heading)\n\n${'Body\n\n'.repeat(90)}## Local heading\n\nEnd of message.`,
        format: 'markdown',
        model: null
      }
    }
  });
  const popups: Page[] = [];
  page.on('popup', (popup) => popups.push(popup));
  const message = page.locator('.agent-markdown').filter({ hasText: 'Unknown heading' });
  const preview = page.getByRole('dialog', { name: 'report.md 文件预览' });
  await message.getByRole('link', { name: 'Plain' }).click();
  await expect(preview.getByRole('heading', { name: 'Report', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  await message.getByRole('link', { name: 'Section' }).click();
  await expect(preview.locator('.cm-activeLine')).toHaveText(`## ${heading}`);
  await expect(preview.locator('.cm-activeLine')).toBeInViewport();
  await page.keyboard.press('Escape');

  await message.getByRole('link', { name: 'Unknown heading' }).click();
  await expect(preview.getByRole('heading', { name: 'Report', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  await message.getByRole('link', { name: 'Folder' }).click();
  const folder = page.getByRole('dialog', { name: 'reports 文件预览' });
  await expect(folder.getByRole('status')).toHaveText('文件夹不支持文件预览。');
  await expect(folder.getByRole('button', { name: /重试|下载/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(folder).toBeHidden();

  await message.getByRole('link', { name: 'Missing' }).click();
  const missing = page.getByRole('dialog', { name: 'missing.md 文件预览' });
  await expect(missing.getByRole('status')).toHaveText('文件不存在。');
  await expect(missing.locator('.cm-content')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(message.getByRole('link', { name: 'Invalid' })).toHaveCount(0);
  await message.getByText('Invalid').click();
  await expect(message.getByText('No destination')).toBeVisible();
  await expect(message.getByRole('link', { name: 'No destination' })).toHaveCount(0);
  await message.getByText('No destination').click();
  expect(popups).toHaveLength(0);
  expect(reads().descriptors.length).toBeGreaterThan(0);
  expect(reads().descriptors.every(({ resource }) => resource.path === path)).toBe(true);
  await expect(page).toHaveURL(/\/console(?:[?#]|$)/u);

  // Check the in-message anchor before the popup changes focus: a new watch snapshot
  // contains the original fixture, not the message injected as a live event above.
  const url = page.url();
  const fileReads = reads().descriptors.length;
  await message.getByRole('link', { name: 'Jump within message' }).click();
  const localHeading = message.getByRole('heading', { name: 'Local heading' });
  await expect(localHeading).toBeInViewport();
  await expect(localHeading).toBeFocused();
  await expect(page).toHaveURL(url);
  expect(reads().descriptors).toHaveLength(fileReads);

  const opening = page.waitForEvent('popup');
  await message.getByRole('link', { name: 'Encoded' }).click({ modifiers: ['ControlOrMeta'] });
  const companion = await opening;
  try {
    await expect(companion.locator('.cm-activeLine')).toHaveText(`## ${heading}`);
    await expect(companion.locator('.cm-activeLine')).toBeInViewport();
  } finally {
    await companion.close();
  }
});

for (const width of [1280, 390]) {
  test.describe(`Agent message file line ranges at ${width}px`, () => {
    test.use({ isMobile: width === 390, hasTouch: width === 390 });

    test('Deleted file links report FILE_NOT_FOUND without opening a browser window', async ({
      page
    }) => {
      const existingSource = "// First line\nexport const value = 'first.ts';\n// Last line\n";
      await prepareFiles(page, [], (path) => {
        expect(path).toBe('first.ts');
        return existingSource;
      });
      const missingReads: string[] = [];
      await page
        .context()
        .route('**/api/workspaces/workspace-1/files/direct-metadata?**', (route) => {
          const path = new URL(route.request().url()).searchParams.get('path') ?? '';
          if (path !== 'src/deleted.ts') return route.fallback();
          missingReads.push(path);
          return json(
            route,
            {
              error: {
                code: 'FILE_NOT_FOUND',
                message: 'The file does not exist.',
                requestId: 'deleted-file-preview'
              }
            },
            404
          );
        });
      await page.locator('.session-list button').first().click();
      await page.setViewportSize({ width, height: 844 });
      await emitMockSessionEvent(page, 'conversation', {
        sessionId: 'session-1',
        runId: 'run-1',
        item: {
          itemId: 'agent-review-file-ranges',
          kind: 'assistant_message',
          status: 'COMPLETED',
          segmentId: 'turn-1:segment:0',
          segmentIndex: 0,
          payload: {
            text: '[Deleted source](src/deleted.ts#L186-L217)\n\n[Existing source](first.ts#L2-L3)',
            format: 'markdown',
            model: null
          }
        }
      });
      const popups: Page[] = [];
      page.on('popup', (popup) => popups.push(popup));
      const deletedLink = page
        .locator('.agent-markdown')
        .getByRole('link', { name: 'Deleted source' });
      if (width === 390) await deletedLink.tap();
      else await deletedLink.click();
      const missing = page.getByRole('dialog', { name: 'deleted.ts 文件预览' });
      await expect(missing.getByRole('status')).toHaveText('文件不存在。');
      await expect(missing.locator('.cm-content')).toHaveCount(0);
      expect(missingReads).toContain('src/deleted.ts');
      expect(popups).toHaveLength(0);
      await expect(page).toHaveURL(/\/console(?:[?#]|$)/u);
      await page.keyboard.press('Escape');

      const existingLink = page
        .locator('.agent-markdown')
        .getByRole('link', { name: 'Existing source' });
      if (width === 390) await existingLink.tap();
      else await existingLink.click();
      const preview = page.getByRole('dialog', { name: 'first.ts 文件预览' });
      await expect(preview.locator('.cm-activeLine')).toContainText(
        "export const value = 'first.ts';"
      );
      expect(popups).toHaveLength(0);
    });
  });
}

for (const shortcut of ['Escape', 'Alt+Shift+w']) {
  test(`File window ${shortcut} closes all tabs while Alt+W closes only the current file, not the workspace`, async ({
    page
  }) => {
    await prepareFiles(page);
    await openFile(page, 'first.ts');
    await openFile(page, 'second.ts');
    const tabs = page.getByRole('tablist', { name: '文件预览标签' });
    const editor = page
      .getByRole('region', { name: 'second.ts 文件预览', exact: true })
      .locator('.cm-content');
    await editor.click();
    await page.keyboard.press('Alt+w');
    await expect(tabs).toHaveCount(0);
    await expect(page.locator('.file-preview-header h2')).toHaveText('first.ts');
    await expect(page.locator('.workspace-tab')).toHaveCount(1);

    await openFile(page, 'second.ts');
    await editor.click();
    await page.keyboard.press('Control+f');
    const search = page
      .getByRole('region', { name: 'second.ts 文件预览', exact: true })
      .locator('.cm-search');
    await expect(search).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(search).toHaveCount(0);
    await expect(tabs.getByRole('tab')).toHaveCount(2);
    await editor.click();
    await page.keyboard.press(shortcut);
    await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
    await expect(page.locator('.workspace-tab')).toHaveCount(1);
  });
}

for (const width of [1280, 390]) {
  test(`Escape closes only the topmost Markdown settings dialog, leaving the file window open at ${width}px`, async ({
    page
  }) => {
    await prepareFiles(page);
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) {
      await page.getByRole('button', { name: '打开辅助工作面' }).click();
      await page.getByRole('tab', { name: '文件', exact: true }).click();
    }
    await openFile(page, 'README.md');
    const preview = page.getByRole('dialog', { name: 'README.md 文件预览' });
    const previewState = await page.evaluate(() => history.state);
    const settingsButton = preview.getByRole('button', {
      name: '更多文件操作'
    });
    const openSettings = async () => {
      await settingsButton.click();
      await preview.getByRole('menuitem', { name: 'Markdown 预览设置' }).click();
    };
    const settings = page.getByRole('dialog', { name: 'Markdown 预览设置', exact: true });
    await openSettings();
    await expect(settings).toBeVisible();
    await expect(settings.locator('.mar-ui-dialog__header')).toBeVisible();
    await expect(settings.locator('.mar-ui-dialog__close')).toBeVisible();
    await expect(settings.locator('.mar-ui-dialog__body')).toHaveCSS('display', 'block');
    await settings.locator('.mar-ui-dialog__close').click();
    await expect(settings).toHaveCount(0);
    await expect(preview).toBeVisible();
    await expect(settingsButton).toBeFocused();
    await expect.poll(() => page.evaluate(() => history.state)).toEqual(previewState);

    await openSettings();
    await settings.getByRole('textbox').focus();
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    await expect(preview).toBeVisible();
    await expect(settingsButton).toBeFocused();
    await expect.poll(() => page.evaluate(() => history.state)).toEqual(previewState);
    if (width === 390) {
      await openSettings();
      await expect(settings).toBeVisible();
      await page.goBack();
      await expect(settings).toHaveCount(0);
      await expect(preview).toBeVisible();
      await expect(settingsButton).toBeFocused();
      await expect.poll(() => page.evaluate(() => history.state)).toEqual(previewState);
    }
    await expect(page.locator('.workspace-file-tabs')).toHaveCount(1);
    await preview.getByRole('heading', { name: 'Preview' }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
  });
}

test('Mobile Back confirms all files, preserves cancelled windows, and can close on the next attempt', async ({
  page
}) => {
  await prepareFiles(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '打开辅助工作面' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const initialHistoryLength = await page.evaluate(() => history.length);
  const initialState = await page.evaluate(() => history.state);
  await openFile(page, 'first.ts');
  await openFile(page, 'second.ts');
  expect(await page.evaluate(() => history.length)).toBe(initialHistoryLength + 1);
  const secondFile = page.getByRole('region', { name: 'second.ts 文件预览', exact: true });
  await secondFile.getByRole('button', { name: '编辑文件', exact: true }).click();
  const editor = secondFile.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('// dirty');
  await expect(editor).toContainText('// dirty');
  const previewState = await page.evaluate(() => history.state);
  await page.evaluate(() => history.back());
  const confirm = page.locator('.mar-message-box');
  await expect(confirm).toContainText('未保存的修改');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByRole('tablist', { name: '文件预览标签' }).getByRole('tab')).toHaveCount(2);
  await expect(editor).toContainText('// dirty');
  await expect.poll(() => page.evaluate(() => history.state)).toEqual(previewState);
  await page.evaluate(() => history.back());
  await expect(confirm).toContainText('未保存的修改');
  await confirm.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
  await expect(page.locator('.mar-ui-dialog-overlay[open]')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state)).toEqual(initialState);
  await expect(page.locator('.workspace-tab')).toHaveCount(1);

  await openFile(page, 'first.ts');
  expect(await page.evaluate(() => history.length)).toBe(initialHistoryLength + 1);
  await page.keyboard.press('Alt+w');
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state)).toEqual(initialState);
});

test('Reopening a mobile file window ignores stale Back cleanup from its predecessor', async ({
  page
}) => {
  await prepareFiles(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '打开辅助工作面', exact: true }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const initialHistoryLength = await page.evaluate(() => history.length);
  const initialState = await page.evaluate(() => history.state);
  await openFile(page, 'first.ts');
  await page.evaluate(async () => {
    document.querySelector<HTMLButtonElement>('.workspace-file-window-close')!.click();
    await Promise.resolve();
    await Promise.resolve();
    document
      .querySelector<HTMLButtonElement>('.file-tree-row[data-file-path="second.ts"]')!
      .click();
  });
  await expect(page.locator('.file-preview-header:visible h2')).toHaveText('second.ts');
  await expect(
    page.getByRole('region', { name: 'second.ts 文件预览', exact: true }).locator('.cm-content')
  ).toBeVisible();
  expect(await page.evaluate(() => history.length)).toBe(initialHistoryLength + 1);
  await page.goBack();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state)).toEqual(initialState);
});

for (const rendered of [false, true]) {
  const mode = rendered ? '独立 Markdown 渲染预览' : '独立文件 Tab 页面';
  const url = `/console?standaloneFile=1&nodeId=node-1&workspaceId=workspace-1&path=${rendered ? 'README.md&markdownPreview=1' : 'first.ts'}`;

  test(`${mode} preserves file-close keyboard shortcuts`, async ({ page }) => {
    await prepareFiles(page);
    for (const shortcut of ['Alt+w', 'Alt+Shift+w', 'Escape']) {
      const popupPromise = page.waitForEvent('popup');
      await page.evaluate(() => window.open('about:blank', '_blank'));
      const popup = await popupPromise;
      await popup.goto(url);
      if (rendered)
        await expect(popup.getByRole('heading', { name: 'Preview', exact: true })).toBeVisible();
      else {
        await expect(popup.locator('.workspace-file-tabs')).toBeVisible();
        await openFile(popup, 'second.ts');
        if (shortcut === 'Alt+w') {
          await popup.locator('.workspace-file-tab.is-active').click();
          await popup.keyboard.press(shortcut);
          await expect(popup.locator('.workspace-file-tab-panel')).toHaveCount(1);
          expect(popup.isClosed()).toBe(false);
        }
      }
      const closed = popup.waitForEvent('close');
      await popup.keyboard.press(shortcut).catch((error: unknown) => {
        if (!popup.isClosed()) throw error;
      });
      await closed;
      await expect(page.locator('.workspace-tab')).toHaveCount(1);
    }
  });

  test(`${mode} closes the window on mobile Back`, async ({ page }) => {
    await prepareFiles(page);
    const popupPromise = page.waitForEvent('popup');
    await page.evaluate(() => window.open('about:blank', '_blank'));
    const popup = await popupPromise;
    await popup.setViewportSize({ width: 390, height: 844 });
    await popup.goto(url);
    if (rendered)
      await expect(popup.getByRole('heading', { name: 'Preview', exact: true })).toBeVisible();
    else {
      await expect(popup.locator('.workspace-file-tabs')).toBeVisible();
      await openFile(popup, 'second.ts');
    }
    const closed = popup.waitForEvent('close');
    await popup
      .evaluate(() => history.back())
      .catch((error: unknown) => {
        if (!popup.isClosed()) throw error;
      });
    await closed;
    await expect(page.locator('.workspace-tab')).toHaveCount(1);
  });
}

test('Standalone rendered HTML supports content shortcuts and mobile Back to close', async ({
  page
}) => {
  await prepareFiles(page);
  const bridge = await mockSiteShell(page, '/html-preview-test/index.html', true);
  await page.context().route('**/html-preview-test/index.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<script>${bridge}</script><input aria-label="Preview input">
          <div class="mar-ui-dialog-overlay" open><input aria-label="Nested input"></div>
          <script>document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') event.target.closest('.mar-ui-dialog-overlay[open]')?.remove();
          });</script>`
    })
  );
  for (const shortcut of ['Alt+w', 'Alt+Shift+w', 'Escape', 'Back']) {
    const popupPromise = page.waitForEvent('popup');
    await page.evaluate(() => window.open('about:blank', '_blank'));
    const popup = await popupPromise;
    if (shortcut === 'Back') await popup.setViewportSize({ width: 390, height: 844 });
    await popup.goto(
      '/console?standaloneFile=1&htmlPreview=1&nodeId=node-1&workspaceId=workspace-1&path=index.html'
    );
    const input = popup
      .frameLocator('.html-preview-frame')
      .frameLocator('iframe')
      .getByRole('textbox', { name: 'Preview input' });
    await expect(input).toBeVisible();
    if (shortcut === 'Escape') {
      const nested = popup
        .frameLocator('.html-preview-frame')
        .frameLocator('iframe')
        .getByRole('textbox', { name: 'Nested input' });
      await nested.press('Escape');
      await expect(nested).toHaveCount(0);
      expect(popup.isClosed()).toBe(false);
    }
    await input.focus();
    const closed = popup.waitForEvent('close');
    if (shortcut === 'Back') await popup.evaluate(() => history.back());
    else
      await input.press(shortcut).catch((error: unknown) => {
        if (!popup.isClosed()) throw error;
      });
    await closed;
    await expect(page.locator('.workspace-tab')).toHaveCount(1);
  }
});
