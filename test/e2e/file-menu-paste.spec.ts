import { expect, test, type Locator, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

test.use({ locale: 'en-US' });

const source = 'const a = 1;';
const pasted = ' // pasted';
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;

test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/composer-quotes.html');
});

test.afterAll(async () => {
  await fixture?.close();
});

async function prepareFile(page: Page) {
  await page.addInitScript((pasted) => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {},
        readText: () => {
          const { promise, resolve } = Promise.withResolvers<string>();
          window.addEventListener('paste-fixture-resolve', () => resolve(pasted), {
            once: true
          });
          document.documentElement.dataset.pasteFixtureReading = 'true';
          return promise;
        }
      }
    });
  }, pasted);
  await page.goto(`${fixture.url}composer-quotes.html`);
  await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible();
}

async function openFile(page: Page, path: string, text = source, edit = true) {
  await page.evaluate(
    ({ path, source }) => {
      const fixture = (
        window as unknown as {
          quoteFixture: {
            setFileSource(path: string, text: string): void;
            setSurface(surface: string): void;
          };
        }
      ).quoteFixture;
      fixture.setFileSource(path, source);
      fixture.setSurface('file');
    },
    { path, source: text }
  );
  const editor = page.locator('.cm-content');
  await expect(editor.locator('.cm-line')).toHaveText(text.split('\n'));
  if (edit && (await editor.getAttribute('contenteditable')) !== 'true')
    await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  await expect(editor).toHaveAttribute('contenteditable', String(edit));
  return editor;
}

async function openPasteMenu(page: Page, editor: Locator) {
  await editor.focus();
  await editor.press('End');
  const line = (await editor.locator('.cm-line').first().boundingBox())!;
  await page.mouse.click(line.x + 13, line.y + line.height / 2, { button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Paste', exact: true })).toBeEnabled();
}

async function startPaste(page: Page) {
  await page.getByRole('menuitem', { name: 'Paste', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-paste-fixture-reading', 'true');
}

async function releaseClipboard(page: Page) {
  await page.evaluate(async () => {
    window.dispatchEvent(new Event('paste-fixture-resolve'));
    // Let the command resolve and its editor transaction render before asserting no change.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

for (const { entry, edit } of [
  { entry: 'right-click', edit: true },
  { entry: 'Shift+F10', edit: true },
  { entry: 'right-click', edit: false }
] as const) {
  test(`File menu leaves multiple selections to the ${edit ? 'editable' : 'read-only'} editor on ${entry}`, async ({
    page
  }) => {
    await prepareFile(page);
    const editor = await openFile(page, 'src/plain.txt', 'token one\ntoken two', edit);
    await editor.press('Control+Home');
    await page.keyboard.press('Control+d');
    await page.keyboard.press('Control+d');
    const highlights = page.locator('.cm-selectionBackground');
    await expect(highlights).toHaveCount(2);

    // Observe cancellation after the preview's handlers without opening a simulated native menu.
    await editor.evaluate((element, entry) => {
      const record = (event: Event) => {
        const marker = event.type === 'pointerdown' ? 'secondaryPress' : 'menuRequest';
        setTimeout(() => {
          (element as HTMLElement).dataset[marker] = String(event.defaultPrevented);
        }, 0);
      };
      const document = element.ownerDocument;
      if (entry === 'right-click') {
        document.addEventListener('pointerdown', record, { capture: true, once: true });
        document.addEventListener('contextmenu', record, { capture: true, once: true });
      } else {
        document.addEventListener(
          'keydown',
          (event) => {
            if (event.key === 'F10') record(event);
          },
          { capture: true }
        );
      }
    }, entry);

    if (entry === 'right-click') {
      await editor
        .locator('.cm-line')
        .last()
        .click({ button: 'right', position: { x: 8, y: 8 } });
    } else {
      await page.keyboard.press('Shift+F10');
    }
    await expect(editor).toHaveAttribute('data-menu-request', 'false');
    await expect(highlights).toHaveCount(2);
    if (entry === 'right-click')
      await expect(editor).toHaveAttribute('data-secondary-press', 'true');
    await expect(page.getByRole('menuitem', { name: 'Paste', exact: true })).toHaveCount(0);

    // Exercise the editor's clipboard handlers without depending on system clipboard permissions.
    const copied = await editor.evaluate((element) => {
      const event = new ClipboardEvent('copy', {
        clipboardData: new DataTransfer(),
        bubbles: true,
        cancelable: true
      });
      element.dispatchEvent(event);
      return event.clipboardData?.getData('text/plain');
    });
    expect(copied).toBe('token\ntoken');
    if (!edit) return;
    await editor.evaluate((element) => {
      const event = new ClipboardEvent('paste', {
        clipboardData: new DataTransfer(),
        bubbles: true,
        cancelable: true
      });
      event.clipboardData!.setData('text/plain', 'X\nY');
      element.dispatchEvent(event);
    });
    const lines = editor.locator('.cm-line');
    await expect(lines).toHaveText(['X one', 'Y two']);
    await editor.press('Control+z');
    await expect(lines).toHaveText(['token one', 'token two']);
  });
}

test('File menu pastes at its original caret when syntax highlighting loads during clipboard read', async ({
  page
}, testInfo) => {
  await prepareFile(page);
  await openFile(page, 'src/plain.txt');
  const languageRequested = Promise.withResolvers<void>();
  const releaseLanguage = Promise.withResolvers<void>();
  let languageHeld = false;
  // Switching from plain text to TypeScript requests a lazy, Vite-optimized language chunk.
  await page.route(/\/deps\/dist-[^/]+\.js(?:\?|$)/u, async (route) => {
    if (!languageHeld) {
      languageHeld = true;
      languageRequested.resolve();
      await releaseLanguage.promise;
    }
    await route.continue();
  });
  try {
    const editor = await openFile(page, 'src/highlight.ts');
    await languageRequested.promise;
    const highlightedKeyword = editor.locator('.cm-line span').first();
    await expect(highlightedKeyword).toHaveCount(0);
    await openPasteMenu(page, editor);
    if (testInfo.project.name === 'chromium')
      await page.screenshot({
        path: testInfo.outputPath('editable-file-context-menu.png'),
        animations: 'disabled'
      });
    await startPaste(page);
    releaseLanguage.resolve();
    await expect(highlightedKeyword).toHaveText('const');
    await expect(editor).toHaveText(source);
    await releaseClipboard(page);
    await expect(editor).toHaveText(source + pasted);
    await editor.press('Control+z');
    await expect(editor).toHaveText(source);
  } finally {
    releaseLanguage.resolve();
  }
});

for (const change of ['caret moves away and back', 'edit is undone'] as const) {
  test(`File menu discards a pending Paste when the ${change}`, async ({ page }) => {
    await prepareFile(page);
    const editor = await openFile(page, 'src/plain.txt');
    await openPasteMenu(page, editor);
    await startPaste(page);
    if (change === 'caret moves away and back') {
      await editor.press('ArrowLeft');
      await editor.press('ArrowRight');
    } else {
      await editor.focus();
      await page.keyboard.type('Z');
      await expect(editor).toHaveText(`${source}Z`);
      await editor.press('Control+z');
    }
    await expect(editor).toHaveText(source);
    await releaseClipboard(page);
    await expect(editor).toHaveText(source);
  });
}
