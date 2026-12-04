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

async function openFile(page: Page, path: string) {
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
    { path, source }
  );
  const editor = page.locator('.cm-content');
  await expect(editor).toHaveText(source);
  if ((await editor.getAttribute('contenteditable')) !== 'true')
    await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  await expect(editor).toHaveAttribute('contenteditable', 'true');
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
