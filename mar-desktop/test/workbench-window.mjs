import { _electron, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { rm } from 'node:fs/promises';
import test from 'node:test';

// Run on an isolated display. Never log clipboard contents or modify the user's clipboard.
test(
  'workbench clipboard boundaries, native commands and zoom constraints',
  { timeout: 35000 },
  async (t) => {
    const id = randomUUID();
    const server = createServer((_, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html><title>Controls</title><textarea></textarea></html>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port + '/console';
    const app = await _electron.launch({
      executablePath: createRequire(import.meta.url)('electron'),
      args: [resolve(import.meta.dirname, '..')],
      env: { ...process.env, MAR_TEST_RUN_ID: id }
    });
    const dir = await app.evaluate(({ app }) => app.getPath('userData'));
    t.after(async () => {
      await app.close();
      if (dir.endsWith(id)) await rm(dir, { recursive: true, force: true });
    });
    const form = await app.firstWindow();
    await form.fill('input', url);
    await form.click('button[type=submit]');
    const workbench = () =>
      app
        .context()
        .pages()
        .find((target) => target.url() === url);
    await expect.poll(() => !!workbench()).toBe(true);
    const page = workbench();
    await page.waitForURL(url);
    await page.bringToFront();
    // Renderer readiness can precede the native window's first themed paint.
    const workbenchWindow = await app.browserWindow(page);
    await expect.poll(() => workbenchWindow.evaluate((win) => win.isFocused())).toBe(true);
    const readable = (target) =>
      target.evaluate(async () => {
        try {
          await navigator.clipboard.readText();
          return true;
        } catch {
          return false;
        }
      });
    await expect.poll(() => readable(page)).toBe(true);
    // A remote input surface consumes keydown and forwards it before keyup arrives.
    await page.evaluate(() => {
      const input = document.querySelector('textarea');
      input.focus();
      input.addEventListener('keydown', (event) => {
        event.preventDefault();
        sessionStorage.setItem('forwarded', event.key);
      });
    });
    const initial = await page.evaluate(() => performance.timeOrigin);
    await workbenchWindow.evaluate(({ webContents: web }) => {
      for (const type of ['keyDown', 'keyUp']) web.sendInputEvent({ type, keyCode: 'F5' });
    });
    await page.waitForFunction(
      (start) => sessionStorage.getItem('forwarded') || performance.timeOrigin !== start,
      initial,
      { timeout: 4000 }
    );
    expect(await page.evaluate(() => sessionStorage.getItem('forwarded'))).toBeNull();
    await page.waitForLoadState();
    await page.evaluate(() => {
      const iframe = document.createElement('iframe');
      iframe.src = '/console';
      iframe.allow = 'clipboard-read';
      document.body.append(iframe);
    });
    await page.frameLocator('iframe').locator('textarea').focus();
    expect(await readable(page.frames()[1])).toBe(false);
    const file = 'standaloneFile=1&nodeId=n&workspaceId=w&path=a';
    for (const [name, query, allowed] of [
      ['mar-file-preview', file, true],
      ['_blank', 'remoteDesktop=1&nodeId=n', true],
      ['mar-html-preview', file + '&htmlPreview=1', true],
      ['mar-file-preview', file + '&markdownPreview=1', false],
      ['_blank', file, true],
      ['_blank', 'other=1', false],
      ['mar-file-preview', 'standaloneFile=1', false]
    ]) {
      const next = app.context().waitForEvent('page');
      await page.evaluate(
        ([name, q]) => {
          window.open('/console?' + q, name, name === '_blank' ? 'noopener' : '');
        },
        [name, query]
      );
      const child = await next;
      await child.waitForURL(url + '?' + query);
      await child.bringToFront();
      await child.locator('textarea').focus();
      await expect.poll(() => readable(child)).toBe(allowed);
      const remote = query.startsWith('remoteDesktop=');
      expect(await child.evaluate(() => !!window.marRemoteKeyboard)).toBe(false);
      const renderControl = () =>
        child.evaluate(() => {
          document.body.insertAdjacentHTML(
            'beforeend',
            `<main class="remote-desktop-page"><header class="remote-desktop-toolbar"><span class="remote-desktop-mode"></span><div class="remote-desktop-input-actions" data-v-toolbar>
              <button class="mar-ui-button mar-ui-button--default" data-v-button data-v-page data-testid="desktop-control"><span class="mar-ui-button__label" data-v-button>Control</span></button>
            </div></header><div class="remote-desktop-target"><canvas tabindex="0"></canvas></div></main>`
          );
          const button = document.querySelector('[data-testid=desktop-control]');
          button.onclick = () => {
            const active = document
              .querySelector('.remote-desktop-target')
              .classList.toggle('is-interactive');
            button.dataset.testid = active ? 'desktop-view' : 'desktop-control';
            button.firstChild.textContent = active ? 'View' : 'Control';
          };
        });
      const toggle = child.getByTestId('desktop-fullscreen');
      const control = child.getByTestId('desktop-control');
      const view = child.getByTestId('desktop-view');
      await renderControl();
      await expect(toggle).toHaveCount(remote ? 1 : 0, { timeout: 2000 });
      await expect(child.getByTestId('desktop-passthrough')).toHaveCount(0);
      await expect(child.getByTestId('desktop-fullscreen-keys')).toHaveCount(0);
      if (remote) {
        await child.addStyleTag({
          content: `
          .mar-ui-button[data-v-button] { border-radius: 9px; padding-inline: 12px; }
          .mar-ui-button__label[data-v-button] { line-height: 27px; }
          .remote-desktop-input-actions[data-v-toolbar] .mar-ui-button { padding-inline: 4px; line-height: 1.2; }
        `
        });
        const style = (locator) =>
          locator.evaluate((el) => {
            const css = getComputedStyle(el);
            return [css.borderRadius, css.paddingLeft, css.height, css.lineHeight];
          });
        const reference = await style(control);
        await expect.poll(() => style(toggle), { timeout: 1500 }).toEqual(reference);

        const denied = async () => {
          await child.evaluate(() => {
            const button = document.createElement('button');
            button.id = 'deny';
            button.textContent = 'test';
            button.onclick = async () => {
              button.textContent = 'requested';
              try {
                await document.documentElement.requestFullscreen();
                button.textContent = 'allowed';
              } catch {
                button.textContent = 'denied';
              }
            };
            document.body.append(button);
          });
          await child.locator('#deny').click();
          // Electron may leave the denied request pending. Verify the actual native state.
          await expect(child.locator('#deny')).toHaveText(/requested|denied/);
          const native = await app.browserWindow(child);
          expect(await native.evaluate((win) => win.isFullScreen())).toBe(false);
          expect(await child.evaluate(() => !!document.fullscreenElement)).toBe(false);
          await child.locator('#deny').evaluate((button) => button.remove());
        };
        const checkFull = async (value) => {
          await expect(toggle).toHaveAttribute('aria-pressed', String(value));
          await expect.poll(() => child.evaluate(() => !!document.fullscreenElement)).toBe(value);
        };
        await toggle.evaluate((el) => el.click());
        await checkFull(false);
        await control.evaluate((el) => (el.disabled = true));
        await toggle.click();
        await checkFull(true);
        await expect(control).toBeDisabled();
        await expect(child.locator('canvas')).not.toBeFocused();
        await control.evaluate((el) => (el.disabled = false));
        // The user may already have moved focus elsewhere when the next frame renders.
        await control.evaluate((el) =>
          el.addEventListener('click', () => document.querySelector('textarea').focus(), {
            once: true
          })
        );
        await control.click();
        await child.evaluate(
          () => new Promise((resolve) => requestAnimationFrame(() => resolve()))
        );
        await expect(child.locator('textarea')).toBeFocused({ timeout: 1000 });
        await view.click();
        await control.evaluate((el) => el.click());
        await expect(child.locator('canvas')).not.toBeFocused();
        await view.click();
        await control.click();
        await expect(child.locator('canvas')).toBeFocused();
        expect(await style(toggle)).toEqual(reference);
        await child.keyboard.press('Control+Alt+Shift');
        await expect(control).toBeVisible();
        await checkFull(true);
        await toggle.click();
        await checkFull(false);
        await control.click();
        await expect(child.locator('canvas')).toBeFocused();
        await toggle.click();
        await checkFull(true);
        await expect(child.locator('canvas')).toBeFocused();
        await child.evaluate(() => document.exitFullscreen());
        await checkFull(false);
        await expect(view).toBeVisible();
        await child.locator('textarea').focus();
        await expect(child.locator('textarea')).toBeFocused();
        await child.locator('canvas').click();
        await expect(child.locator('canvas')).toBeFocused();
        await toggle.click();
        await checkFull(true);
        await view.click();
        await checkFull(true);
        await control.click();
        await child.evaluate(() => history.pushState(null, '', '?other=1'));
        await expect(toggle).toHaveCount(0);
        await expect.poll(() => child.evaluate(() => !!document.fullscreenElement)).toBe(false);
        await child.evaluate(() => history.back());
        await checkFull(false);
        await expect(control).toBeVisible();
        await control.click();
        await child.locator('canvas').evaluate((canvas) => canvas.replaceWith(canvas.cloneNode()));
        await expect(child.locator('canvas')).not.toBeFocused();
        await view.click();
        await checkFull(false);
        await denied();
      }
      if (query === file && name === 'mar-file-preview') {
        await child.evaluate(() => {
          window.addEventListener(
            'mar-desktop-reload',
            (event) => {
              event.preventDefault();
              document.title = 'File refreshed';
            },
            { once: true }
          );
        });
        await app.evaluate(({ BrowserWindow }) => {
          const web = BrowserWindow.getFocusedWindow().webContents;
          for (const type of ['keyDown', 'keyUp'])
            web.sendInputEvent({ type, keyCode: 'r', modifiers: ['control'] });
        });
        await expect(child).toHaveTitle('File refreshed');
        for (const overlay of [false, true])
          for (const [code, mods] of [
            ['r', ['control']],
            ['F5', []]
          ]) {
            if (overlay) {
              await app.evaluate(({ BrowserWindow }) => {
                const web = BrowserWindow.getFocusedWindow().webContents;
                for (const type of ['keyDown', 'keyUp'])
                  web.sendInputEvent({ type, keyCode: 'Alt' });
              });
              await expect
                .poll(() =>
                  app.evaluate(({ BrowserWindow }) =>
                    BrowserWindow.getFocusedWindow()?.contentView.children.some(
                      (v) =>
                        v.webContents?.getURL().endsWith('/popup.html') && v.webContents.isFocused()
                    )
                  )
                )
                .toBe(true);
            }
            const reloaded = child.waitForEvent('load', { timeout: 2500 });
            await app.evaluate(
              ({ BrowserWindow }, [keyCode, modifiers, overlay]) => {
                const owner = BrowserWindow.getFocusedWindow();
                const web = overlay
                  ? owner.contentView.children.at(-1).webContents
                  : owner.webContents;
                for (const type of ['keyDown', 'keyUp'])
                  web.sendInputEvent({ type, keyCode, modifiers });
              },
              [code, mods, overlay]
            );
            await reloaded;
          }
      }
      await child.close();
      await page.bringToFront();
    }
    const key = (keyCode, modifiers = ['control'], overlay = false) =>
      app.evaluate(
        ({ BrowserWindow }, [keyCode, modifiers, overlay]) => {
          const owner = BrowserWindow.getAllWindows()[0];
          const web = overlay ? owner.contentView.children.at(-1).webContents : owner.webContents;
          for (const type of ['keyDown', 'keyUp']) web.sendInputEvent({ type, keyCode, modifiers });
        },
        [keyCode, modifiers, overlay]
      );
    const zoom = () =>
      app.evaluate(({ BrowserWindow }) =>
        Math.round(BrowserWindow.getAllWindows()[0].webContents.zoomFactor * 100)
      );
    const resize = (width) =>
      app.evaluate(
        ({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 620),
        width
      );
    await page.locator('textarea').focus();
    expect(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getMinimumSize())
    ).toEqual([800, 600]);
    await resize(1100);
    await key('=', ['control', 'shift']);
    await expect.poll(zoom).toBe(110);
    await resize(800);
    await expect.poll(zoom).toBe(100);
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeGreaterThanOrEqual(768);
    expect(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getMinimumSize())
    ).toEqual([800, 600]);
    await resize(1100);
    await expect.poll(zoom).toBe(110);
    await key('0');
    await expect.poll(zoom).toBe(100);
    await key('-');
    await expect.poll(zoom).toBe(90);
    for (const [code, modifiers] of [
      ['r', ['control']],
      ['F5', []]
    ]) {
      const loaded = page.waitForEvent('load');
      await key(code, modifiers);
      await loaded;
      await expect.poll(zoom).toBe(90);
    }
    const fullscreen = () =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen());
    for (const full of [true, false]) {
      await key('F11', []);
      await expect.poll(fullscreen).toBe(full);
    }
    await page.evaluate(() => window.marDesktop.showMenu(true));
    const findMenu = () =>
      app
        .context()
        .pages()
        .find((p) => p.url().endsWith('/popup.html'));
    await expect.poll(() => !!findMenu()).toBe(true);
    const menu = findMenu();
    const group = menu.getByRole('group', { name: /Zoom|缩放/ });
    await expect(group).toContainText('90%');
    await expect.poll(() => menu.evaluate(() => document.hasFocus())).toBe(true);
    await group.getByRole('menuitem', { name: /Zoom in|放大/ }).hover();
    await expect(menu.locator('[id^=mar-tooltip-]')).toContainText('Ctrl++', { timeout: 2500 });
    await menu.getByRole('menuitem', { name: /Reload|重新加载/ }).hover();
    await expect(menu.locator('[id^=mar-tooltip-]')).toContainText('Ctrl+R / F5', {
      timeout: 2500
    });
    await key('0', ['control'], true);
    await expect(group).toContainText('100%');
    await expect.poll(zoom).toBe(100);
    await menu.keyboard.press('Escape');
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
    // Only the isolated test display's clipboard is used. No hardware data goes to the page.
    await page.evaluate(() => {
      const style = document.createElement('style');
      style.textContent =
        '@keyframes mar-loading-ring-spin {to{transform:rotate(1turn)}} .ring{display:block;animation:mar-loading-ring-spin 1.2s linear infinite}';
      const ring = document.createElement('span');
      ring.className = 'ring';
      document.head.append(style);
      document.body.append(ring);
      const button = document.createElement('button');
      button.dataset.performanceCopy = '';
      button.textContent = 'Copy diagnostics';
      button.onclick = async () => {
        button.dataset.result = String(
          await window.marDesktop.copyPerformanceReport(
            JSON.stringify({
              snapshot: { health: 'healthy' },
              recentLongAnimationFrames: [],
              browser: { performanceTimeOrigin: performance.timeOrigin }
            })
          )
        );
      };
      document.body.prepend(button);
      button.click();
    });
    const copy = page.locator('[data-performance-copy]');
    await expect(copy).toHaveAttribute('data-result', 'false');
    await copy.click();
    await expect(copy).toHaveAttribute('data-result', 'true');
    const report = await app.evaluate(async ({ clipboard }) => {
      const data = JSON.parse(await clipboard.readText());
      return {
        rings: data.desktop.animationsAtCopy.loadingRings,
        health: data.snapshot.health,
        count: data.desktop.samples.length,
        accelerated: typeof data.desktop.graphics.accelerationEnabled,
        keys: Object.keys(data.desktop.samples[0].cpuPercent)
      };
    });
    expect(report.rings).toBe(1);
    expect(report.health).toBe('healthy');
    expect(report.count).toBeGreaterThan(0);
    expect(report.accelerated).toBe('boolean');
    expect(report.keys).toEqual(['main', 'renderer', 'gpuProcess']);
    async function openDownloads() {
      const opening = app.context().waitForEvent('page');
      await key('j');
      const panel = await opening;
      await expect(panel.getByRole('checkbox')).toBeVisible();
      return panel;
    }
    const panel = await openDownloads();
    await key('j', ['control'], true);
    await expect.poll(() => panel.isClosed()).toBe(true);
    await key('F11', []);
    await expect.poll(fullscreen).toBe(true);
    await openDownloads();
    await key('F11', [], true);
    await expect.poll(fullscreen).toBe(false);
  }
);
