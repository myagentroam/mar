import { expect, test, type Locator, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/web-core/src/view/workspace/WorkspaceCollaborationDialog.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceCollaborationCanvas.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceCollaborationToolbar.vue
// @test-covers packages/web-core/src/view/workspace/WorkspaceCollaborationButton.vue

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/collaboration-network.html', {
    protocolSource: true
  });
});
test.afterAll(async () => {
  await fixture?.close();
});

async function openFullNetwork(
  page: Page,
  theme: 'dark' | 'daylight',
  titleMode?: 'long' | 'unbroken'
) {
  await page.goto(
    `${fixture.url}collaboration-network.html?theme=${theme}${titleMode ? `&titleMode=${titleMode}` : ''}`
  );
  await page.getByRole('button', { name: '查看协作网络' }).click();
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  await dialog.getByRole('radio', { name: '查看全部' }).check();
  const port = dialog.locator('.network-viewport');
  const current = port.locator('[aria-current="true"]');
  await expect(current).toBeVisible();
  return { dialog, port, current };
}

async function showBoard(dialog: Locator) {
  await dialog.getByRole('radio', { name: '协作白板' }).check();
}

function titleLayout(label: Locator) {
  return label.evaluate((el) => ({
    lines: Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)),
    clipped: el.scrollHeight > el.clientHeight
  }));
}

async function expectBoardTagPalette(tag: Locator, kind: 'followed' | 'own') {
  const { color, backgroundColor } = await tag.evaluate((element, kind) => {
    const probe = document.createElement('span');
    probe.style.color =
      kind === 'followed' ? 'var(--mar-color-accent)' : 'var(--mar-text-secondary)';
    probe.style.backgroundColor =
      kind === 'followed' ? 'var(--mar-color-accent-bg)' : 'var(--mar-bg-panel)';
    element.after(probe);
    const { color, backgroundColor } = getComputedStyle(probe);
    probe.remove();
    return { color, backgroundColor };
  }, kind);
  await expect(tag).toHaveCSS('color', color);
  await expect(tag).toHaveCSS('background-color', backgroundColor);
}

async function edgeHitPoint(edge: Locator, distance = 0) {
  return edge.evaluate((element, distance) => {
    const path = element as SVGPathElement;
    const transform = path.getScreenCTM()!;
    const length = path.getTotalLength();
    for (const fraction of [0.5, 0.25, 0.75, 0.125, 0.875]) {
      const point = path.getPointAtLength(length * fraction).matrixTransform(transform);
      const next = path.getPointAtLength(length * fraction + 1).matrixTransform(transform);
      const dx = next.x - point.x;
      const dy = next.y - point.y;
      const norm = Math.hypot(dx, dy);
      for (const side of [1, -1]) {
        const x = point.x - (dy / norm) * distance * side;
        const y = point.y + (dx / norm) * distance * side;
        const [top, ...overlaps] = document.elementsFromPoint(x, y);
        const isEdge = (el: Element) => el.matches('.edge-hit-area');
        if (
          distance === 0
            ? top === path || (top && isEdge(top) && overlaps.includes(path))
            : top === path && !overlaps.some(isEdge)
        ) {
          return { x, y };
        }
      }
    }
    throw new Error('The dashed edge has no visible hit area');
  }, distance);
}

async function expectCentered(feedback: Locator) {
  await expect(feedback).toBeVisible();
  await expect
    .poll(() =>
      feedback.evaluate((el) => {
        const section = el.closest('section')!;
        const heading = section.querySelector('h3')!.parentElement!;
        const bounds = section.getBoundingClientRect();
        const start =
          heading.getBoundingClientRect().bottom +
          parseFloat(getComputedStyle(heading).marginBlockEnd);
        const end =
          section.parentElement!.getBoundingClientRect().bottom -
          parseFloat(getComputedStyle(section).paddingBlockEnd);
        const content = el.getBoundingClientRect();
        return {
          room: end - start > content.height,
          x: Math.abs(content.x + content.width / 2 - (bounds.x + bounds.width / 2)) < 2,
          y: Math.abs(content.y + content.height / 2 - (start + end) / 2) < 2
        };
      })
    )
    .toEqual({ room: true, x: true, y: true });
}

test('centers recent-message feedback below the title on desktop and mobile', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const response = Promise.withResolvers<void>();
  let firstRead = true;
  await page.route('**/api/agent-sessions/*/turns?**', async (route) => {
    if (firstRead) {
      firstRead = false;
      await response.promise;
      return route.fulfill({ status: 503 });
    }
    await route.fulfill({ json: { unit: 'SEGMENT', nextCursor: null, segments: [] } });
  });
  await page.goto(`${fixture.url}collaboration-network.html?theme=dark&compact&messageRequests`);
  await page.getByRole('button', { name: '查看协作网络' }).click();
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  const messages = dialog.getByRole('region', { name: '最近消息' });
  const title = messages.getByRole('heading', { name: '发布协调' });
  const loading = messages.getByRole('status', { name: '正在读取最近消息' });
  const spinner = loading.locator('.mar-busy-indicator');

  await expect(title).toBeVisible();
  try {
    await expectCentered(spinner);
    await dialog.locator('.mar-ui-dialog').screenshot({
      path: info.outputPath('collaboration-message-loading.png'),
      animations: 'disabled'
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await expectCentered(spinner);
  } finally {
    response.resolve();
  }
  const failure = messages.getByRole('status').filter({ hasText: '无法读取最近消息。' });
  await expectCentered(failure);
  await failure.getByRole('button', { name: '重试' }).click();
  await expectCentered(messages.getByText('此会话还没有 Agent 回复。'));
  await expect(loading).toHaveCount(0);
});

test('opens on the entry reply, switches to a dashed edge board, and returns to the selected reply', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const reads: string[] = [];
  let failPeer = true;
  await page.route('**/api/agent-sessions/*/turns?**', async (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split('/').at(-2)!;
    reads.push(id);
    if (id === 'peer-a' && failPeer) {
      failPeer = false;
      return route.fulfill({ status: 503 });
    }
    const text =
      id === 'release-current'
        ? '回归测试已完成，**关键用例全部通过**。\n\n- 发布前冒烟检查已通过。\n- 权限审查的结论已记录在协作白板。\n\n下一步：确认发布窗口后生成制品。'
        : '安全审查已完成，未发现阻塞项。';
    return route.fulfill({
      json: {
        unit: 'SEGMENT',
        nextCursor: null,
        segments: [
          {
            id: 'segment',
            turnId: 'turn',
            sessionId: id,
            runId: null,
            index: 0,
            status: 'SUCCEEDED',
            items: [
              {
                id: 'earlier',
                kind: 'assistant_message',
                status: 'COMPLETED',
                payload: { text: '旧回复' }
              },
              {
                id: 'latest',
                kind: 'assistant_message',
                status: 'COMPLETED',
                payload: { text },
                startedAt: Date.UTC(2026, 11, 4, 6, 32)
              },
              {
                id: 'tool',
                kind: 'tool_call',
                status: 'COMPLETED',
                payload: { text: '不应显示的工具结果' }
              }
            ]
          }
        ]
      }
    });
  });
  await page.goto(`${fixture.url}collaboration-network.html?theme=dark&compact&messageRequests`);
  const entry = page.getByRole('button', { name: '查看协作网络' });
  await entry.click();
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  const messages = dialog.getByRole('region', { name: '最近消息' });
  const messageMode = dialog.getByRole('radio', { name: '最近消息' });
  const boardMode = dialog.getByRole('radio', { name: '协作白板' });
  const scale = dialog.locator('output');
  await expect(messageMode).toBeChecked();
  await expect(messages.getByRole('heading', { name: '发布协调' })).toBeVisible();
  await expect(messages.getByText('关键用例全部通过', { exact: true })).toBeVisible();
  await expect(messages.getByText(/旧回复|不应显示的工具结果/)).toHaveCount(0);
  expect(reads).toEqual(['release-current']);
  const model = messages.locator('.message-model');
  await expect(model).toBeVisible();
  await expect(model).toHaveText('GPT-6.3-Astra Medium');
  await expect(model).toHaveAttribute('data-type', 'info');
  await expect(model).toHaveAttribute('data-effect', 'plain');
  const fitted = await scale.innerText();
  expect(Number.parseInt(fitted)).toBeLessThanOrEqual(100);
  const panel = dialog.locator('.mar-ui-dialog');
  await page.mouse.move(0, 0);
  await panel.screenshot({
    path: info.outputPath('selected-session-latest-message.png'),
    animations: 'disabled'
  });

  const edge = dialog.getByRole('button', { name: '安全审查 向 发布协调 共享协作白板' });
  const hit = await edgeHitPoint(edge);
  await page.mouse.click(hit.x, hit.y);
  await expect(boardMode).toBeChecked();
  await expect(edge).toHaveAttribute('aria-pressed', 'true');
  await expect(
    dialog.getByRole('region', { name: '协作白板' }).getByText('核对权限审查的结论。').first()
  ).toBeVisible();
  await expect(scale).toHaveText(fitted);
  expect(reads).toEqual(['release-current']);
  await page.mouse.move(0, 0);
  await panel.screenshot({
    path: info.outputPath('selected-edge-collaboration-whiteboard.png'),
    animations: 'disabled'
  });
  const zoomIn = dialog.getByRole('button', { name: '放大', exact: true });
  await zoomIn.focus();
  for (let step = 0; step < 7; step++) await page.keyboard.press('Enter');
  await expect(scale).toHaveText('200%');
  await expect(zoomIn).toBeDisabled();
  await dialog.getByRole('button', { name: '定位', exact: true }).click();
  await expect(scale).toHaveText('200%');
  await panel.screenshot({ path: info.outputPath('manual-zoom-200.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '适应全图' }).click();
  await expect(scale).toHaveText(fitted);
  await expect(boardMode).toBeChecked();

  await messageMode.check();
  await expect(messages.getByText('关键用例全部通过', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '安全审查', exact: true }).press('Enter');
  await expect(messages.getByRole('heading', { name: '安全审查' })).toBeVisible();
  await expect(messages.getByText('Review Model', { exact: true })).toBeVisible();
  await expect(messages.getByText('GPT-6.3-Astra Medium')).toHaveCount(0);
  await expect(messages.getByText('无法读取最近消息。')).toBeVisible();
  await expect(messages.getByText('关键用例全部通过', { exact: true })).toHaveCount(0);
  const retryMessage = messages.getByRole('button', { name: '重试' });
  await retryMessage.focus();
  await page.keyboard.press('Enter');
  await expect(messages.getByText('安全审查已完成，未发现阻塞项。')).toBeVisible();
  await expect(messages.getByRole('heading', { name: '安全审查' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await entry.click();
  await expect(messageMode).toBeChecked();
  await expect(messages.getByText('关键用例全部通过', { exact: true })).toBeVisible();
});

test('wraps the model tag at 320px and clears it for a session without a model', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const name = 'LongModelName'.repeat(6);
  await page.goto(
    `${fixture.url}collaboration-network.html?theme=daylight&compact&modelLabel=${name}`
  );
  await page.getByRole('button', { name: '查看协作网络' }).click();
  const messages = page.getByRole('region', { name: '最近消息' });
  const model = messages.locator('.message-model');
  await expect(model).toHaveText(`${name} Medium`);
  await expect(model).toBeVisible();
  expect(
    await model.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth &&
        el.scrollHeight <= el.clientHeight &&
        el.clientHeight > parseFloat(getComputedStyle(el).lineHeight) * 2
    )
  ).toBe(true);
  expect(await messages.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('button', { name: '发布计划', exact: true }).press('Enter');
  await expect(messages.getByRole('heading', { name: '发布计划' })).toBeVisible();
  await expect(model).toHaveCount(0);
});

test('renders the latest reply without workspace file or image actions the inspector cannot perform', async ({
  page
}) => {
  await page.route('**/api/agent-sessions/*/turns?**', (route) =>
    route.fulfill({
      json: {
        unit: 'SEGMENT',
        nextCursor: null,
        segments: [
          {
            id: 'segment',
            turnId: 'turn',
            sessionId: 'release-current',
            runId: null,
            index: 0,
            status: 'SUCCEEDED',
            items: [
              {
                id: 'reply',
                kind: 'assistant_message',
                status: 'COMPLETED',
                payload: {
                  text: [
                    '[发布说明](docs/release.md#L8)；[外部文档](https://example.com/guide)。',
                    '![工作区图表](charts/release.png)',
                    '![公开图表](https://example.com/chart.png)'
                  ].join('\n\n')
                }
              }
            ]
          }
        ]
      }
    })
  );
  await page.route('https://example.com/chart.png', (route) => route.fulfill({ status: 204 }));
  await page.goto(`${fixture.url}collaboration-network.html?compact&messageRequests`);
  await page.getByRole('button', { name: '查看协作网络' }).click();
  const messages = page.getByRole('region', { name: '最近消息' });
  await expect(messages.getByText('发布说明', { exact: true })).toBeVisible();
  await expect(messages.getByRole('link', { name: '发布说明' })).toHaveCount(0);
  await expect(messages.getByRole('link', { name: '外部文档' })).toHaveAttribute(
    'href',
    'https://example.com/guide'
  );
  await expect(messages.getByText('工作区图表', { exact: true })).toBeVisible();
  await expect(messages.getByRole('img', { name: '工作区图表' })).toHaveCount(0);
  await expect(messages.getByRole('img', { name: '公开图表' })).toHaveAttribute(
    'src',
    'https://example.com/chart.png'
  );
  await expect(messages.getByRole('button', { name: /公开图表/ })).toHaveCount(0);
});

test('defaults to Running only on every open of a small network, even when nothing is running', async ({
  page
}) => {
  await page.goto(`${fixture.url}collaboration-network.html?compact`);
  const entry = page.getByRole('button', { name: '查看协作网络' });
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  const runningOnly = dialog.getByRole('radio', { name: '只看运行' });
  const all = dialog.getByRole('radio', { name: '查看全部' });
  const current = dialog.locator('[aria-current="true"]');
  const running = dialog.getByRole('button', { name: '安全审查', exact: true });
  const sleeping = dialog.getByRole('button', { name: '回归测试', exact: true });
  await entry.click();
  await expect(runningOnly).toBeChecked();
  await expect(running).toBeVisible();
  await expect(sleeping).toHaveCount(0);

  await all.check();
  await expect(sleeping).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-none-running')));
  await expect(dialog.getByText('运行中 · 0')).toBeVisible();
  await expect(all).toBeChecked();

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await entry.click();
  await expect(runningOnly).toBeChecked();
  await expect(dialog.getByText('运行中 · 0')).toBeVisible();
  await expect(current).toBeVisible();
  await expect(dialog.getByRole('button', { name: '发布计划', exact: true })).toBeVisible();
  await expect(running).toHaveCount(0);
  await expect(sleeping).toHaveCount(0);
});

test('Forced colors distinguish the selected node from the current session', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  const { port, current } = await openFullNetwork(page, 'dark', 'long');
  const child = port.getByRole('button', { name: /^回归测试：核对[^·]+$/ });
  await child.click();
  await page.mouse.move(0, 0);
  await child.blur();
  await expect(child).toHaveAttribute('aria-pressed', 'true');
  await expect(child.locator('.network-node-title')).toHaveCSS('text-decoration-line', 'underline');
  await expect(current).toHaveAttribute('aria-pressed', 'false');
  await expect(current.locator('.network-node-title')).toHaveCSS('text-decoration-line', 'none');
});

test('shows clipped titles on demand and distinguishes shared boards from the selected session’s board', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1480, height: 940 });
  const { dialog, port, current } = await openFullNetwork(page, 'dark', 'long');
  const board = dialog.getByRole('region', { name: '协作白板', exact: true });
  const child = port.getByRole('button', { name: /^回归测试：核对[^·]+$/ });
  const anchorName = (await current.locator('.network-node-title').textContent())!;
  const childName = (await child.textContent())!.trim();
  const tooltip = dialog.getByRole('tooltip');
  await expect(dialog.getByRole('heading', { name: '协作网络' })).toHaveCSS('font-weight', '400');
  const anchorSubtitle = dialog.getByText(anchorName, { exact: true }).first();
  await expect(anchorSubtitle).toHaveCSS('text-overflow', 'ellipsis');
  await anchorSubtitle.hover();
  await expect(tooltip).toHaveText(anchorName);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(tooltip).not.toBeVisible();
  await child.hover();
  await expect(tooltip).toHaveText(childName);
  await page.mouse.move(1, 1);
  await expect(tooltip).not.toBeVisible();
  await port.getByRole('button', { name: '会话操作：文档更新', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(child).toBeFocused();
  await expect(tooltip).toHaveText(childName);
  await expect(child.locator('.network-node-title')).toHaveCSS('font-weight', '400');
  await child.press('Enter');
  await showBoard(dialog);
  const followedHeading = board.getByRole('heading', { name: `${anchorName}` });
  await expect(followedHeading).toBeVisible();
  await expect(followedHeading).toHaveAccessibleDescription('关注');
  const showOwn = board.getByRole('button', { name: '查看自有白板' });
  await showOwn.press('Space');
  await expect(board.getByRole('button', { name: '查看关注的白板' })).toBeFocused();
  const heading = board.getByRole('heading', { name: `${childName}`, exact: true });
  await expect(heading).toHaveAccessibleDescription('自有');
  await expect(heading).toHaveCSS('font-weight', '400');
  const clippedTitle = heading.getByText(`${childName}`, { exact: true });
  await expect.poll(() => titleLayout(clippedTitle)).toEqual({ lines: 2, clipped: true });
  const [clippedBox, clippedIconBox] = await Promise.all([
    clippedTitle.boundingBox(),
    heading.locator('[data-mar-icon="collection"]').boundingBox()
  ]);
  expect(
    Math.abs(
      clippedBox!.y + clippedBox!.height / 4 - clippedIconBox!.y - clippedIconBox!.height / 2
    )
  ).toBeLessThan(1);
  await heading.hover();
  await expect(tooltip).toHaveText(`${childName}`);
  await page.mouse.move(1, 1);
  await dialog.getByRole('button', { name: '定位', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('radio', { name: '协作白板' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(heading).toBeFocused();
  await expect(tooltip).toHaveText(`${childName}`);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(tooltip).not.toBeVisible();

  await expect(board.getByText('协作白板暂无内容。')).toBeVisible();
  const shared = port.getByRole('button', { name: `${anchorName} 向 ${childName} 共享协作白板` });
  await port.focus();
  await page.keyboard.press('Tab');
  await expect(shared).toBeFocused();
  await page.keyboard.press('Space');
  const sharedHeading = board.getByRole('heading', { name: `${anchorName}` });
  await expect(sharedHeading).toBeVisible();
  await expect(sharedHeading).toHaveAccessibleDescription('关注');
  await expect(shared).toBeFocused();
  await expect(shared).toHaveAttribute('aria-pressed', 'true');
  await expect(child).toHaveAttribute('aria-pressed', 'false');
  await expect(showOwn).toHaveCount(0);
  await expect(board.getByText('发布前先核对回归结果。')).toBeVisible();
  await page.screenshot({
    path: info.outputPath('collaboration-network-board-title-desktop.png'),
    animations: 'disabled'
  });
  await sharedHeading.hover();
  await expect(tooltip).toHaveText(`${anchorName}`);
  await page.screenshot({
    path: info.outputPath('collaboration-network-long-titles.png'),
    animations: 'disabled'
  });
  await child.click();
  await showBoard(dialog);
  await expect(sharedHeading).toBeVisible();
  await expect(shared).toHaveAttribute('aria-pressed', 'false');
  await expect(child).toHaveAttribute('aria-pressed', 'true');
  await showOwn.click();
  await expect(heading).toBeVisible();
  await expect(board.getByText('协作白板暂无内容。')).toBeVisible();
});

test('keeps a two-line current node highlighted while another board is selected', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1480, height: 940 });
  const { dialog, port, current } = await openFullNetwork(page, 'dark', 'long');
  const zoomIn = dialog.getByRole('button', { name: '放大', exact: true });
  await zoomIn.focus();
  for (let step = 0; step < 14; step++) await page.keyboard.press('Enter');
  await expect(dialog.locator('output')).toHaveText('200%');
  await dialog.getByRole('button', { name: '定位', exact: true }).click();

  const currentTitle = current.locator('.network-node-title');
  await expect.poll(() => titleLayout(currentTitle)).toEqual({ lines: 2, clipped: true });
  await expect(current).toHaveCSS('border-top-color', 'rgb(77, 163, 255)');
  const child = port.getByRole('button', { name: /^回归测试：核对[^·]+$/ });
  await expect
    .poll(() => titleLayout(child.locator('.network-node-title')))
    .toEqual({
      lines: 2,
      clipped: true
    });
  await child.press('Enter');
  await showBoard(dialog);
  await expect(child).toHaveAttribute('aria-pressed', 'true');
  await expect(child).not.toHaveCSS('border-top-color', 'rgb(77, 163, 255)');
  await expect(current).toHaveAttribute('aria-pressed', 'false');
  await expect(current).toHaveCSS('border-top-color', 'rgb(77, 163, 255)');
  const [nodeBox, badgeBox] = await Promise.all([
    current.boundingBox(),
    current.getByText('当前会话', { exact: true }).boundingBox()
  ]);
  expect(badgeBox!.y + badgeBox!.height).toBeLessThan(nodeBox!.y + nodeBox!.height - 1);

  const arrows = await port.locator('.edge-parent').evaluateAll((edges) =>
    edges.map((edge) => {
      const path = edge as SVGPathElement;
      const length = path.getTotalLength();
      const beforeArrow = path.getPointAtLength(length - 8);
      const tip = path.getPointAtLength(length);
      const markerId = path.getAttribute('marker-end')!.slice(5, -1);
      const marker = document.getElementById(markerId)!.firstElementChild!;
      return {
        straight: Math.abs(tip.x - beforeArrow.x) < 0.1 && tip.y - beforeArrow.y > 7.9,
        sameStroke: getComputedStyle(path).stroke === getComputedStyle(marker).stroke
      };
    })
  );
  expect(arrows).toHaveLength(27);
  expect(arrows.every(({ straight, sameStroke }) => straight && sameStroke)).toBe(true);
  await page.mouse.move(1, 1);
  await dialog.screenshot({ path: info.outputPath('collaboration-network-current-node.png') });
});

for (const [width, theme] of [
  [1360, 'dark'],
  [390, 'daylight']
] as const) {
  test(`centers whiteboard loading below the heading at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const { dialog } = await openFullNetwork(page, theme);
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-loading')));
    await showBoard(dialog);
    const board = dialog.getByRole('region', { name: '协作白板', exact: true });
    const loading = board.getByRole('status', { name: '正在读取协作白板' });
    await expect(board.getByRole('heading').first()).toBeVisible();
    await expectCentered(loading.locator('.mar-busy-indicator'));
    await dialog
      .locator('.mar-ui-dialog')
      .screenshot({ path: info.outputPath(`board-loading-${width}.png`), animations: 'disabled' });
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-recovered')));
    await expect(loading).toHaveCount(0);
    await expect(board.getByText('核对权限审查的结论。')).toBeVisible();
  });
}

test('keeps stale board content hidden until the navigation retry succeeds', async ({ page }) => {
  const { dialog, port, current } = await openFullNetwork(page, 'dark');
  await showBoard(dialog);
  const board = dialog.getByRole('region', { name: '协作白板', exact: true });
  const more = dialog.getByRole('button', { name: '会话操作：发布协调', exact: true });
  const content = board.getByText('核对权限审查的结论。', { exact: true });
  await expect(content).toBeVisible();
  await more.press('Enter');
  await expect(dialog.getByRole('menuitem', { name: '在侧栏打开' })).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-failed')));
  await expect(dialog.getByRole('menu')).toBeHidden();
  await expect(port).toBeFocused();
  await expect(content).toBeHidden();
  await dialog.getByRole('button', { name: '重试' }).click();
  await expectCentered(
    board.getByRole('status', { name: '正在读取协作白板' }).locator('.mar-busy-indicator')
  );
  await expect(content).toBeHidden();
  await expect(more).toBeDisabled();
  await expect(current).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-recovered')));
  await expect(content).toBeVisible();
  await expect(more).toBeEnabled();
});

test('opens the full network from a deep Aside session and centers only its entry', async ({
  page
}) => {
  await page.setViewportSize({ width: 1480, height: 940 });
  const { dialog, port } = await openFullNetwork(page, 'dark');
  const layout = () =>
    port.locator('[data-network-node]').evaluateAll((nodes) =>
      nodes
        .map((node) => {
          const { dataset, style } = node as HTMLElement;
          return [dataset.networkNode, style.left, style.top].join(':');
        })
        .sort()
    );
  const mainLayout = await layout();
  expect(mainLayout).toHaveLength(31);
  const edgeLayout = () =>
    port
      .locator('.edge-parent, .edge-sharing')
      .evaluateAll((paths) =>
        paths
          .map((path) => `${path.getAttribute('class')?.split(' ')[0]}:${path.getAttribute('d')}`)
          .sort()
      );
  const mainEdges = await edgeLayout();
  await port.getByRole('button', { name: '发布前冒烟', exact: true }).press('Shift+F10');
  await dialog.getByRole('menuitem', { name: '在侧栏打开' }).click();
  await expect(dialog).toBeHidden();
  await page
    .getByRole('complementary', { name: 'Aside' })
    .getByRole('button', { name: '查看协作网络' })
    .click();
  await expect(dialog.getByRole('radio', { name: '只看运行' })).toBeChecked();
  await dialog.getByRole('radio', { name: '查看全部' }).check();
  const current = port.locator('[aria-current="true"]');
  await expect(current).toHaveAccessibleName('发布前冒烟 当前会话');
  await expect.poll(layout).toEqual(mainLayout);
  await expect(port.locator('.edge-parent')).toHaveCount(27);
  await expect(port.locator('.edge-sharing')).toHaveCount(6);
  await expect.poll(edgeLayout).toEqual(mainEdges);
  await expect(dialog.getByRole('heading', { name: '发布前冒烟', exact: true })).toBeVisible();
  await expect
    .poll(async () => {
      const [viewport, node] = await Promise.all([port.boundingBox(), current.boundingBox()]);
      return Math.hypot(
        node!.x + node!.width / 2 - viewport!.x - viewport!.width / 2,
        node!.y + node!.height / 2 - viewport!.y - viewport!.height / 2
      );
    })
    .toBeLessThan(2);
});

test('keeps focus in the canvas when a selected peer disappears from the live network', async ({
  page
}) => {
  const { dialog, port, current } = await openFullNetwork(page, 'dark');
  const peer = port.getByRole('button', { name: '安全审查', exact: true });
  await peer.press('Enter');
  await expect(peer).toBeFocused();
  await expect(peer).toHaveAttribute('aria-pressed', 'true');
  await showBoard(dialog);
  await peer.focus();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-detached')));
  await expect(peer).toHaveCount(0);
  await expect(port).toBeFocused();
  await expect(dialog.getByRole('heading', { name: '安全审查' })).toBeVisible();
  await expect(dialog.getByText('核对权限审查的结论。')).toBeVisible();
  await page.keyboard.press('Home');
  await expect(port).toBeFocused();
  await expect(current).toBeInViewport();
});

test('explains that the display limit can omit relationships as well as sessions', async ({
  page
}) => {
  await page.goto(`${fixture.url}collaboration-network.html?truncated`);
  await page.getByRole('button', { name: '查看协作网络' }).click();
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  await expect(dialog.locator('.collaboration-feedback')).toHaveText(
    '此网络超过显示上限，部分会话或连线已省略。'
  );
  await expect(dialog.getByRole('button', { name: '已载入的运行会话 · 2' })).toBeVisible();
  await dialog.getByRole('radio', { name: '查看全部' }).check();
  await expect(dialog.locator('.network-node')).toHaveCount(31);
  await expect(
    dialog.getByRole('button', { name: '安全审查 向 发布协调 共享协作白板' })
  ).toHaveCount(0);
  await showBoard(dialog);
  await expect(dialog.getByRole('heading', { name: '安全审查' })).toBeVisible();
});

test('can return to a followed whiteboard whose owner is outside the loaded graph', async ({
  page
}) => {
  await page.goto(`${fixture.url}collaboration-network.html?omittedOwner`);
  await page.getByRole('button', { name: '查看协作网络' }).click();
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  await showBoard(dialog);
  const board = dialog.getByRole('region', { name: '协作白板', exact: true });
  await expect(dialog.getByRole('button', { name: '安全审查', exact: true })).toHaveCount(0);
  await expect(board.getByRole('heading', { name: '安全审查' })).toBeVisible();
  await board.getByRole('button', { name: '查看自有白板' }).click();
  await expect(board.getByRole('heading', { name: '发布协调' })).toBeVisible();
  await board.getByRole('button', { name: '查看关注的白板' }).click();
  await expect(board.getByRole('heading', { name: '安全审查' })).toBeVisible();
});

test('keeps the collaboration entry badge during a navigation load but hides it on failure', async ({
  page
}) => {
  await page.goto(`${fixture.url}collaboration-network.html?compact`);
  const entry = page.getByRole('button', { name: '查看协作网络' });
  const badge = entry.locator('.collaboration-active-indicator');
  await expect(badge).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-loading')));
  await expect(badge).toBeVisible();
  await expect(entry).toHaveAccessibleDescription('协作网络中有其他会话正在运行');
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-failed')));
  await expect(badge).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-anchor-only-running')));
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-recovered')));
  await expect(badge).toHaveCount(0);
});

test('shows every loaded session in View all and locates running sessions without switching boards', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1480, height: 940 });
  await page.goto(`${fixture.url}collaboration-network.html?theme=dark&wide`);
  await page.getByRole('button', { name: '查看协作网络' }).click();
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  const panel = dialog.locator('.mar-ui-dialog');
  const modes = dialog.getByRole('radiogroup', { name: '协作网络视图' });
  const runningOnly = modes.getByRole('radio', { name: '只看运行' });
  const all = modes.getByRole('radio', { name: '查看全部' });
  const canvas = dialog.locator('.network-viewport');
  await showBoard(dialog);
  const board = dialog.getByRole('region', { name: '协作白板', exact: true });
  const target = canvas.getByRole('button', { name: '回归测试 · 执行', exact: true });
  await expect(runningOnly).toBeChecked();
  await expect(modes.locator('[data-mar-icon]')).toHaveCount(0);
  await expect(target).toBeInViewport();
  await expect(canvas.getByRole('button', { name: '回归测试', exact: true })).toBeVisible();
  await expect(canvas.getByRole('button', { name: '历史核对 1', exact: true })).toHaveCount(0);
  await expect(canvas.getByRole('button', { name: /另有 .* 个会话/ })).toHaveCount(0);
  await expect(board.getByText('核对权限审查的结论。')).toBeVisible();
  await panel.screenshot({ path: info.outputPath('running-only.png'), animations: 'disabled' });

  const running = dialog.getByRole('button', { name: '运行中 · 3' });
  await expect(running.locator('.network-running-label')).toHaveText('运行中 · 3');
  const centers = await running
    .locator('.network-running-trigger-content > *')
    .evaluateAll((items) =>
      items.map((item) => {
        const { top, height } = item.getBoundingClientRect();
        return top + height / 2;
      })
    );
  expect(centers).toHaveLength(3);
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(0.5);
  await running.click();
  const item = dialog.getByRole('menuitem', { name: /回归测试 · 执行/ });
  await expect(item).toBeVisible();
  await panel.screenshot({ path: info.outputPath('running-list.png'), animations: 'disabled' });
  await item.click();
  await expect(target).toBeFocused();
  await expect(dialog.locator('output')).toHaveText('100%');
  await expect(board.getByText('核对权限审查的结论。')).toBeVisible();
  await expect(canvas.locator('[aria-current="true"]')).toHaveAttribute('aria-pressed', 'true');

  await runningOnly.focus();
  await page.keyboard.press('ArrowRight');
  await expect(all).toBeChecked();
  await expect(all).toBeFocused();
  const zoomLevel = dialog.locator('output');
  await expect(zoomLevel).toHaveText('100%');
  await expect(canvas.locator('[aria-current="true"]')).toBeInViewport({ ratio: 1 });
  const history = canvas.getByRole('button', { name: '历史核对 1', exact: true });
  await expect(history).toBeVisible();
  await expect(canvas.getByRole('button', { name: '依赖检查 · 执行', exact: true })).toBeVisible();
  await expect(canvas.getByRole('button', { name: '发布观察', exact: true })).toBeVisible();
  await expect(canvas.locator('[data-network-node]')).toHaveCount(45);
  await expect(
    canvas.getByRole('button', { name: '发布协调 向 发布观察 共享协作白板' })
  ).toBeVisible();
  await expect(canvas.getByRole('button', { name: /另有 .* 个会话|收起分支/ })).toHaveCount(0);
  await expect(board.getByText('核对权限审查的结论。')).toBeVisible();
  await dialog.getByRole('heading', { name: '协作网络', exact: true }).click();
  await page.mouse.move(2, 2);
  await panel.screenshot({ path: info.outputPath('view-all.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '适应全图' }).click();
  await expect(zoomLevel).not.toHaveText('100%');

  await runningOnly.check();
  await expect(target).toBeVisible();
  await expect(history).toHaveCount(0);
  const scale = await dialog.locator('output').innerText();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-none-running')));
  await expect(dialog.getByText('运行中 · 0')).toBeVisible();
  await expect(target).toHaveCount(0);
  await expect(runningOnly).toBeChecked();
  await expect(dialog.locator('output')).toHaveText(scale);
  await expect(board.getByText('核对权限审查的结论。')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-failed')));
  await expect(dialog.getByText('运行状态未知')).toBeVisible();
  await expect(dialog.getByText('运行中 · 0')).toHaveCount(0);
});

test('fits every loaded node of a wide network at a narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(`${fixture.url}collaboration-network.html?theme=dark&wide`);
  await page.getByRole('button', { name: '查看协作网络' }).click();
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  const canvas = dialog.locator('.network-viewport');
  await dialog.getByRole('radio', { name: '查看全部' }).check();
  const nodes = canvas.locator('[data-network-node]');
  await expect(nodes).toHaveCount(45);
  const fit = dialog.getByRole('button', { name: '适应全图' });
  await fit.press('Enter');
  const scale = dialog.locator('output');
  await expect.poll(async () => Number.parseInt(await scale.innerText())).toBeLessThan(10);
  await expect(fit).toBeFocused();
  const zoomOut = dialog.getByRole('button', { name: '缩小' });
  await expect(zoomOut).toBeDisabled();
  await dialog.getByRole('button', { name: '放大' }).click();
  await expect(zoomOut).toBeEnabled();
  await fit.press('Enter');
  await expect(zoomOut).toBeDisabled();
  await expect
    .poll(() =>
      nodes.evaluateAll((items) => {
        const port = items[0]!.closest('.network-viewport')!.getBoundingClientRect();
        return items.every((item) => {
          const { left, right, top, bottom } = item.getBoundingClientRect();
          return (
            left >= port.left && right <= port.right && top >= port.top && bottom <= port.bottom
          );
        });
      })
    )
    .toBe(true);
});

test('keeps keyboard focus when the live running list loses its focused item or closes', async ({
  page
}) => {
  await page.goto(`${fixture.url}collaboration-network.html?wide`);
  await page.getByRole('button', { name: '查看协作网络' }).click();
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  const runningOnly = dialog.getByRole('radio', { name: '只看运行' });
  await dialog.getByRole('button', { name: '运行中 · 3' }).press('Enter');
  await expect(dialog.getByRole('menuitem', { name: /制品构建/ })).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-anchor-only-running')));
  const trigger = dialog.getByRole('button', { name: '运行中 · 1' });
  await expect(trigger).toBeFocused();
  await expect(dialog.getByRole('menu')).toHaveCount(0);
  await trigger.press('Enter');
  await expect(dialog.getByRole('menuitem', { name: /发布协调/ })).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-none-running')));
  await expect(dialog.getByText('运行中 · 0')).toBeVisible();
  await expect(dialog.getByRole('menu')).toHaveCount(0);
  await expect(runningOnly).toBeFocused();
});

test('shows running status and concrete board operations with a switch to the session’s own board', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto(`${fixture.url}collaboration-network.html?theme=dark&compact`);
  const entry = page.getByRole('button', { name: '查看协作网络' });
  await expect(entry).toHaveAccessibleDescription('协作网络中有其他会话正在运行');
  await expect(entry.locator('.collaboration-active-indicator')).toBeVisible();
  await entry.click();
  const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
  await dialog.getByRole('radio', { name: '查看全部' }).check();
  const current = dialog.locator('[aria-current="true"]');
  const running = dialog.getByRole('button', { name: '安全审查', exact: true });
  const sleeping = dialog.getByRole('button', { name: '回归测试', exact: true });
  for (const node of [current, running]) {
    await expect(node).toHaveAccessibleDescription(/运行中/);
    await expect(node.locator('.network-node-running')).toBeVisible();
  }
  await expect(sleeping).toBeVisible();
  await expect(sleeping.locator('.network-node-running')).toHaveCount(0);
  await showBoard(dialog);
  const board = dialog.getByRole('region', { name: '协作白板', exact: true });
  await expect(board.getByRole('heading', { name: '安全审查' })).toBeVisible();
  const followedTag = board.getByText('关注', { exact: true });
  await expect(followedTag).toBeVisible();
  await expectBoardTagPalette(followedTag, 'followed');
  const switchToOwn = board.getByRole('button', { name: '查看自有白板' });
  await expect(switchToOwn.locator('[data-mar-icon="swap"]')).toBeVisible();
  await expect(switchToOwn).toHaveText('');
  const changes = board.locator('.board-changes');
  await expect(changes).toContainText('新增条目 · w1');
  await expect(changes).toContainText('核对权限审查的结论。');
  await expect(changes).toContainText('更新条目 · w2');
  await expect(changes).toContainText('补充回归测试的验收条件。');
  await expect(changes).toContainText('删除条目 · w3');
  await expect(changes.getByText('Added 2 entries')).toHaveCount(0);
  await dialog.screenshot({
    path: info.outputPath('collaboration-network-updated-desktop.png'),
    animations: 'disabled'
  });

  const camera = dialog.locator('.network-viewport').locator('.network-world');
  const position = await camera.getAttribute('style');
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-anchor-only-running')));
  await expect(running.locator('.network-node-running')).toHaveCount(0);
  await expect(current.locator('.network-node-running')).toBeVisible();
  expect(await camera.getAttribute('style')).toBe(position);
  await board.getByRole('button', { name: '查看自有白板' }).click();
  await expect(board.getByRole('heading', { name: '发布协调' })).toBeVisible();
  const ownTag = board.getByText('自有', { exact: true });
  await expect(ownTag).toBeVisible();
  await expectBoardTagPalette(ownTag, 'own');
  await expect(changes.getByText('Added 2 entries')).toBeVisible();
  await dialog.screenshot({
    path: info.outputPath('own-whiteboard-desktop.png'),
    animations: 'disabled'
  });
  await board.getByRole('button', { name: '查看关注的白板' }).click();
  await expect(changes).toContainText('新增条目 · w1');
  const boardSwitch = board.getByRole('button', { name: '查看自有白板' });
  await boardSwitch.focus();
  await expect(boardSwitch).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-detached')));
  await expect(board.getByRole('heading', { name: '发布协调' })).toBeFocused();
  await expect(boardSwitch).toHaveCount(0);
  await expect(current).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(entry.locator('.collaboration-active-indicator')).toHaveCount(0);
  await expect(entry).not.toHaveAccessibleDescription(/运行/);
});

test('focuses the current session in a complex network, zooms at the pointer and reads a board in place', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1480, height: 940 });
  const { dialog, port, current } = await openFullNetwork(page, 'dark');
  const centered = async () => {
    const [viewport, node] = await Promise.all([port.boundingBox(), current.boundingBox()]);
    return Math.hypot(
      node!.x + node!.width / 2 - viewport!.x - viewport!.width / 2,
      node!.y + node!.height / 2 - viewport!.y - viewport!.height / 2
    );
  };
  await expect.poll(centered).toBeLessThan(2);
  const agentIcon = '[data-mar-icon="agent-session"]';
  await expect(port.locator(`.network-node:has(${agentIcon}[aria-hidden="true"])`)).toHaveCount(31);
  await expect(current.locator(agentIcon)).toBeVisible();
  await expect(port.locator('.edge-parent')).toHaveCount(27);
  await expect(port.locator('.edge-sharing')).toHaveCount(6);
  const scale = dialog.locator('output');
  await expect.poll(async () => Number.parseInt(await scale.innerText())).toBeLessThan(80);
  await showBoard(dialog);
  const board = dialog.getByRole('region', { name: '协作白板', exact: true });
  await expect(board.getByText('核对权限审查的结论。', { exact: true })).toBeVisible();
  await board.getByRole('button', { name: '查看自有白板' }).click();
  await expect(board.getByText('发布前先核对回归结果。')).toBeVisible();
  await expect(board.getByRole('heading', { name: '最近变更' })).toBeVisible();
  await expect(board.getByText('Added 2 entries')).toBeVisible();
  await expect(board.getByText('只读', { exact: true })).toHaveCount(0);
  const heading = board.getByRole('heading', { name: '发布协调' });
  await expect(heading).toBeVisible();
  await expect(board.getByRole('button', { name: /打开/ })).toHaveCount(0);
  const [titleBox, boardIconBox] = await Promise.all([
    heading.locator('.board-title-label').boundingBox(),
    heading.locator('[data-mar-icon="collection"]').boundingBox()
  ]);
  expect(
    Math.abs(titleBox!.y + titleBox!.height / 2 - boardIconBox!.y - boardIconBox!.height / 2)
  ).toBeLessThan(1);
  await expect(dialog.getByText('会话详情', { exact: true })).toHaveCount(0);
  await expect(current).toHaveAccessibleDescription(/父会话：发布计划.*关注 安全审查 的协作白板/);
  await page.screenshot({
    path: info.outputPath('collaboration-network-desktop.png'),
    animations: 'disabled'
  });

  const viewport = (await port.boundingBox())!;
  const icon = (await current.locator(agentIcon).boundingBox())!;
  const start = { x: icon.x + icon.width / 2, y: icon.y + icon.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 86, start.y + 37, { steps: 5 });
  await page.mouse.up();
  await expect.poll(centered).toBeGreaterThan(70);
  await dialog.getByRole('button', { name: '定位', exact: true }).click();
  await expect.poll(centered).toBeLessThan(2);
  const beforeWheel = Number.parseInt(await scale.innerText());
  await page.mouse.move(viewport.x + viewport.width * 0.28, viewport.y + viewport.height * 0.35);
  await page.mouse.wheel(0, -240);
  await expect
    .poll(async () => Number.parseInt(await scale.innerText()))
    .toBeGreaterThan(beforeWheel);
  await expect.poll(centered).toBeGreaterThan(30);
  await dialog.getByRole('button', { name: '定位', exact: true }).click();
  await expect.poll(centered).toBeLessThan(2);
  const clickEdge = async (name: string) => {
    const edge = port.getByRole('button', { name, exact: true });
    const hit = await edgeHitPoint(edge);
    await page.mouse.click(hit.x, hit.y);
    await expect(edge).toHaveAttribute('aria-pressed', 'true');
    await expect(port.locator('.is-selected-edge')).toHaveCount(1);
  };
  await clickEdge('安全审查 向 发布协调 共享协作白板');
  await expect(board.getByText('核对权限审查的结论。')).toBeVisible();
  await expect(board.getByText('Added 2 entries')).toBeVisible();
  await clickEdge('发布协调 向 安全审查 共享协作白板');
  await expect(board.getByText('发布前先核对回归结果。')).toBeVisible();
  await expect(board.getByRole('heading', { name: '发布协调' })).toBeVisible();
  await expect(dialog.getByText('Added 2 entries')).toBeVisible();
  await page.screenshot({
    path: info.outputPath('collaboration-network-whiteboard.png'),
    animations: 'disabled'
  });
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: '查看协作网络' })).toBeFocused();
  await page.getByRole('button', { name: '查看协作网络' }).click();
  await dialog.getByRole('radio', { name: '查看全部' }).check();
  await current.click();
  const detachedEdge = port.getByRole('button', { name: '安全审查 向 发布协调 共享协作白板' });
  await detachedEdge.press('Enter');
  await expect(detachedEdge).toBeFocused();
  await expect(board.getByText('Added 2 entries')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-detached')));
  await expect(port.locator('.edge-sharing')).toHaveCount(4);
  await expect(port).toBeFocused();
  await expect(board.getByText('核对权限审查的结论。')).toBeVisible();
  await expect(port.locator('.is-selected-edge')).toHaveCount(0);
  await expect(board.getByRole('heading', { name: '安全审查' })).toBeVisible();
  await expect(board.locator('.board-kind')).toHaveCount(0);
});

test('opens the same node menu by More and right click without selecting that node', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 1480, height: 940 });
  const { dialog, port, current } = await openFullNetwork(page, 'dark');
  await showBoard(dialog);
  const node = port.getByRole('button', { name: '安全审查', exact: true });
  const more = port.getByRole('button', { name: '会话操作：安全审查', exact: true });
  const menu = dialog.getByRole('menu');
  const aside = menu.getByRole('menuitem', { name: '在侧栏打开' });
  const main = menu.getByRole('menuitem', { name: '在主工作面打开' });
  await expect(more.locator('[data-mar-icon="more"]')).toBeVisible();
  await more.click();
  await expect(aside).toBeFocused();
  await expect(menu).toBeVisible();
  await expect(menu).not.toHaveAttribute('data-point');
  await expect(menu).not.toHaveAttribute('data-arrow');
  await expect(aside.locator('[data-mar-icon="split"]')).toBeVisible();
  await expect(main.locator('[data-mar-icon="external-link"]')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(main).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(more).toBeFocused();

  await node.click({ button: 'right' });
  await expect(aside).toBeFocused();
  await expect(menu).toHaveAttribute('data-point');
  await expect(menu).not.toHaveAttribute('data-arrow');
  const nodeBox = (await node.boundingBox())!;
  expect(Math.abs((await menu.boundingBox())!.x - nodeBox.x - nodeBox.width / 2)).toBeLessThan(2);
  await expect(current).toHaveAttribute('aria-pressed', 'true');
  await expect(node).toHaveAttribute('aria-pressed', 'false');
  await expect(dialog.getByRole('heading', { name: '安全审查' })).toBeVisible();
  await page.screenshot({
    path: info.outputPath('collaboration-network-node-menu.png'),
    animations: 'disabled'
  });
  await main.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status')).toHaveText('main: peer-a');
});

test('Canvas zoom keys do not take over browser zoom combinations', async ({ page }) => {
  const { dialog, port } = await openFullNetwork(page, 'daylight');
  const scale = dialog.locator('output');
  const initial = await scale.innerText();
  await port.evaluate((canvas) => {
    const document = canvas.ownerDocument;
    function recordZoom(event: KeyboardEvent) {
      if (event.target !== canvas || !event.ctrlKey || event.key !== '-') return;
      canvas.setAttribute('data-test-zoom-prevented', String(event.defaultPrevented));
      document.removeEventListener('keydown', recordZoom);
    }
    document.addEventListener('keydown', recordZoom);
  });
  await port.press('Control+Minus');
  await expect(port).toHaveAttribute('data-test-zoom-prevented', 'false');
  await expect(scale).toHaveText(initial);
  await page.keyboard.press('Minus');
  await expect(scale).not.toHaveText(initial);
  await page.keyboard.press('Equal');
  await expect(scale).toHaveText(initial);
});

test('keeps the three zoom controls together and fits the network at 320px in English', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(`${fixture.url}collaboration-network.html?theme=dark&locale=en-US`);
  await page.getByRole('button', { name: 'View collaboration network' }).click();
  const dialog = page.getByRole('dialog', { name: 'Collaboration network', exact: true });
  const mode = dialog.getByRole('radiogroup', { name: 'Collaboration network view' });
  await expect(mode.getByRole('radio', { name: 'Running only' })).toBeChecked();
  await mode.getByRole('radio', { name: 'View all' }).check();
  const details = dialog.getByRole('radiogroup', { name: 'Collaboration details view' });
  for (const name of ['Latest message', 'Whiteboard']) {
    const text = details.getByText(name, { exact: true });
    await expect(text).toBeVisible();
    expect(
      await text.evaluate((element) => {
        const textBox = element.getBoundingClientRect();
        const optionBox = element.closest('label')!.getBoundingClientRect();
        return textBox.left >= optionBox.left && textBox.right <= optionBox.right;
      })
    ).toBe(true);
  }
  await details.getByRole('radio', { name: 'Whiteboard', exact: true }).check();
  await expect(dialog.getByRole('region', { name: 'Whiteboard', exact: true })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: '安全审查' })).toBeVisible();
  await expect(dialog.getByText('Followed', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'View own whiteboard' })).toBeVisible();
  await expect(dialog.getByText('Shared whiteboard', { exact: true })).toBeVisible();
  const legendLineCounts = await dialog.locator('.network-legend > span').evaluateAll((items) =>
    items.map((item) => {
      const label = document.createRange();
      label.selectNodeContents(item.lastChild!);
      return label.getClientRects().length;
    })
  );
  expect(legendLineCounts).toEqual([1, 1, 1]);
  const controls = dialog.getByRole('group', { name: 'Canvas controls' });
  const zoom = controls.getByRole('group', { name: 'Zoom', exact: true });
  const out = zoom.getByRole('button', { name: 'Zoom out' });
  const scale = zoom.getByRole('status');
  const plus = zoom.getByRole('button', { name: 'Zoom in' });
  const fit = controls.getByRole('button', { name: 'Fit network' });
  const locate = controls.getByRole('button', { name: 'Locate', exact: true });
  await expect.poll(async () => Number.parseInt(await scale.innerText())).toBeLessThan(80);
  const fitted = await scale.innerText();
  await expect(fit.locator('[data-mar-icon="fit"]')).toBeVisible();
  const [outBox, scaleBox, plusBox, controlsBox, locateBox] = await Promise.all(
    [out, scale, plus, controls, locate].map((locator) => locator.boundingBox())
  );
  expect(outBox!.y).toBe(plusBox!.y);
  expect(outBox!.x + outBox!.width).toBeCloseTo(scaleBox!.x);
  expect(scaleBox!.x + scaleBox!.width).toBeCloseTo(plusBox!.x);
  expect(locateBox!.x + locateBox!.width).toBeLessThanOrEqual(controlsBox!.x + controlsBox!.width);

  await out.focus();
  for (let step = 0; step < 14; step++) await page.keyboard.press('Enter');
  await expect(scale).toHaveText('10%');
  await expect(out).toBeDisabled();
  await expect(out).toBeFocused();
  await out.press('Space');
  await expect(scale).toHaveText('10%');
  await page.keyboard.press('Tab');
  await expect(plus).toBeFocused();
  for (let step = 0; step < 18; step++) await page.keyboard.press('Enter');
  await expect(scale).toHaveText('200%');
  await expect(plus).toBeDisabled();
  await expect(plus).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(fit).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(scale).toHaveText(fitted);
  await locate.click();
  await page.screenshot({
    path: info.outputPath('collaboration-network-zoom-mobile.png'),
    animations: 'disabled'
  });
  await mode.getByRole('radio', { name: 'Running only' }).check();
  await expect(mode.getByRole('radio', { name: 'Running only' })).toBeChecked();
  await expect(mode.getByRole('radio', { name: 'View all' })).toBeInViewport({ ratio: 1 });
});

test.describe('narrow viewport', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('keeps the board switch and operation history visible at a mobile width', async ({
    page
  }, info) => {
    await page.goto(`${fixture.url}collaboration-network.html?theme=daylight&compact`);
    await page.getByRole('button', { name: '查看协作网络' }).click();
    const dialog = page.getByRole('dialog', { name: '协作网络', exact: true });
    await showBoard(dialog);
    const toggle = dialog.getByRole('button', { name: '查看自有白板' });
    await expect(toggle).toBeInViewport();
    await expectBoardTagPalette(dialog.getByText('关注', { exact: true }), 'followed');
    await expect(dialog.getByText('新增条目', { exact: false })).toBeInViewport();
    await page.screenshot({
      path: info.outputPath('collaboration-network-updated-mobile.png'),
      animations: 'disabled'
    });
    await toggle.click();
    await expect(dialog.getByRole('heading', { name: '发布协调' })).toBeVisible();
    await expectBoardTagPalette(dialog.getByText('自有', { exact: true }), 'own');
  });
  test('wraps an unbroken board title before truncating it', async ({ page }) => {
    const { dialog } = await openFullNetwork(page, 'daylight', 'unbroken');
    await showBoard(dialog);
    const board = dialog.getByRole('region', { name: '协作白板', exact: true });
    await board.getByRole('button', { name: '查看自有白板' }).click();
    const heading = board.getByRole('heading', { name: /^ReleaseVerification/ });
    const label = heading.locator('.board-title-label');
    await expect.poll(() => titleLayout(label)).toEqual({ lines: 2, clipped: true });
    expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false);
    await dialog.getByRole('button', { name: '定位', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('radio', { name: '协作白板' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(heading).toBeFocused();
    await expect(dialog.getByRole('tooltip')).toHaveText((await label.textContent())!.trim());
  });

  test('clamps long board headings to two lines at a mobile width without wrapping short ones', async ({
    page
  }, info) => {
    const { dialog, port, current } = await openFullNetwork(page, 'daylight', 'long');
    await showBoard(dialog);
    const board = dialog.getByRole('region', { name: '协作白板', exact: true });
    await board.getByRole('button', { name: '查看自有白板' }).click();
    const label = board.getByRole('heading', { name: /^发布协调/ }).locator('.board-title-label');
    await expect.poll(() => titleLayout(label)).toEqual({ lines: 2, clipped: true });
    const edge = port.getByRole('button', { name: /^安全审查 向 发布协调/ });
    await edge.press('Enter');
    const short = board.getByRole('heading', { name: '安全审查' });
    await expect
      .poll(() => titleLayout(short.locator('.board-title-label')))
      .toEqual({
        lines: 1,
        clipped: false
      });
    await current.click();
    await showBoard(dialog);
    await board.getByRole('button', { name: '查看自有白板' }).click();
    await expect(label).toBeVisible();
    await page.screenshot({
      path: info.outputPath('collaboration-network-long-titles-mobile.png'),
      animations: 'disabled'
    });
  });
});

test.describe('touch viewport', () => {
  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'Simulated multitouch and touch panning require Chromium CDP.'
  );
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('pans at maximum zoom and continues dragging after one finger lifts', async ({ page }) => {
    const { dialog, port, current } = await openFullNetwork(page, 'daylight');
    const scale = dialog.locator('output');
    const zoomIn = dialog.getByRole('button', { name: '放大', exact: true });
    for (let step = 0; step < 18 && (await scale.innerText()) !== '200%'; step++) {
      await zoomIn.tap();
    }
    await expect(scale).toHaveText('200%');
    await dialog.getByRole('button', { name: '定位', exact: true }).tap();
    const initial = (await current.boundingBox())!;
    const x = Math.round(initial.x + initial.width / 2);
    const y = Math.round(initial.y + initial.height / 2);
    const input = await page.context().newCDPSession(page);
    try {
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [
          { x, y, id: 1 },
          { x: x + 64, y, id: 2 }
        ]
      });
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: x - 32, y, id: 1 },
          { x: x + 64, y, id: 2 }
        ]
      });
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: x - 32, y, id: 1 },
          { x: x + 32, y, id: 2 }
        ]
      });
      await expect
        .poll(async () => (await current.boundingBox())!.x - initial.x)
        .toBeCloseTo(-32, 0);
      await expect(scale).toHaveText('200%');
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [{ x: x + 32, y, id: 2 }]
      });
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x - 56, y, id: 1 }]
      });
      await expect
        .poll(async () => (await current.boundingBox())!.x - initial.x)
        .toBeCloseTo(-56, 0);
      await expect(scale).toHaveText('200%');
      await input.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    } finally {
      await input.detach();
    }
    await expect(port).not.toHaveClass(/is-dragging/);
    await dialog.getByRole('button', { name: '适应全图' }).tap();
    const parent = port.getByRole('button', { name: '发布计划', exact: true });
    await parent.tap();
    await expect(parent).toHaveAttribute('aria-pressed', 'true');
  });
  test('zooms with two fingers without changing the selected whiteboard', async ({ page }) => {
    const { dialog, port, current } = await openFullNetwork(page, 'daylight');
    const parent = port.getByRole('button', { name: '发布计划', exact: true });
    await parent.tap();
    const scale = dialog.locator('output');
    const before = Number.parseInt(await scale.innerText());
    const initial = (await current.boundingBox())!;
    const x = Math.round(initial.x + initial.width / 2);
    const y = Math.round(initial.y + initial.height / 2);
    const input = await page.context().newCDPSession(page);
    try {
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [
          { x, y, id: 1 },
          { x: x + 64, y, id: 2 }
        ]
      });
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: x - 32, y, id: 1 },
          { x: x + 96, y, id: 2 }
        ]
      });
      await expect
        .poll(async () => Number.parseInt(await scale.innerText()))
        .toBeGreaterThan(before);
      const zoomed = (await current.boundingBox())!;
      expect(zoomed.width / initial.width).toBeCloseTo(2, 1);
      expect(zoomed.x + zoomed.width / 2).toBeCloseTo(x - 32, 0);
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: x + 28, y, id: 1 },
          { x: x + 36, y, id: 2 }
        ]
      });
      await expect(scale).toHaveText('10%');
      await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await input.detach();
    }
    await expect(port).not.toHaveClass(/is-dragging/);
    await expect(parent).toHaveAttribute('aria-pressed', 'true');
    await current.tap();
    await expect(current).toHaveAttribute('aria-pressed', 'true');
  });
  test('finishes a pinch when a touched session leaves the live network', async ({ page }) => {
    const { port, current } = await openFullNetwork(page, 'daylight');
    const peer = port.getByRole('button', { name: '安全审查', exact: true });
    const center = async (locator: Locator) => {
      const { x, y, width, height } = (await locator.boundingBox())!;
      return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
    };
    const first = { ...(await center(current)), id: 1 };
    const second = { ...(await center(peer)), id: 2 };
    const viewport = (await port.boundingBox())!;
    const input = await page.context().newCDPSession(page);
    try {
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [first, second]
      });
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [first, { ...second, x: second.x + 3 }]
      });
      await expect(port).toHaveClass(/is-dragging/);
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-detached')));
      await expect(peer).toHaveCount(0);
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [first, { ...second, y: Math.ceil(viewport.y + viewport.height + 20) }]
      });
      await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await input.detach();
    }
    await expect(port).not.toHaveClass(/is-dragging/);
  });
  test('does not enter a phantom pinch after a touched session is removed before dragging', async ({
    page
  }) => {
    const { port, current } = await openFullNetwork(page, 'daylight');
    const errors: Error[] = [];
    page.on('pageerror', (error) => errors.push(error));
    const peer = port.getByRole('button', { name: '安全审查', exact: true });
    const { x, y, width, height } = (await peer.boundingBox())!;
    const touch = { x: Math.round(x + width / 2), y: Math.round(y + height / 2), id: 1 };
    const viewport = (await port.boundingBox())!;
    const input = await page.context().newCDPSession(page);
    try {
      await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touch] });
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-board-detached')));
      await expect(peer).toHaveCount(0);
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ ...touch, y: Math.ceil(viewport.y + viewport.height + 20) }]
      });
      await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const node = (await current.boundingBox())!;
      await port.evaluate((element) => {
        element.addEventListener('pointerdown', () => element.setAttribute('data-touched', ''), {
          once: true
        });
      });
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: node.x + node.width / 2, y: node.y + node.height / 2, id: 2 }]
      });
      await expect(port).toHaveAttribute('data-touched', '');
      await expect(port).not.toHaveClass(/is-dragging/);
      await input.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      expect(errors).toEqual([]);
    } finally {
      await input.detach();
    }
  });
  test('pans diagonally without selecting the touched session and returns to current', async ({
    page
  }, info) => {
    const { dialog, port, current } = await openFullNetwork(page, 'daylight');
    const scale = dialog.locator('output');
    const zoomIn = dialog.getByRole('button', { name: '放大', exact: true });
    // Leave enough graph space above the centered entry for a 46px vertical pan.
    for (let step = 0; step < 13 && Number.parseInt(await scale.innerText()) < 50; step++) {
      await zoomIn.tap();
    }
    await dialog.getByRole('button', { name: '定位', exact: true }).tap();
    const initial = (await current.boundingBox())!;
    const viewport = (await port.boundingBox())!;
    expect(initial.x + initial.width / 2).toBeCloseTo(viewport.x + viewport.width / 2, 0);
    expect(initial.y + initial.height / 2).toBeCloseTo(viewport.y + viewport.height / 2, 0);
    const x = Math.round(initial.x + initial.width / 2);
    const y = Math.round(initial.y + initial.height / 2);
    const parent = port.getByRole('button', { name: '发布计划', exact: true });
    await parent.tap();
    await expect(parent).toHaveAttribute('aria-pressed', 'true');
    const input = await page.context().newCDPSession(page);
    try {
      await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + 48, y: y + 23 }]
      });
      await input.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + 94, y: y + 46 }]
      });
      await expect
        .poll(async () => (await current.boundingBox())!.x - initial.x)
        .toBeGreaterThan(70);
      await expect
        .poll(async () => (await current.boundingBox())!.y - initial.y)
        .toBeGreaterThan(30);
      await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await input.detach();
    }
    await expect(port).not.toHaveClass(/is-dragging/);
    await expect(parent).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByRole('button', { name: '定位', exact: true }).tap();
    await expect
      .poll(async () => Math.abs((await current.boundingBox())!.x - initial.x))
      .toBeLessThan(2);
    await current.tap();
    await expect(current).toHaveAttribute('aria-pressed', 'true');
    // Leave the fitted overview before testing a precise touch on two overlapping hit areas.
    for (let step = 0; step < 13 && Number.parseInt(await scale.innerText()) < 80; step++) {
      await zoomIn.tap();
    }
    await expect
      .poll(async () => Number.parseInt(await scale.innerText()))
      .toBeGreaterThanOrEqual(80);
    await dialog.getByRole('button', { name: '定位', exact: true }).tap();
    const reverse = port.getByRole('button', { name: '发布协调 向 安全审查 共享协作白板' });
    const reverseHit = await edgeHitPoint(reverse);
    await page.touchscreen.tap(reverseHit.x, reverseHit.y);
    await expect(reverse).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByRole('heading', { name: '发布协调' })).toBeVisible();
    const edge = port.getByRole('button', { name: '安全审查 向 发布协调 共享协作白板' });
    const hit = await edgeHitPoint(edge, 9);
    await page.touchscreen.tap(hit.x, hit.y);
    await expect(edge).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByRole('heading', { name: '安全审查' })).toBeVisible();
    await page.screenshot({
      path: info.outputPath('collaboration-network-mobile.png'),
      animations: 'disabled'
    });
    await port.getByRole('button', { name: '会话操作：发布协调', exact: true }).tap();
    const menu = dialog.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(edge).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({
      path: info.outputPath('collaboration-network-mobile-menu.png'),
      animations: 'disabled'
    });
    await menu.getByRole('menuitem', { name: '在侧栏打开' }).tap();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('status')).toHaveText('aside: release-current');
  });
});
