import { fixture, wheelToTop } from './support/conversation-style-fixture.js';
import { expect, test } from '@playwright/test';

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
test('Starting virtualization on a live append preserves the current reply', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&long-process&compact-history&no-older&live-history&batch`
  );
  const region = page.locator('.conversation-scroll');
  await expect(region.getByText('After work 13', { exact: true })).toBeInViewport();
  await expect(region.locator('.process-heading')).toHaveAttribute('aria-expanded', 'false');
  await expect(region.locator('[data-windowed]')).toHaveCount(0);
  const reply = region.getByText('After work 7', { exact: true });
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
    await expect(region.getByText('After work 15', { exact: true })).toBeInViewport();
    const reply = region.getByText('After work 7', { exact: true });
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
      const viewport = history.closest('.conversation-scroll')!;
      const positions = [];
      (button as HTMLButtonElement).click();
      for (let frame = 0; frame < 12; frame++) {
        await new Promise(requestAnimationFrame);
        const height = viewport
          .querySelector('.conversation-timeline')!
          .getBoundingClientRect().height;
        positions.push({ height, top: viewport.scrollTop, y: history.getBoundingClientRect().y });
      }
      return positions;
    });
    await expect(page.getByText('earlier-1-2-item-23', { exact: true })).toBeAttached();
    // A fractional page (e.g. 4616.5px) may be rounded to a native pixel
    // at 1x. Check the compensation and the remaining layout displacement separately.
    for (const { height, top, y } of offsets) {
      expect([height, Math.round(height)]).toContain(top);
      expect(y + top - height).toBeCloseTo(before, 2);
    }
    const last = offsets.at(-1)!;
    await expect
      .poll(async () => (await anchor.boundingBox())!.y)
      .toBeCloseTo(before + last.height - last.top, 2);
    await expect(page.getByTestId('older-requests')).toHaveText('1');
    // The first row of the prepended page is outside the anchored virtual window.
    await wheelToTop(page);
    const first = page.getByText('earlier-1-0-item-0', { exact: true });
    await expect(first).toHaveCount(1);
    await expect(first).toBeInViewport();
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
// @test-covers packages/web-core/src/service/console-focus-indication.ts
test('Screenshot shortcuts keep the pointer-focused timeline quiet', async ({ page }) => {
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&long-process&compact-history&no-older&live-history&batch`
  );
  const timeline = page.locator('.conversation-timeline');
  await timeline.getByText('After work 13', { exact: true }).click();
  await expect(timeline).toBeFocused();
  await expect(timeline).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Control+Shift+4');
  await page.keyboard.press('Escape');
  await expect(timeline).toBeFocused();
  await expect(timeline).toHaveCSS('outline-style', 'none');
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
    await page.keyboard.press('Escape');
    await scroll.dispatchEvent('blur');
    await scroll.dispatchEvent('focus');
    await page.keyboard.press('Control+ArrowDown');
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
    await expect(latest).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(latest).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(scroll).toBeFocused();
    await expect(scroll).toHaveCSS('outline-style', 'solid');

    await page.getByText('Latest cached message', { exact: true }).click();
    await expect(scroll).toBeFocused();
    await expect(scroll).toHaveCSS('outline-style', 'none');
    // Clicking the already focused viewport does not dispatch a new focus event.
    await page.keyboard.press('Escape');
    await scroll.dispatchEvent('blur');
    await scroll.dispatchEvent('focus');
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
