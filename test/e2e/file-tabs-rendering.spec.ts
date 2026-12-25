import { mockSiteShell } from './support/workspace-html-site.js';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { grantClipboardPermissions } from './support/clipboard.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

async function captureScreenshot(page: Page, name: string): Promise<void> {
  const runId = process.env['MAR_TEST_RUN_ID'];
  if (!runId) throw new Error('MAR_TEST_RUN_ID_REQUIRED');
  const directory = resolve(process.cwd(), 'test/runs', runId);
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: resolve(directory, name), fullPage: true, animations: 'disabled' });
}

for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`File tabs and title retain joined top-rounded tabs without individual outlines in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
      try {
        await page.setViewportSize({ width, height: 850 });
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto(
          `${fixture.url}file-tabs.html?presentation=window&tab-style-preview&theme=${theme}`
        );
        const header = page.locator('.workspace-file-tab-header');
        const tabs = header.getByRole('tablist');
        const active = tabs.getByRole('tab').first();
        const navigationSize = await header.evaluate((element) =>
          getComputedStyle(element).getPropertyValue('--mar-font-size-navigation').trim()
        );
        await expect(active).toHaveCSS('font-size', width < 768 ? '13px' : navigationSize);
        await expect(active).toHaveCSS('font-weight', '400');
        const colors = await header.evaluate((element) => {
          const probe = document.createElement('span');
          element.append(probe);
          const resolve = (token: string) => {
            probe.style.color = `var(${token})`;
            return getComputedStyle(probe).color;
          };
          const result = {
            divider: resolve('--mar-workbench-divider'),
            selected: resolve('--mar-fill-selection'),
            inactive: 'rgba(0, 0, 0, 0)',
            hover: resolve('--mar-fill-row-hover'),
            focus: resolve('--mar-control-focus')
          };
          probe.remove();
          return result;
        });
        await expect(header).toHaveCSS('border-bottom-color', colors.divider);
        await expect(header).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        const inactive = tabs.getByRole('tab', { selected: false }).first().locator('..');
        await expect(inactive).toHaveCSS('background-color', colors.inactive);
        if (width >= 768) {
          await inactive.hover();
          await expect(inactive).toHaveCSS('background-color', colors.hover);
          await page.mouse.move(width - 1, 849);
          await expect(inactive).toHaveCSS('background-color', colors.inactive);
        }
        const frame = page.locator('.workspace-file-page-frame:visible');
        await expect(frame.locator('.file-preview-header')).toHaveCSS(
          'border-bottom-color',
          colors.divider
        );
        const selected = active.locator('..');
        await expect(selected).toHaveCSS('background-color', colors.selected);
        for (const edge of ['top', 'left', 'right'])
          await expect(selected).toHaveCSS(`border-${edge}-color`, colors.inactive);
        await expect(selected).toHaveCSS('border-bottom-width', '0px');
        for (const edge of ['left', 'right']) {
          await expect(selected).toHaveCSS(
            `border-top-${edge}-radius`,
            width < 768 ? '10px' : '8px'
          );
          await expect(selected).toHaveCSS(`border-bottom-${edge}-radius`, '0px');
        }
        const inset = await selected.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const header = element.closest('header')!.getBoundingClientRect();
          return { top: box.top - header.top, bottom: header.bottom - box.bottom };
        });
        expect(inset.top).toBe(3);
        expect(inset.bottom).toBe(1);
        await expect(header).toHaveJSProperty('offsetHeight', width < 768 ? 40 : 32);
        await active.focus();
        await expect(active).toHaveCSS('outline-color', colors.focus);
        await expect(active).toHaveCSS('outline-width', '2px');
        await expect(selected).toHaveCSS('background-color', colors.selected);
        await expect(frame.locator('.cm-content')).toBeVisible();
        await expect(frame.locator('.cm-content')).toHaveAttribute('contenteditable', 'false');
        await active.evaluate((element) => (element as HTMLElement).blur());
        await page.mouse.move(width - 1, 849);
        await frame.locator('.cm-content').evaluate((element) => (element as HTMLElement).blur());
        await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
        await page.screenshot({
          path: testInfo.outputPath(`file-tabs-${width}-${theme}.png`),
          animations: 'disabled'
        });
      } finally {
        await fixture.close();
      }
    });
  }
}

for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`file toolbar icons replace rather than accompany loading in ${theme} at ${width}px`, async ({
      page
    }) => {
      const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
      try {
        await page.setViewportSize({ width, height: 900 });
        const toolbar =
          width >= 768 ? '.file-preview-desktop-actions' : '.workspace-file-mobile-actions';
        for (const kind of ['text', 'video']) {
          await page.goto(`${fixture.url}file-tabs.html?toolbar-loading=${kind}&theme=${theme}`);
          await expect(page.locator(`#toolbar-${kind}`)).toBeVisible();
          const actions = page.locator(`#toolbar-${kind} ${toolbar}`);
          const inMenu = kind === 'text' && width < 768;
          const more = actions.getByRole('button', { name: 'More file actions' });
          if (inMenu) await more.click();
          const download = actions.getByRole(inMenu ? 'menuitem' : 'button', {
            name: 'Download file',
            exact: true
          });
          const before = (await download.boundingBox())!;
          await expect(download.locator('[data-mar-icon="download"]')).toHaveCount(1);
          await download.click();
          if (inMenu) await more.click();
          await expect(download).toBeDisabled();
          await expect(download.locator('[data-mar-icon]')).toHaveCount(1);
          await expect(download.locator('[data-mar-icon="loading-action"]')).toBeVisible();
          const busy = (await download.boundingBox())!;
          expect(busy.width).toBeCloseTo(before.width, 1);
          expect(busy.height).toBeCloseTo(before.height, 1);
          if (kind === 'video') {
            await captureScreenshot(page, `download-loading-${theme}-${width}.png`);
          }
          await page.locator('#finish-toolbar-download').click();
          if (inMenu) await more.click();
          await expect(download).toBeEnabled();
          await expect(download.locator('[data-mar-icon="download"]')).toHaveCount(1);
          await expect(download.locator('[data-mar-icon="loading-action"]')).toHaveCount(0);
          if (inMenu) await page.keyboard.press('Escape');
          if (kind === 'text') {
            const editor = page.locator('#toolbar-text .cm-content');
            if (!(await editor.isEditable())) {
              await actions.getByRole('button', { name: 'Edit file', exact: true }).click();
            }
            await editor.fill('const ready = false;');
            const save = actions.getByRole('button', { name: 'Save', exact: true });
            await save.click();
            await expect(save).toBeDisabled();
            await expect(save.locator('[data-mar-icon]')).toHaveCount(1);
            await expect(save.locator('[data-mar-icon="loading-action"]')).toBeVisible();
            await page.locator('#finish-toolbar-save').click();
            await expect(save.locator('[data-mar-icon="document-save"]')).toHaveCount(1);
            await expect(save.locator('[data-mar-icon="loading-action"]')).toHaveCount(0);
          }
        }
      } finally {
        await fixture.close();
      }
    });
  }
}

test('HTML preview waits for a pending save without handing off the editor', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  let finishSave: (() => void) | undefined;
  try {
    await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
    await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
      route.fulfill({
        json: {
          file: {
            encoding: 'utf-8',
            size: 13,
            content: '<h1>disk</h1>',
            nextOffset: null,
            revision: 'r1'
          }
        }
      })
    );
    await page.route('**/api/workspaces/workspace/files/write', async (route) => {
      await new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      await route.fulfill({ json: { file: { revision: 'r2', size: 20 } } });
    });
    let grants = 0;
    await mockSiteShell(page, '/rendered-html');
    await page.route('**/workspaces/*/html-preview/**', (route) => {
      grants += 1;
      return grants === 1
        ? route.fulfill({
            status: 404,
            json: {
              error: {
                code: 'FILE_NOT_FOUND',
                message: 'File not found.',
                details: 'Missing index.html.',
                requestId: 'preview-request',
                upstreamRequestId: 'node-request'
              }
            }
          })
        : route.fallback();
    });
    await page.route('**/rendered-html', (route) =>
      route.fulfill({ contentType: 'text/html', body: 'Recovered' })
    );
    await page.goto(`${fixture.url}file-tabs.html?html-handoff`);
    await page.locator('#open-html-source').click();
    const editor = page.locator('.cm-content');
    await expect(editor).toBeVisible();
    if ((await editor.getAttribute('contenteditable')) !== 'true')
      await page.getByRole('button', { name: 'Edit file', exact: true }).first().click();
    await editor.fill('unsaved content');
    await page.getByRole('button', { name: 'Save', exact: true }).first().click();
    await expect.poll(() => finishSave !== undefined).toBe(true);
    await page.locator('#external-navigation').dispatchEvent('click');
    await expect(page.locator('#dismiss-result')).toHaveText('blocked');
    await expect(page.getByRole('dialog', { name: 'Unsaved changes' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Run HTML preview' }).first().click();
    await expect(editor).toContainText('unsaved content');
    expect(grants).toBe(0);
    finishSave?.();
    await expect(page.getByRole('button', { name: 'Save', exact: true }).first()).toBeDisabled();
    await page.getByRole('button', { name: 'Run HTML preview' }).first().click();
    await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
    await expect.poll(() => grants).toBe(1);
    const failure = page.locator('.html-browser-error');
    await expect(failure).toContainText('File not found.');
    for (const fact of ['FILE_NOT_FOUND', 'Missing index.html.', 'preview-request', 'node-request'])
      await expect(failure).toContainText(fact);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const theme of ['vscode-light-2026', 'dark']) {
        await page
          .locator('html')
          .evaluate((element, value) => element.setAttribute('data-theme', value), theme);
        expect(
          await failure.evaluate((element) => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--mar-color-warning-text)';
            element.appendChild(probe);
            const matches = getComputedStyle(element).color === getComputedStyle(probe).color;
            probe.remove();
            return matches;
          })
        ).toBe(true);
        await expect(failure).toHaveCSS('border-top-width', '0px');
        await expect(failure).toHaveCSS('white-space', 'pre-wrap');
        expect(
          await failure.evaluate((element) => element.scrollWidth <= element.clientWidth)
        ).toBe(true);
      }
      await page.screenshot({
        path: test.info().outputPath(`html-preview-dark-error-${width}.png`)
      });
    }
    await page.getByRole('button', { name: 'Reload' }).click();
    await expect(
      page.frameLocator('iframe[title="index.html"]').frameLocator('iframe').getByText('Recovered')
    ).toBeVisible();
    await expect(failure).toHaveCount(0);
    expect(grants).toBe(2);
  } finally {
    finishSave?.();
    await fixture.close();
  }
});

test('external navigation respects the file window draft guard and awaits the exit', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  try {
    await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
      route.fulfill({
        json: {
          file: { encoding: 'utf-8', size: 4, content: 'disk', nextOffset: null, revision: 'r1' }
        }
      })
    );
    await page.goto(`${fixture.url}file-tabs.html?html-handoff`);
    await page.locator('#open-html-source').click();
    const editor = page.locator('.cm-content');
    await expect(editor).toBeVisible();
    if ((await editor.getAttribute('contenteditable')) !== 'true')
      await page.getByRole('button', { name: 'Edit file', exact: true }).first().click();
    await editor.fill('Keep this draft');
    const request = () => page.locator('#external-navigation').dispatchEvent('click');
    const guard = page.getByRole('dialog', { name: 'Unsaved changes' });
    await request();
    await expect(guard.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(guard.getByRole('button', { name: 'Discard changes' })).toHaveClass(
      /mar-ui-button--danger/
    );
    await page.keyboard.press('Enter');
    await expect(page.locator('#dismiss-result')).toHaveText('cancelled');
    await expect(editor).toContainText('Keep this draft');
    await request();
    await guard.getByRole('button', { name: 'Discard changes', exact: true }).click();
    await expect(page.locator('#dismiss-result')).toHaveText('closed');
    await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});

test('restored unmounted drafts reject close until the user confirms', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  let releaseRead!: () => void;
  let holdReads = false;
  const pendingRead = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  try {
    await page.route('**/api/workspaces/workspace/files/read?*', async (route) => {
      if (holdReads) await pendingRead;
      await route.fulfill({
        json: {
          file: { encoding: 'utf-8', size: 4, content: 'disk', nextOffset: null, revision: 'r1' }
        }
      });
    });
    await mockSiteShell(page, '/rendered-html');
    await page.route('**/rendered-html', (route) =>
      route.fulfill({ contentType: 'text/html', body: 'saved disk' })
    );
    await page.goto(`${fixture.url}file-tabs.html?html-handoff`);
    await page.locator('#open-html-source').click();
    const editor = page.locator('.cm-content');
    await expect(editor).toBeVisible();
    if ((await editor.getAttribute('contenteditable')) !== 'true')
      await page.getByRole('button', { name: 'Edit file', exact: true }).first().click();
    await editor.fill('unsaved draft');
    await page.getByRole('button', { name: 'Run HTML preview' }).first().click();
    await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
    await page.locator('#snapshot-html-source').click();
    holdReads = true;
    await page.locator('#remount-html-source').click();
    await page.locator('#resume-html-source').click();
    await expect(page.locator('.workspace-file-tab-panel')).toHaveCount(1);
    await page.locator('.workspace-file-window-close').click();
    const dialog = page.getByRole('dialog', { name: 'Unsaved changes' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.workspace-file-tab-panel')).toHaveCount(1);
    releaseRead();
    await expect(editor).toContainText('unsaved draft');
  } finally {
    releaseRead();
    await fixture.close();
  }
});

for (const width of [1280, 390]) {
  test(`HTML preview hands off and restores unsaved source at ${width}px`, async ({ page }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    try {
      await page.setViewportSize({ width, height: 800 });
      await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
        route.fulfill({
          json: {
            file: {
              encoding: 'utf-8',
              size: 18,
              content: '<h1>disk</h1>',
              nextOffset: null,
              revision: 'r1'
            }
          }
        })
      );
      await mockSiteShell(page, '/rendered-html');
      await page.route('**/rendered-html', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<h1>saved disk</h1>' })
      );
      await page.goto(`${fixture.url}file-tabs.html?html-handoff`);
      await page.locator('#open-html-source').click();
      const editor = page.locator('.cm-content');
      await expect(editor).toBeVisible();
      if ((await editor.getAttribute('contenteditable')) !== 'true')
        await page.getByRole('button', { name: 'Edit file', exact: true }).first().click();
      await editor.click();
      await page.keyboard.press('Control+End');
      await page.keyboard.type(' draft');
      await expect(editor).toContainText('draft');
      if (width < 768) {
        await page.getByRole('button', { name: 'More file actions' }).click();
        await page.getByRole('menuitem', { name: /Run HTML preview.*saved version/u }).click();
      } else {
        await page.getByRole('button', { name: 'Run HTML preview' }).click();
      }
      await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
      // Unload protection belongs to the page controller and is covered by its composition tests.
      await expect(
        page
          .frameLocator('iframe[title="index.html"]')
          .frameLocator('iframe')
          .getByText('saved disk')
      ).toBeVisible();
      expect(
        await page
          .locator('.html-browser')
          .evaluate((element) => element.scrollWidth - element.clientWidth)
      ).toBeLessThanOrEqual(1);
      if (width === 390)
        await page.screenshot({ path: test.info().outputPath('html-preview-mobile.png') });
      await page.locator('#snapshot-html-source').click();
      await page.locator('#restore-html-source').click();
      await expect(page.locator('.workspace-file-tabs')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Open source' })).toHaveCount(0);
      await page.locator('#open-html-source').click();
      await expect(editor).toContainText('draft');
      await expect(page.locator('.file-preview-header h2')).toHaveText('index.html');
    } finally {
      await fixture.close();
    }
  });
}

test('Text file preview commands preserve find input and ignore composition', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  try {
    await page.goto(`${fixture.url}file-tabs.html?text-shortcuts`);
    const frame = page.locator('.workspace-file-page-frame');
    const count = page.locator('#format-opens');
    await page.locator('#outside-text-preview').focus();
    await page.keyboard.press('Control+Shift+v');
    await expect(count).toHaveText('0');
    await frame.focus();
    await frame.dispatchEvent('keydown', {
      key: 'v',
      code: 'KeyV',
      ctrlKey: true,
      shiftKey: true,
      isComposing: true
    });
    await expect(count).toHaveText('0');
    await page.keyboard.press('Control+Shift+v');
    await expect(count).toHaveText('1');

    await grantClipboardPermissions(page.context());
    await page.evaluate(() => navigator.clipboard.writeText('find value'));
    await frame.getByRole('button', { name: 'Find in file', exact: true }).click();
    const find = frame.locator('.cm-search input[name="search"]');
    await expect(find).toBeFocused();
    await page.keyboard.press('Control+Shift+v');
    await expect(find).toHaveValue('find value');
    await expect(count).toHaveText('1');
  } finally {
    await fixture.close();
  }
});

for (const hasTouch of [true, false]) {
  test.describe(() => {
    test.use({ hasTouch, viewport: { width: 390, height: 850 } });
    test(`File editor keeps selection-match highlights ${hasTouch ? 'off for touch' : 'on for mouse'} at the same narrow width`, async ({
      page
    }) => {
      const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
      try {
        const text = '// harness and harness';
        await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
          route.fulfill({
            json: {
              file: {
                encoding: 'utf-8',
                content: text,
                size: text.length,
                revision: 'r1',
                nextOffset: null
              }
            }
          })
        );
        await page.goto(`${fixture.url}file-tabs.html?navigation-ownership`);
        await page.getByRole('button', { name: 'Open navigation fixture tabs' }).click();
        const frame = page.locator('.workspace-file-page-frame:visible');
        const editor = frame.getByRole('textbox', { name: 'Code editor preview', exact: true });
        await editor.focus();
        // Seed the DOM range a long press would create; system handles need on-device verification.
        const selectedNode = await editor.locator('.cm-line').evaluateHandle((line) => {
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          while ((node = walker.nextNode())) {
            const start = node.textContent?.indexOf('harness') ?? -1;
            if (start < 0) continue;
            window.getSelection()?.setBaseAndExtent(node, start, node, start + 'harness'.length);
            return node;
          }
          throw new Error('Missing selection fixture text');
        });
        await expect(frame.locator('.cm-selectionBackground')).toBeVisible();
        await expect(frame.locator('.cm-selectionMatch')).toHaveCount(hasTouch ? 0 : 1);
        expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('harness');
        if (hasTouch) {
          const endpointsPreserved = await selectedNode.evaluate((node) => {
            const selection = window.getSelection();
            return selection?.anchorNode === node && selection.focusNode === node;
          });
          expect(endpointsPreserved).toBe(true);
        }
        await selectedNode.dispose();

        await page.keyboard.press('ControlOrMeta+f');
        const search = frame
          .getByRole('search')
          .getByRole('textbox', { name: 'Find', exact: true });
        await search.fill('harness');
        await expect(editor.locator('.cm-searchMatch')).toHaveCount(2);
      } finally {
        await fixture.close();
      }
    });
  });
}

test('Read-only text selects and copies the entire file without editing it', async ({
  page,
  browserName
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  try {
    const content = Array.from({ length: 600 }, (_, index) => `// Source line ${index + 1}`).join(
      '\n'
    );
    await page.route('**/api/workspaces/workspace/files/read?*', (route) => {
      const path = new URL(route.request().url()).searchParams.get('path');
      const text = path === 'source.ts' ? content : '// Background tab';
      return route.fulfill({
        json: {
          file: {
            encoding: 'utf-8',
            content: text,
            size: text.length,
            revision: 'r1',
            nextOffset: null
          }
        }
      });
    });
    await grantClipboardPermissions(page.context(), { origin: fixture.url });
    await page.goto(`${fixture.url}file-tabs.html?navigation-ownership`);
    await page.getByRole('button', { name: 'Open navigation fixture tabs' }).click();
    const frame = page.locator('.workspace-file-page-frame:visible');
    const editor = frame.getByRole('textbox', { name: 'Code editor preview', exact: true });
    const download = frame.getByRole('button', { name: 'Download file', exact: true });
    await expect(editor).toBeVisible();
    await download.focus();
    await page.keyboard.press('Tab');
    await expect(editor).toBeFocused();

    await download.focus();
    await frame.getByText('// Source line 1', { exact: true }).click();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveAttribute('aria-readonly', 'true');
    await expect(frame.getByText('// Source line 600', { exact: true })).toHaveCount(0);

    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');
    if (browserName === 'webkit') {
      // WebKit denies programmatic clipboard reads. Verify the actual paste, including offscreen lines.
      const target = await frame.evaluateHandle((element) => {
        const field = document.createElement('textarea');
        element.append(field);
        return field;
      });
      await target.press('ControlOrMeta+v');
      await expect.poll(() => target.inputValue()).toBe(content);
      await target.evaluate((element) => element.remove());
      await editor.focus();
    } else {
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(content);
    }

    await page.keyboard.press('ControlOrMeta+f');
    const search = frame.getByRole('search').getByRole('textbox', { name: 'Find', exact: true });
    await search.fill('Source line');
    await search.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('line 600');
    await expect(search).toHaveValue('line 600');
  } finally {
    await fixture.close();
  }
});

for (const width of [1280, 390]) {
  test(`File tabs preserve keyboard navigation and bounded loading at ${width}px`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture();
    try {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${fixture.url}file-tabs.html`);
      const tabs = page.getByRole('tab');
      await expect(tabs).toHaveCount(12);
      for (const tab of await tabs.all()) {
        expect(
          await tab.evaluate((el) => {
            const panel = document.getElementById(el.getAttribute('aria-controls') ?? '');
            return Boolean(
              el.id &&
              panel?.getAttribute('role') === 'tabpanel' &&
              panel.getAttribute('aria-labelledby') === el.id
            );
          })
        ).toBe(true);
      }
      await page.locator('html').evaluate((element) => {
        element.style.setProperty('--mar-ui-text-primary', '#d6dfc9');
        element.style.setProperty('--mar-ui-control-focus', '#af79d0');
      });
      for (const [close, inline] of [
        [page.locator('.workspace-file-tab-close').first(), true],
        [page.locator('.workspace-file-window-close'), false]
      ] as const) {
        if (inline) {
          await expect(close).toHaveCSS('width', '24px');
          await expect(close).toHaveCSS('height', '24px');
          await expect(close).toHaveCSS('padding', '2px');
        }
        const hoverBackground = inline
          ? 'rgba(0, 0, 0, 0)'
          : await close.evaluate((element) => {
              const probe = document.createElement('span');
              probe.style.backgroundColor = 'var(--mar-ui-action-hover-overlay)';
              element.append(probe);
              const color = getComputedStyle(probe).backgroundColor;
              probe.remove();
              return color;
            });
        await close.hover();
        await expect(close).toHaveCSS('color', 'rgb(214, 223, 201)');
        await expect(close).toHaveCSS('background-color', hoverBackground);
        await page.keyboard.press('Tab');
        await close.focus();
        await expect(close).toHaveCSS('outline-style', 'solid');
        await expect(close).toHaveCSS('outline-width', '2px');
        await expect(close).toHaveCSS('outline-color', 'rgb(175, 121, 208)');
        expect(
          await close.evaluate(
            (button, selector) => {
              const clip = button.closest(selector)!.getBoundingClientRect();
              const bounds = button.getBoundingClientRect();
              const style = getComputedStyle(button);
              const outset = Math.max(
                0,
                parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth)
              );
              return (
                bounds.top - outset >= clip.top &&
                bounds.bottom + outset <= clip.bottom &&
                bounds.left - outset >= clip.left &&
                bounds.right + outset <= clip.right
              );
            },
            inline ? '.mar-tab-strip' : '.workspace-file-tabs'
          ),
          `${inline ? 'File tab close' : 'File window close'} must not clip the keyboard outline`
        ).toBe(true);
      }
      if (width >= 768) {
        const next = page.getByRole('button', { name: 'Browse next tabs' });
        await next.focus();
        await expect(next).toBeFocused();
        await expect(next).toHaveCSS('outline-style', 'solid');
        await expect(next).toHaveCSS('outline-width', '2px');
        await expect(next).toHaveCSS('outline-color', 'rgb(175, 121, 208)');
        await expect(next).toHaveCSS('outline-offset', '-2px');
      }
      await expect(tabs.nth(0)).toHaveAttribute('tabindex', '0');
      await expect(tabs.nth(1)).toHaveAttribute('tabindex', '-1');
      await tabs.nth(0).focus();
      await page.keyboard.press('ArrowLeft');
      await expect(tabs.nth(11)).toBeFocused();
      await expect(tabs.nth(11)).toHaveCSS('outline-color', 'rgb(175, 121, 208)');
      await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
      await expect(tabs.nth(11)).toHaveAttribute('aria-selected', 'false');
      await page.keyboard.press('Enter');
      await expect(tabs.nth(11)).toHaveAttribute('aria-selected', 'true');
      await page.keyboard.press('Home');
      await expect(tabs.nth(0)).toBeFocused();
      await page.keyboard.press('ArrowRight');
      await expect(tabs.nth(1)).toBeFocused();
      await page.keyboard.press('End');
      await expect(tabs.nth(11)).toBeFocused();
      await expect(tabs.nth(11)).toHaveAttribute('aria-selected', 'true');
      const lastClose = page.locator('.workspace-file-tab-close').last();
      await page.keyboard.press('Tab');
      await expect(lastClose).toBeFocused();
      await expect(lastClose).toBeInViewport({ ratio: 0.99 });
      await expect(lastClose).toHaveCSS('outline-style', 'solid');
      await expect(lastClose).toHaveCSS('outline-width', '2px');
      await expect(lastClose).toHaveCSS('outline-color', 'rgb(175, 121, 208)');
      await page.keyboard.press('Shift+Tab');
      await expect(tabs.nth(11)).toBeFocused();
      await page.keyboard.press('Home');
      await expect(tabs.nth(11)).toHaveAttribute('aria-selected', 'true');
      await page.keyboard.press('Space');
      await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
      const list = page.getByRole('tablist');
      expect(await list.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      expect((await tabs.nth(11).boundingBox())!.width).toBeGreaterThan(60);
      const frame = page.locator('.workspace-file-page-frame:visible');
      await expect(frame).toHaveAttribute('aria-busy', 'true');
      const content = frame.locator('.workspace-file-page-frame-content');
      const status = frame.getByRole('status');
      await expect(status).toBeVisible();
      const region = (await content.boundingBox())!;
      const overlay = (await status.boundingBox())!;
      expect(overlay.y).toBeGreaterThanOrEqual(region.y - 1);
      expect(overlay.y + overlay.height).toBeLessThanOrEqual(region.y + region.height + 1);
      expect(region.height).toBeGreaterThan(500);
      await expect(page.locator('html')).not.toHaveClass(/file-preview-open/);
      await expect(page.locator('body')).not.toHaveClass(/file-preview-open/);
      if (width === 1280) {
        await frame.getByRole('button', { name: 'Finish loading' }).click();
        await expect(status).toHaveCount(0);
        await expect(frame).not.toHaveAttribute('aria-busy', 'true');
      }
      await page.locator('.workspace-file-window-close').click();
      await expect(page.getByText('Files closed')).toBeVisible();
      await expect(page.locator('html')).not.toHaveClass(/file-preview-open/);
      await expect(page.locator('body')).not.toHaveClass(/file-preview-open/);
    } finally {
      await fixture.close();
    }
  });
}

for (const [kind, label] of [
  ['WORKTREE_DIFF', 'Git Diff'],
  ['HISTORY_DIFF', 'Git Diff'],
  ['TOOL_CHANGE_DIFF', 'This change']
] as const) {
  test(`File preview keeps the source-aware modal name for ${kind}`, async ({ page }) => {
    const fixture = await startCustomThemeFixture();
    try {
      await page.goto(`${fixture.url}file-tabs.html?kind=${kind}`);
      await expect(
        page.getByRole('dialog', { name: `/workspace/file-1.txt ${label}`, exact: true })
      ).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(1);
      await page.mouse.click(8, 8);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByText('Files closed')).toBeVisible();
    } finally {
      await fixture.close();
    }
  });
}

for (const width of [1280, 390]) {
  test(`Git Diff navigation continues after dismissing the context menu at ${width}px`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    try {
      await page.setViewportSize({ width, height: 800 });
      const paths = ['src/first.ts', 'src/second.ts', 'src/third.ts'] as const;
      await page.route('**/api/workspaces/workspace/changes?*', (route) =>
        route.fulfill({
          json: {
            repositories: [
              {
                repositoryPath: '',
                repositoryName: 'project',
                source: 'ROOT',
                changes: paths.map((path) => ({
                  path,
                  state: 'UNSTAGED',
                  change: 'MODIFIED',
                  diffAvailable: true
                }))
              }
            ]
          }
        })
      );
      await page.route('**/api/workspaces/workspace/changes/diff?*', (route) => {
        const path = new URL(route.request().url()).searchParams.get('path');
        const extra = path === paths[0] ? '\n@@ -8 +8 @@\n-old\n+new' : '';
        return route.fulfill({
          json: { diff: { binary: false, text: `@@ -1 +1 @@\n-before\n+${path}${extra}` } }
        });
      });
      await page.goto(`${fixture.url}file-tabs.html?diff-navigation=1`);
      await page.getByRole('tab', { name: 'Git Changes', exact: true }).click();
      await page.getByRole('button', { name: 'View diff for src/first.ts', exact: true }).click();
      const frame = page.locator('.workspace-file-page-frame:visible');
      await expect(frame.locator('.unified-history-diff')).toContainText('src/first.ts');
      await frame.locator('.unified-history-diff').click();
      await page.keyboard.press('Control+a');
      expect(
        await frame.locator('.unified-history-diff').evaluate((pane) => {
          const selection = window.getSelection()!;
          return {
            inside: pane.contains(selection.anchorNode) && pane.contains(selection.focusNode),
            text: selection.toString()
          };
        })
      ).toMatchObject({ inside: true, text: expect.stringContaining('src/first.ts') });
      await frame.locator('.unified-history-diff').click({ button: 'right' });
      const menuAction = page.getByRole('menuitem', { name: 'Select all', exact: true });
      await expect(menuAction).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(menuAction).toBeHidden();
      await page.keyboard.press('ArrowRight');
      await expect(frame.locator('.unified-history-diff')).toContainText(paths[1]);
      await captureScreenshot(page, `file-preview-diff-${width}.png`);
      const content = frame.locator('.unified-diff-content');
      for (const panel of ['#171e28', '#ffffff', '#263b32']) {
        await page.locator('html').evaluate((element, color) => {
          element.style.setProperty('--mar-ui-bg-panel', color);
        }, panel);
        const background = await frame
          .locator('.unified-history-diff')
          .evaluate((element) => getComputedStyle(element).backgroundColor);
        await expect(content).toHaveCSS('background-color', background);
      }
      await page.locator('html').evaluate((element) => {
        element.style.removeProperty('--mar-ui-bg-panel');
      });
      for (const [key, path] of [
        ['ArrowRight', paths[2]],
        ['ArrowRight', paths[0]],
        ['ArrowLeft', paths[2]],
        ['ArrowLeft', paths[1]],
        ['ArrowLeft', paths[0]]
      ] as const) {
        await page.keyboard.press(key);
        await expect(frame.locator('.unified-history-diff')).toContainText(path);
      }
      if (width >= 768) {
        await frame.getByRole('button', { name: 'More file actions' }).click();
        for (const [name, icon] of [
          ['Previous file', 'chevron-left'],
          ['Next file', 'chevron-right'],
          ['Previous change', 'chevron-up'],
          ['Next change', 'chevron-down'],
          ['Download diff', 'download']
        ] as const) {
          const item = frame.getByRole('menuitem', { name, exact: true });
          await expect(item.locator(`[data-mar-icon="${icon}"]`)).toBeVisible();
        }
      }
      await frame
        .getByRole(width >= 768 ? 'menuitem' : 'button', { name: 'Next file', exact: true })
        .click();
      await expect(frame.locator('.unified-history-diff')).toContainText(paths[1]);
      await page.keyboard.press('ArrowRight');
      await expect(frame.locator('.unified-history-diff')).toContainText(paths[2]);
      await page.keyboard.press('Control+f');
      const findInput = frame.locator('.inline-find-bar input');
      await findInput.fill('before');
      await expect(frame.locator('.inline-find-row')).toHaveCSS(
        'border-bottom-color',
        await frame
          .locator('.workspace-file-page-frame-header')
          .evaluate((el) => getComputedStyle(el).borderBottomColor)
      );
      await expect(frame.locator('.inline-find-count')).toContainText('1 / 1');
      await page.keyboard.press('Control+a');
      expect(
        await findInput.evaluate((element: HTMLInputElement) => ({
          from: element.selectionStart,
          to: element.selectionEnd
        }))
      ).toEqual({ from: 0, to: 6 });
      await page.keyboard.press('Enter');
      await page.keyboard.press('Shift+Enter');
      await expect(frame.locator('.inline-find-count')).toContainText('1 / 1');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowRight');
      await expect(findInput).toBeFocused();
      await expect(frame.locator('.unified-history-diff')).toContainText(paths[2]);
      await page.keyboard.press('Escape');
      await expect(findInput).toBeHidden();
      await page.keyboard.press('ArrowLeft');
      await expect(frame.locator('.unified-history-diff')).toContainText(paths[1]);
      const tabs = page.getByRole('tablist', { name: 'File preview tabs' }).getByRole('tab');
      await tabs.first().click();
      await expect(tabs.first()).toBeFocused();
      await page.keyboard.press('ArrowRight');
      await expect(tabs.nth(1)).toBeFocused();
      await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
      await page.keyboard.press('Enter');
      await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    } finally {
      await fixture.close();
    }
  });
}

for (const source of ['workspace', 'parent', 'unknown'] as const) {
  test(`submodule Ctrl+E uses ordinary editing only for a confirmed ${source} target`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    try {
      const reads: URL[] = [];
      const writes: unknown[] = [];
      await page.route('**/api/workspaces/workspace/changes?*', (route) =>
        route.fulfill({
          json: {
            ...(source === 'unknown'
              ? {}
              : { repositoryRoot: source === 'workspace' ? '/workspace' : '/parent' }),
            repositories: [
              {
                repositoryPath: 'packages/child',
                repositoryName: 'child',
                source: 'SUBMODULE',
                changes: [
                  {
                    path: 'src/main.ts',
                    state: 'UNSTAGED',
                    change: 'MODIFIED',
                    diffAvailable: true
                  }
                ]
              }
            ]
          }
        })
      );
      await page.route('**/api/workspaces/workspace/changes/diff?*', (route) => {
        const url = new URL(route.request().url());
        expect(url.searchParams.get('repositoryPath')).toBe('packages/child');
        expect(url.searchParams.get('path')).toBe('src/main.ts');
        return route.fulfill({
          json: { diff: { binary: false, text: '@@ -1 +1 @@\n-before\n+export const value = 1;' } }
        });
      });
      await page.route('**/api/workspaces/workspace/files/read?*', (route) => {
        reads.push(new URL(route.request().url()));
        return route.fulfill({
          json: {
            file: {
              encoding: 'utf-8',
              content: 'export const value = 1;',
              size: 23,
              nextOffset: null,
              revision: 'r1'
            }
          }
        });
      });
      await page.route('**/api/workspaces/workspace/files/write', (route) => {
        writes.push(route.request().postDataJSON());
        return route.fulfill({ json: { file: { revision: 'r2', size: 23 } } });
      });
      await page.goto(`${fixture.url}file-tabs.html?diff-navigation=1&submodule-source=1`);
      await page.getByRole('tab', { name: 'Git Changes', exact: true }).click();
      await page
        .getByRole('button', { name: 'View diff for packages/child/src/main.ts', exact: true })
        .click();
      const frame = page.locator('.workspace-file-page-frame:visible');
      await expect(frame.locator('.unified-history-diff')).toBeVisible();
      await expect(frame).toBeFocused();
      await page.keyboard.press('Control+e');
      const editor = frame.locator('.cm-content');
      await expect(editor).toBeVisible();
      await expect(frame).toBeFocused();
      await expect(page.locator('.workspace-file-tab-activate')).toHaveCount(2);
      expect(reads).toHaveLength(1);
      if (source !== 'workspace') {
        expect(reads[0]!.searchParams.get('path')).toBe('src/main.ts');
        expect(reads[0]!.searchParams.get('repositoryPath')).toBe('packages/child');
        await expect(frame.getByRole('button', { name: 'Edit file', exact: true })).toHaveCount(0);
        await expect(frame.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
        await expect(editor).not.toBeEditable();
        expect(writes).toHaveLength(0);
        return;
      }
      expect(reads[0]!.searchParams.get('path')).toBe('packages/child/src/main.ts');
      expect(reads[0]!.searchParams.has('repositoryPath')).toBe(false);
      if (!(await editor.isEditable()))
        await frame.getByRole('button', { name: 'Edit file', exact: true }).click();
      await expect(editor).toBeEditable();
      await editor.fill('export const value = 2;');
      await page
        .locator('#open-workspace-source')
        .evaluate((button: HTMLButtonElement) => button.click());
      await expect(page.locator('.workspace-file-tab-activate')).toHaveCount(2);
      await expect(editor).toContainText('value = 2');
      await page.locator('.workspace-file-tab-activate').first().click();
      await expect(frame.locator('.unified-history-diff')).toBeVisible();
      await page.keyboard.press('Control+e');
      await expect(editor).toContainText('value = 2');
      expect(reads).toHaveLength(1);
      await frame.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(frame.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
      expect(writes).toEqual([
        {
          nodeId: 'node',
          path: 'packages/child/src/main.ts',
          content: 'export const value = 2;',
          expectedRevision: createHash('sha256').update('export const value = 1;').digest('hex')
        }
      ]);
    } finally {
      await fixture.close();
    }
  });
}

for (const source of ['workspace', 'parent'] as const) {
  for (const path of ['src/main.ts', 'image.png']) {
    test(`standalone submodule ${path} waits for ${source} metadata and focuses its source`, async ({
      page
    }) => {
      const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
      let allowChanges!: () => void;
      const metadata = new Promise<void>((resolve) => (allowChanges = resolve));
      try {
        let changesRequests = 0;
        const fileRequests: URL[] = [];
        await page.route('**/api/workspaces/workspace/changes?*', async (route) => {
          changesRequests += 1;
          await metadata;
          await route.fulfill({
            json: {
              repositoryRoot: source === 'workspace' ? '/workspace' : '/parent',
              repositories: []
            }
          });
        });
        await page.route('**/api/workspaces/workspace/changes/diff?*', (route) =>
          route.fulfill({
            json: { diff: { text: '@@ -1 +1 @@\n-before\n+export const value = 1;' } }
          })
        );
        await page.route('**/api/workspaces/workspace/files/**', (route) => {
          fileRequests.push(new URL(route.request().url()));
          return path.endsWith('.png')
            ? route.fulfill({
                headers: { 'x-mar-image-resized': '0' },
                contentType: 'image/svg+xml',
                body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>'
              })
            : route.fulfill({
                json: {
                  file: {
                    encoding: 'utf-8',
                    content: 'export const value = 1;',
                    size: 23,
                    nextOffset: null,
                    revision: 'r1'
                  }
                }
              });
        });
        const parameters = new URLSearchParams({
          'submodule-source': '1',
          'standalone-submodule': '1',
          standaloneFile: '1',
          nodeId: 'node',
          workspaceId: 'workspace',
          fileTabKind: 'WORKTREE_DIFF',
          repositoryPath: 'packages/child',
          path
        });
        await page.goto(`${fixture.url}file-tabs.html?${parameters}`);
        await page.locator('#open-standalone-submodule').click();
        const frame = page.locator('.workspace-file-page-frame:visible');
        if (!path.endsWith('.png')) {
          await expect(frame.locator('.unified-history-diff')).toBeVisible();
          await expect(frame).toBeFocused();
          await page.keyboard.press('Control+e');
        }
        await expect.poll(() => changesRequests).toBe(1);
        expect(fileRequests).toHaveLength(0);
        allowChanges();
        if (path.endsWith('.png')) {
          await expect(frame.locator('img')).toBeVisible();
          await expect(frame).toBeFocused();
        } else {
          await expect(frame.locator('.cm-content')).toBeVisible();
          await expect(frame).toBeFocused();
          const save = frame.getByRole('button', { name: 'Save', exact: true });
          const edit = frame.getByRole('button', { name: 'Edit file', exact: true });
          await expect(save).toHaveCount(0);
          if (source === 'workspace') {
            await edit.click();
            await expect(save).toBeVisible();
          } else {
            await expect(edit).toHaveCount(0);
          }
        }
        expect(fileRequests).toHaveLength(1);
        expect(fileRequests[0]!.searchParams.get('path')).toBe(
          source === 'workspace' ? `packages/child/${path}` : path
        );
        expect(fileRequests[0]!.searchParams.get('repositoryPath')).toBe(
          source === 'workspace' ? null : 'packages/child'
        );
      } finally {
        allowChanges();
        await fixture.close();
      }
    });
  }
}

for (const kind of ['symbol', 'file', 'markdown'] as const) {
  for (const cancelled of [false, true]) {
    test(`submodule Diff ${kind} navigation keeps its source identity (cancelled=${cancelled})`, async ({
      page
    }) => {
      const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
      let allowChanges!: () => void;
      const metadata = new Promise<void>((resolve) => (allowChanges = resolve));
      try {
        let changesRequests = 0;
        const navigationPaths: string[] = [];
        const markdownRequests: Array<{
          reference: {
            value: string;
            from: number;
            to: number;
            sourceContext: { text: string; position: number };
          };
        }> = [];
        const afterText =
          kind === 'markdown'
            ? '[guide reference][guide]\n\n[guide]: ./target.txt\n\n```md\n[code sample](./fake.txt)\n```'
            : kind === 'symbol'
              ? 'export const value = 1;'
              : 'import "./target";';
        const needle =
          kind === 'markdown' ? 'guide reference' : kind === 'symbol' ? 'value' : './target';
        const path = kind === 'markdown' ? 'docs/guide.md' : 'src/main.ts';
        const afterLines = afterText.split('\n');
        await page.route('**/api/workspaces/workspace/changes?*', async (route) => {
          changesRequests += 1;
          await metadata;
          await route.fulfill({ json: { repositoryRoot: '/workspace', repositories: [] } });
        });
        await page.route('**/api/workspaces/workspace/changes/diff?*', (route) =>
          route.fulfill({
            json: {
              diff: {
                binary: false,
                text: `@@ -1 +1,${afterLines.length} @@\n-before\n+${afterLines.join('\n+')}`,
                afterText
              }
            }
          })
        );
        await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
          route.fulfill({
            json: {
              file: {
                encoding: 'utf-8',
                content: afterText,
                size: afterText.length,
                revision: 'r1',
                nextOffset: null
              }
            }
          })
        );
        await page.route('**/api/workspaces/workspace/symbols/definition*', (route) => {
          const request = route.request();
          if (kind === 'markdown' && request.method() === 'POST')
            markdownRequests.push(request.postDataJSON());
          navigationPaths.push(
            request.method() === 'POST'
              ? (request.postDataJSON() as { path: string }).path
              : new URL(request.url()).searchParams.get('path')!
          );
          return route.fulfill({
            json: {
              definition: {
                state: 'READY',
                targets: [],
                references: [],
                paths: [],
                truncated: false
              }
            }
          });
        });
        const parameters = new URLSearchParams({
          'submodule-source': '1',
          'submodule-navigation': '1',
          'standalone-submodule': '1',
          standaloneFile: '1',
          nodeId: 'node',
          workspaceId: 'workspace',
          fileTabKind: 'WORKTREE_DIFF',
          repositoryPath: 'packages/child',
          path
        });
        await page.goto(`${fixture.url}file-tabs.html?${parameters}`);
        if (cancelled) {
          await page.locator('#open-other-source').click();
          await expect(page.locator('.cm-content')).toBeVisible();
        }
        await page
          .locator('#open-standalone-submodule')
          .evaluate((button: HTMLButtonElement) => button.click());
        const frame = page.locator('.workspace-file-page-frame:visible');
        if (kind === 'markdown') {
          const sample = frame
            .locator('[data-diff-line-content]')
            .filter({ hasText: './fake.txt' });
          const point = await navigationPoint(sample, './fake.txt');
          await page.keyboard.down('Control');
          await page.mouse.move(point.x, point.y);
          await expect(frame.locator('.diff-code-navigation-target')).toHaveCount(0);
          await page.mouse.click(point.x, point.y);
          await page.keyboard.up('Control');
          expect(changesRequests).toBe(0);
        }
        const line = frame.locator('[data-diff-line-content]').filter({ hasText: afterLines[0]! });
        await expect(line).toBeVisible();
        const point = await line.evaluate((element, text) => {
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
            const offset = node.textContent!.indexOf(text);
            if (offset < 0) continue;
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + text.length);
            const rectangle = range.getBoundingClientRect();
            return { x: rectangle.x + rectangle.width / 2, y: rectangle.y + rectangle.height / 2 };
          }
          throw new Error('Navigation token was not found');
        }, needle);
        await page.keyboard.down('Control');
        await page.mouse.click(point.x, point.y);
        await page.keyboard.up('Control');
        await expect.poll(() => changesRequests).toBe(1);
        if (cancelled) {
          await page.getByRole('tab', { name: 'other.ts', exact: true }).click();
          await expect(frame.locator('.cm-content')).toBeVisible();
          await expect(
            page.locator('.workspace-file-tab-activate[aria-selected="true"]')
          ).toContainText('other.ts');
        }
        const metadataResponse = page.waitForResponse('**/api/workspaces/workspace/changes?*');
        allowChanges();
        await (await metadataResponse).finished();
        if (cancelled) {
          await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          );
          expect(navigationPaths).toEqual([]);
          await expect(
            page.locator('.workspace-file-tab-activate[aria-selected="true"]')
          ).toContainText('other.ts');
        } else {
          await expect.poll(() => navigationPaths.length).toBeGreaterThan(0);
          expect(navigationPaths.every((source) => source === `packages/child/${path}`)).toBe(true);
          if (kind === 'markdown') {
            expect(markdownRequests).toHaveLength(1);
            const { reference } = markdownRequests[0]!;
            const { text, position } = reference.sourceContext;
            expect(text).toBe(afterText);
            expect(reference.value).toBe('./target.txt');
            expect(position).toBeGreaterThanOrEqual(reference.from);
            expect(position).toBeLessThan(reference.to);
            expect(text.slice(reference.from, reference.to)).toBe(afterLines[0]);
          }
        }
      } finally {
        allowChanges();
        await fixture.close();
      }
    });
  }
}

test('closing a background file tab preserves the pending foreground code navigation', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  const reply = Promise.withResolvers<void>();
  try {
    await page.route('**/api/workspaces/workspace/files/read?*', (route) => {
      const path = new URL(route.request().url()).searchParams.get('path');
      const content = path === 'source.ts' ? 'import "./target";' : 'export {};';
      return route.fulfill({
        json: {
          file: {
            encoding: 'utf-8',
            content,
            size: content.length,
            revision: 'r1',
            nextOffset: null
          }
        }
      });
    });
    const endpoint = '**/api/workspaces/workspace/symbols/definition';
    await page.route(endpoint, async (route) => {
      await reply.promise;
      await route.fulfill({
        json: {
          definition: {
            state: 'READY',
            targets: [],
            paths: [{ path: 'target.ts', line: 1 }],
            truncated: false
          }
        }
      });
    });
    await page.goto(`${fixture.url}file-tabs.html?navigation-ownership`);
    await page.getByRole('button', { name: 'Open navigation fixture tabs' }).click();
    const tab = (name: string) => page.getByRole('tab', { name, exact: true });
    await expect(tab('source.ts')).toHaveAttribute('aria-selected', 'true');

    const sourceLine = page.locator('.workspace-file-page-frame:visible .cm-line').filter({
      hasText: 'import "./target";'
    });
    await page.keyboard.down('Control');
    await sourceLine.hover({ position: { x: 95, y: 8 } });
    const symbol = sourceLine.locator('.cm-code-navigation-target');
    await expect(symbol).toHaveText('./target');
    const request = page.waitForRequest(endpoint);
    await symbol.click();
    await page.keyboard.up('Control');
    expect((await request).postDataJSON()).toMatchObject({ path: 'source.ts' });

    await tab('background.ts').locator('..').locator('.workspace-file-tab-close').click();
    await expect(page.getByRole('tablist')).toHaveCount(0);
    await expect(page.locator('.file-preview-header h2')).toHaveText('source.ts');
    await expect(page.locator('.workspace-file-tabs:focus-within')).toBeVisible();
    reply.resolve();
    await expect(tab('target.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.workspace-file-page-frame:visible .cm-line')).toHaveText(
      'export {};'
    );
    const marker = await page.locator('.cm-editor:visible').evaluate((editor) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-text-muted)';
      editor.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    await expect(page.locator('.cm-code-navigation-destination:visible')).toHaveCSS(
      'box-shadow',
      `${marker} 3px 0px 0px 0px inset`
    );
  } finally {
    reply.resolve();
    await fixture.close();
  }
});

for (const [entry, input] of [
  ['Files', 'keyboard'],
  ['Files', 'pointer'],
  ['Git Diff', 'keyboard'],
  ['Git Diff', 'pointer']
] as const) {
  test(`Opening from ${entry} by ${input} focuses the file page without flashing the dialog outline`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    try {
      await page.route('**/api/workspaces/workspace/changes?*', (route) =>
        route.fulfill({
          json: {
            repositories: [
              {
                repositoryPath: '',
                repositoryName: 'project',
                source: 'ROOT',
                changes: [
                  {
                    path: 'src/first.ts',
                    state: 'UNSTAGED',
                    change: 'MODIFIED',
                    diffAvailable: true
                  }
                ]
              }
            ]
          }
        })
      );
      await page.route('**/api/workspaces/workspace/changes/diff?*', (route) =>
        route.fulfill({ json: { diff: { binary: false, text: '@@ -1 +1 @@\n-before\n+after' } } })
      );
      await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
        route.fulfill({
          json: {
            file: { encoding: 'utf-8', size: 4, content: 'file', nextOffset: null, revision: 'r1' }
          }
        })
      );
      await page.goto(`${fixture.url}file-tabs.html?diff-navigation=1&submodule-source=1`);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const pausedEntrance = await page.addStyleTag({
        content: `
          .mar-ui-dialog-overlay[open]:not([data-closing]) {
            animation-delay: -75ms !important;
            animation-play-state: paused !important;
          }
        `
      });
      if (entry === 'Git Diff') await page.getByRole('tab', { name: 'Git Changes' }).click();
      const opener = page.getByRole('button', {
        name: entry === 'Git Diff' ? 'View diff for src/first.ts' : 'Open source through Files'
      });
      if (input === 'keyboard') {
        await opener.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(opener).toBeFocused();
        await page.keyboard.press('Enter');
      } else await opener.click();
      const dialog = page.locator('.file-preview-surface');
      const overlay = page.locator('.mar-ui-dialog-overlay[open]').filter({ has: dialog });
      await expect(overlay).toHaveCSS('animation-play-state', 'paused');
      await expect(dialog).toHaveCSS('outline-style', 'none');
      await expect(dialog.locator('.workspace-file-page-frame')).toBeFocused();
      const tab = dialog.getByRole('button', { name: 'Close file window', exact: true });
      await tab.focus();
      if (input === 'keyboard') {
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
      }
      await expect(tab).toBeFocused();
      if (input === 'keyboard') {
        expect(
          await tab.evaluate((element) => {
            const { outlineStyle, outlineWidth } = getComputedStyle(element);
            return (
              element.matches(':focus-visible') &&
              outlineStyle !== 'none' &&
              Number.parseFloat(outlineWidth) > 0
            );
          })
        ).toBe(true);
      }
      const finishedEntrance = await overlay.evaluate(async (element) => {
        const paused = element
          .getAnimations()
          .filter((animation) => animation.playState === 'paused');
        paused.forEach((animation) => animation.finish());
        await Promise.all(paused.map((animation) => animation.finished));
        return paused.length > 0;
      });
      expect(finishedEntrance).toBe(true);
      await expect(tab).toBeFocused();
      await pausedEntrance.evaluate((style) => (style as HTMLStyleElement).remove());
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
    } finally {
      await fixture.close();
    }
  });
}

for (const kind of ['worktree', 'history']) {
  test(`Git format preview restores actual focus when reopening ${kind}`, async ({ page }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    let popup: Page | undefined;
    try {
      await page.context().route('**/api/workspaces/workspace/**/content?*', (route) =>
        route.fulfill({
          headers: { 'x-mar-image-resized': '0' },
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="2000"><rect width="1200" height="2000" fill="navy"/></svg>'
        })
      );
      await page.goto(`${fixture.url}file-tabs.html?format-focus-launcher=${kind}`);
      const popupPromise = page.waitForEvent('popup');
      await page.getByRole('button', { name: 'Open Git format preview window' }).click();
      popup = await popupPromise;
      await popup.waitForLoadState('domcontentloaded');
      const source = popup.locator('#git-format-source');
      const frame = popup.locator('.workspace-file-page-frame:visible');
      await source.click();
      await expect(source).toHaveAttribute('data-completed-opens', '1');
      await expect(frame).toBeFocused();
      await expect(frame.locator('img')).toBeVisible();
      await expect
        .poll(() => frame.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBe(1200);
      const originalFrame = await frame.elementHandle();
      await expect(popup.getByRole('tablist')).toHaveCount(0);
      const tabs = popup.locator('.workspace-file-tab-panel');
      await expect(tabs).toHaveCount(1);
      const originalTab = await tabs.first().elementHandle();
      await source.focus();
      await expect(source).toBeFocused();
      await popup.keyboard.press('Enter');
      await expect(source).toHaveAttribute('data-completed-opens', '2');
      await expect(frame).toBeFocused();
      await expect(tabs).toHaveCount(1);
      await expect(tabs.first()).toBeVisible();
      expect(
        await tabs.first().evaluate((element, original) => element === original, originalTab)
      ).toBe(true);
      expect(await frame.evaluate((element, original) => element === original, originalFrame)).toBe(
        true
      );
      await expect(frame.locator('img')).toBeVisible();
      expect(popup.isClosed()).toBe(false);
      const popupClosed = popup.waitForEvent('close');
      const closeShortcut = popup.keyboard.press('Alt+w').then(
        () => undefined,
        (error: unknown) => error
      );
      await popupClosed;
      const closeError = await closeShortcut;
      if (closeError !== undefined && !popup.isClosed()) throw closeError;
      expect(popup.isClosed()).toBe(true);
    } finally {
      if (popup && !popup.isClosed()) await popup.close();
      await fixture.close();
    }
  });
}

test('File preview overlay stays bounded, modal, and stable across viewport changes', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.setViewportSize({ width: 1920, height: 1200 });
    await page.goto(`${fixture.url}file-tabs.html`);
    const surface = page.locator('.file-preview-surface.mar-ui-dialog');
    const dialog = page.getByRole('dialog');
    const tabs = page.getByRole('tab');
    await expect(surface).toBeVisible();
    await expect(dialog).toHaveCount(1);
    await expect(page.getByRole('region', { name: 'File preview tabs' })).toBeVisible();
    await expect(page.locator('.workspace-file-tabs')).not.toHaveAttribute('role', 'dialog');
    await expect(page.locator('html')).not.toHaveClass(/file-preview-open/);
    await expect(page.locator('body')).not.toHaveClass(/file-preview-open/);

    const expectBounds = async (expected: {
      x: number;
      y: number;
      width: number;
      height: number;
    }) => {
      await expect
        .poll(async () => {
          const bounds = await surface.boundingBox();
          return bounds === null
            ? null
            : {
                x: Math.round(bounds.x),
                y: Math.round(bounds.y),
                width: Math.round(bounds.width),
                height: Math.round(bounds.height)
              };
        })
        .toEqual(expected);
    };
    const expectFlushChrome = async () => {
      await expect
        .poll(() =>
          surface.evaluate((element) => {
            const outer = element.getBoundingClientRect();
            const inner = element.querySelector('.workspace-file-tabs')!.getBoundingClientRect();
            const style = getComputedStyle(element);
            return [
              inner.left - outer.left - parseFloat(style.borderLeftWidth),
              inner.top - outer.top - parseFloat(style.borderTopWidth),
              outer.right - inner.right - parseFloat(style.borderRightWidth),
              outer.bottom - inner.bottom - parseFloat(style.borderBottomWidth)
            ].map(Math.round);
          })
        )
        .toEqual([0, 0, 0, 0]);
      const content = page.locator('.workspace-file-page-frame-content:visible');
      for (const side of ['top', 'right', 'bottom', 'left']) {
        await expect(content).toHaveCSS(`padding-${side}`, '0px');
      }
    };

    await expectBounds({ x: 240, y: 120, width: 1440, height: 960 });
    await expectFlushChrome();
    await captureScreenshot(page, 'file-preview-overlay-1920x1200.png');
    await page.getByRole('button', { name: 'Finish loading', exact: true }).click();
    await page.getByText('Content of Long project file-1.txt', { exact: true }).click();
    await expect(surface).toBeVisible();
    await page.mouse.move(300, 300);
    await page.mouse.down();
    await page.mouse.move(12, 12);
    await page.mouse.up();
    await expect(surface).toBeVisible();
    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'false';
    });
    await page.mouse.click(12, 12);
    await expect(surface).toBeVisible();
    await expect(tabs).toHaveCount(12);
    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'true';
    });
    await page.mouse.click(12, 12);
    await expect(surface).toHaveCount(0);
    await expect(page.getByText('Files closed')).toBeVisible();
    await page.getByRole('button', { name: 'Reopen file previews' }).click();
    await expect(surface).toBeVisible();
    await expect(tabs).toHaveCount(12);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expectBounds({ x: 16, y: 16, width: 1248, height: 768 });
    await expectFlushChrome();
    await expect(tabs).toHaveCount(12);
    await captureScreenshot(page, 'file-preview-overlay-1280x800.png');
    await page.setViewportSize({ width: 390, height: 844 });
    await expectBounds({ x: 0, y: 0, width: 390, height: 844 });
    await expectFlushChrome();
    await expect(tabs).toHaveCount(12);
    await captureScreenshot(page, 'file-preview-overlay-390x844.png');

    const background = page.locator('#file-tabs-background-action');
    await background.evaluate((button) => button.focus());
    await expect(background).not.toBeFocused();
    await tabs.first().focus();
    for (const key of ['Tab', 'Shift+Tab']) {
      let contentStops = 0;
      for (let index = 0; index < 30; index += 1) {
        await page.keyboard.press(key);
        // Native modality can include the dialog itself or a browser-chrome stop, but not background controls.
        const focus = await dialog.evaluate((element) => {
          const active = document.activeElement;
          if (active === document.body) return 'browser';
          if (active === element) return 'dialog';
          return element.contains(active) ? 'content' : 'outside';
        });
        expect(focus).not.toBe('outside');
        if (focus === 'content') contentStops++;
      }
      expect(contentStops).toBeGreaterThan(1);
    }
    await tabs.first().focus();

    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'false';
    });
    await page.keyboard.press('Alt+w');
    await expect(tabs).toHaveCount(12);
    await expect(surface).toBeVisible();

    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'true';
    });
    await page.keyboard.press('Alt+w');
    await expect(tabs).toHaveCount(11);
    await expect(surface).toBeVisible();

    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'false';
    });
    await page.keyboard.press('Escape');
    await expect(surface).toBeVisible();
    await expect(tabs).toHaveCount(11);

    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'true';
    });
    await page.keyboard.press('Escape');
    await expect(page.getByText('Files closed')).toBeVisible();
    await expect(surface).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/file-preview-open/);
    await expect(page.locator('body')).not.toHaveClass(/file-preview-open/);
  } finally {
    await fixture.close();
  }
});

for (const [width, action] of [
  [1280, 'Escape'],
  [1280, 'mask'],
  [390, 'button'],
  [390, 'last-tab'],
  [390, 'back']
] as const) {
  test(`File preview finishes its exit before releasing tabs: ${action} at ${width}px`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    try {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto(`${fixture.url}file-tabs.html`);
      const surface = page.locator('.file-preview-surface.mar-ui-dialog');
      const overlay = page.locator('.mar-ui-dialog-overlay').filter({ has: surface });
      await expect(surface).toBeVisible();
      if (action === 'last-tab') {
        for (let index = 0; index < 11; index += 1) {
          await page.locator('.workspace-file-tab-close').first().click();
        }
        await expect(page.getByRole('tab')).toHaveCount(0);
        await expect(
          page.locator('.workspace-file-single-close .workspace-file-window-close')
        ).toBeVisible();
      }
      await expect
        .poll(() => overlay.evaluate((element) => element.getAnimations().length))
        .toBe(0);
      if (action === 'back') {
        const baseHistoryLength = Number(
          await page.locator('html').getAttribute('data-file-tabs-base-history-length')
        );
        await expect
          .poll(() =>
            page.evaluate(() =>
              Object.hasOwn(
                (window.history.state as Record<string, unknown> | null) ?? {},
                '__marTemporaryLayer'
              )
            )
          )
          .toBe(true);
        await expect
          .poll(() => page.evaluate(() => window.history.length))
          .toBe(baseHistoryLength + 1);
      }
      await overlay.evaluate((element) => {
        let exitAnimation: Animation | undefined;
        let exitStartedAt: number | null = null;
        element.addEventListener('animationstart', (event) => {
          if (!(event instanceof AnimationEvent) || event.target !== element) return;
          const state = document.documentElement.dataset;
          state.fileTabsExitCount = String(
            element.querySelectorAll('.workspace-file-tab-panel').length
          );
          state.fileTabsExitInert = String(
            element.querySelector('.workspace-file-tabs')?.hasAttribute('inert')
          );
          exitAnimation = element
            .getAnimations()
            .find(
              (animation) =>
                animation.effect instanceof KeyframeEffect && animation.effect.target === element
            );
          const now = document.timeline.currentTime;
          exitStartedAt = typeof now === 'number' ? now : null;
          state.fileTabsExitAnimationName = event.animationName;
          state.fileTabsExitStartElapsedTime = String(event.elapsedTime);
          state.fileTabsExitStartTimelineTime = String(now);
          state.fileTabsExitAnimationStartTime = String(exitAnimation?.startTime ?? null);
          state.fileTabsExitAnimationDuration = String(
            exitAnimation?.effect?.getComputedTiming().duration ?? null
          );
          state.fileTabsExitAnimationDelay = String(
            exitAnimation?.effect?.getTiming().delay ?? null
          );
          state.fileTabsExitAnimationCurrentTime = String(exitAnimation?.currentTime ?? null);
          void exitAnimation?.finished.then(
            () => {
              state.fileTabsExitEnded = 'true';
            },
            () => {
              state.fileTabsExitCancelled = 'true';
            }
          );
        });
        element.addEventListener('animationcancel', (event) => {
          if (!(event instanceof AnimationEvent) || event.target !== element) return;
          const state = document.documentElement.dataset;
          const now = document.timeline.currentTime;
          state.fileTabsExitCancelled = 'true';
          state.fileTabsExitCancelName = event.animationName;
          state.fileTabsExitCancelElapsedTime = String(event.elapsedTime);
          state.fileTabsExitCancelTimelineTime = String(now);
          state.fileTabsExitCancelTimelineDelta = String(
            typeof now === 'number' && exitStartedAt !== null ? now - exitStartedAt : null
          );
          state.fileTabsExitCancelAnimationStartTime = String(exitAnimation?.startTime ?? null);
          state.fileTabsExitCancelAnimationCurrentTime = String(exitAnimation?.currentTime ?? null);
          state.fileTabsExitCancelAnimationDuration = String(
            exitAnimation?.effect?.getComputedTiming().duration ?? null
          );
          state.fileTabsExitCancelTarget = 'overlay';
        });
        element.addEventListener('animationend', (event) => {
          if (event.target === element) document.documentElement.dataset.fileTabsExitEnded = 'true';
        });
      });
      if (action === 'mask') {
        await page.evaluate(() => {
          document.documentElement.dataset.fileTabsCloseAllowed = 'false';
        });
        await page.locator('.mar-ui-dialog-overlay[open]').click({ position: { x: 4, y: 4 } });
        await expect(page.getByRole('tab')).toHaveCount(12);
        await expect(surface).toBeVisible();
        await page.evaluate(() => {
          document.documentElement.dataset.fileTabsCloseAllowed = 'true';
        });
        await page.locator('.mar-ui-dialog-overlay[open]').click({ position: { x: 4, y: 4 } });
      } else if (action === 'Escape') await page.keyboard.press('Escape');
      else if (action === 'back') await page.evaluate(() => window.history.back());
      else if (action === 'last-tab') await page.keyboard.press('Alt+w');
      else await page.locator('.workspace-file-window-close').click();
      await expect(page.getByText('Files closed')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute(
        'data-file-tabs-exit-count',
        action === 'last-tab' ? '1' : '12'
      );
      await expect(page.locator('html')).toHaveAttribute('data-file-tabs-exit-inert', 'true');
      await expect(page.locator('html')).toHaveAttribute('data-file-tabs-exit-ended', 'true');
      await expect(surface).toHaveCount(0);
      await expect(overlay).toHaveCount(0);
      await page.locator('#reopen-file-tabs').click();
      await expect(page.getByRole('tab')).toHaveCount(12);
      await expect(page.locator('.workspace-file-tabs')).not.toHaveAttribute('inert');
    } finally {
      await fixture.close();
    }
  });
}

test('Window presentation remains full-screen without a Dialog', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${fixture.url}file-tabs.html?presentation=window`);
    const windowSurface = page.locator('.workspace-file-tabs');
    await expect(windowSurface).toHaveAttribute('role', 'region');
    await expect(page.locator('.mar-ui-dialog-overlay[open]')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('html')).toHaveClass(/file-preview-open/);
    await expect(page.locator('body')).toHaveClass(/file-preview-open/);
    await expect(page.locator('html')).toHaveCSS('overflow', 'hidden');
    await expect(page.locator('body')).toHaveCSS('overflow', 'hidden');

    const expectWindowBounds = async (width: number, height: number) => {
      const bounds = await windowSurface.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeCloseTo(0, 0);
      expect(bounds!.y).toBeCloseTo(0, 0);
      expect(bounds!.width).toBeCloseTo(width, 0);
      expect(bounds!.height).toBeCloseTo(height, 0);
    };
    await expectWindowBounds(1280, 800);
    await captureScreenshot(page, 'file-preview-window-1280x800.png');
    await page.setViewportSize({ width: 390, height: 844 });
    await expectWindowBounds(390, 844);
    await expect(page.getByRole('tab')).toHaveCount(12);

    await page.keyboard.press('Escape');
    await expect(page.getByText('Files closed')).toBeVisible();
    await expect(windowSurface).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/file-preview-open/);
    await expect(page.locator('body')).not.toHaveClass(/file-preview-open/);
  } finally {
    await fixture.close();
  }
});

test('Empty window locks document scrolling until it is unmounted', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/empty-file-window.html');
  try {
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await page.goto(`${fixture.url}empty-file-window.html`);
    for (const target of ['html', 'body']) {
      await expect(page.locator(target)).toHaveClass(/file-preview-open/);
      await expect(page.locator(target)).toHaveCSS('overflow', 'hidden');
    }
    await page.locator('#unmount-empty-window').evaluate((button: HTMLElement) => button.click());
    for (const target of ['html', 'body']) {
      await expect(page.locator(target)).not.toHaveClass(/file-preview-open/);
      await expect(page.locator(target)).not.toHaveCSS('overflow', 'hidden');
    }
    expect(requests.some((url) => url.includes('file-preview.css'))).toBe(false);
  } finally {
    await fixture.close();
  }
});

test('Mobile Back closes one preview layer and restores its history state', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${fixture.url}file-tabs.html`);
    const baseState = await page.locator('html').getAttribute('data-file-tabs-base-history-state');
    const baseHistoryLength = Number(
      await page.locator('html').getAttribute('data-file-tabs-base-history-length')
    );
    const expectOneLayer = async () => {
      await expect
        .poll(() =>
          page.evaluate(() =>
            Object.hasOwn(
              (window.history.state as Record<string, unknown> | null) ?? {},
              '__marTemporaryLayer'
            )
          )
        )
        .toBe(true);
      expect(await page.evaluate(() => window.history.length)).toBe(baseHistoryLength + 1);
    };
    const expectRestoredHistory = async () => {
      await expect
        .poll(() => page.evaluate(() => JSON.stringify(window.history.state ?? null)))
        .toBe(baseState);
      expect(
        await page.evaluate(() =>
          Object.hasOwn(
            (window.history.state as Record<string, unknown> | null) ?? {},
            '__marTemporaryLayer'
          )
        )
      ).toBe(false);
    };

    await expect(page.getByRole('dialog')).toBeVisible();
    await expectOneLayer();
    await page.evaluate(() => window.history.back());
    await expect(page.getByText('Files closed')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expectRestoredHistory();

    await page.getByRole('button', { name: 'Reopen file previews' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(12);
    await expectOneLayer();
    await page.evaluate(() => window.history.back());
    await expect(page.getByText('Files closed')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expectRestoredHistory();
  } finally {
    await fixture.close();
  }
});

async function navigationPoint(line: import('@playwright/test').Locator, text: string) {
  return line.evaluate((element, needle) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const offset = node.textContent!.indexOf(needle);
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + needle.length);
      const rectangle = range.getBoundingClientRect();
      return { x: rectangle.x + rectangle.width / 2, y: rectangle.y + rectangle.height / 2 };
    }
    throw new Error('Navigation token was not found');
  }, text);
}

for (const [member, path, source, token] of [
  [
    'markdown link',
    'docs/guide.md',
    '[guide](./target.txt)\n\nGuide prose words.\n\n[example label][sample]\n\n```md\n[sample]: ./example.txt\n```\n',
    'guide'
  ],
  ['plain text', 'notes.txt', 'guide target prose\n', 'guide'],
  ['absolute TypeScript import', 'src/absolute.ts', 'import "/assets/config.js";\n', 'config']
] as const) {
  test(`Code navigation only offers targets on ${member} source lines`, async ({ page }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    const requests: string[] = [];
    let truncatedResponse = false;
    try {
      await page.route('**/api/workspaces/workspace/files/read?*', (route) => {
        const requested = new URL(route.request().url()).searchParams.get('path');
        const content = requested === path ? source : 'export {};';
        return route.fulfill({
          json: {
            file: {
              encoding: 'utf-8',
              content,
              size: content.length,
              revision: 'r1',
              nextOffset: null
            }
          }
        });
      });
      await page.route('**/api/workspaces/workspace/symbols/definition*', (route) => {
        requests.push(route.request().method());
        return route.fulfill({
          json: {
            definition: {
              state: 'READY',
              targets: [],
              references: [],
              paths: truncatedResponse ? [{ path: 'docs/target.txt', line: 1, kind: 'file' }] : [],
              truncated: truncatedResponse
            }
          }
        });
      });
      await page.goto(
        `${fixture.url}file-tabs.html?navigation-ownership&navigation-any-file=${encodeURIComponent(path)}`
      );
      await page.locator('#open-navigation-path').click();
      const frame = page.locator('.workspace-file-page-frame:visible');
      if (path.endsWith('.md')) {
        await expect(frame.getByRole('link', { name: 'guide', exact: true })).toBeVisible();
        await frame.getByRole('button', { name: 'Edit file', exact: true }).click();
      }
      const line = frame.locator('.cm-line').filter({ hasText: token });
      await expect(line.first()).toBeVisible();
      if (path.endsWith('.md')) {
        const link = frame.locator('.cm-line').filter({ hasText: '[guide](./target.txt)' });
        const linkPoint = await navigationPoint(link, './target.txt');
        await page.keyboard.down('Control');
        await page.mouse.move(linkPoint.x, linkPoint.y);
        await expect(frame.locator('.cm-code-navigation-target')).toHaveText('./target.txt');
        await page.mouse.click(linkPoint.x, linkPoint.y);
        await page.keyboard.up('Control');
        await expect.poll(() => requests).toEqual(['POST']);

        // Labels, prose and reference definitions in code are not file targets.
        requests.splice(0);
        for (const [row, token] of [
          ['[guide](./target.txt)', 'guide'],
          ['Guide prose words.', 'prose'],
          ['[example label][sample]', 'example label']
        ] as const) {
          const textLine = frame.locator('.cm-line').filter({ hasText: row });
          const point = await navigationPoint(textLine, token);
          await page.keyboard.down('Control');
          await page.mouse.move(point.x, point.y);
          await expect(frame.locator('.cm-code-navigation-target')).toHaveCount(0);
          await page.mouse.click(point.x, point.y);
          await page.keyboard.up('Control');
          expect(requests).toEqual([]);
        }

        // An incomplete response does not auto-open its only visible result.
        truncatedResponse = true;
        await page.keyboard.down('Control');
        await page.mouse.click(linkPoint.x, linkPoint.y);
        await page.keyboard.up('Control');
        await expect(
          frame.getByText(
            'The navigation result limit was reached. Matches may have been omitted.',
            { exact: true }
          )
        ).toBeVisible();
        const candidate = frame.getByRole('option', { name: /docs\/target\.txt/ });
        await expect(candidate).toBeVisible();
        await candidate.click();
        await expect(page.getByRole('tab', { name: /target\.txt/ })).toHaveAttribute(
          'aria-selected',
          'true'
        );
      } else {
        const wordPoint = await navigationPoint(line.first(), token);
        await page.keyboard.down('Control');
        await page.mouse.move(wordPoint.x, wordPoint.y);
        await expect(frame.locator('.cm-code-navigation-target')).toHaveCount(0);
        await page.mouse.click(wordPoint.x, wordPoint.y);
        await page.keyboard.up('Control');
        await expect(frame.locator('.file-navigation-dropdown')).toHaveCount(0);
        await expect(frame.locator('.cm-code-navigation-destination')).toHaveCount(0);
        expect(requests).toEqual([]);
      }
    } finally {
      await fixture.close();
    }
  });
}

test('code navigation refreshes available candidates silently and confirms an empty result', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  const staleEmpty = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let requests = 0;
  try {
    await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
      route.fulfill({
        json: {
          file: {
            encoding: 'utf-8',
            content: 'findThing();',
            size: 12,
            revision: 'r1',
            nextOffset: null
          }
        }
      })
    );
    await page.route('**/api/workspaces/workspace/symbols/definition?*', async (route) => {
      const attempt = ++requests;
      if (attempt === 2) await staleEmpty.promise;
      if (attempt >= 3) await refresh.promise;
      await route.fulfill({
        json: {
          definition: {
            state: attempt < 3 ? 'STALE' : 'READY',
            targets: attempt === 1 ? [{ path: 'deleted.ts', line: 1, kind: 'function' }] : [],
            truncated: attempt === 2
          }
        }
      });
    });
    await page.goto(
      `${fixture.url}file-tabs.html?navigation-ownership&navigation-any-file=source.ts`
    );
    await page.locator('#open-navigation-path').click();
    const frame = page.locator('.workspace-file-page-frame:visible');
    const line = frame.locator('.cm-line').filter({ hasText: 'findThing();' });
    await expect(line).toBeVisible();
    const point = await navigationPoint(line, 'findThing');
    await page.keyboard.down('Control');
    await page.mouse.move(point.x, point.y);
    await expect(frame.locator('.cm-code-navigation-target')).toHaveText('findThing');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Control');
    const target = frame.getByRole('option', { name: /deleted\.ts/ });
    await expect(target).toBeVisible();
    await expect(target).toBeEnabled();
    const status = frame.locator('.file-navigation-dropdown').getByRole('status');
    await expect(status).toBeEmpty();
    await expect(
      frame.getByText('The navigation result limit was reached.', { exact: false })
    ).toHaveCount(0);
    const empty = frame.getByText('No matching symbols found', { exact: true });
    const searching = frame.getByText('Searching for navigation targets…', { exact: true });
    await expect(empty).toHaveCount(0);
    staleEmpty.resolve();
    await expect(target).toHaveCount(0);
    await expect(searching).toBeVisible();
    await expect(status).toHaveText('Searching for navigation targets…');
    await expect(empty).toHaveCount(0);
    refresh.resolve();
    await expect(empty).toBeVisible();
    await expect(status).toHaveText('No matching symbols found');
    await expect(searching).toHaveCount(0);
    expect(requests).toBe(3);
  } finally {
    staleEmpty.resolve();
    refresh.resolve();
    await fixture.close();
  }
});

test('long UTF-8 source lines submit one bounded window that still contains the link', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  const bodies: Array<{
    path: string;
    reference: {
      value: string;
      sourceContext: { text: string; position: number; from?: number; to?: number };
    };
  }> = [];
  try {
    // The link stays in the first 8 KiB of the line; the line itself is far
    // larger, so the editor must trim it instead of submitting the whole row.
    const source = `[guide](./target.txt) ${'é'.repeat(6_000)}\n`;
    await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
      route.fulfill({
        json: {
          file: {
            encoding: 'utf-8',
            content: source,
            size: new TextEncoder().encode(source).length,
            revision: 'r1',
            nextOffset: null
          }
        }
      })
    );
    await page.route('**/api/workspaces/workspace/symbols/definition*', (route) => {
      if (route.request().method() === 'POST')
        bodies.push(
          route.request().postDataJSON() as {
            path: string;
            reference: {
              value: string;
              sourceContext: { text: string; position: number; from?: number; to?: number };
            };
          }
        );
      return route.fulfill({
        json: {
          definition: { state: 'READY', targets: [], references: [], paths: [], truncated: false }
        }
      });
    });
    await page.goto(
      `${fixture.url}file-tabs.html?navigation-ownership&navigation-any-file=${encodeURIComponent('docs/long.md')}`
    );
    await page.locator('#open-navigation-path').click();
    const frame = page.locator('.workspace-file-page-frame:visible');
    await frame.getByRole('button', { name: 'Edit file', exact: true }).click();
    const line = frame.locator('.cm-line').filter({ hasText: '[guide](./target.txt)' });
    await expect(line).toBeVisible();
    const linkPoint = await navigationPoint(line, './target.txt');
    await page.keyboard.down('Control');
    await page.mouse.move(linkPoint.x, linkPoint.y);
    await expect(frame.locator('.cm-code-navigation-target')).toHaveText('./target.txt');
    await page.mouse.click(linkPoint.x, linkPoint.y);
    await page.keyboard.up('Control');
    await expect.poll(() => bodies.length).toBe(1);
    const body = bodies[0]!;
    expect(body.path).toBe('docs/long.md');
    expect(body.reference.value).toBe('./target.txt');
    const bytes = new TextEncoder().encode(body.reference.sourceContext.text).byteLength;
    expect(bytes).toBeLessThanOrEqual(8 * 1024);
    const { text, position } = body.reference.sourceContext;
    // The submitted position and the submitted text share one coordinate base.
    const start = text.indexOf('./target.txt');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(position).toBeGreaterThanOrEqual(start);
    expect(position).toBeLessThan(start + './target.txt'.length);
  } finally {
    await fixture.close();
  }
});
