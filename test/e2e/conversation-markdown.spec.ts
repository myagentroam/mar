import { expect, test, type Page } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { grantClipboardPermissions } from './support/clipboard.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/conversation-style.html');
});
test.afterAll(async () => fixture?.close());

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

function streamBatch(input: ReturnType<Page['getByTestId']>) {
  // One event per server batch; multiline fill can dispatch intermediate values.
  return (text: string) =>
    input.evaluate((node: HTMLTextAreaElement, delta) => {
      node.value = delta;
      node.dispatchEvent(new Event('input'));
    }, text);
}

function batchText(page: Page) {
  return page.evaluate(() =>
    Array.from(CSS.highlights)
      .filter(([key]) => key.startsWith('mar-reply-batch'))
      .flatMap(([, h]) => Array.from(h, (r) => r.toString()))
      .join('')
  );
}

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

// @test-covers packages/markdown-preview/src/RichMarkdownPreview.vue
test('History restores React and static fences immediately regardless of motion preference', async ({
  page
}) => {
  await page.addInitScript(() => {
    document.addEventListener('animationstart', (event) => {
      if (event.animationName.startsWith('agent-markdown-fence-reveal'))
        document.documentElement.dataset.replayed = 'yes';
    });
  });
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    await page.emulateMedia({ reducedMotion });
    await page.goto(`${fixture.url}conversation-style.html?standalone-fences&theme=dark`);
    const reply = page.locator('.assistant_message .agent-markdown');
    const diagram = reply.locator('.markdown-mermaid');
    const formula = reply.locator('.markdown-math');
    const react = reply.locator('.markdown-interactive');
    await expect(diagram.locator('svg')).toBeVisible();
    await expect(formula.locator('math')).toBeVisible();
    await expect(react.locator('output')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('html')).not.toHaveAttribute('data-replayed', 'yes');
    await expect(react).toHaveCSS('animation-name', 'none');
    await expect(react).toHaveCSS('opacity', '1');
    for (const preview of [diagram, formula]) {
      await expect(preview).toHaveCSS('animation-duration', '0s');
      await expect(preview).toHaveCSS('animation-name', 'none');
      await expect(preview).toHaveCSS('opacity', '1');
    }
  }
});

// @test-covers packages/markdown-preview/src/RichMarkdownPreview.vue
test('Touch preview and code actions share the transparent timeline surface', async ({
  browser
}) => {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 390, height: 844 } });
  try {
    await grantClipboardPermissions(page.context());
    for (const theme of ['dark', 'daylight']) {
      await page.goto(`${fixture.url}conversation-style.html?standalone-fences&theme=${theme}`);
      const reply = page.locator('.assistant_message .agent-markdown');
      await expect(reply.locator('[data-fence-ready]')).toHaveCount(3, { timeout: 15_000 });
      const actions = reply.locator('.agent-markdown-code-action:visible');
      await expect(actions).toHaveCount(6);
      for (const action of await actions.all()) {
        await expect(action).toHaveCSS('opacity', '1');
        await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      }
      const copy = reply.locator('[data-code-copy]').first();
      await copy.tap();
      await expect(copy).toHaveAttribute('data-copied', 'true');
      await expect(copy).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
  } finally {
    await page.close();
  }
});

// @test-covers packages/web-core/src/view/conversation/StandaloneFencePreviewPage.vue
// @test-covers packages/web-core/src/service/standalone-fence-preview.ts
test('Mermaid and React play actions open independent previews without sharing state', async ({
  page,
  context
}, info) => {
  await context.route('**/console?fencePreview=1', async (route) => {
    const response = await route.fetch({ url: `${fixture.url}conversation-style.html` });
    await route.fulfill({ response });
  });
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(`${fixture.url}conversation-style.html?standalone-fences&theme=dark`);
  await page.evaluate(() => sessionStorage.setItem('fixture.opener-only', 'original'));
  const reply = page.locator('.assistant_message .agent-markdown');
  const diagram = reply.locator('[data-fence-preview="mermaid"]');
  const react = reply.locator('[data-fence-preview="interactive"]');
  const inline = react.locator('.markdown-interactive');
  const play = { name: '在新标签页打开预览' };
  await expect(diagram.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(inline.locator('output')).toHaveText('预计成本：60 单位', { timeout: 15_000 });
  await expect(reply.getByRole('button', play)).toHaveCount(2);
  await inline.getByRole('slider').press('End');
  await expect(inline.locator('output')).toHaveText('预计成本：20 单位');

  await react.getByRole('button', play).focus();
  const playBounds = await react.getByRole('button', play).boundingBox();
  const copyBounds = await react.getByRole('button', { name: '复制代码' }).boundingBox();
  expect(playBounds!.x + playBounds!.width).toBeLessThanOrEqual(copyBounds!.x);
  await page.evaluate(() => document.fonts.ready);
  await diagram.getByRole('button', play).focus();
  await diagram.screenshot({ path: info.outputPath('mermaid-play-button.png') });
  await react.getByRole('button', play).focus();
  await react.screenshot({ path: info.outputPath('react-play-button.png') });

  const reactOpened = page.waitForEvent('popup');
  await react.getByRole('button', play).press('Enter');
  const reactTab = await reactOpened;
  await expect(reactTab.getByRole('main', { name: 'React 预览' })).toBeVisible();
  await expect(reactTab).toHaveTitle('React 预览 · MyAgentRoam');
  await expect(reactTab.getByRole('heading')).toHaveCount(0);
  expect(await reactTab.evaluate(() => window.opener)).toBeNull();
  expect(await reactTab.evaluate(() => sessionStorage.getItem('fixture.opener-only'))).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem('fixture.opener-only'))).toBe('original');
  expect(new URL(reactTab.url()).search).toBe('?fencePreview=1');
  const independent = reactTab.locator('.markdown-interactive');
  await expect(independent.locator('output')).toHaveText('预计成本：60 单位', { timeout: 15_000 });
  await expect(reactTab.locator('iframe')).toHaveCount(0);
  expect(await independent.evaluate((node) => node.shadowRoot !== null)).toBe(true);
  await expect(reactTab.getByRole('button', play)).toHaveCount(0);
  await expect(inline.locator('output')).toHaveText('预计成本：20 单位');
  await reactTab.setViewportSize({ width: 900, height: 650 });
  const reactPreview = reactTab.locator('[data-fence-ready]');
  await expect
    .poll(async () => {
      const box = await reactPreview.boundingBox();
      return box ? Math.hypot(box.x + box.width / 2 - 450, box.y + box.height / 2 - 325) : Infinity;
    })
    .toBeLessThan(2);
  await reactTab.screenshot({ path: info.outputPath('react-standalone.png'), fullPage: true });
  await reactTab.reload();
  await expect(independent.locator('output')).toHaveText('预计成本：60 单位', { timeout: 15_000 });
  await reactTab.setViewportSize({ width: 390, height: 110 });
  const reactMain = reactTab.getByRole('main');
  const shortBox = (await reactPreview.boundingBox())!;
  expect(shortBox.y).toBeGreaterThanOrEqual(0);
  expect(shortBox.y + shortBox.height).toBeGreaterThan(110);
  await reactMain.evaluate((main) => {
    main.scrollTop = main.scrollHeight;
  });
  const scrolledBox = (await reactPreview.boundingBox())!;
  expect(scrolledBox.y + scrolledBox.height).toBeLessThanOrEqual(110);

  await diagram.hover();
  const diagramOpened = page.waitForEvent('popup');
  await diagram.getByRole('button', play).click();
  const diagramTab = await diagramOpened;
  await expect(diagramTab.getByRole('main', { name: 'Mermaid 图表' })).toBeVisible();
  await expect(diagramTab).toHaveTitle('Mermaid 图表 · MyAgentRoam');
  await expect(diagramTab.getByRole('heading')).toHaveCount(0);
  await expect(diagramTab.locator('.markdown-mermaid svg')).toContainText('命中缓存?');
  await expect(diagramTab.locator('iframe')).toHaveCount(0);
  await diagramTab.setViewportSize({ width: 900, height: 650 });
  const diagramBox = (await diagramTab.locator('.markdown-mermaid svg').boundingBox())!;
  expect(diagramBox.x + diagramBox.width / 2).toBeCloseTo(450, 0);
  expect(Math.abs(diagramBox.y + diagramBox.height / 2 - 325)).toBeLessThan(4);
  await diagramTab.screenshot({
    path: info.outputPath('mermaid-standalone.png'),
    fullPage: true,
    animations: 'disabled'
  });
});

test('A blocked fence preview leaves the original reply usable', async ({ page, context }) => {
  await page.addInitScript(() => {
    window.open = () => null;
  });
  await page.goto(`${fixture.url}conversation-style.html?standalone-fences`);
  const diagram = page.locator('.assistant_message [data-fence-preview="mermaid"]');
  await expect(diagram.locator('.markdown-mermaid svg')).toBeVisible();
  await diagram.hover();
  await diagram.getByRole('button', { name: '在新标签页打开预览' }).click();
  await expect(page.getByText('无法打开预览。请允许弹出窗口后重试。')).toBeVisible();
  await expect(diagram.getByRole('button', { name: '复制代码' })).toBeEnabled();
  await expect(diagram.locator('.markdown-mermaid svg')).toBeVisible();
  expect(context.pages()).toEqual([page]);
});

test('A failed fence snapshot handoff closes the new tab and preserves the reply', async ({
  page,
  context
}) => {
  await page.addInitScript(() => {
    const open = window.open.bind(window);
    window.open = (...args) => {
      const tab = open(...args);
      if (tab) {
        Object.defineProperty(tab, 'sessionStorage', {
          get() {
            throw new DOMException('Storage is disabled', 'SecurityError');
          }
        });
      }
      return tab;
    };
  });
  await page.goto(`${fixture.url}conversation-style.html?standalone-fences`);
  const diagram = page.locator('.assistant_message [data-fence-preview="mermaid"]');
  await expect(diagram.locator('.markdown-mermaid svg')).toBeVisible();
  await diagram.hover();
  await diagram.getByRole('button', { name: '在新标签页打开预览' }).click();
  await expect(page.getByText('无法打开预览。你仍可从原回复复制源码。')).toBeVisible();
  await expect.poll(() => context.pages()).toEqual([page]);
  await expect(diagram.getByRole('button', { name: '复制代码' })).toBeEnabled();
});

test('Mermaid Gantt status labels keep contrast on their bars in both themes', async ({ page }) => {
  for (const theme of ['daylight', 'dark']) {
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto(`${fixture.url}conversation-style.html?mermaid-style&gantt&theme=${theme}`);
    const diagram = page.locator('.assistant_message .markdown-mermaid svg');
    for (const [id, name] of [
      ['draft', 'Draft specification and review'],
      ['implementation', 'Implement release and validate'],
      ['dependency', 'Resolve critical dependency']
    ] as const) {
      const bar = diagram.locator(`rect.task[data-id="${id}"]`);
      const label = diagram.getByText(name, { exact: true });
      await expect(bar).toBeVisible();
      await expect(label).toHaveClass(/\btaskText\b/);
      const fill = await bar.evaluate((element) => getComputedStyle(element).fill);
      const ink = await label.evaluate((element) => getComputedStyle(element).fill);
      expect(contrast(fill, ink), `${theme}: ${id}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test('Mermaid defaults stay compact and readable in the conversation theme', async ({
  page
}, info) => {
  for (const { theme, width, capture } of [
    { theme: 'daylight', width: 900, capture: 'light' },
    { theme: 'dark', width: 900, capture: 'dark' },
    { theme: 'dark', width: 390, capture: 'mobile' }
  ]) {
    await page.setViewportSize({ width, height: 830 });
    await page.goto(`${fixture.url}conversation-style.html?mermaid-style&theme=${theme}`);
    const reply = page.locator('.assistant_message .agent-markdown');
    const diagrams = reply.locator('.markdown-mermaid > svg');
    await expect(diagrams).toHaveCount(2);

    const flow = diagrams.first();
    const rect = flow.locator('.node').filter({ hasText: 'Draft ready' }).locator('> rect');
    const decision = flow.locator('.node').filter({ hasText: 'Checks passed?' });
    await expect(flow).toHaveCSS('font-size', '14px');
    await expect(rect).toHaveCSS('rx', '8px');
    await expect(flow.locator('.cluster > rect')).toHaveCSS('rx', '12px');
    await expect(decision.locator('polygon')).toHaveCount(1);
    await expect(flow.locator('.flowchart-link').first()).toHaveCSS('stroke-linecap', 'round');
    const fill = await rect.evaluate((node) => getComputedStyle(node).fill);
    const label = flow.locator('.node text').filter({ hasText: /^Draft ready$/ });
    await expect(label).toBeVisible();
    const text = await label.evaluate((node) => getComputedStyle(node).fill);
    expect(contrast(text, fill)).toBeGreaterThanOrEqual(4.5);

    const actor = diagrams.last().locator('rect.actor').first();
    await expect(actor).toHaveCSS('rx', '8px');
    expect(Number(await actor.getAttribute('height'))).toBe(32);
    await expect(diagrams.last().getByText('Start review', { exact: true })).toHaveCSS(
      'font-size',
      '14px'
    );
    const hasPageOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth
    );
    expect(hasPageOverflow).toBe(false);
    await page.evaluate(() => document.fonts.ready);
    await reply.screenshot({
      path: info.outputPath(`mermaid-${capture}.png`),
      animations: 'disabled'
    });
    if (capture === 'dark') {
      await page.getByRole('button', { name: 'Use custom diagram theme' }).click();
      // A custom palette can change on the same base scheme without remounting the reply.
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(rect).toHaveCSS('fill', 'rgb(37, 53, 47)');
      await expect(flow.locator('.flowchart-link').first()).toHaveCSS(
        'stroke',
        'rgb(166, 191, 180)'
      );
      await reply.screenshot({
        path: info.outputPath('mermaid-custom.png'),
        animations: 'disabled'
      });
    }
  }
});

for (const [kind, blank, visible] of [
  ['math', '\\quad \\phantom{x} \\phantom{\\frac{1}{2}} \\rule{0pt}{1em}', ' + y'],
  ['mermaid', 'flowchart LR\n', ' A --> B']
] as const) {
  test(`Live ${kind} waits for visible output before using its first reveal`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(fixture.url + 'conversation-style.html?text-stream');
    const append = streamBatch(page.getByTestId('stream-text'));
    const block = page.locator(`[data-reply] [data-fence-preview="${kind}"]`).last();
    // A closed, empty render must not be mistaken for a usable preview.
    await append(`~~~${kind}\n${blank}\n~~~\n\n`);
    await expect(block.locator('pre')).toBeVisible();
    await append(`~~~${kind}\n${blank}`);
    await expect(block).toHaveCSS('height', '0px');
    await expect(block.locator('[data-fence-view]')).toHaveCount(0);
    await append(visible);
    await expect(block.locator('[data-fence-view]')).toBeVisible();
    await expect(block.locator('pre')).toBeHidden();
  });
}

test('Streaming preview headers never flash an empty code card between batches', async ({
  page
}) => {
  await page.goto(fixture.url + 'conversation-style.html?text-stream');
  const append = streamBatch(page.getByTestId('stream-text'));
  const reply = page.locator('[data-reply]');
  await append('### Panel');
  const height = () => reply.evaluate((el) => el.getBoundingClientRect().height);
  const initial = await height();
  for (const fragment of ['\n\n~~~', 'ui', '/t', 'sx', '\nexport default function Panel(){']) {
    await append(fragment);
    await expect(reply.locator('[data-code-block]:visible')).toHaveCount(0);
    expect(await height()).toBe(initial);
  }
  await append('return <p>Ready</p>}\n~~~\n\n```ma');
  await expect(reply.getByText('Ready', { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(reply.locator('pre:visible')).toHaveCount(0);
  await append('ke\nall: build\n```\n\n~~~');
  await expect(reply.locator('pre:visible')).toHaveText('all: build');
  await page.getByTestId('finish-text').click();
  await expect(reply.locator('pre:visible')).toHaveCount(2);
});

test('Live formulas and diagrams reveal only their first valid preview', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(fixture.url + 'conversation-style.html?text-stream');
  const append = streamBatch(page.getByTestId('stream-text'));
  const reply = page.locator('[data-reply]');
  const events = await page.evaluateHandle(() => {
    const starts: string[] = [];
    document.addEventListener('animationstart', (event) => {
      const node = event.target as Element;
      if (node.closest('.markdown-math,.markdown-mermaid'))
        starts.push(node.className + ' ' + getComputedStyle(node).animationDuration);
    });
    return starts;
  });
  await append('~~~math\n\\frac{1}{2}');
  await expect.poll(() => events.jsonValue()).toEqual(['markdown-math 0.56s']);
  await append(' + \\frac{3}{4}');
  await expect(reply.locator('math mfrac')).toHaveCount(2);
  await append('\n~~~\n\n~~~mermaid\nflowchart LR\n A --> B\n');
  const diagram = reply.locator('.markdown-mermaid');
  await expect(diagram).toBeVisible();
  await expect(diagram).not.toHaveAttribute('data-streaming-reveal', '');
  await append(' B --> C\n~~~');
  await expect(diagram.locator('svg')).toContainText('C');
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  expect(await events.jsonValue()).toEqual(['markdown-math 0.56s', 'markdown-mermaid 0.56s']);
});

test('Open Mermaid prefixes keep their scale until the closing fence', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 420 });
  await page.goto(fixture.url + 'conversation-style.html?text-stream');
  const append = streamBatch(page.getByTestId('stream-text'));
  const svg = page.locator('[data-reply] .markdown-mermaid svg');
  const scale = () =>
    svg.evaluate(
      (node: SVGSVGElement) => node.getBoundingClientRect().height / node.viewBox.baseVal.height
    );
  await append('~~~mermaid\nflowchart TD\n A --> B --> C --> D --> E --> F --> G\n');
  await expect(svg).toBeVisible();
  expect(await scale()).toBeCloseTo(1, 2);
  await append(' G --> H\n');
  await expect(svg).toContainText('H');
  expect(await scale()).toBeCloseTo(1, 2);
  await append('~~~\n');
  await expect.poll(scale).toBeCloseTo(0.8, 2);
});

test('Dense diagram replies yield between batches and survive replacement', async ({ page }) => {
  await page.goto(fixture.url + 'conversation-style.html?text-stream');
  const input = page.getByTestId('stream-text');
  const diagrams = page.locator('[data-reply] .markdown-mermaid svg');
  const contents = Array.from(
    { length: 12 },
    (_, i) => '~~~mermaid\nflowchart LR\n A[Start ' + i + '] --> B[Done]\n~~~\n\n'
  ).join('');
  await input.evaluate((textarea: HTMLTextAreaElement, text) => {
    textarea.value = text;
    textarea.dispatchEvent(new Event('input'));
  }, contents);
  await expect(diagrams).toHaveCount(12);
  const toggle = page.getByTestId('toggle-stream');
  await toggle.click();
  await expect(diagrams).toHaveCount(0);
  // Replace the reply before the renderer loads, not just between batches.
  const detachedReads = await toggle.evaluate(async (button: HTMLButtonElement) => {
    button.click();
    await Promise.resolve();
    const blocks = document.querySelectorAll<HTMLElement>(
      '[data-reply] [data-fence-preview="mermaid"]'
    );
    let reads = 0;
    for (const block of blocks) {
      const measure = block.getBoundingClientRect.bind(block);
      block.getBoundingClientRect = () => {
        if (!block.isConnected) reads++;
        return measure();
      };
    }
    button.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    return { mounted: blocks.length, reads };
  });
  expect(detachedReads).toEqual({ mounted: 12, reads: 0 });
  // Watch a warm remount so lazy module loading cannot masquerade as a yield.
  const { count, staleYields } = await toggle.evaluate(async (button: HTMLButtonElement) => {
    let staleYields = 0;
    let removed = false;
    // The first yield queues a task before the observer unmounts the reply.
    Object.defineProperty(window, 'scheduler', {
      configurable: true,
      value: {
        yield() {
          if (removed) staleYields++;
          return new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
    });
    const count = await new Promise<number>((resolve) => {
      const selector = '[data-reply] .markdown-mermaid svg';
      const observer = new MutationObserver(() => {
        const n = document.querySelectorAll(selector).length;
        if (!n) return;
        observer.disconnect();
        queueMicrotask(() => {
          resolve(document.querySelectorAll(selector).length);
          removed = true;
          button.click();
        });
      });
      observer.observe(document.body, { childList: true, subtree: true });
      button.click();
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    Reflect.deleteProperty(window, 'scheduler');
    return { count, staleYields };
  });
  expect(count).toBeLessThan(12);
  expect(staleYields).toBe(0);
  await expect(diagrams).toHaveCount(0);
  await toggle.click();
  await expect(diagrams).toHaveCount(12);
  for (let i = 0; i < 12; i++) await expect(diagrams.nth(i)).toContainText('Start ' + i);
  await expect(page.locator('[data-reply] pre:visible')).toHaveCount(0);
});

test('Streaming replies reveal each ready preview without exposing fenced source', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 900, height: 780 });
  await page.goto(`${fixture.url}conversation-style.html?streaming-previews&theme=dark`);
  const reply = page.locator('.assistant_message .agent-markdown');
  const interactive = reply.locator('[data-fence-preview="interactive"]');
  const openPreview = interactive.getByRole('button', { name: '在新标签页打开预览' });
  const output = interactive.locator('.markdown-interactive output');
  await expect(reply.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(reply.locator('.markdown-math math')).toBeVisible();
  await expect(interactive).toBeHidden();
  await expect(interactive).toHaveCSS('height', '0px');
  await expect(reply.locator('pre:visible')).toHaveCount(0);
  await expect(reply.locator('.markdown-interactive')).toBeHidden();
  await page.evaluate(() => document.fonts.ready);
  await reply.screenshot({ path: info.outputPath('preview-streaming.png') });

  // The surrounding reply is still quotable while its previews are streaming.
  async function selectText(selector: string): Promise<void> {
    await reply
      .locator(selector)
      .first()
      .evaluate((element) => {
        const selection = window.getSelection()!;
        const range = document.createRange();
        range.selectNodeContents(element);
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      });
  }
  const quote = page.getByRole('button', { name: '引用', exact: true });
  await selectText(':scope > p');
  await expect(quote).toBeVisible();

  await page.getByRole('button', { name: 'Stream preview reply' }).click();
  await expect(output).toBeVisible({ timeout: 15_000 });
  await expect(interactive).toBeVisible();
  await expect(openPreview).toHaveCount(0);
  await expect(reply.locator('pre:visible')).toHaveCount(0);
  const copy = interactive.getByRole('button', { name: '复制代码' });
  await copy.focus();
  await expect(copy).toBeFocused();
  // A streamed closing marker arrives without moving the reader's focus.
  await page
    .getByRole('button', { name: 'Finish preview reply' })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(reply.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(reply.locator('.markdown-math math')).toBeVisible();
  await expect(output).toBeVisible();
  await expect(openPreview).toBeEnabled();
  await expect(copy).toBeFocused();
  await expect(reply.locator('pre:visible')).toHaveCount(0);
  await reply.screenshot({ path: info.outputPath('preview-ready.png') });
});

function luminance(color: string) {
  const [r, g, b] = resolvedColorToHex(color)
    .slice(1)
    .match(/../gu)!
    .map((hex) => {
      const channel = parseInt(hex, 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(first: string, second: string) {
  const values = [luminance(first), luminance(second)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

for (const [name, theme, width] of [
  ['light', 'daylight', 1280],
  ['dark', 'dark', 1280],
  ['mobile', 'daylight', 390],
  ['narrow', 'dark', 320]
] as const) {
  test(`Conversation Markdown reading hierarchy: ${name}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture.url}conversation-style.html?markdown-presentation&theme=${theme}`);
    await page.evaluate(() => document.fonts.ready);
    const timeline = page.locator('.conversation-timeline');
    const reply = timeline.locator('.assistant_message .agent-markdown');
    const file = reply.getByRole('link', { name: 'src/tasks.ts' });
    await expect(file).toHaveAttribute('data-workspace-file', 'src/tasks.ts');
    await expect(file).toHaveCSS('text-decoration-line', 'underline');
    const emphasis = reply.locator(':scope > p > strong');
    await expect(emphasis).toHaveText(['待办任务筛选', '筛选结果保留原始顺序。']);
    await expect(emphasis.first()).toHaveCSS('font-weight', '600');
    await expect(emphasis.first()).toHaveCSS('font-synthesis-weight', 'auto');
    const inlineCode = reply.locator('p > code').filter({ hasText: /^title$/u });
    const proseFont = await reply.evaluate((el) => getComputedStyle(el).fontFamily);
    await expect(inlineCode).toHaveCSS('font-family', proseFont);
    const snippet = await reply
      .locator('pre code')
      .first()
      .evaluate((el) => {
        const style = getComputedStyle(el);
        const context = document.createElement('canvas').getContext('2d')!;
        context.font = style.font;
        return {
          family: style.fontFamily,
          narrow: context.measureText('iiii').width,
          wide: context.measureText('WWWW').width
        };
      });
    expect(snippet.family).not.toContain('Courier New');
    expect(snippet.narrow).toBeCloseTo(snippet.wide, 1);
    const inline = await inlineCode.evaluate((element) => {
      const code = getComputedStyle(element);
      return {
        text: code.color,
        fill: code.backgroundColor,
        prose: getComputedStyle(element.parentElement!).color,
        canvas: getComputedStyle(element.closest('main')!).backgroundColor
      };
    });
    expect(inline.text).toBe(inline.prose);
    expect(contrast(inline.text, inline.fill)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(inline.fill, inline.canvas)).toBeGreaterThanOrEqual(1.15);

    const heading = reply.getByRole('heading', { name: '验证结果' });
    await expect(heading).toHaveCSS('font-synthesis-weight', 'auto');
    const titleColor = await heading.evaluate((node) => getComputedStyle(node).color);
    const dark = theme === 'dark';
    const checked = reply.getByRole('checkbox', { name: '单元测试通过' });
    await expect(checked).toBeChecked();
    await expect(reply.locator('.task-list-item strong')).toHaveCSS('font-weight', '600');
    await expect(reply.getByRole('checkbox', { name: '真机验证' })).not.toBeChecked();
    await expect(checked).toHaveCSS(
      'accent-color',
      await emphasis.first().evaluate((el) => getComputedStyle(el).color)
    );
    await expect(reply.getByRole('heading', { name: '检查清单' })).toHaveCSS('font-weight', '600');
    await expect(inlineCode).toHaveCSS('font-size', '13px');
    await expect(reply.locator('pre code.language-Text')).toHaveCSS('font-size', '13px');
    expect(resolvedColorToHex(titleColor)).toBe(dark ? '#edf1f6' : '#15243b');
    expect(contrast(titleColor, inline.canvas)).toBeGreaterThanOrEqual(4.5);
    for (const node of await emphasis.all()) {
      const color = await node.evaluate((element) => getComputedStyle(element).color);
      expect(resolvedColorToHex(color)).toBe(dark ? '#c3d5e8' : '#385b80');
      expect(contrast(color, inline.canvas)).toBeGreaterThanOrEqual(4.5);
    }
    const time = await timeline
      .locator('.assistant_message time')
      .evaluate((node) => getComputedStyle(node).color);
    expect(resolvedColorToHex(time)).toBe(dark ? '#a3a3a3' : '#64748b');
    expect(contrast(time, inline.canvas)).toBeGreaterThanOrEqual(4.5);
    const plain = await reply.locator('pre code.language-Text').evaluate((node) => ({
      color: getComputedStyle(node).color,
      fill: getComputedStyle(node.closest('[data-code-block]')!).backgroundColor
    }));
    expect(plain.color).toBe(inline.prose);
    expect(resolvedColorToHex(plain.fill)).toBe(dark ? '#222222' : '#f0f4f9');
    expect(contrast(plain.color, plain.fill)).toBeGreaterThanOrEqual(4.5);
    const neutral = await reply.evaluate((root) => ({
      marker: getComputedStyle(root.querySelector('li')!, '::marker').color,
      label: getComputedStyle(root.querySelector('.agent-markdown-code-language')!).color,
      quote: getComputedStyle(root.querySelector('blockquote')!).color
    }));
    expect(neutral.marker).toBe(neutral.quote);
    expect(neutral.label).toBe(neutral.quote);
    const size = await reply.evaluate((root) => {
      const font = (el: Element) => parseFloat(getComputedStyle(el).fontSize);
      return {
        heading: font(root.querySelector('h2')!),
        body: font(root),
        snippet: font(root.querySelector('pre code')!),
        label: font(root.querySelector('.agent-markdown-code-language')!)
      };
    });
    expect(size.heading).toBeGreaterThan(size.body);
    expect(size.heading).toBe(16);
    expect(size.snippet).toBeGreaterThan(size.label);
    expect(size.snippet).toBeLessThanOrEqual(size.body);
    const spacing = await heading.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        before: bounds.top - element.previousElementSibling!.getBoundingClientRect().bottom,
        after: element.nextElementSibling!.getBoundingClientRect().top - bounds.bottom
      };
    });
    expect(spacing.before).toBeGreaterThan(spacing.after);
    await expect(file.locator('code')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const quote = reply.locator(':scope > blockquote').filter({ hasText: '只读取任务列表' });
    await expect(quote).toHaveCSS('font-size', '13px');
    await expect(quote).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

    const table = reply.getByRole('table');
    const header = table.getByRole('columnheader').first();
    await expect(header).toHaveCSS('font-weight', '600');
    await expect(header).toHaveCSS('font-size', '13px');
    await expect(table.getByRole('cell').first()).toHaveCSS('font-size', '13px');
    await expect(table.locator('tbody tr').nth(1)).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)'
    );
    const tableCode = table.locator('code').first();
    await expect(tableCode).toHaveCSS('font-size', '13px');
    await expect(tableCode).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(tableCode).toHaveCSS('padding', '0px');
    const styles = await table.evaluate((element) => {
      const head = getComputedStyle(element.querySelector('th')!);
      const canvas = getComputedStyle(element.closest('main')!).backgroundColor;
      return {
        canvas,
        quote: getComputedStyle(element.parentElement!.querySelector('blockquote')!).color,
        heading: head.color,
        tint: head.backgroundColor,
        body: getComputedStyle(element.querySelector('td')!).backgroundColor,
        scrolls: element.scrollWidth > element.clientWidth,
        pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth
      };
    });
    expect(styles.tint).not.toBe(styles.body);
    for (const [foreground, background] of [
      [styles.heading, styles.tint],
      [styles.quote, styles.canvas]
    ] as const) {
      expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
    }
    expect(styles.pageFits).toBe(true);
    if (name === 'narrow') {
      expect(styles.scrolls).toBe(true);
      await table.evaluate((element) => (element.scrollLeft = element.scrollWidth));
      expect(await table.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
      await table.evaluate((element) => (element.scrollLeft = 0));
    }

    const widths = await reply.evaluate((element) => {
      const widthOf = (child: Element | null) => child?.getBoundingClientRect().width;
      return {
        reply: element.getBoundingClientRect().width,
        prose: widthOf(element.querySelector(':scope > p')),
        list: widthOf(element.querySelector(':scope > ol')),
        quote: widthOf(element.querySelector(':scope > blockquote:not(:has([data-code-block]))')),
        code: widthOf(
          element.querySelector(':scope > [data-code-block]:has(.language-typescript)')
        ),
        plain: widthOf(element.querySelector(':scope > [data-code-block]:has(.language-Text)')),
        codeQuote: widthOf(element.querySelector(':scope > blockquote:has([data-code-block])'))
      };
    });
    expect(widths.prose).toBeCloseTo(widths.reply, 0);
    expect(widths.list).toBeCloseTo(widths.reply, 0);
    expect(widths.quote).toBeCloseTo(widths.reply, 0);
    expect(widths.code).toBeCloseTo(widths.reply, 0);
    expect(widths.plain).toBeCloseTo(widths.reply, 0);
    expect(widths.codeQuote).toBeCloseTo(widths.reply, 0);
    await timeline.screenshot({ path: testInfo.outputPath(`markdown-${name}.png`) });
  });
}

test('Conversation Markdown table and inline code follow the applied custom theme', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-style.html?markdown-presentation&theme=daylight`);
  const header = page.getByRole('columnheader', { name: '场景' });
  await expect(header).toBeVisible();
  const previous = await header.evaluate((element) => getComputedStyle(element).backgroundColor);
  const emphasis = page.locator('.assistant_message p > strong').first();
  const originalColor = await emphasis.evaluate((element) => getComputedStyle(element).color);
  await page.evaluate(async (origin) => {
    const { themePreferenceService } = await import(
      `${origin}/packages/web-core/src/service/theme-preference-service.ts`
    );
    const theme = themePreferenceService();
    const source = JSON.parse(theme.builtinSource('daylight', 'Plum'));
    source.colors['--mar-link-text'] = '#982b67';
    source.colors['--mar-conversation-code'] = '#dbeee5';
    const saved = theme.saveCustomTheme(JSON.stringify(source));
    theme.setTheme(saved.id);
  }, new URL(fixture.url).origin);
  await expect(page.getByRole('link', { name: 'src/tasks.ts' })).toHaveCSS(
    'color',
    'rgb(152, 43, 103)'
  );
  await expect(header).not.toHaveCSS('background-color', previous);
  await expect(emphasis).not.toHaveCSS('color', originalColor);
  await expect(page.getByRole('checkbox', { name: '单元测试通过' })).toHaveCSS(
    'accent-color',
    await emphasis.evaluate((el) => getComputedStyle(el).color)
  );
  const inlineCode = page.locator('.assistant_message p > code').filter({ hasText: /^title$/u });
  const fill = await inlineCode.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(resolvedColorToHex(fill)).toBe('#cbded7');
  await page.evaluate(async (origin) => {
    const { themePreferenceService } = await import(
      `${origin}/packages/web-core/src/service/theme-preference-service.ts`
    );
    themePreferenceService().setTheme('daylight');
  }, new URL(fixture.url).origin);
  await expect(emphasis).toHaveCSS('color', originalColor);
});

test('A mounted reply chart follows edits to the active custom palette', async ({ page }) => {
  await page.goto(
    `${fixture.url}conversation-style.html?markdown-presentation&chart-theme&theme=daylight`
  );
  const title = page
    .locator('.assistant_message .markdown-interactive')
    .getByText('count', { exact: true });
  await expect(title).toBeVisible({ timeout: 15_000 });
  for (const color of ['#54236a', '#064c5c']) {
    await page.evaluate(
      async ({ origin, color }) => {
        const { themePreferenceService } = await import(
          `${origin}/packages/web-core/src/service/theme-preference-service.ts`
        );
        const theme = themePreferenceService();
        const active = theme.customThemes.value.find(
          ({ id }: { id: string }) => id === theme.theme.value
        );
        const source = JSON.parse(
          active?.source ?? theme.builtinSource('daylight', 'Chart palette')
        );
        source.colors['--mar-text-primary'] = color;
        const saved = theme.saveCustomTheme(JSON.stringify(source), active?.id);
        if (!active) theme.setTheme(saved.id);
      },
      { origin: new URL(fixture.url).origin, color }
    );
    await expect
      .poll(async () =>
        resolvedColorToHex(await title.evaluate((el) => getComputedStyle(el).color))
      )
      .toBe(color);
  }
});

test('copying a user message with an image only copies the message text', async ({ page }) => {
  await grantClipboardPermissions(page.context());
  await page.goto(`${fixture.url}conversation-style.html?user-message-copy`);
  const messages = page.locator('.conversation-timeline .user_message');
  await expect(messages).toHaveCount(3);
  for (const message of await messages.all()) {
    const image = message.locator(
      '.conversation-file-attachments img, .conversation-user-image-attachments img'
    );
    await expect(image).toBeVisible();
    await expect(image).toHaveJSProperty('naturalWidth', 1);
    await expect(image).toHaveCSS('opacity', '1');
  }
  const copy = messages.first().locator('.conversation-message-action');
  await copy.click();
  await expect(copy.locator('[data-mar-icon="check"]')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'Review the **screenshot**.'
  );
  for (const message of [messages.nth(1), messages.nth(2)]) {
    await expect(message.locator('.conversation-message-action')).toHaveCount(0);
    const attachmentOffset = await message.evaluate((card) => {
      const attachments = card.querySelector(
        '.conversation-file-attachments, .conversation-user-image-attachments'
      )!;
      const { borderTopWidth, paddingTop } = getComputedStyle(card);
      return (
        attachments.getBoundingClientRect().top -
        card.getBoundingClientRect().top -
        parseFloat(borderTopWidth) -
        parseFloat(paddingTop)
      );
    });
    expect(attachmentOffset).toBeCloseTo(0, 1);
  }
});

for (const [width, theme, peerGoal] of [
  [1280, 'dark', false],
  [320, 'daylight', true]
] as const) {
  test(`Goal heading, references, body and attachments are evenly spaced at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}conversation-style.html?goal-references&theme=${theme}${peerGoal ? '&peer-goal' : ''}`
    );
    const message = page.locator('.conversation-timeline .user_message');
    const heading = message.locator('.conversation-item-heading');
    const references = message.locator('.message-reference-tags');
    const tags = references.locator('.message-reference-tag');
    const quote = references.locator('blockquote');
    const body = message.locator('.conversation-message');
    const attachments = message.locator('.conversation-file-attachments');
    await expect(heading).toHaveText(
      peerGoal
        ? 'Goal started · From another session Workspace review and follow-up'
        : 'Goal started'
    );
    if (peerGoal)
      await expect(heading.locator('strong')).toHaveAttribute('aria-description', /review/u);
    else await expect(heading.locator('strong')).not.toHaveAttribute('aria-description');
    await expect(tags).toHaveText([/Review workspace updates/u, 'tasks.ts', 'components']);
    await expect(quote).toContainText('Check the initialization order.');
    await expect(body).toHaveText('Follow up on the review.');
    await expect(attachments.getByRole('button', { name: /checklist\.txt/u })).toBeVisible();
    const [card, title, context, text, files] = await Promise.all(
      [message, heading, references, body, attachments].map((locator) => locator.boundingBox())
    );
    const headingGap = context!.y - (title!.y + title!.height);
    const bodyGap = text!.y - (context!.y + context!.height);
    expect(await heading.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
      title!.width + 1
    );
    expect(headingGap).toBeGreaterThan(0);
    expect(bodyGap).toBeCloseTo(headingGap, 1);
    expect(files!.y - (text!.y + text!.height)).toBeCloseTo(headingGap, 1);
    for (const reference of [...(await tags.all()), quote]) {
      const box = (await reference.boundingBox())!;
      expect(box.x + box.width).toBeLessThan(card!.x + card!.width);
    }
    await message.screenshot({ path: testInfo.outputPath(`goal-references-${width}.png`) });
  });
}

test('Conversation binary attachment renders its own file icon in both color themes', async ({
  page
}, testInfo) => {
  for (const theme of ['daylight', 'dark']) {
    await page.goto(`${fixture.url}conversation-style.html?binary-attachment&theme=${theme}`);
    const attachments = page.locator('.conversation-timeline .conversation-file-attachments');
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const [name, id] of [
        [/firmware\.bin/u, 'binary'],
        [/notes\.txt/u, 'txt']
      ] as const) {
        const attachment = attachments.getByRole('button', { name });
        await attachment.click({ trial: true });
        const icon = attachment.locator('.mar-file-icon svg');
        await expect(icon).toBeVisible();
        const symbol = icon.locator('use');
        await expect(symbol).toHaveAttribute('href', new RegExp(`#mar-file-${id}$`, 'u'));
        await expect
          .poll(() => symbol.evaluate((node: SVGUseElement) => node.getBBox().width))
          .toBeGreaterThan(0);
        // The attachment icon is 1rem, which follows the desktop root font size.
        const size = await icon.evaluate((node) => {
          const { width, height } = node.getBoundingClientRect();
          const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
          return { width, height, rem };
        });
        expect(size.width).toBeCloseTo(size.rem, 1);
        expect(size.height).toBeCloseTo(size.rem, 1);
      }
      await page.mouse.move(0, 0);
      await attachments.screenshot({
        path: testInfo.outputPath(`binary-attachment-${theme}-${width}.png`)
      });
    }
  }
});

const source = [
  '// Preserve original whitespace when copying.',
  'type Task = { title: string; completed: boolean };',
  'const docs = "https://example.invalid/documentation/a-very-long-unbroken-path-that-stays-on-one-source-line-without-changing-the-original-copied-code";',
  '',
  'export function pendingTitles(tasks: Task[]): string[] {',
  '  return tasks.filter((task) => !task.completed).map((task) => task.title);',
  '}',
  ''
].join('\n');

for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`Conversation code headers, original copy and local scrolling at ${width}px ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 1000 });
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (text: string) => {
              (window as Window & { copiedCode?: string }).copiedCode = text;
            }
          }
        });
      });
      await page.goto(
        `${fixture.url}conversation-style.html?markdown-blocks&theme=${theme}&language=${width === 390 ? 'zh-CN' : 'en-US'}`
      );
      const timeline = page.locator('.conversation-timeline');
      const user = timeline.locator('.user_message');
      await expect(user.locator('.conversation-item-heading')).toHaveCount(0);
      await expect(user.locator('.conversation-message')).toContainText('待办任务');
      await expect(user.locator('.conversation-message-action')).toHaveCount(1);
      const reply = timeline.locator('.assistant_message .agent-markdown');
      const webLink = reply.getByRole('link', { name: 'the documentation' });
      const fileLink = reply.getByRole('link', { name: 'src/tasks.ts' });
      const linkColor = theme === 'daylight' ? 'rgb(23, 78, 158)' : 'rgb(117, 183, 255)';
      await expect(webLink).toHaveAttribute('href', 'https://example.invalid/docs');
      await expect(fileLink).toHaveAttribute('data-workspace-file', 'src/tasks.ts');
      for (const link of [webLink, fileLink]) {
        await expect(link).toHaveCSS('color', linkColor);
        await expect(link).toHaveCSS('text-decoration-line', 'underline');
      }
      await expect(fileLink.locator('code')).toHaveCSS('color', linkColor);
      await webLink.focus();
      await expect(webLink).toHaveCSS('outline-style', 'solid');
      await webLink.hover();
      await expect(webLink).toHaveCSS(
        'color',
        theme === 'daylight' ? 'rgb(18, 58, 120)' : 'rgb(162, 206, 255)'
      );
      const blocks = timeline.locator('[data-code-block]');
      await expect(blocks).toHaveCount(2);
      const block = blocks.first();
      const header = block.locator('.agent-markdown-code-header');
      await expect(header.locator('.agent-markdown-code-language')).toHaveText('typescript');
      const copy = header.locator('[data-code-copy]');
      await expect(copy).toBeVisible();
      await expect(copy).toHaveCSS('opacity', '1');
      await expect(copy).toHaveCSS('width', width === 390 ? '28px' : '24px');
      await copy.focus();
      await expect(copy).toBeFocused();
      await expect(copy).toHaveCSS('outline-style', 'solid');
      await copy.press('Enter');
      await expect
        .poll(() => page.evaluate(() => (window as Window & { copiedCode?: string }).copiedCode))
        .toBe(source);
      await expect(block.locator('pre code')).toHaveText(source);
      const geometry = await block.evaluate((element) => {
        const pre = element.querySelector('pre')!;
        const heading = element.querySelector('.agent-markdown-code-header')!;
        const action = element.querySelector('[data-code-copy]')!;
        return {
          headingBottom: heading.getBoundingClientRect().bottom,
          bodyTop: pre.getBoundingClientRect().top,
          actionRight: action.getBoundingClientRect().right,
          blockRight: element.getBoundingClientRect().right,
          contentLeft:
            pre.getBoundingClientRect().left + parseFloat(getComputedStyle(pre).paddingLeft),
          languageLeft: element
            .querySelector('.agent-markdown-code-language')!
            .getBoundingClientRect().left,
          scrollWidth: pre.scrollWidth,
          clientWidth: pre.clientWidth,
          scrollHeight: pre.scrollHeight,
          clientHeight: pre.clientHeight,
          pageWidth: document.documentElement.scrollWidth,
          viewport: document.documentElement.clientWidth
        };
      });
      expect(geometry.headingBottom).toBeLessThanOrEqual(geometry.bodyTop);
      expect(geometry.actionRight).toBeLessThan(geometry.blockRight);
      expect(geometry.languageLeft).toBeCloseTo(geometry.contentLeft, 1);
      expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.viewport);
      const pre = block.locator('pre');
      await expect(pre).toHaveCSS('white-space', 'pre');
      await expect(pre).toHaveCSS('overflow-x', 'auto');
      expect(geometry.scrollWidth).toBeGreaterThan(geometry.clientWidth);
      expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.clientHeight + 1);
      if (width === 1280) {
        const shortCode = await blocks
          .nth(1)
          .locator('pre')
          .evaluate((element) => ({
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth
          }));
        expect(shortCode.scrollWidth).toBeLessThanOrEqual(shortCode.clientWidth + 1);
      }
      const headerBefore = await header.boundingBox();
      const copyBefore = await copy.boundingBox();
      expect(
        await pre.evaluate((element) => {
          element.scrollLeft = element.scrollWidth;
          return element.scrollLeft;
        })
      ).toBeGreaterThan(0);
      expect((await header.boundingBox())!.x).toBeCloseTo(headerBefore!.x, 1);
      expect((await copy.boundingBox())!.x).toBeCloseTo(copyBefore!.x, 1);
      await pre.evaluate((element) => {
        element.scrollLeft = 0;
      });
      const keywordColor = await block
        .locator('.hljs-keyword')
        .first()
        .evaluate((element) => getComputedStyle(element).color);
      expect(keywordColor).toBe(theme === 'daylight' ? 'rgb(101, 67, 165)' : 'rgb(155, 188, 242)');
      await expect(block.locator('.hljs-title.function_').first()).toHaveCSS(
        'color',
        theme === 'daylight' ? 'rgb(36, 86, 166)' : 'rgb(220, 192, 141)'
      );
      await expect(blocks.nth(1).locator('.agent-markdown-code-language')).toHaveText(
        width === 390 ? '代码' : 'Code'
      );
      await expect(blocks.nth(1)).toHaveCSS(
        'background-color',
        theme === 'daylight' ? 'rgb(240, 244, 249)' : 'rgb(34, 34, 34)'
      );
      await copy.blur();
      await page.mouse.move(0, 0);
      await expect(copy).not.toHaveAttribute('data-copied', 'true');
      await timeline.screenshot({
        path: testInfo.outputPath(`conversation-code-${width}-${theme}.png`)
      });

      // Registered surface tokens and the shared syntax palette remain live CSS consumers.
      await block.evaluate((element) => {
        element.style.setProperty('--mar-ui-fill-subtle', 'rgb(30, 40, 50)');
        element.style.setProperty('--mar-editor-keyword', 'rgb(90, 180, 210)');
      });
      await expect(block).toHaveCSS('background-color', 'rgb(30, 40, 50)');
      await expect(block.locator('.hljs-keyword').first()).toHaveCSS('color', 'rgb(90, 180, 210)');
    });
  }
}

test('Conversation code labels react to locale and replacement without executing code or language metadata', async ({
  page
}) => {
  await page.goto(`${fixture.url}conversation-style.html?markdown-blocks&theme=daylight`);
  const labels = page.locator('.agent-markdown-code-language');
  await expect(labels).toHaveText(['typescript', 'Code']);
  await page.getByTestId('markdown-chinese').click();
  await expect(labels).toHaveText(['typescript', '代码']);
  await page.getByTestId('markdown-english').click();
  await expect(labels).toHaveText(['typescript', 'Code']);
  await page.getByTestId('markdown-replace').click();
  await expect(labels).toHaveText(['<img', 'ts']);
  await expect(page.locator('.agent-markdown img, .agent-markdown script')).toHaveCount(0);
  await expect(page.locator('.agent-markdown pre code').first()).toHaveText(
    '<script>window.markdownExecuted = true</script>\n'
  );
  expect(
    await page.evaluate(() => (window as Window & { markdownExecuted?: boolean }).markdownExecuted)
  ).toBeUndefined();
  await expect(page.locator('.agent-markdown pre code').nth(1)).toHaveText(
    'const next = "updated";\n'
  );
  await expect(page.locator('[data-code-copy]')).toHaveCount(2);
  await expect(page.locator('.agent-markdown .hljs-string')).toHaveCSS('color', 'rgb(9, 103, 94)');
});
