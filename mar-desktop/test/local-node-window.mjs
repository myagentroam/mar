import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import test from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
test('local-only installer follows event-first progress, background and removal boundaries', async () => {
  const browser = await chromium.launch();
  const dir = resolve('test/runs', randomUUID());
  await mkdir(dir, { recursive: true });
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      const page = await browser.newPage({
        viewport: { width: 680, height: 620 },
        colorScheme: locale === 'zh-CN' ? 'dark' : 'light'
      });
      await page.addInitScript((locale) => {
        const state = {
          available: true,
          items: [],
          machine: 'My PC',
          server: 'https://team.example/'
        };
        const publish = () =>
          window.sendNodes({ ...state, items: state.items.map((item) => ({ ...item })) });
        window.sameNames = () => {
          state.items.unshift({ ...state.items[0], id: '2', username: 'Other' });
          publish();
        };
        window.removeDuplicate = () => {
          state.items.shift();
          publish();
        };
        window.publish = publish;
        window.localDesktop = {
          whenAttached: async () => {},
          init: async () => ({
            locale,
            t: {},
            colors:
              locale === 'zh-CN'
                ? {
                    dark: true,
                    page: '#101427',
                    panel: '#1a2240',
                    chrome: '#161c38',
                    text: '#eef2ff',
                    accent: '#608cff'
                  }
                : undefined
          }),
          onPalette: (notify) => {
            window.changePalette = notify;
          },
          onNodeConfirm: (callback) => {
            window.confirmNode = callback;
          },
          listenNodes: (f) => {
            window.sendNodes = f;
          },
          manage: async (c) => {
            if (c.kind === 'refresh' && !window.finishRead) {
              await new Promise((resolve) => {
                window.finishRead = resolve;
              });
              return undefined;
            }
            if (c.kind === 'owners' && window.readOnly)
              return { ...state, readOnly: true, error: true };
            if (c.kind === 'owners' && window.directoryFailed)
              return {
                ...state,
                owners: { userId: 3, username: 'Sam', organizations: [], unavailable: true }
              };
            if (c.kind === 'owners')
              return {
                ...state,
                owners: {
                  userId: 3,
                  username: 'Sam',
                  organizations:
                    locale === 'zh-CN'
                      ? [
                          {
                            value: 11,
                            label: 'Team',
                            children: [{ value: 12, label: 'QA', children: [] }]
                          }
                        ]
                      : []
                }
              };
            if (c.kind === 'pick' && state.items.length) return { ...state, directory: 'C:\\Work' };
            if (c.kind === 'pick') return { ...state, directory: 'D:\\Projects' };
            if (
              c.kind === 'install' ||
              c.settings?.roots ||
              c.settings?.admin !== undefined ||
              c.action === 'remove'
            ) {
              const accepted = await window.confirmNode({
                title: 'Node operation',
                detail: state.server + '\nMy PC 2',
                button: 'Apply',
                danger: c.action === 'remove'
              });
              if (!accepted) return { ...state, cancelled: true };
              if (c.action === 'remove') window.removed = true;
            }
            if (c.kind === 'install') {
              window.installCommand = c;
              state.items = [
                {
                  ...c.selection,
                  id: '1',
                  version: '0.20.9',
                  username: 'Sam',
                  stage: 'runtime',
                  canCancel: true,
                  history: [],
                  bytes: 1048576,
                  total: 4194304,
                  speed: 100000
                }
              ];
              publish();
              return { ...state, created: '1' };
            }
            if (c.kind === 'settings') {
              window.edit = c;
              // IPC returns a new snapshot, not a live reference to the original edit baseline.
              state.items[0] = { ...state.items[0], ...c.settings };
              if (window.restartFailed) {
                window.restartFailed = false;
                state.items[0].running = false;
                publish();
                return structuredClone({ ...state, error: true });
              }
              return { ...state, saved: true };
            }
            if (c.kind === 'background') window.background = true;
            return state;
          }
        };
        window.registerPermission = () => {
          Object.assign(state.items[0], {
            stage: 'launchPermission',
            canCancel: false,
            history: []
          });
          publish();
        };
        window.notConfirmed = () => {
          Object.assign(state.items[0], {
            stage: 'failed',
            issue: 'connect',
            history: [
              '2026-12-27T15:10:13.929Z queued',
              '2026-12-27T15:12:19.413Z failed onlineCheck HTTP=503'
            ],
            running: true,
            nodeId: 'n',
            manageable: true
          });
          publish();
        };
        window.legacyStopped = () => {
          Object.assign(state.items[0], {
            stage: 'ready',
            running: false,
            issue: 'incompatible',
            nodeId: 'n',
            manageable: true
          });
          publish();
        };
        window.finish = () => {
          delete state.items[0].issue;
          state.items[0].stage = 'ready';
          state.items[0].running = true;
          state.items[0].nodeId = 'n';
          state.items[0].manageable = true;
          state.items[0].connectionConfirmedAt = new Date().toISOString();
          publish();
        };
        window.preflightFailed = () => {
          state.items[0].stage = 'check';
          publish();
          Object.assign(state.items[0], {
            stage: 'failed',
            issue: 'repairUnavailable',
            history: ['2026-12-27T15:12:19.413Z failed registry TIMEOUT'],
            running: false,
            manageable: true
          });
          publish();
        };
      }, locale);
      await page.goto(pathToFileURL(resolve('dist/index.html')).href + '?embedded#nodes');
      const loading = page.getByRole('status').locator('[data-mar-icon="loading-action"]');
      await expect(loading).toBeVisible({ timeout: 1200 });
      await expect(loading).toHaveAttribute('aria-hidden', 'true');
      await expect(page.getByRole('status')).toHaveText(
        locale === 'zh-CN' ? '加载中…' : 'Loading…'
      );
      await page.screenshot({ path: dir + '/' + locale + '-loading.png' });
      await page.evaluate(() => window.finishRead());
      await expect(loading).toHaveCount(0);
      await page.getByRole('button', { name: /^(Retry|重试)$/ }).click({ timeout: 1200 });
      const empty = page.locator('.nodes .empty-state');
      await expect(empty).toHaveText(locale === 'zh-CN' ? '暂无本机节点。' : 'No local nodes yet.');
      await expect(empty).toHaveCSS('text-align', 'center');
      await expect(page.locator('.nodes header p')).toHaveText(
        locale === 'zh-CN'
          ? '仅显示当前 Windows 用户通过 Desktop 安装的节点。'
          : 'Only nodes installed by Desktop for the current Windows user are shown.'
      );
      const install = page.locator('.mar-ui-dialog__footer .mar-ui-button--primary');
      await expect(page.locator('.mar-ui-dialog__footer')).toHaveCSS('border-top-style', 'solid');
      await expect(install.locator('svg')).toHaveCount(0);
      const action = await install.boundingBox(),
        bar = await page.locator('.mar-ui-dialog__footer').boundingBox();
      expect(action.height).toBe(32);
      expect(action.width).toBeGreaterThanOrEqual(64);
      expect(Math.abs(action.x + action.width - bar.x - bar.width)).toBeLessThan(1);
      await expect(page.locator('.nodes header .primary')).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveAccessibleName(
        locale === 'zh-CN' ? '本机节点' : 'Local nodes'
      );
      if (locale === 'zh-CN') {
        const original = await install.evaluate((el) => getComputedStyle(el).backgroundColor);
        await page.evaluate(async () => {
          const { colors } = await window.localDesktop.init();
          window.changePalette({
            ...colors,
            ui: {
              '--mar-ui-primary-button-bg': '#ffab91',
              '--mar-ui-primary-button-fg': '#241008',
              '--mar-ui-primary-button-hover': '#ffcabb',
              '--mar-ui-primary-button-active': '#ed9273',
              '--mar-ui-primary-button-border': '#00000000'
            }
          });
        });
        await expect(install).toHaveCSS('background-color', 'rgb(255, 171, 145)');
        await expect(install).toHaveCSS('color', 'rgb(36, 16, 8)');
        await expect(install).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
        await page.screenshot({ path: dir + '/custom-primary.png' });
        await install.hover();
        await expect(install).toHaveCSS('background-color', 'rgb(255, 202, 187)');
        await page.mouse.down();
        await expect(install).toHaveCSS('background-color', 'rgb(237, 146, 115)');
        await page.mouse.move(0, 0);
        await page.mouse.up();
        await page.evaluate(async () =>
          window.changePalette((await window.localDesktop.init()).colors)
        );
        await expect(install).toHaveCSS('background-color', original);
      }
      await install.hover();
      const hover = await install.evaluate((el) => {
        const tokenColor = (name) => {
          const probe = document.createElement('span');
          probe.style.color = `var(${name})`;
          document.body.append(probe);
          const value = getComputedStyle(probe).color;
          probe.remove();
          return value;
        };
        const style = getComputedStyle(el);
        return {
          background: style.backgroundColor,
          backgroundToken: tokenColor('--mar-ui-primary-button-hover'),
          border: style.borderTopColor,
          borderToken: tokenColor('--mar-ui-primary-button-border')
        };
      });
      expect(hover.background).toBe(hover.backgroundToken);
      expect(hover.border).toBe(hover.borderToken);
      await page.screenshot({ path: dir + '/' + locale + '-empty.png' });
      const refresh = page.getByRole('button', { name: /^(Refresh|刷新)$/ });
      await refresh.hover();
      await expect(page.getByRole('tooltip')).toHaveText(locale === 'zh-CN' ? '刷新' : 'Refresh');
      await page.screenshot({ path: dir + '/' + locale + '-tooltip.png' });
      await page.evaluate(() => (window.readOnly = true));
      await install.click({ timeout: 3500 });
      await expect(page.getByRole('status')).toContainText(/只读|read-only/);
      await expect(page.locator('#node-settings')).toHaveCount(0);
      await page.evaluate(() => {
        window.readOnly = false;
        window.directoryFailed = true;
      });
      await install.click({ timeout: 3500 });
      await expect(page.locator('#node-settings')).toContainText(
        /组织列表加载失败|Organizations could not be loaded/
      );
      await page.locator('.mar-ui-dialog__footer button').first().click();
      await page.evaluate(() => (window.directoryFailed = false));
      await install.click({ timeout: 3500 });
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveAccessibleName(
        locale === 'zh-CN' ? '安装节点' : 'Install node'
      );
      await expect(page.locator('form h1')).toHaveCount(0);
      const name = page.getByRole('textbox', { name: locale === 'zh-CN' ? '节点名称' : /name/i });
      await expect(name).toBeFocused();
      const owner = page.getByRole('combobox', { name: /归属|Owner/ });
      if (locale === 'zh-CN') {
        await expect(owner).toHaveValue(/个人节点/);
        await owner.click();
        await owner.fill('Team');
        await page.getByRole('button', { name: 'Team', exact: true }).click({ timeout: 2000 });
        await expect(owner).toHaveValue('Team');
        await page.locator('.mar-ui-dialog__footer button').first().click();
        await install.click({ timeout: 3500 });
        await expect(owner).toHaveValue(/个人节点/);
        await owner.click();
        await owner.fill('QA');
        await page.getByRole('button', { name: 'Team / QA' }).click({ timeout: 2000 });
        await expect(owner).toHaveValue('Team / QA');
      } else {
        await expect(owner).toHaveCount(0);
        await expect(page.locator('form > p').first()).toContainText('Personal node');
      }
      await name.fill('My PC 2');
      await expect(name).toHaveValue('My PC 2');
      await expect(name).toHaveCSS('outline-style', 'none');
      const edge = () =>
        page.locator('.mar-ui-input').evaluate((el) => getComputedStyle(el).boxShadow);
      const focused = await edge();
      if (locale === 'zh-CN') {
        await expect(page.locator('.mar-ui-dialog__footer button').first()).not.toHaveCSS(
          'background-color',
          'rgb(34, 34, 34)'
        );
        await expect(page.locator('button[type=submit]')).toBeDisabled();
        await expect(page.locator('button[type=submit]')).not.toHaveCSS(
          'background-color',
          'rgb(34, 34, 34)'
        );
      }
      await page.screenshot({ path: dir + '/' + locale + '-focus.png' });
      await name.press('Tab');
      expect(await edge()).not.toBe(focused);
      await page.locator('.mar-ui-dialog__footer button').first().hover();
      await page.screenshot({ path: dir + '/' + locale + '-back.png' });
      const choices = page.locator('#node-settings .mar-ui-checkbox');
      await expect(choices).toHaveCount(2);
      await expect(choices.last().locator('input')).toHaveCSS('appearance', 'none');
      await expect(choices.first().locator('.mar-ui-checkbox__check')).toBeVisible();
      await expect(choices.first().locator('.mar-ui-checkbox__check')).toHaveCSS('width', '12px', {
        timeout: 1000
      });
      await expect(choices.last().locator('.mar-ui-checkbox__check')).toBeHidden();
      await expect(page.locator('input[type=checkbox]').first()).toBeChecked();
      await expect(page.locator('input[type=checkbox]').last()).not.toBeChecked();
      await page.keyboard.press('Tab');
      const auto = page.locator('input[type=checkbox]').first();
      await expect(auto).toBeFocused();
      await expect(auto).toHaveCSS('outline-style', 'solid');
      await page.getByRole('button', { name: /选择目录|Select folder/ }).click();
      const removeRoot = page.getByRole('button', { name: /^(移除目录|Remove folder)/ });
      await expect(removeRoot).toBeVisible({ timeout: 1200 });
      await expect(removeRoot).toHaveCSS('border-width', '0px');
      await expect(removeRoot.locator('svg')).toHaveAttribute('aria-hidden', 'true');
      await removeRoot.click();
      await expect(page.locator('button[type=submit]')).toBeDisabled();
      await page.getByRole('button', { name: /选择目录|Select folder/ }).click();
      const actions = page.locator('.mar-ui-dialog__footer button');
      const left = await actions.first().boundingBox(),
        right = await actions.last().boundingBox();
      expect(Math.round(right.x - left.x - left.width)).toBe(8);
      await page.screenshot({ path: dir + '/' + locale + '-install.png' });
      await page.locator('button[type=submit]').click();
      const confirm = page.getByRole('dialog', { name: 'Node operation' });
      await expect(confirm).toContainText('https://team.example/', { timeout: 1500 });
      await confirm.getByRole('button', { name: /^(取消|Cancel)$/ }).click();
      await expect(confirm).toHaveCount(0);
      expect(await page.evaluate(() => window.installCommand)).toBeUndefined();
      await page.locator('button[type=submit]').click();
      await confirm.getByRole('button', { name: 'Apply' }).click();
      await expect(confirm).toHaveCount(0);
      const command = await page.evaluate(() => window.installCommand);
      expect(command.userId).toBe(3);
      expect(command.selection.ownerOrganizationId).toBe(locale === 'zh-CN' ? 12 : undefined);
      await expect(page.locator('.nodes h1')).toContainText('My PC 2');
      await expect(page.locator('ol')).toBeVisible({ timeout: 1700 });
      await expect(page.locator('progress')).toHaveAttribute('value', '25');
      await expect(page.locator('footer button')).toHaveCount(2);
      await expect(page.locator('footer .mar-ui-button--primary')).toHaveAccessibleName(
        /后台运行|Run in background/
      );
      await page.screenshot({ path: dir + '/' + locale + '-progress.png' });
      await page.locator('footer button').last().click();
      await expect.poll(() => page.evaluate(() => window.background)).toBe(true);
      await page.evaluate(() => window.registerPermission());
      await expect(page.locator('ol li').nth(3)).toHaveAttribute('aria-current', 'step', {
        timeout: 500
      });
      await page.evaluate(() => window.notConfirmed());
      await expect(page.locator('.nodes p').filter({ hasText: 'HTTP=503' })).toBeVisible();
      await page.locator('.nodes details summary').click();
      await expect(page.locator('.nodes details small').first()).toContainText(/Queued|排队中/);
      await expect(page.locator('.nodes details small').last()).toContainText(
        /服务器证书|server certificate/
      );
      await page.locator('.nodes details summary').click();
      await expect(page.getByRole('button', { name: /^(Stop|停止)$/ })).toBeVisible({
        timeout: 1000
      });
      await expect(page.getByRole('button', { name: /日志目录|log folder/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /^(Retry|重试)$/ })).toBeVisible();
      await expect(page.getByRole('status')).not.toHaveText(
        /服务器已确认连接|Server confirmed the connection/
      );
      await page.evaluate(() => window.finish());
      await expect(page.getByRole('status')).toHaveText(
        locale === 'zh-CN' ? '服务器已确认连接' : 'Server confirmed the connection'
      );
      await expect(page.getByRole('button', { name: /^(Stop|停止)$/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /重启|Restart/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /日志目录|log folder/ })).toBeVisible();
      for (const name of [/^(Stop|停止)$/, /重启|Restart/, /日志目录|log folder/]) {
        await expect(page.getByRole('button', { name })).toHaveClass(/mar-ui-button--/);
      }
      const backToList = page.getByRole('button', { name: /^(返回|Back)$/ });
      await backToList.click();
      const card = page.locator('.nodes article');
      const open = card.getByRole('button');
      await expect(open).toHaveCount(1);
      await expect(open).toHaveAccessibleName(/My PC 2/);
      const bg = () => card.evaluate((el) => getComputedStyle(el).backgroundColor);
      await page.mouse.move(0, 0);
      const idle = await bg();
      await card.hover({ position: { x: 3, y: 4 } });
      await expect.poll(bg).not.toBe(idle);
      const hoverColor = await bg();
      await page.screenshot({ path: dir + '/' + locale + '-card.png' });
      const arrow = card.locator(':scope > svg');
      await expect(arrow).toHaveCSS('pointer-events', 'none');
      const bounds = await arrow.boundingBox();
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      expect(await bg()).toBe(hoverColor);
      await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await expect(page.locator('.nodes h1')).toContainText('My PC 2');
      await backToList.click();
      await card.click({ position: { x: 3, y: 4 } });
      await expect(page.locator('.nodes h1')).toContainText('My PC 2');
      await backToList.click();
      await page.evaluate(() => window.sameNames());
      const original = card.filter({ hasText: 'Sam' }).getByRole('button');
      await original.focus();
      await page.evaluate(() => window.publish());
      await expect(original).toBeFocused({ timeout: 1000 });
      await page.keyboard.press('Enter');
      await backToList.click();
      await expect(original).toBeFocused({ timeout: 1000 });
      await page.keyboard.press('Enter');
      await expect(page.locator('.nodes h1')).toContainText('My PC 2');
      await page.evaluate(() => window.removeDuplicate());
      await page.getByRole('status').evaluate((element) => (element.textContent = 'kept status'));
      await page.evaluate(() => window.preflightFailed());
      await expect(page.locator('.nodes p').filter({ hasText: 'TIMEOUT' })).toContainText(
        /本机托管安装仍在|managed installation is still present/i
      );
      await expect(page.getByRole('status')).toHaveText('kept status');
      await expect(page.getByRole('button', { name: /^(Start|启动)$/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /日志目录|log folder/ })).toBeVisible();
      await expect(page.getByRole('button', { name: /^(Retry|重试)$/ })).toHaveCount(0);
      await page.evaluate(() => window.legacyStopped());
      await expect(page.getByRole('button', { name: /^(Start|启动)$/ })).toBeVisible();
      await expect(
        page.getByRole('button', { name: /修复安装|Repair installation/ })
      ).toBeVisible();
      await expect(page.getByRole('button', { name: /日志目录|log folder/ })).toBeVisible();
      await page.screenshot({ path: dir + '/' + locale + '-details.png' });
      const editSettings = page.getByRole('button', { name: /编辑设置|Edit settings/ });
      await expect(editSettings.locator('svg')).toHaveCount(0);
      const remove = await page.locator('button.remove-node').boundingBox();
      const repair = await page
        .getByRole('button', { name: /修复安装|Repair installation/ })
        .boundingBox();
      const edit = await editSettings.boundingBox();
      expect(repair.x - remove.x - remove.width).toBeCloseTo(edit.x - repair.x - repair.width, 0);
      await editSettings.click({ timeout: 1200 });
      await expect(page.locator('button[type=submit]')).toBeDisabled();
      await page.getByRole('button', { name: /选择目录|Select folder/ }).click();
      await expect(page.locator('button[type=submit]')).toBeEnabled();
      await page.locator('input[type=checkbox]').first().uncheck();
      await page.screenshot({ path: dir + '/' + locale + '-edit.png' });
      await page.locator('button[type=submit]').click();
      await confirm.getByRole('button', { name: 'Apply' }).click();
      await expect(confirm).toHaveCount(0);
      expect(await page.evaluate(() => window.edit)).toEqual({
        kind: 'settings',
        id: '1',
        settings: { roots: ['D:\\Projects', 'C:\\Work'], auto: false }
      });
      await page.getByRole('button', { name: /编辑设置|Edit settings/ }).click();
      await page.locator('input[type=checkbox]').first().check();
      await page.locator('button[type=submit]').click();
      expect(await page.evaluate(() => window.edit.settings)).toEqual({ auto: true });
      const admin = page.getByRole('checkbox', { name: /以管理员权限运行|Run as administrator/ });
      await editSettings.click();
      await expect(admin).not.toBeChecked();
      await choices.last().locator('label').click();
      await expect(admin).toBeChecked();
      await expect(choices.first().locator('input')).toBeChecked();
      await expect(choices.last().locator('.mar-ui-checkbox__check')).toBeVisible();
      await page.locator('button[type=submit]').click();
      await confirm.getByRole('button', { name: /^(取消|Cancel)$/ }).click();
      expect(await page.evaluate(() => window.edit.settings)).toEqual({ auto: true });
      await page.locator('button[type=submit]').click();
      await confirm.getByRole('button', { name: 'Apply' }).click();
      expect(await page.evaluate(() => window.edit.settings)).toEqual({ admin: true });
      await editSettings.click();
      await expect(admin).toBeChecked();
      await admin.uncheck();
      await page.locator('button[type=submit]').click();
      await confirm.getByRole('button', { name: 'Apply' }).click();
      expect(await page.evaluate(() => window.edit.settings)).toEqual({ admin: false });
      await editSettings.click();
      await admin.focus();
      await page.keyboard.press('Space');
      await expect(admin).toBeChecked();
      expect(await page.evaluate(() => window.edit.settings)).toEqual({ admin: false });
      await page.evaluate(() => {
        window.restartFailed = true;
      });
      await page.locator('button[type=submit]').click();
      await confirm.getByRole('button', { name: 'Apply' }).click();
      await expect(page.getByText(/无法确认设置|Could not confirm the change/)).toBeVisible();
      await expect(admin).toBeChecked();
      await expect(page.locator('button[type=submit]')).toBeDisabled({ timeout: 1000 });
      await admin.uncheck();
      await expect(page.locator('button[type=submit]')).toBeEnabled();
      await page.locator('button[type=submit]').click();
      await confirm.getByRole('button', { name: 'Apply' }).click();
      expect(await page.evaluate(() => window.edit.settings)).toEqual({ admin: false });
      await page.locator('button.remove-node').click();
      await expect(page.locator('.nodes .mar-ui-checkbox')).toHaveCount(2);
      await expect(page.locator('input[type=checkbox]:checked')).toHaveCount(0);
      const uninstall = page.locator('.mar-ui-dialog__footer .mar-ui-button--danger');
      const erase = page.locator('input[type=checkbox]').first();
      await erase.check();
      await uninstall.click({ timeout: 1500 });
      await expect(confirm.getByRole('button', { name: /^(取消|Cancel)$/ })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(confirm).toHaveCount(0);
      expect(await page.evaluate(() => window.removed)).toBeUndefined();
      await expect(erase).toBeChecked({ timeout: 800 });
      await expect(uninstall).toBeFocused({ timeout: 800 });
      await uninstall.click();
      await confirm.getByRole('button', { name: 'Apply' }).click();
      await expect.poll(() => page.evaluate(() => window.removed)).toBe(true);
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.log(dir);
});

// Run the packaged preload with only Electron's host boundary substituted.
test('Desktop owns local node shortcuts without a Web hook', async (t) => {
  const preload = await readFile(new URL('../dist/remote.cjs', import.meta.url), 'utf8');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://desktop.test/**', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<html lang="zh-CN"><body>
    <section class="resource-management-panel"><div class="mar-table-actions">
      <button class="mar-ui-button mar-ui-button--default" data-v-button><span class="mar-ui-button__icon" data-v-button><svg data-mar-icon="refresh"></svg></span><span class="mar-ui-button__label" data-v-button>刷新</span></button>
      <button class="mar-ui-button mar-ui-button--primary" disabled><svg data-mar-icon="plus"></svg>注册节点</button>
    </div></section>
    <div class="work-tree-scroll"><div class="tree-status mar-region-status" role="status"><span>正在读取节点</span></div></div>
    </body></html>`
    })
  );
  await page.addInitScript({
    content: `{
    const process={isMainFrame:true,platform:'win32',arch:location.search.includes('arm')?'arm64':'x64',argv:['--mar-origin=https://desktop.test/']};
    window.opens=0;
    const require=()=>({contextBridge:{exposeInMainWorld:(key,value)=>window[key]=value},webFrame:{getZoomFactor:()=>1,insertCSS(){}},ipcRenderer:{on(){},send(channel){if(channel==='desktop:nodes') window.opens++}}});
    ${preload}
  }`
  });
  await page.goto('https://desktop.test/console');
  assert.equal(await page.evaluate(() => typeof window.marDesktop.showNodes), 'undefined');
  const toolbar = page.locator('.mar-table-actions');
  const action = toolbar.getByRole('button', { name: '安装本机节点' });
  await expect(action).toBeDisabled();
  await expect(action.locator('svg[data-mar-icon=node]')).toBeVisible();
  await expect(action.locator('svg')).toHaveAttribute('aria-hidden', 'true');
  await expect(toolbar.locator('button')).toHaveText(['刷新', '安装本机节点', '注册节点']);
  await toolbar.locator('.mar-ui-button--primary').evaluate((el) => (el.disabled = false));
  await expect(action).toBeEnabled();
  await action.evaluate((el) => el.click());
  assert.equal(await page.evaluate(() => window.opens), 0);
  await action.click();
  assert.equal(await page.evaluate(() => window.opens), 1);
  await toolbar.locator('.mar-ui-button--primary').evaluate((el) => {
    const next = el.cloneNode(true);
    el.disabled = true;
    el.replaceWith(next);
  });
  await action.click();
  assert.equal(await page.evaluate(() => window.opens), 2);
  // Vue can reuse a toolbar under a different panel, then move it back.
  await toolbar.evaluate((el) => document.body.append(el));
  await expect(action).toHaveCount(0, { timeout: 1000 });
  await toolbar.evaluate((el) => document.querySelector('.resource-management-panel').append(el));
  await expect(action).toHaveCount(1);
  await action.evaluate((el) => el.remove());
  await expect(action).toHaveCount(1);
  await toolbar.locator('.mar-ui-button--primary').evaluate((el) => el.remove());
  await expect(action).toHaveCount(0);
  const status = page.getByRole('status');
  await expect(status.getByRole('button')).toHaveCount(0);
  await status.locator('span').evaluate((el) => (el.textContent = '尚无节点'));
  await expect(status.getByRole('button')).toHaveText('安装本机节点');
  await status.locator(':scope > span').evaluate((el) => {
    document.documentElement.lang = 'en-US';
    el.textContent = 'No nodes';
  });
  await status.evaluate((el) => el.setAttribute('role', 'alert'));
  await expect(page.locator('.tree-status button')).toHaveCount(0, { timeout: 1000 });
  await page.locator('.tree-status').evaluate((el) => el.setAttribute('role', 'status'));
  await status.getByRole('button', { name: 'Install local node' }).press('Enter');
  assert.equal(await page.evaluate(() => window.opens), 3);
  await status
    .locator(':scope > span')
    .evaluate((el) => (el.textContent = 'Node list unavailable'));
  await expect(status.getByRole('button')).toHaveCount(0);
  for (const uri of ['console?arm', 'console?standaloneFile=1', 'other']) {
    await page.goto('https://desktop.test/' + uri);
    await expect(toolbar.locator('button')).toHaveCount(2);
  }
});

test('Windows bootstrap fits below the caption and fused bars follow the workbench palette', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1360, height: 860 },
    deviceScaleFactor: 1.75
  });
  const preload = await readFile(new URL('../dist/remote.cjs', import.meta.url), 'utf8');
  await page.route('https://mar.test/console', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
  );
  await page.goto('https://mar.test/console');
  const html = await readFile(new URL('../../mar-web-console/index.html', import.meta.url), 'utf8');
  await page.setContent(html.replace(/<script type="module".*?<\/script>/, ''));
  await page.evaluate((code) => {
    const webFrame = {
      getZoomFactor: () => 1,
      insertCSS(css) {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.append(style);
        return style;
      },
      removeInsertedCSS(style) {
        style.remove();
      }
    };
    new Function('process', 'require', code)(
      { isMainFrame: true, platform: 'win32', argv: ['--mar-origin=https://mar.test/'] },
      () => ({
        webFrame,
        contextBridge: { exposeInMainWorld() {} },
        ipcRenderer: {
          send(channel, ...args) {
            if (channel === 'desktop:painted') window.painted = args;
          },
          on(channel, fn) {
            if (channel === 'desktop:restore') window.restore = (w, h) => fn({}, w, h);
            if (channel === 'desktop:caption')
              window.caption = (height, zoom) => fn({}, height, zoom);
          }
        }
      })
    );
  }, preload);
  // The server document must never create a second copy of the host controls.
  const more = page.locator('.mar-caption-menu');
  for (const height of [32, 40, 0, 32]) {
    await page.evaluate((h) => window.caption(h), height);
    assert.equal(await more.count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight), 0);
  }
  // The bootstrap can still be visible when Console's global body minimum takes effect.
  const styles = await readFile(
    new URL('../../packages/web-core/src/styles.css', import.meta.url),
    'utf8'
  );
  await page.addStyleTag({ content: styles.replace(/^@import .*;$/gm, '') });
  await page.evaluate(() => document.documentElement.classList.add('console-ui'));
  await page.setViewportSize({ width: 1458, height: 865 });
  await page.evaluate(() => window.restore(1920 * devicePixelRatio, 1032 * devicePixelRatio));
  await page.setViewportSize({ width: 1920, height: 1032 });
  await expect.poll(() => page.evaluate(() => window.painted)).toEqual([3360, 1806]);
  // Reproduce a restored body narrower than the maximized viewport.
  await page.evaluate(() => {
    document.body.style.width = '1453px';
  });
  assert.equal(
    await page.locator('.mar-bootstrap__stage').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.x + r.width / 2;
    }),
    960
  );
  await page.evaluate(() => document.body.style.removeProperty('width'));
  // Chromium can expose the new viewport while the HTML loading layer is still constrained.
  await page.evaluate(async () => {
    window.painted = undefined;
    const layer = document.getElementById('mar-bootstrap');
    layer.style.width = '1453px';
    layer.style.height = '865px';
    window.restore(1920 * devicePixelRatio, 1032 * devicePixelRatio);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await page.evaluate(() => window.painted), undefined);
  await page.evaluate(() => document.getElementById('mar-bootstrap').removeAttribute('style'));
  await expect.poll(() => page.evaluate(() => window.painted)).toEqual([3360, 1806]);
  // A zoom change can invalidate the first matching viewport before the next paint.
  const stale = await page.evaluate(async () => {
    const original = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    window.painted = undefined;
    window.restore(1920 * devicePixelRatio, 1032 * devicePixelRatio);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1458 });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    Object.defineProperty(window, 'innerWidth', original);
    window.dispatchEvent(new Event('resize'));
    return window.painted;
  });
  assert.equal(stale, undefined);
  await expect.poll(() => page.evaluate(() => window.painted)).toEqual([3360, 1806]);
  for (const [width, height] of [
    [1566, 985],
    [1920, 1032],
    [700, 600],
    [1360, 860]
  ]) {
    await page.setViewportSize({ width, height });
    for (const caption of [32, 40, 0, 32]) {
      await page.evaluate((h) => window.caption(h), caption);
      const inset = caption === 32 ? 32 : 0;
      assert.deepEqual(
        await page.evaluate(() => {
          const rect = document.querySelector('.mar-bootstrap__stage').getBoundingClientRect();
          return [
            document.documentElement.scrollHeight,
            document.body.clientHeight,
            rect.x + rect.width / 2,
            rect.y + rect.height / 2
          ];
        }),
        [height, height - inset, width / 2, (height + inset) / 2]
      );
    }
    await page.evaluate(() => {
      document.querySelector('#app').innerHTML =
        '<div class="console-shell console-shell--gate" style="overflow:auto;min-height:100vh"><div style="height:150vh"></div></div>';
    });
    await page.evaluate(() => window.caption(32, 0.8));
    await page.evaluate(() => window.caption(32, 1));
    assert.deepEqual(
      await page.evaluate(() => {
        const gate = document.querySelector('.console-shell');
        gate.scrollTop = 100;
        return [document.documentElement.scrollHeight, gate.clientHeight, gate.scrollTop];
      }),
      [height, height - 32, 100]
    );
    await page.evaluate(() =>
      document.querySelector('.console-shell').classList.remove('console-shell--gate')
    );
    assert.equal(await page.locator('#app').evaluate((el) => el.clientHeight), height - 32);
    await page.evaluate(() => document.querySelector('#app').replaceChildren());
  }
  await page.evaluate(() => {
    window.caption(40);
    document.getElementById('mar-bootstrap').remove();
    document.getElementById('app').innerHTML = `<style>
        .workbench .workbench-header { background: var(--mar-bg-panel); }
        .desktop-frame .workbench-header { background: transparent; }
      </style>
      <div class="console-shell desktop-frame" style="--mar-bg-page:rgb(11, 16, 34);--mar-bg-chrome:rgb(22, 31, 62);--mar-bg-panel:rgb(26, 33, 63);background-image:radial-gradient(white 2px,transparent 2px)">
      <div class="desktop-titlebar">Desktop<div class="desktop-actions"></div></div><div class="workbench"><header class="workbench-header">Tabs</header></div></div>`;
  });
  for (const [height, zoom, margin] of [
    [40, 0.8, 183],
    [40, 1.5, 98],
    [0, 1.5, 0],
    [40, 1, 146]
  ]) {
    await page.evaluate(([h, z]) => window.caption(h, z), [height, zoom]);
    await expect(page.locator('.desktop-actions')).toBeHidden();
    await expect(page.locator('.desktop-actions')).toHaveCSS('margin-inline-end', `${margin}px`);
  }
  await expect(page.locator('.desktop-titlebar')).toHaveCSS('background-color', 'rgb(22, 31, 62)');
  await expect(page.locator('.workbench-header')).toHaveCSS('background-color', 'rgb(26, 33, 63)');
  await page.locator('.console-shell').evaluate((shell) => {
    shell.style.setProperty('--mar-bg-panel', 'rgb(255, 255, 255)');
    shell.style.setProperty('--mar-bg-chrome', 'rgb(245, 245, 255)');
  });
  await expect(page.locator('.desktop-titlebar')).toHaveCSS(
    'background-color',
    'rgb(245, 245, 255)'
  );
  await expect(page.locator('.workbench-header')).toHaveCSS(
    'background-color',
    'rgb(255, 255, 255)'
  );
  await expect(page.locator('.console-shell')).not.toHaveCSS('background-image', 'none');
  await page.locator('.console-shell').evaluate((shell) => shell.classList.remove('desktop-frame'));
  await expect(page.locator('.desktop-titlebar')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(page.locator('.workbench-header')).toHaveCSS(
    'background-color',
    'rgb(255, 255, 255)'
  );
  await page.locator('#app > style').evaluate((style) => style.remove());
  await expect(page.locator('.workbench-header')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.locator('.console-shell').evaluate((shell) => {
    shell.style.setProperty('--mar-bg-panel', 'rgb(30, 40, 50)');
    shell.classList.add('desktop-frame');
  });
  await expect(page.locator('.workbench-header')).toHaveCSS('background-color', 'rgb(30, 40, 50)');
  await page.evaluate(() => {
    // A standalone long document is not subject to the workbench's scroll lock.
    window.caption(32);
    document.querySelector('.console-shell').remove();
    document.getElementById('app').style.height = '150vh';
    document.scrollingElement.scrollTop = 100;
  });
  assert.equal(await page.evaluate(() => scrollY), 100);
  await page.evaluate(() => {
    window.caption(40);
    document.scrollingElement.scrollTop = 125;
  });
  assert.equal(await page.evaluate(() => scrollY), 125);
});
