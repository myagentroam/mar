import { grantClipboardPermissions, readCopiedText } from './support/clipboard.js';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/inspector-read-state.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

test('Files keeps the existing tree interactive during refresh', async ({ page }) => {
  let finishRefresh!: () => void;
  const pendingRefresh = new Promise<void>((resolve) => (finishRefresh = resolve));
  const entry = (path: string, kind: 'DIRECTORY' | 'FILE') => ({
    path,
    name: path.split('/').at(-1),
    kind,
    size: null
  });
  await page.route('**/api/fixture/files?*', async (route) => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === '.') await pendingRefresh;
    const entries =
      path === '.'
        ? [
            entry('scripts', 'DIRECTORY'),
            entry('src', 'DIRECTORY'),
            entry('README.md', 'FILE'),
            entry('updated.md', 'FILE')
          ]
        : path === 'scripts'
          ? [entry('scripts/build.ts', 'FILE')]
          : [entry('src/existing.ts', 'FILE')];
    await route.fulfill({ json: { entries, nextCursor: null } });
  });

  try {
    await page.goto(`${fixture.url}inspector-read-state.html?row-styles`);
    const panel = page.getByTestId('Files');
    const tree = panel.getByRole('tree');
    const refresh = panel.getByRole('button', { name: 'Refresh files', exact: true });
    const scripts = tree.getByRole('treeitem', { name: 'scripts', exact: true });
    const src = tree.getByRole('treeitem', { name: 'src', exact: true });
    const existing = tree.getByRole('treeitem', { name: 'README.md', exact: true });
    const build = tree.getByRole('treeitem', { name: 'scripts/build.ts', exact: true });

    await refresh.click();
    await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    await expect(existing).toBeEnabled();
    await existing.click();
    await expect(page.getByTestId('opened-workspace-file')).toHaveText('README.md');
    await scripts.click();
    await expect(build).toBeVisible();
    await src.focus();
    await src.press('Enter');
    await expect(src).toHaveAttribute('aria-expanded', 'false');

    finishRefresh();
    await expect(refresh).toBeEnabled();
    await expect(tree.getByRole('treeitem', { name: 'updated.md', exact: true })).toBeVisible();
    await expect(build).toBeVisible();
    await expect(src).toHaveAttribute('aria-expanded', 'false');
  } finally {
    finishRefresh();
  }
});

test('Files replaces cached entries in a directory reopened during refresh', async ({ page }) => {
  const rootRead = Promise.withResolvers<void>();
  await page.route('**/api/fixture/files?*', async (route) => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === '.') await rootRead.promise;
    await route.fulfill({
      json: {
        entries:
          path === '.'
            ? [{ path: 'src', name: 'src', kind: 'DIRECTORY', size: null }]
            : [{ path: 'src/new.ts', name: 'new.ts', kind: 'FILE', size: null }],
        nextCursor: null
      }
    });
  });

  try {
    await page.goto(`${fixture.url}inspector-read-state.html?row-styles`);
    const panel = page.getByTestId('Files');
    const src = panel.getByRole('treeitem', { name: 'src', exact: true });
    const oldFile = panel.getByRole('treeitem', { name: 'src/existing.ts', exact: true });
    const refresh = panel.getByRole('button', { name: 'Refresh files', exact: true });
    await oldFile.click();
    await expect(page.getByTestId('opened-workspace-file')).toHaveText('src/existing.ts');
    await src.press('Enter');
    await expect(oldFile).toHaveCount(0);
    await refresh.click();
    await expect(refresh).toBeDisabled();
    await src.press('Enter');
    await expect(oldFile).toBeVisible();
    rootRead.resolve();
    await expect(refresh).toBeEnabled();
    await expect(panel.getByRole('treeitem', { name: 'src/new.ts', exact: true })).toBeVisible();
    await expect(oldFile).toHaveCount(0);
  } finally {
    rootRead.resolve();
  }
});

for (const { device, width, theme } of [
  { device: 'desktop', width: 1440, theme: 'daylight' },
  { device: 'mobile', width: 390, theme: 'dark' }
]) {
  test.describe(`Git Changes ${device}`, () => {
    test.use({ hasTouch: device === 'mobile', viewport: { width, height: 844 } });

    test('keeps folder and file icons the same size', async ({ page }, testInfo) => {
      const changes = [
        { path: 'docs/README.md', state: 'UNSTAGED', change: 'MODIFIED', diffAvailable: true }
      ];
      await page.route('**/api/workspaces/*/changes?*', (route) =>
        route.fulfill({
          json: {
            changes,
            repositories: [
              { repositoryPath: '', source: 'ROOT', branch: 'main', status: 'DIRTY', changes }
            ]
          }
        })
      );
      await page.goto(`${fixture.url}inspector-read-state.html?theme=${theme}`);
      const panel = page.getByTestId('Git Changes');
      const folder = panel.getByRole('button', { name: 'docs', exact: true });
      const file = panel.getByRole('button', { name: /docs\/README\.md/u });
      await expect(folder).toHaveAttribute('aria-expanded', 'true');
      await expect(file.locator('svg')).toBeVisible();

      const iconSize = (icon: Locator) =>
        icon.evaluate((element) => {
          const { width, height } = element.getBoundingClientRect();
          return { width, height };
        });
      const folderIcon = folder.locator('svg').nth(1); // The first SVG is the disclosure arrow.
      const fileIconSize = await iconSize(file.locator('svg'));
      await panel.screenshot({ path: testInfo.outputPath(`git-change-icons-${device}.png`) });
      expect(await iconSize(folderIcon)).toEqual(fileIconSize);

      if (device === 'mobile') await folder.tap();
      else await folder.click();
      await expect(folder).toHaveAttribute('aria-expanded', 'false');
      await expect(file).toBeHidden();
      expect(await iconSize(folderIcon)).toEqual(fileIconSize);
    });
  });
}

test('Git History always compacts single-child folders in commit changes', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const compactPath = 'application-service/server-with-a-long-name/src/main';
  const path = `${compactPath}/nested/routes/v1/users.ts`;
  const renamed = { path, previousPath: 'legacy/users.ts', change: 'RENAMED' };
  let reads = 0;
  await page.route('**/api/workspaces/*/git/commits/fixture-commit/files?*', (route) => {
    reads++;
    return route.fulfill({
      json: {
        files: [
          renamed,
          { path: `${compactPath}/nested/models/domain/user.ts`, change: 'ADDED' },
          { path: `${compactPath}/README.md`, change: 'MODIFIED' },
          { path: 'root.ts', change: 'DELETED' }
        ]
      }
    });
  });
  await page.goto(`${fixture.url}inspector-read-state.html`);
  const history = page.getByTestId('Commit files');
  const commit = history.getByRole('button', { name: /^Update workspace files/u });
  await expect(commit).toHaveAttribute('aria-expanded', 'false');
  await commit.click();
  await expect(commit).toHaveAttribute('aria-expanded', 'true');
  const compact = history.getByRole('button', { name: compactPath, exact: true });
  const nested = history.getByRole('button', { name: 'nested', exact: true });
  const routes = history.getByRole('button', { name: 'routes/v1', exact: true });
  const userFile = history.getByRole('button', { name: /users\.ts$/u });
  await expect(compact).toHaveAttribute('aria-expanded', 'false');
  await expect(history.getByRole('button', { name: /root\.ts$/u })).toBeVisible();
  await expect(nested).toHaveCount(0);
  await compact.click();
  await expect(history.getByRole('button', { name: /README\.md$/u })).toBeVisible();
  await expect(nested).toHaveAttribute('aria-expanded', 'false');
  await nested.click();
  await expect(history.getByRole('button', { name: 'models/domain', exact: true })).toBeVisible();
  await expect(routes).toHaveAttribute('aria-expanded', 'false');
  await routes.hover();
  await expect(page.getByRole('tooltip')).toHaveText(`${compactPath}/nested/routes/v1`);
  await routes.press('Enter');
  await expect(routes).toHaveAttribute('aria-expanded', 'true');
  await userFile.click({ modifiers: ['Control'] });
  await expect(page.getByTestId('opened-commit-file')).toHaveText(
    JSON.stringify({ hash: 'fixture-commit', file: renamed, external: true })
  );

  await compact.click();
  await expect(compact).toHaveAttribute('aria-expanded', 'false');
  await expect(userFile).toHaveCount(0);
  await compact.click();
  await expect(userFile).toBeVisible();
  expect(reads).toBe(1);
  await page.mouse.move(0, 0);
  await history
    .locator('.git-history')
    .screenshot({ path: testInfo.outputPath('compact-history.png') });
  await commit.press('Space');
  await expect(commit).toHaveAttribute('aria-expanded', 'false');
  await expect(compact).toHaveCount(0);
});

test.describe('Git History on touch', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 720 } });

  test('shows the full compact directory label without hover', async ({ page }, testInfo) => {
    const compactPath = 'application-service/voice-detection/src/main/java/organization/workspace';
    await page.route('**/api/workspaces/*/git/commits/fixture-commit/files?*', (route) =>
      route.fulfill({ json: { files: [{ path: `${compactPath}/App.java`, change: 'MODIFIED' }] } })
    );
    await page.goto(`${fixture.url}inspector-read-state.html`);
    const history = page.getByTestId('Commit files');
    await history.getByRole('button', { name: /^Update workspace files/u }).tap();
    const folder = history.getByRole('button', { name: compactPath, exact: true });
    const geometry = await folder.getByText(compactPath, { exact: true }).evaluate((label) => {
      const range = document.createRange();
      range.selectNodeContents(label);
      const lines = [...range.getClientRects()].filter(({ width }) => width > 0);
      const bounds = label.getBoundingClientRect();
      const lastSegment = [...label.childNodes].findLast((node) => node.textContent?.trim());
      range.selectNodeContents(lastSegment!);
      return {
        wrapped: new Set(lines.map(({ top }) => top)).size > 1,
        fits: lines.every(({ left, right }) => left >= bounds.left && right <= bounds.right),
        lastSegmentIntact: range.getClientRects().length === 1
      };
    });
    expect(geometry).toEqual({ wrapped: true, fits: true, lastSegmentIntact: true });
    await folder.tap();
    await expect(folder).toHaveAttribute('aria-expanded', 'true');
    await expect(history.getByRole('button', { name: /App\.java$/u })).toBeVisible();
    await history
      .locator('.git-history')
      .screenshot({ path: testInfo.outputPath('compact-touch.png') });
  });
});

async function openCompactFolders(page: Page, waitForLoad?: Promise<void>) {
  await page.addInitScript(() => localStorage.setItem('mar.workspace-files.view-mode', 'compact'));
  await page.route('**/api/fixture/files?path=scripts', async (route) => {
    await waitForLoad;
    await route.fulfill({
      json: {
        entries: [{ path: 'scripts/tools', name: 'tools', kind: 'DIRECTORY', size: null }],
        nextCursor: null,
        descendantPages: [
          {
            path: 'scripts/tools',
            entries: [{ path: 'scripts/tools/run.ts', name: 'run.ts', kind: 'FILE', size: 10 }],
            nextCursor: null
          }
        ]
      }
    });
  });
  await page.goto(`${fixture.url}inspector-read-state.html?row-styles&theme=dark`);
  const panel = page.getByTestId('Files');
  await panel.locator('[data-file-path="scripts"] .tree-name').click();
  return panel;
}

test('Compact folders respect a later arrow toggle while the directory loads', async ({ page }) => {
  const load = Promise.withResolvers<void>();
  const panel = await openCompactFolders(page, load.promise);
  const row = panel.locator('[data-file-path="scripts"]');
  try {
    await row.locator('.tree-chevron').click();
    await expect(row).toHaveAttribute('aria-expanded', 'false');
    await row.locator('.tree-chevron').click();
    await expect(row).toHaveAttribute('aria-expanded', 'true');
  } finally {
    load.resolve();
  }
  await expect(panel.locator('[data-file-path="scripts/tools"]')).toHaveAccessibleName('scripts');
  await expect(panel.locator('[data-segment-path="scripts"]')).toHaveClass(/is-selected/u);
});

test('Compact folders select the expanded directory and keep the path menu in sync', async ({
  page
}) => {
  const panel = await openCompactFolders(page);
  const row = panel.locator('[data-file-path="scripts/tools"]');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(row.locator('[data-segment-path="scripts/tools"]')).toHaveClass(/is-selected/u);
  await expect(row).toHaveAccessibleName('scripts/tools');
  await expect(row.locator('..')).toHaveClass(/\bselected\b/u);
  await row.locator('[data-segment-path="scripts"]').click();
  await expect(row).toHaveAccessibleName('scripts');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(row.locator('[data-segment-path="scripts"]')).toHaveClass(/is-selected/u);
});

test('Files switches directory views without rereading the tree and remembers the choice', async ({
  page
}) => {
  await page.setViewportSize({ width: 375, height: 720 });
  await grantClipboardPermissions(page.context());
  const reads: string[] = [];
  await page.route('**/api/fixture/files?*', (route) => {
    reads.push(route.request().url());
    return route.fulfill({ json: { entries: [], nextCursor: null } });
  });
  const url = `${fixture.url}inspector-read-state.html?compact-folders`;
  await page.goto(`${url}&theme=dark`);
  const panel = page.getByTestId('Files');
  const trigger = panel.getByRole('button', { name: 'File view' });
  const menu = page.getByRole('menu', { name: 'File view' });
  const treeOption = menu.getByRole('menuitemradio', { name: 'Directory tree' });
  const compactOption = menu.getByRole('menuitemradio', { name: 'Compact folders' });
  const source = panel.getByRole('treeitem', { name: 'src', exact: true });
  const nested = panel.getByRole('treeitem', { name: 'src/nested', exact: true });
  const selectedFile = panel.getByRole('treeitem', { name: 'src/nested/existing.ts' });
  await expect(source).toBeVisible();
  await expect(nested).toHaveText('nested');
  await expect(selectedFile).toHaveAttribute('aria-selected', 'true');

  await trigger.press('Enter');
  await expect(treeOption).toBeFocused();
  await expect(treeOption).toHaveAttribute('aria-checked', 'true');
  const darkSurface = await menu.evaluate((element) => getComputedStyle(element).backgroundColor);
  await treeOption.press('ArrowDown');
  await expect(compactOption).toBeFocused();
  await compactOption.press('Enter');
  await expect(trigger).toBeFocused();
  await expect(nested).toHaveText('src/nested');
  await expect(source).toHaveCount(0);
  await expect(selectedFile).toHaveAttribute('aria-selected', 'true');
  await nested.locator('..').getByRole('button', { name: 'More actions for nested' }).click();
  await page.getByRole('menuitem', { name: 'Copy relative path' }).click();
  await expect.poll(() => readCopiedText(page)).toBe('src/nested');

  await page.goto(`${url}&theme=daylight`);
  await expect(nested).toHaveText('src/nested');
  await trigger.click();
  await expect(compactOption).toHaveAttribute('aria-checked', 'true');
  await expect(menu).not.toHaveCSS('background-color', darkSurface);
  await treeOption.click();
  await expect(source).toBeVisible();
  await expect(nested).toHaveText('nested');
  await expect(selectedFile).toHaveAttribute('aria-selected', 'true');
  expect(reads).toEqual([]);
});

async function expectStatusToScrollWithRows(status: Locator, firstRow: Locator) {
  await expect(status).toBeVisible();
  const rowTop = (await firstRow.boundingBox())!.y;
  const statusBefore = (await status.boundingBox())!;
  expect(statusBefore.y + statusBefore.height).toBeLessThanOrEqual(rowTop);
  await firstRow.evaluate((row) => {
    let scroll = row.parentElement;
    while (scroll && getComputedStyle(scroll).overflowY !== 'auto') scroll = scroll.parentElement;
    if (!scroll) throw new Error('Missing list scroll container');
    scroll.scrollTop = 110;
  });
  await expect.poll(async () => (await status.boundingBox())?.y).toBeCloseTo(statusBefore.y - 110);
}

function textContrast(locator: Locator) {
  return locator.evaluate((element) => {
    const backgrounds: string[] = [];
    for (let layer: Element | null = element; layer; layer = layer.parentElement) {
      backgrounds.unshift(getComputedStyle(layer).backgroundColor);
    }
    const canvas = document.createElement('canvas').getContext('2d')!;
    const luminance = (layers: string[]) => {
      canvas.clearRect(0, 0, 1, 1);
      for (const color of layers) {
        canvas.fillStyle = color;
        canvas.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
      const linear = (channel: number) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(r!) + 0.7152 * linear(g!) + 0.0722 * linear(b!);
    };
    const bg = luminance(backgrounds);
    const fg = luminance([...backgrounds, getComputedStyle(element).color]);
    return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
  });
}

for (const theme of ['daylight', 'dark']) {
  test(`Inspector result rows share visible hover and keyboard focus in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 880 });
    const changes = [
      { path: 'scripts/release-uat.mjs', change: 'MODIFIED' },
      { path: 'src/inspector.ts', change: 'ADDED' },
      { path: 'src/old-panel.ts', change: 'DELETED' }
    ].map((file) => ({ ...file, state: 'UNSTAGED', diffAvailable: true }));
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/content/search')) {
        return route.fulfill({
          json: {
            search: {
              truncated: true,
              matches: [
                'const workspace = resolve(root);',
                'await git(workspace, args);',
                'const status = await readStatus(workspace);',
                'return workspace;',
                'await publishWorkspace(workspace);',
                'await refresh(workspace);'
              ].map((preview, index) => ({
                path: changes[0]!.path,
                line: 37 + index * 7,
                column: 1,
                preview
              }))
            }
          }
        });
      }
      if (path.endsWith('/changes')) {
        return route.fulfill({
          json: {
            changes,
            repositories: [
              {
                repositoryPath: '',
                repositoryName: 'my-agent-roam',
                source: 'ROOT',
                current: true,
                branch: 'develop',
                status: 'DIRTY',
                changes
              }
            ]
          }
        });
      }
      if (path.endsWith('/git/history')) {
        return route.fulfill({
          json: {
            commits: [
              'Unify inspector row states',
              'Align search results',
              'Improve file preview'
            ].map((subject, index) => ({
              subject,
              hash: `commit-${index}`,
              parents: index < 2 ? [`commit-${index + 1}`] : [],
              authorName: 'Developer',
              authorEmail: 'dev@example.test',
              committedAt: Date.UTC(2026, 6, 10, 14, 32 - index * 5),
              refs: index === 0 ? ['develop'] : []
            })),
            nextCursor: null
          }
        });
      }
      if (path.includes('/git/commits/') && path.endsWith('/files')) {
        return route.fulfill({ json: { files: changes } });
      }
      return route.fulfill({ json: { refs: [] } });
    });
    await page.goto(
      `${fixture.url}inspector-read-state.html?theme=${theme}&locale=zh-CN&row-styles`
    );
    const search = page.getByTestId('Search');
    const input = search.getByRole('textbox');
    await input.fill('workspace');
    await input.press('Enter');
    const searchRow = search.locator('.content-search-results button').first();
    const match = searchRow.locator('mark');
    await expect(match).toHaveText('workspace');
    await expect(match).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(match).toHaveCSS('text-decoration-line', 'underline');

    const files = page.getByTestId('Files');
    const file = files.locator('[data-file-path="src/existing.ts"]');
    const gitChanges = page.getByTestId('Git Changes');
    await gitChanges.getByRole('button', { name: '显示方式', exact: true }).click();
    await page.getByRole('menuitemradio', { name: '平铺列表', exact: true }).click();
    const change = gitChanges.getByRole('button', { name: /scripts\/release-uat\.mjs/u });
    const history = page.getByTestId('Git History');
    const commit = history.locator('.history-commit-row').first();
    await commit.click();
    const directory = history.getByRole('button', { name: 'scripts', exact: true });
    await directory.click();
    const historyFile = history.getByRole('button', { name: /release-uat\.mjs/ });
    const rows = [
      { panel: files, name: 'files', row: file.locator('..'), target: file, text: ['.tree-name'] },
      {
        panel: search,
        name: 'search',
        row: searchRow,
        target: searchRow,
        text: ['.content-search-file', '.content-search-directory', 'small', 'code', 'mark']
      },
      {
        panel: gitChanges,
        name: 'git-changes',
        row: change.locator('..'),
        target: change,
        text: ['.change-file-name', '.change-directory', '.mar-file-change-status']
      },
      {
        panel: history,
        name: 'git-history',
        row: commit.locator('..'),
        target: commit,
        text: ['.history-subject', 'small', '.history-ref']
      },
      {
        row: historyFile,
        target: historyFile,
        text: ['.history-file-path', '.history-file-status']
      }
    ];
    const hover = theme === 'daylight' ? 'rgb(232, 241, 255)' : 'rgb(46, 46, 46)';
    for (const { panel, name, row, target, text } of rows) {
      for (const selector of text) {
        expect(await textContrast(row.locator(selector).first()), selector).toBeGreaterThanOrEqual(
          4.5
        );
      }
      await target.hover();
      await expect(row).toHaveCSS('background-color', hover);
      if (panel) await panel.screenshot({ path: testInfo.outputPath(`${name}.png`) });
      for (const selector of text) {
        expect(await textContrast(row.locator(selector).first()), selector).toBeGreaterThanOrEqual(
          4.5
        );
      }
      await page.mouse.move(0, 0);
      await page.keyboard.press('Tab');
      await target.focus();
      await expect(target).toHaveCSS('outline-style', 'solid');
      await expect(target).toHaveCSS('outline-width', '2px');
      await target.blur();
    }

    const customHover = theme === 'daylight' ? '#d6d6d6' : '#444444';
    const matchColors = theme === 'daylight' ? ['#261900', '#ffd386'] : ['#fff4dc', '#653700'];
    await page.locator('html').evaluate(
      (root, { customHover, matchColors }) => {
        root.style.setProperty('--mar-ui-fill-row-hover', customHover);
        root.style.setProperty('--mar-ui-color-warning-bg', matchColors[0]!);
        root.style.setProperty('--mar-ui-color-warning-text', matchColors[1]!);
      },
      { customHover, matchColors }
    );
    for (const { row, target } of rows) {
      await target.hover();
      await expect(row).toHaveCSS(
        'background-color',
        theme === 'daylight' ? 'rgb(214, 214, 214)' : 'rgb(68, 68, 68)'
      );
    }
    await searchRow.hover();
    expect(await textContrast(match)).toBeGreaterThanOrEqual(4.5);
  });
}

for (const width of [1280, 390]) {
  const theme = width < 768 ? 'daylight' : 'dark';
  test(`Inspector feedback scrolls with the content it describes at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 860 });
    const changes = Array.from({ length: 205 }, (_, index) => ({
      path: `file-${index}.ts`,
      state: 'UNSTAGED',
      change: 'MODIFIED',
      diffAvailable: true
    }));
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/changes'))
        return route.fulfill({
          json: {
            changes,
            repositories: [
              {
                repositoryPath: '',
                repositoryName: 'root',
                source: 'ROOT',
                status: 'DIRTY',
                changes
              }
            ]
          }
        });
      if (path.endsWith('/git/fetch'))
        return route.fulfill({ json: { fetchFailed: true, updated: false } });
      if (path.endsWith('/git/history'))
        return route.fulfill({
          json: {
            commits: changes.slice(0, 60).map(({ path }, index) => ({
              hash: `commit-${index}`,
              subject: path,
              parents: [],
              authorName: 'Developer',
              authorEmail: 'dev@example.test',
              committedAt: 1,
              refs: []
            })),
            nextCursor: null
          }
        });
      if (path.endsWith('/content/search'))
        return route.fulfill({
          json: {
            search: {
              matches: changes.slice(0, 60).map(({ path }) => ({
                path,
                line: 1,
                column: 1,
                preview: 'workspace'
              })),
              truncated: true
            }
          }
        });
      return route.fulfill({ json: { refs: [] } });
    });
    await page.goto(`${fixture.url}inspector-read-state.html?theme=${theme}&scroll-feedback`);

    const gitChanges = page.getByTestId('Git Changes');
    const changeRow = gitChanges.locator('.change-entry').first();
    const changeWarning = gitChanges.getByRole('alert');
    await expectStatusToScrollWithRows(changeWarning, changeRow);
    await page.getByRole('button', { name: 'Load Git Changes Watch' }).click();
    const changeScroller = gitChanges.locator('.current-changes');
    await changeScroller.evaluate((element) => (element.scrollTop = 0));
    await expectStatusToScrollWithRows(gitChanges.locator('.changes-read-state'), changeRow);
    await expect(gitChanges.locator('.change-entry')).toHaveCount(100);
    for (const count of [200, 205]) {
      await changeScroller.evaluate((element) => (element.scrollTop = element.scrollHeight));
      await expect(gitChanges.locator('.change-entry')).toHaveCount(count);
    }

    const history = page.getByTestId('Git History');
    await expectStatusToScrollWithRows(
      history.getByRole('alert'),
      history.locator('.history-commit-row').first()
    );

    const search = page.getByTestId('Search');
    const searchWarning = search.getByRole('alert');
    await expect(searchWarning).toHaveText('Results are incomplete. Narrow the search scope.');
    await expect(searchWarning).toHaveAttribute('data-type', 'warning');
    const warningBounds = (await searchWarning.boundingBox())!;
    const inputBounds = (await search.locator('.mar-ui-input').boundingBox())!;
    const listBounds = (await search
      .getByRole('list', { name: 'Content search results' })
      .boundingBox())!;
    const firstSearchRow = search.locator('.content-search-results button').first();
    expect(warningBounds.x).toBeCloseTo(inputBounds.x);
    expect(warningBounds.x).toBeCloseTo(listBounds.x);
    expect(warningBounds.width).toBeCloseTo(listBounds.width);
    const gutters = await firstSearchRow.evaluate((row) => {
      const scrollport = row.closest('.content-search-body')!;
      const x = scrollport.getBoundingClientRect().left;
      const bounds = row.getBoundingClientRect();
      return { left: bounds.left - x, right: x + scrollport.clientWidth - bounds.right };
    });
    expect(gutters.left).toBeGreaterThanOrEqual(6);
    expect(gutters.right).toBeCloseTo(gutters.left);
    await expectStatusToScrollWithRows(searchWarning, firstSearchRow);

    await page.getByRole('button', { name: 'Fail Files Watch' }).click();
    const files = page.getByTestId('Files');
    const retry = files.locator('.files-read-retry');
    const handledDragEvents = await retry.evaluate((element) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['data'], 'notes.txt'));
      return ['dragenter', 'dragover', 'drop'].filter((type) => {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
        element.dispatchEvent(event);
        return event.defaultPrevented;
      });
    });
    expect(handledDragEvents).toEqual([]);
    await expectStatusToScrollWithRows(retry, files.getByRole('treeitem').first());
    await files.scrollIntoViewIfNeeded();
    await files.locator('.workspace-file-tree').evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(files.getByRole('treeitem', { name: 'file-59.ts' })).toBeInViewport();
  });

  test(`Directory navigation and refresh own separate feedback at ${width}px`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height: 860 });
    let request = Promise.withResolvers<void>();
    await page.route('**/api/workspace-directories?**', async (route) => {
      await request.promise;
      const subdirectory = route.request().url().includes('projects');
      return route.fulfill({
        json: {
          directory: {
            currentPath: subdirectory ? '/workspace/projects' : '/workspace',
            homePath: '/workspace',
            parentPath: subdirectory ? '/workspace' : null,
            browseRoots: ['/workspace'],
            selectable: true,
            entries: subdirectory
              ? []
              : [{ name: 'projects', path: '/workspace/projects', selectable: true }],
            truncated: false
          }
        }
      });
    });
    await page.route('**/workspaces/*/html-preview/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<iframe srcdoc="Preview"></iframe>' })
    );
    await page.goto(
      `${fixture.url}inspector-read-state.html?theme=${theme}&refresh-controls&empty-directory`
    );
    await page.getByRole('button', { name: 'Open directory picker' }).click();
    const dialog = page.getByRole('dialog');
    const pending = dialog.getByRole('progressbar');
    const refresh = dialog.getByRole('button', { name: 'Refresh directory' });
    await expect(pending).toBeVisible();
    await page.screenshot({
      path: info.outputPath('directory-loading.png'),
      animations: 'disabled'
    });
    request.resolve();
    await expect(refresh).toBeEnabled();
    request = Promise.withResolvers<void>();
    await dialog.getByRole('button', { name: 'Open projects' }).click();
    await expect(pending).toBeVisible();
    await expect(refresh).not.toHaveAttribute('aria-busy', 'true');
    await page.screenshot({
      path: info.outputPath('directory-navigating.png'),
      animations: 'disabled'
    });
    request.resolve();
    await expect(refresh).toBeEnabled();
    request = Promise.withResolvers<void>();
    await refresh.click();
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    await expect(pending).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath('directory-refreshing.png'),
      animations: 'disabled'
    });
    request.resolve();
    await expect(refresh).toBeEnabled();
  });

  test(`Share records distinguish first read, failure and empty at ${width}px`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height: 860 });
    const first = Promise.withResolvers<void>();
    const retry = Promise.withResolvers<void>();
    const recovery = Promise.withResolvers<void>();
    let reads = 0;
    await page.route('**/api/agent-sessions/session/shares?**', async (route) => {
      if (++reads === 1) {
        await first.promise;
        return route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } });
      }
      if (reads === 2) {
        await retry.promise;
        return route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } });
      }
      await recovery.promise;
      return route.fulfill({ json: { shares: [] } });
    });
    await page.goto(`${fixture.url}inspector-read-state.html?theme=${theme}&refresh-controls`);
    await page.getByRole('button', { name: 'Open share dialog' }).click();
    const dialog = page.getByRole('dialog');
    const empty = dialog.getByText('No shared links yet.');
    const progress = dialog.getByRole('progressbar');
    await expect(progress).toBeVisible();
    await expect(empty).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('share-loading.png'), animations: 'disabled' });
    first.resolve();
    const retryButton = dialog.getByRole('button', { name: /Retry/ });
    await expect(retryButton).toBeVisible();
    await expect(empty).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('share-failed.png'), animations: 'disabled' });
    await retryButton.focus();
    await retryButton.click();
    const busyRetry = dialog.getByRole('button', { name: /^Loading…?$/ });
    await expect(busyRetry).toBeFocused();
    await expect(busyRetry).toHaveAttribute('aria-busy', 'true');
    await expect(busyRetry.locator('.mar-read-loading-indicator')).toBeVisible();
    await expect(progress).toHaveCount(0);
    await page.keyboard.press('Enter');
    expect(reads).toBe(2);
    await page.screenshot({ path: info.outputPath('share-retrying.png'), animations: 'disabled' });
    retry.resolve();
    await expect(retryButton).toBeFocused();
    await retryButton.click();
    recovery.resolve();
    await expect(empty).toBeVisible();
    await page.screenshot({ path: info.outputPath('share-empty.png'), animations: 'disabled' });
  });
}

test('Share record retry keeps the region typography when a record is already visible', async ({
  page
}) => {
  await page.route('**/api/agent-sessions/session/shares?**', (route) =>
    route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } })
  );
  await page.route('**/api/agent-sessions/session/shares', (route) =>
    route.fulfill({
      json: {
        share: {
          id: 'share',
          sessionId: 'session',
          nodeId: 'node',
          workspaceId: 'workspace',
          createdAt: Date.now(),
          expiresAt: null
        },
        password: '123456'
      }
    })
  );
  await page.goto(`${fixture.url}inspector-read-state.html?theme=daylight&refresh-controls`);
  await page.getByRole('button', { name: 'Open share dialog' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: /Retry/ })).toBeVisible();
  await dialog.getByRole('button', { name: 'Create share' }).click();
  await expect(dialog.getByRole('link').filter({ hasText: '/share/share' })).toBeVisible();
  const region = dialog.locator('.mar-region-status');
  const retry = region.getByRole('button', { name: /Retry/ });
  await expect(retry).toHaveCSS(
    'font-size',
    await region.evaluate((element) => getComputedStyle(element).fontSize)
  );
  await expect(retry).toHaveCSS('border-top-width', '0px');
});

async function expectReadableState(button: Locator) {
  await expect(button).toBeVisible();
  const layout = await button.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.fontSize = 'var(--mar-font-size-meta)';
    element.parentElement!.append(probe);
    const metaSize = getComputedStyle(probe).fontSize;
    probe.remove();
    const range = document.createRange();
    // Measure text rather than the rotating SVG's transformed square bounds.
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.textContent?.trim() && !node.parentElement?.closest('svg')
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT
    });
    const first = walker.nextNode()!;
    let last = first;
    while (walker.nextNode()) last = walker.currentNode;
    range.setStart(first, 0);
    range.setEnd(last, last.textContent!.length);
    const text = range.getBoundingClientRect();
    const button = element.getBoundingClientRect();
    return {
      fontSize: getComputedStyle(element).fontSize,
      metaSize,
      left: text.left - button.left,
      right: button.right - text.right,
      textWidth: text.width
    };
  });
  expect(layout.fontSize).toBe(layout.metaSize);
  expect(layout.textWidth).toBeGreaterThan(0);
  expect(layout.left).toBeGreaterThanOrEqual(-1);
  expect(layout.right).toBeGreaterThanOrEqual(-1);
  await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await button.hover();
  await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
}

for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`Settings, directory and HTML refresh actions recover: ${theme} ${width}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      let pending: Promise<void> | undefined;
      let release: (() => void) | undefined;
      let failed = false;
      await page.route('**/api/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        await pending;
        if (!failed && path.includes('/html-preview/'))
          return route.fulfill({
            contentType: 'text/html',
            body: '<iframe sandbox="allow-scripts" src="/fixture-preview.html"></iframe>'
          });
        await route.fulfill({
          status: failed ? 503 : 200,
          json: failed
            ? { error: 'REFRESH_FAILED' }
            : path.endsWith('/sessions')
              ? { sessions: [] }
              : path.endsWith('/workspace-directories')
                ? {
                    directory: {
                      currentPath: '/workspace',
                      homePath: '/workspace',
                      parentPath: null,
                      browseRoots: ['/workspace'],
                      selectable: true,
                      entries: [],
                      truncated: false
                    }
                  }
                : { url: new URL('/fixture-preview.html', fixture.url).href }
        });
      });
      await page.route('**/fixture-preview.html', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<p>Preview</p>' })
      );
      await page.goto(`${fixture.url}inspector-read-state.html?theme=${theme}&refresh-controls`);
      for (const action of [
        { panel: 'sign-in-refresh', selector: '.admin-sessions-heading button' },
        { panel: 'directory-refresh', selector: '.workspace-picker-toolbar-actions button' },
        { panel: 'html-refresh', selector: '.html-browser-actions button[aria-label="Reload"]' }
      ]) {
        const panel = page.getByTestId(action.panel);
        const directoryPicker = action.panel === 'directory-refresh';
        const htmlPreview = action.panel === 'html-refresh';
        if (directoryPicker)
          await panel.getByRole('button', { name: 'Open directory picker' }).click();
        const refresh = panel.locator(action.selector).first();
        await expect(refresh).toBeEnabled();
        await expect(refresh.locator('[data-mar-icon="refresh"]')).toBeVisible();
        for (failed of [false, true, false]) {
          pending = new Promise<void>((resolve) => (release = resolve));
          try {
            await refresh.click();
            const loading = refresh.locator('[data-mar-icon="loading-action"]');
            await expect(loading).toBeVisible();
            await expect(refresh).toBeDisabled();
            await expect(refresh).toHaveAttribute('aria-busy', 'true');
            await expect(refresh.locator('svg')).toHaveCount(1);
            await expect(refresh.locator('[data-mar-icon="refresh"]')).toHaveCount(0);
            if (htmlPreview && failed) {
              await expect(
                panel
                  .frameLocator('iframe:not([inert])')
                  .frameLocator('iframe')
                  .getByText('Preview', { exact: true })
              ).toBeVisible();
            }
          } finally {
            release?.();
          }
          await expect(refresh).toBeEnabled();
          await expect(refresh).not.toHaveAttribute('aria-busy', 'true');
          await expect(refresh.locator('[data-mar-icon="refresh"]')).toBeVisible();
          await expect(refresh.locator('[data-mar-icon="loading-action"]')).toHaveCount(0);
          if (htmlPreview && failed) {
            await expect(panel.getByRole('alert')).toBeVisible();
            await expect(panel.locator('iframe')).toHaveCount(0);
          } else if (htmlPreview) {
            await expect(
              panel
                .frameLocator('iframe:not([inert])')
                .frameLocator('iframe')
                .getByText('Preview', { exact: true })
            ).toBeVisible();
            await expect(panel.getByRole('alert')).toHaveCount(0);
          }
          pending = undefined;
        }
        if (directoryPicker) {
          const dialog = page.getByRole('dialog', { name: 'Register Workspace' });
          await dialog.screenshot({
            path: testInfo.outputPath(`directory-refresh-${theme}-${width}.png`),
            animations: 'disabled'
          });
          await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        }
      }
      await page.locator('.refresh-actions-fixture').screenshot({
        path: testInfo.outputPath(`refresh-actions-${theme}-${width}.png`),
        animations: 'disabled'
      });
    });

    for (const action of [
      {
        panel: 'Git History',
        selector: '.history-refresh',
        path: '/git/history'
      },
      {
        panel: 'Files',
        selector: '.file-display-filter .directory-search-action',
        path: '/fixture/files'
      },
      {
        panel: 'Search',
        selector: '.content-search-toolbar .mar-ui-input .content-search-button',
        path: '/content/search'
      }
    ]) {
      test(`${action.panel} action replaces its icon while busy: ${theme} ${width}`, async ({
        page
      }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        let pending: Promise<void> | undefined;
        let release: (() => void) | undefined;
        let failed = false;
        await page.route('**/api/**', async (route) => {
          const path = new URL(route.request().url()).pathname;
          if (path.endsWith(action.path)) {
            await pending;
          }
          if (path.endsWith(action.path) && failed) {
            await route.fulfill({
              status: 503,
              json: { code: 'NODE_OFFLINE', message: 'Node offline' }
            });
            return;
          }
          await route.fulfill({
            json: path.endsWith('/fixture/files')
              ? { entries: [], nextCursor: null }
              : path.endsWith('/content/search')
                ? { search: { matches: [], truncated: false } }
                : path.endsWith('/git/history')
                  ? { commits: [], nextCursor: null }
                  : path.endsWith('/git/refs')
                    ? { refs: [] }
                    : path.endsWith('/git/fetch')
                      ? { fetchFailed: false }
                      : {}
          });
        });
        try {
          await page.goto(`${fixture.url}inspector-read-state.html?theme=${theme}`);
          const panel = page.getByTestId(action.panel);
          const button = panel.locator(action.selector).first();
          const glyph = button.locator('[data-mar-icon="refresh"]');
          await expect(button).toBeEnabled();
          await expect(glyph).toBeVisible();
          if (action.panel === 'Search') {
            await expect(panel.locator('.mar-ui-input [data-mar-icon="search"]')).toBeVisible();
            await panel.getByRole('textbox').fill('workspace');
            await expect(panel.locator('.file-search-empty')).toBeVisible();
          }
          if (action.panel === 'Git History')
            await expect(panel.locator('.mar-region-status')).toHaveText('No Git commit history.');
          for (failed of [false, true]) {
            pending = new Promise<void>((resolve) => {
              release = resolve;
            });
            if (action.panel === 'Search' && !failed)
              await panel.getByRole('textbox').press('Enter');
            else await button.click();
            await expect(button).toBeDisabled();
            await expect(button).toHaveAttribute('aria-busy', 'true');
            await expect(button.locator('svg')).toHaveCount(1);
            const spinner = button.locator('[data-mar-icon="loading-action"]');
            await expect(spinner).toBeVisible();
            await expect(spinner).not.toHaveCSS('animation-name', 'none');
            await expect(glyph).toHaveCount(0);
            if (!failed)
              await button.screenshot({ path: testInfo.outputPath('inspector-action-busy.png') });
            release!();
            await expect(button).toBeEnabled();
            await expect(button).not.toHaveAttribute('aria-busy', 'true');
            await expect(button.locator('[data-mar-icon="loading-action"]')).toHaveCount(0);
            await expect(glyph).toBeVisible();
          }
        } finally {
          release?.();
        }
      });
    }
  }
}

for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`Inspector read feedback keeps text, indentation and neutral actions: ${theme} ${width}`, async ({
      browser
    }, testInfo) => {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        hasTouch: width === 390,
        isMobile: width === 390
      });
      const page = await context.newPage();
      try {
        for (const locale of ['en-US', 'zh-CN']) {
          let recovering = false;
          let finish!: () => void;
          const recovery = new Promise<void>((resolve) => {
            finish = resolve;
          });
          await page.unrouteAll({ behavior: 'wait' });
          await page.route('**/api/**', async (route) => {
            if (!recovering) {
              await route.fulfill({
                status: 503,
                json: { code: 'NODE_OFFLINE', message: 'Node offline' }
              });
              return;
            }
            await recovery;
            const path = new URL(route.request().url()).pathname;
            const value = path.includes('/fixture/files')
              ? { entries: [], nextCursor: null }
              : path.endsWith('/content/search')
                ? { search: { matches: [], truncated: false } }
                : path.endsWith('/git/refs')
                  ? { refs: [] }
                  : path.endsWith('/git/history')
                    ? { commits: [], nextCursor: null }
                    : path.endsWith('/files')
                      ? { files: [] }
                      : {};
            await route.fulfill({ json: value });
          });
          await page.goto(
            `${fixture.url}inspector-read-state.html?theme=${theme}&locale=${locale}`
          );
          const files = page.getByTestId('Files');
          for (const [panel, toolbarSelector] of [
            [files, '.explorer-toolbar'],
            [page.getByTestId('Search'), '.content-search-toolbar']
          ] as const) {
            const toolbar = panel.locator(toolbarSelector);
            const input = await toolbar.locator('.mar-ui-input').boundingBox();
            const action = await toolbar.locator('button').last().boundingBox();
            const bounds = await toolbar.boundingBox();
            expect(input!.x - bounds!.x).toBeGreaterThanOrEqual(6);
            expect(bounds!.x + bounds!.width - action!.x - action!.width).toBeGreaterThanOrEqual(6);
            expect(bounds!.y + bounds!.height - input!.y - input!.height).toBeGreaterThanOrEqual(6);
            const refresh = toolbar.locator('.mar-ui-input .directory-search-action');
            await expect(refresh).toBeVisible();
            const initial = await refresh.boundingBox();
            await toolbar.getByRole('textbox').fill('workspace');
            await expect(toolbar.locator('.mar-ui-input__clear')).toBeVisible();
            expect(await refresh.boundingBox()).toEqual(initial);
            await toolbar.getByRole('textbox').focus();
            await expect(toolbar.getByRole('textbox')).toBeFocused();
          }
          const searchPanel = page.getByTestId('Search').locator('.content-search');
          const searchBounds = await searchPanel.boundingBox();
          const checkbox = await searchPanel.getByRole('checkbox').boundingBox();
          const searchInput = await searchPanel.locator('.mar-ui-input').boundingBox();
          expect(checkbox!.x - searchBounds!.x).toBeGreaterThanOrEqual(6);
          expect(searchInput!.y - searchBounds!.y).toBeGreaterThanOrEqual(6);
          expect(checkbox!.y).toBeGreaterThan(searchInput!.y + searchInput!.height);
          expect(Math.abs(checkbox!.x - searchInput!.x)).toBeLessThanOrEqual(1);
          const filesBounds = await files.locator('.file-explorer').boundingBox();
          const filter = files.locator('.file-display-filter input');
          const filterBounds = await filter.boundingBox();
          expect(filterBounds!.y - filesBounds!.y).toBeGreaterThanOrEqual(6);
          await filter.clear();
          const textBounds = await files.locator('.tree-name').evaluateAll((labels) =>
            labels.map((label) => {
              const range = document.createRange();
              range.selectNodeContents(label);
              const text = range.getBoundingClientRect();
              const labelBox = label.getBoundingClientRect();
              const row = label.closest('.file-tree-row-shell')!;
              const rowBox = row.getBoundingClientRect();
              const style = getComputedStyle(label);
              return {
                name: label.textContent,
                above: text.top - rowBox.top,
                below: rowBox.bottom - text.bottom,
                labelClipAbove: text.top - labelBox.top,
                labelClipBelow: labelBox.bottom - text.bottom,
                fontSize: Number.parseFloat(style.fontSize),
                lineHeight: Number.parseFloat(style.lineHeight),
                rowHeight: rowBox.height,
                expectedRowHeight: Number.parseFloat(
                  getComputedStyle(row).getPropertyValue('--file-tree-row-size')
                )
              };
            })
          );
          expect(textBounds.length).toBeGreaterThan(0);
          for (const bounds of textBounds) {
            expect(bounds.above, `${bounds.name}: glyph space above`).toBeGreaterThanOrEqual(1);
            expect(bounds.below, `${bounds.name}: glyph space below`).toBeGreaterThanOrEqual(1);
            // Range returns line boxes, not ink; allow only subpixel offset at the label clip.
            expect(
              bounds.labelClipAbove,
              `${bounds.name}: label clip above`
            ).toBeGreaterThanOrEqual(-0.5);
            expect(
              bounds.labelClipBelow,
              `${bounds.name}: label clip below`
            ).toBeGreaterThanOrEqual(-0.5);
            expect(bounds.lineHeight).toBeCloseTo(bounds.fontSize * 1.5, 2);
            expect(bounds.rowHeight).toBeCloseTo(bounds.expectedRowHeight, 2);
          }
          const rootRow = files.locator('[data-file-path="."]');
          await rootRow.click();
          await expect(rootRow).toHaveAttribute('aria-expanded', 'false');
          await rootRow.click();
          await expect(rootRow).toHaveAttribute('aria-expanded', 'true');
          await expect(rootRow).toHaveAttribute('aria-selected', 'true');
          const treeBounds = await files.locator('.workspace-file-tree').boundingBox();
          const selectionBounds = await files
            .locator('.file-tree-row-shell.selected')
            .boundingBox();
          expect(selectionBounds!.x - treeBounds!.x).toBeGreaterThanOrEqual(6);
          expect(
            treeBounds!.x + treeBounds!.width - selectionBounds!.x - selectionBounds!.width
          ).toBeGreaterThanOrEqual(6);
          expect(selectionBounds!.y - treeBounds!.y).toBeGreaterThanOrEqual(4);
          if (width >= 768) {
            const child = files.locator('[data-file-path="src/existing.ts"]');
            await child.hover();
            const hoverBounds = await child.locator('..').boundingBox();
            expect(hoverBounds!.x).toBe(selectionBounds!.x);
            expect(hoverBounds!.width).toBe(selectionBounds!.width);
          }
          await files.screenshot({ path: testInfo.outputPath(`files-toolbar-${locale}.png`) });
          await searchPanel.screenshot({
            path: testInfo.outputPath(`search-toolbar-${locale}.png`)
          });
          const nestedRetry = files.locator('.file-tree-load-more button').first();
          await expectReadableState(nestedRetry);
          const retries = files.locator('.file-tree-load-more button');
          for (const [index, path] of ['src/nested/existing.ts', 'src/existing.ts'].entries()) {
            const label = files.locator(`[data-file-path="${path}"] .tree-name`);
            const textLeft = await retries
              .nth(index)
              .locator('span')
              .evaluate((element) => {
                const range = document.createRange();
                range.selectNodeContents(element);
                return range.getBoundingClientRect().x;
              });
            expect(Math.abs(textLeft - (await label.boundingBox())!.x)).toBeLessThanOrEqual(1);
          }
          const search = page.getByTestId('Search').locator('button.watch-status');
          const changes = page.getByTestId('Git Changes').locator('.changes-read-state button');
          const history = page.getByTestId('Git History').locator('button.history-load-more');
          const commitFiles = page.getByTestId('Commit files');
          await commitFiles.locator('.history-commit-row').click();
          const commitRetry = commitFiles.locator('.history-files .mar-empty button');
          for (const button of [search, changes, history, commitRetry])
            await expectReadableState(button);
          await page.screenshot({
            path: testInfo.outputPath(`inspector-errors-${locale}.png`),
            fullPage: true
          });

          recovering = true;
          for (const button of [nestedRetry, search, changes, history, commitRetry]) {
            await button.click();
            await expect(button).toHaveAttribute('aria-busy', 'true');
            await expectReadableState(button);
            await expect(button.locator('[data-mar-icon="loading-action"]')).toBeVisible();
          }
          finish();
          for (const button of [search, changes, history, commitRetry])
            await expect(button).toHaveCount(0);
          await expect(retries).toHaveCount(1);
          await retries.click();
          await expect(retries).toHaveCount(0);

          await page.getByRole('button', { name: 'Fail Files Watch', exact: true }).click();
          const watchRetry = files.locator('button.files-read-retry');
          await expectReadableState(watchRetry);
          await watchRetry.click();
          await expect(watchRetry).toHaveCount(0);
          await page.getByRole('button', { name: 'Fail Files refresh', exact: true }).click();
          const refreshRetry = files.locator('button.files-read-retry');
          await expectReadableState(refreshRetry);
          await refreshRetry.click();
          await expect(refreshRetry).toHaveCount(0);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
          ).toBeLessThanOrEqual(1);
        }
      } finally {
        await context.close();
      }
    });
  }
}
