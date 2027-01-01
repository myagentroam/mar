import { test } from './support/mini-apps-fixture.js';
import { selectMobileMode } from './support/mobile-mode.js';
import type { MiniAppFrame } from './support/mini-app-runtime.js';
import { acquireSandboxMarapp } from '../../mar-node/src/service/sandbox-marapp.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { zip } from '../../packages/server-core/test/support/connector-zip.js';

async function withPinnedWidgets(
  page: import('@playwright/test').Page,
  owner: { origin: string; headers: () => Promise<Record<string, string>> },
  names: string[],
  run: (published: { appId: string; draftSnapshotId: string }[]) => Promise<void>
) {
  const api = '/api/experimental/apps';
  const headers = await owner.headers();
  const published: { appId: string; draftSnapshotId: string }[] = [];
  try {
    for (const [pinOrder, name] of names.entries()) {
      const saved = await page.request.post(api + '?creationId=' + randomUUID(), {
        headers: { ...headers, 'content-type': 'application/zip' },
        data: zip([
          ['index.html', name],
          [
            'app.json',
            JSON.stringify({ name, app: { entry: 'index.html' }, widget: { entry: 'index.html' } })
          ]
        ])
      });
      expect(saved.ok()).toBe(true);
      const { appId, draftSnapshotId } = await saved.json();
      published.push({ appId, draftSnapshotId });
      expect(
        (
          await page.request.post(api + '/' + appId + '/publish', {
            headers,
            data: { snapshotId: draftSnapshotId, expectedPublishedSnapshotId: null }
          })
        ).ok()
      ).toBe(true);
      expect(
        (
          await page.request.patch(api + '/' + appId + '/preferences', {
            headers,
            data: { pinOrder }
          })
        ).ok()
      ).toBe(true);
    }
    await page.goto(owner.origin + '/console');
    await run(published);
  } finally {
    // Loading the console refreshes the session's CSRF token.
    const cleanupHeaders = await owner.headers();
    for (const { appId } of published) {
      const response = await page.request.delete(api + '/' + appId, { headers: cleanupHeaders });
      expect(response.status()).toBe(204);
    }
  }
}
async function shortcutDialog(
  page: import('@playwright/test').Page,
  name: string,
  current?: string
) {
  await page
    .locator('.activity-rail')
    .getByRole('button', { name: 'MAR 应用', exact: true })
    .click();
  await page
    .locator('.mini-app-launcher .mini-app-tile')
    .filter({ hasText: name })
    .first()
    .click({ button: 'right' });
  const menu = page.getByRole('menuitem', { name: '设置快捷键' });
  await expect(menu).toHaveText('设置快捷键');
  await menu.click();
  const dialog = page.getByRole('dialog', { name: '设置快捷键' });
  await expect(dialog).toContainText(name);
  if (current) await expect(dialog.getByRole('button', { name: current })).toBeVisible();
  return dialog;
}
async function shortcutList(page: import('@playwright/test').Page) {
  await page.locator('.activity-rail').getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '快捷键', exact: true }).click();
  return page.locator('section[aria-labelledby="shortcut-apps"]');
}
test('MAR application shortcut follows the selected entry and survives a reload', async ({
  page,
  owner
}) => {
  await withPinnedWidgets(page, owner, ['Keyboard sample', 'Another sample'], async () => {
    const row = await shortcutDialog(page, 'Keyboard sample');
    await row.getByRole('button', { name: '设置快捷键' }).click();
    await page.keyboard.press('Control+Shift+F');
    await expect(row.getByRole('alert')).toBeVisible();
    await page.keyboard.press('Control+Shift+5');
    const recorded = row.getByRole('button', { name: 'Ctrl+Shift+5' });
    await expect(recorded).toBeVisible();
    await expect(recorded).not.toBeFocused();
    await row.getByRole('button', { name: '保存' }).click();
    await expect(row).toBeHidden();
    const second = await shortcutDialog(page, 'Another sample');
    await second.getByRole('button', { name: '设置快捷键' }).click();
    await page.keyboard.press('Escape');
    await expect(second.getByRole('button', { name: '保存' })).toBeDisabled();
    const button = second.getByRole('button', { name: '设置快捷键' });
    await expect(button).not.toBeFocused();
    await button.press('Enter');
    await page.keyboard.press('Control+Shift+5');
    await expect(second.getByRole('button', { name: 'Ctrl+Shift+5' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(second.getByRole('button', { name: '清除快捷键' })).toBeFocused();
    await second.getByRole('button', { name: '保存' }).click();
    await expect(second.getByRole('alert')).toContainText('Keyboard sample');
    await second.getByRole('button', { name: '取消' }).click();
    await page.reload();
    const list = await shortcutList(page);
    await expect(list).toContainText('Ctrl+Shift+5');
    await expect(list).not.toContainText('Another sample');
    await expect(list.getByRole('button')).toHaveCount(0);
    await page.keyboard.press('Control+Shift+5');
    await expect(page.frameLocator('.mini-app-widget iframe').locator('body')).toHaveText(
      'Keyboard sample'
    );
    await page.locator('.mini-app-widget').getByRole('button', { name: '关闭' }).click();
    await shortcutDialog(page, 'Keyboard sample', 'Ctrl+Shift+5');
    await row.getByRole('button', { name: 'Ctrl+Shift+5' }).click();
    await page.keyboard.press('Control+Shift+T');
    await row.getByText('独立打开').click();
    await row.getByRole('button', { name: '保存' }).click();
    await expect(row).toBeHidden();
    const opened = page.context().waitForEvent('page');
    await page.keyboard.press('Control+Shift+T');
    const child = await opened;
    await expect(child).toHaveURL(/\/apps\/[^/]+\/$/);
    expect(await child.evaluate(() => window.opener === null)).toBe(true);
    await child.close();
    const peer = await page.context().newPage();
    await peer.goto(owner.origin + '/console');
    const mirrored = await shortcutList(peer);
    await expect(mirrored).toContainText('Ctrl+Shift+T');
    await shortcutDialog(page, 'Keyboard sample', 'Ctrl+Shift+T');
    await row.getByRole('button', { name: '清除快捷键' }).click();
    // A pending clear must not remove a replacement committed in another tab.
    const peerDialog = await shortcutDialog(peer, 'Keyboard sample', 'Ctrl+Shift+T');
    await peerDialog.getByRole('button', { name: 'Ctrl+Shift+T' }).click();
    await peer.keyboard.press('Control+Alt+N');
    await peerDialog.getByRole('button', { name: '保存' }).click();
    await expect(row.getByRole('alert')).toContainText('快捷键已更新');
    await expect(row.getByRole('button', { name: 'Ctrl+Alt+N' })).toBeVisible();
    await expect(row.getByRole('button', { name: '保存' })).toBeDisabled();
    await row.getByRole('button', { name: '清除快捷键' }).click();
    await row.getByRole('button', { name: '保存' }).click();
    await expect(mirrored).toHaveCount(0);
    await peer.close();
    await expect(list).toHaveCount(0);
  });
});
test('MAR application shortcut follows a single remaining surface during editing', async ({
  page,
  owner
}) => {
  await withPinnedWidgets(page, owner, ['Surface sample'], async (published) => {
    const { appId, draftSnapshotId } = published[0]!;
    const row = await shortcutDialog(page, 'Surface sample');
    await row.getByRole('button', { name: '设置快捷键' }).click();
    await page.keyboard.press('Control+Alt+N');
    await expect(row.getByText('独立打开')).toBeVisible();
    const app = '/api/experimental/apps/' + appId;
    const next = await page.request.post(
      app + '/snapshots?expectedDraftSnapshotId=' + draftSnapshotId,
      {
        headers: { ...(await owner.headers()), 'content-type': 'application/zip' },
        data: zip([
          ['index.html', 'Surface sample'],
          ['app.json', JSON.stringify({ name: 'Surface sample', app: { entry: 'index.html' } })]
        ])
      }
    );
    expect(next.ok()).toBe(true);
    const release = await page.request.post(app + '/publish', {
      headers: await owner.headers(),
      data: {
        snapshotId: (await next.json()).draftSnapshotId,
        expectedPublishedSnapshotId: draftSnapshotId
      }
    });
    expect(release.ok()).toBe(true);
    await expect(row.getByText('独立打开')).toHaveCount(0);
    await row.getByRole('button', { name: '保存' }).click();
    await expect(row).toBeHidden();
    await expect(await shortcutList(page)).toContainText('仅工作台内打开独立页');
  });
});
test('MAR application shortcut bootstrap suspends the desktop until identity is known', async ({
  page,
  owner
}) => {
  await page.addInitScript(() => {
    const events: string[] = [];
    let notify!: (state: unknown) => void;
    Object.assign(window, {
      shortcutEvents: events,
      marDesktop: {
        version: 1,
        platform: 'win32',
        appearance() {},
        overlay() {},
        appShortcuts: {
          version: 1,
          watch(callback: (state: unknown) => void) {
            notify = callback;
            return () => {};
          },
          async send(request: {
            owner?: string;
            id?: string;
            action: string;
            account?: string;
            locked?: boolean;
            ready?: boolean;
          }) {
            if (request.action === 'bind') {
              events.push(request.account ? 'identified' : request.locked ? 'suspended' : 'logout');
              if (request.account)
                return {
                  owner: request.account + ':test',
                  bindings: {},
                  active: [],
                  windows: [],
                  paused: true
                };
            } else if (request.action === 'sync' && request.ready) events.push('ready');
            if (request.action === 'show') events.push('show');
            if (request.action === 'save' || request.action === 'retry') {
              events.push(request.action);
              notify({
                owner: request.owner,
                bindings: { [request.id!]: { key: 'Ctrl+Alt+N', separate: true } },
                windows: [request.id],
                active: request.action === 'retry' ? [request.id] : [],
                paused: false
              });
            }
            return 'ok';
          }
        }
      }
    });
  });
  await withPinnedWidgets(page, owner, ['Identity sample'], async () => {
    const events = () =>
      page.evaluate(() => (window as Window & { shortcutEvents?: string[] }).shortcutEvents ?? []);
    await expect.poll(events).toContain('ready');
    expect(await events()).not.toContain('logout');
    await page.reload();
    await expect.poll(events).toContain('ready');
    expect(await events()).not.toContain('logout');
    const row = await shortcutDialog(page, 'Identity sample');
    await row.getByRole('button', { name: '设置快捷键' }).click();
    await page.keyboard.press('Control+Alt+N');
    await row.getByText('独立打开').click();
    await row.getByRole('button', { name: '保存' }).click();
    await shortcutDialog(page, 'Identity sample', 'Ctrl+Alt+N');
    await expect(row.getByRole('status')).toContainText('将自动重试');
    await row.getByRole('button', { name: '重试' }).click();
    await expect(row.getByRole('status')).toContainText('全局已生效');
    await expect(row.getByRole('button', { name: '显示已有窗口' })).toHaveCount(0);
    await row.getByRole('button', { name: '取消' }).click();
    await page
      .locator('.activity-rail')
      .getByRole('button', { name: 'MAR 应用', exact: true })
      .click();
    await page
      .locator('.mini-app-launcher .mini-app-tile')
      .filter({ hasText: 'Identity sample' })
      .first()
      .click({ button: 'right' });
    await page.getByRole('menuitem', { name: '独立打开' }).click();
    await expect.poll(events).toContain('show');
    expect((await events()).filter((x) => x === 'save' || x === 'retry')).toEqual([
      'save',
      'retry'
    ]);
  });
});
test('Widget LRU preserves three documents and evicts only the least recently used one', async ({
  page,
  owner
}) => {
  const names = ['Calendar', 'Weather', 'Tasks', 'Travel'];
  await withPinnedWidgets(page, owner, names, async () => {
    const pins = page.locator('.activity-rail .mini-app-pin');
    const body = page.frameLocator('.mini-app-widget iframe').locator('body');
    const admissions: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/apps\/[^/]+\/runtime$/.test(request.url()))
        admissions.push(request.url());
    });
    const show = async (i: number, warm = false) => {
      await pins.nth(i).click();
      await expect(body).toHaveText(names[i]! + (warm ? ' draft' : ''));
      await expect(body).toBeVisible();
      if (!warm) await body.evaluate((el) => el.append(' draft'));
    };
    await show(0);
    const first = await body.elementHandle();
    await first.evaluate(() => {
      location.hash = '/draft';
    });
    await show(1);
    expect(
      await first.evaluate(async () => {
        try {
          await (window as MiniAppFrame).mar.app.ui.confirm({
            title: 'Hidden',
            message: 'Hidden widget'
          });
          return 'unexpected';
        } catch (error) {
          return (error as { code: string }).code;
        }
      })
    ).toBe('UI_UNAVAILABLE');
    await show(2);
    await show(0, true);
    expect(await first.evaluate((el) => el.isConnected)).toBe(true);
    expect(await first.evaluate(() => location.hash)).toBe('#/draft');
    const released = page.waitForResponse(
      (response) =>
        response.request().method() === 'DELETE' &&
        response.url().includes('/api/experimental/app-runtime/')
    );
    // Move focus while the evicted frame is still acknowledging its close.
    await pins.first().evaluate((pin) => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector('.mini-app-document iframe[hidden]')) return;
        observer.disconnect();
        (pin as HTMLElement).focus();
      });
      observer.observe(document.body, {
        attributes: true,
        subtree: true,
        attributeFilter: ['hidden']
      });
    });
    await show(3);
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    );
    await expect(pins.first()).toBeFocused();
    expect((await released).ok()).toBe(true);
    await expect(page.getByText(/未确认小窗/)).toHaveCount(0);
    await expect(page.locator('.mini-app-document iframe')).toHaveCount(3);
    await show(2, true);
    await show(0, true);
    expect(admissions).toHaveLength(4);
    await show(1);
    expect(admissions).toHaveLength(5);
    await expect(page.locator('.mini-app-document iframe')).toHaveCount(3);
    // A document navigation drops the original SDK port, unlike a hash change.
    await body.evaluate(() => location.replace('about:blank'));
    await expect(body).toHaveText('');
    await pins.nth(1).click();
    await expect(page.locator('.mini-app-widget')).toHaveCount(0);
    expect(admissions).toHaveLength(5);
    await pins.nth(1).click();
    await expect(body).toHaveText('Weather');
    expect(admissions).toHaveLength(6);
    // The preference fixture rotates CSRF, so check admission counts before it.
    await body.evaluate((el) => el.append(' draft'));
    const preferences = new URL(admissions[0]!);
    preferences.pathname = preferences.pathname.replace(/runtime$/, 'preferences');
    const disabled = await page.request.patch(preferences.href, {
      headers: await owner.headers(),
      data: { enabled: false }
    });
    expect(disabled.ok()).toBe(true);
    await expect(pins).toHaveCount(3);
    await expect(page.locator('.mini-app-document iframe')).toHaveCount(2);
    await expect(body).toHaveText('Weather draft');
  });
});
test('Desktop widget controls stay below the draggable title bar', async ({ page, owner }) => {
  await page.setViewportSize({ width: 1920, height: 1032 });
  await page.addInitScript(() => {
    Object.assign(window, {
      marDesktop: { version: 1, platform: 'win32', overlay() {}, appearance() {} }
    });
  });
  const names = ['Calendar', 'Weather', 'Tasks', 'Reading', 'Music'];
  await withPinnedWidgets(page, owner, names, async () => {
    const rail = page.locator('.activity-rail');
    const pin = rail.locator('.mini-app-pin').first();
    const widget = page.locator('.mini-app-widget');
    const bar = page.locator('.desktop-titlebar');
    await expect(bar).toBeVisible();
    const bottom = await bar.evaluate((el) => el.getBoundingClientRect().bottom);
    await pin.click();
    await expect(widget).toBeVisible();
    expect((await widget.boundingBox())!.y).toBeGreaterThanOrEqual(bottom);
    const corner = widget.locator('.resize-top');
    await corner.hover();
    const before = (await widget.boundingBox())!;
    const handle = (await corner.boundingBox())!;
    await page.mouse.move(handle.x + 5, handle.y + 5);
    await page.mouse.down();
    await page.mouse.move(handle.x + 25, 1);
    await page.mouse.up();
    await expect(widget).toHaveCSS('width', `${before.width + 20}px`);
    const after = (await widget.boundingBox())!;
    expect(after.y).toBeGreaterThanOrEqual(bottom);
    expect(after.y + after.height).toBeCloseTo(before.y + before.height);
    const opened = page.waitForEvent('popup');
    await widget.getByRole('link').click();
    await (await opened).close();
    await widget.getByRole('button', { name: '关闭' }).click();
    await expect(widget).toHaveCount(0);
    await rail.getByRole('button', { name: 'MAR 应用', exact: true }).click();
    const launcher = page.locator('.mini-app-launcher');
    const tile = launcher.getByRole('link', { name: 'Calendar' });
    await tile.hover();
    expect((await launcher.locator('.launcher-sections').boundingBox())!.y).toBeGreaterThanOrEqual(
      bottom
    );
    await tile.click();
    await expect(widget).toHaveCSS('width', `${after.width}px`);
    expect((await widget.boundingBox())!.y).toBeGreaterThanOrEqual(bottom);
    await widget.getByRole('button', { name: '关闭' }).click();
  });
});
test('Switching pinned widgets preserves the exiting size and mounts a fresh document', async ({
  page,
  owner
}) => {
  await withPinnedWidgets(page, owner, ['Calendar', 'Weather'], async () => {
    const pins = page.locator('.activity-rail .mini-app-pin');
    await expect(pins).toHaveCount(2);
    const pin = pins.first();
    await pin.click();
    const desktopWidget = page.locator('.mini-app-widget');
    const desktopBody = page.frameLocator('.mini-app-widget iframe').locator('body');
    await expect(desktopBody).toHaveText('Calendar');
    await expect(desktopBody).toBeVisible();
    const originalWidth = (await desktopWidget.boundingBox())!.width;
    await desktopWidget.getByRole('group', { name: '调整小窗大小' }).press('ArrowRight');
    await expect(desktopWidget).toHaveCSS('width', `${originalWidth + 16}px`);
    const exitWidth = await pins.nth(1).evaluate(async (next) => {
      const old = document.querySelector('.mini-app-widget')!;
      await Promise.allSettled(
        old
          .closest('[popover]')!
          .getAnimations()
          .map((a) => a.finished)
      );
      next.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      (next as HTMLElement).click();
      await Promise.resolve();
      return old.getBoundingClientRect().width;
    });
    expect(exitWidth).toBe(originalWidth + 16);
    await expect(desktopWidget.locator('strong')).toHaveText('Weather');
    await expect(desktopBody).toHaveText('Weather');
    await expect(desktopWidget).toHaveCSS('width', `${originalWidth}px`);
    const handle = (await desktopWidget.locator('.resize-bottom').boundingBox())!;
    const x = handle.x + handle.width / 2,
      y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y, { steps: 4 });
    await page.mouse.up();
    await expect(desktopWidget).toHaveCSS('width', `${originalWidth + 20}px`);
    await desktopWidget.getByRole('button', { name: '关闭' }).click();
    await expect(desktopWidget).toHaveCount(0);
  });
});
test('Only the first five pins appear on desktop; mobile fits pins and reorders the full list', async ({
  page,
  owner,
  browserName
}) => {
  const names = ['Calendar', 'Weather', 'Tasks', 'Reading', 'Music', 'Travel'];
  await withPinnedWidgets(page, owner, names, async () => {
    const rail = page.locator('.activity-rail');
    const pins = rail.locator('.mini-app-pin');
    const trigger = rail.getByRole('button', { name: 'MAR 应用', exact: true });
    await expect(pins).toHaveCount(5);
    await expect(pins.last()).toHaveAccessibleName('Music');
    const pin = pins.first();
    expect(await pin.getAttribute('title')).toBeNull();
    await pin.hover();
    const tip = page.getByRole('tooltip').filter({ hasText: names[0]! });
    await expect(tip).toBeVisible();
    expect((await tip.boundingBox())!.x).toBeGreaterThan((await pin.boundingBox())!.x);
    await page.mouse.move(1, 1);
    await expect(tip).toBeHidden();
    const bounds = await trigger.boundingBox();
    expect(await pins.first().boundingBox()).toMatchObject({
      width: bounds!.width,
      height: bounds!.height,
      x: bounds!.x
    });
    expect((await pins.first().boundingBox())!.y).toBeGreaterThan((await trigger.boundingBox())!.y);
    await trigger.click();
    const grid = page.locator('.mini-app-grid');
    const marked = grid.locator('.mini-app-tile:has(.pin-mark)');
    await expect(marked.locator('small')).toHaveText(names);
    const more = marked.first().getByRole('button');
    await expect(more).toHaveCount(0);
    const tile = marked.first().getByRole('link');
    const tileBackground = await tile.evaluate((el) => getComputedStyle(el).backgroundColor);
    await tile.hover();
    await expect(tile).not.toHaveCSS('background-color', tileBackground);
    await tile.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '取消固定' })).toBeVisible();
    await expect(more).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(marked.first().getByRole('link')).toBeVisible();
    const launcherMore = page
      .locator('.mini-app-launcher')
      .getByRole('button', { name: '更多操作', exact: true });
    const edit = page.getByRole('menuitem', { name: '进入编辑模式', exact: true });
    const filter = page.locator('.mini-app-launcher .mar-quick-filter');
    const height = (await filter.boundingBox())!.height;
    expect((await launcherMore.boundingBox())!.height).toBe(height);
    await launcherMore.press('Enter');
    await expect(edit).toBeFocused();
    await edit.press('Enter');
    const exitEdit = page.getByRole('menuitem', { name: '退出编辑模式', exact: true });
    await expect(launcherMore).toBeFocused();
    expect((await launcherMore.boundingBox())!.height).toBe(height);
    await expect(marked.getByRole('button')).toHaveCount(names.length);
    await expect(grid.getByRole('button')).toHaveCount(
      await grid.locator('.mini-app-tile').count()
    );
    await expect(grid.getByRole('link')).toHaveCount(0);
    const idle = await more.evaluate((el) => {
      const style = getComputedStyle(el);
      return { background: style.backgroundColor, color: style.color };
    });
    await more.hover();
    await expect(more).not.toHaveCSS('background-color', idle.background);
    await expect(more).not.toHaveCSS('color', idle.color);
    await expect(marked.first().locator('a')).toHaveCSS('background-color', tileBackground);
    await page.mouse.move(1, 1);
    await expect(more).toHaveCSS('background-color', idle.background);
    await expect(more).toHaveCSS('color', idle.color);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = rail.getByRole('button', { name: '更多固定应用' });
    await expect(overflow).toBeInViewport({ ratio: 1 });
    await expect(pins.first()).toHaveAccessibleName('Calendar');
    const count = await pins.count();
    expect(count).toBeLessThan(names.length);
    expect((await pins.first().boundingBox())!.x).toBeGreaterThan((await trigger.boundingBox())!.x);
    expect((await overflow.boundingBox())!.x).toBeGreaterThan((await pins.last().boundingBox())!.x);
    await page.setViewportSize({ width: 640, height: 390 });
    await expect(pins).toHaveCount(names.length);
    await expect(overflow).toHaveCount(0);
    await pins.last().click();
    const content = page.frameLocator('.mini-app-widget iframe').locator('body');
    await expect(content).toHaveText('Travel');
    await content.evaluate((body) => body.append(' draft'));
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(overflow).toBeInViewport({ ratio: 1 });
    expect(await pins.count()).toBeLessThan(count);
    await expect(content).toBeVisible();
    await expect(content).toHaveText('Travel draft');
    await page.locator('.mini-app-widget').getByRole('button', { name: '关闭' }).press('Escape');
    await expect(trigger).toBeFocused();
    await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(pins).toHaveCount(count);
    await overflow.click();
    await expect(grid).toBeVisible();
    await overflow.click();
    await expect(grid).toBeHidden();
    await overflow.press('Enter');
    await launcherMore.focus();
    await page.keyboard.press('Escape');
    await expect(overflow).toBeFocused();
    await overflow.click();
    await expect(marked.locator('small')).toHaveText(names);
    await expect(more).toHaveCount(0);
    await launcherMore.click();
    await edit.click();
    await expect(more).toBeVisible();
    const search = page.locator('.mini-app-launcher').getByRole('textbox');
    await search.fill('no-match');
    await expect(marked).toHaveCount(0);
    await launcherMore.click();
    await expect(exitEdit).toBeVisible();
    await expect(edit).toHaveCount(0);
    await exitEdit.click();
    await expect(search).toHaveValue('no-match');
    await expect(launcherMore).toBeFocused();
    await search.clear();
    await expect(marked.locator('small')).toHaveText(names);
    await expect(more).toHaveCount(0);
    await launcherMore.click();
    await edit.click();
    await more.click();
    await expect(page.getByRole('menuitem', { name: '取消固定' })).toBeVisible();
    await page.keyboard.press('Escape');
    const handle = marked.last().locator('.pin-mark');
    const target = marked.first();
    if (browserName === 'chromium') {
      const client = await page.context().newCDPSession(page);
      try {
        const from = (await handle.boundingBox())!,
          to = (await target.boundingBox())!;
        const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
        const end = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
        await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] });
        await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } finally {
        await client.detach();
      }
    } else await marked.last().locator('a').dragTo(target.locator('a'));
    await expect(marked.first()).toContainText('Travel');
    await expect(pins.first()).toHaveAccessibleName('Travel');
    await page.keyboard.press('Escape');
    await expect(grid).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(pins).toHaveCount(5);
    await expect(pins.first()).toHaveAccessibleName('Travel');
    await expect(pins.last()).toHaveAccessibleName('Reading');
  });
});
test('Chat preview navigates a fresh browser page directly for each surface without exposing ticket data', async ({
  owner,
  page,
  browser
}) => {
  const root = '/api/experimental/apps';
  const headers = await owner.headers();
  const widgetSize = { width: 480, height: 300 };
  const saved = await page.request.post(root + '?creationId=' + randomUUID(), {
    headers: { ...headers, 'content-type': 'application/zip' },
    data: zip([
      ['index.html', 'Standalone preview'],
      ['widget.html', 'Widget preview'],
      [
        'app.json',
        JSON.stringify({
          app: { entry: 'index.html' },
          widget: { entry: 'widget.html', ...widgetSize }
        })
      ]
    ])
  });
  expect(saved.ok()).toBe(true);
  const { appId, draftSnapshotId: snapshotId } = await saved.json();
  // Substitute only Node transport. Exercise the real CLI and one-use Playwright helper.
  const lease = await acquireSandboxMarapp(tmpdir(), async (command) => {
    if (command.action !== 'preview') throw Error();
    const ticket = await page.request.post(root + '/' + command.appId + '/preview', {
      headers,
      data: { snapshotId: command.snapshotId, surface: command.surface }
    });
    const metadata = await ticket.json();
    metadata.url = owner.origin + metadata.url;
    return { metadata };
  });
  const directory = lease.profile.mount.source;
  const socket = join(directory, 'relay.sock');
  const { openPreview } = createRequire(import.meta.url)(join(directory, 'preview.cjs'));
  const previous = process.env['MARAPP_SOCKET'];
  process.env['MARAPP_SOCKET'] = socket;
  try {
    for (const surface of ['standalone', 'widget'] as const) {
      const { stdout, stderr } = await promisify(execFile)(lease.profile.command.source, [
        'preview',
        appId,
        '--snapshot',
        snapshotId,
        '--surface',
        surface
      ]);
      expect((stdout + stderr).includes('#preview=')).toBe(false);
      const { previewId } = JSON.parse(stdout);
      const temp = await browser.newPage();
      try {
        await openPreview(temp, previewId);
        await expect(openPreview(temp, previewId)).rejects.toThrow('Preview unavailable');
        const body = temp.frameLocator('iframe').locator('body');
        await expect(body).toHaveText(
          surface === 'widget' ? 'Widget preview' : 'Standalone preview'
        );
        expect(
          await body.evaluate(() => (window as MiniAppFrame).mar.app.context.get())
        ).toMatchObject({
          mode: 'preview',
          surface
        });
        if (surface === 'widget') {
          const widget = temp.locator('.mini-app-document');
          const box = (await widget.boundingBox())!;
          const viewport = temp.viewportSize()!;
          expect(box).toMatchObject(widgetSize);
          expect(box.x * 2 + box.width).toBeCloseTo(viewport.width, 0);
          expect(box.y * 2 + box.height).toBeCloseTo(viewport.height, 0);
          const small = { width: 390, height: 240 };
          await temp.setViewportSize(small);
          expect(await widget.boundingBox()).toEqual({ x: 0, y: 0, ...small });
          await temp.setViewportSize(viewport);
          expect(await widget.boundingBox()).toEqual(box);
        }
        expect(new URL(temp.url()).hash).toBe('');
      } finally {
        await temp.close();
      }
    }
  } finally {
    if (previous === undefined) delete process.env['MARAPP_SOCKET'];
    else process.env['MARAPP_SOCKET'] = previous;
    await lease.close();
    await page.request.delete(root + '/' + appId, { headers });
  }
});
test('Mini App management separates grants from publishing and protects drafts', async ({
  page,
  owner
}) => {
  const root = '/api/experimental/apps';
  const draft = {
    app: { entry: 'index.html' },
    name: '项目周报',
    version: '1.2.0',
    description: '汇总本周进度与待办事项，标记负责人和截止时间。'.repeat(3)
  };
  const apps = [
    {
      appId: randomUUID(),
      draft,
      published: { ...draft, version: '1.1.0' },
      organizationId: 1,
      canManage: true,
      canShare: true,
      enabled: true,
      personalEnabled: null,
      pinOrder: null,
      draftSnapshotId: 'current',
      publishedSnapshotId: 'prior',
      activeShares: 2
    }
  ];
  let team = '产品组';
  let publications = 0;
  await page.route('**' + root, (route) => route.fulfill({ json: { items: apps } }));
  await page.route('**' + root + '/organizations', (route) =>
    route.fulfill({
      json: {
        managed: [8, 1],
        member: 8,
        directory: [
          { id: 8, name: '研发中心', parentOrganizationId: null },
          { id: 1, name: team, parentOrganizationId: 8 }
        ]
      }
    })
  );
  await page.route('**' + root + '/*/publish', (route) => {
    expect(route.request().postDataJSON()).toEqual({
      snapshotId: 'current',
      expectedPublishedSnapshotId: 'prior'
    });
    publications++;
    return route.fulfill({ json: {} });
  });
  await page.goto(owner.origin + '/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await expect(manager.getByRole('tab')).toHaveCount(0);
  await manager.getByRole('radio', { name: '组织应用' }).check();
  await expect(manager.getByRole('button', { name: '我的应用', exact: true })).toBeVisible();
  const row = manager
    .getByRole('row')
    .or(manager.getByRole('listitem'))
    .filter({ hasText: '项目周报' });
  await page.route('**/api/resource-grants?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get('resourceType')).toBe('MINI_APP');
    expect(query.get('miniAppId')).toBe(apps[0]!.appId);
    return route.fulfill({ json: { grants: [] } });
  });
  await row.getByRole('button', { name: '授权', exact: true }).click();
  const grants = page.getByRole('dialog', { name: '应用授权' });
  await expect(grants.getByText(/所有下级组织/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(grants).not.toBeVisible();
  const dialog = page.getByRole('dialog', { name: '发布新版' });
  const details = page.getByRole('dialog', { name: '应用详情' });
  await expect(row.getByRole('button', { name: '授权', exact: true })).toBeVisible();
  await expect(row.locator('[data-mar-icon="mini-apps"]')).toBeVisible();
  await expect(manager.getByText('版本', { exact: true })).toBeVisible();
  await expect(row.getByText('1.1.0', { exact: true })).toBeVisible();
  await expect(row.getByText('草稿 1.2.0', { exact: true })).toBeVisible();
  const layout = async () => ({
    search: (await manager.locator('.mar-filter-field').first().boundingBox())!.width,
    height: (await row.boundingBox())!.height,
    title: await row.getByText('项目周报', { exact: true }).evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const { x, y } = range.getBoundingClientRect();
      return { x, y };
    })
  });
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 1920, height: 1000 });
  await expect(row.getByText(draft.description)).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const managedLayout = await layout();
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  await expect(row.getByRole('button', { name: draft.name })).toBeVisible();
  expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await row.getByText(draft.description).hover();
  await expect(page.getByRole('tooltip').filter({ hasText: draft.description })).toBeVisible();
  await page.locator('.activity-rail').getByRole('button', { name: '管理', exact: true }).click();
  await manager.getByRole('radio', { name: '组织应用' }).check();
  await expect(row).toBeVisible();
  expect(await layout()).toEqual(managedLayout);
  await page.setViewportSize(viewport);
  const refresh = manager.getByRole('button', { name: '刷新', exact: true });
  await expect(refresh).toHaveText('刷新');
  const filterBox = await manager.locator('.mar-resource-filters').boundingBox();
  expect((await refresh.boundingBox())!.y).toBeGreaterThanOrEqual(filterBox!.y + filterBox!.height);
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(row.getByRole('button', { name: '发布', exact: true })).toHaveCount(0);
  await row.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(page.getByText(/分享链接永久失效/)).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await row.getByRole('button', { name: '项目周报', exact: true }).click();
  await expect(details).toContainText('发布版本1.1.0');
  await expect(details).toContainText('草稿版本1.2.0');
  await details.getByRole('button', { name: '发布新版' }).click();
  await expect(dialog.getByText(/研发中心 \/ 产品组/)).toBeVisible();
  await expect(dialog.getByText(/2 个有效分享链接/)).toBeVisible();
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  expect(publications).toBe(0);
  await page.route(
    '**' + root + '/*/publish',
    (route) => route.fulfill({ status: 400, json: { error: 'APP_REQUEST_INVALID' } }),
    { times: 1 }
  );
  await dialog.getByRole('button', { name: '发布新版', exact: true }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('alert')).not.toContainText('ZIP');
  await expect(dialog.getByText(/发布不会更改授权/)).toBeVisible();
  await page.route(
    '**' + root + '/*/publish',
    (route) => route.fulfill({ status: 409, json: { error: { code: 'APP_CONFLICT' } } }),
    { times: 1 }
  );
  await dialog.getByRole('button', { name: '发布新版', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('版本已变化');
  await page.keyboard.press('Escape');
  await details.getByRole('button', { name: '发布新版' }).click();
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await dialog.getByRole('button', { name: '发布新版', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect(publications).toBe(1);
  await details.getByText('关闭', { exact: true }).click();
  const remove = row.getByRole('button', { name: '删除', exact: true });
  await remove.click();
  await expect(details).not.toBeVisible();
  await expect(page.getByText(/项目周报.*所有成员数据/)).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(remove).toBeFocused();
  await row.getByText('研发中心 / 产品组', { exact: true }).click();
  await expect(details.getByText(apps[0]!.appId)).toBeVisible();
  await expect(details.getByText('研发中心 / 产品组')).toBeVisible();
  await expect(details.getByRole('button', { name: /删除/ })).toHaveCount(0);
  await expect(details.getByRole('button', { name: '配置', exact: true })).toHaveCSS(
    'border-top-style',
    'solid'
  );
  const checkFooter = async (actionHeight: number) => {
    const footer = details.locator('footer');
    const close = footer.getByRole('button', { name: '关闭', exact: true });
    await expect(close).toBeInViewport({ ratio: 1 });
    const bounds = (await footer.boundingBox())!;
    const end = (await close.boundingBox())!;
    expect(end.height).toBeGreaterThanOrEqual(32);
    expect(end.x + end.width).toBeCloseTo(bounds.x + bounds.width, 0);
    const actions = footer.locator('.detail-actions').getByRole('button');
    await expect(actions.first()).toHaveAccessibleName('配置');
    let previous: typeof bounds | undefined;
    for (const button of await actions.all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
      const box = (await button.boundingBox())!;
      expect(box.height).toBe(actionHeight);
      expect(box.y + box.height).toBeLessThan(end.y);
      if (previous && box.y === previous.y) {
        expect(box.x - previous.x - previous.width).toBeCloseTo(8, 0);
      } else {
        expect(box.x).toBeCloseTo(bounds.x, 0);
        if (previous) expect(box.y - previous.y - previous.height).toBeCloseTo(8, 0);
      }
      previous = box;
    }
    expect(await footer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  };
  await checkFooter(26);
  await details.getByRole('button', { name: '丢弃草稿' }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(details.getByText('草稿有更改')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(details).not.toBeVisible();
  await expect(row.getByText('草稿有更改')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const scrollTable = async () => {
    await expect
      .poll(() =>
        row.evaluate((el) => {
          for (let box = el.parentElement; box; box = box.parentElement) {
            if (
              box.scrollWidth > box.clientWidth &&
              ['auto', 'scroll'].includes(getComputedStyle(box).overflowX)
            ) {
              box.scrollLeft = box.scrollWidth;
              return box.scrollLeft > 0 && document.documentElement.scrollWidth <= innerWidth;
            }
          }
          return false;
        })
      )
      .toBe(true);
  };
  await expect(row.getByText('研发中心 / 产品组', { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: '授权', exact: true })).toBeVisible();
  await scrollTable();
  await expect(row.getByRole('button', { name: '预览', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(row.getByRole('button', { name: '撤回' })).toBeInViewport({ ratio: 1 });
  await expect(remove).toBeInViewport({ ratio: 1 });
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let preference: boolean | null = null;
  await page.route('**' + root + '/*/preferences', async (route) => {
    await delayed;
    preference = route.request().postDataJSON().enabled;
    Object.assign(apps[0]!, { personalEnabled: preference, enabled: preference ?? true });
    return route.fulfill({ json: {} });
  });
  await expect(manager.getByRole('switch')).toHaveCount(0);
  await row.getByRole('button', { name: '项目周报' }).click();
  await expect(details.getByRole('button', { name: '发布新版', exact: true })).toBeVisible();
  await checkFooter(32);
  await page.keyboard.press('Escape');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  await expect(row.getByText('研发中心 / 产品组', { exact: true })).toBeVisible();
  team = '产品中心';
  await refresh.click();
  await expect(row.getByText('研发中心 / 产品中心', { exact: true })).toBeVisible();
  const toggle = row.getByRole('switch', { name: '启用：项目周报' });
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await expect(row.getByText('1.1.0', { exact: true })).toBeVisible();
  expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  try {
    await toggle.click();
    await expect(toggle).toBeDisabled();
    await expect(details).not.toBeVisible();
    await selectMobileMode(page, '管理');
    await page
      .getByRole('navigation', { name: '管理菜单' })
      .getByRole('button', { name: 'MAR 应用' })
      .click();
    await manager.getByRole('button', { name: '我的应用', exact: true }).click();
    await expect(toggle).toBeDisabled();
  } finally {
    release();
  }
  await expect(toggle).not.toBeChecked();
  await expect(details).not.toBeVisible();
  expect(preference).toBe(false);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: draft.name }).click();
  await details.getByRole('button', { name: '恢复默认' }).click();
  await expect(toggle).toBeChecked();
  expect(preference).toBeNull();
  await page.keyboard.press('Escape');
  await expect(row).toBeVisible();
});
test('A member revokes a paused link without enabling the app', async ({ page, owner }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const root = '/api/experimental/apps',
    appId = randomUUID(),
    id = randomUUID();
  const published = { app: { entry: 'index.html' }, name: 'Weekly' };
  const app = {
    appId,
    organizationId: 1,
    draft: published,
    published,
    canManage: false,
    canShare: true,
    enabled: false,
    personalEnabled: false,
    pinOrder: null,
    draftSnapshotId: 'live',
    publishedSnapshotId: 'live'
  };
  const writes: string[] = [];
  let revoked = false;
  await page.route('**' + root, (route) => route.fulfill({ json: { items: [app] } }));
  await page.route('**' + root + '/organizations', (route) =>
    route.fulfill({
      json: {
        managed: [],
        member: 1,
        directory: [{ id: 1, name: 'Team', parentOrganizationId: null }]
      }
    })
  );
  await page.route('**' + root + '/' + appId + '/**', (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') writes.push(request.method() + ' ' + path);
    if (request.method() === 'DELETE') {
      revoked = true;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({
      json: { items: revoked ? [] : [{ id, publicAccess: true, expiresAt: Date.now() + 60000 }] }
    });
  });
  await page.goto(owner.origin + '/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  const links = manager.getByRole('button', { name: '已有链接' });
  await links.click();
  const dialog = page.getByRole('dialog', { name: '分享', exact: true });
  const revoke = dialog.getByRole('button', { name: '撤销' });
  await expect(revoke).toBeEnabled();
  await expect(dialog.getByRole('button', { name: '创建链接' })).toBeDisabled();
  await revoke.click();
  await page.locator('.mar-message-box').getByRole('button', { name: '撤销', exact: true }).click();
  await expect(dialog.getByText('暂无分享链接')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(links).toBeFocused();
  await expect(manager.getByRole('switch')).not.toBeChecked();
  expect(writes).toEqual(['DELETE ' + root + '/' + appId + '/shares/' + id]);
});
test('Mini App settings preserve linked chat labels across paging and scope changes', async ({
  page,
  owner
}) => {
  const root = '/api/experimental/apps';
  const draft = { app: { entry: 'index.html' }, name: 'Reports', chat: true };
  const app = {
    appId: randomUUID(),
    draft,
    published: null,
    organizationId: null,
    canManage: true,
    canShare: true,
    enabled: true,
    draftSnapshotId: 'current',
    publishedSnapshotId: null
  };
  let member = true;
  await page.route('**' + root, (route) => route.fulfill({ json: { items: [app] } }));
  await page.route('**' + root + '/organizations', (route) =>
    route.fulfill({
      json: {
        managed: member ? [1] : [],
        member: member ? 1 : null,
        directory: member ? [{ id: 1, name: 'Team', parentOrganizationId: null }] : []
      }
    })
  );
  await page.goto(owner.origin + '/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await expect(manager).toBeVisible();
  const row = manager.getByRole('row').filter({ hasText: 'Reports' });
  const scope = manager.getByRole('radio', { name: '组织应用' });
  await scope.check();
  await expect(row).toHaveCount(0);
  member = false;
  await manager.getByRole('button', { name: '刷新' }).click();
  await expect(scope).toHaveCount(0);
  await expect(row).toBeVisible();
  const chat = { nodeId: 'node', conversationId: 'old' };
  let saved: unknown;
  await page.route('**' + root + '/*/settings', (route) => {
    if (route.request().method() === 'PATCH') saved = route.request().postDataJSON().chat;
    return route.fulfill({
      json: { chat, items: [], retained: [], revision: 0, snapshotId: 'current' }
    });
  });
  await page.route('**/api/conversations/node/old', (route) =>
    route.fulfill({ json: { conversation: { nodeId: 'node', id: 'old', title: 'Prior chat' } } })
  );
  let initial = 0,
    continuation = 0;
  await page.route('**/api/conversations?**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has('scope')) return route.continue();
    if (params.get('query') === 'Budget')
      return route.fulfill({
        json: {
          items: [{ nodeId: 'node', id: 'budget', title: 'Budget review' }],
          nextCursor: null
        }
      });
    const next = params.get('cursor') === 'more';
    if (next ? ++continuation === 1 : ++initial === 1) return route.abort();
    return route.fulfill({
      json: {
        items: [
          {
            nodeId: 'node',
            id: next ? 'second' : 'first',
            title: next ? 'Second chat' : 'First chat'
          }
        ],
        nextCursor: next ? null : 'more'
      }
    });
  });
  await row.getByRole('button', { name: '配置' }).click();
  const dialog = page.getByRole('dialog', { name: '配置' });
  const field = dialog.getByRole('combobox', { name: '关联对话' });
  await expect(field).toHaveAttribute('placeholder', 'Prior chat');
  await field.click();
  const retry = page.getByRole('option', { name: '加载失败，点击重试' });
  await retry.click();
  await expect(page.getByRole('option', { name: 'First chat' })).toBeVisible();
  await retry.click();
  await expect(page.getByRole('option', { name: 'Second chat' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
  await field.fill('Budget');
  await page.getByRole('option', { name: 'Budget review' }).click();
  await expect.poll(() => initial).toBeGreaterThan(2);
  await expect(field).toHaveAttribute('placeholder', 'Budget review');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(dialog).not.toBeVisible();
  expect(saved).toEqual({ nodeId: 'node', conversationId: 'budget' });
});
test('A browser extension remains available when its standalone app is disabled', async ({
  page,
  owner
}) => {
  const root = '/api/experimental/apps';
  const manifest = {
    name: 'Mixed',
    version: '1.0.0',
    app: { entry: 'index.html' },
    extension: { entry: 'theme.css' }
  };
  const app = {
    appId: randomUUID(),
    indicator: { text: '3' },
    draft: manifest,
    published: manifest,
    enabled: false,
    pinOrder: null,
    organizationId: null,
    releaseGeneration: 1,
    publishedSnapshotId: randomUUID()
  };
  await page.route('**' + root, (route) => route.fulfill({ json: { items: [app] } }));
  await page.route('**/extensions/**/theme.css*', (route) =>
    route.fulfill({ contentType: 'text/css', body: ':root{--mixed-active:yes}' })
  );
  await page.goto(owner.origin + '/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  const row = manager.getByRole('listitem').filter({ hasText: 'Mixed' });
  await expect(row).toBeVisible();
  const account = row.getByRole('switch', { name: '启用：Mixed' });
  const local = row.getByRole('switch', { name: /Mixed 扩展/ });
  await expect(account).not.toBeChecked();
  await local.click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(local).not.toBeChecked();
  await local.click();
  await page.getByRole('button', { name: '启用扩展', exact: true }).click();
  await expect(local).toBeChecked();
  await expect(row.getByText('1.0.0', { exact: true })).toHaveCount(1);
  await expect(account).not.toBeChecked();
  await expect(row).toBeVisible();
  await expect(row.getByRole('link')).toHaveCount(0);
  const details = page.getByRole('dialog', { name: '应用详情' });
  await row.getByText('Mixed', { exact: true }).click();
  await expect(details).toBeVisible();
  await expect(details.getByRole('link')).toHaveCount(0);
  await expect(details.getByRole('button', { name: '复制链接' })).toHaveCount(0);
  await expect(details.getByRole('switch', { name: /Mixed 扩展/ })).toBeChecked();
  await page.keyboard.press('Escape');
  const style = () =>
    page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--mixed-active')
    );
  await expect.poll(style).toBe('yes');
  const openLauncher = async () => {
    await page.goto(owner.origin + '/console');
    await page
      .locator('.activity-rail')
      .getByRole('button', { name: 'MAR 应用', exact: true })
      .click();
  };
  const launcher = page.locator('.mini-app-launcher');
  const mixedTile = launcher.locator('.mini-app-tile').filter({ hasText: 'Mixed' });
  const extensions = launcher.getByRole('radio', { name: '扩展', exact: true });
  await openLauncher();
  await expect.poll(style).toBe('yes');
  await expect(mixedTile).toHaveCount(0);
  await extensions.check();
  await expect(mixedTile).toHaveText('Mixed');
  await expect(mixedTile.getByRole('link')).toHaveCount(0);
  await mixedTile.getByRole('button', { name: 'Mixed' }).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: '配置' })).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: /固定|独立打开|复制链接|更新|停用/ })
  ).toHaveCount(0);
  await page.getByRole('menuitem', { name: '扩展详情' }).click();
  await expect(page.getByRole('dialog', { name: '扩展详情' })).toContainText('当前扩展 1.0.0');
  await page.keyboard.press('Escape');
  await page.goto(owner.origin + '/console?view=management&management=mini-apps');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  await expect(row).toBeVisible();
  const prior = app.publishedSnapshotId;
  await page.route('**' + root + '/*/extension-releases/*', (r) =>
    r.fulfill({
      json: {
        release: { snapshotId: prior, entry: 'theme.css', version: '1.0.0', releaseGeneration: 1 }
      }
    })
  );
  app.publishedSnapshotId = randomUUID();
  app.releaseGeneration = 2;
  app.published = { ...manifest, version: '1.1.0' };
  app.enabled = true;
  await manager.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(row).toContainText('应用 1.1.0 · 当前扩展 1.0.0');
  await expect(row.getByRole('button', { name: '更新 1.1.0' })).toBeVisible();
  await row.getByRole('button', { name: 'Mixed' }).press('Enter');
  await expect(details.getByRole('link', { name: '独立打开' })).toBeVisible();
  await expect(details.getByRole('button', { name: '复制链接' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(account).toBeChecked();
  await local.click();
  await expect.poll(style).toBe('');
  await expect(details).not.toBeVisible();
  await expect(account).toBeChecked();
  await expect(local).not.toBeChecked();
  await openLauncher();
  await expect(mixedTile.locator('small')).toHaveText('Mixed');
  await expect(mixedTile.locator('.mar-count-badge')).toHaveText('3');
  await launcher.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '进入编辑模式' }).click();
  await launcher.getByRole('textbox').fill('Mixed');
  await extensions.check();
  await expect(launcher.getByRole('textbox')).toHaveValue('');
  await expect(mixedTile).toHaveCount(0);
  await expect(launcher.getByRole('status')).toHaveText('此浏览器没有已启用的扩展');
  await expect(launcher.getByRole('button', { name: '更多操作' })).toHaveCount(0);
  await extensions.press('ArrowLeft');
  await expect(mixedTile.getByRole('link')).toBeVisible();
  await expect(mixedTile.getByRole('button')).toHaveCount(0);
  await mixedTile.getByRole('link').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: /停用|更新/ })).toHaveCount(0);
  await page.getByRole('menuitem', { name: '应用详情' }).click();
  await expect(details).toContainText('发布版本 1.1.0');
});

test('Published app links use the same authenticated entry in details, launcher and pins', async ({
  page,
  owner
}) => {
  const dir = process.env['MAR_NOTES_SHOTS'];
  await page.setViewportSize({ width: 1380, height: 880 });
  await page.addInitScript(() => {
    localStorage.setItem('mar.theme', 'dark');
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => {
          if (document.body.dataset.denyCopy) throw new DOMException('Denied', 'NotAllowedError');
          document.body.dataset.copied = text;
        }
      }
    });
  });
  const name = 'Link sample';
  await withPinnedWidgets(page, owner, [name], async ([app]) => {
    await page.goto(owner.origin + '/console?view=management&management=mini-apps');
    const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
    await manager.getByRole('button', { name: '我的应用', exact: true }).click();
    await manager
      .getByRole('listitem')
      .filter({ hasText: name })
      .getByText(name, { exact: true })
      .click();
    const details = page.getByRole('dialog', { name: '应用详情' });
    const link = details.getByRole('link', { name: '独立打开' });
    await expect(link).toHaveAttribute('href', `/apps/${app!.appId}/`);
    const url = new URL((await link.getAttribute('href'))!, owner.origin).href;
    const check = async () => {
      await expect(page.locator('body')).toHaveAttribute('data-copied', url);
      await page.evaluate(() => delete document.body.dataset.copied);
    };
    if (dir) await expect(page.locator('.mar-ui-message')).toHaveCount(0);
    if (dir) await details.screenshot({ path: dir + '/details.png', animations: 'disabled' });
    await details.getByRole('button', { name: '复制链接' }).click();
    await check();
    await page.goto(owner.origin + '/console');
    await page
      .locator('.activity-rail')
      .getByRole('button', { name: 'MAR 应用', exact: true })
      .click();
    const tile = page.locator('.mini-app-grid').getByRole('link', { name, exact: true });
    const copy = page.getByRole('menuitem', { name: '复制链接', exact: true });
    await tile.click({ button: 'right', position: { x: 62, y: 34 } });
    await expect(copy).toBeVisible();
    if (dir) await page.screenshot({ path: dir + '/launcher.png', animations: 'disabled' });
    await copy.click();
    await check();
    const pin = page.locator(`.activity-rail .mini-app-pin[href="/apps/${app!.appId}/"]`);
    await expect(pin).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tile).toBeHidden();
    if (dir) await expect(page.locator('.mar-ui-message')).toHaveCount(0);
    await pin.click({ button: 'right', position: { x: 36, y: 24 } });
    await expect(copy).toBeVisible();
    await expect(page.getByRole('menuitem', { name: '取消固定' })).toBeVisible();
    if (dir) await page.screenshot({ path: dir + '/pin.png', animations: 'disabled' });
    await copy.click();
    await check();
    await pin.focus();
    await pin.press('Shift+F10');
    await expect(copy).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(copy).toBeHidden();
    await expect(pin).toBeFocused();
    await page.evaluate(() => {
      document.body.dataset.denyCopy = '1';
    });
    await pin.click({ button: 'right' });
    await copy.click();
    await expect(
      page.getByText('无法复制应用链接。请点「独立打开」，再从地址栏复制。')
    ).toBeVisible();
    await page.evaluate(() => delete document.body.dataset.denyCopy);
    await pin.click({ button: 'right' });
    await copy.click();
    await check();
  });
});
