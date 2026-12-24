import { expect, test, type Page } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/conversation-style.html',
    'test/e2e/support/visual-alignment.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});

for (const { name, viewportWidth, narrowPane } of [
  { name: 'desktop', viewportWidth: 1440, narrowPane: false },
  { name: 'narrow desktop pane', viewportWidth: 1440, narrowPane: true },
  { name: 'mobile', viewportWidth: 390, narrowPane: false }
]) {
  test(`Timeline uses a shared reading column on ${name}`, async ({ browser }, testInfo) => {
    const mobile = viewportWidth < 768;
    const context = await browser.newContext({
      viewport: { width: viewportWidth, height: 900 },
      isMobile: mobile,
      hasTouch: mobile,
      timezoneId: 'Asia/Shanghai',
      reducedMotion: 'reduce'
    });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}conversation-style.html?timeline-width`);
      const timeline = page.locator('.conversation-timeline');
      await expect(timeline).toBeVisible();
      if (narrowPane)
        await timeline.evaluate((element) => {
          element.parentElement!.style.maxInlineSize = '320px';
        });

      const column = await timeline.evaluate((element) => {
        const { left, right, width } = element.parentElement!.getBoundingClientRect();
        const style = getComputedStyle(element.parentElement!);
        return {
          width: Math.min(
            900,
            width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
          ),
          center: (left + right) / 2
        };
      });
      const bounds = (await timeline.boundingBox())!;
      expect(bounds.width).toBeCloseTo(column.width, 0);
      expect(bounds.x + bounds.width / 2).toBeCloseTo(column.center, 0);

      const user = timeline.locator('.user_message');
      await expect(user).toHaveCount(2);
      await expect(user.locator('time')).toHaveText(['2026-12-11 14:30:00', '2026-12-11 14:30:12']);
      const short = await user.filter({ hasText: 'Thanks!' }).boundingBox();
      const longMessage = user.filter({ hasText: 'Please review the pending tasks' });
      const long = await longMessage.boundingBox();
      for (const bubble of [short!, long!]) {
        expect(bubble.x + bubble.width).toBeCloseTo(bounds.x + bounds.width, 0);
        expect(bubble.width).toBeLessThanOrEqual(bounds.width);
      }
      expect(short!.width).toBeLessThan(long!.width);
      if (narrowPane) expect(bounds.width - long!.width).toBeCloseTo(24, 0);
      else if (mobile) expect(long!.width / bounds.width).toBeCloseTo(0.9, 1);
      else expect(long!.width).toBeCloseTo(bounds.width * 0.7, 0);

      for (const selector of ['.assistant_message', '.process-heading-row']) {
        const row = (await timeline.locator(selector).boundingBox())!;
        expect(row.x).toBeCloseTo(bounds.x, 0);
        expect(row.width).toBeCloseTo(bounds.width, 0);
      }
      await timeline.locator('.process-heading').click();
      const tool = timeline.locator('.tool_call');
      await expect(tool).toBeVisible();
      const toolRow = (await tool.boundingBox())!;
      expect(toolRow.x).toBeGreaterThan(bounds.x);
      expect(toolRow.x + toolRow.width).toBeCloseTo(bounds.x + bounds.width, 0);
      expect(await timeline.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
        Math.ceil(bounds.width)
      );

      if (!narrowPane)
        await page.screenshot({
          path: testInfo.outputPath(`timeline-${name}-full.png`),
          animations: 'disabled'
        });

      if (!mobile && !narrowPane) {
        for (const [width, maxWidth] of [
          [800, 560],
          [600, 480],
          [480, 408],
          [360, 324],
          [320, 296]
        ] as const) {
          await timeline.evaluate((node, size) => (node.style.inlineSize = `${size}px`), width);
          const bubble = (await longMessage.boundingBox())!;
          expect(bubble.width).toBeCloseTo(maxWidth, 0);
          expect(bubble.x + bubble.width).toBeCloseTo(column.center + width / 2, 0);
        }
      }
    } finally {
      await context.close();
    }
  });
}

for (const width of [1280, 390]) {
  test(`Empty workspace and hosted prompts center the adjacent composer only on desktop at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    for (const [kind, state, empty] of [
      ['workspace', 'empty', true],
      ['hosted', 'empty', true],
      ['workspace', 'loading', false],
      ['workspace', 'failed', false],
      ['workspace', 'nonempty', false],
      ['share', 'empty', false]
    ] as const) {
      await page.goto(
        `${fixture.url}conversation-style.html?empty-layout&kind=${kind}&state=${state}`
      );
      const scroll = page.locator('.conversation-scroll-region');
      const host = page.locator('.composer-host');
      const composer = host.locator(':scope > .composer');
      if (empty) await expect(scroll).toHaveClass(/\bis-empty\b/);
      else await expect(scroll).not.toHaveClass(/\bis-empty\b/);
      const sizes = await host.evaluate((element) => ({
        width: element.getBoundingClientRect().width,
        parentWidth: element.parentElement!.getBoundingClientRect().width,
        rootSize: parseFloat(getComputedStyle(document.documentElement).fontSize),
        align: getComputedStyle(element).alignSelf
      }));
      if (empty && width >= 768) {
        expect(sizes.width).toBeCloseTo(
          Math.min(sizes.parentWidth - 2 * sizes.rootSize, 45 * sizes.rootSize),
          0
        );
        expect(sizes.align).toBe('center');
        await expect(composer).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      } else {
        expect(sizes.width).toBeCloseTo(sizes.parentWidth, 0);
        await expect(composer).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      }
    }
  });
}

for (const [width, columnWidth] of [
  [390, undefined],
  [440, undefined],
  [1280, undefined],
  [1280, 300]
] as const)
  test(`Live metrics update the active process heading at ${width}px, column ${columnWidth ?? 'auto'}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture.url}conversation-style.html?reasoning-preview=1&live-performance=1`);
    const heading = page.locator('[data-process-id="preview-process"] .process-heading-row');
    if (columnWidth !== undefined)
      await page.locator('.conversation-timeline').evaluate((element, size) => {
        (element as HTMLElement).style.width = `${size}px`;
      }, columnWidth);
    await expect(heading).not.toContainText('420 ms');
    if (width === 440) {
      await page.getByTestId('latency-only').click();
      await expect(heading.locator('.process-performance')).toBeVisible();
      await expect(heading.locator('.process-performance')).toHaveText('· Latency: 300 ms');
    }
    await page.getByTestId('update-performance').click();
    await expect(heading).toContainText('420 ms');
    await expect(heading).toContainText('TPS: 42.0');
    const metrics = heading.locator('.process-performance');
    const info = heading.locator('.session-performance-info');
    await expect(info).toBeVisible();
    if (width < 768 || columnWidth) {
      await expect(metrics).toBeHidden();
      const button = (await heading.locator('.process-heading').boundingBox())!;
      const icon = (await info.boundingBox())!;
      expect(icon.x).toBeGreaterThanOrEqual(button.x + button.width);
      expect(icon.x - button.x - button.width).toBeLessThanOrEqual(12);
      expect(icon.y + icon.height / 2).toBeCloseTo(button.y + button.height / 2, 0);
      await expect(info).toHaveAttribute('aria-label', /Latency: 420 ms · TPS: 42.0/u);
      await page.setViewportSize({ width: 1280, height: 900 });
      if (columnWidth)
        await page
          .locator('.conversation-timeline')
          .evaluate((element) => (element as HTMLElement).style.removeProperty('width'));
    }
    await expect(metrics).toBeVisible();
    expect(await metrics.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    );
    const box = (await metrics.boundingBox())!;
    const container = (await page.locator('.conversation-timeline').boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(container.x + container.width);
  });

test('Live process reveals only the new heading and tool, and collapses the outgoing preview', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(fixture.url + 'conversation-style.html?reasoning-preview=1&live-performance=1');
  const firstPaint = async (id: string) =>
    page.getByTestId(id).evaluate(async (el) => {
      (el as HTMLButtonElement).click();
      await new Promise(requestAnimationFrame);
      const animations = document
        .querySelector('.process-performance')!
        .getAnimations({ subtree: true });
      const targets = animations.map((a) =>
        (a.effect as KeyframeEffect).target?.textContent?.trim()
      );
      animations.forEach((a) => a.finish());
      return targets;
    });
  expect(await firstPaint('latency-only')).toEqual(['· Latency: 300 ms']);
  expect(await firstPaint('update-performance')).toEqual(['· TPS: 42.0']);
  expect(await firstPaint('update-performance')).toEqual([]);
  const sample = await page.getByTestId('append-command').evaluate(async (button) => {
    (button as HTMLButtonElement).click();
    await new Promise(requestAnimationFrame);
    const group = document.querySelector('[data-process-id="command-process"]')!;
    const motion = (selector: string) =>
      group
        .querySelector(selector)
        ?.getAnimations()
        .map((a) => [a.id, a.effect?.getTiming().delay]);
    return [
      motion('.process-heading'),
      motion('.command_execution'),
      document.querySelector('.process-summary')?.getAttribute('aria-hidden')
    ];
  });
  expect(sample).toEqual([[['mar-process-heading', 0]], [['mar-process-entry', 24]], 'true']);
  await expect(page.locator('.process-summary')).toHaveCount(0);
  await expect(
    page.locator('[data-process-id="command-process"] .process-heading')
  ).toHaveAttribute('aria-expanded', 'true');
});

test('A pinned process hands its preview back to the row without a duplicate frame', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(fixture.url + 'conversation-style.html?reasoning-preview=1');
  const process = page.locator('[data-process-id="preview-process"]');
  const heading = process.locator('.process-heading');
  await heading.click();
  await heading.click();
  await expect(process.locator('.reasoning-group')).toBeVisible();
  await expect(process.locator('.process-content')).toHaveCSS('opacity', '1');
  await expect(process.locator('.process-summary')).toBeVisible();
  const handoff = await page.getByTestId('finish-reasoning-process').evaluate(async (button) => {
    (button as HTMLButtonElement).click();
    await new Promise(requestAnimationFrame);
    const group = document.querySelector('[data-process-id="preview-process"]')!;
    const visible = (selector: string) => {
      const element = group.querySelector(selector);
      return element?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ?? false;
    };
    return [visible('.process-summary'), visible('.reasoning-subtitle')];
  });
  expect(handoff).toEqual([false, true]);
  await expect(process.locator('.process-summary')).toHaveCount(0);
});

test('Process duration ticks do not reproject the conversation body', async ({ page }) => {
  await page.clock.install();
  await page.goto(
    `${fixture.url}conversation-style.html?reasoning-preview=1&live-performance=1&clock-isolation=1`
  );
  const duration = page.locator('[data-process-id="preview-process"] .process-duration');
  await expect(duration).toBeVisible();
  const before = await duration.innerText();
  const reads = await page.evaluate(() => Reflect.get(window, '__conversationClockPayloadReads'));
  expect(reads).toBeGreaterThan(0);
  await page.clock.runFor(3000);
  await expect(duration).not.toHaveText(before);
  expect(await page.evaluate(() => Reflect.get(window, '__conversationClockPayloadReads'))).toBe(
    reads
  );

  await page.getByTestId('finish-reasoning-process').click();
  await expect(page.getByText('Finished reviewing files.', { exact: true })).toBeVisible();
  const heading = page.locator('[data-process-id="preview-process"] .process-heading');
  const completedLabel = await heading.innerText();
  const completedReads = await page.evaluate(() =>
    Reflect.get(window, '__conversationClockPayloadReads')
  );
  await page.clock.runFor(3000);
  expect(await heading.innerText()).toBe(completedLabel);
  expect(await page.evaluate(() => Reflect.get(window, '__conversationClockPayloadReads'))).toBe(
    completedReads
  );
});

for (const theme of ['daylight', 'dark']) {
  for (const width of [800, 1280]) {
    test(`Sidebar panel icon fills only when expanded in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `${fixture.url}conversation-style.html?history-actions=1&panel-toggles&language=en-US&theme=${theme}`
      );
      const toggle = page.locator('.workbench-tree-toggle');
      const glyph = toggle.locator('svg');
      const asideToggle = page.locator('.conversation-header .mar-icon-action--panel-toggle');
      const asideGlyph = asideToggle.locator('svg');
      async function expectMatchingPanelIconSizes() {
        for (const icon of [glyph, asideGlyph]) {
          await expect(icon).toHaveCSS('width', '18px');
          await expect(icon).toHaveCSS('height', '18px');
        }
      }
      const panelFill = glyph.locator('path[fill="currentColor"]');
      await expect(glyph).toBeVisible();
      await expect(glyph.locator('rect')).toHaveCount(1);
      await expect(glyph).toHaveAttribute('fill', 'none');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(toggle).toHaveAccessibleName('Collapse sidebar');
      await expect(glyph).toHaveAttribute('data-mar-icon', 'sidebar-expanded');
      await expect(panelFill).toHaveCount(1);
      await expect(asideGlyph).toHaveAttribute('data-mar-icon', 'panel-right-expanded');
      await expectMatchingPanelIconSizes();
      await expect(toggle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const { width: buttonWidth, height: buttonHeight } = (await toggle.boundingBox())!;
      const outline = await glyph.locator('rect').evaluate((element) => element.outerHTML);
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(toggle).toHaveAccessibleName('Expand sidebar');
      await expect(glyph).toHaveAttribute('data-mar-icon', 'sidebar');
      await expect(panelFill).toHaveCount(0);
      await asideToggle.click();
      await expect(asideGlyph).toHaveAttribute('data-mar-icon', 'panel-right');
      await expectMatchingPanelIconSizes();
      expect(await toggle.boundingBox()).toMatchObject({
        width: buttonWidth,
        height: buttonHeight
      });
      expect(await glyph.locator('rect').evaluate((element) => element.outerHTML)).toBe(outline);
      await toggle.press('Space');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(toggle).toHaveAccessibleName('Collapse sidebar');
      await expect(glyph).toHaveAttribute('data-mar-icon', 'sidebar-expanded');
      await expect(panelFill).toHaveCount(1);
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveCSS('outline-style', 'solid');
      await page.locator('.workbench-header').screenshot({
        path: testInfo.outputPath('sidebar-panel-toggle.png')
      });
    });
  }
}

for (const locale of ['en-US', 'zh-CN']) {
  for (const width of [1280, 390]) {
    test(`Session branch actions distinguish Rewind from Rollback in ${locale} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async () => {} }
        });
      });
      const labels =
        locale === 'zh-CN'
          ? [
              '从此消息之前创建会话分支',
              '从此轮结束处创建会话分支',
              '回退当前会话',
              '永久删除此用户消息及其后的对话记录'
            ]
          : [
              'Create a session branch before this message',
              'Create a session branch after this turn',
              'Roll back this conversation',
              'Permanently delete this user message and all later conversation history'
            ];
      const iconSize = '14px';
      const targetSize = width < 768 ? '36px' : '24px';
      const copiedLabel = locale === 'zh-CN' ? '消息已复制' : 'Message copied';
      for (const theme of ['daylight', 'dark']) {
        await page.goto(
          `${fixture.url}conversation-style.html?history-actions=1&language=${locale}&theme=${theme}`
        );
        for (const [index, kind] of ['user_message', 'assistant_message'].entries()) {
          const message = page.locator(`.conversation-item.${kind}`);
          const footer = message.locator('.conversation-message-actions');
          const time = footer.locator('time');
          await expect(time).toHaveCSS('font-size', width < 768 ? '11px' : '12px');
          const timeBox = (await time.boundingBox())!;
          const actions = footer.locator('.conversation-message-action');
          await expect(actions).toHaveCount(kind === 'user_message' ? 3 : 2);
          for (const action of await actions.all()) {
            await expect(action).toHaveCSS('width', targetSize);
            await expect(action).toHaveCSS('height', targetSize);
            await expect(action.locator('svg')).toHaveCSS('width', iconSize);
            await expect(action.locator('svg')).toHaveCSS('height', iconSize);
            const actionBox = (await action.boundingBox())!;
            expect(actionBox.x).toBeGreaterThanOrEqual(timeBox.x + timeBox.width);
            expect(actionBox.y + actionBox.height / 2).toBeCloseTo(
              timeBox.y + timeBox.height / 2,
              0
            );
          }
          const branch = message.getByRole('button', { name: labels[index]!, exact: true });
          await expect(branch).toBeVisible();
          const glyph = branch.locator('[data-mar-icon="branch"]');
          await expect(glyph).toBeVisible();
          await expect(glyph.locator('circle')).toHaveCount(3);
          await expect(glyph).toHaveAttribute('fill', 'none');
          const geometry = await glyph.evaluate((element) => {
            const svg = element as SVGSVGElement;
            const box = svg.getBBox();
            const style = getComputedStyle(svg);
            const halfStroke = parseFloat(style.strokeWidth) / 2;
            return {
              min: Math.min(box.x, box.y) - halfStroke,
              max: Math.max(box.x + box.width, box.y + box.height) + halfStroke,
              color: style.color,
              stroke: style.stroke
            };
          });
          expect(geometry.min).toBeGreaterThan(0);
          expect(geometry.max).toBeLessThan(24);
          expect(geometry.stroke).toBe(geometry.color);
          await branch.hover();
          await expect(page.locator('[role="tooltip"]:visible')).toHaveText(labels[index]!);
          await expect(branch).not.toHaveAttribute('title');
        }
        const rollback = page
          .locator('.conversation-item.user_message')
          .getByRole('button', { name: labels[3]!, exact: true });
        await expect(rollback.locator('[data-mar-icon="undo"]')).toBeVisible();
        await rollback.hover();
        await expect(page.locator('[role="tooltip"]:visible')).toHaveText(labels[2]!);
        await expect(
          page
            .locator('.conversation-item.assistant_message')
            .getByRole('button', { name: labels[3]!, exact: true })
        ).toHaveCount(0);
        await page.mouse.move(0, 0);
        await expect(page.locator('[role="tooltip"]:visible')).toHaveCount(0);
        await page.locator('.conversation-timeline').screenshot({
          path: testInfo.outputPath(`history-actions-${theme}.png`)
        });
        for (const kind of ['user_message', 'assistant_message']) {
          const footer = page.locator(`.conversation-item.${kind} .conversation-message-actions`);
          await footer
            .locator('button')
            .filter({ has: page.locator('[data-mar-icon="copy"]') })
            .click();
          const copied = footer.getByRole('button', { name: copiedLabel, exact: true });
          const glyph = copied.locator('[data-mar-icon="check"]');
          const sizes = await glyph.evaluate((element) => {
            const icon = getComputedStyle(element);
            const button = getComputedStyle(element.parentElement!);
            return { icon: [icon.width, icon.height], button: [button.width, button.height] };
          });
          expect(sizes).toEqual({ icon: [iconSize, iconSize], button: [targetSize, targetSize] });
        }
      }
    });
  }
}

test('Native thumb tracking holds total height and releases the reading anchor outside the pane', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  await page.addStyleTag({
    content: '[data-entry-key="previous-session:live-250"] {min-height: 700px}'
  });
  const { initial, tracked, visible, offset } = await region.evaluate(async (element) => {
    const rect = element.getBoundingClientRect();
    // Headless Chromium normally hides the native gutter. Supply its geometry
    // and drive the same scroll events that the native thumb would deliver.
    Object.defineProperty(element, 'offsetWidth', {
      configurable: true,
      value: element.clientWidth + 16
    });
    element.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerType: 'mouse',
        clientX: rect.right - 8,
        clientY: rect.bottom - 15
      })
    );
    Reflect.deleteProperty(element, 'offsetWidth');
    await new Promise(requestAnimationFrame);
    const initial = element.scrollHeight;
    element.scrollTop = initial / 2;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const target = element.querySelector('[data-entry-key="previous-session:live-250"]')!;
    const bounds = target.getBoundingClientRect();
    return {
      initial,
      tracked: element.scrollHeight,
      visible: bounds.top < rect.bottom && bounds.bottom > rect.top,
      offset: bounds.top
    };
  });
  expect(visible).toBe(true);
  expect(tracked).toBe(initial);
  await page.evaluate(() =>
    document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  );
  await expect.poll(() => region.evaluate((e) => e.scrollHeight)).toBeGreaterThan(initial + 500);
  const row = region.locator('[data-entry-key="previous-session:live-250"]');
  await expect(row).toBeInViewport();
  await expect.poll(async () => Math.abs((await row.boundingBox())!.y - offset)).toBeLessThan(2);
});

test('Fast timeline jumps mount the destination before paint without spanning skipped rows', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  const samples = await region.evaluate(async (e) => {
    const rect = e.getBoundingClientRect();
    const snapshots = [];
    for (const fraction of [0.2, 0.6, 0.1, 0.8, 0.45]) {
      e.scrollTop = (e.scrollHeight - e.clientHeight) * fraction;
      // The scroll event runs before this frame callback. Deferring the first
      // patch to a second callback lets the compositor display the empty gap.
      await new Promise(requestAnimationFrame);
      const rows = [...e.querySelectorAll('[data-entry-key]')];
      snapshots.push({
        count: rows.length,
        visible: rows.some((row) => {
          const r = row.getBoundingClientRect();
          return r.bottom > rect.top && r.top < rect.bottom;
        })
      });
    }
    return snapshots;
  });
  for (const sample of samples) {
    expect(sample.visible).toBe(true);
    expect(sample.count).toBeLessThan(80);
  }
  await page.locator('.conversation-latest').click();
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  await expect(page.getByTestId('following')).toHaveText('true');
});

async function wheelToTop(page: Page) {
  const region = page.locator('.conversation-scroll');
  await region.hover();
  await page.mouse.wheel(0, -(await region.evaluate((e) => e.scrollHeight)));
}

for (const pin of ['selection', 'focus'] as const) {
  test(`Window recycles the distant ${pin} row once released without another scroll`, async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&detail-history&no-older`
    );
    const region = page.locator('.conversation-scroll');
    const tail = region.getByText('Reply 499', { exact: true });
    const plan = region.locator('[data-entry-key="previous-session:plan"] summary');
    await expect(tail).toBeInViewport();
    await wheelToTop(page);
    await expect(plan).toBeInViewport();
    if (pin === 'focus') await plan.focus();
    else await plan.evaluate((e) => window.getSelection()!.selectAllChildren(e));
    await region.evaluate((e) => {
      e.scrollTop = e.scrollHeight;
    });
    await expect(tail).toBeInViewport();
    await expect(region.getByText('Reply 0', { exact: true })).toHaveCount(0);
    if (pin === 'focus') {
      await expect(plan).toBeFocused();
      await region.focus();
    } else {
      expect(await plan.evaluate((e) => window.getSelection()!.containsNode(e, true))).toBe(true);
      await page.evaluate(() => window.getSelection()!.removeAllRanges());
    }
    await expect(plan).toHaveCount(0);
    await expect(tail).toBeInViewport();
  });
}

for (const { name, heights, edges, expected } of [
  {
    name: 'adjacent rows',
    heights: [96, 32],
    edges: [768, 640, 720, 736],
    expected: [12, 10, 10, 11]
  },
  // Row 16 releases 32px into rows 0..15, so each now estimates 66px.
  {
    name: 'previously adjusted rows',
    heights: [98, 34, 66, 66, 66, 66, 32],
    edges: [1088, 1024, 660, 750, 758],
    expected: [17, 15, 10, 10, 11]
  },
  {
    name: 'separated rows',
    heights: [64, 32, 64, 96],
    edges: [896, 640, 736, 800, 896],
    expected: [14, 10, 12, 13, 14]
  }
]) {
  test(`Opposite virtual row errors still update the internal row boundary: ${name}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    // Reseed estimates at a new width before bringing the unseen rows into overscan.
    await page.addStyleTag({
      content: `
    .conversation-timeline { width: 80% !important; max-width: none !important; }
    [data-window-block] { height: 64px; overflow: hidden; }
    ${heights.map((height, i) => `[data-window-block]:has([data-entry-key$=":live-${10 + i}"]) { height: ${height}px; }`).join(' ')}
  `
    });
    const firstRows = await region.evaluate(async (el, edges) => {
      const timeline = el.querySelector('.conversation-timeline')!;
      const settle = async () => {
        for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      };
      await settle();
      const rows = [];
      // The leading overscan edge is two viewport heights above the reader.
      for (const edge of edges) {
        const top = el.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
        el.scrollTop += edge + 2 * el.clientHeight - top;
        await settle();
        rows.push(timeline.querySelector<HTMLElement>('[data-entry-key]')?.dataset.entryKey);
      }
      return rows;
    }, edges);
    expect(firstRows).toEqual(expected.map((i) => `previous-session:live-${i}`));
  });
}

for (const [height, reverseAtTop] of [
  [900, false],
  [9000, false],
  [600, true]
] as const) {
  test(`Upward reading past tall virtual rows preserves the reader: height=${height}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    await page.addStyleTag({
      content: (reverseAtTop ? [72, 60, 48, 36] : [240, 228, 216, 204])
        .map((i) => `[data-entry-key$=":live-${i}"] {height: ${height}px}`)
        .join(' ')
    });
    await wheelToTop(page);
    await expect(region.getByText('Live message 0', { exact: true })).toBeInViewport();
    const metrics = await region.evaluate(async (el, reverseAtTop) => {
      el.scrollTop = el.scrollHeight * (reverseAtTop ? 0.2 : 0.54);
      const frame = () => new Promise(requestAnimationFrame);
      for (let i = 0; i < 6; i++) await frame();
      const thumb = () => (el.clientHeight * el.scrollTop) / el.scrollHeight;
      let reached = false;
      let prev = thumb(),
        reverse = 0,
        jump = 0,
        blank = 0;
      for (let i = 0; i < (reverseAtTop ? 125 : 96); i++) {
        const step = reverseAtTop
          ? reached
            ? -100
            : Math.min(100, el.scrollTop)
          : i < 88
            ? 80
            : 0;
        const bounds = el.getBoundingClientRect();
        const row = document
          .elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
          ?.closest('[data-window-block]');
        const y = row?.getBoundingClientRect().top;
        el.scrollTop -= step;
        await frame();
        const now = thumb();
        reverse = Math.max(reverse, reached ? prev - now : now - prev);
        if (el.scrollTop === 0) reached = true;
        prev = now;
        if (row?.isConnected && y !== undefined)
          jump = Math.max(jump, Math.abs(row.getBoundingClientRect().top - y - step));
        else blank++;
      }
      return { reverse, jump, blank, reached };
    }, reverseAtTop);
    // A row larger than the remaining estimate budget must still preserve the reader.
    expect(metrics.blank).toBe(0);
    expect(metrics.jump).toBeLessThanOrEqual(1);
    if (reverseAtTop) {
      expect(metrics.reached).toBe(true);
      expect(metrics.reverse).toBe(0);
    } else if (height === 900) expect(metrics.reverse).toBeLessThan(0.1);
  });
}

test('Window measurement keeps the reading position when a row above grows and shrinks', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  await wheelToTop(page);
  await expect(region.getByText('Live message 0', { exact: true })).toBeInViewport();
  await region.evaluate((e) => {
    e.scrollTop = e.scrollHeight / 2;
  });
  const target = region.locator('[data-entry-key="previous-session:live-250"]');
  await expect(target).toBeInViewport();
  const before = await target.evaluate((e) => e.getBoundingClientRect().top);
  const above = region.locator('[data-entry-key="previous-session:live-248"]');
  // Add a whole number of CSS pixels so integer scrollTop can exactly offset it.
  for (const change of ['grow', 'shrink', 'add-spacing', 'restore-spacing']) {
    await above.evaluate(async (row, action) => {
      // Prepending history can change just the former first block's leading space.
      if (action === 'add-spacing' || action === 'restore-spacing') {
        row.parentElement!.style.paddingBlockStart = action === 'add-spacing' ? '12px' : '';
      } else {
        row.style.height =
          action === 'grow' ? row.getBoundingClientRect().height + 3000 + 'px' : '';
      }
      // Allow the resize notification, the window update and scroll feedback to run.
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    }, change);
    await expect(target).toBeInViewport();
    expect(await target.evaluate((e) => e.getBoundingClientRect().top)).toBeCloseTo(before, 0);
  }
});

test('Window eviction preserves manually opened file changes and collapsed plans', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&detail-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  const changes = region.locator('[data-entry-key="previous-session:changes"] details');
  const plan = region.locator('[data-entry-key="previous-session:plan"] details');
  await expect(region.getByText('Reply 499', { exact: true })).toBeInViewport();
  await wheelToTop(page);
  await changes.locator('summary').click();
  await plan.locator('summary').click();
  await expect(changes.locator('button').first()).toBeVisible();
  await expect(plan).toHaveJSProperty('open', false);
  await region.focus();
  await page.locator('.conversation-latest').click();
  await expect(changes).toHaveCount(0);
  await expect(plan).toHaveCount(0);
  await wheelToTop(page);
  await expect(changes).toHaveJSProperty('open', true);
  await expect(plan).toHaveJSProperty('open', false);
});

test('Live history keeps a bounded DOM as one segment grows from 500 to 5000 replies', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  const message = (i: number) => region.getByText('Live message ' + i, { exact: true });
  const append = page.getByTestId('append-live');
  await expect(message(499)).toBeInViewport();
  const samples = [];
  for (let count = 1000; count <= 5000; count += 500) {
    if (count === 5000) {
      await wheelToTop(page);
      await expect(message(0)).toBeInViewport();
    }
    await append.click();
    if (count === 5000) {
      await expect(message(0)).toBeInViewport();
      await expect(message(count - 1)).toHaveCount(0);
      await page.locator('.conversation-latest').click();
    }
    await expect(message(count - 1)).toBeInViewport();
    await expect(message(0)).toHaveCount(0);
    samples.push(
      await region.evaluate((e) => ({
        rows: e.querySelectorAll('[data-entry-key]').length,
        nodes: e.querySelectorAll('*').length
      }))
    );
  }
  expect(Math.max(...samples.map((s) => s.rows))).toBeLessThan(80);
  expect(Math.max(...samples.map((s) => s.nodes))).toBeLessThan(2 * samples[0]!.nodes);
});

for (const [action, trigger, target] of [
  ['submit-message', 'submit-message', 'Submitted message'],
  ['submit-and-append', 'submit-message', 'Submitted message'],
  ['append-live', 'append-live', 'Live message 999'],
  ['batch', 'append-live', 'Live message 514'],
  ['jump', 'jump', 'Live message 499']
] as const) {
  test(`Virtual timeline paints the tail without an empty frame on ${action}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&${action}`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    if (trigger !== 'append-live') {
      await wheelToTop(page);
      await expect(region.getByText('Live message 0', { exact: true })).toBeInViewport();
    }
    if (action === 'jump') await expect(page.locator('.conversation-latest')).toBeVisible();
    const visible = await region.evaluate(
      async (el, { action, trigger }) => {
        const frame = () => new Promise(requestAnimationFrame);
        await frame();
        if (action === 'submit-and-append') {
          document.querySelector<HTMLButtonElement>('[data-testid="append-live"]')!.click();
        }
        const selector = trigger === 'jump' ? '.conversation-latest' : `[data-testid="${trigger}"]`;
        document.querySelector<HTMLButtonElement>(selector)!.click();
        const samples = [];
        for (let i = 0; i < 4; i++) {
          await new Promise<void>((resolve) => queueMicrotask(resolve));
          const bounds = el.getBoundingClientRect();
          samples.push(
            [...el.querySelectorAll('[data-entry-key]')].some((row) => {
              const rect = row.getBoundingClientRect();
              return (
                rect.top < bounds.bottom &&
                rect.bottom > bounds.top &&
                Number(getComputedStyle(row).opacity) > 0
              );
            })
          );
          await frame();
        }
        return samples;
      },
      { action, trigger }
    );
    expect(visible).toEqual([true, true, true, true]);
    await expect(region.getByText(target, { exact: true })).toBeInViewport();
    if (action === 'submit-and-append')
      await expect(region.getByText('Live message 999', { exact: true })).toBeInViewport();
  });
}

test('Sending in a long chat retains the measured history when virtualization starts', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&long-process&compact-history&no-older&live-history&batch`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('After work 47', { exact: true })).toBeInViewport();
  await expect(region.locator('.process-heading')).toBeAttached();
  await expect(region.locator('[data-windowed]')).toHaveCount(0);
  const before = await region.evaluate((el) => el.scrollHeight);
  await page.getByTestId('submit-message').click();
  await expect(region.locator('[data-windowed]')).toBeVisible();
  await expect(region.getByText('Submitted message', { exact: true })).toBeInViewport();
  expect(await region.evaluate((el) => el.scrollHeight)).toBeGreaterThan(before);
  await page.getByTestId('append-live').click();
  await expect(region.getByText('Live message 95', { exact: true })).toBeInViewport();
  await expect(page.getByTestId('following')).toHaveText('true');
});

for (const mode of [
  'sync',
  'microtask',
  'split-microtask',
  'interrupt-split-microtask',
  'interrupt',
  'interrupt-microtask'
] as const) {
  test(`Long chat keeps following across a same-height tail replacement: ${mode}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&batch`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    await page.getByTestId('submit-message').click();
    await expect(region.getByText('Submitted message', { exact: true })).toBeInViewport();
    await page.getByTestId('append-live').click();
    const tail = region.locator('[data-entry-key$=":live-515"]');
    await expect(tail).toBeInViewport();
    // Test without help from browser scroll anchoring, which can mask a transient clamp.
    await region.evaluate((el) => (el.style.overflowAnchor = 'none'));
    const gap = () => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    // A preview as tall as the existing scroll range puts the temporary end halfway up.
    await tail.evaluate((el) => {
      const scroll = el.closest('.conversation-scroll')!;
      const preview = document.createElement('div');
      preview.style.height = `${scroll.scrollHeight - scroll.clientHeight}px`;
      el.append(preview);
    });
    await expect.poll(gap).toBeLessThanOrEqual(1);
    const interrupt = mode.startsWith('interrupt');
    const result = await tail.evaluate(async (el, mode) => {
      const scroll = el.closest('.conversation-scroll')!;
      const preview = el.lastElementChild!;
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      const bottom = scroll.scrollTop;
      // Exercise recovery independently of the indexed height floor. A preview
      // can change before the virtual window has a measurement to protect it.
      el.closest<HTMLElement>('.conversation-timeline')!.style.minHeight = '0';
      // Force layout between removing the old preview and mounting its replacement.
      preview.remove();
      const clamped = scroll.scrollTop;
      if (mode.endsWith('microtask')) await Promise.resolve();
      const replacement = preview.cloneNode(true) as HTMLElement;
      if (mode.endsWith('split-microtask')) {
        // Two sections of the same preview finish in separate Vue flushes.
        replacement.style.height = `${parseInt(replacement.style.height, 10) / 2}px`;
        el.append(replacement.cloneNode(true));
        await Promise.resolve();
        if (mode === 'interrupt-split-microtask')
          scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      }
      el.append(replacement);
      if (mode === 'interrupt' || mode === 'interrupt-microtask')
        scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return { bottom, clamped, top: scroll.scrollTop };
    }, mode);
    expect(result.clamped).toBeCloseTo(result.bottom / 2, 0);
    expect(result.top).toBe(interrupt ? result.clamped : result.bottom);
    await expect(page.getByTestId('following')).toHaveText(String(!interrupt));
    await page.getByTestId('append-live').click();
    if (!interrupt)
      await expect(region.getByText('Live message 530', { exact: true })).toBeInViewport();
    else expect(await region.evaluate((el) => el.scrollTop)).toBe(result.clamped);
  });
}

test('Upward intent and live growth in one flush keep the reading window mounted', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  const last = region.getByText('Live message 499', { exact: true });
  await expect(last).toBeInViewport();
  const before = await region.evaluate((el) => el.scrollHeight);
  const visible = await region.evaluate(async (el) => {
    await new Promise(requestAnimationFrame);
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -24, bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="append-live"]')!.click();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    return !!el.querySelector('[data-entry-key$=":live-499"]');
  });
  expect(visible).toBe(true);
  await expect.poll(() => region.evaluate((el) => el.scrollHeight)).toBeGreaterThan(before + 500);
  await expect(page.getByTestId('following')).toHaveText('false');
  await expect(last).toBeInViewport();
});

test('A distant virtual jump catches up when a large batch arrives mid-flight', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  await wheelToTop(page);
  await expect(region.getByText('Live message 0', { exact: true })).toBeInViewport();
  await expect(page.locator('.conversation-latest')).toBeVisible();
  const midFlight = await region.evaluate(async (el) => {
    document.querySelector<HTMLButtonElement>('.conversation-latest')!.click();
    const start = el.scrollTop;
    for (let i = 0; i < 30; i++) {
      await new Promise(requestAnimationFrame);
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) return false;
      if (el.scrollTop > start) {
        document.querySelector<HTMLButtonElement>('[data-testid="append-live"]')!.click();
        return true;
      }
    }
    return false;
  });
  expect(midFlight).toBe(true);
  await expect(region.getByText('Live message 999', { exact: true })).toBeInViewport();
  await expect(page.getByTestId('following')).toHaveText('true');
});

test('Switching from an empty cached pane does not fade in existing messages', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  const restored = await page.getByTestId('switch-cached').evaluate(async (button) => {
    (button as HTMLButtonElement).click();
    await new Promise(requestAnimationFrame);
    return [...document.querySelectorAll('[data-entry-key^="cached:"]')].map(
      (row) => Number(getComputedStyle(row).opacity) === 1 && row.getAnimations().length === 0
    );
  });
  expect(restored).toEqual(Array(8).fill(true));
});

for (const change of ['growth', 'shrink', 'group-shrink', 'resize-shrink', 'interrupt']) {
  test(`Late layout near a virtual tail keeps the viewport covered: ${change}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
    );
    const region = page.locator('.conversation-scroll');
    const last = region.getByText('Live message 499', { exact: true });
    await expect(last).toBeInViewport();
    await expect(region.locator('[data-windowed]')).toBeVisible();
    const samples = await region.evaluate(async (el, change) => {
      const frame = () => new Promise(requestAnimationFrame);
      await frame();
      await frame();
      // Keep the late image or preview height across virtual eviction.
      const style = document.createElement('style');
      const target = change.endsWith('-shrink')
        ? '[data-entry-key$=":live-497"], [data-entry-key$=":live-498"]'
        : '[data-entry-key$=":live-498"]';
      style.textContent = target + ' { height:4000px }';
      document.head.append(style);
      if (change === 'interrupt') {
        await frame();
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
        el.scrollTop -= 120;
      } else if (change.endsWith('shrink')) {
        for (let i = 0; i < 6; i++) await frame();
        if (change === 'resize-shrink') {
          el.style.width = '70%';
          for (let i = 0; i < 6; i++) await frame();
        }
        style.remove();
      }
      const frames = [];
      for (let i = 0; i < 8; i++) {
        await frame();
        const box = el.getBoundingClientRect();
        const mid = box.top + box.height / 2;
        const selector = change.endsWith('shrink')
          ? '[data-window-block]'
          : '[data-entry-key$=":live-498"]';
        const covered = [...el.querySelectorAll(selector)].some((row) => {
          const rect = row.getBoundingClientRect();
          return rect.top <= mid && rect.bottom >= mid;
        });
        // Firefox exposes fractional offsets but rounds scrollHeight and clientHeight.
        // Compare both ends in the same units without rounding away a real step.
        const end =
          'scrollTopMax' in el && typeof el.scrollTopMax === 'number'
            ? el.scrollTopMax
            : el.scrollHeight - el.clientHeight;
        frames.push([covered, end - el.scrollTop]);
      }
      return frames;
    }, change);
    expect(samples).toEqual(Array(8).fill([true, change === 'interrupt' ? 120 : 0]));
    await expect(page.getByTestId('following')).toHaveText(String(change !== 'interrupt'));
    if (change !== 'interrupt') await expect(last).toBeInViewport();
    expect(await region.locator('[data-entry-key]').count()).toBeLessThan(80);
  });
}

test('Direct long cached switches keep the destination tail visible during progressive mounting', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&direct-switch`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  await wheelToTop(page);
  await expect(region.getByText('Live message 0', { exact: true })).toBeInViewport();
  for (const session of ['cached', 'previous-session', 'cached']) {
    const frames = await region.evaluate(async (el, session) => {
      document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
      const visible = [];
      for (let i = 0; i < 4; i++) {
        await new Promise(requestAnimationFrame);
        const row = el.querySelector(`[data-entry-key="${session}:live-499"]`);
        const rect = row?.getBoundingClientRect();
        const bounds = el.getBoundingClientRect();
        visible.push(
          !!rect &&
            rect.top < bounds.bottom &&
            rect.bottom > bounds.top &&
            !row?.getAnimations().length
        );
      }
      return visible;
    }, session);
    expect(frames).toEqual([true, true, true, true]);
  }
});

test('Upward wheel interrupts ongoing growth of a measured virtual row', async ({ page }) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  const tail = region.getByText('Live message 499', { exact: true });
  await expect(tail).toBeInViewport();
  await region.hover();
  const height = () => region.evaluate((el) => el.scrollHeight);
  const initial = await height();
  // Simulate wrapping text in the same mounted row, independent of network timing.
  await tail.evaluate((el) => {
    const growth = document.createElement('span');
    growth.style.display = 'block';
    el.append(growth);
    let pixels = 0;
    function grow() {
      pixels += 2;
      growth.style.height = pixels + 'px';
      if (growth.isConnected && pixels < 2000) requestAnimationFrame(grow);
    }
    requestAnimationFrame(grow);
  });
  await expect.poll(height).toBeGreaterThan(initial + 20);
  await expect(page.getByTestId('following')).toHaveText('true');
  await page.mouse.wheel(0, -120);
  await expect(page.getByTestId('following')).toHaveText('false');
  await expect
    .poll(() => region.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeGreaterThan(100);
  const readingTop = await region.evaluate((el) => el.scrollTop);
  const during = await height();
  await expect.poll(height).toBeGreaterThan(during + 60);
  expect(await region.evaluate((el) => el.scrollTop)).toBeCloseTo(readingTop, 0);
  await expect(page.getByTestId('following')).toHaveText('false');
});

test.describe('High density Timeline', () => {
  test.use({ deviceScaleFactor: 2 });
  for (const { append, select } of [
    { append: false, select: false },
    { append: true, select: false },
    { append: true, select: true }
  ]) {
    test(`Stationary virtual reader stays pixel-stable across viewport changes: live=${append}, selected=${select}`, async ({
      page
    }) => {
      await page.goto(
        `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&batch`
      );
      const region = page.locator('.conversation-scroll');
      await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
      const first = region.locator('[data-entry-key]').first();
      const initialKey = await first.getAttribute('data-entry-key');
      await region.hover();
      await page.mouse.wheel(0, -180);
      await expect(page.getByTestId('following')).toHaveText('false');
      const reader = region.getByText('Live message 493', { exact: true });
      await expect(reader).toBeInViewport();
      // Give the next unseen row a fractional measurement error. Changing the
      // available height models removing and adding a Composer attachment.
      await expect(first).not.toHaveAttribute('data-entry-key', initialKey!);
      const previous = Number((await first.getAttribute('data-entry-key'))!.split('live-')[1]) - 1;
      const selector = `[data-entry-key$=":live-${previous}"]`;
      await page.addStyleTag({ content: `${selector} { min-height: 83.125px }` });
      if (select) await reader.evaluate((el) => window.getSelection()!.selectAllChildren(el));
      const box = (await reader.boundingBox())!;
      const clip = { x: Math.floor(box.x), y: Math.floor(box.y), width: 160, height: 100 };
      const before = await page.screenshot({ clip });
      for (const height of [540, 500]) {
        const priorHeight = await region.evaluate((el) => el.scrollHeight);
        const positions = await reader.evaluate(
          async (el, { height, append }) => {
            el.closest<HTMLElement>('.scroll-fixture')!.style.height = `${height}px`;
            if (append)
              document.querySelector<HTMLButtonElement>('[data-testid="append-live"]')!.click();
            const frames = [];
            for (let i = 0; i < 6; i++) {
              await new Promise(requestAnimationFrame);
              frames.push(el.getBoundingClientRect().top);
            }
            return frames;
          },
          { height, append }
        );
        await expect(region.locator(selector)).toHaveCount(height === 540 ? 1 : 0);
        if (append)
          expect(await region.evaluate((el) => el.scrollHeight)).toBeGreaterThan(priorHeight + 500);
        await expect(page.getByTestId('following')).toHaveText('false');
        expect((await page.screenshot({ clip })).equals(before)).toBe(true);
        expect(positions).toEqual(Array(6).fill(box.y));
        if (select)
          expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
            'Live message 493'
          );
      }
    });
  }
});

test('Live virtual updates leave a reader just above the tail in place', async ({ page }) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  const anchor = region.getByText('Live message 499', { exact: true });
  await expect(anchor).toBeInViewport();
  await region.hover();
  const gap = () => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await page.mouse.wheel(0, -20);
  await expect.poll(gap).toBeCloseTo(20, 0);
  await page.mouse.wheel(0, 5);
  await expect.poll(gap).toBeCloseTo(15, 0);
  const y = (await anchor.boundingBox())!.y;
  for (let i = 0; i < 3; i++) {
    const before = await gap();
    await page.getByTestId('append-live').click();
    await expect.poll(gap).toBeGreaterThan(before + 500);
    await expect(page.getByTestId('following')).toHaveText('false');
    await expect.poll(async () => (await anchor.boundingBox())?.y).toBeCloseTo(y, 0);
  }
});

test('Opening a virtual tail process respects a small upward wheel gesture', async ({ page }) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&long-process&tail-process&no-older`
  );
  const region = page.locator('.conversation-scroll');
  const heading = region.locator('.process-heading');
  await expect(heading).toBeInViewport();
  await region.hover();
  const bottom = await region.evaluate((el) => el.scrollTop);
  await page.mouse.wheel(0, -16);
  await expect.poll(() => region.evaluate((el) => el.scrollTop)).toBeCloseTo(bottom - 16, 0);
  await expect(page.getByTestId('following')).toHaveText('false');
  await heading.click();
  await expect(heading).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => region.evaluate((el) => el.scrollHeight)).toBeGreaterThan(bottom + 2000);
  await expect(heading).toBeInViewport();
  await expect(page.getByTestId('following')).toHaveText('false');
});

test('Collapsing a tail process resumes following only when it reaches the bottom', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&long-process&tail-process&no-older`
  );
  const region = page.locator('.conversation-scroll');
  const heading = region.locator('.process-heading');
  const latest = page.getByRole('button', { name: 'Jump to latest' });
  const gap = () => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect(heading).toBeInViewport();
  await region.hover();
  await page.mouse.wheel(0, -16);
  await expect.poll(gap).toBeGreaterThan(1);
  // Clicking via a locator can scroll a partially visible heading back to the
  // bottom in Firefox. Click its visible portion without changing the reader.
  const box = (await heading.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + 4);
  await expect.poll(gap).toBeGreaterThan(2000);
  await expect(latest).toBeVisible();
  await region.evaluate((el) => {
    el.scrollTop += 120;
  });
  await expect(heading).toBeInViewport();
  await heading.click();
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expect(page.getByTestId('following')).toHaveText('true');
  await expect(latest).toHaveCount(0);
  const collapsed = await region.evaluate((el) => el.scrollHeight);
  await heading.click();
  await expect
    .poll(() => region.evaluate((el) => el.scrollHeight))
    .toBeGreaterThan(collapsed + 2000);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expect(latest).toHaveCount(0);
  await region.hover();
  await page.mouse.wheel(0, -120);
  await expect(latest).toBeVisible();
});

for (const interrupt of [false, true]) {
  test(`Collapsing tail details respects newer upward intent: interrupt=${interrupt}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
    );
    const region = page.locator('.conversation-scroll');
    const last = region.locator('[data-entry-key$=":live-499"]');
    await expect(last).toBeInViewport();
    await last.evaluate((el) => {
      const details = document.createElement('details');
      details.innerHTML = '<summary>Last command</summary><div style="height:220px">Output</div>';
      details.open = true;
      el.append(details);
    });
    const summary = last.locator('summary');
    await expect(summary).toBeInViewport();
    await region.hover();
    await page.mouse.wheel(0, -90);
    const latest = page.getByRole('button', { name: 'Jump to latest' });
    await expect(latest).toBeVisible();
    await summary.evaluate((control, interrupt) => {
      if (!(control instanceof HTMLElement)) throw new Error('Expected an HTML summary');
      control.click();
      if (interrupt)
        control.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    }, interrupt);
    await expect
      .poll(() => region.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
      .toBeLessThanOrEqual(1);
    await expect(latest).toHaveCount(0);
    await expect(page.getByTestId('following')).toHaveText(String(!interrupt));
    await summary.click();
    if (interrupt) await expect(latest).toBeVisible();
    else {
      await expect(last.getByText('Output')).toBeInViewport();
      await expect(latest).toHaveCount(0);
    }
  });
}

test('Starting virtualization on a live append preserves the current reply', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&long-process&compact-history&no-older&live-history&batch`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('After work 47', { exact: true })).toBeInViewport();
  await expect(region.locator('.process-heading')).toHaveAttribute('aria-expanded', 'false');
  await expect(region.locator('[data-windowed]')).toHaveCount(0);
  const reply = region.getByText('After work 25', { exact: true });
  await reply.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(page.getByTestId('following')).toHaveText('false');
  const before = await reply.evaluate((el) => el.getBoundingClientRect().top);
  const shifts = await reply.evaluate(async (el, top) => {
    document.querySelector<HTMLButtonElement>('[data-testid="append-live"]')!.click();
    const shifts = [];
    for (let i = 0; i < 5; i++) {
      await new Promise(requestAnimationFrame);
      shifts.push(Math.abs(el.getBoundingClientRect().top - top));
    }
    return shifts;
  }, before);
  await expect(region.locator('[data-windowed]')).toBeVisible();
  expect(Math.max(...shifts)).toBeLessThan(2);
  await expect(reply).toBeInViewport();
});

for (const nativeAnchoring of [true, false]) {
  test(`Leaving virtualization keeps the current reply with native anchoring ${nativeAnchoring}`, async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&long-process&compact-history&no-older`
    );
    const region = page.locator('.conversation-scroll');
    if (!nativeAnchoring) await region.evaluate((el) => (el.style.overflowAnchor = 'none'));
    await expect(region.locator('[data-windowed]')).toBeVisible();
    await expect(region.getByText('After work 47', { exact: true })).toBeInViewport();
    const reply = region.getByText('After work 39', { exact: true });
    await reply.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await expect(page.getByTestId('following')).toHaveText('false');
    const before = (await reply.boundingBox())!.y;
    await page.getByTestId('trim-process').click();
    await expect(region.locator('[data-windowed]')).toHaveCount(0);
    await expect(reply).toBeInViewport();
    expect(Math.abs((await reply.boundingBox())!.y - before)).toBeLessThan(2);
    await expect(page.getByTestId('following')).toHaveText('false');
  });
}

test('Collapsed history keeps distant replies outside the mounted window', async ({ page }) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&long-process&compact-history&tail-process&no-older`
  );
  const region = page.locator('.conversation-scroll');
  const first = region.getByText('After work 0', { exact: true });
  const heading = region.locator('.process-heading');
  await expect(heading).toBeInViewport();
  await expect(region.locator('[data-windowed]')).toBeVisible();
  await expect(first).toHaveCount(0);
  await wheelToTop(page);
  await expect(first).toBeInViewport();
  await page.locator('.conversation-latest').click();
  await expect(heading).toBeInViewport();
  await expect(heading).toHaveAttribute('aria-expanded', 'false');
});

test('A windowed process preserves disclosure across eviction and bounds expanded work', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&long-process&no-older`
  );
  const region = page.locator('.conversation-scroll');
  const heading = region.locator('.process-heading');
  const first = region.getByText('Work step 0', { exact: true });
  const tail = region.getByText('After work 149', { exact: true });
  await expect(tail).toBeInViewport();
  await wheelToTop(page);
  await expect(heading).toBeInViewport();
  await expect(first).toHaveCount(0);
  await heading.click();
  await expect(first).toBeInViewport();
  expect(await region.locator('[data-entry-key]').count()).toBeLessThan(80);
  await region.focus();
  await region.evaluate((e) => {
    e.scrollTop = e.scrollHeight / 2;
  });
  await expect(first).toHaveCount(0);
  await expect(region.locator('.process-content article').first()).toBeAttached();
  expect(await region.locator('[data-entry-key]').count()).toBeLessThan(80);
  await page.locator('.conversation-latest').click();
  await expect(tail).toBeInViewport();
  await expect(heading).toHaveCount(0);
  await wheelToTop(page);
  await expect(first).toBeInViewport();
  await expect(heading).toHaveAttribute('aria-expanded', 'true');
  await heading.click();
  await expect(first).toHaveCount(0);
});

// Observe the complete ordered history across windows, not just whichever rows happen
// to be mounted at one instant. Return to the start only after checking the paging boundary.
async function readTimeline(region: import('@playwright/test').Locator) {
  return region.evaluate(async (element) => {
    const keys = new Set<string>();
    let peak = 0;
    for (let step = 0; step < 160; step++) {
      const rows = element.querySelectorAll<HTMLElement>('[data-entry-key]');
      peak = Math.max(peak, rows.length);
      rows.forEach((row) => keys.add(row.dataset.entryKey!));
      if (element.scrollTop + element.clientHeight >= element.scrollHeight - 1) break;
      element.scrollTop += element.clientHeight;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }
    return { keys: [...keys], peak };
  });
}

for (const width of [1280, 390]) {
  test(`Paged timeline renders older messages without another scroll at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll=1&prepend-history=1&timeline-history=1`
    );
    const region = page.locator('.conversation-scroll');
    for (let pageNumber = 1; pageNumber <= 3; pageNumber++) {
      await region.focus();
      await wheelToTop(page);
      await expect(page.getByTestId('older-requests')).toHaveText(String(pageNumber));
      if (pageNumber > 1)
        await expect(
          page.getByText(`earlier-${pageNumber - 1}-0-item-0`, { exact: true })
        ).toBeInViewport();
      const anchor = region.locator('.conversation-item').first();
      const entryKey = await anchor.getAttribute('data-entry-key');
      const retained = region.locator(`[data-entry-key="${entryKey}"]`);
      await expect(retained).toBeInViewport();
      const before = (await retained.boundingBox())!.y;
      await page.getByTestId('finish-older').click();
      await expect(region.locator('.mar-busy-indicator')).toHaveCount(0);
      await expect(
        page.getByText(`earlier-${pageNumber}-2-item-23`, { exact: true })
      ).toBeAttached();
      await expect(retained).toBeInViewport();
      await expect.poll(async () => (await retained.boundingBox())!.y).toBeCloseTo(before, 0);
      await expect(page.getByTestId('following')).toHaveText('false');
    }
    await wheelToTop(page);
    await expect(page.getByText('earlier-3-0-item-0', { exact: true })).toBeInViewport();
    const { keys, peak } = await readTimeline(region);
    expect(peak).toBeLessThan(80);
    expect(keys).toEqual([
      ...[3, 2, 1].flatMap((page) =>
        Array.from(
          { length: 72 },
          (_, i) => `previous-session:earlier-${page}-${Math.floor(i / 24)}-item-${i % 24}`
        )
      ),
      ...[0, 1, 2].map((i) => `previous-session:current-message-${i}-0`)
    ]);
  });
}

test('Older page becomes renderable when it arrives during initial progressive rendering', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll=1&prepend-history=1&timeline-history=1&rendering-history=1`
  );
  const snapshot = await page.locator('.conversation-scroll').evaluate(async (element) => {
    (document.querySelector('[data-testid="load-timeline-history"]') as HTMLButtonElement).click();
    await Promise.resolve();
    const count = () => element.querySelectorAll('.conversation-item').length;
    const before = count();
    element.scrollTop = 0;
    const anchor = element.querySelector('.conversation-item')!;
    const anchorTop = anchor.getBoundingClientRect().top;
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -160, bubbles: true }));
    (document.querySelector('[data-testid="finish-older"]') as HTMLButtonElement).click();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return {
      before,
      anchorShift: anchor.getBoundingClientRect().top - anchorTop,
      total: count(),
      busy: element.querySelector('.conversation-history-control')?.getAttribute('aria-busy')
    };
  });
  expect(snapshot.before).toBeGreaterThan(0);
  expect(snapshot.before).toBeLessThan(600);
  expect(snapshot.busy).toBe('false');
  expect(snapshot.total).toBeLessThan(80);
  expect(snapshot.anchorShift).toBeCloseTo(0, 0);
  const region = page.locator('.conversation-scroll');
  await wheelToTop(page);
  await expect(page.getByText('earlier-1-0-item-0', { exact: true })).toBeInViewport();
  const { keys, peak } = await readTimeline(region);
  expect(peak).toBeLessThan(80);
  expect(keys.filter((key) => key.includes(':earlier-1-'))).toHaveLength(72);
  expect(keys).toHaveLength(672);
});

for (const width of [1280, 390]) {
  test(`Top-boundary history preserves the viewport without chaining at ${width}px`, async ({
    browser
  }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&prepend-history=1`);
      const region = page.locator('.conversation-scroll');
      const anchor = region.locator('.history');
      const requests = page.getByTestId('older-requests');
      const before = await region.evaluate((element) => {
        element.scrollTop = 0;
        const y = element.querySelector('.history')!.getBoundingClientRect().y;
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -160, bubbles: true }));
        return y;
      });
      await expect(requests).toHaveText('1');
      await expect(region.locator('.mar-busy-indicator')).toHaveCount(1);
      expect((await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
      await page.getByTestId('finish-older').click();
      await expect(region.locator('.mar-busy-indicator')).toHaveCount(0);
      await expect.poll(async () => (await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
      await expect(page.getByTestId('earlier-1-0')).not.toBeInViewport();
      await expect(region.locator('.prepended-page')).toHaveCount(3);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      );
      await expect(requests).toHaveText('1');
      await region.focus();
      await region.press('Home');
      await expect(requests).toHaveText('2');
      const previousPage = page.getByTestId('earlier-1-0');
      const nextBefore = (await previousPage.boundingBox())!.y;
      await page.getByTestId('finish-older').click();
      await expect
        .poll(async () => (await previousPage.boundingBox())!.y)
        .toBeCloseTo(nextBefore, 0);
      await expect(page.getByTestId('earlier-2-0')).not.toBeInViewport();
      await expect(region.locator('.prepended-page')).toHaveCount(6);
    } finally {
      await context.close();
    }
  });
}

for (const width of [1280, 390]) {
  test(`Top-boundary history keeps its reading anchor throughout progressive mounting at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll=1&prepend-history=1&progressive-history=1`
    );
    const region = page.locator('.conversation-scroll');
    await region.focus();
    await page.keyboard.press('Home');
    await expect(page.getByTestId('older-requests')).toHaveText('1');
    const anchor = region.locator('.history');
    const before = (await anchor.boundingBox())!.y;
    const offsets = await page.getByTestId('finish-older').evaluate(async (button) => {
      const history = document.querySelector('.history')!;
      const positions: number[] = [];
      (button as HTMLButtonElement).click();
      for (let frame = 0; frame < 12; frame++) {
        await new Promise(requestAnimationFrame);
        positions.push(history.getBoundingClientRect().y);
      }
      return positions;
    });
    await expect(page.getByText('earlier-1-0-item-0', { exact: true })).toHaveCount(1);
    for (const offset of offsets) expect(offset).toBeCloseTo(before, 0);
    await expect.poll(async () => (await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
    await expect(page.getByTestId('older-requests')).toHaveText('1');
  });
}

test('History retry and exhaustion preserve the viewport and keyboard focus', async ({ page }) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll=1&prepend-history=1&exhaust-history=1`
  );
  const region = page.locator('.conversation-scroll');
  await region.focus();
  await region.press('Home');
  await expect(page.getByTestId('older-requests')).toHaveText('1');
  const anchor = region.locator('.history');
  const before = (await anchor.boundingBox())!.y;
  await page.getByTestId('fail-older').click();
  const retry = region.getByRole('button', { name: 'Failed to load. Retry' });
  await expect(retry).toBeVisible();
  expect((await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
  await retry.focus();
  await retry.press('Enter');
  await expect(page.getByTestId('older-requests')).toHaveText('2');
  expect((await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
  await page.getByTestId('finish-older').evaluate((button: HTMLButtonElement) => button.click());
  await expect(region.locator('.conversation-history-control')).toHaveCount(0);
  await expect.poll(async () => (await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
  await expect(region).toBeFocused();
  await expect(region.locator('.prepended-page')).toHaveCount(3);
  await expect(page.getByTestId('older-requests')).toHaveText('2');
});

for (const nativeAnchoring of [true, false]) {
  test(`Exhausted cursor recovery preserves the reading viewport with native anchoring ${nativeAnchoring}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll=1&prepend-history=1&recover-exhausted=1&exhaust-history=1`
    );
    if (!nativeAnchoring)
      await page.addStyleTag({
        content: '.conversation-scroll { overflow-anchor: none !important; }'
      });
    const region = page.locator('.conversation-scroll');
    await region.focus();
    await region.press('Home');
    await expect(page.getByTestId('older-requests')).toHaveText('1');
    await page.getByTestId('fail-older').click();
    await expect(page.getByTestId('older-requests')).toHaveText('2');
    await region.evaluate((element) => {
      element.scrollTop = 300;
      element.dispatchEvent(new Event('scroll'));
    });
    const anchor = region.locator('.history');
    const before = (await anchor.boundingBox())!.y;
    await page.getByTestId('finish-older').click();
    await expect(region.locator('.conversation-history-control')).toHaveCount(0);
    await expect.poll(async () => (await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
    await expect(page.getByTestId('older-requests')).toHaveText('2');
  });
}

for (const { nearBottom, trailingGrowth } of [
  { nearBottom: false, trailingGrowth: 0 },
  { nearBottom: true, trailingGrowth: 0 },
  { nearBottom: true, trailingGrowth: 5 }
]) {
  test(`Native anchoring preserves the reading viewport and intent when content above expands: near-bottom=${nearBottom}, trailing-growth=${trailingGrowth}`, async ({
    page
  }) => {
    test.skip(
      !(await page.evaluate(() => CSS.supports('overflow-anchor', 'auto'))),
      'This engine does not support native scroll anchoring.'
    );
    await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&no-older=1`);
    await page.addStyleTag({
      content: '.history { height: auto !important; display: block !important; }'
    });
    const region = page.locator('.conversation-scroll');
    await region.evaluate((element, nearBottom) => {
      const history = element.querySelector<HTMLElement>('.history')!;
      history.style.display = 'block';
      history.innerHTML = Array.from(
        { length: 20 },
        (_, index) =>
          `<p data-reading-row="${index}" style="height:200px;margin:0">Existing message ${index}</p>`
      ).join('');
      element.scrollTop = nearBottom ? element.scrollHeight - element.clientHeight - 20 : 420;
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }));
      element.dispatchEvent(new Event('scroll'));
    }, nearBottom);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const anchor = page.locator(`[data-reading-row="${nearBottom ? 19 : 3}"]`);
    await expect(anchor).toBeInViewport();
    const before = (await anchor.boundingBox())!.y;
    await page.locator('.history').evaluate((history, trailingGrowth) => {
      const expanded = document.createElement('div');
      expanded.style.height = '200px';
      expanded.textContent = 'Expanded content above the reading viewport';
      history.prepend(expanded);
      if (trailingGrowth > 0) {
        const trailing = document.createElement('div');
        trailing.style.height = `${trailingGrowth}px`;
        history.append(trailing);
      }
    }, trailingGrowth);
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    await expect.poll(async () => (await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
    await expect(page.getByTestId('following')).toHaveText('false');
    await region.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight;
      element.dispatchEvent(new Event('scroll'));
    });
    await expect(page.getByTestId('following')).toHaveText('true');
  });
}

for (const nativeAnchoring of [true, false]) {
  test(`Appending below does not consume later downward reading: native anchoring ${nativeAnchoring}`, async ({
    page
  }) => {
    await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&no-older=1`);
    if (!nativeAnchoring)
      await page.addStyleTag({
        content: '.conversation-scroll { overflow-anchor: none !important; }'
      });
    const region = page.locator('.conversation-scroll');
    await expect(page.getByTestId('following')).toHaveText('true');
    await region.dispatchEvent('wheel', { deltaY: -1 });
    await expect(page.getByTestId('following')).toHaveText('false');
    const before = await region.evaluate((element) => element.scrollTop);
    await page.locator('.history').evaluate((history) => {
      const appended = document.createElement('div');
      appended.style.height = '240px';
      appended.textContent = 'A later message below the reading viewport';
      history.after(appended);
    });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    await expect.poll(() => region.evaluate((element) => element.scrollTop)).toBeCloseTo(before, 0);
    await expect(page.getByTestId('following')).toHaveText('false');
    await region.focus();
    await region.press('End');
    await expect(page.getByTestId('following')).toHaveText('true');
  });
}

test('Bottom following survives content shrink and subsequent growth', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1`);
  const region = page.locator('.conversation-scroll');
  await expect(page.getByTestId('following')).toHaveText('true');
  await page.getByTestId('shrink-content').click();
  await expect.poll(() => region.evaluate((element) => element.scrollHeight)).toBeLessThan(1000);
  await expect(page.getByTestId('following')).toHaveText('true');
  await page.getByTestId('grow-content').click();
  await expect.poll(() => region.evaluate((element) => element.scrollHeight)).toBeGreaterThan(1000);
  await expect
    .poll(() =>
      region.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)
    )
    .toBeLessThanOrEqual(1);
  await expect(page.getByTestId('following')).toHaveText('true');
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`Jump to latest scrolls the conversation with motion preference ${reducedMotion}`, async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&no-older=1`);
    const region = page.locator('.conversation-scroll');
    await expect
      .poll(() => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThanOrEqual(1);
    await region.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }));
    const latest = page.getByRole('button', { name: 'Jump to latest' });
    await expect(latest).toBeVisible();
    await expect
      .poll(() => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeGreaterThan(500);
    const { before, bottom, immediate, intermediate } = await latest.evaluate(async (button) => {
      const scroller = button.parentElement!.querySelector<HTMLElement>('.conversation-scroll')!;
      const before = scroller.scrollTop;
      const bottom = scroller.scrollHeight - scroller.clientHeight;
      // Embedded content does not opt an ordinary conversation into virtual jumps.
      const child = document.createElement('span');
      child.dataset.windowed = 'true';
      scroller.querySelector('.conversation-scroll-content')!.append(child);
      (button as HTMLButtonElement).click();
      const immediate = scroller.scrollTop;
      let intermediate = false;
      for (let frame = 0; frame < 60 && scroller.scrollTop < bottom - 1; frame++) {
        await new Promise(requestAnimationFrame);
        if (scroller.scrollTop > before + 1 && scroller.scrollTop < bottom - 1) {
          intermediate = true;
          document.querySelector<HTMLButtonElement>('[data-testid="grow-content"]')!.click();
          break;
        }
      }
      return { before, bottom, immediate, intermediate };
    });
    expect(bottom - before).toBeGreaterThan(500);
    expect(intermediate).toBe(reducedMotion === 'no-preference');
    if (reducedMotion === 'no-preference') expect(immediate).toBe(before);
    if (reducedMotion === 'reduce') expect(immediate).toBeCloseTo(bottom, 0);
    else
      await expect
        .poll(() => region.evaluate((el) => el.scrollHeight - el.clientHeight))
        .toBeGreaterThan(bottom);
    await expect
      .poll(() => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThanOrEqual(1);
    await expect(page.getByTestId('following')).toHaveText('true');
    await expect(latest).toHaveCount(0);
  });
}

for (const growth of [false, true]) {
  test(`An interrupted Jump to latest respects manual scrolling: growth=${growth}`, async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&no-older=1`);
    const region = page.locator('.conversation-scroll');
    await expect.poll(() => region.evaluate((el) => el.scrollTop)).toBeGreaterThan(3000);
    await region.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }));
    await page.getByRole('button', { name: 'Jump to latest' }).click();
    const interruptedAt = await region.evaluate(async (el, growth) => {
      for (let frame = 0; frame < 60 && el.scrollTop === 0; frame++)
        await new Promise(requestAnimationFrame);
      const inMotion = el.scrollTop > 0 && el.scrollTop < el.scrollHeight - el.clientHeight;
      if (!inMotion) return null;
      el.addEventListener('scrollend', () => el.setAttribute('data-scroll-ended', 'true'), {
        once: true
      });
      if (growth)
        document.querySelector<HTMLButtonElement>('[data-testid="grow-content"]')!.click();
      el.scrollTo({ top: 120, behavior: 'instant' });
      return el.scrollTop;
    }, growth);
    expect(interruptedAt).toBe(120);
    await expect(region).toHaveAttribute('data-scroll-ended', 'true');
    await expect(page.getByTestId('following')).toHaveText('false');
    await region.evaluate((el) =>
      el.scrollTo({ top: el.scrollHeight - el.clientHeight - 15, behavior: 'instant' })
    );
    await expect
      .poll(() => region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeCloseTo(15, 0);
    await expect(page.getByTestId('following')).toHaveText('false');
    await region.evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
    await expect(page.getByTestId('following')).toHaveText('true');
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toHaveCount(0);
  });
}
test('Wheel gestures on a complete short conversation neither leave following nor show Jump to latest', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&underflow=1&no-older=1`);
  const region = page.locator('.conversation-scroll');
  await page.getByTestId('finish-initial').click();
  expect(await region.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  await region.hover();
  for (const delta of [-180, 180]) {
    await region.evaluate((el) => {
      el.removeAttribute('data-wheel-seen');
      el.addEventListener('wheel', () => el.setAttribute('data-wheel-seen', 'true'), {
        once: true
      });
    });
    await page.mouse.wheel(0, delta);
    await expect(region).toHaveAttribute('data-wheel-seen', 'true');
    await expect(page.getByTestId('following')).toHaveText('true');
    await expect(page.getByRole('button', { name: 'Jump to latest' })).toHaveCount(0);
  }
  await expect(page.getByTestId('older-requests')).toHaveText('0');
});

test('Near-bottom geometry does not override upward intent while earlier history is loading', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll=1&prepend-history=1&small-overflow=1`
  );
  const region = page.locator('.conversation-scroll');
  await expect(page.getByTestId('older-requests')).toHaveText('1');
  await region.evaluate((element) => {
    const history = element.querySelector<HTMLElement>('.history')!;
    history.style.height = `${Number.parseFloat(history.style.height) + 20 - (element.scrollHeight - element.clientHeight)}px`;
    element.scrollTop = 20;
    element.dispatchEvent(new Event('scroll'));
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -160, bubbles: true }));
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll'));
  });
  await expect.poll(() => region.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(page.getByTestId('following')).toHaveText('false');
  const anchor = region.locator('.history');
  const before = (await anchor.boundingBox())!.y;
  await page.getByTestId('finish-older').click();
  await expect.poll(async () => (await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
  await expect(page.getByTestId('older-requests')).toHaveText('1');
});

test('Automatic history backfill preserves the latest message before a manual top-boundary load', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll=1&prepend-history=1&underflow=1`
  );
  const region = page.locator('.conversation-scroll');
  const requests = page.getByTestId('older-requests');
  await page.getByTestId('finish-initial').click();
  await expect(requests).toHaveText('1');
  await page.getByTestId('finish-older').click();
  await expect(region.getByText('Latest cached message')).toBeInViewport();
  await region.focus();
  await region.press('Home');
  await expect(requests).toHaveText('2');
  const anchor = page.getByTestId('earlier-1-0');
  const before = (await anchor.boundingBox())!.y;
  await page.getByTestId('finish-older').click();
  await expect.poll(async () => (await anchor.boundingBox())!.y).toBeCloseTo(before, 0);
  await expect(requests).toHaveText('2');
});

test('History arriving after the reader leaves the top preserves their reading position', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&prepend-history=1`);
  const region = page.locator('.conversation-scroll');
  await region.focus();
  await region.press('Home');
  await expect(page.getByTestId('older-requests')).toHaveText('1');
  await region.evaluate((element) => {
    element.scrollTop = 700;
  });
  await page.getByTestId('finish-older').click();
  await expect(region.locator('.mar-busy-indicator')).toHaveCount(0);
  expect(await region.evaluate((element) => element.scrollTop)).toBeGreaterThan(1800);
  await expect(page.getByTestId('earlier-1-0')).not.toBeInViewport();
});

for (const width of [1280, 390]) {
  test(`Underfilled initial history loads one extra page without chaining at ${width}px`, async ({
    browser
  }) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&underflow=1`);
      const requests = page.getByTestId('older-requests');
      const scroll = page.locator('.conversation-scroll');
      await expect(requests).toHaveText('0');
      await page.getByTestId('finish-initial').click();
      await expect(requests).toHaveText('1');
      expect(await scroll.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
      await page.getByTestId('finish-older').click();
      await page.getByTestId('grow-content').click();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await expect(requests).toHaveText('1');
      await page.getByTestId('next-context').click();
      await expect(requests).toHaveText('1');
      await page.getByTestId('finish-initial').click();
      await expect(requests).toHaveText('2');
      await page.getByTestId('fail-older').click();
      await expect(page.getByRole('button', { name: 'Failed to load. Retry' })).toBeVisible();
      await expect(requests).toHaveText('2');
      await page.getByRole('button', { name: 'Failed to load. Retry' }).click();
      await expect(page.locator('.conversation-history-control')).toHaveText('');
      await expect(page.locator('.conversation-history-control .mar-busy-indicator')).toHaveCount(
        1
      );
      await expect(requests).toHaveText('3');
      await page.getByTestId('finish-older').click();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await expect(requests).toHaveText('3');
    } finally {
      await context.close();
    }
  });
}

for (const width of [1280, 390]) {
  test(`Visible earlier-history controls trigger one backfill with seven pixels of overflow at ${width}px`, async ({
    browser
  }) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&small-overflow=1`);
      const region = page.locator('.conversation-scroll');
      const requests = page.getByTestId('older-requests');
      await expect(requests).toHaveText('1');
      await page.getByTestId('finish-older').click();
      await expect(page.locator('.conversation-history-control')).toBeInViewport();
      await expect(page.locator('.conversation-history-control')).toHaveText('');
      await expect(page.getByRole('button', { name: 'Load earlier messages' })).toHaveCount(0);
      expect(await region.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(7);
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await expect(requests).toHaveText('1');
    } finally {
      await context.close();
    }
  });
}

for (const input of ['wheel', 'touch', 'keyboard']) {
  test(`Short history remains loadable through ${input} after its one automatic backfill`, async ({
    browser
  }) => {
    const mobile = input === 'touch';
    const context = await browser.newContext({
      viewport: { width: mobile ? 390 : 1280, height: 900 },
      isMobile: mobile,
      hasTouch: mobile
    });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&underflow=1`);
      const requests = page.getByTestId('older-requests');
      const region = page.locator('.conversation-scroll');
      await page.getByTestId('finish-initial').click();
      await expect(requests).toHaveText('1');
      await page.getByTestId('finish-older').click();
      expect(await region.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
      await expect(region.locator('button.conversation-load-older')).toHaveCount(0);
      const scrollUp = async () => {
        if (input === 'keyboard') {
          await region.focus();
          await region.press('PageUp');
        } else if (input === 'touch') {
          await region.evaluate((element) => {
            const touch = (clientY: number) =>
              new Touch({ identifier: 1, target: element, clientY });
            element.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(100)] }));
            element.dispatchEvent(new TouchEvent('touchmove', { touches: [touch(200)] }));
          });
        } else {
          await region.hover();
          await page.mouse.wheel(0, -100);
        }
      };
      await scrollUp();
      await expect(requests).toHaveText('2');
      await expect(page.getByRole('button', { name: 'Jump to latest' })).toHaveCount(0);
      await expect(region.locator('.conversation-history-control')).toHaveText('');
      await expect(region.locator('.conversation-history-control .mar-busy-indicator')).toHaveCount(
        1
      );
      await scrollUp();
      await expect(requests).toHaveText('2');
    } finally {
      await context.close();
    }
  });
}

test('Modified Page keys do not interrupt following or request older messages', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&underflow=1`);
  const requests = page.getByTestId('older-requests');
  await page.getByTestId('finish-initial').click();
  await expect(requests).toHaveText('1');
  await page.getByTestId('finish-older').click();
  await page.getByText('Latest cached message', { exact: true }).click();
  for (const key of ['Shift', 'Control+PageUp', 'Control+PageDown', 'Alt+PageUp', 'Alt+PageDown']) {
    await test.step(`${key} does not start reading the conversation`, async () => {
      await page.keyboard.press(key);
      await expect(page.getByTestId('following')).toHaveText('true');
      await expect(requests).toHaveText('1');
    });
  }
  await page.keyboard.press('PageUp');
  await expect(page.getByTestId('following')).toHaveText('false');
  await expect(requests).toHaveText('2');
});

for (const theme of ['daylight', 'dark']) {
  test(`Conversation shows keyboard focus without outlining pointer focus in ${theme}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll=1&underflow=1&theme=${theme}`
    );
    const scroll = page.locator('.conversation-scroll');
    const before = page.getByTestId('shrink-content');
    const requests = page.getByTestId('older-requests');
    await page.getByTestId('finish-initial').click();
    await expect(requests).toHaveText('1');
    await page.getByTestId('finish-older').click();
    await page.getByText('Latest cached message', { exact: true }).click();
    await expect(scroll).toBeFocused();
    await expect(scroll).toHaveCSS('outline-style', 'none');

    await page.keyboard.press('PageUp');
    await expect(page.getByTestId('following')).toHaveText('false');
    await expect(requests).toHaveText('2');
    await expect(scroll).toHaveCSS('outline-style', 'solid');

    await expect(page.getByRole('button', { name: 'Jump to latest' })).toHaveCount(0);
    await page.getByTestId('grow-content').click();
    await page.getByTestId('grow-content').click();
    await expect
      .poll(() => scroll.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(0);
    await before.focus();
    await page.keyboard.press('Tab');
    await expect(scroll).toBeFocused();
    await expect(scroll).toHaveCSS('outline-style', 'solid');

    const latest = page.getByRole('button', { name: 'Jump to latest' });
    await page.keyboard.press('Tab');
    await expect(latest).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(scroll).toBeFocused();
    await expect(scroll).toHaveCSS('outline-style', 'solid');

    await page.getByText('Latest cached message', { exact: true }).click();
    await expect(scroll).toBeFocused();
    await expect(scroll).toHaveCSS('outline-style', 'none');
  });
}

test('Scrollbar gutter clicks wait for upward movement before loading earlier history', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1&small-overflow=1`);
  const requests = page.getByTestId('older-requests');
  await expect(requests).toHaveText('1');
  await page.getByTestId('finish-older').click();
  const scroll = page.locator('.conversation-scroll');
  await expect.poll(() => scroll.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(7);
  await scroll.evaluate((element) => {
    const { right, top } = element.getBoundingClientRect();
    Object.defineProperty(element, 'offsetWidth', {
      configurable: true,
      value: element.clientWidth + 16
    });
    element.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerType: 'mouse',
        clientX: right - 8,
        clientY: top + 20
      })
    );
    Reflect.deleteProperty(element, 'offsetWidth');
  });
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(requests).toHaveText('1');
  await scroll.evaluate((element) =>
    element.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        buttons: 1,
        clientY: element.getBoundingClientRect().top + 10
      })
    )
  );
  await expect(requests).toHaveText('2');
  await scroll.hover();
  await page.mouse.wheel(0, -100);
  await expect(requests).toHaveText('2');
});

test('Retrying initial history keeps focus and shows one ring without action text', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll=1&underflow=1&initial-failed=1&no-older=1`
  );
  await page.getByTestId('finish-initial').click();
  const retry = page.locator('button.conversation-reload');
  await expect(retry).toHaveText('Failed to load. Retry');
  await expect(retry).toHaveAttribute('aria-description', /history-request-1/);
  await retry.hover();
  await expect(page.getByRole('tooltip')).toContainText('SESSION_HISTORY_INITIAL_FAILED');
  await retry.click();
  await expect(retry).toBeFocused();
  await expect(retry).toHaveText('');
  await expect(retry.locator('.mar-busy-indicator')).toHaveCount(1);
  await expect(page.locator('.conversation-loading-initial')).toHaveCount(0);
  await retry.press('Enter');
  await expect(page.getByTestId('initial-requests')).toHaveText('1');
  await page.getByTestId('finish-initial').evaluate((button: HTMLButtonElement) => button.click());
  await expect(retry).toHaveCount(0);
  await expect(page.locator('.conversation-scroll')).toBeFocused();
  await expect(page.locator('.conversation-history-start')).toHaveCount(0);
});

for (const condition of ['no-older', 'initial-failed']) {
  test(`Underfilled initial history does not request a page when ${condition}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll=1&underflow=1&${condition}=1`
    );
    await page.getByTestId('finish-initial').click();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expect(page.getByTestId('older-requests')).toHaveText('0');
  });
}

for (const width of [1280, 390]) {
  test(`Cached conversation restoration follows layout changes and preserves manual reading at ${width}px`, async ({
    browser
  }) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1`);
      const region = page.locator('.conversation-scroll');
      await page.getByTestId('restore-cache').click();
      await expect(page.getByTestId('positioning')).toHaveText('false');
      await expect(page.getByTestId('opened')).toHaveText('false');
      await expect(page.getByTestId('loading')).toHaveText('false');
      await expect(page.getByTestId('following')).toHaveText('true');
      await expect
        .poll(() => region.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
        .toBeLessThan(2);
      await expect(page.getByText('Latest cached message')).toBeInViewport();
      await expect(page.getByTestId('older-requests')).toHaveText('0');

      await region.hover();
      const bottomTop = await region.evaluate((element) => element.scrollTop);
      await page.mouse.wheel(0, -300);
      await expect(page.getByTestId('following')).toHaveText('false');
      await expect
        .poll(() => region.evaluate((element) => element.scrollTop))
        .toBeCloseTo(bottomTop - 300, 0);
      const readingTop = await region.evaluate((el) => el.scrollTop);
      await page.getByTestId('grow-content').click();
      await page.getByTestId('finish-watch').click();
      await expect(page.getByTestId('opened')).toHaveText('true');
      await expect(page.getByTestId('loading')).toHaveText('false');
      await expect(page.getByTestId('following')).toHaveText('false');
      expect(await region.evaluate((el) => el.scrollTop)).toBe(readingTop);
      await page.getByRole('button', { name: 'Jump to latest' }).click();
      await expect(page.getByTestId('following')).toHaveText('true');
      await expect
        .poll(() => region.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
        .toBeLessThan(2);
    } finally {
      await context.close();
    }
  });
}

test('Conversation padding clicks and drags preserve bottom following', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}conversation-style.html?cached-scroll=1`);
    const region = page.locator('.conversation-scroll');
    await page.getByTestId('restore-cache').click();
    await expect(page.getByTestId('positioning')).toHaveText('false');
    await expect(page.getByTestId('following')).toHaveText('true');
    await region.click({ position: { x: 2, y: 100 } });
    await expect(page.getByTestId('following')).toHaveText('true');
    const bounds = (await region.boundingBox())!;
    await page.mouse.move(bounds.x + 2, bounds.y + 200);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 2, bounds.y + 100, { steps: 4 });
    await page.mouse.up();
    await expect(page.getByTestId('following')).toHaveText('true');
    await page.getByTestId('grow-content').click();
    await expect
      .poll(() => region.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
      .toBeLessThan(2);
  } finally {
    await context.close();
  }
});

for (const { width, input, phase } of [
  { width: 1280, input: 'wheel', phase: 'before' },
  { width: 1280, input: 'wheel', phase: 'during' },
  { width: 390, input: 'touch', phase: 'before' },
  { width: 390, input: 'touch', phase: 'during' },
  { width: 1280, input: 'keyboard', phase: 'during' },
  { width: 1280, input: 'pointer', phase: 'during' },
  { width: 1280, input: 'overlay', phase: 'during' }
]) {
  test(`Cached calibration respects ${input} reading intent ${phase} positioning`, async ({
    browser
  }) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      const page = await context.newPage();
      await page.goto(
        `${fixture.url}conversation-style.html?cached-scroll=1&interrupt=${phase}&input=${input}`
      );
      const region = page.locator('.conversation-scroll');
      await page.getByTestId('restore-cache').click();
      await expect(page.getByTestId('guarded-interruption')).toHaveText('true');
      await expect(page.getByTestId('positioning')).toHaveText('false');
      await expect(page.getByTestId('following')).toHaveText('false');
      await page.getByTestId('finish-watch').click();
      await expect(page.getByTestId('opened')).toHaveText('true');
      await expect.poll(() => region.evaluate((el) => el.scrollTop)).toBe(500);
      await page.getByTestId('grow-content').click();
      await expect(page.getByTestId('following')).toHaveText('false');
      expect(await region.evaluate((el) => el.scrollTop)).toBe(500);
      await page.getByRole('button', { name: 'Jump to latest' }).click();
      await expect(page.getByTestId('following')).toHaveText('true');
      await expect
        .poll(() => region.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
        .toBeLessThan(2);
    } finally {
      await context.close();
    }
  });
}

for (const theme of ['daylight', 'dark']) {
  test(`Read groups expand individual files lazily and preserve raw call details in ${theme}`, async ({
    browser
  }, testInfo) => {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        isMobile: width < 768,
        hasTouch: width < 768
      });
      try {
        const page = await context.newPage();
        await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&read-files=1`);
        await page.locator('.conversation-timeline .process-heading').click();
        const group = page.locator('[data-tool-presentation="READ"].conversation-record-group');
        const heading = group.locator(':scope > summary');
        const rows = group.locator(':scope > details');
        await expect(heading).toContainText('5 files');
        await expect(heading).not.toContainText('calls');
        await expect(rows).toHaveCount(0);
        await heading.click();
        await expect(rows).toHaveCount(6);
        const paths = await rows.evaluateAll((elements) =>
          elements.map((element) => element.getAttribute('data-read-path'))
        );
        expect(paths.slice(0, 3)).toEqual(['src/a.ts', 'test/a.ts', 'C:\\src\\b.ts']);
        expect(paths[3]).toContain('long-file-name-');
        expect(paths.slice(4)).toEqual(['src/a.ts', null]);
        await expect(group.locator('.conversation-record-detail')).toHaveCount(0);
        await expect(group).not.toContainText('more files');
        const first = rows.nth(0);
        await first.locator(':scope > summary').click();
        await expect(first.locator('.mar-conversation-detail-text')).toContainText(
          'Original batch ranges: offset 2, limit 8'
        );
        await expect(first.locator('.mar-conversation-detail-text')).toContainText(
          'Original batch output'
        );
        await expect(rows.nth(1).locator('.mar-conversation-detail-text')).toHaveCount(0);
        await rows.nth(1).locator(':scope > summary').click();
        await expect(rows.nth(1).locator('.mar-conversation-detail-text')).toContainText(
          'Original batch output'
        );
        await rows.nth(1).locator(':scope > summary').click();
        await expect(rows.nth(1).locator('.mar-conversation-detail-text')).toHaveCount(0);
        await expect(rows.nth(4).locator(':scope > summary')).toContainText('Failed');
        await rows.nth(5).locator(':scope > summary').click();
        await expect(rows.nth(5).locator('.mar-conversation-detail-text')).toContainText(
          'Original pathless read failure'
        );
        await page.getByTestId('append-read-file').click();
        await expect(heading).toContainText('6 files');
        await expect(rows).toHaveCount(7);
        await expect(first).toHaveAttribute('open', '');
        await expect(first.locator('.mar-conversation-detail-text')).toContainText(
          'Original batch output'
        );
        await page.getByTestId('read-files-chinese').click();
        await expect(heading).toContainText('读取文件');
        await expect(heading).toContainText('6 个文件');
        await expect(first.locator(':scope > summary')).toContainText('src/a.ts');
        const layout = await rows
          .nth(3)
          .locator(':scope > summary')
          .evaluate((element) => {
            const title = element.querySelector('.conversation-tool-preview')!;
            const status = element.querySelector('.conversation-record-meta')!;
            return {
              titleRight: title.getBoundingClientRect().right,
              statusLeft: status.getBoundingClientRect().left,
              scrollWidth: document.documentElement.scrollWidth,
              width: innerWidth
            };
          });
        expect(layout.titleRight).toBeLessThanOrEqual(layout.statusLeft + 1);
        expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width);
        await heading.click();
        await expect(rows).toHaveCount(0);
        await heading.click();
        await expect(rows).toHaveCount(7);
        await expect(group.locator(':scope > details[open]')).toHaveCount(0);
        await expect(group.locator('.mar-conversation-detail-text')).toHaveCount(0);
        await first.locator(':scope > summary').click();
        await expect(first.locator('.mar-conversation-detail-text')).toContainText(
          'Original batch output'
        );
        await expect(first.locator('.mar-conversation-detail-text')).toBeVisible();
        await expect
          .poll(() =>
            group.evaluate(
              (element) =>
                element
                  .getAnimations({ subtree: true })
                  .filter((animation) => animation.playState === 'running').length
            )
          )
          .toBe(0);
        await group.screenshot({ path: testInfo.outputPath(`read-files-${width}.png`) });
      } finally {
        await context.close();
      }
    }
  });
}

test('Process headings reveal content without a redundant status tooltip', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-style.html?reasoning-preview=1`);
  const process = page.locator('[data-process-id="preview-process"]');
  const heading = process.locator('.process-heading');
  await expect(heading).toHaveAttribute('aria-expanded', 'true');
  await page.clock.install();
  await heading.hover();
  await page.clock.runFor(500);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await expect(heading).not.toHaveAttribute('aria-describedby');
  await heading.click();
  await expect(heading).toHaveAttribute('aria-expanded', 'false');
  await heading.click();
  await expect(heading).toHaveAttribute('aria-expanded', 'true');
  const reasoning = process.locator('.reasoning-group').first();
  await reasoning.locator('summary').click();
  await expect(reasoning.locator('p')).toContainText('Full thinking detail');
});

for (const theme of ['daylight', 'dark']) {
  test(`Jump to latest uses neutral floating feedback in ${theme}`, async ({
    browser
  }, testInfo) => {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        isMobile: width < 768,
        hasTouch: width < 768
      });
      try {
        const page = await context.newPage();
        await page.goto(`${fixture.url}visual-alignment.html?session-performance=1&theme=${theme}`);
        await page.getByTestId('leave-latest').click();
        const latest = page.getByRole('button', { name: 'Jump to latest' });
        await expect(latest).toBeVisible();
        const status = page.locator('.conversation-status');
        await expect(status).toHaveClass(/\bhas-latest\b/);
        await expect(latest).toHaveClass(/\bmar-ui-button--circle\b/);
        await expect(latest).toHaveText('');
        await latest.scrollIntoViewIfNeeded();
        const tokens = await latest.evaluate((element) => {
          const icon = element
            .querySelector('[data-mar-icon="to-bottom"]')!
            .getBoundingClientRect();
          const button = element.getBoundingClientRect();
          const probe = document.createElement('span');
          element.append(probe);
          const color = (token: string) => {
            probe.style.color = `var(${token})`;
            return getComputedStyle(probe).color;
          };
          const result = {
            text: color('--mar-text-secondary'),
            activeText: color('--mar-text-primary'),
            background: color('--mar-control-bg-color-overlay'),
            hover: color('--mar-fill-row-hover'),
            pressed: color('--mar-fill-selection'),
            border: color('--mar-border-default'),
            focus: color('--mar-control-focus'),
            width: button.width,
            height: button.height,
            offsetX: icon.x + icon.width / 2 - button.x - button.width / 2,
            offsetY: icon.y + icon.height / 2 - button.y - button.height / 2
          };
          probe.remove();
          return result;
        });
        expect(tokens.width).toBe(tokens.height);
        expect(tokens.width).toBeGreaterThanOrEqual(32);
        expect(Math.abs(tokens.offsetX)).toBeLessThan(1);
        expect(Math.abs(tokens.offsetY)).toBeLessThan(1);
        await page.mouse.move(0, 0);
        await expect(latest).toHaveCSS('color', tokens.text);
        await expect(latest).toHaveCSS('background-color', tokens.background);
        await expect(latest).toHaveCSS('border-top-color', tokens.border);
        await page.locator('.conversation-scroll-region').screenshot({
          path: testInfo.outputPath(`latest-normal-${width}.png`)
        });
        await latest.hover();
        const canHover = await page.evaluate(() => matchMedia('(hover: hover)').matches);
        await expect(latest).toHaveCSS('color', canHover ? tokens.activeText : tokens.text);
        await expect(latest).toHaveCSS(
          'background-color',
          canHover ? tokens.hover : tokens.background
        );
        await page.locator('.conversation-scroll-region').screenshot({
          path: testInfo.outputPath(`latest-hover-${width}.png`)
        });
        await page.mouse.move(0, 0);
        await latest.focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await expect(latest).toBeFocused();
        await expect(latest).toHaveCSS('outline-style', 'solid');
        await expect(latest).toHaveCSS('outline-color', tokens.focus);
        await page.locator('.conversation-scroll-region').screenshot({
          path: testInfo.outputPath(`latest-focus-${width}.png`)
        });
        await latest.hover();
        await page.mouse.down();
        await expect(latest).toHaveCSS('background-color', tokens.pressed);
        await page.mouse.up();
        await expect(latest).toHaveCount(0);
        await expect(status).not.toHaveClass(/\bhas-latest\b/);
      } finally {
        await context.close();
      }
    }
  });

  test(`Reasoning previews share normalized content and native ellipsis in ${theme}`, async ({
    page
  }, testInfo) => {
    const thinkingPreview = `Inspecting ../workspace ${'workspace '.repeat(20)}https://example.com/search?q=one,two&next=2 changes`;
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(
        `${fixture.url}conversation-style.html?theme=${theme}&reasoning-preview=1&reply-spacing=1`
      );
      const process = page.locator('[data-process-id="preview-process"]');
      const preview = process.locator('.process-summary');
      const heading = process.locator('.process-heading');
      const reply = page.locator('.assistant_message .agent-markdown');
      await expect(preview).toHaveText(thinkingPreview);
      await expect(heading).toHaveAttribute('aria-expanded', 'true');
      await expect(reply).toContainText('I identified the files to review.');
      const bodyStyle = await reply.evaluate((element) => {
        const { color, fontSize } = getComputedStyle(element);
        return { color, fontSize };
      });
      const secondaryColor = await process
        .locator('.reasoning-group strong')
        .evaluate((element) => getComputedStyle(element).color);
      await expect(preview).toHaveCSS('font-size', bodyStyle.fontSize);
      await expect(preview).toHaveCSS('color', bodyStyle.color);
      await expect(preview).toHaveCSS('font-weight', '500');
      await expect(preview).toHaveCSS('margin-bottom', '6px');
      await expect(process.locator('.process-activity')).toHaveCSS('color', bodyStyle.color);
      const duration = process.locator('.process-duration');
      await expect(duration).toHaveCSS('font-size', bodyStyle.fontSize);
      await expect(duration).toHaveCSS('color', secondaryColor);
      const gap = await preview.evaluate(
        (element) =>
          element.getBoundingClientRect().top -
          element.closest('.conversation-turn')!.previousElementSibling!.getBoundingClientRect()
            .bottom
      );
      expect(gap).toBeCloseTo(8, 1);
      await expect(process.locator('.process-content')).toHaveCSS('row-gap', '4px');
      const previewBox = (await preview.boundingBox())!;
      const replyBox = (await reply.boundingBox())!;
      expect(previewBox.x).toBeCloseTo(replyBox.x, 1);
      await heading.click();
      await expect(heading).toHaveAttribute('aria-expanded', 'false');
      await expect(preview).toHaveText(thinkingPreview);
      await heading.click();
      const thinking = process.locator('.reasoning-group').first();
      const subtitle = thinking.locator('.reasoning-subtitle');
      await expect(subtitle).toHaveCount(0);
      const checkEllipsis = async (element: typeof preview) => {
        await expect(element).toHaveCSS('text-overflow', 'ellipsis');
        await expect(element).toHaveCSS('white-space', 'nowrap');
        expect(await element.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      };
      await checkEllipsis(preview);
      await page.screenshot({
        path: testInfo.outputPath(`reasoning-preview-${width}.png`),
        animations: 'disabled'
      });
      await thinking.locator('summary').click();
      await expect(thinking.locator('p')).toContainText('Full thinking detail');
      await expect(thinking.locator('p')).toContainText('Second thinking line');
      await expect(subtitle).toHaveCount(0);
      await page.getByTestId('publish-reasoning-summary').click();
      await expect(preview).toHaveText('Public summary');
      await expect(process.locator('.reasoning-group')).toHaveCount(1);
      await expect(thinking.locator('details')).toHaveAttribute('open', '');
      await expect(thinking.locator('p')).toContainText('Full thinking detail');
      await expect(thinking.locator('p')).toContainText('Full summary detail');
      await thinking.locator('summary').click();
      await expect(subtitle).toHaveCount(0);
      await heading.click();
      await expect(heading).toHaveAttribute('aria-expanded', 'false');
      await expect(preview).toHaveText('Public summary');
      await expect(process.locator('.reasoning-group')).toHaveCount(0);
      await heading.click();
      await page.getByTestId('finish-reasoning-process').click();
      await expect(heading).toHaveAttribute('aria-expanded', 'true');
      await expect(heading.locator('.process-activity-label')).toHaveText('Completed');
      await expect(heading.locator('.process-activity-label')).toHaveCSS('font-weight', '400');
      await expect(preview).toHaveCount(0);
      await expect(process.locator('.reasoning-subtitle')).toHaveText('Public summary');
      const summaryReply = page.getByText('Finished reviewing files.', { exact: true });
      await expect(summaryReply).toBeVisible();
      await expect(
        page.locator('[data-process-id="follow-up-process"] .process-heading')
      ).toBeVisible();
      // Firefox can report fractional rounding noise when subtracting viewport coordinates.
      const expectedGaps = { before: expect.closeTo(8, 3), after: expect.closeTo(8, 3) };
      const replyGaps = () =>
        summaryReply.evaluate((element) => {
          const block = element.closest('.conversation-turn')!;
          return {
            before:
              element.closest('article')!.getBoundingClientRect().top -
              block.previousElementSibling!.getBoundingClientRect().bottom,
            after:
              block
                .nextElementSibling!.querySelector('.process-heading-row')!
                .getBoundingClientRect().top - block.getBoundingClientRect().bottom
          };
        });
      await expect.poll(replyGaps).toEqual(expectedGaps);
      await heading.click();
      await expect(heading).toHaveAttribute('aria-expanded', 'false');
      await expect(preview).toHaveCount(0);
      await expect.poll(replyGaps).toEqual(expectedGaps);
      const spacing = await page.locator('.conversation-run-duration').evaluate((footer) => {
        const block = footer.parentElement!;
        const reply = block.previousElementSibling!.querySelector('article')!;
        const question = reply.parentElement!.previousElementSibling!;
        const bubble = question.querySelector('article')!.getBoundingClientRect();
        const actions = reply
          .querySelector('.conversation-message-actions')!
          .getBoundingClientRect();
        const body = reply.querySelector('.agent-markdown')!.getBoundingClientRect();
        const duration = footer.getBoundingClientRect();
        return {
          withoutFooter:
            bubble.top - question.previousElementSibling!.getBoundingClientRect().bottom,
          sameTurn: reply.getBoundingClientRect().top - bubble.bottom,
          actions: actions.top - body.bottom,
          duration: duration.top - actions.bottom,
          indent: duration.left - body.left,
          next:
            block.nextElementSibling!.querySelector('article')!.getBoundingClientRect().top -
            duration.bottom
        };
      });
      expect(spacing).toEqual({
        withoutFooter: 12,
        sameTurn: expect.closeTo(8, 3),
        actions: 4,
        duration: 0,
        indent: 0,
        next: 12
      });
      await page
        .locator('.conversation-timeline')
        .evaluate((timeline) => timeline.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.locator('.conversation-timeline').screenshot({
        path: testInfo.outputPath(`reply-spacing-${width}.png`),
        animations: 'disabled'
      });
      await heading.click();
      await expect(preview).toHaveCount(0);
      const completedSummary = process.locator('.reasoning-group').last();
      await completedSummary.locator('summary').click();
      await expect(completedSummary.locator('p')).toContainText('Full summary detail');

      // A completed process restores the folded preview with native truncation.
      await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&reasoning-preview=1`);
      await page.getByTestId('finish-reasoning-process').click();
      await expect(heading).toHaveAttribute('aria-expanded', 'false');
      await heading.click();
      await expect(subtitle).toHaveText(thinkingPreview);
      await checkEllipsis(subtitle);
    }
  });
}

test('Initial layout and cached synchronization preserve complete process facts without mounting details', async ({
  browser
}, testInfo) => {
  for (const width of [1280, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}conversation-style.html?loading-lifecycle=1`);
      await page.clock.install();
      await page.clock.pauseAt(new Date());
      await page.getByTestId('load-lifecycle-history').click();
      const timeline = page.locator('.conversation-timeline');
      const process = page.locator('[data-process-id="loading-process-initial-session"]');
      await expect(timeline).toBeHidden();
      await expect(timeline).toHaveAttribute('inert', '');
      await expect(process.locator('.process-heading')).not.toContainText('Partial history');
      const duration = await process.locator('.process-duration').textContent();
      await page.clock.runFor(100);
      await expect(page.getByTestId('rendered-version')).toHaveText('1');
      await expect(timeline).toBeHidden();
      await page.getByTestId('finish-lifecycle-initial').click();
      await page.clock.runFor(1_500);
      await expect(timeline).toBeVisible();
      await expect(process.locator('.process-duration')).toHaveText(duration!);
      await expect(process.locator('.process-heading')).not.toContainText('Partial history');
      await expect(timeline.locator('.process-summary')).toHaveCount(0);
      await page.getByTestId('switch-cached-history').click();
      const cached = page.locator('[data-process-id="loading-process-cached-session"]');
      await expect(timeline).toBeVisible();
      await expect(cached.locator('.process-heading')).not.toContainText('Partial history');
      await expect(timeline.locator('.process-summary')).toHaveCount(0);
      await page.clock.runFor(1_500);
      await page.getByTestId('synchronize-history').click();
      await expect(cached.locator('.process-summary')).toHaveText('Current public progress');
      expect(
        await cached
          .locator('.process-summary')
          .evaluate((el) => el.getAnimations().map((a) => a.id))
      ).not.toContain('mar-process-text');
      await expect(cached.locator('.command-group')).toHaveCount(1);
      await expect(cached.locator('.command-group > details > summary')).toContainText('64');
      await expect(cached.locator('.conversation-command-detail')).toHaveCount(0);
      expect(await timeline.locator('*').count()).toBeLessThan(160);
      await cached.screenshot({
        path: testInfo.outputPath(`cached-process-${width}.png`),
        animations: 'disabled'
      });
      await page.getByTestId('omit-process-start').click();
      await expect(cached.locator('.process-heading')).toContainText('Partial history');
    } finally {
      await context.close();
    }
  }
});

test('Cached session changes retain the progressive DOM budget', async ({ page }) => {
  await page.goto(`${fixture.url}conversation-style.html?reasoning-stress=1`);
  await page.getByTestId('load-stress-history').click();
  const processes = page.locator('[data-process-id^="stress-process-"]');
  await expect(processes).toHaveCount(80);
  const initialCount = await page.getByTestId('switch-stress-session').evaluate(async (button) => {
    (button as HTMLButtonElement).click();
    await Promise.resolve();
    await Promise.resolve();
    return document.querySelectorAll('[data-process-id^="stress-process-"]').length;
  });
  expect(initialCount).toBeGreaterThan(0);
  // Session changes must retain the 40-record first-frame cap rather than mount all 80.
  expect(initialCount).toBeLessThanOrEqual(40);
  await expect(processes).toHaveCount(80);
  await expect(page.locator('.reasoning-group')).toHaveCount(0);
  expect(await page.locator('.conversation-timeline *').count()).toBeLessThan(1_500);
  await page.getByTestId('toggle-cached-stress-timeline').click();
  await expect(processes).toHaveCount(0);
  await page.getByTestId('toggle-cached-stress-timeline').click();
  await expect(processes).toHaveCount(80);
  await expect(page.locator('.reasoning-group')).toHaveCount(0);
});

test('Long reasoning history stays responsive through progressive rendering and remounts', async ({
  page
}, testInfo) => {
  await page.goto(`${fixture.url}conversation-style.html?reasoning-stress=1`);
  await expect(page.getByTestId('load-stress-history')).toBeVisible();
  await page.evaluate(() => {
    const gaps: number[] = [];
    let previous = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      gaps.push(now - previous);
      previous = now;
    }, 10);
    Object.assign(window, { freezeProbe: { gaps, stop: () => clearInterval(timer) } });
  });
  const processes = page.locator('[data-process-id^="stress-process-"]');
  for (let iteration = 0; iteration < 3; iteration++) {
    await page.getByTestId('load-stress-history').click();
    await expect(processes).toHaveCount(80);
    const firstProcess = processes.first();
    await expect(page.locator('.process-summary')).toHaveCount(0);
    await expect(processes.first().locator('.process-heading')).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    await firstProcess.locator('.process-heading').click();
    const longPreview = firstProcess.locator('.reasoning-subtitle');
    await expect(longPreview).toHaveText(`${'.'.repeat(64 * 1024)}x`);
    await expect(firstProcess.locator('.process-summary')).toHaveCount(0);
    await page.getByTestId('toggle-stress-timeline').click();
    await expect(processes).toHaveCount(0);
    await page.getByTestId('toggle-stress-timeline').click();
    await expect(processes).toHaveCount(80);
  }
  const gaps = await page.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const probe = (window as unknown as { freezeProbe: { gaps: number[]; stop(): void } })
      .freezeProbe;
    probe.stop();
    return probe.gaps;
  });
  await testInfo.attach('main-thread-gaps', {
    body: JSON.stringify(gaps),
    contentType: 'application/json'
  });
  await testInfo.attach('progressive-render-metrics', {
    body: JSON.stringify({
      maximumEventLoopGapMs: Math.max(...gaps),
      processCount: await processes.count(),
      timelineDomNodes: await page.locator('.conversation-timeline *').count(),
      mountedReasoningDetails: await page.locator('.reasoning-group').count()
    }),
    contentType: 'application/json'
  });
  expect(gaps.length).toBeGreaterThan(0);
  // Catch multi-second stalls with ample allowance for shared CI hosts.
  expect(Math.max(...gaps)).toBeLessThan(1000);
});

test('Touch conversation details open title actions and reveal unavailable change reasons', async ({
  browser
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}conversation-style.html?touch-details=1`);
    const hint = page.locator('[role="tooltip"]:visible');
    await page.locator('.conversation-title-button').tap();
    const copySession = page.getByRole('menuitem', { name: 'Copy session ID' });
    await expect(copySession).toBeVisible();
    await page.locator('.conversation-title-button').tap();
    await expect(copySession).not.toBeVisible();
    await expect(page.locator('.conversation-header .mar-session-activity')).toHaveCount(0);
    await page.getByText('File changes', { exact: true }).tap();
    await expect(page.locator('.conversation-file-change-note')).toBeVisible();
    // Reading starts after expansion; scrolling during the height animation dismisses hints.
    await expect
      .poll(() =>
        page
          .locator('.conversation-file-change-details')
          .evaluate(
            (details) =>
              details.getAnimations().filter((animation) => animation.playState === 'running')
                .length
          )
      )
      .toBe(0);
    await page.locator('.conversation-file-change-note').tap();
    await expect(hint).toHaveText('Line differences are unavailable for non-text files');
    await expect(hint).toHaveCount(1);
  } finally {
    await context.close();
  }
});

function freezeFirstDisclosureFrame(element: Element) {
  const animate = element.animate.bind(element);
  element.animate = (...args) => {
    const animation = animate(...args);
    animation.pause();
    animation.currentTime = 0;
    return animation;
  };
}

for (const theme of ['daylight', 'dark']) {
  test(`Reasoning group keeps its painted hover corners on the first expansion frame in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&reasoning-preview=1`);
    const summary = page.locator('.reasoning-group > details > summary').first();
    const group = summary.locator('..');
    await summary.hover();
    const hover = await summary.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(hover).not.toBe('rgba(0, 0, 0, 0)');
    await group.evaluate(freezeFirstDisclosureFrame);

    async function captureCorners() {
      const box = (await summary.boundingBox())!;
      const y = Math.ceil(box.y);
      return Promise.all(
        [Math.ceil(box.x), Math.floor(box.x + box.width) - 10].map((x) =>
          page.screenshot({ clip: { x, y, width: 10, height: 8 } })
        )
      );
    }

    const before = await captureCorners();
    await summary.click();
    await expect.poll(() => group.evaluate((element) => element.getAnimations().length)).toBe(1);
    await expect(summary).toHaveCSS('background-color', hover);
    await summary.screenshot({ path: testInfo.outputPath('reasoning-group-first-frame.png') });
    const during = await captureCorners();
    expect(during[0]!.equals(before[0]!), 'left hover corner').toBe(true);
    expect(during[1]!.equals(before[1]!), 'right hover corner').toBe(true);
    await group.evaluate((element) => element.getAnimations()[0]!.finish());
    await expect.poll(() => group.evaluate((element) => element.getAnimations().length)).toBe(0);
    await expect(group.locator('.mar-conversation-detail-text')).toContainText(
      'Second thinking line'
    );
  });
}

test('Standalone detail scroll height follows the expansion rather than its hidden content', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(`${fixture.url}conversation-style.html?detail-surfaces=1`);
  const timeline = page.locator('.conversation-timeline');
  const details = timeline.locator('[data-entry-key$=":fallback-detail"] > details');
  await details.evaluate(freezeFirstDisclosureFrame);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await timeline.evaluate((element) => {
    Object.assign(element.style, { maxHeight: '150px', overflowY: 'auto' });
    element.scrollTop = element.scrollHeight;
  });
  const scrollHeight = () => timeline.evaluate((element) => element.scrollHeight);
  const collapsed = await scrollHeight();
  await details.locator(':scope > summary').click();
  await expect.poll(() => details.evaluate((element) => element.getAnimations().length)).toBe(1);
  expect(await scrollHeight()).toBe(collapsed);
  const setProgress = (progress: number) =>
    details.evaluate((element, ratio) => {
      const animation = element.getAnimations()[0]!;
      animation.currentTime = Number(animation.effect!.getComputedTiming().duration) * ratio;
    }, progress);
  await setProgress(0.5);
  const intermediate = await scrollHeight();
  expect(intermediate).toBeGreaterThan(collapsed);
  await details.evaluate((element) => element.getAnimations()[0]!.finish());
  await expect.poll(scrollHeight).toBeGreaterThan(intermediate);
});

test('Reasoning disclosure stays native where its body cannot be animated', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (property: string, value?: string) =>
      value === undefined
        ? property !== 'selector(::details-content)' && supports(property)
        : supports(property, value);
  });
  await page.goto(`${fixture.url}conversation-style.html?reasoning-preview=1`);
  const details = page.locator('.reasoning-group > details').first();
  const summary = details.locator(':scope > summary');
  await details.evaluate(freezeFirstDisclosureFrame);

  await summary.press('Enter');
  await expect(details).toHaveAttribute('open', '');
  await expect(details.locator('.mar-conversation-detail-text')).toContainText(
    'Second thinking line'
  );
  expect(await details.evaluate((element) => element.getAnimations().length)).toBe(0);
  await summary.press('Space');
  await expect(details).not.toHaveAttribute('open');
  await expect(details.locator('.mar-conversation-detail-body')).toHaveCount(0);
});

test('Read group keeps its rounded hover and focus ring during expansion', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // Settle the outer process before enabling motion for the nested disclosure under test.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}conversation-style.html?theme=dark&group-spacing=1`);
  await page.locator('[data-process-id="spacing-process"] .process-heading').click();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const summary = page.locator('.conversation-record-group > summary').filter({ hasText: /^Read/ });
  await summary.hover();
  await expect(summary).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const hovered = await summary.evaluate((element) => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, radius: style.borderRadius };
  });
  const group = summary.locator('..');

  await summary.click();
  await expect(group).toHaveAttribute('open', '');
  await expect(summary).not.toHaveCSS('outline-style', 'solid');
  await expect(summary).toHaveCSS('background-color', hovered.background);
  await expect(summary).toHaveCSS('border-radius', hovered.radius);
  await expect.poll(() => group.evaluate((element) => element.getAnimations().length)).toBe(0);
  await summary.click();
  await expect(group).not.toHaveAttribute('open');

  await summary.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(summary).toBeFocused();
  await group.evaluate(freezeFirstDisclosureFrame);
  await summary.press('Enter');
  await expect.poll(() => group.evaluate((element) => element.getAnimations().length)).toBe(1);
  await summary.hover();
  const childSummary = group.locator(':scope > details > summary').first();
  const childReceivesPointer = () =>
    childSummary.evaluate((element) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return hit !== null && element.contains(hit);
    });
  expect(await childReceivesPointer()).toBe(false);
  await expect(summary).toHaveCSS('background-color', hovered.background);
  await expect(summary).toHaveCSS('border-radius', hovered.radius);
  await expect(summary).toHaveCSS('outline-style', 'solid');
  await expect(summary).toHaveCSS('outline-width', '2px');
  await expect(summary).toHaveCSS('outline-offset', '-2px');
  await summary.screenshot({ path: testInfo.outputPath('read-group-during-expansion.png') });
  await group.evaluate((element) => element.getAnimations()[0]?.finish());
  await childSummary.scrollIntoViewIfNeeded();
  await expect.poll(childReceivesPointer).toBe(true);
});

for (const theme of ['daylight', 'dark']) {
  test(`Expanded command details expose the complete command in ${theme}`, async ({
    browser
  }, testInfo) => {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
        isMobile: width < 768,
        hasTouch: width < 768
      });
      try {
        const page = await context.newPage();
        await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&group-spacing=1`);
        await page.locator('[data-process-id="spacing-process"] .process-heading').click();
        const group = page.locator('.conversation-item.command-group > details');
        const groupHeading = group.locator(':scope > summary');
        const count = groupHeading.locator('.conversation-group-meta');
        await expect(count).toHaveText('3 calls');
        await expect(count).toHaveCSS(
          'color',
          await groupHeading
            .locator('.conversation-record-icon')
            .evaluate((element) => getComputedStyle(element).color)
        );
        await groupHeading.click();
        const command = group.locator(':scope > details').first();
        const heading = command.locator(':scope > summary');
        const preview = heading.locator('.conversation-command-preview');
        const fullCommand = await preview.textContent();
        expect(fullCommand).toContain('Full command tail');
        expect(await preview.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
          true
        );
        await expect(heading.locator('.conversation-command-status')).toHaveText('Failed');
        await expect(heading.locator('.conversation-step-duration')).toHaveText('Duration 3s');
        const statusSize = await heading
          .locator('.conversation-command-status')
          .evaluate((element) => getComputedStyle(element).fontSize);
        await expect(count).toHaveCSS('font-size', statusSize);
        await expect(heading.locator('.conversation-step-duration')).toHaveCSS(
          'font-size',
          statusSize
        );
        const statusLayout = await heading.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const preview = element
            .querySelector('.conversation-command-preview')!
            .getBoundingClientRect();
          const meta = element.querySelector('.conversation-command-meta')!;
          const status = meta
            .querySelector('.conversation-command-status')!
            .getBoundingClientRect();
          const duration = meta
            .querySelector('.conversation-step-duration')!
            .getBoundingClientRect();
          return {
            separate: preview.right <= status.left && status.right <= duration.left,
            fits: duration.right <= bounds.right && meta.scrollWidth <= meta.clientWidth
          };
        });
        expect(statusLayout).toEqual({ separate: true, fits: true });
        const headingHeight = await heading.evaluate(
          (element) => element.getBoundingClientRect().height
        );
        await expect(command.getByRole('region', { name: 'Output' })).toHaveCount(0);
        await heading.click();
        const detail = command.getByRole('region', { name: 'Output' });
        await expect(detail).toBeVisible();
        expect(await detail.textContent()).toContain(fullCommand);
        await expect(detail).toContainText('Review output');
        expect(
          await heading.evaluate((element) => element.getBoundingClientRect().height)
        ).toBeCloseTo(headingHeight, 1);
        expect(await detail.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
          true
        );
        await expect
          .poll(() =>
            detail.evaluate((element) => {
              const body = element.getBoundingClientRect();
              return ['.conversation-command-detail', '.conversation-record-group'].every(
                (selector) => {
                  const parent = element.closest(selector)!.getBoundingClientRect();
                  return body.top >= parent.top - 1 && body.bottom <= parent.bottom + 1;
                }
              );
            })
          )
          .toBe(true);
        await detail.evaluate((element) => element.scrollIntoView({ block: 'start' }));
        await detail.screenshot({ path: testInfo.outputPath(`full-command-${width}.png`) });
        await heading.click();
        await expect(detail).toHaveCount(0);
        const withoutOutput = group.locator(':scope > details').nth(1);
        const activity = withoutOutput.locator('.conversation-command-preview');
        await expect(activity).toHaveText('核对 Web 文案');
        await expect(activity).toHaveCSS(
          'font-family',
          await groupHeading.evaluate((el) => getComputedStyle(el).fontFamily)
        );
        await withoutOutput.locator(':scope > summary').click();
        await expect(withoutOutput.locator('pre').first()).toHaveCSS(
          'font-family',
          await preview.evaluate((el) => getComputedStyle(el).fontFamily)
        );
        await expect(withoutOutput.getByRole('region', { name: 'Output' })).toContainText(
          'echo review-1'
        );
      } finally {
        await context.close();
      }
    }
  });

  test(`Grouped conversation rows keep consistent compact spacing in ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&group-spacing=1`);
      await page.locator('[data-process-id="spacing-process"] .process-heading').click();
      const groups = page.locator('.conversation-record-group');
      await expect(groups).toHaveCount(4);
      const collaborationIcon = page.locator('.subagent-group summary > .conversation-record-icon');
      await expect(collaborationIcon).toHaveAttribute('data-mar-icon', 'agent-collaboration');
      await expect(collaborationIcon).toHaveAttribute('aria-hidden', 'true');
      // The overlapping back face only shows the eye that is not covered by the front face.
      await expect(collaborationIcon.locator('rect')).toHaveCount(1);
      await expect(collaborationIcon.locator('circle')).toHaveCount(3);
      await expect(page.locator('.subagent-group .conversation-group-meta')).toHaveText(
        '3 records'
      );
      const collaborationHeading = collaborationIcon.locator('..');
      await collaborationHeading.evaluate((element) =>
        element.scrollIntoView({ block: 'center', behavior: 'instant' })
      );
      await collaborationHeading.screenshot({
        animations: 'disabled',
        path: testInfo.outputPath(`agent-collaboration-${width}.png`)
      });
      for (const group of await groups.all()) {
        const heading = group.locator(':scope > summary');
        await heading.click();
        await expect(group.locator(':scope > details')).toHaveCount(3);
        const completed = group
          .locator(':scope > details > summary > .conversation-record-meta')
          .filter({ hasText: /^Completed$/ })
          .first();
        await expect(completed).toBeVisible();
        await expect(heading.locator('.conversation-group-meta')).toHaveCSS(
          'font-size',
          await completed.evaluate((element) => getComputedStyle(element).fontSize)
        );
        const spacing = await group.evaluate((element) => {
          const rows = Array.from(element.children);
          return rows.slice(1).map((row, index) => {
            const gap =
              row.getBoundingClientRect().top - rows[index]!.getBoundingClientRect().bottom;
            // Firefox can report a 4px gap as 4.000061px when subtracting viewport coordinates.
            return { margin: getComputedStyle(row).marginTop, gap: Number(gap.toFixed(3)) };
          });
        });
        for (const { margin, gap } of spacing) {
          expect(margin).toBe('4px');
          expect(gap).toBeGreaterThanOrEqual(0);
          expect(gap).toBeLessThanOrEqual(4);
          expect(gap).toBeCloseTo(spacing[0]!.gap, 1);
        }
        const child = group.locator(':scope > details').first();
        await child.locator(':scope > summary').click();
        await expect(child.locator('.mar-conversation-detail-body')).toBeVisible();
        await child.locator(':scope > summary').click();
        await expect(child.locator('.mar-conversation-detail-body')).toHaveCount(0);
      }
      await page.locator('.conversation-timeline').screenshot({
        path: testInfo.outputPath(`group-spacing-${width}.png`)
      });
    }
  });

  test(`Composer reconnection uses the conversation activity color in ${theme}`, async ({
    page
  }) => {
    await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&reconnecting`);
    await page.locator('html').evaluate((root) => {
      root.style.setProperty('--mar-conversation-activity-fg', '#ff00ff');
      root.style.setProperty('--mar-ui-text-secondary', '#777777');
      root.style.setProperty('--mar-ui-control-focus', '#888888');
    });
    const status = page.locator('.composer-working');
    const shell = page.locator('.composer-shell');
    const input = page.locator('.composer-input');
    await expect(status.getByRole('status')).toHaveText('Reconnecting');
    await expect(status).toHaveCSS('color', 'rgb(255, 0, 255)');
    await expect(status.locator('.composer-busy-indicator')).toHaveCSS('color', 'rgb(255, 0, 255)');
    await expect(page.locator('.process-activity-indicator')).toHaveCSS(
      'color',
      'rgb(255, 0, 255)'
    );
    await expect(status).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    expect(
      (await shell.boundingBox())!.y -
        (await status.boundingBox())!.y -
        (await status.boundingBox())!.height
    ).toBeGreaterThanOrEqual(6);
    const idleBorder = await shell.evaluate((element) => getComputedStyle(element).borderTopColor);
    await input.focus();
    await expect(shell).toHaveCSS('border-top-color', 'rgb(255, 0, 255)');
    await expect(shell).toHaveCSS('box-shadow', 'color(srgb 1 0 1 / 0.14) 0px 0px 0px 2px');
    await expect(status).toHaveCSS('border-top-width', '0px');
    await expect(status).toHaveCSS('color', 'rgb(255, 0, 255)');
    await input.blur();
    await expect(shell).toHaveCSS('border-top-color', idleBorder);
    await expect(shell).toHaveCSS('box-shadow', 'none');
    await expect(status).toHaveCSS('border-top-width', '0px');
  });

  test(`A stopping process keeps the conversation activity color in ${theme}`, async ({ page }) => {
    await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&process-stopping`);
    await page.locator('html').evaluate((root) => {
      root.style.setProperty('--mar-conversation-activity-fg', '#ff00ff');
      root.style.setProperty('--mar-ui-text-secondary', '#777777');
    });
    await expect(page.locator('.process-activity-label')).toHaveText('Stopping');
    await expect(page.locator('.process-activity-indicator')).toHaveCSS(
      'color',
      'rgb(255, 0, 255)'
    );
  });

  test(`Composer keeps toolbar and drop cues separate from editor focus in ${theme}`, async ({
    page
  }) => {
    await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&composer-focus`);
    await page.locator('html').evaluate((root) => {
      root.style.setProperty('--mar-conversation-activity-fg', '#ff00ff');
      root.style.setProperty('--mar-ui-control-focus', '#888888');
      root.style.setProperty('--mar-ui-border-default', '#444444');
      root.style.setProperty('--mar-ui-text-muted', '#999999');
    });
    const shell = page.locator('.composer-shell');
    const status = page.locator('.composer-working');
    const input = page.locator('.composer-input');
    const toolbar = page.getByRole('button', { name: 'Composer toolbar action' });

    await input.focus();
    await expect(shell).toHaveCSS('border-top-color', 'rgb(255, 0, 255)');
    await toolbar.focus();
    await expect(toolbar).toBeFocused();
    await expect(toolbar).toHaveCSS('outline-color', 'rgb(136, 136, 136)');
    await expect(shell).toHaveCSS('border-top-color', 'rgb(68, 68, 68)');
    await expect(shell).toHaveCSS('box-shadow', 'none');
    await expect(status).toHaveCSS('border-top-width', '0px');

    await shell.dispatchEvent('dragenter');
    await expect(shell).toHaveCSS('outline-style', 'dashed');
    const dropColor = theme === 'daylight' ? 'rgb(23, 78, 158)' : 'rgb(117, 183, 255)';
    await expect(shell).toHaveCSS('outline-color', dropColor);
    await expect(shell).toHaveCSS('border-top-color', 'rgb(153, 153, 153)');
    await expect(shell).toHaveCSS('box-shadow', 'none');
    await expect(status).toHaveCSS('border-top-width', '0px');
    await expect(status).toHaveCSS('color', 'rgb(255, 0, 255)');
    await input.focus();
    await expect(shell).toHaveCSS('outline-color', dropColor);
    await expect(shell).toHaveCSS('border-top-color', 'rgb(255, 0, 255)');
    await expect(shell).toHaveCSS('box-shadow', 'none');
    await expect(status).toHaveCSS('border-top-width', '0px');
    await shell.dispatchEvent('dragleave');
    await expect(input).toBeFocused();
    await expect(shell).toHaveCSS('border-top-color', 'rgb(255, 0, 255)');
  });

  test(`Read-only and synchronizing Composer keep the activity focus in ${theme}`, async ({
    page
  }) => {
    for (const mode of ['readonly', 'loading']) {
      await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&composer-${mode}`);
      await page.locator('html').evaluate((root) => {
        root.style.setProperty('--mar-conversation-activity-fg', '#ff00ff');
        root.style.setProperty('--mar-ui-control-focus', '#888888');
      });
      const shell = page.locator('.composer-shell');
      const status = page.locator('.composer-working');
      const input = page.locator('.composer-input');
      const idleBorder = await shell.evaluate(
        (element) => getComputedStyle(element).borderTopColor
      );
      await expect(input).toHaveAttribute('readonly', '');
      await expect(status.getByRole('status')).toHaveText(
        mode === 'loading' ? 'Synchronizing conversation' : 'Working'
      );
      await input.focus();
      await expect(input).toBeFocused();
      await expect(shell).toHaveCSS('border-top-color', 'rgb(255, 0, 255)');
      await expect(shell).toHaveCSS('box-shadow', 'color(srgb 1 0 1 / 0.14) 0px 0px 0px 2px');
      await expect(status).toHaveCSS('border-top-width', '0px');
      await expect(status).toHaveCSS('color', 'rgb(255, 0, 255)');
      await input.blur();
      await expect(shell).toHaveCSS('border-top-color', idleBorder);
      await expect(shell).toHaveCSS('box-shadow', 'none');
    }
  });

  test(`Idle Composer uses the activity color only while focused in ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}conversation-style.html?theme=${theme}&empty-layout`);
      const shell = page.locator('.composer-shell');
      const input = page.locator('.composer-input');
      await expect(input).toBeEditable();
      await expect(page.locator('.composer-working')).toHaveCount(0);
      const colors = await shell.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-conversation-activity-fg)';
        element.append(probe);
        const activity = getComputedStyle(probe).color;
        probe.remove();
        return { activity, idle: getComputedStyle(element).borderTopColor };
      });
      expect(colors.idle).not.toBe(colors.activity);
      await input.focus();
      await expect(shell).toHaveCSS('border-top-color', colors.activity);
      await page
        .locator('.composer')
        .screenshot({ path: testInfo.outputPath(`composer-focus-${width}.png`), caret: 'hide' });
      await input.blur();
      await expect(shell).toHaveCSS('border-top-color', colors.idle);
    }
  });

  test(`File change hover changes only the filename color in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${fixture.url}conversation-style.html?theme=${theme}`);
    await page.locator('.conversation-file-change-details > summary').click();
    const list = page.locator('.conversation-file-change-list');
    const row = list.locator('li').first();
    const button = row.locator('.conversation-file-change-button');
    const colors = await row.evaluate((element) => {
      const probe = document.createElement('span');
      element.append(probe);
      const color = (token: string) => {
        probe.style.color = `var(${token})`;
        return getComputedStyle(probe).color;
      };
      const values = {
        surface: getComputedStyle(element.closest('.mar-conversation-detail-body')!)
          .backgroundColor,
        primary: color('--mar-text-primary'),
        secondary: color('--mar-text-secondary'),
        muted: color('--mar-text-muted'),
        added: color('--mar-color-success-text'),
        deleted: color('--mar-color-danger-text')
      };
      probe.remove();
      return values;
    });
    const expectAppearance = async (nameColor: string) => {
      await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(row.locator('.conversation-file-change-name')).toHaveCSS('color', nameColor);
      await expect(row.locator('.conversation-file-change-path')).toHaveCSS('color', colors.muted);
      await expect(row.locator('.change-additions')).toHaveCSS('color', colors.added);
      await expect(row.locator('.change-deletions')).toHaveCSS('color', colors.deleted);
    };
    const contrastOnList = (color: string) =>
      contrast(resolvedColorToHex(color), resolvedColorToHex(colors.surface));
    expect(contrastOnList(colors.muted)).toBeGreaterThanOrEqual(4.5);
    expect(contrastOnList(colors.secondary)).toBeGreaterThan(contrastOnList(colors.muted));
    expect(contrastOnList(colors.primary)).toBeGreaterThan(contrastOnList(colors.secondary));
    await expectAppearance(colors.secondary);
    await list.screenshot({ path: testInfo.outputPath('file-change-default.png') });
    await button.hover();
    await expectAppearance(colors.primary);
    await list.screenshot({ path: testInfo.outputPath('file-change-hover.png') });
    await page.mouse.down();
    try {
      await expectAppearance(colors.primary);
    } finally {
      await page.mouse.move(0, 0);
      await page.mouse.up();
    }
    await row.locator('.conversation-file-change-stats').hover();
    await expectAppearance(colors.secondary);
    await button.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS('outline-style', 'solid');
    await expectAppearance(colors.secondary);
  });

  test(`Conversation metadata, status and Composer remain readable in ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`${fixture.url}conversation-style.html?theme=${theme}`);
      await expect(page.locator('.process-activity.is-active')).toBeVisible();
      const tokens = await page.locator('html').evaluate((root) => {
        const color = (token: string) => {
          const probe = document.createElement('span');
          probe.style.color = `var(${token})`;
          root.append(probe);
          const value = getComputedStyle(probe).color;
          probe.remove();
          return value;
        };
        return {
          primary: color('--mar-text-primary'),
          secondary: color('--mar-text-secondary'),
          activity: color('--mar-conversation-activity-fg'),
          utilityHover: color('--mar-action-hover-overlay'),
          canvas: color('--mar-conversation-canvas'),
          composerSurface: color(
            root.dataset.theme === 'daylight' ? '--mar-bg-panel' : '--mar-conversation-surface'
          )
        };
      });
      await expect(page.locator('.process-activity.is-active')).toHaveCSS('color', tokens.primary);
      await expect(page.locator('.process-activity.is-active')).toHaveCSS('font-weight', '400');
      const processIndicator = page.locator('.process-activity-indicator');
      await expect(processIndicator).toHaveCSS('color', tokens.activity);
      await expect(processIndicator).toHaveCSS('width', '10px');
      await expect(processIndicator).toHaveCSS('height', '10px');
      // Fractional borders snap to device pixels; keep the stroke visible and below 2px.
      const strokeWidth = await processIndicator.evaluate((element) =>
        parseFloat(getComputedStyle(element).borderTopWidth)
      );
      expect(strokeWidth).toBeGreaterThan(0);
      expect(strokeWidth).toBeLessThan(2);
      await expect(processIndicator).toHaveCSS('animation-duration', '1.2s');
      await expect(processIndicator).toHaveCSS('animation-name', 'mar-loading-ring-spin');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(processIndicator).toHaveCSS('animation-name', 'none');
      await page
        .locator('.process-heading')
        .filter({ has: processIndicator })
        .screenshot({ path: testInfo.outputPath(`process-running-${width}.png`) });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect(page.locator('.composer-busy-indicator')).toHaveCSS('width', '10px');
      await expect(page.locator('.composer-busy-indicator')).toHaveCSS('height', '10px');
      await expect(page.locator('.composer-busy-indicator')).toHaveCSS('color', tokens.activity);
      await expect(page.locator('.composer')).toHaveCSS('background-color', tokens.canvas);
      await expect(page.locator('.composer-shell')).toHaveCSS(
        'background-color',
        tokens.composerSurface
      );
      await expect(page.locator('.composer-shell')).toHaveCSS('border-top-width', '1px');
      await expect(page.locator('.composer textarea')).toHaveCSS('font-size', '14px');
      await expect(page.locator('.composer textarea')).toHaveCSS('color', tokens.primary);
      const placeholder = await page.locator('.composer textarea').evaluate((element) => {
        const style = getComputedStyle(element, '::placeholder');
        return { color: style.color, opacity: style.opacity };
      });
      expect(placeholder).toEqual({ color: tokens.secondary, opacity: '1' });
      await expect(page.locator('.task-list-heading > span')).toHaveCSS('color', tokens.secondary);
      const taskColors = await page
        .locator('.task-list-status')
        .evaluateAll((elements) => elements.map((element) => getComputedStyle(element).color));
      expect(new Set(taskColors).size).toBe(3);
      await expect(page.locator('.task-list-status')).toHaveText(['To-do', 'In progress', 'Done']);
      await expect(page.locator('.task-list-status--done')).toHaveCSS(
        'color',
        theme === 'daylight' ? 'rgb(0, 107, 52)' : 'rgb(113, 228, 154)'
      );
      await expect(page.locator('.task-list-status--in-progress')).toHaveCSS(
        'color',
        theme === 'daylight' ? 'rgb(133, 74, 0)' : 'rgb(248, 203, 114)'
      );
      if (width === 1280) {
        await page
          .locator('details.task-list')
          .screenshot({ path: testInfo.outputPath('task-list.png') });
      }
      await expect(page.locator('.conversation-item-heading > span').first()).toHaveCSS(
        'color',
        tokens.secondary
      );
      const files = page.locator('.conversation-file-change-details > summary');
      await expect(files.locator('.conversation-group-meta')).toContainText('2');
      const plan = page.locator(
        '.conversation-item.plan > details > summary > .conversation-record-meta'
      );
      await expect(plan).toBeVisible();
      await expect(plan).toContainText('2');
      const group = page.locator('.conversation-record-group').first();
      await group.locator(':scope > summary').click();
      const nested = group.locator(':scope > details > summary').first();
      const completed = nested.locator('.conversation-record-meta');
      await expect(completed).toHaveText('Completed');
      const statusSize = await completed.evaluate((element) => getComputedStyle(element).fontSize);
      for (const meta of [
        files.locator('.conversation-group-meta'),
        page.locator('.task-list-heading > .conversation-group-meta'),
        group.locator(':scope > summary > .conversation-group-meta'),
        plan
      ]) {
        await expect(meta).toHaveCSS('font-size', statusSize);
        const bounds = await meta.boundingBox();
        const heading = await meta.locator('..').boundingBox();
        expect(bounds!.x + bounds!.width).toBeGreaterThan(heading!.x + heading!.width - 24);
      }
      // Preserve breathing room and a bounded nesting increment, not a particular padding declaration.
      const spacing = await nested.evaluate((element) => {
        const style = getComputedStyle(element);
        return { top: parseFloat(style.paddingTop), right: parseFloat(style.paddingRight) };
      });
      expect(spacing.top).toBeGreaterThanOrEqual(2);
      expect(spacing.right).toBeGreaterThanOrEqual(8);
      expect((await nested.boundingBox())!.x - (await group.boundingBox())!.x).toBeLessThanOrEqual(
        16
      );
      const status = page.locator('.conversation-status');
      const latest = page.locator('.conversation-latest');
      await expect(latest).toBeVisible();
      expect((await status.boundingBox())!.y + (await status.boundingBox())!.height).toBeLessThan(
        (await latest.boundingBox())!.y
      );
      await page.getByTestId('toggle-following').click();
      await expect(latest).toHaveCount(0);
      await expect(status).toBeVisible();
      const header = page.locator('.conversation-header');
      const title = header.locator('.conversation-title-button');
      await expect(header).toHaveCSS('background-color', tokens.canvas);
      await expect(header).toHaveCSS('border-bottom-width', '0px');
      await expect(title).toHaveCSS('cursor', 'pointer');
      await expect(title).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await title.hover();
      await expect(title).toHaveCSS('color', tokens.primary);
      await expect(title).toHaveCSS('background-color', tokens.utilityHover);
      await title.click();
      await page.mouse.move(0, 0);
      await expect(title).toHaveAttribute('aria-expanded', 'true');
      await expect(title).toHaveCSS(
        'background-color',
        theme === 'daylight' ? 'rgba(0, 95, 214, 0.08)' : 'rgba(255, 255, 255, 0.1)'
      );
      await header.screenshot({ path: testInfo.outputPath(`title-expanded-${width}.png`) });
      await page.keyboard.press('Escape');
      await expect(title).toHaveAttribute('aria-expanded', 'false');
      await title.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(title).toBeFocused();
      await expect(title).toHaveCSS('outline-width', '2px');
      const messageAction = page.locator('.conversation-message-action').first();
      const messageIconSize = await messageAction.locator('svg').evaluate((element) => {
        const style = getComputedStyle(element);
        return { width: style.width, height: style.height };
      });
      await messageAction.hover();
      await expect(messageAction).toHaveCSS('width', width >= 768 ? '24px' : '36px');
      await expect(messageAction).toHaveCSS('height', width >= 768 ? '24px' : '36px');
      await expect(messageAction.locator('svg')).toHaveCSS('width', messageIconSize.width);
      await expect(messageAction.locator('svg')).toHaveCSS('height', messageIconSize.height);
      await expect(messageAction).toHaveCSS('background-color', tokens.utilityHover);
      await expect(messageAction).toHaveCSS('border-radius', width < 768 ? '8px' : '6px');
      await messageAction.locator('..').screenshot({
        path: testInfo.outputPath(`message-action-density-${theme}-${width}.png`)
      });
      await messageAction.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(messageAction).toBeFocused();
      await expect(messageAction).not.toHaveCSS('outline-style', 'none');
      await expect(messageAction).toHaveCSS('background-color', tokens.utilityHover);
      for (const control of [page.getByTestId('native-utility'), page.getByTestId('mar-utility')]) {
        await control.hover();
        await expect(control).toHaveCSS('background-color', tokens.utilityHover);
        await expect(control).toHaveCSS('color', tokens.primary);
        await control.focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await expect(control).toBeFocused();
        await expect(control).not.toHaveCSS('outline-style', 'none');
        await page.keyboard.down('Space');
        await expect(control).toHaveCSS('background-color', tokens.utilityHover);
        await page.keyboard.up('Space');
        await control.evaluate((element) => element.setAttribute('aria-expanded', 'true'));
        await page.mouse.move(0, 0);
        await control.evaluate((element) => element.blur());
        await expect(control).toHaveCSS('color', tokens.primary);
        await expect(control).toHaveCSS('background-color', tokens.utilityHover);
      }
      await expect(page.getByTestId('disabled-utility')).toBeDisabled();
      const treeToggle = page.locator('.workbench-tree-toggle');
      await expect(treeToggle).toHaveAttribute('aria-expanded', 'true');
      const notificationToggle = page.locator('.activity-center-trigger');
      const loads = page.getByTestId('notification-loads');
      await notificationToggle.click();
      await expect(loads).toHaveText('1');
      await expect(notificationToggle).toHaveAttribute('aria-expanded', 'true');
      await notificationToggle.click();
      await expect(notificationToggle).toHaveAttribute('aria-expanded', 'false');
      await page.getByRole('button', { name: 'Preview notification', exact: true }).click();
      await expect(page.locator('.activity-preview:visible')).toContainText('0.10.2');
      await expect(notificationToggle).toHaveAttribute('aria-expanded', 'false');
      await notificationToggle.click();
      await expect(loads).toHaveText('2');
      await notificationToggle.click();
      await notificationToggle.click();
      await expect(loads).toHaveText('3');
      for (const detail of await page
        .locator('.conversation-file-change-details, .conversation-record-group')
        .all()) {
        if (!(await detail.evaluate((element) => (element as HTMLDetailsElement).open)))
          await detail.locator(':scope > summary').click();
      }
      for (const marker of [
        '.task-list-status',
        '.conversation-file-change-status',
        '.conversation-error-code'
      ])
        await expect(page.locator(marker).first()).toHaveCSS('border-radius', '4px');
      for (const selector of ['.user-message', '.assistant-message', '.process'])
        await expect(page.locator('.mar-theme-preview').locator(selector)).toHaveCSS(
          'border-radius',
          width < 768 ? '16px' : '12px'
        );
      const userMessage = page.locator('.conversation-item.user_message');
      for (const property of ['background-color', 'border-top-color']) {
        const actual = await userMessage.evaluate(
          (element, name) => getComputedStyle(element).getPropertyValue(name),
          property
        );
        await expect(page.locator('.mar-theme-preview .user-message')).toHaveCSS(property, actual);
      }
      for (const [selector, edge, size] of [
        ['.task-list-items', 'border-top-width', '0px'],
        ['.task-list-items > li', 'border-bottom-width', '0px'],
        ['.conversation-record-group', 'border-left-width', '0px'],
        ['.conversation-record-group > .conversation-tool-detail', 'padding-top', '0px'],
        ['.conversation-record-group > .conversation-tool-detail', 'border-top-width', '0px'],
        ['.conversation-record-group > .conversation-command-detail', 'border-top-width', '0px']
      ] as const)
        await expect(page.locator(selector).first()).toHaveCSS(edge, size);
      const tool = page.locator('.conversation-record-group > .conversation-tool-detail').first();
      const toolHeading = await tool.locator(':scope > summary').boundingBox();
      const groupHeading = await tool.locator('..').locator(':scope > summary').boundingBox();
      expect(toolHeading!.x).toBeGreaterThan(groupHeading!.x);
      // Keep the disclosure from moving the button away from the pointer during hover checks.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      if (!(await tool.evaluate((element) => (element as HTMLDetailsElement).open)))
        await tool.locator(':scope > summary').click();
      const recordCopy = tool.locator('.tool-detail-copy').first();
      await recordCopy.hover();
      await expect(recordCopy).toHaveCSS('width', width >= 768 ? '24px' : '28px');
      await expect(recordCopy).toHaveCSS('height', width >= 768 ? '24px' : '28px');
      await expect(recordCopy).toHaveCSS('background-color', tokens.utilityHover);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await treeToggle.click();
      await expect(treeToggle).toHaveAttribute('aria-expanded', 'false');
      await treeToggle.click();
      await expect(treeToggle).toHaveAttribute('aria-expanded', 'true');
    }
  });
}

async function paletteColors(page: Page): Promise<Record<string, string>> {
  const { tokens, fieldFocus } = await page.locator('html').evaluate((root) => {
    const style = getComputedStyle(root);
    const tokens = Object.fromEntries(
      Array.from(style)
        .filter((key) => key.startsWith('--mar-'))
        .map((key) => [key, style.getPropertyValue(key).trim()])
    );
    const probe = root.ownerDocument.createElement('span');
    probe.style.color = 'var(--mar-input-border-focus)';
    root.ownerDocument.body.append(probe);
    const fieldFocus = getComputedStyle(probe).color;
    probe.remove();
    return { tokens, fieldFocus };
  });
  return { ...tokens, '--mar-input-border-focus': resolvedColorToHex(fieldFocus) };
}
function contrast(foreground: string, background: string) {
  const luminance = (hex: string) => {
    const channels = [1, 3, 5].map((offset) => {
      const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
  };
  const values = [luminance(foreground), luminance(background)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

test('uses the bright daylight palette with accessible interactive and text colors', async ({
  page
}) => {
  await page.goto(fixture.url + 'conversation-style.html?theme=daylight');
  const daylight = await paletteColors(page);
  expect(daylight['--mar-bg-page']).toBe('#f8fbff');
  expect(daylight['--mar-bg-panel']).toBe('#ffffff');
  expect(daylight).not.toHaveProperty('--mar-bg-tab-inactive');
  expect(daylight['--mar-border-default']).toBe('#b9cadf');
  expect(daylight['--mar-conversation-activity-fg']).toBe('#005fd6');
  expect(daylight).not.toHaveProperty('--mar-color-brand');
  expect(daylight['--mar-color-accent']).toBe('#00758a');
  expect(daylight['--mar-control-color-success']).toBe('#00843d');
  expect(daylight['--mar-text-primary']).toBe('#17243a');
  expect(daylight['--mar-text-secondary']).toBe('#43536b');
  expect(daylight['--mar-text-muted']).toBe('#52647c');
  expect(daylight['--mar-text-disabled']).toBe('#707070');
  expect(daylight).toMatchObject({
    '--mar-bg-chrome': '#f1f6fc',
    '--mar-border-subtle': '#d6e1ef',
    '--mar-conversation-process': '#f3f7fe',
    '--mar-conversation-code': '#f3f7fe',
    '--mar-control-bg-color-overlay': '#ffffff',
    '--mar-fill-row-hover': '#e8f1ff',
    '--mar-fill-selection': '#dce9ff',
    '--mar-control-primary-bg': '#0057db',
    '--mar-control-primary-fg': '#ffffff',
    '--mar-control-primary-hover': '#004cc3',
    '--mar-control-primary-active': '#0042aa',
    '--mar-input-border': daylight['--mar-border-default'],
    '--mar-control-focus': '#174e9e',
    '--mar-control-link-text': '#174e9e',
    '--mar-control-link-hover': '#0c274f'
  });

  for (const surface of [
    '--mar-bg-panel',
    '--mar-bg-page',
    '--mar-bg-chrome',
    '--mar-bg-subtle',
    '--mar-fill-row-hover',
    '--mar-fill-selection'
  ]) {
    for (const foreground of [
      '--mar-text-primary',
      '--mar-text-secondary',
      '--mar-text-muted',
      '--mar-control-link-text',
      '--mar-control-link-hover'
    ]) {
      expect(
        contrast(daylight[foreground]!, daylight[surface]!),
        `${foreground} on ${surface}`
      ).toBeGreaterThanOrEqual(4.5);
    }
    // Resting and hover outlines are intentionally quiet; the focus indicator must be distinct.
    for (const edge of ['--mar-input-border-focus', '--mar-control-focus']) {
      expect(
        contrast(daylight[edge]!, daylight[surface]!),
        `${edge} on ${surface}`
      ).toBeGreaterThanOrEqual(3);
    }
  }
  for (const background of [
    '--mar-control-primary-bg',
    '--mar-control-primary-hover',
    '--mar-control-primary-active'
  ]) {
    expect(
      contrast(daylight['--mar-control-primary-fg']!, daylight[background]!),
      background
    ).toBeGreaterThanOrEqual(4.5);
  }
  for (const [foreground, background] of [
    ['--mar-color-accent', '--mar-color-accent-bg'],
    ['--mar-color-success-text', '--mar-color-success-bg'],
    ['--mar-color-warning-text', '--mar-color-warning-bg'],
    ['--mar-color-danger-text', '--mar-color-danger-bg']
  ]) {
    expect(contrast(daylight[foreground!]!, daylight[background!]!)).toBeGreaterThanOrEqual(4.5);
  }
});
test('uses neutral near-black surfaces with clear text and distinct semantic feedback', async ({
  page
}) => {
  await page.goto(fixture.url + 'conversation-style.html?theme=dark');
  const dark = await paletteColors(page);
  expect(dark['--mar-bg-page']).toBe('#1a1a1a');
  expect(dark['--mar-bg-panel']).toBe('#1e1e1e');
  expect(dark['--mar-bg-chrome']).toBe('#1a1a1a');
  for (const [role, color] of Object.entries({
    canvas: '#161616',
    surface: '#252525',
    process: '#1a1a1a',
    border: '#383838',
    'process-border': '#2c2c2c',
    code: '#1e1e1e',
    'activity-fg': '#4da3ff'
  })) {
    expect(dark[`--mar-conversation-${role}`]).toBe(color);
  }
  expect(dark['--mar-control-bg-color-overlay']).toBe('#2b2b2b');
  expect(dark['--mar-fill-selection']).toBe('#373737');
  expect(dark['--mar-fill-row-hover']).toBe('#2e2e2e');
  expect(dark).not.toHaveProperty('--mar-color-brand');
  expect(dark).toMatchObject({
    '--mar-control-primary-bg': '#1789fc',
    '--mar-control-primary-fg': '#ffffff',
    '--mar-control-primary-hover': '#2f96ff',
    '--mar-control-primary-active': '#1782f8',
    '--mar-text-primary': '#eaeaea',
    '--mar-text-secondary': '#c2c2c2',
    '--mar-text-muted': '#a0a0a0',
    '--mar-control-color-success': '#35d56e',
    '--mar-color-success-text': '#71e49a',
    '--mar-color-success-bg': '#1a2b21',
    '--mar-control-color-warning': '#ffc14d',
    '--mar-color-warning-accent': '#ffc14d',
    '--mar-color-warning-text': '#f8cb72',
    '--mar-color-warning-bg': '#302619',
    '--mar-control-color-danger': '#ff626b',
    '--mar-color-danger-text': '#ff8087',
    '--mar-color-danger-bg': '#332024',
    '--mar-color-accent': '#59d5ea',
    '--mar-color-accent-bg': '#192b31'
  });
  for (const [token, color] of Object.entries(dark)) {
    if (
      !/^--mar-(?:bg-|fill-|border-|text-|table-|control-(?:fill|border)-|scrollbar-|shadow-|overlay-)/u.test(
        token
      )
    )
      continue;
    // Derived popup colors are verified on the rendered surface and options.
    if (token === '--mar-overlay-surface' || token === '--mar-overlay-row-hover') continue;
    expect(color, token).toMatch(/^#([\da-f]{2})\1\1(?:[\da-f]{2})?$/u);
  }
  for (const surface of [
    '--mar-bg-page',
    '--mar-bg-chrome',
    '--mar-bg-panel',
    '--mar-control-bg-color-overlay'
  ]) {
    for (const text of ['--mar-text-primary', '--mar-text-secondary']) {
      expect(contrast(dark[text]!, dark[surface]!), text + ' on ' + surface).toBeGreaterThanOrEqual(
        4.5
      );
    }
  }
  for (const surface of [
    '--mar-bg-panel',
    '--mar-bg-chrome',
    '--mar-bg-subtle',
    '--mar-fill-row-hover',
    '--mar-fill-selection'
  ]) {
    expect(contrast(dark['--mar-text-muted']!, dark[surface]!), surface).toBeGreaterThanOrEqual(
      4.5
    );
  }
  for (const [text, surface] of [
    ['success-text', 'success-bg'],
    ['warning-text', 'warning-bg'],
    ['danger-text', 'danger-bg'],
    ['accent', 'accent-bg']
  ] as const) {
    expect(
      contrast(dark[`--mar-color-${text}`]!, dark[`--mar-color-${surface}`]!),
      text
    ).toBeGreaterThanOrEqual(4.5);
  }
  for (const state of ['success', 'warning', 'danger']) {
    for (const surface of [
      '--mar-bg-panel',
      '--mar-fill-selection',
      '--mar-conversation-surface'
    ]) {
      expect(
        contrast(dark[`--mar-control-color-${state}`]!, dark[surface]!),
        state + ' on ' + surface
      ).toBeGreaterThanOrEqual(3);
    }
  }
});

for (const theme of ['daylight', 'dark']) {
  test('Navigation and conversation contrasts remain accessible in ' + theme, async ({ page }) => {
    await page.goto(fixture.url + 'conversation-style.html?markdown-blocks&theme=' + theme);
    const colors = await paletteColors(page);
    for (const fill of ['bg', 'hover', 'active']) {
      const background = colors[`--mar-control-primary-${fill}`]!;
      expect(
        contrast(colors['--mar-control-primary-fg']!, background),
        fill
      ).toBeGreaterThanOrEqual(3);
      expect(
        contrast(colors['--mar-button-primary-fg']!, colors[`--mar-button-primary-${fill}`]!),
        fill
      ).toBeGreaterThanOrEqual(4.5);
      for (const surface of ['--mar-bg-panel', '--mar-fill-selection']) {
        expect(
          contrast(background, colors[surface]!),
          `${fill} on ${surface}`
        ).toBeGreaterThanOrEqual(3);
      }
    }
    for (const surface of [
      '--mar-bg-panel',
      '--mar-conversation-surface',
      '--mar-conversation-process'
    ])
      expect(
        contrast(colors['--mar-conversation-activity-fg']!, colors[surface]!)
      ).toBeGreaterThanOrEqual(4.5);
    for (const surface of ['--mar-bg-panel', '--mar-fill-row-hover', '--mar-fill-selection']) {
      for (const edge of ['--mar-input-border-focus', '--mar-control-focus']) {
        expect(
          contrast(colors[edge]!, colors[surface]!),
          `${edge} on ${surface}`
        ).toBeGreaterThanOrEqual(3);
      }
    }
    const messageBodies = [
      page.locator('.conversation-item.user_message .conversation-message'),
      page.locator('.conversation-item.assistant_message .agent-markdown')
    ];
    const hex = colors['--mar-text-primary']!;
    const primary = [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
    for (const body of messageBodies)
      await expect(body).toHaveCSS('color', `rgb(${primary.join(', ')})`);
    const selected = colors['--mar-fill-selection']!;
    const hover = colors['--mar-fill-row-hover']!;
    expect(selected).not.toBe(colors['--mar-conversation-activity-fg']);
    for (const text of ['--mar-text-primary', '--mar-text-secondary'])
      expect(contrast(colors[text]!, selected)).toBeGreaterThanOrEqual(4.5);
    for (const background of ['--mar-bg-panel', '--mar-bg-chrome'])
      expect(contrast(selected, colors[background]!)).toBeGreaterThan(
        contrast(hover, colors[background]!)
      );
    expect(colors['--mar-conversation-canvas']).not.toBe(colors['--mar-conversation-surface']);
    for (const text of ['--mar-text-primary', '--mar-text-secondary'])
      for (const background of ['canvas', 'surface', 'process', 'code'])
        expect(
          contrast(colors[text]!, colors['--mar-conversation-' + background]!)
        ).toBeGreaterThanOrEqual(4.5);
  });
}
