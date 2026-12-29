import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type {} from '../../packages/web-core/test/e2e/remote-desktop-controls-fakes.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let server: Awaited<ReturnType<typeof startCustomThemeFixture>>;
let realServer: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  const replacement = resolve(
    import.meta.dirname,
    '../../packages/web-core/test/e2e/remote-desktop-controls-fakes.ts'
  );
  server = await startCustomThemeFixture('test/e2e/support/remote-desktop-controls.html', {
    aliases: [
      { find: '@novnc/novnc', replacement },
      { find: '../../service/standalone-remote-desktop-service.js', replacement }
    ]
  });
  realServer = await startCustomThemeFixture('test/e2e/support/remote-desktop-controls.html', {
    aliases: [{ find: '../../service/standalone-remote-desktop-service.js', replacement }]
  });
});
test.afterAll(async () => {
  await server?.close();
  await realServer?.close();
});

test('switches a selected capture back to VIEW through the display selector', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.goto(`${server.url}remote-desktop-controls.html?displaySelection`);
  await expect.poll(() => page.evaluate(() => window.desktopControls?.modes)).toEqual(['CONTROL']);
  await page.evaluate(() => window.desktopControls.paint());
  await expect(page.getByTestId('desktop-control')).toBeEnabled();
  await page.getByTestId('desktop-control').click();
  await expect.poll(() => page.evaluate(() => window.desktopControls.modes)).toEqual(['CONTROL']);
  await page.evaluate(() => window.desktopControls.paint());
  await page.getByTestId('desktop-screen').click();
  await expect(page.getByRole('option')).toHaveCount(2);
  await page.getByRole('option', { name: 'Display2', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.desktopControls.displays))
    .toEqual(['screen', 'secondary']);
  await expect
    .poll(() => page.evaluate(() => window.desktopControls.modes))
    .toEqual(['CONTROL', 'CONTROL']);
  await page.evaluate(() => window.desktopControls.paint());
  await expect(page.getByTestId('desktop-control-prompt')).toBeVisible();
  await expect(page.getByTestId('desktop-view')).toHaveCount(0);
});

for (const locale of ['en-US', 'zh-CN']) {
  test(`Remote desktop selectors stay compact on desktop and share one row across viewport sizes: ${locale}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await page.goto(`${server.url}remote-desktop-controls.html?path=relay`);
    const quality = page.getByTestId('desktop-quality');
    const screen = page.getByTestId('desktop-screen');
    await expect(screen).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.desktopControls.modes.length)).toBe(1);
    await page.evaluate(() => window.desktopControls.paint());
    await expect(page.getByTestId('desktop-control')).toBeEnabled();
    const fields = page.locator('.remote-screen-select');
    const qualityField = fields.filter({ has: quality });
    const displayField = fields.filter({ has: screen });
    for (const viewport of [
      { width: 320, height: 640 },
      { width: 390, height: 844 },
      { width: 667, height: 375 },
      { width: 1024, height: 768 },
      { width: 1920, height: 1080 },
      { width: 3840, height: 2160 }
    ]) {
      await page.setViewportSize(viewport);
      const a = (await qualityField.boundingBox())!;
      const b = (await displayField.boundingBox())!;
      expect(a.y).toBeCloseTo(b.y, 1);
      expect(a.x + a.width).toBeLessThan(b.x);
      expect(b.x + b.width).toBeLessThanOrEqual(viewport.width);
      const control = (await page.getByTestId('desktop-control').boundingBox())!;
      if (viewport.width >= 667) expect(control.y).toBeCloseTo(a.y, 1);
      if (viewport.width >= 1024) {
        expect(b.x + b.width - a.x).toBeLessThanOrEqual(320);
        expect(control.x - b.x - b.width).toBeCloseTo(8, 1);
      }
      const paste = (await page.getByTestId('desktop-paste').boundingBox())!;
      expect(control.y).toBeCloseTo(paste.y, 1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    }
    await page.getByTestId('desktop-control').click();
    const keyboard = page.getByTestId('desktop-keyboard');
    await expect(keyboard).toBeVisible();
    for (const width of [320, 390, 768, 900, 1024, 1920]) {
      await page.setViewportSize({ width, height: 640 });
      const view = (await page.getByTestId('desktop-view').boundingBox())!;
      const keys = (await keyboard.boundingBox())!;
      const paste = (await page.getByTestId('desktop-paste').boundingBox())!;
      if (width >= 768) {
        const display = (await displayField.boundingBox())!;
        expect(display.y).toBeCloseTo(view.y, 1);
        expect(view.x - display.x - display.width).toBeCloseTo(8, 1);
      }
      expect(keys.y).toBeCloseTo(view.y, 1);
      expect(paste.y).toBeCloseTo(view.y, 1);
      expect(paste.x + paste.width).toBeLessThanOrEqual(width);
      expect(paste.height).toBe(view.height);
    }
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 }
]) {
  test(`view-only control prompt is centered, bordered, and explicit at ${viewport.width}px`, async ({
    page
  }) => {
    await page.setViewportSize(viewport);
    await page.clock.install({ time: new Date('2026-11-12T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-11-12T00:00:01Z'));
    await page.addInitScript((mobile) => {
      localStorage.setItem('mar.locale.v2', mobile ? 'zh-CN' : 'en-US');
      localStorage.setItem('mar.theme', mobile ? 'dark' : 'daylight');
    }, viewport.width === 390);
    await page.goto(`${server.url}remote-desktop-controls.html?path=relay`);
    await expect
      .poll(() => page.evaluate(() => window.desktopControls?.modes))
      .toEqual(['CONTROL']);
    const prompt = page.getByTestId('desktop-control-prompt');
    await expect(prompt).toBeHidden();
    const line = page.locator('.remote-desktop-status-line');
    const spinner = line.locator('[data-mar-icon="loading-action"]');
    await expect(spinner).toBeVisible();
    await expect(page.getByTestId('desktop-statistics')).toBeHidden();
    const loading = (await line.boundingBox())!;
    const foreground = await line.evaluate((element) => getComputedStyle(element).color);
    const icon = (await spinner.boundingBox())!;
    const text = (await line.locator('span').last().boundingBox())!;
    expect(icon.y + icon.height / 2).toBeCloseTo(text.y + text.height / 2, 0);
    await page.evaluate(() => window.desktopControls.paint());
    await expect(prompt).toBeVisible();
    const mode = page.locator('.remote-desktop-title').getByRole('status');
    await expect(mode).toHaveText(viewport.width === 390 ? '仅查看' : 'View only');
    await expect(page.locator('.remote-desktop-title')).not.toContainText('node-a-internal-id');
    await expect(page.getByTestId('desktop-node-name')).toHaveText('Fixture Node');
    const buttonStyle = (element: HTMLElement) => {
      const style = getComputedStyle(element);
      return [style.height, style.fontSize, style.borderColor];
    };
    await expect(async () => {
      expect(await prompt.evaluate(buttonStyle)).toEqual(
        await page.getByTestId('desktop-control').evaluate(buttonStyle)
      );
    }).toPass({ timeout: 5000 });
    const stage = await page.locator('.remote-desktop-stage').boundingBox();
    const button = await prompt.boundingBox();
    expect(loading.x + loading.width / 2).toBeCloseTo(button!.x + button!.width / 2, 0);
    expect(loading.y + loading.height / 2).toBeCloseTo(button!.y + button!.height / 2, 0);
    expect(loading.height).toBeCloseTo(button!.height, 0);
    const alpha = await prompt.evaluate((element) => {
      const context = document.createElement('canvas').getContext('2d')!;
      context.fillStyle = getComputedStyle(element).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data[3]!;
    });
    expect(alpha).toBeGreaterThan(0);
    expect(alpha).toBeLessThan(255);
    await expect(prompt).toHaveCSS('opacity', '1');
    await expect(prompt).toHaveCSS('color', foreground);
    expect(Math.abs(button!.x + button!.width / 2 - stage!.x - stage!.width / 2)).toBeLessThan(1);
    expect(Math.abs(button!.y + button!.height / 2 - stage!.y - stage!.height / 2)).toBeLessThan(1);
    expect(
      await prompt.evaluate((element) => parseFloat(getComputedStyle(element).borderTopWidth))
    ).toBeGreaterThan(0);
    expect(button!.x).toBeGreaterThanOrEqual(0);
    expect(button!.x + button!.width).toBeLessThanOrEqual(viewport.width);
    const statistics = page.getByTestId('desktop-statistics');
    await expect(statistics).not.toHaveAttribute('title');
    await expect(statistics).toContainText(/Server (中继|relay)/u);
    await expect(statistics).toContainText(
      viewport.width === 390 ? '往返延迟:' : 'Round-trip latency:'
    );
    await expect(statistics).toContainText('FPS');
    await expect(statistics).toContainText(' -');
    await expect(statistics).not.toContainText('—');
    const screen = page.getByTestId('desktop-screen');
    const quality = page.getByTestId('desktop-quality');
    const compactHeight = viewport.width < 768 ? '32px' : '26px';
    await expect(screen).toHaveCSS('height', compactHeight);
    await expect(quality).toHaveCSS('height', compactHeight);
    // Let click timestamps advance beyond the listeners attached during the paused mount.
    await page.clock.runFor(1);
    await screen.click();
    const screens = page.getByRole('listbox', {
      name: (await screen.getAttribute('aria-label'))!,
      exact: true
    });
    await expect(screens.getByRole('option')).toHaveCount(1);
    await expect(screens.getByRole('option')).toHaveText(
      viewport.width === 390 ? 'Display1（主屏）' : 'Display1 (primary)'
    );
    await screen.click();
    await expect(screens).toBeHidden();
    await page.clock.runFor(1000);
    await expect(statistics).toContainText('24 ms');
    expect((await prompt.boundingBox())!.y).toBeCloseTo(button!.y, 0);
    if (viewport.width === 1280) {
      await statistics.hover();
      await page.clock.runFor(600);
      await expect(page.getByRole('tooltip')).toContainText('Live connection statistics');
      await page.mouse.move(0, 0);
      await page.clock.runFor(300);
      await expect(page.getByRole('tooltip')).toBeHidden();
    }
    await page.screenshot({ path: test.info().outputPath('view-only.png') });
    await prompt.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => window.desktopControls.modes)).toEqual(['CONTROL']);
    await expect(prompt).toBeHidden();
    await page.evaluate(() => window.desktopControls.paint());
    await expect(page.getByTestId('desktop-keyboard')).toBeVisible();
    await expect(mode).toHaveText(viewport.width === 390 ? '控制中' : 'In control');
    await expect(prompt).toBeHidden();
  });
}

test('the stage stays centered when a direct connection replaces the pending path', async ({
  page
}) => {
  await page.setViewportSize({ width: 500, height: 640 });
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'zh-CN'));
  await page.goto(`${server.url}remote-desktop-controls.html?holdSelection`);
  await expect.poll(() => page.evaluate(() => window.desktopControls?.modes.length)).toBe(1);
  const line = page.locator('.remote-desktop-status-line');
  const pending = (await line.boundingBox())!;
  await page.evaluate(() => window.dispatchEvent(new Event('resume-selection')));
  await expect(page.getByTestId('desktop-statistics')).toContainText('直连');
  await page.evaluate(() => window.desktopControls.paint());
  const button = (await page.getByTestId('desktop-control-prompt').boundingBox())!;
  expect(button.y + button.height / 2).toBeCloseTo(pending.y + pending.height / 2, 0);
});

test('a viewing-only Node never offers a control prompt', async ({ page }) => {
  await page.goto(`${server.url}remote-desktop-controls.html?viewOnly`);
  await expect.poll(() => page.evaluate(() => window.desktopControls?.modes)).toEqual(['VIEW']);
  await page.evaluate(() => window.desktopControls.paint());
  await expect(page.getByTestId('desktop-control-prompt')).toBeHidden();
  await expect(page.getByTestId('desktop-control')).toBeDisabled();
  const statistics = page.getByTestId('desktop-statistics');
  await expect(statistics).toContainText(/直连|Direct/u);
  await expect(statistics).toContainText(/往返延迟|Round-trip latency/u);
  await expect(statistics).not.toContainText('Server');
});

test('real noVNC leaves the local mouse free in VIEW and accepts input only after Control desktop', async ({
  page
}) => {
  await page.goto(`${realServer.url}remote-desktop-controls.html?realRfb`);
  await page.waitForFunction(() => window.desktopControls?.rfbReady);
  await page.evaluate(() => window.desktopControls.paint());
  const prompt = page.getByTestId('desktop-control-prompt');
  await expect(prompt).toBeVisible();
  const canvas = page.locator('.remote-desktop-target canvas');
  const original = (await canvas.elementHandle())!;
  const box = (await canvas.boundingBox())!;
  const point = { x: box.x + 10, y: box.y + 10 };
  const hit = () =>
    page.evaluate(({ x, y }) => {
      const element = document.elementFromPoint(x, y)!;
      return { tag: element.tagName, cursor: getComputedStyle(element).cursor };
    }, point);
  expect((await hit()).tag).not.toBe('CANVAS');
  expect((await hit()).cursor).not.toBe('none');
  await page.mouse.click(point.x, point.y);
  await expect.poll(() => page.evaluate(() => window.desktopControls.pointerMasks)).toEqual([]);
  await prompt.hover();
  await expect.poll(() => prompt.evaluate((element) => element.matches(':hover'))).toBe(true);
  await prompt.click();
  await expect.poll(() => page.evaluate(() => window.desktopControls.modes)).toEqual(['CONTROL']);
  await expect.poll(() => page.evaluate(() => window.desktopControls.rfbReady)).toBe(true);
  await expect(prompt).toBeHidden();
  await expect.poll(async () => (await hit()).tag).toBe('CANVAS');
  await page.mouse.click(point.x, point.y);
  await expect
    .poll(() => page.evaluate(() => window.desktopControls.pointerMasks.slice(-2)))
    .toEqual([1, 0]);
  await page.keyboard.down('a');
  await page.mouse.down();
  await expect.poll(() => page.evaluate(() => window.desktopControls.pointerMasks.at(-1))).toBe(1);
  // Click without releasing the held pointer/key first, exercising the actual viewOnly setter.
  await page.getByTestId('desktop-view').evaluate((button: HTMLButtonElement) => button.click());
  await expect(prompt).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.desktopControls.keyEvents))
    .toEqual([
      [1, 97],
      [0, 97]
    ]);
  await expect
    .poll(() => page.evaluate(() => window.desktopControls.pointerMasks.slice(-2)))
    .toEqual([1, 0]);
  await page.keyboard.up('a');
  await page.mouse.up();
  await prompt.click();
  await expect(prompt).toBeHidden();
  await expect(page.locator('.remote-desktop-overlay')).toHaveCount(0);
  expect(await original.evaluate((element) => element.isConnected)).toBe(true);
  expect(await page.evaluate(() => window.desktopControls.modes)).toEqual(['CONTROL']);
  await page.mouse.click(point.x, point.y);
  await expect
    .poll(() => page.evaluate(() => window.desktopControls.pointerMasks.slice(-2)))
    .toEqual([1, 0]);
});

test('remote keyboard sends complete shortcuts and clears unsent modifiers on control loss', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.goto(`${realServer.url}remote-desktop-controls.html?realRfb`);
  await page.waitForFunction(() => window.desktopControls?.rfbReady);
  await page.evaluate(() => window.desktopControls.paint());
  const keyboard = page.getByTestId('desktop-keyboard');
  const events = () => page.evaluate(() => window.desktopControls.keyEvents);
  await expect(keyboard).toHaveCount(0);
  await page.getByTestId('desktop-control').click();
  await expect(page.getByTestId('desktop-passthrough')).toHaveCount(0);
  await keyboard.click();
  const ctrl = page.getByRole('button', { name: 'Ctrl', exact: true });
  await expect(ctrl).toHaveCount(0);
  await page.getByTestId('desktop-custom').click();
  await ctrl.click();
  await page.getByRole('button', { name: 'Shift', exact: true }).click();
  expect(await events()).toEqual([]);
  await expect(page.getByTestId('desktop-send-key')).toHaveText('Send Ctrl+Shift+Esc');
  await page.getByTestId('desktop-send-key').press('Enter');
  const first = [
    [1, 0xffe3],
    [1, 0xffe1],
    [1, 0xff1b],
    [0, 0xff1b],
    [0, 0xffe1],
    [0, 0xffe3]
  ];
  await expect.poll(events).toEqual(first);
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false');
  await page.getByTestId('desktop-main-key').click();
  await page.getByRole('option', { name: 'F4', exact: true }).click();
  await page.getByRole('button', { name: 'Alt', exact: true }).click();
  await page.getByTestId('desktop-send-key').click();
  await expect.poll(events).toEqual([...first, [1, 0xffe9], [1, 0xffc1], [0, 0xffc1], [0, 0xffe9]]);
  await ctrl.click();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(keyboard).toHaveCount(0);
  await page.getByTestId('desktop-control').click();
  await keyboard.click();
  await page.getByTestId('desktop-custom').click();
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test('touch keyboard previews Ctrl+Alt+Delete without sending the draft or modifying Enter', async ({
  browser
}) => {
  const page = await browser.newPage({
    hasTouch: true,
    viewport: { width: 375, height: 700 },
    colorScheme: 'dark'
  });
  try {
    await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'zh-CN'));
    await page.goto(`${realServer.url}remote-desktop-controls.html?realRfb`);
    await page.waitForFunction(() => window.desktopControls?.rfbReady);
    await page.evaluate(() => window.desktopControls.paint());
    await page.getByTestId('desktop-control').tap();
    await page.getByTestId('desktop-keyboard').tap();
    await page.getByTestId('desktop-custom').tap();
    await page.getByRole('button', { name: 'Alt', exact: true }).tap();
    await page.getByRole('button', { name: 'Ctrl', exact: true }).tap();
    await page.getByTestId('desktop-main-key').tap();
    await page.getByRole('option', { name: 'Delete', exact: true }).tap();
    await page.getByTestId('desktop-enter').tap();
    const events = () => page.evaluate(() => window.desktopControls.keyEvents);
    const enter = [
      [1, 0xff0d],
      [0, 0xff0d]
    ];
    await expect.poll(events).toEqual(enter);
    await page.getByRole('button', { name: '发送 Ctrl+Alt+Delete', exact: true }).tap();
    await expect
      .poll(events)
      .toEqual([
        ...enter,
        [1, 0xffe3],
        [1, 0xffe9],
        [1, 0xffff],
        [0, 0xffff],
        [0, 0xffe9],
        [0, 0xffe3]
      ]);
  } finally {
    await page.close();
  }
});

for (const [backend, presets] of Object.entries({
  ULTRAVNC: {
    'Alt+Tab': [0xffe9, 0xff09],
    'Ctrl+Shift+Esc': [0xffe3, 0xffe1, 0xff1b],
    Win: [0xffeb],
    'Win+R': [0xffeb, 114],
    'Win+D': [0xffeb, 100]
  },
  TIGERVNC_X0: { 'Alt+Tab': [0xffe9, 0xff09], Super: [0xffeb], 'Alt+F2': [0xffe9, 0xffbf] },
  MACVNC: {
    '⌘+Tab': [0xffeb, 0xff09],
    '⌘+Option+Esc': [0xffeb, 0xff7e, 0xff1b],
    '⌘+Space': [0xffeb, 32]
  }
}))
  test(`special keys match the remote ${backend} desktop`, async ({ page }) => {
    await page.goto(`${realServer.url}remote-desktop-controls.html?realRfb&backend=${backend}`);
    await page.waitForFunction(() => window.desktopControls?.rfbReady);
    await page.evaluate(() => window.desktopControls.paint());
    await page.getByTestId('desktop-control').click();
    await page.getByTestId('desktop-keyboard').click();
    const buttons = page.getByTestId('desktop-preset');
    await expect(buttons).toHaveText(Object.keys(presets), { timeout: 2500 });
    const custom = page.getByTestId('desktop-custom');
    await custom.click();
    const shift = page.getByRole('button', { name: 'Shift', exact: true });
    await shift.click();
    await page.getByTestId('desktop-main-key').click();
    await page.getByRole('option', { name: 'F5', exact: true }).click();
    const expected: number[][] = [];
    for (const [i, keys] of Object.values(presets).entries()) {
      await buttons.nth(i).click();
      expected.push(
        ...keys.map((k) => [1, k]),
        ...keys
          .slice()
          .reverse()
          .map((k) => [0, k])
      );
      await expect
        .poll(() => page.evaluate(() => window.desktopControls.keyEvents))
        .toEqual(expected);
    }
    await expect(shift).toHaveAttribute('aria-pressed', 'true');
    await custom.click();
    await expect(page.getByTestId('desktop-send-key')).toHaveCount(0);
    await custom.click();
    await expect(shift).toHaveAttribute('aria-pressed', 'false');
    await page.getByTestId('desktop-send-key').click();
    await expect
      .poll(() => page.evaluate(() => window.desktopControls.keyEvents))
      .toEqual([...expected, [1, 0xff1b], [0, 0xff1b]]);
  });

test('custom MACVNC Option sends Mode_switch without Command', async ({ page }) => {
  await page.goto(`${realServer.url}remote-desktop-controls.html?realRfb&backend=MACVNC`);
  await page.waitForFunction(() => window.desktopControls?.rfbReady);
  await page.evaluate(() => window.desktopControls.paint());
  await page.getByTestId('desktop-control').click();
  await page.getByTestId('desktop-keyboard').click();
  await page.getByTestId('desktop-custom').click();
  const option = page.getByRole('button', { name: 'Option', exact: true });
  await option.click();
  await page.getByTestId('desktop-send-key').click();
  await expect
    .poll(() => page.evaluate(() => window.desktopControls.keyEvents))
    .toEqual([
      [1, 0xff7e],
      [1, 0xff1b],
      [0, 0xff1b],
      [0, 0xff7e]
    ]);
  await expect(option).toHaveAttribute('aria-pressed', 'false');
});

test('moving focus off the remote canvas releases modifiers and preserves control', async ({
  page
}) => {
  await page.goto(`${realServer.url}remote-desktop-controls.html?realRfb`);
  await page.waitForFunction(() => window.desktopControls?.rfbReady);
  await page.evaluate(() => window.desktopControls.paint());
  await page.getByTestId('desktop-control').click();
  const canvas = page.locator('canvas');
  await canvas.click();
  await page.keyboard.down('Control');
  await page.getByTestId('desktop-keyboard').focus();
  await page.keyboard.up('Control');
  await canvas.click();
  await page.keyboard.press('r');
  await expect
    .poll(() => page.evaluate(() => window.desktopControls.keyEvents))
    .toEqual([
      [1, 0xffe3],
      [0, 0xffe3],
      [1, 114],
      [0, 114]
    ]);
});
