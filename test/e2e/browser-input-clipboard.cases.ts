import { attach, canvasPoint } from './support/browser-input-fixture.js';
import { BrowserBookmarks } from '../../mar-node/src/browser/browser-bookmarks.js';
import { NodeDatabase } from '../../mar-node/src/database.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type {
  BrowserAttachmentMessage,
  BrowserPageInput
} from '../../packages/protocol/src/index.js';
import { installBrowserContextMenu } from '../../mar-node/src/browser/browser-context-menu.js';
import { createBrowserLauncher } from '../../mar-node/src/browser/browser-launcher.js';
import { BrowserPageView } from '../../mar-node/src/browser/browser-page-view.js';
import { grantClipboardPermissions } from './support/clipboard.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
async function setContextPage(remote: Page, html: string): Promise<void> {
  await installBrowserContextMenu(remote.context());
  await remote.goto(`data:text/html,${encodeURIComponent(html)}`);
}
test('Browser sends real Chromium composition once and does not send a composition after view change', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setContent('<textarea></textarea>');
    await remote.locator('textarea').focus();
    const actions = await attach(page, remote, fixture.url);
    await page.locator('[data-node-browser-input]').focus();
    const session = await context.newCDPSession(page);
    await session.send('Input.imeSetComposition', {
      text: 'ni',
      selectionStart: 2,
      selectionEnd: 2
    });
    await session.send('Input.imeSetComposition', {
      text: 'nihao',
      selectionStart: 5,
      selectionEnd: 5
    });
    expect(actions).toEqual([]);
    await session.send('Input.insertText', { text: '你好' });
    await expect(remote.locator('textarea')).toHaveValue('你好');
    expect(actions).toEqual([{ type: 'text', text: '你好', viewVersion: 1 }]);
    await session.send('Input.imeSetComposition', {
      text: 'stale',
      selectionStart: 5,
      selectionEnd: 5
    });
    await page.evaluate(() => document.dispatchEvent(new Event('fixture-view-change')));
    await session.send('Input.insertText', { text: '过期' });
    await page.keyboard.insertText('!');
    await expect(remote.locator('textarea')).toHaveValue('你好!');
    expect(actions.at(-1)).toEqual({ type: 'text', text: '!', viewVersion: 2 });
    await page.locator('[data-node-browser-input]').evaluate((target) => {
      for (const inputType of ['deleteContentBackward', 'insertLineBreak'])
        target.dispatchEvent(new InputEvent('beforeinput', { inputType, cancelable: true }));
    });
    await expect(remote.locator('textarea')).toHaveValue('你好\n');
    expect(actions.slice(-4)).toEqual([
      { type: 'key', edge: 'down', key: 'Backspace', viewVersion: 2 },
      { type: 'key', edge: 'up', key: 'Backspace', viewVersion: 2 },
      { type: 'key', edge: 'down', key: 'Enter', viewVersion: 2 },
      { type: 'key', edge: 'up', key: 'Enter', viewVersion: 2 }
    ]);
    await page.keyboard.press('Enter');
    await expect(remote.locator('textarea')).toHaveValue('你好\n\n');
    expect(actions.slice(-2)).toEqual([
      { type: 'key', edge: 'down', key: 'Enter', viewVersion: 2 },
      { type: 'key', edge: 'up', key: 'Enter', viewVersion: 2 }
    ]);
    await session.detach();
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser drag cancellation releases at the latest point without replaying the path', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setViewportSize({ width: 800, height: 600 });
    await remote.setContent(
      `<body><output></output><script>document.onmouseup = e => document.querySelector('output').textContent = String(e.clientX)</script></body>`
    );
    const actions = await attach(page, remote, fixture.url);
    const start = await canvasPoint(page, 100, 150);
    const end = await canvasPoint(page, 400, 150);
    await page.locator('canvas').evaluate((canvas) => {
      canvas.addEventListener(
        'pointerdown',
        (event) => {
          canvas.dataset.pointer = String((event as PointerEvent).pointerId);
        },
        { once: true }
      );
    });
    await page.mouse.move(start.clientX, start.clientY);
    await page.mouse.down();
    await expect(page.locator('[data-node-browser-input]')).toBeFocused();
    await page.locator('canvas').evaluate(
      (canvas, points) => {
        const pointerId = Number(canvas.dataset.pointer);
        for (let i = 1; i <= 100; i++) {
          canvas.dispatchEvent(
            new PointerEvent('pointermove', {
              pointerId,
              pointerType: 'mouse',
              buttons: 1,
              clientX:
                points.start.clientX + ((points.end.clientX - points.start.clientX) * i) / 100,
              clientY: points.end.clientY
            })
          );
        }
        canvas.dispatchEvent(
          new PointerEvent('pointercancel', { pointerId, pointerType: 'mouse' })
        );
      },
      { start, end }
    );
    await expect
      .poll(() => actions.slice(-8))
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'button', edge: 'up', x: expect.closeTo(400, -1) })
        ])
      );
    await page.mouse.up();
    await expect(remote.locator('output')).toHaveText('400');
    const down = actions.findIndex((action) => action.type === 'button' && action.edge === 'down');
    const up = actions.findIndex((action) => action.type === 'button' && action.edge === 'up');
    expect(up).toBeGreaterThan(down);
    expect(
      actions.slice(down + 1, up).filter((action) => action.type === 'move').length
    ).toBeLessThanOrEqual(2);
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser releases a drag when its mouse button is released before another button', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setViewportSize({ width: 800, height: 600 });
    await remote.setContent(`<output></output><script>
      document.onmouseup = e => document.querySelector('output').textContent =
        String(e.button) + ':' + String(e.clientX);
    </script>`);
    const actions = await attach(page, remote, fixture.url);
    const start = await canvasPoint(page, 100, 150);
    const end = await canvasPoint(page, 400, 150);
    const canvas = page.locator('canvas');
    await canvas.evaluate((element) => {
      element.addEventListener(
        'pointerdown',
        (event) => {
          element.dataset.pointer = String((event as PointerEvent).pointerId);
        },
        { once: true }
      );
    });
    await page.mouse.move(start.clientX, start.clientY);
    await page.mouse.down();
    await page.mouse.move(end.clientX, end.clientY);
    // Chorded button changes use pointermove while another button is held.
    await canvas.evaluate((element, position) => {
      const pointer = {
        pointerId: Number(element.dataset.pointer),
        pointerType: 'mouse',
        ...position
      };
      element.dispatchEvent(new PointerEvent('pointermove', { ...pointer, button: 2, buttons: 3 }));
      element.dispatchEvent(new PointerEvent('pointermove', { ...pointer, button: 0, buttons: 2 }));
    }, end);
    await expect(remote.locator('output')).toHaveText('0:400');
    await page.mouse.up();
    await expect(remote.locator('output')).toHaveText('0:400');
    expect(
      actions.filter((action) => action.type === 'button').map(({ button, edge }) => [button, edge])
    ).toEqual([
      ['left', 'down'],
      ['left', 'up']
    ]);
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser drag-selects remote text and delivers a right click to the remote page', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setViewportSize({ width: 800, height: 600 });
    await setContextPage(
      remote,
      `<style>
      p { position: absolute; top: 100px; left: 100px; font: 24px monospace; margin: 0; }
      button { position: absolute; top: 200px; left: 100px; }
    </style><p>Remote selectable words</p><button>Page menu</button><output></output><script>
      document.querySelector('button').oncontextmenu = event => {
        event.preventDefault();
        document.querySelector('output').textContent = 'Page menu opened';
      };
    </script>`
    );
    await attach(page, remote, fixture.url);
    const bounds = (await remote.locator('p').boundingBox())!;
    const start = await canvasPoint(page, bounds.x + 1, bounds.y + bounds.height / 2);
    const end = await canvasPoint(page, bounds.x + bounds.width - 1, bounds.y + bounds.height / 2);
    await page.mouse.move(start.clientX, start.clientY);
    await page.mouse.down();
    await page.mouse.move(end.clientX, end.clientY, { steps: 10 });
    await page.mouse.up();
    await expect
      .poll(() => remote.evaluate(() => getSelection()?.toString()))
      .toBe('Remote selectable words');

    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: fixture.url });
    await page.keyboard.press('Control+c');
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('Remote selectable words');

    const menu = await canvasPoint(page, 120, 211);
    await page.mouse.click(menu.clientX, menu.clientY, { button: 'right' });
    await expect(remote.locator('output')).toHaveText('Page menu opened');
    await expect(page.getByRole('menu', { name: 'Page context menu' })).toHaveCount(0);
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser opens the context menu for text, fields, and links and preserves a page override', async ({
  page,
  context
}, testInfo) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setViewportSize({ width: 800, height: 600 });
    await setContextPage(
      remote,
      `<style>
      p, input, a { position: absolute; left: 100px; margin: 0; }
      p { top: 80px; } input { top: 140px; } a { top: 200px; }
    </style>
    <p>Selected remotely</p><input><a href="https://example.test/path">Link</a>
    <script>
      window.addEventListener('contextmenu', event => {
        document.body.dataset.contextEvents = Number(document.body.dataset.contextEvents || 0) + 1;
        if (!document.body.dataset.intercept) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        document.body.dataset.count = Number(document.body.dataset.count || 0) + 1;
      }, true);
    </script>`
    );
    await attach(page, remote, fixture.url);
    await grantClipboardPermissions(context, { origin: fixture.url });
    const menu = page.getByRole('menu', { name: 'Page context menu' });
    async function clickAt(x: number, y: number, button: 'left' | 'right' = 'right') {
      const position = await canvasPoint(page, x, y);
      await page.mouse.click(position.clientX, position.clientY, { button });
    }

    await remote.locator('p').evaluate((element) => getSelection()?.selectAllChildren(element));
    // Some hosts dispatch contextmenu before pointerdown. One physical click
    // must still send exactly one request without canceling its own result.
    const selectionPoint = await canvasPoint(page, 110, 88);
    await page.locator('canvas').dispatchEvent('contextmenu', { ...selectionPoint, button: 2 });
    await clickAt(110, 88);
    await expect(remote.locator('body')).toHaveAttribute('data-context-events', '1');
    await expect(menu.locator('kbd')).toHaveText([/^(Ctrl\+|⌘)C$/u, /^(Ctrl\+|⌘)V$/u]);
    async function expectCommandSurface(mobile: boolean) {
      await expect(menu).toHaveCSS('border-radius', mobile ? '16px' : '12px');
      await expect(menu.getByRole('menuitem').first()).toHaveCSS(
        'height',
        mobile ? '38px' : '32px'
      );
      const surface = await page.evaluate(() => {
        const sample = document.createElement('div');
        sample.style.backgroundColor = CSS.supports('backdrop-filter', 'blur(1px)')
          ? 'color-mix(in srgb, var(--mar-ui-overlay-surface) 92%, transparent)'
          : 'var(--mar-ui-overlay-surface)';
        document.body.append(sample);
        const color = getComputedStyle(sample).backgroundColor;
        sample.remove();
        return color;
      });
      await expect(menu).toHaveCSS('background-color', surface);
    }
    await expectCommandSurface(false);
    await menu.screenshot({
      path: testInfo.outputPath('chrome-context-menu-light.png'),
      animations: 'disabled'
    });
    await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('Selected remotely');

    await page.evaluate(() => navigator.clipboard.writeText('Paste from the device'));
    await clickAt(110, 150);
    const paste = menu.getByRole('menuitem', { name: 'Paste', exact: true });
    await expect(menu).toBeFocused();
    await expect(paste).not.toBeFocused();
    await expect(paste).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('ArrowDown');
    await expect(paste).toBeFocused();
    await expect(paste).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Enter');
    await expect(remote.locator('input')).toHaveValue('Paste from the device');

    await clickAt(110, 207);
    await expect(menu.getByRole('menuitem', { name: 'Open link in new tab' })).toBeEnabled();
    for (const [name, icon] of [
      ['Open link in new tab', 'external-link'],
      ['Copy link address', 'link'],
      ['Copy', 'copy'],
      ['Paste', 'paste'],
      ['Back', 'chevron-left'],
      ['Forward', 'chevron-right'],
      ['Reload', 'refresh']
    ] as const) {
      const item = menu.getByRole('menuitem', { name, exact: true });
      await expect(item.locator(`[data-mar-icon="${icon}"]`)).toBeVisible();
    }
    await menu.getByRole('menuitem', { name: 'Copy link address' }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('https://example.test/path');

    await remote.locator('body').evaluate((body) => {
      body.dataset.intercept = '1';
    });
    await clickAt(110, 150, 'left');
    await clickAt(110, 150);
    await expect(remote.locator('body')).toHaveAttribute('data-count', '1');
    await expect(menu).toBeHidden();
    await page.keyboard.press('Shift+F10');
    await expect(menu.getByRole('menuitem', { name: 'Paste', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(page.locator('[data-node-browser-input]')).toBeFocused();
    await page.keyboard.down('Shift');
    await clickAt(110, 150);
    await page.keyboard.up('Shift');
    await expect(menu).toBeVisible();
    await expect(remote.locator('body')).toHaveAttribute('data-count', '1');
    await page.evaluate(() => document.dispatchEvent(new Event('fixture-view-change')));
    await expect(menu).toBeHidden();
    await remote.locator('body').evaluate((body) => delete body.dataset.intercept);
    await page.setViewportSize({ width: 390, height: 700 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await clickAt(780, 560);
    await expectCommandSurface(true);
    const menuBox = (await menu.boundingBox())!;
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(390);
    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(700);
    await menu.screenshot({
      path: testInfo.outputPath('chrome-context-menu-dark.png'),
      animations: 'disabled'
    });
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser drops delayed menu paste after a view change and does not paste into a replacement field', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setViewportSize({ width: 800, height: 600 });
    await setContextPage(
      remote,
      '<textarea id="first"></textarea><textarea id="second"></textarea>'
    );
    let sent = 0;
    await attach(page, remote, fixture.url, undefined, () => {
      sent++;
    });
    const menu = page.getByRole('menu', { name: 'Page context menu' });
    const input = page.locator('[data-node-browser-input]');
    const paste = menu.getByRole('menuitem', { name: 'Paste', exact: true });
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'readText', {
        value: () =>
          new Promise<string>((resolve) => {
            document.documentElement.dataset.pendingClipboard = 'yes';
            document.addEventListener(
              'finish-fixture-clipboard',
              () => resolve('Do not redirect'),
              { once: true }
            );
          })
      });
    });
    await remote.locator('#first').focus();
    await input.focus();
    await page.keyboard.press('Shift+F10');
    await paste.click();
    await expect(page.locator('html')).toHaveAttribute('data-pending-clipboard', 'yes');
    await page.evaluate(async () => {
      document.dispatchEvent(new Event('fixture-view-change'));
      document.dispatchEvent(new Event('finish-fixture-clipboard'));
      await new Promise(requestAnimationFrame);
    });
    expect(sent).toBe(0);
    await expect(remote.locator('#first')).toHaveValue('');

    await input.focus();
    await page.keyboard.press('Shift+F10');
    await paste.click();
    const toolbar = page.getByRole('button', { name: 'Browser commands' });
    await toolbar.focus();
    await expect(toolbar).toBeFocused();
    await input.focus();
    await page.evaluate(async () => {
      document.dispatchEvent(new Event('finish-fixture-clipboard'));
      await new Promise(requestAnimationFrame);
    });
    expect(sent).toBe(0);

    await input.focus();
    await page.keyboard.press('Shift+F10');
    await expect(paste).toBeEnabled();
    await remote.locator('#second').focus();
    await paste.click();
    await page.evaluate(() => document.dispatchEvent(new Event('finish-fixture-clipboard')));
    await expect.poll(() => sent).toBe(1);
    await expect(remote.locator('#first')).toHaveValue('');
    await expect(remote.locator('#second')).toHaveValue('');
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser discards delayed menu paste after typing or moving the caret in the same field', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  let sent = 0;
  try {
    await remote.setViewportSize({ width: 800, height: 600 });
    await setContextPage(remote, '<textarea>ab</textarea>');
    await attach(page, remote, fixture.url, undefined, () => sent++);
    const field = remote.locator('textarea');
    const sink = page.locator('[data-node-browser-input]');
    const paste = page.getByRole('menuitem', { name: 'Paste', exact: true });
    await remote.evaluate(() => {
      const field = document.querySelector('textarea')!;
      field.focus();
      field.setSelectionRange(2, 2);
    });
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'readText', {
        value: () =>
          new Promise<string>((resolve) => {
            document.documentElement.dataset.pendingClipboard = 'yes';
            document.addEventListener('finish-fixture-clipboard', () => resolve('late'), {
              once: true
            });
          })
      });
    });
    for (const [key, caret, value] of [
      ['ArrowLeft', 1, 'ab'],
      ['x', 2, 'axb']
    ] as const) {
      await sink.focus();
      await page.keyboard.press('Shift+F10');
      await paste.click();
      await expect(page.locator('html')).toHaveAttribute('data-pending-clipboard', 'yes');
      await expect(sink).toBeFocused();
      await page.keyboard.press(key);
      await expect
        .poll(() => field.evaluate((input: HTMLTextAreaElement) => input.selectionStart))
        .toBe(caret);
      await page.evaluate(async () => {
        delete document.documentElement.dataset.pendingClipboard;
        document.dispatchEvent(new Event('finish-fixture-clipboard'));
        await new Promise(requestAnimationFrame);
      });
      await expect(field).toHaveValue(value);
    }
    expect(sent).toBe(0);
    await page.keyboard.press('Shift+F10');
    await paste.click();
    await page.evaluate(() => document.dispatchEvent(new Event('finish-fixture-clipboard')));
    await expect(field).toHaveValue('axlateb');
    await expect.poll(() => sent).toBe(1);
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser resolves the context menu inside nested open shadow roots', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setViewportSize({ width: 800, height: 600 });
    await setContextPage(
      remote,
      `<div id="outer"></div><script>
        const outer = document.getElementById('outer').attachShadow({mode:'open'});
        const host = document.createElement('div');
        outer.append(host);
        const inner = host.attachShadow({mode:'open'});
        inner.innerHTML = '<input value="Shadow text"><input type="password" value="secret"><p style="margin-top: 4rem"><a href="https://example.test/shadow"><span>Shadow link</span></a></p>';
      </script>`
    );
    await attach(page, remote, fixture.url);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: fixture.url });
    const field = remote.locator('input:not([type])');
    const password = remote.locator('input[type=password]');
    const menu = page.getByRole('menu', { name: 'Page context menu' });
    const copy = menu.getByRole('menuitem', { name: 'Copy', exact: true });
    const paste = menu.getByRole('menuitem', { name: 'Paste', exact: true });
    await field.selectText();
    await page.locator('[data-node-browser-input]').focus();
    await page.keyboard.press('Shift+F10');
    await copy.click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('Shadow text');

    const bounds = (await field.boundingBox())!;
    const point = await canvasPoint(page, bounds.x + 10, bounds.y + bounds.height / 2);
    await page.evaluate(() => navigator.clipboard.writeText('Pasted into shadow'));
    await page.mouse.click(point.clientX, point.clientY, { button: 'right' });
    await paste.click();
    await expect(field).toHaveValue('Pasted into shadow');

    const view = new BrowserPageView(remote);
    await expect(view.contextMenu.open('focus-change')).resolves.toMatchObject({ paste: true });
    await password.focus();
    await field.focus();
    await view.contextMenu.paste('focus-change', 'Stale target');
    await expect(field).toHaveValue('Pasted into shadow');
    await page.bringToFront();

    await password.selectText();
    await page.locator('[data-node-browser-input]').focus();
    await page.keyboard.press('Shift+F10');
    await expect(copy).toBeDisabled();
    await page.keyboard.press('Escape');

    const link = (await remote.locator('a span').boundingBox())!;
    const linkPoint = await canvasPoint(page, link.x + 5, link.y + 5);
    await page.mouse.click(linkPoint.clientX, linkPoint.clientY, { button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Open link in new tab' })).toBeEnabled();
    await menu.getByRole('menuitem', { name: 'Copy link address' }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('https://example.test/shadow');
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser sends a single-finger swipe as native touch and scrolls remote content', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setViewportSize({ width: 800, height: 600 });
    await remote.setContent('<style>body{height:3000px; margin:0}</style>Scroll target');
    const actions = await attach(page, remote, fixture.url);
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    const from = await canvasPoint(page, 400, 470);
    const to = await canvasPoint(page, 400, 150);
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: from.clientX, y: from.clientY }]
    });
    for (let i = 1; i <= 12; i++)
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: to.clientX, y: from.clientY + ((to.clientY - from.clientY) * i) / 12 }]
      });
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect.poll(() => remote.evaluate(() => scrollY)).toBeGreaterThan(100);
    await expect.poll(() => actions.at(-1)).toMatchObject({ type: 'touch', phase: 'end' });
    expect(actions[0]).toMatchObject({ type: 'touch', phase: 'start' });
    expect(actions.at(-2)).toMatchObject({
      type: 'touch',
      phase: 'move',
      y: expect.closeTo(150, -1)
    });
    expect(actions.every((action) => action.type === 'touch')).toBe(true);
    await session.detach();
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser long press selects remote text without activating it', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const directory = await mkdtemp(join(tmpdir(), 'mar-browser-touch-'));
  const errors: unknown[] = [];
  const launcher = createBrowserLauncher(
    join(directory, 'runs'),
    join(directory, 'profiles'),
    (error) => errors.push(error)
  );
  try {
    const launched = await launcher.launch();
    try {
      const remote = launched.context.pages()[0]!;
      const pageErrors: Error[] = [];
      remote.on('pageerror', (error) => pageErrors.push(error));
      await remote.setViewportSize({ width: 800, height: 600 });
      await remote.goto(
        `data:text/html,${encodeURIComponent(`
      <style>
        body { margin: 0; height: 1500px; font: 20px monospace }
        p { margin: 0; padding: 12px 24px }
        input { margin: 12px 24px; font: inherit }
      </style>
      <p id="article" onclick="this.dataset.clicked = 'true'">Readable article</p>
      <input aria-label="Draft" value="Editable text">
      <div id="shadow"></div>
      <p id="custom" ontouchstart="event.preventDefault()">Handled by site</p>
      <input aria-label="Amount" value="Amount to enter" onfocus="this.type = 'number'; this.value = '17'">
      <script>
        document.querySelector('#shadow').attachShadow({ mode: 'open' }).innerHTML =
          '<p style="margin: 0; padding: 12px 24px">Shadow text</p>';
      </script>
    `)}`
      );
      const actions = await attach(page, remote, fixture.url);
      await page.setViewportSize({ width: 390, height: 740 });
      const session = await page.context().newCDPSession(page);
      await session.send('Emulation.setTouchEmulationEnabled', {
        enabled: true,
        maxTouchPoints: 1
      });
      const touch = async (
        type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
        x = 0,
        y = 0
      ) => {
        const point =
          type === 'touchStart' || type === 'touchMove' ? await canvasPoint(page, x, y) : undefined;
        await session.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: point ? [{ x: point.clientX, y: point.clientY }] : []
        });
      };
      await touch('touchStart', 60, 23);
      await expect.poll(() => remote.evaluate(() => String(getSelection()))).toBe('Readable');
      await touch('touchEnd');
      await expect.poll(() => actions.at(-1)).toMatchObject({ type: 'touch', phase: 'end' });
      await expect(remote.locator('#article')).not.toHaveAttribute('data-clicked');
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: fixture.url
      });
      const copySelection = async (text: string) => {
        await page.getByRole('button', { name: 'Copy selected text' }).click();
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);
      };
      await copySelection('Readable');

      const input = remote.getByRole('textbox', { name: 'Draft' });
      const { x, y, height } = (await input.boundingBox())!;
      await touch('touchStart', x + 35, y + height / 2);
      await expect
        .poll(() => input.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]))
        .toEqual([0, 8]);
      await touch('touchEnd');
      await copySelection('Editable');

      const shadow = (await remote.getByText('Shadow text').boundingBox())!;
      await touch('touchStart', shadow.x + 60, shadow.y + shadow.height / 2);
      await expect.poll(() => remote.evaluate(() => String(getSelection()))).toBe('Shadow');
      await touch('touchEnd');
      await copySelection('Shadow');

      await remote.evaluate(() => getSelection()?.removeAllRanges());
      const custom = (await remote.locator('#custom').boundingBox())!;
      await touch('touchStart', custom.x + 60, custom.y + custom.height / 2);
      await expect.poll(() => actions.at(-1)).toMatchObject({ type: 'touch', phase: 'start' });
      // Allow the complete hold interval to elapse on a site that consumes touchstart.
      await remote.evaluate(() => new Promise((resolve) => setTimeout(resolve, 650)));
      expect(await remote.evaluate(() => String(getSelection()))).toBe('');
      await touch('touchCancel');

      const amount = remote.getByRole('textbox', { name: 'Amount' });
      const changingField = (await amount.boundingBox())!;
      await touch('touchStart', changingField.x + 35, changingField.y + changingField.height / 2);
      await expect(remote.getByRole('spinbutton', { name: 'Amount' })).toHaveValue('17');
      await touch('touchEnd');
      expect(pageErrors).toEqual([]);

      await touch('touchStart', 60, 23);
      await touch('touchCancel');
      await expect.poll(() => actions.at(-1)).toMatchObject({ type: 'touch', phase: 'cancel' });
      await remote.evaluate(() => new Promise((resolve) => setTimeout(resolve, 650)));
      expect(await remote.evaluate(() => String(getSelection()))).toBe('');
      await expect(remote.locator('#article')).not.toHaveAttribute('data-clicked');

      await touch('touchStart', 60, 23);
      await touch('touchEnd');
      await expect(remote.locator('#article')).toHaveAttribute('data-clicked', 'true');
      await touch('touchStart', 430, 440);
      await touch('touchMove', 430, 190);
      await touch('touchEnd');
      await expect.poll(() => remote.evaluate(() => scrollY)).toBeGreaterThan(100);
      await session.detach();
    } finally {
      await launched.close();
    }
    expect(errors).toEqual([]);
  } finally {
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test('Browser releases the original remote key after modifier changes', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setContent('<textarea></textarea>');
    await remote.locator('textarea').focus();
    const actions = await attach(page, remote, fixture.url);
    await page.locator('[data-node-browser-input]').focus();
    await page.keyboard.down('Control');
    await page.keyboard.down('Shift');
    await page.keyboard.down('KeyY');
    await page.keyboard.up('Shift');
    await page.keyboard.up('KeyY');
    await page.keyboard.up('Control');
    await expect
      .poll(() => actions.filter((action) => action.type === 'key'))
      .toEqual([
        { type: 'key', edge: 'down', key: 'Control', viewVersion: 1 },
        { type: 'key', edge: 'down', key: 'Shift', viewVersion: 1 },
        { type: 'key', edge: 'down', key: 'Y', viewVersion: 1 },
        { type: 'key', edge: 'up', key: 'Shift', viewVersion: 1 },
        { type: 'key', edge: 'up', key: 'Y', viewVersion: 1 },
        { type: 'key', edge: 'up', key: 'Control', viewVersion: 1 }
      ]);
    await page.keyboard.type('y');
    await expect(remote.locator('textarea')).toHaveValue('y');
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser copies and pastes text by keyboard without forwarding C or V to the remote page', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setContent('<textarea>网页选区</textarea>');
    await remote.locator('textarea').evaluate((field: HTMLTextAreaElement) => {
      field.focus();
      field.select();
    });
    const actions = await attach(page, remote, fixture.url);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(fixture.url).origin
    });
    const hit = await canvasPoint(page, 30, 20);
    await page.mouse.click(hit.clientX, hit.clientY);
    // The remote click in a real attachment also focuses a field; select the
    // full fixture value before testing the explicit copy action.
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+c');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('网页选区');
    await page.locator('[data-node-browser-input]').focus();
    await page.evaluate(() => navigator.clipboard.writeText('本机粘贴'));
    await page.keyboard.press('Control+v');
    await expect(remote.locator('textarea')).toHaveValue('本机粘贴');
    expect(actions.filter((action) => action.type === 'text')).toEqual([
      { type: 'text', viewVersion: 1, text: '本机粘贴' }
    ]);
    expect(
      actions.filter((action) => action.type === 'key' && /^[cv]$/iu.test(action.key))
    ).toEqual([]);
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser flushes the latest drag position before requesting the copied selection', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setContent('<textarea>drag selection</textarea>');
    const atCopy: BrowserPageInput[] = [];
    await attach(page, remote, fixture.url, (action) => {
      if (action) atCopy.push(action);
    });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(fixture.url).origin
    });
    const start = await canvasPoint(page, 20, 18);
    const first = await canvasPoint(page, 35, 18);
    const last = await canvasPoint(page, 105, 18);
    const canvas = page.locator('canvas');
    await canvas.evaluate((element) => {
      element.addEventListener(
        'pointerdown',
        (event) => {
          element.dataset.testPointer = String((event as PointerEvent).pointerId);
        },
        { once: true }
      );
    });
    await page.mouse.move(start.clientX, start.clientY);
    await page.mouse.down();
    await canvas.evaluate(
      (element, { first, last }) => {
        for (const point of [first, last]) {
          element.dispatchEvent(
            new PointerEvent('pointermove', {
              ...point,
              pointerId: Number(element.dataset.testPointer),
              pointerType: 'mouse',
              buttons: 1
            })
          );
        }
        // Keep both moves and the copy request in the same animation frame.
        document.activeElement?.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'c',
            code: 'KeyC',
            ctrlKey: true,
            bubbles: true,
            cancelable: true
          })
        );
      },
      { first, last }
    );
    await expect.poll(() => atCopy.length).toBe(1);
    expect(atCopy[0]).toMatchObject({ type: 'move', x: 105 });
    await page.mouse.up();
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser toolbar pastes only into the current remote view', async ({ page, context }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setContent('<input aria-label="Remote field">');
    const actions = await attach(page, remote, fixture.url);
    await remote.getByRole('textbox').focus();
    const paste = page.getByRole('button', { name: 'Paste plain text', exact: true });
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'readText', {
        configurable: true,
        value: async () => 'From the toolbar'
      });
    });
    await paste.click();
    await expect(remote.getByRole('textbox')).toHaveValue('From the toolbar');
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'readText', {
        configurable: true,
        value: async () => {
          throw new DOMException('Denied', 'NotAllowedError');
        }
      });
    });
    await paste.click();
    await expect(
      page.getByText('Could not paste. Focus the field and use your paste shortcut.')
    ).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'readText', {
        configurable: true,
        value: () =>
          new Promise<string>((resolve) => {
            document.addEventListener('fixture-finish-toolbar-paste', () => resolve('Stale text'), {
              once: true
            });
            document.documentElement.dataset.pastePending = 'true';
          })
      });
    });
    await paste.click();
    await expect(page.locator('html')).toHaveAttribute('data-paste-pending', 'true');
    await page.evaluate(() => {
      document.dispatchEvent(new Event('fixture-view-change'));
      document.dispatchEvent(new Event('fixture-finish-toolbar-paste'));
    });
    await paste.press('Tab');
    expect(actions.filter((action) => action.type === 'text')).toEqual([
      { type: 'text', text: 'From the toolbar', viewVersion: 1 }
    ]);
    await page.evaluate(() => {
      document.dispatchEvent(new Event('fixture-snapshot-ahead'));
      delete document.documentElement.dataset.pastePending;
    });
    await paste.click();
    await expect(page.locator('html')).not.toHaveAttribute('data-paste-pending', 'true');
  } finally {
    await remote.close();
    await fixture.close();
  }
});
for (const [locale, width, title, viewport, raster, codec, preference] of [
  [
    'en-US',
    390,
    'Browser streaming performance',
    'CSS viewport',
    'Decoded resolution',
    'Codec',
    'Picture quality preference'
  ],
  ['zh-CN', 960, '浏览器投屏性能', '网页 CSS 视口', '解码分辨率', '编码', '画质偏好']
] as const) {
  test(`Browser performance shows distinct raster sizes and compact quality controls (${locale})`, async ({
    page
  }, testInfo) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
    try {
      await page.setViewportSize({ width, height: 700 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(`${fixture.url}browser-input.html?locale=${locale}`);
      if (locale === 'zh-CN') {
        await page.evaluate(() => {
          document.documentElement.dataset.theme = 'dark';
        });
      }
      await page.getByRole('button', { name: title }).click();
      const panel = page.getByRole('region', { name: title });
      const value = (label: string) => panel.getByText(label, { exact: true }).locator('+ dd');
      await expect(value(viewport)).toHaveText('800 × 600');
      await expect(value(raster)).toHaveText('800 × 600');
      await page.evaluate(() => document.dispatchEvent(new Event('fixture-raster-change')));
      await expect(value(raster)).toHaveText('640 × 480');
      await expect(value(viewport)).toHaveText('800 × 600');
      const facts = (await panel.locator('dl').boundingBox())!;
      const select = (await panel.getByRole('combobox', { name: preference }).boundingBox())!;
      const hint = (await panel.locator('p').boundingBox())!;
      const rootFontSize = await page.evaluate(() =>
        parseFloat(getComputedStyle(document.documentElement).fontSize)
      );
      const gap = select.y - (facts.y + facts.height);
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThanOrEqual(rootFontSize * 0.375);
      expect(hint.y - (select.y + select.height)).toBeCloseTo(gap, 1);
      await expect(panel.getByText(codec, { exact: true })).toHaveCount(0);
      await panel.screenshot({ path: testInfo.outputPath('browser-performance.png') });
    } finally {
      await fixture.close();
    }
  });
}
test('Browser bookmarks follow a remote browser across devices and open in the current tab', async ({
  page,
  browser
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  const db = new NodeDatabase(':memory:', 'fixture');
  const other = await browser.newPage();
  const stores = new Map<string, BrowserBookmarks>();
  const detach = new Map<Page, () => void>();
  try {
    for (const client of [page, other])
      await client.exposeBinding(
        'fixtureBookmarks',
        ({ page: sender }, message: BrowserAttachmentMessage) => {
          const query = new URL(sender.url()).searchParams;
          const scope = {
            userId: Number(query.get('account') ?? 1),
            workspaceId: query.get('workspace') ?? 'default'
          };
          const key = JSON.stringify(scope);
          let store = stores.get(key);
          if (!store) {
            store = new BrowserBookmarks(db.raw, scope);
            stores.set(key, store);
          }
          if (message.type === 'bookmarks.observe') {
            detach.get(sender)?.();
            detach.set(
              sender,
              store.observe((items) => {
                void sender
                  .evaluate((detail) => {
                    document.dispatchEvent(new CustomEvent('fixture-bookmarks', { detail }));
                  }, items)
                  .catch(() => {});
              })
            );
          } else if (message.type === 'bookmark.add') store.add(message.url, 'Example page');
          else if (message.type === 'bookmark.remove') store.remove(message.id);
        }
      );
    const url = `${fixture.url}browser-input.html?blank-tab&bookmarks`;
    await page.goto(url);
    const bar = page.getByRole('navigation', { name: 'Bookmarks' });
    const add = page.getByRole('button', { name: 'Bookmark this page' });
    await page.getByRole('combobox', { name: 'Address', exact: true }).fill('other.test');
    await add.click();
    await expect(bar.getByRole('button', { name: 'Example page', exact: true })).toBeVisible();
    await page.setViewportSize({ width: 275, height: 550 });
    const address = page.getByRole('combobox', { name: 'Address', exact: true });
    expect((await address.boundingBox())!.width).toBeGreaterThan(100);

    await other.goto(url);
    await expect(other.getByRole('navigation', { name: 'Bookmarks' })).toBeVisible();
    await page.goto(`${url}&workspace=another`);
    await expect(add).toBeEnabled();
    await expect(bar).toHaveCount(0);
    await page.goto(`${url}&account=2`);
    await expect(add).toBeEnabled();
    await expect(bar).toHaveCount(0);
    await page.goto(url);
    await page.getByRole('tab', { name: 'Blank', exact: true }).click();
    await expect(add).toBeDisabled();
    const title = bar.getByRole('button', { name: 'Example page', exact: true });
    const row = bar.locator('.node-browser-bookmark');
    const background = () => row.evaluate((el) => getComputedStyle(el).backgroundColor);
    const idle = await background();
    await title.hover();
    const hovered = await background();
    expect(hovered).not.toBe(idle);
    await title.click();
    await page.mouse.move(250, 450);
    expect(await background()).toBe(idle);
    await expect(page.locator('body')).toHaveAttribute('data-navigated', 'https://example.test/');
    const remove = bar.getByRole('button', { name: 'Remove bookmark: Example page' });
    await remove.hover();
    expect(await background()).toBe(hovered);
    await remove.click();
    const dialog = page.getByRole('dialog', { name: 'Delete bookmark' });
    await expect(dialog).toContainText('Example page');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(remove).toBeVisible();
    await remove.click();
    await expect(dialog).toBeVisible();
    // A confirmation cannot authorize removal of a later bookmark for the same URL.
    await other.getByRole('button', { name: 'Remove this bookmark', exact: true }).click();
    await other.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(bar).toHaveCount(0);
    await other.getByRole('button', { name: 'Bookmark this page' }).click();
    await expect(dialog).toBeHidden();
    await expect(remove).toBeVisible();
    await remove.click();
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(bar).toHaveCount(0);
    await expect(other.getByRole('navigation', { name: 'Bookmarks' })).toHaveCount(0);
    detach.get(other)?.();
    await page.reload();
    await add.click();
    await page.getByRole('button', { name: 'Remove this bookmark', exact: true }).click();
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(bar).toHaveCount(0);
  } finally {
    await other.close();
    db.close();
    await fixture.close();
  }
});
