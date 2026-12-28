import { expect } from '@playwright/test';
import assert from 'node:assert/strict';

async function reservePreview(target, kind) {
  await target.evaluate((kind) => {
    const button = document.createElement(kind === 'markdown' ? 'textarea' : 'button');
    if (kind === 'markdown') {
      button.readOnly = true;
      button.className = 'file-text-preview';
    }
    button.id = 'reserve-preview';
    button.textContent = 'Preview';
    if (kind === 'site') button.setAttribute('role', 'menuitem');
    const reserve = () => {
      const w = window.open('', kind === 'site' ? '_blank' : 'mar-' + kind + '-preview:linked');
      w.opener = null;
      w.focus();
      window.pendingPreview = w;
      if (kind === 'html' && window === window.top && window.marDesktop)
        window.extraPreview = window.open('', '_blank');
    };
    if (kind === 'markdown')
      button.onkeydown = (e) => {
        if (e.key.toLowerCase() === 'v' && e.ctrlKey && e.shiftKey) reserve();
      };
    else button.onclick = reserve;
    document.body.append(button);
  }, kind);
  const button = target.locator('#reserve-preview');
  if (kind === 'markdown') await button.press('Control+Shift+v');
  else if (kind === 'site') await button.press('Enter');
  else await button.click({ timeout: 2500 });
  await button.evaluate((el) => el.remove());
}

export async function checkPreviewHandoff(client, page) {
  await client.evaluate(({ dialog }) => {
    globalThis.originalPrompt = dialog.showMessageBoxSync;
    globalThis.externalPrompts = 0;
    dialog.showMessageBoxSync = () => ++globalThis.externalPrompts;
  });
  try {
    const previous = await client.evaluate(() => globalThis.previewOpened);
    const automatic = await page.evaluate(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'V', ctrlKey: true, shiftKey: true })
      );
      const w = window.open('', 'mar-markdown-preview:linked', 'marPreviewAllowed=yes');
      window.automaticPreview = w;
      w.opener = null;
      return (
        location.origin +
        '/console?standaloneFile=1&markdownPreview=1&path=auto.md#preview=' +
        'f'.repeat(64)
      );
    });
    await page.evaluate((url) => window.automaticPreview.location.replace(url), automatic);
    await expect.poll(() => page.evaluate(() => window.automaticPreview.closed)).toBe(true);
    assert.equal(await client.evaluate(() => globalThis.previewOpened), previous);
    // Paste into a rich text field is not the file editor's preview command.
    for (const editor of [false, true]) {
      await page.evaluate((editor) => {
        const host = document.createElement('div');
        host.id = 'preview-field';
        if (editor) host.className = 'file-preview-content-code';
        const field = document.createElement('div');
        field.contentEditable = 'true';
        if (editor) field.className = 'cm-content';
        field.onkeydown = (e) => {
          if (e.key.toLowerCase() !== 'v') return;
          e.preventDefault();
          window.fieldPreview = window.open('', '_blank');
        };
        host.append(field);
        document.body.append(host);
      }, editor);
      await page.locator('#preview-field div').press('Control+Shift+v');
      await page.evaluate((url) => window.fieldPreview.location.replace(url), automatic);
      await expect.poll(() => page.evaluate(() => window.fieldPreview.closed)).toBe(true);
      assert.equal(
        await client.evaluate(() => globalThis.previewOpened),
        editor ? automatic : previous
      );
      await page.locator('#preview-field').evaluate((el) => el.remove());
    }
    for (const kind of ['markdown', 'html', 'site']) {
      await reservePreview(page, kind);
      if (kind === 'html') {
        const last = await client.evaluate(() => globalThis.previewOpened);
        await page.evaluate(
          (url) => window.extraPreview.location.replace(url),
          automatic.replace('auto.md', 'extra.md')
        );
        await expect.poll(() => page.evaluate(() => window.extraPreview.closed)).toBe(true);
        assert.equal(await client.evaluate(() => globalThis.previewOpened), last);
      }
      const preview = await page.evaluate((kind) => {
        return (
          location.origin +
          (kind === 'site'
            ? '/api/nodes/n/conversations/w/html-preview/example.html?q=1&__mar_preview=' +
              'b'.repeat(64) +
              '#part'
            : '/console?standaloneFile=1&nodeId=n&workspaceId=w&path=doc.' +
              (kind === 'html' ? 'html' : 'md') +
              '&' +
              kind +
              'Preview=1#preview=' +
              'a'.repeat(64))
        );
      }, kind);
      const visible = await client.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some(
          (win) => win.isVisible() && ['', 'about:blank'].includes(win.webContents.getURL())
        )
      );
      await page.evaluate((url) => window.pendingPreview.location.replace(url), preview);
      await expect.poll(() => client.evaluate(() => globalThis.previewOpened)).toBe(preview);
      await expect.poll(() => page.evaluate(() => window.pendingPreview.closed)).toBe(true);
      assert.equal(visible, false);
    }
    const direct = await page.evaluate(() => {
      const url =
        location.origin +
        '/console?standaloneFile=1&markdownPreview=1&nodeId=n&workspaceId=w&path=other.md#preview=' +
        'c'.repeat(64);
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.id = 'direct-preview';
      link.textContent = 'Direct preview';
      document.body.append(link);
      return url;
    });
    await page.locator('#direct-preview').click({ timeout: 2500 });
    await expect.poll(() => client.evaluate(() => globalThis.previewOpened)).toBe(direct);
    await page.locator('#direct-preview').evaluate((el) => el.remove());
    assert.equal(await client.evaluate(() => globalThis.externalPrompts), 0);
  } finally {
    await client.evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = globalThis.originalPrompt;
    });
  }
}

export async function checkPreviewCleanup(client, child) {
  // A browser failure must not silently load a ticket in another Desktop window.
  await client.evaluate(({ shell, dialog }) => {
    globalThis.restoreBrowser = [shell.openExternal, dialog.showErrorBox];
    globalThis.browserFailures = 0;
    shell.openExternal = async () => {
      throw new Error('No browser');
    };
    dialog.showErrorBox = () => {
      globalThis.browserFailures++;
    };
  });
  try {
    await reservePreview(child, 'markdown');
    await child.evaluate(() => {
      const w = window.pendingPreview;
      w.location.replace(
        '/console?standaloneFile=1&markdownPreview=1&nodeId=n&workspaceId=w&path=doc.md#preview=' +
          'd'.repeat(64)
      );
    });
    await expect.poll(() => client.evaluate(() => globalThis.browserFailures)).toBe(1);
    await expect.poll(() => child.evaluate(() => window.pendingPreview.closed)).toBe(true);
  } finally {
    await client.evaluate(({ shell, dialog }) => {
      [shell.openExternal, dialog.showErrorBox] = globalThis.restoreBrowser;
    });
  }
  // A reload discards the issuing script before it can dispose of the reservation.
  const reservations = () =>
    client.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().filter((win) =>
          ['', 'about:blank'].includes(win.webContents.getURL())
        ).length
    );
  const baseline = await reservations();
  await reservePreview(child, 'html');
  await expect.poll(reservations).toBe(baseline + 1);
  await child.reload();
  await expect.poll(reservations, { timeout: 1500 }).toBe(baseline);
}
