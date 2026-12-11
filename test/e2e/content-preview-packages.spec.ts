import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import { grantClipboardPermissions } from './support/clipboard.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/code-editor/src/CodeFileEditor.vue
// @test-covers packages/code-editor/src/CodeDiffView.vue
// @test-covers packages/code-editor/src/util/code-diff.ts
// @test-covers packages/markdown-preview/src/MarkdownPreview.vue
// @test-covers packages/markdown-preview/src/RichMarkdownPreview.vue
// @test-covers packages/markdown-preview/src/util/markdown-diagram.ts
// @test-covers packages/markdown-preview/src/util/markdown-math.ts
// @test-covers packages/markdown-preview/src/interactive/preview-frame-client.ts
// @test-covers packages/markdown-preview/src/interactive/preview-frame-runtime.ts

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

test('Mermaid replies show the first valid open prefix and source on final failure', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?streaming-mermaid&with-custom-fence`);
  const rich = page.locator('#rich');
  const card = rich.getByRole('button', { name: 'Related session' });
  await expect(card).toBeVisible();
  await expect(rich.locator('[data-code-block]')).toBeHidden();
  await expect(rich.locator('[data-code-block]')).toHaveCSS('height', '0px');
  await expect(rich.locator('pre > code')).toBeHidden();
  await expect(rich.getByRole('button', { name: 'Copy code' })).toHaveCount(0);
  await expect(rich.locator('.markdown-mermaid svg')).toHaveCount(0);

  await page.getByRole('button', { name: 'Stream valid diagram' }).click();
  await expect(rich.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(rich.locator('.markdown-mermaid svg')).toContainText('Finish');
  await card.click();
  await expect(page.locator('#opened-file')).toHaveText('Related session');
  await expect(rich.getByRole('button', { name: 'Copy code' })).toHaveCSS('opacity', '0');
  await rich.getByRole('button', { name: 'Copy code' }).focus();
  await expect(rich.getByRole('button', { name: 'Copy code' })).toHaveCSS('opacity', '1');
  await expect(rich.locator('[data-code-block]')).toHaveCSS('border-top-width', '0px');

  await page.getByRole('button', { name: 'Replace diagrams' }).click();
  await expect(rich.locator('.markdown-mermaid svg')).toHaveCount(1);
  await expect(rich.locator('.markdown-mermaid svg')).toContainText('Next');
  await expect(rich.locator('pre > code').filter({ hasText: 'Invalid diagram' })).toBeVisible();
});

test('A streaming formula retains its last preview until another renders or the fence fails', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?streaming-math`);
  const rich = page.locator('#rich');
  const fractions = rich.locator('math mfrac');
  const incomplete = page.getByRole('button', { name: 'Stream incomplete formula' });
  await expect(fractions).toHaveCount(1);
  await incomplete.click();
  await expect(fractions).toHaveCount(1);
  await expect(rich.locator('.markdown-math')).toBeVisible();
  await expect(rich.locator('pre')).toBeHidden();

  await page.getByRole('button', { name: 'Complete streamed formula' }).click();
  await expect(fractions).toHaveCount(2);
  await incomplete.click();
  await page.getByRole('button', { name: 'Close formula fence' }).click();
  await expect(rich.locator('pre')).toBeVisible();
  await expect(fractions).toHaveCount(0);
});

test('Preview copy reads the original React, Mermaid and math sources', async ({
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
  for (const selector of ['.markdown-mermaid', '.markdown-math', '.markdown-interactive']) {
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
    for (const selector of ['.markdown-mermaid', '.markdown-math', '.markdown-interactive']) {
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
      const play = block.getByRole('button', { name: 'Open preview in new tab' });
      if (selector === '.markdown-math') {
        await expect(play).toHaveCount(0);
      } else {
        await expect(play).toHaveCSS('opacity', '1');
        const playBounds = await play.boundingBox();
        expect(playBounds!.x + playBounds!.width).toBeLessThanOrEqual(button!.x);
      }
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
  await expect(source).toBeHidden();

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

test('React streams the last renderable prefix and keeps state through the final update', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?react-stream`);
  const reply = page.locator('#rich');
  const outer = reply.frameLocator('.markdown-interactive > iframe');
  const view = outer.frameLocator('iframe');
  await expect(view.getByRole('button', { name: 'Increment' })).toBeVisible({ timeout: 15_000 });
  await expect(reply.locator('pre')).toBeHidden();
  await view.getByRole('button', { name: 'Increment' }).click();
  await expect(view.locator('output')).toHaveText('1');
  await page.getByRole('button', { name: 'Incomplete React update' }).click();
  await expect(view.locator('output')).toHaveText('1');
  await page.getByRole('button', { name: 'Append React ending' }).click();
  await expect(view.getByText('Stream complete')).toBeVisible();
  await expect(view.locator('output')).toHaveText('1');
  await page.getByRole('button', { name: 'Finish reply' }).click();
  await page.getByRole('button', { name: 'Use dark diagram palette' }).click();
  await expect(view.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(view.locator('output')).toHaveText('1');
  await page.getByRole('button', { name: 'Invalid React ending' }).click();
  await expect(reply.locator('pre')).toBeVisible();
  await expect(reply.locator('iframe')).toHaveCount(0);
});

test('React aliases execute only in the intended preview; failures and legacy charts stay copyable', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?react-invalid`);
  const reply = page.locator('#rich');
  await expect(reply.locator('pre:visible')).toHaveCount(6, { timeout: 15_000 });
  await expect(reply.getByRole('button', { name: 'Copy code' })).toHaveCount(7);
  const view = reply.frameLocator('.markdown-interactive > iframe').frameLocator('iframe');
  await expect(view.locator('output')).toHaveText('0');
  await view.getByRole('button').click();
  await expect(view.locator('output')).toHaveText('1');
  await expect(reply.locator('iframe')).toHaveCount(1);
  await page.getByRole('button', { name: 'Remove interactive preview' }).click();
  await expect(reply.locator('iframe')).toHaveCount(0);
});

test('An open React fence recovers from a render exception without exposing source', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?react-stream`);
  const reply = page.locator('#rich');
  const view = reply.frameLocator('.markdown-interactive > iframe').frameLocator('iframe');
  const increment = view.getByRole('button', { name: 'Increment' });
  await expect(increment).toBeVisible({ timeout: 15_000 });
  const frame = reply.locator('.markdown-interactive > iframe');
  const originalFrame = await frame.elementHandle();
  const error = page.waitForEvent('console', {
    predicate: (message) => message.text() === 'Streaming render error'
  });
  await page.getByRole('button', { name: 'Stream React render error' }).click();
  await error;
  await expect(increment).toBeVisible();
  await expect(reply.locator('pre')).toBeHidden();
  await page.getByRole('button', { name: 'Append React helper' }).click();
  await expect(view.getByText('Recovered in the same frame')).toBeVisible();
  expect(await frame.evaluate((current, original) => current === original, originalFrame)).toBe(
    true
  );
});

test('An oversized React update keeps the previous preview until the fence closes', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?react-stream`);
  const reply = page.locator('#rich');
  const view = reply.frameLocator('.markdown-interactive > iframe').frameLocator('iframe');
  const increment = view.getByRole('button', { name: 'Increment' });
  await expect(increment).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Exceed React preview limit' }).click();
  await increment.click();
  await expect(view.locator('output')).toHaveText('1');
  await expect(reply.locator('pre')).toBeHidden();
  await page.getByRole('button', { name: 'Close React fence' }).click();
  await expect(reply.locator('pre')).toBeVisible();
  await expect(reply.locator('iframe')).toHaveCount(0);
});

test('A React render error after interaction restores only that fence’s source', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?react-interaction-error`);
  const blocks = page.locator('#rich [data-code-block]');
  const broken = blocks.first();
  const other = blocks.nth(1).frameLocator('.markdown-interactive > iframe').frameLocator('iframe');
  const control = broken
    .frameLocator('.markdown-interactive > iframe')
    .frameLocator('iframe')
    .getByRole('button', { name: 'Trigger render error' });
  await expect(control).toBeVisible({ timeout: 15_000 });
  await other.getByRole('button', { name: 'Increment' }).click();
  await control.click();
  await expect(broken.locator('pre')).toBeVisible();
  await expect(broken.locator('iframe')).toHaveCount(0);
  await expect(other.locator('output')).toHaveText('1');
  await other.getByRole('button', { name: 'Trigger handled error' }).click();
  await expect(other.getByText('Handled inside preview')).toBeVisible();
  await expect(other.locator('output')).toHaveText('1');
});

test('React previews render UI4A chart and math, remain local, and fit on a narrow screen', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.goto(`${fixture.url}${entry}?react-chart`);
  const iframe = page.locator('#rich .markdown-interactive > iframe');
  const inner = iframe.contentFrame().frameLocator('iframe');
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(inner.locator('math')).toBeVisible();
  await expect(inner.locator('.recharts-bar-rectangle')).toHaveCount(2);
  await expect(inner.locator('output')).toHaveText('10');
  await inner.getByRole('slider', { name: 'Multiplier' }).press('ArrowRight');
  await expect(inner.locator('output')).toHaveText('15');
  expect(await iframe.evaluate((node) => node.getBoundingClientRect().width)).toBeLessThanOrEqual(
    390
  );
  await iframe.screenshot({ path: info.outputPath('ui4a-chart.png') });
});

test('Read-only or disabled interactive previews keep React as source', async ({ page }) => {
  for (const policy of ['read-only-react', 'disable-react']) {
    await page.goto(`${fixture.url}${entry}?react-chart&${policy}`);
    const reply = page.locator('#rich');
    await expect(reply.locator('pre')).toContainText('ChartContainer');
    await expect(reply.locator('pre')).toBeVisible();
    await expect(reply.locator('iframe')).toHaveCount(0);
    await expect(reply.getByRole('button', { name: 'Open preview in new tab' })).toHaveCount(0);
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

test('A wide Mermaid reply scrolls locally and retains author-defined colors', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}${entry}?wide-mermaid`);
  const diagram = page.locator('#rich .markdown-mermaid');
  const node = diagram.locator('.node').filter({ hasText: 'Publish the approved result' });
  await expect(node.locator('> rect.basic')).toHaveCSS('fill', 'rgb(213, 242, 223)');
  await expect(diagram).toHaveAccessibleName('Mermaid diagram');
  await diagram.focus();
  await expect(diagram).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => diagram.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.setViewportSize({ width: 1400, height: 844 });
  await expect(diagram).not.toHaveAttribute('tabindex');
});
