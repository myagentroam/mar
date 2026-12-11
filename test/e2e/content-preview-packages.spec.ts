import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/code-editor/src/CodeFileEditor.vue
// @test-covers packages/code-editor/src/CodeDiffView.vue
// @test-covers packages/code-editor/src/util/code-diff.ts
// @test-covers packages/markdown-preview/src/MarkdownPreview.vue
// @test-covers packages/markdown-preview/src/RichMarkdownPreview.vue
// @test-covers packages/markdown-preview/src/util/markdown-math.ts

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

test('Mermaid replies keep source during streaming and when rendering fails', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?streaming-mermaid`);
  const rich = page.locator('#rich');
  await expect(rich.locator('pre > code')).toBeVisible();
  await expect(rich.getByRole('button', { name: 'Copy code' })).toBeVisible();
  await expect(rich.locator('.markdown-mermaid svg')).toHaveCount(0);

  await page.getByRole('button', { name: 'Finish reply' }).click();
  await expect(rich.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(rich.getByRole('button', { name: 'Copy code' })).toHaveCount(0);
  await expect(rich.locator('[data-code-block]')).toHaveCSS('border-top-width', '0px');

  await page.getByRole('button', { name: 'Replace diagrams' }).click();
  await expect(rich.locator('.markdown-mermaid svg')).toHaveCount(1);
  await expect(rich.locator('.markdown-mermaid svg')).toContainText('Next');
  await expect(rich.locator('pre > code').filter({ hasText: 'Invalid diagram' })).toBeVisible();
});

test('Math replies embed explicit formulas without code controls and keep invalid source readable', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}${entry}?math-reply`);
  const reply = page.locator('#rich');
  const fraction = reply.locator('[data-code-block]').filter({ hasText: String.raw`\frac{1}{2}` });
  const source = fraction.locator('pre');
  await expect(source).toBeVisible();
  await expect(reply.locator('math')).toHaveCount(0);

  await page.getByRole('button', { name: 'Finish reply' }).click();
  await expect(fraction.locator('math mfrac')).toHaveCount(1);
  await expect(reply.locator('.markdown-mermaid svg')).toBeVisible();
  await expect(fraction.locator('.markdown-math')).toBeVisible();
  await expect(source).toBeHidden();
  await expect(fraction.getByRole('button', { name: 'Copy code' })).toHaveCount(0);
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
  const invalid = reply
    .locator('[data-code-block]')
    .filter({ hasText: String.raw`\frac{missing}` });
  await invalid.getByRole('button', { name: 'Copy code' }).focus();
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
