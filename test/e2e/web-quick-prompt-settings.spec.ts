import { expect, test, type Page } from '@playwright/test';
import { json, mockConsoleApi } from './support/web-console-api.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

async function prepare(page: Page) {
  await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], []);
  await page.route('**/api/auth/me', (route) =>
    json(route, {
      authenticated: true,
      userId: 1,
      mustChangePassword: false,
      username: 'admin',
      isAdmin: true
    })
  );
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
}

async function openSettings(page: Page) {
  await page.goto('/console?view=settings&settings=quick-prompts');
  await page.getByRole('button', { name: 'Quick Prompts', exact: true }).click();
  await expect(page.locator('.quick-prompts')).toHaveAttribute('aria-busy', 'false');
}

async function edit(page: Page, phrase: string) {
  await page
    .locator('.prompt-item')
    .filter({ hasText: '#' + phrase })
    .getByRole('button', { name: 'Edit', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('textbox', { name: /Phrase$/ })).toHaveValue(phrase);
  return dialog;
}

for (const viewport of [
  { width: 1440, height: 900, theme: 'dark' },
  { width: 390, height: 844, theme: 'daylight' }
]) {
  test(`Quick prompt settings keep compact rows and reachable actions at ${viewport.width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: viewport.height });
    await prepare(page);
    await page.addInitScript((theme) => localStorage.setItem('mar.theme', theme), viewport.theme);
    const longBody = 'Review this prompt without losing any content.\n'.repeat(20);
    const longPhrase = 'long'.repeat(20);
    const prompts = [
      { id: 'short', phrase: 'review', prompt: 'Review and fix related issues.', updatedAt: 1 },
      { id: 'long', phrase: longPhrase, prompt: longBody, updatedAt: 2 }
    ];
    const writes: string[] = [];
    await page.route('**/api/quick-prompts**', (route) => {
      if (route.request().method() !== 'GET') writes.push(route.request().method());
      return json(route, { prompts });
    });
    await openSettings(page);
    await page.setViewportSize(viewport);
    const rows = page.locator('.prompt-item');
    await expect(rows).toHaveCount(2);
    const shortRow = rows.filter({ has: page.getByText('#review', { exact: true }) });
    const editAction = shortRow.getByRole('button', { name: 'Edit', exact: true });
    const deleteAction = shortRow.getByRole('button', { name: 'Delete', exact: true });
    await expect(editAction).toHaveClass(/mar-ui-button--default/);
    await expect(editAction).toHaveClass(/mar-ui-button--inline/);
    await expect(deleteAction).toHaveClass(/mar-ui-button--danger/);
    await expect(deleteAction).toHaveClass(/mar-ui-button--inline/);
    expect(
      await deleteAction.evaluate((button) => {
        const style = getComputedStyle(button);
        return (
          style.getPropertyValue('--mar-ui-button-fg').trim() ===
          style.getPropertyValue('--mar-control-color-danger').trim()
        );
      })
    ).toBe(true);
    const geometry = await shortRow.evaluate((row) => {
      const heading = row.querySelector('.mar-settings-list-heading')!.getBoundingClientRect();
      const actions = row.querySelector('.mar-settings-list-actions')!.getBoundingClientRect();
      const body = row.querySelector('p')!.getBoundingClientRect();
      const style = getComputedStyle(row);
      return {
        height: row.getBoundingClientRect().height,
        headingTop: heading.top,
        actionsTop: actions.top,
        headingRight: heading.right,
        actionsLeft: actions.left,
        bodyTop: body.top,
        borderLeft: style.borderLeftWidth,
        borderRadius: style.borderRadius
      };
    });
    expect(geometry.height).toBeLessThan(100);
    expect(Math.abs(geometry.headingTop - geometry.actionsTop)).toBeLessThan(4);
    expect(geometry.headingRight).toBeLessThanOrEqual(geometry.actionsLeft);
    expect(geometry.actionsTop).toBeLessThan(geometry.bodyTop);
    expect(geometry.borderLeft).toBe('0px');
    expect(geometry.borderRadius).toBe('0px');
    for (const row of await rows.all()) {
      expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true
      );
      await expect(row.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
      await expect(row.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
    }
    await page.screenshot({
      path: testInfo.outputPath('quick-prompts.png'),
      animations: 'disabled'
    });
    const editButton = rows
      .filter({ has: page.getByText(`#${longPhrase}`, { exact: true }) })
      .getByRole('button', { name: 'Edit', exact: true });
    await editButton.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog').getByRole('textbox', { name: /Prompt$/ })).toHaveValue(
      longBody
    );
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    await deleteAction.click();
    await expect(page.getByRole('dialog')).toContainText('#review');
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(writes).toEqual([]);
  });
}

test('Quick prompt settings create, edit, and retain failed drafts for retry', async ({ page }) => {
  await prepare(page);
  const prompts: { id: string; phrase: string; prompt: string; updatedAt: number }[] = [];
  const writes: { method: string; path: string; body: unknown }[] = [];
  let fail = false;
  await page.route('**/api/quick-prompts**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET') return json(route, { prompts });
    const body = request.postDataJSON() as { phrase: string; prompt: string };
    writes.push({ method: request.method(), path: new URL(request.url()).pathname, body });
    if (fail) return route.fulfill({ status: 503, json: { error: 'Save unavailable' } });
    const prompt = { id: 'saved', ...body, updatedAt: writes.length };
    prompts.splice(0, prompts.length, prompt);
    return json(route, { prompt });
  });
  await openSettings(page);
  await page.getByRole('button', { name: 'Add prompt', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: /Phrase$/ }).fill('created');
  await dialog.getByRole('textbox', { name: /Prompt$/ }).fill('Created body');
  await dialog.getByRole('textbox', { name: /Phrase$/ }).press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.prompt-item')).toContainText('Created body');
  expect(writes[0]).toEqual({
    method: 'POST',
    path: '/api/quick-prompts',
    body: { phrase: 'created', prompt: 'Created body' }
  });
  await edit(page, 'created');
  await dialog.getByRole('textbox', { name: /Prompt$/ }).fill('Retained edit');
  fail = true;
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.mar-message--error')).toContainText('Unable to save quick prompt');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: /Prompt$/ })).toHaveValue('Retained edit');
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  await expect(page.locator('.prompt-item')).toContainText('Created body');
  fail = false;
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.prompt-item')).toContainText('Retained edit');
  expect(writes[2]).toEqual({
    method: 'PATCH',
    path: '/api/quick-prompts/saved',
    body: { phrase: 'created', prompt: 'Retained edit' }
  });
});

test('Quick prompt deletion blocks stale refresh and other writes until the list is current', async ({
  page
}) => {
  await prepare(page);
  const pending = gate();
  let deleted = false;
  const prompts = [{ id: 'first', phrase: 'first', prompt: 'First body', updatedAt: 1 }];
  await page.route('**/api/quick-prompts**', async (route) => {
    if (route.request().method() === 'DELETE') {
      await pending.promise;
      deleted = true;
      return json(route, {});
    }
    return json(route, { prompts: deleted ? [] : prompts });
  });
  await openSettings(page);
  const panel = page.locator('.quick-prompts');
  const refresh = panel.getByRole('button', { name: 'Refresh', exact: true });
  const remove = panel.getByRole('button', { name: 'Delete', exact: true });
  await remove.click();
  const sent = page.waitForRequest(
    (request) => request.method() === 'DELETE' && request.url().endsWith('/api/quick-prompts/first')
  );
  try {
    await page.getByRole('dialog').getByRole('button', { name: 'OK', exact: true }).click();
    await sent;
    await expect(remove).toHaveAttribute('aria-busy', 'true');
    await expect(refresh).toBeDisabled();
    await expect(panel.getByRole('button', { name: 'Edit', exact: true })).toBeDisabled();
    await expect(panel.getByRole('button', { name: 'Add prompt', exact: true })).toBeDisabled();
  } finally {
    pending.release();
  }
  await expect(panel.getByText('No quick prompts yet.')).toBeVisible();
  await expect(refresh).toBeEnabled();
});

test('Quick prompt saves freeze both fields and keep the committed body after closing', async ({
  page
}) => {
  await prepare(page);
  const pending = gate();
  const started = gate();
  const prompt = { id: 'first', phrase: 'first', prompt: 'A', updatedAt: 1 };
  const writes: unknown[] = [];
  await page.route('**/api/quick-prompts**', async (route) => {
    if (route.request().method() === 'GET') return json(route, { prompts: [prompt] });
    const body = route.request().postDataJSON();
    writes.push(body);
    started.release();
    await pending.promise;
    Object.assign(prompt, body);
    return json(route, { prompt });
  });
  await openSettings(page);
  const dialog = await edit(page, 'first');
  const phrase = dialog.getByRole('textbox', { name: /Phrase$/ });
  const body = dialog.getByRole('textbox', { name: /Prompt$/ });
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  try {
    await body.fill('New body B');
    await save.click();
    await started.promise;
    await expect(phrase).toBeDisabled();
    await expect(body).toBeDisabled();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('.prompt-item').getByRole('button', { name: 'Edit' })).toBeDisabled();
  } finally {
    pending.release();
  }
  await expect(page.locator('.prompt-item')).toContainText('New body B');
  await edit(page, 'first');
  await expect(body).toHaveValue('New body B');
  await phrase.fill('renamed');
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([
    { phrase: 'first', prompt: 'New body B' },
    { phrase: 'renamed', prompt: 'New body B' }
  ]);
});

test('Quick prompt settings invalidate an in-flight save on close without reopening', async ({
  page
}) => {
  await prepare(page);
  const pending = gate();
  const started = gate();
  const prompts = [
    { id: 'first', phrase: 'first', prompt: 'First body', updatedAt: 1 },
    { id: 'second', phrase: 'second', prompt: 'Second body', updatedAt: 2 }
  ];
  let reads = 0;
  await page.route('**/api/quick-prompts**', async (route) => {
    if (route.request().method() === 'GET') {
      reads += 1;
      return json(route, { prompts });
    }
    started.release();
    await pending.promise;
    return json(route, { prompt: prompts[0] });
  });
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openSettings(page);
    const initialReads = reads;
    const pause = await page.addStyleTag({
      content:
        'dialog.mar-ui-dialog-overlay[open][data-closing] { animation-play-state: paused !important; }'
    });
    const dialog = await edit(page, 'first');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await started.promise;
    await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toHaveAttribute(
      'aria-busy',
      'true'
    );
    await dialog.getByRole('button', { name: 'Close this dialog', exact: true }).click();
    // The editor must unmount even if a native dialog exit animation cannot finish.
    const dialogRoot = page.locator('dialog.mar-ui-dialog-overlay');
    await expect(dialogRoot).toHaveCount(0);
    const response = page.waitForResponse((value) =>
      value.url().endsWith('/api/quick-prompts/first')
    );
    pending.release();
    await (await response).finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    );
    await expect(dialogRoot).toHaveCount(0);
    await expect(page.locator('.mar-ui-message')).toHaveCount(0);
    expect(reads).toBe(initialReads);
    await pause.evaluate((style) => (style as HTMLStyleElement).remove());
    const nextDialog = await edit(page, 'second');
    await expect(nextDialog.getByRole('textbox', { name: /Prompt$/ })).toHaveValue('Second body');
    await expect(nextDialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  } finally {
    pending.release();
  }
});

for (const outcome of ['success', 'failure'] as const) {
  test(
    'Quick prompt settings ignore late save ' + outcome + ' while a new editor saves',
    async ({ page }) => {
      await prepare(page);
      const old = gate();
      const current = gate();
      const oldStarted = gate();
      const currentStarted = gate();
      const prompts = [
        { id: 'first', phrase: 'first', prompt: 'First body', updatedAt: 1 },
        { id: 'second', phrase: 'second', prompt: 'Second body', updatedAt: 2 }
      ];
      let reads = 0;
      await page.route('**/api/quick-prompts**', async (route) => {
        if (route.request().method() === 'GET') {
          reads += 1;
          return json(route, { prompts });
        }
        if (new URL(route.request().url()).pathname.endsWith('/first')) {
          oldStarted.release();
          await old.promise;
          if (outcome === 'failure')
            return route.fulfill({ status: 503, json: { error: 'Old save failed' } });
        } else {
          currentStarted.release();
          await current.promise;
        }
        return json(route, {
          prompt: prompts.find((row) =>
            route
              .request()
              .url()
              .endsWith('/' + row.id)
          )
        });
      });
      try {
        await openSettings(page);
        const initialReads = reads;
        let dialog = await edit(page, 'first');
        await dialog.getByRole('button', { name: 'Save', exact: true }).click();
        await oldStarted.promise;
        if (outcome === 'success')
          await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        else await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        dialog = await edit(page, 'second');
        const save = dialog.getByRole('button', { name: 'Save', exact: true });
        await expect(save).not.toHaveAttribute('aria-busy', 'true');
        await save.click();
        await currentStarted.promise;
        await expect(save).toHaveAttribute('aria-busy', 'true');
        const response = page.waitForResponse((value) =>
          value.url().endsWith('/api/quick-prompts/first')
        );
        old.release();
        await (await response).finished();
        // Flush response handlers and Vue rendering, rather than sleeping for an arbitrary duration.
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            )
        );
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole('textbox', { name: /Phrase$/ })).toHaveValue('second');
        await expect(dialog.getByRole('textbox', { name: /Prompt$/ })).toHaveValue('Second body');
        await expect(save).toHaveAttribute('aria-busy', 'true');
        await expect(page.locator('.mar-ui-message')).toHaveCount(0);
        expect(reads).toBe(initialReads);
        const saved = page.waitForRequest(
          (value) => value.method() === 'GET' && value.url().endsWith('/api/quick-prompts')
        );
        current.release();
        await saved;
        await expect(dialog).toHaveCount(0);
        await expect(page.locator('.mar-message--success')).toContainText('Quick prompt saved.');
      } finally {
        old.release();
        current.release();
      }
    }
  );
}

for (const outcome of ['success', 'failure'] as const) {
  test(
    'Quick prompt settings ignore late refresh ' + outcome + ' after closing the editor',
    async ({ page }) => {
      await prepare(page);
      const refresh = gate();
      const refreshStarted = gate();
      let holdRefresh = false;
      const prompts = [{ id: 'first', phrase: 'first', prompt: 'First body', updatedAt: 1 }];
      await page.route('**/api/quick-prompts**', async (route) => {
        if (route.request().method() !== 'GET') return json(route, { prompt: prompts[0] });
        if (holdRefresh) {
          refreshStarted.release();
          await refresh.promise;
          if (outcome === 'failure')
            return route.fulfill({ status: 503, json: { error: 'Refresh unavailable' } });
        }
        return json(route, { prompts });
      });
      try {
        await openSettings(page);
        const dialog = await edit(page, 'first');
        holdRefresh = true;
        await dialog.getByRole('button', { name: 'Save', exact: true }).click();
        await refreshStarted.promise;
        await dialog.locator('.mar-ui-dialog__close').click();
        await expect(dialog).toHaveCount(0);
        refresh.release();
        await expect(page.locator('.quick-prompts')).toHaveAttribute('aria-busy', 'false');
        await expect(page.locator('.mar-ui-message')).toHaveCount(0);
        if (outcome === 'failure') {
          await expect(page.locator('.quick-prompts')).toContainText(
            'Unable to load quick prompts'
          );
          await page.getByRole('button', { name: 'Add prompt', exact: true }).click();
          await expect(dialog.getByRole('textbox', { name: /Phrase$/ })).toHaveValue('');
          await expect(dialog.getByRole('textbox', { name: /Prompt$/ })).toHaveValue('');
        } else {
          await edit(page, 'first');
          await expect(dialog.getByRole('textbox', { name: /Prompt$/ })).toHaveValue('First body');
        }
        await expect(dialog.getByRole('button', { name: 'Save', exact: true })).not.toHaveAttribute(
          'aria-busy',
          'true'
        );
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      } finally {
        refresh.release();
      }
    }
  );
}
