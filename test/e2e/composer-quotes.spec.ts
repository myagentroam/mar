import { grantClipboardPermissions } from './support/clipboard.js';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

test.use({ locale: 'en-US' });

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/composer-quotes.html');
});
test.afterAll(async () => {
  await fixture?.close();
});
test.beforeEach(async ({ page }) => {
  page.on('pageerror', (error) => {
    throw error;
  });
  await page.goto(`${fixture.url}composer-quotes.html`);
  await expect(page.locator('textarea.composer-input')).toHaveValue('Keep my opinion unchanged.');
});
async function selectReply(page: Page) {
  await page
    .locator('[data-quote-message-id] p')
    .first()
    .evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
}
async function rightClickSelection(page: Page) {
  const point = await page.evaluate(() => {
    const rect = window.getSelection()!.getRangeAt(0).getClientRects()[0]!;
    return { x: rect.left + 5, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: 'right' });
}
async function rightClickFileBody(editor: Locator) {
  await editor
    .locator('.cm-line')
    .first()
    .click({ button: 'right', position: { x: 8, y: 8 } });
}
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
async function addInlineQuoteImage(page: Page) {
  await page
    .locator('[data-quote-message-id] p')
    .nth(1)
    .evaluate((paragraph) => {
      // Keep a bare image: Markdown image buttons would exercise the existing control guard instead.
      const image = new Image(1, 1);
      image.alt = 'Inline fixture image';
      image.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
      paragraph.append(' Before image. ', image, ' After image.');
    });
}
async function result(page: Page, name: 'references' | 'payload' | 'copied') {
  return page.evaluate(
    (name) =>
      (window as unknown as { quoteFixture: Record<string, () => unknown> }).quoteFixture[name]!(),
    name
  );
}
async function action(page: Page, name: 'changeTarget' | 'lock') {
  await page.evaluate(
    (name) =>
      (window as unknown as { quoteFixture: Record<string, () => void> }).quoteFixture[name]!(),
    name
  );
}

test('switching sessions hides a reply excerpt and restores it on return', async ({ page }) => {
  await selectReply(page);
  await page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button').click();
  const references = page.locator('.composer-file-reference-state');
  await expect(references).toContainText('Select this reply excerpt.');

  await action(page, 'changeTarget');
  await expect(references).toHaveCount(0);
  await expect(page.locator('textarea.composer-input')).toHaveValue('Keep my opinion unchanged.');
  await page.locator('#send').click();
  expect(await result(page, 'payload')).toBe('Keep my opinion unchanged.');

  await action(page, 'changeTarget');
  await expect(references).toContainText('Select this reply excerpt.');
  await expect(page.locator('#send')).toBeEnabled();
});

test('desktop selection adds only a tag and quote-only history copies readable text', async ({
  page
}, testInfo) => {
  await selectReply(page);
  await expect(page.getByRole('group', { name: 'Quote', exact: true })).toBeVisible();
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  const popover = page.locator('.mar-ui-popover').filter({ has: bubble });
  await expect(popover).toHaveCSS('border-top-width', '1px');
  await expect(popover).toHaveCSS('border-top-left-radius', '12px');
  await expect(popover).toHaveCSS('box-shadow', / 0px 4px 12px 0px$/);
  await expect(bubble.locator('svg')).toHaveCount(1);
  const iconBounds = (await bubble.locator('svg').boundingBox())!;
  const labelBounds = (await bubble.getByText('Quote', { exact: true }).boundingBox())!;
  expect(labelBounds.x - iconBounds.x - iconBounds.width).toBeGreaterThanOrEqual(4);
  const bubbleWidth = await bubble.evaluate((element) => element.getBoundingClientRect().width);
  const buttonWidth = await bubble
    .getByRole('button')
    .evaluate((element) => element.getBoundingClientRect().width);
  expect(Math.abs(bubbleWidth - buttonWidth)).toBeLessThan(2);
  await page.screenshot({
    path: testInfo.outputPath('chat-quote-selection.png'),
    animations: 'disabled'
  });
  await page
    .getByRole('group', { name: 'Quote', exact: true })
    .getByRole('button', { name: 'Quote', exact: true })
    .click();
  await expect(page.locator('.composer-file-reference-state')).toContainText(
    'Select this reply excerpt.'
  );
  await page.screenshot({
    path: testInfo.outputPath('chat-quote-draft.png'),
    animations: 'disabled'
  });
  await expect(page.locator('textarea.composer-input')).toHaveValue('Keep my opinion unchanged.');
  expect(await result(page, 'references')).toMatchObject([
    { type: 'quote', source: 'assistant', text: 'Select this reply excerpt.' }
  ]);
  await page.locator('textarea.composer-input').fill('');
  await page.locator('#send').click();
  await expect(page.getByRole('group', { name: 'Quote', exact: true })).toHaveCount(0);
  await expect(page.locator('.user_message .quote-excerpt')).toHaveCount(1);
  await expect(page.locator('.user_message .quote-excerpt-text')).toHaveText(
    'Select this reply excerpt.'
  );
  await expect(page.locator('.user_message')).not.toContainText('<mar_references>');
  await expect(page.locator('#send')).toBeDisabled();
  await page
    .locator('.user_message button')
    .filter({ has: page.locator('[data-mar-icon="copy"]') })
    .click();
  expect(await result(page, 'copied')).toBe('Reply excerpt\nSelect this reply excerpt.');
  expect(await result(page, 'payload')).toContain('<mar_references>');
});

test('Chat quotation preserves visible paragraph boundaries', async ({ page }) => {
  const visibleText = await page.locator('[data-quote-message-id]').evaluate((body) => {
    const paragraphs = body.querySelectorAll('p');
    const range = document.createRange();
    range.setStart(paragraphs[0]!, 0);
    // Preserve the paragraph boundary without including the link later in the second paragraph.
    const end = paragraphs[1]!.firstChild!;
    range.setEnd(end, end.textContent!.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  });
  expect(visibleText).toContain('excerpt.\n');
  await page
    .getByRole('group', { name: 'Quote', exact: true })
    .getByRole('button', { name: 'Quote', exact: true })
    .click();
  expect(await result(page, 'references')).toMatchObject([
    { source: 'assistant', text: visibleText }
  ]);
});

test('an unchanged selection stays dismissed until explicitly quoted again', async ({ page }) => {
  await selectReply(page);
  await page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button').click();
  await expect(page.getByRole('group', { name: 'Quote', exact: true })).toHaveCount(0);
  await rightClickSelection(page);
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(2);
  const references = (await result(page, 'references')) as { id: string }[];
  expect(references[0]!.id).not.toBe(references[1]!.id);
});

test('a focused Quote button closes when the browser selection clears and can reopen', async ({
  page
}) => {
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  const button = bubble.getByRole('button');
  await selectReply(page);
  await button.focus();
  await expect(button).toBeFocused();
  await page.evaluate(() => window.getSelection()!.removeAllRanges());
  await expect(bubble).toHaveCount(0);

  await selectReply(page);
  await button.click();
  expect(await result(page, 'references')).toMatchObject([{ text: 'Select this reply excerpt.' }]);
  await expect(bubble).toHaveCount(0);
});

test('Quote does not add a stale selection before selectionchange is delivered', async ({
  page
}) => {
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  await selectReply(page);
  await bubble.getByRole('button').evaluate((button) => {
    window.getSelection()!.removeAllRanges();
    // Activation is synchronous, but clearing the native selection queues selectionchange.
    (button as HTMLButtonElement).click();
  });
  await expect(bubble).toHaveCount(0);
  expect(await result(page, 'references')).toEqual([]);
});

test('the open Quote bubble follows a changed text selection', async ({ page }) => {
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  await selectReply(page);
  await expect(bubble).toBeVisible();
  const initial = (await bubble.boundingBox())!;
  const text = await page
    .locator('[data-quote-message-id] p')
    .nth(1)
    .evaluate((paragraph) => {
      const plainText = paragraph.firstChild!;
      const range = document.createRange();
      range.setStart(plainText, 0);
      range.setEnd(plainText, plainText.textContent!.trimEnd().length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
  await expect.poll(async () => (await bubble.boundingBox())?.y).toBeGreaterThan(initial.y + 10);
  await bubble.getByRole('button').click();
  expect(await result(page, 'references')).toMatchObject([{ text }]);
});

test('a consumed outside press dismisses Quote without clearing or reopening the selection', async ({
  page
}) => {
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  await selectReply(page);
  await expect(bubble).toBeVisible();
  await page.locator('#send').evaluate((outside) => {
    // A control can handle the pointer press and preserve the native selection.
    outside.addEventListener(
      'pointerdown',
      (event) => {
        event.stopPropagation();
        event.preventDefault();
      },
      { once: true }
    );
    outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    document.dispatchEvent(new Event('selectionchange'));
  });
  await expect(bubble).toHaveCount(0);
  expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(
    'Select this reply excerpt.'
  );
  expect(await result(page, 'references')).toEqual([]);
});

test('selection resumes after a consumed pointer release', async ({ page }) => {
  const paragraph = page.locator('[data-quote-message-id] p').first();
  const point = await paragraph.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rect = range.getBoundingClientRect();
    element.addEventListener('pointerup', (event) => event.stopPropagation(), { once: true });
    return { left: rect.left + 1, right: rect.right - 1, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(point.left, point.y);
  await page.mouse.down();
  await page.mouse.move(point.right, point.y, { steps: 4 });
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  await expect(bubble).toHaveCount(0);
  await page.mouse.up();
  const selectedText = await page.evaluate(() => window.getSelection()!.toString());
  expect(selectedText).toContain('reply excerpt');
  await bubble.getByRole('button').click();
  expect(await result(page, 'references')).toMatchObject([{ text: selectedText }]);
});

test('a new primary pointer recovers when a previous release never reached the document', async ({
  page
}) => {
  const paragraph = page.locator('[data-quote-message-id] p').first();
  await paragraph.evaluate((element) => {
    const press = (pointerId: number) =>
      element.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'touch',
          pointerId,
          isPrimary: true
        })
      );
    press(10);
    // The old pointer ended outside this document. The next gesture has a new ID.
    press(11);
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 11 }));
  });
  await selectReply(page);
  await page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button').click();
  expect(await result(page, 'references')).toMatchObject([{ text: 'Select this reply excerpt.' }]);
});

test('context menu replaces the bubble, keeps native link menus, and rejects a stale target', async ({
  page
}) => {
  await selectReply(page);
  const selectedText = 'Select this reply excerpt.';
  await expect(page.getByRole('group', { name: 'Quote', exact: true })).toBeVisible();
  await rightClickSelection(page);
  await expect(page.getByRole('group', { name: 'Quote', exact: true })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: 'Quote', exact: true })).toBeVisible();
  const menu = page.getByRole('menu', { name: 'Quote', exact: true });
  await expect(menu).not.toHaveAttribute('data-arrow');
  const copyItem = menu.getByRole('menuitem', { name: 'Copy', exact: true });
  const quoteItem = menu.getByRole('menuitem', { name: 'Quote', exact: true });
  await quoteItem.hover();
  const sizes = await menu.evaluate((element) => ({
    menu: element.getBoundingClientRect().width,
    items: [...element.querySelectorAll('[role="menuitem"]')].map((item) =>
      item.getBoundingClientRect().toJSON()
    )
  }));
  expect(sizes.items[0]!.height).toBe(sizes.items[1]!.height);
  expect(sizes.menu - sizes.items[1]!.width).toBeLessThanOrEqual(12);
  await expect(quoteItem).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(copyItem).toHaveCount(1);
  await copyItem.focus();
  await page.keyboard.press('ArrowDown');
  await expect(quoteItem).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''))
    .toBe(selectedText);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(page.locator('textarea.composer-input')).not.toBeFocused();
  await rightClickSelection(page);
  await expect(quoteItem).toBeVisible();
  await action(page, 'changeTarget');
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(0);
  const native = await page
    .locator('[data-quote-message-id] a')
    .evaluate((element) =>
      element.dispatchEvent(
        new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'mouse' })
      )
    );
  expect(native).toBe(true);
  await selectReply(page);
  await rightClickSelection(page);
  const openMenu = page.getByRole('menu', { name: 'Quote', exact: true });
  await expect(openMenu.getByRole('menuitem', { name: 'Quote', exact: true })).toBeVisible();
  await action(page, 'lock');
  const copyMenu = page.getByRole('menu', { name: 'Copy', exact: true });
  await expect(copyMenu.getByRole('menuitem', { name: 'Quote', exact: true })).toHaveCount(0);
  const copyItemAfterLock = copyMenu.getByRole('menuitem', { name: 'Copy', exact: true });
  await expect(copyItemAfterLock).toBeVisible();
  await expect(page.getByRole('group', { name: 'Quote', exact: true })).toHaveCount(0);
  await copyItemAfterLock.click();
  expect(await result(page, 'copied')).toBe('Select this reply excerpt.');
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(0);
});

for (const excluded of ['a', 'img']) {
  for (const previous of ['none', 'bubble', 'menu']) {
    test(`a selection crossing ${excluded} opens a copy-only menu on ordinary text after ${previous}`, async ({
      page
    }) => {
      await addInlineQuoteImage(page);
      const bubble = page.getByRole('group', { name: 'Quote', exact: true });
      const menu = page.getByRole('menu', { name: 'Quote', exact: true });
      if (previous !== 'none') {
        await selectReply(page);
        await expect(bubble).toBeVisible();
        if (previous === 'menu') {
          await rightClickSelection(page);
          await menu.getByRole('menuitem', { name: 'Copy', exact: true }).focus();
        }
      }
      const selectionText = await page.locator('[data-quote-message-id]').evaluate((body, tag) => {
        const excluded = body.querySelector(tag)!;
        const range = document.createRange();
        if (tag === 'a') {
          range.setStart(excluded.previousSibling!, 0);
          range.setEnd(excluded.firstChild!, excluded.textContent!.length);
        } else {
          range.setStart(excluded.previousSibling!, 0);
          range.setEnd(excluded.nextSibling!, excluded.nextSibling!.textContent!.length);
        }
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        return { text: selection.toString(), intersects: range.intersectsNode(excluded) };
      }, excluded);
      expect(selectionText.intersects).toBe(true);
      expect(selectionText.text.trim()).not.toBe('');
      if (previous !== 'menu') await expect(bubble).toHaveCount(0);

      const native = await page
        .locator('[data-quote-message-id] p')
        .first()
        .evaluate((text) => {
          let propagated = false;
          const observe = () => {
            propagated = true;
          };
          window.addEventListener('contextmenu', observe);
          const event = new PointerEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            pointerType: 'mouse'
          });
          const dispatched = text.dispatchEvent(event);
          window.removeEventListener('contextmenu', observe);
          return {
            dispatched,
            defaultPrevented: event.defaultPrevented,
            propagated,
            ordinaryTarget: !text.querySelector('a,img')
          };
        });
      expect(native).toEqual({
        dispatched: false,
        defaultPrevented: true,
        propagated: false,
        ordinaryTarget: true
      });
      await expect(menu).toBeHidden();
      await expect(bubble).toHaveCount(0);
      expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(selectionText.text);
      await page
        .getByRole('menu', { name: 'Copy', exact: true })
        .getByRole('menuitem', { name: 'Copy', exact: true })
        .click();
      expect(await result(page, 'references')).toEqual([]);
      expect(await result(page, 'copied')).toBe(selectionText.text);
      await expect(page.locator('textarea.composer-input')).toHaveValue(
        'Keep my opinion unchanged.'
      );
    });
  }
}

test('ordinary text remains quotable with nonintersecting links and images in the same body', async ({
  page
}) => {
  await addInlineQuoteImage(page);
  await selectReply(page);
  await expect(page.getByRole('group', { name: 'Quote', exact: true })).toBeVisible();
  await rightClickSelection(page);
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  expect(await result(page, 'references')).toMatchObject([
    { source: 'assistant', text: 'Select this reply excerpt.' }
  ]);
});

test.describe('Chat context menu ownership', () => {
  let chatFixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;

  async function setUserAgent(page: Page, userAgent: string): Promise<void> {
    await page.evaluate(
      (value) =>
        Object.defineProperty(navigator, 'userAgent', {
          configurable: true,
          get: () => value
        }),
      userAgent
    );
  }

  async function chatValue(
    page: Page,
    name: 'copied' | 'copyFailure' | 'quotes' | 'captureCalls'
  ): Promise<unknown> {
    return page.evaluate(
      (key) =>
        (window as unknown as { chatContextFixture: Record<string, () => unknown> })
          .chatContextFixture[key]!(),
      name
    );
  }

  async function selectUserText(page: Page): Promise<string> {
    return page
      .locator('.conversation-user-message-body .conversation-message')
      .evaluate((paragraph) => {
        const selectedText = 'only available for copying.';
        const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
        let text = walker.nextNode();
        let start = -1;
        while (text) {
          start = text.textContent!.indexOf(selectedText);
          if (start !== -1) break;
          text = walker.nextNode();
        }
        if (!text || start === -1)
          throw new Error('Selected text is missing from the user message.');
        const range = document.createRange();
        range.setStart(text, start);
        range.setEnd(text, start + selectedText.length);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        return selection.toString();
      });
  }

  test.beforeAll(async () => {
    chatFixture = await startCustomThemeFixture('test/e2e/support/chat-context-menu.html');
  });

  test.afterAll(async () => {
    await chatFixture?.close();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    await page.goto(`${chatFixture.url}chat-context-menu.html`);
    if (testInfo.project.name === 'webkit')
      await setUserAgent(
        page,
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15'
      );
  });

  test('offers Quote for a native whole-reply selection', async ({ page }) => {
    const reply = page.locator('[data-quote-message-id] p');
    await reply.click({ clickCount: 3, position: { x: 20, y: 8 } });
    const text = await page.evaluate(() => window.getSelection()!.toString());
    expect(text.trim()).toBe(await reply.textContent());
    await expect(page.getByRole('group', { name: 'Quote', exact: true })).toBeVisible();
    await rightClickSelection(page);
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
    expect(await chatValue(page, 'quotes')).toMatchObject([{ source: 'assistant', text }]);
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(text);
  });

  test('quotes a whole reply bounded immediately before and after its body element', async ({
    page
  }) => {
    const body = page.locator('[data-quote-message-id]');
    const text = await body.evaluate((element) => {
      const range = document.createRange();
      range.selectNode(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
    expect(text.trim()).toBe(await body.locator('p').textContent());
    const button = page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button');
    await expect(button).toBeVisible();
    await button.click();
    expect(await chatValue(page, 'quotes')).toMatchObject([{ source: 'assistant', text }]);
  });

  test('copies a selection including the reply timestamp without offering Quote', async ({
    page
  }) => {
    const reply = page.locator('[data-quote-message-id]');
    const text = await reply.evaluate((body) => {
      const timestamp = body.nextElementSibling!.querySelector('time')!;
      const range = document.createRange();
      range.setStart(body.querySelector('p')!.firstChild!, 0);
      range.setEnd(timestamp, timestamp.childNodes.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return { selected: selection.toString(), timestamp: timestamp.textContent! };
    });
    expect(text.selected).toContain(text.timestamp);
    await expect(page.getByRole('group', { name: 'Quote', exact: true })).toHaveCount(0);
    await rightClickSelection(page);
    const menu = page.getByRole('menu', { name: 'Copy', exact: true });
    await expect(menu.getByRole('menuitem', { name: 'Quote', exact: true })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
    expect(await chatValue(page, 'copied')).toBe(text.selected);
    expect(await chatValue(page, 'quotes')).toEqual([]);
  });

  test('user message context menu copies only the selection and never offers Quote', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await selectUserText(page)).toBe('only available for copying.');
    await rightClickSelection(page);

    const menu = page.getByRole('menu', { name: 'Copy', exact: true });
    await expect(menu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Quote', exact: true })).toHaveCount(0);
    if (testInfo.project.name === 'chromium')
      await page.screenshot({
        path: testInfo.outputPath('chat-user-copy-only.png'),
        animations: 'disabled'
      });
    await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
    expect(await chatValue(page, 'copied')).toBe('only available for copying.');
    expect(await chatValue(page, 'quotes')).toEqual([]);
    expect(await chatValue(page, 'captureCalls')).toBe(0);
  });

  test('anchors the Copy menu at the pointer when a timeline selection starts above the viewport', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 800, height: 161 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('.reasoning-group summary').click();
    const reply = page.locator('[data-quote-message-id] p');
    await reply.scrollIntoViewIfNeeded();
    const selected = await reply.evaluate(async (element) => {
      const timeline = element.closest('.conversation-timeline')!;
      const userText = document
        .createTreeWalker(
          timeline.querySelector('.conversation-user-message-body .conversation-message')!,
          NodeFilter.SHOW_TEXT
        )
        .nextNode()!;
      const range = document.createRange();
      range.setStart(userText, 0);
      range.setEnd(element.firstChild!, 'Assistant reply'.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      // Scroll delivery must finish before dispatching a contextmenu without a mouse gesture.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = element.getBoundingClientRect();
      const x = rect.right - 16;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !element.contains(hit))
        throw new Error('The context-menu point is not on the visible reply.');
      const event = new PointerEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        pointerType: 'mouse',
        clientX: x,
        clientY: y
      });
      const firstBottom = range.getClientRects()[0]!.bottom;
      const text = selection.toString();
      hit.dispatchEvent(event);
      return {
        firstBottom,
        text,
        x: event.clientX,
        y: event.clientY,
        cancelled: event.defaultPrevented
      };
    });
    expect(selected.firstBottom).toBeLessThan(0);
    expect(selected.cancelled).toBe(true);
    const copy = page.getByRole('menuitem', { name: 'Copy', exact: true });
    await expect(copy).toBeVisible();
    const bounds = await copy.boundingBox();
    expect(bounds).not.toBeNull();
    expect(
      Math.min(Math.abs(bounds!.x - selected.x), Math.abs(bounds!.x + bounds!.width - selected.x))
    ).toBeLessThan(16);
    expect(
      Math.min(Math.abs(bounds!.y - selected.y), Math.abs(bounds!.y + bounds!.height - selected.y))
    ).toBeLessThan(16);
    if (testInfo.project.name === 'chromium')
      await page.screenshot({
        path: testInfo.outputPath('chat-copy-at-pointer.png'),
        animations: 'disabled'
      });
    await copy.click();
    expect(await chatValue(page, 'copied')).toBe(selected.text);
  });

  test('copies process text and selections spanning entries without offering Quote', async ({
    page
  }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const timeline = page.locator('.conversation-timeline');
    await timeline.locator('.reasoning-group summary').click();
    const process = timeline.locator('.reasoning-group .mar-conversation-detail-text');
    await expect(process).toBeVisible();
    for (const acrossEntries of [false, true]) {
      const selection = await process.evaluate((start, acrossEntries) => {
        const range = document.createRange();
        range.selectNodeContents(start);
        if (acrossEntries) {
          const end = start
            .closest('.conversation-timeline')!
            .querySelector('[data-quote-message-id] p')!;
          range.setEnd(end.firstChild!, 'Assistant reply'.length);
        }
        const selected = window.getSelection()!;
        selected.removeAllRanges();
        selected.addRange(range);
        return selected.toString();
      }, acrossEntries);
      if (acrossEntries) expect(selection).toContain('Assistant reply');
      else expect(selection).toBe('Process record text can also be copied.');
      await rightClickSelection(page);
      const menu = page.getByRole('menu', { name: 'Copy', exact: true });
      await expect(menu).toBeVisible();
      await expect(menu.getByRole('menuitem', { name: 'Quote', exact: true })).toHaveCount(0);
      if (!acrossEntries && testInfo.project.name === 'chromium')
        await page.screenshot({
          path: testInfo.outputPath('chat-process-copy-menu.png'),
          animations: 'disabled'
        });
      await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
      expect(await chatValue(page, 'copied')).toBe(selection);
    }
    expect(await chatValue(page, 'captureCalls')).toBe(0);
  });

  test('leaves selections crossing the timeline boundary to the browser', async ({ page }) => {
    const reply = page.locator('[data-quote-message-id] p');
    const notCancelled = await reply.evaluate((element) => {
      const range = document.createRange();
      range.setStartBefore(element.closest('.conversation-timeline')!);
      range.setEnd(element.firstChild!, 12);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return element.dispatchEvent(
        new PointerEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse'
        })
      );
    });
    expect(notCancelled).toBe(true);
    await expect(page.getByRole('menu')).toHaveCount(0);
    expect(await chatValue(page, 'copied')).toBe('');
  });

  test('quote bubble disappears when its target locks, while the selection remains copyable', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const selectedText = 'Assistant reply text can be copied or quoted.';
    await selectReply(page);
    const bubble = page.getByRole('group', { name: 'Quote', exact: true });
    await expect(bubble).toBeVisible();

    await page.evaluate(() =>
      (
        window as unknown as { chatContextFixture: { lockQuoteTarget: () => void } }
      ).chatContextFixture.lockQuoteTarget()
    );
    await expect(bubble).toHaveCount(0);
    await rightClickSelection(page);
    const menu = page.getByRole('menu', { name: 'Copy', exact: true });
    await expect(menu.getByRole('menuitem', { name: 'Quote', exact: true })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();

    expect(await chatValue(page, 'copied')).toBe(selectedText);
    expect(await chatValue(page, 'quotes')).toEqual([]);
  });

  test('an open quote menu drops Quote when its target locks but keeps Copy', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const selectedText = 'Assistant reply text can be copied or quoted.';
    await selectReply(page);
    await rightClickSelection(page);
    const quoteMenu = page.getByRole('menu', { name: 'Quote', exact: true });
    await expect(quoteMenu.getByRole('menuitem', { name: 'Quote', exact: true })).toBeVisible();

    await page.evaluate(() =>
      (
        window as unknown as { chatContextFixture: { lockQuoteTarget: () => void } }
      ).chatContextFixture.lockQuoteTarget()
    );
    const copyMenu = page.getByRole('menu', { name: 'Copy', exact: true });
    await expect(copyMenu.getByRole('menuitem', { name: 'Quote', exact: true })).toHaveCount(0);
    await expect(copyMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await copyMenu.getByRole('menuitem', { name: 'Copy', exact: true }).click();

    expect(await chatValue(page, 'copied')).toBe(selectedText);
    expect(await chatValue(page, 'quotes')).toEqual([]);
  });

  test('keeps opening a Copy-only menu when its quote target locks before mount', async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await selectReply(page);
    const outcome = await page.evaluate(() => {
      const target = document.querySelector<HTMLElement>('[data-quote-message-id] p');
      if (!target) throw new Error('Assistant message text is missing.');
      const event = new PointerEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        pointerType: 'mouse'
      });
      const dispatched = target.dispatchEvent(event);
      (
        window as unknown as { chatContextFixture: { lockQuoteTarget: () => void } }
      ).chatContextFixture.lockQuoteTarget();
      return { dispatched, defaultPrevented: event.defaultPrevented };
    });
    expect(outcome).toEqual({ dispatched: false, defaultPrevented: true });

    const menu = page.getByRole('menu', { name: 'Copy', exact: true });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Quote', exact: true })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
    expect(await chatValue(page, 'copied')).toBe('Assistant reply text can be copied or quoted.');
    expect(await chatValue(page, 'quotes')).toEqual([]);
  });

  test('clipboard rejection suggests the native keyboard copy shortcut', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')) }
      });
      (
        window as unknown as {
          chatContextFixture: { failClipboardWrites: () => void };
        }
      ).chatContextFixture.failClipboardWrites();
    });
    expect(await selectUserText(page)).toBe('only available for copying.');
    await rightClickSelection(page);
    const menu = page.getByRole('menu', { name: 'Copy', exact: true });
    await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();

    await expect(page.getByRole('alert')).toHaveText(
      'Copy failed. Try the browser’s native keyboard shortcut ' +
        '(Ctrl+C, or Command+C on Mac), or check browser clipboard permissions.'
    );
    expect(await chatValue(page, 'copied')).toBe('');
  });

  test('mobile Back closes only the Chat context menu', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await selectReply(page);
    await rightClickSelection(page);
    const menu = page.getByRole('menu', { name: 'Quote', exact: true });
    await expect(menu).toBeVisible();
    const currentUrl = page.url();

    await page.evaluate(() => window.history.back());

    await expect(menu).toHaveCount(0);
    expect(page.url()).toBe(currentUrl);
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(
      'Assistant reply text can be copied or quoted.'
    );
  });

  test('does not copy a cached selection after the live selection changes', async ({ page }) => {
    await selectReply(page);
    await rightClickSelection(page);
    const menu = page.getByRole('menu', { name: 'Quote', exact: true });
    await expect(menu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    expect(await selectUserText(page)).toBe('only available for copying.');
    await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
    expect(await chatValue(page, 'copied')).toBe('');
  });

  test('does not copy a selection whose message body was replaced', async ({ page }) => {
    await selectReply(page);
    await rightClickSelection(page);
    const menu = page.getByRole('menu', { name: 'Quote', exact: true });
    await expect(menu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await page.locator('[data-quote-message-id]').evaluate((body) => {
      const replacement = body.cloneNode(true);
      body.replaceWith(replacement);
    });
    await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
    expect(await chatValue(page, 'copied')).toBe('');
  });

  test('leaves the browser menu native in an unsupported environment', async ({ page }) => {
    await setUserAgent(page, 'Unknown browser');
    await selectReply(page);
    const native = await page
      .locator('[data-quote-message-id] p')
      .first()
      .evaluate((element) => {
        const event = new PointerEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse'
        });
        return {
          dispatched: element.dispatchEvent(event),
          defaultPrevented: event.defaultPrevented
        };
      });
    expect(native).toEqual({ dispatched: true, defaultPrevented: false });
    await expect(page.getByRole('menu', { name: 'Quote', exact: true })).toHaveCount(0);

    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(
      'Assistant reply text can be copied or quoted.'
    );
  });

  test('leaves the browser menu native when the Clipboard API is unavailable', async ({ page }) => {
    await selectReply(page);
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    );
    const native = await page
      .locator('[data-quote-message-id] p')
      .first()
      .evaluate((element) => {
        const event = new PointerEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse'
        });
        return {
          dispatched: element.dispatchEvent(event),
          defaultPrevented: event.defaultPrevented
        };
      });
    expect(native).toEqual({ dispatched: true, defaultPrevented: false });
    await expect(page.getByRole('menu', { name: 'Quote', exact: true })).toHaveCount(0);
    const bubble = page.getByRole('group', { name: 'Quote', exact: true });
    await expect(bubble).toBeVisible();
    await bubble.getByRole('button', { name: 'Quote', exact: true }).click();
    expect(await chatValue(page, 'quotes')).toMatchObject([
      { text: 'Assistant reply text can be copied or quoted.' }
    ]);
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(
      'Assistant reply text can be copied or quoted.'
    );
  });

  test('narrow Chat keeps the native selection through menu focus, Escape and reopening', async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await selectUserText(page);
    await expect(page.getByRole('group', { name: 'Quote', exact: true })).toHaveCount(0);
    if (testInfo.project.name === 'chromium')
      await page.screenshot({
        path: testInfo.outputPath('chat-narrow-selection.png'),
        animations: 'disabled'
      });

    await selectReply(page);
    const selectedText = 'Assistant reply text can be copied or quoted.';
    await expect(page.getByRole('group', { name: 'Quote', exact: true })).toBeVisible();
    if (testInfo.project.name === 'chromium')
      await page.screenshot({
        path: testInfo.outputPath('chat-narrow-assistant-quote-bubble.png'),
        animations: 'disabled'
      });

    await rightClickSelection(page);
    const menu = page.getByRole('menu', { name: 'Quote', exact: true });
    const copyItem = menu.getByRole('menuitem', { name: 'Copy', exact: true });
    const quoteItem = menu.getByRole('menuitem', { name: 'Quote', exact: true });
    await expect(copyItem).toBeVisible();
    await expect(quoteItem).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(selectedText);
    await expect(copyItem).toBeFocused();

    if (testInfo.project.name === 'chromium')
      await page.screenshot({
        path: testInfo.outputPath('chat-body-context-menu.png'),
        animations: 'disabled'
      });

    await page.keyboard.press('ArrowDown');
    await expect(quoteItem).toBeFocused();
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(selectedText);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(selectedText);

    await rightClickSelection(page);
    await expect(quoteItem).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(selectedText);
    await page.keyboard.press('Enter');
    await expect(menu).toBeHidden();
    expect(await chatValue(page, 'copied')).toBe(selectedText);
  });
});

for (const pointerType of ['mouse', 'touch', 'pen', 'missing']) {
  test(`selection context menus do not require character-hit coordinates for ${pointerType}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await selectReply(page);
    const bubble = page.getByRole('group', { name: 'Quote', exact: true });
    await expect(bubble).toBeVisible();
    const outcome = await page
      .locator('[data-quote-message-id] p')
      .first()
      .evaluate((element, pointerType) => {
        const bounds = element.getBoundingClientRect();
        const options: PointerEventInit = {
          bubbles: true,
          cancelable: true,
          clientX: bounds.right - 8,
          clientY: bounds.bottom
        };
        if (pointerType !== 'missing') options.pointerType = pointerType;
        const event = new PointerEvent('contextmenu', options);
        return {
          dispatched: element.dispatchEvent(event),
          defaultPrevented: event.defaultPrevented,
          pointerY: event.clientY
        };
      }, pointerType);
    await expect(bubble).toHaveCount(0);
    expect(outcome).toMatchObject({ dispatched: false, defaultPrevented: true });
    await expect
      .poll(
        async () =>
          (await page.getByRole('menu', { name: 'Quote', exact: true }).boundingBox())?.y ?? -1
      )
      .toBeGreaterThanOrEqual(Math.floor(outcome.pointerY));
    expect(await page.evaluate(() => window.getSelection()!.toString())).toBe(
      'Select this reply excerpt.'
    );
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
    expect(await result(page, 'references')).toMatchObject([
      { source: 'assistant', text: 'Select this reply excerpt.' }
    ]);
  });
}

for (const nativeAction of ['link', 'noncancelable', 'outside', 'empty']) {
  test(`a native ${nativeAction} context menu dismisses the previous quote menu`, async ({
    page
  }) => {
    await selectReply(page);
    await rightClickSelection(page);
    const menu = page.getByRole('menu', { name: 'Quote', exact: true });
    await expect(menu.getByRole('menuitem', { name: 'Quote', exact: true })).toBeVisible();
    const target = page.locator(
      nativeAction === 'link'
        ? '[data-quote-message-id] a'
        : nativeAction === 'outside'
          ? '#send'
          : '[data-quote-message-id] p:first-child'
    );
    if (nativeAction === 'outside') {
      await page.evaluate(() => {
        document.documentElement.dataset.contextMenuPrevented = 'not-fired';
        document.addEventListener(
          'contextmenu',
          (event) => {
            document.documentElement.dataset.contextMenuPrevented = String(event.defaultPrevented);
          },
          { once: true }
        );
      });
      await target.click({ button: 'right' });
      expect(await page.locator('html').getAttribute('data-context-menu-prevented')).toBe('false');
    } else {
      const native = await target.evaluate((element, nativeAction) => {
        if (nativeAction === 'empty') window.getSelection()!.removeAllRanges();
        return element.dispatchEvent(
          new PointerEvent('contextmenu', {
            bubbles: true,
            cancelable: nativeAction !== 'noncancelable',
            pointerType: 'mouse'
          })
        );
      }, nativeAction);
      expect(native).toBe(true);
    }
    await expect(menu).toBeHidden();
    await expect(page.getByRole('group', { name: 'Quote', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      nativeAction === 'empty' ? '' : 'Select this reply excerpt.'
    );
  });
}

test('an explicit context menu refreshes the selection while the previous menu has focus', async ({
  page
}) => {
  await selectReply(page);
  await rightClickSelection(page);
  await page.getByRole('menuitem', { name: 'Copy', exact: true }).focus();
  const native = await page
    .locator('[data-quote-message-id] p')
    .first()
    .evaluate((element) => {
      const range = document.createRange();
      range.setStart(element.firstChild!, 0);
      range.setEnd(element.firstChild!, 6);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const rect = range.getBoundingClientRect();
      return element.dispatchEvent(
        new PointerEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse',
          clientX: rect.left + 1,
          clientY: rect.top + 1
        })
      );
    });
  expect(native).toBe(false);
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  expect(await result(page, 'references')).toMatchObject([{ source: 'assistant', text: 'Select' }]);
});

test('a long draft quote stays compact while preserving its full snapshot', async ({
  page
}, testInfo) => {
  const text = '引用内容😀需要保持完整，仅摘要应该限制长度。'.repeat(8);
  await page.evaluate(
    (text) =>
      (
        window as unknown as { quoteFixture: { replaceReply(text: string): void } }
      ).quoteFixture.replaceReply(text),
    text
  );
  await selectReply(page);
  await page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button').click();
  const tag = page.locator('.composer-quote-tag');
  const summary = await tag.locator('.quote-tag-preview span').textContent();
  expect(Array.from(summary!)).toHaveLength(32);
  expect(summary).toBe(`${Array.from(text).slice(0, 31).join('')}…`);
  const rootFontSize = await page.evaluate(() =>
    parseFloat(getComputedStyle(document.documentElement).fontSize)
  );
  expect((await tag.boundingBox())!.width).toBeLessThanOrEqual(18 * rootFontSize + 1 / 64);
  const tagBounds = (await tag.boundingBox())!;
  const removeBounds = (await tag.locator('.quote-tag-remove').boundingBox())!;
  expect(removeBounds.x + removeBounds.width).toBeLessThanOrEqual(tagBounds.x + tagBounds.width);
  await tag.locator('.quote-tag-preview').click();
  const region = page.getByRole('region', { name: 'Quote', exact: true });
  await expect(region).toBeVisible();
  await expect(page.locator('.mar-ui-popover').filter({ has: region })).toHaveCSS('opacity', '1');
  await region.hover();
  await expect(region).toContainText(text);
  expect(await result(page, 'references')).toMatchObject([{ text }]);
  await page.screenshot({
    path: testInfo.outputPath('compact-quote-tag.png'),
    animations: 'disabled'
  });
});

for (const theme of ['daylight', 'dark']) {
  test(`quote removal preserves its brand foreground in ${theme}`, async ({ page }) => {
    await page.goto(`${fixture.url}composer-quotes.html?theme=${theme}`);
    if (theme === 'daylight') await expect(page.locator('html')).not.toHaveClass(/dark/u);
    else await expect(page.locator('html')).toHaveClass(/dark/u);
    await selectReply(page);
    await page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button').click();
    const tag = page.locator('.composer-quote-tag');
    const remove = tag.locator('.quote-tag-remove');
    const brand = await tag.evaluate((element) => getComputedStyle(element).color);
    await expect(remove).toHaveCSS('color', brand);
    await remove.hover();
    await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(remove).toHaveCSS('color', brand);
    await remove.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(remove).toBeFocused();
    await expect(remove).toHaveCSS('outline-width', '2px');
    await page.mouse.move(1, 1);
    await expect(remove).toHaveCSS('color', brand);
    await remove.hover();
    await page.mouse.down();
    await expect(remove).toHaveCSS('color', brand);
    await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.mouse.move(1, 1);
    await page.mouse.up();
    await remove.press('Enter');
    await expect(tag).toHaveCount(0);
    expect(await result(page, 'references')).toEqual([]);
  });
}

test('the Chat context menu stays available for a scrolled multiline selection', async ({
  page
}, testInfo) => {
  const text = 'A selected reply line with enough content to wrap naturally. '.repeat(105);
  await page.evaluate(
    (text) =>
      (
        window as unknown as { quoteFixture: { replaceReply(text: string): void } }
      ).quoteFixture.replaceReply(text),
    text
  );
  await selectReply(page);
  const bubble = page.getByRole('group', { name: 'Quote', exact: true });
  await expect(bubble).toBeVisible();
  expect(
    await page.locator('main').evaluate((el) => el.scrollHeight - el.clientHeight)
  ).toBeGreaterThan(300);
  await page.locator('main').evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        element.addEventListener('scroll', () => resolve(), { once: true });
        element.scrollTop = 300;
      })
  );
  await expect(bubble).toHaveCount(0);
  const point = await page.evaluate(() => {
    const viewport = document.querySelector('main')!.getBoundingClientRect();
    const rect = [...window.getSelection()!.getRangeAt(0).getClientRects()].find(
      (rect) => rect.top > viewport.top + 20 && rect.bottom < viewport.bottom - 20
    )!;
    return { x: rect.left + 8, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
  expect(await page.locator('main').evaluate((element) => element.scrollTop)).toBe(300);
  await page.screenshot({
    path: testInfo.outputPath('scrolled-chat-menu.png'),
    animations: 'disabled'
  });
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  expect(await result(page, 'references')).toMatchObject([{ text: text.trimEnd() }]);
});

test('file menu quotes the model text and closes the source window without changing the opinion', async ({
  page
}) => {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  const editor = page.locator('.cm-content');
  await expect(editor).toBeVisible();
  await editor.click();
  await editor.press('Control+a');
  await editor.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(0);
  await editor.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
  await expect(page.locator('textarea.composer-input')).toHaveValue('Keep my opinion unchanged.');
  expect(await result(page, 'references')).toMatchObject([
    {
      source: 'file',
      startLine: 1,
      endLine: 3,
      text: 'const first = 1;\nconst second = 2;\nreturn first + second;'
    }
  ]);
});

test('Diff select all does not quote implicitly and preserves new and old line numbers', async ({
  page
}) => {
  await page.getByRole('button', { name: 'Diff', exact: true }).click();
  const pane = page.locator('.unified-history-diff');
  await pane.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(0);
  await pane.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  await expect(page.locator('#failure')).toBeEmpty();
  await expect(pane).toHaveCount(0);
  await expect(page.locator('.composer-file-reference-state')).toHaveCount(1);
  expect(await result(page, 'references')).toMatchObject([
    {
      source: 'diff',
      origin: 'HISTORY',
      revision: 'abc123',
      side: 'mixed',
      startLine: 2,
      endLine: 3,
      oldStartLine: 2,
      oldEndLine: 3
    }
  ]);
  const references = JSON.stringify(await result(page, 'references'));
  expect(references).toContain('-old value');
  expect(references).toContain('+new value');
  expect(references).not.toContain('Select all');
});

test('quoting closes the entire source window when multiple tabs are open', async ({ page }) => {
  await page.evaluate(() =>
    (
      window as unknown as { quoteFixture: { setSurface(value: string): void } }
    ).quoteFixture.setSurface('file-multiple')
  );
  await expect(page.getByRole('tab')).toHaveCount(2);
  const editor = page.locator('.cm-content');
  await editor.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
  await editor.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
  expect(await result(page, 'references')).toMatchObject([{ source: 'file' }]);
});

for (const source of ['File', 'Diff'] as const) {
  for (const invalidation of ['changeTarget', 'lock'] as const) {
    test(`${source} quote keeps its window open after ${invalidation}`, async ({ page }) => {
      await page.getByRole('button', { name: source, exact: true }).click();
      const body = page.locator(source === 'File' ? '.cm-content' : '.unified-history-diff');
      await body.click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
      await body.click({ button: 'right' });
      await action(page, invalidation);
      const quoteItem = page.getByRole('menuitem', { name: 'Quote', exact: true });
      if (invalidation === 'lock') {
        await expect(quoteItem).toBeDisabled();
        await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeEnabled();
      } else {
        await expect(quoteItem).toBeEnabled();
        await quoteItem.click();
      }
      await expect(body).toBeVisible();
      expect(await result(page, 'references')).toEqual([]);
    });
  }
}

test('an oversized file quote leaves the source and opinion unchanged', async ({ page }) => {
  await page.evaluate(() =>
    (
      window as unknown as { quoteFixture: { replaceFile(text: string): void } }
    ).quoteFixture.replaceFile('x'.repeat(8001))
  );
  await page.getByRole('button', { name: 'File', exact: true }).click();
  const editor = page.locator('.cm-content');
  await rightClickFileBody(editor);
  const scroller = page.locator('.cm-scroller');
  const scrollLeft = await scroller.evaluate((element) => element.scrollLeft);
  await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
  await rightClickFileBody(editor);
  const quoteItem = page.getByRole('menuitem', { name: 'Quote', exact: true });
  await expect(quoteItem).toBeEnabled();
  await quoteItem.click();
  await expect(page.locator('#failure')).toHaveText('Quote rejected');
  expect(await scroller.evaluate((element) => element.scrollLeft)).toBe(scrollLeft);
  await expect(editor).toBeVisible();
  expect(await result(page, 'references')).toEqual([]);
  await expect(page.locator('textarea.composer-input')).toHaveValue('Keep my opinion unchanged.');
});

test('a successful quote respects the unsaved-file close guard', async ({ page }) => {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const editor = page.locator('.cm-content');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await editor.click();
  await editor.press('Control+a');
  await editor.pressSequentially('Unsaved source text');
  await editor.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select all', exact: true }).click();
  await editor.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Unsaved changes', exact: true });
  await expect(confirmation).toBeVisible();
  expect(await result(page, 'references')).toMatchObject([
    { source: 'file', text: 'Unsaved source text', unsaved: true }
  ]);
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(editor).toHaveText('Unsaved source text');
  await expect(page.locator('.workspace-file-tabs')).toBeVisible();
});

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

test('the mobile file context menu preserves selection until quoting closes the source window', async ({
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
  await expect(editor).toHaveCount(0);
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
    await expect(pane).toHaveCount(0);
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
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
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
  await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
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
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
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
    await expect(page.getByRole('menuitem', { name: 'Select all', exact: true })).toHaveCount(0);

    expect(await dispatchTouchContextMenu(line)).toBe(true);
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).tap();
    await expect.poll(copied).toBe(content);

    expect(await dispatchTouchContextMenu(line)).toBe(true);
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).tap();
    expect(await result(page, 'references')).toMatchObject([{ source: 'file', text: content }]);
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
