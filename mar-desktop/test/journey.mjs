import { checkPreviewHandoff, checkPreviewCleanup } from './preview-handoff.mjs';
import { _electron, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import test from 'node:test';
async function requestNotifications(client, page, allow, server) {
  const opening = client.waitForEvent('window', { timeout: 4000 });
  const result = page.evaluate(() => Notification.requestPermission());
  const panel = await opening;
  await panel.waitForURL((url) => url.hash === '#permission');
  const prompt = panel.getByRole('dialog');
  await expect(prompt).toHaveAccessibleName(/notifications|桌面通知/);
  if (server) await expect(prompt).toContainText(server);
  await prompt.getByRole('button', { name: allow ? /^(Allow|允许)$/ : /^(Deny|拒绝)$/ }).click();
  return result;
}

function hasSecureStorage(client) {
  return client.evaluate(
    async ({ safeStorage }) =>
      (await safeStorage.isAsyncEncryptionAvailable()) &&
      (process.platform !== 'linux' ||
        !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))
  );
}

// No shared account, app profile, Web server or actual desktop input.
test('setup, isolated workbench and named popup', { timeout: 45000 }, async (t) => {
  const id = randomUUID();
  let initial = true;
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    const pending = initial || req.url.includes('standaloneFile');
    initial = false;
    res.end(
      (pending ? '<html data-mar-palette="pending">' : '<html>') +
        '<title>Fixture</title><button>Open</button><button class="desktop-downloads" style="position:fixed;right:186px;top:8px;height:28px">Downloads</button><button class="desktop-menu" style="position:fixed;right:148px;top:8px;height:28px">...</button></html>'
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/console';
  const client = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: [resolve(import.meta.dirname, '..')],
    env: { ...process.env, MAR_TEST_RUN_ID: id },
    timeout: 15000
  });
  const dir = await client.evaluate(({ app }) => app.getPath('userData'));
  t.after(async () => {
    await client.close();
    if (dir.endsWith(id)) await rm(dir, { recursive: true, force: true });
  });
  const form = await client.firstWindow();
  form.setDefaultTimeout(8000);
  await form.waitForSelector('form');
  await expect(form.locator('#setup-intro')).toHaveText(
    /^(连接到 MAR 服务器，开始使用工作台。|Connect to a MAR server to get started[.])$/,
    { timeout: 1500 }
  );
  await expect(form.locator('h1 img')).toBeVisible({ timeout: 1500 });
  assert.ok(await form.locator('h1 img').evaluate((img) => img.naturalWidth > 0));
  await expect(form.locator('#version')).toHaveText(
    'v' + (await client.evaluate(({ app }) => app.getVersion()))
  );
  await expect(form.locator('form')).not.toContainText(/https?/i);
  await expect(form.locator('input')).not.toHaveAttribute('placeholder', /https?/i);
  await form.emulateMedia({ colorScheme: 'dark' });
  await expect(form.locator('html')).toHaveAttribute('data-theme', 'dark');
  await form.emulateMedia({ colorScheme: 'light' });
  await expect(form.locator('html')).not.toHaveAttribute('data-theme', 'dark');
  await expect(form.locator('footer .mar-ui-button')).toHaveCount(3);
  await form.locator('.setup-nodes').hover();
  await expect(form.locator('.setup-nodes')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  assert.equal(
    await form.evaluate(() => document.documentElement.scrollHeight <= innerHeight),
    true
  );
  await form.screenshot({ path: 'test/runs/' + id + '/startup.png' });
  const startupSize = await form.evaluate(() => [innerWidth, innerHeight]);
  const nodeOpening = client.waitForEvent('window', { timeout: 5000 });
  await form.click('.setup-nodes');
  const nodePanel = await nodeOpening;
  await nodePanel.waitForURL((u) => u.hash === '#nodes');
  await expect.poll(() => nodePanel.evaluate(() => innerHeight)).toBeGreaterThanOrEqual(600);
  await expect(nodePanel.getByRole('dialog')).toHaveAccessibleName(/Local nodes|本机节点/);
  await expect(nodePanel.locator('.mar-ui-dialog__footer .mar-ui-button--primary')).toBeDisabled();
  assert.equal(await nodePanel.evaluate(() => typeof window.localDesktop.connect), 'undefined');
  assert.equal(await form.evaluate(() => typeof window.localDesktop.manage), 'undefined');
  assert.equal(await form.evaluate(() => typeof window.localDesktop.onNodeConfirm), 'undefined');
  // Exercise the isolated preload without executing a real local installation.
  for (const approved of [false, true]) {
    await client.evaluate(({ webContents }, approved) => {
      const web = webContents.getAllWebContents().find((w) => w.getURL().endsWith('#nodes'));
      globalThis.nodeReply = undefined;
      web.ipc.once('local:node-answer', (event, id, value) => {
        globalThis.nodeReply = [event.senderFrame === web.mainFrame, id, value];
      });
      web.send('local:node-confirm', approved ? 2 : 1, {
        title: 'Uninstall node',
        detail: 'Test node',
        button: 'Uninstall',
        danger: true
      });
    }, approved);
    const question = nodePanel.getByRole('dialog', { name: 'Uninstall node' });
    await expect(question.getByRole('button', { name: /^(Cancel|取消)$/ })).toBeFocused();
    if (approved) await question.getByRole('button', { name: 'Uninstall' }).click();
    else await nodePanel.keyboard.press('Escape');
    await expect
      .poll(() => client.evaluate(() => globalThis.nodeReply))
      .toEqual([true, approved ? 2 : 1, approved]);
    await expect(question).toHaveCount(0);
  }
  await nodePanel.keyboard.down('Escape').catch((e) => {
    if (!nodePanel.isClosed()) throw e;
  });
  await expect.poll(() => nodePanel.isClosed()).toBe(true);
  const reopeningNodes = client.waitForEvent('window', { timeout: 5000 });
  await form.click('.setup-nodes');
  const reopenedNodes = await reopeningNodes;
  await reopenedNodes.waitForURL((u) => u.hash === '#nodes');
  await expect(reopenedNodes.getByRole('dialog')).toBeVisible();
  await reopenedNodes.mouse.click(8, 8);
  await expect.poll(() => reopenedNodes.isClosed()).toBe(true);
  await expect.poll(() => form.evaluate(() => [innerWidth, innerHeight])).toEqual(startupSize);
  await expect(form.getByRole('combobox')).toHaveAccessibleName(/服务器地址|Server address/);
  await form.fill('input', 'file:///tmp');
  await form.click('button[type=submit]');
  await form.waitForSelector('[aria-invalid=true]');
  await form.fill('input', url);
  await form.click('button[type=submit]');
  const page = await client
    .context()
    .waitForEvent('page', { predicate: (page) => page.url() === url, timeout: 3000 })
    .catch(() =>
      client
        .context()
        .pages()
        .find((p) => p.url() === url)
    );
  assert.ok(page);
  async function reveal(target, file) {
    const visible = () =>
      client.evaluate(
        ({ BrowserWindow }, file) =>
          BrowserWindow.getAllWindows()
            .find((w) =>
              file
                ? w.webContents.getURL().includes('standaloneFile')
                : w.webContents.getURL().startsWith('http:') &&
                  !w.webContents.getURL().includes('standaloneFile')
            )
            ?.isVisible(),
        file
      );
    await target.waitForLoadState();
    await target.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))
        )
    );
    // A child must already be visible while its palette is still pending.
    assert.equal(await visible(), file);
    await target.evaluate(() => {
      document.documentElement.style.background = '#112233';
      document.documentElement.dataset.marPalette = 'ready';
    });
    await expect.poll(visible, { timeout: 1000 }).toBe(true);
  }
  await reveal(page, false);
  assert.deepEqual(
    await page.evaluate(() => [
      window.marDesktop.version,
      window.marDesktop.desktopVersion,
      typeof window.require,
      typeof window.localDesktop
    ]),
    [1, await client.evaluate(({ app }) => app.getVersion()), 'undefined', 'undefined']
  );
  await client.evaluate(({ shell }) => {
    shell.openExternal = async (url) => {
      globalThis.previewOpened = url;
    };
  });
  async function checkExternal(target, href) {
    await client.evaluate(({ dialog }) => {
      globalThis.originalPrompt = dialog.showMessageBoxSync;
      globalThis.externalPrompts = 0;
      dialog.showMessageBoxSync = () => ++globalThis.externalPrompts;
    });
    try {
      await target.evaluate((url) => {
        const link = document.createElement('a');
        link.id = 'external-link';
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.href = url;
        link.textContent = 'External';
        document.body.append(link);
      }, href);
      const link = target.locator('#external-link');
      if (target === page) await link.click({ timeout: 2500 });
      else {
        await link.focus();
        await client.evaluate(({ BrowserWindow }, address) => {
          const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === address);
          win.focus();
          for (const type of ['keyDown', 'keyUp'])
            win.webContents.sendInputEvent({ type, keyCode: 'Enter' });
        }, target.url());
      }
      await expect.poll(() => client.evaluate(() => globalThis.previewOpened)).toBe(href);
      await target.evaluate(() => {
        window.open('https://example.org/automatic');
        const input = document.createElement('textarea');
        input.id = 'external-typing';
        input.onkeyup = () => {
          window.open('https://example.org/unrelated');
          input.remove();
        };
        document.body.append(input);
        input.focus();
      });
      await client.evaluate(({ BrowserWindow }, address) => {
        const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === address);
        win.focus();
        for (const type of ['keyDown', 'keyUp'])
          win.webContents.sendInputEvent({ type, keyCode: 'Space' });
      }, target.url());
      await expect(target.locator('#external-typing')).toHaveCount(0, { timeout: 1500 });
      for (const invalid of [
        'custom-scheme://example.org/',
        'https://user:password@example.org/'
      ]) {
        await link.evaluate((el, url) => {
          el.href = url;
        }, invalid);
        await link.click({ timeout: 2500 });
      }
      await link.evaluate((el) => el.remove());
      assert.deepEqual(
        await client.evaluate(() => [globalThis.externalPrompts, globalThis.previewOpened]),
        [0, href]
      );
      if (target === page) {
        await target.evaluate(() => {
          const terminal = document.createElement('div');
          terminal.className = 'xterm';
          terminal.textContent = 'Terminal URL';
          terminal.onmouseup = () =>
            window.open('https://example.org/terminal', '_blank', 'noopener,noreferrer');
          terminal.onclick = () => window.open('https://example.org/duplicate');
          document.body.append(terminal);
        });
        await target.locator('.xterm').click({ modifiers: ['Control'], timeout: 2000 });
        await target.locator('.xterm').evaluate((el) => el.remove());
        assert.equal(
          await client.evaluate(() => globalThis.previewOpened),
          'https://example.org/terminal'
        );
      }
    } finally {
      await client.evaluate(({ dialog }) => {
        dialog.showMessageBoxSync = globalThis.originalPrompt;
      });
    }
  }
  await checkExternal(page, 'https://example.org/docs?q=desktop#start');
  async function checkDocumentation(target, path, destination = '_blank') {
    const sameWindow = destination !== '_blank';
    const original = target.url();
    const href = new URL(path, url).href;
    const count = client.windows().length;
    await target.evaluate(
      ({ href, destination }) => {
        const link = document.createElement('a');
        link.id = 'documentation';
        link.href = href;
        link.textContent = 'Guide';
        if (destination !== null) link.target = destination;
        if (destination !== '_blank')
          link.addEventListener('click', (event) => event.stopPropagation());
        document.body.prepend(link);
      },
      { href, destination }
    );
    const link = target.locator('#documentation');
    if (sameWindow) {
      await link.evaluate((el) =>
        el.addEventListener('click', (event) => event.preventDefault(), { once: true })
      );
      await link.click({ timeout: 2500 });
      await expect.poll(() => link.getAttribute('target')).toBe(destination);
      assert.notEqual(await client.evaluate(() => globalThis.previewOpened), href);
      await link.press('Enter', { timeout: 2500 });
    } else await link.click({ timeout: 2500 });
    await expect
      .poll(() => client.evaluate(() => globalThis.previewOpened), { timeout: 2000 })
      .toBe(href);
    if (sameWindow) await expect.poll(() => link.getAttribute('target')).toBe(destination);
    assert.equal(target.url(), original);
    assert.equal(client.windows().length, count);
    await target.locator('#documentation').evaluate((link) => link.remove());
  }
  await checkDocumentation(page, '/docs/deployment/node-installation');
  await checkDocumentation(page, '/docs/en-US/getting-started/overview?lang=en#start', null);
  await checkDocumentation(page, '/docs/reference/commands', '_top');
  await checkDocumentation(page, '/THIRD_PARTY_NOTICES.txt');
  await page
    .evaluate(() => window.open('/docs/automatic') === null)
    .then((blocked) => assert.equal(blocked, true));
  assert.equal(
    await client.evaluate(() => globalThis.previewOpened),
    new URL('/THIRD_PARTY_NOTICES.txt', url).href
  );
  await checkPreviewHandoff(client, page);
  const opened = client.context().waitForEvent('page', { timeout: 5000 });
  await page.evaluate(() => {
    const w = window.open('', 'mar-file-preview');
    window.fileTarget = w;
    w.opener = null;
    w.location.replace('/console?standaloneFile=1');
    w.focus();
  });
  const child = await opened;
  await child.waitForURL('**/*standaloneFile=1', { timeout: 5000 });
  assert.equal(await child.evaluate(() => typeof window.marDesktop), 'undefined');
  await reveal(child, true);
  await checkPreviewCleanup(client, child);
  await checkExternal(child, 'http://example.org/guide');
  await checkDocumentation(child, '/docs/runners/mar-agent#custom-connector-development');
  await checkDocumentation(child, '/docs/', null);
  await checkDocumentation(child, '/docs/getting-started/overview', '_parent');
  await child.evaluate(() =>
    window.addEventListener('mar-open-standalone-file', (event) => event.preventDefault())
  );
  const fileId = await client.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('standaloneFile'))
        .id
  );
  for (const hidden of [false, true]) {
    await client.evaluate(
      ({ BrowserWindow }, [id, hidden]) => {
        const win = BrowserWindow.fromId(id);
        if (hidden) {
          if (process.platform === 'win32') win.minimize();
          else win.hide();
        }
        BrowserWindow.getAllWindows()
          .find((w) => w.id !== id)
          .focus();
      },
      [fileId, hidden]
    );
    await expect
      .poll(() => client.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id))
      .not.toBe(fileId);
    await page.evaluate(() => {
      const target = window.fileTarget;
      target.dispatchEvent(
        new CustomEvent('mar-open-standalone-file', {
          cancelable: true,
          detail: { url: target.location.href }
        })
      );
      target.focus();
    });
    await expect
      .poll(() => client.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id), {
        timeout: 1800
      })
      .toBe(fileId);
    await expect.poll(() => child.evaluate(() => document.hasFocus())).toBe(true);
  }
  const hasMenu = () =>
    client.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some((w) =>
        w.contentView.children.some((v) => v.webContents?.getURL().endsWith('popup.html'))
      )
    );
  const activeMenu = async () => {
    await expect.poll(hasMenu).toBe(true);
    const menus = client.windows().filter((w) => w.url().endsWith('/popup.html'));
    for (const menu of menus) if (await menu.evaluate(() => document.hasFocus())) return menu;
    throw Error('No focused menu');
  };
  const menusHidden = () => expect.poll(hasMenu).toBe(false);
  const inWorkbench = async (hash) => {
    await expect
      .poll(() =>
        client.evaluate(({ BrowserWindow }, hash) => {
          const windows = BrowserWindow.getAllWindows();
          return (
            windows.length === 1 &&
            windows[0].webContents.getURL().startsWith('http:') &&
            windows[0].contentView.children.some((view) =>
              view.webContents?.getURL().endsWith(hash)
            )
          );
        }, hash)
      )
      .toBe(true);
  };
  // The file window's Alt menu opens local dialogs in the original workbench.
  const openFromFile = async () => {
    await client.evaluate(({ BrowserWindow }, id) => {
      const win = BrowserWindow.fromId(id);
      const owner = BrowserWindow.getAllWindows().find((w) => w.id !== id);
      if (process.platform === 'win32') owner.minimize();
      else owner.hide();
      win.focus();
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Alt' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Alt' });
    }, fileId);
    const menu = await activeMenu();
    await menu.getByRole('menuitem', { name: /Local nodes|本机节点/ }).click({ timeout: 3000 });
    await menusHidden();
    await expect
      .poll(
        () =>
          client.evaluate(({ BrowserWindow }, id) => {
            const owner = BrowserWindow.getAllWindows().find((w) => w.id !== id);
            return owner.isVisible() && !owner.isMinimized() && owner.isFocused();
          }, fileId),
        { timeout: 1600 }
      )
      .toBe(true);
  };
  await openFromFile();
  const nodeDialog = () => client.windows().find((w) => w.url().endsWith('#nodes'));
  await expect.poll(() => !!nodeDialog()).toBe(true);
  const existingNodes = nodeDialog();
  await expect
    .poll(() => existingNodes.evaluate(() => document.hasFocus()), { timeout: 1600 })
    .toBe(true);
  await openFromFile();
  assert.equal(nodeDialog(), existingNodes);
  await expect
    .poll(() => existingNodes.evaluate(() => document.hasFocus()), { timeout: 1600 })
    .toBe(true);
  await existingNodes.keyboard.press('Escape');
  await expect.poll(() => existingNodes.isClosed()).toBe(true);
  // On Windows the Playwright page closes before its native window is removed.
  async function closeFile(file) {
    await file.close();
    await expect
      .poll(() => client.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBe(1);
  }
  const menuLabels = [
    /Change server|更换服务器/,
    /Local nodes|本机节点/,
    /Reload|重新加载/,
    /View latest version|查看最新版本/,
    /Quit|退出/
  ];
  await child.bringToFront();
  if (process.platform === 'win32') {
    await client.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes('standaloneFile')
      );
      win.setBounds({ x: 74, y: 82, width: 710, height: 520 });
      win.focus();
    });
    await client.evaluate(({ BrowserWindow }) => {
      const web = BrowserWindow.getFocusedWindow().webContents;
      web.sendInputEvent({ type: 'keyDown', keyCode: 'Alt' });
      web.sendInputEvent({ type: 'keyUp', keyCode: 'Alt' });
    });
    const fileMenu = await activeMenu();
    await expect(fileMenu.getByRole('menuitem')).toHaveText(menuLabels);
    await fileMenu.keyboard.press('Escape');
    await menusHidden();
    const shape = await client.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes('standaloneFile')
      );
      return [win.isAlwaysOnTop(), win.getBounds()];
    });
    assert.equal(shape[0], false);
    await closeFile(child);
    const again = client.context().waitForEvent('page', { timeout: 5000 });
    await page.evaluate(() => {
      window.open('/console?standaloneFile=1', 'mar-file-preview');
    });
    const restored = await again;
    await restored.waitForURL('**/*standaloneFile=1', { timeout: 5000 });
    await reveal(restored, true);
    const actual = await client.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes('standaloneFile')
      );
      return [w.isAlwaysOnTop(), w.getBounds()];
    });
    assert.deepEqual(actual, shape);
    await closeFile(restored);
  } else await closeFile(child);
  const offset = (target) =>
    target.evaluate(() => parseFloat(getComputedStyle(document.documentElement).paddingTop));
  assert.equal(
    await client.evaluate(
      ({ BrowserWindow }, url) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL() === url)
          ?.contentView.children.filter((v) => !v.webContents?.getURL().endsWith('#actions'))
          .length,
      url
    ),
    0
  );
  const hostActions = client.windows().find((w) => w.url().endsWith('#actions'));
  const captionMenu = hostActions.locator('.desktop-menu');
  await expect(captionMenu).toHaveAccessibleName(/^(More|更多)$/);
  await expect(captionMenu.locator('svg circle')).toHaveCount(3);
  if (process.platform === 'win32') {
    await expect.poll(() => offset(page)).toBe(32);
    await page.bringToFront();
    await captionMenu.click({ timeout: 3000 });
    const menu = await activeMenu();
    const opening = client.waitForEvent('window', { timeout: 5000 });
    await menu.getByRole('menuitem', { name: menuLabels[0] }).click({ timeout: 3000 });
    const setup = await opening;
    await setup.waitForURL((u) => u.hash === '#setup', { timeout: 5000 });
    await expect(setup.getByRole('dialog')).toBeVisible();
    await setup.keyboard.press('Escape');
    await expect.poll(() => setup.isClosed()).toBe(true);
  }
  await page.evaluate(() => {
    window.marDesktop.overlay(true);
    window.marDesktop.appearance({
      page: '#112233',
      panel: '#233445',
      chrome: '#334455',
      text: '#ffffff',
      accent: '#dddddd',
      dark: true
    });
  });
  await expect.poll(() => offset(page)).toBe(0);
  await expect(captionMenu).toHaveCount(1);
  await page.evaluate(() => (document.documentElement.lang = 'zh-CN'));
  await expect(captionMenu).toHaveAccessibleName('更多');
  const captionDownloads = hostActions.locator('.desktop-downloads');
  await expect(hostActions.locator('button[title]')).toHaveCount(0);
  const hintPage = client.waitForEvent('window', {
    predicate: (w) => w.url().endsWith('#hint'),
    timeout: 4000
  });
  await captionDownloads.hover();
  const hintView = await hintPage;
  const hint = hintView.getByRole('tooltip');
  await expect(hint).toHaveText('下载管理（Ctrl+J）');
  await expect(hint).toBeInViewport({ ratio: 1 });
  await expect(hint).toHaveCSS('opacity', '1');
  await hostActions.screenshot({ path: join('test/runs', id, 'host-actions.png') });
  await hintView.screenshot({ path: join('test/runs', id, 'downloads-hint.png') });
  await page.evaluate(() => {
    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape') document.body.dataset.escape = 'received';
      },
      { once: true }
    );
  });
  // CDP keyboard injection bypasses Electron's before-input-event.
  const escape = () =>
    client.evaluate(({ BrowserWindow }) => {
      const web = BrowserWindow.getFocusedWindow().webContents;
      for (const type of ['keyDown', 'keyUp']) web.sendInputEvent({ type, keyCode: 'Escape' });
    });
  await escape();
  await expect(hint).toHaveCount(0);
  await expect(captionDownloads).not.toHaveAttribute('aria-describedby');
  await expect(page.locator('body')).not.toHaveAttribute('data-escape');
  await escape();
  await expect(page.locator('body')).toHaveAttribute('data-escape', 'received');
  await captionMenu.hover();
  await expect(hint).toHaveText('更多（Alt）');
  await hostActions.mouse.move(34, 10);
  await expect(hint).toHaveCount(0);
  await page.evaluate(() => (document.documentElement.lang = 'en-US'));
  await expect
    .poll(() =>
      client.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((w) =>
          w.contentView.children.some((v) => v.webContents?.getURL().endsWith('#hint'))
        )
      )
    )
    .toBe(false);
  await expect(page.locator('.mar-caption-menu')).toHaveCount(0);
  if (process.platform === 'win32') {
    const top = await page.evaluate(() => {
      const dialog = document.createElement('dialog');
      dialog.className = 'mar-ui-dialog-overlay';
      dialog.style.cssText = 'position:fixed;inset:0;margin:0;height:auto';
      document.body.append(dialog);
      dialog.showModal();
      const y = dialog.getBoundingClientRect().top;
      dialog.remove();
      return y;
    });
    assert.ok(top >= 40);
  }
  const show = async () => {
    const workbench = client
      .context()
      .pages()
      .find((p) => p.url().startsWith('http:') && !p.isClosed());
    await expect
      .poll(() =>
        client.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().some(
            (w) =>
              w.isVisible() &&
              w.webContents.getURL().startsWith('http:') &&
              !w.webContents.getURL().includes('standaloneFile')
          )
        )
      )
      .toBe(true);
    await workbench.bringToFront();
    await workbench.evaluate(() => window.marDesktop.showMenu());
    const menu = await activeMenu();
    const opening = client.waitForEvent('window', { timeout: 5000 });
    await menu.locator('button').first().click({ timeout: 3000 });
    const panel = await opening;
    await panel.waitForURL((u) => u.hash === '#setup', { timeout: 5000 });
    await inWorkbench('#setup');
    await expect(panel.getByRole('dialog')).toBeVisible();
    return panel;
  };
  const trigger = captionMenu;
  await trigger.click();
  const popup = await activeMenu();
  await expect(popup.getByRole('menu')).toHaveCSS('opacity', '1');
  await trigger.click();
  await menusHidden();
  await trigger.click();
  await activeMenu();
  await trigger.dblclick();
  await expect(popup.getByRole('menu')).toHaveCSS('opacity', '1');
  await expect.poll(() => popup.evaluate(() => document.hasFocus())).toBe(true);
  await inWorkbench('/popup.html');
  await popup.waitForSelector('[role=menu] button', { timeout: 5000 });
  await expect(popup.locator('[role=menu] > button')).toHaveText(
    process.platform === 'win32'
      ? [...menuLabels.slice(0, -1), /Close to tray|关闭到托盘/, menuLabels.at(-1)]
      : menuLabels
  );
  await expect(popup.locator('html')).toHaveCSS('overflow', 'clip');
  await expect(popup.getByRole('menu')).toBeInViewport({ ratio: 1 });
  await expect(popup.locator('[role=menu]')).toHaveCSS('background-color', 'rgb(35, 52, 69)');
  await expect(popup.locator('[role=menu] > button:not(:has(svg))')).toHaveCount(0);
  const recolor = async (panel, dark) => {
    await page.evaluate(
      (dark) =>
        window.marDesktop.appearance(
          dark
            ? {
                page: '#112233',
                panel: '#233445',
                chrome: '#334455',
                text: '#ffffff',
                accent: '#dddddd',
                ui: {
                  '--mar-ui-primary-button-bg': '#ffab91',
                  '--mar-ui-primary-button-fg': '#241008',
                  '--mar-ui-primary-button-hover': '#ffcabb',
                  '--mar-ui-primary-button-active': '#ed9273',
                  '--mar-ui-primary-button-border': '#00000000',
                  '--mar-ui-shadow-soft': '#10203033',
                  '--mar-ui-shadow-medium': '#30102066',
                  '--mar-ui-overlay-border': '#efba98',
                  '--mar-ui-overlay-scrim': '#22112266',
                  '--mar-ui-control-focus': '#ffceaa'
                },
                dark
              }
            : {
                page: '#f8fafc',
                panel: '#ffffff',
                chrome: '#ffffff',
                text: '#161616',
                accent: '#0055aa',
                dark
              }
        ),
      dark
    );
    await expect(panel.locator('.mar-ui-dialog,main.downloads,[role=menu]')).toHaveCSS(
      'background-color',
      dark ? 'rgb(35, 52, 69)' : 'rgb(255, 255, 255)'
    );
  };
  // A theme extension may finish loading while the host menu is already visible.
  await recolor(popup, false);
  await expect(captionMenu).toHaveCSS('color', 'rgb(22, 22, 22)');
  await recolor(popup, true);
  await expect(popup.locator('html')).toHaveCSS('--mar-ui-control-focus', '#ffceaa');
  await expect(popup.getByRole('menu')).toHaveCSS('border-top-color', 'rgb(239, 186, 152)');
  await expect(popup.getByRole('menu')).toHaveCSS('box-shadow', /rgba\(48, 16, 32, 0\.4\)/);
  await expect(captionMenu).toHaveCSS('color', 'rgb(255, 255, 255)');
  const systemTheme = (source) =>
    client.evaluate(({ nativeTheme }, source) => {
      nativeTheme.themeSource = source;
    }, source);
  await systemTheme('light');
  await expect(popup.getByRole('menu')).toHaveCSS('background-color', 'rgb(35, 52, 69)');
  await page.evaluate(() => window.marDesktop.appearance(null));
  await expect(popup.locator('html')).toHaveAttribute('data-theme', '');
  await expect(popup.getByRole('menu')).not.toHaveCSS('border-top-color', 'rgb(239, 186, 152)');
  await systemTheme('dark');
  await expect(popup.locator('html')).toHaveAttribute('data-theme', 'dark');
  await systemTheme('system');
  await recolor(popup, true);
  const zoom = popup.getByRole('group', { name: /Zoom|缩放/ });
  await expect(zoom.getByRole('menuitem')).toHaveCount(3);
  await zoom.getByRole('menuitem', { name: /Zoom out|缩小/ }).click();
  await expect(zoom).toContainText('90%');
  await zoom.getByRole('menuitem', { name: /Zoom in|放大/ }).click();
  await expect(zoom).toContainText('100%');
  await zoom.getByRole('menuitem', { name: /Zoom in|放大/ }).click();
  await expect(zoom).toContainText('110%');
  await popup.mouse.move(2, 2);
  await popup.screenshot({ path: join('test/runs', id, 'zoom-menu.png') });
  await zoom.getByRole('menuitem', { name: /Reset zoom|恢复默认缩放/ }).click();
  await expect(zoom).toContainText('100%');
  await popup.mouse.move(2, 2);
  await popup.screenshot({ path: join('test/runs', id, 'releases.png') });
  await popup.getByRole('menuitem', { name: /View latest version|查看最新版本/ }).click();
  await menusHidden();
  await expect
    .poll(() => client.evaluate(() => globalThis.previewOpened))
    .toBe('https://github.com/myagentroam/mar/releases?q=desktop+prerelease%3Afalse+draft%3Afalse');
  await trigger.click();
  await activeMenu();
  await expect(popup.getByText(/MAR Desktop|Downloads|下载管理|Edit|编辑/)).toHaveCount(0);
  await expect(popup.locator('button:focus')).toHaveCount(0);
  await popup.locator('button').last().hover();
  await expect(popup.locator('button:focus-visible')).toHaveCount(0);
  await popup.keyboard.press('ArrowDown');
  await expect(popup.locator('button').first()).toBeFocused();
  await popup.keyboard.press('ArrowDown');
  await expect(popup.locator('button').nth(1)).toBeFocused();
  await popup.keyboard.down('Escape');
  await menusHidden();
  await page.evaluate(() => window.marDesktop.showMenu(true));
  const nodeMenu = await activeMenu();
  assert.equal(nodeMenu, popup);
  await expect(nodeMenu.locator('button').first()).toBeFocused();
  await client.context().addInitScript(() => {
    if (location.search !== '?embedded') return;
    document.addEventListener('animationstart', (event) => {
      if (event.pseudoElement || !event.animationName.includes('mar-dialog-in')) return;
      const dialog = event.target;
      function sample() {
        const opacity = Number(getComputedStyle(dialog).opacity);
        if (opacity > 0 && opacity < 1 && document.hasFocus()) window.seenEntry = true;
        else if (dialog.open && opacity < 1) requestAnimationFrame(sample);
      }
      sample();
    });
  });
  const checkEntry = async (panel) => {
    if (await panel.evaluate(() => matchMedia('(prefers-reduced-motion: no-preference)').matches))
      await expect.poll(() => panel.evaluate(() => window.seenEntry)).toBe(true);
  };
  const manageOpening = client.waitForEvent('window', { timeout: 5000 });
  await nodeMenu.getByRole('menuitem', { name: /Local nodes|本机节点/ }).click({ timeout: 3000 });
  const manage = await manageOpening;
  await manage.waitForURL((u) => u.hash === '#nodes', { timeout: 3000 });
  await expect(manage.getByRole('dialog')).toHaveAccessibleName(/Local nodes|本机节点/);

  await checkEntry(manage);
  await recolor(manage, false);
  await recolor(manage, true);
  await expect
    .poll(() =>
      manage
        .locator('dialog[open]')
        .evaluate((el) => getComputedStyle(el, '::backdrop').backgroundColor)
    )
    .toBe('rgba(34, 17, 34, 0.4)');
  await expect(manage.locator('.mar-ui-dialog')).toHaveCSS(
    'box-shadow',
    /rgba\(16, 32, 48, 0\.2\).*rgba\(48, 16, 32, 0\.4\)/
  );
  await inWorkbench('#nodes');
  await expect(manage.getByRole('dialog')).toBeVisible();
  await manage
    .locator('.mar-ui-dialog__close')
    .click()
    .catch((e) => {
      if (!manage.isClosed()) throw e;
    });
  await expect.poll(() => manage.isClosed()).toBe(true);
  await page.bringToFront();
  await page.evaluate(() =>
    document.addEventListener('contextmenu', (event) => event.preventDefault(), { once: true })
  );
  await page.mouse.click(300, 160, { button: 'right' });
  await menusHidden();
  await page.mouse.click(300, 160, { button: 'right' });
  await menusHidden();
  await page.evaluate(async () => {
    const image = new Image(48, 48);
    image.src = document.createElement('canvas').toDataURL();
    document.body.append(image);
    await image.decode();
  });
  await page.locator('img').last().click({ button: 'right' });
  const context = await activeMenu();
  assert.equal(context, popup);
  await expect(context.locator('button:focus')).toHaveCount(0);
  await expect(context.locator('button')).toHaveText([/Copy image|复制图像|复制图片/]);
  await expect(context.locator('button svg')).toHaveCount(1);
  await context.keyboard.down('Escape');
  await menusHidden();
  const motion = [];
  client.context().on('console', (message) => {
    if (message.text().startsWith('download-motion:')) motion.push(message.text());
  });
  await client.context().addInitScript(() => {
    if (location.hash !== '#downloads') return;
    window.overflowFrames = [];
    function sample() {
      const root = document.documentElement;
      const panel = document.querySelector('main');
      const tasks = panel?.querySelector('section');
      if (
        innerHeight &&
        (root.scrollHeight > innerHeight ||
          (panel && panel.scrollHeight > panel.clientHeight) ||
          (tasks && tasks.scrollHeight > tasks.clientHeight))
      )
        window.overflowFrames.push([innerHeight, root.scrollHeight]);
      window.sampleFrame = requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
    document.addEventListener('animationstart', (event) => {
      if (event.target.matches('main.downloads'))
        console.log('download-motion:' + event.animationName);
    });
  });
  const opening = client.waitForEvent('window', { timeout: 5000 });
  await page.evaluate(() => window.marDesktop.showDownloads());
  const list = await opening;
  await list.waitForURL((u) => u.hash === '#downloads');
  await list.waitForSelector('html[data-theme=dark]', { timeout: 5000 });
  assert.equal(
    await list.evaluate(() => getComputedStyle(document.querySelector('main')).backgroundColor),
    'rgb(35, 52, 69)'
  );
  await expect(list.locator('h1')).toHaveText(/Downloads|下载管理/);
  await expect(list.locator('section')).toHaveText(/No downloads yet|暂无下载/);
  await inWorkbench('#downloads');
  const bounds = await client.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]
      .contentView.children.find((v) => v.webContents?.getURL().endsWith('#downloads'))
      .getBounds()
  );
  assert.equal(bounds.y, 41);
  assert.equal(bounds.x + bounds.width, await page.evaluate(() => innerWidth - 186));
  assert.ok(bounds.height < 180);
  await expect.poll(() => motion).toEqual(['download-motion:downloads-enter']);
  await expect(list.locator('main')).toHaveCSS('opacity', '1');
  assert.deepEqual(await list.evaluate(() => window.overflowFrames), []);
  await recolor(list, false);
  await recolor(list, true);
  // A few additional rows fit without a scrollbar, including during native resize.
  await list.evaluate(() => {
    const section = document.querySelector('section');
    for (let i = 0; i < 3; i++)
      section.appendChild(document.createElement('article')).textContent = 'Short ' + i;
  });
  await expect.poll(() => list.evaluate(() => innerHeight)).toBeGreaterThan(bounds.height);
  assert.deepEqual(await list.evaluate(() => window.overflowFrames), []);
  await list.evaluate(() => {
    cancelAnimationFrame(window.sampleFrame);
    const section = document.querySelector('section');
    for (let i = 0; i < 20; i++) {
      const row = document.createElement('article');
      row.appendChild(document.createElement('button')).textContent = 'Download ' + i;
      section.append(row);
    }
  });
  await expect.poll(() => list.evaluate(() => innerHeight)).toBe(440);
  await list.mouse.move(150, 100);
  await list.mouse.wheel(0, 200);
  await expect
    .poll(() => list.locator('section').evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
  const actions = list.locator('article button');
  await actions.first().focus();
  for (let i = 1; i < 10; i++) {
    await list.keyboard.press('Tab');
    await expect(actions.nth(i)).toBeFocused();
    await expect(actions.nth(i)).toBeInViewport({ ratio: 1 });
  }
  await expect(list.getByRole('checkbox')).toBeInViewport({ ratio: 1 });
  await expect(list.locator('h1')).toBeInViewport({ ratio: 1 });
  await list.evaluate(() => document.querySelectorAll('article').forEach((row) => row.remove()));
  await expect.poll(() => list.evaluate(() => innerHeight)).toBe(bounds.height);
  // Pause the exit itself to verify the host waits for completion, not a timer.
  await list.evaluate(() =>
    document.addEventListener('animationstart', (event) => {
      if (event.animationName === 'downloads-leave') event.target.getAnimations()[0].pause();
    })
  );
  await list.keyboard.down('Escape');
  await expect.poll(() => motion.at(-1)).toBe('download-motion:downloads-leave');
  await list.locator('main').evaluate((el) => {
    const exit = el.getAnimations()[0];
    exit.currentTime = exit.effect.getTiming().duration / 2;
    const opacity = Number(getComputedStyle(el).opacity);
    if (!(opacity > 0 && opacity < 1)) throw Error('Missing intermediate exit frame');
    exit.play();
  });
  await expect.poll(() => list.isClosed()).toBe(true);
  await expect.poll(() => motion.at(-1)).toBe('download-motion:downloads-leave');
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
  await client.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 1;
  });
  // A local permission page can fail before its renderer has a chance to dismiss it.
  await client.evaluate(({ app }) => {
    app.once('web-contents-created', (_, web) => {
      const load = web.loadFile.bind(web);
      web.loadFile = (file, options) =>
        options?.hash === 'permission'
          ? Promise.reject(new Error('Permission load failed'))
          : load(file, options);
    });
  });
  assert.notEqual(await page.evaluate(() => Notification.requestPermission()), 'granted');
  const openingPermission = client.waitForEvent('window', { timeout: 4000 });
  const pendingPermission = page.evaluate(() => Notification.requestPermission());
  const permissionPanel = await openingPermission;
  await expect(permissionPanel.getByRole('dialog')).toBeVisible();
  await page.evaluate(() => history.pushState(null, '', '/share/sample'));
  await expect.poll(() => permissionPanel.isClosed(), { timeout: 2000 }).toBe(true);
  assert.notEqual(await pendingPermission, 'granted');
  await page.evaluate(() => history.replaceState(null, '', '/console'));
  assert.equal(await requestNotifications(client, page, true), 'granted');
  await page.evaluate(() => {
    localStorage.setItem('mar-test-profile', 'selected');
    history.pushState(null, '', '/share/sample');
  });
  if (process.platform === 'win32') await expect.poll(() => offset(page)).toBe(32);
  await expect(captionMenu).toHaveCount(1);
  await expect(page.locator('.mar-caption-menu')).toHaveCount(0);
  await page.evaluate(() => history.replaceState(null, '', '/console'));
  if (process.platform === 'win32') await expect(captionMenu).toBeVisible();
  const resetOpening = client.waitForEvent('window', { timeout: 5000 });
  await page.evaluate(() => window.marDesktop.showDownloads());
  const reset = await resetOpening;
  await reset.waitForSelector('section:not([hidden])');
  assert.notEqual(await reset.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await expect.poll(() => motion.length).toBe(3);
  await page.click('button:text-is("Open")');
  await expect.poll(() => reset.isClosed()).toBe(true);
  await expect
    .poll(() => motion.slice(2))
    .toEqual(['download-motion:downloads-enter', 'download-motion:downloads-leave']);
  const toggle = () => page.evaluate(() => window.marDesktop.showDownloads());
  const first = client.waitForEvent('window', { timeout: 3000 });
  await toggle();
  const exiting = await first;
  await expect.poll(() => motion.length).toBe(5);
  const nextListWindow = client.waitForEvent('window', { timeout: 3000 });
  await page.evaluate(() => {
    window.marDesktop.showDownloads();
    window.marDesktop.showDownloads();
  });
  const nextList = await nextListWindow;
  await expect.poll(() => exiting.isClosed()).toBe(true);
  await expect(nextList.locator('main.downloads')).toBeVisible();
  await expect.poll(() => motion.length).toBe(7);
  await nextList.emulateMedia({ reducedMotion: 'reduce' });
  await expect(nextList.locator('main')).toHaveCSS('animation-name', 'none');
  await toggle();
  await expect.poll(() => nextList.isClosed()).toBe(true);
  assert.equal(motion.length, 7);
  async function cancelSetup(panel) {
    const motionEnabled = await panel.evaluate(() => {
      document.addEventListener('animationstart', (event) => {
        if (!event.pseudoElement && event.animationName.includes('mar-dialog-out'))
          console.info('setup-exit');
      });
      return matchMedia('(prefers-reduced-motion: no-preference)').matches;
    });
    const exits = [];
    panel.on('console', (message) => {
      if (message.text() === 'setup-exit') exits.push(message.text());
    });
    const closed = panel.waitForEvent('close', { timeout: 3000 });
    await panel
      .locator('#cancel')
      .click({ timeout: 2500 })
      .catch((error) => {
        if (!panel.isClosed()) throw error;
      });
    await closed;
    assert.equal(exits.length, motionEnabled ? 1 : 0);
  }
  const expanded = await show();
  await checkEntry(expanded);
  await recolor(expanded, true);
  await expanded.locator('#cancel').hover();
  await expect(expanded.locator('#cancel')).not.toHaveCSS('background-color', 'rgb(46, 46, 46)');
  await expanded
    .locator('.mar-ui-dialog')
    .screenshot({ path: 'test/runs/' + id + '/change-server.png' });
  const addressField = expanded.getByRole('combobox');
  const height = () =>
    expanded.locator('main').evaluate((el) => Math.round(el.getBoundingClientRect().height));
  const baseHeight = await height();
  // Anchor gap, two inset edges and a one-pixel border on each side.
  const historyHeight = (rows) => baseHeight + 12 + 2 * (5 + 1) + rows * 32;
  await expect(expanded.locator('.mar-ui-dialog__footer')).toHaveCSS('border-top-style', 'solid');
  await addressField.click();
  await expect(addressField).toHaveAttribute('aria-expanded', 'false');
  await addressField.fill('http');
  await expect(expanded.locator('.mar-ui-dialog__footer button')).toHaveCount(2);
  await expect(expanded.locator('.setup-nodes')).toHaveCount(0);
  assert.equal(await expanded.evaluate(() => typeof window.localDesktop.showNodes), 'undefined');
  await expect.poll(() => expanded.evaluate(() => document.hasFocus())).toBe(true);
  await expect(addressField).toHaveValue('http');
  const checkPrimary = async () => {
    const contrast = await expanded.locator('button[type=submit]').evaluate((button) => {
      const css = getComputedStyle(button);
      const luminance = (value) =>
        value
          .match(/\d+/g)
          .slice(0, 3)
          .reduce((sum, channel, index) => {
            const x = Number(channel) / 255;
            return (
              sum +
              [0.2126, 0.7152, 0.0722][index] *
                (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)
            );
          }, 0);
      const bg = luminance(css.backgroundColor),
        fg = luminance(css.color);
      return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
    });
    assert.ok(contrast >= 4.5, `Primary action contrast: ${contrast}`);
  };
  await recolor(expanded, false);
  await checkPrimary();
  await recolor(expanded, true);
  await expect(expanded.locator('button[type=submit]')).toHaveCSS(
    'background-color',
    'rgb(255, 171, 145)'
  );
  await expect(expanded.locator('button[type=submit]')).toHaveCSS('color', 'rgb(36, 16, 8)');
  await checkPrimary();
  await expanded.locator('button[type=submit]').hover();
  await checkPrimary();
  await expanded.mouse.move(10, 10);
  await addressField.press('ArrowUp');
  await expect.poll(height).toBe(historyHeight(1));
  await expect(addressField).toHaveAttribute('aria-expanded', 'true');
  await addressField.press('Escape');
  await expect.poll(height).toBe(baseHeight);
  await expect(addressField).toHaveValue('http');
  await expect(addressField).toHaveAttribute('aria-expanded', 'false');
  assert.equal(await height(), baseHeight);
  await addressField.press('ArrowDown');
  await expect(expanded.getByRole('option')).toHaveText(url);
  await expect.poll(height).toBe(historyHeight(1));
  await addressField.press('Escape');
  await expect.poll(height).toBe(baseHeight);
  await expect(addressField).toHaveValue('http');
  await addressField.fill('file:///tmp');
  await addressField.press('Enter');
  await expect(addressField).toHaveAttribute('aria-invalid', 'true');
  await expanded.locator('#connection-status').evaluate((el) => (el.style.maxWidth = '170px'));
  const wrappedHeight = await height();
  await addressField.press('ArrowDown');
  await expect(expanded.getByRole('listbox')).toBeVisible();
  await expect
    .poll(() =>
      expanded.evaluate(() => {
        const list = document.querySelector('[role=listbox]').getBoundingClientRect();
        return (
          list.top >= document.querySelector('input').getBoundingClientRect().bottom &&
          list.bottom < document.querySelector('#cancel').getBoundingClientRect().top
        );
      })
    )
    .toBe(true);
  await addressField.press('Escape');
  await expect.poll(height).toBe(wrappedHeight);
  await expanded
    .locator('#connection-status')
    .evaluate((el) => el.style.removeProperty('max-width'));
  await addressField.fill(url);
  await expanded.locator('.mar-ui-select__suffix').click();
  await expect(expanded.getByRole('listbox')).toBeVisible();
  await expect.poll(height).toBe(historyHeight(1));
  await expect
    .poll(async () => {
      const field = await expanded.locator('.mar-ui-select__field').boundingBox();
      return Math.abs(
        (await expanded.getByRole('listbox').boundingBox()).y - field.y - field.height - 12
      );
    })
    .toBeLessThan(1);
  const listBounds = await expanded.getByRole('listbox').boundingBox();
  const fieldBounds = await expanded.locator('.mar-ui-select__field').boundingBox();
  assert.equal(listBounds.x, fieldBounds.x);
  assert.equal(listBounds.width, fieldBounds.width);
  assert.ok(Math.abs(listBounds.y - fieldBounds.y - fieldBounds.height - 12) < 1);
  assert.equal(listBounds.height, 44);
  await expect(expanded.getByRole('listbox')).toHaveAttribute('data-arrow', '');
  await expect(expanded.getByRole('listbox')).toHaveCSS('border-radius', '12px');
  assert.ok(listBounds.y + listBounds.height < (await expanded.locator('#cancel').boundingBox()).y);
  await expect(expanded.locator('#connection-status')).toBeVisible();
  await addressField.press('Escape');
  await expect(addressField).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(height).toBe(baseHeight);
  await expanded.locator('#cancel').click({ trial: true });
  await expanded.locator('button[type=submit]').click({ trial: true });
  await expect(addressField).toHaveValue(url);
  await addressField.press('ArrowDown');
  await expect.poll(height).toBe(historyHeight(1));
  await expanded.keyboard.press('Escape');
  await expect.poll(height).toBe(baseHeight);
  await expect(expanded.getByRole('combobox')).toHaveValue(url);
  await expanded.locator('.mar-ui-select__suffix').click();
  await cancelSetup(expanded);
  await expect.poll(() => expanded.isClosed(), { timeout: 1500 }).toBe(true);
  const cancel = await show();
  await cancel.locator('.mar-ui-select__suffix').click({ timeout: 3000 });
  await expect(cancel.getByRole('option')).toHaveText(url);
  await cancel.locator('[role=option] button').click();
  await expect(cancel.getByRole('option')).toHaveCount(0);
  await expect(cancel.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false');
  assert.ok(!page.isClosed());
  await cancel.emulateMedia({ reducedMotion: 'reduce' });
  await cancelSetup(cancel);
  await expect.poll(() => cancel.isClosed()).toBe(true);
  assert.ok(!page.isClosed());
  await page.reload();
  // A direct native close must still honor the workbench's unsaved changes.
  await page.evaluate(() => {
    window.onbeforeunload = () => false;
  });
  await client.evaluate(async ({ BrowserWindow, dialog }, target) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === target);
    const original = dialog.showMessageBoxSync;
    dialog.showMessageBoxSync = () => 0;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Missing beforeunload guard')), 3000);
        win.webContents.once('will-prevent-unload', () => {
          clearTimeout(timer);
          resolve();
        });
        win.close();
      });
    } finally {
      dialog.showMessageBoxSync = original;
    }
  }, url);
  assert.equal(page.isClosed(), false);
  await page.evaluate(() => {
    window.onbeforeunload = null;
  });
  const change = await show();
  await change.waitForSelector('input', { timeout: 5000 });
  await expect(change.locator('.mar-ui-select__suffix')).toBeHidden();
  await change.getByRole('combobox').click();
  await expect(change.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false');
  await expect(change.getByRole('option')).toHaveCount(0);

  assert.equal(await change.inputValue('input'), url);
  const next = url.replace('/console', '/');
  await change.fill('input', next);
  const switched = change.waitForEvent('close', { timeout: 5000 });
  await change.keyboard.press('Enter').catch((error) => {
    if (!change.isClosed()) throw error;
  });
  await switched;
  const selectedPage = () =>
    client
      .context()
      .pages()
      .find((p) => p.url() === next);
  await expect.poll(() => !!selectedPage()).toBe(true);
  const reopened = selectedPage();
  assert.ok(page.isClosed());
  assert.equal(await reopened.evaluate(() => localStorage.getItem('mar-test-profile')), 'selected');
  if (process.platform === 'win32') await expect.poll(() => offset(reopened)).toBe(32);
  const switchTo = async (target, fromHistory = false) => {
    const setup = await show();
    if (fromHistory) {
      await client
        .windows()
        .find((w) => w.url().startsWith('http:') && !w.isClosed())
        .evaluate(() =>
          window.marDesktop.appearance({
            dark: true,
            page: '#211b20',
            panel: '#2a2228',
            chrome: '#352b31',
            text: '#fcf5f0',
            accent: '#ffab96',
            ui: {
              '--mar-ui-fill-row-hover': '#50363a',
              '--mar-ui-border-default': '#6b555d',
              '--mar-ui-overlay-border': '#65535c',
              '--mar-ui-primary-button-bg': '#ffab96',
              '--mar-ui-primary-button-fg': '#30140e',
              '--mar-ui-primary-button-border': '#00000000'
            }
          })
        );
      await expect(setup.locator('html')).toHaveAttribute('data-theme', 'dark');
      await setup.locator('.mar-ui-select__suffix').click();
      await expect(setup.getByRole('option')).toHaveCount(2);
      await expect
        .poll(() =>
          setup.locator('main').evaluate((el) => Math.round(el.getBoundingClientRect().height))
        )
        .toBe(historyHeight(2));
      const first = setup.getByRole('option').first();
      const capture = async (name) => {
        await setup.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))
            )
        );
        const clip = await setup.locator('.mar-ui-dialog').evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const padding = Math.floor(Math.min(40, rect.x, rect.y));
          return {
            x: Math.floor(rect.x) - padding,
            y: Math.floor(rect.y) - padding,
            width: Math.ceil(rect.width) + 2 * padding,
            height: Math.ceil(rect.height) + 2 * padding
          };
        });
        const png = await client.evaluate(
          async ({ webContents }, { clip, url }) => {
            const view = webContents.getAllWebContents().find((w) => w.getURL() === url);
            return (await view.capturePage(clip)).toPNG().toString('base64');
          },
          { clip, url: setup.url() }
        );
        await writeFile(join('test/runs', id, `history-${name}.png`), Buffer.from(png, 'base64'));
      };
      await setup.mouse.move(1, 1);
      await expect(setup.getByRole('listbox')).toHaveCSS('opacity', '1');
      await capture('open');
      await expect(first).toHaveCSS('border-radius', '6px');
      await expect(first).toHaveCSS('border-block-start-width', '1px');
      await expect(first).toHaveCSS('border-block-end-width', '1px');
      await expect(first).toHaveCSS('background-clip', 'padding-box');
      await first.locator('.server-url').hover();
      await expect(first).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const fill = await first.evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.notEqual(fill, 'rgba(0, 0, 0, 0)');
      const remove = first.getByRole('button');
      const resting = await remove.evaluate((el) => getComputedStyle(el).color);
      await capture('row');
      await remove.hover();
      await expect(first).toHaveCSS('background-color', fill);
      await expect(remove).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(remove).not.toHaveCSS('color', resting);
      await expect(setup.getByRole('tooltip')).toBeInViewport({ ratio: 1 });
      await expect(setup.getByRole('tooltip')).toHaveCSS('opacity', '1');
      await capture('hover');
      await setup.getByRole('combobox').fill('other/console');
      await expect(setup.getByRole('option')).toHaveCount(1);
      await expect
        .poll(() =>
          setup.locator('main').evaluate((el) => Math.round(el.getBoundingClientRect().height))
        )
        .toBe(historyHeight(1));
      await setup.getByText(target, { exact: true }).click({ timeout: 3000 });
    } else {
      await setup.fill('input', target);
      await setup.click('button[type=submit]');
    }
    const find = () =>
      client
        .context()
        .pages()
        .find((p) => p.url() === target);
    await expect.poll(() => Boolean(find())).toBe(true);
    return find();
  };
  const other = await switchTo(next + 'other/console');
  assert.notEqual(
    await other.evaluate(() => {
      localStorage.setItem('mar.workbench.system-notifications.v1.test', 'true');
      return Notification.permission;
    }),
    'granted'
  );
  assert.notEqual(await requestNotifications(client, other, false, next + 'other/'), 'granted');
  const original = await switchTo(next + 'index.html');
  assert.equal(await original.evaluate(() => Notification.permission), 'granted');
  const denied = await switchTo(next + 'other/console', true);
  assert.notEqual(await denied.evaluate(() => Notification.permission), 'granted');
  await client.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 1;
  });
  assert.equal(await requestNotifications(client, denied, true), 'granted');
  await client.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 0;
  });
  for (const target of [url, next + 'other/']) {
    const restored = await switchTo(target);
    assert.equal(await restored.evaluate(() => Notification.permission), 'granted');
    assert.equal(await restored.evaluate(() => Notification.requestPermission()), 'granted');
  }
});
test('only a successful retry enters the server history', { timeout: 20000 }, async (t) => {
  let offline = false;
  const id = randomUUID();
  const server = createServer((req, res) => {
    if (offline || req.url === '/offline/console') return req.socket.destroy();
    if (req.url === '/busy/console') {
      res.writeHead(503, { 'content-type': 'text/html' });
      // Keep DOMContentLoaded pending while the retry form takes focus.
      res.write('<html><body>Busy');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Server</title>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const root = 'http://127.0.0.1:' + server.address().port;
  const client = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: [resolve(import.meta.dirname, '..')],
    env: { ...process.env, MAR_TEST_RUN_ID: id }
  });
  const dir = await client.evaluate(({ app }) => app.getPath('userData'));
  t.after(async () => {
    await client.close();
    if (dir.endsWith(id)) await rm(dir, { recursive: true, force: true });
  });
  let setup = await client.firstWindow();
  const saved = async () =>
    JSON.parse(
      await readFile(join(dir, 'windows.json'), 'utf8').catch((e) => {
        if (e.code === 'ENOENT') return '{}';
        throw e;
      })
    );
  for (const path of ['/offline/console', '/busy/console']) {
    await setup.fill('input', root + path);
    const retry = client.waitForEvent('window', {
      predicate: async (w) => {
        await w.waitForLoadState();
        return w.url().endsWith('#setup');
      },
      timeout: 5000
    });
    await setup.keyboard.press('Enter').catch((e) => {
      if (!setup.isClosed()) throw e;
    });
    setup = await retry;
    await expect(setup.locator('button[type=submit]')).toHaveText(/Retry|重试/);
    await expect(setup.locator('.mar-ui-select__suffix')).toBeHidden();
    await expect
      .poll(() =>
        client.evaluate(({ BrowserWindow }) => {
          const windows = BrowserWindow.getAllWindows();
          return (
            windows.some(
              (w) =>
                w.webContents.getURL().startsWith('http:') &&
                !w.webContents.getURL().includes('standaloneFile') &&
                w.isVisible()
            ) && windows.some((w) => w.webContents.getURL().endsWith('#setup') && w.isFocused())
          );
        })
      )
      .toBe(true);
    assert.equal((await saved()).address, undefined);
    assert.deepEqual((await saved()).recent ?? [], []);
  }
  const url = root + '/console';
  await setup.fill('input', url);
  await setup.keyboard.press('Enter').catch((e) => {
    if (!setup.isClosed()) throw e;
  });
  await expect.poll(async () => (await saved()).address).toBe(url);
  assert.deepEqual((await saved()).recent, [url]);
  // A reload does not run through the initial loadURL promise.
  offline = true;
  const retry = client.waitForEvent('window', { timeout: 4000 });
  await client.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL() === url)
      .reload();
  }, url);
  setup = await retry;
  await expect(setup.locator('button[type=submit]')).toHaveText(/Retry|重试/);
  await expect(setup.getByRole('combobox')).toHaveValue(url);
  // Only the recovery page has a native window to resize.
  const field = setup.getByRole('combobox');
  await field.press('ArrowDown');
  const height = () => setup.evaluate(() => innerHeight);
  await expect.poll(height).toBe(238);
  const forget = setup.getByRole('button', { name: /Remove from history|从历史记录移除/ });
  await forget.hover({ timeout: 3000 });
  await expect(setup.getByRole('tooltip')).toHaveText(/Remove from history|从历史记录移除/);
  await client.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().endsWith('#setup'))
      .setContentSize(440, 196)
  );
  await expect(field).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(height).toBe(196);
  await field.press('ArrowDown');
  await expect.poll(height).toBe(238);
  await field.press('Escape');
  await expect.poll(height).toBe(196);
  await expect(field).toHaveValue(url);
  offline = false;
  const recovered = client.waitForEvent('window', {
    predicate: async (w) => {
      await w.waitForLoadState();
      return w.url() === url;
    },
    timeout: 4000
  });
  await setup.locator('button[type=submit]').click();
  await expect(await recovered).toHaveTitle('Server');
  assert.deepEqual((await saved()).recent, [url]);
});
import { createServer as secureServer } from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
test(
  'self-signed MAR server, direct download and restart use the selected profile',
  { timeout: 45000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), 'desktop-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
        '-days',
        '1',
        '-nodes',
        '-subj',
        '/CN=localhost'
      ],
      { cwd: temp, stdio: 'ignore' }
    );
    let entries = 0,
      assets = 0;
    const server = secureServer(
      { key: await readFile(join(temp, 'key.pem')), cert: await readFile(join(temp, 'cert.pem')) },
      (req, res) => {
        if (req.url === '/assets/console-12345678.js') {
          assets++;
          res.writeHead(200, {
            'content-type': 'text/javascript',
            'cache-control': 'public, max-age=31536000, immutable'
          });
          res.end('window.cachedAsset = true');
          return;
        }
        if (req.url === '/worker.js') {
          res.setHeader('Content-Type', 'text/javascript');
          res.end('self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()))');
          return;
        }
        if (req.url === '/slow') {
          res.setHeader('Content-Disposition', 'attachment; filename="slow.txt"');
          res.setHeader('Content-Type', 'application/octet-stream');
          res.write(Buffer.alloc(8192));
          return;
        }
        if (req.url === '/file') {
          res.setHeader('Content-Disposition', 'attachment; filename="result.txt"');
          res.end('sample');
          return;
        }
        if (req.url === '/console') entries++;
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('content-type', 'text/html');
        res.end(
          '<title>Self signed</title><script>window.firstSize=[innerWidth*devicePixelRatio,innerHeight*devicePixelRatio]</script><form data-desktop-login><input name="username"><input type="password" name="password"></form><script src="/assets/console-12345678.js"></script><a href="/file">Save</a><a href="/slow" id="slow">Slow</a>'
        );
      }
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const id = randomUUID(),
      url = 'https://127.0.0.1:' + server.address().port + '/console';
    const start = () =>
      _electron.launch({
        executablePath: createRequire(import.meta.url)('electron'),
        args: [resolve(import.meta.dirname, '..')],
        env: { ...process.env, MAR_TEST_RUN_ID: id },
        timeout: 10000
      });
    const client = await start();
    const dir = await client.evaluate(({ app }) => app.getPath('userData'));
    t.after(async () => {
      await client.close();
      if (dir.endsWith(id)) await rm(dir, { recursive: true, force: true });
    });
    const form = await client.firstWindow();
    await form.fill('input', url);
    await form.click('button[type=submit]');
    const find = async () => {
      await client.evaluate(async ({ webContents }, url) => {
        const w = webContents
          .getAllWebContents()
          .find((c) => c.getURL() === url || c.isLoadingMainFrame());
        if (w?.isLoadingMainFrame()) await new Promise((r) => w.once('did-stop-loading', r));
      }, url);
      return client
        .context()
        .pages()
        .find((p) => p.url() === url);
    };
    await expect.poll(async () => !!(await find())).toBe(true);
    const page = await find();
    assert.ok(page);
    await page.waitForSelector('a', { timeout: 5000 });
    assert.equal(
      await page.evaluate(() => window.marDesktop.savedLogin.fill()),
      (await hasSecureStorage(client)) ? false : undefined
    );
    assert.equal(await page.evaluate(() => window.cachedAsset), true);
    assert.equal(assets, 1);
    await page.evaluate(() => {
      window.states = [];
      window.stopWatching = window.marDesktop.watchDownloads((state) => window.states.push(state));
    });
    await expect
      .poll(() => page.evaluate(() => window.states[0]))
      .toEqual({ active: false, failed: false });
    await client.evaluate(({ app }, path) => app.setPath('downloads', path), temp);
    const openingSettings = client.waitForEvent('window');
    await page.evaluate(() => window.marDesktop.showDownloads());
    const settings = await openingSettings;
    const preference = settings.getByRole('checkbox', {
      name: /Save to Downloads by default|默认保存到系统下载目录/
    });
    await expect(preference).toBeChecked();
    await preference.press('Space');
    await expect(preference).not.toBeChecked();
    // Buffered bytes do not imply that the user accepted the Save As dialog.
    const prompts = await client.evaluate(async ({ webContents, BrowserWindow, dialog }, url) => {
      const source = webContents.getAllWebContents().find((w) => w.getURL() === url);
      let update, finish;
      source.session.emit(
        'will-download',
        {},
        {
          getFilename: () => 'pending.txt',
          getSavePath: () => '',
          getTotalBytes: () => 50,
          getReceivedBytes: () => 25,
          on: (_, fn) => {
            update = fn;
          },
          once: (_, fn) => {
            finish = fn;
          }
        },
        source
      );
      update({}, 'progressing');
      const original = dialog.showMessageBoxSync;
      let count = 0;
      dialog.showMessageBoxSync = () => {
        count++;
        return 0;
      };
      const win = BrowserWindow.fromWebContents(source);
      try {
        win.close();
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        dialog.showMessageBoxSync = original;
        finish({}, 'cancelled');
      }
      return count;
    }, url);
    assert.equal(prompts, 1);
    await preference.check();
    await settings.keyboard.press('Escape');
    await expect.poll(() => settings.isClosed()).toBe(true);
    await writeFile(join(temp, 'result.txt'), 'original');
    await page.click('a[href="/file"]');
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: false, failed: false, event: 'completed' });
    assert.equal(await page.evaluate(() => window.states.length), 3);
    assert.deepEqual(await page.evaluate(() => window.states[1]), {
      active: true,
      failed: false,
      event: 'start'
    });
    await page.bringToFront();
    await page.evaluate(() => window.marDesktop.showDownloads());
    const initialList = await client.waitForEvent('window', { timeout: 2000 }).catch(() =>
      client
        .context()
        .pages()
        .find((p) => p.url().endsWith('#downloads'))
    );
    await initialList.waitForSelector('article[data-state=completed]', { timeout: 5000 });
    await expect(initialList.locator('article')).toHaveCount(1);
    await expect(initialList.locator('article')).toContainText('result (1).txt');
    await expect(initialList.getByRole('checkbox')).toBeChecked();
    await initialList.screenshot({ path: join('test/runs', id, 'default-download.png') });
    await initialList.getByRole('checkbox').uncheck();
    await initialList.mouse.move(2, 2);
    await initialList.screenshot({ path: join('test/runs', id, 'ask-download.png') });
    const icon = initialList.locator('article[data-state=completed] img');
    await expect(icon).toHaveAttribute('src', /^data:image\/png;base64,/);
    assert.equal(await icon.evaluate((image) => image.naturalWidth > 0), true);
    const clearRecord = initialList.getByRole('button', { name: /Remove from list|移除记录/ });
    await clearRecord.hover();
    await expect(initialList.getByRole('tooltip')).toHaveText(/Remove from list|移除记录/);
    await expect(initialList.getByRole('tooltip')).toBeInViewport({ ratio: 1 });
    await initialList.screenshot({ path: join('test/runs', id, 'remove-record.png') });
    assert.equal(await initialList.evaluate(() => window.localDesktop.icon(-1)), undefined);
    assert.equal(await readFile(join(temp, 'result.txt'), 'utf8'), 'original');
    assert.equal(await readFile(join(temp, 'result (1).txt'), 'utf8'), 'sample');
    await initialList.getByRole('checkbox').check();
    await client.evaluate(({ app }) => {
      app.getFileIcon = async () => {
        throw new Error('Icon handler unavailable');
      };
    });
    const indicator = client
      .windows()
      .find((w) => w.url().endsWith('#actions'))
      .locator('.desktop-downloads');
    await page.click('#slow', { noWaitAfter: true });
    await expect(indicator).toHaveAccessibleName(/Downloading|下载中/);
    await expect(indicator.locator('.download-dot')).toBeVisible();
    await expect.poll(() => initialList.isClosed()).toBe(true);
    const opening = client.waitForEvent('window', { timeout: 3000 });
    await page.evaluate(() => window.marDesktop.showDownloads());
    const downloads = await opening;
    await expect(downloads.getByRole('checkbox')).toBeChecked();
    await downloads.getByRole('checkbox').uncheck();
    await downloads.waitForSelector('article[data-state=progressing]');
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: true, failed: false, event: 'start' });
    for (const [state, label] of [
      ['completed', /Show in folder|在文件夹中显示/],
      ['progressing', /Cancel|取消/]
    ]) {
      const action = downloads
        .locator('article[data-state=' + state + ']')
        .getByRole('button', { name: label });
      await expect(action).toHaveAccessibleName(label, { timeout: 1500 });
      await expect(action).not.toHaveAttribute('title');
      await action.hover();
      await expect(downloads.getByRole('tooltip')).toHaveText(label);
      await expect(downloads.getByRole('tooltip')).toBeInViewport({ ratio: 1 });
      await expect(action).toHaveText('', { timeout: 1500 });
      expect(await action.evaluate((el) => getComputedStyle(el, '::before').maskImage)).toContain(
        'data:image/svg+xml'
      );
    }
    const remove = /Remove from list|移除记录/;
    await expect(downloads.locator('article[data-state=progressing] button')).toHaveCount(1);
    await downloads.getByRole('button', { name: /Clear history|清空记录/ }).click();
    await expect(downloads.locator('article[data-state=completed]')).toHaveCount(0);
    assert.equal(await readFile(join(temp, 'result.txt'), 'utf8'), 'original');
    assert.equal(await readFile(join(temp, 'result (1).txt'), 'utf8'), 'sample');
    await expect(downloads.locator('article[data-state=progressing]')).toHaveCount(1);
    // Preserve the missing-file path without deleting the downloaded sample.
    await client.evaluate(({ webContents }, url) => {
      const source = webContents.getAllWebContents().find((w) => w.getURL() === url);
      source.session.emit(
        'will-download',
        {},
        {
          getFilename: () => 'missing.txt',
          getSavePath: () => 'missing.txt',
          getTotalBytes: () => 6,
          getReceivedBytes: () => 6,
          on: () => {},
          once: (_, done) => done({}, 'completed')
        },
        source
      );
    }, url);
    await downloads.getByRole('button', { name: /Show in folder|在文件夹中显示/ }).click();
    await downloads.waitForSelector('#status:not(:empty)', { timeout: 5000 });
    await downloads.getByRole('button', { name: remove }).click();
    await downloads.locator('article[data-state=progressing] button').click({ timeout: 5000 });
    await downloads.waitForSelector('article[data-state=cancelled]', { timeout: 5000 });
    await assert.rejects(readFile(join(temp, 'slow.txt')), { code: 'ENOENT' });
    await expect
      .poll(async () => (await readdir(temp)).sort())
      .toEqual(['cert.pem', 'key.pem', 'result (1).txt', 'result.txt']);
    await expect(downloads.locator('article[data-state=cancelled] i')).toHaveCSS(
      'mask-image',
      /data:image\/svg/
    );
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: false, failed: false });
    await downloads.getByRole('button', { name: remove }).click();
    await expect(downloads.locator('article')).toHaveCount(0);
    await expect(downloads.locator('section')).toHaveText(/No downloads yet|暂无下载/);
    // Inject the terminal interruption deterministically; the preceding tasks use real transfers.
    await client.evaluate(({ webContents }, address) => {
      const source = webContents.getAllWebContents().find((w) => w.getURL() === address);
      source.session.emit(
        'will-download',
        {},
        {
          getFilename: () => 'interrupted.txt',
          getTotalBytes: () => 30,
          getReceivedBytes: () => 12,
          on: () => {},
          once: (_, done) => queueMicrotask(() => done({}, 'interrupted'))
        },
        source
      );
    }, url);
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: false, failed: true });
    const toggleDownloads = () => page.evaluate(() => window.marDesktop.showDownloads());
    const checkFailure = async () => {
      await page.evaluate(() => {
        window.stopWatching();
        window.states = [];
        window.stopWatching = window.marDesktop.watchDownloads((s) => window.states.push(s));
      });
      await expect
        .poll(() => page.evaluate(() => window.states[0]))
        .toEqual({ active: false, failed: true });
    };
    await checkFailure();
    await expect(indicator).toHaveAccessibleName(/Interrupted|已中断/);
    await expect(indicator.locator('.download-failed')).toBeVisible();
    await page.bringToFront();
    await toggleDownloads();
    await expect.poll(() => downloads.isClosed()).toBe(true);
    await checkFailure();
    await page.evaluate(() => window.marDesktop.showMenu());
    const findPanel = (hash) => client.windows().find((w) => w.url().endsWith(hash));
    await expect.poll(() => !!findPanel('/popup.html')).toBe(true);
    await findPanel('/popup.html').getByRole('menuitem').first().click({ timeout: 3000 });
    await expect.poll(() => !!findPanel('#setup')).toBe(true);
    const modal = findPanel('#setup');
    await expect(modal.getByRole('dialog')).toBeVisible();
    await toggleDownloads();
    await checkFailure();
    assert.equal(findPanel('#downloads'), undefined);
    await modal.keyboard.press('Escape');
    await expect.poll(() => modal.isClosed()).toBe(true);
    const reopenedList = client.waitForEvent('window', { timeout: 3000 });
    await toggleDownloads();
    const reviewed = await reopenedList;
    await expect(indicator.locator('.download-dot')).toHaveCount(0);
    await expect(reviewed.locator('main.shown article[data-state=interrupted]')).toContainText(
      'interrupted.txt'
    );
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: false, failed: false });
    await page.evaluate(() => window.stopWatching());
    await reviewed.keyboard.press('Escape');
    await expect.poll(() => reviewed.isClosed()).toBe(true);
    await page.bringToFront();
    await client.evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    });
    assert.equal(await requestNotifications(client, page, true), 'granted');
    assert.equal(await page.evaluate(() => Notification.permission), 'granted');
    assert.equal(
      await page.evaluate(async () => {
        const bounded = (promise, stage) =>
          Promise.race([
            promise,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('Worker timed out: ' + stage)), 8000)
            )
          ]);
        await bounded(navigator.serviceWorker.register('/worker.js'), 'register');
        const worker = await bounded(navigator.serviceWorker.ready, 'activate');
        if (window.marDesktop.pageNotifications) {
          const toast = new Notification('MAR Desktop', {
            body: 'Notification check',
            silent: true
          });
          try {
            await bounded(
              new Promise((ok, fail) => {
                toast.onshow = () => ok(true);
                toast.onerror = () => fail(new Error('Notification delivery failed'));
              }),
              'page display'
            );
          } finally {
            toast.close();
          }
        } else await bounded(worker.getNotifications(), 'list');
        return !!worker.active && typeof worker.showNotification === 'function';
      }),
      true
    );
    await client.evaluate(({ BrowserWindow }) => {
      const web = BrowserWindow.getAllWindows()[0].webContents;
      for (const type of ['keyDown', 'keyUp'])
        web.sendInputEvent({ type, keyCode: '-', modifiers: ['control'] });
    });
    await expect
      .poll(() =>
        client.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].webContents.getZoomFactor()
        )
      )
      .toBeCloseTo(0.9);
    if (process.platform === 'win32') {
      await client.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize());
      await expect
        .poll(() =>
          client.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized())
        )
        .toBe(true);
    }
    await client.close();
    // Start a fresh native process without a debugger attaching mid-navigation.
    const probe = join(temp, 'restart.cjs');
    const displayed = join(temp, 'restart-displayed');
    const verifyDisplay = () =>
      new Promise((resolve) => {
        if (Notification.permission !== 'granted') return resolve(false);
        const toast = new Notification('MAR Desktop', { body: 'Restart check', silent: true });
        toast.onshow = () => {
          toast.close();
          resolve(true);
        };
        toast.onerror = () => resolve(false);
      });
    await writeFile(
      probe,
      `
      const {app,dialog}=require('electron');
      // Fail instead of leaving Electron's native exception dialog open in CI.
      process.on('uncaughtException',error=>{console.error(error);app.exit(8)});
      dialog.showMessageBoxSync=()=>0;
      app.on('web-contents-created',(_,web)=>web.on('did-finish-load',async()=>{
        if(web.getURL().endsWith('#downloads')) {
          const automatic=await web.executeJavaScript('window.localDesktop.init().then(s=>s.useDownloadsFolder)');
          if(automatic!==false)return app.exit(4);
          const entries=await web.executeJavaScript('window.localDesktop.init().then(s=>s.entries)');
          if(entries.length!==1 || entries[0].name!=='interrupted.txt' || entries[0].state!=='interrupted' || 'path' in entries[0])return app.exit(6);
          require('node:fs').writeFileSync(${JSON.stringify(displayed)},'shown');
          return app.quit();
        }
        if(web.getURL()!==${JSON.stringify(url)}||web.getTitle()!=='Self signed')return;
        if (Math.round(web.getZoomFactor()*100)!==90)return app.exit(5);
        if (!await web.executeJavaScript('window.cachedAsset')) return app.exit(3);
        const delivered=await web.executeJavaScript(${JSON.stringify('(' + verifyDisplay.toString() + ')()')});
        if(!delivered)return app.exit(2);
        const win=require('electron').BrowserWindow.fromWebContents(web);
        if (process.platform==='win32') {
          const factor=require('electron').screen.getDisplayMatching(win.getBounds()).scaleFactor;
          const first=await web.executeJavaScript('window.firstSize');
          if(!win.isMaximized() || win.getContentSize().some((n,i)=>Math.abs(first[i]-n*factor)>2*factor))return app.exit(7);
        }
        const open=()=>web.executeJavaScript('window.marDesktop.showDownloads()');
        if(win.isFocused())open();
        else {
          win.once('focus',open);
          win.show();
          win.focus();
        }
      }));
      require(${JSON.stringify(fileURLToPath(new URL('../dist/main.cjs', import.meta.url)))});`
    );
    const process2 = spawn(
      createRequire(import.meta.url)('electron'),
      [...(process.platform === 'linux' ? ['--no-sandbox'] : []), probe],
      {
        env: { ...process.env, MAR_TEST_RUN_ID: id },
        timeout: 12000,
        stdio: ['ignore', 'ignore', 'inherit']
      }
    );
    const [code, signal] = await once(process2, 'exit');
    assert.equal(code, 0, signal ?? 'Cold start failed');
    assert.equal(await readFile(displayed, 'utf8'), 'shown');
    assert.ok(entries >= 2);
    assert.equal(assets, 1);
  }
);

for (const delayed of [true, false])
  test(
    'host actions survive an unresponsive server and switch ' +
      (delayed ? 'after a late response' : 'before the first document'),
    { timeout: 25000 },
    async (t) => {
      let late;
      const server = createServer((req, res) => {
        if (req.url === '/console') {
          late = res;
          return;
        }
        res.end('<title>Recovered</title><main>Ready</main>');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      const root = 'http://127.0.0.1:' + server.address().port;
      const id = randomUUID();
      const client = await _electron.launch({
        executablePath: createRequire(import.meta.url)('electron'),
        args: [resolve(import.meta.dirname, '..')],
        env: { ...process.env, MAR_TEST_RUN_ID: id }
      });
      const dir = await client.evaluate(({ app }) => app.getPath('userData'));
      t.after(async () => {
        await client.close();
        if (dir.endsWith(id)) await rm(dir, { recursive: true, force: true });
      });
      const form = await client.firstWindow();
      const find = (suffix) => client.windows().find((w) => w.url().endsWith(suffix));
      const panel = async (suffix) => {
        await expect.poll(() => !!find(suffix), { timeout: 4500 }).toBe(true);
        return find(suffix);
      };
      await form.fill('input', root + '/console');
      await form.click('button[type=submit]');
      const actions = await panel('#actions');
      await expect
        .poll(() =>
          client.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getFocusedWindow()?.webContents.isLoadingMainFrame()
          )
        )
        .toBe(true);
      const downloads = actions.getByRole('button', { name: /Downloads|下载管理/ });
      const more = actions.getByRole('button', { name: /More|更多/ });
      await expect(actions.locator('button.mar-ui-button')).toHaveCount(2);
      await downloads.click();
      const list = await panel('#downloads');
      await expect(list.getByRole('checkbox')).toBeVisible();
      await actions.locator('.connecting').click({ position: { x: 200, y: 140 } });
      await expect.poll(() => list.isClosed()).toBe(true);
      await more.click();
      const menu = await panel('/popup.html');
      await expect.poll(() => list.isClosed()).toBe(true);
      await menu.getByRole('menuitem', { name: /Change server|更换服务器/ }).click();
      const setup = await panel('#setup');
      await expect(setup.getByRole('dialog')).toBeVisible();
      const field = setup.getByRole('combobox');
      await field.fill(root + '/other/console');
      if (delayed) {
        late.end('<title>Late response</title>');
        await expect(await panel(root + '/console')).toHaveTitle('Late response');
      }
      await expect(field).toHaveValue(root + '/other/console');
      await field.click({ button: 'right' });
      const editMenu = await panel('/popup.html');
      await expect(editMenu.getByRole('menuitem', { name: /Paste|粘贴/ })).toBeVisible();
      await expect(editMenu.getByRole('menuitem', { name: /Reload|重新加载/ })).toHaveCount(0);
      await editMenu.keyboard.press('Escape');
      await setup.locator('button[type=submit]').click();
      const page = await panel('/other/console');
      await expect(page).toHaveTitle('Recovered');
      await expect.poll(() => actions.isClosed()).toBe(true);
      const next = await panel('#actions');
      await page.evaluate(() => {
        window.marDesktop.overlay(true);
        window.marDesktop.appearance({
          page: '#112233',
          panel: '#112233',
          chrome: '#334455',
          text: '#ffffff',
          accent: '#dddddd',
          dark: true
        });
      });
      await expect(next.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(next.locator('button')).toHaveCount(2);
      await expect(next.locator('.desktop-menu')).toHaveCSS('color', 'rgb(255, 255, 255)');
      await page.evaluate(() => (document.documentElement.lang = 'zh-CN'));
      await expect(next.locator('.desktop-menu')).toHaveAccessibleName('更多');
      await page.evaluate(() => (document.documentElement.lang = 'en-US'));
      await expect(next.locator('.desktop-menu')).toHaveAccessibleName('More');
      await expect(next.locator('.desktop-menu svg circle')).toHaveCount(3);
      await next.locator('.desktop-menu').press('Enter');
      const popup = await panel('/popup.html');
      await expect(popup.getByRole('menuitem').first()).toBeFocused();
      await popup.keyboard.press('Escape');
      await page.reload();
      await expect(next.locator('button')).toHaveCount(2);
      await page.bringToFront();
      await client.evaluate(({ BrowserWindow }) => {
        const web = BrowserWindow.getAllWindows()[0].webContents;
        web.focus();
        for (const type of ['keyDown', 'keyUp'])
          web.sendInputEvent({ type, keyCode: '-', modifiers: ['control'] });
      });
      const bounds = () =>
        client.evaluate(({ BrowserWindow }) => {
          const owner = BrowserWindow.getAllWindows()[0];
          const view = owner.contentView.children.find((c) =>
            c.webContents?.getURL().endsWith('#actions')
          );
          return [view.getBounds(), owner.getContentSize()[0], owner.webContents.getZoomFactor()];
        });
      await expect.poll(async () => (await bounds())[2]).toBeCloseTo(0.9);
      const [rect, width, scale] = await bounds();
      assert.equal(rect.x + rect.width, width - (process.platform === 'win32' ? 146 : 0));
      assert.equal(rect.width, Math.ceil(68 * scale));
      await expect(next.locator('.desktop-downloads')).toBeInViewport({
        ratio: 0.98,
        timeout: 1000
      });
      await expect(next.locator('.desktop-menu')).toBeInViewport({ ratio: 0.98 });
    }
  );

test(
  'first connection times out locally and retry reaches the server',
  { timeout: 35000 },
  async (t) => {
    let respond = false;
    const server = createServer((_, res) => {
      if (respond) res.end('<title>Back online</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const url = 'http://127.0.0.1:' + server.address().port + '/console';
    const id = randomUUID();
    const client = await _electron.launch({
      executablePath: createRequire(import.meta.url)('electron'),
      args: [resolve(import.meta.dirname, '..')],
      env: { ...process.env, MAR_TEST_RUN_ID: id }
    });
    const dir = await client.evaluate(({ app }) => app.getPath('userData'));
    t.after(async () => {
      await client.close();
      if (dir.endsWith(id)) await rm(dir, { recursive: true, force: true });
    });
    const form = await client.firstWindow();
    await form.fill('input', url);
    await form.click('button[type=submit]');
    const retry = () => client.windows().find((w) => w !== form && w.url().endsWith('#setup'));
    await expect.poll(() => !!retry(), { timeout: 26000 }).toBe(true);
    await expect(retry().getByRole('combobox')).toHaveValue(url);
    respond = true;
    await retry()
      .getByRole('button', { name: /Retry|重试/ })
      .click({ timeout: 3000 });
    const remote = () => client.windows().find((w) => w.url() === url);
    await expect.poll(async () => remote()?.title()).toBe('Back online');
  }
);

test(
  'saved login fills only the matching server form and never submits',
  { timeout: 35000 },
  async (t) => {
    const id = randomUUID(),
      secret = randomUUID();
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(
        '<form data-desktop-login><input name="username"><input name="password" type="password"></form>'
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port + '/console';
    const client = await _electron.launch({
      executablePath: createRequire(import.meta.url)('electron'),
      args: [resolve(import.meta.dirname, '..')],
      env: { ...process.env, MAR_TEST_RUN_ID: id }
    });
    const dir = await client.evaluate(({ app }) => app.getPath('userData'));
    t.after(async () => {
      await client.close();
      if (dir.endsWith(id)) await rm(dir, { recursive: true, force: true });
    });
    const setup = await client.firstWindow();
    await setup.fill('input', url);
    await setup.click('button[type=submit]');
    await expect.poll(() => client.windows().some((w) => w.url() === url)).toBe(true);
    const page = client.windows().find((w) => w.url() === url);
    const fill = () => page.evaluate(() => window.marDesktop.savedLogin.fill());
    const save = () =>
      page.evaluate((password) => window.marDesktop.savedLogin.save('demo', password), secret);
    await page.waitForSelector('form');
    const secure = await hasSecureStorage(client);
    t.diagnostic(secure ? 'OS encryption available' : 'OS encryption unavailable');
    if (!secure) {
      assert.equal(await fill(), undefined);
      assert.equal(await save(), undefined);
      return;
    }
    assert.equal(await fill(), false);
    assert.equal(await save(), true);
    const location = await client.evaluate(
      ({ webContents }, url) =>
        webContents.getAllWebContents().find((w) => w.getURL() === url).session.storagePath,
      url
    );
    assert.equal((await readFile(join(location, 'saved-login.bin'))).includes(secret), false);
    await page.reload();
    await page.locator('[name=username]').fill('manual');
    assert.equal(await fill(), false);
    await expect(page.locator('[name=password]')).toHaveValue('');
    await page.locator('[name=username]').clear();
    assert.equal(await fill(), true);
    await expect(page.locator('[name=username]')).toHaveValue('demo');
    assert.ok(
      await page.evaluate(
        (secret) => document.querySelector('[name=password]').value === secret,
        secret
      )
    );
    assert.equal(page.url(), url);
    assert.equal(await page.evaluate(() => window.marDesktop.savedLogin.forget()), true);
    await page.reload();
    assert.equal(await fill(), false);
    // An immediate opt-out must win over an in-flight encrypted write.
    await page.evaluate(async (password) => {
      const login = window.marDesktop.savedLogin;
      await Promise.all([login.save('demo', password), login.forget()]);
    }, secret);
    assert.equal(await fill(), false);
    assert.equal(await save(), true);
    const panel = async (suffix) => {
      const find = () => client.windows().find((w) => w.url().endsWith(suffix));
      await expect.poll(() => !!find()).toBe(true);
      return find();
    };
    await (await panel('#actions')).locator('.desktop-menu').click();
    await (
      await panel('/popup.html')
    )
      .getByRole('menuitem', { name: /Change server|更换服务器/ })
      .click();
    const change = await panel('#setup');
    await change.getByRole('combobox').fill(new URL('/other/console', url).href);
    await change.locator('button[type=submit]').click();
    const other = await panel('/other/console');
    await other.waitForSelector('form');
    assert.equal(await other.evaluate(() => window.marDesktop.savedLogin.fill()), false);
    await expect(other.locator('[name=password]')).toHaveValue('');
  }
);
