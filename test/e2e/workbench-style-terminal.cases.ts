import { fixture } from './support/workbench-style-fixture.js';
import { grantClipboardPermissions } from './support/clipboard.js';
import { expect, test } from '@playwright/test';
import {
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  json,
  mockConsoleApi
} from './support/web-console-api.js';

for (const width of [1280, 390]) {
  test(`late-mounted Files uses compact rows and reveals the selected file without taking focus at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${fixture.url}workbench-style.html?late-tree=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    const files = inspector.getByRole('tab', { name: 'Files', exact: true });
    await files.click();
    const selected = inspector.getByRole('treeitem', { name: /file-450\.ts/ });
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    await expect(selected.locator('.tree-name')).toHaveCSS('font-size', '13px');
    await expect(selected.locator('..')).toHaveCSS('height', width < 768 ? '26px' : '24px');
    await expect(inspector.getByRole('tree')).toHaveCSS(
      'height',
      `${501 * (width < 768 ? 26 : 24)}px`
    );
    await expect
      .poll(() =>
        selected.evaluate((row) => {
          const tree = row.closest('.workspace-file-tree')!;
          const visible = tree.getBoundingClientRect();
          const bounds = row.getBoundingClientRect();
          return bounds.top >= visible.top && bounds.bottom <= visible.bottom;
        })
      )
      .toBe(true);
    await expect(files).toBeFocused();
  });
}
for (const width of [1280, 390]) {
  test(`Closing the last embedded terminal preserves the new-terminal action at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    let opens = 0;
    const closes: string[] = [];
    await page.route('**/api/terminals**', (route) => {
      if (route.request().method() === 'DELETE') {
        closes.push(new URL(route.request().url()).pathname);
        return route.fulfill({ json: {} });
      }
      if (route.request().method() === 'POST')
        return route.fulfill({
          json: {
            terminal: {
              id: `terminal-${++opens}`,
              workspaceId: 'workspace',
              profileId: 'bash',
              state: 'RUNNING',
              latestSequence: 0
            }
          }
        });
      return route.fulfill({ json: { terminals: [] } });
    });
    await page.goto(`${fixture.url}workbench-style.html?embedded-terminal`);
    const terminal = page.getByRole('region', { name: 'Terminal fixture' });
    const add = terminal.getByRole('button', { name: 'New terminal', exact: true });
    await expect(terminal.getByRole('tab', { name: 'Terminal 1', exact: true })).toBeVisible();
    await expect(terminal.getByRole('heading', { name: 'Terminal', exact: true })).toHaveCount(0);
    await expect(terminal.getByRole('region', { name: 'Terminal', exact: true })).toBeVisible();
    await expect(terminal.getByRole('tablist', { name: 'Terminal list' })).toBeVisible();
    for (const count of [1, 2]) {
      await terminal.getByRole('button', { name: 'Close terminal 1', exact: true }).click();
      await expect(terminal.getByRole('tab')).toHaveCount(0);
      await expect(add).toBeVisible();
      await expect(add).toHaveText('New terminal');
      await expect(add).toBeEnabled();
      expect(opens).toBe(count);
      expect(closes).toHaveLength(count);
      await terminal.screenshot({ path: test.info().outputPath(`terminal-empty-${width}.png`) });
      await add.click();
      await expect(terminal.getByRole('tab', { name: 'Terminal 1', exact: true })).toBeVisible();
      expect(opens).toBe(count + 1);
    }
    await expect(terminal.locator('.admin-terminal-content')).toBeVisible();
  });
}
for (const theme of ['daylight', 'dark']) {
  test(`Terminal capability is not confused with temporary unavailability in ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.route('**/api/terminals**', (route) =>
      route.fulfill({
        json:
          route.request().method() === 'POST'
            ? {
                terminal: {
                  id: 'terminal-one',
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
      `${fixture.url}workbench-style.html?embedded-terminal&terminal-capability&theme=${theme}`
    );
    const add = page.getByRole('button', { name: 'New terminal', exact: true });
    await expect(add).toBeEnabled();
    for (const mode of ['unknown', 'disabled', 'unsupported'] as const) {
      await page.mouse.move(0, 0);
      await page.evaluate(
        (mode) =>
          (
            window as unknown as Window & {
              setFixtureTerminalAvailability(mode: 'unknown' | 'unsupported' | 'disabled'): void;
            }
          ).setFixtureTerminalAvailability(mode),
        mode
      );
      await expect(add).toBeDisabled();
      await add.scrollIntoViewIfNeeded();
      await add.hover();
      await expect(page.getByRole('tooltip')).toHaveText(
        mode === 'unsupported'
          ? 'You do not have permission to access this resource.'
          : 'New terminal'
      );
      await expect(page.getByRole('tooltip')).not.toContainText('PERMISSION_DENIED');
    }
  });
}
test('Pane model shortcut uses the focused Composer and preserves the draft', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}workbench-style.html?composer=1`);
  const composer = page.locator('.composer textarea');
  await composer.fill('kept draft');
  await composer.press('Alt+m');
  await expect(page.locator('.composer-model-effort-select [role=combobox]')).toBeFocused();
  await expect(composer).toHaveValue('kept draft');
});
test('Browser is available in the Aside menu without a conversation header shortcut', async ({
  page
}) => {
  const shortcut = page.getByRole('button', {
    name: 'Open a website in MAR',
    exact: true,
    includeHidden: true
  });
  for (const width of [1600, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture.url}workbench-style.html?composer=1&browser=1`);
    const tools = page.getByRole('group', { name: 'Workspace tools', exact: true });
    const add = page.getByRole('button', { name: 'Add Aside tab' });
    const toggle = tools.getByRole('button', { name: 'Open auxiliary workspace' });
    await expect(tools).toBeVisible();
    await expect(tools.getByRole('button', { name: 'Open session list', exact: true })).toHaveCount(
      width === 390 ? 1 : 0
    );
    await expect(add.or(toggle).first()).toBeVisible();
    if (width === 1600 && (await add.isVisible())) {
      await tools.getByRole('button', { name: 'Collapse auxiliary workspace' }).click();
      await expect(add).toBeHidden();
    }
    await toggle.click();
    await expect(add).toBeVisible();
    await expect(shortcut).toHaveCount(0);
    await add.click();
    await page.getByRole('menuitem', { name: 'Browser', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Browser', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
  }
});
for (const mobile of [false, true]) {
  test.describe(mobile ? 'Mobile' : 'Desktop', () => {
    test.use({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1600, height: 900 },
      isMobile: async ({ browserName }, use) => use(mobile && browserName !== 'firefox'),
      hasTouch: mobile
    });

    test('Aside session header keeps session actions but not workspace navigation', async ({
      page
    }) => {
      await mockConsoleApi(page, 'MANAGED', ['history.read'], [], 'DIRECTORY');
      const session = {
        id: 'aside-session',
        workspaceId: 'plain',
        runner: 'mar-agent',
        externalSessionId: 'native-aside-session',
        customTitle: 'Aside session'
      };
      const historyText = 'Aside conversation history';
      await page.route('**/api/agent-sessions/aside-session?nodeId=node', (route) =>
        json(route, { session })
      );
      await page.route(/\/api\/workspaces\/plain\/watch(?:\?.*)?$/u, (route) =>
        fulfillMockWorkspaceWatch(page, route, session, 'DIRECTORY', [])
      );
      await page.route(/\/api\/agent-sessions\/aside-session\/watch(?:\?.*)?$/u, (route) =>
        route.request().method() === 'DELETE'
          ? json(route, { released: true })
          : fulfillMockSessionWatch(page, route, session, {
              kind: 'session-watch-snapshot',
              sequence: 1,
              session,
              runs: [],
              queue: { version: 0, paused: false, items: [] },
              context: null,
              conversation: {
                unit: 'SEGMENT',
                source: 'official',
                readAt: 1,
                latestVisibleAt: 1,
                nextCursor: null,
                snapshotSequence: 1,
                segments: [
                  {
                    id: 'aside-turn:segment:0',
                    sessionId: session.id,
                    turnId: 'aside-turn',
                    runId: null,
                    index: 0,
                    status: 'SUCCEEDED',
                    startedAt: 1,
                    completedAt: 1,
                    items: [
                      {
                        id: 'aside-message',
                        sessionId: session.id,
                        turnId: 'aside-turn',
                        runId: null,
                        parentItemId: null,
                        sourceSequence: null,
                        revision: 1,
                        kind: 'assistant_message',
                        status: 'COMPLETED',
                        startedAt: 1,
                        completedAt: 1,
                        payload: { text: historyText, format: 'markdown', model: null }
                      }
                    ]
                  }
                ]
              }
            })
      );
      await page.goto(`${fixture.url}workbench-style.html?composer&aside-session&locale=en-US`);
      const aside = page.locator('.workspace-aside');
      const asideHeader = aside.locator('.conversation-header');
      const mainHeader = page.locator('.conversation-header').filter({
        has: page.getByRole('heading', { name: 'New session', exact: true })
      });
      const listName = 'Open session list';
      const toggleName = /^(Open|Collapse) auxiliary workspace$/u;
      const mainToggle = mainHeader.getByRole('button', { name: toggleName });
      const back = aside.getByRole('button', { name: 'Close workspace tools' });

      // Opening the fixture session also opens the mobile Aside. Main is only tappable after Back.
      await expect(aside.getByRole('tab', { selected: true })).toBeVisible();
      await expect(
        asideHeader.getByRole('button', { name: 'Aside session', exact: true })
      ).toBeVisible();
      await expect(aside.getByText(historyText, { exact: true })).toBeVisible();
      await expect(
        asideHeader.getByRole('button', { name: 'View collaboration network' })
      ).toBeVisible();
      await expect(
        asideHeader.getByRole('button', { name: listName, includeHidden: true })
      ).toHaveCount(0);
      await expect(
        asideHeader.getByRole('button', { name: toggleName, includeHidden: true })
      ).toHaveCount(0);

      if (mobile) {
        await back.tap();
        await expect(aside).toBeHidden();
        await mainToggle.tap();
        await expect(
          asideHeader.getByRole('button', { name: 'Aside session', exact: true })
        ).toBeVisible();
        await back.tap();
        await expect(aside).toBeHidden();
        await mainHeader.getByRole('button', { name: listName }).tap();
        await expect(page.getByRole('complementary', { name: 'Workspace sessions' })).toBeVisible();
      } else {
        await expect(mainHeader.getByRole('button', { name: listName })).toHaveCount(0);
        await mainToggle.click();
        await expect(aside).toBeHidden();
        await mainToggle.click();
        await expect(asideHeader).toBeVisible();
      }
    });
  });
}
test('Manual session dragging immediately takes over activity reorder motion', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    let moves = 0;
    Element.prototype.animate = function (keyframes, options) {
      const animation = animate.call(this, keyframes, options);
      if (this.classList.contains('mar-session-reorder-item')) {
        animation.pause();
        document.documentElement.dataset.sessionMoves = String(++moves);
      }
      return animation;
    };
  });
  await page.goto(`${fixture.url}workbench-style.html?session-reorder=1`);
  const list = page.getByRole('region', { name: 'Session fixture' });
  const titles = list.locator('.session-link strong');
  await expect(titles).toHaveText(['pinned-one', 'pinned-two', 'pinned-three', 'active', 'idle']);
  await list.getByRole('button', { name: 'Advance session activity' }).click();
  await expect(titles).toHaveText(['pinned-one', 'pinned-two', 'pinned-three', 'idle', 'active']);
  await expect(page.locator('html')).toHaveAttribute('data-session-moves', '2');
  await list.locator('.session-list').evaluate((element) => {
    element.addEventListener('pointerdown', () => {
      element.setAttribute(
        'data-animations-at-pointerdown',
        String(Array.from(element.children).flatMap((row) => row.getAnimations()).length)
      );
    });
  });
  const source = list.locator('li').filter({ hasText: 'pinned-one' });
  const target = list.locator('li').filter({ hasText: 'pinned-two' });
  await source.dragTo(target, {
    targetPosition: { x: 30, y: (await target.boundingBox())!.height - 3 }
  });
  await expect(list.locator('.session-list')).toHaveAttribute(
    'data-animations-at-pointerdown',
    '0'
  );
  await expect(titles).toHaveText(['pinned-two', 'pinned-one', 'pinned-three', 'idle', 'active']);
  await expect(page.locator('html')).toHaveAttribute('data-session-moves', '2');
  expect(
    await list
      .locator('.session-list')
      .evaluate(
        (element) => Array.from(element.children).flatMap((row) => row.getAnimations()).length
      )
  ).toBe(0);

  await list.getByRole('button', { name: 'Advance session activity' }).click();
  await expect(titles).toHaveText(['pinned-two', 'pinned-one', 'pinned-three', 'active', 'idle']);
  await expect(page.locator('html')).toHaveAttribute('data-session-moves', '4');
});
test('Resource tree distinguishes inserting a workspace from moving it into a group', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}workbench-style.html?resource-drop=1&theme=daylight`);
  const tree = page.getByRole('region', { name: 'Workspace tree fixture' });
  const source = tree.getByRole('button', { name: 'plain', exact: true });
  const row = tree.getByRole('button', { name: 'other', exact: true }).locator('..');
  const group = tree.getByRole('button', { name: /Team/ });
  await source.dispatchEvent('dragstart');
  const bounds = (await row.boundingBox())!;
  await row.dispatchEvent('dragover', { clientY: bounds.y + 2 });
  const marker = (target: typeof row, edge: 'top' | 'bottom') =>
    target.evaluate((element, side) => {
      const style = getComputedStyle(element, '::after');
      return {
        width: style.getPropertyValue(`border-${side}-width`),
        style: style.getPropertyValue(`border-${side}-style`),
        color: style.getPropertyValue(`border-${side}-color`)
      };
    }, edge);
  const inactive = { width: '0px', style: 'none' };
  const active = { style: 'solid', color: 'rgb(23, 78, 158)' };
  expect(await marker(row, 'top')).toEqual({ ...active, width: '2px' });
  expect(await marker(row, 'bottom')).toMatchObject(inactive);
  await group.dispatchEvent('dragenter');
  await row.dispatchEvent('dragleave', { relatedTarget: await group.elementHandle() });
  expect(await marker(group, 'top')).toEqual({ ...active, width: '1px' });
  expect(await marker(group, 'bottom')).toEqual({ ...active, width: '1px' });
  expect(await marker(row, 'top')).toMatchObject(inactive);
  await group.dispatchEvent('dragleave');
  expect(await marker(group, 'top')).toMatchObject(inactive);
});
for (const { sourceId, targetId, after, expected } of [
  { sourceId: 'one', targetId: 'three', after: false, expected: ['two', 'one', 'three'] },
  { sourceId: 'one', targetId: 'three', after: true, expected: ['two', 'three', 'one'] },
  { sourceId: 'three', targetId: 'one', after: false, expected: ['three', 'one', 'two'] },
  { sourceId: 'three', targetId: 'one', after: true, expected: ['one', 'three', 'two'] },
  { sourceId: 'one', targetId: 'two', after: false, expected: ['one', 'two', 'three'] },
  { sourceId: 'two', targetId: 'one', after: true, expected: ['one', 'two', 'three'] }
]) {
  test(`Pinned session drop matches the ${after ? 'bottom' : 'top'} line: ${sourceId} to ${targetId}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const theme = after ? 'dark' : 'daylight';
    await page.goto(`${fixture.url}workbench-style.html?session-reorder=1&theme=${theme}`);
    const list = page.getByRole('region', { name: 'Session fixture' });
    const source = list.locator('li').filter({ hasText: `pinned-${sourceId}` });
    const target = list.locator('li').filter({ hasText: `pinned-${targetId}` });
    const bounds = (await target.boundingBox())!;
    await source.hover();
    await page.mouse.down();
    await page.mouse.move(bounds.x + 30, bounds.y + (after ? bounds.height - 3 : 3), { steps: 5 });
    // Chromium needs a second move to deliver native dragover after dragstart.
    await page.mouse.move(bounds.x + 31, bounds.y + (after ? bounds.height - 3 : 3));
    await expect(target).toHaveClass(/drag-over-pinned/);
    const marker = (side: string) =>
      target.evaluate(
        (row, edge) => getComputedStyle(row, '::after').getPropertyValue(`border-${edge}`),
        side
      );
    expect(await marker(after ? 'bottom' : 'top')).toBe(
      after ? '1px solid rgb(117, 183, 255)' : '1px solid rgb(23, 78, 158)'
    );
    expect(await marker(after ? 'top' : 'bottom')).toMatch(/^0px none /u);
    expect(await target.evaluate((row) => row.classList.contains('drag-over-pinned-after'))).toBe(
      after
    );
    await page.mouse.up();
    await expect(list.locator('.session-link strong')).toHaveText([
      ...expected.map((id) => `pinned-${id}`),
      'active',
      'idle'
    ]);
    await expect(list.locator('.drag-over-pinned')).toHaveCount(0);
  });
}
test('Pinned session markers clear outside a valid row without canceling the drag', async ({
  page
}) => {
  await page.goto(`${fixture.url}workbench-style.html?session-reorder=1&theme=dark`);
  const list = page.getByRole('region', { name: 'Session fixture' });
  const source = list.locator('li').filter({ hasText: 'pinned-one' });
  const target = list.locator('li').filter({ hasText: 'pinned-three' });
  const unpinned = list.locator('li').filter({ hasText: 'idle' });
  const marker = list.locator('.drag-over-pinned');
  const bounds = (await target.boundingBox())!;
  const overTarget = () => target.dispatchEvent('dragover', { clientY: bounds.y + 2 });

  await source.dispatchEvent('dragstart');
  await overTarget();
  await expect(marker).toHaveCount(1);
  await target.locator('.session-link').dispatchEvent('dragleave', {
    relatedTarget: await target.locator('.session-row').elementHandle()
  });
  await expect(marker).toHaveCount(1);
  await target.dispatchEvent('dragleave');
  await expect(marker).toHaveCount(0);
  await overTarget();
  await expect(marker).toHaveCount(1);
  await source.dispatchEvent('dragover');
  await expect(marker).toHaveCount(0);
  await overTarget();
  await expect(marker).toHaveCount(1);
  await unpinned.dispatchEvent('dragover');
  await expect(marker).toHaveCount(0);
  await overTarget();
  await expect(marker).toHaveCount(1);
  await source.dispatchEvent('dragend');
  await expect(marker).toHaveCount(0);
});
for (const scenario of [
  {
    width: 1280,
    locale: 'en-US',
    theme: 'daylight',
    copy: 'Copy absolute path',
    relative: 'Copy relative path',
    refresh: 'Refresh files'
  },
  {
    width: 390,
    locale: 'zh-CN',
    theme: 'dark',
    copy: '复制绝对路径',
    relative: '复制相对路径',
    refresh: '刷新文件'
  }
]) {
  test(`File tree copies absolute paths for files, folders and the root at ${scenario.width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: scenario.width, height: 900 });
    await grantClipboardPermissions(page.context());
    await page.route('**/api/workspaces/workspace/**', (route) =>
      route.fulfill({
        json: {
          files: {
            entries: [
              { path: 'notes.txt', name: 'notes.txt', kind: 'FILE', size: 24 },
              { path: 'src', name: 'src', kind: 'DIRECTORY', size: null }
            ],
            nextCursor: null
          }
        }
      })
    );
    await page.goto(
      `${fixture.url}workbench-style.html?file-root=1&locale=${scenario.locale}&theme=${scenario.theme}`
    );
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    const feedback = inspector.getByLabel('File operation feedback');
    await inspector.getByRole('button', { name: scenario.refresh, exact: true }).click();
    await test.step('Keep the file action focus outline clear of row clipping', async () => {
      await page.mouse.move(0, 0);
      await inspector.locator('[data-file-path="."]').press('ArrowDown');
      const folder = inspector.locator('[data-file-path="src"]');
      await expect(folder).toBeFocused();
      await page.keyboard.press('Tab');
      const shell = folder.locator('..');
      const more = shell.locator('button.file-tree-more');
      await expect(more).toBeFocused();
      await expect(more).toHaveCSS('outline-style', 'solid');
      await expect(shell).toHaveCSS('overflow', 'visible');
    });
    const menu = async (path: string) => {
      await expect(page.getByRole('menuitem', { name: scenario.copy, exact: true })).toBeHidden();
      const row = inspector.locator(`[data-file-path="${path}"]`);
      if (scenario.width === 390) {
        await row
          .locator('..')
          .getByRole('button', { name: /更多操作/u })
          .click();
      } else {
        await row.click({ button: 'right' });
      }
    };
    for (const [path, absolute] of [
      ['.', '/home/example/my-agent-roam'],
      ['src', '/home/example/my-agent-roam/src'],
      ['notes.txt', '/home/example/my-agent-roam/notes.txt']
    ]) {
      await test.step(`Copy ${path}`, async () => {
        await menu(path!);
        const relativeAction = page.getByRole('menuitem', { name: scenario.relative, exact: true });
        const absoluteAction = page.getByRole('menuitem', { name: scenario.copy, exact: true });
        await expect(relativeAction.locator('[data-mar-icon="path-relative"]')).toBeVisible();
        await expect(absoluteAction.locator('[data-mar-icon="path-absolute"]')).toBeVisible();
        if (path === '.') {
          const relativeGlyph = relativeAction.locator('svg');
          const iconSize = scenario.width < 768 ? '17px' : '16px';
          await expect(relativeGlyph).toHaveCSS('width', iconSize);
          await expect(absoluteAction.locator('svg')).toHaveCSS('width', iconSize);
          await expect(relativeGlyph.locator('circle')).toHaveCount(1);
          await expect(absoluteAction.locator('circle')).toHaveCount(0);
          const geometry = await relativeGlyph.evaluate((element) => {
            const svg = element as SVGSVGElement;
            const dot = svg.querySelector('circle')!.getBBox();
            const slash = svg.querySelectorAll('path')[1]!;
            const halfStroke = parseFloat(getComputedStyle(slash).strokeWidth) / 2;
            const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
            return {
              dotDiameter: dot.width * scale,
              gap: (slash.getBBox().x - halfStroke - dot.x - dot.width) * scale,
              stroke: getComputedStyle(slash).stroke,
              foreground: getComputedStyle(svg).color
            };
          });
          expect(geometry.dotDiameter).toBeGreaterThanOrEqual(1.2);
          expect(geometry.gap).toBeGreaterThanOrEqual(0.5);
          expect(geometry.stroke).toBe(geometry.foreground);
          await absoluteAction.locator('..').screenshot({
            path: testInfo.outputPath('copy-path-icons.png')
          });
        }
        await page.getByRole('menuitem', { name: scenario.copy, exact: true }).click();
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(absolute);
        await expect(feedback).toHaveAttribute('data-type', 'info');
      });
    }
    await menu('notes.txt');
    await page.getByRole('menuitem', { name: scenario.relative, exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('notes.txt');
    await inspector.getByRole('button', { name: 'Switch root path', exact: true }).click();
    await menu('.');
    await page.getByRole('menuitem', { name: scenario.copy, exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('/home/other/my-agent-roam');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new DOMException('Clipboard access denied', 'NotAllowedError');
          }
        }
      });
    });
    await menu('.');
    await page.getByRole('menuitem', { name: scenario.copy, exact: true }).click();
    await expect(feedback).toHaveAttribute('data-type', 'error');
    await inspector.getByRole('button', { name: 'Clear root path', exact: true }).click();
    await menu('notes.txt');
    await expect(page.getByRole('menuitem', { name: scenario.copy, exact: true })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    await expect(
      page
        .getByRole('menuitem', { name: scenario.copy, exact: true })
        .locator('[data-mar-icon="path-absolute"]')
    ).toBeVisible();
    await expect(
      page.getByRole('menuitem', { name: scenario.relative, exact: true })
    ).not.toHaveAttribute('aria-disabled', 'true');
  });
}
for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`List empty and initial loading states are centered in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/terminals**', (route) => route.fulfill({ json: { terminals: [] } }));
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&list-state=main`);
      // Give the standalone sidebar a bounded pane like the product grid.
      await page.addStyleTag({
        content: `
          [aria-label="Session fixture"] > .conversation-sidebar,
          [aria-label="Workspace tree fixture"] { height: 360px; }
        `
      });
      const sessions = page.getByRole('region', { name: 'Session fixture' });
      const state = sessions.getByRole('combobox', { name: 'Set fixture list state' });
      const empty = sessions.locator('.sidebar-empty');
      for (const group of ['main', 'child']) {
        await state.selectOption(group);
        await expect(empty).toBeVisible();
        await expect(empty).toHaveCSS('text-align', 'center');
        await expect(empty).toContainText(group === 'main' ? 'main' : 'child');
      }
      await sessions.getByRole('textbox', { name: 'Set fixture search' }).fill('unmatched');
      await expect(empty).toContainText('No matching');
      await expect(empty).toHaveCSS('text-align', 'center');
      await state.selectOption('searching');
      await expect(sessions.locator('.watch-status.is-centered .mar-busy-indicator')).toBeVisible();
      await expect(sessions.locator('button [data-mar-icon="loading-action"]')).toHaveCount(0);
      await expect(empty).toHaveCount(0);
      await state.selectOption('search-failed');
      await expect(sessions.locator('.watch-status')).toHaveCount(0);
      await expect(empty).toHaveCount(0);
      await state.selectOption('loading');
      const loading = sessions.locator('.watch-status:not(.failed)');
      await expect(loading).toBeVisible();
      await sessions
        .locator('.conversation-sidebar')
        .screenshot({ path: testInfo.outputPath('sessions-initial.png') });
      const centerOffset = await loading.evaluate((status) => {
        const sidebar = status.closest<HTMLElement>('.conversation-sidebar')!;
        const controls = status.previousElementSibling!;
        const controlsBottom =
          controls.getBoundingClientRect().bottom +
          parseFloat(getComputedStyle(controls).marginBottom);
        const pane = sidebar.getBoundingClientRect();
        const paddingBottom = parseFloat(getComputedStyle(sidebar).paddingBottom);
        const indicator = status.querySelector('.mar-busy-indicator')!.getBoundingClientRect();
        return {
          x: indicator.x + indicator.width / 2 - (pane.x + pane.width / 2),
          y: indicator.y + indicator.height / 2 - (controlsBottom + pane.bottom - paddingBottom) / 2
        };
      });
      expect(Math.abs(centerOffset.x)).toBeLessThan(1);
      expect(Math.abs(centerOffset.y)).toBeLessThan(1);
      await expect(empty).toHaveCount(0);
      await state.selectOption('failed');
      await expect(sessions.locator('.watch-status.failed')).toBeVisible();
      await expect(sessions.locator('.watch-status.failed')).toHaveCSS('text-align', 'center');
      await expect(sessions.locator('.watch-status.failed')).toHaveClass(/is-centered/);
      await sessions
        .locator('.conversation-sidebar')
        .screenshot({ path: testInfo.outputPath('sessions-failed.png') });
      await expect(empty).toHaveCount(0);

      const tree = page.getByRole('region', { name: 'Workspace tree fixture' });
      await state.selectOption('main');
      await tree.locator('.workspace-tree-filter input').fill('unmatched');
      await expect(tree.locator('.tree-filter-empty')).toBeVisible();
      await expect(tree.locator('.tree-filter-empty')).toHaveCSS('text-align', 'center');
      await tree.screenshot({ path: testInfo.outputPath('tree-filter-empty.png') });
      const treeStatus = tree.getByRole('status');
      for (const [fixtureState, text] of [
        ['loading', 'Loading Nodes…'],
        ['failed', 'Node list unavailable'],
        ['no-nodes', 'No nodes']
      ] as const) {
        await state.selectOption(fixtureState);
        await expect(treeStatus).toHaveText(text);
        await expect(tree.locator('.tree-filter-empty')).toHaveCount(0);
        await expect(treeStatus.locator('[data-mar-icon="loading-action"]')).toHaveCount(
          fixtureState === 'loading' ? 1 : 0
        );
        const position = await treeStatus.evaluate((element) => {
          const panel = element.parentElement!.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(element);
          const content = range.getBoundingClientRect();
          return {
            top: content.top - panel.top,
            centerOffset: content.x + content.width / 2 - (panel.x + panel.width / 2)
          };
        });
        expect(position.top).toBeGreaterThanOrEqual(0);
        expect(position.top).toBeLessThan(24);
        expect(Math.abs(position.centerOffset)).toBeLessThanOrEqual(2);
        await tree.screenshot({ path: testInfo.outputPath(`tree-${fixtureState}.png`) });
      }
      await tree.screenshot({ path: testInfo.outputPath('tree-empty.png') });
      await state.selectOption('unselected');
      await expect(treeStatus).toHaveCount(0);
      await tree.locator('.workspace-tree-filter input').fill('');
      await expect(tree.getByRole('button', { name: 'Node', exact: true })).toBeVisible();
      await expect(tree.locator('.tree-foot')).toBeVisible();
      await state.selectOption('main');
      await expect(tree.locator('.tree-foot')).toHaveCount(0);
      await sessions.getByRole('textbox', { name: 'Set fixture search' }).fill('');
      await expect(empty).toBeVisible();
      const alignment = await empty.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        const panel = element.closest('.conversation-sidebar')!.getBoundingClientRect();
        return Math.abs(text.x + text.width / 2 - (panel.x + panel.width / 2));
      });
      expect(alignment).toBeLessThanOrEqual(1);
      await sessions.screenshot({ path: testInfo.outputPath('session-empty.png') });
    });
  }
}
for (const theme of ['daylight', 'dark']) {
  test(`Unread labels share typography, color and geometry in ${theme}`, async ({ page }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&unread=1`);
      const properties = [
        'color',
        'background-color',
        'border-top-color',
        'border-top-width',
        'border-radius',
        'font-size',
        'font-weight',
        'line-height',
        'padding',
        'height'
      ];
      const reference = page.locator('.session-unread-label').first();
      await expect(reference).toBeVisible();
      const expected = await reference.evaluate(
        (element, properties) =>
          Object.fromEntries(
            properties.map((name) => [name, getComputedStyle(element).getPropertyValue(name)])
          ),
        properties
      );
      for (const selector of ['.workspace-tab-unread', '.session-unread-label']) {
        const badges = page.locator(`${selector}:visible`);
        expect(await badges.count()).toBeGreaterThan(0);
        for (const badge of await badges.all())
          for (const [property, value] of Object.entries(expected))
            await expect(badge).toHaveCSS(property, value);
      }
      await expect(page.locator('.session-state-unread:visible')).toHaveCount(0);
      await page.goto(`${fixture.url}visual-alignment.html?theme=${theme}`);
      await page.locator('.activity-center-trigger').click();
      await page.getByRole('tab', { name: 'Notifications', exact: true }).click();
      const notification = page.locator('.notification-unread-label').first();
      await expect(notification).toBeVisible();
      for (const [property, value] of Object.entries(expected))
        await expect(notification).toHaveCSS(property, value);
    }
  });

  test(`File tree roots use the actual directory instead of the Workspace alias in ${theme}`, async ({
    page
  }) => {
    await page.route('**/api/workspaces/workspace/**', (route) =>
      route.fulfill({
        json: {
          files: {
            entries: [{ path: 'README.md', name: 'README.md', kind: 'FILE', size: 1 }],
            nextCursor: null
          }
        }
      })
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&file-root=1`);
      const inspector = page.getByRole('region', { name: 'Inspector fixture' });
      const root = inspector.locator('[role="treeitem"][data-file-path="."]');
      await expect(root.locator('.tree-name')).toHaveText('my-agent-roam');
      await expect(root).toHaveAccessibleName('/home/example/my-agent-roam');
      if (width >= 768) {
        await root.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        await root.hover();
        await expect(page.getByRole('tooltip')).toHaveText('/home/example/my-agent-roam');
      }
      await root.click();
      await expect(root).toHaveAttribute('aria-expanded', 'false');
      await root.click();
      await expect(root).toHaveAttribute('aria-expanded', 'true');
      const child = inspector.getByRole('treeitem', { name: 'README.md', exact: true });
      await expect(child).toBeVisible();
      await inspector.getByRole('button', { name: 'Clear root path', exact: true }).click();
      await expect(root.locator('.tree-name')).toHaveText('.');
      await expect(root).toHaveAccessibleName('.');
      await expect(child).toBeVisible();
      await inspector.getByRole('button', { name: 'Switch root path', exact: true }).click();
      await expect(root.locator('.tree-name')).toHaveText('my-agent-roam');
      await expect(root).toHaveAccessibleName('/home/other/my-agent-roam');
    }
  });

  test(`Git repository headers keep tags subordinate to file content in ${theme}`, async ({
    page
  }, testInfo) => {
    const change = {
      repositoryPath: '',
      repositoryName: 'my-agent-roam',
      source: 'ROOT',
      path: 'src/main.ts',
      state: 'UNSTAGED',
      change: 'MODIFIED',
      diffAvailable: true
    };
    await page.route('**/api/workspaces/workspace/**', (route) =>
      route.fulfill({
        json: new URL(route.request().url()).pathname.endsWith('/changes')
          ? {
              changes: [change],
              repositories: [
                {
                  repositoryPath: '',
                  repositoryName: 'my-agent-roam',
                  physicalPath: '/home/example/project',
                  source: 'ROOT',
                  current: true,
                  branch: 'develop',
                  status: 'DIRTY',
                  tracking: { upstream: 'origin/develop', ahead: 25, behind: 0 },
                  changes: [change]
                },
                {
                  repositoryPath: 'packages/agent',
                  repositoryName: 'agent',
                  source: 'SUBMODULE',
                  current: false,
                  branch: 'develop',
                  tracking: { upstream: 'origin/develop', ahead: 0, behind: 0 },
                  status: 'CLEAN',
                  changes: []
                },
                {
                  repositoryPath: '',
                  repositoryName: 'review',
                  worktreePath: '/home/example/project/.worktrees/review',
                  physicalPath: '/home/example/project/.worktrees/review',
                  source: 'WORKTREE',
                  current: false,
                  branch: 'feature/long-branch-name',
                  status: 'UNAVAILABLE',
                  locked: true,
                  changes: []
                }
              ]
            }
          : { files: { entries: [], nextCursor: null } }
      })
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
      const inspector = page.getByRole('region', { name: 'Inspector fixture' });
      if (width >= 768) {
        await inspector.evaluate((element) => {
          (element as HTMLElement).style.width = '360px';
        });
      }
      await inspector.getByRole('tab', { name: 'Git Changes', exact: true }).click();
      const headings = inspector.locator('.change-repository-heading');
      await expect(headings).toHaveCount(3);
      const root = headings.first();
      const sessionHeading = page
        .getByRole('region', { name: 'Session fixture' })
        .locator('.session-heading');
      const branchTag = sessionHeading.locator('.workspace-branch-tag');
      const repositoryTag = headings.nth(1).locator('.repository-kind');
      await expect(branchTag).toHaveText('develop');
      await expect(branchTag).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(branchTag).toHaveCSS('padding-inline', '0px');
      await expect(branchTag).toHaveCSS('border-width', '0px');
      await expect(repositoryTag).toHaveCSS('border-top-width', '1px');
      if (width === 1280) {
        await sessionHeading.screenshot({
          path: testInfo.outputPath('session-branch.png'),
          animations: 'disabled'
        });
      }
      const titleRows = headings.locator('.repository-title-row');
      await page.evaluate(() => document.fonts.ready);
      for (const name of await titleRows.locator('strong').all()) {
        const inkClearance = await name.evaluate((element) => {
          const style = getComputedStyle(element);
          const canvas = document.createElement('canvas').getContext('2d')!;
          canvas.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(
            ' '
          );
          const ink = canvas.measureText(element.textContent ?? '');
          const clip = element.getBoundingClientRect();
          const baselineMarker = document.createElement('span');
          baselineMarker.style.cssText =
            'display:inline-block;width:0;height:0;margin:0;padding:0;border:0;' +
            'vertical-align:baseline';
          element.append(baselineMarker);
          const baseline = baselineMarker.getBoundingClientRect().top;
          baselineMarker.remove();
          return {
            top: baseline - ink.actualBoundingBoxAscent - clip.top,
            bottom: clip.bottom - baseline - ink.actualBoundingBoxDescent
          };
        });
        expect(inkClearance.top).toBeGreaterThanOrEqual(0);
        expect(inkClearance.bottom).toBeGreaterThanOrEqual(0);
      }
      const compactSize = width < 768 ? 32 : 30;
      for (const row of await titleRows.all()) {
        expect((await row.boundingBox())!.height).toBeCloseTo(compactSize, 1);
      }
      const refresh = root.getByRole('button', { name: 'Refresh Git changes', exact: true });
      const toggle = root.getByRole('button', { name: 'Changes view', exact: true });
      await expect(root.locator('.repository-title-row .changes-refresh-button')).toHaveCount(1);
      const refreshBounds = (await refresh.boundingBox())!;
      const toggleBounds = (await toggle.boundingBox())!;
      const titleBounds = (await root.locator('.repository-title-row').boundingBox())!;
      expect(refreshBounds.y + refreshBounds.height / 2).toBeCloseTo(
        titleBounds.y + titleBounds.height / 2,
        1
      );
      expect(refreshBounds.x + refreshBounds.width).toBeLessThan(toggleBounds.x);
      expect(toggleBounds.x + toggleBounds.width).toBeCloseTo(titleBounds.x + titleBounds.width, 1);
      expect(refreshBounds.height).toBeCloseTo(compactSize, 1);
      expect(refreshBounds.width).toBeCloseTo(compactSize, 1);
      expect(toggleBounds.width).toBeCloseTo(compactSize, 1);
      await expect(root.locator('.repository-title-row strong')).toHaveCSS('font-weight', '500');
      await expect(root.locator('.repository-title-row strong')).toHaveCSS('font-size', '14px');
      for (const tag of await inspector.locator('.repository-tags-row .mar-ui-tag').all()) {
        await expect(tag).toHaveCSS('height', '18px');
        await expect(tag).toHaveCSS('padding-inline-start', '4px');
        await expect(tag).toHaveCSS('border-radius', '4px');
        await expect(tag).toHaveCSS('font-weight', '400');
        await expect(tag).toHaveCSS('font-size', width < 768 ? '11px' : '12px');
      }
      const colors = await root.evaluate((element, scheme) => {
        const probe = document.createElement('span');
        element.append(probe);
        probe.style.color = 'var(--mar-border-default)';
        const syncBorder = getComputedStyle(probe).color;
        if (scheme !== 'daylight') probe.style.color = 'var(--mar-border-medium)';
        const kindBorder = getComputedStyle(probe).color;
        probe.style.color = 'var(--mar-text-secondary)';
        const secondary = getComputedStyle(probe).color;
        probe.style.color = 'var(--mar-color-git-graph-main)';
        const gitBlue = getComputedStyle(probe).color;
        probe.remove();
        return { kindBorder, syncBorder, secondary, gitBlue };
      }, theme);
      await expect(root.locator('.repository-current')).toHaveCSS('color', colors.secondary);
      for (const selector of ['.repository-kind', '.repository-current']) {
        await expect(root.locator(selector)).toHaveCSS('border-color', colors.kindBorder);
      }
      await expect(root.locator('.repository-sync-tag')).toHaveCSS(
        'border-color',
        colors.syncBorder
      );
      const syncTag = root.locator('.repository-sync-tag');
      const action = headings.nth(1).locator('button.repository-sync-tag');
      await expect(action).toHaveText('↓ 0 ↑ 0');
      expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(24);
      const badge = action.locator('.mar-ui-tag');
      await expect(badge).toHaveCSS('height', '18px');
      await expect(badge).toHaveCSS('color', colors.gitBlue);
      await expect(action).toHaveAccessibleName(/origin\/develop/);
      await action.scrollIntoViewIfNeeded();
      expect(
        await action.evaluate((button) => {
          const box = button.getBoundingClientRect();
          return [box.top + 1, box.bottom - 1].every((y) =>
            button.contains(document.elementFromPoint(box.left + box.width / 2, y))
          );
        })
      ).toBe(true);
      if (width >= 768) {
        await page.keyboard.press('Tab');
        await action.focus();
        await expect(action).toHaveCSS('outline-style', 'solid');
        await action.blur();
        await action.hover();
        await expect(badge).toHaveCSS('border-color', colors.gitBlue);
        await page.mouse.move(0, 0);
        await expect(badge).toHaveCSS('border-color', colors.syncBorder);
      }
      await expect(syncTag).toHaveText('↓ 0 ↑ 25');
      await expect(syncTag).toHaveCSS('color', colors.gitBlue);
      await expect(syncTag).not.toHaveAttribute('title');
      const description = await syncTag.getAttribute('aria-label');
      expect(description).toContain('origin/develop');
      expect(description).toContain('25');
      if (width >= 768) {
        await syncTag.scrollIntoViewIfNeeded();
        // Flush the queued scroll event before hover; scrolling intentionally closes hints.
        await page.evaluate(
          () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        );
        await syncTag.hover();
        const hint = page.locator('.mar-tooltip:visible');
        await expect(hint).toHaveText(description!);
        await expect
          .poll(() => hint.evaluate((element) => getComputedStyle(element, '::before').content))
          .toBe('""');
        await page.screenshot({ path: testInfo.outputPath('git-sync-tooltip.png') });
        await page.mouse.move(0, 0);
        await expect(hint).toHaveCount(0);
        await page.evaluate(() => {
          document.documentElement.style.setProperty('--mar-ui-control-primary-fg', '#c94b71');
        });
        await expect(syncTag).toHaveCSS('color', colors.gitBlue);
        await page.evaluate(() => {
          document.documentElement.style.setProperty('--mar-color-git-graph-main', '#9454c0');
        });
        await expect(syncTag).toHaveCSS('color', 'rgb(148, 84, 192)');
        await expect(root.locator('.repository-current')).toHaveCSS('color', colors.secondary);
        await page.evaluate(() => {
          document.documentElement.style.removeProperty('--mar-ui-control-primary-fg');
          document.documentElement.style.removeProperty('--mar-color-git-graph-main');
        });
      }
      await expect(root.locator('.mar-ui-tag[data-type="warning"]')).toBeVisible();
      await expect(headings.nth(1).locator('.mar-ui-tag[data-type="success"]')).toBeVisible();
      await expect(headings.nth(2).locator('.mar-ui-tag[data-type="warning"]')).toBeVisible();
      await expect(inspector.locator('.change-file-name')).toHaveCSS(
        'font-size',
        width < 768 ? '11px' : '12px'
      );
      const changeEntry = inspector.locator('.change-entry').filter({ hasText: 'main.ts' });
      const changePath = changeEntry.locator('.change-path');
      await expect(
        changeEntry.locator('.mar-file-change-status[data-file-change="MODIFIED"]')
      ).toHaveCSS('color', theme === 'daylight' ? 'rgb(133, 74, 0)' : 'rgb(248, 203, 114)');
      await expect(changeEntry.locator('.change-layer-status')).toHaveCSS(
        'color',
        colors.secondary
      );
      if (width >= 768) {
        const rowHover = await changeEntry.evaluate((row) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--mar-fill-row-hover)';
          row.append(probe);
          const color = getComputedStyle(probe).color;
          probe.remove();
          return color;
        });
        await changePath.hover();
        await expect(changeEntry).toHaveCSS('background-color', rowHover);
        await expect(changePath).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await page.mouse.move(0, 0);
        await page.keyboard.press('Tab');
        await changePath.focus();
        await expect(changePath).toHaveCSS('outline-style', 'solid');
        await expect(changePath).toHaveCSS('outline-width', '2px');
        await changePath.blur();
      }
      // Keep the gap compact without assuming a specific font's inline box metrics.
      await expect(root).toHaveCSS('padding-bottom', '0px');
      const { rowGap, pathToFileGap } = await root.evaluate((heading) => {
        const path = heading.querySelector('.repository-physical-path')!.getBoundingClientRect();
        const row = heading.nextElementSibling!;
        const firstLabel = row.querySelector('.change-tree-name')!.getBoundingClientRect();
        return {
          rowGap: row.getBoundingClientRect().top - path.bottom,
          pathToFileGap: firstLabel.top - path.bottom
        };
      });
      expect(rowGap).toBeCloseTo(0, 1);
      expect(pathToFileGap).toBeGreaterThan(0);
      expect(pathToFileGap).toBeLessThanOrEqual(6);
      expect(
        await headings.nth(1).evaluate((heading) => parseFloat(getComputedStyle(heading).marginTop))
      ).toBeGreaterThan(6);
      for (const heading of await headings.all()) {
        expect(
          await heading.evaluate((element) => element.scrollWidth <= element.clientWidth)
        ).toBe(true);
      }
      await inspector.screenshot({
        path: testInfo.outputPath(`git-headers-${width}.png`),
        animations: 'disabled'
      });
      for (const row of await titleRows.all()) {
        await row.evaluate((element) => {
          (element as HTMLElement).style.fontSize = '2em';
        });
        const rowHeight = (await row.boundingBox())!.height;
        expect(rowHeight).toBeGreaterThan(compactSize);
        expect(rowHeight).toBeGreaterThanOrEqual(
          (await row.locator('strong').boundingBox())!.height
        );
      }
    }
  });

  test(`Git Changes retry and local automatic batches in ${theme}`, async ({ page }) => {
    let reads = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseFetch: (() => void) | undefined;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const entries = Array.from({ length: 205 }, (_, index) => ({
      repositoryPath: '',
      repositoryName: 'root',
      source: 'ROOT',
      path: `file-${index}.ts`,
      state: 'UNSTAGED',
      change: 'MODIFIED',
      diffAvailable: true
    }));
    await page.route('**/api/workspaces/workspace/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/changes')) {
        if (++reads === 1)
          await route.fulfill({
            status: 503,
            json: { error: { code: 'NODE_OFFLINE', message: 'Offline' } }
          });
        else {
          await gate;
          await route.fulfill({
            json: {
              changes: entries,
              repositories: [
                {
                  repositoryPath: '',
                  repositoryName: 'root',
                  source: 'ROOT',
                  current: true,
                  status: 'DIRTY',
                  changes: entries
                }
              ]
            }
          });
        }
      } else if (path.endsWith('/git/fetch')) {
        await fetchGate;
        await route.fulfill({ json: { fetchFailed: false, updated: true } });
      } else await route.fulfill({ json: { files: { entries: [], nextCursor: null } } });
    });
    await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&git-previews=1`);
    const inspector = page.getByRole('region', { name: 'Inspector fixture' });
    await inspector.evaluate((element) => {
      (element as HTMLElement).style.height = '360px';
    });
    await inspector.getByRole('tab', { name: 'Git Changes', exact: true }).click();
    const retry = inspector.locator('.changes-read-state button');
    await expect(retry).toHaveAttribute('aria-description', /NODE_OFFLINE/);
    await expect(inspector.locator('.current-changes .mar-empty')).toHaveCount(0);
    await expect(inspector.getByLabel('File operation feedback')).toHaveText('');
    await retry.click();
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    release?.();
    const list = inspector.locator('.change-list');
    await expect(list.locator('.change-path')).toHaveCount(100);
    expect(reads).toBe(2);
    releaseFetch?.();
    await expect.poll(() => reads).toBe(3);
    await expect(
      inspector.getByRole('button', { name: 'Refresh Git changes', exact: true })
    ).toBeEnabled();
    for (const count of [200, 205]) {
      await list.locator('.change-append-state').scrollIntoViewIfNeeded();
      await expect(list.locator('.change-path')).toHaveCount(count);
    }
    expect(reads).toBe(3);
    await expect(inspector.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  });

  test(`Content search uses neutral row feedback without losing match emphasis in ${theme}`, async ({
    page
  }, testInfo) => {
    const directory = 'src/a-very-long-parent-directory/with-another-nested-folder';
    const path = `${directory}/main.ts`;
    const longFileName = `${'long-file-name-'.repeat(12)}main.ts`;
    const longPath = `${directory}/${longFileName}`;
    await page.route('**/api/workspaces/workspace/**', (route) =>
      route.fulfill({
        json: route.request().url().includes('/content/search')
          ? {
              search: {
                matches: [
                  { path, line: 2, column: 7, preview: 'const needle = true;' },
                  { path: longPath, line: 3, column: 7, preview: 'const needle = false;' }
                ],
                truncated: false
              }
            }
          : { files: { entries: [], nextCursor: null } }
      })
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&content-search=1`);
      const inspector = page.getByRole('region', { name: 'Inspector fixture' });
      await inspector
        .locator('.workbench-aside-tabs button')
        .filter({ hasText: /^Search$/ })
        .click();
      const input = inspector.getByRole('textbox', { name: 'Search file contents', exact: true });
      await input.fill('needle');
      await input.press('Enter');
      const result = inspector.getByRole('button', { name: path, exact: true });
      const fileName = result.getByText('main.ts', { exact: true });
      const folder = result.getByText(directory, { exact: true });
      const line = result.locator('small');
      const preview = result.locator('code');
      await expect(fileName).toBeVisible();
      await expect(folder).toBeVisible();
      await expect(line).toHaveText('Line 2');
      await expect(inspector.getByRole('alert')).toHaveCount(0);
      await expect(result.locator('mark')).toHaveText('needle');
      const style = await result.evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        const color = (token: string) => {
          probe.style.color = `var(${token})`;
          return getComputedStyle(probe).color;
        };
        const resolved = {
          primary: color('--mar-text-primary'),
          hover: color('--mar-fill-row-hover'),
          focus: color('--mar-control-focus'),
          match: getComputedStyle(element.querySelector('mark')!).backgroundColor,
          meta: getComputedStyle(probe).getPropertyValue('--mar-font-size-meta').trim(),
          nano: getComputedStyle(probe).getPropertyValue('--mar-font-size-nano').trim()
        };
        probe.remove();
        return resolved;
      });
      await expect(fileName).toHaveCSS('font-size', width < 768 ? '11px' : style.meta);
      await expect(fileName).toHaveCSS('font-weight', '400');
      await expect(preview).toHaveCSS('font-size', width < 768 ? '11px' : style.meta);
      await expect(folder).toHaveCSS('font-size', width < 768 ? '10px' : style.nano);
      await expect(line).toHaveCSS('font-size', width < 768 ? '10px' : style.nano);
      expect((await preview.boundingBox())!.x).toBeCloseTo((await fileName.boundingBox())!.x);
      const longResult = inspector.getByRole('button', { name: longPath, exact: true });
      const longResultFolder = longResult.getByText(directory, { exact: true });
      expect((await longResultFolder.boundingBox())!.width).toBeGreaterThan(24);
      await result.hover();
      await expect(result).toHaveCSS('background-color', style.hover);
      await expect(result).toHaveCSS('color', style.primary);
      await expect(result.locator('mark')).toHaveCSS('background-color', style.match);
      await result.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(result).toBeFocused();
      await expect(result).toHaveCSS('outline-color', style.focus);
      await expect(result).toHaveCSS('outline-style', 'solid');
      await page.screenshot({ path: testInfo.outputPath(`content-search-${width}.png`) });
    }
  });

  for (const locale of ['en-US', 'zh-CN']) {
    for (const viewportWidth of [1280, 390]) {
      test(`Inspector tabs fit panel widths in ${theme} (${locale}) at ${viewportWidth}px`, async ({
        page
      }, testInfo) => {
        await page.setViewportSize({ width: viewportWidth, height: 900 });
        await page.route('**/api/terminals**', (route) =>
          route.fulfill({ json: { terminals: [] } })
        );
        await page.goto(`${fixture.url}workbench-style.html?theme=${theme}&locale=${locale}`);
        const inspector = page.getByRole('region', { name: 'Inspector fixture' });
        const strip = inspector.getByRole('tablist');
        const tabs = strip.getByRole('tab');
        await expect(tabs).toHaveCount(4);
        // Aside uses the shared compact Tab token, including its mobile size.
        await expect(tabs.first()).toHaveCSS('font-size', viewportWidth < 768 ? '13px' : '12px');
        for (const width of viewportWidth >= 768 ? [341, 275] : [366, 320]) {
          await inspector.evaluate((element, width) => {
            (element as HTMLElement).style.width = `${width}px`;
          }, width);
          expect(
            await strip.evaluate((element) => element.scrollWidth <= element.clientWidth)
          ).toBe(true);
          const bounds = (await strip.boundingBox())!;
          for (const tab of await tabs.all()) {
            const tabBounds = (await tab.boundingBox())!;
            expect(tabBounds.x).toBeGreaterThanOrEqual(bounds.x);
            expect(tabBounds.x + tabBounds.width).toBeLessThanOrEqual(bounds.x + bounds.width);
          }
          const items = await strip.locator('.mar-tab-strip-item').evaluateAll((elements) =>
            elements.map((element) => {
              const bounds = element.getBoundingClientRect();
              return {
                left: bounds.left,
                right: bounds.right,
                bottom: bounds.bottom,
                border: parseFloat(getComputedStyle(element).borderLeftWidth)
              };
            })
          );
          for (let index = 1; index < items.length; index += 1) {
            expect(items[index]!.left).toBeCloseTo(
              items[index - 1]!.right - items[index]!.border,
              1
            );
            expect(items[index]!.bottom).toBeCloseTo(bounds.y + bounds.height, 1);
          }
        }
        await inspector.screenshot({ path: testInfo.outputPath('inspector-tabs.png') });
        await inspector.evaluate((element) => {
          (element as HTMLElement).style.width = '200px';
        });
        await expect(strip).toHaveCSS('overflow-x', 'auto');
        expect(await strip.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
          true
        );
        await tabs.last().scrollIntoViewIfNeeded();
        await tabs.last().click();
        await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
      });
    }
  }
}
