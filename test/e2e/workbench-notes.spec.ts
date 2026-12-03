import { expect, test, type Locator, type Page } from '@playwright/test';
import { INITIAL_ADMIN_PASSWORD } from '../../packages/server-core/src/password.js';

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

async function expectConnectedEditor(surface: Locator): Promise<void> {
  const tab = surface.getByRole('tab', { selected: true });
  const text = surface.getByRole('textbox', { name: 'Note text' });
  const [tabBounds, textBounds] = await Promise.all([tab.boundingBox(), text.boundingBox()]);
  const overlap = tabBounds!.y + tabBounds!.height - textBounds!.y;
  expect(overlap).toBeGreaterThanOrEqual(0.5);
  expect(overlap).toBeLessThanOrEqual(1.5);
}

test('Notes autosave, reorder and synchronize between desktop and mobile', async ({
  page,
  browser,
  baseURL
}, testInfo) => {
  const origin = new URL(baseURL!).origin;
  const csrf = await login(page, INITIAL_ADMIN_PASSWORD);
  const changed = await page.request.post('/api/auth/change-password', {
    headers: { origin, 'x-csrf-token': csrf },
    data: { currentPassword: INITIAL_ADMIN_PASSWORD, password }
  });
  expect(changed.ok()).toBe(true);
  const phone = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
    await page.goto('/console');
    const desktopEntry = page.getByRole('button', { name: 'Notes', exact: true });
    const desktop = page.getByRole('region', { name: 'Notes', exact: true });
    const text = desktop.getByRole('textbox', { name: 'Note text' });
    await desktopEntry.hover();
    await expect(desktopEntry).toHaveAttribute('aria-expanded', 'false');
    await desktopEntry.click();
    const scratchpadTab = desktop.getByRole('tab', { name: 'Scratchpad' });
    await expect(scratchpadTab).toHaveAttribute('aria-selected', 'true');
    const scratchpadItem = desktop
      .locator('[data-tab-item]')
      .filter({ has: page.getByRole('tab', { name: 'Scratchpad' }) });
    const actions = scratchpadItem.getByRole('button', { name: 'Note actions' });
    await expect(actions).toBeVisible();
    await expect(desktop.getByRole('button', { name: 'Close notes' })).toHaveCount(0);
    const surface = page.locator('.mar-ui-popover').filter({ has: desktop });
    await expect(surface).toHaveClass(/mar-ui-popover--no-arrow/u);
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
    await expectConnectedEditor(desktop);
    await expect(desktop.getByText('Synced', { exact: true })).toHaveCount(0);
    await actions.click();
    await expect(page.getByRole('menuitem', { name: 'Delete note' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    await expect(page.getByRole('menuitem', { name: 'All notes' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(actions).toBeFocused();
    await expect(desktop).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitem', { name: 'All notes' })).toBeFocused();
    await page.keyboard.press('Enter');
    const backToNote = desktop.getByRole('button', { name: 'Back to note' });
    await expect(backToNote).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(scratchpadTab).toBeFocused();
    for (const name of ['To verify', 'Before release']) {
      await desktop.getByRole('button', { name: 'New note' }).click();
      await expect(desktop.getByRole('tab', { name: 'Untitled' })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await text.fill(`${name}\nReview the checklist.`);
      await expect
        .poll(async () => {
          const response = await page.request.get('/api/workbench/notes');
          return (await response.json()).notes.map((note: { body: string }) => note.body);
        })
        .toContain(`${name}\nReview the checklist.`);
    }
    const tab = (name: string) => desktop.getByRole('tab', { name, exact: true });
    await tab('Before release')
      .locator('[draggable=true]')
      .dragTo(tab('To verify').locator('[draggable=true]'));
    await expect(desktop.getByRole('tab')).toHaveText([
      'Scratchpad',
      'Before release',
      'To verify'
    ]);
    await tab('Scratchpad').click();
    await page.mouse.move(750, 175);
    await page.screenshot({
      path: testInfo.outputPath('desktop-notes.png'),
      animations: 'disabled'
    });

    const mobile = await phone.newPage();
    expect((await mobile.request.get('/api/workbench/notes')).status()).toBe(401);
    await login(mobile, password);
    await mobile.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
    await mobile.goto('/console');
    const entry = mobile.getByRole('button', { name: 'Notes', exact: true });
    expect((await entry.boundingBox())?.width).toBe(36);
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
    await expect(dialog.getByRole('tab')).toHaveText(['Scratchpad', 'Before release', 'To verify']);
    await expectConnectedEditor(dialog);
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
      await noteActions.click();
      await expect(mobile.getByRole('menuitem', { name: 'All notes' })).toBeFocused();
      await mobile.keyboard.press('Escape');
      await expect(mobile.getByRole('menu')).toHaveCount(0);
      await expect(noteActions).toBeFocused();
      await expect(mobileText).toHaveValue(scratchpad);
      await expect(mobile).toHaveURL(url);
    });
    await dialog.getByRole('button', { name: 'Note actions' }).click();
    await mobile.getByRole('menuitem', { name: 'Reorder notes' }).click();
    const handle = dialog.getByRole('button', { name: 'Drag to reorder: Before release' });
    const from = (await handle.boundingBox())!;
    const to = (await dialog
      .getByRole('button', { name: 'Drag to reorder: To verify' })
      .boundingBox())!;
    await mobile.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await mobile.mouse.down();
    await mobile.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 4 });
    await mobile.mouse.up();
    await expect(dialog.getByRole('listitem')).toHaveText(['To verify', 'Before release']);
    await dialog.getByRole('button', { name: 'Move down: To verify' }).click();
    await expect(dialog.getByRole('listitem')).toHaveText(['Before release', 'To verify']);
    await dialog.getByRole('button', { name: 'Move up: To verify' }).click();
    await dialog.getByRole('button', { name: 'Back to note' }).click();
    await expect(dialog.getByRole('tab')).toHaveText(['Scratchpad', 'To verify', 'Before release']);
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
    await text.fill('Keep my draft as well.');
    await expect(
      desktop.getByText('This note changed on another device.', { exact: false })
    ).toBeVisible();
    await desktop.getByText('Version from another device').click();
    await expect(desktop.getByText(remoteText, { exact: true })).toBeVisible();
    await expect(text).toHaveValue('Keep my draft as well.');
    await page.screenshot({
      path: testInfo.outputPath('notes-conflict.png'),
      animations: 'disabled'
    });
    await desktop.getByRole('button', { name: 'Save as new note' }).click();
    await expect(tab('Keep my draft as well.')).toHaveAttribute('aria-selected', 'true');

    await tab('Before release').click();
    await desktop.getByRole('button', { name: 'Note actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete note' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete note' });
    await expect(confirm).toContainText('other devices');
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(tab('Before release')).toHaveAttribute('aria-selected', 'true');
    await desktop.getByRole('button', { name: 'Note actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete note' }).click();
    await confirm.getByRole('button', { name: 'Delete note', exact: true }).click();
    await expect(desktop.getByRole('tab')).toHaveText([
      'Scratchpad',
      'To verify',
      'Keep my draft as well.'
    ]);
    await entry.click();
    await expect(dialog.getByRole('tab')).toHaveText([
      'Scratchpad',
      'To verify',
      'Keep my draft as well.'
    ]);
    await mobile.reload();
    await entry.click();
    await expect(mobileText).toHaveValue(remoteText);
    await expect(dialog.getByRole('tab')).toHaveText([
      'Scratchpad',
      'To verify',
      'Keep my draft as well.'
    ]);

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
      await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
      await expect(mobileText).toHaveValue('Changes on this device.');
      await mobile.screenshot({
        path: testInfo.outputPath('06-conflict.png'),
        animations: 'disabled'
      });
      await useOtherVersion.click();
      await expect(mobileText).toHaveValue('Notes from the other device.');
      await expect(message).toHaveCount(0);
    });
  } finally {
    await phone.close();
    const restored = await page.request.post('/api/auth/change-password', {
      headers: { origin, 'x-csrf-token': await currentCsrf(page, origin) },
      data: { currentPassword: password, password: INITIAL_ADMIN_PASSWORD }
    });
    expect(restored.ok()).toBe(true);
  }
});
