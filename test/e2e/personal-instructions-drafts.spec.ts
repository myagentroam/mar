import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

test('Personal instruction saves retain other scope drafts through success, failure and retry', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture();
  const initial = {
    common: 'Common saved',
    marAgent: 'MAR saved',
    codex: 'Codex saved',
    claudeCode: '',
    openCode: ''
  };
  const writes: { path: string; content: string }[] = [];
  let complete: ((status: number) => void) | undefined;
  await page.route('**/api/personal-instructions**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      await route.fulfill({ json: { instructions: initial } });
      return;
    }
    const body = request.postDataJSON() as { content: string };
    writes.push({ path: new URL(request.url()).pathname, content: body.content });
    const status = await new Promise<number>((resolve) => {
      complete = resolve;
    });
    await route.fulfill({
      status,
      json: { instructions: { ...initial, common: `Saved: ${body.content}` } }
    });
    complete = undefined;
  });
  try {
    await page.goto(`${fixture.url}personal-instructions.html`);
    const panel = page.locator('.personal-instructions');
    const editor = panel.getByRole('textbox');
    const common = panel.getByRole('tab', { name: 'Common', exact: true });
    const mar = panel.getByRole('tab', { name: 'MAR Agent', exact: true });
    const codex = panel.getByRole('tab', { name: 'Codex', exact: true });
    const save = panel.getByRole('button', { name: 'Save', exact: true });
    await expect(editor).toHaveValue(initial.common);
    await page.emulateMedia({ forcedColors: 'active' });
    await common.press('ArrowRight');
    await expect(mar).toBeFocused();
    await expect(mar).toHaveAttribute('aria-selected', 'true');
    await expect(mar).not.toHaveAttribute('aria-pressed');
    await expect(editor).toHaveValue(initial.marAgent);
    await editor.focus();
    await expect(mar).toHaveCSS('border-top-style', 'solid');
    if (await page.evaluate(() => matchMedia('(forced-colors: active)').matches)) {
      await expect(common).toHaveCSS('border-top-style', 'none');
    }
    await panel
      .getByRole('tablist')
      .screenshot({ path: test.info().outputPath('selected-scope.png') });
    await page.emulateMedia({ forcedColors: 'none' });
    await mar.press('Home');
    await expect(common).toBeFocused();
    await expect(editor).toHaveValue(initial.common);
    const { primary, secondary } = await panel.evaluate((element) => {
      const probe = document.createElement('span');
      element.append(probe);
      probe.style.color = 'var(--mar-text-primary)';
      const primary = getComputedStyle(probe).color;
      probe.style.color = 'var(--mar-text-secondary)';
      const secondary = getComputedStyle(probe).color;
      probe.remove();
      return { primary, secondary };
    });
    await expect(editor).toHaveCSS('color', primary);
    await expect
      .poll(() => editor.evaluate((element) => getComputedStyle(element, '::placeholder').color))
      .toBe(secondary);
    await codex.click();
    await editor.fill('Codex inactive draft');
    await common.click();
    await editor.fill('Common submitted');
    await save.click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({
      path: '/api/personal-instructions/COMMON',
      content: 'Common submitted'
    });
    await expect(save).toBeDisabled();
    await mar.click();
    await editor.fill('MAR pending draft');
    complete!(200);
    await expect(save).toBeEnabled();
    await expect(editor).toHaveValue('MAR pending draft');
    await expect(page.locator('.mar-message--success')).toBeVisible();
    await common.click();
    await expect(editor).toHaveValue('Saved: Common submitted');
    await codex.click();
    await expect(editor).toHaveValue('Codex inactive draft');
    await common.click();
    await editor.fill('Common retry draft');
    await save.click();
    await expect.poll(() => writes.length).toBe(2);
    await mar.click();
    await editor.fill('MAR failure draft');
    complete!(503);
    await expect(save).toBeEnabled();
    await expect(page.locator('.mar-message--error')).toBeVisible();
    await expect(editor).toHaveValue('MAR failure draft');
    await common.click();
    await expect(editor).toHaveValue('Common retry draft');
    await save.click();
    await expect.poll(() => writes.length).toBe(3);
    complete!(200);
    await expect(save).toBeEnabled();
    await expect(editor).toHaveValue('Saved: Common retry draft');
    await mar.click();
    await expect(editor).toHaveValue('MAR failure draft');
    await editor.fill('   ');
    await save.click();
    await expect(panel.getByRole('alert')).toBeVisible();
    expect(writes).toHaveLength(3);
    await page.screenshot({ path: test.info().outputPath('retained-drafts.png') });
  } finally {
    complete?.(503);
    await page.close();
    await fixture.close();
  }
});
