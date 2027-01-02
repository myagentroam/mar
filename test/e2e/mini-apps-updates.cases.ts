import { test } from './support/mini-apps-fixture.js';
import type { MiniAppFrame } from './support/mini-app-runtime.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { zip } from '../../packages/server-core/test/support/connector-zip.js';
import {
  prepareMiniAppPackage,
  exportMiniAppPackage
} from '../../packages/server-core/src/mini-apps/mini-app-package.js';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { NodeConnector } from '../../mar-node/src/connector.js';
import { NodeDatabase } from '../../mar-node/src/database.js';
import { unavailableCapabilities } from '../../mar-node/src/capabilities.js';
import type { NodeRuntimeState } from '../../mar-node/src/runtime-state.js';
import type { WorkbenchOperatorControl } from '../../mar-node/src/service/workbench-operator.js';

test('Manual extension updates keep the approved release through refresh and failed activation', async ({
  page,
  owner
}) => {
  const api = '/api/experimental/apps';

  const upload = async (path: string, version: string, fail = false) => {
    const response = await page.request.post(api + path, {
      headers: { ...(await owner.headers()), 'content-type': 'application/zip' },
      data: zip([
        [
          'app.json',
          JSON.stringify({
            name: '工作台时钟',
            version,
            description: '在工作台中显示本地时间。',
            extension: { entry: 'clock.js' }
          })
        ],
        [
          'clock.js',
          fail
            ? 'export default function(){throw Error("failed")}'
            : `export default function({store}){window.clockStore=store;window.clockSource=import.meta.url;document.body.dataset.clock='${version}';return ()=>delete document.body.dataset.clock}`
        ]
      ])
    });
    expect(response.ok(), String(response.status())).toBe(true);
    return response.json();
  };
  const first = await upload('?creationId=' + randomUUID(), '1.0.0');
  const base = api + '/' + first.appId;
  const publish = async (
    snapshotId: string,
    expectedPublishedSnapshotId: string | null,
    action = 'publish'
  ) => {
    const res = await page.request.post(base + '/' + action, {
      headers: await owner.headers(),
      data: { snapshotId, expectedPublishedSnapshotId }
    });
    expect(res.ok(), String(res.status())).toBe(true);
  };
  await publish(first.draftSnapshotId, null);
  await page.setViewportSize({ width: 1280, height: 820 });
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  const open = async () => {
    await page.goto('/console?view=management&management=mini-apps');
    await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  };
  await open();
  const row = manager.getByRole('listitem').filter({ hasText: '工作台时钟' });
  const toggle = row.getByRole('switch');
  await toggle.click();
  await page.getByRole('button', { name: '启用扩展', exact: true }).click();
  const body = page.locator('body');
  await expect(body).toHaveAttribute('data-clock', '1.0.0');
  type ClockWindow = Window & {
    clockStore: MiniAppFrame['mar']['app']['store'];
    clockEvents: string[];
    clockSource: string;
  };
  const exercise = async () => {
    const store = (window as unknown as ClockWindow).clockStore;
    const events: string[] = [];
    (window as unknown as ClockWindow).clockEvents = events;
    store.watch('clock/', (event) => events.push(event.type));
    const key = 'clock/location';
    const before = await store.get(key);
    const saved = await store.set(key, 'Shanghai', { ifRevision: before.revision });
    let conflict = '';
    try {
      await store.set(key, 'London', { ifRevision: before.revision });
    } catch (error) {
      conflict = (error as { code: string }).code;
    }
    const list = await store.list('clock/', { includeValues: true });

    return { conflict, events, first: list.items[0], revision: saved.revision };
  };
  const [result, write] = await Promise.all([
    page.evaluate(exercise),
    page.waitForRequest((req) => req.method() === 'PUT' && req.url().includes('/extension-data/'))
  ]);
  expect(result.conflict).toBe('REVISION_CONFLICT');
  expect(result.events).toContain('resync');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as ClockWindow).clockEvents))
    .toContain('change');
  expect(result.first).toMatchObject({ value: 'Shanghai', revision: result.revision });
  const src = await page.evaluate(() => (window as unknown as ClockWindow).clockSource);
  expect(new URL(src).pathname.endsWith('/' + first.draftSnapshotId + '/published/clock.js')).toBe(
    true
  );
  const save = (id: string, version: string, fail = false) =>
    upload('/' + first.appId + '/snapshots?expectedDraftSnapshotId=' + id, version, fail);
  const dataUrl = write.url();
  expect(new URL(dataUrl).searchParams.get('key')).toBe('clock/location');
  expect(new URL(dataUrl).pathname).toContain('/' + first.draftSnapshotId + '/published');
  const broken = await save(first.draftSnapshotId, '1.0.1', true);
  expect(
    (await page.request.get(src.replace(first.draftSnapshotId, broken.draftSnapshotId))).status()
  ).toBe(403);
  expect(
    (
      await page.request.get(dataUrl.replace(first.draftSnapshotId, broken.draftSnapshotId))
    ).status()
  ).toBe(403);
  await publish(broken.draftSnapshotId, first.draftSnapshotId);
  await open();
  await expect(toggle).toBeChecked();
  await expect(body).toHaveAttribute('data-clock', '1.0.0');
  expect((await page.request.get(src)).ok()).toBe(true);
  expect(await (await page.request.get(dataUrl)).json()).toMatchObject({ value: 'Shanghai' });
  const details = page.getByRole('dialog', { name: '应用详情' });
  const update = details.getByRole('button', { name: '更新扩展' });
  const confirm = page.getByRole('dialog', { name: '更新扩展' });
  const direct = row.getByRole('button', { name: /^更新 1\./ });
  await expect(direct).toHaveText('更新 1.0.1');
  await expect(direct.locator('.mar-ui-tag')).toBeVisible();
  const releaseStyle = (el: Element) => {
    const tag = getComputedStyle(el.querySelector('.mar-ui-tag')!);
    return [tag.fontSize, tag.color, tag.backgroundColor, tag.borderColor];
  };
  await direct.click();
  await expect(details).not.toBeVisible();
  await confirm.getByRole('button', { name: '更新扩展' }).click();
  await expect(page.getByText(/更新失败，未更改/)).toBeVisible();
  await expect(body).toHaveAttribute('data-clock', '1.0.0');
  const next = await save(broken.draftSnapshotId, '1.1.0');
  await publish(next.draftSnapshotId, broken.draftSnapshotId);
  await open();
  await expect(row).toContainText('1.1.0');
  await expect(direct).toBeVisible();
  await row.getByRole('button', { name: '工作台时钟' }).click();
  await expect(update.locator('[data-mar-icon="upload"]')).toBeVisible();
  await expect(details).toContainText('当前扩展 1.0.0');
  const downloading = page.waitForEvent('download');
  await details.getByRole('button', { name: '下载 ZIP' }).click();
  const archive = await downloading;
  expect(archive.suggestedFilename()).toBe('工作台时钟-1.1.0.zip');
  expect(prepareMiniAppPackage(await readFile(await archive.path())).manifest.version).toBe(
    '1.1.0'
  );
  await expect(body).toHaveAttribute('data-clock', '1.0.0');
  await update.click();
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(body).toHaveAttribute('data-clock', '1.0.0');
  await page.keyboard.press('Escape');
  await direct.click();
  await confirm.getByRole('button', { name: '更新扩展' }).click();
  await expect(direct).toHaveCount(0);
  await row.getByRole('button', { name: '工作台时钟' }).click();
  await expect(details).toContainText('已是最新版本');
  await expect(body).toHaveAttribute('data-clock', '1.1.0');
  await open();
  await expect(body).toHaveAttribute('data-clock', '1.1.0');
  const readAndDelete = await page.evaluate(async () => {
    const store = (window as unknown as ClockWindow).clockStore;
    const key = 'clock/location';
    const saved = await store.get(key);
    await store.delete(key, { ifRevision: saved.revision });
    return [saved.value, (await store.get(key)).exists];
  });
  expect(readAndDelete).toEqual(['Shanghai', false]);
  await toggle.click();
  await expect(body).not.toHaveAttribute('data-clock', '1.1.0');
  expect(
    await page.evaluate(async () => {
      try {
        await (window as unknown as ClockWindow).clockStore.get('clock/location');
        return false;
      } catch {
        return true;
      }
    })
  ).toBe(true);
  await toggle.click();
  await page.getByRole('button', { name: '启用扩展', exact: true }).click();
  await expect(body).toHaveAttribute('data-clock', '1.1.0');
  const newest = await save(next.draftSnapshotId, '1.2.0');
  await publish(newest.draftSnapshotId, next.draftSnapshotId);
  await page.setViewportSize({ width: 390, height: 844 });
  await open();
  await expect(direct).toHaveText('更新 1.2.0');
  await expect(row).toContainText('当前扩展 1.1.0');
  const settingsStyle = await row.locator('.release').evaluate(releaseStyle);
  await page.goto('/console');
  const launcher = page.locator('.mini-app-launcher');
  const trigger = page
    .locator('.activity-rail')
    .getByRole('button', { name: 'MAR 应用', exact: true });
  await trigger.click();
  const extensions = launcher.getByRole('radio', { name: '扩展', exact: true });
  const clock = launcher.locator('.mini-app-tile').filter({ hasText: '工作台时钟' });
  const showExtensions = async () => {
    await expect(launcher.getByRole('radio', { name: '应用', exact: true })).toBeChecked();
    await expect(clock).toHaveCount(0);
    await extensions.check();
    await expect(clock).toBeVisible();
    await expect(launcher.getByRole('button', { name: '更多操作', exact: true })).toBeVisible();
  };
  await showExtensions();
  await expect(clock).not.toContainText('1.1.0');
  const filter = launcher.getByRole('textbox');
  await filter.fill('not-a-match');
  await expect(clock).toHaveCount(0);
  await expect(launcher.getByText('没有匹配的扩展', { exact: true })).toBeVisible();
  await filter.fill('时钟');
  const upgrade = clock.getByRole('button', { name: '更新 1.2.0' });
  await expect(upgrade).toBeInViewport();
  await expect(upgrade).toHaveText('1.2.0');
  expect(await clock.evaluate(releaseStyle)).toEqual(settingsStyle);
  await launcher.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '进入编辑模式' }).click();
  await expect(filter).toHaveValue('时钟');
  await expect(upgrade).toHaveCount(0);
  await clock.getByRole('button', { name: '工作台时钟的更多操作' }).click();
  await page.getByRole('menuitem', { name: '更新 1.2.0' }).click();
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(body).toHaveAttribute('data-clock', '1.1.0');
  await expect(launcher).toBeHidden();
  await trigger.click();
  await showExtensions();
  const iconBounds = (await clock.locator('.symbol').boundingBox())!;
  const badgeBounds = (await upgrade.locator('.mar-ui-tag').boundingBox())!;
  expect(badgeBounds.x).toBeLessThan(iconBounds.x + iconBounds.width);
  expect(badgeBounds.x + badgeBounds.width).toBeGreaterThan(iconBounds.x + iconBounds.width);
  await expect.poll(() => launcher.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await upgrade.click();
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(body).toHaveAttribute('data-clock', '1.1.0');
  await expect(launcher).toBeHidden();
  await trigger.click();
  await showExtensions();
  await upgrade.click();
  await confirm.getByRole('button', { name: '更新扩展' }).click();
  await expect(body).toHaveAttribute('data-clock', '1.2.0');
  await expect(launcher).toBeHidden();
  await trigger.click();
  await showExtensions();
  await expect(clock).toHaveText('工作台时钟');
  await expect(upgrade).toHaveCount(0);
  await clock.getByRole('button', { name: '工作台时钟', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '配置' })).toContainText('此应用无需配置');
  await page.keyboard.press('Escape');
  await expect(launcher).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 820 });
  await publish(newest.draftSnapshotId, newest.draftSnapshotId, 'unpublish');
  await publish(newest.draftSnapshotId, null);
  expect((await page.request.get(src)).status()).toBe(403);
  expect((await page.request.get(dataUrl)).status()).toBe(403);
  await open();
  await expect(toggle).not.toBeChecked();
  await expect(body).not.toHaveAttribute('data-clock', /.+/);
  await page.goto('about:blank');
});
test('Official extensions load together in the workbench and are skipped on safe launch', async ({
  page,
  owner,
  browser
}) => {
  const directory = process.env['MAR_TEST_EXTENSION_DIR'];
  test.skip(!directory, 'Provide the two official extension packages');
  const { readFile } = await import('node:fs/promises');
  const auth = await owner.headers();
  const api = '/api/experimental/apps';
  const installed: { base: string; snapshotId: string }[] = [];
  for (const name of ['mar-theme', 'mar-bot']) {
    const response = await page.request.post(api + '?creationId=' + randomUUID(), {
      headers: { ...auth, 'content-type': 'application/zip' },
      data: await readFile(join(directory!, name + '.zip'))
    });
    expect(response.status()).toBeLessThan(300);
    const { appId, draftSnapshotId: snapshotId } = await response.json();
    const base = api + '/' + appId;
    expect(
      (
        await page.request.post(base + '/publish', {
          headers: auth,
          data: { snapshotId, expectedPublishedSnapshotId: null }
        })
      ).ok()
    ).toBe(true);
    for (const suffix of ['', 'manifest.webmanifest']) {
      const entry = await page.request.get('/apps/' + appId + '/' + suffix);
      expect(entry.status()).toBe(409);
    }
    installed.push({ base, snapshotId });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  const other = await page.context().newPage();
  await other.goto(owner.origin + '/console?view=conversations');
  for (const name of ['MAR Theme', 'MAR Bot']) {
    const toggle = manager.getByRole('switch', { name: new RegExp(name) });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await page.getByRole('button', { name: '启用扩展', exact: true }).click();
    await expect(toggle).toBeChecked();
  }
  for (const name of ['MAR Theme', 'MAR Bot']) {
    const row = manager.getByRole('listitem').filter({ hasText: name });
    const image = row.locator('img');
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0);
    await image.dispatchEvent('error');
    await expect(row.locator('[data-mar-icon="mini-apps"]')).toBeVisible();
  }
  await expect(manager.getByRole('button', { name: '启用应用' })).toHaveCount(0);
  await expect(other.locator('[data-mar-bot]')).toHaveCount(1);
  const mobile = await browser.newContext({
    storageState: { cookies: await page.context().cookies(), origins: [] },
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  try {
    const tab = await mobile.newPage();
    await tab.goto(owner.origin + '/console?view=management&management=mini-apps');
    const panel = tab.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
    await panel.getByRole('button', { name: '我的应用', exact: true }).click();

    await expect(panel.getByRole('switch', { name: /MAR (Bot|Theme) 扩展/ })).toHaveCount(2);
    await expect(
      panel.getByRole('switch', { name: /MAR (Bot|Theme) 扩展/ }).first()
    ).not.toBeChecked();
    await expect(
      panel.getByRole('switch', { name: /MAR (Bot|Theme) 扩展/ }).last()
    ).not.toBeChecked();
    await expect(tab.locator('[data-mar-bot]')).toHaveCount(0);
  } finally {
    await mobile.close();
  }
  const themeRow = manager.getByRole('listitem').filter({ hasText: 'MAR Theme' });
  await themeRow.getByRole('button', { name: 'MAR Theme', exact: true }).click();
  const info = page.getByRole('dialog', { name: '应用详情' });
  const settings = page.getByRole('dialog', { name: '配置', exact: true });
  const background = page.locator('.console-shell');
  await expect(background).toHaveCSS('background-image', /day[.]webp/);
  const labels = { day: '晴空漫游', night: '星夜漫游', newyear: '新年烟花' };
  const selectSkin = async (skin: keyof typeof labels, overridden = false) => {
    await info.getByRole('button', { name: '配置', exact: true }).click();
    await settings.getByRole('combobox').click();
    await expect(page.getByRole('option')).toHaveText(
      overridden ? ['使用默认值', ...Object.values(labels)] : Object.values(labels)
    );
    await page.getByRole('option', { name: labels[skin], exact: true }).click();
  };
  await selectSkin('night');
  // Change language in another tab while this form has an unsaved selection.
  await other.evaluate(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  const english = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(english.getByText('Skin', { exact: true })).toBeVisible();
  await english.getByRole('combobox').click();
  await expect(page.getByRole('option')).toHaveText([
    'Sunny Day',
    'Starry Night',
    'New Year Fireworks'
  ]);
  await expect(page.getByRole('option', { selected: true })).toHaveText('Starry Night');
  await page.keyboard.press('Escape');
  await other.evaluate(() => localStorage.setItem('mar.locale.v2', 'zh-CN'));
  await expect(settings.getByText('皮肤', { exact: true })).toBeVisible();
  await expect(settings.getByRole('combobox', { name: '皮肤' })).toHaveText('星夜漫游');
  await other.close();
  await settings.getByRole('button', { name: '取消', exact: true }).click();
  await expect(settings).toBeHidden();
  await expect(background).toHaveCSS('background-image', /day[.]webp/);
  let interrupted = false;
  for (const skin of ['night', 'day', 'newyear'] as const) {
    await selectSkin(skin, skin !== 'night');
    if (skin === 'newyear') {
      // Fail only the read after save, not the settings form or the write itself.
      await page.route('**' + installed[0]!.base + '/settings', (route) => {
        if (route.request().method() !== 'GET' || interrupted) return route.continue();
        interrupted = true;
        return route.fulfill({ status: 503 });
      });
    }
    await settings.getByRole('button', { name: '保存', exact: true }).click();
    await expect(background).toHaveCSS('background-image', new RegExp(skin + '[.]webp'));
    await expect(page.locator('html')).toHaveCSS('color-scheme', skin === 'day' ? 'light' : 'dark');
    const expected = {
      day: 'rgb(20, 90, 183)',
      night: 'rgb(144, 186, 255)',
      newyear: 'rgb(255, 168, 149)'
    }[skin];
    const colors = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.borderTop = 'var(--mar-drop-indicator-width) solid var(--mar-drop-indicator)';
      probe.style.color = 'var(--mar-conversation-activity-fg)';
      document.body.append(probe);
      const { borderTop, color } = getComputedStyle(probe);
      probe.remove();
      return { borderTop, color };
    });
    expect(colors).toEqual({ borderTop: `1px solid ${expected}`, color: expected });
    await background.evaluate(async (el) => {
      const img = new Image();
      img.src = getComputedStyle(el).backgroundImage.slice(5, -2);
      await img.decode();
    });
  }
  // A removed choice can leave an override without an effective value.
  await page.route(
    '**' + installed[0]!.base + '/settings',
    async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.items = [
        {
          key: 'skin',
          overridden: true,
          configured: false,
          value: null,
          field: { type: 'select', label: '皮肤', options: ['使用默认值'] }
        }
      ];
      await route.fulfill({ response, json });
    },
    { times: 1 }
  );
  await info.getByRole('button', { name: '配置', exact: true }).click();
  const picker = settings.getByRole('combobox', { name: '皮肤' });
  await picker.click();
  await expect(page.getByRole('option', { selected: true })).toHaveCount(0);
  await expect(page.getByRole('option')).toHaveText(['↺ 使用默认值', '使用默认值']);
  await page.getByRole('option', { name: '↺ 使用默认值', exact: true }).click();
  await expect(picker).toHaveText('↺ 使用默认值');
  await expect(settings.getByRole('button', { name: '保存', exact: true })).toBeEnabled();
  await settings.getByRole('button', { name: '取消', exact: true }).click();
  await expect(settings).toBeHidden();
  await info.getByRole('button', { name: '配置', exact: true }).click();
  await expect(picker).toHaveText(labels.newyear);
  await expect(settings.getByText(/清除覆盖|保存后清除/)).toHaveCount(0);
  await picker.click();
  await page.getByRole('option', { name: '使用默认值', exact: true }).click();
  await expect(picker).toHaveText('使用默认值');
  await settings.getByRole('button', { name: '保存', exact: true }).click();
  await expect(background).toHaveCSS('background-image', /day[.]webp/);
  await selectSkin('newyear');
  await settings.getByRole('button', { name: '保存', exact: true }).click();
  await expect(background).toHaveCSS('background-image', /newyear[.]webp/);
  expect(interrupted).toBe(true);
  await page.goto('/console?view=conversations');
  const shell = page.locator('.console-shell:not(.console-shell--gate)');
  const bot = page.locator('[data-mar-bot]');
  for (const mode of ['dark', 'daylight']) {
    await page.evaluate((theme) => localStorage.setItem('mar.theme', theme), mode);
    const response = page.waitForResponse((r) => r.url().includes('/api/me/usage/overview?'));
    await page.reload();
    await expect(shell).toHaveCSS('background-image', /newyear[.]webp/);
    await expect(bot).toHaveCount(1);
    await shell.evaluate(async (el) => {
      const img = new Image();
      img.src = getComputedStyle(el).backgroundImage.slice(5, -2);
      await img.decode();
      await document.fonts.ready;
    });
    await page.screenshot({
      path: join(directory!, 'newyear-' + mode + '.png'),
      animations: 'disabled'
    });
    await expect(bot.locator('button#pet')).toHaveCount(1);
    await bot.locator('button#pet').click();
    expect((await response).status()).toBe(200);
    await expect(bot.locator('#inbox .stats span').first()).toHaveText('今天');
    await expect(bot.locator('#inbox .stats span')).toHaveCount(6);
    await expect(bot.locator('#inbox .stats span').nth(3)).toHaveText('七天');
    await page.screenshot({
      path: join(directory!, 'newyear-' + mode + '-bubble.png'),
      animations: 'disabled'
    });
    await bot.locator('button#pet').press('Escape');
    await expect(bot.locator('#inbox .stats')).toBeHidden();
  }
  await test.step('Bot checks the shared order guard for runs and target notifications', async () => {
    const now = Date.now();
    const models = ['First', 'Second'].map((name, index) => ({
      name,
      id: String(index),
      modelId: name,
      protocol: 'OPENAI_RESPONSES',
      reasoningEfforts: ['medium'],
      defaultReasoningEffort: 'medium'
    }));
    await page.route('**/api/mar-agent/models', (r) => r.fulfill({ json: { models } }));
    await page.route('**/api/notifications', (r) =>
      r.fulfill({
        json: {
          notifications: [
            {
              id: 'bot-notice',
              kind: 'schedule',
              title: 'Bot target',
              message: 'Review this task',
              createdAt: now,
              updatedAt: now,
              expiresAt: now + 300000,
              read: true,
              target: {
                targetType: 'SCHEDULED_TASK',
                nodeId: 'node-1',
                workspaceId: 'workspace-1',
                taskId: 'task-1',
                taskName: 'Review',
                reference: { kind: 'occurrence', id: 'attempt-1' }
              }
            }
          ],
          recentRuns: [
            {
              nodeId: 'node-1',
              workspaceId: 'workspace-1',
              sessionId: 'session-1',
              sessionTitle: 'Bot review',
              runId: 'run-1',
              runner: 'codex',
              status: 'RUNNING',
              createdAt: now,
              startedAt: now,
              completedAt: null,
              sortAt: now,
              updatedAt: now,
              version: 1
            }
          ]
        }
      })
    );
    await page.goto('/console?view=settings');
    await page.getByRole('button', { name: '我的模型顺序', exact: true }).click();
    const editor = page.getByTestId('personal-model-order');
    const openRun = async () => {
      await bot.locator('button#pet').click();
      await bot.locator('#inbox nav button').last().click();
      await bot.locator('#inbox article button').filter({ hasText: 'Bot review' }).click();
    };
    await editor.getByRole('button', { name: '调整我的顺序' }).click();
    await editor.getByRole('button', { name: '向上移动 Second' }).click();
    await openRun();
    const dialog = page.locator('.mar-message-box');
    await expect(dialog).toHaveCount(1);
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(editor.getByRole('listitem').first()).toContainText('Second');
    const gate = Promise.withResolvers<void>();
    let writes = 0;
    await page.route('**/api/mar-agent/models/order', async (r) => {
      writes++;
      await gate.promise;
      await r.fulfill({ status: 204 });
    });
    try {
      await editor.getByRole('button', { name: '保存排序' }).click();
      await expect.poll(() => writes).toBe(1);
      await openRun();
      await expect(editor.getByRole('button', { name: '保存排序' })).toBeDisabled();
      await expect(dialog).toHaveCount(0);
    } finally {
      gate.resolve();
    }
    await expect(editor.getByRole('button', { name: '调整我的顺序' })).toBeVisible();
    expect(writes).toBe(1);
    await editor.getByRole('button', { name: '调整我的顺序' }).click();
    await editor.getByRole('button', { name: '向上移动 Second' }).click();
    const lookup = '**/api/agent-sessions/session-1?nodeId=node-1';
    await page.route(lookup, (r) =>
      r.fulfill({ status: 404, json: { code: 'SESSION_NOT_FOUND', message: 'Session not found' } })
    );
    await openRun();
    const failed = page.waitForResponse(
      (r) => r.url().endsWith('session-1?nodeId=node-1') && r.status() === 404
    );
    await dialog.getByRole('button', { name: '放弃修改' }).click();
    await failed;
    await expect(editor.getByRole('listitem').first()).toContainText('Second');
    await expect(editor.getByRole('button', { name: '保存排序' })).toBeEnabled();
    await page.unroute(lookup);
    const delayed = Promise.withResolvers<void>();
    await page.route(
      lookup,
      async (r) => {
        await delayed.promise;
        await r.fulfill({ json: { session: { id: 'session-1', workspaceId: 'workspace-1' } } });
      },
      { times: 1 }
    );
    await openRun();
    const oldRequest = page.waitForRequest((r) => r.url().endsWith('session-1?nodeId=node-1'));
    try {
      await dialog.getByRole('button', { name: '放弃修改' }).click();
      await oldRequest;
      await page
        .getByRole('navigation', { name: '设置菜单' })
        .getByRole('button', { name: '外观', exact: true })
        .click();
      await dialog.getByRole('button', { name: '取消' }).click();
    } finally {
      delayed.resolve();
    }
    const resolved = await (await oldRequest).response();
    expect(resolved?.ok()).toBe(true);
    await resolved!.finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    );
    await expect(editor.getByRole('listitem').first()).toContainText('Second');
    await expect(editor.getByRole('button', { name: '保存排序' })).toBeEnabled();
    const pending = Promise.withResolvers<void>();
    await page.route(lookup, async (r) => {
      await pending.promise;
      await r.fulfill({ json: { session: { id: 'session-1', workspaceId: 'workspace-1' } } });
    });
    await openRun();
    const read = page.waitForRequest((r) => r.url().endsWith('session-1?nodeId=node-1'));
    await dialog.getByRole('button', { name: '放弃修改' }).click();
    try {
      await read;
      await editor.getByRole('button', { name: '向下移动 Second' }).click();
    } finally {
      pending.resolve();
    }
    await page.unroute(lookup);
    await expect(editor.getByRole('listitem').first()).toContainText('First');
    await editor.getByRole('button', { name: '向上移动 Second' }).click();
    const openNotice = async () => {
      await bot.locator('button#pet').click();
      await bot.locator('#inbox nav button').first().click();
      await bot.locator('#inbox article button').filter({ hasText: 'Bot target' }).click();
    };
    await openNotice();
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(editor.getByRole('listitem').first()).toContainText('Second');
    await page.route('**/api/automation-runs/attempt-1?*', (r) =>
      r.fulfill({
        json: {
          occurrence: {
            occurrenceId: 'attempt-1',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            taskId: 'task-1',
            taskName: 'Review',
            status: 'FAILED',
            createdAt: now
          }
        }
      })
    );
    await openNotice();
    await dialog.getByRole('button', { name: '放弃修改' }).click();
    await expect(page).toHaveURL(/view=automations/);
    await expect(editor).not.toBeAttached();
    await expect(dialog).toHaveCount(0);
    await page.unroute('**/api/automation-runs/attempt-1?*');
    await page.unroute('**/api/notifications');
    await page.unroute('**/api/mar-agent/models');
    await page.unroute('**/api/mar-agent/models/order');
  });
  await page.goto('/console?extensions=off');
  await expect(shell).toBeVisible();
  await expect(bot).toHaveCount(0);
  await expect(shell).toHaveCSS('background-image', 'none');
  await page.goto('/console?view=conversations');
  await expect(bot).toHaveCount(1);
  const { base, snapshotId } = installed[1]!;
  const release = async (action: string, expectedPublishedSnapshotId: string | null) => {
    const res = await page.request.post(base + '/' + action, {
      headers: await owner.headers(),
      data: { snapshotId, expectedPublishedSnapshotId }
    });
    expect(res.ok()).toBe(true);
  };
  await release('publish', null);
  await page.reload();
  await expect(bot).toHaveCount(1);
  await release('unpublish', snapshotId);
  await release('publish', null);
  await page.goto('/console?view=management&management=mini-apps');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  await expect(manager.getByRole('listitem').filter({ hasText: 'MAR Bot' })).toBeVisible();
  const theme = manager.getByRole('listitem').filter({ hasText: 'MAR Theme' });
  await expect(theme).toBeVisible();
  await expect(manager.getByRole('switch', { name: /MAR Bot/ })).not.toBeChecked();
  await expect(manager.getByRole('switch', { name: /MAR Theme/ })).toBeChecked();
  await theme.getByRole('button', { name: 'MAR Theme', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '应用详情' });
  await expect(detail.getByRole('switch')).toBeChecked();
  await expect(detail).not.toContainText('分享链接');
  await detail.getByRole('switch').click();
  await expect(detail.getByRole('switch')).not.toBeChecked();
  await expect(theme).toBeVisible();
  await detail.getByRole('switch').click();
  await page.getByRole('button', { name: '启用扩展', exact: true }).click();
  await expect(detail.getByRole('switch')).toBeChecked();
  await page.keyboard.press('Escape');
  await theme.getByRole('switch').click();
  await expect(theme.getByRole('switch')).not.toBeChecked();
  await expect(background).toHaveCSS('background-image', 'none');
  await expect(theme).toBeVisible();
  await expect(bot).toHaveCount(0);
  for (const { base } of installed)
    expect((await page.request.delete(base, { headers: await owner.headers() })).status()).toBe(
      204
    );
});
test('Workbench debugging grants share a page across navigation and reject concurrent or stale commands', async ({
  owner,
  page
}) => {
  test.setTimeout(60000);
  const headers = await owner.headers();
  const token = await page.request.post('/api/node-registration-tokens', {
    headers,
    data: { displayName: 'Operator test' }
  });
  expect(token.ok()).toBe(true);
  const root = await mkdtemp(join(tmpdir(), 'mar-op-'));
  const project = join(root, 'project');
  await mkdir(project);
  const server = new URL(owner.origin);
  server.port = process.env['MAR_E2E_SERVER_PORT'] ?? String(Number(server.port) + 1);
  const env = {
    HOME: process.env['HOME'],
    CODEX_HOME: process.env['CODEX_HOME'],
    XDG_DATA_HOME: process.env['XDG_DATA_HOME']
  };
  process.env['HOME'] = root;
  process.env['CODEX_HOME'] = join(root, '.codex');
  process.env['XDG_DATA_HOME'] = join(root, 'data');
  const connector = new NodeConnector({
    configPath: join(root, 'node.json'),
    config: {
      serverUrl: server.origin,
      allowedRoots: [root],
      dataDirectory: join(root, 'data'),
      registrationToken: (await token.json()).token
    },
    capabilities: unavailableCapabilities(),
    reconnect: true,
    database: new NodeDatabase(':memory:', 'operator')
  });
  const { operator: control, runtime } = connector as unknown as {
    operator: WorkbenchOperatorControl;
    runtime: NodeRuntimeState;
  };
  const user = 1;
  try {
    await connector.start();
    let nodeId = '';
    await expect
      .poll(async () => {
        const res = await page.request.get('/api/nodes');
        nodeId =
          (await res.json()).nodes.find(
            (n: { displayName: string; connected: boolean }) =>
              n.connected && n.displayName === 'Operator test'
          )?.id ?? '';
        return nodeId;
      })
      .not.toBe('');
    const ws = await page.request.post('/api/workspaces', {
      headers,
      data: { nodeId, path: project }
    });
    expect(ws.status()).toBe(201);
    const workspace = (await ws.json()).workspace;
    const { openJsonlSessionStore } = await import('../../mar-agent/dist/session-store.js');
    const store = await openJsonlSessionStore(root);
    async function seed(customTitle: string, prompt: string) {
      const { id } = await store.createSession({ workspace: project, title: customTitle });
      const turnId = randomUUID();
      await store.append(id, {
        type: 'turn.user',
        turnId,
        executionId: turnId,
        payload: { prompt, clientMessageId: turnId }
      });
      await store.append(id, {
        type: 'execution.completed',
        turnId,
        executionId: turnId,
        payload: {
          type: 'execution.completed',
          turnId,
          executionId: turnId,
          sessionId: id,
          eventId: randomUUID(),
          timestamp: new Date().toISOString(),
          sequence: 1
        }
      });
      return runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: project,
        externalSessionId: id,
        nativeControl: 'MAR_MANAGED',
        customTitle
      });
    }
    const session = await seed('Operator sample', '请检查工作台的页面切换和操作反馈。');
    const peer = await seed('Review notes', '整理本周的发布说明，列出上线前需要检查的事项。');
    await store.close();
    const target = { nodeId, workspaceId: workspace.id, sessionId: session.id };
    const path = '/api/workbench/operator';
    async function tab(p: typeof page) {
      const id = Promise.withResolvers<string>();
      const events: string[] = [];
      p.on('websocket', (socket) =>
        socket.on('framereceived', ({ payload }) => {
          if (typeof payload !== 'string' || !payload.startsWith('{')) return;
          const data = JSON.parse(payload);
          if (data.type === 'workbench.ready') id.resolve(data.workbenchConnectionId);
          if (data.type === 'operator.call') events.push(data.requestId);
        })
      );
      await p.goto(
        owner.origin +
          '/console?node=' +
          nodeId +
          '&workspace=' +
          workspace.id +
          '&session=' +
          session.id
      );
      return { connectionId: await id.promise, events };
    }
    await page.addInitScript(() => {
      window.WebSocket = class extends WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          this.addEventListener('message', (event) => {
            if (typeof event.data === 'string' && event.data.includes('"workbench.ready"'))
              Object.assign(window, { disconnectTestTab: () => this.close() });
          });
        }
      };
    });
    const first = await tab(page);
    const secondPage = await page.context().newPage();
    const second = await tab(secondPage);
    const bind = async (connectionId: string) =>
      page.request.post(path, { headers: await owner.headers(), data: { connectionId, target } });
    const tree = page.locator('.workspace-tree');
    await tree.getByRole('button', { name: 'Operator test', exact: true }).click({ timeout: 5000 });
    await tree.getByRole('button', { name: 'project', exact: true }).click({ timeout: 5000 });
    await page
      .locator('.session-list .session-link')
      .filter({ hasText: 'Operator sample' })
      .click({ timeout: 5000 });
    const title = page.locator('.conversation-title-button').filter({ hasText: 'Operator sample' });
    const peerRow = page.locator('.session-list .session-link').filter({ hasText: 'Review notes' });
    await peerRow.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '允许调试工作台' }).click();
    await expect(page.getByRole('dialog')).toContainText('Review notes');
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
    await expect(title).toBeVisible();
    await title.click();
    const allow = page.getByRole('menuitem', { name: '允许调试工作台' });
    await allow.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Operator sample');
    await expect(dialog).toContainText('此浏览器');
    await expect(dialog).not.toContainText(session.id);
    const bound = () =>
      page.waitForResponse((r) => r.url().endsWith(path) && r.ok(), { timeout: 12000 });
    const [initial] = await Promise.all([
      bound(),
      dialog.getByRole('button', { name: '允许调试工作台' }).click()
    ]);
    const terminal = initial.request().postDataJSON().terminalId;
    expect(terminal).toBeTruthy();
    await expect(page.locator('.operator-status')).toHaveCount(0);
    expect((await bind(second.connectionId)).status()).toBe(409);
    expect(
      await control.local(user, workspace.id, 'wrong', randomUUID(), tmpdir())
    ).toBeUndefined();
    const lease = await control.local(user, workspace.id, session.id, randomUUID(), tmpdir());
    expect(lease).toBeDefined();
    try {
      const cli = async (...args: string[]) =>
        JSON.parse(
          (
            await promisify(execFile)('mar-workbench', args, {
              env: {
                ...lease!.environment,
                PATH: lease!.environment.PATH + ':' + process.env['PATH']
              },
              timeout: 8000
            })
          ).stdout
        );
      expect((await cli('describe')).authorized).toEqual(target);
      expect(first.events).toHaveLength(1);
      const status = page.locator('.operator-status');
      await expect(status).toContainText('Operator sample');
      const peerSelector = `[data-session-id="${peer.id}"] .session-link`;
      const ownSelector = `[data-session-id="${session.id}"] .session-link`;
      await page.locator(peerSelector).click();
      expect(await cli('describe')).toMatchObject({ authorized: target, sessionId: peer.id });
      await cli('click', '--selector', ownSelector);
      await expect(title).toBeVisible();
      await cli('click', '--selector', peerSelector);
      const peerTitle = page
        .locator('.conversation-title-button')
        .filter({ hasText: 'Review notes' });
      await expect(peerTitle).toBeVisible();
      await expect(page.locator('.composer-input')).toBeEditable();
      const text = '请检查发布说明，标注还需要补充的步骤。';
      await cli('fill', '--selector', '.composer-input', '--value', text);
      const capture = async (name: string) => {
        const dir = process.env['MAR_OPERATOR_SCREENSHOTS'];
        if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' });
      };
      await capture('operate');
      if (process.env['MAR_OPERATOR_SCREENSHOTS']) {
        const before = page.viewportSize()!;
        await page.setViewportSize({ width: 390, height: 844 });
        await cli('describe');
        await capture('mobile');
        await page.setViewportSize(before);
        const expand = page.getByRole('button', { name: '展开侧栏', exact: true });
        if (await expand.isVisible()) await expand.click();
      }
      const sent = page.waitForRequest(
        (r) =>
          r.url().endsWith('/api/agent-sessions/' + peer.id + '/messages') && r.method() === 'POST',
        { timeout: 5000 }
      );
      await page.route('**/api/agent-sessions/' + peer.id + '/messages', (route) =>
        route.fulfill({
          json: {
            session: peer,
            run: {
              id: randomUUID(),
              sessionId: peer.id,
              workspaceId: workspace.id,
              status: 'SUCCEEDED',
              recoveryState: 'NONE',
              clientMessageId: route.request().postDataJSON().clientMessageId
            },
            delivery: 'STARTED'
          }
        })
      );
      await cli('click', '--selector', '.composer-send-button');
      expect((await sent).postDataJSON().content).toBe(text);
      expect(await cli('describe')).toMatchObject({
        authorized: target,
        sessionId: peer.id,
        runStatus: 'SUCCEEDED'
      });
      await peerTitle.click();
      await allow.click();
      const [peerBound] = await Promise.all([
        bound(),
        dialog.getByRole('button', { name: '允许调试工作台' }).click()
      ]);
      expect(peerBound.request().postDataJSON().terminalId).toBe(terminal);
      const another = await control.local(user, workspace.id, peer.id, randomUUID(), tmpdir());
      expect(another).toBeDefined();
      try {
        const otherCli = () =>
          promisify(execFile)('mar-workbench', ['describe'], {
            env: {
              ...another!.environment,
              PATH: another!.environment.PATH + ':' + process.env['PATH']
            },
            timeout: 8000
          });
        const start = first.events.length;
        const wait = cli('wait-for', '--selector', '#after-operator-wait', '--timeout', '5000');
        await expect.poll(() => first.events.length).toBeGreaterThan(start);
        await expect(otherCli()).rejects.toThrow('OPERATOR_BUSY');
        await page.evaluate(() => {
          const el = document.createElement('button');
          el.id = 'after-operator-wait';
          el.innerText = 'ready';
          document.body.append(el);
        });
        await wait;
        expect(JSON.parse((await otherCli()).stdout).authorized.sessionId).toBe(peer.id);
        await expect(status).toContainText('Review notes');
        await status.getByRole('button', { name: '撤销授权' }).click();
        await expect(otherCli()).rejects.toThrow('revoked');
      } finally {
        await another?.close();
      }
      await cli('click', '--selector', ownSelector);
      await expect(title).toBeVisible();
      expect((await cli('describe')).authorized).toEqual(target);

      await page.getByRole('radio', { name: '对话', exact: true }).check({ timeout: 3500 });
      await page
        .getByRole('button', { name: '新建对话', exact: true })
        .first()
        .click({ timeout: 4000 });
      expect(await cli('describe')).toMatchObject({ authorized: target, page: 'conversations' });
      await capture('chat');
      for (const name of ['管理', '工作']) {
        await page
          .locator('.activity-rail')
          .getByRole('button', { name, exact: true })
          .first()
          .click({ timeout: 4000 });
        expect((await cli('describe')).authorized).toEqual(target);
        if (name === '管理') await capture('management');
      }
      await page.getByRole('tab', { name: /project/ }).click({ timeout: 4000 });
      await page.locator(ownSelector).click({ timeout: 4000 });
      await expect(title).toBeVisible();
      const directory = process.env['MAR_TEST_EXTENSION_DIR'];
      if (directory)
        for (const name of ['mar-theme', 'mar-bot']) {
          const upload = async (url: string, data: Buffer) => {
            const res = await page.request.post('/api/experimental/apps' + url, {
              headers: { ...(await owner.headers()), 'content-type': 'application/zip' },
              data
            });
            expect(res.ok()).toBe(true);
            return res.json();
          };
          const bytes = await readFile(join(directory, name + '.zip'));
          const { appId, draftSnapshotId } = await upload('?creationId=' + randomUUID(), bytes);
          const before = await cli('extension', 'preview', appId, '--snapshot', draftSnapshotId);
          expect(before.instanceId).toBeTruthy();
          expect(await cli('extension', 'preview', appId, '--snapshot', draftSnapshotId)).toEqual(
            before
          );
          const shell = page.locator('.console-shell');
          const pet = page.locator('[data-mar-bot]');
          if (name === 'mar-theme') await expect(shell).toHaveCSS('background-image', /day[.]webp/);
          else await expect(pet).toHaveCount(1);
          const files = new Map(prepareMiniAppPackage(bytes).files);
          const file = name === 'mar-theme' ? 'theme.css' : 'extension.js';
          files.set(file, Buffer.concat([files.get(file)!, Buffer.from('\n/* next draft */')]));
          const updated = await upload(
            '/' + appId + '/snapshots?expectedDraftSnapshotId=' + draftSnapshotId,
            exportMiniAppPackage({ files })
          );
          const next = await cli(
            'extension',
            'preview',
            appId,
            '--snapshot',
            updated.draftSnapshotId
          );
          expect(next.instanceId).not.toBe(before.instanceId);
          if (name === 'mar-bot') await expect(pet).toHaveCount(1);
          expect((await cli('describe')).extensions).toMatchObject([
            { source: 'agent', snapshotId: updated.draftSnapshotId }
          ]);
          await cli('extension', 'stop', appId, '--instance', next.instanceId);
          await expect(pet).toHaveCount(0);
          await expect(shell).toHaveCSS('background-image', 'none');
          expect(
            (
              await page.request.delete('/api/experimental/apps/' + appId, {
                headers: await owner.headers()
              })
            ).status()
          ).toBe(204);
        }
      expect(second.events).toEqual([]);
      const channel = (
        connector as unknown as { controlChannel: { connection(): { terminate(): void } } }
      ).controlChannel;
      const reconnect = bound();
      channel.connection().terminate();
      await reconnect;
      await test.step('Node reconnect', async () => {
        expect((await cli('describe')).authorized).toEqual(target);
      });
      const [recovered] = await Promise.all([
        bound(),
        page.evaluate(() =>
          (window as unknown as { disconnectTestTab(): void }).disconnectTestTab()
        )
      ]);
      const oldBinding = (await recovered.json()).bindingId;
      expect(oldBinding).toBeTruthy();
      await test.step('Workbench reconnect', async () => {
        expect((await cli('describe')).authorized).toEqual(target);
      });
      expect(second.events).toEqual([]);
      const [refreshed] = await Promise.all([bound(), page.reload()]);
      expect(refreshed.request().postDataJSON().terminalId).toBe(terminal);
      expect((await refreshed.json()).bindingId).not.toBe(oldBinding);
      await page.request.delete(path + '/' + oldBinding, { headers: await owner.headers() });
      await test.step('Tab reload', async () => {
        expect((await cli('describe')).authorized).toEqual(target);
      });
      await title.click();
      await expect(page.getByRole('menuitem', { name: '撤销调试授权' })).toBeVisible();
      await page.keyboard.press('Escape');
      const shared = await control.local(user, workspace.id, session.id, randomUUID(), tmpdir());
      expect(shared).toBeDefined();
      const uploadPreview = await page.request.post(
        '/api/experimental/apps?creationId=' + randomUUID(),
        {
          headers: { ...(await owner.headers()), 'content-type': 'application/zip' },
          data: exportMiniAppPackage({
            files: new Map([
              [
                'app.json',
                Buffer.from(
                  JSON.stringify({ name: 'Shared preview', extension: { entry: 'shared.css' } })
                )
              ],
              ['shared.css', Buffer.from(':root{--shared-preview:active}')]
            ])
          })
        }
      );
      expect(uploadPreview.ok()).toBe(true);
      const { appId, draftSnapshotId } = await uploadPreview.json();
      try {
        const { stdout } = await promisify(execFile)(
          'mar-workbench',
          ['extension', 'preview', appId, '--snapshot', draftSnapshotId],
          {
            env: {
              ...shared!.environment,
              PATH: shared!.environment.PATH + ':' + process.env['PATH']
            },
            timeout: 8000
          }
        );
        const instance = JSON.parse(stdout).instanceId;
        const resource = `/api/experimental/apps/${appId}/extensions/${user}/${draftSnapshotId}/${instance}/shared.css`;
        const exit = page.locator('.preview-controls').getByRole('button', { name: '退出预览' });
        await expect(exit).toBeVisible();
        await capture('preview');
        const otherTree = secondPage.locator('.workspace-tree');
        const otherNode = otherTree.getByRole('button', { name: 'Operator test', exact: true });
        if ((await otherNode.getAttribute('aria-expanded')) !== 'true') await otherNode.click();
        await otherTree.getByRole('button', { name: 'project', exact: true }).click();
        const row = secondPage
          .locator('.session-list .session-link')
          .filter({ hasText: 'Operator sample' });
        await row.click({ button: 'right' });
        const menu = secondPage.getByRole('menu').filter({ hasText: '撤销调试授权' });
        await expect(menu).not.toContainText(session.id);
        await expect(menu.getByRole('menuitem', { name: '允许调试工作台' })).toHaveCount(0);
        await menu.getByRole('menuitem', { name: '撤销调试授权' }).click();
        await expect(cli('describe')).rejects.toThrow('revoked');
        await title.click();
        await expect(allow).toBeVisible();
        await page.keyboard.press('Escape');
        await row.click({ button: 'right' });
        await expect(secondPage.getByRole('menuitem', { name: '允许调试工作台' })).toBeVisible();
        await secondPage.keyboard.press('Escape');
        // Both tabs share the last workspace selection. Restore the same session before reload.
        await row.click();
        await expect(secondPage.locator('.conversation-title-button')).toContainText(
          'Operator sample'
        );
        await expect
          .poll(
            async () =>
              !!(await page.evaluate(() =>
                getComputedStyle(document.documentElement).getPropertyValue('--shared-preview')
              ))
          )
          .toBe(true);
        expect((await page.request.get(resource)).status()).toBe(200);
        await exit.click();
        await expect(exit).toHaveCount(0);
        await expect.poll(async () => (await page.request.get(resource)).status()).toBe(403);
      } finally {
        await shared?.close();
      }
      await page.reload();
      await title.click();
      await expect(allow).toBeVisible();
      await expect
        .poll(async () => {
          const stale = await control.local(user, workspace.id, session.id, randomUUID(), tmpdir());
          await stale?.close();
          return !!stale;
        })
        .toBe(false);
    } finally {
      await lease?.close();
      await secondPage.close();
    }
  } finally {
    if (!page.isClosed()) await page.goto('about:blank');
    await connector.stop();
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
