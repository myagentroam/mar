import { grantClipboardPermissions } from './support/clipboard.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';
import { fulfillMockWorkspaceWatch, mockConsoleApi, json } from './support/web-console-api.js';

test('File preview history navigates read-only code and file tabs without revisiting closed entries', async ({
  page
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'GIT_WORKSPACE', true);
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'READY' } })
  );
  await page.addInitScript(() => localStorage.setItem('mar.file-editor.default-mode', 'read'));
  await page.route(/\/api\/workspaces\/workspace-1\/symbols\/definition(?:\?.*)?$/, (route) =>
    json(route, {
      definition: {
        state: 'READY',
        targets: [{ path: 'src/definition.ts', line: 2, preview: 'export function target() {}' }],
        references: [],
        paths: [],
        truncated: false,
        referenceTruncated: false
      }
    })
  );
  await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    expect(['src/main.ts', 'src/definition.ts']).toContain(path);
    return Buffer.from(
      path === 'src/definition.ts'
        ? 'const first = true;\nexport function target() {}'
        : 'const first = true;\ntarget();'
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
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page.locator('.file-tree-row[data-file-path="src/main.ts"]').click();
  const source = page.locator('.workspace-file-tab-panel:visible').filter({ hasText: 'target();' });
  await expect(page.locator('.workspace-file-tabs')).toBeVisible();
  await expect(source.locator('.cm-content')).toHaveAttribute('contenteditable', 'false');
  await source
    .locator('.cm-line')
    .filter({ hasText: 'target();' })
    .click({ position: { x: 16, y: 10 }, modifiers: ['Control'] });
  await source
    .locator('.file-navigation-dropdown')
    .getByRole('option')
    .filter({ hasText: 'src/definition.ts' })
    .click();
  const definition = page
    .locator('.workspace-file-tab-panel:visible')
    .filter({ hasText: 'export function target()' });
  await expect(definition.locator('.cm-activeLine')).toContainText('export function target()');
  await definition.locator('.cm-content').click();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(source).toBeVisible();
  await expect(source.locator('.cm-activeLine')).toContainText('target();');
  await source.locator('.cm-content').click();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(definition).toBeVisible();
  const tabs = page.getByRole('tablist', { name: '文件预览标签' });
  await tabs.getByRole('tab', { name: 'main.ts' }).click();
  await tabs.getByRole('tab', { name: 'main.ts' }).focus();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(definition).toBeVisible();
  await page.locator('.workspace-file-tab.is-active .workspace-file-tab-close').click();
  await expect(tabs.getByRole('tab', { name: 'definition.ts' })).toHaveCount(0);
  await source.locator('.cm-content').click();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(source).toBeVisible();
  await source
    .locator('.cm-line')
    .filter({ hasText: 'target();' })
    .click({ position: { x: 16, y: 10 }, modifiers: ['Control'] });
  await source
    .locator('.file-navigation-dropdown')
    .getByRole('option')
    .filter({ hasText: 'src/definition.ts' })
    .click();
  await expect(tabs.getByRole('tab')).toHaveCount(2);
  await expect(definition.getByRole('button', { name: '关闭预览' })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  const closeWindow = page.getByRole('button', { name: '关闭文件窗口', exact: true });
  await expect(closeWindow).toBeVisible();
  await closeWindow.click();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
});
test('Ctrl+Shift+F searches Workspace file contents and jumps to matching lines', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let contentSearchUrl: URL | undefined;
  let searchGate: Promise<void> | undefined;
  let releaseSearch: (() => void) | undefined;
  await page.route(/\/api\/workspaces\/workspace-1\/content\/search(?:\?.*)?$/, async (route) => {
    contentSearchUrl = new URL(route.request().url());
    await searchGate;
    return json(route, {
      search: {
        matches: [{ path: 'src/main.ts', line: 2, column: 7, preview: 'const 中文内容 = true;' }],
        engine: 'RIPGREP',
        truncated: false,
        skippedFiles: 0
      }
    });
  });
  const relay = await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    expect(path).toBe('src/main.ts');
    return Buffer.from('export {};\nconst 中文内容 = true;');
  });
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'UNAVAILABLE' } })
  );

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.keyboard.press('Control+Shift+F');
  const search = page.getByRole('textbox', { name: '搜索文件内容' });
  await expect(search).toBeFocused();
  const contentSearchButton = page.getByRole('button', { name: '执行内容搜索', exact: true });
  await expect(contentSearchButton).toHaveAttribute('type', 'submit');
  await expect(contentSearchButton).toHaveText('');
  await expect(contentSearchButton).toHaveClass(/file-explorer-utility-button/u);
  await expect(contentSearchButton).toHaveClass(/mar-icon-action/u);
  expect(
    await page
      .locator('.content-search-toolbar .mar-ui-input')
      .evaluate((element) => Math.round(element.getBoundingClientRect().height))
  ).toBe(30);
  await expect(
    page.locator('.content-search-toolbar .mar-ui-input [data-mar-icon="search"]')
  ).toBeVisible();
  await expect(contentSearchButton.locator('[data-mar-icon="refresh"]')).toBeVisible();
  const regex = page.getByRole('checkbox', { name: '使用正则表达式' });
  await expect(regex).not.toBeChecked();
  await regex.check();
  await expect(regex).toBeChecked();
  await search.fill('中文内容');
  await contentSearchButton.click();
  await expect.poll(() => contentSearchUrl?.searchParams.get('regex')).toBe('true');
  const searchResult = page
    .locator('.content-search-results')
    .getByRole('button', { name: 'src/main.ts', exact: true });
  await expect(searchResult).toBeVisible();
  await expect(searchResult.locator('small')).toHaveText('第 2 行');
  await expect(searchResult.locator('code')).toHaveText('const 中文内容 = true;');
  await expect(searchResult.locator('code mark')).toHaveCount(0);
  await regex.uncheck();
  searchGate = new Promise((resolve) => {
    releaseSearch = resolve;
  });
  await search.press('Enter');
  await expect.poll(() => contentSearchUrl?.searchParams.get('regex')).toBeNull();
  // Changing the draft cannot reinterpret the in-flight plain-text result.
  await regex.check();
  await expect(regex).toBeChecked();
  releaseSearch!();
  await expect(searchResult.locator('code mark')).toHaveText('中文内容');
  await searchResult.hover();
  await expect(searchResult).toHaveCSS('border-radius', '8px');
  await searchResult.focus();
  await expect(searchResult).toHaveCSS('border-radius', '8px');
  await searchResult.click();
  const preview = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('heading', { name: 'main.ts', exact: true }) });
  await expect(preview).toBeVisible();
  await expect(preview.getByRole('heading')).toHaveAttribute('aria-description', 'src/main.ts');
  await expect(preview.locator('.cm-content')).toContainText('export {}');
  await expect(preview.locator('.cm-activeLine')).toContainText('const 中文内容 = true;');
  expect(relay().descriptors.at(-1)?.resource.path).toBe('src/main.ts');
  await expect(page.locator('.workbench-aside .workspace-search-panel')).toBeVisible();
  await expect(page.locator('.workbench-aside .file-explorer')).toHaveCount(0);
});
test('Text files default to read-only and support editing, saving, replacement, symbols, and unsaved-close confirmation', async ({
  page,
  browserName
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
    '0.9.12'
  );
  const source = Array.from(
    { length: 30 },
    (_, index) => `export function answer${index + 1}() { return ${index + 1}; }`
  ).join('\n');
  const originalRevision = createHash('sha256').update(source).digest('hex');
  await page.route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
    json(route, { preparation: { state: 'UNAVAILABLE' } })
  );
  await mockWorkspaceFileRelay(page, 'node-1', 'workspace-1', (path) => {
    expect(path).toBe('src/main.ts');
    return Buffer.from(source);
  });
  let savedContent = '';
  let writeRequests = 0;
  let releaseWrite: (() => void) | undefined;
  const writeReleased = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  await page.route('**/api/workspaces/workspace-1/files/write', async (route) => {
    writeRequests += 1;
    const body = route.request().postDataJSON() as {
      content: string;
      expectedRevision: string;
    };
    savedContent = body.content;
    expect(body.expectedRevision).toBe(originalRevision);
    await writeReleased;
    await json(route, { file: { path: 'src/main.ts', revision: 'b'.repeat(64), size: 39 } });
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
  await page.getByRole('treeitem', { name: 'src/main.ts', exact: true }).click();

  const preview = page.getByRole('dialog', { name: 'src/main.ts 文件预览' });
  const editor = preview.locator('.cm-content');
  await expect(preview.locator('.mar-file-preview-eyebrow')).toContainText('只读文件');
  await expect(editor).toHaveAttribute('contenteditable', 'false');
  await preview.getByRole('button', { name: '编辑文件', exact: true }).click();
  await expect(preview.locator('.mar-file-preview-eyebrow')).toContainText('正在编辑');
  await page.evaluate(() =>
    document.documentElement.setAttribute('data-theme', 'vscode-light-2026')
  );
  await expect(preview.locator('.cm-editor')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await expect(preview.locator('.cm-editor')).toHaveCSS('background-color', 'rgb(26, 26, 26)');
  await editor.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: '复制' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '粘贴' })).toBeEnabled();
  await expect(page.getByRole('menuitem', { name: '重新加载' })).toBeVisible();
  await page.keyboard.press('Escape');
  await editor.press('Control+Home');
  await page.keyboard.press('Alt+m');
  const symbolSearch = preview.getByPlaceholder('搜索符号');
  await expect(symbolSearch).toBeFocused();
  for (let index = 0; index < 18; index += 1) await symbolSearch.press('ArrowDown');
  const selectedSymbol = preview.locator('.file-symbol-list [aria-selected="true"]');
  await expect(selectedSymbol).toHaveAttribute('data-symbol-index', '18');
  expect(
    await selectedSymbol.evaluate((element) => {
      const item = element.getBoundingClientRect();
      const list = element.parentElement!.getBoundingClientRect();
      return item.top >= list.top && item.bottom <= list.bottom;
    })
  ).toBe(true);
  await symbolSearch.press('Escape');
  await expect(symbolSearch).toBeHidden();
  await editor.fill('export function answer() { return 43; }');
  await page.keyboard.press('Control+h');
  await expect(preview.getByRole('search', { name: '文件内查找' })).toBeVisible();
  await expect(preview.getByPlaceholder('替换为')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(preview.getByRole('search', { name: '文件内查找' })).toBeHidden();
  await page.keyboard.press('Alt+m');
  await expect(preview.getByPlaceholder('搜索符号')).toBeFocused();
  await page.keyboard.press('Alt+m');
  await page.keyboard.press('Control+s');
  await expect.poll(() => writeRequests).toBe(1);
  await page.keyboard.press('Control+s');
  await expect.poll(() => writeRequests).toBe(1);
  releaseWrite?.();
  await expect.poll(() => savedContent).toBe('export function answer() { return 43; }');
  await expect(preview.getByRole('button', { name: '保存' })).toBeDisabled();

  await editor.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('export function answer() { return 44; }');
  await expect(preview.getByRole('button', { name: '保存' })).toBeEnabled();
  await page.getByRole('button', { name: '关闭文件窗口', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('.mar-message-box')).toContainText('未保存的修改');
  await page.keyboard.press('Escape');
  await expect(page.locator('.mar-message-box')).toBeHidden();
  await expect(preview).toBeVisible();
  await editor.focus();
  await page.keyboard.press('Control+r');
  const confirmation = page.getByRole('dialog', { name: '存在未保存的修改' });
  await expect(confirmation).toBeVisible();
  await expect(
    confirmation.evaluate((el) =>
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, cancelable: true })
      )
    )
  ).resolves.toBe(false);
  const hostReload = () =>
    page.evaluate(() =>
      window.dispatchEvent(new Event('mar-desktop-reload', { cancelable: true }))
    );
  expect(await hostReload()).toBe(false);
  await expect(confirmation).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirmation).toBeHidden();
  expect(await hostReload()).toBe(false);
  await expect(confirmation).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(editor).toContainText('return 44');
  await editor.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重新加载' }).click();
  const unsaved = page.getByRole('dialog', { name: '存在未保存的修改', exact: true });
  await expect(unsaved).toContainText('重新加载将丢失尚未保存的修改。');
  await expect(unsaved.getByRole('button', { name: '取消' })).toBeFocused();
  await unsaved.getByRole('button', { name: '放弃修改并重新加载', exact: true }).click();
  await expect(editor).toContainText('answer1()');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await editor.press('Control+Home');
  await page.keyboard.press('Alt+m');
  const navigationSearch = preview.getByPlaceholder('搜索符号');
  await expect(navigationSearch).toBeFocused();
  for (let index = 0; index < 18; index += 1) await navigationSearch.press('ArrowDown');
  await navigationSearch.press('Enter');
  await expect(navigationSearch).toBeHidden();
  const targetLineText = await preview.locator('.cm-activeLine').innerText();
  expect(targetLineText).not.toContain('answer1()');
  await editor.press('Alt+ArrowLeft');
  await expect(preview.locator('.cm-activeLine')).toContainText('answer1()');
  await editor.press('Alt+ArrowRight');
  await expect(preview.locator('.cm-activeLine')).toHaveText(targetLineText);
  if (browserName === 'chromium') await grantClipboardPermissions(page.context());
  await editor.press('Control+a');
  await editor.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制' }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain('answer19()');
  await page.evaluate(() => navigator.clipboard.writeText('\n// pasted from menu'));
  await editor.press('Control+End');
  await editor.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '粘贴' }).click();
  await expect(editor).toContainText('// pasted from menu');
  await expect(
    preview
      .getByRole('region', { name: 'src/main.ts 文件预览', exact: true })
      .getByRole('button', { name: '关闭预览' })
  ).toHaveCount(0);
  const closeWindow = page.getByRole('button', { name: '关闭文件窗口', exact: true });
  await closeWindow.click();
  await expect(page.locator('.mar-message-box')).toContainText('未保存的修改');
  await page.locator('.mar-ui-dialog__footer').getByRole('button', { name: '取消' }).click();
  await expect(preview).toBeVisible();
  await expect(editor).toContainText('// pasted from menu');
  await closeWindow.click();
  await expect(unsaved.getByRole('button', { name: '取消' })).toBeFocused();
  await unsaved.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
});
test('Large text previews disable expensive syntax trees and symbol scans', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  const content = 'const item = 1;\n'.repeat(70_000);
  await page.route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) =>
    json(route, {
      file: {
        path: 'src/main.ts',
        encoding: 'utf-8',
        size: content.length,
        content,
        truncated: false,
        nextOffset: null,
        revision: 'a'.repeat(64)
      }
    })
  );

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
  await expect
    .poll(() => preview.getByRole('textbox', { name: '代码编辑器预览' }).inputValue())
    .toContain('const item = 1;');
  await page.keyboard.press('Alt+m');
  await expect(preview.getByPlaceholder('搜索符号')).toHaveCount(0);
  for (const width of [1365, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const contentArea = preview.locator('.mar-file-preview-content');
    await expect(contentArea).toHaveCSS('overflow-y', 'auto');
    const notice = contentArea.locator('.mar-empty');
    await notice.scrollIntoViewIfNeeded();
    const bounds = await notice.evaluate((element) => {
      const notice = element.getBoundingClientRect();
      const container = element.parentElement!.getBoundingClientRect();
      return { top: notice.top - container.top, bottom: container.bottom - notice.bottom };
    });
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.bottom).toBeGreaterThanOrEqual(-1);
  }
});
test('File tree context menus remain open while the pointer enters the menu', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();

  const tree = page.getByRole('tree', { name: '文件树' });
  const root = tree.getByRole('treeitem', { name: '/project', exact: true });
  await root.locator('.tree-name').click({ button: 'right' });
  const menuItem = page.getByRole('menuitem', { name: '复制相对路径' });
  await expect(menuItem).toBeVisible();
  await menuItem.hover();
  await expect(menuItem).toBeVisible();
  await expect(root).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menuItem).toBeHidden();
});
test('Files refreshes compact paths in one chain and warns when a drag target changes', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  let mutations = 0;
  await page.route('**/api/workspaces/workspace-1/files/mutate', (route) => {
    mutations++;
    return route.abort();
  });
  const directories = new Map([
    [
      '.',
      [
        { path: 'src', name: 'src', kind: 'DIRECTORY' },
        { path: 'test', name: 'test', kind: 'DIRECTORY' },
        { path: 'notes.txt', name: 'notes.txt', kind: 'FILE', size: 1 }
      ]
    ],
    ['src', [{ path: 'src/nested', name: 'nested', kind: 'DIRECTORY' }]]
  ]);
  const reads: (readonly [string, string | null])[] = [];
  let nestedFile = 'inside.txt';
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) => {
    const query = new URL(route.request().url()).searchParams;
    const path = query.get('path') ?? '.';
    const follow = query.get('followSingleChild');
    reads.push([path, follow]);
    return json(route, {
      files: {
        entries: directories.get(path) ?? [],
        nextCursor: null,
        truncated: false,
        ...(path === 'src' && follow === 'true'
          ? {
              descendantPages: [
                {
                  path: 'src/nested',
                  nextCursor: null,
                  truncated: false,
                  entries: [
                    { path: `src/nested/${nestedFile}`, name: nestedFile, kind: 'FILE', size: 1 }
                  ]
                }
              ]
            }
          : {})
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
  await page.getByRole('button', { name: '显示方式', exact: true }).click();
  await page.getByRole('menuitemradio', { name: '紧凑目录' }).click();

  const tree = page.getByRole('tree', { name: '文件树' });
  await tree.getByRole('treeitem', { name: 'src', exact: true }).click();
  const target = tree.locator('[data-segment-path="src/nested"]');
  const file = tree.getByRole('treeitem', { name: 'notes.txt', exact: true });
  const other = tree.getByRole('treeitem', { name: 'test', exact: true });
  await expect(
    tree.getByRole('treeitem', { name: 'src/nested/inside.txt', exact: true })
  ).toBeVisible();
  expect(reads.filter(([path]) => path !== '.')).toEqual([['src', 'true']]);

  await test.step('Refresh the expanded chain without requesting its descendant again', async () => {
    const before = reads.length;
    nestedFile = 'updated.txt';
    await page.getByRole('button', { name: '刷新文件', exact: true }).click();
    await expect(
      tree.getByRole('treeitem', { name: 'src/nested/updated.txt', exact: true })
    ).toBeVisible();
    expect(reads.slice(before)).toEqual([
      ['.', null],
      ['src', 'true']
    ]);
  });
  await expect(target).toBeVisible();
  const move = await page.evaluateHandle(() => new DataTransfer());
  await file.dispatchEvent('dragstart', { dataTransfer: move });
  await target.dispatchEvent('dragenter', { dataTransfer: move });
  await expect(target).toHaveClass(/\bdrop-target\b/u);
  await other.locator('..').dispatchEvent('drop', { dataTransfer: move });
  await expect(page.locator('.mar-message--warning')).toHaveText(
    '放置目标已变化，未执行操作。请重新拖到目标文件夹。'
  );
  await expect(file).toBeVisible();
  expect(mutations).toBe(0);

  const folder = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([''], 'test-drop-folder'));
    const getAsEntry = DataTransferItem.prototype.webkitGetAsEntry;
    // Iterating DataTransfer.items can return new wrappers, not the item returned by add().
    Object.defineProperty(DataTransferItem.prototype, 'webkitGetAsEntry', {
      value(this: DataTransferItem) {
        return this.getAsFile()?.name === 'test-drop-folder'
          ? { isDirectory: true }
          : getAsEntry?.call(this);
      }
    });
    return transfer;
  });
  await other.locator('..').dispatchEvent('dragenter', { dataTransfer: folder });
  await other.locator('..').dispatchEvent('drop', { dataTransfer: folder });
  await expect(
    page.locator('.mar-message--warning').filter({ hasText: '请先压缩后上传' })
  ).toHaveText('不支持拖入文件夹，请先压缩后上传。');
});
test('Files filtering affects only loaded tree entries and clearing restores them', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();

  const tree = page.getByRole('tree', { name: '文件树' });
  const filter = page.getByRole('textbox', { name: '显示过滤' });
  await expect(tree.getByRole('treeitem', { name: /main\.ts/ })).toBeVisible();
  await tree.getByRole('treeitem', { name: /main\.ts/ }).hover();
  const rows = tree.locator('.file-tree-row-shell');
  expect(await rows.count()).toBeGreaterThan(1);
  await expect(rows.first()).toHaveCSS('background-clip', 'padding-box');
  await expect(rows.first()).toHaveCSS('border-top-width', '1px');
  await expect(rows.first()).toHaveCSS('border-bottom-width', '1px');
  const geometry = await rows.evaluateAll((elements) => {
    const height = Number.parseFloat(
      getComputedStyle(elements[0]!).getPropertyValue('--file-tree-row-size')
    );
    return elements.every((element, index) => {
      const bounds = element.getBoundingClientRect();
      return (
        Math.abs(bounds.height - height) < 0.1 &&
        (index === 0 ||
          Math.abs(bounds.top - elements[index - 1]!.getBoundingClientRect().bottom) < 0.1)
      );
    });
  });
  expect(geometry).toBe(true);
  await filter.fill('missing');
  await expect(tree.getByRole('treeitem', { name: /main\.ts/ })).toHaveCount(0);
  await expect(page.locator('.file-explorer').getByText('没有匹配的文件或目录。')).toBeVisible();
  await page.locator('.file-display-filter .mar-ui-input__clear').click();
  await expect(filter).toHaveValue('');
  await expect(filter).toBeFocused();
  await expect(tree.getByRole('treeitem', { name: /main\.ts/ })).toBeVisible();
});
test('The file tree renders MAR sprites when a removed icon theme is stored', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.addInitScript(() => localStorage.setItem('mar.icon-theme.v2', 'material'));

  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await page.getByRole('button', { name: '工作', exact: true }).click();
  await page
    .locator('.workspace-tree')
    .getByRole('button', { name: /node-1/ })
    .click();
  await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
  await page.getByRole('tab', { name: '文件', exact: true }).click();

  const tree = page.getByRole('tree', { name: '文件树' });
  await expect(tree.getByRole('treeitem', { name: /main\.ts/ })).toBeVisible();
  await expect(tree.getByRole('treeitem', { name: /main\.ts/ }).locator('use')).toHaveAttribute(
    'href',
    /#mar-file-ts$/u
  );
});
test('Quick Open narrows duplicate filenames with space-separated terms and clears stale results on input changes', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, { files: { entries: [], nextCursor: null, truncated: false } })
  );
  const queries: string[] = [];
  await page.route(/\/api\/workspaces\/workspace-1\/files\/search(?:\?.*)?$/, (route) => {
    const query = new URL(route.request().url()).searchParams.get('q') ?? '';
    queries.push(query);
    return json(route, {
      files: {
        entries: [
          { path: 'src/app.ts', name: 'app.ts', kind: 'FILE', size: 1 },
          ...(query.includes('src')
            ? []
            : [{ path: 'test/app.ts', name: 'app.ts', kind: 'FILE', size: 1 }])
        ],
        nextCursor: null,
        truncated: false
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
  await page.keyboard.press('Control+Shift+O');
  const dialog = page.getByRole('dialog', { name: '快速打开' });
  const input = dialog.getByLabel('快速打开');
  await input.fill('app');
  await expect(dialog.locator('.quick-open-results button')).toHaveCount(2);
  const other = dialog.getByRole('option', { selected: false }).locator('button');
  await page.mouse.move(0, 0);
  const idle = await other.evaluate((element) => getComputedStyle(element).backgroundColor);
  await other.hover();
  await expect(other).not.toHaveCSS('background-color', idle);
  await input.fill('app src');
  await expect(dialog.locator('.quick-open-results button')).toHaveCount(0);
  const result = dialog.locator('.quick-open-results button');
  await expect(result).toHaveCount(1);
  await expect(result).toContainText('src/app.ts');
  await expect(result.locator('code .quick-open-match')).toHaveCount(2);
  await expect(result).toHaveCSS('cursor', 'pointer');
  const background = await result.evaluate((element) => getComputedStyle(element).backgroundColor);
  await result.hover();
  await expect(dialog.getByRole('option', { selected: true })).toHaveCount(1);
  await expect(result).toHaveCSS('background-color', background);
  expect(queries).toEqual(['app', 'app src']);
});
test('Ctrl+Shift+O opens Workspace files from fuzzy results', async ({ page }) => {
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.6',
    true
  );
  await page
    .context()
    .route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
      json(route, { preparation: { state: 'READY' } })
    );
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, { files: { entries: [], nextCursor: null, truncated: false } })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/files\/search(?:\?.*)?$/, (route) =>
    json(route, {
      files: {
        entries: [
          { path: 'src/my-agent-roam.ts', name: 'my-agent-roam.ts', kind: 'FILE', size: 1 },
          ...Array.from({ length: 11 }, (_, index) => ({
            path: `src/fixture-m-x-a-x-r-${index + 1}.ts`,
            name: `fixture-m-x-a-x-r-${index + 1}.ts`,
            kind: 'FILE',
            size: 1
          }))
        ],
        nextCursor: null,
        truncated: false
      }
    })
  );
  const previewFileResponse = {
    file: {
      path: 'src/my-agent-roam.ts',
      encoding: 'utf-8',
      size: 10,
      content: 'export {};',
      truncated: false,
      nextOffset: null
    }
  } as const;
  const relay = await mockWorkspaceFileRelay(page.context(), 'node-1', 'workspace-1', (path) => {
    expect(path).toBe(previewFileResponse.file.path);
    return Buffer.from(previewFileResponse.file.content);
  });
  await page
    .context()
    .route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) =>
      json(route, previewFileResponse)
    );
  await page.route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) =>
    json(route, previewFileResponse)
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
  // Quick Open reveals the target in the tree, but never switches Aside tools.
  await page.locator('.workbench-aside').getByRole('tab', { name: '文件', exact: true }).click();
  await page.keyboard.press('Control+Shift+O');
  const dialog = page.getByRole('dialog', { name: '快速打开' });
  await expect(dialog.getByLabel('快速打开')).toBeFocused();
  await dialog.getByLabel('快速打开').fill('mar');
  await expect(dialog.getByText('src/my-agent-roam.ts', { exact: true })).toBeVisible();
  await expect(dialog.locator('.quick-open-match').first()).toHaveText('m');
  const results = dialog.locator('.quick-open-results');
  for (let index = 0; index < 11; index += 1) await page.keyboard.press('ArrowDown');
  await expect(results.getByRole('option', { selected: true })).toContainText(
    'fixture-m-x-a-x-r-11.ts'
  );
  await expect.poll(() => results.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('ArrowDown');
  await expect(results.getByRole('option', { selected: true })).toContainText('my-agent-roam.ts');
  await page.keyboard.press('Enter');
  const tree = page.getByRole('tree', { name: '文件树' });
  await expect(tree.getByRole('treeitem', { name: 'src', exact: true })).toHaveAttribute(
    'aria-expanded',
    'true'
  );
  await expect(tree.getByRole('treeitem', { name: /my-agent-roam\.ts/ })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  const preview = page.getByRole('dialog', { name: 'src/my-agent-roam.ts 文件预览', exact: true });
  await expect(preview).toBeVisible();
  await expect(preview.locator('.cm-content')).toContainText('export');
  await page.locator('.workspace-file-single-close .workspace-file-window-close').click();
  await expect(preview).toBeHidden();
  await page.getByRole('tab', { name: 'project', exact: true }).focus();
  await page.keyboard.press('Control+Shift+O');
  await dialog.getByLabel('快速打开').fill('mar');
  await expect(dialog.getByText('src/my-agent-roam.ts', { exact: true })).toBeVisible();
  const popupPromise = page.waitForEvent('popup');
  await page.keyboard.press('Control+Enter');
  const popup = await popupPromise;
  await expect(popup).toHaveURL(/standaloneFile=1/);
  await expect(
    popup.getByRole('region', { name: 'src/my-agent-roam.ts 文件预览', exact: true })
  ).toBeVisible();
  await expect(popup.locator('.cm-content')).toContainText('export');
  const popupLine = popup.locator('.cm-line').first();
  const popupLineBounds = await popupLine.boundingBox();
  expect(popupLineBounds).not.toBeNull();
  if (popupLineBounds === null) throw new Error('独立预览文本行未渲染');
  await popup.mouse.move(popupLineBounds.x + 1, popupLineBounds.y + popupLineBounds.height / 2);
  await popup.mouse.down();
  await popup.mouse.move(
    popupLineBounds.x + Math.min(popupLineBounds.width - 1, 70),
    popupLineBounds.y + popupLineBounds.height / 2
  );
  await popup.mouse.up();
  await expect
    .poll(() => popup.evaluate(() => window.getSelection()?.toString() ?? ''))
    .toContain('export');
  const saved = popup.waitForEvent('download');
  await popup.getByRole('button', { name: '下载文件' }).click();
  const download = await saved;
  await expect(popup.getByText('已发起下载', { exact: true })).toBeVisible();
  expect(download.suggestedFilename()).toBe('my-agent-roam.ts');
  expect(await readFile((await download.path())!, 'utf8')).toBe(previewFileResponse.file.content);
  expect(relay().descriptors.at(-1)).toMatchObject({
    resource: { path: previewFileResponse.file.path }
  });
  expect(relay().descriptors.at(-1)?.range).toBeUndefined();
  if (!popup.isClosed()) {
    const closed = popup.waitForEvent('close');
    await popup
      .getByRole('button', { name: '关闭文件窗口', exact: true })
      .click()
      .catch((error: unknown) => {
        if (!popup.isClosed()) throw error;
      });
    await closed;
  }
  expect(popup.isClosed()).toBe(true);
});
test('Standalone Markdown previews render Mermaid and allow HTTP images', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('mar.theme', 'dark');
    localStorage.setItem(
      'mar.markdown-preview',
      JSON.stringify({ watermarkEnabled: false, watermarkText: '' })
    );
  });
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'GIT_WORKSPACE',
    true,
    undefined,
    undefined,
    '0.9.6',
    true
  );
  const previewPath = 'README.md';
  let previewContent =
    '# Preview\n\n![Remote](http://example.test/image.png)\n\n```mermaid\ngraph TD\n  A --> B\n```';
  await page
    .context()
    .route('**/api/workspaces/workspace-1/symbols/prepare?**', (route) =>
      json(route, { preparation: { state: 'UNAVAILABLE' } })
    );
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, {
      files: {
        entries: [{ path: 'README.md', name: 'README.md', kind: 'FILE', size: 80, modifiedAt: 1 }],
        nextCursor: null,
        truncated: false
      }
    })
  );
  const relay = await mockWorkspaceFileRelay(page.context(), 'node-1', 'workspace-1', (path) => {
    expect(path).toBe(previewPath);
    return Buffer.from(previewContent);
  });
  let legacyReads = 0;
  await page.context().route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) => {
    legacyReads++;
    return route.abort();
  });
  await page
    .context()
    .route('http://example.test/image.png', (route) => route.fulfill({ status: 204 }));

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
  await page.getByRole('treeitem', { name: /README\.md/ }).click();
  const dialog = page.getByRole('dialog', { name: 'README.md 文件预览' });
  const openPreview = dialog.getByRole('button', { name: '打开 Markdown 预览' });
  await expect(dialog.getByRole('heading', { name: 'Preview' })).toBeVisible();
  await expect(dialog.locator('.markdown-mermaid svg')).toHaveCount(1);
  await expect(openPreview).toBeVisible();
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await dialog.getByRole('button', { name: '编辑文件', exact: true }).click();
  const markdown = dialog.locator('.cm-content');
  await expect(markdown).toHaveAttribute('contenteditable', 'true');
  const reads = relay().descriptors.length;
  previewContent += '\nRefreshed content';
  await markdown.press('Control+r');
  await expect.poll(() => relay().descriptors.length).toBeGreaterThan(reads);
  await expect(markdown).toContainText('Refreshed content');
  previewContent += '\nDesktop refresh';
  expect(
    await page.evaluate(() =>
      window.dispatchEvent(new Event('mar-desktop-reload', { cancelable: true }))
    )
  ).toBe(false);
  await expect(markdown).toContainText('Desktop refresh');
  await expect(markdown).toHaveAttribute('contenteditable', 'true');
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
  await dialog.getByRole('button', { name: '只读文件', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Preview' })).toBeVisible();
  const ticket = 'a'.repeat(64);
  await page.route('**/nodes/node-1/workspaces/workspace-1/preview-links', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ path: previewPath });
    await json(route, { ticket });
  });
  await page
    .context()
    .route('**/workspaces/workspace-1/markdown-preview/README.md?**', async (route) => {
      expect(new URL(route.request().url()).searchParams.get('__mar_preview')).toBe(ticket);
      await route.fulfill({ contentType: 'text/markdown', body: previewContent });
    });
  await openPreview.focus();
  const capabilities = Promise.withResolvers<void>();
  await page.context().route('**/api/nodes/node-1/workbench-capabilities', async (route) => {
    await capabilities.promise;
    await json(route, {
      manifest: {
        nodeGeneration: 'generation-1',
        directTransfer: { apiVersion: 3, transport: true, download: true, range: true }
      }
    });
  });
  const popupPromise = page.waitForEvent('popup');
  await page.keyboard.press('Control+Shift+v');
  const popup = await popupPromise;
  try {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(popup).toHaveURL(/markdownPreview=1/);
    await expect(popup.locator('.standalone-file-preview')).toBeVisible();
    await expect(popup.locator('.standalone-file-preview')).toHaveCSS('color-scheme', 'light');
    await expect(popup.getByRole('heading', { name: 'Preview' })).toBeVisible({ timeout: 2_500 });
  } finally {
    capabilities.resolve();
  }
  await expect(popup.locator('img[src="http://example.test/image.png"]')).toHaveCount(1);
  await expect(popup.locator('.markdown-mermaid svg')).toHaveCount(1);
  expect(relay().descriptors.at(-1)?.resource.path).toBe(previewPath);
  expect(legacyReads).toBe(0);
  const closed = popup.waitForEvent('close');
  await popup.keyboard.press('Escape').catch((error: unknown) => {
    if (!popup.isClosed()) throw error;
  });
  await closed;
});
test('Refreshing Files upgrades a plain directory to a Git Workspace', async ({ page }) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'DIRECTORY');
  const initialWatchTopics: Record<string, unknown>[] = [];
  let gitInitialized = false;
  let fileReads = 0;
  await page.route(/\/api\/workspaces\/workspace-1\/watch$/, async (route) => {
    const request = JSON.parse(route.request().postData() ?? '{}') as {
      readonly mode?: string;
      readonly topics?: Record<string, unknown>;
    };
    if (request.mode === 'initial') initialWatchTopics.push(request.topics ?? {});
    await fulfillMockWorkspaceWatch(
      page,
      route,
      {
        id: 'session-1',
        workspaceId: 'workspace-1'
      },
      request.topics?.changes === true ? 'GIT_WORKSPACE' : 'DIRECTORY'
    );
  });
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) => {
    fileReads += 1;
    return json(route, {
      files: {
        entries: [{ path: 'README.md', name: 'README.md', kind: 'FILE', size: 12, modifiedAt: 1 }],
        nextCursor: null,
        truncated: false
      },
      workspace: {
        id: 'workspace-1',
        path: '/project',
        kind: gitInitialized ? 'GIT_WORKSPACE' : 'DIRECTORY',
        gitSummary: gitInitialized
          ? {
              commonDir: '.git',
              head: '',
              branch: 'main',
              dirty: true,
              snapshot: 'README.md'
            }
          : undefined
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

  await expect(page.getByRole('tab', { name: 'Git 变更' })).toHaveCount(0);
  await expect.poll(() => initialWatchTopics.length).toBeGreaterThanOrEqual(1);
  expect(initialWatchTopics[0]).not.toHaveProperty('changes');
  gitInitialized = true;
  await page.getByRole('button', { name: '刷新文件', exact: true }).click();

  await expect(page.getByRole('tab', { name: 'Git 变更' })).toBeVisible();
  const branchTag = page.locator('.session-heading-meta .workspace-branch-tag');
  await expect(branchTag.getByRole('img', { name: 'Git' })).toBeVisible();
  await expect(branchTag).toHaveText('main');
  await expect.poll(() => initialWatchTopics.length).toBe(2);
  expect(initialWatchTopics.at(-1)).toMatchObject({ changes: true });

  const fileReadsBeforeRefresh = fileReads;
  await page.getByRole('button', { name: '刷新文件', exact: true }).click();
  await expect.poll(() => fileReads).toBe(fileReadsBeforeRefresh + 1);
  await page.waitForTimeout(200);
  expect(fileReads).toBe(fileReadsBeforeRefresh + 1);
  expect(initialWatchTopics).toHaveLength(2);
});
test('Git Workspace downgrades clear Inspector state and reject stale Changes responses', async ({
  page
}) => {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.unroute(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/);
  await page.unroute(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/);
  const initialWatchTopics: Record<string, unknown>[] = [];
  let workspaceKind: 'DIRECTORY' | 'GIT_WORKSPACE' = 'GIT_WORKSPACE';
  let gitBranch = 'stale/branch';
  let changesReads = 0;
  let releaseOldChanges: (() => void) | undefined;
  let releaseFreshChanges: (() => void) | undefined;
  await page.route(/\/api\/workspaces\/workspace-1\/git\/fetch(?:\?.*)?$/, (route) =>
    json(route, { fetchFailed: false, updated: false })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/watch$/, async (route) => {
    const request = JSON.parse(route.request().postData() ?? '{}') as {
      readonly mode?: string;
      readonly topics?: Record<string, unknown>;
      readonly watchId?: string;
    };
    if (request.mode === 'initial') initialWatchTopics.push(request.topics ?? {});
    await fulfillMockWorkspaceWatch(
      page,
      route,
      {
        id: 'session-1',
        workspaceId: 'workspace-1'
      },
      workspaceKind,
      undefined,
      request.topics?.changes === true
        ? {
            branch: gitBranch,
            changes: [
              {
                path: gitBranch === 'fresh/main' ? 'fresh.txt' : 'stale.txt',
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
                branch: gitBranch,
                changes: [
                  {
                    path: gitBranch === 'fresh/main' ? 'fresh.txt' : 'stale.txt',
                    state: 'UNTRACKED',
                    change: 'ADDED',
                    diffAvailable: false
                  }
                ]
              }
            ]
          }
        : undefined
    );
  });
  await page.route(/\/api\/workspaces\/workspace-1\/files(?:\?.*)?$/, (route) =>
    json(route, {
      files: {
        entries: [{ path: 'README.md', name: 'README.md', kind: 'FILE', size: 12, modifiedAt: 1 }],
        nextCursor: null,
        truncated: false
      },
      workspace: {
        id: 'workspace-1',
        path: '/project',
        kind: workspaceKind,
        gitSummary:
          workspaceKind === 'GIT_WORKSPACE'
            ? {
                commonDir: '.git',
                head: '',
                branch: gitBranch,
                dirty: true,
                snapshot: 'README.md'
              }
            : null
      }
    })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, async (route) => {
    changesReads += 1;
    if (changesReads === 2)
      await new Promise<void>((resolve) => {
        releaseOldChanges = resolve;
      });
    if (changesReads === 3)
      await new Promise<void>((resolve) => {
        releaseFreshChanges = resolve;
      });
    const path = changesReads === 1 ? 'stale.txt' : changesReads === 2 ? 'late.txt' : 'fresh.txt';
    return json(route, {
      branch: changesReads < 3 ? 'stale/branch' : 'fresh/main',
      changes: [
        {
          path,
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
          branch: changesReads < 3 ? 'stale/branch' : 'fresh/main',
          changes: [
            {
              path,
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

  await expect(page.getByRole('tab', { name: 'Git 变更' })).toBeVisible();
  await page.getByRole('tab', { name: 'Git 变更' }).click();
  await expect(page.getByText('stale.txt', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '刷新 Git 变更', exact: true }).click();
  await expect.poll(() => releaseOldChanges !== undefined).toBe(true);
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  workspaceKind = 'DIRECTORY';
  await page.getByRole('button', { name: '刷新文件', exact: true }).click();

  await expect(page.getByRole('tab', { name: 'Git 变更' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '文件', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await expect(page.locator('.session-heading-meta .workspace-branch-tag')).toHaveCount(0);
  await expect.poll(() => initialWatchTopics.length).toBeGreaterThanOrEqual(2);
  expect(initialWatchTopics.at(-1)).not.toHaveProperty('changes');

  releaseOldChanges?.();
  await page.waitForTimeout(300);
  await expect(page.getByText('stale.txt', { exact: true })).toHaveCount(0);
  await expect(page.getByText('late.txt', { exact: true })).toHaveCount(0);
  await expect(page.locator('.session-heading-meta .workspace-branch-tag')).toHaveCount(0);

  workspaceKind = 'GIT_WORKSPACE';
  gitBranch = 'fresh/main';
  await page.getByRole('button', { name: '刷新文件', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Git 变更' })).toBeVisible();
  await expect(page.locator('.session-heading-meta .workspace-branch-tag')).toHaveText(
    'fresh/main'
  );
  await page.getByRole('tab', { name: 'Git 变更' }).click();
  await expect.poll(() => releaseFreshChanges !== undefined).toBe(true);
  await expect(page.getByText('stale.txt', { exact: true })).toHaveCount(0);
  await expect(page.getByText('late.txt', { exact: true })).toHaveCount(0);
  releaseFreshChanges?.();
  await expect(page.getByText('fresh.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('stale.txt', { exact: true })).toHaveCount(0);
});
