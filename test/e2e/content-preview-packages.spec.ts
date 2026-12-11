import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import { grantClipboardPermissions } from './support/clipboard.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/code-editor/src/CodeFileEditor.vue
// @test-covers packages/code-editor/src/CodeDiffView.vue
// @test-covers packages/code-editor/src/util/code-diff.ts
// @test-covers packages/markdown-preview/src/MarkdownPreview.vue
// @test-covers packages/markdown-preview/src/RichMarkdownPreview.vue
// @test-covers packages/markdown-preview/src/util/markdown-math.ts
// @test-covers packages/markdown-preview/src/chart/chart-frame-client.ts
// @test-covers packages/markdown-preview/src/chart/chart-frame-runtime.ts

const entry = 'package-fixtures/content-preview-packages.html';
const requireFromConsumer = createRequire(
  new URL('../../packages/web-core/package.json', import.meta.url)
);
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;

test.beforeAll(async () => {
  fixture = await startCustomThemeFixture(`test/e2e/support/${entry}`, {
    aliases: [
      '@myagentroam/code-editor/editor',
      '@myagentroam/code-editor/diff',
      '@myagentroam/code-editor/diff-model',
      '@myagentroam/code-editor/text-search',
      '@myagentroam/markdown-preview/document',
      '@myagentroam/markdown-preview/rich'
    ].map((find) => ({ find, replacement: requireFromConsumer.resolve(find) }))
  });
});
test.afterAll(async () => fixture?.close());

test('The editor and both Diff modes work without a workspace host', async ({ page }) => {
  await page.goto(fixture.url + entry);
  const editor = page.getByRole('textbox', { name: 'Source editor' });
  await expect(editor).not.toBeEditable();
  await page.getByRole('button', { name: 'Enable editing' }).click();
  await expect(editor).toBeEditable();
  await editor.press('End');
  await editor.pressSequentially(' // local edit');
  await expect(page.locator('#source-value')).toHaveText('const before = 1; // local edit');

  const diff = page.locator('#diff');
  await expect(diff.getByText('+const after = 2;')).toBeVisible();
  await page.getByRole('button', { name: 'Toggle Diff' }).click();
  await expect(diff.getByLabel('Full text diff')).toContainText('const before = 1;');
  await expect(diff.locator('mark')).toHaveText('after');
  await expect(diff.getByLabel('Diff minimap')).toBeVisible();
});

test('The editor relocalizes an open search panel without dropping its query or draft', async ({
  page
}) => {
  await page.goto(fixture.url + entry);
  await page.getByRole('button', { name: 'Enable editing' }).click();
  const editor = page.getByRole('textbox', { name: 'Source editor' });
  await editor.press('End');
  await editor.pressSequentially(' // draft');
  await editor.press('Control+f');
  const search = page.getByRole('search', { name: 'Find in file' });
  await search.getByRole('textbox', { name: 'Find' }).fill('draft');
  await page.getByRole('button', { name: 'Switch editor language' }).click();
  const localizedSearch = page.getByRole('search', { name: '文件内查找' });
  await expect(localizedSearch.getByRole('textbox', { name: '查找', exact: true })).toHaveValue(
    'draft'
  );
  await expect(localizedSearch.getByRole('button', { name: '下一个匹配项' })).toBeVisible();
  await expect(editor).toHaveText('const before = 1; // draft');
});

test('The Diff minimap updates when the patch changes without resizing its pane', async ({
  page
}) => {
  await page.goto(fixture.url + entry);
  await page.getByRole('button', { name: 'Toggle Diff' }).click();
  const viewport = page.locator('#diff .diff-minimap-viewport');
  await expect(viewport).toHaveCSS('height', /px$/);
  const fullHeight = await viewport.evaluate((node) => node.getBoundingClientRect().height);
  await page.getByRole('button', { name: 'Load longer Diff' }).click();
  await expect(page.locator('#diff .unified-diff-line-content').last()).toHaveText('Line 359');
  const mixed = page.locator('#diff .diff-minimap-row.is-mixed');
  await expect(mixed).toHaveText('const after = 2;');
  await expect(mixed).toHaveCSS('background-image', /^linear-gradient\(/u);
  await expect(mixed.locator(':scope > span')).toHaveCSS('color', 'rgb(0, 128, 0)');
  await expect
    .poll(() => viewport.evaluate((node) => node.getBoundingClientRect().height))
    .toBeLessThan(fullHeight / 2);
});

test('The working-tree Diff shows deleted lines when the new file is empty', async ({ page }) => {
  await page.goto(fixture.url + entry);
  await page.getByRole('button', { name: 'Load deletion Diff' }).click();
  const diff = page.getByLabel('Full text diff');
  await expect(diff.locator('.unified-diff-line.is-deleted')).toContainText('const before = 1;');
});

test('The Diff minimap mirrors Markdown headings and other source text without syntax markup', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?minimap=markdown`);
  const minimap = page.getByLabel('Diff minimap');
  const body = page.getByLabel('Full text diff');
  const lines = ['## Old heading', '## New heading', '<b>literal</b> & text'];
  await expect(body.locator('.unified-diff-line-content')).toHaveText(lines);
  await expect(minimap.locator('.diff-minimap-row')).toHaveText(lines);
  await expect(minimap.locator('.diff-minimap-row > span > *')).toHaveCount(0);
});

test('The Diff minimap treats unsupported files and deleted rows as literal text', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?minimap=plain`);
  const minimap = page.getByLabel('Diff minimap');
  await expect(minimap.locator('.diff-minimap-row')).toHaveText([
    '<b>literal</b> & text',
    'const after = 2;',
    '<b>literal</b> & text'
  ]);
  await expect(minimap.locator('b, .hljs-keyword')).toHaveCount(0);
});

test('Changing a Markdown tooltip adapter releases the original registration', async ({ page }) => {
  await page.goto(fixture.url + entry);
  const copy = page.locator('#rich').getByRole('button', { name: 'Copy code' });
  await expect(copy).toHaveAttribute('data-tooltip-owner', 'first');
  await page.getByRole('button', { name: 'Switch tooltip owner' }).click();
  await expect(copy).toHaveAttribute('data-tooltip-owner', 'second');
  await expect(page.locator('#tooltip-removed')).toHaveText('first');
});

test('Markdown patch tokens do not pick up a different background from the code editor palette', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?markdown-diff`);
  const code = page.locator('#rich code.language-diff');
  const addition = code.locator('.hljs-addition');
  const deletion = code.locator('.hljs-deletion');
  await expect(addition).toHaveText('+new');
  await expect(deletion).toHaveText('-old');
  await expect(addition).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(deletion).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('A rich Markdown image follows its current observer and loads normally without one', async ({
  page
}) => {
  await page.goto(fixture.url + entry);
  const image = page.getByRole('img', { name: 'Sample' });
  await expect(image).toBeAttached();
  await page.getByRole('button', { name: 'Switch image observer' }).click();
  await expect(image).toHaveAttribute('src', /#second$/);
  await page.getByRole('button', { name: 'Finish original image' }).click();
  await expect(image).toHaveAttribute('src', /#second$/);
  await page.getByRole('button', { name: 'Remove image observer' }).click();
  await expect(image).toHaveAttribute('src', /^data:image\/gif;base64,[^#]+$/);
});

test('Both Markdown views share safe rendering and leave file activation to the host', async ({
  page
}) => {
  await page.goto(fixture.url + entry);
  const document = page.locator('#document');
  const rich = page.locator('#rich');
  for (const [surface, source] of [
    [document, 'document'],
    [rich, 'rich']
  ] as const) {
    await expect(surface.getByRole('heading', { name: 'Heading' })).toBeVisible();
    await expect(surface.getByRole('checkbox')).toBeChecked();
    await expect(surface.locator('[data-test="raw-html"]')).toHaveCount(0);
    await expect(surface.getByRole('link', { name: 'Unsafe link' })).toHaveCount(0);
    await surface.getByRole('link', { name: 'Open notes' }).click();
    await expect(page.locator('#opened-file')).toHaveText(`${source}:docs/notes.md`);
  }
  await expect(page.locator('#render-status')).toHaveText('ready');
  await expect(document.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(rich.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(rich.locator('pre > code')).toBeHidden();
});

test('Mermaid replies show a placeholder while streaming and source on failure', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?streaming-mermaid`);
  const rich = page.locator('#rich');
  await expect(rich.getByText('Loading Mermaid diagram…')).toBeVisible();
  await expect(rich.locator('pre > code')).toBeHidden();
  await expect(rich.getByRole('button', { name: 'Copy code' })).toHaveCount(0);
  await expect(rich.locator('.markdown-mermaid svg')).toHaveCount(0);

  await page.getByRole('button', { name: 'Finish reply' }).click();
  await expect(rich.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(rich.getByText('Loading Mermaid diagram…')).toBeHidden();
  await expect(rich.getByRole('button', { name: 'Copy code' })).toHaveCSS('opacity', '0');
  await rich.getByRole('button', { name: 'Copy code' }).focus();
  await expect(rich.getByRole('button', { name: 'Copy code' })).toHaveCSS('opacity', '1');
  await expect(rich.locator('[data-code-block]')).toHaveCSS('border-top-width', '0px');

  await page.getByRole('button', { name: 'Replace diagrams' }).click();
  await expect(rich.locator('.markdown-mermaid svg')).toHaveCount(1);
  await expect(rich.locator('.markdown-mermaid svg')).toContainText('Next');
  await expect(rich.locator('pre > code').filter({ hasText: 'Invalid diagram' })).toBeVisible();
});

test('Preview copy reads the original Vega-Lite, Mermaid and math sources', async ({
  page,
  browserName
}) => {
  await grantClipboardPermissions(page.context());
  // WebKit does not let the test read the OS clipboard without a separate paste gesture.
  if (browserName === 'webkit') {
    await page.addInitScript(() => {
      let text = '';
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (value: string) => {
            text = value;
          },
          readText: async () => text
        }
      });
    });
  }
  await page.goto(`${fixture.url}${entry}?math-reply&with-chart`);
  const reply = page.locator('#rich');
  await page.getByRole('button', { name: 'Finish reply' }).click();
  for (const selector of ['.markdown-mermaid', '.markdown-math', '.markdown-vega-lite']) {
    const block = reply
      .locator('[data-code-block]')
      .filter({ has: page.locator(selector) })
      .first();
    const source = block.locator('pre > code');
    await expect(source).toBeHidden();
    const copy = block.getByRole('button', { name: 'Copy code' });
    await copy.focus();
    await expect(copy).toHaveCSS('opacity', '1');
    const bounds = await block.boundingBox();
    const button = await copy.boundingBox();
    expect(button!.x + button!.width).toBeCloseTo(bounds!.x + bounds!.width, 0);
    expect(button!.y).toBeCloseTo(bounds!.y, 0);
    await copy.press('Enter');
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(await source.textContent());
  }
});

test('Preview copy stays available without hover on a touch viewport', async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    await page.goto(`${fixture.url}${entry}?math-reply&with-chart`);
    const reply = page.locator('#rich');
    await page.getByRole('button', { name: 'Finish reply' }).tap();
    for (const selector of ['.markdown-mermaid', '.markdown-math', '.markdown-vega-lite']) {
      const block = reply
        .locator('[data-code-block]')
        .filter({ has: page.locator(selector) })
        .first();
      await expect(block.locator('pre')).toBeHidden();
      const copy = block.getByRole('button', { name: 'Copy code' });
      await expect(copy).toHaveCSS('opacity', '1');
      const bounds = await block.boundingBox();
      const button = await copy.boundingBox();
      expect(button!.x + button!.width).toBeCloseTo(bounds!.x + bounds!.width, 0);
      expect(button!.y).toBeCloseTo(bounds!.y, 0);
    }
  } finally {
    await page.close();
  }
});

test('Math replies embed explicit formulas with a contextual copy action and keep invalid source readable', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}${entry}?math-reply`);
  const reply = page.locator('#rich');
  const fraction = reply.locator('[data-code-block]').filter({ hasText: String.raw`\frac{1}{2}` });
  const source = fraction.locator('pre');
  await expect(fraction.getByText('Loading Math formula…')).toBeVisible();
  await expect(source).toBeHidden();
  await expect(reply.locator('math')).toHaveCount(0);

  await page.getByRole('button', { name: 'Finish reply' }).click();
  await expect(fraction.locator('math mfrac')).toHaveCount(1);
  await expect(reply.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(fraction.locator('.markdown-math')).toBeVisible();
  await expect(source).toBeHidden();
  await expect(fraction.getByRole('button', { name: 'Copy code' })).toHaveCSS('opacity', '0');
  await fraction.hover();
  await expect(fraction.getByRole('button', { name: 'Copy code' })).toHaveCSS('opacity', '1');
  await expect(fraction).toHaveCSS('border-top-width', '0px');
  await expect(fraction).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(reply.locator('math mtable')).toHaveCount(1);
  await expect(reply.locator('math msqrt')).toHaveCount(1);
  const invalid = reply
    .locator('[data-code-block]')
    .filter({ hasText: String.raw`\frac{missing}` });
  await expect(invalid.locator('pre')).toBeVisible();
  await expect(invalid.getByRole('button', { name: 'Copy code' })).toBeVisible();
  await expect(reply.locator('a[href="https://example.com/"]')).toHaveCount(0);
  await expect(reply.getByText('Plain text: $HOME and $12.50, not $x^2$.')).toBeVisible();
  const wideMath = reply
    .locator('[data-code-block]')
    .filter({ hasText: String.raw`\rule{40em}{0.2em}` })
    .locator('.markdown-math');
  expect(await wideMath.evaluate((node) => node.scrollWidth)).toBeGreaterThan(390);
  expect(await wideMath.evaluate((node) => node.clientWidth)).toBeLessThan(390);
  await wideMath.evaluate((node) => (node.scrollLeft = 100));
  const diagram = reply.locator('.markdown-mermaid .node rect').first();
  const lightFill = await diagram.evaluate((node) => getComputedStyle(node).fill);
  await page.getByRole('button', { name: 'Use dark diagram palette' }).click();
  await expect(diagram).not.toHaveCSS('fill', lightFill);
  expect(await wideMath.evaluate((node) => node.scrollLeft)).toBe(100);
});

test('Vega-Lite reply fences support local tooltip, series selection and linked brushing', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const dataRequests: string[] = [];
  page.on('request', (request) => {
    if (/missing-chart-data|vega.github.io/u.test(request.url())) dataRequests.push(request.url());
  });
  await page.route('**/missing-chart-data', (route) => route.abort());
  await page.goto(`${fixture.url}${entry}?chart-reply`);
  const rich = page.locator('#rich');
  const chartBlocks = rich.locator('[data-code-block]');
  await expect(chartBlocks.first().getByText('Loading Interactive chart…')).toBeVisible();
  await expect(chartBlocks.first().locator('pre')).toBeHidden();
  await expect(chartBlocks.nth(2).locator('pre')).toBeVisible();
  await expect(chartBlocks.last().getByText('Loading Interactive chart…')).toBeVisible();
  await expect(chartBlocks.last().locator('pre')).toBeHidden();
  await expect(rich.locator('iframe')).toHaveCount(0);
  await page.getByRole('button', { name: 'Finish reply' }).click();

  await expect(rich.locator('.markdown-vega-lite iframe')).toHaveCount(2);
  const chart = chartBlocks.nth(0).frameLocator('iframe');
  const data = chart.locator('.mark-symbol.role-mark path');
  await expect(data).toHaveCount(8);
  await expect(chartBlocks.nth(0).locator('pre')).toBeHidden();
  await expect(chartBlocks.nth(0).locator('iframe')).toHaveAttribute(
    'sandbox',
    'allow-scripts allow-popups'
  );
  await expect(chartBlocks.nth(0).getByRole('button', { name: 'Copy code' })).toHaveCSS(
    'opacity',
    '0'
  );
  await data.first().hover();
  await expect(chart.getByRole('tooltip')).toContainText('18');
  await expect(chartBlocks.nth(0).getByRole('button', { name: 'Copy code' })).toHaveCSS(
    'opacity',
    '1'
  );
  const copyBounds = await chartBlocks
    .nth(0)
    .getByRole('button', { name: 'Copy code' })
    .boundingBox();
  const frameBounds = await chartBlocks.nth(0).locator('iframe').boundingBox();
  expect(copyBounds!.y + copyBounds!.height).toBeLessThanOrEqual(frameBounds!.y);
  await chart.locator('.role-legend-label').getByText('API', { exact: true }).click();
  await expect(data.nth(5)).toHaveAttribute('opacity', '0.2');

  const linked = chartBlocks.nth(1).frameLocator('iframe');
  const points = linked.locator('.mark-symbol.role-mark').last().locator('path');
  await expect(points).toHaveCount(8);
  const brush = linked.locator('g.role-scope').first();
  await brush.scrollIntoViewIfNeeded();
  const plot = await linked.locator('g.role-frame').first().boundingBox();
  const top = await linked.locator('g.role-scope').first().boundingBox();
  expect(plot && top).toBeTruthy();
  await page.mouse.move(plot!.x + 90, top!.y + 25);
  await page.mouse.down();
  await page.mouse.move(plot!.x + 185, top!.y + 25, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => points.count()).toBeLessThan(8);
  expect(await points.count()).toBeGreaterThan(0);
  for (const i of [2, 3, 4, 5, 6]) await expect(chartBlocks.nth(i).locator('pre')).toBeVisible();
  expect(dataRequests).toEqual([new URL('/missing-chart-data', fixture.url).href]);

  await page.getByRole('button', { name: 'Replace diagrams' }).click();
  await expect(rich.locator('iframe')).toHaveCount(0);
});

test('Vega-Lite slider, dropdown and checkbox filter the chart using native controls', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}${entry}?chart-controls`);
  const rich = page.locator('#rich');
  const chart = rich.frameLocator('iframe');
  const marks = chart.locator('.mark-symbol.role-mark path');
  const slider = chart.getByRole('slider', { name: /^Latency threshold/ });
  await expect(marks).toHaveCount(3);
  await expect(slider).toHaveValue('20');
  await slider.press('End');
  await expect(marks).toHaveCount(0);
  await slider.press('Home');
  await expect(marks).toHaveCount(4);
  await chart.getByRole('combobox', { name: 'Service' }).selectOption('Web');
  await expect(marks.first()).toHaveAttribute('aria-label', /ms: 25/u);
  await chart.getByRole('checkbox', { name: 'Show all' }).check();
  await expect(marks).toHaveCount(8);
  await expect(rich.locator('iframe')).toHaveCount(1);
});

test('Standard Vega-Lite calculations, config and composition render; responsive charts keep controls on resize', async ({
  page,
  context
}) => {
  await page.setViewportSize({ width: 740, height: 844 });
  await context.addCookies([{ url: fixture.url, name: 'workbench-auth', value: 'fixture-only' }]);
  const dataRequests: { cookie?: string; referer?: string }[] = [];
  let releaseData!: () => void;
  const pendingData = new Promise<void>((resolve) => {
    releaseData = resolve;
  });
  await page.route('**/slow-chart-data.json', async (route) => {
    await pendingData;
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: [{ day: 1, ms: 12 }]
    });
  });
  await page.route('**/chart-data.json', async (route) => {
    dataRequests.push(await route.request().allHeaders());
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: [
        { day: 1, ms: 19 },
        { day: 2, ms: 31 }
      ]
    });
  });
  await page.goto(`${fixture.url}${entry}?chart-advanced`);
  const frames = page.locator('#rich iframe');
  const calculator = frames.nth(1).contentFrame();
  const plot = calculator.locator('svg.marks');
  const points = calculator.locator('.mark-symbol.role-mark path');
  const slider = calculator.getByRole('slider', { name: /^Price/ });
  try {
    await expect(plot).toBeVisible();
    const slow = page.locator('#rich [data-code-block]').first();
    await expect(slow.locator('pre')).toBeHidden();
    await expect(slow.getByText('Loading Interactive chart…')).toBeVisible();
  } finally {
    releaseData();
  }
  await expect(frames.nth(0).contentFrame().locator('.mark-symbol.role-mark path')).toHaveCount(1);
  expect(await slider.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(
    await slider.evaluate(() => innerHeight)
  );
  await expect(plot).toHaveCSS('background-color', 'rgb(255, 244, 224)');
  await expect(
    calculator.locator('.role-axis-label').getByText('$4', { exact: true })
  ).toBeVisible();
  await expect(points.last()).toHaveAttribute('aria-label', /cost: 12/u);
  await slider.press('End');
  await expect(points.last()).toHaveAttribute('aria-label', /cost: 48/u);
  const wide = (await plot.boundingBox())!.width;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => (await plot.boundingBox())!.width).toBeLessThan(wide - 200);
  await expect(slider).toHaveValue('8');
  await expect(points.last()).toHaveAttribute('aria-label', /cost: 48/u);
  await expect(frames.nth(2).contentFrame().locator('.mark-line.role-mark path')).toHaveCount(2);
  const remotePoints = frames.nth(3).contentFrame().locator('.mark-symbol.role-mark path');
  await expect(remotePoints).toHaveCount(2);
  expect(dataRequests).toHaveLength(1);
  expect(dataRequests[0]!.cookie).toBeUndefined();
  expect(dataRequests[0]!.referer).toBeUndefined();
  await context.route('**/chart-link', (route) => route.fulfill({ body: 'Details' }));
  const [popup] = await Promise.all([page.waitForEvent('popup'), remotePoints.first().click()]);
  await expect(popup).toHaveURL(new URL('/chart-link', fixture.url).href);
  await expect(page.locator('#rich')).toBeVisible();
  await popup.close();
});

test('Vega-Lite image marks fetch once without credentials or referrer', async ({
  page,
  context
}) => {
  await context.addCookies([{ url: fixture.url, name: 'workbench-auth', value: 'fixture-only' }]);
  const requests: Record<string, string>[] = [];
  await page.route('**/chart-mark.svg', async (route) => {
    requests.push(await route.request().allHeaders());
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="green"/></svg>'
    });
  });
  await page.goto(`${fixture.url}${entry}?chart-image`);
  const image = page.locator('#rich').frameLocator('iframe').locator('svg image');
  await expect(image).toHaveAttribute('href', /^blob:/u);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.cookie).toBeUndefined();
  expect(requests[0]!.referer).toBeUndefined();
});

test('A failed Vega-Lite image request leaves the original source visible', async ({ page }) => {
  await page.route('**/chart-mark.svg', (route) =>
    route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } })
  );
  const requested = page.waitForRequest('**/chart-mark.svg');
  await page.goto(`${fixture.url}${entry}?chart-image`);
  await requested;
  const rich = page.locator('#rich');
  await expect(rich.locator('iframe')).toHaveCount(0);
  const source = rich.locator('pre');
  await expect(source).toBeVisible();
  await expect(source).toContainText('chart-mark.svg');
});

test('Vega-Lite slow or oversized previews keep their source without blocking other charts', async ({
  page
}) => {
  await page.clock.install();
  let release!: () => void;
  const suspended = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/slow-chart-data.json', async () => {
    await suspended;
  });
  try {
    const requested = page.waitForRequest('**/slow-chart-data.json');
    await page.goto(`${fixture.url}${entry}?chart-boundary`);
    await requested;
    const blocks = page.locator('#rich [data-code-block]');
    await expect(blocks.nth(2).frameLocator('iframe').locator('svg.marks')).toBeVisible();
    await expect(blocks.nth(1).locator('pre')).toBeVisible();
    await expect(blocks.nth(1).locator('iframe')).toHaveCount(0);
    await expect(blocks.nth(0).locator('iframe')).toHaveCount(1);
    await expect(blocks.nth(0).getByText('Loading Interactive chart…')).toBeVisible();
    await expect(blocks.nth(0).locator('pre')).toBeHidden();
    await page.clock.fastForward(30_000);
    await expect(blocks.nth(0).locator('iframe')).toHaveCount(0);
    await expect(blocks.nth(0).locator('pre')).toBeVisible();
    await expect(blocks.nth(0).getByText('Loading Interactive chart…')).toBeHidden();
    await expect(blocks.nth(2).frameLocator('iframe').locator('svg.marks')).toBeVisible();
  } finally {
    release();
  }
});

test('Wide formulas are reachable and scrollable by keyboard on narrow screens', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}${entry}?math-reply`);
  await page.getByRole('button', { name: 'Finish reply' }).click();
  const reply = page.locator('#rich');
  const wide = reply
    .locator('[data-code-block]')
    .filter({ hasText: String.raw`\rule{40em}{0.2em}` })
    .locator('.markdown-math');
  await expect(wide).toBeVisible();
  await wide.locator('..').getByRole('button', { name: 'Copy code' }).focus();
  await page.keyboard.press('Tab');
  await expect(wide).toBeFocused();
  await expect(wide).toHaveAccessibleName('Math formula');
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => wide.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
  await page.setViewportSize({ width: 1400, height: 844 });
  await expect(reply.getByRole('group', { name: 'Math formula' })).toHaveCount(0);
});

test('Dark reply diagrams do not change the palette of file previews', async ({ page }) => {
  await page.goto(fixture.url + entry);
  const documentNode = page.locator('#document .markdown-mermaid .node rect').first();
  const richNode = page.locator('#rich .markdown-mermaid .node rect').first();
  const lightFill = await documentNode.evaluate((node) => getComputedStyle(node).fill);
  await expect(richNode).toHaveCSS('fill', lightFill);
  await page.getByRole('button', { name: 'Use dark diagram palette' }).click();
  await expect(richNode).not.toHaveCSS('fill', lightFill);
  await expect(documentNode).toHaveCSS('fill', lightFill);
  await expect(page.locator('#rich .markdown-mermaid')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)'
  );
});
