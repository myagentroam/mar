import {
  sessionWatchSnapshot,
  prepareNetwork,
  networkDialog,
  chooseNetworkSession
} from './support/web-workspace-state-fixture.js';
import { mockWorkspaceUploadRelay } from './support/mock-workspace-upload-relay.js';
import { expect, test, type Locator } from '@playwright/test';
import { resolve } from 'node:path';
import { serializeComposerTag } from '../../packages/protocol/src/composer-tags.js';
import {
  fulfillMockSessionWatch,
  fulfillMockWorkspaceWatch,
  emitMockSessionEvent,
  mockConsoleApi,
  mockEmptyWorkspaceFiles,
  json
} from './support/web-console-api.js';

test('sidebar opens the current Main in Aside and keeps its title during Main selection', async ({
  page
}) => {
  await page.setViewportSize({ width: 2400, height: 1000 });
  let releaseNavigation!: () => void;
  const navigationBarrier = new Promise<void>((resolve) => {
    releaseNavigation = resolve;
  });
  let navigationHeld = false;
  const watches: Array<{ sessionId: string; position?: string }> = [];
  page.on('request', (request) => {
    const match = /\/api\/agent-sessions\/(tree-[123])\/watch$/.exec(
      new URL(request.url()).pathname
    );
    if (request.method() !== 'POST' || match === null) return;
    const body = request.postDataJSON();
    if (body.mode !== 'initial') return;
    watches.push({ sessionId: match[1]!, position: body.position });
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await prepareNetwork(page, true, () => (navigationHeld ? navigationBarrier : Promise.resolve()));
  const main = page.locator('.workspace-grid > .conversation-panel');
  const aside = page.locator('.workspace-aside');
  const sidebar = page.locator('.conversation-sidebar');
  const mainRow = sidebar.locator('[data-session-id="tree-1"]');
  await mainRow.hover();
  await mainRow.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  await expect(main).toContainText('正文 tree-1');
  await expect(aside).toContainText('正文 tree-1');
  const title = aside.getByRole('tab', { name: /树会话 1/ });
  await expect(title).toBeVisible();
  expect(watches).toEqual(
    expect.arrayContaining([
      { sessionId: 'tree-1', position: undefined },
      { sessionId: 'tree-1', position: 'secondary' }
    ])
  );
  const childRow = sidebar.locator('[data-session-id="tree-2"]');
  await expect(childRow).toBeVisible();
  await page.evaluate(() => {
    const pane = document.querySelector('.workspace-aside')!;
    const title = () =>
      pane.querySelector('[role="tab"][aria-selected="true"] .workbench-aside-label')
        ?.textContent ?? '';
    const state = window as unknown as { asideMainSelectionTitles: string[] };
    state.asideMainSelectionTitles = [title()];
    new MutationObserver(() => {
      state.asideMainSelectionTitles.push(title());
    }).observe(pane, { childList: true, subtree: true, characterData: true });
  });
  navigationHeld = true;
  try {
    await childRow.locator('.session-link').click();
    await expect(main).toContainText('正文 tree-2');
    await expect(aside).toContainText('正文 tree-1');
    await expect(title).toBeVisible();
    const titles = await page.evaluate(
      () => (window as unknown as { asideMainSelectionTitles: string[] }).asideMainSelectionTitles
    );
    expect(titles.length).toBeGreaterThan(0);
    expect(
      titles.every((value) => value === '树会话 1'),
      JSON.stringify(titles)
    ).toBe(true);
  } finally {
    navigationHeld = false;
    releaseNavigation();
  }
  await expect(title).toBeVisible();
  await childRow.hover();
  await childRow.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  await expect(main).toContainText('正文 tree-2');
  await expect(aside).toContainText('正文 tree-2');
  await expect(aside.getByRole('tab', { name: /树会话 2/ })).toBeVisible();
  expect(errors).toEqual([]);
});
test('sent image attachments in Aside use the shared preview dialog and their own validation', async ({
  page
}) => {
  await page.setViewportSize({ width: 2400, height: 1000 });
  const name = 'aside-image.png';
  const path = `mar-attachment://00000000-0000-4000-8000-000000000001/${name}`;
  const attachments = serializeComposerTag('mar_attachments', {
    files: [{ name, mime: 'image/png', path }]
  });
  await prepareNetwork(page, true, undefined, { userAttachments: attachments });
  let expired = false;
  let reads = 0;
  await page.route(/\/api\/workspaces\/workspace-1\/files\/read(?:\?.*)?$/, (route) => {
    expect(new URL(route.request().url()).searchParams.get('path')).toBe(path);
    reads++;
    return expired
      ? json(route, { error: { code: 'FILE_NOT_FOUND', message: 'File not found' } }, 404)
      : json(route, {
          file: { path, encoding: 'base64', size: 68, content: '', truncated: true, nextOffset: 1 }
        });
  });
  await page.route(/\/api\/workspaces\/workspace-1\/files\/content(?:\?.*)?$/, (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      headers: { 'x-mar-image-resized': '0' },
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#59758d" /></svg>'
    })
  );
  const row = page.locator('.conversation-sidebar [data-session-id="tree-2"]');
  await row.hover();
  await row.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  const asideImage = page.locator('.workspace-aside .conversation-file-attachment');
  await expect(asideImage).toBeVisible();
  await asideImage.click();
  const dialog = page.locator('.file-preview-surface').filter({ has: page.locator('img') });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('img')).toHaveAttribute('alt', name);
  await expect
    .poll(() => dialog.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(320);
  expect(reads).toBe(1);
  await dialog.locator('.mar-ui-dialog__close').click();
  await expect(dialog).not.toBeVisible();
  await page.locator('.workspace-grid > .conversation-panel .conversation-file-attachment').click();
  await expect(dialog).toBeVisible();
  await dialog.locator('.mar-ui-dialog__close').click();
  await expect(dialog).not.toBeVisible();
  expired = true;
  await asideImage.click();
  await expect(page.locator('.file-preview-surface').getByText('文件已过期')).toBeVisible();
  await expect(dialog).not.toBeVisible();
  expect(reads).toBe(3);
});
test('same session stays independent in Main and Aside without a title flash during network navigation', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  await prepareNetwork(page, true, async () => {
    const gate = pending;
    if (gate !== undefined) {
      pending = undefined;
      entered?.();
      await gate;
    }
  });
  const watches: Array<{ method: string; sessionId: string; position?: string; mode?: string }> =
    [];
  await page.route(/\/api\/agent-sessions\/tree-[123]\/watch(?:\?.*)?$/, (route) => {
    const body = route.request().postDataJSON() as { position?: string; mode?: string };
    watches.push({
      method: route.request().method(),
      sessionId: new URL(route.request().url()).pathname.split('/').at(-2)!,
      ...body
    });
    return route.fallback();
  });
  const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
  await main.getByRole('textbox', { name: '输入消息' }).fill('main pane draft');
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  const aside = page.locator('.workspace-aside');
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  const tab = aside.getByRole('tab', { name: '树会话 2', exact: true });
  await expect(tab).toBeVisible();
  await aside.getByRole('textbox', { name: '输入消息' }).fill('aside pane draft');
  await page.evaluate(() => {
    const title = () =>
      document.querySelector(
        '.workspace-aside [role="tab"][aria-selected="true"] .workbench-aside-label'
      )?.textContent ?? '';
    const labels: string[] = [title()];
    (window as unknown as { __asideTitleChanges: string[] }).__asideTitleChanges = labels;
    new MutationObserver(() => {
      labels.push(title());
    }).observe(document.querySelector('.workspace-aside')!, {
      childList: true,
      subtree: true,
      characterData: true
    });
  });
  const requested = new Promise<void>((resolve) => {
    entered = resolve;
  });
  pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await main.getByRole('button', { name: '查看协作网络' }).click();
  await requested;
  await expect(tab).toBeVisible();
  release!();
  await chooseNetworkSession(page, 'tree-2', 'main');
  await expect(page.locator('.conversation-panel').filter({ hasText: '正文 tree-2' })).toHaveCount(
    2
  );
  await expect
    .poll(() =>
      watches
        .filter(
          (watch) =>
            watch.method === 'POST' && watch.sessionId === 'tree-2' && watch.mode === 'initial'
        )
        .map((watch) => watch.position ?? 'primary')
        .sort()
    )
    .toEqual(['primary', 'secondary']);
  await expect(tab).toBeVisible();
  const titleChanges = await page.evaluate(
    () => (window as unknown as { __asideTitleChanges: string[] }).__asideTitleChanges
  );
  expect(titleChanges.length).toBeGreaterThan(0);
  expect(
    titleChanges.every((value) => value === '树会话 2'),
    JSON.stringify(titleChanges)
  ).toBe(true);
  const mainSame = page.locator('.conversation-panel').filter({ hasText: '正文 tree-2' }).first();
  const draft = mainSame.getByRole('textbox', { name: '输入消息' });
  await expect(draft).toHaveValue('main pane draft');
  await expect(aside.getByRole('textbox', { name: '输入消息' })).toHaveValue('aside pane draft');
  await aside.getByRole('button', { name: /关闭.*树会话 2/ }).click();
  await expect
    .poll(() =>
      watches.some(
        (watch) =>
          watch.method === 'DELETE' &&
          watch.sessionId === 'tree-2' &&
          watch.position === 'secondary'
      )
    )
    .toBe(true);
  await expect(aside.getByText('正文 tree-2', { exact: true })).toHaveCount(0);
  await expect(
    page.locator('.conversation-panel').getByText('正文 tree-2', { exact: true })
  ).toBeVisible();
  await expect(draft).toHaveValue('main pane draft');
  await emitMockSessionEvent(page, 'conversation', {
    sessionId: 'tree-2',
    runId: 'run-1',
    item: {
      itemId: 'post-close-message',
      kind: 'assistant_message',
      status: 'COMPLETED',
      segmentId: 'turn-tree-2:segment:0',
      segmentIndex: 0,
      payload: { text: 'Main remains live', format: 'markdown', model: null }
    }
  });
  await expect(mainSame.getByText('Main remains live', { exact: true })).toBeVisible();
  await mainSame.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page, 'tree-3');
  await expect(aside.getByText('正文 tree-3', { exact: true })).toBeVisible();
  await expect(aside.getByRole('textbox', { name: '输入消息' })).toHaveValue('aside pane draft');
  await expect(draft).toHaveValue('main pane draft');
  await aside.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(aside.getByRole('textbox', { name: '输入消息' })).toHaveValue('aside pane draft');
});
test('samples mobile Aside open and close with a long mounted conversation', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 844 });
  await prepareNetwork(page);
  const session = { id: 'tree-2', workspaceId: 'workspace-1' };
  const text = Array.from(
    { length: 120 },
    (_, index) => `Long conversation paragraph ${index}: ${'content '.repeat(30)}`
  ).join('\n\n');
  await page.route(/\/api\/agent-sessions\/tree-2\/watch(?:\?.*)?$/, (route) =>
    route.request().method() === 'DELETE'
      ? json(route, { released: true })
      : fulfillMockSessionWatch(page, route, session, sessionWatchSnapshot(session, text))
  );
  await page.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  await expect(
    page.locator('.workspace-aside').getByText(/Long conversation paragraph 119/)
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
  const aside = page.locator('.workspace-aside');
  await expect(aside).toBeHidden();
  await main.getByRole('button', { name: '打开辅助工作面' }).click();
  await expect(aside).toBeVisible();
  await page.evaluate(() => {
    const state = { frames: [] as number[], longTasks: [] as number[], last: 0 };
    (window as unknown as { __asidePerformance: typeof state }).__asidePerformance = state;
    new PerformanceObserver((list) =>
      state.longTasks.push(...list.getEntries().map((entry) => entry.duration))
    ).observe({ type: 'longtask' });
    const frame = (time: number) => {
      if (state.last) state.frames.push(time - state.last);
      state.last = time;
      if (state.frames.length < 120) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  for (let index = 0; index < 3; index++) {
    await aside.getByRole('button', { name: '关闭工作区工具' }).click();
    await expect(aside).toBeHidden();
    await main.getByRole('button', { name: '打开辅助工作面' }).click();
    await expect(aside.getByText(/Long conversation paragraph 119/)).toBeVisible();
  }
  await page.waitForTimeout(250);
  const samples = await page.evaluate(
    () =>
      (window as unknown as { __asidePerformance: { frames: number[]; longTasks: number[] } })
        .__asidePerformance
  );
  expect(samples.frames.length).toBeGreaterThan(5);
  await test.info().attach('aside-mobile-frame-sample.json', {
    body: JSON.stringify(samples),
    contentType: 'application/json'
  });
});
test('Aside animates mobile visibility and desktop widths without remounting or delaying drag', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 2400, height: 900 });
  await prepareNetwork(page);
  await page.getByRole('button', { name: '查看协作网络' }).click();
  await chooseNetworkSession(page);
  const aside = page.locator('.workspace-aside');
  const grid = page.locator('.workspace-grid');
  await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
  await expect.poll(() => grid.evaluate((element) => element.getAnimations().length)).toBe(0);
  const wide = await aside.evaluate((element) => element.getBoundingClientRect().width);
  await grid.evaluate((element) => {
    element.addEventListener('transitionrun', (event) => {
      if (
        event.target === element &&
        (event as TransitionEvent).propertyName === 'grid-template-columns'
      )
        (element as HTMLElement).dataset.widthMotion = 'running';
    });
  });
  await aside.getByRole('tab', { name: '文件', exact: true }).click();
  await expect(grid).toHaveAttribute('data-width-motion', 'running');
  await expect.poll(() => grid.evaluate((element) => element.getAnimations().length)).toBe(0);
  const compact = await aside.evaluate((element) => element.getBoundingClientRect().width);
  expect(compact).toBeLessThan(wide);
  const handle = await aside.locator('.workbench-aside-resize').boundingBox();
  expect(handle).not.toBeNull();
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + 80);
  await page.mouse.down();
  await expect(grid).toHaveCSS('transition-duration', '0s');
  await page.mouse.move(handle!.x + handle!.width / 2 - 30, handle!.y + 80);
  await expect
    .poll(() => aside.evaluate((element) => element.getBoundingClientRect().width))
    .toBeCloseTo(compact + 30, 0);
  await page.mouse.up();
  await aside.locator('.workbench-aside').evaluate((element) => {
    (element as HTMLElement).dataset.mountMarker = 'retained';
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(aside).toBeHidden();
  await aside.evaluate((element) => {
    element.addEventListener('transitionrun', (event) => {
      if (event.target !== element || (event as TransitionEvent).propertyName !== 'opacity') return;
      const root = element as HTMLElement;
      if (root.getAttribute('aria-hidden') === 'true') {
        root.dataset.closingInert = String(
          element.querySelector('.workbench-aside')!.hasAttribute('inert')
        );
        for (const animation of element.getAnimations()) animation.pause();
      } else root.dataset.openingMotion = 'running';
    });
  });
  const more = page.getByRole('button', { name: '打开辅助工作面', exact: true });
  await more.click();
  await expect(aside).toHaveAttribute('data-opening-motion', 'running');
  await expect.poll(() => aside.evaluate((element) => element.getAnimations().length)).toBe(0);
  await aside.getByRole('button', { name: '关闭工作区工具' }).click();
  await expect(aside).toHaveAttribute('data-closing-inert', 'true');
  const moreBounds = await more.boundingBox();
  expect(moreBounds).not.toBeNull();
  await page.mouse.click(
    moreBounds!.x + moreBounds!.width / 2,
    moreBounds!.y + moreBounds!.height / 2
  );
  await expect(aside).toHaveAttribute('aria-hidden', 'true');
  await aside.evaluate((element) => {
    for (const animation of element.getAnimations()) animation.play();
  });
  await expect(aside).toBeHidden();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await more.click();
  await expect(aside).toBeVisible();
  expect(await aside.evaluate((element) => element.getAnimations().length)).toBe(0);
  await expect(aside.locator('.workbench-aside')).toHaveAttribute('data-mount-marker', 'retained');
  await aside.getByRole('button', { name: '关闭工作区工具' }).click();
  await expect(aside).toBeHidden();
  await page.setViewportSize({ width: 2400, height: 900 });
  await expect(grid).toHaveCSS('transition-duration', '0s');
});
for (const width of [390, 1600]) {
  test(`first message retains the Main pane while its provisional session is pending (${width}px)`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      let copied = '';
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          readText: async () => copied,
          writeText: async (text: string) => {
            copied = text;
          }
        }
      });
    });
    await prepareNetwork(page);
    const main = page.locator('.workspace-grid > .conversation-panel');
    await main.getByRole('button', { name: '查看协作网络' }).click();
    await chooseNetworkSession(page);
    const aside = page.locator('.workspace-aside');
    await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
    await aside.locator('.conversation-header').evaluate((element) => {
      (element as HTMLElement).dataset.retained = 'aside';
    });
    if (width < 768) {
      await aside.getByRole('button', { name: '关闭工作区工具' }).click();
      await expect(aside).toBeHidden();
      await main.getByRole('button', { name: '打开会话列表', exact: true }).click();
    }
    await page.locator('.new-session-button').click();
    const composer = main.getByRole('textbox', { name: '输入消息' });
    await composer.fill('Start a new conversation without a blank pane');
    await main.evaluate((element) => {
      const root = element as HTMLElement;
      const header = element.querySelector('.conversation-header')!;
      const input = element.querySelector('textarea')!;
      root.dataset.detached = 'false';
      (header as HTMLElement).dataset.retained = 'main';
      (input as HTMLElement).dataset.retained = 'input';
      new MutationObserver(() => {
        if (!header.isConnected || !input.isConnected) root.dataset.detached = 'true';
      }).observe(element, { childList: true, subtree: true });
    });
    const saved = {
      id: 'tree-4',
      workspaceId: 'workspace-1',
      runner: 'codex',
      runnerTitle: 'First message saved',
      nativeControl: 'MAR_MANAGED',
      activity: 'IDLE'
    };
    let releaseStart!: () => void;
    const pendingStart = new Promise<void>((resolve) => (releaseStart = resolve));
    await page.route('**/api/agent-sessions/start', async (route) => {
      await pendingStart;
      await json(route, {
        session: saved,
        run: {
          id: 'first-run',
          sessionId: saved.id,
          workspaceId: saved.workspaceId,
          status: 'COMPLETED',
          startedAt: 1,
          completedAt: 2
        },
        delivery: 'STARTED'
      });
    });
    await page.route('**/api/agent-sessions/tree-4/watch*', (route) =>
      fulfillMockSessionWatch(page, route, saved, sessionWatchSnapshot(saved, 'First reply'))
    );
    try {
      await Promise.all([
        page.waitForRequest(
          (request) => new URL(request.url()).pathname === '/api/agent-sessions/start'
        ),
        main.getByRole('button', { name: '发送', exact: true }).click()
      ]);
      await expect(main.locator('.conversation-header')).toHaveAttribute('data-retained', 'main');
      await expect(composer).toHaveAttribute('data-retained', 'input');
      await expect(main).toHaveAttribute('data-detached', 'false');
    } finally {
      releaseStart();
    }
    await expect(main.getByText('First reply', { exact: true })).toBeVisible();
    await main.getByRole('button', { name: 'First message saved', exact: true }).click();
    await page
      .locator('.conversation-title-menu:visible')
      .getByRole('menuitem', { name: '复制会话 ID', exact: true })
      .click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('tree-4');
    await expect(main.locator('.conversation-header')).toHaveAttribute('data-retained', 'main');
    await expect(composer).toHaveAttribute('data-retained', 'input');
    await expect(main).toHaveAttribute('data-detached', 'false');
    await expect(aside.locator('.conversation-header')).toHaveAttribute('data-retained', 'aside');
  });
}
test('mobile More restores an Aside session without file or terminal capabilities', async ({
  browser
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  const page = await context.newPage();
  try {
    await prepareNetwork(page, false);
    const main = page.locator('.workspace-grid > .conversation-panel');
    await main.getByRole('button', { name: '查看协作网络' }).tap();
    await networkDialog(page).locator('[data-network-node="tree-2"] .network-node-more').tap();
    await page.getByRole('menuitem', { name: '在侧栏打开' }).tap();
    const aside = page.locator('.workspace-aside');
    await expect(aside.getByRole('tab')).toHaveCount(1);
    await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
    await aside.getByRole('button', { name: '关闭工作区工具' }).tap();
    await expect(aside).toBeHidden();
    await main.getByRole('button', { name: '打开辅助工作面', exact: true }).tap();
    await expect(aside.getByText('正文 tree-2', { exact: true })).toBeVisible();
    await expect(aside.getByRole('tab')).toHaveCount(1);
  } finally {
    await context.close();
  }
});
test('mobile collaboration network fits the viewport and Back closes only the dialog', async ({
  browser
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    const { queries } = await prepareNetwork(page);
    await page.setViewportSize({ width: 390, height: 844 });
    const main = page.locator('.conversation-panel').filter({ hasText: '正文 tree-1' });
    const button = main.getByRole('button', { name: '查看协作网络' });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await button.tap();
    const network = networkDialog(page);
    await expect(network.locator('.network-node')).toHaveCount(3);
    const box = await network.locator('.mar-ui-dialog').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await network.locator('[data-network-node="tree-2"] .network-node-more').tap();
    await expect(page.getByRole('menuitem', { name: '在主工作面打开' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: '在主工作面打开' })).toBeHidden();
    await expect(network).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(network).toHaveCount(0);
    await button.tap();
    await expect(network).toBeVisible();
    await expect.poll(() => queries.at(-1)?.treeAnchor).toBe('tree-1');
    await page.goBack();
    await expect(network).toHaveCount(0);
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(main.getByText('正文 tree-1', { exact: true })).toBeVisible();
    await expect.poll(() => queries.at(-1)?.treeAnchor).toBeUndefined();
  } finally {
    await context.close();
  }
});
test('mobile Aside preserves reading position after Back and repositions a remounted session', async ({
  browser
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await prepareNetwork(page);
    await page.route(/\/api\/agent-sessions\/tree-2\/watch(?:\?.*)?$/, (route) => {
      if (route.request().method() === 'DELETE') return json(route, { released: true });
      const session = {
        id: 'tree-2',
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'native-tree-2',
        customTitle: '树会话 2',
        sessionGroup: 'CHILD',
        activity: 'IDLE',
        control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
      };
      const text = Array.from(
        { length: 80 },
        (_, index) =>
          `Reading paragraph ${String(index).padStart(2, '0')} with enough text to occupy a line.`
      ).join('\n\n');
      return fulfillMockSessionWatch(page, route, session, sessionWatchSnapshot(session, text));
    });
    await page
      .locator('.conversation-panel')
      .filter({ hasText: '正文 tree-1' })
      .getByRole('button', { name: '查看协作网络' })
      .click();
    await chooseNetworkSession(page);
    const aside = page.locator('.workspace-aside');
    await expect(aside.getByText(/Reading paragraph 79/)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '打开辅助工作面', exact: true }).tap();
    await expect(aside.getByText(/Reading paragraph 79/)).toBeVisible();
    const scroll = aside.locator('.conversation-scroll');
    await expect
      .poll(() => scroll.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBeGreaterThan(1000);
    await scroll.evaluate((element) => {
      element.scrollTop = Math.round(element.scrollHeight / 2);
    });
    await expect(aside.locator('.conversation-latest')).toBeVisible();
    const before = await scroll.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const atCenter = element.ownerDocument.elementFromPoint(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2
      );
      return { top: element.scrollTop, text: atCenter?.textContent };
    });
    expect(before.text).toContain('Reading paragraph');
    await page.goBack();
    await expect(aside).toBeHidden();
    await page.getByRole('button', { name: '打开辅助工作面', exact: true }).tap();
    await expect(aside.getByText(/Reading paragraph 79/)).toBeVisible();
    await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(before.top);
    await expect(aside.locator('.conversation-latest')).toBeVisible();
    const afterText = await scroll.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return element.ownerDocument.elementFromPoint(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2
      )?.textContent;
    });
    expect(afterText).toBe(before.text);
    await aside.getByRole('tab', { name: '文件', exact: true }).tap();
    await aside.getByRole('tab', { name: '树会话 2', exact: true }).tap();
    await expect
      .poll(() =>
        scroll.evaluate(
          (element) => element.scrollHeight - element.clientHeight - element.scrollTop
        )
      )
      .toBeLessThanOrEqual(2);
  } finally {
    await context.close();
  }
});
test('Main and Aside keep independent session watches through width constraints and tab hiding', async ({
  page
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1920, height: 900 });
  await mockConsoleApi(
    page,
    'MANAGED',
    ['history.read', 'turn.start'],
    [],
    'DIRECTORY',
    true,
    'IDLE',
    undefined,
    '0.11.69'
  );
  const sessions = [1, 2, 3].map((index) => ({
    id: `session-${index}`,
    workspaceId: 'workspace-1',
    runner: 'codex',
    externalSessionId: `native-${index}`,
    customTitle: `双工作面会话 ${index}`,
    activity: 'RUNNING',
    control: { level: 'MANAGED', capabilities: ['history.read', 'turn.start'] }
  }));
  await mockWorkspaceUploadRelay(page, {
    received: (_upload, body) => expect(body).toEqual(Buffer.from('note'))
  });
  const watches: { sessionId: string; method: string; mode?: string; position?: string }[] = [];
  const messages: { sessionId: string; content: string }[] = [];
  const approvals: { runId: string; approvalId: string; decision: string }[] = [];
  let releaseApprovals!: () => void;
  const pendingApprovals = new Promise<void>((resolve) => {
    releaseApprovals = resolve;
  });
  await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
    json(route, {
      manifest: {
        manifestVersion: 1,
        observedAt: 1_900_000_000_000,
        conversation: { available: true, reasonCode: null },
        files: { available: true, reasonCode: null },
        git: { available: false, reasonCode: null },
        terminal: {
          available: true,
          reasonCode: null,
          supportsReplay: true,
          supportsTakeover: true,
          profiles: []
        },
        sessionAside: { apiVersion: 1 }
      }
    })
  );
  await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) =>
    json(route, { sessions, nextCursor: null })
  );
  await page.route(/\/api\/workspaces\/workspace-1\/watch$/, (route) =>
    fulfillMockWorkspaceWatch(page, route, undefined, 'DIRECTORY')
  );
  await page.route(/\/api\/agent-sessions\/session-[123]\?nodeId=node-1$/, (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    return json(route, { session: sessions.find((item) => item.id === id) });
  });
  await page.route(/\/api\/agent-sessions\/session-[123]\/watch(?:\?.*)?$/, (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    const session = sessions.find((item) => item.id === id)!;
    const body = JSON.parse(route.request().postData() ?? '{}') as {
      mode?: string;
      position?: string;
    };
    watches.push({ sessionId: id, method: route.request().method(), ...body });
    if (route.request().method() === 'DELETE') return json(route, { released: true });
    const snapshot = sessionWatchSnapshot(session, `正文 ${id}`);
    return fulfillMockSessionWatch(page, route, session, {
      ...snapshot,
      conversation: {
        ...snapshot.conversation,
        segments: snapshot.conversation.segments.map((segment) => ({
          ...segment,
          status: 'RUNNING',
          runId: `approval-run-${id}`,
          items: [
            ...segment.items,
            {
              id: `approval-${id}`,
              kind: 'approval_request',
              status: 'PENDING',
              payload: {
                approvalId: `approval-${id}`,
                approvalStatus: 'PENDING',
                approval: { toolName: 'Bash', reason: `Approve ${id}`, input: { command: 'pwd' } },
                expiresAt: 0
              }
            }
          ]
        }))
      }
    });
  });
  await page.route(
    /\/api\/agent-runs\/approval-run-session-[12]\/approvals\/approval-session-[12]\/decision$/,
    async (route) => {
      const parts = new URL(route.request().url()).pathname.split('/');
      approvals.push({
        runId: parts.at(-4)!,
        approvalId: parts.at(-2)!,
        decision: (route.request().postDataJSON() as { decision: string }).decision
      });
      await pendingApprovals;
      await json(route, {});
    }
  );
  await page.route(/\/api\/agent-sessions\/session-[123]\/context\?nodeId=node-1$/, (route) =>
    json(route, { context: null })
  );
  await page.route(/\/api\/agent-sessions\/session-[123]\/runs\?nodeId=node-1$/, (route) =>
    json(route, { runs: [] })
  );
  await page.route(/\/api\/agent-sessions\/session-[123]\/messages$/, (route) => {
    const sessionId = new URL(route.request().url()).pathname.split('/').at(-2)!;
    const body = JSON.parse(route.request().postData() ?? '{}') as {
      content: string;
      clientMessageId: string;
    };
    messages.push({ sessionId, content: body.content });
    return json(route, {
      session: sessions.find((item) => item.id === sessionId),
      run: {
        id: `run-${sessionId}`,
        sessionId,
        workspaceId: 'workspace-1',
        status: 'RUNNING',
        recoveryState: 'ACTIVE',
        clientMessageId: body.clientMessageId
      }
    });
  });
  await page.route('**/api/workspaces/workspace-1/queue?nodeId=node-1&sessionId=*', (route) =>
    json(route, { queue: { version: 0, paused: false, items: [] } })
  );
  await page.goto('/console');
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
  await page.locator('.session-link').filter({ hasText: '双工作面会话 1' }).click();
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();
  const secondRow = page.locator('.session-row').filter({ hasText: '双工作面会话 2' });
  await secondRow.hover();
  await secondRow.locator('.session-more-button').click();
  await expect(
    page.getByRole('menuitem', { name: '在侧栏打开' }).locator('[data-mar-icon="split"]')
  ).toHaveCount(1);
  await page.getByText('在侧栏打开', { exact: true }).click();
  const aside = page.locator('.workspace-aside');
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches.some(
        (item) =>
          item.sessionId === 'session-1' && item.mode === 'initial' && item.position === undefined
      )
    )
    .toBe(true);
  await expect
    .poll(() =>
      watches.some(
        (item) =>
          item.sessionId === 'session-2' && item.mode === 'initial' && item.position === 'secondary'
      )
    )
    .toBe(true);
  const mainApproval = page
    .locator('.conversation-panel')
    .filter({ hasText: '正文 session-1' })
    .locator('.approval_request');
  const asideApproval = aside.locator('.approval_request');
  await mainApproval.getByRole('button', { name: '允许', exact: true }).click();
  await asideApproval.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect.poll(() => approvals.length).toBe(2);
  expect(approvals).toEqual(
    expect.arrayContaining([
      { runId: 'approval-run-session-1', approvalId: 'approval-session-1', decision: 'APPROVED' },
      { runId: 'approval-run-session-2', approvalId: 'approval-session-2', decision: 'REJECTED' }
    ])
  );
  const approvalResponses = Promise.all(
    [1, 2].map((index) =>
      page.waitForResponse(
        (response) =>
          response.url().includes(`/approvals/approval-session-${index}/decision`) &&
          response.status() === 200
      )
    )
  );
  releaseApprovals();
  await approvalResponses;
  const mainComposer = page
    .locator('.conversation-panel')
    .filter({ hasText: '正文 session-1' })
    .locator('textarea');
  const asideComposer = aside.locator('.conversation-panel textarea');
  await asideComposer.fill('aside keyboard message');
  await asideComposer.press('Enter');
  await expect
    .poll(() => messages)
    .toContainEqual({ sessionId: 'session-2', content: 'aside keyboard message' });
  await mainComposer.fill('main keyboard message');
  await mainComposer.press('Enter');
  await expect
    .poll(() => messages)
    .toContainEqual({ sessionId: 'session-1', content: 'main keyboard message' });
  const beforeConstraint = watches.length;
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(aside).toBeHidden();
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches
        .slice(beforeConstraint)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.method === 'DELETE' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  expect(
    watches
      .slice(beforeConstraint)
      .some((item) => item.sessionId === 'session-1' && item.method === 'DELETE')
  ).toBe(false);
  const beforeRestore = watches.length;
  await page.setViewportSize({ width: 1920, height: 900 });
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches
        .slice(beforeRestore)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.mode === 'initial' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  const beforeToolSwitch = watches.length;
  await aside.getByRole('tab', { name: '文件', exact: true }).click();
  await expect
    .poll(() =>
      watches
        .slice(beforeToolSwitch)
        .some((item) => item.sessionId === 'session-2' && item.method === 'DELETE')
    )
    .toBe(true);
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileStart = watches.length;
  await page.getByRole('button', { name: '打开辅助工作面', exact: true }).click();
  await expect
    .poll(() =>
      watches
        .slice(mobileStart)
        .some(
          (item) =>
            item.sessionId === 'session-1' &&
            item.method === 'DELETE' &&
            item.position === undefined
        )
    )
    .toBe(true);
  const afterPrimaryStop = watches.length;
  await aside.getByRole('tab', { name: 'session-2', exact: true }).click();
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches
        .slice(afterPrimaryStop)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.mode === 'initial' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  expect(
    watches
      .slice(afterPrimaryStop)
      .some((item) => item.sessionId === 'session-1' && item.mode === 'initial')
  ).toBe(false);
  await aside.getByRole('tab', { name: '文件', exact: true }).click();
  await expect
    .poll(() =>
      watches
        .slice(afterPrimaryStop)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.method === 'DELETE' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  const beforeBack = watches.length;
  await page.goBack();
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      watches
        .slice(beforeBack)
        .some(
          (item) =>
            item.sessionId === 'session-1' && item.mode === 'initial' && item.position === undefined
        )
    )
    .toBe(true);

  await page.getByRole('button', { name: '打开辅助工作面', exact: true }).click();
  await aside.getByRole('tab', { name: 'session-2', exact: true }).click();
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  const beforeDesktop = watches.length;
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect
    .poll(() =>
      watches
        .slice(beforeDesktop)
        .some(
          (item) =>
            item.sessionId === 'session-1' && item.mode === 'initial' && item.position === undefined
        )
    )
    .toBe(true);
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 1920, height: 900 });
  await asideComposer.fill('retained Aside draft');
  await aside.locator('.attachment-file-input').setInputFiles({
    name: 'aside-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('note')
  });
  await expect(aside.locator('.composer-attachments')).toContainText('aside-note.txt');
  await expect(aside.getByText('已上传', { exact: true })).toBeVisible();
  await expect(aside.locator('.composer-keyboard-hint')).toBeHidden();
  const actions = await aside.locator('.composer-toolbar').evaluate((el) => {
    const stop = el.querySelector('.composer-stop-button')!.getBoundingClientRect();
    const send = el.querySelector('.composer-send-button')!.getBoundingClientRect();
    return { stopY: stop.top + stop.height / 2, sendY: send.top + send.height / 2 };
  });
  expect(Math.abs(actions.stopY - actions.sendY)).toBeLessThan(1);
  await aside.screenshot({ path: test.info().outputPath('aside-running-draft-attachment.png') });

  const beforeReplacement = watches.length;
  const thirdRow = page.locator('.session-row').filter({ hasText: '双工作面会话 3' });
  await thirdRow.hover();
  await thirdRow.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  await expect(aside.getByText('正文 session-3', { exact: true })).toBeVisible();
  await expect(aside.getByRole('tab', { name: /^session-/ })).toHaveCount(1);
  await expect(aside.getByRole('tab', { name: 'session-2', exact: true })).toHaveCount(0);
  await expect(asideComposer).toHaveValue('retained Aside draft');
  await expect(aside.locator('.composer-attachments')).toContainText('aside-note.txt');
  await expect
    .poll(() =>
      watches
        .slice(beforeReplacement)
        .some(
          (item) =>
            item.sessionId === 'session-2' &&
            item.method === 'DELETE' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  await expect
    .poll(() =>
      watches
        .slice(beforeReplacement)
        .some(
          (item) =>
            item.sessionId === 'session-3' &&
            item.mode === 'initial' &&
            item.position === 'secondary'
        )
    )
    .toBe(true);
  await expect(page.getByText('正文 session-1', { exact: true })).toBeVisible();

  await secondRow.hover();
  await secondRow.locator('.session-more-button').click();
  await page.getByRole('menuitem', { name: '在侧栏打开', exact: true }).click();
  await expect(aside.getByText('正文 session-2', { exact: true })).toBeVisible();
  await expect(aside.getByRole('tab', { name: /^session-/ })).toHaveCount(1);
  await expect(asideComposer).toHaveValue('retained Aside draft');
  await expect(aside.locator('.composer-attachments')).toContainText('aside-note.txt');
  await expect(aside.getByRole('tab', { name: '文件', exact: true })).toBeVisible();
  await expect(aside.getByRole('tab', { name: '终端', exact: true })).toHaveCount(0);
  await aside.getByRole('button', { name: '添加辅助面标签页' }).click();
  await expect(page.getByRole('menuitem', { name: '终端', exact: true })).toBeVisible();
});
test('Chat tab shares the direct indicator only while selected and connected', async ({ page }) => {
  for (const placement of ['body', 'header']) {
    await page.goto(
      '/@fs/' + resolve('test/e2e/support/workspace-tabs.html') + '?chat&placement=' + placement
    );
    const chat = page.locator('.workspace-tab[data-type=chat]');
    await expect(chat.locator('.workspace-tab-direct-icon')).toHaveCount(0);
    await chat.getByRole('tab').click();
    await expect(chat.locator('.workspace-tab-direct-icon')).toBeVisible();
    await expect(chat.locator('.direct-available-node')).toHaveAttribute(
      'aria-description',
      /Private network/
    );
    await expect(
      page.locator('.workspace-tab[data-type=workspace] .workspace-tab-direct-icon')
    ).toHaveCount(0);
    await expect(page.locator('.workspace-tab-direct-icon:visible')).toHaveCount(1);
    await page.getByRole('button', { name: 'Toggle connection' }).click();
    await expect(page.locator('.workspace-tab-direct-icon')).toHaveCount(0);
  }
});
test('Workspace tab direct Link icon preserves hover and compact status layout', async ({
  page
}) => {
  for (const locale of ['en-US', 'zh-CN']) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      '/@fs/' + resolve('test/e2e/support/workspace-tabs.html') + '?locale=' + locale
    );
    const first = page.locator('.workspace-tab').first();
    const second = page.locator('.workspace-tab').nth(1);
    const node = first.locator('.direct-available-node');
    await expect(first.getByRole('tab')).toHaveAccessibleName('Workspace one');
    await expect(node.locator('.workspace-tab-node-label')).toHaveText(
      'A very long Node name that must truncate before status indicators'
    );
    const icon = node.locator('.workspace-tab-direct-icon');
    await expect(node).toHaveCSS('text-decoration-line', 'none');
    await expect(icon).toBeVisible();
    await expect(icon).toHaveAttribute('aria-hidden', 'true');
    await expect(node).toHaveAttribute(
      'aria-description',
      'Peer-to-peer connection available (Private network IPv4 UDP)'
    );
    await icon.hover();
    await expect(
      page.getByRole('tooltip', {
        name: 'Peer-to-peer connection available (Private network IPv4 UDP)',
        exact: true
      })
    ).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(first.locator('.workspace-tab-running')).toBeVisible();
    await expect(first.locator('.workspace-tab-unread')).toHaveText(
      locale === 'en-US' ? 'Unread' : '未读'
    );
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const theme of ['daylight', 'dark']) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute('data-theme', value),
          theme
        );
        const badge = first.locator('.workspace-tab-unread');
        await expect(badge).toHaveCSS('font-size', '10px');
        await expect(badge).toHaveCSS('font-weight', '500');
        await expect(badge).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(badge).toHaveCSS('border-top-width', '1px');
        await expect(badge).toHaveCSS('border-radius', '4px');
        await expect(first.locator('.workspace-tab-meta')).toHaveCSS('font-size', '11px');
        await expect(icon).toHaveCSS('font-size', '11px');
        const runningDot = first.locator('.workspace-tab-running i');
        await expect(runningDot).toHaveCSS('width', '6px');
        await expect(runningDot).toHaveCSS('height', '6px');
        await expect(runningDot).toHaveCSS('box-shadow', 'none');
        await expect(runningDot).toHaveCSS(
          'background-color',
          theme === 'daylight' ? 'rgb(0, 132, 61)' : 'rgb(53, 213, 110)'
        );
        for (const reducedMotion of ['no-preference', 'reduce'] as const) {
          await page.emulateMedia({ reducedMotion });
          await expect(runningDot).toHaveCSS('animation-name', 'none');
          await expect(runningDot).toHaveCSS('opacity', '1');
        }
        await first.screenshot({
          path: test.info().outputPath(`workspace-tab-unread-${locale}-${width}-${theme}.png`)
        });
      }
    }
    expect(
      await node
        .locator('.workspace-tab-node-label')
        .evaluate((element) => element.scrollWidth > element.clientWidth)
    ).toBe(true);
    const labelBox = await node.locator('.workspace-tab-node-label').boundingBox();
    const iconBox = await icon.boundingBox();
    const runningBox = await first.locator('.workspace-tab-running').boundingBox();
    expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(iconBox!.x);
    expect(iconBox!.x + iconBox!.width).toBeLessThanOrEqual(runningBox!.x);
    const unread = await first.locator('.workspace-tab-unread').boundingBox();
    const tab = await first.boundingBox();
    expect(unread!.x + unread!.width).toBeLessThanOrEqual(tab!.x + tab!.width);
    await first.screenshot({
      path: test.info().outputPath('workspace-tab-direct-' + locale + '.png')
    });
    await second.getByRole('tab').focus();
    await page.keyboard.press('Enter');
    await expect(second.locator('.direct-available-node')).toHaveCount(1);
    await expect(first.locator('.direct-available-node')).toHaveCount(0);
    await expect(second.locator('.workspace-tab-direct-icon')).toBeVisible();
    await expect(first.locator('.workspace-tab-direct-icon')).toHaveCount(0);
    await expect(first.locator('.workspace-tab-running')).toBeVisible();
    await page.getByRole('button', { name: 'Toggle connection' }).click();
    await expect(page.locator('.direct-available-node')).toHaveCount(0);
    await expect(page.locator('.workspace-tab-direct-icon')).toHaveCount(0);
    await expect(first.locator('.workspace-tab-unread')).toBeVisible();
  }
});
test('Workspace tab status width changes preserve tab spacing and update overflow controls', async ({
  page
}) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto(
    '/@fs/' + resolve('test/e2e/support/workspace-tabs.html') + '?locale=en-US&layout=dynamic'
  );
  const tabs = page.locator('.workspace-tab');
  const first = tabs.first();
  await expect(first.getByRole('button', { name: 'Unpin Workspace one' })).toBeVisible();
  await expect(tabs.nth(1).getByRole('button', { name: 'Unpin Workspace two' })).toBeVisible();
  await expect(first.locator('.workspace-tab-content > span')).toHaveCSS('font-size', '13px');
  await expect(first.locator('.workspace-tab-content > span')).toHaveCSS('font-weight', '400');
  await expect(first.locator('small')).toHaveCSS('font-size', '11px');
  const initialWidth = (await first.boundingBox())!.width;
  const pinnedGapDifference = () =>
    tabs.evaluateAll(([first, second]) => {
      const gap = second!.getBoundingClientRect().left - first!.getBoundingClientRect().right;
      return Math.abs(gap - parseFloat(getComputedStyle(first!.parentElement!).columnGap));
    });
  await expect.poll(pinnedGapDifference).toBeLessThan(1);
  await page.getByRole('button', { name: 'Toggle status', exact: true }).click();
  await expect(first.locator('.workspace-tab-running')).toBeVisible();
  expect((await first.boundingBox())!.width).toBeGreaterThan(initialWidth + 4);
  await expect.poll(pinnedGapDifference).toBeLessThan(1);
  await page.getByRole('button', { name: 'Toggle status', exact: true }).click();
  await expect(first.locator('.workspace-tab-running')).toHaveCount(0);
  await expect.poll(pinnedGapDifference).toBeLessThan(1);

  await page.locator('.workspace-tabs').evaluate((element) => {
    const style = getComputedStyle(element);
    const width =
      [...element.children].reduce((sum, child) => sum + child.getBoundingClientRect().width, 0) +
      parseFloat(style.columnGap) * (element.children.length - 1) +
      parseFloat(style.paddingLeft) +
      parseFloat(style.paddingRight) +
      4;
    element.closest('main')!.style.maxWidth = width + 'px';
  });
  const menu = page.getByRole('button', { name: 'All open workspaces', exact: true });
  await expect(menu).toHaveCount(0);
  await page.getByRole('button', { name: 'Toggle status', exact: true }).click();
  await expect(first.locator('.workspace-tab-running')).toBeVisible();
  await expect(menu).toBeVisible();
});
for (const language of [
  {
    locale: 'zh-CN',
    open: '进入控制台',
    work: '工作',
    menu: '全部已打开工作区',
    browsePrevious: '向左浏览工作区标签',
    browseNext: '向右浏览工作区标签',
    unread: '未读',
    running: '运行中',
    workspaceRunning: '工作区有活动任务',
    workspaceUnread: '工作区有未读会话通知'
  },
  {
    locale: 'en-US',
    open: 'Open console',
    work: 'Work',
    menu: 'All open workspaces',
    browsePrevious: 'Browse previous workspace tabs',
    browseNext: 'Browse next workspace tabs',
    unread: 'Unread',
    running: 'Running',
    workspaceRunning: 'Workspace has an active task',
    workspaceUnread: 'Workspace has unread session notifications'
  }
] as const) {
  test(
    'Workspace tab indicators follow authoritative task and unread refreshes: ' + language.locale,
    async ({ page }) => {
      await mockConsoleApi(
        page,
        'MANAGED',
        ['history.read', 'turn.start'],
        [],
        'GIT_WORKSPACE',
        true,
        'RUNNING'
      );
      await page.addInitScript(
        (locale) => localStorage.setItem('mar.locale.v2', locale),
        language.locale
      );
      await mockEmptyWorkspaceFiles(
        page,
        Array.from({ length: 7 }, (_, i) => 'workspace-' + (i + 2))
      );
      await page.route('**/api/workspaces?nodeId=node-1', (route) =>
        json(route, {
          workspaces: Array.from({ length: 8 }, (_, i) => ({
            id: 'workspace-' + (i + 1),
            path: '/project-' + (i + 1),
            kind: 'DIRECTORY'
          }))
        })
      );
      await page.route(/\/api\/agent-sessions\?nodeId=node-1(?:&.*)?$/, (route) => {
        if (new URL(route.request().url()).searchParams.get('workspaceId') === 'workspace-1')
          return route.fallback();
        return json(route, { sessions: [], nextCursor: null });
      });
      const now = Date.now();
      const entry = (id: string, sessionId: string) => ({
        id,
        kind: 'run',
        title: 'Task complete',
        message: 'Open the session',
        createdAt: now,
        updatedAt: now,
        expiresAt: now + 3_600_000,
        read: false,
        target: {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId
        }
      });
      const run = (id: string, status: string) => ({
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        runId: id,
        sessionId: id,
        sessionTitle: 'Workspace task',
        runner: 'codex',
        status,
        createdAt: now,
        startedAt: now,
        sortAt: now,
        updatedAt: now,
        completedAt: null,
        version: 1
      });
      let notifications: ReturnType<typeof entry>[] = [];
      let recentRuns: ReturnType<typeof run>[] = [];
      const reads: string[] = [];
      await page.route('**/api/notifications', (route) =>
        json(route, { notifications, recentRuns })
      );
      await page.route('**/api/notifications/session/read', (route) => {
        const target = route.request().postDataJSON() as { sessionId: string };
        reads.push(target.sessionId);
        notifications = notifications.map((value) =>
          value.target.sessionId === target.sessionId ? { ...value, read: true } : value
        );
        return json(route, {});
      });
      const invalidate = async (message: Record<string, unknown>) =>
        page.evaluate((value) => {
          const sockets = (
            window as unknown as {
              __consoleMockWorkbenchWebSocket: {
                instances: { url: string; readyState: number; dispatchEvent(event: Event): void }[];
              };
            }
          ).__consoleMockWorkbenchWebSocket.instances;
          const socket = sockets.find(
            (value) => value.url.includes('/api/workbench/live') && value.readyState === 1
          );
          if (socket === undefined) throw new Error('Mock workbench connection is not ready');
          socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));
        }, message);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto('/console');
      await page.getByRole('button', { name: language.open }).click();
      await page.getByRole('button', { name: language.work, exact: true }).click();
      const tree = page.locator('.workspace-tree');
      await tree.getByRole('button', { name: /node-1/ }).click();
      await tree.getByRole('button', { name: 'project-1', exact: true }).click();
      await page.locator('.session-list button').first().click();
      await expect(page.locator('.session-link.selected')).toHaveCount(1);
      await tree.getByRole('button', { name: 'project-2', exact: true }).click();
      const first = page.locator('.workspace-tab[data-tab-id="node-1:workspace-1"]');
      const second = page.locator('.workspace-tab[data-tab-id="node-1:workspace-2"]');
      notifications = [entry('first', 'session-1'), entry('second', 'unloaded-session')];
      recentRuns = [run('first-task', 'RUNNING'), run('second-task', 'CANCELLING')];
      await invalidate({ type: 'recent-run.updated', run: recentRuns[0] });
      await expect(first.getByRole('tab')).toHaveAttribute('aria-selected', 'false');
      await expect(first.getByRole('tab')).toHaveAccessibleDescription(
        `${language.workspaceRunning}, ${language.workspaceUnread}`
      );
      await expect(first.locator('.workspace-tab-running')).toBeVisible();
      await expect(first.locator('.workspace-tab-unread')).toHaveText(language.unread);
      await expect(second.locator('.workspace-tab-running, .workspace-tab-unread')).toHaveCount(0);
      const beforeRead = reads.length;
      await first.getByRole('tab').click();
      await page.locator('.session-list button').first().click();
      await expect.poll(() => reads.length).toBeGreaterThan(beforeRead);
      expect(notifications.find((value) => value.id === 'first')?.read).toBe(true);
      expect(notifications.find((value) => value.id === 'second')?.read).toBe(false);
      await expect(first.locator('.workspace-tab-unread')).toBeVisible();
      await expect(page.locator('.conversation-header .mar-session-activity')).toHaveCount(0);
      const palette = await page.locator('html').evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        try {
          probe.style.color = 'var(--mar-control-color-success)';
          return getComputedStyle(probe).color;
        } finally {
          probe.remove();
        }
      });
      const expectActivityIndicator = async (dot: Locator, label: string, color: string) => {
        await expect(dot).toBeVisible();
        await expect(dot).not.toHaveAttribute('tabindex', '0');
        await expect(dot.locator('i')).toHaveCSS('animation-name', 'none');
        await expect(dot.locator('i')).toHaveCSS('box-shadow', 'none');
        await expect(dot.locator('i')).toHaveCSS('background-color', color);
        await expect(dot).not.toHaveAttribute('title');
        await dot.hover();
        await expect(page.getByRole('tooltip')).toHaveText(label);
        await page.mouse.move(0, 0);
      };
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const workspaceDot = first.locator('.workspace-tab-running');
      const sessionDot = page.locator('.session-list .mar-session-activity').first();
      await expectActivityIndicator(workspaceDot, language.workspaceRunning, palette);
      await expectActivityIndicator(sessionDot, language.running, palette);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const dot of [workspaceDot, sessionDot])
        await expect(dot.locator('i')).toHaveCSS('animation-name', 'none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      notifications = notifications.map((value) => ({ ...value, read: true }));
      await invalidate({
        type: 'notification.session-read',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'unloaded-session'
      });
      await expect(first.locator('.workspace-tab-unread')).toHaveCount(0);
      await expect(first.locator('.workspace-tab-running')).toBeVisible();
      await second.getByRole('tab').click();
      notifications = [entry('last-unread', 'session-1')];
      await invalidate({ type: 'recent-run.updated', run: recentRuns[0] });
      await expect(first.locator('.workspace-tab-unread')).toBeVisible();
      await first.getByRole('tab').click();
      await page.locator('.session-list button').first().click();
      await expect(first.locator('.workspace-tab-unread')).toHaveCount(0);
      await expect(first.locator('.workspace-tab-running')).toBeVisible();
      recentRuns = [run('first-task', 'SUCCEEDED'), run('second-task', 'CANCELLING')];
      await invalidate({ type: 'recent-run.updated', run: recentRuns[0] });
      await expect(first.getByRole('tab')).toHaveAccessibleDescription(language.workspaceRunning);
      await expect(workspaceDot.locator('i')).toHaveCSS('background-color', palette);
      recentRuns = [];
      await invalidate({ type: 'recent-run.removed', nodeId: 'node-1', runId: 'second-task' });
      await expect(first.locator('.workspace-tab-running')).toHaveCount(0);

      for (let i = 2; i <= 8; i += 1) {
        await tree.getByRole('button', { name: 'project-' + i, exact: true }).click();
      }
      notifications = [entry('menu-unread', 'unloaded-session')];
      recentRuns = [run('menu-task', 'CANCELLING')];
      await invalidate({ type: 'recent-run.updated', run: recentRuns[0] });
      await expect(first.locator('.workspace-tab-unread')).toBeVisible();
      await page.setViewportSize({ width: 1024, height: 900 });
      // The newest tab is at the left edge. Wait for scrolling to settle before hovering.
      await expect(
        page.getByRole('button', { name: language.browsePrevious, exact: true })
      ).toBeDisabled();
      await expect(
        page.getByRole('button', { name: language.browseNext, exact: true })
      ).toBeEnabled();
      await page.getByRole('button', { name: language.menu, exact: true }).click();
      const menuItem = page
        .locator('.workspace-tab-menu-list [role="menuitem"]')
        .filter({ hasText: 'project-1' });
      await expect(menuItem.locator('.workspace-tab-unread')).toHaveText(language.unread);
      await expect(menuItem).toHaveAccessibleDescription(
        `${language.workspaceRunning}, ${language.workspaceUnread}`
      );
      await expectActivityIndicator(
        menuItem.locator('.workspace-tab-running'),
        language.workspaceRunning,
        palette
      );
      await page.keyboard.press('Escape');
      await expect(menuItem).toBeHidden();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator('.workspace-tab-strip-header')).toHaveCount(0);
      await expect(page.locator('.workspace-tab-strip-body')).toHaveCount(1);
      await first.scrollIntoViewIfNeeded();
      await expect(first.locator('.workspace-tab-unread')).toBeVisible();
      await expect(first.locator('.workspace-tab-running')).toHaveCSS('flex-shrink', '0');
      await expect(first.getByRole('tab')).toHaveAccessibleDescription(
        `${language.workspaceRunning}, ${language.workspaceUnread}`
      );
      await expectActivityIndicator(workspaceDot, language.workspaceRunning, palette);
      const bounds = await first.locator('.workspace-tab-unread').boundingBox();
      const tabBounds = await first.boundingBox();
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(tabBounds!.x + tabBounds!.width);
      await page.locator('.workspace-tabs').screenshot({
        path: test.info().outputPath('workspace-tab-indicators-' + language.locale + '.png')
      });
    }
  );
}
