import { expect, test } from '@playwright/test';
import { fulfillMockWorkspaceWatch, json, mockConsoleApi } from './support/web-console-api.js';

for (const width of [1440, 390]) {
  test(`Aside tool panels keep compact spacing below their shared tabs (${width}px)`, async ({
    page
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    await mockConsoleApi(
      page,
      'MANAGED',
      ['history.read', 'turn.start'],
      [],
      'GIT_WORKSPACE',
      true,
      'IDLE',
      undefined,
      '0.11.69'
    );
    const changes = {
      branch: 'main',
      changes: [],
      repositories: [
        {
          repositoryPath: '',
          repositoryName: 'project',
          source: 'ROOT',
          current: true,
          branch: 'main',
          status: 'CLEAN',
          changes: []
        }
      ]
    };
    await page.route(/\/api\/workspaces\/workspace-1\/watch$/, (route) =>
      fulfillMockWorkspaceWatch(page, route, undefined, 'GIT_WORKSPACE', undefined, changes)
    );
    await page.route(/\/api\/workspaces\/workspace-1\/changes(?:\?.*)?$/, (route) =>
      json(route, changes)
    );
    await page.route(/\/api\/workspaces\/workspace-1\/git\/refs(?:\?.*)?$/, (route) =>
      json(route, { refs: [] })
    );
    await page.route(/\/api\/workspaces\/workspace-1\/git\/history(?:\?.*)?$/, (route) =>
      json(route, { commits: [], nextCursor: null })
    );
    await page.route(/\/api\/workspaces\/workspace-1\/git\/fetch(?:\?.*)?$/, (route) =>
      json(route, { fetchFailed: false, updated: false })
    );
    await page.goto('/console');
    await page.getByRole('button', { name: '进入控制台' }).click();
    await page
      .getByRole('button', { name: width < 768 ? '展开侧栏' : '工作', exact: true })
      .click();
    await page
      .locator('.workspace-tree')
      .getByRole('button', { name: /node-1/ })
      .click();
    await page.locator('.workspace-tree').getByRole('button', { name: 'project' }).click();
    const aside = page.locator('.workbench-aside');
    await expect(aside).toBeAttached();
    if (width < 768) {
      await expect(aside.locator('.workspace-file-tree')).toHaveCount(0);
      await page.getByRole('button', { name: '打开辅助工作面', exact: true }).click();
    }

    await expect(aside.locator('.workspace-search-panel')).toBeVisible();
    await expect(aside.locator('.file-explorer')).toHaveCount(0);
    for (const theme of ['daylight', 'dark']) {
      await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
      for (const [label, selector] of [
        ['文件', '.explorer-toolbar'],
        ['搜索', '.workspace-search-panel__mode .mar-segmented'],
        ['Git 变更', '.change-repository-heading'],
        ['Git 历史', '.history-toolbar']
      ] as const) {
        await aside.getByRole('tab', { name: label, exact: true }).click();
        const toolbar = aside.locator(selector).first();
        await expect(toolbar).toBeVisible();
        // The previous repository snapshot stays visible below the temporary read status.
        if (label === 'Git 变更') {
          await expect(toolbar.locator('.changes-refresh-button')).toBeEnabled();
          await expect(aside.locator('.changes-read-state')).toHaveCount(0);
        }
        await expect(aside.locator('.git-fetch-notice')).toHaveCount(0);
        const header = await aside.locator('.workbench-aside-header').boundingBox();
        const bounds = await toolbar.boundingBox();
        const gap = bounds!.y - (header!.y + header!.height);
        expect(gap, `${label}/${theme}`).toBeGreaterThanOrEqual(0);
        expect(gap, `${label}/${theme}`).toBeLessThanOrEqual(8);
        if (label === '搜索') {
          await expect(toolbar).toHaveCSS('height', width < 768 ? '32px' : '30px');
          const content = aside.locator('.content-search-toolbar');
          await expect(content).toBeVisible();
          const query = content.locator('input').first();
          if (theme === 'daylight') await query.fill('retained query');
          else await expect(query).toHaveValue('retained query');
          const contentGap = (await content.boundingBox())!.y - (bounds!.y + bounds!.height);
          expect(contentGap).toBeGreaterThanOrEqual(0);
          expect(contentGap).toBeLessThanOrEqual(8);
        }
        await aside.screenshot({ path: test.info().outputPath(`${label}-${theme}.png`) });
      }
    }
    expect(pageErrors).toEqual([]);
  });
}
