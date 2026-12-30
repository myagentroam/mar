import { test, installOfficialApp } from './support/mini-apps-fixture.js';
import { expect } from '@playwright/test';
import type { MiniAppFrame } from './support/mini-app-runtime.js';

test('Official Notes restores edits, persists widget size and syncs with a mobile tab', async ({
  page,
  owner
}) => {
  const notebook = process.env['MAR_TEST_MINI_APP_NOTEBOOK'];
  test.skip(!notebook, 'Supply the official Notes ZIP with MAR_TEST_MINI_APP_NOTEBOOK');
  const { notes, dialog, launcher, openNotebook } = await installOfficialApp(
    page,
    owner.origin,
    notebook!,
    'Notes'
  );
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    document.addEventListener('transitionrun', (event) => {
      if (event.propertyName !== 'opacity' || !(event.target instanceof HTMLElement)) return;
      if (event.target.matches('.mini-app-widget')) document.body.dataset.widgetMotion = 'enter';
      if (
        event.target.matches('[popover][inert]:has(.mini-app-widget iframe[inert]:not([hidden]))')
      )
        document.body.dataset.widgetMotion = 'exit';
    });
  });
  await openNotebook();
  const notebookFrame = page.frameLocator('.mini-app-widget iframe');
  const body = notebookFrame.locator('#body');
  const widgetEntry = () => page.locator('.mini-app-widget iframe').getAttribute('src');
  await expect(body).toBeEditable();
  await expect(body).toBeFocused();
  const firstEntry = await widgetEntry();
  expect(firstEntry).toMatch(/^\/api\/experimental\/app-resources\/[\w-]+\/index\.html$/);
  await expect(page.locator('body')).toHaveAttribute('data-widget-motion', 'enter');
  await expect(notebookFrame.getByText('速记', { exact: true })).toHaveCount(1);
  await expect(body).toHaveAccessibleName('速记');
  await expect(launcher).toHaveAttribute('aria-expanded', 'false');
  await expect(notebookFrame.locator('#more')).toBeHidden();
  await expect(notebookFrame.locator('footer span')).toHaveText('0/10000');
  await expect(notebookFrame.getByRole('menu')).toBeHidden();
  const selected = notebookFrame.getByRole('tab', { selected: true });
  const theme = await page.evaluate(() => {
    const sample = document.createElement('span');
    sample.style.backgroundColor = 'var(--mar-fill-selection)';
    sample.style.color = 'var(--mar-text-primary)';
    sample.style.borderColor = 'var(--mar-conversation-activity-fg)';
    document.body.append(sample);
    const { backgroundColor, color, borderTopColor } = getComputedStyle(sample);
    sample.remove();
    return { selection: backgroundColor, text: color, activeBorder: borderTopColor };
  });
  await expect(selected.locator('..')).toHaveCSS('background-color', theme.selection);
  await expect(selected).toHaveCSS('color', theme.text);
  await expect(selected.locator('..')).toHaveCSS('box-shadow', 'none');
  await selected.focus();
  const idleBorder = await body.evaluate((el) => getComputedStyle(el).borderTopColor);
  expect(idleBorder).not.toBe(theme.activeBorder);
  await body.click();
  await expect(body).toHaveCSS('border-top-color', theme.activeBorder);
  await selected.focus();
  await expect(body).toHaveCSS('border-top-color', idleBorder);
  const toolbar = page.locator('.mini-app-widget header');
  const colors = await toolbar
    .locator('button,a')
    .evaluateAll((items) => items.map((item) => getComputedStyle(item).color));
  expect(colors).toHaveLength(2);
  expect(new Set(colors).size).toBe(1);
  const grip = toolbar.getByRole('group', { name: '调整小窗大小' });
  const width = async () =>
    Math.round((await page.locator('.mini-app-widget').boundingBox())!.width);
  const initialWidth = await width();
  await grip.press('ArrowRight');
  await expect.poll(width).toBe(initialWidth + 16);
  const widget = page.locator('.mini-app-widget');
  const closeBox = (await widget.getByRole('button', { name: '关闭' }).boundingBox())!;
  expect(closeBox.x + closeBox.width).toBeLessThanOrEqual(
    (await widget.locator('.resize-top').boundingBox())!.x
  );
  for (const [corner, dy] of [
    ['bottom', 36],
    ['top', 24]
  ] as const) {
    const before = (await widget.boundingBox())!;
    const zone = widget.locator('.resize-' + corner);
    await expect(zone).toHaveCSS('cursor', corner === 'top' ? 'nesw-resize' : 'nwse-resize');
    expect(await zone.evaluate((el) => getComputedStyle(el, '::after').content)).toBe('none');
    const handle = (await zone.boundingBox())!;
    const x = handle.x + handle.width / 2,
      y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y + dy, { steps: 4 });
    await page.mouse.up();
    await expect.poll(width).toBe(before.width + 20);
    await expect
      .poll(async () => Math.round((await widget.boundingBox())!.height - before.height))
      .toBe(corner === 'top' ? -dy : dy);
    await expect
      .poll(async () => Math.round((await widget.boundingBox())!.y - before.y))
      .toBe(corner === 'top' ? dy : 0);
  }
  await body.fill('saved across close');
  await page.locator('.mini-app-widget').getByRole('button', { name: '关闭' }).click();
  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-widget-motion', 'exit');
  await openNotebook();
  await expect(body).toHaveValue('saved across close');
  await expect(body).toBeFocused();
  expect(await widgetEntry()).toBe(firstEntry);
  await expect(widget.getByRole('progressbar')).toHaveCount(0);
  // A fresh page discards the warm document. Exercise both cold admission paths.
  await page.reload();
  await expect(notes).toBeVisible();
  const cancelled = Promise.withResolvers<void>();
  await page.route(
    '**/api/experimental/apps/*/runtime',
    async (route) => {
      await cancelled.promise;
      await route.abort();
    },
    { times: 1 }
  );
  try {
    await openNotebook();
    await expect(widget.getByRole('progressbar')).toBeVisible();
    await widget.getByRole('button', { name: '关闭' }).click();
    await expect(page.locator('.mini-app-launcher')).toHaveCount(0);
    await expect(widget).toHaveCount(0);
  } finally {
    cancelled.resolve();
  }
  const gate = Promise.withResolvers<void>();
  await page.route(
    '**/api/experimental/apps/*/runtime',
    async (route) => {
      await gate.promise;
      await route.continue();
    },
    { times: 1 }
  );
  try {
    await openNotebook();
    await expect(widget.getByRole('progressbar')).toBeVisible();
    const ring = widget.getByRole('progressbar').locator('.mar-busy-indicator');
    await expect(ring).toBeVisible();
    expect(
      await ring.evaluate((el) =>
        el
          .getAnimations()
          .some((a) => a.playState === 'running' && a.effect?.getTiming().iterations === Infinity)
      )
    ).toBe(true);
    expect(await width()).toBe(initialWidth + 56);
  } finally {
    gate.resolve();
  }
  await expect.poll(width).toBe(initialWidth + 56);
  await expect(body).toHaveValue('saved across close');
  expect(await widgetEntry()).toBe(firstEntry);
  await expect(widget.getByRole('progressbar')).toHaveCount(0);
  await expect(notebookFrame.locator('footer span')).toHaveText('18/10000');
  await expect(notebookFrame.locator('output')).toHaveText('已同步');

  await expect(page.getByText('本次运行已结束，请从工作台重新打开。')).toHaveCount(0);
  await expect(page.getByText(/未确认小窗/)).toHaveCount(0);
  await notebookFrame.locator('#add').click();
  const source = dialog.getByText('便签', { exact: true });
  await expect(dialog.getByRole('textbox')).toBeVisible();
  await expect(source).toHaveCount(0);
  await dialog.getByRole('textbox').fill('second');
  await dialog.getByRole('button', { name: '确定', exact: true }).click();
  await expect(selected).toHaveText('second');
  await expect(selected.locator('..')).toHaveCSS('background-color', theme.selection);
  await expect(selected).toHaveCSS('color', theme.text);
  const scratchTab = notebookFrame.getByRole('tab', { name: '速记' });
  await expect(scratchTab.locator('..')).not.toHaveCSS('background-color', theme.selection);
  await body.fill('first draft');
  await expect(body).toHaveCSS('border-top-color', theme.activeBorder);
  await expect(notebookFrame.locator('output')).toHaveText('已同步');
  const more = notebookFrame.getByRole('button', { name: '更多操作' });
  const refresh = notebookFrame.locator('#refresh');
  await expect(refresh).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await refresh.hover();
  await expect(refresh).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const tabBox = (await selected.boundingBox())!;
  const selectedSurface = (await selected.locator('..').boundingBox())!;
  expect(selectedSurface.height).toBe(24);
  expect(tabBox.height).toBeGreaterThanOrEqual(24);
  const toolbarBox = (await notebookFrame.locator('header').boundingBox())!;
  expect(toolbarBox.height).toBe(29);
  let previousRight: number | undefined;
  for (const control of [more, notebookFrame.locator('#add'), refresh]) {
    const box = (await control.boundingBox())!;
    expect(box.width).toBe(box.height);
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(box.y + box.height / 2).toBeCloseTo(tabBox.y + tabBox.height / 2, 0);
    expect(toolbarBox.y + toolbarBox.height - 1 - box.y - box.height).toBeGreaterThanOrEqual(4);
    if (previousRight !== undefined) expect(box.x - previousRight).toBeCloseTo(4, 0);
    previousRight = box.x + box.width;
  }
  await more.press('ArrowDown');
  await expect(notebookFrame.locator('#rename')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await expect(notebookFrame.getByRole('menu')).toBeHidden();
  await more.click();
  await notebookFrame.getByRole('menuitem', { name: '重命名' }).click();
  await dialog.getByRole('textbox', { name: '重命名' }).fill('renamed');
  await dialog.getByRole('button', { name: '确定', exact: true }).click();
  await expect(notebookFrame.getByRole('tab', { selected: true })).toHaveText('renamed');
  await notebookFrame.locator('#add').click();
  await dialog.getByRole('textbox').fill('third');
  await dialog.getByRole('button', { name: '确定', exact: true }).click();
  await expect(notebookFrame.getByRole('tab', { selected: true })).toHaveText('third');
  await more.click();
  await notebookFrame.locator('#left').click();
  await expect(notebookFrame.getByRole('tab')).toHaveText(['速记', 'third', 'renamed']);
  await notebookFrame.getByRole('tab').last().click();
  await expect(body).toHaveValue('first draft');
  const phone = await page.context().newPage();
  try {
    await phone.setViewportSize({ width: 390, height: 844 });
    const releaseSdk = Promise.withResolvers<void>();
    const sdkScript = (url: URL) => url.pathname === '/mini-app-sdk.js';
    await phone.route(sdkScript, async (route) => {
      await releaseSdk.promise;
      await route.continue();
    });
    const waiting = phone.waitForRequest((req) => sdkScript(new URL(req.url())));
    try {
      await phone.goto((await page.locator('.mini-app-widget a').getAttribute('href'))!, {
        waitUntil: 'domcontentloaded'
      });
      await waiting;
      await expect(phone.locator('iframe')).toHaveCSS('visibility', 'hidden');
      await expect(phone.locator('html')).toHaveCSS('color-scheme', 'dark');
    } finally {
      releaseSdk.resolve();
    }
    await expect(phone.locator('iframe')).toBeVisible();
    const mobile = phone.frameLocator('iframe');
    await expect(mobile.locator('#body')).toBeFocused();
    await mobile.getByRole('tab', { name: 'renamed' }).click();
    await expect(phone.locator('.mini-app-page iframe')).toHaveCSS('height', '844px');
    await expect(phone.locator('.mini-app-page iframe')).toHaveCSS('width', '390px');
    await expect(mobile.locator('#body')).toHaveValue('first draft');
    await mobile.locator('#more').click();
    await mobile.locator('#rename').click();
    const sheet = mobile.getByRole('dialog');
    await sheet.getByRole('textbox').fill('cancelled by back');
    await phone.evaluate(() => window.history.back());
    await expect(sheet).not.toBeVisible();
    await expect(mobile.getByRole('tab', { selected: true })).toHaveText('renamed');
    await widget.getByRole('button', { name: '关闭' }).click();
    await expect(widget).toHaveCount(0);
    await mobile.locator('#body').fill('from mobile');
    await expect(mobile.locator('output')).toHaveText('已同步');
    await openNotebook();
    await expect(selected).toHaveText('renamed');
    await expect(body).toHaveValue('from mobile');
  } finally {
    await phone.close();
  }
  await more.click();
  await notebookFrame.locator('#remove').click();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(body).toHaveValue('saved across close');
  await expect(notebookFrame.locator('footer span')).toHaveText('18/10000');
  await expect.poll(width).toBe(initialWidth + 56);
  // The scratchpad and one ordinary note remain. Fill the other slots via the public SDK.
  await body.evaluate(async () => {
    const store = (window as MiniAppFrame).mar.app.store;
    for (let i = 0; i < 23; i++) {
      const key = 'notes/' + crypto.randomUUID();
      await store.set(
        key,
        { title: 'Note ' + i, body: '' },
        { ifRevision: (await store.get(key)).revision }
      );
    }
  });
  await expect(notebookFrame.getByRole('tab')).toHaveCount(25);
  await notebookFrame.locator('#add').click();
  await expect(dialog.getByText('便签已满，请先释放空间。')).toBeVisible();
  await expect(dialog.getByRole('textbox')).toHaveCount(0);
});
