import { fixture } from './support/workbench-style-fixture.js';
import { expect, test, type Page } from '@playwright/test';

test('Narrow Workspace picker keeps refresh, create and select actions visible with distinct icons', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(fixture.url + 'workbench-style.html?theme=daylight');
  await page.getByRole('button', { name: 'Open directory picker' }).click();
  const actions = page
    .getByRole('dialog', { name: 'Register Workspace' })
    .locator('.workspace-picker-toolbar-actions button');
  await expect(actions).toHaveCount(3);
  for (const [index, name] of ['refresh', 'folder-add', 'check'].entries()) {
    const action = actions.nth(index);
    await expect(action).toBeInViewport({ ratio: 1 });
    await expect(action).toHaveAccessibleName(/.+/u);
    await expect(action.locator('[data-mar-icon="' + name + '"]')).toBeVisible();
  }
});

function setFixtureWorkspaceConnection(page: Page, connected: boolean) {
  return page.evaluate((online) => {
    (
      window as typeof window & { setWorkspaceConnection: (connected: boolean) => void }
    ).setWorkspaceConnection(online);
  }, connected);
}
test('Desktop Workspace overflow hides and restores unread while the menu stays open', async ({
  page
}) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(
    `${fixture.url}workbench-style.html?locale=en-US&offline=1&unread=1&tab-overflow=1`
  );
  const offline = page.locator('.workspace-offline-placeholder');
  await expect(offline).toBeVisible();
  await setFixtureWorkspaceConnection(page, true);
  const tab = page.locator('.workspace-tab[data-tab-id="node:offline"]');
  const tabUnread = tab.locator('.workspace-tab-unread');
  await expect(tabUnread).toBeVisible();
  await page.getByRole('button', { name: 'All open workspaces', exact: true }).click();
  const item = page
    .getByRole('menuitem')
    .filter({ has: page.getByText('Workspace', { exact: true }) });
  const menuUnread = item.locator('.workspace-tab-unread');
  await expect(menuUnread).toBeVisible();

  await setFixtureWorkspaceConnection(page, false);
  await expect(offline).toBeVisible();
  await expect(item).toBeVisible();
  await expect(menuUnread).toHaveCount(0);
  await expect(tabUnread).toHaveCount(0);

  await setFixtureWorkspaceConnection(page, true);
  await expect(menuUnread).toBeVisible();
  await expect(tabUnread).toBeVisible();
});
for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`Workspace connection feedback is singular and restrictions stay neutral in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `${fixture.url}workbench-style.html?theme=${theme}&offline=1&network-offline=1&unread=1`
      );
      const offline = page.locator('.workspace-offline-placeholder');
      await expect(offline).toBeVisible();
      await expect(offline).toContainText('Connection interrupted');
      const tab = page.locator('.workspace-tab[data-tab-id="node:offline"]');
      await expect(tab).toBeVisible();
      await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
      await expect(
        page.locator('.readonly-banner, .workspace-recovery-panel, .mar-message')
      ).toHaveCount(0);
      await offline.screenshot({ path: testInfo.outputPath('network-offline.png') });
      await setFixtureWorkspaceConnection(page, true);
      await expect(offline).toHaveCount(0);
      await expect(tab.locator('.workspace-tab-unread')).toBeVisible();
      await expect(page.locator('.workspace-recovery-panel')).toBeVisible();
      await expect(page.locator('.mar-message')).toHaveCount(0);

      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&offline=1&restriction=1`);
      const notice = page.locator('.readonly-banner');
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute('role', 'status');
      await expect(notice).toContainText('disabled');
      await expect(notice.locator('[data-mar-icon="info"]')).toBeVisible();
      await expect(notice).toHaveCSS('border-radius', width < 768 ? '8px' : '6px');
      const surface = (await page.locator('.session-layout').boundingBox())!;
      const box = (await notice.boundingBox())!;
      expect(box.x - surface.x).toBeGreaterThanOrEqual(8);
      expect(surface.x + surface.width - box.x - box.width).toBeGreaterThanOrEqual(8);
      await notice.screenshot({ path: testInfo.outputPath('workspace-restriction.png') });
    });

    test(`Workspace recovery stays compact and centered in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&workspace-recovery=1`);
      const panel = page.locator('.workspace-selection-panel');
      const failure = panel.locator('[role="status"]');
      const retry = panel.getByRole('button');
      await expect(failure).toBeVisible();
      await expect(panel.locator('.mar-ui-empty')).toHaveCount(0);
      await expect(retry).toHaveClass(/mar-ui-button--inline/);
      await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(retry).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
      await expect(retry).toHaveCSS('border-bottom-color', 'rgba(0, 0, 0, 0)');
      const outer = (await panel.boundingBox())!;
      const content = (await panel.locator('.workspace-recovery-state').boundingBox())!;
      expect(Math.abs(content.x + content.width / 2 - outer.x - outer.width / 2)).toBeLessThan(2);
      expect(Math.abs(content.y + content.height / 2 - outer.y - outer.height / 2)).toBeLessThan(2);
      const retryBounds = await retry.boundingBox();
      expect(retryBounds).not.toBeNull();
      await page.screenshot({ path: testInfo.outputPath('workspace-recovery.png') });
      await retry.click();
      const busyRetry = panel.getByRole('button', { name: 'Loading', exact: true });
      const ring = busyRetry.locator('.mar-read-loading-indicator');
      await expect(busyRetry).toBeFocused();
      await expect(busyRetry).toHaveAttribute('aria-busy', 'true');
      await expect(ring).toBeVisible();
      await expect.poll(() => busyRetry.boundingBox()).toEqual(retryBounds);
      const ringBounds = (await ring.boundingBox())!;
      expect(
        Math.abs(ringBounds.x + ringBounds.width / 2 - (retryBounds!.x + retryBounds!.width / 2))
      ).toBeLessThan(1);
      expect(
        Math.abs(ringBounds.y + ringBounds.height / 2 - (retryBounds!.y + retryBounds!.height / 2))
      ).toBeLessThan(1);
      await expect(failure).toBeHidden();
      await expect(panel.locator('.mar-busy-indicator')).toHaveCount(1);
      await expect(panel.locator('.mar-page-loading-state')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('workspace-recovery-retrying.png') });
      await page.keyboard.press('Enter');
      expect(
        await page.evaluate(() =>
          (
            window as typeof window & { failWorkspaceRecoveryRead: () => number }
          ).failWorkspaceRecoveryRead()
        )
      ).toBe(1);
      await expect(failure).toBeVisible();
      await expect(retry).toBeFocused();
      await expect(retry).not.toHaveAttribute('aria-busy', 'true');
    });

    test(`Offline Workspace retries with centered text in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/terminals**', (route) => route.fulfill({ json: { terminals: [] } }));
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&offline=1&unread=1`);
      const offline = page.locator('.workspace-offline-placeholder');
      await expect(offline).toBeVisible();
      const tab = page.locator('.workspace-tab[data-tab-id="node:offline"]');
      await expect(tab).toBeVisible();
      await expect(tab.locator('.workspace-tab-unread')).toHaveCount(0);
      await expect(offline).toHaveAttribute('role', 'status');
      const retry = offline.getByRole('button', { name: 'Node offline. Retry' });
      await expect(retry).toBeInViewport({ ratio: 1 });
      await expect(offline.locator('svg')).toHaveCount(0);
      let reads = 0;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route('**/api/nodes', async (route) => {
        reads++;
        await pending;
        await route.fulfill({ json: { nodes: [{ connected: true }] } });
      });
      try {
        await retry.focus();
        await retry.press('Enter');
        await expect(retry).toHaveAttribute('aria-busy', 'true');
        await expect(retry).toBeDisabled();
        await expect(retry).toHaveText('Node offline. Retry');
        await expect(offline.locator('svg, .mar-busy-indicator')).toHaveCount(0);
        await retry.press('Enter');
        await offline.screenshot({ path: testInfo.outputPath('offline-retry.png') });
      } finally {
        release();
      }
      await expect(offline).toHaveCount(0);
      expect(reads).toBe(1);
      await expect(tab.locator('.workspace-tab-unread')).toBeVisible();
    });

    test(`Session row feedback stays immediate in ${theme} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/terminals**', (route) => route.fulfill({ json: { terminals: [] } }));
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}`);
      const sessions = page.getByRole('region', { name: 'Session fixture' });
      const selected = sessions.locator('.session-row.selected');
      const idle = sessions.locator('.session-row').filter({ hasText: 'idle' });
      await expect(selected).toHaveCSS('transition-duration', '0s');
      await expect(idle).toHaveCSS('transition-duration', '0s');
      const selectionColor = await selected.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      expect(selectionColor).not.toBe('rgba(0, 0, 0, 0)');
      await selected.hover();
      await expect(selected).toHaveCSS('background-color', selectionColor);
      await page.mouse.move(0, 0);
      await expect(idle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await idle.hover();
      const hoverColor = await idle.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      expect(hoverColor).not.toBe('rgba(0, 0, 0, 0)');
      expect(hoverColor).not.toBe(selectionColor);
      await page.mouse.move(0, 0);
      const link = idle.locator('.session-link');
      await page.keyboard.press('Tab');
      await link.focus();
      await expect(link).toBeFocused();
      expect(await link.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
      await expect(link).not.toHaveCSS('outline-style', 'none');
      expect(
        await link.evaluate((element) => parseFloat(getComputedStyle(element).outlineWidth))
      ).toBeGreaterThan(0);
      await expect(idle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await link.click();
      await expect(idle).toHaveClass(/selected/u);
      await expect(idle).toHaveCSS('background-color', selectionColor);
      await expect(sessions.locator('.mar-session-activity')).toHaveCount(1);
    });
  }
  for (const width of [768, 1280, 1440, 390]) {
    test(`Workbench controls preserve selection, spacing and scrolling in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      let terminalCount = 0;
      await page.route('**/api/terminals**', (route) =>
        route.fulfill({
          json:
            route.request().method() === 'POST'
              ? {
                  terminal: {
                    id: `terminal-${++terminalCount}`,
                    nodeId: 'node',
                    workspaceId: 'workspace',
                    profileId: 'bash',
                    state: 'RUNNING',
                    latestSequence: 0
                  }
                }
              : { terminals: [] }
        })
      );
      await page.goto(
        `${fixture.url}workbench-style.html?theme=${theme}${width === 768 ? '&multipleProfiles=1' : ''}`
      );
      const offline = page.locator('.workspace-offline-placeholder');
      await expect(offline).toBeVisible();
      const message = page.locator('.workspace-offline-message');
      expect((await message.boundingBox())!.width).toBeLessThanOrEqual(380);
      const outer = (await offline.boundingBox())!;
      const inner = (await message.boundingBox())!;
      expect(Math.abs(inner.y + inner.height / 2 - outer.y - outer.height / 2)).toBeLessThan(2);
      const tabs = page.getByRole('region', { name: 'Workspace tab fixture' }).getByRole('tab');
      await tabs.nth(1).click();
      await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
      const activeTab = page
        .getByRole('region', { name: 'Workspace tab fixture' })
        .locator('.workspace-tab.active');
      const selectionRadius = width < 768 ? '10px' : '8px';
      await expect(activeTab).toHaveCSS('border-radius', selectionRadius);
      await expect(activeTab).toHaveCSS('box-shadow', 'none');
      const selected = await activeTab.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      expect(selected).not.toBe('rgba(0, 0, 0, 0)');
      await page.locator('.workspace-group-toggle').click();
      const plain = page.getByRole('button', { name: 'plain', exact: true });
      const grouped = page.getByRole('button', { name: 'grouped', exact: true });
      for (const row of [
        page.locator('.tree-node-row').first(),
        plain.locator('..'),
        page.locator('.session-row').first()
      ]) {
        await row.hover();
        const rowBackground = await row.evaluate(
          (element) => getComputedStyle(element).backgroundColor
        );
        expect(rowBackground).not.toBe('rgba(0, 0, 0, 0)');
        const action = row.locator('.tree-more-button, .session-more-button');
        await action.hover();
        await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(row).toHaveCSS('background-color', rowBackground);
      }
      const indent = (await grouped.boundingBox())!.x - (await plain.boundingBox())!.x;
      expect(indent).toBeCloseTo(16, 0);
      const sessions = page.locator('.session-list');
      await expect(sessions.locator('.mar-session-activity')).toHaveCount(1);
      await expect(sessions.locator('.session-row.selected')).toHaveCSS(
        'border-radius',
        selectionRadius
      );
      await expect(sessions.locator('.session-row.selected')).toHaveCSS('box-shadow', 'none');
      const search = page.locator('.session-search-button');
      await search.click();
      await expect(page.getByLabel('Session action', { exact: true })).toHaveText('refresh');
      await page.getByLabel('Set fixture search').fill('review');
      await search.click();
      await expect(page.getByLabel('Session action', { exact: true })).toHaveText('search:review');
      await expect(search).toHaveAccessibleName(/search/iu);
      await page.getByRole('button', { name: 'Open directory picker' }).click();
      const picker = page.getByRole('dialog', { name: 'Register Workspace' });
      await expect(picker.locator('.workspace-picker-toolbar-actions button')).toHaveCount(3);
      for (const button of await picker.locator('.workspace-picker-toolbar-actions button').all()) {
        const bounds = (await button.boundingBox())!;
        expect(bounds.width).toBeGreaterThanOrEqual(28);
        expect(bounds.height).toBeCloseTo(width < 768 ? 32 : 30, 2);
        await expect(button.locator('svg')).toHaveCount(1);
      }
      const rowColors = await picker.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-text-primary)';
        element.append(probe);
        const style = getComputedStyle(probe);
        probe.style.backgroundColor = 'var(--mar-fill-row-hover)';
        const hover = style.backgroundColor;
        probe.style.backgroundColor = 'var(--mar-fill-selection)';
        const colors = { hover, selected: style.backgroundColor, color: style.color };
        probe.remove();
        return colors;
      });
      const transparent = 'rgba(0, 0, 0, 0)';
      expect(rowColors.hover).not.toBe(transparent);
      expect(rowColors.selected).not.toBe(transparent);
      const rows = picker.locator('.workspace-directory-list > li');
      const pendingRow = rows.filter({ hasText: 'new-workspace' });
      const directoryRow = rows.filter({
        has: page.getByRole('button', { name: 'example', exact: true })
      });
      const selectDirectory = directoryRow.getByRole('button', { name: 'example', exact: true });
      await selectDirectory.hover();
      await expect(directoryRow).toHaveCSS('background-color', rowColors.hover);
      await expect(selectDirectory).toHaveCSS('background-color', transparent);
      await directoryRow.getByRole('button', { name: 'Open example' }).hover();
      await expect(directoryRow).toHaveCSS('background-color', rowColors.hover);
      for (const [row, name, select] of [
        [pendingRow, 'Cancel new directory', undefined],
        [directoryRow, 'Open example', selectDirectory]
      ] as const) {
        await select?.click();
        const button = row.getByRole('button', { name });
        await button.hover();
        await expect(row).toHaveCSS('background-color', rowColors.selected);
        await expect(button).toHaveCSS('background-color', transparent);
        await expect(button).toHaveCSS('color', rowColors.color);
        await page.mouse.move(0, 0);
        await page.keyboard.press('Tab');
        await button.focus();
        await expect(button).toHaveCSS('background-color', transparent);
        await expect(button).toHaveCSS('outline-width', '2px');
      }
      await expect(pendingRow).toHaveCount(0);
      await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
      const strip = page.locator('.workbench-aside-tabs .mar-tab-strip');
      await expect(strip.getByRole('tab')).toHaveCount(4);
      expect(await strip.evaluate((element) => element.scrollWidth >= element.clientWidth)).toBe(
        true
      );
      expect((await strip.boundingBox())!.height).toBeGreaterThan(24);
      await expect(strip).toHaveCSS('overflow-x', 'auto');
      const terminal = page.getByRole('region', { name: 'Terminal fixture' });
      await expect(terminal.getByRole('heading', { name: 'Terminal', exact: true })).toBeVisible();
      await expect(terminal.locator('.admin-terminal')).toHaveCSS('border-top-width', '1px');
      await expect(terminal.getByRole('combobox')).toHaveCount(0);
      await terminal.getByRole('button', { name: 'Expand terminal', exact: true }).click();
      await terminal.locator('.terminal-tab-add').click();
      await expect(terminal.getByRole('tab', { name: 'Terminal 1', exact: true })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await expect(terminal.locator('.terminal-tab.active')).toHaveCSS(
        'border-radius',
        selectionRadius
      );
      await expect(terminal.locator('.terminal-tab.active')).toHaveCSS('box-shadow', 'none');
      const terminalSelection = await terminal
        .locator('.terminal-tab.active')
        .evaluate((element) => getComputedStyle(element).backgroundColor);
      const terminalClose = terminal.locator('.terminal-tab.active .terminal-tab-close');
      await terminalClose.hover();
      await expect(terminalClose).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(terminal.locator('.terminal-tab.active')).toHaveCSS(
        'background-color',
        terminalSelection
      );
      const add = terminal.locator('.terminal-tab-add');
      await add.hover();
      const hoverBackground = await add.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'var(--mar-action-hover-overlay)';
        element.append(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      });
      await expect(add).toHaveCSS('background-color', hoverBackground);
      await expect(add).toHaveCSS('border-radius', selectionRadius);
      await expect(terminal.locator('.admin-terminal-body')).toBeVisible();
      if (width >= 768) {
        const chrome = await terminal.evaluate((element) => {
          const bounds = (selector: string) =>
            element.querySelector(selector)!.getBoundingClientRect();
          const header = bounds('.admin-terminal-header');
          const tab = bounds('.terminal-tab.active');
          const title = bounds('h2');
          const actions = bounds('.admin-terminal-actions');
          return {
            height: bounds('.admin-terminal-body').top - header.top,
            tabHeight: tab.height,
            titleCenter: title.y + title.height / 2,
            tabCenter: tab.y + tab.height / 2,
            actionsCenter: actions.y + actions.height / 2,
            titleGap: tab.left - title.right,
            actionsGap: actions.left - bounds('.terminal-tabs').right
          };
        });
        expect(chrome.height).toBeLessThanOrEqual(36);
        expect(chrome.tabHeight).toBeGreaterThanOrEqual(26);
        expect(chrome.tabHeight).toBeLessThanOrEqual(28);
        expect(Math.abs(chrome.titleCenter - chrome.tabCenter)).toBeLessThan(1);
        expect(Math.abs(chrome.actionsCenter - chrome.tabCenter)).toBeLessThan(1);
        expect(chrome.titleGap).toBeGreaterThanOrEqual(6);
        expect(chrome.actionsGap).toBeGreaterThanOrEqual(6);
      }
      const background = await page.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-terminal-background)';
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(terminal.locator('.xterm-scrollable-element')).toHaveCSS(
        'background-color',
        background
      );
      await terminal.screenshot({ path: testInfo.outputPath('terminal.png') });
      await terminal.locator('.terminal-tab-add').click();
      await expect(terminal.getByRole('tab', { name: 'Terminal 2', exact: true })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      const firstTerminal = terminal.getByRole('tab', { name: 'Terminal 1', exact: true });
      await firstTerminal.focus();
      await page.keyboard.press('Enter');
      await expect(firstTerminal).toHaveAttribute('aria-selected', 'true');
      await terminal.getByRole('button', { name: 'Close terminal 2', exact: true }).click();
      await expect(terminal.getByRole('tab')).toHaveCount(1);
      if (width === 768) {
        for (let index = 0; index < 8; index += 1) {
          await terminal.locator('.terminal-tab-add').click();
        }
        const terminalTabs = terminal.locator('.terminal-tabs');
        expect(
          await terminalTabs.evaluate((element) => element.scrollWidth > element.clientWidth)
        ).toBe(true);
        await terminal.getByRole('tab').last().scrollIntoViewIfNeeded();
        const bounds = (await terminalTabs.boundingBox())!;
        const actions = (await terminal.locator('.admin-terminal-actions').boundingBox())!;
        expect(bounds.x + bounds.width).toBeLessThan(actions.x);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true
        );
        await terminal.evaluate((element: HTMLElement) => {
          element.style.width = 'calc(100vw - var(--mar-workbench-sidebar-total-width))';
        });
        const narrowTabs = (await terminalTabs.boundingBox())!;
        expect(narrowTabs.width).toBeGreaterThanOrEqual(120);
        const narrowTerminal = (await terminal.boundingBox())!;
        const narrowActions = (await terminal.locator('.admin-terminal-actions').boundingBox())!;
        expect(narrowActions.x + narrowActions.width).toBeLessThanOrEqual(
          narrowTerminal.x + narrowTerminal.width
        );
        const title = (await terminal.locator('h2').boundingBox())!;
        expect(narrowTabs.y).toBeGreaterThanOrEqual(title.y + title.height);
        expect(
          (await terminal.locator('.admin-terminal-header').boundingBox())!.height
        ).toBeLessThanOrEqual(76);
        await terminal.getByRole('tab').last().scrollIntoViewIfNeeded();
        await terminal.getByRole('tab').last().click();
        await expect(terminal.getByRole('tab').last()).toHaveAttribute('aria-selected', 'true');
        await terminal.locator('.terminal-tab.active .terminal-tab-close').click();
        await expect(terminal.getByRole('tab')).toHaveCount(8);
        await terminal.locator('.terminal-tab-add').click();
        await expect(terminal.getByRole('tab')).toHaveCount(9);
        await terminal.screenshot({ path: testInfo.outputPath('terminal-narrow.png') });
      }
      await terminal.getByRole('button', { name: 'Collapse terminal', exact: true }).click();
      await expect(terminal.getByRole('tab').first()).toBeHidden();
    });
  }
}
for (const theme of ['daylight', 'dark']) {
  test(`Files Watch and refresh share one visible loading feedback in ${theme}`, async ({
    page
  }, testInfo) => {
    let reads = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      if (new URL(route.request().url()).pathname.endsWith('/files') && ++reads === 1) await gate;
      await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&overlapping-watch=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    const watchStatus = inspector.locator('.watch-status [role="status"]');
    await expect(watchStatus).toContainText('Loading…');
    await expect(watchStatus).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(watchStatus).toHaveCSS('border-top-width', '0px');
    await expect(watchStatus).toHaveCSS('cursor', 'default');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const [statusBox, inspectorBox] = await Promise.all([
        watchStatus.boundingBox(),
        inspector.locator('.workbench-aside').boundingBox()
      ]);
      expect(statusBox!.width).toBeLessThan(inspectorBox!.width / 2);
      await inspector
        .locator('.workbench-aside')
        .screenshot({ path: testInfo.outputPath(`files-initial-${width}.png`) });
    }
    await page.setViewportSize({ width: 1280, height: 844 });
    await inspector.getByRole('button', { name: 'Refresh files', exact: true }).click();
    await expect.poll(() => reads).toBe(1);
    await expect(inspector.locator('.watch-status')).toHaveCount(1);
    await expect(inspector.locator('.watch-status [data-mar-icon="loading-action"]')).toHaveCount(
      1
    );
    await expect(
      inspector
        .getByRole('button', { name: 'Refresh files', exact: true })
        .locator('[data-mar-icon="loading-action"]')
    ).toHaveCount(0);
    release?.();
    await expect(inspector.locator('.watch-status')).toHaveCount(1);
  });

  test(`Files retry uses a muted busy state and retains focus in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let reads = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      if (new URL(route.request().url()).pathname.endsWith('/files')) {
        if (++reads === 1)
          return route.fulfill({
            status: 503,
            json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
          });
        await gate;
      }
      await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&file-root=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector.getByRole('button', { name: 'Refresh files', exact: true }).click();
    const retry = inspector.locator('button.files-read-retry');
    await expect(retry).toHaveClass(/failed/);
    await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(retry).toHaveCSS('border-top-width', '0px');
    await expect(retry).toHaveCSS('cursor', 'pointer');
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('files-failed.png') });
    await retry.focus();
    await retry.press('Enter');
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry).not.toHaveClass(/failed/);
    const filesLoadingIcon = retry.locator('[data-mar-icon="loading-action"]');
    const filesFeedbackFontSize = await retry.evaluate((el) => getComputedStyle(el).fontSize);
    await expect(filesLoadingIcon).toHaveCSS('width', filesFeedbackFontSize);
    await expect(filesLoadingIcon).toHaveCSS('height', filesFeedbackFontSize);
    await expect(retry.locator('.mar-inline-loading')).toHaveCSS('column-gap', '4px');
    const mutedColor = await page.locator('body').evaluate((body) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-text-secondary)';
      probe.style.position = 'fixed';
      probe.style.visibility = 'hidden';
      body.append(probe);
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value;
    });
    await expect(retry).toHaveCSS('color', mutedColor);
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('files-retrying.png') });
    release?.();
    await expect(retry).toHaveCount(0);
    await inspector.locator('.file-display-filter input').fill('unmatched-file');
    await expect(inspector.locator('.file-tree-empty')).toBeVisible();
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('files-empty.png') });
    await expect(retry).toHaveCount(0);
  });

  test(`Git History classifies branches and file changes in ${theme}`, async ({
    page
  }, testInfo) => {
    const parents = ['main', 'green', 'cyan', 'amber', 'neutral', 'red'];
    const commit = (hash: string, incoming: string[] = [], refs: string[] = []) => ({
      hash,
      parents: incoming,
      subject: hash === 'merge' ? 'Merge worktree branches' : `Update ${hash} worktree`,
      authorName: 'Author',
      authorEmail: 'a@example.test',
      committedAt: 1,
      refs
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/git/history')) {
        await route.fulfill({
          json: {
            commits: [
              commit('merge', parents, ['main']),
              ...parents.map((hash) => commit(hash, [], hash === 'green' ? ['origin/feature'] : []))
            ]
          }
        });
      } else if (path.includes('/git/commits/') && path.endsWith('/files')) {
        await route.fulfill({
          json: {
            files: [
              { path: 'src/added.ts', change: 'ADDED' },
              { path: 'src/modified.ts', change: 'MODIFIED' },
              { path: 'src/removed.ts', change: 'DELETED' }
            ]
          }
        });
      } else if (path.endsWith('/git/refs')) await route.fulfill({ json: { refs: [] } });
      else if (path.endsWith('/git/fetch')) await route.fulfill({ json: { fetchFailed: false } });
      else if (path.endsWith('/changes')) await route.fulfill({ json: { changes: [] } });
      else await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector.getByRole('tab', { name: 'Git History', exact: true }).click();
    const history = inspector.locator('.git-history');
    const merge = history
      .locator('.history-commit-row')
      .filter({ hasText: 'Merge worktree branches' });
    const green = merge.locator('path.history-graph-color-1');
    const greenStroke = theme === 'daylight' ? 'rgb(0, 107, 52)' : 'rgb(113, 228, 154)';
    await expect(green).toHaveCSS('stroke', greenStroke);
    const mainLane = merge.locator('path.history-graph-color-0');
    const branchRefs = history.locator('.history-ref');
    const blue = theme === 'daylight' ? 'rgb(39, 103, 173)' : 'rgb(82, 155, 238)';
    await expect(mainLane).toHaveCSS('stroke', blue);
    await expect(branchRefs).toHaveText(['main', 'origin/feature']);
    await expect(branchRefs.nth(0)).toHaveCSS('color', blue);
    await expect(branchRefs.nth(1)).toHaveCSS('color', blue);
    const refAppearance = () =>
      branchRefs.first().evaluate((element) => {
        const style = getComputedStyle(element);
        const row = element.closest('.history-commit-header')!;
        const ancestry: string[] = [];
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          ancestry.unshift(getComputedStyle(parent).backgroundColor);
        }
        const canvas = document.createElement('canvas').getContext('2d')!;
        const luminance = (...layers: string[]) => {
          canvas.clearRect(0, 0, 1, 1);
          for (const layer of layers) {
            canvas.fillStyle = layer;
            canvas.fillRect(0, 0, 1, 1);
          }
          const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
          const linear = (channel: number) => {
            const v = channel / 255;
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          };
          return 0.2126 * linear(r!) + 0.7152 * linear(g!) + 0.0722 * linear(b!);
        };
        const contrast = (a: number, b: number) =>
          (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const surface = luminance(...ancestry);
        const fill = luminance(...ancestry, style.backgroundColor);
        const hasOutline =
          style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0;
        const outline = luminance(...ancestry, style.backgroundColor, style.outlineColor);
        return {
          background: style.backgroundColor,
          outline: style.outlineColor,
          rowBackground: getComputedStyle(row).backgroundColor,
          textContrast: contrast(luminance(style.color), fill),
          fillContrast: contrast(fill, surface),
          boundaryContrast: hasOutline ? contrast(outline, surface) : 1
        };
      });
    const normalRef = await refAppearance();
    expect(normalRef.fillContrast).toBeGreaterThan(1.06);
    expect(normalRef.textContrast).toBeGreaterThanOrEqual(4.5);
    expect(normalRef.boundaryContrast).toBeGreaterThanOrEqual(1.5);
    await merge.hover();
    const hoveredRef = await refAppearance();
    expect(hoveredRef.rowBackground).not.toBe(normalRef.rowBackground);
    expect(hoveredRef.textContrast).toBeGreaterThanOrEqual(4.5);
    expect(hoveredRef.boundaryContrast).toBeGreaterThanOrEqual(1.5);
    const lanes = await merge
      .locator('path.history-graph-edge')
      .evaluateAll((paths) => paths.map((path) => getComputedStyle(path).stroke));
    expect(new Set(lanes).size).toBe(6);
    await merge.click();
    await history.getByRole('button', { name: 'src', exact: true }).click();
    const modified = history.locator('.history-file-status[data-file-change="MODIFIED"]');
    const warning = theme === 'daylight' ? 'rgb(133, 74, 0)' : 'rgb(248, 203, 114)';
    await expect(modified).toHaveCSS('color', warning);
    await page.mouse.move(0, 0);
    await history.screenshot({ path: testInfo.outputPath('git-branches-and-files.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(branchRefs.nth(1)).toBeVisible();
    const mobileRef = await refAppearance();
    expect(mobileRef.textContrast).toBeGreaterThanOrEqual(4.5);
    expect(mobileRef.boundaryContrast).toBeGreaterThanOrEqual(1.5);
    await history.screenshot({ path: testInfo.outputPath('git-branch-labels-mobile.png') });
    await page.locator('html').evaluate((root) => {
      root.style.setProperty('--mar-color-git-graph-main', '#9454c0');
      root.style.setProperty('--mar-ui-color-success-text', '#aabbcc');
    });
    await expect(mainLane).toHaveCSS('stroke', 'rgb(148, 84, 192)');
    await expect(branchRefs.nth(0)).toHaveCSS('color', 'rgb(148, 84, 192)');
    await expect(branchRefs.nth(1)).toHaveCSS('color', 'rgb(148, 84, 192)');
    const customRef = await refAppearance();
    expect(customRef.background).not.toBe(mobileRef.background);
    expect(customRef.outline).not.toBe(mobileRef.outline);
    await expect(green).toHaveCSS('stroke', greenStroke);
    await expect(history.locator('.history-file-status[data-file-change="ADDED"]')).toHaveCSS(
      'color',
      'rgb(170, 187, 204)'
    );
  });

  test(`Git History auto-append and in-place failures in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let historyReads = 0;
    let fileReads = 0;
    let releaseHistory: (() => void) | undefined;
    let releaseAppend!: () => void;
    let releaseFiles: (() => void) | undefined;
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    const filesGate = new Promise<void>((resolve) => {
      releaseFiles = resolve;
    });
    const appendGate = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    const commit = (hash: string) => ({
      hash,
      parents: [],
      subject: `subject ${hash}`,
      authorName: 'Author',
      authorEmail: 'a@example.test',
      committedAt: 1,
      refs: []
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/git/history')) {
        historyReads += 1;
        if (historyReads === 3) await appendGate;
        if (historyReads === 1 || historyReads === 3)
          await route.fulfill({
            status: 503,
            json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
          });
        else {
          if (historyReads === 2) await historyGate;
          await route.fulfill({
            json: {
              commits: [commit(historyReads === 2 ? 'first' : 'second')],
              nextCursor: historyReads === 2 ? 'cursor' : null
            }
          });
        }
      } else if (path.includes('/git/commits/') && path.endsWith('/files')) {
        if (++fileReads === 1)
          await route.fulfill({
            status: 503,
            json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
          });
        else {
          await filesGate;
          await route.fulfill({ json: { files: [{ path: 'src/main.ts', change: 'MODIFIED' }] } });
        }
      } else if (path.endsWith('/git/refs')) await route.fulfill({ json: { refs: [] } });
      else if (path.endsWith('/git/fetch')) await route.fulfill({ json: { fetchFailed: false } });
      else if (path.endsWith('/changes')) await route.fulfill({ json: { changes: [] } });
      else await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector.evaluate((element) => {
      (element as HTMLElement).style.height = '360px';
    });
    await inspector.getByRole('tab', { name: 'Git History', exact: true }).click();
    let retry = inspector.locator('button.history-load-more');
    await expect(retry).toHaveAttribute('aria-description', /NODE_OFFLINE/);
    await retry.click();
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    releaseHistory?.();
    await expect(inspector.locator('.history-list')).toContainText('subject first');
    await expect(inspector.locator(':scope .git-history > [role="status"]')).toHaveText('Loading…');
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('history-append-loading.png') });
    releaseAppend();
    await expect(retry).toBeVisible();
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('history-append-failed.png') });
    await page.waitForTimeout(150);
    expect(historyReads).toBe(3);
    await retry.click();
    await expect(inspector.locator('.history-list')).toContainText('subject second');
    expect(historyReads).toBe(4);
    await inspector.locator('.history-commit').filter({ hasText: 'subject first' }).click();
    retry = inspector.locator('.history-files button');
    await expect(retry).toHaveAttribute('aria-description', /NODE_OFFLINE/);
    await retry.click();
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry.locator('[data-mar-icon="loading-action"]')).toHaveCSS(
      'width',
      await retry.evaluate((el) => getComputedStyle(el).fontSize)
    );
    await inspector
      .locator('.workbench-aside')
      .screenshot({ path: testInfo.outputPath('history-commit-retrying.png') });
    releaseFiles?.();
    await expect(inspector.locator('.history-files')).toContainText('src');
    await expect(inspector.getByLabel('File operation feedback')).toHaveText('');
    expect(fileReads).toBe(2);
    await inspector
      .locator('.workbench-aside-tabs button')
      .filter({ hasText: /^Search$/ })
      .click();
    await page.waitForTimeout(150);
    expect(historyReads).toBe(4);
    expect(fileReads).toBe(2);
  });

  for (const operation of ['refresh', 'branch'] as const) {
    test(`History ${operation} failure preserves pending commit files in ${theme}`, async ({
      page
    }, testInfo) => {
      let historyReads = 0;
      let filesStarted = false;
      let releaseHistory!: () => void;
      const historyGate = new Promise<void>((resolve) => {
        releaseHistory = resolve;
      });
      let releaseFiles: (() => void) | undefined;
      const filesGate = new Promise<void>((resolve) => {
        releaseFiles = resolve;
      });
      await page.route('**/api/workspaces/workspace/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/git/history')) {
          if (++historyReads !== 2)
            await route.fulfill({
              json: {
                commits: [
                  {
                    hash: historyReads === 1 ? 'old' : 'new',
                    parents: [],
                    subject: historyReads === 1 ? 'old subject' : 'new subject',
                    authorName: 'Author',
                    authorEmail: 'a@example.test',
                    committedAt: 1,
                    refs: []
                  }
                ],
                nextCursor: null
              }
            });
          else {
            await historyGate;
            await route.fulfill({
              status: 503,
              json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
            });
          }
        } else if (path.includes('/git/commits/') && path.endsWith('/files')) {
          filesStarted = true;
          await filesGate;
          await route.fulfill({
            json: { files: [{ path: 'still-readable.txt', change: 'MODIFIED' }] }
          });
        } else if (path.endsWith('/git/refs'))
          await route.fulfill({
            json: {
              refs: ['develop', 'feature/compact-workbench-controls', 'next'].map((name) => ({
                name: `refs/heads/${name}`,
                kind: 'LOCAL',
                displayName: name,
                hash: 'a'.repeat(40),
                current: false
              }))
            }
          });
        else if (path.endsWith('/git/fetch')) await route.fulfill({ json: { fetchFailed: false } });
        else if (path.endsWith('/changes')) await route.fulfill({ json: { changes: [] } });
        else await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
      });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
      const inspector = page.getByRole('region', { name: 'Inspector fixture' });
      await inspector.getByRole('tab', { name: 'Git History', exact: true }).click();
      await inspector.locator('.history-commit-row').filter({ hasText: 'old subject' }).click();
      await expect.poll(() => filesStarted).toBe(true);
      const files = inspector.locator('.history-files');
      await expect(files.getByRole('status')).toContainText('Loading…');
      if (operation === 'refresh') {
        const refresh = inspector.getByRole('button', { name: 'Refresh Git history', exact: true });
        await refresh.click();
        await expect(refresh).toHaveAttribute('aria-busy', 'true');
      } else {
        const branch = inspector.getByRole('combobox', { name: 'Select Git branch' });
        await branch.click();
        const options = page.getByRole('listbox', { name: 'Select Git branch' });
        const next = options.getByRole('option', { name: 'next', exact: true });
        await options.screenshot({ path: testInfo.outputPath('git-branch-options.png') });
        await expect(branch).toHaveCSS('font-size', '13px');
        await expect(next).toHaveCSS('font-size', '13px');
        await next.click();
        await expect(inspector.locator('.git-history > .mar-region-status')).toHaveText('Loading…');
        await expect(inspector.locator('.git-history > .mar-region-status')).not.toHaveClass(
          /mar-region-status--center/
        );
      }
      await expect(files.getByRole('status')).toBeVisible();
      releaseHistory();
      await expect(inspector.locator('.history-load-more')).toContainText('Failed to load. Retry');
      await expect(files.getByRole('button', { name: 'Failed to load. Retry' })).toHaveCount(0);
      await expect(files.getByRole('status')).toContainText('Loading…');
      releaseFiles?.();
      await expect(files.getByRole('button', { name: 'still-readable.txt' })).toBeVisible();
      await expect(files.getByRole('button', { name: 'Failed to load. Retry' })).toHaveCount(0);
      await inspector.getByRole('button', { name: 'Failed to load. Retry', exact: true }).click();
      await expect(inspector.locator('.history-commit-row')).toContainText('new subject');
      await expect(files).toHaveCount(0);
      expect(historyReads).toBe(3);
    });
  }

  test(`Content search failures retry without duplicate notices in ${theme}`, async ({
    page
  }, testInfo) => {
    let searches = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      if (!route.request().url().includes('/content/search')) {
        await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
      } else if (++searches === 2) {
        await route.fulfill({
          status: 503,
          json: {
            error: { code: 'NODE_OFFLINE', message: 'Node unavailable', requestId: 'test-request' }
          }
        });
      } else {
        if (searches === 1) await initialGate;
        if (searches === 3) await gate;
        await route.fulfill({
          json: {
            search: {
              matches:
                searches === 4
                  ? []
                  : [{ path: 'src/main.ts', line: 2, column: 7, preview: 'const needle = true;' }],
              truncated: false
            }
          }
        });
      }
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&content-search=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    async function captureSearchState(name: string): Promise<void> {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await inspector
          .locator('.workbench-aside')
          .screenshot({ path: testInfo.outputPath(`search-${name}-${width}.png`) });
      }
      await page.setViewportSize({ width: 1280, height: 844 });
    }
    await inspector
      .locator('.workbench-aside-tabs button')
      .filter({ hasText: /^Search$/ })
      .click();
    const input = inspector.getByRole('textbox', { name: 'Search file contents', exact: true });
    await input.fill('needle');
    await input.press('Enter');
    const first = inspector.locator('.content-search-state.mar-region-status--center');
    await expect(first).toHaveText('Loading…');
    await expect(inspector.locator('[data-mar-icon="loading-action"]')).toHaveCount(1);
    await captureSearchState('initial');
    releaseInitial();
    await expect(inspector.locator('.content-search-results button')).toHaveCount(1);
    await input.press('Enter');
    const retry = inspector.locator('button.watch-status');
    await expect(retry).toBeVisible();
    await expect(retry).toHaveClass(/mar-ui-button--inline/);
    await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await retry.hover();
    await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(retry).toHaveAttribute('aria-description', /NODE_OFFLINE/);
    await expect(inspector.locator('.content-search-results button')).toHaveCount(1);
    await expect(inspector.getByLabel('File operation feedback')).toHaveText('');
    await expect(inspector.locator('.content-search-state')).toHaveCSS('padding-top', '8px');
    await captureSearchState('failed');
    await retry.click();
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry).not.toHaveClass(/failed/);
    await expect(inspector.locator('[data-mar-icon="loading-action"]')).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 844 });
    const searchFeedbackFontSize = await retry.evaluate((el) => getComputedStyle(el).fontSize);
    await expect(retry.locator('[data-mar-icon="loading-action"]')).toHaveCSS(
      'width',
      searchFeedbackFontSize
    );
    await expect(inspector.locator('.content-search-state')).toHaveCSS('padding-top', '8px');
    await captureSearchState('retrying');
    release?.();
    await expect(retry).toHaveCount(0);
    await expect(inspector.locator('.content-search-results button')).toHaveCount(1);
    expect(searches).toBe(3);
    await input.fill('not-found');
    await input.press('Enter');
    await expect(inspector.locator('.file-search-empty')).toBeVisible();
    await captureSearchState('empty');
  });
}
