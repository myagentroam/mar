import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import { onePagePdf } from './support/file-preview-media.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/file-editor-layout.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

test('Editor distinguishes the active completion without committing it', async ({ page }) => {
  await page.clock.install();
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}file-editor-layout.html?text=code&draft&shortcuts`);
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const editor = page.locator('.cm-content');
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText('alphaOne alphaTwo alphaThree al');
  await editor.press('Control+Space');
  const list = page.locator('.cm-tooltip-autocomplete > ul');
  const active = list.locator('[aria-selected="true"]');
  await expect(active).toBeVisible();
  await page.mouse.move(0, 0);
  const first = await active.innerText();
  const forced = await page.evaluate(() => matchMedia('(forced-colors: active)').matches);
  if (forced) await expect(active).toHaveCSS('outline-style', 'solid');
  const firstRow = list.locator('li').first();
  const inset = await firstRow.evaluate((el) => {
    const row = el.getBoundingClientRect();
    const parent = el.parentElement!;
    const left = parent.getBoundingClientRect().left;
    return [row.left - left, left + parent.clientWidth - row.right];
  });
  for (const side of inset) expect(Math.abs(side - 5)).toBeLessThan(1);
  // Advance past CodeMirror's guard against keys typed while the list is opening.
  await page.clock.fastForward(100);
  await editor.press('ArrowDown');
  await expect(active).not.toHaveText(first);
  if (forced) await expect(active).toHaveCSS('outline-style', 'solid');
  else {
    const background = await firstRow.evaluate((el) => getComputedStyle(el).backgroundColor);
    await expect(active).not.toHaveCSS('background-color', background);
  }
  await expect(firstRow).toHaveCSS('outline-style', 'none');
  await editor.press('Escape');
  await expect(list).toBeHidden();
  await expect(editor).toHaveText('alphaOne alphaTwo alphaThree al');
});

test('Find keeps the query and match controls separate under text enlargement', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 500 });
  await page.goto(`${fixture.url}file-editor-layout.html?text=markdown&shortcuts`);
  await page.getByRole('button', { name: 'Find in file', exact: true }).click();
  const query = page.getByPlaceholder('Find', { exact: true });
  await query.fill('test');
  const bar = page.getByRole('search', { name: 'Find in file' });
  for (const scale of [100, 200]) {
    await page.evaluate((size) => (document.documentElement.style.fontSize = `${size}%`), scale);
    const field = (await query.boundingBox())!;
    const count = (await bar.getByText('0 / 0').boundingBox())!;
    expect(field.width).toBeGreaterThan(45);
    if (scale === 200) expect(field.y + field.height).toBeLessThanOrEqual(count.y);
    else expect(field.x + field.width).toBeLessThan(count.x);
    const controls = await bar
      .locator('.mar-icon-action')
      .evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect()));
    expect(controls).toHaveLength(3);
    for (const [i, button] of controls.entries()) {
      expect(button.y).toBe(controls[0]!.y);
      expect(button.right).toBeLessThanOrEqual(320);
      if (i) expect(button.left - controls[i - 1]!.right).toBeCloseTo(4, 1);
    }
  }
});

for (const diff of [true, false]) {
  test(`Mobile code text keeps its own scale in ${diff ? 'Git Diff' : 'the file editor'}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const query = diff ? 'diff=WORKING_TREE&diff-code=1&theme=dark' : 'text=code&draft=1';
    await page.goto(`${fixture.url}file-editor-layout.html?${query}`);
    const editor = page.locator(diff ? '.unified-diff-code' : '.cm-content');
    const line = editor.locator(diff ? '.unified-diff-line-content' : '.cm-line').first();
    await expect(line).toBeVisible();
    // Simulate an inherited text adjustment on engines that implement it.
    const adjusts = await page.evaluate(() => {
      document.body.style.setProperty('-webkit-text-size-adjust', '150%');
      return CSS.supports('-webkit-text-size-adjust', '100%');
    });
    const gutter = editor.locator('.unified-diff-line.is-context').first();
    async function expectScale(size: string) {
      if (adjusts) await expect(line).toHaveCSS('-webkit-text-size-adjust', '100%');
      await expect(line).toHaveCSS('font-size', size);
      if (diff) {
        expect(
          await gutter.evaluate((row) =>
            ['::before', '::after'].map((side) => getComputedStyle(row, side).fontSize)
          )
        ).toEqual([size, size]);
      } else {
        await expect(page.locator('.cm-lineNumbers .cm-gutterElement').first()).toHaveCSS(
          'font-size',
          size
        );
      }
    }
    await expectScale('13px');
    if (!diff) {
      await expect(editor).toHaveAttribute('contenteditable', 'false');
      await page.getByRole('button', { name: 'Edit file', exact: true }).click();
      await expect(editor).toHaveAttribute('contenteditable', 'true');
      await editor.focus();
      await expect(line).toHaveCSS('font-size', '13px');
    }
    await editor.evaluate((element) => {
      for (const [type, pointerId, clientX] of [
        ['pointerdown', 1, 50],
        ['pointerdown', 2, 150],
        ['pointermove', 2, 200],
        ['pointerup', 2, 200],
        ['pointerup', 1, 50]
      ] as const) {
        element.dispatchEvent(
          new PointerEvent(type, { bubbles: true, pointerType: 'touch', pointerId, clientX })
        );
      }
    });
    await expectScale('19.5px');
  });
}

test('patch gutters show real coordinates without polluting copied text', async ({ page }) => {
  await page.goto(`${fixture.url}file-editor-layout.html?diff=HISTORY&diff-code&shortcuts`);
  const patch = page.locator('.unified-history-diff');
  await expect(patch).toHaveCSS('font-size', '13px');
  const rows = patch.locator('code > span');
  const coords = await rows.evaluateAll((items) =>
    items.map((item) => [item.getAttribute('data-old-line'), item.getAttribute('data-new-line')])
  );
  expect(coords.slice(3, 10)).toEqual([
    [null, null],
    ['1', '1'],
    ['2', '2'],
    ['3', null],
    [null, '3'],
    [null, '4'],
    ['4', '5']
  ]);
  await patch.click();
  await page.getByRole('button', { name: 'Select preview content' }).click();
  // Firefox omits block boundaries in Selection.toString() but copies them as newlines.
  const expected = (await rows.allTextContents()).join('\n');
  await page.keyboard.press('ControlOrMeta+c');
  await page.evaluate(() => {
    const destination = document.createElement('textarea');
    destination.id = 'paste-target';
    document.body.append(destination);
    destination.focus();
  });
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.locator('#paste-target')).toHaveValue(expected);
  await expect(page.locator('.diff-preview-toolbar [data-mar-icon^="chevron-"]')).toHaveCount(0);
});

test('patch menu navigation returns arrow keys to the diff body', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 400 });
  await page.goto(
    `${fixture.url}file-editor-layout.html?diff=HISTORY&diff-code&shortcuts&multi-hunk`
  );
  const toolbar = page.locator('.diff-preview-toolbar');
  const more = toolbar.getByRole('button', { name: 'More file actions' });
  const menu = toolbar.getByRole('menu');
  await more.click();
  await page.keyboard.press('ArrowDown');
  await expect(toolbar).toContainText('Changes 1 / 2');
  await menu.getByRole('menuitem', { name: 'Next change' }).click();
  await expect(menu).toBeHidden();
  await expect(toolbar).toContainText('Changes 2 / 2');
  await expect(page.getByText('+updated', { exact: true })).toBeInViewport();
  await page.keyboard.press('ArrowUp');
  await expect(toolbar).toContainText('Changes 1 / 2');
  await expect(menu).toBeHidden();
});

test('Markdown switches between rendered drafts and source without saving or losing the external action', async ({
  page
}) => {
  await page.goto(`${fixture.url}file-editor-layout.html?text=markdown&draft&shortcuts`);
  const preview = page.locator('.markdown-file-preview');
  const external = page.getByRole('button', { name: 'Open Markdown preview' });
  const edit = page.getByRole('button', { name: 'Edit file', exact: true });
  await expect(preview).toHaveText('Recovered unsaved content');
  await expect(external).toBeVisible();
  await expect(page.locator('[data-file-symbol-toggle]:visible')).toHaveCount(0);
  await edit.click();
  await expect(external).toBeVisible();
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('# Draft **heading**');
  await page.getByRole('button', { name: 'Read-only file' }).click();
  await expect(preview.getByRole('heading')).toHaveText('Draft heading');
  await expect(page.locator('html')).not.toHaveAttribute('data-saved-draft');
  await page.getByRole('button', { name: 'Find in file', exact: true }).click();
  const query = page.getByPlaceholder('Find', { exact: true });
  await expect(page.locator('.inline-find-bar')).toBeVisible();
  await expect(query).toBeVisible();
  await query.fill('draft heading');
  await expect(page.locator('.inline-find-count')).toHaveText('1 / 1');
  await expect(page.locator('.inline-find-count')).toHaveCSS(
    'font-variant-numeric',
    'tabular-nums'
  );
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(CSS.highlights.get('mar-file-find') ?? [], (range) => range.toString())
      )
    )
    .toEqual(['Draft heading']);
  await query.fill('**');
  await expect(page.locator('.inline-find-count')).toHaveText('0 / 0');
  await edit.click();
  await expect(query).toBeHidden();
  expect(await page.evaluate(() => CSS.highlights.has('mar-file-find'))).toBe(false);
  await expect(editor).toHaveText('# Draft **heading**');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute(
    'data-saved-draft',
    JSON.stringify({ value: '# Draft **heading**', revision: 'draft-revision' })
  );
});

test('Markdown navigation history restores the source location after reading the rendered document', async ({
  page
}) => {
  await page.goto(`${fixture.url}file-editor-layout.html?text=markdown&long&shortcuts`);
  await expect(page.locator('.markdown-file-preview')).toBeVisible();
  await page.getByRole('button', { name: 'Return to source location' }).click();
  await expect(page.locator('.cm-activeLine')).toContainText('Last line of the long file');
  await expect(page.locator('.cm-content')).toBeFocused();
  await expect(page.locator('.cm-activeLine')).toBeInViewport();
});

test('Markdown line targets open read-only source instead of the rendered document', async ({
  page
}) => {
  await page.goto(`${fixture.url}file-editor-layout.html?text=markdown&line`);
  await expect(page.locator('.cm-content')).toHaveAttribute('contenteditable', 'false');
  await expect(page.locator('.cm-activeLine')).toHaveText('Original content');
});

test('Markdown download moves into More at narrow widths and settings returns focus', async ({
  page
}) => {
  await page.setViewportSize({ width: 768, height: 720 });
  await page.goto(`${fixture.url}file-editor-layout.html?text=markdown&source&draft=1`);
  const tools = page.locator('.file-preview-desktop-actions');
  const more = tools.getByRole('button', { name: 'More file actions' });
  await more.click();
  await expect(tools.getByRole('menuitem', { name: 'Download file' })).toBeVisible();
  await tools.getByRole('menuitem', { name: 'Markdown Preview Settings' }).click();
  const dialog = page.getByRole('dialog', { name: 'Markdown Preview Settings' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(tools.getByRole('button', { name: 'Download file' })).toBeVisible();
  await more.click();
  await expect(tools.getByRole('menuitem', { name: 'Markdown Preview Settings' })).toBeVisible();
  await expect(tools.getByRole('menuitem', { name: 'Download file' })).toHaveCount(0);
});

test('standalone Git Diff loads its shared preview actions', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.goto(`${fixture.url}isolated-git-diff.html`);
  const actions = page.locator('.diff-preview-toolbar');
  await expect(actions).toBeVisible();
  await expect(actions).toHaveCSS('display', 'flex');
  const [gap, rootSize] = await actions.evaluate((element) => [
    parseFloat(getComputedStyle(element).columnGap),
    parseFloat(getComputedStyle(document.documentElement).fontSize)
  ]);
  expect(gap).toBeCloseTo(rootSize! * 0.4, 1);
  expect(requests.some((url) => /Workspace(?:Text|Format)FilePage\.vue/u.test(url))).toBe(false);
});

test('A long Diff filename truncates without hiding the mode on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}file-editor-layout.html?diff=HISTORY&long-name=1`);
  const header = page.locator('.workspace-file-page-frame-header');
  const heading = header.getByRole('heading', { name: /^feature-.*\.txt$/u });
  const mode = header.getByText('Git Diff', { exact: true });
  await expect(mode).toBeVisible();
  await expect(heading).toHaveCSS('text-overflow', 'ellipsis');
  const geometry = await heading.evaluate((element) => ({
    scroll: element.scrollWidth,
    available: element.clientWidth
  }));
  expect(geometry.scroll).toBeGreaterThan(geometry.available);
  const modeBox = (await mode.boundingBox())!;
  expect(modeBox.x + modeBox.width).toBeLessThan(390);
});

for (const [width, height, theme, reducedMotion] of [
  [390, 844, 'dark', 'no-preference'],
  [390, 844, 'light', 'no-preference'],
  [320, 720, 'dark', 'reduce'],
  [667, 375, 'dark', 'reduce']
] as const) {
  test(`Mobile file dock shares its right edge at ${width}px (${theme})`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion });
    for (const [name, mode, count] of [
      ['diff', 'diff=HISTORY&diff-code', 5],
      ['code', 'text=code&draft=1', 4],
      ['image', 'image=landscape', 5],
      ['download', 'preview-state=unsupported', 1]
    ] as const) {
      await page.goto(`${fixture.url}file-editor-layout.html?${mode}&theme=${theme}`);
      const dock = page.locator('.workspace-file-mobile-actions');
      const content = page.locator('.workspace-file-page-frame-content');
      const buttons = dock.getByRole('button');
      await expect(buttons).toHaveCount(count === 1 ? 1 : count + 1);
      if (name === 'code')
        await expect(dock.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
      await expect(dock).toBeVisible();
      const box = (await dock.boundingBox())!;
      const body = (await content.boundingBox())!;
      expect(box.x).toBeGreaterThan(0);
      expect(box.x + box.width).toBeCloseTo(width - 12, 1);
      expect(box.y + box.height).toBeCloseTo(height - 12, 1);
      expect(body.y).toBeLessThan(box.y);
      expect(body.y + body.height).toBeCloseTo(height, 1);
      expect(box.y + box.height).toBeLessThan(body.y + body.height);
      const targets = await buttons.evaluateAll((items) =>
        items.map((item) => {
          const { x, y, width, height } = item.getBoundingClientRect();
          return { x, y, width, height };
        })
      );
      expect(new Set(targets.map(({ y }) => y)).size).toBe(1);
      expect(targets.every(({ width, height }) => width === 36 && height === 36)).toBe(true);
      expect(targets.slice(1).every(({ x }, index) => x - targets[index]!.x === 40)).toBe(true);

      if (width === 390) {
        await page.screenshot({
          path: info.outputPath(`${name}-${theme}.png`),
          animations: 'disabled'
        });
      }
      if (name === 'download') {
        await expect(dock.getByRole('button', { name: 'Download file' })).toBeVisible();
        continue;
      }
      const more = dock.getByRole('button', { name: 'More file actions' });
      const menu = dock.getByRole('menu', { name: 'More file actions' });
      const toggle = dock.getByRole('button', { name: /file toolbar$/u });
      await expect(toggle).toHaveAccessibleName('Collapse file toolbar');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(toggle.locator('[data-mar-icon="chevrons-right"]')).toBeVisible();
      const toggleBox = await toggle.boundingBox();
      await more.click();
      await expect(menu).toBeVisible();
      const menuBox = (await menu.boundingBox())!;
      const moreBox = (await more.boundingBox())!;
      expect(menuBox.x + menuBox.width).toBeCloseTo(moreBox.x + moreBox.width, 1);
      expect(menuBox.y + menuBox.height).toBeLessThan(moreBox.y);
      expect(await dock.boundingBox()).toEqual(box);
      expect(await content.boundingBox()).toEqual(body);
      if (width === 390 && name === 'diff') {
        await page.mouse.move(width / 2, height / 2);
        await page.screenshot({
          path: info.outputPath(`diff-menu-${theme}.png`),
          animations: 'disabled'
        });
      }
      const popup = dock.locator('.mar-ui-dropdown__popup.mar-ui-popup--animated-exit').last();
      await expect(popup).toHaveCSS('opacity', '1');
      await popup.evaluate((element) => {
        element.addEventListener('transitionrun', (event) => {
          if ((event as TransitionEvent).propertyName === 'opacity')
            element.setAttribute('data-exit-ran', 'true');
        });
      });
      await page.keyboard.press('Escape');
      await expect(more).toBeFocused();
      await expect(more).toHaveAttribute('aria-expanded', 'false');
      await expect(popup).toHaveAttribute('inert', '');
      if (reducedMotion === 'no-preference') {
        await expect(popup).toHaveAttribute('data-exit-ran', 'true');
      } else {
        await expect(popup).not.toHaveAttribute('data-exit-ran', 'true');
      }
      await expect(menu).not.toBeVisible();
      await expect(popup).toBeHidden();
      expect(await dock.boundingBox()).toEqual(box);
      expect(await content.boundingBox()).toEqual(body);

      await more.click();
      await expect(menu).toBeVisible();
      const reveal = dock.locator('.workspace-floating-actions-reveal');
      await reveal.evaluate((element: HTMLElement) => {
        element.addEventListener('transitionrun', (event) => {
          if (event.propertyName === 'grid-template-columns')
            element.setAttribute('data-width-transition-ran', 'true');
        });
      });
      await dock.evaluate((element) => {
        const edge = element.getBoundingClientRect().right;
        const observer = new ResizeObserver(() => {
          const { right, width } = element.getBoundingClientRect();
          if (Math.abs(right - edge) > 0.5) element.setAttribute('data-right-edge-moved', 'true');
          if (width === 46) observer.disconnect();
        });
        observer.observe(element);
      });
      await toggle.click();
      await expect(toggle).toHaveAccessibleName('Expand file toolbar');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(toggle.locator('[data-mar-icon="chevrons-left"]')).toBeVisible();
      await expect(menu).not.toBeVisible();
      await expect(buttons).toHaveCount(1);
      await expect(reveal).toHaveAttribute('inert', '');
      await expect.poll(async () => (await dock.boundingBox())?.width).toBe(46);
      await expect(dock).not.toHaveAttribute('data-right-edge-moved', 'true');
      expect(await toggle.boundingBox()).toEqual(toggleBox);
      expect(await content.boundingBox()).toEqual(body);
      if (reducedMotion === 'no-preference') {
        await expect(reveal).toHaveAttribute('data-width-transition-ran', 'true');
      } else {
        await expect(reveal).not.toHaveAttribute('data-width-transition-ran', 'true');
      }
      if (width === 390 && name === 'diff') {
        await page.mouse.move(width / 2, height / 2);
        await page.screenshot({
          path: info.outputPath(`diff-collapsed-${theme}.png`),
          animations: 'disabled'
        });
      }
      await toggle.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(toggle).toBeFocused();
      await expect.poll(() => dock.boundingBox()).toEqual(box);
      await expect(buttons).toHaveCount(count + 1);
      expect(await toggle.boundingBox()).toEqual(toggleBox);
      expect(await content.boundingBox()).toEqual(body);
      if (name === 'diff') {
        await page.keyboard.press('Shift+Tab');
        await expect(more).toBeFocused();
        await expect(more).toHaveCSS('outline-style', 'solid');
        await expect(more).toHaveCSS('outline-width', '2px');
        await page.keyboard.press('Enter');
        await menu.getByRole('menuitem', { name: 'Find in file' }).click();
        await expect(page.getByRole('search', { name: 'Find in file' })).toBeVisible();
      }
    }
  });
}

test('Reopening More during its exit keeps the new menu interactive', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}file-editor-layout.html?diff=HISTORY&diff-code`);
  const more = page.getByRole('button', { name: 'More file actions' });
  const menu = page.getByRole('menu', { name: 'More file actions' });
  await more.click();
  await expect(menu).toHaveCSS('opacity', '1');
  await more.evaluate((button: HTMLButtonElement) => {
    const menu = button.parentElement!.querySelector('[role="menu"]')!;
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    button.click();
  });
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(menu).toHaveCSS('opacity', '1');
  await menu.getByRole('menuitem', { name: 'Find in file' }).click();
  await expect(page.getByRole('search', { name: 'Find in file' })).toBeVisible();
});

for (const width of [320, 390, 1280]) {
  test(`File image controls share the existing file actions at ${width}px`, async ({
    page
  }, info) => {
    const mobile = width < 768;
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });
    await page.goto(`${fixture.url}file-editor-layout.html?image=landscape`);
    const surface = page.locator('.file-preview-surface');
    const actions = surface.locator(
      mobile ? '.workspace-file-mobile-actions' : '.file-preview-desktop-actions'
    );
    const zoom = actions.getByRole('button', { name: 'Zoom in', exact: true });
    const pan = actions.getByRole('button', { name: 'Pan image', exact: true });
    const download = actions.getByRole('button', { name: /Download/ });
    await expect(zoom).toBeVisible();
    if (!mobile) await expect(download).toBeVisible();
    await expect(pan).toBeDisabled();
    await expect(pan.locator('[data-mar-icon="pan"]')).toBeVisible();
    await zoom.click();
    await expect(pan).toBeEnabled();
    if (width !== 320) {
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: info.outputPath('file-image-actions.png'),
        animations: 'disabled'
      });
    }
    const controls = await actions
      .getByRole('group', { name: 'Image controls' })
      .evaluate((group) =>
        Array.from(group.querySelectorAll('button[id], :scope > button')).map((button) =>
          button.getBoundingClientRect()
        )
      );
    expect(controls).toHaveLength(4);
    const gaps = controls.slice(1).map((box, i) => box.left - controls[i]!.right);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(1);
    if (mobile) {
      const separators = await actions
        .getByRole('group', { name: 'Image controls' })
        .evaluate((group) =>
          Array.from(group.children)
            .filter((control) => !control.matches('[role="menu"]'))
            .map((control) => getComputedStyle(control, '::before').content)
        );
      expect(separators).toEqual(['none', '""', '""', '""']);
      const toolbarBox = (await actions.boundingBox())!;
      const viewport = (await surface.locator('.mar-image-preview-viewport').boundingBox())!;
      const frame = (await surface.locator('.workspace-file-page-frame').boundingBox())!;
      expect(toolbarBox.x).toBeGreaterThan(0);
      expect(toolbarBox.y).toBeGreaterThan(viewport.y);
      expect(toolbarBox.y).toBeLessThan(viewport.y + viewport.height);
      expect(toolbarBox.y + toolbarBox.height).toBeCloseTo(frame.y + frame.height - 12, 1);
    }
    await pan.click();
    const menu = page.getByRole('menu', { name: 'Pan image', exact: true });
    await menu.getByRole('menuitem', { name: 'Pan left', exact: true }).click();
    await expect(menu).not.toBeVisible();
    if (mobile) {
      const more = actions.getByRole('button', { name: 'More file actions' });
      await more.click();
      await expect(actions.getByRole('menuitem', { name: 'Download file' })).toBeVisible();
      await expect(zoom).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(more).toBeFocused();
      await expect(actions.getByRole('menu', { name: 'More file actions' })).not.toBeVisible();
    }
  });
}

test('The floating download action leaves landscape video controls unobstructed', async ({
  page
}) => {
  await page.setViewportSize({ width: 667, height: 375 });
  // A single 640x360 VP8 frame also works in WebKit builds without MediaRecorder.
  const path = fileURLToPath(new URL('./support/fixtures/landscape.webm', import.meta.url));
  await page.route('**/preview-fixture.webm', (route) =>
    route.fulfill({ contentType: 'video/webm', path })
  );
  await page.goto(`${fixture.url}file-editor-layout.html?preview-state=video`);
  const player = page.locator('video[controls]');
  await expect
    .poll(() => player.evaluate((element: HTMLVideoElement) => element.videoWidth))
    .toBe(640);
  await expect(player).toHaveJSProperty('videoHeight', 360);
  const toolbar = page.locator('.workspace-file-mobile-actions');
  await expect(toolbar.getByRole('button', { name: 'Download file' })).toBeVisible();
  const video = (await player.boundingBox())!;
  const overlay = (await toolbar.boundingBox())!;
  expect(video.y + video.height).toBeLessThanOrEqual(overlay.y);
});

test('The last PDF page scrolls clear of the floating download action', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 440 });
  await page.route('**/preview-fixture.pdf', (route) =>
    route.fulfill({ contentType: 'application/pdf', body: onePagePdf() })
  );
  await page.goto(`${fixture.url}file-editor-layout.html?preview-state=pdf`);
  const canvas = page.locator('canvas.pdf-file-preview-page');
  await expect(canvas).toBeVisible();
  await expect
    .poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.height))
    .toBeGreaterThan(150);
  await expect(page.locator('.file-preview-loading')).toHaveCount(0);
  const scroll = await canvas.evaluate((element) => {
    const container = element.closest('.mar-file-preview-content')!;
    container.scrollTop = container.scrollHeight;
    return container.scrollTop;
  });
  expect(scroll).toBeGreaterThan(0);
  const pageBox = (await canvas.boundingBox())!;
  const overlay = (await page.locator('.workspace-file-mobile-actions').boundingBox())!;
  expect(pageBox.y + pageBox.height).toBeLessThanOrEqual(overlay.y);
});

test('The mobile file preview counts the dialog safe area only once', async ({
  page,
  context,
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'Safe-area emulation uses a Chromium session');
  const width = 667;
  const height = 375;
  const right = 44;
  const bottom = 21;
  await page.setViewportSize({ width, height });
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setSafeAreaInsetsOverride', {
    insets: { left: 44, right, top: 0, bottom }
  });
  await page.goto(`${fixture.url}file-editor-layout.html?image=landscape`);
  const frame = page.locator('.workspace-file-page-frame');
  const toolbar = frame.locator('.workspace-file-mobile-actions');
  await expect(toolbar).toBeVisible();
  const panel = (await frame.boundingBox())!;
  const overlay = (await toolbar.boundingBox())!;
  expect(panel.x + panel.width).toBeCloseTo(width - right, 1);
  expect(panel.y + panel.height).toBeCloseTo(height - bottom, 1);
  expect(overlay.x + overlay.width).toBeCloseTo(width - right - 12, 1);
  expect(overlay.y + overlay.height).toBeCloseTo(height - bottom - 12, 1);
});

test('File image pan menu closes when its toolbar is collapsed or hidden at a breakpoint', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}file-editor-layout.html?image=landscape`);
  const menu = page.getByRole('menu', { name: 'Pan image', exact: true });
  const mobilePan = page.locator('.workspace-file-mobile-actions button[aria-label="Pan image"]');
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await mobilePan.click();
  await expect(menu).toBeVisible();

  const toggle = page.getByRole('button', { name: /file toolbar$/u });
  // Keyboard activation has no outside pointer event to dismiss the nested menu.
  await toggle.evaluate((element: HTMLButtonElement) => element.click());
  await expect(menu).not.toBeVisible();
  await expect(mobilePan).toHaveAttribute('aria-expanded', 'false');
  await toggle.press('Enter');
  await mobilePan.click();
  await expect(menu).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(menu).not.toBeVisible();
  await expect(mobilePan).toHaveAttribute('aria-expanded', 'false');
  const desktopPan = page.getByRole('button', { name: 'Pan image', exact: true });
  await desktopPan.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).not.toBeVisible();
  await expect(desktopPan).toBeFocused();
  await desktopPan.click();
  await expect(menu).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(menu).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Pan image', exact: true })).toBeEnabled();
});

// @test-covers packages/web-core/src/view/workspace/DecodedPreviewImage.vue
for (const width of [320, 1280]) {
  test(`File image loads a bounded preview, then retries the original in place at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const reads: string[] = [];
    await page.route('**/api/workspaces/demo/files/content?*', async (route) => {
      const url = new URL(route.request().url());
      expect(url.searchParams.get('path')).toBe('photo.png');
      expect(url.searchParams.get('nodeId')).toBe('node');
      const preview = url.searchParams.has('maxWidth');
      reads.push(preview ? 'preview' : 'original');
      if (preview) {
        expect(url.searchParams.get('maxWidth')).toBe('2560');
        expect(url.searchParams.get('maxHeight')).toBe('2560');
      } else if (reads.length === 2) return route.fulfill({ status: 503 });
      await route.fulfill({
        contentType: 'image/svg+xml',
        headers: preview ? { 'x-mar-image-resized': '1' } : {},
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${preview ? 2560 : 4000}" height="900"/>`
      });
    });
    await page.goto(`${fixture.url}file-editor-layout.html?preview-state=remote-image`);
    const toolbar = page.locator(
      width < 768 ? '.workspace-file-mobile-actions' : '.file-preview-desktop-actions'
    );
    const original = toolbar.getByRole('button', { name: 'View original' });
    const image = page.locator('.file-binary-preview:visible');
    await expect(original).toBeVisible();
    await expect(original).toBeInViewport({ ratio: 1 });
    await expect(image).toHaveJSProperty('naturalWidth', 2560);
    expect(reads).toEqual(['preview']);
    if (width < 768) await toolbar.getByRole('button', { name: 'More file actions' }).click();
    await toolbar
      .getByText(/^Download(?: file)?$/)
      .filter({ visible: true })
      .click();
    await expect(page.locator('html')).toHaveAttribute('data-state-action', 'download');
    await original.click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(image).toHaveJSProperty('naturalWidth', 2560);
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(original).toHaveCount(0);
    await expect(image).toHaveJSProperty('naturalWidth', 4000);
    expect(reads).toEqual(['preview', 'original', 'original']);
    await toolbar.getByRole('button', { name: 'Zoom in' }).click();
    await expect(toolbar.getByRole('button', { name: 'Fit image' })).toBeEnabled();
  });
}

test('File image wheel zoom follows the cursor and dragging stays within the preview', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}file-editor-layout.html?image=landscape`);
  const dialog = page.locator('.file-preview-surface');
  const image = dialog.getByRole('img', { name: 'sample.svg', exact: true });
  const fit = dialog.getByRole('button', { name: 'Fit image', exact: true });
  await expect(fit).toBeDisabled();
  const initial = (await image.boundingBox())!;
  const viewportElement = image.locator('..');
  for (const modifier of ['ctrlKey', 'metaKey'] as const) {
    expect(
      await viewportElement.evaluate(
        (element, key) =>
          element.dispatchEvent(
            new WheelEvent('wheel', { deltaY: -450, cancelable: true, [key]: true })
          ),
        modifier
      )
    ).toBe(true);
    await expect(fit).toBeDisabled();
  }
  const x = initial.x + initial.width * 0.4;
  const y = initial.y + initial.height * 0.6;
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -450);
  await expect.poll(async () => (await image.boundingBox())!.width).toBeGreaterThan(initial.width);
  const enlarged = (await image.boundingBox())!;
  expect((x - enlarged.x) / enlarged.width).toBeCloseTo(0.4, 2);
  expect((y - enlarged.y) / enlarged.height).toBeCloseTo(0.6, 2);

  await page.mouse.down();
  await page.mouse.move(x + 70, y - 40);
  const dragged = (await image.boundingBox())!;
  expect(dragged.x - enlarged.x).toBeCloseTo(70, 0);
  expect(dragged.y - enlarged.y).toBeCloseTo(-40, 0);
  await page.mouse.move(0, 0, { steps: 5 });
  await page.mouse.up();
  await expect(dialog).toBeVisible();
  const viewport = (await image.locator('..').boundingBox())!;
  const bounded = (await image.boundingBox())!;
  expect(bounded.x + bounded.width).toBeGreaterThanOrEqual(viewport.x + viewport.width - 1);
  expect(bounded.y + bounded.height).toBeGreaterThanOrEqual(viewport.y + viewport.height - 1);
  await viewportElement.press('ArrowLeft');
  await expect.poll(async () => (await image.boundingBox())!.x).toBeGreaterThan(bounded.x);

  await fit.click();
  await expect.poll(() => image.boundingBox()).toEqual(initial);
});

for (const shape of ['small', 'landscape', 'portrait']) {
  test(`File image previews fit their stable surface without upscaling: ${shape}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1920, height: 1200 });
    await page.goto(`${fixture.url}file-editor-layout.html?image=${shape}`);
    const surface = page.locator('.file-preview-surface');
    await surface.evaluate((el: HTMLElement) =>
      el.style.setProperty('--mar-control-bg-color-overlay', '#173b4a')
    );
    await expect(surface).toHaveCSS('background-color', 'rgb(23, 59, 74)');
    const image = surface.getByRole('img', { name: 'sample.svg', exact: true });
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0);
    const handle = await image.elementHandle();
    for (const mobile of [false, true]) {
      if (mobile) await page.setViewportSize({ width: 390, height: 844 });
      await expect(surface).toHaveCSS('width', mobile ? '390px' : '1440px');
      await expect(surface).toHaveCSS('height', mobile ? '844px' : '960px');
      const size = await image.evaluate((el: HTMLImageElement) => {
        const area = el.parentElement!;
        const css = getComputedStyle(area);
        const bounds = el.getBoundingClientRect();
        return {
          width: bounds.width,
          height: bounds.height,
          naturalWidth: el.naturalWidth,
          naturalHeight: el.naturalHeight,
          availableWidth:
            area.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight),
          availableHeight:
            area.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)
        };
      });
      const scale = Math.min(
        1,
        size.availableWidth / size.naturalWidth,
        size.availableHeight / size.naturalHeight
      );
      expect(size.width).toBeCloseTo(size.naturalWidth * scale, 0);
      expect(size.height).toBeCloseTo(size.naturalHeight * scale, 0);
      expect(await handle!.evaluate((el) => el.isConnected)).toBe(true);
      await expect(
        surface.getByRole('button', { name: 'Close this dialog', exact: true })
      ).toBeVisible();
    }
    if (shape === 'portrait')
      await page.screenshot({ path: testInfo.outputPath('mobile-file-image-preview.png') });
  });
}

test('Working-tree Diff keeps its minimap inside the content inset across viewports', async ({
  page
}, testInfo) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}file-editor-layout.html?diff=WORKING_TREE&long=1`);
    const content = page.locator('.unified-diff-content');
    const minimap = content.locator('.diff-minimap');
    const code = content.locator('.unified-diff-code');
    await expect(minimap).toBeVisible();
    const background = await code.evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect(content).toHaveCSS('background-color', background);
    const gaps = await content.evaluate((element) => {
      const outer = element.getBoundingClientRect();
      const pane = element.querySelector('.unified-diff-pane')!.getBoundingClientRect();
      const map = element.querySelector('.diff-minimap')!.getBoundingClientRect();
      const code = element.querySelector<HTMLElement>('.unified-diff-code')!;
      const inset = parseFloat(getComputedStyle(element).paddingLeft);
      return [
        pane.left - outer.left - inset,
        pane.top - outer.top - inset,
        outer.bottom - pane.bottom - inset,
        outer.right - map.right - inset - (code.offsetWidth - code.clientWidth),
        map.top - outer.top - inset,
        outer.bottom - map.bottom - inset - (code.offsetHeight - code.clientHeight)
      ];
    });
    for (const gap of gaps.slice(0, -1)) expect(Math.abs(gap)).toBeLessThan(1);
    const bounds = (await minimap.boundingBox())!;
    if (width < 768) {
      const toolbar = page.locator('.workspace-file-mobile-actions');
      await expect(toolbar).toBeVisible();
      const overlay = (await toolbar.boundingBox())!;
      expect(bounds.y + bounds.height).toBeCloseTo(overlay.y, 0);
    } else {
      expect(Math.abs(gaps.at(-1)!)).toBeLessThan(1);
    }
    await minimap.click({ position: { x: bounds.width / 2, y: bounds.height - 2 } });
    await expect
      .poll(() =>
        code.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
      )
      .toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath(`diff-inset-minimap-${width}.png`) });
  }
});

test('Working-tree Diff minimap text follows the body colors in dark and light themes', async ({
  page
}, testInfo) => {
  for (const theme of ['dark', 'light']) {
    await page.goto(
      `${fixture.url}file-editor-layout.html?diff=WORKING_TREE&diff-code=1&theme=${theme}`
    );
    for (const kind of ['added', 'deleted', 'context']) {
      const bodyText = page.locator(`.unified-diff-line.is-${kind} .unified-diff-line-content`);
      const mapRow = page.locator(`.diff-minimap-row.is-${kind}`);
      const mapText = mapRow.locator(':scope > span');
      await expect(mapText).toHaveText((await bodyText.textContent())!);
      await expect(mapText).toHaveCSS(
        'color',
        await bodyText.evaluate((element) => getComputedStyle(element).color)
      );
      await expect(mapText.locator('*')).toHaveCount(0);
      if (kind !== 'context')
        await expect(mapRow).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    await page.locator('.unified-diff-content').screenshot({
      path: testInfo.outputPath(`diff-minimap-colors-${theme}.png`)
    });
  }
});

test('The Diff minimap mirrors the displayed rows when the file preview is truncated', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}file-editor-layout.html?diff=WORKING_TREE&diff-code&diff-truncated`
  );
  await expect(page.getByText('Showing the first 512 KiB')).toBeVisible();
  const lines = ['old', 'const preview = true;', '// unchanged context'];
  await expect(page.locator('.unified-diff-line-content')).toHaveText(lines);
  await expect(page.locator('.diff-minimap-row')).toHaveText(lines);
});

test('Light editor preserves contrast for selected syntax and the active search result', async ({
  page
}) => {
  await page.goto(`${fixture.url}file-editor-layout.html?text=markdown&source&draft=1&theme=light`);
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const content = page.locator('.cm-content');
  await content.fill('# hello');
  const title = content.locator('.cm-line span').last();
  await expect(title).toHaveCSS('color', 'rgb(36, 86, 166)');
  await content.press('ControlOrMeta+a');
  await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
  const foreground = await content.evaluate((el) => getComputedStyle(el).color);
  expect(await title.evaluate((el) => getComputedStyle(el, '::selection').color)).toBe(foreground);
  await content.press('ControlOrMeta+f');
  await expect(content.locator('.cm-searchMatch-selected')).toHaveText('# hello');
  await expect(title).toHaveCSS('color', foreground);
});

for (const [theme, color] of [
  ['light', 'rgb(101, 67, 165)'],
  ['dark', 'rgb(155, 188, 242)']
] as const) {
  test(`Source navigation snippets use the ${theme} editor palette without opening a Diff`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}file-editor-layout.html?text=code&navigationNotice=LIMITED&navigationCandidate=1&theme=${theme}`
    );
    const keyword = page.locator('.file-navigation-preview .hljs-keyword');
    await expect(keyword).toHaveText('const');
    await expect(keyword).toHaveCSS('color', color);
  });
}

for (const theme of ['light', 'dark']) {
  test(`Text selections stand out above same-word matches and the current line in ${theme} theme`, async ({
    page
  }, testInfo) => {
    await page.goto(`${fixture.url}file-editor-layout.html?text=code&draft=1&theme=${theme}`);
    const content = page.locator('.cm-content');
    await expect(content).toBeVisible();
    const gutters = page.locator('.cm-gutters');
    await expect(gutters).toHaveCSS(
      'background-color',
      theme === 'dark' ? 'rgb(26, 26, 26)' : 'rgb(248, 251, 255)'
    );
    await expect(gutters).toHaveCSS(
      'border-right-color',
      theme === 'dark' ? 'rgb(52, 52, 52)' : 'rgb(214, 225, 239)'
    );
    await page.getByRole('button', { name: 'Edit file', exact: true }).click();
    await content.fill('const example = 1;\nconsole.log(example);\nexample;');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await content
        .locator('.cm-line')
        .last()
        .dblclick({ position: { x: 22, y: 8 } });
      await expect
        .poll(() => page.evaluate(() => window.getSelection()?.toString()))
        .toBe('example');
      await expect(page.locator('.cm-selectionMatch')).toHaveCount(2);
      await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
      await expect(page.locator('.cm-activeLine')).toBeVisible();
      const hierarchy = await page.locator('.code-file-editor').evaluate((editor) => {
        const selection = editor.querySelector('.cm-selectionBackground')!;
        const line = editor.querySelector('.cm-activeLine')!;
        const match = editor.querySelector('.cm-selectionMatch')!;
        const background = getComputedStyle(editor.querySelector('.cm-editor')!).backgroundColor;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        const luminance = (colors: string[]) => {
          context.clearRect(0, 0, 1, 1);
          for (const color of colors) {
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
          }
          const channels = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map((value) => {
            const channel = value / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          });
          return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
        };
        const lineBackground = getComputedStyle(line).backgroundColor;
        const base = luminance([background, lineBackground]);
        const contrast = (value: number) =>
          (Math.max(base, value) + 0.05) / (Math.min(base, value) + 0.05);
        return {
          selection: contrast(
            luminance([background, getComputedStyle(selection).backgroundColor, lineBackground])
          ),
          match: contrast(luminance([background, getComputedStyle(match).backgroundColor])),
          matchColor: getComputedStyle(match).color,
          textColor: getComputedStyle(editor.querySelector('.cm-content')!).color,
          matchOutline: getComputedStyle(match).outlineStyle
        };
      });
      expect(hierarchy.selection).toBeGreaterThan(1.5);
      expect(hierarchy.match).toBeLessThan(hierarchy.selection);
      expect(hierarchy.matchColor).toBe(hierarchy.textColor);
      expect(hierarchy.matchOutline).toBe('solid');
      await page.screenshot({
        path: testInfo.outputPath(`editor-highlights-${theme}-${width}.png`)
      });
    }
    const selection = page.locator('.cm-selectionBackground').first();
    const before = await selection.evaluate((element) => getComputedStyle(element).backgroundColor);
    await page.locator('html').evaluate((element) => {
      element.style.setProperty('--mar-conversation-activity-fg', '#805ad5');
    });
    await expect(selection).toHaveCSS('background-color', before);
    await page.locator('html').evaluate((element) => {
      element.style.setProperty('--mar-fill-selection', '#424242');
    });
    await expect
      .poll(() => selection.evaluate((element) => getComputedStyle(element).backgroundColor))
      .not.toBe(before);
  });

  test(`File toolbars share button shapes and states across viewports in ${theme} theme`, async ({
    browser,
    browserName
  }, testInfo) => {
    for (const mode of ['text=code&draft=1', 'diff=HISTORY&shortcuts=1', 'image=small']) {
      for (const width of [1280, 390]) {
        const context = await browser.newContext({
          viewport: { width, height: 844 },
          ...(browserName === 'chromium' ? { isMobile: width < 768 } : {}),
          hasTouch: width < 768
        });
        try {
          const mobile = width < 768;
          const page = await context.newPage();
          await page.goto(`${fixture.url}file-editor-layout.html?${mode}&theme=${theme}`);
          const toolbar = page.locator(
            width === 390
              ? '.workspace-file-mobile-actions'
              : mode.startsWith('diff')
                ? '.diff-preview-toolbar'
                : '.file-preview-desktop-actions'
          );
          const find = toolbar.getByRole('button', {
            name: mode.startsWith('text')
              ? 'Find in file'
              : mode.startsWith('diff')
                ? mobile
                  ? 'Previous change'
                  : 'Reload'
                : mobile
                  ? 'Zoom in'
                  : 'Download file',
            exact: true
          });
          await expect(find).toBeVisible();
          await expect(toolbar.locator('[data-mar-icon="more"]')).toHaveCount(
            mobile || mode.startsWith('diff') ? 1 : 0
          );
          const header = page.locator('.workspace-file-page-frame-header');
          const frameContent = page.locator('.workspace-file-page-frame-content');
          for (const side of ['top', 'right', 'bottom', 'left']) {
            await expect(frameContent).toHaveCSS(`padding-${side}`, '0px');
          }
          if (mode.startsWith('diff')) {
            const content = page.locator('.unified-diff-content');
            const inset = await page.evaluate(() =>
              window.innerWidth < 768
                ? 0
                : 0.5 * parseFloat(getComputedStyle(document.documentElement).fontSize)
            );
            for (const side of ['top', 'right', 'bottom', 'left']) {
              await expect(content).toHaveCSS(`padding-${side}`, `${inset}px`);
            }
          }
          const metadata = header.locator('.mar-file-preview-eyebrow');
          await expect(metadata).toBeVisible();
          await expect(metadata).toHaveCSS('font-weight', '400');
          // Measure in one frame so the preview's entrance transition cannot skew the comparison.
          const alignment = await header.evaluate(
            (element, button) => {
              const metadataBox = element
                .querySelector('.mar-file-preview-eyebrow')!
                .getBoundingClientRect();
              const headingBox = element.querySelector('h2')!.getBoundingClientRect();
              const buttonBox = button!.getBoundingClientRect();
              const headerBox = element.getBoundingClientRect();
              const pathBox = element
                .querySelector('.workspace-file-page-frame-title > small')
                ?.getBoundingClientRect();
              return {
                titleGap: metadataBox.left - headingBox.right,
                verticalOverlap:
                  Math.min(headingBox.bottom, metadataBox.bottom) -
                  Math.max(headingBox.top, metadataBox.top),
                pathOffset: pathBox ? pathBox.left - headingBox.left : undefined,
                pathGap: pathBox ? pathBox.top - headingBox.bottom : undefined,
                actionGap: buttonBox.left - metadataBox.right,
                topInset: metadataBox.top - headerBox.top,
                bottomInset: headerBox.bottom - metadataBox.bottom
              };
            },
            await find.elementHandle()
          );
          expect(alignment.titleGap).toBeGreaterThan(0);
          expect(alignment.titleGap).toBeLessThanOrEqual(12);
          expect(alignment.verticalOverlap).toBeGreaterThan(0);
          expect(alignment.topInset).toBeGreaterThanOrEqual(0);
          expect(alignment.bottomInset).toBeGreaterThanOrEqual(0);
          if (alignment.pathOffset !== undefined) {
            expect(alignment.pathOffset).toBeCloseTo(0);
            expect(alignment.pathGap).toBeGreaterThanOrEqual(0);
          }
          if (width === 1280) expect(alignment.actionGap).toBeGreaterThan(0);
          if (mode.startsWith('diff')) {
            await header.screenshot({
              path: testInfo.outputPath(`diff-header-${theme}-${width}.png`)
            });
          }
          const radius = await find.evaluate((element) =>
            getComputedStyle(element).getPropertyValue('--mar-radius-control').trim()
          );
          await expect(find).toHaveCSS('border-radius', radius);
          const normal = await find.evaluate((element) => {
            const css = getComputedStyle(element);
            return { color: css.color, background: css.backgroundColor, border: css.borderColor };
          });
          const tokens = await find.evaluate((element, mobile) => {
            const probe = document.createElement('span');
            element.append(probe);
            const color = (token: string) => {
              probe.style.color = `var(${token})`;
              return getComputedStyle(probe).color;
            };
            const result = {
              background: 'rgba(0, 0, 0, 0)',

              border: 'rgba(0, 0, 0, 0)',
              hoverBackground: color('--mar-action-hover-overlay'),
              iconHoverBackground: color('--mar-action-hover-overlay'),
              hoverBorder: 'rgba(0, 0, 0, 0)',
              hoverText: color('--mar-text-primary'),
              pressedBackground: mobile
                ? color('--mar-fill-selection')
                : color('--mar-action-hover-overlay'),
              focus: color('--mar-control-focus'),
              disabledBorder: 'rgba(0, 0, 0, 0)'
            };
            probe.remove();
            return result;
          }, mobile);
          for (const button of await toolbar.locator('.mar-ui-button:visible').all()) {
            await expect(button).toHaveCSS('background-color', tokens.background);
            await expect(button).toHaveCSS('border-width', '0px');
            if (!mobile) {
              await expect(button).toHaveText(/\S/);
              await expect(button).toHaveCSS('height', '30px');
              await expect(button).toHaveCSS('font-size', '13px');
            }
            if (!mobile)
              await expect(button).toHaveCSS(
                'border-color',
                (await button.isDisabled()) ? tokens.disabledBorder : tokens.border
              );
            if (width >= 768 && !(await button.isDisabled())) {
              await button.hover();
              await expect(button).toHaveCSS('background-color', tokens.hoverBackground);
              await expect(button).toHaveCSS('border-color', tokens.hoverBorder);
              await expect(button).toHaveCSS('color', tokens.hoverText);
              await page.mouse.move(0, 0);
            }
          }
          if (mode.startsWith('text')) {
            const idleBackground = tokens.background;
            await toolbar.getByRole('button', { name: 'Edit file', exact: true }).click();
            const save = toolbar.getByRole('button', { name: 'Save', exact: true });
            await expect(save).toBeEnabled();
            await expect(save).toHaveCSS('border-radius', radius);
            await page.mouse.move(0, 0);
            await expect(save).toHaveCSS('background-color', idleBackground);
            await toolbar.screenshot({
              path: testInfo.outputPath(`file-tools-${theme}-${width}-normal.png`)
            });
            if (width >= 768) {
              await save.hover();
              await expect(save).toHaveCSS('background-color', tokens.hoverBackground);
              await expect(save).toHaveCSS('border-color', tokens.hoverBorder);
              await expect(save).toHaveCSS('color', tokens.hoverText);
              await toolbar.screenshot({
                path: testInfo.outputPath(`file-tools-${theme}-${width}-hover.png`)
              });
            }
            if (width === 1280)
              await page.screenshot({ path: testInfo.outputPath(`file-editor-${theme}.png`) });
            await save.focus();
            await page.keyboard.press('Tab');
            await page.keyboard.press('Shift+Tab');
            await expect(save).toBeFocused();
            await expect(save).toHaveCSS('outline-color', tokens.focus);
            await expect(save).toHaveCSS('outline-width', '2px');
            await page.mouse.move(0, 0);
            await expect(save).toHaveCSS('background-color', idleBackground);
            await expect(save).toHaveCSS('color', normal.color);
            const enabled = await save.evaluate(
              (element) => getComputedStyle(element).backgroundColor
            );
            await page.keyboard.down('Space');
            try {
              // Gecko activates on keyup without exposing :active while Space is held.
              const active = await save.evaluate((element) => element.matches(':active'));
              await expect(save).toHaveCSS(
                'background-color',
                active ? tokens.pressedBackground : enabled
              );
              await expect(save).toHaveCSS('color', active ? tokens.hoverText : normal.color);
            } finally {
              await page.keyboard.up('Space');
            }
            await expect(save).toBeDisabled();
            await expect(save).toHaveCSS('background-color', idleBackground);
            if (mobile) await expect(save).toHaveCSS('border-width', '0px');
            else await expect(save).toHaveCSS('border-color', tokens.disabledBorder);
            await page.mouse.move(0, 0);
            await toolbar.screenshot({
              path: testInfo.outputPath(`file-tools-${theme}-${width}-disabled.png`)
            });
          }
          if (mode.startsWith('diff')) {
            await page.getByRole('button', { name: 'Find preview content', exact: true }).click();
            const search = page.locator('.inline-find-bar');
            await expect(search).toBeVisible();
            await expect(search.getByRole('button', { name: 'Previous match' })).toBeDisabled();
            await search.getByPlaceholder('Find', { exact: true }).fill('new');
            await expect(search.getByRole('button', { name: 'Next match' })).toBeEnabled();
            const searchButtons = await search.locator('.mar-ui-button:enabled').all();
            for (const [index, button] of searchButtons.entries()) {
              if (width >= 768) {
                await button.hover();
                await expect(button).toHaveCSS('color', tokens.hoverText);
                await expect(button).toHaveCSS('background-color', tokens.iconHoverBackground);
                await expect(button).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
              }
              await search.getByRole('textbox').focus();
              await page.keyboard.press('Tab');
              await expect(
                search.getByRole('button', { name: 'Clear', exact: true })
              ).toBeFocused();
              for (let step = 0; step <= index; step += 1) await page.keyboard.press('Tab');
              await expect(button).toBeFocused();
              await expect(button).toHaveCSS('outline-width', '2px');
            }
            await page.screenshot({
              path: testInfo.outputPath(`diff-tools-${theme}-${width}.png`)
            });
            await search.getByRole('button', { name: 'Close find' }).click();
            await expect(search).toHaveCount(0);
          }
          if (mobile) {
            await expect(find).toHaveCSS('width', '36px');
            await expect(find).toHaveCSS('height', '36px');
            await page.screenshot({
              path: testInfo.outputPath(`toolbar-${theme}-${mode.split('=')[0]}.png`)
            });
          }
        } finally {
          await context.close();
        }
      }
    }
  });
}

for (const [notice, message, width] of [
  [
    'LIMITED',
    'The symbol index has reached its size limit. Navigation results may be incomplete.',
    1280
  ],
  ['UNAVAILABLE', 'Symbol indexing is unavailable on this Node.', 390]
] as const) {
  test(`Code navigation ${notice} notices are local and dismissible`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}file-editor-layout.html?text=code&draft=1&navigationNotice=${notice}${notice === 'LIMITED' ? '&navigationCandidate=1' : ''}`
    );
    const editor = page.locator('.cm-content');
    await expect(editor).toHaveText('Recovered unsaved content');
    await expect(editor).toHaveAttribute('contenteditable', 'false');
    const dropdown = page.locator('.file-navigation-dropdown');
    await expect(dropdown.getByRole('status')).toHaveText(message);
    await expect(page.getByText('No matching symbols found.', { exact: true })).toHaveCount(0);
    await expect(page.locator('.mar-message--error')).toHaveCount(0);
    const bounds = (await dropdown.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await dropdown.getByRole('status').click();
    await expect(dropdown).toBeVisible();
    if (notice === 'LIMITED') {
      const keyword = dropdown.locator('.file-navigation-preview .hljs-keyword');
      await expect(keyword).toHaveText('const');
      const offsets = await dropdown.evaluate((el) =>
        [
          '.file-navigation-loading',
          '.file-navigation-title',
          '.file-navigation-group-title',
          '.file-navigation-path',
          '.file-navigation-preview'
        ].map((selector) => {
          const item = el.querySelector(selector)!;
          return item.getBoundingClientRect().left + parseFloat(getComputedStyle(item).paddingLeft);
        })
      );
      expect(Math.max(...offsets) - Math.min(...offsets)).toBeLessThanOrEqual(1);
      await expect(keyword).toHaveCSS('color', 'rgb(155, 188, 242)');
      await dropdown.getByRole('option').click();
      await expect(page.locator('html')).toHaveAttribute(
        'data-opened-navigation-target',
        'src/target.ts'
      );
      await expect(dropdown.getByRole('status')).toHaveText(message);
    }
    await page.getByRole('button', { name: 'Edit file', exact: true }).click();
    await expect(dropdown).toHaveCount(0);
    await expect(editor).toHaveAttribute('contenteditable', 'true');
    await editor.fill('Continued editing after navigation notice');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute(
      'data-saved-draft',
      JSON.stringify({
        value: 'Continued editing after navigation notice',
        revision: 'draft-revision'
      })
    );
  });
}

for (const [theme, width] of [
  ['dark', 320],
  ['light', 1280]
] as const) {
  test(`Navigation groups identify keyboard targets in ${theme} at ${width}px`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height: 720 });
    for (const kind of ['symbols', 'files']) {
      await page.goto(
        `${fixture.url}file-editor-layout.html?text=code&navigationCandidate=${kind}&theme=${theme}`
      );
      const panel = page.locator('.file-navigation-dropdown');
      const symbols = kind === 'symbols';
      if (symbols)
        await expect(
          panel.getByRole('listbox', { name: 'Definitions' }).getByRole('option')
        ).toContainText('src/target.ts');
      const group = panel.getByRole('listbox', {
        name: symbols ? 'References' : 'Files',
        exact: true
      });
      const rows = group.getByRole('option');
      await expect(rows).toHaveCount(symbols ? 1 : 2);
      const target = rows.last();
      const path = symbols ? 'src/use.ts' : 'test/fixtures/target.ts';
      await expect(target.locator('.file-navigation-path')).toHaveText(path);
      await expect(target.locator('small')).toHaveText(symbols ? '17 · 5' : '1');
      await panel.getByRole('option').first().focus();
      await page.keyboard.press('Tab');
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport({ ratio: 1 });
      expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      await page.screenshot({ path: info.outputPath(`${kind}-${width}.png`) });
      await page.keyboard.press('Enter');
      await expect(page.locator('html')).toHaveAttribute('data-opened-navigation-target', path);
    }
  });
}

test('Long navigation scopes keep the path readable on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(
    `${fixture.url}file-editor-layout.html?text=code&navigationNotice=LIMITED&navigationCandidate=1&longScope`
  );
  const row = page.locator('.file-navigation-option');
  await expect(row.locator('small')).toContainText('WorkspaceNavigationResultController'.repeat(3));
  await expect(row.locator('.file-navigation-path')).toHaveText('src/target.ts');
  expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  const path = (await row.locator('.file-navigation-path').boundingBox())!;
  const scope = (await row.locator('small').boundingBox())!;
  expect(path.width).toBeGreaterThanOrEqual(scope.width);
  expect(path.x + path.width).toBeLessThanOrEqual(scope.x);
  await row.click();
  await expect(page.locator('html')).toHaveAttribute(
    'data-opened-navigation-target',
    'src/target.ts'
  );
});

test('Restored drafts render immediately and preserve their original revision on save', async ({
  page
}) => {
  await page.goto(`${fixture.url}file-editor-layout.html?text=code&draft=1`);
  await expect(page.locator('html')).toHaveAttribute('data-applied-draft', 'draft-tab');
  await expect(page.locator('.cm-content')).toHaveText('Recovered unsaved content');
  await expect(page.locator('.cm-content')).toHaveAttribute('contenteditable', 'false');
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute(
    'data-saved-draft',
    JSON.stringify({ value: 'Recovered unsaved content', revision: 'draft-revision' })
  );
});

test('Fallback draft selection and Diff find remain scoped to the visible preview', async ({
  page
}) => {
  await page.goto(`${fixture.url}file-editor-layout.html?text=fallback&draft=1&shortcuts=1`);
  const text = page.locator('.file-text-preview');
  await expect(text).toHaveValue('Recovered unsaved content');
  await text.focus();
  await page.getByRole('button', { name: 'Select preview content' }).click();
  expect(
    await text.evaluate((element) => {
      const input = element as HTMLTextAreaElement;
      return input.value.slice(input.selectionStart, input.selectionEnd);
    })
  ).toBe('Recovered unsaved content');
  await page.getByRole('button', { name: 'Find in file', exact: true }).click();
  await expect(page.locator('.inline-find-bar')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}file-editor-layout.html?diff=HISTORY&shortcuts=1`);
  const outside = page.getByRole('button', { name: 'Select preview content' });
  await outside.focus();
  await page.keyboard.press('ArrowRight');
  expect(await page.locator('html').getAttribute('data-moved-file')).toBeNull();
  await expect(page.locator('.inline-find-bar')).toHaveCount(0);
  await page.locator('.workspace-file-page-frame').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('html')).toHaveAttribute('data-moved-file', '1');
  await page.getByRole('button', { name: 'More file actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Find in file', exact: true }).click();
  await expect(page.locator('.inline-find-bar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.inline-find-bar')).toHaveCount(0);
  await page.getByRole('button', { name: 'Select preview content' }).click();
  const selected = await page.evaluate(() => window.getSelection()?.toString());
  expect(selected).toContain('+new');
  expect(selected).not.toContain('Select preview content');
  await page.goto(`${fixture.url}file-editor-layout.html?diff=HISTORY&inactive=1&shortcuts=1`);
  await page
    .locator('.workspace-file-page-frame')
    .dispatchEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
  expect(await page.locator('html').getAttribute('data-moved-file')).toBeNull();
  await expect(page.locator('.inline-find-bar')).toHaveCount(0);
});

test('Git Diff retry uses a borderless link in both themes and viewports', async ({ page }) => {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    for (const theme of ['light', 'dark']) {
      await page.goto(
        `${fixture.url}file-editor-layout.html?diff=HISTORY&load-failed=1&theme=${theme}`
      );
      await page.mouse.move(0, 0);
      const retry = page.locator('.file-preview-state').getByRole('button', { name: 'Retry' });
      await expect(retry).toHaveClass(/mar-ui-button--inline/);
      await expect(retry).not.toHaveClass(/mar-ui-button--(?:primary|danger)/);
      await expect(retry).toHaveCSS('border-top-width', '0px');
      await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const mutedColor = await retry.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-text-secondary)';
        element.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(retry).toHaveCSS('color', mutedColor);
      await expect(page.locator('.file-preview-state p')).toHaveCSS('color', mutedColor);
      await retry.click();
      await expect(page.locator('html')).toHaveAttribute('data-diff-retries', '1');
      await expect(page.locator('.file-preview-state p')).toBeVisible();
    }
  }
});

test('Unified Diff keeps only its responsive content inset without an outer frame', async ({
  page
}, testInfo) => {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    for (const source of ['HISTORY', 'TOOL_CHANGE']) {
      await page.goto(`${fixture.url}file-editor-layout.html?diff=${source}`);
      const diff = page.locator('.unified-history-diff');
      await expect(diff).toBeVisible();
      await expect(diff).toHaveCSS('margin', '0px');
      await expect(diff).toHaveCSS('box-shadow', 'none');
      await expect(diff).toHaveCSS('padding-left', '0px');
      await expect(diff).toHaveCSS('padding-right', '0px');
      const bounds = await diff.evaluate((element) => {
        const content = element.parentElement!.getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        return [rect.left - content.left, rect.top - content.top, content.right - rect.right];
      });
      const expectedInset = await page.evaluate(() =>
        window.innerWidth < 768
          ? 0
          : 0.5 * parseFloat(getComputedStyle(document.documentElement).fontSize)
      );
      for (const inset of bounds) expect(Math.abs(inset - expectedInset)).toBeLessThan(1);
      await expect(diff.getByText('+new', { exact: true })).toHaveClass('is-added is-active');
      await expect(diff.getByText('-old', { exact: true })).toHaveClass('is-deleted is-active');
      await page.screenshot({ path: testInfo.outputPath(`diff-${source}-${width}.png`) });
    }
  }
});

test('Text editors and large-file previews have no outer inset around their content', async ({
  page
}) => {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    for (const mode of ['code', 'fallback']) {
      await page.goto(`${fixture.url}file-editor-layout.html?text=${mode}`);
      const content = page.locator('.mar-file-preview-content');
      const editor = page.locator(mode === 'code' ? '.code-file-editor' : '.file-text-preview');
      await expect(editor).toBeVisible();
      await expect(content).toHaveCSS('padding', '0px');
      const bounds = await editor.evaluate(
        (element, noticeAbove) => {
          const parent = element.parentElement!;
          const contentRect = parent.getBoundingClientRect();
          const rect = element.getBoundingClientRect();
          return {
            left: rect.left - contentRect.left,
            top:
              rect.top -
              (noticeAbove
                ? parent.querySelector('.mar-empty')!.getBoundingClientRect().bottom
                : contentRect.top),
            right: contentRect.right - rect.right,
            overflow: parent.scrollHeight - parent.clientHeight
          };
        },
        width < 768 && mode === 'fallback'
      );
      for (const inset of Object.values(bounds)) expect(Math.abs(inset)).toBeLessThan(1);
      if (mode === 'fallback') {
        await expect(editor).toHaveValue('Original content');
        const notice = content.locator('.mar-empty');
        await expect(notice).toBeVisible();
        const noticeBox = (await notice.boundingBox())!;
        const editorBox = (await editor.boundingBox())!;
        if (width >= 768) {
          expect(editorBox.y + editorBox.height).toBeCloseTo(noticeBox.y, 1);
        }
      }
    }
  }
});

test('Markdown uses a centered reading column without wasting phone width', async ({ page }) => {
  await page.goto(`${fixture.url}file-editor-layout.html?text=markdown&long=1`);
  const article = page.locator('.markdown-file-preview');
  await expect(article).toBeVisible();
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 720 });
    const bounds = await article.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const parent = el.parentElement!;
      return {
        left: rect.left - parent.getBoundingClientRect().left,
        right: parent.clientWidth - (rect.right - parent.getBoundingClientRect().left),
        width: rect.width,
        overflow: el.scrollWidth - el.clientWidth
      };
    });
    expect(Math.abs(bounds.left - bounds.right)).toBeLessThan(1);
    expect(bounds.overflow).toBeLessThanOrEqual(1);
    if (width === 1440) expect(bounds.width).toBeLessThan(960);
    else expect(bounds.width).toBeGreaterThanOrEqual(width - 40);
  }
});

test('Long Diff and text previews scroll above the toolbar without moving the header', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [mode, scrollerSelector] of [
    ['diff=TOOL_CHANGE', '.unified-history-diff'],
    ['text=markdown', 'main:has(.markdown-file-preview)'],
    ['text=fallback', '.file-text-preview']
  ] as const) {
    await page.goto(`${fixture.url}file-editor-layout.html?${mode}&long=1`);
    const scroller = page.locator(scrollerSelector);
    await expect(scroller).toBeVisible();
    const header = page.locator('.workspace-file-page-frame-header');
    const before = await header.boundingBox();
    const scroll = await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return { top: element.scrollTop, height: element.clientHeight };
    });
    expect(scroll.top).toBeGreaterThan(0);
    expect(scroll.height).toBeGreaterThan(100);
    expect(await header.boundingBox()).toEqual(before);
    const overflow = await page.evaluate(() => ({
      x: document.documentElement.scrollWidth - innerWidth,
      y: document.documentElement.scrollHeight - innerHeight
    }));
    expect(overflow).toEqual({ x: 0, y: 0 });
    if (mode === 'text=fallback') {
      await expect(scroller).toHaveCSS('font-size', '13px');
      const notice = page.locator('.mar-file-preview-content > .mar-empty');
      await expect(notice).toBeInViewport();
      const toolbar = (await page.locator('.workspace-file-mobile-actions').boundingBox())!;
      const textBottom = await notice.evaluate((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        return text.getBoundingClientRect().bottom;
      });
      expect(textBottom).toBeLessThanOrEqual(toolbar.y);
    } else {
      const lastLine = scroller.getByText(/^Last line of the long file:/u);
      const line = (await lastLine.boundingBox())!;
      const toolbar = (await page.locator('.workspace-file-mobile-actions').boundingBox())!;
      expect(line.y + line.height).toBeLessThanOrEqual(toolbar.y);
    }
  }
});

test('The end of a long code file can scroll above the mobile toolbar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}file-editor-layout.html?text=code&long=1`);
  const editor = page.locator('.code-file-editor');
  const scroller = editor.locator('.cm-scroller');
  const end = editor.getByText(/^Last line of the long file:/u);
  const toolbar = page.locator('.workspace-file-mobile-actions');
  await expect(scroller).toBeVisible();
  await expect(toolbar).toBeVisible();
  await scroller.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await expect(end).toBeInViewport();
  const line = (await end.boundingBox())!;
  const overlay = (await toolbar.boundingBox())!;
  expect(line.y + line.height).toBeLessThanOrEqual(overlay.y);
  const input = editor.locator('.cm-content');
  await expect(input).toHaveCSS('font-size', '13px');
  const header = page.locator('.workspace-file-page-frame-header');
  const title = header.locator('h2');
  await expect(title).toHaveCSS('font-size', '14px');
  await expect(header.locator('small')).toHaveCSS('font-size', '12px');
  const iconBox = (await header.locator('.file-preview-kind').boundingBox())!;
  const titleBox = (await header.locator('.workspace-file-page-frame-title').boundingBox())!;
  expect(iconBox.y + iconBox.height / 2).toBeCloseTo(titleBox.y + titleBox.height / 2, 0);
  await input.press('ControlOrMeta+Home');
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
  await input.press('ControlOrMeta+End');
  await expect
    .poll(async () => {
      const line = await end.boundingBox();
      return line ? line.y + line.height : Infinity;
    })
    .toBeLessThanOrEqual(overlay.y);
});

test.describe('Touch file toolbar', () => {
  test.use({ hasTouch: true });

  test('Code search controls clear the floating toolbar across phone rotations', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${fixture.url}file-editor-layout.html?text=code&long=1`);
    const dock = page.locator('.workspace-file-mobile-actions');
    const search = page.getByRole('search', { name: 'Find in file' });
    await dock.getByRole('button', { name: 'Find in file' }).tap();
    await expect(search).toBeVisible();
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 667, height: 375 },
      { width: 320, height: 640 }
    ]) {
      await page.setViewportSize(viewport);
      const panel = (await search.boundingBox())!;
      const toolbar = (await dock.boundingBox())!;
      expect(panel.y + panel.height).toBeLessThanOrEqual(toolbar.y + 1);
      const wholeWord = search.getByRole('checkbox', { name: 'Whole word' });
      await wholeWord.tap();
      await expect(wholeWord).toBeChecked();
      await wholeWord.tap();
      await expect(wholeWord).not.toBeChecked();
    }
    await search.getByRole('button', { name: 'Close find' }).tap();
    await expect(search).toBeHidden();
    await expect(dock).toBeVisible();
  });

  test('Truncated Diff paths are readable by touch without closing the preview', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(`${fixture.url}file-editor-layout.html?diff=HISTORY&long-name=1`);
    const header = page.locator('.workspace-file-page-frame-header');
    const path = `/workspace/${'feature-'.repeat(20)}notes.txt`;
    for (const label of [header.getByRole('heading'), header.locator('small')]) {
      expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      await label.tap();
      await expect(page.getByRole('tooltip')).toHaveText(path);
      await header.getByText('Git Diff', { exact: true }).tap();
      await expect(page.getByRole('tooltip')).toBeHidden();
    }
    await expect(header).toBeVisible();
  });
  test('Tapping the file toolbar toggle preserves a scrolled Diff', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${fixture.url}file-editor-layout.html?diff=TOOL_CHANGE&long=1`);
    const scroller = page.locator('.unified-history-diff');
    await expect(scroller).toBeVisible();
    const before = await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight / 2;
      return element.scrollTop;
    });
    expect(before).toBeGreaterThan(0);
    const dock = page.locator('.workspace-file-mobile-actions');
    const toggle = dock.getByRole('button', { name: /file toolbar$/u });
    await toggle.tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(async () => (await dock.boundingBox())?.width).toBe(46);
    expect(await scroller.evaluate((element) => element.scrollTop)).toBe(before);
    await toggle.tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(dock.getByRole('button', { name: 'More file actions' })).toBeVisible();
    expect(await scroller.evaluate((element) => element.scrollTop)).toBe(before);
  });
});
