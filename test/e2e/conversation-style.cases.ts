import { fixture, wheelToTop } from './support/conversation-style-fixture.js';
import { expect, test } from '@playwright/test';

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
      const targetSize = width < 768 ? '28px' : '24px';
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
async function dragThumb(element: HTMLElement, fraction: number) {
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
  element.scrollTop = initial * fraction;
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  const target = element.querySelector(
    `[data-entry-key="previous-session:live-${Math.floor(500 * fraction)}"]`
  );
  const bounds = target?.getBoundingClientRect();
  return {
    initial,
    tracked: element.scrollHeight,
    visible: bounds && bounds.top < rect.bottom && bounds.bottom > rect.top,
    offset: bounds?.top
  };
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
  const { initial, tracked, visible, offset } = await region.evaluate(dragThumb, 0.5);
  expect(visible).toBe(true);
  expect(tracked).toBe(initial);
  await page.evaluate(() =>
    document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  );
  await expect.poll(() => region.evaluate((e) => e.scrollHeight)).toBeGreaterThan(initial + 500);
  const row = region.locator('[data-entry-key="previous-session:live-250"]');
  await expect(row).toBeInViewport();
  await expect.poll(async () => Math.abs((await row.boundingBox())!.y - offset!)).toBeLessThan(2);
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
for (const overlay of [false, true])
  test(`Window measurement keeps the reading position when a row above grows and shrinks: overlay=${overlay}`, async ({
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
    if (overlay) {
      await region.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        const menu = document.createElement('div');
        menu.style.cssText = 'position:fixed;z-index:9999;width:160px;height:100px';
        menu.style.left = bounds.left + bounds.width / 2 - 80 + 'px';
        menu.style.top = bounds.top + bounds.height / 2 - 50 + 'px';
        document.body.append(menu);
      });
    }
    // Add a whole number of CSS pixels so integer scrollTop can exactly offset it.
    for (const change of [
      'grow',
      'shrink',
      'stream-grow',
      'stream-shrink',
      'add-spacing',
      'restore-spacing'
    ]) {
      await above.evaluate(async (row, action) => {
        // Prepending history can change just the former first block's leading space.
        if (action === 'add-spacing' || action === 'restore-spacing') {
          row.parentElement!.style.paddingBlockStart = action === 'add-spacing' ? '12px' : '';
        } else {
          row.style.height = action.endsWith('grow')
            ? row.getBoundingClientRect().height + 3000 + 'px'
            : '';
          if (action.startsWith('stream-'))
            document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!.click();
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
        // Trigger and sample in separate callbacks of the same animation frame.
        // A distant jump commits its tail and scroll offset in distinct microtasks.
        const triggerFrame = frame();
        const firstSample = frame();
        await triggerFrame;
        if (action === 'submit-and-append') {
          document.querySelector<HTMLButtonElement>('[data-testid="append-live"]')!.click();
        }
        const selector = trigger === 'jump' ? '.conversation-latest' : `[data-testid="${trigger}"]`;
        document.querySelector<HTMLButtonElement>(selector)!.click();
        const samples = [];
        for (let i = 0; i < 4; i++) {
          await (i === 0 ? firstSample : frame());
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
  await expect(region.getByText('After work 13', { exact: true })).toBeInViewport();
  await expect(region.locator('.process-heading')).toBeAttached();
  await expect(region.locator('[data-windowed]')).toHaveCount(0);
  const before = await region.evaluate((el) => el.scrollHeight);
  await page.getByTestId('submit-message').click();
  await expect(region.locator('[data-windowed]')).toBeVisible();
  await expect(region.getByText('Submitted message', { exact: true })).toBeInViewport();
  expect(await region.evaluate((el) => el.scrollHeight)).toBeGreaterThan(before);
  await page.getByTestId('append-live').click();
  await expect(region.getByText('Live message 31', { exact: true })).toBeInViewport();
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
    const native = el.scrollTo.bind(el);
    let animations = 0;
    el.scrollTo = ((options: ScrollToOptions) => {
      if (options.behavior === 'smooth') el.dataset.animations = String(++animations);
      native(options);
    }) as typeof el.scrollTo;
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
  await expect(region).toHaveAttribute('data-animations', '1');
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
  // Leaving the smaller tail buffer remeasures the prefix. Track the visible
  // heading, not an absolute scrollTop in the old coordinate system.
  const headingTop = () => heading.evaluate((el) => el.getBoundingClientRect().top);
  const before = await headingTop();
  await page.mouse.wheel(0, -16);
  await expect.poll(headingTop).toBeCloseTo(before + 16, 0);
  await expect(page.getByTestId('following')).toHaveText('false');
  // Locator.click scrolls the partially visible button to its end in Firefox,
  // which is an extra downward gesture. Click the already visible portion.
  const box = (await heading.boundingBox())!;
  await page.mouse.click(box.x + 12, box.y + 4);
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
for (const history of ['plain', 'mixed-live', 'table-history']) {
  test(`A distant virtual jump animates once after dragging away from an unseen tail: ${history}`, async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&${history}`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    await region.evaluate(dragThumb, 0.08);
    await page.evaluate(() =>
      document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    );
    await expect(page.getByTestId('following')).toHaveText('false');
    await page.getByTestId('append-live').click();
    await expect(page.locator('.conversation-latest')).toBeVisible();
    const result = await region.evaluate(async (el) => {
      const native = el.scrollTo.bind(el);
      const distances: number[] = [];
      let uncovered = 0;
      el.scrollTo = ((options: ScrollToOptions) => {
        if (options.behavior === 'smooth') distances.push(options.top! - el.scrollTop);
        native(options);
      }) as typeof el.scrollTo;
      document.querySelector<HTMLButtonElement>('.conversation-latest')!.click();
      const gaps: number[] = [];
      for (let i = 0; i < 150; i++) {
        await new Promise(requestAnimationFrame);
        const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
        gaps.push(gap);
        const rect = el.getBoundingClientRect();
        const center = rect.top + rect.height / 2;
        if (
          !Array.from(el.querySelectorAll('[data-window-block]')).some((row) => {
            const box = row.getBoundingClientRect();
            return box.top <= center && box.bottom >= center;
          })
        )
          uncovered++;
        if (gap <= 1) break;
      }
      return {
        distances,
        uncovered,
        maximum: Math.max(...gaps),
        height: el.clientHeight,
        intermediate: gaps.some((gap) => gap > 1 && gap < el.clientHeight - 1)
      };
    });
    expect(result.distances).toEqual([2 * result.height]);
    expect(result.uncovered).toBe(0);
    expect(result.maximum).toBeLessThanOrEqual(2 * result.height + 1);
    expect(result.intermediate).toBe(true);
    await expect(region.getByText('Live message 999', { exact: true })).toBeInViewport();
    await expect(page.getByTestId('following')).toHaveText('true');
  });
}
