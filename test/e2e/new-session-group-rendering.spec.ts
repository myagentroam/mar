import { expect, test, type Locator, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import {
  emitMockWorkspaceSnapshot,
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  mockConsoleApi
} from './support/web-console-api.js';

// @test-covers packages/web-core/src/service/workbench-viewport.ts
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
let pageErrors: string[];
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/new-session-group.html');
});
test.afterAll(async () => {
  await fixture?.close();
});
test.beforeEach(({ page }) => {
  pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
});
test.afterEach(() => expect(pageErrors).toEqual([]));

async function openWorkspace(
  page: Page,
  grouping = true,
  marOnly = false,
  options: {
    manifestFailure?: boolean;
    pendingProfiles?: Promise<void>;
    createdRunner?: 'codex' | 'claude-code';
  } = {}
) {
  await mockConsoleApi(page, 'MANAGED', ['turn.start'], [], 'DIRECTORY');
  const pendingProfiles = options.pendingProfiles;
  if (pendingProfiles)
    await page.route('**/api/runner-profiles?*', async (route) => {
      await pendingProfiles;
      await route.fallback();
    });
  if (marOnly)
    await page.route('**/api/runner-profiles?*', (route) =>
      route.fulfill({
        json: {
          profiles: [
            {
              runner: 'mar-agent',
              models: [{ id: 'model', label: 'Model', supportedEfforts: [] }],
              accessOptions: [{ id: 'auto', label: 'Auto' }],
              commands: [],
              capabilities: ['turn.start']
            }
          ]
        }
      })
    );
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        userId: 1,
        mustChangePassword: false,
        username: 'admin',
        isAdmin: true
      }
    })
  );
  const main = {
    id: 'created-main',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    customTitle: 'Created main',
    runner: options.createdRunner ?? 'codex',
    nativeControl: 'MAR_MANAGED',
    externalSessionId: 'native-main',
    activity: 'IDLE',
    control: { level: 'MANAGED', capabilities: ['turn.start'] }
  };
  const child = {
    ...main,
    id: 'child-session',
    customTitle: 'Child session',
    sessionGroup: 'CHILD'
  };
  let created = false;
  await page.route('**/api/nodes', (route) =>
    route.fulfill({
      json: {
        nodes: [
          {
            id: 'node-1',
            displayName: 'Linux Node',
            platform: 'linux',
            connected: true,
            workspacesRoot: '/workspace',
            nodeAppVersion: '0.11.19',
            capabilities: { workbenchWatch: { apiVersion: 1 } }
          }
        ]
      }
    })
  );
  await page.route('**/api/workspaces?nodeId=node-1', (route) =>
    route.fulfill({
      json: {
        workspaces: [
          { id: 'workspace-1', displayName: 'Workspace A', path: '/project', kind: 'DIRECTORY' }
        ]
      }
    })
  );
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) => {
    if (options.manifestFailure)
      return route.fulfill({
        status: 503,
        json: {
          error: { code: 'TEST_MANIFEST_FAILURE', message: 'Manifest could not be read.' }
        }
      });
    return route.fulfill({
      json: {
        manifest: {
          manifestVersion: 1,
          observedAt: 1,
          conversation: { available: true, reasonCode: null },
          ...(grouping ? { sessionGroups: { apiVersion: 1 } } : {})
        }
      }
    });
  });
  await page.route('**/api/agent-sessions?*', (route) => {
    const group = new URL(route.request().url()).searchParams.get('sessionGroup');
    return route.fulfill({
      json: { sessions: group === 'CHILD' ? [child] : created ? [main] : [] }
    });
  });
  await page.route('**/api/workspaces/workspace-1/watch', (route) =>
    fulfillMockWorkspaceWatch(page, route, undefined, 'DIRECTORY')
  );
  await page.route('**/api/agent-sessions/start', (route) => {
    created = true;
    return route.fulfill({
      json: {
        session: main,
        delivery: 'STARTED',
        run: {
          id: 'created-run',
          sessionId: main.id,
          workspaceId: main.workspaceId,
          status: 'COMPLETED',
          startedAt: 1,
          completedAt: 2
        }
      }
    });
  });
  await page.route('**/api/agent-sessions/*/watch', (route) =>
    fulfillMockSessionWatch(page, route, main, { session: main, turns: [], latestRun: null })
  );
  await page.route('**/api/agent-sessions/*?nodeId=node-1', (route) =>
    route.fulfill({ json: { session: main } })
  );
  await page.route('**/api/agent-sessions/*/turns*', (route) =>
    route.fulfill({ json: { turns: [] } })
  );
  await page.goto(`${fixture.url}new-session-group.html`);
  await page.getByRole('button', { name: 'Linux Node' }).click();
  await page.getByRole('button', { name: 'Workspace A' }).click();
  await expect(page.locator('.composer-input')).toBeVisible();
  return { main, child };
}

test('A failed manifest read has one error and no unknown-capability placeholder', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWorkspace(page, true, false, { manifestFailure: true });
  await expect(page.locator('.mar-message')).toHaveCount(1);
  await expect(page.locator('.mar-message')).toContainText('Manifest could not be read.');
  const input = page.locator('.composer-input');
  await expect(input).toHaveJSProperty('readOnly', true);
  await expect(input).not.toHaveAttribute('placeholder', /capabilit|unknown|能力|只读/i);
  await expect(input).toHaveAttribute('placeholder', /^(Type \/|输入 \/)/);
  await expect(page.locator('.readonly-banner')).toHaveCount(0);
});

test('Workspace welcome does not advertise an Agent before profiles arrive', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 820 });
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  const profiles = Promise.withResolvers<void>();
  const welcome = page.locator('.conversation-empty');
  const composerGap = async (description: Locator) => {
    const subtitle = (await description.boundingBox())!;
    const composer = (await page.locator('.composer-shell').boundingBox())!;
    return composer.y - (subtitle.y + subtitle.height);
  };
  let loadingGap: number;
  try {
    await openWorkspace(page, true, false, { pendingProfiles: profiles.promise });
    await expect(welcome.getByRole('heading')).toHaveText('What should we do?');
    await expect(welcome.getByRole('button', { name: /Switch Agent/ })).toHaveCount(0);
    loadingGap = await composerGap(welcome.locator('p'));
  } finally {
    profiles.resolve();
  }
  await expect(
    welcome.getByRole('button', { name: 'Switch Agent (current: Codex)' })
  ).toBeEnabled();
  const description = welcome.locator('.draft-session-description');
  expect(await composerGap(description)).toBeCloseTo(loadingGap, 0);
  const textBaselineDifference = await description.evaluate((line) => {
    const range = document.createRange();
    range.selectNodeContents(line.firstChild!);
    const subtitleTop = range.getBoundingClientRect().top;
    range.selectNodeContents(line.querySelector('.draft-agent-label > span')!);
    return Math.abs(subtitleTop - range.getBoundingClientRect().top);
  });
  expect(textBaselineDifference).toBeLessThanOrEqual(1);
});

test.describe('Mobile workspace welcome', () => {
  test.use({
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
    deviceScaleFactor: 3
  });

  for (const standalone of [false, true]) {
    test(`Keyboard dismissal restores the workbench top in ${standalone ? 'standalone' : 'browser'} mode`, async ({
      page
    }) => {
      await page.addInitScript((standalone) => {
        Object.defineProperty(navigator, 'standalone', { value: standalone });
      }, standalone);
      await page.setViewportSize({ width: 1600, height: 900 });
      await openWorkspace(page, true, true);
      await page.setViewportSize({ width: 390, height: 844 });
      const shell = page.locator('.console-shell');
      const rail = shell.locator('.activity-rail');
      const editor = shell.locator('.composer-input');
      await expect(rail).toHaveCSS('position', 'absolute');
      const safeTop = standalone ? 47 : 0;
      await shell.evaluate(
        (node, top) => node.style.setProperty('--mar-safe-top', `${top}px`),
        safeTop
      );
      const top = () => rail.evaluate((node) => node.getBoundingClientRect().top);
      await expect.poll(top).toBe(safeTop);
      await expect(page.locator('body')).toHaveCSS('min-height', '0px');
      // Simulate the geometry exposed by WebKit, not the native keyboard itself.
      const viewport = (height: number, offsetTop: number, scale = 1) =>
        page.evaluate(
          async (values) => {
            const visual = window.visualViewport!;
            for (const [key, value] of Object.entries(values)) {
              Object.defineProperty(visual, key, { value, configurable: true });
            }
            visual.dispatchEvent(new Event('resize'));
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            );
          },
          { height, offsetTop, scale }
        );
      const draft = 'Keep this draft\n'.repeat(20);
      await editor.fill(draft);
      await expect(page.locator('#app')).toHaveCSS('overflow', 'clip');
      // Leave room for a real document scroll, as with the extra scroll range on iOS.
      await page.evaluate(() => {
        document.body.style.height = 'calc(100dvh + 80px)';
      });
      // Browser chrome alone must not trigger a keyboard recovery.
      await viewport(820, 24);
      expect(await top()).toBe(safeTop);
      await viewport(430, 310);
      await expect(editor).toBeFocused();
      expect(await top()).toBe(safeTop);
      if (!standalone) await editor.blur();
      const innerScroll = await editor.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        window.scrollTo(0, 24);
        return el.scrollTop;
      });
      expect(innerScroll).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(24);
      await viewport(820, 24);
      await expect.poll(top).toBe(safeTop + 24);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await editor.evaluate((el) => el.scrollTop)).toBe(innerScroll);
      await expect(rail).toHaveCSS('height', '46px');
      await expect(shell.locator('.workbench-brand')).toHaveCSS('height', `${safeTop + 70}px`);
      await viewport(844, 0);
      await expect.poll(top).toBe(safeTop);
      await editor.focus();
      await viewport(425, 280);
      await viewport(500, 80, 1.5);
      expect(await top()).toBe(safeTop);
      // Returning from pinch zoom must not finish a stale keyboard cycle.
      await page.evaluate(() => window.scrollTo(0, 32));
      await viewport(844, 0);
      expect(await page.evaluate(() => window.scrollY)).toBe(32);
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(editor).toHaveValue(draft);
      await viewport(400, 300);
      await viewport(844, 0);
      await page.evaluate(() => {
        const visual = window.visualViewport!;
        Object.defineProperty(visual, 'offsetTop', { value: 16, configurable: true });
        visual.dispatchEvent(new Event('scroll'));
      });
      await expect.poll(top).toBe(safeTop + 16);
      await page.setViewportSize({ width: 915, height: 412 });
      await expect
        .poll(() => shell.evaluate((node) => node.style.getPropertyValue('--mar-viewport-offset')))
        .toBe('');
    });
  }

  test('touch Composer keeps readable text and accepts one paste from another page', async ({
    page
  }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await openWorkspace(page, true, true);
    const editor = page.locator('.composer-input');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(editor).toHaveCSS('font-size', '15px');
    await expect(editor).toHaveCSS('min-height', '96px');
    await editor.tap();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveCSS('font-size', '15px');
    const source = await page.context().newPage();
    await source.setContent('<textarea>Draft</textarea>');
    await source.locator('textarea').selectText();
    await source.keyboard.press('ControlOrMeta+c');
    await source.close();
    await editor.press('ControlOrMeta+v');
    await expect(editor).toHaveValue('Draft');
    await editor.fill('First\nSecond\nThird');
    expect(await editor.evaluate((field) => field.scrollHeight - field.clientHeight)).toBe(0);
    await editor.fill('Draft');
    await editor.blur();
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(editor).toHaveCSS('font-size', '17.6px');
    await expect(editor).toHaveValue('Draft');
  });

  // @test-covers packages/web-core/src/view/workbench/WorkspaceSessionPane.vue
  test('centers the startup group and aligns the Agent icon with the name and arrow', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem('mar.locale.v2', 'en-US');
      localStorage.setItem('mar.theme', 'daylight');
    });
    await openWorkspace(page, true, true);

    const welcome = page.locator('.conversation-empty');
    const agent = welcome.getByRole('button', { name: 'Switch Agent (current: MAR Agent)' });
    await expect(agent).toBeVisible();
    const icon = agent.locator('img');
    await expect(icon).toBeVisible();
    await icon.evaluate((image: HTMLImageElement) => image.decode());

    for (const width of [320, 390]) {
      await test.step(`${width}px touch viewport`, async () => {
        await page.setViewportSize({ width, height: 860 });
        const description = (await welcome.locator('.draft-session-description').boundingBox())!;
        const composer = (await page.locator('.composer-shell').boundingBox())!;
        const gap = composer.y - (description.y + description.height);
        expect(gap).toBeGreaterThan(0);
        expect(gap).toBeLessThanOrEqual(24);
        const pane = (await page.locator('.conversation-panel').boundingBox())!;
        const header = (await page.locator('.conversation-header').boundingBox())!;
        const title = (await welcome.getByRole('heading').boundingBox())!;
        const startupCenter = (title.y + composer.y + composer.height) / 2;
        const availableCenter = (header.y + header.height + pane.y + pane.height) / 2;
        expect(Math.abs(startupCenter - availableCenter)).toBeLessThan(8);
        const alignment = await agent.evaluate((button) => {
          const centerY = (element: Element) => {
            const { top, height } = element.getBoundingClientRect();
            return top + height / 2;
          };
          const icon = button.querySelector('img')!;
          const name = button.querySelector('.draft-agent-label > span')!;
          const arrow = button.querySelector('[data-mar-icon="chevron-down"]')!;
          const description = button.closest('.draft-session-description')!;
          const text = document.createRange();
          text.selectNodeContents(description.firstChild!);
          const subtitleTop = Array.from(text.getClientRects()).at(-1)!.top;
          text.selectNodeContents(name);
          const buttonBox = button.getBoundingClientRect();
          const descriptionBox = description.getBoundingClientRect();
          return {
            iconToName: Math.abs(centerY(icon) - centerY(name)),
            arrowToName: Math.abs(centerY(arrow) - centerY(name)),
            subtitleToName: Math.abs(subtitleTop - text.getBoundingClientRect().top),
            horizontalOverflow: Math.max(
              descriptionBox.left - buttonBox.left,
              buttonBox.right - descriptionBox.right,
              0
            ),
            buttonHeight: buttonBox.height
          };
        });
        expect(alignment.iconToName).toBeLessThanOrEqual(1);
        expect(alignment.arrowToName).toBeLessThanOrEqual(1);
        // On the narrowest viewport the localized subtitle can wrap before the button.
        if (width === 390) expect(alignment.subtitleToName).toBeLessThanOrEqual(1);
        expect(alignment.horizontalOverflow).toBeLessThanOrEqual(1);
        expect(alignment.buttonHeight).toBeGreaterThanOrEqual(36);
        await agent.tap();
        await expect(welcome.getByRole('menuitem', { name: 'MAR Agent' })).toBeVisible();
        await agent.tap();
        await expect(agent).toHaveAttribute('aria-expanded', 'false');
      });
    }
    await page.screenshot({
      path: testInfo.outputPath('mobile-workspace-welcome.png'),
      animations: 'disabled'
    });

    await page.setViewportSize({ width: 320, height: 300 });
    // WebKit rounds the overflow clip width down in IntersectionObserver, even for a fully visible field.
    const editor = page.locator('.composer-input');
    await expect(editor).toBeInViewport();
    await expect
      .poll(() =>
        editor.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            const box = parent.getBoundingClientRect();
            if (style.overflowX !== 'visible' && (rect.left < box.left || rect.right > box.right))
              return false;
            if (style.overflowY !== 'visible' && (rect.top < box.top || rect.bottom > box.bottom))
              return false;
          }
          return (
            rect.left >= 0 &&
            rect.top >= 0 &&
            rect.right <= innerWidth &&
            rect.bottom <= innerHeight
          );
        })
      )
      .toBe(true);
    await expect(page.locator('.composer-send-button')).toBeInViewport({ ratio: 1 });

    await page.locator('.composer-toolbar input[type=file]').setInputFiles(
      Array.from({ length: 4 }, (_, index) => ({
        name: `draft-${index}.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from('draft attachment')
      }))
    );
    await expect(page.locator('.composer-attachments li')).toHaveCount(4);
    await page.setViewportSize({ width: 320, height: 240 });
    const send = page.locator('.composer-send-button');
    const panel = page.locator('.conversation-panel');
    await expect(panel).toHaveCSS('overflow-y', 'auto');
    await panel.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await expect(send).toBeInViewport({ ratio: 1 });
  });
});

for (const viewport of [1600, 390]) {
  test.describe(`Workspace draft at ${viewport}px`, () => {
    test.use({ hasTouch: viewport < 768 });
    // @test-covers packages/web-core/src/view/workbench/WorkspaceSessionPane.vue
    // @test-covers packages/web-core/src/view/composer/ComposerToolbar.vue
    test('chooses its Agent from the welcome prompt', async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 1600, height: 820 });
      await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'zh-CN'));
      await openWorkspace(page, true, false, { createdRunner: 'claude-code' });
      await page.setViewportSize({ width: viewport, height: 820 });

      const welcome = page.locator('.conversation-empty');
      const agent = welcome.getByRole('button', { name: /切换 Agent/ });
      const toolbar = page.locator('.composer-toolbar');
      const model = toolbar.getByRole('combobox', { name: '模型与思考强度' });
      const input = page.locator('.composer-input');
      await expect(welcome.getByRole('heading')).toHaveText('我们要做什么？');
      const description = welcome.locator('.draft-session-description');
      await expect(description).toHaveText('使用 Codex 创建新会话', { useInnerText: true });
      await expect(agent).toHaveCSS('font-weight', '400');
      const agentIcon = agent.locator('img');
      await expect(agentIcon).toBeVisible();
      await expect(agent).toHaveAttribute('aria-haspopup', 'menu');
      await expect(welcome.getByRole('combobox')).toHaveCount(0);
      await expect(toolbar.getByRole('combobox', { name: 'Agent' })).toHaveCount(0);
      await expect(model).toContainText('GPT-5.6');
      await welcome.getByRole('heading').click();
      await page.screenshot({
        path: testInfo.outputPath(`workspace-draft-${viewport}.png`),
        animations: 'disabled'
      });

      if (viewport >= 768) {
        const descriptionBox = (await description.boundingBox())!;
        const composerBox = (await page.locator('.composer-shell').boundingBox())!;
        const gap = composerBox.y - (descriptionBox.y + descriptionBox.height);
        expect(gap).toBeGreaterThan(0);
        expect(gap).toBeLessThanOrEqual(20);
        const hover = await agent.evaluate((button) => {
          const marker = document.createElement('span');
          marker.style.backgroundColor = 'var(--mar-ui-action-hover-overlay)';
          button.append(marker);
          const color = getComputedStyle(marker).backgroundColor;
          marker.remove();
          return color;
        });
        await expect(agent).not.toHaveCSS('background-color', hover);
        await agent.hover();
        await expect(agent).toHaveCSS('background-color', hover);
        await page.screenshot({
          path: testInfo.outputPath(`workspace-agent-hover-${viewport}.png`),
          animations: 'disabled'
        });
        await agent.focus();
        await agent.press('ArrowDown');
      } else {
        await agent.tap();
      }
      const options = welcome.getByRole('menu', { name: 'Agent' });
      const codex = options.getByRole('menuitem', { name: 'Codex' });
      await expect(codex).toHaveAttribute('aria-current', 'true');
      if (viewport < 768) {
        const triggerBox = (await agent.boundingBox())!;
        const menuBox = (await options.boundingBox())!;
        expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(triggerBox.y);
      }
      await expect(options.locator('[data-mar-icon="check"]')).toHaveCount(0);
      const selectedColor = await codex.evaluate((item) => {
        const marker = document.createElement('span');
        marker.style.backgroundColor = 'var(--mar-fill-selection)';
        item.append(marker);
        const color = getComputedStyle(marker).backgroundColor;
        marker.remove();
        return color;
      });
      await expect(codex).toHaveCSS('background-color', selectedColor);
      const claude = options.getByRole('menuitem', { name: 'Claude Code' });
      await expect(claude.locator('img')).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath(`workspace-agent-menu-${viewport}.png`),
        animations: 'disabled'
      });
      const claudeIcon = await claude.locator('img').getAttribute('src');
      if (viewport >= 768) {
        await expect(codex).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(agent).toBeFocused();
      }
      await input.click();
      await expect(options).toBeHidden();
      await input.fill('Keep this draft');
      if (viewport >= 768) {
        await agent.press('Enter');
        await expect(codex).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(claude).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(agent).toBeFocused();
      } else {
        await agent.tap();
        await claude.tap();
      }
      await expect(options).toBeHidden();
      await expect(welcome.locator('.draft-session-description')).toHaveText(
        '使用 Claude Code 创建新会话',
        { useInnerText: true }
      );
      await expect(agentIcon).toHaveAttribute('src', claudeIcon!);
      await expect(model).toContainText('Claude Sonnet');
      await expect(input).toHaveValue('Keep this draft');
      if (viewport >= 768) {
        await input.press('Alt+m');
        await expect(model).toHaveAttribute('aria-expanded', 'true');
        await page.keyboard.press('Escape');
        await expect(model).toHaveAttribute('aria-expanded', 'false');
      }
      const startRequest = page.waitForRequest('**/api/agent-sessions/start');
      await page.locator('.composer-send-button').click();
      expect((await startRequest).postDataJSON()).toMatchObject({
        runner: 'claude-code',
        modelId: 'sonnet',
        content: 'Keep this draft'
      });
      await expect(welcome).toBeHidden();
    });
  });
}

for (const entry of ['button', 'shortcut'] as const) {
  test(`explicit New via ${entry} restores Main and keeps the first sent session reachable`, async ({
    page
  }) => {
    const { main } = await openWorkspace(page);
    const mainTab = page.locator('.conversation-sidebar input[value="MAIN"]');
    const childTab = page.locator('.conversation-sidebar input[value="CHILD"]');
    await childTab.click();
    await expect(childTab).toBeChecked();
    await expect(page.locator('.session-row')).toContainText('Child session');
    const input = page.locator('.composer-input');
    await input.fill('Keep the explicit new-session draft');
    if (entry === 'button') await page.locator('.new-session-button').click();
    else await input.press('Control+n');
    await expect(mainTab).toBeChecked();
    await expect(input).toHaveValue('Keep the explicit new-session draft');
    await expect(page.locator('.composer-send-button')).toBeEnabled();
    const startRequest = page.waitForRequest('**/api/agent-sessions/start');
    await page.locator('.composer-send-button').click();
    const start = (await startRequest).postDataJSON();
    expect(start).not.toHaveProperty('parentSessionId');
    expect(start).not.toHaveProperty('sessionGroup');
    await expect(page.locator('.composer-input')).toHaveValue('');
    // Simulate the authoritative Node directory projection, not a local append/setter.
    await emitMockWorkspaceSnapshot(page, 'sessions', { sessions: [main], sessionGroup: 'MAIN' });
    const row = page.locator('.session-row').filter({ hasText: 'Created main' });
    await expect(row).toBeVisible();
    await expect(row).toHaveClass(/selected/);
    await childTab.click();
    await expect(row).toHaveCount(0);
    await expect(page.locator('.conversation-header').getByRole('heading')).toContainText(
      'Created main'
    );
    await mainTab.click();
    await expect(row).toBeVisible();
    await input.fill('Keep this message when opening a new session');
    if (entry === 'shortcut') await page.keyboard.press('Alt+n');
    else await page.locator('.new-session-button').click();
    await expect(row).not.toHaveClass(/selected/);
    await expect(input).toHaveValue('Keep this message when opening a new session');
    await row.locator('.session-link').click();
    await expect(row).toHaveClass(/selected/);
    await expect(page.locator('.conversation-header').getByRole('heading')).toContainText(
      'Created main'
    );
    await expect(input).toHaveValue('Keep this message when opening a new session');
  });
}

for (const width of [1280, 390]) {
  test(`New preserves a slash-prefixed draft when selecting an available Runner at ${width}px`, async ({
    page
  }) => {
    const { main } = await openWorkspace(page, true, true);
    // Let the initial Main directory settle before simulating a newly discovered session.
    await expect(page.locator('.conversation-sidebar .sidebar-empty')).toHaveText(
      /^(No main sessions|暂无主会话)$/u
    );
    await emitMockWorkspaceSnapshot(page, 'sessions', { sessions: [main], sessionGroup: 'MAIN' });
    await page
      .locator('.session-row')
      .filter({ hasText: 'Created main' })
      .locator('.session-link')
      .click();
    await expect(page.locator('.conversation-header').getByRole('heading')).toContainText(
      'Created main'
    );
    await page.setViewportSize({ width, height: 900 });
    const input = page.locator('.composer-input');
    await input.fill('/src/review.ts — keep this draft');
    if (width < 768)
      await page.getByRole('button', { name: /打开会话列表|Open session list/u }).click();
    await page.locator('.new-session-button').click();
    await expect(page.locator('.session-row.selected')).toHaveCount(0);
    await expect(input).toHaveValue('/src/review.ts — keep this draft');
    await expect(input).toBeFocused();
  });
}

test('manual group changes preserve the Composer draft', async ({ page }) => {
  await openWorkspace(page);
  const input = page.locator('.composer-input');
  await input.fill('Manual group changes keep this text');
  await page.locator('.conversation-sidebar input[value="CHILD"]').click();
  await expect(input).toHaveValue('Manual group changes keep this text');
  await page.locator('.conversation-sidebar input[value="MAIN"]').click();
  await expect(input).toHaveValue('Manual group changes keep this text');
});

test('legacy Nodes retain the mixed list after explicit New and first send', async ({ page }) => {
  await openWorkspace(page, false);
  const input = page.locator('.composer-input');
  await expect(page.locator('.conversation-sidebar [role="tab"]')).toHaveCount(0);
  await page.locator('.new-session-button').click();
  await input.fill('Legacy Node first message');
  const startRequest = page.waitForRequest('**/api/agent-sessions/start');
  await page.locator('.composer-send-button').click();
  await startRequest;
  await expect(input).toHaveValue('');
  await emitMockWorkspaceSnapshot(page, 'sessions', {
    sessions: [
      {
        id: 'created-main',
        workspaceId: 'workspace-1',
        customTitle: 'Created main',
        runner: 'codex',
        nativeControl: 'MAR_MANAGED',
        externalSessionId: 'native-main',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['turn.start'] }
      }
    ]
  });
  await expect(page.locator('.session-row')).toContainText('Created main');
  await expect(page.locator('.session-row')).toHaveClass(/selected/);
  await expect(page.locator('.conversation-header').getByRole('heading')).toContainText(
    'Created main'
  );
});
