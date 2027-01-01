import { selectMobileMode } from './support/mobile-mode.js';
import { expect, test, type Locator } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import { makeConversationDirectoryPage } from './support/conversation-directory-fixture.js';

// @test-covers packages/web-core/src/view/workbench/WorkbenchNavigation.vue
// @test-covers packages/web-core/src/view/workbench/WorkbenchActivityCenter.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceTabs.vue

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture();
});
test.afterAll(async () => {
  await fixture?.close();
});

for (const theme of ['dark', 'daylight']) {
  for (const width of [1280, 390]) {
    test(`Main navigation keeps the current page highlighted on hover: ${theme}, ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}`);

      const rail = page.locator('.activity-rail');
      if (width < 768) {
        await selectMobileMode(page, 'Settings');
        await page.locator('.brand-menu-trigger').click();
        const current = page.getByRole('menuitemradio', { name: 'Settings' });
        await expect(current).toBeChecked();
        const selected = await current.evaluate((el) => getComputedStyle(el).backgroundColor);
        expect(selected).not.toBe('rgba(0, 0, 0, 0)');
        await current.hover();
        await expect(current).toHaveCSS('background-color', selected);
        await page.getByRole('menuitemradio', { name: 'Admin' }).hover();
        await expect(current).toHaveCSS('background-color', selected);
        await page.keyboard.press('Escape');
        await expect(page.locator('.brand-menu-trigger')).toBeFocused();
        return;
      }
      const work = rail.getByRole('button', { name: 'Work', exact: true });
      const chat = rail.getByRole('button', { name: 'Settings', exact: true });
      const colors = (button: Locator) =>
        button.evaluate((element) => {
          const { backgroundColor, color } = getComputedStyle(element);
          return { backgroundColor, color };
        });

      await page.mouse.move(width - 10, 790);
      await expect(work).toHaveAttribute('aria-current', 'page');
      const selected = await colors(work);
      const inactive = await colors(chat);
      const palette = await rail.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          primary: style.getPropertyValue('--mar-text-primary').trim(),
          focus: style.getPropertyValue('--mar-control-focus').trim(),
          selection: style.getPropertyValue('--mar-fill-selection').trim()
        };
      });
      expect(resolvedColorToHex(selected.color)).toBe(palette.primary);
      expect(resolvedColorToHex(selected.backgroundColor)).toBe(palette.selection);
      expect(selected.color).not.toBe(inactive.color);
      await expect(work).toHaveCSS('outline-style', 'none');

      await work.hover();
      expect(await colors(work)).toEqual(selected);

      await chat.hover();
      const hovered = await colors(chat);
      expect(hovered.backgroundColor).not.toBe(inactive.backgroundColor);
      expect(hovered.backgroundColor).not.toBe(selected.backgroundColor);
      expect(await colors(work)).toEqual(selected);

      await work.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(work).toBeFocused();
      await expect(work).toHaveCSS('outline-style', 'solid');
      const focus = await work.evaluate((element) => getComputedStyle(element).outlineColor);
      expect(resolvedColorToHex(focus)).toBe(palette.focus);
      expect(await colors(work)).toEqual(selected);
    });
  }

  test(`Workspace overflow keeps the current item distinct from focus and hover: ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&layout=boundary&theme=${theme}`
    );
    const trigger = page.getByRole('button', { name: 'All open workspaces', exact: true });
    await trigger.press('ArrowDown');
    const menu = page.getByRole('menu');
    const current = menu.getByRole('menuitem', { name: /^Workspace one\b/u });
    const next = menu.getByRole('menuitem', { name: /^Workspace two\b/u });
    const palette = await menu.evaluate((element) => {
      const style = getComputedStyle(element);
      const probe = document.createElement('div');
      probe.style.backgroundColor = 'var(--mar-ui-overlay-row-hover)';
      element.append(probe);
      const hover = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        selection: style.getPropertyValue('--mar-fill-selection').trim(),
        hover,
        surface: style.backgroundColor,
        text: style.getPropertyValue('--mar-text-primary').trim(),
        focus: style.getPropertyValue('--mar-control-focus').trim()
      };
    });
    const background = (item: Locator) =>
      item.evaluate((element) => getComputedStyle(element).backgroundColor);

    await expect(current).toBeFocused();
    expect(resolvedColorToHex(await background(current))).toBe(palette.selection);
    await expect(current).toHaveAttribute('aria-current', 'true');
    await expect(current).toHaveCSS('outline-style', 'solid');
    const style = await current.evaluate((element) => {
      const { color, outlineColor } = getComputedStyle(element);
      return { color, outlineColor };
    });
    expect(resolvedColorToHex(style.color)).toBe(palette.text);
    expect(resolvedColorToHex(style.outlineColor)).toBe(palette.focus);
    await current.hover();
    expect(resolvedColorToHex(await background(current))).toBe(palette.selection);
    await next.hover();
    await expect(next).toHaveCSS('background-color', palette.hover);
    expect(resolvedColorToHex(palette.hover)).not.toBe(resolvedColorToHex(palette.surface));
    expect(resolvedColorToHex(await background(current))).toBe(palette.selection);

    await next.click();
    await expect(menu).toBeHidden();
    await expect(page.getByRole('tab', { name: 'Workspace two', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await trigger.press('ArrowDown');
    await expect(next).toHaveAttribute('aria-current', 'true');
    await expect(current).not.toHaveAttribute('aria-current', 'true');
  });

  test(`Expanded diagnostics match the recent sessions rail highlight: ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}`);

    const rail = page.locator('.activity-rail');
    const recent = rail.locator('.activity-center-trigger');
    const diagnostics = rail.getByRole('button', { name: 'Performance diagnostics' });
    const panel = page.getByRole('region', { name: 'Performance diagnostics' });
    const highlight = (button: Locator) =>
      button.evaluate((element) => {
        const { backgroundColor, borderRadius, color } = getComputedStyle(element);
        const { x, width, height } = element.getBoundingClientRect();
        return { backgroundColor, borderRadius, color, x, width, height };
      });

    await recent.click();
    await expect(recent).toHaveAttribute('aria-expanded', 'true');
    const expanded = await highlight(recent);
    await recent.click();
    await expect(recent).toHaveAttribute('aria-expanded', 'false');

    const collapsed = await highlight(diagnostics);
    await diagnostics.hover();
    const hovered = await highlight(diagnostics);
    await diagnostics.click();
    await expect(panel).toBeVisible();
    expect(await highlight(diagnostics)).toEqual(expanded);
    await page.mouse.move(1200, 760);
    expect(await highlight(diagnostics)).toEqual(expanded);
    await expect(diagnostics).toHaveCSS('outline-style', 'none');
    await page.screenshot({ path: testInfo.outputPath('diagnostics-rail-expanded.png') });

    await page.mouse.click(1200, 760);
    await expect(diagnostics).toHaveAttribute('aria-expanded', 'false');
    expect(await highlight(diagnostics)).toEqual(collapsed);

    await diagnostics.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(diagnostics).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(panel).toBeVisible();
    expect(await highlight(diagnostics)).toEqual(expanded);
    await expect(diagnostics).toHaveCSS('outline-style', 'solid');
    await expect(diagnostics).toHaveCSS('outline-offset', '-2px');
    await diagnostics.press('Escape');
    await expect(panel).toBeHidden();
    await expect(diagnostics).toBeFocused();
    await expect(diagnostics).toHaveAttribute('aria-expanded', 'false');
    await expect(diagnostics).toHaveCSS('outline-style', 'solid');
    expect(await highlight(diagnostics)).toEqual(hovered);
    await diagnostics.blur();
    expect(await highlight(diagnostics)).toEqual(collapsed);
  });
}

async function sidebarGeometry(sidebar: Locator) {
  return sidebar.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      left: rect.left,
      top: rect.top,
      bottom: innerHeight - rect.bottom,
      width: rect.width,
      radius: style.borderTopLeftRadius,
      background: style.backgroundColor,
      border: style.borderRightColor
    };
  });
}

test('The diagnostics footer leaves the settings button reachable in a short desktop rail', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 230 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US`);
  const rail = page.locator('.activity-rail');
  const settings = rail.getByRole('button', { name: 'Settings', exact: true });
  const diagnostics = rail.getByRole('button', { name: 'Performance diagnostics' });
  const nav = rail.getByRole('navigation');
  await expect(diagnostics).toBeInViewport({ ratio: 1 });
  const footer = (await diagnostics.boundingBox())!;
  const railBox = (await rail.boundingBox())!;
  expect(footer.x).toBeGreaterThanOrEqual(railBox.x);
  expect(footer.y).toBeGreaterThan(railBox.y + railBox.height / 2);
  await settings.scrollIntoViewIfNeeded();
  const settingsBox = (await settings.boundingBox())!;
  const navBox = (await nav.boundingBox())!;
  // Scroll offsets can be rounded to whole pixels while the flex gap is fractional.
  expect(settingsBox.y + settingsBox.height).toBeLessThanOrEqual(navBox.y + navBox.height + 1);
  expect(navBox.y + navBox.height).toBeLessThan(footer.y);
  expect(await diagnostics.boundingBox()).toEqual(footer);

  const panel = page.getByRole('region', { name: 'Performance diagnostics' });
  await diagnostics.click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Realtime connection');
  await expect(panel).toContainText('Message throughput');
  await expect(panel).toContainText('Active Run sessions');
  await expect(panel).toContainText('Long frames (10s)');
  await expect(panel).toContainText('Slowest interaction (10s)');
  await expect(panel).toContainText('JS heap');
  await expect(panel.getByRole('button', { name: 'Copy detailed diagnostics' })).toBeVisible();
  await settings.click();
  await expect(panel).toBeHidden();
  await expect(settings).toHaveAttribute('aria-current', 'page');
});

test('The English directory switch fits the narrowest desktop sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?tree-reveal&locale=en-US`);
  const switcher = page.locator('.work-directory-switch');
  // The 211px minimum panel includes a one-pixel divider and two 10px gutters.
  await switcher.evaluate((element) => {
    element.style.width = '190px';
  });
  for (const name of ['Workspace', 'Chat']) {
    const option = switcher.getByRole('radio', { name, exact: true });
    await expect(option).toBeVisible();
    const label = option.locator('..');
    await expect(label.locator('svg')).toBeVisible();
    expect(await label.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(
      await label
        .locator('span')
        .first()
        .evaluate((el) => el.scrollWidth - el.clientWidth)
    ).toBe(0);
  }
});

for (const layout of ['desktop', 'mobile']) {
  test(`Workbench sidebars retain independent scroll positions on ${layout}`, async ({ page }) => {
    const mobile = layout === 'mobile';
    await page.setViewportSize({ width: mobile ? 390 : 1280, height: 300 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(
      `${fixture.url}workbench-mobile-drawer.html?tree-reveal&sidebar-scroll&locale=en-US`
    );

    const rail = page.locator('.activity-rail');
    const work = rail.getByRole('button', { name: 'Work', exact: true });
    const settings = () =>
      mobile
        ? selectMobileMode(page, 'Settings')
        : rail.getByRole('button', { name: 'Settings', exact: true }).click();
    const sidebar = page.locator('.workspace-tree');
    const scrollTop = () =>
      sidebar.evaluate((element) =>
        element.querySelector<HTMLElement>('.work-tree-scroll')?.offsetHeight
          ? element.querySelector('.work-tree-scroll')!.scrollTop
          : element.scrollTop
      );
    const scrollToBottom = () =>
      sidebar.locator('.work-tree-scroll').evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      });

    const plainTab = page.getByRole('tab', { name: 'Plain', exact: true });
    const plainWorkspace = sidebar.getByRole('button', { name: '/plain', exact: true });
    await plainTab.click();
    if (mobile) await selectMobileMode(page, 'Work');
    await expect(plainWorkspace).toBeInViewport();
    await expect(sidebar.getByRole('button', { name: '/folder-34', exact: true })).toBeVisible();
    const workOffset = await scrollToBottom();
    expect(workOffset).toBeGreaterThan(0);

    await settings();
    const settingsMenu = sidebar.getByRole('navigation', { name: 'Settings menu' });
    await expect(settingsMenu).toBeVisible();
    await expect.poll(scrollTop).toBe(0);
    await settingsMenu.getByRole('button', { name: 'About', exact: true }).scrollIntoViewIfNeeded();
    await expect.poll(scrollTop).toBeGreaterThan(0);
    const settingsOffset = await scrollTop();
    expect(settingsOffset).not.toBe(workOffset);

    if (mobile) await selectMobileMode(page, 'Work');
    else await work.click();
    await expect.poll(scrollTop).toBe(workOffset);
    if (!mobile) {
      await expect(plainWorkspace).not.toBeInViewport();
      await plainTab.click();
      await expect(plainWorkspace).toBeInViewport();
    }
    await settings();
    await expect.poll(scrollTop).toBe(settingsOffset);

    if (mobile) await settings();
    else await page.getByRole('button', { name: 'Toggle resource sidebar' }).click();
    await expect(sidebar).toBeHidden();
    await settings();
    await expect(sidebar).toBeVisible();
    await expect.poll(scrollTop).toBe(settingsOffset);

    if (!mobile) {
      const toggle = page.getByRole('button', { name: 'Toggle resource sidebar' });
      await toggle.click();
      await expect(sidebar).toBeHidden();
      await toggle.click();
      await expect(sidebar).toBeVisible();
      await expect.poll(scrollTop).toBe(settingsOffset);
    }
  });
}

for (const theme of ['daylight', 'dark']) {
  test(`Desktop diagnostics shares rail geometry and uses action hover in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${fixture.url}workbench-mobile-drawer.html?theme=${theme}&locale=en-US`);
    const rail = page.locator('.activity-rail');
    const railButton = (name: string) =>
      rail.locator('button').filter({ has: page.locator(`svg[data-mar-icon="${name}"]`) });
    const management = railButton('administration');
    const settings = railButton('settings');
    const diagnostics = railButton('info');
    await expect(diagnostics).toBeVisible();

    const geometry = (button: Locator) =>
      button.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const icon = element.querySelector('svg')!.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          x: bounds.x,
          width: bounds.width,
          height: bounds.height,
          padding: style.padding,
          radius: style.borderRadius,
          transition: style.transition,
          iconWidth: icon.width,
          iconHeight: icon.height,
          iconCenterX: icon.x + icon.width / 2 - bounds.x,
          iconCenterY: icon.y + icon.height / 2 - bounds.y
        };
      });
    const settingsGeometry = await geometry(settings);
    expect(await geometry(diagnostics)).toEqual(settingsGeometry);
    expect(await geometry(management)).toEqual(settingsGeometry);
    const settingsBox = (await settings.boundingBox())!;
    const managementBox = (await management.boundingBox())!;
    const diagnosticsBox = (await diagnostics.boundingBox())!;
    expect(diagnosticsBox.y - settingsBox.y).toBeCloseTo(settingsBox.y - managementBox.y, 1);

    const hover = await rail.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.cssText =
        'position: absolute; background: var(--mar-fill-row-hover); color: var(--mar-text-primary)';
      element.append(probe);
      const style = getComputedStyle(probe);
      const colors = { background: style.backgroundColor, color: style.color, action: '' };
      probe.style.backgroundColor = 'var(--mar-ui-action-hover-overlay)';
      colors.action = style.backgroundColor;
      probe.remove();
      return colors;
    });
    await settings.hover();
    await expect(settings).toHaveCSS('background-color', hover.background);
    await expect(settings).toHaveCSS('color', hover.color);
    await diagnostics.hover();
    await expect(diagnostics).toHaveCSS('background-color', hover.action);
    await expect(diagnostics).toHaveCSS('color', hover.color);
    await diagnostics.click();
    await expect(page.locator('.web-performance-panel')).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(`diagnostics-rail-${theme}.png`),
      animations: 'disabled',
      clip: { x: 0, y: 300, width: 410, height: 600 }
    });

    await page.mouse.move(700, 20);
    await page.keyboard.press('Tab');
    await settings.focus();
    await expect(settings).toHaveCSS('outline-style', 'solid');
    const focusOffset = await settings.evaluate(
      (element) => getComputedStyle(element).outlineOffset
    );
    await diagnostics.focus();
    await expect(diagnostics).toHaveCSS('outline-style', 'solid');
    await expect(diagnostics).toHaveCSS('outline-offset', focusOffset);
  });

  test(`Hosted history shares the desktop resource sidebar shell in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(
      `${fixture.url}workbench-mobile-drawer.html?tree-reveal&theme=${theme}&locale=en-US`
    );
    const tree = page.locator('.workspace-tree');
    await expect(tree).toBeVisible();
    await tree
      .locator('.tree-node-row')
      .filter({ has: page.getByRole('button', { name: 'node', exact: true }) })
      .getByRole('button', { name: 'Expand workspaces' })
      .click();
    await page.mouse.move(700, 20);
    const selectedWorkspace = tree.getByRole('button', { name: '/plain', exact: true });
    const otherWorkspace = tree.getByRole('button', { name: '/folder-0', exact: true });
    await expect(selectedWorkspace).toBeVisible();
    await expect(otherWorkspace).toBeVisible();
    const selectedWorkspaceColor = await selectedWorkspace.evaluate(
      (row) => getComputedStyle(row).color
    );
    const otherWorkspaceColor = await otherWorkspace.evaluate((row) => getComputedStyle(row).color);
    expect(selectedWorkspaceColor).not.toBe(otherWorkspaceColor);
    const selectedRow = selectedWorkspace.locator('..');
    await expect(selectedRow).toHaveClass(/\bselected\b/);
    const background = await selectedRow.evaluate((row) => getComputedStyle(row).backgroundColor);
    await expect(otherWorkspace.locator('..')).not.toHaveCSS('background-color', background);
    const geometry = await sidebarGeometry(tree);
    expect(geometry.top).toBeGreaterThan(0);
    expect(geometry.bottom).toBeCloseTo(geometry.top, 1);
    expect(parseFloat(geometry.radius)).toBeGreaterThan(0);
    const rail = (await page.locator('.activity-rail').boundingBox())!;
    const buttons = page.locator('.activity-rail nav > button');
    for (const button of await buttons.all()) {
      const bounds = (await button.boundingBox())!;
      expect(bounds.width).toBeCloseTo(bounds.height, 1);
      expect(bounds.x - rail.x).toBeCloseTo(rail.x + rail.width - bounds.x - bounds.width, 1);
      expect(bounds.x).toBeGreaterThan(rail.x);
    }
    const diagnosticsIcon = page.locator('.web-performance-indicator svg[data-mar-icon="info"]');
    const settingsIcon = buttons.locator('svg[data-mar-icon="settings"]');
    await expect(settingsIcon).toBeVisible();
    await expect(diagnosticsIcon).toBeVisible();
    const settingsBounds = (await settingsIcon.boundingBox())!;
    const diagnosticsBounds = (await diagnosticsIcon.boundingBox())!;
    expect(diagnosticsBounds.width).toBeCloseTo(settingsBounds.width, 1);
    expect(diagnosticsBounds.height).toBeCloseTo(settingsBounds.height, 1);
    await page.screenshot({
      path: testInfo.outputPath(`resource-sidebar-${theme}.png`),
      clip: { x: 0, y: 0, width: Math.ceil(geometry.left + geometry.width), height: 900 }
    });
    const logo = page.getByTestId('workbench-brand').getByRole('img');
    await expect(logo).toBeVisible();
    const logoBounds = (await logo.boundingBox())!;
    expect(logoBounds.x + logoBounds.width / 2).toBeCloseTo(rail.x + rail.width / 2, 1);
    const toggle = page.getByRole('button', { name: 'Toggle resource sidebar', exact: true });
    await toggle.click();
    await expect(tree).toBeHidden();
    expect(await logo.boundingBox()).toEqual(logoBounds);
    await toggle.click();
    await expect(tree).toBeVisible();
    await expect.poll(() => sidebarGeometry(tree)).toEqual(geometry);
    expect(await logo.boundingBox()).toEqual(logoBounds);

    const timestamp = Date.UTC(2026, 10, 18, 9);
    const template = {
      id: 'template-1',
      nodeId: 'node-1',
      name: 'Assistant',
      description: '',
      status: 'ACTIVE',
      currentVersionId: 'version-1',
      available: true,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    const chats = ['Current chat', 'Another chat'].map((title, index) => ({
      id: `chat-${index}`,
      nodeId: template.nodeId,
      sessionId: `session-${index}`,
      templateId: template.id,
      templateName: template.name,
      activeVersionId: template.currentVersionId,
      title,
      titleSource: 'AUTO' as const,
      pinnedAt: timestamp - index,
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: timestamp,
      updatedAt: timestamp - index,
      lastActivityAt: timestamp - index,
      projectId: null,
      directoryVersion: 1
    }));
    const project = { id: 'project-1', name: 'MyAgentRoam', pinnedAt: null, createdAt: 1 };
    const projectChat = {
      ...chats[1]!,
      id: 'chat-project',
      title: 'MAR project chat with a long title that needs truncation',
      projectId: project.id
    };
    const deleted: string[] = [];
    const deepPath = 'mar-main/.git/hooks/a/b/c/d/e/f/g';
    const filePaths = [
      'assets/reports/summary.txt',
      'assets/notes.txt',
      'assets-old/keep.txt',
      'mar-main/.git/hooks/applypatch-msg.sample',
      'mar-main/.git/hooks/pre-commit.sample',
      deepPath + '/prepare-commit-msg.sample',
      'README.md'
    ];
    let watchId: string;

    const projection = filePaths.map((relativePath, index) => ({
      id: 'file-' + (index + 1),
      deleteRevision: 'rev-' + (index + 1),
      conversationId: chats[0]!.id,
      category: 'OUTPUT',
      relativePath,
      displayName: relativePath.split('/').at(-1),
      mimeType: 'text/plain',
      size: 10,
      source: 'AGENT',
      createdAt: timestamp,
      updatedAt: timestamp
    }));
    let beforeDeleteResponse: (() => Promise<unknown>) | undefined;
    const initialSnapshot = {
      nodeAppVersion: '0.13.47',
      conversation: {
        ...chats[0],
        activity: { status: 'IDLE', version: 0, updatedAt: timestamp }
      },
      template,
      turns: [],
      historyNextCursor: null,
      fileListing: 'paged',
      files: [],
      models: [],
      run: null,
      error: null,
      snapshotSequence: 1
    };
    let pinFixture = false;
    const pinProjects = [
      { ...project, pinnedAt: 10 },
      { ...project, id: 'beta', name: 'Beta '.repeat(18).trim(), pinnedAt: 9 }
    ];
    const childPins = [projectChat, { ...projectChat, id: 'second', title: 'Second' }];
    const chatPins = [...chats];
    const moves: unknown[] = [];
    const lastMove = Promise.withResolvers<void>();
    let revision = 1;
    let failFolder = false;
    let removed = false;
    let refreshes = 0;
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (
        route.request().method() === 'DELETE' &&
        path.startsWith('/api/nodes/node-1/conversations/chat-0/') &&
        !path.endsWith('/watch')
      ) {
        expect(path).toBe('/api/nodes/node-1/conversations/chat-0/directories');
        const { path: folder, expectedRevision } = route.request().postDataJSON();
        deleted.push(folder);
        await beforeDeleteResponse?.();
        if (failFolder || expectedRevision !== 'dir-' + revision)
          return route.fulfill({ status: 409, json: { code: 'CONVERSATION_FILE_CONFLICT' } });
        if (folder === 'assets') removed = true;
        return route.fulfill({ json: { deletedPath: folder } });
      }
      const query = new URL(route.request().url()).searchParams.get('query');
      if (path === '/api/conversations' && query) {
        const items = (pinFixture ? [...childPins, ...chatPins] : [projectChat, ...chats]).filter(
          (item) => item.title.includes(query)
        );
        return route.fulfill({ json: makeConversationDirectoryPage(items) });
      }
      if (pinFixture) {
        if (path === '/api/conversation-projects')
          return route.fulfill({ json: { items: pinProjects, nextCursor: null } });
        if (path === '/api/conversations')
          return route.fulfill({
            json: makeConversationDirectoryPage(
              new URL(route.request().url()).searchParams.has('projectId') ? childPins : chatPins
            )
          });
        if (path === '/api/conversation-pins') {
          const move = route.request().postDataJSON();
          moves.push(move);
          if (moves.length === 6) await lastMove.promise;
          if (move.kind === 'project') pinProjects.reverse();
          else if (move.projectId === null) chatPins.reverse();
          else childPins.reverse();
          return route.fulfill({ json: { ok: true } });
        }
      }
      if (path === '/api/conversations')
        return route.fulfill({
          json: makeConversationDirectoryPage(
            new URL(route.request().url()).searchParams.get('scope') === 'project'
              ? [projectChat]
              : chats
          )
        });
      if (path === '/api/nodes/node-1/conversations/chat-0/files') {
        const params = new URL(route.request().url()).searchParams;
        if (params.has('refresh')) refreshes++;
        const parent = params.get('path');
        const prefix = parent ? parent + '/' : '';
        const directories = new Set<string>();
        const files = [];
        const items = [...projection];
        if (refreshes)
          items.push({
            ...projection[0]!,
            id: 'refreshed',
            relativePath: 'assets-old/refreshed.txt',
            displayName: 'refreshed.txt'
          });
        for (const file of items) {
          if (
            !file.relativePath.startsWith(prefix) ||
            (removed && file.relativePath.startsWith('assets/'))
          )
            continue;
          const rest = file.relativePath.slice(prefix.length);
          if (rest.includes('/')) directories.add(prefix + rest.split('/')[0]);
          else files.push(file);
        }
        return route.fulfill({
          json: { files, directories: [...directories], directoryRevision: 'dir-' + revision }
        });
      }
      if (path === '/api/conversations/node-1/chat-0')
        return route.fulfill({ json: { conversation: chats[0], project: null } });
      if (path === '/api/conversation-projects')
        return route.fulfill({ json: { items: [project], nextCursor: null } });
      if (path === '/api/conversation-templates')
        return route.fulfill({ json: { templates: [template] } });
      if (path.endsWith('/model-options'))
        return route.fulfill({ json: { models: [], defaultModelId: null } });
      if (path === '/api/hosted-template-fixture/current')
        return route.fulfill({ json: initialSnapshot });
      if (path.endsWith('/watch') && route.request().method() === 'POST') {
        watchId = route.request().postDataJSON().watchId;
        return route.fulfill({
          json: {
            accepted: true,
            watchId,
            nodeGeneration: 'fixture-generation',
            expiresAt: Date.now() + 30_000
          }
        });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto(
      `${fixture.url}conversation-entry.html?existing&workspace-page&watch-events&theme=${theme}&unread=${projectChat.id}`
    );
    const history = page.getByRole('region', { name: 'Chats', exact: true });
    await expect(history).toBeVisible();
    expect(await sidebarGeometry(page.locator('.mar-workbench-sidebar'))).toEqual(geometry);
    const header = (await history.locator('.history-controls').boundingBox())!;
    expect(header.y).toBeCloseTo(geometry.top, 1);
    const expectHistoryTitles = async () => {
      const { primary, secondary, muted, selection, fontSize } = await history.evaluate(
        (element) => {
          const probe = document.createElement('span');
          probe.style.fontSize = 'var(--mar-font-size-body)';
          element.append(probe);
          const resolve = (token: string) => {
            probe.style.color = `var(${token})`;
            return getComputedStyle(probe).color;
          };
          const colors = {
            primary: resolve('--mar-text-primary'),
            secondary: resolve('--mar-text-secondary'),
            muted: resolve('--mar-text-muted'),
            selection: resolve('--mar-fill-selection'),
            fontSize: getComputedStyle(probe).fontSize
          };
          probe.remove();
          return colors;
        }
      );
      expect(primary).toBe(selectedWorkspaceColor);
      expect(secondary).toBe(otherWorkspaceColor);
      const current = history.getByRole('button', { name: 'Current chat', exact: true });
      await expect(current).toHaveAttribute('aria-current', 'page');
      await expect(current).toContainText('Current chat');
      await expect(current.locator('time')).toHaveCSS('color', muted);
      for (const title of ['Current chat', 'Another chat']) {
        const selected = title === 'Current chat';
        const row = history.getByRole('button', { name: title, exact: true });
        const text = row.getByText(title, { exact: true });
        const pin = row.getByRole('img', { name: 'Pinned', exact: true });
        await expect(text).toHaveCSS('color', selected ? primary : secondary);
        await expect(text).toHaveCSS('font-size', fontSize);
        await expect(text).toHaveCSS('font-weight', '400');
        await expect(pin).toBeVisible();
        await expect(pin).toHaveAttribute('data-mar-icon', 'pin');
        await expect(pin).toHaveCSS('color', selected ? primary : secondary);
        const rowUsesSelectionFill = await row.evaluate((button, color) => {
          const region = button.closest('[role="region"]');
          let current: Element | null = button;
          while (current !== null && current !== region) {
            if (getComputedStyle(current).backgroundColor === color) return true;
            current = current.parentElement;
          }
          return false;
        }, selection);
        expect(rowUsesSelectionFill).toBe(selected);
      }
    };
    await page.addStyleTag({ content: ':root { --mar-motion-duration-collapse: 500ms; }' });
    const projects = history.locator('.conversation-project-directory-toggle');
    const group = history.locator('.conversation-project-toggle');
    const ungrouped = history.locator('.conversation-ungrouped-toggle');
    await expect(projects.locator('[data-mar-icon=folder]')).toBeVisible();
    await expect(
      history.locator('.conversation-section-add [data-mar-icon=project-add]')
    ).toBeVisible();
    await expect(ungrouped.locator('[data-mar-icon=conversation]')).toBeVisible();
    await expect(group.locator('[data-mar-icon=folder]')).toBeVisible();
    await page.mouse.move(0, 0);
    expect(await group.locator('strong').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true
    );
    const child = history.getByText(projectChat.title, { exact: true });
    await group.click();
    await expect(child).toBeVisible();
    await expect(group.locator('[data-mar-icon=folder-open]')).toBeVisible();
    const row = history.locator('.conversation-project-group article');
    await row.hover();
    const badge = row.locator('.history-unread-label');
    await expect(badge).toBeVisible();
    expect(await child.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    const titleBox = (await child.boundingBox())!;
    const badgeBox = (await badge.boundingBox())!;
    expect(badgeBox.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width);
    expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(
      (await row.locator('time').boundingBox())!.x
    );
    const normal = history.locator('.conversation-ungrouped-group article').first();
    const projectTitle = row.locator('.history-title-row');
    const normalTitle = normal.locator('.history-title-row');
    expect((await projectTitle.boundingBox())!.x - (await normalTitle.boundingBox())!.x).toBe(16);
    for (const item of [row, normal]) {
      const time = item.locator('time');
      await expect(time).toHaveText(/^(?:<1m|>\d+[mhd])$/);
      const { gap, offset } = await item.evaluate((element) => {
        const title = element.querySelector('.history-title-row')!.getBoundingClientRect();
        const timestamp = element.querySelector('time')!.getBoundingClientRect();
        return {
          gap: timestamp.left - title.right,
          offset: (title.top + title.bottom - timestamp.top - timestamp.bottom) / 2
        };
      });
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(offset).toBeCloseTo(0, 0);
      expect((await item.boundingBox())!.height).toBeLessThanOrEqual(34);
    }
    expect((await row.boundingBox())!.x).toBe((await normal.boundingBox())!.x);
    expect((await row.boundingBox())!.width).toBe((await normal.boundingBox())!.width);
    await expect(row).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.mouse.move((await row.boundingBox())!.x + 14, (await row.boundingBox())!.y + 24);
    await history.screenshot({
      path: testInfo.outputPath('project-hover-' + theme + '.png'),
      animations: 'disabled'
    });
    for (const trigger of [group, projects, ungrouped]) {
      await trigger.click();
      const leaving = history.locator('.conversation-branch-leave-active').first();
      await expect(leaving).toHaveAttribute('inert', '');
      await expect(leaving).toHaveCSS('transition-property', 'grid-template-rows');
      await expect(leaving).toHaveCount(0);
      await trigger.click();
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await expect(history.locator('.conversation-branch-enter-active')).toHaveCount(0);
    }
    await expect(child).toBeVisible();
    await group.click();
    await expect(child).toHaveCount(0);
    await expectHistoryTitles();
    const otherTitle = history.getByText('Another chat', { exact: true });
    const otherColor = await otherTitle.evaluate((element) => getComputedStyle(element).color);
    await otherTitle.hover();
    await expect(otherTitle).toHaveCSS('color', otherColor);
    await page.mouse.move(0, 0);
    const create = history.getByRole('button', { name: 'New chat', exact: true });
    const expectCreateAlignedToHeading = async () => {
      const heading = (await history
        .getByRole('button', { name: 'Chats', exact: true })
        .boundingBox())!;
      const button = (await create.boundingBox())!;
      expect(button.x).toBeGreaterThanOrEqual(heading.x + heading.width - 1);
      expect(button.y + button.height / 2).toBeCloseTo(heading.y + heading.height / 2, 0);
      expect(button.width).toBe(32);
      expect(button.height).toBe(32);
      await expect(create).toHaveCSS('border-top-width', '0px');
      await expect(create.locator('[data-mar-icon="session-add"]')).toBeVisible();
    };
    await expectCreateAlignedToHeading();
    const { hoverFill, fileNameColor } = await create.evaluate((button) => {
      const probe = document.createElement('span');
      button.append(probe);
      const resolveColor = (color: string) => {
        probe.style.color = color;
        return getComputedStyle(probe).color;
      };
      const colors = {
        hoverFill: resolveColor('var(--mar-fill-row-hover)'),
        fileNameColor: resolveColor('var(--mar-text-primary)')
      };
      probe.remove();
      return colors;
    });
    await expect(create).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const searchControl = history.locator('.history-search-row .mar-ui-input');
    await expect(searchControl).not.toHaveCSS('background-color', hoverFill);
    const upload = page.locator('.files-drop-target');
    await expect(upload).toBeVisible();
    await expect(upload).toBeEnabled();
    const restingBox = await upload.boundingBox();
    const uploadBorder = () =>
      upload.evaluate((element) => {
        const marker = getComputedStyle(element, '::after');
        return [
          marker.borderTopWidth,
          marker.borderTopStyle,
          marker.borderTopColor,
          marker.pointerEvents
        ];
      });
    const restingBorder = await uploadBorder();
    expect(restingBorder.slice(0, 2)).toEqual(['1px', 'dashed']);
    const draggedFiles = await page.evaluateHandle(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['attachment'], 'notes.txt'));
      return dataTransfer;
    });
    const draggedText = await page.evaluateHandle(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData('text/plain', 'not a file');
      return dataTransfer;
    });
    await upload.dispatchEvent('dragenter', { dataTransfer: draggedText });
    await expect.poll(uploadBorder).toEqual(restingBorder);
    await upload.dispatchEvent('dragenter', { dataTransfer: draggedFiles });
    await expect
      .poll(uploadBorder)
      .toEqual([
        '2px',
        'dashed',
        theme === 'daylight' ? 'rgb(0, 95, 214)' : 'rgb(77, 163, 255)',
        'none'
      ]);
    expect(await upload.boundingBox()).toEqual(restingBox);
    await upload.dispatchEvent('dragleave', {
      dataTransfer: draggedFiles,
      relatedTarget: await upload.locator('span').elementHandle()
    });
    await expect(upload).toHaveClass(/\bactive\b/u);
    await upload.dispatchEvent('dragleave', { dataTransfer: draggedFiles });
    await expect.poll(uploadBorder).toEqual(restingBorder);
    await Promise.all([draggedFiles.dispose(), draggedText.dispose()]);
    const uploadTextColor = await upload
      .locator('span')
      .evaluate((span) => getComputedStyle(span).color);
    await expect(upload.locator('svg[data-mar-icon="upload"]')).toHaveCSS('color', uploadTextColor);
    await page.screenshot({ path: testInfo.outputPath(`hosted-create-and-upload-${theme}.png`) });
    await history.screenshot({ path: testInfo.outputPath(`hosted-history-${theme}.png`) });

    const searchInput = history.getByRole('textbox', { name: 'Search chat titles' });
    const refresh = history.locator('.directory-refresh-button');
    await expect(searchControl.locator('.directory-refresh-button')).toBeVisible();
    await expect(refresh).toBeEnabled();
    await refresh.hover();
    await expect(refresh).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const refreshBounds = await refresh.boundingBox();
    await searchInput.fill('Another');
    await expect(history.locator('article')).toHaveCount(1);
    await expect(otherTitle).toBeVisible();
    await expect(refresh.locator('[data-mar-icon="refresh"]')).toBeVisible();
    expect(await refresh.boundingBox()).toEqual(refreshBounds);
    await history.locator('[data-mar-icon="clear-input"]').click();
    await expect(searchInput).toHaveValue('');
    await expectHistoryTitles();
    expect(await refresh.boundingBox()).toEqual(refreshBounds);
    await searchInput.focus();
    await page.keyboard.press('Tab');
    await expect(refresh).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(history.getByRole('region', { name: 'Chat history list' })).toBeFocused();
    for (const name of [
      'Projects',
      'New project',
      'Project: MyAgentRoam',
      'New chat in “MyAgentRoam”',
      'Project actions: MyAgentRoam',
      'Chats',
      'New chat'
    ]) {
      await page.keyboard.press('Tab');
      await expect(history.getByRole('button', { name, exact: true })).toBeFocused();
    }

    const files = page.locator('.conversation-files');
    const assets = files.getByRole('button', { name: /^(?:Expand|Collapse) folder “assets”$/u });
    const reports = files.getByRole('button', {
      name: /^(?:Expand|Collapse) folder “assets\/reports”$/u
    });
    const summary = files.getByRole('button', { name: 'assets/reports/summary.txt', exact: true });
    await expect(assets).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(assets).toHaveCSS('color', fileNameColor);
    const rootFile = files.getByRole('button', { name: 'README.md', exact: true });
    const expectFileDensity = async (height: number) => {
      const rows = files.locator('.file-row');
      const sizes = await rows.evaluateAll((elements) =>
        elements.map((el) => el.getBoundingClientRect().height)
      );
      expect(new Set(sizes)).toEqual(new Set([height]));
      const first = (await assets.boundingBox())!;
      const target = (await upload.boundingBox())!;
      expect(first.y - target.y - target.height).toBeCloseTo(6, 1);
      expect((await rootFile.boundingBox())!.height).toBe(height);
      expect((await rows.first().locator('.file-delete').boundingBox())!.height).toBe(height);
      expect(
        await files.locator('.files-list').evaluate((el) => el.scrollWidth <= el.clientWidth)
      ).toBe(true);
    };
    const iconX = async (row: typeof assets) =>
      (await row.locator('.file-type-icon').boundingBox())!.x;
    const nameX = async (row: typeof assets) => (await row.locator('.file-name').boundingBox())!.x;
    await expect(assets.locator('.file-type-icon use')).toHaveAttribute('href', /.+/);
    await expect(rootFile.locator('.file-type-icon use')).toHaveAttribute('href', /.+/);
    expect(await iconX(rootFile)).toBe(await iconX(assets));
    expect(await nameX(rootFile)).toBe(await nameX(assets));
    await expect(assets).toHaveAttribute('aria-expanded', 'false');
    await expect(reports).toHaveCount(0);
    await assets.hover();
    await expect(assets.locator('..')).toHaveCSS('background-color', hoverFill);
    await expect(assets).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(assets).toHaveCSS('color', fileNameColor);
    await page.addStyleTag({ content: ':root { --mar-motion-duration-collapse: 600ms; }' });
    await assets.click();
    await expect(files.locator('.conversation-branch-enter-active')).toHaveCSS(
      'transition-property',
      'grid-template-rows'
    );
    await expect(assets.locator('.file-type-icon')).toBeVisible();
    const notesFile = files.getByRole('button', { name: 'assets/notes.txt', exact: true });
    expect(await iconX(notesFile)).toBe(await iconX(reports));
    expect(await nameX(notesFile)).toBe(await nameX(reports));
    expect((await iconX(notesFile)) - (await iconX(rootFile))).toBe(8);
    await expect(reports).toHaveAttribute('aria-expanded', 'false');
    await expect(files.locator('.conversation-branch-enter-active')).toHaveCount(0);
    for (const control of [notesFile, reports]) {
      const fileRow = control.locator('..');
      const remove = fileRow.locator('.file-delete');
      const layout = async () => [await control.boundingBox(), await remove.boundingBox()];
      const before = await layout();
      for (const target of [control, remove]) {
        await target.hover();
        await expect(fileRow).toHaveCSS('background-color', hoverFill);
        await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        expect(await layout()).toEqual(before);
      }
      await files.screenshot({
        path: testInfo.outputPath(
          `hover-${control === reports ? 'directory' : 'file'}-${theme}.png`
        )
      });
    }
    await reports.click();
    await expect(summary).toBeVisible();
    await expect(summary).toHaveCSS('color', fileNameColor);
    await expect(assets.locator('.file-directory-chevron')).toHaveCSS(
      'transform',
      'matrix(0, 1, -1, 0, 0, 0)'
    );
    await page.mouse.move(1, 1);
    await expectFileDensity(26);
    await files.screenshot({ path: testInfo.outputPath(`hosted-file-tree-${theme}.png`) });
    await assets.click();
    await expect(files.locator('.conversation-branch-leave-active')).toHaveAttribute('inert', '');
    await expect(summary).toHaveCount(0);

    for (const path of ['mar-main', 'mar-main/.git', 'mar-main/.git/hooks'])
      await files.getByRole('button', { name: 'Expand folder “' + path + '”' }).click();
    const refreshFiles = files.getByRole('button', { name: 'Refresh files', exact: true });
    await expect(refreshFiles).toBeVisible();
    const refreshBox = (await refreshFiles.boundingBox())!;
    const uploadBox = (await upload.boundingBox())!;
    expect(refreshBox.x).toBeGreaterThan(uploadBox.x + uploadBox.width);
    expect(refreshBox.y + refreshBox.height / 2).toBeCloseTo(uploadBox.y + uploadBox.height / 2, 0);
    expect(refreshes).toBe(0);
    await files.getByRole('button', { name: 'Expand folder “assets-old”' }).click();
    await refreshFiles.click();
    await expect(files.getByText('refreshed.txt')).toBeVisible();
    expect(refreshes).toBe(1);
    await files.getByRole('button', { name: 'Collapse folder “assets-old”' }).click();
    const longName = files.getByText('applypatch-msg.sample', { exact: true });
    await expect(longName).toBeVisible();
    const inset = async (label: ReturnType<typeof page.locator>) =>
      (await label.boundingBox())!.x - (await files.locator('.file-row').first().boundingBox())!.x;
    expect(await inset(longName)).toBeLessThanOrEqual(58);
    const nameBox = await longName.evaluate((el) => ({
      text: el.scrollWidth,
      available: el.clientWidth,
      row: el.closest('.file-row')!.clientWidth,
      font: getComputedStyle(el).fontSize
    }));
    expect(nameBox.text, JSON.stringify(nameBox)).toBeLessThanOrEqual(nameBox.available);
    await files.screenshot({
      path: testInfo.outputPath('related-files-' + theme + '.png'),
      animations: 'disabled'
    });
    for (const part of ['a', 'b', 'c', 'd', 'e', 'f', 'g'])
      await files
        .getByRole('button', { name: new RegExp('^Expand folder .*?/' + part + '”$') })
        .click();
    const deepName = files.getByText('prepare-commit-msg.sample', { exact: true });
    await expect(deepName).toBeVisible();
    expect(await inset(deepName)).toBeLessThanOrEqual(74);
    expect(await files.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await files.screenshot({
      path: testInfo.outputPath('deep-tree-' + theme + '.png'),
      animations: 'disabled'
    });
    await files.getByRole('button', { name: 'Collapse folder “mar-main”' }).click();
    const deleteFolder = files.getByRole('button', { name: 'Delete folder “assets”', exact: true });
    const confirmFolder = page.getByRole('button', { name: 'Delete folder', exact: true });
    await deleteFolder.click();
    await expect(page.getByText(/“assets”.*all its contents/)).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(deleted).toEqual([]);
    await expect(assets).toHaveAttribute('aria-expanded', 'false');
    await deleteFolder.click();
    const changed = projection.map((file) => (file.id === 'file-2' ? { ...file, size: 14 } : file));
    const publishFiles = (sequence: number, published: typeof projection) =>
      page.evaluate(
        (detail) => window.dispatchEvent(new CustomEvent('fixture-hosted-watch', { detail })),
        {
          type: 'watch.conversation.event',
          workbenchConnectionId: 'fixture-connection',
          watchId: watchId!,
          nodeGeneration: 'fixture-generation',
          nodeId: chats[0]!.nodeId,
          conversationId: chats[0]!.id,
          event: {
            sequence,
            category: 'conversation',
            payload: { conversationId: chats[0]!.id, kind: 'files', files: published, error: null }
          }
        }
      );
    revision++;
    await publishFiles(2, changed);
    await confirmFolder.click();
    await expect(page.getByText(/Could not delete the folder/)).toBeVisible();
    expect(deleted).toEqual(['assets']);
    deleted.length = 0;
    await deleteFolder.click();
    await confirmFolder.click();
    await expect(assets).toHaveCount(0);
    expect(deleted).toEqual(['assets']);
    await expect(files.getByRole('button', { name: 'Expand folder “assets-old”' })).toBeVisible();
    // A conflicting update while the request is pending must not start any child deletes.
    deleted.length = 0;
    beforeDeleteResponse = async () => {
      revision++;
      await publishFiles(
        3,
        changed.filter((file) => !file.relativePath.startsWith('assets/'))
      );
    };
    await files.getByRole('button', { name: 'Delete folder “mar-main”', exact: true }).click();
    await confirmFolder.click();
    await expect(page.getByText(/Could not delete the folder/).last()).toBeVisible();
    expect(deleted).toEqual(['mar-main']);
    // Keep the first delete pending across a chat switch. Its lock belongs only to the old chat.
    deleted.length = 0;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    beforeDeleteResponse = () => pending;
    let releaseNext!: () => void;
    const nextPending = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    await page.route('**/chat-1/files/file-7', async (route) => {
      await nextPending;
      await route.fulfill({ json: { deletedFileId: 'file-7', files: [] } });
    });
    const oldResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'DELETE' && response.url().endsWith('/chat-0/directories')
    );
    try {
      await files.getByRole('button', { name: 'Delete folder “mar-main”', exact: true }).click();
      await confirmFolder.click();
      await expect.poll(() => deleted).toEqual(['mar-main']);
      const nextWatch = page.waitForRequest(
        (request) => request.method() === 'POST' && request.url().endsWith('/chat-1/watch')
      );
      await otherTitle.click();
      const next = chats[1]!;
      const request = await nextWatch;
      await page.evaluate(
        (detail) => window.dispatchEvent(new CustomEvent('fixture-hosted-watch', { detail })),
        {
          type: 'watch.conversation.snapshot',
          workbenchConnectionId: 'fixture-connection',
          watchId: request.postDataJSON().watchId,
          nodeGeneration: 'fixture-generation',
          nodeId: next.nodeId,
          conversationId: next.id,
          snapshotSequence: 1,
          payload: {
            ...initialSnapshot,
            conversation: { ...initialSnapshot.conversation, ...next },
            fileListing: undefined,
            files: [{ ...projection[6], conversationId: next.id }]
          }
        }
      );
      const deleteNext = files.getByRole('button', { name: 'Delete file “README.md”' });
      await expect(deleteNext).toBeEnabled();
      await expect(refreshFiles).toBeEnabled();
      await deleteNext.click();
      const nextDelete = page.waitForRequest(
        (request) => request.method() === 'DELETE' && request.url().endsWith('/chat-1/files/file-7')
      );
      await page.getByRole('button', { name: 'Delete file', exact: true }).click();
      await nextDelete;
      release();
      await (await oldResponse).finished();
      // The old completion must not release the new chat's pending delete.
      await expect(rootFile).toBeVisible();
      await expect(deleteNext).toBeDisabled();
      await expect(refreshFiles).toBeDisabled();
    } finally {
      release();
      releaseNext();
    }
    await expect(rootFile).toHaveCount(0);
    await expect(refreshFiles).toBeEnabled();
    expect(deleted).toEqual(['mar-main']);
    beforeDeleteResponse = undefined;
    deleted.length = 0;
    removed = false;
    failFolder = true;
    pinFixture = true;
    await page.reload();
    await expect(group).toHaveCount(2);
    await expect(
      group.first().locator('.history-chevron + [data-mar-icon="folder"] + strong')
    ).toHaveText('MyAgentRoam');
    await expect(group.first().locator('strong + [data-mar-icon="pin"]')).toBeVisible();
    const longProject = group.nth(1);
    const deleteProject = page.getByRole('menuitem', { name: 'Delete project' });
    await longProject.locator('strong').click({ button: 'right' });
    await expect(deleteProject).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Move down' })).toBeDisabled();
    await expect(longProject).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Escape');
    await expect(longProject).toBeFocused();
    await longProject.press('Shift+F10');
    await expect(deleteProject).toBeVisible();
    await group.first().click({ button: 'right' });
    await expect(deleteProject).toHaveCount(1);
    await expect(page.getByRole('menuitem', { name: 'Move down' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(group.first()).toBeFocused();
    await expect(longProject.locator('[data-mar-icon="pin"]')).toHaveCSS('width', '14px');
    expect(
      await longProject.locator('strong').evaluate((el) => el.scrollWidth > el.clientWidth)
    ).toBe(true);
    const drag = async (from: Locator, to: Locator, y: number) =>
      from.dragTo(to, { targetPosition: { x: 32, y } });
    const fromBox = (await group.nth(1).boundingBox())!,
      toBox = (await group.first().boundingBox())!;
    await page.mouse.move(fromBox.x + 30, fromBox.y + 14);
    await page.mouse.down();
    await page.mouse.move(toBox.x + 30, toBox.y + 5, { steps: 10 });
    await page.mouse.move(toBox.x + 31, toBox.y + 4);
    const headings = history.locator(
      '.conversation-project-group > .conversation-directory-heading'
    );
    const target = headings.first();
    const box = (await target.boundingBox())!;
    const edge = box.x + box.width - 12;
    await expect(target).toHaveClass(/pin-before/);
    await page.mouse.move(edge, box.y + box.height - 5, { steps: 10 });
    await expect(target).toHaveClass(/pin-after/);
    await page.mouse.move(edge, box.y + 4, { steps: 10 });
    await expect(target).toHaveClass(/pin-before/);
    expect(
      await target.evaluate((el) => {
        const line = getComputedStyle(el, '::after');
        return [line.height, line.width, line.pointerEvents];
      })
    ).toEqual(['1px', box.width + 'px', 'none']);
    await history.screenshot({ path: testInfo.outputPath('project-insert-' + theme + '.png') });
    await page.mouse.up();
    await expect(group.first()).toContainText('Beta');
    expect(moves[0]).toEqual({
      kind: 'project',
      source: 'beta',
      target: project.id,
      position: 'before'
    });
    if ((await group.nth(1).getAttribute('aria-expanded')) !== 'true') await group.nth(1).click();
    const children = history.locator('.conversation-project-group article');
    const loose = history.locator('.conversation-ungrouped-group article');
    await expect(children).toHaveCount(2);
    await searchInput.fill('Second');
    const resultHeading = history.locator('.conversation-project-group h3');
    await expect(resultHeading.locator('strong')).toHaveText(project.name);
    await expect(resultHeading.locator('strong + [data-mar-icon="pin"]')).toBeVisible();
    await resultHeading.click({ button: 'right' });
    await expect(deleteProject).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Move up' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(resultHeading).toBeFocused();
    await searchInput.clear();
    await drag(children.first(), loose.first(), 3);
    await drag(
      children.first(),
      children.nth(1),
      (await children.nth(1).boundingBox())!.height - 5
    );
    await expect(children.first()).toContainText('Second');
    expect(moves[1]).toMatchObject({
      kind: 'conversation',
      projectId: project.id,
      position: 'after',
      source: { id: projectChat.id },
      target: { id: 'second' }
    });
    await drag(loose.nth(1), loose.first(), 3);
    await expect(loose.first()).toContainText('Another chat');
    expect(moves[2]).toMatchObject({ kind: 'conversation', projectId: null, position: 'before' });
    await history.screenshot({ path: testInfo.outputPath('pin-order-' + theme + '.png') });
    const projectMenu = history.locator('.conversation-project-more-button');
    await projectMenu.nth(1).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Move up' }).press('Enter');
    await expect(group.first()).toContainText(project.name);
    await expect(projectMenu.first()).toBeFocused();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Move down' }).press('Enter');
    await expect(group.first()).toContainText('Beta');
    await expect(projectMenu.nth(1)).toBeFocused();
    expect(moves.splice(3)).toMatchObject([
      { kind: 'project', position: 'before' },
      { kind: 'project', position: 'after' }
    ]);
    const membership = page.waitForRequest(
      (req) => req.method() === 'PATCH' && req.url().endsWith('/nodes/node-1/conversations/chat-1')
    );
    await page.route('**/nodes/node-1/conversations/chat-1', (route) =>
      route.fulfill({
        json: makeConversationDirectoryPage([
          { ...chats[1]!, projectId: project.id, directoryVersion: 2 }
        ]).items[0]
      })
    );
    const destination = headings.nth(1);
    await destination.hover();
    await expect(destination).toHaveCSS('background-color', hoverFill);
    const source = (await loose.first().boundingBox())!;
    const dropBox = (await destination.boundingBox())!;
    await page.mouse.move(source.x + 30, source.y + 14);
    await page.mouse.down();
    await page.mouse.move(dropBox.x + 28, dropBox.y + 12, { steps: 10 });
    await page.mouse.move(dropBox.x + dropBox.width - 12, dropBox.y + 14, { steps: 10 });
    await expect(destination).toHaveClass(/is-drop-target/);
    const marker = await destination.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        indicator: style.getPropertyValue('--mar-drop-indicator').trim(),
        radius: style.getPropertyValue('--mar-radius-selection').trim(),
        outline: style.outlineColor
      };
    });
    expect(resolvedColorToHex(marker.outline)).toBe(marker.indicator);
    await expect(destination).toHaveCSS('outline-style', 'solid');
    await expect(destination).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(destination).toHaveCSS('border-radius', marker.radius);
    expect(await destination.boundingBox()).toEqual(dropBox);
    await expect(destination).toHaveCSS('outline-width', '1px');
    await page.mouse.move(dropBox.x + 30, dropBox.y + dropBox.height + 10, { steps: 4 });
    await expect(destination).not.toHaveClass(/is-drop-target/);
    await expect(destination).toHaveCSS('outline-style', 'none');
    await page.mouse.move(dropBox.x + 28, dropBox.y + 12, { steps: 5 });
    await page.mouse.move(dropBox.x + 32, dropBox.y + 12);
    await expect(destination).toHaveClass(/is-drop-target/);
    await history.screenshot({ path: testInfo.outputPath('project-drop-' + theme + '.png') });
    await page.mouse.up();
    await expect(destination).not.toHaveClass(/is-drop-target/);
    expect((await membership).postDataJSON()).toEqual({ projectId: project.id });
    expect(moves).toHaveLength(3);
    pinFixture = false;
    await page.goto(
      `${fixture.url}conversation-entry.html?workspace-page&sidebar-collapsed&theme=${theme}`
    );
    await expect(history).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      `${fixture.url}conversation-entry.html?existing&workspace-page&history-open&theme=${theme}`
    );
    await expect(history).toBeVisible();
    const mobile = await sidebarGeometry(history);
    expect(mobile.left).toBe(0);
    expect(mobile.bottom).toBe(0);
    expect(mobile.width).toBeLessThan(390);
    expect(mobile.radius).toBe('0px');
    await expectHistoryTitles();
    await expect(create).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(searchControl).not.toHaveCSS('background-color', hoverFill);
    await expectCreateAlignedToHeading();
    await page.screenshot({ path: testInfo.outputPath(`hosted-history-mobile-${theme}.png`) });
    pinFixture = true;
    chatPins.splice(0, chatPins.length, ...chats);
    await expect(loose.first()).toHaveAttribute('draggable', 'false');
    const trigger = loose.first().locator('.history-more-button');
    await loose.first().locator('.history-open').focus();
    await page.keyboard.press('Tab');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
    await page.getByRole('menuitem', { name: 'Move down' }).press('Enter');
    await expect.poll(() => moves.length).toBe(4);
    await expect(loose.first()).toContainText('Another chat');
    await expect(loose.nth(1).locator('.history-more-button')).toBeFocused();
    expect(moves[3]).toMatchObject({ position: 'after', projectId: null });
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'Move down' })).toBeDisabled();
    await page.getByRole('menuitem', { name: 'Move up' }).press('Enter');
    await expect(loose.first()).toContainText('Current chat');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Move down' }).press('Enter');
    await expect.poll(() => moves.length).toBe(6);
    await searchInput.focus();
    lastMove.resolve();
    await expect(loose.first()).toContainText('Another chat');
    await expect(searchInput).toBeFocused();
    pinFixture = false;

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(
      `${fixture.url}conversation-entry.html?existing&workspace-page&files-open&theme=${theme}`
    );
    await expect(assets.locator('.file-directory-chevron')).toHaveCSS('transition-duration', '0s');
    await assets.click();
    await reports.click();
    await expect(summary).toBeVisible();
    await expectFileDensity(28);
    await files.screenshot({ path: testInfo.outputPath(`hosted-file-tree-mobile-${theme}.png`) });
    await page.setViewportSize({ width: 320, height: 640 });
    const enlarged = await page.addStyleTag({ content: ':root { font-size: 200% !important; }' });
    for (const item of [assets, summary]) {
      const icon = (await item.locator('.file-type-icon').boundingBox())!;
      const label = (await item.locator('.file-name').boundingBox())!;
      expect(icon.x + icon.width).toBeLessThanOrEqual(label.x);
      expect(label.width).toBeGreaterThan(0);
    }
    const list = files.locator('.files-list');
    expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await enlarged.evaluate((style) => style.parentNode?.removeChild(style));
    await page.setViewportSize({ width: 390, height: 844 });
    await deleteFolder.click();
    await expect(confirmFolder).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(`delete-folder-${theme}.png`),
      animations: 'disabled'
    });
    await confirmFolder.click();
    await expect(page.getByText(/Could not delete the folder/)).toBeVisible();
    await expect(summary).toBeVisible();
    await expect(
      files.getByRole('button', { name: 'assets/notes.txt', exact: true })
    ).toBeVisible();
    await expect(deleteFolder).toBeEnabled();
    expect(deleted).toEqual(['assets']);
    await assets.click();
    await expect(files.getByRole('button', { name: 'assets/notes.txt', exact: true })).toHaveCount(
      0
    );
  });

  for (const placement of ['header', 'body']) {
    test(`Inactive Workspace Tabs blend into the ${placement} strip in ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(
        `${fixture.url}workspace-tabs.html?layout=boundary&placement=${placement}&theme=${theme}&locale=en-US`
      );
      const tabs = page.locator('.workspace-tab');
      const pinned = tabs.nth(1);
      const inactive = tabs.nth(2);
      const active = tabs.first();
      const { primary, secondary } = await active.evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        probe.style.color = 'var(--mar-text-primary)';
        const primary = getComputedStyle(probe).color;
        probe.style.color = 'var(--mar-text-secondary)';
        const secondary = getComputedStyle(probe).color;
        probe.remove();
        return { primary, secondary };
      });
      const title = (tab: Locator) => tab.locator('.workspace-tab-content > span');
      await expect(pinned.getByRole('button', { name: 'Unpin Workspace two' })).toBeVisible();
      await page.mouse.move(1200, 800);
      for (const tab of [pinned, inactive]) {
        await expect(title(tab)).toHaveCSS('color', secondary);
        await expect(tab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(tab).toHaveCSS('background-image', 'none');
      }
      await expect(title(active).locator('[data-mar-icon="workspace"]')).toBeVisible();
      await expect(title(active)).toHaveCSS('color', primary);
      await expect(active.locator('small')).toHaveCSS('color', secondary);
      await expect(active).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await inactive.hover();
      await expect(inactive).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(title(inactive)).toHaveCSS('color', secondary);
      await inactive.locator('[role="tab"]').focus();
      await expect(inactive.locator('[role="tab"]')).toBeFocused();
      await expect(title(inactive)).toHaveCSS('color', secondary);
      await inactive.locator('[role="tab"]').press('Enter');
      await expect(inactive.locator('[role="tab"]')).toHaveAttribute('aria-selected', 'true');
      await expect(title(inactive)).toHaveCSS('color', primary);
      await page.mouse.move(1200, 800);
      await expect(title(active)).toHaveCSS('color', secondary);
      await expect(active).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const strip = page.locator('.workspace-tabs');
      await strip.evaluate((element) => {
        element.scrollLeft = 120;
      });
      await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
      expect(
        await inactive.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(box.left + 12, box.y + box.height / 2));
        })
      ).toBe(true);
      await page.locator('.workspace-tab-strip').screenshot({
        path: testInfo.outputPath(`workspace-tabs-${placement}-${theme}.png`)
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(title(inactive)).toHaveCSS('color', primary);
      await expect(title(pinned)).toHaveCSS('color', secondary);
      await expect(title(active)).toHaveCSS('color', secondary);
    });
  }
}

for (const width of [1280, 390]) {
  test(`Project memory can be reviewed and updated without a clear action at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 820 });
    let projectSummary = 'Initial decision';
    let memoryRevision = 1;

    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/conversation-projects')
        return route.fulfill({
          json: {
            items: [{ id: 'beta', name: 'Beta', pinnedAt: null, createdAt: 1 }],
            nextCursor: null
          }
        });
      if (path === '/api/conversations')
        return route.fulfill({ json: makeConversationDirectoryPage([]) });
      if (path === '/api/conversation-templates') return route.fulfill({ json: { templates: [] } });
      if (path === '/api/conversation-projects/beta/memory') {
        if (route.request().method() !== 'GET') {
          const data = route.request().postDataJSON();
          expect(data.revision).toBe(memoryRevision++);
          expect(route.request().method()).toBe('POST');
          projectSummary = data.request;
        }
        return route.fulfill({
          json: {
            personalEnabled: true,
            systemEnabled: true,
            summary: projectSummary,
            revision: memoryRevision
          }
        });
      }

      return route.fulfill({ json: {} });
    });
    await page.goto(
      `${fixture.url}conversation-entry.html?workspace-page&history-open&theme=daylight`
    );
    const project = page.locator('.conversation-project-toggle').filter({ hasText: 'Beta' });
    await expect(project).toBeVisible();
    await project.hover();
    await project.locator('..').locator('.conversation-project-more-button').click();
    await page.getByRole('menuitem', { name: 'Project memory' }).click();
    const memory = page.getByRole('dialog', { name: /Project memory/ });
    await expect(memory).toContainText('Initial decision');
    await expect(memory.getByRole('switch')).toHaveCount(0);
    await memory.getByRole('textbox').fill('Updated decision');
    await memory.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(memory).toContainText('Updated decision');
    await expect(memory.getByRole('button', { name: 'Clear project memory' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(memory).toBeHidden();
  });
}
