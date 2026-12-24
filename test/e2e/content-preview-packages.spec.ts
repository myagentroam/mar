import { registerStreamingUiCases } from './streaming-ui.cases.js';
import { createRequire } from 'node:module';
import { expect, test, type Page } from '@playwright/test';
import { grantClipboardPermissions } from './support/clipboard.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/code-editor/src/CodeFileEditor.vue
// @test-covers packages/code-editor/src/CodeDiffView.vue
// @test-covers packages/code-editor/src/util/code-diff.ts
// @test-covers packages/markdown-preview/src/MarkdownPreview.vue
// @test-covers packages/markdown-preview/src/RichMarkdownPreview.vue
// @test-covers packages/markdown-preview/src/util/markdown-diagram.ts
// @test-covers packages/markdown-preview/src/util/reply-diagram-colors.ts
// @test-covers packages/markdown-preview/src/util/markdown-math.ts
// @test-covers packages/markdown-preview/src/interactive/preview.css
// @test-covers packages/markdown-preview/src/interactive/preview-runtime.ts
// @test-covers packages/markdown-preview/src/interactive/chart-theme.ts
// @test-covers packages/markdown-preview/scripts/preview-runtime.ts

declare const window: Window & {
  fenceRevealStarts: number;
  updateLiveInteractiveFixture: (text: string, streaming: boolean) => void;
};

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

registerStreamingUiCases(() => fixture.url + entry);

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
  await page.addStyleTag({ content: ':root { --mar-reply-emphasis: #385b80; }' });
  for (const [surface, source] of [
    [document, 'document'],
    [rich, 'rich']
  ] as const) {
    await expect(surface.getByRole('heading', { name: 'Heading' })).toBeVisible();
    await expect(surface.getByRole('checkbox')).toBeChecked();
    const task = surface.locator('.task-list-item');
    await expect(task).toHaveText('Ready for review: Checklist');
    await expect(task.locator('strong')).toHaveText('Ready');
    await expect(task.locator('code')).toHaveText('review');
    await task.getByRole('link', { name: 'Checklist' }).click();
    await expect(surface.getByRole('checkbox')).toBeChecked();
    await expect(page.locator('#opened-file')).toHaveText(`${source}:docs/checklist.md`);
    await expect(surface.getByRole('checkbox')).toHaveCSS('accent-color', 'rgb(56, 91, 128)');
    await expect(task).toHaveCSS('list-style-type', 'none');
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

async function trackReveals(page: Page, kind: 'math' | 'mermaid' | 'interactive') {
  await page.addInitScript((kind) => {
    window.fenceRevealStarts = 0;
    document.addEventListener(
      'animationstart',
      (event) => {
        if (
          event.target instanceof HTMLElement &&
          event.target.matches(`.markdown-${kind}`) &&
          event.animationName.startsWith('agent-markdown-fence-reveal')
        )
          window.fenceRevealStarts++;
      },
      true
    );
  }, kind);
  return () => page.evaluate(() => window.fenceRevealStarts);
}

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
  const revealStarts = await trackReveals(page, 'math');
  await page.goto(`${fixture.url}${entry}?streaming-math`);
  const rich = page.locator('#rich');
  const fractions = rich.locator('math mfrac');
  const incomplete = page.getByRole('button', { name: 'Stream incomplete formula' });
  await expect(fractions).toHaveCount(1);
  await expect.poll(revealStarts).toBe(1);
  await incomplete.click();
  await expect(fractions).toHaveCount(1);
  await expect(rich.locator('.markdown-math')).toBeVisible();
  await expect(rich.locator('pre')).toBeHidden();

  await page.getByRole('button', { name: 'Complete streamed formula' }).click();
  await expect(fractions).toHaveCount(2);
  // Let a restarted animation dispatch its start event before checking the count.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  expect(await revealStarts()).toBe(1);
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
      await expect(copy).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const bounds = await block.boundingBox();
      const button = await copy.boundingBox();
      expect(button!.x + button!.width).toBeCloseTo(bounds!.x + bounds!.width, 0);
      expect(button!.y).toBeCloseTo(bounds!.y, 0);
      const view = await block.locator(selector).boundingBox();
      expect(button!.y + button!.height).toBeLessThanOrEqual(view!.y);
      const play = block.getByRole('button', { name: 'Open preview in new tab' });
      if (selector === '.markdown-math') {
        await expect(play).toHaveCount(0);
      } else {
        await expect(play).toHaveCSS('opacity', '1');
        await expect(play).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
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

test('A streamed ui/tsx fence stays hidden until React produces content', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  const update = (text: string) =>
    page.evaluate((value) => {
      window.updateLiveInteractiveFixture(value, true);
    }, text);
  const prefix = [
    'Before the preview',
    '```ui/tsx',
    'export default function App() {',
    '  console.info("React prefix rendered");',
    '  return <>{null}'
  ].join('\n');
  const compiled = page.waitForEvent('console', {
    predicate: (message) => message.text() === 'React prefix rendered'
  });
  await update(prefix);
  await compiled;
  const fence = page.locator('#rich [data-fence-preview="interactive"]');
  const app = fence.locator('.markdown-interactive');
  // Let the empty commit settle before asserting visibility.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  await expect(fence).toBeHidden();
  await expect(fence).toHaveCSS('height', '0px');
  await expect(fence.getByRole('button', { name: 'Copy code' })).toHaveCount(0);
  await update(`${prefix}\n  <p>First visible content</p></>;`);
  await expect(app.getByText('First visible content')).toBeVisible();
  await expect(fence).toBeVisible();
  await expect(fence.locator('pre')).toBeHidden();
});

test('A dark React preview keeps the conversation background when scrolled into view', async ({
  page
}) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(`${fixture.url}${entry}?react-stream`);
  await page.evaluate(() => {
    document.documentElement.style.colorScheme = 'dark';
    document.body.style.backgroundColor = 'rgb(28, 34, 40)';
    document.querySelector<HTMLElement>('#rich')!.style.marginBlock = '800px';
  });
  await page.getByRole('button', { name: 'Use dark diagram palette' }).click();
  const view = page.locator('#rich .markdown-interactive');
  const frame = view.locator('#preview');
  await expect(view.locator('#preview')).toHaveCSS('color-scheme', 'dark', { timeout: 15_000 });
  const sharp = createRequire(new URL('../../mar-node/package.json', import.meta.url))('sharp');
  for (const start of [750, -150]) {
    // Place the fence just outside the viewport, then re-enter it in either direction.
    await frame.evaluate((element, y) => {
      window.scrollTo(0, window.scrollY + element.getBoundingClientRect().top - y);
    }, start);
    await expect.poll(async () => (await frame.boundingBox())?.y).toBeCloseTo(start, -1);
    await page.mouse.move(2, 350);
    await page.mouse.wheel(0, start - 250);
    await expect.poll(async () => (await frame.boundingBox())?.y).toBeCloseTo(250, -1);
    const box = (await frame.boundingBox())!;
    const image = await page.screenshot({
      clip: { x: Math.floor(box.x + box.width - 12), y: Math.floor(box.y + 5), width: 1, height: 1 }
    });
    const pixel = await sharp(image).removeAlpha().raw().toBuffer();
    expect([...pixel]).toEqual([28, 34, 40]);
  }
});

test('React previews accept a render entry and keep module bindings local', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  const update = (text: string, streaming: boolean) =>
    page.evaluate(([value, open]) => window.updateLiveInteractiveFixture(value, open), [
      text,
      streaming
    ] as const);
  const source = [
    '~~~ui/tsx',
    'function GymCompare({ start, label }: { start: number; label?: string }) {',
    '  const [visits, setVisits] = React.useState(start);',
    '  return <button onClick={() => setVisits(visits + 1)}>{label}{visits}</button>;',
    '}',
    'render(<GymCompare start={8} />);'
  ].join('\n');
  await update(source, true);
  const views = page.locator('#rich .markdown-interactive #preview');
  const counter = views.first().getByRole('button');
  await expect(counter).toHaveText('8', { timeout: 15_000 });
  await counter.click();
  await expect(counter).toHaveText('9');
  await update(
    [
      source,
      'render(<GymCompare start={8} label="Visits: " />);',
      '~~~',
      '',
      '~~~ui/tsx',
      'render(<p>Ignored</p>);',
      'export default function App() { return <p>Default entry</p>; }',
      '~~~',
      '',
      '~~~ui/tsx',
      'const React = { label: "Local binding" };',
      'const render = () => <p>{React.label}</p>;',
      'export default render;',
      '~~~',
      '',
      '~~~tsx',
      'render(<p>Example only</p>);',
      '~~~'
    ].join('\n'),
    false
  );
  await expect(views).toHaveCount(3);
  await expect(counter).toHaveText('Visits: 9');
  await expect(views.nth(1)).toHaveText('Default entry');
  await expect(views.nth(2)).toHaveText('Local binding');
  await expect(page.locator('#rich pre:visible')).toHaveText('render(<p>Example only</p>);');
});

test('React preview forms handle Enter locally without navigating the host', async ({ page }) => {
  const url = `${fixture.url}${entry}?live-interactive`;
  await page.goto(url);
  await page.evaluate(() =>
    window.updateLiveInteractiveFixture(
      [
        '~~~ui/tsx',
        'export default function App() {',
        '  const [count, setCount] = React.useState(0);',
        '  return <><form onSubmit={event => {',
        '    if (count) event.stopPropagation();',
        '    setCount(count + 1);',
        '  }}>',
        '    <input name="amount" defaultValue="8"/><button>Calculate</button><output>{count}</output>',
        '  </form>',
        '  <dialog open><form><button formMethod="dialog">Dismiss</button></form></dialog></>;',
        '}',
        '~~~'
      ].join('\n'),
      false
    )
  );
  const view = page.locator('#rich .markdown-interactive');
  await view.getByRole('button', { name: 'Dismiss' }).click();
  await expect(view.getByRole('dialog')).toHaveCount(0);
  await view.getByRole('textbox').press('Enter');
  await expect(view.locator('output')).toHaveText('1');
  await view.getByRole('button').click();
  await expect(view.locator('output')).toHaveText('2');
  await expect(page).toHaveURL(url);
});

test('An empty React wrapper does not count as the first visible frame', async ({ page }) => {
  const revealStarts = await trackReveals(page, 'interactive');
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  const update = (text: string) =>
    page.evaluate((value) => {
      window.updateLiveInteractiveFixture(value, true);
    }, text);
  const prefix = '```ui/tsx\nexport default function App() {\n  return <section>';
  await update(prefix);
  const fence = page.locator('#rich [data-fence-preview="interactive"]');
  const app = fence.locator('.markdown-interactive');
  await expect(app.locator('section')).toBeAttached({ timeout: 15_000 });
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  await expect(fence).toHaveCSS('height', '0px');
  expect(await revealStarts()).toBe(0);

  await update(`${prefix}<p>Dashboard content</p>`);
  await expect(app.getByText('Dashboard content')).toBeVisible();
  await expect(fence.locator('pre')).toBeHidden();
  await expect.poll(revealStarts).toBe(1);
});

test('React reveals deferred content even when the preview height does not change', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  await page.evaluate(() => {
    window.updateLiveInteractiveFixture(
      [
        '```ui/tsx',
        'import {useLayoutEffect, useState} from "react";',
        'export default function App() {',
        '  const [ready, setReady] = useState(false);',
        '  useLayoutEffect(() => {',
        '    const reveal = () => setReady(true);',
        '    document.addEventListener("reveal-preview", reveal);',
        '    return () => document.removeEventListener("reveal-preview", reveal);',
        '  }, []);',
        '  return ready',
        '    ? <section style={{margin: 0, height: 32}}>Deferred preview</section>',
        '    : <section style={{marginBottom: 32}}/>;',
        '}',
        '```'
      ].join('\n'),
      false
    );
  });
  const fence = page.locator('#rich [data-fence-preview="interactive"]');
  const frame = fence.locator('.markdown-interactive');
  const space = frame.locator('section');
  await expect(space).toBeAttached({ timeout: 10_000 });
  await expect(fence).toHaveCSS('height', '0px');
  await space.evaluate((element) =>
    element.ownerDocument.dispatchEvent(new Event('reveal-preview'))
  );
  const content = frame.getByText('Deferred preview');
  await expect(content).toBeVisible();
  await expect(fence).toBeVisible();
  await expect(fence.locator('pre')).toBeHidden();
});

test('A React preview shrinks when interaction removes its content', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  await page.evaluate(() => {
    window.updateLiveInteractiveFixture(
      [
        '```ui/tsx',
        'import { useState } from "react";',
        'export default function App() {',
        '  const [visible, setVisible] = useState(true);',
        '  return visible ? <div style={{height: 320}}>',
        '    <button onClick={() => setVisible(false)}>Dismiss preview content</button>',
        '  </div> : null;',
        '}',
        '```'
      ].join('\n'),
      false
    );
  });
  const content = page.locator('#rich .markdown-interactive');
  const frame = content.locator('#preview');
  await content.getByRole('button', { name: 'Dismiss preview content' }).click();
  await expect(content.locator('#preview')).toBeEmpty();
  await expect.poll(async () => (await frame.boundingBox())?.height ?? Infinity).toBeLessThan(20);
});

test('Markdown appends and theme changes do not rerender a closed React preview', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  const renderCount = () =>
    page.evaluate(() => performance.getEntriesByName('preview-render').length);
  const fence =
    '~~~ui/tsx\nexport default function App() { performance.mark("preview-render"); return <p>Ready</p>; }\n~~~';
  const update = (text: string) =>
    page.evaluate((value) => window.updateLiveInteractiveFixture(value, true), text);
  await update(fence);
  const view = page.locator('#rich .markdown-interactive');
  await expect(view.getByText('Ready')).toBeVisible({ timeout: 15_000 });
  await update(`${fence}\n\nFirst paragraph`);
  await update(`${fence}\n\nFirst paragraph\n\nSecond paragraph`);
  await expect(page.locator('#rich')).toContainText('Second paragraph');
  expect(await renderCount()).toBe(1);
  await page.getByRole('button', { name: 'Use dark diagram palette' }).click();
  await expect(view.locator('#preview')).toHaveCSS('color-scheme', 'dark');
  expect(await renderCount()).toBe(1);
});

test('React streams the last renderable prefix and keeps state through the final update', async ({
  page
}) => {
  const revealStarts = await trackReveals(page, 'interactive');
  await page.goto(`${fixture.url}${entry}?react-stream`);
  const reply = page.locator('#rich');
  const view = reply.locator('.markdown-interactive');
  await expect(view.getByRole('button', { name: 'Increment' })).toBeVisible({ timeout: 15_000 });
  await expect(reply.locator('pre')).toBeHidden();
  await expect.poll(revealStarts).toBe(1);
  await view.getByRole('button', { name: 'Increment' }).click();
  await expect(view.locator('output')).toHaveText('1');
  await page.getByRole('button', { name: 'Incomplete React update' }).click();
  await expect(view.locator('output')).toHaveText('1');
  await expect.poll(revealStarts).toBe(1);
  await page.getByRole('button', { name: 'Append React ending' }).click();
  await expect(view.getByText('Stream complete')).toBeVisible();
  await expect(view.locator('output')).toHaveText('1');
  await expect.poll(revealStarts).toBe(1);
  await page.getByRole('button', { name: 'Finish reply' }).click();
  await page.getByRole('button', { name: 'Use dark diagram palette' }).click();
  await expect(view.locator('#preview')).toHaveCSS('color-scheme', 'dark');
  await expect(view.locator('output')).toHaveText('1');
  await expect.poll(revealStarts).toBe(1);
  await page.getByRole('button', { name: 'Invalid React ending' }).click();
  await expect(reply.locator('pre')).toBeVisible();
  await expect(reply.locator('.markdown-interactive')).toHaveCount(0);
});

test('Only ui/tsx executes in replies; failures and unsupported fences stay copyable', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?react-invalid`);
  const reply = page.locator('#rich');
  await expect(reply.locator('pre:visible')).toHaveCount(7, { timeout: 15_000 });
  await expect(reply.getByRole('button', { name: 'Copy code' })).toHaveCount(8);
  await expect(reply.locator('pre').filter({ hasText: 'Unsupported fence' })).toBeVisible();
  const view = reply.locator('.markdown-interactive');
  await expect(view.locator('output')).toHaveText('0');
  await view.getByRole('button').click();
  await expect(view.locator('output')).toHaveText('1');
  await expect(reply.locator('.markdown-interactive')).toHaveCount(1);
  await page.getByRole('button', { name: 'Remove interactive preview' }).click();
  await expect(reply.locator('.markdown-interactive')).toHaveCount(0);
});

test('An open React fence recovers from a render exception without exposing source', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?react-stream`);
  const reply = page.locator('#rich');
  const view = reply.locator('.markdown-interactive');
  const increment = view.getByRole('button', { name: 'Increment' });
  await expect(increment).toBeVisible({ timeout: 15_000 });
  const originalHost = await view.elementHandle();
  const error = page.waitForEvent('console', {
    predicate: (message) => message.text() === 'Streaming render error'
  });
  await page.getByRole('button', { name: 'Stream React render error' }).click();
  await error;
  await expect(increment).toBeVisible();
  await expect(reply.locator('pre')).toBeHidden();
  await page.getByRole('button', { name: 'Append React helper' }).click();
  await expect(view.getByText('Recovered in the same frame')).toBeVisible();
  expect(await view.evaluate((current, original) => current === original, originalHost)).toBe(true);
});

test('Closing a rejected React revision falls back instead of acknowledging the old preview', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  const update = (source: string) =>
    page.evaluate((value) => {
      window.updateLiveInteractiveFixture(value, true);
    }, source);
  const prefix = [
    '```ui/tsx',
    'let label = () => "Working preview";',
    'export default function App() { return <p>{label()}</p>; }'
  ].join('\n');
  const reply = page.locator('#rich');
  const view = reply.locator('.markdown-interactive');
  const content = view.getByText('Working preview');
  await update(prefix);
  await expect(content).toBeVisible({ timeout: 15_000 });
  const attempted = page.waitForEvent('console', {
    predicate: (message) => message.text() === 'Attempted bad render'
  });
  const invalid = `${prefix}\nlabel = () => { console.info("Attempted bad render"); throw new Error("Invalid preview"); };`;
  await update(invalid);
  await attempted;
  await expect(content).toBeVisible();
  await expect(reply.locator('pre')).toBeHidden();

  await update(`${invalid}\n\`\`\``);
  await expect(reply.locator('pre')).toBeVisible();
  await expect(reply.locator('.markdown-interactive')).toHaveCount(0);
});

test('An oversized React update keeps the previous preview until the fence closes', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?react-stream`);
  const reply = page.locator('#rich');
  const view = reply.locator('.markdown-interactive');
  const increment = view.getByRole('button', { name: 'Increment' });
  await expect(increment).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Exceed React preview limit' }).click();
  await increment.click();
  await expect(view.locator('output')).toHaveText('1');
  await expect(reply.locator('pre')).toBeHidden();
  await page.getByRole('button', { name: 'Close React fence' }).click();
  await expect(reply.locator('pre')).toBeVisible();
  await expect(reply.locator('.markdown-interactive')).toHaveCount(0);
});

test('A React render error still falls back after an incomplete streaming update', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  const update = (text: string) =>
    page.evaluate((value) => {
      window.updateLiveInteractiveFixture(value, true);
    }, text);
  const prefix = [
    '```ui/tsx',
    'import { useState } from "react";',
    'export default function App() {',
    '  const [broken, setBroken] = useState(false);',
    '  if (broken) throw new Error("Interaction failed");',
    '  return <button onClick={() => setBroken(true)}>Break preview</button>;',
    '}'
  ].join('\n');
  const reply = page.locator('#rich');
  const view = reply.locator('.markdown-interactive');
  await update(prefix);
  const control = view.getByRole('button', { name: 'Break preview' });
  await expect(control).toBeVisible({ timeout: 15_000 });

  const rejected = page.waitForEvent('console', {
    predicate: (message) => message.text() === 'Appended module evaluated'
  });
  await update(`${prefix}\nconsole.info("Appended module evaluated");\nmissingHelper();`);
  await rejected;
  await expect(control).toBeVisible();
  await control.click();
  await expect(reply.locator('pre')).toBeVisible();
  await expect(reply.locator('.markdown-interactive')).toHaveCount(0);
});

test('A React render error after interaction restores only that fence’s source', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?react-interaction-error`);
  const blocks = page.locator('#rich [data-code-block]');
  const broken = blocks.first();
  const other = blocks.nth(1).locator('.markdown-interactive');
  const control = broken
    .locator('.markdown-interactive')
    .getByRole('button', { name: 'Trigger render error' });
  await expect(control).toBeVisible({ timeout: 15_000 });
  await other.getByRole('button', { name: 'Increment' }).click();
  await control.click();
  await expect(broken.locator('pre')).toBeVisible();
  await expect(broken.locator('.markdown-interactive')).toHaveCount(0);
  await expect(other.locator('output')).toHaveText('1');
  await other.getByRole('button', { name: 'Trigger handled error' }).click();
  await expect(other.getByText('Handled inside preview')).toBeVisible();
  await expect(other.locator('output')).toHaveText('1');
});

test('React previews render Recharts chart and math, share the page, and fit on a narrow screen', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.goto(`${fixture.url}${entry}?react-chart`);
  const inner = page.locator('#rich .markdown-interactive');
  await expect(inner.locator('math')).toBeVisible();
  await expect(inner.locator('iframe')).toHaveCount(0);
  expect(
    await inner
      .locator('math')
      .evaluate(
        (node) => node.getRootNode() instanceof ShadowRoot && node.ownerDocument === document
      )
  ).toBe(true);
  await expect(inner.locator('.recharts-bar-rectangle')).toHaveCount(2);
  await expect(inner.locator('output')).toHaveText('10');
  await inner.getByRole('slider', { name: 'Multiplier' }).press('ArrowRight');
  await expect(inner.locator('output')).toHaveText('15');
  expect(await inner.evaluate((node) => node.getBoundingClientRect().width)).toBeLessThanOrEqual(
    390
  );
  await inner.screenshot({ path: info.outputPath('react-chart.png') });
});

test('React chart defaults follow the theme without overriding authored styles', async ({
  page
}, info) => {
  for (const [theme, primary] of [
    ['daylight', 'rgb(0, 87, 219)'],
    ['dark', 'rgb(0, 117, 209)']
  ] as const) {
    const width = theme === 'dark' ? 390 : 820;
    const surfaceRadius = width < 768 ? '16px' : '12px';
    await page.setViewportSize({ width, height: 820 });
    await page.goto(`${fixture.url}${entry}?react-chart&chart-style&theme=${theme}`);
    const frame = page.locator('#rich .markdown-interactive #preview');
    const view = frame;
    const bar = view.locator('.recharts-bar-rectangle path').first();
    const authored = view.locator('.recharts-bar-rectangle path[fill="#a06047"]').first();
    const reset = view.getByRole('button', { name: 'Reset' });
    await expect(bar).toHaveCSS('fill', primary, { timeout: 15_000 });
    // During entry the radius is capped at half the animated bar height.
    await expect(bar).toHaveAttribute('d', /A\s*4[,\s]+4/);
    await expect(authored).toHaveCSS('fill', 'rgb(160, 96, 71)');
    await expect(authored).toHaveAttribute('d', /\S/);
    expect(await authored.getAttribute('d')).not.toMatch(/A\s*4[,\s]+4/);
    await expect(reset).toHaveCSS('background-color', primary);
    await expect(reset).toHaveCSS('border-top-left-radius', '999px');
    await expect(view.getByText('Estimate', { exact: true })).toHaveCSS(
      'border-top-left-radius',
      '4px'
    );
    await expect(view.getByLabel('Chart options')).toHaveCSS(
      'border-top-left-radius',
      surfaceRadius
    );
    const badge = view.getByText('Estimate', { exact: true });
    expect(await badge.evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe(
      await view
        .getByLabel('Chart options')
        .evaluate((node) => getComputedStyle(node).backgroundColor)
    );
    await bar.hover();
    const tooltip = view.locator('.recharts-default-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip.locator('.recharts-tooltip-item').first()).toHaveCSS(
      'color',
      await view.evaluate((element) => getComputedStyle(element).color)
    );
    await expect(view.locator('.recharts-cartesian-axis-tick-value').first()).toHaveCSS(
      'fill',
      theme === 'dark' ? 'rgb(160, 160, 160)' : 'rgb(82, 100, 124)'
    );
    await expect(tooltip).toHaveCSS('border-top-left-radius', surfaceRadius);
    await expect(tooltip).toHaveCSS(
      'background-color',
      theme === 'dark' ? 'rgb(43, 43, 43)' : 'rgb(255, 255, 255)'
    );
    await frame.scrollIntoViewIfNeeded();
    const box = (await frame.boundingBox())!;
    const image = await page.screenshot({
      clip: {
        x: Math.ceil(box.x),
        y: Math.ceil(box.y),
        width: Math.floor(box.width),
        height: Math.floor(box.height)
      },
      path: info.outputPath(`react-colors-${theme}.png`)
    });
    const sharp = createRequire(new URL('../../mar-node/package.json', import.meta.url))('sharp');
    const pixel = await sharp(image)
      .extract({ left: 1, top: 1, width: 1, height: 1 })
      .removeAlpha()
      .raw()
      .toBuffer();
    expect([...pixel]).toEqual(theme === 'dark' ? [22, 22, 22] : [248, 251, 255]);
    if (theme === 'dark') {
      await page.getByRole('button', { name: 'Use custom chart palette' }).click();
      await expect(bar).toHaveCSS('fill', 'rgb(38, 107, 87)');
      await expect(reset).toHaveCSS('background-color', 'rgb(38, 107, 87)');
      await expect(authored).toHaveCSS('fill', 'rgb(160, 96, 71)');
    }
  }
});

test('Recharts distinguishes unstyled series and pie slices across theme changes', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?live-interactive&chart-style`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  await page.evaluate(() =>
    window.updateLiveInteractiveFixture(
      [
        '~~~ui/tsx',
        'import {ResponsiveContainer, BarChart, Bar, PieChart, Pie, Legend, ComposedChart, Area, Line} from "recharts";',
        'const data = [{a: 40, b: 60}, {a: 60, b: 40}];',
        'export default function App(){ return <>',
        '<ResponsiveContainer width="100%" height={240}><BarChart data={data}><Legend/><Bar dataKey="a"/><Bar dataKey="b"/></BarChart></ResponsiveContainer>',
        '<ResponsiveContainer width="100%" height={240}><PieChart><Pie data={data} dataKey="a"/></PieChart></ResponsiveContainer>',
        '<ResponsiveContainer width="100%" height={240}><ComposedChart data={data}><Area dataKey="a"/><Line dataKey="b"/></ComposedChart></ResponsiveContainer>',
        '</> }',
        '~~~'
      ].join('\n'),
      false
    )
  );
  const view = page.locator('#rich .markdown-interactive');
  const bars = view.locator('.recharts-bar-rectangle path');
  const slices = view.locator('.recharts-pie-sector path');
  const line = view.locator('.recharts-line-curve');
  const legend = view.locator('.recharts-legend-item-text').first();
  await expect(bars).toHaveCount(4, { timeout: 15_000 });
  await expect(slices).toHaveCount(2);
  for (const shape of [bars.first(), slices.first(), view.locator('.recharts-area-area')])
    await expect(shape).toHaveCSS('fill', 'rgb(0, 87, 219)');
  await expect(line).toHaveCSS('stroke', 'rgb(165, 96, 0)');
  for (const shape of [bars.last(), slices.last()])
    await expect(shape).toHaveCSS('fill', 'rgb(165, 96, 0)');
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await expect(legend).toHaveCSS(
    'color',
    await view.evaluate((node) => getComputedStyle(node).color)
  );
  for (const shape of [bars.last(), slices.last()])
    await expect(shape).toHaveCSS('fill', 'rgb(255, 193, 77)');
  await page.evaluate(() =>
    document.documentElement.style.setProperty('--mar-color-warning-accent', '#af75d0')
  );
  for (const shape of [bars.last(), slices.last()])
    await expect(shape).toHaveCSS('fill', 'rgb(175, 117, 208)');
  await expect(line).toHaveCSS('stroke', 'rgb(175, 117, 208)');
});

test('Recharts and native SVG share all six host series without remounting', async ({
  page
}, info) => {
  await page.goto(`${fixture.url}${entry}?live-interactive&chart-style`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  await page.evaluate(() =>
    window.updateLiveInteractiveFixture(
      [
        '~~~ui/tsx',
        'import { ResponsiveContainer,BarChart,Bar,XAxis,Legend } from "recharts";',
        'const data=[{x:"Sales",A:7,B:5,C:4,D:6,E:3,F:8}];',
        'export default function Example(){return <><input aria-label="Notes"/><ResponsiveContainer width="100%" height={240}><BarChart data={data}><XAxis dataKey="x"/><Legend/>{["A","B","C","D","E","F"].map(k=><Bar key={k} dataKey={k} isAnimationActive={false}/>)}</BarChart></ResponsiveContainer>',
        '<svg width="180" height="20" aria-label="Palette">{[1,2,3,4,5,6].map(i=><rect key={i} x={30*(i-1)} width={24} height={20} fill={"var(--series-"+i+")"}/>)}</svg></>}',
        '~~~'
      ].join('\n'),
      false
    )
  );
  const preview = page.locator('#rich .markdown-interactive');
  const bars = preview.locator('.recharts-bar-rectangle path');
  await expect(bars).toHaveCount(6);
  await preview.getByRole('textbox').fill('Retain');
  for (const theme of ['daylight', 'dark']) {
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    const expected = await preview
      .locator('[aria-label="Palette"] rect')
      .evaluateAll((nodes) => nodes.map((n) => getComputedStyle(n).fill));
    expect(new Set(expected).size).toBe(6);
    await expect
      .poll(() => bars.evaluateAll((nodes) => nodes.map((n) => getComputedStyle(n).fill)))
      .toEqual(expected);
    await expect(preview.getByRole('textbox')).toHaveValue('Retain');
    await preview.screenshot({ path: info.outputPath(`series-${theme}.png`) });
  }
});

test('Read-only or disabled interactive previews keep React as source', async ({ page }) => {
  for (const policy of ['read-only-react', 'disable-react']) {
    await page.goto(`${fixture.url}${entry}?react-chart&${policy}`);
    const reply = page.locator('#rich');
    await expect(reply.locator('pre')).toContainText('ResponsiveContainer');
    await expect(reply.locator('pre')).toBeVisible();
    await expect(reply.locator('.markdown-interactive')).toHaveCount(0);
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
  const revealStarts = await trackReveals(page, 'mermaid');
  await page.goto(fixture.url + entry);
  const documentNode = page.locator('#document .markdown-mermaid .node rect').first();
  const richNode = page.locator('#rich .markdown-mermaid .node rect').first();
  const lightFill = await documentNode.evaluate((node) => getComputedStyle(node).fill);
  await expect(richNode).toHaveCSS('fill', lightFill);
  await expect.poll(revealStarts).toBe(1);
  await page.getByRole('button', { name: 'Use dark diagram palette' }).click();
  await expect(richNode).not.toHaveCSS('fill', lightFill);
  await expect.poll(revealStarts).toBe(1);
  await expect(documentNode).toHaveCSS('fill', lightFill);
  await expect(page.locator('#rich .markdown-mermaid')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)'
  );
});

test('A wide Mermaid reply scales to its width and retains author-defined colors', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}${entry}?wide-mermaid`);
  const diagram = page.locator('#rich .markdown-mermaid');
  const svg = diagram.locator('svg');
  const node = diagram.locator('.node').filter({ hasText: 'Publish the approved result' });
  await expect(node.locator('> rect')).toHaveCSS('fill', 'rgb(213, 242, 223)');
  await expect(diagram).not.toHaveAttribute('tabindex');
  await expect(diagram).not.toHaveAttribute('role');
  const geometry = await svg.evaluate((element: SVGSVGElement) => ({
    width: element.getBoundingClientRect().width,
    height: element.getBoundingClientRect().height,
    viewBoxRatio: element.viewBox.baseVal.width / element.viewBox.baseVal.height,
    containerWidth: element.parentElement!.getBoundingClientRect().width,
    scrollWidth: element.parentElement!.scrollWidth,
    clientWidth: element.parentElement!.clientWidth
  }));
  expect(geometry.width).toBeCloseTo(geometry.containerWidth, 0);
  expect(geometry.width / geometry.height).toBeCloseTo(geometry.viewBoxRatio, 2);
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await diagram.hover();
  await expect(page.getByRole('button', { name: 'Open preview in new tab' })).toBeVisible();
  await page.setViewportSize({ width: 1400, height: 844 });
  await expect(diagram).not.toHaveAttribute('tabindex');
});

test('React previews share dependencies but isolate styles, module state and cleanup', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  const update = (text: string) =>
    page.evaluate((value) => window.updateLiveInteractiveFixture(value, true), text);
  const fence = [
    '~~~ui/tsx',
    'import { useEffect, useState } from "react";',
    'let value = 0;',
    'export default function Counter() {',
    ' const [count, setCount] = useState(value);',
    ' useEffect(() => { performance.mark("counter-mounted"); return () => performance.mark("counter-unmounted"); }, []);',
    ' return <><style>{"button { color: rgb(1, 2, 3) }"}</style><button onClick={() => setCount(++value)}>Count {count}</button></>;',
    '}',
    '~~~'
  ].join('\n');
  const pair = `${fence}\n\n${fence}`;
  await page.addStyleTag({ content: '#rich button {color: rgb(4, 5, 6) !important}' });
  await update(pair);
  const views = page.locator('#rich .markdown-interactive');
  const counters = views.getByRole('button');
  await expect(counters).toHaveText(['Count 0', 'Count 0'], { timeout: 15000 });
  await expect(views.locator('iframe')).toHaveCount(0);
  expect(
    await views.evaluateAll(
      (nodes) =>
        nodes[0]!.shadowRoot!.adoptedStyleSheets[0] === nodes[1]!.shadowRoot!.adoptedStyleSheets[0]
    )
  ).toBe(true);
  await expect(counters.first()).toHaveCSS('color', 'rgb(1, 2, 3)');
  await expect(page.locator('#rich [data-code-copy]').first()).toHaveCSS('color', 'rgb(4, 5, 6)');
  await counters.first().click();
  await update(`${pair}\n\nMore text`);
  await expect(counters).toHaveText(['Count 1', 'Count 0']);
  await counters.last().press('Enter');
  await expect(counters).toHaveText(['Count 1', 'Count 1']);
  await update('Done');
  await expect(views).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        ['mounted', 'unmounted'].map((key) => performance.getEntriesByName(`counter-${key}`).length)
      )
    )
    .toEqual([2, 2]);
});

test('Reply flowcharts resolve contrast against the completed insertion batch', async ({
  page
}) => {
  await page.goto(fixture.url + entry);
  const colors = await page.evaluate(async () => {
    const { applyReplyDiagramColors } = await import(
      `${location.origin}/packages/markdown-preview/src/util/reply-diagram-colors.ts`
    );
    const holders = ['black', 'white'].map((background) => {
      const holder = document.createElement('div');
      holder.innerHTML = `<svg aria-roledescription="flowchart"><g class="node">
        <rect fill="${background}"/><text fill="${background}">Label</text></g></svg>`;
      document.body.append(holder);
      applyReplyDiagramColors(holder);
      return holder;
    });
    // A later insertion in the same patch can change the cascade of earlier siblings.
    holders[0]!.querySelector('rect')!.style.fill = 'white';
    await Promise.resolve();
    return holders.map((holder) => getComputedStyle(holder.querySelector('text')!).fill);
  });
  expect(colors).toEqual(['rgb(0, 0, 0)', 'rgb(0, 0, 0)']);
});

test('Mermaid theme roles and readable legacy fills survive theme changes', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?live-interactive&chart-style`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  await page.evaluate(() =>
    window.updateLiveInteractiveFixture(
      [
        '~~~mermaid',
        'flowchart TD',
        'A[Skip]:::success --> B[Write]:::accent',
        'B --> C[Wait]:::warning --> D[Stop]:::danger --> E[Other]:::muted',
        'A --> F[Legacy] --> G[Readable]:::success --> H[Transparent] --> I[Dark]',
        'I --> J["<b>Class</b> styled"]:::pale --> K["<b>Navy</b>"]:::navy',
        'classDef pale fill:#dbeafe,color:#eeeeee',
        'classDef navy fill:#dbeafe,color:#152536',
        'style I fill:#101010,color:#222222',
        'style F fill:#dcfce7',
        'style G fill:#dbeafe,color:#152536',
        'style H fill:transparent,color:#eeeeee',
        '~~~'
      ].join('\n'),
      false
    )
  );
  const diagram = page.locator('#rich .markdown-mermaid');
  const shape = (role: string) => diagram.locator(`.node.${role} > rect`);
  const label = (text: string) => diagram.locator('.node text').filter({ hasText: text });
  await expect(shape('success').first()).toHaveCSS('fill', 'rgb(233, 246, 237)');
  await expect(shape('accent')).toHaveCSS('fill', 'rgb(232, 246, 248)');
  await expect(shape('warning')).toHaveCSS('fill', 'rgb(255, 243, 222)');
  await expect(shape('danger')).toHaveCSS('fill', 'rgb(252, 235, 235)');
  await expect(shape('muted')).toBeVisible();
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await page.getByRole('button', { name: 'Use dark diagram palette' }).click();
  await expect(shape('success').first()).toHaveCSS('fill', 'rgb(26, 43, 33)');
  await expect(label('Dark')).toHaveCSS('fill', 'rgb(255, 255, 255)');
  await expect(label('Legacy')).toHaveCSS('fill', 'rgb(0, 0, 0)');
  await expect(label('Readable')).toHaveCSS('fill', 'rgb(21, 37, 54)');
  const spans = (text: string) => label(text).locator('tspan:not(:has(tspan))').first();
  await expect(spans('Class styled')).toHaveCSS('fill', 'rgb(0, 0, 0)');
  await expect(spans('Navy')).toHaveCSS('fill', 'rgb(21, 37, 54)');
  await expect(label('Transparent')).toHaveCSS('fill', 'rgb(238, 238, 238)');
  await page.evaluate(() =>
    document.documentElement.style.setProperty('--mar-ui-color-success-bg', '#ffffff')
  );
  await page.getByRole('button', { name: 'Use custom chart palette' }).click();
  await expect(label('Skip')).toHaveCSS('fill', 'rgb(0, 0, 0)');
});

test('Native SVG theme colors follow the host without resetting controls', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?live-interactive&chart-style`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  await page.evaluate(() =>
    window.updateLiveInteractiveFixture(
      [
        '~~~ui/tsx',
        'export default function Demo(){return <><input aria-label="State"/>',
        '<svg><rect width="80" height="40" fill="var(--success-bg)" stroke="var(--success-border)"/><text fill="var(--success)">OK</text></svg></>}',
        '~~~'
      ].join('\n'),
      false
    )
  );
  const preview = page.locator('#rich .markdown-interactive');
  const input = preview.getByLabel('State');
  await input.fill('retained');
  await expect(preview.locator('rect')).toHaveCSS('fill', 'rgb(233, 246, 237)');
  await expect(preview.locator('text')).toHaveCSS('fill', 'rgb(0, 107, 52)');
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await expect(preview.locator('rect')).toHaveCSS('fill', 'rgb(26, 43, 33)');
  await expect(preview.locator('rect')).not.toHaveCSS('stroke', 'none');
  await expect(input).toHaveValue('retained');
});

test('Mermaid XY groups bar series by category and keeps their own labels', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?live-interactive&chart-style&theme=dark`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  const chart = (series: string[], horizontal = false) =>
    [
      '~~~mermaid',
      ...(horizontal ? ['---', 'config:', '  xyChart:', '    showDataLabel: true', '---'] : []),
      horizontal ? 'xychart-beta horizontal' : 'xychart-beta',
      'title "代码规模对比（万行）"',
      'x-axis ["非测试代码", "测试代码", "合计"]',
      'y-axis "万行" 0 --> 210',
      ...series,
      '~~~'
    ].join('\n');
  const first = 'bar [44.1, 69.7, 113.8]';
  const second = 'bar [81.5, 110.5, 192]';
  const source = [
    chart([first]),
    chart([first, second]),
    chart([first, 'line [60, 80, 150]', second], true)
  ].join('\n\n');
  await page.evaluate((text) => window.updateLiveInteractiveFixture(text, false), source);
  const charts = page.locator('#rich .markdown-mermaid svg');
  await expect(charts).toHaveCount(3);
  const bars = (index: number) => charts.nth(index).locator('.plot > g[class^="bar-plot-"]');
  const bounds = (index: number) =>
    bars(index)
      .locator('rect')
      .evaluateAll((items) =>
        items.map((item) => {
          // Empty rects can have a (0,0) bounding box even when anchored at the zero tick.
          const { x, y, width, height } = item as SVGRectElement;
          return {
            x: x.baseVal.value,
            y: y.baseVal.value,
            width: width.baseVal.value,
            height: height.baseVal.value
          };
        })
      );
  await expect(bars(1).nth(0).locator('text')).toHaveText(['44.1', '69.7', '113.8']);
  await expect(bars(1).nth(1).locator('text')).toHaveText(['81.5', '110.5', '192']);
  const single = await bounds(0);
  const vertical = await bounds(1);
  const horizontal = await bounds(2);
  expect(single).toHaveLength(3);
  expect(vertical).toHaveLength(6);
  expect(horizontal).toHaveLength(6);
  for (let i = 0; i < 3; i++) {
    const a = vertical[i]!,
      b = vertical[i + 3]!,
      original = single[i]!;
    expect(a.x + a.width).toBeLessThan(b.x);
    expect(a.width).toBeCloseTo(b.width);
    expect(a.x + b.x + b.width).toBeCloseTo(2 * original.x + original.width);
    expect(a.height).toBeCloseTo(original.height);
    expect(b.height).toBeGreaterThan(a.height);
    const left = horizontal[i]!,
      right = horizontal[i + 3]!;
    expect(left.y + left.height).toBeLessThan(right.y);
    expect(right.width).toBeGreaterThan(left.width);
  }
  await expect(bars(2).nth(0).locator('text')).toHaveText(['44.1', '69.7', '113.8']);
  await expect(bars(2).nth(1).locator('text')).toHaveText(['81.5', '110.5', '192']);
});

test('Mermaid XY uses a zero baseline and keeps small values legible', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?live-interactive&chart-style`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  const source = [
    'bar [-50,0,50]',
    'bar [0,0,0]',
    'bar [10,20,30]',
    'y-axis 0 --> 100\nbar [1,20,100]',
    'bar [1,2]',
    'bar [-50,0,50]',
    'bar [10,20,30]'
  ]
    .map((data, index) =>
      [
        '~~~mermaid',
        ...(index === 6 ? ['---', 'config:', '  xyChart:', '    showDataLabel: false', '---'] : []),
        index === 5 ? 'xychart horizontal' : 'xychart-beta',
        'x-axis [A,B,C]',
        data,
        '~~~'
      ].join('\n')
    )
    .join('\n\n');
  await page.evaluate((text) => window.updateLiveInteractiveFixture(text, false), source);
  const plots = page.locator('#rich .markdown-mermaid svg .bar-plot-0');
  await expect(plots).toHaveCount(7);
  const rects = async (i: number) =>
    plots
      .nth(i)
      .locator('rect')
      .evaluateAll((items) =>
        items.map((item) => {
          // Empty rects can have a (0,0) bounding box even when anchored at the zero tick.
          const { x, y, width, height } = item as SVGRectElement;
          return {
            x: x.baseVal.value,
            y: y.baseVal.value,
            width: width.baseVal.value,
            height: height.baseVal.value
          };
        })
      );
  const mixed = await rects(0);
  expect(mixed[0]!.y).toBeCloseTo(mixed[2]!.y + mixed[2]!.height);
  expect(mixed[0]!.height).toBeCloseTo(mixed[2]!.height);
  expect(mixed[1]!.height).toBe(0);
  expect((await rects(1)).map((bar) => bar.height)).toEqual([0, 0, 0]);
  await expect(plots.nth(1).locator('text')).toHaveText(['0', '0', '0']);
  const positive = await rects(2);
  expect(positive[2]!.height / positive[0]!.height).toBeCloseTo(3);
  await expect(plots.nth(3).locator('text')).toHaveText(['1', '20', '100']);
  expect(
    await plots
      .nth(3)
      .locator('text')
      .evaluateAll((items) => items.every((t) => parseFloat(getComputedStyle(t).fontSize) >= 12))
  ).toBe(true);
  await expect(plots.nth(4).locator('text')).toHaveText(['1', '2']);
  await expect(plots.nth(4).locator('rect')).toHaveCount(2);
  const horizontal = await rects(5);
  // SVG serializes x and width independently to two decimals. Check both against zero.
  expect(Math.abs(horizontal[0]!.x + horizontal[0]!.width - horizontal[1]!.x)).toBeLessThan(0.011);
  expect(horizontal[2]!.x).toBe(horizontal[1]!.x);
  expect(horizontal[1]!.width).toBe(0);
  await expect(plots.nth(6).locator('text')).toHaveCount(0);
});

test('Mermaid XY respects the final category axis and explicit truncated ranges', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  await page.evaluate(() =>
    window.updateLiveInteractiveFixture(
      [
        '~~~mermaid\nxychart\n bar [10,20]\n x-axis [A,B]\n y-axis 10 --> 30\n bar [15,25]\n bar [20,30]\n~~~',
        '~~~mermaid\nxychart\n x-axis [A,B,C]\n y-axis -30 --> -10\n bar [-30,-20,-10]\n~~~',
        '~~~mermaid\nxychart\n bar [10]\n bar [20,30,40]\n bar [15,25]\n~~~'
      ].join('\n\n'),
      false
    )
  );
  const charts = page.locator('#rich .markdown-mermaid svg');
  await expect(charts).toHaveCount(3);
  const bars = await charts
    .first()
    .locator('.plot rect')
    .evaluateAll((items) =>
      items.map((el) => ({
        x: (el as SVGRectElement).x.baseVal.value,
        width: (el as SVGRectElement).width.baseVal.value,
        height: (el as SVGRectElement).height.baseVal.value
      }))
    );
  expect(bars).toHaveLength(6);
  expect(bars[0]!.height).toBe(0);
  for (const [a, b] of [
    [0, 2],
    [2, 4],
    [4, 1],
    [1, 3],
    [3, 5]
  ] as const)
    expect(bars[a]!.x + bars[a]!.width).toBeLessThan(bars[b]!.x);
  const negative = await charts
    .nth(1)
    .locator('.plot rect')
    .evaluateAll((items) => items.map((el) => (el as SVGRectElement).getBBox().height));
  expect(negative[2]).toBe(0);
  expect(negative[0]! / negative[1]!).toBeCloseTo(2);
  const middle = charts.nth(1).locator('.plot');
  const tip = await middle.locator('rect').nth(1).boundingBox();
  const label = await middle.getByText('-20', { exact: true }).boundingBox();
  expect(label!.y).toBeGreaterThan(tip!.y + tip!.height);
  const implicit = charts.nth(2).locator('.plot rect');
  await expect(implicit).toHaveCount(6);
  const positions = await implicit.evaluateAll((items) =>
    items.map((el) => el.getBoundingClientRect().left)
  );
  // The shorter series occupy only the first and first two categories respectively.
  const order = [0, 1, 4, 2, 5, 3].map((i) => positions[i]!);
  for (let i = 1; i < order.length; i++) expect(order[i]).toBeGreaterThan(order[i - 1]!);
});

test('Mermaid XY keeps repeated category labels aligned with their own bars and line points', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  await page.evaluate(
    (text) => window.updateLiveInteractiveFixture(text, false),
    '~~~mermaid\nxychart\nx-axis [A,B,A]\nbar [1,2,3]\nline [4,5,6]\n~~~'
  );
  const chart = page.locator('#rich .markdown-mermaid svg');
  const ticks = chart.locator('.bottom-axis text');
  await expect(ticks).toHaveText(['A', 'B', 'A']);
  const centers = await ticks.evaluateAll((items) =>
    items.map((el) => (el as SVGTextElement).transform.baseVal.getItem(0).matrix.e)
  );
  const bars = await chart.locator('.bar-plot-0 rect').evaluateAll((items) =>
    items.map((el) => {
      const { x, width } = (el as SVGRectElement).getBBox();
      return x + width / 2;
    })
  );
  const line = await chart.locator('.line-plot-1 path').evaluate((el) => {
    const path = el as SVGPathElement;
    return path.getPointAtLength(path.getTotalLength()).x;
  });
  expect(bars).toHaveLength(3);
  for (const [i, x] of centers.entries()) {
    if (i) expect(x).toBeGreaterThan(centers[i - 1]!);
    expect(Math.abs(bars[i]! - x)).toBeLessThan(0.011);
  }
  expect(Math.abs(line - centers[2]!)).toBeLessThan(0.011);
});

test('Mermaid XY limits short bar series to the spacing of a longer implicit axis', async ({
  page
}) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  const line = `line [${Array.from({ length: 100 }, (_, i) => i).join(',')}]`;
  const charts = ['xychart', 'xychart horizontal'].map(
    (header) => `~~~mermaid\n${header}\nbar [10,20,30]\n${line}\n~~~`
  );
  await page.evaluate(
    (text) => window.updateLiveInteractiveFixture(text, false),
    charts.join('\n\n')
  );
  const diagrams = page.locator('#rich .markdown-mermaid svg');
  await expect(diagrams).toHaveCount(2);
  for (const [i, axis] of (['x', 'y'] as const).entries()) {
    const bars = diagrams.nth(i).locator('.bar-plot-0 rect');
    await expect(bars).toHaveCount(3);
    const bounds = await bars.evaluateAll(
      (items, axis) =>
        items.map((el) => {
          const box = el.getBoundingClientRect();
          // Implicit numeric categories increase upwards on a horizontal chart.
          return axis === 'x'
            ? { start: box.left, end: box.right }
            : { start: -box.bottom, end: -box.top };
        }),
      axis
    );
    for (const [j, { start, end }] of bounds.entries()) {
      expect(end).toBeGreaterThan(start);
      if (j) expect(bounds[j - 1]!.end).toBeLessThan(start);
    }
    await expect(bars.locator('title')).toHaveText(['10', '20', '30']);
  }
});

test('Mermaid XY separates interleaved samples on an explicit numeric axis', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  const series = (n: number) => `bar [${Array.from({ length: n }, (_, i) => i + 1).join(',')}]`;
  await page.evaluate(
    (text) => window.updateLiveInteractiveFixture(text, false),
    `~~~mermaid\nxychart\nx-axis 1 --> 20\n${series(20)}\n${series(19)}\n~~~`
  );
  const bars = page.locator('#rich .plot rect');
  await expect(bars).toHaveCount(39);
  const bounds = await bars.evaluateAll((items) =>
    items
      .map((el) => {
        const { left, right, width } = el.getBoundingClientRect();
        return { left, right, width };
      })
      .sort((a, b) => a.left - b.left)
  );
  for (const [i, bar] of bounds.entries()) {
    expect(bar.width).toBeGreaterThan(0);
    if (i) expect(bounds[i - 1]!.right).toBeLessThan(bar.left);
  }
  // A close pair at either end must not shrink the bars in the middle.
  expect(bounds[19]!.width).toBeGreaterThan(bounds[2]!.width * 2);
});

test('Mermaid XY dense bars respect data spacing rather than the tick count', async ({ page }) => {
  await page.goto(`${fixture.url}${entry}?live-interactive`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  const values = Array.from({ length: 40 }, (_, i) => 100 + i);
  await page.evaluate(
    (text) => window.updateLiveInteractiveFixture(text, false),
    `~~~mermaid\nxychart-beta\nbar [${values.join(',')}]\n~~~`
  );
  const rects = page.locator('#rich .bar-plot-0 rect');
  await expect(rects).toHaveCount(values.length);
  expect(
    await rects.evaluateAll((items) =>
      items.every(
        (item, index) =>
          index === 0 ||
          items[index - 1]!.getBoundingClientRect().right < item.getBoundingClientRect().left
      )
    )
  ).toBe(true);
  await expect(rects.locator('title')).toHaveText(values.map(String));
});

test('Mermaid v13 renders mixed historical diagrams without activating author links or overrides', async ({
  page
}, info) => {
  const sources = [
    'flowchart LR\n A[原状态] --> B{与上次落库状态相同?}\n B -->|是| C[跳过写库]:::success\n B -->|否| D[批量写库]:::accent',
    'sequenceDiagram\n participant User as 用户\n participant Service as 服务\n User->>Service: 请求\n Service-->>User: 结果',
    'stateDiagram-v2\n [*] --> Active\n Active --> Idle\n Idle --> Active',
    'classDiagram\n Person --> User\n Person : +String name',
    'erDiagram\n USER ||--o{ ITEM : owns',
    'gantt\n dateFormat YYYY-MM-DD\n section Release\n Design :done, draft, 2026-01-01, 3d\n Review :active, review, 2026-01-04, 4d',
    'pie title Jobs\n "Ready" : 70\n "Waiting" : 30',
    'mindmap\n  root((App))\n    Client\n    Server',
    'xychart-beta\n title "代码规模对比（万行）"\n x-axis ["非测试代码", "测试代码", "合计"]\n y-axis "万行" 0 --> 210\n bar [44.1, 69.7, 113.8]\n bar [81.5, 110.5, 192]',
    'xychart horizontal\n x-axis [A,B,C]\n bar [-40,0,20]\n bar [20,-10,50]',
    'gitGraph\n commit\n branch feature\n checkout feature\n commit',
    'C4Context\n Person(user,"User")\n System(app,"App")\n Rel(user,app,"Uses")',
    'requirementDiagram\n requirement check {\n id: 1\n text: Validate\n risk: low\n verifymethod: test\n }',
    'agentflow LR\n A[Planner] --> B[Writer]',
    '---\nconfig:\n  securityLevel: loose\n  htmlLabels: true\n  themeCSS: "body {display:none}"\n---\nflowchart LR\n A[Docs] --> B[Finish]\n click A "https://example.invalid/"'
  ];
  const text = sources.map((src) => `~~~mermaid\n${src}\n~~~`).join('\n\n');
  await page.setViewportSize({ width: 900, height: 820 });
  await page.goto(`${fixture.url}${entry}?live-interactive&chart-style`);
  await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
  await page.evaluate((text) => window.updateLiveInteractiveFixture(text, false), text);
  const root = page.locator('#rich');
  const diagrams = root.locator('.markdown-mermaid > svg');
  await expect(diagrams).toHaveCount(sources.length, { timeout: 15000 });
  await expect(diagrams.last()).toContainText('Docs');
  await expect(
    diagrams.locator('script,style,foreignObject,image,a,[onclick],[onload]')
  ).toHaveCount(0);
  const lightId = await diagrams.last().getAttribute('id');
  for (const name of ['light', 'dark', 'mobile']) {
    if (name === 'dark') {
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
      });
      await page.getByRole('button', { name: 'Use dark diagram palette' }).click();
      await expect(diagrams.last()).not.toHaveAttribute('id', lightId!);
    }
    if (name === 'mobile') await page.setViewportSize({ width: 390, height: 844 });
    await expect(diagrams).toHaveCount(sources.length);
    await page.evaluate(() => document.fonts.ready);
    expect(
      await diagrams.evaluateAll((items) =>
        items.every((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.width <= el.parentElement!.clientWidth + 1;
        })
      )
    ).toBe(true);
    const slices = await root
      .locator('.pieCircle')
      .evaluateAll((items) => items.map((el) => getComputedStyle(el).fill));
    expect(new Set(slices).size).toBe(2);
    for (const value of ['-40', '50'])
      await expect(
        root.locator('.plot text').filter({ hasText: new RegExp('^' + value + '$') })
      ).toHaveCSS('fill', 'rgb(21, 37, 54)');
    await root.screenshot({ path: info.outputPath(`matrix-${name}.png`), animations: 'disabled' });
  }
});
