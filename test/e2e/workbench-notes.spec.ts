import { playwrightAdminPassword } from '../support/initial-admin-password.js';
import { expect, test, type Locator, type Page } from '@playwright/test';

import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { json, mockConsoleApi } from './support/web-console-api.js';

const password = 'workbench-notes-test-password-123';
const scratchpad =
  'Check the mobile layout before release.\nVerify reconnect after a network interruption.\nKeep a short list of follow-up questions.';

async function login(page: Page, credential: string) {
  const response = await page.request.post('/api/auth/login', {
    data: { username: 'admin', password: credential }
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).csrfToken as string;
}

async function currentCsrf(page: Page, origin: string): Promise<string> {
  const response = await page.request.post('/api/auth/csrf', { headers: { origin } });
  expect(response.ok()).toBe(true);
  return (await response.json()).csrfToken as string;
}

async function expectNotesLayout(surface: Locator) {
  const tab = surface.getByRole('tab', { selected: true });
  const text = surface.getByRole('textbox', { name: 'Note text' });
  const [tabBounds, textBounds] = await Promise.all([tab.boundingBox(), text.boundingBox()]);
  const item = (await tab.locator('..').boundingBox())!;
  const add = (await surface.getByRole('button', { name: 'New note' }).boundingBox())!;
  expect(add.y).toBeCloseTo(item.y, 1);
  expect(add.height).toBe(item.height - 2);
  expect(add.width).toBe(add.height);
  const gap = textBounds!.y - (tabBounds!.y + tabBounds!.height);
  expect(gap).toBeGreaterThanOrEqual(7);
  expect(gap).toBeLessThanOrEqual(9);
  await expect(tab.locator('..')).not.toHaveCSS('border-bottom-left-radius', '0px');
  const selectedColor = await tab.evaluate((element) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--mar-ui-fill-selection)';
    element.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  await expect(tab.locator('..')).toHaveCSS('background-color', selectedColor);
  const frame = surface.locator('.notes-text');
  await expect(frame).not.toHaveCSS('border-top-left-radius', '0px');
  await expect(frame).toHaveCSS('box-shadow', /inset/);
  return {
    input: await frame.evaluate((element) => getComputedStyle(element).backgroundColor),
    surface: await frame.evaluate(
      (element) =>
        getComputedStyle(element.closest('.mar-content-popover, .mar-ui-dialog')!).backgroundColor
    )
  };
}

test('Notes autosave, reorder and synchronize between desktop and mobile', async ({
  page,
  browser,
  baseURL
}, testInfo) => {
  // This two-device journey exercises multiple real autosave and recovery cycles.
  test.setTimeout(60_000);
  if (!baseURL) throw new Error('Missing Playwright base URL');
  const origin = new URL(baseURL).origin;
  const csrf = await login(page, playwrightAdminPassword());
  const changed = await page.request.post('/api/auth/change-password', {
    headers: { origin, 'x-csrf-token': csrf },
    data: { currentPassword: playwrightAdminPassword(), password }
  });
  expect(changed.ok()).toBe(true);
  const phone = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  try {
    // Browser projects share the run's database, so seed the same empty notes for each case.
    const previous = await page.request.get('/api/workbench/notes');
    expect(previous.ok()).toBe(true);
    const reset = await page.request.put('/api/workbench/notes', {
      headers: { origin, 'x-csrf-token': await currentCsrf(page, origin) },
      data: { ...(await previous.json()), scratchpad: '', notes: [] }
    });
    expect(reset.ok()).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    const setupNotesPage = () => {
      localStorage.setItem('mar.locale.v2', 'en-US');
      localStorage.setItem('mar.theme', 'daylight');
    };
    await page.addInitScript(setupNotesPage);
    await page.goto('/console');
    const desktopEntry = page.getByRole('button', { name: 'Notes', exact: true });
    const desktop = page.getByRole('region', { name: 'Notes', exact: true });
    const text = desktop.getByRole('textbox', { name: 'Note text' });
    const admin = page.getByRole('button', { name: 'Admin', exact: true });
    await desktopEntry.focus();
    await page.keyboard.press('Tab');
    await expect(admin).toBeFocused();
    const notesBounds = (await desktopEntry.boundingBox())!;
    const adminBounds = (await admin.boundingBox())!;
    expect(notesBounds.x).toBe(adminBounds.x);
    expect(adminBounds.y - (notesBounds.y + notesBounds.height)).toBeGreaterThanOrEqual(0);
    expect(adminBounds.y - (notesBounds.y + notesBounds.height)).toBeLessThan(12);
    await desktopEntry.hover();
    await expect(desktopEntry).toHaveAttribute('aria-expanded', 'false');
    await desktopEntry.click();
    const scratchpadTab = desktop.getByRole('tab', { name: 'Scratchpad' });
    await expect(scratchpadTab).toHaveAttribute('aria-selected', 'true');
    const scratchpadItem = desktop
      .locator('[data-tab-item]')
      .filter({ has: page.getByRole('tab', { name: 'Scratchpad' }) });
    const actions = desktop.getByRole('button', { name: 'Note actions' });
    await expect(actions).toHaveCount(0);
    await expect(desktop.getByRole('button', { name: 'Close notes' })).toHaveCount(0);
    const surface = page.locator('.mar-ui-popover').filter({ has: desktop });
    await expect(surface).toBeVisible();
    await expect(surface).not.toHaveAttribute('data-arrow');
    const plus = (await desktop.getByRole('button', { name: 'New note' }).boundingBox())!;
    const tabBounds = (await scratchpadItem.boundingBox())!;
    const gap = plus.x - (tabBounds.x + tabBounds.width);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(12);
    await text.fill(scratchpad);
    await desktopEntry.click();
    await expect(desktop).toBeHidden();
    await desktopEntry.click();
    await expect(text).toHaveValue(scratchpad);
    const desktopColors = await expectNotesLayout(desktop);
    await expect(desktop.getByText('Synced', { exact: true })).toHaveCount(0);
    await scratchpadTab.click({ button: 'right' });
    await expect(page.getByRole('menu')).toHaveCount(0);
    const tab = (name: string) => desktop.getByRole('tab', { name, exact: true });
    const untitled = tab('Untitled');
    const rename = page.getByRole('menuitem', { name: 'Rename note' });
    const renameDialog = page.getByRole('dialog', { name: 'Rename note' });
    async function setTitle(title: string) {
      await rename.click();
      await renameDialog.getByRole('textbox').fill(title);
      await renameDialog.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(renameDialog).toHaveCount(0);
    }
    for (const name of ['To verify', 'Before release']) {
      await desktop.getByRole('button', { name: 'New note' }).click();
      await expect(untitled).toHaveAttribute('aria-selected', 'true');
      await page.keyboard.insertText(`${name}\nReview the checklist.`);
      await expect
        .poll(async () => {
          const response = await page.request.get('/api/workbench/notes');
          return (await response.json()).notes.map((note: { body: string }) => note.body);
        })
        .toContain(`${name}\nReview the checklist.`);
      await expect(untitled).toHaveAttribute('aria-selected', 'true');
      await scratchpadTab.click();
      await untitled.click({ button: 'right' });
      await expect(rename).toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'All notes' })).toHaveCount(0);
      await expect(scratchpadTab).toHaveAttribute('aria-selected', 'true');
      await setTitle(name);
      await expect(tab(name)).toBeVisible();
      await expect(text).toHaveValue(scratchpad);
    }
    const beforeRelease = tab('Before release');
    await beforeRelease.focus();
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menuitem', { name: 'Move left' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(beforeRelease).toBeFocused();
    await expect(desktop).toBeVisible();
    await beforeRelease.click();
    await actions.hover();
    await expect(actions).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await actions.click();
    await rename.hover();
    await expect(actions).toHaveAttribute('aria-expanded', 'true');
    await expect(actions).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await setTitle('');
    await expect(untitled).toHaveAttribute('aria-selected', 'true');
    await expect(text).toHaveValue('Before release\nReview the checklist.');
    await actions.click();
    await setTitle('Before release');
    await expect(tab('Scratchpad').locator('[draggable=true]')).toHaveCount(0);
    await beforeRelease.dragTo(tab('To verify'), {
      sourcePosition: { x: 4, y: 4 },
      targetPosition: { x: 4, y: 4 }
    });
    await expect(desktop.getByRole('tab')).toHaveText([
      'Scratchpad',
      'Before release',
      'To verify'
    ]);
    await tab('Scratchpad').click();
    await beforeRelease.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move right' }).click();
    await expect(desktop.getByRole('tab')).toHaveText([
      'Scratchpad',
      'To verify',
      'Before release'
    ]);
    await expect(scratchpadTab).toHaveAttribute('aria-selected', 'true');
    await beforeRelease.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move left' }).click();
    await expect(desktop.getByRole('tab')).toHaveText([
      'Scratchpad',
      'Before release',
      'To verify'
    ]);
    await page.mouse.move(750, 175);
    await page.screenshot({
      path: testInfo.outputPath('desktop-notes.png'),
      animations: 'disabled'
    });
    await test.step('Resizing keeps cached notes editable before the next refresh completes', async () => {
      const resume = Promise.withResolvers<void>();
      await page.route('**/api/workbench/notes', async (route) => {
        if (route.request().method() === 'GET') await resume.promise;
        await route.continue();
      });
      try {
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(desktop).toBeHidden();
        await expect(desktopEntry).toHaveAttribute('aria-haspopup', 'dialog');
        await page.setViewportSize({ width: 1440, height: 900 });
        await expect(desktopEntry).not.toHaveAttribute('aria-haspopup', 'dialog');
        await desktopEntry.click();
        await expect(text).toHaveValue(scratchpad);
        await expect(text).toBeEditable();
      } finally {
        resume.resolve();
        await page.unrouteAll({ behavior: 'wait' });
      }
    });

    const mobile = await phone.newPage();
    expect((await mobile.request.get('/api/workbench/notes')).status()).toBe(401);
    await login(mobile, password);
    await mobile.addInitScript(setupNotesPage);
    await mobile.goto('/console');
    const entry = mobile.getByRole('button', { name: 'Notes', exact: true });
    const entryBounds = (await entry.boundingBox())!;
    const activity = (await mobile.locator('.activity-center-trigger').boundingBox())!;
    expect(entryBounds.width).toBe(36);
    expect(activity.x).toBeGreaterThan(entryBounds.x + entryBounds.width);
    expect(entryBounds.y + entryBounds.height / 2).toBeCloseTo(activity.y + activity.height / 2, 0);
    expect(activity.x + activity.width).toBe(390 - 8);
    await mobile.getByRole('button', { name: 'MyAgentRoam menu' }).tap();
    await expect(mobile.getByRole('menuitemradio', { name: 'Admin', exact: true })).toBeVisible();
    await mobile.keyboard.press('Escape');
    await expect(mobile.getByRole('menu')).toBeHidden();
    await mobile.screenshot({
      path: testInfo.outputPath('mobile-notes-entry.png'),
      animations: 'disabled'
    });
    const url = mobile.url();
    const dialog = mobile.getByRole('dialog', { name: 'Notes', exact: true });
    const mobileText = dialog.getByRole('textbox', { name: 'Note text' });
    await test.step('Initial load does not expose a blank editable field', async () => {
      const resume = Promise.withResolvers<void>();
      await mobile.route('**/api/workbench/notes', async (route) => {
        await resume.promise;
        await route.continue();
      });
      try {
        await entry.click();
        await mobile.mouse.move(382, 120);
        await expect(dialog.getByText('Loading notes…', { exact: true })).toBeVisible();
        await expect(mobileText).toHaveCount(0);
        await mobile.screenshot({
          path: testInfo.outputPath('01-initial.png'),
          animations: 'disabled'
        });
      } finally {
        resume.resolve();
        await mobile.unrouteAll({ behavior: 'wait' });
      }
    });
    await expect(mobileText).toHaveValue(scratchpad);
    await expect(mobileText).not.toBeFocused();
    await expect(mobileText).toHaveCSS('font-size', '14px');
    await expect(dialog.getByRole('tab')).toHaveText(['Scratchpad', 'Before release', 'To verify']);
    const mobileColors = await expectNotesLayout(dialog);
    expect(mobileColors.input).toBe(desktopColors.input);
    const opaque = resolvedColorToHex(mobileColors.surface);
    expect(opaque).toHaveLength(7);
    expect(resolvedColorToHex(desktopColors.surface)).toBe(opaque + 'eb');
    await expect(dialog.getByText('Synced', { exact: true })).toHaveCount(0);
    const dialogPanel = dialog.locator('[data-mar-dialog-panel]');
    const panelBounds = (await dialogPanel.boundingBox())!;
    expect(panelBounds.y).toBeGreaterThan(145);
    expect(panelBounds.y).toBeLessThan(175);
    expect((await mobileText.boundingBox())!.height).toBeGreaterThan(290);
    await mobile.screenshot({
      path: testInfo.outputPath('mobile-notes.png'),
      animations: 'disabled'
    });
    await test.step('Notes fits the visual viewport when a keyboard only resizes that viewport', async () => {
      await mobileText.focus();
      await mobile.evaluate(() => {
        const viewport = window.visualViewport!;
        Object.defineProperties(viewport, {
          height: { value: 410, configurable: true },
          offsetTop: { value: 30, configurable: true }
        });
        viewport.dispatchEvent(new Event('resize'));
      });
      const bounds = (await dialogPanel.boundingBox())!;
      expect(bounds.y).toBeGreaterThanOrEqual(30);
      expect(bounds.y + bounds.height).toBeLessThan(440);
      const field = (await mobileText.boundingBox())!;
      expect(field.y + field.height).toBeLessThan(440);
      await expect(mobileText).toBeFocused();
      await mobile.evaluate(() => {
        const viewport = window.visualViewport!;
        Reflect.deleteProperty(viewport, 'height');
        Reflect.deleteProperty(viewport, 'offsetTop');
        viewport.dispatchEvent(new Event('resize'));
      });
    });
    await test.step('Escape dismisses the mobile actions menu without closing its dialog', async () => {
      const noteActions = dialog.getByRole('button', { name: 'Note actions' });
      await expect(noteActions).toHaveCount(0);
      await dialog.getByRole('tab', { name: 'Before release' }).tap();
      await noteActions.click();
      await expect(mobile.getByRole('menuitem', { name: 'Move right' })).toBeFocused();
      await mobile.keyboard.press('Escape');
      await expect(mobile.getByRole('menu')).toHaveCount(0);
      await expect(noteActions).toBeFocused();
      await expect(mobileText).toHaveValue('Before release\nReview the checklist.');
      await expect(mobile).toHaveURL(url);
    });
    await test.step('Move one place from the tab menu without leaving the editor', async () => {
      const actions = dialog.getByRole('button', { name: 'Note actions' });
      const left = mobile.getByRole('menuitem', { name: 'Move left' });
      const right = mobile.getByRole('menuitem', { name: 'Move right' });
      const note = dialog.getByRole('tab', { name: 'Before release', exact: true });
      await expect(dialog.locator('[draggable=true]')).toHaveCount(0);
      await note.tap();
      await actions.tap();
      await expect(left).toHaveAttribute('aria-disabled', 'true');
      await expect(mobile.getByRole('menuitem', { name: 'Reorder notes' })).toHaveCount(0);
      await right.tap();
      await expect(dialog.getByRole('tab')).toHaveText([
        'Scratchpad',
        'To verify',
        'Before release'
      ]);
      await expect(note).toHaveAttribute('aria-selected', 'true');
      await expect(mobileText).toHaveValue('Before release\nReview the checklist.');

      await actions.tap();
      await expect(right).toHaveAttribute('aria-disabled', 'true');
      await left.press('Enter');
      await expect(dialog.getByRole('tab')).toHaveText([
        'Scratchpad',
        'Before release',
        'To verify'
      ]);
      await expect(note).toHaveAttribute('aria-selected', 'true');
      await expect(actions).toBeFocused();

      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      await mobile.route('**/api/workbench/notes', async (route) => {
        if (route.request().method() === 'PUT') {
          started.resolve();
          await resume.promise;
        }
        await route.continue();
      });
      try {
        await actions.tap();
        await right.tap();
        await started.promise;
        await mobileText.focus();
        resume.resolve();
        await expect(dialog.getByRole('tab')).toHaveText([
          'Scratchpad',
          'To verify',
          'Before release'
        ]);
        await expect(mobileText).toBeFocused();
      } finally {
        resume.resolve();
        await mobile.unrouteAll({ behavior: 'wait' });
      }
      await dialog.getByRole('tab', { name: 'Scratchpad' }).tap();
      await expect(mobileText).toHaveValue(scratchpad);
    });
    await test.step('Background writes keep the editor usable and report neither progress nor success', async () => {
      const before = await mobileText.boundingBox();
      const submitted = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      await mobile.route('**/api/workbench/notes', async (route) => {
        if (route.request().method() === 'PUT') {
          submitted.resolve();
          await resume.promise;
        }
        await route.continue();
      });
      try {
        await mobile.mouse.move(382, 120);
        await mobileText.fill(`${scratchpad}\nChecked from mobile`);
        await submitted.promise;
        await expect(mobileText).toBeEditable();
        await mobileText.press('End');
        await mobileText.press('.');
        await expect(mobileText).toHaveValue(`${scratchpad}\nChecked from mobile.`);
        await expect(dialog.getByRole('status')).toHaveCount(0);
        expect(await mobileText.boundingBox()).toEqual(before);
        await mobile.screenshot({
          path: testInfo.outputPath('02-autosaving.png'),
          animations: 'disabled'
        });
      } finally {
        resume.resolve();
        await mobile.unrouteAll({ behavior: 'wait' });
      }
      await expect
        .poll(
          async () => (await (await mobile.request.get('/api/workbench/notes')).json()).scratchpad
        )
        .toBe(`${scratchpad}\nChecked from mobile.`);
      await expect(dialog.getByRole('status')).toHaveCount(0);
      expect(await mobileText.boundingBox()).toEqual(before);
      await mobile.screenshot({
        path: testInfo.outputPath('03-autosaved.png'),
        animations: 'disabled'
      });
    });
    await mobile.goBack();
    await expect(dialog).toHaveCount(0);
    await expect(mobile).toHaveURL(url);

    await test.step('Cached notes stay editable while reopening checks for cross-device edits', async () => {
      const endpoint = '**/api/workbench/notes';
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const localEdit = `检查清单：\n${scratchpad}`;
      const merged = `${localEdit}\nChecked from mobile.`;
      await desktopEntry.click();
      await page.route(endpoint, async (route) => {
        if (route.request().method() === 'GET') {
          started.resolve();
          await resume.promise;
        }
        await route.continue();
      });
      try {
        await desktopEntry.click();
        await started.promise;
        await expect(text).toHaveValue(scratchpad);
        await expect(text).toBeEditable();
        await text.focus();
        await text.evaluate((field: HTMLTextAreaElement, value) => {
          field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
          field.value = value;
          field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        }, localEdit);
        const fresh = page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/workbench/notes') && response.request().method() === 'GET'
        );
        resume.resolve();
        expect(await (await fresh).finished()).toBeNull();
        await text.dispatchEvent('compositionend', { bubbles: true });
      } finally {
        resume.resolve();
        await page.unrouteAll({ behavior: 'wait' });
      }
      await expect(text).toHaveValue(merged);
      await expect
        .poll(
          async () => (await (await page.request.get('/api/workbench/notes')).json()).scratchpad
        )
        .toBe(merged);
      await expect(desktop.getByRole('status')).toHaveCount(0);
    });

    const read = await mobile.request.get('/api/workbench/notes');
    const data = await read.json();
    const remoteText = 'Updated by the other device.';
    const write = await mobile.request.put('/api/workbench/notes', {
      headers: { origin, 'x-csrf-token': await currentCsrf(mobile, origin) },
      data: { ...data, scratchpad: remoteText }
    });
    expect(write.ok()).toBe(true);
    const originalHeight = (await desktop.boundingBox())!.height;
    await text.fill('Keep my draft as well.');
    await expect(
      desktop.getByText('This note changed on another device.', { exact: false })
    ).toBeVisible();
    await desktop.getByText('Version from another device').click();
    await expect(desktop.getByText(remoteText, { exact: true })).toBeVisible();
    await expect(desktop.getByRole('button', { name: 'Save as new note' })).toBeInViewport({
      ratio: 1
    });
    await expect(desktop.getByRole('button', { name: 'Use other version' })).toBeInViewport({
      ratio: 1
    });
    await expect(text).toHaveValue('Keep my draft as well.');
    await page.screenshot({
      path: testInfo.outputPath('notes-conflict.png'),
      animations: 'disabled'
    });
    await desktop.getByRole('button', { name: 'Save as new note' }).click();
    await expect(untitled).toHaveAttribute('aria-selected', 'true');
    await expect(text).toHaveValue('Keep my draft as well.');
    await expect.poll(async () => (await desktop.boundingBox())!.height).toBe(originalHeight);

    await beforeRelease.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete note' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete note' });
    await expect(confirm).toContainText('other devices');
    await expect(confirm).toContainText('Before release');
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(untitled).toHaveAttribute('aria-selected', 'true');
    await beforeRelease.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete note' }).click();
    await confirm.getByRole('button', { name: 'Delete note', exact: true }).click();
    await expect(desktop.getByRole('tab')).toHaveText(['Scratchpad', 'To verify', 'Untitled']);
    await expect(untitled).toHaveAttribute('aria-selected', 'true');
    await expect(untitled).toBeFocused();
    await entry.click();
    await expect(dialog.getByRole('tab')).toHaveText(['Scratchpad', 'To verify', 'Untitled']);
    await mobile.reload();
    await entry.click();
    await expect(mobileText).toHaveValue(remoteText);
    await expect(dialog.getByRole('tab')).toHaveText(['Scratchpad', 'To verify', 'Untitled']);

    await test.step('Reload restores a draft whose automatic save did not reach the server', async () => {
      await mobile.route('**/api/workbench/notes', (route) =>
        route.request().method() === 'PUT' ? route.abort() : route.continue()
      );
      const latest = 'Recovered after a reload.';
      await mobileText.fill(latest);
      await expect(dialog.getByText(/^Not synced\./u)).toBeVisible();
      expect((await (await mobile.request.get('/api/workbench/notes')).json()).scratchpad).toBe(
        remoteText
      );
      await mobile.reload();
      await mobile.unroute('**/api/workbench/notes');
      await entry.click();
      await expect(mobileText).toHaveValue(latest);
      await expect
        .poll(
          async () => (await (await mobile.request.get('/api/workbench/notes')).json()).scratchpad
        )
        .toBe(latest);
    });

    await test.step('A failed save stays below the field and retries only on request', async () => {
      const endpoint = '**/api/workbench/notes';
      await mobile.route(endpoint, (route) =>
        route.request().method() === 'PUT' ? route.abort() : route.continue()
      );
      const latest = 'Keep this draft until it syncs.';
      await mobileText.fill(latest);
      const failure = dialog.getByText(/^Not synced\./u);
      const retry = dialog.getByRole('button', { name: 'Retry', exact: true });
      await expect(failure).toBeVisible();
      const [message, input, panel] = await Promise.all([
        failure.boundingBox(),
        mobileText.boundingBox(),
        dialogPanel.boundingBox()
      ]);
      expect(message!.y).toBeGreaterThan(input!.y + input!.height);
      expect(message!.y + message!.height).toBeLessThan(panel!.y + panel!.height);
      await expect(mobileText).toBeEditable();
      await mobile.screenshot({
        path: testInfo.outputPath('04-failed.png'),
        animations: 'disabled'
      });
      await mobile.unrouteAll({ behavior: 'wait' });

      // Hold the retry response to inspect its button without depending on server timing.
      const resume = Promise.withResolvers<void>();
      let fail = true;
      await mobile.route(endpoint, async (route) => {
        if (route.request().method() !== 'PUT') return route.continue();
        await resume.promise;
        return fail ? route.abort() : route.continue();
      });
      try {
        await retry.click();
        await expect(dialog.getByRole('button', { name: 'Retrying…' })).toBeDisabled();
        await expect(failure).toBeVisible();
        await expect(mobileText).toBeEditable();
        await mobile.screenshot({
          path: testInfo.outputPath('05-retrying.png'),
          animations: 'disabled'
        });
        resume.resolve();
        await expect(retry).toBeEnabled();
        await expect(failure).toBeVisible();
        fail = false;
        await retry.click();
        await expect(failure).toHaveCount(0);
        await expect(retry).toHaveCount(0);
        await expect
          .poll(
            async () => (await (await mobile.request.get('/api/workbench/notes')).json()).scratchpad
          )
          .toBe(latest);
      } finally {
        resume.resolve();
        await mobile.unrouteAll({ behavior: 'wait' });
      }
    });

    await test.step('Conflict lets the user compare both versions and never offers blind retry', async () => {
      const remote = await (await page.request.get('/api/workbench/notes')).json();
      const updated = await page.request.put('/api/workbench/notes', {
        headers: { origin, 'x-csrf-token': await currentCsrf(page, origin) },
        data: { ...remote, scratchpad: 'Notes from the other device.' }
      });
      expect(updated.ok()).toBe(true);
      await mobileText.fill('Changes on this device.');
      const message = dialog.getByText('This note changed on another device.', { exact: false });
      await expect(message).toBeVisible();
      const version = dialog.locator('summary').filter({ hasText: 'Version from another device' });
      const useOtherVersion = dialog.getByRole('button', { name: 'Use other version' });
      const [row, button] = await Promise.all([
        version.boundingBox(),
        useOtherVersion.boundingBox()
      ]);
      expect(row!.height).toBeGreaterThanOrEqual(button!.height);
      await version.click({ position: { x: row!.width - 4, y: row!.height / 2 } });
      await expect(dialog.getByText('Notes from the other device.', { exact: true })).toBeVisible();
      await expect(useOtherVersion).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByRole('button', { name: 'Save as new note' })).toBeInViewport({
        ratio: 1
      });
      await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
      await expect(mobileText).toHaveValue('Changes on this device.');
      await mobile.screenshot({
        path: testInfo.outputPath('06-conflict.png'),
        animations: 'disabled'
      });
      await useOtherVersion.click();
      await expect(mobileText).toHaveValue('Notes from the other device.');
      await expect(message).toHaveCount(0);
      expect((await mobileText.boundingBox())!.height).toBeGreaterThan(290);
    });

    await test.step('Deleting the selected note opens its neighbor', async () => {
      await dialog.getByRole('tab', { name: 'To verify' }).tap();
      await dialog.getByRole('button', { name: 'Note actions' }).tap();
      await mobile.getByRole('menuitem', { name: 'Delete note' }).tap();
      await mobile
        .getByRole('dialog', { name: 'Delete note' })
        .getByRole('button', { name: 'Delete note', exact: true })
        .tap();
      await expect(dialog.getByRole('tab')).toHaveText(['Scratchpad', 'Untitled']);
      await expect(dialog.getByRole('tab', { name: 'Untitled' })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await expect(dialog.getByRole('tab', { name: 'Untitled' })).toBeFocused();
      await expect(mobileText).toHaveValue('Keep my draft as well.');
    });
  } finally {
    await phone.close();
    const restored = await page.request.post('/api/auth/change-password', {
      headers: { origin, 'x-csrf-token': await currentCsrf(page, origin) },
      data: { currentPassword: password, password: playwrightAdminPassword() }
    });
    expect(restored.ok()).toBe(true);
  }
});

test('Desktop Notes resize from the upper right and restore the preferred size after reload', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockConsoleApi(page, 'MANAGED', [], []);
  await page.route('**/api/workbench/notes', (route) =>
    json(route, {
      revision: 1,
      scratchpad:
        '本周待办\n\n☑ 整理上周的评审意见\n☑ 确认桌面端的交互细节\n☐ 补充移动端截图\n☐ 周五前发出更新说明\n\n下次讨论\n把需要跟进的问题整理到一起，会上逐项确认。',
      notes: [{ id: '00000000-0000-4000-8000-000000000001', title: '会议记录', body: '周三例会' }]
    })
  );
  const entry = page.getByRole('button', { name: '便签', exact: true });
  const panel = page.getByRole('region', { name: '便签', exact: true });
  const grip = panel.getByRole('button', { name: '调整便签大小' });
  const field = panel.getByRole('textbox');
  async function open() {
    await entry.click();
    await expect(grip).toBeVisible();
    await expect(field).toBeVisible();
  }
  const bounds = async () => (await panel.boundingBox())!;
  async function drag(dx: number, dy: number) {
    await grip.hover();
    const box = (await grip.boundingBox())!;
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 5 });
    await page.mouse.up();
  }
  await page.addInitScript(() => localStorage.setItem('mar.theme', 'dark'));
  await page.goto('/console');
  await page.getByRole('button', { name: '进入控制台' }).click();
  await open();
  await grip.hover();
  await expect(grip).toHaveCSS('cursor', 'nesw-resize');
  await expect(grip).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const initial = await bounds();
  const textHeight = (await field.boundingBox())!.height;
  await page.screenshot({ path: testInfo.outputPath('notes-default.png'), animations: 'disabled' });
  await drag(280, -200);
  await expect.poll(async () => Math.round(initial.y - (await bounds()).y)).toBe(200);
  const large = await bounds();
  expect(large.x).toBeCloseTo(initial.x, 0);
  expect(large.y + large.height).toBeCloseTo(initial.y + initial.height, 0);
  expect(large.width - initial.width).toBeCloseTo(280, 0);
  expect(large.height - initial.height).toBeCloseTo(200, 0);
  expect((await field.boundingBox())!.height - textHeight).toBeCloseTo(200, 0);
  await page.mouse.move(1000, 180);
  await page.screenshot({
    path: testInfo.outputPath('notes-enlarged.png'),
    animations: 'disabled'
  });
  await page.reload();
  await open();
  await expect.poll(bounds).toEqual(large);
  await panel.getByRole('tab', { name: '会议记录' }).click();
  await expect(field).toHaveValue('周三例会');
  expect(await bounds()).toEqual(large);
  await page.setViewportSize({ width: 790, height: 480 });
  await expect
    .poll(async () => {
      const b = await bounds();
      return b.x + b.width <= 790 && b.y >= 0 && b.y + b.height <= 480;
    })
    .toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(bounds).toEqual(large);

  // A one-axis adjustment must not save the viewport's temporary limit on the other axis.
  await page.setViewportSize({ width: 1440, height: 480 });
  await grip.hover();
  expect((await bounds()).height).toBeLessThan(large.height);
  await drag(-40, 0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(bounds).toEqual({ ...large, width: large.width - 40 });
  await page.setViewportSize({ width: 790, height: 900 });
  await grip.hover();
  expect((await bounds()).width).toBeLessThan(large.width - 40);
  await grip.press('ArrowDown');
  await page.reload();
  await open();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(bounds).toEqual({
    ...large,
    width: large.width - 40,
    height: large.height - 16,
    y: large.y + 16
  });
  await drag(-620, 350);
  const small = await bounds();
  expect(small.width).toBe(320);
  expect(small.height).toBe(180);
  const smallField = (await field.boundingBox())!;
  expect(smallField.y + smallField.height).toBeLessThan(small.y + small.height);
  await grip.press('ArrowUp');
  await expect.poll(async () => (await bounds()).height).toBeGreaterThan(small.height);
  await drag(900, -530);
  await expect(panel).toHaveCSS('width', '960px');
  await expect(panel).toHaveCSS('height', '720px');
  await page.setViewportSize({ width: 390, height: 844 });
  await entry.click();
  const dialog = page.getByRole('dialog', { name: '便签' });
  await expect(dialog).toBeVisible();
  await expect(page.getByRole('button', { name: '调整便签大小' })).toHaveCount(0);
  await dialog.getByRole('tab', { name: '会议记录' }).click();
  await expect(dialog.getByRole('textbox')).toHaveValue('周三例会');
  await dialog.locator('[data-mar-dialog-panel]').screenshot({
    path: testInfo.outputPath('notes-mobile-dark.png'),
    animations: 'disabled'
  });
});

for (const [outcome, changeNote] of [
  ['leaves later typing in the selected note', true],
  ['does not take over after focus has moved and cleared', false]
] as const) {
  test(`A late create ${outcome}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockConsoleApi(page, 'MANAGED', [], []);
    await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
    let notes = {
      revision: 1,
      scratchpad: '',
      notes: [{ id: '00000000-0000-4000-8000-000000000001', title: 'Existing', body: 'Existing' }]
    };
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route('**/api/workbench/notes', async (route) => {
      if (route.request().method() === 'PUT') {
        const next = route.request().postDataJSON() as typeof notes;
        if (next.notes.length > notes.notes.length) {
          started.resolve();
          await release.promise;
        }
        notes = { ...next, revision: notes.revision + 1 };
      }
      await json(route, notes);
    });
    try {
      await page.goto('/console');
      await page.getByRole('button', { name: 'Open console' }).click();
      await page.getByRole('button', { name: 'Notes', exact: true }).click();
      const surface = page.getByRole('region', { name: 'Notes', exact: true });
      const text = surface.getByRole('textbox', { name: 'Note text' });
      await surface.getByRole('button', { name: 'New note' }).click();
      await started.promise;
      const selected = surface.getByRole('tab', {
        name: changeNote ? 'Existing' : 'Scratchpad',
        exact: true
      });
      if (changeNote) {
        await selected.click();
        await text.fill('Existing A');
      } else {
        // Click the editor, then blank space in the notes header without changing tabs.
        await text.click();
        await expect(text).toBeFocused();
        await surface.locator('.notes-toolbar').click({ position: { x: 320, y: 10 } });
        await expect(text).not.toBeFocused();
      }
      release.resolve();
      await expect(surface.getByRole('tab', { name: 'Untitled' })).toBeVisible();
      await expect(selected).toHaveAttribute('aria-selected', 'true');
      if (changeNote) {
        await page.keyboard.type('B');
        await expect(text).toHaveValue('Existing AB');
        await expect.poll(() => notes.notes.map(({ body }) => body)).toEqual(['Existing AB', '']);
      } else {
        await expect(text).not.toBeFocused();
      }
    } finally {
      release.resolve();
    }
  });
}
