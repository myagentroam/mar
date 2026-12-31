import {
  fixture,
  selectReply,
  rightClickSelection,
  rightClickFileBody,
  result,
  action
} from './support/composer-quotes-fixture.js';
import { expect, test, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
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
  const note = await bubble.getByRole('textbox').boundingBox();
  expect(note!.width).toBeGreaterThan(80);
  expect(bubbleWidth - buttonWidth - note!.width).toBeLessThan(20);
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
  const selectedText = await page.evaluate(() => window.getSelection()!.toString());
  expect(selectedText).toContain('reply excerpt');
  await page.mouse.up();
  await expect(bubble.getByRole('textbox')).toBeFocused();
  const copy = () =>
    bubble.getByRole('textbox').evaluate((el) => {
      const clipboardData = new DataTransfer();
      el.dispatchEvent(
        new ClipboardEvent('copy', { clipboardData, cancelable: true, bubbles: true })
      );
      return clipboardData.getData('text/plain');
    });
  expect(await copy()).toBe(selectedText);
  await page.keyboard.type('Review');
  expect(await copy()).toBe('');
  await bubble.getByRole('button').click();
  expect(await result(page, 'references')).toMatchObject([{ text: selectedText, note: 'Review' }]);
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
    await expect(
      page.getByRole('group', { name: 'Quote', exact: true }).getByRole('textbox')
    ).toBeFocused();
    await reply.click({ button: 'right', position: { x: 20, y: 8 } });
    const text = await page.evaluate(() => window.getSelection()!.toString());
    expect(text.trim()).toBe(await reply.textContent());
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
test('a quote preview stays open across the hover gap without a click', async ({ page }) => {
  await selectReply(page);
  await page.getByRole('group', { name: 'Quote', exact: true }).getByRole('button').click();
  const preview = page.locator('.quote-tag-preview');
  await preview.hover();
  await expect(preview).not.toBeFocused();
  const region = page.getByRole('region', { name: 'Quote', exact: true });
  const popup = page.locator('.mar-ui-popover').filter({ has: region });
  await expect(popup).toHaveCSS('opacity', '1');
  const anchor = (await preview.boundingBox())!;
  const panel = (await popup.boundingBox())!;
  // Move through the actual gap rather than teleporting directly to the action.
  const gap = anchor.y - (panel.y + panel.height);
  expect(gap).toBeGreaterThan(0);
  await page.mouse.move(anchor.x + anchor.width / 2, anchor.y - gap / 2);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  const locate = region.getByRole('button', { name: 'Locate source' });
  await locate.hover({ timeout: 2000 });
  await expect(locate).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.mouse.move(1, 1);
  await expect(region).toBeHidden();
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
  const number = tag.locator('.quote-tag-number');
  await expect(number).toHaveText('1');
  await expect(number).toHaveCSS('font-weight', '400');
  const badge = (await number.boundingBox())!;
  expect(badge.width).toBeCloseTo(badge.height, 1);
  const summary = await tag.locator('.quote-tag-summary').textContent();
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
    const preview = tag.locator('.quote-tag-preview');
    await page.mouse.move(1, 1);
    const resting = await tag.evaluate((element) => getComputedStyle(element).backgroundColor);
    await preview.hover();
    await expect(tag).not.toHaveCSS('background-color', resting);
    const hovered = await tag.evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect(preview).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const brand = await tag.evaluate((element) => getComputedStyle(element).color);
    await expect(remove).toHaveCSS('color', brand);
    await remove.hover();
    await expect(tag).toHaveCSS('background-color', hovered);
    await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(remove).toHaveCSS('color', brand);
    await remove.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(remove).toBeFocused();
    await expect(remove).toHaveCSS('outline-width', '2px');
    await page.mouse.move(1, 1);
    await expect(tag).toHaveCSS('background-color', resting);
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
test('file menu quotes the model text and retains the source window without changing the opinion', async ({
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
  await expect(editor).toBeVisible();
  await expect(page.locator('.quote-pin')).toBeVisible();
  await page.locator('.workspace-file-window-close').click();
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
  await expect(pane).toBeVisible();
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
  await expect(page.locator('.quote-pin')).toBeVisible();
});
test('quoting keeps the entire source window when multiple tabs are open', async ({ page }) => {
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
  await expect(page.getByRole('tab')).toHaveCount(2);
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
  await expect(confirmation).toHaveCount(0);
  await page.locator('.workspace-file-window-close').click();
  await expect(confirmation).toBeVisible();
  expect(await result(page, 'references')).toMatchObject([
    { source: 'file', text: 'Unsaved source text', unsaved: true }
  ]);
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(editor).toHaveText('Unsaved source text');
  await expect(page.locator('.workspace-file-tabs')).toBeVisible();
});
test('reply notes survive editing and follow the snapshot into history', async ({ page }) => {
  await selectReply(page);
  const field = page.getByRole('textbox', { name: 'Note', exact: true });
  await field.fill('Check the conclusion.');
  await field.press('Shift+Enter');
  await field.evaluate((el) =>
    el.closest('.mar-ui-popup__content')!.dispatchEvent(new Event('scroll'))
  );
  await field.press('A');
  await field.press('Enter');
  const pin = page.locator('.quote-pin');
  await expect(pin).toBeVisible();
  const preview = page.locator('.quote-tag-preview');
  await expect(preview).toBeVisible();
  await expect(preview.locator('[data-mar-icon="edit"]')).toHaveCount(0);
  await preview.click();
  await expect(page.locator('.quote-tag-content .quote-excerpt-note')).toContainText(
    'Check the conclusion.'
  );
  await page.getByRole('button', { name: 'Locate source' }).click();
  await expect(field).toHaveValue('Check the conclusion.\nA');
  await expect(field).toBeFocused();
  await expect(page.locator('.quote-detail .quote-excerpt')).toHaveCount(0);
  await field.fill('Discard this');
  await page.locator('.quote-detail').getByRole('button', { name: 'Cancel' }).click();
  await expect(field).toHaveCount(0);
  await pin.click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('Check the conclusion.\nA');
  await field.fill('Keep this statement.');
  await page.locator('.quote-detail').getByRole('button', { name: 'Save', exact: true }).click();
  await expect
    .poll(() => result(page, 'references'))
    .toMatchObject([{ note: 'Keep this statement.', text: 'Select this reply excerpt.' }]);
  await page.locator('#send').click();
  await expect(pin).toHaveCount(0);
  await expect(page.locator('.quote-excerpt-note:visible')).toContainText('Keep this statement.');
});
test('file notes restore after closing, relocate uniquely and disappear on removal', async ({
  page
}) => {
  const open = page.getByRole('button', { name: 'File', exact: true });
  await open.click();
  const editor = page.locator('.cm-content');
  await editor.click();
  await editor.press('Control+Home');
  await editor.press('Shift+End');
  const field = page.getByRole('textbox', { name: 'Note', exact: true });
  await field.fill('Review the first line.');
  await field.press('Enter');
  const pin = page.locator('.quote-pin');
  await expect(pin).toBeVisible();
  await page.locator('.workspace-file-window-close').click();
  await page.reload();
  await open.click();
  await expect(pin).toBeVisible();
  const original = (await pin.boundingBox())!.y;
  await page.locator('.workspace-file-window-close').click();
  await page.evaluate(() =>
    (
      window as unknown as { quoteFixture: { replaceFile(text: string): void } }
    ).quoteFixture.replaceFile('added\nconst first = 1;\nsecond')
  );
  await open.click();
  await expect(pin).toBeVisible();
  await expect.poll(async () => (await pin.boundingBox())?.y).toBeGreaterThan(original + 8);
  await pin.click();
  await expect(field).toHaveValue('Review the first line.');
  await page.locator('.quote-detail').getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(pin).toHaveCount(0);
  expect(await result(page, 'references')).toEqual([]);
});

test('nearby draft quotes share a marker but keep distinct notes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const note = page.getByRole('textbox', { name: 'Note', exact: true });
  for (const text of ['First note', 'Second note']) {
    await page
      .locator('[data-quote-message-id] p')
      .first()
      .evaluate(
        (p, start) => {
          const range = new Range();
          range.setStart(p.firstChild!, start);
          range.setEnd(p.firstChild!, start + 6);
          const selection = getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
        },
        text === 'First note' ? 0 : 7
      );
    await note.fill(text);
    await note.press('Enter');
    await page.locator('textarea.composer-input').click();
  }
  const pin = page.locator('.quote-pin');
  await expect(pin).toHaveCount(1);
  await pin.click();
  await page.locator('.quote-detail').getByRole('button', { name: 'Quote 2' }).click();
  await expect(note).toHaveValue('Second note');
  await page.locator('.quote-detail').getByRole('button', { name: 'Remove' }).click();
  expect(await result(page, 'references')).toMatchObject([{ note: 'First note' }]);
});
test('Diff note uses the selected side after switching focus and reopening', async ({ page }) => {
  const open = page.getByRole('button', { name: 'Diff', exact: true });
  await open.click();
  await page
    .locator('.unified-history-diff code > span')
    .filter({ hasText: '+new value' })
    .evaluate((row) => {
      const r = new Range();
      r.selectNodeContents(row);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(r);
    });
  const note = page.getByRole('textbox', { name: 'Note', exact: true });
  await note.fill('Only the new side');
  await note.press('Enter');
  await expect(page.locator('.quote-pin')).toBeVisible();
  await page.locator('.workspace-file-window-close').click();
  await open.click();
  await page.locator('.quote-pin').click();
  await expect(note).toHaveValue('Only the new side');
  expect(await result(page, 'references')).toMatchObject([
    { text: '+new value', side: 'new', note: 'Only the new side' }
  ]);
});

test('a note ignores the IME confirmation key even after compositionend', async ({ page }) => {
  await selectReply(page);
  const field = page.getByRole('textbox', { name: 'Note', exact: true });
  await field.fill('输入中');
  await field.evaluate((el) =>
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })
    )
  );
  expect(await result(page, 'references')).toEqual([]);
  await field.press('Enter');
  await expect(page.locator('.quote-pin')).toBeVisible();
});
for (const edit of [false, true])
  test(`Escape cancels a ${edit ? 'saved' : 'new'} note without closing the file window`, async ({
    page
  }) => {
    await page.getByRole('button', { name: 'File', exact: true }).click();
    const editor = page.locator('.cm-content');
    await editor.click();
    await editor.press('Control+Home');
    await editor.press('Shift+End');
    const field = page.getByRole('textbox', { name: 'Note', exact: true });
    if (edit) {
      await field.fill('Original');
      await field.press('Enter');
      await page.locator('.quote-pin').click();
    }
    await field.fill('Incomplete');
    await field.press('Escape');
    await expect(field).toHaveCount(0);
    await expect(editor).toBeVisible();
    await expect(page.locator('.workspace-file-window-close')).toBeVisible();
    expect(await result(page, 'references')).toMatchObject(edit ? [{ note: 'Original' }] : []);
    await editor.click();
    await editor.press('Escape');
    await expect(editor).toHaveCount(0);
  });
test('a file note cannot outlive its captured draft target', async ({ page }) => {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  const editor = page.locator('.cm-content');
  await editor.click();
  await editor.press('Control+Home');
  await editor.press('Shift+End');
  const field = page.getByRole('textbox', { name: 'Note', exact: true });
  await field.fill('Do not retarget');
  await action(page, 'changeTarget');
  await expect(field).toHaveCount(0);
  expect(await result(page, 'references')).toEqual([]);
});
test('a locked draft no longer offers edits on an open marker', async ({ page }) => {
  await selectReply(page);
  const field = page.getByRole('textbox', { name: 'Note', exact: true });
  await field.fill('Original');
  await field.press('Enter');
  await page.locator('.quote-pin').click();
  await field.fill('Cannot save');
  await action(page, 'lock');
  await expect(field).toHaveCount(0);
  await expect(page.locator('.quote-detail').getByRole('button', { name: 'Remove' })).toHaveCount(
    0
  );
  await expect(page.locator('.quote-detail .readonly-note')).toContainText('Original');
  expect(await result(page, 'references')).toMatchObject([{ note: 'Original' }]);
});

for (const target of ['across cells', 'across rows', 'literal code tab', 'matching code block']) {
  test(`reply separator: ${target}`, async ({ page }) => {
    const code = target === 'literal code tab';
    const markdown = code
      ? '```text\nleft\tright\n```'
      : '| A | B |\n|---|---|\n| 🧭left | **right** |\n| lower | last |';
    const render = (text: string) =>
      page.evaluate(
        (value) =>
          (
            window as unknown as { quoteFixture: { replaceReply(text: string): void } }
          ).quoteFixture.replaceReply(value),
        text
      );
    await render(
      target === 'matching code block'
        ? markdown + '\n\n```text\nleft\tright\n```'
        : code
          ? markdown
          : markdown + '\n\n' + markdown
    );
    const body = page.locator('[data-quote-message-id]');
    const cells = body.locator(code ? 'pre code' : 'tbody td');
    await expect(cells.first()).toContainText('left');
    const { snapshot, originalRange } = await cells.evaluateAll((elements, target) => {
      const text = (el: Element) => document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
      const range = document.createRange();
      range.setStart(text(elements[0]!), target === 'literal code tab' ? 0 : 2);
      const end = target === 'across rows' ? 3 : target === 'literal code tab' ? 0 : 1;
      range.setEnd(text(elements[end]!), end === 3 ? 4 : end === 1 ? 5 : 10);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return { snapshot: selection.toString(), originalRange: range.toString() };
    }, target);
    expect(snapshot).toContain('left\tright');
    const field = page.getByRole('textbox', { name: 'Note', exact: true });
    await field.fill('Check the separators');
    await field.press('Enter');
    await expect
      .poll(() => result(page, 'references'))
      .toMatchObject([{ text: snapshot, note: 'Check the separators' }]);
    const pin = page.locator('.quote-pin');
    await expect(pin).toBeVisible();
    if (target === 'matching code block') {
      await pin.hover();
      await expect
        .poll(() =>
          page.evaluate(() =>
            Array.from(
              CSS.highlights.get('mar-quote-focus') ?? [],
              (r) => (r as Range).startContainer.parentElement?.closest('td')?.textContent
            )
          )
        )
        .toContain('🧭left');
    }
    await render('Moved 🧭\n\n' + markdown);
    await expect(body).toContainText('Moved');
    await expect(pin).toBeVisible();
    await page.locator('.quote-tag-preview').click();
    await page.getByRole('button', { name: 'Locate source' }).click();
    await expect(field).toHaveValue('Check the separators');
    if (await page.evaluate(() => !!CSS.highlights)) {
      await expect
        .poll(() =>
          page.evaluate(() =>
            Array.from(CSS.highlights.get('mar-quote-focus') ?? [], (r) => r.toString())
          )
        )
        .toContain(originalRange);
    }
    await page.keyboard.press('Escape');
    await render(
      code
        ? markdown.replace('\t', '')
        : 'Different prefix\n\n' +
            markdown +
            '\n\n' +
            (target === 'matching code block' ? '```text\nleft\tright\n```' : markdown)
    );
    await expect(pin).toHaveCount(0);
  });
}

async function dragQuoteSource(page: Page, surface: 'File' | 'Diff' | 'Editor') {
  await page
    .getByRole('button', { name: surface === 'Editor' ? 'File' : surface, exact: true })
    .click();
  if (surface === 'Editor')
    await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const line =
    surface !== 'Diff'
      ? page.locator('.cm-line').first()
      : page.locator('.unified-history-diff code > span').filter({ hasText: '+new value' });
  await expect(line).toBeVisible();
  const point = await line.evaluate((el) => {
    const r = new Range();
    r.selectNodeContents(el);
    const rect = r.getBoundingClientRect();
    return { x: rect.left + 1, y: rect.top + rect.height / 2, end: rect.right - 1 };
  });
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.end, point.y, { steps: 6 });
  await page.mouse.up();
  const field = page.getByRole('textbox', { name: 'Note', exact: true });
  return { field, point };
}
for (const surface of ['File', 'Diff', 'Editor'] as const)
  test(`${surface} mouse selection respects note and editing focus after release`, async ({
    page
  }) => {
    const { field } = await dragQuoteSource(page, surface);
    if (surface === 'Editor') {
      await expect(field).toBeVisible();
      await expect(page.locator('.cm-content')).toBeFocused();
      await field.click();
    }
    await expect(field).toBeFocused();
    await page.keyboard.type('Review');
    await page.keyboard.press('Enter');
    await expect
      .poll(() => result(page, 'references'))
      .toMatchObject([
        { note: 'Review', text: surface !== 'Diff' ? 'const first = 1;' : '+new value' }
      ]);
  });

for (const surface of ['File', 'Diff'] as const)
  test(`${surface} right click on the highlighted excerpt keeps Copy and Quote after note autofocus`, async ({
    page
  }) => {
    const { field, point } = await dragQuoteSource(page, surface);
    await expect(field).toBeFocused();
    await page.mouse.click((point.x + point.end) / 2, point.y, { button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeEnabled();
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).click();
    await expect
      .poll(() => result(page, 'references'))
      .toMatchObject([{ text: surface === 'File' ? 'const first = 1;' : '+new value' }]);
  });

test('Diff right click outside the highlight does not reuse the note selection', async ({
  page
}) => {
  const { field } = await dragQuoteSource(page, 'Diff');
  await expect(field).toBeFocused();
  await page
    .locator('.unified-history-diff code > span')
    .filter({ hasText: '-old value' })
    .click({ button: 'right', position: { x: 4, y: 6 } });
  await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: 'Quote', exact: true })).toBeDisabled();
});
