import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/web-core/src/service/conversation-render-window-service.ts
// @test-covers packages/web-core/src/view/conversation/ConversationScroll.vue
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/conversation-style.html');
});
test.afterAll(async () => fixture?.close());

for (const dimension of ['width', 'height'] as const) {
  test(`A pane growing in ${dimension} during a cached switch keeps the visible tail filled`, async ({
    page
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1280, height: 1100 });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&direct-switch&dense-cache`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.locator('[data-entry-key="previous-session:reply-15"]')).toBeInViewport();
    const result = await region.evaluate(async (el, dimension) => {
      const frame = () => new Promise(requestAnimationFrame);
      const pane = el.closest<HTMLElement>('.scroll-fixture')!;
      const change = () =>
        document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
      await document.fonts.ready;
      pane.style[dimension] = '160px';
      await frame();
      await frame();
      change();
      await frame();
      await frame();
      // Release space occupied by the editor or sidebar in the same frame as the switch.
      pane.style[dimension] = '800px';
      change();
      await frame();
      const first = {
        height: el.scrollHeight,
        bottom: el.scrollHeight - el.scrollTop - el.clientHeight,
        top:
          el.querySelector('[data-window-block]')!.getBoundingClientRect().top -
          el.getBoundingClientRect().top
      };
      await frame();
      await frame();
      return { ...first, settledHeight: el.scrollHeight };
    }, dimension);
    expect(errors).toEqual([]);
    expect(Math.abs(result.height - result.settledHeight)).toBeLessThanOrEqual(1);
    expect(Math.abs(result.bottom)).toBeLessThanOrEqual(1);
    expect(result.top).toBeLessThanOrEqual(1);
  });
}

for (const width of [390, 1280]) {
  test(`Cached rich replies preserve the full scroll range without mounting the entire prefix before paint at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&direct-switch&dense-cache`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.locator('[data-entry-key="previous-session:reply-15"]')).toBeInViewport();
    const result = await region.evaluate(async (el) => {
      const frame = () => new Promise(requestAnimationFrame);
      const change = () =>
        document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
      await document.fonts.ready;
      await frame();
      await frame();
      const height = el.scrollHeight;
      change();
      await frame();
      await frame();
      change();
      const samples = [];
      for (let i = 0; i < 5; i++) {
        await frame();
        const row = el.querySelector('[data-entry-key="previous-session:reply-15"]')!;
        const viewport = el.getBoundingClientRect();
        samples.push({
          count: el.querySelectorAll('[data-entry-key]').length,
          height: el.scrollHeight,
          gap: el.scrollHeight - el.scrollTop - el.clientHeight,
          bottom: row.getBoundingClientRect().bottom - viewport.bottom
        });
      }
      return { height, samples };
    });
    expect(result.samples[0]!.count).toBeLessThan(8);
    expect(result.samples[1]!.count).toBeGreaterThan(result.samples[0]!.count);
    expect(result.samples[2]!.count).toBeLessThan(16);
    expect(result.samples.at(-1)!.count).toBe(16);
    for (const sample of result.samples) {
      expect(Math.abs(sample.height - result.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(sample.gap)).toBeLessThanOrEqual(1);
      expect(Math.abs(sample.bottom - result.samples.at(-1)!.bottom)).toBeLessThanOrEqual(1);
    }
    // Switch back while the outgoing session still has a queued fill frame.
    const rapid = await region.evaluate(async (el) => {
      const frame = () => new Promise(requestAnimationFrame);
      const change = () =>
        document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
      await frame();
      change();
      await frame();
      change();
      await frame();
      return el.querySelectorAll('[data-entry-key^="previous-session:"]').length;
    });
    expect(rapid).toBe(result.samples[0]!.count);
    await expect(region.locator('[data-entry-key^="previous-session:"]')).toHaveCount(16);
    // Home can interrupt the pending batches before the second paint.
    const mounted = await region.evaluate(async (el) => {
      document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
      await new Promise(requestAnimationFrame);
      const count = el.querySelectorAll('[data-entry-key]').length;
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      el.scrollTop = 0;
      return count;
    });
    expect(mounted).toBeLessThan(8);
    await expect(region.getByText('cached reply 0', { exact: true })).toBeInViewport();
    await expect(region.locator('[data-entry-key^="previous-session:"]')).toHaveCount(0);
  });
}

for (const count of [17, 40, 41, 80]) {
  test(`A cached window of ${count} rich replies keeps its range without rebuilding the prefix`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&direct-switch&dense-cache&reply-count=${count}`
    );
    const region = page.locator('.conversation-scroll');
    const tail = `[data-entry-key="previous-session:reply-${count - 1}"]`;
    await expect(region.locator(tail)).toBeInViewport();
    const result = await region.evaluate(async (el, tail) => {
      const frame = () => new Promise(requestAnimationFrame);
      const change = () =>
        document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
      await document.fonts.ready;
      // Observe long enough for even the old four-row batches to finish.
      const frames = 24;
      for (let i = 0; i < frames; i++) await frame();
      const height = el.scrollHeight;
      change();
      for (let i = 0; i < 4; i++) await frame();
      change();
      const samples = [];
      for (let i = 0; i < frames; i++) {
        await frame();
        const row = el.querySelector(tail)!.getBoundingClientRect();
        const bounds = el.getBoundingClientRect();
        samples.push({
          count: el.querySelectorAll('[data-entry-key]').length,
          height: el.scrollHeight,
          gap: el.scrollHeight - el.scrollTop - el.clientHeight,
          visible: row.top < bounds.bottom && row.bottom > bounds.top
        });
      }
      return { height, samples };
    }, tail);
    expect(Math.max(...result.samples.map((sample) => sample.count))).toBeLessThan(10);
    for (const sample of result.samples) {
      expect(sample.visible).toBe(true);
      expect(Math.abs(sample.height - result.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(sample.gap)).toBeLessThanOrEqual(1);
    }
  });
}

test('Returning to long cached replies does not build a temporary full first batch', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&direct-switch&dense-cache&long-cache`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.locator('[data-windowed]')).toBeVisible();
  await expect(region.locator('[data-entry-key="previous-session:reply-99"]')).toBeInViewport();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.getByTestId('switch-cached').click();
  await expect(
    region.locator('.conversation-timeline[data-windowed] [data-entry-key="cached:reply-99"]')
  ).toBeInViewport();
  await expect(region.locator('[data-entry-key^="previous-session:"]')).toHaveCount(0);
  const frames = await region.evaluate(async (el) => {
    const frame = () => new Promise(requestAnimationFrame);
    document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
    const samples = [];
    for (let i = 0; i < 6; i++) {
      await frame();
      const bounds = el.getBoundingClientRect();
      const tail = el
        .querySelector('[data-entry-key="previous-session:reply-99"]')!
        .getBoundingClientRect();
      samples.push({
        count: el.querySelectorAll('[data-entry-key]').length,
        windowed: !!el.querySelector('.conversation-timeline[data-windowed]'),
        covered:
          tail.top < bounds.bottom &&
          tail.bottom > bounds.top &&
          el.querySelector('[data-window-block]')!.getBoundingClientRect().top <= bounds.top + 1
      });
    }
    return samples;
  });
  expect(frames.every((sample) => sample.covered)).toBe(true);
  expect(frames.at(-1)!.windowed).toBe(true);
  expect(frames.at(-1)!.count).toBeLessThan(10);
  expect(Math.max(...frames.map((sample) => sample.count))).toBe(frames.at(-1)!.count);
});

test('A virtual timeline covers the first large upward step from a followed tail', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&direct-switch`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.locator('[data-entry-key="previous-session:live-499"]')).toBeInViewport();
  const coverage = await region.evaluate(async (el) => {
    const frame = () => new Promise(requestAnimationFrame);
    await document.fonts.ready;
    for (let i = 0; i < 6; i++) await frame();
    const start = el.scrollTop;
    const step = Math.floor(1.5 * el.clientHeight);
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -step, bubbles: true }));
    el.scrollTop -= step;
    const samples = [];
    for (let i = 0; i < 3; i++) {
      await frame();
      const bounds = el.getBoundingClientRect();
      const rows = el.querySelectorAll('[data-window-block]');
      samples.push(
        el.scrollTop < start &&
          rows[0]!.getBoundingClientRect().top <= bounds.top + 1 &&
          rows[rows.length - 1]!.getBoundingClientRect().bottom >= bounds.bottom - 1
      );
    }
    return samples;
  });
  expect(coverage).toEqual([true, true, true]);
  await expect(page.getByTestId('following')).toHaveText('false');
});

for (const action of ['switch', 'return', 'release', 'reentry', 'stationary', 'upward'] as const) {
  test(`A virtual timeline preserves scroll intent after ${action}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&direct-switch`
    );
    const region = page.locator('.conversation-scroll');
    const last = region.locator('[data-entry-key="previous-session:live-499"]');
    await expect(last).toBeInViewport();
    const displacement = await region.evaluate(async (el, action) => {
      const frame = () => new Promise(requestAnimationFrame);
      el.style.overflowAnchor = 'none';
      const style = document.createElement('style');
      const row = action === 'return' ? 488 : 498;
      style.textContent = `[data-entry-key="previous-session:live-${row}"] { height: 27000px }`;
      const returning = action === 'release' || action === 'reentry';
      const switching = action === 'switch' || action === 'return';
      if (switching) {
        const change = () =>
          document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
        change();
        await frame();
        await frame();
        document.head.append(style);
        change();
      } else if (returning) {
        el.scrollTop = 500;
      }
      // Let progressive mounting and the first row measurements finish.
      for (let i = 0; i < 8; i++) await frame();
      let displacement = 0;
      if (action === 'return') {
        // Return within the same mounted slice after a measurement while reading.
        el.scrollTop -= 2;
        await frame();
        style.textContent = style.textContent!.replace('27000px', '27100px');
        for (let i = 0; i < 4; i++) await frame();
        el.scrollTop = el.scrollHeight;
        for (let i = 0; i < 4; i++) await frame();
      }
      if (switching) {
        // A preview loses and regains its intrinsic size before resize delivery.
        const before = el.scrollTop;
        style.disabled = true;
        displacement = before - el.scrollTop;
        style.disabled = false;
      } else {
        // The detached tail has grown since the last measurement. Release the
        // thumb at the old end before the native scroll event is delivered.
        if (returning) document.head.append(style);
        Object.defineProperty(el, 'offsetWidth', {
          configurable: true,
          value: el.clientWidth + 16
        });
        el.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            button: 0,
            pointerType: 'mouse',
            clientX: el.getBoundingClientRect().right - 8
          })
        );
        Reflect.deleteProperty(el, 'offsetWidth');
        await frame();
        if (returning) el.scrollTop = el.scrollHeight;
        if (action === 'upward') {
          const before = el.scrollTop;
          el.scrollTop -= 1;
          displacement = before - el.scrollTop;
        }
        if (action === 'reentry') {
          // A release outside the window may only be observed on returning.
          el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 0 }));
        } else window.dispatchEvent(new PointerEvent('pointerup'));
      }
      for (let i = 0; i < 6; i++) await frame();
      return displacement;
    }, action);
    if (action === 'upward') {
      expect(displacement).toBe(1);
      await expect(page.getByTestId('following')).toHaveText('false');
      await region.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
    } else if (action === 'switch' || action === 'return') {
      expect(Math.abs(displacement)).toBeLessThanOrEqual(1);
    }
    await expect(page.getByTestId('following')).toHaveText('true');
    await expect(last).toBeInViewport();
    await expect(page.locator('.conversation-latest')).toHaveCount(0);
    expect(
      Math.abs(await region.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    ).toBeLessThanOrEqual(1);
  });
}

for (const action of ['restore', 'refresh', 'rapid', 'wheel', 'thumb', 'native'] as const)
  test(`Long mixed cached histories retain scroll coordinates across switches: ${action}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&direct-switch&dense-cache&long-cache&mixed-cache`
    );
    const region = page.locator('.conversation-scroll');
    await expect(
      region.locator('[data-windowed] [data-entry-key="previous-session:reply-99"]')
    ).toBeInViewport();
    const result = await region.evaluate(async (el, action) => {
      await document.fonts.ready;
      const frame = () => new Promise(requestAnimationFrame);
      const change = () =>
        document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
      const sample = () => ({
        height: el.scrollHeight,
        gap: el.scrollHeight - el.scrollTop - el.clientHeight,
        count: el.querySelectorAll('[data-entry-key]').length
      });
      const hitAtCenter = () => {
        const rect = el.getBoundingClientRect();
        const hit = document
          .elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          ?.closest<HTMLElement>('[data-entry-key]');
        return (
          hit && { key: hit.dataset.entryKey, offset: hit.getBoundingClientRect().top - rect.top }
        );
      };
      for (let i = 0; i < 4; i++) await frame();
      const top = Math.round(el.scrollHeight / 3);
      const seek = async () => {
        el.scrollTop = top;
        for (let i = 0; i < 5; i++) await frame();
        return hitAtCenter();
      };
      const before = await seek();
      el.scrollTop = el.scrollHeight;
      for (let i = 0; i < 5; i++) await frame();
      const initial = sample();
      change();
      for (let i = 0; i < 5; i++) await frame();
      change();
      const frames = [];
      // Leave before either preview can consume its cached measurements.
      if (action === 'rapid') {
        await frame();
        change();
        await frame();
        change();
      }
      const landings = [];
      if (action === 'thumb' || action === 'wheel' || action === 'native') {
        await frame();
        if (action === 'thumb') {
          Object.defineProperty(el, 'offsetWidth', {
            configurable: true,
            value: el.clientWidth + 16
          });
          el.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              button: 0,
              pointerType: 'mouse',
              clientX: el.getBoundingClientRect().right - 8
            })
          );
          Reflect.deleteProperty(el, 'offsetWidth');
        } else if (action === 'wheel')
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
        el.scrollTop = top;
        for (let i = 0; i < 4; i++) {
          await frame();
          landings.push(hitAtCenter());
          if (action === 'thumb' && i === 0) window.dispatchEvent(new PointerEvent('pointerup'));
        }
        return { before, landings };
      }
      for (let i = 0; i < 6; i++) {
        await frame();
        frames.push(sample());
        // Reconcile an edited reply between the preview and the full projection.
        if (action === 'refresh' && i === 0)
          document.querySelector<HTMLButtonElement>('[data-testid="confirm-tail"]')!.click();
      }
      const edited = el.textContent?.includes('edited 99');
      return { initial, frames, before, edited, after: await seek() };
    }, action);

    expect(result.before).toBeTruthy();
    if (result.landings) {
      expect(result.landings).toEqual(Array(4).fill(result.before));
      return;
    }
    expect(result.edited).toBe(action === 'refresh');
    expect(result.after).toEqual(result.before);
    for (const sample of result.frames) {
      expect(Math.abs(sample.height - result.initial.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(sample.gap)).toBeLessThanOrEqual(1);
      expect(sample.count).toBeLessThan(10);
    }
  });

test('Long cached history remeasures at the destination column width', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&direct-switch&dense-cache&long-cache&mixed-cache`
  );
  const region = page.locator('.conversation-scroll');
  await expect(
    region.locator('[data-windowed] [data-entry-key="previous-session:reply-99"]')
  ).toBeInViewport();
  const result = await region.evaluate(async (el) => {
    const pane = el.closest<HTMLElement>('.scroll-fixture')!;
    const change = () =>
      document.querySelector<HTMLButtonElement>('[data-testid="switch-cached"]')!.click();
    const measure = async () => {
      for (let i = 0; i < 7; i++) await new Promise(requestAnimationFrame);
      return {
        height: el.scrollHeight,
        gap: el.scrollHeight - el.clientHeight - el.scrollTop,
        width: el.clientWidth
      };
    };
    await document.fonts.ready;
    const wide = await measure();
    // The text fits both widths. Reflow must not turn a few oversized replies
    // at the tail into the size estimate for all unmounted history.
    pane.style.width = pane.clientWidth - 10 + 'px';
    const narrow = await measure();
    change();
    await measure();
    pane.style.width = '';
    change();
    return { wide, narrow, returned: await measure() };
  });
  expect(result.narrow.width).toBeLessThan(result.wide.width);
  expect(result.returned.width).toBe(result.wide.width);
  for (const value of [result.narrow, result.returned]) {
    expect(value.height).toBe(result.wide.height);
    expect(Math.abs(value.gap)).toBeLessThanOrEqual(1);
  }
});

for (const mode of ['paused', 'native', 'manual', 'selection', 'from-tail', 'collapsed'] as const) {
  test(`Upward virtual reading across mixed rows stays steady during text deltas: ${mode}`, async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const fromTail = mode === 'from-tail' || mode === 'collapsed';
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&mixed-live${fromTail ? '&compact-history' : ''}`
    );
    const region = page.locator('.conversation-scroll');
    await expect(
      region.getByText(fromTail ? 'Live message 64' : 'Live message 499', { exact: true })
    ).toBeInViewport();
    await page.getByTestId('stream-reply').click();
    const lines = region.getByText('Streaming line.', { exact: true });
    await expect(lines).toBeInViewport();
    const metrics = await region.evaluate(async (el, mode) => {
      const fromTail = mode === 'from-tail' || mode === 'collapsed';
      if (mode !== 'native' && !fromTail) el.style.overflowAnchor = 'none';
      const tick = () => new Promise(requestAnimationFrame);
      const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
      if (mode === 'collapsed') {
        // A long source may render as a compact preview. A second prefix can
        // enter during measurement; it must not evict the row under the reader.
        const style = document.createElement('style');
        style.dataset.collapsed = '';
        style.textContent = '[data-window-block] {height:60px;overflow:hidden}';
        document.head.append(style);
      }
      for (let i = 0; i < 5; i++) await tick();
      // Leave the premeasured tail. The next tall rows enter from above.
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }));
      if (!fromTail) {
        el.scrollTop = Math.round(el.scrollHeight * 0.55);
        for (let i = 0; i < 8; i++) await tick();
      }
      const selection = window.getSelection()!;
      if (mode === 'selection') {
        const rect = el.getBoundingClientRect();
        const row = document
          .elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)!
          .closest('[data-window-block]')!;
        selection.selectAllChildren(row.querySelector('p')!);
      }
      const selected = selection.toString();
      const thumb = () => (el.clientHeight * el.scrollTop) / el.scrollHeight;
      let jump = 0,
        reverse = 0,
        blank = 0;
      const frames = mode === 'from-tail' ? 165 : 70;
      for (let i = 0; i < frames; i++) {
        const step = fromTail ? Math.min(100, el.scrollTop) : i < 55 ? 80 : 0;
        const rect = el.getBoundingClientRect();
        const row = document
          .elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          ?.closest('[data-window-block]');
        const prev = thumb();
        const y = row?.getBoundingClientRect().top;
        // Publish before native scroll delivery, then keep streaming after release.
        if (step) el.scrollTop -= step;
        if (mode !== 'paused') push.click();
        await tick();
        reverse = Math.max(reverse, thumb() - prev);
        if (row?.isConnected && y !== undefined)
          jump = Math.max(jump, Math.abs(row.getBoundingClientRect().top - y - step));
        else blank++;
      }
      const preserved = selected.length > 0 && selected === selection.toString();
      if (mode === 'selection') selection.removeAllRanges();
      return { jump, reverse, blank, preserved, top: el.scrollTop, frames };
    }, mode);
    if (mode === 'selection') expect(metrics.preserved).toBe(true);
    if (fromTail) expect(metrics.top).toBe(0);
    expect(metrics.blank).toBe(0);
    expect(metrics.jump).toBeLessThanOrEqual(1);
    expect(metrics.reverse).toBeLessThan(0.1);
    await expect(page.getByTestId('following')).toHaveText('false');
    await expect
      .poll(() =>
        region
          .locator('[data-windowed]')
          .evaluate((node) => (node as HTMLElement).style.overflowAnchor)
      )
      .toBe('');
    if (mode === 'collapsed')
      await page.evaluate(() => document.querySelector('style[data-collapsed]')?.remove());
    await page.locator('.conversation-latest').click();
    await expect(lines).toHaveCount(mode === 'paused' ? 1 : metrics.frames + 1);
    await expect(lines.last()).toBeInViewport();
  });
}

for (const [resize, step] of [
  [false, 240],
  [true, 240],
  [true, 1]
] as const)
  test(`Streaming respects a pending native upward scroll from the virtual tail: resize=${resize}, step=${step}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&mixed-live`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    const positions = await region.evaluate(
      async (el, { resize, step }) => {
        const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
        const tick = () => new Promise(requestAnimationFrame);
        for (let i = 0; i < 14; i++) push.click();
        for (let i = 0; i < 10; i++) await tick();
        // Let Vue patch one more delta without yielding to ResizeObserver.
        push.click();
        await Promise.resolve();
        const height = el.clientHeight;
        if (resize) {
          el.style.height = height + 20 + 'px';
          el.style.flex = 'none';
          el.style.maxHeight = 'none';
        }
        // Native scrolling can move the viewport without a preceding wheel event.
        // scrollTop can be fractional even though scrollHeight is integral.
        const bottom = el.scrollTop;
        el.scrollTop -= step;
        const top = el.scrollTop;
        const samples = [];
        for (let i = 0; i < 10; i++) {
          push.click();
          await tick();
          samples.push(el.scrollTop);
        }
        return {
          growth: el.clientHeight - height,
          bottom,
          top,
          samples,
          end: el.scrollHeight - el.clientHeight
        };
      },
      { resize, step }
    );
    expect(positions.growth).toBe(resize ? 20 : 0);
    expect(positions.bottom - positions.top).toBe(step);
    expect(positions.end).toBeGreaterThan(positions.bottom);
    for (const top of positions.samples)
      expect(Math.abs(top - positions.top)).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('following')).toHaveText('false');
    await region.hover();
    await page.mouse.wheel(0, 1200);
    await expect(page.getByTestId('following')).toHaveText('true');
    await page.getByTestId('stream-reply').click();
    const lines = region.getByText('Streaming line.', { exact: true });
    await expect(lines).toHaveCount(26);
    await expect(lines.last()).toBeInViewport();
  });

test('Streaming preserves a native scroll to the history boundary before scroll delivery', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&mixed-live`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  await region.evaluate(async (el) => {
    const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
    for (let i = 0; i < 15; i++) push.click();
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
    el.scrollTop = 0;
    push.click();
  });
  await expect(page.getByTestId('following')).toHaveText('false');
  await expect(page.getByTestId('older-requests')).toHaveText('1');
});

for (const balanced of [false, true])
  test(`Streaming preserves the virtual reader across simultaneous resize and upward input: balanced=${balanced}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    const offsets = await region.evaluate(async (el, balanced) => {
      const tick = () => new Promise(requestAnimationFrame);
      const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
      push.click();
      for (let i = 0; i < 8; i++) await tick();
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
      el.scrollTop = Math.round(el.scrollHeight / 2);
      for (let i = 0; i < 8; i++) await tick();
      const bounds = el.getBoundingClientRect();
      const rows = [...el.querySelectorAll<HTMLElement>('[data-window-block]')];
      const above = rows.filter((row) => row.getBoundingClientRect().bottom <= bounds.top).at(-8)!;
      const reader = rows.find(
        (row) => row.getBoundingClientRect().bottom > bounds.top + bounds.height / 2
      )!;
      const growth = el.clientHeight * 2 - 1;
      const below = rows.find((row) => row.getBoundingClientRect().top > bounds.bottom + 90)!;
      if (balanced) {
        // Exchange height across the viewport without changing the total range.
        below.style.height = below.getBoundingClientRect().height + growth + 'px';
        for (let i = 0; i < 8; i++) await tick();
      }
      const initial = reader.getBoundingClientRect().top;
      const samples = [];
      for (let i = 0; i < 10; i++) {
        if (i === 0) {
          above.style.height = above.getBoundingClientRect().height + growth + 'px';
          if (balanced) below.style.height = '';
        }
        if (i === 5) above.style.height = '';
        el.scrollTop -= 40;
        push.click();
        await tick();
        samples.push(reader.getBoundingClientRect().top - initial - 40 * (i + 1));
      }
      return samples;
    }, balanced);
    for (const offset of offsets) expect(Math.abs(offset)).toBeLessThanOrEqual(1);
  });

for (const fresh of [false, true])
  test(`A streaming patch keeps a landing inside the newly expanded part of a row: fresh=${fresh}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    const offsets = await region.evaluate(async (el, fresh) => {
      const tick = () => new Promise(requestAnimationFrame);
      const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
      el.scrollTop = Math.round(el.scrollHeight / (fresh ? 4 : 2));
      for (let i = 0; i < 8; i++) await tick();
      if (fresh) {
        // A downward seek mounts rows without the upward prefix measurement.
        // Enter the new row before its first ResizeObserver delivery.
        el.scrollTop = Math.round(el.scrollHeight / 2);
        await tick();
      }
      const top = el.getBoundingClientRect().top;
      const row = [...el.querySelectorAll<HTMLElement>('[data-window-block]')].find(
        (r) => r.getBoundingClientRect().top >= top
      )!;
      row.style.height = el.clientHeight * 10 + 'px';
      el.scrollTop += row.getBoundingClientRect().top - top + el.clientHeight * 6;
      const landing = row.getBoundingClientRect().top;
      const samples = [];
      for (let i = 0; i < 10; i++) {
        push.click();
        el.scrollTop -= 40;
        await tick();
        samples.push(
          row.isConnected ? row.getBoundingClientRect().top - landing - 40 * (i + 1) : null
        );
      }
      return samples;
    }, fresh);
    for (const offset of offsets) {
      expect(offset).not.toBeNull();
      expect(Math.abs(offset!)).toBeLessThanOrEqual(1);
    }
    await expect(page.getByTestId('following')).toHaveText('false');
  });

test('Streaming keeps both viewport edges covered when adjacent tall rows shrink together', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  const samples = await region.evaluate(async (el) => {
    const tick = () => new Promise(requestAnimationFrame);
    const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -50, bubbles: true }));
    el.scrollTop = el.scrollHeight / 2;
    for (let i = 0; i < 8; i++) await tick();
    const bounds = el.getBoundingClientRect();
    const blocks = () => [...el.querySelectorAll<HTMLElement>('[data-window-block]')];
    const first = blocks().find((r) => r.getBoundingClientRect().bottom > bounds.top)!;
    const rows = blocks()
      .filter((r) => r.getBoundingClientRect().top >= bounds.top)
      .slice(0, 4);
    for (const row of rows) row.style.height = '400px';
    for (let i = 0; i < 8; i++) await tick();
    const initial = first.getBoundingClientRect().top;
    for (const row of rows) row.style.height = '';
    const result = [];
    for (let i = 0; i < 6; i++) {
      push.click();
      await tick();
      result.push({
        retained: first.isConnected,
        drift: first.getBoundingClientRect().top - initial,
        filled: blocks().some((row) => {
          const rect = row.getBoundingClientRect();
          return rect.top < bounds.bottom && rect.bottom >= bounds.bottom - 1;
        })
      });
    }
    return result;
  });
  for (const sample of samples) {
    expect(sample.retained).toBe(true);
    expect(Math.abs(sample.drift)).toBeLessThanOrEqual(1);
    expect(sample.filled).toBe(true);
  }
});

for (const height of [36, 60])
  test(`Virtual seeks cover the viewport when tall replies render as compact previews: ${height}px`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&mixed-live`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    await page.addStyleTag({ content: `[data-window-block] {height:${height}px;overflow:hidden}` });
    const misses = await region.evaluate(async (el) => {
      const tick = () => new Promise(requestAnimationFrame);
      const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -50, bubbles: true }));
      for (let i = 0; i < 8; i++) await tick();
      const misses = [];
      for (const fraction of [0.1, 0.4, 0.7, 0.25, 0.8]) {
        el.scrollTop = el.scrollHeight * fraction;
        push.click();
        for (let frame = 0; frame < 8; frame++) {
          await tick();
          const bounds = el.getBoundingClientRect();
          const rows = [...el.querySelectorAll('[data-window-block]')];
          for (const y of [bounds.top + 1, bounds.bottom - 1]) {
            if (
              !rows.some((row) => {
                const rect = row.getBoundingClientRect();
                return rect.top <= y && rect.bottom >= y;
              })
            )
              misses.push({ fraction, frame, y });
          }
        }
      }
      return misses;
    });
    expect(misses).toEqual([]);
    await expect(page.getByTestId('following')).toHaveText('false');
  });

for (const step of [0, 80])
  test(`Mobile streaming keeps the same table row under the reader: upward step ${step}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&compact-history&stream-table`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 64', { exact: true })).toBeInViewport();
    await page.getByTestId('stream-reply').click();
    await expect(region.locator('tbody tr')).toHaveCount(48);
    const result = await region.evaluate(async (el, step) => {
      const tick = () => new Promise(requestAnimationFrame);
      const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
      const row = el.querySelector('tbody tr:nth-child(31)')!;
      const table = row.closest('table')!;
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }));
      el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - 220;
      for (let i = 0; i < 5; i++) await tick();
      const y = row.getBoundingClientRect().top;
      el.scrollTop -= step;
      push.click();
      const drift = [];
      for (let i = 0; i < 6; i++) {
        await tick();
        drift.push(row.getBoundingClientRect().top - y - step);
      }
      table.scrollLeft = 60;
      const left = table.scrollLeft;
      push.click();
      await tick();
      // text-align alone can be correct while the wrapping box stays on the left.
      const [right, center] = Array.from(table.tBodies[0]!.rows[0]!.cells, (cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell.querySelector('.markdown-cell') ?? cell);
        const text = range.getBoundingClientRect();
        const box = cell.getBoundingClientRect();
        return { left: text.left - box.left, right: box.right - text.right };
      });
      return {
        right,
        center,
        retained: row.isConnected,
        drift,
        left,
        after: table.scrollLeft,
        count: table.rows.length
      };
    }, step);
    expect(result.retained).toBe(true);
    expect(result.count).toBe(51);
    expect(result.left).toBeGreaterThan(0);
    expect(result.after).toBe(result.left);
    expect(result.right!.right).toBeLessThan(result.right!.left);
    expect(Math.abs(result.center!.left - result.center!.right)).toBeLessThanOrEqual(1);
    for (const drift of result.drift) expect(Math.abs(drift)).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('following')).toHaveText('false');
  });

test('Mobile virtual reading preserves visible rows through tall tables and streaming pauses', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&compact-history&table-history`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 64', { exact: true })).toBeInViewport();
  const result = await region.evaluate(async (el) => {
    const tick = () => new Promise(requestAnimationFrame);
    const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
    push.click();
    for (let i = 0; i < 6; i++) await tick();
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }));
    const bounds = el.getBoundingClientRect();
    const tables = new Set<string>();
    let drift = 0,
      missing = 0;
    for (let i = 0; i < 350 && el.scrollTop > 0; i++) {
      const hit = document.elementFromPoint(bounds.left + 100, bounds.top + bounds.height / 2);
      const row = hit?.closest('tr') ?? hit?.closest('[data-window-block]');
      const y = row?.getBoundingClientRect().top;
      if (row?.matches('tr'))
        tables.add(row.closest<HTMLElement>('[data-window-block]')!.dataset.windowBlock!);
      const step = Math.min(i % 12 < 3 ? 0 : 150, el.scrollTop);
      el.scrollTop -= step;
      push.click();
      await tick();
      if (!row?.isConnected || y === undefined) missing++;
      else drift = Math.max(drift, Math.abs(row.getBoundingClientRect().top - y - step));
    }
    return { missing, drift, tables: tables.size, top: el.scrollTop };
  });
  expect(result.missing).toBe(0);
  expect(result.drift).toBeLessThanOrEqual(1);
  expect(result.tables).toBe(8);
  expect(result.top).toBe(0);
  await expect(page.getByTestId('following')).toHaveText('false');
});

for (const zoom of [1, 1.25])
  test(`Mobile virtual reading accumulates only the user movement inside a tall table: zoom=${zoom}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older&compact-history&table-history`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 64', { exact: true })).toBeInViewport();
    const drift = await region.evaluate(async (el, zoom) => {
      el.style.zoom = String(zoom);
      const tick = () => new Promise(requestAnimationFrame);
      const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
      push.click();
      for (let i = 0; i < 8; i++) await tick();
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }));
      const table = el.querySelector('table')!;
      el.scrollTop +=
        (table.getBoundingClientRect().top - el.getBoundingClientRect().top) / zoom + 1100;
      for (let i = 0; i < 8; i++) await tick();
      const initial = table.getBoundingClientRect().top;
      let expected = 0,
        max = 0;
      for (let i = 0; i < 100; i++) {
        const step = i < 60 ? 1 : [2, 7, 0, 81, 0][i % 5]!;
        const before = table.getBoundingClientRect().top;
        el.scrollTop -= step;
        // Fractional zoom can round a native scroll before the stream patch.
        expected += zoom === 1 ? step : table.getBoundingClientRect().top - before;
        push.click();
        await tick();
        max = Math.max(max, Math.abs(table.getBoundingClientRect().top - initial - expected));
      }
      return max;
    }, zoom);
    expect(drift).toBeLessThanOrEqual(1);
  });

for (const mode of ['inertia', 'covered', 'streaming'] as const) {
  test(`Upward reading keeps every step when earlier rows resize before scroll delivery: ${mode}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
    );
    const region = page.locator('.conversation-scroll');
    await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
    const offsets = await region.evaluate(async (el, mode) => {
      const streaming = mode === 'streaming';
      const tick = () => new Promise(requestAnimationFrame);
      const up = () => el.dispatchEvent(new WheelEvent('wheel', { deltaY: -30, bubbles: true }));
      const push = document.querySelector<HTMLButtonElement>('[data-testid="stream-reply"]')!;
      up();
      el.scrollTop = Math.round(el.scrollHeight / 2);
      for (let i = 0; i < 8; i++) await tick();
      const bounds = el.getBoundingClientRect();
      const rows = [...el.querySelectorAll<HTMLElement>('[data-window-block]')];
      const above = rows
        .filter((row) => row.getBoundingClientRect().bottom <= bounds.top)
        .at(streaming ? -6 : -3)!;
      const reader = rows.find(
        (row) => row.getBoundingClientRect().bottom > bounds.top + bounds.height / 2
      )!;
      if (mode !== 'inertia') {
        // A floating control may obscure hit testing without obscuring the rows.
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;z-index:9999';
        if (mode === 'covered') {
          overlay.style.top = `${bounds.top + bounds.height / 2 - 25}px`;
          overlay.style.height = '50px';
        }
        document.body.append(overlay);
      }
      if (!streaming) {
        // The shrinking row will cross the upper edge during inertial travel.
        above.style.height = '600px';
        for (let i = 0; i < 8; i++) await tick();
      }
      const initial = reader.getBoundingClientRect().top;
      const errors = [];
      for (let i = 0; i < 8; i++) {
        if (streaming || i === 0) up();
        el.scrollTop -= 30;
        // Layout can change between native travel and delivery of the scroll event.
        if (streaming) above.style.minHeight = [240, 210, 180, 150, 120, 90, 240, 0][i] + 'px';
        else above.style.height = 600 - (i + 1) * 30 + 'px';
        if (streaming) push.click();
        await tick();
        errors.push(reader.getBoundingClientRect().top - initial - (i + 1) * 30);
        await tick();
      }
      return errors;
    }, mode);
    for (const error of offsets) expect(Math.abs(error)).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('following')).toHaveText('false');
  });
}

test('Virtual reading preserves direction across pane movement and prefix reflow', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&live-history&no-older`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('Live message 499', { exact: true })).toBeInViewport();
  const offsets = await region.evaluate(async (el) => {
    const tick = () => new Promise(requestAnimationFrame);
    const wheel = (deltaY: number) =>
      el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
    wheel(-80);
    el.scrollTop = Math.round(el.scrollHeight / 2);
    for (let i = 0; i < 8; i++) await tick();
    const bounds = el.getBoundingClientRect();
    const rows = [...el.querySelectorAll<HTMLElement>('[data-window-block]')];
    const above = rows.filter((row) => row.getBoundingClientRect().bottom <= bounds.top).at(-5)!;
    const reader = rows.find(
      (row) => row.getBoundingClientRect().bottom > bounds.top + bounds.height / 2
    )!;
    const position = () => reader.getBoundingClientRect().top - el.getBoundingClientRect().top;
    const start = position();
    const result = [];
    for (const [step, translation, height] of [
      [-30, 60, 0],
      [-30, 0, 0],
      [30, 0, 240],
      [30, 0, 0]
    ] as const) {
      wheel(step);
      el.scrollTop += step;
      el.style.transform = `translateY(${translation}px)`;
      above.style.minHeight = `${height}px`;
      await tick();
      result.push(Math.round(position() - start));
      await tick();
    }
    return result;
  });
  expect(offsets).toEqual([30, 60, 30, 0]);
});
