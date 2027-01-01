import { test, installOfficialApp } from './support/mini-apps-fixture.js';
import { expect } from '@playwright/test';
import type { MiniAppFrame } from './support/mini-app-runtime.js';

test('Official Notes restores edits, persists widget size and syncs with a mobile tab', async ({
  page,
  owner,
  browserName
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
  const body = notebookFrame.locator('.ProseMirror');
  const widgetEntry = () => page.locator('.mini-app-widget iframe').getAttribute('src');
  await expect(body).toBeEditable();
  await expect(body).toBeFocused();
  const add = notebookFrame.locator('#add');
  const quick = notebookFrame.getByRole('tab', { name: '速记' }).locator('..');
  await add.hover();
  await expect(add).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const quickBox = (await quick.boundingBox())!;
  const addBox = (await add.boundingBox())!;
  expect(addBox.x - quickBox.x - quickBox.width).toBeCloseTo(4, 0);
  expect(addBox.height).toBe(quickBox.height);
  expect(addBox.width).toBe(addBox.height);
  expect(
    await add.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius))
  ).toBeGreaterThan(0);
  expect(addBox.y).toBeCloseTo(quickBox.y, 0);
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
    sample.style.borderColor = 'var(--mar-ui-input-border-focus)';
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
  await selected.hover();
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
  const mode = notebookFrame.locator('#mode');
  await expect(notebookFrame.getByRole('toolbar')).toHaveCount(0);
  const checkMode = async (editor: typeof body) => {
    const area = (await editor.boundingBox())!;
    const button = (await mode.boundingBox())!;
    expect(button.y - area.y).toBeCloseTo(6, 0);
    expect(area.x + area.width - button.x - button.width).toBeCloseTo(12, 0);
    expect(
      await editor.evaluate((el) => parseFloat(getComputedStyle(el).paddingInlineEnd))
    ).toBeGreaterThan(button.width + 12);
  };
  await checkMode(body);
  const source = notebookFrame.locator('#body');
  if (browserName === 'chromium') {
    const session = await page.context().newCDPSession(page);
    try {
      for (const editor of [body, source]) {
        await editor.click();
        await session.send('Input.imeSetComposition', {
          text: 'zhong',
          selectionStart: 5,
          selectionEnd: 5
        });
        await expect(add).toBeDisabled();
        await expect(mode).toBeDisabled();
        await session.send('Input.insertText', { text: '中' });
        await expect(mode).toBeEnabled();
        await mode.click();
        if (editor === body) await expect(source).toHaveValue('中');
        else await expect(body).toHaveText('中');
        await (editor === body ? source : body).fill('');
      }
    } finally {
      await session.detach();
    }
  }
  await mode.click();
  await expect(source).toBeFocused();
  await checkMode(source);
  await expect(source).toHaveCSS('border-top-color', theme.activeBorder);
  await source.evaluate((el) =>
    el.style.setProperty('--mar-ui-input-border-focus', 'rgb(90, 151, 114)')
  );
  await expect(source).toHaveCSS('border-top-color', 'rgb(90, 151, 114)');
  await expect(source).toHaveCSS('outline-color', 'rgb(90, 151, 114)');
  await source.evaluate((el) => el.style.removeProperty('--mar-ui-input-border-focus'));
  await expect(source).toBeFocused();
  await source.fill('## 周五例会\n\n**会前准备**\n\n- 汇总本周进展\n- 确认下周排期');
  await mode.click();
  await expect(body.locator('h2')).toHaveText('周五例会');
  await expect(body.locator('strong')).toHaveText('会前准备');
  const dir = process.env['MAR_NOTES_SHOTS'];
  if (dir) {
    await expect(notebookFrame.locator('output')).toHaveText('已同步');
    await add.hover();
    await widget.screenshot({ path: dir + '/visual.png', animations: 'disabled' });
  }
  await mode.click();
  await expect(source).toHaveValue('## 周五例会\n\n**会前准备**\n\n- 汇总本周进展\n- 确认下周排期');
  if (dir) await widget.screenshot({ path: dir + '/source.png', animations: 'disabled' });
  await source.fill('');
  await mode.click();
  await body.fill('saved across close');
  await page.locator('.mini-app-widget').getByRole('button', { name: '关闭' }).click();
  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-widget-motion', 'exit');
  await openNotebook();
  await expect(body).toHaveText('saved across close');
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
  await expect(body).toHaveText('saved across close');
  expect(await widgetEntry()).toBe(firstEntry);
  await expect(widget.getByRole('progressbar')).toHaveCount(0);
  await expect(notebookFrame.locator('footer span')).toHaveText('18/10000');
  await expect(notebookFrame.locator('output')).toHaveText('已同步');

  await expect(page.getByText('本次运行已结束，请从工作台重新打开。')).toHaveCount(0);
  await expect(page.getByText(/未确认小窗/)).toHaveCount(0);
  await notebookFrame.locator('#add').click();
  await expect(selected).toHaveText('未命名 1');
  await expect(dialog).toHaveCount(0);
  await expect(body).toBeFocused();
  await expect(body).toHaveText('');
  await expect(selected.locator('..')).toHaveCSS('background-color', theme.selection);
  await expect(selected).toHaveCSS('color', theme.text);
  const scratchTab = notebookFrame.getByRole('tab', { name: '速记' });
  await expect(scratchTab.locator('..')).not.toHaveCSS('background-color', theme.selection);
  await body.fill('周五前整理会议纪要，发给项目组。');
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
  expect((await add.boundingBox())!.x - selectedSurface.x - selectedSurface.width).toBeCloseTo(
    4,
    0
  );
  let previousRight: number | undefined;
  for (const control of [more, refresh]) {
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
  await expect(dialog.getByText('便签', { exact: true })).toHaveCount(0);
  await dialog.getByRole('textbox', { name: '重命名' }).fill('项目笔记');
  await dialog.getByRole('button', { name: '确定', exact: true }).click();
  await expect(notebookFrame.getByRole('tab', { selected: true })).toHaveText('项目笔记');
  await notebookFrame.locator('#add').click();
  await expect(selected).toHaveText('未命名 1');
  await expect(body).toBeFocused();
  await expect(notebookFrame.locator('output')).toHaveText('已同步');
  await more.click();
  await notebookFrame.locator('#left').click();
  await expect(notebookFrame.getByRole('tab')).toHaveText(['速记', '未命名 1', '项目笔记']);
  const named = notebookFrame.getByRole('tab', { name: '项目笔记' });
  const untitled = notebookFrame.getByRole('tab', { name: '未命名 1' });
  await named.click({ button: 'right' });
  await expect(selected).toHaveText('项目笔记');
  await expect(notebookFrame.locator('#rename')).toBeVisible();
  if (dir) await widget.screenshot({ path: dir + '/context.png', animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(named).toBeFocused();
  await scratchTab.press('Shift+F10');
  await expect(notebookFrame.getByRole('menuitem', { name: '新建便签' })).toBeVisible();
  await expect(notebookFrame.locator('#remove')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await named.click();
  const drag = async (cancel: boolean) => {
    const from = (await untitled.boundingBox())!,
      to = (await named.boundingBox())!;
    await page.mouse.move(from.x + 10, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width - 4, to.y + 10, { steps: 8 });
    const line = notebookFrame.locator('.note-insertion');
    await expect(line).toBeVisible();
    const rect = (await line.boundingBox())!;
    expect(rect.width).toBe(2);
    expect(rect.height).toBe(to.height);
    expect(rect.x).toBeCloseTo(to.x + to.width, -1);
    if (dir) await widget.screenshot({ path: dir + '/drag.png', animations: 'disabled' });
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(line).toHaveCount(0);
    await expect(selected).toHaveText('项目笔记');
  };
  await drag(true);
  await expect(notebookFrame.getByRole('tab')).toHaveText(['速记', '未命名 1', '项目笔记']);
  await drag(false);
  await expect(notebookFrame.getByRole('tab')).toHaveText(['速记', '项目笔记', '未命名 1']);
  await expect(body).toHaveText('周五前整理会议纪要，发给项目组。');
  const phone = await page.context().newPage();
  try {
    await phone.setViewportSize({ width: 390, height: 844 });
    if (browserName === 'chromium') {
      const touch = await page.context().newCDPSession(phone);
      await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    }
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
    await expect(mobile.locator('.ProseMirror')).toBeFocused();
    const tabLabel = mobile.getByRole('tab', { name: '项目笔记' }).locator('[data-note]');
    await expect(tabLabel).toHaveCSS('user-select', 'none');
    await expect(mobile.locator('.ProseMirror')).not.toHaveCSS('user-select', 'none');
    await tabLabel.click({ button: 'right' });
    await expect(mobile.getByRole('menuitem', { name: '重命名' })).toBeVisible();
    await phone.keyboard.press('Escape');
    await expect(mobile.getByRole('menu')).toBeHidden();
    // A remote tab change invalidates the insertion slot before the mouse is released.
    await page.bringToFront();
    const start = (await untitled.boundingBox())!;
    const end = (await named.boundingBox())!;
    await page.mouse.move(start.x + 10, start.y + 10);
    await page.mouse.down();
    await page.mouse.move(end.x + 4, end.y + 10, { steps: 5 });
    const marker = notebookFrame.locator('.note-insertion');
    await expect(marker).toBeVisible();
    for (const number of [2, 3, 4]) {
      await mobile.locator('#add').click();
      await expect(mobile.getByRole('tab', { selected: true })).toHaveText(`未命名 ${number}`);
      if (number === 2) {
        await expect(notebookFrame.getByRole('tab', { name: '未命名 2' })).toHaveCount(1);
        await expect(marker).toHaveCount(0, { timeout: 1500 });
        await page.mouse.up();
        await phone.bringToFront();
      }
      await expect(mobile.getByRole('dialog')).toHaveCount(0);
      await expect(mobile.locator('.ProseMirror')).toBeFocused();
    }
    await expect(mobile.locator('output')).toHaveText('已同步');
    const visual = mobile.locator('.ProseMirror');
    const hint = () => visual.evaluate((el) => getComputedStyle(el, '::before').content);
    await expect.poll(hint).toBe('"写点什么…"');
    if (dir) await phone.screenshot({ path: dir + '/placeholder.png', animations: 'disabled' });
    await visual.pressSequentially('draft');
    await visual.press('Shift+Enter');
    await expect(visual).toContainText('draft');
    await expect.poll(hint).toBe('none');
    await visual.fill('');
    await expect.poll(hint).toBe('"写点什么…"');
    await mobile.locator('#mode').click();
    await expect(mobile.locator('#body')).toHaveAttribute('placeholder', '写点什么…');
    await expect(mobile.locator('#body')).toHaveValue('');
    await expect(mobile.locator('#body')).not.toHaveCSS('user-select', 'none');
    await mobile.locator('#body').fill('**mobile**');
    await mobile.locator('#mode').click();
    await expect(mobile.locator('.ProseMirror strong')).toHaveText('mobile');
    await expect.poll(hint).toBe('none');
    await visual.fill('last edit');
    await visual.evaluate((el) => el.setAttribute('data-test-mounted', 'yes'));
    await mobile.getByRole('tab', { name: '项目笔记' }).click();
    await expect(mobile.locator('.ProseMirror')).toHaveText('周五前整理会议纪要，发给项目组。');
    await expect(visual).toHaveAttribute('data-test-mounted', 'yes', { timeout: 1000 });
    await visual.press('Control+z');
    await expect(visual).toHaveText('周五前整理会议纪要，发给项目组。');
    await mobile.getByRole('tab', { name: '未命名 4' }).click();
    await expect(mobile.locator('.ProseMirror')).toHaveText('last edit');
    if (dir) await phone.screenshot({ path: dir + '/mobile.png', animations: 'disabled' });
    await mobile.getByRole('tab', { name: '项目笔记' }).click();
    await expect(phone.locator('.mini-app-page iframe')).toHaveCSS('height', '844px');
    await expect(phone.locator('.mini-app-page iframe')).toHaveCSS('width', '390px');
    await expect(mobile.locator('.ProseMirror')).toHaveText('周五前整理会议纪要，发给项目组。');
    await mobile.locator('#more').click();
    await mobile.locator('#rename').click();
    const sheet = mobile.getByRole('dialog');
    await sheet.getByRole('textbox').fill('cancelled by back');
    await phone.evaluate(() => window.history.back());
    await expect(sheet).not.toBeVisible();
    await expect(mobile.getByRole('tab', { selected: true })).toHaveText('项目笔记');
    await widget.getByRole('button', { name: '关闭' }).click();
    await expect(widget).toHaveCount(0);
    await mobile.locator('.ProseMirror').fill('from mobile');
    await expect(mobile.locator('output')).toHaveText('已同步');
    await openNotebook();
    await expect(selected).toHaveText('项目笔记');
    await expect(body).toHaveText('from mobile');
  } finally {
    await phone.close();
  }
  await more.click();
  await notebookFrame.locator('#remove').click();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(body).toHaveText('saved across close');
  await expect(notebookFrame.locator('footer span')).toHaveText('18/10000');
  await expect.poll(width).toBe(initialWidth + 56);
  // The scratchpad and four numbered notes remain. Fill the other slots via the public SDK.
  await body.evaluate(async () => {
    const store = (window as MiniAppFrame).mar.app.store;
    for (let i = 0; i < 20; i++) {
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
