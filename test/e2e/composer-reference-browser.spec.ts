import { expect, test, type Page } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startPromptCompletionViteFixture } from './support/prompt-completion-vite.js';

// @test-covers packages/web-core/src/view/composer/ComposerCommandPicker.vue
// @test-covers packages/web-core/src/view/composer/ComposerReferencePicker.vue
// @test-covers packages/web-core/src/service/composer-send-history-service.ts
// @test-covers packages/web-core/src/service/quick-prompt-service.ts

type ReferenceHarnessWindow = typeof window & {
  __referenceHarness: {
    calls: string[];
    updates: number;
    sends: number;
    messages: string[];
    aborted: number;
    pending: boolean;
  };
};

let fixture: Awaited<ReturnType<typeof startPromptCompletionViteFixture>>;
test.beforeAll(async () => {
  fixture = await startPromptCompletionViteFixture();
});
test.afterAll(async () => {
  await fixture?.close();
});

async function placeCursor(page: Page, position: number) {
  await page
    .locator('textarea.composer-input')
    .evaluate((editor: HTMLTextAreaElement, position) => {
      editor.focus();
      editor.setSelectionRange(position, position);
      editor.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }, position);
}

test('Composer pickers dismiss on focus leaving without changing the draft', async ({ page }) => {
  await page.route('**/api/composer-secrets', (route) =>
    route.fulfill({ json: [{ name: 'TEST_KEY' }] })
  );
  await page.goto(`${fixture.url}composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  const list = page.getByRole('listbox');
  const outside = page.getByTestId('send');
  for (const query of ['#review', '@alpha', '/compact', '$TEST', '#nonexistent']) {
    await editor.fill(query);
    await expect(list).toBeVisible();
    await outside.focus();
    await expect(list).toHaveCount(0);
    await expect(outside).toBeFocused();
    await expect(editor).toHaveValue(query);
  }
  await editor.fill('#review');
  const option = list.getByRole('option').first();
  await option.focus();
  await expect(option).toBeFocused();
  await outside.focus();
  await expect(list).toHaveCount(0);
  await placeCursor(page, 7);
  await option.click();
  await expect(editor).toHaveValue('Review\nchanges');
  await editor.fill('@alpha');
  await expect(list).toBeVisible();
  await page.mouse.click(10, 10);
  await expect(list).toHaveCount(0);
  await expect(editor).toHaveValue('@alpha');
});

test('Unlocking a draft with a moved caret does not reopen a picker after focus left', async ({
  page
}) => {
  await page.goto(`${fixture.url}composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  const toggle = page.getByTestId('toggle-lock');
  await editor.fill('#review draft');
  await toggle.click();
  await expect(editor).not.toBeEditable();
  await placeCursor(page, 7);
  await toggle.click();
  await expect(editor).toBeEditable();
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await placeCursor(page, 7);
  await expect(page.getByRole('option', { selected: true })).toContainText('#review');
});

test('Open Composer pickers preserve native Shift+Arrow text selection', async ({ page }) => {
  await page.goto(`${fixture.url}composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  const list = page.getByRole('listbox');
  await page.route('**/api/composer-secrets', (route) =>
    route.fulfill({ json: [{ name: 'TEST_KEY' }] })
  );
  for (const query of ['@alpha', '#review', '$TEST']) {
    const text = `First line of the draft\n${query}`;
    await editor.fill(text);
    await expect(list.getByRole('option', { selected: true })).toBeVisible();
    if (query === '@alpha') {
      const selected = await list.getByRole('option', { selected: true }).innerText();
      await page.keyboard.press('ArrowUp');
      await expect(list.getByRole('option', { selected: true })).not.toHaveText(selected);
    }
    await page.keyboard.press('Shift+ArrowUp');
    await expect
      .poll(() =>
        editor.evaluate((input: HTMLTextAreaElement) => input.selectionEnd - input.selectionStart)
      )
      .toBeGreaterThan(0);
    await expect(editor).toHaveValue(text);
    await expect(list).toHaveCount(0);
  }
  expect(
    await page.evaluate(() => (window as ReferenceHarnessWindow).__referenceHarness.sends)
  ).toBe(0);
});

test('quick prompt matches and empty results keep the correct listbox name', async ({ page }) => {
  await page.goto(`${fixture.url}composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  const listbox = page.getByRole('listbox', { name: 'Quick Prompts', exact: true });

  await editor.fill('#review');
  await placeCursor(page, '#review'.length);
  await expect(listbox.getByRole('option', { selected: true })).toContainText('#review');

  await editor.fill('#nonexistent');
  await placeCursor(page, '#nonexistent'.length);
  await expect(listbox).toBeVisible();
  await expect(listbox.getByRole('option')).toHaveCount(0);
});

test('Settings and Composer share alphabetical quick-prompt order while matches rank by relevance', async ({
  page
}) => {
  // The app's build target includes browsers without Array.prototype.toSorted().
  await page.addInitScript(() => Reflect.deleteProperty(Array.prototype, 'toSorted'));
  const phrases = ['Zulu', 'review-plan', 'review-code', 'review', 'pre-review', 'Arch'];
  await page.route('**/api/quick-prompts', (route) =>
    route.fulfill({
      json: {
        prompts: phrases.map((phrase, index) => ({
          id: phrase,
          phrase,
          prompt: `${phrase} body`,
          updatedAt: phrases.length - index
        }))
      }
    })
  );
  await page.goto(`${fixture.url}composer-reference-browser.html?quick-prompt-settings`);
  const alphabetical = ['#Arch', '#pre-review', '#review', '#review-code', '#review-plan', '#Zulu'];
  await expect(page.locator('.quick-prompts .prompt-item code')).toHaveText(alphabetical);

  const editor = page.locator('textarea.composer-input');
  const listbox = page.getByRole('listbox', { name: 'Quick Prompts', exact: true });
  await editor.fill('#');
  const candidateNames = listbox.getByRole('option').locator('.candidate-name');
  await expect(candidateNames).toHaveText(alphabetical);

  await editor.fill('#REVIEW');
  await expect(candidateNames).toHaveText([
    '#review',
    '#review-code',
    '#review-plan',
    '#pre-review'
  ]);
  await expect(listbox.getByRole('option', { selected: true })).toContainText('#review');
});

test('an unavailable Composer history step leaves reference-picker navigation unchanged', async ({
  page
}) => {
  await page.goto(`${fixture.url}composer-reference-browser.html?history=1`);
  const editor = page.locator('textarea.composer-input');
  await editor.fill('@alpha');
  const options = page.locator('.file-reference-picker [role=option]');
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');

  await editor.press('Alt+ArrowDown');
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
  await editor.press('ArrowDown');
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(editor).toHaveValue('@alpha');
});

for (const token of ['$TEST', '@alpha', '#review', '/']) {
  test(`Work history keeps ${token} literal when Alt is released first`, async ({ page }) => {
    await page.route('**/api/composer-secrets', (route) =>
      route.fulfill({ json: [{ name: 'TEST_KEY' }] })
    );
    await page.goto(`${fixture.url}composer-reference-browser.html?history=1`);
    const editor = page.locator('textarea.composer-input');
    const picker = page.getByRole('listbox');
    const sends = () =>
      page.evaluate(() => (window as ReferenceHarnessWindow).__referenceHarness.sends);
    await editor.fill(token);
    await expect(picker).toBeVisible();
    await editor.selectText();
    await expect(picker).toHaveCount(0);
    await placeCursor(page, token.length);
    await expect(picker).toBeVisible();
    await editor.press('Escape');
    await editor.press('Enter');
    expect(await sends()).toBe(1);
    await editor.fill('replace me');
    for (const key of ['ArrowUp', 'ArrowUp', 'ArrowDown']) {
      await page.keyboard.down('Alt');
      await page.keyboard.down(key);
      await page.keyboard.up('Alt');
      await page.keyboard.up(key);
      await expect(editor).toHaveValue(token);
      await expect(picker).toHaveCount(0);
    }
    await editor.press('Enter');
    expect(await sends()).toBe(2);
    await placeCursor(page, token.length);
    await expect(picker).toBeVisible();
    // A new edit resets navigation, but the recalled text can equal the draft.
    await editor.fill('');
    await editor.fill(token);
    await expect(picker).toBeVisible();
    await editor.press('Alt+ArrowDown');
    await expect(picker).toBeVisible();
    await editor.press('Alt+ArrowUp');
    await expect(editor).toHaveValue(token);
    await expect(picker).toHaveCount(0);
    await editor.press('Enter');
    expect(await sends()).toBe(3);
  });
}

test('Composer recall after reload replaces only text and never submits or restores the replaced draft', async ({
  page
}) => {
  await page.goto(`${fixture.url}composer-reference-browser.html?history=1`);
  const editor = page.locator('textarea.composer-input');
  await editor.fill('first input\non two lines');
  await editor.press('Enter');
  await editor.fill('second input');
  await editor.press('Enter');
  await expect
    .poll(() => page.evaluate(() => (window as ReferenceHarnessWindow).__referenceHarness.sends))
    .toBe(2);
  await page.reload();
  await editor.fill('#review');
  const listbox = page.getByRole('listbox', { name: 'Quick Prompts', exact: true });
  await expect(listbox).toBeVisible();
  await editor.dispatchEvent('keydown', { key: 'ArrowUp', altKey: true, isComposing: true });
  await expect(editor).toHaveValue('#review');
  await editor.press('Alt+ArrowUp');
  await expect(editor).toHaveValue('second input');
  await expect(listbox).toBeHidden();
  await editor.press('Alt+ArrowUp');
  await expect(editor).toHaveValue('first input\non two lines');
  await editor.press('Alt+ArrowDown');
  await editor.press('Alt+ArrowDown');
  await expect(editor).toHaveValue('second input');
  await editor.press('ControlOrMeta+z');
  await expect(editor).toHaveValue('second input');
  await expect(editor).toBeFocused();
  await expect(page.getByText('local-draft.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('selected.ts', { exact: true })).toBeVisible();
  await expect(page.getByText('Fixture Skill', { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => (window as ReferenceHarnessWindow).__referenceHarness.sends)
  ).toBe(0);
});

test('mixed results render once and session selection removes the trigger in one undoable edit', async ({
  page
}) => {
  page.on('pageerror', (error) => console.error('Fixture page error:', error));
  page.on('console', (message) => {
    if (message.type() === 'error') console.error('Fixture console error:', message.text());
  });
  await page.goto(`${fixture.url}/composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  await editor.fill('before @alphaSuffix after');
  await placeCursor(page, 10);
  const options = page.locator('.file-reference-picker [role=option]');
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toContainText('Alpha session');
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(options.nth(0).locator('[data-mar-icon="recent-sessions"]')).toBeVisible();
  await expect(options.nth(1)).toContainText('alpha.ts');
  const before = await page.evaluate(
    () => (window as ReferenceHarnessWindow).__referenceHarness.updates
  );
  await options.nth(0).click();
  await expect(editor).toHaveValue('before  after');
  const sessionTag = page.getByRole('button', { name: 'Remove Session reference Alpha session' });
  await expect(sessionTag).toBeVisible();
  await expect(sessionTag.locator('[data-mar-icon="recent-sessions"]')).toBeVisible();
  expect(
    await page.evaluate(() => (window as ReferenceHarnessWindow).__referenceHarness.updates)
  ).toBe(before + 1);
  await editor.press('Control+z');
  await expect(editor).toHaveValue('before @alphaSuffix after');
});

test('file insertion, quick prompt and their undo preserve surrounding text', async ({ page }) => {
  await page.goto(`${fixture.url}/composer-reference-browser.html`);
  await page.locator('html').evaluate((element) => {
    element.style.setProperty('--mar-control-bg-color-overlay', '#25364940');
  });
  const editor = page.locator('textarea.composer-input');
  await editor.fill('before @alphaSuffix after');
  await placeCursor(page, 10);
  const files = page.locator('.file-reference-picker [role=option]');
  await expect(files).toHaveCount(2);
  const reference = page.locator('.file-reference-picker');
  await expect(reference).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0.07)');
  await expect(reference).toHaveCSS('box-shadow', /0px 4px 12px/u);
  expect(
    resolvedColorToHex(
      await reference.evaluate((element) => getComputedStyle(element).backgroundColor)
    )
  ).toBe('#253649');
  await files.filter({ hasText: 'alpha.ts' }).click();
  await expect(editor).toHaveValue('before  after');
  await expect(page.locator('.composer-file-reference-state')).toContainText('alpha.ts');
  await editor.press('Control+z');
  await expect(editor).toHaveValue('before @alphaSuffix after');
  await editor.fill('before #reviewSuffix after');
  await placeCursor(page, 11);
  const commands = page.locator('.command-picker').filter({ hasText: 'review' });
  await expect(commands).toBeVisible();
  await expect(commands).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0.07)');
  await expect(commands).toHaveCSS('box-shadow', /0px 4px 12px/u);
  expect(
    resolvedColorToHex(
      await commands.evaluate((element) => getComputedStyle(element).backgroundColor)
    )
  ).toBe('#253649');
  await editor.press('Enter');
  await expect(editor).toHaveValue('before Review\nchanges after');
  await editor.press('Control+z');
  await expect(editor).toHaveValue('before #reviewSuffix after');
});

test('session-only queries need no tabs and desktop empty picker does not send', async ({
  page
}) => {
  await page.goto(`${fixture.url}/composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  await editor.fill('@al');
  await expect(page.locator('.file-reference-picker [role=option]')).toHaveCount(2);
  await expect(page.locator('.reference-filters')).toHaveCount(0);
  await editor.press('Enter');
  await expect(editor).toHaveValue('');
  await expect(
    page.getByRole('button', { name: 'Remove Session reference Alpha session' })
  ).toBeVisible();
  await editor.press('Control+z');
  await expect(editor).toHaveValue('@al');
  await editor.fill('@session al');
  await expect(page.locator('.file-reference-picker [role=option]')).toHaveCount(1);
  await editor.press('End');
  await page.keyboard.type('p');
  await expect(page.locator('.file-reference-picker [role=option]')).toHaveCount(1);
  const calls = await page.evaluate(
    () => (window as ReferenceHarnessWindow).__referenceHarness.calls as string[]
  );
  expect(calls.at(-1)).toContain('/api/agent-sessions?');
  expect(calls.at(-1)).toContain('query=alp');
  await editor.fill('@session nonexistent');
  await editor.press('Enter');
  expect(
    await page.evaluate(() => (window as ReferenceHarnessWindow).__referenceHarness.sends)
  ).toBe(0);
});

test('Composer reference limits do not claim there are no matching files or sessions', async ({
  page
}) => {
  await page.goto(`${fixture.url}/composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  const picker = page.locator('.file-reference-picker');
  const limit = picker.getByText('Results are limited. Refine your search.', { exact: true });
  const noFiles = picker.getByText('No matching paths', { exact: true });
  const noSessions = picker.getByText('No matching sessions.', { exact: true });

  await editor.fill('@limited');
  await expect(limit).toHaveCount(2);
  await expect(picker.getByRole('option')).toHaveCount(0);
  await expect(noFiles).toHaveCount(0);
  await expect(noSessions).toHaveCount(0);

  await editor.fill('@nonexistent');
  await expect(noFiles).toBeVisible();
  await expect(noSessions).toBeVisible();
  await expect(limit).toHaveCount(0);
});

test('mobile Enter remains a newline while the picker is open', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}/composer-reference-browser.html?mobile=1`);
  const editor = page.locator('textarea.composer-input');
  await editor.fill('@alpha');
  await expect(page.locator('.file-reference-picker [role=option]')).toHaveCount(2);
  await editor.press('Enter');
  await expect(editor).toHaveValue('@alpha\n');
  expect(
    await page.evaluate(() => (window as ReferenceHarnessWindow).__referenceHarness.sends)
  ).toBe(0);
});

test('an insertion cancels the old prediction and composition cannot select', async ({ page }) => {
  await page.goto(`${fixture.url}/composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  await editor.fill('@al');
  const options = page.locator('.file-reference-picker [role=option]');
  await expect(options).toHaveCount(2);
  await page.locator('[data-completion-action]').click();
  await expect
    .poll(() => page.evaluate(() => (window as ReferenceHarnessWindow).__referenceHarness.pending))
    .toBe(true);
  await editor.evaluate((element) =>
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  );
  await options.filter({ hasText: 'Alpha session' }).click();
  await expect(editor).toHaveValue('@al');
  await expect(options).toHaveCount(2);
  await editor.evaluate((element) =>
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  );
  await options.filter({ hasText: 'Alpha session' }).click();
  await expect(editor).toHaveValue('');
  await expect(
    page.getByRole('button', { name: 'Remove Session reference Alpha session' })
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as ReferenceHarnessWindow).__referenceHarness.aborted)
  ).toBe(1);
});

test('mixed reference tags serialize as XML and support click and Backspace removal', async ({
  page
}) => {
  await page.goto(`${fixture.url}/composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  await editor.fill('Compare @alpha');
  await page.getByRole('option').filter({ hasText: 'Alpha session' }).click();
  await editor.pressSequentially('@alpha');
  await page.getByRole('option').filter({ hasText: 'alpha.ts' }).click();
  await expect(editor).toHaveValue('Compare ');
  const sessionTag = page.getByRole('button', { name: 'Remove Session reference Alpha session' });
  const fileTag = page.getByRole('button', { name: 'Remove file reference alpha.ts' });
  await expect(sessionTag).toBeVisible();
  await expect(fileTag).toBeVisible();
  await editor.press('Enter');
  const messages = await page.evaluate(
    () => (window as ReferenceHarnessWindow).__referenceHarness.messages as string[]
  );
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('<mar_references>');
  expect(messages[0]).toContain(
    '<reference type="session" sessionId="other-123456" label="Alpha session" />'
  );
  expect(messages[0]).toContain('<reference type="file" path="src/alpha.ts" label="alpha.ts" />');
  expect(messages[0]).not.toContain('<mar-session:');
  await sessionTag.click();
  await expect(sessionTag).toHaveCount(0);
  await expect(fileTag).toBeVisible();
  await editor.fill('');
  await editor.press('Backspace');
  await expect(fileTag).toHaveCount(0);
  await editor.fill('@alpha');
  await page.getByRole('option').filter({ hasText: 'Alpha session' }).click();
  await expect(sessionTag).toBeVisible();
  await editor.press('Backspace');
  await expect(sessionTag).toHaveCount(0);
});

for (const [width, theme] of [
  [390, 'daylight'],
  [320, 'dark'],
  [1280, 'daylight']
] as const) {
  test(`Composer candidate popups align with the input edges (${width}px, ${theme})`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
    await page.goto(
      `${fixture.url}composer-reference-browser.html?theme=${theme}${width < 768 ? '&mobile=1' : ''}`
    );
    await page.evaluate((value) => {
      document.documentElement.classList.add('console-ui');
      document.documentElement.dataset.theme = value;
    }, theme);
    const editor = page.locator('textarea.composer-input');
    for (const [name, text] of [
      ['references', '@long'],
      ['quick-prompts', '#review'],
      ['commands', '/']
    ] as const) {
      await editor.fill(text);
      await placeCursor(page, text.length);
      const picker = page.locator('.command-picker');
      await expect(picker).toBeVisible();
      await expect
        .poll(async () =>
          resolvedColorToHex(
            await picker.evaluate((element) => getComputedStyle(element).backgroundColor)
          )
        )
        .toBe(theme === 'daylight' ? '#ffffff' : '#2b2b2b');
      await expect(picker.getByRole('option')).toHaveCount(name === 'references' ? 2 : 1);
      const row = picker.getByRole('option').first();
      const height = width < 768 ? 32 : 26;
      await expect(row.locator('.candidate-name')).toHaveCSS('font-size', '14px');
      await expect(row).toHaveCSS('min-height', `${height}px`);
      for (const option of await picker.getByRole('option').all()) {
        expect((await option.boundingBox())!.height).toBeCloseTo(height, 0);
      }
      await expect(row).toHaveCSS('padding-inline-start', '10px');
      await expect(row).toHaveCSS('border-radius', width < 768 ? '10px' : '6px');
      if (name === 'commands') await expect(row).toContainText('/compact');
      if (name === 'quick-prompts') {
        const option = picker.getByRole('option', { selected: true });
        await expect(option).toHaveCSS(
          'background-color',
          theme === 'daylight' ? 'rgb(220, 233, 255)' : 'rgb(55, 55, 55)'
        );
        await expect(option).toHaveCSS(
          'color',
          theme === 'daylight' ? 'rgb(23, 36, 58)' : 'rgb(234, 234, 234)'
        );
      }
      await expect
        .poll(async () => {
          const popup = (await picker.boundingBox())!;
          const shell = (await page.locator('.composer-shell').boundingBox())!;
          return (
            Math.abs(popup.x - shell.x) <= 1 &&
            Math.abs(popup.x + popup.width - shell.x - shell.width) <= 1
          );
        })
        .toBe(true);
      const bounds = (await picker.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(8);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 8);
      await page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });
      if (name === 'commands') {
        await editor.fill('/missing');
        await placeCursor(page, '/missing'.length);
        await expect(picker.getByRole('option')).toHaveCount(0);
        await expect(picker).toHaveText('This Agent has no available slash commands.');
      }
    }
  });
}

for (const [theme, width] of [
  ['daylight', 1280],
  ['dark', 1280],
  ['daylight', 390],
  ['dark', 390]
] as const) {
  test(`candidate groups remain readable in ${theme} at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}/composer-reference-browser.html${width < 500 ? '?mobile=1' : ''}`
    );
    await page.evaluate((theme) => {
      document.documentElement.classList.add('console-ui');
      document.documentElement.dataset.theme = theme;
    }, theme);
    await expect
      .poll(() =>
        page.evaluate(() =>
          getComputedStyle(document.documentElement)
            .getPropertyValue('--mar-control-bg-color-overlay')
            .trim()
        )
      )
      .toBe(theme === 'daylight' ? '#ffffff' : '#2b2b2b');
    await page.locator('textarea.composer-input').fill('@alpha');
    const picker = page.locator('.file-reference-picker');
    await expect(picker.locator('[role=option]')).toHaveCount(2);
    await expect(picker.locator('.reference-filters')).toHaveCount(0);
    const session = picker.locator('[role=option]').first();
    await expect(session).toContainText('Alpha session');
    await expect(session.locator('.entry-kind')).toHaveCount(0);
    const alignment = await session.evaluate((element) => {
      const parts = [
        element.querySelector('.mar-icon')!,
        element.querySelector('.candidate-name')!,
        element.querySelector('.candidate-meta')!
      ];
      const centers = parts.map((part) => {
        const box = part.getBoundingClientRect();
        return (box.top + box.bottom) / 2;
      });
      return {
        spread: Math.max(...centers) - Math.min(...centers),
        sameFont: getComputedStyle(parts[1]!).fontFamily === getComputedStyle(parts[2]!).fontFamily,
        trailingInset:
          element.getBoundingClientRect().right - parts[2]!.getBoundingClientRect().right
      };
    });
    expect(alignment.spread).toBeLessThanOrEqual(1);
    expect(alignment.sameFont).toBe(true);
    const fileTrailingInset = await picker
      .getByRole('option')
      .nth(1)
      .evaluate((option) => {
        const kind = option.querySelector('.entry-kind')!;
        return option.getBoundingClientRect().right - kind.getBoundingClientRect().right;
      });
    expect(Math.abs(alignment.trailingInset - fileTrailingInset)).toBeLessThanOrEqual(1);
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await expect
      .poll(async () =>
        resolvedColorToHex(
          await picker.evaluate((element) => getComputedStyle(element).backgroundColor)
        )
      )
      .toBe(theme === 'daylight' ? '#ffffff' : '#2b2b2b');
    expect(await picker.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    );
    await page.screenshot({
      path: testInfo.outputPath(`composer-reference-${theme}-${width}.png`)
    });
  });
}

test('long mixed candidate names stay bounded at mobile width', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}/composer-reference-browser.html?mobile=1`);
  await page.locator('textarea.composer-input').fill('@long');
  const picker = page.locator('.file-reference-picker');
  await expect(picker.locator('[role=option]')).toHaveCount(2);
  await page.evaluate(() => {
    document.documentElement.classList.add('console-ui');
    document.documentElement.dataset.theme = 'dark';
  });
  expect(await picker.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  const names = picker.locator('.candidate-name');
  expect(await names.nth(0).evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
    true
  );
  expect(await names.nth(1).evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
    true
  );
  await expect(picker.locator('.session-candidate .entry-kind')).toHaveCount(0);
  await expect(picker).not.toContainText('other-12');
  await page.screenshot({ path: testInfo.outputPath('composer-reference-mobile-long-dark.png') });
});

test('Secret scope stays beside a long name on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const name = 'A'.repeat(128);
  await page.route('**/api/composer-secrets', (route) =>
    route.fulfill({
      json: [{ name, scope: 'ORGANIZATION', shadowedTemporaryId: crypto.randomUUID() }]
    })
  );
  await page.goto(`${fixture.url}composer-reference-browser.html?mobile=1`);
  await page.locator('textarea.composer-input').fill('$A');
  const option = page.getByRole('option', { name: `${name} Organization`, exact: true });
  await expect(option).toBeVisible();
  const label = option.locator('.candidate-meta');
  await expect(label).toBeInViewport({ ratio: 1 });
  expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const title = await option.locator('.candidate-name').boundingBox();
  const scope = await label.boundingBox();
  expect(scope!.x).toBeGreaterThanOrEqual(title!.x + title!.width);
  await expect(
    page.getByRole('button', { name: `Delete inactive temporary secret ${name}` })
  ).toBeInViewport({ ratio: 1 });
});

test('Composer creates and recalls secrets without putting values into messages', async ({
  page
}) => {
  const option = {
    name: 'TMPKEY_0123456789abcdef',
    temporaryId: crypto.randomUUID(),
    expiresAt: Date.now() + 86400000
  };
  let created = false;
  let shadowed = false;
  await page.route('**/api/composer-secrets', async (route) => {
    const body = JSON.parse(route.request().postData()!);
    expect(body.target).toEqual({ nodeId: 'node', workspaceId: 'workspace' });
    if (body.remove) {
      expect(body.remove).toBe(option.temporaryId);
      created = false;
      shadowed = false;
      return route.fulfill({ json: { removed: true } });
    }
    if (body.create) {
      expect(body.create).toEqual({ name: '', value: 'fixture-only' });
      created = true;
      return route.fulfill({ json: option });
    }
    await route.fulfill({
      json: [
        ...(created ? [option] : []),
        ...Array.from({ length: 12 }, (_, i) => ({
          name: 'EXTRA_' + i,
          scope: ['PERSONAL', 'NODE', 'ORGANIZATION'][i]
        })),
        {
          name: 'TEST_API_KEY',
          scope: 'WORKSPACE',
          ...(shadowed ? { shadowedTemporaryId: option.temporaryId } : {})
        }
      ]
    });
  });
  await page.goto(`${fixture.url}composer-reference-browser.html`);
  const editor = page.locator('textarea.composer-input');
  await editor.fill('Use $');
  await expect(page.getByRole('option', { name: 'TEST_API_KEY' })).toBeVisible();
  const source = page.getByRole('option', { name: 'TEST_API_KEY' }).locator('.candidate-meta');
  await expect(source).toHaveText('Workspace');
  await expect(
    page.getByRole('option', { name: 'TEST_API_KEY Workspace', exact: true })
  ).toBeVisible();
  expect(
    await source.evaluate(
      (el) =>
        el.getBoundingClientRect().left >= el.previousElementSibling!.getBoundingClientRect().right
    )
  ).toBe(true);
  for (const [index, label] of ['Personal', 'Node', 'Organization'].entries()) {
    await expect(
      page.getByRole('option', { name: 'EXTRA_' + index }).locator('.candidate-meta')
    ).toHaveText(label);
  }
  await expect(
    page.getByRole('option', { name: 'EXTRA_3' }).locator('.candidate-meta')
  ).toHaveCount(0);
  await editor.press('Escape');
  await expect(editor).toHaveValue('Use $');
  await editor.fill('Use $TEST');
  await expect(page.getByRole('option', { name: 'TEST_API_KEY' })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await editor.press('Control+a');
  await expect(page.locator('.secret-picker')).toHaveCount(0);
  await editor.fill('Use $TEST');
  await expect(page.getByRole('option', { name: 'TEST_API_KEY' })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await editor.press('Meta+Enter');
  await expect(editor).toHaveValue('Use ');
  await editor.pressSequentially('$');
  await page.getByRole('option', { name: 'New temporary secret' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('Use $');
  await editor.press('Backspace');
  await editor.pressSequentially('$');
  await page.getByRole('option', { name: 'New temporary secret' }).click();
  await expect(dialog.locator('.secret-hint')).toHaveText(
    'Temporary secrets are available automatically for 24 hours unless deleted.'
  );
  await dialog.locator('input[type=password]').fill('fixture-only');
  await dialog.getByRole('button', { name: 'Add to message' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(editor).toBeFocused();
  await page.getByRole('button', { name: `Remove secret reference ${option.name}` }).click();
  await editor.fill('Use $');
  await page.getByRole('option', { name: new RegExp(option.name) }).click();
  await editor.press('Enter');
  await expect(page.locator('.message-reference-tag')).toHaveText(['TEST_API_KEY', option.name]);
  const messages = await page.evaluate(
    () => (window as ReferenceHarnessWindow).__referenceHarness.messages
  );
  expect(messages).toHaveLength(1);
  expect(messages[0]).not.toContain('fixture-only');
  await editor.fill('Check $');
  const remove = page.getByRole('button', { name: 'Delete temporary secret ' + option.name });
  const row = remove.locator('..');
  const item = row.getByRole('option');
  const transparent = 'rgba(0, 0, 0, 0)';
  await expect(item).toBeVisible();
  const create = page.getByRole('option', { name: 'New temporary secret' });
  const selection = await create.evaluate((el) => getComputedStyle(el).backgroundColor);
  await editor.press('ArrowDown');
  await expect(item).toHaveAttribute('aria-selected', 'true');
  await expect(row).toHaveCSS('background-color', selection);
  await expect(item).toHaveCSS('background-color', transparent);
  await editor.press('ArrowUp');
  await expect(item).toHaveAttribute('aria-selected', 'false');
  await item.hover();
  await expect(row).not.toHaveCSS('background-color', transparent);
  await expect(row).toHaveCSS('background-color', selection);
  await expect(create).toHaveCSS('background-color', transparent);
  await expect(item).toHaveAttribute('aria-selected', 'true');
  await create.hover();
  await expect(create).toHaveCSS('background-color', selection);
  await expect(row).toHaveCSS('background-color', transparent);
  // Keyboard navigation must clear the highlight under a stationary pointer.
  await editor.press('ArrowDown');
  await expect(row).toHaveCSS('background-color', selection);
  await expect(create).toHaveCSS('background-color', transparent);
  await create.hover({ position: { x: 12, y: 12 } });
  await expect(create).toHaveAttribute('aria-selected', 'true');
  const picker = page.locator('.secret-picker');
  const pos = await item.evaluate((el) => {
    const list = el.closest('.secret-picker')!;
    list.scrollTop = el.getBoundingClientRect().top - list.getBoundingClientRect().top + 8;
    const rect = el.getBoundingClientRect();
    return { x: rect.left + 20, y: rect.bottom - 5, scroll: list.scrollTop };
  });
  await page.mouse.move(pos.x, pos.y);
  await expect(item).toHaveAttribute('aria-selected', 'true');
  expect(await picker.evaluate((el) => el.scrollTop)).toBe(pos.scroll);
  await editor.press('ArrowUp');
  await expect(create).toBeInViewport({ ratio: 1 });
  await expect(row).toHaveCSS('background-color', transparent);
  await item.hover();
  await expect(item).toHaveCSS('background-color', transparent);
  await remove.hover();
  await expect(row).toHaveCSS('background-color', selection);
  await expect(remove).toHaveCSS('background-color', transparent);
  await expect(remove).toHaveCSS('padding', '2px');
  const bounds = await remove.boundingBox();
  expect(bounds!.width).toBeGreaterThanOrEqual(24);
  expect(bounds!.height).toBeGreaterThanOrEqual(24);
  await remove.click({ position: { x: 2, y: 12 } });
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(remove).toBeVisible();
  expect(created).toBe(true);
  await remove.focus();
  await remove.press('Enter');
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(remove).toHaveCount(0);
  expect(created).toBe(false);
  await expect(editor).toHaveValue('Check $');
  await expect(editor).toBeFocused();
  await expect(page.getByRole('option', { name: 'TEST_API_KEY' })).toBeVisible();
  await editor.press('Escape');
  shadowed = true;
  await editor.fill('Check $TEST');
  const hidden = page.getByRole('button', {
    name: 'Delete inactive temporary secret TEST_API_KEY'
  });
  await hidden.click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(hidden).toHaveCount(0);
  await expect(source).toHaveText('Workspace');
  await expect(page.getByRole('option', { name: 'TEST_API_KEY' })).toBeVisible();
  await expect(page.locator('.message-reference-tag')).toHaveText(['TEST_API_KEY', option.name]);
});
