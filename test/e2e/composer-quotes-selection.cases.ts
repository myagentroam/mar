import {
  fixture,
  selectReply,
  rightClickSelection,
  rightClickFileBody,
  result,
  action
} from './support/composer-quotes-fixture.js';
import { grantClipboardPermissions } from './support/clipboard.js';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

async function startSelectionTouch(body: Locator) {
  // WebKit does not expose a constructible Touch in every test environment.
  await body.evaluate((target) => {
    target.dispatchEvent(
      Object.assign(new Event('touchstart', { bubbles: true }), { touches: [{ target }] })
    );
  });
}
async function dispatchTouchContextMenu(target: Locator) {
  return target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const event = new PointerEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      pointerType: 'touch',
      clientX: rect.left + 8,
      clientY: rect.top + 8
    });
    return !element.dispatchEvent(event);
  });
}
async function chromiumTouchHold(page: Page, point: { x: number; y: number }) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  // Let Chromium recognize a long hold rather than injecting a DOM contextmenu.
  await new Promise((resolve) => setTimeout(resolve, 900));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}
async function observeClipboardWrites(page: Page, context: BrowserContext) {
  if (context.browser()?.browserType().name() !== 'webkit') {
    await grantClipboardPermissions(context, { origin: fixture.url });
    return () => page.evaluate(() => navigator.clipboard.readText());
  }
  // WebKit cannot grant passive clipboard reads; verify the text handed to the clipboard API.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.documentElement.dataset.contextMenuCopied = text;
        }
      }
    });
  });
  return () => page.locator('html').getAttribute('data-context-menu-copied');
}
test('mobile uses the selection bubble and standard context menu without message action buttons', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await selectReply(page);
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  await expect(bubble).toBeVisible();
  const iconBounds = (await bubble.locator('svg').boundingBox())!;
  const labelBounds = (await bubble.locator('.mar-ui-button__label').boundingBox())!;
  expect(labelBounds.x - iconBounds.x - iconBounds.width).toBeGreaterThanOrEqual(4);
  await expect(
    page
      .locator('.conversation-message-actions')
      .getByRole('button', { name: 'Quote', exact: true })
  ).toHaveCount(0);
  await rightClickSelection(page);
  await expect(page.getByRole('group', { name: 'Quote', exact: true })).toHaveCount(0);
  const menu = page.getByRole('menu', { name: 'Quote', exact: true });
  await expect(menu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('mobile quotation remains available after a cancelled touch gesture', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-quote-message-id]').evaluate((element) => {
    element.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        pointerType: 'touch',
        pointerId: 1,
        button: 0
      })
    );
    element.dispatchEvent(
      new PointerEvent('pointercancel', {
        bubbles: true,
        pointerType: 'touch',
        pointerId: 1,
        button: -1
      })
    );
  });
  await selectReply(page);
  const quote = page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button', {
    name: 'Quote',
    exact: true
  });
  await expect(quote).toBeEnabled();
  await quote.click();
  expect(await result(page, 'references')).toMatchObject([
    { type: 'quote', source: 'assistant', text: 'Select this reply excerpt.' }
  ]);
});
test('the quote bubble fades out without leaving a clickable action', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addStyleTag({
    content: 'html.console-ui { --mar-ui-popover-leave-duration: 600ms; }'
  });
  await selectReply(page);
  const actions = page.locator('.quote-actions');
  const leaving = await actions.evaluate(async (element) => {
    const popper = element.closest('.mar-ui-popover')!;
    await Promise.allSettled(popper.getAnimations().map((animation) => animation.finished));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return {
      retained: popper.isConnected,
      inert: element.hasAttribute('inert'),
      pointerEvents: getComputedStyle(popper).pointerEvents
    };
  });
  expect(leaving).toEqual({ retained: true, inert: true, pointerEvents: 'none' });
  await expect(actions).toHaveCount(0);
  expect(await result(page, 'references')).toEqual([]);
});
test('Diff quotation excludes the unselected line at an end boundary', async ({ page }) => {
  await page.getByRole('button', { name: 'Diff', exact: true }).click();
  await page.locator('.unified-history-diff').evaluate((element) => {
    const lines = [...element.querySelectorAll('code > span')];
    const start = lines.findIndex((line) => line.textContent?.includes('+new value'));
    const range = document.createRange();
    range.setStart(lines[start]!, 0);
    range.setEnd(lines[start + 1]!, 0);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await rightClickSelection(page);
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  expect(await result(page, 'references')).toMatchObject([
    { source: 'diff', text: '+new value', side: 'new', startLine: 2, endLine: 2 }
  ]);
});
test('the mobile file context menu preserves selection and keeps the source window open', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'File', exact: true }).click();
  const editor = page.locator('.cm-content');
  await expect(editor).toBeVisible();
  await editor.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Quote', exact: true })).toBeDisabled();
  await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(0);
  await editor.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Quote', exact: true })).toBeEnabled();
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(1);
  await expect(editor).toBeVisible();
  expect(await result(page, 'references')).toMatchObject([
    { source: 'file', text: 'const first = 1;\nconst second = 2;\nreturn first + second;' }
  ]);
});
test('File Paste survives menu close and transient blur, and has one undo boundary at EOF', async ({
  page
}) => {
  const initial = 'const first = 1;\nconst second = 2;\nreturn first + second;';
  const editorText = async () =>
    (await page.locator('.cm-content .cm-line').allTextContents()).join('\n');
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const editor = page.locator('.cm-content');
  await editor.focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('A');
  await page.evaluate(() => {
    const owner = window as Window & {
      pasteProbe?: { calls: number; started: boolean; resolve?: (text: string) => void };
    };
    owner.pasteProbe = { calls: 0, started: false };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: () =>
          new Promise<string>((resolve) => {
            const probe = owner.pasteProbe!;
            probe.calls++;
            probe.started = true;
            probe.resolve = resolve;
          }),
        writeText: async () => {}
      }
    });
  });

  await rightClickFileBody(editor);
  const pasteItem = page.getByRole('menuitem', { name: 'Paste', exact: true });
  await expect(pasteItem).toBeEnabled();
  await pasteItem.click();
  await expect(pasteItem).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as Window & { pasteProbe?: { started: boolean } }).pasteProbe?.started
      )
    )
    .toBe(true);

  await editor.focus();
  await rightClickFileBody(editor);
  const pendingPaste = page.getByRole('menuitem', { name: 'Paste', exact: true });
  await expect(pendingPaste).toBeDisabled();
  expect(
    await page.evaluate(
      () => (window as Window & { pasteProbe?: { calls: number } }).pasteProbe?.calls
    )
  ).toBe(1);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.evaluate(() =>
    (
      window as Window & {
        pasteProbe?: { resolve?: (text: string) => void };
      }
    ).pasteProbe?.resolve?.('\r\nTOP\r\nBOTTOM')
  );

  await expect.poll(editorText).toBe(`${initial}A\nTOP\nBOTTOM`);
  await page.keyboard.press('B');
  await expect.poll(editorText).toBe(`${initial}A\nTOP\nBOTTOMB`);
  await page.keyboard.press('Control+z');
  await expect.poll(editorText).toBe(`${initial}A\nTOP\nBOTTOM`);
  await page.keyboard.press('Control+z');
  await expect.poll(editorText).toBe(`${initial}A`);
  await page.keyboard.press('Control+z');
  await expect.poll(editorText).toBe(initial);
});
test('File Paste keeps the CRLF insertion cursor at the logical middle offset', async ({
  page
}) => {
  const initial = 'const first = 1;\nconst second = 2;\nreturn first + second;';
  const editor = page.locator('.cm-content');
  const editorText = async () =>
    (await page.locator('.cm-content .cm-line').allTextContents()).join('\n');
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  await editor.focus();
  await page.keyboard.press('Control+Home');
  for (let index = 0; index < 6; index++) await page.keyboard.press('ArrowRight');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: async () => 'LEFT\r\nRIGHT', writeText: async () => {} }
    });
  });
  await rightClickFileBody(editor);
  await page.getByRole('menuitem', { name: 'Paste', exact: true }).click();
  const expected = `${initial.slice(0, 6)}LEFT\nRIGHT${initial.slice(6)}`;
  await expect.poll(editorText).toBe(expected);
  await page.keyboard.insertText('!');
  await expect.poll(editorText).toBe(`${initial.slice(0, 6)}LEFT\nRIGHT!${initial.slice(6)}`);
});
for (const clipboardResult of ['empty', 'denied'] as const) {
  test(`File Paste handles a ${clipboardResult} clipboard result without inserting text`, async ({
    page
  }) => {
    const initial = 'const first = 1;\nconst second = 2;\nreturn first + second;';
    const editorText = async () =>
      (await page.locator('.cm-content .cm-line').allTextContents()).join('\n');
    await page.getByRole('button', { name: 'File', exact: true }).click();
    await page.getByRole('button', { name: 'Edit file', exact: true }).click();
    const editor = page.locator('.cm-content');
    await editor.focus();
    await page.keyboard.press('Control+End');
    await page.evaluate((result) => {
      const owner = window as Window & { pasteProbe?: { calls: number } };
      owner.pasteProbe = { calls: 0 };
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          readText: () => {
            owner.pasteProbe!.calls++;
            return result === 'empty'
              ? Promise.resolve('')
              : Promise.reject(new DOMException('Denied', 'NotAllowedError'));
          },
          writeText: async () => {}
        }
      });
    }, clipboardResult);
    await rightClickFileBody(editor);
    await page.getByRole('menuitem', { name: 'Paste', exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as Window & { pasteProbe?: { calls: number } }).pasteProbe?.calls
        )
      )
      .toBe(1);
    await expect.poll(editorText).toBe(initial);
    if (clipboardResult === 'denied') await expect(page.getByRole('alert')).toBeVisible();
  });
}
test('File Paste releases an old read when switching sources without clearing the new read', async ({
  page
}) => {
  const editorText = async () =>
    (await page.locator('.cm-content .cm-line').allTextContents()).join('\n');
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const editor = page.locator('.cm-content');
  await page.evaluate(() => {
    const owner = window as Window & {
      sourcePasteReads?: ((text: string) => void)[];
    };
    const reads: ((text: string) => void)[] = [];
    owner.sourcePasteReads = reads;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: () => new Promise<string>((resolve) => reads.push(resolve)),
        writeText: async () => {}
      }
    });
  });
  const pasteItem = page.getByRole('menuitem', { name: 'Paste', exact: true });
  const startRead = async (count: number) => {
    await editor.focus();
    await editor.press('Control+End');
    await rightClickFileBody(editor);
    await expect(pasteItem).toBeEnabled();
    await pasteItem.click();
    await expect(pasteItem).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as Window & { sourcePasteReads?: unknown[] }).sourcePasteReads?.length
        )
      )
      .toBe(count);
  };
  await startRead(1);

  await page.evaluate(() =>
    (
      window as unknown as {
        quoteFixture: { setFileSource(path: string, content: string, revision?: string): void };
      }
    ).quoteFixture.setFileSource('src/other.ts', 'Other source draft', 'r2')
  );
  await expect.poll(editorText).toBe('Other source draft');
  if ((await editor.getAttribute('contenteditable')) !== 'true')
    await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  await startRead(2);
  const finishRead = (index: number, text: string) =>
    page.evaluate(
      async ({ index, text }) => {
        (window as Window & { sourcePasteReads?: ((text: string) => void)[] }).sourcePasteReads![
          index
        ]!(text);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      },
      { index, text }
    );
  await finishRead(0, 'STALE CLIPBOARD TEXT');
  await expect.poll(editorText).toBe('Other source draft');
  await editor.focus();
  await rightClickFileBody(editor);
  await expect(pasteItem).toBeDisabled();
  await page.keyboard.press('Escape');
  await finishRead(1, ' + current text');
  await expect.poll(editorText).toBe('Other source draft + current text');
});
test('a late dirty reload confirmation cannot discard the newly selected file source', async ({
  page
}) => {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.insertText('Unsaved source draft');
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Unsaved changes', exact: true });
  await expect(confirmation).toBeVisible();

  await page.evaluate(() =>
    (
      window as unknown as {
        quoteFixture: { setFileSource(path: string, content: string, revision?: string): void };
      }
    ).quoteFixture.setFileSource('src/other.ts', 'Other source draft', 'r2')
  );
  await expect(editor).toContainText('Other source draft');
  const reload = confirmation.getByRole('button', {
    name: 'Discard changes and reload',
    exact: true
  });
  await expect(reload).toHaveClass(/mar-ui-button--danger/);
  await reload.click();
  await expect(confirmation).toHaveCount(0);

  await expect(editor).toContainText('Other source draft');
  expect(
    await page.evaluate(() =>
      (window as unknown as { quoteFixture: { reloadCount(): number } }).quoteFixture.reloadCount()
    )
  ).toBe(0);
});
test('working Diff selection quotes model content without line gutters or minimap', async ({
  page
}) => {
  await page.evaluate(() =>
    (
      window as unknown as { quoteFixture: { setSurface(value: string): void } }
    ).quoteFixture.setSurface('working-diff')
  );
  const pane = page.locator('.unified-diff-code');
  await pane.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
  await pane.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(1);
  expect(await result(page, 'references')).toMatchObject([
    {
      source: 'diff',
      origin: 'WORKING_TREE',
      oldStartLine: 2,
      text: 'first value\nold value\nnew value\nsame value'
    }
  ]);
});
for (const selectionCase of [
  {
    name: 'the middle of an added line',
    start: [2, 7],
    end: [2, 12],
    text: 'value',
    side: 'new',
    lines: { startLine: 2, endLine: 2 }
  },
  {
    name: 'the middle of a deleted line',
    start: [1, 7],
    end: [1, 12],
    text: 'value',
    side: 'old',
    lines: { oldStartLine: 2, oldEndLine: 2 }
  },
  {
    name: 'the middle of a context line',
    start: [0, 3],
    end: [0, 10],
    text: 'context',
    side: 'new',
    lines: { startLine: 1, endLine: 1 }
  },
  {
    name: 'source-leading plus and trailing spaces',
    start: [2, 0],
    end: [2, 14],
    text: '+new + value  ',
    side: 'new',
    lines: { startLine: 2, endLine: 2 }
  },
  {
    name: 'source-leading minus and trailing spaces',
    start: [1, 0],
    end: [1, 14],
    text: '-old - value  ',
    side: 'old',
    lines: { oldStartLine: 2, oldEndLine: 2 }
  },
  {
    name: 'source-leading spaces and plus in context',
    start: [0, 0],
    end: [0, 3],
    text: '  +',
    side: 'new',
    lines: { startLine: 1, endLine: 1 }
  },
  {
    name: 'a whitespace-only selection',
    start: [0, 0],
    end: [0, 2],
    text: '  ',
    side: 'new',
    lines: { startLine: 1, endLine: 1 }
  },
  {
    name: 'a partial cross-line selection with source symbols and whitespace',
    start: [0, 2],
    end: [4, 8],
    text: '+context - literal  \n-old - value  \n+new + value  \n-last - value  \n  tail +',
    side: 'mixed',
    lines: { startLine: 1, endLine: 4, oldStartLine: 2, oldEndLine: 2 }
  }
]) {
  test(`working Diff copies and quotes only ${selectionCase.name}`, async ({ page, context }) => {
    const copied = await observeClipboardWrites(page, context);
    await page.evaluate(() => {
      const fixture = (
        window as unknown as {
          quoteFixture: {
            replaceWorkingDiff(value: { text: string; afterText: string }): void;
            setSurface(value: string): void;
          };
        }
      ).quoteFixture;
      fixture.replaceWorkingDiff({
        text: [
          '@@ -1,4 +1,4 @@',
          '   +context - literal  ',
          '--old - value  ',
          '++new + value  ',
          ' -last - value  ',
          '   tail + -  '
        ].join('\n'),
        afterText: '  +context - literal  \n+new + value  \n-last - value  \n  tail + -  '
      });
      fixture.setSurface('working-diff');
    });
    const pane = page.locator('.unified-diff-code');
    await expect(pane.locator('[data-diff-line-content]')).toHaveCount(5);
    const selectBody = () =>
      pane.evaluate((element, { start, end }) => {
        const rows = element.querySelectorAll('[data-diff-line-content]');
        function position(row: number, offset: number): [Node, number] {
          const walker = document.createTreeWalker(rows[row]!, NodeFilter.SHOW_TEXT);
          let node = walker.nextNode();
          while (node) {
            if (offset <= node.textContent!.length) return [node, offset];
            offset -= node.textContent!.length;
            node = walker.nextNode();
          }
          throw new Error('Selection offset exceeds the rendered source');
        }
        const range = document.createRange();
        range.setStart(...position(start[0]!, start[1]!));
        range.setEnd(...position(end[0]!, end[1]!));
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
      }, selectionCase);

    await selectBody();
    await rightClickSelection(page);
    const copyItem = page.getByRole('menuitem', { name: 'Copy', exact: true });
    const quoteItem = page.getByRole('menuitem', { name: 'Quote', exact: true });
    await expect(copyItem).toBeEnabled();
    if (selectionCase.text.trim()) await expect(quoteItem).toBeEnabled();
    else await expect(quoteItem).toBeDisabled();
    await copyItem.click();
    await expect.poll(copied).toBe(selectionCase.text);
    await expect(pane).toBeVisible();
    expect(await result(page, 'references')).toEqual([]);

    if (!selectionCase.text.trim()) return;

    await selectBody();
    await rightClickSelection(page);
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
    await expect(pane).toBeVisible();
    const references = (await result(page, 'references')) as Record<string, unknown>[];
    expect(references).toHaveLength(1);
    expect(references[0]).toMatchObject({
      source: 'diff',
      origin: 'WORKING_TREE',
      path: 'src/example.ts',
      text: selectionCase.text,
      side: selectionCase.side,
      ...selectionCase.lines
    });
    for (const key of ['startLine', 'endLine', 'oldStartLine', 'oldEndLine']) {
      if (!(key in selectionCase.lines)) expect(references[0]).not.toHaveProperty(key);
    }
    expect(references[0]!.text).toBe(await copied());
    await expect(page.locator('textarea.composer-input')).toHaveValue('Keep my opinion unchanged.');
    await expect(page.locator('#failure')).toBeEmpty();
  });
}
for (const source of ['File', 'Diff'] as const) {
  test(`${source} body context menu accepts any pointer type and leaves unsupported requests native`, async ({
    page
  }) => {
    await page.getByRole('button', { name: source, exact: true }).click();
    const body = page.locator(source === 'File' ? '.cm-content' : '.unified-history-diff');
    await expect(body).toBeVisible();
    const pointerResults = await body.evaluate((element) => {
      const prevented = (init: PointerEventInit) => {
        const event = new PointerEvent('contextmenu', { bubbles: true, cancelable: true, ...init });
        element.dispatchEvent(event);
        return event.defaultPrevented;
      };
      // Exercise the input policy in the supported test browser before disabling the engine gate.
      const supported = {
        mouse: prevented({ pointerType: 'mouse' }),
        touch: prevented({ pointerType: 'touch' }),
        pen: prevented({ pointerType: 'pen' }),
        unmarked: prevented({}),
        noncancelable: prevented({ pointerType: 'mouse', cancelable: false })
      };
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Unknown native-menu host'
      });
      return { ...supported, unknownEngine: prevented({ pointerType: 'mouse' }) };
    });
    expect(pointerResults).toEqual({
      mouse: true,
      touch: true,
      pen: true,
      unmarked: true,
      noncancelable: false,
      unknownEngine: false
    });
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toHaveCount(0);

    const clipboardFallback = await body.evaluate((element) => {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15'
      });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      const event = new PointerEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        pointerType: 'mouse'
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(clipboardFallback).toBe(false);
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toHaveCount(0);
  });
}
test('file selection exposes a quote button and the menu keeps the captured excerpt', async ({
  page
}, testInfo) => {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  const editor = page.locator('.cm-content');
  await editor.click();
  await editor.press('Control+a');
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  await expect(bubble).toBeVisible();
  if (testInfo.project.name === 'chromium')
    await page.screenshot({
      path: testInfo.outputPath('file-quote-selection.png'),
      animations: 'disabled'
    });

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15'
    });
  });
  await rightClickSelection(page);
  const quoteItem = page.getByRole('menuitem', { name: 'Quote', exact: true });
  await expect(quoteItem).toBeEnabled();
  const menu = quoteItem.locator('xpath=ancestor::*[@role="menu"]');
  await menu.evaluate((element) => {
    element.addEventListener(
      'contextmenu',
      (event) => element.setAttribute('data-native-menu-cancelled', String(event.defaultPrevented)),
      { once: true }
    );
  });
  await quoteItem.click({ button: 'right' });
  await expect(menu).toHaveAttribute('data-native-menu-cancelled', 'true');
  await expect(quoteItem).toBeEnabled();
  expect(await result(page, 'references')).toEqual([]);
  if (testInfo.project.name === 'chromium')
    await page.screenshot({
      path: testInfo.outputPath('file-context-menu.png'),
      animations: 'disabled'
    });
  await quoteItem.click();
  await expect(page.locator('.workspace-file-tabs')).toBeVisible();
  expect(await result(page, 'references')).toMatchObject([
    { source: 'file', text: 'const first = 1;\nconst second = 2;\nreturn first + second;' }
  ]);
});
test('Diff selection exposes a quote button and keeps line identity in the context menu', async ({
  page
}, testInfo) => {
  await page.getByRole('button', { name: 'Diff', exact: true }).click();
  const pane = page.locator('.unified-history-diff');
  await pane.evaluate((element) => {
    const line = [...element.querySelectorAll('code > span')].find((candidate) =>
      candidate.textContent?.includes('+new value')
    );
    if (!line) throw new Error('Added Diff line was not rendered');
    const range = document.createRange();
    range.selectNodeContents(line);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  await expect(bubble).toBeVisible();
  if (testInfo.project.name === 'chromium')
    await page.screenshot({
      path: testInfo.outputPath('diff-quote-selection.png'),
      animations: 'disabled'
    });

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15'
    });
  });
  await rightClickSelection(page);
  const quoteItem = page.getByRole('menuitem', { name: 'Quote', exact: true });
  await expect(quoteItem).toBeEnabled();
  if (testInfo.project.name === 'chromium')
    await page.screenshot({
      path: testInfo.outputPath('diff-context-menu.png'),
      animations: 'disabled'
    });
  await quoteItem.click();
  await expect(page.locator('.workspace-file-tabs')).toBeVisible();
  expect(await result(page, 'references')).toMatchObject([
    { source: 'diff', text: '+new value', side: 'new', startLine: 2, endLine: 2 }
  ]);
});
test('WebKit restores an unchanged Diff selection after Escape for a second context-menu copy', async ({
  page,
  context
}, testInfo) => {
  test.skip(testInfo.project.name !== 'webkit', 'Covers WebKit DOM Range loss on menu focus.');
  await page.getByRole('button', { name: 'Diff', exact: true }).click();
  const pane = page.locator('.unified-history-diff');
  const selectedText = await pane.evaluate((element) => {
    const line = [...element.querySelectorAll('code > span')].find((candidate) =>
      candidate.textContent?.includes('+new value')
    );
    if (!line) throw new Error('Added Diff line was not rendered');
    const range = document.createRange();
    range.selectNodeContents(line);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15'
    });
  });
  const copied = await observeClipboardWrites(page, context);

  await rightClickSelection(page);
  const copyItem = page.getByRole('menuitem', { name: 'Copy', exact: true });
  const quoteItem = page.getByRole('menuitem', { name: 'Quote', exact: true });
  await expect(copyItem).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString()))
    .toBe(selectedText);
  await rightClickSelection(page);
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Select all', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(quoteItem).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString()))
    .toBe(selectedText);
  await page.keyboard.press('Escape');
  await expect(copyItem).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''))
    .toBe(selectedText);

  await rightClickSelection(page);
  await page.getByRole('menuitem', { name: 'Copy', exact: true }).click();
  await expect.poll(copied).toBe(selectedText);
});
test('WebKit does not restore an old Diff selection over a newer selection', async ({
  page
}, testInfo) => {
  test.skip(testInfo.project.name !== 'webkit', 'Diff selection-retention regression.');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15'
    });
  });
  await page.getByRole('button', { name: 'Diff', exact: true }).click();
  const pane = page.locator('.unified-history-diff');
  await pane.evaluate((element) => {
    const line = [...element.querySelectorAll('code > span')].find((candidate) =>
      candidate.textContent?.includes('+new value')
    );
    if (!line) throw new Error('Added Diff line was not rendered');
    const range = document.createRange();
    range.selectNodeContents(line);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await rightClickSelection(page);
  await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
  const newerSelection = await pane.evaluate((element) => {
    const line = [...element.querySelectorAll('code > span')].find((candidate) =>
      candidate.textContent?.includes('same value')
    );
    if (!line) throw new Error('Context Diff line was not rendered');
    const range = document.createRange();
    range.selectNodeContents(line);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  });
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''))
    .toBe(newerSelection);
  await page.keyboard.press('Escape');
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''))
    .toBe(newerSelection);
});
test('Diff removes Quote when the composer target locks without disabling Copy', async ({
  page,
  context
}) => {
  const copied = await observeClipboardWrites(page, context);
  await page.getByRole('button', { name: 'Diff', exact: true }).click();
  await page.locator('.unified-history-diff').evaluate((element) => {
    const line = [...element.querySelectorAll('code > span')].find((candidate) =>
      candidate.textContent?.includes('+new value')
    );
    if (!line) throw new Error('Added Diff line was not rendered');
    const range = document.createRange();
    range.selectNodeContents(line);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await rightClickSelection(page);
  const copyItem = page.getByRole('menuitem', { name: 'Copy', exact: true });
  const quoteItem = page.getByRole('menuitem', { name: 'Quote', exact: true });
  await expect(quoteItem).toBeEnabled();

  await action(page, 'lock');
  await expect(quoteItem).toBeDisabled();
  await expect(copyItem).toBeEnabled();
  await copyItem.click();
  await expect.poll(copied).toBe('+new value');
});
for (const surface of ['File', 'Diff'] as const) {
  test(`${surface} opens the Quote menu for a delivered touch contextmenu`, async ({ page }) => {
    await page.getByRole('button', { name: surface, exact: true }).click();
    const body = page.locator(surface === 'File' ? '.cm-content' : '.unified-history-diff');
    if (surface === 'File') {
      await body.click();
      await body.press('Control+a');
    } else {
      await body.evaluate((element) => {
        const line = [...element.querySelectorAll('code > span')].find((candidate) =>
          candidate.textContent?.includes('+new value')
        );
        if (!line) throw new Error('Added Diff line was not rendered');
        const range = document.createRange();
        range.selectNodeContents(line);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
      });
    }
    const bubble = page.getByRole('group', { name: 'Quote', exact: true });
    await expect(bubble).toBeVisible();
    expect(await dispatchTouchContextMenu(body)).toBe(true);
    await expect(bubble).toHaveCount(0);
    const copy = page.getByRole('menuitem', { name: 'Copy', exact: true });
    await expect(copy).toBeFocused();
    // A browser can deliver the opening gesture's compatibility click after the menu opens.
    await body.dispatchEvent('click');
    await expect(copy).toBeFocused();
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
    await expect(page.locator('.composer-file-reference-state')).toHaveCount(1);
    expect(await result(page, 'references')).toMatchObject([
      {
        source: surface === 'File' ? 'file' : 'diff',
        text:
          surface === 'File'
            ? 'const first = 1;\nconst second = 2;\nreturn first + second;'
            : '+new value'
      }
    ]);
  });
}
for (const surface of ['File', 'Diff'] as const) {
  test(`${surface} leaves the contextmenu event native when clipboard writing is unavailable`, async ({
    page
  }) => {
    await page.getByRole('button', { name: surface, exact: true }).click();
    const body = page.locator(surface === 'File' ? '.cm-content' : '.unified-history-diff');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15'
      });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {} });
    });
    const contextMenu = await body.evaluate((element) => {
      const event = new PointerEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        pointerType: 'mouse'
      });
      return { dispatched: element.dispatchEvent(event), defaultPrevented: event.defaultPrevented };
    });
    expect(contextMenu).toEqual({ dispatched: true, defaultPrevented: false });
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toHaveCount(0);
  });
}
test('large read-only fallback keeps textarea selection and offers Quote in touch contextmenu', async ({
  page
}, testInfo) => {
  const excerpt = 'Select this excerpt';
  await page.evaluate((excerpt) => {
    const fixture = (window as unknown as { quoteFixture: { replaceFile(text: string): void } })
      .quoteFixture;
    fixture.replaceFile(`${excerpt} ${'x'.repeat(512 * 1024 + 1)}`);
  }, excerpt);
  await page.getByRole('button', { name: 'File', exact: true }).click();
  const textarea = page.locator('textarea.file-text-preview');
  await expect(textarea).toBeVisible();
  await expect(page.locator('.cm-content')).toHaveCount(0);
  await textarea.evaluate((element, excerpt) => {
    const input = element as HTMLTextAreaElement;
    input.setSelectionRange(0, excerpt.length);
    input.dispatchEvent(new Event('select', { bubbles: true }));
  }, excerpt);
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  await expect(bubble).toBeVisible();
  if (testInfo.project.name === 'chromium')
    await page.screenshot({
      path: testInfo.outputPath('file-fallback-touch-quote.png'),
      animations: 'disabled'
    });
  const contextMenu = await textarea.evaluate((element) => {
    const event = new PointerEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      pointerType: 'touch'
    });
    const dispatched = element.dispatchEvent(event);
    const input = element as HTMLTextAreaElement;
    return {
      dispatched,
      defaultPrevented: event.defaultPrevented,
      from: input.selectionStart,
      to: input.selectionEnd
    };
  });
  expect(contextMenu).toEqual({
    dispatched: false,
    defaultPrevented: true,
    from: 0,
    to: excerpt.length
  });
  await expect(bubble).toHaveCount(0);
  await expect(textarea).toHaveJSProperty('selectionEnd', excerpt.length);
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  expect(await result(page, 'references')).toMatchObject([{ source: 'file', text: excerpt }]);
});
for (const surface of ['File', 'Diff'] as const) {
  test(`mobile Back dismisses the ${surface} context menu without closing its preview`, async ({
    page
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'Narrow viewport Back-history contract.');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: surface, exact: true }).click();
    const body = page.locator(surface === 'File' ? '.cm-content' : '.unified-history-diff');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15'
      });
    });
    await body.click({ button: 'right' });
    const reloadItem = page.getByRole('menuitem', { name: 'Reload', exact: true });
    await expect(reloadItem).toBeVisible();
    const location = await page.evaluate(() => window.location.href);
    await page.evaluate(() => window.history.back());
    await expect(reloadItem).toHaveCount(0);
    await expect(body).toBeVisible();
    expect(await page.evaluate(() => window.location.href)).toBe(location);
  });
}
test('an oversized selection is rejected without rewriting the draft', async ({ page }) => {
  await page.evaluate(() =>
    (
      window as unknown as { quoteFixture: { replaceReply(text: string): void } }
    ).quoteFixture.replaceReply('x'.repeat(8001))
  );
  await selectReply(page);
  await page
    .getByRole('group', { name: 'Quote', exact: true })
    .getByRole('button', { name: 'Quote', exact: true })
    .click();
  await expect(page.locator('#failure')).toHaveText('Quote rejected');
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(0);
  await expect(page.locator('textarea.composer-input')).toHaveValue('Keep my opinion unchanged.');
});
test('draft quote previews on hover, keyboard focus and click without removing the snapshot', async ({
  page
}) => {
  await selectReply(page);
  await page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button').click();
  const tag = page.locator('.composer-file-reference-state');
  const preview = tag.getByRole('button', {
    name: 'Preview quote: Select this reply excerpt.',
    exact: true
  });
  const region = page.getByRole('region', { name: 'Quote', exact: true });
  await preview.hover();
  await expect(region).toContainText('Select this reply excerpt.');
  const popover = page.locator('.mar-ui-popover').filter({ has: region });
  await expect(popover).toHaveCSS('border-top-width', '1px');
  await expect(popover).toHaveCSS('box-shadow', / 0px 10px 24px 0px$/);
  await page.locator('textarea.composer-input').click();
  await expect(page.getByRole('group', { name: 'Quote', exact: true })).toHaveCount(0);
  await preview.focus();
  await expect(region).toBeVisible();
  await preview.press('Escape');
  await expect(region).toBeHidden();
  await preview.click();
  await expect(region).toBeVisible();
  expect(await result(page, 'references')).toHaveLength(1);
  await tag
    .getByRole('button', { name: 'Remove quote Select this reply excerpt.', exact: true })
    .click();
  await expect(tag).toHaveCount(0);
  await expect(region).toHaveCount(0);
  await expect(page.locator('textarea.composer-input')).toHaveValue('Keep my opinion unchanged.');
});
for (const width of [320, 390]) {
  test(`long quote previews and sent snapshots stay readable at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const text = Array.from(
      { length: 24 },
      (_, index) => `Saved line ${index + 1}: literal <mar_goal> & text.`
    ).join('\n\n');
    await page.evaluate(
      (text) =>
        (
          window as unknown as { quoteFixture: { replaceReply(text: string): void } }
        ).quoteFixture.replaceReply(text),
      text
    );
    await page.locator('[data-quote-message-id]').evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
    });
    await page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button').click();
    const saved = ((await result(page, 'references')) as { text: string }[])[0]!.text;
    const preview = `${Array.from(saved).slice(0, 499).join('')}…`;
    await page.locator('.quote-tag-preview').click();
    const region = page.getByRole('region', { name: 'Quote', exact: true });
    await expect(region).toBeVisible();
    expect(await region.locator('.quote-excerpt-text').textContent()).toBe(preview);
    const metrics = await region.evaluate((element) => ({
      left: element.getBoundingClientRect().left,
      right: element.getBoundingClientRect().right,
      scrolls: element.scrollHeight > element.clientHeight
    }));
    expect(metrics.left).toBeGreaterThanOrEqual(0);
    expect(metrics.right).toBeLessThanOrEqual(width);
    expect(metrics.scrolls).toBe(true);
    await region.focus();
    await region.press('PageDown');
    await expect.poll(() => region.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await page.screenshot({
      path: testInfo.outputPath('draft-full-snapshot.png'),
      animations: 'disabled'
    });
    await page.locator('#send').click();
    expect(await result(page, 'payload')).toContain('Saved line 24:');
    const message = page.locator('.user_message');
    const excerpt = message.locator('.quote-excerpt-text');
    expect(await excerpt.textContent()).toBe(preview);
    await expect(excerpt).toHaveClass(/collapsed/);
    await message.getByRole('button', { name: 'Expand quote', exact: true }).click();
    await expect(excerpt).not.toHaveClass(/collapsed/);
    await message.getByRole('button', { name: 'Collapse quote', exact: true }).click();
    expect(
      await message.evaluate(
        (element) =>
          !!(
            element
              .querySelector('.quote-excerpt')!
              .compareDocumentPosition(element.querySelector('.conversation-message')!) &
            Node.DOCUMENT_POSITION_FOLLOWING
          )
      )
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath('sent-snapshot.png'),
      animations: 'disabled'
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true
    );
  });
}
test('hosted quote preview and removal use the same independent actions', async ({ page }) => {
  await page.goto(
    `${fixture.url}workbench-style.html?hosted-gesture=1&idle-composer=1&quote-selection=1`
  );
  await page.getByRole('button', { name: 'Add saved quote', exact: true }).click();
  const tag = page.locator('.composer-file-reference-state');
  await tag
    .getByRole('button', { name: 'Preview quote: Hosted saved snapshot.', exact: true })
    .click();
  await expect(page.getByRole('region', { name: 'Quote', exact: true })).toContainText(
    'Hosted saved snapshot.'
  );
  await tag
    .getByRole('button', { name: 'Remove quote Hosted saved snapshot.', exact: true })
    .click();
  await expect(tag).toHaveCount(0);
  await expect(page.getByRole('status', { name: 'Submitted intents' })).toBeEmpty();
});
test.describe('touch quote actions', () => {
  test.use({
    hasTouch: true,
    isMobile: async ({ browserName }, use) => use(browserName !== 'firefox'),
    viewport: { width: 390, height: 844 }
  });
  for (const command of ['Copy', 'Quote']) {
    test(`touch menu uses the adjusted selection for ${command}`, async ({ page }) => {
      const paragraph = page.locator('[data-quote-message-id] p').first();
      await selectReply(page);
      expect(await dispatchTouchContextMenu(paragraph)).toBe(true);
      const item = page.getByRole('menuitem', { name: command, exact: true });
      await expect(item).toBeVisible();
      await page
        .locator('[data-quote-message-id] p')
        .nth(1)
        .evaluate((p) => {
          window.getSelection()!.extend(p.firstChild!, 'Keep the original opinion.'.length);
        });
      const text = await page.evaluate(() => window.getSelection()!.toString());
      expect(text).toContain('Keep the original opinion.');
      await item.tap();
      if (command === 'Copy') expect(await result(page, 'copied')).toBe(text);
      else expect(await result(page, 'references')).toMatchObject([{ source: 'assistant', text }]);
    });
  }

  test('a file menu held through a draft lock keeps only copying enabled for the selection', async ({
    page
  }) => {
    await page.getByRole('button', { name: 'File', exact: true }).tap();
    const body = page.locator('.cm-content');
    await body.tap();
    await body.press('Control+a');
    const frame = page.locator('.workspace-file-page-frame');
    await startSelectionTouch(frame);
    expect(await dispatchTouchContextMenu(body)).toBe(true);
    await action(page, 'lock');
    await frame.evaluate((target) =>
      target.dispatchEvent(new Event('touchend', { bubbles: true }))
    );
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeEnabled();
    await expect(page.getByRole('menuitem', { name: 'Quote', exact: true })).toBeDisabled();
  });

  test('changing drafts cannot retarget a held selection menu', async ({ page }) => {
    const paragraph = page.locator('[data-quote-message-id] p').first();
    await startSelectionTouch(paragraph);
    await selectReply(page);
    expect(await dispatchTouchContextMenu(paragraph)).toBe(true);
    await action(page, 'changeTarget');
    await paragraph.evaluate((target) =>
      target.dispatchEvent(new Event('touchend', { bubbles: true }))
    );
    // The captured receiver must reject a stale command even if the new draft is writable.
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).tap();
    expect(await result(page, 'references')).toEqual([]);
  });

  for (const timing of ['before release', 'after release', 'during activation'] as const) {
    test(`Copy follows a disjoint selection ${timing}`, async ({ page }) => {
      const paragraph = page.locator('[data-quote-message-id] p').first();
      await startSelectionTouch(paragraph);
      await paragraph.evaluate((p) => {
        const text = p.firstChild!;
        window.getSelection()!.setBaseAndExtent(text, 0, text, 'Select'.length);
      });
      expect(await dispatchTouchContextMenu(paragraph)).toBe(true);
      const release = () =>
        paragraph.evaluate((p) => p.dispatchEvent(new Event('touchend', { bubbles: true })));
      const copy = page.getByRole('menuitem', { name: 'Copy', exact: true });
      if (timing !== 'before release') {
        await release();
        await expect(copy).toBeFocused();
      }
      await paragraph.evaluate((p, timing) => {
        const replace = () => {
          const text = p.firstChild!;
          const offset = text.textContent!.indexOf('reply');
          window.getSelection()!.setBaseAndExtent(text, offset, text, offset + 'reply'.length);
        };
        // Change the range inside the tap, before selectionchange can close the menu.
        if (timing === 'during activation')
          document.addEventListener('click', replace, { capture: true, once: true });
        else replace();
      }, timing);
      if (timing === 'before release') await release();
      await copy.tap();
      await expect(page.getByRole('menu')).toHaveCount(0);
      expect(await page.evaluate(() => window.getSelection()!.toString())).toBe('reply');
      expect(await result(page, 'copied')).toBe('reply');
    });
  }

  test('only a released long press opens the menu with the final selection', async ({ page }) => {
    const paragraph = page.locator('[data-quote-message-id] p').first();
    const menu = page.getByRole('menu');
    for (const finish of ['touchcancel', 'touchend']) {
      await startSelectionTouch(paragraph);
      await selectReply(page);
      expect(await dispatchTouchContextMenu(paragraph)).toBe(true);
      await expect(menu).toHaveCount(0);
      await paragraph.evaluate((target, finish) => {
        window.getSelection()!.extend(target.firstChild!, 'Select'.length);
        target.dispatchEvent(new Event(finish, { bubbles: true }));
      }, finish);
      if (finish === 'touchcancel') await expect(menu).toHaveCount(0);
    }
    await menu.getByRole('menuitem', { name: 'Copy' }).tap();
    expect(await result(page, 'copied')).toBe('Select');
  });

  test('tapping Quote uses the adjusted reply before selectionchange arrives', async ({ page }) => {
    const button = page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button');
    await selectReply(page);
    await expect(button).toBeVisible();
    await button.evaluate((element) => {
      // Deliver the final handle adjustment in the activation task, before selectionchange.
      element.addEventListener(
        'click',
        () => {
          const text = document.querySelectorAll('[data-quote-message-id] p')[1]!.firstChild!;
          window.getSelection()!.extend(text, 'Keep the original opinion.'.length);
        },
        { capture: true, once: true }
      );
    });
    await button.tap();
    const text = await page.evaluate(() => window.getSelection()!.toString());
    expect(text).toContain('Select this reply excerpt.');
    expect(text).toContain('Keep the original opinion.');
    expect(await result(page, 'references')).toMatchObject([{ source: 'assistant', text }]);
    await expect(button).toHaveCount(0);
  });

  test('supports tapping the bubble, full snapshot preview and outside dismissal', async ({
    page
  }) => {
    await selectReply(page);
    await page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button').tap();
    const tag = page.locator('.composer-file-reference-state');
    await tag
      .getByRole('button', { name: 'Preview quote: Select this reply excerpt.', exact: true })
      .tap();
    const region = page.getByRole('region', { name: 'Quote', exact: true });
    await expect(region).toContainText('Select this reply excerpt.');
    await page.locator('textarea.composer-input').tap();
    await expect(region).toBeHidden();
    await tag
      .getByRole('button', { name: 'Remove quote Select this reply excerpt.', exact: true })
      .tap();
    await expect(tag).toHaveCount(0);
    await selectReply(page);
    const intercepted = await page
      .locator('[data-quote-message-id] p')
      .first()
      .evaluate((element) => {
        const rect = window.getSelection()!.getRangeAt(0).getClientRects()[0]!;
        const event = new PointerEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          pointerType: 'touch',
          clientX: rect.left + 5,
          clientY: rect.top + rect.height / 2
        });
        element.dispatchEvent(event);
        // A queued selection notification must not replace an explicitly opened menu.
        document.dispatchEvent(new Event('selectionchange'));
        return event.defaultPrevented;
      });
    expect(intercepted).toBe(true);
    await expect(page.getByRole('menu', { name: 'Quote', exact: true })).toBeVisible();
    await expect(tag).toHaveCount(0);
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(
      'Select this reply excerpt.'
    );
  });

  test('partial file selection offers Copy after adjusting without another contextmenu', async ({
    page,
    context
  }) => {
    const copied = await observeClipboardWrites(page, context);
    await page.getByRole('button', { name: 'File', exact: true }).tap();
    const body = page.locator('.cm-content');
    await body.tap();
    await body.press('Control+Home');
    await body.press('Shift+ArrowRight');
    const copy = page
      .locator('[data-workspace-preview-quote-actions]')
      .getByRole('button', { name: 'Copy', exact: true });
    await expect(copy).toBeVisible();
    await action(page, 'lock');
    await expect(
      page.locator('[data-workspace-preview-quote-actions]').getByRole('button', { name: 'Quote' })
    ).toHaveCount(0);
    await expect(copy).toBeVisible();
    const frame = page.locator('.workspace-file-page-frame');
    await startSelectionTouch(frame);
    await body.press('Shift+ArrowRight');
    await frame.evaluate((el) => el.dispatchEvent(new Event('touchend', { bubbles: true })));
    await copy.tap();
    await expect.poll(copied).toBe('co');
    await expect(copy).toHaveCount(0);

    // Observe the collapse before reselecting the same offsets. Otherwise the browser
    // can coalesce both changes into one selectionchange with no visible transition.
    const collapse = await page.evaluateHandle(() => ({
      delivered: new Promise<void>((resolve) => {
        function onChange() {
          if (!window.getSelection()?.isCollapsed) return;
          document.removeEventListener('selectionchange', onChange);
          resolve();
        }
        document.addEventListener('selectionchange', onChange);
      })
    }));
    await body.press('Control+Home');
    await collapse.evaluate(({ delivered }) => delivered);
    await collapse.dispose();
    expect(await page.evaluate(() => window.getSelection()?.isCollapsed)).toBe(true);
    await body.evaluate((element) => {
      const text = document
        .createTreeWalker(element.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT)
        .nextNode()!;
      window.getSelection()!.setBaseAndExtent(text, 0, text, 2);
    });
    await expect(copy).toBeVisible();
  });

  test('file touch contextmenu reopens after Select all for Copy and Quote', async ({
    page,
    context
  }) => {
    const copied = await observeClipboardWrites(page, context);
    const content = 'const first = 1;\nconst second = 2;\nreturn first + second;';
    await page.getByRole('button', { name: 'File', exact: true }).tap();
    const line = page.locator('.cm-content .cm-line').first();
    await expect(line).toBeVisible();
    // Exercise delivered events and real menu taps; this does not synthesize the browser's long press.
    expect(await dispatchTouchContextMenu(line)).toBe(true);
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeDisabled();
    await page.getByRole('menuitem', { name: 'Select all', exact: true }).tap();
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeFocused();
    await expect(page.getByRole('menuitem', { name: 'Quote', exact: true })).toBeEnabled();
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).tap();
    await expect.poll(copied).toBe(content);

    expect(await dispatchTouchContextMenu(line)).toBe(true);
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).tap();
    expect(await result(page, 'references')).toMatchObject([{ source: 'file', text: content }]);
  });

  test('a Chromium touch hold in an editable file offers Copy immediately after Select all', async ({
    browserName,
    page,
    context
  }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium touch input to generate contextmenu');
    const copied = await observeClipboardWrites(page, context);
    await page.getByRole('button', { name: 'File', exact: true }).tap();
    await page.getByRole('button', { name: 'Edit file', exact: true }).tap();
    const editor = page.locator('.cm-content');
    await editor.press('Control+End');
    await editor.press('X');
    await editor.press('Control+Home');
    await editor.press('Shift+End');
    const line = editor.locator('.cm-line').first();
    const bounds = (await line.boundingBox())!;
    await chromiumTouchHold(page, { x: bounds.x + 25, y: bounds.y + bounds.height / 2 });
    await expect(page.getByRole('menuitem', { name: 'Select all', exact: true })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Select all', exact: true }).tap();
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).tap();
    await expect.poll(copied).toBe('const first = 1;\nconst second = 2;\nreturn first + second;X');
  });

  test('a Chromium touch hold can reopen the file menu after Select all', async ({
    browserName,
    page,
    context
  }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium touch input to generate contextmenu');
    const copied = await observeClipboardWrites(page, context);
    const content = 'const first = 1;\nconst second = 2;\nreturn first + second;';
    await page.getByRole('button', { name: 'File', exact: true }).tap();
    const line = page.locator('.cm-content .cm-line').first();
    await line.tap({ position: { x: 25, y: 8 } });
    expect(await dispatchTouchContextMenu(line)).toBe(true);
    const selectAll = page.getByRole('menuitem', { name: 'Select all', exact: true });
    await selectAll.tap();
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(selectAll).toHaveCount(0);

    const bounds = (await line.boundingBox())!;
    await chromiumTouchHold(page, { x: bounds.x + 25, y: bounds.y + bounds.height / 2 });

    const copy = page.getByRole('menuitem', { name: 'Copy', exact: true });
    await expect(copy).toBeFocused();
    await copy.tap();
    await expect.poll(copied).toBe(content);
    await expect(copy).toHaveCount(0);
  });

  test('a Chromium touch hold opens the Diff menu for the selected text', async ({
    browserName,
    page
  }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium touch input to generate contextmenu');
    await page.getByRole('button', { name: 'Diff', exact: true }).tap();
    const line = page
      .locator('.unified-history-diff code > span')
      .filter({ hasText: '+new value' });
    const { point, preventedWithoutSelection, preventedOutsideBody } = await line.evaluate(
      (element) => {
        const frame = element.closest('.workspace-file-page-frame')!;
        const pane = element.closest('.unified-history-diff')!;
        const requestOnFrame = (clientX: number, clientY: number) =>
          !frame.dispatchEvent(
            new PointerEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY })
          );
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        const rect = range.getBoundingClientRect();
        const point = { x: rect.left + 8, y: rect.top + rect.height / 2 };
        const preventedWithoutSelection = requestOnFrame(point.x, point.y);
        selection.addRange(range);
        const preventedOutsideBody = requestOnFrame(point.x, pane.getBoundingClientRect().top - 2);
        return { point, preventedWithoutSelection, preventedOutsideBody };
      }
    );
    expect(preventedWithoutSelection).toBe(false);
    expect(preventedOutsideBody).toBe(false);
    await chromiumTouchHold(page, point);
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeFocused();
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).tap();
    expect(await result(page, 'references')).toMatchObject([
      { source: 'diff', text: '+new value' }
    ]);
  });
});
