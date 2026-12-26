import { fixture, streamBatch } from './support/conversation-markdown-fixture.js';
import { expect, test, type Page } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

// @test-covers packages/markdown-preview/src/RichMarkdownPreview.vue
// @test-covers packages/markdown-preview/src/RichMarkdownPreview.vue
// @test-covers packages/web-core/src/view/conversation/StandaloneFencePreviewPage.vue
// @test-covers packages/web-core/src/service/standalone-fence-preview.ts
async function openTextStream(
  page: Page,
  reducedMotion: 'reduce' | 'no-preference' = 'no-preference',
  theme = 'daylight'
) {
  await page.emulateMedia({ reducedMotion });
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.goto(`${fixture.url}conversation-style.html?text-stream&theme=${theme}`);
  const input = page.getByTestId('stream-text');
  await input.waitFor();
  await page.clock.runFor(48);
  return input;
}
// The page clock controls text rAFs, not the native animation timeline.
// Hold the batch at its first frame until the test finishes or supersedes it.
async function holdBatch(page: Page) {
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const effect = animate.apply(this, args);
      if (effect.id.startsWith('mar-reply-')) effect.pause();
      return effect;
    };
  });
}
function batchText(page: Page) {
  return page.evaluate(() =>
    Array.from(CSS.highlights)
      .filter(([key]) => key.startsWith('mar-reply-batch'))
      .flatMap(([, h]) => Array.from(h, (r) => r.toString()))
      .join('')
  );
}
// Force the existing rows to their stable state for suffix-only assertions.
async function settleRows(page: Page) {
  await page
    .locator('[data-reply] tr')
    .evaluateAll((rows) => rows.forEach((row) => row.getAnimations().forEach((a) => a.finish())));
}
// Include only rows that actually animate; a retained header can still
// have a text-only suffix alongside fully new body rows.
async function tableFade(page: Page) {
  const rows = await page.locator('[data-reply] tr').evaluateAll((rows) =>
    rows
      .filter((row) => row.getAnimations().some((a) => a.id === 'mar-reply-row'))
      .map((row) => Array.from((row as HTMLTableRowElement).cells, (c) => c.textContent).join(''))
      .join('')
  );
  return (await batchText(page)) + rows;
}
// The masked placeholder has a zero-duration transition with a delay. Count
// only completed fades of the loaded image, not the placeholder's timer.
function trackImageFades(page: Page) {
  return page.evaluateHandle(() => {
    const seen: string[] = [];
    document.addEventListener('transitionend', (event) => {
      if (
        event.target instanceof HTMLImageElement &&
        event.propertyName === 'opacity' &&
        event.elapsedTime > 0
      )
        seen.push(event.target.alt);
    });
    return seen;
  });
}
function trackContentReveals(page: Page) {
  return page.evaluateHandle(() => {
    const seen: string[] = [];
    const original = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = original.apply(this, args);
      if (this.matches('[data-entry-key], [data-code-block], table, tr')) seen.push(this.tagName);
      return animation;
    };
    return seen;
  });
}
// @test-covers packages/markdown-preview/src/util/markdown-patch.ts
// @test-covers packages/markdown-preview/src/util/markdown-renderer.ts
test('Live Markdown keeps completed blocks mounted but revisits late references', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  const reply = page.locator('[data-reply]');
  await append('### Start\n\n[guide][ref]\n\n~~~text\n<img data-image-source="demo">\n~~~\n\nTail');
  await expect(reply.locator('img')).toHaveCount(0);
  const heading = await reply.locator('h3').elementHandle();
  const copy = await reply.locator('[data-code-copy]').elementHandle();
  await copy!.focus();
  await append(' grows\n\nMore');
  await expect(reply.locator('p').last()).toHaveText('More');
  expect(await copy!.evaluate((node) => node === document.activeElement)).toBe(true);
  await append('\n\n[ref]: https://example.org/guide\n');
  await expect(reply.locator('a')).toHaveAttribute('href', 'https://example.org/guide');
  await expect(reply.locator('pre code')).toHaveCount(1);
  expect(await heading!.evaluate((node) => node.isConnected)).toBe(true);
  await append('\nFinal <script>alert(1)</script>');
  await expect(reply.locator('script')).toHaveCount(0);
  await expect(reply.locator('p').last()).toHaveText('Final <script>alert(1)</script>');
});
// @test-covers packages/web-core/src/service/conversation-reply-reveal.ts
test('Live prose reveals graphemes and releases the light tail without cutting off the final fade', async ({
  page
}) => {
  const input = await openTextStream(page);
  const lightTail = () =>
    page.evaluate(() => {
      const range = CSS.highlights.get('mar-reply-tail')?.values().next().value;
      return range?.toString() ?? '';
    });
  const reply = page.locator('[data-reply]');
  const text = '👩🏽‍💻自然流畅的文字输出';
  await input.fill(text);
  await expect(reply).toHaveText(text);
  expect(await lightTail()).toBe('自然流畅的文字输出');
  const tailColor = () =>
    reply.locator('p').evaluate((p) => getComputedStyle(p, '::highlight(mar-reply-tail)').color);
  expect(await tailColor()).not.toBe('rgba(0, 0, 0, 0)');
  const paragraph = await reply.locator('p').elementHandle();
  await page.clock.runFor(32);
  const middle = await lightTail();
  expect(middle.length).toBeGreaterThan(0);
  expect(middle.length).toBeLessThan('自然流畅的文字输出'.length);
  const edge = () =>
    page.evaluate(() =>
      Array.from(CSS.highlights.keys())
        .filter((k) => k.startsWith('mar-reply-edge'))
        .map((k) => CSS.highlights.get(k)?.values().next().value?.toString())
        .join('')
    );
  expect(await edge()).not.toBe('');
  await page.clock.runFor(392);
  expect(await lightTail()).toBe('');
  expect(await edge()).not.toBe('');
  expect(await paragraph!.evaluate((node) => node.isConnected)).toBe(true);
  await input.fill(' another sentence');
  expect(await lightTail()).toBe('nother sentence');
  expect(await edge()).toContain('出');
  expect(await edge()).not.toContain('自然');
  await input.fill(' fast batch');
  expect(await lightTail()).toBe('ast batch');
  await page.getByTestId('finish-text').click();
  expect(await lightTail()).toBe('');
  expect(await edge()).toContain('fast batch');
  await page.clock.runFor(432);
  expect(await edge()).toBe('');
  expect(await tailColor()).not.toBe('rgba(0, 0, 0, 0)');
  await expect(reply).toHaveText(text + ' another sentence fast batch');
});
test('Live prose keeps the reading edge when the last delta and completion share a render', async ({
  page
}) => {
  const input = await openTextStream(page);
  await input.fill('Settled. ');
  await page.clock.runFor(480);
  await input.fill('Recent');
  await page.clock.runFor(48);
  await input.evaluate((node: HTMLTextAreaElement) => {
    node.value = ' suffix';
    node.dispatchEvent(new Event('input'));
    document.querySelector<HTMLButtonElement>('[data-testid="finish-text"]')!.click();
  });
  await expect(page.locator('[data-reply]')).toHaveText('Settled. Recent suffix');
  const paint = () =>
    page.evaluate(() =>
      Array.from(CSS.highlights)
        .filter(([key]) => key.startsWith('mar-reply-'))
        .flatMap(([key, h]) =>
          Array.from(h, (r) => ({ key, offset: r.startOffset, text: r.toString() }))
        )
        .sort((a, b) => a.offset - b.offset)
    );
  const ranges = await paint();
  expect(ranges.map((r) => r.key)).not.toContain('mar-reply-tail');
  expect(ranges.map((r) => r.text).join('')).toBe('Recent suffix');
  await page.clock.runFor(432);
  expect(await paint()).toEqual([]);
});
test('Live flow uses grapheme budgets and keeps literal URL continuations', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  const tail = () =>
    page.evaluate(
      () => CSS.highlights.get('mar-reply-tail')?.values().next().value?.toString() ?? ''
    );
  await append('Visit https://example.org');
  await append('/guide');
  expect(await tail()).toBe('guide');
  const glyph = '👩🏽‍💻';
  await append('\n\n' + glyph.repeat(40));
  expect(await tail()).toBe(glyph.repeat(39));
  await append('\n\n' + '文'.repeat(256));
  expect(await tail()).toBe('文'.repeat(255));
  await append('\n\n' + '文'.repeat(257));
  expect(await tail()).toBe('');
  await expect(page.locator('[data-reply] p').last()).toHaveText('文'.repeat(257));
});
test('Live flow ignores non-rendering appends without suppressing identical new paragraphs', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  const highlights = () =>
    page.evaluate(() =>
      Array.from(CSS.highlights.keys()).filter((key) => key.startsWith('mar-reply-'))
    );
  for (const [id, source] of [
    ['plain', 'guide'],
    ['bold', 'See **guide**'],
    ['heading', '## guide']
  ] as const) {
    await append('\n\n' + source);
    await page.clock.runFor(480);
    await append('\n\n[' + id + ']: https://example.org/guide');
    expect(await highlights()).toEqual([]);
    await append('\n\nguide');
    expect(await highlights()).toContain('mar-reply-tail');
  }
});
test('Live flow recognizes repeated text at new positions inside the same block', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  for (const [initial, repeat] of [
    ['- Repeat', '\n- Repeat'],
    ['> Repeat', '\n>\n> Repeat'],
    ['Repeat\nRepeat', '\nRepeat']
  ] as const) {
    await append('\n\n' + initial);
    await page.clock.runFor(480);
    await append(repeat);
    const pending = await page.evaluate(() => {
      const range = CSS.highlights.get('mar-reply-tail')?.values().next().value;
      const block = document.querySelector('[data-reply]')!.lastElementChild!;
      const last = block.lastElementChild?.lastChild ?? block.lastChild;
      return [range?.toString(), range?.startContainer === last];
    });
    expect(pending, initial).toEqual(['epeat', true]);
  }
});
test('Live flow starts with a visible glyph after inline formatting', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await append('A **bold** ending');
  const ink = await page.evaluate(() =>
    ['mar-reply-edge', 'mar-reply-tail'].map((key) =>
      CSS.highlights.get(key)?.values().next().value?.toString()
    )
  );
  expect(ink).toEqual(['e', 'nding']);
});
test('Live flow never hides a settled label when a reference URL ends with the same word', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await append('See [guide]');
  await page.clock.runFor(480);
  await append('\n\n[guide]: https://example.org/guide');
  await expect(page.locator('[data-reply] a')).toHaveText('guide');
  expect(
    await page.evaluate(() =>
      Array.from(CSS.highlights.keys()).filter((k) => k.startsWith('mar-reply-'))
    )
  ).toEqual([]);
  await append('\n\nFollow the steps');
  expect(
    await page.evaluate(() =>
      CSS.highlights.get('mar-reply-tail')?.values().next().value?.toString()
    )
  ).toBe('ollow the steps');
});
test('Live flow preserves the reading edge across word separators without transferring it to a new paragraph', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  const edge = () =>
    page.evaluate(() =>
      Array.from(CSS.highlights)
        .filter(([key]) => key.startsWith('mar-reply-edge'))
        .flatMap(([, ranges]) => Array.from(ranges, (r) => r.toString()))
        .join('')
    );
  await append('Today we ');
  await page.clock.runFor(48);
  await append('visit');
  expect(await edge()).toContain('T');
  await page.clock.runFor(32);
  const before = await edge();
  await append('  ');
  expect(await edge()).toBe(before);
  await append('the ');
  expect(await edge()).toContain('T');
  await append('park');
  expect(await edge()).toContain('T');
  await append('\n');
  expect(await edge()).toContain('T');
  await append('\nToday we visit  the park');
  expect(await edge()).toBe('T');
  await expect(page.locator('[data-reply] p')).toHaveText([
    'Today we visit  the park',
    'Today we visit  the park'
  ]);
});
test('Live flow carries the reading edge through a burst and softens short replies', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  const fading = () =>
    page.evaluate(() =>
      Array.from(CSS.highlights.keys())
        .filter((k) => k.startsWith('mar-reply-edge'))
        .flatMap((k) => Array.from(CSS.highlights.get(k)!, (r) => r.toString()))
        .join('')
    );
  await append('春天来了，山谷里的积雪渐渐消融。');
  // The last rAF can precede the callback by 16ms. Keep both inside
  // the same 60–80ms shade so the assertion cannot straddle a boundary.
  await page.clock.runFor(77);
  const shade = () =>
    page.evaluate(() =>
      Array.from(CSS.highlights.keys()).find((key) =>
        Array.from(CSS.highlights.get(key)!, (r) => r.toString())
          .join('')
          .includes('春')
      )
    );
  const before = await shade();
  expect(before).toBe('mar-reply-edge4');
  await append('溪水流过石桥。');
  expect(await shade()).toBe(before);
  expect(await fading()).toContain('春');
  await page.clock.runFor(480);
  expect(await fading()).toBe('');
  await append('好');
  expect(await fading()).toBe('好');
  await append('继续阅读');
  expect(await fading()).toContain('继续阅读');
  await page.clock.runFor(432);
  expect(await fading()).toBe('');
  await append('\n\n第一段。\n\n第二段。');
  expect(await fading()).toContain('第');
  await page.clock.runFor(480);
  await expect(page.locator('[data-reply] p')).toHaveCount(3);
});
for (const [theme, gaps] of [
  ['daylight', [200, 64, 16, 140]],
  ['dark', [32, 16, 48, 200]]
] as const) {
  test('Live flow keeps mixed paragraphs readable through bursts in ' + theme, async ({ page }) => {
    const input = await openTextStream(page, 'no-preference', theme);
    const append = streamBatch(input);
    const reply = page.locator('[data-reply]');
    await append('## 路线\n\n先过桥，再沿河走。');
    const alpha = () =>
      reply
        .locator('p')
        .last()
        .evaluate((p) => {
          const ctx = document.createElement('canvas').getContext('2d')!;
          ctx.fillStyle = getComputedStyle(p, '::highlight(mar-reply-edge)').color;
          ctx.fillRect(0, 0, 1, 1);
          return ctx.getImageData(0, 0, 1, 1).data[3]! / 255;
        });
    expect(await alpha()).toBeCloseTo(0.15);
    await page.clock.runFor(gaps[0]);
    await append('慢慢走。');
    await page.clock.runFor(gaps[1]);
    await append(
      '\n\n注意**安全**与[路线](https://example.com)。\n\n> 午后有雨。\n\n下一站是茶馆。'
    );
    expect(
      await reply
        .locator('p,blockquote')
        .evaluateAll((nodes) =>
          nodes
            .filter((n) => n.getAnimations().some((a) => a.id === 'mar-reply-block'))
            .map((n) => n.textContent?.trim())
        )
    ).toEqual(['注意安全与路线。', '午后有雨。']);
    await page.clock.runFor(gaps[2]);
    await append('\n\n- 雨伞\n- 茶杯\n\nA | B\n---|---\n1 | 2');
    await page.clock.runFor(gaps[3]);
    await append('\n\n~~~ts\nconst x = 2;\n~~~\n\n旅途愉快 👋🏽');
    await expect(reply.locator('a')).toHaveAttribute('href', 'https://example.com');
    await expect(reply.locator('li')).toHaveCount(2);
    await expect(reply.locator('tr')).toHaveCount(2);
    await expect(reply.locator('pre')).toContainText('const x = 2;');
    await expect(reply.locator('p').last()).toHaveText('旅途愉快 👋🏽');
    await page.getByTestId('finish-text').click();
    await page.clock.runFor(432);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...CSS.highlights.keys(), ...document.getAnimations().map((a) => a.id)].filter((k) =>
            k.startsWith('mar-reply-')
          )
        )
      )
      .toEqual([]);
    await expect(reply.locator('p').first()).toHaveText('先过桥，再沿河走。慢慢走。');
  });
}
test('Live flow keeps row and paragraph order and caps the stagger without delaying layout', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('Intro\n\nA|B\n---|---\n1|2\n3|4\n\nAfter\n\nFinal sentence');
  const samples = await page.locator('[data-reply] p,[data-reply] tr').evaluateAll((nodes) =>
    nodes.map((node) => {
      const a = node.getAnimations()[0];
      if (!a) return null;
      const { delay, duration } = a.effect!.getTiming();
      a.currentTime = 0;
      const from = Number(getComputedStyle(node).opacity);
      a.currentTime = Number(delay) + 100;
      return {
        delay,
        duration,
        from,
        middle: Number(getComputedStyle(node).opacity),
        visible: node.getBoundingClientRect().height > 0
      };
    })
  );
  expect(samples.map((x) => x?.delay ?? null)).toEqual([0, 24, 48, 72, 96, null]);
  for (const sample of samples.slice(0, -1)) {
    expect(sample).toMatchObject({ duration: 360, from: 0.2, visible: true });
    expect(sample!.middle).toBeGreaterThan(0.44);
    expect(sample!.middle).toBeLessThan(0.5);
  }
});
test('Live list rows reveal once across appends without fading the prose edge twice', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('- First\n- Second\n- Third\n- Fourth');
  const rows = page.locator('[data-reply] li');
  const delays = () =>
    rows.evaluateAll((els) =>
      els.map((el) => el.getAnimations().map((a) => a.effect!.getTiming().delay))
    );
  expect(await delays()).toEqual([[0], [24], [48], []]);
  await append('\n- Fifth\n- Sixth');
  expect(await delays()).toEqual([[0], [24], [48], [], [0], []]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(delays).toEqual([[], [], [], [], [], []]);
});
test('Live flow carries the same paragraph and row clocks across replaced DOM', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('Intro\n\nA|B\n---|---\n1|2\n3|4\n5|6\n7|8\n9|10');
  const nodes = page.locator('[data-reply] p,[data-reply] tr');
  const sample = (time?: number) =>
    nodes.evaluateAll(
      (els, time) =>
        els.map((el) => {
          const a = el.getAnimations()[0];
          if (a && time !== undefined) a.currentTime = time;
          return Number(getComputedStyle(el).opacity);
        }),
      time
    );
  for (const [time, delta] of [
    [62, '\n11|12'],
    [115, '\n13|14']
  ] as const) {
    const before = await sample(time);
    expect(before.every((x) => x < 1)).toBe(true);
    await append(delta);
    expect(await sample()).toEqual([...before, 0.2]);
  }
  const ending = await sample();
  await page.getByTestId('finish-text').click();
  expect(await sample()).toEqual(ending);
  await nodes.evaluateAll((els) =>
    els.forEach((el) => el.getAnimations().forEach((a) => a.finish()))
  );
  expect((await sample()).every((x) => x === 1)).toBe(true);
});
test('Live flow keeps an unfinished row in charge before switching to cell ink', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('A|B\n---|---\nFirst|sec');
  const row = page.locator('[data-reply] tbody tr');
  await row.evaluate((el) => {
    el.getAnimations()[0]!.currentTime = 62;
  });
  const before = await row.evaluate((el) => getComputedStyle(el).opacity);
  await append('ond');
  await expect(row).toHaveCSS('opacity', before);
  expect(await batchText(page)).toBe('');
  await settleRows(page);
  await append(' plus');
  expect(await batchText(page)).toBe(' plus');
  await page.clock.runFor(77);
  await append(' more');
  expect(
    await page.evaluate(() =>
      Array.from(CSS.highlights)
        .filter(([key]) => key.startsWith('mar-reply-batch'))
        .flatMap(([, h]) => Array.from(h, (r) => r.toString()))
    )
  ).toEqual([' plus', ' more']);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => page.evaluate(() => CSS.highlights.size)).toBe(0);
});
test('Live flow staggers physical code lines and carries old ink through token changes', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await append('~~~ts\nconst n = 1;\nconst m = 2');
  await page.clock.runFor(77);
  const bands = () =>
    page.evaluate(() =>
      Array.from(CSS.highlights)
        .filter(([key]) => key.startsWith('mar-reply-batch'))
        .map(([key, h]) => [key, Array.from(h, (r) => r.toString()).join('')])
    );
  // A frame may precede the clock by up to 16ms. The first line has
  // progressed further, and neither line can regress when remapped.
  const prior = await bands();
  expect(prior).toContainEqual(['mar-reply-batch4', 'const n = 1;\n']);
  expect(prior).toContainEqual([expect.stringMatching(/^mar-reply-batch[23]$/), 'const m = 2']);
  await append('34;');
  expect(await bands()).toEqual(
    expect.arrayContaining([
      ['mar-reply-batch4', 'const n = 1;\n'],
      ['mar-reply-batch3', 'const m = 2'],
      ['mar-reply-batch', '34;']
    ])
  );
  await page.clock.runFor(432);
  expect(await bands()).toEqual([]);
});
test('Live flow staggers only fresh rows, never stacking a text fade', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('| A | B |\n|---|---|\n|old|row|');
  await append('\n|new|row|\n|one|more|');
  expect(
    await page
      .locator('[data-reply] tr')
      .evaluateAll((rows) =>
        rows.map((row) => row.getAnimations().map((a) => a.effect!.getTiming().delay))
      )
  ).toEqual([[0], [24], [0], [24]]);
  expect(await batchText(page)).toBe('');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect
    .poll(() =>
      page
        .locator('[data-reply] tr')
        .evaluateAll((rows) => rows.flatMap((row) => row.getAnimations()).length)
    )
    .toBe(0);
});
test('Live code fades only appended glyphs after syntax retokenization', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  const code = page.locator('[data-reply] pre code');
  await append('~~~ts\nconst n = 1');
  expect(await batchText(page)).toBe('const n = 1');
  await page.clock.runFor(432);
  await append('23;\n  return n;');
  expect(await batchText(page)).toBe('23;\n  return n;');
  await expect(code).toContainText('const n = 123;\n  return n;');
  const sample = () =>
    code.locator('.hljs-number').evaluate((el) => {
      const entry = Array.from(CSS.highlights).find(
        ([key, h]) =>
          key.startsWith('mar-reply-batch') &&
          Array.from(h).some((r) => el.contains(r.startContainer))
      );
      if (!entry) return null;
      return {
        ink: getComputedStyle(el, '::highlight(' + entry[0] + ')').color,
        color: getComputedStyle(el).color
      };
    });
  for (const [step, alpha] of [
    [0, 0.15],
    [77, 0.29376]
  ] as const) {
    await page.clock.runFor(step);
    const value = await sample();
    const color = resolvedColorToHex(value!.ink);
    expect(color.slice(0, 7)).toBe(resolvedColorToHex(value!.color));
    expect(parseInt(color.slice(7), 16) / 255).toBeCloseTo(alpha);
  }
  await append('\n~~~');
  expect(await sample()).not.toBeNull();
  await page.clock.runFor(432);
  expect(await sample()).toBeNull();
  expect(await batchText(page)).toBe('');
});
test('Live structured text skips reduced motion and does not replay on remount', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page, 'reduce'));
  await holdBatch(page);
  await append('~~~ts\nconst name = 1');
  expect(await batchText(page)).toBe('');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await append(';');
  expect(await batchText(page)).toBe(';');
  const toggle = page.getByTestId('toggle-stream');
  await toggle.click();
  await toggle.click();
  await expect(page.locator('[data-reply] pre code')).toContainText('const name = 1;');
  expect(await batchText(page)).toBe('');
});
test('Live cells fade only added text even across inline markup and rapid batches', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  const starts = await trackContentReveals(page);
  await append('| A | B |\n|---|---|\n|old|new');
  expect(await tableFade(page)).toBe('ABoldnew');
  await settleRows(page);
  await append('er **bold**|\n|next|cell|');
  expect(await tableFade(page)).toBe('er boldnextcell');
  await page.clock.runFor(77);
  await append('\n|last|row|');
  expect(await tableFade(page)).toBe('er boldnextcelllastrow');
  expect(await starts.jsonValue()).toEqual(['TR', 'TR', 'TR', 'TR']);
  await settleRows(page);
  await page.clock.runFor(432);
  await expect.poll(() => tableFade(page)).toBe('');
  await append('\n|one|more|');
  await page.getByTestId('finish-text').click();
  expect(await tableFade(page)).toBe('onemore');
  await settleRows(page);
  expect(await tableFade(page)).toBe('');
});
test('Live cells keep the old prefix when a later batch completes inline Markdown', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('| A | B |\n|---|---|\n|old|start **bo');
  await settleRows(page);
  await append('ld** and [lin');
  expect(await tableFade(page)).toBe('ld and [lin');
  await append('k](https://example.com) end|');
  expect(await tableFade(page)).toBe('k end');
  await expect(page.locator('[data-reply] td').last()).toHaveText('start bold and link end');
});
test('Live cell text matching a previously visible link destination still fades', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('| Label | Value |\n|---|---|\n|old|[docs](https://example.com/path');
  await settleRows(page);
  await append(')path|');
  await expect(page.locator('[data-reply] td').last()).toHaveText('docspath');
  expect(await tableFade(page)).toBe('path');
});
test('Live table headers can start before the first pipe', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('名称');
  await append(' | 数量\n--- | ---\n苹果 | 3');
  expect(await tableFade(page)).toBe('数量苹果3');
});
test('Live table headers do not inherit labels from an unrelated outer paragraph', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('Name');
  await append('\n\n> Name | Count\n> --- | ---\n> Apple | 3');
  await expect(page.locator('[data-reply] blockquote table')).toHaveCount(1);
  expect(await tableFade(page)).toBe('NameCountApple3');
});
test('Live table headers retain a label split off the last line of prose', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('Report\nName');
  await append(' | Count\n--- | ---\nApple | 3');
  await expect(page.locator('[data-reply] table')).toHaveCount(1);
  expect(await tableFade(page)).toBe('CountApple3');
});
test('Live table headers after an intact multiline paragraph are new content', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('Report\nName');
  await append('\n\nName | Count\n--- | ---\nApple | 3');
  expect(await tableFade(page)).toBe('NameCountApple3');
});
test('Live table headers in the same quote keep old labels without suppressing a sibling quote', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('> Name');
  await append(' | Count\n> --- | ---\n> Apple | 3');
  expect(await tableFade(page)).toBe('CountApple3');
  await settleRows(page);
  await page.clock.runFor(432);
  await append('\n\n> Name');
  await append('\n\n> Name | Count\n> --- | ---\n> Pear | 2');
  expect(await tableFade(page)).toBe('NameCountPear2');
});
test('Live table header recognition never fades previously displayed labels', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('| Old | Names |');
  await append('\n|---|---|\n|new|value|');
  expect(await tableFade(page)).toBe('newvalue');
});
test('Live table headers retain escaped pipes without suppressing a separate table', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('| Foo \\| Bar | Names |');
  await append('\n|---|---|\n|new|value|');
  expect(await tableFade(page)).toBe('newvalue');
  await settleRows(page);
  await append('\n\nFoo | Names');
  await append('\n\n| Foo | Names |\n|---|---|\n|new|value|');
  expect(await tableFade(page)).toBe('FooNamesnewvalue');
});
test('Live partial headers consume each visible label only once', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('| Same | Same');
  await append(' name | Same |\n|---|---|---|');
  expect(await tableFade(page)).toBe(' nameSame');
});
test('Live mixed batches fade code while only the following prose advances by grapheme', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  const starts = await trackContentReveals(page);
  await append('~~~ts\nconst n = 1;\n~~~\n\nFirst paragraph');
  expect(await starts.jsonValue()).toEqual([]);
  expect(await batchText(page)).toBe('const n = 1;');
  const tail = () =>
    page.evaluate(
      () => CSS.highlights.get('mar-reply-tail')?.values().next().value?.toString() ?? ''
    );
  expect(await tail()).toBe('irst paragraph');
  await page.clock.runFor(200);
  await append(' with trailing spaces  ');
  expect(await tail()).toBe('ith trailing spaces');
  await page.clock.runFor(256);
  expect(await starts.jsonValue()).toEqual([]);
});
for (const phase of ['completion', 'history restore']) {
  test(`Pending images fade once when loaded after ${phase}`, async ({ page }) => {
    const append = streamBatch(await openTextStream(page));
    const gate = Promise.withResolvers<void>();
    const fades = await trackImageFades(page);
    await page.route('**/delayed.svg', async (route) => {
      await gate.promise;
      await route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>'
      });
    });
    const image = page.locator('[data-reply] img');
    try {
      await append('![Delayed](delayed.svg)');
      await page.getByTestId('finish-text').click();
      if (phase === 'history restore') {
        const toggle = page.getByTestId('toggle-stream');
        await toggle.click();
        await expect(image).toHaveCount(0);
        await toggle.click();
      }
      await expect(image).toHaveCSS('opacity', '0.2');
    } finally {
      gate.resolve();
    }
    await expect(image).toHaveAttribute('data-image-state', 'ready');
    await expect(image).toHaveCSS('transition-duration', '0.36s');
    await expect.poll(() => fades.jsonValue()).toEqual(['Delayed']);
  });
}
test('Completion keeps decoded images and surrounding Markdown mounted', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await page.route('**/preview.svg*', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>'
    })
  );
  const reply = page.locator('[data-reply]');
  const image = reply.locator('img');
  await append('### Report\n\n![Chart](preview.svg)');
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  const nodes = await reply.evaluateHandle((root) => [...root.querySelectorAll('h3,img')]);
  await append('\n\nResults\n\n~~~ts\nconst x = 1;\n~~~');
  const code = await reply.locator('code').evaluateHandle((node) => node);
  await expect(reply).toHaveAttribute('data-streaming-fences', '');
  await page.getByTestId('finish-text').click();
  await expect(reply).not.toHaveAttribute('data-streaming-fences', '');
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  await expect(image).toHaveCSS('filter', 'none');
  expect(await nodes.evaluate((items) => items.every((node) => node.isConnected))).toBe(true);
  expect(await code.evaluate((node) => node.isConnected)).toBe(true);
});
test('Restoring a decoded thumbnail does not replay its loading transition', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  const image = page.locator('[data-reply] img');
  await append(
    '![Cached](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=)'
  );
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  await page.getByTestId('finish-text').click();
  const toggle = page.getByTestId('toggle-stream');
  await toggle.click();
  const fades = await trackImageFades(page);
  await toggle.click();
  await expect(image).toHaveAttribute('data-image-state', 'ready');
  await expect(image).toHaveCSS('opacity', '1');
  expect(await fades.jsonValue()).toEqual([]);
});
test('Short callback intervals keep the next batch moving without a trailing jump', async ({
  page
}) => {
  const input = await openTextStream(page);
  const tail = () =>
    page.evaluate(
      () => CSS.highlights.get('mar-reply-tail')?.values().next().value?.toString() ?? ''
    );
  await input.fill('First batch');
  await page.clock.runFor(96);
  await input.fill('自然衔接连续的文字输出');
  await page.clock.runFor(48);
  const halfway = await tail();
  expect(halfway.length).toBeGreaterThan(0);
  expect(halfway.length).toBeLessThan(9);
  await page.clock.runFor(48);
  expect(await tail()).toBe('');
  await input.fill('OK');
  expect(await tail()).toBe('');
  await page.clock.runFor(256);
  expect(await page.evaluate(() => CSS.highlights.has('mar-reply-edge'))).toBe(false);
  await expect(page.locator('[data-reply]')).toHaveText('First batch自然衔接连续的文字输出OK');
});
test('Live final replies after a process appear without animating the message row', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(`${fixture.url}conversation-style.html?reasoning-preview=1`);
  await expect(page.locator('[data-reply]')).toContainText('I identified the files to review.');
  const starts = await trackContentReveals(page);
  await holdBatch(page);
  const activity = page.locator('[data-process-id="preview-process"] .process-activity');
  const label = activity.locator('.process-activity-label');
  await expect(activity.locator('.process-activity-indicator')).toBeVisible();
  const start = await activity.evaluate((el) => el.getBoundingClientRect().x);
  await page.getByTestId('finish-reasoning-process').click();
  await expect(label).toHaveText('Completed');
  expect(await label.evaluate((el) => el.getBoundingClientRect().x)).toBeCloseTo(start, 1);
  expect(
    await page
      .locator('[data-reply] p')
      .evaluateAll((nodes) => nodes.map((el) => el.getAnimations().map((a) => a.id)))
  ).toEqual([[], ['mar-reply-final']]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect
    .poll(
      () =>
        page
          .locator('[data-reply] p')
          .last()
          .evaluate((el) => el.getAnimations().length),
      { timeout: 1200 }
    )
    .toBe(0);
  await expect(page.getByText('Finished reviewing files.', { exact: true })).toBeVisible();
  expect(await starts.jsonValue()).toEqual([]);
});
test('Live snapshot replacement never replays structural content on a reused reply', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await append('Live summary');
  const starts = await trackContentReveals(page);
  await page.getByTestId('snapshot-text').click();
  await expect(page.locator('[data-reply] pre')).toContainText('saved');
  expect(await starts.jsonValue()).toEqual([]);
});
test('Live table thumbnails own their fade without a second table or row fade', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  const starts = await trackContentReveals(page);
  await page.route('**/cell.svg', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>'
    })
  );
  await append('| Item | Preview |\n|---|---|\n|A|![A](cell.svg)|');
  const images = page.locator('[data-reply] table img');
  await expect(images.first()).toHaveAttribute('data-image-state', 'ready');
  await append('\n|B|![B](cell.svg)|');
  await expect(images.nth(1)).toHaveAttribute('data-image-state', 'ready');
  await expect(images.nth(1)).toHaveCSS('transition-duration', '0.36s');
  expect(await starts.jsonValue()).toEqual(['TR']);
  await append('\n|C|No image|');
  expect(await starts.jsonValue()).toEqual(['TR', 'TR']);
});
test('Dense live batches leave room for a new row and a new code suffix at the limit', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('A|B\n---|---\n' + '1|2\n'.repeat(127));
  await page.clock.runFor(77);
  await append('next|row');
  expect(await batchText(page)).toBe('AB' + '12'.repeat(127));
  await expect(page.locator('[data-reply] tr').last()).toHaveCSS('opacity', '0.2');
  await page.clock.runFor(432);
  await append('\n\n~~~text\n' + 'x\n'.repeat(255) + 'end');
  await append('!');
  const ranges = await page.evaluate(() =>
    Array.from(CSS.highlights)
      .filter(([key]) => key.startsWith('mar-reply-batch'))
      .flatMap(([, h]) => Array.from(h, (r) => r.toString()))
  );
  expect(ranges).toHaveLength(256);
  expect(ranges.slice(-2)).toEqual(['end', '!']);
});
test('Dense live batches apply the text range budget to the entire append', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('|A|B|\n|---|---|\n' + '|1|2|\n'.repeat(127));
  expect(await batchText(page)).toBe('AB' + '12'.repeat(127));
  await append('|3|4|\n'.repeat(128) + '|5||');
  expect(await batchText(page)).toBe('');
  await expect(page.locator('[data-reply] tr')).toHaveCount(257);
  expect(
    await page.evaluate(() =>
      [...CSS.highlights.keys(), ...document.getAnimations().map((a) => a.id)].some((k) =>
        k.startsWith('mar-reply-')
      )
    )
  ).toBe(false);
});
test('Dense live backfill skips all effects and resumes for the next small append', async ({
  page
}) => {
  const append = streamBatch(await openTextStream(page));
  await holdBatch(page);
  await append('|A|B|\n|---|---|\n' + '|1|2|\n'.repeat(500));
  const reply = page.locator('[data-reply]');
  await expect(reply.locator('tr')).toHaveCount(501);
  expect(await batchText(page)).toBe('');
  await append('|next|row|');
  expect(await tableFade(page)).toBe('nextrow');
  await append('\n\n~~~ts\n' + 'const item = "value";\n'.repeat(500));
  await expect(reply.locator('pre .hljs-keyword')).toHaveCount(500);
  expect(await batchText(page)).toBe('');
  await append('return item;');
  expect((await batchText(page)).trim()).toBe('return item;');
});
test('Dense live tables render immediately on creation and bulk append', async ({ page }) => {
  const append = streamBatch(await openTextStream(page));
  await append('Report');
  const seen = await trackContentReveals(page);
  await append('\n\n|A|B|\n|---|---|\n' + '|1|2|\n'.repeat(80));
  await expect(page.locator('[data-reply] tr')).toHaveCount(81);
  expect(await seen.jsonValue()).toEqual([]);
  await append('|3|4|\n'.repeat(80));
  await expect(page.locator('[data-reply] tr')).toHaveCount(161);
  expect(await seen.jsonValue()).toEqual([]);
});
test('Live rich blocks and appended rows render immediately without replay on restore', async ({
  page
}) => {
  const input = await openTextStream(page);
  const reply = page.locator('[data-reply]');
  const starts = await trackContentReveals(page);
  const append = streamBatch(input);
  await append('Intro');
  await append('\n\n~~~ts\nconst x = 1;');
  await append('\nconst y = 2;\n~~~\n\n| A | B |\n|---|---|\n|1|2|');
  await append('\n|3|4|');
  await expect(reply.locator('tr')).toHaveCount(3);
  expect(await starts.jsonValue()).toEqual(['TR', 'TR', 'TR']);
  await page.getByTestId('toggle-stream').click();
  await page.getByTestId('toggle-stream').click();
  await expect(reply.locator('tr')).toHaveCount(3);
  expect(await batchText(page)).toBe('');
  expect(await starts.jsonValue()).toEqual(['TR', 'TR', 'TR']);
});
test('A delta continuing a grapheme displays in full without suppressing later batches', async ({
  page
}) => {
  const input = await openTextStream(page);
  const reply = page.locator('[data-reply]');
  const lightTail = () =>
    page.evaluate(
      () => CSS.highlights.get('mar-reply-tail')?.values().next().value?.toString() ?? ''
    );
  let text = '';
  for (const [prefix, suffix] of [
    ['👩', '🏽‍💻'],
    ['👩🏽', '‍💻'],
    ['🇨', '🇳'],
    ['e', '\u0301']
  ] as const) {
    await input.fill(prefix);
    await page.clock.runFor(208);
    await input.fill(suffix + '自然流畅');
    text += prefix + suffix + '自然流畅';
    await expect(reply).toHaveText(text);
    expect(await lightTail()).toBe('');
    await input.fill('正常输出测试');
    text += '正常输出测试';
    expect(await lightTail()).toBe('常输出测试');
  }
});
test('A cached timeline never replays a live append after remount', async ({ page }) => {
  const input = await openTextStream(page);
  await input.fill('A cached reply');
  const revealing = () => page.evaluate(() => CSS.highlights.has('mar-reply-tail'));
  expect(await revealing()).toBe(true);
  await page.clock.runFor(32);
  const toggle = page.getByTestId('toggle-stream');
  await toggle.click();
  expect(await revealing()).toBe(false);
  await toggle.click();
  await expect(page.locator('[data-reply]')).toHaveText('A cached reply');
  expect(await revealing()).toBe(false);
  await page.clock.runFor(16);
  await input.fill(' still live');
  expect(await revealing()).toBe(true);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(await revealing()).toBe(false);
  await input.fill(' next batch');
  expect(await revealing()).toBe(true);
  await page.clock.runFor(200);
  expect(await revealing()).toBe(false);
});
test('Changing motion preference releases pending text without waiting for a frame', async ({
  page
}) => {
  const input = await openTextStream(page);
  await input.fill('Show this entire reply');
  const revealing = () => page.evaluate(() => CSS.highlights.has('mar-reply-tail'));
  expect(await revealing()).toBe(true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(revealing, { timeout: 2000 }).toBe(false);
  await expect(page.locator('[data-reply]')).toHaveText('Show this entire reply');
});
test('Reduced motion, short deltas, bulk text and code render directly', async ({ page }) => {
  const input = await openTextStream(page, 'reduce');
  const reply = page.locator('[data-reply]');
  for (const text of ['Immediate prose', 'OK', 'x'.repeat(1024), '\n\n```ts\nconst n = 7;']) {
    await input.fill(text);
    await expect(reply).toContainText(text.split('\n').at(-1)!);
    expect(await page.evaluate(() => CSS.highlights.has('mar-reply-tail'))).toBe(false);
    if (text === 'Immediate prose') await page.emulateMedia({ reducedMotion: 'no-preference' });
  }
});
// @test-covers packages/web-core/src/view/conversation/ConversationScroll.vue
// @test-covers packages/markdown-preview/src/util/static-fence-previews.ts
test('Timeline fits closed diagrams to the scroll area without shrinking React controls', async ({
  page
}) => {
  await page.setViewportSize({ width: 1080, height: 960 });
  await page.goto(
    `${fixture.url}conversation-style.html?cached-scroll&timeline-history&no-older&fence-layout&theme=daylight`
  );
  const pane = page.locator('.scroll-fixture');
  const diagrams = pane.locator('.markdown-mermaid > svg');
  await expect(diagrams).toHaveCount(3);
  const slider = pane.getByRole('slider', { name: 'Progress' });
  await slider.press('ArrowRight');
  for (const [width, height, working] of [
    [1080, 920, true],
    [1080, 920, false],
    [1080, 510, false],
    [390, 740, true]
  ] as const) {
    await page.setViewportSize({ width, height: 960 });
    await pane
      .locator('.composer-host > div')
      .evaluate((el, active) => el.classList.toggle('composer-working', active), working);
    await pane.evaluate((el, h) => (el.style.height = `${h}px`), height);
    const available = await pane.locator('.conversation-scroll').evaluate((el) => {
      const style = getComputedStyle(el);
      const content = getComputedStyle(el.querySelector('.conversation-scroll-content')!);
      return (
        el.clientHeight -
        parseFloat(style.paddingTop) -
        parseFloat(style.paddingBottom) -
        parseFloat(content.marginTop) -
        parseFloat(content.marginBottom)
      );
    });
    await expect
      .poll(() =>
        diagrams.evaluateAll(
          (nodes, h) =>
            nodes.length === 3 &&
            nodes.every((node) => {
              const box = (node as SVGSVGElement).viewBox.baseVal;
              const drawn = node.getBoundingClientRect();
              const parent = node.parentElement!.getBoundingClientRect();
              const scale = Math.min(
                1,
                parent.width / box.width,
                Math.max(0.8, (h * 0.65) / box.height)
              );
              return (
                Math.abs(drawn.width - box.width * scale) < 1 &&
                Math.abs(drawn.height - box.height * scale) < 1 &&
                Math.abs(drawn.left + drawn.right - parent.left - parent.right) < 1
              );
            }),
          available
        )
      )
      .toBe(true);
    const holder = pane.locator('.markdown-interactive');
    const bounds = await holder.evaluate((el) => [
      el.getBoundingClientRect().width,
      el.parentElement!.getBoundingClientRect().width
    ]);
    expect(bounds[0]).toBeCloseTo(Math.min(720, bounds[1]!), 0);
    await expect(holder.locator('#preview')).toHaveCSS('max-height', 'none');
    await expect(slider).toHaveValue('61');
  }
});
