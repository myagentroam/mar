import { fixture } from './support/conversation-style-fixture.js';
import { expect, test, type Page } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

function freezeFirstDisclosureFrame(element: Element) {
  const animate = element.animate.bind(element);
  element.animate = (...args) => {
    const animation = animate(...args);
    animation.pause();
    animation.currentTime = 0;
    return animation;
  };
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
    const dropColor = theme === 'daylight' ? 'rgb(0, 95, 214)' : 'rgb(77, 163, 255)';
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
    await page
      .locator('html')
      .evaluate((root) => root.style.setProperty('--mar-palette-blue-activity', '#ffab85'));
    await expect(shell).toHaveCSS('outline-color', 'rgb(255, 171, 133)');
    await page
      .locator('html')
      .evaluate((root) => root.style.setProperty('--mar-drop-indicator', '#94edca'));
    await expect(shell).toHaveCSS('outline-color', 'rgb(148, 237, 202)');
    await expect(shell).toHaveCSS('border-top-color', 'rgb(255, 0, 255)');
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
      await expect(messageAction).toHaveCSS('width', width >= 768 ? '24px' : '28px');
      await expect(messageAction).toHaveCSS('height', width >= 768 ? '24px' : '28px');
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
      for (const marker of ['.conversation-file-change-status', '.conversation-error-code'])
        await expect(page.locator(marker).first()).toHaveCSS('border-radius', '4px');
      await expect(page.locator('.conversation-item.user_message').first()).toHaveCSS(
        'border-radius',
        width < 768 ? '16px' : '12px'
      );
      for (const [selector, edge, size] of [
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
